/**
 * PRAIAPAY — Suíte de Testes Automatizados: Funcionalidade "Chamar atendente"
 *
 * Valida ponta a ponta (HTTP + SQLite + PostgreSQL/PGlite + UI React):
 * 1. Criação de chamado vinculado ao quiosque, guarda-sol e nome do cliente obtidos
 *    exclusivamente do servidor (anti-spoofing de body/customerName).
 * 2. Autenticação estrita: sem token/inválido/expirado -> 401; operatorToken -> 403.
 * 3. Prevenção de duplicidade por cliques repetidos (retorna 200 alreadyPending: true
 *    e mantém apenas 1 chamado pendente por guarda-sol/comanda).
 * 4. Isolamento entre quiosques (cliente de A não chama B; operador de B não aceita A).
 * 5. Notificação entregue a TODOS os atendentes ativos do quiosque via polling GET /api/kiosks/:kioskId,
 *    INDEPENDENTEMENTE de notificationTarget ('responsavel_apenas' ou 'todos');
 *    atendente pausado/revogado não acessa e rota pública nunca vaza chamados.
 * 6. Concorrência atômica no aceite (HTTP + PGlite PostgresOperationsStorage):
 *    somente o primeiro atendente aceita (200) com acceptedByName autenticado;
 *    demais recebem 409 CALL_ALREADY_ACCEPTED.
 * 7. Múltiplos chamados aceitos simultaneamente pelo mesmo atendente + fila FIFO estrita
 *    (SQLite/HTTP + PostgreSQL/PGlite), inclusive sob cliques concorrentes.
 * 8. Isolamento entre atendentes e quiosques no painel de atendimentos em andamento e no
 *    encerramento (respeitando permissão de proprietário/gerente).
 * 9. Encerramento individual de chamado sem afetar os demais, remoção do banner no
 *    AppCliente após encerramento e desbloqueio de novo chamado para o mesmo guarda-sol.
 * 10. Cancelamento de chamados pendentes e aceitos ao liberar guarda-sol / encerrar comanda
 *    e validação completa da Migração 016 + índice uq_attendant_calls_open_umbrella.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { operationsRouter } from '../src/server/operationsRoutes.js';
import { sqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { PostgresOperationsStorage } from '../src/server/storage/PostgresOperationsStorage.js';
import { sessionService } from '../src/server/sessionService.js';
import { runPendingMigrations } from '../src/db/migrator.js';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { INITIAL_KIOSKS } from '../src/data/kiosksData.js';
import { AppPraiaPayCliente } from '../src/apps/AppPraiaPayCliente.js';
import { ClientCallAttendantConfirmModal } from '../src/components/ClientCallAttendantConfirmModal.js';
import { KioskAttendantCallAlertModal } from '../src/components/KioskAttendantCallAlertModal.js';
import { KioskInProgressAttendantCallsCard } from '../src/components/kiosk/KioskInProgressAttendantCallsCard.js';
import { MobileKiosksOperator, KioskScreenState } from '../src/components/MobileKiosksOperator.js';
import { AppPraiaPayQuiosque } from '../src/apps/AppPraiaPayQuiosque.js';
import { operationsApiClient } from '../src/services/operationsApiClient.js';
import fs from 'node:fs';
import path from 'node:path';
import { KioskDashboardScreen } from '../src/components/kiosk/KioskDashboardScreen.js';
import { KioskAtendimentoScreen } from '../src/components/kiosk/KioskAtendimentoScreen.js';
import {
  mergeKioskListEntry,
  mergeRefreshedKioskEntry,
  MonotonicKioskSyncGuard,
  reconcileKiosksWithServerList,
} from '../src/utils/kioskSyncState.js';

async function runAttendantCallTests() {
  console.log('\n========================================================================');
  console.log('🧪 BATERIA DE TESTES — CHAMAR ATENDENTE (ATENDIMENTO NA AREIA)');
  console.log('========================================================================\n');

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}/api`;

  const pgIsolated = await createIsolatedTempPostgresPool();

  try {
    sqliteOperationsStorage.seedInitialKiosksIfEmpty(INITIAL_KIOSKS);

    const kioskAId = `kiosk_call_a_${Date.now()}`;
    const kioskBId = `kiosk_call_b_${Date.now()}`;

    await sqliteOperationsStorage.createKiosk({
      id: kioskAId,
      code: 'CALL-A-01',
      name: 'Quiosque Sol Nascente',
      legalName: 'Sol Nascente Bar Ltda',
      documentNumber: '12.345.678/0001-90',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-1001',
      totalUmbrellas: 20,
      managerPin: '1234',
    } as any);

    await sqliteOperationsStorage.createKiosk({
      id: kioskBId,
      code: 'CALL-B-02',
      name: 'Quiosque Brisa Sul',
      legalName: 'Brisa Sul Bar Ltda',
      documentNumber: '98.765.432/0001-10',
      beach: 'Leblon',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-1002',
      totalUmbrellas: 15,
      managerPin: '5678',
    } as any);

    // Provisiona gerente + 2 atendentes ativos + 1 atendente pausado no Quiosque A
    const ownerA = await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskAId,
      username: `owner_a_${Date.now()}`,
      password: 'Password123#',
      role: 'proprietario',
      name: 'Carlos Gerente',
    });
    const ownerAToken = sessionService.createOperatorToken({
      kioskId: kioskAId,
      operatorId: ownerA.id,
      role: 'proprietario',
      name: 'Carlos Gerente',
    });

    // Atendente 1 e Atendente 2 ativos
    const att1 = await sqliteOperationsStorage.createAttendant(kioskAId, {
      name: 'Lucas Atendente',
      role: 'atendente',
      pin: '1122',
      performedByOperatorId: ownerA.id,
    });
    const att2 = await sqliteOperationsStorage.createAttendant(kioskAId, {
      name: 'Mariana Atendente',
      role: 'atendente',
      pin: '3344',
      performedByOperatorId: ownerA.id,
    });
    const attPaused = await sqliteOperationsStorage.createAttendant(kioskAId, {
      name: 'Pedro Pausado',
      role: 'atendente',
      pin: '5566',
      performedByOperatorId: ownerA.id,
    });

    const dev1 = `DEV_ATT_1_${Date.now()}`;
    const dev2 = `DEV_ATT_2_${Date.now()}`;
    const devPaused = `DEV_ATT_PAUSED_${Date.now()}`;

    await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
      kioskId: kioskAId,
      deviceId: dev1,
      deviceLabel: 'Celular Lucas',
      attendantId: att1.id,
      attendantName: att1.name,
      isManagerDevice: false,
      createdByOperatorId: ownerA.id,
    });
    await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
      kioskId: kioskAId,
      deviceId: dev2,
      deviceLabel: 'Celular Mariana',
      attendantId: att2.id,
      attendantName: att2.name,
      isManagerDevice: false,
      createdByOperatorId: ownerA.id,
    });
    await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
      kioskId: kioskAId,
      deviceId: devPaused,
      deviceLabel: 'Celular Pedro',
      attendantId: attPaused.id,
      attendantName: attPaused.name,
      isManagerDevice: false,
      createdByOperatorId: ownerA.id,
    });

    const sess1 = `sess_att1_${Date.now()}`;
    const sess2 = `sess_att2_${Date.now()}`;
    const sessPaused = `sess_paused_${Date.now()}`;
    const dbRaw = (sqliteOperationsStorage as any).db;
    const insertSessStmt = dbRaw.prepare(`
      INSERT INTO attendant_device_sessions (session_id, kiosk_id, attendant_id, device_id, created_at, last_active_at, revoked)
      VALUES (?, ?, ?, ?, ?, ?, 0)
    `);
    insertSessStmt.run(sess1, kioskAId, att1.id, dev1, Date.now(), Date.now());
    insertSessStmt.run(sess2, kioskAId, att2.id, dev2, Date.now(), Date.now());
    insertSessStmt.run(sessPaused, kioskAId, attPaused.id, devPaused, Date.now(), Date.now());

    // Pausa o atendente Pedro
    await sqliteOperationsStorage.updateAttendantStatus(kioskAId, attPaused.id, 'pausado', ownerA.id);

    const att1Token = sessionService.createOperatorToken({
      kioskId: kioskAId,
      operatorId: att1.id,
      attendantId: att1.id,
      deviceId: dev1,
      sessionId: sess1,
      role: 'atendente',
      name: att1.name,
    });
    const att2Token = sessionService.createOperatorToken({
      kioskId: kioskAId,
      operatorId: att2.id,
      attendantId: att2.id,
      deviceId: dev2,
      sessionId: sess2,
      role: 'atendente',
      name: att2.name,
    });
    const attPausedToken = sessionService.createOperatorToken({
      kioskId: kioskAId,
      operatorId: attPaused.id,
      attendantId: attPaused.id,
      deviceId: devPaused,
      sessionId: sessPaused,
      role: 'atendente',
      name: attPaused.name,
    });

    // Operador do Quiosque B
    const ownerB = await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskBId,
      username: `owner_b_${Date.now()}`,
      password: 'Password123#',
      role: 'proprietario',
      name: 'Roberto Quiosque B',
    });
    const ownerBToken = sessionService.createOperatorToken({
      kioskId: kioskBId,
      operatorId: ownerB.id,
      role: 'proprietario',
      name: 'Roberto Quiosque B',
    });

    // Configura notificationTarget = 'responsavel_apenas' para comprovar que "Chamar atendente"
    // SEMPRE notifica todos os atendentes ativos do quiosque
    const notifRes = await fetch(`${baseUrl}/kiosks/${kioskAId}/notifications/config`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerAToken}`,
      },
      body: JSON.stringify({ notificationTarget: 'responsavel_apenas' }),
    });
    assert.equal(notifRes.status, 200, 'Configuração responsavel_apenas aplicada no Quiosque A');

    // Abre comanda do cliente no Quiosque A, Guarda-sol 7
    const clientPhone = '21998765432';
    const clientPhoneHash = crypto.createHash('sha256').update(clientPhone).digest('hex');
    await sqliteOperationsStorage.openComandaAtomic({
      kioskId: kioskAId,
      umbrellaNumber: 7,
      customerName: 'Maria Souza',
      customerPhone: clientPhone,
      securityCode: '4321',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 300,
      registeredDeviceId: 'dev_cliente_maria_7',
    });

    const clientToken = sessionService.createComandaToken({
      kioskId: kioskAId,
      umbrellaNumber: 7,
      phoneHash: clientPhoneHash,
    });

    // --------------------------------------------------------------------------
    // 1. AUTENTICAÇÃO E ANTI-SPOOFING NA CRIAÇÃO DO CHAMADO
    // --------------------------------------------------------------------------
    console.log('1. Testando autenticação e anti-spoofing na criação do chamado...');
    const noAuthRes = await fetch(`${baseUrl}/comandas/call-attendant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(noAuthRes.status, 401, 'Chamado sem token deve retornar HTTP 401');

    const invalidTokenRes = await fetch(`${baseUrl}/comandas/call-attendant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer invalid.jwt.token',
      },
      body: JSON.stringify({}),
    });
    assert.equal(invalidTokenRes.status, 401, 'Token inválido deve retornar HTTP 401');

    const expiredClientToken = sessionService.createComandaToken({
      kioskId: kioskAId,
      umbrellaNumber: 7,
      phoneHash: clientPhoneHash,
      ttlHours: -1,
    });
    const expiredRes = await fetch(`${baseUrl}/comandas/call-attendant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${expiredClientToken}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(expiredRes.status, 401, 'Token de comanda expirado deve retornar HTTP 401');

    const operatorAsClientRes = await fetch(`${baseUrl}/comandas/call-attendant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${att1Token}`,
      },
      body: JSON.stringify({ kioskId: kioskAId, umbrellaNumber: 7 }),
    });
    assert.equal(operatorAsClientRes.status, 403, 'Token de operador não pode abrir chamado de cliente (403)');

    // Isolamento no create: cliente do guarda-sol 7 de Quiosque A tentando informar outro quiosque/guarda-sol
    const crossKioskCallRes = await fetch(`${baseUrl}/comandas/call-attendant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken}`,
      },
      body: JSON.stringify({ kioskId: kioskBId, umbrellaNumber: 7 }),
    });
    assert.equal(crossKioskCallRes.status, 403, 'Cliente de quiosque A não pode chamar para quiosque B (403)');

    const wrongUmbrellaCallRes = await fetch(`${baseUrl}/comandas/call-attendant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken}`,
      },
      body: JSON.stringify({ kioskId: kioskAId, umbrellaNumber: 9 }),
    });
    assert.equal(wrongUmbrellaCallRes.status, 403, 'Cliente não pode chamar em nome de outro guarda-sol (403)');

    // Criação válida tentando falsificar customerName no body (servidor deve usar "Maria Souza" do banco)
    const createRes = await fetch(`${baseUrl}/comandas/call-attendant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken}`,
      },
      body: JSON.stringify({
        kioskId: kioskAId,
        umbrellaNumber: 7,
        customerName: 'Impostor Forjado',
      }),
    });
    assert.equal(createRes.status, 201, 'Primeiro chamado válido deve retornar HTTP 201');
    const createBody = await createRes.json();
    assert.equal(createBody.success, true);
    assert.equal(createBody.alreadyPending, false);
    assert.equal(createBody.call.kioskId, kioskAId);
    assert.equal(createBody.call.umbrellaNumber, 7);
    assert.equal(
      createBody.call.customerName,
      'Maria Souza',
      'Nome do cliente no chamado deve vir exclusivamente do servidor, ignorando payload forjado'
    );
    assert.equal(createBody.call.status, 'pendente');
    const callId = createBody.call.id;
    console.log('✅ SUCESSO: Criação autenticada e anti-spoofing validados.\n');

    // --------------------------------------------------------------------------
    // 2. PREVENÇÃO DE CHAMADOS DUPLICADOS POR CLIQUES REPETIDOS
    // --------------------------------------------------------------------------
    console.log('2. Testando prevenção de duplicidade por cliques repetidos...');
    const dupRes = await fetch(`${baseUrl}/comandas/call-attendant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken}`,
      },
      body: JSON.stringify({ kioskId: kioskAId, umbrellaNumber: 7 }),
    });
    assert.equal(dupRes.status, 200, 'Clique repetido enquanto pendente retorna HTTP 200 idempotente');
    const dupBody = await dupRes.json();
    assert.equal(dupBody.alreadyPending, true);
    assert.equal(dupBody.call.id, callId, 'Deve retornar o mesmo chamado pendente existente');
    const pendingRowsCount = dbRaw
      .prepare("SELECT COUNT(*) as cnt FROM attendant_calls WHERE kiosk_id = ? AND umbrella_number = ? AND status = 'pendente'")
      .get(kioskAId, 7) as { cnt: number };
    assert.equal(pendingRowsCount.cnt, 1, 'Banco deve conter exatamente 1 chamado pendente');
    console.log('✅ SUCESSO: Bloqueio de duplicidade validado.\n');

    // --------------------------------------------------------------------------
    // 3. NOTIFICAÇÃO PARA TODOS OS ATENDENTES ATIVOS E ISOLAMENTO DE QUIOSQUE / PÚBLICO
    // --------------------------------------------------------------------------
    console.log('3. Testando recebimento por todos os atendentes ativos (inclusive sob responsavel_apenas) e isolamento...');
    const [pollOwnerA, pollAtt1, pollAtt2, pollOwnerB, pollPublicA, pollPaused] = await Promise.all([
      fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${ownerAToken}` } }),
      fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${att1Token}` } }),
      fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${att2Token}` } }),
      fetch(`${baseUrl}/kiosks/${kioskBId}`, { headers: { Authorization: `Bearer ${ownerBToken}` } }),
      fetch(`${baseUrl}/kiosks/${kioskAId}`),
      fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${attPausedToken}` } }),
    ]);

    assert.equal(pollOwnerA.status, 200);
    assert.equal(pollAtt1.status, 200);
    assert.equal(pollAtt2.status, 200);
    assert.equal(pollOwnerB.status, 200);
    assert.equal(pollPublicA.status, 200);
    assert.ok(
      pollPaused.status === 401 || pollPaused.status === 403,
      `Atendente pausado deve ser bloqueado (401/403), recebido ${pollPaused.status}`
    );

    const pausedAcceptRes = await fetch(`${baseUrl}/kiosks/${kioskAId}/attendant-calls/${callId}/accept`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${attPausedToken}`,
      },
      body: JSON.stringify({}),
    });
    assert.ok(
      pausedAcceptRes.status === 401 || pausedAcceptRes.status === 403,
      `Atendente pausado não pode aceitar chamado (${pausedAcceptRes.status})`
    );

    const dataOwnerA = await pollOwnerA.json();
    const dataAtt1 = await pollAtt1.json();
    const dataAtt2 = await pollAtt2.json();
    const dataOwnerB = await pollOwnerB.json();
    const dataPublicA = await pollPublicA.json();

    assert.equal(dataOwnerA.kiosk.pendingAttendantCalls.length, 1, 'Responsável recebe chamado');
    assert.equal(
      dataAtt1.kiosk.pendingAttendantCalls.length,
      1,
      'Atendente 1 ativo recebe chamado mesmo com notificationTarget = responsavel_apenas'
    );
    assert.equal(
      dataAtt2.kiosk.pendingAttendantCalls.length,
      1,
      'Atendente 2 ativo recebe chamado mesmo com notificationTarget = responsavel_apenas'
    );
    assert.equal(dataOwnerB.kiosk.pendingAttendantCalls.length, 0, 'Quiosque B nunca recebe chamados de Quiosque A');
    assert.equal(
      dataPublicA.kiosk.pendingAttendantCalls,
      undefined,
      'Resposta pública sem autenticação nunca vaza pendingAttendantCalls'
    );

    // Operador do Quiosque B tentando aceitar chamado do Quiosque A
    const crossAcceptRes = await fetch(`${baseUrl}/kiosks/${kioskAId}/attendant-calls/${callId}/accept`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerBToken}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(crossAcceptRes.status, 403, 'Operador de outro quiosque não pode aceitar chamado (403)');

    // UI do Quiosque renderiza o alerta exacto para ambos atendentes enquanto pendente
    const kioskModalHtml = renderToStaticMarkup(
      React.createElement(KioskAttendantCallAlertModal, {
        calls: dataAtt1.kiosk.pendingAttendantCalls,
        onAcceptCall: () => {},
      })
    );
    assert.ok(
      kioskModalHtml.includes('Maria Souza — Guarda-sol 7 — solicitando a presença.'),
      'Modal do Quiosque deve exibir o texto exato do chamado'
    );
    assert.ok(kioskModalHtml.includes('Aceitar'), 'Modal do Quiosque deve conter botão Aceitar');
    console.log('✅ SUCESSO: Distribuição para todos os atendentes ativos e isolamento validados.\n');

    // --------------------------------------------------------------------------
    // 4. CONCORRÊNCIA ATÔMICA NO ACEITE (HTTP) E DESAPARECIMENTO NOS DEMAIS APARELHOS
    // --------------------------------------------------------------------------
    console.log('4. Testando concorrência atômica no aceite e desaparecimento nos demais aparelhos...');
    const [acceptRes1, acceptRes2] = await Promise.all([
      fetch(`${baseUrl}/kiosks/${kioskAId}/attendant-calls/${callId}/accept`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${att1Token}`,
        },
        body: JSON.stringify({ attendantName: 'Nome Forjado' }),
      }),
      fetch(`${baseUrl}/kiosks/${kioskAId}/attendant-calls/${callId}/accept`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${att2Token}`,
        },
        body: JSON.stringify({ attendantName: 'Outro Nome Forjado' }),
      }),
    ]);

    const statuses = [acceptRes1.status, acceptRes2.status].sort((a, b) => a - b);
    assert.deepEqual(
      statuses,
      [200, 409],
      'Concorrência de aceite deve conceder exatamente um 200 e rejeitar o outro com 409'
    );

    const winnerBody = acceptRes1.status === 200 ? await acceptRes1.json() : await acceptRes2.json();
    const loserBody = acceptRes1.status === 409 ? await acceptRes1.json() : await acceptRes2.json();
    const expectedWinnerName = acceptRes1.status === 200 ? att1.name : att2.name;

    assert.equal(winnerBody.call.status, 'aceito');
    assert.equal(
      winnerBody.call.acceptedByName,
      expectedWinnerName,
      'Nome do atendente vencedor deve vir exclusivamente do token autenticado no servidor'
    );
    assert.equal(loserBody.reasonCode, 'CALL_ALREADY_ACCEPTED');

    // Verifica que desapareceu para todos os aparelhos do quiosque no próximo polling
    const [afterPollOwner, afterPollAtt1, afterPollAtt2] = await Promise.all([
      fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${ownerAToken}` } }),
      fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${att1Token}` } }),
      fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${att2Token}` } }),
    ]);
    assert.equal((await afterPollOwner.json()).kiosk.pendingAttendantCalls.length, 0);
    assert.equal((await afterPollAtt1.json()).kiosk.pendingAttendantCalls.length, 0);
    assert.equal((await afterPollAtt2.json()).kiosk.pendingAttendantCalls.length, 0);

    const emptyKioskModalHtml = renderToStaticMarkup(
      React.createElement(KioskAttendantCallAlertModal, {
        calls: [],
        onAcceptCall: () => {},
      })
    );
    assert.equal(emptyKioskModalHtml, '', 'Modal desaparece quando não há chamados pendentes');
    console.log('✅ SUCESSO: Aceite atômico e desaparecimento nos demais aparelhos validados.\n');

    // --------------------------------------------------------------------------
    // 5. CONFIRMAÇÃO NO APPCLIENTE E RENDERIZAÇÃO DE BOTÃO + BANNER
    // --------------------------------------------------------------------------
    console.log('5. Testando confirmação no AppCliente via /comandas/my-active e UI...');
    const myActiveRes = await fetch(`${baseUrl}/comandas/my-active`, {
      headers: { Authorization: `Bearer ${clientToken}` },
    });
    assert.equal(myActiveRes.status, 200);
    const myActiveData = await myActiveRes.json();
    assert.ok(myActiveData.activeComanda.attendantCall, 'my-active deve retornar o attendantCall aceito');
    assert.equal(myActiveData.activeComanda.attendantCall.status, 'aceito');
    assert.equal(myActiveData.activeComanda.attendantCall.acceptedByName, expectedWinnerName);

    const fullKioskA = (await (
      await fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${ownerAToken}` } })
    ).json()).kiosk;

    const clientHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: fullKioskA,
        kiosks: [fullKioskA],
        activeUmbrella: myActiveData.activeComanda.umbrella,
        currentDeviceId: 'dev_cliente_maria_7',
        onUpdateUmbrella: () => {},
        onPlaceOrder: () => {},
        isRegistrationConfirmedByBackend: true,
        activeAttendantCall: myActiveData.activeComanda.attendantCall,
        onCallAttendant: async () => {},
      })
    );
    assert.ok(clientHtml.includes('Chamar atendente'), 'AppCliente deve renderizar botão Chamar atendente');
    assert.ok(
      clientHtml.includes('data-testid="client-call-attendant-btn" disabled=""'),
      'Botão Chamar atendente deve permanecer bloqueado enquanto chamado aceito não for encerrado'
    );
    assert.ok(
      !clientHtml.includes('Tem certeza que quer chamar o atendente?'),
      'Janela de confirmação NÃO deve estar aberta antes do clique no botão Chamar atendente'
    );
    assert.ok(
      clientHtml.includes(`${expectedWinnerName} aceitou seu chamado.`),
      'AppCliente deve exibir confirmação com o nome do atendente que aceitou'
    );

    // Janela de confirmação no AppCliente ("NÃO" / "SIM")
    const closedConfirmHtml = renderToStaticMarkup(
      React.createElement(ClientCallAttendantConfirmModal, {
        isOpen: false,
        onCancel: () => {},
        onConfirm: () => {},
      })
    );
    assert.equal(closedConfirmHtml, '', 'Modal de confirmação fechada não deve renderizar nada');

    const openConfirmHtml = renderToStaticMarkup(
      React.createElement(ClientCallAttendantConfirmModal, {
        isOpen: true,
        isSubmitting: false,
        onCancel: () => {},
        onConfirm: () => {},
      })
    );
    assert.ok(openConfirmHtml.includes('Chamar atendente?'), 'Modal deve exibir título "Chamar atendente?"');
    assert.ok(
      openConfirmHtml.includes('Tem certeza que quer chamar o atendente?'),
      'Modal deve exibir mensagem "Tem certeza que quer chamar o atendente?"'
    );
    assert.ok(openConfirmHtml.includes('>NÃO<'), 'Modal deve exibir botão NÃO');
    assert.ok(openConfirmHtml.includes('>SIM<'), 'Modal deve exibir botão SIM');

    const submittingConfirmHtml = renderToStaticMarkup(
      React.createElement(ClientCallAttendantConfirmModal, {
        isOpen: true,
        isSubmitting: true,
        onCancel: () => {},
        onConfirm: () => {},
      })
    );
    assert.ok(
      submittingConfirmHtml.includes('data-testid="client-call-attendant-confirm-btn" disabled=""'),
      'Botão SIM deve ficar desabilitado durante processamento para evitar envio duplicado'
    );
    assert.ok(
      submittingConfirmHtml.includes('data-testid="client-call-attendant-cancel-btn" disabled=""'),
      'Botão NÃO deve ficar desabilitado durante processamento'
    );

    // Enquanto o chamado anterior ainda está em andamento ('aceito'), NÃO pode abrir novo chamado no mesmo guarda-sol
    const blockedSecondCallRes = await fetch(`${baseUrl}/comandas/call-attendant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken}`,
      },
      body: JSON.stringify({ kioskId: kioskAId, umbrellaNumber: 7 }),
    });
    assert.equal(
      blockedSecondCallRes.status,
      409,
      'Cliente NÃO pode abrir outro chamado no mesmo guarda-sol enquanto houver chamado aceito em andamento (409)'
    );
    const blockedSecondBody = await blockedSecondCallRes.json();
    assert.equal(blockedSecondBody.reasonCode, 'CALL_ALREADY_IN_PROGRESS');
    console.log('✅ SUCESSO: Bloqueio durante atendimento em andamento e UI do AppCliente validados.\n');

    // --------------------------------------------------------------------------
    // 6. MÚLTIPLOS CHAMADOS PELO MESMO ATENDENTE, FILA FIFO, ISOLAMENTO E ENCERRAMENTO INDIVIDUAL
    // --------------------------------------------------------------------------
    console.log('6. Testando múltiplos chamados, fila FIFO estrita, isolamento e encerramento individual...');
    // Abre guarda-sóis 8 e 9 para criar fila com múltiplos chamados pendentes
    const phone8 = '21966665555';
    const phone8Hash = crypto.createHash('sha256').update(phone8).digest('hex');
    await sqliteOperationsStorage.openComandaAtomic({
      kioskId: kioskAId,
      umbrellaNumber: 8,
      customerName: 'Carlos Oliveira',
      customerPhone: phone8,
      securityCode: '1111',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 200,
      registeredDeviceId: 'dev_cliente_carlos_8',
    });
    const client8Token = sessionService.createComandaToken({
      kioskId: kioskAId,
      umbrellaNumber: 8,
      phoneHash: phone8Hash,
    });

    const phone9 = '21955554444';
    const phone9Hash = crypto.createHash('sha256').update(phone9).digest('hex');
    await sqliteOperationsStorage.openComandaAtomic({
      kioskId: kioskAId,
      umbrellaNumber: 9,
      customerName: 'Beatriz Lima',
      customerPhone: phone9,
      securityCode: '2222',
      peopleCount: 3,
      limitMode: 'total',
      spendingLimit: 350,
      registeredDeviceId: 'dev_cliente_beatriz_9',
    });
    const client9Token = sessionService.createComandaToken({
      kioskId: kioskAId,
      umbrellaNumber: 9,
      phoneHash: phone9Hash,
    });

    const call8Res = await fetch(`${baseUrl}/comandas/call-attendant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${client8Token}`,
      },
      body: JSON.stringify({ kioskId: kioskAId, umbrellaNumber: 8 }),
    });
    assert.equal(call8Res.status, 201);
    const call8 = (await call8Res.json()).call;

    // Pequeno intervalo para garantir created_at estritamente crescente
    await new Promise((resolve) => setTimeout(resolve, 15));

    const call9Res = await fetch(`${baseUrl}/comandas/call-attendant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${client9Token}`,
      },
      body: JSON.stringify({ kioskId: kioskAId, umbrellaNumber: 9 }),
    });
    assert.equal(call9Res.status, 201);
    const call9 = (await call9Res.json()).call;

    // Renderização do modal com fila FIFO (1º habilitado, 2º bloqueado aguardando anterior)
    const fifoPollAtt1 = await (
      await fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${att1Token}` } })
    ).json();
    assert.equal(fifoPollAtt1.kiosk.pendingAttendantCalls.length, 2);
    assert.equal(fifoPollAtt1.kiosk.pendingAttendantCalls[0].id, call8.id, 'Mais antigo primeiro na fila');
    assert.equal(fifoPollAtt1.kiosk.pendingAttendantCalls[1].id, call9.id);

    const fifoModalHtml = renderToStaticMarkup(
      React.createElement(KioskAttendantCallAlertModal, {
        calls: fifoPollAtt1.kiosk.pendingAttendantCalls,
        onAcceptCall: () => {},
      })
    );
    assert.ok(fifoModalHtml.includes('Próximo da fila'), '1º chamado da fila recebe destaque');
    assert.ok(fifoModalHtml.includes('Aguardando chamado anterior'), '2º chamado fica aguardando na fila');
    assert.ok(
      fifoModalHtml.includes(`data-testid="attendant-call-accept-btn-${call9.id}" disabled=""`),
      'Botão do 2º chamado fica desabilitado na interface'
    );

    // Tentativa de furar fila via API (aceitar call9 antes de call8) deve falhar com 409 CALL_NOT_OLDEST_PENDING
    const skipFifoRes = await fetch(`${baseUrl}/kiosks/${kioskAId}/attendant-calls/${call9.id}/accept`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${att1Token}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(skipFifoRes.status, 409, 'Furar a fila FIFO deve retornar 409');
    const skipFifoBody = await skipFifoRes.json();
    assert.equal(skipFifoBody.reasonCode, 'CALL_NOT_OLDEST_PENDING');
    assert.equal(skipFifoBody.oldestPendingCallId, call8.id);

    // Tentativa de encerrar chamado ainda pendente antes do aceite retorna 409 CALL_NOT_ACCEPTED
    const closePendingRes = await fetch(`${baseUrl}/kiosks/${kioskAId}/attendant-calls/${call8.id}/close`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${att1Token}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(closePendingRes.status, 409, 'Não é permitido encerrar chamado ainda pendente');
    assert.equal((await closePendingRes.json()).reasonCode, 'CALL_NOT_ACCEPTED');

    // Concorrência no chamado mais antigo (call8): att1 vs att2 -> 200 e 409; forçando aqui via endpoint apenas att1 em seguida de call9
    // Primeiro testamos call8 sendo aceito exclusivamente por att1, e logo após att1 também aceita call9 sem encerrar call8
    const accept8Res = await fetch(`${baseUrl}/kiosks/${kioskAId}/attendant-calls/${call8.id}/accept`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${att1Token}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(accept8Res.status, 200, 'Atendente 1 aceita call8');

    const accept9Res = await fetch(`${baseUrl}/kiosks/${kioskAId}/attendant-calls/${call9.id}/accept`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${att1Token}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(
      accept9Res.status,
      200,
      'Mesmo atendente pode aceitar múltiplos chamados (call9) sem encerrar call8'
    );

    // Verifica lista de atendimentos em andamento: att1 vê seus chamados, att2 NÃO vê os de att1, proprietário vê todos
    const [inProgAtt1Poll, inProgAtt2Poll, inProgOwnerPoll] = await Promise.all([
      (await fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${att1Token}` } })).json(),
      (await fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${att2Token}` } })).json(),
      (await fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${ownerAToken}` } })).json(),
    ]);
    const att1InProgressIds = (inProgAtt1Poll.kiosk.inProgressAttendantCalls || []).map((c: any) => c.id);
    assert.ok(att1InProgressIds.includes(call8.id), 'call8 deve aparecer em andamento para att1');
    assert.ok(att1InProgressIds.includes(call9.id), 'call9 deve aparecer em andamento para att1');

    const att2InProgressIds = (inProgAtt2Poll.kiosk.inProgressAttendantCalls || []).map((c: any) => c.id);
    assert.ok(!att2InProgressIds.includes(call8.id), 'att2 não deve visualizar atendimentos de att1');
    assert.ok(!att2InProgressIds.includes(call9.id), 'att2 não deve visualizar atendimentos de att1');

    assert.ok(
      (inProgOwnerPoll.kiosk.inProgressAttendantCalls || []).some((c: any) => c.id === call8.id) &&
        (inProgOwnerPoll.kiosk.inProgressAttendantCalls || []).some((c: any) => c.id === call9.id),
      'Proprietário acompanha todos os atendimentos em andamento do quiosque'
    );

    // Renderização do card "Atendimentos em Andamento" no AppQuiosque
    const inProgressCardHtml = renderToStaticMarkup(
      React.createElement(KioskInProgressAttendantCallsCard, {
        calls: inProgAtt1Poll.kiosk.inProgressAttendantCalls,
        currentAttendantId: att1.id,
        currentRole: 'atendente',
        onCloseCall: () => {},
      })
    );
    assert.ok(inProgressCardHtml.includes('Atendimentos em Andamento'));
    assert.ok(inProgressCardHtml.includes('Carlos Oliveira'));
    assert.ok(inProgressCardHtml.includes('Guarda-sol 8'));
    assert.ok(inProgressCardHtml.includes('Beatriz Lima'));
    assert.ok(inProgressCardHtml.includes('Guarda-sol 9'));
    assert.ok(inProgressCardHtml.includes(`data-testid="attendant-call-close-btn-${call8.id}"`));
    assert.ok(inProgressCardHtml.includes(`data-testid="attendant-call-close-btn-${call9.id}"`));

    // Isolamento no encerramento: outro atendente (att2) e outro quiosque (ownerB) NÃO podem encerrar call8
    const otherAttCloseRes = await fetch(`${baseUrl}/kiosks/${kioskAId}/attendant-calls/${call8.id}/close`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${att2Token}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(otherAttCloseRes.status, 403, 'Outro atendente não pode encerrar chamado de colega (403)');
    assert.equal((await otherAttCloseRes.json()).reasonCode, 'CALL_FORBIDDEN_OTHER_ATTENDANT');

    const crossKioskCloseRes = await fetch(`${baseUrl}/kiosks/${kioskAId}/attendant-calls/${call8.id}/close`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerBToken}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(crossKioskCloseRes.status, 403, 'Operador de outro quiosque não pode encerrar chamado (403)');

    // Encerramento individual de call8 por att1: SOMENTE call8 muda para 'encerrado', call9 permanece 'aceito'
    const close8Res = await fetch(`${baseUrl}/kiosks/${kioskAId}/attendant-calls/${call8.id}/close`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${att1Token}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(close8Res.status, 200, 'Atendente responsável encerra apenas call8');
    const close8Body = await close8Res.json();
    assert.equal(close8Body.call.status, 'encerrado');
    assert.equal(close8Body.call.closedByAttendantId, att1.id);
    assert.equal(close8Body.call.closedByName, att1.name);
    assert.ok(Number(close8Body.call.closedAt) > 0);

    // Tentativa duplicada de encerrar call8 deve retornar 409 CALL_ALREADY_CLOSED
    const close8DupRes = await fetch(`${baseUrl}/kiosks/${kioskAId}/attendant-calls/${call8.id}/close`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${att1Token}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(close8DupRes.status, 409, 'Encerramento repetido deve retornar 409');
    assert.equal((await close8DupRes.json()).reasonCode, 'CALL_ALREADY_CLOSED');

    // Confirma que call9 continua em andamento sem alteração e call8 saiu da lista
    const afterClose8Poll = await (
      await fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${att1Token}` } })
    ).json();
    const remainingIds = (afterClose8Poll.kiosk.inProgressAttendantCalls || []).map((c: any) => c.id);
    assert.ok(!remainingIds.includes(call8.id), 'call8 encerrado deve sair da lista em andamento');
    assert.ok(remainingIds.includes(call9.id), 'call9 não selecionado deve permanecer intacto em andamento');

    // AppCliente do Guarda-sol 8 deixa de ver atendimento em andamento e volta a poder gerar novo chamado
    const myActive8AfterClose = await (
      await fetch(`${baseUrl}/comandas/my-active`, {
        headers: { Authorization: `Bearer ${client8Token}` },
      })
    ).json();
    assert.equal(
      myActive8AfterClose.activeComanda.attendantCall,
      null,
      'Após encerramento, /my-active não retorna mais o chamado encerrado como ativo'
    );

    const client8HtmlAfterClose = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: fullKioskA,
        kiosks: [fullKioskA],
        activeUmbrella: myActive8AfterClose.activeComanda.umbrella,
        currentDeviceId: 'dev_cliente_carlos_8',
        onUpdateUmbrella: () => {},
        onPlaceOrder: () => {},
        isRegistrationConfirmedByBackend: true,
        activeAttendantCall: myActive8AfterClose.activeComanda.attendantCall,
        onCallAttendant: async () => {},
      })
    );
    assert.ok(
      !client8HtmlAfterClose.includes('aceitou seu chamado.'),
      'Banner de atendimento aceito não deve aparecer no AppCliente após encerramento'
    );
    assert.ok(
      !client8HtmlAfterClose.includes('data-testid="client-call-attendant-btn" disabled=""'),
      'Botão Chamar atendente volta a ficar habilitado após encerramento'
    );

    // Guarda-sol 8 pode agora gerar um novo chamado normalmente
    const newCall8Res = await fetch(`${baseUrl}/comandas/call-attendant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${client8Token}`,
      },
      body: JSON.stringify({ kioskId: kioskAId, umbrellaNumber: 8 }),
    });
    assert.equal(newCall8Res.status, 201, 'Guarda-sol 8 pode criar novo chamado após encerramento do anterior');
    const newCall8 = (await newCall8Res.json()).call;
    assert.notEqual(newCall8.id, call8.id);

    // Proprietário/gerente também tem permissão para encerrar chamado aceito de atendente do mesmo quiosque
    const ownerClose9Res = await fetch(`${baseUrl}/kiosks/${kioskAId}/attendant-calls/${call9.id}/close`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerAToken}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(ownerClose9Res.status, 200, 'Proprietário/gerente pode encerrar atendimento do seu quiosque');

    // Ao liberar guarda-sol, tanto chamados 'pendente' quanto 'aceito' devem ser cancelados
    await fetch(`${baseUrl}/kiosks/${kioskAId}/attendant-calls/${newCall8.id}/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${att2Token}` },
      body: JSON.stringify({}),
    });
    await sqliteOperationsStorage.releaseUmbrella({ kioskId: kioskAId, umbrellaNumber: 8 });
    await sqliteOperationsStorage.releaseUmbrella({ kioskId: kioskAId, umbrellaNumber: 7 });

    const afterReleasesOwnerPoll = await (
      await fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${ownerAToken}` } })
    ).json();
    assert.equal(
      (afterReleasesOwnerPoll.kiosk.inProgressAttendantCalls || []).filter(
        (c: any) => c.umbrellaNumber === 8 || c.umbrellaNumber === 7
      ).length,
      0,
      'Liberação de guarda-sol deve cancelar também chamados já aceitos (em andamento)'
    );

    const nextClientPhone = '21977776666';
    const nextClientHash = crypto.createHash('sha256').update(nextClientPhone).digest('hex');
    await sqliteOperationsStorage.openComandaAtomic({
      kioskId: kioskAId,
      umbrellaNumber: 7,
      customerName: 'João Novo',
      customerPhone: nextClientPhone,
      securityCode: '9999',
      peopleCount: 1,
      limitMode: 'total',
      spendingLimit: 100,
      registeredDeviceId: 'dev_joao_7',
    });
    const nextClientToken = sessionService.createComandaToken({
      kioskId: kioskAId,
      umbrellaNumber: 7,
      phoneHash: nextClientHash,
    });
    const nextMyActive = await (
      await fetch(`${baseUrl}/comandas/my-active`, {
        headers: { Authorization: `Bearer ${nextClientToken}` },
      })
    ).json();
    assert.equal(
      nextMyActive.activeComanda.attendantCall,
      null,
      'Chamados da comanda anterior não podem vazar para o próximo cliente do guarda-sol'
    );
    console.log('✅ SUCESSO: Múltiplos chamados, FIFO, isolamento, encerramento e cancelamento validados.\n');

    // --------------------------------------------------------------------------
    // 7. VALIDAÇÃO POSTGRESQL (MIGRAÇÃO 016 + ÍNDICE + FIFO CONCORRENTE + ENCERRAMENTO)
    // --------------------------------------------------------------------------
    console.log('7. Testando Migração 016, índices e PostgresOperationsStorage em PGlite...');
    await runPendingMigrations(pgIsolated.pool);

    // Verifica que a Migração 016 foi registrada e o índice uq_attendant_calls_open_umbrella existe
    const mig016Row = await pgIsolated.pool.query(
      "SELECT version FROM schema_migrations WHERE version = '016_attendant_calls_lifecycle'"
    );
    assert.equal(mig016Row.rows.length, 1, 'Migração 016 registrada em schema_migrations');

    const pgIdxCheck = await pgIsolated.pool.query(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE tablename = 'attendant_calls'
         AND indexname IN ('uq_attendant_calls_open_umbrella', 'idx_attendant_calls_kiosk_in_progress')
       ORDER BY indexname`
    );
    assert.equal(
      pgIdxCheck.rows.length,
      2,
      'Índices uq_attendant_calls_open_umbrella e idx_attendant_calls_kiosk_in_progress devem existir'
    );
    const oldPendingIdx = await pgIsolated.pool.query(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'attendant_calls' AND indexname = 'uq_attendant_calls_pending_umbrella'"
    );
    assert.equal(oldPendingIdx.rows.length, 0, 'Índice antigo uq_attendant_calls_pending_umbrella deve ter sido substituído');

    const pgStorage = new PostgresOperationsStorage(pgIsolated.pool);

    const pgKioskId = `kiosk_pg_call_${Date.now()}`;
    await pgStorage.createKiosk({
      id: pgKioskId,
      code: 'PG-CALL-01',
      name: 'Quiosque PG Teste',
      legalName: 'Quiosque PG Teste LTDA',
      documentNumber: '44.555.666/0001-77',
      beach: 'Barra da Tijuca',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 98888-9999',
      totalUmbrellas: 10,
      managerPin: '1234',
    } as any);

    await pgStorage.openComandaAtomic({
      kioskId: pgKioskId,
      umbrellaNumber: 3,
      customerName: 'Fernanda PG',
      customerPhone: '21912345678',
      securityCode: '2233',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 250,
      registeredDeviceId: 'dev_pg_fernanda_3',
    });
    await pgStorage.openComandaAtomic({
      kioskId: pgKioskId,
      umbrellaNumber: 4,
      customerName: 'Rafael PG',
      customerPhone: '21912340000',
      securityCode: '4455',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 250,
      registeredDeviceId: 'dev_pg_rafael_4',
    });

    const pgPhoneHash3 = crypto.createHash('sha256').update('21912345678').digest('hex');
    const pgPhoneHash4 = crypto.createHash('sha256').update('21912340000').digest('hex');

    const [pgCall3a, pgCall3b] = await Promise.all([
      pgStorage.createAttendantCall({
        kioskId: pgKioskId,
        umbrellaNumber: 3,
        phoneHash: pgPhoneHash3,
      }),
      pgStorage.createAttendantCall({
        kioskId: pgKioskId,
        umbrellaNumber: 3,
        phoneHash: pgPhoneHash3,
      }),
    ]);
    assert.equal(pgCall3a.call.id, pgCall3b.call.id, 'PostgreSQL deve retornar o mesmo chamado único em criação concorrente');
    assert.equal(pgCall3a.alreadyPending !== pgCall3b.alreadyPending, true, 'Exatamente 1 criação nova e 1 alreadyPending');

    await new Promise((resolve) => setTimeout(resolve, 15));
    const pgCall4 = await pgStorage.createAttendantCall({
      kioskId: pgKioskId,
      umbrellaNumber: 4,
      phoneHash: pgPhoneHash4,
    });

    // Tentar aceitar pgCall4 fora de ordem enquanto pgCall3 ainda está pendente -> 409 CALL_NOT_OLDEST_PENDING
    const pgOutOfOrder = await pgStorage.acceptAttendantCall({
      kioskId: pgKioskId,
      callId: pgCall4.call.id,
      attendantId: 'att_pg_1',
      attendantName: 'Thiago PG',
    });
    assert.equal(pgOutOfOrder.statusCode, 409);
    assert.equal(pgOutOfOrder.reasonCode, 'CALL_NOT_OLDEST_PENDING');
    assert.equal(pgOutOfOrder.oldestPendingCallId, pgCall3a.call.id);

    // Aceite concorrente no chamado mais antigo (pgCall3a)
    const [pgAcc1, pgAcc2] = await Promise.all([
      pgStorage.acceptAttendantCall({
        kioskId: pgKioskId,
        callId: pgCall3a.call.id,
        attendantId: 'att_pg_1',
        attendantName: 'Thiago PG',
      }),
      pgStorage.acceptAttendantCall({
        kioskId: pgKioskId,
        callId: pgCall3a.call.id,
        attendantId: 'att_pg_2',
        attendantName: 'Beatriz PG',
      }),
    ]);
    const pgAcceptStatuses = [pgAcc1.statusCode, pgAcc2.statusCode].sort((a, b) => a - b);
    assert.deepEqual(pgAcceptStatuses, [200, 409], 'Aceite concorrente no PostgreSQL garante exclusividade atômica');

    // Novo chamado no guarda-sol 3 deve ser bloqueado enquanto pgCall3a estiver 'aceito'
    const pgBlockedWhileAceito = await pgStorage.createAttendantCall({
      kioskId: pgKioskId,
      umbrellaNumber: 3,
      phoneHash: pgPhoneHash3,
    });
    assert.equal(pgBlockedWhileAceito.alreadyInProgress, true);
    assert.equal(pgBlockedWhileAceito.call.id, pgCall3a.call.id);

    // Mesmo atendente vencedor pode aceitar também o próximo da fila (pgCall4)
    const pgWinnerId = pgAcc1.statusCode === 200 ? 'att_pg_1' : 'att_pg_2';
    const pgWinnerName = pgAcc1.statusCode === 200 ? 'Thiago PG' : 'Beatriz PG';
    const pgOtherId = pgAcc1.statusCode === 200 ? 'att_pg_2' : 'att_pg_1';

    const pgAcc4 = await pgStorage.acceptAttendantCall({
      kioskId: pgKioskId,
      callId: pgCall4.call.id,
      attendantId: pgWinnerId,
      attendantName: pgWinnerName,
    });
    assert.equal(pgAcc4.statusCode, 200, 'Mesmo atendente aceita múltiplos chamados no PostgreSQL');

    const pgPendingAfter = await pgStorage.getPendingAttendantCalls(pgKioskId);
    assert.equal(pgPendingAfter.length, 0, 'Nenhum chamado pendente restante após aceites');

    const pgInProgress = await pgStorage.getInProgressAttendantCalls(pgKioskId);
    assert.equal(pgInProgress.length, 2, 'Dois chamados em andamento no PostgreSQL');

    // Outro atendente sem override não pode encerrar chamado no PostgreSQL
    const pgForbiddenClose = await pgStorage.closeAttendantCall({
      kioskId: pgKioskId,
      callId: pgCall3a.call.id,
      closedByAttendantId: pgOtherId,
      closedByName: 'Colega PG',
      allowManagerOverride: false,
    });
    assert.equal(pgForbiddenClose.statusCode, 403);
    assert.equal(pgForbiddenClose.reasonCode, 'CALL_FORBIDDEN_OTHER_ATTENDANT');

    // Encerramento individual de pgCall3a pelo responsável deixa pgCall4 intacto
    const pgClosed3 = await pgStorage.closeAttendantCall({
      kioskId: pgKioskId,
      callId: pgCall3a.call.id,
      closedByAttendantId: pgWinnerId,
      closedByName: pgWinnerName,
    });
    assert.equal(pgClosed3.statusCode, 200);
    assert.equal(pgClosed3.call?.status, 'encerrado');

    const pgInProgressAfterClose = await pgStorage.getInProgressAttendantCalls(pgKioskId);
    assert.equal(pgInProgressAfterClose.length, 1);
    assert.equal(pgInProgressAfterClose[0].id, pgCall4.call.id, 'pgCall4 segue em andamento');

    const pgUmbrella3 = await pgStorage.getUmbrella(pgKioskId, 3);
    const pgActiveCall3AfterClose = await pgStorage.getActiveComandaAttendantCall({
      kioskId: pgKioskId,
      umbrellaNumber: 3,
      activeSaleId: pgUmbrella3?.activeSaleId || null,
      phoneHash: pgPhoneHash3,
    });
    assert.equal(pgActiveCall3AfterClose, null, 'getActiveComandaAttendantCall retorna null após encerramento no PG');

    const pgNewCall3 = await pgStorage.createAttendantCall({
      kioskId: pgKioskId,
      umbrellaNumber: 3,
      phoneHash: pgPhoneHash3,
    });
    assert.equal(pgNewCall3.alreadyPending, false);
    assert.equal(pgNewCall3.alreadyInProgress, false);
    assert.notEqual(pgNewCall3.call.id, pgCall3a.call.id, 'Guarda-sol 3 cria novo chamado no PG após encerramento');
    console.log('✅ SUCESSO: PostgreSQL + Migração 016 + FIFO + Encerramento individual validados!\n');

    // --------------------------------------------------------------------------
    // 8. UI DO BOTÃO "ENCERRAR CHAMADO": ORDENAÇÃO, MÚLTIPLAS TELAS, PERMISSÕES E SYNC
    // --------------------------------------------------------------------------
    console.log('8. Validando visibilidade do botão Encerrar chamado (telas, ordenação, permissões e sync)...');

    const nowTs = Date.now();
    const callOlder = {
      id: 'call_ui_older',
      kioskId: kioskAId,
      umbrellaNumber: 4,
      customerName: 'Cliente Antigo',
      status: 'aceito' as const,
      createdAt: nowTs - 60_000,
      acceptedAt: nowTs - 50_000,
      acceptedByAttendantId: att1.id,
      acceptedByName: att1.name,
    };
    const callMiddle = {
      id: 'call_ui_middle',
      kioskId: kioskAId,
      umbrellaNumber: 5,
      customerName: 'Cliente Intermediário',
      status: 'aceito' as const,
      createdAt: nowTs - 40_000,
      acceptedAt: nowTs - 30_000,
      acceptedByAttendantId: att2.id,
      acceptedByName: att2.name,
    };
    const callNewest = {
      id: 'call_ui_newest',
      kioskId: kioskAId,
      umbrellaNumber: 6,
      customerName: 'Cliente Recém Aceito',
      status: 'aceito' as const,
      createdAt: nowTs - 20_000,
      acceptedAt: nowTs - 5_000,
      acceptedByAttendantId: att1.id,
      acceptedByName: att1.name,
    };

    // 8A. Ordenação mais recente primeiro, remoção de no-scrollbar e indicador claro com >2 chamados
    const sortedCardAtt1Html = renderToStaticMarkup(
      React.createElement(KioskInProgressAttendantCallsCard, {
        calls: [callOlder, callMiddle, callNewest],
        currentAttendantId: att1.id,
        currentRole: 'atendente',
        onCloseCall: () => {},
      })
    );
    const idxNewest = sortedCardAtt1Html.indexOf(`data-testid="in-progress-call-item-${callNewest.id}"`);
    const idxMiddle = sortedCardAtt1Html.indexOf(`data-testid="in-progress-call-item-${callMiddle.id}"`);
    const idxOlder = sortedCardAtt1Html.indexOf(`data-testid="in-progress-call-item-${callOlder.id}"`);
    assert.ok(idxNewest >= 0 && idxMiddle > idxNewest && idxOlder > idxMiddle, 'Mais recente deve aparecer primeiro');
    assert.ok(!sortedCardAtt1Html.includes('no-scrollbar'), 'Lista não deve ocultar barra de rolagem com no-scrollbar');
    assert.ok(
      sortedCardAtt1Html.includes('data-testid="in-progress-calls-scroll-indicator"'),
      'Indicador claro de rolagem deve aparecer quando houver mais de 2 atendimentos'
    );

    // Permissões preservadas no card: atendente vê botão só nos seus chamados; gerente/proprietário vê em todos
    assert.ok(sortedCardAtt1Html.includes(`data-testid="attendant-call-close-btn-${callNewest.id}"`));
    assert.ok(sortedCardAtt1Html.includes(`data-testid="attendant-call-close-btn-${callOlder.id}"`));
    assert.ok(
      !sortedCardAtt1Html.includes(`data-testid="attendant-call-close-btn-${callMiddle.id}"`),
      'Atendente não deve ver botão Encerrar chamado no atendimento de outro colega'
    );

    for (const managerRole of ['gerente', 'proprietario'] as const) {
      const managerCardHtml = renderToStaticMarkup(
        React.createElement(KioskInProgressAttendantCallsCard, {
          calls: [callOlder, callMiddle, callNewest],
          currentAttendantId: 'manager_id_99',
          currentRole: managerRole,
          onCloseCall: () => {},
        })
      );
      assert.ok(managerCardHtml.includes(`data-testid="attendant-call-close-btn-${callNewest.id}"`));
      assert.ok(managerCardHtml.includes(`data-testid="attendant-call-close-btn-${callMiddle.id}"`));
      assert.ok(managerCardHtml.includes(`data-testid="attendant-call-close-btn-${callOlder.id}"`));
    }

    // 8B. Visibilidade em Painel (sem duplicação), Comandas, Detalhes da Comanda, Pedidos e Fechamentos
    const localMap = new Map<string, string>();
    const sessionMap = new Map<string, string>();
    const makeStore = (m: Map<string, string>) => ({
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => { m.set(k, v); },
      removeItem: (k: string) => { m.delete(k); },
      clear: () => { m.clear(); },
      key: (i: number) => Array.from(m.keys())[i] ?? null,
      get length() { return m.size; },
    });
    const prevLocalStorage = (globalThis as any).localStorage;
    const prevSessionStorage = (globalThis as any).sessionStorage;
    const prevWindow = (globalThis as any).window;
    const lsMock = makeStore(localMap);
    const ssMock = makeStore(sessionMap);
    (globalThis as any).localStorage = lsMock;
    (globalThis as any).sessionStorage = ssMock;
    (globalThis as any).window = {
      location: { origin: `http://127.0.0.1:${port}`, search: '?app=quiosque', pathname: '/', href: `http://127.0.0.1:${port}/?app=quiosque` },
      navigator: { userAgent: 'Mozilla/5.0' },
      innerWidth: 390,
      localStorage: lsMock,
      sessionStorage: ssMock,
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    try {
      const fetchedKiosk = (
        await (await fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${att1Token}` } })).json()
      ).kiosk;
      const fullUmbrellasList = Array.from({ length: fetchedKiosk.totalUmbrellas || 20 }, (_, i) => {
        const num = i + 1;
        return (
          (fetchedKiosk.umbrellas || []).find((u: any) => u.umbrellaNumber === num) || {
            umbrellaNumber: num,
            qrCodeHash: `QR-${num}`,
            status: 'Livre' as const,
            customerName: '',
            customerPhone: '',
            securityCode: '',
          }
        );
      });
      const kioskForUi = {
        ...fetchedKiosk,
        umbrellas: fullUmbrellasList,
        inProgressAttendantCalls: [callOlder, callNewest],
        pendingAttendantCalls: [],
      };

      // Sem token + enforceOperatorAuth -> gate de autenticação bloqueia e não renderiza seção
      operationsApiClient.clearOperatorToken(kioskAId, { expired: false });
      const unauthHtml = renderToStaticMarkup(
        React.createElement(AppPraiaPayQuiosque, {
          kiosks: [kioskForUi],
          activeKiosk: kioskForUi,
          onSelectKiosk: () => {},
          onConfirmUmbrella: () => {},
          onAcceptOrder: () => {},
          onDeliverOrder: async () => ({ success: false }),
          onToggleMenuStock: () => {},
          enforceOperatorAuth: true,
          onCloseAttendantCall: async () => {},
        })
      );
      assert.ok(unauthHtml.includes('data-testid="operator-auth-gate"'));
      assert.ok(!unauthHtml.includes('data-testid="kiosk-in-progress-calls-section"'));

      // Autentica atendente 1 no operationsApiClient para validar renderização autenticada em todas as 5 telas
      operationsApiClient.setOperatorToken(kioskAId, att1Token);
      operationsApiClient.setOperatorSessionMeta(kioskAId, {
        kioskId: kioskAId,
        operatorId: att1.id,
        attendantId: att1.id,
        operatorName: att1.name,
        role: 'atendente',
        authType: 'attendant_pin',
        mustChangePassword: false,
        mustChangePin: false,
      });

      const visibleScreens: KioskScreenState[] = [
        'painel',
        'comandas',
        'detalhes_comanda',
        'pedidos',
        'fechamentos',
      ];
      for (const screen of visibleScreens) {
        const screenHtml = renderToStaticMarkup(
          React.createElement(MobileKiosksOperator, {
            kiosks: [kioskForUi],
            activeKiosk: kioskForUi,
            onSelectKiosk: () => {},
            onConfirmUmbrella: () => {},
            onAcceptOrder: () => {},
            onDeliverOrder: () => {},
            initialScreen: screen,
            enforceOperatorAuth: true,
            inProgressAttendantCalls: kioskForUi.inProgressAttendantCalls,
            onCloseAttendantCall: async () => {},
          })
        );
        const sectionMatches = screenHtml.match(/data-testid="kiosk-in-progress-calls-section"/g) ?? [];
        assert.equal(
          sectionMatches.length,
          1,
          `Tela '${screen}' deve renderizar KioskInProgressAttendantCallsCard exatamente 1 vez (sem duplicação)`
        );
        assert.ok(
          screenHtml.includes(`data-testid="attendant-call-close-btn-${callNewest.id}"`) &&
            screenHtml.includes('Encerrar chamado'),
          `Botão Encerrar chamado deve estar visível na tela '${screen}'`
        );
      }

      const hiddenScreens: KioskScreenState[] = ['configuracoes', 'qr_codes', 'staff_management', 'fechamento_diario'];
      for (const screen of hiddenScreens) {
        const screenHtml = renderToStaticMarkup(
          React.createElement(MobileKiosksOperator, {
            kiosks: [kioskForUi],
            activeKiosk: kioskForUi,
            onSelectKiosk: () => {},
            onConfirmUmbrella: () => {},
            onAcceptOrder: () => {},
            onDeliverOrder: () => {},
            initialScreen: screen,
            enforceOperatorAuth: true,
            inProgressAttendantCalls: kioskForUi.inProgressAttendantCalls,
            onCloseAttendantCall: async () => {},
          })
        );
        assert.ok(
          !screenHtml.includes('data-testid="kiosk-in-progress-calls-section"'),
          `Tela não operacional '${screen}' não deve renderizar KioskInProgressAttendantCallsCard`
        );
      }
      operationsApiClient.clearOperatorToken(kioskAId, { expired: false });

      // 8C. Preservação de pendingAttendantCalls e inProgressAttendantCalls em syncKiosksFromServer e refreshActiveKiosk
      const existingKioskWithCalls = {
        ...kioskForUi,
        pendingAttendantCalls: [{ ...callOlder, id: 'pending_keep_1', status: 'pendente' as const }],
        inProgressAttendantCalls: [callNewest],
      };

      // Payload público de GET /api/kiosks omite pendingAttendantCalls / inProgressAttendantCalls
      const publicListPayloadItem = {
        id: kioskForUi.id,
        code: kioskForUi.code,
        name: kioskForUi.name,
        legalName: kioskForUi.legalName,
        documentNumber: kioskForUi.documentNumber,
        beach: kioskForUi.beach,
        city: kioskForUi.city,
        state: kioskForUi.state,
        phone: kioskForUi.phone,
        totalUmbrellas: kioskForUi.totalUmbrellas,
        menu: kioskForUi.menu,
        umbrellas: [],
        orders: [],
      } as any;

      const reconciledList = reconcileKiosksWithServerList({
        backendKiosks: [publicListPayloadItem],
        currentActiveKioskId: kioskForUi.id,
      });
      const syncedPreserved = mergeKioskListEntry(
        existingKioskWithCalls,
        reconciledList.kiosks[0],
        publicListPayloadItem
      );
      assert.equal(syncedPreserved.pendingAttendantCalls?.length, 1, 'syncKiosksFromServer preserva pendingAttendantCalls quando ausente');
      assert.equal(syncedPreserved.inProgressAttendantCalls?.length, 1, 'syncKiosksFromServer preserva inProgressAttendantCalls quando ausente');

      // Quando GET /api/kiosks traz arrays vazios válidos, deve substituir pelos arrays vazios
      const listWithEmptyCalls = { ...publicListPayloadItem, pendingAttendantCalls: [], inProgressAttendantCalls: [] };
      const syncedReplacedEmpty = mergeKioskListEntry(
        existingKioskWithCalls,
        reconcileKiosksWithServerList({ backendKiosks: [listWithEmptyCalls], currentActiveKioskId: kioskForUi.id }).kiosks[0],
        listWithEmptyCalls
      );
      assert.deepEqual(syncedReplacedEmpty.pendingAttendantCalls, []);
      assert.deepEqual(syncedReplacedEmpty.inProgressAttendantCalls, []);

      // refreshActiveKiosk: payload sem os arrays preserva existentes
      const partialRefreshPayload = { ...kioskForUi } as any;
      delete partialRefreshPayload.pendingAttendantCalls;
      delete partialRefreshPayload.inProgressAttendantCalls;
      const refreshedPreserved = mergeRefreshedKioskEntry(existingKioskWithCalls, partialRefreshPayload, 'dev_test');
      assert.equal(refreshedPreserved.pendingAttendantCalls?.length, 1, 'refreshActiveKiosk preserva pendingAttendantCalls quando ausente');
      assert.equal(refreshedPreserved.inProgressAttendantCalls?.length, 1, 'refreshActiveKiosk preserva inProgressAttendantCalls quando ausente');

      // refreshActiveKiosk: payload com arrays vazios válidos [] substitui corretamente
      const emptyCallsRefreshPayload = { ...kioskForUi, pendingAttendantCalls: [], inProgressAttendantCalls: [] };
      const refreshedReplacedEmpty = mergeRefreshedKioskEntry(existingKioskWithCalls, emptyCallsRefreshPayload, 'dev_test');
      assert.deepEqual(refreshedReplacedEmpty.pendingAttendantCalls, []);
      assert.deepEqual(refreshedReplacedEmpty.inProgressAttendantCalls, []);
    } finally {
      (globalThis as any).localStorage = prevLocalStorage;
      (globalThis as any).sessionStorage = prevSessionStorage;
      (globalThis as any).window = prevWindow;
    }

    console.log('✅ SUCESSO: Ordenação, visibilidade em todas as telas, permissões e preservação no sync validados!\n');

    // =========================================================================
    // 9. MÓDULO ATENDIMENTO + CONTROLE MONOTÔNICO DE POLLING (ATENDIMENTO UI & SYNC)
    // =========================================================================
    console.log('9️⃣ Validando Módulo Atendimento (FIFO, Permissões, Modal não bloqueante e Race Condition GET)...');

    const atendimentoPrevLs = (globalThis as any).localStorage;
    const atendimentoPrevSs = (globalThis as any).sessionStorage;
    const atendimentoPrevWindow = (globalThis as any).window;
    const atendimentoLocalMap = new Map<string, string>();
    const atendimentoSessionMap = new Map<string, string>();
    const makeTestStore = (backing: Map<string, string>) => ({
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => void backing.set(k, String(v)),
      removeItem: (k: string) => void backing.delete(k),
      clear: () => void backing.clear(),
    });
    const atLs = makeTestStore(atendimentoLocalMap);
    const atSs = makeTestStore(atendimentoSessionMap);
    (globalThis as any).localStorage = atLs;
    (globalThis as any).sessionStorage = atSs;
    (globalThis as any).window = {
      location: { origin: `http://127.0.0.1:${port}`, search: '?app=quiosque', pathname: '/', href: `http://127.0.0.1:${port}/?app=quiosque` },
      navigator: { userAgent: 'Mozilla/5.0' },
      innerWidth: 390,
      localStorage: atLs,
      sessionStorage: atSs,
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    try {
      const kioskSnapshot = (
        await (await fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${att1Token}` } })).json()
      ).kiosk;
      const fullUmbrellas = Array.from({ length: kioskSnapshot.totalUmbrellas || 20 }, (_, i) => {
        const num = i + 1;
        return (
          (kioskSnapshot.umbrellas || []).find((u: any) => u.umbrellaNumber === num) || {
            umbrellaNumber: num,
            qrCodeHash: `QR-${num}`,
            status: 'Livre' as const,
            customerName: '',
            customerPhone: '',
            securityCode: '',
          }
        );
      });

      const pendingOldest = {
        id: 'call_pending_fifo_1',
        kioskId: kioskAId,
        umbrellaNumber: 4,
        customerName: 'Cliente FIFO Primeiro',
        status: 'pendente' as const,
        createdAt: 1000,
      };
      const pendingNewer = {
        id: 'call_pending_fifo_2',
        kioskId: kioskAId,
        umbrellaNumber: 7,
        customerName: 'Cliente FIFO Segundo',
        status: 'pendente' as const,
        createdAt: 2000,
      };
      const inProgressAtt1 = {
        id: 'call_prog_att1',
        kioskId: kioskAId,
        umbrellaNumber: 12,
        customerName: 'Cliente Atendente 1',
        status: 'aceito' as const,
        acceptedByAttendantId: att1.id,
        acceptedByName: att1.name,
        createdAt: 3000,
        acceptedAt: 4000,
      };
      const inProgressAtt2 = {
        id: 'call_prog_att2',
        kioskId: kioskAId,
        umbrellaNumber: 15,
        customerName: 'Cliente Atendente 2',
        status: 'aceito' as const,
        acceptedByAttendantId: att2.id,
        acceptedByName: att2.name,
        createdAt: 3500,
        acceptedAt: 4500,
      };

      const uiKiosk = {
        ...kioskSnapshot,
        umbrellas: fullUmbrellas,
        pendingAttendantCalls: [pendingNewer, pendingOldest],
        inProgressAttendantCalls: [inProgressAtt1, inProgressAtt2],
      };

      // 9A. KioskAtendimentoScreen exibe ambas as listas (CHAMADOS PENDENTES FIFO + EM ATENDIMENTO) e respeita permissões
      const attScreenHtmlAsAtt1 = renderToStaticMarkup(
        React.createElement(KioskAtendimentoScreen, {
          activeKiosk: uiKiosk,
          pendingCalls: uiKiosk.pendingAttendantCalls,
          inProgressCalls: uiKiosk.inProgressAttendantCalls,
          currentAttendantId: att1.id,
          currentRole: 'atendente',
          onAcceptCall: () => {},
          onCloseCall: () => {},
          onBack: () => {},
        })
      );
      assert.ok(attScreenHtmlAsAtt1.includes('data-testid="kiosk-atendimento-screen"'));
      assert.ok(attScreenHtmlAsAtt1.includes('data-testid="atendimento-pending-section"'));
      assert.ok(attScreenHtmlAsAtt1.includes('data-testid="atendimento-in-progress-section"'));
      assert.ok(attScreenHtmlAsAtt1.includes('Chamados Pendentes'));
      assert.ok(attScreenHtmlAsAtt1.includes('Em Atendimento'));

      // FIFO na tela Atendimento: o mais antigo aparece antes do mais novo e SOMENTE ele tem Aceitar habilitado
      const idxFifo1 = attScreenHtmlAsAtt1.indexOf(`data-testid="atendimento-pending-item-${pendingOldest.id}"`);
      const idxFifo2 = attScreenHtmlAsAtt1.indexOf(`data-testid="atendimento-pending-item-${pendingNewer.id}"`);
      assert.ok(idxFifo1 !== -1 && idxFifo2 !== -1 && idxFifo1 < idxFifo2, 'Chamado mais antigo deve vir primeiro na fila FIFO');
      assert.ok(attScreenHtmlAsAtt1.includes('Próximo da fila'));
      const btn1Match = attScreenHtmlAsAtt1.match(
        new RegExp(`<button[^>]*data-testid="attendant-call-accept-btn-${pendingOldest.id}"[^>]*>`)
      );
      const btn2Match = attScreenHtmlAsAtt1.match(
        new RegExp(`<button[^>]*data-testid="attendant-call-accept-btn-${pendingNewer.id}"[^>]*>`)
      );
      const hasDisabledAttr = (tag: string) => /\sdisabled(?:=""|(?=\s|>))/i.test(tag);
      assert.ok(btn1Match && !hasDisabledAttr(btn1Match[0]), 'Primeiro chamado FIFO deve ter botão Aceitar habilitado');
      assert.ok(btn2Match && hasDisabledAttr(btn2Match[0]), 'Segundo chamado FIFO deve estar desabilitado até aceitar o primeiro');
      assert.ok(attScreenHtmlAsAtt1.includes('Aguardando chamado anterior'));

      // Dados obrigatórios em Em Atendimento: guarda-sol, cliente e atendente responsável
      assert.ok(attScreenHtmlAsAtt1.includes('Guarda-sol 12') && attScreenHtmlAsAtt1.includes('Cliente Atendente 1'));
      assert.ok(attScreenHtmlAsAtt1.includes(`Atendente: ${att1.name}`));

      // Permissões: atendente 1 encerra apenas seu próprio chamado; não encerra o de atendente 2
      assert.ok(attScreenHtmlAsAtt1.includes(`data-testid="attendant-call-close-btn-${inProgressAtt1.id}"`));
      assert.ok(!attScreenHtmlAsAtt1.includes(`data-testid="attendant-call-close-btn-${inProgressAtt2.id}"`));

      // Gerente e proprietário encerram todos os chamados
      for (const elevatedRole of ['gerente', 'proprietario'] as const) {
        const elevatedHtml = renderToStaticMarkup(
          React.createElement(KioskAtendimentoScreen, {
            activeKiosk: uiKiosk,
            pendingCalls: uiKiosk.pendingAttendantCalls,
            inProgressCalls: uiKiosk.inProgressAttendantCalls,
            currentAttendantId: elevatedRole === 'gerente' ? 'mgr_other' : 'owner_other',
            currentRole: elevatedRole,
            onAcceptCall: () => {},
            onCloseCall: () => {},
            onBack: () => {},
          })
        );
        assert.ok(
          elevatedHtml.includes(`data-testid="attendant-call-close-btn-${inProgressAtt1.id}"`) &&
            elevatedHtml.includes(`data-testid="attendant-call-close-btn-${inProgressAtt2.id}"`),
          `Cargo '${elevatedRole}' deve poder encerrar qualquer chamado`
        );
      }

      // 9B. Painel (KioskDashboardScreen) possui acesso ao módulo Atendimento com contadores
      const dashHtml = renderToStaticMarkup(
        React.createElement(KioskDashboardScreen, {
          activeKiosk: uiKiosk,
          onNavigate: () => {},
          onSelectUmbrella: () => {},
          pendingAttendantCallsCount: uiKiosk.pendingAttendantCalls.length,
          inProgressAttendantCallsCount: uiKiosk.inProgressAttendantCalls.length,
        })
      );
      assert.ok(dashHtml.includes('data-testid="kiosk-atendimento-btn"'));
      assert.ok(dashHtml.includes('Atendimento'));
      assert.ok(dashHtml.includes('2 pendentes'));
      assert.ok(dashHtml.includes('2 em atendimento'));

      // 9C. Modal de alerta NUNCA bloqueia a tela Atendimento e expõe opções de minimizar / ir para Atendimento
      operationsApiClient.setOperatorToken(kioskAId, att1Token);
      operationsApiClient.setOperatorSessionMeta(kioskAId, {
        kioskId: kioskAId,
        operatorId: att1.id,
        attendantId: att1.id,
        operatorName: att1.name,
        role: 'atendente',
        authType: 'attendant_pin',
        mustChangePassword: false,
        mustChangePin: false,
      });

      // Sessão deve persistir também em localStorage além de sessionStorage
      const savedSessionMeta = operationsApiClient.getOperatorSessionMeta(kioskAId);
      assert.equal(savedSessionMeta?.attendantId, att1.id);
      assert.ok(
        atendimentoLocalMap.get(`praiapay_op_meta_${kioskAId}`),
        'Metadados da sessão do operador devem ficar salvos em localStorage para sobreviver recarregamento'
      );

      const appAtendimentoHtml = renderToStaticMarkup(
        React.createElement(AppPraiaPayQuiosque, {
          kiosks: [uiKiosk],
          activeKiosk: uiKiosk,
          onSelectKiosk: () => {},
          onConfirmUmbrella: () => {},
          onAcceptOrder: () => {},
          onDeliverOrder: async () => ({ success: false }),
          onToggleMenuStock: () => {},
          initialScreen: 'atendimento',
          enforceOperatorAuth: true,
          pendingAttendantCalls: uiKiosk.pendingAttendantCalls,
          inProgressAttendantCalls: uiKiosk.inProgressAttendantCalls,
          onAcceptAttendantCall: async () => true,
          onCloseAttendantCall: async () => {},
        })
      );
      assert.ok(appAtendimentoHtml.includes('data-testid="kiosk-atendimento-screen"'));
      assert.ok(
        !appAtendimentoHtml.includes('data-testid="kiosk-attendant-call-modal"'),
        'KioskAttendantCallAlertModal não pode bloquear nem cobrir a tela Atendimento'
      );
      assert.ok(
        !appAtendimentoHtml.includes('data-testid="kiosk-in-progress-calls-section"'),
        'Tela Atendimento não deve duplicar o banner superior KioskInProgressAttendantCallsCard'
      );

      // Modal renderizado fora da tela Atendimento tem botões de minimizar e ir para Atendimento
      const modalWithActionsHtml = renderToStaticMarkup(
        React.createElement(KioskAttendantCallAlertModal, {
          calls: [pendingOldest],
          onAcceptCall: () => {},
          onMinimize: () => {},
          onOpenAtendimento: () => {},
        })
      );
      assert.ok(modalWithActionsHtml.includes('data-testid="kiosk-attendant-call-modal"'));
      assert.ok(modalWithActionsHtml.includes('data-testid="attendant-call-modal-minimize-btn"'));
      assert.ok(modalWithActionsHtml.includes('data-testid="attendant-call-modal-open-atendimento-btn"'));

      // Acesso ao módulo Atendimento preservado ao navegar por outras telas (comandas, pedidos, configurações, etc.)
      const secondaryScreensWithShortcut: KioskScreenState[] = [
        'comandas',
        'pedidos',
        'fechamentos',
        'configuracoes',
        'qr_codes',
      ];
      for (const secScreen of secondaryScreensWithShortcut) {
        const secHtml = renderToStaticMarkup(
          React.createElement(MobileKiosksOperator, {
            kiosks: [uiKiosk],
            activeKiosk: uiKiosk,
            onSelectKiosk: () => {},
            onConfirmUmbrella: () => {},
            onAcceptOrder: () => {},
            onDeliverOrder: () => {},
            initialScreen: secScreen,
            enforceOperatorAuth: true,
            pendingAttendantCalls: uiKiosk.pendingAttendantCalls,
            inProgressAttendantCalls: uiKiosk.inProgressAttendantCalls,
            onAcceptAttendantCall: async () => true,
            onCloseAttendantCall: async () => {},
          })
        );
        assert.ok(
          secHtml.includes('data-testid="kiosk-nav-atendimento-shortcut"'),
          `Atalho persistente para Atendimento deve continuar acessível na tela '${secScreen}'`
        );
      }

      // 9D. Encerramento individual no backend + atualização da lista em Atendimento (sem afetar demais)
      const phone16 = '21990001616';
      const phone17 = '21990001717';
      await sqliteOperationsStorage.openComandaAtomic({
        kioskId: kioskAId,
        umbrellaNumber: 16,
        customerName: 'Cliente 16',
        customerPhone: phone16,
        securityCode: '1616',
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 200,
        registeredDeviceId: 'dev_u16',
      });
      await sqliteOperationsStorage.openComandaAtomic({
        kioskId: kioskAId,
        umbrellaNumber: 17,
        customerName: 'Cliente 17',
        customerPhone: phone17,
        securityCode: '1717',
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 200,
        registeredDeviceId: 'dev_u17',
      });
      const tok16 = sessionService.createComandaToken({
        kioskId: kioskAId,
        umbrellaNumber: 16,
        phoneHash: crypto.createHash('sha256').update(phone16).digest('hex'),
      });
      const tok17 = sessionService.createComandaToken({
        kioskId: kioskAId,
        umbrellaNumber: 17,
        phoneHash: crypto.createHash('sha256').update(phone17).digest('hex'),
      });

      const call16Res = await fetch(`${baseUrl}/comandas/call-attendant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok16}` },
        body: JSON.stringify({}),
      });
      assert.equal(call16Res.status, 201);
      const call16 = (await call16Res.json()).call;

      const call17Res = await fetch(`${baseUrl}/comandas/call-attendant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok17}` },
        body: JSON.stringify({}),
      });
      assert.equal(call17Res.status, 201);
      const call17 = (await call17Res.json()).call;

      // FIFO: tentar aceitar call17 antes de call16 falha com 409 CALL_NOT_OLDEST_PENDING
      const outOfOrderAcceptRes = await fetch(
        `${baseUrl}/kiosks/${kioskAId}/attendant-calls/${call17.id}/accept`,
        { method: 'POST', headers: { Authorization: `Bearer ${att1Token}` } }
      );
      assert.equal(outOfOrderAcceptRes.status, 409);

      // Aceita ambos sequencialmente com att1
      const accept16Res = await fetch(
        `${baseUrl}/kiosks/${kioskAId}/attendant-calls/${call16.id}/accept`,
        { method: 'POST', headers: { Authorization: `Bearer ${att1Token}` } }
      );
      assert.equal(accept16Res.status, 200);
      const accept17Res = await fetch(
        `${baseUrl}/kiosks/${kioskAId}/attendant-calls/${call17.id}/accept`,
        { method: 'POST', headers: { Authorization: `Bearer ${att1Token}` } }
      );
      assert.equal(accept17Res.status, 200);

      // Encerra apenas call16 -> call17 continua em atendimento no servidor e na tela Atendimento
      const closeTargetRes = await fetch(
        `${baseUrl}/kiosks/${kioskAId}/attendant-calls/${call16.id}/close`,
        { method: 'POST', headers: { Authorization: `Bearer ${att1Token}` } }
      );
      assert.equal(closeTargetRes.status, 200);
      const afterCloseSnapshot = (
        await (await fetch(`${baseUrl}/kiosks/${kioskAId}`, { headers: { Authorization: `Bearer ${att1Token}` } })).json()
      ).kiosk;
      assert.ok(
        !(afterCloseSnapshot.inProgressAttendantCalls || []).some((c: any) => c.id === call16.id),
        'Chamado encerrado deve desaparecer de Em atendimento'
      );
      assert.ok(
        (afterCloseSnapshot.inProgressAttendantCalls || []).some((c: any) => c.id === call17.id),
        'Demais chamados em atendimento devem permanecer ativos'
      );

      // Tela Atendimento após encerramento mostra call17 e remove call16
      const postCloseScreenHtml = renderToStaticMarkup(
        React.createElement(KioskAtendimentoScreen, {
          activeKiosk: afterCloseSnapshot,
          pendingCalls: afterCloseSnapshot.pendingAttendantCalls || [],
          inProgressCalls: afterCloseSnapshot.inProgressAttendantCalls || [],
          currentAttendantId: att1.id,
          currentRole: 'atendente',
          onAcceptCall: () => {},
          onCloseCall: () => {},
          onBack: () => {},
        })
      );
      assert.ok(!postCloseScreenHtml.includes(`data-testid="in-progress-call-item-${call16.id}"`));
      assert.ok(postCloseScreenHtml.includes(`data-testid="in-progress-call-item-${call17.id}"`));

      // Proprietário encerra o call17 de outro atendente normalmente (200)
      const ownerClose17Res = await fetch(
        `${baseUrl}/kiosks/${kioskAId}/attendant-calls/${call17.id}/close`,
        { method: 'POST', headers: { Authorization: `Bearer ${ownerAToken}` } }
      );
      assert.equal(ownerClose17Res.status, 200);

      operationsApiClient.clearOperatorToken(kioskAId, { expired: false });

      // 9E. Controle monotônico de requisições (Race Condition GET antigo vs Aceitar/Encerrar e GET concorrentes)
      const syncGuard = new MonotonicKioskSyncGuard();

      // Caso 1: GET_A inicia antes de Aceitar, Aceitar confirma e aplica estado, depois GET_A antigo responde -> bloqueado!
      const staleGetBeforeAccept = syncGuard.startGet(kioskAId);
      let kioskStateAfterAccept = {
        ...uiKiosk,
        pendingAttendantCalls: [pendingNewer],
        inProgressAttendantCalls: [
          ...uiKiosk.inProgressAttendantCalls,
          {
            ...pendingOldest,
            status: 'aceito' as const,
            acceptedByAttendantId: att1.id,
            acceptedByName: att1.name,
            acceptedAt: 9999,
          },
        ],
      };
      syncGuard.markMutationApplied(kioskAId);

      // Resposta atrasada do GET antigo (ainda traz pendingOldest e não traz inProgress recém-aceito)
      const shouldApplyStaleAfterAccept = syncGuard.commitGetIfLatest(kioskAId, staleGetBeforeAccept);
      assert.equal(
        shouldApplyStaleAfterAccept,
        false,
        'GET antigo iniciado antes do aceite NÃO pode sobrescrever o estado após Aceitar'
      );
      if (shouldApplyStaleAfterAccept) {
        kioskStateAfterAccept = mergeRefreshedKioskEntry(kioskStateAfterAccept, uiKiosk, 'dev_test');
      }
      assert.ok(
        kioskStateAfterAccept.inProgressAttendantCalls.some((c: any) => c.id === pendingOldest.id),
        'Chamado recém-aceito não pode ser apagado pela resposta atrasada de GET antigo'
      );

      // Caso 2: GET_B inicia antes de Encerrar, Encerrar conclui, GET_B atrasado tenta reintroduzir chamado encerrado -> bloqueado!
      const staleGetBeforeClose = syncGuard.startGet(kioskAId);
      let kioskStateAfterClose = {
        ...kioskStateAfterAccept,
        inProgressAttendantCalls: kioskStateAfterAccept.inProgressAttendantCalls.filter(
          (c: any) => c.id !== pendingOldest.id
        ),
      };
      syncGuard.markMutationApplied(kioskAId);
      const shouldApplyStaleAfterClose = syncGuard.commitGetIfLatest(kioskAId, staleGetBeforeClose);
      assert.equal(
        shouldApplyStaleAfterClose,
        false,
        'GET antigo iniciado antes de encerrar NÃO pode ressuscitar chamado já encerrado'
      );
      assert.ok(
        !kioskStateAfterClose.inProgressAttendantCalls.some((c: any) => c.id === pendingOldest.id),
        'Chamado encerrado permanece removido após rejeição do GET antigo'
      );

      // Caso 3: Dois GETs concorrentes (GET_1 e GET_2); GET_2 responde primeiro e atualiza estado; GET_1 responde depois -> rejeitado!
      const concurrentGetOlder = syncGuard.startGet(kioskAId);
      const concurrentGetNewer = syncGuard.startGet(kioskAId);
      assert.equal(syncGuard.commitGetIfLatest(kioskAId, concurrentGetNewer), true, 'GET mais recente deve ser aceito');
      assert.equal(syncGuard.commitGetIfLatest(kioskAId, concurrentGetOlder), false, 'GET mais antigo não pode sobrescrever GET mais recente');

      // 9F. Preservação do polling de 2,5s e atualização imediata ao retornar à aba (visibilitychange / focus)
      const appTsxSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
      assert.ok(
        appTsxSource.includes('setInterval(pollBackendKiosk, 2500)'),
        'Polling periódico de 2,5s (2500ms) deve permanecer preservado em src/App.tsx'
      );
      assert.ok(
        appTsxSource.includes("document.addEventListener('visibilitychange', handleVisibilityOrFocus)") &&
          appTsxSource.includes("window.addEventListener('focus', handleVisibilityOrFocus)") &&
          appTsxSource.includes('void pollBackendKiosk()'),
        'Retorno à aba do navegador (visibilitychange / focus) deve disparar atualização imediata'
      );
    } finally {
      (globalThis as any).localStorage = atendimentoPrevLs;
      (globalThis as any).sessionStorage = atendimentoPrevSs;
      (globalThis as any).window = atendimentoPrevWindow;
    }

    console.log('✅ SUCESSO: Módulo Atendimento, FIFO UI, permissões, modal não bloqueante, guard monotônico e retorno de aba validados!\n');

    console.log('========================================================================');
    console.log('🎉 TODOS OS CENÁRIOS DE "CHAMAR ATENDENTE" PASSARAM 100%!');
    console.log('========================================================================\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pgIsolated.cleanup();
  }
}

runAttendantCallTests().catch((err) => {
  console.error('❌ ERRO NA SUÍTE CHAMAR ATENDENTE:', err);
  process.exit(1);
});
