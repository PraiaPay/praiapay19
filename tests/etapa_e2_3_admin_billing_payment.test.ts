/**
 * PRAIAPAY — Suíte de Testes Isolados: Etapa E2.3 (Registro Manual de Pagamentos de Comissão)
 *
 * Valida em ambiente isolado (SQLite temporário + Express HTTP):
 * 1. Renderização SSR do AppPraiaPayAdmin e presença dos contratos de interface da Etapa E2.3:
 *    - Botão "Registrar Pagamento" restrito exclusivamente a superadmin (canEvaluateDelinquency).
 *    - Modal com seleção de ciclo, valor, método (PIX, boleto, transferência, ajuste manual),
 *      referência/comprovante e observações.
 *    - Proteção contra clique/envio duplicado (paymentSubmitLockRef + isSubmittingPayment).
 *    - Atualização de ciclos, histórico de pagamentos, totais e lista de inadimplentes após registro.
 *    - Reutilização de adminApiClient.recordKioskBillingPayment().
 * 2. Helpers puros parseCurrencyAmountInput e validateBillingPaymentInput:
 *    - Bloqueio de zero, negativo, não numérico e valor acima do saldo pendente.
 *    - Suporte a pagamento parcial e quitação total com cálculo exato do saldo atualizado.
 * 3. Fluxo real de API em banco SQLite isolado:
 *    - RBAC: analista_cadastral e auditor_financeiro bloqueados (HTTP 403) no POST de pagamento;
 *      auditor_financeiro mantém acesso somente leitura e exportações.
 *    - Pagamento zero/negativo bloqueado (HTTP 400).
 *    - Pagamento acima do saldo pendente bloqueado (HTTP 409) sem alterar saldos.
 *    - Pagamento parcial executado pelo superadmin (status parcialmente_pago, saldo atualizado).
 *    - Envio/clique duplicado concorrente com mesma idempotencyKey não duplica lançamento.
 *    - Quitação total regulariza o ciclo, atualiza histórico/totais e reativa o quiosque automaticamente,
 *      removendo-o da lista de inadimplentes.
 * 4. Integridade byte a byte dos bancos oficiais .data/praiapay_*.sqlite*.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  AppPraiaPayAdmin,
  parseCurrencyAmountInput,
  validateBillingPaymentInput,
} from '../src/apps/AppPraiaPayAdmin.js';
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
    code: `E23-${id.slice(-4).toUpperCase()}`,
    name: `Quiosque Copacabana ${id}`,
    legalName: `Quiosque ${id} Ltda`,
    documentType: 'CNPJ',
    documentNumber: '12345678000199',
    beach: 'Copacabana',
    address: 'Av. Atlântica, 900',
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
    managerName: 'Gerente E2.3',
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
  console.log('=== Iniciando testes Etapa E2.3 — Registro Manual de Pagamentos ===');

  const officialFiles = [
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite-shm'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite-wal'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite-shm'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite-wal'),
  ];
  const hashesBefore = officialFiles.map((file) => sha256File(file));

  // 1. Renderização SSR inicial sem falhas
  const ssrHtml = renderToStaticMarkup(React.createElement(AppPraiaPayAdmin));
  assert.ok(ssrHtml.includes('Validando sessão'), 'Renderização SSR inicial deve funcionar');

  // 2. Validação dos helpers puros de moeda e regras de pagamento
  assert.equal(parseCurrencyAmountInput('15,50'), 15.5);
  assert.equal(parseCurrencyAmountInput('15.50'), 15.5);
  assert.equal(parseCurrencyAmountInput('R$ 1.234,56'), 1234.56);
  assert.equal(parseCurrencyAmountInput('abc'), null);
  assert.equal(parseCurrencyAmountInput(''), null);

  // Zero bloqueado
  const zeroCheck = validateBillingPaymentInput({
    rawAmount: '0,00',
    cycleRemainingAmount: 20,
    cycleId: 'cyc-1',
  });
  assert.equal(zeroCheck.valid, false);
  assert.ok(zeroCheck.errorMessage?.includes('maior que zero'));

  // Negativo bloqueado
  const negativeCheck = validateBillingPaymentInput({
    rawAmount: '-10,00',
    cycleRemainingAmount: 20,
    cycleId: 'cyc-1',
  });
  assert.equal(negativeCheck.valid, false);
  assert.ok(negativeCheck.errorMessage?.includes('maior que zero'));

  // Acima do saldo pendente bloqueado
  const overCheck = validateBillingPaymentInput({
    rawAmount: '20,01',
    cycleRemainingAmount: 20,
    cycleId: 'cyc-1',
  });
  assert.equal(overCheck.valid, false);
  assert.ok(overCheck.errorMessage?.includes('supera o saldo pendente'));

  // Pagamento parcial válido
  const partialCheck = validateBillingPaymentInput({
    rawAmount: '6,50',
    cycleRemainingAmount: 20,
    cycleId: 'cyc-1',
  });
  assert.equal(partialCheck.valid, true);
  assert.equal(partialCheck.amount, 6.5);
  assert.equal(partialCheck.remainingAfter, 13.5);
  assert.equal(partialCheck.isFullSettlement, false);

  // Quitação total válida
  const fullCheck = validateBillingPaymentInput({
    rawAmount: '20,00',
    cycleRemainingAmount: 20,
    cycleId: 'cyc-1',
  });
  assert.equal(fullCheck.valid, true);
  assert.equal(fullCheck.amount, 20);
  assert.equal(fullCheck.remainingAfter, 0);
  assert.equal(fullCheck.isFullSettlement, true);

  // 3. Validação dos contratos de UI, RBAC, métodos e anti-duplicidade em AppPraiaPayAdmin.tsx
  const adminTsxPath = path.join(PROJECT_ROOT, 'src', 'apps', 'AppPraiaPayAdmin.tsx');
  const adminSource = fs.readFileSync(adminTsxPath, 'utf-8');

  assert.ok(
    adminSource.includes('data-testid="open-record-payment-modal-btn"') &&
      adminSource.includes('<span>Registrar Pagamento</span>') &&
      adminSource.includes('canEvaluateDelinquency'),
    'Botão Registrar Pagamento deve existir e estar restrito a canEvaluateDelinquency (superadmin)'
  );
  assert.ok(
    adminSource.includes('data-testid="billing-record-payment-modal"') &&
      adminSource.includes('data-testid="payment-cycle-select"') &&
      adminSource.includes('data-testid="payment-amount-input"') &&
      adminSource.includes('data-testid="payment-fill-full-btn"') &&
      adminSource.includes('data-testid="payment-method-select"') &&
      adminSource.includes('data-testid="payment-reference-input"') &&
      adminSource.includes('data-testid="payment-notes-input"') &&
      adminSource.includes('data-testid="payment-balance-preview"') &&
      adminSource.includes('data-testid="payment-form-error"') &&
      adminSource.includes('data-testid="confirm-record-payment-btn"'),
    'Modal de registro de pagamento deve conter todos os campos e feedbacks exigidos'
  );
  assert.ok(
    adminSource.includes('<option value="pix">PIX</option>') &&
      adminSource.includes('<option value="boleto">Boleto</option>') &&
      adminSource.includes('<option value="transferencia">Transferência</option>') &&
      adminSource.includes('<option value="ajuste_manual">Ajuste Manual</option>'),
    'Modal deve oferecer os 4 métodos de pagamento exigidos (PIX, boleto, transferência e ajuste manual)'
  );
  assert.ok(
    adminSource.includes('paymentSubmitLockRef.current || isSubmittingPayment') &&
      adminSource.includes('paymentSubmitLockRef.current = true;'),
    'Deve bloquear clique/envio duplicado durante o processamento do pagamento'
  );
  assert.equal(
    adminSource.match(/adminApiClient\.recordKioskBillingPayment/g)?.length,
    1,
    'Deve utilizar adminApiClient.recordKioskBillingPayment() exatamente uma vez sem duplicar endpoint'
  );
  assert.equal(
    adminSource.includes('/billing/payments'),
    false,
    'Não deve hardcodar rota /billing/payments manualmente na UI'
  );
  assert.ok(
    adminSource.includes('loadKioskBillingDetails(updatedKioskItem)') &&
      adminSource.includes('loadPlatformData(adminUser)'),
    'Deve atualizar ciclos, histórico de pagamentos, totais e lista de inadimplentes após o registro'
  );

  // 4. Fluxo real de API em banco SQLite isolado
  const express = (await import('express')).default;
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');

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
    const superEmail = `super_e23_${Date.now()}@praiapay.test`;
    const superPass = 'SuperE23!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: superEmail,
      name: 'Superadmin E2.3',
      role: 'superadmin',
      password: superPass,
    });

    const auditorEmail = `auditor_e23_${Date.now()}@praiapay.test`;
    const auditorPass = 'AuditorE23!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: auditorEmail,
      name: 'Auditor E2.3',
      role: 'auditor_financeiro',
      password: auditorPass,
    });

    const analystEmail = `analista_e23_${Date.now()}@praiapay.test`;
    const analystPass = 'AnalystE23!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: analystEmail,
      name: 'Analista E2.3',
      role: 'analista_cadastral',
      password: analystPass,
    });

    const kiosk = makeTestKiosk(`e23-kiosk-${Date.now()}`, 2.0);
    await sqliteOperationsStorage.createKiosk!(kiosk);

    const rawDb = new DatabaseSync(tempDbPath);
    rawDb
      .prepare(
        `INSERT INTO daily_closings (
          id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
          commission_percentage, commission_due, status, closed_at,
          umbrella_number, payment_status, settlement_mode
        ) VALUES (?, ?, '2026-10-05', 1000.00, 100.00, 2.00, 20.00, 'aberto', ?, 1, 'pago', 'fatura_manual')`
      )
      .run('cls-e23-q1', kiosk.id, Date.parse('2026-10-05T14:00:00.000-03:00'));
    rawDb.close();

    // Gera ciclo vencido há > 15 dias e suspende o quiosque via evaluateDelinquency
    const cycleGen = await generateBiweeklyCycleForKiosk(sqliteOperationsStorage, {
      kioskId: kiosk.id,
      cycleKey: '2026-10-Q1',
      asOfDate: '2026-10-22',
      asOfMs: Date.parse('2026-10-22T10:00:00.000-03:00'),
    });
    const cycleId = cycleGen.cycle.id;

    const client = new AdminApiClient(adminBaseUrl);

    // Superadmin suspende previamente o quiosque por inadimplência
    await client.login(superEmail, superPass);
    const evalRes = await client.evaluateDelinquency({ kioskId: kiosk.id });
    assert.equal(evalRes.success, true);
    assert.equal(evalRes.data?.suspendedCount, 1);

    // RBAC: analista_cadastral não registra pagamento nem lê detalhes
    await client.login(analystEmail, analystPass);
    const analystAttempt = await client.recordKioskBillingPayment(kiosk.id, {
      cycleId,
      idempotencyKey: 'e23-rbac-analyst',
      amount: 5,
      paymentMethod: 'pix',
    });
    assert.equal(analystAttempt.success, false);
    assert.equal(analystAttempt.statusCode, 403);

    // RBAC: auditor_financeiro lê detalhes mas NÃO pode registrar pagamento (somente leitura)
    await client.login(auditorEmail, auditorPass);
    const auditorRead = await client.getKioskBillingCycles(kiosk.id);
    assert.equal(auditorRead.success, true);
    assert.equal(auditorRead.data?.cycles[0].remainingAmount, 20);

    const auditorWrite = await client.recordKioskBillingPayment(kiosk.id, {
      cycleId,
      idempotencyKey: 'e23-rbac-auditor',
      amount: 5,
      paymentMethod: 'pix',
    });
    assert.equal(auditorWrite.success, false);
    assert.equal(auditorWrite.statusCode, 403);

    // Superadmin autenticado para testes funcionais de pagamento
    await client.login(superEmail, superPass);

    // Zero e negativo bloqueados
    const zeroApiRes = await client.recordKioskBillingPayment(kiosk.id, {
      cycleId,
      idempotencyKey: 'e23-zero',
      amount: 0,
      paymentMethod: 'pix',
    });
    assert.equal(zeroApiRes.success, false);
    assert.equal(zeroApiRes.statusCode, 400);

    const negApiRes = await client.recordKioskBillingPayment(kiosk.id, {
      cycleId,
      idempotencyKey: 'e23-neg',
      amount: -5,
      paymentMethod: 'boleto',
    });
    assert.equal(negApiRes.success, false);
    assert.equal(negApiRes.statusCode, 400);

    // Acima do saldo bloqueado (20.01 > 20.00) sem alterar saldo
    const overApiRes = await client.recordKioskBillingPayment(kiosk.id, {
      cycleId,
      idempotencyKey: 'e23-over',
      amount: 20.01,
      paymentMethod: 'transferencia',
    });
    assert.equal(overApiRes.success, false);
    assert.equal(overApiRes.statusCode, 409);

    const cyclesAfterBlocked = await client.getKioskBillingCycles(kiosk.id);
    assert.equal(cyclesAfterBlocked.data?.cycles[0].remainingAmount, 20);

    // Pagamento parcial de R$ 6,00 (com transferência + referência + observações)
    const partialRes = await client.recordKioskBillingPayment(kiosk.id, {
      cycleId,
      idempotencyKey: 'e23-partial-key-1',
      amount: 6,
      paymentMethod: 'transferencia',
      paymentReference: 'TED-E23-001',
      notes: 'Primeira parcela conciliada',
    });
    assert.equal(partialRes.success, true);
    assert.equal(partialRes.statusCode, 201);
    assert.equal(partialRes.data?.isDuplicate, false);
    assert.equal(partialRes.data?.cycle.status, 'inadimplente_suspenso');
    assert.equal(partialRes.data?.cycle.paidAmount, 6);
    assert.equal(partialRes.data?.cycle.remainingAmount, 14);
    assert.equal(partialRes.data?.reactivated, false);
    assert.equal(partialRes.data?.kioskStatus, 'suspenso');

    // Envio/clique duplicado concorrente com a MESMA idempotencyKey
    const [dupA, dupB] = await Promise.all([
      client.recordKioskBillingPayment(kiosk.id, {
        cycleId,
        idempotencyKey: 'e23-partial-key-1',
        amount: 6,
        paymentMethod: 'transferencia',
        paymentReference: 'TED-E23-001',
      }),
      client.recordKioskBillingPayment(kiosk.id, {
        cycleId,
        idempotencyKey: 'e23-partial-key-1',
        amount: 6,
        paymentMethod: 'transferencia',
        paymentReference: 'TED-E23-001',
      }),
    ]);
    assert.equal(dupA.success, true);
    assert.equal(dupB.success, true);
    assert.equal(dupA.data?.isDuplicate, true);
    assert.equal(dupB.data?.isDuplicate, true);

    const paymentsAfterPartial = await client.getKioskBillingPayments(kiosk.id);
    assert.equal(paymentsAfterPartial.data?.payments.length, 1);

    // Auditoria após pagamento parcial + replay idempotente: deve existir exatamente 1 billing_payment_recorded com e-mail mascarado
    const auditAfterPartial = await client.getAuditLogs({
      targetType: 'kiosk',
      targetId: kiosk.id,
      limit: 50,
    });
    assert.equal(auditAfterPartial.success, true);
    const partialPayAudits = (auditAfterPartial.data?.logs || []).filter(
      (l) => l.action === 'billing_payment_recorded'
    );
    assert.equal(
      partialPayAudits.length,
      1,
      'Pagamento parcial deve gerar exatamente 1 registro billing_payment_recorded mesmo após replay idempotente'
    );
    assert.equal(partialPayAudits[0].adminName, 'Superadmin E2.3');
    assert.equal(partialPayAudits[0].adminEmail, 's***@praiapay.test');
    assert.equal(partialPayAudits[0].adminEmail.includes(superEmail), false);
    const partialNewState = JSON.parse(partialPayAudits[0].newState || '{}');
    assert.equal(partialNewState.amount, 6);
    assert.equal(partialNewState.remainingAmount, 14);
    assert.equal(partialNewState.reactivated, false);
    assert.equal(
      (auditAfterPartial.data?.logs || []).filter(
        (l) => l.action === 'reactivate_kiosk_delinquency_regularized'
      ).length,
      0
    );

    // Tentativa acima do saldo restante atual (14.01 > 14.00) bloqueada
    const overAfterPartial = await client.recordKioskBillingPayment(kiosk.id, {
      cycleId,
      idempotencyKey: 'e23-over-after-partial',
      amount: 14.01,
      paymentMethod: 'ajuste_manual',
    });
    assert.equal(overAfterPartial.success, false);
    assert.equal(overAfterPartial.statusCode, 409);

    // Quitação total do saldo restante (R$ 14,00 via ajuste_manual) -> reativa o quiosque automaticamente
    const fullRes = await client.recordKioskBillingPayment(kiosk.id, {
      cycleId,
      idempotencyKey: 'e23-full-key-2',
      amount: 14,
      paymentMethod: 'ajuste_manual',
      paymentReference: 'AJUSTE-E23-002',
      notes: 'Quitação final de comissão',
    });
    assert.equal(fullRes.success, true);
    assert.equal(fullRes.statusCode, 201);
    assert.equal(fullRes.data?.isDuplicate, false);
    assert.equal(fullRes.data?.cycle.status, 'pago');
    assert.equal(fullRes.data?.cycle.paidAmount, 20);
    assert.equal(fullRes.data?.cycle.remainingAmount, 0);
    assert.equal(fullRes.data?.reactivated, true);
    assert.equal(fullRes.data?.kioskStatus, 'ativo');
    assert.equal(fullRes.data?.billingStatus, 'regular');

    // Auditoria após quitação com reativação automática: 2 pagamentos + 1 reativação distinta, ambos com e-mail mascarado do superadmin
    const auditAfterReact = await client.getAuditLogs({
      targetType: 'kiosk',
      targetId: kiosk.id,
      limit: 50,
    });
    assert.equal(auditAfterReact.success, true);
    const fullPayAudits = (auditAfterReact.data?.logs || []).filter(
      (l) => l.action === 'billing_payment_recorded'
    );
    const reactAudits = (auditAfterReact.data?.logs || []).filter(
      (l) => l.action === 'reactivate_kiosk_delinquency_regularized'
    );
    assert.equal(fullPayAudits.length, 2, 'Deve haver 2 eventos billing_payment_recorded (parcial + integral)');
    assert.equal(reactAudits.length, 1, 'Deve haver exatamente 1 evento de reativação automática');
    assert.equal(reactAudits[0].adminName, 'Superadmin E2.3');
    assert.equal(reactAudits[0].adminEmail, 's***@praiapay.test');
    assert.equal(reactAudits[0].adminEmail.includes(superEmail), false);
    assert.ok(
      fullPayAudits.every((l) => l.adminEmail === 's***@praiapay.test' && l.adminName === 'Superadmin E2.3')
    );

    // Confirma atualização de ciclos, histórico de pagamentos e saída da lista de inadimplentes
    const finalCycles = await client.getKioskBillingCycles(kiosk.id);
    assert.equal(finalCycles.data?.kioskStatus, 'ativo');
    assert.equal(finalCycles.data?.billingStatus, 'regular');
    assert.equal(finalCycles.data?.cycles[0].remainingAmount, 0);

    const finalPayments = await client.getKioskBillingPayments(kiosk.id);
    assert.equal(finalPayments.data?.payments.length, 2);

    const finalDelinquents = await client.getDelinquentKiosks();
    assert.equal(
      finalDelinquents.data?.delinquentKiosks.some((item) => item.kioskId === kiosk.id),
      false,
      'Quiosque quitado não deve permanecer na lista de inadimplentes'
    );

    // Pagamento parcial e integral em quiosque ATIVO (sem reativação) também deve auditar ambos os pagamentos
    const activeKiosk = makeTestKiosk(`e23-active-kiosk-${Date.now()}`, 2.0);
    await sqliteOperationsStorage.createKiosk!(activeKiosk);
    const rawDbActive = new DatabaseSync(tempDbPath);
    rawDbActive
      .prepare(
        `INSERT INTO daily_closings (
          id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
          commission_percentage, commission_due, status, closed_at,
          umbrella_number, payment_status, settlement_mode
        ) VALUES (?, ?, '2026-10-05', 500.00, 50.00, 2.00, 10.00, 'aberto', ?, 1, 'pago', 'fatura_manual')`
      )
      .run('cls-e23-active-q1', activeKiosk.id, Date.parse('2026-10-05T14:00:00.000-03:00'));
    rawDbActive.close();

    const activeCycle = await generateBiweeklyCycleForKiosk(sqliteOperationsStorage, {
      kioskId: activeKiosk.id,
      cycleKey: '2026-10-Q1',
      asOfDate: '2026-10-18',
      asOfMs: Date.parse('2026-10-18T10:00:00.000-03:00'),
    });

    const actPartial = await client.recordKioskBillingPayment(activeKiosk.id, {
      cycleId: activeCycle.cycle.id,
      idempotencyKey: 'e23-active-partial-1',
      amount: 4,
      paymentMethod: 'pix',
    });
    assert.equal(actPartial.success, true);
    assert.equal(actPartial.data?.reactivated, false);

    const actFull = await client.recordKioskBillingPayment(activeKiosk.id, {
      cycleId: activeCycle.cycle.id,
      idempotencyKey: 'e23-active-full-2',
      amount: 6,
      paymentMethod: 'boleto',
    });
    assert.equal(actFull.success, true);
    assert.equal(actFull.data?.reactivated, false);
    assert.equal(actFull.data?.cycle.status, 'pago');

    const activeAuditLogs = await client.getAuditLogs({
      targetType: 'kiosk',
      targetId: activeKiosk.id,
      limit: 50,
    });
    assert.equal(activeAuditLogs.success, true);
    const activePayAudits = (activeAuditLogs.data?.logs || []).filter(
      (l) => l.action === 'billing_payment_recorded'
    );
    assert.equal(activePayAudits.length, 2, 'Quiosque ativo deve auditar pagamento parcial e integral');
    assert.equal(
      (activeAuditLogs.data?.logs || []).filter(
        (l) => l.action === 'reactivate_kiosk_delinquency_regularized'
      ).length,
      0
    );
    assert.ok(activePayAudits.every((l) => l.adminEmail === 's***@praiapay.test'));

    const hashesAfter = officialFiles.map((file) => sha256File(file));
    assert.deepEqual(hashesAfter, hashesBefore, 'Bancos oficiais .data/*.sqlite* foram modificados!');

    console.log('✅ Todos os testes Etapa E2.3 (Registro Manual de Pagamentos) passaram com sucesso!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes Etapa E2.3:', err);
  process.exit(1);
});
