/**
 * PRAIAPAY — ETAPA 2.3: TESTES ISOLADOS DE LEITURA DO QR CODE E ABERTURA DA COMANDA
 *
 * Cobre todos os cenários válidos e inválidos em banco SQLite temporário isolado:
 * 1. Leitura e extração do token assinado (?app=cliente&qr=... e /q/...) + validação no backend.
 * 2. Identificação automática do quiosque e do guarda-sol sem permitir edição manual.
 * 3. Bloqueio estrito no navegador comum (ClientPwaInstallGate) e liberação apenas no PWA instalado.
 * 4. Rejeição de quiosque inexistente/suspenso, guarda-sol não cadastrado, QR desativado, versão incompatível e token adulterado.
 * 5. Bloqueio contra criação automática de quiosques ou guarda-sóis no banco.
 * 6. Prevenção de abertura duplicada de comanda no mesmo guarda-sol (UI e HTTP 409 atômico).
 * 7. Check-in completo preservando nome, telefone e OTP + fluxo contínuo de pedidos e entrega com PIN (sem cadastro antecipado de cartão).
 */

import { isolatedTestDb } from './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const testSecret = crypto.randomBytes(32).toString('hex');
process.env.QR_TOKEN_SECRET = testSecret;
isolatedTestDb.createTempDbPath('qr_checkin_etapa23.sqlite');

function installBrowserGlobals(urlSuffix: string, ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1') {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() {
      return store.size;
    },
  };
  (globalThis as any).localStorage = mockStorage;
  (globalThis as any).sessionStorage = mockStorage;
  (globalThis as any).window = {
    location: {
      href: `https://praiapay.app/${urlSuffix.startsWith('?') || urlSuffix.startsWith('/') ? urlSuffix.replace(/^\//, '') : urlSuffix}`,
      search: urlSuffix.includes('?') ? `?${urlSuffix.split('?')[1]}` : '',
      pathname: urlSuffix.startsWith('/') && !urlSuffix.startsWith('/?') ? urlSuffix.split('?')[0] : '/',
    },
    navigator: { userAgent: ua, platform: 'iPhone', maxTouchPoints: 5 },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    localStorage: mockStorage,
    sessionStorage: mockStorage,
    history: { replaceState: () => {} },
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: (globalThis as any).window.navigator,
    configurable: true,
  });
}

