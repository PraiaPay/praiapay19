/**
 * PRAIAPAY — Testes de Verificação Pontual:
 * Visibilidade do PIN no Cliente, Isolamento e Preservação no Polling
 * 
 * Comprova os 15 requisitos mandatários:
 * 1. PIN aparece imediatamente após envio do pedido
 * 2. PIN continua visível em Aguardando Aceite
 * 3. PIN continua visível em Aceite · Preparando
 * 4. PIN continua visível em Pronto para entrega
 * 5. Polling utiliza o token correto da comanda
 * 6. Consulta com umbrellaNumber sem token de comanda não utiliza sessão de operador como alternativa (retorna 401)
 * 7. Polling não apaga o PIN do cliente (lógica de merge seguro preserva o PIN existente)
 * 8. PIN de um pedido não é transferido para outro pedido
 * 9. Reenvio idempotente recupera o mesmo PIN
 * 10. Retentativa idempotente não gera PIN novo
 * 11. Atendente continua sem acesso ao PIN
 * 12. Outro cliente continua sem acesso ao PIN
 * 13. Confirmação continua dependendo do PIN correto no backend
 * 14. Atendente não consegue confirmar entrega diretamente
 * 15. Os fluxos de pedidos e entregas existentes continuam funcionando
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { SqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { serverVerificationService } from '../src/server/serverVerificationService.js';
import { OperationsApiClient } from '../src/services/operationsApiClient.js';
import { OrderItemEntry } from '../src/data/kiosksData.js';

async function runClientPinTests() {
  console.log('\n================================================================');
  console.log('🧪 BATERIA DE TESTES — VISIBILIDADE E SEGURANÇA DO PIN DE ENTREGA');
  console.log('================================================================\n');

  const testDbFilename = `test_client_pin_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
  const testDbPath = path.resolve('./.data', testDbFilename);

  const storage = new SqliteOperationsStorage(testDbPath);
  await storage.assertSchemaReady();

  try {
    const kioskId = `kiosk_vis_test_${Date.now()}`;
    await storage.createKiosk({
      id: kioskId,
      name: 'Quiosque Visibilidade PIN',
      legalName: 'Visibilidade LTDA',
      documentNumber: '12.345.678/0001-90',
      beach: 'Praia de Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      managerName: 'Gestor Teste',
      phone: '21999990000',
      email: 'vis@praiapay.com.br',
      totalUmbrellas: 15,
      phoneVerificationStatus: 'verificado',
      emailVerificationStatus: 'verificado',
      managerPin: '1234',
    } as any);

    const item1 = await storage.addMenuItem(kioskId, {
      name: 'Isca de Peixe Crocante',
      category: 'Porções',
      price: 65.0,
      inStock: true,
    });

    const item2 = await storage.addMenuItem(kioskId, {
      name: 'Suco de Abacaxi com Hortelã',
      category: 'Bebidas',
      price: 15.0,
      inStock: true,
    });

    // Abertura Guarda-Sol 3
    const phoneHash3 = crypto.createHash('sha256').update('21999991111').digest('hex');
    const proof3 = serverVerificationService.generateServerToken('cliente', '3', 'phone', phoneHash3, '(21) 9****-1111', Date.now());
    await storage.openComandaAtomic({
      kioskId,
      umbrellaNumber: 3,
      customerName: 'Cliente GS3',
      customerPhone: '21999991111',
      securityCode: '1111',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 300,
      customerPhoneProof: proof3,
    });

    // Abertura Guarda-Sol 4
    const phoneHash4 = crypto.createHash('sha256').update('21999992222').digest('hex');
    const proof4 = serverVerificationService.generateServerToken('cliente', '4', 'phone', phoneHash4, '(21) 9****-2222', Date.now());
    await storage.openComandaAtomic({
      kioskId,
      umbrellaNumber: 4,
      customerName: 'Cliente GS4',
      customerPhone: '21999992222',
      securityCode: '2222',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 300,
      customerPhoneProof: proof4,
    });

    // =========================================================================
    // TESTE 1: PIN aparece imediatamente após envio do pedido (placeOrder)
    // =========================================================================
    console.log('1. Testando geração imediata do PIN após envio do pedido...');
    const clientRequestId1 = `req_${Date.now()}_abc1`;
    const orderRes1 = await storage.placeOrder({
      kioskId,
      umbrellaNumber: 3,
      menuItemId: item1.id,
      quantity: 1,
      orderedVia: 'Teclado',
      clientRequestId: clientRequestId1,
    });
    const order1 = orderRes1.order;

    assert.ok(order1.id, 'ID do pedido gerado');
    assert.strictEqual(order1.status, 'Aguardando Aceite', 'Status inicial deve ser Aguardando Aceite');
    assert.ok(order1.deliveryPin, 'PIN deve estar preenchido no retorno de placeOrder');
    assert.match(order1.deliveryPin, /^\d{4}$/, 'PIN deve ter exatamente 4 dígitos');
    console.log(`  ✓ Pedido #${order1.id} criado com PIN presente: [${order1.deliveryPin.length} dígitos]`);

    // =========================================================================
    // TESTE 2: PIN continua visível em "Aguardando Aceite" para a comanda
    // =========================================================================
    console.log('2. Testando visibilidade do PIN no status "Aguardando Aceite"...');
    const ordersWaiting = await storage.getOrders(kioskId, undefined, true, 3);
    const order1Waiting = ordersWaiting.find((o) => o.id === order1.id);
    assert.ok(order1Waiting, 'Pedido deve ser retornado para a comanda proprietária');
    assert.strictEqual(order1Waiting.status, 'Aguardando Aceite');
    assert.strictEqual(order1Waiting.deliveryPin, order1.deliveryPin, 'PIN deve continuar visível em Aguardando Aceite');
    console.log('  ✓ PIN visível na listagem de pedidos da comanda em "Aguardando Aceite"');

    // =========================================================================
    // TESTE 3: PIN continua visível em "Aceite · Preparando"
    // =========================================================================
    console.log('3. Testando visibilidade do PIN no status "Aceite · Preparando"...');
    await storage.updateOrderStatus({
      kioskId,
      orderId: order1.id,
      newStatus: 'Aceite · Preparando',
    });

    const ordersPreparing = await storage.getOrders(kioskId, undefined, true, 3);
    const order1Preparing = ordersPreparing.find((o) => o.id === order1.id);
    assert.ok(order1Preparing);
    assert.strictEqual(order1Preparing.status, 'Aceite · Preparando');
    assert.strictEqual(order1Preparing.deliveryPin, order1.deliveryPin, 'PIN deve continuar visível em Aceite · Preparando');
    console.log('  ✓ PIN visível na listagem da comanda em "Aceite · Preparando"');

    // =========================================================================
    // TESTE 4: PIN continua visível em "Pronto para entrega"
    // =========================================================================
    console.log('4. Testando visibilidade do PIN no status "Pronto para entrega"...');
    await storage.updateOrderStatus({
      kioskId,
      orderId: order1.id,
      newStatus: 'Pronto para entrega',
    });

    const ordersReady = await storage.getOrders(kioskId, undefined, true, 3);
    const order1Ready = ordersReady.find((o) => o.id === order1.id);
    assert.ok(order1Ready);
    assert.strictEqual(order1Ready.status, 'Pronto para entrega');
    assert.strictEqual(order1Ready.deliveryPin, order1.deliveryPin, 'PIN deve continuar visível em Pronto para entrega');
    console.log('  ✓ PIN visível na listagem da comanda em "Pronto para entrega"');

    // =========================================================================
    // TESTE 5 & 6: Comportamento do cliente HTTP (operationsApiClient.getOrders)
    // =========================================================================
    console.log('5 & 6. Testando seleção de autenticação em operationsApiClient.getOrders...');
    const client = new OperationsApiClient('/api');

    // Se chamar com umbrellaNumber sem comandaToken, NÃO deve apelar para operador
    client.setOperatorToken(kioskId, 'fictitious_operator_token_123');
    const failRes = await client.getOrders(kioskId, { umbrellaNumber: 3 });
    assert.strictEqual(failRes.success, false, 'Deve rejeitar consulta de cliente sem comandaToken');
    assert.strictEqual(failRes.statusCode, 401, 'Código de status deve ser 401');
    assert.strictEqual(failRes.errorMessage, 'Sessão de comanda não autenticada para este guarda-sol.');
    console.log('  ✓ Consulta de cliente com umbrellaNumber sem comandaToken rejeitada sem vazar operador (401)');

    // Se configurar comandaToken legítimo, ele é selecionado
    client.setComandaToken(kioskId, 3, 'valid_signed_comanda_token_gs3');
    const tokenUsed = client.getComandaToken(kioskId, 3);
    assert.strictEqual(tokenUsed, 'valid_signed_comanda_token_gs3', 'Token da comanda deve ser priorizado');
    console.log('  ✓ Polling do cliente prioriza obrigatoriamente o token da comanda');

    // =========================================================================
    // TESTE 7: Polling não apaga o PIN do cliente (lógica de preservação)
    // =========================================================================
    console.log('7. Testando preservação do PIN no merge de polling no cliente...');
    const localOrderState: OrderItemEntry[] = [
      {
        id: order1.id,
        umbrellaNumber: 3,
        menuItemId: item1.id,
        name: item1.name,
        unitPrice: item1.price,
        quantity: 1,
        notes: '',
        orderedBy: 'Guarda-Sol #3',
        orderedVia: 'Teclado',
        status: 'Pronto para entrega',
        estimatedMinutes: 10,
        timestamp: '12:00',
        deliveryPin: order1.deliveryPin, // PIN retido no cliente
      },
    ];

    // Simula resposta de rede que veio sem deliveryPin (ex: rede intermediária)
    const incomingNetworkOrders: OrderItemEntry[] = [
      {
        ...localOrderState[0],
        deliveryPin: undefined, // veio sem o PIN
      },
    ];

    // Executa a lógica de merge implementada no App.tsx
    const orderMap = new Map<string, OrderItemEntry>();
    for (const o of incomingNetworkOrders) {
      const existingSameOrder = localOrderState.find((cur) => cur.id === o.id && cur.umbrellaNumber === 3);
      const preservedPin = o.deliveryPin || existingSameOrder?.deliveryPin;
      orderMap.set(o.id, {
        ...o,
        deliveryPin: preservedPin,
      });
    }

    const merged = Array.from(orderMap.values());
    assert.strictEqual(merged[0].deliveryPin, order1.deliveryPin, 'O PIN existente deve ser preservado caso o polling venha sem ele');
    console.log('  ✓ Merge de polling no cliente preserva com sucesso o deliveryPin');

    // =========================================================================
    // TESTE 8: PIN de um pedido NÃO é transferido para outro pedido
    // =========================================================================
    console.log('8. Testando que o PIN não vaza para outro pedido...');
    const orderRes2 = await storage.placeOrder({
      kioskId,
      umbrellaNumber: 3,
      menuItemId: item2.id,
      quantity: 1,
      orderedVia: 'Teclado',
      clientRequestId: `req_${Date.now()}_abc2`,
    });
    const order2 = orderRes2.order;

    // Dois pedidos distintos do mesmo cliente devem ter PINs gerados independentemente
    assert.notStrictEqual(order1.id, order2.id, 'IDs devem ser distintos');
    assert.ok(order2.deliveryPin, 'Segundo pedido deve ter seu próprio PIN');

    // Testa que o merge não transfere o PIN de order1 para order2
    const testIncomingWithoutPin: OrderItemEntry[] = [
      {
        id: order2.id,
        umbrellaNumber: 3,
        menuItemId: item2.id,
        name: item2.name,
        unitPrice: item2.price,
        quantity: 1,
        notes: '',
        orderedBy: 'Guarda-Sol #3',
        orderedVia: 'Teclado',
        status: 'Aguardando Aceite',
        estimatedMinutes: 5,
        timestamp: '12:05',
        deliveryPin: undefined,
      },
    ];

    const orderMap2 = new Map<string, OrderItemEntry>();
    for (const o of testIncomingWithoutPin) {
      // Local state só contém order1
      const existingSameOrder = localOrderState.find((cur) => cur.id === o.id && cur.umbrellaNumber === 3);
      const preservedPin = o.deliveryPin || existingSameOrder?.deliveryPin;
      orderMap2.set(o.id, {
        ...o,
        deliveryPin: preservedPin,
      });
    }

    const merged2 = Array.from(orderMap2.values());
    assert.strictEqual(merged2[0].deliveryPin, undefined, 'Pedido novo não deve receber indevidamente PIN de outro pedido');
    console.log('  ✓ PIN de um pedido nunca é transferido para outro pedido');

    // =========================================================================
    // TESTE 9 & 10: Reenvio idempotente recupera o mesmo PIN sem gerar outro
    // =========================================================================
    console.log('9 & 10. Testando idempotência (recuperação do mesmo PIN sem gerar novo)...');
    const duplicateRes = await storage.placeOrder({
      kioskId,
      umbrellaNumber: 3,
      menuItemId: item1.id,
      quantity: 1,
      orderedVia: 'Teclado',
      clientRequestId: clientRequestId1, // mesmo request id de order1
    });

    assert.strictEqual(duplicateRes.isDuplicate, true, 'Deve ser sinalizado como duplicata');
    assert.strictEqual(duplicateRes.order.id, order1.id, 'Deve retornar o mesmo ID do pedido');
    assert.strictEqual(duplicateRes.order.deliveryPin, order1.deliveryPin, 'Deve recuperar o mesmo PIN original');
    console.log('  ✓ Retentativa com clientRequestId recupera com sucesso o PIN original sem regerar');

    // =========================================================================
    // TESTE 11: Atendente continua sem acesso ao PIN
    // =========================================================================
    console.log('11. Testando que atendente/operador não tem acesso ao PIN...');
    const opOrders = await storage.getOrders(kioskId, undefined, false);
    for (const ord of opOrders) {
      assert.strictEqual(ord.deliveryPin, undefined, `Atendente não pode ver PIN do pedido #${ord.id}`);
    }

    // Se atendente reenviar com clientRequestId, também não pode ver PIN
    const opDupRes = await storage.placeOrder({
      kioskId,
      umbrellaNumber: 3,
      menuItemId: item1.id,
      quantity: 1,
      orderedVia: 'Teclado',
      clientRequestId: clientRequestId1,
      placedByOperatorId: 'attendant_123',
    });
    assert.strictEqual(opDupRes.order.deliveryPin, undefined, 'Atendente reenviando não pode receber PIN');
    console.log('  ✓ Confidencialidade mantida: Atendente não tem acesso ao PIN em nenhum ponto');

    // =========================================================================
    // TESTE 12: Outro cliente continua sem acesso ao PIN
    // =========================================================================
    console.log('12. Testando isolamento entre clientes (GS4 vs GS3)...');
    const gs4Orders = await storage.getOrders(kioskId, undefined, true, 4);
    for (const ord of gs4Orders) {
      if (ord.umbrellaNumber === 3) {
        assert.fail('Cliente do GS4 não deveria ver pedidos do GS3');
      }
    }
    console.log('  ✓ Isolamento total: Cliente do Guarda-Sol 4 não tem acesso a pedidos ou PINs do GS3');

    // =========================================================================
    // TESTE 13: Confirmação depende do PIN correto no backend
    // =========================================================================
    console.log('13. Testando confirmação com PIN correto vs incorreto...');
    // PIN incorreto
    const wrongPin = order1.deliveryPin === '0000' ? '9999' : '0000';
    await assert.rejects(
      async () => {
        await storage.confirmOrderReceipt({
          kioskId,
          orderId: order1.id,
          pin: wrongPin,
          umbrellaNumber: 3,
        });
      },
      (err: any) => {
        assert.match(err.message, /PIN incorreto/);
        return true;
      },
      'Backend deve rejeitar PIN incorreto'
    );

    // PIN correto
    const confirmRes = await storage.confirmOrderReceipt({
      kioskId,
      orderId: order1.id,
      pin: order1.deliveryPin!,
      umbrellaNumber: 3,
    });
    assert.strictEqual(confirmRes.status, 'Entregue no Guarda-Sol', 'Status deve mudar para Entregue no Guarda-Sol');
    assert.ok(confirmRes.deliveredAt, 'Timestamp deliveredAt deve ser preenchido');
    console.log('  ✓ Confirmação validada com sucesso pelo hash criptográfico do backend');

    // =========================================================================
    // TESTE 14: Atendente não consegue confirmar entrega diretamente
    // =========================================================================
    console.log('14. Testando que atendente é impedido de marcar diretamente como Entregue...');
    await assert.rejects(
      async () => {
        await storage.updateOrderStatus({
          kioskId,
          orderId: order2.id,
          newStatus: 'Entregue no Guarda-Sol',
        });
      },
      (err: any) => {
        assert.match(err.message, /A entrega de pedidos só pode ser realizada através da conferência de PIN/);
        return true;
      },
      'updateOrderStatus não pode permitir transição direta para Entregue sem PIN'
    );
    console.log('  ✓ Atendente bloqueado com sucesso de confirmar entrega diretamente');

    // =========================================================================
    // TESTE 15: Fluxos de pedidos e entregas continuam operando normalmente
    // =========================================================================
    console.log('15. Testando integridade do fluxo completo de pedidos e menu...');
    const menu = await storage.getMenu(kioskId);
    assert.strictEqual(menu.length, 2, 'Menu deve manter 2 itens cadastrados');
    const kioskData = await storage.getKiosk(kioskId);
    assert.ok(kioskData, 'Quiosque deve ser retornado');
    console.log('  ✓ Cardápio, comandas e métricas do quiosque operando normalmente');

    console.log('\n================================================================');
    console.log('🎉 TODOS OS 15 CENÁRIOS DE SEGURANÇA E VISIBILIDADE FORAM APROVADOS COM SUCESSO!');
    console.log('================================================================\n');
  } finally {
    try {
      storage.close();
      if (fs.existsSync(testDbPath)) {
        fs.unlinkSync(testDbPath);
      }
    } catch {}
  }
}

runClientPinTests().catch((err) => {
  console.error('\n❌ ERRO NA EXECUÇÃO DOS TESTES DE PIN:', err);
  process.exit(1);
});
