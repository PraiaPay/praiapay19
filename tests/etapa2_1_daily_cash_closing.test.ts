/**
 * PRAIAPAY — Suíte de Testes da Etapa 2.1 (Persistência do Fechamento Diário de Caixa)
 *
 * Executa exclusivamente contra banco SQLite temporário isolado (nunca altera .data/praiapay_operations.sqlite).
 */

import './helpers/isolatedTestDb.js';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { getBrazilDateStr } from '../src/utils/brazilTime.js';
import { INITIAL_KIOSKS } from '../src/data/kiosksData.js';

const TEMP_DB_PATH = path.resolve(
  process.cwd(),
  `.data/test_etapa2_1_daily_cash_${Date.now()}_${process.pid}.sqlite`
);

if (!process.env.OPERATIONS_DB_PATH || process.env.OPERATIONS_DB_PATH.endsWith('praiapay_operations.sqlite')) {
  process.env.OPERATIONS_DB_PATH = TEMP_DB_PATH;
}

function cleanupDbFiles(dbFile: string) {
  for (const suffix of ['', '-wal', '-shm']) {
    const target = `${dbFile}${suffix}`;
    if (fs.existsSync(target)) {
      try {
        fs.unlinkSync(target);
      } catch {
        // ignore
      }
    }
  }
}

