/**
 * PRAIAPAY — Suíte de Testes: Persistência da Edição Cadastral do Quiosque
 *
 * Executa exclusivamente em bancos temporários isolados (SQLite temporário + PGlite temporário):
 * 1. Segurança & RBAC (401 sem token, 403 atendente, 403 supervisor, 403 outro quiosque, 200 proprietário/gerente).
 * 2. Validação cadastral (CPF/CNPJ Módulo 11, CEP, e-mail, campos obrigatórios) e rejeição (400) sem alterar o banco.
 * 3. Proteção comercial/financeira: tentativas de adulterar comissão, modelo de monetização, status ou cobrança são ignoradas.
 * 4. Persistência integral e leitura posterior (SQLite + PostgreSQL/PGlite), mantendo quantidade de guarda-sóis pelo fluxo existente.
 * 5. Auditoria LGPD: registra `update_kiosk_profile` em `attendant_audit_log` sem expor e-mail, telefone ou CPF/CNPJ em texto puro.
 * 6. Contrato Frontend: `OperationsApiClient.updateKioskProfile`, preservação de dados em falha de API e renderização limpa sem mocks.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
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
  console.log('\n========================================================================');
  console.log('🧪 TESTE — PERSISTÊNCIA DA EDIÇÃO CADASTRAL DO QUIOSQUE (SQLite + PG)');
  console.log('========================================================================\n');

  process.env.QR_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');

  const express = (await import('express')).default;
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { PostgresOperationsStorage } = await import('../src/server/storage/PostgresOperationsStorage.js');
  const { runPendingMigrations } = await import('../src/db/migrator.js');
  const { OFFICIAL_OPERATIONS_DB_PATH } = await import('../src/server/storage/dbPaths.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { OperationsApiClient } = await import('../src/services/operationsApiClient.js');
  const { KioskRegistrationScreen } = await import('../src/components/KioskRegistrationScreen.js');

  const activeDbPath = path.resolve((sqliteOperationsStorage as any).dbPath || '');
  assert.notEqual(
    activeDbPath,
    path.resolve(OFFICIAL_OPERATIONS_DB_PATH),
    'ERRO CRÍTICO: Teste não pode usar o banco oficial!'
  );

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const origin = `http://127.0.0.1:${port}`;
  const apiBase = `${origin}/api`;
  const pgHandle = await createIsolatedTempPostgresPool();
  installBrowserMocks(origin);

  try {
    // ------------------------------------------------------------------------
    // 1. Setup SQLite + Tokens RBAC
    // ------------------------------------------------------------------------
    const kioskId = 'kiosk-profile-edit-1';
    const createdKiosk = await sqliteOperationsStorage.createKiosk!({
      id: kioskId,
      code: 'KPEDIT1',
      name: 'Quiosque Sol Nascente',
      legalName: 'Sol Nascente Orla Ltda',
      documentType: 'CNPJ',
      documentNumber: '11.222.333/0001-81',
      beach: 'Praia do Recreio',
      cep: '22790-701',
      street: 'Av. Lúcio Costa',
      number: '1200',
      neighborhood: 'Recreio dos Bandeirantes',
      complement: 'Quiosque 12',
      referencePoint: 'Posto 10',
      address: 'Av. Lúcio Costa, 1200 (Quiosque 12), Recreio dos Bandeirantes, Rio de Janeiro - RJ',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 3344-5566',
      whatsapp: '(21) 99876-5432',
      email: 'sol@quiosque.test',
      region: 'Sudeste',
      totalUmbrellas: 5,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 12,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 20,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      managerName: 'Carlos Alberto',
      managerPin: '4321',
      rating: 5,
      status: 'ativo',
      menu: [],
      umbrellas: [1, 2, 3, 4, 5].map((n) => ({
        umbrellaNumber: n,
        qrCodeHash: `QR-${kioskId}-${n}`,
        status: 'Livre',
        customerName: '',
        customerPhone: '',
        securityCode: '',
        locationEnabled: true,
        coordinates: '',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 150,
        checkInTime: '',
      })),
      orders: [],
      attendants: [],
    });

    const ownerOp = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: 'owner_sol',
      password: 'SolPassword!2026',
      role: 'proprietario',
      name: 'Carlos Proprietario',
      mustChangePassword: false,
    });
    const managerAtt = await sqliteOperationsStorage.createAttendant(kioskId, {
      name: 'Marina Gerente',
      role: 'gerente',
      pin: '5678',
      performedByOperatorId: ownerOp.id,
    });
    const supervisorAtt = await sqliteOperationsStorage.createAttendant(kioskId, {
      name: 'Paulo Supervisor',
      role: 'supervisor',
      pin: '6789',
      performedByOperatorId: ownerOp.id,
    });
    const waiterAtt = await sqliteOperationsStorage.createAttendant(kioskId, {
      name: 'Lucas Atendente',
      role: 'atendente',
      pin: '7890',
      performedByOperatorId: ownerOp.id,
    });

    await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
      kioskId,
      deviceId: 'dev_waiter_1',
      deviceLabel: 'Celular Garcom',
      attendantId: waiterAtt.id,
      attendantName: waiterAtt.name,
      createdByOperatorId: ownerOp.id,
    });
    const waiterPinAuth = await sqliteOperationsStorage.authenticateAttendantPin({
      kioskId,
      attendantId: waiterAtt.id,
      pin: '7890',
      deviceId: 'dev_waiter_1',
    });
    assert.equal(waiterPinAuth.success, true);

    const mgrPinAuth = await sqliteOperationsStorage.authenticateAttendantPin({
      kioskId,
      attendantId: managerAtt.id,
      pin: '5678',
      deviceId: 'dev_mgr_1',
    });
    assert.equal(mgrPinAuth.success, true);

    const supPinAuth = await sqliteOperationsStorage.authenticateAttendantPin({
      kioskId,
      attendantId: supervisorAtt.id,
      pin: '6789',
      deviceId: 'dev_sup_1',
    });
    assert.equal(supPinAuth.success, true);

    const ownerToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: ownerOp.id,
      name: ownerOp.name,
      role: 'proprietario',
      tokenVersion: 1,
    });
    const managerToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: managerAtt.id,
      attendantId: managerAtt.id,
      name: managerAtt.name,
      role: 'gerente',
      sessionId: mgrPinAuth.sessionId,
      deviceId: 'dev_mgr_1',
    });
    const supervisorToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: supervisorAtt.id,
      attendantId: supervisorAtt.id,
      name: supervisorAtt.name,
      role: 'supervisor',
      sessionId: supPinAuth.sessionId,
      deviceId: 'dev_sup_1',
    });
    const waiterToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: waiterAtt.id,
      attendantId: waiterAtt.id,
      name: waiterAtt.name,
      role: 'atendente',
      sessionId: waiterPinAuth.sessionId,
      deviceId: 'dev_waiter_1',
    });
    const otherKioskToken = sessionService.createOperatorToken({
      kioskId: 'outro-quiosque-99',
      operatorId: 'op-outro',
      name: 'Outro Operador',
      role: 'proprietario',
    });

    const validUpdatePayload = {
      name: 'Quiosque Sol Dourado',
      legalName: 'Sol Dourado Gastronomia Ltda',
      documentType: 'CNPJ' as const,
      documentNumber: '45.997.418/0001-53',
      beach: 'Praia da Barra',
      cep: '22620-171',
      street: 'Av. do Pepê',
      number: '500',
      neighborhood: 'Barra da Tijuca',
      complement: 'Quiosque 05',
      referencePoint: 'Posto 2',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 2493-1100',
      whatsapp: '(21) 99123-4567',
      email: 'contato@soldourado.test',
      managerName: 'Carlos Dourado',
    };

    // ------------------------------------------------------------------------
    // 2. RBAC & Validações HTTP (SQLite)
    // ------------------------------------------------------------------------
    console.log('1. Testando autenticação, RBAC e validações em PATCH /api/kiosks/:kioskId...');

    const unauthRes = await fetch(`${apiBase}/kiosks/${kioskId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validUpdatePayload),
    });
    assert.equal(unauthRes.status, 401, 'Sem token deve retornar 401');

    const waiterRes = await fetch(`${apiBase}/kiosks/${kioskId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${waiterToken}`,
        'X-Device-Id': 'dev_waiter_1',
      },
      body: JSON.stringify(validUpdatePayload),
    });
    assert.equal(waiterRes.status, 403, 'Atendente não pode editar cadastro do quiosque');

    const supRes = await fetch(`${apiBase}/kiosks/${kioskId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${supervisorToken}`,
        'X-Device-Id': 'dev_sup_1',
      },
      body: JSON.stringify(validUpdatePayload),
    });
    assert.equal(supRes.status, 403, 'Supervisor não pode editar cadastro do quiosque');

    const crossRes = await fetch(`${apiBase}/kiosks/${kioskId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${otherKioskToken}`,
      },
      body: JSON.stringify(validUpdatePayload),
    });
    assert.equal(crossRes.status, 403, 'Operador de outro quiosque não pode editar cadastro');

    const badDocRes = await fetch(`${apiBase}/kiosks/${kioskId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        ...validUpdatePayload,
        documentNumber: '11.111.111/1111-11',
      }),
    });
    assert.equal(badDocRes.status, 400, 'CNPJ inválido deve retornar 400');

    const beforeBadCheck = await sqliteOperationsStorage.getKiosk(kioskId);
    assert.equal(beforeBadCheck?.name, 'Quiosque Sol Nascente', 'Falha de validação não pode alterar banco');

    // ------------------------------------------------------------------------
    // 3. Persistência via Proprietário + Proteção de Campos Comerciais + Auditoria
    // ------------------------------------------------------------------------
    console.log('2. Testando gravação persistente (Proprietário), proteção financeira e auditoria...');

    const tamperedPayload = {
      ...validUpdatePayload,
      commissionPercentage: 0,
      monetizationModel: 'fixed',
      fixedMonthlyFee: 999,
      billingStatus: 'suspenso_inadimplencia',
      status: 'suspenso',
      totalUmbrellas: 99,
      userRole: 'atendente',
    };

    const ownerPatchRes = await fetch(`${apiBase}/kiosks/${kioskId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify(tamperedPayload),
    });
    assert.equal(ownerPatchRes.status, 200, 'Proprietário autenticado deve atualizar cadastro com 200');
    const ownerPatchJson = (await ownerPatchRes.json()) as any;
    assert.equal(ownerPatchJson.success, true);
    assert.equal(ownerPatchJson.kiosk.name, 'Quiosque Sol Dourado');
    assert.equal(ownerPatchJson.kiosk.commissionPercentage, 2, 'Comissão não pode ser alterada pela edição cadastral');
    assert.equal(ownerPatchJson.kiosk.monetizationModel, 'percentage', 'Modelo comercial deve permanecer intacto');
    assert.equal(ownerPatchJson.kiosk.status, 'ativo', 'Status do quiosque deve permanecer ativo');
    assert.equal(ownerPatchJson.kiosk.totalUmbrellas, 5, 'Total de guarda-sóis não deve mudar via endpoint de perfil');

    // Leitura posterior via GET autenticado e via storage
    const getRes = await fetch(`${apiBase}/kiosks/${kioskId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as any;
    assert.equal(getJson.kiosk.name, 'Quiosque Sol Dourado');
    assert.equal(getJson.kiosk.legalName, 'Sol Dourado Gastronomia Ltda');
    assert.equal(getJson.kiosk.documentNumber, '45.997.418/0001-53');
    assert.equal(getJson.kiosk.cep, '22620-171');
    assert.equal(getJson.kiosk.street, 'Av. do Pepê');
    assert.equal(getJson.kiosk.number, '500');
    assert.equal(getJson.kiosk.neighborhood, 'Barra da Tijuca');
    assert.equal(getJson.kiosk.complement, 'Quiosque 05');
    assert.equal(getJson.kiosk.referencePoint, 'Posto 2');
    assert.equal(getJson.kiosk.email, 'contato@soldourado.test');
    assert.equal(getJson.kiosk.whatsapp, '(21) 99123-4567');
    assert.equal(getJson.kiosk.managerName, 'Carlos Dourado');

    // Auditoria SQLite sem vazamento de PII bruto
    const sqliteAudits = await sqliteOperationsStorage.getAuditLogs(kioskId, 20);
    const profileAudit = sqliteAudits.find((a) => a.action === 'update_kiosk_profile');
    assert.ok(profileAudit, 'Deve registrar action="update_kiosk_profile" na auditoria');
    assert.equal(profileAudit.operator_id, ownerOp.id);
    assert.ok(!String(profileAudit.details).includes('contato@soldourado.test'), 'Auditoria não pode vazar e-mail bruto');
    assert.ok(!String(profileAudit.details).includes('99123-4567'), 'Auditoria não pode vazar WhatsApp bruto');
    assert.ok(!String(profileAudit.details).includes('45.997.418/0001-53'), 'Auditoria não pode vazar CNPJ bruto');
    assert.ok(String(profileAudit.details).includes('c***@soldourado.test'), 'Auditoria deve mascarar e-mail');

    // Gerente também pode editar via PUT com CPF válido
    const managerPutRes = await fetch(`${apiBase}/kiosks/${kioskId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${managerToken}`,
      },
      body: JSON.stringify({
        ...validUpdatePayload,
        name: 'Barraca do Carlos',
        legalName: 'Carlos Dourado da Silva',
        documentType: 'CPF',
        documentNumber: '52998224725',
        phone: '',
        whatsapp: '(21) 99222-3344',
      }),
    });
    assert.equal(managerPutRes.status, 403, 'Gerente não pode editar cadastro do quiosque (exclusivo proprietário)');
    const managerPutJson = (await managerPutRes.json()) as any;
    assert.equal(managerPutJson.errorMessage, 'Acesso exclusivo ao proprietário do quiosque');

    const ownerPutRes = await fetch(`${apiBase}/kiosks/${kioskId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        ...validUpdatePayload,
        name: 'Barraca do Carlos',
        legalName: 'Carlos Dourado da Silva',
        documentType: 'CPF',
        documentNumber: '52998224725',
        phone: '',
        whatsapp: '(21) 99222-3344',
      }),
    });
    assert.equal(ownerPutRes.status, 200, 'Proprietário autenticado deve atualizar cadastro via PUT');
    const afterPut = await sqliteOperationsStorage.getKiosk(kioskId);
    assert.equal(afterPut?.name, 'Barraca do Carlos');
    assert.equal(afterPut?.documentType, 'CPF');
    assert.equal(afterPut?.documentNumber, '529.982.247-25');
    assert.equal(afterPut?.phone, '');
    assert.equal(afterPut?.whatsapp, '(21) 99222-3344');

    // ------------------------------------------------------------------------
    // 4. PostgreSQL (PGlite): Persistência Transacional, Leitura Posterior e Auditoria
    // ------------------------------------------------------------------------
    console.log('3. Testando updateKioskProfile e updateTotalUmbrellas no PostgreSQL (PGlite)...');

    await runPendingMigrations(pgHandle.pool);
    const pgStorage = new PostgresOperationsStorage(pgHandle.pool);

    await pgStorage.createKiosk({
      ...createdKiosk,
      id: 'kiosk-pg-edit-1',
      code: 'KPGEDIT1',
    });

    const pgUpdated = await pgStorage.updateKioskProfile({
      kioskId: 'kiosk-pg-edit-1',
      name: 'Quiosque PG Atlântico',
      legalName: 'Atlântico Praia Comércio Ltda',
      documentType: 'CNPJ',
      documentNumber: '45997418000153',
      beach: 'Praia de Copacabana',
      cep: '22020001',
      street: 'Av. Atlântica',
      number: '1702',
      neighborhood: 'Copacabana',
      complement: 'Posto 3',
      referencePoint: 'Em frente ao Copacabana Palace',
      city: 'Rio de Janeiro',
      state: 'rj',
      phone: '(21) 2548-7070',
      whatsapp: '(21) 98888-7766',
      email: 'Atlantico@QuiosquePG.test',
      managerName: 'Fernanda Costa',
      performedByOperatorId: 'op_pg_owner',
      performedByRole: 'proprietario',
      deviceId: 'dev_pg_1',
      clientIp: '127.0.0.1',
    });

    assert.equal(pgUpdated.name, 'Quiosque PG Atlântico');
    assert.equal(pgUpdated.documentNumber, '45.997.418/0001-53');
    assert.equal(pgUpdated.cep, '22020-001');
    assert.equal(pgUpdated.state, 'RJ');
    assert.equal(pgUpdated.email, 'atlantico@quiosquepg.test');
    assert.equal(pgUpdated.commissionPercentage, 2);

    const pgReloaded = await pgStorage.getKiosk('kiosk-pg-edit-1');
    assert.ok(pgReloaded);
    assert.equal(pgReloaded.name, 'Quiosque PG Atlântico');
    assert.equal(pgReloaded.beach, 'Praia de Copacabana');
    assert.equal(pgReloaded.managerName, 'Fernanda Costa');
    assert.equal(pgReloaded.referencePoint, 'Em frente ao Copacabana Palace');

    const pgAudits = await pgStorage.getAuditLogs('kiosk-pg-edit-1', 10);
    const pgProfileAudit = pgAudits.find((a) => a.action === 'update_kiosk_profile');
    assert.ok(pgProfileAudit, 'PostgreSQL deve registrar update_kiosk_profile em attendant_audit_log');
    assert.ok(!String(pgProfileAudit.details).includes('atlantico@quiosquepg.test'));
    assert.ok(!String(pgProfileAudit.details).includes('98888-7766'));
    assert.ok(String(pgProfileAudit.details).includes('a***@quiosquepg.test'));

    const umbBefore = pgReloaded.umbrellas.find((u) => u.umbrellaNumber === 1)?.umbrellaId;
    const umbUpdate = await pgStorage.updateTotalUmbrellas({
      kioskId: 'kiosk-pg-edit-1',
      totalUmbrellas: 7,
      performedByOperatorId: 'op_pg_owner',
      performedByRole: 'proprietario',
    });
    assert.equal(umbUpdate.totalUmbrellas, 7);
    assert.equal(umbUpdate.createdCount, 2);
    assert.equal(
      umbUpdate.umbrellas.find((u) => u.umbrellaNumber === 1)?.umbrellaId,
      umbBefore,
      'Mecanismo de guarda-sóis deve preservar umbrella_id existente'
    );

    // ------------------------------------------------------------------------
    // 5. Frontend: OperationsApiClient e Renderização/Estado de Falha de API
    // ------------------------------------------------------------------------
    console.log('4. Testando OperationsApiClient e KioskRegistrationScreen (sucesso, erro e ausência de mocks)...');

    const client = new OperationsApiClient(apiBase);

    // Sem sessão local: deve falhar explicitamente com 401 sem simular sucesso
    const unauthClientRes = await client.updateKioskProfile(kioskId, validUpdatePayload);
    assert.equal(unauthClientRes.success, false);
    assert.equal(unauthClientRes.statusCode, 401);

    // Sessão de atendente: servidor rejeita 403 e cliente propaga erro sem atualizar estado
    client.setOperatorToken(kioskId, waiterToken);
    client.setOperatorSessionMeta(kioskId, {
      kioskId,
      attendantId: waiterAtt.id,
      operatorName: waiterAtt.name,
      role: 'atendente',
      authType: 'attendant_pin',
      mustChangePassword: false,
      mustChangePin: false,
    });
    const waiterClientRes = await client.updateKioskProfile(kioskId, validUpdatePayload);
    assert.equal(waiterClientRes.success, false);
    assert.equal(waiterClientRes.statusCode, 403);

    // Sessão de proprietário: persiste e retorna DTO atualizado
    client.setOperatorToken(kioskId, ownerToken);
    client.setOperatorSessionMeta(kioskId, {
      kioskId,
      operatorId: ownerOp.id,
      operatorName: ownerOp.name,
      role: 'proprietario',
      authType: 'operator_account',
      mustChangePassword: false,
      mustChangePin: false,
    });
    const okClientRes = await client.updateKioskProfile(kioskId, {
      ...validUpdatePayload,
      name: 'Quiosque Via Client',
    });
    assert.equal(okClientRes.success, true);
    assert.equal(okClientRes.data?.name, 'Quiosque Via Client');

    // UI renderiza dados reais sem fallback mockado nem toggle local de papel
    const regHtml = renderToStaticMarkup(
      React.createElement(KioskRegistrationScreen, {
        activeKiosk: {
          ...okClientRes.data!,
          managerName: 'Gestor Real Teste',
          legalName: '',
        },
      })
    );
    assert.ok(regHtml.includes('data-testid="kiosk-registration-form"'));
    assert.ok(regHtml.includes('data-testid="kiosk-reg-session-role"'));
    assert.ok(regHtml.includes('Quiosque Via Client'));
    assert.ok(regHtml.includes('Gestor Real Teste'));
    assert.equal(regHtml.includes('value="Marcelo Vasconcelos"'), false);
    assert.equal(regHtml.includes('value="Maresia Gastronomia da Orla Ltda"'), false);
    assert.equal(regHtml.includes('value="24.918.402/0001-88"'), false);

    // Contrato de código: KioskRegistrationScreen só atualiza estado em sucesso e preserva dados digitados em falha
    const regScreenSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/KioskRegistrationScreen.tsx'),
      'utf-8'
    );
    assert.ok(regScreenSrc.includes('updateKioskProfile'));
    assert.ok(regScreenSrc.includes('updateTotalUmbrellas'));
    assert.ok(regScreenSrc.includes('A gravação não foi concluída'));
    assert.equal(regScreenSrc.includes('setUserRole('), false, 'Não deve permitir troca simulada de RBAC na UI');

    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf-8');
    assert.ok(appSrc.includes('handleSaveKioskProfile'), 'App.tsx deve usar handleSaveKioskProfile persistente');

    console.log('\n✅ TODOS OS TESTES DE EDIÇÃO CADASTRAL DO QUIOSQUE PASSARAM!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pgHandle.cleanup();
    await sqliteOperationsStorage.close();
  }
}

runTests().catch((err) => {
  console.error('❌ Falha no teste de edição cadastral do quiosque:', err);
  process.exit(1);
});
