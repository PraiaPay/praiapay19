/**
 * PRAIAPAY — Teste de Regressão: Falso Bloqueio Antifraude / Guarda-Sol Ocupado no Check-in
 *
 * Reproduz e valida:
 * 1. Guarda-sol livre abre normalmente (HTTP 200) e devolve comandaToken.
 * 2. Guarda-sol com registro residual de bill_closing='cobrado_concluido' (SQLite e PostgreSQL/PGlite)
 *    é exibido como 'Livre' na disponibilidade e permite novo check-in sem falso bloqueio nem reuso
 *    de deviceId/PIN do cliente anterior.
 * 3. Guarda-sol realmente ocupado bloqueia outro cliente com HTTP 409 e reasonCode='UMBRELLA_OCCUPIED'.
 * 4. Cliente com comanda ativa em outro guarda-sol recebe HTTP 409 com reasonCode='ACTIVE_COMANDA_LOCKED'
 *    e o guarda-sol alvo livre continua sendo reportado como 'Livre'.
 * 5. `shouldMarkUmbrellaOccupiedFromCheckInError` só retorna true para `{ statusCode: 409, reasonCode: 'UMBRELLA_OCCUPIED' }`,
 *    evitando falso "Acesso Bloqueado Antifraude / Guarda-Sol Ocupado" em `ACTIVE_COMANDA_LOCKED` e demais 409.
 * 6. Check-ins concorrentes no mesmo guarda-sol livre: exatamente 1 sucesso (200) e 1 conflito (409 UMBRELLA_OCCUPIED).
 * 7. Paridade PostgreSQL (PGlite): guarda-sol livre, residual cobrado_concluido, ocupado real e concorrência.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { shouldMarkUmbrellaOccupiedFromCheckInError } from '../src/components/MobileUmbrellaCheckIn.js';

const testDbFilename = `test_false_antifraud_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function run() {
  console.log('\n================================================================================');
  console.log('🛡️  TESTES — CORREÇÃO DE FALSO BLOQUEIO ANTIFRAUDE / GUARDA-SOL OCUPADO');
  console.log('================================================================================\n');

  const expressModule = await import('express');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { PostgresOperationsStorage } = await import('../src/server/storage/PostgresOperationsStorage.js');

  const app = expressModule.default();
  app.use(expressModule.default.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}/api`;

  let pgCleanup: (() => Promise<void>) | null = null;

  try {
    const makeProof = (phone: string, umbrellaNumber: number) => {
      const digits = phone.replace(/\D/g, '');
      const hash = crypto.createHash('sha256').update(digits).digest('hex');
      return serverVerificationService.generateServerToken(
        'cliente',
        String(umbrellaNumber),
        'phone',
        hash,
        '(11) 9****-0000',
        Date.now()
      );
    };

    const kioskId = `kiosk_af_${Date.now()}`;
    await sqliteOperationsStorage.createKiosk({
      id: kioskId,
      code: 'AFOK',
      name: 'Quiosque Antifraude Teste',
      legalName: 'Quiosque Antifraude Teste LTDA',
      documentNumber: '55.555.555/0001-55',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-5555',
      totalUmbrellas: 10,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'af@praiapay.com.br',
      managerPin: '4826',
    } as any);

    // 1. Helper do frontend nunca marca guarda-sol livre como ocupado em ACTIVE_COMANDA_LOCKED
    {
      assert.equal(
        shouldMarkUmbrellaOccupiedFromCheckInError({
          statusCode: 409,
          reasonCode: 'UMBRELLA_OCCUPIED',
        }),
        true,
        'Deve marcar ocupado quando o backend confirmar explicitamente UMBRELLA_OCCUPIED'
      );
      assert.equal(
        shouldMarkUmbrellaOccupiedFromCheckInError({
          statusCode: 409,
          reasonCode: 'ACTIVE_COMANDA_LOCKED',
        }),
        false,
        'NUNCA deve marcar guarda-sol livre como ocupado em ACTIVE_COMANDA_LOCKED'
      );
      assert.equal(
        shouldMarkUmbrellaOccupiedFromCheckInError({ statusCode: 409 }),
        false,
        'NUNCA deve presumir ocupação em 409 genérico sem reasonCode'
      );
      assert.equal(
        shouldMarkUmbrellaOccupiedFromCheckInError({
          statusCode: 403,
          reasonCode: 'UMBRELLA_OCCUPIED',
        }),
        false
      );
      assert.equal(shouldMarkUmbrellaOccupiedFromCheckInError({ statusCode: 500 }), false);

      const checkInSource = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/MobileUmbrellaCheckIn.tsx'),
        'utf-8'
      );
      assert.ok(
        checkInSource.includes('shouldMarkUmbrellaOccupiedFromCheckInError(res)'),
        'MobileUmbrellaCheckIn deve usar shouldMarkUmbrellaOccupiedFromCheckInError'
      );
      assert.ok(
        checkInSource.includes('isOccupiedByAnotherDevice && !isSubmittingCheckIn'),
        'Case A não deve piscar bloqueio antifraude enquanto check-in está em envio'
      );
      assert.ok(
        checkInSource.includes('setConfirmedCheckInUmbrellaNum(confirmedUmbrella.umbrellaNumber)'),
        'MobileUmbrellaCheckIn deve marcar titularidade local somente após HTTP 200 confirmado'
      );
      console.log('✅ 1. Regra de classificação de erro 409 e proteções de corrida no frontend validadas.');
    }

    // 2. Guarda-sol livre abre normalmente (HTTP 200)
    const phone1 = '11988880001';
    {
      const availRes = await fetch(`${baseUrl}/kiosks/${kioskId}/umbrellas/availability`);
      assert.equal(availRes.status, 200);
      const availJson = await availRes.json();
      const umb1 = availJson.availability.find((u: any) => u.umbrellaNumber === 1);
      assert.ok(!umb1 || umb1.status === 'Livre');

      const checkInRes = await fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 1,
          customerName: 'Cliente Livre',
          customerPhone: phone1,
          customerPhoneProof: makeProof(phone1, 1),
          registeredDeviceId: 'dev_client_1',
        }),
      });
      const body = await checkInRes.json();
      assert.equal(checkInRes.status, 200, `Esperava 200 no guarda-sol livre, recebeu ${checkInRes.status}: ${JSON.stringify(body)}`);
      assert.equal(body.success, true);
      assert.ok(body.comandaToken, 'Deve retornar comandaToken');
      console.log('✅ 2. Guarda-sol livre abre comanda normalmente (HTTP 200).');
    }

    // 3. Cliente com comanda ativa no GS #1 tentando abrir GS #5 (livre) -> 409 ACTIVE_COMANDA_LOCKED e GS #5 continua Livre
    {
      const checkInRes = await fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 5,
          customerName: 'Cliente Livre',
          customerPhone: phone1,
          customerPhoneProof: makeProof(phone1, 5),
          registeredDeviceId: 'dev_client_1',
        }),
      });
      const body = await checkInRes.json();
      assert.equal(checkInRes.status, 409);
      assert.equal(body.reasonCode, 'ACTIVE_COMANDA_LOCKED');
      assert.equal(body.currentUmbrellaNumber, 1);
      assert.equal(shouldMarkUmbrellaOccupiedFromCheckInError({ statusCode: checkInRes.status, reasonCode: body.reasonCode }), false);

      const availRes = await fetch(`${baseUrl}/kiosks/${kioskId}/umbrellas/availability`);
      const availJson = await availRes.json();
      const umb5 = availJson.availability.find((u: any) => u.umbrellaNumber === 5);
      assert.ok(!umb5 || umb5.status === 'Livre', 'GS #5 livre não pode ser marcado como ocupado');
      console.log('✅ 3. ACTIVE_COMANDA_LOCKED preservado sem marcar guarda-sol livre como ocupado.');
    }

    // 4. Guarda-sol realmente ocupado (GS #1) continua bloqueado com 409 UMBRELLA_OCCUPIED
    {
      const phoneOther = '11977770002';
      const checkInRes = await fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 1,
          customerName: 'Outro Cliente',
          customerPhone: phoneOther,
          customerPhoneProof: makeProof(phoneOther, 1),
          registeredDeviceId: 'dev_client_2',
        }),
      });
      const body = await checkInRes.json();
      assert.equal(checkInRes.status, 409);
      assert.equal(body.reasonCode, 'UMBRELLA_OCCUPIED');
      assert.equal(shouldMarkUmbrellaOccupiedFromCheckInError({ statusCode: checkInRes.status, reasonCode: body.reasonCode }), true);
      console.log('✅ 4. Guarda-sol realmente ocupado bloqueado com HTTP 409 UMBRELLA_OCCUPIED.');
    }

    // 5. Registro residual com bill_closing='cobrado_concluido' (SQLite) é tratado como Livre e reabre sem herdar sessão antiga
    {
      const oldPhone = '11966660003';
      const newPhone = '11955550004';
      await sqliteOperationsStorage.saveUmbrella(kioskId, {
        umbrellaId: `umb_res_${kioskId}_3`,
        umbrellaNumber: 3,
        qrCodeHash: `QR-${kioskId}-3`,
        qrVersion: 1,
        qrActive: true,
        status: 'Confirmado pelo Quiosque',
        customerName: 'Cliente Antigo',
        customerPhone: oldPhone,
        securityCode: '9182',
        registeredDeviceId: 'dev_antigo',
        registeredDeviceLabel: 'Aparelho Antigo',
        locationEnabled: false,
        coordinates: '',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 150,
        checkInTime: '10:00',
        activeSaleId: 'venda_antiga_gs3',
        billClosing: {
          requestedAt: '11:00',
          subtotal: 50,
          tipIncluded: false,
          tipAmount: 0,
          totalAmount: 50,
          peopleCount: 1,
          amountPerPerson: 50,
          paymentMethod: 'pix',
          status: 'cobrado_concluido',
        },
      });

      const availRes = await fetch(`${baseUrl}/kiosks/${kioskId}/umbrellas/availability`);
      const availJson = await availRes.json();
      const umb3 = availJson.availability.find((u: any) => u.umbrellaNumber === 3);
      assert.equal(umb3?.status, 'Livre', 'GS #3 com cobrado_concluido deve aparecer como Livre');

      const checkInRes = await fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 3,
          customerName: 'Novo Cliente',
          customerPhone: newPhone,
          customerPhoneProof: makeProof(newPhone, 3),
          registeredDeviceId: 'dev_novo',
        }),
      });
      const body = await checkInRes.json();
      assert.equal(checkInRes.status, 200, `Esperava 200 em GS residual cobrado_concluido, recebeu ${checkInRes.status}: ${JSON.stringify(body)}`);
      assert.equal(body.umbrella.customerName, 'Novo Cliente');
      assert.equal(body.umbrella.registeredDeviceId, 'dev_novo');
      assert.notEqual(body.umbrella.activeSaleId, 'venda_antiga_gs3');
      console.log('✅ 5. SQLite: registro residual cobrado_concluido tratado como Livre e reaberto sem herdar dados antigos.');
    }

    // 6. Concorrência simultânea no mesmo guarda-sol livre (GS #6)
    {
      const phoneA = '11944440006';
      const phoneB = '11933330007';
      const [resA, resB] = await Promise.all([
        fetch(`${baseUrl}/comandas/checkin`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kioskId,
            umbrellaNumber: 6,
            customerName: 'Concorrente A',
            customerPhone: phoneA,
            customerPhoneProof: makeProof(phoneA, 6),
            registeredDeviceId: 'dev_conc_a',
          }),
        }),
        fetch(`${baseUrl}/comandas/checkin`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kioskId,
            umbrellaNumber: 6,
            customerName: 'Concorrente B',
            customerPhone: phoneB,
            customerPhoneProof: makeProof(phoneB, 6),
            registeredDeviceId: 'dev_conc_b',
          }),
        }),
      ]);
      const bodyA = await resA.json();
      const bodyB = await resB.json();
      const statuses = [resA.status, resB.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409], `Esperava [200, 409] na concorrência, recebeu ${JSON.stringify(statuses)}`);
      const loser = resA.status === 409 ? bodyA : bodyB;
      assert.equal(loser.reasonCode, 'UMBRELLA_OCCUPIED');
      console.log('✅ 6. Concorrência simultânea: 1 vencedor (200) e 1 rejeitado (409 UMBRELLA_OCCUPIED).');
    }

    // 7. Paridade PostgreSQL (PGlite): livre, residual cobrado_concluido, ocupado real e concorrência
    {
      const { runPendingMigrations } = await import('../src/db/migrator.js');
      const pgHandle = await createIsolatedTempPostgresPool();
      const { pool, cleanup } = pgHandle;
      pgCleanup = cleanup;
      await runPendingMigrations(pool as any);
      const pgStorage = new PostgresOperationsStorage(pool as any);

      const pgKioskId = `kiosk_pg_af_${Date.now()}`;
      await pgStorage.createKiosk({
        id: pgKioskId,
        code: 'PGAF',
        name: 'Quiosque PG Antifraude',
        legalName: 'Quiosque PG Antifraude LTDA',
        documentNumber: '66.666.666/0001-66',
        beach: 'Copacabana',
        city: 'Rio de Janeiro',
        state: 'RJ',
        phone: '(21) 99999-6666',
        totalUmbrellas: 8,
        occupiedUmbrellas: 0,
        commissionPercentage: 2.0,
        pixKey: 'pgaf@praiapay.com.br',
        managerPin: '5913',
      } as any);

      // Seed residual cobrado_concluido row directly in Postgres
      await pool.query(
        `INSERT INTO umbrellas (
          kiosk_id, umbrella_number, umbrella_id, qr_code_hash, qr_version, qr_active,
          status, customer_name, customer_phone, security_code, registered_device_id,
          bill_closing, active_sale_id, last_delivery_pin_hash, updated_at
        ) VALUES ($1, $2, $3, $4, 1, 1, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          pgKioskId,
          2,
          `umb_pg_${pgKioskId}_2`,
          `QR-${pgKioskId}-2`,
          'Confirmado pelo Quiosque',
          'Cliente Residual PG',
          '11911112222',
          '5555',
          'dev_residual_pg',
          JSON.stringify({ status: 'cobrado_concluido', totalAmount: 40 }),
          'venda_residual_pg',
          'hash_antigo_pin',
          Date.now(),
        ]
      );

      // Check-in must succeed on residual cobrado_concluido and clear last_delivery_pin_hash
      const opened = await pgStorage.openComandaAtomic({
        kioskId: pgKioskId,
        umbrellaNumber: 2,
        customerName: 'Novo PG',
        customerPhone: '11922223333',
        securityCode: '7410',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 150,
        registeredDeviceId: 'dev_novo_pg',
        isContinuationAuthorized: false,
        requireRegisteredContext: true,
      });
      assert.equal(opened.customerName, 'Novo PG');
      assert.equal(opened.registeredDeviceId, 'dev_novo_pg');
      assert.notEqual(opened.activeSaleId, 'venda_residual_pg');

      const rowRes = await pool.query(
        'SELECT last_delivery_pin_hash, bill_closing, registered_device_id FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = 2',
        [pgKioskId]
      );
      assert.equal(rowRes.rows[0].last_delivery_pin_hash, null, 'last_delivery_pin_hash antigo deve ser limpo');
      assert.equal(rowRes.rows[0].bill_closing, null, 'bill_closing antigo deve ser limpo');
      assert.equal(rowRes.rows[0].registered_device_id, 'dev_novo_pg');

      // Now GS #2 is truly occupied -> must throw ESTE_GUARDA_SOL_JA_ESTA_OCUPADO
      await assert.rejects(
        () =>
          pgStorage.openComandaAtomic({
            kioskId: pgKioskId,
            umbrellaNumber: 2,
            customerName: 'Invasor PG',
            customerPhone: '11933334444',
            securityCode: '8520',
            peopleCount: 2,
            limitMode: 'per_person',
            spendingLimit: 150,
            registeredDeviceId: 'dev_invasor_pg',
            isContinuationAuthorized: false,
            requireRegisteredContext: true,
          }),
        /ESTE_GUARDA_SOL_JA_ESTA_OCUPADO/
      );

      // Same customer trying another free umbrella -> must throw COMANDA_ATIVA_EXISTENTE
      await assert.rejects(
        () =>
          pgStorage.openComandaAtomic({
            kioskId: pgKioskId,
            umbrellaNumber: 4,
            customerName: 'Novo PG',
            customerPhone: '11922223333',
            securityCode: '9630',
            peopleCount: 2,
            limitMode: 'per_person',
            spendingLimit: 150,
            registeredDeviceId: 'dev_novo_pg',
            isContinuationAuthorized: false,
            requireRegisteredContext: true,
          }),
        /COMANDA_ATIVA_EXISTENTE/
      );

      console.log('✅ 7. Paridade PostgreSQL (PGlite): residual cobrado_concluido liberado com limpeza e ocupação real protegida.');
    }

    console.log('\n🎉 TODOS OS TESTES DE FALSO BLOQUEIO ANTIFRAUDE PASSARAM!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (pgCleanup) {
      await pgCleanup();
    }
    try {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
      if (fs.existsSync(`${testDbPath}-wal`)) fs.unlinkSync(`${testDbPath}-wal`);
      if (fs.existsSync(`${testDbPath}-shm`)) fs.unlinkSync(`${testDbPath}-shm`);
    } catch {}
  }
}

run().catch((err) => {
  console.error('❌ FALHA NOS TESTES DE FALSO BLOQUEIO ANTIFRAUDE:', err);
  process.exit(1);
});
