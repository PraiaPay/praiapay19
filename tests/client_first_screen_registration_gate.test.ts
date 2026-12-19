/**
 * PRAIAPAY — Testes Automatizados: Regra de Exibição da Primeira Tela do App Cliente
 *
 * Valida em banco SQLite temporário isolado e via endpoints reais (/api/qr/validate,
 * /api/comandas/checkin, /api/comandas/my-active):
 * 1. Antes da leitura do QR Code do quiosque: NÃO exibe Cardápio, Pedidos ou Comanda.
 * 2. Após leitura e validação do QR Code, enquanto o cadastro estiver incompleto
 *    (etapa de boas-vindas travada pelo QR e tela de cadastro do cliente):
 *    Cardápio, Pedidos e Comanda permanecem ocultos; localStorage não libera as abas.
 * 3. Somente depois que o cadastro do cliente é completamente concluído e confirmado
 *    pelo backend (POST /api/comandas/checkin + GET /api/comandas/my-active):
 *    exibe as abas Cardápio, Pedidos e Comanda.
 */

import { isolatedTestDb } from './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

process.env.QR_TOKEN_SECRET = process.env.QR_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
isolatedTestDb.createTempDbPath('client_first_screen_gate.sqlite');

function installStandaloneBrowserMocks(search = '?app=cliente') {
  const store = new Map<string, string>();
  const storageMock = {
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

  (globalThis as any).localStorage = storageMock;
  (globalThis as any).sessionStorage = storageMock;
  (globalThis as any).window = {
    location: {
      search,
      pathname: '/',
      href: `https://praiapay.app/${search}`,
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
      standalone: true,
    },
    innerWidth: 390,
    localStorage: storageMock,
    sessionStorage: storageMock,
    matchMedia: (query: string) => ({
      matches: query === '(display-mode: standalone)',
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    history: {
      replaceState: () => {},
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: (globalThis as any).window.navigator,
    configurable: true,
  });
  return { store, storageMock };
}

function assertTabsHidden(html: string, contextLabel: string) {
  assert.equal(
    html.includes('aria-label="Navegação principal do cliente"'),
    false,
    `Barra de navegação principal deve ficar oculta em: ${contextLabel}`
  );
  assert.equal(
    html.includes('Explorar Cardápio'),
    false,
    `Botão Explorar Cardápio não pode existir em: ${contextLabel}`
  );
  assert.equal(
    html.includes('Cardápio'),
    false,
    `Botão/aba Cardápio deve permanecer oculto em: ${contextLabel}`
  );
  assert.equal(
    html.includes('Pedidos'),
    false,
    `Botão/aba Pedidos deve permanecer oculto em: ${contextLabel}`
  );
  assert.equal(
    html.includes('>Comanda<') || html.includes('data-testid="client-empty-account-state"'),
    false,
    `Botão/aba Comanda deve permanecer oculto em: ${contextLabel}`
  );
}

async function runTests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTE — GATE DA PRIMEIRA TELA DO APP CLIENTE (QR -> CADASTRO -> ABAS)');
  console.log('========================================================================\n');

  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { qrCodeSecurityService } = await import('../src/server/qrCodeSecurityService.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { OperationsApiClient } = await import('../src/services/operationsApiClient.js');
  const { AppPraiaPayCliente } = await import('../src/apps/AppPraiaPayCliente.js');
  const { MobileUmbrellaCheckIn } = await import('../src/components/MobileUmbrellaCheckIn.js');
  const App = (await import('../src/App.js')).default;

  await sqliteOperationsStorage.assertSchemaReady();

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const apiBase = `http://127.0.0.1:${port}/api`;
  const clientApi = new OperationsApiClient(apiBase, 5000);

  try {
    const kioskId = `kiosk-gate-${Date.now()}`;
    await sqliteOperationsStorage.createKiosk({
      id: kioskId,
      code: 'GATE-01',
      name: 'Quiosque Gate Praia',
      legalName: 'Quiosque Gate Praia LTDA',
      documentNumber: '12.345.678/0001-99',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-1111',
      totalUmbrellas: 10,
      managerPin: '4321',
      umbrellas: Array.from({ length: 10 }, (_, idx) => ({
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
    } as any);

    await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Água de Coco Gate',
      category: 'Bebidas',
      price: 15.0,
      inStock: true,
      stockQuantity: 20,
      prepTimeMinutes: 3,
    });

    const kioskProfile = (await clientApi.getKiosk(kioskId)).data!;
    const dbUmbrellas = await sqliteOperationsStorage.getUmbrellas(kioskId);
    const umb2 = dbUmbrellas.find((u) => u.umbrellaNumber === 2)!;
    assert.ok(umb2.umbrellaId);

    const qrToken2 = qrCodeSecurityService.signUmbrellaToken({
      kioskId,
      umbrellaId: umb2.umbrellaId!,
      umbrellaNumber: 2,
      qrVersion: umb2.qrVersion || 1,
    });

    // =========================================================================
    // ESTADO 1: ANTES DA LEITURA DO QR CODE
    // =========================================================================
    console.log('1. Validando estado ANTES da leitura do QR Code...');
    const { store } = installStandaloneBrowserMocks('?app=cliente');

    // 1a. Sem quiosque selecionado / banco sincronizando
    const beforeQrNoKioskHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: null,
        kiosks: [kioskProfile],
        activeUmbrella: null,
        currentDeviceId: 'dev_cliente_gate',
        onUpdateUmbrella: () => {},
        onPlaceOrder: () => {},
        requireInstalledPwa: true,
        isStandalonePwa: true,
        isRegistrationConfirmedByBackend: false,
      })
    );
    assert.ok(beforeQrNoKioskHtml.includes('data-testid="client-empty-db-state"'));
    assertTabsHidden(beforeQrNoKioskHtml, 'Antes do QR com kiosk=null');

    // 1b. Com quiosque carregado e guarda-sol Livre (antes da leitura do QR Code)
    const beforeQrWithKioskHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: kioskProfile,
        kiosks: [kioskProfile],
        activeUmbrella: { ...umb2, status: 'Livre' },
        currentDeviceId: 'dev_cliente_gate',
        onUpdateUmbrella: () => {},
        onPlaceOrder: () => {},
        requireInstalledPwa: true,
        isStandalonePwa: true,
        validatedQrLock: null,
        isRegistrationConfirmedByBackend: false,
        externalActiveTab: 'menu', // tentativa externa não pode liberar abas
      })
    );
    assert.ok(beforeQrWithKioskHtml.includes('Ler QR Code do Guarda-Sol'));
    assert.equal(
      beforeQrWithKioskHtml.includes('data-testid="client-header-checkin-pending"'),
      false,
      'Botão superior direito de check-in pendente não deve existir antes da leitura do QR'
    );
    assert.equal(
      beforeQrWithKioskHtml.includes('>Ler QR Code<'),
      false,
      'Botão "Ler QR Code" do canto superior direito deve estar removido antes da leitura do QR'
    );
    const firstScreenHeaderMatch = beforeQrWithKioskHtml.match(/<header[\s\S]*?<\/header>/);
    assert.ok(firstScreenHeaderMatch, 'Cabeçalho da primeira tela deve ser renderizado');
    assert.ok(
      firstScreenHeaderMatch[0].includes('justify-center'),
      'Cabeçalho da primeira tela deve centralizar horizontalmente o símbolo + PraiaPay'
    );
    assert.ok(
      firstScreenHeaderMatch[0].includes('PraiaPay'),
      'Cabeçalho da primeira tela deve manter o nome PraiaPay'
    );
    assert.equal(
      firstScreenHeaderMatch[0].includes(kioskProfile.name),
      false,
      'Cabeçalho da primeira tela não deve exibir o nome do quiosque abaixo de PraiaPay'
    );
    assertTabsHidden(beforeQrWithKioskHtml, 'Antes do QR com kiosk carregado');

    // 1c. Adulteração via localStorage NÃO pode liberar Cardápio, Pedidos ou Comanda
    store.set(
      'praiapay_kiosks_state',
      JSON.stringify([
        {
          ...kioskProfile,
          umbrellas: [{ ...umb2, status: 'Confirmado pelo Quiosque', registeredDeviceId: 'dev_cliente_gate' }],
        },
      ])
    );
    store.set('praiapay_active_kiosk_id', kioskId);
    store.set('praiapay_selected_umbrella_num', '2');
    store.set(`praiapay_comanda_token_${kioskId}:2`, 'forged.token.value');

    const appWithSpoofedStorageHtml = renderToStaticMarkup(React.createElement(App));
    assertTabsHidden(appWithSpoofedStorageHtml, 'App com localStorage adulterado sem confirmação do backend');

    // =========================================================================
    // ESTADO 2: APÓS LEITURA E VALIDAÇÃO DO QR CODE, CADASTRO INCOMPLETO
    // =========================================================================
    console.log('2. Validando estado APÓS leitura e validação do QR Code com cadastro INCOMPLETO...');
    const valRes = await clientApi.validateQrToken(qrToken2);
    assert.equal(valRes.success, true);
    const qrLock2 = {
      token: qrToken2,
      kioskId,
      kioskName: valRes.data!.kiosk.name,
      umbrellaId: valRes.data!.umbrella.umbrellaId,
      umbrellaNumber: 2,
      qrVersion: valRes.data!.umbrella.qrVersion,
      umbrellaStatus: valRes.data!.umbrella.status,
    };

    // 2a. Tela de check-in travada pelo QR validado (ainda sem cadastro concluído)
    const afterQrWelcomeHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: kioskProfile,
        kiosks: [kioskProfile],
        activeUmbrella: { ...umb2, status: 'Livre' },
        currentDeviceId: 'dev_cliente_gate',
        onUpdateUmbrella: () => {},
        onPlaceOrder: () => {},
        requireInstalledPwa: true,
        isStandalonePwa: true,
        validatedQrLock: qrLock2,
        isRegistrationConfirmedByBackend: false,
        externalActiveTab: 'orders',
      })
    );
    assert.ok(afterQrWelcomeHtml.includes('qr-locked-context-badge'));
    assert.ok(afterQrWelcomeHtml.includes('GS #2 · Cadastro'));
    assertTabsHidden(afterQrWelcomeHtml, 'Após validação do QR antes de iniciar/concluir cadastro');

    // 2b. Etapa do formulário de cadastro do cliente (registration step), ainda não enviado/confirmado
    const registrationStepHtml = renderToStaticMarkup(
      React.createElement(MobileUmbrellaCheckIn, {
        kiosk: kioskProfile,
        kiosks: [kioskProfile],
        activeUmbrella: { ...umb2, status: 'Livre' },
        validatedQrLock: qrLock2,
        currentDeviceId: 'dev_cliente_gate',
        isRegistrationConfirmedByBackend: false,
        initialStep: 'registration',
        onUpdateUmbrella: () => {},
        onConfirmByKiosk: () => {},
        onNavigateToMenu: () => {},
      })
    );
    assert.ok(registrationStepHtml.includes('Cadastro do Cliente no Guarda-Sol #2'));
    assert.ok(registrationStepHtml.includes('Verificar (SMS/WhatsApp)'));
    assertTabsHidden(registrationStepHtml, 'Formulário de cadastro em preenchimento');

    // 2c. Mesmo que activeUmbrella venha populado, se isRegistrationConfirmedByBackend=false ou outro dispositivo, abas permanecem ocultas
    const unconfirmedBackendHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: kioskProfile,
        kiosks: [kioskProfile],
        activeUmbrella: { ...umb2, status: 'Confirmado pelo Quiosque', registeredDeviceId: 'dev_cliente_gate' },
        currentDeviceId: 'dev_cliente_gate',
        onUpdateUmbrella: () => {},
        onPlaceOrder: () => {},
        requireInstalledPwa: true,
        isStandalonePwa: true,
        validatedQrLock: qrLock2,
        isRegistrationConfirmedByBackend: false,
      })
    );
    assertTabsHidden(unconfirmedBackendHtml, 'Sem confirmação do backend (isRegistrationConfirmedByBackend=false)');

    const otherDeviceHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: kioskProfile,
        kiosks: [kioskProfile],
        activeUmbrella: { ...umb2, status: 'Confirmado pelo Quiosque', registeredDeviceId: 'outro_celular' },
        currentDeviceId: 'dev_cliente_gate',
        onUpdateUmbrella: () => {},
        onPlaceOrder: () => {},
        requireInstalledPwa: true,
        isStandalonePwa: true,
        validatedQrLock: qrLock2,
        isRegistrationConfirmedByBackend: true,
      })
    );
    assertTabsHidden(otherDeviceHtml, 'Sessão pertencente a outro dispositivo');

    // =========================================================================
    // ESTADO 3: CADASTRO CONCLUÍDO E CONFIRMADO PELO BACKEND -> EXIBE ABAS
    // =========================================================================
    console.log('3. Concluindo cadastro no backend e validando exibição das abas Cardápio, Pedidos e Comanda...');
    const phone = '(21) 98765-4321';
    const cleanPhone = phone.replace(/\D/g, '');
    const phoneHash = crypto.createHash('sha256').update(cleanPhone).digest('hex');
    const phoneProof = serverVerificationService.generateServerToken(
      'cliente',
      '2',
      'phone',
      phoneHash,
      '(21) 9****-4321',
      Date.now()
    );

    const checkinRes = await clientApi.checkinComanda({
      kioskId,
      umbrellaNumber: 2,
      qrToken: qrToken2,
      customerName: 'Fernanda Alves',
      customerPhone: phone,
      securityCode: '4321',
      customerPhoneProof: phoneProof,
      registeredDeviceId: 'dev_cliente_gate',
    });
    assert.equal(checkinRes.success, true);

    const myActiveRes = await clientApi.getMyActiveComanda('dev_cliente_gate', kioskId, 2);
    assert.equal(myActiveRes.success, true);
    assert.ok(myActiveRes.data?.umbrella, 'Backend deve confirmar a comanda ativa após o cadastro');
    assert.notEqual(myActiveRes.data?.umbrella?.status, 'Livre');

    const completedHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: kioskProfile,
        kiosks: [kioskProfile],
        activeUmbrella: myActiveRes.data!.umbrella!,
        currentDeviceId: 'dev_cliente_gate',
        onUpdateUmbrella: () => {},
        onPlaceOrder: async () => true,
        requireInstalledPwa: true,
        isStandalonePwa: true,
        validatedQrLock: qrLock2,
        isRegistrationConfirmedByBackend: true,
        externalActiveTab: 'menu',
      })
    );

    assert.ok(
      completedHtml.includes('aria-label="Navegação principal do cliente"'),
      'Barra de navegação principal deve aparecer somente após cadastro confirmado pelo backend'
    );
    assert.ok(completedHtml.includes('Cardápio'), 'Aba Cardápio deve ser exibida após cadastro concluído');
    assert.ok(completedHtml.includes('Pedidos'), 'Aba Pedidos deve ser exibida após cadastro concluído');
    assert.ok(completedHtml.includes('Comanda'), 'Aba Comanda deve ser exibida após cadastro concluído');
    assert.ok(completedHtml.includes('Água de Coco Gate'), 'Cardápio deve carregar após cadastro concluído');
    assert.ok(completedHtml.includes('GS #2'), 'Cabeçalho deve exibir guarda-sol ativo após cadastro concluído');

    console.log('\n✅ TODOS OS ESTADOS DA PRIMEIRA TELA DO APP CLIENTE VALIDADOS COM SUCESSO!\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sqliteOperationsStorage.close();
  }
}

runTests().catch((err) => {
  console.error('\n❌ FALHA NO TESTE DO GATE DE CADASTRO DO APP CLIENTE:', err);
  process.exit(1);
});
