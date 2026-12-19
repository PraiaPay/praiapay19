/**
 * PRAIAPAY — Testes de Persistência e Segurança dos Segredos de Sessão e QR Code
 *
 * Valida (em bancos temporários isolados, sem alterar produção ou .data/):
 * 1. Ausência de segredos hardcoded no código-fonte e no frontend.
 * 2. Inicialização em produção (NODE_ENV=production) falha com erro fatal quando
 *    BACKEND_SESSION_SECRET ou QR_TOKEN_SECRET estão ausentes, curtas (< 32 chars)
 *    ou contêm placeholders/baixa entropia — e sem fallback de QR para BACKEND_SESSION_SECRET.
 * 3. Inicialização com segredos fortes e persistentes configurados externamente funciona
 *    sem vazar segredos em logs ou respostas HTTP.
 * 4. Reinicialização preserva validade de sessões (operador, admin, comanda),
 *    tokens de verificação e QR Codes existentes.
 * 5. Consistência entre múltiplas instâncias com os mesmos segredos e rejeição
 *    por instância com segredos divergentes.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { isolatedTestDb } from './helpers/isolatedTestDb.js';

function runSubprocess(
  command: string,
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs = 15000
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (v !== undefined) cleanEnv[k] = v;
    }

    const child = spawn(command, args, {
      cwd: process.cwd(),
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Timeout ao executar ${command} ${args.join(' ')}`));
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function runTests() {
  if (process.env.PRAIAPAY_SECRETS_WORKER === '1') {
    const { SqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
    const { sessionService } = await import('../src/server/sessionService.js');
    const { qrCodeSecurityService } = await import('../src/server/qrCodeSecurityService.js');
    const { serverVerificationService } = await import('../src/server/serverVerificationService.js');

    const storage = new SqliteOperationsStorage(process.env.TEST_SHARED_DB_PATH!);
    const app = express();
    app.use(express.json());

    app.post('/issue', async (req, res) => {
      const { kioskId } = req.body;
      const ctx = await storage.getQrValidationContext({ kioskId, umbrellaNumber: 1 });
      if (!ctx || !ctx.umbrellaId) return res.status(404).json({ ok: false });
      const qrToken = qrCodeSecurityService.signUmbrellaToken({
        kioskId,
        umbrellaId: ctx.umbrellaId,
        umbrellaNumber: 1,
        qrVersion: ctx.qrVersion,
      });
      const operatorToken = sessionService.createOperatorToken({
        kioskId,
        operatorId: 'op_test_1',
        role: 'proprietario',
      });
      const adminToken = sessionService.createAdminToken({
        adminId: 'adm_test_1',
        email: 'admin@praiapay.test',
        name: 'Admin Teste',
        role: 'superadmin',
        tokenVersion: 1,
      });
      const comandaToken = sessionService.createComandaToken({
        kioskId,
        umbrellaNumber: 1,
        phoneHash: 'hash_cliente_teste_1234',
      });
      const verifToken = serverVerificationService.generateServerToken(
        'cliente',
        '1',
        'phone',
        'hash_cliente_teste_1234',
        '(21) 9****-1234',
        Date.now()
      );
      res.json({ qrToken, operatorToken, adminToken, comandaToken, verifToken });
    });

    app.post('/verify', async (req, res) => {
      const { qrToken, operatorToken, adminToken, comandaToken, verifToken } = req.body;
      const qrResult = await qrCodeSecurityService.validateQrToken(qrToken, storage);
      const opResult = sessionService.verifyOperatorToken(operatorToken);
      const admResult = sessionService.verifyAdminToken(adminToken);
      const cmdResult = sessionService.verifyComandaToken(comandaToken);
      const verifResult = serverVerificationService.validateServerToken(verifToken, 'cliente', '1');
      res.json({
        qrValid: qrResult.valid,
        opValid: opResult.isValid,
        admValid: admResult.isValid,
        cmdValid: cmdResult.isValid,
        verifValid: verifResult.isValid,
      });
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const port = (server.address() as any).port;
        console.log('LISTENING:' + port);
        resolve();
      });
    });

    await new Promise<void>((resolve) => {
      process.once('SIGTERM', async () => {
        server.closeAllConnections?.();
        server.close();
        await storage.close();
        resolve();
        process.exit(0);
      });
    });
    return;
  }

  console.log('\n========================================================================');
  console.log('🔐 TESTE — PERSISTÊNCIA E SEGURANÇA DE BACKEND_SESSION_SECRET E QR_TOKEN_SECRET');
  console.log('========================================================================\n');

  const strongSessionSecretA = `sess_${crypto.randomBytes(32).toString('hex')}`;
  const strongQrSecretA = `qr_${crypto.randomBytes(32).toString('hex')}`;
  const strongSessionSecretB = `sess_other_${crypto.randomBytes(32).toString('hex')}`;
  const strongQrSecretB = `qr_other_${crypto.randomBytes(32).toString('hex')}`;

  // 1. Auditoria estática: zero segredos fixos no backend e zero vazamento no frontend
  console.log('1. Verificando ausência de segredos hardcoded e de referências no frontend...');
  const sessionSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/server/sessionService.ts'),
    'utf-8'
  );
  const qrSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/server/qrCodeSecurityService.ts'),
    'utf-8'
  );
  assert.equal(
    /praiapay_session_dev_master_secret|safe_fallback|default_secret/i.test(sessionSrc),
    false,
    'sessionService.ts não pode conter segredo literal fixo de fallback'
  );
  assert.equal(
    /sharedSessionSecret|process\.env\.BACKEND_SESSION_SECRET/.test(qrSrc),
    false,
    'qrCodeSecurityService.ts não pode usar BACKEND_SESSION_SECRET como fallback de QR_TOKEN_SECRET'
  );

  // Varredura em src/ fora de src/server/ garantindo que o frontend não referencia os segredos
  const clientFilesToCheck: string[] = [];
  const walkClientSrc = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'server' || entry.name === 'node_modules') continue;
        walkClientSrc(fullPath);
      } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
        clientFilesToCheck.push(fullPath);
      }
    }
  };
  walkClientSrc(path.resolve(process.cwd(), 'src'));
  for (const file of clientFilesToCheck) {
    const content = fs.readFileSync(file, 'utf-8');
    assert.equal(
      /BACKEND_SESSION_SECRET|QR_TOKEN_SECRET/.test(content),
      false,
      `Frontend (${path.relative(process.cwd(), file)}) não pode referenciar segredos do backend`
    );
  }

  // 2. Validação fail-closed em NODE_ENV=production no startup real do server.ts
  console.log('2. Testando bloqueio fail-closed no startup do servidor em produção...');
  const baseProdEnv: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    NODE_ENV: 'production',
    PORT: '0',
    FORCE_STORAGE_ADAPTER: 'postgres',
  };

  // 2a. Sem ambos os segredos
  const resMissingBoth = await runSubprocess('npx', ['tsx', 'server.ts'], baseProdEnv);
  assert.notEqual(resMissingBoth.code, 0, 'Produção deve abortar sem os dois segredos');
  assert.ok(resMissingBoth.stderr.includes('FATAL_SECURITY_ERROR'));
  assert.ok(resMissingBoth.stderr.includes('BACKEND_SESSION_SECRET'));
  assert.ok(resMissingBoth.stderr.includes('QR_TOKEN_SECRET'));

  // 2b. Apenas BACKEND_SESSION_SECRET presente (QR_TOKEN_SECRET ausente) -> deve falhar
  const resMissingQr = await runSubprocess('npx', ['tsx', 'server.ts'], {
    ...baseProdEnv,
    BACKEND_SESSION_SECRET: strongSessionSecretA,
  });
  assert.notEqual(resMissingQr.code, 0, 'Produção deve abortar quando QR_TOKEN_SECRET está ausente');
  assert.ok(resMissingQr.stderr.includes('FATAL_SECURITY_ERROR'));
  assert.ok(resMissingQr.stderr.includes('QR_TOKEN_SECRET'));
  assert.equal(
    resMissingQr.stderr.includes(strongSessionSecretA) ||
      resMissingQr.stdout.includes(strongSessionSecretA),
    false,
    'Logs de erro jamais podem imprimir BACKEND_SESSION_SECRET'
  );

  // 2c. Apenas QR_TOKEN_SECRET presente (BACKEND_SESSION_SECRET ausente) -> deve falhar
  const resMissingSession = await runSubprocess('npx', ['tsx', 'server.ts'], {
    ...baseProdEnv,
    QR_TOKEN_SECRET: strongQrSecretA,
  });
  assert.notEqual(
    resMissingSession.code,
    0,
    'Produção deve abortar quando BACKEND_SESSION_SECRET está ausente'
  );
  assert.ok(resMissingSession.stderr.includes('FATAL_SECURITY_ERROR'));
  assert.ok(resMissingSession.stderr.includes('BACKEND_SESSION_SECRET'));
  assert.equal(
    resMissingSession.stderr.includes(strongQrSecretA) ||
      resMissingSession.stdout.includes(strongQrSecretA),
    false,
    'Logs de erro jamais podem imprimir QR_TOKEN_SECRET'
  );

  // 2d. Segredo placeholder / curto / baixa entropia -> deve falhar sem imprimir o valor
  const shortSecret = 'curto_demais_123';
  const placeholderSecret = 'coloque-uma-chave-criptografica-com-no-minimo-32-caracteres';
  const lowEntropySecret = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  for (const [label, badSession, badQr] of [
    ['curto', shortSecret, strongQrSecretA],
    ['placeholder', placeholderSecret, strongQrSecretA],
    ['baixa entropia', strongSessionSecretA, lowEntropySecret],
    ['prefixo MY_', 'MY_BACKEND_SESSION_SECRET_32_CHARACTERS_PLUS', strongQrSecretA],
  ] as const) {
    const resBad = await runSubprocess('npx', ['tsx', 'server.ts'], {
      ...baseProdEnv,
      BACKEND_SESSION_SECRET: badSession,
      QR_TOKEN_SECRET: badQr,
    });
    assert.notEqual(resBad.code, 0, `Produção deve rejeitar segredo inválido (${label})`);
    assert.ok(
      resBad.stderr.includes('FATAL_SECURITY_ERROR'),
      `Esperava FATAL_SECURITY_ERROR para caso "${label}"`
    );
    assert.equal(
      resBad.stderr.includes(badSession) || resBad.stderr.includes(badQr),
      false,
      `Erro de validação (${label}) não pode expor o valor do segredo nos logs`
    );
  }

  // 3. Validação nos serviços individuais em produção
  console.log('3. Testando bloqueio nos serviços SessionService, QrCodeSecurityService e ServerVerificationService...');
  const { SessionService } = await import('../src/server/sessionService.js');
  const { QrCodeSecurityService } = await import('../src/server/qrCodeSecurityService.js');
  const { ServerVerificationService } = await import('../src/server/serverVerificationService.js');
  const { MemoryVerificationStorage } = await import('../src/server/storage/MemoryVerificationStorage.js');

  const prevNodeEnv = process.env.NODE_ENV;
  const prevSessEnv = process.env.BACKEND_SESSION_SECRET;
  const prevQrEnv = process.env.QR_TOKEN_SECRET;
  try {
    process.env.NODE_ENV = 'production';
    process.env.BACKEND_SESSION_SECRET = strongSessionSecretA;
    delete process.env.QR_TOKEN_SECRET;

    assert.throws(
      () => new QrCodeSecurityService(),
      /FATAL_SECURITY_ERROR/,
      'QrCodeSecurityService não pode usar BACKEND_SESSION_SECRET em produção quando QR_TOKEN_SECRET está ausente'
    );

    delete process.env.BACKEND_SESSION_SECRET;
    process.env.QR_TOKEN_SECRET = strongQrSecretA;

    assert.throws(
      () => new SessionService(),
      /FATAL_SECURITY_ERROR/,
      'SessionService deve falhar em produção sem BACKEND_SESSION_SECRET'
    );
    assert.throws(
      () => new ServerVerificationService(new MemoryVerificationStorage()),
      /FATAL_SECURITY_ERROR/,
      'ServerVerificationService deve falhar em produção sem BACKEND_SESSION_SECRET'
    );

    // Com ambos configurados em produção: instancia sem erro
    process.env.BACKEND_SESSION_SECRET = strongSessionSecretA;
    process.env.QR_TOKEN_SECRET = strongQrSecretA;
    const prodSessionSvc = new SessionService();
    const prodQrSvc = new QrCodeSecurityService();
    const prodVerifSvc = new ServerVerificationService(new MemoryVerificationStorage());
    assert.ok(prodSessionSvc);
    assert.ok(prodQrSvc);
    assert.ok(prodVerifSvc);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevSessEnv === undefined) delete process.env.BACKEND_SESSION_SECRET;
    else process.env.BACKEND_SESSION_SECRET = prevSessEnv;
    if (prevQrEnv === undefined) delete process.env.QR_TOKEN_SECRET;
    else process.env.QR_TOKEN_SECRET = prevQrEnv;
  }

  // 4. Inicialização com segredos configurados, reinicialização e consistência multi-instância
  console.log('4. Testando persistência após reinicialização e consistência entre múltiplas instâncias...');
  const { SqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');

  const sharedDbPath = isolatedTestDb.createTempDbPath('secrets_restart_multi.sqlite');
  const setupStorage = new SqliteOperationsStorage(sharedDbPath);
  const kioskId = 'kiosk-secrets-persist-1';
  await setupStorage.createKiosk({
    id: kioskId,
    code: 'KSEC01',
    name: 'Quiosque Segredos Persistentes',
    beach: 'Ipanema',
    city: 'Rio de Janeiro',
    state: 'RJ',
    phone: '(21) 99888-7766',
    email: 'segredos@praiapay.test',
    region: 'Sudeste',
    totalUmbrellas: 2,
    occupiedUmbrellas: 0,
    activeOrdersCount: 0,
    avgWaitMinutes: 10,
    monthlyRevenue: 0,
    monthlyGrowthPercent: 0,
    targetGrowthPercent: 10,
    monetizationModel: 'percentage',
    fixedMonthlyFee: 0,
    commissionPercentage: 2,
    managerName: 'Gestor Teste',
    managerPin: '1234',
    rating: 5,
    menu: [],
    umbrellas: [1, 2].map((n) => ({
      umbrellaNumber: n,
      qrCodeHash: `QR-${kioskId}-${n}`,
      status: 'Livre',
      customerName: '',
      customerPhone: '',
      securityCode: '',
      locationEnabled: false,
      coordinates: '',
      peopleCount: 1,
      limitMode: 'per_person',
      spendingLimit: 0,
      checkInTime: '',
    })),
    createdAt: Date.now(),
    status: 'ativo',
    attendants: [],
    orders: [],
  });
  await setupStorage.close();

  // Helper de instância isolada em processo filho
  const startWorker = async (envOverrides: Record<string, string>) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'tests/secrets_persistence_security.test.ts'],
      {
        cwd: process.cwd(),
        env: {
          PATH: process.env.PATH || '',
          NODE_ENV: 'test',
          PRAIAPAY_TEST_MODE: 'true',
          PRAIAPAY_SECRETS_WORKER: '1',
          FORCE_STORAGE_ADAPTER: 'sqlite',
          OPERATIONS_DB_PATH: sharedDbPath,
          VERIFICATION_DB_PATH: isolatedTestDb.verificationDbPath,
          ALLOW_NEW_SQLITE_DB: 'true',
          TEST_SHARED_DB_PATH: sharedDbPath,
          ...envOverrides,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    let logs = '';
    const port = await new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Worker não iniciou a tempo. Logs: ${logs}`));
      }, 15000);

      child.stdout.on('data', (chunk) => {
        const txt = chunk.toString();
        logs += txt;
        const m = logs.match(/LISTENING:(\d+)/);
        if (m) {
          clearTimeout(timeout);
          resolve(Number(m[1]));
        }
      });
      child.stderr.on('data', (chunk) => {
        logs += chunk.toString();
      });
      child.on('exit', (code) => {
        if (code !== null && !logs.includes('LISTENING:')) {
          clearTimeout(timeout);
          reject(new Error(`Worker encerrou prematuramente (${code}): ${logs}`));
        }
      });
    });

    return {
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      getLogs: () => logs,
      stop: async () => {
        await new Promise<void>((resolve) => {
          const forceKill = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 3000);
          child.once('close', () => {
            clearTimeout(forceKill);
            resolve();
          });
          child.kill('SIGTERM');
        });
      },
    };
  };

  // Instância 1 emite tokens e QR Code
  const inst1 = await startWorker({
    BACKEND_SESSION_SECRET: strongSessionSecretA,
    QR_TOKEN_SECRET: strongQrSecretA,
  });

  const issueRes = await fetch(`${inst1.baseUrl}/issue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kioskId }),
  });
  assert.equal(issueRes.status, 200);
  const issued = (await issueRes.json()) as any;
  const serializedIssued = JSON.stringify(issued);
  assert.equal(
    serializedIssued.includes(strongSessionSecretA) || serializedIssued.includes(strongQrSecretA),
    false,
    'Resposta HTTP nunca pode conter os segredos do servidor'
  );
  assert.equal(
    inst1.getLogs().includes(strongSessionSecretA) || inst1.getLogs().includes(strongQrSecretA),
    false,
    'Logs do processo nunca podem imprimir os segredos do servidor'
  );

  // Reinicialização: encerra Instância 1 e sobe Instância 2 com os mesmos segredos
  await inst1.stop();

  const inst2 = await startWorker({
    BACKEND_SESSION_SECRET: strongSessionSecretA,
    QR_TOKEN_SECRET: strongQrSecretA,
  });

  // Instância B simultânea (multi-instância) com os mesmos segredos
  const instB = await startWorker({
    BACKEND_SESSION_SECRET: strongSessionSecretA,
    QR_TOKEN_SECRET: strongQrSecretA,
  });

  // Instância C simultânea com segredos diferentes (deve rejeitar tudo)
  const instC = await startWorker({
    BACKEND_SESSION_SECRET: strongSessionSecretB,
    QR_TOKEN_SECRET: strongQrSecretB,
  });

  try {
    // Após reinício (Instância 2): todos os tokens e QR Codes permanecem válidos
    const verifyRestartRes = await fetch(`${inst2.baseUrl}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(issued),
    });
    const verifyRestart = (await verifyRestartRes.json()) as any;
    assert.deepEqual(verifyRestart, {
      qrValid: true,
      opValid: true,
      admValid: true,
      cmdValid: true,
      verifValid: true,
    });

    // Multi-instância (Instância B): valida tokens/QR emitidos por outra instância com os mesmos segredos
    const verifyMultiRes = await fetch(`${instB.baseUrl}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(issued),
    });
    const verifyMulti = (await verifyMultiRes.json()) as any;
    assert.deepEqual(verifyMulti, {
      qrValid: true,
      opValid: true,
      admValid: true,
      cmdValid: true,
      verifValid: true,
    });

    // Cruzamento reverso: Instância B emite -> Instância 2 valida
    const issueBRes = await fetch(`${instB.baseUrl}/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kioskId }),
    });
    const issuedB = await issueBRes.json();
    const verifyCrossRes = await fetch(`${inst2.baseUrl}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(issuedB),
    });
    const verifyCross = (await verifyCrossRes.json()) as any;
    assert.deepEqual(verifyCross, {
      qrValid: true,
      opValid: true,
      admValid: true,
      cmdValid: true,
      verifValid: true,
    });

    // Instância C com segredos divergentes rejeita 100% dos tokens e QR Codes
    const verifyMismatchRes = await fetch(`${instC.baseUrl}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(issued),
    });
    const verifyMismatch = (await verifyMismatchRes.json()) as any;
    assert.deepEqual(verifyMismatch, {
      qrValid: false,
      opValid: false,
      admValid: false,
      cmdValid: false,
      verifValid: false,
    });

    // Valida também no router HTTP completo POST /api/qr/validate com QR_TOKEN_SECRET configurado
    process.env.QR_TOKEN_SECRET = strongQrSecretA;
    process.env.BACKEND_SESSION_SECRET = strongSessionSecretA;
    const opsApp = express();
    opsApp.use(express.json());
    opsApp.use('/api', operationsRouter);
    // Usa o mesmo kiosk criado em sqliteOperationsStorage? Vamos criar uma instância rápida para conferir HTTP 200
    await sqliteOperationsStorage.createKiosk({
      id: 'kiosk-http-check',
      code: 'KHTTP1',
      name: 'Quiosque HTTP',
      beach: 'Leblon',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-0000',
      email: 'http@praiapay.test',
      region: 'Sudeste',
      totalUmbrellas: 1,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 10,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      managerName: 'Gestor',
      managerPin: '1234',
      rating: 5,
      menu: [],
      umbrellas: [
        {
          umbrellaNumber: 1,
          qrCodeHash: 'QR-HTTP-1',
          status: 'Livre',
          customerName: '',
          customerPhone: '',
          securityCode: '',
          locationEnabled: false,
          coordinates: '',
          peopleCount: 1,
          limitMode: 'per_person',
          spendingLimit: 0,
          checkInTime: '',
        },
      ],
      createdAt: Date.now(),
      status: 'ativo',
      attendants: [],
      orders: [],
    });
    const httpCtx = await sqliteOperationsStorage.getQrValidationContext({
      kioskId: 'kiosk-http-check',
      umbrellaNumber: 1,
    });
    const { qrCodeSecurityService } = await import('../src/server/qrCodeSecurityService.js');
    const httpQrToken = qrCodeSecurityService.signUmbrellaToken({
      kioskId: 'kiosk-http-check',
      umbrellaId: httpCtx!.umbrellaId!,
      umbrellaNumber: 1,
      qrVersion: httpCtx!.qrVersion,
    });

    const httpSrv = http.createServer(opsApp);
    await new Promise<void>((resolve) => httpSrv.listen(0, '127.0.0.1', () => resolve()));
    const httpPort = (httpSrv.address() as any).port;
    try {
      const qrValidateRes = await fetch(`http://127.0.0.1:${httpPort}/api/qr/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: httpQrToken }),
      });
      assert.equal(qrValidateRes.status, 200);
      const qrValidateJson = (await qrValidateRes.json()) as any;
      assert.equal(qrValidateJson.valid, true);
      assert.equal(qrValidateJson.kiosk.id, 'kiosk-http-check');
    } finally {
      httpSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => httpSrv.close(() => resolve()));
    }
  } finally {
    await Promise.all([inst2.stop(), instB.stop(), instC.stop()]);
    await sqliteOperationsStorage.close();
    isolatedTestDb.cleanup();
  }

  console.log('\n✅ Todos os testes de persistência e segurança de segredos passaram com sucesso!\n');
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes de segredos:', err);
  process.exit(1);
});
