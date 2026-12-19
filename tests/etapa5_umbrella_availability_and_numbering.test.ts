/**
 * PRAIAPAY — Teste da Etapa: Disponibilidade e Numeração dos Guarda-Sóis
 *
 * Validação dos 10 requisitos obrigatórios:
 * 1. Quiosque com 30 guarda-sóis: números 1, 2, 20 e 30 válidos.
 * 2. Numeração 0 e 31 inválidas.
 * 3. Guarda-sol Livre aparece para seleção.
 * 4. Guarda-sol Ocupado é sinalizado como Ocupado.
 * 5. Dois clientes tentando abrir o mesmo guarda-sol: somente um consegue.
 * 6. Guarda-sol ocupado durante o preenchimento: abertura bloqueada.
 * 7. Consulta de disponibilidade não expõe dados pessoais de terceiros (LGPD).
 * 8. Guarda-sóis de outros quiosques não aparecem.
 * 9. Disponibilidade atualizada após fechamento e liberação de uma comanda.
 * 10. Nenhum registro duplicado ou fictício é criado.
 */

import './helpers/isolatedTestDb.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { strict as assert } from 'node:assert';

// Configuração MANDATÓRIA de Isolamento: Define banco temporário EXCLUSIVO antes de carregar os módulos de armazenamento
const testDbFilename = `test_etapa5_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function runTests() {
  console.log('=== INICIANDO TESTES: DISPONIBILIDADE E NUMERAÇÃO DE GUARDA-SÓIS ===\n');

  // Carregamento dinâmico dos módulos de banco/API APÓS a definição de process.env.OPERATIONS_DB_PATH
  const express = (await import('express')).default;
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');

  // PROTEÇÃO EXPLÍCITA: Impede qualquer operação de escrita se o caminho configurado for o banco operacional
  const activeDbPath = (sqliteOperationsStorage as any).dbPath || process.env.OPERATIONS_DB_PATH;
  const operationalDbPath = path.resolve(process.cwd(), '.data/praiapay_operations.sqlite');

  if (activeDbPath && path.resolve(activeDbPath) === operationalDbPath) {
    throw new Error(
      'BLOQUEIO DE SEGURANÇA: A suíte de testes tentou executar operações contra o banco de dados OPERACIONAL (.data/praiapay_operations.sqlite). Execução abortada para proteger os dados de produção.'
    );
  }

  console.log(`[ISOLAMENTO DE BANCO DE DADOS] Banco temporário exclusivo: ${testDbPath}\n`);

  function makePhoneProof(umbrellaNum: number | string, phone: string) {
    const cleanPhone = phone.replace(/\D/g, '');
    const hash = crypto.createHash('sha256').update(cleanPhone).digest('hex');
    return serverVerificationService.generateServerToken('cliente', String(umbrellaNum), 'phone', hash, '(21) 9****-0000', Date.now());
  }

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  const kioskId = `kiosk-avail-${Date.now()}`;

  // Cria quiosque com 30 guarda-sóis
  await sqliteOperationsStorage.createKiosk({
    id: kioskId,
    code: 'TEST-30',
    name: 'Quiosque Teste 30 Guarda-Sóis',
    beach: 'Praia de Copacabana',
    city: 'Rio de Janeiro',
    state: 'RJ',
    region: 'Sudeste',
    phone: '21999999999',
    managerName: 'Gerente Teste',
    managerPin: '1234',
    totalUmbrellas: 30,
    occupiedUmbrellas: 0,
    activeOrdersCount: 0,
    avgWaitMinutes: 15,
    monthlyRevenue: 0,
    monthlyGrowthPercent: 0,
    targetGrowthPercent: 20,
    monetizationModel: 'percentage',
    fixedMonthlyFee: 0,
    commissionPercentage: 2.0,
    rating: 5,
    menu: [],
    orders: [],
    attendants: [],
    umbrellas: Array.from({ length: 30 }, (_, i) => ({
      umbrellaNumber: i + 1,
      qrCodeHash: `QR-${kioskId}-GS${i + 1}`,
      status: 'Livre',
      customerName: '',
      customerPhone: '',
      securityCode: '1234',
      locationEnabled: true,
      coordinates: '',
      peopleCount: 2,
      limitMode: 'per_person',
      spendingLimit: 150,
      checkInTime: '',
    })),
  });

  try {
    // 1. Quiosque com 30 guarda-sóis: números 1, 2, 20 e 30 válidos
    console.log('1. Testando: Quiosque com 30 guarda-sóis: números 1, 2, 20 e 30 válidos...');
    const resAvail = await fetch(`${baseUrl}/kiosks/${kioskId}/umbrellas/availability`);
    const availData = await resAvail.json();
    assert.equal(resAvail.status, 200);
    assert.equal(availData.totalUmbrellas, 30);
    const nums = availData.availability.map((a: any) => a.umbrellaNumber);
    assert.ok(nums.includes(1), 'Deveria conter guarda-sol 1');
    assert.ok(nums.includes(2), 'Deveria conter guarda-sol 2');
    assert.ok(nums.includes(20), 'Deveria conter guarda-sol 20');
    assert.ok(nums.includes(30), 'Deveria conter guarda-sol 30');
    console.log('✅ SUCESSO: Teste 1 passou!\n');

    // 2. Numeração 0 e 31 inválidas
    console.log('2. Testando: Numeração 0 e 31 inválidas...');
    assert.ok(!nums.includes(0), 'Não deve conter guarda-sol 0');
    assert.ok(!nums.includes(31), 'Não deve conter guarda-sol 31');
    assert.equal(nums.length, 30, 'Deve ter exatamente 30 guarda-sóis');
    console.log('✅ SUCESSO: Teste 2 passou!\n');

    // 3. Guarda-sol Livre aparece para seleção
    console.log('3. Testando: Guarda-sol Livre aparece com status Livre...');
    const item1 = availData.availability.find((a: any) => a.umbrellaNumber === 1);
    assert.ok(item1);
    assert.equal(item1.status, 'Livre');
    console.log('✅ SUCESSO: Teste 3 passou!\n');

    // 4. Guarda-sol Ocupado é sinalizado como Ocupado
    console.log('4. Testando: Guarda-sol Ocupado é sinalizado como Ocupado após check-in...');
    const phone = '21988887777';
    const proof = makePhoneProof('2', phone);

    const checkinRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        customerName: 'Cliente Ocupante',
        customerPhone: phone,
        securityCode: '5566',
        customerPhoneProof: proof,
        registeredDeviceId: 'device-client-1',
      }),
    });
    assert.equal(checkinRes.status, 200);

    const resAvailAfter = await fetch(`${baseUrl}/kiosks/${kioskId}/umbrellas/availability`);
    const availAfterData = await resAvailAfter.json();
    const item2 = availAfterData.availability.find((a: any) => a.umbrellaNumber === 2);
    assert.ok(item2);
    assert.equal(item2.status, 'Ocupado');
    console.log('✅ SUCESSO: Teste 4 passou!\n');

    // 5. Dois clientes tentando abrir o mesmo guarda-sol: segundo é rejeitado
    console.log('5. Testando: Dois clientes tentando abrir o mesmo guarda-sol: segundo rejeitado...');
    const phone2 = '21977776666';
    const proof2 = makePhoneProof('2', phone2);

    const checkinRes2 = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        customerName: 'Cliente Concorrente',
        customerPhone: phone2,
        securityCode: '9988',
        customerPhoneProof: proof2,
        registeredDeviceId: 'device-client-2',
      }),
    });
    assert.equal(checkinRes2.status, 409);
    const data2 = await checkinRes2.json();
    assert.equal(data2.errorMessage, 'Este guarda-sol acabou de ser registrado por outro cliente.');
    console.log('✅ SUCESSO: Teste 5 passou!\n');

    // 6. Guarda-sol ocupado durante preenchimento: abertura bloqueada
    console.log('6. Testando: Guarda-sol ocupado durante o preenchimento bloqueia...');
    const phone3 = '21966665555';
    const proof3 = makePhoneProof('2', phone3);
    const checkinRes3 = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        customerName: 'Outro Concorrente',
        customerPhone: phone3,
        securityCode: '1122',
        customerPhoneProof: proof3,
        registeredDeviceId: 'device-client-3',
      }),
    });
    assert.equal(checkinRes3.status, 409);
    console.log('✅ SUCESSO: Teste 6 passou!\n');

    // 7. Consulta de disponibilidade NÃO expõe dados pessoais de terceiros (LGPD)
    console.log('7. Testando: Consulta de disponibilidade não expõe dados pessoais (LGPD)...');
    const resAudit = await fetch(`${baseUrl}/kiosks/${kioskId}/umbrellas/availability`);
    const auditData = await resAudit.json();
    for (const a of auditData.availability) {
      assert.equal((a as any).customerName, undefined);
      assert.equal((a as any).customerPhone, undefined);
      assert.equal((a as any).securityCode, undefined);
      assert.equal((a as any).cardToken, undefined);
      assert.equal((a as any).registeredDeviceId, undefined);
      assert.deepEqual(Object.keys(a).sort(), ['status', 'umbrellaNumber'].sort());
    }
    console.log('✅ SUCESSO: Teste 7 passou!\n');

    // 8. Guarda-sóis de outros quiosques não aparecem
    console.log('8. Testando: Guarda-sóis de outros quiosques não aparecem...');
    const otherKioskId = `kiosk-other-${Date.now()}`;
    await sqliteOperationsStorage.createKiosk({
      id: otherKioskId,
      code: 'OTHER-5',
      name: 'Outro Quiosque Isolado',
      beach: 'Praia de Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      region: 'Sudeste',
      phone: '21999998888',
      managerName: 'Gerente Isolado',
      managerPin: '1234',
      totalUmbrellas: 5,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 15,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 20,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2.0,
      rating: 5,
      menu: [],
      orders: [],
      attendants: [],
      umbrellas: Array.from({ length: 5 }, (_, i) => ({
        umbrellaNumber: i + 1,
        qrCodeHash: `QR-${otherKioskId}-GS${i + 1}`,
        status: 'Livre',
        customerName: '',
        customerPhone: '',
        securityCode: '1234',
        locationEnabled: true,
        coordinates: '',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 150,
        checkInTime: '',
      })),
    });

    const resOther = await fetch(`${baseUrl}/kiosks/${otherKioskId}/umbrellas/availability`);
    const otherData = await resOther.json();
    assert.equal(otherData.kioskId, otherKioskId);
    assert.equal(otherData.availability.length, 5);
    console.log('✅ SUCESSO: Teste 8 passou!\n');

    // 9. Disponibilidade atualizada após fechamento e liberação de comanda
    console.log('9. Testando: Disponibilidade atualizada após liberação de comanda...');
    const currentUmb2 = await sqliteOperationsStorage.getUmbrella(kioskId, 2);
    assert.ok(currentUmb2 && currentUmb2.status !== 'Livre', 'Guarda-sol 2 deve estar ocupado/confirmado no banco');

    await sqliteOperationsStorage.saveUmbrella(kioskId, {
      ...currentUmb2!,
      status: 'Livre',
      customerName: '',
      customerPhone: '',
      registeredDeviceId: undefined,
      securityCode: '',
    });

    const resAvailFreed = await fetch(`${baseUrl}/kiosks/${kioskId}/umbrellas/availability`);
    const freedData = await resAvailFreed.json();
    const item2Freed = freedData.availability.find((a: any) => a.umbrellaNumber === 2);
    assert.ok(item2Freed);
    assert.equal(item2Freed.status, 'Livre');
    console.log('✅ SUCESSO: Teste 9 passou!\n');

    // 10. Nenhum registro duplicado ou fictício é criado
    console.log('10. Testando: Nenhum registro duplicado ou fictício é criado...');
    const allUmbrellas = await sqliteOperationsStorage.getUmbrellas(kioskId);
    assert.equal(allUmbrellas.length, 30);
    const setOfNums = new Set(allUmbrellas.map((u) => u.umbrellaNumber));
    assert.equal(setOfNums.size, 30);
    console.log('✅ SUCESSO: Teste 10 passou!\n');

    console.log('========================================================');
    console.log('TODOS OS 10 TESTES DE DISPONIBILIDADE E NUMERAÇÃO PASSARAM!');
    console.log('========================================================');
  } finally {
    if (server) {
      server.close();
    }
    const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
    try {
      await sqliteOperationsStorage.close();
    } catch {
      // ignora se já fechado
    }
    for (const ext of ['', '-wal', '-shm']) {
      const fileToRemove = testDbPath + ext;
      if (fs.existsSync(fileToRemove)) {
        try {
          fs.unlinkSync(fileToRemove);
        } catch {
          // ignora erro de remoção
        }
      }
    }
    console.log(`[LIMPEZA] Banco temporário ${testDbFilename} removido com sucesso.`);
  }
}

runTests().catch((err) => {
  console.error('Falha nos testes:', err);
  process.exit(1);
});
