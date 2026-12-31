/**
 * PRAIAPAY — Suíte de Testes: Solicitações dos Quiosques ("Fale Conosco") & Bloqueio de Edição Direta
 *
 * Cobre todos os 10 cenários obrigatórios em bancos temporários isolados (SQLite + PostgreSQL/PGlite):
 * 1. Remoção completa da aba "Editar Quiosque Atual" na tela de Configurações e presença de "Fale Conosco".
 * 2. Bloqueio de alterações cadastrais diretas via API (PATCH/PUT /api/kiosks/:kioskId -> 403 DIRECT_KIOSK_EDIT_FORBIDDEN).
 * 3. Envio de solicitação por proprietário autenticado (identidade/quiosque derivados da sessão, nunca do body).
 * 4. Isolamento entre quiosques (proprietário A não vê nem envia em nome do quiosque B).
 * 5. Acesso exclusivo de superadmin ao painel/API administrativa (analista/auditor/operador/sem token rejeitados).
 * 6. Registro e atualização de status (pendente -> em_analise -> respondida -> concluida / recusada com motivo obrigatório).
 * 7. Envio e visualização de respostas no histórico completo.
 * 8. Contador de novas solicitações / não lidas funcionando corretamente.
 * 9. Dados ativos do quiosque NÃO mudam antes da aprovação explícita do superadmin (e mudam apenas após aprovação).
 * 10. Registro de trilha de auditoria administrativa para todas as ações e tentativas bloqueadas.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';

function installBrowserMocks(baseOrigin: string) {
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
      origin: baseOrigin,
      search: '?app=quiosque',
      pathname: '/',
      href: `${baseOrigin}/?app=quiosque`,
    },
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14)' },
    innerWidth: 390,
    localStorage: storageMock,
    sessionStorage: storageMock,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return storageMock;
}

async function runTests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTE — FALE CONOSCO, APROVAÇÃO SUPERADMIN & BLOQUEIO DE EDIÇÃO DIRETA');
  console.log('========================================================================\n');

  process.env.QR_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');

  const express = (await import('express')).default;
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { PostgresOperationsStorage } = await import('../src/server/storage/PostgresOperationsStorage.js');
  const { runPendingMigrations } = await import('../src/db/migrator.js');
  const { OFFICIAL_OPERATIONS_DB_PATH } = await import('../src/server/storage/dbPaths.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { KioskConfiguracoesScreen } = await import('../src/components/kiosk/KioskConfiguracoesScreen.js');
  const { AdminKioskRequestsPanel } = await import('../src/components/AdminKioskRequestsPanel.js');

  const activeDbPath = path.resolve((sqliteOperationsStorage as any).dbPath || '');
  assert.notEqual(
    activeDbPath,
    path.resolve(OFFICIAL_OPERATIONS_DB_PATH),
    'ERRO CRÍTICO: Teste não pode usar o banco oficial!'
  );

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);
  app.use('/api/admin', adminRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const origin = `http://127.0.0.1:${port}`;
  const apiBase = `${origin}/api`;
  const pgHandle = await createIsolatedTempPostgresPool();
  installBrowserMocks(origin);

  try {
    // ------------------------------------------------------------------------
    // Setup de quiosques, operadores e administradores
    // ------------------------------------------------------------------------
    const makeKiosk = (id: string, code: string, name: string) => ({
      id,
      code,
      name,
      legalName: `${name} Ltda`,
      documentType: 'CNPJ' as const,
      documentNumber: '11.222.333/0001-81',
      beach: 'Praia do Recreio',
      cep: '22790-701',
      street: 'Av. Lúcio Costa',
      number: '1200',
      neighborhood: 'Recreio',
      complement: '',
      referencePoint: '',
      address: 'Av. Lúcio Costa, 1200, Recreio, Rio de Janeiro - RJ',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 3344-5566',
      whatsapp: '(21) 99876-5432',
      email: `${code.toLowerCase()}@quiosque.test`,
      region: 'Sudeste' as const,
      totalUmbrellas: 4,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 20,
      monetizationModel: 'percentage' as const,
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      managerName: 'Carlos Alberto',
      managerPin: '4321',
      rating: 5,
      status: 'ativo' as const,
      menu: [],
      umbrellas: [1, 2, 3, 4].map((n) => ({
        umbrellaNumber: n,
        qrCodeHash: `QR-${id}-${n}`,
        status: 'Livre' as const,
        customerName: '',
        customerPhone: '',
        securityCode: '',
        locationEnabled: true,
        coordinates: '',
        peopleCount: 2,
        limitMode: 'per_person' as const,
        spendingLimit: 150,
        checkInTime: '',
      })),
      orders: [],
      attendants: [],
    });

    const kioskA = await sqliteOperationsStorage.createKiosk!(makeKiosk('kiosk-req-a', 'KREQA', 'Quiosque Alpha'));
    const kioskB = await sqliteOperationsStorage.createKiosk!(makeKiosk('kiosk-req-b', 'KREQB', 'Quiosque Beta'));

    const ownerA = await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskA.id,
      username: 'owner_alpha',
      password: 'AlphaPassword!2026',
      role: 'proprietario',
      name: 'Proprietário Alpha',
      mustChangePassword: false,
    });
    const ownerB = await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskB.id,
      username: 'owner_beta',
      password: 'BetaPassword!2026',
      role: 'proprietario',
      name: 'Proprietário Beta',
      mustChangePassword: false,
    });
    const waiterA = await sqliteOperationsStorage.createAttendant(kioskA.id, {
      name: 'Garçom Alpha',
      role: 'atendente',
      pin: '4321',
      performedByOperatorId: ownerA.id,
    });

    const superadmin = await sqliteOperationsStorage.createAdminUser!({
      email: 'super@praiapay.test',
      name: 'Super Admin Teste',
      password: 'SuperAdminPassword!2026',
      role: 'superadmin',
    });
    const analyst = await sqliteOperationsStorage.createAdminUser!({
      email: 'analista@praiapay.test',
      name: 'Analista Teste',
      password: 'AnalystPassword!2026',
      role: 'analista_cadastral',
    });
    const auditor = await sqliteOperationsStorage.createAdminUser!({
      email: 'auditor@praiapay.test',
      name: 'Auditor Teste',
      password: 'AuditorPassword!2026',
      role: 'auditor_financeiro',
    });

    const ownerAToken = sessionService.createOperatorToken({
      kioskId: kioskA.id,
      operatorId: ownerA.id,
      name: ownerA.name,
      role: 'proprietario',
      tokenVersion: 1,
    });
    const ownerBToken = sessionService.createOperatorToken({
      kioskId: kioskB.id,
      operatorId: ownerB.id,
      name: ownerB.name,
      role: 'proprietario',
      tokenVersion: 1,
    });
    const waiterAToken = sessionService.createOperatorToken({
      kioskId: kioskA.id,
      operatorId: waiterA.id,
      attendantId: waiterA.id,
      name: waiterA.name,
      role: 'atendente',
      deviceId: 'dev_w_a',
    });
    const superToken = sessionService.createAdminToken({
      adminId: superadmin.id,
      email: superadmin.email,
      name: superadmin.name,
      role: 'superadmin',
      tokenVersion: superadmin.tokenVersion,
      ttlHours: 4,
    });
    const analystToken = sessionService.createAdminToken({
      adminId: analyst.id,
      email: analyst.email,
      name: analyst.name,
      role: 'analista_cadastral',
      tokenVersion: analyst.tokenVersion,
      ttlHours: 4,
    });
    const auditorToken = sessionService.createAdminToken({
      adminId: auditor.id,
      email: auditor.email,
      name: auditor.name,
      role: 'auditor_financeiro',
      tokenVersion: auditor.tokenVersion,
      ttlHours: 4,
    });

    // ------------------------------------------------------------------------
    // TESTE 1: Remoção da aba "Editar Quiosque Atual" & presença de "Fale Conosco"
    // ------------------------------------------------------------------------
    console.log('1. Validando remoção da aba "Editar Quiosque Atual" e adição de "Fale Conosco"...');
    const configHtml = renderToStaticMarkup(
      React.createElement(KioskConfiguracoesScreen, {
        kiosks: [kioskA],
        activeKiosk: kioskA,
        currentRole: 'proprietario',
        onBack: () => {},
        onSelectKiosk: () => {},
        onUpdateKiosk: () => {},
        onUpdateMenu: () => {},
        onToggleMenuStock: () => {},
      })
    );
    assert.equal(configHtml.includes('Editar Quiosque Atual'), false, 'Aba "Editar Quiosque Atual" deve ser removida');
    assert.ok(configHtml.includes('Fale Conosco'), 'Aba "Fale Conosco" deve estar presente em Configurações');
    assert.ok(configHtml.includes('data-testid="config-fale-conosco-btn"'));

    const deniedAdminHtml = renderToStaticMarkup(
      React.createElement(AdminKioskRequestsPanel, {
        adminRole: 'analista_cadastral',
        kiosks: [kioskA],
      })
    );
    assert.ok(deniedAdminHtml.includes('data-testid="kiosk-requests-permission-denied"'));

    // ------------------------------------------------------------------------
    // TESTE 2: Bloqueio de edição direta via API sem aprovação
    // ------------------------------------------------------------------------
    console.log('2. Validando bloqueio HTTP 403 em PATCH/PUT /api/kiosks/:kioskId...');
    const directPatch = await fetch(`${apiBase}/kiosks/${kioskA.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerAToken}` },
      body: JSON.stringify({ name: 'Tentativa Direta' }),
    });
    assert.equal(directPatch.status, 403, 'PATCH direto pelo proprietário deve ser bloqueado com 403');
    const directPatchJson = (await directPatch.json()) as any;
    assert.equal(directPatchJson.errorCode, 'DIRECT_KIOSK_EDIT_FORBIDDEN');

    const directPut = await fetch(`${apiBase}/kiosks/${kioskA.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerAToken}` },
      body: JSON.stringify({ name: 'Tentativa PUT Direta' }),
    });
    assert.equal(directPut.status, 403, 'PUT direto pelo proprietário deve ser bloqueado com 403');

    const kioskAAfterBlocked = await sqliteOperationsStorage.getKiosk(kioskA.id);
    assert.equal(kioskAAfterBlocked?.name, 'Quiosque Alpha', 'Dados ativos não podem mudar em edição direta bloqueada');

    // Auditoria da tentativa bloqueada
    const opAudits = await sqliteOperationsStorage.getAuditLogs(kioskA.id, 20);
    assert.ok(
      opAudits.some((a) => a.action === 'blocked_direct_kiosk_profile_edit'),
      'Tentativa bloqueada de edição direta deve gerar log de auditoria'
    );

    // ------------------------------------------------------------------------
    // TESTE 3: Proprietário autenticado envia solicitação (atendente/spoof bloqueados)
    // ------------------------------------------------------------------------
    console.log('3. Validando envio de solicitação pelo proprietário e rejeição de papéis/spoofing...');
    const waiterReqRes = await fetch(`${apiBase}/kiosks/me/support-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${waiterAToken}` },
      body: JSON.stringify({ subject: 'Sou garçom', description: 'Tentando enviar como atendente.' }),
    });
    assert.equal(waiterReqRes.status, 403, 'Atendente não pode enviar solicitação de proprietário');

    const spoofRes = await fetch(`${apiBase}/kiosks/me/support-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerAToken}` },
      body: JSON.stringify({
        kioskId: kioskB.id,
        subject: 'Tentativa cross-kiosk',
        description: 'Tentando criar solicitação em nome de outro quiosque.',
      }),
    });
    assert.equal(spoofRes.status, 403, 'Body com kioskId diferente da sessão deve ser bloqueado');

    const generalRes = await fetch(`${apiBase}/kiosks/me/support-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerAToken}` },
      body: JSON.stringify({
        subject: 'Dúvida sobre cardápio',
        description: 'Precisamos incluir uma nova categoria de drinks tropicais no sistema.',
      }),
    });
    assert.equal(generalRes.status, 201);
    const generalJson = (await generalRes.json()) as any;
    const generalReqId = generalJson.request.id;
    assert.equal(generalJson.request.kioskId, kioskA.id);
    assert.equal(generalJson.request.ownerOperatorId, ownerA.id);
    assert.equal(generalJson.request.status, 'pendente');
    assert.equal(generalJson.request.adminUnread, true);

    // ------------------------------------------------------------------------
    // TESTE 4 & 9: Solicitação de alteração cadastral NÃO altera dados antes da aprovação + isolamento
    // ------------------------------------------------------------------------
    console.log('4. Validando solicitação de alteração cadastral sem efeito automático e isolamento entre quiosques...');
    const changeReqRes = await fetch(`${apiBase}/kiosks/me/support-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerAToken}` },
      body: JSON.stringify({
        requestType: 'alteracao_cadastro',
        subject: 'Troca de nome fantasia e telefone',
        description: 'Solicito atualização do nome fantasia do quiosque e do WhatsApp oficial.',
        proposedChanges: {
          name: 'Quiosque Alpha Gold',
          whatsapp: '(21) 99111-2233',
          commissionPercentage: '0', // Deve ser ignorado pelo allowlist!
          status: 'suspenso', // Deve ser ignorado pelo allowlist!
        },
      }),
    });
    assert.equal(changeReqRes.status, 201);
    const changeReqJson = (await changeReqRes.json()) as any;
    const changeReqId = changeReqJson.request.id;
    assert.equal(changeReqJson.request.proposedChanges.name, 'Quiosque Alpha Gold');
    assert.equal(changeReqJson.request.proposedChanges.commissionPercentage, undefined);
    assert.equal(changeReqJson.request.proposedChanges.status, undefined);

    // Dados ativos permanecem INALTERADOS antes da aprovação!
    const kioskABeforeApproval = await sqliteOperationsStorage.getKiosk(kioskA.id);
    assert.equal(kioskABeforeApproval?.name, 'Quiosque Alpha', 'Nome ativo não pode mudar antes da aprovação');
    assert.equal(kioskABeforeApproval?.commissionPercentage, 2, 'Comissão não pode ser alterada');

    // Proprietário B cria uma solicitação própria e NÃO vê as do Quiosque A
    const reqBRes = await fetch(`${apiBase}/kiosks/me/support-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerBToken}` },
      body: JSON.stringify({
        subject: 'Suporte Quiosque Beta',
        description: 'Solicitação exclusiva do Quiosque Beta para conferência.',
      }),
    });
    assert.equal(reqBRes.status, 201);

    const listARes = await fetch(`${apiBase}/kiosks/me/support-requests`, {
      headers: { Authorization: `Bearer ${ownerAToken}` },
    });
    assert.equal(listARes.status, 200);
    const listAJson = (await listARes.json()) as any;
    assert.equal(listAJson.count, 2, 'Quiosque A deve ver apenas suas 2 solicitações');
    assert.ok(listAJson.requests.every((r: any) => r.kioskId === kioskA.id));

    const listBRes = await fetch(`${apiBase}/kiosks/me/support-requests`, {
      headers: { Authorization: `Bearer ${ownerBToken}` },
    });
    assert.equal(listBRes.status, 200);
    const listBJson = (await listBRes.json()) as any;
    assert.equal(listBJson.count, 1, 'Quiosque B deve ver apenas sua 1 solicitação');
    assert.equal(listBJson.requests[0].kioskId, kioskB.id);

    const crossListRes = await fetch(`${apiBase}/kiosks/${kioskA.id}/support-requests`, {
      headers: { Authorization: `Bearer ${ownerBToken}` },
    });
    assert.equal(crossListRes.status, 403, 'Proprietário B não pode listar solicitações do Quiosque A');

    // ------------------------------------------------------------------------
    // TESTE 5: Acesso exclusivo de superadmin à API administrativa
    // ------------------------------------------------------------------------
    console.log('5. Validando acesso exclusivo de superadmin às rotas administrativas...');
    for (const [label, tok] of [
      ['sem token', ''],
      ['token de proprietário', ownerAToken],
      ['analista_cadastral', analystToken],
      ['auditor_financeiro', auditorToken],
    ] as const) {
      const headers: Record<string, string> = tok ? { Authorization: `Bearer ${tok}` } : {};
      const r = await fetch(`${apiBase}/admin/kiosk-requests`, { headers });
      assert.ok(r.status === 401 || r.status === 403, `${label} não pode acessar /admin/kiosk-requests`);
    }

    // ------------------------------------------------------------------------
    // TESTE 8: Contador de novas solicitações / não lidas
    // ------------------------------------------------------------------------
    console.log('6. Validando contador de solicitações novas/não lidas...');
    const unreadRes1 = await fetch(`${apiBase}/admin/kiosk-requests/unread-count`, {
      headers: { Authorization: `Bearer ${superToken}` },
    });
    assert.equal(unreadRes1.status, 200);
    assert.equal(((await unreadRes1.json()) as any).unreadCount, 3, 'Devem existir 3 novas solicitações não lidas');

    // ------------------------------------------------------------------------
    // TESTE 6 & 7: Status, respostas, recusa com motivo obrigatório e histórico
    // ------------------------------------------------------------------------
    console.log('7. Validando transições de status, respostas, recusa e histórico...');
    const reviewRes = await fetch(`${apiBase}/admin/kiosk-requests/${generalReqId}/review`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${superToken}` },
    });
    assert.equal(reviewRes.status, 200);
    const reviewJson = (await reviewRes.json()) as any;
    assert.equal(reviewJson.request.status, 'em_analise');
    assert.equal(reviewJson.request.adminUnread, false);
    assert.equal(reviewJson.unreadCount, 2);

    const replyRes = await fetch(`${apiBase}/admin/kiosk-requests/${generalReqId}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
      body: JSON.stringify({ message: 'Olá! Podemos liberar a categoria Drinks Tropicais ainda hoje.' }),
    });
    assert.equal(replyRes.status, 200);
    const replyJson = (await replyRes.json()) as any;
    assert.equal(replyJson.request.status, 'respondida');
    assert.equal(replyJson.request.lastResponseText, 'Olá! Podemos liberar a categoria Drinks Tropicais ainda hoje.');

    // Recusa sem motivo -> 400
    const badRejectRes = await fetch(`${apiBase}/admin/kiosk-requests/${generalReqId}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
      body: JSON.stringify({ reason: '' }),
    });
    assert.equal(badRejectRes.status, 400, 'Recusa sem motivo deve retornar 400');

    // Conclusão
    const completeRes = await fetch(`${apiBase}/admin/kiosk-requests/${generalReqId}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
      body: JSON.stringify({ note: 'Atendimento finalizado.' }),
    });
    assert.equal(completeRes.status, 200);
    assert.equal(((await completeRes.json()) as any).request.status, 'concluida');

    // Proprietário A enxerga a resposta e todo o histórico
    const ownerCheckRes = await fetch(`${apiBase}/kiosks/me/support-requests`, {
      headers: { Authorization: `Bearer ${ownerAToken}` },
    });
    const ownerCheckJson = (await ownerCheckRes.json()) as any;
    const generalAfter = ownerCheckJson.requests.find((r: any) => r.id === generalReqId);
    assert.equal(generalAfter.status, 'concluida');
    assert.ok(generalAfter.events.some((ev: any) => ev.eventType === 'resposta'));
    assert.ok(generalAfter.events.some((ev: any) => ev.eventType === 'em_analise'));
    assert.ok(generalAfter.events.some((ev: any) => ev.eventType === 'concluida'));

    // Recusa válida na solicitação do Quiosque B
    const reqBId = listBJson.requests[0].id;
    const rejectOkRes = await fetch(`${apiBase}/admin/kiosk-requests/${reqBId}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
      body: JSON.stringify({ reason: 'Faltou detalhar os documentos comprobatórios.' }),
    });
    assert.equal(rejectOkRes.status, 200);
    const rejectOkJson = (await rejectOkRes.json()) as any;
    assert.equal(rejectOkJson.request.status, 'recusada');
    assert.equal(rejectOkJson.request.rejectionReason, 'Faltou detalhar os documentos comprobatórios.');

    // ------------------------------------------------------------------------
    // TESTE 9 (cont.): Aprovação explícita aplica alteração e preserva snapshot anterior
    // ------------------------------------------------------------------------
    console.log('8. Validando aprovação explícita de alteração cadastral e snapshot anterior...');
    const approveRes = await fetch(`${apiBase}/admin/kiosk-requests/${changeReqId}/approve-change`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
      body: JSON.stringify({ note: 'Documentação conferida e alteração aprovada.' }),
    });
    assert.equal(approveRes.status, 200);
    const approveJson = (await approveRes.json()) as any;
    assert.equal(approveJson.request.status, 'concluida');
    assert.equal(approveJson.request.approvedByAdminId, superadmin.id);
    assert.equal(approveJson.request.previousSnapshot.name, 'Quiosque Alpha');
    assert.equal(approveJson.kiosk.name, 'Quiosque Alpha Gold');
    assert.equal(approveJson.kiosk.whatsapp, '(21) 99111-2233');
    assert.equal(approveJson.kiosk.commissionPercentage, 2);
    assert.equal(approveJson.unreadCount, 0);

    // Não permite aprovar duas vezes
    const doubleApproveRes = await fetch(`${apiBase}/admin/kiosk-requests/${changeReqId}/approve-change`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
      body: JSON.stringify({}),
    });
    assert.equal(doubleApproveRes.status, 409, 'Aprovação duplicada deve retornar 409');

    // ------------------------------------------------------------------------
    // TESTE 10: Trilha de auditoria administrativa completa
    // ------------------------------------------------------------------------
    console.log('9. Validando trilha de auditoria administrativa...');
    const adminAudits = await sqliteOperationsStorage.getAdminAuditLogs!({
      targetType: 'kiosk_support_request',
      limit: 50,
    });
    const actions = new Set(adminAudits.map((a) => a.action));
    assert.ok(actions.has('kiosk_support_mark_in_review'));
    assert.ok(actions.has('kiosk_support_reply'));
    assert.ok(actions.has('kiosk_support_complete'));
    assert.ok(actions.has('kiosk_support_reject'));
    assert.ok(actions.has('kiosk_profile_change_approved'));

    // ------------------------------------------------------------------------
    // EXTRA: Paridade PostgreSQL (PGlite + Migration 020)
    // ------------------------------------------------------------------------
    console.log('10. Validando paridade no PostgreSQL (PGlite + migração 020)...');
    await runPendingMigrations(pgHandle.pool);
    const pgStorage = new PostgresOperationsStorage(pgHandle.pool);
    await pgStorage.createKiosk(makeKiosk('kiosk-pg-sr-1', 'KPGSR1', 'Quiosque PG Sol'));

    const pgReq = await pgStorage.createKioskSupportRequest({
      kioskId: 'kiosk-pg-sr-1',
      ownerOperatorId: 'op_pg_1',
      ownerName: 'Dono PG',
      requestType: 'alteracao_cadastro',
      subject: 'Alterar nome PG',
      description: 'Atualizar nome fantasia do quiosque no PostgreSQL.',
      proposedChanges: { name: 'Quiosque PG Estrela' },
    });
    assert.equal(pgReq.status, 'pendente');
    assert.equal(await pgStorage.getKioskSupportUnreadCountForAdmin(), 1);
    assert.equal((await pgStorage.getKiosk('kiosk-pg-sr-1'))?.name, 'Quiosque PG Sol');

    const pgApproved = await pgStorage.approveKioskProfileChangeRequest({
      requestId: pgReq.id,
      adminId: superadmin.id,
      adminName: superadmin.name,
      adminEmail: superadmin.email,
      note: 'Aprovado no PG',
    });
    assert.equal(pgApproved.kiosk.name, 'Quiosque PG Estrela');
    assert.equal(pgApproved.request.previousSnapshot?.name, 'Quiosque PG Sol');
    assert.equal(await pgStorage.getKioskSupportUnreadCountForAdmin(), 0);

    console.log('\n✅ TODOS OS 10 TESTES DE SOLICITAÇÕES, APROVAÇÃO E BLOQUEIO PASSARAM!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pgHandle.cleanup();
    await sqliteOperationsStorage.close();
  }
}

runTests().catch((err) => {
  console.error('❌ Falha na suíte de solicitações dos quiosques:', err);
  process.exit(1);
});
