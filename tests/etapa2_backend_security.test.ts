/**
 * PRAIAPAY — Teste Completo da Etapa 2 (Backend e Segurança)
 * 
 * Validação rigorosa dos 16 requisitos obrigatórios:
 * 1. Atendente não consegue autorizar um celular.
 * 2. Atendente não consegue se tornar responsável.
 * 3. Código de pareamento expirado é rejeitado.
 * 4. Código de pareamento reutilizado é rejeitado.
 * 5. Aparelho de outro quiosque é rejeitado.
 * 6. Aparelho desativado não consegue operar.
 * 7. Sessão revogada não consegue operar.
 * 8. Atendente autorizado consegue aceitar pedido.
 * 9. Atendente autorizado consegue marcar pedido como pronto.
 * 10. Atendente autorizado consegue confirmar entrega com PIN correto.
 * 11. PIN incorreto continua sendo bloqueado.
 * 12. Atendente autorizado consegue realizar fechamento.
 * 13. Atendente não consegue realizar fechamento diário.
 * 14. Fechamentos registram corretamente a autoria.
 * 15. Atendente não consegue alterar a configuração de notificações.
 * 16. Responsável consegue alterar a configuração.
 */

import { isolatedTestDb } from './helpers/isolatedTestDb.js';
import { strict as assert } from 'node:assert';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import { operationsRouter } from '../src/server/operationsRoutes.js';
import { sqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { sessionService } from '../src/server/sessionService.js';
import { INITIAL_KIOSKS } from '../src/data/kiosksData.js';

async function runEtapa2Tests() {
  console.log('=== INICIANDO TESTES DA ETAPA 2 (BACKEND E REGRAS DE SEGURANÇA) ===\n');

  // Inicializa servidor HTTP de teste
  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  sqliteOperationsStorage.seedInitialKiosksIfEmpty(INITIAL_KIOSKS);

  const kioskA = INITIAL_KIOSKS[0].id; // Quiosque Principal de Teste
  const kioskB = INITIAL_KIOSKS[1].id; // Quiosque Secundário para teste cross-kiosk

  // 0. Provisionamento dos Atores de Teste
  const respOp = await sqliteOperationsStorage.createOperatorAccount({
    kioskId: kioskA,
    username: `resp_${Date.now()}`,
    password: 'Password123#2026',
    role: 'proprietario',
    name: 'Roberto Responsavel',
  });

  const responsibleToken = sessionService.createOperatorToken({
    kioskId: kioskA,
    operatorId: respOp.id,
    name: 'Roberto Responsavel',
    role: 'proprietario',
  });

  // Cadastra e autoriza o aparelho do atendente oficial
  const attendantDevice = await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
    kioskId: kioskA,
    deviceId: 'DEV_ATENDENTE_VALIDO_01',
    deviceLabel: 'Galaxy A54 do Atendente Lucas',
    attendantName: 'Lucas Atendente',
    isManagerDevice: false,
    createdByOperatorId: respOp.id,
  });

  // Cria atendente no quiosque
  const attendantMember = await sqliteOperationsStorage.createAttendant(kioskA, {
    name: 'Lucas Atendente',
    role: 'atendente',
    pin: '1234',
    performedByOperatorId: respOp.id,
  });

  // Atualiza vínculo do aparelho com o ID do atendente
  await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
    kioskId: kioskA,
    deviceId: 'DEV_ATENDENTE_VALIDO_01',
    deviceLabel: 'Galaxy A54 do Atendente Lucas',
    attendantId: attendantMember.id,
    attendantName: attendantMember.name,
    isManagerDevice: false,
    createdByOperatorId: respOp.id,
  });

  const attendantSessionId = `sess_att_${Date.now()}`;
  // Cria sessão de dispositivo no banco
  await (sqliteOperationsStorage as any).db.prepare(`
    INSERT INTO attendant_device_sessions (session_id, kiosk_id, attendant_id, device_id, created_at, last_active_at, revoked)
    VALUES (?, ?, ?, ?, ?, ?, 0)
  `).run(attendantSessionId, kioskA, attendantMember.id, 'DEV_ATENDENTE_VALIDO_01', Date.now(), Date.now());

  const attendantToken = sessionService.createOperatorToken({
    kioskId: kioskA,
    operatorId: attendantMember.id,
    name: attendantMember.name,
    role: 'atendente',
    attendantId: attendantMember.id,
    deviceId: 'DEV_ATENDENTE_VALIDO_01',
    sessionId: attendantSessionId,
  });

  // --------------------------------------------------------------------------
  // TESTE 1: Atendente não consegue autorizar um celular
  // --------------------------------------------------------------------------
  console.log('1. Testando: Atendente não consegue autorizar um celular...');
  const res1 = await fetch(`${baseUrl}/kiosks/${kioskA}/devices/pairing-ticket`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({
      attendantName: 'Tentativa Invasora',
      deviceLabel: 'Celular Fake',
    }),
  });
  assert.equal(res1.status, 403, 'Atendente deve receber HTTP 403 ao tentar gerar código de pareamento');
  console.log('✅ SUCESSO: Teste 1 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 2: Atendente não consegue se tornar responsável
  // --------------------------------------------------------------------------
  console.log('2. Testando: Atendente não consegue se tornar responsável...');
  const res2 = await fetch(`${baseUrl}/kiosks/${kioskA}/authorized-devices/DEV_ATENDENTE_VALIDO_01/set-manager`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
  });
  assert.equal(res2.status, 403, 'Atendente deve receber HTTP 403 ao tentar se tornar aparelho principal');
  console.log('✅ SUCESSO: Teste 2 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 3: Código de pareamento expirado é rejeitado
  // --------------------------------------------------------------------------
  console.log('3. Testando: Código de pareamento expirado é rejeitado...');
  // Cria ticket expirado diretamente no banco
  const expiredCode = `PRK-EXP_${Date.now()}`;
  await (sqliteOperationsStorage as any).db.prepare(`
    INSERT INTO device_pairing_tickets (
      ticket_code, kiosk_id, attendant_name, is_manager_device, expires_at, created_at, created_by_operator_id
    ) VALUES (?, ?, 'Teste Expirado', 0, ?, ?, ?)
  `).run(expiredCode, kioskA, Date.now() - 60000, Date.now() - 120000, respOp.id);

  const res3 = await fetch(`${baseUrl}/kiosks/${kioskA}/devices/redeem-pairing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ticketCode: expiredCode,
      deviceId: `DEV_EXPIRADO_${Date.now()}`,
    }),
  });
  assert.equal(res3.status, 400, 'Código expirado deve ser rejeitado com HTTP 400');
  const json3 = await res3.json();
  assert.match(json3.errorMessage, /expirado/i, 'Mensagem deve indicar expiração');
  console.log('✅ SUCESSO: Teste 3 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 4: Código de pareamento reutilizado é rejeitado
  // --------------------------------------------------------------------------
  console.log('4. Testando: Código de pareamento reutilizado é rejeitado...');
  // Responsável gera ticket válido
  const genRes4 = await fetch(`${baseUrl}/kiosks/${kioskA}/devices/pairing-ticket`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${responsibleToken}`,
    },
    body: JSON.stringify({
      attendantName: 'Novo Atendente Maria',
      deviceLabel: 'Moto G da Maria',
    }),
  });
  assert.equal(genRes4.status, 200, 'Responsável consegue gerar ticket de pareamento');
  const genJson4 = await genRes4.json();
  const validTicketCode = genJson4.ticket.ticketCode;

  // Primeiro resgate -> Sucesso
  const devMariaId = `DEV_MARIA_${Date.now()}`;
  const redeem1Res = await fetch(`${baseUrl}/kiosks/${kioskA}/devices/redeem-pairing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ticketCode: validTicketCode,
      deviceId: devMariaId,
    }),
  });
  assert.equal(redeem1Res.status, 200, 'Primeiro resgate deve ser concluído com sucesso');

  // Segundo resgate do mesmo ticket -> Rejeitado
  const redeem2Res = await fetch(`${baseUrl}/kiosks/${kioskA}/devices/redeem-pairing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ticketCode: validTicketCode,
      deviceId: `DEV_INVASOR_${Date.now()}`,
    }),
  });
  assert.equal(redeem2Res.status, 400, 'Re-uso de ticket deve ser rejeitado');
  const redeem2Json = await redeem2Res.json();
  assert.match(redeem2Json.errorMessage, /já foi utilizado/i, 'Mensagem deve indicar ticket já utilizado');
  console.log('✅ SUCESSO: Teste 4 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 5: Aparelho de outro quiosque é rejeitado
  // --------------------------------------------------------------------------
  console.log('5. Testando: Aparelho de outro quiosque é rejeitado...');
  // Provisiona atendente e aparelho ativo no quiosque B
  const otherAttendant = await sqliteOperationsStorage.createAttendant(kioskB, {
    name: 'Atendente Quiosque B',
    role: 'atendente',
    pin: '7788',
    performedByOperatorId: 'op_kioskb_test',
  });
  const devKioskBId = `DEV_KIOSK_B_${Date.now()}`;
  await sqliteOperationsStorage.registerAuthorizedDeviceAtomic({
    kioskId: kioskB,
    deviceId: devKioskBId,
    deviceLabel: 'Galaxy Quiosque B',
    attendantId: otherAttendant.id,
    attendantName: otherAttendant.name,
    createdByOperatorId: 'op_kioskb_test',
  });

  // Cria token de atendente emitido com kiosk B tentando operar em kiosk A
  const crossKioskToken = sessionService.createOperatorToken({
    kioskId: kioskB,
    operatorId: otherAttendant.id,
    role: 'atendente',
    deviceId: devKioskBId,
  });

  const res5 = await fetch(`${baseUrl}/orders/order_test/deliver`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${crossKioskToken}`,
    },
    body: JSON.stringify({
      kioskId: kioskA,
      securityCode: '1234',
    }),
  });
  assert.equal(res5.status, 403, 'Aparelho de outro quiosque deve receber HTTP 403');
  console.log('✅ SUCESSO: Teste 5 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 6: Aparelho desativado não consegue operar
  // --------------------------------------------------------------------------
  console.log('6. Testando: Aparelho desativado não consegue operar...');
  // Desativa o aparelho do atendente Lucas
  await sqliteOperationsStorage.updateDeviceStatusAtomic(kioskA, 'DEV_ATENDENTE_VALIDO_01', 'desativado', respOp.id);

  const res6 = await fetch(`${baseUrl}/orders/order_test/status`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({
      kioskId: kioskA,
      newStatus: 'Aceite · Preparando',
    }),
  });
  assert.equal(res6.status, 403, 'Aparelho desativado deve receber HTTP 403');

  // Reativa o aparelho para os próximos testes
  await sqliteOperationsStorage.updateDeviceStatusAtomic(kioskA, 'DEV_ATENDENTE_VALIDO_01', 'ativo', respOp.id);
  // Reativa sessão no banco
  await (sqliteOperationsStorage as any).db.prepare(`
    UPDATE attendant_device_sessions SET revoked = 0 WHERE session_id = ?
  `).run(attendantSessionId);
  console.log('✅ SUCESSO: Teste 6 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 7: Sessão revogada não consegue operar
  // --------------------------------------------------------------------------
  console.log('7. Testando: Sessão revogada não consegue operar...');
  await sqliteOperationsStorage.revokeDeviceSession(attendantSessionId, respOp.id);

  const res7 = await fetch(`${baseUrl}/orders/order_test/status`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attendantToken}`,
    },
    body: JSON.stringify({
      kioskId: kioskA,
      newStatus: 'Aceite · Preparando',
    }),
  });
  assert.equal(res7.status, 401, 'Sessão revogada deve receber HTTP 401');

  // Restaura sessão válida para os testes operacionais 8 a 12
  const activeSessionId = `sess_att_active_${Date.now()}`;
  await (sqliteOperationsStorage as any).db.prepare(`
    INSERT INTO attendant_device_sessions (session_id, kiosk_id, attendant_id, device_id, created_at, last_active_at, revoked)
    VALUES (?, ?, ?, ?, ?, ?, 0)
  `).run(activeSessionId, kioskA, attendantMember.id, 'DEV_ATENDENTE_VALIDO_01', Date.now(), Date.now());

  const activeAttendantToken = sessionService.createOperatorToken({
    kioskId: kioskA,
    operatorId: attendantMember.id,
    name: attendantMember.name,
    role: 'atendente',
    attendantId: attendantMember.id,
    deviceId: 'DEV_ATENDENTE_VALIDO_01',
    sessionId: activeSessionId,
  });
  console.log('✅ SUCESSO: Teste 7 passou!\n');

  // Prepara guarda-sol e pedido para os testes operacionais (8, 9, 10, 11, 12)
  const umbrellaNum = 15;
  const officialPin = '8899';
  await sqliteOperationsStorage.saveUmbrella(kioskA, {
    umbrellaNumber: umbrellaNum,
    qrCodeHash: `QR-${kioskA}-${umbrellaNum}`,
    status: 'Confirmado pelo Quiosque',
    customerName: 'Cliente Teste Operações',
    customerPhone: '(21) 97777-6666',
    customerPhoneVerified: true,
    securityCode: officialPin,
    locationEnabled: false,
    coordinates: '',
    peopleCount: 2,
    limitMode: 'per_person',
    spendingLimit: 200,
    checkInTime: new Date().toISOString(),
  });

  const menu = await sqliteOperationsStorage.getMenu(kioskA);
  const menuItem = menu[0] || await sqliteOperationsStorage.addMenuItem(kioskA, {
    name: 'Água de Coco Gelada',
    category: 'Bebidas',
    price: 12.0,
    inStock: true,
  });

  const { order } = await sqliteOperationsStorage.placeOrder({
    kioskId: kioskA,
    umbrellaNumber: umbrellaNum,
    menuItemId: menuItem.id,
    quantity: 2,
    orderedVia: 'Teclado',
  });
  const orderDeliveryPin = order.deliveryPin!;
  assert.match(orderDeliveryPin, /^\d{4}$/, 'Pedido deve possuir PIN individual de 4 dígitos');

  // --------------------------------------------------------------------------
  // TESTE 8: Atendente autorizado consegue aceitar pedido
  // --------------------------------------------------------------------------
  console.log('8. Testando: Atendente autorizado consegue aceitar pedido...');
  const res8 = await fetch(`${baseUrl}/orders/${order.id}/status`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${activeAttendantToken}`,
    },
    body: JSON.stringify({
      kioskId: kioskA,
      newStatus: 'Aceite · Preparando',
    }),
  });
  assert.equal(res8.status, 200, 'Atendente autorizado deve conseguir aceitar pedido com HTTP 200');
  const json8 = await res8.json();
  assert.equal(json8.order.status, 'Aceite · Preparando', 'Status do pedido atualizado para "Aceite · Preparando"');
  console.log('✅ SUCESSO: Teste 8 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 9: Atendente autorizado consegue marcar pedido como pronto
  // --------------------------------------------------------------------------
  console.log('9. Testando: Atendente autorizado consegue marcar pedido como pronto...');
  const res9 = await fetch(`${baseUrl}/orders/${order.id}/status`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${activeAttendantToken}`,
    },
    body: JSON.stringify({
      kioskId: kioskA,
      newStatus: 'Pronto para entrega',
    }),
  });
  assert.equal(res9.status, 200, 'Atendente autorizado deve conseguir marcar pedido como pronto com HTTP 200');
  const json9 = await res9.json();
  assert.equal(json9.order.status, 'Pronto para entrega', 'Status atualizado para "Pronto para entrega"');
  console.log('✅ SUCESSO: Teste 9 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 11: PIN incorreto continua sendo bloqueado (testamos antes do 10)
  // --------------------------------------------------------------------------
  console.log('11. Testando: PIN incorreto continua sendo bloqueado...');
  const wrongDeliveryPin = orderDeliveryPin === '0000' ? '9999' : '0000';
  const res11 = await fetch(`${baseUrl}/orders/${order.id}/deliver`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${activeAttendantToken}`,
    },
    body: JSON.stringify({
      kioskId: kioskA,
      pin: wrongDeliveryPin, // PIN errado
    }),
  });
  assert.equal(res11.status, 403, 'PIN incorreto deve ser bloqueado com HTTP 403');
  const json11 = await res11.json();
  assert.match(
    json11.errorMessage,
    /PIN incorreto\. Restam \d+ tentativa\(s\)/i,
    'Mensagem segura de PIN incorreto'
  );
  console.log('✅ SUCESSO: Teste 11 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 10: Atendente autorizado consegue confirmar entrega com PIN correto
  // --------------------------------------------------------------------------
  console.log('10. Testando: Atendente autorizado consegue confirmar entrega com PIN correto...');
  const res10 = await fetch(`${baseUrl}/orders/${order.id}/deliver`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${activeAttendantToken}`,
    },
    body: JSON.stringify({
      kioskId: kioskA,
      pin: orderDeliveryPin, // PIN individual correto do pedido
    }),
  });
  assert.equal(res10.status, 200, 'Entrega confirmada com sucesso com HTTP 200');
  const json10 = await res10.json();
  assert.equal(json10.order.status, 'Entregue no Guarda-Sol', 'Status atualizado para "Entregue no Guarda-Sol"');
  console.log('✅ SUCESSO: Teste 10 passou!\n');

  // Prepara comanda para fechamento
  await sqliteOperationsStorage.requestBillClosing({
    kioskId: kioskA,
    umbrellaNumber: umbrellaNum,
    peopleCount: 2,
    tipIncluded: true,
    paymentMethod: 'card_100',
  });

  // --------------------------------------------------------------------------
  // TESTE 12: Atendente autorizado consegue realizar fechamento
  // --------------------------------------------------------------------------
  console.log('12. Testando: Atendente autorizado consegue realizar fechamento de comanda...');
  const res12 = await fetch(`${baseUrl}/comandas/finalize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${activeAttendantToken}`,
    },
    body: JSON.stringify({
      kioskId: kioskA,
      umbrellaNumber: umbrellaNum,
      paymentEntries: [{ modality: 'pix', amount: 26.4 }],
      posAmountReceived: 26.4,
      posDifference: 0,
    }),
  });
  assert.equal(res12.status, 200, 'Atendente autorizado consegue finalizar comanda com HTTP 200');
  const json12 = await res12.json();
  assert.equal(json12.umbrella.status, 'Livre', 'Guarda-sol liberado após fechamento');
  console.log('✅ SUCESSO: Teste 12 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 13: Atendente não consegue realizar fechamento diário
  // --------------------------------------------------------------------------
  console.log('13. Testando: Atendente não consegue realizar fechamento diário...');
  const res13 = await fetch(`${baseUrl}/kiosks/${kioskA}/daily-closing`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${activeAttendantToken}`,
    },
  });
  assert.equal(res13.status, 403, 'Atendente deve receber HTTP 403 ao tentar fechamento diário');
  console.log('✅ SUCESSO: Teste 13 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 14: Fechamentos registram corretamente a autoria
  // --------------------------------------------------------------------------
  console.log('14. Testando: Fechamentos registram corretamente a autoria...');
  // Consulta tabela daily_closings e attendant_audit_log
  const closingsRows = (sqliteOperationsStorage as any).db.prepare(`
    SELECT * FROM daily_closings WHERE kiosk_id = ? AND umbrella_number = ?
  `).all(kioskA, umbrellaNum) as any[];

  assert(closingsRows.length > 0, 'Registro de fechamento encontrado em daily_closings');
  const lastClosing = closingsRows[closingsRows.length - 1];
  assert.equal(lastClosing.closed_by_attendant_id, attendantMember.id, 'ID do atendente registrado no fechamento');
  assert.equal(lastClosing.closed_by_attendant_name, attendantMember.name, 'Nome do atendente registrado no fechamento');
  assert.equal(lastClosing.closed_by_device_id, 'DEV_ATENDENTE_VALIDO_01', 'ID do aparelho registrado no fechamento');

  const auditLogs = await sqliteOperationsStorage.getAuditLogs(kioskA, 10);
  const closingAudit = auditLogs.find((l) => l.action === 'bill_closed_finalized');
  assert(closingAudit !== undefined, 'Auditoria do fechamento registrada no attendant_audit_log');
  assert.equal(closingAudit.attendant_id, attendantMember.id, 'ID do atendente registrado na auditoria');
  assert.equal(closingAudit.device_id, 'DEV_ATENDENTE_VALIDO_01', 'Aparelho registrado na auditoria');
  console.log('✅ SUCESSO: Teste 14 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 15: Atendente não consegue alterar a configuração de notificações
  // --------------------------------------------------------------------------
  console.log('15. Testando: Atendente não consegue alterar a configuração de notificações...');
  const res15 = await fetch(`${baseUrl}/kiosks/${kioskA}/notifications/config`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${activeAttendantToken}`,
    },
    body: JSON.stringify({
      notificationTarget: 'responsavel_apenas',
    }),
  });
  assert.equal(res15.status, 403, 'Atendente deve receber HTTP 403 ao tentar alterar configuração de notificações');
  console.log('✅ SUCESSO: Teste 15 passou!\n');

  // --------------------------------------------------------------------------
  // TESTE 16: Responsável consegue alterar a configuração
  // --------------------------------------------------------------------------
  console.log('16. Testando: Responsável consegue alterar a configuração de notificações...');
  const res16 = await fetch(`${baseUrl}/kiosks/${kioskA}/notifications/config`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${responsibleToken}`,
    },
    body: JSON.stringify({
      notificationTarget: 'responsavel_apenas',
    }),
  });
  assert.equal(res16.status, 200, 'Responsável consegue alterar configuração de notificações com HTTP 200');
  const json16 = await res16.json();
  assert.equal(json16.config.notificationTarget, 'responsavel_apenas', 'Configuração atualizada com sucesso');

  // Consulta GET subsequente confirma persistência
  const getRes16 = await fetch(`${baseUrl}/kiosks/${kioskA}/notifications/config`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${responsibleToken}` },
  });
  assert.equal(getRes16.status, 200);
  const getJson16 = await getRes16.json();
  assert.equal(getJson16.config.notificationTarget, 'responsavel_apenas', 'Configuração persistida confirmada via GET');
  console.log('✅ SUCESSO: Teste 16 passou!\n');

  await new Promise<void>((resolve) => server.close(() => resolve()));
  await sqliteOperationsStorage.close();
  isolatedTestDb.cleanup();
  console.log('========================================================');
  console.log('TODOS OS 16 TESTES OBRIGATÓRIOS DA ETAPA 2 PASSARAM!');
  console.log('========================================================');
}

runEtapa2Tests().catch((err) => {
  isolatedTestDb.cleanup();
  console.error('\n❌ ERRO NOS TESTES DA ETAPA 2:', err);
  process.exit(1);
});
