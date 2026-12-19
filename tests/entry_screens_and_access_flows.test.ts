/**
 * PRAIAPAY — Teste Automatizado: Tela Inicial e Fluxos de Entrada
 *
 * Verifica os 7 cenários obrigatórios sem alterar banco oficial ou produção:
 * 1. Abertura do endereço principal (/) exibe apenas "Sou Cliente" e "Sou do Quiosque" (sem opção admin).
 * 2. Entrada de cliente (?app=cliente) direciona ao AppPraiaPayCliente preservando fluxo existente.
 * 3. Acesso direto por QR Code válido (/q/:token, ?qr=..., ?kioskId=...&umbrellaNumber=...) pula a tela inicial.
 * 4. Login do proprietário (?app=quiosque e tela "Sou do Quiosque") exige autenticação do operador.
 * 5. Primeiro cadastro do quiosque envia solicitação pública (POST /api/admin/onboarding/request) com protocolo.
 * 6. Bloqueio completo de acesso operacional antes da aprovação administrativa.
 * 7. Painel administrativo (?app=admin) exclusivo do administrador autorizado, sem botão público nem autocadastro.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const testDbFilename = `test_entry_flows_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

function installBrowserMocks(search: string, pathname = '/', innerWidth = 390) {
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
      pathname,
      href: `http://127.0.0.1:3000${pathname}${search}`,
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1',
    },
    innerWidth,
    localStorage: storageMock,
    sessionStorage: storageMock,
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

async function runEntryScreensAndAccessFlowTests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTES — TELA INICIAL, ENTRADAS E SEGURANÇA DE ACESSO PRAIAPAY');
  console.log('========================================================================\n');

  const App = (await import('../src/App.js')).default;
  const { PraiaPayWelcomeScreen, PraiaPayKioskEntryScreen } = await import(
    '../src/components/PraiaPayEntryScreens.js'
  );
  const { AppPraiaPayAdmin } = await import('../src/apps/AppPraiaPayAdmin.js');
  const { getInitialClientLaunchMode } = await import('../src/utils/pwaEntryContext.js');
  const express = (await import('express')).default;
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { sessionService } = await import('../src/server/sessionService.js');

  // 1. Abertura do endereço principal (/)
  console.log('1. Validando abertura do endereço principal (/)...');
  assert.equal(
    getInitialClientLaunchMode({
      search: '',
      pathname: '/',
      isStandalone: false,
      savedMode: 'quiosque',
      innerWidth: 1440,
    }),
    'welcome'
  );
  installBrowserMocks('', '/', 390);
  const rootHtml = renderToStaticMarkup(React.createElement(App));
  assert.ok(rootHtml.includes('data-testid="praiapay-welcome-screen"'), 'Tela inicial deve ser exibida em /');
  assert.ok(rootHtml.includes('data-testid="entry-client-btn"') && rootHtml.includes('Sou Cliente'), 'Botão Sou Cliente deve estar presente');
  assert.ok(rootHtml.includes('data-testid="entry-kiosk-btn"') && rootHtml.includes('Sou do Quiosque'), 'Botão Sou do Quiosque deve estar presente');
  assert.ok(!/admin|superadmin|painel administrativo/i.test(rootHtml), 'Tela inicial não pode expor opção de administrador');
  assert.ok(!rootHtml.includes('top-environment-nav'), 'Barra de teste integrado não pode aparecer na tela inicial');

  // Renderização isolada também confirma exatamente 2 botões principais
  const welcomeHtml = renderToStaticMarkup(
    React.createElement(PraiaPayWelcomeScreen, {
      onSelectClient: () => {},
      onSelectKiosk: () => {},
    })
  );
  assert.equal((welcomeHtml.match(/<button\b/g) || []).length, 2, 'Tela inicial deve ter exatamente duas opções principais');

  // 2. Entrada de cliente (?app=cliente)
  console.log('2. Validando entrada do cliente (?app=cliente)...');
  installBrowserMocks('?app=cliente', '/', 390);
  const clientHtml = renderToStaticMarkup(React.createElement(App));
  assert.ok(!clientHtml.includes('praiapay-welcome-screen'), 'Modo ?app=cliente não exibe tela de boas-vindas');
  assert.ok(clientHtml.includes('client-pwa-install-gate'), 'Fluxo existente do AppCliente preservado');
  assert.ok(!clientHtml.includes('select-app-admin-btn'), 'Fluxo do cliente não exibe botão admin');

  // 3. Acesso direto por QR Code válido pula a tela inicial
  console.log('3. Validando atalho direto por QR Code válido (/q/:token, ?qr=..., ?kioskId=...&umbrellaNumber=...)...');
  assert.equal(
    getInitialClientLaunchMode({
      search: '',
      pathname: '/q/ABC123TOKEN',
      isStandalone: false,
      savedMode: 'welcome',
      innerWidth: 390,
    }),
    'cliente'
  );
  assert.equal(
    getInitialClientLaunchMode({
      search: '?qr=ABC123TOKEN',
      pathname: '/',
      isStandalone: false,
      savedMode: 'welcome',
      innerWidth: 390,
    }),
    'cliente'
  );
  assert.equal(
    getInitialClientLaunchMode({
      search: '?kioskId=kiosk-1&umbrellaNumber=12',
      pathname: '/',
      isStandalone: false,
      savedMode: 'welcome',
      innerWidth: 1280,
    }),
    'cliente'
  );
  installBrowserMocks('', '/q/QR_VALID_TOKEN_01', 390);
  const qrHtml = renderToStaticMarkup(React.createElement(App));
  assert.ok(!qrHtml.includes('praiapay-welcome-screen'), 'QR Code direto deve pular a tela inicial');
  assert.ok(qrHtml.includes('client-pwa-install-gate'), 'QR Code direto deve abrir o fluxo do cliente');

  // 4. Segunda tela "Sou do Quiosque" e login do proprietário (?app=quiosque)
  console.log('4. Validando segunda tela do quiosque e portão de autenticação do proprietário...');
  const kioskEntryHtml = renderToStaticMarkup(
    React.createElement(PraiaPayKioskEntryScreen, {
      onBack: () => {},
      onExistingKioskLogin: () => {},
      onNewKioskRegister: () => {},
    })
  );
  assert.ok(kioskEntryHtml.includes('data-testid="kiosk-entry-login-btn"') && kioskEntryHtml.includes('Já tenho cadastro — Entrar'));
  assert.ok(kioskEntryHtml.includes('data-testid="kiosk-entry-register-btn"') && kioskEntryHtml.includes('Primeiro acesso — Cadastrar meu quiosque'));
  assert.ok(
    !/select-app-admin-btn|\?app=admin|painel administrativo|superadmin|sou admin|acesso administrativo|entrar como admin|appPraiaPay_Admin/i.test(kioskEntryHtml),
    'Tela de entrada do quiosque não pode expor botão, link ou opção de administrador'
  );
  // 3 botões no total: Voltar + Entrar + Cadastrar
  assert.equal((kioskEntryHtml.match(/<button\b/g) || []).length, 3);

  const kioskPendingHtml = renderToStaticMarkup(
    React.createElement(PraiaPayKioskEntryScreen, {
      onBack: () => {},
      onExistingKioskLogin: () => {},
      onNewKioskRegister: () => {},
      pendingSubmission: { protocol: 'PP-2026-00999', kioskName: 'Barraca Sol' },
    })
  );
  assert.ok(
    kioskPendingHtml.includes('data-testid="kiosk-entry-pending-notice"') &&
      kioskPendingHtml.includes('PP-2026-00999') &&
      kioskPendingHtml.includes('aprovação administrativa')
  );

  installBrowserMocks('?app=quiosque', '/', 390);
  const kioskLoginGateHtml = renderToStaticMarkup(React.createElement(App));
  assert.ok(!kioskLoginGateHtml.includes('praiapay-welcome-screen'), 'Modo ?app=quiosque abre diretamente o fluxo de quiosque');
  assert.ok(!kioskLoginGateHtml.includes('select-app-admin-btn'), 'Modo ?app=quiosque não exibe botão admin');
  assert.ok(
    kioskLoginGateHtml.includes('data-testid="operator-auth-gate"') ||
      kioskLoginGateHtml.includes('data-testid="kiosk-empty-db-state"'),
    'Acesso do quiosque exige autenticação ou exibe estado sem quiosques ativos'
  );
  assert.ok(
    !/kiosk-empty-novo-btn|kiosk-novo-btn|kiosk-gate-novo-btn|Cadastrar Novo Quiosque|\+ Novo Quiosque/i.test(
      kioskLoginGateHtml
    ),
    'AppQuiosque não pode exibir opção para cadastrar outro quiosque'
  );

  // Confirma também que nenhuma tela interna de configuração/edição do AppQuiosque oferece novo cadastro
  const internalKioskFiles = [
    'src/apps/AppPraiaPayQuiosque.tsx',
    'src/components/MobileKiosksOperator.tsx',
    'src/components/kiosk/KioskDashboardScreen.tsx',
    'src/components/kiosk/KioskConfiguracoesScreen.tsx',
    'src/components/KioskRegistrationScreen.tsx',
  ];
  for (const relPath of internalKioskFiles) {
    const content = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf-8');
    assert.ok(
      !/KioskNovoCadastroWizard|Cadastrar Novo Quiosque|kiosk-novo-btn|kiosk-empty-novo-btn|kiosk-gate-novo-btn/i.test(
        content
      ),
      `${relPath} não deve conter botão ou fluxo de cadastro de novo quiosque`
    );
  }

  // 5 & 6 & 7. Backend: primeiro cadastro, bloqueio antes da aprovação e exclusividade do painel admin
  console.log('5. Validando primeiro cadastro, bloqueio pré-aprovação e exclusividade administrativa no backend...');
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  async function req(route: string, opts: { method?: string; token?: string; body?: any } = {}) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.token) {
      headers['Authorization'] = `Bearer ${opts.token}`;
      headers['x-admin-token'] = opts.token;
    }
    const res = await fetch(`${baseUrl}${route}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  }

  try {
    const uniqueSuffix = Date.now();
    const pendingEmail = `novo.quiosque.${uniqueSuffix}@teste.praiapay`;
    const pendingPhone = `21988${String(uniqueSuffix).slice(-6)}`;

    // 5. Primeiro cadastro público retorna protocolo em análise
    const submitRes = await req('/admin/onboarding/request', {
      method: 'POST',
      body: {
        kioskName: `Quiosque Teste Entrada ${uniqueSuffix}`,
        legalName: `Quiosque Teste Entrada ${uniqueSuffix} Ltda`,
        documentType: 'CNPJ',
        documentNumber: '11.222.333/0001-81',
        beach: 'Ipanema',
        city: 'Rio de Janeiro',
        state: 'RJ',
        region: 'Sudeste',
        phone: pendingPhone,
        email: pendingEmail,
        managerName: 'Dono Novo',
        requestedUmbrellas: 20,
      },
    });
    assert.equal(submitRes.status, 201, `Pré-cadastro deve retornar 201, recebeu ${submitRes.status}: ${JSON.stringify(submitRes.data)}`);
    assert.equal(submitRes.data?.success, true, 'Pré-cadastro deve retornar success=true');
    assert.ok(String(submitRes.data?.protocol || '').startsWith('PP-CAD-'), 'Pré-cadastro deve retornar protocolo PP-CAD-*');

    const storedRequests = await sqliteOperationsStorage.getOnboardingRequests();
    const pendingRecord = storedRequests.find((r) => r.protocol === submitRes.data.protocol);
    assert.ok(pendingRecord, 'Solicitação pendente deve estar registrada no banco');
    assert.equal(pendingRecord.origin, 'pre_cadastro', 'Solicitação pública deve ter origem pre_cadastro');
    assert.notEqual(pendingRecord.status, 'aprovado', 'Novo quiosque não pode nascer aprovado');

    // 6. Bloqueio antes da aprovação: não aparece na lista pública de quiosques nem permite login
    const publicKiosks = await req('/kiosks');
    assert.equal(publicKiosks.status, 200);
    const list = Array.isArray(publicKiosks.data) ? publicKiosks.data : publicKiosks.data?.kiosks || [];
    assert.ok(
      !list.some((k: any) => String(k.name || '').includes(`Quiosque Teste Entrada ${uniqueSuffix}`)),
      'Quiosque pendente não pode aparecer na listagem pública antes da aprovação'
    );

    const loginBeforeApproval = await req('/kiosks/auth/login', {
      method: 'POST',
      body: {
        identifier: pendingEmail,
        password: 'Password@123',
      },
    });
    assert.ok(
      loginBeforeApproval.status === 401 || loginBeforeApproval.status === 403 || loginBeforeApproval.status === 404,
      `Login deve ser bloqueado antes da aprovação administrativa, recebeu ${loginBeforeApproval.status}`
    );

    // 7. Painel administrativo exclusivo do superadmin / admin autorizado
    const adminScreenHtml = renderToStaticMarkup(React.createElement(AppPraiaPayAdmin));
    assert.ok(adminScreenHtml.length > 0, 'Rota ?app=admin renderiza o componente AppPraiaPayAdmin');
    assert.ok(
      !/criar conta|cadastrar administrador|primeiro acesso|cadastre-se/i.test(adminScreenHtml),
      'Painel admin não pode oferecer cadastro público de administradores'
    );
    const adminSource = fs.readFileSync(path.resolve(process.cwd(), 'src/apps/AppPraiaPayAdmin.tsx'), 'utf-8');
    assert.ok(
      adminSource.includes('data-testid="admin-login-submit"') &&
        adminSource.includes('data-testid="admin-email-input"') &&
        adminSource.includes('data-testid="admin-password-input"'),
      'Painel admin exige autenticação por e-mail e senha'
    );
    assert.ok(
      !/criar conta|cadastrar administrador|cadastre-se/i.test(adminSource.slice(1900)),
      'Tela de login administrativo não pode conter opção de autocadastro público'
    );

    const unauthAdmin = await req('/admin/onboarding/requests');
    assert.equal(unauthAdmin.status, 401, 'Acesso não autenticado ao painel admin deve retornar 401');

    // Token de proprietário e de atendente devem ser rejeitados nas rotas administrativas
    const operatorToken = sessionService.createOperatorToken({
      operatorId: 'op-test-entry',
      kioskId: 'kiosk-test-entry',
      role: 'proprietario',
      name: 'Proprietário Teste',
    });
    const operatorAdminRes = await req('/admin/onboarding/requests', { token: operatorToken });
    assert.ok(
      operatorAdminRes.status === 401 || operatorAdminRes.status === 403,
      `Proprietário não pode acessar rotas administrativas (recebeu ${operatorAdminRes.status})`
    );

    const attendantToken = sessionService.createOperatorToken({
      operatorId: 'att-test-entry',
      kioskId: 'kiosk-test-entry',
      role: 'atendente',
      name: 'Atendente Teste',
    });
    const attendantAdminRes = await req('/admin/onboarding/requests', { token: attendantToken });
    assert.ok(
      attendantAdminRes.status === 401 || attendantAdminRes.status === 403,
      `Atendente não pode acessar rotas administrativas (recebeu ${attendantAdminRes.status})`
    );

    // Não existe rota pública de criação de administrador
    const publicAdminSignupRes = await req('/admin/auth/register', {
      method: 'POST',
      body: { email: 'intruder@evil.com', password: 'Password@123' },
    });
    assert.ok(
      publicAdminSignupRes.status === 404 || publicAdminSignupRes.status === 401 || publicAdminSignupRes.status === 403,
      `Não pode existir cadastro público de administradores (recebeu ${publicAdminSignupRes.status})`
    );

    // Superadmin consegue listar e consultar a solicitação pendente
    const superAdmin = await sqliteOperationsStorage.createAdminUser({
      name: 'Super Admin Teste',
      email: `superadmin.${uniqueSuffix}@praiapay.test`,
      password: 'AdminPassword123#2026',
      role: 'superadmin',
    });
    const superToken = sessionService.createAdminToken({
      adminId: superAdmin.id,
      email: superAdmin.email,
      name: superAdmin.name,
      role: 'superadmin',
      tokenVersion: superAdmin.tokenVersion,
    });
    const adminListRes = await req('/admin/onboarding/requests', { token: superToken });
    assert.equal(adminListRes.status, 200, 'Superadmin deve acessar a fila de aprovação');
    const pendingItems = adminListRes.data?.requests || [];
    assert.ok(
      pendingItems.some((item: any) => item.protocol === submitRes.data.protocol),
      'Solicitação pública deve aparecer na fila exclusiva do superadmin'
    );

    // Usuário administrativo sem papel superadmin/analista_cadastral não pode aprovar
    const auditorAdmin = await sqliteOperationsStorage.createAdminUser({
      name: 'Auditor Admin Teste',
      email: `auditor.${uniqueSuffix}@praiapay.test`,
      password: 'AdminPassword123#2026',
      role: 'auditor_financeiro',
    });
    const auditorToken = sessionService.createAdminToken({
      adminId: auditorAdmin.id,
      email: auditorAdmin.email,
      name: auditorAdmin.name,
      role: 'auditor_financeiro',
      tokenVersion: auditorAdmin.tokenVersion,
    });
    const approveDenied = await req(`/admin/onboarding/requests/${pendingRecord.id}/approve`, {
      method: 'POST',
      token: auditorToken,
      body: { notes: 'Tentativa não autorizada' },
    });
    assert.equal(approveDenied.status, 403, 'Usuário sem permissão não pode aprovar quiosque');

    console.log('   ✓ Todos os 7 cenários da nova tela inicial e fluxos de acesso passaram!\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      for (const suffix of ['', '-wal', '-shm']) {
        if (fs.existsSync(testDbPath + suffix)) {
          fs.unlinkSync(testDbPath + suffix);
        }
      }
    } catch {
      // ignora erro de limpeza do arquivo temporário
    }
  }
}

runEntryScreensAndAccessFlowTests().catch((err) => {
  console.error('\n❌ ERRO NOS TESTES DE TELA INICIAL E FLUXOS DE ACESSO:', err);
  process.exit(1);
});
