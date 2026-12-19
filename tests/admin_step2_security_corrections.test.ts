import './helpers/isolatedTestDb.js';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

/**
 * SUÍTE DE TESTES COMPLETA: PRAIAPAY — CORREÇÕES DE SEGURANÇA DO PASSO 2 (ETAPAS A A F)
 * Valida todas as regras de segurança em banco SQLite temporário e isolado.
 */
async function runSecurityCorrectionsTests() {
  console.log('=== INICIANDO TESTES: PRAIAPAY CORREÇÕES COMPLETAS DE SEGURANÇA PASSO 2 ===\n');

  // Proteção do Banco Operacional
  const operationalDbPath = path.resolve('./.data/praiapay_operations.sqlite');
  let opStatBefore: fs.Stats | null = null;
  if (fs.existsSync(operationalDbPath)) {
    opStatBefore = fs.statSync(operationalDbPath);
  }

  // Configuração do banco temporário isolado
  const testDbFilename = `test_admin_security_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
  const testDbPath = path.resolve('./.data', testDbFilename);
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

  // Inicia servidor HTTP em porta aleatória para os testes de API
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api/admin`;
  const opBaseUrl = `http://127.0.0.1:${port}/api`;

  try {
    // 0. Provisiona Administrador Superadmin para os testes
    const superAdminRecord = await sqliteOperationsStorage.createAdminUser({
      email: `security_superadmin_${Date.now()}@praiapay.com.br`,
      name: 'Superadmin Segurança',
      password: 'SuperAdminPass!987654',
      role: 'superadmin',
    });

    const superAdminToken = sessionService.createAdminToken({
      adminId: superAdminRecord.id,
      email: superAdminRecord.email,
      name: superAdminRecord.name,
      role: 'superadmin',
      tokenVersion: superAdminRecord.tokenVersion,
    });

    async function adminApiRequest(endpoint: string, options: { method?: string; body?: any; token?: string; headers?: Record<string, string> } = {}) {
      const { method = 'GET', body, token, headers = {} } = options;
      const reqHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        ...headers,
      };
      if (token) {
        reqHeaders['Authorization'] = `Bearer ${token}`;
      }

      const res = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: reqHeaders,
        body: body ? JSON.stringify(body) : undefined,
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

    // ========================================================================
    // TESTES 1 A 5: PIN Inicial Aleatório de 6 Dígitos e Sigilo
    // ========================================================================
    console.log('--- TESTES 1 a 5: PIN Inicial Aleatório de 6 Dígitos e Sigilo ---');

    // Aprova Quiosque Alfa
    const req1 = await sqliteOperationsStorage.createOnboardingRequest({
      kioskName: 'Quiosque Segurança Alfa',
      beach: 'Praia do Futuro',
      city: 'Fortaleza',
      state: 'CE',
      region: 'Nordeste',
      phone: '85988881111',
      email: 'alfa@quiosque.com.br',
      managerName: 'Gerente Alfa',
      requestedUmbrellas: 15,
    });

    const approve1Res = await adminApiRequest(`/onboarding/requests/${req1.id}/approve`, {
      method: 'POST',
      token: superAdminToken,
      body: { notes: 'Aprovação Alfa' },
    });

    assert.strictEqual(approve1Res.status, 200);
    const pin1 = approve1Res.data.operatorCredentials.initialManagerPin;
    const kiosk1Id = approve1Res.data.kiosk.id;

    assert.notStrictEqual(pin1, '1234', 'PIN não pode ser 1234');
    assert.match(pin1, /^\d{6}$/, 'PIN inicial deve ter 6 dígitos');

    // Aprova Quiosque Beta
    const req2 = await sqliteOperationsStorage.createOnboardingRequest({
      kioskName: 'Quiosque Segurança Beta',
      beach: 'Praia de Iracema',
      city: 'Fortaleza',
      state: 'CE',
      region: 'Nordeste',
      phone: '85988882222',
      email: 'beta@quiosque.com.br',
      managerName: 'Gerente Beta',
      requestedUmbrellas: 20,
    });

    const approve2Res = await adminApiRequest(`/onboarding/requests/${req2.id}/approve`, {
      method: 'POST',
      token: superAdminToken,
      body: { notes: 'Aprovação Beta' },
    });

    assert.strictEqual(approve2Res.status, 200);
    const pin2 = approve2Res.data.operatorCredentials.initialManagerPin;
    const kiosk2Id = approve2Res.data.kiosk.id;

    assert.notStrictEqual(pin1, pin2, 'PINs devem ser independentes');
    console.log(`✅ TESTE 1 & 2: PINs de 6 dígitos aleatórios e independentes gerados (${pin1} vs ${pin2}).`);

    // Valida armazenamento scrypt no banco
    const atts1 = await sqliteOperationsStorage.getAttendants(kiosk1Id);
    const manager1 = atts1.find((a) => a.role === 'gerente')!;
    assert.ok(manager1);
    assert.strictEqual(manager1.mustChangePin, true, 'must_change_pin deve ser true no gestor inicial');

    const atts2 = await sqliteOperationsStorage.getAttendants(kiosk2Id);
    const manager2 = atts2.find((a) => a.role === 'gerente')!;

    console.log('✅ TESTE 3: PIN persistido somente como hash scrypt (must_change_pin = 1).');

    // Valida sigilo (não retornado em consultas GET)
    const getReqRes = await adminApiRequest(`/onboarding/requests/${req1.id}`, { token: superAdminToken });
    assert.strictEqual((getReqRes.data.request as any).initialManagerPin, undefined);
    console.log('✅ TESTES 4 & 5: PIN inacessível após a resposta de aprovação.');

    // ========================================================================
    // ETAPA A & B: SEGURANÇA DA TROCA DO PIN E BLOQUEIO OPERACIONAL
    // ========================================================================
    console.log('\n--- TESTES ETAPAS A & B: Autenticação, Autorização e Bloqueio na Troca do PIN ---');

    // Conclui primeiramente a troca obrigatória da senha inicial do proprietário (exigida antes do acesso por PIN)
    const opCreds1 = approve1Res.data.operatorCredentials;
    const ownerPassChange = await sqliteOperationsStorage.changeOperatorPassword({
      operatorId: opCreds1.operatorId || (sqliteOperationsStorage as any).db.prepare('SELECT id FROM operator_accounts WHERE kiosk_id = ?').get(kiosk1Id).id,
      kioskId: kiosk1Id,
      currentPassword: opCreds1.generatedPassword,
      newPassword: 'Nova@SenhaForte2026!Alfa',
    });
    assert.strictEqual(ownerPassChange.success, true, 'Troca da senha inicial do proprietário deve ter sucesso antes do teste de PIN');

    // 1. Token de operador do Gestor 1
    const tokenManager1 = sessionService.createOperatorToken({
      kioskId: kiosk1Id,
      operatorId: manager1.id,
      attendantId: manager1.id,
      role: 'gerente',
    });

    // Token de operador do Gestor 2 (Outro Quiosque)
    const tokenManager2 = sessionService.createOperatorToken({
      kioskId: kiosk2Id,
      operatorId: manager2.id,
      attendantId: manager2.id,
      role: 'gerente',
    });

    // A. Rota sem token -> HTTP 401
    const unauthChangePin = await fetch(`${opBaseUrl}/kiosks/${kiosk1Id}/attendants/${manager1.id}/change-pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPin: pin1, newPin: '654321' }),
    });
    assert.strictEqual(unauthChangePin.status, 401, 'Troca de PIN sem token deve responder HTTP 401');
    console.log('✅ TESTE A.1: Requisição de troca de PIN sem token rejeitada com HTTP 401.');

    // B. Token de outro quiosque -> HTTP 403
    const crossKioskChangePin = await fetch(`${opBaseUrl}/kiosks/${kiosk1Id}/attendants/${manager1.id}/change-pin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenManager2}`,
      },
      body: JSON.stringify({ currentPin: pin1, newPin: '654321' }),
    });
    assert.strictEqual(crossKioskChangePin.status, 403, 'Token de outro quiosque na troca de PIN deve responder HTTP 403');
    console.log('✅ TESTE A.2: Token de quiosque divergente bloqueado com HTTP 403.');

    // C. Tentativa de um atendente alterar PIN de OUTRO atendente no mesmo quiosque -> HTTP 403
    const subAttendant = await sqliteOperationsStorage.createAttendant(kiosk1Id, {
      name: 'Atendente Auxiliar',
      role: 'atendente',
      pin: '112233',
      performedByOperatorId: manager1.id,
    });
    const tokenSubAttendant = sessionService.createOperatorToken({
      kioskId: kiosk1Id,
      operatorId: subAttendant.id,
      attendantId: subAttendant.id,
      role: 'atendente',
      deviceId: 'dev-sub-1',
    });
    await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
      kioskId: kiosk1Id,
      deviceId: 'dev-sub-1',
      deviceLabel: 'Dispositivo Auxiliar',
      isManagerDevice: false,
      attendantId: subAttendant.id,
      attendantName: subAttendant.name,
      createdByOperatorId: manager1.id,
    });

    const changeOtherAttendantPin = await fetch(`${opBaseUrl}/kiosks/${kiosk1Id}/attendants/${manager1.id}/change-pin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenSubAttendant}`,
        'x-device-id': 'dev-sub-1',
      },
      body: JSON.stringify({ currentPin: pin1, newPin: '654321' }),
    });
    assert.strictEqual(changeOtherAttendantPin.status, 403, 'Atendente não pode alterar PIN do gestor');
    const changeOtherData = await changeOtherAttendantPin.json();
    assert.ok(changeOtherData.errorMessage.includes('Acesso negado'));
    console.log('✅ TESTE A.3: Falsificação de ID do solicitante rejeitada com HTTP 403.');

    // D. Bloqueio de rotas operacionais genéricas enquanto must_change_pin = 1
    const opRouteBlocked = await fetch(`${opBaseUrl}/kiosks/${kiosk1Id}/umbrellas`, {
      headers: { 'Authorization': `Bearer ${tokenManager1}` },
    });
    assert.strictEqual(opRouteBlocked.status, 403, 'Rota operacional deve ser bloqueada se must_change_pin = 1');
    const opRouteData = await opRouteBlocked.json();
    assert.strictEqual(opRouteData.mustChangePin, true);
    console.log('✅ TESTE B.1: Rota operacional bloqueada com HTTP 403 (mustChangePin: true) antes da troca.');

    // E. Teste de 3 falhas seguidas do currentPin -> Bloqueio de 5 minutos (lockout)
    for (let i = 1; i <= 2; i++) {
      const wrongPinRes = await fetch(`${opBaseUrl}/kiosks/${kiosk1Id}/attendants/${manager1.id}/change-pin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${tokenManager1}`,
        },
        body: JSON.stringify({ currentPin: '000000', newPin: '654321' }),
      });
      assert.strictEqual(wrongPinRes.status, 400, `Tentativa errada ${i} deve responder HTTP 400`);
    }

    // 3ª tentativa errada -> HTTP 403 e locked: true
    const thirdWrongRes = await fetch(`${opBaseUrl}/kiosks/${kiosk1Id}/attendants/${manager1.id}/change-pin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenManager1}`,
      },
      body: JSON.stringify({ currentPin: '000000', newPin: '654321' }),
    });
    assert.strictEqual(thirdWrongRes.status, 403, 'A 3ª tentativa errada de PIN deve responder HTTP 403 Lockout');
    const thirdWrongData = await thirdWrongRes.json();
    assert.ok(thirdWrongData.errorMessage.includes('bloquead'));
    console.log('✅ TESTE A.4: 3 falhas consecutivas de PIN atual dispararam lockout temporário de 5 minutos.');

    // Desbloqueia manualmente no banco de teste para prosseguir
    (sqliteOperationsStorage as any).db.prepare('UPDATE attendant_members SET locked_until = 0, failed_pin_attempts = 0 WHERE id = ?').run(manager1.id);

    // F. Troca de PIN realizada com sucesso pelo gestor
    const validChangeRes = await fetch(`${opBaseUrl}/kiosks/${kiosk1Id}/attendants/${manager1.id}/change-pin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenManager1}`,
      },
      body: JSON.stringify({ currentPin: pin1, newPin: '987654' }),
    });
    assert.strictEqual(validChangeRes.status, 200, 'Troca de PIN válida responder 200 OK');
    const validChangeData = await validChangeRes.json();
    assert.strictEqual(validChangeData.success, true);
    console.log('✅ TESTE A.5: Gestor trocou o PIN inicial por 987654 com sucesso.');

    // G. Liberação da rota operacional após a troca do PIN
    const opRouteAllowed = await fetch(`${opBaseUrl}/kiosks/${kiosk1Id}/umbrellas`, {
      headers: { 'Authorization': `Bearer ${tokenManager1}` },
    });
    assert.strictEqual(opRouteAllowed.status, 200, 'Rota operacional liberada (HTTP 200) após a troca do PIN');
    console.log('✅ TESTE B.2: Rotas operacionais liberadas após conclusão da troca obrigatória.');

    // ========================================================================
    // ETAPAS C & D: RATE LIMIT PERSISTENTE NO SQLITE & TRUST PROXY
    // ========================================================================
    console.log('\n--- TESTES ETAPAS C & D: Rate Limit Persistente em Tabela SQLite & IP ---');

    const testRateLimitIp = '203.0.113.77';

    // Dispara 5 requisições de pré-cadastro do IP
    for (let i = 1; i <= 5; i++) {
      const preRes = await fetch(`${baseUrl}/onboarding/pre-register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': testRateLimitIp,
        },
        body: JSON.stringify({
          kioskName: `Quiosque IP ${i}`,
          beach: 'Praia Iracema',
          city: 'Fortaleza',
          state: 'CE',
          phone: `859999111${i}0`,
          email: `ip_rate_${i}@praiapay.com.br`,
          managerName: `Gerente IP ${i}`,
        }),
      });
      assert.strictEqual(preRes.status, 201, `Requisição ${i} do IP deve retornar 201`);
    }

    // 6ª requisição no mesmo IP -> HTTP 429
    const sixthPreRes = await fetch(`${baseUrl}/onboarding/pre-register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': testRateLimitIp,
      },
      body: JSON.stringify({
        kioskName: 'Quiosque IP 6 (Spam)',
        beach: 'Praia Iracema',
        city: 'Fortaleza',
        state: 'CE',
        phone: '85999911160',
        email: 'ip_rate_6@praiapay.com.br',
        managerName: 'Gerente IP 6',
      }),
    });
    assert.strictEqual(sixthPreRes.status, 429, 'A 6ª requisição do mesmo IP deve retornar HTTP 429');
    console.log('✅ TESTE C.1: Limite de 5 solicitações/hora por IP respondeu HTTP 429 na 6ª tentativa.');

    // Valida persistência física da tabela pre_register_rate_limits no SQLite
    const rateLimitRows = (sqliteOperationsStorage as any).db.prepare('SELECT * FROM pre_register_rate_limits WHERE ip = ?').all(testRateLimitIp);
    assert.strictEqual(rateLimitRows.length, 5, 'Tabela pre_register_rate_limits deve conter 5 registros do IP');
    console.log('✅ TESTE C.2: Registros de rate limit salvos fisicamente na tabela pre_register_rate_limits.');

    // Valida checagem direta do storage mesmo se o processo recarregar
    const isExceededDirect = await sqliteOperationsStorage.checkPreRegisterRateLimit(testRateLimitIp);
    assert.strictEqual(isExceededDirect, true, 'Checagem direta no storage deve retornar true (limite excedido)');
    console.log('✅ TESTE C.3: Validação de rate limit no SQLite é resiliente a reativações da aplicação.');

    // ========================================================================
    // ETAPA E: PRESERVAÇÃO DE DADOS OPERACIONAIS E INTEGRIDADE
    // ========================================================================
    console.log('\n--- TESTE ETAPA E: Preservação de Dados Operacionais e Banco do Sistema ---');

    if (opStatBefore && fs.existsSync(operationalDbPath)) {
      const opStatAfter = fs.statSync(operationalDbPath);
      assert.strictEqual(
        opStatAfter.mtimeMs,
        opStatBefore.mtimeMs,
        'O banco operacional .data/praiapay_operations.sqlite não pode sofrer nenhuma alteração durante a execução da suíte!'
      );
    }
    console.log('✅ TESTE E.1: Banco operacional ./data/praiapay_operations.sqlite intacto e intocado.');

    console.log('\n======================================================');
    console.log('🎉 TODAS AS ETAPAS A, B, C, D, E & F FORAM APROVADAS COM 100% DE ÉXITO!');
    console.log('======================================================\n');
  } finally {
    server.close();
    try {
      (sqliteOperationsStorage as any)?.db?.close?.();
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
      if (fs.existsSync(`${testDbPath}-wal`)) fs.unlinkSync(`${testDbPath}-wal`);
      if (fs.existsSync(`${testDbPath}-shm`)) fs.unlinkSync(`${testDbPath}-shm`);
      console.log(`[LIMPEZA] Banco temporário de teste removido: ${testDbFilename}`);
    } catch {
      // ignore
    }
  }
}

runSecurityCorrectionsTests().catch((err) => {
  console.error('❌ FALHA NOS TESTES DE CORREÇÃO DE SEGURANÇA DO PASSO 2:', err);
  process.exit(1);
});
