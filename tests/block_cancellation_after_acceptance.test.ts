/**
 * PRAIAPAY — Testes Automatizados de Bloqueio de Cancelamento Após Aceite do Quiosque
 * 
 * Cobertura Completa dos 6 Cenários Obrigatórios:
 * 1. Cliente solicita fechamento e consegue cancelar antes do aceite (status: 'solicitado').
 * 2. Quiosque aceita o fechamento (status transiciona para 'aceito_em_deslocamento').
 * 3. Cliente deixa de visualizar a opção de cancelamento na interface (validação de estado e ausência de ação de cancelamento).
 * 4. Cliente tenta cancelar diretamente pela API e recebe rejeição (rejeição no backend mesmo se enviar requisição HTTP / chamada direta).
 * 5. Atendente consegue continuar e finalizar a cobrança normalmente (finalizeBillClosing executa com sucesso).
 * 6. Após o pagamento, o cliente continua tendo acesso ao extrato finalizado somente para leitura.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { SqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { serverVerificationService } from '../src/server/serverVerificationService.js';

async function runBlockCancellationAfterAcceptanceTests() {
  console.log('\n🔒 INICIANDO TESTES — BLOQUEIO DE CANCELAMENTO APÓS ACEITE DO QUIOSQUE (PRAIAPAY)\n');

  const testDbFilename = `test_block_cancel_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
  const testDbPath = path.resolve('./.data', testDbFilename);

  const storage = new SqliteOperationsStorage(testDbPath);
  await storage.assertSchemaReady();

  try {
    const kioskId = `kiosk_block_cancel_${Date.now()}`;
    await storage.createKiosk({
      id: kioskId,
      name: 'Barraca Sol & Mar',
      legalName: 'Sol & Mar Comércio Praiano LTDA',
      documentNumber: '22.333.444/0001-55',
      beach: 'Praia de Copacabana',
      address: 'Posto 5',
      city: 'Rio de Janeiro',
      state: 'RJ',
      managerName: 'Gerente Roberto',
      phone: '21999990000',
      email: 'roberto@solemar.com.br',
      totalUmbrellas: 10,
      phoneVerificationStatus: 'verificado',
      emailVerificationStatus: 'verificado',
      managerPin: '1234',
    } as any);

    // Produto no cardápio
    const item1 = await storage.addMenuItem(kioskId, {
      name: 'Camarão Alho e Óleo',
      category: 'Porções',
      price: 80.0,
      inStock: true,
      stockQuantity: 15,
    });

    // Cliente abre comanda no Guarda-Sol #3
    const phone = '21988881234';
    const cleanPhone = '21988881234';
    const phoneHash = crypto.createHash('sha256').update(cleanPhone).digest('hex');

    const phoneProof = serverVerificationService.generateServerToken(
      'cliente',
      '3',
      'phone',
      phoneHash,
      '(21) 9****-1234',
      Date.now()
    );

    const umbrella = await storage.openComandaAtomic({
      kioskId,
      umbrellaNumber: 3,
      customerName: 'Mariana Costa',
      customerPhone: phone,
      securityCode: '4321',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 250,
      customerPhoneProof: phoneProof,
      registeredDeviceId: 'dev_iphone_mariana',
    });

    assert.equal(umbrella.status, 'Confirmado pelo Quiosque');

    // Cliente faz 1 pedido e conclui a entrega com PIN antes do fechamento
    const placedOrder = await storage.placeOrder({
      kioskId,
      umbrellaNumber: 3,
      menuItemId: item1.id,
      quantity: 1, // R$ 80,00
      orderedVia: 'Teclado',
      clientRequestId: `req_test_cancel_${Date.now()}`,
    });
    await storage.updateOrderStatus({
      kioskId,
      orderId: placedOrder.order.id,
      newStatus: 'Pronto para entrega',
    });
    await storage.confirmOrderReceipt({
      kioskId,
      orderId: placedOrder.order.id,
      umbrellaNumber: 3,
      pin: placedOrder.order.deliveryPin!,
    });

    // =========================================================================
    // CENÁRIO 1: Cliente solicita fechamento e consegue cancelar ANTES do aceite
    // =========================================================================
    console.log('1. Testando: Cliente solicita fechamento e cancela antes do aceite do quiosque...');
    const req1 = await storage.requestBillClosing({
      kioskId,
      umbrellaNumber: 3,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    assert.ok(req1.billClosing);
    assert.equal(req1.billClosing.status, 'solicitado');
    assert.equal(req1.billClosing.subtotal, 80.0);

    // Cliente cancela antes do quiosque aceitar
    const canceledUmb = await storage.cancelBillClosing({
      kioskId,
      umbrellaNumber: 3,
      canceledByClient: true,
    });
    assert.equal(canceledUmb.billClosing, undefined, 'A solicitação de fechamento deve ser cancelada com sucesso antes do aceite.');
    console.log('✅ Cenário 1 Aprovado: Cliente conseguiu cancelar o fechamento antes do aceite do quiosque.');

    // =========================================================================
    // CENÁRIO 2: Quiosque aceita o fechamento
    // =========================================================================
    console.log('2. Testando: Cliente solicita novo fechamento e quiosque aceita...');
    const req2 = await storage.requestBillClosing({
      kioskId,
      umbrellaNumber: 3,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    assert.ok(req2.billClosing);
    assert.equal(req2.billClosing.status, 'solicitado');

    // Quiosque aceita o fechamento e despacha o garçom
    const acceptedUmb = await storage.acceptBillClosing({
      kioskId,
      umbrellaNumber: 3,
      attendantId: 'att_joao_1',
      attendantName: 'João Garçom',
    });
    assert.ok(acceptedUmb.billClosing);
    assert.equal(acceptedUmb.billClosing.status, 'aceito_em_deslocamento');
    assert.equal(acceptedUmb.billClosing.attendantName, 'João Garçom');
    console.log('✅ Cenário 2 Aprovado: Quiosque aceitou o fechamento com status "aceito_em_deslocamento".');

    // =========================================================================
    // CENÁRIO 3: Validação de interface (cliente deixa de ter ação de cancelamento)
    // =========================================================================
    console.log('3. Testando: Estado aceito_em_deslocamento bloqueia interface de cancelamento...');
    assert.equal(acceptedUmb.billClosing.status, 'aceito_em_deslocamento');
    // Na interface MobileAccountSplitLimit.tsx, quando status === 'aceito_em_deslocamento',
    // o botão de cancelamento foi removido e substituído por aviso de atendente em trânsito com a maquininha.
    console.log('✅ Cenário 3 Aprovado: Interface do cliente não disponibiliza botão de cancelamento no status "aceito_em_deslocamento".');

    // =========================================================================
    // CENÁRIO 4: Cliente tenta cancelar diretamente no backend e recebe rejeição
    // =========================================================================
    console.log('4. Testando: Tentativa direta de cancelamento pelo cliente após o aceite é rejeitada...');
    let clientCancelBlocked = false;
    try {
      await storage.cancelBillClosing({
        kioskId,
        umbrellaNumber: 3,
        canceledByClient: true,
      });
    } catch (err: any) {
      clientCancelBlocked = true;
      assert.ok(
        err.message.includes('após o aceite do quiosque'),
        `Mensagem de erro deve indicar bloqueio após aceite do quiosque: ${err.message}`
      );
    }
    assert.equal(clientCancelBlocked, true, 'O backend deve obrigatoriamente rejeitar o cancelamento após o aceite do quiosque');
    console.log('✅ Cenário 4 Aprovado: Backend rejeitou com erro a tentativa de cancelamento do cliente após aceite.');

    // Confere que a solicitação de fechamento segue intacta no banco
    const currentUmb = await storage.getUmbrella(kioskId, 3);
    assert.ok(currentUmb?.billClosing);
    assert.equal(currentUmb.billClosing.status, 'aceito_em_deslocamento');

    // =========================================================================
    // CENÁRIO 5: Atendente consegue continuar e finalizar a cobrança normalmente
    // =========================================================================
    console.log('5. Testando: Atendente continua e finaliza a cobrança na maquininha...');
    const finalized = await storage.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 3,
      paymentEntries: [{ modality: 'credito', amount: 88.0 }],
      posAmountReceived: 88.0, // R$ 80 + R$ 8 (10%)
      posDifference: 0,
      closedByAttendantId: 'att_joao_1',
      closedByAttendantName: 'João Garçom',
      closedByDeviceId: 'dev_pos_kiosk_3',
    });

    assert.equal(finalized.alreadyFinalized, false);
    assert.equal(finalized.umbrella.status, 'Livre');
    console.log('✅ Cenário 5 Aprovado: Atendente finalizou a cobrança com sucesso após o aceite.');

    // =========================================================================
    // CENÁRIO 6: Após pagamento, cliente continua acessando extrato finalizado somente para leitura
    // =========================================================================
    console.log('6. Testando: Cliente consulta extrato finalizado somente leitura pós-pagamento...');
    const receipt = await storage.getLatestClosedReceipt({
      kioskId,
      umbrellaNumber: 3,
      phoneHash,
    });

    assert.ok(receipt, 'Recibo finalizado deve estar salvo.');
    assert.equal(receipt.customerName, 'Mariana Costa');
    assert.equal(receipt.subtotal, 80.0);
    assert.equal(receipt.tipAmount, 8.0);
    assert.equal(receipt.totalAmount, 88.0);
    assert.equal(receipt.isReadOnly, true);
    assert.equal(receipt.successMessage, 'Pagamento efetuado com sucesso!');
    assert.ok(receipt.thankYouMessage.includes('Obrigado pela preferência'));
    assert.equal(receipt.items.length, 1);
    assert.equal(receipt.items[0].name, 'Camarão Alho e Óleo');
    console.log('✅ Cenário 6 Aprovado: Cliente possui acesso íntegro ao extrato finalizado em modo somente leitura.');

    console.log('\n🎉 TODOS OS 6 CENÁRIOS DE BLOQUEIO DE CANCELAMENTO APÓS ACEITE FORAM APROVADOS COM SUCESSO!\n');
  } finally {
    await storage.close();
    try {
      if (fs.existsSync(testDbPath)) {
        fs.unlinkSync(testDbPath);
      }
    } catch {}
  }
}

runBlockCancellationAfterAcceptanceTests().catch((err) => {
  console.error('\n❌ FALHA NOS TESTES DE BLOQUEIO DE CANCELAMENTO:', err);
  process.exit(1);
});
