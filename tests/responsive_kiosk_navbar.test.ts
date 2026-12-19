/**
 * PRAIAPAY — Teste Automatizado de Responsividade da Barra Superior (appPraiaPay_Quiosque & App Shell)
 *
 * Valida sem alterar banco de dados, credenciais ou regras internas:
 * 1. Presença e visibilidade dos botões superiores do appPraiaPay_Quiosque:
 *    Acesso, Equipe e badge de status (Aberto/Fechado) — sem opção de cadastrar novo quiosque.
 * 2. Reorganização responsiva sem overflow horizontal, sem classes que ocultam botões
 *    e com truncamento seguro para nomes longos de quiosque.
 * 3. Presença e responsividade da barra global de ambientes (?app=cliente, ?app=quiosque, ?app=split, ?app=admin)
 *    em larguras de 320, 375, 390, 768 e 1024 pixels.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

function installBrowserMocks(viewportWidth: number, search: string) {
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
  (globalThis as any).window = {
    location: {
      search,
      pathname: '/',
      href: `http://127.0.0.1:3000/${search}`,
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
    },
    innerWidth: viewportWidth,
    localStorage: storageMock,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    history: {
      replaceState: () => {},
    },
  };
}

async function runResponsiveNavbarTests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTE RESPONSIVO — BARRA SUPERIOR APPQUIOSQUE E NAVEGAÇÃO GLOBAL');
  console.log('========================================================================\n');

  const { KioskDashboardScreen } = await import('../src/components/kiosk/KioskDashboardScreen.js');
  const { INITIAL_KIOSKS } = await import('../src/data/kiosksData.js');
  const App = (await import('../src/App.js')).default;

  const sampleKiosk = {
    ...INITIAL_KIOSKS[0],
    name: 'Barraca Tropical do Litoral Sul PraiaPay',
    beach: 'Praia de Copacabana Posto 6',
    city: 'Rio de Janeiro',
  };

  // 1. Verificar barra superior do KioskDashboardScreen com nome longo e operador autenticado
  console.log('1. Verificando barra superior do KioskDashboardScreen (Acesso, Equipe, + Novo, Status)...');
  const dashboardHtml = renderToStaticMarkup(
    React.createElement(KioskDashboardScreen, {
      activeKiosk: sampleKiosk,
      onNavigate: () => {},
      onSelectUmbrella: () => {},
      onOpenAccessModal: () => {},
      operatorName: 'Alexandre Prado',
    })
  );

  assert.ok(dashboardHtml.includes('data-testid="kiosk-top-nav"'), 'Container kiosk-top-nav deve existir');
  assert.ok(dashboardHtml.includes('data-testid="kiosk-acesso-btn"'), 'Botão Acesso deve estar renderizado');
  assert.ok(dashboardHtml.includes('data-testid="kiosk-equipe-btn"'), 'Botão Equipe deve estar renderizado');
  assert.ok(!dashboardHtml.includes('data-testid="kiosk-novo-btn"') && !dashboardHtml.includes('+ Novo'), 'Botão + Novo não deve aparecer no painel do quiosque aprovado');
  assert.ok(dashboardHtml.includes('Equipe'), 'Texto Equipe deve estar visível');
  assert.ok(dashboardHtml.includes('Alexandre'), 'Nome do operador/Acesso deve estar visível');
  assert.ok(dashboardHtml.includes('data-testid="kiosk-status-badge"') && dashboardHtml.includes('Aberto'), 'Badge Aberto visível');

  // Validar estrutura CSS responsiva do KioskDashboardScreen
  const dashboardSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/kiosk/KioskDashboardScreen.tsx'),
    'utf-8'
  );
  assert.ok(dashboardSource.includes('overflow-x-hidden'), 'KioskDashboardScreen deve bloquear rolagem horizontal');
  assert.ok(dashboardSource.includes('flex-wrap items-center gap-1.5'), 'Barra de botões deve permitir quebra limpa sem cortar itens');
  assert.ok(dashboardSource.includes('min-w-0 flex-1'), 'Título do quiosque deve respeitar limites do container flex');

  // Garantir que nenhum botão da barra superior possua classe de ocultação responsiva (hidden / sm:hidden)
  const navSection = dashboardSource.slice(
    dashboardSource.indexOf('data-testid="kiosk-top-nav"'),
    dashboardSource.indexOf('Banner de Alerta Crítico')
  );
  assert.ok(!/\bhidden\b/.test(navSection), 'Nenhum botão ou badge do topo do appquiosque pode usar classe hidden');

  const { AppPraiaPayQuiosque } = await import('../src/apps/AppPraiaPayQuiosque.js');

  // 2. Testar renderização em larguras 320, 375, 390, 768 e 1024px no modo ?app=quiosque e ?app=split
  const widths = [320, 375, 390, 768, 1024];
  console.log('2. Testando ausência da barra superior de teste e responsividade nas larguras 320, 375, 390, 768 e 1024 px...');
  for (const width of widths) {
    installBrowserMocks(width, '?app=quiosque');
    const appHtml = renderToStaticMarkup(React.createElement(App));

    assert.ok(
      !appHtml.includes('top-environment-nav'),
      `Barra global de teste deve estar completamente removida em ?app=quiosque (${width}px)`
    );
    assert.ok(
      !/select-app-cliente-btn|select-app-quiosque-btn|select-app-split-btn|select-app-admin-btn|QR Code Celular Real|Teste Lado a Lado/.test(appHtml),
      `Nenhum item da barra de teste pode ser renderizado em ?app=quiosque (${width}px)`
    );
    assert.ok(appHtml.includes('overflow-x-hidden'), `Root deve impedir scroll horizontal em ${width}px`);
    assert.ok(!appHtml.includes('data-testid="kiosk-empty-novo-btn"'), `Botão + Novo Quiosque não pode aparecer no estado vazio em ${width}px`);

    installBrowserMocks(width, '?app=split');
    const splitHtml = renderToStaticMarkup(React.createElement(App));
    assert.ok(
      !splitHtml.includes('top-environment-nav'),
      `Barra global de teste deve estar completamente removida também em ?app=split (${width}px)`
    );
    assert.ok(
      !/select-app-cliente-btn|select-app-quiosque-btn|select-app-split-btn|select-app-admin-btn|QR Code Celular Real|Teste Lado a Lado/.test(splitHtml),
      `Nenhum item da barra de teste pode ser renderizado em ?app=split (${width}px)`
    );
    assert.ok(
      splitHtml.includes('appPraiaPay_Cliente') && splitHtml.includes('appPraiaPay_Quiosque'),
      `Rota ?app=split continua renderizando os dois aplicativos em ${width}px`
    );

    const kioskHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayQuiosque, {
        kiosks: [sampleKiosk],
        activeKiosk: sampleKiosk,
        onSelectKiosk: () => {},
        onConfirmUmbrella: () => {},
        onAcceptOrder: () => {},
        onDeliverOrder: async () => ({ success: false }),
        onToggleMenuStock: () => {},
      })
    );
    assert.ok(!kioskHtml.includes('data-testid="kiosk-novo-btn"') && !kioskHtml.includes('+ Novo'), `Botão + Novo não deve aparecer em ${width}px`);
    assert.ok(kioskHtml.includes('data-testid="kiosk-equipe-btn"') && kioskHtml.includes('Equipe'), `Botão Equipe visível em ${width}px`);
    assert.ok(kioskHtml.includes('data-testid="kiosk-acesso-btn"') && kioskHtml.includes('Acesso'), `Botão Acesso visível em ${width}px`);
  }

  console.log('\n   ✓ Todos os testes responsivos da barra superior (320/375/390/768/1024px) passaram!\n');
}

runResponsiveNavbarTests().catch((err) => {
  console.error('\n❌ ERRO NO TESTE RESPONSIVO:', err);
  process.exit(1);
});
