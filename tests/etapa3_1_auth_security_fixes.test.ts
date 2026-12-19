/**
 * PRAIAPAY — Suíte de Testes de Segurança (Etapa 3.1)
 *
 * Valida em ambiente isolado (SQLite temporário e PostgreSQL PGlite isolado)
 * as 5 correções críticas de autenticação e controle de abuso:
 * 1. GET /api/verification/status: não expõe serverSignature, tokens assinados ou provas OTP.
 * 2. POST /api/comandas/cancel-closing: rejeita deviceId isolado; exige comandaToken assinado ou sessão de operador.
 * 3. POST /api/kiosks/:kioskId/devices/redeem-pairing: ticketCode via crypto.randomBytes + rate limit + bloqueio de tentativas.
 * 4. POST /api/kiosks/:kioskId/attendants/pin-login sem attendantId: não bloqueia nem incrementa contador da equipe inteira.
 * 5. GET /api/kiosks/:kioskId/manager-auth/status: exige autenticação de operador e perfil gerencial do mesmo quiosque.
 */

import { isolatedTestDb } from './helpers/isolatedTestDb.js';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { strict as assert } from 'node:assert';
import http from 'node:http';
import express from 'express';
import { operationsRouter } from '../src/server/operationsRoutes.js';
import { verificationRouter } from '../src/server/verificationRoutes.js';
import { sqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { PostgresOperationsStorage } from '../src/server/storage/PostgresOperationsStorage.js';
import { runPendingMigrations } from '../src/db/migrator.js';
import { serverVerificationService } from '../src/server/serverVerificationService.js';
import { sessionService } from '../src/server/sessionService.js';
import { INITIAL_KIOSKS } from '../src/data/kiosksData.js';

async function runTests() {
  console.log('==================================================================');
  console.log('PRAIAPAY — TESTES DE CORREÇÃO CRÍTICA DE AUTENTICAÇÃO (ETAPA 3.1)');
  console.log('==================================================================\n');

  const app = express();
  app.use(express.json());
  app.use('/api/verification', verificationRouter);
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  let pgHandle: Awaited<ReturnType<typeof createIsolatedTempPostgresPool>> | null = null;
  let pgStorage: PostgresOperationsStorage | null = null;

  try {
    sqliteOperationsStorage.seedInitialKiosksIfEmpty(INITIAL_KIOSKS);
    const kioskA = INITIAL_KIOSKS[0].id;
    const kioskB = INITIAL_KIOSKS[1].id;

    // ------------------------------------------------------------------------
    // TESTE 1: GET /api/verification/status não expõe serverSignature/provas
    // ------------------------------------------------------------------------
    console.log('1. Testando GET /api/verification/status (sem vazamento de tokens/assinaturas)...');
    const sendOtpRes = await serverVerificationService.sendOtp({
      targetType: 'cliente',
      targetId: 'gs_sec_status_1',
      phoneNumber: '(21) 98888-7766',
      channel: 'whatsapp',
    });
    assert(sendOtpRes.success && sendOtpRes.devTestCode, 'OTP de teste gerado em ambiente não-produtivo');

    const verifyOtpRes = await serverVerificationService.verifyOtp({
      targetType: 'cliente',
      targetId: 'gs_sec_status_1',
      verificationId: sendOtpRes.verificationId,
      code: sendOtpRes.devTestCode!,
    });
    assert(verifyOtpRes.success && verifyOtpRes.serverToken?.serverSignature, 'OTP verificado gerou serverToken assinado');

    const statusRes = await fetch(
      `${baseUrl}/verification/status?targetType=cliente&targetId=gs_sec_status_1`
    );
    assert.equal(statusRes.status, 200, 'GET /verification/status responde 200');
    const statusJson = await statusRes.json();
    assert.equal(statusJson.phoneVerified, true, 'Retorna flag booleana phoneVerified');
    assert.equal(statusJson.emailVerified, false, 'Retorna flag booleana emailVerified');
    assert.equal(statusJson.phoneSession, undefined, 'NÃO expõe phoneSession');
    assert.equal(statusJson.emailSession, undefined, 'NÃO expõe emailSession');
    assert.equal(statusJson.serverSignature, undefined, 'NÃO expõe serverSignature');
    assert.equal(statusJson.serverToken, undefined, 'NÃO expõe serverToken');
    const rawStatusStr = JSON.stringify(statusJson);
    assert(
      !rawStatusStr.includes(verifyOtpRes.serverToken!.serverSignature),
      'Assinatura criptográfica real não aparece no JSON da resposta pública'
    );
    assert(
      !rawStatusStr.includes(verifyOtpRes.serverToken!.contactHash),
      'Hash de contato não aparece no JSON da resposta pública'
    );

    const invalidTargetRes = await fetch(
      `${baseUrl}/verification/status?targetType=invalido&targetId=abc`
    );
    assert.equal(invalidTargetRes.status, 400, 'targetType inválido rejeitado com HTTP 400');
    console.log('✅ SUCESSO: Teste 1 passou!\n');

    // Provisiona operadores, guarda-sol e equipe para os testes 2..5
    const opA = await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskA,
      username: `resp_sec_${Date.now()}`,
      password: 'Password123#2026',
      role: 'proprietario',
      name: 'Proprietário Sec A',
    });
    const opB = await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskB,
      username: `resp_sec_b_${Date.now()}`,
      password: 'Password123#2026',
      role: 'proprietario',
      name: 'Proprietário Sec B',
    });
    const tokenOpA = sessionService.createOperatorToken({
      kioskId: kioskA,
      operatorId: opA.id,
      name: 'Proprietário Sec A',
      role: 'proprietario',
    });
    const tokenOpB = sessionService.createOperatorToken({
      kioskId: kioskB,
      operatorId: opB.id,
      name: 'Proprietário Sec B',
      role: 'proprietario',
    });

    // ------------------------------------------------------------------------
    // TESTE 2: POST /api/comandas/cancel-closing rejeita deviceId sem token
    // ------------------------------------------------------------------------
    console.log('2. Testando POST /api/comandas/cancel-closing (exige token assinado)...');
    const umbNum = 12;
    const ownerDeviceId = `DEV_CLIENTE_SEC_${Date.now()}`;
    await sqliteOperationsStorage.openComandaAtomic({
      kioskId: kioskA,
      umbrellaNumber: umbNum,
      customerName: 'Cliente Sec',
      customerPhone: '(21) 99111-2233',
      securityCode: '4567',
      peopleCount: 1,
      limitMode: 'total',
      spendingLimit: 250,
      registeredDeviceId: ownerDeviceId,
      registeredDeviceLabel: 'iPhone Sec',
    });
    await sqliteOperationsStorage.requestBillClosing({
      kioskId: kioskA,
      umbrellaNumber: umbNum,
      peopleCount: 1,
      tipIncluded: false,
      paymentMethod: 'card_100',
    });

    // 2a. Apenas x-device-id + body.deviceId (ataque de deviceId conhecido) -> 401
    const cancelDeviceOnlyRes = await fetch(`${baseUrl}/comandas/cancel-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-device-id': ownerDeviceId,
      },
      body: JSON.stringify({
        kioskId: kioskA,
        umbrellaNumber: umbNum,
        deviceId: ownerDeviceId,
      }),
    });
    assert.equal(cancelDeviceOnlyRes.status, 401, 'Apenas deviceId sem token assinado deve retornar HTTP 401');

    // 2b. comandaToken de OUTRO guarda-sol -> 403
    const wrongUmbToken = sessionService.createComandaToken({
      kioskId: kioskA,
      umbrellaNumber: 99,
      phoneHash: 'hash_outro_gs',
    });
    const cancelWrongUmbRes = await fetch(`${baseUrl}/comandas/cancel-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${wrongUmbToken}`,
      },
      body: JSON.stringify({
        kioskId: kioskA,
        umbrellaNumber: umbNum,
      }),
    });
    assert.equal(cancelWrongUmbRes.status, 403, 'comandaToken de outro guarda-sol deve retornar HTTP 403');

    // 2c. operatorToken de OUTRO quiosque -> 403
    const cancelWrongOpRes = await fetch(`${baseUrl}/comandas/cancel-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenOpB}`,
      },
      body: JSON.stringify({
        kioskId: kioskA,
        umbrellaNumber: umbNum,
      }),
    });
    assert.equal(cancelWrongOpRes.status, 403, 'operatorToken de outro quiosque deve retornar HTTP 403');

    // 2d. comandaToken legítimo do cliente -> 200
    const validComandaToken = sessionService.createComandaToken({
      kioskId: kioskA,
      umbrellaNumber: umbNum,
      phoneHash: 'hash_gs_12',
    });
    const cancelValidClientRes = await fetch(`${baseUrl}/comandas/cancel-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${validComandaToken}`,
      },
      body: JSON.stringify({
        kioskId: kioskA,
        umbrellaNumber: umbNum,
      }),
    });
    assert.equal(cancelValidClientRes.status, 200, 'comandaToken assinado válido cancela fechamento com HTTP 200');
    const cancelValidClientJson = await cancelValidClientRes.json();
    assert(!cancelValidClientJson.umbrella?.billClosing, 'Fechamento cancelado com comandaToken');

    // 2e. Reabre fechamento e testa cancelamento por operador válido do quiosque -> 200
    await sqliteOperationsStorage.requestBillClosing({
      kioskId: kioskA,
      umbrellaNumber: umbNum,
      peopleCount: 1,
      tipIncluded: false,
      paymentMethod: 'card_100',
    });
    const cancelValidOpRes = await fetch(`${baseUrl}/comandas/cancel-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenOpA}`,
      },
      body: JSON.stringify({
        kioskId: kioskA,
        umbrellaNumber: umbNum,
      }),
    });
    assert.equal(cancelValidOpRes.status, 200, 'operatorToken válido do quiosque cancela fechamento com HTTP 200');
    console.log('✅ SUCESSO: Teste 2 passou!\n');

    // ------------------------------------------------------------------------
    // TESTE 3: Pareamento (CSPRNG ticketCode + rate limit + bloqueio)
    // ------------------------------------------------------------------------
    console.log('3. Testando pareamento (CSPRNG + rate limit + bloqueio de tentativas)...');
    const ticket = await sqliteOperationsStorage.createPairingTicketAtomic({
      kioskId: kioskA,
      attendantName: 'Atendente Teste Pairing',
      deviceLabel: 'Celular Pareamento',
      createdByOperatorId: opA.id,
    });
    assert(/^PRK-[0-9A-F]{8}$/.test(ticket.ticketCode), `ticketCode gerado com CSPRNG (formato PRK-8HEX): ${ticket.ticketCode}`);

    // Dispara 5 tentativas inválidas seguidas do dispositivo atacante -> 5ª bloqueia (429)
    const attackerDevId = `DEV_ATTACK_PAIR_${Date.now()}`;
    for (let i = 1; i <= 4; i++) {
      const failRes = await fetch(`${baseUrl}/kiosks/${kioskA}/devices/redeem-pairing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ticketCode: `PRK-BAD0000${i}`,
          deviceId: attackerDevId,
        }),
      });
      assert.equal(failRes.status, 400, `Tentativa inválida ${i}/4 de pareamento retorna HTTP 400`);
    }

    const fifthFailRes = await fetch(`${baseUrl}/kiosks/${kioskA}/devices/redeem-pairing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ticketCode: 'PRK-BAD00005',
        deviceId: attackerDevId,
      }),
    });
    assert.equal(fifthFailRes.status, 429, '5ª tentativa inválida bloqueia pareamento com HTTP 429');
    const fifthFailJson = await fifthFailRes.json();
    assert.equal(fifthFailJson.locked, true, 'Retorna locked=true após 5 tentativas inválidas');
    assert(fifthFailRes.headers.get('retry-after'), 'Inclui header Retry-After no HTTP 429');

    // Mesmo informando código VÁLIDO durante o bloqueio, deve continuar bloqueado (429)
    const blockedValidAttemptRes = await fetch(`${baseUrl}/kiosks/${kioskA}/devices/redeem-pairing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ticketCode: ticket.ticketCode,
        deviceId: attackerDevId,
      }),
    });
    assert.equal(blockedValidAttemptRes.status, 429, 'Bloqueio ativo impede resgate mesmo com ticketCode válido');

    // Rate limit por janela de tempo (60s, max 15 req/min em outro quiosque)
    for (let i = 1; i <= 15; i++) {
      const r = await fetch(`${baseUrl}/kiosks/${kioskB}/devices/redeem-pairing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ticketCode: `PRK-RL${i}`,
          deviceId: `DEV_RL_${i}`,
        }),
      });
      assert([400, 429].includes(r.status), `Requisição ${i} rejeitada sem conceder acesso`);
    }
    const rlBlockedRes = await fetch(`${baseUrl}/kiosks/${kioskB}/devices/redeem-pairing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ticketCode: 'PRK-ANY123',
        deviceId: 'DEV_RL_EXTRA',
      }),
    });
    assert.equal(rlBlockedRes.status, 429, '16ª requisição na janela de 60s bloqueada por rate limit (HTTP 429)');
    const rlBlockedJson = await rlBlockedRes.json();
    assert.equal(rlBlockedJson.rateLimited, true, 'Retorna rateLimited=true quando excede janela');
    console.log('✅ SUCESSO: Teste 3 passou!\n');

    // ------------------------------------------------------------------------
    // TESTE 4: pin-login sem attendantId não bloqueia toda a equipe
    // ------------------------------------------------------------------------
    console.log('4. Testando pin-login sem attendantId (sem bloqueio colateral da equipe)...');
    const staffManager = await sqliteOperationsStorage.createAttendant(kioskA, {
      name: 'Gerente Sec',
      role: 'gerente',
      pin: '2468',
      performedByOperatorId: opA.id,
    });
    const staffAtt1 = await sqliteOperationsStorage.createAttendant(kioskA, {
      name: 'Atendente Alice',
      role: 'atendente',
      pin: '1357',
      performedByOperatorId: opA.id,
    });
    const staffAtt2 = await sqliteOperationsStorage.createAttendant(kioskA, {
      name: 'Atendente Bruno',
      role: 'atendente',
      pin: '8642',
      performedByOperatorId: opA.id,
    });

    await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
      kioskId: kioskA,
      deviceId: 'DEV_EQUIPE_LEGIT_1',
      deviceLabel: 'Celular Legit 1',
      attendantId: staffAtt1.id,
      attendantName: staffAtt1.name,
      isManagerDevice: false,
      createdByOperatorId: opA.id,
    });
    await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
      kioskId: kioskA,
      deviceId: 'DEV_EQUIPE_LEGIT_2',
      deviceLabel: 'Celular Legit 2',
      attendantId: staffAtt2.id,
      attendantName: staffAtt2.name,
      isManagerDevice: false,
      createdByOperatorId: opA.id,
    });

    // Atacante envia 9 PINs errados SEM attendantId no dispositivo atacante
    for (let i = 1; i <= 9; i++) {
      const badPinRes = await fetch(`${baseUrl}/kiosks/${kioskA}/attendants/pin-login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pin: `999${i}`,
          deviceId: 'DEV_PIN_ATTACKER',
        }),
      });
      assert.equal(badPinRes.status, 401, `Tentativa errada ${i}/9 sem attendantId retorna HTTP 401`);
    }

    // Verifica que NENHUM membro da equipe teve failedPinAttempts incrementado ou conta bloqueada!
    const teamAfterWrong = await sqliteOperationsStorage.getAttendants(kioskA);
    for (const member of teamAfterWrong) {
      assert.equal(
        member.failedPinAttempts,
        0,
        `Membro ${member.name} NÃO teve failedPinAttempts incrementado por tentativa global`
      );
      assert.equal(
        member.lockedUntil,
        0,
        `Membro ${member.name} NÃO foi bloqueado por tentativa global sem attendantId`
      );
    }

    // 10ª tentativa errada em DEV_PIN_ATTACKER bloqueia APENAS o dispositivo atacante (403)
    const tenthBadRes = await fetch(`${baseUrl}/kiosks/${kioskA}/attendants/pin-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pin: '0000',
        deviceId: 'DEV_PIN_ATTACKER',
      }),
    });
    assert.equal(tenthBadRes.status, 403, '10ª tentativa errada bloqueia o dispositivo atacante com HTTP 403');
    const tenthBadJson = await tenthBadRes.json();
    assert.equal(tenthBadJson.locked, true, '10ª tentativa errada retorna locked=true');

    // Membros da equipe em aparelhos legítimos continuam entrando normalmente SEM attendantId!
    const legitLogin1 = await fetch(`${baseUrl}/kiosks/${kioskA}/attendants/pin-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pin: '1357',
        deviceId: 'DEV_EQUIPE_LEGIT_1',
      }),
    });
    assert.equal(legitLogin1.status, 200, 'Atendente Alice continua fazendo login sem attendantId em aparelho legítimo');
    const legitLogin1Json = await legitLogin1.json();
    const attendantToken = legitLogin1Json.operatorToken;

    const legitLogin2 = await fetch(`${baseUrl}/kiosks/${kioskA}/attendants/pin-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pin: '8642',
        deviceId: 'DEV_EQUIPE_LEGIT_2',
      }),
    });
    assert.equal(legitLogin2.status, 200, 'Atendente Bruno continua fazendo login sem attendantId em outro aparelho');
    console.log('✅ SUCESSO: Teste 4 passou!\n');

    // ------------------------------------------------------------------------
    // TESTE 5: GET /api/kiosks/:kioskId/manager-auth/status exige autenticação e papel gerencial
    // ------------------------------------------------------------------------
    console.log('5. Testando GET /api/kiosks/:kioskId/manager-auth/status (autenticação e autorização)...');
    // 5a. Sem token -> 401
    const mgrStatusNoAuth = await fetch(`${baseUrl}/kiosks/${kioskA}/manager-auth/status`);
    assert.equal(mgrStatusNoAuth.status, 401, 'Sem token deve retornar HTTP 401');

    // 5b. Token de cliente (comandaToken) -> 401
    const mgrStatusClient = await fetch(`${baseUrl}/kiosks/${kioskA}/manager-auth/status`, {
      headers: { Authorization: `Bearer ${validComandaToken}` },
    });
    assert.equal(mgrStatusClient.status, 401, 'comandaToken não autentica rota de operador (HTTP 401)');

    // 5c. Token de atendente comum -> 403
    const mgrStatusAttendant = await fetch(`${baseUrl}/kiosks/${kioskA}/manager-auth/status`, {
      headers: { Authorization: `Bearer ${attendantToken}` },
    });
    assert.equal(mgrStatusAttendant.status, 403, 'Atendente comum deve receber HTTP 403 em manager-auth/status');

    // 5d. Token de proprietário de OUTRO quiosque -> 403
    const mgrStatusOtherKiosk = await fetch(`${baseUrl}/kiosks/${kioskA}/manager-auth/status`, {
      headers: { Authorization: `Bearer ${tokenOpB}` },
    });
    assert.equal(mgrStatusOtherKiosk.status, 403, 'Operador de outro quiosque deve receber HTTP 403');

    // 5e. Token de proprietário do MESMO quiosque -> 200
    const mgrStatusOwnerOk = await fetch(`${baseUrl}/kiosks/${kioskA}/manager-auth/status`, {
      headers: { Authorization: `Bearer ${tokenOpA}` },
    });
    assert.equal(mgrStatusOwnerOk.status, 200, 'Proprietário do mesmo quiosque consulta manager-auth/status com HTTP 200');
    const mgrStatusOwnerJson = await mgrStatusOwnerOk.json();
    assert.equal(typeof mgrStatusOwnerJson.locked, 'boolean', 'Retorna status booleano locked');

    // 5f. Token de gerente autenticado por PIN -> 200
    const mgrPinLoginRes = await fetch(`${baseUrl}/kiosks/${kioskA}/attendants/pin-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attendantId: staffManager.id,
        pin: '2468',
        deviceId: 'DEV_MGR_STATUS',
      }),
    });
    const mgrPinLoginJson = await mgrPinLoginRes.json();
    const mgrStatusManagerOk = await fetch(`${baseUrl}/kiosks/${kioskA}/manager-auth/status`, {
      headers: { Authorization: `Bearer ${mgrPinLoginJson.operatorToken}` },
    });
    assert.equal(mgrStatusManagerOk.status, 200, 'Gerente do mesmo quiosque consulta manager-auth/status com HTTP 200');
    console.log('✅ SUCESSO: Teste 5 passou!\n');

    // ------------------------------------------------------------------------
    // TESTE 6: Paridade no PostgreSQL isolado (@electric-sql/pglite)
    // ------------------------------------------------------------------------
    console.log('6. Testando paridade no PostgreSQL isolado (createPairingTicketAtomic, redeemPairing, authenticateKioskPin)...');
    pgHandle = await createIsolatedTempPostgresPool();
    await runPendingMigrations(pgHandle.pool);
    pgStorage = new PostgresOperationsStorage(pgHandle.pool);

    const pgKioskId = 'kiosk_pg_sec_1';
    await pgStorage.seedInitialKiosksIfEmpty([
      { ...INITIAL_KIOSKS[0], id: pgKioskId, name: 'Quiosque PG Sec' },
    ]);

    const pgOp = await pgStorage.createOperatorAccount({
      kioskId: pgKioskId,
      username: `pg_resp_${Date.now()}`,
      password: 'Password123#2026',
      role: 'proprietario',
      name: 'Proprietário PG',
    });

    const pgAtt1 = await pgStorage.createAttendant(pgKioskId, {
      name: 'Atendente PG 1',
      role: 'atendente',
      pin: '4321',
      performedByOperatorId: pgOp.id,
    });
    const pgAtt2 = await pgStorage.createAttendant(pgKioskId, {
      name: 'Atendente PG 2',
      role: 'atendente',
      pin: '8765',
      performedByOperatorId: pgOp.id,
    });

    // 6a. ticketCode CSPRNG + lockout de 5 tentativas no Postgres
    const pgTicket = await pgStorage.createPairingTicketAtomic({
      kioskId: pgKioskId,
      attendantId: pgAtt1.id,
      attendantName: pgAtt1.name,
      createdByOperatorId: pgOp.id,
    });
    assert(/^PRK-[0-9A-F]{8}$/.test(pgTicket.ticketCode), `Postgres ticketCode CSPRNG: ${pgTicket.ticketCode}`);

    for (let i = 1; i <= 4; i++) {
      const r = await pgStorage.redeemPairingTicketAtomic({
        kioskId: pgKioskId,
        ticketCode: `PRK-WRONG0${i}`,
        deviceId: 'PG_DEV_ATK',
        clientIp: '203.0.113.10',
      });
      assert(!r.success && !r.locked, `Postgres tentativa pareamento inválida ${i}/4 ainda não bloqueada`);
    }
    const pgLockRedeem = await pgStorage.redeemPairingTicketAtomic({
      kioskId: pgKioskId,
      ticketCode: 'PRK-WRONG05',
      deviceId: 'PG_DEV_ATK',
      clientIp: '203.0.113.10',
    });
    assert(!pgLockRedeem.success && pgLockRedeem.locked === true, 'Postgres bloqueia pareamento na 5ª tentativa inválida');

    const pgBlockedValid = await pgStorage.redeemPairingTicketAtomic({
      kioskId: pgKioskId,
      ticketCode: pgTicket.ticketCode,
      deviceId: 'PG_DEV_ATK',
      clientIp: '203.0.113.10',
    });
    assert(!pgBlockedValid.success && pgBlockedValid.locked === true, 'Postgres bloqueia ticket válido durante lockout ativo');

    // Aparelho diferente e IP diferente conseguem resgatar normalmente
    const pgCleanRedeem = await pgStorage.redeemPairingTicketAtomic({
      kioskId: pgKioskId,
      ticketCode: pgTicket.ticketCode,
      deviceId: 'PG_DEV_LEGIT',
      clientIp: '203.0.113.20',
    });
    assert(pgCleanRedeem.success, 'Postgres permite resgate legítimo em outro aparelho/IP');

    // 6b. authenticateKioskPin no Postgres sem bloqueio da equipe
    for (let i = 1; i <= 9; i++) {
      const res = await pgStorage.authenticateKioskPin({
        kioskId: pgKioskId,
        pin: `777${i}`,
        deviceId: 'PG_DEV_ATK',
        clientIp: '203.0.113.10',
      });
      assert(!res.success && !res.locked, `Postgres tentativa PIN sem attendantId ${i}/9 não bloqueia ainda`);
    }

    const pgTeam = await pgStorage.getAttendants(pgKioskId);
    for (const m of pgTeam) {
      assert.equal(m.failedPinAttempts, 0, `Postgres ${m.name} sem failedPinAttempts colateral`);
      assert.equal(m.lockedUntil, 0, `Postgres ${m.name} sem bloqueio colateral`);
    }

    const pg10th = await pgStorage.authenticateKioskPin({
      kioskId: pgKioskId,
      pin: '0000',
      deviceId: 'PG_DEV_ATK',
      clientIp: '203.0.113.10',
    });
    assert(!pg10th.success && pg10th.locked === true, 'Postgres bloqueia dispositivo atacante na 10ª tentativa');

    const pgLegitPin = await pgStorage.authenticateKioskPin({
      kioskId: pgKioskId,
      pin: '8765',
      deviceId: 'PG_DEV_LEGIT_2',
      clientIp: '203.0.113.20',
    });
    assert(pgLegitPin.success && pgLegitPin.attendant?.id === pgAtt2.id, 'Postgres autentica outro atendente sem attendantId');
    console.log('✅ SUCESSO: Teste 6 (Paridade PostgreSQL isolada) passou!\n');

    console.log('🎉 TODOS OS TESTES DE SEGURANÇA DA ETAPA 3.1 PASSARAM COM 100% DE ÊXITO!');
  } finally {
    server.close();
    if (pgStorage) {
      await pgStorage.close().catch(() => {});
    }
    if (pgHandle) {
      await pgHandle.cleanup().catch(() => {});
    }
    await sqliteOperationsStorage.close();
    isolatedTestDb.cleanup();
  }
}

runTests().catch((err) => {
  console.error('❌ ERRO NOS TESTES DA ETAPA 3.1:', err);
  process.exit(1);
});
