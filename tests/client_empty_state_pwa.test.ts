/**
 * PRAIAPAY — Teste do Estado Vazio e Navegação do App Cliente no PWA Instalado
 *
 * Executa exclusivamente em banco SQLite temporário isolado (nunca toca no banco oficial):
 * 1. Banco vazio (kiosks=[] / activeKiosk=null): preserva cabeçalho PraiaPay, estado vazio
 *    amigável e oculta Cardápio, Pedidos e Comanda antes da leitura do QR Code e cadastro.
 * 2. Nunca inventa quiosques, cardápios, comandas ou pedidos e bloqueia abertura sem sessão válida.
 * 3. Mantém a exigência de PWA instalado no navegador comum (ClientPwaInstallGate).
 * 4. Com quiosque de teste no banco temporário, preserva o fluxo normal do cliente (check-in,
 *    e após conclusão confirmada pelo backend: cardápio, pedidos e comanda) em iPhone e Android.
 * 5. Verifica renderização responsiva nas larguras de celular (320, 375, 390 e 412 px).
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

function installMobileBrowserMocks(viewportWidth: number, isStandalone: boolean, search = '?app=cliente') {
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
      search,
      pathname: '/',
      href: `http://127.0.0.1:3000/${search}`,
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
      standalone: isStandalone,
    },
    innerWidth: viewportWidth,
    localStorage: storageMock,
    sessionStorage: storageMock,
    matchMedia: (query: string) => ({
      matches: isStandalone && query === '(display-mode: standalone)',
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    history: {
      replaceState: () => {},
    },
  };
}

async function runClientEmptyStatePwaTests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTE — TELA CLIENTE PWA COM BANCO VAZIO E QUIOSQUE DE TESTE (TEMP DB)');
  console.log('========================================================================\n');

  const express = (await import('express')).default;
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { OFFICIAL_OPERATIONS_DB_PATH } = await import('../src/server/storage/dbPaths.js');
  const { AppPraiaPayCliente } = await import('../src/apps/AppPraiaPayCliente.js');
  const App = (await import('../src/App.js')).default;

  // Garante isolamento total do banco oficial
  const activeDbPath = path.resolve((sqliteOperationsStorage as any).dbPath || '');
  assert.notEqual(
    activeDbPath,
    path.resolve(OFFICIAL_OPERATIONS_DB_PATH),
    'ERRO CRÍTICO: Teste tentou abrir o banco oficial!'
  );
  assert.equal(process.env.PRAIAPAY_TEST_MODE, 'true');

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const apiBase = `http://127.0.0.1:${port}/api`;

  try {
    // ------------------------------------------------------------------------
    // 1. CENÁRIO BANCO VAZIO (GET /api/kiosks -> 200 [])
    // ------------------------------------------------------------------------
    console.log('1. Validando banco vazio no temp DB e renderização completa do shell Cliente...');
    const emptyRes = await fetch(`${apiBase}/kiosks`);
    assert.equal(emptyRes.status, 200);
    const emptyJson = (await emptyRes.json()) as any;
    assert.deepEqual(emptyJson.kiosks, [], 'Banco temporário inicial deve estar vazio');

    for (const deviceMode of ['iphone', 'android'] as const) {
      const htmlInitial = renderToStaticMarkup(
        React.createElement(AppPraiaPayCliente, {
          kiosk: null,
          kiosks: [],
          activeUmbrella: null,
          currentDeviceId: 'dev_client_test',
          deviceMode,
          onUpdateUmbrella: () => {},
          onPlaceOrder: () => {},
          onRefreshKiosks: () => {},
          requireInstalledPwa: true,
          isStandalonePwa: true,
          isSyncingKiosks: false,
        })
      );

      assert.ok(htmlInitial.includes('<header'), `Cabeçalho deve existir (${deviceMode})`);
      assert.ok(htmlInitial.includes('PraiaPay'), `Identidade PraiaPay deve estar visível (${deviceMode})`);
      assert.ok(
        htmlInitial.includes('data-testid="client-header-no-session"'),
        `Indicador sem quiosque deve existir no cabeçalho (${deviceMode})`
      );
      assert.ok(
        htmlInitial.includes('data-testid="client-empty-db-state"') &&
          htmlInitial.includes('Nenhum quiosque ativo no momento'),
        `Estado vazio amigável deve ser renderizado (${deviceMode})`
      );
      assert.ok(
        !htmlInitial.includes('Navegação principal do cliente') &&
          !htmlInitial.includes('Cardápio') &&
          !htmlInitial.includes('Pedidos') &&
          !htmlInitial.includes('Comanda') &&
          !htmlInitial.includes('Explorar Cardápio'),
        `Botões/abas Cardápio, Pedidos e Comanda NÃO devem aparecer antes da leitura do QR e cadastro (${deviceMode})`
      );
      assert.ok(
        !htmlInitial.includes('Abrir Comanda') &&
          !htmlInitial.includes('Enviar Pedido para Cozinha') &&
          !htmlInitial.includes('Fechar Conta') &&
          !htmlInitial.includes('Meu Quiosque'),
        `Não deve permitir abrir comanda/pedido nem inventar quiosque (${deviceMode})`
      );
    }

    // ------------------------------------------------------------------------
    // 2. BLOQUEIO DAS ABAS (CARDÁPIO, PEDIDOS, COMANDA) COM KIOSK=NULL MESMO COM externalActiveTab
    // ------------------------------------------------------------------------
    console.log('2. Validando que Cardápio, Pedidos e Comanda permanecem ocultos com activeKiosk=null...');
    for (const tab of ['menu', 'orders', 'account'] as const) {
      const tabHtml = renderToStaticMarkup(
        React.createElement(AppPraiaPayCliente, {
          kiosk: null,
          kiosks: [],
          activeUmbrella: null,
          currentDeviceId: 'dev_client_test',
          closedReceipt: { id: 'dummy_receipt_skip_checkin' },
          externalActiveTab: tab,
          onUpdateUmbrella: () => {},
          onPlaceOrder: () => {},
          requireInstalledPwa: true,
          isStandalonePwa: true,
          isSyncingKiosks: false,
        })
      );

      assert.ok(tabHtml.includes('PraiaPay'), `Cabeçalho PraiaPay mantido mesmo tentando aba ${tab}`);
      assert.ok(
        tabHtml.includes('data-testid="client-empty-db-state"'),
        `Tela inicial segura mantida mesmo com externalActiveTab=${tab} antes do cadastro`
      );
      assert.ok(
        !tabHtml.includes('Navegação principal do cliente') &&
          !tabHtml.includes('Cardápio') &&
          !tabHtml.includes('Pedidos') &&
          !tabHtml.includes('Comanda'),
        `Cardápio, Pedidos e Comanda devem permanecer ocultos sem cadastro concluído (aba ${tab})`
      );
      assert.ok(
        !tabHtml.includes('Enviar Pedido para Cozinha') && !tabHtml.includes('Fechar Conta'),
        `Ações de pedido/fechamento bloqueadas na aba ${tab} sem sessão válida`
      );
    }

    // ------------------------------------------------------------------------
    // 3. BLOQUEIO PWA NO NAVEGADOR COMUM MANTIDO (EXIGÊNCIA PRESERVADA)
    // ------------------------------------------------------------------------
    console.log('3. Validando que navegador comum continua bloqueado pelo ClientPwaInstallGate...');
    const browserBlockedHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: null,
        kiosks: [],
        activeUmbrella: null,
        currentDeviceId: 'dev_client_test',
        onUpdateUmbrella: () => {},
        onPlaceOrder: () => {},
        requireInstalledPwa: true,
        isStandalonePwa: false,
      })
    );
    assert.ok(browserBlockedHtml.includes('data-testid="client-pwa-install-gate"'));
    assert.ok(!browserBlockedHtml.includes('Navegação principal do cliente'));

    // ------------------------------------------------------------------------
    // 4. QUIOSQUE DE TESTE NO BANCO TEMPORÁRIO -> FLUXO NORMAL DO CLIENTE PRESERVADO
    // ------------------------------------------------------------------------
    console.log('4. Criando quiosque de teste no banco temporário e validando fluxo normal do cliente...');
    const testKioskId = `kiosk_client_pwa_${Date.now()}`;
    await sqliteOperationsStorage.createKiosk({
      id: testKioskId,
      code: 'PRAIA-TEST-01',
      name: 'Quiosque Sol de Copacabana',
      legalName: 'Sol de Copacabana LTDA',
      documentNumber: '12.345.678/0001-90',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 98888-7777',
      totalUmbrellas: 8,
      managerPin: '4321',
    } as any);

    await sqliteOperationsStorage.addMenuItem(testKioskId, {
      name: 'Água de Coco Gelada',
      category: 'Bebidas',
      description: 'Coco verde gelado na hora',
      price: 14.0,
      inStock: true,
      stockQuantity: 20,
      prepTimeMinutes: 3,
    });

    const listWithKioskRes = await fetch(`${apiBase}/kiosks`);
    assert.equal(listWithKioskRes.status, 200);
    const listWithKioskJson = (await listWithKioskRes.json()) as any;
    assert.equal(listWithKioskJson.kiosks.length, 1);

    const kioskDetailsRes = await fetch(`${apiBase}/kiosks/${testKioskId}`);
    assert.equal(kioskDetailsRes.status, 200);
    const kioskDetailsJson = (await kioskDetailsRes.json()) as any;
    const realKiosk = kioskDetailsJson.kiosk;
    assert.equal(realKiosk.name, 'Quiosque Sol de Copacabana');

    // Tentativa de pedido sem sessão válida deve ser recusada pelo backend
    const unauthorizedOrderRes = await fetch(`${apiBase}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId: testKioskId,
        umbrellaNumber: 3,
        menuItemId: realKiosk.menu[0].id,
        quantity: 1,
        clientRequestId: `req_unauth_${Date.now()}`,
      }),
    });
    assert.ok(
      unauthorizedOrderRes.status === 401 || unauthorizedOrderRes.status === 403,
      `Pedido sem sessão válida de cliente deve ser bloqueado (status ${unauthorizedOrderRes.status})`
    );

    // 4a. Quando há quiosque disponível, mas nenhum selecionado ainda (kiosk=null, kiosks=[realKiosk])
    const unselectedWithAvailableHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: null,
        kiosks: [realKiosk],
        onSelectKiosk: () => {},
        activeUmbrella: null,
        currentDeviceId: 'dev_client_test',
        onUpdateUmbrella: () => {},
        onPlaceOrder: () => {},
        requireInstalledPwa: true,
        isStandalonePwa: true,
        isSyncingKiosks: false,
      })
    );
    assert.ok(unselectedWithAvailableHtml.includes('Nenhum quiosque selecionado'));
    assert.ok(unselectedWithAvailableHtml.includes('Quiosque Sol de Copacabana'));
    assert.ok(
      !unselectedWithAvailableHtml.includes('Navegação principal do cliente') &&
        !unselectedWithAvailableHtml.includes('Cardápio') &&
        !unselectedWithAvailableHtml.includes('Pedidos') &&
        !unselectedWithAvailableHtml.includes('Comanda')
    );

    // 4b. Contexto válido de quiosque + guarda-sol ativo -> fluxo normal preservado
    const activeUmbrellaSession = {
      umbrellaNumber: 3,
      qrCodeHash: 'QR-GS3',
      status: 'Confirmado pelo Quiosque' as const,
      customerName: 'Marina Silva',
      customerPhone: '(21) 99999-4321',
      customerPhoneVerified: true,
      securityCode: '4321',
      locationEnabled: false,
      coordinates: '',
      peopleCount: 2,
      limitMode: 'total' as const,
      spendingLimit: 300,
      checkInTime: '11:30',
      registeredDeviceId: 'dev_client_test',
    };

    for (const deviceMode of ['iphone', 'android'] as const) {
      const normalMenuHtml = renderToStaticMarkup(
        React.createElement(AppPraiaPayCliente, {
          kiosk: realKiosk,
          kiosks: [realKiosk],
          activeUmbrella: activeUmbrellaSession,
          currentDeviceId: 'dev_client_test',
          deviceMode,
          externalActiveTab: 'menu',
          onUpdateUmbrella: () => {},
          onPlaceOrder: async () => true,
          requireInstalledPwa: true,
          isStandalonePwa: true,
          isSyncingKiosks: false,
        })
      );
      assert.ok(normalMenuHtml.includes('Quiosque Sol de Copacabana'));
      assert.ok(normalMenuHtml.includes('GS #3'));
      assert.ok(normalMenuHtml.includes('Água de Coco Gelada'));
      assert.ok(!normalMenuHtml.includes('client-empty-db-state'));
    }

    // ------------------------------------------------------------------------
    // 5. LARGURAS DE CELULAR (320, 375, 390, 412 px) EM MODO PWA STANDALONE
    // ------------------------------------------------------------------------
    console.log('5. Verificando renderização do App Cliente standalone nas larguras 320, 375, 390 e 412 px...');
    for (const width of [320, 375, 390, 412]) {
      installMobileBrowserMocks(width, true, '?app=cliente');
      const mobileAppHtml = renderToStaticMarkup(React.createElement(App));
      assert.ok(mobileAppHtml.includes('overflow-x-hidden'), `Overflow horizontal bloqueado em ${width}px`);
      assert.ok(mobileAppHtml.includes('PraiaPay'), `Cabeçalho PraiaPay visível em ${width}px`);
      assert.ok(mobileAppHtml.includes('data-testid="client-empty-db-state"'), `Estado vazio dentro da UI em ${width}px`);
      assert.ok(
        !mobileAppHtml.includes('Navegação principal do cliente') &&
          !mobileAppHtml.includes('Cardápio') &&
          !mobileAppHtml.includes('Pedidos') &&
          !mobileAppHtml.includes('Comanda'),
        `Cardápio, Pedidos e Comanda ocultos antes do QR e cadastro em ${width}px`
      );
      assert.ok(
        !mobileAppHtml.includes('data-testid="client-pwa-install-gate"'),
        `PWA standalone não exibe tela de bloqueio em ${width}px`
      );
    }

    console.log('\n✅ TODOS OS TESTES DO APP CLIENTE PWA (BANCO VAZIO, QUIOSQUE DE TESTE E LARGURAS MOBILE) PASSARAM!\n');
  } finally {
    server.close();
  }
}

runClientEmptyStatePwaTests().catch((err) => {
  console.error('\n❌ FALHA NO TESTE DO APP CLIENTE PWA:', err);
  process.exit(1);
});
