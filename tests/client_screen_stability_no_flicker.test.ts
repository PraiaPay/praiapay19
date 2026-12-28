import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { KioskProfile, OrderItemEntry, UmbrellaSession } from '../src/data/kiosksData.js';
import {
  areJsonValuesEqual,
  hasSameQrContext,
  mergeClientUmbrellaAndOrdersIntoKiosk,
  mergeKioskPublicMetadata,
  MonotonicComandaSyncGuard,
  preserveClientOrderPins,
  preserveClientUmbrellaFields,
} from '../src/utils/clientSyncStability.js';
import { mergeKioskListEntry, mergeRefreshedKioskEntry } from '../src/utils/kioskSyncState.js';
import { AppPraiaPayCliente } from '../src/apps/AppPraiaPayCliente.js';

function createBaseUmbrella(overrides: Partial<UmbrellaSession> = {}): UmbrellaSession {
  return {
    umbrellaId: 'umb_gs1',
    umbrellaNumber: 1,
    qrCodeHash: '',
    qrVersion: 1,
    qrActive: true,
    status: 'Confirmado pelo Quiosque',
    customerName: 'Ana Praia',
    customerPhone: '(21) *****-9999',
    securityCode: '4821',
    registeredDeviceId: 'dev_cliente_1',
    registeredDeviceLabel: 'Celular Titular',
    locationEnabled: false,
    coordinates: '',
    peopleCount: 2,
    limitMode: 'total',
    spendingLimit: 300,
    checkInTime: '11:00',
    activeSaleId: 'sale_100',
    customerPhoneVerified: true,
    customerEmailVerified: false,
    ...overrides,
  };
}

function createBaseOrder(overrides: Partial<OrderItemEntry> = {}): OrderItemEntry {
  return {
    id: 'ord_1',
    orderGroupId: 'grp_1',
    menuItemId: 'item_1',
    name: 'Água de Coco',
    quantity: 2,
    unitPrice: 12,
    notes: '',
    orderedBy: 'Ana Praia (GS #1)',
    umbrellaNumber: 1,
    orderedVia: 'Teclado',
    status: 'Pronto para entrega',
    deliveryPin: '7394',
    estimatedMinutes: 5,
    timestamp: '11:10',
    activeSaleId: 'sale_100',
    ...overrides,
  } as OrderItemEntry;
}

function createBaseKiosk(overrides: Partial<KioskProfile> = {}): KioskProfile {
  return {
    id: 'kiosk_test_stability',
    code: 'QST',
    name: 'Quiosque Sol',
    beach: 'Ipanema',
    city: 'Rio de Janeiro',
    state: 'RJ',
    phone: '21999990000',
    region: 'Sudeste',
    totalUmbrellas: 20,
    occupiedUmbrellas: 1,
    activeOrdersCount: 1,
    avgWaitMinutes: 10,
    rating: 4.9,
    status: 'ativo',
    menu: [
      {
        id: 'item_1',
        name: 'Água de Coco',
        category: 'Bebidas',
        description: 'Gelada',
        price: 12,
        prepTimeMinutes: 5,
        inStock: true,
        servingInfo: '1 unidade',
        voiceKeywords: ['agua', 'coco'],
        imageUrl: '',
      },
    ],
    umbrellas: [createBaseUmbrella()],
    orders: [createBaseOrder()],
    attendants: [],
    pendingAttendantCalls: [],
    inProgressAttendantCalls: [],
    monetizationModel: 'percentage',
    fixedMonthlyFee: 0,
    commissionPercentage: 2,
    monthlyRevenue: 0,
    monthlyGrowthPercent: 0,
    targetGrowthPercent: 0,
    managerName: 'Gestor Teste',
    ...overrides,
  };
}

