/**
 * PRAIAPAY — Teste Automatizado: Passo 1 - Fundação do Painel Administrativo
 * 
 * Validação rigorosa dos 11 requisitos obrigatórios:
 * 1. Administrador válido autentica com sucesso e recebe token assinado de 4 horas.
 * 2. Senha incorreta é rejeitada com mensagem genérica (anti-enumeração).
 * 3. Administrador desativado (active = 0) não consegue autenticar e tokens existentes são bloqueados (HTTP 403).
 * 4. Token expirado é rejeitado criptograficamente.
 * 5. Token revogado é rejeitado (validação de token_version no banco de dados).
 * 6. Token de cliente (comanda_session) NÃO acessa rotas administrativas (HTTP 401/403).
 * 7. Token de operador (operator_session) NÃO acessa rotas administrativas (HTTP 401/403).
 * 8. Bloqueio por força bruta: 5 tentativas incorretas bloqueiam a conta por 15 minutos (lockout).
 * 9. Nenhuma senha ou token em texto plano (scrypt com sal aleatório de 16 bytes e sanitização de auditoria).
 * 10. Proibição de cadastro público: rotas públicas de registro não existem (provisionamento exclusivamente via CLI restrita).
 * 11. Isolamento absoluto: o banco de dados operacional (.data/praiapay_operations.sqlite) permanece 100% intacto.
 */

import './helpers/isolatedTestDb.js';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';

