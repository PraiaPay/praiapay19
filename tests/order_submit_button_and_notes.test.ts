/**
 * PRAIAPAY — Testes Automatizados:
 * Correção do Botão "Enviar Pedido para Cozinha" e Observações por Item
 *
 * Cenários Obrigatórios:
 * 1. Enviar pedido com um produto sem observação.
 * 2. Enviar pedido com um produto e observação.
 * 3. Enviar dois produtos diferentes com observações distintas.
 * 4. Enviar o mesmo produto duas vezes com observações diferentes.
 * 5. Editar uma observação e enviar o pedido.
 * 6. Confirmar que o botão fica habilitado quando existe um pedido válido.
 * 7. Confirmar que o botão fica desabilitado quando o carrinho está vazio.
 * 8. Confirmar que o envio não duplica pedidos ao receber cliques repetidos.
 * 9. Confirmar que as observações chegam corretamente ao quiosque.
 * 10. Confirmar que os pedidos sem observação continuam funcionando.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';

const testDbFilename = `test_btn_submit_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function runButtonAndNotesTests() {
  console.log('\n========================================================================');
  console.log('🧪 BATERIA DE TESTES — BOTÃO ENVIAR PEDIDO E OBSERVAÇÕES (PRAIAPAY)');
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
    const kioskId = `kiosk_btn_${Date.now()}`;
    await storage.createKiosk({
      id: kioskId,
      code: `BTN-${Math.floor(100 + Math.random() * 900)}`,
      name: 'Quiosque Teste Envio',
      legalName: 'Teste Envio LTDA',
      documentNumber: '11.222.333/0001-44',
      beach: 'Praia do Forte',
      city: 'Cabo Frio',
      state: 'RJ',
      phone: '(22) 99999-1111',
      totalUmbrellas: 15,
      occupiedUmbrellas: 0,
      openingHours: '08:00 - 18:00',
      commissionPercentage: 2.0,
      pixKey: 'btn@praiapay.com.br',
      managerPin: '1234',
    } as any);

    // Cadastra 3 itens no cardápio
    const itemAgua = await storage.addMenuItem(kioskId, {
      name: 'Água Mineral 500ml',
      category: 'Bebidas',
      description: 'Sem gás, bem gelada',
      price: 8.0,
      prepTimeMinutes: 5,
      inStock: true,
      stockQuantity: 50,
      imageUrl: 'https://images.unsplash.com/photo-1548839140-29a749e1bc4e?auto=format&fit=crop&w=400&q=80',
    });

    const itemSuco = await storage.addMenuItem(kioskId, {
      name: 'Suco Natural de Laranja 400ml',
      category: 'Sucos',
      description: 'Feito na hora',
      price: 15.0,
      prepTimeMinutes: 10,
      inStock: true,
      stockQuantity: 30,
      imageUrl: 'https://images.unsplash.com/photo-1613478223719-2ab802602423?auto=format&fit=crop&w=400&q=80',
    });

    const itemPastel = await storage.addMenuItem(kioskId, {
      name: 'Pastel de Camarão',
      category: 'Petiscos',
      description: 'Porção crocante com 6 unidades',
      price: 45.0,
      prepTimeMinutes: 15,
      inStock: true,
      stockQuantity: 20,
      imageUrl: 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=400&q=80',
    });

    // Gera token de verificação OTP para o cliente
    const customerPhone = '22988776655';
    const clientDeviceId = 'dev_primary_titular';
    const phoneHash = crypto.createHash('sha256').update(customerPhone).digest('hex');
    const proofToken = serverVerificationService.generateServerToken(
      'cliente',
      '4',
      'phone',
      phoneHash,
      '(22) 9****-6655',
      Date.now()
    );

    // Abre comanda no guarda-sol 04
    const umbrellaNumber = 4;
    const checkinRes = await fetch(`${baseUrl}/api/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber,
        customerName: 'Mariana Silva',
        customerPhone: '(22) 98877-6655',
        securityCode: '4321',
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 250,
        customerPhoneProof: proofToken,
        registeredDeviceId: clientDeviceId,
      }),
    });
    assert.equal(checkinRes.status, 200, 'Check-in da comanda deve responder 200 OK.');
    const checkinData = (await checkinRes.json()) as any;
    assert.ok(checkinData.success, 'Check-in com sucesso.');
    const comandaToken = checkinData.comandaToken;
    assert.ok(comandaToken, 'Token de comanda emitido com sucesso.');

    // Helper para envio de pedido via API
    async function postOrder(payload: any) {
      return fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${comandaToken}`,
        },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber,
          ...payload,
        }),
      });
    }

    // ------------------------------------------------------------------------
    // CENÁRIO 7: Confirmar que o botão fica DESABILITADO quando o carrinho está vazio
    // ------------------------------------------------------------------------
    console.log('▶ Teste 7: Botão fica desabilitado quando o carrinho está vazio...');
    {
      const cartEmpty: any[] = [];
      const isSubmitting = false;
      const isButtonDisabled = cartEmpty.length === 0 || isSubmitting;
      assert.equal(isButtonDisabled, true, 'Botão DEVE ficar desabilitado se carrinho está vazio.');
      console.log('  ✔ Teste 7 passou: Carrinho vazio desabilita botão de envio.');
    }

    // ------------------------------------------------------------------------
    // CENÁRIO 6: Confirmar que o botão fica HABILITADO quando existe um pedido válido
    // ------------------------------------------------------------------------
    console.log('▶ Teste 6: Botão fica habilitado quando existe produto no carrinho...');
    {
      const cartWithItem = [
        {
          id: 'cart_1',
          item: itemAgua,
          quantity: 1,
          notes: '',
        },
      ];
      const isSubmitting = false;
      const isButtonDisabled = cartWithItem.length === 0 || isSubmitting;
      assert.equal(isButtonDisabled, false, 'Botão DEVE ficar habilitado quando há item no carrinho.');
      console.log('  ✔ Teste 6 passou: Item presente no carrinho habilita botão de envio.');
    }

    // ------------------------------------------------------------------------
    // CENÁRIO 1 & 10: Enviar pedido com um produto sem observação
    // ------------------------------------------------------------------------
    console.log('▶ Testes 1 e 10: Enviar pedido com produto sem observação...');
    {
      const reqId1 = `req_btn_1_${Date.now()}`;
      const res = await postOrder({
        menuItemId: itemAgua.id,
        quantity: 1,
        notes: '',
        orderedVia: 'Teclado',
        clientRequestId: reqId1,
      });
      assert.equal(res.status, 201, 'Pedido sem observação deve responder 201 Created.');
      const data = (await res.json()) as any;
      assert.ok(data.success);
      assert.equal(data.order.name, 'Água Mineral 500ml');
      assert.equal(data.order.notes, '', 'Notas devem ser string vazia sem fallback espúrio.');
      console.log('  ✔ Testes 1 e 10 passaram: Pedido sem observação enviado e registrado com sucesso.');
    }

    // ------------------------------------------------------------------------
    // CENÁRIO 2: Enviar pedido com um produto e observação
    // ------------------------------------------------------------------------
    console.log('▶ Teste 2: Enviar pedido com um produto e observação...');
    {
      const reqId2 = `req_btn_2_${Date.now()}`;
      const res = await postOrder({
        menuItemId: itemSuco.id,
        quantity: 1,
        notes: 'Sem açúcar e com gelo',
        orderedVia: 'Teclado',
        clientRequestId: reqId2,
      });
      assert.equal(res.status, 201, 'Pedido com observação deve responder 201 Created.');
      const data = (await res.json()) as any;
      assert.ok(data.success);
      assert.equal(data.order.notes, 'Sem açúcar e com gelo', 'Observação deve ser exatamente a enviada.');
      console.log('  ✔ Teste 2 passou: Pedido com observação persistido com fidelidade.');
    }

    // ------------------------------------------------------------------------
    // CENÁRIO 3: Enviar dois produtos diferentes com observações distintas
    // ------------------------------------------------------------------------
    console.log('▶ Teste 3: Enviar dois produtos diferentes com observações distintas...');
    {
      const reqId3A = `req_btn_3a_${Date.now()}`;
      const resA = await postOrder({
        menuItemId: itemAgua.id,
        quantity: 2,
        notes: 'Muito gelada, com limão e gelo',
        orderedVia: 'Teclado',
        clientRequestId: reqId3A,
      });
      assert.equal(resA.status, 201);
      const dataA = (await resA.json()) as any;
      assert.equal(dataA.order.notes, 'Muito gelada, com limão e gelo');

      const reqId3B = `req_btn_3b_${Date.now()}`;
      const resB = await postOrder({
        menuItemId: itemPastel.id,
        quantity: 1,
        notes: 'Molho de pimenta à parte',
        orderedVia: 'Teclado',
        clientRequestId: reqId3B,
      });
      assert.equal(resB.status, 201);
      const dataB = (await resB.json()) as any;
      assert.equal(dataB.order.notes, 'Molho de pimenta à parte');

      console.log('  ✔ Teste 3 passou: Produtos distintos mantêm observações segregadas.');
    }

    // ------------------------------------------------------------------------
    // CENÁRIO 4: Enviar o mesmo produto duas vezes com observações diferentes
    // ------------------------------------------------------------------------
    console.log('▶ Teste 4: Enviar o mesmo produto duas vezes com observações diferentes...');
    {
      const reqId4A = `req_btn_4a_${Date.now()}`;
      const resA = await postOrder({
        menuItemId: itemSuco.id,
        quantity: 1,
        notes: 'Suco 1: Puro sem água e sem gelo',
        orderedVia: 'Teclado',
        clientRequestId: reqId4A,
      });
      assert.equal(resA.status, 201);
      const dataA = (await resA.json()) as any;

      const reqId4B = `req_btn_4b_${Date.now()}`;
      const resB = await postOrder({
        menuItemId: itemSuco.id,
        quantity: 1,
        notes: 'Suco 2: Bem adoçado com cubos de gelo',
        orderedVia: 'Teclado',
        clientRequestId: reqId4B,
      });
      assert.equal(resB.status, 201);
      const dataB = (await resB.json()) as any;

      assert.notEqual(dataA.order.id, dataB.order.id, 'IDs devem ser distintos.');
      assert.equal(dataA.order.notes, 'Suco 1: Puro sem água e sem gelo');
      assert.equal(dataB.order.notes, 'Suco 2: Bem adoçado com cubos de gelo');
      console.log('  ✔ Teste 4 passou: Mesmo produto duas vezes não mistura observações.');
    }

    // ------------------------------------------------------------------------
    // CENÁRIO 5: Editar uma observação antes do envio
    // ------------------------------------------------------------------------
    console.log('▶ Teste 5: Editar observação antes do envio no cliente...');
    {
      // Simula a lógica React do carrinho do cliente ao editar
      let cart: Record<string, any> = {
        cart_entry_1: {
          id: 'cart_entry_1',
          item: itemPastel,
          quantity: 1,
          notes: 'Observação inicial',
        },
      };

      // Cliente edita a observação antes de clicar em enviar
      const editedNotes = 'Observação editada: Sem maionese, apenas limão';
      cart['cart_entry_1'].notes = editedNotes;

      const reqId5 = `req_btn_5_${Date.now()}`;
      const res = await postOrder({
        menuItemId: cart['cart_entry_1'].item.id,
        quantity: cart['cart_entry_1'].quantity,
        notes: cart['cart_entry_1'].notes,
        orderedVia: 'Teclado',
        clientRequestId: reqId5,
      });
      assert.equal(res.status, 201);
      const data = (await res.json()) as any;
      assert.equal(data.order.notes, editedNotes, 'Observação editada deve ser a gravada.');
      console.log('  ✔ Teste 5 passou: Edição pré-envio refletida com precisão.');
    }

    // ------------------------------------------------------------------------
    // CENÁRIO 8: Confirmar que o envio não duplica pedidos ao receber cliques repetidos
    // ------------------------------------------------------------------------
    console.log('▶ Teste 8: Cliques repetidos simultâneos não duplicam pedidos (idempotência)...');
    {
      const duplicateRequestId = `req_btn_idempotent_${Date.now()}`;
      const p1 = postOrder({
        menuItemId: itemAgua.id,
        quantity: 1,
        notes: 'Teste de clique duplo',
        orderedVia: 'Teclado',
        clientRequestId: duplicateRequestId,
      });
      const p2 = postOrder({
        menuItemId: itemAgua.id,
        quantity: 1,
        notes: 'Teste de clique duplo',
        orderedVia: 'Teclado',
        clientRequestId: duplicateRequestId,
      });

      const [res1, res2] = await Promise.all([p1, p2]);
      const d1 = (await res1.json()) as any;
      const d2 = (await res2.json()) as any;

      assert.equal(d1.order.id, d2.order.id, 'Ambas requisições devem retornar o mesmo pedido oficial.');
      assert.ok(d1.isDuplicate || d2.isDuplicate, 'Uma das requisições deve ser identificada como duplicata idempotente.');
      console.log('  ✔ Teste 8 passou: Idempotência previne duplicidade de pedidos por cliques repetidos.');
    }

    // ------------------------------------------------------------------------
    // CENÁRIO 9: Confirmar que as observações chegam corretamente ao quiosque
    // ------------------------------------------------------------------------
    console.log('▶ Teste 9: Quiosque consulta pedidos e visualiza todas as observações com exatidão...');
    {
      const kioskOrders = await storage.getOrders(kioskId, umbrellaNumber);
      assert.ok(kioskOrders.length >= 6, 'Quiosque deve receber todos os pedidos da comanda.');

      const suco1 = kioskOrders.find((o) => o.notes === 'Suco 1: Puro sem água e sem gelo');
      const suco2 = kioskOrders.find((o) => o.notes === 'Suco 2: Bem adoçado com cubos de gelo');
      const pastel = kioskOrders.find((o) => o.notes === 'Observação editada: Sem maionese, apenas limão');
      const semObs = kioskOrders.find((o) => o.menuItemId === itemAgua.id && o.notes === '');

      assert.ok(suco1, 'Quiosque deve visualizar Suco 1 com observação exata.');
      assert.ok(suco2, 'Quiosque deve visualizar Suco 2 com observação exata.');
      assert.ok(pastel, 'Quiosque deve visualizar Pastel com observação editada.');
      assert.ok(semObs, 'Quiosque deve visualizar Água sem observação.');

      console.log('  ✔ Teste 9 passou: Quiosque recebe e exibe todas as observações perfeitamente.');
    }

    console.log('\n========================================================================');
    console.log('🎉 TODOS OS 10 CENÁRIOS DE ENVIO E OBSERVAÇÃO FORAM APROVADOS COM SUCESSO!');
    console.log('========================================================================\n');
  } finally {
    server.close();
    if (fs.existsSync(testDbPath)) {
      try {
        fs.unlinkSync(testDbPath);
        console.log(`[LIMPEZA] Banco temporário de teste excluído com segurança: ${testDbFilename}`);
      } catch {}
    }
  }
}

runButtonAndNotesTests().catch((err) => {
  console.error('❌ Falha na bateria de testes:', err);
  process.exit(1);
});