async function runTests() {
  console.log('🧪 Iniciando testes de estabilidade da tela do App Cliente (anti-piscada)...\n');

  // 1. Periodic identical polling returns EXACT same object references (no wasted re-renders)
  console.log('1. Polling periódico com dados idênticos preserva referências de objeto...');
  const kiosk = createBaseKiosk();
  const identicalPublicDto: KioskProfile = {
    ...kiosk,
    umbrellas: undefined as any,
    orders: undefined as any,
    attendants: undefined as any,
    pendingAttendantCalls: undefined,
    inProgressAttendantCalls: undefined,
  };
  const afterPublicPoll = mergeKioskPublicMetadata(kiosk, identicalPublicDto);
  assert.equal(afterPublicPoll, kiosk, 'Polling público idêntico deve manter a mesma referência de kiosk');

  const afterAtomicComandaPoll = mergeClientUmbrellaAndOrdersIntoKiosk({
    kiosk,
    umbrella: createBaseUmbrella(),
    currentDeviceId: 'dev_cliente_1',
    fetchedOrders: [createBaseOrder()],
    saleChanged: false,
  });
  assert.equal(afterAtomicComandaPoll, kiosk, 'Polling de comanda+pedidos idêntico deve manter a mesma referência');

  const afterListPoll = mergeKioskListEntry(
    kiosk,
    { ...kiosk, umbrellas: [], orders: [], attendants: [] },
    { id: kiosk.id, name: kiosk.name }
  );
  assert.equal(afterListPoll, kiosk, 'syncKiosksFromServer idêntico deve manter a mesma referência');

  const afterFullRefresh = mergeRefreshedKioskEntry(kiosk, createBaseKiosk(), 'dev_cliente_1');
  assert.equal(afterFullRefresh, kiosk, 'refreshActiveKiosk idêntico deve manter a mesma referência');

  // Key-order independent equality
  assert.equal(areJsonValuesEqual({ a: 1, b: 2 }, { b: 2, a: 1 }), true);
  assert.equal(areJsonValuesEqual({ a: 1, b: undefined }, { a: 1 }), true);
  assert.equal(areJsonValuesEqual({ a: 1 }, { a: 2 }), false);

  // 2. Real change updates ONLY the affected slice
  console.log('2. Atualização real altera somente os dados modificados...');
  const updatedOrder = createBaseOrder({ status: 'Entregue no Guarda-Sol', deliveryPin: undefined });
  const afterOrderChange = mergeClientUmbrellaAndOrdersIntoKiosk({
    kiosk,
    umbrella: createBaseUmbrella(),
    currentDeviceId: 'dev_cliente_1',
    fetchedOrders: [updatedOrder],
    saleChanged: false,
  });
  assert.notEqual(afterOrderChange, kiosk, 'Mudança real de pedido deve atualizar referência do quiosque');
  assert.equal(afterOrderChange.umbrellas, kiosk.umbrellas, 'Umbrellas inalteradas devem preservar referência');
  assert.equal(afterOrderChange.menu, kiosk.menu, 'Menu inalterado deve preservar referência');
  assert.equal(afterOrderChange.orders[0].status, 'Entregue no Guarda-Sol');

  // 3. Operator-sanitized poll (split mode / shared browser) does NOT wipe PIN, device binding, or deliveryPin
  console.log('3. Poll de operador sanitizado (modo split) não apaga PIN da comanda, deliveryPin nem fechamento aceito...');
  const lockedClientUmbrella = createBaseUmbrella({
    securityCode: '4821',
    billClosing: {
      requestedAt: '11:30',
      subtotal: 24,
      tipIncluded: true,
      tipAmount: 2.4,
      totalAmount: 26.4,
      peopleCount: 1,
      amountPerPerson: 26.4,
      paymentMethod: 'card_100',
      status: 'aceito_em_deslocamento',
      locked: true,
      lockedAt: '2026-12-28T14:31:00.000Z',
    },
  });
  const kioskWithLockedPin = createBaseKiosk({
    umbrellas: [lockedClientUmbrella],
    orders: [createBaseOrder({ deliveryPin: '7394', status: 'Pronto para entrega' })],
  });

  const operatorSanitizedPayload = createBaseKiosk({
    umbrellas: [
      createBaseUmbrella({
        securityCode: '', // sanitized by GET /api/kiosks/:id operator branch
        registeredDeviceId: undefined, // sanitized by includeDeviceId: false
        billClosing: undefined, // stale/missing
      }),
    ],
    orders: [
      createBaseOrder({
        deliveryPin: undefined, // operator never receives deliveryPin
        status: 'Pronto para entrega',
      }),
    ],
  });

  const mergedOperatorRefresh = mergeRefreshedKioskEntry(
    kioskWithLockedPin,
    operatorSanitizedPayload,
    'dev_cliente_1'
  );
  assert.equal(mergedOperatorRefresh.umbrellas[0].securityCode, '4821', 'PIN da comanda não pode desaparecer');
  assert.equal(mergedOperatorRefresh.umbrellas[0].registeredDeviceId, 'dev_cliente_1', 'Vínculo do dispositivo não pode sumir');
  assert.equal(mergedOperatorRefresh.umbrellas[0].billClosing?.status, 'aceito_em_deslocamento', 'Fechamento aceito não pode regredir');
  assert.equal(mergedOperatorRefresh.orders[0].deliveryPin, '7394', 'PIN de entrega ativo não pode piscar/sumir');

  // 4. New activeSaleId isolates completely (never inherits old PIN or closing)
  console.log('4. Nova comanda (activeSaleId diferente) isola PIN e fechamento anteriores...');
  const nextSessionUmbrella = preserveClientUmbrellaFields(
    lockedClientUmbrella,
    createBaseUmbrella({
      activeSaleId: 'sale_200',
      securityCode: '',
      billClosing: undefined,
    }),
    'dev_cliente_1'
  );
  assert.equal(nextSessionUmbrella.securityCode, '', 'Nova comanda não pode herdar PIN antigo');
  assert.equal(nextSessionUmbrella.billClosing, undefined, 'Nova comanda não pode herdar fechamento antigo');

  // Delivered/denied orders must NOT keep old deliveryPin
  const deliveredWithoutPin = preserveClientOrderPins(
    [createBaseOrder({ deliveryPin: '7394', status: 'Pronto para entrega' })],
    [createBaseOrder({ deliveryPin: undefined, status: 'Entregue no Guarda-Sol' })]
  );
  assert.equal(deliveredWithoutPin[0].deliveryPin, undefined, 'Pedido entregue não deve reter deliveryPin');

  // 5. Out-of-order / delayed responses rejected by MonotonicComandaSyncGuard
  console.log('5. Respostas atrasadas e fora de ordem são descartadas pela guarda monotônica...');
  const guard = new MonotonicComandaSyncGuard();
  const slowPollSeq = guard.startSync();
  const fastPollSeq = guard.startSync();

  assert.equal(guard.commitIfLatest(fastPollSeq), true, 'Poll mais recente deve ser aplicado');
  assert.equal(guard.canApply(slowPollSeq), false, 'Poll atrasado não pode sobrescrever poll mais recente');
  assert.equal(guard.commitIfLatest(slowPollSeq), false);

  const preMutationPollSeq = guard.startSync();
  guard.markMutation(); // Ex.: check-in, envio de pedido ou fechamento confirmado
  assert.equal(guard.canApply(preMutationPollSeq), false, 'Poll iniciado antes da mutação deve ser descartado');
  assert.equal(guard.commitIfLatest(preMutationPollSeq), false);

  const postMutationPollSeq = guard.startSync();
  assert.equal(guard.canApply(postMutationPollSeq), true, 'Poll posterior à mutação deve ser aceito');
  assert.equal(guard.commitIfLatest(postMutationPollSeq), true);

  // 6. QR context equality ignores capturedAt churn on window focus/pageshow
  console.log('6. Contexto de QR ignora alteração apenas de capturedAt no focus/visibilitychange...');
  assert.equal(
    hasSameQrContext(
      { qrToken: 'tok_abc', kioskId: 'k1', umbrellaNumber: 5, sourcePath: '/', sourceSearch: '?qr=tok_abc', capturedAt: 1000 },
      { qrToken: 'tok_abc', kioskId: 'k1', umbrellaNumber: 5, sourcePath: '/', sourceSearch: '?qr=tok_abc', capturedAt: 9999 }
    ),
    true
  );
  assert.equal(
    hasSameQrContext(
      { qrToken: 'tok_abc', kioskId: 'k1', umbrellaNumber: 5, capturedAt: 1000 },
      { qrToken: 'tok_xyz', kioskId: 'k1', umbrellaNumber: 5, capturedAt: 1000 }
    ),
    false
  );

  // 7. AppPraiaPayCliente keeps tab panel wrapper stable and never injects fake '4321' PIN
  console.log('7. Render do AppPraiaPayCliente usa painel de aba estável e não injeta PIN fictício 4321...');
  const clientHtmlNoPin = renderToStaticMarkup(
    React.createElement(AppPraiaPayCliente, {
      kiosk: createBaseKiosk({ orders: [] }),
      activeUmbrella: createBaseUmbrella({ securityCode: '' }),
      currentDeviceId: 'dev_cliente_1',
      externalActiveTab: 'menu',
      isRegistrationConfirmedByBackend: true,
      onUpdateUmbrella: () => {},
      onPlaceOrder: async () => true,
    })
  );
  assert.ok(clientHtmlNoPin.includes('data-testid="client-tab-panel-menu"'), 'Aba Cardápio deve renderizar dentro de painel estável');
  assert.equal(clientHtmlNoPin.includes('4321'), false, 'Não pode exibir PIN fictício 4321 quando securityCode está vazio');

  const clientHtmlWithPin = renderToStaticMarkup(
    React.createElement(AppPraiaPayCliente, {
      kiosk: createBaseKiosk(),
      activeUmbrella: createBaseUmbrella({ securityCode: '4821' }),
      currentDeviceId: 'dev_cliente_1',
      externalActiveTab: 'account',
      isRegistrationConfirmedByBackend: true,
      onUpdateUmbrella: () => {},
      onPlaceOrder: async () => true,
    })
  );
  assert.ok(clientHtmlWithPin.includes('data-testid="client-tab-panel-account"'), 'Aba Comanda deve renderizar dentro de painel estável');
  assert.ok(clientHtmlWithPin.includes('4821'), 'PIN real da comanda deve aparecer de forma estável');

  // 8. Architectural verification of fixes across source files
  console.log('8. Validando proteções estruturais em App.tsx, AppPraiaPayCliente.tsx e componentes...');
  const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf-8');
  assert.ok(appSrc.includes('comandaSyncGuardRef'), 'App.tsx deve usar guarda monotônica na sincronização da comanda');
  assert.ok(appSrc.includes('mergeKioskPublicMetadata'), 'App.tsx deve atualizar apenas metadados públicos no modo cliente');
  assert.ok(appSrc.includes('mergeClientUmbrellaAndOrdersIntoKiosk'), 'App.tsx deve aplicar comanda+pedidos atomicamente');
  assert.ok(appSrc.includes('hasSameQrContext'), 'App.tsx deve evitarchurn de pendingQrContext em eventos focus/pageshow');
  assert.ok(appSrc.includes("if (appMode !== 'cliente' && appMode !== 'split') return;"), 'syncMyActiveComanda deve rodar apenas em cliente/split');

  const clienteSrc = fs.readFileSync(path.resolve('src/apps/AppPraiaPayCliente.tsx'), 'utf-8');
  assert.ok(clienteSrc.includes('visitedTabs'), 'AppPraiaPayCliente deve manter abas visitadas montadas');
  assert.ok(!clienteSrc.includes("|| '4321'"), 'AppPraiaPayCliente não deve conter fallback hardcoded 4321');
  assert.ok(!/key=\{(?:Date\.now|Math\.random)/.test(clienteSrc), 'Sem key dinâmica aleatória em AppPraiaPayCliente');

  const checkInSrc = fs.readFileSync(path.resolve('src/components/MobileUmbrellaCheckIn.tsx'), 'utf-8');
  assert.ok(checkInSrc.includes('if (!kiosk?.id || isActiveComandaLocked) return;'), 'Polling de disponibilidade deve parar após comanda vinculada');
  assert.ok(checkInSrc.includes("document.visibilityState === 'hidden'"), 'Polling de disponibilidade deve pausar em aba oculta');

  const ordersSrc = fs.readFileSync(path.resolve('src/components/MobileClientOrdersTracker.tsx'), 'utf-8');
  const accountSrc = fs.readFileSync(path.resolve('src/components/MobileAccountSplitLimit.tsx'), 'utf-8');
  const menuSrc = fs.readFileSync(path.resolve('src/components/MobileDigitalMenuVoice.tsx'), 'utf-8');
  assert.ok(ordersSrc.includes('React.memo'), 'MobileClientOrdersTracker deve usar React.memo');
  assert.ok(accountSrc.includes('React.memo'), 'MobileAccountSplitLimit deve usar React.memo');
  assert.ok(menuSrc.includes('React.memo'), 'MobileDigitalMenuVoice deve usar React.memo');

  console.log('\n✅ Todos os testes de estabilidade e anti-piscada do App Cliente passaram!');
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes de estabilidade:', err);
  process.exit(1);
});