async function runTests() {
  console.log('=== INICIANDO TESTES DA ETAPA 2.1: FECHAMENTO DIÁRIO PERSISTIDO ===\n');

  const { SqliteOperationsStorage, sqliteOperationsStorage } = await import(
    '../src/server/storage/SqliteOperationsStorage.js'
  );
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sessionService } = await import('../src/server/sessionService.js');

  const diag = sqliteOperationsStorage.getStartupDiagnostics();
  assert.ok(
    !diag.dbPath.endsWith('praiapay_operations.sqlite'),
    `Banco de teste não pode apontar para o banco oficial: ${diag.dbPath}`
  );
  await sqliteOperationsStorage.assertSchemaReady();

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    sqliteOperationsStorage.seedInitialKiosksIfEmpty(INITIAL_KIOSKS);

    const kioskA = INITIAL_KIOSKS[0].id;
    const kioskB = INITIAL_KIOSKS[1].id;
    const todayIso = getBrazilDateStr();

    // Provisiona proprietário de A, gerente de A, supervisor de A, atendente de A, e proprietário de B
    const ownerA = await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskA,
      username: `owner_a_${Date.now()}`,
      password: 'Password123#2026',
      role: 'proprietario',
      name: 'Carlos Proprietário',
    });

    const ownerAToken = sessionService.createOperatorToken({
      kioskId: kioskA,
      operatorId: ownerA.id,
      name: ownerA.name,
      role: 'proprietario',
    });

    const managerAttA = await sqliteOperationsStorage.createAttendant(kioskA, {
      name: 'Marina Gerente',
      role: 'gerente',
      pin: '4589',
      performedByOperatorId: ownerA.id,
    });
    const managerSessionIdA = `sess_mgr_${Date.now()}`;
    (sqliteOperationsStorage as any).db
      .prepare(
        `INSERT INTO attendant_device_sessions (session_id, kiosk_id, attendant_id, device_id, created_at, last_active_at, revoked)
         VALUES (?, ?, ?, ?, ?, ?, 0)`
      )
      .run(managerSessionIdA, kioskA, managerAttA.id, 'DEV_MGR_A', Date.now(), Date.now());

    const managerAToken = sessionService.createOperatorToken({
      kioskId: kioskA,
      operatorId: managerAttA.id,
      attendantId: managerAttA.id,
      name: managerAttA.name,
      role: 'gerente',
      deviceId: 'DEV_MGR_A',
      sessionId: managerSessionIdA,
    });

    const supervisorAttA = await sqliteOperationsStorage.createAttendant(kioskA, {
      name: 'Sergio Supervisor',
      role: 'supervisor',
      pin: '3344',
      performedByOperatorId: ownerA.id,
    });
    const supervisorSessionIdA = `sess_sup_${Date.now()}`;
    (sqliteOperationsStorage as any).db
      .prepare(
        `INSERT INTO attendant_device_sessions (session_id, kiosk_id, attendant_id, device_id, created_at, last_active_at, revoked)
         VALUES (?, ?, ?, ?, ?, ?, 0)`
      )
      .run(supervisorSessionIdA, kioskA, supervisorAttA.id, 'DEV_SUP_A', Date.now(), Date.now());

    const supervisorAToken = sessionService.createOperatorToken({
      kioskId: kioskA,
      operatorId: supervisorAttA.id,
      attendantId: supervisorAttA.id,
      name: supervisorAttA.name,
      role: 'supervisor',
      deviceId: 'DEV_SUP_A',
      sessionId: supervisorSessionIdA,
    });

    const attendantA = await sqliteOperationsStorage.createAttendant(kioskA, {
      name: 'Lucas Atendente',
      role: 'atendente',
      pin: '1234',
      performedByOperatorId: ownerA.id,
    });
    await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
      kioskId: kioskA,
      deviceId: 'DEV_ATT_A',
      deviceLabel: 'Celular Atendente A',
      attendantId: attendantA.id,
      attendantName: attendantA.name,
      isManagerDevice: false,
      createdByOperatorId: ownerA.id,
    });
    const attendantSessionIdA = `sess_att_${Date.now()}`;
    (sqliteOperationsStorage as any).db
      .prepare(
        `INSERT INTO attendant_device_sessions (session_id, kiosk_id, attendant_id, device_id, created_at, last_active_at, revoked)
         VALUES (?, ?, ?, ?, ?, ?, 0)`
      )
      .run(attendantSessionIdA, kioskA, attendantA.id, 'DEV_ATT_A', Date.now(), Date.now());

    const attendantAToken = sessionService.createOperatorToken({
      kioskId: kioskA,
      operatorId: attendantA.id,
      attendantId: attendantA.id,
      name: attendantA.name,
      role: 'atendente',
      deviceId: 'DEV_ATT_A',
      sessionId: attendantSessionIdA,
    });

    const ownerB = await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskB,
      username: `owner_b_${Date.now()}`,
      password: 'Password123#2026',
      role: 'proprietario',
      name: 'Dono Quiosque B',
    });
    const ownerBToken = sessionService.createOperatorToken({
      kioskId: kioskB,
      operatorId: ownerB.id,
      name: ownerB.name,
      role: 'proprietario',
    });

    // -------------------------------------------------------------------------
    // 1. Autenticação obrigatória (401 sem token)
    // -------------------------------------------------------------------------
    console.log('1. Testando bloqueio de requisições não autenticadas (401)...');
    const unauthGet = await fetch(`${baseUrl}/kiosks/${kioskA}/daily-closing`);
    assert.equal(unauthGet.status, 401);
    const unauthPost = await fetch(`${baseUrl}/kiosks/${kioskA}/daily-closing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unauthPost.status, 401);

    // -------------------------------------------------------------------------
    // 2. Bloqueio de papéis não autorizados (atendente e supervisor -> 403)
    // -------------------------------------------------------------------------
    console.log('2. Testando bloqueio para atendente e supervisor (403)...');
    const attGet = await fetch(`${baseUrl}/kiosks/${kioskA}/daily-closing`, {
      headers: { Authorization: `Bearer ${attendantAToken}` },
    });
    assert.equal(attGet.status, 403);

    const attPost = await fetch(`${baseUrl}/kiosks/${kioskA}/daily-closing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${attendantAToken}` },
      body: JSON.stringify({}),
    });
    assert.equal(attPost.status, 403);

    const supGet = await fetch(`${baseUrl}/kiosks/${kioskA}/daily-closing`, {
      headers: { Authorization: `Bearer ${supervisorAToken}` },
    });
    assert.equal(supGet.status, 403);

    const supPost = await fetch(`${baseUrl}/kiosks/${kioskA}/daily-closing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${supervisorAToken}` },
      body: JSON.stringify({}),
    });
    assert.equal(supPost.status, 403);

    // -------------------------------------------------------------------------
    // 3. Isolamento estrito por quiosque (cross-kiosk -> 403)
    // -------------------------------------------------------------------------
    console.log('3. Testando isolamento entre quiosques (403)...');
    const crossGet = await fetch(`${baseUrl}/kiosks/${kioskA}/daily-closing`, {
      headers: { Authorization: `Bearer ${ownerBToken}` },
    });
    assert.equal(crossGet.status, 403);

    const crossPost = await fetch(`${baseUrl}/kiosks/${kioskA}/daily-closing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerBToken}` },
      body: JSON.stringify({}),
    });
    assert.equal(crossPost.status, 403);

    // -------------------------------------------------------------------------
    // 4. Estado inicial zerado antes de vendas (sem valores fictícios)
    // -------------------------------------------------------------------------
    console.log('4. Verificando resumo inicial zerado sem valores fictícios...');
    const initGet = await fetch(`${baseUrl}/kiosks/${kioskA}/daily-closing`, {
      headers: { Authorization: `Bearer ${ownerAToken}` },
    });
    assert.equal(initGet.status, 200);
    const initJson = (await initGet.json()) as any;
    assert.equal(initJson.summary.daySalesCount, 0);
    assert.equal(initJson.summary.daySalesSubtotal, 0);
    assert.equal(initJson.summary.dayTipsCollected, 0);
    assert.equal(initJson.summary.dayCommissionDue, 0);
    assert.equal(initJson.summary.commissionPercentage, 2.0);
    assert.equal(initJson.summary.status, 'aberto');
    assert.deepEqual(initJson.closings, []);

    // -------------------------------------------------------------------------
    // 5. Realização de vendas reais e cálculo de 2% SEM gorjetas
    // -------------------------------------------------------------------------
    console.log('5. Registrando vendas reais e conferindo cálculo de 2% excluindo gorjetas...');
    const closeComanda = async (umbrellaNum: number, subtotal: number, tip: number) => {
      const menuItem = await sqliteOperationsStorage.addMenuItem(kioskA, {
        name: `Combo Teste GS ${umbrellaNum} (${subtotal})`,
        category: 'Porções & Petiscos',
        price: subtotal,
        inStock: true,
        stockQuantity: 10,
      });
      await sqliteOperationsStorage.openComandaAtomic({
        kioskId: kioskA,
        umbrellaNumber: umbrellaNum,
        customerName: `Cliente ${umbrellaNum}`,
        customerPhone: `219999900${umbrellaNum}`,
        securityCode: '4321',
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 1000,
      });
      const placedOrder = await sqliteOperationsStorage.placeOrder({
        kioskId: kioskA,
        umbrellaNumber: umbrellaNum,
        menuItemId: menuItem.id,
        quantity: 1,
        orderedVia: 'Teclado',
      });
      await sqliteOperationsStorage.updateOrderStatus({
        kioskId: kioskA,
        orderId: placedOrder.order.id,
        newStatus: 'Pronto para entrega',
      });
      await sqliteOperationsStorage.confirmOrderReceipt({
        kioskId: kioskA,
        orderId: placedOrder.order.id,
        umbrellaNumber: umbrellaNum,
        pin: placedOrder.order.deliveryPin!,
      });
      await sqliteOperationsStorage.requestBillClosing({
        kioskId: kioskA,
        umbrellaNumber: umbrellaNum,
        peopleCount: 2,
        tipIncluded: tip > 0,
        paymentMethod: 'card_100',
      });
      await sqliteOperationsStorage.finalizeBillClosing({
        kioskId: kioskA,
        umbrellaNumber: umbrellaNum,
        paymentEntries: [{ modality: 'credito', amount: Number((subtotal + tip).toFixed(2)) }],
        posAmountReceived: Number((subtotal + tip).toFixed(2)),
        closedByAttendantId: attendantA.id,
        closedByAttendantName: attendantA.name,
        closedByDeviceId: 'DEV_ATT_A',
      });
    };

    // Venda 1: R$ 100,00 produtos + R$ 10,00 gorjeta
    await closeComanda(1, 100.0, 10.0);
    // Venda 2: R$ 250,00 produtos + R$ 25,00 gorjeta
    await closeComanda(2, 250.0, 25.0);

    const preCloseRes = await fetch(`${baseUrl}/kiosks/${kioskA}/daily-closing?date=${todayIso}`, {
      headers: { Authorization: `Bearer ${ownerAToken}` },
    });
    assert.equal(preCloseRes.status, 200);
    const preCloseJson = (await preCloseRes.json()) as any;
    assert.equal(preCloseJson.summary.daySalesCount, 2);
    assert.equal(preCloseJson.summary.daySalesSubtotal, 350);
    assert.equal(preCloseJson.summary.dayTipsCollected, 35);
    assert.equal(preCloseJson.summary.dayTotalPosReceived, 385);
    assert.equal(preCloseJson.summary.commissionPercentage, 2.0);
    // 2% exclusivamente sobre R$ 350,00 = R$ 7,00 (nunca 7,70)
    assert.equal(preCloseJson.summary.dayCommissionDue, 7.0);
    assert.equal(preCloseJson.summary.pendingSalesCount, 2);
    assert.equal(preCloseJson.summary.status, 'aberto');

    // -------------------------------------------------------------------------
    // 6. Gravação do fechamento diário ignorando valores adulterados do cliente
    // -------------------------------------------------------------------------
    console.log('6. Gravando fechamento diário no SQLite e validando proteção contra adulteração...');
    const closePostRes = await fetch(`${baseUrl}/kiosks/${kioskA}/daily-closing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerAToken}` },
      body: JSON.stringify({
        daySalesSubtotal: 99999.99,
        dayTipsCollected: 0,
        commissionDue: 1.0,
        commissionPercentage: 0.1,
        notes: 'Fechamento Turno 1',
      }),
    });
    assert.equal(closePostRes.status, 200);
    const closePostJson = (await closePostRes.json()) as any;
    assert.equal(closePostJson.success, true);
    assert.equal(closePostJson.alreadyClosed, false);
    assert.equal(closePostJson.closing.kioskId, kioskA);
    assert.equal(closePostJson.closing.closingDate, todayIso);
    assert.equal(closePostJson.closing.salesCount, 2);
    assert.equal(closePostJson.closing.daySalesSubtotal, 350);
    assert.equal(closePostJson.closing.dayTipsCollected, 35);
    assert.equal(closePostJson.closing.commissionPercentage, 2.0);
    assert.equal(closePostJson.closing.commissionDue, 7.0);
    assert.equal(closePostJson.closing.closedByOperatorId, ownerA.id);
    assert.equal(closePostJson.closing.closedByOperatorName, ownerA.name);
    assert.equal(closePostJson.closing.closedByRole, 'proprietario');
    assert.equal(closePostJson.closing.notes, 'Fechamento Turno 1');
    assert.ok(closePostJson.closing.periodEnd >= closePostJson.closing.periodStart);
    assert.equal(closePostJson.summary.status, 'fechado');
    assert.equal(closePostJson.summary.pendingSalesCount, 0);

    // -------------------------------------------------------------------------
    // 7. Reabertura do banco em nova instância e isolamento DTO público vs operador
    // -------------------------------------------------------------------------
    console.log('7. Validando persistência em nova instância SQLite e isolamento do DTO público...');
    const freshStorage = new SqliteOperationsStorage(diag.dbPath);
    const reloadedSummary = await freshStorage.getDailyClosingSummary(kioskA, todayIso);
    assert.equal(reloadedSummary.status, 'fechado');
    assert.equal(reloadedSummary.daySalesSubtotal, 350);
    assert.equal(reloadedSummary.dayTipsCollected, 35);
    assert.equal(reloadedSummary.dayCommissionDue, 7.0);
    assert.ok(reloadedSummary.latestClosing);
    assert.equal(reloadedSummary.latestClosing?.closedByOperatorName, ownerA.name);

    const authKioskRes = await fetch(`${baseUrl}/kiosks/${kioskA}`, {
      headers: { Authorization: `Bearer ${ownerAToken}` },
    });
    assert.equal(authKioskRes.status, 200);
    const authKioskJson = (await authKioskRes.json()) as any;
    assert.equal(authKioskJson.kiosk.dailyClosing.status, 'fechado');
    assert.equal(authKioskJson.kiosk.dailyClosing.daySalesSubtotal, 350);
    assert.equal(authKioskJson.kiosk.dailyClosing.commissionDue, 7.0);

    const pubKioskRes = await fetch(`${baseUrl}/kiosks/${kioskA}`);
    assert.equal(pubKioskRes.status, 200);
    const pubKioskJson = (await pubKioskRes.json()) as any;
    assert.equal(pubKioskJson.kiosk.dailyClosing, undefined);

    const auditLogs = await freshStorage.getAuditLogs(kioskA, 20);
    const closingAudit = auditLogs.find((l: any) => l.action === 'daily_cash_closing_recorded');
    assert.ok(closingAudit, 'Log de auditoria daily_cash_closing_recorded deve existir.');
    await freshStorage.close();

    // -------------------------------------------------------------------------
    // 8. Idempotência sem novas vendas no período
    // -------------------------------------------------------------------------
    console.log('8. Testando idempotência ao repetir fechamento sem novas vendas...');
    const dupPostRes = await fetch(`${baseUrl}/kiosks/${kioskA}/daily-closings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerAToken}` },
      body: JSON.stringify({}),
    });
    assert.equal(dupPostRes.status, 200);
    const dupPostJson = (await dupPostRes.json()) as any;
    assert.equal(dupPostJson.alreadyClosed, true);
    assert.equal(dupPostJson.closings.length, 1);

    // -------------------------------------------------------------------------
    // 9. Venda complementar no mesmo dia e fechamento complementar por gerente
    // -------------------------------------------------------------------------
    console.log('9. Testando venda adicional no mesmo dia e fechamento complementar pelo gerente...');
    await new Promise((r) => setTimeout(r, 15));
    // Venda 3: R$ 150,00 produtos + R$ 15,00 gorjeta
    await closeComanda(3, 150.0, 15.0);

    const afterThirdSale = await fetch(`${baseUrl}/kiosks/${kioskA}/daily-closing?date=${todayIso}`, {
      headers: { Authorization: `Bearer ${managerAToken}` },
    });
    assert.equal(afterThirdSale.status, 200);
    const afterThirdJson = (await afterThirdSale.json()) as any;
    assert.equal(afterThirdJson.summary.status, 'aberto');
    assert.equal(afterThirdJson.summary.daySalesCount, 3);
    assert.equal(afterThirdJson.summary.daySalesSubtotal, 500);
    assert.equal(afterThirdJson.summary.dayTipsCollected, 50);
    assert.equal(afterThirdJson.summary.dayCommissionDue, 10);
    assert.equal(afterThirdJson.summary.pendingSalesCount, 1);
    assert.equal(afterThirdJson.summary.pendingSalesSubtotal, 150);
    assert.equal(afterThirdJson.summary.pendingCommissionDue, 3);

    const secondCloseRes = await fetch(`${baseUrl}/kiosks/${kioskA}/daily-closing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerAToken}` },
      body: JSON.stringify({ notes: 'Fechamento complementar noite' }),
    });
    assert.equal(secondCloseRes.status, 200);
    const secondCloseJson = (await secondCloseRes.json()) as any;
    assert.equal(secondCloseJson.alreadyClosed, false);
    assert.equal(secondCloseJson.closing.salesCount, 1);
    assert.equal(secondCloseJson.closing.daySalesSubtotal, 150);
    assert.equal(secondCloseJson.closing.dayTipsCollected, 15);
    assert.equal(secondCloseJson.closing.commissionDue, 3);
    assert.equal(secondCloseJson.closing.closedByOperatorName, 'Marina Gerente');
    assert.equal(secondCloseJson.closing.closedByRole, 'gerente');
    assert.equal(secondCloseJson.summary.status, 'fechado');
    assert.equal(secondCloseJson.summary.daySalesSubtotal, 500);
    assert.equal(secondCloseJson.summary.dayCommissionDue, 10);
    assert.equal(secondCloseJson.closings.length, 2);

    // -------------------------------------------------------------------------
    // 10. Auditoria estática: ausência de valores fictícios no frontend/dados
    // -------------------------------------------------------------------------
    console.log('10. Conferindo ausência de valores fictícios em dados e telas...');
    const filesToInspect = [
      'src/data/kiosksData.ts',
      'src/components/kiosk/KioskDashboardScreen.tsx',
      'src/components/kiosk/KioskComissoesDiarioScreen.tsx',
      'src/components/MobileKiosksOperator.tsx',
      'src/apps/AppPraiaPayQuiosque.tsx',
      'src/App.tsx',
    ];
    for (const rel of filesToInspect) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf-8');
      assert.ok(!content.includes('2450.0'), `${rel} não deve conter 2450.0 fictício.`);
      assert.ok(!content.includes('49.0'), `${rel} não deve conter 49.0 fictício.`);
      assert.ok(!content.includes('PIX-PRAIA-'), `${rel} não deve conter PIX-PRAIA- simulado.`);
      assert.ok(
        !content.includes('simular_bloqueio_dia_seguinte'),
        `${rel} não deve conter simular_bloqueio_dia_seguinte.`
      );
    }

    console.log('\n✅ TODOS OS 10 TESTES DA ETAPA 2.1 FORAM APROVADOS!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sqliteOperationsStorage.close();
    cleanupDbFiles(diag.dbPath);
  }
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes da Etapa 2.1:', err);
  cleanupDbFiles(process.env.OPERATIONS_DB_PATH || TEMP_DB_PATH);
  process.exit(1);
});
