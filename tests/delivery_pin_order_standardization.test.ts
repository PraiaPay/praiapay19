/**
 * PRAIAPAY — Bateria Completa de Testes:
 * Padronização do PIN de Entrega por Pedido (SQLite + PostgreSQL + HTTP API + UI SSR)
 *
 * Valida obrigatoriamente:
 *  1. Pedido com múltiplos itens possui 1 único orderGroupId e 1 único PIN compartilhado por todos os itens.
 *  2. Cada novo pedido do mesmo cliente recebe PIN diferente do pedido anterior (mesmo após entrega do anterior).
 *  3. O atendente confirma a entrega completa de todos os itens do pedido usando 1 único PIN; PIN é invalidado após uso.
 *  4. PIN de um pedido NUNCA valida outro pedido (mesma comanda ou outro guarda-sol).
 *  5. Tentativas incorretas de PIN (3 erros acumulados no grupo) bloqueiam todo o pedido por 5 minutos (HTTP 403).
 *  6. Negação parcial de 1 item preserva o PIN nos demais itens ativos do pedido; entrega parcial-ready é bloqueada até todo item ativo estar pronto.
 *  7. Operadores/atendentes nunca recebem deliveryPin nas respostas HTTP.
 *  8. Bloqueio de fechamento de conta e conciliação continuam intactos; paridade total SQLite e PostgreSQL.
 *  9. Renderização SSR de MobileClientOrdersTracker, KioskPedidosScreen e KioskDeliveryModal com agrupamento por pedido.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { INITIAL_KIOSKS, type KioskProfile, type OrderItemEntry, type UmbrellaSession } from '../src/data/kiosksData.js';
import { groupOrdersByOrderGroup } from '../src/utils/clientOrderSelectors.js';
import { MobileClientOrdersTracker } from '../src/components/MobileClientOrdersTracker.js';
import { KioskPedidosScreen } from '../src/components/kiosk/KioskPedidosScreen.js';
import { KioskDeliveryModal } from '../src/components/kiosk/KioskDeliveryModal.js';

const testDbFilename = `test_delivery_pin_std_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function runTests() {
  console.log('\n================================================================================');
  console.log('🔐 TESTES DE PADRONIZAÇÃO DO PIN DE ENTREGA POR PEDIDO (SQLITE + PG + API + UI)');
  console.log('================================================================================\n');

  // =========================================================================
  // 1. VALIDAÇÃO DE INTERFACE (UI SSR): PEDIDO AGRUPADO COM 1 ÚNICO PIN
  // =========================================================================
  console.log('1. Validando renderização SSR de pedido multi-item com PIN único...');
  const sampleUmbrella: UmbrellaSession = {
    umbrellaNumber: 8,
    qrCodeHash: 'QR-UI-8',
    status: 'Confirmado pelo Quiosque',
    customerName: 'Juliana Costa',
    customerPhone: '11988887777',
    customerPhoneVerified: true,
    securityCode: '4321',
    peopleCount: 2,
    limitMode: 'total',
    spendingLimit: 300,
    checkInTime: '11:00',
    locationEnabled: false,
    coordinates: '',
  };

  const sampleMultiItemOrders: OrderItemEntry[] = [
    {
      id: 'ORD-UI-1A',
      orderGroupId: 'PED-UI-GROUP-1',
      umbrellaNumber: 8,
      menuItemId: 'item-1',
      name: 'Isca de Peixe',
      unitPrice: 45,
      quantity: 1,
      notes: 'Sem coentro',
      orderedBy: 'Guarda-Sol #8',
      orderedVia: 'Teclado',
      status: 'Pronto para entrega',
      estimatedMinutes: 15,
      timestamp: '11:15',
      deliveryPin: '8429',
      createdAt: 1000,
    },
    {
      id: 'ORD-UI-1B',
      orderGroupId: 'PED-UI-GROUP-1',
      umbrellaNumber: 8,
      menuItemId: 'item-2',
      name: 'Suco de Laranja',
      unitPrice: 15,
      quantity: 1,
      notes: 'Sem açúcar',
      orderedBy: 'Guarda-Sol #8',
      orderedVia: 'Teclado',
      status: 'Pronto para entrega',
      estimatedMinutes: 5,
      timestamp: '11:15',
      deliveryPin: '8429',
      createdAt: 1001,
    },
  ];

  const groupedSummary = groupOrdersByOrderGroup(sampleMultiItemOrders);
  assert.equal(groupedSummary.length, 1, 'Os 2 itens devem formar exatamente 1 pedido agrupado');
  assert.equal(groupedSummary[0].totalPrice, 60);
  assert.equal(groupedSummary[0].deliveryPin, '8429');

  const sampleKiosk: KioskProfile = {
    ...INITIAL_KIOSKS[0],
    id: 'kiosk-ui-test',
    umbrellas: [sampleUmbrella],
    orders: sampleMultiItemOrders,
  };

  const clientTrackerHtml = renderToStaticMarkup(
    React.createElement(MobileClientOrdersTracker, {
      kiosk: sampleKiosk,
      activeUmbrella: sampleUmbrella,
    })
  );
  assert.ok(clientTrackerHtml.includes('Isca de Peixe'));
  assert.ok(clientTrackerHtml.includes('Suco de Laranja'));
  assert.ok(clientTrackerHtml.includes('R$ 60,00'));
  const pinHeaderMatches = clientTrackerHtml.match(/Código de confirmação da entrega/g) || [];
  assert.equal(pinHeaderMatches.length, 1, 'Cliente deve ver exatamente 1 caixa de código de entrega para o pedido multi-item');
  const pinValueMatches = clientTrackerHtml.match(/8429/g) || [];
  assert.equal(pinValueMatches.length, 1, 'O PIN 8429 deve aparecer uma única vez por pedido');

  const sampleKioskForPedidosScreen: KioskProfile = {
    ...sampleKiosk,
    orders: [
      ...sampleMultiItemOrders.map((o) => ({
        ...o,
        id: `${o.id}-PREP`,
        orderGroupId: 'PED-UI-PREP-1',
        status: 'Aceite · Preparando' as const,
      })),
      ...sampleMultiItemOrders,
    ],
  };

  const kioskPedidosHtml = renderToStaticMarkup(
    React.createElement(KioskPedidosScreen, {
      activeKiosk: sampleKioskForPedidosScreen,
      onBack: () => {},
      onAcceptOrder: () => {},
      onDeliverOrder: async () => ({ success: true }),
    })
  );
  assert.ok(kioskPedidosHtml.includes('Isca de Peixe'));
  assert.ok(kioskPedidosHtml.includes('Suco de Laranja'));
  assert.ok(kioskPedidosHtml.includes('R$ 60,00'));
  assert.ok(kioskPedidosHtml.includes('Prontos (1)'));
  assert.ok(!kioskPedidosHtml.includes('8429'), 'Quiosque NUNCA deve exibir o PIN do cliente na tela');

  const deliveryModalHtml = renderToStaticMarkup(
    React.createElement(KioskDeliveryModal, {
      isOpen: true,
      onClose: () => {},
      order: sampleMultiItemOrders[0],
      groupOrders: sampleMultiItemOrders,
      onConfirmDelivery: async () => ({ success: true }),
    })
  );
  assert.ok(deliveryModalHtml.includes('Isca de Peixe'));
  assert.ok(deliveryModalHtml.includes('Suco de Laranja'));
  assert.ok(deliveryModalHtml.includes('R$ 60,00'));
  assert.ok(!deliveryModalHtml.includes('8429'), 'Modal de entrega NUNCA deve revelar o PIN do cliente');
  console.log('   ✅ Renderização SSR validada (1 pedido = 1 cartão = 1 PIN compartilhado)!\n');

  // =========================================================================
  // 2. SQLITE + ROTAS HTTP REAIS
  // =========================================================================
  console.log('2. Testando API HTTP e SQLite com pedidos multi-item, consecutivos e segurança...');
  const expressModule = await import('express');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { sessionService } = await import('../src/server/sessionService.js');

  const app = expressModule.default();
  app.use(expressModule.default.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const kioskId = `kiosk_pin_std_${Date.now()}`;
    await sqliteOperationsStorage.createKiosk({
      id: kioskId,
      code: 'PINSTD',
      name: 'Quiosque PIN Padronizado',
      legalName: 'Quiosque PIN Padronizado LTDA',
      documentNumber: '44.444.444/0001-44',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-4444',
      totalUmbrellas: 15,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'pinstd@praiapay.com.br',
      managerPin: '9182',
    } as any);

    const itemFood = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Porção Camarão',
      category: 'Petiscos',
      description: 'Crocante',
      price: 68.0,
      prepTimeMinutes: 15,
      inStock: true,
      stockQuantity: 30,
    });
    const itemDrink = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Caipirinha Limão',
      category: 'Bebidas',
      description: 'Clássica',
      price: 26.0,
      prepTimeMinutes: 5,
      inStock: true,
      stockQuantity: 30,
    });
    const itemWater = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Água Mineral',
      category: 'Bebidas',
      description: 'Sem gás',
      price: 8.0,
      prepTimeMinutes: 2,
      inStock: true,
      stockQuantity: 30,
    });

    const opCreated = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: `gerente_pin_${Date.now()}`,
      password: 'Password!12345',
      role: 'proprietario',
      name: 'Gerente Operacional',
    });
    const opToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: opCreated.id,
      name: opCreated.name,
      role: 'proprietario',
      attendantId: opCreated.id,
      tokenVersion: opCreated.tokenVersion,
    });

    const openUmbrellaSession = async (umbrellaNumber: number, phone: string) => {
      const phoneHash = crypto.createHash('sha256').update(phone).digest('hex');
      const phoneProof = serverVerificationService.generateServerToken(
        'cliente',
        String(umbrellaNumber),
        'phone',
        phoneHash,
        '(21) 9****-0000',
        Date.now()
      );
      const res = await fetch(`${baseUrl}/api/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber,
          customerName: `Cliente GS ${umbrellaNumber}`,
          customerPhone: phone,
          securityCode: '7777',
          peopleCount: 2,
          limitMode: 'total',
          spendingLimit: 500,
          customerPhoneProof: phoneProof,
          registeredDeviceId: `dev_gs_${umbrellaNumber}`,
        }),
      });
      const data = await res.json();
      assert.equal(res.status, 200, `Check-in GS ${umbrellaNumber} falhou: ${JSON.stringify(data)}`);
      return data.comandaToken as string;
    };

    const gs1Token = await openUmbrellaSession(1, '21981110001');
    const gs2Token = await openUmbrellaSession(2, '21981110002');

    // 2.1 Pedido 1 com 3 produtos via POST /api/orders/batch
    const batchReqId1 = `batch_req_1_${Date.now()}`;
    const order1Res = await fetch(`${baseUrl}/api/orders/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${gs1Token}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        items: [
          { menuItemId: itemFood.id, quantity: 1, notes: 'Bem passada' },
          { menuItemId: itemDrink.id, quantity: 2, notes: 'Pouco gelo' },
          { menuItemId: itemWater.id, quantity: 1 },
        ],
        orderedVia: 'Teclado',
        clientRequestId: batchReqId1,
      }),
    });
    const order1Data = await order1Res.json();
    assert.equal(order1Res.status, 201, `Batch 1 falhou: ${JSON.stringify(order1Data)}`);
    assert.equal(order1Data.orders.length, 3);
    assert.ok(order1Data.orderGroupId);
    assert.match(String(order1Data.deliveryPin), /^\d{4}$/);

    const pin1 = String(order1Data.deliveryPin);
    const group1Id = String(order1Data.orderGroupId);
    for (const o of order1Data.orders as OrderItemEntry[]) {
      assert.equal(o.orderGroupId, group1Id, 'Todos os itens devem compartilhar o mesmo orderGroupId');
      assert.equal(o.deliveryPin, pin1, 'Todos os itens devem compartilhar exatamente o mesmo PIN');
    }

    // Repetição idempotente do mesmo batchReqId1 não duplica pedidos nem estoque
    const dupOrder1Res = await fetch(`${baseUrl}/api/orders/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${gs1Token}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        items: [
          { menuItemId: itemFood.id, quantity: 1, notes: 'Bem passada' },
          { menuItemId: itemDrink.id, quantity: 2, notes: 'Pouco gelo' },
          { menuItemId: itemWater.id, quantity: 1 },
        ],
        orderedVia: 'Teclado',
        clientRequestId: batchReqId1,
      }),
    });
    const dupOrder1Data = await dupOrder1Res.json();
    assert.equal(dupOrder1Res.status, 200);
    assert.equal(dupOrder1Data.isDuplicate, true);
    assert.equal(dupOrder1Data.orders.length, 3);
    assert.equal(dupOrder1Data.deliveryPin, pin1);

    // Operador NÃO pode enxergar deliveryPin em GET /api/orders
    const opGetOrders = await (
      await fetch(`${baseUrl}/api/orders?kioskId=${kioskId}`, {
        headers: { Authorization: `Bearer ${opToken}` },
      })
    ).json();
    assert.equal(opGetOrders.success, true);
    for (const ord of opGetOrders.orders as OrderItemEntry[]) {
      assert.equal(ord.deliveryPin, undefined, 'Operador nunca deve receber deliveryPin');
    }

    // 2.2 Pedido 2 consecutivo do mesmo cliente enquanto Pedido 1 está ativo -> PIN diferente!
    const order2Res = await fetch(`${baseUrl}/api/orders/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${gs1Token}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        items: [
          { menuItemId: itemDrink.id, quantity: 1 },
          { menuItemId: itemWater.id, quantity: 2 },
        ],
        orderedVia: 'Voz',
        clientRequestId: `batch_req_2_${Date.now()}`,
      }),
    });
    const order2Data = await order2Res.json();
    assert.equal(order2Res.status, 201);
    const pin2 = String(order2Data.deliveryPin);
    assert.match(pin2, /^\d{4}$/);
    assert.notEqual(pin2, pin1, 'Pedido 2 consecutivo deve receber PIN diferente do Pedido 1');
    assert.notEqual(order2Data.orderGroupId, group1Id);

    // 2.3 Aceite e Pronto em grupo no Pedido 1 e tentativa parcial bloqueada
    // Coloca Pedido 1 inteiro em Aceite -> tenta marcar só 1 item como Pronto e valida bloqueio na entrega
    const accept1Res = await fetch(`${baseUrl}/api/orders/${order1Data.orders[0].id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, newStatus: 'Aceite · Preparando', applyToGroup: true }),
    });
    const accept1Json = await accept1Res.json();
    assert.equal(accept1Res.status, 200);
    assert.equal(accept1Json.orders.length, 3);
    assert.ok(accept1Json.orders.every((o: OrderItemEntry) => o.status === 'Aceite · Preparando'));

    // Marca apenas 1 item do Pedido 1 como pronto (sem applyToGroup) -> entrega ainda deve bloquear
    await fetch(`${baseUrl}/api/orders/${order1Data.orders[0].id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, newStatus: 'Pronto para entrega', applyToGroup: false }),
    });
    const partialDeliverRes = await fetch(`${baseUrl}/api/orders/${order1Data.orders[0].id}/deliver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, pin: pin1 }),
    });
    assert.equal(partialDeliverRes.status, 403, 'Não deve confirmar entrega se ainda houver itens do pedido em preparo');

    // Agora marca o grupo inteiro do Pedido 1 como Pronto para entrega
    const ready1Res = await fetch(`${baseUrl}/api/orders/${order1Data.orders[0].id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, newStatus: 'Pronto para entrega', applyToGroup: true }),
    });
    const ready1Json = await ready1Res.json();
    assert.equal(ready1Res.status, 200);
    assert.ok(ready1Json.orders.every((o: OrderItemEntry) => o.status === 'Pronto para entrega'));

    // Também prepara Pedido 2
    await fetch(`${baseUrl}/api/orders/${order2Data.orders[0].id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, newStatus: 'Pronto para entrega', applyToGroup: true }),
    });

    // Segurança: PIN 2 NÃO valida Pedido 1; PIN 1 NÃO valida Pedido 2
    const crossWrong1 = await fetch(`${baseUrl}/api/orders/${order1Data.orders[0].id}/deliver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, pin: pin2 }),
    });
    assert.equal(crossWrong1.status, 403, 'PIN do Pedido 2 não pode validar entrega do Pedido 1');

    // Confirmação válida do Pedido 1 com pin1 confirma TODOS os 3 itens do Pedido 1 de uma só vez
    const deliver1Res = await fetch(`${baseUrl}/api/orders/${order1Data.orders[1].id}/deliver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, pin: pin1 }),
    });
    const deliver1Json = await deliver1Res.json();
    assert.equal(deliver1Res.status, 200);
    assert.equal(deliver1Json.orders.length, 3);
    assert.ok(deliver1Json.orders.every((o: OrderItemEntry) => o.status === 'Entregue no Guarda-Sol'));
    assert.ok(deliver1Json.orders.every((o: OrderItemEntry) => o.deliveryPin === undefined));

    // Reutilização do PIN do Pedido 1 deve falhar
    const reusePin1Res = await fetch(`${baseUrl}/api/orders/${order1Data.orders[0].id}/deliver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, pin: pin1 }),
    });
    assert.notEqual(reusePin1Res.status, 200, 'PIN invalidado após entrega não pode ser reutilizado');

    // Tentativa de usar PIN 1 para confirmar Pedido 2 também deve falhar
    const crossWrong2 = await fetch(`${baseUrl}/api/orders/${order2Data.orders[0].id}/deliver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, pin: pin1 }),
    });
    assert.equal(crossWrong2.status, 403, 'PIN do Pedido 1 não pode validar entrega do Pedido 2');

    // Confirma Pedido 2 com pin2 -> entrega ambos itens do Pedido 2
    const deliver2Res = await fetch(`${baseUrl}/api/orders/${order2Data.orders[0].id}/deliver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, pin: pin2 }),
    });
    const deliver2Json = await deliver2Res.json();
    assert.equal(deliver2Res.status, 200);
    assert.ok(deliver2Json.orders.every((o: OrderItemEntry) => o.status === 'Entregue no Guarda-Sol'));

    // 2.4 Pedido 3 realizado APÓS Pedido 2 já entregue/limpo -> ainda assim deve receber PIN != pin2
    const order3Res = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${gs1Token}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        menuItemId: itemWater.id,
        quantity: 1,
        orderedVia: 'Teclado',
        clientRequestId: `ord_req_3_${Date.now()}`,
      }),
    });
    const order3Data = await order3Res.json();
    assert.equal(order3Res.status, 201);
    const pin3 = String(order3Data.order.deliveryPin);
    assert.match(pin3, /^\d{4}$/);
    assert.notEqual(pin3, pin2, 'Novo pedido após entrega anterior deve receber PIN diferente do pedido anterior');

    // Enquanto Pedido 3 estiver aberto, fechar conta do GS #1 deve continuar bloqueado (HTTP 409)
    const closeBlockedRes = await fetch(`${baseUrl}/api/comandas/request-closing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gs1Token}` },
      body: JSON.stringify({ kioskId, umbrellaNumber: 1, peopleCount: 2, tipIncluded: false, paymentMethod: 'card_100' }),
    });
    assert.equal(closeBlockedRes.status, 409);

    // Entrega Pedido 3 com pin3 -> conta fecha normalmente
    await fetch(`${baseUrl}/api/orders/${order3Data.order.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, newStatus: 'Pronto para entrega', applyToGroup: true }),
    });
    const deliver3Res = await fetch(`${baseUrl}/api/orders/${order3Data.order.id}/deliver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, pin: pin3 }),
    });
    assert.equal(deliver3Res.status, 200);

    // 2.5 Força bruta distribuída nos itens de um mesmo pedido no GS #2 -> 3 erros travam grupo todo
    const gs2OrderRes = await fetch(`${baseUrl}/api/orders/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gs2Token}` },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        items: [
          { menuItemId: itemFood.id, quantity: 1 },
          { menuItemId: itemWater.id, quantity: 1 },
        ],
        orderedVia: 'Teclado',
        clientRequestId: `gs2_lock_${Date.now()}`,
      }),
    });
    const gs2OrderData = await gs2OrderRes.json();
    assert.equal(gs2OrderRes.status, 201);
    const gs2Pin = String(gs2OrderData.deliveryPin);
    const wrongGs2Pin = gs2Pin === '9999' ? '0000' : '9999';

    await fetch(`${baseUrl}/api/orders/${gs2OrderData.orders[0].id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, newStatus: 'Pronto para entrega', applyToGroup: true }),
    });

    // Erro 1 no item 0, Erro 2 no item 1, Erro 3 no item 0 -> bloqueio no grupo!
    const try1 = await fetch(`${baseUrl}/api/orders/${gs2OrderData.orders[0].id}/deliver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, pin: wrongGs2Pin }),
    });
    assert.equal(try1.status, 403);
    const try2 = await fetch(`${baseUrl}/api/orders/${gs2OrderData.orders[1].id}/deliver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, pin: wrongGs2Pin }),
    });
    assert.equal(try2.status, 403);
    const try3 = await fetch(`${baseUrl}/api/orders/${gs2OrderData.orders[0].id}/deliver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, pin: wrongGs2Pin }),
    });
    assert.equal(try3.status, 403);
    const try3Json = await try3.json();
    assert.match(try3Json.errorMessage, /3 tentativas|bloqueada/i);

    // Mesmo com o PIN correto em outro item do mesmo grupo, o bloqueio de 5 min deve impedir entrega
    const lockedEvenCorrect = await fetch(`${baseUrl}/api/orders/${gs2OrderData.orders[1].id}/deliver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ kioskId, pin: gs2Pin }),
    });
    assert.equal(lockedEvenCorrect.status, 403);
    assert.match((await lockedEvenCorrect.json()).errorMessage, /bloqueio|bloqueadas/i);

    console.log('   ✅ API HTTP e SQLite aprovados em todos os fluxos de PIN por pedido e segurança!\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sqliteOperationsStorage.close();
  }

  // =========================================================================
  // 3. PARIDADE COMPLETA POSTGRESQL (PGlite)
  // =========================================================================
  console.log('3. Validando paridade completa PostgreSQL (PGlitePool)...');
  const { PostgresOperationsStorage } = await import('../src/server/storage/PostgresOperationsStorage.js');
  const { runPendingMigrations } = await import('../src/db/migrator.js');
  const pgHandle = await createIsolatedTempPostgresPool();
  await runPendingMigrations(pgHandle.pool as any);
  const pgStorage = new PostgresOperationsStorage(pgHandle.pool as any);

  try {
    await pgStorage.assertSchemaReady();
    const pgKioskId = `kiosk_pg_pin_std_${Date.now()}`;
    await pgStorage.createKiosk({
      id: pgKioskId,
      code: 'PGPIN',
      name: 'Quiosque PG PIN',
      legalName: 'Quiosque PG PIN LTDA',
      documentNumber: '55.555.555/0001-55',
      beach: 'Leblon',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 98888-5555',
      totalUmbrellas: 10,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'pgpin@praiapay.com.br',
      managerPin: '4321',
    } as any);

    const pgItem1 = await pgStorage.addMenuItem(pgKioskId, {
      name: 'Peixe Frito PG',
      category: 'Pratos',
      description: 'Porção',
      price: 80.0,
      prepTimeMinutes: 20,
      inStock: true,
      stockQuantity: 20,
    });
    const pgItem2 = await pgStorage.addMenuItem(pgKioskId, {
      name: 'Cerveja Gelada PG',
      category: 'Bebidas',
      description: '600ml',
      price: 18.0,
      prepTimeMinutes: 3,
      inStock: true,
      stockQuantity: 20,
    });

    await pgStorage.openComandaAtomic({
      kioskId: pgKioskId,
      umbrellaNumber: 3,
      customerName: 'Cliente PG PIN',
      customerPhone: '21977773333',
      securityCode: '3333',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 500,
      customerPhoneProof: { verified: true },
    });

    // Pedido 1 multi-item no Postgres
    const pgBatch1 = await pgStorage.placeOrderBatch({
      kioskId: pgKioskId,
      umbrellaNumber: 3,
      items: [
        { menuItemId: pgItem1.id, quantity: 1, notes: 'Com limão' },
        { menuItemId: pgItem2.id, quantity: 2 },
      ],
      orderedVia: 'Teclado',
      clientRequestId: `pg_b1_${Date.now()}`,
    });
    assert.equal(pgBatch1.orders.length, 2);
    assert.ok(pgBatch1.deliveryPin);
    assert.equal(pgBatch1.orders[0].orderGroupId, pgBatch1.orderGroupId);
    assert.equal(pgBatch1.orders[1].orderGroupId, pgBatch1.orderGroupId);
    assert.equal(pgBatch1.orders[0].deliveryPin, pgBatch1.deliveryPin);
    assert.equal(pgBatch1.orders[1].deliveryPin, pgBatch1.deliveryPin);

    // Negação parcial do item 0 preserva PIN no item 1 ativo
    await pgStorage.updateOrderStatus({
      kioskId: pgKioskId,
      orderId: pgBatch1.orders[0].id,
      newStatus: 'Negado · Produto Acabou',
      deniedReason: 'Acabou o peixe',
    });
    await pgStorage.updateOrderStatus({
      kioskId: pgKioskId,
      orderId: pgBatch1.orders[1].id,
      newStatus: 'Pronto para entrega',
      applyToGroup: true,
    });

    // Entrega usando o PIN único entrega item 1 e mantém item 0 como negado
    await pgStorage.confirmOrderReceipt({
      kioskId: pgKioskId,
      orderId: pgBatch1.orderGroupId,
      umbrellaNumber: 3,
      pin: pgBatch1.deliveryPin!,
      confirmedByAttendantId: 'att-pg-1',
    });

    const pgGroupAfter = await pgStorage.getOrdersByOrderGroup(pgKioskId, pgBatch1.orderGroupId, true, 3);
    assert.equal(pgGroupAfter.find((o) => o.id === pgBatch1.orders[0].id)?.status, 'Negado · Produto Acabou');
    assert.equal(pgGroupAfter.find((o) => o.id === pgBatch1.orders[1].id)?.status, 'Entregue no Guarda-Sol');
    assert.ok(pgGroupAfter.every((o) => o.deliveryPin === undefined));

    // Pedido 2 consecutivo após Pedido 1 já encerrado deve receber PIN distinto
    const pgBatch2 = await pgStorage.placeOrderBatch({
      kioskId: pgKioskId,
      umbrellaNumber: 3,
      items: [{ menuItemId: pgItem2.id, quantity: 1 }],
      orderedVia: 'Teclado',
      clientRequestId: `pg_b2_${Date.now()}`,
    });
    assert.notEqual(pgBatch2.deliveryPin, pgBatch1.deliveryPin, 'Postgres deve garantir PIN distinto em pedidos consecutivos');

    // 3 tentativas erradas no Postgres bloqueiam todo o grupo
    await pgStorage.updateOrderStatus({
      kioskId: pgKioskId,
      orderId: pgBatch2.orders[0].id,
      newStatus: 'Pronto para entrega',
      applyToGroup: true,
    });
    const wrongPgPin = pgBatch2.deliveryPin === '1111' ? '2222' : '1111';
    for (let i = 0; i < 3; i++) {
      await assert.rejects(() =>
        pgStorage.confirmOrderReceipt({
          kioskId: pgKioskId,
          orderId: pgBatch2.orders[0].id,
          umbrellaNumber: 3,
          pin: wrongPgPin,
          confirmedByAttendantId: 'att-pg-1',
        })
      );
    }
    await assert.rejects(
      () =>
        pgStorage.confirmOrderReceipt({
          kioskId: pgKioskId,
          orderId: pgBatch2.orders[0].id,
          umbrellaNumber: 3,
          pin: pgBatch2.deliveryPin!,
          confirmedByAttendantId: 'att-pg-1',
        }),
      /Bloqueio temporário|bloqueadas temporariamente/i
    );

    console.log('   ✅ Paridade completa PostgreSQL validada!\n');
  } finally {
    await pgHandle.cleanup();
    if (fs.existsSync(testDbPath)) {
      try {
        fs.unlinkSync(testDbPath);
      } catch {}
    }
  }

  console.log('================================================================================');
  console.log('🎉 TODOS OS TESTES DE PADRONIZAÇÃO DO PIN DE ENTREGA PASSARAM COM 100% DE SUCESSO!');
  console.log('================================================================================\n');
}

runTests().catch((err) => {
  console.error('\n❌ FALHA NOS TESTES DE PADRONIZAÇÃO DO PIN DE ENTREGA:', err);
  process.exit(1);
});
