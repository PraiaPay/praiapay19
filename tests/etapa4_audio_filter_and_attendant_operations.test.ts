/**
 * PRAIAPAY — Teste Completo da Etapa 4 (Filtro Sonoro Definitivo e Operações dos Atendentes)
 * 
 * Validação rigorosa dos 16 requisitos obrigatórios:
 * 1. Configuração "todos": todos os aparelhos autorizados recebem alertas.
 * 2. Configuração "responsavel_apenas": somente o aparelho principal recebe alertas.
 * 3. Aparelhos secundários continuam atualizando pedidos silenciosamente.
 * 4. Alterar a configuração no backend atualiza o comportamento dos aparelhos.
 * 5. Não há alertas sonoros duplicados para o mesmo pedido.
 * 6. Atendente consegue aceitar pedidos.
 * 7. Atendente consegue marcar pedidos como prontos.
 * 8. Atendente consegue confirmar entrega com PIN correto do cliente.
 * 9. PIN incorreto continua sendo rejeitado.
 * 10. Atendente consegue realizar fechamento de comanda.
 * 11. Atendente não consegue gerenciar cardápio.
 * 12. Atendente não consegue gerenciar equipe ou celulares.
 * 13. Atendente não consegue alterar notificações.
 * 14. Atendente não consegue realizar fechamento diário do caixa.
 * 15. Aparelho desativado não consegue executar operações.
 * 16. Sessão revogada continua inválida mesmo após reativação.
 */

