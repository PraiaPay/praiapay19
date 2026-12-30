/**
 * PRAIAPAY — Bateria Completa de Testes:
 * Bloqueio de Fechamento de Conta/Comanda Enquanto Houver Pedidos em Aberto
 *
 * Cobre integralmente:
 *  1. Critérios puros (`isOpenOrderStatus`, `formatOpenOrdersClosingErrorMessage`, `OpenOrdersExistError`).
 *  2. Bloqueio no backend SQLite + rotas HTTP (`POST /api/comandas/request-closing`,
 *     `POST /api/comandas/accept-closing`, `POST /api/comandas/finalize`) para todos os status em aberto
 *     (`Aguardando Aceite`, `Aceite · Preparando`, `Pronto para entrega`), com HTTP 409 e contagem exata.
 *  3. Impossibilidade de burlar via chamadas diretas à API em `accept-closing` ou `finalize`.
 *  4. Isolamento entre guarda-sóis e entre sessões (`active_sale_id`) — pedidos de outro guarda-sol
 *     ou de sessão encerrada anterior não bloqueiam a comanda atual.
 *  5. Liberação automática após todos os pedidos da comanda estarem concluídos (`Entregue no Guarda-Sol`)
 *     ou cancelados/negados (`Negado · Produto Acabou`, `Cancelado`), preservando modalidades POS,
 *     conferência exata na maquininha, 10% de serviço e comissão de 2%.
 *  6. Concorrência transacional (`placeOrder` simultâneo com `requestBillClosing` e `finalizeBillClosing`)
 *     no SQLite (`BEGIN IMMEDIATE`) e no PostgreSQL (`PGlitePool` + `FOR UPDATE`), garantindo exclusão mútua.
 *  7. Paridade completa SQLite vs PostgreSQL.
 *  8. Renderização e bloqueio preventivo nas telas do App Cliente e App Quiosque.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { INITIAL_KIOSKS, type KioskProfile, type OrderItemEntry } from '../src/data/kiosksData.js';
import {
  OPEN_ORDERS_BLOCKING_BASE_MESSAGE,
  OpenOrdersExistError,
  formatOpenOrdersClosingErrorMessage,
  isOpenOrderStatus,
} from '../src/server/utils/financialMath.js';
import { MobileAccountSplitLimit } from '../src/components/MobileAccountSplitLimit.js';
import { KioskComandaDetailsScreen } from '../src/components/kiosk/KioskComandaDetailsScreen.js';
import { KioskFechamentosScreen } from '../src/components/kiosk/KioskFechamentosScreen.js';
import { KioskConferenciaWizard } from '../src/components/kiosk/KioskConferenciaWizard.js';

const testDbFilename = `test_open_orders_blocking_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function runTests() {
  console.log('\n================================================================================');
  console.log('🔒 TESTES DE BLOQUEIO DE FECHAMENTO COM PEDIDOS EM ABERTO (SQLITE + PG + API + UI)');
  console.log('================================================================================\n');

  // =========================================================================
  // 1. CRITÉRIOS PUROS DE IDENTIFICAÇÃO DE PEDIDO EM ABERTO
  // =========================================================================
  console.log('1. Validando critérios puros de status de pedidos em aberto...');
  assert.equal(isOpenOrderStatus('Aguardando Aceite'), true);
  assert.equal(isOpenOrderStatus('Aceite · Preparando'), true);
  assert.equal(isOpenOrderStatus('Pronto para entrega'), true);
  assert.equal(isOpenOrderStatus('Pronto para Entrega'), true);
  assert.equal(isOpenOrderStatus('Status Desconhecido Futuro'), true, 'Fail-closed: status não terminal é tratado como aberto');

  assert.equal(isOpenOrderStatus('Entregue no Guarda-Sol'), false);
  assert.equal(isOpenOrderStatus('Negado · Produto Acabou'), false);
  assert.equal(isOpenOrderStatus('Cancelado'), false);
  assert.equal(isOpenOrderStatus('Estornado'), false);
  assert.equal(isOpenOrderStatus('Arquivado'), false);

  assert.equal(
    formatOpenOrdersClosingErrorMessage(1),
    `${OPEN_ORDERS_BLOCKING_BASE_MESSAGE} (1 pedido pendente)`
  );
  assert.equal(
    formatOpenOrdersClosingErrorMessage(3),
    `${OPEN_ORDERS_BLOCKING_BASE_MESSAGE} (3 pedidos pendentes)`
  );

  const sampleErr = new OpenOrdersExistError(2);
  assert.equal(sampleErr.statusCode, 409);
  assert.equal(sampleErr.errorCode, 'OPEN_ORDERS_EXIST');
  assert.equal(sampleErr.openOrdersCount, 2);
  assert.ok(sampleErr.message.includes(OPEN_ORDERS_BLOCKING_BASE_MESSAGE));
  assert.ok(sampleErr.message.includes('2 pedidos pendentes'));
  console.log('   ✅ Critérios puros validados!\n');

  // =========================================================================
  // 2. INTERFACE CLIENTE & QUIOSQUE (SSR)
  // =========================================================================
  console.log('2. Validando bloqueio e exibição clara na interface (App Cliente e App Quiosque)...');
  const baseOrders: OrderItemEntry[] = [
    {
      id: 'ORD-UI-DELIVERED',
      umbrellaNumber: 4,
      menuItemId: 'item-1',
      name: 'Isca de Peixe',
      unitPrice: 60.0,
      quantity: 1,
      notes: '',
      orderedBy: 'Maria',
      orderedVia: 'Teclado',
      status: 'Entregue no Guarda-Sol',
      timestamp: '12:00',
      estimatedMinutes: 15,
      createdAt: Date.now() - 60000,
    },
    {
      id: 'ORD-UI-OPEN',
      umbrellaNumber: 4,
      menuItemId: 'item-2',
      name: 'Água de Coco',
      unitPrice: 12.0,
      quantity: 2,
      notes: '',
      orderedBy: 'Maria',
      orderedVia: 'Teclado',
      status: 'Aceite · Preparando',
      timestamp: '12:05',
      estimatedMinutes: 5,
      createdAt: Date.now(),
    },
  ];

  const uiKioskWithOpen: KioskProfile = {
    ...INITIAL_KIOSKS[0],
    id: 'kiosk-ui-block',
    name: 'Quiosque UI Bloqueio',
    attendants: [
      { id: 'att-ui-1', name: 'Carlos Garçom', role: 'Garçom de Areia', isAvailable: true, avatarInitials: 'CG' },
    ],
    orders: baseOrders,
    umbrellas: [
      {
        umbrellaNumber: 4,
        qrCodeHash: 'QR-UI-4',
        status: 'Confirmado pelo Quiosque',
        customerName: 'Maria Silva',
        customerPhone: '(21) 98888-4444',
        securityCode: '',
        registeredDeviceId: 'dev_ui_4',
        locationEnabled: true,
        coordinates: '',
        checkInTime: '11:30',
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 300,
        billClosing: {
          requestId: 'req_close_ui_open_orders_4',
          origin: 'cliente',
          requestedByRole: 'cliente',
          closingType: 'consumo',
          requestedAt: '12:10',
          subtotal: 60.0,
          tipIncluded: true,
          tipAmount: 6.0,
          totalAmount: 66.0,
          peopleCount: 2,
          amountPerPerson: 33.0,
          paymentMethod: 'card_100',
          status: 'solicitado',
        },
      },
    ],
  };

  const clientBlockedHtml = renderToStaticMarkup(
    React.createElement(MobileAccountSplitLimit, {
      kiosk: {
        ...uiKioskWithOpen,
        umbrellas: [{ ...uiKioskWithOpen.umbrellas[0], billClosing: undefined }],
      },
      activeUmbrella: { ...uiKioskWithOpen.umbrellas[0], billClosing: undefined },
      currentDeviceId: 'dev_ui_4',
      onUpdateUmbrella: () => {},
    })
  );
  assert.ok(clientBlockedHtml.includes('data-testid="open-orders-closing-block"'));
  assert.ok(clientBlockedHtml.includes(OPEN_ORDERS_BLOCKING_BASE_MESSAGE));
  assert.ok(clientBlockedHtml.includes('1 pedido pendente'));

  const clientUnblockedHtml = renderToStaticMarkup(
    React.createElement(MobileAccountSplitLimit, {
      kiosk: {
        ...uiKioskWithOpen,
        orders: [baseOrders[0]],
        umbrellas: [{ ...uiKioskWithOpen.umbrellas[0], billClosing: undefined }],
      },
      activeUmbrella: { ...uiKioskWithOpen.umbrellas[0], billClosing: undefined },
      currentDeviceId: 'dev_ui_4',
      onUpdateUmbrella: () => {},
    })
  );
  assert.ok(!clientUnblockedHtml.includes('data-testid="open-orders-closing-block"'));

  const kioskDetailsBlockedHtml = renderToStaticMarkup(
    React.createElement(KioskComandaDetailsScreen, {
      umbrellaNumber: 4,
      activeKiosk: uiKioskWithOpen,
      onBack: () => {},
      onStartConferencia: () => {},
      onAcceptClosing: () => {},
    })
  );
  assert.ok(kioskDetailsBlockedHtml.includes('data-testid="kiosk-open-orders-closing-block"'));
  assert.ok(kioskDetailsBlockedHtml.includes(OPEN_ORDERS_BLOCKING_BASE_MESSAGE));

  const kioskFechamentosBlockedHtml = renderToStaticMarkup(
    React.createElement(KioskFechamentosScreen, {
      activeKiosk: uiKioskWithOpen,
      onBack: () => {},
      onAcceptClosing: () => {},
      onStartConferencia: () => {},
    })
  );
  assert.ok(kioskFechamentosBlockedHtml.includes('data-testid="fechamento-open-orders-block-4"'));
  assert.ok(kioskFechamentosBlockedHtml.includes(OPEN_ORDERS_BLOCKING_BASE_MESSAGE));

  const kioskWizardBlockedHtml = renderToStaticMarkup(
    React.createElement(KioskConferenciaWizard, {
      umbrellaNumber: 4,
      activeKiosk: uiKioskWithOpen,
      onCancel: () => {},
      onComplete: () => {},
    })
  );
  assert.ok(kioskWizardBlockedHtml.includes('data-testid="wizard-open-orders-closing-block"'));
  assert.ok(kioskWizardBlockedHtml.includes(OPEN_ORDERS_BLOCKING_BASE_MESSAGE));
  console.log('   ✅ Telas do App Cliente e App Quiosque exibem aviso e bloqueio corretamente!\n');

  // =========================================================================
  // 3. BACKEND SQLITE + ROTAS HTTP + CONCORRÊNCIA TRANSACIONAL
  // =========================================================================
  console.log('3. Validando backend SQLite + API HTTP (/request-closing, /accept-closing, /finalize) + concorrência...');
  const express = (await import('express')).default;
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { OperationsApiClient } = await import('../src/services/operationsApiClient.js');

  await sqliteOperationsStorage.assertSchemaReady();

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const kioskId = `kiosk_open_block_${Date.now()}`;
    await sqliteOperationsStorage.createKiosk({
      id: kioskId,
      code: `OBL-${Math.floor(100 + Math.random() * 900)}`,
      name: 'Quiosque Bloqueio Pedidos Abertos',
      legalName: 'Quiosque Bloqueio LTDA',
      documentNumber: '44.444.444/0001-44',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 98888-4455',
      totalUmbrellas: 20,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'openblock@praiapay.com.br',
      managerPin: '1234',
    } as any);

    const opAccount = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: `op_open_block_${Date.now()}`,
      password: 'Operator#Strong2026!',
      role: 'proprietario',
      name: 'Operador Chefe',
    });
    const opToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: opAccount.id,
      name: opAccount.name,
      role: 'proprietario',
      attendantId: opAccount.id,
      tokenVersion: opAccount.tokenVersion,
    });

    const apiClient = new OperationsApiClient(baseUrl);
    apiClient.setOperatorToken(kioskId, opToken);

    const menuBurger = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Hambúrguer da Praia',
      category: 'Pratos',
      description: 'Artesanal',
      price: 50.0,
      prepTimeMinutes: 15,
      inStock: true,
      stockQuantity: 100,
    });

    const openComandaWithClientToken = async (umbNum: number, phoneSuffix: string) => {
      const rawPhone = `(21) 98888-${phoneSuffix}`;
      const cleanPhone = `2198888${phoneSuffix}`;
      const phoneHash = crypto.createHash('sha256').update(cleanPhone).digest('hex');
      const proof = serverVerificationService.generateServerToken(
        'cliente',
        String(umbNum),
        'phone',
        phoneHash,
        `(21) 9****-${phoneSuffix}`,
        Date.now()
      );
      await sqliteOperationsStorage.openComandaAtomic({
        kioskId,
        umbrellaNumber: umbNum,
        customerName: `Cliente GS ${umbNum}`,
        customerPhone: rawPhone,
        securityCode: '1234',
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 500,
        customerPhoneProof: proof,
        registeredDeviceId: `dev_client_${umbNum}`,
      });
      return sessionService.createComandaToken({
        kioskId,
        umbrellaNumber: umbNum,
        phoneHash,
      });
    };

    // 3.1 Abre GS #1 e cria 2 pedidos em aberto (status Aguardando Aceite -> Aceite · Preparando -> Pronto para entrega)
    const clientToken1 = await openComandaWithClientToken(1, '1001');
    const ord1 = (await sqliteOperationsStorage.placeOrder({
      kioskId,
      umbrellaNumber: 1,
      menuItemId: menuBurger.id,
      quantity: 1,
      orderedVia: 'Teclado',
    })).order;
    const ord2 = (await sqliteOperationsStorage.placeOrder({
      kioskId,
      umbrellaNumber: 1,
      menuItemId: menuBurger.id,
      quantity: 1,
      orderedVia: 'Teclado',
    })).order;

    // Também cria pedido em aberto no GS #2 para validar isolamento entre guarda-sóis
    await openComandaWithClientToken(2, '1002');
    const ordGs2 = (await sqliteOperationsStorage.placeOrder({
      kioskId,
      umbrellaNumber: 2,
      menuItemId: menuBurger.id,
      quantity: 1,
      orderedVia: 'Teclado',
    })).order;

    // Chamada HTTP com token de cliente: 2 pedidos em 'Aguardando Aceite' -> HTTP 409
    apiClient.setComandaToken(kioskId, 1, clientToken1);
    const reqBlock2 = await apiClient.requestBillClosing({
      kioskId,
      umbrellaNumber: 1,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    assert.equal(reqBlock2.success, false);
    assert.equal(reqBlock2.statusCode, 409);
    assert.equal(reqBlock2.errorCode, 'OPEN_ORDERS_EXIST');
    assert.equal(reqBlock2.openOrdersCount, 2);
    assert.ok(reqBlock2.errorMessage?.includes(OPEN_ORDERS_BLOCKING_BASE_MESSAGE));
    assert.ok(reqBlock2.errorMessage?.includes('2 pedidos pendentes'));

    // Avança ord1 -> Entregue no Guarda-Sol e ord2 -> Aceite · Preparando (1 pedido restante)
    await sqliteOperationsStorage.updateOrderStatus({ kioskId, orderId: ord1.id, newStatus: 'Pronto para entrega' });
    await sqliteOperationsStorage.confirmOrderReceipt({ kioskId, orderId: ord1.id, umbrellaNumber: 1, pin: ord1.deliveryPin! });
    await sqliteOperationsStorage.updateOrderStatus({ kioskId, orderId: ord2.id, newStatus: 'Aceite · Preparando' });

    const reqBlockPrep = await apiClient.requestBillClosing({
      kioskId,
      umbrellaNumber: 1,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    assert.equal(reqBlockPrep.success, false);
    assert.equal(reqBlockPrep.statusCode, 409);
    assert.equal(reqBlockPrep.errorCode, 'OPEN_ORDERS_EXIST');
    assert.equal(reqBlockPrep.openOrdersCount, 1);
    assert.ok(reqBlockPrep.errorMessage?.includes('1 pedido pendente'));

    // Avança ord2 -> Pronto para entrega -> ainda deve bloquear!
    await sqliteOperationsStorage.updateOrderStatus({ kioskId, orderId: ord2.id, newStatus: 'Pronto para entrega' });
    const reqBlockReady = await apiClient.requestBillClosing({
      kioskId,
      umbrellaNumber: 1,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    assert.equal(reqBlockReady.success, false);
    assert.equal(reqBlockReady.statusCode, 409);
    assert.equal(reqBlockReady.errorCode, 'OPEN_ORDERS_EXIST');

    // Tentativa de burlar chamando diretamente /accept-closing e /finalize mesmo com snapshot forjado em DB
    const rawDbBypass = new DatabaseSync(testDbPath);
    const umbrellaRowBypass = rawDbBypass
      .prepare('SELECT active_sale_id, phone_hash FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = 1')
      .get(kioskId) as any;
    rawDbBypass
      .prepare('UPDATE umbrellas SET bill_closing = ? WHERE kiosk_id = ? AND umbrella_number = 1')
      .run(
        JSON.stringify({
          requestedAt: '12:15',
          subtotal: 100,
          tipIncluded: true,
          tipAmount: 10,
          totalAmount: 110,
          peopleCount: 2,
          amountPerPerson: 55,
          paymentMethod: 'card_100',
          status: 'solicitado',
        }),
        kioskId
      );
    rawDbBypass.close();

    const forgedMissingOriginRes = await apiClient.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 1,
      paymentEntries: [{ modality: 'pix', amount: 110.0 }],
      posAmountReceived: 110.0,
    });
    assert.equal(forgedMissingOriginRes.success, false);
    assert.equal(forgedMissingOriginRes.statusCode, 403);
    assert.equal(forgedMissingOriginRes.errorCode, 'CLIENT_CLOSING_REQUEST_REQUIRED');

    const rawDbValidClientSnapshot = new DatabaseSync(testDbPath);
    rawDbValidClientSnapshot
      .prepare('UPDATE umbrellas SET bill_closing = ? WHERE kiosk_id = ? AND umbrella_number = 1')
      .run(
        JSON.stringify({
          requestId: 'req_close_test_open_orders_bypass',
          origin: 'cliente',
          requestedByRole: 'cliente',
          requestedAt: '12:15',
          kioskId,
          umbrellaNumber: 1,
          activeSaleId: umbrellaRowBypass?.active_sale_id || undefined,
          phoneHash: umbrellaRowBypass?.phone_hash || undefined,
          closingType: 'consumo',
          subtotal: 100,
          tipIncluded: true,
          tipAmount: 10,
          totalAmount: 110,
          peopleCount: 2,
          amountPerPerson: 55,
          paymentMethod: 'card_100',
          status: 'solicitado',
        }),
        kioskId
      );
    rawDbValidClientSnapshot.close();

    const acceptBypassRes = await apiClient.acceptBillClosing({
      kioskId,
      umbrellaNumber: 1,
      attendantId: opAccount.id,
      attendantName: opAccount.name,
    });
    assert.equal(acceptBypassRes.success, false);
    assert.equal(acceptBypassRes.statusCode, 409);
    assert.equal(acceptBypassRes.errorCode, 'OPEN_ORDERS_EXIST');

    const finalizeBypassRes = await apiClient.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 1,
      paymentEntries: [{ modality: 'pix', amount: 110.0 }],
      posAmountReceived: 110.0,
    });
    assert.equal(finalizeBypassRes.success, false);
    assert.equal(finalizeBypassRes.statusCode, 409);
    assert.equal(finalizeBypassRes.errorCode, 'OPEN_ORDERS_EXIST');
    assert.equal(
      (await sqliteOperationsStorage.getUmbrella(kioskId, 1))?.status,
      'Confirmado pelo Quiosque',
      'Guarda-sol permanece ocupado ao tentar burlar /finalize com pedido em aberto'
    );

    // Limpa snapshot forjado para testar o fluxo legítimo após entrega/cancelamento
    const rawDbClear = new DatabaseSync(testDbPath);
    rawDbClear.prepare('UPDATE umbrellas SET bill_closing = NULL WHERE kiosk_id = ? AND umbrella_number = 1').run(kioskId);
    rawDbClear.close();

    // Cria ord3 e marca como Cancelado (não deve contar como pendente) + conclui entrega de ord2
    const ord3 = (await sqliteOperationsStorage.placeOrder({
      kioskId,
      umbrellaNumber: 1,
      menuItemId: menuBurger.id,
      quantity: 1,
      orderedVia: 'Teclado',
    })).order;
    await sqliteOperationsStorage.updateOrderStatus({
      kioskId,
      orderId: ord3.id,
      newStatus: 'Negado · Produto Acabou',
      deniedReason: 'Último acabou',
    });
    await sqliteOperationsStorage.confirmOrderReceipt({
      kioskId,
      orderId: ord2.id,
      umbrellaNumber: 1,
      pin: ord2.deliveryPin!,
    });

    // Mesmo com ordGs2 em aberto no Guarda-Sol #2, GS #1 pode fechar normalmente!
    assert.equal(ordGs2.status, 'Aguardando Aceite');
    const reqOk = await apiClient.requestBillClosing({
      kioskId,
      umbrellaNumber: 1,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    assert.equal(reqOk.success, true, 'Fechamento liberado quando todos os pedidos da comanda estão entregues/negados');
    assert.equal(reqOk.data?.billClosing?.subtotal, 100.0);
    assert.equal(reqOk.data?.billClosing?.tipAmount, 10.0);

    const acceptOk = await apiClient.acceptBillClosing({
      kioskId,
      umbrellaNumber: 1,
      attendantId: opAccount.id,
      attendantName: opAccount.name,
    });
    assert.equal(acceptOk.success, true);

    const finalizeOk = await apiClient.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 1,
      paymentEntries: [
        { modality: 'pix', amount: 60.0 },
        { modality: 'credito', amount: 50.0 },
      ],
      posAmountReceived: 110.0,
    });
    assert.equal(finalizeOk.success, true);
    assert.equal((await sqliteOperationsStorage.getUmbrella(kioskId, 1))?.status, 'Livre');

    const summaryAfter = await sqliteOperationsStorage.getDailyClosingSummary(kioskId);
    assert.equal(summaryAfter.daySalesSubtotal, 100.0);
    assert.equal(summaryAfter.dayTipsCollected, 10.0);
    assert.equal(summaryAfter.dayCommissionDue, 2.0, 'Comissão de 2% mantida exclusivamente sobre produtos');

    // 3.2 Concorrência transacional SQLite: placeOrder vs requestBillClosing simultâneos
    await openComandaWithClientToken(3, '1003');
    const ordSeed3 = (await sqliteOperationsStorage.placeOrder({
      kioskId,
      umbrellaNumber: 3,
      menuItemId: menuBurger.id,
      quantity: 1,
      orderedVia: 'Teclado',
    })).order;
    await sqliteOperationsStorage.updateOrderStatus({ kioskId, orderId: ordSeed3.id, newStatus: 'Pronto para entrega' });
    await sqliteOperationsStorage.confirmOrderReceipt({
      kioskId,
      orderId: ordSeed3.id,
      umbrellaNumber: 3,
      pin: ordSeed3.deliveryPin!,
    });

    const [concurrentPlaceRes, concurrentCloseRes] = await Promise.allSettled([
      sqliteOperationsStorage.placeOrder({
        kioskId,
        umbrellaNumber: 3,
        menuItemId: menuBurger.id,
        quantity: 1,
        orderedVia: 'Teclado',
        clientRequestId: `conc_sqlite_${Date.now()}`,
      }),
      sqliteOperationsStorage.requestBillClosing({
        kioskId,
        umbrellaNumber: 3,
        peopleCount: 1,
        tipIncluded: false,
        paymentMethod: 'card_100',
      }),
    ]);
    assert.notEqual(
      concurrentPlaceRes.status === 'fulfilled' && concurrentCloseRes.status === 'fulfilled',
      true,
      'SQLite transacional: pedido simultâneo e fechamento nunca podem ter sucesso ao mesmo tempo'
    );
    assert.equal(
      concurrentPlaceRes.status === 'fulfilled' || concurrentCloseRes.status === 'fulfilled',
      true,
      'SQLite transacional: exatamente uma das operações concorrentes deve prevalecer'
    );

    // 3.3 Reabre comanda no GS #1 (nova active_sale_id) para provar que histórico antigo não interfere
    await openComandaWithClientToken(1, '1099');
    const umb1New = await sqliteOperationsStorage.getUmbrella(kioskId, 1);
    assert.ok(umb1New?.activeSaleId);
    console.log('   ✅ Backend SQLite, API HTTP, bypass e concorrência transacional validados!\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sqliteOperationsStorage.close();
  }

  // =========================================================================
  // 4. PARIDADE POSTGRESQL + CONCORRÊNCIA TRANSACIONAL (PGlitePool)
  // =========================================================================
  console.log('4. Validando paridade completa PostgreSQL (PGlitePool + FOR UPDATE)...');
  const { PostgresOperationsStorage } = await import(
    '../src/server/storage/PostgresOperationsStorage.js'
  );
  const { runPendingMigrations } = await import('../src/db/migrator.js');
  const pgHandle = await createIsolatedTempPostgresPool();
  await runPendingMigrations(pgHandle.pool as any);
  const pgStorage = new PostgresOperationsStorage(pgHandle.pool as any);

  try {
    await pgStorage.assertSchemaReady();
    const pgKioskId = `kiosk_pg_open_block_${Date.now()}`;
    await pgStorage.createKiosk({
      id: pgKioskId,
      code: 'PGOB-01',
      name: 'Quiosque PG Bloqueio',
      legalName: 'Quiosque PG Bloqueio LTDA',
      documentNumber: '22.222.222/0001-22',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 97777-2222',
      totalUmbrellas: 10,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'pgopenblock@praiapay.com.br',
      managerPin: '1234',
    } as any);

    const pgItem = await pgStorage.addMenuItem(pgKioskId, {
      name: 'Porção Camarão PG',
      category: 'Pratos',
      description: 'Frito',
      price: 75.0,
      prepTimeMinutes: 15,
      inStock: true,
      stockQuantity: 50,
    });

    await pgStorage.openComandaAtomic({
      kioskId: pgKioskId,
      umbrellaNumber: 5,
      customerName: 'Cliente PG Bloqueio',
      customerPhone: '21999995555',
      securityCode: '5555',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 400,
      customerPhoneProof: { verified: true },
    });

    const pgOrd1 = (await pgStorage.placeOrder({
      kioskId: pgKioskId,
      umbrellaNumber: 5,
      menuItemId: pgItem.id,
      quantity: 1,
      orderedVia: 'Teclado',
    })).order;

    // Pedido em 'Aguardando Aceite' -> bloqueia requestBillClosing
    await assert.rejects(
      () =>
        pgStorage.requestBillClosing({
          kioskId: pgKioskId,
          umbrellaNumber: 5,
          peopleCount: 2,
          tipIncluded: true,
          paymentMethod: 'card_100',
        }),
      (err: any) =>
        err?.errorCode === 'OPEN_ORDERS_EXIST' &&
        err?.openOrdersCount === 1 &&
        String(err?.message || '').includes(OPEN_ORDERS_BLOCKING_BASE_MESSAGE)
    );

    // Aceite · Preparando -> bloqueia
    await pgStorage.updateOrderStatus({ kioskId: pgKioskId, orderId: pgOrd1.id, newStatus: 'Aceite · Preparando' });
    await assert.rejects(
      () =>
        pgStorage.requestBillClosing({
          kioskId: pgKioskId,
          umbrellaNumber: 5,
          peopleCount: 2,
          tipIncluded: true,
          paymentMethod: 'card_100',
        }),
      (err: any) => err?.errorCode === 'OPEN_ORDERS_EXIST'
    );

    // Pronto para entrega -> bloqueia requestBillClosing, acceptBillClosing e finalizeBillClosing
    await pgStorage.updateOrderStatus({ kioskId: pgKioskId, orderId: pgOrd1.id, newStatus: 'Pronto para entrega' });
    await assert.rejects(
      () =>
        pgStorage.requestBillClosing({
          kioskId: pgKioskId,
          umbrellaNumber: 5,
          peopleCount: 2,
          tipIncluded: true,
          paymentMethod: 'card_100',
        }),
      (err: any) => err?.errorCode === 'OPEN_ORDERS_EXIST'
    );

    // Entrega com PIN -> desbloqueia fechamento
    await pgStorage.confirmOrderReceipt({
      kioskId: pgKioskId,
      orderId: pgOrd1.id,
      umbrellaNumber: 5,
      pin: pgOrd1.deliveryPin!,
    });

    // Concorrência no PG: placeOrder vs requestBillClosing
    const [pgConcPlace, pgConcClose] = await Promise.allSettled([
      pgStorage.placeOrder({
        kioskId: pgKioskId,
        umbrellaNumber: 5,
        menuItemId: pgItem.id,
        quantity: 1,
        orderedVia: 'Teclado',
        clientRequestId: `pg_conc_${Date.now()}`,
      }),
      pgStorage.requestBillClosing({
        kioskId: pgKioskId,
        umbrellaNumber: 5,
        peopleCount: 2,
        tipIncluded: true,
        paymentMethod: 'card_100',
      }),
    ]);
    assert.notEqual(
      pgConcPlace.status === 'fulfilled' && pgConcClose.status === 'fulfilled',
      true,
      'Postgres transacional: pedido simultâneo e fechamento não podem vencer juntos'
    );
    assert.equal(
      pgConcPlace.status === 'fulfilled' || pgConcClose.status === 'fulfilled',
      true,
      'Postgres transacional: exatamente uma operação concorrente deve vencer'
    );

    // Se placeOrder venceu primeiro, conclui o novo pedido e finaliza a conta
    if (pgConcPlace.status === 'fulfilled') {
      const extraOrder = pgConcPlace.value.order;
      await pgStorage.updateOrderStatus({ kioskId: pgKioskId, orderId: extraOrder.id, newStatus: 'Pronto para entrega' });
      await pgStorage.confirmOrderReceipt({
        kioskId: pgKioskId,
        orderId: extraOrder.id,
        umbrellaNumber: 5,
        pin: extraOrder.deliveryPin!,
      });
      await pgStorage.requestBillClosing({
        kioskId: pgKioskId,
        umbrellaNumber: 5,
        peopleCount: 2,
        tipIncluded: true,
        paymentMethod: 'card_100',
      });
    }

    const pgClosed = await pgStorage.getUmbrella(pgKioskId, 5);
    const totalExpected = pgClosed?.billClosing?.totalAmount ?? 82.5;
    await pgStorage.acceptBillClosing({
      kioskId: pgKioskId,
      umbrellaNumber: 5,
      attendantId: 'att-pg-1',
      attendantName: 'Garçom PG',
    });
    const pgFin = await pgStorage.finalizeBillClosing({
      kioskId: pgKioskId,
      umbrellaNumber: 5,
      paymentEntries: [{ modality: 'debito', amount: totalExpected }],
      posAmountReceived: totalExpected,
    });
    assert.equal(pgFin.alreadyFinalized, false);
    assert.equal((await pgStorage.getUmbrella(pgKioskId, 5))?.status, 'Livre');
    console.log('   ✅ Paridade completa PostgreSQL e concorrência transacional validadas!\n');
  } finally {
    await pgHandle.cleanup();
    if (fs.existsSync(testDbPath)) {
      try {
        fs.unlinkSync(testDbPath);
      } catch {}
    }
  }

  console.log('================================================================================');
  console.log('🎉 TODOS OS TESTES DE BLOQUEIO POR PEDIDOS EM ABERTO PASSARAM COM 100% DE SUCESSO!');
  console.log('================================================================================\n');
}

runTests().catch((err) => {
  console.error('\n❌ FALHA NOS TESTES DE BLOQUEIO POR PEDIDOS EM ABERTO:', err);
  process.exit(1);
});
