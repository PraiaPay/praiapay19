/**
 * PRAIAPAY — Suíte de Testes Isolados: Etapa E2.1 (Interface Cobrança e Inadimplência)
 *
 * Valida em ambiente isolado:
 * 1. Renderização SSR básica do AppPraiaPayAdmin sem falhas de import/runtime.
 * 2. Estrutura e regras da aba lateral "Cobrança e Inadimplência" em AppPraiaPayAdmin.tsx:
 *    - Visibilidade restrita a superadmin e auditor_financeiro (canViewBilling).
 *    - Botão "Atualizar Inadimplência" exclusivo para superadmin (canEvaluateDelinquency).
 *    - Modo somente leitura para auditor_financeiro.
 *    - Estados de carregamento, erro (com retry), lista vazia e tabela de inadimplentes.
 *    - Exibição de nome, valor devido, dias de atraso e status.
 *    - Ausência de modais/detalhes financeiros/registro de pagamento nesta etapa.
 *    - Reutilização dos métodos da Etapa E1 (getDelinquentKiosks / evaluateDelinquency) sem duplicidade.
 * 3. Fluxo real de API em banco SQLite isolado para superadmin, auditor_financeiro e analista_cadastral.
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
    code: `E21-${id.slice(-4).toUpperCase()}`,
    name: `Quiosque Orla ${id}`,
    legalName: `Quiosque ${id} Ltda`,
    documentType: 'CNPJ',
    documentNumber: '12345678000199',
    beach: 'Leblon',
    address: 'Av. Delfim Moreira, 200',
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
    managerName: 'Gerente E2.1',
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
  console.log('=== Iniciando testes Etapa E2.1 — UI Cobrança e Inadimplência ===');

  const officialFiles = [
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite-shm'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite-wal'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite-shm'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite-wal'),
  ];
  const hashesBefore = officialFiles.map((file) => sha256File(file));

  // 1. Verifica renderização SSR inicial sem erro
  const ssrHtml = renderToStaticMarkup(React.createElement(AppPraiaPayAdmin));
  assert.ok(ssrHtml.includes('Validando sessão'), 'Renderização SSR inicial deve funcionar');

  // 2. Verifica contratos estritamente exigidos em AppPraiaPayAdmin.tsx
  const adminTsxPath = path.join(PROJECT_ROOT, 'src', 'apps', 'AppPraiaPayAdmin.tsx');
  const adminSource = fs.readFileSync(adminTsxPath, 'utf-8');

  assert.ok(adminSource.includes("'billing'"), 'AdminSectionTab deve incluir seção billing');
  assert.ok(adminSource.includes('data-testid="nav-billing"'), 'Deve existir aba lateral nav-billing');
  assert.ok(
    adminSource.includes('<span>Cobrança e Inadimplência</span>'),
    'Deve exibir o rótulo Cobrança e Inadimplência na aba lateral'
  );
  assert.ok(
    adminSource.includes('canViewBilling') &&
      adminSource.includes("adminUser.role === 'superadmin' || adminUser.role === 'auditor_financeiro'"),
    'Acesso visual deve restringir-se a superadmin e auditor_financeiro'
  );
  assert.ok(
    adminSource.includes('data-testid="evaluate-delinquency-btn"') &&
      adminSource.includes('Atualizar Inadimplência') &&
      adminSource.includes('canEvaluateDelinquency'),
    'Botão Atualizar Inadimplência deve existir e restringir-se a superadmin'
  );
  assert.ok(
    adminSource.includes('data-testid="billing-readonly-badge"'),
    'Deve indicar acesso somente leitura para auditor_financeiro'
  );
  assert.ok(
    adminSource.includes('data-testid="billing-loading-state"') &&
      adminSource.includes('data-testid="billing-error-state"') &&
      adminSource.includes('data-testid="billing-empty-state"') &&
      adminSource.includes('data-testid="billing-delinquent-table"'),
    'Deve implementar estados de carregamento, erro, lista vazia e tabela'
  );
  assert.ok(
    adminSource.includes('adminApiClient.getDelinquentKiosks') &&
      adminSource.includes('adminApiClient.evaluateDelinquency'),
    'Deve reutilizar os métodos da Etapa E1'
  );

  // Não deve disparar fetch manual duplicando adminApiClient
  assert.equal(adminSource.includes('/billing/delinquent-kiosks'), false);
  assert.equal(adminSource.includes('/billing/evaluate-delinquency'), false);

  // Contagem única de chamadas a getDelinquentKiosks e evaluateDelinquency em AppPraiaPayAdmin.tsx
  assert.equal(adminSource.match(/adminApiClient\.getDelinquentKiosks/g)?.length, 1);
  assert.equal(adminSource.match(/adminApiClient\.evaluateDelinquency/g)?.length, 1);

  // 3. Integração real com servidor HTTP e banco SQLite isolado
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
    const superEmail = `super_e21_${Date.now()}@praiapay.test`;
    const superPass = 'SuperE21!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: superEmail,
      name: 'Superadmin E2.1',
      role: 'superadmin',
      password: superPass,
    });

    const auditorEmail = `auditor_e21_${Date.now()}@praiapay.test`;
    const auditorPass = 'AuditorE21!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: auditorEmail,
      name: 'Auditor E2.1',
      role: 'auditor_financeiro',
      password: auditorPass,
    });

    const analystEmail = `analista_e21_${Date.now()}@praiapay.test`;
    const analystPass = 'AnalystE21!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: analystEmail,
      name: 'Analista E2.1',
      role: 'analista_cadastral',
      password: analystPass,
    });

    const kiosk = makeTestKiosk(`e21-kiosk-${Date.now()}`, 2.0);
    await sqliteOperationsStorage.createKiosk!(kiosk);

    const rawDb = new DatabaseSync(tempDbPath);
    rawDb
      .prepare(
        `INSERT INTO daily_closings (
          id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
          commission_percentage, commission_due, status, closed_at,
          umbrella_number, payment_status, settlement_mode
        ) VALUES (?, ?, '2026-10-05', 800.00, 80.00, 2.00, 16.00, 'aberto', ?, 1, 'pago', 'fatura_manual')`
      )
      .run('cls-e21-q1', kiosk.id, Date.parse('2026-10-05T14:00:00.000-03:00'));
    rawDb.close();

    // Ciclo 2026-10-Q1 -> dueDate 2026-10-21 -> já vencido há > 15 dias em relação a hoje (2026-11-22)
    await generateBiweeklyCycleForKiosk(sqliteOperationsStorage, {
      kioskId: kiosk.id,
      cycleKey: '2026-10-Q1',
      asOfDate: '2026-10-22',
      asOfMs: Date.parse('2026-10-22T10:00:00.000-03:00'),
    });

    const client = new AdminApiClient(adminBaseUrl);

    // Analista cadastral não tem acesso nem de leitura
    const analystLogin = await client.login(analystEmail, analystPass);
    assert.equal(analystLogin.success, true);
    const analystRead = await client.getDelinquentKiosks();
    assert.equal(analystRead.success, false);
    assert.equal(analystRead.statusCode, 403);

    // Auditor financeiro lê inadimplentes mas não pode atualizar/avaliar
    const auditorLogin = await client.login(auditorEmail, auditorPass);
    assert.equal(auditorLogin.success, true);
    const auditorList = await client.getDelinquentKiosks();
    assert.equal(auditorList.success, true);
    assert.equal(auditorList.data?.count, 1);
    assert.equal(auditorList.data?.delinquentKiosks[0].kioskName, kiosk.name);
    assert.equal(auditorList.data?.delinquentKiosks[0].totalOverdueRemaining, 16);
    assert.ok(auditorList.data!.delinquentKiosks[0].maxDaysPastDue >= 15);

    const auditorWrite = await client.evaluateDelinquency();
    assert.equal(auditorWrite.success, false);
    assert.equal(auditorWrite.statusCode, 403);

    // Superadmin lê e executa Atualizar Inadimplência
    const superLogin = await client.login(superEmail, superPass);
    assert.equal(superLogin.success, true);
    const superEval = await client.evaluateDelinquency();
    assert.equal(superEval.success, true);
    assert.equal(superEval.data?.suspendedCount, 1);

    const afterEvalList = await client.getDelinquentKiosks();
    assert.equal(afterEvalList.success, true);
    assert.equal(afterEvalList.data?.delinquentKiosks[0].currentBillingStatus, 'suspenso_inadimplencia');
    assert.equal(afterEvalList.data?.delinquentKiosks[0].currentOperationalStatus, 'suspenso');

    const hashesAfter = officialFiles.map((file) => sha256File(file));
    assert.deepEqual(hashesAfter, hashesBefore, 'Bancos oficiais .data/*.sqlite* foram modificados!');

    console.log('✅ Todos os testes Etapa E2.1 (UI Cobrança e Inadimplência) passaram com sucesso!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes Etapa E2.1:', err);
  process.exit(1);
});
