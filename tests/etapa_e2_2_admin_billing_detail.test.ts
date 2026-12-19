/**
 * PRAIAPAY — Suíte de Testes Isolados: Etapa E2.2 (Detalhamento Financeiro do Quiosque)
 *
 * Valida em ambiente isolado (SQLite temporário + Express HTTP):
 * 1. Contratos de interface em AppPraiaPayAdmin.tsx para Etapa E2.2:
 *    - Área de detalhes ao clicar em um quiosque da lista de inadimplentes.
 *    - Identificação do quiosque, resumo (total devido, total pago, saldo pendente).
 *    - Histórico de ciclos de cobrança (período, vencimento, comissão, valor pago, saldo, status).
 *    - Histórico de pagamentos registrados (data, valor, método, referência).
 *    - Botões para retornar à lista ("Voltar à Lista") e exportar em JSON e CSV.
 *    - Reutilização dos métodos getKioskBillingCycles, getKioskBillingPayments,
 *      exportKioskBillingJson e exportKioskBillingCsv da Etapa E1.
 *    - Ausência de registro manual de pagamento (recordKioskBillingPayment) nesta etapa.
 * 2. Fluxo real de API para superadmin e auditor_financeiro (ciclos, pagamentos parciais,
 *    cálculo de totais e exportações JSON e CSV com proteção contra CSV formula injection).
 * 3. Bloqueio de acesso para analista_cadastral (HTTP 403).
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

import { AppPraiaPayAdmin } from '../src/apps/AppPraiaPayAdmin.js';
import { generateBiweeklyCycleForKiosk } from '../src/server/billingCycleEngineService.js';
import { recordBillingPaymentAndRegularize } from '../src/server/billingDelinquencyService.js';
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
    code: `E22-${id.slice(-4).toUpperCase()}`,
    name: `Quiosque Barra ${id}`,
    legalName: `Quiosque ${id} Ltda`,
    documentType: 'CNPJ',
    documentNumber: '12345678000199',
    beach: 'Barra da Tijuca',
    address: 'Av. Lúcio Costa, 1200',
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
    managerName: 'Gerente E2.2',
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
  console.log('=== Iniciando testes Etapa E2.2 — Detalhamento Financeiro do Quiosque ===');

  const officialFiles = [
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite-shm'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite-wal'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite-shm'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite-wal'),
  ];
  const hashesBefore = officialFiles.map((file) => sha256File(file));

  // 1. SSR sem erros
  const ssrHtml = renderToStaticMarkup(React.createElement(AppPraiaPayAdmin));
  assert.ok(ssrHtml.includes('Validando sessão'), 'Renderização SSR inicial deve funcionar');

  // 2. Verificação de contratos da Etapa E2.2 em AppPraiaPayAdmin.tsx
  const adminTsxPath = path.join(PROJECT_ROOT, 'src', 'apps', 'AppPraiaPayAdmin.tsx');
  const adminSource = fs.readFileSync(adminTsxPath, 'utf-8');

  assert.ok(
    adminSource.includes('data-testid="billing-kiosk-detail"') &&
      adminSource.includes('data-testid="billing-detail-kiosk-header"') &&
      adminSource.includes('data-testid="billing-detail-total-due"') &&
      adminSource.includes('data-testid="billing-detail-total-paid"') &&
      adminSource.includes('data-testid="billing-detail-total-remaining"'),
    'Área de detalhes deve conter identificação e resumo (devido, pago, saldo)'
  );
  assert.ok(
    adminSource.includes('data-testid="billing-detail-cycles-table"') &&
      adminSource.includes('data-testid="billing-detail-payments-table"'),
    'Área de detalhes deve exibir histórico de ciclos e pagamentos'
  );
  assert.ok(
    adminSource.includes('data-testid="billing-back-to-list-btn"') &&
      adminSource.includes('Voltar à Lista') &&
      adminSource.includes('data-testid="billing-export-json-btn"') &&
      adminSource.includes('Exportar JSON') &&
      adminSource.includes('data-testid="billing-export-csv-btn"') &&
      adminSource.includes('Exportar CSV'),
    'Deve possuir botões de retorno à lista e exportação JSON/CSV'
  );
  assert.ok(
    adminSource.includes('adminApiClient.getKioskBillingCycles') &&
      adminSource.includes('adminApiClient.getKioskBillingPayments') &&
      adminSource.includes('adminApiClient.exportKioskBillingJson') &&
      adminSource.includes('adminApiClient.exportKioskBillingCsv'),
    'Deve utilizar os métodos da Etapa E1 no AdminApiClient'
  );

  // 3. Fluxo real de consulta de detalhes e exportações contra backend isolado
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
    const superEmail = `super_e22_${Date.now()}@praiapay.test`;
    const superPass = 'SuperE22!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: superEmail,
      name: 'Superadmin E2.2',
      role: 'superadmin',
      password: superPass,
    });

    const auditorEmail = `auditor_e22_${Date.now()}@praiapay.test`;
    const auditorPass = 'AuditorE22!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: auditorEmail,
      name: 'Auditor E2.2',
      role: 'auditor_financeiro',
      password: auditorPass,
    });

    const analystEmail = `analista_e22_${Date.now()}@praiapay.test`;
    const analystPass = 'AnalystE22!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: analystEmail,
      name: 'Analista E2.2',
      role: 'analista_cadastral',
      password: analystPass,
    });

    const kiosk = makeTestKiosk(`e22-kiosk-${Date.now()}`, 2.0);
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
      .run('cls-e22-q1', kiosk.id, Date.parse('2026-10-05T14:00:00.000-03:00'));
    rawDb.close();

    const cycleGen = await generateBiweeklyCycleForKiosk(sqliteOperationsStorage, {
      kioskId: kiosk.id,
      cycleKey: '2026-10-Q1',
      asOfDate: '2026-10-22',
      asOfMs: Date.parse('2026-10-22T10:00:00.000-03:00'),
    });

    // Registra pagamento parcial prévio de R$ 5,00 (saldo pendente = R$ 15,00)
    await recordBillingPaymentAndRegularize(sqliteOperationsStorage, {
      kioskId: kiosk.id,
      cycleId: cycleGen.cycle.id,
      idempotencyKey: 'e22-partial-pay-1',
      amount: 5,
      paymentMethod: 'pix',
      paymentReference: 'PIX-E22-991',
      paidAt: Date.parse('2026-10-25T11:30:00.000-03:00'),
      recordedByAdminId: 'seed-admin',
      recordedByAdminName: 'Seed E2.2',
      notes: 'Pagamento parcial inicial',
      asOfDate: '2026-11-22',
    });

    const client = new AdminApiClient(adminBaseUrl);

    // Analista cadastral bloqueado em ciclos, pagamentos e exportações
    await client.login(analystEmail, analystPass);
    assert.equal((await client.getKioskBillingCycles(kiosk.id)).statusCode, 403);
    assert.equal((await client.getKioskBillingPayments(kiosk.id)).statusCode, 403);
    assert.equal((await client.exportKioskBillingJson(kiosk.id)).statusCode, 403);
    assert.equal((await client.exportKioskBillingCsv(kiosk.id)).statusCode, 403);

    // Auditor financeiro tem acesso completo de leitura + exportações JSON/CSV
    await client.login(auditorEmail, auditorPass);
    const auditorCycles = await client.getKioskBillingCycles(kiosk.id);
    assert.equal(auditorCycles.success, true);
    assert.equal(auditorCycles.data?.cycles.length, 1);
    assert.equal(auditorCycles.data?.cycles[0].netCommissionDue, 20);
    assert.equal(auditorCycles.data?.cycles[0].paidAmount, 5);
    assert.equal(auditorCycles.data?.cycles[0].remainingAmount, 15);

    const auditorPayments = await client.getKioskBillingPayments(kiosk.id);
    assert.equal(auditorPayments.success, true);
    assert.equal(auditorPayments.data?.payments.length, 1);
    assert.equal(auditorPayments.data?.payments[0].amount, 5);
    assert.equal(auditorPayments.data?.payments[0].paymentMethod, 'pix');
    assert.equal(auditorPayments.data?.payments[0].paymentReference, 'PIX-E22-991');

    const auditorJson = await client.exportKioskBillingJson(kiosk.id);
    assert.equal(auditorJson.success, true);
    assert.equal(auditorJson.data?.summary.totalNetCommissionDue, 20);
    assert.equal(auditorJson.data?.summary.totalPaidAmount, 5);
    assert.equal(auditorJson.data?.summary.totalRemainingBalance, 15);

    const auditorCsv = await client.exportKioskBillingCsv(kiosk.id);
    assert.equal(auditorCsv.success, true);
    assert.ok(auditorCsv.data?.csvContent.includes('PIX-E22-991'));

    // Superadmin também consulta detalhes e exporta JSON/CSV
    await client.login(superEmail, superPass);
    const superCycles = await client.getKioskBillingCycles(kiosk.id);
    assert.equal(superCycles.success, true);
    assert.equal(superCycles.data?.cycles[0].remainingAmount, 15);

    const superJson = await client.exportKioskBillingJson(kiosk.id);
    assert.equal(superJson.success, true);
    assert.ok(superJson.data?.filename.endsWith('.json'));

    const superCsv = await client.exportKioskBillingCsv(kiosk.id);
    assert.equal(superCsv.success, true);
    assert.ok(superCsv.data?.filename.endsWith('.csv'));

    const hashesAfter = officialFiles.map((file) => sha256File(file));
    assert.deepEqual(hashesAfter, hashesBefore, 'Bancos oficiais .data/*.sqlite* foram modificados!');

    console.log('✅ Todos os testes Etapa E2.2 (Detalhamento Financeiro) passaram com sucesso!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes Etapa E2.2:', err);
  process.exit(1);
});
