/**
 * PRAIAPAY — Suíte de Testes de Proteção de Dados e Minimização (Etapa 3.3 / LGPD)
 *
 * Valida em ambiente isolado (SQLite temporário e PostgreSQL PGlite isolado)
 * todas as 4 entregas de proteção de dados e minimização de informações:
 * 1. Minimização em mapRowToUmbrella, /api/comandas/my-active, /api/comandas/receipt/latest,
 *    /api/comandas/zero-consumption-closings, /api/comandas/confirm-zero-consumption-closing e rotas /umbrellas*.
 * 2. Remoção de telefones, e-mails, hashes, tokens, códigos de segurança, PINs e credenciais
 *    de logs e objetos de erro (redactSensitiveText / sanitizeErrorMessage + respostas HTTP).
 * 3. Minimização em registros de auditoria (attendant_audit_log e admin_audit_log) em SQLite e PostgreSQL,
 *    preservando rastreabilidade operacional e administrativa.
 * 4. Verificação de que credenciais iniciais, PINs, senhas, hashes e provas OTP não são retornados
 *    ou registrados indevidamente.
 */

import { isolatedTestDb } from './helpers/isolatedTestDb.js';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { strict as assert } from 'node:assert';
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';
import { operationsRouter } from '../src/server/operationsRoutes.js';
import { adminRouter } from '../src/server/adminRoutes.js';
import { verificationRouter } from '../src/server/verificationRoutes.js';
import { sqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { PostgresOperationsStorage } from '../src/server/storage/PostgresOperationsStorage.js';
import { runPendingMigrations } from '../src/db/migrator.js';
import { serverVerificationService } from '../src/server/serverVerificationService.js';
import { sessionService } from '../src/server/sessionService.js';
import { qrCodeSecurityService } from '../src/server/qrCodeSecurityService.js';
import { INITIAL_KIOSKS } from '../src/data/kiosksData.js';
import {
  maskEmail,
  maskPhone,
  redactSensitiveText,
  sanitizeAuditValue,
  sanitizeClosedReceiptForHttp,
  sanitizeErrorMessage,
  sanitizeUmbrellaForHttp,
  sanitizeZeroConsumptionForHttp,
} from '../src/server/utils/sensitiveRedaction.js';

function assertNoRawSecretsInPayload(payload: unknown, forbiddenStrings: string[], context: string) {
  const serialized = JSON.stringify(payload);
  for (const secret of forbiddenStrings) {
    assert(
      !serialized.includes(secret),
      `${context}: dado sensível não deve aparecer no payload (${secret.slice(0, 6)}...)`
    );
  }
}

async function runTests() {
  console.log('==================================================================');
  console.log('PRAIAPAY — TESTES DE PROTEÇÃO DE DADOS E LGPD (ETAPA 3.3)');
  console.log('==================================================================\n');

  let pgHandle: Awaited<ReturnType<typeof createIsolatedTempPostgresPool>> | null = null;
  let pgOps: PostgresOperationsStorage | null = null;

  try {
    await sqliteOperationsStorage.seedInitialKiosksIfEmpty(INITIAL_KIOSKS);

    // ========================================================================
    // 1. MINIMIZAÇÃO DE RESPOSTAS (/umbrellas*, /my-active, /receipt/latest,
    //    /zero-consumption-closings e mapRowToUmbrella)
    // ========================================================================
    console.log('1. Testando minimização de dados pessoais/sensíveis em mapRowToUmbrella e rotas HTTP...');

    const rawPhone = '(21) 98765-4321';
    const rawDigits = '21987654321';
    const rawEmail = 'cliente.praiapay@example.com';
    const rawSecCode = '9182';
    const rawQrHash = 'QR-SECRET-HASH-9999';
    const rawCoords = '-22.9711,-43.1822';
    const rawCardToken = 'card_tok_live_secret_12345';
    const rawPhoneProof = 'proof_phone_secret_abcde';
    const rawEmailProof = 'proof_email_secret_fghij';
    const rawDeviceId = 'dev_client_001_secret';

    const kioskId = `kiosk_lgpd33_${Date.now()}`;
    await sqliteOperationsStorage.createKiosk!({
      id: kioskId,
      code: 'LGPD33',
      name: 'Quiosque LGPD 3.3',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-3333',
      email: 'gestor.lgpd@praiapay.test',
      region: 'Sudeste',
      totalUmbrellas: 4,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 10,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      managerName: 'Gestor LGPD',
      managerPin: '4567',
      rating: 5,
      menu: [],
      umbrellas: [1, 2].map((n) => ({
        umbrellaNumber: n,
        qrCodeHash: n === 1 ? rawQrHash : `QR-${kioskId}-${n}`,
        status: 'Livre',
        customerName: '',
        customerPhone: '',
        securityCode: '',
        locationEnabled: true,
        coordinates: '',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 150,
        checkInTime: '',
      })),
      orders: [],
      attendants: [],
    });

    const createdMenuItem = await sqliteOperationsStorage.addMenuItem(kioskId, {
      id: 'item_agua_33',
      name: 'Água de Coco',
      category: 'Bebidas',
      description: 'Gelada',
      price: 12,
      prepTimeMinutes: 3,
      inStock: true,
      stockQuantity: 20,
    });

    // Cria operador e admin de teste
    const adminUser = await sqliteOperationsStorage.createAdminUser({
      email: `lgpd33_admin_${Date.now()}@praiapay.com.br`,
      name: 'Admin LGPD',
      password: 'Admin@StrongPass2026!',
      role: 'superadmin',
    });
    const operatorUser = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: `op_lgpd33_${Date.now()}`,
      password: 'Operator@StrongPass2026!',
      role: 'proprietario',
      name: 'Proprietário LGPD',
      mustChangePassword: false,
    });
    const operatorToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: operatorUser.id,
      name: operatorUser.name,
      role: operatorUser.role as 'proprietario',
      tokenVersion: operatorUser.tokenVersion,
    });
    const adminToken = sessionService.createAdminToken({
      adminId: adminUser.id,
      email: adminUser.email,
      name: adminUser.name,
      role: adminUser.role,
      tokenVersion: adminUser.tokenVersion,
    });

    // Inicia app HTTP isolado
    const apiApp = express();
    apiApp.set('trust proxy', 1);
    apiApp.use(express.json());
    apiApp.use('/api/verification', verificationRouter);
    apiApp.use('/api/admin', adminRouter);
    apiApp.use('/api', operationsRouter);

    const apiServer = http.createServer(apiApp);
    apiServer.keepAliveTimeout = 60000;
    await new Promise<void>((r) => apiServer.listen(0, '127.0.0.1', () => r()));
    const apiPort = (apiServer.address() as any).port;
    const baseUrl = `http://127.0.0.1:${apiPort}/api`;

    try {
      // Faz check-in real do guarda-sol 1 com provas OTP emitidas pelo servidor
      const umb1 = await sqliteOperationsStorage.getUmbrella(kioskId, 1);
      assert(umb1?.umbrellaId);
      const qrToken = qrCodeSecurityService.signUmbrellaToken({
        kioskId,
        umbrellaId: umb1.umbrellaId,
        umbrellaNumber: 1,
        qrVersion: umb1.qrVersion ?? 1,
      });

      const phoneHash1 = crypto.createHash('sha256').update(rawDigits).digest('hex');
      const phoneProof1 = serverVerificationService.generateServerToken(
        'cliente',
        '1',
        'phone',
        phoneHash1,
        serverVerificationService.maskPhoneNumber(rawPhone),
        Date.now()
      );

      const checkinRes = await fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 1,
          qrToken,
          customerName: 'Maria Silva',
          customerPhone: rawPhone,
          customerEmail: rawEmail,
          securityCode: rawSecCode,
          registeredDeviceId: rawDeviceId,
          coordinates: rawCoords,
          cardToken: rawCardToken,
          cardBrand: 'Visa',
          cardLast4: '4321',
          cardTokenVerified: true,
          peopleCount: 2,
          limitMode: 'total',
          spendingLimit: 200,
          customerPhoneProof: phoneProof1,
          customerEmailProof: { proof: rawEmailProof },
        }),
      });
      assert.equal(checkinRes.status, 200, 'Check-in legítimo bem-sucedido');
      const checkinJson: any = await checkinRes.json();
      assert(checkinJson.comandaToken, 'Token da comanda retornado ao cliente');
      const comandaToken = checkinJson.comandaToken as string;

      // Resposta de check-in não pode expor telefone bruto, securityCode, qrCodeHash, cardToken, proofs ou e-mail
      assert.equal(checkinJson.umbrella.securityCode, undefined, 'securityCode omitido no checkin');
      assert.equal(checkinJson.umbrella.qrCodeHash, undefined, 'qrCodeHash omitido no checkin');
      assert.equal(checkinJson.umbrella.customerPhone, maskPhone(rawPhone), 'customerPhone mascarado no checkin');
      assert.equal(checkinJson.umbrella.customerPhoneMasked, maskPhone(rawPhone));
      assertNoRawSecretsInPayload(
        checkinJson.umbrella,
        [rawPhone, rawDigits, rawSecCode, rawQrHash, rawEmail, rawCardToken, rawEmailProof, rawCoords],
        'POST /comandas/checkin'
      );

      // Verifica diretamente mapRowToUmbrella via storage.getUmbrella(kioskId, 1)
      const mappedDefault = await sqliteOperationsStorage.getUmbrella(kioskId, 1);
      assert(mappedDefault);
      assert.equal(mappedDefault.customerPhone, maskPhone(rawPhone), 'mapRowToUmbrella mascara telefone por padrão');
      assert.equal(mappedDefault.qrCodeHash, '', 'mapRowToUmbrella oculta qrCodeHash');
      assert.equal(mappedDefault.coordinates, '', 'mapRowToUmbrella oculta coordinates');
      assert.equal(mappedDefault.securityCode, '', 'mapRowToUmbrella oculta securityCode por padrão');
      assert.equal((mappedDefault as any).cardToken, undefined, 'mapRowToUmbrella oculta cardToken');
      assert.equal(mappedDefault.customerEmail, undefined, 'mapRowToUmbrella oculta customerEmail');
      assert.equal(mappedDefault.customerPhoneVerificationProof, undefined, 'mapRowToUmbrella oculta proof telefone');
      assert.equal(mappedDefault.customerEmailVerificationProof, undefined, 'mapRowToUmbrella oculta proof email');

      // Verifica phoneHash no SQLite via helper sem devolver telefone bruto
      const expectedPhoneHash = crypto.createHash('sha256').update(rawDigits).digest('hex');
      const storagePhoneHash = await sqliteOperationsStorage.getUmbrellaPhoneHash(kioskId, 1);
      assert.equal(storagePhoneHash, expectedPhoneHash, 'getUmbrellaPhoneHash calcula hash correto sem expor telefone');

      // GET /api/comandas/my-active (cliente autenticado) — fluxo deve continuar funcionando mesmo com telefone mascarado em mapRowToUmbrella
      const myActiveRes = await fetch(`${baseUrl}/comandas/my-active`, {
        headers: { 'x-comanda-token': comandaToken },
      });
      assert.equal(myActiveRes.status, 200, 'GET /comandas/my-active funciona com validação via phoneHash');
      const myActiveJson: any = await myActiveRes.json();
      assert(myActiveJson.activeComanda?.umbrella, 'activeComanda retornada');
      assert.equal(myActiveJson.activeComanda.umbrella.customerPhone, maskPhone(rawPhone));
      assert.equal(myActiveJson.activeComanda.umbrella.securityCode, '');
      assert.equal(myActiveJson.activeComanda.umbrella.qrCodeHash, '');
      assert.equal(myActiveJson.activeComanda.umbrella.coordinates, '');
      assert.equal(myActiveJson.activeComanda.umbrella.registeredDeviceId, rawDeviceId, 'Cliente mantém próprio deviceId');
      assertNoRawSecretsInPayload(
        myActiveJson,
        [rawPhone, rawDigits, rawSecCode, rawQrHash, rawEmail, rawCardToken, rawCoords],
        'GET /comandas/my-active'
      );

      // GET /api/kiosks/:kioskId (operador) e GET /api/admin/kiosks (admin)
      const opKioskRes = await fetch(`${baseUrl}/kiosks/${kioskId}`, {
        headers: { 'x-operator-token': operatorToken },
      });
      assert.equal(opKioskRes.status, 200);
      const opKioskJson: any = await opKioskRes.json();
      assert.equal(opKioskJson.kiosk.managerPin, undefined, 'GET /kiosks/:id omite managerPin');
      assertNoRawSecretsInPayload(
        opKioskJson.kiosk.umbrellas,
        [rawPhone, rawDigits, rawSecCode, rawQrHash, rawEmail, rawCardToken, rawCoords, rawDeviceId],
        'GET /kiosks/:id umbrellas'
      );

      const adminKiosksRes = await fetch(`${baseUrl}/admin/kiosks`, {
        headers: { 'x-admin-token': adminToken },
      });
      assert.equal(adminKiosksRes.status, 200);
      const adminKiosksJson: any = await adminKiosksRes.json();
      const targetAdminKiosk = adminKiosksJson.kiosks.find((k: any) => k.id === kioskId);
      assert(targetAdminKiosk);
      assertNoRawSecretsInPayload(
        targetAdminKiosk.umbrellas,
        [rawPhone, rawDigits, rawSecCode, rawQrHash, rawEmail, rawCardToken, rawCoords, rawDeviceId],
        'GET /admin/kiosks umbrellas'
      );

      // GET /api/kiosks/:kioskId/umbrellas e /:umbrellaNumber e /availability
      const listUmbrellasRes = await fetch(`${baseUrl}/kiosks/${kioskId}/umbrellas`, {
        headers: { 'x-operator-token': operatorToken },
      });
      assert.equal(listUmbrellasRes.status, 200);
      const listUmbrellasJson: any = await listUmbrellasRes.json();
      assertNoRawSecretsInPayload(
        listUmbrellasJson,
        [rawPhone, rawDigits, rawSecCode, rawQrHash, rawEmail, rawCardToken, rawCoords, rawDeviceId],
        'GET /umbrellas'
      );

      const singleUmbOpRes = await fetch(`${baseUrl}/kiosks/${kioskId}/umbrellas/1`, {
        headers: { 'x-operator-token': operatorToken },
      });
      assert.equal(singleUmbOpRes.status, 200);
      const singleUmbOpJson: any = await singleUmbOpRes.json();
      assert.equal(singleUmbOpJson.umbrella.registeredDeviceId, undefined, 'Operador não recebe registeredDeviceId do cliente');
      assertNoRawSecretsInPayload(
        singleUmbOpJson,
        [rawPhone, rawDigits, rawSecCode, rawQrHash, rawEmail, rawCardToken, rawCoords, rawDeviceId],
        'GET /umbrellas/:num (operador)'
      );

      const availRes = await fetch(`${baseUrl}/kiosks/${kioskId}/umbrellas/availability`);
      assert.equal(availRes.status, 200);
      const availJson: any = await availRes.json();
      assert.deepEqual(
        Object.keys(availJson.availability[0]).sort(),
        ['status', 'umbrellaNumber'],
        '/availability retorna apenas umbrellaNumber e status'
      );

      // Fecha comanda com consumo para validar GET /api/comandas/receipt/latest
      const orderRes = await fetch(`${baseUrl}/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-comanda-token': comandaToken,
        },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 1,
          menuItemId: createdMenuItem.id,
          quantity: 1,
        }),
      });
      const orderBodyText = await orderRes.text();
      assert(orderRes.status === 200 || orderRes.status === 201, `Pedido legítimo criado (${orderRes.status}: ${orderBodyText})`);
      const orderJson: any = JSON.parse(orderBodyText);
      const createdOrderId: string = orderJson.order?.id;
      const createdOrderDeliveryPin: string = orderJson.order?.deliveryPin;
      assert(createdOrderId, 'ID do pedido criado presente');
      assert(createdOrderDeliveryPin, 'PIN de entrega do pedido presente para o cliente titular');

      // Executa o ciclo real do pedido antes de solicitar o fechamento da comanda
      const acceptOrderRes = await fetch(`${baseUrl}/orders/${createdOrderId}/status`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-operator-token': operatorToken,
        },
        body: JSON.stringify({ kioskId, newStatus: 'Aceite · Preparando' }),
      });
      assert.equal(acceptOrderRes.status, 200, 'Aceite do pedido deve retornar 200');

      const readyOrderRes = await fetch(`${baseUrl}/orders/${createdOrderId}/status`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-operator-token': operatorToken,
        },
        body: JSON.stringify({ kioskId, newStatus: 'Pronto para entrega' }),
      });
      assert.equal(readyOrderRes.status, 200, 'Pedido pronto para entrega deve retornar 200');

      const deliverOrderRes = await fetch(`${baseUrl}/orders/${createdOrderId}/deliver`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-operator-token': operatorToken,
        },
        body: JSON.stringify({ kioskId, pin: createdOrderDeliveryPin }),
      });
      assert.equal(deliverOrderRes.status, 200, 'Entrega confirmada com PIN real deve retornar 200');
      const deliverOrderJson: any = await deliverOrderRes.json();
      assert.equal(deliverOrderJson.order?.deliveryPin, undefined, 'PIN de entrega não deve vazar para o operador');

      const reqClosingRes = await fetch(`${baseUrl}/comandas/request-closing`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-comanda-token': comandaToken,
        },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 1,
          peopleCount: 2,
          tipIncluded: false,
          paymentMethod: 'card_100',
        }),
      });
      assert.equal(reqClosingRes.status, 200);
      const reqClosingJson: any = await reqClosingRes.json();
      assertNoRawSecretsInPayload(
        reqClosingJson,
        [rawPhone, rawDigits, rawSecCode, rawQrHash, rawCoords],
        'POST /comandas/request-closing'
      );

      const acceptClosingRes = await fetch(`${baseUrl}/comandas/accept-closing`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-operator-token': operatorToken,
        },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 1,
          attendantId: operatorUser.id,
          attendantName: operatorUser.name,
        }),
      });
      assert.equal(acceptClosingRes.status, 200);
      const acceptClosingJson: any = await acceptClosingRes.json();
      assertNoRawSecretsInPayload(
        acceptClosingJson,
        [rawPhone, rawDigits, rawSecCode, rawQrHash, rawCoords, rawDeviceId],
        'POST /comandas/accept-closing'
      );

      const finalizeRes = await fetch(`${baseUrl}/comandas/finalize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-operator-token': operatorToken,
        },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 1,
          paymentEntries: [{ modality: 'pix', amount: 12 }],
          posAmountReceived: 12,
        }),
      });
      assert.equal(finalizeRes.status, 200);
      const finalizeJson: any = await finalizeRes.json();
      assertNoRawSecretsInPayload(
        finalizeJson,
        [rawPhone, rawDigits, rawSecCode, rawQrHash, rawCoords, rawDeviceId],
        'POST /comandas/finalize'
      );

      // GET /api/comandas/receipt/latest
      const receiptRes = await fetch(`${baseUrl}/comandas/receipt/latest`, {
        headers: { 'x-comanda-token': comandaToken },
      });
      assert.equal(receiptRes.status, 200, 'GET /comandas/receipt/latest retorna 200');
      const receiptJson: any = await receiptRes.json();
      assert(receiptJson.receipt, 'Recibo presente');
      assert.equal(receiptJson.receipt.phoneHash, undefined, 'phoneHash omitido no recibo HTTP');
      assert.equal(receiptJson.receipt.comandaToken, undefined, 'comandaToken omitido no recibo HTTP');
      assert.equal(receiptJson.receipt.registeredDeviceId, undefined, 'registeredDeviceId omitido no recibo HTTP');
      assert.equal(receiptJson.receipt.customerPhone, maskPhone(rawPhone), 'customerPhone mascarado no recibo');
      assert.equal(receiptJson.receipt.customerPhoneMasked, maskPhone(rawPhone));
      assertNoRawSecretsInPayload(
        receiptJson.receipt,
        [rawPhone, rawDigits, expectedPhoneHash, comandaToken, rawDeviceId],
        'GET /comandas/receipt/latest'
      );

      // Também valida my-active após encerramento (retorna closedReceipt sanitizado)
      const myActiveAfterClose = await fetch(`${baseUrl}/comandas/my-active`, {
        headers: { 'x-comanda-token': comandaToken },
      });
      assert.equal(myActiveAfterClose.status, 200);
      const myActiveAfterCloseJson: any = await myActiveAfterClose.json();
      assert.equal(myActiveAfterCloseJson.activeComanda, null);
      assert(myActiveAfterCloseJson.closedReceipt, 'closedReceipt retornado após encerramento');
      assert.equal(myActiveAfterCloseJson.closedReceipt.phoneHash, undefined);
      assert.equal(myActiveAfterCloseJson.closedReceipt.comandaToken, undefined);
      assert.equal(myActiveAfterCloseJson.closedReceipt.registeredDeviceId, undefined);

      // Check-in no guarda-sol 2 e encerramento sem consumo
      const umb2 = await sqliteOperationsStorage.getUmbrella(kioskId, 2);
      assert(umb2?.umbrellaId);
      const qrToken2 = qrCodeSecurityService.signUmbrellaToken({
        kioskId,
        umbrellaId: umb2.umbrellaId,
        umbrellaNumber: 2,
        qrVersion: umb2.qrVersion ?? 1,
      });
      const phone2 = '(21) 99123-7788';
      const phone2Digits = '21991237788';
      const phone2Hash = crypto.createHash('sha256').update(phone2Digits).digest('hex');
      const phone2Proof = serverVerificationService.generateServerToken(
        'cliente',
        '2',
        'phone',
        phone2Hash,
        serverVerificationService.maskPhoneNumber(phone2),
        Date.now()
      );
      const checkin2Res = await fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 2,
          qrToken: qrToken2,
          customerName: 'João Souza',
          customerPhone: phone2,
          securityCode: '3344',
          registeredDeviceId: 'dev_client_002_secret',
          peopleCount: 1,
          limitMode: 'total',
          spendingLimit: 100,
          customerPhoneProof: phone2Proof,
        }),
      });
      assert.equal(checkin2Res.status, 200);
      const checkin2Json: any = await checkin2Res.json();
      const comandaToken2 = checkin2Json.comandaToken as string;

      const reqZeroRes = await fetch(`${baseUrl}/comandas/request-zero-consumption-closing`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-comanda-token': comandaToken2,
        },
        body: JSON.stringify({ kioskId, umbrellaNumber: 2 }),
      });
      assert.equal(reqZeroRes.status, 200);

      const confirmZeroRes = await fetch(`${baseUrl}/comandas/confirm-zero-consumption-closing`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-operator-token': operatorToken,
        },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 2,
          attendantId: operatorUser.id,
          attendantName: operatorUser.name,
          deviceId: 'dev_kiosk_terminal_secret',
        }),
      });
      assert.equal(confirmZeroRes.status, 200);
      const confirmZeroJson: any = await confirmZeroRes.json();
      assert(confirmZeroJson.closingRecord, 'closingRecord retornado');
      assert.equal(confirmZeroJson.closingRecord.phoneHash, undefined, 'phoneHash omitido em confirm-zero');
      assert.equal(confirmZeroJson.closingRecord.registeredDeviceId, undefined, 'registeredDeviceId omitido em confirm-zero');
      assert.equal(confirmZeroJson.closingRecord.confirmedByDeviceId, undefined, 'confirmedByDeviceId omitido em confirm-zero');
      assert.equal(confirmZeroJson.closingRecord.customerPhone, maskPhone(phone2));
      assertNoRawSecretsInPayload(
        confirmZeroJson,
        [phone2, phone2Digits, '3344', 'dev_client_002_secret', 'dev_kiosk_terminal_secret'],
        'POST /comandas/confirm-zero-consumption-closing'
      );

      const listZeroRes = await fetch(`${baseUrl}/comandas/zero-consumption-closings?kioskId=${kioskId}&umbrellaNumber=2`, {
        headers: { 'x-operator-token': operatorToken },
      });
      assert.equal(listZeroRes.status, 200);
      const listZeroJson: any = await listZeroRes.json();
      assert(listZeroJson.record, 'record retornado em GET /zero-consumption-closings');
      const zRec = listZeroJson.record;
      assert.equal(zRec.phoneHash, undefined, 'phoneHash omitido em GET /zero-consumption-closings');
      assert.equal(zRec.registeredDeviceId, undefined, 'registeredDeviceId omitido');
      assert.equal(zRec.confirmedByDeviceId, undefined, 'confirmedByDeviceId omitido');
      assert.equal(zRec.customerPhone, maskPhone(phone2));
      assert.equal(zRec.customerPhoneMasked, maskPhone(phone2));
      assertNoRawSecretsInPayload(
        listZeroJson,
        [phone2, phone2Digits, 'dev_client_002_secret', 'dev_kiosk_terminal_secret'],
        'GET /comandas/zero-consumption-closings'
      );

      console.log('✅ SUCESSO: Teste 1 (Minimização de respostas e mapRowToUmbrella) passou!\n');

      // ========================================================================
      // 2. REMOÇÃO DE DADOS SENSÍVEIS DE LOGS E OBJETOS DE ERRO
      // ========================================================================
      console.log('2. Testando sanitização de logs e objetos de erro...');

      const dirtyMsg = [
        'Falha ao conectar postgres://admin:SuperSecret123@db.internal:5432/praiapay',
        'header=Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.signatureXYZ123',
        'telefone (21) 98765-4321 e 11998877665',
        'email contato.vip@praiapay.com.br',
        'cpf 123.456.789-00 ticket PRK-ABCD1234',
        'hash a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
        'pin=4567 password="MyPass99!" securityCode: 9182',
        'timestamp 1770000000123',
      ].join(' | ');

      const cleaned = sanitizeErrorMessage(new Error(dirtyMsg));
      assert(!cleaned.includes('SuperSecret123'), 'Credencial postgres removida');
      assert(!cleaned.includes('eyJhbGci'), 'JWT removido');
      assert(!cleaned.includes('98765-4321'), 'Telefone formatado mascarado');
      assert(!cleaned.includes('11998877665'), 'Telefone numérico de 11 dígitos mascarado');
      assert(!cleaned.includes('contato.vip@praiapay.com.br'), 'E-mail mascarado');
      assert(!cleaned.includes('123.456.789-00'), 'CPF mascarado');
      assert(!cleaned.includes('PRK-ABCD1234'), 'Código de pareamento removido');
      assert(!cleaned.includes('a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'), 'Hash hex >=32 removido');
      assert(!cleaned.includes('4567'), 'PIN em par chave=valor removido');
      assert(!cleaned.includes('MyPass99!'), 'Senha em par chave=valor removida');
      assert(!cleaned.includes('9182'), 'securityCode em par chave:valor removido');
      assert(cleaned.includes('1770000000123'), 'Timestamp de 13 dígitos não é confundido com telefone');

      // Valida que sanitizeErrorMessage/redactSensitiveText preservam null-safety e fallbacks
      assert.equal(sanitizeErrorMessage(null, 'Fallback seguro'), 'Fallback seguro');
      assert.equal(maskEmail('joao.silva@praia.com'), 'j***@praia.com');
      assert.equal(maskPhone('(21) 98765-4321'), '(21) 9****-4321');
      assert.equal(redactSensitiveText(''), '');

      console.log('✅ SUCESSO: Teste 2 (Logs e objetos de erro) passou!\n');

      // ========================================================================
      // 3. MINIMIZAÇÃO EM REGISTROS DE AUDITORIA (SQLite e PostgreSQL)
      // ========================================================================
      console.log('3. Testando minimização nos registros de auditoria (SQLite e PostgreSQL)...');

      // 3a. SQLite: Pareamento (ticketCode não pode ser gravado no audit_log)
      const pairingTicket = await sqliteOperationsStorage.createPairingTicketAtomic({
        kioskId,
        deviceLabel: 'Tablet Garçom 01',
        isManagerDevice: false,
        createdByOperatorId: operatorUser.id,
        ttlMinutes: 15,
      });
      assert(pairingTicket.ticketCode?.startsWith('PRK-'));

      const redeemed = await sqliteOperationsStorage.redeemPairingTicketAtomic({
        kioskId,
        ticketCode: pairingTicket.ticketCode,
        deviceId: 'dev_paired_tablet_01',
        deviceLabel: 'Tablet Garçom 01',
      });
      assert.equal(redeemed.success, true);

      // 3b. SQLite: PIN login inválido sem attendantId (não grava valor bruto enviado)
      const invalidAttendantLogin = await sqliteOperationsStorage.authenticateAttendantPin({
        kioskId,
        attendantId: 'att_bruto_invalido_999',
        pin: '9999',
        deviceId: 'dev_test_sqlite_pin',
      });
      assert.equal(invalidAttendantLogin.success, false);

      // 3c. SQLite: recordAuditLog com payload sujo deve redigir chaves sensíveis
      await sqliteOperationsStorage.recordAuditLog({
        kioskId,
        action: 'lgpd_sanitization_probe',
        performedById: operatorUser.id,
        performedByRole: 'proprietario',
        details: JSON.stringify({
          customerPhone: rawPhone,
          customerEmail: rawEmail,
          pin: '1234',
          password: 'SecretPass!',
          ticketCode: 'PRK-XYZ98765',
          safeNote: 'acao_operacional_preservada',
        }),
      });

      const sqliteAuditRows = (sqliteOperationsStorage as any).db
        .prepare('SELECT action, operator_id, details FROM attendant_audit_log WHERE kiosk_id = ?')
        .all(kioskId) as Array<{ action: string; operator_id: string; details: string }>;

      const zeroReqAudit = sqliteAuditRows.find((r) => r.action === 'zero_consumption_closing_requested');
      assert(zeroReqAudit, 'Auditoria zero_consumption_closing_requested preservada');
      assert.equal(
        zeroReqAudit.operator_id,
        phone2Hash,
        'operator_id usa hash SHA-256 pseudonimizado do telefone'
      );
      assert.match(zeroReqAudit.operator_id, /^[a-f0-9]{64}$/, 'operator_id está em formato SHA-256');
      assert(
        !zeroReqAudit.operator_id.includes(phone2Digits),
        'operator_id não contém telefone bruto do cliente'
      );
      assert(!zeroReqAudit.details.includes(phone2Digits) && !zeroReqAudit.details.includes('João'), 'Detalhes de zero-closing sem telefone/nome');

      const pairingCreatedAudit = sqliteAuditRows.find((r) => r.action === 'pairing_ticket_created');
      assert(pairingCreatedAudit, 'Auditoria pairing_ticket_created presente');
      assert(!pairingCreatedAudit.details.includes(pairingTicket.ticketCode), 'Audit de criação de pairing omite ticketCode');

      const pairingRedeemedAudit = sqliteAuditRows.find((r) => r.action === 'device_paired_via_ticket');
      assert(pairingRedeemedAudit, 'Auditoria device_paired_via_ticket presente');
      assert(!pairingRedeemedAudit.details.includes(pairingTicket.ticketCode), 'Audit de resgate de pairing omite ticketCode');

      const failedPinAudit = sqliteAuditRows.find((r) => r.action === 'pin_login_failed_unknown_user');
      assert(failedPinAudit, 'Auditoria pin_login_failed_unknown_user presente');
      assert(!failedPinAudit.details.includes('att_bruto_invalido_999'), 'Audit de login falho omite attendantId bruto não reconhecido');

      const probeAudit = sqliteAuditRows.find((r) => r.action === 'lgpd_sanitization_probe');
      assert(probeAudit);
      assertNoRawSecretsInPayload(
        probeAudit.details,
        [rawPhone, rawEmail, '1234', 'SecretPass!', 'PRK-XYZ98765'],
        'SQLite recordAuditLog'
      );
      assert(probeAudit.details.includes('acao_operacional_preservada'), 'Rastreabilidade operacional preservada');

      // 3d. SQLite: admin_audit_log mascara adminEmail e limpa userAgent; create_admin omite email
      const secondAdmin = await sqliteOperationsStorage.createAdminUser({
        email: `second.admin.${Date.now()}@praiapay.com.br`,
        name: 'Segundo Admin',
        password: 'SecondAdmin@Password2026!',
        role: 'superadmin',
        performedByAdminId: adminUser.id,
      });

      await sqliteOperationsStorage.recordAdminAuditLog({
        adminId: adminUser.id,
        adminName: adminUser.name,
        adminEmail: adminUser.email,
        action: 'KIOSK_POLICY_TEST',
        targetType: 'kiosk',
        targetId: kioskId,
        justification: `Ajuste autorizado para ${rawEmail} / ${rawPhone}`,
        previousState: { password: 'OldSecret!', pin: '1111', status: 'ativo' },
        newState: { password: 'NewSecret!', status: 'suspenso' },
        userAgent: 'Mozilla/5.0 SecretBrowserAgent',
      });

      const adminAuditLogs = await sqliteOperationsStorage.getAdminAuditLogs({ limit: 20 });
      const policyLog = adminAuditLogs.find((l) => l.action === 'KIOSK_POLICY_TEST');
      assert(policyLog, 'Admin audit log encontrado');
      assert.equal(policyLog.adminEmail, maskEmail(adminUser.email), 'adminEmail mascarado no admin_audit_log');
      assert.equal(policyLog.userAgent, null, 'userAgent omitido no admin_audit_log');
      assert(!policyLog.justification?.includes(rawEmail), 'E-mail mascarado na justificativa');
      assert(!policyLog.justification?.includes('98765-4321'), 'Telefone mascarado na justificativa');
      assert(!policyLog.previousState?.includes('OldSecret!'), 'previousState omite password');
      assert(!policyLog.previousState?.includes('1111'), 'previousState omite pin');
      assert(policyLog.newState?.includes('suspenso'), 'Rastreabilidade de estado preservada');

      const adminCreateLog = adminAuditLogs.find((l) => l.action === 'create_admin');
      assert(adminCreateLog, 'Admin audit log create_admin encontrado');
      assert(!adminCreateLog.newState?.includes(secondAdmin.email), 'create_admin omite email completo em newState');

      // 3e. PostgreSQL (PGlite isolado): paridade completa de mapRowToUmbrella e auditoria
      pgHandle = await createIsolatedTempPostgresPool();
      await runPendingMigrations(pgHandle.pool as any);
      const pgOpsInstance = new PostgresOperationsStorage(pgHandle.pool as any);
      pgOps = pgOpsInstance;

      await pgOpsInstance.seedInitialKiosksIfEmpty(INITIAL_KIOSKS);
      const pgKioskId = `pg_kiosk_lgpd_${Date.now()}`;
      await pgOpsInstance.createKiosk!({
        id: pgKioskId,
        code: 'PGLGPD',
        name: 'Quiosque PG LGPD',
        beach: 'Copacabana',
        city: 'Rio de Janeiro',
        state: 'RJ',
        phone: '(21) 99999-4444',
        email: 'pg.lgpd@praiapay.test',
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
        managerName: 'Gestor PG LGPD',
        managerPin: '4567',
        rating: 5,
        menu: [],
        umbrellas: [
          {
            umbrellaNumber: 1,
            qrCodeHash: rawQrHash,
            status: 'Livre',
            customerName: '',
            customerPhone: '',
            securityCode: '',
            locationEnabled: true,
            coordinates: '',
            peopleCount: 2,
            limitMode: 'per_person',
            spendingLimit: 150,
            checkInTime: '',
          },
        ],
        orders: [],
        attendants: [],
      });
      const pgAdmin = await pgOpsInstance.createAdminUser({
        email: `pg_lgpd_${Date.now()}@praiapay.com.br`,
        name: 'PG Admin LGPD',
        password: 'PgAdmin@Password2026!',
        role: 'superadmin',
      });
      const pgOp = await pgOpsInstance.createOperatorAccount({
        kioskId: pgKioskId,
        username: `pg_op_lgpd_${Date.now()}`,
        password: 'PgOperator@Password2026!',
        role: 'proprietario',
        name: 'PG Operador LGPD',
        mustChangePassword: false,
      });

      // Grava um check-in direto via saveUmbrella e verifica mapRowToUmbrella + getUmbrellaPhoneHash no PG
      const pgUmb = await pgOpsInstance.getUmbrella(pgKioskId, 1);
      assert(pgUmb);
      await pgOpsInstance.saveUmbrella(pgKioskId, {
        ...pgUmb,
        status: 'Confirmado pelo Quiosque',
        customerName: 'Carlos PG',
        customerPhone: rawPhone,
        customerEmail: rawEmail,
        securityCode: rawSecCode,
        qrCodeHash: rawQrHash,
        coordinates: rawCoords,
        customerPhoneVerificationProof: { serverSignature: rawPhoneProof, verifiedAt: Date.now() } as any,
        customerEmailVerificationProof: { serverSignature: rawEmailProof, verifiedAt: Date.now() } as any,
        checkInTime: new Date().toISOString(),
      });
      // Simula coluna legada preenchida no PostgreSQL para confirmar que mapRowToUmbrella nunca expõe cardToken
      await pgHandle.pool.query(
        'UPDATE umbrellas SET card_token = $1 WHERE kiosk_id = $2 AND umbrella_number = 1',
        [rawCardToken, pgKioskId]
      );

      const pgMapped = await pgOpsInstance.getUmbrella(pgKioskId, 1);
      assert(pgMapped);
      assert.equal(pgMapped.customerPhone, maskPhone(rawPhone), 'PG mapRowToUmbrella mascara telefone');
      assert.equal(pgMapped.qrCodeHash, '', 'PG mapRowToUmbrella oculta qrCodeHash');
      assert.equal(pgMapped.coordinates, '', 'PG mapRowToUmbrella oculta coordinates');
      assert.equal(pgMapped.securityCode, '', 'PG mapRowToUmbrella oculta securityCode');
      assert.equal((pgMapped as any).cardToken, undefined, 'PG mapRowToUmbrella oculta cardToken');
      assert.equal(pgMapped.customerEmail, undefined, 'PG mapRowToUmbrella oculta customerEmail');
      assert.equal(await pgOpsInstance.getUmbrellaPhoneHash(pgKioskId, 1), expectedPhoneHash, 'PG getUmbrellaPhoneHash correto');

      // Pairing + failed PIN + admin audit no PG
      const pgPairing = await pgOpsInstance.createPairingTicketAtomic({
        kioskId: pgKioskId,
        deviceLabel: 'Tablet PG 01',
        isManagerDevice: false,
        createdByOperatorId: pgOp.id,
      });
      await pgOpsInstance.redeemPairingTicketAtomic({
        kioskId: pgKioskId,
        ticketCode: pgPairing.ticketCode,
        deviceId: 'dev_pg_paired_01',
        deviceLabel: 'Tablet PG 01',
      });
      await pgOpsInstance.authenticateAttendantPin({
        kioskId: pgKioskId,
        attendantId: 'pg_unknown_attendant_secret',
        pin: '0000',
        deviceId: 'dev_test_pg_pin',
      });
      await pgOpsInstance.recordAuditLog({
        kioskId: pgKioskId,
        action: 'pg_lgpd_probe',
        performedById: pgOp.id,
        performedByRole: 'proprietario',
        details: JSON.stringify({
          customerPhone: rawPhone,
          pin: '5678',
          token: 'secret_pg_token_val',
          note: 'pg_rastreavel',
        }),
      });

      const pgAuditRes = await pgHandle.pool.query(
        'SELECT action, details FROM attendant_audit_log WHERE kiosk_id = $1',
        [pgKioskId]
      );
      const pgRedeemRow = pgAuditRes.rows.find((r: any) => r.action === 'device_paired_via_ticket');
      assert(pgRedeemRow && !String(pgRedeemRow.details).includes(pgPairing.ticketCode), 'PG pairing redeem omite ticketCode');
      const pgPinRow = pgAuditRes.rows.find((r: any) => r.action === 'pin_login_failed_unknown_user');
      assert(pgPinRow && !String(pgPinRow.details).includes('pg_unknown_attendant_secret'), 'PG failed PIN omite attendantId desconhecido');
      const pgProbeRow = pgAuditRes.rows.find((r: any) => r.action === 'pg_lgpd_probe');
      assert(pgProbeRow);
      assertNoRawSecretsInPayload(pgProbeRow.details, [rawPhone, '5678', 'secret_pg_token_val'], 'PG recordAuditLog');
      assert(String(pgProbeRow.details).includes('pg_rastreavel'), 'PG rastreabilidade preservada');

      await pgOpsInstance.recordAdminAuditLog({
        adminId: pgAdmin.id,
        adminName: pgAdmin.name,
        adminEmail: pgAdmin.email,
        action: 'PG_ADMIN_PROBE',
        targetType: 'kiosk',
        targetId: pgKioskId,
        justification: `Teste ${rawEmail}`,
        previousState: { passwordHash: 'hash123', managerPin: '4321' },
        newState: { status: 'ativo' },
        userAgent: 'PG-Agent/1.0',
      });
      const pgAdminAudits = await pgOpsInstance.getAdminAuditLogs({ limit: 10 });
      const pgAdminProbe = pgAdminAudits.find((a) => a.action === 'PG_ADMIN_PROBE');
      assert(pgAdminProbe);
      assert.equal(pgAdminProbe.adminEmail, maskEmail(pgAdmin.email), 'PG adminEmail mascarado');
      assert.equal(pgAdminProbe.userAgent, null, 'PG userAgent omitido');
      assert(!pgAdminProbe.justification?.includes(rawEmail), 'PG justificativa sem email bruto');
      assert(!pgAdminProbe.previousState?.includes('hash123'), 'PG previousState sem passwordHash');
      assert(!pgAdminProbe.previousState?.includes('4321'), 'PG previousState sem managerPin');

      console.log('✅ SUCESSO: Teste 3 (Auditoria minimizada SQLite e PostgreSQL) passou!\n');

      // ========================================================================
      // 4. VERIFICAÇÃO DE NÃO EXPOSIÇÃO DE CREDENCIAIS INICIAIS / TOKENS / PROVAS
      // ========================================================================
      console.log('4. Testando não exposição de credenciais iniciais, PINs e provas OTP...');

      const respEmail = `novo.resp.${Date.now()}@quiosque.com.br`;
      const respPhone = '(21) 97777-1122';
      const respPin = '8899';
      const respDigits = respPhone.replace(/\D/g, '');
      const respHash = crypto.createHash('sha256').update(respDigits).digest('hex');
      const proofPhoneResp = serverVerificationService.generateServerToken(
        'quiosque_responsavel',
        'resp_onboarding_33',
        'phone',
        respHash,
        serverVerificationService.maskPhoneNumber(respPhone),
        Date.now()
      );

      const newKioskId = `kiosk_create_lgpd_${Date.now()}`;
      const createKioskRes = await fetch(`${baseUrl}/kiosks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-token': adminToken,
        },
        body: JSON.stringify({
          id: newKioskId,
          code: 'NLGPD',
          name: 'Quiosque Novo LGPD',
          legalName: 'Quiosque Novo LGPD Ltda',
          documentNumber: '12.345.678/0001-90',
          beach: 'Leblon',
          address: 'Posto 12',
          city: 'Rio de Janeiro',
          state: 'RJ',
          region: 'Sudeste',
          totalUmbrellas: 1,
          managerName: 'Responsável Teste',
          phone: respPhone,
          whatsapp: respPhone,
          email: respEmail,
          managerPin: respPin,
          password: 'ShouldNeverBeReturned123!',
          phoneVerificationProof: proofPhoneResp,
          umbrellas: [
            {
              umbrellaNumber: 1,
              qrCodeHash: 'QR-INIT-SECRET',
              status: 'Livre',
              customerName: '',
              customerPhone: '',
              securityCode: '',
              locationEnabled: false,
              coordinates: '',
              peopleCount: 1,
              limitMode: 'total',
              spendingLimit: 100,
              checkInTime: '',
            },
          ],
        }),
      });
      assert.equal(createKioskRes.status, 201, 'POST /kiosks cria quiosque');
      const createKioskJson: any = await createKioskRes.json();
      assert.equal(createKioskJson.kiosk.managerPin, undefined, 'POST /kiosks omite managerPin');
      assert.equal(createKioskJson.kiosk.pin, undefined, 'POST /kiosks omite pin');
      assert.equal(createKioskJson.kiosk.password, undefined, 'POST /kiosks omite password');
      assert.equal(createKioskJson.kiosk.pinHash, undefined, 'POST /kiosks omite pinHash');
      assert.equal(createKioskJson.kiosk.passwordHash, undefined, 'POST /kiosks omite passwordHash');
      assert.equal(createKioskJson.kiosk.phoneVerificationProof, undefined, 'POST /kiosks omite phoneVerificationProof');
      assert.equal(createKioskJson.kiosk.emailVerificationProof, undefined, 'POST /kiosks omite emailVerificationProof');
      assert.equal(createKioskJson.kiosk.umbrellas[0].qrCodeHash, '', 'POST /kiosks sanitiza umbrella inicial');

      // Verifica sanitizers diretos com entradas extras
      const sUmb = sanitizeUmbrellaForHttp({
        umbrellaNumber: 5,
        qrCodeHash: 'QR5',
        status: 'Confirmado pelo Quiosque',
        customerName: 'Ana',
        customerPhone: '11988887777',
        customerEmail: 'ana@test.com',
        securityCode: '1234',
        registeredDeviceId: 'dev_x',
        cardBrand: 'Visa',
        cardLast4: '1111',
        cardToken: 'tok_x',
        cardTokenVerified: true,
        locationEnabled: true,
        coordinates: '-23,-46',
        peopleCount: 1,
        limitMode: 'total',
        spendingLimit: 50,
        checkInTime: '',
        customerPhoneVerificationProof: { serverSignature: 'p1', verifiedAt: Date.now() } as any,
        customerEmailVerificationProof: { serverSignature: 'p2', verifiedAt: Date.now() } as any,
      } as any);
      assert.equal(sUmb.customerPhone, '(11) 9****-7777');
      assert.equal(sUmb.securityCode, '');
      assert.equal(sUmb.qrCodeHash, '');
      assert.equal(sUmb.coordinates, '');
      assert.equal((sUmb as any).cardToken, undefined);
      assert.equal((sUmb as any).cardBrand, undefined);
      assert.equal((sUmb as any).cardLast4, undefined);
      assert.equal((sUmb as any).cardTokenVerified, undefined);
      assert.equal(sUmb.customerEmail, undefined);
      assert.equal(sUmb.registeredDeviceId, undefined);
      assert.equal(sanitizeClosedReceiptForHttp(null), null);
      assert.equal(sanitizeZeroConsumptionForHttp(null), null);
      assert(sanitizeAuditValue({ ticketCode: 'PRK-1122', safe: 1 })?.includes('[REDACTED]'));

      console.log('✅ SUCESSO: Teste 4 (Credenciais e provas protegidas) passou!\n');
      console.log('==================================================================');
      console.log('TODOS OS TESTES DA ETAPA 3.3 PASSARAM COM SUCESSO!');
      console.log('==================================================================');
    } finally {
      await new Promise<void>((r) => apiServer.close(() => r()));
    }
  } finally {
    if (pgOps) {
      await pgOps.close().catch(() => {});
    } else if (pgHandle) {
      await pgHandle.cleanup().catch(() => {});
    }
    await sqliteOperationsStorage.close().catch(() => {});
    isolatedTestDb.cleanup();
  }
}

runTests().catch((err) => {
  console.error('❌ FALHA NA SUÍTE DE TESTES ETAPA 3.3:', err);
  process.exit(1);
});
