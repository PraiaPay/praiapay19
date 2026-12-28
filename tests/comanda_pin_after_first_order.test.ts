import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { INITIAL_KIOSKS, type KioskProfile, type OrderItemEntry, type UmbrellaSession } from '../src/data/kiosksData.js';
import { getDisplayableComandaPin } from '../src/utils/clientOrderSelectors.js';
import { MobileClientOrdersTracker } from '../src/components/MobileClientOrdersTracker.js';
import { MobileAccountSplitLimit } from '../src/components/MobileAccountSplitLimit.js';
import { MobileUmbrellaCheckIn } from '../src/components/MobileUmbrellaCheckIn.js';

const testDbFilename = `test_comanda_pin_first_order_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function runTests() {
  console.log('\n================================================================================');
  console.log('🔐 TESTES — PIN DA COMANDA SOMENTE APÓS O PRIMEIRO PEDIDO CONFIRMADO');
  console.log('================================================================================\n');

  const expressModule = await import('express');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { PostgresOperationsStorage } = await import('../src/server/storage/PostgresOperationsStorage.js');

  const app = expressModule.default();
  app.use(expressModule.default.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}/api`;

  try {
    const kioskId = `kiosk_pin_gate_${Date.now()}`;
    await sqliteOperationsStorage.createKiosk({
      id: kioskId,
      code: 'PINGATE',
      name: 'Quiosque Teste PIN Comanda',
      legalName: 'Quiosque Teste PIN LTDA',
      documentNumber: '55.555.555/0001-55',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 98888-5555',
      totalUmbrellas: 10,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'pingate@praiapay.com.br',
      managerPin: '7412',
    } as any);

    const menuItem = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Água de Coco Gelada',
      category: 'Coco & Sucos',
      description: 'Natural',
      price: 12.0,
      prepTimeMinutes: 3,
      inStock: true,
      stockQuantity: 20,
    });

    const opCreated = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: `gerente_pin_gate_${Date.now()}`,
      password: 'Password!12345',
      role: 'proprietario',
      name: 'Operador Teste',
    });
    const operatorToken = sessionService.createOperatorToken({
      operatorId: opCreated.id,
      kioskId,
      name: opCreated.name,
      role: 'proprietario',
      attendantId: opCreated.id,
      tokenVersion: opCreated.tokenVersion,
    });

    const makeVerifiedPhoneProof = (phone: string, umbrellaNumber: number) => {
      const digits = phone.replace(/\D/g, '');
      const phoneHash = crypto.createHash('sha256').update(digits).digest('hex');
      return serverVerificationService.generateServerToken(
        'cliente',
        String(umbrellaNumber),
        'phone',
        phoneHash,
        '(21) 9****-0000',
        Date.now()
      );
    };

    // =========================================================================
    // 1. CHECK-IN SEM securityCode: GERA PIN ALEATÓRIO E OCULTA ANTES DO 1º PEDIDO
    // =========================================================================
    const phoneA = '21987654321'; // últimos 4 dígitos = 4321 (proposital para provar que NÃO usa 4321/sufixo!)
    const phoneAHash = crypto.createHash('sha256').update(phoneA).digest('hex');
    const phoneAProof = makeVerifiedPhoneProof(phoneA, 1);

    const checkinARes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Cliente A',
        customerPhone: phoneA,
        customerPhoneProof: phoneAProof,
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 200,
        registeredDeviceId: 'dev_cliente_a',
      }),
    });
    assert.equal(checkinARes.status, 200, 'Check-in Cliente A deve ter sucesso');
    const checkinAJson: any = await checkinARes.json();
    const tokenA: string = checkinAJson.comandaToken;
    assert.ok(tokenA, 'Check-in deve emitir comandaToken');
    assert.equal(checkinAJson.umbrella?.securityCode, undefined, 'PIN da comanda NUNCA deve ser retornado no check-in');

    // Lê PIN real gerado aleatoriamente no banco para conferência do teste
    const rawUmbA = (sqliteOperationsStorage as any).db
      .prepare('SELECT security_code FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?')
      .get(kioskId, 1) as { security_code?: string };
    const actualComandaPinA = String(rawUmbA?.security_code || '');
    assert.match(actualComandaPinA, /^\d{4}$/, 'Backend deve gerar PIN aleatório de 4 dígitos');

    // GET /comandas/my-active antes do primeiro pedido -> securityCode vazio!
    const myActiveBeforeRes = await fetch(`${baseUrl}/comandas/my-active`, {
      headers: { 'x-comanda-token': tokenA },
    });
    assert.equal(myActiveBeforeRes.status, 200);
    const myActiveBeforeJson: any = await myActiveBeforeRes.json();
    assert.equal(
      myActiveBeforeJson.activeComanda.umbrella.securityCode,
      '',
      'PIN da comanda deve permanecer oculto antes do primeiro pedido'
    );

    // UI antes do primeiro pedido: mesmo que securityCode exista no objeto, não exibe!
    const umbrellaWithNoOrders: UmbrellaSession = {
      ...myActiveBeforeJson.activeComanda.umbrella,
      securityCode: actualComandaPinA,
    };
    assert.equal(getDisplayableComandaPin([], umbrellaWithNoOrders), null);
    const kioskEmptyOrders: KioskProfile = {
      ...INITIAL_KIOSKS[0],
      id: kioskId,
      umbrellas: [umbrellaWithNoOrders],
      orders: [],
    };
    const trackerBeforeHtml = renderToStaticMarkup(
      React.createElement(MobileClientOrdersTracker, {
        kiosk: kioskEmptyOrders,
        activeUmbrella: umbrellaWithNoOrders,
      })
    );
    assert.equal(
      trackerBeforeHtml.includes('orders-comanda-pin-card'),
      false,
      'Aba Pedidos não deve exibir PIN da comanda antes do primeiro pedido'
    );
    const comandaBeforeHtml = renderToStaticMarkup(
      React.createElement(MobileAccountSplitLimit, {
        kiosk: kioskEmptyOrders,
        activeUmbrella: umbrellaWithNoOrders,
        onUpdateUmbrella: () => {},
      })
    );
    assert.equal(
      comandaBeforeHtml.includes('comanda-tab-pin-card'),
      false,
      'Aba Comanda não deve exibir PIN da comanda antes do primeiro pedido'
    );
    const checkInBeforeHtml = renderToStaticMarkup(
      React.createElement(MobileUmbrellaCheckIn, {
        kiosk: kioskEmptyOrders,
        activeUmbrella: umbrellaWithNoOrders,
        currentDeviceId: 'dev_cliente_a',
        onUpdateUmbrella: () => {},
        onConfirmByKiosk: () => {},
        onNavigateToMenu: () => {},
      })
    );
    assert.equal(
      checkInBeforeHtml.includes('active-comanda-pin-value'),
      false,
      'Tela de check-in/comanda ativa não deve exibir PIN antes do primeiro pedido'
    );
    console.log('  ✓ PIN oculto no check-in, em my-active e em todas as telas antes do primeiro pedido');

    // =========================================================================
    // 2. PEDIDO APENAS NEGADO NÃO DESBLOQUEIA O PIN DA COMANDA
    // =========================================================================
    const deniedOrderRes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-comanda-token': tokenA,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        menuItemId: menuItem.id,
        quantity: 1,
        orderedVia: 'Teclado',
        clientRequestId: `req_denied_${Date.now()}`,
      }),
    });
    assert.equal(deniedOrderRes.status, 201);
    const deniedOrderJson: any = await deniedOrderRes.json();
    const firstOrder: OrderItemEntry = deniedOrderJson.order;
    const firstOrderDeliveryPin = firstOrder.deliveryPin;
    assert.ok(firstOrderDeliveryPin && /^\d{4}$/.test(firstOrderDeliveryPin), 'Pedido deve ter deliveryPin independente de 4 dígitos');

    // Nega o primeiro pedido -> volta a não ter pedido confirmado ativo
    (sqliteOperationsStorage as any).db
      .prepare(`UPDATE orders SET status = 'Negado · Produto Acabou' WHERE id = ?`)
      .run(firstOrder.id);

    const afterDeniedRes = await fetch(`${baseUrl}/comandas/my-active`, {
      headers: { 'x-comanda-token': tokenA },
    });
    const afterDeniedJson: any = await afterDeniedRes.json();
    assert.equal(
      afterDeniedJson.activeComanda.umbrella.securityCode,
      '',
      'Pedido negado não deve liberar o PIN da comanda'
    );
    console.log('  ✓ Pedido negado não libera o PIN da comanda');

    // =========================================================================
    // 3. PRIMEIRO PEDIDO CONFIRMADO -> LIBERA PIN ALEATÓRIO AO CLIENTE TITULAR
    // =========================================================================
    const orderARes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-comanda-token': tokenA,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        menuItemId: menuItem.id,
        quantity: 2,
        orderedVia: 'Teclado',
        clientRequestId: `req_ok_a_${Date.now()}`,
      }),
    });
    assert.equal(orderARes.status, 201);
    const orderAJson: any = await orderARes.json();
    assert.equal(
      orderAJson.comandaSecurityCode,
      actualComandaPinA,
      'POST /orders deve liberar o PIN real da comanda após primeiro pedido confirmado'
    );
    assert.ok(orderAJson.order?.deliveryPin, 'Pedido deve ter deliveryPin próprio');

    // GET /comandas/my-active agora retorna o PIN aleatório real enquanto comanda estiver ativa
    const myActiveAfterRes = await fetch(`${baseUrl}/comandas/my-active`, {
      headers: { 'x-comanda-token': tokenA },
    });
    assert.equal(myActiveAfterRes.status, 200);
    const myActiveAfterJson: any = await myActiveAfterRes.json();
    assert.equal(
      myActiveAfterJson.activeComanda.umbrella.securityCode,
      actualComandaPinA,
      'GET /comandas/my-active deve manter o PIN disponível para o titular enquanto a comanda estiver ativa'
    );

    // UI após primeiro pedido confirmado: separação estrita entre PIN da comanda e código de entrega
    const kioskAfterOrderA: KioskProfile = {
      ...INITIAL_KIOSKS[0],
      id: kioskId,
      umbrellas: [myActiveAfterJson.activeComanda.umbrella],
      orders: [orderAJson.order],
    };
    const trackerWaitingHtml = renderToStaticMarkup(
      React.createElement(MobileClientOrdersTracker, {
        kiosk: kioskAfterOrderA,
        activeUmbrella: myActiveAfterJson.activeComanda.umbrella,
      })
    );
    assert.equal(
      trackerWaitingHtml.includes('orders-comanda-pin-card'),
      false,
      'Aba Pedidos não deve exibir PIN da comanda'
    );
    assert.equal(
      trackerWaitingHtml.includes(`>${actualComandaPinA}<`),
      false,
      'Aba Pedidos não deve exibir valor do PIN da comanda'
    );
    assert.equal(
      trackerWaitingHtml.includes('order-delivery-pin-card'),
      false,
      'Código de entrega não deve aparecer enquanto o pedido estiver Aguardando Aceite'
    );

    const readyOrderA: OrderItemEntry = {
      ...orderAJson.order,
      status: 'Pronto para entrega',
    };
    const trackerReadyHtml = renderToStaticMarkup(
      React.createElement(MobileClientOrdersTracker, {
        kiosk: { ...kioskAfterOrderA, orders: [readyOrderA] },
        activeUmbrella: myActiveAfterJson.activeComanda.umbrella,
      })
    );
    assert.equal(trackerReadyHtml.includes('orders-comanda-pin-card'), false);
    assert.ok(trackerReadyHtml.includes('data-testid="order-delivery-pin-card"'));
    assert.ok(trackerReadyHtml.includes('Código de confirmação da entrega'));
    assert.ok(trackerReadyHtml.includes('Informe este código ao atendente somente quando receber seu pedido.'));
    assert.ok(trackerReadyHtml.includes(`>${orderAJson.order.deliveryPin}<`), 'Aba Pedidos deve exibir código de entrega quando pronto');

    const comandaAfterHtml = renderToStaticMarkup(
      React.createElement(MobileAccountSplitLimit, {
        kiosk: kioskAfterOrderA,
        activeUmbrella: myActiveAfterJson.activeComanda.umbrella,
        onUpdateUmbrella: () => {},
      })
    );
    assert.ok(comandaAfterHtml.includes('data-testid="comanda-tab-pin-card"'));
    assert.ok(comandaAfterHtml.includes(`>${actualComandaPinA}<`), 'Aba Comanda deve exibir PIN da comanda');
    assert.equal(
      comandaAfterHtml.includes('order-delivery-pin-card'),
      false,
      'Aba Comanda não deve exibir card de código de entrega'
    );
    console.log('  ✓ Separação contextual validada após 1º pedido confirmado (Comanda vs Pedidos)');

    // =========================================================================
    // 4. SEGUNDO CLIENTE + BATCH ORDER: ISOLAMENTO TOTAL E PIN INDEPENDENTE
    // =========================================================================
    const phoneB = '11912349988';
    const phoneBProof = makeVerifiedPhoneProof(phoneB, 2);

    const checkinBRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        customerName: 'Cliente B',
        customerPhone: phoneB,
        customerPhoneProof: phoneBProof,
        peopleCount: 1,
        limitMode: 'total',
        spendingLimit: 150,
        registeredDeviceId: 'dev_cliente_b',
      }),
    });
    assert.equal(checkinBRes.status, 200);
    const checkinBJson: any = await checkinBRes.json();
    const tokenB: string = checkinBJson.comandaToken;
    assert.equal(checkinBJson.umbrella?.securityCode, undefined);

    const rawUmbB = (sqliteOperationsStorage as any).db
      .prepare('SELECT security_code FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?')
      .get(kioskId, 2) as { security_code?: string };
    const actualComandaPinB = String(rawUmbB?.security_code || '');
    assert.match(actualComandaPinB, /^\d{4}$/);
    assert.notEqual(actualComandaPinB, '9988', 'PIN aleatório não deve ser derivado do celular (ou improváveis 1/9000)');

    // Cliente B faz pedido via /orders/batch
    const batchBRes = await fetch(`${baseUrl}/orders/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-comanda-token': tokenB,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        items: [{ menuItemId: menuItem.id, quantity: 1 }],
        orderedVia: 'Voz',
        clientRequestId: `req_batch_b_${Date.now()}`,
      }),
    });
    assert.equal(batchBRes.status, 201);
    const batchBJson: any = await batchBRes.json();
    assert.equal(batchBJson.comandaSecurityCode, actualComandaPinB, 'POST /orders/batch deve retornar PIN da comanda ao titular');
    assert.ok(batchBJson.deliveryPin && /^\d{4}$/.test(batchBJson.deliveryPin), 'Pedido batch deve ter deliveryPin independente');

    // Cliente B não pode ver a comanda do Cliente A
    const bTriesARes = await fetch(`${baseUrl}/kiosks/${kioskId}/umbrellas/1`, {
      headers: { 'x-comanda-token': tokenB },
    });
    assert.ok(
      bTriesARes.status === 401 || bTriesARes.status === 403,
      `Cliente B não pode consultar guarda-sol de Cliente A (recebeu ${bTriesARes.status})`
    );

    // Cliente B em my-active vê exclusivamente o próprio guarda-sol e PIN
    const bMyActiveRes = await fetch(`${baseUrl}/comandas/my-active`, {
      headers: { 'x-comanda-token': tokenB },
    });
    const bMyActiveJson: any = await bMyActiveRes.json();
    assert.equal(bMyActiveJson.activeComanda.umbrella.umbrellaNumber, 2);
    assert.equal(bMyActiveJson.activeComanda.umbrella.securityCode, actualComandaPinB);

    // Operador NUNCA recebe securityCode nem comandaSecurityCode
    const opUmbRes = await fetch(`${baseUrl}/kiosks/${kioskId}/umbrellas/1`, {
      headers: { 'x-operator-token': operatorToken },
    });
    const opUmbJson: any = await opUmbRes.json();
    assert.equal(opUmbJson.umbrella.securityCode, '', 'Operador nunca recebe PIN da comanda');

    const opKioskRes = await fetch(`${baseUrl}/kiosks/${kioskId}`, {
      headers: { 'x-operator-token': operatorToken },
    });
    const opKioskJson: any = await opKioskRes.json();
    for (const u of opKioskJson.kiosk.umbrellas || []) {
      assert.equal(u.securityCode, '', 'GET /kiosks/:id nunca expõe PIN da comanda');
    }

    const opMyActiveRes = await fetch(`${baseUrl}/comandas/my-active`, {
      headers: { 'x-operator-token': operatorToken },
    });
    assert.equal(opMyActiveRes.status, 403, 'Operador não pode usar /comandas/my-active');

    const opOrderRes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-operator-token': operatorToken,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        menuItemId: menuItem.id,
        quantity: 1,
        orderedVia: 'Teclado',
        clientRequestId: `req_op_order_${Date.now()}`,
      }),
    });
    assert.equal(opOrderRes.status, 201);
    const opOrderJson: any = await opOrderRes.json();
    assert.equal(opOrderJson.comandaSecurityCode, undefined, 'Operador nunca recebe comandaSecurityCode ao lançar pedido');
    assert.equal(opOrderJson.order.deliveryPin, undefined, 'Operador nunca recebe deliveryPin ao lançar pedido');

    // Sem autenticação -> 401
    const unauthRes = await fetch(`${baseUrl}/comandas/my-active`);
    assert.equal(unauthRes.status, 401);

    // Endpoint público GET /kiosks nunca expõe PIN
    const pubKiosksRes = await fetch(`${baseUrl}/kiosks`);
    const pubKiosksJson: any = await pubKiosksRes.json();
    const pubText = JSON.stringify(pubKiosksJson);
    assert.equal(pubText.includes(`"securityCode":"${actualComandaPinA}"`), false);
    assert.equal(pubText.includes(`"securityCode":"${actualComandaPinB}"`), false);

    // Comanda encerrada (cobrado_concluido) deixa de retornar PIN
    (sqliteOperationsStorage as any).db
      .prepare(`UPDATE umbrellas SET bill_closing = ? WHERE kiosk_id = ? AND umbrella_number = ?`)
      .run(JSON.stringify({ status: 'cobrado_concluido' }), kioskId, 1);
    const afterClosedPin = await sqliteOperationsStorage.getOwnerComandaPinIfHasOrder({
      kioskId,
      umbrellaNumber: 1,
      phoneHash: phoneAHash,
    });
    assert.equal(afterClosedPin, null, 'Comanda encerrada/paga não deve continuar expondo o PIN');

    console.log('  ✓ Isolamento estrito entre clientes, operador, público e pós-encerramento validado');

    // =========================================================================
    // 5. PARIDADE POSTGRESQL (PGlite)
    // =========================================================================
    const { runPendingMigrations } = await import('../src/db/migrator.js');
    const pgHandle = await createIsolatedTempPostgresPool();
    await runPendingMigrations(pgHandle.pool as any);
    try {
      const pgStorage = new PostgresOperationsStorage(pgHandle.pool as any);
      await pgStorage.assertSchemaReady();
      const pgKioskId = `pg_kiosk_pin_${Date.now()}`;
      await pgStorage.createKiosk({
        id: pgKioskId,
        code: 'PGPIN',
        name: 'Quiosque PG PIN',
        legalName: 'Quiosque PG PIN LTDA',
        documentNumber: '66.666.666/0001-66',
        beach: 'Leblon',
        city: 'Rio de Janeiro',
        state: 'RJ',
        phone: '(21) 97777-6666',
        totalUmbrellas: 5,
        occupiedUmbrellas: 0,
        commissionPercentage: 2.0,
        pixKey: 'pgpin@praiapay.com.br',
        managerPin: '8523',
      } as any);
      const pgItem = await pgStorage.addMenuItem(pgKioskId, {
        name: 'Suco Natural',
        category: 'Sucos',
        description: 'Fresco',
        price: 15,
        prepTimeMinutes: 4,
        inStock: true,
        stockQuantity: 10,
      });
      const pgPhone = '21966665555';
      const pgPhoneHash = crypto.createHash('sha256').update(pgPhone).digest('hex');
      const pgRandomPin = crypto.randomInt(1000, 10000).toString();
      await pgStorage.openComandaAtomic({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        customerName: 'Cliente PG',
        customerPhone: pgPhone,
        securityCode: pgRandomPin,
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 200,
        customerPhoneProof: makeVerifiedPhoneProof(pgPhone, 1),
        registeredDeviceId: 'dev_pg_1',
      });

      assert.equal(
        await pgStorage.getOwnerComandaPinIfHasOrder({
          kioskId: pgKioskId,
          umbrellaNumber: 1,
          phoneHash: pgPhoneHash,
        }),
        null,
        'PG: PIN deve ficar oculto antes do primeiro pedido'
      );

      await pgStorage.placeOrder({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        menuItemId: pgItem.id,
        quantity: 1,
        orderedVia: 'Teclado',
        clientRequestId: `pg_req_${Date.now()}`,
      });

      assert.equal(
        await pgStorage.getOwnerComandaPinIfHasOrder({
          kioskId: pgKioskId,
          umbrellaNumber: 1,
          phoneHash: 'hash_errado_de_outro_cliente',
        }),
        null,
        'PG: outro cliente não pode obter PIN'
      );

      assert.equal(
        await pgStorage.getOwnerComandaPinIfHasOrder({
          kioskId: pgKioskId,
          umbrellaNumber: 1,
          phoneHash: pgPhoneHash,
        }),
        pgRandomPin,
        'PG: titular recebe PIN aleatório após primeiro pedido confirmado'
      );
      console.log('  ✓ Paridade PostgreSQL validada com sucesso');
    } finally {
      await pgHandle.cleanup();
    }

    console.log('\n================================================================================');
    console.log('🎉 TODOS OS TESTES DE PIN DA COMANDA APÓS 1º PEDIDO PASSARAM!');
    console.log('================================================================================\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    } catch {
      // ignora erro de limpeza
    }
  }
}

runTests().catch((err) => {
  console.error('❌ FALHA NOS TESTES DE PIN DA COMANDA:', err);
  process.exit(1);
});
