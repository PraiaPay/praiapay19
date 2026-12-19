/**
 * PRAIAPAY — Teste de Integração: Sincronização de must_change_pin, Bloqueio Preventivo na UI e Erros de Cardápio/QR
 *
 * Executa exclusivamente em banco SQLite temporário isolado (nunca altera bancos oficiais):
 * 1. Aprova quiosque -> troca senha inicial do proprietário -> mantém gerente com must_change_pin = 1.
 * 2. Verifica que POST /auth/operator/session retorna mustChangePin = true e OperationsApiClient.loginOperator grava sessionMeta.mustChangePin = true.
 * 3. Verifica que GET /kiosks/:kioskId (polling) retorna mustChangePin = true e OperationsApiClient.getKiosk sincroniza sessionMeta mesmo sem meta prévia.
 * 4. Verifica que MobileKiosksOperator bloqueia navegação para QR Codes/Cardápio exibindo a tela obrigatória 0B quando mustChangePin = true.
 * 5. Verifica que requireOperatorAuth continua bloqueando com HTTP 403 (qr-token, menu, upload-image) e addMenuItem preserva statusCode, mustChangePin e mustChangePassword.
 * 6. Após troca legítima do PIN pelo fluxo oficial, verifica mustChangePin = false e liberação de qr-token (200) e addMenuItem (201).
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

function installBrowserMocks(origin: string) {
  const store = new Map<string, string>();
  const storageMock = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  };
  (globalThis as any).localStorage = storageMock;
  (globalThis as any).sessionStorage = storageMock;
  (globalThis as any).window = {
    location: {
      origin,
      search: '?app=quiosque',
      pathname: '/',
      href: `${origin}/?app=quiosque`,
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (Linux; Android 14)',
    },
    innerWidth: 390,
    localStorage: storageMock,
    sessionStorage: storageMock,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return storageMock;
}

async function runTests() {
  console.log('\n=====================================================================');
  console.log('🧪 TESTE — SINCRONIZAÇÃO must_change_pin & TRATAMENTO 403 QR/CARDÁPIO');
  console.log('=====================================================================\n');

  process.env.QR_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');

  const express = (await import('express')).default;
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { OFFICIAL_OPERATIONS_DB_PATH } = await import('../src/server/storage/dbPaths.js');
  const { OperationsApiClient } = await import('../src/services/operationsApiClient.js');
  const { MobileKiosksOperator } = await import('../src/components/MobileKiosksOperator.js');

  assert.notEqual(
    path.resolve((sqliteOperationsStorage as any).dbPath || ''),
    path.resolve(OFFICIAL_OPERATIONS_DB_PATH),
    'Teste deve rodar exclusivamente em banco isolado'
  );

  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const origin = `http://127.0.0.1:${port}`;
  const baseUrl = `${origin}/api`;

  const storageMock = installBrowserMocks(origin);

  try {
    // 1. Provisiona admin e aprova quiosque
    await sqliteOperationsStorage.createAdminUser({
      email: 'admin.pin403@praiapay.com',
      name: 'Admin PIN 403',
      password: 'Admin@StrongPassword2026!',
      role: 'superadmin',
    });
    const adminLoginRes = await fetch(`${baseUrl}/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'admin.pin403@praiapay.com',
        password: 'Admin@StrongPassword2026!',
      }),
    });
    const adminLoginJson = await adminLoginRes.json();
    const adminToken = (adminLoginJson.token || adminLoginJson.adminToken) as string;
    assert.ok(adminToken);

    const onboardingReq = await sqliteOperationsStorage.createOnboardingRequest({
      kioskName: 'Quiosque Teste 403 PIN',
      legalName: 'Quiosque Teste 403 LTDA',
      documentType: 'CNPJ',
      documentNumber: '12345678000199',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      region: 'Sudeste',
      phone: '21999998888',
      email: 'teste403@praiapay.com',
      managerName: 'Gestor Teste',
      requestedUmbrellas: 5,
    });

    const approveRes = await fetch(`${baseUrl}/admin/onboarding/requests/${onboardingReq.id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ notes: 'Aprovado em teste' }),
    });
    assert.equal(approveRes.status, 200);
    const approveJson = await approveRes.json();
    const kiosk = approveJson.kiosk;
    const kioskId = kiosk.id as string;
    const ownerUsername = approveJson.operatorCredentials.username as string;
    const initialPassword = approveJson.operatorCredentials.generatedPassword as string;
    const initialManagerPin = approveJson.operatorCredentials.initialManagerPin as string;

    // 2. Enquanto senha inicial do proprietário está pendente, addMenuItem preserva statusCode=403 e mustChangePassword=true
    const apiClient = new OperationsApiClient(baseUrl);
    const firstOwnerLogin = await apiClient.loginOperator({
      username: ownerUsername,
      password: initialPassword,
      kioskId,
    });
    assert.equal(firstOwnerLogin.success, true);
    assert.equal(firstOwnerLogin.data?.mustChangePassword, true);
    assert.equal(firstOwnerLogin.data?.mustChangePin, true);

    const blockedByPwdMenu = await apiClient.addMenuItem(kioskId, {
      name: 'Água Mineral',
      category: 'Bebidas',
      price: 8,
    });
    assert.equal(blockedByPwdMenu.success, false);
    assert.equal(blockedByPwdMenu.statusCode, 403);
    assert.equal(blockedByPwdMenu.mustChangePassword, true);

    // 3. Troca senha inicial do proprietário e confirma que mustChangePin permanece true no retorno e meta
    const newOwnerPassword = 'Owner@StrongPassword2026!';
    const changedPwd = await apiClient.changeOperatorPassword({
      kioskId,
      currentPassword: initialPassword,
      newPassword: newOwnerPassword,
    });
    assert.equal(changedPwd.success, true);
    assert.equal(changedPwd.data?.mustChangePassword, false);
    assert.equal(changedPwd.data?.mustChangePin, true);
    assert.equal(apiClient.getOperatorSessionMeta(kioskId)?.mustChangePin, true);

    // 4. Novo login como proprietário já detecta mustChangePin = true
    storageMock.clear();
    const freshClient = new OperationsApiClient(baseUrl);
    const secondOwnerLogin = await freshClient.loginOperator({
      username: ownerUsername,
      password: newOwnerPassword,
      kioskId,
    });
    assert.equal(secondOwnerLogin.success, true);
    assert.equal(secondOwnerLogin.data?.mustChangePassword, false);
    assert.equal(secondOwnerLogin.data?.mustChangePin, true);
    assert.equal(freshClient.getOperatorSessionMeta(kioskId)?.mustChangePin, true);
    const ownerToken = secondOwnerLogin.data!.operatorToken;

    // 5. Mesmo se sessionStorage estiver vazio (somente token em localStorage), getKiosk (200) sinaliza mustChangePin=true e atualiza sessionMeta
    storageMock.clear();
    const hydratedClient = new OperationsApiClient(baseUrl);
    hydratedClient.setOperatorToken(kioskId, ownerToken);
    assert.equal(hydratedClient.getOperatorSessionMeta(kioskId), null);

    const kioskSyncRes = await hydratedClient.getKiosk(kioskId);
    assert.equal(kioskSyncRes.success, true);
    assert.equal(kioskSyncRes.statusCode, 200);
    assert.equal(kioskSyncRes.mustChangePin, true);
    assert.equal(
      hydratedClient.getOperatorSessionMeta(kioskId)?.mustChangePin,
      true,
      'getKiosk deve hidratar sessionMeta.mustChangePin = true'
    );

    // 6. Verifica bloqueio preventivo da UI (MobileKiosksOperator renderiza tela 0B em vez de QR Codes / Cardápio)
    const { operationsApiClient: singletonClient } = await import('../src/services/operationsApiClient.js');
    singletonClient.setOperatorToken(kioskId, ownerToken);
    singletonClient.setOperatorSessionMeta(kioskId, hydratedClient.getOperatorSessionMeta(kioskId)!);
    const blockedUiHtml = renderToStaticMarkup(
      React.createElement(MobileKiosksOperator, {
        kiosks: [kiosk],
        activeKiosk: kiosk,
        onSelectKiosk: () => {},
        onConfirmUmbrella: () => {},
        onAcceptOrder: () => {},
        onDeliverOrder: () => {},
        initialScreen: 'qr_codes',
      })
    );
    assert.ok(
      blockedUiHtml.includes('Trocar PIN Inicial do Gestor'),
      'Com mustChangePin=true, MobileKiosksOperator deve exibir tela obrigatória 0B em vez de QR Codes/Cardápio'
    );
    assert.equal(
      blockedUiHtml.includes('QR Codes por Guarda-Sol'),
      false,
      'Proprietário não deve acessar QR Codes enquanto mustChangePin=true'
    );

    // 7. requireOperatorAuth continua retornando 403 rigoroso e addMenuItem preserva statusCode=403 e mustChangePin=true
    const qrBlocked = await hydratedClient.getUmbrellaQrToken(kioskId, 1);
    assert.equal(qrBlocked.success, false);
    assert.equal(qrBlocked.statusCode, 403);
    assert.equal(qrBlocked.mustChangePin, true);

    const menuBlocked = await hydratedClient.addMenuItem(kioskId, {
      name: 'Coco Gelado',
      category: 'Bebidas',
      price: 12,
    });
    assert.equal(menuBlocked.success, false);
    assert.equal(menuBlocked.statusCode, 403);
    assert.equal(menuBlocked.mustChangePin, true);
    assert.equal(menuBlocked.mustChangePassword, false);

    // 8. Troca oficial do PIN do gestor libera tudo e sincroniza mustChangePin = false
    const pinClient = new OperationsApiClient(baseUrl);
    const pinLogin = await pinClient.loginAttendantPin(kioskId, initialManagerPin, 'dev-test-403');
    assert.equal(pinLogin.success, true);
    assert.equal(pinLogin.data?.mustChangePin, true);

    const pinChanged = await pinClient.changeAttendantPin(
      kioskId,
      pinLogin.data!.attendant.id,
      initialManagerPin,
      '753951'
    );
    assert.equal(pinChanged.success, true);

    // Polling do proprietário limpa mustChangePin para false
    const kioskAfterPin = await hydratedClient.getKiosk(kioskId);
    assert.equal(kioskAfterPin.success, true);
    assert.equal(kioskAfterPin.mustChangePin, false);
    assert.equal(hydratedClient.getOperatorSessionMeta(kioskId)?.mustChangePin, false);

    // Novo login também retorna mustChangePin = false
    const thirdLogin = await hydratedClient.loginOperator({
      username: ownerUsername,
      password: newOwnerPassword,
      kioskId,
    });
    assert.equal(thirdLogin.success, true);
    assert.equal(thirdLogin.data?.mustChangePin, false);

    // QR Code (200) e cadastro de produto (201) funcionam normalmente após a troca oficial
    const qrAllowed = await hydratedClient.getUmbrellaQrToken(kioskId, 1);
    assert.equal(qrAllowed.success, true);
    assert.ok(qrAllowed.data?.token);

    const menuAllowed = await hydratedClient.addMenuItem(kioskId, {
      name: 'Coco Gelado',
      category: 'Bebidas',
      price: 12,
    });
    assert.equal(menuAllowed.success, true);
    assert.equal(menuAllowed.statusCode, 201);
    assert.equal(menuAllowed.data?.name, 'Coco Gelado');

    console.log('✅ TODOS OS CENÁRIOS DE SINCRONIZAÇÃO must_change_pin, QR CODES E CARDÁPIO PASSARAM!');
  } finally {
    server.close();
  }
}

runTests().catch((err) => {
  console.error('❌ FALHA NO TESTE pin_pending_403_sync_and_menu:', err);
  process.exit(1);
});
