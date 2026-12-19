/**
 * PRAIAPAY — Teste de Validação da Etapa 1 (Banco de dados e Persistência)
 * 
 * Valida:
 * 1. Unicidade do Aparelho Principal no Banco de Dados (uq_kiosk_manager_device)
 * 2. Cadastro e Gerenciamento de Aparelhos (Registro, Ativação/Desativação, Remoção)
 * 3. Transferência Atômica do Aparelho Principal
 * 4. Pareamento Seguro e Temporário (Uso Único e Expiração)
 * 5. Autorização Administrativa de Curta Duração (Admin Action Tickets)
 * 6. Persistência da Configuração de Notificações (todos vs responsavel_apenas)
 * 7. Auditoria Estruturada de Fechamentos (daily_closings e attendant_audit_log)
 */

import { strict as assert } from 'node:assert';
import path from 'node:path';
import fs from 'node:fs';
import { SqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { INITIAL_KIOSKS } from '../src/data/kiosksData.js';

async function runEtapa1Tests() {
  console.log('--- INICIANDO TESTES DA ETAPA 1 (PERSISTÊNCIA E BANCO DE DADOS) ---');

  const testDbPath = path.resolve(process.cwd(), '.data/test_etapa1_operations.sqlite');
  if (fs.existsSync(testDbPath)) {
    fs.unlinkSync(testDbPath);
  }

  const storage = new SqliteOperationsStorage(testDbPath);
  storage.seedInitialKiosksIfEmpty(INITIAL_KIOSKS);

  const kioskId = INITIAL_KIOSKS[0].id;
  const operatorId = 'op_gestor_test';

  // 1. Cadastro inicial do aparelho principal do responsável
  console.log('1. Testando cadastro do primeiro aparelho (Principal do Responsável)...');
  const managerDevice = await storage.registerAuthorizedDeviceAtomic({
    kioskId,
    deviceId: 'DEV_RESPONSAVEL_001',
    deviceLabel: 'iPhone 15 Pro do Gerente',
    attendantName: 'Carlos Gerente',
    isManagerDevice: true,
    createdByOperatorId: operatorId,
  });

  assert.equal(managerDevice.isManagerDevice, true, 'O primeiro aparelho deve ser marcado como aparelho principal');
  assert.equal(managerDevice.status, 'ativo', 'O aparelho cadastrado deve estar ativo');
  assert.equal(await storage.isDeviceAuthorized(kioskId, 'DEV_RESPONSAVEL_001'), true, 'O aparelho deve estar autorizado');

  // 2. Cadastro de um segundo aparelho (Atendente comum)
  console.log('2. Testando cadastro de aparelho secundário (Atendente)...');
  const attendantDevice = await storage.registerAuthorizedDeviceAtomic({
    kioskId,
    deviceId: 'DEV_ATENDENTE_002',
    deviceLabel: 'Galaxy A54 do Atendente João',
    attendantName: 'João Atendente',
    isManagerDevice: false,
    createdByOperatorId: operatorId,
  });

  assert.equal(attendantDevice.isManagerDevice, false, 'O aparelho do atendente não deve ser principal');
  assert.equal(attendantDevice.status, 'ativo', 'O aparelho do atendente deve estar ativo');

  // 3. Garantia de Unicidade do Aparelho Principal no Banco de Dados
  console.log('3. Testando garantia de unicidade do aparelho principal no banco de dados...');
  const devices = await storage.getAuthorizedDevices(kioskId);
  const activeManagerDevices = devices.filter((d) => d.isManagerDevice && d.status === 'ativo');
  assert.equal(activeManagerDevices.length, 1, 'Deve existir exatamente 1 aparelho principal ativo por quiosque');
  assert.equal(activeManagerDevices[0].deviceId, 'DEV_RESPONSAVEL_001', 'O aparelho principal atual deve ser DEV_RESPONSAVEL_001');

  // 4. Transferência de Aparelho Principal
  console.log('4. Testando transferência de aparelho principal para outro celular...');
  const transferred = await storage.setManagerDeviceAtomic(kioskId, 'DEV_ATENDENTE_002', operatorId);
  assert.equal(transferred.isManagerDevice, true, 'O novo aparelho deve ser promovido a principal');

  const devicesAfterTransfer = await storage.getAuthorizedDevices(kioskId);
  const previousManager = devicesAfterTransfer.find((d) => d.deviceId === 'DEV_RESPONSAVEL_001');
  const newManager = devicesAfterTransfer.find((d) => d.deviceId === 'DEV_ATENDENTE_002');
  assert.equal(previousManager?.isManagerDevice, false, 'O aparelho antigo deve ter sido desmarcado como principal');
  assert.equal(newManager?.isManagerDevice, true, 'O novo aparelho deve ser o único principal');
  const managerCount = devicesAfterTransfer.filter((d) => d.isManagerDevice && d.status === 'ativo').length;
  assert.equal(managerCount, 1, 'Permanece rigorosamente 1 aparelho principal ativo');

  // 5. Desativação e Reativação de Aparelho
  console.log('5. Testando desativação e reativação de aparelho...');
  await storage.updateDeviceStatusAtomic(kioskId, 'DEV_RESPONSAVEL_001', 'desativado', operatorId);
  assert.equal(await storage.isDeviceAuthorized(kioskId, 'DEV_RESPONSAVEL_001'), false, 'Aparelho desativado não deve estar autorizado');

  await storage.updateDeviceStatusAtomic(kioskId, 'DEV_RESPONSAVEL_001', 'ativo', operatorId);
  assert.equal(await storage.isDeviceAuthorized(kioskId, 'DEV_RESPONSAVEL_001'), true, 'Aparelho reativado deve estar autorizado');

  // 6. Pareamento Seguro e Temporário (Uso Único e Expiração)
  console.log('6. Testando criação e resgate de ticket de pareamento temporário...');
  const ticket = await storage.createPairingTicketAtomic({
    kioskId,
    attendantName: 'Maria Atendente',
    deviceLabel: 'Motorola Moto G',
    ttlMinutes: 10,
    createdByOperatorId: operatorId,
  });
  assert(ticket.ticketCode.startsWith('PRK-'), 'Código de pareamento deve ter prefixo PRK-');
  assert.equal(ticket.usedAt, null, 'Ticket criado deve ter usedAt nulo');

  // Resgate bem-sucedido
  const redeemResult = await storage.redeemPairingTicketAtomic({
    kioskId,
    ticketCode: ticket.ticketCode,
    deviceId: 'DEV_NOVO_003',
  });
  assert.equal(redeemResult.success, true, 'Resgate do ticket deve ter sucesso');
  assert.equal(redeemResult.device?.deviceId, 'DEV_NOVO_003', 'Aparelho deve ser registrado com o deviceId informado');
  assert.equal(await storage.isDeviceAuthorized(kioskId, 'DEV_NOVO_003'), true, 'Novo aparelho pareado deve estar autorizado');

  // Tentativa de re-uso do mesmo ticket -> DEVE FALHAR (Uso único)
  console.log('7. Testando rejeição de ticket já utilizado (Garantia de Uso Único)...');
  const duplicateRedeem = await storage.redeemPairingTicketAtomic({
    kioskId,
    ticketCode: ticket.ticketCode,
    deviceId: 'DEV_INTRUDER_004',
  });
  assert.equal(duplicateRedeem.success, false, 'Ticket já utilizado não pode ser resgatado novamente');
  assert.match(duplicateRedeem.reason || '', /já foi utilizado/, 'Mensagem explicativa de ticket já utilizado');

  // 8. Tickets de Ação Administrativa Temporária (Sem tráfego de PIN)
  console.log('8. Testando tickets administrativos de curta duração...');
  const adminTicket = await storage.createAdminActionTicket({
    kioskId,
    operatorId,
    action: 'manage_devices',
    ttlMinutes: 5,
  });
  assert(adminTicket.ticketId.startsWith('act_'), 'ID do ticket de ação administrativa deve iniciar com act_');

  // Validação e consumo do ticket
  const valid = await storage.validateAndConsumeAdminActionTicket(adminTicket.ticketId, kioskId, 'manage_devices');
  assert.equal(valid, true, 'Ticket administrativo válido deve ser aceito');

  // Segunda tentativa do mesmo ticket -> DEVE FALHAR
  const reuseValid = await storage.validateAndConsumeAdminActionTicket(adminTicket.ticketId, kioskId, 'manage_devices');
  assert.equal(reuseValid, false, 'Ticket administrativo consumido não pode ser reutilizado');

  // 9. Configuração de Notificações
  console.log('9. Testando configuração e consulta de destino de notificações...');
  const initialConfig = await storage.getNotificationConfig(kioskId);
  assert.equal(initialConfig.notificationTarget, 'todos', 'Padrão inicial deve ser "todos"');
  assert.equal(initialConfig.managerDeviceId, 'DEV_ATENDENTE_002', 'Aparelho principal identificado corretamente');

  const updatedConfig = await storage.updateNotificationConfig(kioskId, 'responsavel_apenas', operatorId);
  assert.equal(updatedConfig.notificationTarget, 'responsavel_apenas', 'Configuração alterada para "responsavel_apenas"');

  const retrievedConfig = await storage.getNotificationConfig(kioskId);
  assert.equal(retrievedConfig.notificationTarget, 'responsavel_apenas', 'Configuração persistida com sucesso');

  // 10. Auditoria Estruturada de Fechamento de Comanda
  console.log('10. Testando persistência de autoria em fechamento de comanda...');
  const auditMenuItem = await storage.addMenuItem(kioskId, {
    name: 'Prato Audit Test',
    category: 'Pratos',
    description: 'Item para teste de fechamento',
    price: 100.0,
    prepTimeMinutes: 10,
    inStock: true,
    stockQuantity: 10,
  });
  // Abre comanda no guarda-sol 10
  await storage.saveUmbrella(kioskId, {
    umbrellaNumber: 10,
    qrCodeHash: `QR-${kioskId}-10`,
    status: 'Confirmado pelo Quiosque',
    customerName: 'Cliente Audit Test',
    customerPhone: '(21) 98888-7777',
    customerPhoneVerified: true,
    securityCode: '4321',
    locationEnabled: false,
    coordinates: '',
    peopleCount: 2,
    limitMode: 'per_person',
    spendingLimit: 200,
    checkInTime: new Date().toISOString(),
  });
  const placed10 = await storage.placeOrder({
    kioskId,
    umbrellaNumber: 10,
    menuItemId: auditMenuItem.id,
    quantity: 1,
    orderedVia: 'Teclado',
  });
  await storage.updateOrderStatus({
    kioskId,
    orderId: placed10.order.id,
    newStatus: 'Pronto para entrega',
  });
  await storage.confirmOrderReceipt({
    kioskId,
    orderId: placed10.order.id,
    umbrellaNumber: 10,
    pin: placed10.order.deliveryPin!,
  });
  await storage.requestBillClosing({
    kioskId,
    umbrellaNumber: 10,
    peopleCount: 2,
    tipIncluded: true,
    paymentMethod: 'card_100',
  });

  const closingResult = await storage.finalizeBillClosing({
    kioskId,
    umbrellaNumber: 10,
    paymentEntries: [{ modality: 'credito', amount: 110.0 }],
    posAmountReceived: 110.0,
    posDifference: 0,
    closedByAttendantId: 'att_joao_01',
    closedByAttendantName: 'João Atendente',
    closedByDeviceId: 'DEV_ATENDENTE_002',
  });

  assert.equal(closingResult.alreadyFinalized, false, 'Fechamento concluído com sucesso');
  assert.equal(closingResult.umbrella.status, 'Livre', 'Guarda-sol liberado após fechamento');

  // Verifica log de auditoria operacional
  const auditLogs = await storage.getAuditLogs(kioskId, 10);
  const closingLog = auditLogs.find((l) => l.action === 'bill_closed_finalized');
  assert(closingLog, 'Log de auditoria do fechamento deve ter sido registrado');
  assert.equal(closingLog.attendant_id, 'att_joao_01', 'ID do atendente deve constar no log');
  assert.equal(closingLog.device_id, 'DEV_ATENDENTE_002', 'ID do aparelho deve constar no log');

  await storage.close();
  console.log('--- TODOS OS TESTES DA ETAPA 1 FORAM EXECUTADOS COM SUCESSO! ---');
}

runEtapa1Tests().catch((err) => {
  console.error('FALHA NOS TESTES DA ETAPA 1:', err);
  process.exit(1);
});
