/**
 * PRAIAPAY — Suíte de Testes Isolados: Etapa E1 (Cliente HTTP AdminApiClient para Cobrança)
 *
 * Verifica em servidor Express isolado com SQLite temporário:
 * 1. Autenticação e guarda de sessão/token no AdminApiClient.
 * 2. Validação local de kioskId vazio sem disparar requisição inválida.
 * 3. Consumo tipado de todos os 8 métodos da Etapa E1:
 *    - getDelinquentKiosks
 *    - evaluateDelinquency
 *    - getKioskBillingCycles
 *    - getKioskBillingPayments
 *    - recordKioskBillingPayment (parcial, duplicado/idempotente e quitação com reativação)
 *    - evaluateKioskReactivation
 *    - exportKioskBillingJson
 *    - exportKioskBillingCsv (parsing de Content-Disposition, Content-Type e CSV formula escape)
 * 4. Tratamento de erro JSON mesmo em exportKioskBillingCsv (HTTP 404/400).
 * 5. RBAC: auditor_financeiro consegue consultar e exportar, mas recebe 403 em escrita SEM invalidar a sessão.
 * 6. HTTP 401 (token revogado/inválido) limpa token e dispara onSessionInvalidated.
 * 7. Integridade byte a byte dos bancos oficiais .data/praiapay_*.sqlite*.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { generateBiweeklyCycleForKiosk } from '../src/server/billingCycleEngineService.js';
import { AdminApiClient } from '../src/services/adminApiClient.js';
import type { KioskProfile } from '../src/data/kiosksData.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function sha256File(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function makeTestKiosk(id: string, commissionPercentage = 2.0): KioskProfile {
  return {
    id,
    code: `ET5-${id.slice(-4).toUpperCase()}`,
    name: `Quiosque Teste ${id}`,
    legalName: `Quiosque ${id} Ltda`,
    documentType: 'CNPJ',
    documentNumber: '12345678000199',
    beach: 'Ipanema',
    address: 'Av. Vieira Souto, 500',
    city: 'Rio de Janeiro',
    state: 'RJ',
    phone: '21999990000',
    email: `${id}@praiapay.test`,
    region: 'Sudeste',
    totalUmbrellas: 4,
    occupiedUmbrellas: 0,
    activeOrdersCount: 0,
    avgWaitMinutes: 10,
    monthlyRevenue: 0,
    monthlyGrowthPercent: 0,
    targetGrowthPercent: 15,
    monetizationModel: 'percentage',
    fixedMonthlyFee: 0,
    commissionPercentage,
    managerName: 'Gerente E1',
    managerPin: '2468',
    rating: 4.9,
    trialDaysLeft: 0,
    trialStartDate: '01/01/2026',
    isTrialActive: false,
    attendants: [],
    menu: [],
    umbrellas: Array.from({ length: 4 }, (_, idx) => ({
      umbrellaNumber: idx + 1,
      qrCodeHash: `QR-${id}-${idx + 1}`,
      status: 'Livre' as const,
      customerName: '',
      customerPhone: '',
      securityCode: '',
      locationEnabled: true,
      coordinates: '',
      peopleCount: 1,
      limitMode: 'total' as const,
      spendingLimit: 0,
      checkInTime: '',
    })),
    orders: [],
  };
}

async function runTests() {
  console.log('=== Iniciando testes Etapa E1 — AdminApiClient Billing ===');

  const officialFiles = [
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite-shm'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite-wal'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite-shm'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite-wal'),
  ];
  const hashesBefore = officialFiles.map((file) => sha256File(file));

  const express = (await import('express')).default;
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { sessionService } = await import('../src/server/sessionService.js');

  await sqliteOperationsStorage.assertSchemaReady();
  const tempDbPath = process.env.OPERATIONS_DB_PATH!;

  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const adminBaseUrl = `http://127.0.0.1:${port}/api/admin`;

  try {
    const superAdminEmail = `super_e1_${Date.now()}@praiapay.test`;
    const superAdminPassword = 'SuperPasswordE1!2026';
    const superAdmin = await sqliteOperationsStorage.createAdminUser!({
      email: superAdminEmail,
      name: 'Superadmin E1',
      role: 'superadmin',
      password: superAdminPassword,
    });

    const auditorEmail = `auditor_e1_${Date.now()}@praiapay.test`;
    const auditorPassword = 'AuditorPasswordE1!2026';
    await sqliteOperationsStorage.createAdminUser!({
      email: auditorEmail,
      name: 'Auditor Financeiro E1',
      role: 'auditor_financeiro',
      password: auditorPassword,
    });

    const kiosk = makeTestKiosk(`e1-kiosk-${Date.now()}`, 2.0);
    await sqliteOperationsStorage.createKiosk!(kiosk);

    const rawDb = new DatabaseSync(tempDbPath);
    rawDb
      .prepare(
        `INSERT INTO daily_closings (
          id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
          commission_percentage, commission_due, status, closed_at,
          umbrella_number, payment_status, settlement_mode
        ) VALUES (?, ?, '2026-11-05', 500.00, 50.00, 2.00, 10.00, 'aberto', ?, 1, 'pago', 'fatura_manual')`
      )
      .run('cls-e1-q1', kiosk.id, Date.parse('2026-11-05T14:00:00.000-03:00'));
    rawDb.close();

    await sqliteOperationsStorage.saveClosedReceipt!({
      id: 'rcpt-e1-1',
      kioskId: kiosk.id,
      umbrellaNumber: 1,
      customerName: '=EVIL()',
      customerPhone: '(21) 99999-1111',
      items: [],
      subtotal: 500,
      tipIncluded: true,
      tipAmount: 50,
      totalAmount: 550,
      peopleCount: 2,
      amountPerPerson: 275,
      paymentMethod: 'card_100',
      finalizedAt: Date.parse('2026-11-05T15:00:00.000-03:00'),
      status: 'cobrado_concluido',
      successMessage: 'Comanda encerrada',
      thankYouMessage: 'Obrigado!',
      isReadOnly: true,
    });

    // Ciclo 2026-11-Q1 -> dueDate = 2026-11-21 -> 15 dias corridos após vencimento = 2026-12-06
    const generated = await generateBiweeklyCycleForKiosk(sqliteOperationsStorage, {
      kioskId: kiosk.id,
      cycleKey: '2026-11-Q1',
      asOfDate: '2026-11-22',
      asOfMs: Date.parse('2026-11-22T10:00:00.000-03:00'),
    });
    assert.equal(generated.cycle.netCommissionDue, 10);
    const cycleId = generated.cycle.id;

    const client = new AdminApiClient(adminBaseUrl);

    // 1. Chamada sem autenticação retorna 401 e sessionExpired
    const unauthRes = await client.getDelinquentKiosks({ kioskId: kiosk.id, asOfDate: '2026-12-06' });
    assert.equal(unauthRes.success, false);
    assert.equal(unauthRes.statusCode, 401);
    assert.equal(unauthRes.sessionExpired, true);

    // 2. Validação de kioskId vazio nos métodos por quiosque
    const emptyCycles = await client.getKioskBillingCycles('   ');
    assert.equal(emptyCycles.success, false);
    assert.equal(emptyCycles.statusCode, 400);

    const emptyPayments = await client.getKioskBillingPayments('');
    assert.equal(emptyPayments.success, false);
    assert.equal(emptyPayments.statusCode, 400);

    const emptyCsv = await client.exportKioskBillingCsv('');
    assert.equal(emptyCsv.success, false);
    assert.equal(emptyCsv.statusCode, 400);

    // 3. Login como superadmin
    const loginRes = await client.login(superAdminEmail, superAdminPassword);
    assert.equal(loginRes.success, true);
    assert.equal(loginRes.statusCode, 200);
    assert.ok(client.getToken());

    // 4. getDelinquentKiosks antes e no marco de 15 dias
    const beforeThreshold = await client.getDelinquentKiosks({
      kioskId: kiosk.id,
      asOfDate: '2026-12-05',
    });
    assert.equal(beforeThreshold.success, true);
    assert.equal(beforeThreshold.statusCode, 200);
    assert.equal(beforeThreshold.data?.count, 0);

    const atThreshold = await client.getDelinquentKiosks({
      kioskId: kiosk.id,
      asOfDate: '2026-12-06',
    });
    assert.equal(atThreshold.success, true);
    assert.equal(atThreshold.data?.count, 1);
    assert.equal(atThreshold.data?.delinquentKiosks[0].kioskId, kiosk.id);
    assert.equal(atThreshold.data?.delinquentKiosks[0].totalOverdueRemaining, 10);

    // 5. evaluateDelinquency suspende quiosque elegível
    const evalRes = await client.evaluateDelinquency({
      kioskId: kiosk.id,
      asOfDate: '2026-12-06',
      justification: 'Auditoria Etapa E1',
    });
    assert.equal(evalRes.success, true);
    assert.equal(evalRes.statusCode, 200);
    assert.equal(evalRes.data?.suspendedCount, 1);

    // 6. getKioskBillingCycles confirma status suspenso e dados do demonstrativo
    const cyclesRes = await client.getKioskBillingCycles(kiosk.id, { limit: 10 });
    assert.equal(cyclesRes.success, true);
    assert.equal(cyclesRes.statusCode, 200);
    assert.equal(cyclesRes.data?.kioskId, kiosk.id);
    assert.equal(cyclesRes.data?.kioskStatus, 'suspenso');
    assert.equal(cyclesRes.data?.billingStatus, 'suspenso_inadimplencia');
    assert.equal(cyclesRes.data?.cycles.length, 1);
    assert.equal(cyclesRes.data?.cycles[0].id, cycleId);
    assert.equal(cyclesRes.data?.cycles[0].remainingAmount, 10);

    // 7. recordKioskBillingPayment parcial (R$ 4,00) -> 201, não reativa ainda
    const partialPayRes = await client.recordKioskBillingPayment(kiosk.id, {
      cycleId,
      idempotencyKey: 'pay-e1-partial-1',
      amount: 4,
      paymentMethod: 'pix',
      paymentReference: 'PIX-E1-001',
      notes: 'Pagamento parcial 1',
      asOfDate: '2026-12-06',
    });
    assert.equal(partialPayRes.success, true);
    assert.equal(partialPayRes.statusCode, 201);
    assert.equal(partialPayRes.data?.isDuplicate, false);
    assert.equal(partialPayRes.data?.reactivated, false);
    assert.equal(partialPayRes.data?.cycle.remainingAmount, 6);

    // Repetição idempotente -> 200, isDuplicate = true
    const dupPayRes = await client.recordKioskBillingPayment(kiosk.id, {
      cycleId,
      idempotencyKey: 'pay-e1-partial-1',
      amount: 4,
      paymentMethod: 'pix',
      asOfDate: '2026-12-06',
    });
    assert.equal(dupPayRes.success, true);
    assert.equal(dupPayRes.statusCode, 200);
    assert.equal(dupPayRes.data?.isDuplicate, true);

    // 8. getKioskBillingPayments lista pagamento confirmado
    const paymentsListRes = await client.getKioskBillingPayments(kiosk.id, {
      cycleId,
      status: 'confirmado',
    });
    assert.equal(paymentsListRes.success, true);
    assert.equal(paymentsListRes.statusCode, 200);
    assert.equal(paymentsListRes.data?.payments.length, 1);
    assert.equal(paymentsListRes.data?.payments[0].amount, 4);
    assert.equal(paymentsListRes.data?.payments[0].paymentReference, 'PIX-E1-001');

    // 9. Quitação do restante (R$ 6,00) -> reativa automaticamente
    const settlePayRes = await client.recordKioskBillingPayment(kiosk.id, {
      cycleId,
      idempotencyKey: 'pay-e1-settle-2',
      amount: 6,
      paymentMethod: 'transferencia',
      paymentReference: null,
      notes: null,
      asOfDate: '2026-12-06',
    });
    assert.equal(settlePayRes.success, true);
    assert.equal(settlePayRes.statusCode, 201);
    assert.equal(settlePayRes.data?.reactivated, true);
    assert.equal(settlePayRes.data?.kioskStatus, 'ativo');
    assert.equal(settlePayRes.data?.cycle.status, 'pago');
    assert.equal(settlePayRes.data?.cycle.remainingAmount, 0);

    // 10. evaluateKioskReactivation confirma estado regular idempotente
    const reactivateRes = await client.evaluateKioskReactivation(kiosk.id, {
      asOfDate: '2026-12-06',
      justification: 'Reavaliação E1',
    });
    assert.equal(reactivateRes.success, true);
    assert.equal(reactivateRes.statusCode, 200);
    assert.equal(reactivateRes.data?.newOperationalStatus, 'ativo');

    // 11. exportKioskBillingJson retorna overview completo + filename (inclui data efetiva de paidAt)
    const todayBrazilDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    const exportEndDate = todayBrazilDate >= '2026-11-30' ? todayBrazilDate : '2026-11-30';
    const jsonExportRes = await client.exportKioskBillingJson(kiosk.id, {
      startDate: '2026-11-01',
      endDate: exportEndDate,
    });
    assert.equal(jsonExportRes.success, true);
    assert.equal(jsonExportRes.statusCode, 200);
    assert.ok(jsonExportRes.data?.filename.endsWith('.json'));
    assert.equal(jsonExportRes.data?.kiosk.id, kiosk.id);
    assert.equal(jsonExportRes.data?.cycles.length, 1);
    assert.equal(jsonExportRes.data?.payments.length, 2);
    assert.equal(jsonExportRes.data?.sales.length, 1);
    assert.equal(jsonExportRes.data?.closedReceipts.length, 1);
    assert.equal(jsonExportRes.data?.summary.totalPaidAmount, 10);

    // 12. exportKioskBillingCsv faz parse de Content-Disposition, Content-Type e mantém proteção CSV
    const csvExportRes = await client.exportKioskBillingCsv(kiosk.id, {
      startDate: '2026-11-01',
      endDate: exportEndDate,
    });
    assert.equal(csvExportRes.success, true);
    assert.equal(csvExportRes.statusCode, 200);
    assert.ok(csvExportRes.data?.filename.endsWith('.csv'));
    assert.ok(csvExportRes.data?.contentType.includes('text/csv'));
    assert.ok(csvExportRes.data?.csvContent.includes('DEMONSTRATIVO_CICLO'));
    assert.ok(csvExportRes.data?.csvContent.includes('PAGAMENTO_CICLO'));
    assert.ok(csvExportRes.data?.csvContent.includes("'=EVIL()"));

    // 13. exportKioskBillingCsv em quiosque inexistente trata erro JSON 404
    const missingCsvRes = await client.exportKioskBillingCsv('kiosk-inexistente-e1');
    assert.equal(missingCsvRes.success, false);
    assert.equal(missingCsvRes.statusCode, 404);
    assert.ok(missingCsvRes.errorMessage?.includes('não encontrado'));

    // 14. RBAC auditor_financeiro: leitura/exportação permitidas; escrita retorna 403 sem limpar sessão
    const auditorLogin = await client.login(auditorEmail, auditorPassword);
    assert.equal(auditorLogin.success, true);

    const auditorRead = await client.getDelinquentKiosks({ asOfDate: '2026-12-06' });
    assert.equal(auditorRead.success, true);

    const auditorCsv = await client.exportKioskBillingCsv(kiosk.id);
    assert.equal(auditorCsv.success, true);

    let invalidatedBy403 = false;
    client.onSessionInvalidated(() => {
      invalidatedBy403 = true;
    });

    const auditorWrite = await client.evaluateDelinquency({ asOfDate: '2026-12-06' });
    assert.equal(auditorWrite.success, false);
    assert.equal(auditorWrite.statusCode, 403);
    assert.equal(auditorWrite.sessionExpired, undefined);
    assert.equal(invalidatedBy403, false);
    assert.ok(client.getToken(), 'Token do auditor não deve ser descartado em erro 403 de RBAC');

    // 15. Token inválido/revogado (HTTP 401) limpa token e dispara onSessionInvalidated
    let invalidatedReason = '';
    client.onSessionInvalidated((reason) => {
      invalidatedReason = reason;
    });
    const fakeToken = sessionService.createAdminToken({
      adminId: superAdmin.id,
      email: superAdmin.email,
      name: superAdmin.name,
      role: 'superadmin',
      tokenVersion: (superAdmin.tokenVersion ?? 1) + 99,
    });
    client.setToken(fakeToken);

    const revokedRes = await client.getDelinquentKiosks();
    assert.equal(revokedRes.success, false);
    assert.equal(revokedRes.statusCode, 401);
    assert.equal(revokedRes.sessionExpired, true);
    assert.equal(client.getToken(), null);
    assert.ok(invalidatedReason.length > 0);

    // 16. Verificação de integridade dos bancos oficiais
    const hashesAfter = officialFiles.map((file) => sha256File(file));
    assert.deepEqual(hashesAfter, hashesBefore, 'Bancos oficiais .data/*.sqlite* foram modificados!');

    console.log('✅ Todos os testes Etapa E1 (AdminApiClient Billing) passaram com sucesso!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes Etapa E1:', err);
  process.exit(1);
});
