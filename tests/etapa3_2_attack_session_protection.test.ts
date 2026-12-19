/**
 * PRAIAPAY — Suíte de Testes de Segurança (Etapa 3.2)
 *
 * Valida em ambiente isolado (SQLite temporário e PostgreSQL PGlite isolado)
 * todas as 5 correções de proteção contra ataques e segurança de sessões:
 * 1. Identificação segura de IP (`trust proxy = 1` + `req.ip`, sem confiar diretamente em `X-Forwarded-For`).
 * 2. Rate limits persistentes nos endpoints críticos (login admin/operador, troca de senha, OTP/email verify,
 *    token/validate, qr/validate, comandas/checkin e orders), mantendo fluxos legítimos intactos.
 * 3. Reinicialização correta de `failed_login_attempts` após expiração de `locked_until` em `operator_accounts`.
 * 4. Rejeição de tokens de autenticação em URLs/query strings (`?token=...`).
 * 5. Lista explícita de origens CORS autorizadas (sem wildcard `*`, bloqueando origens não autorizadas).
 */

import { isolatedTestDb } from './helpers/isolatedTestDb.js';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { strict as assert } from 'node:assert';
import http from 'node:http';
import express from 'express';
import { operationsRouter, getClientIp } from '../src/server/operationsRoutes.js';
import { adminRouter } from '../src/server/adminRoutes.js';
import { verificationRouter } from '../src/server/verificationRoutes.js';
import { createCorsMiddleware, resolveAllowedCorsOrigins } from '../src/server/corsConfig.js';
import { SqliteOperationsStorage, sqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { PostgresOperationsStorage } from '../src/server/storage/PostgresOperationsStorage.js';
import { PostgresVerificationStorage } from '../src/server/storage/PostgresVerificationStorage.js';
import { SqliteVerificationStorage } from '../src/server/storage/SqliteVerificationStorage.js';
import { runPendingMigrations } from '../src/db/migrator.js';
import { serverVerificationService } from '../src/server/serverVerificationService.js';
import { sessionService } from '../src/server/sessionService.js';
import { qrCodeSecurityService } from '../src/server/qrCodeSecurityService.js';
import { INITIAL_KIOSKS } from '../src/data/kiosksData.js';

async function runTests() {
  console.log('==================================================================');
  console.log('PRAIAPAY — TESTES DE PROTEÇÃO CONTRA ATAQUES E SESSÕES (ETAPA 3.2)');
  console.log('==================================================================\n');

  let pgHandle: Awaited<ReturnType<typeof createIsolatedTempPostgresPool>> | null = null;
  let pgOps: PostgresOperationsStorage | null = null;

  try {
    await sqliteOperationsStorage.seedInitialKiosksIfEmpty(INITIAL_KIOSKS);
    const kioskA = `kiosk_sec32_${Date.now()}`;
    await sqliteOperationsStorage.createKiosk!({
      id: kioskA,
      code: 'SEC32',
      name: 'Quiosque Sec 3.2',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-3232',
      email: 'sec32@praiapay.test',
      region: 'Sudeste',
      totalUmbrellas: 5,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 10,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      managerName: 'Gestor Sec32',
      managerPin: '1234',
      rating: 5,
      menu: [],
      umbrellas: [1, 2].map((n) => ({
        umbrellaNumber: n,
        qrCodeHash: `QR-${kioskA}-${n}`,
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
    const umbrellaA = await sqliteOperationsStorage.getUmbrella(kioskA, 1);
    assert(umbrellaA, 'Guarda-sol 1 existente no quiosque de teste');

    // ========================================================================
    // 1. IDENTIFICAÇÃO SEGURA DE IP (req.ip + trust proxy 1, sem XFF spoofing)
    // ========================================================================
    console.log('1. Testando identificação de IP via req.ip e proteção contra spoofing de X-Forwarded-For...');

    // Servidor sem trust proxy (simula conexão direta): X-Forwarded-For falso NÃO pode alterar IP detectado
    const directApp = express();
    directApp.get('/ip', (req, res) => {
      res.json({ ip: getClientIp(req) });
    });
    const directServer = http.createServer(directApp);
    await new Promise<void>((r) => directServer.listen(0, '127.0.0.1', () => r()));
    const directPort = (directServer.address() as any).port;

    try {
      const spoofRes = await fetch(`http://127.0.0.1:${directPort}/ip`, {
        headers: { 'x-forwarded-for': '203.0.113.99, 198.51.100.44' },
      });
      const spoofJson = await spoofRes.json();
      assert.equal(
        spoofJson.ip,
        '127.0.0.1',
        'Sem proxy confiável, cabeçalho X-Forwarded-For arbitrário é ignorado e retorna IP real do socket'
      );
    } finally {
      await new Promise<void>((r) => directServer.close(() => r()));
    }

    // Servidor com trust proxy = 1 (padrão Cloud Run / Nginx do server.ts):
    // Atacante injeta IP falso à esquerda ("1.2.3.4"), proxy real anexa IP real à direita ("203.0.113.55").
    // getClientIp NÃO deve confiar no primeiro elemento (spoofado), usando req.ip = 203.0.113.55.
    const proxyApp = express();
    proxyApp.set('trust proxy', 1);
    proxyApp.get('/ip', (req, res) => {
      res.json({ ip: getClientIp(req) });
    });
    const proxyServer = http.createServer(proxyApp);
    await new Promise<void>((r) => proxyServer.listen(0, '127.0.0.1', () => r()));
    const proxyPort = (proxyServer.address() as any).port;

    try {
      const chainRes = await fetch(`http://127.0.0.1:${proxyPort}/ip`, {
        headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.55' },
      });
      const chainJson = await chainRes.json();
      assert.equal(
        chainJson.ip,
        '203.0.113.55',
        'Com trust proxy = 1, req.ip resolve o salto real do cliente e ignora prefixo falsificado'
      );
    } finally {
      await new Promise<void>((r) => proxyServer.close(() => r()));
    }
    console.log('✅ SUCESSO: Teste 1 passou!\n');

    // ========================================================================
    // 2. RATE LIMITS PERSISTENTES NOS ENDPOINTS CRÍTICOS (SQLite + PostgreSQL)
    // ========================================================================
    console.log('2. Testando rate limits persistentes (HTTP 429 + Retry-After) nos endpoints críticos...');

    const adminUser = await sqliteOperationsStorage.createAdminUser({
      email: `sec32_admin_${Date.now()}@praiapay.com.br`,
      name: 'Admin RateLimit',
      password: 'Admin@StrongPass2026!',
      role: 'superadmin',
    });
    const operatorUser = await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskA,
      username: `op_sec32_${Date.now()}`,
      password: 'Operator@StrongPass2026!',
      role: 'proprietario',
      name: 'Operador Sec32',
      mustChangePassword: false,
    });
    const adminToken = sessionService.createAdminToken({
      adminId: adminUser.id,
      email: adminUser.email,
      name: adminUser.name,
      role: adminUser.role,
      tokenVersion: adminUser.tokenVersion,
    });
    const operatorToken = sessionService.createOperatorToken({
      kioskId: kioskA,
      operatorId: operatorUser.id,
      name: operatorUser.name,
      role: operatorUser.role as 'proprietario' | 'gerente' | 'supervisor' | 'atendente',
      tokenVersion: operatorUser.tokenVersion,
    });

    const apiApp = express();
    apiApp.set('trust proxy', 1);
    apiApp.use(express.json());
    apiApp.use('/api/verification', verificationRouter);
    apiApp.use('/api/admin', adminRouter);
    apiApp.use('/api', operationsRouter);

    const apiServer = http.createServer(apiApp);
    await new Promise<void>((r) => apiServer.listen(0, '127.0.0.1', () => r()));
    const apiPort = (apiServer.address() as any).port;
    const baseUrl = `http://127.0.0.1:${apiPort}/api`;

    try {
      // Helper para simular IP de cliente distinto via proxy hop único para isolar contadores por teste
      const withClientIp = (ip: string) => ({
        'Content-Type': 'application/json',
        'x-forwarded-for': ip,
      });

      // 2a. POST /api/admin/auth/login (limite 20/min)
      for (let i = 1; i <= 20; i++) {
        const res = await fetch(`${baseUrl}/admin/auth/login`, {
          method: 'POST',
          headers: withClientIp('192.0.2.10'),
          body: JSON.stringify({ email: `no_such_admin_${i}@x.com`, password: 'wrong' }),
        });
        assert.equal(res.status, 401, `Admin login ${i}/20 retorna 401`);
      }
      const adminLoginBlocked = await fetch(`${baseUrl}/admin/auth/login`, {
        method: 'POST',
        headers: withClientIp('192.0.2.10'),
        body: JSON.stringify({ email: adminUser.email, password: 'Admin@StrongPass2026!' }),
      });
      assert.equal(adminLoginBlocked.status, 429, '21º login admin no minuto bloqueado com HTTP 429');
      assert(adminLoginBlocked.headers.get('retry-after'), 'Inclui Retry-After no bloqueio de admin login');

      // 2b. POST /api/auth/operator/session (limite 20/min)
      for (let i = 1; i <= 20; i++) {
        const res = await fetch(`${baseUrl}/auth/operator/session`, {
          method: 'POST',
          headers: withClientIp('192.0.2.11'),
          body: JSON.stringify({ username: `nonexistent_${i}`, password: 'wrong' }),
        });
        assert.equal(res.status, 401, `Operator login ${i}/20 retorna 401`);
      }
      const opLoginBlocked = await fetch(`${baseUrl}/auth/operator/session`, {
        method: 'POST',
        headers: withClientIp('192.0.2.11'),
        body: JSON.stringify({ username: operatorUser.username, password: 'Operator@StrongPass2026!' }),
      });
      assert.equal(opLoginBlocked.status, 429, '21º login de operador bloqueado com HTTP 429');
      assert(opLoginBlocked.headers.get('retry-after'), 'Inclui Retry-After no bloqueio de operator login');

      // 2c. POST /api/admin/auth/change-password (limite 25/min)
      for (let i = 1; i <= 25; i++) {
        const res = await fetch(`${baseUrl}/admin/auth/change-password`, {
          method: 'POST',
          headers: { ...withClientIp('192.0.2.12'), Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({}),
        });
        assert.equal(res.status, 400, `Admin change-password ${i}/25 valida payload`);
      }
      const adminPwdBlocked = await fetch(`${baseUrl}/admin/auth/change-password`, {
        method: 'POST',
        headers: { ...withClientIp('192.0.2.12'), Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({}),
      });
      assert.equal(adminPwdBlocked.status, 429, '26º admin change-password bloqueado com HTTP 429');
      assert(adminPwdBlocked.headers.get('retry-after'), 'Inclui Retry-After');

      // 2d. POST /api/auth/operator/change-password (limite 25/min)
      for (let i = 1; i <= 25; i++) {
        const res = await fetch(`${baseUrl}/auth/operator/change-password`, {
          method: 'POST',
          headers: { ...withClientIp('192.0.2.13'), Authorization: `Bearer ${operatorToken}` },
          body: JSON.stringify({}),
        });
        assert.equal(res.status, 400, `Operator change-password ${i}/25 valida payload`);
      }
      const opPwdBlocked = await fetch(`${baseUrl}/auth/operator/change-password`, {
        method: 'POST',
        headers: { ...withClientIp('192.0.2.13'), Authorization: `Bearer ${operatorToken}` },
        body: JSON.stringify({}),
      });
      assert.equal(opPwdBlocked.status, 429, '26º operator change-password bloqueado com HTTP 429');

      // 2e. POST /api/verification/otp/verify (limite 15/min)
      for (let i = 1; i <= 15; i++) {
        const res = await fetch(`${baseUrl}/verification/otp/verify`, {
          method: 'POST',
          headers: withClientIp('192.0.2.14'),
          body: JSON.stringify({
            targetType: 'cliente',
            targetId: 'gs_rl_test',
            verificationId: 'nonexistent',
            code: '123456',
          }),
        });
        assert.equal(res.status, 404, `OTP verify ${i}/15 retorna 404`);
      }
      const otpVerifyBlocked = await fetch(`${baseUrl}/verification/otp/verify`, {
        method: 'POST',
        headers: withClientIp('192.0.2.14'),
        body: JSON.stringify({
          targetType: 'cliente',
          targetId: 'gs_rl_test',
          verificationId: 'nonexistent',
          code: '123456',
        }),
      });
      assert.equal(otpVerifyBlocked.status, 429, '16º otp/verify bloqueado com HTTP 429');
      assert(otpVerifyBlocked.headers.get('retry-after'), 'Inclui Retry-After em otp/verify');

      // 2f. POST /api/verification/email/verify (limite 15/min)
      for (let i = 1; i <= 15; i++) {
        const res = await fetch(`${baseUrl}/verification/email/verify`, {
          method: 'POST',
          headers: withClientIp('192.0.2.15'),
          body: JSON.stringify({
            targetType: 'quiosque_responsavel',
            targetId: 'k_rl_test',
            verificationId: 'nonexistent',
            code: '123456',
          }),
        });
        assert.equal(res.status, 404, `Email verify ${i}/15 retorna 404`);
      }
      const emailVerifyBlocked = await fetch(`${baseUrl}/verification/email/verify`, {
        method: 'POST',
        headers: withClientIp('192.0.2.15'),
        body: JSON.stringify({
          targetType: 'quiosque_responsavel',
          targetId: 'k_rl_test',
          verificationId: 'nonexistent',
          code: '123456',
        }),
      });
      assert.equal(emailVerifyBlocked.status, 429, '16º email/verify bloqueado com HTTP 429');

      // 2g. POST /api/verification/token/validate (limite 30/min)
      for (let i = 1; i <= 30; i++) {
        const res = await fetch(`${baseUrl}/verification/token/validate`, {
          method: 'POST',
          headers: withClientIp('192.0.2.16'),
          body: JSON.stringify({ serverToken: null }),
        });
        assert.equal(res.status, 403, `Token validate ${i}/30 retorna 403`);
      }
      const tokenValidateBlocked = await fetch(`${baseUrl}/verification/token/validate`, {
        method: 'POST',
        headers: withClientIp('192.0.2.16'),
        body: JSON.stringify({ serverToken: null }),
      });
      assert.equal(tokenValidateBlocked.status, 429, '31º token/validate bloqueado com HTTP 429');

      // 2h. POST & GET /api/qr/validate (limite 30/min)
      for (let i = 1; i <= 30; i++) {
        const res = await fetch(`${baseUrl}/qr/validate`, {
          method: 'POST',
          headers: withClientIp('192.0.2.17'),
          body: JSON.stringify({ token: 'malformed' }),
        });
        assert.equal(res.status, 400, `QR validate ${i}/30 retorna 400`);
      }
      const qrPostBlocked = await fetch(`${baseUrl}/qr/validate`, {
        method: 'POST',
        headers: withClientIp('192.0.2.17'),
        body: JSON.stringify({ token: 'malformed' }),
      });
      assert.equal(qrPostBlocked.status, 429, '31º POST /qr/validate bloqueado com HTTP 429');
      const qrGetBlocked = await fetch(`${baseUrl}/qr/validate?token=malformed`, {
        headers: { 'x-forwarded-for': '192.0.2.17' },
      });
      assert.equal(qrGetBlocked.status, 429, 'GET /qr/validate compartilha limite persistente por IP');

      // 2i. POST /api/comandas/checkin (limite 20/min)
      for (let i = 1; i <= 20; i++) {
        const res = await fetch(`${baseUrl}/comandas/checkin`, {
          method: 'POST',
          headers: withClientIp('192.0.2.18'),
          body: JSON.stringify({}),
        });
        assert.equal(res.status, 400, `Checkin ${i}/20 valida payload`);
      }
      const checkinBlocked = await fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: withClientIp('192.0.2.18'),
        body: JSON.stringify({}),
      });
      assert.equal(checkinBlocked.status, 429, '21º /comandas/checkin bloqueado com HTTP 429');

      // 2j. POST /api/orders (limite 60/min; preserva envios legítimos de múltiplos itens)
      for (let i = 1; i <= 60; i++) {
        const res = await fetch(`${baseUrl}/orders`, {
          method: 'POST',
          headers: { ...withClientIp('192.0.2.19'), Authorization: `Bearer ${operatorToken}` },
          body: JSON.stringify({ kioskId: kioskA }),
        });
        assert.equal(res.status, 400, `Orders ${i}/60 processado sem bloqueio prematuro`);
      }
      const ordersBlocked = await fetch(`${baseUrl}/orders`, {
        method: 'POST',
        headers: { ...withClientIp('192.0.2.19'), Authorization: `Bearer ${operatorToken}` },
        body: JSON.stringify({ kioskId: kioskA }),
      });
      assert.equal(ordersBlocked.status, 429, '61º /orders bloqueado com HTTP 429');
      assert(ordersBlocked.headers.get('retry-after'), 'Inclui Retry-After em /orders');

      // Verifica persistência real no SQLite entre novas instâncias de storage
      const opsReopened = new SqliteOperationsStorage(isolatedTestDb.operationsDbPath);
      const persistedCheck = await opsReopened.checkRateLimit('rl:admin_login:ip:192.0.2.10', 20, 60);
      assert.equal(persistedCheck.isAllowed, false, 'Rate limit permanece bloqueado após reabertura do SQLite');
      opsReopened.close();

      const verifReopened = new SqliteVerificationStorage(isolatedTestDb.verificationDbPath);
      const verifPersistedCheck = await verifReopened.checkRateLimit('endpoint:otp_verify:ip:192.0.2.14', 15, 60);
      assert.equal(verifPersistedCheck.isAllowed, false, 'Rate limit de verificação persiste após reabertura do SQLite');
      verifReopened.close();

      // ======================================================================
      // 4. REMOÇÃO DE TOKENS DE AUTENTICAÇÃO EM URLs / QUERY STRINGS
      // ======================================================================
      console.log('4. Testando bloqueio de tokens de autenticação em URL/querystring (?token=...)...');

      const adminQueryTokenRes = await fetch(
        `${baseUrl}/admin/auth/me?token=${encodeURIComponent(adminToken)}`
      );
      assert.equal(
        adminQueryTokenRes.status,
        401,
        'Token de administrador em ?token= deve ser estritamente rejeitado (401)'
      );
      const adminHeaderTokenRes = await fetch(`${baseUrl}/admin/auth/me`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(adminHeaderTokenRes.status, 200, 'Token de administrador via Bearer header funciona normalmente');

      const validComandaToken = sessionService.createComandaToken({
        kioskId: kioskA,
        umbrellaNumber: 1,
        phoneHash: 'abc123hash',
      });
      const comandaQueryTokenRes = await fetch(
        `${baseUrl}/comandas/my-active?token=${encodeURIComponent(validComandaToken)}`
      );
      assert.equal(
        comandaQueryTokenRes.status,
        401,
        'Token de comanda em ?token= deve ser estritamente rejeitado (401)'
      );

      const ordersQueryTokenRes = await fetch(
        `${baseUrl}/orders?kioskId=${encodeURIComponent(kioskA)}&token=${encodeURIComponent(operatorToken)}`
      );
      assert.equal(
        ordersQueryTokenRes.status,
        401,
        'Token de operador em ?token= deve ser estritamente rejeitado (401)'
      );

      // Fluxo legítimo de QR público (não é token de sessão) deve continuar operando normalmente
      const validQrToken = qrCodeSecurityService.signUmbrellaToken({
        kioskId: kioskA,
        umbrellaId: umbrellaA.umbrellaId!,
        umbrellaNumber: 1,
        qrVersion: umbrellaA.qrVersion || 1,
      });
      const publicQrGetRes = await fetch(
        `${baseUrl}/qr/validate?token=${encodeURIComponent(validQrToken)}`,
        { headers: { 'x-forwarded-for': '192.0.2.99' } }
      );
      assert.equal(publicQrGetRes.status, 200, 'Validação pública de QR Code continua funcional');
      console.log('✅ SUCESSO: Testes 2 e 4 passaram!\n');
    } finally {
      await new Promise<void>((r) => apiServer.close(() => r()));
    }

    // ========================================================================
    // 3. REINICIALIZAÇÃO DE failed_login_attempts APÓS EXPIRAÇÃO DO LOCKOUT
    // ========================================================================
    console.log('3. Testando reinicialização de failed_login_attempts após expiração do lockout (SQLite + PostgreSQL)...');

    // 3a. SQLite: authenticateOperator e changeOperatorPassword
    const sqliteLockOpUsername = `lock_reset_sqlite_${Date.now()}`;
    const sqliteLockOp = await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskA,
      username: sqliteLockOpUsername,
      password: 'ValidOp@Password2026!',
      role: 'gerente',
      name: 'Operador Lock Reset',
      mustChangePassword: false,
    });

    for (let i = 1; i <= 5; i++) {
      const r = await sqliteOperationsStorage.authenticateOperator(sqliteLockOpUsername, 'WrongPass#1');
      assert.equal(r.success, false);
      if (i < 5) assert(!r.locked, `Tentativa ${i}/4 ainda não bloqueia`);
      else assert.equal(r.locked, true, '5ª tentativa bloqueia a conta');
    }

    // Expira o lockout manualmente no banco temporário isolado
    const expiredTs = Date.now() - 10_000;
    (sqliteOperationsStorage as any).db
      .prepare('UPDATE operator_accounts SET locked_until = ? WHERE id = ?')
      .run(expiredTs, sqliteLockOp.id);

    // 1ª falha após expiração: DEVE reiniciar para 1 (não re-bloquear imediatamente!)
    const firstAfterExpiry = await sqliteOperationsStorage.authenticateOperator(sqliteLockOpUsername, 'WrongPass#2');
    assert.equal(firstAfterExpiry.success, false);
    assert(!firstAfterExpiry.locked, '1ª falha após expiração do lockout NÃO pode re-bloquear imediatamente');
    const sqliteRowAfter1 = (sqliteOperationsStorage as any).db
      .prepare('SELECT failed_login_attempts, locked_until FROM operator_accounts WHERE id = ?')
      .get(sqliteLockOp.id);
    assert.equal(Number(sqliteRowAfter1.failed_login_attempts), 1, 'failed_login_attempts reiniciado para 1');
    assert.equal(Number(sqliteRowAfter1.locked_until), 0, 'locked_until limpo após reinicialização');

    // Testa também changeOperatorPassword após expiração de lockout
    for (let i = 2; i <= 5; i++) {
      await sqliteOperationsStorage.changeOperatorPassword({
        operatorId: sqliteLockOp.id,
        kioskId: kioskA,
        currentPassword: 'WrongCurrentPassword!',
        newPassword: 'AnotherStrong@Pass2026!',
      });
    }
    const lockedRow = (sqliteOperationsStorage as any).db
      .prepare('SELECT locked_until FROM operator_accounts WHERE id = ?')
      .get(sqliteLockOp.id);
    assert(Number(lockedRow.locked_until) > Date.now(), 'Conta bloqueada novamente após atingir 5 falhas');

    (sqliteOperationsStorage as any).db
      .prepare('UPDATE operator_accounts SET locked_until = ? WHERE id = ?')
      .run(Date.now() - 5_000, sqliteLockOp.id);

    const pwdFirstAfterExpiry = await sqliteOperationsStorage.changeOperatorPassword({
      operatorId: sqliteLockOp.id,
      kioskId: kioskA,
      currentPassword: 'WrongCurrentPassword!',
      newPassword: 'AnotherStrong@Pass2026!',
    });
    assert.equal(pwdFirstAfterExpiry.success, false);
    assert(!pwdFirstAfterExpiry.locked, 'changeOperatorPassword não re-bloqueia na 1ª falha pós-expiração');
    const sqliteRowAfterPwdReset = (sqliteOperationsStorage as any).db
      .prepare('SELECT failed_login_attempts FROM operator_accounts WHERE id = ?')
      .get(sqliteLockOp.id);
    assert.equal(Number(sqliteRowAfterPwdReset.failed_login_attempts), 1, 'Contador reiniciado para 1 em changeOperatorPassword');

    // 3b. PostgreSQL (PGlite isolado): rate limit + operator lockout reset
    pgHandle = await createIsolatedTempPostgresPool();
    await runPendingMigrations(pgHandle.pool as any);
    const pgOpsInstance = new PostgresOperationsStorage(pgHandle.pool as any);
    pgOps = pgOpsInstance;
    const pgVerif = new PostgresVerificationStorage(pgHandle.pool as any);

    await pgOpsInstance.seedInitialKiosksIfEmpty(INITIAL_KIOSKS);
    const pgKioskId = INITIAL_KIOSKS[0].id;
    const pgUsername = `pg_lock_reset_${Date.now()}`;
    const pgOp = await pgOpsInstance.createOperatorAccount({
      kioskId: pgKioskId,
      username: pgUsername,
      password: 'ValidPgOp@Password2026!',
      role: 'gerente',
      name: 'Operador PG Reset',
      mustChangePassword: false,
    });

    for (let i = 1; i <= 5; i++) {
      const authRes = await pgOpsInstance.authenticateOperator(pgUsername, 'WrongPgPass!');
      assert.equal(authRes.success, false);
      if (i === 5) assert.equal(authRes.locked, true, 'PG: 5ª tentativa bloqueia conta');
    }

    await pgHandle.pool.query('UPDATE operator_accounts SET locked_until = $1 WHERE id = $2', [
      Date.now() - 10_000,
      pgOp.id,
    ]);

    const pgFirstAfterExpiry = await pgOpsInstance.authenticateOperator(pgUsername, 'WrongPgPassAgain!');
    assert.equal(pgFirstAfterExpiry.success, false);
    assert(!pgFirstAfterExpiry.locked, 'PG: 1ª falha após expiração não re-bloqueia imediatamente');
    const pgRow = await pgHandle.pool.query(
      'SELECT failed_login_attempts, locked_until FROM operator_accounts WHERE id = $1',
      [pgOp.id]
    );
    assert.equal(Number(pgRow.rows[0].failed_login_attempts), 1, 'PG: failed_login_attempts reiniciado para 1');
    assert.equal(Number(pgRow.rows[0].locked_until), 0, 'PG: locked_until limpo');

    // PG rate limit check
    for (let i = 1; i <= 3; i++) {
      const rlRes = await pgOpsInstance.checkRateLimit('rl:pg_test:192.0.2.50', 3, 60);
      assert.equal(rlRes.isAllowed, true);
    }
    const pgRlBlocked = await pgOpsInstance.checkRateLimit('rl:pg_test:192.0.2.50', 3, 60);
    assert.equal(pgRlBlocked.isAllowed, false, 'PG checkRateLimit bloqueia após exceder limite');

    const pgVerifRl1 = await pgVerif.checkRateLimit('endpoint:otp_verify:ip:192.0.2.50', 1, 60);
    assert.equal(pgVerifRl1.isAllowed, true);
    const pgVerifRl2 = await pgVerif.checkRateLimit('endpoint:otp_verify:ip:192.0.2.50', 1, 60);
    assert.equal(pgVerifRl2.isAllowed, false, 'PG verification checkRateLimit bloqueia na 2ª tentativa');
    console.log('✅ SUCESSO: Teste 3 (SQLite e PostgreSQL) passou!\n');

    // ========================================================================
    // 5. POLÍTICA CORS COM LISTA EXPLÍCITA DE ORIGENS AUTORIZADAS
    // ========================================================================
    console.log('5. Testando lista explícita de origens CORS autorizadas...');

    const resolvedProdOrigins = resolveAllowedCorsOrigins({
      isProduction: true,
      env: {
        NODE_ENV: 'production',
        APP_URL: 'https://app.praiapay.com.br/login',
        CORS_ALLOWED_ORIGINS: '*, https://admin.praiapay.com.br, null, http://localhost:5173',
      } as NodeJS.ProcessEnv,
    });
    assert(resolvedProdOrigins.has('https://app.praiapay.com.br'), 'APP_URL normalizada na allowlist');
    assert(resolvedProdOrigins.has('https://admin.praiapay.com.br'), 'CORS_ALLOWED_ORIGINS incluída na allowlist');
    assert(!resolvedProdOrigins.has('*'), 'Wildcard * estritamente ignorado');

    const corsApp = express();
    corsApp.use(
      createCorsMiddleware({
        isProduction: true,
        env: {
          NODE_ENV: 'production',
          APP_URL: 'https://app.praiapay.com.br',
          CORS_ALLOWED_ORIGINS: 'https://admin.praiapay.com.br',
        } as NodeJS.ProcessEnv,
      })
    );
    corsApp.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
    corsApp.post('/api/orders', (_req, res) => res.json({ success: true }));

    const corsServer = http.createServer(corsApp);
    await new Promise<void>((r) => corsServer.listen(0, '127.0.0.1', () => r()));
    const corsPort = (corsServer.address() as any).port;
    const corsBase = `http://127.0.0.1:${corsPort}`;

    try {
      // Sem header Origin (curl / servidor): permitido
      const noOriginRes = await fetch(`${corsBase}/api/health`);
      assert.equal(noOriginRes.status, 200);
      assert.equal(noOriginRes.headers.get('access-control-allow-origin'), null);

      // Origem explícita autorizada: preflight OPTIONS + GET
      const allowedPreflight = await fetch(`${corsBase}/api/orders`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://admin.praiapay.com.br' },
      });
      assert.equal(allowedPreflight.status, 204);
      assert.equal(
        allowedPreflight.headers.get('access-control-allow-origin'),
        'https://admin.praiapay.com.br'
      );
      const allowedHeaders = allowedPreflight.headers.get('access-control-allow-headers') || '';
      assert(allowedHeaders.includes('X-Admin-Token'), 'Preflight permite X-Admin-Token');
      assert(allowedHeaders.includes('X-Operator-Token'), 'Preflight permite X-Operator-Token');
      assert(allowedHeaders.includes('X-Comanda-Token'), 'Preflight permite X-Comanda-Token');
      assert(allowedHeaders.includes('X-Device-Id'), 'Preflight permite X-Device-Id');

      // Origem maliciosa não autorizada: preflight e API bloqueados com 403 e zero ACAO
      const evilPreflight = await fetch(`${corsBase}/api/orders`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.attacker.com' },
      });
      assert.equal(evilPreflight.status, 403, 'Preflight de origem não autorizada bloqueado com 403');
      assert.equal(evilPreflight.headers.get('access-control-allow-origin'), null);

      const evilGet = await fetch(`${corsBase}/api/health`, {
        headers: { Origin: 'https://evil.attacker.com' },
      });
      assert.equal(evilGet.status, 403, 'GET de origem não autorizada bloqueado com 403');
      assert.equal(evilGet.headers.get('access-control-allow-origin'), null);

      // Em produção, dev origin localhost:5173 NÃO autorizado automaticamente
      const devOriginInProd = await fetch(`${corsBase}/api/health`, {
        headers: { Origin: 'http://localhost:5173' },
      });
      assert.equal(devOriginInProd.status, 403, 'Origem de dev bloqueada em produção quando ausente da allowlist');

      // Mesmo host (same-origin browser POST) continua funcionando sem quebrar fluxos legítimos
      const sameOriginPost = await fetch(`${corsBase}/api/orders`, {
        method: 'POST',
        headers: { Origin: `http://127.0.0.1:${corsPort}` },
      });
      assert.equal(sameOriginPost.status, 200, 'Requisição same-origin legítima permitida');
    } finally {
      await new Promise<void>((r) => corsServer.close(() => r()));
    }

    console.log('✅ SUCESSO: Teste 5 (CORS) passou!\n');
    console.log('==================================================================');
    console.log('TODOS OS TESTES DA ETAPA 3.2 PASSARAM COM SUCESSO!');
    console.log('==================================================================');
  } finally {
    if (pgOps) {
      await pgOps.close().catch(() => {});
    } else if (pgHandle) {
      await pgHandle.cleanup().catch(() => {});
    }
    await sqliteOperationsStorage.close().catch(() => {});
    isolatedTestDb.cleanup();
  }
}

runTests().catch((err) => {
  console.error('❌ FALHA NA SUÍTE DE TESTES ETAPA 3.2:', err);
  process.exit(1);
});
