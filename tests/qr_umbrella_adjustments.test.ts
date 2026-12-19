/**
 * PRAIAPAY — Suíte de Testes: Ajustes de Acesso QR Codes e Persistência da Quantidade de Guarda-Sóis
 *
 * Executa exclusivamente em bancos temporários isolados (SQLite temporário + PGlite temporário):
 * 1. Valida atalho direto "QR Codes" no KioskDashboardScreen reutilizando a rota existente ('qr_codes').
 * 2. Valida estado inicial da tela KioskQrCodesManagementScreen sem sessão autenticada:
 *    orienta login sem exibir falsamente que não existem guarda-sóis.
 * 3. Valida remoção do QR Code simulado em KioskUmbrellasConfigScreen e direcionamento à gestão oficial.
 * 4. Valida persistência segura de PATCH /api/kiosks/:kioskId/umbrellas/total em SQLite e PostgreSQL:
 *    - Autenticação e autorização por papel (bloqueia sem token, atendente e outro quiosque).
 *    - Criação de novos guarda-sóis com umbrella_id, qr_code_hash, qr_version=1 e qr_active=1.
 *    - Preservação integral de umbrella_id, qr_version, qr_active e tokens já impressos ao aumentar/reduzir.
 *    - Bloqueio (409) ao tentar reduzir abaixo de guarda-sol com comanda ativa.
 *    - Zero duplicação de registros.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';

function installBrowserMocks(baseOrigin: string) {
  const store = new Map<string, string>();
  const storageMock = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  };
  (globalThis as any).localStorage = storageMock;
  (globalThis as any).sessionStorage = storageMock;
  (globalThis as any).window = {
    location: {
      origin: baseOrigin,
      search: '?app=quiosque',
      pathname: '/',
      href: `${baseOrigin}/?app=quiosque`,
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (Linux; Android 14)',
    },
    innerWidth: 390,
    localStorage: storageMock,
    sessionStorage: storageMock,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return storageMock;
}

async function runTests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTE — ATALHO QR CODES, ESTADO SEM SESSÃO E PERSISTÊNCIA GUARDA-SÓIS');
  console.log('========================================================================\n');

  process.env.QR_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');

  const express = (await import('express')).default;
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { PostgresOperationsStorage } = await import('../src/server/storage/PostgresOperationsStorage.js');
  const { runPendingMigrations } = await import('../src/db/migrator.js');
  const { OFFICIAL_OPERATIONS_DB_PATH } = await import('../src/server/storage/dbPaths.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { OperationsApiClient } = await import('../src/services/operationsApiClient.js');
  const { KioskDashboardScreen } = await import('../src/components/kiosk/KioskDashboardScreen.js');
  const { MobileKiosksOperator } = await import('../src/components/MobileKiosksOperator.js');
  const { KioskQrCodesManagementScreen } = await import(
    '../src/components/kiosk/KioskQrCodesManagementScreen.js'
  );
  const { KioskUmbrellasConfigScreen } = await import(
    '../src/components/KioskUmbrellasConfigScreen.js'
  );

  const activeDbPath = path.resolve((sqliteOperationsStorage as any).dbPath || '');
  assert.notEqual(
    activeDbPath,
    path.resolve(OFFICIAL_OPERATIONS_DB_PATH),
    'ERRO CRÍTICO: Teste não pode usar o banco oficial!'
  );

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const origin = `http://127.0.0.1:${port}`;
  const apiBase = `${origin}/api`;
  const pgHandle = await createIsolatedTempPostgresPool();
  const storageMock = installBrowserMocks(origin);

  try {
    // ------------------------------------------------------------------------
    // 1. UI: Atalho QR Codes no Painel, estado sem sessão e remoção de QR simulado
    // ------------------------------------------------------------------------
    console.log('1. Validando UI (atalho Painel, estado sem sessão e remoção do QR simulado)...');

    const kioskId = 'kiosk-qr-adj-1';
    const createdKiosk = await sqliteOperationsStorage.createKiosk!({
      id: kioskId,
      code: 'KQADJ1',
      name: 'Quiosque Barra Azul',
      beach: 'Barra da Tijuca',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-0001',
      email: 'barra@praiapay.test',
      region: 'Sudeste',
      totalUmbrellas: 4,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 10,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      managerName: 'Gestor Barra',
      managerPin: '4321',
      rating: 5,
      menu: [],
      umbrellas: [1, 2, 3, 4].map((n) => ({
        umbrellaNumber: n,
        qrCodeHash: `QR-${kioskId}-${n}`,
        status: 'Livre',
        customerName: '',
        customerPhone: '',
        securityCode: '',
        locationEnabled: true,
        coordinates: '',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 120,
        checkInTime: '',
      })),
      orders: [],
      attendants: [],
    });

    // 1A. Painel possui atalho "QR Codes" apontando para onNavigate('qr_codes')
    const dashboardSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/kiosk/KioskDashboardScreen.tsx'),
      'utf-8'
    );
    assert.ok(dashboardSource.includes("onNavigate('qr_codes')"), 'Painel deve navegar para rota qr_codes existente');

    const dashboardHtml = renderToStaticMarkup(
      React.createElement(KioskDashboardScreen, {
        activeKiosk: createdKiosk,
        onNavigate: () => {},
        onSelectUmbrella: () => {},
      })
    );
    assert.ok(dashboardHtml.includes('data-testid="kiosk-qr-codes-btn"'));
    assert.ok(dashboardHtml.includes('QR Codes'));
    assert.equal(dashboardHtml.includes('Baixar Todos em ZIP'), false);

    // 1B. Rota 'qr_codes' no MobileKiosksOperator abre diretamente KioskQrCodesManagementScreen
    const qrRouteHtml = renderToStaticMarkup(
      React.createElement(MobileKiosksOperator, {
        kiosks: [createdKiosk],
        activeKiosk: createdKiosk,
        onSelectKiosk: () => {},
        onConfirmUmbrella: () => {},
        onAcceptOrder: () => {},
        onDeliverOrder: () => {},
        initialScreen: 'qr_codes',
      })
    );
    assert.ok(qrRouteHtml.includes('data-testid="kiosk-qr-management-screen"'));

    // 1C. Sem sessão autenticada + lista vazia -> orienta login sem afirmar que não existem guarda-sóis
    storageMock.clear();
    const unauthEmptyHtml = renderToStaticMarkup(
      React.createElement(KioskQrCodesManagementScreen, {
        activeKiosk: { ...createdKiosk, totalUmbrellas: 4, umbrellas: [] },
        onOpenAccessModal: () => {},
      })
    );
    assert.ok(
      unauthEmptyHtml.includes('data-testid="qr-auth-required-state"'),
      'Sem sessão autenticada deve exibir orientação de autenticação'
    );
    assert.ok(unauthEmptyHtml.includes('data-testid="qr-auth-login-btn"'));
    assert.equal(
      unauthEmptyHtml.includes('Nenhum guarda-sol cadastrado'),
      false,
      'Não pode afirmar falsamente que não existem guarda-sóis sem sessão autenticada'
    );

    // 1D. Guarda-Sóis & Mesas sem QR Code simulado e com atalho oficial
    const umbrellasConfigHtml = renderToStaticMarkup(
      React.createElement(KioskUmbrellasConfigScreen, {
        activeKiosk: createdKiosk,
        onUpdateTotalUmbrellas: async () => ({ success: true }),
        onOpenQrManagement: () => {},
      })
    );
    assert.ok(umbrellasConfigHtml.includes('data-testid="umbrellas-open-qr-management-btn"'));
    assert.ok(umbrellasConfigHtml.includes('data-testid="save-total-umbrellas-btn"'));
    assert.equal(umbrellasConfigHtml.includes('Plaqueta da Haste do Guarda-Sol'), false);
    assert.equal(umbrellasConfigHtml.includes('Selecionar para Teste'), false);

    const umbrellasConfigSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/KioskUmbrellasConfigScreen.tsx'),
      'utf-8'
    );
    assert.equal(
      /QR Code Simulado/i.test(umbrellasConfigSource),
      false,
      'Não pode manter QR Code simulado em KioskUmbrellasConfigScreen'
    );

    // ------------------------------------------------------------------------
    // 2. Backend & SQLite: Autenticação, Permissões e Preservação de QRs
    // ------------------------------------------------------------------------
    console.log('2. Testando PATCH /umbrellas/total no SQLite (auth, aumento, redução e preservação)...');

    const ownerOp = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: 'owner_barra_adj',
      password: 'BarraPassword!2026',
      role: 'proprietario',
      name: 'Proprietário Barra',
      mustChangePassword: false,
    });
    const ownerToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: ownerOp.id,
      name: ownerOp.name,
      role: 'proprietario',
      tokenVersion: 1,
    });

    const otherKioskToken = sessionService.createOperatorToken({
      kioskId: 'outro-quiosque',
      operatorId: 'op-outro',
      name: 'Outro Gestor',
      role: 'proprietario',
      tokenVersion: 1,
    });

    const realAttendant = await sqliteOperationsStorage.createAttendant(kioskId, {
      name: 'Garçom Teste',
      role: 'atendente',
      pin: '1357',
      performedByOperatorId: ownerOp.id,
    });
    await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
      kioskId,
      deviceId: 'dev-att-1',
      deviceLabel: 'Celular Garçom',
      attendantId: realAttendant.id,
      attendantName: realAttendant.name,
      createdByOperatorId: ownerOp.id,
    });

    const attendantToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: realAttendant.id,
      attendantId: realAttendant.id,
      name: realAttendant.name,
      role: 'atendente',
      deviceId: 'dev-att-1',
      tokenVersion: 1,
    });

    // 2A. Sem autenticação -> 401
    const unauthRes = await fetch(`${apiBase}/kiosks/${kioskId}/umbrellas/total`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ totalUmbrellas: 6 }),
    });
    assert.equal(unauthRes.status, 401);

    // 2B. Outro quiosque -> 403
    const crossKioskRes = await fetch(`${apiBase}/kiosks/${kioskId}/umbrellas/total`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${otherKioskToken}`,
      },
      body: JSON.stringify({ totalUmbrellas: 6 }),
    });
    assert.equal(crossKioskRes.status, 403);

    // 2C. Atendente -> 403
    const attendantRes = await fetch(`${apiBase}/kiosks/${kioskId}/umbrellas/total`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${attendantToken}`,
      },
      body: JSON.stringify({ totalUmbrellas: 6 }),
    });
    assert.equal(attendantRes.status, 403);

    // 2D. Quantidade inválida -> 400
    const invalidTotalRes = await fetch(`${apiBase}/kiosks/${kioskId}/umbrellas/total`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ totalUmbrellas: 0 }),
    });
    assert.equal(invalidTotalRes.status, 400);

    // Antes do aumento: rotaciona #2 (v2), desativa #3 e emite tokens para #1 e #2 (impressos)
    const apiClient = new OperationsApiClient(apiBase);
    apiClient.setOperatorToken(kioskId, ownerToken);

    const rot2 = await apiClient.updateUmbrellaQrSecurity(kioskId, 2, { rotateVersion: true });
    assert.equal(rot2.success, true);
    assert.equal(rot2.data?.qrVersion, 2);

    const deact3 = await apiClient.updateUmbrellaQrSecurity(kioskId, 3, { qrActive: false });
    assert.equal(deact3.success, true);

    const tok1Before = await apiClient.getUmbrellaQrToken(kioskId, 1);
    const tok2Before = await apiClient.getUmbrellaQrToken(kioskId, 2);
    assert.equal(tok1Before.success, true);
    assert.equal(tok2Before.success, true);

    const umbrellasBefore = await sqliteOperationsStorage.getUmbrellas(kioskId);
    const mapBefore = new Map(umbrellasBefore.map((u) => [u.umbrellaNumber, u]));

    // 2E. Aumento 4 -> 6 via client oficial
    const incRes = await apiClient.updateTotalUmbrellas(kioskId, 6);
    assert.equal(incRes.success, true);
    assert.equal(incRes.data?.totalUmbrellas, 6);
    assert.equal(incRes.data?.createdCount, 2);
    assert.equal(incRes.data?.umbrellas.length, 6);

    const umbrellasAfterInc = await sqliteOperationsStorage.getUmbrellas(kioskId);
    assert.equal(umbrellasAfterInc.length, 6);

    // Preserva identificadores, versão e status dos guarda-sóis #1..#4
    for (const num of [1, 2, 3, 4]) {
      const before = mapBefore.get(num)!;
      const after = umbrellasAfterInc.find((u) => u.umbrellaNumber === num)!;
      assert.equal(after.umbrellaId, before.umbrellaId, `Guarda-sol #${num} deve preservar umbrellaId`);
      assert.equal(after.qrCodeHash, before.qrCodeHash, `Guarda-sol #${num} deve preservar qrCodeHash`);
      assert.equal(after.qrVersion, before.qrVersion, `Guarda-sol #${num} deve preservar qrVersion`);
      assert.equal(after.qrActive, before.qrActive, `Guarda-sol #${num} deve preservar qrActive`);
    }

    // Novos guarda-sóis #5 e #6 têm IDs exclusivos e QR v1 ativo
    const umb5 = umbrellasAfterInc.find((u) => u.umbrellaNumber === 5)!;
    const umb6 = umbrellasAfterInc.find((u) => u.umbrellaNumber === 6)!;
    assert.ok(umb5.umbrellaId && umb5.umbrellaId.startsWith('umb_'));
    assert.ok(umb6.umbrellaId && umb6.umbrellaId.startsWith('umb_'));
    assert.notEqual(umb5.umbrellaId, umb6.umbrellaId);
    assert.equal(umb5.qrVersion, 1);
    assert.equal(umb5.qrActive, true);

    const tok6 = await apiClient.getUmbrellaQrToken(kioskId, 6);
    assert.equal(tok6.success, true);

    // Tokens já impressos (#1 v1, #2 v2, #6 v1) permanecem válidos
    for (const token of [tok1Before.data!.token, tok2Before.data!.token, tok6.data!.token]) {
      const valRes = await fetch(`${apiBase}/qr/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      assert.equal(valRes.status, 200, 'QR Codes já impressos devem continuar válidos após aumento');
    }

    // 2F. Bloqueia redução abaixo de guarda-sol ocupado (#6 ocupado -> reduzir para 5 retorna 409)
    await sqliteOperationsStorage.openComandaAtomic({
      kioskId,
      umbrellaNumber: 6,
      customerName: 'Cliente Mesa 6',
      customerPhone: '(21) 98888-0006',
      securityCode: '1234',
      peopleCount: 2,
      limitMode: 'per_person',
      spendingLimit: 120,
      registeredDeviceId: 'dev_client_6',
    });

    const blockedReduceRes = await apiClient.updateTotalUmbrellas(kioskId, 5);
    assert.equal(blockedReduceRes.success, false);
    assert.equal(blockedReduceRes.statusCode, 409);

    // Libera #6 e reduz 6 -> 5; depois restaura 5 -> 6 e verifica que #6 preservou o mesmo umbrellaId e QR
    await sqliteOperationsStorage.releaseUmbrella({ kioskId, umbrellaNumber: 6 });
    const umb6IdBeforeReduce = umb6.umbrellaId!;

    const reduceRes = await apiClient.updateTotalUmbrellas(kioskId, 5);
    assert.equal(reduceRes.success, true);
    assert.equal(reduceRes.data?.totalUmbrellas, 5);
    assert.equal(reduceRes.data?.umbrellas.length, 5);

    // QR Code impresso do #6 não foi invalidado
    const tok6ValidateWhileReduced = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: tok6.data!.token }),
    });
    assert.equal(tok6ValidateWhileReduced.status, 200);

    // Ao restaurar para 6, zero novos registros duplicados e mesmo umbrellaId
    const restoreRes = await apiClient.updateTotalUmbrellas(kioskId, 6);
    assert.equal(restoreRes.success, true);
    assert.equal(restoreRes.data?.createdCount, 0);
    const umb6Restored = restoreRes.data?.umbrellas.find((u) => u.umbrellaNumber === 6)!;
    assert.equal(umb6Restored.umbrellaId, umb6IdBeforeReduce);

    // ------------------------------------------------------------------------
    // 3. PostgreSQL Adapter (PGlite isolado com migrações SQL oficiais)
    // ------------------------------------------------------------------------
    console.log('3. Testando PostgresOperationsStorage.updateTotalUmbrellas em PGlite isolado...');
    delete (globalThis as any).window;
    delete (globalThis as any).localStorage;
    delete (globalThis as any).sessionStorage;

    await runPendingMigrations(pgHandle.pool);
    const pgStorage = new PostgresOperationsStorage(pgHandle.pool);

    const pgKioskId = 'pg-kiosk-qr-adj-1';
    await pgStorage.createKiosk({
      id: pgKioskId,
      code: 'PGQR1',
      name: 'Quiosque Ipanema PG',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-8888',
      email: 'ipanema@praiapay.test',
      region: 'Sudeste',
      totalUmbrellas: 3,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 10,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      managerName: 'Gestor PG',
      managerPin: '5678',
      rating: 5,
      menu: [],
      umbrellas: [1, 2, 3].map((n) => ({
        umbrellaNumber: n,
        qrCodeHash: `QR-${pgKioskId}-${n}`,
        status: 'Livre',
        customerName: '',
        customerPhone: '',
        securityCode: '',
        locationEnabled: true,
        coordinates: '',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 150,
        checkInTime: '',
      })),
      orders: [],
      attendants: [],
    });

    await pgStorage.updateUmbrellaQrSecurity({
      kioskId: pgKioskId,
      umbrellaNumber: 2,
      rotateVersion: true,
    });
    const pgBefore = await pgStorage.getUmbrellas(pgKioskId);
    assert.equal(pgBefore.length, 3);
    const pgMapBefore = new Map(pgBefore.map((u) => [u.umbrellaNumber, u]));

    const pgInc = await pgStorage.updateTotalUmbrellas({
      kioskId: pgKioskId,
      totalUmbrellas: 5,
      performedByOperatorId: 'pg-owner-1',
      performedByRole: 'proprietario',
    });
    assert.equal(pgInc.totalUmbrellas, 5);
    assert.equal(pgInc.createdCount, 2);
    assert.equal(pgInc.umbrellas.length, 5);

    for (const num of [1, 2, 3]) {
      const before = pgMapBefore.get(num)!;
      const after = pgInc.umbrellas.find((u) => u.umbrellaNumber === num)!;
      assert.equal(after.umbrellaId, before.umbrellaId);
      assert.equal(after.qrCodeHash, before.qrCodeHash);
      assert.equal(after.qrVersion, before.qrVersion);
      assert.equal(after.qrActive, before.qrActive);
    }

    const pg4 = pgInc.umbrellas.find((u) => u.umbrellaNumber === 4)!;
    const pg5 = pgInc.umbrellas.find((u) => u.umbrellaNumber === 5)!;
    assert.ok(pg4.umbrellaId && pg4.umbrellaId.startsWith('umb_'));
    assert.ok(pg5.umbrellaId && pg5.umbrellaId.startsWith('umb_'));
    assert.notEqual(pg4.umbrellaId, pg5.umbrellaId);

    // Redução 5 -> 4 preserva #5 no banco e restauração 4 -> 5 mantém mesmo umbrellaId
    const pg5Id = pg5.umbrellaId!;
    const pgRed = await pgStorage.updateTotalUmbrellas({
      kioskId: pgKioskId,
      totalUmbrellas: 4,
      performedByOperatorId: 'pg-owner-1',
      performedByRole: 'proprietario',
    });
    assert.equal(pgRed.totalUmbrellas, 4);
    assert.equal(pgRed.umbrellas.length, 4);

    const pgRest = await pgStorage.updateTotalUmbrellas({
      kioskId: pgKioskId,
      totalUmbrellas: 5,
      performedByOperatorId: 'pg-owner-1',
      performedByRole: 'proprietario',
    });
    assert.equal(pgRest.createdCount, 0);
    assert.equal(pgRest.umbrellas.find((u) => u.umbrellaNumber === 5)?.umbrellaId, pg5Id);

    // Bloqueia redução no PostgreSQL se guarda-sol acima do limite estiver ocupado
    await pgStorage.openComandaAtomic({
      kioskId: pgKioskId,
      umbrellaNumber: 5,
      customerName: 'Cliente PG 5',
      customerPhone: '(21) 97777-0005',
      securityCode: '4321',
      peopleCount: 2,
      limitMode: 'per_person',
      spendingLimit: 150,
      registeredDeviceId: 'dev_pg_5',
    });

    await assert.rejects(
      () =>
        pgStorage.updateTotalUmbrellas({
          kioskId: pgKioskId,
          totalUmbrellas: 4,
          performedByOperatorId: 'pg-owner-1',
          performedByRole: 'proprietario',
        }),
      /COMANDAS_ATIVAS_ACIMA_DO_LIMITE:5/
    );

    const pgCountRes = await pgHandle.pool.query(
      'SELECT COUNT(*)::int AS total FROM umbrellas WHERE kiosk_id = $1',
      [pgKioskId]
    );
    assert.equal(pgCountRes.rows[0]?.total, 5, 'Não deve haver registros duplicados no PostgreSQL');

    console.log('\n✅ Todos os testes de ajustes QR e persistência de guarda-sóis passaram (SQLite + PostgreSQL)!\n');
  } finally {
    await pgHandle.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes de ajustes QR e guarda-sóis:', err);
  process.exit(1);
});
