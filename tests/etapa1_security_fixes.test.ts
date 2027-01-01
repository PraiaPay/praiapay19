import './helpers/isolatedTestDb.js';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

/**
 * PRAIAPAY — SUÍTE DE VALIDAÇÃO DA ETAPA 1 (CORREÇÃO DAS 5 FALHAS CRÍTICAS)
 * Executa exclusivamente contra um banco SQLite temporário e isolado, preservando intacto o banco oficial.
 */
async function runEtapa1SecurityTests() {
  console.log('=== INICIANDO TESTES: PRAIAPAY ETAPA 1 — CORREÇÕES DE SEGURANÇA ===\n');

  const officialDbPath = path.resolve('./.data/praiapay_operations.sqlite');
  const officialStatBefore = fs.existsSync(officialDbPath) ? fs.statSync(officialDbPath) : null;

  const tempDbPath = path.resolve(
    './.data',
    `test_etapa1_security_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`
  );
  process.env.OPERATIONS_DB_PATH = tempDbPath;

  const express = (await import('express')).default;
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');

  await sqliteOperationsStorage.assertSchemaReady();

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as any).port;
  const opBaseUrl = `http://127.0.0.1:${port}/api`;
  const adminBaseUrl = `http://127.0.0.1:${port}/api/admin`;

  try {
    // ------------------------------------------------------------------------
    // PREPARAÇÃO DE AMBIENTE ISOLADO: ADMINS, QUIOSQUES A e B, OPERADORES
    // ------------------------------------------------------------------------
    const superAdmin = await sqliteOperationsStorage.createAdminUser({
      email: `super_etapa1_${Date.now()}@praiapay.com.br`,
      name: 'Superadmin Etapa 1',
      password: 'StrongPassword!2026',
      role: 'superadmin',
    });
    const supportAdmin = await sqliteOperationsStorage.createAdminUser({
      email: `auditor_etapa1_${Date.now()}@praiapay.com.br`,
      name: 'Auditor Etapa 1',
      password: 'StrongPassword!2026',
      role: 'auditor_financeiro',
    });

    const superAdminToken = sessionService.createAdminToken({
      adminId: superAdmin.id,
      email: superAdmin.email,
      name: superAdmin.name,
      role: 'superadmin',
      tokenVersion: superAdmin.tokenVersion,
    });
    const supportAdminToken = sessionService.createAdminToken({
      adminId: supportAdmin.id,
      email: supportAdmin.email,
      name: supportAdmin.name,
      role: 'auditor_financeiro',
      tokenVersion: supportAdmin.tokenVersion,
    });

    const kioskAId = `kiosk_etapa1_a_${Date.now()}`;
    const kioskBId = `kiosk_etapa1_b_${Date.now()}`;
    const pinManagerA = '7412';
    const pinManagerB = '8523';

    await sqliteOperationsStorage.createKiosk({
      id: kioskAId,
      code: 'ETAPA1-A',
      name: 'Quiosque Alfa Teste',
      legalName: 'Alfa Teste Ltda',
      documentNumber: '11.222.333/0001-81',
      beach: 'Ipanema',
      address: 'Posto 9',
      city: 'Rio de Janeiro',
      state: 'RJ',
      region: 'Sudeste',
      phone: '21999990001',
      email: 'alfa@praiapay.com.br',
      managerName: 'Gestor Alfa',
      managerPin: pinManagerA,
      totalUmbrellas: 10,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 20,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      rating: 5,
      attendants: [],
      menu: [],
      umbrellas: [],
      orders: [],
    });

    await sqliteOperationsStorage.createKiosk({
      id: kioskBId,
      code: 'ETAPA1-B',
      name: 'Quiosque Beta Teste',
      legalName: 'Beta Teste Ltda',
      documentNumber: '22.333.444/0001-55',
      beach: 'Leblon',
      address: 'Posto 11',
      city: 'Rio de Janeiro',
      state: 'RJ',
      region: 'Sudeste',
      phone: '21999990002',
      email: 'beta@praiapay.com.br',
      managerName: 'Gestor Beta',
      managerPin: pinManagerB,
      totalUmbrellas: 10,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 20,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      rating: 5,
      attendants: [],
      menu: [],
      umbrellas: [],
      orders: [],
    });

    const ownerA = await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskAId,
      username: `owner_a_${Date.now()}`,
      password: 'OwnerPass!2026',
      role: 'proprietario',
      name: 'Proprietário A',
    });
    const ownerB = await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskBId,
      username: `owner_b_${Date.now()}`,
      password: 'OwnerPass!2026',
      role: 'proprietario',
      name: 'Proprietário B',
    });
    const attARecord = await sqliteOperationsStorage.createAttendant(kioskAId, {
      name: 'Garçom Areia A',
      role: 'atendente',
      pin: '1357',
      performedByOperatorId: ownerA.id,
    });
    const deviceA = 'dev_etapa1_a';
    await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
      kioskId: kioskAId,
      deviceId: deviceA,
      deviceLabel: 'Celular Areia A',
      attendantId: attARecord.id,
      attendantName: attARecord.name,
      createdByOperatorId: ownerA.id,
    });

    const tokenOwnerA = sessionService.createOperatorToken({
      operatorId: ownerA.id,
      kioskId: kioskAId,
      role: 'proprietario',
      name: ownerA.name,
      tokenVersion: 1,
    });
    const tokenOwnerB = sessionService.createOperatorToken({
      operatorId: ownerB.id,
      kioskId: kioskBId,
      role: 'proprietario',
      name: ownerB.name,
      tokenVersion: 1,
    });

    // Atendente autenticado no Quiosque A via PIN
    const pinLoginAttRes = await fetch(`${opBaseUrl}/kiosks/${kioskAId}/attendants/pin-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attendantId: attARecord.id,
        pin: '1357',
        deviceId: deviceA,
      }),
    });
    assert.strictEqual(pinLoginAttRes.status, 200);
    const tokenAttendantA = (await pinLoginAttRes.json()).operatorToken;

    const clientToken = sessionService.createComandaToken({
      kioskId: kioskAId,
      umbrellaNumber: 1,
      phoneHash: crypto.createHash('sha256').update('21988881111').digest('hex'),
    });

    const menuItem = await sqliteOperationsStorage.addMenuItem(kioskAId, {
      name: 'Água de Coco',
      category: 'Bebidas',
      price: 12.0,
      inStock: true,
    });
    const targetAttendant = await sqliteOperationsStorage.createAttendant(kioskAId, {
      name: 'Atendente Alvo Edição',
      role: 'atendente',
      pin: '2468',
      performedByOperatorId: ownerA.id,
    });

    // ========================================================================
    // 1. CADASTRO PÚBLICO DE QUIOSQUES (POST /api/kiosks) & ONBOARDING
    // ========================================================================
    console.log('--- 1. Validando POST /api/kiosks e fluxo oficial de onboarding ---');

    const baseKioskPayload = {
      id: `kiosk_blocked_${Date.now()}`,
      name: 'Quiosque Bypass Teste',
      legalName: 'Bypass Ltda',
      documentNumber: '11.222.333/0001-81',
      beach: 'Copacabana',
      address: 'Posto 4',
      city: 'Rio de Janeiro',
      state: 'RJ',
      managerName: 'Fulano Bypass',
      phone: '(21) 99999-1234',
      whatsapp: '(21) 99999-1234',
      email: 'bypass@praiapay.com.br',
      managerPin: '9876',
      totalUmbrellas: 20,
      phoneVerificationStatus: 'verificado',
    };

    const postKioskNoToken = await fetch(`${opBaseUrl}/kiosks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(baseKioskPayload),
    });
    assert.strictEqual(postKioskNoToken.status, 401, 'POST /api/kiosks sem token deve retornar HTTP 401');

    const postKioskOpToken = await fetch(`${opBaseUrl}/kiosks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenOwnerA}`,
      },
      body: JSON.stringify(baseKioskPayload),
    });
    assert.strictEqual(postKioskOpToken.status, 401, 'POST /api/kiosks com token de operador deve retornar HTTP 401');

    const postKioskClientToken = await fetch(`${opBaseUrl}/kiosks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken}`,
      },
      body: JSON.stringify(baseKioskPayload),
    });
    assert.strictEqual(postKioskClientToken.status, 401, 'POST /api/kiosks com token de cliente deve retornar HTTP 401');

    const postKioskSupportAdmin = await fetch(`${opBaseUrl}/kiosks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${supportAdminToken}`,
      },
      body: JSON.stringify(baseKioskPayload),
    });
    assert.strictEqual(postKioskSupportAdmin.status, 403, 'POST /api/kiosks com admin suporte deve retornar HTTP 403');

    const postKioskBrowserFlag = await fetch(`${opBaseUrl}/kiosks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${superAdminToken}`,
      },
      body: JSON.stringify(baseKioskPayload),
    });
    assert.strictEqual(
      postKioskBrowserFlag.status,
      400,
      'POST /api/kiosks NÃO pode confiar em flag phoneVerificationStatus="verificado" enviada pelo navegador'
    );

    const legitPhoneDigits = '21999991234';
    const legitPhoneHash = crypto.createHash('sha256').update(legitPhoneDigits).digest('hex');
    const legitProof = serverVerificationService.generateServerToken(
      'quiosque_responsavel',
      baseKioskPayload.id,
      'phone',
      legitPhoneHash,
      '(21) 9****-1234',
      Date.now()
    );
    const tamperedProof = { ...legitProof, contactHash: crypto.createHash('sha256').update('21900000000').digest('hex') };

    const postKioskTamperedProof = await fetch(`${opBaseUrl}/kiosks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${superAdminToken}`,
      },
      body: JSON.stringify({ ...baseKioskPayload, phoneVerificationProof: tamperedProof }),
    });
    assert.strictEqual(postKioskTamperedProof.status, 400, 'Prova criptográfica adulterada deve ser rejeitada');

    const postKioskAdminValid = await fetch(`${opBaseUrl}/kiosks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${superAdminToken}`,
      },
      body: JSON.stringify({ ...baseKioskPayload, phoneVerificationProof: legitProof }),
    });
    assert.strictEqual(postKioskAdminValid.status, 201, 'Admin autenticado + prova válida cria quiosque');
    console.log('✅ Teste 1 passou: POST /api/kiosks protegido e flags de navegador rejeitadas.\n');

    // ========================================================================
    // 2. AUTENTICAÇÃO DE ALTERAÇÕES DO CARDÁPIO (PUT / DELETE)
    // ========================================================================
    console.log('--- 2. Validando autenticação em PUT e DELETE /api/kiosks/:kioskId/menu/:itemId ---');

    for (const method of ['PUT', 'DELETE'] as const) {
      const noToken = await fetch(`${opBaseUrl}/kiosks/${kioskAId}/menu/${menuItem.id}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'x-manager-pin': pinManagerA },
        body: method === 'PUT' ? JSON.stringify({ name: 'Hacker', price: 1 }) : undefined,
      });
      assert.strictEqual(noToken.status, 401, `${method} cardápio sem token deve retornar HTTP 401`);

      const invalidToken = await fetch(`${opBaseUrl}/kiosks/${kioskAId}/menu/${menuItem.id}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer token_invalido.assinatura_falsa',
          'x-manager-pin': pinManagerA,
        },
        body: method === 'PUT' ? JSON.stringify({ name: 'Hacker', price: 1 }) : undefined,
      });
      assert.strictEqual(invalidToken.status, 401, `${method} cardápio com token inválido deve retornar HTTP 401`);

      const crossKiosk = await fetch(`${opBaseUrl}/kiosks/${kioskAId}/menu/${menuItem.id}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenOwnerB}`,
          'x-manager-pin': pinManagerA,
        },
        body: method === 'PUT' ? JSON.stringify({ name: 'Outro Quiosque', price: 1 }) : undefined,
      });
      assert.strictEqual(crossKiosk.status, 403, `${method} cardápio de outro quiosque deve retornar HTTP 403`);

      const attendantRole = await fetch(`${opBaseUrl}/kiosks/${kioskAId}/menu/${menuItem.id}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenAttendantA}`,
          'x-manager-pin': pinManagerA,
        },
        body: method === 'PUT' ? JSON.stringify({ name: 'Atendente', price: 1 }) : undefined,
      });
      assert.strictEqual(attendantRole.status, 403, `${method} cardápio por atendente deve retornar HTTP 403`);
    }

    const putMenuValid = await fetch(`${opBaseUrl}/kiosks/${kioskAId}/menu/${menuItem.id}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenOwnerA}`,
        'x-manager-pin': pinManagerA,
      },
      body: JSON.stringify({ name: 'Água de Coco Gelada', category: 'Bebidas', price: 14.0 }),
    });
    assert.strictEqual(putMenuValid.status, 200, 'Gestor autenticado do quiosque + PIN válido edita produto');

    const deleteMenuValid = await fetch(`${opBaseUrl}/kiosks/${kioskAId}/menu/${menuItem.id}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${tokenOwnerA}`,
        'x-manager-pin': pinManagerA,
      },
    });
    assert.strictEqual(deleteMenuValid.status, 200, 'Gestor autenticado do quiosque + PIN válido exclui produto');
    console.log('✅ Teste 2 passou: PUT e DELETE de cardápio exigem operador gestor do quiosque + PIN.\n');

    // ========================================================================
    // 3. AUTENTICAÇÃO DE ALTERAÇÕES DE FUNCIONÁRIOS (PUT / DELETE)
    // ========================================================================
    console.log('--- 3. Validando autenticação em PUT e DELETE /api/kiosks/:kioskId/attendants/:attendantId ---');

    for (const method of ['PUT', 'DELETE'] as const) {
      const noToken = await fetch(`${opBaseUrl}/kiosks/${kioskAId}/attendants/${targetAttendant.id}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'x-manager-pin': pinManagerA },
        body: method === 'PUT' ? JSON.stringify({ name: 'Hacker' }) : undefined,
      });
      assert.strictEqual(noToken.status, 401, `${method} funcionário sem token deve retornar HTTP 401`);

      const invalidToken = await fetch(`${opBaseUrl}/kiosks/${kioskAId}/attendants/${targetAttendant.id}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer falso.token',
          'x-manager-pin': pinManagerA,
        },
        body: method === 'PUT' ? JSON.stringify({ name: 'Hacker' }) : undefined,
      });
      assert.strictEqual(invalidToken.status, 401, `${method} funcionário com token inválido deve retornar HTTP 401`);

      const crossKiosk = await fetch(`${opBaseUrl}/kiosks/${kioskAId}/attendants/${targetAttendant.id}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenOwnerB}`,
          'x-manager-pin': pinManagerA,
        },
        body: method === 'PUT' ? JSON.stringify({ name: 'Invasor' }) : undefined,
      });
      assert.strictEqual(crossKiosk.status, 403, `${method} funcionário de outro quiosque deve retornar HTTP 403`);

      const attendantRole = await fetch(`${opBaseUrl}/kiosks/${kioskAId}/attendants/${targetAttendant.id}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenAttendantA}`,
          'x-manager-pin': pinManagerA,
        },
        body: method === 'PUT' ? JSON.stringify({ name: 'Atendente' }) : undefined,
      });
      assert.strictEqual(attendantRole.status, 403, `${method} funcionário por atendente deve retornar HTTP 403`);
    }

    const putStaffWrongPin = await fetch(`${opBaseUrl}/kiosks/${kioskAId}/attendants/${targetAttendant.id}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenOwnerA}`,
        'x-manager-pin': '0000',
      },
      body: JSON.stringify({ name: 'PIN Errado', role: 'supervisor' }),
    });
    assert.strictEqual(putStaffWrongPin.status, 401, 'Gestor autenticado com PIN incorreto deve ser bloqueado (HTTP 401)');

    const putStaffValid = await fetch(`${opBaseUrl}/kiosks/${kioskAId}/attendants/${targetAttendant.id}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenOwnerA}`,
        'x-manager-pin': pinManagerA,
      },
      body: JSON.stringify({ name: 'Atendente Editado Oficial', role: 'supervisor' }),
    });
    assert.strictEqual(putStaffValid.status, 200, 'Gestor autenticado do quiosque + PIN válido edita funcionário');

    const deleteStaffValid = await fetch(`${opBaseUrl}/kiosks/${kioskAId}/attendants/${targetAttendant.id}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${tokenOwnerA}`,
        'x-manager-pin': pinManagerA,
      },
    });
    assert.strictEqual(deleteStaffValid.status, 200, 'Gestor autenticado do quiosque + PIN válido exclui funcionário');
    console.log('✅ Teste 3 passou: PUT e DELETE de funcionários exigem operador gestor do quiosque + PIN.\n');

    // ========================================================================
    // 4. CONSULTA DE ENCERRAMENTOS SEM CONSUMO (GET /api/comandas/zero-consumption-closings)
    // ========================================================================
    console.log('--- 4. Validando autenticação em GET /api/comandas/zero-consumption-closings ---');

    const zcNoToken = await fetch(`${opBaseUrl}/comandas/zero-consumption-closings?kioskId=${kioskAId}`);
    assert.strictEqual(zcNoToken.status, 401, 'Consulta sem token deve retornar HTTP 401');

    const zcInvalidToken = await fetch(`${opBaseUrl}/comandas/zero-consumption-closings?kioskId=${kioskAId}`, {
      headers: { Authorization: 'Bearer token_invalido.xyz' },
    });
    assert.strictEqual(zcInvalidToken.status, 401, 'Consulta com token inválido deve retornar HTTP 401');

    const zcClientToken = await fetch(`${opBaseUrl}/comandas/zero-consumption-closings?kioskId=${kioskAId}`, {
      headers: { Authorization: `Bearer ${clientToken}` },
    });
    assert.strictEqual(zcClientToken.status, 401, 'Token de cliente NÃO deve acessar relatório operacional do quiosque');

    const zcCrossKiosk = await fetch(`${opBaseUrl}/comandas/zero-consumption-closings?kioskId=${kioskAId}`, {
      headers: { Authorization: `Bearer ${tokenOwnerB}` },
    });
    assert.strictEqual(zcCrossKiosk.status, 403, 'Operador de outro quiosque deve receber HTTP 403 via req.query.kioskId');

    const zcOwnKiosk = await fetch(`${opBaseUrl}/comandas/zero-consumption-closings?kioskId=${kioskAId}`, {
      headers: { Authorization: `Bearer ${tokenOwnerA}` },
    });
    assert.strictEqual(zcOwnKiosk.status, 200, 'Operador autorizado do mesmo quiosque consulta encerramentos com HTTP 200');
    console.log('✅ Teste 4 passou: GET /api/comandas/zero-consumption-closings protegido com isolamento de quiosque.\n');

    // ========================================================================
    // 5. ORIGEM direto_admin NO ONBOARDING (adminRoutes.ts)
    // ========================================================================
    console.log('--- 5. Validando proteção de origin="direto_admin" e fluxo público pre_cadastro ---');

    const onboardingBasePayload = {
      kioskName: 'Quiosque Sol Dourado',
      legalName: 'Sol Dourado Bar Ltda',
      documentType: 'CNPJ',
      documentNumber: '33.444.555/0001-66',
      beach: 'Barra da Tijuca',
      city: 'Rio de Janeiro',
      state: 'RJ',
      region: 'Sudeste',
      phone: '21988883333',
      email: 'contato@soldourado.com.br',
      managerName: 'Carla Dias',
      requestedUmbrellas: 20,
    };

    const publicDiretoAdmin = await fetch(`${adminBaseUrl}/onboarding/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...onboardingBasePayload, origin: 'direto_admin' }),
    });
    assert.strictEqual(
      publicDiretoAdmin.status,
      401,
      'Chamador público NÃO pode criar solicitação com origin="direto_admin"'
    );

    const opDiretoAdmin = await fetch(`${adminBaseUrl}/onboarding/pre-register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenOwnerA}`,
      },
      body: JSON.stringify({ ...onboardingBasePayload, origin: 'direto_admin' }),
    });
    assert.strictEqual(
      opDiretoAdmin.status,
      401,
      'Operador comum NÃO pode criar solicitação com origin="direto_admin"'
    );

    const supportDiretoAdmin = await fetch(`${adminBaseUrl}/onboarding/request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${supportAdminToken}`,
      },
      body: JSON.stringify({ ...onboardingBasePayload, origin: 'direto_admin' }),
    });
    assert.strictEqual(
      supportDiretoAdmin.status,
      403,
      'Admin sem permissão de cadastro (suporte) NÃO pode usar origin="direto_admin"'
    );

    // Pré-cadastro público legítimo enviando flag falsa phoneVerified: true -> backend ignora a flag falsa!
    const publicPreRes = await fetch(`${adminBaseUrl}/onboarding/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...onboardingBasePayload,
        origin: 'pre_cadastro',
        phoneVerified: true,
        emailVerified: true,
        phoneVerificationStatus: 'verificado',
        emailVerificationStatus: 'verificado',
      }),
    });
    assert.strictEqual(publicPreRes.status, 201, 'Pré-cadastro público legítimo deve retornar HTTP 201');
    const publicPreJson = await publicPreRes.json();
    assert.ok(publicPreJson.protocol.startsWith('PP-CAD-'));

    const allReqs = await sqliteOperationsStorage.getOnboardingRequests();
    const publicSaved = allReqs.find((r) => r.protocol === publicPreJson.protocol)!;
    assert.ok(publicSaved, 'Solicitação pública persistida na fila administrativa');
    assert.strictEqual(publicSaved.origin, 'pre_cadastro');
    assert.strictEqual(publicSaved.status, 'em_analise');
    assert.strictEqual(
      publicSaved.phoneVerified,
      false,
      'Backend NÃO pode marcar phoneVerified=true a partir de flag enviada pelo navegador'
    );
    assert.strictEqual(
      publicSaved.emailVerified,
      false,
      'Backend NÃO pode marcar emailVerified=true a partir de flag enviada pelo navegador'
    );

    // Admin autenticado com origin='direto_admin' deve funcionar
    const adminDiretoRes = await fetch(`${adminBaseUrl}/onboarding/request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${superAdminToken}`,
      },
      body: JSON.stringify({
        ...onboardingBasePayload,
        kioskName: 'Quiosque Interno Admin',
        origin: 'direto_admin',
      }),
    });
    assert.strictEqual(adminDiretoRes.status, 201, 'Administrador autenticado pode criar solicitação origin="direto_admin"');
    const adminDiretoJson = await adminDiretoRes.json();
    const allReqs2 = await sqliteOperationsStorage.getOnboardingRequests();
    const adminSaved = allReqs2.find((r) => r.protocol === adminDiretoJson.protocol)!;
    assert.strictEqual(adminSaved.origin, 'direto_admin');

    // Pré-cadastro com prova criptográfica real de servidor deve persistir phoneVerified=true
    const onboardingPhoneHash = crypto.createHash('sha256').update('21988883333').digest('hex');
    const onboardingPhoneProof = serverVerificationService.generateServerToken(
      'quiosque_responsavel',
      'novo_quiosque',
      'phone',
      onboardingPhoneHash,
      '(21) 9****-3333',
      Date.now()
    );
    const verifiedPreRes = await fetch(`${adminBaseUrl}/onboarding/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...onboardingBasePayload,
        kioskName: 'Quiosque Prova Criptográfica',
        origin: 'pre_cadastro',
        phoneVerificationProof: onboardingPhoneProof,
      }),
    });
    assert.strictEqual(verifiedPreRes.status, 201);
    const verifiedPreJson = await verifiedPreRes.json();
    const allReqs3 = await sqliteOperationsStorage.getOnboardingRequests();
    const verifiedSaved = allReqs3.find((r) => r.protocol === verifiedPreJson.protocol)!;
    assert.strictEqual(verifiedSaved.phoneVerified, true, 'Prova HMAC válida marca phoneVerified=true no servidor');

    // Token admin revogado (token_version divergente) com origin='direto_admin' deve ser rejeitado (HTTP 401)
    const revokedAdminToken = sessionService.createAdminToken({
      adminId: superAdmin.id,
      email: superAdmin.email,
      name: superAdmin.name,
      role: 'superadmin',
      tokenVersion: superAdmin.tokenVersion + 99,
    });
    const revokedDiretoRes = await fetch(`${adminBaseUrl}/onboarding/request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${revokedAdminToken}`,
      },
      body: JSON.stringify({ ...onboardingBasePayload, origin: 'direto_admin' }),
    });
    assert.strictEqual(revokedDiretoRes.status, 401, 'Admin com token revogado deve ser bloqueado com HTTP 401');

    // Aprovação administrativa do pré-cadastro público ativa o quiosque corretamente
    const approveRes = await fetch(`${adminBaseUrl}/onboarding/requests/${publicSaved.id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${superAdminToken}`,
      },
      body: JSON.stringify({ notes: 'Aprovado na validação Etapa 1' }),
    });
    assert.strictEqual(approveRes.status, 200, 'Aprovação administrativa deve ativar o quiosque solicitado');
    const approveJson = await approveRes.json();
    assert.ok(approveJson.kiosk?.id, 'Quiosque ativado retornado na aprovação');
    assert.ok(approveJson.operatorCredentials?.username, 'Credenciais geradas na aprovação');
    console.log('✅ Teste 5 passou: origin="direto_admin" restrito e fluxo de aprovação preservado.\n');

    // ========================================================================
    // 6. CONTRATO DE INTERFACE FRONTEND (SEM CRIAÇÃO DIRETA OU FLAGS FALSAS)
    // ========================================================================
    const regScreenSrc = fs.readFileSync(
      path.resolve('./src/components/KioskRegistrationScreen.tsx'),
      'utf-8'
    );
    const wizardSrc = fs.readFileSync(
      path.resolve('./src/components/kiosk/KioskNovoCadastroWizard.tsx'),
      'utf-8'
    );
    const appSrc = fs.readFileSync(path.resolve('./src/App.tsx'), 'utf-8');
    const srcRoot = path.resolve('./src');
    const collectSrcFiles = (dir: string): string[] => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...collectSrcFiles(fullPath));
        } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
          files.push(fullPath);
        }
      }
      return files;
    };
    const regScreenFile = path.resolve('./src/components/KioskRegistrationScreen.tsx');
    const srcImportsLegacyRegScreen = collectSrcFiles(srcRoot).some((filePath) => {
      if (path.resolve(filePath) === regScreenFile) return false;
      const content = fs.readFileSync(filePath, 'utf-8');
      return /KioskRegistrationScreen/.test(content);
    });
    assert.strictEqual(
      srcImportsLegacyRegScreen,
      false,
      'KioskRegistrationScreen legado não deve estar montado em src/'
    );
    assert.ok(!regScreenSrc.includes('onRegisterNewKiosk(newProfile)'), 'KioskRegistrationScreen não deve acionar criação direta');
    assert.ok(wizardSrc.includes('submitOnboardingRequest'), 'KioskNovoCadastroWizard deve usar submitOnboardingRequest');
    assert.ok(!wizardSrc.includes('Importar cardápio praiano'), 'Wizard mantém remoção legada');
    assert.ok(!appSrc.includes('operationsApiClient.createKiosk'), 'App.tsx não deve chamar createKiosk diretamente');
    console.log('✅ Teste 6 passou: Contratos dos fluxos de cadastro do frontend validados.\n');

    console.log('=== TODOS OS TESTES DA ETAPA 1 PASSARAM COM SUCESSO! ===');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sqliteOperationsStorage.close();
    for (const suffix of ['', '-wal', '-shm']) {
      const target = `${tempDbPath}${suffix}`;
      if (fs.existsSync(target)) {
        try {
          fs.unlinkSync(target);
        } catch {}
      }
    }

    if (officialStatBefore && fs.existsSync(officialDbPath)) {
      const officialStatAfter = fs.statSync(officialDbPath);
      assert.strictEqual(
        officialStatAfter.mtimeMs,
        officialStatBefore.mtimeMs,
        'O banco oficial /app/applet/.data/praiapay_operations.sqlite não pode ter sido modificado durante os testes!'
      );
    }
  }
}

runEtapa1SecurityTests().catch((err) => {
  console.error('❌ ERRO NA SUÍTE DE SEGURANÇA ETAPA 1:', err);
  process.exit(1);
});
