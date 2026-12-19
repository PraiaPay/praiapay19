/**
 * PRAIAPAY — Suíte de Testes: Etapa 2.1 (Backend e Segurança dos QR Codes por Guarda-Sol)
 *
 * Executa exclusivamente em banco SQLite temporário isolado (nunca altera o banco oficial):
 * 1. Garante identificador exclusivo e permanente por guarda-sol (inclusive entre comandas/ciclos).
 * 2. Verifica configuração segura do segredo HMAC somente no servidor (sem segredo fixo/improvisado).
 * 3. Garante que o token identifica quiosque e guarda-sol sem expor PII ou credenciais.
 * 4. Testa endpoint público somente de validação (/api/qr/validate):
 *    - QR válido -> 200
 *    - QR adulterado (assinatura ou payload alterado) -> 403
 *    - QR com quiosque inexistente / excluído -> 404 (e nunca cria registros automaticamente)
 *    - QR com guarda-sol inexistente / umbrellaId divergente -> 404
 *    - QR desativado ou quiosque suspenso -> 403
 *    - QR com versão incompatível (protocolo ou qrVersion rotacionada) -> 403
 * 5. Verifica que o cliente não consegue escolher/trocar quiosque ou guarda-sol após validação do QR.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

function installClientBrowserGlobals(search = '?app=cliente') {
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
}

async function runQrCodeSecurityTests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTE — ETAPA 2.1: BACKEND E SEGURANÇA DOS QR CODES (TEMP DB)');
  console.log('========================================================================\n');

  // Configura segredo HMAC exclusivo de teste somente no backend
  const testSecret = crypto.randomBytes(32).toString('hex');
  process.env.QR_TOKEN_SECRET = testSecret;

  const express = (await import('express')).default;
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage, SqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { OFFICIAL_OPERATIONS_DB_PATH } = await import('../src/server/storage/dbPaths.js');
  const { QrCodeSecurityService, qrCodeSecurityService } = await import('../src/server/qrCodeSecurityService.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { extractQrEntryContextFromUrl } = await import('../src/utils/pwaEntryContext.js');
  const { AppPraiaPayCliente } = await import('../src/apps/AppPraiaPayCliente.js');
  const { MobileUmbrellaCheckIn } = await import('../src/components/MobileUmbrellaCheckIn.js');
  const { isolatedTestDb } = await import('./helpers/isolatedTestDb.js');

  // 1. Confirma isolamento completo do banco oficial
  const activeDbPath = path.resolve((sqliteOperationsStorage as any).dbPath || '');
  assert.notEqual(
    activeDbPath,
    path.resolve(OFFICIAL_OPERATIONS_DB_PATH),
    'ERRO CRÍTICO: Teste não pode usar o banco oficial!'
  );
  assert.equal(process.env.PRAIAPAY_TEST_MODE, 'true');

  // 2. Valida política de segredo no código-fonte e em produção
  console.log('1. Validando política de segredo HMAC exclusivo do servidor...');
  const serviceSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/server/qrCodeSecurityService.ts'),
    'utf-8'
  );
  assert.equal(
    /safe_fallback|default_secret|hardcoded/i.test(serviceSource),
    false,
    'qrCodeSecurityService.ts não pode conter segredo fixo/fallback no código'
  );

  const prevNodeEnv = process.env.NODE_ENV;
  const prevQrSecret = process.env.QR_TOKEN_SECRET;
  const prevSessionSecret = process.env.BACKEND_SESSION_SECRET;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.QR_TOKEN_SECRET;
    delete process.env.BACKEND_SESSION_SECRET;
    assert.throws(
      () => new QrCodeSecurityService(),
      /FATAL_SECURITY_ERROR/,
      'Em produção sem segredo configurado deve falhar com erro fatal'
    );

    process.env.QR_TOKEN_SECRET = 'curto_demais';
    assert.throws(
      () => new QrCodeSecurityService(),
      /FATAL_SECURITY_ERROR/,
      'Segredo menor que 32 caracteres deve ser rejeitado'
    );
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevQrSecret === undefined) delete process.env.QR_TOKEN_SECRET;
    else process.env.QR_TOKEN_SECRET = prevQrSecret;
    if (prevSessionSecret === undefined) delete process.env.BACKEND_SESSION_SECRET;
    else process.env.BACKEND_SESSION_SECRET = prevSessionSecret;
  }

  // 3. Inicia servidor HTTP isolado com as rotas oficiais
  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const apiBase = `http://127.0.0.1:${port}/api`;

  try {
    // 4. Com banco vazio, valida que validação pública NUNCA cria quiosques/guarda-sóis
    console.log('2. Validando que endpoint público é somente leitura e rejeita quiosque inexistente...');
    const forgedUnknownKioskToken = qrCodeSecurityService.signUmbrellaToken({
      kioskId: 'quiosque-inexistente',
      umbrellaId: 'umb_00000000-0000-4000-8000-000000000001',
      umbrellaNumber: 1,
      qrVersion: 1,
    });

    const missingKioskRes = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: forgedUnknownKioskToken }),
    });
    assert.equal(missingKioskRes.status, 404);
    const missingKioskJson = (await missingKioskRes.json()) as any;
    assert.equal(missingKioskJson.valid, false);
    assert.equal(missingKioskJson.reasonCode, 'KIOSK_NOT_FOUND');

    const kiosksWhileEmpty = await sqliteOperationsStorage.getKiosks();
    assert.equal(kiosksWhileEmpty.length, 0, 'Endpoint de validação não pode criar quiosques');

    // 5. Cria quiosques de teste e verifica geração de umbrellaId exclusivo e permanente
    console.log('3. Validando geração e permanência do identificador exclusivo por guarda-sol...');
    const kioskId = 'quiosque-qr-teste-1';
    const createdKiosk = await sqliteOperationsStorage.createKiosk!({
      id: kioskId,
      code: 'QQR1',
      name: 'Quiosque Pedra do Leme',
      beach: 'Leme',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-1111',
      email: 'leme@praiapay.test',
      region: 'Sudeste',
      totalUmbrellas: 5,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 12,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 10,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      managerName: 'Gestor Teste',
      managerPin: '1234',
      rating: 5,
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
    assert.equal(createdKiosk.id, kioskId);

    const dbUmbrellas = await sqliteOperationsStorage.getUmbrellas(kioskId);
    assert.equal(dbUmbrellas.length, 5);
    const uniqueIds = new Set(dbUmbrellas.map((u) => u.umbrellaId));
    assert.equal(uniqueIds.size, 5, 'Cada guarda-sol deve possuir umbrellaId exclusivo');
    for (const u of dbUmbrellas) {
      assert.ok(u.umbrellaId && u.umbrellaId.startsWith('umb_'), 'umbrellaId deve ser preenchido automaticamente');
      assert.equal(u.qrVersion, 1);
      assert.equal(u.qrActive, true);
    }

    const umb1 = dbUmbrellas[0];
    const permanentIdBeforeComanda = umb1.umbrellaId!;

    // Abre e encerra comanda para garantir imutabilidade do umbrellaId
    const opened = await sqliteOperationsStorage.openComandaAtomic({
      kioskId,
      umbrellaNumber: 1,
      customerName: 'Maria da Silva',
      customerPhone: '(21) 98888-7777',
      securityCode: '7777',
      peopleCount: 2,
      limitMode: 'per_person',
      spendingLimit: 150,
      registeredDeviceId: 'dev_qr_persist_1',
    });
    assert.equal(opened.umbrellaId, permanentIdBeforeComanda, 'openComandaAtomic deve preservar umbrellaId permanente');

    await sqliteOperationsStorage.releaseUmbrella({ kioskId, umbrellaNumber: 1 });
    const afterRelease = await sqliteOperationsStorage.getUmbrella(kioskId, 1);
    assert.equal(
      afterRelease?.umbrellaId,
      permanentIdBeforeComanda,
      'releaseUmbrella deve preservar o mesmo umbrellaId permanente'
    );

    // 6. Emissão de token HMAC-SHA256 via rota autenticada e validação do formato/ausência de PII
    console.log('4. Testando emissão de token HMAC e verificação de ausência de PII/segredos...');
    const ownerOp = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: 'owner_qr_test',
      password: 'QrTestPassword!2026',
      role: 'proprietario',
      name: 'Proprietário QR',
      mustChangePassword: false,
    });
    const opToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: ownerOp.id,
      name: ownerOp.name,
      role: 'proprietario',
      tokenVersion: 1,
    });

    const issueRes = await fetch(`${apiBase}/kiosks/${kioskId}/umbrellas/1/qr-token`, {
      headers: { Authorization: `Bearer ${opToken}` },
    });
    assert.equal(issueRes.status, 200);
    const issueJson = (await issueRes.json()) as any;
    assert.equal(issueJson.success, true);
    const validToken: string = issueJson.token;
    assert.ok(validToken.startsWith('ppqr.v1.'));
    const tokenParts = validToken.split('.');
    assert.equal(tokenParts.length, 4);

    // Verifica que payload não possui PII, segredos ou credenciais
    const decodedPayload = JSON.parse(Buffer.from(tokenParts[2], 'base64url').toString('utf8'));
    assert.deepEqual(Object.keys(decodedPayload).sort(), ['kid', 'qv', 'u', 'uid', 'v']);
    assert.equal(decodedPayload.kid, kioskId);
    assert.equal(decodedPayload.uid, permanentIdBeforeComanda);
    assert.equal(decodedPayload.u, 1);
    assert.equal(decodedPayload.qv, 1);
    assert.equal(decodedPayload.v, 1);
    assert.equal(validToken.includes('Maria'), false);
    assert.equal(validToken.includes('98888'), false);
    assert.equal(validToken.includes(testSecret), false);

    // 7. Validação pública de QR válido (POST e GET)
    console.log('5. Testando endpoint público /api/qr/validate com QR válido...');
    const validPostRes = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: validToken }),
    });
    assert.equal(validPostRes.status, 200);
    const validPostJson = (await validPostRes.json()) as any;
    assert.equal(validPostJson.success, true);
    assert.equal(validPostJson.valid, true);
    assert.equal(validPostJson.kiosk.id, kioskId);
    assert.equal(validPostJson.kiosk.name, 'Quiosque Pedra do Leme');
    assert.equal(validPostJson.umbrella.umbrellaId, permanentIdBeforeComanda);
    assert.equal(validPostJson.umbrella.umbrellaNumber, 1);
    assert.equal(validPostJson.umbrella.qrVersion, 1);
    assert.equal(validPostJson.umbrella.qrActive, true);
    assert.equal((validPostJson.umbrella as any).customerPhone, undefined);
    assert.equal((validPostJson.umbrella as any).securityCode, undefined);

    const validGetRes = await fetch(`${apiBase}/qr/validate?token=${encodeURIComponent(validToken)}`);
    assert.equal(validGetRes.status, 200);

    // Verifica compatibilidade do extrator de URL para tokens longos
    const extractedFromUrl = extractQrEntryContextFromUrl(`?app=cliente&qr=${encodeURIComponent(validToken)}`, '/');
    assert.equal(extractedFromUrl?.qrToken, validToken);

    // 8. Rejeição de QR Code adulterado (assinatura e payload) e malformado
    console.log('6. Testando rejeição de tokens adulterados, malformados e versão incompatível...');
    const flippedLastChar = validToken.endsWith('a') ? 'b' : 'a';
    const tamperedSigToken = `${validToken.slice(0, -1)}${flippedLastChar}`;
    const tamperedSigRes = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: tamperedSigToken }),
    });
    assert.equal(tamperedSigRes.status, 403);
    assert.equal(((await tamperedSigRes.json()) as any).reasonCode, 'INVALID_SIGNATURE');

    const alteredPayloadObj = { ...decodedPayload, u: 2 };
    const alteredPayloadB64 = Buffer.from(JSON.stringify(alteredPayloadObj), 'utf8').toString('base64url');
    const tamperedPayloadToken = `ppqr.v1.${alteredPayloadB64}.${tokenParts[3]}`;
    const tamperedPayloadRes = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: tamperedPayloadToken }),
    });
    assert.equal(tamperedPayloadRes.status, 403);
    assert.equal(((await tamperedPayloadRes.json()) as any).reasonCode, 'INVALID_SIGNATURE');

    const malformedRes = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'token-invalido-qualquer' }),
    });
    assert.equal(malformedRes.status, 400);
    assert.equal(((await malformedRes.json()) as any).reasonCode, 'MALFORMED_TOKEN');

    const incompatProtocolToken = `ppqr.v99.${tokenParts[2]}.${tokenParts[3]}`;
    const incompatProtocolRes = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: incompatProtocolToken }),
    });
    assert.equal(incompatProtocolRes.status, 403);
    assert.equal(((await incompatProtocolRes.json()) as any).reasonCode, 'INCOMPATIBLE_VERSION');

    // 9. Rejeição de guarda-sol inexistente / umbrellaId divergente
    console.log('7. Testando rejeição de guarda-sol inexistente e umbrellaId divergente...');
    const nonexistentUmbToken = qrCodeSecurityService.signUmbrellaToken({
      kioskId,
      umbrellaId: 'umb_nao_existe_999',
      umbrellaNumber: 99,
      qrVersion: 1,
    });
    const nonexistentUmbRes = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: nonexistentUmbToken }),
    });
    assert.equal(nonexistentUmbRes.status, 404);
    assert.equal(((await nonexistentUmbRes.json()) as any).reasonCode, 'UMBRELLA_NOT_FOUND');

    // 10. Desativação e rotação de versão do QR Code no backend
    console.log('8. Testando rejeição de QR Code desativado e rotação de versão...');
    const deactivateRes = await fetch(`${apiBase}/kiosks/${kioskId}/umbrellas/1/qr-security`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opToken}`,
      },
      body: JSON.stringify({ qrActive: false }),
    });
    assert.equal(deactivateRes.status, 200);

    const deactivatedCheck = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: validToken }),
    });
    assert.equal(deactivatedCheck.status, 403);
    assert.equal(((await deactivatedCheck.json()) as any).reasonCode, 'QR_DEACTIVATED');

    // Reativa e rotaciona versão para v2
    const rotateRes = await fetch(`${apiBase}/kiosks/${kioskId}/umbrellas/1/qr-security`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opToken}`,
      },
      body: JSON.stringify({ qrActive: true, rotateVersion: true }),
    });
    assert.equal(rotateRes.status, 200);
    const rotateJson = (await rotateRes.json()) as any;
    assert.equal(rotateJson.qrVersion, 2);
    assert.equal(rotateJson.umbrellaId, permanentIdBeforeComanda, 'Rotação de versão preserva umbrellaId permanente');

    // Token antigo v1 agora deve ser rejeitado por versão incompatível
    const staleVersionRes = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: validToken }),
    });
    assert.equal(staleVersionRes.status, 403);
    assert.equal(((await staleVersionRes.json()) as any).reasonCode, 'INCOMPATIBLE_VERSION');

    // Novo token v2 é aceito com HTTP 200
    const v2CheckRes = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rotateJson.token }),
    });
    assert.equal(v2CheckRes.status, 200);
    assert.equal(((await v2CheckRes.json()) as any).umbrella.qrVersion, 2);

    // 11. Quiosque suspenso e quiosque excluído
    console.log('9. Testando rejeição de quiosque suspenso e quiosque removido...');
    (sqliteOperationsStorage as any).db
      .prepare("UPDATE kiosks SET status = 'suspenso' WHERE id = ?")
      .run(kioskId);
    const suspendedRes = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rotateJson.token }),
    });
    assert.equal(suspendedRes.status, 403);
    assert.equal(((await suspendedRes.json()) as any).reasonCode, 'KIOSK_INACTIVE');

    (sqliteOperationsStorage as any).db
      .prepare("UPDATE kiosks SET status = 'ativo', deleted_at = ? WHERE id = ?")
      .run(Date.now(), kioskId);
    const deletedRes = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rotateJson.token }),
    });
    assert.equal(deletedRes.status, 404);
    assert.equal(((await deletedRes.json()) as any).reasonCode, 'KIOSK_NOT_FOUND');

    // 12. Migração de banco SQLite legado sem colunas umbrella_id/qr_version/qr_active
    console.log('10. Testando backfill automático em banco SQLite legado...');
    const legacyDbPath = isolatedTestDb.createTempDbPath('legacy_qr_migration.sqlite');
    const { DatabaseSync } = await import('node:sqlite');
    const legacyRaw = new DatabaseSync(legacyDbPath);
    legacyRaw.exec(`
      CREATE TABLE kiosks (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        beach TEXT NOT NULL,
        city TEXT NOT NULL,
        state TEXT NOT NULL,
        phone TEXT NOT NULL,
        region TEXT NOT NULL,
        total_umbrellas INTEGER NOT NULL,
        manager_name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE umbrellas (
        kiosk_id TEXT NOT NULL,
        umbrella_number INTEGER NOT NULL,
        qr_code_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Livre',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (kiosk_id, umbrella_number)
      );
      INSERT INTO kiosks (id, code, name, beach, city, state, phone, region, total_umbrellas, manager_name, created_at, updated_at)
      VALUES ('k-legacy', 'QLG', 'Quiosque Legado', 'Ipanema', 'Rio de Janeiro', 'RJ', '21999990000', 'Sudeste', 2, 'Ana', 1, 1);
      INSERT INTO umbrellas (kiosk_id, umbrella_number, qr_code_hash, status, updated_at)
      VALUES ('k-legacy', 1, 'HASH-1', 'Livre', 1), ('k-legacy', 2, 'HASH-2', 'Livre', 1);
    `);
    legacyRaw.close();

    const migratedStorage = new SqliteOperationsStorage(legacyDbPath);
    const legacyUmbrellas = await migratedStorage.getUmbrellas('k-legacy');
    assert.equal(legacyUmbrellas.length, 2);
    assert.ok(legacyUmbrellas[0].umbrellaId?.startsWith('umb_'));
    assert.ok(legacyUmbrellas[1].umbrellaId?.startsWith('umb_'));
    assert.notEqual(legacyUmbrellas[0].umbrellaId, legacyUmbrellas[1].umbrellaId);
    assert.equal(legacyUmbrellas[0].qrVersion, 1);
    assert.equal(legacyUmbrellas[0].qrActive, true);
    await migratedStorage.close();

    // 13. Bloqueio de escolha/alteração manual de quiosque e guarda-sol no App Cliente após validação
    console.log('11. Testando bloqueio de seleção manual na UI Cliente após validação do QR...');
    installClientBrowserGlobals(`?app=cliente&qr=${encodeURIComponent(rotateJson.token)}`);

    const lockedKiosk = {
      ...createdKiosk,
      umbrellas: dbUmbrellas,
    };
    const lockInfo = {
      token: rotateJson.token,
      kioskId: lockedKiosk.id,
      kioskName: lockedKiosk.name,
      umbrellaId: permanentIdBeforeComanda,
      umbrellaNumber: 1,
      qrVersion: 2,
    };

    const lockedCheckInHtml = renderToStaticMarkup(
      React.createElement(MobileUmbrellaCheckIn, {
        kiosk: lockedKiosk,
        kiosks: [lockedKiosk],
        activeUmbrella: dbUmbrellas[0],
        validatedQrLock: lockInfo,
        currentDeviceId: 'dev_client_test',
        onUpdateUmbrella: () => {},
        onConfirmByKiosk: () => {},
        onNavigateToMenu: () => {},
      })
    );
    assert.ok(
      lockedCheckInHtml.includes('qr-locked-context-badge'),
      'Deve exibir selo de vínculo validado pelo QR Code'
    );
    assert.ok(
      lockedCheckInHtml.includes('Abrir Comanda · Guarda-Sol #1'),
      'Deve direcionar apenas para o guarda-sol validado'
    );
    assert.equal(
      lockedCheckInHtml.includes('Simular leitura de QR Code'),
      false,
      'Não deve permitir seleção/simulação manual quando QR já foi validado'
    );
    assert.equal(
      lockedCheckInHtml.includes('Trocar Guarda-Sol'),
      false,
      'Não deve permitir trocar guarda-sol após validação do QR'
    );

    const rejectedClientHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: null,
        kiosks: [],
        activeUmbrella: null,
        currentDeviceId: 'dev_client_test',
        deviceMode: 'iphone',
        onUpdateUmbrella: () => {},
        onPlaceOrder: () => {},
        requireInstalledPwa: true,
        isStandalonePwa: true,
        qrValidationError: 'QR Code adulterado ou assinatura criptográfica inválida.',
      })
    );
    assert.ok(
      rejectedClientHtml.includes('qr-validation-error-banner'),
      'App Cliente deve exibir alerta claro quando QR for rejeitado'
    );
    assert.ok(
      rejectedClientHtml.includes('QR Code adulterado'),
      'App Cliente deve mostrar motivo da rejeição do QR'
    );

    console.log('\n✅ TODOS OS TESTES DA ETAPA 2.1 (QR CODE BACKEND & SEGURANÇA) PASSARAM!\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sqliteOperationsStorage.close();
  }
}

runQrCodeSecurityTests().catch((err) => {
  console.error('\n❌ FALHA NOS TESTES DE QR CODE:', err);
  process.exit(1);
});
