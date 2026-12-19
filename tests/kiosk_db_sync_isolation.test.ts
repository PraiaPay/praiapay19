/**
 * PRAIAPAY — Teste de Sincronização do Quiosque com o Banco Oficial (Isolado em Banco Temporário)
 *
 * Valida em banco SQLite temporário (nunca no banco oficial):
 * 1. Quando GET /api/kiosks retorna sucesso com lista vazia ([]), atualiza o estado para [] e limpa praiapay_kiosks_state.
 * 2. Quando o quiosque ativo retorna HTTP 404, remove sua referência do estado e limpa a seleção local correspondente.
 * 3. Não recria automaticamente quiosques ou comandas fictícias.
 * 4. Não usa EMPTY_KIOSK_TEMPLATE como quiosque operacional quando o banco estiver vazio.
 * 5. Preserva credenciais administrativas (praiapay_admin_session_token) e tokens de outros quiosques/usuários.
 * 6. Dados locais antigos (umbrellas/orders em localStorage) nunca são tratados como operações confirmadas pelo servidor.
 * 7. Renderização limpa de estado vazio no app Quiosque e no app Cliente (standalone), mantendo o bloqueio PWA no navegador.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

interface MockStorageData {
  store: Map<string, string>;
  storage: {
    getItem: (key: string) => string | null;
    setItem: (key: string, value: string) => void;
    removeItem: (key: string) => void;
    clear: () => void;
  };
}

function createMockStorage(initialEntries: Record<string, string> = {}): MockStorageData {
  const store = new Map<string, string>(Object.entries(initialEntries));
  return {
    store,
    storage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    },
  };
}

function installBrowserGlobals(search: string, localStorageEntries: Record<string, string>) {
  const { store, storage } = createMockStorage(localStorageEntries);
  const { storage: sessionMock } = createMockStorage();

  (globalThis as any).localStorage = storage;
  (globalThis as any).sessionStorage = sessionMock;
  (globalThis as any).window = {
    location: {
      search,
      pathname: '/',
      href: `http://127.0.0.1:3000/${search}`,
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
    },
    innerWidth: 390,
    localStorage: storage,
    sessionStorage: sessionMock,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    history: {
      replaceState: () => {},
    },
  };

  return store;
}

async function runKioskDbSyncTests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTE — SINCRONIZAÇÃO DO QUIOSQUE COM O BANCO OFICIAL (TEMP DB)');
  console.log('========================================================================\n');

  const express = (await import('express')).default;
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { OFFICIAL_OPERATIONS_DB_PATH } = await import('../src/server/storage/dbPaths.js');
  const {
    ACTIVE_KIOSK_ID_STORAGE_KEY,
    KIOSKS_STATE_STORAGE_KEY,
    SELECTED_UMBRELLA_STORAGE_KEY,
    handleKioskNotFound404,
    reconcileKiosksWithServerList,
    sanitizeKiosksForLocalCache,
  } = await import('../src/utils/kioskSyncState.js');
  const ADMIN_TOKEN_STORAGE_KEY = 'praiapay_admin_session_token';

  // Trava explícita de isolamento: garante que estamos fora do banco oficial
  const activeDbPath = path.resolve((sqliteOperationsStorage as any).dbPath || '');
  assert.notEqual(
    activeDbPath,
    path.resolve(OFFICIAL_OPERATIONS_DB_PATH),
    'ERRO CRÍTICO: Teste tentou abrir o banco oficial!'
  );
  assert.equal(process.env.PRAIAPAY_TEST_MODE, 'true');

  // Inicia servidor Express de teste usando exclusivamente o banco temporário
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const apiBase = `http://127.0.0.1:${port}/api`;

  try {
    // ------------------------------------------------------------------------
    // SETUP: Provisiona superadministrador no banco temporário e realiza login
    // ------------------------------------------------------------------------
    console.log('1. Criando superadmin no banco temporário e obtendo token administrativo...');
    const adminEmail = `sync_admin_${Date.now()}@praiapay.com.br`;
    const adminPassword = 'StrongSyncPass!2026';
    await sqliteOperationsStorage.createAdminUser({
      email: adminEmail,
      name: 'Admin Sync Test',
      role: 'superadmin',
      password: adminPassword,
    });

    const loginRes = await fetch(`${apiBase}/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    });
    assert.equal(loginRes.status, 200, 'Login admin deve suceder no banco temporário');
    const loginJson = (await loginRes.json()) as any;
    assert.equal(loginJson.success, true);
    const realAdminToken: string = loginJson.token;
    assert.ok(realAdminToken.length > 20, 'Token admin assinado deve ser gerado');

    // ------------------------------------------------------------------------
    // TESTE A: Banco vazio (GET /api/kiosks -> []) limpa estado e praiapay_kiosks_state
    //          preservando praiapay_admin_session_token e dados de outros usuários/dispositivos
    // ------------------------------------------------------------------------
    console.log('2. Testando banco vazio (GET /api/kiosks -> 200 []) e limpeza de localStorage antigo...');
    const listEmptyRes = await fetch(`${apiBase}/kiosks`);
    assert.equal(listEmptyRes.status, 200);
    const listEmptyJson = (await listEmptyRes.json()) as any;
    assert.equal(listEmptyJson.success, true);
    assert.deepEqual(listEmptyJson.kiosks, [], 'Banco temporário inicial deve retornar lista vazia');

    const staleKioskSnapshot = [
      {
        id: 'kiosk-fantasma-antigo',
        code: 'FANT-01',
        name: 'Quiosque Fantasma Antigo',
        beach: 'Ipanema',
        city: 'Rio de Janeiro',
        state: 'RJ',
        totalUmbrellas: 20,
        occupiedUmbrellas: 1,
        activeOrdersCount: 1,
        umbrellas: [
          {
            umbrellaNumber: 14,
            status: 'Confirmado pelo Quiosque',
            customerName: 'Vitor',
            customerPhone: '11999999999',
          },
        ],
        orders: [
          {
            id: 'ord-fantasma-1',
            name: 'Caipirinha',
            quantity: 2,
            unitPrice: 30,
            status: 'Aguardando Aceite',
          },
        ],
      },
    ];

    const { store: storeA, storage: storageA } = createMockStorage({
      [KIOSKS_STATE_STORAGE_KEY]: JSON.stringify(staleKioskSnapshot),
      [ACTIVE_KIOSK_ID_STORAGE_KEY]: 'kiosk-fantasma-antigo',
      [SELECTED_UMBRELLA_STORAGE_KEY]: '14',
      [ADMIN_TOKEN_STORAGE_KEY]: realAdminToken,
      praiapay_device_id: 'dev_primary_titular',
      praiapay_other_user_pref: 'preserve_other_user_data',
    });

    const reconciledEmpty = reconcileKiosksWithServerList({
      backendKiosks: listEmptyJson.kiosks,
      currentActiveKioskId: 'kiosk-fantasma-antigo',
      pendingQrKioskId: 'kiosk-fantasma-antigo',
      storage: storageA,
    });

    assert.deepEqual(reconciledEmpty.kiosks, [], 'Lista de quiosques deve ficar vazia []');
    assert.equal(reconciledEmpty.activeKioskId, '', 'activeKioskId deve ficar vazio');
    assert.equal(storeA.has(KIOSKS_STATE_STORAGE_KEY), false, 'praiapay_kiosks_state deve ser removido');
    assert.equal(storeA.has(ACTIVE_KIOSK_ID_STORAGE_KEY), false, 'praiapay_active_kiosk_id deve ser removido');
    assert.equal(storeA.has(SELECTED_UMBRELLA_STORAGE_KEY), false, 'praiapay_selected_umbrella_num deve ser removido');
    assert.equal(
      storeA.get(ADMIN_TOKEN_STORAGE_KEY),
      realAdminToken,
      'Credencial administrativa (praiapay_admin_session_token) deve ser preservada'
    );
    assert.equal(storeA.get('praiapay_device_id'), 'dev_primary_titular');
    assert.equal(storeA.get('praiapay_other_user_pref'), 'preserve_other_user_data');

    // Confirma que a sessão admin preservada continua 100% válida no servidor
    const meAfterEmptyRes = await fetch(`${apiBase}/admin/auth/me`, {
      headers: { Authorization: `Bearer ${storeA.get(ADMIN_TOKEN_STORAGE_KEY)}` },
    });
    assert.equal(meAfterEmptyRes.status, 200, 'Sessão administrativa preservada deve continuar autenticada');

    // ------------------------------------------------------------------------
    // TESTE B: Renderização de App, Quiosque e Cliente sem EMPTY_KIOSK_TEMPLATE
    //          quando localStorage contém dados antigos de comanda fantasma
    // ------------------------------------------------------------------------
    console.log('3. Validando que App/Quiosque/Cliente não hidratam comandas antigas nem usam EMPTY_KIOSK_TEMPLATE...');
    const storeSsr = installBrowserGlobals('?app=quiosque', {
      [KIOSKS_STATE_STORAGE_KEY]: JSON.stringify(staleKioskSnapshot),
      [ACTIVE_KIOSK_ID_STORAGE_KEY]: 'kiosk-fantasma-antigo',
      [SELECTED_UMBRELLA_STORAGE_KEY]: '14',
      [ADMIN_TOKEN_STORAGE_KEY]: realAdminToken,
    });

    const App = (await import('../src/App.js')).default;
    const { AppPraiaPayQuiosque } = await import('../src/apps/AppPraiaPayQuiosque.js');
    const { AppPraiaPayCliente } = await import('../src/apps/AppPraiaPayCliente.js');

    const appEmptyHtml = renderToStaticMarkup(React.createElement(App));
    assert.ok(
      appEmptyHtml.includes('data-testid="kiosk-empty-db-state"'),
      'App em modo quiosque com estado vazio deve exibir tela de banco vazio'
    );
    assert.ok(
      !appEmptyHtml.includes('Quiosque Fantasma Antigo') && !appEmptyHtml.includes('Meu Quiosque'),
      'Não deve renderizar quiosque fantasma do localStorage nem EMPTY_KIOSK_TEMPLATE ("Meu Quiosque")'
    );
    assert.ok(
      !appEmptyHtml.includes('Vitor') && !appEmptyHtml.includes('GS #14'),
      'Não deve renderizar comanda fantasma do localStorage no SSR inicial'
    );
    assert.equal(
      storeSsr.get(ADMIN_TOKEN_STORAGE_KEY),
      realAdminToken,
      'Renderização inicial do App não pode remover token administrativo'
    );

    const kioskEmptyHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayQuiosque, {
        kiosks: [],
        activeKiosk: null,
        onSelectKiosk: () => {},
        onConfirmUmbrella: () => {},
        onAcceptOrder: () => {},
        onDeliverOrder: async () => ({ success: false }),
        onToggleMenuStock: () => {},
        onRefreshKiosks: () => {},
      })
    );
    assert.ok(kioskEmptyHtml.includes('data-testid="kiosk-empty-db-state"'));
    assert.ok(!kioskEmptyHtml.includes('data-testid="kiosk-empty-novo-btn"'), 'Botão de novo quiosque não deve existir no AppPraiaPayQuiosque');

    // Modo cliente standalone sem quiosques no banco não usa EMPTY_KIOSK_TEMPLATE
    const clientEmptyStandaloneHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: null,
        kiosks: [],
        activeUmbrella: null,
        currentDeviceId: 'dev_test',
        onUpdateUmbrella: () => {},
        onPlaceOrder: () => {},
        requireInstalledPwa: true,
        isStandalonePwa: true,
      })
    );
    assert.ok(clientEmptyStandaloneHtml.includes('data-testid="client-empty-db-state"'));
    assert.ok(!clientEmptyStandaloneHtml.includes('Meu Quiosque'));

    // Modo cliente no navegador comum mantém bloqueio de instalação PWA
    const clientBrowserGateHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: null,
        kiosks: [],
        activeUmbrella: null,
        currentDeviceId: 'dev_test',
        onUpdateUmbrella: () => {},
        onPlaceOrder: () => {},
        requireInstalledPwa: true,
        isStandalonePwa: false,
      })
    );
    assert.ok(clientBrowserGateHtml.includes('data-testid="client-pwa-install-gate"'));

    // ------------------------------------------------------------------------
    // TESTE C: Quiosque inexistente retorna HTTP 404 -> remove referência do estado
    //          e limpa seleção local sem afetar outros quiosques nem credenciais admin
    // ------------------------------------------------------------------------
    console.log('4. Testando resposta HTTP 404 para quiosque inexistente e isolamento entre quiosques/usuários...');
    const nonexistentRes = await fetch(`${apiBase}/kiosks/kiosk-inexistente-999`);
    assert.equal(nonexistentRes.status, 404, 'GET /api/kiosks/:id inexistente deve retornar HTTP 404');

    const clearedTokens: string[] = [];
    const { store: storeSingle404, storage: storageSingle404 } = createMockStorage({
      [KIOSKS_STATE_STORAGE_KEY]: JSON.stringify(staleKioskSnapshot),
      [ACTIVE_KIOSK_ID_STORAGE_KEY]: 'kiosk-inexistente-999',
      [SELECTED_UMBRELLA_STORAGE_KEY]: '14',
      [ADMIN_TOKEN_STORAGE_KEY]: realAdminToken,
      'praiapay_op_token_kiosk-outro-valido': 'token_outro_quiosque',
    });

    const resolved404Single = handleKioskNotFound404({
      kiosks: [{ ...(staleKioskSnapshot[0] as any), id: 'kiosk-inexistente-999' }],
      missingKioskId: 'kiosk-inexistente-999',
      currentActiveKioskId: 'kiosk-inexistente-999',
      storage: storageSingle404,
      clearOperatorTokenForKiosk: (id) => clearedTokens.push(id),
    });

    assert.deepEqual(resolved404Single.kiosks, []);
    assert.equal(resolved404Single.activeKioskId, '');
    assert.deepEqual(clearedTokens, ['kiosk-inexistente-999']);
    assert.equal(storeSingle404.has(KIOSKS_STATE_STORAGE_KEY), false);
    assert.equal(storeSingle404.has(ACTIVE_KIOSK_ID_STORAGE_KEY), false);
    assert.equal(storeSingle404.has(SELECTED_UMBRELLA_STORAGE_KEY), false);
    assert.equal(storeSingle404.get(ADMIN_TOKEN_STORAGE_KEY), realAdminToken);
    assert.equal(
      storeSingle404.get('praiapay_op_token_kiosk-outro-valido'),
      'token_outro_quiosque',
      'Token de outro quiosque/usuário não deve ser apagado no 404 do quiosque removido'
    );

    // Quando existe outro quiosque válido no estado, remove apenas o que retornou 404
    const secondValidKiosk = {
      ...(staleKioskSnapshot[0] as any),
      id: 'kiosk-valido-restante',
      name: 'Quiosque Válido Restante',
    };
    const { store: storeMulti404, storage: storageMulti404 } = createMockStorage({
      [ACTIVE_KIOSK_ID_STORAGE_KEY]: 'kiosk-removido-404',
      [SELECTED_UMBRELLA_STORAGE_KEY]: '8',
      [ADMIN_TOKEN_STORAGE_KEY]: realAdminToken,
    });
    const resolved404Multi = handleKioskNotFound404({
      kiosks: [{ ...(staleKioskSnapshot[0] as any), id: 'kiosk-removido-404' }, secondValidKiosk],
      missingKioskId: 'kiosk-removido-404',
      currentActiveKioskId: 'kiosk-removido-404',
      storage: storageMulti404,
    });
    assert.equal(resolved404Multi.kiosks.length, 1);
    assert.equal(resolved404Multi.kiosks[0].id, 'kiosk-valido-restante');
    assert.equal(resolved404Multi.activeKioskId, 'kiosk-valido-restante');
    assert.equal(storeMulti404.get(ACTIVE_KIOSK_ID_STORAGE_KEY), 'kiosk-valido-restante');
    assert.equal(storeMulti404.get(ADMIN_TOKEN_STORAGE_KEY), realAdminToken);

    // ------------------------------------------------------------------------
    // TESTE D: Sanitização de cache garante que dados locais antigos não persistam
    //          comandas/pedidos como operações confirmadas pelo servidor
    // ------------------------------------------------------------------------
    console.log('5. Verificando sanitização de cache local e remoção permanente de EMPTY_KIOSK_TEMPLATE em src/App.tsx...');
    const sanitized = sanitizeKiosksForLocalCache(staleKioskSnapshot as any);
    assert.equal(sanitized.length, 1);
    assert.equal(sanitized[0].occupiedUmbrellas, 0);
    assert.equal(sanitized[0].activeOrdersCount, 0);
    assert.deepEqual(sanitized[0].umbrellas, []);
    assert.deepEqual(sanitized[0].orders, []);
    assert.equal(sanitized[0].dailyClosing, undefined);

    const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    assert.ok(
      !appSource.includes('EMPTY_KIOSK_TEMPLATE'),
      'src/App.tsx não pode mais conter EMPTY_KIOSK_TEMPLATE'
    );
    assert.ok(
      !appSource.includes('kiosk-1794397869822'),
      'src/App.tsx não pode ter fallback hardcoded de quiosque'
    );
    assert.ok(
      appSource.includes('res.statusCode === 404') && appSource.includes('handleKioskNotFound404'),
      'src/App.tsx deve tratar explicitamente HTTP 404 no polling do quiosque ativo'
    );

    // Reconfirma validade final da sessão admin no banco temporário
    const finalAdminMe = await fetch(`${apiBase}/admin/auth/me`, {
      headers: { Authorization: `Bearer ${storeSingle404.get(ADMIN_TOKEN_STORAGE_KEY)}` },
    });
    assert.equal(finalAdminMe.status, 200);

    console.log('\n✅ TODOS OS TESTES DE SINCRONIZAÇÃO COM O BANCO OFICIAL E ISOLAMENTO PASSARAM!\n');
  } finally {
    server.close();
  }
}

runKioskDbSyncTests().catch((err) => {
  console.error('\n❌ FALHA NO TESTE DE SINCRONIZAÇÃO:', err);
  process.exit(1);
});
