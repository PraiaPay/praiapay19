/**
 * PRAIAPAY — Testes Automatizados:
 * Campo de Observação nos Itens do Cardápio
 * 
 * Bateria de Testes com os 12 Cenários Obrigatórios:
 * 1. Adicionar produto sem observação (notes vazio ou ausente).
 * 2. Adicionar produto com observação (notes preenchido).
 * 3. Enviar pedido com observação pelo cliente.
 * 4. Backend salvar corretamente a observação.
 * 5. Quiosque visualizar a observação associada ao produto correto.
 * 6. Dois produtos diferentes com observações diferentes.
 * 7. Mesmo produto adicionado duas vezes com observações diferentes.
 * 8. Observação preservada após atualização da página (novo getOrders/polling).
 * 9. Observação preservada na consulta do pedido.
 * 10. Rejeição de observação acima de 200 caracteres (HTTP 400).
 * 11. Ausência de observação sem gerar erros ou poluição visual.
 * 12. Preservação dos pedidos históricos existentes.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';

const testDbFilename = `test_notes_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function runMenuItemNotesTests() {
  console.log('\n========================================================================');
  console.log('🧪 BATERIA DE TESTES — CAMPO DE OBSERVAÇÃO NOS ITENS (PRAIAPAY)');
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
    const kioskId = `kiosk_notes_${Date.now()}`;
    await storage.createKiosk({
      id: kioskId,
      code: `NOTE-${Math.floor(100 + Math.random() * 900)}`,
      name: 'Quiosque Observações Teste',
      legalName: 'Observações LTDA',
      documentNumber: '99.888.777/0001-11',
      beach: 'Praia de Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 98888-7777',
      totalUmbrellas: 20,
      occupiedUmbrellas: 0,
      openingHours: '08:00 - 18:00',
      commissionPercentage: 2.0,
      pixKey: 'obs@praiapay.com.br',
      managerPin: '1234',
    } as any);

    // Cria atendente oficial e aparelho autorizado
    const attendant = await storage.createAttendant(kioskId, {
      name: 'Garçom Teste',
      role: 'atendente',
      pin: '2222',
      performedByOperatorId: 'manager',
    });

    await storage.registerAuthorizedDeviceAtomic({
      kioskId,
      deviceId: 'dev_kiosk_pos',
      deviceLabel: 'POS Quiosque',
      attendantId: attendant.id,
      attendantName: attendant.name,
      isManagerDevice: true,
      createdByOperatorId: 'manager',
    });

    const opLoginRes = await fetch(`${baseUrl}/api/kiosks/${kioskId}/attendants/pin-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '2222', deviceId: 'dev_kiosk_pos' }),
    });
    const opLoginData = await opLoginRes.json();
    assert.equal(opLoginData.success, true);
    const operatorToken = opLoginData.operatorToken;

    // Cadastra 2 produtos no cardápio
    const item1 = await storage.addMenuItem(kioskId, {
      name: 'Suco de Laranja',
      category: 'Bebidas',
      price: 14.0,
      inStock: true,
      stockQuantity: 50,
      prepTimeMinutes: 5,
    });

    const item2 = await storage.addMenuItem(kioskId, {
      name: 'Hambúrguer Artesanal',
      category: 'Lanches',
      price: 38.0,
      inStock: true,
      stockQuantity: 30,
      prepTimeMinutes: 15,
    });

    const umbrellaNum = 7;
    const clientPhone = '21977778888';
    const phoneHash = crypto.createHash('sha256').update(clientPhone).digest('hex');
    const clientProof = serverVerificationService.generateServerToken(
      'cliente',
      String(umbrellaNum),
      'phone',
      phoneHash,
      '(21) 9****-8888',
      Date.now()
    );

    // Abre comanda
    const checkinRes = await fetch(`${baseUrl}/api/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrellaNum,
        customerName: 'Cliente Observação',
        customerPhone: clientPhone,
        customerPhoneProof: clientProof,
        registeredDeviceId: 'dev_client_obs_1',
      }),
    });
    const checkinData = await checkinRes.json();
    assert.equal(checkinData.success, true);
    const clientToken = checkinData.comandaToken;

    // -------------------------------------------------------------------------
    // CENÁRIO 1 & 11: Adicionar produto sem observação (notes vazio)
    // -------------------------------------------------------------------------
    console.log('▶ Testes 1 e 11: Adicionar produto sem observação (sem poluição visual)...');
    const order1Res = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrellaNum,
        menuItemId: item1.id,
        quantity: 1,
        notes: '', // Sem observação
        orderedVia: 'Teclado',
        clientRequestId: `req_obs_1_${Date.now()}`,
      }),
    });
    const order1Data = await order1Res.json();
    assert.equal(order1Data.success, true);
    const order1 = order1Data.order;
    assert.equal(order1.name, 'Suco de Laranja');
    assert.equal(order1.notes, '', 'Observação deve ser string vazia sem erros');
    console.log('✔ Testes 1 e 11 passaram: Produto sem observação processado sem erro.');

    // -------------------------------------------------------------------------
    // CENÁRIO 2, 3 & 4: Adicionar produto com observação e backend salvar corretamente
    // -------------------------------------------------------------------------
    console.log('▶ Testes 2, 3 e 4: Envio de pedido com observação e persistência no banco...');
    const order2Notes = 'Sem açúcar e com pouco gelo';
    const order2Res = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrellaNum,
        menuItemId: item1.id,
        quantity: 2,
        notes: order2Notes,
        orderedVia: 'Teclado',
        clientRequestId: `req_obs_2_${Date.now()}`,
      }),
    });
    const order2Data = await order2Res.json();
    assert.equal(order2Data.success, true);
    const order2 = order2Data.order;
    assert.equal(order2.notes, order2Notes, 'Backend deve salvar a observação idêntica');

    // Validação direta no banco SQLite
    const order2Db = (storage as any).db.prepare('SELECT * FROM orders WHERE id = ?').get(order2.id) as any;
    assert.equal(order2Db.notes, order2Notes, 'Banco SQLite deve armazenar o texto da observação');
    console.log('✔ Testes 2, 3 e 4 passaram: Observação enviada e gravada no banco com exatidão.');

    // -------------------------------------------------------------------------
    // CENÁRIO 6: Dois produtos diferentes com observações diferentes
    // -------------------------------------------------------------------------
    console.log('▶ Teste 6: Dois produtos diferentes com observações diferentes...');
    const orderBurgerNotes = 'Sem cebola, maionese à parte';
    const order3Res = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrellaNum,
        menuItemId: item2.id,
        quantity: 1,
        notes: orderBurgerNotes,
        orderedVia: 'Teclado',
        clientRequestId: `req_obs_3_${Date.now()}`,
      }),
    });
    const order3Data = await order3Res.json();
    assert.equal(order3Data.success, true);
    assert.equal(order3Data.order.name, 'Hambúrguer Artesanal');
    assert.equal(order3Data.order.notes, orderBurgerNotes);
    assert.notEqual(order3Data.order.notes, order2.notes, 'Produtos não podem misturar observações');
    console.log('✔ Teste 6 passou: Produtos diferentes preservam observações independentes.');

    // -------------------------------------------------------------------------
    // CENÁRIO 7: Mesmo produto adicionado duas vezes com observações diferentes
    // -------------------------------------------------------------------------
    console.log('▶ Teste 7: Mesmo produto adicionado duas vezes com observações diferentes...');
    const order4Notes = 'Adoçante separado, bem gelado';
    const order4Res = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrellaNum,
        menuItemId: item1.id,
        quantity: 1,
        notes: order4Notes,
        orderedVia: 'Teclado',
        clientRequestId: `req_obs_4_${Date.now()}`,
      }),
    });
    const order4Data = await order4Res.json();
    assert.equal(order4Data.success, true);
    assert.equal(order4Data.order.notes, order4Notes);
    assert.notEqual(order4Data.order.id, order2.id);
    assert.equal(order4Data.order.menuItemId, order2.menuItemId, 'Mesmo produto');
    assert.notEqual(order4Data.order.notes, order2.notes, 'Observações diferentes preservadas');
    console.log('✔ Teste 7 passou: Mesmo produto com observações diferentes não sobrescreve nem mistura.');

    // -------------------------------------------------------------------------
    // CENÁRIO 5 & 8 & 9: Quiosque visualiza e consulta pedidos com observações preservadas após atualização
    // -------------------------------------------------------------------------
    console.log('▶ Testes 5, 8 e 9: Quiosque consulta pedidos e observações são preservadas...');
    const kioskOrdersRes = await fetch(`${baseUrl}/api/orders?kioskId=${kioskId}`, {
      headers: { Authorization: `Bearer ${operatorToken}` },
    });
    const kioskOrdersData = await kioskOrdersRes.json();
    assert.equal(kioskOrdersData.success, true);
    const ordersList = kioskOrdersData.orders as any[];

    const foundNoNotes = ordersList.find((o) => o.id === order1.id);
    assert.ok(foundNoNotes);
    assert.equal(foundNoNotes.notes, '');

    const foundJuice1 = ordersList.find((o) => o.id === order2.id);
    assert.ok(foundJuice1);
    assert.equal(foundJuice1.notes, order2Notes);

    const foundBurger = ordersList.find((o) => o.id === order3Data.order.id);
    assert.ok(foundBurger);
    assert.equal(foundBurger.notes, orderBurgerNotes);

    const foundJuice2 = ordersList.find((o) => o.id === order4Data.order.id);
    assert.ok(foundJuice2);
    assert.equal(foundJuice2.notes, order4Notes);
    console.log('✔ Testes 5, 8 e 9 passaram: Quiosque recebe todas as observações com total fidelidade.');

    // -------------------------------------------------------------------------
    // CENÁRIO 10: Rejeição de observação acima de 200 caracteres
    // -------------------------------------------------------------------------
    console.log('▶ Teste 10: Rejeição de observação com mais de 200 caracteres...');
    const longNotes = 'A'.repeat(201);
    const failLongRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrellaNum,
        menuItemId: item1.id,
        quantity: 1,
        notes: longNotes,
        orderedVia: 'Teclado',
        clientRequestId: `req_obs_long_${Date.now()}`,
      }),
    });
    const failLongData = await failLongRes.json();
    assert.equal(failLongData.success, false, 'Deve rejeitar mais de 200 caracteres');
    assert.match(failLongData.errorMessage, /200 caracteres/i);

    // Teste com exatamente 200 caracteres (DEVE PASSAR)
    const exact200Notes = 'B'.repeat(200);
    const pass200Res = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: umbrellaNum,
        menuItemId: item1.id,
        quantity: 1,
        notes: exact200Notes,
        orderedVia: 'Teclado',
        clientRequestId: `req_obs_exact_${Date.now()}`,
      }),
    });
    const pass200Data = await pass200Res.json();
    assert.equal(pass200Data.success, true, 'Exatamente 200 caracteres deve ser aceito');
    assert.equal(pass200Data.order.notes.length, 200);
    console.log('✔ Teste 10 passou: Validação estrita do limite de 200 caracteres no backend.');

    // -------------------------------------------------------------------------
    // CENÁRIO 12: Preservação de pedidos históricos existentes
    // -------------------------------------------------------------------------
    console.log('▶ Teste 12: Preservação de pedidos históricos existentes...');
    // Insere pedido histórico simulado com formato anterior
    (storage as any).db.prepare(`
      INSERT INTO orders (
        id, kiosk_id, umbrella_number, menu_item_id, name,
        unit_price, quantity, notes, ordered_by, ordered_via,
        status, estimated_minutes, timestamp, created_at, active_sale_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'ORD-HISTORIC-999',
      kioskId,
      umbrellaNum,
      item1.id,
      item1.name,
      14.0,
      1,
      'Preparo tradicional',
      `Guarda-Sol #${umbrellaNum}`,
      'Teclado',
      'Entregue no Guarda-Sol',
      5,
      '10:00',
      Date.now() - 3600000,
      'VND-HISTORIC'
    );

    const checkHistoric = await storage.getOrders(kioskId);
    const historicOrder = checkHistoric.find((o) => o.id === 'ORD-HISTORIC-999');
    assert.ok(historicOrder, 'Pedido histórico deve ser lido com sucesso');
    assert.equal(historicOrder.notes, 'Preparo tradicional');
    console.log('✔ Teste 12 passou: Pedidos históricos permanecem íntegros.');

    console.log('\n========================================================================');
    console.log('🎉 TODOS OS 12 CENÁRIOS DE OBSERVAÇÃO FORAM VALIDADOS COM SUCESSO!');
    console.log('========================================================================\n');
  } finally {
    server.close();
    if (fs.existsSync(testDbPath)) {
      try {
        fs.unlinkSync(testDbPath);
      } catch {}
    }
  }
}

runMenuItemNotesTests().catch((err) => {
  console.error('❌ Falha nos testes de observação dos itens:', err);
  process.exit(1);
});
