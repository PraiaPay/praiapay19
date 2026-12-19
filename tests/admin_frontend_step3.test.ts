/**
 * PRAIAPAY — Teste Automatizado de Integração: Passo 3 - Interface e Cliente do Painel Administrativo
 *
 * Valida todos os requisitos da Etapa 3 utilizando um banco SQLite temporário e isolado,
 * exercitando o AdminApiClient real contra o adminRouter e operationsRouter:
 * 1. Login válido e inválido (incluindo proteção de lockout após 5 tentativas).
 * 2. Bloqueio de acesso sem autenticação.
 * 3. Expiração de sessão criptográfica e invalidação automática no cliente.
 * 4. Diferentes papéis administrativos (superadmin, analista_cadastral, auditor_financeiro).
 * 5. Carregamento de dados reais (onboarding, quiosques, logs de auditoria).
 * 6. Fluxo completo de análise, nota interna, pedido de complemento, aprovação e reprovação.
 * 7. Suspensão, reativação e exclusão lógica (soft delete) com proteção do quiosque oficial.
 * 8. Bloqueio de ações não autorizadas para cada papel administrativo.
 * 9. Logout voluntário e revogação administrativa de sessão (token_version).
 * 10. Preservação absoluta do banco operacional (.data/praiapay_operations.sqlite).
 */

import './helpers/isolatedTestDb.js';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { strict as assert } from 'node:assert';

