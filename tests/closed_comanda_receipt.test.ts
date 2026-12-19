/**
 * PRAIAPAY — Testes Automatizados de Extrato Disponível Após Pagamento
 * 
 * Cobertura Completa dos 7 Cenários Obrigatórios:
 * 1. Cliente consegue visualizar extrato após o pagamento.
 * 2. Extrato apresenta os valores finais corretos (subtotal, taxa de serviço 10%, valor total pago e divisão por pessoa).
 * 3. Cliente não consegue fazer novos pedidos após o pagamento.
 * 4. Cliente não consegue alterar o extrato (imutabilidade / somente leitura).
 * 5. Cliente não consegue reabrir a comanda anterior.
 * 6. Outro cliente não consegue acessar o extrato (isolamento estrito por titularidade / phoneHash).
 * 7. Nova conta no guarda-sol opera normalmente sem misturar históricos.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { SqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { serverVerificationService } from '../src/server/serverVerificationService.js';

async function runClosedComandaReceiptTests() {
  console.log('\n🧾 INICIANDO BATERIA DE TESTES — EXTRATO DISPONÍVEL APÓS PAGAMENTO (PRAIAPAY)\n');

  const testDbFilename = `test_closed_receipt_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
  const testDbPath = path.resolve('./.data', testDbFilename);

  const storage = new SqliteOperationsStorage(testDbPath);
  await storage.assertSchemaReady();

  try {
    const kioskId = `kiosk_receipt_test_${Date.now()}`;
    await storage.createKiosk({
      id: kioskId,
      name: 'Quiosque Estrela do Mar',
      legalName: 'Estrela do Mar Alimentos LTDA',
      documentNumber: '11.222.333/0001-44',
      beach: 'Praia de Ipanema',
      address: 'Posto 9',
      city: 'Rio de Janeiro',
      state: 'RJ',
      managerName: 'Gerente Carlos',
      phone: '21988887777',
      email: 'carlos@estreladomar.com.br',
      totalUmbrellas: 15,
      phoneVerificationStatus: 'verificado',
      emailVerificationStatus: 'verificado',
      managerPin: '1234',
    } as any);

    // Cadastra 2 itens no cardápio
    const item1 = await storage.addMenuItem(kioskId, {
      name: 'Pastel de Camarão (6 un)',
      category: 'Porções',
      price: 45.0,
      inStock: true,
      stockQuantity: 20,
    });

    const item2 = await storage.addMenuItem(kioskId, {
      name: 'Caipirinha Tradicional',
      category: 'Drinks',
      price: 25.0,
      inStock: true,
      stockQuantity: 30,
    });

    // Abrir comanda no Guarda-Sol #7 para o Cliente A
    const phoneA = '21987654321';
    const cleanPhoneA = '21987654321';
    const phoneHashA = crypto.createHash('sha256').update(cleanPhoneA).digest('hex');

    const phoneProofA = serverVerificationService.generateServerToken(
      'cliente',
      '7',
      'phone',
      phoneHashA,
      '(21) 9****-4321',
      Date.now()
    );

    const umbrellaA = await storage.openComandaAtomic({
      kioskId,
      umbrellaNumber: 7,
      customerName: 'Cliente A Silva',
      customerPhone: phoneA,
      securityCode: '1234',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 300,
      customerPhoneProof: phoneProofA,
      registeredDeviceId: 'dev_iphone_cliente_a',
    });

    assert.equal(umbrellaA.status, 'Confirmado pelo Quiosque');

    // Cliente A faz dois pedidos
    const order1 = await storage.placeOrder({
      kioskId,
      umbrellaNumber: 7,
      menuItemId: item1.id,
      quantity: 1, // R$ 45,00
      orderedVia: 'Teclado',
      clientRequestId: `req_a_1_${Date.now()}`,
    });
    assert.ok(order1.order.id);

    const order2 = await storage.placeOrder({
      kioskId,
      umbrellaNumber: 7,
      menuItemId: item2.id,
      quantity: 2, // 2 x R$ 25 = R$ 50,00
      orderedVia: 'Voz',
      clientRequestId: `req_a_2_${Date.now()}`,
    });
    assert.ok(order2.order.id);

    // Subtotal esperado: R$ 45 + R$ 50 = R$ 95,00
    // Taxa de serviço (10%): R$ 9,50
    // Total esperado: R$ 104,50
    // Divisão por 2 pessoas: R$ 52,25 por pessoa

    // Conclui entrega dos 2 pedidos antes de solicitar o fechamento da conta
    for (const placed of [order1.order, order2.order]) {
      await storage.updateOrderStatus({
        kioskId,
        orderId: placed.id,
        newStatus: 'Pronto para entrega',
      });
      await storage.confirmOrderReceipt({
        kioskId,
        orderId: placed.id,
        umbrellaNumber: 7,
        pin: placed.deliveryPin!,
      });
    }

    // Cliente A solicita fechamento com divisão em 2 pessoas e taxa de serviço 10%
    const closingReq = await storage.requestBillClosing({
      kioskId,
      umbrellaNumber: 7,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    assert.equal(closingReq.billClosing?.subtotal, 95.0);
    assert.equal(closingReq.billClosing?.tipAmount, 9.5);
    assert.equal(closingReq.billClosing?.totalAmount, 104.5);
    assert.equal(closingReq.billClosing?.peopleCount, 2);
    assert.equal(closingReq.billClosing?.amountPerPerson, 52.25);

    // Atendente aceita o fechamento e se desloca
    await storage.acceptBillClosing({
      kioskId,
      umbrellaNumber: 7,
      attendantId: 'att_carlos_1',
      attendantName: 'Carlos Garçom',
    });

    // Atendente finaliza a cobrança na maquininha
    const finalizeRes = await storage.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 7,
      paymentEntries: [{ modality: 'pix', amount: 104.5 }],
      posAmountReceived: 104.5,
      posDifference: 0,
      closedByAttendantId: 'att_carlos_1',
      closedByAttendantName: 'Carlos Garçom',
      closedByDeviceId: 'dev_pos_kiosk_1',
    });

    assert.equal(finalizeRes.alreadyFinalized, false);
    assert.equal(finalizeRes.umbrella.status, 'Livre');

    console.log('✅ Setup inicial concluído e conta finalizada pelo atendente.');

    // =========================================================================
    // CENÁRIO 1: Cliente consegue visualizar extrato após o pagamento
    // =========================================================================
    const receiptA = await storage.getLatestClosedReceipt({
      kioskId,
      umbrellaNumber: 7,
      phoneHash: phoneHashA,
    });

    assert.ok(receiptA, 'O extrato da conta encerrada deve existir no armazenamento.');
    assert.equal(receiptA.umbrellaNumber, 7);
    assert.equal(receiptA.customerName, 'Cliente A Silva');
    assert.equal(receiptA.status, 'cobrado_concluido');
    assert.equal(receiptA.successMessage, 'Pagamento efetuado com sucesso!');
    assert.ok(receiptA.thankYouMessage.includes('Obrigado pela preferência'));
    assert.equal(receiptA.isReadOnly, true);
    console.log('✅ Cenário 1 Aprovado: Cliente visualiza extrato após pagamento com mensagens de sucesso e agradecimento.');

    // =========================================================================
    // CENÁRIO 2: Extrato apresenta os valores finais corretos
    // =========================================================================
    assert.equal(receiptA.subtotal, 95.0, 'Subtotal deve ser 95.00');
    assert.equal(receiptA.tipIncluded, true, 'Taxa de serviço 10% deve constar como inclusa');
    assert.equal(receiptA.tipAmount, 9.5, 'Taxa de serviço 10% deve ser 9.50');
    assert.equal(receiptA.totalAmount, 104.5, 'Total pago deve ser 104.50');
    assert.equal(receiptA.peopleCount, 2, 'Divisão deve registrar 2 pessoas');
    assert.equal(receiptA.amountPerPerson, 52.25, 'Valor por pessoa deve ser 52.25');
    assert.equal(receiptA.items.length, 2, 'Extrato deve conter os 2 itens consumidos');
    assert.equal(receiptA.items[0].name, 'Pastel de Camarão (6 un)');
    assert.equal(receiptA.items[0].quantity, 1);
    assert.equal(receiptA.items[0].unitPrice, 45.0);
    assert.equal(receiptA.items[1].name, 'Caipirinha Tradicional');
    assert.equal(receiptA.items[1].quantity, 2);
    assert.equal(receiptA.items[1].unitPrice, 25.0);
    console.log('✅ Cenário 2 Aprovado: Extrato apresenta valores financeiros e itens detalhados com total exatidão.');

    // =========================================================================
    // CENÁRIO 3: Cliente não consegue fazer novos pedidos após o pagamento
    // =========================================================================
    let orderAfterPaymentBlocked = false;
    try {
      await storage.placeOrder({
        kioskId,
        umbrellaNumber: 7,
        menuItemId: item2.id,
        quantity: 1,
        orderedVia: 'Teclado',
        clientRequestId: `req_blocked_${Date.now()}`,
      });
    } catch (err: any) {
      orderAfterPaymentBlocked = true;
      assert.ok(
        err.message.includes('já foi encerrada') || err.message.includes('não está aberta'),
        `Mensagem de erro deve indicar bloqueio de pedidos na comanda encerrada: ${err.message}`
      );
    }
    assert.equal(orderAfterPaymentBlocked, true, 'Novos pedidos na comanda encerrada devem ser terminantemente bloqueados');
    console.log('✅ Cenário 3 Aprovado: Cliente impedido de fazer novos pedidos após o pagamento.');

    // =========================================================================
    // CENÁRIO 4: Cliente não consegue alterar o extrato (somente leitura)
    // =========================================================================
    assert.equal(receiptA.isReadOnly, true, 'Extrato finalizado deve ser formalmente somente leitura');
    // Tentativa de cancelar ou alterar encerramento
    let cancelAfterPaidBlocked = false;
    try {
      await storage.cancelBillClosing({
        kioskId,
        umbrellaNumber: 7,
        canceledByClient: true,
      });
    } catch (err: any) {
      cancelAfterPaidBlocked = true;
      assert.ok(
        err.message.includes('Não há comanda aberta') || err.message.includes('já foi pago') || err.message.includes('já foi encerrada'),
        `Cancelamento deve ser rejeitado: ${err.message}`
      );
    }
    assert.equal(cancelAfterPaidBlocked, true, 'Não é permitido cancelar ou reverter o extrato pago');
    console.log('✅ Cenário 4 Aprovado: Extrato é estritamente imutável e somente leitura.');

    // =========================================================================
    // CENÁRIO 5: Cliente não consegue reabrir a comanda anterior
    // =========================================================================
    let reopenBlocked = false;
    try {
      await storage.requestBillClosing({
        kioskId,
        umbrellaNumber: 7,
        peopleCount: 1,
        tipIncluded: false,
        paymentMethod: 'card_100',
      });
    } catch (err: any) {
      reopenBlocked = true;
      assert.ok(
        err.message.includes('Não há comanda aberta') || err.message.includes('já foi encerrada'),
        `Reabertura ou alteração deve ser rejeitada: ${err.message}`
      );
    }
    assert.equal(reopenBlocked, true, 'Não é permitido reabrir ou ressubmeter fechamento na comanda anterior');
    console.log('✅ Cenário 5 Aprovado: Tentativa de reabrir ou alterar a comanda anterior é rejeitada.');

    // =========================================================================
    // CENÁRIO 6: Outro cliente não consegue acessar o extrato
    // =========================================================================
    const phoneB = '21977776666';
    const cleanPhoneB = '21977776666';
    const phoneHashB = crypto.createHash('sha256').update(cleanPhoneB).digest('hex');

    // Cliente B tenta buscar o extrato do Guarda-Sol #7 usando seu próprio phoneHash
    const receiptOtherCustomer = await storage.getLatestClosedReceipt({
      kioskId,
      umbrellaNumber: 7,
      phoneHash: phoneHashB, // phoneHash diferente!
    });

    assert.equal(receiptOtherCustomer, null, 'Cliente B com phoneHash diferente não pode ter acesso ao extrato do Cliente A');
    console.log('✅ Cenário 6 Aprovado: Isolamento estrito garante que outro cliente não tem acesso ao extrato alheio.');

    // =========================================================================
    // CENÁRIO 7: Nova conta no guarda-sol opera normalmente sem misturar históricos
    // =========================================================================
    const phoneProofB = serverVerificationService.generateServerToken(
      'cliente',
      '7',
      'phone',
      phoneHashB,
      '(21) 9****-6666',
      Date.now()
    );

    // Novo cliente (Cliente B) chega ao mesmo Guarda-Sol #7 e abre uma nova comanda
    const umbrellaB = await storage.openComandaAtomic({
      kioskId,
      umbrellaNumber: 7,
      customerName: 'Cliente B Novo',
      customerPhone: phoneB,
      securityCode: '9988',
      peopleCount: 1,
      limitMode: 'total',
      spendingLimit: 200,
      customerPhoneProof: phoneProofB,
      registeredDeviceId: 'dev_iphone_cliente_b',
    });

    assert.equal(umbrellaB.status, 'Confirmado pelo Quiosque');
    assert.equal(umbrellaB.customerName, 'Cliente B Novo');

    // Confere os pedidos ativos da nova comanda do Guarda-Sol #7: deve estar vazia (pedidos anteriores arquivados)
    const activeOrdersGS7 = await storage.getOrders(kioskId, undefined, true, 7);
    assert.equal(activeOrdersGS7.length, 0, 'Nova comanda deve iniciar com 0 pedidos ativos');

    // Novo cliente faz um novo pedido de 1 caipirinha (R$ 25,00)
    const orderNew = await storage.placeOrder({
      kioskId,
      umbrellaNumber: 7,
      menuItemId: item2.id,
      quantity: 1,
      orderedVia: 'Teclado',
      clientRequestId: `req_b_1_${Date.now()}`,
    });

    assert.ok(orderNew.order.id);
    assert.equal(orderNew.order.quantity, 1);
    assert.equal(orderNew.order.name, 'Caipirinha Tradicional');

    // Nova comanda possui exatamente 1 pedido
    const ordersAfterB = await storage.getOrders(kioskId, undefined, true, 7);
    assert.equal(ordersAfterB.length, 1);
    assert.equal(ordersAfterB[0].id, orderNew.order.id);

    // Enquanto isso, o Cliente A anterior CONTINUA acessando com segurança o seu extrato original da conta encerrada
    const receiptAStillAccessible = await storage.getLatestClosedReceipt({
      kioskId,
      umbrellaNumber: 7,
      phoneHash: phoneHashA,
    });
    assert.ok(receiptAStillAccessible, 'Cliente A ainda deve conseguir consultar seu extrato da sessão anterior');
    assert.equal(receiptAStillAccessible.customerName, 'Cliente A Silva');
    assert.equal(receiptAStillAccessible.totalAmount, 104.5);
    assert.equal(receiptAStillAccessible.items.length, 2);

    console.log('✅ Cenário 7 Aprovado: Nova comanda no guarda-sol opera com histórico limpo e independente, enquanto o extrato anterior permanece acessível com segurança ao cliente proprietário.');

    console.log('\n🎉 TODOS OS 7 CENÁRIOS DE EXTRATO DISPONÍVEL APÓS PAGAMENTO FORAM APROVADOS COM 100% DE SUCESSO!\n');
  } finally {
    await storage.close();
    try {
      if (fs.existsSync(testDbPath)) {
        fs.unlinkSync(testDbPath);
      }
    } catch {}
  }
}

runClosedComandaReceiptTests().catch((err) => {
  console.error('\n❌ FALHA NOS TESTES DE EXTRATO DISPONÍVEL APÓS PAGAMENTO:', err);
  process.exit(1);
});
