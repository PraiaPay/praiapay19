/**
 * PRAIAPAY — Suíte de Testes Isolados: Etapa B (Motor de Cobrança Quinzenal)
 *
 * Cobre integralmente em bancos temporários isolados (SQLite e PostgreSQL/PGlite):
 * 1. Janelas quinzenais por calendário (Ciclo 1: 01–15; Ciclo 2: 16–fim do mês; vencimento +5 dias).
 * 2. Consolidação de vendas pagas (`payment_status = 'pago'`) excluindo gorjetas (10%), cancelamentos e estornos.
 * 3. Alíquota padrão de 2% e personalizada por quiosque (ex.: 3.5% e 0%).
 * 4. Prevenção de duplicidade (`UNIQUE (kiosk_id, cycle_key)`) e reprocessamento idempotente sem duplicar cobranças.
 * 5. Atualização de status conforme saldo e vencimento (`aberto`, `emitido`, `parcialmente_pago`, `pago`, `vencido`, `sem_movimento`).
 * 6. Manutenção da frequência `quinzenal` após 90 dias (sem mudança automática para mensal).
 * 7. Respeito estrito às restrições: sem suspensão de quiosques, sem avisos/e-mails e bancos oficiais intactos.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  calculateCommission,
  listCalendarBiweeklyCyclesInRange,
  MONTHLY_BILLING_EVALUATION_MS,
  resolveBiweeklyCycleStatus,
  resolveCalendarBiweeklyCycle,
  resolvePreviousClosedBiweeklyCycle,
} from '../src/server/utils/financialMath.js';
import {
  cycleKeyToReferenceDate,
  generateBiweeklyCycleForKiosk,
  generateBiweeklyCyclesBatch,
  listKioskBillingStatements,
  refreshBiweeklyCycleStatuses,
  reprocessBiweeklyCycle,
} from '../src/server/billingCycleEngineService.js';
import { SqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { PostgresOperationsStorage } from '../src/server/storage/PostgresOperationsStorage.js';
import { runPendingMigrations } from '../src/db/migrator.js';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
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

function makeTestKiosk(id: string, commissionPercentage: number): KioskProfile {
  return {
    id,
    code: `ETB-${id.slice(-4).toUpperCase()}`,
    name: `Quiosque ${id}`,
    legalName: `Quiosque ${id} Ltda`,
    documentType: 'CNPJ',
    documentNumber: '12345678000199',
    beach: 'Ipanema',
    address: 'Av. Vieira Souto, 200',
    city: 'Rio de Janeiro',
    state: 'RJ',
    phone: '21999990000',
    email: `${id}@praiapay.test`,
    region: 'Sudeste',
    totalUmbrellas: 12,
    occupiedUmbrellas: 0,
    activeOrdersCount: 0,
    avgWaitMinutes: 12,
    monthlyRevenue: 0,
    monthlyGrowthPercent: 0,
    targetGrowthPercent: 20,
    monetizationModel: 'percentage',
    fixedMonthlyFee: 0,
    commissionPercentage,
    managerName: 'Gestor Teste',
    rating: 5.0,
    trialDaysLeft: 0,
    trialStartDate: '01/01/2026',
    isTrialActive: false,
    attendants: [],
    menu: [],
    umbrellas: [],
    orders: [],
  };
}

function testPureEngineRules() {
  console.log('1. Validando regras puras de janelas quinzenais, intervalo e transições de status...');

  // Último ciclo encerrado a partir de várias datas de referência
  const fromNov16 = resolvePreviousClosedBiweeklyCycle('2026-11-16');
  assert.equal(fromNov16.cycleKey, '2026-11-Q1');
  assert.equal(fromNov16.periodStartDate, '2026-11-01');
  assert.equal(fromNov16.periodEndDate, '2026-11-15');
  assert.equal(fromNov16.issuedDate, '2026-11-16');
  assert.equal(fromNov16.dueDate, '2026-11-21');

  const fromDec01 = resolvePreviousClosedBiweeklyCycle('2026-12-01');
  assert.equal(fromDec01.cycleKey, '2026-11-Q2');
  assert.equal(fromDec01.periodStartDate, '2026-11-16');
  assert.equal(fromDec01.periodEndDate, '2026-11-30');
  assert.equal(fromDec01.issuedDate, '2026-12-01');
  assert.equal(fromDec01.dueDate, '2026-12-06');

  const fromJan03 = resolvePreviousClosedBiweeklyCycle('2027-01-03');
  assert.equal(fromJan03.cycleKey, '2026-12-Q2');
  assert.equal(fromJan03.periodStartDate, '2026-12-16');
  assert.equal(fromJan03.periodEndDate, '2026-12-31');
  assert.equal(fromJan03.issuedDate, '2027-01-01');
  assert.equal(fromJan03.dueDate, '2027-01-06');

  const fromMar01Leap = resolvePreviousClosedBiweeklyCycle('2028-03-01');
  assert.equal(fromMar01Leap.cycleKey, '2028-02-Q2');
  assert.equal(fromMar01Leap.periodEndDate, '2028-02-29');

  // Conversão de cycleKey
  assert.equal(cycleKeyToReferenceDate('2026-11-Q1'), '2026-11-01');
  assert.equal(cycleKeyToReferenceDate('2026-11-Q2'), '2026-11-16');
  assert.throws(() => cycleKeyToReferenceDate('2026-13-Q1'));
  assert.throws(() => cycleKeyToReferenceDate('2026-11-Q3'));

  // Enumeração de janelas entre dezembro/2026 e janeiro/2027
  const range = listCalendarBiweeklyCyclesInRange('2026-12-05', '2027-01-20');
  assert.deepEqual(
    range.map((w) => w.cycleKey),
    ['2026-12-Q1', '2026-12-Q2', '2027-01-Q1', '2027-01-Q2']
  );

  // Transições determinísticas de status
  assert.equal(
    resolveBiweeklyCycleStatus({
      periodEndDate: '2026-11-15',
      dueDate: '2026-11-21',
      asOfDate: '2026-11-12',
      salesCount: 3,
      netCommissionDue: 10,
      paidAmount: 0,
    }),
    'aberto'
  );
  assert.equal(
    resolveBiweeklyCycleStatus({
      periodEndDate: '2026-11-15',
      dueDate: '2026-11-21',
      asOfDate: '2026-11-16',
      salesCount: 3,
      netCommissionDue: 10,
      paidAmount: 0,
    }),
    'emitido'
  );
  assert.equal(
    resolveBiweeklyCycleStatus({
      periodEndDate: '2026-11-15',
      dueDate: '2026-11-21',
      asOfDate: '2026-11-21',
      salesCount: 3,
      netCommissionDue: 10,
      paidAmount: 4.5,
    }),
    'parcialmente_pago'
  );
  assert.equal(
    resolveBiweeklyCycleStatus({
      periodEndDate: '2026-11-15',
      dueDate: '2026-11-21',
      asOfDate: '2026-11-22',
      salesCount: 3,
      netCommissionDue: 10,
      paidAmount: 4.5,
    }),
    'vencido'
  );
  assert.equal(
    resolveBiweeklyCycleStatus({
      periodEndDate: '2026-11-15',
      dueDate: '2026-11-21',
      asOfDate: '2026-11-25',
      salesCount: 3,
      netCommissionDue: 10,
      paidAmount: 10,
    }),
    'pago'
  );
  assert.equal(
    resolveBiweeklyCycleStatus({
      periodEndDate: '2026-11-15',
      dueDate: '2026-11-21',
      asOfDate: '2026-11-16',
      salesCount: 0,
      netCommissionDue: 0,
      paidAmount: 0,
    }),
    'sem_movimento'
  );
  assert.equal(
    resolveBiweeklyCycleStatus({
      periodEndDate: '2026-11-15',
      dueDate: '2026-11-21',
      asOfDate: '2026-11-25',
      salesCount: 2,
      netCommissionDue: 10,
      paidAmount: 0,
      existingStatus: 'cancelado',
    }),
    'cancelado'
  );
}

async function testSqliteIsolated() {
  console.log('2. Testando Motor de Cobrança Quinzenal (Etapa B) em SQLite temporário isolado...');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'praiapay-etapa-b-sqlite-'));
  const tempDbPath = path.join(tempDir, 'etapa_b_test.sqlite');
  let storage: SqliteOperationsStorage | null = null;

  try {
    storage = new SqliteOperationsStorage(tempDbPath);

    const kioskDefault = makeTestKiosk('sql-b-default', 2.0);
    const kioskCustom = makeTestKiosk('sql-b-custom', 3.5);
    const kioskZeroRate = makeTestKiosk('sql-b-zero', 0);
    const kioskIdle = makeTestKiosk('sql-b-idle', 2.0);

    await storage.createKiosk(kioskDefault);
    await storage.createKiosk(kioskCustom);
    await storage.createKiosk(kioskZeroRate);
    await storage.createKiosk(kioskIdle);

    // Ajusta billing_started_at do kioskDefault para 120 dias atrás (elegível para avaliação mensal, mas NÃO deve mudar automaticamente)
    const oldStartMs = Date.parse('2026-07-01T10:00:00.000-03:00');
    const oldEligibleMs = oldStartMs + MONTHLY_BILLING_EVALUATION_MS;
    const rawDb = new DatabaseSync(tempDbPath);
    rawDb
      .prepare(
        `UPDATE kiosks
         SET billing_started_at = ?, monthly_billing_eligible_at = ?
         WHERE id = ?`
      )
      .run(oldStartMs, oldEligibleMs, kioskDefault.id);

    // Insere vendas de Q1 (2026-11-01..15) e Q2 (2026-11-16..30) para testar consolidação exata
    const insertClosing = rawDb.prepare(`
      INSERT INTO daily_closings (
        id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
        commission_percentage, commission_due, status, closed_at,
        umbrella_number, payment_status, settlement_mode
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'aberto', ?, ?, ?, 'fatura_manual')
    `);

    // Q1 pagos do kioskDefault (2.0%): 250.00 + 150.00 = 400.00 subtotal (gorjetas 40.00 excluídas), comissão = 8.00
    insertClosing.run(
      'cls-def-1',
      kioskDefault.id,
      '2026-11-03',
      250.0,
      25.0,
      2.0,
      5.0,
      Date.parse('2026-11-03T14:00:00.000-03:00'),
      1,
      'pago'
    );
    insertClosing.run(
      'cls-def-2',
      kioskDefault.id,
      '2026-11-08',
      150.0,
      15.0,
      2.0,
      3.0,
      Date.parse('2026-11-08T16:00:00.000-03:00'),
      2,
      'pago'
    );
    // Cancelado e estornado no mesmo período Q1 (devem ser estritamente excluídos)
    insertClosing.run(
      'cls-def-canc',
      kioskDefault.id,
      '2026-11-09',
      100.0,
      10.0,
      2.0,
      2.0,
      Date.parse('2026-11-09T12:00:00.000-03:00'),
      3,
      'cancelado'
    );
    insertClosing.run(
      'cls-def-est',
      kioskDefault.id,
      '2026-11-10',
      80.0,
      8.0,
      2.0,
      1.6,
      Date.parse('2026-11-10T15:00:00.000-03:00'),
      4,
      'estornado'
    );
    // Venda de Q2 (2026-11-18) NÃO pode contaminar Q1
    insertClosing.run(
      'cls-def-q2',
      kioskDefault.id,
      '2026-11-18',
      500.0,
      50.0,
      2.0,
      10.0,
      Date.parse('2026-11-18T11:00:00.000-03:00'),
      5,
      'pago'
    );

    // Kiosk custom (3.5%) com venda em Q1
    insertClosing.run(
      'cls-cus-1',
      kioskCustom.id,
      '2026-11-05',
      200.0,
      20.0,
      3.5,
      7.0,
      Date.parse('2026-11-05T13:00:00.000-03:00'),
      1,
      'pago'
    );

    // Kiosk zero rate (0%) com venda em Q1
    insertClosing.run(
      'cls-zer-1',
      kioskZeroRate.id,
      '2026-11-06',
      300.0,
      30.0,
      0.0,
      0.0,
      Date.parse('2026-11-06T13:00:00.000-03:00'),
      1,
      'pago'
    );

    // 2.1 Geração em aberto enquanto Q1 ainda está em curso (2026-11-11)
    const openRun = await generateBiweeklyCycleForKiosk(storage, {
      kioskId: kioskDefault.id,
      referenceDate: '2026-11-10',
      asOfDate: '2026-11-11',
      asOfMs: Date.parse('2026-11-11T18:00:00.000-03:00'),
    });
    assert.equal(openRun.created, true);
    assert.equal(openRun.cycle.cycleKey, '2026-11-Q1');
    assert.equal(openRun.cycle.status, 'aberto');
    assert.equal(openRun.cycle.salesCount, 2);
    assert.equal(openRun.cycle.productsSubtotal, 400.0);
    assert.equal(openRun.cycle.tipsExcludedTotal, 40.0);
    assert.equal(openRun.cycle.cancelledExcludedCount, 2);
    assert.equal(openRun.cycle.cancelledExcludedTotal, 180.0);
    assert.equal(openRun.cycle.commissionPercentage, 2.0);
    assert.equal(openRun.cycle.grossCommissionDue, 8.0);
    assert.equal(openRun.cycle.netCommissionDue, 8.0);
    assert.equal(openRun.cycle.remainingAmount, 8.0);
    assert.equal(openRun.cycle.issuedDate, '2026-11-16');
    assert.equal(openRun.cycle.dueDate, '2026-11-21');
    // Verifica que 90 dias já passaram, mas billing_frequency permaneceu quinzenal
    assert.equal(openRun.monthlyEvaluationEligible, true);
    assert.equal(openRun.kioskBillingFrequency, 'quinzenal');
    const metaAfter = await storage.getKioskBillingMetadata(kioskDefault.id);
    assert.equal(metaAfter?.billingFrequency, 'quinzenal');

    // 2.2 Nova venda em Q1 no dia 2026-11-14 e reprocessamento no dia de emissão (2026-11-16)
    insertClosing.run(
      'cls-def-3',
      kioskDefault.id,
      '2026-11-14',
      100.0,
      10.0,
      2.0,
      2.0,
      Date.parse('2026-11-14T15:00:00.000-03:00'),
      6,
      'pago'
    );

    const reprocessEmit = await reprocessBiweeklyCycle(storage, {
      kioskId: kioskDefault.id,
      cycleKey: '2026-11-Q1',
      asOfDate: '2026-11-16',
      asOfMs: Date.parse('2026-11-16T08:00:00.000-03:00'),
    });
    assert.equal(reprocessEmit.created, false);
    assert.equal(reprocessEmit.updated, true);
    assert.equal(reprocessEmit.cycle.id, openRun.cycle.id);
    assert.equal(reprocessEmit.cycle.status, 'emitido');
    assert.equal(reprocessEmit.cycle.salesCount, 3);
    assert.equal(reprocessEmit.cycle.productsSubtotal, 500.0);
    assert.equal(reprocessEmit.cycle.tipsExcludedTotal, 50.0);
    assert.equal(reprocessEmit.cycle.grossCommissionDue, 10.0);
    assert.equal(reprocessEmit.cycle.netCommissionDue, 10.0);
    assert.equal(reprocessEmit.cycle.remainingAmount, 10.0);

    // 2.3 Reprocessamento idempotente imediato não altera nada e não duplica linhas
    const reprocessNoop = await reprocessBiweeklyCycle(storage, {
      kioskId: kioskDefault.id,
      cycleKey: '2026-11-Q1',
      asOfDate: '2026-11-16',
      asOfMs: Date.parse('2026-11-16T08:05:00.000-03:00'),
    });
    assert.equal(reprocessNoop.created, false);
    assert.equal(reprocessNoop.updated, false);
    const cyclesDefault = await listKioskBillingStatements(storage, { kioskId: kioskDefault.id });
    assert.equal(cyclesDefault.length, 1);

    // Verifica vínculo das vendas consolidadas
    const linkedClosings = await storage.getBillingCycleClosings(reprocessEmit.cycle.id);
    assert.equal(linkedClosings.filter((c) => c.paymentStatus === 'pago').length, 3);

    // 2.4 Estorno superveniente antes de pagamento -> recalcula comissão corretamente no reprocessamento
    rawDb
      .prepare("UPDATE daily_closings SET payment_status = 'estornado' WHERE id = ?")
      .run('cls-def-3');
    const afterRefund = await reprocessBiweeklyCycle(storage, {
      kioskId: kioskDefault.id,
      cycleKey: '2026-11-Q1',
      asOfDate: '2026-11-17',
      asOfMs: Date.parse('2026-11-17T09:00:00.000-03:00'),
    });
    assert.equal(afterRefund.cycle.salesCount, 2);
    assert.equal(afterRefund.cycle.productsSubtotal, 400.0);
    assert.equal(afterRefund.cycle.cancelledExcludedCount, 3);
    assert.equal(afterRefund.cycle.cancelledExcludedTotal, 280.0);
    assert.equal(afterRefund.cycle.netCommissionDue, 8.0);
    assert.equal(afterRefund.cycle.remainingAmount, 8.0);
    assert.equal(afterRefund.cycle.status, 'emitido');

    // 2.5 Pagamento parcial confirmado dentro do vencimento -> status 'parcialmente_pago'
    const nowPay1 = Date.parse('2026-11-18T11:00:00.000-03:00');
    rawDb
      .prepare(
        `INSERT INTO kiosk_billing_payments (
          id, cycle_id, kiosk_id, idempotency_key, amount, payment_method, status, paid_at, created_at
        ) VALUES (?, ?, ?, ?, ?, 'pix', 'confirmado', ?, ?)`
      )
      .run('pay-b-1', afterRefund.cycle.id, kioskDefault.id, 'idem-b-1', 3.0, nowPay1, nowPay1);

    const partialRefresh = await refreshBiweeklyCycleStatuses(storage, {
      kioskId: kioskDefault.id,
      asOfDate: '2026-11-19',
      asOfMs: Date.parse('2026-11-19T12:00:00.000-03:00'),
    });
    assert.equal(partialRefresh.evaluatedCount, 1);
    assert.equal(partialRefresh.updatedCount, 1);
    assert.equal(partialRefresh.cycles[0].paidAmount, 3.0);
    assert.equal(partialRefresh.cycles[0].remainingAmount, 5.0);
    assert.equal(partialRefresh.cycles[0].status, 'parcialmente_pago');

    // 2.6 Passou do vencimento (dueDate = 2026-11-21) ainda com saldo -> status 'vencido', SEM suspender quiosque e SEM enviar avisos
    const overdueRefresh = await refreshBiweeklyCycleStatuses(storage, {
      kioskId: kioskDefault.id,
      asOfDate: '2026-12-10', // 19 dias após vencimento — ainda NÃO deve suspender na Etapa B
      asOfMs: Date.parse('2026-12-10T10:00:00.000-03:00'),
    });
    assert.equal(overdueRefresh.updatedCount, 1);
    assert.equal(overdueRefresh.cycles[0].status, 'vencido');
    assert.equal(overdueRefresh.cycles[0].remainingAmount, 5.0);
    assert.equal(overdueRefresh.cycles[0].suspendedAt, null);

    const kioskStateDuringOverdue = await storage.getKiosk(kioskDefault.id);
    assert.equal(kioskStateDuringOverdue?.status, 'ativo');
    const metaOverdue = await storage.getKioskBillingMetadata(kioskDefault.id);
    assert.equal(metaOverdue?.billingStatus, 'regular');
    assert.equal(metaOverdue?.billingFrequency, 'quinzenal');
    const noticesCount = rawDb
      .prepare('SELECT COUNT(*) AS c FROM kiosk_billing_notices')
      .get() as { c: number };
    assert.equal(noticesCount.c, 0);

    // 2.7 Quitação do saldo restante -> status 'pago', remainingAmount = 0
    const nowPay2 = Date.parse('2026-12-10T14:00:00.000-03:00');
    rawDb
      .prepare(
        `INSERT INTO kiosk_billing_payments (
          id, cycle_id, kiosk_id, idempotency_key, amount, payment_method, status, paid_at, created_at
        ) VALUES (?, ?, ?, ?, ?, 'pix', 'confirmado', ?, ?)`
      )
      .run('pay-b-2', afterRefund.cycle.id, kioskDefault.id, 'idem-b-2', 5.0, nowPay2, nowPay2);

    const paidRefresh = await refreshBiweeklyCycleStatuses(storage, {
      kioskId: kioskDefault.id,
      asOfDate: '2026-12-10',
      asOfMs: Date.parse('2026-12-10T15:00:00.000-03:00'),
    });
    assert.equal(paidRefresh.cycles[0].status, 'pago');
    assert.equal(paidRefresh.cycles[0].paidAmount, 8.0);
    assert.equal(paidRefresh.cycles[0].remainingAmount, 0);
    assert.equal(paidRefresh.cycles[0].paidAt, nowPay2);

    // 2.8 Geração em lote para 2026-11-Q1 cobrindo todos os quiosques (custom 3.5%, zero 0%, sem movimento, default pago)
    const batchQ1 = await generateBiweeklyCyclesBatch(storage, {
      cycleKey: '2026-11-Q1',
      asOfDate: '2026-11-16',
      asOfMs: Date.parse('2026-11-16T09:00:00.000-03:00'),
      refreshExistingStatuses: true,
    });
    assert.equal(batchQ1.processedKiosks, 4);
    const customCycle = await storage.getBillingCycleByKioskAndKey(kioskCustom.id, '2026-11-Q1');
    assert.equal(customCycle?.commissionPercentage, 3.5);
    assert.equal(customCycle?.productsSubtotal, 200.0);
    assert.equal(customCycle?.grossCommissionDue, 7.0);
    assert.equal(customCycle?.status, 'emitido');

    const zeroRateCycle = await storage.getBillingCycleByKioskAndKey(kioskZeroRate.id, '2026-11-Q1');
    assert.equal(zeroRateCycle?.commissionPercentage, 0);
    assert.equal(zeroRateCycle?.productsSubtotal, 300.0);
    assert.equal(zeroRateCycle?.netCommissionDue, 0);
    assert.equal(zeroRateCycle?.status, 'pago');

    const idleCycle = await storage.getBillingCycleByKioskAndKey(kioskIdle.id, '2026-11-Q1');
    assert.equal(idleCycle?.salesCount, 0);
    assert.equal(idleCycle?.netCommissionDue, 0);
    assert.equal(idleCycle?.status, 'sem_movimento');

    // 2.9 Geração automática do último ciclo encerrado a partir de 2026-12-01 (= 2026-11-Q2)
    const batchQ2 = await generateBiweeklyCyclesBatch(storage, {
      asOfDate: '2026-12-01',
      asOfMs: Date.parse('2026-12-01T08:00:00.000-03:00'),
    });
    assert.equal(batchQ2.window.cycleKey, '2026-11-Q2');
    assert.equal(batchQ2.window.dueDate, '2026-12-06');
    const q2Default = await storage.getBillingCycleByKioskAndKey(kioskDefault.id, '2026-11-Q2');
    assert.equal(q2Default?.salesCount, 1);
    assert.equal(q2Default?.productsSubtotal, 500.0);
    assert.equal(q2Default?.tipsExcludedTotal, 50.0);
    assert.equal(q2Default?.grossCommissionDue, 10.0);
    assert.equal(q2Default?.status, 'emitido');

    rawDb.close();
    console.log('   ✅ SQLite isolado: todos os cenários da Etapa B aprovados!');
  } finally {
    if (storage) {
      await storage.close();
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function testPostgresIsolated() {
  console.log('3. Testando Motor de Cobrança Quinzenal (Etapa B) em PostgreSQL (PGlite) isolado...');
  const pgHandle = await createIsolatedTempPostgresPool();

  try {
    await runPendingMigrations(pgHandle.pool);
    const storage = new PostgresOperationsStorage(pgHandle.pool);

    const kioskDefault = makeTestKiosk('pg-b-default', 2.0);
    const kioskCustom = makeTestKiosk('pg-b-custom', 4.5);
    await storage.createKiosk(kioskDefault);
    await storage.createKiosk(kioskCustom);

    // Simula mais de 90 dias de operação no PostgreSQL para garantir que NÃO muda billing_frequency automaticamente
    const oldStartMs = Date.parse('2026-06-01T10:00:00.000-03:00');
    await pgHandle.pool.query(
      `UPDATE kiosks
       SET billing_started_at = $1, monthly_billing_eligible_at = $2
       WHERE id = $3`,
      [oldStartMs, oldStartMs + MONTHLY_BILLING_EVALUATION_MS, kioskDefault.id]
    );

    // Vendas pagas + excluídas + Q2 isolado
    await pgHandle.pool.query(
      `INSERT INTO daily_closings (
        id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
        commission_percentage, commission_due, status, closed_at,
        umbrella_number, payment_status, settlement_mode
      ) VALUES
        ('pg-cls-1', $1, '2026-11-04', 300.00, 30.00, 2.00, 6.00, 'aberto', $3, 1, 'pago', 'fatura_manual'),
        ('pg-cls-2', $1, '2026-11-12', 200.00, 20.00, 2.00, 4.00, 'aberto', $4, 2, 'pago', 'fatura_manual'),
        ('pg-cls-canc', $1, '2026-11-13', 90.00, 9.00, 2.00, 1.80, 'aberto', $5, 3, 'cancelado', 'fatura_manual'),
        ('pg-cls-q2', $1, '2026-11-17', 400.00, 40.00, 2.00, 8.00, 'aberto', $6, 4, 'pago', 'fatura_manual'),
        ('pg-cls-cus', $2, '2026-11-07', 100.00, 10.00, 4.50, 4.50, 'aberto', $7, 1, 'pago', 'fatura_manual')`,
      [
        kioskDefault.id,
        kioskCustom.id,
        Date.parse('2026-11-04T12:00:00.000-03:00'),
        Date.parse('2026-11-12T12:00:00.000-03:00'),
        Date.parse('2026-11-13T12:00:00.000-03:00'),
        Date.parse('2026-11-17T12:00:00.000-03:00'),
        Date.parse('2026-11-07T12:00:00.000-03:00'),
      ]
    );

    // Chamadas concorrentes simultâneas para o mesmo quiosque e ciclo não podem duplicar nem falhar
    const [r1, r2, r3] = await Promise.all([
      generateBiweeklyCycleForKiosk(storage, {
        kioskId: kioskDefault.id,
        cycleKey: '2026-11-Q1',
        asOfDate: '2026-11-16',
        asOfMs: Date.parse('2026-11-16T09:00:00.000-03:00'),
      }),
      generateBiweeklyCycleForKiosk(storage, {
        kioskId: kioskDefault.id,
        cycleKey: '2026-11-Q1',
        asOfDate: '2026-11-16',
        asOfMs: Date.parse('2026-11-16T09:00:00.000-03:00'),
      }),
      generateBiweeklyCycleForKiosk(storage, {
        kioskId: kioskDefault.id,
        cycleKey: '2026-11-Q1',
        asOfDate: '2026-11-16',
        asOfMs: Date.parse('2026-11-16T09:00:00.000-03:00'),
      }),
    ]);

    assert.equal(r1.cycle.id, r2.cycle.id);
    assert.equal(r2.cycle.id, r3.cycle.id);
    assert.equal([r1, r2, r3].filter((r) => r.created).length, 1);
    assert.equal(r1.cycle.salesCount, 2);
    assert.equal(r1.cycle.productsSubtotal, 500.0);
    assert.equal(r1.cycle.tipsExcludedTotal, 50.0);
    assert.equal(r1.cycle.cancelledExcludedCount, 1);
    assert.equal(r1.cycle.cancelledExcludedTotal, 90.0);
    assert.equal(r1.cycle.grossCommissionDue, 10.0);
    assert.equal(r1.cycle.netCommissionDue, 10.0);
    assert.equal(r1.cycle.status, 'emitido');
    assert.equal(r1.monthlyEvaluationEligible, true);
    assert.equal(r1.kioskBillingFrequency, 'quinzenal');

    const pgMeta = await storage.getKioskBillingMetadata(kioskDefault.id);
    assert.equal(pgMeta?.billingFrequency, 'quinzenal');

    // Pagamento parcial -> parcialmente_pago -> vencido -> pago
    const p1At = Date.parse('2026-11-18T10:00:00.000-03:00');
    await pgHandle.pool.query(
      `INSERT INTO kiosk_billing_payments (
        id, cycle_id, kiosk_id, idempotency_key, amount, payment_method, status, paid_at, created_at
      ) VALUES ('pg-pay-1', $1, $2, 'pg-idem-1', 4.00, 'pix', 'confirmado', $3, $3)`,
      [r1.cycle.id, kioskDefault.id, p1At]
    );

    const partialPg = await refreshBiweeklyCycleStatuses(storage, {
      kioskId: kioskDefault.id,
      asOfDate: '2026-11-20',
      asOfMs: Date.parse('2026-11-20T10:00:00.000-03:00'),
    });
    assert.equal(partialPg.cycles[0].status, 'parcialmente_pago');
    assert.equal(partialPg.cycles[0].paidAmount, 4.0);
    assert.equal(partialPg.cycles[0].remainingAmount, 6.0);

    const overduePg = await refreshBiweeklyCycleStatuses(storage, {
      kioskId: kioskDefault.id,
      asOfDate: '2026-12-15',
      asOfMs: Date.parse('2026-12-15T10:00:00.000-03:00'),
    });
    assert.equal(overduePg.cycles[0].status, 'vencido');
    assert.equal(overduePg.cycles[0].suspendedAt, null);

    // Garante nenhuma suspensão e nenhum aviso gerado
    const kioskPg = await storage.getKiosk(kioskDefault.id);
    assert.equal(kioskPg?.status, 'ativo');
    const noticeRes = await pgHandle.pool.query('SELECT COUNT(*)::int AS c FROM kiosk_billing_notices');
    assert.equal(noticeRes.rows[0].c, 0);

    // Quita saldo restante
    const p2At = Date.parse('2026-12-15T12:00:00.000-03:00');
    await pgHandle.pool.query(
      `INSERT INTO kiosk_billing_payments (
        id, cycle_id, kiosk_id, idempotency_key, amount, payment_method, status, paid_at, created_at
      ) VALUES ('pg-pay-2', $1, $2, 'pg-idem-2', 6.00, 'pix', 'confirmado', $3, $3)`,
      [r1.cycle.id, kioskDefault.id, p2At]
    );
    const paidPg = await refreshBiweeklyCycleStatuses(storage, {
      kioskId: kioskDefault.id,
      asOfDate: '2026-12-15',
      asOfMs: Date.parse('2026-12-15T13:00:00.000-03:00'),
    });
    assert.equal(paidPg.cycles[0].status, 'pago');
    assert.equal(paidPg.cycles[0].remainingAmount, 0);

    // Lote para Q1 (valida 4.5% no custom) e Q2 (valida venda de 400.00 do default)
    await generateBiweeklyCyclesBatch(storage, {
      cycleKey: '2026-11-Q1',
      asOfDate: '2026-11-16',
      asOfMs: Date.parse('2026-11-16T10:00:00.000-03:00'),
    });
    const customPg = await storage.getBillingCycleByKioskAndKey(kioskCustom.id, '2026-11-Q1');
    assert.equal(customPg?.commissionPercentage, 4.5);
    assert.equal(customPg?.grossCommissionDue, calculateCommission(100.0, 4.5));
    assert.equal(customPg?.status, 'emitido');

    await generateBiweeklyCyclesBatch(storage, {
      asOfDate: '2026-12-01',
      asOfMs: Date.parse('2026-12-01T08:00:00.000-03:00'),
    });
    const q2Pg = await storage.getBillingCycleByKioskAndKey(kioskDefault.id, '2026-11-Q2');
    assert.equal(q2Pg?.salesCount, 1);
    assert.equal(q2Pg?.productsSubtotal, 400.0);
    assert.equal(q2Pg?.grossCommissionDue, 8.0);
    assert.equal(q2Pg?.status, 'emitido');

    console.log('   ✅ PostgreSQL (PGlite) isolado: todos os cenários da Etapa B aprovados!');
  } finally {
    await pgHandle.cleanup();
  }
}

async function run() {
  console.log('=== INICIANDO SUÍTE DE TESTES ISOLADOS — ETAPA B (MOTOR DE COBRANÇA QUINZENAL) ===');

  const officialFiles = [
    path.join(PROJECT_ROOT, '.data/praiapay_operations.sqlite'),
    path.join(PROJECT_ROOT, '.data/praiapay_operations.sqlite-wal'),
    path.join(PROJECT_ROOT, '.data/praiapay_verification.sqlite'),
    path.join(PROJECT_ROOT, '.data/praiapay_verification.sqlite-wal'),
  ];
  const beforeHashes = officialFiles.map((f) => ({ file: f, sha: sha256File(f) }));

  testPureEngineRules();
  await testSqliteIsolated();
  await testPostgresIsolated();

  for (const item of beforeHashes) {
    assert.equal(
      sha256File(item.file),
      item.sha,
      `Arquivo oficial alterado indevidamente durante testes: ${item.file}`
    );
  }
  console.log('4. Integridade dos bancos oficiais confirmada (SHA-256 idêntico antes e depois).');
  console.log('=== TODOS OS TESTES DA ETAPA B FORAM APROVADOS COM SUCESSO ===');
}

run().catch((err) => {
  console.error('❌ Falha nos testes da Etapa B:', err);
  process.exit(1);
});
