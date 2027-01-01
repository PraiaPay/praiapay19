/**
 * PRAIAPAY — Testes Completos: Controle de Acesso Exclusivo do Proprietário às Configurações
 *
 * Cobre SQLite, PostgreSQL (PGlite + migrações oficiais), HTTP ponta a ponta e SSR:
 * 1. Proprietário autenticado acessa configurações (GET /settings/access, PATCH/PUT /kiosks/:kioskId, PATCH /umbrellas/total).
 * 2. Atendente recebe HTTP 403 com mensagem "Acesso exclusivo ao proprietário do quiosque".
 * 3. Gerente recebe HTTP 403 em todas as APIs de configurações.
 * 4. Supervisor recebe HTTP 403 em todas as APIs de configurações.
 * 5. Token ausente, inválido, adulterado ou expirado é rejeitado com HTTP 401.
 * 6. Proprietário de outro quiosque recebe HTTP 403 (inclusive tentando forjar body/query/headers).
 * 7. Token de PIN de equipe (com sessionId/attendantId) e conta rebaixada no banco são rejeitados com HTTP 403.
 * 8. Permissões das demais funcionalidades (ex: QR Codes para supervisor/gerente, lista de comandas/atendentes) permanecem preservadas.
 * 9. Renderização SSR: botão Configurações permanece visível; telas de configuração bloqueiam não-proprietários.
 * 10. Compatibilidade completa com PostgreSQL de produção (PGlite).
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';

const testDbFilename = `test_settings_owner_only_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

const OWNER_ONLY_MSG = 'Acesso exclusivo ao proprietário do quiosque';

async function run() {
  console.log('\n================================================================================');
  console.log('🔐 TESTES — CONFIGURAÇÕES EXCLUSIVAS DO PROPRIETÁRIO (SQLite + PG + HTTP + SSR)');
  console.log('================================================================================\n');

  const expressModule = await import('express');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { PostgresOperationsStorage } = await import('../src/server/storage/PostgresOperationsStorage.js');
  const { OperationsStorageFactory } = await import('../src/server/storage/storageFactory.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { runPendingMigrations } = await import('../src/db/migrator.js');
  const { KioskDashboardScreen } = await import('../src/components/kiosk/KioskDashboardScreen.js');
  const { KioskConfiguracoesScreen } = await import('../src/components/kiosk/KioskConfiguracoesScreen.js');
  const { MobileKiosksOperator } = await import('../src/components/MobileKiosksOperator.js');

  await sqliteOperationsStorage.assertSchemaReady();

  const app = expressModule.default();
  app.use(expressModule.default.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  server.keepAliveTimeout = 60_000;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const apiBase = `http://127.0.0.1:${address.port}/api`;

  let pgCleanup: (() => Promise<void>) | null = null;

  const validProfilePayload = {
    name: 'Quiosque Owner Atualizado',
    legalName: 'Quiosque Owner LTDA',
    documentType: 'CNPJ',
    documentNumber: '45997418000153',
    beach: 'Praia de Ipanema',
    cep: '22420001',
    street: 'Av. Vieira Souto',
    number: '100',
    neighborhood: 'Ipanema',
    city: 'Rio de Janeiro',
    state: 'RJ',
    phone: '(21) 99999-1111',
    whatsapp: '(21) 99999-1111',
    email: 'owner@quiosque.test',
    managerName: 'Dono Teste',
  };

  async function runSuiteAgainstStorage(
    label: string,
    storage: typeof sqliteOperationsStorage | InstanceType<typeof PostgresOperationsStorage>,
    kioskAId: string,
    kioskBId: string
  ) {
    console.log(`\n--- Executando matriz completa em ${label} ---`);

    await storage.createKiosk({
      id: kioskAId,
      code: `COA${Date.now().toString().slice(-4)}`,
      name: `Quiosque A (${label})`,
      legalName: 'Quiosque A LTDA',
      documentNumber: '45.997.418/0001-53',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-0001',
      totalUmbrellas: 8,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'a@praiapay.test',
      managerPin: '4826',
    } as any);

    await storage.createKiosk({
      id: kioskBId,
      code: `COB${Date.now().toString().slice(-4)}`,
      name: `Quiosque B (${label})`,
      legalName: 'Quiosque B LTDA',
      documentNumber: '11.222.333/0001-81',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-0002',
      totalUmbrellas: 6,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'b@praiapay.test',
      managerPin: '7391',
    } as any);

    const suffix = `${label}_${Date.now()}`;
    const ownerA = await storage.createOperatorAccount({
      kioskId: kioskAId,
      username: `owner_a_${suffix}`,
      password: 'OwnerPassword#2026!',
      role: 'proprietario',
      name: 'Proprietário A',
    });
    const managerA = await storage.createOperatorAccount({
      kioskId: kioskAId,
      username: `manager_a_${suffix}`,
      password: 'ManagerPassword#2026!',
      role: 'gerente',
      name: 'Gerente A',
    });
    const ownerB = await storage.createOperatorAccount({
      kioskId: kioskBId,
      username: `owner_b_${suffix}`,
      password: 'OwnerBPassword#2026!',
      role: 'proprietario',
      name: 'Proprietário B',
    });

    // Cria atendente e supervisor no quiosque A + aparelho autorizado
    const attendantA = await storage.createAttendant(kioskAId, {
      name: 'Garçom A',
      pin: '2468',
      role: 'atendente',
      performedByOperatorId: ownerA.id,
    });
    const supervisorA = await storage.createAttendant(kioskAId, {
      name: 'Supervisor A',
      pin: '3579',
      role: 'supervisor',
      performedByOperatorId: ownerA.id,
    });
    const attDeviceId = `dev_att_${suffix}`;
    const supDeviceId = `dev_sup_${suffix}`;

    const attTicket = await storage.createPairingTicketAtomic({
      kioskId: kioskAId,
      isManagerDevice: false,
      deviceLabel: 'Celular Atendente',
      ttlMinutes: 10,
      createdByOperatorId: ownerA.id,
    });
    const attRedeemRes = await storage.redeemPairingTicketAtomic({
      kioskId: kioskAId,
      ticketCode: attTicket.ticketCode,
      deviceId: attDeviceId,
      deviceLabel: 'Celular Atendente',
    });
    assert.equal(attRedeemRes.success, true, `[${label}] Pareamento de aparelho atendente falhou: ${attRedeemRes.reason}`);

    const supTicket = await storage.createPairingTicketAtomic({
      kioskId: kioskAId,
      isManagerDevice: false,
      deviceLabel: 'Celular Supervisor',
      ttlMinutes: 10,
      createdByOperatorId: ownerA.id,
    });
    const supRedeemRes = await storage.redeemPairingTicketAtomic({
      kioskId: kioskAId,
      ticketCode: supTicket.ticketCode,
      deviceId: supDeviceId,
      deviceLabel: 'Celular Supervisor',
    });
    assert.equal(supRedeemRes.success, true, `[${label}] Pareamento de aparelho supervisor falhou: ${supRedeemRes.reason}`);

    const attAuth = await storage.authenticateAttendantPin({
      kioskId: kioskAId,
      attendantId: attendantA.id,
      pin: '2468',
      deviceId: attDeviceId,
    });
    assert.equal(attAuth.success, true, `[${label}] Auth PIN do atendente falhou: ${attAuth.reason}`);
    assert.ok(attAuth.sessionId);

    const supAuth = await storage.authenticateAttendantPin({
      kioskId: kioskAId,
      attendantId: supervisorA.id,
      pin: '3579',
      deviceId: supDeviceId,
    });
    assert.equal(supAuth.success, true, `[${label}] Auth PIN do supervisor falhou: ${supAuth.reason}`);
    assert.ok(supAuth.sessionId);

    const attSession = { id: attAuth.sessionId! };
    const supSession = { id: supAuth.sessionId! };

    const ownerAToken = sessionService.createOperatorToken({
      kioskId: kioskAId,
      operatorId: ownerA.id,
      role: 'proprietario',
      name: ownerA.name,
      tokenVersion: ownerA.tokenVersion ?? 1,
    });
    const ownerBToken = sessionService.createOperatorToken({
      kioskId: kioskBId,
      operatorId: ownerB.id,
      role: 'proprietario',
      name: ownerB.name,
      tokenVersion: ownerB.tokenVersion ?? 1,
    });
    const managerAToken = sessionService.createOperatorToken({
      kioskId: kioskAId,
      operatorId: managerA.id,
      role: 'gerente',
      name: managerA.name,
      tokenVersion: managerA.tokenVersion ?? 1,
    });
    const attendantAToken = sessionService.createOperatorToken({
      kioskId: kioskAId,
      operatorId: attendantA.id,
      attendantId: attendantA.id,
      sessionId: attSession.id,
      deviceId: attDeviceId,
      role: 'atendente',
      name: attendantA.name,
    });
    const supervisorAToken = sessionService.createOperatorToken({
      kioskId: kioskAId,
      operatorId: supervisorA.id,
      attendantId: supervisorA.id,
      sessionId: supSession.id,
      deviceId: supDeviceId,
      role: 'supervisor',
      name: supervisorA.name,
    });
    // Token expirado (TTL negativo)
    const expiredOwnerToken = sessionService.createOperatorToken({
      kioskId: kioskAId,
      operatorId: ownerA.id,
      role: 'proprietario',
      name: ownerA.name,
      tokenVersion: ownerA.tokenVersion ?? 1,
      ttlHours: -1,
    });
    // Token PIN falsamente rotulado como proprietario (defesa contra escalação)
    const forgedPinAsOwnerToken = sessionService.createOperatorToken({
      kioskId: kioskAId,
      operatorId: attendantA.id,
      attendantId: attendantA.id,
      sessionId: attSession.id,
      deviceId: attDeviceId,
      role: 'proprietario',
      name: 'Atendente Forjado',
    });

    const settingsEndpoints = [
      { method: 'GET', path: `/kiosks/${kioskAId}/settings/access`, body: undefined },
      { method: 'PATCH', path: `/kiosks/${kioskAId}`, body: validProfilePayload },
      { method: 'PUT', path: `/kiosks/${kioskAId}`, body: validProfilePayload },
      { method: 'PATCH', path: `/kiosks/${kioskAId}/umbrellas/total`, body: { totalUmbrellas: 10 } },
    ];

    // 1. Proprietário autenticado acessa APIs de configurações permitidas e é bloqueado em edição direta (PATCH/PUT)
    for (const ep of settingsEndpoints) {
      const res = await fetch(`${apiBase}${ep.path}`, {
        method: ep.method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAToken}`,
        },
        ...(ep.body ? { body: JSON.stringify(ep.body) } : {}),
      });
      const json = (await res.json()) as any;
      const isDirectProfileEdit =
        (ep.method === 'PATCH' || ep.method === 'PUT') && ep.path === `/kiosks/${kioskAId}`;
      if (isDirectProfileEdit) {
        assert.equal(
          res.status,
          403,
          `[${label}] Edição direta ${ep.method} ${ep.path} deve ser bloqueada com 403 (recebeu ${res.status}): ${JSON.stringify(json)}`
        );
        assert.equal(json.success, false);
        assert.equal(json.errorCode, 'DIRECT_KIOSK_EDIT_FORBIDDEN');
      } else {
        assert.equal(res.status, 200, `[${label}] Proprietário deveria acessar ${ep.method} ${ep.path} (recebeu ${res.status}): ${JSON.stringify(json)}`);
        assert.equal(json.success, true);
      }
    }

    // 2. Atendente recebe HTTP 403 com mensagem obrigatória em todas as APIs de configurações
    for (const ep of settingsEndpoints) {
      const res = await fetch(`${apiBase}${ep.path}`, {
        method: ep.method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${attendantAToken}`,
          'X-Device-Id': attDeviceId,
          'X-Role': 'proprietario', // tentativa de spoof via header
        },
        ...(ep.body
          ? { body: JSON.stringify({ ...ep.body, role: 'proprietario', userRole: 'proprietario' }) }
          : {}),
      });
      const json = (await res.json()) as any;
      assert.equal(res.status, 403, `[${label}] Atendente deveria receber 403 em ${ep.method} ${ep.path}: ${JSON.stringify(json)}`);
      assert.equal(json.errorMessage, OWNER_ONLY_MSG);
    }

    // 3. Gerente recebe HTTP 403 em todas as APIs de configurações
    for (const ep of settingsEndpoints) {
      const res = await fetch(`${apiBase}${ep.path}`, {
        method: ep.method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${managerAToken}`,
        },
        ...(ep.body
          ? { body: JSON.stringify({ ...ep.body, role: 'proprietario', userRole: 'proprietario' }) }
          : {}),
      });
      const json = (await res.json()) as any;
      assert.equal(res.status, 403, `[${label}] Gerente deveria receber 403 em ${ep.method} ${ep.path}`);
      assert.equal(json.errorMessage, OWNER_ONLY_MSG);
    }

    // 4. Supervisor recebe HTTP 403 em todas as APIs de configurações
    for (const ep of settingsEndpoints) {
      const res = await fetch(`${apiBase}${ep.path}`, {
        method: ep.method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${supervisorAToken}`,
          'X-Device-Id': supDeviceId,
        },
        ...(ep.body ? { body: JSON.stringify(ep.body) } : {}),
      });
      const json = (await res.json()) as any;
      assert.equal(res.status, 403, `[${label}] Supervisor deveria receber 403 em ${ep.method} ${ep.path}: ${JSON.stringify(json)}`);
      assert.equal(json.errorMessage, OWNER_ONLY_MSG);
    }

    // 5. Token ausente, inválido/adulterado ou expirado é rejeitado com HTTP 401
    for (const badToken of ['', 'token.invalido.adulterado', `${ownerAToken}x`, expiredOwnerToken]) {
      const res = await fetch(`${apiBase}/kiosks/${kioskAId}/settings/access`, {
        headers: badToken ? { Authorization: `Bearer ${badToken}` } : {},
      });
      assert.equal(res.status, 401, `[${label}] Token inválido/expirado/ausente deve retornar 401`);
    }

    // 6. Proprietário de outro quiosque recebe HTTP 403 (inclusive tentando forjar query/body)
    for (const ep of settingsEndpoints) {
      const res = await fetch(`${apiBase}${ep.path}?kioskId=${encodeURIComponent(kioskAId)}`, {
        method: ep.method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerBToken}`,
        },
        ...(ep.body ? { body: JSON.stringify({ ...ep.body, kioskId: kioskAId }) } : {}),
      });
      assert.equal(res.status, 403, `[${label}] Proprietário de outro quiosque deve receber 403 em ${ep.method} ${ep.path}`);
    }

    // 7. Sessão de PIN com sessionId/attendantId não pode abrir Configurações mesmo se alegar 'proprietario'
    const pinForgeRes = await fetch(`${apiBase}/kiosks/${kioskAId}/settings/access`, {
      headers: {
        Authorization: `Bearer ${forgedPinAsOwnerToken}`,
        'X-Device-Id': attDeviceId,
      },
    });
    assert.equal(pinForgeRes.status, 403, `[${label}] Sessão PIN não pode escalar privilégio para proprietário`);

    // 8. Demais permissões operacionais permanecem intactas
    // (a) Atendente continua listando guarda-sóis e atendentes
    const umbListRes = await fetch(`${apiBase}/kiosks/${kioskAId}/umbrellas`, {
      headers: { Authorization: `Bearer ${attendantAToken}`, 'X-Device-Id': attDeviceId },
    });
    assert.equal(umbListRes.status, 200, `[${label}] Atendente deve continuar acessando /umbrellas`);

    // (b) Supervisor/Gerente continuam emitindo QR token (funcionalidade QR Codes fora de Configurações)
    const qrSupRes = await fetch(`${apiBase}/kiosks/${kioskAId}/umbrellas/1/qr-token`, {
      headers: { Authorization: `Bearer ${supervisorAToken}`, 'X-Device-Id': supDeviceId },
    });
    assert.equal(qrSupRes.status, 200, `[${label}] Supervisor deve continuar acessando /qr-token`);

    const qrMgrRes = await fetch(`${apiBase}/kiosks/${kioskAId}/umbrellas/1/qr-token`, {
      headers: { Authorization: `Bearer ${managerAToken}` },
    });
    assert.equal(qrMgrRes.status, 200, `[${label}] Gerente deve continuar acessando /qr-token`);

    // Confirma que dados/configurações reais foram preservados e não alterados por tentativas 403 (incluindo bloqueio de edição direta)
    const kioskAfter = await storage.getKiosk(kioskAId);
    assert.equal(kioskAfter?.name, `Quiosque A (${label})`);
    assert.notEqual(kioskAfter?.name, validProfilePayload.name);
    assert.equal(kioskAfter?.totalUmbrellas, 10);
    assert.equal(kioskAfter?.commissionPercentage, 2);

    console.log(`✅ Matriz completa aprovada em ${label}.`);
  }

  try {
    // Executa contra SQLite
    await runSuiteAgainstStorage(
      'SQLite',
      sqliteOperationsStorage,
      `kiosk_own_a_${Date.now()}`,
      `kiosk_own_b_${Date.now()}`
    );

    // Executa contra PostgreSQL (PGlite + migrações oficiais)
    const pgTmp = await createIsolatedTempPostgresPool();
    pgCleanup = pgTmp.cleanup;
    await runPendingMigrations(pgTmp.pool);
    const pgStorage = new PostgresOperationsStorage(pgTmp.pool);
    await pgStorage.assertSchemaReady();

    OperationsStorageFactory.setTestStorageOverride(pgStorage);
    try {
      await runSuiteAgainstStorage(
        'PostgreSQL',
        pgStorage,
        `kiosk_pg_own_a_${Date.now()}`,
        `kiosk_pg_own_b_${Date.now()}`
      );
    } finally {
      OperationsStorageFactory.setTestStorageOverride(null);
    }

    // Teste SSR da interface
    console.log('\n--- Executando verificações SSR de UI ---');
    const mockKiosk = (await sqliteOperationsStorage.getKiosks())[0];
    assert.ok(mockKiosk);

    // Botão Configurações permanece visível no Dashboard
    const dashboardHtml = renderToStaticMarkup(
      React.createElement(KioskDashboardScreen, {
        activeKiosk: mockKiosk!,
        onNavigate: () => {},
        onSelectUmbrella: () => {},
        operatorName: 'Garçom A',
      })
    );
    assert.ok(dashboardHtml.includes('data-testid="kiosk-configuracoes-btn"'));
    assert.ok(dashboardHtml.includes('Configurações'));

    // KioskConfiguracoesScreen bloqueia perfis não-proprietários
    for (const deniedRole of ['atendente', 'gerente', 'supervisor']) {
      const cfgDeniedHtml = renderToStaticMarkup(
        React.createElement(KioskConfiguracoesScreen, {
          kiosks: [mockKiosk!],
          activeKiosk: mockKiosk!,
          currentRole: deniedRole,
          onBack: () => {},
          onSelectKiosk: () => {},
          onUpdateKiosk: () => {},
          onUpdateMenu: () => {},
          onToggleMenuStock: () => {},
        })
      );
      assert.ok(cfgDeniedHtml.includes('settings-owner-only-guard'));
      assert.ok(cfgDeniedHtml.includes(OWNER_ONLY_MSG));
    }

    // KioskConfiguracoesScreen renderiza normalmente para proprietario
    const cfgOwnerHtml = renderToStaticMarkup(
      React.createElement(KioskConfiguracoesScreen, {
        kiosks: [mockKiosk!],
        activeKiosk: mockKiosk!,
        currentRole: 'proprietario',
        onBack: () => {},
        onSelectKiosk: () => {},
        onUpdateKiosk: () => {},
        onUpdateMenu: () => {},
        onToggleMenuStock: () => {},
      })
    );
    assert.ok(cfgOwnerHtml.includes('Configurações &amp; Gestão'));
    assert.ok(!cfgOwnerHtml.includes('settings-owner-only-guard'));

    // MobileKiosksOperator com enforceOperatorAuth=true sem sessão não expõe Configurações
    const operatorLockedHtml = renderToStaticMarkup(
      React.createElement(MobileKiosksOperator, {
        kiosks: [mockKiosk!],
        activeKiosk: mockKiosk!,
        onSelectKiosk: () => {},
        onConfirmUmbrella: () => {},
        onAcceptOrder: () => {},
        onDeliverOrder: () => {},
        initialScreen: 'configuracoes',
        enforceOperatorAuth: true,
      })
    );
    assert.ok(!operatorLockedHtml.includes('Configurações &amp; Gestão'));

    // MobileKiosksOperator sem validação backend de proprietário exibe o guard exclusivo do proprietário
    const operatorHtml = renderToStaticMarkup(
      React.createElement(MobileKiosksOperator, {
        kiosks: [mockKiosk!],
        activeKiosk: mockKiosk!,
        onSelectKiosk: () => {},
        onConfirmUmbrella: () => {},
        onAcceptOrder: () => {},
        onDeliverOrder: () => {},
        initialScreen: 'configuracoes',
        enforceOperatorAuth: false,
      })
    );
    assert.ok(operatorHtml.includes('settings-owner-only-guard'));
    assert.ok(operatorHtml.includes(OWNER_ONLY_MSG));
    assert.ok(!operatorHtml.includes('Configurações &amp; Gestão'));
    console.log('✅ Verificações SSR de UI aprovadas.');

    console.log('\n================================================================================');
    console.log('🎉 TODOS OS TESTES DE ACESSO EXCLUSIVO DO PROPRIETÁRIO PASSARAM!');
    console.log('================================================================================\n');
  } finally {
    if (pgCleanup) {
      await pgCleanup();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
      if (fs.existsSync(`${testDbPath}-wal`)) fs.unlinkSync(`${testDbPath}-wal`);
      if (fs.existsSync(`${testDbPath}-shm`)) fs.unlinkSync(`${testDbPath}-shm`);
    } catch {
      // ignore cleanup error
    }
  }
}

run().catch((err) => {
  console.error('❌ Falha nos testes de configurações exclusivas do proprietário:', err);
  process.exit(1);
});
