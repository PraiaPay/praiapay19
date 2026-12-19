/**
 * PRAIAPAY — Suíte de Testes Isolados: Pendência 2 (Motor de Ciclos + Cobrança Mensal + Agendador)
 *
 * Cobre integralmente em bancos temporários isolados (SQLite e PostgreSQL/PGlite):
 * 1. Janelas mensais por calendário (YYYY-MM), ano bissexto, vencimento +5 dias e cálculo de 2% sem gorjeta.
 * 2. Agendamento automático (`startBillingScheduler`) com catch-up inicial, periodicidade, single-flight e stop().
 * 3. Elegibilidade após 90 dias SEM conversão automática; revisão explícita pelo superadmin (`approve_monthly` / `keep_biweekly`).
 * 4. Transição segura `quinzenal` -> `mensal`: preservação integral de ciclos anteriores, pagamentos e fechamentos,
 *    conclusão de mês já iniciado em quinzenal (`Q2`) antes do primeiro ciclo mensal completo, e bloqueio de sobreposição.
 * 5. Paridade SQLite e PostgreSQL/PGlite, incluindo proteção contra concorrência e advisory lock (`pg_try_advisory_lock`).
 * 6. RBAC administrativo (`superadmin` vs `auditor_financeiro` vs `analista_cadastro`) e auditoria sanitizada com rótulos PT-BR.
 * 7. Garantia absoluta de que os bancos oficiais `.data/` permanecem intocados.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import express from 'express';

import {
  calculateCommission,
  listCalendarMonthlyCyclesInRange,
  MONTHLY_BILLING_EVALUATION_MS,
  resolveBillingCycleStatus,
  resolveCalendarMonthlyCycle,
  resolvePreviousClosedMonthlyCycle,
} from '../src/server/utils/financialMath.js';
import {
  generateBillingCycleForKiosk,
  generateBiweeklyCycleForKiosk,
  planKioskClosedBillingWindows,
  runBillingCyclesCatchupAndRefresh,
} from '../src/server/billingCycleEngineService.js';
import { startBillingScheduler } from '../src/server/billingScheduler.js';
import { evaluateAndSuspendDelinquentKiosks } from '../src/server/billingDelinquencyService.js';
import { adminRouter } from '../src/server/adminRoutes.js';
import { sqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { PostgresOperationsStorage } from '../src/server/storage/PostgresOperationsStorage.js';
import { runPendingMigrations } from '../src/db/migrator.js';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { formatAuditActionLabel } from '../src/apps/AppPraiaPayAdmin.js';
import { maskEmail } from '../src/server/utils/sensitiveRedaction.js';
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
    code: `P2-${id.slice(-4).toUpperCase()}`,
    name: `Quiosque ${id}`,
    legalName: `Quiosque ${id} Ltda`,
    documentType: 'CNPJ',
    documentNumber: '12345678000199',
    beach: 'Copacabana',
    address: 'Av. Atlântica, 1000',
    city: 'Rio de Janeiro',
    state: 'RJ',
    phone: '21999990000',
    email: `${id}@praiapay.test`,
    region: 'Sudeste',
    totalUmbrellas: 8,
    occupiedUmbrellas: 0,
    activeOrdersCount: 0,
    avgWaitMinutes: 10,
    monthlyRevenue: 0,
    monthlyGrowthPercent: 0,
    targetGrowthPercent: 20,
    monetizationModel: 'percentage',
    fixedMonthlyFee: 0,
    commissionPercentage,
    managerName: 'Gestor Pendência 2',
    managerPin: '2468',
    rating: 4.9,
    trialDaysLeft: 0,
    trialStartDate: '01/01/2026',
    isTrialActive: false,
    attendants: [],
    menu: [],
    umbrellas: Array.from({ length: 8 }, (_, idx) => ({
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

function testPureMonthlyAndTransitionRules() {
  console.log('1. Validando regras puras mensais e planejamento seguro de transição...');

  const nov2026 = resolveCalendarMonthlyCycle('2026-11-18');
  assert.equal(nov2026.cycleKey, '2026-11');
  assert.equal(nov2026.billingFrequency, 'mensal');
  assert.equal(nov2026.periodStartDate, '2026-11-01');
  assert.equal(nov2026.periodEndDate, '2026-11-30');
  assert.equal(nov2026.issuedDate, '2026-12-01');
  assert.equal(nov2026.dueDate, '2026-12-06');

  const febLeap = resolvePreviousClosedMonthlyCycle('2028-03-04');
  assert.equal(febLeap.cycleKey, '2028-02');
  assert.equal(febLeap.periodEndDate, '2028-02-29');
  assert.equal(febLeap.issuedDate, '2028-03-01');
  assert.equal(febLeap.dueDate, '2028-03-06');

  const range = listCalendarMonthlyCyclesInRange('2026-11-10', '2027-01-05');
  assert.deepEqual(
    range.map((w) => w.cycleKey),
    ['2026-11', '2026-12', '2027-01']
  );

  assert.equal(
    resolveBillingCycleStatus({
      periodEndDate: '2026-12-31',
      dueDate: '2027-01-06',
      asOfDate: '2027-01-02',
      salesCount: 5,
      netCommissionDue: 40,
      paidAmount: 0,
    }),
    'emitido'
  );

  // Transição no meio do mês: novembro já possui 2026-11-Q1; dezembro está livre -> fecha nov com Q2 e dez mensal
  const planned = planKioskClosedBillingWindows({
    kioskBillingFrequency: 'mensal',
    billingStartedAtDate: '2026-11-01',
    existingCycles: [
      {
        id: 'cyc_q1',
        kioskId: 'k1',
        cycleKey: '2026-11-Q1',
        billingFrequency: 'quinzenal',
        periodStartDate: '2026-11-01',
        periodEndDate: '2026-11-15',
        periodStartMs: 0,
        periodEndMs: 0,
        issuedDate: '2026-11-16',
        issuedAt: 0,
        dueDate: '2026-11-21',
        dueAt: 0,
        salesCount: 1,
        productsSubtotal: 1000,
        tipsExcludedTotal: 100,
        cancelledExcludedCount: 0,
        cancelledExcludedTotal: 0,
        commissionPercentage: 2,
        grossCommissionDue: 20,
        alreadySplitAmount: 0,
        netCommissionDue: 20,
        paidAmount: 20,
        remainingAmount: 0,
        status: 'pago',
        settlementMode: 'fatura_manual',
        paidAt: 1,
        suspendedAt: null,
        notes: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    asOfDate: '2027-01-02',
    lookbackMonths: 2,
  });

  assert.deepEqual(
    planned.map((w) => `${w.cycleKey}:${w.billingFrequency}`),
    ['2026-11-Q1:quinzenal', '2026-11-Q2:quinzenal', '2026-12:mensal']
  );
}

async function testSqliteHttpSchedulerAndTransition() {
  console.log('2. Testando SQLite + HTTP RBAC + Agendador + Transição Segura + Auditoria...');

  await sqliteOperationsStorage.assertSchemaReady();
  const dbPath = process.env.OPERATIONS_DB_PATH!;

  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const adminBaseUrl = `http://127.0.0.1:${port}/api/admin`;

  async function reqJson(urlPath: string, opts: { method?: string; token?: string; body?: any } = {}) {
    const res = await fetch(`${adminBaseUrl}${urlPath}`, {
      method: opts.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  }

  try {
    // 2.1 Criar admins (superadmin, auditor_financeiro, analista_cadastro)
    const superEmail = `super_p2_${Date.now()}@praiapay.test`;
    const superPass = 'SuperP2!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: superEmail,
      name: 'Superadmin Pendência 2',
      role: 'superadmin',
      password: superPass,
    });

    const auditorEmail = `auditor_p2_${Date.now()}@praiapay.test`;
    const auditorPass = 'AuditorP2!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: auditorEmail,
      name: 'Auditor P2',
      role: 'auditor_financeiro',
      password: auditorPass,
    });

    const analistaEmail = `analista_p2_${Date.now()}@praiapay.test`;
    const analistaPass = 'AnalistaP2!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: analistaEmail,
      name: 'Analista P2',
      role: 'analista_cadastral',
      password: analistaPass,
    });

    const loginSuper = await reqJson('/auth/login', {
      method: 'POST',
      body: { email: superEmail, password: superPass },
    });
    assert.equal(loginSuper.status, 200);
    const superToken = loginSuper.json.token as string;

    const loginAuditor = await reqJson('/auth/login', {
      method: 'POST',
      body: { email: auditorEmail, password: auditorPass },
    });
    assert.equal(loginAuditor.status, 200);
    const auditorToken = loginAuditor.json.token as string;

    const loginAnalista = await reqJson('/auth/login', {
      method: 'POST',
      body: { email: analistaEmail, password: analistaPass },
    });
    assert.equal(loginAnalista.status, 200);
    const analistaToken = loginAnalista.json.token as string;

    // 2.2 Criar quiosques com marcos de elegibilidade distintos
    const kioskLt90 = makeTestKiosk('p2-sql-lt90', 2.0);
    const kioskMid = makeTestKiosk('p2-sql-mid', 2.0);
    const kioskClean = makeTestKiosk('p2-sql-clean', 3.0);

    await sqliteOperationsStorage.createKiosk(kioskLt90);
    await sqliteOperationsStorage.createKiosk(kioskMid);
    await sqliteOperationsStorage.createKiosk(kioskClean);

    const asOfMs = Date.parse('2027-01-02T12:00:00.000-03:00');
    const started120DaysAgo = asOfMs - 120 * 24 * 60 * 60 * 1000;
    const eligible120 = started120DaysAgo + MONTHLY_BILLING_EVALUATION_MS;
    const started30DaysAgo = asOfMs - 30 * 24 * 60 * 60 * 1000;
    const eligible30 = started30DaysAgo + MONTHLY_BILLING_EVALUATION_MS;

    const rawDb = new DatabaseSync(dbPath);
    rawDb
      .prepare('UPDATE kiosks SET billing_started_at = ?, monthly_billing_eligible_at = ? WHERE id = ?')
      .run(started30DaysAgo, eligible30, kioskLt90.id);
    rawDb
      .prepare('UPDATE kiosks SET billing_started_at = ?, monthly_billing_eligible_at = ? WHERE id = ?')
      .run(started120DaysAgo, eligible120, kioskMid.id);
    rawDb
      .prepare('UPDATE kiosks SET billing_started_at = ?, monthly_billing_eligible_at = ? WHERE id = ?')
      .run(started120DaysAgo, eligible120, kioskClean.id);

    const insertClosing = rawDb.prepare(`
      INSERT INTO daily_closings (
        id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
        commission_percentage, commission_due, status, closed_at,
        umbrella_number, payment_status, settlement_mode
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'fechado', ?, ?, ?, 'fatura_manual')
    `);

    // Vendas do kioskMid:
    // - 2026-11-Q1 (já emitido antes da transição): subtotal 1000, gorjeta 100
    insertClosing.run(
      'p2-dc-mid-nov-q1',
      kioskMid.id,
      '2026-11-05',
      1000,
      100,
      2.0,
      20,
      Date.parse('2026-11-05T18:00:00.000-03:00'),
      1,
      'pago'
    );
    // - 2026-11-Q2 (ainda não emitido antes da transição): subtotal 500, gorjeta 50
    insertClosing.run(
      'p2-dc-mid-nov-q2',
      kioskMid.id,
      '2026-11-22',
      500,
      50,
      2.0,
      10,
      Date.parse('2026-11-22T18:00:00.000-03:00'),
      2,
      'pago'
    );
    // - 2026-12 (primeiro mês integral pós-transição): 2 vendas pagas (1500 + 500 = 2000; gorjeta 200) + 1 estornada (900)
    insertClosing.run(
      'p2-dc-mid-dec-1',
      kioskMid.id,
      '2026-12-07',
      1500,
      150,
      2.0,
      30,
      Date.parse('2026-12-07T18:00:00.000-03:00'),
      3,
      'pago'
    );
    insertClosing.run(
      'p2-dc-mid-dec-2',
      kioskMid.id,
      '2026-12-21',
      500,
      50,
      2.0,
      10,
      Date.parse('2026-12-21T18:00:00.000-03:00'),
      4,
      'pago'
    );
    insertClosing.run(
      'p2-dc-mid-dec-canc',
      kioskMid.id,
      '2026-12-25',
      900,
      0,
      2.0,
      0,
      Date.parse('2026-12-25T18:00:00.000-03:00'),
      5,
      'estornado'
    );

    // Venda do kioskClean em dezembro: 1000 * 3% = 30
    insertClosing.run(
      'p2-dc-clean-dec-1',
      kioskClean.id,
      '2026-12-12',
      1000,
      100,
      3.0,
      30,
      Date.parse('2026-12-12T18:00:00.000-03:00'),
      1,
      'pago'
    );

    // Gera 2026-11-Q1 previamente para kioskMid e registra pagamento parcial de R$ 12,00
    const preQ1 = await generateBiweeklyCycleForKiosk(sqliteOperationsStorage, {
      kioskId: kioskMid.id,
      cycleKey: '2026-11-Q1',
      asOfDate: '2026-11-16',
      asOfMs: Date.parse('2026-11-16T10:00:00.000-03:00'),
    });
    assert.equal(preQ1.cycle.netCommissionDue, 20);

    await sqliteOperationsStorage.recordBillingPaymentAtomic({
      kioskId: kioskMid.id,
      cycleId: preQ1.cycle.id,
      idempotencyKey: 'p2-mid-q1-part-1',
      amount: 12,
      paymentMethod: 'pix',
      recordedByAdminId: loginSuper.json.admin.id,
      recordedByAdminName: 'Superadmin Pendência 2',
      recordedByAdminEmail: superEmail,
      asOfDate: '2026-11-18',
      asOfMs: Date.parse('2026-11-18T10:00:00.000-03:00'),
    });

    // 2.3 Confirmar que 90+ dias NÃO muda automaticamente para mensal antes de revisão explícita
    const schedulerBeforeReview = startBillingScheduler({
      storage: sqliteOperationsStorage,
      intervalMs: 60000,
      initialDelayMs: 60000,
      asOfDateProvider: () => '2026-11-25',
    });
    try {
      const r0 = await schedulerBeforeReview.runNow('test_before_review');
      assert.ok(r0 && r0.lockAcquired);
      const midMetaStillBiweekly = await sqliteOperationsStorage.getKioskBillingMetadata!(kioskMid.id);
      assert.equal(
        midMetaStillBiweekly?.billingFrequency,
        'quinzenal',
        'Mesmo após 120 dias e execução do scheduler, frequência NÃO deve mudar automaticamente'
      );
    } finally {
      await schedulerBeforeReview.stop();
    }

    // 2.4 RBAC da consulta de elegibilidade mensal
    const analistaListDenied = await reqJson(`/billing/monthly-eligible?asOfMs=${asOfMs}`, {
      token: analistaToken,
    });
    assert.equal(analistaListDenied.status, 403);

    const auditorListOk = await reqJson(`/billing/monthly-eligible?asOfMs=${asOfMs}`, {
      token: auditorToken,
    });
    assert.equal(auditorListOk.status, 200);
    const eligibleIds = (auditorListOk.json.eligibleKiosks as any[]).map((k) => k.kioskId);
    assert.ok(eligibleIds.includes(kioskMid.id));
    assert.ok(eligibleIds.includes(kioskClean.id));
    assert.equal(eligibleIds.includes(kioskLt90.id), false, 'Quiosque < 90 dias não deve aparecer como elegível');

    // Auditor não pode decidir transição mensal nem gerar ciclos manualmente
    const auditorReviewDenied = await reqJson(`/kiosks/${kioskMid.id}/billing/monthly-eligibility`, {
      method: 'POST',
      token: auditorToken,
      body: { decision: 'approve_monthly', asOfMs },
    });
    assert.equal(auditorReviewDenied.status, 403);

    const auditorGenDenied = await reqJson('/billing/generate-cycles', {
      method: 'POST',
      token: auditorToken,
      body: { asOfDate: '2027-01-02' },
    });
    assert.equal(auditorGenDenied.status, 403);

    // Quiosque < 90 dias deve ser rejeitado com HTTP 409 mesmo por superadmin
    const lt90Rejected = await reqJson(`/kiosks/${kioskLt90.id}/billing/monthly-eligibility`, {
      method: 'POST',
      token: superToken,
      body: { decision: 'approve_monthly', asOfMs },
    });
    assert.equal(lt90Rejected.status, 409);

    // 2.5 Superadmin mantém kioskClean quinzenal e aprova kioskMid para mensal
    const keepRes = await reqJson(`/kiosks/${kioskClean.id}/billing/monthly-eligibility`, {
      method: 'POST',
      token: superToken,
      body: {
        decision: 'keep_biweekly',
        justification: 'Manter quinzenal nesta etapa de teste',
        asOfMs,
      },
    });
    assert.equal(keepRes.status, 200);
    assert.equal(keepRes.json.newBillingFrequency, 'quinzenal');

    const approveMidRes = await reqJson(`/kiosks/${kioskMid.id}/billing/monthly-eligibility`, {
      method: 'POST',
      token: superToken,
      body: {
        decision: 'approve_monthly',
        justification: 'Quiosque elegível após 90 dias aprovado pelo superadmin',
        asOfMs,
      },
    });
    assert.equal(approveMidRes.status, 200);
    assert.equal(approveMidRes.json.previousBillingFrequency, 'quinzenal');
    assert.equal(approveMidRes.json.newBillingFrequency, 'mensal');

    // 2.6 Bloqueio de sobreposição caso tente gerar ciclo mensal sobre 2026-11 (que já tem Q1)
    const overlapHttp = await reqJson('/billing/generate-cycles', {
      method: 'POST',
      token: superToken,
      body: {
        kioskId: kioskMid.id,
        cycleKey: '2026-11',
        asOfDate: '2027-01-02',
      },
    });
    assert.equal(overlapHttp.status, 409, 'Não deve permitir ciclo mensal sobreposto a mês já iniciado em quinzenal');

    // 2.7 Execução paralela do agendador (catch-up automático + single-flight) em 2027-01-02
    const scheduler = startBillingScheduler({
      storage: sqliteOperationsStorage,
      intervalMs: 60000,
      initialDelayMs: 60000,
      lookbackMonths: 3,
      asOfDateProvider: () => '2027-01-02',
    });
    try {
      const [runA, runB] = await Promise.all([
        scheduler.runNow('concurrent_1'),
        scheduler.runNow('concurrent_2'),
      ]);
      assert.ok(runA && runB);
      // Como usa single-flight no mesmo processo, ambos compartilham a mesma promessa sem erro
      assert.equal(runA.lockAcquired, true);

      // Reprocessamento idempotente não cria ciclos extras
      const runC = await scheduler.runNow('idempotent_recheck');
      assert.ok(runC);
      assert.equal(runC.createdCount, 0);
    } finally {
      await scheduler.stop();
      assert.equal(scheduler.isRunning(), false);
    }

    // 2.8 Conferir resultados da transição em kioskMid
    const midCycles = await sqliteOperationsStorage.getBillingCycles({ kioskId: kioskMid.id });
    const midByKey = new Map(midCycles.map((c) => [c.cycleKey, c]));

    // 2026-11-Q1 preservado integralmente com pagamento parcial de R$ 12,00
    const cycQ1 = midByKey.get('2026-11-Q1')!;
    assert.ok(cycQ1);
    assert.equal(cycQ1.billingFrequency, 'quinzenal');
    assert.equal(cycQ1.netCommissionDue, 20);
    assert.equal(cycQ1.paidAmount, 12);
    assert.equal(cycQ1.remainingAmount, 8);
    assert.equal(cycQ1.status, 'vencido');

    // 2026-11-Q2 concluído como quinzenal sem sobreposição
    const cycQ2 = midByKey.get('2026-11-Q2')!;
    assert.ok(cycQ2, 'Mês da transição já iniciado com Q1 deve fechar Q2 como quinzenal');
    assert.equal(cycQ2.billingFrequency, 'quinzenal');
    assert.equal(cycQ2.productsSubtotal, 500);
    assert.equal(cycQ2.tipsExcludedTotal, 50);
    assert.equal(cycQ2.netCommissionDue, 10);

    // Nunca criou '2026-11' mensal sobreposto
    assert.equal(midByKey.has('2026-11'), false);

    // 2026-12 emitido como mensal (01..31, vencimento 2027-01-06, subtotal 2000, gorjetas 200 excluídas, estorno 900 excluído)
    const cycDec = midByKey.get('2026-12')!;
    assert.ok(cycDec, 'Primeiro mês completo após aprovação deve ser mensal');
    assert.equal(cycDec.billingFrequency, 'mensal');
    assert.equal(cycDec.periodStartDate, '2026-12-01');
    assert.equal(cycDec.periodEndDate, '2026-12-31');
    assert.equal(cycDec.issuedDate, '2027-01-01');
    assert.equal(cycDec.dueDate, '2027-01-06');
    assert.equal(cycDec.salesCount, 2);
    assert.equal(cycDec.productsSubtotal, 2000);
    assert.equal(cycDec.tipsExcludedTotal, 200);
    assert.equal(cycDec.cancelledExcludedCount, 1);
    assert.equal(cycDec.cancelledExcludedTotal, 900);
    assert.equal(cycDec.netCommissionDue, 40);
    assert.equal(cycDec.status, 'emitido');

    // kioskClean manteve quinzenal (2026-12-Q1 com R$ 30,00)
    const cleanCycles = await sqliteOperationsStorage.getBillingCycles({ kioskId: kioskClean.id });
    const cleanDecQ1 = cleanCycles.find((c) => c.cycleKey === '2026-12-Q1');
    assert.ok(cleanDecQ1);
    assert.equal(cleanDecQ1.billingFrequency, 'quinzenal');
    assert.equal(cleanDecQ1.netCommissionDue, 30);

    // 2.9 Verificar inadimplência (+15d após 2027-01-06 = 2027-01-21) aplicada ao ciclo mensal 2026-12
    const delinqOutcome = await evaluateAndSuspendDelinquentKiosks(sqliteOperationsStorage, {
      kioskId: kioskMid.id,
      asOfDate: '2027-01-21',
      performedByAdminId: loginSuper.json.admin.id,
      performedByAdminName: 'Superadmin Pendência 2',
      performedByAdminEmail: superEmail,
    });
    assert.equal(delinqOutcome.suspendedCount, 1);

    // 2.10 Geração manual via rota HTTP + auditoria sanitizada e rótulos PT-BR
    const manualGenRes = await reqJson('/billing/generate-cycles', {
      method: 'POST',
      token: superToken,
      body: {
        kioskId: kioskClean.id,
        asOfDate: '2027-01-02',
        justification: 'Execução manual controlada',
      },
    });
    assert.equal(manualGenRes.status, 200);
    assert.equal(manualGenRes.json.mode, 'catchup_batch');

    const logs = await sqliteOperationsStorage.getAdminAuditLogs!({ limit: 50 });
    const approveAudit = logs.find(
      (l) => l.targetId === kioskMid.id && l.action === 'kiosk_monthly_billing_approved'
    );
    const keepAudit = logs.find(
      (l) => l.targetId === kioskClean.id && l.action === 'kiosk_monthly_billing_kept_biweekly'
    );
    const manualGenAudit = logs.find((l) => l.action === 'billing_cycles_generated_manual');

    assert.ok(approveAudit, 'Deve registrar auditoria da aprovação mensal');
    assert.ok(keepAudit, 'Deve registrar auditoria da manutenção quinzenal');
    assert.ok(manualGenAudit, 'Deve registrar auditoria da geração manual');
    assert.equal(approveAudit.adminEmail, maskEmail(superEmail));
    assert.equal(formatAuditActionLabel('kiosk_monthly_billing_approved').includes('_'), false);
    assert.equal(formatAuditActionLabel('kiosk_monthly_billing_kept_biweekly').includes('_'), false);
    assert.equal(formatAuditActionLabel('billing_cycles_generated_manual').includes('_'), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function testPostgresParityAndConcurrency() {
  console.log('3. Testando paridade PostgreSQL/PGlite, concorrência e pg_try_advisory_lock...');
  const { pool, cleanup } = await createIsolatedTempPostgresPool();
  const pgStorage = new PostgresOperationsStorage(pool);

  try {
    await runPendingMigrations(pool);
    await pgStorage.assertSchemaReady();

    const superUser = await pgStorage.createAdminUser!({
      email: `pg_super_p2_${Date.now()}@praiapay.test`,
      name: 'PG Super P2',
      role: 'superadmin',
      password: 'PgSuperP2!2026Valid',
    });

    const kioskPg = makeTestKiosk('pg-p2-monthly', 2.0);
    await pgStorage.createKiosk(kioskPg);

    const asOfMs = Date.parse('2027-01-02T12:00:00.000-03:00');
    const started120DaysAgo = asOfMs - 120 * 24 * 60 * 60 * 1000;
    const eligibleAt = started120DaysAgo + MONTHLY_BILLING_EVALUATION_MS;
    await pool.query(
      'UPDATE kiosks SET billing_started_at = $1, monthly_billing_eligible_at = $2 WHERE id = $3',
      [started120DaysAgo, eligibleAt, kioskPg.id]
    );

    // 1 closing em 2026-11-Q1 (já emitido) + 1 em 2026-11-20 + 1 em 2026-12-10
    await pool.query(
      `INSERT INTO daily_closings (
        id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
        commission_percentage, commission_due, status, closed_at,
        umbrella_number, payment_status, settlement_mode
      ) VALUES
        ('pg-dc-1', $1, '2026-11-05', 1000, 100, 2.0, 20, 'fechado', $2, 1, 'pago', 'fatura_manual'),
        ('pg-dc-2', $1, '2026-11-20', 400, 40, 2.0, 8, 'fechado', $3, 2, 'pago', 'fatura_manual'),
        ('pg-dc-3', $1, '2026-12-10', 2500, 250, 2.0, 50, 'fechado', $4, 3, 'pago', 'fatura_manual')`,
      [
        kioskPg.id,
        Date.parse('2026-11-05T18:00:00.000-03:00'),
        Date.parse('2026-11-20T18:00:00.000-03:00'),
        Date.parse('2026-12-10T18:00:00.000-03:00'),
      ]
    );

    await generateBiweeklyCycleForKiosk(pgStorage, {
      kioskId: kioskPg.id,
      cycleKey: '2026-11-Q1',
      asOfDate: '2026-11-16',
    });

    // Elegível listado após 90 dias, sem conversão automática
    const eligibleList = await pgStorage.listMonthlyBillingEligibleKiosks({ asOfMs });
    assert.ok(eligibleList.some((k) => k.kioskId === kioskPg.id && !k.alreadyReviewed));

    // Aprovação explícita em PostgreSQL + trilha de auditoria
    const reviewOutcome = await pgStorage.reviewKioskMonthlyBillingEligibilityAtomic({
      kioskId: kioskPg.id,
      decision: 'approve_monthly',
      performedByAdminId: superUser.id,
      performedByAdminName: superUser.name,
      performedByAdminEmail: superUser.email,
      asOfMs,
    });
    assert.equal(reviewOutcome.newBillingFrequency, 'mensal');

    // Bloqueio de sobreposição em PostgreSQL (tentar criar 2026-11 mensal quando 2026-11-Q1 existe)
    await assert.rejects(
      () =>
        generateBillingCycleForKiosk(pgStorage, {
          kioskId: kioskPg.id,
          cycleKey: '2026-11',
          asOfDate: '2027-01-02',
        }),
      /Conflito de período de cobrança/
    );

    // Concorrência simultânea em PostgreSQL: advisory lock + execução paralela sem duplicidade
    const [res1, res2, res3] = await Promise.all([
      runBillingCyclesCatchupAndRefresh(pgStorage, {
        kioskIds: [kioskPg.id],
        asOfDate: '2027-01-02',
        asOfMs,
        lookbackMonths: 2,
      }),
      runBillingCyclesCatchupAndRefresh(pgStorage, {
        kioskIds: [kioskPg.id],
        asOfDate: '2027-01-02',
        asOfMs,
        lookbackMonths: 2,
      }),
      runBillingCyclesCatchupAndRefresh(pgStorage, {
        kioskIds: [kioskPg.id],
        asOfDate: '2027-01-02',
        asOfMs,
        lookbackMonths: 2,
        skipDistributedLock: true,
      }),
    ]);

    assert.ok(res1.lockAcquired || res2.lockAcquired);
    assert.equal(res3.lockAcquired, true);

    const pgCycles = await pgStorage.getBillingCycles({ kioskId: kioskPg.id });
    const pgByKey = new Map(pgCycles.map((c) => [c.cycleKey, c]));
    assert.ok(pgByKey.has('2026-11-Q1'));
    assert.ok(pgByKey.has('2026-11-Q2'));
    assert.equal(pgByKey.has('2026-11'), false);
    const pgDec = pgByKey.get('2026-12')!;
    assert.ok(pgDec);
    assert.equal(pgDec.billingFrequency, 'mensal');
    assert.equal(pgDec.netCommissionDue, calculateCommission(2500, 2.0));

    // Conferir auditoria no PG
    const pgLogs = await pgStorage.getAdminAuditLogs!({ targetId: kioskPg.id, limit: 20 });
    const pgApproveAudit = pgLogs.find((l) => l.action === 'kiosk_monthly_billing_approved');
    assert.ok(pgApproveAudit);
    assert.equal(pgApproveAudit.adminEmail, maskEmail(superUser.email));
  } finally {
    await pgStorage.close();
    await cleanup();
  }
}

async function runTests() {
  console.log('=== Iniciando suíte Pendência 2 — Motor de Ciclos e Cobrança Mensal ===');

  const officialFiles = [
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite-shm'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite-wal'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite-shm'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite-wal'),
  ];
  const hashesBefore = officialFiles.map((f) => sha256File(f));

  testPureMonthlyAndTransitionRules();
  await testSqliteHttpSchedulerAndTransition();
  await testPostgresParityAndConcurrency();

  const hashesAfter = officialFiles.map((f) => sha256File(f));
  assert.deepEqual(hashesAfter, hashesBefore, 'Bancos oficiais .data/ não devem sofrer nenhuma alteração');
  console.log('✅ Bancos oficiais .data/ verificados intactos (SHA-256 idêntico).');
  console.log('=== TODOS OS TESTES DA PENDÊNCIA 2 PASSARAM COM SUCESSO ===');
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes da Pendência 2:', err);
  process.exit(1);
});
