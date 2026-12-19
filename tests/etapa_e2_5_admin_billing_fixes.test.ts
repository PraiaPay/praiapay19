/**
 * PRAIAPAY — Suíte de Testes Isolados: Etapa E2.5 (Correções da Auditoria E2.4)
 *
 * Valida em ambiente isolado:
 * 1. Exportação JSON/CSV com erro não oculta nem substitui os detalhes financeiros carregados.
 * 2. Status regularizado após quitação total exibe "Regular" em verde (text-emerald-700)
 *    e atraso máximo zerado (0 dias).
 * 3. Botão "Atualizar Dados" recarrega ciclos e pagamentos quando há quiosque aberto no detalhe.
 * 4. Responsividade do modal de pagamento (max-h-[90vh] e rolagem interna) e quebra do cabeçalho superior.
 * 5. Clique na aba lateral "Cobrança e Inadimplência" retorna à lista quando estiver nos detalhes.
 * 6. Trilha de Auditoria exibe rótulos amigáveis em PT-BR para cobrança/reativação sem expor snake_case.
 * 7. Fluxo real em SQLite isolado confirmando que os logs de auditoria gerados por suspensão e
 *    reativação possuem rótulos amigáveis mapeados e que os bancos oficiais permanecem intactos.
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
  formatAuditActionLabel,
  formatAuditTargetTypeLabel,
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
    code: `E25-${id.slice(-4).toUpperCase()}`,
    name: `Quiosque Ipanema ${id}`,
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
    managerName: 'Gerente E2.5',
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
  console.log('=== Iniciando testes Etapa E2.5 — Correções da Auditoria E2.4 ===');

  const officialFiles = [
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite-shm'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_operations.sqlite-wal'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite-shm'),
    path.join(PROJECT_ROOT, '.data', 'praiapay_verification.sqlite-wal'),
  ];
  const hashesBefore = officialFiles.map((file) => sha256File(file));

  // 1. SSR sem falhas
  const ssrHtml = renderToStaticMarkup(React.createElement(AppPraiaPayAdmin));
  assert.ok(ssrHtml.includes('Validando sessão'), 'Renderização SSR inicial deve funcionar');

  // 2. Verificação das 6 correções em AppPraiaPayAdmin.tsx
  const adminTsxPath = path.join(PROJECT_ROOT, 'src', 'apps', 'AppPraiaPayAdmin.tsx');
  const adminSource = fs.readFileSync(adminTsxPath, 'utf-8');

  // Correção 1: Erro de exportação isolado de billingDetailError
  const exportFnStart = adminSource.indexOf('const handleExportKioskBilling = async');
  const exportFnEnd = adminSource.indexOf('const billingDetailTotals = useMemo');
  assert.ok(exportFnStart !== -1 && exportFnEnd > exportFnStart);
  const exportFnBody = adminSource.slice(exportFnStart, exportFnEnd);
  assert.equal(
    exportFnBody.includes('setBillingDetailError'),
    false,
    'handleExportKioskBilling não deve sobrescrever billingDetailError'
  );
  assert.ok(
    exportFnBody.includes('setBillingExportError(msg)') &&
      adminSource.includes('data-testid="billing-export-error"'),
    'Erro de exportação deve ser exibido em feedback independente (billing-export-error)'
  );

  // Correção 2: Status regularizado em verde e atraso máximo zerado
  assert.ok(
    adminSource.includes('data-testid="billing-detail-status-label"') &&
      adminSource.includes('isRegularized') &&
      adminSource.includes("'text-emerald-700'") &&
      adminSource.includes('data-testid="billing-detail-max-days"') &&
      adminSource.includes('effectiveMaxDaysPastDue'),
    'Cabeçalho do detalhe deve exibir status Regular em verde e atraso máximo zerado após quitação'
  );
  assert.ok(
    adminSource.includes(
      "outcome.billingStatus === 'regular' || outcome.remainingDelinquentCyclesCount === 0"
    ),
    'handleConfirmBillingPayment deve zerar maxDaysPastDue ao regularizar'
  );

  // Correção 3: Atualizar Dados recarrega também o detalhe do quiosque aberto
  assert.ok(
    adminSource.includes('const handleRefreshWorkspaceData = async () =>') &&
      adminSource.includes('loadKioskBillingDetails(selectedBillingKiosk)') &&
      adminSource.includes('data-testid="admin-refresh-data-btn"') &&
      adminSource.includes('onClick={handleRefreshWorkspaceData}'),
    'Botão Atualizar Dados deve recarregar também ciclos e pagamentos do quiosque aberto'
  );

  // Correção 4: Responsividade do modal de pagamento e do cabeçalho superior
  assert.ok(
    adminSource.includes(
      'data-testid="admin-workspace-header"\n          className="px-4 sm:px-6 py-3.5 sm:py-4 bg-white border-b-2 border-slate-300 flex flex-wrap items-center justify-between gap-3 sm:gap-6"'
    ),
    'Cabeçalho superior deve permitir quebra responsiva em telas estreitas'
  );
  assert.ok(
    adminSource.includes(
      'w-full max-w-lg max-h-[90vh] flex flex-col bg-white border-2 border-slate-300 rounded-2xl shadow-2xl overflow-hidden text-slate-950'
    ) && adminSource.includes('className="p-6 space-y-4 text-sm overflow-y-auto"'),
    'Modal de pagamento deve ter altura máxima e rolagem interna'
  );

  // Correção 5: Clique na aba lateral retorna à lista quando estiver nos detalhes
  const navBillingIdx = adminSource.indexOf('data-testid="nav-billing"');
  const navBillingSlice = adminSource.slice(navBillingIdx, navBillingIdx + 350);
  assert.ok(
    navBillingSlice.includes('if (selectedBillingKiosk)') &&
      navBillingSlice.includes('handleBackToDelinquentList()') &&
      navBillingSlice.includes("setActiveSection('billing')"),
    'Clicar na aba lateral Cobrança e Inadimplência deve retornar à lista se estiver nos detalhes'
  );

  // Correção 6: Rótulos amigáveis em PT-BR e ausência de identificadores snake_case na Trilha de Auditoria
  assert.equal(
    adminSource.includes('<p className="text-[11px] font-mono text-slate-500">\n                                    {log.action}'),
    false,
    'Tabela de auditoria não deve expor identificador técnico em snake_case'
  );
  assert.equal(
    formatAuditActionLabel('suspend_kiosk_delinquency'),
    'Suspensão seletiva por inadimplência'
  );
  assert.equal(
    formatAuditActionLabel('reactivate_kiosk_delinquency_regularized'),
    'Reativação automática por regularização financeira'
  );
  assert.equal(
    formatAuditActionLabel('record_billing_payment'),
    'Registro manual de pagamento de comissão'
  );
  assert.equal(
    formatAuditActionLabel('evento_customizado_cobranca').includes('_'),
    false,
    'Fallback de ação de auditoria nunca deve exibir underscore/snake_case'
  );
  assert.equal(formatAuditTargetTypeLabel('kiosk'), 'Quiosque');
  assert.equal(formatAuditTargetTypeLabel('onboarding_request'), 'Solicitação de Cadastro');
  assert.equal(formatAuditTargetTypeLabel('admin_user'), 'Administrador');

  // 3. Validação dinâmica em SQLite isolado com trilha de auditoria real de cobrança/reativação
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
    const superEmail = `super_e25_${Date.now()}@praiapay.test`;
    const superPass = 'SuperE25!2026Valid';
    await sqliteOperationsStorage.createAdminUser!({
      email: superEmail,
      name: 'Superadmin E2.5',
      role: 'superadmin',
      password: superPass,
    });

    const kiosk = makeTestKiosk(`e25-kiosk-${Date.now()}`, 2.0);
    await sqliteOperationsStorage.createKiosk!(kiosk);

    const rawDb = new DatabaseSync(tempDbPath);
    rawDb
      .prepare(
        `INSERT INTO daily_closings (
          id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
          commission_percentage, commission_due, status, closed_at,
          umbrella_number, payment_status, settlement_mode
        ) VALUES (?, ?, '2026-10-05', 500.00, 50.00, 2.00, 10.00, 'aberto', ?, 1, 'pago', 'fatura_manual')`
      )
      .run('cls-e25-q1', kiosk.id, Date.parse('2026-10-05T14:00:00.000-03:00'));
    rawDb.close();

    const cycleGen = await generateBiweeklyCycleForKiosk(sqliteOperationsStorage, {
      kioskId: kiosk.id,
      cycleKey: '2026-10-Q1',
      asOfDate: '2026-10-22',
      asOfMs: Date.parse('2026-10-22T10:00:00.000-03:00'),
    });

    const client = new AdminApiClient(adminBaseUrl);
    await client.login(superEmail, superPass);

    // Suspensão seletiva e quitação total para gerar os eventos reais na trilha de auditoria
    const evalRes = await client.evaluateDelinquency({ kioskId: kiosk.id });
    assert.equal(evalRes.success, true);
    assert.equal(evalRes.data?.suspendedCount, 1);

    const payRes = await client.recordKioskBillingPayment(kiosk.id, {
      cycleId: cycleGen.cycle.id,
      idempotencyKey: 'e25-full-settle',
      amount: 10,
      paymentMethod: 'pix',
      paymentReference: 'PIX-E25-001',
    });
    assert.equal(payRes.success, true);
    assert.equal(payRes.data?.reactivated, true);
    assert.equal(payRes.data?.billingStatus, 'regular');
    assert.equal(payRes.data?.kioskStatus, 'ativo');

    // Exportação para quiosque inexistente falha sem afetar estabilidade
    const failedExport = await client.exportKioskBillingJson('kiosk-inexistente-e25');
    assert.equal(failedExport.success, false);
    assert.equal(failedExport.statusCode, 404);

    // Verifica que todos os logs gerados para o quiosque têm rótulo amigável sem snake_case
    const logsRes = await client.getAuditLogs({ targetType: 'kiosk', targetId: kiosk.id, limit: 20 });
    assert.equal(logsRes.success, true);
    const logs = logsRes.data?.logs || [];
    assert.ok(logs.some((l) => l.action === 'suspend_kiosk_delinquency'));
    assert.ok(logs.some((l) => l.action === 'reactivate_kiosk_delinquency_regularized'));

    for (const log of logs) {
      const friendlyAction = formatAuditActionLabel(log.action);
      const friendlyTarget = formatAuditTargetTypeLabel(log.targetType);
      assert.equal(
        friendlyAction.includes('_'),
        false,
        `Ação de auditoria não deve conter snake_case: ${friendlyAction}`
      );
      assert.equal(
        friendlyTarget.includes('_'),
        false,
        `Tipo de alvo de auditoria não deve conter snake_case: ${friendlyTarget}`
      );
    }

    const hashesAfter = officialFiles.map((file) => sha256File(file));
    assert.deepEqual(hashesAfter, hashesBefore, 'Bancos oficiais .data/*.sqlite* foram modificados!');

    console.log('✅ Todos os testes Etapa E2.5 (Correções da Auditoria) passaram com sucesso!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes Etapa E2.5:', err);
  process.exit(1);
});
