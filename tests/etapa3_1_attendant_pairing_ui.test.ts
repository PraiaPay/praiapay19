/**
 * PRAIAPAY — Teste da Etapa 3.1 (Interface Real de Pareamento do Celular do Atendente)
 * 
 * Validação rigorosa dos 8 cenários de teste obrigatórios:
 * 1. Código válido.
 * 2. Código expirado.
 * 3. Código já utilizado.
 * 4. Código de outro quiosque.
 * 5. Pareamento seguido de login correto.
 * 6. Pareamento sem login não permite executar operações.
 * 7. Aparelho não autorizado continua sem acesso.
 * 8. PIN do gerente não é solicitado nem transmitido durante o pareamento.
 */

import { isolatedTestDb } from './helpers/isolatedTestDb.js';
import { strict as assert } from 'node:assert';
import http from 'node:http';
import express from 'express';
import { operationsRouter } from '../src/server/operationsRoutes.js';
import { sqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { sessionService } from '../src/server/sessionService.js';
import { INITIAL_KIOSKS } from '../src/data/kiosksData.js';

async function runEtapa31Tests() {
  console.log('=== INICIANDO TESTES DA ETAPA 3.1 (INTERFACE REAL DE PAREAMENTO DO ATENDENTE) ===\n');

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  sqliteOperationsStorage.seedInitialKiosksIfEmpty(INITIAL_KIOSKS);

  const kioskA = INITIAL_KIOSKS[0].id;
  const kioskB = INITIAL_KIOSKS[1].id;

  // Provisiona responsável do quiosque A
  const respOp = await sqliteOperationsStorage.createOperatorAccount({
    kioskId: kioskA,
    username: `resp_e31_${Date.now()}`,
    password: 'Password123#2026',
    role: 'proprietario',
    name: 'Roberto Responsável E31',
  });

  const responsibleToken = sessionService.createOperatorToken({
    kioskId: kioskA,
    operatorId: respOp.id,
    name: 'Roberto Responsável E31',
    role: 'proprietario',
  });

  // Provisiona atendente no quiosque A (Ex: Maria Atendente)
  const attendantMember = await sqliteOperationsStorage.createAttendant(kioskA, {
    name: 'Maria Atendente E31',
    role: 'atendente',
    pin: '5566',
    performedByOperatorId: respOp.id,
  });

  // --------------------------------------------------------------------------
  // TESTE 1: Código válido realiza pareamento com sucesso
  // --------------------------------------------------------------------------
  console.log('1. Testando: Código válido realiza pareamento com sucesso...');
  const devIdValid = `DEV_ATT_VALID_${Date.now()}`;
  const ticketRes1 = await fetch(`${baseUrl}/kiosks/${kioskA}/devices/pairing-ticket`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${responsibleToken}`,
    },
    body: JSON.stringify({
      attendantId: attendantMember.id,
      attendantName: attendantMember.name,
      deviceLabel: 'iPhone 15 de Maria',
      ttlMinutes: 10,
    }),
  });
  assert.equal(ticketRes1.status, 200, 'Ticket deve ser gerado pelo responsável');
  const ticketData1 = await ticketRes1.json();
  const validCode = ticketData1.ticket.ticketCode;

  const redeemRes1 = await fetch(`${baseUrl}/kiosks/${kioskA}/devices/redeem-pairing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ticketCode: validCode,
      deviceId: devIdValid,
      deviceLabel: 'iPhone 15 de Maria',
    }),
  });
  assert.equal(redeemRes1.status, 200, 'Pareamento com código válido deve retornar HTTP 200');
  const redeemJson1 = await redeemRes1.json();
  assert.equal(redeemJson1.success, true, 'Pareamento deve ser marcado como sucesso');
  assert.equal(redeemJson1.device.deviceId, devIdValid, 'Dispositivo deve ser cadastrado com o ID informado');
  console.log('✅ SUCESSO: Teste 1 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 2: Código expirado é rejeitado
  // --------------------------------------------------------------------------
  console.log('2. Testando: Código expirado é rejeitado...');
  const expCode = `PRK-EXP31_${Date.now()}`;
  await (sqliteOperationsStorage as any).db.prepare(`
    INSERT INTO device_pairing_tickets (ticket_code, kiosk_id, attendant_id, attendant_name, is_manager_device, device_label, created_at, expires_at, used_at, created_by_operator_id)
    VALUES (?, ?, ?, ?, 0, 'Obsolescente', ?, ?, NULL, ?)
  `).run(expCode, kioskA, attendantMember.id, attendantMember.name, Date.now() - 20000, Date.now() - 10000, respOp.id);

  const redeemRes2 = await fetch(`${baseUrl}/kiosks/${kioskA}/devices/redeem-pairing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ticketCode: expCode,
      deviceId: `DEV_EXP_${Date.now()}`,
      deviceLabel: 'iPhone Expirado',
    }),
  });
  assert.equal(redeemRes2.status, 400, 'Código expirado deve ser rejeitado com HTTP 400');
  const redeemJson2 = await redeemRes2.json();
  assert.match(redeemJson2.errorMessage, /expirado/i, 'Mensagem deve informar expiração');
  console.log('✅ SUCESSO: Teste 2 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 3: Código já utilizado é rejeitado
  // --------------------------------------------------------------------------
  console.log('3. Testando: Código já utilizado é rejeitado...');
  const redeemRes3 = await fetch(`${baseUrl}/kiosks/${kioskA}/devices/redeem-pairing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ticketCode: validCode, // Tentando re-usar o código do Teste 1
      deviceId: `DEV_REUSE_${Date.now()}`,
      deviceLabel: 'iPhone Invasor',
    }),
  });
  assert.equal(redeemRes3.status, 400, 'Código reutilizado deve ser rejeitado com HTTP 400');
  const redeemJson3 = await redeemRes3.json();
  assert.match(redeemJson3.errorMessage, /já foi utilizado/i, 'Mensagem deve indicar reuso');
  console.log('✅ SUCESSO: Teste 3 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 4: Código de outro quiosque é rejeitado
  // --------------------------------------------------------------------------
  console.log('4. Testando: Código de outro quiosque é rejeitado...');
  // Gera código para o Quiosque B
  const ticketKioskB = await sqliteOperationsStorage.createPairingTicketAtomic({
    kioskId: kioskB,
    deviceLabel: 'Aparelho Kiosk B',
    ttlMinutes: 10,
    createdByOperatorId: respOp.id,
  });
  const codeKioskB = ticketKioskB.ticketCode;

  // Tenta resgatar o código do Quiosque B no endpoint do Quiosque A
  const redeemRes4 = await fetch(`${baseUrl}/kiosks/${kioskA}/devices/redeem-pairing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ticketCode: codeKioskB,
      deviceId: `DEV_CROSS_${Date.now()}`,
      deviceLabel: 'iPhone Tentando Cross',
    }),
  });
  assert.equal(redeemRes4.status, 400, 'Código de outro quiosque deve ser rejeitado');
  console.log('✅ SUCESSO: Teste 4 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 5: Pareamento seguido de login por PIN correto autoriza acesso
  // --------------------------------------------------------------------------
  console.log('5. Testando: Pareamento seguido de login correto...');
  const loginRes5 = await fetch(`${baseUrl}/kiosks/${kioskA}/attendants/pin-login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pin: '5566',
      deviceId: devIdValid,
      attendantId: attendantMember.id,
    }),
  });
  assert.equal(loginRes5.status, 200, 'Login por PIN após pareamento deve retornar HTTP 200');
  const loginJson5 = await loginRes5.json();
  assert(loginJson5.operatorToken, 'Token de operador deve ser emitido');
  console.log('✅ SUCESSO: Teste 5 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 6: Pareamento sem login por PIN não permite executar operações
  // --------------------------------------------------------------------------
  console.log('6. Testando: Pareamento sem login por PIN não permite executar operações...');
  // Tenta realizar operação usando apenas o identificador do dispositivo sem token assinado de sessão de login por PIN
  const unauthOpRes6 = await fetch(`${baseUrl}/orders/order_test/status`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      'x-device-id': devIdValid,
    },
    body: JSON.stringify({
      kioskId: kioskA,
      newStatus: 'Aceite · Preparando',
    }),
  });
  assert.equal(unauthOpRes6.status, 401, 'Requisição sem token de login deve ser rejeitada com HTTP 401');
  console.log('✅ SUCESSO: Teste 6 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 7: Aparelho não autorizado continua sem acesso
  // --------------------------------------------------------------------------
  console.log('7. Testando: Aparelho não autorizado continua sem acesso...');
  const fakeToken = sessionService.createOperatorToken({
    kioskId: kioskA,
    operatorId: attendantMember.id,
    role: 'atendente',
    deviceId: `DEV_NAO_AUTORIZADO_${Date.now()}`,
  });

  const unauthDevRes7 = await fetch(`${baseUrl}/orders/order_test/status`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${fakeToken}`,
    },
    body: JSON.stringify({
      kioskId: kioskA,
      newStatus: 'Aceite · Preparando',
    }),
  });
  assert.equal(unauthDevRes7.status, 403, 'Aparelho não cadastrado deve receber HTTP 403');
  console.log('✅ SUCESSO: Teste 7 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 8: PIN do gerente não é solicitado nem transmitido durante o pareamento
  // --------------------------------------------------------------------------
  console.log('8. Testando: PIN do gerente não é transmitido durante o pareamento...');
  const ticketRes8 = await fetch(`${baseUrl}/kiosks/${kioskA}/devices/pairing-ticket`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${responsibleToken}`,
    },
    body: JSON.stringify({
      deviceLabel: 'iPhone Teste PIN Gerente',
      ttlMinutes: 10,
    }),
  });
  const ticketData8 = await ticketRes8.json();

  const redeemRes8 = await fetch(`${baseUrl}/kiosks/${kioskA}/devices/redeem-pairing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ticketCode: ticketData8.ticket.ticketCode,
      deviceId: `DEV_NO_MGR_PIN_${Date.now()}`,
      deviceLabel: 'iPhone Sem PIN Gerente',
    }),
  });
  assert.equal(redeemRes8.status, 200, 'Pareamento do atendente não exige nem envia PIN do gerente');
  const redeemJson8 = await redeemRes8.json();
  assert.equal(redeemJson8.success, true, 'Pareamento concluído com sucesso sem dados sensíveis do gerente');
  console.log('✅ SUCESSO: Teste 8 passou!\n');

  server.close();
  await sqliteOperationsStorage.close();
  isolatedTestDb.cleanup();
  console.log('========================================================');
  console.log('TODOS OS 8 TESTES OBRIGATÓRIOS DA ETAPA 3.1 PASSARAM!');
  console.log('========================================================\n');
}

runEtapa31Tests().catch((err) => {
  isolatedTestDb.cleanup();
  console.error('❌ ERRO NOS TESTES DA ETAPA 3.1:', err);
  process.exit(1);
});
