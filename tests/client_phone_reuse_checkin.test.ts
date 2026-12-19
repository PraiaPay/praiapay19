/**
 * PRAIAPAY — Testes Completos: Reutilização de Telefone no Cadastro e Abertura de Comanda
 *
 * Cobre SQLite, PostgreSQL (PGlite + migrações oficiais) e API HTTP ponta a ponta
 * (incluindo /api/verification/otp/send, /api/verification/otp/verify e /api/comandas/checkin):
 *
 * 1. Telefone nunca utilizado: OTP real -> abertura da comanda (200, resumed: false).
 * 2. Telefone já utilizado em cadastro anterior (todos os cenários sem vazamento de dados):
 *    a) Comanda paga e encerrada (finalizeBillClosing + closed_comanda_receipts)
 *    b) Comanda encerrada sem consumo (confirmZeroConsumptionClosing)
 *    c) Comanda liberada manualmente (releaseUmbrella)
 *    d) Registro residual com bill_closing.status = 'cobrado_concluido'
 *    e) Telefone igual ao telefone de contato do quiosque (kiosks.phone)
 *    f) Telefone previamente verificado via OTP no mesmo guarda-sol
 * 3. Telefone associado a comanda ativa:
 *    - Mesmo guarda-sol: retoma preservando activeSaleId, pedidos, limites e PIN.
 *    - Outro guarda-sol: bloqueia (409 ACTIVE_COMANDA_LOCKED) e mantém destino Livre.
 * 4. Tentativa de acessar comanda de outra pessoa (409 UMBRELLA_OCCUPIED / 403 / isolamento de extrato).
 * 5. Tentativa de reutilizar código OTP já consumido (400), prova OTP expirada (403) ou inválida (403).
 * 6. Dois dispositivos tentando abrir comandas simultaneamente (SQLite e PostgreSQL/PGlite HTTP).
 * 7. Guarda-sol ocupado e prevenção de falsa ocupação (shouldMarkUmbrellaOccupiedFromCheckInError).
 * 8. Verificação de regressão na UI (MobileUmbrellaCheckIn): sem alertas prematuros,
 *    proteção contra race condition / revalidação redundante e exibição inline de erro.
 * 9. Consistência de phone_hash vazio legado ('') em findActiveUmbrellaByPhoneHash (SQLite e PG).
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

const testDbFilename = `test_phone_reuse_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function run() {
  console.log('\n================================================================================');
  console.log('📞 TESTES — REUTILIZAÇÃO DE TELEFONE, OTP E ABERTURA DE COMANDA (SQLite + PG + HTTP)');
  console.log('================================================================================\n');

  const expressModule = await import('express');
  const { verificationRouter } = await import('../src/server/verificationRoutes.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { PostgresOperationsStorage } = await import('../src/server/storage/PostgresOperationsStorage.js');
  const { OperationsStorageFactory } = await import('../src/server/storage/storageFactory.js');
  const { runPendingMigrations } = await import('../src/db/migrator.js');
  const {
    MobileUmbrellaCheckIn,
    shouldMarkUmbrellaOccupiedFromCheckInError,
  } = await import('../src/components/MobileUmbrellaCheckIn.js');

  const app = expressModule.default();
  app.use(expressModule.default.json());
  app.use('/api/verification', verificationRouter);
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  server.keepAliveTimeout = 60_000;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}/api`;

  let pgCleanup: (() => Promise<void>) | null = null;

  const makeProof = (phone: string, umbrellaNumber: number, verifiedAt = Date.now()) => {
    const digits = phone.replace(/\D/g, '');
    const hash = crypto.createHash('sha256').update(digits).digest('hex');
    return serverVerificationService.generateServerToken(
      'cliente',
      String(umbrellaNumber),
      'phone',
      hash,
      '(21) 9****-0000',
      verifiedAt
    );
  };

  // Usa o fluxo HTTP real de OTP com IP único por chamada para não esbarrar no rate-limit de teste
  let syntheticIpCounter = 1;
  const verifyPhoneViaRealOtpHttp = async (phoneNumber: string, umbrellaNumber: number) => {
    const ip = `10.20.${Math.floor(syntheticIpCounter / 250)}.${(syntheticIpCounter++ % 250) + 1}`;
    const sendRes = await fetch(`${baseUrl}/verification/otp/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': ip,
        Connection: 'close',
      },
      body: JSON.stringify({
        targetType: 'cliente',
        targetId: String(umbrellaNumber),
        phoneNumber,
        channel: 'whatsapp',
      }),
    });
    const sendJson = await sendRes.json();
    assert.equal(sendRes.status, 200, `OTP send falhou: ${JSON.stringify(sendJson)}`);
    assert.equal(sendJson.success, true);
    assert.match(sendJson.devTestCode || '', /^\d{6}$/, 'Ambiente de teste deve emitir devTestCode');

    const verifyRes = await fetch(`${baseUrl}/verification/otp/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': ip,
      },
      body: JSON.stringify({
        targetType: 'cliente',
        targetId: String(umbrellaNumber),
        verificationId: sendJson.verificationId,
        code: sendJson.devTestCode,
      }),
    });
    const verifyJson = await verifyRes.json();
    assert.equal(verifyRes.status, 200, `OTP verify falhou: ${JSON.stringify(verifyJson)}`);
    assert.equal(verifyJson.verified, true);
    assert.ok(verifyJson.serverToken?.serverSignature);

    return {
      ip,
      verificationId: sendJson.verificationId as string,
      code: sendJson.devTestCode as string,
      serverToken: verifyJson.serverToken,
    };
  };

  try {
    // =========================================================================
    // PARTE 1 — SQLITE + HTTP END-TO-END
    // =========================================================================
    const kioskPhone = '(21) 98888-7766';
    const kioskId = `kiosk_reuse_${Date.now()}`;
    await sqliteOperationsStorage.createKiosk({
      id: kioskId,
      code: 'REU1',
      name: 'Quiosque Reuso Seguro',
      legalName: 'Quiosque Reuso Seguro LTDA',
      documentNumber: '11.222.333/0001-44',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: kioskPhone,
      totalUmbrellas: 12,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'reuso@praiapay.com.br',
      managerPin: '4826',
    } as any);

    const itemAdded = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Açaí na Tigela',
      description: '500ml com granola',
      price: 25,
      category: 'Sobremesas',
      prepTimeMinutes: 4,
      inStock: true,
      stockQuantity: 100,
    });
    const itemId = itemAdded.id;

    const opOwner = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: `owner_reuse_${Date.now()}`,
      password: 'Password!12345',
      role: 'proprietario',
      name: 'Atendente Teste',
    });

    const kioskProfile = (await sqliteOperationsStorage.getKiosk(kioskId))!;

    // 1) Telefone nunca utilizado: OTP real -> abrir comanda -> sucesso
    const freshPhone = '(21) 99100-0001';
    const otp1 = await verifyPhoneViaRealOtpHttp(freshPhone, 1);

    const open1Res = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Cliente Anterior',
        customerPhone: freshPhone,
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 200,
        customerPhoneProof: otp1.serverToken,
        registeredDeviceId: 'dev_cliente_1',
      }),
    });
    assert.equal(open1Res.status, 200);
    const open1Json = await open1Res.json();
    assert.equal(open1Json.success, true);
    assert.equal(open1Json.resumed, false);
    const saleId1 = open1Json.umbrella.activeSaleId as string;
    const token1 = open1Json.comandaToken as string;
    assert.ok(saleId1.startsWith('venda_'));
    assert.equal(open1Json.umbrella.securityCode, undefined, 'PIN não deve vazar no check-in inicial');

    // Reutilizar o mesmo código OTP já consumido -> BLOQUEADO (400)
    const reuseOtpCodeRes = await fetch(`${baseUrl}/verification/otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': otp1.ip },
      body: JSON.stringify({
        targetType: 'cliente',
        targetId: '1',
        verificationId: otp1.verificationId,
        code: otp1.code,
      }),
    });
    assert.equal(reuseOtpCodeRes.status, 400, 'Código OTP já consumido não pode ser reutilizado');
    const reuseOtpCodeJson = await reuseOtpCodeRes.json();
    assert.equal(reuseOtpCodeJson.verified, false);
    assert.equal(reuseOtpCodeJson.errorCode, 'CODE_ALREADY_USED');

    // Pedido + entrega + fechamento pago para encerrar a comanda do "Cliente Anterior"
    const ord1Res = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token1}` },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        menuItemId: itemId,
        name: 'Açaí na Tigela',
        unitPrice: 25,
        quantity: 1,
        orderedBy: 'Cliente Anterior (#1)',
        orderedVia: 'Teclado',
        clientRequestId: `req_reuse_1_${Date.now()}`,
      }),
    });
    assert.equal(ord1Res.status, 201);
    const ord1Json = await ord1Res.json();
    const prevPin = ord1Json.comandaSecurityCode as string;
    assert.match(prevPin, /^\d{4}$/);

    await sqliteOperationsStorage.updateOrderStatus({
      kioskId,
      orderId: ord1Json.order.id,
      newStatus: 'Aceite · Preparando',
    });
    await sqliteOperationsStorage.updateOrderStatus({
      kioskId,
      orderId: ord1Json.order.id,
      newStatus: 'Pronto para Entrega',
    });
    await sqliteOperationsStorage.confirmOrderReceipt({
      kioskId,
      umbrellaNumber: 1,
      orderId: ord1Json.order.id,
      pin: ord1Json.order.deliveryPin,
    });
    await sqliteOperationsStorage.requestBillClosing({
      kioskId,
      umbrellaNumber: 1,
      peopleCount: 2,
      tipIncluded: false,
      paymentMethod: 'card_100',
    });
    await sqliteOperationsStorage.acceptBillClosing({
      kioskId,
      umbrellaNumber: 1,
      attendantId: opOwner.id,
      attendantName: opOwner.name,
    });
    await sqliteOperationsStorage.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 1,
      paymentEntries: [{ modality: 'pix', amount: 25 }],
      posAmountReceived: 25,
      posDifference: 0,
    });
    console.log('✅ SQLite 1: Telefone novo abriu comanda, fez pedido e encerrou; reuso de código OTP já usado foi bloqueado (400).');

    // 2a) Telefone já usado em cadastro anterior (PAGO/ENCERRADO): nova pessoa abre NOVA comanda sem vazamento
    const otp2a = await verifyPhoneViaRealOtpHttp(freshPhone, 1);
    const open2aRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Nova Pessoa Pagante',
        customerPhone: freshPhone,
        peopleCount: 4,
        limitMode: 'total',
        spendingLimit: 400,
        customerPhoneProof: otp2a.serverToken,
        registeredDeviceId: 'dev_nova_pessoa',
      }),
    });
    assert.equal(open2aRes.status, 200, 'Telefone de cadastro encerrado deve permitir abrir nova comanda');
    const open2aJson = await open2aRes.json();
    assert.equal(open2aJson.resumed, false);
    assert.notEqual(open2aJson.umbrella.activeSaleId, saleId1, 'Nova comanda deve ter activeSaleId distinto');
    assert.equal(open2aJson.umbrella.customerName, 'Nova Pessoa Pagante');
    assert.equal(open2aJson.umbrella.securityCode, undefined, 'PIN anterior não pode vazar');
    const ordersNewRes = await fetch(`${baseUrl}/orders?kioskId=${kioskId}&umbrellaNumber=1`, {
      headers: { Authorization: `Bearer ${open2aJson.comandaToken}` },
    });
    assert.equal(ordersNewRes.status, 200);
    const ordersNewJson = await ordersNewRes.json();
    assert.equal(ordersNewJson.orders.length, 0, 'Pedidos da comanda anterior não podem aparecer na nova comanda');

    // Token da nova pessoa NÃO recebe extrato da comanda encerrada anterior
    const myActiveNewRes = await fetch(`${baseUrl}/comandas/my-active`, {
      headers: { Authorization: `Bearer ${open2aJson.comandaToken}`, 'X-Device-Id': 'dev_nova_pessoa' },
    });
    assert.equal(myActiveNewRes.status, 200);
    const myActiveNewJson = await myActiveNewRes.json();
    assert.equal(myActiveNewJson.activeComanda.umbrella.activeSaleId, open2aJson.umbrella.activeSaleId);
    assert.equal(myActiveNewJson.activeComanda.umbrella.customerName, 'Nova Pessoa Pagante');
    assert.equal(myActiveNewJson.closedReceipt, null, 'Não pode vazar recibo da pessoa anterior');

    // 2b) Telefone usado em comanda ENCERRADA SEM CONSUMO
    const zeroPhone = '(21) 99100-0002';
    const openZero1 = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        customerName: 'Pessoa Sem Consumo',
        customerPhone: zeroPhone,
        customerPhoneProof: makeProof(zeroPhone, 2),
        registeredDeviceId: 'dev_zero_1',
      }),
    });
    assert.equal(openZero1.status, 200);
    const openZero1Json = await openZero1.json();
    await sqliteOperationsStorage.requestZeroConsumptionClosing({
      kioskId,
      umbrellaNumber: 2,
      registeredDeviceId: 'dev_zero_1',
    });
    await sqliteOperationsStorage.confirmZeroConsumptionClosing({
      kioskId,
      umbrellaNumber: 2,
      attendantId: opOwner.id,
      attendantName: opOwner.name,
    });
    const openZero2 = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        customerName: 'Segunda Pessoa GS2',
        customerPhone: zeroPhone,
        customerPhoneProof: makeProof(zeroPhone, 2),
        registeredDeviceId: 'dev_zero_2',
      }),
    });
    assert.equal(openZero2.status, 200);
    const openZero2Json = await openZero2.json();
    assert.equal(openZero2Json.resumed, false);
    assert.notEqual(openZero2Json.umbrella.activeSaleId, openZero1Json.umbrella.activeSaleId);

    // 2c) Telefone usado em comanda LIBERADA MANUALMENTE
    const relPhone = '(21) 99100-0003';
    const openRel1 = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 3,
        customerName: 'Pessoa Liberada',
        customerPhone: relPhone,
        customerPhoneProof: makeProof(relPhone, 3),
        registeredDeviceId: 'dev_rel_1',
      }),
    });
    assert.equal(openRel1.status, 200);
    const openRel1Json = await openRel1.json();
    await sqliteOperationsStorage.releaseUmbrella({ kioskId, umbrellaNumber: 3 });
    const openRel2 = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 3,
        customerName: 'Nova Pessoa Liberado',
        customerPhone: relPhone,
        customerPhoneProof: makeProof(relPhone, 3),
        registeredDeviceId: 'dev_rel_2',
      }),
    });
    assert.equal(openRel2.status, 200);
    const openRel2Json = await openRel2.json();
    assert.equal(openRel2Json.resumed, false);
    assert.notEqual(openRel2Json.umbrella.activeSaleId, openRel1Json.umbrella.activeSaleId);

    // 2d) Registro residual com bill_closing.status === 'cobrado_concluido' (ainda não resetado para Livre)
    const residPhone = '(21) 99100-0004';
    const openResid1 = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 4,
        customerName: 'Pessoa Residual',
        customerPhone: residPhone,
        customerPhoneProof: makeProof(residPhone, 4),
        registeredDeviceId: 'dev_resid_1',
      }),
    });
    assert.equal(openResid1.status, 200);
    const openResid1Json = await openResid1.json();
    const umb4 = (await sqliteOperationsStorage.getUmbrella(kioskId, 4))!;
    await sqliteOperationsStorage.saveUmbrella(kioskId, {
      ...umb4,
      billClosing: {
        requestedAt: '12:00',
        subtotal: 20,
        tipIncluded: false,
        tipAmount: 0,
        totalAmount: 20,
        peopleCount: 1,
        amountPerPerson: 20,
        paymentMethod: 'card_100',
        status: 'cobrado_concluido',
        posAmountReceived: 20,
        posDifference: 0,
      },
    });
    const openResid2 = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 4,
        customerName: 'Nova Pessoa Residual',
        customerPhone: residPhone,
        customerPhoneProof: makeProof(residPhone, 4),
        registeredDeviceId: 'dev_resid_2',
      }),
    });
    assert.equal(openResid2.status, 200);
    const openResid2Json = await openResid2.json();
    assert.equal(openResid2Json.resumed, false);
    assert.notEqual(openResid2Json.umbrella.activeSaleId, openResid1Json.umbrella.activeSaleId);

    // 2e) Telefone igual ao telefone de contato do quiosque (kiosks.phone)
    const openKioskPhone = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 5,
        customerName: 'Cliente Tel Quiosque',
        customerPhone: kioskPhone,
        customerPhoneProof: makeProof(kioskPhone, 5),
        registeredDeviceId: 'dev_kiosk_tel',
      }),
    });
    assert.equal(openKioskPhone.status, 200);
    const openKioskPhoneJson = await openKioskPhone.json();
    assert.equal(openKioskPhoneJson.resumed, false);
    console.log('✅ SQLite 2: Reuso de telefone permitido após encerramento pago, sem consumo, liberação manual, cobrado_concluido residual, OTP prévio e telefone do quiosque (zero vazamento).');

    // 3) Telefone com comanda ATIVA (GS #1 ocupado por freshPhone / open2aJson):
    // - Mesmo guarda-sol #1 -> retoma preservando activeSaleId
    const resumeActiveRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Tentativa Sobrescrever',
        customerPhone: freshPhone,
        customerPhoneProof: makeProof(freshPhone, 1),
        registeredDeviceId: 'dev_nova_pessoa_2',
      }),
    });
    assert.equal(resumeActiveRes.status, 200);
    const resumeActiveJson = await resumeActiveRes.json();
    assert.equal(resumeActiveJson.resumed, true);
    assert.equal(resumeActiveJson.umbrella.activeSaleId, open2aJson.umbrella.activeSaleId);
    assert.equal(resumeActiveJson.umbrella.customerName, 'Nova Pessoa Pagante');

    // - Outro guarda-sol livre #6 -> bloqueia (409 ACTIVE_COMANDA_LOCKED) e #6 segue Livre
    const blockedSwitchRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 6,
        customerName: 'Nova Pessoa Pagante',
        customerPhone: freshPhone,
        customerPhoneProof: makeProof(freshPhone, 6),
        registeredDeviceId: 'dev_nova_pessoa_2',
      }),
    });
    assert.equal(blockedSwitchRes.status, 409);
    const blockedSwitchJson = await blockedSwitchRes.json();
    assert.equal(blockedSwitchJson.reasonCode, 'ACTIVE_COMANDA_LOCKED');
    const umb6After = await sqliteOperationsStorage.getUmbrella(kioskId, 6);
    assert.ok(!umb6After || umb6After.status === 'Livre');
    console.log('✅ SQLite 3: Comanda ativa retoma no mesmo guarda-sol e bloqueia troca para outro guarda-sol livre.');

    // 4) Tentativa de acessar comanda de outra pessoa (telefone diferente no GS #1 + prova forjada)
    const otherPhone = '(21) 99200-9999';
    const thirdPartyAttempt = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Terceiro',
        customerPhone: otherPhone,
        customerPhoneProof: makeProof(otherPhone, 1),
        registeredDeviceId: 'dev_terceiro',
      }),
    });
    assert.equal(thirdPartyAttempt.status, 409);
    const thirdPartyJson = await thirdPartyAttempt.json();
    assert.equal(thirdPartyJson.reasonCode, 'UMBRELLA_OCCUPIED');

    const forgedProofAttempt = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Fraudador',
        customerPhone: freshPhone,
        customerPhoneProof: makeProof(otherPhone, 1),
        registeredDeviceId: 'dev_fraudador',
      }),
    });
    assert.equal(forgedProofAttempt.status, 403);
    console.log('✅ SQLite 4: Acesso indevido à comanda de terceiro e prova divergente bloqueados.');

    // 5) Prova OTP expirada (> 24h) e assinatura inválida -> 403
    const expiredProof = makeProof(otherPhone, 7, Date.now() - 25 * 60 * 60 * 1000);
    const expiredRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 7,
        customerName: 'Expirado',
        customerPhone: otherPhone,
        customerPhoneProof: expiredProof,
        registeredDeviceId: 'dev_exp',
      }),
    });
    assert.equal(expiredRes.status, 403, 'Prova OTP expirada deve retornar 403');

    const tamperedProof = { ...makeProof(otherPhone, 7), serverSignature: 'a'.repeat(64) };
    const tamperedRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 7,
        customerName: 'Adulterado',
        customerPhone: otherPhone,
        customerPhoneProof: tamperedProof,
        registeredDeviceId: 'dev_tamp',
      }),
    });
    assert.equal(tamperedRes.status, 403, 'Prova OTP adulterada deve retornar 403');
    console.log('✅ SQLite 5: Prova OTP expirada e assinatura adulterada rejeitadas com 403.');

    // 6) Dois dispositivos simultâneos no mesmo guarda-sol livre #8
    const racePhoneA = '(21) 99300-0001';
    const racePhoneB = '(21) 99300-0002';
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 8,
          customerName: 'Device A',
          customerPhone: racePhoneA,
          customerPhoneProof: makeProof(racePhoneA, 8),
          registeredDeviceId: 'dev_race_a',
        }),
      }),
      fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 8,
          customerName: 'Device B',
          customerPhone: racePhoneB,
          customerPhoneProof: makeProof(racePhoneB, 8),
          registeredDeviceId: 'dev_race_b',
        }),
      }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 409]);

    // Mesmo telefone em dois dispositivos simultâneos no #9 -> ambos 200, mesma comanda
    const raceSamePhone = '(21) 99300-0099';
    const [rs1, rs2] = await Promise.all([
      fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 9,
          customerName: 'Mesmo Tel',
          customerPhone: raceSamePhone,
          customerPhoneProof: makeProof(raceSamePhone, 9),
          registeredDeviceId: 'dev_same_1',
        }),
      }),
      fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 9,
          customerName: 'Mesmo Tel',
          customerPhone: raceSamePhone,
          customerPhoneProof: makeProof(raceSamePhone, 9),
          registeredDeviceId: 'dev_same_2',
        }),
      }),
    ]);
    assert.equal(rs1.status, 200);
    assert.equal(rs2.status, 200);
    const rsJson1 = await rs1.json();
    const rsJson2 = await rs2.json();
    assert.equal(rsJson1.umbrella.activeSaleId, rsJson2.umbrella.activeSaleId);
    assert.equal([rsJson1.resumed, rsJson2.resumed].filter(Boolean).length, 1);
    console.log('✅ SQLite 6: Concorrência entre dispositivos distintos ([200, 409]) e mesmo telefone sem duplicidade.');

    // 7) Prevenção de falsa ocupação
    assert.equal(
      shouldMarkUmbrellaOccupiedFromCheckInError({ statusCode: 409, reasonCode: 'UMBRELLA_OCCUPIED' }),
      true
    );
    assert.equal(
      shouldMarkUmbrellaOccupiedFromCheckInError({ statusCode: 409, reasonCode: 'ACTIVE_COMANDA_LOCKED' }),
      false
    );
    assert.equal(
      shouldMarkUmbrellaOccupiedFromCheckInError({ statusCode: 403, reasonCode: 'INVALID_PHONE_PROOF' }),
      false
    );
    assert.equal(
      shouldMarkUmbrellaOccupiedFromCheckInError({ statusCode: 500 }),
      false
    );

    // 8) Verificação SSR + estática do componente MobileUmbrellaCheckIn
    const regHtml = renderToStaticMarkup(
      React.createElement(MobileUmbrellaCheckIn, {
        kiosk: kioskProfile,
        kiosks: [kioskProfile],
        activeUmbrella: { ...kioskProfile.umbrellas[0], umbrellaNumber: 10, status: 'Livre' },
        initialStep: 'registration',
        currentDeviceId: 'dev_ui_ssr',
        onUpdateUmbrella: () => {},
        onConfirmByKiosk: () => {},
        onNavigateToMenu: () => {},
      })
    );
    assert.ok(!regHtml.includes('data-testid="checkin-submit-error"'), 'Erro inline não deve aparecer inicialmente');
    assert.ok(!regHtml.includes('phone-verification-required-alert'), 'Alerta de verificação não deve aparecer prematuramente');
    const componentSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/MobileUmbrellaCheckIn.tsx'),
      'utf-8'
    );
    assert.ok(componentSource.includes('freshlyVerifiedProofSigRef'), 'Deve evitar revalidação redundante da prova recém-emitida');
    assert.ok(componentSource.includes('let cancelled = false;'), 'Deve cancelar efeitos assíncronos obsoletos');
    assert.ok(componentSource.includes('data-testid="checkin-submit-error"'), 'Deve exibir erro inline próximo ao botão de submit');

    // 9) Consistência de phone_hash vazio ('') em SQLite
    const legacyPhone = '(21) 99400-0010';
    const legacyHash = crypto.createHash('sha256').update(legacyPhone.replace(/\D/g, '')).digest('hex');
    const rawSqliteDb = (sqliteOperationsStorage as any).db;
    rawSqliteDb
      .prepare(
        `INSERT INTO umbrellas (kiosk_id, umbrella_number, umbrella_id, qr_code_hash, status, customer_name, customer_phone, phone_hash, updated_at)
         VALUES (?, ?, ?, 'qr_legacy_11', 'Confirmado pelo Quiosque', 'Legado', ?, '', ?)
         ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET status='Confirmado pelo Quiosque', customer_phone=excluded.customer_phone, phone_hash=''`
      )
      .run(kioskId, 11, `umb_${kioskId}_11`, legacyPhone, Date.now());
    const foundLegacySqlite = await sqliteOperationsStorage.findActiveUmbrellaByPhoneHash(kioskId, legacyHash);
    assert.ok(foundLegacySqlite && foundLegacySqlite.umbrellaNumber === 11, 'SQLite deve encontrar linha legada com phone_hash vazio');
    console.log('✅ SQLite 7–9: Prevenção de falsa ocupação, UI SSR/estática e phone_hash legado vazio validados.');

    // =========================================================================
    // PARTE 2 — POSTGRESQL (PGlite + migrações oficiais + HTTP END-TO-END)
    // =========================================================================
    const tempPg = await createIsolatedTempPostgresPool();
    pgCleanup = tempPg.cleanup;
    await runPendingMigrations(tempPg.pool as any);
    const pgStorage = new PostgresOperationsStorage(tempPg.pool);
    await pgStorage.assertSchemaReady();
    OperationsStorageFactory.setTestStorageOverride(pgStorage);

    const pgKioskId = `pg_reuse_${Date.now()}`;
    await pgStorage.createKiosk({
      id: pgKioskId,
      code: 'PGR2',
      name: 'Quiosque PG Reuso',
      legalName: 'Quiosque PG Reuso LTDA',
      documentNumber: '55.666.777/0001-88',
      beach: 'Barra da Tijuca',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: kioskPhone,
      totalUmbrellas: 10,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'pgreuso@praiapay.com.br',
      managerPin: '4826',
    } as any);
    const pgItem = await pgStorage.addMenuItem(pgKioskId, {
      name: 'Mate Gelado',
      description: 'Copo 400ml',
      price: 12,
      category: 'Bebidas',
      prepTimeMinutes: 2,
      inStock: true,
      stockQuantity: 100,
    });
    const pgOwner = await pgStorage.createOperatorAccount({
      kioskId: pgKioskId,
      username: `pg_owner_reuse_${Date.now()}`,
      password: 'Password!12345',
      role: 'proprietario',
      name: 'Atendente PG',
    });

    // PG 1: Telefone novo via OTP real -> abre -> pedido -> paga e encerra -> reuso por nova pessoa
    const pgPhone = '(21) 99500-0001';
    const pgOtp1 = await verifyPhoneViaRealOtpHttp(pgPhone, 1);
    const pgOpen1Res = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        customerName: 'Cliente PG Anterior',
        customerPhone: pgPhone,
        customerPhoneProof: pgOtp1.serverToken,
        registeredDeviceId: 'pg_dev_old',
      }),
    });
    assert.equal(pgOpen1Res.status, 200);
    const pgOpen1Json = await pgOpen1Res.json();
    const pgSaleId1 = pgOpen1Json.umbrella.activeSaleId as string;

    const pgOrd1Res = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pgOpen1Json.comandaToken}` },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        menuItemId: pgItem.id,
        name: 'Mate Gelado',
        unitPrice: 12,
        quantity: 1,
        orderedBy: 'Cliente PG Anterior (#1)',
        orderedVia: 'Teclado',
        clientRequestId: `pg_ord_reuse_${Date.now()}`,
      }),
    });
    assert.equal(pgOrd1Res.status, 201);
    const pgOrd1Json = await pgOrd1Res.json();
    await pgStorage.updateOrderStatus({ kioskId: pgKioskId, orderId: pgOrd1Json.order.id, newStatus: 'Aceite · Preparando' });
    await pgStorage.updateOrderStatus({ kioskId: pgKioskId, orderId: pgOrd1Json.order.id, newStatus: 'Pronto para Entrega' });
    await pgStorage.confirmOrderReceipt({ kioskId: pgKioskId, umbrellaNumber: 1, orderId: pgOrd1Json.order.id, pin: pgOrd1Json.order.deliveryPin });
    await pgStorage.requestBillClosing({ kioskId: pgKioskId, umbrellaNumber: 1, peopleCount: 1, tipIncluded: false, paymentMethod: 'card_100' });
    await pgStorage.acceptBillClosing({ kioskId: pgKioskId, umbrellaNumber: 1, attendantId: pgOwner.id, attendantName: pgOwner.name });
    await pgStorage.finalizeBillClosing({ kioskId: pgKioskId, umbrellaNumber: 1, paymentEntries: [{ modality: 'pix', amount: 12 }], posAmountReceived: 12, posDifference: 0 });

    const pgOtp2 = await verifyPhoneViaRealOtpHttp(pgPhone, 1);
    const pgOpen2Res = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        customerName: 'Cliente PG Novo',
        customerPhone: pgPhone,
        customerPhoneProof: pgOtp2.serverToken,
        registeredDeviceId: 'pg_dev_new',
      }),
    });
    assert.equal(pgOpen2Res.status, 200);
    const pgOpen2Json = await pgOpen2Res.json();
    assert.equal(pgOpen2Json.resumed, false);
    assert.notEqual(pgOpen2Json.umbrella.activeSaleId, pgSaleId1);
    assert.equal(pgOpen2Json.umbrella.customerName, 'Cliente PG Novo');
    assert.equal(pgOpen2Json.umbrella.securityCode, undefined);

    // PG 2: Isolamento de pedidos e recibo anterior
    const pgNewOrdersRes = await fetch(`${baseUrl}/orders?kioskId=${pgKioskId}&umbrellaNumber=1`, {
      headers: { Authorization: `Bearer ${pgOpen2Json.comandaToken}` },
    });
    const pgNewOrdersJson = await pgNewOrdersRes.json();
    assert.equal(pgNewOrdersJson.orders.length, 0);

    // PG 3: Comanda ativa no #1 -> retoma no #1, bloqueia #2, bloqueia outro telefone no #1
    const pgResume = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        customerName: 'Ignorado',
        customerPhone: pgPhone,
        customerPhoneProof: makeProof(pgPhone, 1),
        registeredDeviceId: 'pg_dev_new_2',
      }),
    });
    assert.equal(pgResume.status, 200);
    const pgResumeJson = await pgResume.json();
    assert.equal(pgResumeJson.resumed, true);
    assert.equal(pgResumeJson.umbrella.activeSaleId, pgOpen2Json.umbrella.activeSaleId);

    const pgSwitchBlocked = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 2,
        customerName: 'Cliente PG Novo',
        customerPhone: pgPhone,
        customerPhoneProof: makeProof(pgPhone, 2),
        registeredDeviceId: 'pg_dev_new_2',
      }),
    });
    assert.equal(pgSwitchBlocked.status, 409);
    assert.equal((await pgSwitchBlocked.json()).reasonCode, 'ACTIVE_COMANDA_LOCKED');

    const pgIntruder = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        customerName: 'Intruso PG',
        customerPhone: '(21) 99600-0001',
        customerPhoneProof: makeProof('(21) 99600-0001', 1),
        registeredDeviceId: 'pg_dev_intruder',
      }),
    });
    assert.equal(pgIntruder.status, 409);
    assert.equal((await pgIntruder.json()).reasonCode, 'UMBRELLA_OCCUPIED');

    // PG 4: Telefone do quiosque também abre comanda normalmente no PG
    const pgKioskTelRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 3,
        customerName: 'Tel Quiosque PG',
        customerPhone: kioskPhone,
        customerPhoneProof: makeProof(kioskPhone, 3),
        registeredDeviceId: 'pg_dev_kiosk_tel',
      }),
    });
    assert.equal(pgKioskTelRes.status, 200);
    assert.equal((await pgKioskTelRes.json()).resumed, false);

    // PG 5: Concorrência HTTP no guarda-sol #4
    const [pgRace1, pgRace2] = await Promise.all([
      fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId: pgKioskId,
          umbrellaNumber: 4,
          customerName: 'PG Concorrente 1',
          customerPhone: '(21) 99700-0001',
          customerPhoneProof: makeProof('(21) 99700-0001', 4),
          registeredDeviceId: 'pg_r1',
        }),
      }),
      fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId: pgKioskId,
          umbrellaNumber: 4,
          customerName: 'PG Concorrente 2',
          customerPhone: '(21) 99700-0002',
          customerPhoneProof: makeProof('(21) 99700-0002', 4),
          registeredDeviceId: 'pg_r2',
        }),
      }),
    ]);
    assert.deepEqual([pgRace1.status, pgRace2.status].sort((a, b) => a - b), [200, 409]);

    // PG 6: phone_hash vazio legado ('') encontrado por findActiveUmbrellaByPhoneHash
    const pgLegacyPhone = '(21) 99800-0008';
    const pgLegacyHash = crypto.createHash('sha256').update(pgLegacyPhone.replace(/\D/g, '')).digest('hex');
    await tempPg.pool.query(
      `INSERT INTO umbrellas (kiosk_id, umbrella_number, umbrella_id, qr_code_hash, status, customer_name, customer_phone, phone_hash, updated_at)
       VALUES ($1, $2, $3, 'qr_legacy_8', 'Confirmado pelo Quiosque', 'Legado PG', $4, '', $5)
       ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET status='Confirmado pelo Quiosque', customer_phone=EXCLUDED.customer_phone, phone_hash=''`,
      [pgKioskId, 8, `umb_${pgKioskId}_8`, pgLegacyPhone, Date.now()]
    );
    const foundLegacyPg = await pgStorage.findActiveUmbrellaByPhoneHash(pgKioskId, pgLegacyHash);
    assert.ok(foundLegacyPg && foundLegacyPg.umbrellaNumber === 8, 'PG deve encontrar linha legada com phone_hash vazio');

    console.log('✅ PostgreSQL (PGlite + HTTP): reuso após encerramento, isolamento, retomada, bloqueios, concorrência e phone_hash legado validados!');
    console.log('\n🎉 TODOS OS TESTES DE REUTILIZAÇÃO DE TELEFONE E ABERTURA DE COMANDA PASSARAM!\n');
  } finally {
    OperationsStorageFactory.setTestStorageOverride(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (pgCleanup) {
      await pgCleanup();
    }
    try {
      await sqliteOperationsStorage.close();
    } catch {}
    try {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    } catch {}
  }
}

run().catch((err) => {
  console.error('❌ FALHA NO TESTE DE REUTILIZAÇÃO DE TELEFONE:', err);
  process.exit(1);
});
