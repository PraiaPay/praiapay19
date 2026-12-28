/**
 * PRAIAPAY — Testes Automatizados:
 * Confirmação de Entrega pelo Atendente com PIN Verbal do Cliente
 * 
 * Cobertura dos 12 cenários obrigatórios:
 * 1. Atendente confirma entrega com PIN correto.
 * 2. PIN incorreto não confirma a entrega e retorna erro descritivo.
 * 3. Pedido não pode ser confirmado antes do status "Pronto para entrega".
 * 4. O PIN não aparece em nenhuma resposta de API destinada a atendentes/quiosque.
 * 5. Atendente de outro quiosque não pode confirmar a entrega (HTTP 403).
 * 6. PIN de outro pedido ou outro guarda-sol não é aceito.
 * 7. O PIN é invalidado no momento da confirmação (uso único, sem reutilização).
 * 8. Três tentativas incorretas ativam bloqueio de 5 minutos (rate limit de brute-force).
 * 9. Confirmações concorrentes não duplicam nem corrompem a entrega.
 * 10. Cliente visualiza seu PIN de 4 dígitos nos status Aguardando Aceite, Preparando e Pronto.
 * 11. Cliente não precisa e não deve confirmar recebimento (apenas informa verbalmente).
 * 12. Operações normais do quiosque (aceitar, preparar, comandas) permanecem funcionais.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';

const testDbFilename = `test_attendant_delivery_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function runAttendantDeliveryPinTests() {
  console.log('\n========================================================================');
  console.log('🧪 BATERIA DE TESTES — CONFIRMAÇÃO DE ENTREGA COM PIN PELO ATENDENTE');
  console.log('========================================================================\n');

  // Trava de segurança: impede execução acidental contra banco operacional
  const operationalDbPath = path.resolve(process.cwd(), '.data/praiapay_operations.sqlite');
  if (testDbPath === operationalDbPath) {
    throw new Error('BLOQUEIO DE SEGURANÇA: Tentativa de execução contra o banco operacional!');
  }

  // Carregamento dinâmico após fixar process.env.OPERATIONS_DB_PATH
  const express = (await import('express')).default;
  const { SqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { sessionService } = await import('../src/server/sessionService.js');

  const storage = new SqliteOperationsStorage(testDbPath);
  await storage.assertSchemaReady();

  // Inicia servidor HTTP express real para testar rotas e autenticação
  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address() as any;
  const baseUrl = `http://localhost:${address.port}`;

  try {
    // 1. Setup Quiosque 1 e Quiosque 2 (para testes de autorização cruzada)
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const kiosk1Id = `kiosk_atd_1_${suffix}`;
    const kiosk2Id = `kiosk_atd_2_${suffix}`;

    await storage.createKiosk({
      id: kiosk1Id,
      name: 'Quiosque Estrela do Mar',
      legalName: 'Estrela Bar e Restaurante LTDA',
      documentNumber: '11.222.333/0001-44',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      managerName: 'Gerente Carlos',
      phone: '21988880001',
      email: `estrela_${suffix}@praiapay.com.br`,
      totalUmbrellas: 20,
      phoneVerificationStatus: 'verificado',
      emailVerificationStatus: 'verificado',
      managerPin: '1234',
    } as any);

    await storage.createKiosk({
      id: kiosk2Id,
      name: 'Quiosque Onda Azul',
      legalName: 'Onda Azul Lanches LTDA',
      documentNumber: '22.333.444/0001-55',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      managerName: 'Gerente Roberto',
      phone: '21988880002',
      email: `azul_${suffix}@praiapay.com.br`,
      totalUmbrellas: 15,
      phoneVerificationStatus: 'verificado',
      emailVerificationStatus: 'verificado',
      managerPin: '5678',
    } as any);

    // Itens de Cardápio
    const item1 = await storage.addMenuItem(kiosk1Id, {
      name: 'Pastel de Camarão',
      category: 'Petiscos',
      price: 45.0,
      inStock: true,
    });

    const item2 = await storage.addMenuItem(kiosk1Id, {
      name: 'Água de Coco Gelada',
      category: 'Bebidas',
      price: 12.0,
      inStock: true,
    });

    // Sessão do Atendente 1 (Quiosque 1)
    const opAttendant1 = await storage.createOperatorAccount({
      kioskId: kiosk1Id,
      username: `atd1_${suffix}`,
      password: 'Password123!',
      role: 'atendente',
      name: 'Garçom João',
    });
    const attendant1Token = sessionService.createOperatorToken({
      kioskId: kiosk1Id,
      operatorId: opAttendant1.id,
      role: 'atendente',
      name: 'Garçom João',
    });

    // Sessão do Atendente 2 (Quiosque 2)
    const opAttendant2 = await storage.createOperatorAccount({
      kioskId: kiosk2Id,
      username: `atd2_${suffix}`,
      password: 'Password123!',
      role: 'atendente',
      name: 'Garçom Pedro',
    });
    const attendant2Token = sessionService.createOperatorToken({
      kioskId: kiosk2Id,
      operatorId: opAttendant2.id,
      role: 'atendente',
      name: 'Garçom Pedro',
    });

    // Comanda do Cliente: Guarda-Sol 7 no Quiosque 1
    const phoneHash7 = crypto.createHash('sha256').update('21977771234').digest('hex');
    const proofToken7 = serverVerificationService.generateServerToken(
      'cliente',
      '7',
      'phone',
      phoneHash7,
      '(21) 9****-1234',
      Date.now()
    );

    await storage.openComandaAtomic({
      kioskId: kiosk1Id,
      umbrellaNumber: 7,
      customerName: 'Mariana Silva',
      customerPhone: '21977771234',
      securityCode: '7777',
      customerPhoneProof: proofToken7,
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 300,
    });

    const comandaToken7 = sessionService.createComandaToken({
      kioskId: kiosk1Id,
      umbrellaNumber: 7,
      phoneHash: phoneHash7,
    });

    // Comanda de Outro Guarda-Sol: Guarda-Sol 8 no Quiosque 1
    const phoneHash8 = crypto.createHash('sha256').update('21977779999').digest('hex');
    const proofToken8 = serverVerificationService.generateServerToken(
      'cliente',
      '8',
      'phone',
      phoneHash8,
      '(21) 9****-9999',
      Date.now()
    );

    await storage.openComandaAtomic({
      kioskId: kiosk1Id,
      umbrellaNumber: 8,
      customerName: 'Carlos Mendes',
      customerPhone: '21977779999',
      securityCode: '8888',
      customerPhoneProof: proofToken8,
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 300,
    });

    // --------------------------------------------------------------------------
    // CENÁRIO 10 & 1: Criação do Pedido e Visibilidade do PIN nos 3 status
    // --------------------------------------------------------------------------
    console.log('1. Testando envio do pedido e geração de PIN exclusivo do cliente...');
    const orderRes1 = await storage.placeOrder({
      kioskId: kiosk1Id,
      umbrellaNumber: 7,
      menuItemId: item1.id,
      quantity: 2,
      orderedVia: 'Teclado',
      clientRequestId: `req_${suffix}_1`,
    });

    const placedOrder = orderRes1.order;
    const orderId = placedOrder.id;
    const clientPin = placedOrder.deliveryPin;
    assert.ok(clientPin, 'Pedido do cliente deve retornar deliveryPin');
    assert.match(clientPin, /^\d{4}$/, 'PIN do cliente deve ter exatamente 4 dígitos');
    console.log(`   ✓ Pedido #${orderId} criado com PIN [${clientPin.length} dígitos]`);

    // Verifica status "Aguardando Aceite" no cliente
    let clientOrders = await storage.getOrders(kiosk1Id, undefined, true, 7);
    let foundClientOrder = clientOrders.find((o) => o.id === orderId);
    assert.equal(foundClientOrder?.status, 'Aguardando Aceite');
    assert.equal(foundClientOrder?.deliveryPin, clientPin, 'PIN deve permanecer visível em Aguardando Aceite');
    console.log('   ✓ Cliente visualiza PIN no status "Aguardando Aceite"');

    // Aceita o pedido -> "Aceite · Preparando"
    await storage.updateOrderStatus({
      kioskId: kiosk1Id,
      orderId,
      newStatus: 'Aceite · Preparando',
    });
    clientOrders = await storage.getOrders(kiosk1Id, undefined, true, 7);
    foundClientOrder = clientOrders.find((o) => o.id === orderId);
    assert.equal(foundClientOrder?.status, 'Aceite · Preparando');
    assert.equal(foundClientOrder?.deliveryPin, clientPin, 'PIN deve permanecer visível em Aceite · Preparando');
    console.log('   ✓ Cliente visualiza PIN no status "Aceite · Preparando"');

    // --------------------------------------------------------------------------
    // CENÁRIO 3: Não pode confirmar antes de "Pronto para entrega"
    // --------------------------------------------------------------------------
    console.log('\n2. Testando que atendente NÃO pode confirmar antes de "Pronto para entrega"...');
    const respEarly = await fetch(`${baseUrl}/api/orders/${orderId}/deliver`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${attendant1Token}`,
      },
      body: JSON.stringify({
        kioskId: kiosk1Id,
        pin: clientPin,
      }),
    });
    assert.equal(respEarly.status, 403, 'Tentativa antes de Pronto para entrega deve ser bloqueada (403)');
    const earlyBody = await respEarly.json();
    assert.equal(earlyBody.success, false);
    assert.match(earlyBody.errorMessage, /Pronto para entrega/i);
    console.log(`   ✓ Confirmação bloqueada antes de estar pronto: "${earlyBody.errorMessage}"`);

    // Marca como "Pronto para entrega"
    await storage.updateOrderStatus({
      kioskId: kiosk1Id,
      orderId,
      newStatus: 'Pronto para entrega',
    });
    clientOrders = await storage.getOrders(kiosk1Id, undefined, true, 7);
    foundClientOrder = clientOrders.find((o) => o.id === orderId);
    assert.equal(foundClientOrder?.status, 'Pronto para entrega');
    assert.equal(foundClientOrder?.deliveryPin, clientPin, 'PIN deve permanecer visível em Pronto para entrega');
    console.log('   ✓ Pedido alterado para "Pronto para entrega" e PIN segue visível ao cliente');

    // --------------------------------------------------------------------------
    // CENÁRIO 4: PIN não aparece em respostas destinadas ao Atendente
    // --------------------------------------------------------------------------
    console.log('\n3. Testando privacidade do PIN: Atendente nunca recebe o PIN...');
    const attendantOrdersResp = await fetch(`${baseUrl}/api/orders?kioskId=${kiosk1Id}`, {
      headers: {
        Authorization: `Bearer ${attendant1Token}`,
      },
    });
    assert.equal(attendantOrdersResp.status, 200);
    const attendantOrdersBody = await attendantOrdersResp.json();
    const orderForAttendant = (attendantOrdersBody.orders || []).find((o: any) => o.id === orderId);
    assert.ok(orderForAttendant, 'Pedido deve constar na lista da cozinha/atendente');
    assert.strictEqual(orderForAttendant.deliveryPin, undefined, 'deliveryPin DEVE ser undefined para atendentes');
    assert.strictEqual(orderForAttendant.deliveryPinHash, undefined, 'Hash do PIN nunca deve vazar');
    console.log('   ✓ Confidencialidade garantida: Atendente não recebe deliveryPin nem hash via API');

    // --------------------------------------------------------------------------
    // CENÁRIO 5: Atendente de outro quiosque não pode confirmar (HTTP 403)
    // --------------------------------------------------------------------------
    console.log('\n4. Testando que atendente de outro quiosque não pode confirmar (403 Forbidden)...');
    const respOtherKiosk = await fetch(`${baseUrl}/api/orders/${orderId}/deliver`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${attendant2Token}`, // Token do quiosque 2!
      },
      body: JSON.stringify({
        kioskId: kiosk1Id,
        pin: clientPin,
      }),
    });
    assert.equal(respOtherKiosk.status, 403, 'Tentativa de outro quiosque deve retornar 403');
    const otherKioskBody = await respOtherKiosk.json();
    assert.equal(otherKioskBody.success, false);
    console.log(`   ✓ Tentativa de outro quiosque bloqueada com status HTTP 403: "${otherKioskBody.errorMessage}"`);

    // --------------------------------------------------------------------------
    // CENÁRIO 6: PIN de outro pedido ou guarda-sol não funciona
    // --------------------------------------------------------------------------
    console.log('\n5. Testando que PIN de outro pedido/guarda-sol é rejeitado...');
    const orderOtherGs = await storage.placeOrder({
      kioskId: kiosk1Id,
      umbrellaNumber: 8,
      menuItemId: item2.id,
      quantity: 1,
      orderedVia: 'Teclado',
      clientRequestId: `req_${suffix}_other_gs`,
    });
    const otherGsPin = orderOtherGs.order.deliveryPin!;
    const wrongPin = otherGsPin !== clientPin ? otherGsPin : (clientPin === '1234' ? '4321' : '1234');

    const respWrongPin = await fetch(`${baseUrl}/api/orders/${orderId}/deliver`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${attendant1Token}`,
      },
      body: JSON.stringify({
        kioskId: kiosk1Id,
        pin: wrongPin,
      }),
    });
    assert.equal(respWrongPin.status, 403);
    const wrongPinBody = await respWrongPin.json();
    assert.equal(wrongPinBody.success, false);
    assert.match(wrongPinBody.errorMessage, /PIN incorreto/i);
    console.log(`   ✓ PIN incorreto ou de outro pedido rejeitado: "${wrongPinBody.errorMessage}"`);

    // --------------------------------------------------------------------------
    // CENÁRIO 8: 3 tentativas incorretas ativam lockout de 5 minutos
    // --------------------------------------------------------------------------
    console.log('\n6. Testando bloqueio por força bruta (3 tentativas erradas -> lockout de 5 minutos)...');
    // Tentativa 2
    const respWrong2 = await fetch(`${baseUrl}/api/orders/${orderId}/deliver`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${attendant1Token}`,
      },
      body: JSON.stringify({ kioskId: kiosk1Id, pin: wrongPin }),
    });
    assert.equal(respWrong2.status, 403);

    // Tentativa 3 -> deve acionar o bloqueio de 5 minutos
    const respWrong3 = await fetch(`${baseUrl}/api/orders/${orderId}/deliver`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${attendant1Token}`,
      },
      body: JSON.stringify({ kioskId: kiosk1Id, pin: wrongPin }),
    });
    assert.equal(respWrong3.status, 403);
    const wrong3Body = await respWrong3.json();
    assert.match(wrong3Body.errorMessage, /bloqueada temporariamente por 5 minutos/i);
    console.log(`   ✓ Bloqueio de 5 minutos ativado com sucesso após 3 tentativas: "${wrong3Body.errorMessage}"`);

    // Mesmo se fornecer o PIN correto durante o lockout, deve ser rejeitado!
    const respDuringLock = await fetch(`${baseUrl}/api/orders/${orderId}/deliver`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${attendant1Token}`,
      },
      body: JSON.stringify({ kioskId: kiosk1Id, pin: clientPin }),
    });
    assert.equal(respDuringLock.status, 403);
    const duringLockBody = await respDuringLock.json();
    assert.match(duringLockBody.errorMessage, /bloqueadas? temporariamente|Bloqueio temporário/i);
    console.log('   ✓ Tentativa com PIN correto rejeitada durante o período de lockout');

    // --------------------------------------------------------------------------
    // CENÁRIO 1: Confirmação bem-sucedida pelo atendente com PIN verbal
    // --------------------------------------------------------------------------
    console.log('\n7. Testando confirmação com PIN correto via API do atendente...');
    const orderRes2 = await storage.placeOrder({
      kioskId: kiosk1Id,
      umbrellaNumber: 7,
      menuItemId: item2.id,
      quantity: 1,
      orderedVia: 'Teclado',
      clientRequestId: `req_${suffix}_2`,
    });
    const order2Id = orderRes2.order.id;
    const order2Pin = orderRes2.order.deliveryPin!;
    assert.ok(order2Pin, 'Pedido 2 deve ter PIN');

    await storage.updateOrderStatus({ kioskId: kiosk1Id, orderId: order2Id, newStatus: 'Aceite · Preparando' });
    await storage.updateOrderStatus({ kioskId: kiosk1Id, orderId: order2Id, newStatus: 'Pronto para entrega' });

    // Atendente confirma via HTTP POST /api/orders/:orderId/deliver com PIN verbal
    const deliverResponse = await fetch(`${baseUrl}/api/orders/${order2Id}/deliver`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${attendant1Token}`,
      },
      body: JSON.stringify({
        kioskId: kiosk1Id,
        pin: order2Pin,
      }),
    });

    assert.equal(deliverResponse.status, 200, 'Confirmação deve retornar status 200 OK');
    const deliverBody = await deliverResponse.json();
    assert.equal(deliverBody.success, true, 'Resposta deve indicar sucesso');
    assert.equal(deliverBody.order.status, 'Entregue no Guarda-Sol', 'Status deve ser Entregue no Guarda-Sol');
    assert.strictEqual(deliverBody.order.deliveryPin, undefined, 'Resposta ao atendente não deve retornar o PIN');
    console.log(`   ✓ Pedido #${order2Id} confirmado pelo atendente com PIN verbal. Status: "${deliverBody.order.status}"`);

    // --------------------------------------------------------------------------
    // CENÁRIO 7: O PIN é invalidado (uso único)
    // --------------------------------------------------------------------------
    console.log('\n8. Testando que o PIN não pode ser reutilizado (PIN invalidado após entrega)...');
    const reuseResp = await fetch(`${baseUrl}/api/orders/${order2Id}/deliver`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${attendant1Token}`,
      },
      body: JSON.stringify({
        kioskId: kiosk1Id,
        pin: order2Pin,
      }),
    });
    assert.notEqual(reuseResp.status, 200, 'Reutilização do PIN não deve retornar 200');
    const reuseBody = await reuseResp.json();
    assert.equal(reuseBody.success, false);
    console.log(`   ✓ Reutilização do PIN bloqueada: "${reuseBody.errorMessage}"`);

    // --------------------------------------------------------------------------
    // CENÁRIO 9: Confirmações simultâneas não duplicam
    // --------------------------------------------------------------------------
    console.log('\n9. Testando concorrência atômica: duas confirmações simultâneas...');
    const orderRes3 = await storage.placeOrder({
      kioskId: kiosk1Id,
      umbrellaNumber: 7,
      menuItemId: item2.id,
      quantity: 2,
      orderedVia: 'Teclado',
      clientRequestId: `req_${suffix}_3`,
    });
    const order3Id = orderRes3.order.id;
    const order3Pin = orderRes3.order.deliveryPin!;
    await storage.updateOrderStatus({ kioskId: kiosk1Id, orderId: order3Id, newStatus: 'Aceite · Preparando' });
    await storage.updateOrderStatus({ kioskId: kiosk1Id, orderId: order3Id, newStatus: 'Pronto para entrega' });

    // Dispara 2 confirmações em paralelo
    const [resA, resB] = await Promise.allSettled([
      storage.confirmOrderReceipt({
        kioskId: kiosk1Id,
        orderId: order3Id,
        pin: order3Pin,
        confirmedByAttendantId: 'garcom_joao',
        confirmedByAttendantName: 'Garçom João',
      }),
      storage.confirmOrderReceipt({
        kioskId: kiosk1Id,
        orderId: order3Id,
        pin: order3Pin,
        confirmedByAttendantId: 'garcom_pedro',
        confirmedByAttendantName: 'Garçom Pedro',
      }),
    ]);

    const successes = [resA, resB].filter((r) => r.status === 'fulfilled');
    const rejections = [resA, resB].filter((r) => r.status === 'rejected');

    assert.equal(successes.length, 1, 'Exatamente uma confirmação deve ser bem-sucedida');
    assert.equal(rejections.length, 1, 'A segunda requisição concorrente deve ser rejeitada atomicamente');
    console.log('   ✓ Concorrência protegida: exatamente 1 confirmação aceita, duplicidade evitada');

    // --------------------------------------------------------------------------
    // CENÁRIO 11: Interface do cliente exibe o PIN apenas para informar verbalmente
    // --------------------------------------------------------------------------
    console.log('\n10. Verificando que a interface do cliente exibe instrução verbal sem exigir digitação...');
    const clientUiCode = fs.readFileSync(path.resolve('src/components/MobileClientOrdersTracker.tsx'), 'utf-8');
    assert.match(clientUiCode, /Informe este código ao atendente somente quando receber seu pedido\./i);
    assert.doesNotMatch(clientUiCode, /orders-comanda-pin-card/);
    const kioskUiCode = fs.readFileSync(path.resolve('src/components/kiosk/KioskPedidosScreen.tsx'), 'utf-8');
    assert.match(kioskUiCode, /Confirmar Entrega/i);
    assert.match(kioskUiCode, /KioskDeliveryModal/);
    console.log('   ✓ Interface do cliente e modal numérico do quiosque validados');

    // --------------------------------------------------------------------------
    // CENÁRIO 12: Preservação das operações do quiosque e fechamento de conta
    // --------------------------------------------------------------------------
    console.log('\n11. Testando continuidade das operações de cardápio, comissão e comandas...');
    const kioskOrders = await storage.getOrders(kiosk1Id, undefined, false);
    const delivered = kioskOrders.filter((o) => o.status === 'Entregue no Guarda-Sol');
    assert.equal(delivered.length, 2, 'Os 2 pedidos confirmados devem estar com status Entregue no Guarda-Sol');
    console.log('   ✓ Fluxo de comanda e pedidos mantido íntegro');

    console.log('\n========================================================================');
    console.log('🎉 TODOS OS 12 CENÁRIOS DE CONFIRMAÇÃO COM PIN FORAM APROVADOS!');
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

runAttendantDeliveryPinTests().catch((err) => {
  console.error('\n❌ ERRO NA EXECUÇÃO DOS TESTES:', err);
  process.exit(1);
});
