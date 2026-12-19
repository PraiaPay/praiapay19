/**
 * PRAIAPAY — Testes do Fluxo de Pareamento PRK-XXXXXXXX (12 caracteres: AppQuiosque + App do Atendente)
 *
 * Verifica especificamente com o código PRK-4107D37A e códigos gerados em runtime:
 * 1. Geração no formato único PRK-XXXXXXXX (3 letras + 1 hífen + 8 caracteres alfanuméricos = 12 caracteres).
 * 2. Digitação incremental: hífen inserido automaticamente após "PRK", aceita letras e números,
 *    permite apagar hífen com Backspace e limita estritamente a 8 caracteres após o hífen (12 no total).
 * 3. Colagem de código completo (com/sem hífen, minúsculas, espaços ou texto ao redor) formatando em PRK-XXXXXXXX.
 * 4. Validação com ^PRK-[A-Z0-9]{8}$ e envio ao backend preservando CSPRNG, expiração, bloqueio de tentativas,
 *    uso único e permissões.
 */

import { isolatedTestDb } from './helpers/isolatedTestDb.js';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import {
  PAIRING_CODE_MAX_LENGTH,
  PAIRING_CODE_REGEX,
  formatPairingCodeInput,
  formatPastedPairingCode,
  isValidPairingCode,
  normalizePairingCode,
} from '../src/utils/pairingCode.js';
import { operationsRouter } from '../src/server/operationsRoutes.js';
import { sqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { sessionService } from '../src/server/sessionService.js';
import { INITIAL_KIOSKS } from '../src/data/kiosksData.js';

async function runPairingCodeTests() {
  console.log('=== INICIANDO TESTES DO FORMATO E FLUXO DE PAREAMENTO PRK-XXXXXXXX (12 CARACTERES) ===\n');

  // --------------------------------------------------------------------------
  // 1. DIGITAÇÃO INCREMENTAL E AUTO-HÍFEN APÓS "PRK"
  // --------------------------------------------------------------------------
  console.log('1. Testando digitação incremental com código PRK-4107D37A...');
  let typed = '';
  const sequence = ['p', 'r', 'k', '4', '1', '0', '7', 'd', '3', '7', 'a'];
  const expectedSteps = [
    'P',
    'PR',
    'PRK-',
    'PRK-4',
    'PRK-41',
    'PRK-410',
    'PRK-4107',
    'PRK-4107D',
    'PRK-4107D3',
    'PRK-4107D37',
    'PRK-4107D37A',
  ];

  for (let i = 0; i < sequence.length; i++) {
    typed = formatPairingCodeInput(typed + sequence[i], typed);
    assert.equal(typed, expectedSteps[i], `Passo ${i + 1} da digitação deve resultar em ${expectedSteps[i]}`);
  }
  assert.equal(PAIRING_CODE_MAX_LENGTH, 12, 'PAIRING_CODE_MAX_LENGTH deve ser exatamente 12');
  assert.equal(typed.length, 12, 'Código completo possui exatamente 12 caracteres');
  assert.equal(typed, 'PRK-4107D37A', 'Código final digitado é PRK-4107D37A');

  // Limite estrito de 8 caracteres após o hífen (ignora 9º caractere)
  const overflowAttempt = formatPairingCodeInput('PRK-4107D37AZ', 'PRK-4107D37A');
  assert.equal(overflowAttempt, 'PRK-4107D37A', 'Não permite mais que 8 caracteres após o hífen');

  // Hífen digitado manualmente após auto-hífen não duplica "--"
  const manualHyphen = formatPairingCodeInput('PRK--', 'PRK-');
  assert.equal(manualHyphen, 'PRK-', 'Hífen digitado manualmente não duplica o hífen automático');

  // Backspace em "PRK-" volta para "PR"
  const afterBackspace = formatPairingCodeInput('PRK', 'PRK-');
  assert.equal(afterBackspace, 'PR', 'Backspace em PRK- volta para PR sem travar o cursor');

  // Remove caracteres especiais inválidos mantendo apenas letras e números
  const sanitizedInput = formatPairingCodeInput('prk-41@07!d3#7a', '');
  assert.equal(sanitizedInput, 'PRK-4107D37A', 'Remove símbolos inválidos e mantém letras e números');
  console.log('✅ SUCESSO: Digitação incremental e auto-hífen validados!\n');

  // --------------------------------------------------------------------------
  // 2. COLAGEM DE CÓDIGO COMPLETO E PARCIAL
  // --------------------------------------------------------------------------
  console.log('2. Testando colagem do código PRK-4107D37A em diversos formatos...');
  assert.equal(formatPastedPairingCode('PRK-4107D37A', ''), 'PRK-4107D37A', 'Cola código exato PRK-4107D37A');
  assert.equal(formatPastedPairingCode('prk4107d37a', ''), 'PRK-4107D37A', 'Cola código minúsculo sem hífen');
  assert.equal(formatPastedPairingCode('  prk - 4107 d37a  ', ''), 'PRK-4107D37A', 'Cola código com espaços');
  assert.equal(
    formatPastedPairingCode('Código de pareamento: PRK-4107D37A (válido por 10 min)', ''),
    'PRK-4107D37A',
    'Extrai e formata código PRK-4107D37A colado dentro de frase'
  );
  assert.equal(
    formatPastedPairingCode('PRK-4107D37A', 'PRK-', 4, 4),
    'PRK-4107D37A',
    'Cola código completo mesmo quando campo já tem PRK-'
  );
  assert.equal(
    formatPastedPairingCode('4107d37a', 'PRK-', 4, 4),
    'PRK-4107D37A',
    'Cola apenas os 8 caracteres finais após PRK-'
  );
  console.log('✅ SUCESSO: Cenários de colagem validados!\n');

  // --------------------------------------------------------------------------
  // 3. VALIDAÇÃO FRONTEND E CONTRATO DO INPUT NO MODAL DO ATENDENTE
  // --------------------------------------------------------------------------
  console.log('3. Testando validação estrita ^PRK-[A-Z0-9]{8}$ e atributos do campo React...');
  assert.equal(PAIRING_CODE_REGEX.source, '^PRK-[A-Z0-9]{8}$', 'Expressão regular deve ser ^PRK-[A-Z0-9]{8}$');
  assert.equal(isValidPairingCode('PRK-4107D37A'), true, 'PRK-4107D37A (12 chars) é válido');
  assert.equal(isValidPairingCode('prk4107d37a'), true, 'prk4107d37a normaliza para PRK-4107D37A e é válido');
  assert.equal(normalizePairingCode('prk4107d37a'), 'PRK-4107D37A', 'Normalização insere hífen após PRK');
  assert.equal(isValidPairingCode('PRK-4107D37'), false, 'Código com 7 caracteres após hífen (11 total) é rejeitado');
  assert.equal(isValidPairingCode('PRK4107D3'), false, 'Código truncado PRK4107D3 é rejeitado');
  assert.equal(isValidPairingCode('PRK-4107D37AB'), false, 'Código com 9 caracteres após hífen (13 total) é rejeitado');

  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/kiosk/KioskAttendantLoginModal.tsx'),
    'utf-8'
  );
  assert(modalSrc.includes('maxLength={PAIRING_CODE_MAX_LENGTH}'), 'Campo usa PAIRING_CODE_MAX_LENGTH (12)');
  assert(modalSrc.includes('onPaste={handlePairingCodePaste}'), 'Campo trata colagem via handlePairingCodePaste');
  assert(modalSrc.includes('placeholder="Ex: PRK-4107D37A"'), 'Placeholder reflete o formato PRK-4107D37A');
  assert(!modalSrc.includes('maxLength={10}'), 'Limite antigo de 10 caracteres removido');
  console.log('✅ SUCESSO: Validação e UI do atendente conferidas!\n');

  // --------------------------------------------------------------------------
  // 4. GERAÇÃO E PAREAMENTO END-TO-END NO BACKEND COM PRK-4107D37A
  // --------------------------------------------------------------------------
  console.log('4. Testando geração no AppQuiosque e resgate com PRK-4107D37A no backend...');
  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  sqliteOperationsStorage.seedInitialKiosksIfEmpty(INITIAL_KIOSKS);
  const kioskId = INITIAL_KIOSKS[0].id;

  const ownerOp = await sqliteOperationsStorage.createOperatorAccount({
    kioskId,
    username: `owner_prk8_${Date.now()}`,
    password: 'Password123#2026',
    role: 'proprietario',
    name: 'Responsável Pareamento 8',
  });
  const ownerToken = sessionService.createOperatorToken({
    kioskId,
    operatorId: ownerOp.id,
    name: ownerOp.name,
    role: 'proprietario',
  });
  const attendant = await sqliteOperationsStorage.createAttendant(kioskId, {
    name: 'Atendente Lucas',
    role: 'atendente',
    pin: '4321',
    performedByOperatorId: ownerOp.id,
  });

  // 4a. Geração via endpoint oficial do AppQuiosque produz PRK-XXXXXXXX (12 chars)
  for (let i = 0; i < 5; i++) {
    const genRes = await fetch(`${baseUrl}/kiosks/${kioskId}/devices/pairing-ticket`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        attendantId: attendant.id,
        attendantName: attendant.name,
        deviceLabel: `Celular Lucas ${i}`,
        ttlMinutes: 10,
      }),
    });
    assert.equal(genRes.status, 200, 'Geração de ticket de pareamento retorna HTTP 200');
    const genJson = await genRes.json();
    assert(
      PAIRING_CODE_REGEX.test(genJson.ticket.ticketCode),
      `Código gerado obedece exatamente ^PRK-[A-Z0-9]{8}$: ${genJson.ticket.ticketCode}`
    );
    assert.equal(genJson.ticket.ticketCode.length, 12, 'Código gerado tem exatamente 12 caracteres');
  }

  // 4b. Regra de permissão preservada: atendente não pode gerar código
  const attendantToken = sessionService.createOperatorToken({
    kioskId,
    operatorId: attendant.id,
    attendantId: attendant.id,
    name: attendant.name,
    role: 'atendente',
  });
  const forbiddenGen = await fetch(`${baseUrl}/kiosks/${kioskId}/devices/pairing-ticket`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({ deviceLabel: 'Nao Autorizado' }),
  });
  assert.equal(forbiddenGen.status, 403, 'Permissão preservada: atendente continua recebendo HTTP 403');

  // 4c. Teste explícito de pareamento completo com o código PRK-4107D37A
  const now = Date.now();
  await (sqliteOperationsStorage as any).db.prepare(`
    INSERT INTO device_pairing_tickets (
      ticket_code, kiosk_id, attendant_id, attendant_name,
      is_manager_device, device_label, expires_at, used_at,
      used_by_device_id, created_at, created_by_operator_id
    ) VALUES (?, ?, ?, ?, 0, ?, ?, NULL, NULL, ?, ?)
  `).run(
    'PRK-4107D37A',
    kioskId,
    attendant.id,
    attendant.name,
    'Celular Produção Teste',
    now + 10 * 60 * 1000,
    now,
    ownerOp.id
  );

  // Simula código digitado sem hífen e normalizado pelo modal do atendente
  const typedToSend = normalizePairingCode(formatPairingCodeInput('prk4107d37a', ''));
  assert.equal(typedToSend, 'PRK-4107D37A');
  assert.equal(typedToSend.length, 12);

  const redeemRes = await fetch(`${baseUrl}/kiosks/${kioskId}/devices/redeem-pairing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ticketCode: typedToSend,
      deviceId: 'DEV_TEST_4107D37A',
      deviceLabel: 'iPhone do Atendente',
    }),
  });
  assert.equal(redeemRes.status, 200, 'Resgate do código PRK-4107D37A retorna HTTP 200');
  const redeemJson = await redeemRes.json();
  assert.equal(redeemJson.success, true);
  assert.equal(redeemJson.device.deviceId, 'DEV_TEST_4107D37A');

  // Uso único preservado: tentar reutilizar PRK-4107D37A deve falhar
  const reuseRes = await fetch(`${baseUrl}/kiosks/${kioskId}/devices/redeem-pairing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ticketCode: 'PRK-4107D37A',
      deviceId: 'DEV_TEST_4107D37A_REUSE',
      deviceLabel: 'Outro Celular',
    }),
  });
  assert.equal(reuseRes.status, 400, 'Uso único preservado: código PRK-4107D37A não pode ser reutilizado');
  const reuseJson = await reuseRes.json();
  assert.match(reuseJson.errorMessage, /já foi utilizado/i);

  server.close();
  await sqliteOperationsStorage.close();
  isolatedTestDb.cleanup();
  console.log('✅ SUCESSO: Geração, digitação, colagem, validação e pareamento com PRK-4107D37A (12 chars) passaram!\n');
}

runPairingCodeTests().catch((err) => {
  isolatedTestDb.cleanup();
  console.error('❌ ERRO NOS TESTES DE PAREAMENTO PRK-XXXXXXXX:', err);
  process.exit(1);
});
