/**
 * PRAIAPAY — Teste Automatizado de Autenticação, Sessão Expirada e Recarga do AppQuiosque
 *
 * Executa exclusivamente em banco SQLite temporário isolado (nunca altera Preview PG nem banco oficial):
 * 1. Token ausente: GET /api/kiosks e GET /api/kiosks/:kioskId preservam acesso público (HTTP 200 sanitizado, sem umbrellas/orders/PII).
 * 2. Token de cliente (comandaToken) válido em GET /api/kiosks/:kioskId: retorna HTTP 200 público sanitizado.
 * 3. Token de operador válido (proprietário e PIN): retorna HTTP 200 completo com guarda-sóis ocupados, comandas e pedidos.
 * 4. Token de operador expirado: retorna HTTP 401 (OPERATOR_SESSION_EXPIRED), sem cair no fallback público 200.
 * 5. Token de operador inválido/adulterado/revogado/Bearer vazio: retorna HTTP 401, sem cair no fallback público 200.
 * 6. OperationsApiClient + AppQuiosque (MobileKiosksOperator):
 *    - Detecta 401, limpa token obsoleto e marca sessão expirada.
 *    - Exibe tela de sessão expirada / login obrigatório em vez de exibir "0 / N" como se todos os guarda-sóis estivessem livres.
 *    - Após novo login bem-sucedido, recarrega imediatamente todos os guarda-sóis ocupados, comandas e pedidos.
 */

import { isolatedTestDb } from './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

