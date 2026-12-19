/**
 * PRAIAPAY — SUÍTE COMPLETA DE TESTES AUTOMATIZADOS
 * TROCA OBRIGATÓRIA DA SENHA INICIAL DO OPERADOR (ETAPA 6 — 18 CENÁRIOS + PARIDADE POSTGRESQL)
 *
 * Valida em banco temporário isolado (sem tocar no banco operacional):
 * 1. Aprovação de quiosque com senha temporária scrypt e must_change_password = 1 / token_version = 1.
 * 2. Login inicial do proprietário retornando mustChangePassword = true.
 * 3. Bloqueio das rotas protegidas por requireOperatorAuth.
 * 4. Bloqueio das rotas protegidas por resolveAuthContext (rotas híbridas).
 * 5. Bloqueio de acesso por PIN (pin-login e tokens de PIN) enquanto a senha do proprietário estiver pendente.
 * 6. Rejeição de senha atual incorreta e lockout temporário após 5 tentativas falhas.
 * 7. Rejeição de senha fraca.
 * 8. Rejeição de reutilização da senha anterior.
 * 9. Troca de senha bem-sucedida com novo sal scrypt, must_change_password = 0 e incremento de token_version.
 * 10. Invalidação imediata do token antigo (HTTP 401).
 * 11. Funcionamento do novo token retornado na troca.
 * 12. Login futuro com a nova senha (mustChangePassword = false).
 * 13. Rejeição da senha inicial antiga após a troca.
 * 14. Independência e manutenção da troca obrigatória do PIN inicial do gestor (must_change_pin).
 * 15. Preservação das contas antigas (migração incremental idempotente com must_change_password = 0).
 * 16. Preservação dos operadores cadastrados manualmente (must_change_password = 0).
 * 17. Bloqueio de chamadas HTTP diretas tentando contornar a interface + distinção de status no OperationsApiClient.
 * 18. Ausência absoluta de senhas e hashes nos logs e auditorias + Paridade PostgreSQL e preservação do banco operacional.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';

const testDbFilename = `test_operator_must_change_pwd_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPathGlobal = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPathGlobal;
process.env.STORAGE_DRIVER = 'sqlite';

const operationalDbPath = path.resolve(process.cwd(), '.data', 'praiapay_operations.sqlite');
const operationalWalPath = path.resolve(process.cwd(), '.data', 'praiapay_operations.sqlite-wal');
const opStatBefore = fs.existsSync(operationalDbPath) ? fs.statSync(operationalDbPath) : null;
const opWalStatBefore = fs.existsSync(operationalWalPath) ? fs.statSync(operationalWalPath) : null;

async function runTests() {
  console.log('\n====================================================================');
  console.log('PRAIAPAY — TESTES DA TROCA OBRIGATÓRIA DA SENHA INICIAL DO OPERADOR');
  console.log('====================================================================\n');

  const { sqliteOperationsStorage, SqliteOperationsStorage } = await import(
    '../src/server/storage/SqliteOperationsStorage.js'
  );
  const { PostgresOperationsStorage } = await import(
    '../src/server/storage/PostgresOperationsStorage.js'
  );
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { OperationsApiClient } = await import('../src/services/operationsApiClient.js');

  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}/api`;
  const adminUrl = `${baseUrl}/admin`;

  const testDbPath = testDbPathGlobal;
  const legacyDbPath = path.resolve(
    process.cwd(),
    '.data',
    `test_legacy_operator_migration_${Date.now()}.sqlite`
  );

  // Captura de console para garantir ausência de vazamento de senhas ou hashes
  const capturedLogs: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origErr = console.error;

  async function apiJson(
    endpoint: string,
    opts: { method?: string; token?: string; headers?: Record<string, string>; body?: any } = {}
  ) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    };
    if (opts.token) {
      headers['Authorization'] = `Bearer ${opts.token}`;
    }
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  try {
    // Cria administrador para aprovar quiosque
    await sqliteOperationsStorage.createAdminUser({
      email: 'superadmin.pwd@praiapay.com',
      name: 'SuperAdmin Segurança',
      password: 'Admin@StrongPassword2026!',
      role: 'superadmin',
    });
    const adminLoginRes = await fetch(`${adminUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'superadmin.pwd@praiapay.com',
        password: 'Admin@StrongPassword2026!',
      }),
    });
    const adminLoginJson = await adminLoginRes.json();
    assert.strictEqual(adminLoginRes.status, 200);
    const adminToken = (adminLoginJson.token || adminLoginJson.adminToken) as string;

    // ========================================================================
    // 1. Aprovação de quiosque com senha temporária e flag pendente
    // ========================================================================
    const onboardingReq = await sqliteOperationsStorage.createOnboardingRequest({
      kioskName: 'Quiosque Sol Nascente',
      legalName: 'Sol Nascente Praia LTDA',
      documentType: 'CNPJ',
      documentNumber: '12345678000195',
      beach: 'Praia do Forte',
      city: 'Cabo Frio',
      state: 'RJ',
      region: 'Sudeste',
      phone: '22999887766',
      email: 'contato@solnascente.com.br',
      managerName: 'Carlos Proprietário',
      requestedUmbrellas: 12,
    });

    const approveRes = await fetch(`${adminUrl}/onboarding/requests/${onboardingReq.id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ notes: 'Documentação validada.' }),
    });
    const approveData = await approveRes.json();
    assert.strictEqual(approveRes.status, 200, 'Aprovação administrativa deve retornar 200');

    const kioskId = approveData.kiosk.id as string;
    const ownerUsername = approveData.operatorCredentials.username as string;
    const initialTempPassword = approveData.operatorCredentials.generatedPassword as string;
    const initialManagerPin = approveData.operatorCredentials.initialManagerPin as string;

    assert.ok(ownerUsername && initialTempPassword && initialManagerPin, 'Credenciais iniciais devem ser geradas');
    assert.ok(initialTempPassword.length >= 12, 'Senha temporária gerada criptograficamente deve ser forte');

    const rawDb = (sqliteOperationsStorage as any).db as DatabaseSync;
    const ownerRowBefore = rawDb
      .prepare('SELECT * FROM operator_accounts WHERE kiosk_id = ? AND username = ?')
      .get(kioskId, ownerUsername) as any;

    assert.ok(ownerRowBefore, 'Conta de proprietário deve existir em operator_accounts');
    assert.strictEqual(Number(ownerRowBefore.must_change_password), 1, 'must_change_password deve ser 1 após aprovação');
    assert.strictEqual(Number(ownerRowBefore.token_version), 1, 'token_version deve iniciar em 1');
    assert.notStrictEqual(ownerRowBefore.password_hash, initialTempPassword, 'Nunca armazenar senha em texto puro');
    assert.strictEqual(ownerRowBefore.password_hash.split(':').length, 2, 'Deve armazenar hash scrypt com sal individual');
    const [initialSalt] = String(ownerRowBefore.password_hash).split(':');
    assert.strictEqual(initialSalt.length, 32, 'Sal individual deve ter 16 bytes (32 hex chars)');
    origLog('✅ Cenário 1 aprovado: Aprovação cria proprietário com scrypt + sal, must_change_password = 1 e token_version = 1.');

    // ========================================================================
    // 2. Login inicial do proprietário
    // ========================================================================
    const initialLogin = await apiJson('/auth/operator/session', {
      method: 'POST',
      body: { username: ownerUsername, password: initialTempPassword, kioskId },
    });
    assert.strictEqual(initialLogin.status, 200, 'Login inicial do proprietário deve ser permitido');
    assert.strictEqual(initialLogin.data.success, true);
    assert.strictEqual(initialLogin.data.mustChangePassword, true, 'Deve sinalizar mustChangePassword = true');
    assert.strictEqual(initialLogin.data.role, 'proprietario');
    const initialOwnerToken = initialLogin.data.operatorToken as string;
    const decodedInitial = sessionService.verifyOperatorToken(initialOwnerToken);
    assert.strictEqual(decodedInitial.isValid, true);
    assert.strictEqual(decodedInitial.payload?.tokenVersion, 1, 'Token deve carregar tokenVersion = 1');
    origLog('✅ Cenário 2 aprovado: Login inicial do proprietário retorna mustChangePassword = true e tokenVersion = 1.');

    // ========================================================================
    // 3. Bloqueio das rotas protegidas por requireOperatorAuth
    // ========================================================================
    const blockedProtectedRoutes: Array<{ method: string; path: string; body?: any }> = [
      { method: 'GET', path: `/kiosks/${kioskId}/umbrellas` },
      { method: 'GET', path: `/kiosks/${kioskId}/attendants` },
      { method: 'POST', path: `/kiosks/${kioskId}/menu`, body: { name: 'Água', category: 'Bebidas', price: 8 } },
      {
        method: 'POST',
        path: '/operators',
        body: { kioskId, username: 'gerente_bloqueado', password: 'Strong@Password123!', role: 'gerente', name: 'Gerente' },
      },
    ];

    for (const route of blockedProtectedRoutes) {
      const res = await apiJson(route.path, {
        method: route.method,
        token: initialOwnerToken,
        body: route.body,
      });
      assert.strictEqual(res.status, 403, `Rota ${route.method} ${route.path} deve retornar 403 antes da troca`);
      assert.strictEqual(res.data.mustChangePassword, true, `Rota ${route.path} deve retornar mustChangePassword = true`);
    }
    origLog('✅ Cenário 3 aprovado: Rotas protegidas por requireOperatorAuth bloqueadas com HTTP 403 (mustChangePassword: true).');

    // ========================================================================
    // 4. Bloqueio das rotas protegidas por resolveAuthContext (híbridas)
    // ========================================================================
    const blockedHybridRoutes: Array<{ method: string; path: string; body?: any }> = [
      { method: 'GET', path: `/kiosks/${kioskId}` },
      { method: 'GET', path: `/kiosks/${kioskId}/umbrellas/1` },
      { method: 'GET', path: `/orders?kioskId=${encodeURIComponent(kioskId)}` },
      { method: 'POST', path: '/orders', body: { kioskId, umbrellaNumber: 1, menuItemId: 'x', quantity: 1 } },
      {
        method: 'POST',
        path: '/comandas/request-closing',
        body: { kioskId, umbrellaNumber: 1, peopleCount: 2, tipIncluded: true, paymentMethod: 'card_100' },
      },
      { method: 'POST', path: '/comandas/cancel-closing', body: { kioskId, umbrellaNumber: 1 } },
    ];

    for (const route of blockedHybridRoutes) {
      const res = await apiJson(route.path, {
        method: route.method,
        token: initialOwnerToken,
        body: route.body,
      });
      assert.strictEqual(res.status, 403, `Rota híbrida ${route.method} ${route.path} deve retornar 403 para operador pendente`);
      assert.strictEqual(res.data.mustChangePassword, true, `Rota híbrida ${route.path} deve expor mustChangePassword = true`);
    }

    // Visitante público sem token continua podendo ver cardápio público sanitizado
    const publicKioskRes = await apiJson(`/kiosks/${kioskId}`);
    assert.strictEqual(publicKioskRes.status, 200, 'Consulta pública sem token de operador permanece funcional para clientes');
    assert.strictEqual((publicKioskRes.data.kiosk as any).orders, undefined, 'DTO público permanece sanitizado');
    origLog('✅ Cenário 4 aprovado: Rotas híbridas com resolveAuthContext bloqueadas para operador pendente sem afetar clientes públicos.');

    // ========================================================================
    // 5. Bloqueio de acesso por PIN enquanto a senha do proprietário estiver pendente
    // ========================================================================
    const pinLoginBlocked = await apiJson(`/kiosks/${kioskId}/attendants/pin-login`, {
      method: 'POST',
      body: { pin: initialManagerPin, deviceId: 'dev-kiosk-1' },
    });
    assert.strictEqual(pinLoginBlocked.status, 403, 'Login por PIN deve ser bloqueado enquanto must_change_password = 1');
    assert.strictEqual(pinLoginBlocked.data.mustChangePassword, true);

    // Mesmo que exista um token de PIN assinado previamente, qualquer operação ou troca de PIN deve ser bloqueada
    const attendants = await sqliteOperationsStorage.getAttendants(kioskId);
    const managerAttendant = attendants.find((a) => a.role === 'gerente')!;
    assert.ok(managerAttendant);

    const activePinSessionId = `sess_bypass_${Date.now()}`;
    rawDb
      .prepare(
        `INSERT INTO attendant_device_sessions (session_id, kiosk_id, attendant_id, device_id, created_at, last_active_at, revoked)
         VALUES (?, ?, ?, 'dev-kiosk-1', ?, ?, 0)`
      )
      .run(activePinSessionId, kioskId, managerAttendant.id, Date.now(), Date.now());

    const forgedPreExistingPinToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: managerAttendant.id,
      attendantId: managerAttendant.id,
      sessionId: activePinSessionId,
      role: 'gerente',
      deviceId: 'dev-kiosk-1',
    });

    const pinBypassUmbrellas = await apiJson(`/kiosks/${kioskId}/umbrellas`, {
      token: forgedPreExistingPinToken,
    });
    assert.strictEqual(pinBypassUmbrellas.status, 403);
    assert.strictEqual(pinBypassUmbrellas.data.mustChangePassword, true);

    const pinBypassOrders = await apiJson(`/orders?kioskId=${encodeURIComponent(kioskId)}`, {
      token: forgedPreExistingPinToken,
    });
    assert.strictEqual(pinBypassOrders.status, 403);
    assert.strictEqual(pinBypassOrders.data.mustChangePassword, true);

    const pinBypassChangePin = await apiJson(
      `/kiosks/${kioskId}/attendants/${managerAttendant.id}/change-pin`,
      {
        method: 'POST',
        token: forgedPreExistingPinToken,
        body: { currentPin: initialManagerPin, newPin: '654321' },
      }
    );
    assert.strictEqual(pinBypassChangePin.status, 403, 'Nem mesmo /change-pin pode contornar must_change_password = 1');
    assert.strictEqual(pinBypassChangePin.data.mustChangePassword, true);
    origLog('✅ Cenário 5 aprovado: Acesso por PIN (login e tokens pré-existentes) 100% bloqueado enquanto senha do proprietário estiver pendente.');

    // ========================================================================
    // 6. Rejeição de senha atual incorreta + bloqueio temporário por força bruta
    // ========================================================================
    const wrongCurrentRes = await apiJson('/auth/operator/change-password', {
      method: 'POST',
      token: initialOwnerToken,
      body: {
        currentPassword: 'SenhaErrada@12345',
        newPassword: 'Nova@SenhaDefinitiva2026!',
      },
    });
    assert.strictEqual(wrongCurrentRes.status, 400);
    assert.ok(wrongCurrentRes.data.errorMessage.includes('incorreta'));

    // Valida lockout após 5 tentativas falhas em conta dedicada de teste
    const lockoutOp = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: 'op_lockout_test',
      password: 'Lockout@InitPassword2026!',
      role: 'gerente',
      name: 'Operador Lockout',
      mustChangePassword: true,
    });
    const lockoutToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: lockoutOp.id,
      role: 'gerente',
      tokenVersion: 1,
    });
    for (let attempt = 1; attempt <= 4; attempt++) {
      const failAttempt = await apiJson('/auth/operator/change-password', {
        method: 'POST',
        token: lockoutToken,
        body: { currentPassword: 'Wrong@Password999', newPassword: 'Valid@NewPassword2026!' },
      });
      assert.strictEqual(failAttempt.status, 400);
    }
    const fifthAttempt = await apiJson('/auth/operator/change-password', {
      method: 'POST',
      token: lockoutToken,
      body: { currentPassword: 'Wrong@Password999', newPassword: 'Valid@NewPassword2026!' },
    });
    assert.strictEqual(fifthAttempt.status, 403, '5ª falha consecutiva na troca de senha deve bloquear a conta (403)');
    assert.strictEqual(fifthAttempt.data.locked, true);
    origLog('✅ Cenário 6 aprovado: Senha atual incorreta rejeitada e bloqueio temporário ativado após 5 tentativas.');

    // ========================================================================
    // 7. Rejeição de senha fraca
    // ========================================================================
    const weakPasswords = ['curta1@A', 'semmaiuscula@12345', 'SEMMINUSCULA@12345', 'SemNumero@ Forte', 'SemEspecial12345'];
    for (const weak of weakPasswords) {
      const weakRes = await apiJson('/auth/operator/change-password', {
        method: 'POST',
        token: initialOwnerToken,
        body: {
          currentPassword: initialTempPassword,
          newPassword: weak,
        },
      });
      assert.strictEqual(weakRes.status, 400, `Senha fraca "${weak}" deve ser rejeitada`);
    }
    origLog('✅ Cenário 7 aprovado: Política de senha forte validada rigorosamente.');

    // ========================================================================
    // 8. Rejeição de reutilização da senha anterior
    // ========================================================================
    const reuseRes = await apiJson('/auth/operator/change-password', {
      method: 'POST',
      token: initialOwnerToken,
      body: {
        currentPassword: initialTempPassword,
        newPassword: initialTempPassword,
      },
    });
    assert.strictEqual(reuseRes.status, 400, 'Reutilização da senha anterior deve retornar HTTP 400');
    assert.ok(reuseRes.data.errorMessage.includes('diferente'));
    origLog('✅ Cenário 8 aprovado: Reutilização da senha inicial bloqueada.');

    // ========================================================================
    // 9. Troca bem-sucedida
    // ========================================================================
    const newOwnerPassword = 'SolNascente@Forte2026#Owner';
    console.log = (...args) => capturedLogs.push(args.map(String).join(' '));
    console.warn = (...args) => capturedLogs.push(args.map(String).join(' '));
    console.error = (...args) => capturedLogs.push(args.map(String).join(' '));

    const changeSuccess = await apiJson('/auth/operator/change-password', {
      method: 'POST',
      token: initialOwnerToken,
      body: {
        currentPassword: initialTempPassword,
        newPassword: newOwnerPassword,
      },
    });

    console.log = origLog;
    console.warn = origWarn;
    console.error = origErr;

    assert.strictEqual(changeSuccess.status, 200, 'Troca válida deve retornar 200');
    assert.strictEqual(changeSuccess.data.success, true);
    assert.strictEqual(changeSuccess.data.mustChangePassword, false);
    const updatedOwnerToken = changeSuccess.data.operatorToken as string;
    assert.ok(updatedOwnerToken && updatedOwnerToken !== initialOwnerToken, 'Deve emitir novo operatorToken');

    const ownerRowAfter = rawDb
      .prepare('SELECT * FROM operator_accounts WHERE id = ?')
      .get(ownerRowBefore.id) as any;
    assert.strictEqual(Number(ownerRowAfter.must_change_password), 0, 'must_change_password deve passar a 0');
    assert.strictEqual(Number(ownerRowAfter.token_version), 2, 'token_version deve incrementar para 2');
    assert.notStrictEqual(ownerRowAfter.password_hash, ownerRowBefore.password_hash, 'Novo hash scrypt gerado');
    const [newSalt] = String(ownerRowAfter.password_hash).split(':');
    assert.notStrictEqual(newSalt, initialSalt, 'Novo sal aleatório individual gerado');
    origLog('✅ Cenário 9 aprovado: Troca concluída com novo sal scrypt, must_change_password = 0 e token_version = 2.');

    // ========================================================================
    // 10. Invalidação do token antigo
    // ========================================================================
    const staleOnProtected = await apiJson(`/kiosks/${kioskId}/umbrellas`, {
      token: initialOwnerToken,
    });
    assert.strictEqual(staleOnProtected.status, 401, 'Token antigo deve ser rejeitado com 401 em requireOperatorAuth');

    const staleOnHybrid = await apiJson(`/kiosks/${kioskId}`, {
      token: initialOwnerToken,
    });
    assert.strictEqual(staleOnHybrid.status, 401, 'Token antigo deve ser rejeitado com 401 em resolveAuthContext');

    const staleOnChangePwd = await apiJson('/auth/operator/change-password', {
      method: 'POST',
      token: initialOwnerToken,
      body: { currentPassword: newOwnerPassword, newPassword: 'Outra@SenhaForte2026!' },
    });
    assert.strictEqual(staleOnChangePwd.status, 401, 'Token antigo não pode reutilizar change-password');
    origLog('✅ Cenário 10 aprovado: Token antigo imediatamente invalidado (HTTP 401) em todas as rotas.');

    // ========================================================================
    // 11. Funcionamento do novo token
    // ========================================================================
    const decodedUpdated = sessionService.verifyOperatorToken(updatedOwnerToken);
    assert.strictEqual(decodedUpdated.isValid, true);
    assert.strictEqual(decodedUpdated.payload?.tokenVersion, 2);

    const adminKioskProfileRes = await apiJson(`/kiosks/${kioskId}`, {
      token: updatedOwnerToken,
    });
    assert.strictEqual(adminKioskProfileRes.status, 200, 'Novo token deve funcionar imediatamente em GET /kiosks/:kioskId');
    assert.ok(Array.isArray(adminKioskProfileRes.data.kiosk.umbrellas), 'Deve retornar perfil administrativo completo');
    origLog('✅ Cenário 11 aprovado: Novo token autentica o proprietário com tokenVersion = 2.');

    // ========================================================================
    // 12. Login futuro com a nova senha
    // ========================================================================
    const futureLogin = await apiJson('/auth/operator/session', {
      method: 'POST',
      body: { username: ownerUsername, password: newOwnerPassword, kioskId },
    });
    assert.strictEqual(futureLogin.status, 200);
    assert.strictEqual(futureLogin.data.mustChangePassword, false, 'Logins futuros retornam mustChangePassword = false');
    origLog('✅ Cenário 12 aprovado: Login futuro com a nova senha concluído sem exigência de nova troca.');

    // ========================================================================
    // 13. Rejeição da senha inicial antiga
    // ========================================================================
    const oldPassLogin = await apiJson('/auth/operator/session', {
      method: 'POST',
      body: { username: ownerUsername, password: initialTempPassword, kioskId },
    });
    assert.strictEqual(oldPassLogin.status, 401, 'Senha inicial antiga deve ser rejeitada com 401');
    origLog('✅ Cenário 13 aprovado: Senha temporária antiga definitivamente rejeitada.');

    // ========================================================================
    // 14. Troca obrigatória do PIN do gestor (independente e preservada)
    // ========================================================================
    // Como o gestor ainda está com must_change_pin = 1, rotas operacionais de requireOperatorAuth exigem troca do PIN
    const stillNeedsPin = await apiJson(`/kiosks/${kioskId}/umbrellas`, {
      token: updatedOwnerToken,
    });
    assert.strictEqual(stillNeedsPin.status, 403, 'Deve manter a exigência independente de mustChangePin = true');
    assert.strictEqual(stillNeedsPin.data.mustChangePin, true);

    // Agora que a senha do proprietário foi trocada, o gestor consegue fazer login por PIN e trocar seu PIN
    const mgrPinLogin = await apiJson(`/kiosks/${kioskId}/attendants/pin-login`, {
      method: 'POST',
      body: { pin: initialManagerPin, deviceId: 'dev-kiosk-1' },
    });
    assert.strictEqual(mgrPinLogin.status, 200, 'Login por PIN do gestor liberado após troca de senha do proprietário');
    assert.strictEqual(mgrPinLogin.data.mustChangePin, true);
    const mgrPinToken = mgrPinLogin.data.operatorToken as string;

    const mgrChangePin = await apiJson(
      `/kiosks/${kioskId}/attendants/${managerAttendant.id}/change-pin`,
      {
        method: 'POST',
        token: mgrPinToken,
        body: { currentPin: initialManagerPin, newPin: '842691' },
      }
    );
    assert.strictEqual(mgrChangePin.status, 200, 'Gestor deve concluir a troca obrigatória do próprio PIN');

    // Agora tanto o token do proprietário quanto o token do gestor acessam normalmente todas as rotas operacionais
    const ownerUmbrellasAfterPin = await apiJson(`/kiosks/${kioskId}/umbrellas`, {
      token: updatedOwnerToken,
    });
    assert.strictEqual(ownerUmbrellasAfterPin.status, 200);

    const mgrUmbrellasAfterPin = await apiJson(`/kiosks/${kioskId}/umbrellas`, {
      token: mgrPinToken,
    });
    assert.strictEqual(mgrUmbrellasAfterPin.status, 200);
    origLog('✅ Cenário 14 aprovado: Troca obrigatória do PIN do gestor mantida de forma independente e concluída com sucesso.');

    // ========================================================================
    // 15. Preservação das contas antigas (migração incremental SQLite)
    // ========================================================================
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
        total_umbrellas INTEGER NOT NULL DEFAULT 10,
        occupied_umbrellas INTEGER NOT NULL DEFAULT 0,
        active_orders_count INTEGER NOT NULL DEFAULT 0,
        avg_wait_minutes INTEGER NOT NULL DEFAULT 15,
        monthly_revenue REAL NOT NULL DEFAULT 0,
        monthly_growth_percent REAL NOT NULL DEFAULT 0,
        target_growth_percent REAL NOT NULL DEFAULT 20,
        monetization_model TEXT NOT NULL DEFAULT 'percentage',
        fixed_monthly_fee REAL NOT NULL DEFAULT 0,
        commission_percentage REAL NOT NULL DEFAULT 2.0,
        manager_name TEXT NOT NULL DEFAULT 'Gestor Legado',
        rating REAL NOT NULL DEFAULT 5.0,
        status TEXT NOT NULL DEFAULT 'ativo',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE operator_accounts (
        id TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        name TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        failed_login_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    const legacySalt = crypto.randomBytes(16).toString('hex');
    const legacyPass = 'Legado@Forte2025#Ok';
    const legacyHash = `${legacySalt}:${crypto.scryptSync(legacyPass, legacySalt, 64).toString('hex')}`;
    const legacyNow = Date.now() - 86_400_000;

    legacyRaw
      .prepare(
        `INSERT INTO kiosks (id, code, name, beach, city, state, phone, region, created_at, updated_at)
         VALUES ('kiosk-legacy-1', 'K-LEG1', 'Quiosque Legado', 'Copacabana', 'Rio de Janeiro', 'RJ', '21999990000', 'Sudeste', ?, ?)`
      )
      .run(legacyNow, legacyNow);
    legacyRaw
      .prepare(
        `INSERT INTO operator_accounts (id, kiosk_id, username, password_hash, role, name, active, failed_login_attempts, locked_until, created_at, updated_at)
         VALUES ('op_legacy_1', 'kiosk-legacy-1', 'proprietario_legado', ?, 'proprietario', 'Dono Antigo', 1, 0, 0, ?, ?)`
      )
      .run(legacyHash, legacyNow, legacyNow);
    legacyRaw.close();

    // Instancia SqliteOperationsStorage sobre o banco legado (executa migração incremental duas vezes para provar idempotência)
    const legacyStorage1 = new SqliteOperationsStorage(legacyDbPath);
    const legacyAuth = await legacyStorage1.authenticateOperator('proprietario_legado', legacyPass, 'kiosk-legacy-1');
    assert.strictEqual(legacyAuth.success, true, 'Conta antiga deve autenticar normalmente após migração');
    assert.strictEqual(legacyAuth.operator?.mustChangePassword, false, 'Conta antiga DEVE permanecer com mustChangePassword = false');
    assert.strictEqual(legacyAuth.operator?.tokenVersion, 1, 'Conta antiga deve receber tokenVersion = 1');
    const pendingLegacy = await legacyStorage1.hasPendingOwnerPasswordChange('kiosk-legacy-1');
    assert.strictEqual(pendingLegacy, false);
    (legacyStorage1 as any).db.close();

    const legacyStorage2 = new SqliteOperationsStorage(legacyDbPath);
    const legacyState2 = await legacyStorage2.getOperatorSecurityState('op_legacy_1');
    assert.strictEqual(legacyState2.mustChangePassword, false, 'Reexecução idempotente preserva must_change_password = 0');
    (legacyStorage2 as any).db.close();
    origLog('✅ Cenário 15 aprovado: Contas antigas preservadas com must_change_password = 0 em migração idempotente.');

    // ========================================================================
    // 16. Preservação dos operadores cadastrados manualmente
    // ========================================================================
    const manualOpCreate = await apiJson('/operators', {
      method: 'POST',
      token: updatedOwnerToken,
      body: {
        kioskId,
        username: 'gerente_manual_1',
        password: 'Manual@Password2026!',
        role: 'gerente',
        name: 'Gerente Manual',
      },
    });
    assert.strictEqual(manualOpCreate.status, 201, 'Criação manual de operador pelo proprietário deve retornar 201');

    const manualOpLogin = await apiJson('/auth/operator/session', {
      method: 'POST',
      body: { username: 'gerente_manual_1', password: 'Manual@Password2026!', kioskId },
    });
    assert.strictEqual(manualOpLogin.status, 200);
    assert.strictEqual(manualOpLogin.data.mustChangePassword, false, 'Operador criado manualmente não é obrigado a trocar senha');
    const manualOpUmbrellas = await apiJson(`/kiosks/${kioskId}/umbrellas`, {
      token: manualOpLogin.data.operatorToken,
    });
    assert.strictEqual(manualOpUmbrellas.status, 200, 'Operador manual opera normalmente no primeiro login');
    origLog('✅ Cenário 16 aprovado: Operadores criados manualmente permanecem com must_change_password = 0.');

    // ========================================================================
    // 17. Bloqueio de chamadas HTTP diretas + Distinção de Polling no Cliente
    // ========================================================================
    // 17a. Tentativa de usar token de atendente por PIN em POST /api/auth/operator/change-password
    const pinTryChangeOwnerPass = await apiJson('/auth/operator/change-password', {
      method: 'POST',
      token: mgrPinToken,
      body: {
        currentPassword: newOwnerPassword,
        newPassword: 'Hack@AttemptPassword2026!',
      },
    });
    assert.strictEqual(
      pinTryChangeOwnerPass.status,
      403,
      'Sessão de atendente por PIN JAMAIS pode acessar /auth/operator/change-password'
    );

    // 17b. Chamada direta sem token
    const anonChangePass = await apiJson('/auth/operator/change-password', {
      method: 'POST',
      body: { currentPassword: newOwnerPassword, newPassword: 'Anon@AttemptPassword2026!' },
    });
    assert.strictEqual(anonChangePass.status, 401);

    // 17c. Valida comportamento do cliente HTTP (OperationsApiClient) para 403 mustChangePassword vs 401 vs 403 permissão
    const apiClient = new OperationsApiClient(baseUrl);
    // Cria segundo quiosque recém-aprovado para testar o fluxo completo pelo OperationsApiClient
    const reqClient = await sqliteOperationsStorage.createOnboardingRequest({
      kioskName: 'Quiosque Mar Azul',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      region: 'Sudeste',
      phone: '21988776655',
      email: 'marazul@praia.com',
      managerName: ' Fernanda Proprietária',
      requestedUmbrellas: 8,
    });
    const appClientRes = await fetch(`${adminUrl}/onboarding/requests/${reqClient.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ notes: 'Aprovado para teste de cliente API' }),
    });
    const appClientJson = await appClientRes.json();
    const kiosk2Id = appClientJson.kiosk.id as string;
    const owner2User = appClientJson.operatorCredentials.username as string;
    const owner2TempPass = appClientJson.operatorCredentials.generatedPassword as string;

    const clientLogin = await apiClient.loginOperator({
      username: owner2User,
      password: owner2TempPass,
      kioskId: kiosk2Id,
    });
    assert.strictEqual(clientLogin.success, true);
    assert.strictEqual(clientLogin.data?.mustChangePassword, true);
    const restrictedClientToken = apiClient.getOperatorToken(kiosk2Id);
    assert.ok(restrictedClientToken, 'Token restrito armazenado no cliente');

    // Simula polling GET /kiosks/:kioskId recebendo 403 mustChangePassword = true
    const pollWhilePending = await apiClient.getKiosk(kiosk2Id);
    assert.strictEqual(pollWhilePending.success, false);
    assert.strictEqual(pollWhilePending.statusCode, 403);
    assert.strictEqual(pollWhilePending.mustChangePassword, true);
    assert.strictEqual(
      apiClient.getOperatorToken(kiosk2Id),
      restrictedClientToken,
      'Polling com HTTP 403 mustChangePassword NÃO pode apagar o token restrito'
    );
    assert.strictEqual(apiClient.getOperatorSessionMeta(kiosk2Id)?.mustChangePassword, true);

    // Troca a senha pelo cliente API e confirma substituição do token local
    const clientChanged = await apiClient.changeOperatorPassword({
      kioskId: kiosk2Id,
      currentPassword: owner2TempPass,
      newPassword: 'MarAzul@NovaSenha2026!',
    });
    assert.strictEqual(clientChanged.success, true);
    const freshClientToken = apiClient.getOperatorToken(kiosk2Id);
    assert.ok(freshClientToken && freshClientToken !== restrictedClientToken, 'Cliente atualizou o token local');
    assert.strictEqual(apiClient.getOperatorSessionMeta(kiosk2Id)?.mustChangePassword, false);

    // Se um cliente tiver um token antigo revogado (HTTP 401), o interceptor limpa a sessão automaticamente
    const staleApiClient = new OperationsApiClient(baseUrl);
    staleApiClient.setOperatorToken(kiosk2Id, restrictedClientToken!);
    const pollWithStale = await staleApiClient.getKiosk(kiosk2Id);
    assert.strictEqual(pollWithStale.statusCode, 401);
    assert.strictEqual(staleApiClient.getOperatorToken(kiosk2Id), null, 'HTTP 401 deve limpar a sessão inválida');
    origLog('✅ Cenário 17 aprovado: Chamadas HTTP diretas bloqueadas e polling preserva sessão restrita em 403 mustChangePassword e limpa em 401.');

    // ========================================================================
    // 18. Ausência de senhas/hashes nos logs e auditorias + Paridade PostgreSQL
    // ========================================================================
    const opAuditRows = rawDb.prepare('SELECT * FROM attendant_audit_log').all() as any[];
    const adminAuditRows = rawDb.prepare('SELECT * FROM admin_audit_log').all() as any[];
    assert.ok(
      opAuditRows.some((r) => r.action === 'operator_password_changed'),
      'Deve existir registro de auditoria operator_password_changed'
    );

    const serializedAllAudits = JSON.stringify({ opAuditRows, adminAuditRows, capturedLogs });
    const forbiddenSecrets = [
      initialTempPassword,
      newOwnerPassword,
      owner2TempPass,
      'MarAzul@NovaSenha2026!',
      ownerRowBefore.password_hash,
      ownerRowAfter.password_hash,
      initialManagerPin,
    ];
    for (const secret of forbiddenSecrets) {
      assert.strictEqual(
        serializedAllAudits.includes(secret),
        false,
        `Vazamento proibido detectado em auditoria/logs para segredo de tamanho ${secret.length}`
      );
    }

    // Validação da migração PostgreSQL 006 e paridade em PostgresOperationsStorage (sem exigir servidor externo)
    const migration006Path = path.resolve(
      process.cwd(),
      'src/db/migrations/006_operator_must_change_password.sql'
    );
    assert.strictEqual(fs.existsSync(migration006Path), true, 'Migração 006 PostgreSQL deve existir');
    const migration006Sql = fs.readFileSync(migration006Path, 'utf-8');
    assert.ok(
      migration006Sql.includes('ADD COLUMN IF NOT EXISTS must_change_password INTEGER NOT NULL DEFAULT 0'),
      'Migração 006 deve adicionar must_change_password DEFAULT 0'
    );
    assert.ok(
      migration006Sql.includes('ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1'),
      'Migração 006 deve adicionar token_version DEFAULT 1'
    );

    // Mock em memória de Pool PostgreSQL para exercitar authenticateOperator (incluindo quiosque suspenso) e changeOperatorPassword
    const pgSalt = crypto.randomBytes(16).toString('hex');
    const pgInitPass = 'PgTemp@Initial2026#9';
    const pgInitHash = `${pgSalt}:${crypto.scryptSync(pgInitPass, pgSalt, 64).toString('hex')}`;
    const pgAccountState: any = {
      id: 'op_pg_1',
      kiosk_id: 'kiosk_pg_1',
      username: 'gestor_pg1',
      password_hash: pgInitHash,
      role: 'proprietario',
      name: 'Gestor Postgres',
      active: 1,
      failed_login_attempts: 0,
      locked_until: 0,
      must_change_password: 1,
      token_version: 1,
    };
    let pgKioskStatus = 'suspenso';
    const pgAudits: any[] = [];

    const mockPool: any = {
      async query(sql: string, params: any[] = []) {
        const norm = sql.replace(/\s+/g, ' ').trim();
        if (norm.startsWith('SELECT * FROM operator_accounts WHERE LOWER(username) = $1')) {
          return { rows: params[0] === pgAccountState.username ? [{ ...pgAccountState }] : [] };
        }
        if (norm.startsWith('SELECT * FROM operator_accounts WHERE id = $1')) {
          return { rows: params[0] === pgAccountState.id ? [{ ...pgAccountState }] : [] };
        }
        if (norm.startsWith('SELECT id, kiosk_id, role, name, active, must_change_password, token_version FROM operator_accounts')) {
          return { rows: params[0] === pgAccountState.id ? [{ ...pgAccountState }] : [] };
        }
        if (norm.includes("FROM operator_accounts WHERE kiosk_id = $1 AND role = 'proprietario'")) {
          return {
            rows:
              params[0] === pgAccountState.kiosk_id && pgAccountState.must_change_password === 1
                ? [{ '?column?': 1 }]
                : [],
          };
        }
        if (norm.startsWith('SELECT status FROM kiosks WHERE id = $1')) {
          return { rows: [{ status: pgKioskStatus }] };
        }
        if (norm.startsWith('UPDATE operator_accounts SET password_hash = $1')) {
          pgAccountState.password_hash = params[0];
          pgAccountState.must_change_password = 0;
          pgAccountState.token_version = params[1];
          pgAccountState.failed_login_attempts = 0;
          pgAccountState.locked_until = 0;
          return { rowCount: 1, rows: [] };
        }
        if (norm.startsWith('UPDATE operator_accounts SET failed_login_attempts = 0')) {
          pgAccountState.failed_login_attempts = 0;
          pgAccountState.locked_until = 0;
          return { rowCount: 1, rows: [] };
        }
        if (norm.startsWith('INSERT INTO attendant_audit_log')) {
          pgAudits.push({ sql: norm, params });
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      },
    };

    const pgStorage: InstanceType<typeof PostgresOperationsStorage> = Object.assign(
      Object.create(PostgresOperationsStorage.prototype),
      { pool: mockPool, isInitialized: true }
    );

    // Quiosque suspenso deve bloquear authenticateOperator no PostgreSQL
    const pgSuspendedAuth = await pgStorage.authenticateOperator('gestor_pg1', pgInitPass, 'kiosk_pg_1');
    assert.strictEqual(pgSuspendedAuth.success, false, 'Postgres authenticateOperator deve bloquear quiosque suspenso');
    assert.ok(pgSuspendedAuth.reason?.includes('suspenso'));

    // Reativa quiosque no mock e valida retorno de mustChangePassword = true e troca de senha no Postgres
    pgKioskStatus = 'ativo';
    const pgActiveAuth = await pgStorage.authenticateOperator('gestor_pg1', pgInitPass, 'kiosk_pg_1');
    assert.strictEqual(pgActiveAuth.success, true);
    assert.strictEqual(pgActiveAuth.operator?.mustChangePassword, true);
    assert.strictEqual(pgActiveAuth.operator?.tokenVersion, 1);
    assert.strictEqual(await pgStorage.hasPendingOwnerPasswordChange('kiosk_pg_1'), true);

    const pgChanged = await pgStorage.changeOperatorPassword({
      operatorId: 'op_pg_1',
      kioskId: 'kiosk_pg_1',
      currentPassword: pgInitPass,
      newPassword: 'PgNova@SenhaForte2026!',
    });
    assert.strictEqual(pgChanged.success, true);
    assert.strictEqual(pgChanged.operator?.mustChangePassword, false);
    assert.strictEqual(pgChanged.operator?.tokenVersion, 2);
    assert.strictEqual(await pgStorage.hasPendingOwnerPasswordChange('kiosk_pg_1'), false);
    assert.strictEqual(JSON.stringify(pgAudits).includes(pgInitPass), false);
    assert.strictEqual(JSON.stringify(pgAudits).includes('PgNova@SenhaForte2026!'), false);

    // Confirma integridade intocada do banco operacional oficial (incluindo WAL)
    if (opStatBefore && fs.existsSync(operationalDbPath)) {
      const opStatAfter = fs.statSync(operationalDbPath);
      assert.strictEqual(
        opStatAfter.mtimeMs,
        opStatBefore.mtimeMs,
        'Banco operacional .data/praiapay_operations.sqlite deve permanecer 100% intocado!'
      );
    }
    if (opWalStatBefore && fs.existsSync(operationalWalPath)) {
      const opWalStatAfter = fs.statSync(operationalWalPath);
      assert.strictEqual(
        opWalStatAfter.mtimeMs,
        opWalStatBefore.mtimeMs,
        'WAL do banco operacional .data/praiapay_operations.sqlite-wal deve permanecer 100% intocado!'
      );
    }
    origLog('✅ Cenário 18 aprovado: Zero senhas/hashes em logs/auditorias, paridade PostgreSQL validada e banco operacional intocado.');

    origLog('\n====================================================================');
    origLog('SUCESSO TOTAL: TODOS OS 18 CENÁRIOS FORAM VALIDADOS COM 100% DE ÊXITO!');
    origLog('====================================================================\n');
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origErr;
    server.close();
    try {
      (sqliteOperationsStorage as any)?.db?.close?.();
    } catch {}
    for (const p of [testDbPath, legacyDbPath]) {
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          if (fs.existsSync(`${p}${suffix}`)) fs.unlinkSync(`${p}${suffix}`);
        } catch {}
      }
    }
  }
}

runTests().catch((err) => {
  console.error('❌ FALHA NA SUÍTE DE TROCA OBRIGATÓRIA DE SENHA:', err);
  process.exit(1);
});
