/**
 * PRAIAPAY — Suíte de Testes: Eliminação da Limpeza Local ("Zerar Comandas") e Integridade do Fechamento
 *
 * Executa exclusivamente em bancos temporários isolados (SQLite temporário + PGlite temporário):
 * 1. Garante remoção completa de `handleCloseAllComandas`, `onCloseAllComandas` e do botão "Zerar Comandas"
 *    em `KioskDashboardScreen.tsx`, `MobileKiosksOperator.tsx`, `AppPraiaPayQuiosque.tsx` e `App.tsx`.
 * 2. Garante ausência de qualquer limpeza exclusivamente local de `orders`, `umbrellas` ou `attendants`.
 * 3. Garante que `KioskDashboardScreen` renderiza métricas reais sem botão de reset simulado.
 * 4. Confirma que as regras reais de fechamento/liberação continuam exigindo backend + quitação/auditoria
 *    tanto em SQLite (via HTTP) quanto em PostgreSQL (PGlite), preservando pedidos e vendas existentes.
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
  console.log('🧪 TESTE — REMOÇÃO DE "ZERAR COMANDAS" E INTEGRIDADE DO FECHAMENTO');
  console.log('========================================================================\n');

  process.env.QR_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');

  const express = (await import('express')).default;
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { PostgresOperationsStorage } = await import('../src/server/storage/PostgresOperationsStorage.js');
  const { runPendingMigrations } = await import('../src/db/migrator.js');
  const { OFFICIAL_OPERATIONS_DB_PATH } = await import('../src/server/storage/dbPaths.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { KioskDashboardScreen } = await import('../src/components/kiosk/KioskDashboardScreen.js');

  const activeDbPath = path.resolve((sqliteOperationsStorage as any).dbPath || '');
  assert.notEqual(
    activeDbPath,
    path.resolve(OFFICIAL_OPERATIONS_DB_PATH),
    'ERRO CRÍTICO: Teste não pode usar o banco oficial!'
  );

  // --------------------------------------------------------------------------
  // 1. Contrato de código e renderização da UI sem "Zerar Comandas"
  // --------------------------------------------------------------------------
  console.log('1. Validando remoção de limpeza local e do botão "Zerar Comandas"...');

  const checkedFiles = [
    'src/App.tsx',
    'src/apps/AppPraiaPayQuiosque.tsx',
    'src/components/MobileKiosksOperator.tsx',
    'src/components/kiosk/KioskDashboardScreen.tsx',
  ];

  for (const relPath of checkedFiles) {
    const src = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf-8');
    assert.equal(
      src.includes('handleCloseAllComandas'),
      false,
      `${relPath} não pode conter handleCloseAllComandas`
    );
    assert.equal(
      src.includes('onCloseAllComandas'),
      false,
      `${relPath} não pode conter prop onCloseAllComandas`
    );
    assert.equal(
      src.includes('Zerar Comandas'),
      false,
      `${relPath} não pode renderizar o botão "Zerar Comandas"`
    );
  }

  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf-8');
  assert.equal(
    /occupiedUmbrellas\s*:\s*0/.test(appSrc),
    false,
    'App.tsx não pode zerar occupiedUmbrellas localmente'
  );
  const appLines = appSrc.split('\n');
  const ordersClearLines: number[] = [];
  for (let i = 0; i < appLines.length; i++) {
    if (/orders\s*:\s*\[\]/.test(appLines[i])) {
      const surroundingContext = appLines.slice(Math.max(0, i - 30), i + 10).join('\n');
      const isAuthCleanupOnly =
        surroundingContext.includes('res.statusCode === 401') ||
        surroundingContext.includes('clearOperatorToken') ||
        surroundingContext.includes('updatedMeta === null');
      if (!isAuthCleanupOnly) {
        ordersClearLines.push(i + 1);
      }
    }
  }
  assert.deepEqual(
    ordersClearLines,
    [],
    `App.tsx não pode limpar orders localmente fora de revogação/401 (linhas: ${ordersClearLines.join(', ')})`
  );

  const mockKioskForRender: any = {
    id: 'kiosk-ui-render',
    code: 'KUIR1',
    name: 'Quiosque Mar Azul',
    beach: 'Praia de Ipanema',
    city: 'Rio de Janeiro',
    state: 'RJ',
    totalUmbrellas: 20,
    occupiedUmbrellas: 1,
    activeOrdersCount: 1,
    commissionPercentage: 2,
    menu: [
      {
        id: 'm1',
        name: 'Água de Coco',
        price: 15,
        category: 'Bebidas',
        inStock: true,
        description: '',
        prepTimeMinutes: 5,
      },
    ],
    umbrellas: [
      {
        umbrellaNumber: 4,
        qrCodeHash: 'QR-U4',
        status: 'Em Consumo',
        customerName: 'Ana',
        customerPhone: '(21) 99999-0001',
        securityCode: '1234',
        locationEnabled: true,
        coordinates: 'Orla',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 120,
        checkInTime: '11:00',
      },
    ],
    orders: [
      {
        id: 'ord-ui-1',
        menuItemId: 'm1',
        name: 'Água de Coco',
        quantity: 2,
        unitPrice: 15,
        status: 'Aceite · Preparando',
        timestamp: '11:05',
        orderedBy: 'Guarda-Sol #4',
      },
    ],
    attendants: [
      {
        id: 'att-1',
        name: 'Pedro',
        pin: '1122',
        role: 'atendente',
        isAvailable: false,
        assignedUmbrella: 4,
      },
    ],
  };

  const dashboardHtml = renderToStaticMarkup(
    React.createElement(KioskDashboardScreen, {
      activeKiosk: mockKioskForRender,
      onNavigate: () => {},
      onSelectUmbrella: () => {},
    })
  );
  assert.ok(dashboardHtml.includes('Quiosque Mar Azul'));
  assert.ok(dashboardHtml.includes('Ver Comandas'));
  assert.equal(dashboardHtml.includes('Zerar Comandas'), false);

  // --------------------------------------------------------------------------
  // 2. Backend SQLite + HTTP: Regras reais de fechamento preservam pedidos e bloqueiam liberação indevida
  // --------------------------------------------------------------------------
  console.log('2. Validando preservação de pedidos e regras normais de fechamento no backend (SQLite)...');

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const origin = `http://127.0.0.1:${port}`;
  const apiBase = `${origin}/api`;
  const pgHandle = await createIsolatedTempPostgresPool();
  installBrowserMocks(origin);

  try {
    const kioskId = 'kiosk-zerar-check-1';
    await sqliteOperationsStorage.createKiosk!({
      id: kioskId,
      code: 'KZCHK1',
      name: 'Quiosque Brisa Forte',
      beach: 'Copacabana',
      address: 'Av. Atlântica, 100',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 3000-1000',
      email: 'brisa@quiosque.test',
      region: 'Sudeste',
      totalUmbrellas: 5,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 20,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      managerName: 'Marcos Silva',
      managerPin: '4321',
      rating: 5,
      status: 'ativo',
      menu: [],
      umbrellas: [1, 2, 3, 4, 5].map((n) => ({
        umbrellaNumber: n,
        qrCodeHash: `QR-${kioskId}-${n}`,
        status: 'Livre',
        customerName: '',
        customerPhone: '',
        securityCode: '',
        locationEnabled: true,
        coordinates: 'Orla',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 120,
        checkInTime: '',
      })),
      orders: [],
      attendants: [],
    });

    const sqliteMenuItem = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Porção de Batata',
      price: 45,
      category: 'Porções',
      inStock: true,
      description: 'Batata frita',
      prepTimeMinutes: 15,
    });

    const ownerOp = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: 'owner_brisaforte',
      password: 'PasswordForte#2026',
      role: 'proprietario',
      name: 'Marcos Silva',
      mustChangePassword: false,
    });
    const ownerToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: ownerOp.id,
      name: ownerOp.name,
      role: 'proprietario',
    });

    // Check-in cliente + pedido em aberto
    await sqliteOperationsStorage.openComandaAtomic({
      kioskId,
      umbrellaNumber: 2,
      customerName: 'Lucas Andrade',
      customerPhone: '(21) 98765-4321',
      securityCode: '4321',
      peopleCount: 2,
      limitMode: 'per_person',
      spendingLimit: 120,
      registeredDeviceId: 'dev-cliente-1',
    });

    const { order } = await sqliteOperationsStorage.placeOrder({
      kioskId,
      umbrellaNumber: 2,
      menuItemId: sqliteMenuItem.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });

    // Tentativa de liberar guarda-sol com pedido em aberto deve falhar (400) e preservar dados
    const earlyReleaseRes = await fetch(`${apiBase}/comandas/release`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ kioskId, umbrellaNumber: 2 }),
    });
    assert.equal(earlyReleaseRes.status, 400, 'Não pode liberar guarda-sol com pedido em aberto');

    // Tentativa de finalizar pagamento sem solicitação prévia do cliente deve falhar (403 CLIENT_CLOSING_REQUEST_REQUIRED)
    const earlyFinalizeRes = await fetch(`${apiBase}/comandas/finalize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        paymentEntries: [{ modality: 'pix', amount: 45 }],
        posAmountReceived: 45,
        subtotal: 45,
        tipAmount: 0,
        totalAmount: 45,
      }),
    });
    assert.equal(
      earlyFinalizeRes.status,
      403,
      'Não pode finalizar comanda sem solicitação prévia do cliente'
    );
    const earlyFinalizeJson = (await earlyFinalizeRes.json()) as any;
    assert.equal(earlyFinalizeJson.errorCode, 'CLIENT_CLOSING_REQUEST_REQUIRED');

    // Avançar pedido até entrega com PIN válido
    await sqliteOperationsStorage.updateOrderStatus({
      kioskId,
      orderId: order.id,
      newStatus: 'Aceite · Preparando',
    });
    await sqliteOperationsStorage.updateOrderStatus({
      kioskId,
      orderId: order.id,
      newStatus: 'Pronto para Entrega',
    });
    await sqliteOperationsStorage.confirmOrderReceipt({
      kioskId,
      umbrellaNumber: 2,
      orderId: order.id,
      pin: order.deliveryPin!,
      confirmedByAttendantId: ownerOp.id,
      confirmedByAttendantName: ownerOp.name,
    });

    // Pedido entregue mas não pago ainda não pode ser liberado (400)
    const unpaidReleaseRes = await fetch(`${apiBase}/comandas/release`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ kioskId, umbrellaNumber: 2 }),
    });
    assert.equal(unpaidReleaseRes.status, 400, 'Consumo entregue não pago deve bloquear liberação');

    // Fechamento legítimo via POS + liberação oficial
    await sqliteOperationsStorage.requestBillClosing({
      kioskId,
      umbrellaNumber: 2,
      tipIncluded: false,
      peopleCount: 2,
      paymentMethod: 'card_100',
    });

    const finalizeOkRes = await fetch(`${apiBase}/comandas/finalize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        paymentEntries: [{ modality: 'pix', amount: 45 }],
        posAmountReceived: 45,
        subtotal: 45,
        tipAmount: 0,
        totalAmount: 45,
      }),
    });
    assert.equal(finalizeOkRes.status, 200);

    const releaseOkRes = await fetch(`${apiBase}/comandas/release`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ kioskId, umbrellaNumber: 2 }),
    });
    assert.equal(releaseOkRes.status, 200);

    const persistedKiosk = await sqliteOperationsStorage.getKiosk(kioskId);
    assert.ok(persistedKiosk);
    assert.equal(
      persistedKiosk.umbrellas.find((u) => u.umbrellaNumber === 2)?.status,
      'Livre',
      'Guarda-sol fica Livre apenas após fluxo oficial de fechamento e liberação'
    );
    const sqliteDailySummary = await sqliteOperationsStorage.getDailyClosingSummary(kioskId);
    assert.equal(sqliteDailySummary.daySalesCount, 1, 'Venda concluída deve permanecer persistida no caixa');
    assert.equal(sqliteDailySummary.daySalesSubtotal, 45);
    assert.equal(sqliteDailySummary.dayCommissionDue, 0.9);

    // ------------------------------------------------------------------------
    // 3. PostgreSQL (PGlite): Mesmas regras de integridade e preservação de histórico
    // ------------------------------------------------------------------------
    console.log('3. Validando regras de fechamento e preservação de histórico no PostgreSQL (PGlite)...');

    await runPendingMigrations(pgHandle.pool);
    const pgStorage = new PostgresOperationsStorage(pgHandle.pool);
    await pgStorage.createKiosk!({
      id: 'kiosk-pg-zerar-1',
      code: 'KPZ1',
      name: 'Quiosque PG Atlântico',
      beach: 'Copacabana',
      address: 'Av. Atlântica, 500',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 3222-1100',
      email: 'pg@quiosque.test',
      region: 'Sudeste',
      totalUmbrellas: 3,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 20,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      managerName: 'Fernanda Costa',
      managerPin: '4321',
      rating: 5,
      status: 'ativo',
      menu: [],
      umbrellas: [1, 2, 3].map((n) => ({
        umbrellaNumber: n,
        qrCodeHash: `QR-kiosk-pg-zerar-1-${n}`,
        status: 'Livre',
        customerName: '',
        customerPhone: '',
        securityCode: '',
        locationEnabled: true,
        coordinates: 'Orla',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 120,
        checkInTime: '',
      })),
      orders: [],
      attendants: [],
    });

    const pgMenuItem = await pgStorage.addMenuItem('kiosk-pg-zerar-1', {
      name: 'Água Mineral',
      price: 10,
      category: 'Bebidas',
      inStock: true,
      description: 'Água 500ml',
      prepTimeMinutes: 2,
    });

    await pgStorage.openComandaAtomic({
      kioskId: 'kiosk-pg-zerar-1',
      umbrellaNumber: 1,
      customerName: 'Beatriz Lima',
      customerPhone: '(21) 99988-7766',
      securityCode: '4321',
      peopleCount: 2,
      limitMode: 'per_person',
      spendingLimit: 100,
      registeredDeviceId: 'dev-pg-client-1',
    });

    const { order: pgOrder } = await pgStorage.placeOrder({
      kioskId: 'kiosk-pg-zerar-1',
      umbrellaNumber: 1,
      menuItemId: pgMenuItem.id,
      quantity: 2,
      orderedVia: 'Teclado',
    });

    await assert.rejects(
      () => pgStorage.releaseUmbrella({ kioskId: 'kiosk-pg-zerar-1', umbrellaNumber: 1 }),
      /pedidos pendentes/
    );

    await pgStorage.updateOrderStatus({
      kioskId: 'kiosk-pg-zerar-1',
      orderId: pgOrder.id,
      newStatus: 'Aceite · Preparando',
    });
    await pgStorage.updateOrderStatus({
      kioskId: 'kiosk-pg-zerar-1',
      orderId: pgOrder.id,
      newStatus: 'Pronto para Entrega',
    });
    await pgStorage.confirmOrderReceipt({
      kioskId: 'kiosk-pg-zerar-1',
      umbrellaNumber: 1,
      orderId: pgOrder.id,
      pin: pgOrder.deliveryPin!,
      confirmedByAttendantId: 'op_pg',
      confirmedByAttendantName: 'Fernanda Costa',
    });

    await pgStorage.requestBillClosing({
      kioskId: 'kiosk-pg-zerar-1',
      umbrellaNumber: 1,
      tipIncluded: false,
      peopleCount: 2,
      paymentMethod: 'card_100',
    });

    await pgStorage.finalizeBillClosing({
      kioskId: 'kiosk-pg-zerar-1',
      umbrellaNumber: 1,
      paymentEntries: [{ modality: 'debito', amount: 20 }],
      posAmountReceived: 20,
      closedByAttendantId: 'op_pg',
      closedByAttendantName: 'Fernanda Costa',
    });

    const pgReleased = await pgStorage.releaseUmbrella({ kioskId: 'kiosk-pg-zerar-1', umbrellaNumber: 1 });
    assert.equal(pgReleased.status, 'Livre');

    const pgDailySummary = await pgStorage.getDailyClosingSummary('kiosk-pg-zerar-1');
    assert.equal(pgDailySummary.daySalesCount, 1, 'PostgreSQL deve preservar venda concluída e comissão');
    assert.equal(pgDailySummary.daySalesSubtotal, 20);
    assert.equal(pgDailySummary.dayCommissionDue, 0.4);

    console.log('\n✅ TODOS OS TESTES DE REMOÇÃO DE "ZERAR COMANDAS" PASSARAM!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pgHandle.cleanup();
    await sqliteOperationsStorage.close();
  }
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes:', err);
  process.exit(1);
});