const testDbFilename = `test_admin_step3_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function runStep3Tests() {
  console.log('=== INICIANDO TESTES DO PASSO 3: PAINEL ADMINISTRATIVO (INTEGRAÇÃO REAL) ===\n');

  const operationalDbPath = path.resolve(process.cwd(), '.data/praiapay_operations.sqlite');
  const opStatBefore = fs.existsSync(operationalDbPath) ? fs.statSync(operationalDbPath) : null;

  const express = (await import('express')).default;
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import(
    '../src/server/storage/SqliteOperationsStorage.js'
  );
  const { sessionService } = await import('../src/server/sessionService.js');
  const { AdminApiClient, parseInternalNotes, parseDocumentsList } = await import(
    '../src/services/adminApiClient.js'
  );

  // Confirma isolamento do banco operacional
  const activeDbPath = (sqliteOperationsStorage as any).dbPath || process.env.OPERATIONS_DB_PATH;
  if (activeDbPath && path.resolve(activeDbPath) === operationalDbPath) {
    throw new Error('BLOQUEIO DE SEGURANÇA: Tentativa de execução contra o banco operacional!');
  }

  await sqliteOperationsStorage.assertSchemaReady();

  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api/admin`;

  try {
    // Provisiona os 3 papéis em banco temporário de teste
    const superAdmin = await sqliteOperationsStorage.createAdminUser({
      email: `superadmin_s3_${Date.now()}@praiapay.com.br`,
      name: 'Superadmin Passo 3',
      role: 'superadmin',
      password: 'SuperAdmin#2026!Valid',
    });

    const analystAdmin = await sqliteOperationsStorage.createAdminUser({
      email: `analista_s3_${Date.now()}@praiapay.com.br`,
      name: 'Analista Cadastral Passo 3',
      role: 'analista_cadastral',
      password: 'Analyst#2026!Valid',
    });

    const auditorAdmin = await sqliteOperationsStorage.createAdminUser({
      email: `auditor_s3_${Date.now()}@praiapay.com.br`,
      name: 'Auditor Financeiro Passo 3',
      role: 'auditor_financeiro',
      password: 'Auditor#2026!Valid',
    });

    const lockoutAdmin = await sqliteOperationsStorage.createAdminUser({
      email: `lockout_s3_${Date.now()}@praiapay.com.br`,
      name: 'Admin Teste Lockout',
      role: 'analista_cadastral',
      password: 'Lockout#2026!Valid',
    });

    const client = new AdminApiClient(baseUrl);

    // ========================================================================
    // 1. BLOQUEIO DE ACESSO SEM AUTENTICAÇÃO
    // ========================================================================
    console.log('--- Teste 1: Bloqueio de acesso sem autenticação ---');
    const unauthKiosks = await client.getKiosks();
    assert.strictEqual(unauthKiosks.success, false);
    assert.strictEqual(unauthKiosks.statusCode, 401);

    const unauthRequests = await client.getOnboardingRequests();
    assert.strictEqual(unauthRequests.success, false);
    assert.strictEqual(unauthRequests.statusCode, 401);
    console.log('✅ Teste 1 passou: Rotas administrativas bloqueadas sem sessão válida.\n');

    // ========================================================================
    // 2. LOGIN INVÁLIDO, BLOQUEIO POR TENTATIVAS (LOCKOUT) E LOGIN VÁLIDO
    // ========================================================================
    console.log('--- Teste 2: Login inválido, Lockout (5 tentativas) e Login válido ---');
    const badLogin = await client.login(superAdmin.email, 'SenhaIncorreta123!');
    assert.strictEqual(badLogin.success, false);
    assert.strictEqual(badLogin.statusCode, 401);
    assert.strictEqual(client.getToken(), null);

    // 5 tentativas incorretas na conta de teste de lockout
    for (let i = 1; i <= 5; i++) {
      const attempt = await client.login(lockoutAdmin.email, `Errada_${i}`);
      assert.strictEqual(attempt.success, false);
      if (i === 5) {
        assert.strictEqual(attempt.locked, true, '5ª tentativa deve acionar lockout');
        assert.strictEqual(attempt.statusCode, 429);
      }
    }

    // Login válido com Superadmin
    const validLogin = await client.login(superAdmin.email, 'SuperAdmin#2026!Valid');
    assert.strictEqual(validLogin.success, true);
    assert.ok(validLogin.token);
    assert.strictEqual(validLogin.admin?.role, 'superadmin');

    const meRes = await client.getMe();
    assert.strictEqual(meRes.success, true);
    assert.strictEqual(meRes.data?.admin.email, superAdmin.email);
    console.log('✅ Teste 2 passou: Login inválido, lockout (HTTP 429) e login válido verificados.\n');

    // ========================================================================
    // 3. EXPIRAÇÃO DE SESSÃO CRIPTOGRÁFICA
    // ========================================================================
    console.log('--- Teste 3: Tratamento de expiração de sessão ---');
    let sessionInvalidatedReason = '';
    const expiredClient = new AdminApiClient(baseUrl);
    expiredClient.onSessionInvalidated((reason) => {
      sessionInvalidatedReason = reason;
    });

    // Gera token já expirado (ttlHours negativo)
    const expiredToken = sessionService.createAdminToken({
      adminId: superAdmin.id,
      email: superAdmin.email,
      name: superAdmin.name,
      role: 'superadmin',
      tokenVersion: superAdmin.tokenVersion,
      ttlHours: -1,
    });
    expiredClient.setToken(expiredToken);

    const expiredCheck = await expiredClient.getMe();
    assert.strictEqual(expiredCheck.success, false);
    assert.strictEqual(expiredCheck.statusCode, 401);
    assert.strictEqual(expiredCheck.sessionExpired, true);
    assert.strictEqual(expiredClient.getToken(), null, 'Token expirado deve ser limpo automaticamente');
    assert.ok(sessionInvalidatedReason.includes('expirada'));
    console.log('✅ Teste 3 passou: Sessão expirada detectada e encerrada no cliente.\n');

    // ========================================================================
    // 4. DIFERENTES PAPÉIS ADMINISTRATIVOS E PROTEÇÃO DE AÇÕES NÃO AUTORIZADAS
    // ========================================================================
    console.log('--- Teste 4: Controle de acesso por papel (RBAC) ---');
    const analystClient = new AdminApiClient(baseUrl);
    await analystClient.login(analystAdmin.email, 'Analyst#2026!Valid');

    const auditorClient = new AdminApiClient(baseUrl);
    await auditorClient.login(auditorAdmin.email, 'Auditor#2026!Valid');

    // Analista Cadastral pode criar solicitação interna e adicionar notas, mas NÃO pode acessar audit-logs
    const analystAuditAttempt = await analystClient.getAuditLogs();
    assert.strictEqual(analystAuditAttempt.success, false);
    assert.strictEqual(
      analystAuditAttempt.statusCode,
      403,
      'Analista cadastral não pode consultar audit-logs'
    );

    // Auditor Financeiro pode consultar audit-logs, mas NÃO pode aprovar nem reprovar onboarding
    const auditorLogs = await auditorClient.getAuditLogs();
    assert.strictEqual(auditorLogs.success, true, 'Auditor financeiro tem acesso à trilha de auditoria');

    // Criamos uma solicitação via analista para testar permissões
    const createReqRes = await analystClient.createInternalOnboardingRequest({
      kioskName: 'Quiosque Sol do Leme',
      legalName: 'Sol do Leme Gastronomia Ltda',
      documentType: 'CNPJ',
      documentNumber: '12.345.678/0001-90',
      beach: 'Praia do Leme',
      city: 'Rio de Janeiro',
      state: 'RJ',
      region: 'Sudeste',
      phone: '21988887777',
      email: 'contato@soldoleme.com.br',
      managerName: 'Carlos Eduardo',
      requestedUmbrellas: 25,
    });
    assert.strictEqual(createReqRes.success, true);
    assert.ok(createReqRes.data?.protocol && createReqRes.data.protocol.length >= 6);

    const allRequestsRes = await analystClient.getOnboardingRequests();
    assert.strictEqual(allRequestsRes.success, true);
    const createdReq = allRequestsRes.data!.requests.find(
      (r) => r.protocol === createReqRes.data!.protocol
    )!;
    assert.ok(createdReq);
    assert.strictEqual(createdReq.status, 'em_analise');

    // Auditor Financeiro tenta aprovar -> Bloqueado com HTTP 403
    const auditorApproveAttempt = await auditorClient.approveOnboardingRequest(createdReq.id);
    assert.strictEqual(auditorApproveAttempt.success, false);
    assert.strictEqual(
      auditorApproveAttempt.statusCode,
      403,
      'Auditor financeiro não pode aprovar solicitações'
    );
    console.log('✅ Teste 4 passou: Papéis administrativos isolados e ações não autorizadas bloqueadas.\n');

    // ========================================================================
    // 5. NOTAS INTERNAS, COMPLEMENTAÇÃO, APROVAÇÃO E REPROVAÇÃO
    // ========================================================================
    console.log('--- Teste 5: Fluxo completo de análise, aprovação e reprovação ---');
    // Analista adiciona nota interna
    const noteRes = await analystClient.addInternalNote(
      createdReq.id,
      'Conferência preliminar do CNPJ realizada.'
    );
    assert.strictEqual(noteRes.success, true);
    const parsedNotes = parseInternalNotes(noteRes.data?.request.internalNotes);
    assert.strictEqual(parsedNotes.length, 1);
    assert.strictEqual(parsedNotes[0].text, 'Conferência preliminar do CNPJ realizada.');
    assert.strictEqual(parsedNotes[0].adminName, analystAdmin.name);

    // Analista solicita complementação documental
    const infoRes = await analystClient.requestOnboardingInfo(
      createdReq.id,
      'Favor anexar cópia do Alvará de Funcionamento da Orla.',
      ['Alvará Municipal', 'Contrato Social']
    );
    assert.strictEqual(infoRes.success, true);
    assert.strictEqual(infoRes.data?.request.status, 'pendente_documentos');

    // Analista aprova e ativa o quiosque
    const approveRes = await analystClient.approveOnboardingRequest(
      createdReq.id,
      'Alvará validado. Aprovado para início das operações.'
    );
    assert.strictEqual(approveRes.success, true);
    assert.strictEqual(approveRes.request?.status, 'aprovado');
    assert.ok(approveRes.kiosk?.id);
    assert.strictEqual(approveRes.kiosk?.commissionPercentage, 2.0);
    assert.ok(approveRes.operatorCredentials?.username);
    assert.ok(approveRes.operatorCredentials?.initialManagerPin);

    const activatedKioskId = approveRes.kiosk!.id;

    // Cria segunda solicitação e testa reprovação com justificativa obrigatória
    const secondReqRes = await client.createInternalOnboardingRequest({
      kioskName: 'Quiosque Irregular Teste',
      beach: 'Praia Central',
      city: 'Niterói',
      state: 'RJ',
      phone: '21977776666',
      email: 'irregular@teste.com.br',
      managerName: 'Responsável Teste',
      requestedUmbrellas: 15,
    });
    const listAfterSecond = await client.getOnboardingRequests();
    const secondReq = listAfterSecond.data!.requests.find(
      (r) => r.protocol === secondReqRes.data!.protocol
    )!;

    const rejectRes = await analystClient.rejectOnboardingRequest(
      secondReq.id,
      'Ausência de licença municipal para operação na faixa de areia.',
      'Reprovado na triagem documental.'
    );
    assert.strictEqual(rejectRes.success, true);
    assert.strictEqual(rejectRes.data?.request.status, 'reprovado');
    assert.strictEqual(
      rejectRes.data?.request.rejectionReason,
      'Ausência de licença municipal para operação na faixa de areia.'
    );
    console.log('✅ Teste 5 passou: Notas internas, complementação, aprovação e reprovação validados.\n');

    // ========================================================================
    // 6. SUSPENSÃO, REATIVAÇÃO E EXCLUSÃO LÓGICA (SOFT DELETE)
    // ========================================================================
    console.log('--- Teste 6: Suspensão, reativação e soft delete de quiosques ---');
    // Analista tenta suspender -> Bloqueado com HTTP 403 (exclusivo para superadmin)
    const analystSuspendAttempt = await analystClient.suspendKiosk(
      activatedKioskId,
      'Tentativa por analista'
    );
    assert.strictEqual(analystSuspendAttempt.success, false);
    assert.strictEqual(analystSuspendAttempt.statusCode, 403);

    // Superadmin suspende o quiosque
    const suspendRes = await client.suspendKiosk(
      activatedKioskId,
      'Manutenção preventiva programada.'
    );
    assert.strictEqual(suspendRes.success, true);
    assert.strictEqual(suspendRes.data?.kiosk.status, 'suspenso');

    // Superadmin reativa o quiosque
    const reactivateRes = await client.reactivateKiosk(
      activatedKioskId,
      'Manutenção finalizada.'
    );
    assert.strictEqual(reactivateRes.success, true);
    assert.strictEqual(reactivateRes.data?.kiosk.status, 'ativo');

    // Proteção do quiosque oficial TESTE 11/11 contra exclusão lógica
    const protectOfficialRes = await client.softDeleteKiosk(
      'kiosk-1794397869822',
      'Tentativa de exclusão do quiosque oficial'
    );
    assert.strictEqual(protectOfficialRes.success, false);
    assert.strictEqual(protectOfficialRes.statusCode, 403);

    // Exclusão lógica do quiosque de teste recém-criado
    const softDeleteRes = await client.softDeleteKiosk(
      activatedKioskId,
      'Encerramento de quiosque de teste'
    );
    assert.strictEqual(softDeleteRes.success, true);
    console.log('✅ Teste 6 passou: Suspensão, reativação e soft delete validados com RBAC.\n');

    // ========================================================================
    // 7. CARREGAMENTO DA TRILHA DE AUDITORIA E LOGOUT / REVOGAÇÃO
    // ========================================================================
    console.log('--- Teste 7: Auditoria, Revogação e Logout ---');
    const finalLogsRes = await client.getAuditLogs({ limit: 50 });
    assert.strictEqual(finalLogsRes.success, true);
    assert.ok(finalLogsRes.data!.logs.length >= 6);

    // Superadmin revoga sessões do analista
    const revokeRes = await client.revokeAdminSessions(
      analystAdmin.id,
      'Encerramento de turno de análise'
    );
    assert.strictEqual(revokeRes.success, true);

    // Token antigo do analista deve ser rejeitado imediatamente (token_version incrementado)
    const analystMeAfterRevoke = await analystClient.getMe();
    assert.strictEqual(analystMeAfterRevoke.success, false);
    assert.strictEqual(analystMeAfterRevoke.statusCode, 401);

    // Logout voluntário do Superadmin
    const tokenBeforeLogout = client.getToken()!;
    const logoutRes = await client.logout();
    assert.strictEqual(logoutRes.success, true);
    assert.strictEqual(client.getToken(), null);

    // Tentativa de reutilizar o token antigo após logout deve falhar com HTTP 401
    client.setToken(tokenBeforeLogout);
    const reuseAfterLogout = await client.getMe();
    assert.strictEqual(reuseAfterLogout.success, false);
    assert.strictEqual(reuseAfterLogout.statusCode, 401);
    console.log('✅ Teste 7 passou: Auditoria, revogação imediata e logout verificados.\n');

    // Helper parser check
    assert.deepStrictEqual(parseDocumentsList('["Alvará","CNPJ"]'), ['Alvará', 'CNPJ']);

    // ========================================================================
    // 8. VERIFICAÇÃO DE INTEGRIDADE DO BANCO OPERACIONAL
    // ========================================================================
    if (opStatBefore && fs.existsSync(operationalDbPath)) {
      const opStatAfter = fs.statSync(operationalDbPath);
      assert.strictEqual(
        opStatAfter.mtimeMs,
        opStatBefore.mtimeMs,
        'Banco operacional não deve ser modificado pelos testes'
      );
    }
    console.log('✅ Teste 8 passou: Banco de dados operacional (.data/praiapay_operations.sqlite) 100% intacto.\n');
    console.log('🎉 TODOS OS TESTES DO PASSO 3 PASSARAM COM SUCESSO!');
  } finally {
    server.close();
    await sqliteOperationsStorage.close();
    for (const suffix of ['', '-wal', '-shm']) {
      const p = `${testDbPath}${suffix}`;
      if (fs.existsSync(p)) {
        try {
          fs.unlinkSync(p);
        } catch {}
      }
    }
  }
}

runStep3Tests().catch((err) => {
  console.error('❌ FALHA NOS TESTES DO PASSO 3:', err);
  process.exit(1);
});
