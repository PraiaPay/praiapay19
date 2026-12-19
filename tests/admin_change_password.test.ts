/**
 * PRAIAPAY — Testes Automatizados: Alteração Autenticada da Própria Senha do Administrador
 *
 * Cobertura obrigatória (14 cenários + regressão de sessão/RBAC/cliente HTTP + isolamento de banco):
 *  1. Alteração bem-sucedida com senha atual correta (novo salt aleatório 16 bytes + scrypt + token_version + 1).
 *  2. Rejeição de senha atual incorreta (HTTP 400).
 *  3. Rejeição de senha fraca (<10 caracteres, ausência de maiúscula/minúscula/número/especial -> HTTP 400).
 *  4. Rejeição de confirmação divergente (confirmPassword != newPassword -> HTTP 400).
 *  5. Rejeição de reutilização da senha atual (HTTP 400).
 *  6. Lockout após 5 tentativas incorretas (15 minutos, HTTP 429, bloqueando /auth/change-password e /auth/login).
 *  7. Liberação após expiração do lockout (simulação de locked_until expirado no banco de teste isolado).
 *  8. Invalidação imediata de todos os tokens antigos após a alteração (HTTP 401).
 *  9. Validade do novo token retornado pelo endpoint e atualização automática em AdminApiClient.changePassword().
 * 10. Login futuro com a nova senha (HTTP 200).
 * 11. Rejeição da senha antiga em login futuro (HTTP 401).
 * 12. Preservação do ID, e-mail, nome e role (superadmin) da conta + bloqueio HTTP 403 se adminId/targetAdminId for enviado no body.
 * 13. Registro em admin_audit_log (admin_password_changed) sem senhas, hashes, salts ou tokens + sanitização de sanitizeAuditState.
 * 14. Preservação de sessões ativas de outros administradores (token_version individual por conta) + login/logout/revogação/RBAC.
 * 15. Isolamento absoluto: o banco operacional (.data/praiapay_operations.sqlite) permanece 100% intacto.
 */

import './helpers/isolatedTestDb.js';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';

