/**
 * PRAIAPAY — Suíte de Testes Isolados: Etapa C (Suspensão Operacional Seletiva por Inadimplência)
 *
 * Cobre integralmente em bancos temporários isolados (SQLite + HTTP Express e PostgreSQL/PGlite):
 * 1. Elegibilidade e regra estrita de 15 dias corridos após o vencimento (`due_date`).
 *    - 0d e 14d após vencimento -> NÃO suspende (permanece ativo).
 *    - >= 15d após vencimento com saldo > 0 -> suspende automaticamente e é idempotente.
 * 2. Bloqueio operacional total para operações comerciais:
 *    - Listagem pública (`/api/kiosks`), validação de QR (`/api/qr/validate`), disponibilidade (`/umbrellas/availability`),
 *      check-in (`/api/comandas/checkin`), criação de pedidos (`/api/orders` por cliente ou operador),
 *      atualização de pedidos (`/api/orders/:id/status`), solicitação/aceite/finalização/liberação de conta,
 *      alteração de cardápio, fechamento de caixa diário, resgate de pareamento e login PIN de atendente.
 * 3. Preservação do login de `proprietario` e `gerente` durante suspensão por inadimplência
 *    (com bloqueio preservado em suspensão manual administrativa).
 * 4. Modo de Acesso Financeiro durante suspensão por inadimplência:
 *    - Demonstrativos e cobranças, detalhes de ciclo, consulta de pagamentos, histórico de vendas/comandas,
 *      fechamentos diários, auditoria e exportação JSON/CSV (com proteção contra CSV formula injection).
 *    - Controle de acesso estrito (cross-kiosk, atendente, supervisor e auditor_financeiro sem escrita).
 * 5. Preservação absoluta do histórico de vendas, comandas, pedidos e fechamentos.
 * 6. Quitação parcial vs integral (inclusive múltiplos ciclos inadimplentes) com reativação automática
 *    sem intervenção manual, respeitando retenção se houver suspensão administrativa manual simultânea.
 * 7. Trilha de auditoria imutável (`admin_audit_log` e `attendant_audit_log`) sem duplicidade.
 * 8. Concorrência (`Promise.all`) em SQLite e PostgreSQL/PGlite:
 *    - Idempotency key concorrente sem duplicidade;
 *    - Pagamentos parciais concorrentes totalizando quitação sem perda de atualização;
 *    - Corrida entre avaliação de suspensão e quitação simultânea.
 * 9. Integridade byte a byte dos bancos oficiais `.data/*.sqlite*`.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  calculateDaysPastDue,
  isCycleEligibleForDelinquencySuspension,
} from '../src/server/utils/financialMath.js';
import { generateBiweeklyCycleForKiosk } from '../src/server/billingCycleEngineService.js';
import {
  buildKioskFinancialExport,
  evaluateAndReactivateKioskIfRegularized,
  evaluateAndSuspendDelinquentKiosks,
  findKiosksEligibleForSuspension,
  getKioskFinancialOverview,
  recordBillingPaymentAndRegularize,
} from '../src/server/billingDelinquencyService.js';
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

function makeTestKiosk(id: string, commissionPercentage = 2.0): KioskProfile {
  return {
    id,
    code: `ETC-${id.slice(-4).toUpperCase()}`,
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
    targetGrowthPercent: 15,
    monetizationModel: 'percentage',
    fixedMonthlyFee: 0,
    commissionPercentage,
    managerName: 'Gerente Teste',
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

function testPureThresholdRules() {
  console.log('1. Validando regras puras de contagem de dias em atraso e limite exato de 15 dias...');

  assert.equal(calculateDaysPastDue('2026-11-21', '2026-11-21'), 0);
  assert.equal(calculateDaysPastDue('2026-11-21', '2026-12-05'), 14);
  assert.equal(calculateDaysPastDue('2026-11-21', '2026-12-06'), 15);
  assert.equal(calculateDaysPastDue('2026-11-21', '2026-12-10'), 19);

  // 14 dias exatos -> NÃO elegível
  assert.equal(
    isCycleEligibleForDelinquencySuspension({
      dueDate: '2026-11-21',
      asOfDate: '2026-12-05',
      remainingAmount: 12.0,
      status: 'vencido',
      suspensionDays: 15,
    }),
    false
  );

  // 15 dias exatos com saldo > 0 -> elegível
  assert.equal(
    isCycleEligibleForDelinquencySuspension({
      dueDate: '2026-11-21',
      asOfDate: '2026-12-06',
      remainingAmount: 12.0,
      status: 'vencido',
      suspensionDays: 15,
    }),
    true
  );

  // 20 dias com saldo zerado ou pago -> NÃO elegível
  assert.equal(
    isCycleEligibleForDelinquencySuspension({
      dueDate: '2026-11-21',
      asOfDate: '2026-12-11',
      remainingAmount: 0,
      status: 'pago',
      suspensionDays: 15,
    }),
    false
  );
}

async function testSqliteAndHttpEndToEnd() {
  console.log('2. Testando Etapa C completa (SQLite isolado + Express HTTP + Concorrência)...');

  const express = (await import('express')).default;
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { qrCodeSecurityService } = await import('../src/server/qrCodeSecurityService.js');

  await sqliteOperationsStorage.assertSchemaReady();
  const tempDbPath = process.env.OPERATIONS_DB_PATH!;

  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseApi = `http://127.0.0.1:${port}/api`;

  async function reqJson(
    endpoint: string,
    opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
  ) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    };
    if (opts.token) {
      headers['Authorization'] = `Bearer ${opts.token}`;
    }
    const response = await fetch(`${baseApi}${endpoint}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await response.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, json, text, headers: response.headers };
  }

  const makePhoneProof = (umbrellaNumber: number, phone: string) => {
    const clean = phone.replace(/\D/g, '');
    const hash = crypto.createHash('sha256').update(clean).digest('hex');
    return serverVerificationService.generateServerToken(
      'cliente',
      String(umbrellaNumber),
      'phone',
      hash,
      '(21) 9****-1111',
      Date.now()
    );
  };

  try {
    // -------------------------------------------------------------------------
    // Setup de admins, quiosques, operadores, cardápio, dispositivos e histórico
    // -------------------------------------------------------------------------
    const superAdmin = await sqliteOperationsStorage.createAdminUser!({
      email: `super_etapac_${Date.now()}@praiapay.test`,
      name: 'Superadmin Etapa C',
      role: 'superadmin',
      password: 'SuperPassword123!',
    });
    const superAdminToken = sessionService.createAdminToken({
      adminId: superAdmin.id,
      email: superAdmin.email,
      name: superAdmin.name,
      role: 'superadmin',
      tokenVersion: superAdmin.tokenVersion,
    });

    const auditor = await sqliteOperationsStorage.createAdminUser!({
      email: `auditor_etapac_${Date.now()}@praiapay.test`,
      name: 'Auditor Financeiro Etapa C',
      role: 'auditor_financeiro',
      password: 'AuditorPassword123!',
    });
    const auditorToken = sessionService.createAdminToken({
      adminId: auditor.id,
      email: auditor.email,
      name: auditor.name,
      role: 'auditor_financeiro',
      tokenVersion: auditor.tokenVersion,
    });

    const kioskA = makeTestKiosk(`sql-c-a-${Date.now()}`, 2.0);
    const kioskB = makeTestKiosk(`sql-c-b-${Date.now()}`, 2.0);
    const kioskManual = makeTestKiosk(`sql-c-man-${Date.now()}`, 2.0);

    await sqliteOperationsStorage.createKiosk!(kioskA);
    await sqliteOperationsStorage.createKiosk!(kioskB);
    await sqliteOperationsStorage.createKiosk!(kioskManual);

    const ownerPasswordA = 'OwnerPassA!2026';
    const ownerUsernameA = `owner_a_${Date.now()}`;
    await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskA.id,
      username: ownerUsernameA,
      password: ownerPasswordA,
      role: 'proprietario',
      name: 'Proprietário Quiosque A',
    });

    const ownerPasswordB = 'OwnerPassB!2026';
    const ownerUsernameB = `owner_b_${Date.now()}`;
    await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskB.id,
      username: ownerUsernameB,
      password: ownerPasswordB,
      role: 'proprietario',
      name: 'Proprietário Quiosque B',
    });

    const ownerPasswordManual = 'OwnerPassM!2026';
    const ownerUsernameManual = `owner_man_${Date.now()}`;
    await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskManual.id,
      username: ownerUsernameManual,
      password: ownerPasswordManual,
      role: 'proprietario',
      name: 'Proprietário Manual',
    });

    const managerAtt = await sqliteOperationsStorage.createAttendant(kioskA.id, {
      name: 'Gerente Quiosque A',
      role: 'gerente',
      pin: '2468',
      performedByOperatorId: 'setup',
    });
    const supervisorAtt = await sqliteOperationsStorage.createAttendant(kioskA.id, {
      name: 'Supervisor Quiosque A',
      role: 'supervisor',
      pin: '3579',
      performedByOperatorId: 'setup',
    });
    const waiterAtt = await sqliteOperationsStorage.createAttendant(kioskA.id, {
      name: 'Atendente Quiosque A',
      role: 'atendente',
      pin: '1357',
      performedByOperatorId: 'setup',
    });

    const managerDeviceId = 'dev-manager-a-1';
    const waiterDeviceId = 'dev-waiter-a-1';
    await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
      kioskId: kioskA.id,
      deviceId: managerDeviceId,
      deviceLabel: 'Tablet Gerente A',
      attendantId: managerAtt.id,
      attendantName: managerAtt.name,
      isManagerDevice: true,
      createdByOperatorId: 'setup',
    });
    await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
      kioskId: kioskA.id,
      deviceId: waiterDeviceId,
      deviceLabel: 'Celular Garçom A',
      attendantId: waiterAtt.id,
      attendantName: waiterAtt.name,
      isManagerDevice: false,
      createdByOperatorId: 'setup',
    });

    // Menu item para pedidos
    const menuItem = await sqliteOperationsStorage.addMenuItem(kioskA.id, {
      name: 'Cerveja Gelada 600ml',
      category: 'Bebidas',
      price: 18.0,
      inStock: true,
      stockQuantity: 50,
      prepTimeMinutes: 3,
    });

    // Histórico prévio (vendas pagas em Q1 e Q2 + recibo fechado com payload de CSV injection + cash closing)
    const rawDb = new DatabaseSync(tempDbPath);
    rawDb
      .prepare(
        `INSERT INTO daily_closings (
          id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
          commission_percentage, commission_due, status, closed_at,
          umbrella_number, payment_status, settlement_mode
        ) VALUES
          (?, ?, '2026-11-05', 500.00, 50.00, 2.00, 10.00, 'aberto', ?, 1, 'pago', 'fatura_manual'),
          (?, ?, '2026-11-18', 1000.00, 100.00, 2.00, 20.00, 'aberto', ?, 2, 'pago', 'fatura_manual'),
          (?, ?, '2026-11-06', 300.00, 30.00, 2.00, 6.00, 'aberto', ?, 1, 'pago', 'fatura_manual')`
      )
      .run(
        'cls-a-q1',
        kioskA.id,
        Date.parse('2026-11-05T14:00:00.000-03:00'),
        'cls-a-q2',
        kioskA.id,
        Date.parse('2026-11-18T14:00:00.000-03:00'),
        'cls-man-q1',
        kioskManual.id,
        Date.parse('2026-11-06T14:00:00.000-03:00')
      );
    rawDb.close();

    // Salva recibo histórico fechado com payload perigoso para validar proteção anti-CSV injection na exportação
    await sqliteOperationsStorage.saveClosedReceipt!({
      id: 'rcpt-hist-a-1',
      kioskId: kioskA.id,
      umbrellaNumber: 1,
      customerName: '=HYPERLINK("http://evil.test","Cliente")',
      customerPhone: '(21) 99999-8888',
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

    // Gera demonstrativos:
    // kioskA Q1: period 2026-11-01..15, dueDate = 2026-11-21 (10.00)
    // kioskA Q2: period 2026-11-16..30, dueDate = 2026-12-06 (20.00)
    // kioskManual Q1: dueDate = 2026-11-21 (6.00)
    const genQ1 = await generateBiweeklyCycleForKiosk(sqliteOperationsStorage, {
      kioskId: kioskA.id,
      cycleKey: '2026-11-Q1',
      asOfDate: '2026-11-22',
      asOfMs: Date.parse('2026-11-22T10:00:00.000-03:00'),
    });
    const genQ2 = await generateBiweeklyCycleForKiosk(sqliteOperationsStorage, {
      kioskId: kioskA.id,
      cycleKey: '2026-11-Q2',
      asOfDate: '2026-12-01',
      asOfMs: Date.parse('2026-12-01T10:00:00.000-03:00'),
    });
    const genManQ1 = await generateBiweeklyCycleForKiosk(sqliteOperationsStorage, {
      kioskId: kioskManual.id,
      cycleKey: '2026-11-Q1',
      asOfDate: '2026-11-22',
      asOfMs: Date.parse('2026-11-22T10:00:00.000-03:00'),
    });

    // Cria fechamento de caixa diário legítimo enquanto quiosque A está ativo (e garante histórico preservado)
    const ownerLoginActive = await reqJson('/auth/operator/session', {
      method: 'POST',
      body: { username: ownerUsernameA, password: ownerPasswordA },
    });
    assert.equal(ownerLoginActive.status, 200);
    const ownerTokenA = ownerLoginActive.json.operatorToken as string;

    const ownerLoginB = await reqJson('/auth/operator/session', {
      method: 'POST',
      body: { username: ownerUsernameB, password: ownerPasswordB },
    });
    assert.equal(ownerLoginB.status, 200);
    const ownerTokenB = ownerLoginB.json.operatorToken as string;

    const waiterLoginActive = await reqJson(`/kiosks/${kioskA.id}/attendants/pin-login`, {
      method: 'POST',
      body: { attendantId: waiterAtt.id, pin: '1357', deviceId: waiterDeviceId },
    });
    assert.equal(waiterLoginActive.status, 200);
    const waiterTokenA = waiterLoginActive.json.operatorToken as string;

    const supLoginActive = await reqJson(`/kiosks/${kioskA.id}/attendants/pin-login`, {
      method: 'POST',
      body: { attendantId: supervisorAtt.id, pin: '3579', deviceId: managerDeviceId },
    });
    assert.equal(supLoginActive.status, 200);
    const supTokenA = supLoginActive.json.operatorToken as string;

    const cashCloseRes = await reqJson(`/kiosks/${kioskA.id}/daily-closings`, {
      method: 'POST',
      token: ownerTokenA,
      body: { date: '2026-11-05', notes: 'Caixa histórico pré-suspensão' },
    });
    assert.equal(cashCloseRes.status, 200);

    // Atendente tem acesso negado ao modo financeiro mesmo com quiosque ATIVO
    const waiterCyclesRes = await reqJson(`/kiosks/${kioskA.id}/billing/cycles`, {
      token: waiterTokenA,
    });
    assert.equal(waiterCyclesRes.status, 403);

    // Abre uma comanda ativa no Guarda-Sol #2 ANTES da suspensão para testar bloqueios de novos pedidos/fechamento durante suspensão
    const umb2 = (await sqliteOperationsStorage.getUmbrella(kioskA.id, 2))!;
    const qrToken2 = qrCodeSecurityService.signUmbrellaToken({
      kioskId: kioskA.id,
      umbrellaId: umb2.umbrellaId!,
      umbrellaNumber: 2,
      qrVersion: umb2.qrVersion || 1,
    });
    const umb3 = (await sqliteOperationsStorage.getUmbrella(kioskA.id, 3))!;
    const qrToken3 = qrCodeSecurityService.signUmbrellaToken({
      kioskId: kioskA.id,
      umbrellaId: umb3.umbrellaId!,
      umbrellaNumber: 3,
      qrVersion: umb3.qrVersion || 1,
    });

    const checkinBefore = await reqJson('/comandas/checkin', {
      method: 'POST',
      body: {
        kioskId: kioskA.id,
        umbrellaNumber: 2,
        qrToken: qrToken2,
        customerName: 'Maria Cliente',
        customerPhone: '21999991111',
        securityCode: '4321',
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 300,
        customerPhoneProof: makePhoneProof(2, '21999991111'),
      },
    });
    assert.equal(checkinBefore.status, 200);
    const existingComandaToken2 = checkinBefore.json.comandaToken as string;

    const orderBefore = await reqJson('/orders', {
      method: 'POST',
      token: existingComandaToken2,
      body: {
        kioskId: kioskA.id,
        umbrellaNumber: 2,
        menuItemId: menuItem.id,
        quantity: 1,
        orderedVia: 'Teclado',
      },
    });
    assert.equal(orderBefore.status, 201);
    const preOrderId = orderBefore.json.order.id as string;

    // -------------------------------------------------------------------------
    // 2.1 Limite de 14 dias vs 15 dias (2026-11-21 + 14d = 2026-12-05 -> NÃO suspende!)
    // -------------------------------------------------------------------------
    const evalDay14 = await reqJson('/admin/billing/evaluate-delinquency', {
      method: 'POST',
      token: superAdminToken,
      body: {
        kioskId: kioskA.id,
        asOfDate: '2026-12-05',
      },
    });
    assert.equal(evalDay14.status, 200);
    assert.equal(evalDay14.json.eligibleKiosksCount, 0);
    assert.equal(evalDay14.json.suspendedCount, 0);

    const kioskADay14 = await sqliteOperationsStorage.getKiosk(kioskA.id);
    assert.equal(kioskADay14?.status, 'ativo');
    assert.equal(kioskADay14?.billingStatus, 'em_atraso');

    // Auditor financeiro pode LER inadimplentes, mas NÃO pode avaliar suspensão nem registrar pagamento
    const auditorListRes = await reqJson('/admin/billing/delinquent-kiosks?asOfDate=2026-12-06', {
      token: auditorToken,
    });
    assert.equal(auditorListRes.status, 200);
    assert.ok(auditorListRes.json.delinquentKiosks.some((k: any) => k.kioskId === kioskA.id));

    const auditorEvalDenied = await reqJson('/admin/billing/evaluate-delinquency', {
      method: 'POST',
      token: auditorToken,
      body: { kioskId: kioskA.id, asOfDate: '2026-12-06' },
    });
    assert.equal(auditorEvalDenied.status, 403);

    const auditorPayDenied = await reqJson(`/admin/kiosks/${kioskA.id}/billing/payments`, {
      method: 'POST',
      token: auditorToken,
      body: { cycleId: genQ1.cycle.id, idempotencyKey: 'nope', amount: 10 },
    });
    assert.equal(auditorPayDenied.status, 403);

    // -------------------------------------------------------------------------
    // 2.2 Dia 15 exato após vencimento (2026-12-06) -> suspende kioskA (Q1 vencido há 15d; Q2 vence 2026-12-06)
    // -------------------------------------------------------------------------
    const evalDay15 = await reqJson('/admin/billing/evaluate-delinquency', {
      method: 'POST',
      token: superAdminToken,
      body: {
        kioskId: kioskA.id,
        asOfDate: '2026-12-06',
        justification: 'Atraso superior a 15 dias corridos na Etapa C',
      },
    });
    assert.equal(evalDay15.status, 200);
    assert.equal(evalDay15.json.eligibleKiosksCount, 1);
    assert.equal(evalDay15.json.suspendedCount, 1);
    assert.equal(evalDay15.json.alreadySuspendedCount, 0);

    const kioskASuspended = await sqliteOperationsStorage.getKiosk(kioskA.id);
    assert.equal(kioskASuspended?.status, 'suspenso');
    assert.equal(kioskASuspended?.billingStatus, 'suspenso_inadimplencia');
    assert.equal(kioskASuspended?.suspendedByAdminId, undefined);

    // Reexecução idempotente NÃO gera novo evento de suspensão nem duplica auditoria
    const evalDay15Again = await reqJson('/admin/billing/evaluate-delinquency', {
      method: 'POST',
      token: superAdminToken,
      body: { kioskId: kioskA.id, asOfDate: '2026-12-06' },
    });
    assert.equal(evalDay15Again.status, 200);
    assert.equal(evalDay15Again.json.suspendedCount, 0);
    assert.equal(evalDay15Again.json.alreadySuspendedCount, 1);

    const adminLogsAfterSusp = await sqliteOperationsStorage.getAdminAuditLogs!({
      targetId: kioskA.id,
      limit: 50,
    });
    const suspAdminLogs = adminLogsAfterSusp.filter((l) => l.action === 'suspend_kiosk_delinquency');
    assert.equal(suspAdminLogs.length, 1);

    const opLogsAfterSusp = await sqliteOperationsStorage.getAuditLogs(kioskA.id, 50);
    const suspOpLogs = opLogsAfterSusp.filter((l) => l.action === 'kiosk_suspended_delinquency');
    assert.equal(suspOpLogs.length, 1);

    // -------------------------------------------------------------------------
    // 2.3 Bloqueio total das operações comerciais durante suspensão
    // -------------------------------------------------------------------------
    const publicList = await reqJson('/kiosks');
    assert.equal(publicList.status, 200);
    assert.equal(
      publicList.json.kiosks.some((k: any) => k.id === kioskA.id),
      false,
      'Quiosque suspenso por inadimplência não deve aparecer na listagem pública'
    );
    assert.equal(
      publicList.json.kiosks.some((k: any) => k.id === kioskB.id),
      true
    );

    const qrValSuspended = await reqJson('/qr/validate', {
      method: 'POST',
      body: { token: qrToken3 },
    });
    assert.equal(qrValSuspended.status, 403);
    assert.equal(qrValSuspended.json.reasonCode, 'KIOSK_INACTIVE');

    const availSuspended = await reqJson(`/kiosks/${kioskA.id}/umbrellas/availability`);
    assert.equal(availSuspended.status, 403);
    assert.equal(availSuspended.json.reasonCode, 'KIOSK_INACTIVE');

    const checkinSuspended = await reqJson('/comandas/checkin', {
      method: 'POST',
      body: {
        kioskId: kioskA.id,
        umbrellaNumber: 3,
        qrToken: qrToken3,
        customerName: 'Cliente Bloqueado',
        customerPhone: '21999991111',
        securityCode: '1111',
        peopleCount: 1,
        limitMode: 'total',
        spendingLimit: 100,
        customerPhoneProof: makePhoneProof(3, '21999991111'),
      },
    });
    assert.equal(checkinSuspended.status, 403);
    assert.equal(checkinSuspended.json.reasonCode, 'KIOSK_INACTIVE');

    const orderClientSuspended = await reqJson('/orders', {
      method: 'POST',
      token: existingComandaToken2,
      body: {
        kioskId: kioskA.id,
        umbrellaNumber: 2,
        menuItemId: menuItem.id,
        quantity: 1,
        orderedVia: 'Teclado',
      },
    });
    assert.equal(orderClientSuspended.status, 403);
    assert.equal(orderClientSuspended.json.reasonCode, 'KIOSK_INACTIVE');

    const reqClosingSuspended = await reqJson('/comandas/request-closing', {
      method: 'POST',
      token: existingComandaToken2,
      body: {
        kioskId: kioskA.id,
        umbrellaNumber: 2,
        peopleCount: 2,
        tipIncluded: false,
        paymentMethod: 'card_100',
      },
    });
    assert.equal(reqClosingSuspended.status, 403);

    // -------------------------------------------------------------------------
    // 2.4 Preservação de Login do Proprietário & Gerente + Bloqueio de Atendente/Supervisor
    // -------------------------------------------------------------------------
    const waiterPinSuspended = await reqJson(`/kiosks/${kioskA.id}/attendants/pin-login`, {
      method: 'POST',
      body: { attendantId: waiterAtt.id, pin: '1357', deviceId: waiterDeviceId },
    });
    assert.equal(waiterPinSuspended.status, 403);

    const supOrderBlocked = await reqJson(`/kiosks/${kioskA.id}/billing/cycles`, {
      token: supTokenA,
    });
    assert.equal(supOrderBlocked.status, 403);

    const ownerLoginSuspended = await reqJson('/auth/operator/session', {
      method: 'POST',
      body: { username: ownerUsernameA, password: ownerPasswordA },
    });
    assert.equal(ownerLoginSuspended.status, 200);
    assert.equal(ownerLoginSuspended.json.financialReadOnlyMode, true);
    assert.equal(ownerLoginSuspended.json.kioskStatus, 'suspenso');
    assert.equal(ownerLoginSuspended.json.billingStatus, 'suspenso_inadimplencia');
    const ownerSuspTokenA = ownerLoginSuspended.json.operatorToken as string;

    const managerLoginSuspended = await reqJson(`/kiosks/${kioskA.id}/attendants/pin-login`, {
      method: 'POST',
      body: { attendantId: managerAtt.id, pin: '2468', deviceId: managerDeviceId },
    });
    assert.equal(managerLoginSuspended.status, 200);
    assert.equal(managerLoginSuspended.json.financialReadOnlyMode, true);
    const managerSuspTokenA = managerLoginSuspended.json.operatorToken as string;

    // Mesmo com token válido do proprietário ou gerente, operações comerciais permanecem bloqueadas (403)
    const orderOpBlocked = await reqJson('/orders', {
      method: 'POST',
      token: ownerSuspTokenA,
      body: {
        kioskId: kioskA.id,
        umbrellaNumber: 2,
        menuItemId: menuItem.id,
        quantity: 1,
        orderedVia: 'Teclado',
      },
    });
    assert.equal(orderOpBlocked.status, 403);

    const statusUpdateBlocked = await reqJson(`/orders/${preOrderId}/status`, {
      method: 'PATCH',
      token: managerSuspTokenA,
      body: { kioskId: kioskA.id, newStatus: 'preparando' },
    });
    assert.equal(statusUpdateBlocked.status, 403);

    const menuAddBlocked = await reqJson(`/kiosks/${kioskA.id}/menu`, {
      method: 'POST',
      token: ownerSuspTokenA,
      body: { name: 'Item Novo', category: 'Bebidas', price: 10 },
    });
    assert.equal(menuAddBlocked.status, 403);

    const cashClosingCreateBlocked = await reqJson(`/kiosks/${kioskA.id}/daily-closings`, {
      method: 'POST',
      token: ownerSuspTokenA,
      body: { date: '2026-12-06' },
    });
    assert.equal(cashClosingCreateBlocked.status, 403);

    const pairingBlocked = await reqJson(`/kiosks/${kioskA.id}/devices/redeem-pairing`, {
      method: 'POST',
      body: { ticketCode: '000000', deviceId: 'dev-rogue' },
    });
    assert.equal(pairingBlocked.status, 403);

    // -------------------------------------------------------------------------
    // 2.5 Modo de Acesso Financeiro durante Suspensão + Isolamento Cross-Kiosk
    // -------------------------------------------------------------------------
    for (const token of [ownerSuspTokenA, managerSuspTokenA]) {
      const kioskInfo = await reqJson(`/kiosks/${kioskA.id}`, { token });
      assert.equal(kioskInfo.status, 200);
      assert.equal(kioskInfo.json.financialReadOnlyMode, true);

      const cyclesRes = await reqJson(`/kiosks/${kioskA.id}/billing/cycles`, { token });
      assert.equal(cyclesRes.status, 200);
      assert.equal(cyclesRes.json.financialReadOnlyMode, true);
      assert.equal(cyclesRes.json.cycles.length, 2);

      const cycleDetailRes = await reqJson(`/kiosks/${kioskA.id}/billing/cycles/${genQ1.cycle.id}`, {
        token,
      });
      assert.equal(cycleDetailRes.status, 200);
      assert.equal(cycleDetailRes.json.cycle.status, 'inadimplente_suspenso');
      assert.equal(cycleDetailRes.json.closings.length, 1);

      const salesHistRes = await reqJson(`/kiosks/${kioskA.id}/billing/sales-history`, { token });
      assert.equal(salesHistRes.status, 200);
      assert.equal(salesHistRes.json.sales.length, 2);
      assert.equal(salesHistRes.json.closedReceipts.length, 1);
      assert.equal(salesHistRes.json.dailyCashClosings.length, 1);

      const dailyClosingsGet = await reqJson(`/kiosks/${kioskA.id}/daily-closings`, { token });
      assert.equal(dailyClosingsGet.status, 200);
      assert.equal(dailyClosingsGet.json.closings.length, 1);

      const auditLogGet = await reqJson(`/kiosks/${kioskA.id}/attendants/audit-log`, { token });
      assert.equal(auditLogGet.status, 200);
      assert.ok(auditLogGet.json.logs.some((l: any) => l.action === 'kiosk_suspended_delinquency'));

      const ordersGet = await reqJson(`/orders?kioskId=${encodeURIComponent(kioskA.id)}`, { token });
      assert.equal(ordersGet.status, 200);
      assert.equal(ordersGet.json.orders.length, 1);

      const exportJson = await reqJson(`/kiosks/${kioskA.id}/billing/export?format=json`, { token });
      assert.equal(exportJson.status, 200);
      assert.equal(exportJson.json.financialReadOnlyMode, true);
      assert.equal(exportJson.json.cycles.length, 2);

      const exportCsv = await reqJson(`/kiosks/${kioskA.id}/billing/export?format=csv`, { token });
      assert.equal(exportCsv.status, 200);
      assert.ok(exportCsv.text.includes('DEMONSTRATIVO_CICLO'));
      assert.ok(exportCsv.text.includes('VENDA_FECHADA'));
      assert.ok(exportCsv.text.includes('COMANDA_ENCERRADA'));
      // Verifica proteção anti-CSV formula injection (deve escapar '=' com aspa simples inicial)
      assert.ok(exportCsv.text.includes("'=HYPERLINK("));
    }

    // Operador do Quiosque B NÃO pode ler dados financeiros do Quiosque A
    const crossKioskExport = await reqJson(`/kiosks/${kioskA.id}/billing/export?format=json`, {
      token: ownerTokenB,
    });
    assert.equal(crossKioskExport.status, 403);

    // -------------------------------------------------------------------------
    // 2.6 Pagamento Parcial vs Múltiplos Ciclos Vencidos vs Reativação Automática
    // -------------------------------------------------------------------------
    // Avança para 2026-12-22: tanto Q1 (venc 2026-11-21) quanto Q2 (venc 2026-12-06 -> +16d) agora têm >= 15d de atraso!
    const evalSecondCycle = await reqJson('/admin/billing/evaluate-delinquency', {
      method: 'POST',
      token: superAdminToken,
      body: { kioskId: kioskA.id, asOfDate: '2026-12-22' },
    });
    assert.equal(evalSecondCycle.status, 200);

    // Pagamento parcial em Q1 (R$ 4.00 de R$ 10.00): mantém suspensão
    const payPartialQ1 = await reqJson(`/admin/kiosks/${kioskA.id}/billing/payments`, {
      method: 'POST',
      token: superAdminToken,
      body: {
        cycleId: genQ1.cycle.id,
        idempotencyKey: 'pay-a-q1-part-1',
        amount: 4.0,
        paymentMethod: 'pix',
        paymentReference: 'PIX-Q1-1',
        asOfDate: '2026-12-22',
      },
    });
    assert.equal(payPartialQ1.status, 201);
    assert.equal(payPartialQ1.json.reactivated, false);
    assert.equal(payPartialQ1.json.kioskStatus, 'suspenso');
    assert.equal(payPartialQ1.json.cycle.paidAmount, 4.0);
    assert.equal(payPartialQ1.json.cycle.remainingAmount, 6.0);

    // Tentativa de overpayment deve retornar 409
    const overpayAttempt = await reqJson(`/admin/kiosks/${kioskA.id}/billing/payments`, {
      method: 'POST',
      token: superAdminToken,
      body: {
        cycleId: genQ1.cycle.id,
        idempotencyKey: 'pay-a-q1-over',
        amount: 7.0,
        paymentMethod: 'pix',
        asOfDate: '2026-12-22',
      },
    });
    assert.equal(overpayAttempt.status, 409);

    // Quitação do restante de Q1 (R$ 6.00) - ainda resta Q2 inadimplente há >= 15d -> NÃO reativa ainda!
    const payRestQ1 = await reqJson(`/admin/kiosks/${kioskA.id}/billing/payments`, {
      method: 'POST',
      token: superAdminToken,
      body: {
        cycleId: genQ1.cycle.id,
        idempotencyKey: 'pay-a-q1-rest-2',
        amount: 6.0,
        paymentMethod: 'pix',
        asOfDate: '2026-12-22',
      },
    });
    assert.equal(payRestQ1.status, 201);
    assert.equal(payRestQ1.json.cycle.status, 'pago');
    assert.equal(payRestQ1.json.reactivated, false);
    assert.equal(payRestQ1.json.kioskStatus, 'suspenso');
    assert.equal(payRestQ1.json.remainingDelinquentCyclesCount, 1);

    // Concorrência no pagamento final de Q2 (R$ 20.00):
    // 3 requisições simultâneas com mesma idempotencyKey + 2 pagamentos parciais divididos de R$ 10.00 não devem corromper nem duplicar
    const [idem1, idem2, idem3] = await Promise.all([
      reqJson(`/admin/kiosks/${kioskA.id}/billing/payments`, {
        method: 'POST',
        token: superAdminToken,
        body: {
          cycleId: genQ2.cycle.id,
          idempotencyKey: 'pay-a-q2-idem-race',
          amount: 5.0,
          paymentMethod: 'boleto',
          asOfDate: '2026-12-22',
        },
      }),
      reqJson(`/admin/kiosks/${kioskA.id}/billing/payments`, {
        method: 'POST',
        token: superAdminToken,
        body: {
          cycleId: genQ2.cycle.id,
          idempotencyKey: 'pay-a-q2-idem-race',
          amount: 5.0,
          paymentMethod: 'boleto',
          asOfDate: '2026-12-22',
        },
      }),
      reqJson(`/admin/kiosks/${kioskA.id}/billing/payments`, {
        method: 'POST',
        token: superAdminToken,
        body: {
          cycleId: genQ2.cycle.id,
          idempotencyKey: 'pay-a-q2-idem-race',
          amount: 5.0,
          paymentMethod: 'boleto',
          asOfDate: '2026-12-22',
        },
      }),
    ]);
    assert.equal([idem1, idem2, idem3].filter((r) => r.status === 201).length, 1);
    assert.equal([idem1, idem2, idem3].filter((r) => r.json?.isDuplicate === true).length, 2);

    // Agora restam R$ 15.00 em Q2: quita concorrentemente com 10.00 + 5.00
    const [splitA, splitB] = await Promise.all([
      reqJson(`/admin/kiosks/${kioskA.id}/billing/payments`, {
        method: 'POST',
        token: superAdminToken,
        body: {
          cycleId: genQ2.cycle.id,
          idempotencyKey: 'pay-a-q2-split-1',
          amount: 10.0,
          paymentMethod: 'pix',
          asOfDate: '2026-12-22',
        },
      }),
      reqJson(`/admin/kiosks/${kioskA.id}/billing/payments`, {
        method: 'POST',
        token: superAdminToken,
        body: {
          cycleId: genQ2.cycle.id,
          idempotencyKey: 'pay-a-q2-split-2',
          amount: 5.0,
          paymentMethod: 'pix',
          asOfDate: '2026-12-22',
        },
      }),
    ]);
    assert.equal(splitA.status, 201);
    assert.equal(splitB.status, 201);
    assert.equal([splitA, splitB].filter((r) => r.json.reactivated === true).length, 1);

    // Confirma reativação automática completa no banco e liberação operacional imediata
    const kioskAReactivated = await sqliteOperationsStorage.getKiosk(kioskA.id);
    assert.equal(kioskAReactivated?.status, 'ativo');
    assert.equal(kioskAReactivated?.billingStatus, 'regular');
    assert.equal(kioskAReactivated?.suspensionReason, undefined);

    const qrValRestored = await reqJson('/qr/validate', {
      method: 'POST',
      body: { token: qrToken3 },
    });
    assert.equal(qrValRestored.status, 200);
    assert.equal(qrValRestored.json.valid, true);

    const checkinRestored = await reqJson('/comandas/checkin', {
      method: 'POST',
      body: {
        kioskId: kioskA.id,
        umbrellaNumber: 3,
        qrToken: qrToken3,
        customerName: 'Cliente Reativado',
        customerPhone: '21999991111',
        securityCode: '5555',
        peopleCount: 1,
        limitMode: 'total',
        spendingLimit: 200,
        customerPhoneProof: makePhoneProof(3, '21999991111'),
      },
    });
    assert.equal(checkinRestored.status, 200);

    const waiterLoginRestored = await reqJson(`/kiosks/${kioskA.id}/attendants/pin-login`, {
      method: 'POST',
      body: { attendantId: waiterAtt.id, pin: '1357', deviceId: waiterDeviceId },
    });
    assert.equal(waiterLoginRestored.status, 200);

    // Trilha de auditoria de reativação + preservação integral de dados históricos
    const adminLogsAfterReact = await sqliteOperationsStorage.getAdminAuditLogs!({
      targetId: kioskA.id,
      limit: 50,
    });
    assert.equal(
      adminLogsAfterReact.filter((l) => l.action === 'reactivate_kiosk_delinquency_regularized').length,
      1
    );

    const overviewFinal = await getKioskFinancialOverview(sqliteOperationsStorage, {
      kioskId: kioskA.id,
    });
    assert.equal(overviewFinal.sales.length, 2);
    assert.equal(overviewFinal.closedReceipts.length, 1);
    assert.equal(overviewFinal.dailyCashClosings.length, 1);
    assert.equal(overviewFinal.summary.totalNetCommissionDue, 30.0);
    assert.equal(overviewFinal.summary.totalPaidAmount, 30.0);
    assert.equal(overviewFinal.summary.totalRemainingBalance, 0);

    // -------------------------------------------------------------------------
    // 2.7 Suspensão Administrativa Manual vs Inadimplência
    // -------------------------------------------------------------------------
    // Suspensão manual por superadmin bloqueia login de proprietário E se houver débito quitado NÃO fura trava manual
    const manualSuspRes = await reqJson(`/admin/kiosks/${kioskManual.id}/suspend`, {
      method: 'POST',
      token: superAdminToken,
      body: { reason: 'Bloqueio manual por divergência contratual' },
    });
    assert.equal(manualSuspRes.status, 200);

    const ownerLoginManualBlocked = await reqJson('/auth/operator/session', {
      method: 'POST',
      body: { username: ownerUsernameManual, password: ownerPasswordManual },
    });
    assert.equal(ownerLoginManualBlocked.status, 401);
    assert.ok(ownerLoginManualBlocked.json.errorMessage?.includes('suspenso'));

    // Quita ciclo de kioskManual (R$ 6.00) em atraso >= 15d -> ciclo fica pago, mas trava manual administrativa permanece ativa!
    const payManualCycle = await reqJson(`/admin/kiosks/${kioskManual.id}/billing/payments`, {
      method: 'POST',
      token: superAdminToken,
      body: {
        cycleId: genManQ1.cycle.id,
        idempotencyKey: 'pay-man-q1-1',
        amount: 6.0,
        paymentMethod: 'pix',
        asOfDate: '2026-12-06',
      },
    });
    assert.equal(payManualCycle.status, 201);
    assert.equal(payManualCycle.json.cycle.status, 'pago');
    assert.equal(payManualCycle.json.reactivated, false);
    assert.equal(payManualCycle.json.kioskStatus, 'suspenso');

    console.log('   ✅ SQLite + HTTP Express + Concorrência: todos os cenários da Etapa C aprovados!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function testPostgresPgliteIsolated() {
  console.log('3. Testando Etapa C completa em PostgreSQL (PGlite) isolado (inclusive concorrência)...');
  const pgHandle = await createIsolatedTempPostgresPool();

  try {
    await runPendingMigrations(pgHandle.pool);
    const storage = new PostgresOperationsStorage(pgHandle.pool);

    const kiosk1 = makeTestKiosk('pg-c-kiosk-1', 2.0);
    const kiosk2 = makeTestKiosk('pg-c-kiosk-2', 3.0);
    await storage.createKiosk(kiosk1);
    await storage.createKiosk(kiosk2);

    const ownerUser1 = `pg_owner_1_${Date.now()}`;
    const ownerPass1 = 'PgOwnerPass!2026';
    await storage.createOperatorAccount({
      kioskId: kiosk1.id,
      username: ownerUser1,
      password: ownerPass1,
      role: 'proprietario',
      name: 'Proprietário PG 1',
    });

    const mgr1 = await storage.createAttendant(kiosk1.id, {
      name: 'Gerente PG 1',
      role: 'gerente',
      pin: '4455',
      performedByOperatorId: 'setup',
    });
    const waiter1 = await storage.createAttendant(kiosk1.id, {
      name: 'Atendente PG 1',
      role: 'atendente',
      pin: '7788',
      performedByOperatorId: 'setup',
    });
    await storage.registerAuthorizedDeviceAtomic({
      kioskId: kiosk1.id,
      deviceId: 'pg-dev-waiter-1',
      deviceLabel: 'Device Waiter PG',
      attendantId: waiter1.id,
      attendantName: waiter1.name,
      isManagerDevice: false,
      createdByOperatorId: 'setup',
    });

    const menuItem = await storage.addMenuItem(kiosk1.id, {
      name: 'Água Mineral 500ml',
      category: 'Bebidas',
      price: 8.0,
      inStock: true,
      stockQuantity: 100,
      prepTimeMinutes: 1,
    });

    // Histórico de vendas pagas (Q1 = 1000 -> comissão 20.00, Q2 = 500 -> comissão 10.00)
    await pgHandle.pool.query(
      `INSERT INTO daily_closings (
        id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
        commission_percentage, commission_due, status, closed_at,
        umbrella_number, payment_status, settlement_mode
      ) VALUES
        ('pg-c-cls-1', $1, '2026-11-04', 1000.00, 100.00, 2.00, 20.00, 'aberto', $3, 1, 'pago', 'fatura_manual'),
        ('pg-c-cls-2', $1, '2026-11-18', 500.00, 50.00, 2.00, 10.00, 'aberto', $4, 2, 'pago', 'fatura_manual'),
        ('pg-c-cls-k2', $2, '2026-11-05', 400.00, 40.00, 3.00, 12.00, 'aberto', $5, 1, 'pago', 'fatura_manual')`,
      [
        kiosk1.id,
        kiosk2.id,
        Date.parse('2026-11-04T12:00:00.000-03:00'),
        Date.parse('2026-11-18T12:00:00.000-03:00'),
        Date.parse('2026-11-05T12:00:00.000-03:00'),
      ]
    );

    await storage.saveClosedReceipt({
      id: 'pg-c-rcpt-1',
      kioskId: kiosk1.id,
      umbrellaNumber: 1,
      customerName: '+FORMULA_EVIL()',
      customerPhone: '21999997777',
      items: [],
      subtotal: 1000,
      tipIncluded: true,
      tipAmount: 100,
      totalAmount: 1100,
      peopleCount: 1,
      amountPerPerson: 1100,
      paymentMethod: 'card_100',
      finalizedAt: Date.parse('2026-11-04T15:00:00.000-03:00'),
      status: 'cobrado_concluido',
      successMessage: 'Comanda encerrada',
      thankYouMessage: 'Obrigado!',
      isReadOnly: true,
    });

    const pgQ1 = await generateBiweeklyCycleForKiosk(storage, {
      kioskId: kiosk1.id,
      cycleKey: '2026-11-Q1',
      asOfDate: '2026-11-22',
      asOfMs: Date.parse('2026-11-22T09:00:00.000-03:00'),
    });
    const pgQ2 = await generateBiweeklyCycleForKiosk(storage, {
      kioskId: kiosk1.id,
      cycleKey: '2026-11-Q2',
      asOfDate: '2026-12-01',
      asOfMs: Date.parse('2026-12-01T09:00:00.000-03:00'),
    });
    const pgK2Q1 = await generateBiweeklyCycleForKiosk(storage, {
      kioskId: kiosk2.id,
      cycleKey: '2026-11-Q1',
      asOfDate: '2026-11-22',
      asOfMs: Date.parse('2026-11-22T09:00:00.000-03:00'),
    });

    // 14 dias após vencimento de Q1 (2026-12-05) -> NÃO elegível
    const elig14 = await findKiosksEligibleForSuspension(storage, {
      kioskId: kiosk1.id,
      asOfDate: '2026-12-05',
    });
    assert.equal(elig14.length, 0);

    // 15 dias após vencimento de Q1 (2026-12-06) -> elegível e suspensão idempotente
    const elig15 = await findKiosksEligibleForSuspension(storage, {
      kioskId: kiosk1.id,
      asOfDate: '2026-12-06',
    });
    assert.equal(elig15.length, 1);
    assert.equal(elig15[0].eligibleCycles[0].daysPastDue, 15);

    const [suspRun1, suspRun2] = await Promise.all([
      evaluateAndSuspendDelinquentKiosks(storage, {
        kioskId: kiosk1.id,
        asOfDate: '2026-12-06',
      }),
      evaluateAndSuspendDelinquentKiosks(storage, {
        kioskId: kiosk1.id,
        asOfDate: '2026-12-06',
      }),
    ]);
    assert.equal(suspRun1.suspendedCount + suspRun2.suspendedCount, 1);

    const k1Susp = await storage.getKiosk(kiosk1.id);
    assert.equal(k1Susp?.status, 'suspenso');
    assert.equal(k1Susp?.billingStatus, 'suspenso_inadimplencia');

    // Preserva login do proprietário e gerente; bloqueia atendente e placeOrder
    const authOwner = await storage.authenticateOperator(ownerUser1, ownerPass1);
    assert.equal(authOwner.success, true);
    assert.equal(authOwner.financialReadOnlyMode, true);
    assert.equal(authOwner.suspensionType, 'delinquency');

    const authMgr = await storage.authenticateAttendantPin({
      kioskId: kiosk1.id,
      attendantId: mgr1.id,
      pin: '4455',
      deviceId: 'pg-dev-mgr-1',
    });
    assert.equal(authMgr.success, true);

    const authWaiter = await storage.authenticateAttendantPin({
      kioskId: kiosk1.id,
      attendantId: waiter1.id,
      pin: '7788',
      deviceId: 'pg-dev-waiter-1',
    });
    assert.equal(authWaiter.success, false);

    await assert.rejects(
      () =>
        storage.placeOrder({
          kioskId: kiosk1.id,
          umbrellaNumber: 1,
          menuItemId: menuItem.id,
          quantity: 1,
          orderedVia: 'Teclado',
        }),
      /suspenso/i
    );

    // Exportação CSV/JSON com proteção contra formula injection
    const csvExport = await buildKioskFinancialExport(storage, {
      kioskId: kiosk1.id,
      format: 'csv',
    });
    assert.ok(csvExport.csvContent?.includes("'+FORMULA_EVIL()"));

    const pgAdminEmail = 'superadmin_pg_c@praiapay.test';
    const pgSuperAdmin = await storage.createAdminUser({
      email: pgAdminEmail,
      name: 'Superadmin PG C',
      role: 'superadmin',
      password: 'PgSuperAdmin!2026Valid',
    });

    // Concorrência em pagamentos no PGlite (Q1 = 20.00):
    // 2 duplicatas idempotentes de 10.00 + 2 parciais de 5.00
    const [pgIdem1, pgIdem2] = await Promise.all([
      recordBillingPaymentAndRegularize(storage, {
        kioskId: kiosk1.id,
        cycleId: pgQ1.cycle.id,
        idempotencyKey: 'pg-idem-a',
        amount: 10.0,
        paymentMethod: 'pix',
        recordedByAdminId: pgSuperAdmin.id,
        recordedByAdminName: pgSuperAdmin.name,
        recordedByAdminEmail: pgAdminEmail,
        asOfDate: '2026-12-06',
      }),
      recordBillingPaymentAndRegularize(storage, {
        kioskId: kiosk1.id,
        cycleId: pgQ1.cycle.id,
        idempotencyKey: 'pg-idem-a',
        amount: 10.0,
        paymentMethod: 'pix',
        recordedByAdminId: pgSuperAdmin.id,
        recordedByAdminName: pgSuperAdmin.name,
        recordedByAdminEmail: pgAdminEmail,
        asOfDate: '2026-12-06',
      }),
    ]);
    assert.equal([pgIdem1, pgIdem2].filter((r) => !r.isDuplicate).length, 1);

    const [pgSplit1, pgSplit2] = await Promise.all([
      recordBillingPaymentAndRegularize(storage, {
        kioskId: kiosk1.id,
        cycleId: pgQ1.cycle.id,
        idempotencyKey: 'pg-split-b',
        amount: 5.0,
        paymentMethod: 'pix',
        recordedByAdminId: pgSuperAdmin.id,
        recordedByAdminName: pgSuperAdmin.name,
        recordedByAdminEmail: pgAdminEmail,
        asOfDate: '2026-12-06',
      }),
      recordBillingPaymentAndRegularize(storage, {
        kioskId: kiosk1.id,
        cycleId: pgQ1.cycle.id,
        idempotencyKey: 'pg-split-c',
        amount: 5.0,
        paymentMethod: 'pix',
        recordedByAdminId: pgSuperAdmin.id,
        recordedByAdminName: pgSuperAdmin.name,
        recordedByAdminEmail: pgAdminEmail,
        asOfDate: '2026-12-06',
      }),
    ]);
    assert.equal([pgSplit1, pgSplit2].filter((r) => r.reactivated).length, 1);

    const k1Active = await storage.getKiosk(kiosk1.id);
    assert.equal(k1Active?.status, 'ativo');
    assert.equal(k1Active?.billingStatus, 'aviso_vencimento');
    const q1Paid = await storage.getBillingCycleById(pgQ1.cycle.id);
    assert.equal(q1Paid?.status, 'pago');
    assert.equal(q1Paid?.paidAmount, 20.0);
    assert.equal(q1Paid?.remainingAmount, 0);

    // Auditoria no PostgreSQL deve conter 1 suspensão, 3 pagamentos (sem duplicar replay idempotente) e 1 reativação com e-mail mascarado do superadmin
    const pgAdminLogs = await storage.getAdminAuditLogs({ targetId: kiosk1.id, limit: 50 });
    assert.equal(pgAdminLogs.filter((l) => l.action === 'suspend_kiosk_delinquency').length, 1);
    const pgPayLogs = pgAdminLogs.filter((l) => l.action === 'billing_payment_recorded');
    const pgReactLogs = pgAdminLogs.filter(
      (l) => l.action === 'reactivate_kiosk_delinquency_regularized'
    );
    assert.equal(pgPayLogs.length, 3);
    assert.equal(pgReactLogs.length, 1);
    assert.equal(pgReactLogs[0].adminEmail, 's***@praiapay.test');
    assert.equal(pgReactLogs[0].adminName, 'Superadmin PG C');
    assert.ok(
      pgPayLogs.every((l) => l.adminEmail === 's***@praiapay.test' && l.adminName === 'Superadmin PG C')
    );
    const pgOpLogs = await storage.getAuditLogs(kiosk1.id, 50);
    assert.equal(pgOpLogs.filter((l) => l.action === 'kiosk_suspended_delinquency').length, 1);
    assert.equal(pgOpLogs.filter((l) => l.action === 'kiosk_reactivated_payment_settled').length, 1);

    // Corrida concorrente entre avaliação de suspensão e quitação simultânea no kiosk2 (2026-12-06 = +15d)
    const [raceSusp, racePay] = await Promise.all([
      evaluateAndSuspendDelinquentKiosks(storage, {
        kioskId: kiosk2.id,
        asOfDate: '2026-12-06',
      }),
      recordBillingPaymentAndRegularize(storage, {
        kioskId: kiosk2.id,
        cycleId: pgK2Q1.cycle.id,
        idempotencyKey: 'pg-k2-full',
        amount: 12.0,
        paymentMethod: 'pix',
        recordedByAdminId: pgSuperAdmin.id,
        recordedByAdminName: pgSuperAdmin.name,
        asOfDate: '2026-12-06',
      }),
    ]);
    // Independentemente da ordem em que o lock serializou as duas operações, uma reavaliação final garante consistência e quitação de 100%
    assert.ok(raceSusp.outcomes.length <= 1);
    assert.equal(racePay.cycle.status, 'pago');
    const pgK2Logs = await storage.getAdminAuditLogs({ targetId: kiosk2.id, limit: 50 });
    const pgK2PayLogs = pgK2Logs.filter((l) => l.action === 'billing_payment_recorded');
    assert.equal(pgK2PayLogs.length, 1);
    assert.equal(pgK2PayLogs[0].adminEmail, 's***@praiapay.test');
    const k2Check = await evaluateAndReactivateKioskIfRegularized(storage, {
      kioskId: kiosk2.id,
      asOfDate: '2026-12-06',
    });
    assert.equal(k2Check.newOperationalStatus, 'ativo');
    assert.equal(k2Check.newBillingStatus, 'regular');

    // Q2 no kiosk1 segue intacto
    const pgQ2Final = await storage.getBillingCycleById(pgQ2.cycle.id);
    assert.equal(pgQ2Final?.netCommissionDue, 10.0);

    console.log('   ✅ PostgreSQL (PGlite) isolado + Concorrência: todos os cenários da Etapa C aprovados!');
  } finally {
    await pgHandle.cleanup();
  }
}

async function run() {
  console.log('=== INICIANDO SUÍTE DE TESTES ISOLADOS — ETAPA C (SUSPENSÃO SELETIVA POR INADIMPLÊNCIA) ===');

  const officialFiles = [
    path.join(PROJECT_ROOT, '.data/praiapay_operations.sqlite'),
    path.join(PROJECT_ROOT, '.data/praiapay_operations.sqlite-wal'),
    path.join(PROJECT_ROOT, '.data/praiapay_verification.sqlite'),
    path.join(PROJECT_ROOT, '.data/praiapay_verification.sqlite-wal'),
  ];
  const beforeHashes = officialFiles.map((f) => ({ file: f, sha: sha256File(f) }));

  testPureThresholdRules();
  await testSqliteAndHttpEndToEnd();
  await testPostgresPgliteIsolated();

  for (const item of beforeHashes) {
    assert.equal(
      sha256File(item.file),
      item.sha,
      `Arquivo oficial alterado indevidamente durante os testes: ${item.file}`
    );
  }
  console.log('4. Integridade dos bancos oficiais confirmada (SHA-256 idêntico antes e depois).');
  console.log('=== TODOS OS TESTES DA ETAPA C FORAM APROVADOS COM SUCESSO ===');
}

run().catch((err) => {
  console.error('❌ Falha nos testes da Etapa C:', err);
  process.exit(1);
});