async function runEtapa23Tests() {
  console.log('\n========================================================================');
  console.log('🧪 BATERIA DE TESTES — ETAPA 2.3 (QR CODE -> PWA -> CHECK-IN & COMANDA)');
  console.log('========================================================================\n');

  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { qrCodeSecurityService } = await import('../src/server/qrCodeSecurityService.js');
  const { OperationsApiClient } = await import('../src/services/operationsApiClient.js');
  const { extractQrEntryContextFromUrl } = await import('../src/utils/pwaEntryContext.js');
  const { AppPraiaPayCliente } = await import('../src/apps/AppPraiaPayCliente.js');
  const { MobileUmbrellaCheckIn } = await import('../src/components/MobileUmbrellaCheckIn.js');

  await sqliteOperationsStorage.assertSchemaReady();

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const apiBase = `http://127.0.0.1:${port}/api`;
  const clientApi = new OperationsApiClient(apiBase, 5000);

  const makePhoneProof = (umbrellaNumber: number, phone: string) => {
    const clean = phone.replace(/\D/g, '');
    const hash = crypto.createHash('sha256').update(clean).digest('hex');
    return serverVerificationService.generateServerToken(
      'cliente',
      String(umbrellaNumber),
      'phone',
      hash,
      '(48) 9****-0000',
      Date.now()
    );
  };

  try {
    const kioskId = `kiosk-qr23-${Date.now()}`;
    const suspendedKioskId = `kiosk-susp23-${Date.now()}`;

    await sqliteOperationsStorage.createKiosk({
      id: kioskId,
      code: 'PMO-23',
      name: 'Quiosque Praia Mole Oficial',
      beach: 'Praia Mole',
      city: 'Florianópolis',
      state: 'SC',
      region: 'Sul',
      phone: '(48) 99999-2323',
      managerName: 'Rafael Costa',
      managerPin: '4321',
      totalUmbrellas: 12,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 15,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      rating: 4.9,
      menu: [],
      orders: [],
      attendants: [],
      umbrellas: Array.from({ length: 12 }, (_, idx) => ({
        umbrellaNumber: idx + 1,
        qrCodeHash: `QR-${kioskId}-${idx + 1}`,
        status: 'Livre' as const,
        customerName: '',
        customerPhone: '',
        securityCode: '',
        locationEnabled: true,
        coordinates: '',
        peopleCount: 1,
        limitMode: 'total' as const,
        spendingLimit: 0,
        checkInTime: '',
      })),
    });

    await sqliteOperationsStorage.createKiosk({
      id: suspendedKioskId,
      code: 'SUSP-23',
      name: 'Quiosque Suspenso',
      beach: 'Barra da Lagoa',
      city: 'Florianópolis',
      state: 'SC',
      region: 'Sul',
      phone: '(48) 99999-9999',
      managerName: 'Marcos',
      managerPin: '9999',
      totalUmbrellas: 5,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 15,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      rating: 4.5,
      menu: [],
      orders: [],
      attendants: [],
      umbrellas: Array.from({ length: 5 }, (_, idx) => ({
        umbrellaNumber: idx + 1,
        qrCodeHash: `QR-${suspendedKioskId}-${idx + 1}`,
        status: 'Livre' as const,
        customerName: '',
        customerPhone: '',
        securityCode: '',
        locationEnabled: true,
        coordinates: '',
        peopleCount: 1,
        limitMode: 'total' as const,
        spendingLimit: 0,
        checkInTime: '',
      })),
    });

    const drinkItem = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Água de Coco Natural',
      category: 'Bebidas',
      price: 12.0,
      inStock: true,
      stockQuantity: 25,
      prepTimeMinutes: 3,
    });

    const opAccount = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: `op_qr23_${Date.now()}`,
      password: `Pass_${crypto.randomBytes(6).toString('hex')}!`,
      role: 'proprietario',
      name: 'Rafael Costa',
    });
    const { sessionService } = await import('../src/server/sessionService.js');
    const opToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: opAccount.id,
      role: 'proprietario',
    });
    clientApi.setOperatorToken(kioskId, opToken);

    const dbUmbrellas = await sqliteOperationsStorage.getUmbrellas(kioskId);
    const umb4 = dbUmbrellas.find((u) => u.umbrellaNumber === 4)!;
    const umb5 = dbUmbrellas.find((u) => u.umbrellaNumber === 5)!;
    assert.ok(umb4.umbrellaId && umb5.umbrellaId);

    const token4 = qrCodeSecurityService.signUmbrellaToken({
      kioskId,
      umbrellaId: umb4.umbrellaId!,
      umbrellaNumber: 4,
      qrVersion: umb4.qrVersion || 1,
    });
    const token5v1 = qrCodeSecurityService.signUmbrellaToken({
      kioskId,
      umbrellaId: umb5.umbrellaId!,
      umbrellaNumber: 5,
      qrVersion: umb5.qrVersion || 1,
    });

    // 1. Extração de URL (?app=cliente&qr= e /q/) + validação no backend
    console.log('1. Testando leitura do token na URL e validação automática no backend...');
    const ctxQuery = extractQrEntryContextFromUrl(`?app=cliente&qr=${encodeURIComponent(token4)}`, '/');
    const ctxPath = extractQrEntryContextFromUrl('', `/q/${encodeURIComponent(token4)}`);
    assert.equal(ctxQuery?.qrToken, token4);
    assert.equal(ctxPath?.qrToken, token4);

    const val4 = await clientApi.validateQrToken(token4);
    assert.equal(val4.success, true);
    assert.equal(val4.data?.kiosk.id, kioskId);
    assert.equal(val4.data?.kiosk.name, 'Quiosque Praia Mole Oficial');
    assert.equal(val4.data?.umbrella.umbrellaId, umb4.umbrellaId);
    assert.equal(val4.data?.umbrella.umbrellaNumber, 4);
    assert.equal(val4.data?.umbrella.status, 'Livre');
    console.log('✅ Token extraído e validado com identificação automática do quiosque/guarda-sol!\n');

    // 2. Exigência de PWA instalado: bloqueio total no navegador comum + feedback correto
    console.log('2. Testando bloqueio no navegador comum vs acesso no PWA instalado...');
    installBrowserGlobals(`?app=cliente&qr=${encodeURIComponent(token4)}`);
    const kioskProfile = (await clientApi.getKiosk(kioskId)).data!;
    const qrLock4 = {
      token: token4,
      kioskId,
      kioskName: val4.data!.kiosk.name,
      umbrellaId: val4.data!.umbrella.umbrellaId,
      umbrellaNumber: 4,
      qrVersion: val4.data!.umbrella.qrVersion,
      umbrellaStatus: val4.data!.umbrella.status,
    };

    const browserHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: kioskProfile,
        kiosks: [kioskProfile],
        activeUmbrella: umb4,
        currentDeviceId: 'dev_cliente_iphone',
        deviceMode: 'iphone',
        onUpdateUmbrella: () => {},
        onPlaceOrder: () => {},
        requireInstalledPwa: true,
        isStandalonePwa: false,
        pendingQrContext: ctxQuery,
        validatedQrLock: qrLock4,
      })
    );
    assert.ok(browserHtml.includes('client-pwa-install-gate'), 'Navegador comum deve exibir exclusivamente o gate de instalação PWA');
    assert.ok(browserHtml.includes('QR Code validado e salvo'), 'Gate deve exibir confirmação de QR validado antes da instalação');
    assert.ok(browserHtml.includes('Quiosque Praia Mole Oficial'), 'Gate deve mostrar nome do quiosque validado');
    assert.ok(browserHtml.includes('Guarda-Sol #4'), 'Gate deve mostrar número do guarda-sol validado');
    assert.equal(browserHtml.includes('Abrir Comanda no Guarda-Sol'), false, 'Navegador comum NÃO pode abrir formulário de check-in');
    assert.equal(browserHtml.includes('Água de Coco Natural'), false, 'Navegador comum NÃO pode liberar cardápio');

    const browserRejectedHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: null,
        kiosks: [],
        activeUmbrella: null,
        currentDeviceId: 'dev_cliente_iphone',
        deviceMode: 'iphone',
        onUpdateUmbrella: () => {},
        onPlaceOrder: () => {},
        requireInstalledPwa: true,
        isStandalonePwa: false,
        pendingQrContext: { qrToken: 'invalido', capturedAt: Date.now() },
        qrValidationError: 'QR Code adulterado ou assinatura criptográfica inválida.',
      })
    );
    assert.ok(browserRejectedHtml.includes('gate-qr-validation-error'), 'Gate no navegador deve exibir rejeição de QR inválido');
    assert.equal(browserRejectedHtml.includes('QR Code identificado e salvo'), false, 'QR rejeitado NÃO pode ser marcado como válido/salvo');

    const pwaHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: kioskProfile,
        kiosks: [kioskProfile],
        activeUmbrella: umb4,
        currentDeviceId: 'dev_cliente_iphone',
        deviceMode: 'iphone',
        onUpdateUmbrella: () => {},
        onPlaceOrder: () => {},
        requireInstalledPwa: true,
        isStandalonePwa: true,
        pendingQrContext: ctxQuery,
        validatedQrLock: qrLock4,
      })
    );
    assert.equal(pwaHtml.includes('client-pwa-install-gate'), false, 'PWA instalado deve liberar a interface do cliente');
    assert.ok(pwaHtml.includes('qr-locked-context-badge'), 'PWA instalado deve iniciar fluxo de check-in com selo de QR validado');
    assert.ok(pwaHtml.includes('Abrir Comanda · Guarda-Sol #4'));
    assert.equal(pwaHtml.includes('Simular leitura de QR Code'), false, 'Não permite simulação/seleção manual após validação');
    assert.equal(pwaHtml.includes('Trocar Guarda-Sol'), false, 'Não permite trocar guarda-sol após validação');
    assert.equal(pwaHtml.includes('Número do Cartão (Caução)'), false, 'Check-in não exibe mais cadastro antecipado de cartão');
    assert.equal(pwaHtml.includes('Cartão Vinculado'), false, 'Comanda ativa não exibe Cartão Vinculado');
    console.log('✅ Navegador comum bloqueado e PWA instalado liberado com trava de identificação!\n');

    // 3. Bloqueio no backend caso cliente tente adulterar kioskId/umbrellaNumber junto a um qrToken válido
    console.log('3. Testando bloqueio de edição manual na API de check-in...');
    const proof5 = makePhoneProof(5, '(48) 99123-4567');
    const mismatchCheckin = await clientApi.checkinComanda({
      kioskId,
      umbrellaNumber: 5, // Diverge do token4 (que é do #4)!
      qrToken: token4,
      customerName: 'Adulterador',
      customerPhone: '(48) 99123-4567',
      customerPhoneProof: proof5,
      registeredDeviceId: 'dev_cliente_1',
    });
    assert.equal(mismatchCheckin.success, false);
    assert.equal(mismatchCheckin.statusCode, 403);
    assert.equal(mismatchCheckin.reasonCode, 'QR_CONTEXT_MISMATCH');
    console.log('✅ Tentativa de alterar número do guarda-sol após leitura do QR rejeitada (HTTP 403)!\n');

    // 4. Check-in legítimo preservando nome, telefone e OTP + fluxo de pedidos e comanda (sem cartão antecipado)
    console.log('4. Testando abertura da comanda após QR + OTP (sem cartão antecipado) + pedidos...');
    const phone4 = '(48) 99123-4567';
    const proof4 = makePhoneProof(4, phone4);
    const validCheckin = await clientApi.checkinComanda({
      kioskId,
      umbrellaNumber: 4,
      qrToken: token4,
      customerName: 'Juliana Costa',
      customerPhone: phone4,
      securityCode: '4567',
      customerPhoneProof: proof4,
      registeredDeviceId: 'dev_cliente_iphone',
      registeredDeviceLabel: 'iPhone Juliana',
    });
    assert.equal(validCheckin.success, true);
    assert.equal(validCheckin.data?.umbrellaNumber, 4);
    assert.equal(validCheckin.data?.umbrellaId, umb4.umbrellaId);
    assert.equal(validCheckin.data?.customerName, 'Juliana Costa');
    assert.equal((validCheckin.data as any)?.cardBrand, undefined, 'cardBrand não é retornado no check-in');
    assert.equal((validCheckin.data as any)?.cardLast4, undefined, 'cardLast4 não é retornado no check-in');
    assert.equal((validCheckin.data as any)?.securityCode, undefined, 'PIN nunca vaza na resposta do check-in');
    assert.ok(clientApi.getComandaToken(kioskId, 4), 'Comanda token emitido e salvo para pedidos');

    const orderRes = await clientApi.placeOrder({
      kioskId,
      umbrellaNumber: 4,
      menuItemId: drinkItem.id,
      quantity: 2,
      orderedVia: 'Teclado',
      clientRequestId: `req_qr23_${Date.now()}`,
    });
    assert.equal(orderRes.success, true);
    const myOrdersRes = await clientApi.getOrders(kioskId, { umbrellaNumber: 4 });
    assert.equal(myOrdersRes.success, true);
    assert.equal(myOrdersRes.data?.orders.length, 1);

    const prepRes = await clientApi.updateOrderStatus({
      kioskId,
      orderId: orderRes.data!.order.id,
      newStatus: 'Aceite · Preparando',
    });
    assert.equal(prepRes.success, true, `Erro em updateOrderStatus: ${prepRes.errorMessage}`);
    const readyRes = await clientApi.markOrderReady({
      kioskId,
      orderId: orderRes.data!.order.id,
    });
    assert.equal(readyRes.success, true);
    const deliveryPin = orderRes.data!.order.deliveryPin || myOrdersRes.data?.orders[0]?.deliveryPin;
    assert.ok(deliveryPin && /^\d{4}$/.test(deliveryPin), 'PIN de entrega gerado pelo backend para o pedido');
    const deliverRes = await clientApi.confirmOrderReceipt({
      kioskId,
      orderId: orderRes.data!.order.id,
      pin: deliveryPin,
      umbrellaNumber: 4,
    });
    assert.equal(deliverRes.success, true, `Erro em confirmOrderReceipt: ${deliverRes.errorMessage}`);
    assert.equal(deliverRes.data?.status, 'Entregue no Guarda-Sol');
    console.log('✅ Check-in completo e fluxo de pedidos + entrega com PIN funcionando!\n');

    // 5. Prevenção de abertura duplicada no mesmo guarda-sol (UI e backend 409)
    console.log('5. Testando bloqueio de abertura duplicada no Guarda-Sol #4...');
    const val4Occupied = await clientApi.validateQrToken(token4);
    assert.equal(val4Occupied.success, true);
    assert.equal(val4Occupied.data?.umbrella.status, 'Ocupado');

    const occupiedUiHtml = renderToStaticMarkup(
      React.createElement(MobileUmbrellaCheckIn, {
        kiosk: kioskProfile,
        kiosks: [kioskProfile],
        activeUmbrella: { ...umb4, status: 'Livre' },
        validatedQrLock: {
          ...qrLock4,
          umbrellaStatus: val4Occupied.data!.umbrella.status,
        },
        currentDeviceId: 'dev_segundo_celular',
        onUpdateUmbrella: () => {},
        onConfirmByKiosk: () => {},
        onNavigateToMenu: () => {},
      })
    );
    assert.ok(occupiedUiHtml.includes('qr-occupied-block-banner'), 'UI deve bloquear imediatamente check-in em guarda-sol ocupado');
    assert.equal(occupiedUiHtml.includes('Abrir Comanda · Guarda-Sol #4'), false, 'Botão de abrir comanda não pode aparecer se guarda-sol está ocupado');

    const dupPhone = '(48) 98888-7777';
    const dupProof = makePhoneProof(4, dupPhone);
    const dupRes = await clientApi.checkinComanda({
      kioskId,
      umbrellaNumber: 4,
      qrToken: token4,
      customerName: 'Segundo Cliente',
      customerPhone: dupPhone,
      customerPhoneProof: dupProof,
      registeredDeviceId: 'dev_segundo_celular',
    });
    assert.equal(dupRes.success, false);
    assert.equal(dupRes.statusCode, 409);
    console.log('✅ Abertura duplicada impedida na interface e no backend (HTTP 409 Conflict)!\n');

    // 6. Cenários inválidos no check-in + zero criação automática de quiosques/guarda-sóis
    console.log('6. Testando rejeição de tokens inválidos, desativados, rotacionados, suspensos e sem criação automática...');
    const tamperedToken = `${token5v1.slice(0, -1)}${token5v1.endsWith('a') ? 'b' : 'a'}`;
    const tamperedCheckin = await clientApi.checkinComanda({
      kioskId,
      umbrellaNumber: 5,
      qrToken: tamperedToken,
      customerName: 'Teste',
      customerPhone: '(48) 99123-4567',
      customerPhoneProof: makePhoneProof(5, '(48) 99123-4567'),
    });
    assert.equal(tamperedCheckin.success, false);
    assert.equal(tamperedCheckin.statusCode, 403);
    assert.equal(tamperedCheckin.reasonCode, 'INVALID_SIGNATURE');

    // Desativa QR do Guarda-Sol #5
    await sqliteOperationsStorage.updateUmbrellaQrSecurity({
      kioskId,
      umbrellaNumber: 5,
      qrActive: false,
    });
    const deactivatedCheckin = await clientApi.checkinComanda({
      kioskId,
      umbrellaNumber: 5,
      qrToken: token5v1,
      customerName: 'Teste',
      customerPhone: '(48) 99123-4567',
      customerPhoneProof: makePhoneProof(5, '(48) 99123-4567'),
    });
    assert.equal(deactivatedCheckin.success, false);
    assert.equal(deactivatedCheckin.statusCode, 403);
    assert.equal(deactivatedCheckin.reasonCode, 'QR_DEACTIVATED');

    // Reativa e rotaciona para v2 -> v1 rejeitado e v2 aceito
    const rotated5 = await sqliteOperationsStorage.updateUmbrellaQrSecurity({
      kioskId,
      umbrellaNumber: 5,
      qrActive: true,
      rotateVersion: true,
    });
    assert.equal(rotated5?.qrVersion, 2);
    const staleCheckin = await clientApi.checkinComanda({
      kioskId,
      umbrellaNumber: 5,
      qrToken: token5v1,
      customerName: 'Teste',
      customerPhone: '(48) 99123-4567',
      customerPhoneProof: makePhoneProof(5, '(48) 99123-4567'),
    });
    assert.equal(staleCheckin.success, false);
    assert.equal(staleCheckin.statusCode, 403);
    assert.equal(staleCheckin.reasonCode, 'INCOMPATIBLE_VERSION');

    // Guarda-sol inexistente (#99) sem criação automática
    const nonexistentUmbRes = await clientApi.checkinComanda({
      kioskId,
      umbrellaNumber: 99,
      customerName: 'Teste',
      customerPhone: '(48) 99123-4567',
      customerPhoneProof: makePhoneProof(99, '(48) 99123-4567'),
    });
    assert.equal(nonexistentUmbRes.success, false);
    assert.equal(nonexistentUmbRes.statusCode, 404);
    assert.equal(nonexistentUmbRes.reasonCode, 'UMBRELLA_NOT_FOUND');

    // Quiosque suspenso
    (sqliteOperationsStorage as any).db
      .prepare("UPDATE kiosks SET status = 'suspenso' WHERE id = ?")
      .run(suspendedKioskId);
    const suspUmbs = await sqliteOperationsStorage.getUmbrellas(suspendedKioskId);
    const suspToken = qrCodeSecurityService.signUmbrellaToken({
      kioskId: suspendedKioskId,
      umbrellaId: suspUmbs[0].umbrellaId!,
      umbrellaNumber: 1,
      qrVersion: 1,
    });
    const suspCheckin = await clientApi.checkinComanda({
      kioskId: suspendedKioskId,
      umbrellaNumber: 1,
      qrToken: suspToken,
      customerName: 'Teste',
      customerPhone: '(48) 99123-4567',
      customerPhoneProof: makePhoneProof(1, '(48) 99123-4567'),
    });
    assert.equal(suspCheckin.success, false);
    assert.equal(suspCheckin.statusCode, 403);
    assert.equal(suspCheckin.reasonCode, 'KIOSK_INACTIVE');

    // Quiosque inexistente
    const ghostRes = await clientApi.checkinComanda({
      kioskId: 'kiosk-fantasma-inexistente',
      umbrellaNumber: 1,
      customerName: 'Teste',
      customerPhone: '(48) 99123-4567',
      customerPhoneProof: makePhoneProof(1, '(48) 99123-4567'),
    });
    assert.equal(ghostRes.success, false);
    assert.equal(ghostRes.statusCode, 404);
    assert.equal(ghostRes.reasonCode, 'KIOSK_NOT_FOUND');

    // Sem OTP válido mesmo com QR v2 válido
    const token5v2 = qrCodeSecurityService.signUmbrellaToken({
      kioskId,
      umbrellaId: umb5.umbrellaId!,
      umbrellaNumber: 5,
      qrVersion: 2,
    });
    const noOtpRes = await fetch(`${apiBase}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 5,
        qrToken: token5v2,
        customerName: 'Sem OTP',
        customerPhone: '(48) 99123-4567',
      }),
    });
    assert.equal(noOtpRes.status, 401);

    // Check-in com QR v2 novo + OTP válido funciona
    const v2Checkin = await clientApi.checkinComanda({
      kioskId,
      umbrellaNumber: 5,
      qrToken: token5v2,
      customerName: 'Lucas Mendes',
      customerPhone: '(48) 99222-3333',
      securityCode: '3333',
      customerPhoneProof: makePhoneProof(5, '(48) 99222-3333'),
      registeredDeviceId: 'dev_lucas',
    });
    assert.equal(v2Checkin.success, true);
    assert.equal(v2Checkin.data?.umbrellaNumber, 5);
    assert.equal(v2Checkin.data?.qrVersion, 2);

    // Confirma que nenhum quiosque ou guarda-sol extra foi criado automaticamente
    const finalKiosksCount = ((sqliteOperationsStorage as any).db.prepare('SELECT COUNT(*) as c FROM kiosks').get() as any).c;
    const finalUmbsCount = ((sqliteOperationsStorage as any).db.prepare('SELECT COUNT(*) as c FROM umbrellas WHERE kiosk_id = ?').get(kioskId) as any).c;
    assert.equal(finalKiosksCount, 2, 'Nenhum quiosque deve ser criado automaticamente');
    assert.equal(finalUmbsCount, 12, 'Nenhum guarda-sol deve ser criado automaticamente');

    // 7. Remoção do cadastro antecipado de cartão + preservação do pagamento no fechamento (Maquininha)
    console.log('7. Verificando remoção do cartão antecipado em UI/Termos e preservação do pagamento com cartão no fechamento...');
    const checkinSrc = fs.readFileSync(path.resolve('src/components/MobileUmbrellaCheckIn.tsx'), 'utf-8');
    const splitSrc = fs.readFileSync(path.resolve('src/components/MobileAccountSplitLimit.tsx'), 'utf-8');
    const detailsSrc = fs.readFileSync(path.resolve('src/components/kiosk/KioskComandaDetailsScreen.tsx'), 'utf-8');
    const wizardSrc = fs.readFileSync(path.resolve('src/components/kiosk/KioskConferenciaWizard.tsx'), 'utf-8');
    const adapterSrc = fs.readFileSync(path.resolve('src/services/financialAdapter.ts'), 'utf-8');

    assert.equal(checkinSrc.includes('Número do Cartão (Caução)'), false);
    assert.equal(checkinSrc.includes('tokenizeCard'), false);
    assert.equal(checkinSrc.includes('4. Caução de Segurança'), false);
    assert.ok(checkinSrc.includes('4. Pagamento na Maquininha do Quiosque'), 'Termos de Uso atualizados sem cadastro antecipado de cartão');
    assert.equal(splitSrc.includes('O cartão do cadastro inicial serviu apenas como caução'), false);
    assert.ok(splitSrc.includes('Maquininha do Quiosque'), 'Meio de pagamento no fechamento preservado');
    assert.equal(detailsSrc.includes('DADOS DO CARTÃO CAUÇÃO REGISTRADO'), false);
    assert.equal(wizardSrc.includes('Acionar Cobrança da Diferença no Cartão Caução'), false);
    assert.equal(adapterSrc.includes('tokenizeCard'), false);
    assert.ok(adapterSrc.includes('processPayment'), 'Processamento de pagamento no fechamento preservado');

    // Fecha a comanda #4 (aberta sem cartão antecipado) usando cartão na maquininha (card_100)
    const reqClosingRes = await clientApi.requestBillClosing({
      kioskId,
      umbrellaNumber: 4,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    assert.equal(reqClosingRes.success, true, `requestBillClosing falhou: ${reqClosingRes.errorMessage}`);
    const acceptClosingRes = await clientApi.acceptBillClosing({
      kioskId,
      umbrellaNumber: 4,
      attendantId: opAccount.id,
      attendantName: opAccount.name,
    });
    assert.equal(acceptClosingRes.success, true, `acceptBillClosing falhou: ${acceptClosingRes.errorMessage}`);
    const finalizeRes = await clientApi.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 4,
      paymentEntries: [{ modality: 'credito', amount: 26.4 }],
      posAmountReceived: 26.4,
      posDifference: 0,
    });
    assert.equal(finalizeRes.success, true, `finalizeBillClosing falhou: ${finalizeRes.errorMessage}`);
    assert.equal(finalizeRes.data?.umbrella?.status, 'Livre', 'Guarda-sol liberado após pagamento na maquininha');

    console.log('✅ TODOS OS CENÁRIOS VÁLIDOS E INVÁLIDOS DA ETAPA 2.3 PASSARAM COM SUCESSO!\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sqliteOperationsStorage.close();
  }
}

runEtapa23Tests().catch((err) => {
  console.error('\n❌ FALHA NOS TESTES DA ETAPA 2.3:', err);
  process.exit(1);
});
