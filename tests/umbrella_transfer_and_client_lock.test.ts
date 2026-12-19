import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import type { KioskProfile, OrderItemEntry, UmbrellaSession } from '../src/data/kiosksData.js';
import { MobileUmbrellaCheckIn } from '../src/components/MobileUmbrellaCheckIn.js';
import { KioskComandaDetailsScreen } from '../src/components/kiosk/KioskComandaDetailsScreen.js';

const testDbFilename = `test_umbrella_transfer_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

const EXPECTED_LOCK_MESSAGE =
  'Seu guarda-sol já está vinculado. Para mudar de lugar, solicite ajuda ao atendente.';

async function runTests() {
  console.log('\n================================================================================');
  console.log('🏖️  TESTES — BLOQUEIO DE GUARDA-SOL E TRANSFERÊNCIA SEGURA PELO ATENDENTE');
  console.log('================================================================================\n');

  const expressModule = await import('express');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { qrCodeSecurityService } = await import('../src/server/qrCodeSecurityService.js');
  const { PostgresOperationsStorage } = await import('../src/server/storage/PostgresOperationsStorage.js');

  const app = expressModule.default();
  app.use(expressModule.default.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}/api`;

  try {
    const kioskId = `kiosk_transfer_${Date.now()}`;
    const otherKioskId = `kiosk_other_${Date.now()}`;

    await sqliteOperationsStorage.createKiosk({
      id: kioskId,
      code: 'TRANSF',
      name: 'Quiosque Transferência',
      legalName: 'Quiosque Transferência LTDA',
      documentNumber: '44.444.444/0001-44',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 98888-4444',
      totalUmbrellas: 10,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'transf@praiapay.com.br',
      managerPin: '7412',
    } as any);

    await sqliteOperationsStorage.createKiosk({
      id: otherKioskId,
      code: 'OTHERK',
      name: 'Outro Quiosque',
      legalName: 'Outro Quiosque LTDA',
      documentNumber: '33.333.333/0001-33',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 97777-3333',
      totalUmbrellas: 5,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'other@praiapay.com.br',
      managerPin: '8523',
    } as any);

    const itemA = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Cerveja Artesanal',
      category: 'Bebidas',
      description: '600ml',
      price: 22.5,
      prepTimeMinutes: 3,
      inStock: true,
      stockQuantity: 50,
    });
    const itemB = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Porção de Camarão',
      category: 'Porções',
      description: '400g',
      price: 89.0,
      prepTimeMinutes: 15,
      inStock: true,
      stockQuantity: 20,
    });

    const opOwner = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: `owner_transf_${Date.now()}`,
      password: 'Password!12345',
      role: 'proprietario',
      name: 'Atendente Chefe',
    });
    const ownerToken = sessionService.createOperatorToken({
      operatorId: opOwner.id,
      kioskId,
      name: opOwner.name,
      role: 'proprietario',
      attendantId: opOwner.id,
      tokenVersion: opOwner.tokenVersion,
    });

    const opOther = await sqliteOperationsStorage.createOperatorAccount({
      kioskId: otherKioskId,
      username: `owner_other_${Date.now()}`,
      password: 'Password!12345',
      role: 'proprietario',
      name: 'Operador Outro Quiosque',
    });
    const otherOwnerToken = sessionService.createOperatorToken({
      operatorId: opOther.id,
      kioskId: otherKioskId,
      name: opOther.name,
      role: 'proprietario',
      attendantId: opOther.id,
      tokenVersion: opOther.tokenVersion,
    });

    const makeProof = (phone: string, umbrellaNumber: number) => {
      const digits = phone.replace(/\D/g, '');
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

    // Materializa guarda-sóis 1..5 e gera QR token do guarda-sol 2 e 3
    for (let i = 1; i <= 5; i++) {
      await sqliteOperationsStorage.saveUmbrella(kioskId, {
        umbrellaId: `umb_test_${i}`,
        umbrellaNumber: i,
        qrCodeHash: `QR-${kioskId}-${i}`,
        qrVersion: 1,
        qrActive: true,
        status: 'Livre',
        customerName: '',
        customerPhone: '',
        securityCode: '',
        locationEnabled: false,
        coordinates: '',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 150,
        checkInTime: '',
      });
    }
    const qrToken2 = qrCodeSecurityService.signUmbrellaToken({
      kioskId,
      umbrellaId: 'umb_test_2',
      umbrellaNumber: 2,
      qrVersion: 1,
    });

    // Check-in do Cliente A no guarda-sol #1
    const phoneA = '21999111222';
    const checkinARes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Marina Silva',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneA, 1),
        peopleCount: 3,
        limitMode: 'total',
        spendingLimit: 400,
        registeredDeviceId: 'dev_marina',
      }),
    });
    assert.equal(checkinARes.status, 200);
    const checkinA = await checkinARes.json();
    const tokenA = checkinA.comandaToken as string;
    const originalSaleId = checkinA.umbrella.activeSaleId as string;
    assert.ok(tokenA && originalSaleId, 'Check-in deve retornar comandaToken e activeSaleId');

    // =========================================================================
    // CENÁRIO 1: Cliente não consegue trocar de guarda-sol após check-in
    // =========================================================================
    const switchAttempt1 = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        customerName: 'Marina Silva',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneA, 2),
        registeredDeviceId: 'dev_marina',
      }),
    });
    assert.equal(switchAttempt1.status, 409, 'Troca de guarda-sol com sessão ativa deve retornar 409');
    const switchJson1 = await switchAttempt1.json();
    assert.equal(switchJson1.reasonCode, 'ACTIVE_COMANDA_LOCKED');
    assert.equal(switchJson1.errorMessage, EXPECTED_LOCK_MESSAGE);
    console.log('✅ Cenário 1: Cliente impedido de trocar de guarda-sol após check-in');

    // =========================================================================
    // CENÁRIO 2: Cliente não consegue trocar usando QR Code de outro guarda-sol
    // =========================================================================
    const switchByQrRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        qrToken: qrToken2,
        customerName: 'Marina Silva',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneA, 2),
        registeredDeviceId: 'dev_marina',
      }),
    });
    assert.equal(switchByQrRes.status, 409);
    const switchByQrJson = await switchByQrRes.json();
    assert.equal(switchByQrJson.reasonCode, 'ACTIVE_COMANDA_LOCKED');
    assert.equal(switchByQrJson.errorMessage, EXPECTED_LOCK_MESSAGE);
    console.log('✅ Cenário 2: Cliente impedido de trocar usando QR Code de outro guarda-sol');

    // =========================================================================
    // CENÁRIO 3: Nova aba / manipulação de URL sem enviar comandaToken também é bloqueada
    // =========================================================================
    const switchNoTokenRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 3,
        customerName: 'Marina Silva',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneA, 3),
        registeredDeviceId: 'dev_marina_tab2',
      }),
    });
    assert.equal(switchNoTokenRes.status, 409);
    const switchNoTokenJson = await switchNoTokenRes.json();
    assert.equal(switchNoTokenJson.reasonCode, 'ACTIVE_COMANDA_LOCKED');
    assert.equal(switchNoTokenJson.errorMessage, EXPECTED_LOCK_MESSAGE);

    // Retomada no mesmo guarda-sol #1 com o mesmo telefone recupera a comanda original sem substituir nome nem activeSaleId
    const replaceSameRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Marina Substituída',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneA, 1),
        registeredDeviceId: 'dev_marina',
      }),
    });
    assert.equal(replaceSameRes.status, 200);
    const replaceSameJson = await replaceSameRes.json();
    assert.equal(replaceSameJson.resumed, true, 'Mesmo telefone no mesmo guarda-sol deve retomar comanda existente');
    assert.equal(replaceSameJson.umbrella.customerName, 'Marina Silva', 'Retomada nunca substitui o nome original da comanda');
    assert.equal(replaceSameJson.umbrella.activeSaleId, originalSaleId, 'Retomada nunca substitui o activeSaleId original');
    console.log('✅ Cenário 3: Nova aba / URL bloqueados e retomada no mesmo guarda-sol preserva a comanda sem substituir');

    // Cliente A faz 2 pedidos antes da transferência (para validar preservação integral + PINs)
    const ord1Res = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        menuItemId: itemA.id,
        name: itemA.name,
        unitPrice: itemA.price,
        quantity: 2,
        notes: 'Bem gelada',
        orderedBy: 'Marina Silva (#1)',
        orderedVia: 'App Cliente',
      }),
    });
    assert.equal(ord1Res.status, 201);
    const ord1 = await ord1Res.json();
    const deliveryPin1 = ord1.order.deliveryPin as string;
    const comandaPinBefore = ord1.comandaSecurityCode as string;
    assert.match(deliveryPin1, /^\d{4}$/);
    assert.match(comandaPinBefore, /^\d{4}$/);

    const ord2Res = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        menuItemId: itemB.id,
        name: itemB.name,
        unitPrice: itemB.price,
        quantity: 1,
        notes: 'Sem cebola',
        orderedBy: 'Marina Silva (#1)',
        orderedVia: 'App Cliente',
      }),
    });
    assert.equal(ord2Res.status, 201);
    const ord2 = await ord2Res.json();
    const deliveryPin2 = ord2.order.deliveryPin as string;
    assert.match(deliveryPin2, /^\d{4}$/);

    const expectedTotalBefore = itemA.price * 2 + itemB.price * 1;

    // =========================================================================
    // CENÁRIO 5: Cliente e operador não autorizado NÃO podem transferir
    // =========================================================================
    const unauthTransfer = await fetch(`${baseUrl}/comandas/transfer-umbrella`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kioskId, fromUmbrellaNumber: 1, toUmbrellaNumber: 4 }),
    });
    assert.equal(unauthTransfer.status, 401);

    const clientTransfer = await fetch(`${baseUrl}/comandas/transfer-umbrella`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ kioskId, fromUmbrellaNumber: 1, toUmbrellaNumber: 4 }),
    });
    assert.ok(clientTransfer.status === 401 || clientTransfer.status === 403);

    const crossKioskTransfer = await fetch(`${baseUrl}/comandas/transfer-umbrella`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${otherOwnerToken}` },
      body: JSON.stringify({ kioskId, fromUmbrellaNumber: 1, toUmbrellaNumber: 4 }),
    });
    assert.equal(crossKioskTransfer.status, 403);
    console.log('✅ Cenário 5: Chamada por cliente, anônimo ou outro quiosque rejeitada');

    // =========================================================================
    // CENÁRIO 8: Destino ocupado ou bloqueado/indisponível é rejeitado
    // =========================================================================
    // Ocupa guarda-sol #2 com Cliente B
    const phoneB = '21988222333';
    const checkinBRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        customerName: 'Carlos Souza',
        customerPhone: phoneB,
        customerPhoneProof: makeProof(phoneB, 2),
        registeredDeviceId: 'dev_carlos',
      }),
    });
    assert.equal(checkinBRes.status, 200);

    // Bloqueia guarda-sol #3 (qr_active = false)
    await sqliteOperationsStorage.updateUmbrellaQrSecurity!({
      kioskId,
      umbrellaNumber: 3,
      qrActive: false,
    });

    const toOccupiedRes = await fetch(`${baseUrl}/comandas/transfer-umbrella`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ kioskId, fromUmbrellaNumber: 1, toUmbrellaNumber: 2 }),
    });
    assert.equal(toOccupiedRes.status, 409);
    assert.equal((await toOccupiedRes.json()).reasonCode, 'TARGET_OCCUPIED');

    const toBlockedRes = await fetch(`${baseUrl}/comandas/transfer-umbrella`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ kioskId, fromUmbrellaNumber: 1, toUmbrellaNumber: 3 }),
    });
    assert.equal(toBlockedRes.status, 409);
    assert.equal((await toBlockedRes.json()).reasonCode, 'TARGET_UNAVAILABLE');

    const toNonExistentRes = await fetch(`${baseUrl}/comandas/transfer-umbrella`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ kioskId, fromUmbrellaNumber: 1, toUmbrellaNumber: 99 }),
    });
    assert.equal(toNonExistentRes.status, 404);
    console.log('✅ Cenário 8: Destino ocupado, bloqueado ou inexistente rejeitado');

    // =========================================================================
    // CENÁRIO 4, 6, 7, 11, 12: Transferência autorizada preserva 100% do consumo, PINs e auditoria
    // =========================================================================
    const transferRes = await fetch(`${baseUrl}/comandas/transfer-umbrella`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        kioskId,
        fromUmbrellaNumber: 1,
        toUmbrellaNumber: 4,
        reason: 'Cliente pediu sombra',
      }),
    });
    assert.equal(transferRes.status, 200);
    const transferJson = await transferRes.json();
    assert.equal(transferJson.success, true);
    assert.equal(transferJson.sourceUmbrella.status, 'Livre');
    assert.equal(transferJson.targetUmbrella.umbrellaNumber, 4);
    assert.equal(transferJson.targetUmbrella.activeSaleId, originalSaleId, 'Mesma comanda/activeSaleId preservada');
    assert.ok(
      !transferJson.targetUmbrella.securityCode && transferJson.targetUmbrella.securityCode !== comandaPinBefore,
      'Resposta HTTP do operador nunca expõe PIN da comanda'
    );
    assert.equal(transferJson.transfer.ordersTransferred, 2);

    // Verifica que o cliente consulta my-active com o token antigo e recebe automaticamente o novo guarda-sol #4 + token atualizado
    const myActiveAfterRes = await fetch(`${baseUrl}/comandas/my-active`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(myActiveAfterRes.status, 200);
    const myActiveAfter = await myActiveAfterRes.json();
    assert.equal(myActiveAfter.activeComanda.umbrella.umbrellaNumber, 4);
    assert.equal(myActiveAfter.activeComanda.umbrella.activeSaleId, originalSaleId);
    assert.equal(myActiveAfter.activeComanda.transferredFromUmbrellaNumber, 1);
    assert.equal(myActiveAfter.activeComanda.umbrella.securityCode, comandaPinBefore, 'PIN da comanda permanece intacto');
    assert.ok(myActiveAfter.comandaToken, 'Deve retornar comandaToken atualizado após transferência');

    const tokenAAfter = myActiveAfter.comandaToken as string;

    // Confere pedidos e valores (sem perda e sem duplicação)
    const ordersAfterRes = await fetch(`${baseUrl}/orders?kioskId=${kioskId}&umbrellaNumber=4`, {
      headers: { Authorization: `Bearer ${tokenAAfter}` },
    });
    assert.equal(ordersAfterRes.status, 200);
    const ordersAfter = (await ordersAfterRes.json()).orders as any[];
    assert.equal(ordersAfter.length, 2, 'Exatamente 2 pedidos preservados sem perda/duplicação');
    const totalAfter = ordersAfter.reduce((sum, o) => sum + Number(o.unitPrice) * Number(o.quantity), 0);
    assert.equal(totalAfter, expectedTotalBefore, 'Subtotal/valores preservados integralmente');

    const oldUmbrellaOrders = await sqliteOperationsStorage.getOrders(kioskId, undefined, false);
    assert.equal(
      oldUmbrellaOrders.filter((o) => o.umbrellaNumber === 1 && o.status !== 'Arquivado').length,
      0,
      'Nenhum pedido ativo residual no guarda-sol de origem'
    );
    const movedOrd1 = ordersAfter.find((o) => o.id === ord1.order.id);
    const movedOrd2 = ordersAfter.find((o) => o.id === ord2.order.id);
    assert.equal(movedOrd1.deliveryPin, deliveryPin1, 'PIN de entrega do pedido 1 preservado');
    assert.equal(movedOrd2.deliveryPin, deliveryPin2, 'PIN de entrega do pedido 2 preservado');
    assert.ok(movedOrd1.orderedBy.includes('#4'), 'Etiqueta do guarda-sol atualizada em orderedBy');

    // Entrega do pedido 1 funciona normalmente no guarda-sol #4 com o deliveryPin original
    const acceptRes = await fetch(`${baseUrl}/orders/${ord1.order.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ kioskId, newStatus: 'Aceite · Preparando' }),
    });
    assert.equal(acceptRes.status, 200, 'Aceite do pedido transferido deve funcionar');
    const readyRes = await fetch(`${baseUrl}/orders/${ord1.order.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ kioskId, newStatus: 'Pronto para entrega' }),
    });
    assert.equal(readyRes.status, 200, 'Marcação de pronto do pedido transferido deve funcionar');
    const deliverRes = await fetch(`${baseUrl}/orders/${ord1.order.id}/deliver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ kioskId, umbrellaNumber: 4, pin: deliveryPin1 }),
    });
    assert.equal(deliverRes.status, 200, 'PIN de entrega original continua válido após transferência');

    // Auditoria
    const logs = await sqliteOperationsStorage.getAuditLogs(kioskId, 50);
    const transferLog = logs.find((l: any) => l.action === 'comanda_umbrella_transferred');
    assert.ok(transferLog, 'Evento de transferência deve constar na auditoria');
    const parsedDetails = JSON.parse(transferLog.details);
    assert.equal(parsedDetails.fromUmbrellaNumber, 1);
    assert.equal(parsedDetails.toUmbrellaNumber, 4);
    assert.equal(parsedDetails.activeSaleId, originalSaleId);
    assert.equal(parsedDetails.operatorId, opOwner.id);
    assert.equal(parsedDetails.reason, 'Cliente pediu sombra');
    assert.equal(parsedDetails.ordersTransferred, 2);
    assert.ok(!transferLog.details.includes(phoneA), 'Auditoria não deve vazar telefone bruto');
    assert.ok(!transferLog.details.includes(comandaPinBefore), 'Auditoria não deve vazar PIN da comanda');
    console.log('✅ Cenários 4, 6, 7, 11 e 12: Transferência preserva consumo, pedidos, PINs e auditoria sem segredos');

    // =========================================================================
    // CENÁRIO 9: Comanda encerrada/finalizada NÃO pode ser transferida
    // =========================================================================
    const phoneC = '21977333444';
    const checkinCRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 5,
        customerName: 'Ana Finalizada',
        customerPhone: phoneC,
        customerPhoneProof: makeProof(phoneC, 5),
        registeredDeviceId: 'dev_ana',
      }),
    });
    assert.equal(checkinCRes.status, 200);
    const umb5 = await sqliteOperationsStorage.getUmbrella(kioskId, 5);
    await sqliteOperationsStorage.saveUmbrella(kioskId, {
      ...umb5!,
      billClosing: {
        status: 'cobrado_concluido',
        requestedAt: new Date().toISOString(),
        tipIncluded: true,
        tipAmount: 0,
        totalWithTip: 0,
        subtotal: 0,
        posAmountReceived: 0,
        posDifference: 0,
        posReconciled: true,
      } as any,
    });
    const closedTransferRes = await fetch(`${baseUrl}/comandas/transfer-umbrella`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ kioskId, fromUmbrellaNumber: 5, toUmbrellaNumber: 6 }),
    });
    assert.equal(closedTransferRes.status, 409);
    assert.equal((await closedTransferRes.json()).reasonCode, 'SOURCE_ALREADY_CLOSED');
    console.log('✅ Cenário 9: Comanda encerrada/finalizada não pode ser transferida');

    // =========================================================================
    // CENÁRIO 10: Transferências simultâneas conflitantes não geram inconsistência
    // =========================================================================
    const [race1, race2] = await Promise.all([
      fetch(`${baseUrl}/comandas/transfer-umbrella`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ kioskId, fromUmbrellaNumber: 4, toUmbrellaNumber: 7 }),
      }),
      fetch(`${baseUrl}/comandas/transfer-umbrella`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ kioskId, fromUmbrellaNumber: 4, toUmbrellaNumber: 8 }),
      }),
    ]);
    const raceStatuses = [race1.status, race2.status].sort();
    assert.deepEqual(raceStatuses, [200, 404], 'Apenas uma transferência simultânea pode vencer; a outra deve falhar sem inconsistência');
    const allOrdersAfterRace = await sqliteOperationsStorage.getOrders(kioskId, undefined, false);
    const marinaOrdersAfterRace = allOrdersAfterRace.filter(
      (o) => (o.id === ord1.order.id || o.id === ord2.order.id) && o.status !== 'Arquivado'
    );
    assert.equal(marinaOrdersAfterRace.length, 2, 'Nenhum pedido duplicado ou perdido em transferência concorrente');
    assert.equal(new Set(marinaOrdersAfterRace.map((o) => o.umbrellaNumber)).size, 1, 'Todos os pedidos ficaram em um único guarda-sol');
    console.log('✅ Cenário 10: Transferências simultâneas mantêm consistência atômica');

    // =========================================================================
    // PARIDADE POSTGRESQL (PGlite)
    // =========================================================================
    const { runPendingMigrations } = await import('../src/db/migrator.js');
    const pgHandle = await createIsolatedTempPostgresPool();
    try {
      await runPendingMigrations(pgHandle.pool as any);
      const pgStorage = new PostgresOperationsStorage(pgHandle.pool as any);
      await pgStorage.createKiosk({
        id: 'pg_kiosk_1',
        code: 'PGTR',
        name: 'PG Quiosque',
        legalName: 'PG LTDA',
        documentNumber: '11.111.111/0001-11',
        beach: 'Leblon',
        city: 'Rio de Janeiro',
        state: 'RJ',
        phone: '(21) 96666-1111',
        totalUmbrellas: 8,
        occupiedUmbrellas: 0,
        commissionPercentage: 2.0,
        pixKey: 'pg@praiapay.com.br',
        managerPin: '7412',
      } as any);
      const pgPhone = '21955444333';
      const pgHash = crypto.createHash('sha256').update(pgPhone).digest('hex');
      const pgOpened = await pgStorage.openComandaAtomic({
        kioskId: 'pg_kiosk_1',
        umbrellaNumber: 1,
        customerName: 'Cliente PG',
        customerPhone: pgPhone,
        securityCode: '5829',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 200,
        requireRegisteredContext: true,
      });
      const pgFound = await pgStorage.findActiveUmbrellaByPhoneHash('pg_kiosk_1', pgHash);
      assert.equal(pgFound?.umbrellaNumber, 1);
      const pgRes = await pgStorage.transferUmbrellaAtomic({
        kioskId: 'pg_kiosk_1',
        fromUmbrellaNumber: 1,
        toUmbrellaNumber: 6,
        performedByOperatorId: 'op_pg',
        performedByName: 'Operador PG',
        performedByRole: 'proprietario',
        reason: 'Vento forte',
      });
      assert.equal(pgRes.sourceUmbrella.status, 'Livre');
      assert.equal(pgRes.targetUmbrella.umbrellaNumber, 6);
      assert.equal(pgRes.targetUmbrella.activeSaleId, pgOpened.activeSaleId);
      const pgResolved = await pgStorage.resolveActiveComandaForSession({
        kioskId: 'pg_kiosk_1',
        umbrellaNumber: 1,
        phoneHash: pgHash,
        activeSaleId: pgOpened.activeSaleId,
      });
      assert.equal(pgResolved?.umbrellaNumber, 6);
      assert.equal(pgResolved?.wasTransferred, true);
      console.log('✅ Paridade PostgreSQL: transferência atômica e resolução de sessão validadas');
    } finally {
      await pgHandle.cleanup();
    }

    // =========================================================================
    // UI SSR: Mensagem de bloqueio ao cliente e botão "Transferir cliente de guarda-sol"
    // =========================================================================
    const mockUmbrella: UmbrellaSession = {
      umbrellaNumber: 4,
      qrCodeHash: '',
      status: 'Confirmado pelo Quiosque',
      customerName: 'Marina Silva',
      customerPhone: '(21) 9****-1222',
      securityCode: '5829',
      registeredDeviceId: 'dev_marina',
      locationEnabled: true,
      coordinates: 'Praia',
      peopleCount: 3,
      limitMode: 'total',
      spendingLimit: 400,
      checkInTime: '10:00',
      customerPhoneVerified: true,
    };
    const mockKiosk: KioskProfile = {
      id: kioskId,
      code: 'TRANSF',
      name: 'Quiosque Transferência',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      totalUmbrellas: 10,
      occupiedUmbrellas: 1,
      umbrellas: [mockUmbrella],
      menu: [],
      orders: [] as OrderItemEntry[],
      attendants: [],
    } as any;

    const clientHtml = renderToStaticMarkup(
      React.createElement(MobileUmbrellaCheckIn, {
        kiosk: mockKiosk,
        activeUmbrella: mockUmbrella,
        currentDeviceId: 'dev_marina',
        initialStep: 'active_comanda',
        isRegistrationConfirmedByBackend: true,
        onUpdateUmbrella: () => {},
        onConfirmByKiosk: () => {},
        onNavigateToMenu: () => {},
      })
    );
    assert.ok(clientHtml.includes(EXPECTED_LOCK_MESSAGE), 'Tela do cliente deve exibir orientação exata de bloqueio');
    assert.ok(!clientHtml.includes('Trocar Guarda-Sol'), 'Botão Trocar Guarda-Sol não deve aparecer com comanda ativa');

    const detailsHtml = renderToStaticMarkup(
      React.createElement(KioskComandaDetailsScreen, {
        umbrellaNumber: 4,
        activeKiosk: mockKiosk,
        onBack: () => {},
        onStartConferencia: () => {},
        onTransferUmbrella: async () => {},
      })
    );
    assert.ok(
      detailsHtml.includes('Transferir cliente de guarda-sol'),
      'Painel do quiosque deve exibir botão "Transferir cliente de guarda-sol"'
    );
    console.log('✅ UI SSR: Bloqueio do cliente e ação do atendente renderizam corretamente');

    console.log('\n🎉 TODOS OS 12 CENÁRIOS DE BLOQUEIO E TRANSFERÊNCIA PASSARAM COM SUCESSO!\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      sqliteOperationsStorage.close();
    } catch {}
    for (const ext of ['', '-wal', '-shm']) {
      try {
        if (fs.existsSync(testDbPath + ext)) fs.unlinkSync(testDbPath + ext);
      } catch {}
    }
  }
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes:', err);
  process.exit(1);
});
