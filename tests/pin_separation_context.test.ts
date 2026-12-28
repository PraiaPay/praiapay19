/**
 * PRAIAPAY — Testes: Separação Visual e Contextual entre PIN da Comanda e PIN da Entrega
 *
 * Cobre os 9 cenários obrigatórios:
 * 1. PIN da comanda exibido somente após o primeiro pedido confirmado.
 * 2. PIN da entrega exibido somente quando o pedido está em "Pronto para entrega".
 * 3. PIN da comanda NÃO aparece na tela de entrega (MobileClientOrdersTracker).
 * 4. PIN da entrega NÃO aparece na identificação da comanda (MobileAccountSplitLimit / MobileUmbrellaCheckIn).
 * 5. PIN da comanda e PIN de entrega permanecem independentes.
 * 6. Entrega NÃO pode ser confirmada com PIN incorreto (nem com o PIN da comanda).
 * 7. Entrega confirmada oculta o código de entrega e exibe os itens na aba Comanda.
 * 8. Transferência de guarda-sol preserva a comanda e seu PIN.
 * 9. Fluxos existentes de pedidos e entregas permanecem íntegros.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { INITIAL_KIOSKS, type KioskProfile, type OrderItemEntry, type UmbrellaSession } from '../src/data/kiosksData.js';
import { MobileClientOrdersTracker } from '../src/components/MobileClientOrdersTracker.js';
import { MobileAccountSplitLimit } from '../src/components/MobileAccountSplitLimit.js';
import { MobileUmbrellaCheckIn } from '../src/components/MobileUmbrellaCheckIn.js';

const testDbFilename = `test_pin_separation_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function run() {
  console.log('\n================================================================');
  console.log('🔐 TESTES — SEPARAÇÃO CONTEXTUAL: PIN DA COMANDA vs ENTREGA');
  console.log('================================================================\n');

  const { SqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');

  const storage = new SqliteOperationsStorage(testDbPath);
  await storage.assertSchemaReady();

  try {
    const kioskId = `kiosk_pin_sep_${Date.now()}`;
    await storage.createKiosk({
      id: kioskId,
      code: 'PINSEP',
      name: 'Quiosque Separação PIN',
      legalName: 'Separação LTDA',
      documentNumber: '45.997.418/0001-53',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-0001',
      totalUmbrellas: 15,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'pinsep@praiapay.test',
      managerPin: '7412',
    } as any);

    const item = await storage.addMenuItem(kioskId, {
      name: 'Água de Coco Natural',
      category: 'Bebidas',
      price: 12,
      inStock: true,
      stockQuantity: 30,
    });

    const phone = '21988887777';
    const phoneHash = crypto.createHash('sha256').update(phone).digest('hex');
    const phoneProof = serverVerificationService.generateServerToken(
      'cliente',
      '5',
      'phone',
      phoneHash,
      '(21) 9****-7777',
      Date.now()
    );
    const comandaPin = '4829';

    await storage.openComandaAtomic({
      kioskId,
      umbrellaNumber: 5,
      customerName: 'Cliente Separação',
      customerPhone: phone,
      securityCode: comandaPin,
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 200,
      customerPhoneProof: phoneProof,
      registeredDeviceId: 'dev_sep_1',
    });

    const umbrellaNoOrders: UmbrellaSession = {
      umbrellaNumber: 5,
      qrCodeHash: 'qr-sep-5',
      status: 'Confirmado pelo Quiosque',
      customerName: 'Cliente Separação',
      customerPhone: phone,
      securityCode: comandaPin,
      registeredDeviceId: 'dev_sep_1',
      locationEnabled: false,
      coordinates: '',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 200,
      checkInTime: '11:00',
    };

    const baseKiosk: KioskProfile = {
      ...INITIAL_KIOSKS[0],
      id: kioskId,
      umbrellas: [umbrellaNoOrders],
      orders: [],
    };

    // 1. PIN da comanda NÃO aparece antes do primeiro pedido confirmado
    const comandaEmptyHtml = renderToStaticMarkup(
      React.createElement(MobileAccountSplitLimit, {
        kiosk: baseKiosk,
        activeUmbrella: umbrellaNoOrders,
        onUpdateUmbrella: () => {},
      })
    );
    assert.equal(comandaEmptyHtml.includes('comanda-tab-pin-card'), false);
    assert.equal(comandaEmptyHtml.includes(`>${comandaPin}<`), false);

    const checkInEmptyHtml = renderToStaticMarkup(
      React.createElement(MobileUmbrellaCheckIn, {
        kiosk: baseKiosk,
        activeUmbrella: umbrellaNoOrders,
        currentDeviceId: 'dev_sep_1',
        onUpdateUmbrella: () => {},
        onConfirmByKiosk: () => {},
        onNavigateToMenu: () => {},
      })
    );
    assert.equal(checkInEmptyHtml.includes('active-comanda-pin-value'), false);
    console.log('  ✓ [1] PIN da comanda oculto antes do primeiro pedido confirmado');

    // Cria pedido real com deliveryPin independente
    const { order } = await storage.placeOrder({
      kioskId,
      umbrellaNumber: 5,
      menuItemId: item.id,
      quantity: 2,
      orderedVia: 'Teclado',
      clientRequestId: `req_sep_${Date.now()}`,
    });
    const deliveryPin = order.deliveryPin!;
    assert.match(deliveryPin, /^\d{4}$/);
    assert.notEqual(deliveryPin, comandaPin, 'Test fixtures must use distinct PINs');

    const kioskWaiting = { ...baseKiosk, orders: [order] };

    // 2. PIN da entrega NÃO aparece em Aguardando Aceite nem Aceite · Preparando
    const trackerWaitHtml = renderToStaticMarkup(
      React.createElement(MobileClientOrdersTracker, {
        kiosk: kioskWaiting,
        activeUmbrella: umbrellaNoOrders,
      })
    );
    assert.equal(trackerWaitHtml.includes('order-delivery-pin-card'), false);
    assert.equal(trackerWaitHtml.includes(`>${deliveryPin}<`), false);
    assert.ok(trackerWaitHtml.includes('order-delivery-pin-pending-notice'));

    const preparingOrder: OrderItemEntry = { ...order, status: 'Aceite · Preparando' };
    const trackerPrepHtml = renderToStaticMarkup(
      React.createElement(MobileClientOrdersTracker, {
        kiosk: { ...baseKiosk, orders: [preparingOrder] },
        activeUmbrella: umbrellaNoOrders,
      })
    );
    assert.equal(trackerPrepHtml.includes('order-delivery-pin-card'), false);
    assert.equal(trackerPrepHtml.includes(`>${deliveryPin}<`), false);
    console.log('  ✓ [2] Código de entrega oculto antes de "Pronto para entrega"');

    // 2b + 3. Em "Pronto para entrega", exibe somente código de entrega com título e orientação exatos — nunca o PIN da comanda
    const readyOrder: OrderItemEntry = { ...order, status: 'Pronto para entrega' };
    const trackerReadyHtml = renderToStaticMarkup(
      React.createElement(MobileClientOrdersTracker, {
        kiosk: { ...baseKiosk, orders: [readyOrder] },
        activeUmbrella: umbrellaNoOrders,
      })
    );
    assert.ok(trackerReadyHtml.includes('data-testid="order-delivery-pin-card"'));
    assert.ok(trackerReadyHtml.includes('Código de confirmação da entrega'));
    assert.ok(trackerReadyHtml.includes('Informe este código ao atendente somente quando receber seu pedido.'));
    assert.ok(trackerReadyHtml.includes(`>${deliveryPin}<`));
    assert.equal(trackerReadyHtml.includes('orders-comanda-pin-card'), false);
    assert.equal(trackerReadyHtml.includes(`>${comandaPin}<`), false);
    console.log('  ✓ [3] Tela de entrega exibe somente código de entrega (sem PIN da comanda)');

    // 4. Telas de identificação da comanda exibem apenas PIN da comanda (nunca código de entrega)
    const comandaReadyHtml = renderToStaticMarkup(
      React.createElement(MobileAccountSplitLimit, {
        kiosk: { ...baseKiosk, orders: [readyOrder] },
        activeUmbrella: umbrellaNoOrders,
        onUpdateUmbrella: () => {},
      })
    );
    assert.ok(comandaReadyHtml.includes('data-testid="comanda-tab-pin-card"'));
    assert.ok(comandaReadyHtml.includes(`>${comandaPin}<`));
    assert.equal(comandaReadyHtml.includes('order-delivery-pin-card'), false);
    assert.equal(comandaReadyHtml.includes(`>${deliveryPin}<`), false);

    const checkInReadyHtml = renderToStaticMarkup(
      React.createElement(MobileUmbrellaCheckIn, {
        kiosk: { ...baseKiosk, orders: [readyOrder] },
        activeUmbrella: umbrellaNoOrders,
        currentDeviceId: 'dev_sep_1',
        onUpdateUmbrella: () => {},
        onConfirmByKiosk: () => {},
        onNavigateToMenu: () => {},
      })
    );
    assert.ok(checkInReadyHtml.includes('data-testid="active-comanda-pin-value"'));
    assert.ok(checkInReadyHtml.includes(`>${comandaPin}<`));
    assert.equal(checkInReadyHtml.includes('order-delivery-pin-card'), false);
    assert.equal(checkInReadyHtml.includes(`>${deliveryPin}<`), false);
    console.log('  ✓ [4] Telas da comanda exibem somente PIN da comanda (sem código de entrega)');

    // 5 + 6. PINs independentes: tentar confirmar entrega usando o PIN da comanda deve ser rejeitado
    await storage.updateOrderStatus({
      kioskId,
      orderId: order.id,
      newStatus: 'Aceite · Preparando',
    });
    await storage.updateOrderStatus({
      kioskId,
      orderId: order.id,
      newStatus: 'Pronto para entrega',
    });
    await assert.rejects(
      async () => {
        await storage.confirmOrderReceipt({
          kioskId,
          orderId: order.id,
          umbrellaNumber: 5,
          pin: comandaPin,
        });
      },
      /PIN incorreto/
    );
    console.log('  ✓ [5,6] PINs independentes e entrega bloqueada com PIN da comanda ou incorreto');

    // 7. Confirmação com deliveryPin correto oculta código na aba Pedidos e move item para aba Comanda
    const delivered = await storage.confirmOrderReceipt({
      kioskId,
      orderId: order.id,
      umbrellaNumber: 5,
      pin: deliveryPin,
    });
    assert.equal(delivered.status, 'Entregue no Guarda-Sol');
    assert.equal(delivered.deliveryPin, undefined);

    const trackerAfterDelivery = renderToStaticMarkup(
      React.createElement(MobileClientOrdersTracker, {
        kiosk: { ...baseKiosk, orders: [delivered] },
        activeUmbrella: umbrellaNoOrders,
      })
    );
    assert.equal(trackerAfterDelivery.includes('order-delivery-pin-card'), false);
    assert.equal(trackerAfterDelivery.includes(`>${deliveryPin}<`), false);
    assert.ok(trackerAfterDelivery.includes('Nenhum pedido em andamento.'));

    const comandaAfterDelivery = renderToStaticMarkup(
      React.createElement(MobileAccountSplitLimit, {
        kiosk: { ...baseKiosk, orders: [delivered] },
        activeUmbrella: umbrellaNoOrders,
        onUpdateUmbrella: () => {},
      })
    );
    assert.ok(comandaAfterDelivery.includes('Água de Coco Natural'));
    assert.ok(comandaAfterDelivery.includes(`>${comandaPin}<`));
    assert.equal(comandaAfterDelivery.includes(`>${deliveryPin}<`), false);
    console.log('  ✓ [7] Após entrega confirmada, código desaparece e consumo vai para Comanda');

    // 8 + 9. Transferência de guarda-sol preserva comanda, histórico e PIN da comanda
    const op = await storage.createOperatorAccount({
      kioskId,
      username: `owner_sep_${Date.now()}`,
      password: 'OwnerPassword#2026!',
      role: 'proprietario',
      name: 'Proprietário Sep',
    });
    await storage.transferUmbrellaAtomic({
      kioskId,
      fromUmbrellaNumber: 5,
      toUmbrellaNumber: 9,
      performedByOperatorId: op.id,
      performedByName: op.name,
      performedByRole: 'proprietario',
      reason: 'Cliente trocou para sombra',
    });
    const pinnedAfterTransfer = await storage.getOwnerComandaPinIfHasOrder({
      kioskId,
      umbrellaNumber: 9,
      phoneHash,
    });
    assert.equal(pinnedAfterTransfer, comandaPin, 'Transferência deve preservar exatamente o PIN da comanda');
    console.log('  ✓ [8,9] Transferência de guarda-sol preserva comanda e seu PIN');

    console.log('\n🎉 TODOS OS 9 CENÁRIOS DE SEPARAÇÃO DE PIN PASSARAM!\n');
  } finally {
    try {
      storage.close();
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
      if (fs.existsSync(`${testDbPath}-wal`)) fs.unlinkSync(`${testDbPath}-wal`);
      if (fs.existsSync(`${testDbPath}-shm`)) fs.unlinkSync(`${testDbPath}-shm`);
    } catch {
      // ignore cleanup error
    }
  }
}

run().catch((err) => {
  console.error('❌ Falha nos testes de separação de PIN:', err);
  process.exit(1);
});
