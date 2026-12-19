/**
 * PRAIAPAY — Testes Automatizados: Remoção Completa do PIN do Fluxo de Fechamento no AppQuiosque
 * 
 * Verificação Estrita dos 7 Cenários Obrigatórios:
 * 1. Cliente envia pedido e recebe PIN de entrega (4 dígitos).
 * 2. PIN permanece visível para o cliente nos status previstos de entrega ('Aguardando Aceite', 'Aceite · Preparando', 'Pronto para entrega').
 * 3. Cliente solicita fechamento da conta.
 * 4. AppQuiosque recebe a solicitação SEM exibir o PIN do cliente (API e componentes sanitizados).
 * 5. Aceite e finalização do fechamento continuam funcionando normalmente (cálculos financeiros, 10% taxa, 2% comissão).
 * 6. PIN continua validando normalmente a entrega de pedidos pelo atendente via confirmação de PIN.
 * 7. PIN não aparece em notificações, modais ou detalhes da comanda no AppQuiosque.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { SqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { serverVerificationService } from '../src/server/serverVerificationService.js';

async function runKioskClosingPinRemovalTests() {
  console.log('\n🔒 INICIANDO TESTES — REMOÇÃO DO PIN DO FLUXO DE FECHAMENTO NO APPQUIOSQUE (PRAIAPAY)\n');

  const testDbFilename = `test_closing_pin_removal_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
  const testDbPath = path.resolve('./.data', testDbFilename);

  const storage = new SqliteOperationsStorage(testDbPath);
  await storage.assertSchemaReady();

  try {
    const kioskId = `kiosk_closing_pin_${Date.now()}`;
    await storage.createKiosk({
      id: kioskId,
      name: 'Barraca Sol Dourado',
      legalName: 'Sol Dourado Comércio de Alimentos LTDA',
      documentNumber: '11.222.333/0001-44',
      beach: 'Praia de Ipanema',
      address: 'Posto 9',
      city: 'Rio de Janeiro',
      state: 'RJ',
      managerName: 'Carlos Silveira',
      phone: '21988887777',
      email: 'carlos@soldourado.com.br',
      totalUmbrellas: 15,
      phoneVerificationStatus: 'verificado',
      emailVerificationStatus: 'verificado',
      managerPin: '1234',
    } as any);

    // Adiciona atendente no quiosque
    const attendant = await storage.createAttendant(kioskId, {
      name: 'Marcos Atendente',
      role: 'atendente',
      pin: '4321',
      performedByOperatorId: 'op_manager',
    });

    // Adiciona produtos ao cardápio
    const item1 = await storage.addMenuItem(kioskId, {
      name: 'Porção de Peixe Empanado',
      category: 'Petiscos',
      price: 90.0,
      inStock: true,
      stockQuantity: 20,
    });
    const item2 = await storage.addMenuItem(kioskId, {
      name: 'Água de Coco Gelada',
      category: 'Bebidas',
      price: 12.0,
      inStock: true,
      stockQuantity: 50,
    });

    // 1. Cliente faz check-in no Guarda-Sol #5
    const umbrellaNumber = 5;
    const phone = '21999991234';
    const phoneHash = crypto.createHash('sha256').update(phone).digest('hex');
    const phoneProof = serverVerificationService.generateServerToken(
      'cliente',
      '5',
      'phone',
      phoneHash,
      '(21) 9****-1234',
      Date.now()
    );

    await storage.openComandaAtomic({
      kioskId,
      umbrellaNumber,
      customerName: 'Fernanda Rocha',
      customerPhone: phone,
      securityCode: '9876',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 300,
      customerPhoneProof: phoneProof,
      registeredDeviceId: 'dev_iphone_fernanda',
    });

    console.log('✅ Setup inicial de quiosque e comanda concluído com sucesso.');

    // =========================================================================
    // CENÁRIO 1: Cliente envia pedido e recebe PIN de entrega (4 dígitos)
    // =========================================================================
    console.log('\n--- CENÁRIO 1: Cliente envia pedido e recebe PIN de entrega de 4 dígitos ---');
    const { order: order1 } = await storage.placeOrder({
      kioskId,
      umbrellaNumber,
      menuItemId: item1.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });

    assert.ok(order1.id, 'Pedido deve ter um ID gerado');
    assert.strictEqual(order1.umbrellaNumber, umbrellaNumber, 'Número do guarda-sol correto');
    assert.ok(order1.deliveryPin, 'Cliente deve receber o deliveryPin gerado no backend');
    assert.strictEqual(typeof order1.deliveryPin, 'string', 'deliveryPin deve ser string');
    assert.strictEqual(order1.deliveryPin?.length, 4, 'deliveryPin deve conter exatamente 4 dígitos');
    assert.match(order1.deliveryPin!, /^\d{4}$/, 'deliveryPin deve ser puramente numérico com 4 dígitos');

    const customerPin = order1.deliveryPin!;
    console.log(`✅ Pedido #${order1.id} criado com PIN: ${customerPin}`);

    // =========================================================================
    // CENÁRIO 2: PIN permanece visível para o cliente nos status previstos de entrega
    // =========================================================================
    console.log('\n--- CENÁRIO 2: PIN permanece visível para o cliente nos status previstos ---');
    
    // Status 1: Aguardando Aceite (status inicial do pedido)
    assert.strictEqual(order1.status, 'Aguardando Aceite', 'Status inicial deve ser Aguardando Aceite');
    let clientOrders = await storage.getOrders(kioskId, undefined, true, umbrellaNumber);
    let clientOrder = clientOrders.find(o => o.id === order1.id);
    assert.strictEqual(clientOrder?.deliveryPin, customerPin, 'PIN deve estar visível no status Aguardando Aceite para o cliente');

    // Status 2: Aceite · Preparando
    await storage.updateOrderStatus({
      kioskId,
      orderId: order1.id,
      newStatus: 'Aceite · Preparando',
      performedByAttendantId: attendant.id,
      performedByAttendantName: attendant.name,
    });
    clientOrders = await storage.getOrders(kioskId, undefined, true, umbrellaNumber);
    clientOrder = clientOrders.find(o => o.id === order1.id);
    assert.strictEqual(clientOrder?.deliveryPin, customerPin, 'PIN deve estar visível no status Aceite · Preparando para o cliente');

    // Status 3: Pronto para entrega
    await storage.updateOrderStatus({
      kioskId,
      orderId: order1.id,
      newStatus: 'Pronto para entrega',
      performedByAttendantId: attendant.id,
      performedByAttendantName: attendant.name,
    });
    clientOrders = await storage.getOrders(kioskId, undefined, true, umbrellaNumber);
    clientOrder = clientOrders.find(o => o.id === order1.id);
    assert.strictEqual(clientOrder?.deliveryPin, customerPin, 'PIN deve estar visível no status Pronto para entrega para o cliente');

    // Sigilo: Operadores e quiosque NUNCA recebem deliveryPin na listagem
    const operatorOrders = await storage.getOrders(kioskId, undefined, false);
    const operatorOrder = operatorOrders.find(o => o.id === order1.id);
    assert.strictEqual(operatorOrder?.deliveryPin, undefined, 'Atendente/Quiosque NUNCA deve receber o deliveryPin do pedido');
    console.log('✅ PIN de entrega visível para o cliente nos 3 status previstos e oculto para operadores.');

    // Conclui entrega do pedido com o PIN antes de solicitar o fechamento da comanda
    await storage.confirmOrderReceipt({
      kioskId,
      orderId: order1.id,
      umbrellaNumber,
      pin: customerPin,
    });

    // =========================================================================
    // CENÁRIO 3 & 4: Cliente solicita fechamento e AppQuiosque NÃO exibe PIN
    // =========================================================================
    console.log('\n--- CENÁRIO 3 & 4: Solicitação de fechamento e ausência de PIN no AppQuiosque ---');
    const closedReqUmbrella = await storage.requestBillClosing({
      kioskId,
      umbrellaNumber,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });

    assert.ok(closedReqUmbrella.billClosing, 'Solicitação de fechamento deve ser registrada');
    assert.strictEqual(closedReqUmbrella.billClosing?.status, 'solicitado', 'Status de fechamento deve ser solicitado');
    assert.strictEqual(closedReqUmbrella.securityCode, '', 'securityCode retornado pela comanda deve ser vazio (sem vazamento de PIN)');

    // Consulta do quiosque / operador
    const kioskUmbrellas = await storage.getUmbrellas(kioskId);
    const kioskUmbrella5 = kioskUmbrellas.find(u => u.umbrellaNumber === umbrellaNumber);
    assert.ok(kioskUmbrella5, 'Guarda-sol 5 encontrado no quiosque');
    assert.strictEqual(kioskUmbrella5?.securityCode, '', 'AppQuiosque nunca deve receber securityCode populado da comanda');

    // Inspeção de código-fonte das telas do quiosque: garantir ausência de "PIN da Areia", "PIN de Segurança na Areia" e "PIN de Segurança (Areia)"
    const fechamentosSrc = fs.readFileSync(path.resolve('./src/components/kiosk/KioskFechamentosScreen.tsx'), 'utf-8');
    const wizardSrc = fs.readFileSync(path.resolve('./src/components/kiosk/KioskConferenciaWizard.tsx'), 'utf-8');
    const comandaDetailsSrc = fs.readFileSync(path.resolve('./src/components/kiosk/KioskComandaDetailsScreen.tsx'), 'utf-8');

    assert.ok(!fechamentosSrc.includes('PIN de Segurança na Areia:'), 'KioskFechamentosScreen não deve conter texto de PIN');
    assert.ok(!fechamentosSrc.includes('u.securityCode'), 'KioskFechamentosScreen não deve referenciar u.securityCode');
    
    assert.ok(!wizardSrc.includes('PIN da Areia:'), 'KioskConferenciaWizard não deve conter texto de PIN da Areia');
    assert.ok(!wizardSrc.includes('umbrella.securityCode'), 'KioskConferenciaWizard não deve referenciar umbrella.securityCode');

    assert.ok(!comandaDetailsSrc.includes('PIN de Segurança (Areia):'), 'KioskComandaDetailsScreen não deve conter texto de PIN');
    console.log('✅ Telas do quiosque verificadas: nenhum PIN ou código é exibido nos cards ou modais de fechamento.');

    // =========================================================================
    // CENÁRIO 5: Aceite e finalização do fechamento continuam funcionando normalmente
    // =========================================================================
    console.log('\n--- CENÁRIO 5: Aceite e finalização do fechamento continuam funcionando ---');
    const acceptedUmbrella = await storage.acceptBillClosing({
      kioskId,
      umbrellaNumber,
      attendantId: attendant.id,
      attendantName: attendant.name,
    });

    assert.strictEqual(acceptedUmbrella.billClosing?.status, 'aceito_em_deslocamento', 'Fechamento aceito pelo quiosque');
    assert.strictEqual(acceptedUmbrella.billClosing?.attendantName, attendant.name, 'Nome do atendente registrado');
    assert.strictEqual(acceptedUmbrella.securityCode, '', 'securityCode continua vazio e seguro');

    // Finalização da comanda (conferência de maquininha)
    const finalizeRes = await storage.finalizeBillClosing({
      kioskId,
      umbrellaNumber,
      paymentEntries: [
        { modality: 'credito', amount: acceptedUmbrella.billClosing?.totalAmount || 0 },
      ],
      posAmountReceived: acceptedUmbrella.billClosing?.totalAmount,
      posDifference: 0,
      closedByAttendantId: attendant.id,
      closedByAttendantName: attendant.name,
    });

    assert.strictEqual(finalizeRes.alreadyFinalized, false, 'Finalização processada pela primeira vez');
    assert.strictEqual(finalizeRes.umbrella.status, 'Livre', 'Guarda-sol liberado após finalização');
    assert.strictEqual(finalizeRes.umbrella.securityCode, '', 'securityCode limpo após encerramento');

    // Recibo finalizado somente-leitura gerado
    const receipt = await storage.getLatestClosedReceipt({ kioskId, umbrellaNumber, phoneHash });
    assert.ok(receipt, 'Recibo finalizado deve ser gerado');
    assert.strictEqual(receipt?.kioskId, kioskId, 'KioskId no recibo coincide');
    assert.strictEqual(receipt?.umbrellaNumber, umbrellaNumber, 'UmbrellaNumber no recibo coincide');
    assert.ok(receipt?.totalAmount && receipt.totalAmount > 0, 'TotalAmount no recibo é positivo');
    console.log('✅ Fechamento aceito e finalizado com sucesso; recibo somente-leitura gerado.');

    // =========================================================================
    // CENÁRIO 6: PIN continua validando normalmente a entrega de pedidos pelo atendente
    // =========================================================================
    console.log('\n--- CENÁRIO 6: PIN continua validando entrega de pedidos pelo atendente ---');

    // Abre nova comanda após o encerramento do Cenário 5 e envia novo pedido ativo
    await storage.openComandaAtomic({
      kioskId,
      umbrellaNumber,
      customerName: 'Fernanda Rocha',
      customerPhone: phone,
      securityCode: '9876',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 300,
      customerPhoneProof: phoneProof,
      registeredDeviceId: 'dev_iphone_fernanda',
    });
    const { order: order2 } = await storage.placeOrder({
      kioskId,
      umbrellaNumber,
      menuItemId: item2.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });
    const order2Pin = order2.deliveryPin!;

    // Atualiza pedido para Pronto para entrega antes da validação do PIN
    await storage.updateOrderStatus({
      kioskId,
      orderId: order2.id,
      newStatus: 'Pronto para entrega',
    });

    // Teste de rejeição de PIN incorreto
    let wrongPinCaught = false;
    try {
      await storage.confirmOrderReceipt({
        kioskId,
        orderId: order2.id,
        pin: order2Pin === '0000' ? '9999' : '0000', // PIN incorreto
        confirmedByAttendantId: attendant.id,
        confirmedByAttendantName: attendant.name,
      });
    } catch (err: any) {
      wrongPinCaught = true;
      assert.match(err.message, /PIN/i, 'Erro deve mencionar o PIN');
    }
    assert.strictEqual(wrongPinCaught, true, 'Tentativa com PIN incorreto deve lançar erro');

    // Teste de aceitação com o PIN correto de 4 dígitos informado pelo cliente
    const deliveredOrder = await storage.confirmOrderReceipt({
      kioskId,
      orderId: order2.id,
      pin: order2Pin, // PIN correto
      confirmedByAttendantId: attendant.id,
      confirmedByAttendantName: attendant.name,
    });

    assert.strictEqual(deliveredOrder.status, 'Entregue no Guarda-Sol', 'Status do pedido atualizado para Entregue no Guarda-Sol');
    console.log('✅ Validação verbal do PIN do cliente pelo atendente opera perfeitamente.');

    // =========================================================================
    // CENÁRIO 7: PIN não aparece em notificações, modais ou detalhes da comanda no AppQuiosque
    // =========================================================================
    console.log('\n--- CENÁRIO 7: Ausência de PIN em notificações, modais e detalhes da comanda ---');
    
    // 1. Verificação de dados: Todas as comandas do quiosque nunca contêm securityCode
    const allUmbrellas = await storage.getUmbrellas(kioskId);
    for (const u of allUmbrellas) {
      assert.strictEqual(u.securityCode, '', 'Comanda do quiosque nunca deve retornar securityCode populado');
      if (u.billClosing) {
        assert.strictEqual((u.billClosing as any).deliveryPin, undefined, 'billClosing não deve conter deliveryPin');
        assert.strictEqual((u.billClosing as any).pin, undefined, 'billClosing não deve conter pin');
      }
    }

    // 2. Verificação dos arquivos de componentes e modais do quiosque: nenhum exibe PIN do cliente
    const kioskSrcDir = path.resolve('./src/components/kiosk');
    const files = fs.readdirSync(kioskSrcDir);
    for (const f of files) {
      if (f.endsWith('.tsx')) {
        const content = fs.readFileSync(path.join(kioskSrcDir, f), 'utf-8');
        // Nenhum componente ou modal do quiosque pode exibir PIN da comanda ou do cliente
        assert.ok(!content.includes('PIN de Segurança na Areia:'), `Arquivo ${f} contém texto proibido: PIN de Segurança na Areia:`);
        assert.ok(!content.includes('PIN da Areia:'), `Arquivo ${f} contém texto proibido: PIN da Areia:`);
        assert.ok(!content.includes('PIN de Segurança (Areia):'), `Arquivo ${f} contém texto proibido: PIN de Segurança (Areia):`);
      }
    }
    console.log('✅ Nenhuma tela, modal ou detalhes de comanda do AppQuiosque expõe o PIN do cliente.');

    console.log('\n🎉 TODOS OS 7 CENÁRIOS OBRIGATÓRIOS FORAM VALIDADOS COM SUCESSO!\n');
  } finally {
    if (fs.existsSync(testDbPath)) {
      try {
        fs.unlinkSync(testDbPath);
      } catch {}
    }
  }
}

runKioskClosingPinRemovalTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ ERRO NO TESTE:', err);
    process.exit(1);
  });