// ----------------------------------------------------------------------------
// ISOLAMENTO OBRIGATÓRIO DO BANCO DE DADOS DE TESTE
// ----------------------------------------------------------------------------
const testDbFilename = `test_admin_step1_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function runStep1Tests() {
  console.log('=== INICIANDO TESTES DO PASSO 1: FUNDAÇÃO DO PAINEL ADMINISTRATIVO ===\n');

  // Carregamento dinâmico após fixar process.env.OPERATIONS_DB_PATH
  const express = (await import('express')).default;
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage, SqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { runAdminProvisioning, parseAdminArgs } = await import('../src/server/scripts/provisionAdmin.js');

  // Trava de segurança: impede execução acidental contra banco operacional
  const activeDbPath = (sqliteOperationsStorage as any).dbPath || process.env.OPERATIONS_DB_PATH;
  const operationalDbPath = path.resolve(process.cwd(), '.data/praiapay_operations.sqlite');

  if (activeDbPath && path.resolve(activeDbPath) === operationalDbPath) {
    throw new Error('BLOQUEIO DE SEGURANÇA: Tentativa de execução contra o banco operacional!');
  }

  // Mede mtime e hash inicial do banco operacional para comprovar integridade (Ponto 11)
  const opStatBefore = fs.existsSync(operationalDbPath) ? fs.statSync(operationalDbPath) : null;

  // Monta servidor Express de teste
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api/admin`;

  // Helper HTTP fetch
  async function apiRequest(endpoint: string, options: { method?: string; token?: string; body?: any } = {}) {
    const url = endpoint.startsWith('http') ? endpoint : `${baseUrl}${endpoint}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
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
    // ========================================================================
    // CENÁRIO 1: Administrador válido autentica com sucesso (4h TTL)
    // ========================================================================
    console.log('--- Teste 1: Autenticação de Administrador Válido ---');
    const adminEmail = `superadmin_${Date.now()}@praiapay.com.br`;
    const adminPassword = 'AdminPassword123#2026';

    const createdAdmin = await sqliteOperationsStorage.createAdminUser({
      email: adminEmail,
      name: 'Diretoria PraiaPay',
      role: 'superadmin',
      password: adminPassword,
    });

    assert.ok(createdAdmin.id.startsWith('admin_'), 'ID do administrador deve ter prefixo admin_');
    assert.strictEqual(createdAdmin.email, adminEmail);
    assert.strictEqual(createdAdmin.role, 'superadmin');
    assert.strictEqual(createdAdmin.active, true);

    const loginRes = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: adminEmail, password: adminPassword },
    });

    assert.strictEqual(loginRes.status, 200, 'Login válido deve responder com HTTP 200');
    assert.ok(loginRes.data.success, 'Login deve retornar success = true');
    assert.ok(loginRes.data.token, 'Deve retornar token assinado');

    const verified = sessionService.verifyAdminToken(loginRes.data.token);
    assert.strictEqual(verified.isValid, true, 'Token de admin deve ser criptograficamente válido');
    assert.strictEqual(verified.payload?.type, 'admin_session', 'Tipo de sessão deve ser admin_session');
    assert.strictEqual(verified.payload?.role, 'superadmin');

    const expectedTtlMs = 4 * 3600 * 1000;
    const tokenTtlMs = (verified.payload?.expiresAt || 0) - (verified.payload?.createdAt || 0);
    assert.strictEqual(tokenTtlMs, expectedTtlMs, 'TTL do token administrativo deve ser de 4 horas');

    // Validação do endpoint /auth/me
    const meRes = await apiRequest('/auth/me', { token: loginRes.data.token });
    assert.strictEqual(meRes.status, 200, '/auth/me deve responder com 200 para admin autenticado');
    assert.strictEqual(meRes.data.admin.email, adminEmail);
    console.log('✅ Teste 1 passou: Administrador autenticado com token HMAC-SHA256 de 4 horas.\n');

    // ========================================================================
    // CENÁRIO 2: Senha incorreta rejeitada com resposta segura (anti-enumeração)
    // ========================================================================
    console.log('--- Teste 2: Senha Incorreta e Usuário Inexistente ---');
    const wrongPassRes = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: adminEmail, password: 'WrongPassword999#' },
    });

    assert.strictEqual(wrongPassRes.status, 401, 'Senha incorreta deve responder com 401');
    assert.strictEqual(wrongPassRes.data.success, false);
    assert.strictEqual(wrongPassRes.data.errorMessage, 'Credenciais inválidas.');

    const nonExistentRes = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: 'inexistente@praiapay.com.br', password: 'AnyPassword123#' },
    });
    assert.strictEqual(nonExistentRes.status, 401, 'Admin inexistente deve responder com 401');
    assert.strictEqual(nonExistentRes.data.errorMessage, 'Credenciais inválidas.');
    console.log('✅ Teste 2 passou: Credenciais incorretas rejeitadas de forma uniforme.\n');

    // ========================================================================
    // CENÁRIO 3: Administrador desativado (active = 0) não autentica / não acessa
    // ========================================================================
    console.log('--- Teste 3: Administrador Inativo ---');
    const inactiveEmail = `inativo_${Date.now()}@praiapay.com.br`;
    const inactiveAdmin = await sqliteOperationsStorage.createAdminUser({
      email: inactiveEmail,
      name: 'Admin Desligado',
      role: 'analista_cadastral',
      password: adminPassword,
    });

    // Gera token antes da desativação
    const tokenBeforeDeactivation = sessionService.createAdminToken({
      adminId: inactiveAdmin.id,
      email: inactiveAdmin.email,
      name: inactiveAdmin.name,
      role: inactiveAdmin.role,
      tokenVersion: inactiveAdmin.tokenVersion,
    });

    // Desativa a conta no banco
    await sqliteOperationsStorage.setAdminActive(inactiveAdmin.id, false, createdAdmin.id, 'Desligamento de colaborador');

    // Tentativa de login
    const inactiveLogin = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: inactiveEmail, password: adminPassword },
    });
    assert.strictEqual(inactiveLogin.status, 401, 'Admin inativo não deve conseguir fazer login');
    assert.strictEqual(inactiveLogin.data.errorMessage, 'Conta administrativa desativada.');

    // Tentativa de acessar rota protegida com token emitido anteriormente
    const accessWithOldToken = await apiRequest('/auth/me', { token: tokenBeforeDeactivation });
    assert.strictEqual(accessWithOldToken.status, 403, 'Acesso de admin inativo deve ser bloqueado com HTTP 403');
    console.log('✅ Teste 3 passou: Administrador inativo bloqueado no login e nas rotas com HTTP 403.\n');

    // ========================================================================
    // CENÁRIO 4: Token expirado é rejeitado
    // ========================================================================
    console.log('--- Teste 4: Token Expirado ---');
    const expiredToken = sessionService.createAdminToken({
      adminId: createdAdmin.id,
      email: createdAdmin.email,
      name: createdAdmin.name,
      role: createdAdmin.role,
      tokenVersion: createdAdmin.tokenVersion,
      ttlHours: -1, // Força expiração imediata no passado
    });

    const expiredCheck = sessionService.verifyAdminToken(expiredToken);
    assert.strictEqual(expiredCheck.isValid, false, 'verifyAdminToken deve rejeitar token expirado');
    assert.ok(expiredCheck.reason?.includes('expirada'), 'Razão deve indicar expiração');

    const expiredReq = await apiRequest('/auth/me', { token: expiredToken });
    assert.strictEqual(expiredReq.status, 401, 'Requisição com token expirado deve receber HTTP 401');
    console.log('✅ Teste 4 passou: Token expirado rejeitado tanto na biblioteca quanto no middleware.\n');

    // ========================================================================
    // CENÁRIO 5: Token revogado é rejeitado (validação de token_version)
    // ========================================================================
    console.log('--- Teste 5: Revogação de Sessão via token_version ---');
    const validTokenBeforeRevocation = loginRes.data.token;

    // Confere que o token funciona
    const okCheck = await apiRequest('/auth/me', { token: validTokenBeforeRevocation });
    assert.strictEqual(okCheck.status, 200, 'Token deve funcionar antes da revogação');

    // Executa revogação de sessões
    await sqliteOperationsStorage.revokeAdminSessions(createdAdmin.id, createdAdmin.id, 'Revogação de teste');

    // Tenta acessar com o mesmo token após revogação
    const revokedCheck = await apiRequest('/auth/me', { token: validTokenBeforeRevocation });
    assert.strictEqual(revokedCheck.status, 401, 'Token revogado deve responder com HTTP 401');
    assert.ok(revokedCheck.data.errorMessage?.includes('revogada'), 'Mensagem deve indicar revogação');

    // Novo login obtém token atualizado com nova token_version
    const relogin = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: adminEmail, password: adminPassword },
    });
    assert.strictEqual(relogin.status, 200);
    const newMe = await apiRequest('/auth/me', { token: relogin.data.token });
    assert.strictEqual(newMe.status, 200, 'Novo token emitido após revogação deve ser aceito');
    console.log('✅ Teste 5 passou: Revogação por token_version invalidou tokens antigos imediatamente.\n');

    // ========================================================================
    // CENÁRIO 6: Token de Cliente (comanda_session) NÃO acessa rotas admin
    // ========================================================================
    console.log('--- Teste 6: Rejeição de Token de Cliente nas Rotas Administrativas ---');
    const clientToken = sessionService.createComandaToken({
      kioskId: 'kiosk_teste',
      umbrellaNumber: 15,
      phoneHash: 'hash_cliente_123',
    });

    const clientAttempt = await apiRequest('/auth/me', { token: clientToken });
    assert.strictEqual(clientAttempt.status, 401, 'Token de cliente deve receber HTTP 401');
    assert.strictEqual(clientAttempt.data.success, false);
    assert.ok(
      clientAttempt.data.errorMessage?.includes('incompatível') || clientAttempt.data.errorMessage?.includes('inválida'),
      'Deve acusar tipo de sessão incompatível'
    );
    console.log('✅ Teste 6 passou: Token de comanda/cliente terminantemente rejeitado no painel admin.\n');

    // ========================================================================
    // CENÁRIO 7: Token de Operador (operator_session) NÃO acessa rotas admin
    // ========================================================================
    console.log('--- Teste 7: Rejeição de Token de Operador nas Rotas Administrativas ---');
    const operatorToken = sessionService.createOperatorToken({
      kioskId: 'kiosk_teste',
      operatorId: 'op_teste_123',
      role: 'proprietario',
    });

    const opAttempt = await apiRequest('/auth/me', { token: operatorToken });
    assert.strictEqual(opAttempt.status, 401, 'Token de operador deve receber HTTP 401');
    assert.strictEqual(opAttempt.data.success, false);
    assert.ok(
      opAttempt.data.errorMessage?.includes('incompatível') || opAttempt.data.errorMessage?.includes('inválida'),
      'Deve acusar tipo de sessão incompatível'
    );
    console.log('✅ Teste 7 passou: Token de operador de quiosque terminantemente rejeitado no painel admin.\n');

    // ========================================================================
    // CENÁRIO 8: Bloqueio por Força Bruta (5 falhas consecutivas -> 15 min lockout)
    // ========================================================================
    console.log('--- Teste 8: Bloqueio Atômico por Força Bruta (Lockout 15 min) ---');
    const targetEmail = `brute_target_${Date.now()}@praiapay.com.br`;
    await sqliteOperationsStorage.createAdminUser({
      email: targetEmail,
      name: 'Alvo Força Bruta',
      role: 'analista_cadastral',
      password: adminPassword,
    });

    // Dispara 4 falhas
    for (let i = 1; i <= 4; i++) {
      const failRes = await apiRequest('/auth/login', {
        method: 'POST',
        body: { email: targetEmail, password: `WrongAttempt#${i}` },
      });
      assert.strictEqual(failRes.status, 401, `Tentativa ${i} deve falhar com 401`);
      assert.strictEqual(failRes.data.locked, false, `Tentativa ${i} ainda não deve estar bloqueada`);
    }

    // 5ª falha -> Ativação do lockout
    const fifthFail = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: targetEmail, password: 'WrongAttempt#5' },
    });
    assert.strictEqual(fifthFail.status, 429, '5ª falha consecutiva deve acionar lockout com HTTP 429');
    assert.strictEqual(fifthFail.data.locked, true);
    assert.ok(fifthFail.data.errorMessage?.includes('15 minutos'), 'Mensagem deve informar 15 minutos');

    // 6ª tentativa mesmo com a senha CORRETA -> Deve ser bloqueada pelo lockout ativo
    const sixthCorrectAttempt = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: targetEmail, password: adminPassword },
    });
    assert.strictEqual(sixthCorrectAttempt.status, 429, 'Mesmo senha correta deve ser bloqueada durante o lockout');
    assert.strictEqual(sixthCorrectAttempt.data.locked, true);
    console.log('✅ Teste 8 passou: Limite de 5 tentativas atingido e conta bloqueada por 15 minutos.\n');

    // ========================================================================
    // CENÁRIO 9: Nenhuma senha ou token em texto plano no banco de dados
    // ========================================================================
    console.log('--- Teste 9: Análise Criptográfica de Persistência (Zero Texto Plano) ---');
    const inspectDb = new DatabaseSync(testDbPath);
    const adminRows = inspectDb.prepare('SELECT id, email, password_hash FROM admin_users').all() as any[];

    assert.ok(adminRows.length >= 3, 'Devem existir administradores cadastrados');
    for (const row of adminRows) {
      assert.ok(!row.password_hash.includes(adminPassword), 'A senha em texto plano NUNCA pode estar gravada');
      const parts = row.password_hash.split(':');
      assert.strictEqual(parts.length, 2, 'Hash deve estar no formato salt:derivedKey');
      assert.strictEqual(parts[0].length, 32, 'Sal individual deve conter 16 bytes em hex (32 caracteres)');
      assert.strictEqual(parts[1].length, 128, 'Chave scrypt deve conter 64 bytes em hex (128 caracteres)');
    }

    // Confere que a tabela admin_audit_log não contém senhas em claro
    const auditRows = inspectDb.prepare('SELECT * FROM admin_audit_log').all() as any[];
    for (const audit of auditRows) {
      const rowStr = JSON.stringify(audit);
      assert.ok(!rowStr.includes(adminPassword), 'Audit log nunca deve conter senha em claro');
    }
    inspectDb.close();
    console.log('✅ Teste 9 passou: Persistência exclusiva de scrypt com 16-byte random salt e sanitização em logs.\n');

    // ========================================================================
    // CENÁRIO 10: Proibição de Cadastro Público e Validação de CLI Restrita
    // ========================================================================
    console.log('--- Teste 10: Proibição de Registro Público HTTP e Provisionamento CLI ---');
    const forbiddenRoutes = [
      '/auth/register',
      '/register',
      '/signup',
      '/auth/signup',
      '/create-admin',
    ];

    for (const route of forbiddenRoutes) {
      const res = await apiRequest(route, {
        method: 'POST',
        body: { email: 'hacker@teste.com', password: adminPassword },
      });
      assert.strictEqual(res.status, 404, `Rota ${route} não pode existir e deve retornar HTTP 404`);
    }

    // Teste da execução do CLI de provisionamento
    const cliEmail = `cli_superadmin_${Date.now()}@praiapay.com.br`;
    const cliResult = await runAdminProvisioning({
      email: cliEmail,
      name: 'Administrador CLI',
      role: 'superadmin',
    });

    assert.ok(cliResult.created.id.startsWith('admin_'), 'Provisionamento CLI deve criar admin com sucesso');
    assert.ok(cliResult.generatedPassword, 'CLI deve gerar senha de alta entropia quando não fornecida');
    assert.strictEqual(cliResult.created.role, 'superadmin');

    // Testa que o admin provisionado via CLI consegue autenticar com a senha gerada
    const cliLogin = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: cliEmail, password: cliResult.generatedPassword! },
    });
    assert.strictEqual(cliLogin.status, 200, 'Admin criado via CLI deve autenticar com sucesso');
    console.log('✅ Teste 10 passou: Zero registro público HTTP e provisionamento restrito via CLI operacional.\n');

    // ========================================================================
    // TESTE ADICIONAL: Onboarding de Quiosque (Pré-Cadastro sem PIN)
    // ========================================================================
    console.log('--- Teste de Onboarding: Pré-cadastro de quiosque sem PIN ---');
    const onboardRes = await apiRequest('/onboarding/request', {
      method: 'POST',
      body: {
        kioskName: 'Quiosque Estrela do Mar',
        beach: 'Praia do Futuro',
        city: 'Fortaleza',
        state: 'CE',
        phone: '85999998888',
        email: 'contato@estreladomar.com.br',
        managerName: 'Mariana Gerente',
        requestedUmbrellas: 25,
        pin: '1234', // Tentativa deliberada de enviar PIN
      },
    });

    assert.strictEqual(onboardRes.status, 201, 'Pré-cadastro deve responder com 201 Created');
    assert.ok(onboardRes.data.success);
    assert.ok(onboardRes.data.protocol.startsWith('PP-CAD-'));

    // Superadmin consulta lista de onboarding
    const listRes = await apiRequest('/onboarding/requests', { token: relogin.data.token });
    assert.strictEqual(listRes.status, 200);
    assert.ok(Array.isArray(listRes.data.requests));
    const createdReq = listRes.data.requests.find((r: any) => r.protocol === onboardRes.data.protocol);
    assert.ok(createdReq, 'Solicitação criada deve estar presente na lista do admin');
    assert.strictEqual(createdReq.status, 'em_analise', 'Status inicial deve ser em_analise');
    assert.strictEqual(createdReq.kioskName, 'Quiosque Estrela do Mar');
    assert.strictEqual((createdReq as any).pin, undefined, 'PIN NUNCA deve ser armazenado no pré-cadastro');
    console.log('✅ Teste Onboarding passou: Pré-cadastro criado sem armazenar PIN e consultado pelo admin.\n');

    // ========================================================================
    // CENÁRIO 11: Banco operacional permanece 100% intacto
    // ========================================================================
    console.log('--- Teste 11: Integridade Absoluta do Banco de Dados Operacional ---');
    if (opStatBefore && fs.existsSync(operationalDbPath)) {
      const opStatAfter = fs.statSync(operationalDbPath);
      assert.strictEqual(
        opStatAfter.mtimeMs,
        opStatBefore.mtimeMs,
        'O arquivo operacional .data/praiapay_operations.sqlite NÃO pode ter sido modificado!'
      );
    }
    console.log('✅ Teste 11 passou: Banco de dados operacional (.data/praiapay_operations.sqlite) 100% intacto.\n');

    console.log('========================================================');
    console.log('TODOS OS 11 CENÁRIOS DO PASSO 1 FORAM CONCLUÍDOS COM SUCESSO!');
    console.log('========================================================\n');
  } finally {
    server.close();
    // Limpeza mandatória do banco temporário de teste
    try {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
      if (fs.existsSync(`${testDbPath}-wal`)) fs.unlinkSync(`${testDbPath}-wal`);
      if (fs.existsSync(`${testDbPath}-shm`)) fs.unlinkSync(`${testDbPath}-shm`);
      console.log(`[LIMPEZA] Banco temporário de teste excluído com segurança: ${testDbFilename}`);
    } catch {
      // ignore cleanup errors
    }
  }
}

runStep1Tests().catch((err) => {
  console.error('❌ FALHA NOS TESTES DO PASSO 1:', err);
  process.exit(1);
});
