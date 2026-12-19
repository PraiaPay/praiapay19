import './helpers/isolatedTestDb.js';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { runPendingMigrations } from '../src/db/migrator.js';
import { PostgresOperationsStorage, verifyPassword } from '../src/server/storage/PostgresOperationsStorage.js';
import { validatePasswordStrength } from '../src/server/storage/cryptoUtils.js';

async function runTests() {
  console.log('=== TESTES: RECUPERAÇÃO ADMINISTRATIVA DE ACESSO DE QUIOSQUE ===\n');

  const testDbPath = path.resolve(
    './.data',
    `test_kiosk_recovery_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`
  );
  process.env.OPERATIONS_DB_PATH = testDbPath;

  const express = (await import('express')).default;
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { sessionService } = await import('../src/server/sessionService.js');

  await sqliteOperationsStorage.assertSchemaReady();

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as any).port;
  const adminUrl = `http://127.0.0.1:${port}/api/admin`;
  const opUrl = `http://127.0.0.1:${port}/api`;

  async function reqJson(url: string, opts: { method?: string; body?: any; token?: string } = {}) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
    const res = await fetch(url, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let data: any = {};
    try {
      data = JSON.parse(text);
    } catch {
      data = { rawText: text };
    }
    return { status: res.status, data };
  }

  try {
    // Cria admins com diferentes papéis
    const superAdmin = await sqliteOperationsStorage.createAdminUser({
      email: `rec_super_${Date.now()}@praiapay.com.br`,
      name: 'Super Recuperação',
      password: 'SuperRecPass!98765',
      role: 'superadmin',
    });
    const analyst = await sqliteOperationsStorage.createAdminUser({
      email: `rec_analyst_${Date.now()}@praiapay.com.br`,
      name: 'Analista Cadastro',
      password: 'AnalystPass!98765',
      role: 'analista_cadastral',
    });
    const auditor = await sqliteOperationsStorage.createAdminUser({
      email: `rec_auditor_${Date.now()}@praiapay.com.br`,
      name: 'Auditor Fin',
      password: 'AuditorPass!98765',
      role: 'auditor_financeiro',
    });

    const superToken = sessionService.createAdminToken({
      adminId: superAdmin.id,
      email: superAdmin.email,
      name: superAdmin.name,
      role: 'superadmin',
      tokenVersion: superAdmin.tokenVersion,
    });
    const analystToken = sessionService.createAdminToken({
      adminId: analyst.id,
      email: analyst.email,
      name: analyst.name,
      role: 'analista_cadastral',
      tokenVersion: analyst.tokenVersion,
    });
    const auditorToken = sessionService.createAdminToken({
      adminId: auditor.id,
      email: auditor.email,
      name: auditor.name,
      role: 'auditor_financeiro',
      tokenVersion: auditor.tokenVersion,
    });

    // Aprova quiosque ativo para teste
    const onboarding = await sqliteOperationsStorage.createOnboardingRequest({
      kioskName: 'Quiosque Sol Nascente',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      region: 'Sudeste',
      phone: '21999990001',
      email: 'sol@quiosque.com.br',
      managerName: 'Dono Original',
      requestedUmbrellas: 5,
    });
    const approveRes = await reqJson(`${adminUrl}/onboarding/requests/${onboarding.id}/approve`, {
      method: 'POST',
      token: superToken,
      body: { notes: 'Aprovação inicial' },
    });
    assert.strictEqual(approveRes.status, 200, 'Aprovação deve retornar 200');
    const kioskId = approveRes.data.kiosk.id;
    const oldUsername = approveRes.data.operatorCredentials.username;
    const oldTempPassword = approveRes.data.operatorCredentials.generatedPassword;

    // Faz login com o dono antigo para obter token ativo real
    const oldLogin1 = await reqJson(`${opUrl}/auth/operator/session`, {
      method: 'POST',
      body: { username: oldUsername, password: oldTempPassword },
    });
    assert.strictEqual(oldLogin1.status, 200, 'Login inicial do dono antigo deve funcionar');
    const oldToken = oldLogin1.data.operatorToken;
    const oldOperatorId = oldLogin1.data.operatorId;

    // 1. RBAC e autenticação
    console.log('1. Validando RBAC e autenticação...');
    const unauth = await reqJson(`${adminUrl}/kiosks/${kioskId}/recover-access`, {
      method: 'POST',
      body: { justification: 'Teste sem token' },
    });
    assert.strictEqual(unauth.status, 401, 'Sem token deve retornar 401');

    const opAttempt = await reqJson(`${adminUrl}/kiosks/${kioskId}/recover-access`, {
      method: 'POST',
      token: oldToken,
      body: { justification: 'Operador tentando recuperar' },
    });
    assert.ok(opAttempt.status === 401 || opAttempt.status === 403, 'Operador deve ser bloqueado');

    const analystAttempt = await reqJson(`${adminUrl}/kiosks/${kioskId}/recover-access`, {
      method: 'POST',
      token: analystToken,
      body: { justification: 'Analista tentando recuperar' },
    });
    assert.strictEqual(analystAttempt.status, 403, 'Analista deve receber 403');

    const auditorAttempt = await reqJson(`${adminUrl}/kiosks/${kioskId}/recover-access`, {
      method: 'POST',
      token: auditorToken,
      body: { justification: 'Auditor tentando recuperar' },
    });
    assert.strictEqual(auditorAttempt.status, 403, 'Auditor deve receber 403');

    // 2. Validações de entrada
    console.log('2. Validando entradas inválidas e duplicidade...');
    const shortJust = await reqJson(`${adminUrl}/kiosks/${kioskId}/recover-access`, {
      method: 'POST',
      token: superToken,
      body: { justification: 'oi' },
    });
    assert.strictEqual(shortJust.status, 400, 'Justificativa curta deve retornar 400');

    const badUser = await reqJson(`${adminUrl}/kiosks/${kioskId}/recover-access`, {
      method: 'POST',
      token: superToken,
      body: { username: 'a b!', justification: 'Teste usuário inválido' },
    });
    assert.strictEqual(badUser.status, 400, 'Usuário inválido deve retornar 400');

    const weakPass = await reqJson(`${adminUrl}/kiosks/${kioskId}/recover-access`, {
      method: 'POST',
      token: superToken,
      body: { password: '123', justification: 'Teste senha fraca' },
    });
    assert.strictEqual(weakPass.status, 400, 'Senha fraca deve retornar 400');

    const dupUser = await reqJson(`${adminUrl}/kiosks/${kioskId}/recover-access`, {
      method: 'POST',
      token: superToken,
      body: { username: oldUsername.toUpperCase(), justification: 'Teste usuário duplicado' },
    });
    assert.strictEqual(dupUser.status, 409, 'Usuário duplicado deve retornar 409');

    const missingKiosk = await reqJson(`${adminUrl}/kiosks/kiosk-nao-existe/recover-access`, {
      method: 'POST',
      token: superToken,
      body: { justification: 'Teste quiosque inexistente' },
    });
    assert.strictEqual(missingKiosk.status, 404, 'Quiosque inexistente deve retornar 404');

    // 3. Adiciona dados operacionais para garantir preservação
    await sqliteOperationsStorage.addMenuItem(kioskId, {
      id: 'item-coco-1',
      name: 'Água de Coco Gelada',
      category: 'Bebidas',
      price: 12,
      inStock: true,
      description: 'Coco natural',
    });

    // 4. Recuperação com usuário e senha automáticos
    console.log('3. Testando recuperação automática + revogação imediata...');
    const recAuto = await reqJson(`${adminUrl}/kiosks/${kioskId}/recover-access`, {
      method: 'POST',
      token: superToken,
      body: { justification: 'Proprietário perdeu o acesso após troca de celular' },
    });
    assert.strictEqual(recAuto.status, 200, `Recuperação automática deve retornar 200 (recebeu ${recAuto.status}: ${JSON.stringify(recAuto.data)})`);
    assert.strictEqual(recAuto.data.revokedOwnerAccountsCount, 1);
    assert.deepStrictEqual(recAuto.data.revokedOwnerUsernames, [oldUsername]);
    assert.strictEqual(recAuto.data.operator.mustChangePassword, true);
    assert.ok(recAuto.data.generatedPassword, 'Deve retornar senha temporária gerada');
    assert.strictEqual(validatePasswordStrength(recAuto.data.generatedPassword).valid, true, 'Senha gerada deve ser forte');
    assert.notStrictEqual(recAuto.data.operator.username, oldUsername);

    // Dono antigo não consegue mais fazer login
    const oldLoginAfter = await reqJson(`${opUrl}/auth/operator/session`, {
      method: 'POST',
      body: { username: oldUsername, password: oldTempPassword },
    });
    assert.strictEqual(oldLoginAfter.status, 401, 'Credenciais antigas do proprietário devem falhar');

    // Token antigo deve ser rejeitado (token_version + active=0)
    const oldTokenCheck = await sqliteOperationsStorage.getOperatorSecurityState!(oldOperatorId);
    assert.ok(oldTokenCheck, 'Estado de segurança do operador antigo deve existir');
    assert.strictEqual(oldTokenCheck!.active, false, 'Operador antigo deve estar inativo');
    assert.ok(oldTokenCheck!.tokenVersion > 1, 'token_version do operador antigo deve ser incrementado');

    const oldTokenHttpAttempt = await reqJson(`${opUrl}/auth/operator/revoke`, {
      method: 'POST',
      token: oldToken,
    });
    assert.ok(
      oldTokenHttpAttempt.status === 401 || oldTokenHttpAttempt.status === 403,
      `Token antigo de sessão deve ser rejeitado via HTTP (recebeu ${oldTokenHttpAttempt.status})`
    );

    // Novo login funciona com mustChangePassword = true
    const newUsername1 = recAuto.data.operator.username;
    const newTempPass1 = recAuto.data.generatedPassword;
    const newLogin1 = await reqJson(`${opUrl}/auth/operator/session`, {
      method: 'POST',
      body: { username: newUsername1, password: newTempPass1 },
    });
    assert.strictEqual(newLogin1.status, 200, 'Novo usuário deve conseguir logar');
    assert.strictEqual(newLogin1.data.mustChangePassword, true, 'Deve exigir troca de senha no primeiro login');

    // Cardápio e guarda-sóis permanecem intactos
    const menuAfter = await sqliteOperationsStorage.getMenu(kioskId);
    assert.strictEqual(menuAfter.length, 1, 'Cardápio deve ser preservado');
    assert.strictEqual(menuAfter[0].name, 'Água de Coco Gelada');
    const umbrellasAfter = await sqliteOperationsStorage.getUmbrellas(kioskId);
    assert.strictEqual(umbrellasAfter.length, 5, 'Guarda-sóis devem ser preservados');

    // Auditoria registrada e sem senha em texto plano ou hash
    const logs = await sqliteOperationsStorage.getAdminAuditLogs({
      targetType: 'kiosk',
      targetId: kioskId,
      limit: 10,
    });
    const recLog = logs.find((l) => l.action === 'recover_kiosk_access');
    assert.ok(recLog, 'Log de auditoria recover_kiosk_access deve existir');
    const serializedLog = JSON.stringify(recLog);
    assert.ok(!serializedLog.includes(newTempPass1), 'Log de auditoria NUNCA pode conter senha temporária');
    assert.ok(!serializedLog.includes('password_hash'), 'Log de auditoria NUNCA pode conter hash de senha');

    // 5. Recuperação em quiosque SUSPENSO com usuário e senha personalizados
    console.log('4. Testando recuperação personalizada em quiosque suspenso...');
    const suspendRes = await reqJson(`${adminUrl}/kiosks/${kioskId}/suspend`, {
      method: 'POST',
      token: superToken,
      body: { reason: 'Suspensão de teste' },
    });
    assert.strictEqual(suspendRes.status, 200);

    const customUser = `novo.dono.${Date.now()}`;
    const customPass = 'NovaSenha!Forte2026#';
    const recCustom = await reqJson(`${adminUrl}/kiosks/${kioskId}/recover-access`, {
      method: 'POST',
      token: superToken,
      body: {
        username: customUser,
        password: customPass,
        name: 'Novo Dono Validado',
        justification: 'Recuperação com credenciais definidas pelo suporte',
      },
    });
    assert.strictEqual(recCustom.status, 200);
    assert.strictEqual(recCustom.data.operator.username, customUser);
    assert.strictEqual(recCustom.data.generatedPassword, undefined, 'Senha personalizada não deve ser ecoada na resposta');
    assert.strictEqual(recCustom.data.kiosk.status, 'suspenso', 'Status suspenso deve ser preservado');
    assert.strictEqual(recCustom.data.revokedOwnerAccountsCount, 1);

    const kioskAfterCustom = await sqliteOperationsStorage.getKiosk(kioskId);
    assert.strictEqual(kioskAfterCustom?.status, 'suspenso', 'Quiosque deve continuar suspenso após recuperação');

    // Verifica no log que a senha customizada também não vazou
    const logsAfterCustom = await sqliteOperationsStorage.getAdminAuditLogs({
      targetType: 'kiosk',
      targetId: kioskId,
      limit: 10,
    });
    assert.ok(!JSON.stringify(logsAfterCustom).includes(customPass), 'Log não pode conter senha personalizada');

    // 6. Quiosque excluído logicamente deve retornar 404
    console.log('5. Testando bloqueio em quiosque excluído logicamente...');
    const delRes = await reqJson(`${adminUrl}/kiosks/${kioskId}`, {
      method: 'DELETE',
      token: superToken,
      body: { reason: 'Limpeza de teste' },
    });
    assert.strictEqual(delRes.status, 200);
    const recDeleted = await reqJson(`${adminUrl}/kiosks/${kioskId}/recover-access`, {
      method: 'POST',
      token: superToken,
      body: { justification: 'Tentativa em quiosque excluído' },
    });
    assert.strictEqual(recDeleted.status, 404, 'Quiosque excluído logicamente deve retornar 404');

    // 7. Recuperação também funciona em quiosque oficial protegido (kiosk-1794397869822)
    console.log('6. Testando recuperação em quiosque oficial protegido...');
    await sqliteOperationsStorage.createKiosk({
      id: 'kiosk-1794397869822',
      code: 'K-OFICIAL',
      name: 'Quiosque Oficial Teste',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      region: 'Sudeste',
      phone: '21999990002',
      email: 'oficial@quiosque.com.br',
      managerName: 'Gestor Oficial',
      totalUmbrellas: 4,
      commissionPercentage: 2.0,
      status: 'ativo',
    } as any);
    const recOfficial = await reqJson(`${adminUrl}/kiosks/kiosk-1794397869822/recover-access`, {
      method: 'POST',
      token: superToken,
      body: { justification: 'Recuperação de acesso do quiosque oficial' },
    });
    assert.strictEqual(recOfficial.status, 200, 'Quiosque oficial também deve permitir recuperação de acesso');

    // 8. Paridade PostgreSQL (PGlite)
    console.log('7. Testando paridade em PostgreSQL (PGlite)...');
    const { pool, cleanup } = await createIsolatedTempPostgresPool();
    const pgStorage = new PostgresOperationsStorage(pool);
    try {
      await runPendingMigrations(pool);
      await pgStorage.assertSchemaReady();

      const pgAdmin = await pgStorage.createAdminUser!({
        email: `pg_rec_super_${Date.now()}@praiapay.test`,
        name: 'PG Super Rec',
        role: 'superadmin',
        password: 'PgSuperRec!2026Valid',
      });

      await pgStorage.createKiosk({
        id: 'pg-kiosk-rec-1',
        code: 'K-PGREC1',
        name: 'Quiosque PG Teste',
        beach: 'Barra',
        city: 'Salvador',
        state: 'BA',
        region: 'Nordeste',
        phone: '71999990003',
        email: 'pg@quiosque.com.br',
        managerName: 'Dono PG',
        totalUmbrellas: 3,
        commissionPercentage: 2.0,
        status: 'suspenso',
      } as any);

      const oldPgOp = await pgStorage.createOperatorAccount({
        kioskId: 'pg-kiosk-rec-1',
        username: 'dono_pg_antigo',
        password: 'OldPgPassword!987',
        role: 'proprietario',
        name: 'Dono PG Antigo',
      });

      // Duplicidade rejeitada
      await assert.rejects(
        () =>
          pgStorage.recoverKioskAccess({
            kioskId: 'pg-kiosk-rec-1',
            adminId: pgAdmin.id,
            username: 'DONO_PG_ANTIGO',
            justification: 'Teste duplicado PG',
          }),
        /já está em uso/
      );

      // Recuperação automática no PostgreSQL
      const pgAuto = await pgStorage.recoverKioskAccess({
        kioskId: 'pg-kiosk-rec-1',
        adminId: pgAdmin.id,
        justification: 'Proprietário PG perdeu acesso',
      });
      assert.strictEqual(pgAuto.revokedOwnerAccountsCount, 1);
      assert.deepStrictEqual(pgAuto.revokedOwnerUsernames, ['dono_pg_antigo']);
      assert.strictEqual(pgAuto.kiosk.status, 'suspenso', 'Status suspenso preservado no PG');
      assert.strictEqual(pgAuto.operator.mustChangePassword, true);
      assert.ok(pgAuto.generatedPassword && validatePasswordStrength(pgAuto.generatedPassword).valid);

      const oldPgRow = await pool.query('SELECT active, token_version FROM operator_accounts WHERE id = $1', [oldPgOp.id]);
      assert.strictEqual(Number(oldPgRow.rows[0].active), 0, 'Dono antigo PG deve estar inativo');
      assert.strictEqual(Number(oldPgRow.rows[0].token_version), 2, 'token_version do dono antigo PG deve incrementar');

      const newPgRow = await pool.query('SELECT active, must_change_password, password_hash FROM operator_accounts WHERE id = $1', [pgAuto.operator.id]);
      assert.strictEqual(Number(newPgRow.rows[0].active), 1);
      assert.strictEqual(Number(newPgRow.rows[0].must_change_password), 1);
      assert.strictEqual(verifyPassword(pgAuto.generatedPassword!, newPgRow.rows[0].password_hash), true);

      // Recuperação personalizada no PG não devolve generatedPassword
      const pgCustomPass = 'CustomPgPass!2026#';
      const pgCustom = await pgStorage.recoverKioskAccess({
        kioskId: 'pg-kiosk-rec-1',
        adminId: pgAdmin.id,
        username: 'dono_pg_novo_2',
        password: pgCustomPass,
        justification: 'Troca manual no PG',
      });
      assert.strictEqual(pgCustom.generatedPassword, undefined);
      assert.strictEqual(pgCustom.revokedOwnerAccountsCount, 1);
      assert.deepStrictEqual(pgCustom.revokedOwnerUsernames, [pgAuto.operator.username]);

      const pgLogs = await pgStorage.getAdminAuditLogs({ targetType: 'kiosk', targetId: 'pg-kiosk-rec-1' });
      assert.strictEqual(pgLogs.filter((l) => l.action === 'recover_kiosk_access').length, 2);
      const pgLogsText = JSON.stringify(pgLogs);
      assert.ok(!pgLogsText.includes(pgAuto.generatedPassword!));
      assert.ok(!pgLogsText.includes(pgCustomPass));

      // Quiosque inexistente no PG falha
      await assert.rejects(
        () =>
          pgStorage.recoverKioskAccess({
            kioskId: 'pg-nao-existe',
            adminId: pgAdmin.id,
            justification: 'Teste inexistente PG',
          }),
        /não encontrado/
      );
    } finally {
      await cleanup();
    }

    console.log('\n✅ TODOS OS TESTES DE RECUPERAÇÃO DE ACESSO PASSARAM (SQLite + HTTP + PostgreSQL/PGlite)!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      await sqliteOperationsStorage.close();
    } catch {}
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        if (fs.existsSync(testDbPath + suffix)) fs.unlinkSync(testDbPath + suffix);
      } catch {}
    }
  }
}

runTests().catch((err) => {
  console.error('❌ FALHA NO TESTE:', err);
  process.exit(1);
});
