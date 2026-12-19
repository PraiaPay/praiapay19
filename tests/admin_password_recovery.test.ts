/**
 * PRAIAPAY — Testes Automatizados: Recuperação Segura de Senha Administrativa via OTP
 *
 * Executa exclusivamente em bancos temporários isolados (SQLite + PostgreSQL via PGlite).
 * NUNCA altera ou lê os bancos oficiais (.data/praiapay_operations.sqlite).
 */

import './helpers/isolatedTestDb.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';

const testDbPath = path.resolve(
  os.tmpdir(),
  `praiapay_admin_pwd_recovery_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`
);
process.env.OPERATIONS_DB_PATH = testDbPath;

// Garante ausência de credenciais reais de e-mail para testar o bloqueio explícito inicial
delete process.env.SENDGRID_API_KEY;
delete process.env.RESEND_API_KEY;
delete process.env.EMAIL_FROM_ADDRESS;

function sha256File(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

async function runHttpAndSqliteTests() {
  console.log('=== 1. TESTES HTTP + SQLITE ISOLADO: RECUPERAÇÃO DE SENHA ADMINISTRATIVA ===');

  const express = (await import('express')).default;
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { adminEmailService } = await import('../src/server/adminEmailService.js');
  const { AdminApiClient } = await import('../src/services/adminApiClient.js');

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/admin', adminRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api/admin`;

  async function api(
    endpoint: string,
    opts: { method?: string; token?: string; body?: any; ip?: string } = {}
  ) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.token) {
      headers['Authorization'] = `Bearer ${opts.token}`;
      headers['x-admin-token'] = opts.token;
    }
    if (opts.ip) {
      headers['x-forwarded-for'] = opts.ip;
    }
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  }

  try {
    const email = `superadmin_rec_${Date.now()}@praiapay.com.br`;
    const initialPass = 'Admin#Initial2026!';
    const newPass = 'Admin#Recovered2026!';
    const admin = await sqliteOperationsStorage.createAdminUser({
      email,
      name: 'Superadmin Recuperação',
      role: 'superadmin',
      password: initialPass,
    });

    // Login inicial para gerar sessão ativa que deverá ser invalidada após recuperação
    const loginBefore = await api('/auth/login', {
      method: 'POST',
      body: { email, password: initialPass },
    });
    assert.equal(loginBefore.status, 200);
    const oldToken = loginBefore.data.token as string;

    const meBefore = await api('/auth/me', { token: oldToken });
    assert.equal(meBefore.status, 200, 'Sessão anterior deve estar válida antes da recuperação');

    // 1.1 Sem serviço real de e-mail configurado: informa claramente e NÃO simula envio
    const statusUnconfigured = await api('/auth/password-reset/status');
    assert.equal(statusUnconfigured.status, 200);
    assert.equal(statusUnconfigured.data.emailServiceConfigured, false);

    const reqUnconfigured = await api('/auth/password-reset/request', {
      method: 'POST',
      body: { email },
      ip: '10.0.1.1',
    });
    assert.equal(reqUnconfigured.status, 503, 'Sem serviço real de e-mail deve responder HTTP 503');
    assert.equal(reqUnconfigured.data.success, false);
    assert.equal(reqUnconfigured.data.emailServiceConfigured, false);
    assert.equal(reqUnconfigured.data.errorCode, 'EMAIL_SERVICE_NOT_CONFIGURED');

    const dbCheck = new DatabaseSync(testDbPath);
    const tokensBefore = (dbCheck.prepare('SELECT COUNT(*) as c FROM admin_password_reset_tokens').get() as any).c;
    assert.equal(Number(tokensBefore), 0, 'Nenhum token deve ser criado sem serviço real de e-mail');

    // 1.2 Falha de entrega real do provedor revoga token gerado (não simula sucesso)
    adminEmailService.setCustomDispatcher({
      isConfigured: () => true,
      getProviderName: () => 'test_failing_provider',
      sendPasswordResetOtp: async () => ({
        delivered: false,
        providerName: 'test_failing_provider',
        errorCode: 'EMAIL_DISPATCH_FAILED',
        errorMessage: 'Falha simulada de gateway SMTP/API',
      }),
    });

    const reqFailDispatch = await api('/auth/password-reset/request', {
      method: 'POST',
      body: { email },
      ip: '10.0.1.2',
    });
    assert.equal(reqFailDispatch.status, 503, 'Falha real de despacho deve retornar HTTP 503');
    assert.equal(reqFailDispatch.data.success, false);
    const tokensAfterFail = (dbCheck.prepare('SELECT COUNT(*) as c FROM admin_password_reset_tokens').get() as any).c;
    assert.equal(Number(tokensAfterFail), 0, 'Token deve ser revogado quando entrega real falha');

    // 1.3 Fluxo com provedor de e-mail configurado (capturando OTP entregue em memória apenas para o teste)
    const sentEmails: Array<{ toEmail: string; otpCode: string; ttlMinutes: number }> = [];
    adminEmailService.setCustomDispatcher({
      isConfigured: () => true,
      getProviderName: () => 'test_real_provider',
      sendPasswordResetOtp: async (params) => {
        sentEmails.push({
          toEmail: params.toEmail,
          otpCode: params.otpCode,
          ttlMinutes: params.ttlMinutes,
        });
        return { delivered: true, providerName: 'test_real_provider' };
      },
    });

    const statusConfigured = await api('/auth/password-reset/status');
    assert.equal(statusConfigured.status, 200);
    assert.equal(statusConfigured.data.emailServiceConfigured, true);

    // Anti-enumeração: e-mail inexistente responde 200 genérico e não envia nada
    const reqUnknown = await api('/auth/password-reset/request', {
      method: 'POST',
      body: { email: 'naoexiste@praiapay.com.br' },
      ip: '10.0.1.3',
    });
    assert.equal(reqUnknown.status, 200);
    assert.equal(sentEmails.length, 0, 'Não deve enviar e-mail para conta inexistente');

    // Solicitação válida para conta superadmin ativa
    const reqValid = await api('/auth/password-reset/request', {
      method: 'POST',
      body: { email },
      ip: '10.0.1.4',
    });
    assert.equal(reqValid.status, 200);
    assert.equal(reqValid.data.success, true);
    assert.equal(sentEmails.length, 1, 'Deve despachar exatamente 1 OTP real');
    const otp1 = sentEmails[0].otpCode;
    assert.match(otp1, /^\d{6}$/, 'OTP deve ter exatamente 6 dígitos');

    // Verifica que OTP em texto puro NÃO está salvo no banco
    const tokenRow = dbCheck
      .prepare('SELECT * FROM admin_password_reset_tokens WHERE admin_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(admin.id) as any;
    assert.ok(tokenRow, 'Registro de desafio OTP deve existir no banco');
    assert.ok(!String(tokenRow.otp_hash).includes(otp1), 'OTP nunca pode ser armazenado em texto claro');

    // Cooldown ativo impede reenvio imediato
    const reqCooldown = await api('/auth/password-reset/request', {
      method: 'POST',
      body: { email },
      ip: '10.0.1.5',
    });
    assert.equal(reqCooldown.status, 429, 'Reenvio imediato dentro do cooldown deve retornar HTTP 429');
    assert.equal(reqCooldown.data.errorCode, 'RESEND_COOLDOWN_ACTIVE');

    // 1.4 Não permite redefinição apenas informando o e-mail (sem OTP)
    const noOtpRes = await api('/auth/password-reset/confirm', {
      method: 'POST',
      body: { email, newPassword: newPass, confirmPassword: newPass },
      ip: '10.0.1.6',
    });
    assert.equal(noOtpRes.status, 400, 'Redefinição sem OTP deve ser rejeitada');

    // 1.5 Senha fraca rejeitada
    const weakRes = await api('/auth/password-reset/confirm', {
      method: 'POST',
      body: { email, otpCode: otp1, newPassword: '123', confirmPassword: '123' },
      ip: '10.0.1.6',
    });
    assert.equal(weakRes.status, 400);
    assert.equal(weakRes.data.errorCode, 'WEAK_PASSWORD');

    // 1.6 Rejeição de mesma senha atual (sem consumir o OTP válido)
    const samePassRes = await api('/auth/password-reset/confirm', {
      method: 'POST',
      body: { email, otpCode: otp1, newPassword: initialPass, confirmPassword: initialPass },
      ip: '10.0.1.6',
    });
    assert.equal(samePassRes.status, 400);
    assert.equal(samePassRes.data.errorCode, 'SAME_AS_CURRENT');

    // 1.7 OTP incorreto: 3 tentativas invalidam o código; 5 tentativas ativam bloqueio temporário de 15 minutos
    const wrongOtp = otp1 === '000000' ? '999999' : '000000';
    for (let i = 1; i <= 3; i++) {
      const failRes = await api('/auth/password-reset/confirm', {
        method: 'POST',
        body: { email, otpCode: wrongOtp, newPassword: newPass, confirmPassword: newPass },
        ip: `10.0.2.${i}`,
      });
      assert.equal(failRes.status, 400, `Tentativa incorreta ${i} deve retornar 400`);
    }

    // Após 3 tentativas incorretas, o otp1 original foi invalidado mesmo se enviado corretamente agora
    const invalidatedRes = await api('/auth/password-reset/confirm', {
      method: 'POST',
      body: { email, otpCode: otp1, newPassword: newPass, confirmPassword: newPass },
      ip: '10.0.2.4',
    });
    assert.equal(invalidatedRes.status, 400, 'OTP invalidado após 3 erros não pode mais ser usado');

    // 5ª falha aciona lockout temporário de 15 minutos
    const lockRes = await api('/auth/password-reset/confirm', {
      method: 'POST',
      body: { email, otpCode: wrongOtp, newPassword: newPass, confirmPassword: newPass },
      ip: '10.0.2.5',
    });
    assert.equal(lockRes.status, 429, '5ª falha deve ativar bloqueio temporário HTTP 429');
    assert.equal(lockRes.data.locked, true);

    // Durante lockout, nova solicitação de OTP também é bloqueada
    const reqDuringLock = await api('/auth/password-reset/request', {
      method: 'POST',
      body: { email },
      ip: '10.0.2.6',
    });
    assert.equal(reqDuringLock.status, 429, 'Solicitação durante lockout deve retornar HTTP 429');

    // Simula passagem do tempo (expiração do lockout, cooldown e janela de rate limit) no banco isolado
    const emailHash = crypto.createHash('sha256').update(email.toLowerCase()).digest('hex');
    dbCheck.prepare('UPDATE admin_password_reset_lockouts SET locked_until = ? WHERE email_hash = ?').run(Date.now() - 1000, emailHash);
    dbCheck.prepare('UPDATE admin_password_reset_tokens SET created_at = ? WHERE admin_id = ?').run(Date.now() - 120000, admin.id);
    dbCheck.prepare("DELETE FROM device_pin_throttling WHERE composite_key LIKE 'rl:admin_pwd_reset_%'").run();

    // 1.8 Solicita novo OTP e testa expiração
    const reqForExpiry = await api('/auth/password-reset/request', {
      method: 'POST',
      body: { email },
      ip: '10.0.3.1',
    });
    assert.equal(reqForExpiry.status, 200);
    const otpExpired = sentEmails[1].otpCode;
    dbCheck.prepare('UPDATE admin_password_reset_tokens SET expires_at = ? WHERE admin_id = ? AND consumed_at IS NULL').run(Date.now() - 5000, admin.id);

    const expiredConfirm = await api('/auth/password-reset/confirm', {
      method: 'POST',
      body: { email, otpCode: otpExpired, newPassword: newPass, confirmPassword: newPass },
      ip: '10.0.3.2',
    });
    assert.equal(expiredConfirm.status, 400, 'OTP expirado deve ser rejeitado');

    // Libera cooldown e solicita OTP final válido via AdminApiClient
    dbCheck.prepare('UPDATE admin_password_reset_tokens SET created_at = ? WHERE admin_id = ?').run(Date.now() - 120000, admin.id);
    const client = new AdminApiClient(baseUrl);
    const clientReq = await client.requestPasswordReset(email);
    assert.equal(clientReq.success, true, 'AdminApiClient.requestPasswordReset deve funcionar');
    const otpFinal = sentEmails[2].otpCode;

    // 1.9 Redefinição bem-sucedida com OTP válido
    const confirmOk = await client.confirmPasswordReset({
      email,
      otpCode: otpFinal,
      newPassword: newPass,
      confirmPassword: newPass,
    });
    assert.equal(confirmOk.success, true, 'Redefinição com OTP válido deve suceder');
    assert.equal(confirmOk.statusCode, 200);

    // Reutilização do mesmo OTP (uso único) deve falhar
    const reuseRes = await client.confirmPasswordReset({
      email,
      otpCode: otpFinal,
      newPassword: 'Admin#Another2026!',
      confirmPassword: 'Admin#Another2026!',
    });
    assert.equal(reuseRes.success, false, 'OTP de uso único não pode ser reutilizado');

    // Sessão anterior foi invalidada imediatamente via token_version + 1
    const meAfter = await api('/auth/me', { token: oldToken });
    assert.equal(meAfter.status, 401, 'Token de sessão anterior deve ser revogado imediatamente (HTTP 401)');

    // Senha antiga não autentica mais; nova senha autentica normalmente
    const loginOldPass = await api('/auth/login', {
      method: 'POST',
      body: { email, password: initialPass },
    });
    assert.equal(loginOldPass.status, 401, 'Senha antiga não pode mais autenticar');

    const loginNewPass = await api('/auth/login', {
      method: 'POST',
      body: { email, password: newPass },
    });
    assert.equal(loginNewPass.status, 200, 'Nova senha deve autenticar com sucesso');

    // Verifica trilha de auditoria e ausência de vazamento de senhas/OTPs/hashes
    const auditRows = dbCheck
      .prepare('SELECT action, admin_email, previous_state, new_state, justification FROM admin_audit_log WHERE target_id = ?')
      .all(admin.id) as any[];
    const actions = new Set(auditRows.map((r) => r.action));
    assert.ok(actions.has('admin_password_reset_dispatch_failed'), 'Auditoria deve registrar falha de envio');
    assert.ok(actions.has('admin_password_reset_requested'), 'Auditoria deve registrar solicitação');
    assert.ok(actions.has('admin_password_reset_failed'), 'Auditoria deve registrar tentativa falha');
    assert.ok(actions.has('admin_password_reset_locked'), 'Auditoria deve registrar bloqueio temporário');
    assert.ok(actions.has('admin_password_reset_completed'), 'Auditoria deve registrar conclusão da redefinição');

    const auditDump = JSON.stringify(auditRows);
    assert.ok(!auditDump.includes(initialPass), 'Auditoria não pode conter senha antiga');
    assert.ok(!auditDump.includes(newPass), 'Auditoria não pode conter senha nova');
    assert.ok(!auditDump.includes(otp1) && !auditDump.includes(otpFinal), 'Auditoria não pode conter OTP');
    assert.ok(!auditDump.includes(email), 'Auditoria deve mascarar o e-mail');

    dbCheck.close();
    console.log('✔ Suíte HTTP + SQLite aprovada com sucesso!');
  } finally {
    adminEmailService.setCustomDispatcher(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sqliteOperationsStorage.close();
  }
}

async function runPostgresMigration011AndParityTests() {
  console.log('=== 2. TESTES POSTGRESQL (PGLITE + MIGRAÇÃO 011) ===');
  const { pool, cleanup } = await createIsolatedTempPostgresPool();

  try {
    const { runPendingMigrations, resolveDefaultMigrationsDirectory } = await import('../src/db/migrator.js');
    const { PostgresOperationsStorage } = await import('../src/server/storage/PostgresOperationsStorage.js');

    const migrationsDir = resolveDefaultMigrationsDirectory();
    await runPendingMigrations(pool, migrationsDir);
    // Re-executa para validar idempotência da migração 011
    await runPendingMigrations(pool, migrationsDir);

    const pgStorage = new PostgresOperationsStorage(pool as any);
    await pgStorage.assertSchemaReady();

    const email = `pg_admin_rec_${Date.now()}@praiapay.com.br`;
    const initialPass = 'PgAdmin#Init2026!';
    const newPass = 'PgAdmin#Reset2026!';

    const created = await pgStorage.createAdminUser({
      email,
      name: 'PG Superadmin',
      role: 'superadmin',
      password: initialPass,
    });
    assert.equal(created.tokenVersion, 1);

    const challenge = await pgStorage.createAdminPasswordResetChallenge({
      email,
      ipAddress: '127.0.0.1',
      ttlSeconds: 600,
      cooldownSeconds: 60,
      maxAttempts: 3,
    });
    assert.equal(challenge.created, true);
    assert.ok(challenge.otpCode && /^\d{6}$/.test(challenge.otpCode));

    // Rejeita OTP errado
    const wrongOtp = challenge.otpCode === '111111' ? '222222' : '111111';
    const failConfirm = await pgStorage.confirmAdminPasswordResetWithOtp({
      email,
      otpCode: wrongOtp,
      newPassword: newPass,
      ipAddress: '127.0.0.1',
    });
    assert.equal(failConfirm.success, false);
    assert.equal(failConfirm.remainingAttempts, 2);

    // Aceita OTP válido e incrementa token_version
    const okConfirm = await pgStorage.confirmAdminPasswordResetWithOtp({
      email,
      otpCode: challenge.otpCode!,
      newPassword: newPass,
      ipAddress: '127.0.0.1',
    });
    assert.equal(okConfirm.success, true);
    assert.equal(okConfirm.admin?.tokenVersion, 2, 'token_version deve incrementar em PostgreSQL');

    // Uso único: não permite reutilizar o OTP
    const reuse = await pgStorage.confirmAdminPasswordResetWithOtp({
      email,
      otpCode: challenge.otpCode!,
      newPassword: 'PgAdmin#Other2026!',
      ipAddress: '127.0.0.1',
    });
    assert.equal(reuse.success, false);

    // Autenticação: antiga falha, nova funciona
    const oldAuth = await pgStorage.authenticateAdmin(email, initialPass, '127.0.0.1');
    assert.equal(oldAuth.success, false);
    const newAuth = await pgStorage.authenticateAdmin(email, newPass, '127.0.0.1');
    assert.equal(newAuth.success, true);

    console.log('✔ Suíte PostgreSQL (Migração 011 + Paridade OTP) aprovada com sucesso!');
  } finally {
    await cleanup();
  }
}

function runFrontendVerification() {
  console.log('=== 3. VERIFICAÇÃO DA INTERFACE DE LOGIN ADMINISTRATIVO ===');
  const adminUi = fs.readFileSync(
    path.resolve(process.cwd(), 'src/apps/AppPraiaPayAdmin.tsx'),
    'utf-8'
  );
  assert.ok(adminUi.includes('Esqueci minha senha'), 'Tela de login deve conter opção Esqueci minha senha');
  assert.ok(
    adminUi.includes('admin-recovery-email-unconfigured'),
    'Tela de recuperação deve informar claramente quando o serviço real de e-mail não está configurado'
  );
  assert.ok(
    adminUi.includes('admin-recovery-otp-input'),
    'Tela de recuperação deve exigir código OTP de 6 dígitos'
  );
  console.log('✔ Verificação da interface aprovada!');
}

async function main() {
  const officialOps = path.resolve(process.cwd(), '.data/praiapay_operations.sqlite');
  const officialVerif = path.resolve(process.cwd(), '.data/praiapay_verification.sqlite');
  const opsBefore = sha256File(officialOps);
  const verifBefore = sha256File(officialVerif);

  try {
    await runHttpAndSqliteTests();
    await runPostgresMigration011AndParityTests();
    runFrontendVerification();

    const opsAfter = sha256File(officialOps);
    const verifAfter = sha256File(officialVerif);
    assert.equal(opsAfter, opsBefore, 'Banco oficial de operações não pode ser alterado');
    assert.equal(verifAfter, verifBefore, 'Banco oficial de verificação não pode ser alterado');

    console.log('\n🎉 TODOS OS TESTES DE RECUPERAÇÃO DE SENHA ADMINISTRATIVA PASSARAM!');
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.unlinkSync(`${testDbPath}${suffix}`);
      } catch {}
    }
  }
}

main().catch((err) => {
  console.error('❌ FALHA NOS TESTES DE RECUPERAÇÃO DE SENHA ADMINISTRATIVA:', err);
  process.exit(1);
});
