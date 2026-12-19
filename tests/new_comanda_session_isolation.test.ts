/**
 * PRAIAPAY — Testes Automatizados:
 * Isolamento Absoluto entre Comandas Diferentes e Preservação de Extratos Anteriores
 * 
 * Cobertura Completa dos 10 Cenários Obrigatórios:
 * 1. Cliente encerra uma comanda com consumo e pagamento.
 * 2. Extrato finalizado permanece disponível ao proprietário.
 * 3. Uma nova comanda é aberta no mesmo guarda-sol.
 * 4. Nova comanda começa com consumo zerado.
 * 5. Acompanhamento em tempo real não mostra produtos da comanda anterior.
 * 6. Cliente realiza um novo pedido e somente esse pedido aparece no acompanhamento atual.
 * 7. Atualizar a página (novo polling/getOrders) não recupera o histórico antigo como consumo atual.
 * 8. O extrato antigo continua acessível somente ao cliente proprietário (via closed-receipt / phoneHash).
 * 9. Outro cliente não consegue acessar o extrato anterior (isolamento por phoneHash e titularidade).
 * 10. Os dados das duas comandas permanecem separados no banco (recibo imutável + pedidos arquivados vs novos pedidos ativos).
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';

const testDbFilename = `test_isolation_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function runNewComandaSessionIsolationTests() {
  console.log('\n========================================================================');
  console.log('🧪 BATERIA DE TESTES — ISOLAMENTO ABSOLUTO ENTRE COMANDAS (PRAIAPAY)');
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

  // Inicia servidor HTTP express real para testar rotas e tokens
  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address() as any;
  const baseUrl = `http://localhost:${address.port}`;

  try {
    const kioskId = `kiosk_test_iso_${Date.now()}`;
    await storage.createKiosk({
      id: kioskId,
      code: 'ORLA-ISO-100',
      name: 'Quiosque Isolamento Teste',
      legalName: 'Isolamento Teste LTDA',
      documentNumber: '12.345.678/0001-99',
      beach: 'Praia de Bertioga',
      city: 'Bertioga',
      state: 'SP',
      phone: '(13) 98888-0000',
      totalUmbrellas: 20,
      managerPin: '1234',
    } as any);

    // Adiciona atendente oficial
    const attendant = await storage.createAttendant(kioskId, {
      name: 'Atendente Carlos',
      role: 'atendente',
      pin: '1111',
      performedByOperatorId: 'manager',
    });

    // Login do operador para obter token de quiosque
    const loginRes = await fetch(`${baseUrl}/api/kiosks/${kioskId}/attendants/pin-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '1111', deviceId: 'dev_pos_atd' }),
    });
    const loginData = await loginRes.json();
    const opToken = loginData.operatorToken;
    assert.ok(opToken, 'Token do operador deve ser gerado');

    // Cadastra itens no cardápio
    const item1 = await storage.addMenuItem(kioskId, {
      name: 'Porção de Pastel (6 un)',
      category: 'Petiscos',
      price: 35.0,
      inStock: true,
      stockQuantity: 20,
      prepTimeMinutes: 10,
    });
    const item2 = await storage.addMenuItem(kioskId, {
      name: 'Água de Coco Gelada',
      category: 'Bebidas',
      price: 10.0,
      inStock: true,
      stockQuantity: 50,
      prepTimeMinutes: 2,
    });

    const umbrellaNum = 15;
    const clientPhone1 = '11988881111';
    const phoneHash1 = crypto.createHash('sha256').update(clientPhone1).digest('hex');
    const clientProof1 = serverVerificationService.generateServerToken(
      'cliente',
      String(umbrellaNum),
      'phone',
      phoneHash1,
      '(11) 9****-1111',
      Date.now()
    );

    // =========================================================================
    // CENÁRIO 1: Cliente 1 abre comanda no Guarda-Sol 15, consome e encerra
    // =========================================================================
    console.log('1. Abrindo Comanda #1 no Guarda-Sol 15 e realizando pedidos...');
    const checkin1Res = await fetch(`${baseUrl}/api/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrellaNum,
        customerName: 'Cliente Sessão 1',
        customerPhone: clientPhone1,
        customerPhoneProof: clientProof1,
        registeredDeviceId: 'dev_client_1',
      }),
    });
    const checkin1Data = await checkin1Res.json();
    assert.equal(checkin1Data.success, true);
    const token1 = checkin1Data.comandaToken;
    assert.ok(token1, 'Token da Comanda 1 deve ser emitido');

    // Cliente 1 faz dois pedidos
    const ord1Res = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token1}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrellaNum,
        menuItemId: item1.id,
        quantity: 1,
        orderedVia: 'Teclado',
        clientRequestId: `req_iso_1_${Date.now()}`,
      }),
    });
    const ord1Data = await ord1Res.json();
    assert.equal(ord1Data.success, true);
    const order1Id = ord1Data.order.id;

    const ord2Res = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token1}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrellaNum,
        menuItemId: item2.id,
        quantity: 2,
        orderedVia: 'Teclado',
        clientRequestId: `req_iso_2_${Date.now()}`,
      }),
    });
    const ord2Data = await ord2Res.json();
    assert.equal(ord2Data.success, true);
    const order2Id = ord2Data.order.id;

    // Atendente aceita, prepara e entrega os pedidos com o PIN
    await storage.updateOrderStatus({ kioskId, orderId: order1Id, newStatus: 'Pronto para entrega' });
    await storage.confirmOrderReceipt({
      kioskId,
      orderId: order1Id,
      pin: ord1Data.order.deliveryPin,
      confirmedByAttendantId: attendant.id,
      confirmedByAttendantName: attendant.name,
    });

    await storage.updateOrderStatus({ kioskId, orderId: order2Id, newStatus: 'Pronto para entrega' });
    await storage.confirmOrderReceipt({
      kioskId,
      orderId: order2Id,
      pin: ord2Data.order.deliveryPin,
      confirmedByAttendantId: attendant.id,
      confirmedByAttendantName: attendant.name,
    });

    // Cliente 1 solicita fechamento
    await storage.requestBillClosing({
      kioskId,
      umbrellaNumber: umbrellaNum,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });

    // Atendente finaliza o pagamento na maquininha
    const finalizeRes = await storage.finalizeBillClosing({
      kioskId,
      umbrellaNumber: umbrellaNum,
      paymentEntries: [{ modality: 'debito', amount: 60.5 }],
      posAmountReceived: 60.5,
      closedByAttendantId: attendant.id,
      closedByAttendantName: attendant.name,
    });
    assert.equal(finalizeRes.alreadyFinalized, false);
    console.log('   ✓ Comanda #1 finalizada e paga com sucesso.');

    // =========================================================================
    // CENÁRIO 2: Extrato finalizado permanece disponível para o Cliente 1
    // =========================================================================
    console.log('\n2. Verificando que o extrato finalizado permanece disponível para o Cliente 1...');
    const receipt1 = await storage.getLatestClosedReceipt({
      kioskId,
      umbrellaNumber: umbrellaNum,
      phoneHash: crypto.createHash('sha256').update(clientPhone1).digest('hex'),
    });
    assert.ok(receipt1, 'Extrato da Comanda 1 deve existir no banco de extratos fechados');
    assert.equal(receipt1.items.length, 2, 'Extrato deve conter os 2 itens consumidos na Comanda 1');
    assert.equal(receipt1.subtotal, 55.0, 'Subtotal da Comanda 1 deve ser R$ 55,00 (35 + 20)');
    console.log('   ✓ Extrato imutável preservado em closed_comanda_receipts com 2 itens.');

    // Consulta via API /comandas/my-active com o token 1 (sessão encerrada)
    const myActive1Res = await fetch(`${baseUrl}/api/comandas/my-active`, {
      headers: { Authorization: `Bearer ${token1}` },
    });
    const myActive1Data = await myActive1Res.json();
    assert.equal(myActive1Data.success, true);
    assert.equal(myActive1Data.activeComanda, null, 'activeComanda deve ser null para sessão finalizada');
    assert.ok(myActive1Data.closedReceipt, 'closedReceipt deve ser retornado para consulta em modo somente leitura');
    console.log('   ✓ GET /api/comandas/my-active retorna activeComanda: null e closedReceipt preenchido.');

    // =========================================================================
    // CENÁRIO 3: Uma NOVA comanda é aberta no mesmo guarda-sol (#15)
    // =========================================================================
    console.log('\n3. Abrindo uma NOVA comanda no mesmo Guarda-Sol #15...');
    const clientPhone2 = '11999992222';
    const phoneHash2 = crypto.createHash('sha256').update(clientPhone2).digest('hex');
    const clientProof2 = serverVerificationService.generateServerToken(
      'cliente',
      String(umbrellaNum),
      'phone',
      phoneHash2,
      '(11) 9****-2222',
      Date.now()
    );

    const checkin2Res = await fetch(`${baseUrl}/api/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrellaNum,
        customerName: 'Cliente Sessão 2',
        customerPhone: clientPhone2,
        customerPhoneProof: clientProof2,
        registeredDeviceId: 'dev_client_2',
      }),
    });
    const checkin2Data = await checkin2Res.json();
    assert.equal(checkin2Data.success, true, 'Nova comanda deve abrir com sucesso no Guarda-Sol 15');
    const token2 = checkin2Data.comandaToken;
    assert.ok(token2, 'Novo token de comanda independente deve ser emitido');
    assert.notEqual(token1, token2, 'O novo token deve ser diferente do token anterior');
    console.log('   ✓ Nova comanda aberta com identificação de sessão independente.');

    // =========================================================================
    // CENÁRIO 4: Nova comanda começa com consumo estritamente zerado
    // =========================================================================
    console.log('\n4. Verificando que a nova comanda começa com consumo zerado...');
    const ordersClient2Res = await fetch(`${baseUrl}/api/orders?kioskId=${kioskId}&umbrellaNumber=${umbrellaNum}`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    const ordersClient2Data = await ordersClient2Res.json();
    assert.equal(ordersClient2Data.success, true);
    assert.equal(ordersClient2Data.orders.length, 0, 'Nova comanda deve iniciar com exatamente ZERO pedidos');
    console.log('   ✓ Nova comanda possui ZERO pedidos retornados pela API.');

    // =========================================================================
    // CENÁRIO 5: Acompanhamento em tempo real não mostra produtos da comanda anterior
    // =========================================================================
    console.log('\n5. Verificando acompanhamento em tempo real da nova comanda...');
    const myActive2Res = await fetch(`${baseUrl}/api/comandas/my-active`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    const myActive2Data = await myActive2Res.json();
    assert.equal(myActive2Data.success, true);
    assert.ok(myActive2Data.activeComanda, 'activeComanda deve estar presente e ativa');
    assert.equal(myActive2Data.activeComanda.umbrella.status, 'Confirmado pelo Quiosque');
    assert.equal(myActive2Data.closedReceipt, null, 'closedReceipt deve ser NULL para comanda ativa recém-aberta');
    console.log('   ✓ GET /api/comandas/my-active retorna closedReceipt: NULL para a nova comanda ativa.');

    // =========================================================================
    // CENÁRIO 6: Cliente realiza novo pedido e somente ele aparece no acompanhamento
    // =========================================================================
    console.log('\n6. Cliente 2 realiza novo pedido (Água de Coco x1)...');
    const ordNewRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token2}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrellaNum,
        menuItemId: item2.id,
        quantity: 1,
        orderedVia: 'Teclado',
        clientRequestId: `req_iso_new_${Date.now()}`,
      }),
    });
    const ordNewData = await ordNewRes.json();
    assert.equal(ordNewData.success, true);
    const newOrderId = ordNewData.order.id;
    assert.ok(ordNewData.order.deliveryPin, 'Novo pedido deve ter seu próprio PIN exclusivo');

    // Consulta pedidos ativos do cliente 2
    const currentOrdersRes = await fetch(`${baseUrl}/api/orders?kioskId=${kioskId}&umbrellaNumber=${umbrellaNum}`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    const currentOrdersData = await currentOrdersRes.json();
    assert.equal(currentOrdersData.orders.length, 1, 'Deve retornar APENAS o novo pedido');
    assert.equal(currentOrdersData.orders[0].id, newOrderId, 'O único pedido deve ser o recém-criado');
    assert.equal(currentOrdersData.orders[0].name, 'Água de Coco Gelada');
    console.log('   ✓ Apenas o novo pedido aparece no acompanhamento em tempo real.');

    // =========================================================================
    // CENÁRIO 7: Polling / refresh da página não recupera o histórico antigo
    // =========================================================================
    console.log('\n7. Simulando múltiplos pollings e atualização da página do Cliente 2...');
    for (let i = 0; i < 3; i++) {
      const pollRes = await fetch(`${baseUrl}/api/orders?kioskId=${kioskId}&umbrellaNumber=${umbrellaNum}`, {
        headers: { Authorization: `Bearer ${token2}` },
      });
      const pollData = await pollRes.json();
      assert.equal(pollData.orders.length, 1, 'Polling deve continuar retornando apenas 1 pedido');
      assert.equal(pollData.orders[0].id, newOrderId);
    }
    console.log('   ✓ Polling contínuo mantém rigorosamente o isolamento com 1 pedido.');

    // =========================================================================
    // CENÁRIO 8: Extrato antigo continua acessível somente ao Cliente 1 proprietário
    // =========================================================================
    console.log('\n8. Verificando que o Cliente 1 ainda pode consultar seu extrato antigo...');
    const receiptPhoneHash1 = crypto.createHash('sha256').update(clientPhone1).digest('hex');
    const oldReceiptCheck = await storage.getLatestClosedReceipt({
      kioskId,
      umbrellaNumber: umbrellaNum,
      phoneHash: receiptPhoneHash1,
    });
    assert.ok(oldReceiptCheck, 'Cliente 1 deve continuar tendo acesso ao seu extrato histórico');
    assert.equal(oldReceiptCheck.totalAmount, 60.5);
    console.log('   ✓ Extrato antigo de R$ 60,50 permanece íntegro e acessível ao Cliente 1.');

    // =========================================================================
    // CENÁRIO 9: Outro cliente (Cliente 2) não consegue acessar o extrato anterior
    // =========================================================================
    console.log('\n9. Verificando que o Cliente 2 NÃO consegue acessar o extrato do Cliente 1...');
    const receiptPhoneHash2 = crypto.createHash('sha256').update(clientPhone2).digest('hex');
    const unauthorizedCheck = await storage.getLatestClosedReceipt({
      kioskId,
      umbrellaNumber: umbrellaNum,
      phoneHash: receiptPhoneHash2,
    });
    assert.equal(unauthorizedCheck, null, 'Cliente 2 não deve ter nenhum extrato fechado anterior');
    console.log('   ✓ Isolamento estrito por titularidade/phoneHash impede acesso indevido.');

    // =========================================================================
    // CENÁRIO 10: Os dados das duas comandas permanecem separados no banco
    // =========================================================================
    console.log('\n10. Verificando persistência segregada no banco SQLite...');
    const dbRaw = (storage as any).db;
    const allOrdersInDb = dbRaw.prepare('SELECT id, umbrella_number, name, status FROM orders WHERE kiosk_id = ?').all(kioskId);
    
    const archivedOrders = allOrdersInDb.filter((o: any) => o.status === 'Arquivado');
    const activeOrders = allOrdersInDb.filter((o: any) => o.status !== 'Arquivado');
    
    assert.equal(archivedOrders.length, 2, 'Pedidos da Comanda 1 devem estar com status "Arquivado" no banco');
    assert.equal(activeOrders.length, 1, 'Apenas o pedido da Comanda 2 deve estar ativo');
    assert.equal(activeOrders[0].id, newOrderId);

    const closedReceiptsCount = dbRaw.prepare('SELECT COUNT(*) as c FROM closed_comanda_receipts WHERE kiosk_id = ?').get(kioskId);
    assert.equal(closedReceiptsCount.c, 1, 'Deve existir exatamente 1 extrato finalizado gravado');

    console.log('   ✓ Banco contém 2 pedidos arquivados (Comanda 1) + 1 pedido ativo (Comanda 2) + 1 recibo fechado.');

    console.log('\n========================================================================');
    console.log('🎉 TODOS OS 10 CENÁRIOS DE ISOLAMENTO ENTRE COMANDAS FORAM APROVADOS!');
    console.log('========================================================================\n');

  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      await storage.close();
    } catch {}
    try {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
      if (fs.existsSync(`${testDbPath}-wal`)) fs.unlinkSync(`${testDbPath}-wal`);
      if (fs.existsSync(`${testDbPath}-shm`)) fs.unlinkSync(`${testDbPath}-shm`);
      console.log(`[LIMPEZA] Banco temporário de teste excluído com segurança: ${testDbFilename}`);
    } catch {}
  }
}

runNewComandaSessionIsolationTests().catch((err) => {
  console.error('\n❌ ERRO NA EXECUÇÃO DOS TESTES DE ISOLAMENTO:', err);
  process.exit(1);
});
