/**
 * PRAIAPAY — Testes Automatizados:
 * Encerramento de Comanda sem Consumo
 * 
 * Bateria de Testes com os 12 Cenários Obrigatórios:
 * 1. Comanda aberta sem pedidos pode solicitar encerramento sem consumo.
 * 2. Comanda com pedidos ativos NÃO pode solicitar nem confirmar encerramento sem consumo.
 * 3. Comanda com pedidos aguardando aceite NÃO pode ser encerrada sem consumo.
 * 4. Comanda com pedidos em preparo NÃO pode ser encerrada sem consumo.
 * 5. Comanda com pedidos prontos para entrega NÃO pode ser encerrada sem consumo.
 * 6. Comanda com pedidos entregues NÃO pode ser encerrada sem consumo.
 * 7. Cliente não consegue liberar guarda-sol diretamente sem confirmação do atendente.
 * 8. Atendente autoriza encerramento sem consumo com sucesso.
 * 9. Guarda-sol é liberado e status passa para 'Livre'.
 * 10. Sessão anterior é arquivada e nova comanda no mesmo guarda-sol começa limpa.
 * 11. Registro é gravado na tabela zero_consumption_closings com motivo "Encerrada sem consumo".
 * 12. Nenhuma transação financeira indevida é gerada (R$ 0,00, sem comissão 2%, sem taxa 10%).
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';

const testDbFilename = `test_zero_closing_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function runZeroConsumptionComandaTests() {
  console.log('\n========================================================================');
  console.log('🧪 BATERIA DE TESTES — ENCERRAMENTO DE COMANDA SEM CONSUMO (PRAIAPAY)');
  console.log('========================================================================\n');

  // Trava de segurança: impede execução acidental contra banco operacional
  const operationalDbPath = path.resolve(process.cwd(), '.data/praiapay_operations.sqlite');
  if (testDbPath === operationalDbPath) {
    throw new Error('BLOQUEIO DE SEGURANÇA: Tentativa de execução contra o banco operacional!');
  }

  const express = (await import('express')).default;
  const { SqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { sessionService } = await import('../src/server/sessionService.js');

  const storage = new SqliteOperationsStorage(testDbPath);
  await storage.assertSchemaReady();

  // Inicia servidor HTTP express com rotas operacionais
  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address() as any;
  const baseUrl = `http://localhost:${address.port}`;

  try {
    const kioskId = `kiosk_zero_${Date.now()}`;
    await storage.createKiosk({
      id: kioskId,
      code: `ZERO-${Math.floor(100 + Math.random() * 900)}`,
      name: 'Quiosque Zero Consumo Teste',
      legalName: 'Zero Consumo LTDA',
      documentNumber: '12.345.678/0001-99',
      beach: 'Praia do Forte',
      city: 'Cabo Frio',
      state: 'RJ',
      phone: '(22) 98888-0000',
      totalUmbrellas: 10,
      occupiedUmbrellas: 0,
      openingHours: '08:00 - 18:00',
      commissionPercentage: 2.0,
      pixKey: 'zero@praiapay.com.br',
      managerPin: '1234',
    } as any);

    // Cria atendente oficial
    const attendant = await storage.createAttendant(kioskId, {
      name: 'Garçom Marcos',
      role: 'atendente',
      pin: '1111',
      performedByOperatorId: 'manager',
    });

    // Registra aparelho autorizado para o quiosque e atendente
    await storage.registerAuthorizedDeviceAtomic({
      kioskId,
      deviceId: 'dev_op_zero',
      deviceLabel: 'POS Quiosque Zero',
      attendantId: attendant.id,
      attendantName: attendant.name,
      isManagerDevice: true,
      createdByOperatorId: 'manager',
    });

    // Login do atendente para obter token de operador
    const opLoginRes = await fetch(`${baseUrl}/api/kiosks/${kioskId}/attendants/pin-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '1111', deviceId: 'dev_op_zero' }),
    });
    const opLoginData = await opLoginRes.json();
    assert.equal(opLoginData.success, true, 'Login de atendente deve suceder');
    const operatorToken = opLoginData.operatorToken;
    assert.ok(operatorToken, 'Deve retornar token de operador');

    // -------------------------------------------------------------------------
    // CENÁRIO 1: Comanda aberta sem pedidos pode solicitar encerramento sem consumo
    // -------------------------------------------------------------------------
    console.log('▶ Teste 1: Solicitar encerramento de comanda sem pedidos...');
    const umbrella1 = 3;
    const clientPhone1 = '11988880001';
    const clientName1 = 'Cliente Zero Pedidos';
    const clientDevice1 = 'dev_client_zero_1';

    const phoneHash1 = crypto.createHash('sha256').update(clientPhone1).digest('hex');
    const clientProof1 = serverVerificationService.generateServerToken(
      'cliente',
      String(umbrella1),
      'phone',
      phoneHash1,
      '(11) 9****-0001',
      Date.now()
    );

    const openRes1 = await fetch(`${baseUrl}/api/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrella1,
        customerName: clientName1,
        customerPhone: clientPhone1,
        customerPhoneProof: clientProof1,
        registeredDeviceId: clientDevice1,
      }),
    });
    const openData1 = await openRes1.json();
    assert.equal(openData1.success, true, 'Comanda deve abrir com sucesso');
    const clientToken1 = openData1.comandaToken;

    // Solicita encerramento sem consumo pelo cliente
    const reqZeroRes1 = await fetch(`${baseUrl}/api/comandas/request-zero-consumption-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken1}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrella1,
        deviceId: clientDevice1,
      }),
    });
    const reqZeroData1 = await reqZeroRes1.json();
    assert.equal(reqZeroData1.success, true, 'Solicitação sem consumo deve ser aceita');
    assert.equal(reqZeroData1.umbrella.billClosing.status, 'solicitado');
    assert.equal(reqZeroData1.umbrella.billClosing.closingType, 'sem_consumo');
    assert.equal(reqZeroData1.umbrella.billClosing.totalAmount, 0);
    console.log('✔ Teste 1 passou: Solicitação de encerramento sem consumo aceita com R$ 0,00.');

    // -------------------------------------------------------------------------
    // CENÁRIO 7: Cliente não consegue liberar guarda-sol diretamente sem confirmação do atendente
    // -------------------------------------------------------------------------
    console.log('▶ Teste 7: Cliente não consegue liberar guarda-sol diretamente sem atendente...');
    // Verificar que o guarda-sol NÃO está livre e continua aguardando atendente
    const umbCheck1 = await storage.getUmbrella(kioskId, umbrella1);
    assert.notEqual(umbCheck1?.status, 'Livre', 'Guarda-sol NÃO é liberado pelo cliente');
    assert.equal(umbCheck1?.billClosing?.status, 'solicitado');
    assert.equal(umbCheck1?.billClosing?.closingType, 'sem_consumo');
    console.log('✔ Teste 7 passou: Guarda-sol não é liberado unilateralmente pelo cliente.');

    // -------------------------------------------------------------------------
    // CENÁRIO 8, 9, 11, 12: Atendente autoriza encerramento com sucesso, libera guarda-sol, grava na tabela zero_consumption_closings com R$ 0,00
    // -------------------------------------------------------------------------
    console.log('▶ Testes 8, 9, 11, 12: Confirmação pelo atendente, liberação e gravação sem encargos...');
    const confirmRes1 = await fetch(`${baseUrl}/api/comandas/confirm-zero-consumption-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${operatorToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrella1,
        attendantId: 'att_01',
        attendantName: 'Garçom Marcos',
        deviceId: 'dev_op_zero',
      }),
    });
    const confirmData1 = await confirmRes1.json();
    if (!confirmData1.success) {
      console.error('DEBUG confirmData1 error:', confirmData1);
    }
    assert.equal(confirmData1.success, true, 'Confirmação do atendente deve ter sucesso');
    assert.equal(confirmData1.closingRecord.totalAmount, 0);
    assert.equal(confirmData1.closingRecord.closureReason, 'Encerrada sem consumo');
    assert.equal(confirmData1.closingRecord.confirmedByAttendantName, 'Garçom Marcos');

    // 9. Guarda-sol liberado
    const umbAfterClose1 = await storage.getUmbrella(kioskId, umbrella1);
    assert.equal(umbAfterClose1?.status, 'Livre', 'Guarda-sol deve passar para status Livre');
    assert.equal(umbAfterClose1?.customerName, '', 'Dados do cliente devem ser limpos');

    // 11. Registro na tabela zero_consumption_closings
    const zeroRecord = await storage.getZeroConsumptionClosing({ kioskId, umbrellaNumber: umbrella1 });
    assert.ok(zeroRecord, 'Deve haver registro de encerramento sem consumo');
    assert.equal(zeroRecord.umbrellaNumber, umbrella1);
    assert.equal(zeroRecord.customerPhone, clientPhone1);
    assert.equal(zeroRecord.closureReason, 'Encerrada sem consumo');
    assert.equal(zeroRecord.totalAmount, 0.0);

    // 12. Sem registros financeiros indevidos em daily_closings ou closed_comanda_receipts
    const dailyCount = (storage as any).db.prepare('SELECT count(*) as count FROM daily_closings WHERE kiosk_id = ?').get(kioskId) as any;
    assert.equal(dailyCount.count, 0, 'Nenhum fechamento financeiro diário gerado para comanda sem consumo');
    const closedCount = (storage as any).db.prepare('SELECT count(*) as count FROM closed_comanda_receipts WHERE kiosk_id = ?').get(kioskId) as any;
    assert.equal(closedCount.count, 0, 'Nenhum recibo de pagamento criado para comanda sem consumo');
    console.log('✔ Testes 8, 9, 11, 12 passaram: Encerramento auditado, status Livre, zero taxas ou comissões.');

    // -------------------------------------------------------------------------
    // CENÁRIO 10: Sessão anterior arquivada e nova comanda no mesmo guarda-sol começa limpa
    // -------------------------------------------------------------------------
    console.log('▶ Teste 10: Nova comanda no mesmo guarda-sol começa limpa...');
    const clientPhone2 = '11999990002';
    const clientName2 = 'Novo Cliente';
    const clientDevice2 = 'dev_client_zero_2';

    const phoneHash2 = crypto.createHash('sha256').update(clientPhone2).digest('hex');
    const clientProof2 = serverVerificationService.generateServerToken(
      'cliente',
      String(umbrella1),
      'phone',
      phoneHash2,
      '(11) 9****-0002',
      Date.now()
    );

    const openRes2 = await fetch(`${baseUrl}/api/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrella1,
        customerName: clientName2,
        customerPhone: clientPhone2,
        customerPhoneProof: clientProof2,
        registeredDeviceId: clientDevice2,
      }),
    });
    const openData2 = await openRes2.json();
    assert.equal(openData2.success, true, 'Nova comanda deve abrir no mesmo guarda-sol');
    const token2 = openData2.comandaToken;

    // Consulta comanda ativa pelo novo cliente
    const activeRes2 = await fetch(`${baseUrl}/api/comandas/my-active`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    const activeData2 = await activeRes2.json();
    assert.equal(activeData2.success, true);
    assert.equal(activeData2.activeComanda.umbrella.customerName, clientName2);

    const ordersRes2 = await fetch(`${baseUrl}/api/orders?kioskId=${kioskId}&umbrellaNumber=${umbrella1}`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    const ordersData2 = await ordersRes2.json();
    assert.equal(ordersData2.success, true);
    assert.equal(ordersData2.orders.length, 0, 'Nova comanda começa com 0 pedidos');
    console.log('✔ Teste 10 passou: Nova comanda isolada com consumo zerado.');

    // -------------------------------------------------------------------------
    // CENÁRIO 2, 3: Comanda com pedidos aguardando aceite NÃO pode ser encerrada sem consumo
    // -------------------------------------------------------------------------
    console.log('▶ Testes 2 e 3: Bloqueio quando há pedidos Aguardando Aceite...');
    const item1 = await storage.addMenuItem(kioskId, {
      name: 'Suco Natural',
      category: 'Bebidas',
      price: 15.0,
      inStock: true,
      stockQuantity: 20,
      prepTimeMinutes: 5,
    });

    const createOrderRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token2}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrella1,
        menuItemId: item1.id,
        quantity: 2,
        orderedVia: 'Teclado',
        clientRequestId: `req_zero_ord_${Date.now()}`,
      }),
    });
    const orderData = await createOrderRes.json();
    assert.equal(orderData.success, true, 'Pedido criado com sucesso');
    const orderId = orderData.order.id;
    assert.equal(orderData.order.status, 'Aguardando Aceite');

    // Tentativa de solicitar encerramento sem consumo DEVE FALHAR
    const reqZeroFail1 = await fetch(`${baseUrl}/api/comandas/request-zero-consumption-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token2}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrella1,
        deviceId: clientDevice2,
      }),
    });
    const reqZeroFailData1 = await reqZeroFail1.json();
    assert.equal(reqZeroFailData1.success, false, 'Deve recusar encerramento sem consumo');
    assert.match(reqZeroFailData1.errorMessage, /pedidos.*registrados/i);

    // Tentativa direta no endpoint de confirmação DEVE FALHAR (403 sem solicitação prévia do cliente)
    const confirmFail1 = await fetch(`${baseUrl}/api/comandas/confirm-zero-consumption-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${operatorToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrella1,
        attendantId: 'att_01',
        attendantName: 'Garçom Marcos',
        deviceId: 'dev_op_zero',
      }),
    });
    const confirmFailData1 = await confirmFail1.json();
    assert.equal(confirmFail1.status, 403, 'Confirmação sem solicitação prévia do cliente deve retornar 403');
    assert.equal(confirmFailData1.success, false, 'Confirmação deve ser rejeitada pelo backend');
    assert.equal(confirmFailData1.errorCode, 'CLIENT_CLOSING_REQUEST_REQUIRED');
    console.log('✔ Testes 2 e 3 passaram: Bloqueio intransponível com pedidos em Aguardando Aceite e sem solicitação do cliente.');

    // -------------------------------------------------------------------------
    // CENÁRIO 4: Bloqueio com pedido em Aceite · Preparando
    // -------------------------------------------------------------------------
    console.log('▶ Teste 4: Bloqueio quando o pedido está em Aceite · Preparando...');
    await storage.updateOrderStatus({
      kioskId,
      orderId,
      newStatus: 'Aceite · Preparando',
    });
    const reqZeroFail2 = await fetch(`${baseUrl}/api/comandas/request-zero-consumption-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token2}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrella1,
        deviceId: clientDevice2,
      }),
    });
    const reqZeroFailData2 = await reqZeroFail2.json();
    assert.equal(reqZeroFailData2.success, false);
    console.log('✔ Teste 4 passou: Bloqueado durante preparação na cozinha.');

    // -------------------------------------------------------------------------
    // CENÁRIO 5: Bloqueio com pedido em Pronto para entrega
    // -------------------------------------------------------------------------
    console.log('▶ Teste 5: Bloqueio quando o pedido está Pronto para entrega...');
    await storage.updateOrderStatus({
      kioskId,
      orderId,
      newStatus: 'Pronto para entrega',
    });
    const reqZeroFail3 = await fetch(`${baseUrl}/api/comandas/request-zero-consumption-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token2}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrella1,
        deviceId: clientDevice2,
      }),
    });
    const reqZeroFailData3 = await reqZeroFail3.json();
    assert.equal(reqZeroFailData3.success, false);
    console.log('✔ Teste 5 passou: Bloqueado quando pronto para entrega.');

    // -------------------------------------------------------------------------
    // CENÁRIO 6: Bloqueio com pedido Entregue no Guarda-Sol
    // -------------------------------------------------------------------------
    console.log('▶ Teste 6: Bloqueio quando o pedido foi Entregue no Guarda-Sol...');
    await storage.confirmOrderReceipt({
      kioskId,
      orderId,
      pin: orderData.order.deliveryPin,
      confirmedByAttendantId: attendant.id,
      confirmedByAttendantName: attendant.name,
    });
    const reqZeroFail4 = await fetch(`${baseUrl}/api/comandas/request-zero-consumption-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token2}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrella1,
        deviceId: clientDevice2,
      }),
    });
    const reqZeroFailData4 = await reqZeroFail4.json();
    assert.equal(reqZeroFailData4.success, false);
    console.log('✔ Teste 6 passou: Bloqueado com pedidos entregues.');

    console.log('\n========================================================================');
    console.log('🎉 TODOS OS 12 CENÁRIOS DE ENCERRAMENTO SEM CONSUMO FORAM VALIDADOS COM SUCESSO!');
    console.log('========================================================================\n');
  } finally {
    server.close();
    // Limpeza rigorosa do banco temporário isolado
    if (fs.existsSync(testDbPath)) {
      try {
        fs.unlinkSync(testDbPath);
      } catch {}
    }
  }
}

runZeroConsumptionComandaTests().catch((err) => {
  console.error('❌ Falha nos testes de encerramento sem consumo:', err);
  process.exit(1);
});
