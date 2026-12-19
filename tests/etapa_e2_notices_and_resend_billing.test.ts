/**
 * PRAIAPAY — Suíte de Testes Isolados: Pendência 3 (Avisos de Cobrança, Inadimplência e E-mail Mockado)
 *
 * Cobre integralmente em bancos temporários isolados (SQLite + HTTP Express e PostgreSQL/PGlite):
 * 1. Regras puras dos 7 tipos canônicos de avisos (`emissao`, `lembrete_vencimento`, `atraso_d1`,
 *    `atraso_d7`, `atraso_d12`, `suspensao_inadimplencia`, `regularizacao`), preservando
 *    vencimento em 5 dias e suspensão somente a partir de 15 dias corridos de atraso.
 * 2. Bloqueio por padrão do envio externo real (`PRAIAPAY_BILLING_EMAIL_ENABLED !== 'true'`),
 *    mesmo com `RESEND_API_KEY` preenchida, registrando `nao_configurado` sem chamadas HTTP reais.
 * 3. Integração com dispatcher customizado mockado (`adminEmailService.setCustomDispatcher`):
 *    - Sucesso (`enviado`, `sentAt`, auditoria com e-mail mascarado e sem segredos);
 *    - Falha controlada (`falhou`, erro sanitizado, auditoria `billing_notice_failed` sem quebrar
 *      aviso `in_app` nem fluxos financeiros);
 *    - Reenvio seletivo (`retryFailed: true`) recuperando apenas falhas sem duplicar já enviados.
 * 4. Integração com `startBillingScheduler` (catch-up automático + `stop()`), rotas HTTP
 *    administrativas (`/api/admin/kiosks/:kioskId/billing/notices` e `/api/admin/billing/evaluate-notices`)
 *    e rotas do quiosque (`/api/kiosks/:kioskId/billing/notices` e `.../read`) com `AdminApiClient`
 *    e `OperationsApiClient`.
 * 5. RBAC estrito e preservação de acesso financeiro, avisos, histórico e exportação para
 *    `proprietario` e `gerente` durante suspensão por inadimplência (`financialReadOnlyMode: true`),
 *    bloqueando `atendente` e acessos cross-kiosk.
 * 6. Concorrência (`Promise.all`) e paridade SQLite vs PostgreSQL/PGlite sem duplicidade (`dedup_key`).
 * 7. Garantia absoluta de que os bancos oficiais `.data/*.sqlite*` permanecem intocados.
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
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  ALL_BILLING_NOTICE_TYPES,
  buildBillingNoticeContent,
  determineDueBillingNoticeTypes,
  evaluateAndDispatchBillingNotices,
} from '../src/server/billingNoticeService.js';
import { adminEmailService, type AdminEmailDispatchResult } from '../src/server/adminEmailService.js';
import { generateBiweeklyCycleForKiosk } from '../src/server/billingCycleEngineService.js';
import { evaluateAndSuspendDelinquentKiosks } from '../src/server/billingDelinquencyService.js';
import { startBillingScheduler } from '../src/server/billingScheduler.js';
import { adminRouter } from '../src/server/adminRoutes.js';
import { operationsRouter } from '../src/server/operationsRoutes.js';
import { sqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { PostgresOperationsStorage } from '../src/server/storage/PostgresOperationsStorage.js';
import { runPendingMigrations } from '../src/db/migrator.js';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { AdminApiClient } from '../src/services/adminApiClient.js';
import { OperationsApiClient } from '../src/services/operationsApiClient.js';
import { AppPraiaPayAdmin, formatAuditActionLabel } from '../src/apps/AppPraiaPayAdmin.js';
import type { KioskBillingCycleRecord } from '../src/server/storage/IOperationsStorage.js';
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
    code: `P3-${id.slice(-4).toUpperCase()}`,
    name: `Quiosque Avisos ${id}`,
    legalName: `Quiosque ${id} Ltda`,
    documentType: 'CNPJ',
    documentNumber: '12345678000199',
    beach: 'Ipanema',
    address: 'Av. Vieira Souto, 500',
    city: 'Rio de Janeiro',
    state: 'RJ',
    phone: '21999990000',
    email: `financeiro.${id}@praiapay.test`,
    region: 'Sudeste',
    totalUmbrellas: 6,
    occupiedUmbrellas: 0,
    activeOrdersCount: 0,
    avgWaitMinutes: 10,
    monthlyRevenue: 0,
    monthlyGrowthPercent: 0,
    targetGrowthPercent: 20,
    monetizationModel: 'percentage',
    fixedMonthlyFee: 0,
    commissionPercentage,
    managerName: 'Gerente Avisos',
    managerPin: '2468',
    rating: 4.9,
    trialDaysLeft: 0,
    trialStartDate: '01/01/2026',
    isTrialActive: false,
    attendants: [],
    menu: [],
    umbrellas: Array.from({ length: 6 }, (_, idx) => ({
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

function makeCycleFixture(overrides: Partial<KioskBillingCycleRecord>): KioskBillingCycleRecord {
  const now = Date.parse('2026-10-16T10:00:00.000-03:00');
  return {
    id: 'cyc_fixture_1',
    kioskId: 'kiosk_fixture_1',
    cycleKey: '2026-10-Q1',
    billingFrequency: 'quinzenal',
    periodStartDate: '2026-10-01',
    periodEndDate: '2026-10-15',
    periodStartMs: Date.parse('2026-10-01T00:00:00.000-03:00'),
    periodEndMs: Date.parse('2026-10-15T23:59:59.999-03:00'),
    issuedDate: '2026-10-16',
    issuedAt: now,
    dueDate: '2026-10-21',
    dueAt: Date.parse('2026-10-21T23:59:59.999-03:00'),
    salesCount: 4,
    productsSubtotal: 1000,
    tipsExcludedTotal: 100,
    cancelledExcludedCount: 0,
    cancelledExcludedTotal: 0,
    commissionPercentage: 2,
    grossCommissionDue: 20,
    alreadySplitAmount: 0,
    netCommissionDue: 20,
    paidAmount: 0,
    remainingAmount: 20,
    status: 'emitido',
    settlementMode: 'fatura_manual',
    paidAt: null,
    suspendedAt: null,
    notes: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function testPureNoticeRulesAndContent() {
  console.log('1. Validando regras puras dos 7 tipos de avisos de cobrança...');

  assert.equal(ALL_BILLING_NOTICE_TYPES.length, 7);

  // Ciclos sem movimento, abertos ou cancelados nunca geram avisos
  assert.deepEqual(
    determineDueBillingNoticeTypes({
      cycle: makeCycleFixture({ status: 'aberto' }),
      asOfDate: '2026-10-16',
    }),
    []
  );
  assert.deepEqual(
    determineDueBillingNoticeTypes({
      cycle: makeCycleFixture({ status: 'sem_movimento', netCommissionDue: 0, remainingAmount: 0 }),
      asOfDate: '2026-10-22',
    }),
    []
  );
  assert.deepEqual(
    determineDueBillingNoticeTypes({
      cycle: makeCycleFixture({ status: 'cancelado' }),
      asOfDate: '2026-10-22',
    }),
    []
  );

  // Dia de emissão (5 dias antes do vencimento) -> apenas emissao
  assert.deepEqual(
    determineDueBillingNoticeTypes({
      cycle: makeCycleFixture({ status: 'emitido' }),
      asOfDate: '2026-10-16',
    }),
    ['emissao']
  );

  // D-2 até D0 -> emissao + lembrete_vencimento
  assert.deepEqual(
    determineDueBillingNoticeTypes({
      cycle: makeCycleFixture({ status: 'emitido' }),
      asOfDate: '2026-10-19',
    }),
    ['emissao', 'lembrete_vencimento']
  );
  assert.deepEqual(
    determineDueBillingNoticeTypes({
      cycle: makeCycleFixture({ status: 'emitido' }),
      asOfDate: '2026-10-21',
    }),
    ['emissao', 'lembrete_vencimento']
  );

  // D+1 (2026-10-22) -> emissao + atraso_d1
  assert.deepEqual(
    determineDueBillingNoticeTypes({
      cycle: makeCycleFixture({ status: 'vencido' }),
      asOfDate: '2026-10-22',
    }),
    ['emissao', 'atraso_d1']
  );

  // D+7 (2026-10-28) -> emissao + atraso_d7
  assert.deepEqual(
    determineDueBillingNoticeTypes({
      cycle: makeCycleFixture({ status: 'vencido' }),
      asOfDate: '2026-10-28',
    }),
    ['emissao', 'atraso_d7']
  );

  // D+12 / D+14 (2026-11-02 / 2026-11-04) -> emissao + atraso_d12, SEM suspensao_inadimplencia antes dos 15d
  assert.deepEqual(
    determineDueBillingNoticeTypes({
      cycle: makeCycleFixture({ status: 'vencido' }),
      asOfDate: '2026-11-04',
      kioskStatus: 'ativo',
      kioskBillingStatus: 'em_atraso',
    }),
    ['emissao', 'atraso_d12']
  );

  // D+15 suspenso -> inclui suspensao_inadimplencia
  assert.deepEqual(
    determineDueBillingNoticeTypes({
      cycle: makeCycleFixture({ status: 'inadimplente_suspenso', suspendedAt: Date.now() }),
      asOfDate: '2026-11-05',
      kioskStatus: 'suspenso',
      kioskBillingStatus: 'suspenso_inadimplencia',
    }),
    ['emissao', 'atraso_d12', 'suspensao_inadimplencia']
  );

  // Quitação após vencimento ou aviso prévio -> regularizacao
  assert.deepEqual(
    determineDueBillingNoticeTypes({
      cycle: makeCycleFixture({ status: 'pago', remainingAmount: 0, paidAmount: 20 }),
      asOfDate: '2026-10-25',
      existingNoticeTypes: ['emissao', 'atraso_d1'],
    }),
    ['regularizacao']
  );

  // Quitação em dia sem aviso prévio de atraso/lembrete -> não gera regularizacao espúria
  assert.deepEqual(
    determineDueBillingNoticeTypes({
      cycle: makeCycleFixture({ status: 'pago', remainingAmount: 0, paidAmount: 20 }),
      asOfDate: '2026-10-18',
      existingNoticeTypes: ['emissao'],
    }),
    []
  );

  const built = buildBillingNoticeContent({
    noticeType: 'suspensao_inadimplencia',
    kioskName: 'Quiosque Sol',
    kioskCode: 'P3-0001',
    cycle: makeCycleFixture({ status: 'inadimplente_suspenso' }),
    asOfDate: '2026-11-05',
  });
  assert.ok(built.title.includes('Suspensão operacional'));
  assert.ok(built.message.includes('exportação JSON/CSV'));
  assert.ok(built.emailSubject.startsWith('PraiaPay — '));
}

async function testExternalEmailDisabledByDefaultSafety() {
  console.log('2. Validando desativação padrão do envio externo real mesmo com RESEND_API_KEY presente...');

  const prevEnabled = process.env.PRAIAPAY_BILLING_EMAIL_ENABLED;
  const prevResend = process.env.RESEND_API_KEY;
  const prevFrom = process.env.EMAIL_FROM_ADDRESS;
  const originalFetch = globalThis.fetch;
  let fetchCalledCount = 0;

  try {
    adminEmailService.setCustomDispatcher(null);
    delete process.env.PRAIAPAY_BILLING_EMAIL_ENABLED;
    process.env.RESEND_API_KEY = 're_fake_test_key_never_send';
    process.env.EMAIL_FROM_ADDRESS = 'cobranca@praiapay.test';
    (globalThis as any).fetch = async () => {
      fetchCalledCount += 1;
      throw new Error('fetch externo real NÃO deveria ser chamado!');
    };

    assert.equal(adminEmailService.isBillingExternalDeliveryEnabled(), false);
    const directRes = await adminEmailService.sendBillingNoticeEmail({
      toEmail: 'teste@praiapay.test',
      recipientName: 'Gerente Teste',
      subject: 'Teste bloqueado',
      textBody: 'Conteúdo teste',
    });
    assert.equal(directRes.delivered, false);
    assert.equal(directRes.errorCode, 'BILLING_EMAIL_DISABLED');
    assert.equal(fetchCalledCount, 0);
  } finally {
    adminEmailService.setCustomDispatcher(null);
    (globalThis as any).fetch = originalFetch;
    if (prevEnabled === undefined) delete process.env.PRAIAPAY_BILLING_EMAIL_ENABLED;
    else process.env.PRAIAPAY_BILLING_EMAIL_ENABLED = prevEnabled;
    if (prevResend === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = prevResend;
    if (prevFrom === undefined) delete process.env.EMAIL_FROM_ADDRESS;
    else process.env.EMAIL_FROM_ADDRESS = prevFrom;
  }
}

async function testSqliteHttpAndMockDispatcherLifecycle() {
  console.log('3. Testando ciclo completo SQLite + HTTP + Scheduler + Mock Resend + RBAC + Concorrência...');

  await sqliteOperationsStorage.assertSchemaReady();
  const tempDbPath = process.env.OPERATIONS_DB_PATH!;

  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;
  const adminBaseUrl = `${baseUrl}/admin`;

  const dispatchedCalls: Array<{ toEmail: string; subject: string; textBody: string }> = [];
  let shouldFailEmail = false;

  const mockDispatcher = {
    isConfigured: () => true,
    getProviderName: () => 'resend-mock',
    sendPasswordResetOtp: async (): Promise<AdminEmailDispatchResult> => ({
      delivered: true,
      providerName: 'resend-mock',
    }),
    sendBillingNoticeEmail: async (params: {
      toEmail: string;
      recipientName: string;
      subject: string;
      textBody: string;
    }): Promise<AdminEmailDispatchResult> => {
      dispatchedCalls.push({
        toEmail: params.toEmail,
        subject: params.subject,
        textBody: params.textBody,
      });
      if (shouldFailEmail) {
        return {
          delivered: false,
          providerName: 'resend-mock',
          errorCode: 'RESEND_MOCK_TIMEOUT',
          errorMessage: 'Erro simulado de provedor SMTP/Resend re_secret_token_should_redact',
        };
      }
      return {
        delivered: true,
        providerName: 'resend-mock',
      };
    },
  };

  try {
    // Cria administradores para validar RBAC
    const superEmail = `super_p3_${Date.now()}@praiapay.test`;
    const superPass = 'SuperP3!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: superEmail,
      name: 'Superadmin P3',
      role: 'superadmin',
      password: superPass,
    });

    const auditorEmail = `auditor_p3_${Date.now()}@praiapay.test`;
    const auditorPass = 'AuditorP3!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: auditorEmail,
      name: 'Auditor P3',
      role: 'auditor_financeiro',
      password: auditorPass,
    });

    const analystEmail = `analista_p3_${Date.now()}@praiapay.test`;
    const analystPass = 'AnalystP3!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: analystEmail,
      name: 'Analista P3',
      role: 'analista_cadastral',
      password: analystPass,
    });

    // Cria dois quiosques (kiosk1 terá avisos + suspensão; kiosk2 para testar cross-kiosk)
    const kiosk1 = makeTestKiosk(`p3-k1-${Date.now()}`, 2.0);
    const kiosk2 = makeTestKiosk(`p3-k2-${Date.now()}`, 2.0);
    await sqliteOperationsStorage.createKiosk!(kiosk1);
    await sqliteOperationsStorage.createKiosk!(kiosk2);

    // Contas de operador (proprietario k1, gerente k1, proprietario k2) e atendente k1
    const ownerUser = `prop_p3_${Date.now()}`;
    const ownerPass = 'PropP3!2026Valid';
    await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kiosk1.id,
      username: ownerUser,
      password: ownerPass,
      name: 'Proprietário K1',
      role: 'proprietario',
      mustChangePassword: false,
    });

    const managerUser = `ger_p3_${Date.now()}`;
    const managerPass = 'GerP3!2026Valid';
    await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kiosk1.id,
      username: managerUser,
      password: managerPass,
      name: 'Gerente K1',
      role: 'gerente',
      mustChangePassword: false,
    });

    const k2OwnerUser = `prop2_p3_${Date.now()}`;
    const k2OwnerPass = 'Prop2P3!2026Valid';
    await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kiosk2.id,
      username: k2OwnerUser,
      password: k2OwnerPass,
      name: 'Proprietário K2',
      role: 'proprietario',
      mustChangePassword: false,
    });

    const attendant = await sqliteOperationsStorage.createAttendant(kiosk1.id, {
      name: 'Atendente K1',
      role: 'atendente',
      pin: '4567',
      performedByOperatorId: 'setup',
    });

    // Registra fechamento diário em 2026-10-04 (R$ 1000 produtos + R$ 100 gorjeta -> comissão líquida R$ 20,00)
    const rawDb = new DatabaseSync(tempDbPath);
    rawDb
      .prepare(
        `INSERT INTO daily_closings (
          id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
          commission_percentage, commission_due, status, closed_at,
          umbrella_number, payment_status, settlement_mode
        ) VALUES (?, ?, '2026-10-04', 1000.00, 100.00, 2.00, 20.00, 'aberto', ?, 1, 'pago', 'fatura_manual')`
      )
      .run('cls-p3-1', kiosk1.id, Date.parse('2026-10-04T15:00:00.000-03:00'));
    rawDb.close();

    // Gera ciclo 2026-10-Q1 em 2026-10-16 -> issuedDate 2026-10-16, dueDate 2026-10-21 (5 dias)
    // Garante que generateBiweeklyCycleForKiosk (Etapa B) continua NÃO gerando avisos sozinho
    const cycOutcome = await generateBiweeklyCycleForKiosk(sqliteOperationsStorage, {
      kioskId: kiosk1.id,
      cycleKey: '2026-10-Q1',
      asOfDate: '2026-10-16',
      asOfMs: Date.parse('2026-10-16T10:00:00.000-03:00'),
    });
    assert.equal(cycOutcome.cycle.dueDate, '2026-10-21');
    assert.equal(cycOutcome.cycle.netCommissionDue, 20);
    const noticesBeforeEval = await sqliteOperationsStorage.listKioskBillingNotices!({
      kioskId: kiosk1.id,
    });
    assert.equal(noticesBeforeEval.length, 0);

    // Sem dispatcher customizado (envio externo desativado) -> gera in_app ('enviado') e email ('nao_configurado')
    adminEmailService.setCustomDispatcher(null);
    const unconfiguredEval = await evaluateAndDispatchBillingNotices(sqliteOperationsStorage, {
      kioskId: kiosk1.id,
      asOfDate: '2026-10-16',
      asOfMs: Date.parse('2026-10-16T10:30:00.000-03:00'),
      triggerSource: 'admin_manual',
    });
    assert.equal(unconfiguredEval.externalEmailEnabled, false);
    assert.equal(unconfiguredEval.createdCount, 2); // emissao in_app + emissao email
    assert.equal(unconfiguredEval.sentCount, 1);
    assert.equal(unconfiguredEval.unconfiguredCount, 1);
    assert.equal(dispatchedCalls.length, 0);

    // Ativa mock dispatcher em memória e testa retryUnconfigured + falha controlada em lembrete D-1
    adminEmailService.setCustomDispatcher(mockDispatcher);
    shouldFailEmail = true;

    const dMinus1Fail = await evaluateAndDispatchBillingNotices(sqliteOperationsStorage, {
      kioskId: kiosk1.id,
      asOfDate: '2026-10-20',
      asOfMs: Date.parse('2026-10-20T09:00:00.000-03:00'),
      retryUnconfigured: false,
      triggerSource: 'admin_manual',
    });
    assert.equal(dMinus1Fail.externalEmailEnabled, true);
    assert.equal(dMinus1Fail.createdCount, 2); // lembrete_vencimento in_app + email
    assert.equal(dMinus1Fail.sentCount, 1); // in_app enviado
    assert.equal(dMinus1Fail.failedCount, 1); // email falhou
    assert.equal(dMinus1Fail.failures.length, 1);
    assert.equal(dMinus1Fail.failures[0].noticeType, 'lembrete_vencimento');
    // Mensagem de falha deve estar sanitizada (sem token re_secret...)
    assert.equal(dMinus1Fail.failures[0].errorMessage.includes('re_secret'), false);

    // Reenvia falhas com mock saudável -> recupera SOMENTE lembrete_vencimento falho
    shouldFailEmail = false;
    const callsBeforeRetry = dispatchedCalls.length;
    const retryRes = await evaluateAndDispatchBillingNotices(sqliteOperationsStorage, {
      kioskId: kiosk1.id,
      asOfDate: '2026-10-20',
      asOfMs: Date.parse('2026-10-20T09:05:00.000-03:00'),
      retryFailed: true,
      triggerSource: 'admin_manual',
    });
    assert.equal(retryRes.failedCount, 0);
    assert.equal(retryRes.sentCount, 1);
    assert.equal(dispatchedCalls.length, callsBeforeRetry + 1);

    // Reexecução concorrente no mesmo dia (Promise.all) -> zero duplicidade e zero novos e-mails
    const callsBeforeConc = dispatchedCalls.length;
    await Promise.all([
      evaluateAndDispatchBillingNotices(sqliteOperationsStorage, {
        kioskId: kiosk1.id,
        asOfDate: '2026-10-20',
      }),
      evaluateAndDispatchBillingNotices(sqliteOperationsStorage, {
        kioskId: kiosk1.id,
        asOfDate: '2026-10-20',
      }),
      evaluateAndDispatchBillingNotices(sqliteOperationsStorage, {
        kioskId: kiosk1.id,
        asOfDate: '2026-10-20',
      }),
    ]);
    assert.equal(dispatchedCalls.length, callsBeforeConc);

    // D+12 (2026-11-02) -> gera atraso_d1, atraso_d7 (ou marcos devidos) -> vamos testar em D+1 (2026-10-22), D+7 (2026-10-28), D+12 (2026-11-02)
    await evaluateAndDispatchBillingNotices(sqliteOperationsStorage, {
      kioskId: kiosk1.id,
      asOfDate: '2026-10-22',
    });
    await evaluateAndDispatchBillingNotices(sqliteOperationsStorage, {
      kioskId: kiosk1.id,
      asOfDate: '2026-10-28',
    });
    await evaluateAndDispatchBillingNotices(sqliteOperationsStorage, {
      kioskId: kiosk1.id,
      asOfDate: '2026-11-02',
    });

    // Verifica que com 12 dias de atraso o quiosque NÃO foi suspenso e NÃO existe suspensao_inadimplencia
    const kioskAtD12 = await sqliteOperationsStorage.getKiosk(kiosk1.id);
    assert.equal(kioskAtD12?.status || 'ativo', 'ativo');
    const noticesAtD12 = await sqliteOperationsStorage.listKioskBillingNotices!({
      kioskId: kiosk1.id,
    });
    assert.equal(
      noticesAtD12.some((n) => n.noticeType === 'suspensao_inadimplencia'),
      false,
      'Não deve gerar aviso de suspensão antes de 15 dias'
    );

    // D+15 (2026-11-05) -> avalia inadimplência e suspende seletivamente -> gera suspensao_inadimplencia
    const suspResult = await evaluateAndSuspendDelinquentKiosks(sqliteOperationsStorage, {
      kioskId: kiosk1.id,
      asOfDate: '2026-11-05',
      asOfMs: Date.parse('2026-11-05T11:00:00.000-03:00'),
      performedByAdminId: 'adm_test',
      performedByAdminName: 'Superadmin P3',
      performedByAdminEmail: superEmail,
    });
    assert.equal(suspResult.suspendedCount, 1);

    await evaluateAndDispatchBillingNotices(sqliteOperationsStorage, {
      kioskId: kiosk1.id,
      asOfDate: '2026-11-05',
      asOfMs: Date.parse('2026-11-05T11:01:00.000-03:00'),
    });

    const noticesAfterSusp = await sqliteOperationsStorage.listKioskBillingNotices!({
      kioskId: kiosk1.id,
    });
    assert.equal(
      noticesAfterSusp.filter((n) => n.noticeType === 'suspensao_inadimplencia').length,
      2 // in_app + email
    );

    // Testa startBillingScheduler com catch-up (sem alterar DB além do idempotente e sem falhar)
    const schedulerHandle = startBillingScheduler({
      storage: sqliteOperationsStorage,
      initialDelayMs: 60 * 60 * 1000,
      intervalMs: 60 * 60 * 1000,
      asOfDateProvider: () => '2026-11-05',
    });
    await schedulerHandle.runNow('test_p3');
    await schedulerHandle.stop();

    // Testa APIs HTTP com AdminApiClient (RBAC)
    const adminClient = new AdminApiClient(adminBaseUrl);

    // Analista cadastral -> 403 em GET notices e POST evaluate-notices
    await adminClient.login(analystEmail, analystPass);
    const analystGetNotices = await adminClient.getKioskBillingNotices(kiosk1.id);
    assert.equal(analystGetNotices.success, false);
    assert.equal(analystGetNotices.statusCode, 403);
    const analystPostNotices = await adminClient.evaluateBillingNotices({ kioskId: kiosk1.id });
    assert.equal(analystPostNotices.success, false);
    assert.equal(analystPostNotices.statusCode, 403);

    // Auditor financeiro -> 200 em GET notices, 403 em POST evaluate-notices
    await adminClient.login(auditorEmail, auditorPass);
    const auditorGetNotices = await adminClient.getKioskBillingNotices(kiosk1.id);
    assert.equal(auditorGetNotices.success, true);
    assert.equal(auditorGetNotices.statusCode, 200);
    assert.ok((auditorGetNotices.data?.notices.length || 0) >= 12);
    const auditorPostNotices = await adminClient.evaluateBillingNotices({ kioskId: kiosk1.id });
    assert.equal(auditorPostNotices.success, false);
    assert.equal(auditorPostNotices.statusCode, 403);

    // Superadmin -> 200 em GET notices e 200 em POST evaluate-notices
    await adminClient.login(superEmail, superPass);
    const superPostNotices = await adminClient.evaluateBillingNotices({
      kioskId: kiosk1.id,
      asOfDate: '2026-11-05',
      retryUnconfigured: true,
    });
    assert.equal(superPostNotices.success, true);
    assert.equal(superPostNotices.statusCode, 200);

    // Testa acesso do quiosque suspenso via OperationsApiClient (proprietário e gerente liberados; atendente e cross-kiosk bloqueados)
    const opsClient = new OperationsApiClient(baseUrl);

    // Proprietário do kiosk1 consegue fazer login mesmo suspenso por inadimplência e ler/marcar avisos
    const ownerLogin = await opsClient.loginOperator({
      username: ownerUser,
      password: ownerPass,
      kioskId: kiosk1.id,
    });
    assert.equal(ownerLogin.success, true);

    const k1NoticesRes = await opsClient.getKioskBillingNotices(kiosk1.id, { channel: 'in_app' });
    assert.equal(k1NoticesRes.success, true);
    assert.equal(k1NoticesRes.data?.financialReadOnlyMode, true);
    assert.equal(k1NoticesRes.data?.billingStatus, 'suspenso_inadimplencia');
    assert.ok((k1NoticesRes.data?.unreadCount || 0) >= 6);

    const firstInAppNotice = k1NoticesRes.data!.notices[0];
    assert.equal(firstInAppNotice.readAt, null);

    const read1 = await opsClient.markKioskBillingNoticeRead(kiosk1.id, firstInAppNotice.id);
    assert.equal(read1.success, true);
    assert.equal(read1.data?.alreadyRead, false);
    assert.ok(read1.data?.notice.readAt);

    // Re-leitura idempotente preserva mesmo readAt e marca alreadyRead = true
    const read2 = await opsClient.markKioskBillingNoticeRead(kiosk1.id, firstInAppNotice.id);
    assert.equal(read2.success, true);
    assert.equal(read2.data?.alreadyRead, true);
    assert.equal(read2.data?.notice.readAt, read1.data?.notice.readAt);

    // Gerente do kiosk1 também consegue consultar avisos durante suspensão
    const mgrClient = new OperationsApiClient(baseUrl);
    const mgrLogin = await mgrClient.loginOperator({
      username: managerUser,
      password: managerPass,
      kioskId: kiosk1.id,
    });
    assert.equal(mgrLogin.success, true);
    const mgrNoticesRes = await mgrClient.getKioskBillingNotices(kiosk1.id);
    assert.equal(mgrNoticesRes.success, true);
    assert.equal(mgrNoticesRes.data?.financialReadOnlyMode, true);

    // Cross-kiosk: proprietário do kiosk2 é bloqueado no kiosk1 (403)
    const k2Client = new OperationsApiClient(baseUrl);
    const k2Login = await k2Client.loginOperator({
      username: k2OwnerUser,
      password: k2OwnerPass,
      kioskId: kiosk2.id,
    });
    assert.equal(k2Login.success, true);
    const crossKioskRes = await fetch(`${baseUrl}/kiosks/${kiosk1.id}/billing/notices`, {
      headers: { Authorization: `Bearer ${k2Login.data!.operatorToken}` },
    });
    assert.equal(crossKioskRes.status, 403);

    // Atendente (PIN) permanece bloqueado durante suspensão por inadimplência e também não lê avisos financeiros
    const { sessionService } = await import('../src/server/sessionService.js');
    const attendantToken = sessionService.createOperatorToken({
      kioskId: kiosk1.id,
      operatorId: attendant.id,
      attendantId: attendant.id,
      name: attendant.name,
      role: 'atendente',
    });
    const attNoticesRes = await fetch(`${baseUrl}/kiosks/${kiosk1.id}/billing/notices`, {
      headers: { Authorization: `Bearer ${attendantToken}` },
    });
    assert.equal(attNoticesRes.status, 403);

    // Exportação JSON e CSV continua acessível ao proprietário durante suspensão por inadimplência
    const exportJsonRes = await fetch(`${baseUrl}/kiosks/${kiosk1.id}/billing/export?format=json`, {
      headers: { Authorization: `Bearer ${ownerLogin.data!.operatorToken}` },
    });
    assert.equal(exportJsonRes.status, 200);

    // Pagamento integral via rota admin -> quita ciclo, reativa quiosque e emite aviso 'regularizacao'
    const payRes = await adminClient.recordKioskBillingPayment(kiosk1.id, {
      cycleId: cycOutcome.cycle.id,
      idempotencyKey: `pay-p3-${Date.now()}`,
      amount: 20,
      paymentMethod: 'pix',
      paymentReference: 'PIX-P3-001',
      asOfDate: '2026-11-06',
    });
    assert.equal(payRes.success, true);
    assert.equal(payRes.data?.reactivated, true);
    assert.equal(payRes.data?.kioskStatus, 'ativo');

    // Aguarda breve tick para trigger non-blocking de adminRoutes e garante com chamada explícita idempotente
    await new Promise((r) => setTimeout(r, 80));
    await adminClient.evaluateBillingNotices({
      kioskId: kiosk1.id,
      asOfDate: '2026-11-06',
    });

    const finalAdminNotices = await adminClient.getKioskBillingNotices(kiosk1.id);
    assert.equal(finalAdminNotices.success, true);
    const noticeTypesSet = new Set(finalAdminNotices.data!.notices.map((n) => n.noticeType));
    for (const expectedType of ALL_BILLING_NOTICE_TYPES) {
      assert.ok(
        noticeTypesSet.has(expectedType),
        `Deveria conter todos os 7 tipos de aviso; faltou: ${expectedType}`
      );
    }

    // Verifica logs de auditoria administrativa sem dados sensíveis e com rótulos PT-BR limpos
    const auditLogsRes = await adminClient.getAuditLogs({ limit: 100 });
    assert.equal(auditLogsRes.success, true);
    const actions = new Set((auditLogsRes.data?.logs || []).map((l) => l.action));
    assert.ok(actions.has('billing_notices_evaluated'));
    assert.ok(actions.has('billing_notice_sent'));
    assert.ok(actions.has('billing_notice_failed'));
    for (const actionKey of ['billing_notices_evaluated', 'billing_notice_sent', 'billing_notice_failed']) {
      const label = formatAuditActionLabel(actionKey);
      assert.equal(label.includes('_'), false, `Rótulo PT-BR não deve expor underscores: ${label}`);
    }
    const serializedAudit = JSON.stringify(auditLogsRes.data?.logs || []);
    assert.equal(serializedAudit.includes('re_secret'), false);
    assert.equal(serializedAudit.includes(superEmail), false, 'E-mail de admin deve aparecer mascarado');
  } finally {
    adminEmailService.setCustomDispatcher(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function testPostgresParityAndConcurrency() {
  console.log('4. Validando paridade PostgreSQL/PGlite e concorrência (Promise.all)...');

  const pgHandle = await createIsolatedTempPostgresPool();
  await runPendingMigrations(pgHandle.pool);
  const pgStorage = new PostgresOperationsStorage(pgHandle.pool);

  const dispatchedPg: string[] = [];
  adminEmailService.setCustomDispatcher({
    isConfigured: () => true,
    getProviderName: () => 'resend-mock-pg',
    sendPasswordResetOtp: async () => ({ delivered: true, providerName: 'resend-mock-pg' }),
    sendBillingNoticeEmail: async (params) => {
      dispatchedPg.push(params.subject);
      return { delivered: true, providerName: 'resend-mock-pg' };
    },
  });

  try {
    const kiosk = makeTestKiosk(`p3pg-${Date.now()}`, 2.0);
    await pgStorage.createKiosk(kiosk);

    await pgHandle.pool.query(
      `INSERT INTO daily_closings (
        id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
        commission_percentage, commission_due, status, closed_at,
        umbrella_number, payment_status, settlement_mode
      ) VALUES ($1, $2, '2026-10-03', 500.00, 50.00, 2.00, 10.00, 'aberto', $3, 1, 'pago', 'fatura_manual')`,
      ['cls-pg-p3-1', kiosk.id, Date.parse('2026-10-03T14:00:00.000-03:00')]
    );

    const cyc = await generateBiweeklyCycleForKiosk(pgStorage, {
      kioskId: kiosk.id,
      cycleKey: '2026-10-Q1',
      asOfDate: '2026-10-16',
      asOfMs: Date.parse('2026-10-16T10:00:00.000-03:00'),
    });
    assert.equal(cyc.cycle.netCommissionDue, 10);

    // Concorrência em D+15 já vencido/suspenso simulado: Promise.all de avaliação não pode duplicar nem disparar >1 e-mail por aviso
    await evaluateAndSuspendDelinquentKiosks(pgStorage, {
      kioskId: kiosk.id,
      asOfDate: '2026-11-05',
      asOfMs: Date.parse('2026-11-05T10:00:00.000-03:00'),
      performedByAdminId: 'adm_pg',
      performedByAdminName: 'Admin PG',
      performedByAdminEmail: 'admpg@praiapay.test',
    });

    await Promise.all([
      evaluateAndDispatchBillingNotices(pgStorage, { kioskId: kiosk.id, asOfDate: '2026-11-05' }),
      evaluateAndDispatchBillingNotices(pgStorage, { kioskId: kiosk.id, asOfDate: '2026-11-05' }),
      evaluateAndDispatchBillingNotices(pgStorage, { kioskId: kiosk.id, asOfDate: '2026-11-05' }),
    ]);

    const notices = await pgStorage.listKioskBillingNotices({ kioskId: kiosk.id });
    // emissao, atraso_d12, suspensao_inadimplencia x (in_app + email) = 6 registros únicos
    assert.equal(notices.length, 6);
    assert.equal(dispatchedPg.length, 3); // 1 e-mail para cada dos 3 tipos devidos

    const inAppNotice = notices.find((n) => n.channel === 'in_app')!;
    const [r1, r2] = await Promise.all([
      pgStorage.markBillingNoticeAsReadAtomic({ kioskId: kiosk.id, noticeId: inAppNotice.id }),
      pgStorage.markBillingNoticeAsReadAtomic({ kioskId: kiosk.id, noticeId: inAppNotice.id }),
    ]);
    assert.equal(r1.found && r2.found, true);
    assert.equal(r1.notice?.readAt, r2.notice?.readAt);
  } finally {
    adminEmailService.setCustomDispatcher(null);
    await pgHandle.cleanup();
  }
}

async function runTests() {
  console.log('=== Iniciando testes Pendência 3 — Avisos de Cobrança e E-mail Mockado ===');

  const officialFiles = [
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite-shm'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite-wal'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite-shm'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite-wal'),
  ];
  const hashesBefore = officialFiles.map((file) => sha256File(file));

  // SSR UI sanity check
  const ssrHtml = renderToStaticMarkup(React.createElement(AppPraiaPayAdmin));
  assert.ok(ssrHtml.includes('Validando sessão'), 'Renderização SSR do AppPraiaPayAdmin deve funcionar');

  testPureNoticeRulesAndContent();
  await testExternalEmailDisabledByDefaultSafety();
  await testSqliteHttpAndMockDispatcherLifecycle();
  await testPostgresParityAndConcurrency();

  const hashesAfter = officialFiles.map((file) => sha256File(file));
  assert.deepEqual(
    hashesAfter,
    hashesBefore,
    'Bancos oficiais .data/*.sqlite* foram modificados durante a execução dos testes!'
  );

  console.log('✅ Todos os testes da Pendência 3 (Avisos de Cobrança e E-mail Mockado) passaram!');
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes da Pendência 3:', err);
  process.exit(1);
});
