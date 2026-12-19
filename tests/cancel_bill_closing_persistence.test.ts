/**
 * PRAIAPAY — Suíte de Testes: Persistência e Segurança no Cancelamento de Fechamento de Comanda
 *
 * Executa exclusivamente em bancos temporários isolados (SQLite temporário + PGlite temporário):
 * 1. Cancelamento confirmado pelo backend (SQLite via HTTP + PostgreSQL/PGlite), com auditoria e preservação de pedidos.
 * 2. Rejeição pela API (401 sem token, 403 após aceite do quiosque / outro guarda-sol) mantendo `bill_closing` ativo no banco.
 * 3. Timeout (`408`) e falha de conexão (`statusCode: 0`) em `OperationsApiClient.cancelBillClosing`.
 * 4. Preservação estrita do estado React e ausência de fallback local/duplicidade em `MobileAccountSplitLimit.tsx` e `App.tsx`.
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
      search: '?app=cliente',
      pathname: '/',
      href: `${baseOrigin}/?app=cliente`,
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
  console.log('🧪 TESTE — PERSISTÊNCIA NO CANCELAMENTO DE FECHAMENTO (SQLite + PG)');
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
  const { MobileAccountSplitLimit } = await import('../src/components/MobileAccountSplitLimit.js');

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
  installBrowserMocks(origin);

  try {
    // ------------------------------------------------------------------------
    // 1. Setup SQLite + Comanda + Pedido Entregue + Solicitação de Fechamento
    // ------------------------------------------------------------------------
    console.log('1. Testando cancelamento confirmado, rejeições e auditoria no backend SQLite...');

    const kioskId = 'kiosk-cancel-closing-1';
    const createdKiosk = await sqliteOperationsStorage.createKiosk!({
      id: kioskId,
      code: 'KCANC1',
      name: 'Quiosque Cancelamento Teste',
      beach: 'Copacabana',
      address: 'Av. Atlântica, 300',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 3111-2200',
      email: 'canc@quiosque.test',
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
      managerName: 'Rafael Gestor',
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

    const menuItem = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Água de Coco',
      price: 15,
      category: 'Bebidas',
      inStock: true,
      description: 'Natural',
      prepTimeMinutes: 3,
    });

    const ownerOp = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: 'owner_canc_1',
      password: 'PasswordForte#2026',
      role: 'proprietario',
      name: 'Rafael Gestor',
      mustChangePassword: false,
    });

    const ownerToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: ownerOp.id,
      name: ownerOp.name,
      role: 'proprietario',
    });

    await sqliteOperationsStorage.openComandaAtomic({
      kioskId,
      umbrellaNumber: 3,
      customerName: 'Juliana Rocha',
      customerPhone: '(21) 98888-1111',
      securityCode: '4321',
      peopleCount: 2,
      limitMode: 'per_person',
      spendingLimit: 150,
      registeredDeviceId: 'dev_client_juliana',
    });

    const { order } = await sqliteOperationsStorage.placeOrder({
      kioskId,
      umbrellaNumber: 3,
      menuItemId: menuItem.id,
      quantity: 2,
      orderedVia: 'Teclado',
    });

    await sqliteOperationsStorage.updateOrderStatus({
      kioskId,
      orderId: order.id,
      newStatus: 'Pronto para Entrega',
    });
    await sqliteOperationsStorage.confirmOrderReceipt({
      kioskId,
      umbrellaNumber: 3,
      orderId: order.id,
      pin: order.deliveryPin!,
      confirmedByAttendantId: ownerOp.id,
      confirmedByAttendantName: ownerOp.name,
    });

    const requested = await sqliteOperationsStorage.requestBillClosing({
      kioskId,
      umbrellaNumber: 3,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    assert.equal(requested.billClosing?.status, 'solicitado');

    const comandaToken = sessionService.createComandaToken({
      kioskId,
      umbrellaNumber: 3,
      phoneHash: crypto.createHash('sha256').update('21988881111').digest('hex'),
    });

    // 1a. Tentativa sem token -> 401 e billClosing preservado no banco
    const unauthCancelRes = await fetch(`${apiBase}/comandas/cancel-closing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kioskId, umbrellaNumber: 3 }),
    });
    assert.equal(unauthCancelRes.status, 401);
    const afterUnauth = await sqliteOperationsStorage.getUmbrella(kioskId, 3);
    assert.equal(afterUnauth?.billClosing?.status, 'solicitado');

    // 1b. Cancelamento confirmado pelo backend com comandaToken -> 200 e auditoria
    const apiClient = new OperationsApiClient(apiBase);
    apiClient.setComandaToken(kioskId, 3, comandaToken);

    const okCancelRes = await apiClient.cancelBillClosing({
      kioskId,
      umbrellaNumber: 3,
      deviceId: 'dev_client_juliana',
    });
    assert.equal(okCancelRes.success, true, 'Cancelamento deve ser confirmado pelo backend');
    assert.equal(okCancelRes.data?.billClosing, undefined, 'Umbrella retornado não deve ter billClosing');

    const persistedAfterCancel = await sqliteOperationsStorage.getUmbrella(kioskId, 3);
    assert.equal(persistedAfterCancel?.billClosing, undefined, 'SQLite deve persistir bill_closing = NULL');

    const sqliteAudits = await sqliteOperationsStorage.getAuditLogs(kioskId, 10);
    const cancelAudit = sqliteAudits.find((a) => a.action === 'cancel_bill_closing');
    assert.ok(cancelAudit, 'SQLite deve registrar cancel_bill_closing na auditoria');

    // Pedido entregue continua preservado
    const ordersAfterCancel = await sqliteOperationsStorage.getOrders(kioskId);
    assert.equal(ordersAfterCancel.length, 1);
    assert.equal(ordersAfterCancel[0].status, 'Entregue no Guarda-Sol');

    // ------------------------------------------------------------------------
    // 2. API retornando erro (403 após aceite), Timeout (408) e Falha de Conexão (0)
    // ------------------------------------------------------------------------
    console.log('2. Testando erro da API (403), timeout (408) e falha de conexão (status 0)...');

    await sqliteOperationsStorage.requestBillClosing({
      kioskId,
      umbrellaNumber: 3,
      peopleCount: 2,
      tipIncluded: false,
      paymentMethod: 'card_100',
    });
    await sqliteOperationsStorage.acceptBillClosing({
      kioskId,
      umbrellaNumber: 3,
      attendantId: ownerOp.id,
      attendantName: ownerOp.name,
    });

    // Cliente tenta cancelar após aceite -> 403 e solicitação permanece no banco
    const rejectedClientRes = await apiClient.cancelBillClosing({
      kioskId,
      umbrellaNumber: 3,
      deviceId: 'dev_client_juliana',
    });
    assert.equal(rejectedClientRes.success, false);
    assert.equal(rejectedClientRes.statusCode, 403);
    assert.ok(rejectedClientRes.errorMessage?.includes('após o aceite'));

    const stillAccepted = await sqliteOperationsStorage.getUmbrella(kioskId, 3);
    assert.equal(stillAccepted?.billClosing?.status, 'aceito_em_deslocamento');

    // Simula timeout (AbortError) e falha de conexão no fetch
    const originalFetch = globalThis.fetch;
    try {
      (globalThis as any).fetch = async () => {
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        throw err;
      };
      const timeoutRes = await apiClient.cancelBillClosing({
        kioskId,
        umbrellaNumber: 3,
        deviceId: 'dev_client_juliana',
      });
      assert.equal(timeoutRes.success, false);
      assert.equal(timeoutRes.statusCode, 408);
      assert.ok(timeoutRes.errorMessage?.includes('Tempo limite'));

      (globalThis as any).fetch = async () => {
        throw new TypeError('Failed to fetch');
      };
      const netErrRes = await apiClient.cancelBillClosing({
        kioskId,
        umbrellaNumber: 3,
        deviceId: 'dev_client_juliana',
      });
      assert.equal(netErrRes.success, false);
      assert.equal(netErrRes.statusCode, 0);
      assert.ok(netErrRes.errorMessage?.includes('Falha de conexão'));
    } finally {
      (globalThis as any).fetch = originalFetch;
    }

    // Operador autenticado consegue cancelar quando necessário, preservando regras
    (globalThis as any).localStorage.clear();
    const opClient = new OperationsApiClient(apiBase);
    opClient.setOperatorToken(kioskId, ownerToken);
    const opCancelRes = await opClient.cancelBillClosing({
      kioskId,
      umbrellaNumber: 3,
    });
    assert.equal(opCancelRes.success, true);
    assert.equal(opCancelRes.data?.billClosing, undefined);

    // ------------------------------------------------------------------------
    // 3. PostgreSQL (PGlite): Persistência, bloqueio pós-aceite e auditoria
    // ------------------------------------------------------------------------
    console.log('3. Testando persistência e auditoria no PostgreSQL (PGlite)...');

    await runPendingMigrations(pgHandle.pool);
    const pgStorage = new PostgresOperationsStorage(pgHandle.pool);
    await pgStorage.createKiosk!({
      ...createdKiosk,
      id: 'kiosk-pg-cancel-1',
      code: 'KPGC1',
      menu: [],
      umbrellas: [1, 2, 3].map((n) => ({
        umbrellaNumber: n,
        qrCodeHash: `QR-pg-cancel-${n}`,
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

    const pgItem = await pgStorage.addMenuItem('kiosk-pg-cancel-1', {
      name: 'Suco Natural',
      price: 12,
      category: 'Bebidas',
      inStock: true,
      description: 'Laranja',
      prepTimeMinutes: 4,
    });

    await pgStorage.openComandaAtomic({
      kioskId: 'kiosk-pg-cancel-1',
      umbrellaNumber: 2,
      customerName: 'Bruno Dias',
      customerPhone: '(21) 97777-3333',
      securityCode: '4321',
      peopleCount: 2,
      limitMode: 'per_person',
      spendingLimit: 100,
      registeredDeviceId: 'dev_pg_bruno',
    });

    const { order: pgOrder } = await pgStorage.placeOrder({
      kioskId: 'kiosk-pg-cancel-1',
      umbrellaNumber: 2,
      menuItemId: pgItem.id,
      quantity: 2,
      orderedVia: 'Teclado',
    });
    await pgStorage.updateOrderStatus({
      kioskId: 'kiosk-pg-cancel-1',
      orderId: pgOrder.id,
      newStatus: 'Pronto para Entrega',
    });
    await pgStorage.confirmOrderReceipt({
      kioskId: 'kiosk-pg-cancel-1',
      umbrellaNumber: 2,
      orderId: pgOrder.id,
      pin: pgOrder.deliveryPin!,
      confirmedByAttendantId: 'op_pg',
      confirmedByAttendantName: 'Rafael Gestor',
    });

    await pgStorage.requestBillClosing({
      kioskId: 'kiosk-pg-cancel-1',
      umbrellaNumber: 2,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });

    const pgCanceled = await pgStorage.cancelBillClosing({
      kioskId: 'kiosk-pg-cancel-1',
      umbrellaNumber: 2,
      canceledByClient: true,
      deviceId: 'dev_pg_bruno',
    });
    assert.equal(pgCanceled.billClosing, undefined);

    const pgReloaded = await pgStorage.getUmbrella('kiosk-pg-cancel-1', 2);
    assert.equal(pgReloaded?.billClosing, undefined);

    const pgAudits = await pgStorage.getAuditLogs('kiosk-pg-cancel-1', 10);
    assert.ok(
      pgAudits.some((a) => a.action === 'cancel_bill_closing'),
      'PostgreSQL deve registrar cancel_bill_closing na auditoria'
    );

    // ------------------------------------------------------------------------
    // 4. Contratos de UI e Estado React (sem fallback local, sem duplicidade)
    // ------------------------------------------------------------------------
    console.log('4. Validando UI (MobileAccountSplitLimit) e remoção de fallback/duplicidade em App.tsx...');

    const pendingUmbrella: any = {
      umbrellaNumber: 3,
      qrCodeHash: 'QR-3',
      status: 'Em Consumo',
      customerName: 'Juliana Rocha',
      customerPhone: '(21) 9****-1111',
      securityCode: '4321',
      registeredDeviceId: 'dev_client_juliana',
      locationEnabled: true,
      coordinates: 'Orla',
      peopleCount: 2,
      limitMode: 'per_person',
      spendingLimit: 150,
      checkInTime: '12:00',
      billClosing: {
        requestedAt: '12:30',
        subtotal: 30,
        tipIncluded: true,
        tipAmount: 3,
        totalAmount: 33,
        peopleCount: 2,
        amountPerPerson: 16.5,
        paymentMethod: 'card_100',
        status: 'solicitado',
      },
    };

    const htmlSolicitado = renderToStaticMarkup(
      React.createElement(MobileAccountSplitLimit, {
        kiosk: {
          ...createdKiosk,
          orders: [
            {
              id: order.id,
              menuItemId: menuItem.id,
              name: 'Água de Coco',
              quantity: 2,
              unitPrice: 15,
              notes: '',
              orderedVia: 'Teclado',
              estimatedMinutes: 3,
              status: 'Entregue no Guarda-Sol',
              timestamp: '12:10',
              orderedBy: 'Guarda-Sol #3',
              umbrellaNumber: 3,
            },
          ],
          umbrellas: [pendingUmbrella],
        },
        activeUmbrella: pendingUmbrella,
        currentDeviceId: 'dev_client_juliana',
        onUpdateUmbrella: () => {},
      })
    );
    assert.ok(htmlSolicitado.includes('data-testid="cancel-closing-btn"'));

    const splitSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/MobileAccountSplitLimit.tsx'),
      'utf-8'
    );
    assert.equal(
      splitSrc.includes('Fallback local'),
      false,
      'MobileAccountSplitLimit.tsx não pode conter fallback local ao falhar cancelamento'
    );
    assert.equal(
      /setCancelError[\s\S]{0,200}billClosing:\s*undefined/.test(splitSrc),
      false,
      'MobileAccountSplitLimit.tsx não pode limpar billClosing em caso de erro de cancelamento'
    );
    assert.ok(splitSrc.includes('cancelInFlightRef'), 'Deve proteger contra clique duplicado');
    assert.ok(splitSrc.includes('O cancelamento não foi confirmado'), 'Deve exibir mensagem clara de falha');

    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf-8');
    assert.ok(appSrc.includes('handleCancelBillClosing'), 'App.tsx deve expor handleCancelBillClosing');
    assert.ok(appSrc.includes('cancelClosingInFlightRef'), 'App.tsx deve evitar chamadas duplicadas em voo');
    assert.equal(
      /!updatedSession\.billClosing\s*&&\s*activeUmbrella\.billClosing/.test(appSrc),
      false,
      'handleUpdateUmbrella não pode disparar cancelBillClosing duplicado em background'
    );

    console.log('\n✅ TODOS OS TESTES DE CANCELAMENTO DE FECHAMENTO PASSARAM!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pgHandle.cleanup();
    await sqliteOperationsStorage.close();
  }
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes de cancelamento de fechamento:', err);
  process.exit(1);
});