function installBrowserMocks(origin: string) {
  const localMap = new Map<string, string>();
  const sessionMap = new Map<string, string>();

  const makeStorage = (map: Map<string, string>) => ({
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => {
      map.clear();
    },
    key: (idx: number) => Array.from(map.keys())[idx] ?? null,
    get length() {
      return map.size;
    },
  });

  const localStorageMock = makeStorage(localMap);
  const sessionStorageMock = makeStorage(sessionMap);

  (globalThis as any).localStorage = localStorageMock;
  (globalThis as any).sessionStorage = sessionStorageMock;
  (globalThis as any).window = {
    location: {
      origin,
      search: '?app=quiosque',
      pathname: '/',
      href: `${origin}/?app=quiosque`,
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
    },
    innerWidth: 390,
    localStorage: localStorageMock,
    sessionStorage: sessionStorageMock,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  return { localStorageMock, sessionStorageMock };
}

async function runTests() {
  console.log('\n=========================================================================');
  console.log('🧪 TESTE — AUTENTICAÇÃO, SESSÃO EXPIRADA (401) E RECARGA NO APPQUIOSQUE');
  console.log('=========================================================================\n');

  process.env.QR_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');

  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { sessionService, SessionService } = await import('../src/server/sessionService.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { OperationsApiClient, operationsApiClient } = await import('../src/services/operationsApiClient.js');
  const { MobileKiosksOperator } = await import('../src/components/MobileKiosksOperator.js');
  const { AppPraiaPayQuiosque } = await import('../src/apps/AppPraiaPayQuiosque.js');

  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const origin = `http://127.0.0.1:${port}`;
  const baseUrl = `${origin}/api`;

  const { localStorageMock, sessionStorageMock } = installBrowserMocks(origin);

  try {
    // Provisiona admin, aprova quiosque com 10 guarda-sóis e ativa credenciais
    await sqliteOperationsStorage.createAdminUser({
      email: 'admin.auth401@praiapay.com',
      name: 'Admin Auth 401',
      password: 'Admin@StrongPassword2026!',
      role: 'superadmin',
    });

    const adminLoginRes = await fetch(`${baseUrl}/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'admin.auth401@praiapay.com',
        password: 'Admin@StrongPassword2026!',
      }),
    });
    const adminLoginJson = await adminLoginRes.json();
    const adminToken = (adminLoginJson.token || adminLoginJson.adminToken) as string;
    assert.ok(adminToken);

    const reqOnb = await sqliteOperationsStorage.createOnboardingRequest({
      kioskName: 'Quiosque Teste 26/11 Isolado',
      legalName: 'Quiosque Teste Isolado LTDA',
      documentType: 'CNPJ',
      documentNumber: '12345678000195',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      region: 'Sudeste',
      phone: '21999990001',
      email: 'teste401@praiapay.com',
      managerName: 'Responsável Teste',
      requestedUmbrellas: 10,
    });

    const approveRes = await fetch(`${baseUrl}/admin/onboarding/requests/${reqOnb.id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ notes: 'Aprovado para teste de sessão' }),
    });
    assert.equal(approveRes.status, 200);
    const approveJson = await approveRes.json();
    const kioskId = approveJson.kiosk.id as string;
    const ownerUsername = approveJson.operatorCredentials.username as string;
    const initialPassword = approveJson.operatorCredentials.generatedPassword as string;
    const initialPin = approveJson.operatorCredentials.initialManagerPin as string;

    // Troca senha inicial e PIN inicial para liberar operações do quiosque
    const setupClient = new OperationsApiClient(baseUrl);
    const firstLogin = await setupClient.loginOperator({
      username: ownerUsername,
      password: initialPassword,
      kioskId,
    });
    assert.equal(firstLogin.success, true);

    const finalPassword = 'Owner@ValidPassword2026!';
    const pwdChange = await setupClient.changeOperatorPassword({
      kioskId,
      currentPassword: initialPassword,
      newPassword: finalPassword,
    });
    assert.equal(pwdChange.success, true);

    const mgrPinLogin = await setupClient.loginAttendantPin(kioskId, initialPin, 'dev_test_auth401');
    assert.equal(mgrPinLogin.success, true);
    const finalPin = '948271';
    const pinChange = await setupClient.changeAttendantPin(
      kioskId,
      mgrPinLogin.data!.attendant.id,
      initialPin,
      finalPin
    );
    assert.equal(pinChange.success, true);

    // Faz login definitivo do proprietário e cadastra item de cardápio + ocupa 2 guarda-sóis (#1 e #2) com pedido
    const validOwnerLogin = await setupClient.loginOperator({
      username: ownerUsername,
      password: finalPassword,
      kioskId,
    });
    assert.equal(validOwnerLogin.success, true);
    const validOwnerToken = validOwnerLogin.data!.operatorToken;

    const menuAddRes = await setupClient.addMenuItem(kioskId, {
      name: 'Água de Coco',
      category: 'Bebidas',
      price: 15,
    });
    assert.equal(menuAddRes.success, true);
    const menuItemId = menuAddRes.data!.id;

    // Ocupa Guarda-Sol #1 e #2 via check-in oficial
    const phoneHash1 = crypto.createHash('sha256').update('21988881111').digest('hex');
    const proofPhone1 = serverVerificationService.generateServerToken(
      'cliente',
      '1',
      'phone',
      phoneHash1,
      '(21) 9****-1111',
      Date.now()
    );
    const open1Res = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Ana Cliente',
        customerPhone: '21988881111',
        customerPhoneProof: proofPhone1,
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 200,
        registeredDeviceId: 'dev_cli_1',
      }),
    });
    assert.equal(open1Res.status, 200);
    const open1Json = await open1Res.json();
    const clientToken1 = open1Json.comandaToken as string;
    assert.ok(clientToken1);

    const phoneHash2 = crypto.createHash('sha256').update('21988882222').digest('hex');
    const proofPhone2 = serverVerificationService.generateServerToken(
      'cliente',
      '2',
      'phone',
      phoneHash2,
      '(21) 9****-2222',
      Date.now()
    );
    const open2Res = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        customerName: 'Bruno Cliente',
        customerPhone: '21988882222',
        customerPhoneProof: proofPhone2,
        peopleCount: 3,
        limitMode: 'total',
        spendingLimit: 300,
        registeredDeviceId: 'dev_cli_2',
      }),
    });
    assert.equal(open2Res.status, 200);

    // Envia 1 pedido no Guarda-Sol #1
    const orderRes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken1}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        menuItemId,
        quantity: 2,
        orderedVia: 'App',
      }),
    });
    assert.equal(orderRes.status, 201);

    // =========================================================================
    // CENÁRIO 1: TOKEN AUSENTE -> ACESSO PÚBLICO LEGÍTIMO PRESERVADO (HTTP 200)
    // =========================================================================
    console.log('1. Testando token ausente em GET /api/kiosks e GET /api/kiosks/:kioskId...');
    const publicListRes = await fetch(`${baseUrl}/kiosks`);
    assert.equal(publicListRes.status, 200);
    const publicListJson = await publicListRes.json();
    const publicSummary = publicListJson.kiosks.find((k: any) => k.id === kioskId);
    assert.ok(publicSummary);
    assert.equal(publicSummary.occupiedUmbrellas, 2);
    assert.equal(publicSummary.umbrellas, undefined);
    assert.equal(publicSummary.orders, undefined);

    const publicSingleRes = await fetch(`${baseUrl}/kiosks/${kioskId}`);
    assert.equal(publicSingleRes.status, 200, 'GET /api/kiosks/:kioskId sem token deve retornar HTTP 200 público');
    const publicSingleJson = await publicSingleRes.json();
    assert.equal(publicSingleJson.kiosk.occupiedUmbrellas, 2);
    assert.equal(publicSingleJson.kiosk.umbrellas, undefined, 'DTO público nunca expõe array umbrellas');
    assert.equal(publicSingleJson.kiosk.orders, undefined, 'DTO público nunca expõe pedidos');
    assert.equal(publicSingleJson.kiosk.managerPin, undefined, 'DTO público nunca expõe managerPin');

    // Token válido de cliente (comandaToken) também mantém DTO público sanitizado (HTTP 200)
    const clientTokenKioskRes = await fetch(`${baseUrl}/kiosks/${kioskId}`, {
      headers: { Authorization: `Bearer ${clientToken1}` },
    });
    assert.equal(clientTokenKioskRes.status, 200);
    const clientTokenKioskJson = await clientTokenKioskRes.json();
    assert.equal(clientTokenKioskJson.kiosk.umbrellas, undefined);
    assert.equal(clientTokenKioskJson.kiosk.orders, undefined);
    console.log('   ✅ Token ausente e comandaToken mantêm acesso público sanitizado (HTTP 200).\n');

    // =========================================================================
    // CENÁRIO 2: TOKEN DE OPERADOR VÁLIDO -> RETORNO COMPLETO (HTTP 200)
    // =========================================================================
    console.log('2. Testando token de operador válido (Authorization Bearer e x-operator-token)...');
    const validBearerRes = await fetch(`${baseUrl}/kiosks/${kioskId}`, {
      headers: { Authorization: `Bearer ${validOwnerToken}` },
    });
    assert.equal(validBearerRes.status, 200);
    const validBearerJson = await validBearerRes.json();
    assert.equal(Array.isArray(validBearerJson.kiosk.umbrellas), true);
    assert.equal(validBearerJson.kiosk.umbrellas.length, 10);
    const occupiedFromServer = validBearerJson.kiosk.umbrellas.filter((u: any) => u.status !== 'Livre');
    assert.equal(occupiedFromServer.length, 2, 'Deve retornar exatamente os 2 guarda-sóis ocupados');
    assert.equal(validBearerJson.kiosk.orders.length, 1, 'Deve retornar o pedido vinculado');

    const validHeaderRes = await fetch(`${baseUrl}/kiosks/${kioskId}`, {
      headers: { 'x-operator-token': validOwnerToken },
    });
    assert.equal(validHeaderRes.status, 200);
    const validHeaderJson = await validHeaderRes.json();
    assert.equal(validHeaderJson.kiosk.umbrellas.length, 10);
    console.log('   ✅ Token de operador válido retorna dados completos (guarda-sóis, comandas e pedidos).\n');

    // =========================================================================
    // CENÁRIO 3: TOKEN DE OPERADOR EXPIRADO -> HTTP 401 (SEM FALLBACK PÚBLICO)
    // =========================================================================
    console.log('3. Testando token de operador expirado...');
    const decodedValid = sessionService.verifyOperatorToken(validOwnerToken).payload!;
    const expiredOperatorToken = sessionService.createOperatorToken({
      kioskId: decodedValid.kioskId,
      operatorId: decodedValid.operatorId,
      name: decodedValid.name,
      role: decodedValid.role,
      tokenVersion: decodedValid.tokenVersion,
      ttlHours: -1, // expirado há 1 hora
    });

    const expiredBearerRes = await fetch(`${baseUrl}/kiosks/${kioskId}`, {
      headers: { Authorization: `Bearer ${expiredOperatorToken}` },
    });
    assert.equal(
      expiredBearerRes.status,
      401,
      'Token de operador expirado em Authorization Bearer DEVE retornar HTTP 401 (nunca 200 público)'
    );
    const expiredBearerJson = await expiredBearerRes.json();
    assert.equal(expiredBearerJson.success, false);
    assert.equal(expiredBearerJson.errorCode, 'OPERATOR_SESSION_EXPIRED');
    assert.equal(expiredBearerJson.sessionExpired, true);
    assert.equal(expiredBearerJson.kiosk, undefined);

    const expiredCustomHeaderRes = await fetch(`${baseUrl}/kiosks/${kioskId}`, {
      headers: { 'x-operator-token': expiredOperatorToken },
    });
    assert.equal(
      expiredCustomHeaderRes.status,
      401,
      'Token de operador expirado em x-operator-token DEVE retornar HTTP 401'
    );
    console.log('   ✅ Token de operador expirado retorna HTTP 401 explícito (sem fallback público).\n');

    // =========================================================================
    // CENÁRIO 4: TOKEN DE OPERADOR INVÁLIDO / ADULTERADO / SEGREDO ANTIGO -> HTTP 401
    // =========================================================================
    console.log('4. Testando tokens inválidos, adulterados, segredo antigo e Bearer vazio...');
    const otherSecretSession = new SessionService({
      secret: crypto.randomBytes(32).toString('hex'),
    });
    const wrongSecretToken = otherSecretSession.createOperatorToken({
      kioskId,
      operatorId: decodedValid.operatorId,
      role: 'proprietario',
    });

    const [payloadPart, sigPart] = validOwnerToken.split('.');
    const tamperedToken = `${payloadPart}.${sigPart.slice(0, -4)}0000`;

    const invalidCases: Array<{ label: string; headers: Record<string, string> }> = [
      { label: 'Token aleatório inválido', headers: { Authorization: 'Bearer token_invalido_123' } },
      { label: 'Token adulterado', headers: { Authorization: `Bearer ${tamperedToken}` } },
      { label: 'Token de outro segredo', headers: { Authorization: `Bearer ${wrongSecretToken}` } },
      { label: 'Header x-operator-token inválido', headers: { 'x-operator-token': 'invalido.abc' } },
      { label: 'Authorization Bearer vazio', headers: { Authorization: 'Bearer   ' } },
      { label: 'Header x-operator-token vazio', headers: { 'x-operator-token': '' } },
    ];

    for (const c of invalidCases) {
      const r = await fetch(`${baseUrl}/kiosks/${kioskId}`, { headers: c.headers });
      assert.equal(r.status, 401, `${c.label} deve retornar HTTP 401 em GET /api/kiosks/:kioskId`);
      const body = await r.json();
      assert.equal(body.success, false);
      assert.equal(body.kiosk, undefined);
    }
    console.log('   ✅ Todos os tokens inválidos retornam HTTP 401 sem cair no fallback público.\n');

    // =========================================================================
    // CENÁRIO 5: CLIENTE HTTP E UI DO APPQUIOSQUE (EXPIRED -> LOGIN -> RELOAD)
    // =========================================================================
    console.log('5. Testando fluxo completo OperationsApiClient + AppQuiosque (401 -> Gate -> Login -> Recarga)...');
    localStorageMock.clear();
    sessionStorageMock.clear();

    // Simula token expirado salvo no navegador ao abrir o AppQuiosque
    operationsApiClient.clearOperatorToken(kioskId, { expired: false });
    const browserClient = new OperationsApiClient(baseUrl);
    browserClient.setOperatorToken(kioskId, expiredOperatorToken);

    // 5a. Primeira consulta de getKiosk recebe 401, limpa token e marca sessão como expirada
    const expiredGetRes = await browserClient.getKiosk(kioskId);
    assert.equal(expiredGetRes.success, false);
    assert.equal(expiredGetRes.statusCode, 401);
    assert.equal(expiredGetRes.errorCode, 'OPERATOR_SESSION_EXPIRED');
    assert.equal(browserClient.getOperatorToken(kioskId), null, 'Token expirado deve ser removido após 401');
    assert.equal(browserClient.isOperatorSessionExpired(kioskId), true, 'Sessão deve ser marcada como expirada');

    // Reproduz mesmo estado no singleton usado pelos componentes React
    operationsApiClient.setOperatorToken(kioskId, expiredOperatorToken);
    // Simula clearOperatorToken({ expired: true }) exatamente como request() faz ao receber 401
    operationsApiClient.clearOperatorToken(kioskId, { expired: true });

    // 5b. AppQuiosque renderizado com sessão expirada NÃO exibe "0 / 10" nem painel vazio
    const expiredGateHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayQuiosque, {
        kiosks: [publicSummary],
        activeKiosk: publicSummary,
        onSelectKiosk: () => {},
        onConfirmUmbrella: () => {},
        onAcceptOrder: () => {},
        onDeliverOrder: async () => ({ success: false }),
        onToggleMenuStock: () => {},
        enforceOperatorAuth: true,
      })
    );
    assert.ok(
      expiredGateHtml.includes('data-testid="operator-auth-gate"'),
      'Com sessão expirada, AppQuiosque deve exibir tela de autenticação do operador'
    );
    assert.ok(
      expiredGateHtml.includes('data-testid="operator-session-expired-notice"'),
      'Deve informar explicitamente que a sessão expirou e solicitar novo login'
    );
    assert.equal(
      expiredGateHtml.includes('Comandas'),
      false,
      'Não pode exibir cards operacionais vazios como se todos os guarda-sóis estivessem livres'
    );

    // 5c. Sem nenhum token (nunca logado) também solicita login do operador em vez de exibir 0 / 10
    operationsApiClient.clearOperatorToken(kioskId, { expired: false });
    const unauthGateHtml = renderToStaticMarkup(
      React.createElement(MobileKiosksOperator, {
        kiosks: [publicSummary],
        activeKiosk: publicSummary,
        onSelectKiosk: () => {},
        onConfirmUmbrella: () => {},
        onAcceptOrder: () => {},
        onDeliverOrder: () => {},
        enforceOperatorAuth: true,
      })
    );
    assert.ok(unauthGateHtml.includes('data-testid="operator-auth-gate"'));
    assert.ok(unauthGateHtml.includes('data-testid="operator-login-required-notice"'));
    assert.equal(unauthGateHtml.includes('0 / 10'), false);

    // 5d. Operador realiza novo login (PIN de gerência), flag expirada é limpa e dados completos são recarregados
    const reloginRes = await browserClient.loginAttendantPin(kioskId, finalPin, 'dev_test_auth401');
    assert.equal(reloginRes.success, true);
    assert.equal(browserClient.isOperatorSessionExpired(kioskId), false);

    const reloadedKioskRes = await browserClient.getKiosk(kioskId);
    assert.equal(reloadedKioskRes.success, true);
    assert.equal(reloadedKioskRes.statusCode, 200);
    const reloadedKiosk = reloadedKioskRes.data!;
    assert.equal(reloadedKiosk.umbrellas.length, 10);
    assert.equal(reloadedKiosk.umbrellas.filter((u) => u.status !== 'Livre').length, 2);
    assert.equal(reloadedKiosk.orders.length, 1);

    // Atualiza singleton e verifica que o painel completo volta a renderizar "2 / 10"
    operationsApiClient.setOperatorToken(kioskId, reloginRes.data!.operatorToken);
    operationsApiClient.setOperatorSessionMeta(kioskId, browserClient.getOperatorSessionMeta(kioskId)!);
    assert.equal(operationsApiClient.isOperatorSessionExpired(kioskId), false);

    const authenticatedDashboardHtml = renderToStaticMarkup(
      React.createElement(MobileKiosksOperator, {
        kiosks: [reloadedKiosk],
        activeKiosk: reloadedKiosk,
        onSelectKiosk: () => {},
        onConfirmUmbrella: () => {},
        onAcceptOrder: () => {},
        onDeliverOrder: () => {},
        enforceOperatorAuth: true,
      })
    );
    assert.equal(
      authenticatedDashboardHtml.includes('data-testid="operator-auth-gate"'),
      false,
      'Após login e recarga, não deve mais exibir tela de bloqueio'
    );
    assert.ok(authenticatedDashboardHtml.includes('data-testid="kiosk-top-nav"'));
    assert.ok(
      authenticatedDashboardHtml.includes('>2 ') && authenticatedDashboardHtml.includes('/ 10'),
      'Painel autenticado deve exibir exatamente 2 / 10 guarda-sóis ocupados'
    );

    // 5e. Logout explícito limpa token e não marca sessão como expirada
    await operationsApiClient.logoutAttendant(kioskId);
    assert.equal(operationsApiClient.getOperatorToken(kioskId), null);
    assert.equal(operationsApiClient.isOperatorSessionExpired(kioskId), false);

    console.log('   ✅ Fluxo completo validado: 401 -> Gate Sessão Expirada -> Novo Login -> Recarga Imediata (2 / 10).\n');

    console.log('=========================================================================');
    console.log('SUCESSO: TODOS OS CENÁRIOS DE AUTENTICAÇÃO DO APPQUIOSQUE PASSARAM!');
    console.log('=========================================================================\n');
  } finally {
    server.close();
    await sqliteOperationsStorage.close();
    isolatedTestDb.cleanup();
  }
}

runTests().catch((err) => {
  isolatedTestDb.cleanup();
  console.error('❌ ERRO NOS TESTES DE SESSÃO DO APPQUIOSQUE:', err);
  process.exit(1);
});
