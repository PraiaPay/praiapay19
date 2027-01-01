/**
 * PRAIAPAY — Testes Automatizados:
 * Navegação Inferior do App do Cliente (Cardápio | Pedidos | Comanda)
 *
 * Cobre os 6 cenários obrigatórios usando banco SQLite temporário isolado:
 * 1. Envio de pedido pela aba Cardápio (apenas itens disponíveis, sem status de pedido na aba).
 * 2. Atualização automática de status na aba Pedidos (Aguardando Aceite -> Aceite · Preparando -> Pronto para entrega).
 * 3. Remoção automática da aba Pedidos após confirmação de entrega com PIN de 4 dígitos.
 * 4. Inclusão de produtos efetivamente entregues na aba Comanda (nome, quantidade e valor) e exclusão de pedidos não entregues.
 * 5. Exibição da mensagem exata "Nenhum pedido em andamento." na aba Pedidos quando vazia.
 * 6. Não duplicação durante polling e isolamento estrito entre comandas consecutivas.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const testDbFilename = `test_client_tabs_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function runClientTabsNavigationTests() {
  console.log('\n========================================================================');
  console.log('🧪 BATERIA DE TESTES — ABAS CLIENTE (CARDÁPIO | PEDIDOS | COMANDA)');
  console.log('========================================================================\n');

  const operationalDbPath = path.resolve(process.cwd(), '.data/praiapay_operations.sqlite');
  if (testDbPath === operationalDbPath) {
    throw new Error('BLOQUEIO DE SEGURANÇA: Tentativa de execução contra o banco operacional!');
  }

  const express = (await import('express')).default;
  const { SqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { AppPraiaPayCliente } = await import('../src/apps/AppPraiaPayCliente.js');
  const { MobileDigitalMenuVoice } = await import('../src/components/MobileDigitalMenuVoice.js');
  const { MobileClientOrdersTracker } = await import('../src/components/MobileClientOrdersTracker.js');
  const { MobileAccountSplitLimit } = await import('../src/components/MobileAccountSplitLimit.js');
  const {
    getClientInProgressOrders,
    getClientDeliveredOrders,
    mergePolledClientOrders,
    clearUmbrellaOrders,
  } = await import('../src/utils/clientOrderSelectors.js');

  const storage = new SqliteOperationsStorage(testDbPath);
  await storage.assertSchemaReady();

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const kioskId = `kiosk_tabs_${Date.now()}`;
    await storage.createKiosk({
      id: kioskId,
      code: 'ORLA-TABS-01',
      name: 'Quiosque Teste Abas',
      legalName: 'Quiosque Teste Abas LTDA',
      documentNumber: '11.222.333/0001-44',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-0000',
      totalUmbrellas: 10,
      managerPin: '1234',
    } as any);

    const opAccount = await storage.createOperatorAccount({
      kioskId,
      username: `op_tabs_${Date.now()}`,
      password: 'Password123!',
      role: 'gerente',
      name: 'Gerente Lucas',
    });
    const opToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: opAccount.id,
      role: 'gerente',
      name: 'Gerente Lucas',
    });
    assert.ok(opToken, 'Token do operador deve ser emitido');

    const availableItem = await storage.addMenuItem(kioskId, {
      name: 'Água de Coco Natural',
      category: 'Bebidas',
      description: 'Água de coco gelada',
      price: 12.0,
      inStock: true,
      stockQuantity: 30,
      prepTimeMinutes: 3,
    });

    const unavailableItem = await storage.addMenuItem(kioskId, {
      name: 'Lagosta Grelhada Esgotada',
      category: 'Pratos',
      description: 'Indisponível no momento',
      price: 180.0,
      inStock: false,
      stockQuantity: 0,
      prepTimeMinutes: 25,
    });

    const umbrellaNum = 4;
    const clientPhone = '21988887777';
    const phoneHash = crypto.createHash('sha256').update(clientPhone).digest('hex');
    const phoneProof = serverVerificationService.generateServerToken(
      'cliente',
      String(umbrellaNum),
      'phone',
      phoneHash,
      '(21) 9****-7777',
      Date.now()
    );

    const checkinRes = await fetch(`${baseUrl}/api/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrellaNum,
        customerName: 'Mariana Costa',
        customerPhone: clientPhone,
        customerPhoneProof: phoneProof,
        registeredDeviceId: 'dev_iphone_mariana',
      }),
    });
    const checkinData = await checkinRes.json();
    assert.equal(checkinData.success, true);
    const comandaToken = checkinData.comandaToken as string;
    let activeUmbrella = checkinData.umbrella;

    const baseKioskProfile = await storage.getKiosk(kioskId);
    assert.ok(baseKioskProfile, 'Perfil do quiosque deve existir');

    // =========================================================================
    // CENÁRIO 1: Aba Cardápio (itens disponíveis, botão Enviar Pedido, sem status de pedidos)
    // =========================================================================
    console.log('1. Validando barra inferior fixa (Cardápio | Pedidos | Comanda) e conteúdo da aba Cardápio...');
    const shellHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: { ...baseKioskProfile, orders: [] },
        activeUmbrella,
        currentDeviceId: 'dev_iphone_mariana',
        onUpdateUmbrella: () => {},
        onPlaceOrder: async () => true,
        externalActiveTab: 'menu',
      })
    );
    assert.ok(shellHtml.includes('Cardápio'), 'Barra inferior deve exibir aba Cardápio');
    assert.ok(shellHtml.includes('Pedidos'), 'Barra inferior deve exibir aba Pedidos');
    assert.ok(shellHtml.includes('Comanda'), 'Barra inferior deve exibir aba Comanda');
    assert.ok(!shellHtml.includes('Guarda-Sol\n'), 'Barra inferior não deve exibir antiga aba Guarda-Sol');

    const menuTabHtml = renderToStaticMarkup(
      React.createElement(MobileDigitalMenuVoice, {
        kiosk: { ...baseKioskProfile, orders: [] },
        activeUmbrella,
        currentDeviceId: 'dev_iphone_mariana',
        onPlaceOrder: async () => true,
        onAcceptOrder: () => {},
        onToggleMenuStock: () => {},
      })
    );
    assert.ok(menuTabHtml.includes('Água de Coco Natural'), 'Cardápio deve exibir itens disponíveis');
    assert.ok(!menuTabHtml.includes('Lagosta Grelhada Esgotada'), 'Cardápio não deve exibir itens esgotados');
    assert.ok(!menuTabHtml.includes('Esgotados ('), 'Cardápio não deve exibir gerenciamento de itens esgotados');
    assert.ok(!menuTabHtml.includes('Acompanhamento em Tempo Real'), 'Cardápio não deve exibir status de pedidos');
    assert.ok(menuTabHtml.includes('Enviar Pedido') || menuTabHtml.includes('Selecione produtos para enviar'), 'Cardápio deve manter controle de envio de pedido');

    // =========================================================================
    // CENÁRIO 5 (inicial): Aba Pedidos sem pedidos exibe exatamente "Nenhum pedido em andamento."
    // =========================================================================
    console.log('2. Validando estado vazio da aba Pedidos ("Nenhum pedido em andamento.")...');
    const emptyOrdersHtml = renderToStaticMarkup(
      React.createElement(MobileClientOrdersTracker, {
        kiosk: { ...baseKioskProfile, orders: [] },
        activeUmbrella,
      })
    );
    assert.ok(
      emptyOrdersHtml.includes('Nenhum pedido em andamento.'),
      'Aba Pedidos sem pedidos deve exibir exatamente "Nenhum pedido em andamento."'
    );

    // Cliente envia Pedido 1 via API real
    const ord1Res = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${comandaToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrellaNum,
        menuItemId: availableItem.id,
        quantity: 2,
        orderedVia: 'Teclado',
        clientRequestId: `req_tabs_1_${Date.now()}`,
      }),
    });
    const ord1Data = await ord1Res.json();
    assert.equal(ord1Data.success, true);
    const order1 = ord1Data.order;
    assert.equal(order1.status, 'Aguardando Aceite');
    assert.ok(order1.deliveryPin && order1.deliveryPin.length === 4);

    // =========================================================================
    // CENÁRIO 2: Aba Pedidos mostra status em tempo real e Comanda NÃO exibe item não entregue
    // =========================================================================
    console.log('3. Validando progressão de status na aba Pedidos e isolamento na aba Comanda...');
    const pollWaiting = await (
      await fetch(`${baseUrl}/api/orders?kioskId=${kioskId}&umbrellaNumber=${umbrellaNum}`, {
        headers: { Authorization: `Bearer ${comandaToken}` },
      })
    ).json();
    assert.equal(getClientInProgressOrders(pollWaiting.orders, activeUmbrella).length, 1);
    assert.equal(getClientDeliveredOrders(pollWaiting.orders, activeUmbrella).length, 0);

    const waitingHtml = renderToStaticMarkup(
      React.createElement(MobileClientOrdersTracker, {
        kiosk: { ...baseKioskProfile, orders: pollWaiting.orders },
        activeUmbrella,
      })
    );
    assert.ok(waitingHtml.includes('Aguardando Aceite'), 'Pedidos deve exibir status Aguardando Aceite');
    assert.ok(
      !waitingHtml.includes(order1.deliveryPin),
      'Pedidos NÃO deve exibir PIN de entrega em Aguardando Aceite'
    );
    assert.ok(
      waitingHtml.includes('data-testid="order-delivery-pin-pending-notice"'),
      'Pedidos deve exibir aviso de PIN pendente em Aguardando Aceite'
    );

    const comandaBeforeDeliveryHtml = renderToStaticMarkup(
      React.createElement(MobileAccountSplitLimit, {
        kiosk: { ...baseKioskProfile, orders: pollWaiting.orders },
        activeUmbrella,
        currentDeviceId: 'dev_iphone_mariana',
        onUpdateUmbrella: () => {},
      })
    );
    assert.ok(
      !comandaBeforeDeliveryHtml.includes('Água de Coco Natural'),
      'Comanda NÃO pode exibir pedido em Aguardando Aceite'
    );
    assert.ok(
      comandaBeforeDeliveryHtml.includes('R$ 0,00'),
      'Subtotal da Comanda deve ser R$ 0,00 antes da entrega confirmada'
    );

    // Quiosque aceita pedido -> Aceite · Preparando
    const prepPatchRes = await fetch(`${baseUrl}/api/orders/${order1.id}/status`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opToken}`,
      },
      body: JSON.stringify({ kioskId, newStatus: 'Aceite · Preparando' }),
    });
    assert.equal(prepPatchRes.status, 200, 'Quiosque deve conseguir aceitar pedido');
    const pollPrep = await (
      await fetch(`${baseUrl}/api/orders?kioskId=${kioskId}&umbrellaNumber=${umbrellaNum}`, {
        headers: { Authorization: `Bearer ${comandaToken}` },
      })
    ).json();
    assert.equal(pollPrep.orders[0].status, 'Aceite · Preparando');
    const prepHtml = renderToStaticMarkup(
      React.createElement(MobileClientOrdersTracker, {
        kiosk: { ...baseKioskProfile, orders: pollPrep.orders },
        activeUmbrella,
      })
    );
    assert.ok(prepHtml.includes('Aceite · Preparando'), 'Pedidos deve refletir status Aceite · Preparando');
    assert.ok(
      !prepHtml.includes(order1.deliveryPin),
      'Pedidos NÃO deve exibir PIN de entrega em Aceite · Preparando'
    );
    const comandaDuringPrepHtml = renderToStaticMarkup(
      React.createElement(MobileAccountSplitLimit, {
        kiosk: { ...baseKioskProfile, orders: pollPrep.orders },
        activeUmbrella,
        currentDeviceId: 'dev_iphone_mariana',
        onUpdateUmbrella: () => {},
      })
    );
    assert.ok(
      !comandaDuringPrepHtml.includes('Água de Coco Natural'),
      'Comanda NÃO pode incluir pedido em Aceite · Preparando'
    );

    // Quiosque marca como Pronto para entrega
    const readyPatchRes = await fetch(`${baseUrl}/api/orders/${order1.id}/status`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opToken}`,
      },
      body: JSON.stringify({ kioskId, newStatus: 'Pronto para entrega' }),
    });
    assert.equal(readyPatchRes.status, 200, 'Quiosque deve conseguir marcar pedido como pronto');
    const pollReady = await (
      await fetch(`${baseUrl}/api/orders?kioskId=${kioskId}&umbrellaNumber=${umbrellaNum}`, {
        headers: { Authorization: `Bearer ${comandaToken}` },
      })
    ).json();
    assert.equal(pollReady.orders[0].status, 'Pronto para entrega');
    const readyHtml = renderToStaticMarkup(
      React.createElement(MobileClientOrdersTracker, {
        kiosk: { ...baseKioskProfile, orders: pollReady.orders },
        activeUmbrella,
      })
    );
    assert.ok(readyHtml.includes('Pronto para entrega'), 'Pedidos deve refletir status Pronto para entrega');
    assert.ok(
      readyHtml.includes(order1.deliveryPin),
      'Pedidos deve exibir PIN de entrega em Pronto para entrega'
    );
    const comandaDuringReadyHtml = renderToStaticMarkup(
      React.createElement(MobileAccountSplitLimit, {
        kiosk: { ...baseKioskProfile, orders: pollReady.orders },
        activeUmbrella,
        currentDeviceId: 'dev_iphone_mariana',
        onUpdateUmbrella: () => {},
      })
    );
    assert.ok(
      !comandaDuringReadyHtml.includes('Água de Coco Natural'),
      'Comanda NÃO pode incluir pedido em Pronto para entrega antes do PIN'
    );

    // =========================================================================
    // CENÁRIOS 3 e 4: Confirmação com PIN de 4 dígitos remove de Pedidos e inclui na Comanda
    // =========================================================================
    console.log('4. Confirmando entrega com PIN de 4 dígitos e verificando transição Pedidos -> Comanda...');
    const deliverRes = await fetch(`${baseUrl}/api/orders/${order1.id}/deliver`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opToken}`,
      },
      body: JSON.stringify({
        kioskId,
        pin: order1.deliveryPin,
        attendantId: opAccount.id,
        attendantName: opAccount.name,
      }),
    });
    const deliverData = await deliverRes.json();
    assert.equal(deliverData.success, true);
    assert.equal(deliverData.order.status, 'Entregue no Guarda-Sol');

    const pollDelivered = await (
      await fetch(`${baseUrl}/api/orders?kioskId=${kioskId}&umbrellaNumber=${umbrellaNum}`, {
        headers: { Authorization: `Bearer ${comandaToken}` },
      })
    ).json();
    assert.equal(getClientInProgressOrders(pollDelivered.orders, activeUmbrella).length, 0);
    assert.equal(getClientDeliveredOrders(pollDelivered.orders, activeUmbrella).length, 1);

    const ordersAfterDeliveryHtml = renderToStaticMarkup(
      React.createElement(MobileClientOrdersTracker, {
        kiosk: { ...baseKioskProfile, orders: pollDelivered.orders },
        activeUmbrella,
      })
    );
    assert.ok(
      ordersAfterDeliveryHtml.includes('Nenhum pedido em andamento.'),
      'Após entrega confirmada por PIN, pedido sai de Pedidos e exibe mensagem exata'
    );
    assert.ok(
      !ordersAfterDeliveryHtml.includes('Água de Coco Natural'),
      'Produto entregue não deve permanecer listado em Pedidos'
    );

    const comandaAfterDeliveryHtml = renderToStaticMarkup(
      React.createElement(MobileAccountSplitLimit, {
        kiosk: { ...baseKioskProfile, orders: pollDelivered.orders },
        activeUmbrella,
        currentDeviceId: 'dev_iphone_mariana',
        onUpdateUmbrella: () => {},
      })
    );
    assert.ok(comandaAfterDeliveryHtml.includes('Água de Coco Natural'), 'Comanda deve exibir nome do produto entregue');
    assert.ok(comandaAfterDeliveryHtml.includes('2x'), 'Comanda deve exibir quantidade do produto entregue');
    assert.ok(comandaAfterDeliveryHtml.includes('R$ 24,00'), 'Comanda deve exibir valor do item entregue (2 x 12,00)');

    // =========================================================================
    // CENÁRIO 6: Sem duplicação no polling e isolamento total entre comandas
    // =========================================================================
    console.log('5. Validando deduplicação no polling e isolamento completo ao abrir nova comanda...');
    let mergedOrders = mergePolledClientOrders([], pollDelivered.orders, umbrellaNum);
    mergedOrders = mergePolledClientOrders(mergedOrders, pollDelivered.orders, umbrellaNum);
    mergedOrders = mergePolledClientOrders([...mergedOrders, ...pollDelivered.orders], pollDelivered.orders, umbrellaNum);
    assert.equal(
      getClientDeliveredOrders(mergedOrders, activeUmbrella).length,
      1,
      'Atualizações repetidas via polling não podem duplicar produtos na Comanda'
    );

    // Simula fechamento e pagamento da comanda 1
    await storage.requestBillClosing({
      kioskId,
      umbrellaNumber: umbrellaNum,
      peopleCount: 1,
      tipIncluded: false,
      paymentMethod: 'card_100',
    });
    await storage.finalizeBillClosing({
      kioskId,
      umbrellaNumber: umbrellaNum,
      paymentEntries: [{ modality: 'debito', amount: 24.0 }],
      posAmountReceived: 24.0,
      closedByAttendantId: opAccount.id,
      closedByAttendantName: opAccount.name,
    });

    const clearedOrders = clearUmbrellaOrders(mergedOrders, umbrellaNum);
    assert.equal(clearedOrders.length, 0, 'Encerramento limpa pedidos locais do guarda-sol');

    // Abre nova comanda no MESMO guarda-sol (#4) para novo cliente
    const clientPhone2 = '21977776666';
    const phoneHash2 = crypto.createHash('sha256').update(clientPhone2).digest('hex');
    const phoneProof2 = serverVerificationService.generateServerToken(
      'cliente',
      String(umbrellaNum),
      'phone',
      phoneHash2,
      '(21) 9****-6666',
      Date.now()
    );
    const checkin2Res = await fetch(`${baseUrl}/api/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrellaNum,
        customerName: 'Rafael Novo Cliente',
        customerPhone: clientPhone2,
        customerPhoneProof: phoneProof2,
        registeredDeviceId: 'dev_iphone_rafael',
      }),
    });
    const checkin2Data = await checkin2Res.json();
    assert.equal(checkin2Data.success, true);
    const comandaToken2 = checkin2Data.comandaToken as string;
    const activeUmbrella2 = checkin2Data.umbrella;

    const pollNewComanda = await (
      await fetch(`${baseUrl}/api/orders?kioskId=${kioskId}&umbrellaNumber=${umbrellaNum}`, {
        headers: { Authorization: `Bearer ${comandaToken2}` },
      })
    ).json();
    assert.equal(pollNewComanda.orders.length, 0, 'Nova comanda deve começar com ZERO pedidos no servidor');

    const newOrdersHtml = renderToStaticMarkup(
      React.createElement(MobileClientOrdersTracker, {
        kiosk: { ...baseKioskProfile, orders: pollNewComanda.orders },
        activeUmbrella: activeUmbrella2,
      })
    );
    assert.ok(newOrdersHtml.includes('Nenhum pedido em andamento.'));

    const newComandaHtml = renderToStaticMarkup(
      React.createElement(MobileAccountSplitLimit, {
        kiosk: { ...baseKioskProfile, orders: pollNewComanda.orders },
        activeUmbrella: activeUmbrella2,
        currentDeviceId: 'dev_iphone_rafael',
        onUpdateUmbrella: () => {},
      })
    );
    assert.ok(!newComandaHtml.includes('Água de Coco Natural'), 'Nova comanda não pode herdar produtos da comanda anterior');
    assert.ok(newComandaHtml.includes('Nenhum produto entregue ainda'), 'Nova comanda inicia sem itens entregues');

    // Garantia adicional: mesmo se houver objeto residual com activeSaleId antigo no cliente, o selector isola pela sessão
    const staleOrderWithOldSale = { ...pollDelivered.orders[0], activeSaleId: activeUmbrella.activeSaleId };
    assert.equal(
      getClientDeliveredOrders([staleOrderWithOldSale], activeUmbrella2).length,
      0,
      'Selector deve isolar pedidos antigos por activeSaleId'
    );

    console.log('   ✓ Todos os 6 cenários de navegação e isolamento das abas foram validados com sucesso!\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      await storage.close();
    } catch {}
    try {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
      if (fs.existsSync(`${testDbPath}-wal`)) fs.unlinkSync(`${testDbPath}-wal`);
      if (fs.existsSync(`${testDbPath}-shm`)) fs.unlinkSync(`${testDbPath}-shm`);
      console.log(`[LIMPEZA] Banco temporário de teste removido: ${testDbFilename}`);
    } catch {}
  }
}

runClientTabsNavigationTests().catch((err) => {
  console.error('\n❌ ERRO NA EXECUÇÃO DOS TESTES DE NAVEGAÇÃO DO CLIENTE:', err);
  process.exit(1);
});