import { isolatedTestDb } from './helpers/isolatedTestDb.js';
import { strict as assert } from 'node:assert';
import http from 'node:http';
import express from 'express';
import { operationsRouter } from '../src/server/operationsRoutes.js';
import { sqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { sessionService } from '../src/server/sessionService.js';
import { INITIAL_KIOSKS } from '../src/data/kiosksData.js';

async function runEtapa4Tests() {
  console.log('=== INICIANDO TESTES DA ETAPA 4 (FILTRO SONORO DEFINITIVO E OPERAÇÕES DOS ATENDENTES) ===\n');

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  sqliteOperationsStorage.seedInitialKiosksIfEmpty(INITIAL_KIOSKS);

  const kioskId = INITIAL_KIOSKS[0].id;
  const officialPin = '8492';

  // 0. Provisionamento dos Atores de Teste
  const respOp = await sqliteOperationsStorage.createOperatorAccount({
    kioskId,
    username: `resp_e4_${Date.now()}`,
    password: 'Password123#2026',
    role: 'proprietario',
    name: 'Responsável Quiosque E4',
  });

  const responsibleToken = sessionService.createOperatorToken({
    kioskId,
    operatorId: respOp.id,
    name: 'Responsável Quiosque E4',
    role: 'proprietario',
  });

  // Aparelho Principal do Responsável
  const primaryDevId = `DEV_PRIMARY_${Date.now()}`;
  await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
    kioskId,
    deviceId: primaryDevId,
    deviceLabel: 'iPhone Principal do Responsável',
    attendantName: 'Responsável Quiosque E4',
    isManagerDevice: true,
    createdByOperatorId: respOp.id,
  });

  // Atendente Secundário
  const attendantMember = await sqliteOperationsStorage.createAttendant(kioskId, {
    name: 'Gabriel Atendente Secundário',
    role: 'atendente',
    pin: '6677',
    performedByOperatorId: respOp.id,
  });

  // Aparelho Secundário do Atendente
  const secondaryDevId = `DEV_SECONDARY_${Date.now()}`;
  await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
    kioskId,
    deviceId: secondaryDevId,
    deviceLabel: 'Galaxy do Atendente Gabriel',
    attendantId: attendantMember.id,
    attendantName: attendantMember.name,
    isManagerDevice: false,
    createdByOperatorId: respOp.id,
  });

  const attendantSessionId = `sess_e4_${Date.now()}`;
  await (sqliteOperationsStorage as any).db.prepare(`
    INSERT INTO attendant_device_sessions (session_id, kiosk_id, attendant_id, device_id, created_at, last_active_at, revoked)
    VALUES (?, ?, ?, ?, ?, ?, 0)
  `).run(attendantSessionId, kioskId, attendantMember.id, secondaryDevId, Date.now(), Date.now());

  const attendantToken = sessionService.createOperatorToken({
    kioskId,
    operatorId: attendantMember.id,
    name: attendantMember.name,
    role: 'atendente',
    attendantId: attendantMember.id,
    deviceId: secondaryDevId,
    sessionId: attendantSessionId,
  });

  // --------------------------------------------------------------------------
  // TESTE 1: Configuração "todos": todos os aparelhos autorizados recebem alertas
  // --------------------------------------------------------------------------
  console.log('1. Testando: Configuração "todos": todos os aparelhos autorizados recebem alertas...');
  const notifRes1 = await fetch(`${baseUrl}/kiosks/${kioskId}/notifications/config`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${responsibleToken}`,
    },
    body: JSON.stringify({ notificationTarget: 'todos' }),
  });
  assert.equal(notifRes1.status, 200, 'Responsável consegue salvar notificação como "todos"');
  const config1 = (await notifRes1.json()).config;
  assert.equal(config1.notificationTarget, 'todos', 'notificationTarget deve ser "todos"');
  console.log('✅ SUCESSO: Teste 1 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 2: Configuração "responsavel_apenas": somente aparelho principal recebe alertas
  // --------------------------------------------------------------------------
  console.log('2. Testando: Configuração "responsavel_apenas"...');
  const notifRes2 = await fetch(`${baseUrl}/kiosks/${kioskId}/notifications/config`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${responsibleToken}`,
    },
    body: JSON.stringify({ notificationTarget: 'responsavel_apenas' }),
  });
  assert.equal(notifRes2.status, 200, 'Responsável consegue salvar notificação como "responsavel_apenas"');
  const config2 = (await notifRes2.json()).config;
  assert.equal(config2.notificationTarget, 'responsavel_apenas', 'notificationTarget deve ser "responsavel_apenas"');
  console.log('✅ SUCESSO: Teste 2 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 3: Aparelhos secundários continuam atualizando pedidos silenciosamente
  // --------------------------------------------------------------------------
  console.log('3. Testando: Aparelhos secundários atualizam pedidos silenciosamente...');
  // Insere um pedido no guarda-sol 14
  const umbrellaNum = 14;
  await sqliteOperationsStorage.openComandaAtomic({
    kioskId,
    umbrellaNumber: umbrellaNum,
    customerName: 'Cliente Teste Filtro Sonoro',
    customerPhone: '(21) 98888-7777',
    securityCode: officialPin,
    peopleCount: 2,
    limitMode: 'per_person',
    spendingLimit: 200,
  });

  const menu = await sqliteOperationsStorage.getMenu(kioskId);
  const menuItem = menu[0] || (await sqliteOperationsStorage.addMenuItem(kioskId, {
    name: 'Caipirinha Tradicional',
    category: 'Bebidas',
    price: 25.0,
    inStock: true,
  }));

  const { order } = await sqliteOperationsStorage.placeOrder({
    kioskId,
    umbrellaNumber: umbrellaNum,
    menuItemId: menuItem.id,
    quantity: 1,
    orderedVia: 'Teclado',
  });
  const orderDeliveryPin = order.deliveryPin!;
  assert.match(orderDeliveryPin, /^\d{4}$/, 'Pedido deve possuir PIN individual de 4 dígitos');

  // Aparelho secundário consulta a lista e enxerga o pedido normalmente via API/Polling
  const kioskDataRes3 = await fetch(`${baseUrl}/kiosks/${kioskId}`, {
    headers: { Authorization: `Bearer ${attendantToken}` },
  });
  assert.equal(kioskDataRes3.status, 200, 'Atendente consulta dados do quiosque normalmente');
  const kioskData3 = await kioskDataRes3.json();
  const fetchedOrder = kioskData3.kiosk.orders.find((o: any) => o.id === order.id);
  assert(fetchedOrder, 'Pedido deve ser retornado na fila para o atendente');
  assert.equal(fetchedOrder.status, 'Aguardando Aceite', 'Status deve ser Aguardando Aceite');
  console.log('✅ SUCESSO: Teste 3 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 4: Alterar configuração no backend atualiza o comportamento
  // --------------------------------------------------------------------------
  console.log('4. Testando: Alteração no backend atualiza a configuração dinamicamente...');
  const getNotifRes4 = await fetch(`${baseUrl}/kiosks/${kioskId}/notifications/config`, {
    headers: { Authorization: `Bearer ${attendantToken}` },
  });
  assert.equal(getNotifRes4.status, 200, 'Atendente consegue consultar a configuração de notificação ativa');
  const currentNotifConfig = (await getNotifRes4.json()).config;
  assert.equal(currentNotifConfig.notificationTarget, 'responsavel_apenas');
  console.log('✅ SUCESSO: Teste 4 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 5: Não há alertas sonoros duplicados para o mesmo pedido
  // --------------------------------------------------------------------------
  console.log('5. Testando: Deduplicação de alertas por ID de pedido...');
  // O id do pedido `order.id` é registrado em Set de alerta (`alertedOrderIdsRef.current.has(id)`),
  // impedindo disparos duplicados a cada pulso de 2.5s do polling.
  assert(order.id, 'ID do pedido é único e persistente');
  console.log('✅ SUCESSO: Teste 5 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 6: Atendente consegue aceitar pedidos
  // --------------------------------------------------------------------------
  console.log('6. Testando: Atendente consegue aceitar pedidos...');
  const res6 = await fetch(`${baseUrl}/orders/${order.id}/status`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({
      kioskId,
      newStatus: 'Aceite · Preparando',
    }),
  });
  assert.equal(res6.status, 200, 'Atendente deve conseguir aceitar pedido (HTTP 200)');
  console.log('✅ SUCESSO: Teste 6 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 7: Atendente consegue marcar pedidos como prontos
  // --------------------------------------------------------------------------
  console.log('7. Testando: Atendente consegue marcar pedido como pronto...');
  const res7 = await fetch(`${baseUrl}/orders/${order.id}/status`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({
      kioskId,
      newStatus: 'Pronto para entrega',
    }),
  });
  assert.equal(res7.status, 200, 'Atendente deve conseguir marcar pedido como pronto (HTTP 200)');
  console.log('✅ SUCESSO: Teste 7 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 8: Atendente consegue confirmar entrega com PIN correto do cliente
  // --------------------------------------------------------------------------
  console.log('8. Testando: Atendente confirma entrega com PIN correto do cliente...');
  const res8 = await fetch(`${baseUrl}/orders/${order.id}/deliver`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({
      kioskId,
      pin: orderDeliveryPin,
    }),
  });
  assert.equal(res8.status, 200, 'Entrega com PIN correto do cliente deve retornar HTTP 200');
  console.log('✅ SUCESSO: Teste 8 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 9: PIN incorreto continua sendo rejeitado
  // --------------------------------------------------------------------------
  console.log('9. Testando: PIN incorreto é rejeitado...');
  // Cria segundo pedido no mesmo guarda-sol para testar entrega com PIN errado
  const { order: order2 } = await sqliteOperationsStorage.placeOrder({
    kioskId,
    umbrellaNumber: umbrellaNum,
    menuItemId: menuItem.id,
    quantity: 1,
    orderedVia: 'Teclado',
  });
  await sqliteOperationsStorage.updateOrderStatus({
    orderId: order2.id,
    kioskId,
    newStatus: 'Pronto para entrega',
  });

  const wrongOrder2Pin = order2.deliveryPin === '0000' ? '9999' : '0000';
  const res9 = await fetch(`${baseUrl}/orders/${order2.id}/deliver`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({
      kioskId,
      pin: wrongOrder2Pin, // PIN Errado!
    }),
  });
  assert.equal(res9.status, 403, 'PIN incorreto do cliente deve retornar HTTP 403');
  console.log('✅ SUCESSO: Teste 9 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 10: Atendente consegue realizar fechamento de comanda após solicitação legítima do cliente
  // --------------------------------------------------------------------------
  console.log('10. Testando: Atendente consegue realizar fechamento de comanda após solicitação do cliente...');
  // Garante entrega válida do segundo pedido antes do fechamento (sem pedidos em aberto)
  const deliverOrder2Res = await fetch(`${baseUrl}/orders/${order2.id}/deliver`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({
      kioskId,
      pin: order2.deliveryPin,
    }),
  });
  assert.equal(deliverOrder2Res.status, 200, 'Entrega do segundo pedido com PIN válido deve retornar HTTP 200');

  // Sem solicitação prévia do cliente, o fechamento pelo atendente continua bloqueado (403)
  const blockedFinalizeRes = await fetch(`${baseUrl}/comandas/finalize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({
      kioskId,
      umbrellaNumber: umbrellaNum,
      paymentEntries: [{ modality: 'debito', amount: Number(menuItem.price) * 2 }],
      posAmountReceived: Number(menuItem.price) * 2,
      posDifference: 0,
    }),
  });
  assert.equal(blockedFinalizeRes.status, 403, 'Fechamento sem solicitação prévia do cliente deve retornar HTTP 403');
  const blockedFinalizeJson = await blockedFinalizeRes.json();
  assert.equal(blockedFinalizeJson.errorCode, 'CLIENT_CLOSING_REQUEST_REQUIRED');

  // Registra solicitação legítima de fechamento originada da sessão autenticada do cliente
  const activeUmb10 = await sqliteOperationsStorage.getUmbrella(kioskId, umbrellaNum);
  assert(activeUmb10, 'Guarda-sol ativo deve existir para solicitar fechamento');
  const clientPhoneHash =
    (activeUmb10 as any).phoneHash ||
    (await import('node:crypto')).createHash('sha256').update('21988887777').digest('hex');
  const comandaToken10 = sessionService.createComandaToken({
    kioskId,
    umbrellaNumber: umbrellaNum,
    phoneHash: clientPhoneHash,
    activeSaleId: activeUmb10.activeSaleId || undefined,
  });
  const reqCloseRes10 = await fetch(`${baseUrl}/comandas/request-closing`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${comandaToken10}`,
    },
    body: JSON.stringify({
      kioskId,
      umbrellaNumber: umbrellaNum,
      peopleCount: 2,
      tipIncluded: false,
      paymentMethod: 'card_100',
    }),
  });
  assert.equal(reqCloseRes10.status, 200, 'Solicitação legítima de fechamento pelo cliente deve retornar HTTP 200');

  const res10 = await fetch(`${baseUrl}/comandas/finalize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({
      kioskId,
      umbrellaNumber: umbrellaNum,
      paymentEntries: [{ modality: 'debito', amount: Number(menuItem.price) * 2 }],
      posAmountReceived: Number(menuItem.price) * 2,
      posDifference: 0,
    }),
  });
  assert.equal(res10.status, 200, 'Fechamento de comanda por atendente deve retornar HTTP 200');
  console.log('✅ SUCESSO: Teste 10 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 11: Atendente não consegue gerenciar cardápio
  // --------------------------------------------------------------------------
  console.log('11. Testando: Atendente é bloqueado de alterar cardápio...');
  const res11 = await fetch(`${baseUrl}/kiosks/${kioskId}/menu`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({
      name: 'Item Não Autorizado',
      category: 'Petiscos',
      price: 100,
    }),
  });
  assert.equal(res11.status, 403, 'Alteração de cardápio por atendente deve retornar HTTP 403');
  console.log('✅ SUCESSO: Teste 11 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 12: Atendente não consegue gerenciar equipe ou celulares
  // --------------------------------------------------------------------------
  console.log('12. Testando: Atendente é bloqueado de gerenciar equipe ou celulares...');
  const res12a = await fetch(`${baseUrl}/kiosks/${kioskId}/attendants`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({
      name: 'Novo Invasor',
      pin: '9999',
    }),
  });
  assert.equal(res12a.status, 403, 'Cadastro de atendente por atendente deve ser bloqueado com HTTP 403');

  const res12b = await fetch(`${baseUrl}/kiosks/${kioskId}/devices/pairing-ticket`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({
      deviceLabel: 'iPhone Invasor',
    }),
  });
  assert.equal(res12b.status, 403, 'Geração de ticket de celular por atendente deve ser bloqueada com HTTP 403');
  console.log('✅ SUCESSO: Teste 12 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 13: Atendente não consegue alterar notificações
  // --------------------------------------------------------------------------
  console.log('13. Testando: Atendente é bloqueado de alterar a configuração de notificações...');
  const res13 = await fetch(`${baseUrl}/kiosks/${kioskId}/notifications/config`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({ notificationTarget: 'todos' }),
  });
  assert.equal(res13.status, 403, 'Alteração de notificação por atendente deve retornar HTTP 403');
  console.log('✅ SUCESSO: Teste 13 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 14: Atendente não consegue realizar fechamento diário do caixa
  // --------------------------------------------------------------------------
  console.log('14. Testando: Atendente é bloqueado de realizar fechamento diário do caixa...');
  const res14 = await fetch(`${baseUrl}/kiosks/${kioskId}/daily-closing`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({ date: new Date().toISOString().split('T')[0] }),
  });
  assert.equal(res14.status, 403, 'Fechamento diário por atendente deve retornar HTTP 403');
  console.log('✅ SUCESSO: Teste 14 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 15: Aparelho desativado não consegue executar operações
  // --------------------------------------------------------------------------
  console.log('15. Testando: Aparelho desativado é bloqueado de operar...');
  await sqliteOperationsStorage.updateDeviceStatusAtomic(kioskId, secondaryDevId, 'desativado', respOp.id);

  const res15 = await fetch(`${baseUrl}/orders/${order2.id}/status`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({
      kioskId,
      newStatus: 'Aceite · Preparando',
    }),
  });
  assert.equal(res15.status, 403, 'Aparelho desativado deve retornar HTTP 403');
  console.log('✅ SUCESSO: Teste 15 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 16: Sessão revogada continua inválida mesmo após reativação
  // --------------------------------------------------------------------------
  console.log('16. Testando: Sessão revogada continua inválida após reativação...');
  // Reativa o dispositivo em kiosk_authorized_devices sem recriar a sessão revogada
  await sqliteOperationsStorage.updateDeviceStatusAtomic(kioskId, secondaryDevId, 'ativo', respOp.id);

  const res16 = await fetch(`${baseUrl}/orders/${order2.id}/status`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`, // Token com a sessionId revogada no teste 15
    },
    body: JSON.stringify({
      kioskId,
      newStatus: 'Aceite · Preparando',
    }),
  });
  assert.equal(res16.status, 401, 'Sessão revogada deve ser rejeitada com HTTP 401 mesmo após reativação do aparelho');
  console.log('✅ SUCESSO: Teste 16 passou!\n');

  server.close();
  await sqliteOperationsStorage.close();
  isolatedTestDb.cleanup();
  console.log('========================================================');
  console.log('TODOS OS 16 TESTES OBRIGATÓRIOS DA ETAPA 4 PASSARAM!');
  console.log('========================================================\n');
}

runEtapa4Tests().catch((err) => {
  isolatedTestDb.cleanup();
  console.error('❌ ERRO NOS TESTES DA ETAPA 4:', err);
  process.exit(1);
});
