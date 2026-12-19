/**
 * PRAIAPAY — Testes Automatizados (Etapa 1: Preparação do PWA Instalável)
 *
 * Valida sem tocar no banco oficial (.data/praiapay_operations.sqlite):
 * 1. Configuração de manifest, ícones, identidade visual e registro do Service Worker.
 * 2. Inicialização garantida na experiência do cliente quando aberto pelo ícone instalado (standalone).
 * 3. Bloqueio estrito do uso pelo navegador como alternativa ao aplicativo instalado (sem bypass).
 * 4. Orientação clara de instalação para iPhone (Safari e navegador secundário/in-app) e Android.
 * 5. Preservação do contexto de entrada por QR Code (URL + Storage) durante instalação e primeira abertura.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

async function runPwaInstallClientTests() {
  console.log('\n========================================================================');
  console.log('🧪 BATERIA DE TESTES — ETAPA 1: PREPARAÇÃO DO PWA INSTALÁVEL');
  console.log('========================================================================\n');

  const {
    buildClientPwaUrlWithContext,
    detectInstallPlatform,
    extractQrEntryContextFromUrl,
    getInitialClientLaunchMode,
    isStandaloneDisplayMode,
    QR_CONTEXT_TTL_MS,
    restorePendingQrEntryContext,
    savePendingQrEntryContext,
  } = await import('../src/utils/pwaEntryContext.js');
  const { AppPraiaPayCliente } = await import('../src/apps/AppPraiaPayCliente.js');
  const { ClientPwaInstallGate } = await import('../src/components/ClientPwaInstallGate.js');
  const { INITIAL_KIOSKS } = await import('../src/data/kiosksData.js');

  // 1. Validar manifest.json, index.html, main.tsx e assets de ícones
  console.log('1. Validando public/manifest.json, ícones físicos, index.html e main.tsx...');
  const manifestRaw = fs.readFileSync(path.resolve(process.cwd(), 'public/manifest.json'), 'utf-8');
  const manifest = JSON.parse(manifestRaw);

  assert.equal(manifest.name, 'PraiaPay');
  assert.equal(manifest.short_name, 'PraiaPay');
  assert.ok(manifest.short_name.length <= 12, 'short_name deve ter no máximo 12 caracteres');
  assert.equal(manifest.start_url, '/?app=cliente');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.theme_color, '#0284C7');
  assert.equal(manifest.background_color, '#F8FAFC');

  const requiredFiles = [
    'public/pwa-192x192.png',
    'public/pwa-512x512.png',
    'public/pwa-maskable-512x512.png',
    'public/apple-touch-icon.png',
    'public/icon.svg',
  ];
  for (const relPath of requiredFiles) {
    const absPath = path.resolve(process.cwd(), relPath);
    assert.ok(fs.existsSync(absPath), `Asset PWA obrigatório ausente: ${relPath}`);
    assert.ok(fs.statSync(absPath).size > 100, `Asset PWA inválido/vazio: ${relPath}`);
  }

  const indexHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');
  assert.ok(indexHtml.includes('apple-mobile-web-app-capable'), 'Meta apple-mobile-web-app-capable obrigatória');
  assert.ok(indexHtml.includes('apple-mobile-web-app-title" content="PraiaPay"'), 'Título iOS Web Clip deve ser PraiaPay');
  assert.ok(indexHtml.includes('apple-touch-icon.png'), 'Link apple-touch-icon obrigatório');

  const mainTsx = fs.readFileSync(path.resolve(process.cwd(), 'src/main.tsx'), 'utf-8');
  assert.ok(mainTsx.includes("registerSW") && mainTsx.includes("virtual:pwa-register"), 'Service worker deve ser registrado no entrypoint');

  // 2. Garantir inicialização direta no app do cliente e detecção standalone iPhone/Android
  console.log('2. Validando inicialização direta e detecção standalone em iPhone e Android...');
  assert.equal(
    isStandaloneDisplayMode({
      navigator: { standalone: true },
      document: { referrer: '' },
      matchMedia: () => ({ matches: false }),
    } as unknown as Window),
    true,
    'iOS Safari Web Clip (navigator.standalone = true) deve ser reconhecido como PWA instalado'
  );
  assert.equal(
    isStandaloneDisplayMode({
      navigator: {},
      document: { referrer: '' },
      matchMedia: (q: string) => ({ matches: q === '(display-mode: standalone)' }),
    } as unknown as Window),
    true,
    'Android/iOS display-mode: standalone deve ser reconhecido como PWA instalado'
  );
  assert.equal(
    isStandaloneDisplayMode({
      navigator: {},
      document: { referrer: '' },
      matchMedia: (q: string) => ({ matches: q === '(display-mode: minimal-ui)' }),
    } as unknown as Window),
    true,
    'Android PWA com fallback minimal-ui deve ser reconhecido como PWA instalado'
  );
  assert.equal(
    isStandaloneDisplayMode({
      navigator: {},
      document: { referrer: 'android-app://com.android.chrome' },
      matchMedia: () => ({ matches: false }),
    } as unknown as Window),
    true,
    'Android WebAPK/TWA via referrer android-app:// deve ser reconhecido como PWA instalado'
  );
  assert.equal(
    isStandaloneDisplayMode({
      navigator: { standalone: false },
      document: { referrer: 'https://google.com/' },
      matchMedia: () => ({ matches: false }),
    } as unknown as Window),
    false,
    'Navegador comum não deve ser confundido com PWA instalado'
  );
  const iframeSelf = {} as Window;
  const iframeTop = {} as Window;
  assert.equal(
    isStandaloneDisplayMode({
      self: iframeSelf,
      top: iframeTop,
      navigator: { standalone: true },
      document: { referrer: 'android-app://com.android.chrome' },
      matchMedia: () => ({ matches: true }),
    } as unknown as Window),
    false,
    'Preview incorporado em iframe não deve ser confundido com PWA instalado'
  );
  assert.equal(
    isStandaloneDisplayMode({
      self: iframeTop,
      top: iframeTop,
      navigator: {},
      document: { referrer: '' },
      matchMedia: (q: string) => ({ matches: q === '(display-mode: standalone)' }),
    } as unknown as Window),
    true,
    'PWA instalado em janela principal (top-level) deve continuar sendo reconhecido'
  );

  assert.equal(
    getInitialClientLaunchMode({
      search: '',
      pathname: '/',
      isStandalone: true,
      savedMode: 'split',
      innerWidth: 1440,
    }),
    'cliente',
    'App instalado deve ignorar cache prévio de modo split e abrir em cliente'
  );
  assert.equal(
    getInitialClientLaunchMode({
      search: '?app=quiosque',
      pathname: '/',
      isStandalone: true,
      savedMode: 'cliente',
      innerWidth: 390,
    }),
    'quiosque',
    'Parametro explicito ?app=quiosque nao pode ser bloqueado pelo direcionamento PWA'
  );
  assert.equal(
    getInitialClientLaunchMode({
      search: '?app=admin',
      pathname: '/',
      isStandalone: true,
      savedMode: 'cliente',
      innerWidth: 390,
    }),
    'admin',
    'Parametro explicito ?app=admin nao pode ser bloqueado pelo direcionamento PWA'
  );
  assert.equal(
    getInitialClientLaunchMode({
      search: '?app=cliente',
      pathname: '/',
      isStandalone: false,
      savedMode: 'quiosque',
      innerWidth: 1440,
    }),
    'cliente',
    'Parametro explicito ?app=cliente deve abrir modo cliente'
  );
  assert.equal(
    getInitialClientLaunchMode({
      search: '?kioskId=kiosk-123&umbrellaNumber=8',
      pathname: '/',
      isStandalone: false,
      savedMode: 'split',
      innerWidth: 1280,
    }),
    'cliente',
    'Entrada via QR na URL direciona diretamente para cliente'
  );
  assert.equal(
    getInitialClientLaunchMode({
      search: '?app=quiosque',
      pathname: '/',
      isStandalone: false,
      savedMode: 'cliente',
      innerWidth: 390,
    }),
    'quiosque',
    'Navegador com ?app=quiosque continua acessando quiosque normalmente'
  );

  assert.equal(
    getInitialClientLaunchMode({
      search: '',
      pathname: '/',
      isStandalone: false,
      savedMode: 'cliente',
      innerWidth: 390,
    }),
    'welcome',
    'Acesso padrao em / no navegador deve abrir a tela inicial de boas-vindas'
  );

  // 2B. Validar preservação das rotas (?app=cliente, ?app=quiosque, ?app=split, ?app=admin) e remoção completa da barra superior de teste
  const appTsx = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf-8');
  assert.ok(appTsx.includes("appMode === 'cliente'") && appTsx.includes('AppPraiaPayCliente'), 'Rota do Cliente (?app=cliente) preservada');
  assert.ok(appTsx.includes("appMode === 'quiosque'") && appTsx.includes('AppPraiaPayQuiosque'), 'Rota do Quiosque (?app=quiosque) preservada');
  assert.ok(appTsx.includes("appMode === 'split'"), 'Rota integrada (?app=split) preservada');
  assert.ok(appTsx.includes("appMode === 'admin'") && appTsx.includes('AppPraiaPayAdmin'), 'Rota administrativa (?app=admin) preservada');
  assert.ok(!appTsx.includes('top-environment-nav'), 'Barra superior de ferramentas de teste deve estar completamente removida de App.tsx');
  assert.ok(!appTsx.includes('select-app-admin-btn') && !appTsx.includes('href="?app=admin"'), 'Botão ou link público de administração não deve existir em App.tsx');
  assert.ok(!appTsx.includes('QR Code Celular Real') && !appTsx.includes('Teste Lado a Lado'), 'Botões da barra superior de teste não devem existir em App.tsx');

  // 3. Preservação do contexto de entrada por QR Code (URL + Storage + TTL)
  console.log('3. Validando preservação do contexto de QR Code entre leitura no navegador e primeira abertura do PWA...');
  const qrFromQuery = extractQrEntryContextFromUrl(
    '?kioskId=kiosk-estrela-01&umbrellaNumber=12&qr=QR_TOKEN_ABC123',
    '/',
    1_700_000_000_000
  );
  assert.ok(qrFromQuery, 'Deve extrair contexto completo de query params');
  assert.equal(qrFromQuery?.kioskId, 'kiosk-estrela-01');
  assert.equal(qrFromQuery?.umbrellaNumber, 12);
  assert.equal(qrFromQuery?.qrToken, 'QR_TOKEN_ABC123');

  const qrFromPath = extractQrEntryContextFromUrl('?umbrella=5', '/q/QR_PATH_999', 1_700_000_000_000);
  assert.equal(qrFromPath?.qrToken, 'QR_PATH_999');
  assert.equal(qrFromPath?.umbrellaNumber, 5);

  assert.equal(
    extractQrEntryContextFromUrl('?umbrellaNumber=0&kioskId=invalid$char', '/'),
    null,
    'Parâmetros inválidos não devem ser aceitos como contexto de QR'
  );

  const preservedUrl = buildClientPwaUrlWithContext(
    'https://praiapay.example.com/q/TOKEN123?kioskId=kiosk-1&umbrellaNumber=9'
  );
  assert.ok(preservedUrl.includes('app=cliente'));
  assert.ok(preservedUrl.includes('kioskId=kiosk-1'));
  assert.ok(preservedUrl.includes('umbrellaNumber=9'));
  assert.ok(preservedUrl.includes('/q/TOKEN123'));

  const memMap = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => memMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      memMap.set(k, v);
    },
    removeItem: (k: string) => {
      memMap.delete(k);
    },
  };

  savePendingQrEntryContext(qrFromQuery, mockStorage);
  // Simula abertura do WebAPK via start_url (/?app=cliente) sem params de QR na URL
  const restoredFromStorage = restorePendingQrEntryContext({
    search: '?app=cliente',
    pathname: '/',
    now: 1_700_000_060_000,
    storage: mockStorage,
  });
  assert.equal(restoredFromStorage?.kioskId, 'kiosk-estrela-01');
  assert.equal(restoredFromStorage?.umbrellaNumber, 12);
  assert.equal(restoredFromStorage?.qrToken, 'QR_TOKEN_ABC123');

  // Expiração após TTL (> 24h)
  const expiredRestore = restorePendingQrEntryContext({
    search: '?app=cliente',
    pathname: '/',
    now: 1_700_000_000_000 + QR_CONTEXT_TTL_MS + 1000,
    storage: mockStorage,
  });
  assert.equal(expiredRestore, null, 'Contexto expirado deve ser descartado com segurança');

  // 4. Bloqueio estrito do navegador (sem o texto removido) e liberação no PWA instalado (iPhone e Android)
  console.log('4. Validando bloqueio do uso pelo navegador, remoção da mensagem e acesso no PWA instalado (iPhone/Android)...');
  const sampleKiosk = INITIAL_KIOSKS[0];
  const sampleUmbrella = {
    ...sampleKiosk.umbrellas[0],
    status: 'Confirmado pelo Quiosque' as const,
  };

  const blockedBrowserHtml = renderToStaticMarkup(
    React.createElement(AppPraiaPayCliente, {
      kiosk: sampleKiosk,
      activeUmbrella: sampleUmbrella,
      currentDeviceId: 'dev_test',
      onUpdateUmbrella: () => {},
      onPlaceOrder: async () => true,
      requireInstalledPwa: true,
      isStandalonePwa: false,
      pendingQrContext: qrFromQuery,
    })
  );

  assert.ok(
    blockedBrowserHtml.includes('client-pwa-install-gate'),
    'Acesso via navegador deve exibir a tela obrigatória de instalação'
  );
  assert.ok(
    blockedBrowserHtml.includes('Instale o PraiaPay'),
    'Título claro de instalação obrigatório'
  );
  assert.ok(
    !blockedBrowserHtml.includes('Uso pelo navegador desativado') &&
      !blockedBrowserHtml.includes('instale na tela inicial e abra o PraiaPay pelo ícone do seu celular'),
    'A mensagem "Uso pelo navegador desativado..." deve estar completamente removida'
  );
  assert.ok(
    blockedBrowserHtml.includes('Guarda-Sol #12'),
    'Deve informar ao cliente que o contexto do QR Code foi preservado para após instalação'
  );
  assert.ok(
    !blockedBrowserHtml.includes('Navegação principal do cliente'),
    'Abas operacionais do cliente não podem estar acessíveis pelo navegador'
  );
  assert.ok(
    !/continuar no navegador|pular instalação|usar no navegador/i.test(blockedBrowserHtml),
    'Não pode existir botão de bypass para continuar usando pelo navegador'
  );

  for (const deviceMode of ['iphone', 'android'] as const) {
    const installedStandaloneHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: sampleKiosk,
        activeUmbrella: sampleUmbrella,
        currentDeviceId: 'dev_test',
        deviceMode,
        onUpdateUmbrella: () => {},
        onPlaceOrder: async () => true,
        requireInstalledPwa: true,
        isStandalonePwa: true,
        pendingQrContext: qrFromQuery,
      })
    );

    assert.ok(
      !installedStandaloneHtml.includes('client-pwa-install-gate'),
      `No aplicativo instalado (${deviceMode}), o bloqueio de instalação não deve aparecer`
    );
    assert.ok(
      installedStandaloneHtml.includes('Cardápio') &&
        installedStandaloneHtml.includes('Pedidos') &&
        installedStandaloneHtml.includes('Comanda'),
      `No aplicativo instalado (${deviceMode}), deve abrir diretamente Cardápio, Pedidos e Comanda`
    );
  }

  // 5. Detecção de plataforma iOS Safari, iOS in-app/Chrome e Android + instruções
  console.log('5. Validando detecção iPhone Safari, iPhone in-app/Chrome e Android Chrome...');
  assert.equal(
    detectInstallPlatform(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
    ),
    'ios-safari'
  );
  assert.equal(
    detectInstallPlatform(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/123.0.0.0 Mobile/15E148 Safari/604.1'
    ),
    'ios-inapp-or-other'
  );
  assert.equal(
    detectInstallPlatform(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Mobile Safari/537.36'
    ),
    'android'
  );

  const iosSafariHtml = renderToStaticMarkup(
    React.createElement(ClientPwaInstallGate, {
      kioskName: sampleKiosk.name,
      deviceModeOverride: 'ios-safari',
    })
  );
  assert.ok(iosSafariHtml.includes('Compartilhar') && iosSafariHtml.includes('Adicionar à Tela de Início'));

  const iosChromeHtml = renderToStaticMarkup(
    React.createElement(ClientPwaInstallGate, {
      kioskName: sampleKiosk.name,
      deviceModeOverride: 'ios-inapp-or-other',
    })
  );
  assert.ok(iosChromeHtml.includes('ios-non-safari-warning') && iosChromeHtml.includes('Copiar link e abrir no Safari'));

  const androidHtml = renderToStaticMarkup(
    React.createElement(ClientPwaInstallGate, {
      kioskName: sampleKiosk.name,
      deviceModeOverride: 'android',
    })
  );
  assert.ok(androidHtml.includes('Instalação no Android') && androidHtml.includes('Instalar aplicativo'));

  console.log('\n   ✓ Todos os testes da Etapa 1 (PWA Instalável) passaram com sucesso!\n');
}

runPwaInstallClientTests().catch((err) => {
  console.error('\n❌ ERRO NA EXECUÇÃO DOS TESTES PWA ETAPA 1:', err);
  process.exit(1);
});
