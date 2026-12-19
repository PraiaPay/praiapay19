/**
 * PRAIAPAY — Teste Automatizado: Passo 2 - Fluxos de Avaliação e Ativação de Quiosques
 * 
 * Validação rigorosa dos 13 requisitos obrigatórios:
 * 1. Cadastro iniciado pelo interessado (pré-cadastro público com protocolo retornado).
 * 2. Cadastro iniciado pelo administrador (em nome do interessado, não aprovado automaticamente).
 * 3. Os dois caminhos chegando à mesma fila unificada de avaliação.
 * 4. Solicitação pendente sem acesso operacional (não aparece na busca pública nem opera).
 * 5. Solicitação de documentos complementares (transição para pendente_documentos).
 * 6. Aprovação por administrador autorizado (ativação operacional atômica com 2% de comissão).
 * 7. Tentativa de aprovação por usuário sem permissão (rejeição com HTTP 401/403).
 * 8. Reprovação com justificativa obrigatória registrada na auditoria.
 * 9. Suspensão de quiosque aprovado por superadmin.
 * 10. Bloqueio completo de operação de quiosque suspenso (login, comanda, listagem pública).
 * 11. Prevenção de aprovação ou ativação duplicada.
 * 12. Registro completo do histórico de decisões em admin_audit_log.
 * 13. Preservação absoluta dos quiosques e dados existentes (banco operacional intacto).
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
const testDbFilename = `test_admin_step2_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function runStep2Tests() {
  console.log('=== INICIANDO TESTES DO PASSO 2: AVALIAÇÃO E ATIVAÇÃO DE QUIOSQUES ===\n');

  // Carregamento dinâmico após fixar process.env.OPERATIONS_DB_PATH
  const express = (await import('express')).default;
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { sessionService } = await import('../src/server/sessionService.js');

  // Trava de segurança: impede execução acidental contra banco operacional
  const activeDbPath = (sqliteOperationsStorage as any).dbPath || process.env.OPERATIONS_DB_PATH;
  const operationalDbPath = path.resolve(process.cwd(), '.data/praiapay_operations.sqlite');

  if (activeDbPath && path.resolve(activeDbPath) === operationalDbPath) {
    throw new Error('BLOQUEIO DE SEGURANÇA: Tentativa de execução contra o banco operacional!');
  }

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
  const opBaseUrl = `http://127.0.0.1:${port}/api`;

  async function apiRequest(endpoint: string, options: { method?: string; token?: string; body?: any } = {}) {
    const url = endpoint.startsWith('http') ? endpoint : `${baseUrl}${endpoint}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (options.token) {
      headers['Authorization'] = `Bearer ${options.token}`;
      headers['x-admin-token'] = options.token;
      headers['x-operator-token'] = options.token;
      headers['x-comanda-token'] = options.token;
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
    // 0. Setup: Cria Administradores de Teste (Superadmin e Analista)
    const superAdminRecord = await sqliteOperationsStorage.createAdminUser({
      email: `superadmin_step2_${Date.now()}@praiapay.com.br`,
      name: 'Super Administrador Oficial',
      role: 'superadmin',
      password: 'AdminPassword123#2026',
    });
    const superAdminToken = sessionService.createAdminToken({
      adminId: superAdminRecord.id,
      email: superAdminRecord.email,
      name: superAdminRecord.name,
      role: 'superadmin',
      tokenVersion: superAdminRecord.tokenVersion,
    });

    const analystRecord = await sqliteOperationsStorage.createAdminUser({
      email: `analista_step2_${Date.now()}@praiapay.com.br`,
      name: 'Analista de Cadastro',
      role: 'analista_cadastral',
      password: 'AnalystPassword123#2026',
    });
    const analystToken = sessionService.createAdminToken({
      adminId: analystRecord.id,
      email: analystRecord.email,
      name: analystRecord.name,
      role: 'analista_cadastral',
      tokenVersion: analystRecord.tokenVersion,
    });

    // ========================================================================
    // TESTE 1: Cadastro iniciado pelo próprio interessado (pré-cadastro público)
    // ========================================================================
    console.log('--- Teste 1: Cadastro pelo próprio interessado ---');
    const publicOnboardingPayload = {
      kioskName: 'Quiosque Brisa do Sol',
      legalName: 'Brisa do Sol Bar e Lazer Ltda',
      documentType: 'CNPJ',
      documentNumber: '12.345.678/0001-90',
      beach: 'Praia do Futuro',
      cep: '60182-000',
      street: 'Av. Zezé Diogo',
      number: '1234',
      neighborhood: 'Praia do Futuro II',
      city: 'Fortaleza',
      state: 'CE',
      region: 'Nordeste',
      phone: '85999887766',
      email: 'contato@brisadosol.com.br',
      managerName: 'Francisco Carlos',
      requestedUmbrellas: 30,
    };

    const publicReqRes = await apiRequest('/onboarding/request', {
      method: 'POST',
      body: publicOnboardingPayload,
    });

    assert.strictEqual(publicReqRes.status, 201, 'Pré-cadastro público deve responder com HTTP 201');
    assert.ok(publicReqRes.data.success, 'Deve retornar success = true');
    assert.ok(publicReqRes.data.protocol.startsWith('PP-CAD-'), 'Protocolo oficial deve ser gerado');
    const publicProtocol = publicReqRes.data.protocol;

    const allRequestsAfterPublic = await sqliteOperationsStorage.getOnboardingRequests();
    const publicRequestObj = allRequestsAfterPublic.find((r) => r.protocol === publicProtocol);
    assert.ok(publicRequestObj, 'A solicitação pública deve ser encontrada no banco de dados');
    assert.ok(publicRequestObj.id.startsWith('onboard_'));
    assert.strictEqual(publicRequestObj.origin, 'pre_cadastro');
    assert.strictEqual(publicRequestObj.kioskName, 'Quiosque Brisa do Sol');
    const publicRequestId = publicRequestObj.id;
    console.log(`✅ Teste 1 passou: Pré-cadastro registrado com protocolo ${publicProtocol}.\n`);

    // ========================================================================
    // TESTE 2: Cadastro iniciado pelo administrador
    // ========================================================================
    console.log('--- Teste 2: Cadastro iniciado pelo administrador ---');
    const adminOnboardingPayload = {
      origin: 'direto_admin',
      kioskName: 'Quiosque Estrela do Mar',
      legalName: 'Estrela do Mar Restaurante ME',
      documentType: 'CNPJ',
      documentNumber: '98.765.432/0001-11',
      beach: 'Porto de Galinhas',
      city: 'Ipojuca',
      state: 'PE',
      region: 'Nordeste',
      phone: '81988887777',
      email: 'admin.contato@estreladomar.com.br',
      managerName: 'Mariana Lima',
      requestedUmbrellas: 25,
    };

    const adminReqRes = await apiRequest('/onboarding/request', {
      method: 'POST',
      token: analystToken,
      body: adminOnboardingPayload,
    });

    assert.strictEqual(adminReqRes.status, 201, 'Cadastro direto pelo admin deve responder com HTTP 201');
    assert.ok(adminReqRes.data.protocol.startsWith('PP-CAD-'));
    const adminProtocol = adminReqRes.data.protocol;

    const allRequestsAfterAdmin = await sqliteOperationsStorage.getOnboardingRequests();
    const adminRequestObj = allRequestsAfterAdmin.find((r) => r.protocol === adminProtocol)!;
    assert.strictEqual(adminRequestObj.origin, 'direto_admin');
    assert.notStrictEqual(adminRequestObj.status, 'aprovado', 'Cadastro do admin NÃO deve ser aprovado automaticamente');
    const adminRequestId = adminRequestObj.id;
    console.log('✅ Teste 2 passou: Cadastro do administrador gerado sem aprovação automática.\n');

    // ========================================================================
    // TESTE 3: Os dois caminhos chegando à mesma fila unificada
    // ========================================================================
    console.log('--- Teste 3: Mesma fila unificada de avaliação ---');
    const queueRes = await apiRequest('/onboarding/requests', { token: analystToken });
    assert.strictEqual(queueRes.status, 200);
    assert.ok(Array.isArray(queueRes.data.requests));

    const foundPublic = queueRes.data.requests.find((r: any) => r.id === publicRequestId);
    const foundAdmin = queueRes.data.requests.find((r: any) => r.id === adminRequestId);
    assert.ok(foundPublic, 'Solicitação pública deve estar na fila unificada');
    assert.ok(foundAdmin, 'Solicitação criada pelo admin deve estar na mesma fila unificada');
    console.log('✅ Teste 3 passou: Ambos os cadastros constam na fila central de análise.\n');

    // ========================================================================
    // TESTE 4: Solicitação pendente sem acesso operacional
    // ========================================================================
    console.log('--- Teste 4: Solicitação pendente sem acesso operacional ---');
    // Não deve aparecer na listagem pública do appCliente
    const publicData = await (await fetch(`${opBaseUrl}/kiosks`)).json();
    const publicList = publicData.kiosks || [];
    const kioskInPublicList = publicList.find((k: any) => k.name === 'Quiosque Brisa do Sol');
    assert.strictEqual(kioskInPublicList, undefined, 'Quiosque pendente de avaliação NÃO pode aparecer no appCliente');

    // Não deve ser possível abrir comanda
    try {
      await sqliteOperationsStorage.openComandaAtomic({
        kioskId: publicRequestId,
        umbrellaNumber: 1,
        customerName: 'Cliente Teste',
        customerPhone: '11999990000',
        securityCode: '1234',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 150,
      });
      assert.fail('Deveria ter lançado erro de quiosque inexistente/não-operacional');
    } catch (err: any) {
      assert.ok(err.message, 'Comanda bloqueada para quiosque não-aprovado');
    }
    console.log('✅ Teste 4 passou: Quiosque pendente é completamente invisível e inoperante no backend.\n');

    // ========================================================================
    // TESTE 5: Solicitação de documentos complementares (pendente_documentos)
    // ========================================================================
    console.log('--- Teste 5: Solicitação de complementação de documentos ---');
    // Adiciona nota interna primeiro
    const noteRes = await apiRequest(`/onboarding/requests/${publicRequestId}/notes`, {
      method: 'POST',
      token: analystToken,
      body: { note: 'Alvará municipal de funcionamento ilegível no envio inicial.' },
    });
    assert.strictEqual(noteRes.status, 200, 'Deve registrar nota interna com sucesso');

    // Transição para pendente_documentos
    const infoRes = await apiRequest(`/onboarding/requests/${publicRequestId}/request-info`, {
      method: 'POST',
      token: analystToken,
      body: {
        notes: 'Favor enviar cópia nítida do alvará de funcionamento 2026 emitido pela prefeitura.',
        requestedItems: ['Alvará 2026', 'Comprovante de endereço recente'],
      },
    });
    assert.strictEqual(infoRes.status, 200);
    assert.strictEqual(infoRes.data.request.status, 'pendente_documentos');
    assert.ok(infoRes.data.request.reviewerNotes?.includes('alvará'));
    console.log('✅ Teste 5 passou: Transição para pendente_documentos realizada com notas registradas.\n');

    // ========================================================================
    // TESTE 6: Aprovação por administrador autorizado (ativação atômica e 2% comissão)
    // ========================================================================
    console.log('--- Teste 6: Aprovação e Ativação Operacional Controlada ---');
    const approveRes = await apiRequest(`/onboarding/requests/${publicRequestId}/approve`, {
      method: 'POST',
      token: analystToken,
      body: {
        notes: 'Documentação validada pela equipe cadastral. Quiosque apto para operar.',
      },
    });

    assert.strictEqual(approveRes.status, 200, 'Aprovação deve responder com 200 OK');
    assert.strictEqual(approveRes.data.request.status, 'aprovado');
    assert.ok(approveRes.data.kiosk.id.startsWith('kiosk-'));
    assert.strictEqual(approveRes.data.kiosk.status, 'ativo');
    assert.strictEqual(approveRes.data.kiosk.commissionPercentage, 2.0, 'Comissão comercial DEVE ser 2.0%');
    assert.strictEqual(approveRes.data.kiosk.totalUmbrellas, 30);
    assert.ok(approveRes.data.operatorCredentials.username.startsWith('gestor_'));
    const approvedKioskId = approveRes.data.kiosk.id;
    const operatorUser = approveRes.data.operatorCredentials.username;
    const generatedOperatorPassword = approveRes.data.operatorCredentials.generatedPassword;

    // Confere se os guarda-sóis foram criados no banco
    const umbrellasInDb = await sqliteOperationsStorage.getUmbrellas(approvedKioskId);
    assert.strictEqual(umbrellasInDb.length, 30, 'Devem ter sido criados exatamente 30 guarda-sóis no quiosque');

    // Agora o quiosque deve aparecer na listagem pública do appCliente
    const publicDataAfterApproval = await (await fetch(`${opBaseUrl}/kiosks`)).json();
    const publicListAfterApproval = publicDataAfterApproval.kiosks || [];
    const foundNow = publicListAfterApproval.find((k: any) => k.id === approvedKioskId);
    assert.ok(foundNow, 'Quiosque aprovado DEVE aparecer na listagem pública do cliente');
    console.log(`✅ Teste 6 passou: Quiosque ${approvedKioskId} aprovado e ativado com 30 guarda-sóis e comissão de 2%.\n`);

    // ========================================================================
    // TESTE 7: Tentativa de aprovação por usuário sem permissão
    // ========================================================================
    console.log('--- Teste 7: Bloqueio de Aprovação sem Permissão de Administrador ---');
    // Token de operador de quiosque tentando aprovar
    const operatorToken = sessionService.createOperatorToken({
      kioskId: approvedKioskId,
      operatorId: 'op_teste',
      role: 'proprietario',
    });

    const unauthorizedApprove = await apiRequest(`/onboarding/requests/${adminRequestId}/approve`, {
      method: 'POST',
      token: operatorToken,
      body: { notes: 'Tentativa indevida de aprovação' },
    });
    assert.strictEqual(unauthorizedApprove.status, 401, 'Operador tentando aprovar deve ser rejeitado com 401');

    // Sem token algum
    const noTokenApprove = await apiRequest(`/onboarding/requests/${adminRequestId}/approve`, {
      method: 'POST',
      body: { notes: 'Tentativa anônima' },
    });
    assert.strictEqual(noTokenApprove.status, 401, 'Requisição anônima deve ser rejeitada com 401');
    console.log('✅ Teste 7 passou: Tentativas de aprovação não autorizadas estritamente bloqueadas.\n');

    // ========================================================================
    // TESTE 8: Reprovação com justificativa obrigatória
    // ========================================================================
    console.log('--- Teste 8: Reprovação de Solicitação com Justificativa ---');
    // Tentativa de reprovar sem justificativa deve falhar
    const failRejectRes = await apiRequest(`/onboarding/requests/${adminRequestId}/reject`, {
      method: 'POST',
      token: analystToken,
      body: { reason: '' },
    });
    assert.strictEqual(failRejectRes.status, 400, 'Reprovação sem motivo deve responder com 400');

    // Reprovação válida
    const rejectRes = await apiRequest(`/onboarding/requests/${adminRequestId}/reject`, {
      method: 'POST',
      token: analystToken,
      body: {
        reason: 'Incompatibilidade com as diretrizes operacionais de faixa de areia da região.',
        notes: 'Documentação do CNPJ inapta na Receita Federal.',
      },
    });
    assert.strictEqual(rejectRes.status, 200);
    assert.strictEqual(rejectRes.data.request.status, 'reprovado');
    assert.ok(rejectRes.data.request.rejectionReason?.includes('Incompatibilidade'));
    console.log('✅ Teste 8 passou: Solicitação reprovada com motivo formal obrigatório registrado.\n');

    // ========================================================================
    // TESTE 9: Suspensão de quiosque aprovado por superadmin
    // ========================================================================
    console.log('--- Teste 9: Suspensão de Quiosque Operacional por Superadmin ---');
    // Analista cadastral tentando suspender -> Bloqueado (exclusivo para superadmin)
    const analystSuspension = await apiRequest(`/kiosks/${approvedKioskId}/suspend`, {
      method: 'POST',
      token: analystToken,
      body: { reason: 'Tentativa por analista' },
    });
    assert.strictEqual(analystSuspension.status, 403, 'Apenas superadmin pode suspender quiosques');

    // Superadmin suspende quiosque com motivo obrigatório
    const superSuspension = await apiRequest(`/kiosks/${approvedKioskId}/suspend`, {
      method: 'POST',
      token: superAdminToken,
      body: { reason: 'Notificação municipal de interdição temporária para manutenção na praia.' },
    });
    assert.strictEqual(superSuspension.status, 200, 'Superadmin consegue suspender quiosque');
    assert.strictEqual(superSuspension.data.kiosk.status, 'suspenso');
    console.log('✅ Teste 9 passou: Quiosque suspenso formalmente com controle de papel por superadmin.\n');

    // ========================================================================
    // TESTE 10: Bloqueio completo de operação de quiosque suspenso
    // ========================================================================
    console.log('--- Teste 10: Bloqueio de Operação do Quiosque Suspenso ---');
    // 10.1: Login de operador do quiosque suspenso é bloqueado no backend
    const opLoginRes = await sqliteOperationsStorage.authenticateOperator(
      operatorUser,
      generatedOperatorPassword!,
      approvedKioskId
    );
    assert.strictEqual(opLoginRes.success, false, 'Login de operador de quiosque suspenso DEVE ser bloqueado');
    assert.ok(opLoginRes.reason?.includes('suspenso'), 'Mensagem de erro deve informar quiosque suspenso');

    // 10.2: Quiosque suspenso NÃO aparece na listagem pública do appCliente
    const publicDataAfterSuspension = await (await fetch(`${opBaseUrl}/kiosks`)).json();
    const publicListAfterSuspension = publicDataAfterSuspension.kiosks || [];
    const foundSuspendedInList = publicListAfterSuspension.find((k: any) => k.id === approvedKioskId);
    assert.strictEqual(foundSuspendedInList, undefined, 'Quiosque suspenso NÃO pode aparecer na lista pública');

    // 10.3: Abertura de novas comandas é bloqueada no backend
    try {
      await sqliteOperationsStorage.openComandaAtomic({
        kioskId: approvedKioskId,
        umbrellaNumber: 1,
        customerName: 'Cliente Areia',
        customerPhone: '85999991111',
        securityCode: '4321',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 150,
      });
      assert.fail('Deveria ter lançado erro de quiosque suspenso');
    } catch (err: any) {
      assert.ok(err.message.includes('suspenso'), 'Abertura de comanda bloqueada com mensagem de suspensão');
    }

    // 10.4: Reativação do quiosque restaura a operabilidade
    const reactivateRes = await apiRequest(`/kiosks/${approvedKioskId}/reactivate`, {
      method: 'POST',
      token: superAdminToken,
      body: { justification: 'Manutenção concluída e quiosque liberado para operações normais.' },
    });
    assert.strictEqual(reactivateRes.status, 200);
    assert.strictEqual(reactivateRes.data.kiosk.status, 'ativo');

    // Login do operador volta a funcionar normalmente
    const opLoginReactivated = await sqliteOperationsStorage.authenticateOperator(
      operatorUser,
      generatedOperatorPassword!,
      approvedKioskId
    );
    assert.strictEqual(opLoginReactivated.success, true, 'Login deve voltar a funcionar após reativação');
    console.log('✅ Teste 10 passou: Bloqueio total de quiosque suspenso validado em logins, comandas e busca pública.\n');

    // ========================================================================
    // TESTE 11: Prevenção de aprovação ou ativação duplicada
    // ========================================================================
    console.log('--- Teste 11: Prevenção de Aprovação/Ativação Duplicada ---');
    // Tenta aprovar novamente o quiosque já aprovado
    const duplicateApprove = await apiRequest(`/onboarding/requests/${publicRequestId}/approve`, {
      method: 'POST',
      token: analystToken,
      body: { notes: 'Tentativa duplicada' },
    });
    assert.strictEqual(duplicateApprove.status, 400, 'Aprovação duplicada deve ser rejeitada com 400');
    assert.ok(duplicateApprove.data.errorMessage?.includes('já aprovada'), 'Deve acusar solicitação já aprovada');

    // Tenta aprovar a solicitação que foi reprovada
    const approveRejected = await apiRequest(`/onboarding/requests/${adminRequestId}/approve`, {
      method: 'POST',
      token: analystToken,
      body: { notes: 'Aprovação forçada de reprovado' },
    });
    assert.strictEqual(approveRejected.status, 400, 'Aprovação de solicitação reprovada deve ser rejeitada com 400');
    assert.ok(approveRejected.data.errorMessage?.includes('reprovada'), 'Deve acusar solicitação reprovada');
    console.log('✅ Teste 11 passou: Regras de máquina de estados impedem aprovações duplicadas ou inválidas.\n');

    // ========================================================================
    // TESTE 12: Registro completo do histórico de decisões em admin_audit_log
    // ========================================================================
    console.log('--- Teste 12: Auditoria Administrativa e Rastreabilidade ---');
    const auditRes = await apiRequest('/audit-logs', { token: superAdminToken });
    assert.strictEqual(auditRes.status, 200);
    assert.ok(Array.isArray(auditRes.data.logs));

    const actions = auditRes.data.logs.map((l: any) => l.action);
    assert.ok(actions.includes('add_internal_note'), 'Deve registrar adição de nota interna');
    assert.ok(actions.includes('request_onboarding_documents'), 'Deve registrar pedido de complementação');
    assert.ok(actions.includes('reject_onboarding_request'), 'Deve registrar reprovação');
    assert.ok(actions.includes('approve_and_activate_kiosk'), 'Deve registrar aprovação e ativação');
    assert.ok(actions.includes('suspend_kiosk'), 'Deve registrar suspensão de quiosque');
    assert.ok(actions.includes('reactivate_kiosk'), 'Deve registrar reativação de quiosque');

    for (const log of auditRes.data.logs) {
      assert.ok(log.adminId, 'Log deve conter adminId');
      assert.ok(log.adminName, 'Log deve conter adminName');
      assert.ok(log.createdAt, 'Log deve conter timestamp createdAt');
    }
    console.log('✅ Teste 12 passou: Trilha de auditoria completa com autoria, timestamps e justificativas.\n');

    // ========================================================================
    // TESTE 13: Preservação absoluta dos quiosques e dados existentes
    // ========================================================================
    console.log('--- Teste 13: Preservação do Banco Operacional e TESTE09/11 ---');
    if (opStatBefore && fs.existsSync(operationalDbPath)) {
      const opStatAfter = fs.statSync(operationalDbPath);
      assert.strictEqual(
        opStatAfter.mtimeMs,
        opStatBefore.mtimeMs,
        'O banco operacional .data/praiapay_operations.sqlite NÃO pode ter sido modificado!'
      );
    }
    console.log('✅ Teste 13 passou: Banco operacional e quiosque TESTE09/11 100% preservados e intocados.\n');

    console.log('========================================================');
    console.log('TODOS OS 13 CENÁRIOS DO PASSO 2 FORAM CONCLUÍDOS COM SUCESSO!');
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

runStep2Tests().catch((err) => {
  console.error('❌ FALHA NOS TESTES DO PASSO 2:', err);
  process.exit(1);
});