// ----------------------------------------------------------------------------
// ISOLAMENTO OBRIGATÓRIO DO BANCO DE DADOS DE TESTE (NUNCA TOCA NO OPERACIONAL)
// ----------------------------------------------------------------------------
const testDbFilename = `test_admin_change_password_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function runAdminChangePasswordTests() {
  console.log('=== INICIANDO TESTES AUTOMATIZADOS: ALTERAÇÃO DE SENHA ADMINISTRATIVA ===\n');

  const operationalDbPath = path.resolve(process.cwd(), '.data/praiapay_operations.sqlite');
  const operationalWalPath = `${operationalDbPath}-wal`;
  const opStatBefore = fs.existsSync(operationalDbPath) ? fs.statSync(operationalDbPath) : null;
  const opWalStatBefore = fs.existsSync(operationalWalPath) ? fs.statSync(operationalWalPath) : null;

  // Imports dinâmicos após fixarATIONS_DB_PATH no banco isolado
  const express = (await import('express')).default;
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { AdminApiClient } = await import('../src/services/adminApiClient.js');

  const activeDbPath = (sqliteOperationsStorage as any).dbPath || process.env.OPERATIONS_DB_PATH;
  if (!activeDbPath || path.resolve(activeDbPath) === operationalDbPath) {
    throw new Error('BLOQUEIO DE SEGURANÇA: Tentativa de execução contra o banco operacional!');
  }

  // Captura de logs de console para comprovar zero vazamento de senhas, hashes, salts ou tokens
  const consoleMessages: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args: any[]) => {
    consoleMessages.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    origLog(...args);
  };
  console.warn = (...args: any[]) => {
    consoleMessages.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    origWarn(...args);
  };
  console.error = (...args: any[]) => {
    consoleMessages.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    origError(...args);
  };

  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api/admin`;

  async function apiRequest(
    endpoint: string,
    options: { method?: string; token?: string; body?: any } = {}
  ) {
    const url = endpoint.startsWith('http') ? endpoint : `${baseUrl}${endpoint}`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options.token) {
      headers['Authorization'] = `Bearer ${options.token}`;
      headers['x-admin-token'] = options.token;
    }

    const res = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });

    let data: any = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    return { status: res.status, data };
  }

  try {
    // Provisionamento sintético exclusivo no banco de teste isolado
    const superAdminEmail = `superadmin_test_${Date.now()}@praiapay.local`;
    const initialPassword = 'Initial#Pass2026!Strong';
    const secondPassword = 'Updated#Pass2026!Secure';
    const thirdPassword = 'Rotated#Pass2026!Client';

    const createdSuperAdmin = await sqliteOperationsStorage.createAdminUser({
      email: superAdminEmail,
      name: 'Super Administrador Sintético',
      role: 'superadmin',
      password: initialPassword,
    });

    const analystEmail = `analyst_test_${Date.now()}@praiapay.local`;
    const analystPassword = 'Analyst#Pass2026!Strong';
    const createdAnalyst = await sqliteOperationsStorage.createAdminUser({
      email: analystEmail,
      name: 'Analista Cadastral Sintético',
      role: 'analista_cadastral',
      password: analystPassword,
    });

    // Login de ambos os administradores antes da troca de senha (para testar cenário 8 e 14)
    const loginSessionA = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: superAdminEmail, password: initialPassword },
    });
    const loginSessionB = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: superAdminEmail, password: initialPassword },
    });
    const analystLogin = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: analystEmail, password: analystPassword },
    });

    assert.strictEqual(loginSessionA.status, 200);
    assert.strictEqual(loginSessionB.status, 200);
    assert.strictEqual(analystLogin.status, 200);

    const oldSuperTokenA = loginSessionA.data.token as string;
    const oldSuperTokenB = loginSessionB.data.token as string;
    const analystToken = analystLogin.data.token as string;

    // Captura hash e salt originais no banco isolado antes da alteração
    const dbCheck = new DatabaseSync(testDbPath);
    const beforeRow = dbCheck
      .prepare('SELECT id, email, name, role, active, password_hash, token_version FROM admin_users WHERE id = ?')
      .get(createdSuperAdmin.id) as any;
    const [initialSaltHex, initialKeyHex] = String(beforeRow.password_hash).split(':');
    assert.strictEqual(initialSaltHex.length, 32, 'Salt inicial deve ter 16 bytes (32 chars hex)');
    assert.strictEqual(initialKeyHex.length, 128, 'Hash scrypt inicial deve ter 64 bytes (128 chars hex)');
    assert.strictEqual(Number(beforeRow.token_version), 1);

    // ========================================================================
    // TESTE DE SEGURANÇA DO ENDPOINT: Sem autenticação & Proibição de adminId
    // ========================================================================
    origLog('--- Validação Preliminar: Sessão obrigatória e bloqueio de adminId no body ---');
    const unauthChange = await apiRequest('/auth/change-password', {
      method: 'POST',
      body: {
        currentPassword: initialPassword,
        newPassword: secondPassword,
        confirmPassword: secondPassword,
      },
    });
    assert.strictEqual(unauthChange.status, 401, 'Deve exigir sessão administrativa autenticada');

    const spoofAdminIdRes = await apiRequest('/auth/change-password', {
      method: 'POST',
      token: oldSuperTokenA,
      body: {
        adminId: createdAnalyst.id,
        currentPassword: initialPassword,
        newPassword: secondPassword,
        confirmPassword: secondPassword,
      },
    });
    assert.strictEqual(spoofAdminIdRes.status, 403, 'Envio de adminId pelo cliente deve ser negado com HTTP 403');

    const spoofTargetIdRes = await apiRequest('/auth/change-password', {
      method: 'POST',
      token: oldSuperTokenA,
      body: {
        targetAdminId: createdAnalyst.id,
        currentPassword: initialPassword,
        newPassword: secondPassword,
        confirmPassword: secondPassword,
      },
    });
    assert.strictEqual(spoofTargetIdRes.status, 403, 'Envio de targetAdminId pelo cliente deve ser negado com HTTP 403');
    origLog('✅ Bloqueio de requisição não autenticada (401) e de adminId arbitrário (403) validados.\n');

    // ========================================================================
    // CENÁRIO 2: Rejeição de senha atual incorreta
    // ========================================================================
    origLog('--- Cenário 2: Rejeição de senha atual incorreta ---');
    const wrongCurrentRes = await apiRequest('/auth/change-password', {
      method: 'POST',
      token: oldSuperTokenA,
      body: {
        currentPassword: 'WrongCurrent#2026!',
        newPassword: secondPassword,
        confirmPassword: secondPassword,
      },
    });
    assert.strictEqual(wrongCurrentRes.status, 400, 'Senha atual incorreta deve retornar HTTP 400');
    assert.strictEqual(wrongCurrentRes.data.success, false);
    assert.strictEqual(wrongCurrentRes.data.locked, false);
    assert.ok(wrongCurrentRes.data.errorMessage?.includes('incorreta'));
    origLog('✅ Cenário 2 passou: Senha atual incorreta rejeitada.\n');

    // ========================================================================
    // CENÁRIO 3: Rejeição de senha fraca
    // ========================================================================
    origLog('--- Cenário 3: Rejeição de senhas fracas ---');
    const weakPasswords = [
      'Ab1!short',          // menos de 10 caracteres
      'alllowercase123!',   // sem maiúscula
      'ALLUPPERCASE123!',   // sem minúscula
      'NoNumbersHere!@#',   // sem número
      'NoSpecialChar1234',  // sem caractere especial
    ];

    for (const weak of weakPasswords) {
      const weakRes = await apiRequest('/auth/change-password', {
        method: 'POST',
        token: oldSuperTokenA,
        body: {
          currentPassword: initialPassword,
          newPassword: weak,
          confirmPassword: weak,
        },
      });
      assert.strictEqual(weakRes.status, 400, `Senha fraca "${weak}" deve ser rejeitada com HTTP 400`);
      assert.strictEqual(weakRes.data.success, false);
    }
    origLog('✅ Cenário 3 passou: Todas as variações de senha fraca foram rejeitadas.\n');

    // ========================================================================
    // CENÁRIO 4: Rejeição de confirmação divergente
    // ========================================================================
    origLog('--- Cenário 4: Rejeição de confirmação divergente ---');
    const mismatchRes = await apiRequest('/auth/change-password', {
      method: 'POST',
      token: oldSuperTokenA,
      body: {
        currentPassword: initialPassword,
        newPassword: secondPassword,
        confirmPassword: `${secondPassword}X`,
      },
    });
    assert.strictEqual(mismatchRes.status, 400, 'Confirmação divergente deve retornar HTTP 400');
    assert.strictEqual(mismatchRes.data.success, false);
    assert.ok(mismatchRes.data.errorMessage?.includes('não coincide'));
    origLog('✅ Cenário 4 passou: Confirmação divergente rejeitada no servidor.\n');

    // ========================================================================
    // CENÁRIO 5: Rejeição de reutilização da senha atual
    // ========================================================================
    origLog('--- Cenário 5: Rejeição de reutilização da senha atual ---');
    const reuseRes = await apiRequest('/auth/change-password', {
      method: 'POST',
      token: oldSuperTokenA,
      body: {
        currentPassword: initialPassword,
        newPassword: initialPassword,
        confirmPassword: initialPassword,
      },
    });
    assert.strictEqual(reuseRes.status, 400, 'Reutilização da senha atual deve retornar HTTP 400');
    assert.strictEqual(reuseRes.data.success, false);
    assert.ok(reuseRes.data.errorMessage?.includes('diferente da senha atual'));
    origLog('✅ Cenário 5 passou: Reutilização da senha atual bloqueada.\n');

    // ========================================================================
    // CENÁRIO 1: Alteração bem-sucedida com senha atual correta
    // ========================================================================
    origLog('--- Cenário 1: Alteração bem-sucedida com senha atual correta ---');
    const changeSuccessRes = await apiRequest('/auth/change-password', {
      method: 'POST',
      token: oldSuperTokenA,
      body: {
        currentPassword: initialPassword,
        newPassword: secondPassword,
        confirmPassword: secondPassword,
      },
    });
    assert.strictEqual(changeSuccessRes.status, 200, 'Alteração válida deve retornar HTTP 200');
    assert.strictEqual(changeSuccessRes.data.success, true);
    assert.ok(changeSuccessRes.data.token, 'Deve retornar um novo token administrativo');
    assert.notStrictEqual(changeSuccessRes.data.token, oldSuperTokenA, 'Novo token deve ser distinto do antigo');

    const newSuperToken = changeSuccessRes.data.token as string;
    const afterRow = dbCheck
      .prepare(
        'SELECT id, email, name, role, active, password_hash, token_version, failed_login_attempts, locked_until FROM admin_users WHERE id = ?'
      )
      .get(createdSuperAdmin.id) as any;

    const [newSaltHex, newKeyHex] = String(afterRow.password_hash).split(':');
    assert.strictEqual(newSaltHex.length, 32, 'Novo salt deve ter 16 bytes (32 chars hex)');
    assert.strictEqual(newKeyHex.length, 128, 'Novo hash scrypt deve ter 64 bytes (128 chars hex)');
    assert.notStrictEqual(newSaltHex, initialSaltHex, 'Novo salt aleatório deve ser diferente do anterior');
    assert.notStrictEqual(newKeyHex, initialKeyHex, 'Novo hash scrypt deve ser diferente do anterior');
    assert.strictEqual(Number(afterRow.token_version), 2, 'token_version deve ter sido incrementado de 1 para 2');
    assert.strictEqual(Number(afterRow.failed_login_attempts), 0, 'Contador de falhas deve ter sido zerado');
    assert.strictEqual(Number(afterRow.locked_until), 0, 'locked_until deve ter sido zerado');
    origLog('✅ Cenário 1 passou: Senha atualizada atomicamente com novo salt 16 bytes + scrypt e token_version = 2.\n');

    // ========================================================================
    // CENÁRIO 8: Invalidação de todos os tokens antigos
    // ========================================================================
    origLog('--- Cenário 8: Invalidação imediata de todos os tokens antigos ---');
    for (const staleToken of [oldSuperTokenA, oldSuperTokenB]) {
      const staleMe = await apiRequest('/auth/me', { token: staleToken });
      assert.strictEqual(staleMe.status, 401, 'Token antigo deve ser rejeitado em /auth/me com HTTP 401');
      assert.ok(staleMe.data.errorMessage?.includes('revogada'));

      const staleKiosks = await apiRequest('/kiosks', { token: staleToken });
      assert.strictEqual(staleKiosks.status, 401, 'Token antigo deve ser rejeitado em /kiosks com HTTP 401');

      const staleChange = await apiRequest('/auth/change-password', {
        method: 'POST',
        token: staleToken,
        body: {
          currentPassword: secondPassword,
          newPassword: thirdPassword,
          confirmPassword: thirdPassword,
        },
      });
      assert.strictEqual(staleChange.status, 401, 'Token antigo deve ser rejeitado em /auth/change-password');
    }
    origLog('✅ Cenário 8 passou: Todos os tokens emitidos antes da troca foram imediatamente invalidados.\n');

    // ========================================================================
    // CENÁRIO 9: Validade do novo token retornado + AdminApiClient.changePassword()
    // ========================================================================
    origLog('--- Cenário 9: Validade do novo token retornado e atualização no AdminApiClient ---');
    const verifiedNewToken = sessionService.verifyAdminToken(newSuperToken);
    assert.strictEqual(verifiedNewToken.isValid, true);
    assert.strictEqual(verifiedNewToken.payload?.tokenVersion, 2);

    const meWithNewToken = await apiRequest('/auth/me', { token: newSuperToken });
    assert.strictEqual(meWithNewToken.status, 200, 'Novo token deve funcionar normalmente em /auth/me');
    assert.strictEqual(meWithNewToken.data.admin.tokenVersion, 2);

    const kiosksWithNewToken = await apiRequest('/kiosks', { token: newSuperToken });
    assert.strictEqual(kiosksWithNewToken.status, 200, 'Novo token deve funcionar normalmente em /kiosks');

    // Valida também o cliente HTTP oficial usado pelo frontend (AdminApiClient)
    const client = new AdminApiClient(baseUrl);
    client.setToken(newSuperToken);
    const clientChangeRes = await client.changePassword({
      currentPassword: secondPassword,
      newPassword: thirdPassword,
      confirmPassword: thirdPassword,
    });
    assert.strictEqual(clientChangeRes.success, true, 'AdminApiClient.changePassword deve concluir com sucesso');
    assert.ok(clientChangeRes.data?.token && clientChangeRes.data.token !== newSuperToken);
    assert.strictEqual(
      client.getToken(),
      clientChangeRes.data?.token,
      'AdminApiClient deve substituir automaticamente o token da sessão atual pelo novo token'
    );

    const clientMeAfter = await client.getMe();
    assert.strictEqual(clientMeAfter.success, true, 'Sessão atual no AdminApiClient deve permanecer ativa sem queda');
    assert.strictEqual(clientMeAfter.data?.admin.tokenVersion, 3);
    origLog('✅ Cenário 9 passou: Novo token válido imediatamente e atualizado sem queda no AdminApiClient.\n');

    // ========================================================================
    // CENÁRIO 10 & CENÁRIO 11: Login futuro com nova senha e rejeição das senhas antigas
    // ========================================================================
    origLog('--- Cenários 10 e 11: Login futuro com a nova senha e rejeição das senhas antigas ---');
    const oldLogin1 = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: superAdminEmail, password: initialPassword },
    });
    assert.strictEqual(oldLogin1.status, 401, 'Senha inicial antiga deve ser rejeitada no login');

    const oldLogin2 = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: superAdminEmail, password: secondPassword },
    });
    assert.strictEqual(oldLogin2.status, 401, 'Segunda senha substituída deve ser rejeitada no login');

    const futureLogin = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: superAdminEmail, password: thirdPassword },
    });
    assert.strictEqual(futureLogin.status, 200, 'Login futuro com a nova senha deve ter sucesso');
    assert.strictEqual(futureLogin.data.success, true);
    assert.ok(futureLogin.data.token);
    const currentSuperToken = futureLogin.data.token as string;
    origLog('✅ Cenários 10 e 11 passaram: Login futuro aceita exclusivamente a nova senha.\n');

    // ========================================================================
    // CENÁRIO 12: Preservação do ID, e-mail, nome e role da conta superadmin
    // ========================================================================
    origLog('--- Cenário 12: Preservação integral do ID e role (superadmin) ---');
    const preservedAdmin = await sqliteOperationsStorage.getAdminById(createdSuperAdmin.id);
    assert.ok(preservedAdmin, 'Conta deve continuar existindo com o mesmo ID');
    assert.strictEqual(preservedAdmin!.id, createdSuperAdmin.id, 'ID original deve ser preservado');
    assert.strictEqual(preservedAdmin!.email, superAdminEmail, 'E-mail original deve ser preservado');
    assert.strictEqual(preservedAdmin!.name, 'Super Administrador Sintético', 'Nome original deve ser preservado');
    assert.strictEqual(preservedAdmin!.role, 'superadmin', 'Role superadmin deve ser preservado');
    assert.strictEqual(preservedAdmin!.active, true, 'Conta deve permanecer ativa');

    const adminCountRow = dbCheck.prepare('SELECT COUNT(*) as total FROM admin_users').get() as any;
    assert.strictEqual(
      Number(adminCountRow.total),
      2,
      'Nenhuma conta administrativa duplicada pode ter sido criada durante as trocas de senha'
    );
    origLog('✅ Cenário 12 passou: ID, e-mail, nome, status ativo e role superadmin integralmente preservados.\n');

    // ========================================================================
    // CENÁRIO 6 & CENÁRIO 7: Lockout após 5 tentativas incorretas e liberação após expiração
    // ========================================================================
    origLog('--- Cenários 6 e 7: Lockout de 15 min após 5 falhas e liberação após expiração ---');
    const lockTargetEmail = `lockout_pwchange_${Date.now()}@praiapay.local`;
    const lockTargetPass = 'LockTarget#2026!Pass';
    const lockTargetNewPass = 'UnlockedNew#2026!Pass';
    const lockTarget = await sqliteOperationsStorage.createAdminUser({
      email: lockTargetEmail,
      name: 'Admin Teste Lockout',
      role: 'superadmin',
      password: lockTargetPass,
    });

    const lockTargetLogin = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: lockTargetEmail, password: lockTargetPass },
    });
    assert.strictEqual(lockTargetLogin.status, 200);
    const lockToken = lockTargetLogin.data.token as string;

    // 4 tentativas incorretas -> HTTP 400 sem bloqueio
    for (let attempt = 1; attempt <= 4; attempt++) {
      const failAttempt = await apiRequest('/auth/change-password', {
        method: 'POST',
        token: lockToken,
        body: {
          currentPassword: `WrongCurrent#${attempt}!`,
          newPassword: lockTargetNewPass,
          confirmPassword: lockTargetNewPass,
        },
      });
      assert.strictEqual(failAttempt.status, 400, `Tentativa incorreta ${attempt}/5 deve retornar HTTP 400`);
      assert.strictEqual(failAttempt.data.locked, false);
    }

    // 5ª tentativa incorreta -> Lockout de 15 minutos (HTTP 429)
    const fifthAttempt = await apiRequest('/auth/change-password', {
      method: 'POST',
      token: lockToken,
      body: {
        currentPassword: 'WrongCurrent#5!',
        newPassword: lockTargetNewPass,
        confirmPassword: lockTargetNewPass,
      },
    });
    assert.strictEqual(fifthAttempt.status, 429, '5ª tentativa incorreta deve acionar lockout com HTTP 429');
    assert.strictEqual(fifthAttempt.data.locked, true);
    assert.ok(fifthAttempt.data.errorMessage?.includes('15 minutos'));

    // Durante o lockout, até a senha atual CORRETA é bloqueada tanto na troca quanto no login
    const blockedEvenWithCorrectPass = await apiRequest('/auth/change-password', {
      method: 'POST',
      token: lockToken,
      body: {
        currentPassword: lockTargetPass,
        newPassword: lockTargetNewPass,
        confirmPassword: lockTargetNewPass,
      },
    });
    assert.strictEqual(blockedEvenWithCorrectPass.status, 429, 'Troca deve permanecer bloqueada durante o lockout');
    assert.strictEqual(blockedEvenWithCorrectPass.data.locked, true);

    const blockedLoginDuringLockout = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: lockTargetEmail, password: lockTargetPass },
    });
    assert.strictEqual(blockedLoginDuringLockout.status, 429, 'Login também deve respeitar o lockout ativo');

    // Cenário 7: Simula expiração dos 15 minutos no banco de teste isolado
    dbCheck
      .prepare('UPDATE admin_users SET locked_until = ? WHERE id = ?')
      .run(Date.now() - 5000, lockTarget.id);

    const changeAfterExpiration = await apiRequest('/auth/change-password', {
      method: 'POST',
      token: lockToken,
      body: {
        currentPassword: lockTargetPass,
        newPassword: lockTargetNewPass,
        confirmPassword: lockTargetNewPass,
      },
    });
    assert.strictEqual(
      changeAfterExpiration.status,
      200,
      'Após expiração do lockout, a alteração com senha atual correta deve ser liberada com HTTP 200'
    );
    assert.strictEqual(changeAfterExpiration.data.success, true);

    const unlockedRow = dbCheck
      .prepare('SELECT failed_login_attempts, locked_until FROM admin_users WHERE id = ?')
      .get(lockTarget.id) as any;
    assert.strictEqual(Number(unlockedRow.failed_login_attempts), 0);
    assert.strictEqual(Number(unlockedRow.locked_until), 0);
    origLog('✅ Cenários 6 e 7 passaram: Lockout após 5 erros (15 min) e liberação após expiração validados.\n');

    // ========================================================================
    // CENÁRIO 13: Auditoria admin_password_changed sem dados sensíveis + sanitizeAuditState
    // ========================================================================
    origLog('--- Cenário 13: Auditoria sanitizada sem senhas, hashes, salts ou tokens ---');
    const sanitizeFn = (sqliteOperationsStorage as any).sanitizeAuditState.bind(sqliteOperationsStorage);
    const sanitizedSample = JSON.parse(
      sanitizeFn({
        adminId: createdSuperAdmin.id,
        adminToken: currentSuperToken,
        currentPassword: initialPassword,
        newPassword: secondPassword,
        confirmPassword: secondPassword,
        passwordHash: afterRow.password_hash,
        salt: newSaltHex,
        nested: {
          admin_token: currentSuperToken,
          current_password: initialPassword,
          new_password: thirdPassword,
        },
      })
    );
    assert.strictEqual(sanitizedSample.adminToken, '[REDACTED]');
    assert.strictEqual(sanitizedSample.currentPassword, '[REDACTED]');
    assert.strictEqual(sanitizedSample.newPassword, '[REDACTED]');
    assert.strictEqual(sanitizedSample.confirmPassword, '[REDACTED]');
    assert.strictEqual(sanitizedSample.passwordHash, '[REDACTED]');
    assert.strictEqual(sanitizedSample.salt, '[REDACTED]');
    assert.strictEqual(sanitizedSample.nested.admin_token, '[REDACTED]');
    assert.strictEqual(sanitizedSample.nested.current_password, '[REDACTED]');
    assert.strictEqual(sanitizedSample.nested.new_password, '[REDACTED]');

    const auditLogsRes = await apiRequest(
      `/audit-logs?adminId=${encodeURIComponent(createdSuperAdmin.id)}&limit=50`,
      { token: currentSuperToken }
    );
    assert.strictEqual(auditLogsRes.status, 200);
    const passwordChangedLogs = (auditLogsRes.data.logs as any[]).filter(
      (l) => l.action === 'admin_password_changed' && l.targetId === createdSuperAdmin.id
    );
    assert.ok(
      passwordChangedLogs.length >= 2,
      'Devem existir registros de auditoria com action = admin_password_changed'
    );

    const allAuditRows = dbCheck.prepare('SELECT * FROM admin_audit_log').all() as any[];
    const forbiddenSecrets = [
      initialPassword,
      secondPassword,
      thirdPassword,
      lockTargetPass,
      lockTargetNewPass,
      initialSaltHex,
      initialKeyHex,
      newSaltHex,
      newKeyHex,
      oldSuperTokenA,
      newSuperToken,
      currentSuperToken,
    ];

    for (const row of allAuditRows) {
      const serialized = JSON.stringify(row);
      for (const secret of forbiddenSecrets) {
        assert.ok(
          !serialized.includes(secret),
          'Nenhum registro em admin_audit_log pode conter senha, hash, salt ou token'
        );
      }
    }

    for (const msg of consoleMessages) {
      for (const secret of [initialPassword, secondPassword, thirdPassword, newSuperToken, currentSuperToken]) {
        assert.ok(!msg.includes(secret), 'Console não pode registrar senhas ou tokens em texto puro');
      }
    }
    origLog('✅ Cenário 13 passou: Auditoria admin_password_changed registrada e 100% livre de segredos.\n');

    // ========================================================================
    // CENÁRIO 14: Preservação de sessões de outros admins + RBAC, Logout e Revogação
    // ========================================================================
    origLog('--- Cenário 14: Preservação de sessões de outros admins e regressão RBAC/Logout/Revoke ---');
    // O token do analista foi emitido ANTES das trocas de senha do superadmin e deve seguir válido
    const analystMeRes = await apiRequest('/auth/me', { token: analystToken });
    assert.strictEqual(
      analystMeRes.status,
      200,
      'Sessão ativa de outro administrador (analista) deve permanecer válida'
    );
    assert.strictEqual(analystMeRes.data.admin.id, createdAnalyst.id);

    const analystOnboardingRes = await apiRequest('/onboarding/requests', { token: analystToken });
    assert.strictEqual(analystOnboardingRes.status, 200, 'Analista deve continuar acessando rotas permitidas');

    // Regressão RBAC: analista não acessa /audit-logs nem /auth/revoke
    const analystAuditDenied = await apiRequest('/audit-logs', { token: analystToken });
    assert.strictEqual(analystAuditDenied.status, 403, 'RBAC: analista não pode consultar /audit-logs');

    const analystRevokeDenied = await apiRequest('/auth/revoke', {
      method: 'POST',
      token: analystToken,
      body: { targetAdminId: createdSuperAdmin.id },
    });
    assert.strictEqual(analystRevokeDenied.status, 403, 'RBAC: analista não pode revogar sessões');

    // Regressão Revogação por Superadmin
    const superRevokesAnalyst = await apiRequest('/auth/revoke', {
      method: 'POST',
      token: currentSuperToken,
      body: { targetAdminId: createdAnalyst.id, justification: 'Teste automatizado de revogação' },
    });
    assert.strictEqual(superRevokesAnalyst.status, 200);

    const analystAfterRevoke = await apiRequest('/auth/me', { token: analystToken });
    assert.strictEqual(analystAfterRevoke.status, 401, 'Token revogado pelo superadmin deve falhar com HTTP 401');

    // Regressão Logout voluntário
    const logoutRes = await apiRequest('/auth/logout', {
      method: 'POST',
      token: currentSuperToken,
    });
    assert.strictEqual(logoutRes.status, 200);

    const afterLogoutMe = await apiRequest('/auth/me', { token: currentSuperToken });
    assert.strictEqual(afterLogoutMe.status, 401, 'Logout voluntário deve invalidar o token atual');
    origLog('✅ Cenário 14 passou: Sessões de terceiros preservadas e fluxos de RBAC, revogação e logout íntegros.\n');

    dbCheck.close();

    // ========================================================================
    // VERIFICAÇÃO DE INTEGRIDADE DO BANCO OPERACIONAL REAL
    // ========================================================================
    origLog('--- Verificação Final: Integridade absoluta do banco operacional (.data/praiapay_operations.sqlite) ---');
    if (opStatBefore && fs.existsSync(operationalDbPath)) {
      const opStatAfter = fs.statSync(operationalDbPath);
      assert.strictEqual(
        opStatAfter.mtimeMs,
        opStatBefore.mtimeMs,
        'O banco operacional .data/praiapay_operations.sqlite NÃO pode ter sido tocado pelos testes!'
      );
    }
    if (opWalStatBefore && fs.existsSync(operationalWalPath)) {
      const opWalStatAfter = fs.statSync(operationalWalPath);
      assert.strictEqual(
        opWalStatAfter.mtimeMs,
        opWalStatBefore.mtimeMs,
        'O arquivo WAL do banco operacional NÃO pode ter sido modificado pelos testes!'
      );
    }
    origLog('✅ Banco operacional permaneceu 100% intocado durante toda a bateria.\n');

    origLog('========================================================================');
    origLog('TODOS OS 14 CENÁRIOS OBRIGATÓRIOS + REGRESSÃO PASSARAM COM 100% DE ÊXITO!');
    origLog('========================================================================\n');
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
    server.close();
    try {
      (sqliteOperationsStorage as any)?.db?.close?.();
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
      if (fs.existsSync(`${testDbPath}-wal`)) fs.unlinkSync(`${testDbPath}-wal`);
      if (fs.existsSync(`${testDbPath}-shm`)) fs.unlinkSync(`${testDbPath}-shm`);
      console.log(`[LIMPEZA] Banco temporário de teste removido: ${testDbFilename}`);
    } catch {
      // ignore cleanup errors
    }
  }
}

runAdminChangePasswordTests().catch((err) => {
  console.error('❌ FALHA NOS TESTES DE ALTERAÇÃO DE SENHA ADMINISTRATIVA:', err);
  process.exit(1);
});
