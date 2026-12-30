/**
 * PRAIAPAY — Testes Completos: Bloqueio e Suspensão Global de Clientes (Superadmin)
 *
 * Cobre SQLite, PostgreSQL (PGlite + migração 018_customer_global_restrictions.sql),
 * API HTTP ponta a ponta (adminRouter, verificationRouter, operationsRouter) e SSR:
 *
 * 1. Controle de acesso exclusivo superadmin (401 sem auth, 403 analista, auditor, operador, cliente).
 * 2. Validação de justificativa obrigatória e CPF/telefone inválidos (400).
 * 3. Pesquisa normalizada por CPF e telefone (com/sem formatação e +55) com mascaramento LGPD.
 * 4. Bloqueio por CPF (em múltiplos quiosques e múltiplos dispositivos, impedindo check-in e pedidos).
 * 5. Bloqueio por telefone (com/sem +55 e pontuação) em OTP send/verify/token validate, check-in e pedidos.
 * 6. Suspensão e reativação global de cliente.
 * 7. Desbloqueio global de cliente.
 * 8. Preservação de comandas, pedidos e histórico existentes + acesso operacional do atendente mantido.
 * 9. Unicidade e concorrência (chamadas paralelas não duplicam restrições).
 * 10. Persistência e auditoria em PostgreSQL (PGlite) sem CPF/telefone em texto claro em logs.
 * 11. Renderização SSR de AdminCustomerRestrictionsPanel (superadmin vs não-superadmin).
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';

const testDbFilename = `test_customer_restrictions_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

// Gera CPF matematicamente válido a partir dos 9 primeiros dígitos
function makeValidCpf(base9: string): string {
  const digits = base9.replace(/\D/g, '').slice(0, 9).split('').map(Number);
  const calcDigit = (arr: number[], factorStart: number) => {
    const sum = arr.reduce((acc, d, idx) => acc + d * (factorStart - idx), 0);
    const rem = (sum * 10) % 11;
    return rem === 10 ? 0 : rem;
  };
  const d1 = calcDigit(digits, 10);
  const d2 = calcDigit([...digits, d1], 11);
  return `${digits.join('')}${d1}${d2}`;
}

function formatCpf(cpf: string): string {
  return `${cpf.slice(0, 3)}.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-${cpf.slice(9, 11)}`;
}

function formatPhone(phone: string): string {
  return `(${phone.slice(0, 2)}) ${phone.slice(2, 7)}-${phone.slice(7, 11)}`;
}

async function run() {
  console.log('\n================================================================================');
  console.log('🛡️ TESTES — BLOQUEIO E SUSPENSÃO GLOBAL DE CLIENTES (SQLite + PG + HTTP + SSR)');
  console.log('================================================================================\n');

  const expressModule = await import('express');
  const { adminRouter } = await import('../src/server/adminRoutes.js');
  const { verificationRouter } = await import('../src/server/verificationRoutes.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { PostgresOperationsStorage } = await import('../src/server/storage/PostgresOperationsStorage.js');
  const { OperationsStorageFactory } = await import('../src/server/storage/storageFactory.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { runPendingMigrations } = await import('../src/db/migrator.js');
  const { AdminApiClient } = await import('../src/services/adminApiClient.js');
  const { AdminCustomerRestrictionsPanel } = await import(
    '../src/components/AdminCustomerRestrictionsPanel.js'
  );

  await sqliteOperationsStorage.assertSchemaReady();

  // Express app real montando as 3 rotas
  const app = expressModule.default();
  app.use(expressModule.default.json());
  app.use('/api/admin', adminRouter);
  app.use('/api/verification', verificationRouter);
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  server.keepAliveTimeout = 60_000;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}/api`;

  let pgCleanup: (() => Promise<void>) | null = null;
  let syntheticIpCounter = 1;
  const nextIp = () =>
    `10.30.${Math.floor(syntheticIpCounter / 250)}.${(syntheticIpCounter++ % 250) + 1}`;

  const makeProof = (phone: string, umbrellaNumber: number) => {
    const digits = phone.replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
    const hash = crypto.createHash('sha256').update(digits).digest('hex');
    return serverVerificationService.generateServerToken(
      'cliente',
      String(umbrellaNumber),
      'phone',
      hash,
      '(21) 9****-0000',
      Date.now()
    );
  };

  try {
    // ------------------------------------------------------------------------
    // SETUP: 2 quiosques, operador, 3 admins (superadmin, analista, auditor)
    // ------------------------------------------------------------------------
    const kioskA = `kiosk_cust_a_${Date.now()}`;
    const kioskB = `kiosk_cust_b_${Date.now()}`;

    await sqliteOperationsStorage.createKiosk({
      id: kioskA,
      code: 'CSTA',
      name: 'Quiosque Teste A',
      legalName: 'Quiosque Teste A LTDA',
      documentNumber: '11.222.333/0001-55',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99000-0001',
      totalUmbrellas: 20,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'kioska@praiapay.com.br',
      managerPin: '4826',
    } as any);

    await sqliteOperationsStorage.createKiosk({
      id: kioskB,
      code: 'CSTB',
      name: 'Quiosque Teste B',
      legalName: 'Quiosque Teste B LTDA',
      documentNumber: '11.222.333/0001-66',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99000-0002',
      totalUmbrellas: 20,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'kioskb@praiapay.com.br',
      managerPin: '4827',
    } as any);

    const productA = await sqliteOperationsStorage.addMenuItem(kioskA, {
      name: 'Água de Coco Teste',
      description: '500ml gelada',
      price: 15,
      category: 'Bebidas',
      prepTimeMinutes: 2,
      inStock: true,
      stockQuantity: 100,
    });
    const productB = await sqliteOperationsStorage.addMenuItem(kioskB, {
      name: 'Caipirinha Teste',
      description: 'Limão',
      price: 25,
      category: 'Bebidas',
      prepTimeMinutes: 4,
      inStock: true,
      stockQuantity: 100,
    });
    assert.ok(productA.id && productB.id);

    const opA = await sqliteOperationsStorage.createOperatorAccount({
      kioskId: kioskA,
      username: `op_cust_a_${Date.now()}`,
      password: 'Password!12345',
      role: 'proprietario',
      name: 'Atendente Quiosque A',
    });

    const superAdmin = await sqliteOperationsStorage.createAdminUser({
      email: `super_cust_${Date.now()}@praiapay.com.br`,
      name: 'Superadmin Restricoes',
      role: 'superadmin',
      password: 'SuperAdmin#2026!Valid',
    });
    const analystAdmin = await sqliteOperationsStorage.createAdminUser({
      email: `analista_cust_${Date.now()}@praiapay.com.br`,
      name: 'Analista Restricoes',
      role: 'analista_cadastral',
      password: 'Analyst#2026!Valid',
    });
    const auditorAdmin = await sqliteOperationsStorage.createAdminUser({
      email: `auditor_cust_${Date.now()}@praiapay.com.br`,
      name: 'Auditor Restricoes',
      role: 'auditor_financeiro',
      password: 'Auditor#2026!Valid',
    });

    const superClient = new AdminApiClient(`${baseUrl}/admin`);
    const analystClient = new AdminApiClient(`${baseUrl}/admin`);
    const auditorClient = new AdminApiClient(`${baseUrl}/admin`);

    assert.equal((await superClient.login(superAdmin.email, 'SuperAdmin#2026!Valid')).success, true);
    assert.equal((await analystClient.login(analystAdmin.email, 'Analyst#2026!Valid')).success, true);
    assert.equal((await auditorClient.login(auditorAdmin.email, 'Auditor#2026!Valid')).success, true);

    const operatorTokenKioskA = sessionService.createOperatorToken({
      operatorId: opA.id,
      kioskId: kioskA,
      role: 'proprietario',
      name: opA.name,
      tokenVersion: opA.tokenVersion ?? 1,
    });

    const customerPhone1 = '21988881111';
    const customerCpf1 = makeValidCpf('529982247'); // CPF válido
    const customerPhone2 = '21977772222';
    const customerCpf2 = makeValidCpf('111444777'); // CPF válido diferente

    // ------------------------------------------------------------------------
    // TESTE 1: RBAC — apenas superadmin pode acessar rotas de restrição
    // ------------------------------------------------------------------------
    console.log('--- Teste 1: Acesso exclusivo do superadmin ---');
    const unauthClient = new AdminApiClient(`${baseUrl}/admin`);
    assert.equal((await unauthClient.searchCustomers(customerCpf1)).statusCode, 401);
    assert.equal((await unauthClient.getCustomerRestrictions()).statusCode, 401);
    assert.equal(
      (
        await unauthClient.applyCustomerRestrictionAction({
          action: 'bloquear',
          cpf: customerCpf1,
          justification: 'Tentativa sem autenticacao',
        })
      ).statusCode,
      401
    );

    assert.equal((await analystClient.searchCustomers(customerCpf1)).statusCode, 403);
    assert.equal((await analystClient.getCustomerRestrictions()).statusCode, 403);
    assert.equal((await analystClient.getCustomerRestrictionAuditLogs()).statusCode, 403);
    assert.equal(
      (
        await analystClient.applyCustomerRestrictionAction({
          action: 'bloquear',
          cpf: customerCpf1,
          justification: 'Analista nao pode bloquear',
        })
      ).statusCode,
      403
    );

    assert.equal((await auditorClient.searchCustomers(customerCpf1)).statusCode, 403);
    assert.equal((await auditorClient.getCustomerRestrictions()).statusCode, 403);
    assert.equal((await auditorClient.getCustomerRestrictionAuditLogs()).statusCode, 403);
    assert.equal(
      (
        await auditorClient.applyCustomerRestrictionAction({
          action: 'suspender',
          phone: customerPhone1,
          justification: 'Auditor nao pode suspender',
        })
      ).statusCode,
      403
    );

    // Token de operador de quiosque também deve ser rejeitado
    const opAttempt = await fetch(`${baseUrl}/admin/customers/restrictions`, {
      headers: { Authorization: `Bearer ${operatorTokenKioskA}` },
    });
    assert.ok(
      opAttempt.status === 401 || opAttempt.status === 403,
      `Operador não pode acessar restrições de clientes (recebeu ${opAttempt.status})`
    );
    console.log('✅ Teste 1 passou.\n');

    // ------------------------------------------------------------------------
    // TESTE 2: Validações de entrada (justificativa obrigatória, CPF/tel inválidos)
    // ------------------------------------------------------------------------
    console.log('--- Teste 2: Justificativa obrigatória e validação de dados ---');
    const missingJust = await superClient.applyCustomerRestrictionAction({
      action: 'bloquear',
      cpf: customerCpf1,
      justification: 'curta'.slice(0, 3),
    });
    assert.equal(missingJust.success, false);
    assert.equal(missingJust.statusCode, 400);

    const badCpf = await superClient.applyCustomerRestrictionAction({
      action: 'bloquear',
      cpf: '12345678900',
      justification: 'Tentativa com CPF invalido',
    });
    assert.equal(badCpf.success, false);
    assert.equal(badCpf.statusCode, 400);

    const noId = await superClient.applyCustomerRestrictionAction({
      action: 'bloquear',
      justification: 'Sem informar nenhum identificador',
    });
    assert.equal(noId.success, false);
    assert.equal(noId.statusCode, 400);
    console.log('✅ Teste 2 passou.\n');

    // ------------------------------------------------------------------------
    // TESTE 3: Check-in legítimo antes da restrição + pedido + pesquisa normalizada
    // ------------------------------------------------------------------------
    console.log('--- Teste 3: Check-in prévio, pedido e pesquisa normalizada (LGPD) ---');
    const proof1 = makeProof(customerPhone1, 10);
    const checkinRes1 = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': nextIp() },
      body: JSON.stringify({
        kioskId: kioskA,
        umbrellaNumber: 10,
        customerName: 'Cliente Teste Restricao',
        customerPhone: formatPhone(customerPhone1),
        customerCpf: formatCpf(customerCpf1),
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 500,
        customerPhoneProof: proof1,
        registeredDeviceId: 'device-alpha',
      }),
    });
    const checkinJson1 = await checkinRes1.json();
    assert.equal(checkinRes1.status, 200, `Check-in inicial falhou: ${JSON.stringify(checkinJson1)}`);
    const clientToken1 = checkinJson1.comandaToken;
    assert.ok(clientToken1, 'Check-in deve retornar comandaToken');

    // Cliente envia 1 pedido antes do bloqueio
    const orderBeforeRes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken1}`,
        'x-comanda-token': clientToken1,
      },
      body: JSON.stringify({
        kioskId: kioskA,
        umbrellaNumber: 10,
        menuItemId: productA.id,
        quantity: 1,
        clientOrderKey: `pre-block-order-${Date.now()}`,
      }),
    });
    const orderBeforeJson = await orderBeforeRes.json();
    assert.equal(orderBeforeRes.status, 201, `Pedido pré-bloqueio falhou: ${JSON.stringify(orderBeforeJson)}`);
    const existingOrderId = orderBeforeJson.order.id;

    // Pesquisa por CPF formatado, sem formatação, telefone formatado e +55
    for (const q of [
      formatCpf(customerCpf1),
      customerCpf1,
      formatPhone(customerPhone1),
      `+55 ${formatPhone(customerPhone1)}`,
    ]) {
      const searchRes = await superClient.searchCustomers(q);
      assert.equal(searchRes.success, true, `Pesquisa falhou para "${q}": ${searchRes.errorMessage}`);
      assert.ok((searchRes.data?.customers.length || 0) >= 1, `Esperava resultado para "${q}"`);
      const serialized = JSON.stringify(searchRes.data);
      assert.equal(serialized.includes(customerCpf1), false, 'CPF em texto claro vazou na pesquisa!');
      assert.equal(serialized.includes(customerPhone1), false, 'Telefone em texto claro vazou na pesquisa!');
    }
    console.log('✅ Teste 3 passou.\n');

    // ------------------------------------------------------------------------
    // TESTE 4: Bloqueio por CPF — impede check-in e pedidos em outro quiosque/dispositivo
    //          MAS preserva comanda existente e acesso do atendente
    // ------------------------------------------------------------------------
    console.log('--- Teste 4: Bloqueio por CPF + proteção de comanda existente ---');
    const blockCpfRes = await superClient.applyCustomerRestrictionAction({
      action: 'bloquear',
      cpf: formatCpf(customerCpf1),
      customerName: 'Cliente Teste Restricao',
      justification: 'Suspeita confirmada de fraude em chargeback.',
    });
    assert.equal(blockCpfRes.success, true, blockCpfRes.errorMessage);
    assert.equal(blockCpfRes.data?.status, 'bloqueado');

    // Tenta check-in no quiosque B (outro quiosque e outro dispositivo) com o mesmo CPF
    const proofOtherPhone = makeProof('21966663333', 11);
    const blockedCheckinB = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': nextIp() },
      body: JSON.stringify({
        kioskId: kioskB,
        umbrellaNumber: 11,
        customerName: 'Outro Nome',
        customerPhone: '21966663333',
        customerCpf: customerCpf1,
        peopleCount: 1,
        limitMode: 'total',
        spendingLimit: 300,
        customerPhoneProof: proofOtherPhone,
        registeredDeviceId: 'device-beta',
      }),
    });
    const blockedCheckinBJson = await blockedCheckinB.json();
    assert.equal(blockedCheckinB.status, 403);
    assert.equal(blockedCheckinBJson.reasonCode, 'CUSTOMER_BLOCKED');

    // Cliente já logado no quiosque A também fica impedido de fazer novos pedidos
    const blockedOrderRes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken1}`,
        'x-comanda-token': clientToken1,
      },
      body: JSON.stringify({
        kioskId: kioskA,
        umbrellaNumber: 10,
        menuItemId: productA.id,
        quantity: 1,
        clientOrderKey: `post-block-order-${Date.now()}`,
      }),
    });
    const blockedOrderJson = await blockedOrderRes.json();
    assert.equal(blockedOrderRes.status, 403);
    assert.equal(blockedOrderJson.reasonCode, 'CUSTOMER_BLOCKED');

    // Cliente também fica impedido de usar my-active e call-attendant e batch
    const blockedMyActive = await fetch(
      `${baseUrl}/comandas/my-active?kioskId=${kioskA}&umbrellaNumber=10`,
      { headers: { Authorization: `Bearer ${clientToken1}` } }
    );
    assert.equal(blockedMyActive.status, 403);

    const blockedBatch = await fetch(`${baseUrl}/orders/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${clientToken1}` },
      body: JSON.stringify({
        kioskId: kioskA,
        umbrellaNumber: 10,
        items: [{ menuItemId: productA.id, quantity: 1 }],
      }),
    });
    assert.equal(blockedBatch.status, 403);

    // ATENDENTE/OPERADOR continua acessando a comanda e o pedido existentes normalmente!
    const opOrdersRes = await fetch(`${baseUrl}/orders?kioskId=${kioskA}`, {
      headers: { Authorization: `Bearer ${operatorTokenKioskA}` },
    });
    const opOrdersJson = await opOrdersRes.json();
    assert.equal(opOrdersRes.status, 200);
    assert.ok(
      (opOrdersJson.orders || []).some((o: any) => o.id === existingOrderId),
      'Pedido existente deve permanecer acessível ao atendente!'
    );

    // Atendente NÃO pode solicitar fechamento em nome do cliente (403 CLIENT_CLOSING_REQUEST_REQUIRED)
    const opCloseReqRes = await fetch(`${baseUrl}/comandas/request-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${operatorTokenKioskA}`,
      },
      body: JSON.stringify({
        kioskId: kioskA,
        umbrellaNumber: 10,
        tipIncluded: false,
        paymentMethod: 'card_100',
      }),
    });
    const opCloseReqJson = await opCloseReqRes.json();
    assert.equal(
      opCloseReqRes.status,
      403,
      `Atendente não pode solicitar fechamento em nome do cliente (recebeu ${opCloseReqRes.status}): ${JSON.stringify(opCloseReqJson)}`
    );
    assert.equal(opCloseReqJson.errorCode, 'CLIENT_CLOSING_REQUEST_REQUIRED');

    // Enquanto o cliente bloqueado recebe 403 CUSTOMER_BLOCKED antes de qualquer regra de negócio
    const clientCloseReq = await fetch(`${baseUrl}/comandas/request-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken1}`,
      },
      body: JSON.stringify({
        kioskId: kioskA,
        umbrellaNumber: 10,
        tipIncluded: false,
        paymentMethod: 'card_100',
      }),
    });
    assert.equal(clientCloseReq.status, 403);
    assert.equal((await clientCloseReq.json()).reasonCode, 'CUSTOMER_BLOCKED');

    const clientCancelClosing = await fetch(`${baseUrl}/comandas/cancel-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken1}`,
      },
      body: JSON.stringify({ kioskId: kioskA, umbrellaNumber: 10 }),
    });
    assert.equal(clientCancelClosing.status, 403);

    // Comanda continua ativa no banco (não foi apagada nem cancelada automaticamente)
    const activeUmbrellaAfterBlock = await sqliteOperationsStorage.getUmbrella(kioskA, 10);
    assert.equal(activeUmbrellaAfterBlock?.status, 'Confirmado pelo Quiosque');
    assert.ok(activeUmbrellaAfterBlock?.activeSaleId, 'activeSaleId deve permanecer preservado');
    console.log('✅ Teste 4 passou.\n');

    // ------------------------------------------------------------------------
    // TESTE 5: Desbloqueio por CPF restaura acesso global
    // ------------------------------------------------------------------------
    console.log('--- Teste 5: Desbloqueio restaura acesso ---');
    const unblockCpfRes = await superClient.applyCustomerRestrictionAction({
      action: 'desbloquear',
      cpf: customerCpf1,
      justification: 'Cliente comprovou regularidade após análise manual.',
    });
    assert.equal(unblockCpfRes.success, true);
    assert.equal(unblockCpfRes.data?.status, 'ativo');

    const restoredOrderRes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientToken1}`,
      },
      body: JSON.stringify({
        kioskId: kioskA,
        umbrellaNumber: 10,
        menuItemId: productA.id,
        quantity: 1,
        clientOrderKey: `after-unblock-${Date.now()}`,
      }),
    });
    assert.equal(restoredOrderRes.status, 201, 'Após desbloqueio, cliente deve voltar a fazer pedidos');
    console.log('✅ Teste 5 passou.\n');

    // ------------------------------------------------------------------------
    // TESTE 6: Bloqueio por telefone — OTP send, token validate, check-in em outro quiosque/dispositivo
    // ------------------------------------------------------------------------
    console.log('--- Teste 6: Bloqueio por telefone (OTP + múltiplos quiosques/dispositivos) ---');
    const blockPhoneRes = await superClient.applyCustomerRestrictionAction({
      action: 'bloquear',
      phone: `+55 ${formatPhone(customerPhone2)}`,
      justification: 'Telefone associado a múltiplos episódios de abuso.',
    });
    assert.equal(blockPhoneRes.success, true);
    assert.equal(blockPhoneRes.data?.status, 'bloqueado');

    // OTP send bloqueado para cliente mesmo com formatação diferente
    const otpSendBlocked = await fetch(`${baseUrl}/verification/otp/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': nextIp() },
      body: JSON.stringify({
        targetType: 'cliente',
        targetId: '12',
        phoneNumber: customerPhone2,
        channel: 'whatsapp',
      }),
    });
    const otpSendBlockedJson = await otpSendBlocked.json();
    assert.equal(otpSendBlocked.status, 403);
    assert.equal(otpSendBlockedJson.reasonCode, 'CUSTOMER_BLOCKED');

    // Token previamente emitido também é recusado em /token/validate
    const oldProof2 = makeProof(customerPhone2, 12);
    const validateBlocked = await fetch(`${baseUrl}/verification/token/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverToken: oldProof2,
        expectedTargetType: 'cliente',
        expectedTargetId: '12',
      }),
    });
    const validateBlockedJson = await validateBlocked.json();
    assert.equal(validateBlocked.status, 403);
    assert.equal(validateBlockedJson.reasonCode, 'CUSTOMER_BLOCKED');

    // Check-in bloqueado no quiosque B (outro quiosque, outro dispositivo)
    const checkinPhoneBlocked = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': nextIp() },
      body: JSON.stringify({
        kioskId: kioskB,
        umbrellaNumber: 12,
        customerName: 'Cliente Tel Bloqueado',
        customerPhone: formatPhone(customerPhone2),
        peopleCount: 1,
        limitMode: 'total',
        spendingLimit: 300,
        customerPhoneProof: oldProof2,
        registeredDeviceId: 'device-gamma',
      }),
    });
    assert.equal(checkinPhoneBlocked.status, 403);
    console.log('✅ Teste 6 passou.\n');

    // ------------------------------------------------------------------------
    // TESTE 7: Suspensão e reativação
    // ------------------------------------------------------------------------
    console.log('--- Teste 7: Suspensão e reativação ---');
    const suspendRes = await superClient.applyCustomerRestrictionAction({
      action: 'suspender',
      phone: customerPhone2,
      justification: 'Suspensão preventiva para conferência de contestação.',
    });
    assert.equal(suspendRes.success, true);
    assert.equal(suspendRes.data?.status, 'suspenso');

    const suspendedOtp = await fetch(`${baseUrl}/verification/otp/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': nextIp() },
      body: JSON.stringify({
        targetType: 'cliente',
        targetId: '13',
        phoneNumber: customerPhone2,
        channel: 'whatsapp',
      }),
    });
    const suspendedOtpJson = await suspendedOtp.json();
    assert.equal(suspendedOtp.status, 403);
    assert.equal(suspendedOtpJson.reasonCode, 'CUSTOMER_SUSPENDED');

    const reactivateRes = await superClient.applyCustomerRestrictionAction({
      action: 'reativar',
      phone: customerPhone2,
      justification: 'Contestação encerrada a favor do cliente.',
    });
    assert.equal(reactivateRes.success, true);
    assert.equal(reactivateRes.data?.status, 'ativo');

    const reactivatedOtp = await fetch(`${baseUrl}/verification/otp/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': nextIp() },
      body: JSON.stringify({
        targetType: 'cliente',
        targetId: '13',
        phoneNumber: customerPhone2,
        channel: 'whatsapp',
      }),
    });
    assert.equal(reactivatedOtp.status, 200, 'Após reativação, OTP deve voltar a funcionar');
    console.log('✅ Teste 7 passou.\n');

    // ------------------------------------------------------------------------
    // TESTE 8: Concorrência e unicidade no PostgreSQL (PGlite) + Auditoria LGPD
    // ------------------------------------------------------------------------
    console.log('--- Teste 8: PostgreSQL (PGlite), migração 018, concorrência e auditoria LGPD ---');
    const pgTmp = await createIsolatedTempPostgresPool();
    pgCleanup = pgTmp.cleanup;
    const pgPool = pgTmp.pool;

    await runPendingMigrations(pgPool);
    const pgStorage = new PostgresOperationsStorage(pgPool);
    await pgStorage.assertSchemaReady();

    // Verifica que a tabela customer_restrictions e a coluna customer_cpf_hash existem
    const colCheck = await pgPool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'umbrellas' AND column_name = 'customer_cpf_hash'`
    );
    assert.equal(colCheck.rows.length, 1, 'Coluna umbrellas.customer_cpf_hash deve existir no PG');

    const tblCheck = await pgPool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_name = 'customer_restrictions'`
    );
    assert.equal(tblCheck.rows.length, 1, 'Tabela customer_restrictions deve existir no PG');

    // Aplica operações concorrentes no mesmo CPF e telefone
    const concurrentResults = await Promise.all([
      pgStorage.applyCustomerRestrictionAtomic({
        action: 'bloquear',
        cpf: customerCpf2,
        phone: customerPhone2,
        customerName: 'Cliente PG Concorrencia',
        justification: 'Bloqueio concorrente 1 para validação de unicidade.',
        adminId: superAdmin.id,
        adminName: superAdmin.name,
        adminEmail: superAdmin.email,
      }),
      pgStorage.applyCustomerRestrictionAtomic({
        action: 'suspender',
        cpf: customerCpf2,
        phone: customerPhone2,
        customerName: 'Cliente PG Concorrencia',
        justification: 'Suspensão concorrente 2 para validação de unicidade.',
        adminId: superAdmin.id,
        adminName: superAdmin.name,
        adminEmail: superAdmin.email,
      }),
    ]);
    assert.equal(concurrentResults.length, 2);

    const rowCountRes = await pgPool.query(`SELECT COUNT(*)::int AS total FROM customer_restrictions`);
    assert.equal(
      rowCountRes.rows[0].total,
      2,
      'Deve existir exatamente 1 registro para CPF e 1 registro para telefone (sem duplicatas)'
    );

    // Verifica trilha de auditoria no PG sem CPF/telefone em texto claro
    const auditRows = await pgStorage.getAdminAuditLogs({ targetType: 'customer', limit: 20 });
    assert.ok(auditRows.length >= 2, 'Auditoria PG deve registrar as ações de restrição');
    const serializedAudit = JSON.stringify(auditRows);
    assert.equal(serializedAudit.includes(customerCpf2), false, 'CPF em texto claro vazou na auditoria PG!');
    assert.equal(serializedAudit.includes(customerPhone2), false, 'Telefone em texto claro vazou na auditoria PG!');

    // Verifica bloqueio global no factory apontando para PG
    OperationsStorageFactory.setTestStorageOverride(pgStorage);
    try {
      const checkPgCpf = await pgStorage.checkCustomerRestriction({ cpf: formatCpf(customerCpf2) });
      assert.equal(checkPgCpf.restricted, true);
      const checkPgPhone = await pgStorage.checkCustomerRestriction({
        phone: `+55 ${formatPhone(customerPhone2)}`,
      });
      assert.equal(checkPgPhone.restricted, true);

      // Reativa ambos no PG e confirma liberação
      await pgStorage.applyCustomerRestrictionAtomic({
        action: 'desbloquear',
        cpf: customerCpf2,
        phone: customerPhone2,
        justification: 'Liberação final do cliente de teste no PG.',
        adminId: superAdmin.id,
        adminName: superAdmin.name,
        adminEmail: superAdmin.email,
      });
      const checkPgAfter = await pgStorage.checkCustomerRestriction({
        cpf: customerCpf2,
        phone: customerPhone2,
      });
      assert.equal(checkPgAfter.restricted, false);
    } finally {
      OperationsStorageFactory.setTestStorageOverride(null);
    }

    // Também testa pesquisa no PG
    const pgSearch = await pgStorage.searchCustomersForAdmin(formatPhone(customerPhone2));
    assert.ok(pgSearch.length >= 1, 'Pesquisa PG deve localizar o cliente pelo telefone formatado');
    assert.equal(JSON.stringify(pgSearch).includes(customerPhone2), false);
    assert.equal(JSON.stringify(pgSearch).includes(customerCpf2), false);
    console.log('✅ Teste 8 passou.\n');

    // ------------------------------------------------------------------------
    // TESTE 9: Renderização SSR do componente AdminCustomerRestrictionsPanel
    // ------------------------------------------------------------------------
    console.log('--- Teste 9: Renderização SSR (superadmin vs não-superadmin) ---');
    const superMarkup = renderToStaticMarkup(
      React.createElement(AdminCustomerRestrictionsPanel, { adminRole: 'superadmin' })
    );
    assert.ok(superMarkup.includes('admin-customers-section'));
    assert.ok(superMarkup.includes('Bloqueio e Suspensão Global de Clientes'));

    const analystMarkup = renderToStaticMarkup(
      React.createElement(AdminCustomerRestrictionsPanel, { adminRole: 'analista_cadastral' })
    );
    assert.ok(analystMarkup.includes('customers-permission-denied'));
    assert.ok(analystMarkup.includes('Acesso exclusivo do superadmin'));
    console.log('✅ Teste 9 passou.\n');

    // ------------------------------------------------------------------------
    // TESTE 10: Auditoria via HTTP e proteção de logs (SQLite)
    // ------------------------------------------------------------------------
    console.log('--- Teste 10: Auditoria HTTP sanitizada ---');
    const auditHttpRes = await superClient.getCustomerRestrictionAuditLogs(50);
    assert.equal(auditHttpRes.success, true);
    assert.ok((auditHttpRes.data?.logs.length || 0) >= 4);
    const auditHttpText = JSON.stringify(auditHttpRes.data);
    assert.equal(auditHttpText.includes(customerCpf1), false);
    assert.equal(auditHttpText.includes(customerPhone1), false);
    assert.equal(auditHttpText.includes(customerPhone2), false);
    console.log('✅ Teste 10 passou.\n');

    console.log('================================================================================');
    console.log('🎉 TODOS OS 10 GRUPOS DE TESTE PASSARAM (SQLite + PostgreSQL/PGlite + HTTP + SSR)');
    console.log('================================================================================\n');
  } finally {
    if (pgCleanup) {
      await pgCleanup();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
      if (fs.existsSync(`${testDbPath}-wal`)) fs.unlinkSync(`${testDbPath}-wal`);
      if (fs.existsSync(`${testDbPath}-shm`)) fs.unlinkSync(`${testDbPath}-shm`);
    } catch {
      // ignore cleanup error
    }
  }
}

run().catch((err) => {
  console.error('❌ Falha nos testes de restrição global de clientes:', err);
  process.exit(1);
});
