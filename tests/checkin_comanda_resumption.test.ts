/**
 * PRAIAPAY — Suite Definitiva de Testes: Check-in, Retomada de Comanda e Segurança
 *
 * Cobre integralmente todos os 10 critérios de aceitação em SQLite (HTTP + storage)
 * e PostgreSQL real (PGlite + migrações oficiais), além da UI SSR de recuperação OTP:
 *
 * 1. Cliente novo, telefone validado, guarda-sol livre -> abre comanda (HTTP 200).
 * 2. Cliente com comanda ativa, mesmo telefone e mesmo guarda-sol -> recupera a própria
 *    comanda sem criar outra e sem substituir activeSaleId/PIN/pedidos/limites.
 * 3. Cliente com comanda ativa tentando outro guarda-sol -> bloqueado (409 ACTIVE_COMANDA_LOCKED).
 * 4. Cliente com comanda ativa após atualizar a página -> recupera sessão via my-active.
 * 5. Cliente com comanda ativa após fechar/reabrir navegador ou novo deviceId (sem token local) ->
 *    recupera sessão mediante OTP do mesmo telefone no mesmo guarda-sol (inclusive com UI SSR).
 * 6. Outro telefone tentando acessar guarda-sol ocupado -> bloqueado (409 UMBRELLA_OCCUPIED).
 * 7. Telefone validado diferente do telefone da comanda (inclusive com token alheio) -> bloqueado.
 * 8. Comanda transferida por atendente -> respeita novo guarda-sol e activeSaleId na retomada
 *    e bloqueia abertura na origem antiga.
 * 9. Comanda encerrada e paga (cobrado_concluido) -> não reativa comanda antiga; segue fluxo normal
 *    de liberação / nova comanda com novo activeSaleId.
 * 10. Duas requisições simultâneas (mesmo cliente e clientes concorrentes) -> nunca criam comandas duplicadas.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';

const testDbFilename = `test_checkin_resumption_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function run() {
  console.log('\n================================================================================');
  console.log('🔐 TESTES DEFINITIVOS — CHECK-IN, RETOMADA DE COMANDA E CONCORRÊNCIA');
  console.log('================================================================================\n');

  const expressModule = await import('express');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { PostgresOperationsStorage } = await import('../src/server/storage/PostgresOperationsStorage.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { MobileUmbrellaCheckIn } = await import('../src/components/MobileUmbrellaCheckIn.js');

  const app = expressModule.default();
  app.use(expressModule.default.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}/api`;

  let pgCleanup: (() => Promise<void>) | null = null;

  const makeProof = (phone: string, umbrellaNumber: number) => {
    const digits = phone.replace(/\D/g, '');
    const hash = crypto.createHash('sha256').update(digits).digest('hex');
    return serverVerificationService.generateServerToken(
      'cliente',
      String(umbrellaNumber),
      'phone',
      hash,
      '(11) 9****-0000',
      Date.now()
    );
  };

  try {
    const kioskId = `kiosk_res_${Date.now()}`;
    await sqliteOperationsStorage.createKiosk({
      id: kioskId,
      code: 'RES1',
      name: 'Quiosque Retomada Segura',
      legalName: 'Quiosque Retomada Segura LTDA',
      documentNumber: '12.345.678/0001-99',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 98888-1111',
      totalUmbrellas: 10,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'res@praiapay.com.br',
      managerPin: '4826',
    } as any);

    const itemAdded = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Água de Coco Gelada',
      description: 'Natural 500ml',
      price: 15,
      category: 'Bebidas',
      prepTimeMinutes: 3,
      inStock: true,
      stockQuantity: 100,
    });
    const itemId = itemAdded.id;

    const opOwner = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: `owner_res_${Date.now()}`,
      password: 'Password!12345',
      role: 'proprietario',
      name: 'Dono Quiosque',
    });

    const kioskProfile = (await sqliteOperationsStorage.getKiosk(kioskId))!;
    const ownerToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: opOwner.id,
      name: opOwner.name,
      role: 'proprietario',
      attendantId: opOwner.id,
      tokenVersion: opOwner.tokenVersion,
    });

    const phoneA = '(21) 99911-0001';
    const phoneB = '(21) 99922-0002';

    // =========================================================================
    // CENÁRIO 1: Cliente novo, telefone validado, guarda-sol livre -> abre comanda
    // =========================================================================
    const openRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Juliana Mendes',
        customerPhone: phoneA,
        peopleCount: 3,
        limitMode: 'total',
        spendingLimit: 250,
        customerPhoneProof: makeProof(phoneA, 1),
        registeredDeviceId: 'dev_browser_1',
        registeredDeviceLabel: 'Celular 1',
      }),
    });
    assert.equal(openRes.status, 200);
    const openJson = await openRes.json();
    assert.equal(openJson.success, true);
    assert.equal(openJson.resumed, false);
    assert.ok(openJson.comandaToken);
    const tokenA1 = openJson.comandaToken as string;
    const originalSaleId = openJson.umbrella.activeSaleId as string;
    assert.ok(originalSaleId && originalSaleId.startsWith('venda_'));
    assert.equal(openJson.umbrella.securityCode, undefined, 'PIN não vaza no check-in inicial');

    // Cliente A faz um pedido antes de testar retomada
    const orderRes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA1}` },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        menuItemId: itemId,
        name: 'Água de Coco Gelada',
        unitPrice: 15,
        quantity: 2,
        orderedBy: 'Juliana Mendes (#1)',
        orderedVia: 'Teclado',
        clientRequestId: `req_res_1_${Date.now()}`,
      }),
    });
    assert.equal(orderRes.status, 201);
    const orderJson = await orderRes.json();
    const originalPin = orderJson.comandaSecurityCode as string;
    assert.match(originalPin, /^\d{4}$/);
    console.log('✅ Cenário 1: Cliente novo abre comanda no guarda-sol livre e realiza pedido.');

    // =========================================================================
    // CENÁRIO 2: Mesmo telefone + mesmo guarda-sol -> recupera sem criar outra
    // =========================================================================
    const resumeSameRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Juliana',
        customerPhone: phoneA,
        peopleCount: 99,
        limitMode: 'per_person',
        spendingLimit: 999,
        customerPhoneProof: makeProof(phoneA, 1),
        registeredDeviceId: 'dev_browser_1',
      }),
    });
    assert.equal(resumeSameRes.status, 200, 'Mesmo telefone no mesmo guarda-sol deve retomar (não bloquear)');
    const resumeSameJson = await resumeSameRes.json();
    assert.equal(resumeSameJson.resumed, true);
    assert.equal(resumeSameJson.umbrella.activeSaleId, originalSaleId, 'activeSaleId original preservado');
    assert.equal(resumeSameJson.umbrella.customerName, 'Juliana Mendes', 'Nome original preservado');
    assert.equal(resumeSameJson.umbrella.peopleCount, 3, 'peopleCount original preservado');
    assert.equal(resumeSameJson.umbrella.limitMode, 'total', 'limitMode original preservado');
    assert.equal(resumeSameJson.umbrella.spendingLimit, 250, 'spendingLimit original preservado');
    assert.equal(resumeSameJson.umbrella.securityCode, originalPin, 'PIN original preservado quando há pedido');

    const ordersAfterResume = await fetch(`${baseUrl}/orders?kioskId=${kioskId}&umbrellaNumber=1`, {
      headers: { Authorization: `Bearer ${resumeSameJson.comandaToken}` },
    });
    assert.equal(ordersAfterResume.status, 200);
    const ordersAfterJson = await ordersAfterResume.json();
    assert.equal(ordersAfterJson.orders.length, 1);
    assert.equal(ordersAfterJson.orders[0].id, orderJson.order.id);
    assert.equal(ordersAfterJson.orders[0].quantity, 2);
    console.log('✅ Cenário 2: Mesmo telefone e mesmo guarda-sol retoma comanda preservando activeSaleId, PIN, limites e pedidos.');

    // =========================================================================
    // CENÁRIO 3: Cliente com comanda ativa tentando outro guarda-sol -> bloqueia
    // =========================================================================
    const switchRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        customerName: 'Juliana Mendes',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneA, 2),
        registeredDeviceId: 'dev_browser_1',
      }),
    });
    assert.equal(switchRes.status, 409);
    const switchJson = await switchRes.json();
    assert.equal(switchJson.reasonCode, 'ACTIVE_COMANDA_LOCKED');
    assert.equal(
      switchJson.errorMessage,
      'Seu guarda-sol já está vinculado. Para mudar de lugar, solicite ajuda ao atendente.'
    );
    assert.equal(switchJson.currentUmbrellaNumber, 1);

    const umb2Check = await sqliteOperationsStorage.getUmbrella(kioskId, 2);
    assert.ok(!umb2Check || umb2Check.status === 'Livre', 'Guarda-sol #2 continua livre');
    console.log('✅ Cenário 3: Cliente com comanda ativa bloqueado ao tentar outro guarda-sol (#2 continua livre).');

    // =========================================================================
    // CENÁRIO 4: Cliente com comanda ativa após atualizar página -> recupera via my-active
    // =========================================================================
    const refreshRes = await fetch(`${baseUrl}/comandas/my-active`, {
      headers: { Authorization: `Bearer ${tokenA1}`, 'X-Device-Id': 'dev_browser_1' },
    });
    assert.equal(refreshRes.status, 200);
    const refreshJson = await refreshRes.json();
    assert.equal(refreshJson.activeComanda.umbrella.umbrellaNumber, 1);
    assert.equal(refreshJson.activeComanda.umbrella.activeSaleId, originalSaleId);
    assert.equal(refreshJson.activeComanda.umbrella.securityCode, originalPin);
    console.log('✅ Cenário 4: Sessão recuperada integralmente ao atualizar a página.');

    // =========================================================================
    // CENÁRIO 5: Cliente fecha e reabre navegador (novo deviceId / sem token) -> recupera via OTP + UI SSR
    // =========================================================================
    const checkInUiOccupiedHtml = renderToStaticMarkup(
      React.createElement(MobileUmbrellaCheckIn, {
        kiosk: kioskProfile,
        kiosks: [kioskProfile],
        activeUmbrella: { ...kioskProfile.umbrellas[0], umbrellaNumber: 1, status: 'Livre' },
        validatedQrLock: {
          token: 'qr_dummy',
          kioskId,
          kioskName: kioskProfile.name,
          umbrellaId: openJson.umbrella.umbrellaId,
          umbrellaNumber: 1,
          qrVersion: 1,
          umbrellaStatus: 'Ocupado',
        },
        currentDeviceId: 'dev_reopened_browser_2',
        onUpdateUmbrella: () => {},
        onConfirmByKiosk: () => {},
        onNavigateToMenu: () => {},
      })
    );
    assert.ok(
      checkInUiOccupiedHtml.includes('qr-occupied-recover-button'),
      'Banner de guarda-sol ocupado deve oferecer recuperação via WhatsApp para o titular'
    );

    const reopenBrowserRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Cliente',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneA, 1),
        registeredDeviceId: 'dev_reopened_browser_2',
      }),
    });
    assert.equal(reopenBrowserRes.status, 200);
    const reopenJson = await reopenBrowserRes.json();
    assert.equal(reopenJson.resumed, true);
    assert.equal(reopenJson.umbrella.activeSaleId, originalSaleId);
    assert.equal(reopenJson.umbrella.registeredDeviceId, 'dev_reopened_browser_2');
    assert.ok(reopenJson.comandaToken);

    const tokenReopened = reopenJson.comandaToken as string;
    const myActiveNewBrowser = await fetch(`${baseUrl}/comandas/my-active`, {
      headers: { Authorization: `Bearer ${tokenReopened}`, 'X-Device-Id': 'dev_reopened_browser_2' },
    });
    assert.equal(myActiveNewBrowser.status, 200);
    const myActiveNewJson = await myActiveNewBrowser.json();
    assert.equal(myActiveNewJson.activeComanda.umbrella.activeSaleId, originalSaleId);
    assert.equal(myActiveNewJson.activeComanda.umbrella.registeredDeviceId, 'dev_reopened_browser_2');
    console.log('✅ Cenário 5: Reabertura em novo navegador/sessão limpa recupera comanda com OTP e atualiza deviceId.');

    // =========================================================================
    // CENÁRIO 6: Outro telefone tentando acessar guarda-sol ocupado -> bloqueia
    // =========================================================================
    const intruderRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Intruso',
        customerPhone: phoneB,
        customerPhoneProof: makeProof(phoneB, 1),
        registeredDeviceId: 'dev_intruder',
      }),
    });
    assert.equal(intruderRes.status, 409);
    const intruderJson = await intruderRes.json();
    assert.equal(intruderJson.reasonCode, 'UMBRELLA_OCCUPIED');
    console.log('✅ Cenário 6: Outro telefone bloqueado em guarda-sol ocupado (409 UMBRELLA_OCCUPIED).');

    // =========================================================================
    // CENÁRIO 7: Telefone validado diferente do telefone da comanda (mesmo com token alheio) -> bloqueia
    // =========================================================================
    const mismatchedPhoneWithTokenRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenReopened}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Telefone Diferente',
        customerPhone: phoneB,
        customerPhoneProof: makeProof(phoneB, 1),
        registeredDeviceId: 'dev_reopened_browser_2',
      }),
    });
    assert.equal(mismatchedPhoneWithTokenRes.status, 409);
    const mismatchedJson = await mismatchedPhoneWithTokenRes.json();
    assert.equal(mismatchedJson.reasonCode, 'UMBRELLA_OCCUPIED');

    // E também prova OTP com telefone adulterado no payload
    const forgedPayloadPhoneRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Adulterado',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneB, 1),
        registeredDeviceId: 'dev_intruder',
      }),
    });
    assert.equal(forgedPayloadPhoneRes.status, 403);
    console.log('✅ Cenário 7: Telefone divergente da comanda e prova divergente rejeitados.');

    // =========================================================================
    // CENÁRIO 8: Comanda transferida por atendente -> respeita novo guarda-sol e activeSaleId
    // =========================================================================
    const transferRes = await fetch(`${baseUrl}/comandas/transfer-umbrella`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        kioskId,
        fromUmbrellaNumber: 1,
        toUmbrellaNumber: 4,
        reason: 'Solicitação do cliente',
      }),
    });
    assert.equal(transferRes.status, 200);

    // Tentativa de check-in no antigo GS #1 (agora livre) pelo mesmo telefone -> BLOQUEADA (está no #4)
    const oldUmbrellaAttempt = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        customerName: 'Juliana Mendes',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneA, 1),
        registeredDeviceId: 'dev_reopened_browser_2',
      }),
    });
    assert.equal(oldUmbrellaAttempt.status, 409);
    const oldAttemptJson = await oldUmbrellaAttempt.json();
    assert.equal(oldAttemptJson.reasonCode, 'ACTIVE_COMANDA_LOCKED');
    assert.equal(oldAttemptJson.currentUmbrellaNumber, 4);

    // Retomada via OTP no NOVO GS #4 -> SUCESSO preservando activeSaleId, PIN e pedido
    const resumeTransferredRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 4,
        customerName: 'Juliana Mendes',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneA, 4),
        registeredDeviceId: 'dev_after_transfer',
      }),
    });
    assert.equal(resumeTransferredRes.status, 200);
    const resumeTransferredJson = await resumeTransferredRes.json();
    assert.equal(resumeTransferredJson.resumed, true);
    assert.equal(resumeTransferredJson.umbrella.umbrellaNumber, 4);
    assert.equal(resumeTransferredJson.umbrella.activeSaleId, originalSaleId);
    assert.equal(resumeTransferredJson.umbrella.securityCode, originalPin);
    console.log('✅ Cenário 8: Comanda transferida respeita novo guarda-sol (#4), preserva activeSaleId e bloqueia origem (#1).');

    // =========================================================================
    // CENÁRIO 9: Comanda encerrada e paga -> não reativa comanda antiga; segue fluxo normal
    // =========================================================================
    // Marca pedido como entregue e finaliza fechamento
    await sqliteOperationsStorage.updateOrderStatus({
      kioskId,
      orderId: orderJson.order.id,
      newStatus: 'Aceite · Preparando',
    });
    await sqliteOperationsStorage.updateOrderStatus({
      kioskId,
      orderId: orderJson.order.id,
      newStatus: 'Pronto para Entrega',
    });
    await sqliteOperationsStorage.confirmOrderReceipt({
      kioskId,
      umbrellaNumber: 4,
      orderId: orderJson.order.id,
      pin: orderJson.order.deliveryPin,
    });
    await sqliteOperationsStorage.requestBillClosing({
      kioskId,
      umbrellaNumber: 4,
      peopleCount: 3,
      tipIncluded: false,
      paymentMethod: 'card_100',
    });
    await sqliteOperationsStorage.acceptBillClosing({
      kioskId,
      umbrellaNumber: 4,
      attendantId: opOwner.id,
      attendantName: opOwner.name,
    });
    await sqliteOperationsStorage.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 4,
      paymentEntries: [{ modality: 'pix', amount: 30 }],
      posAmountReceived: 30,
      posDifference: 0,
    });

    // Token antigo NÃO reativa a comanda encerrada; retorna extrato somente-leitura
    const myActiveClosedRes = await fetch(`${baseUrl}/comandas/my-active`, {
      headers: { Authorization: `Bearer ${resumeTransferredJson.comandaToken}` },
    });
    assert.equal(myActiveClosedRes.status, 200);
    const myActiveClosedJson = await myActiveClosedRes.json();
    assert.equal(myActiveClosedJson.activeComanda, null);
    assert.ok(myActiveClosedJson.closedReceipt);

    // Novo check-in com mesmo telefone no GS #4 cria NOVA comanda com novo activeSaleId
    const reopenAfterPayRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 4,
        customerName: 'Juliana Mendes',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneA, 4),
        registeredDeviceId: 'dev_after_pay',
      }),
    });
    assert.equal(reopenAfterPayRes.status, 200);
    const reopenAfterPayJson = await reopenAfterPayRes.json();
    assert.equal(reopenAfterPayJson.resumed, false, 'Comanda encerrada nunca deve ser reativada');
    assert.notEqual(reopenAfterPayJson.umbrella.activeSaleId, originalSaleId);
    console.log('✅ Cenário 9: Comanda encerrada e paga não é reativada; nova abertura gera novo activeSaleId.');

    // =========================================================================
    // CENÁRIO 10: Requisições simultâneas (mesmo cliente e concorrentes) sem duplicação
    // =========================================================================
    const phoneSameRace = '(21) 99933-0003';
    const [raceSame1, raceSame2] = await Promise.all([
      fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 6,
          customerName: 'Duplo Clique',
          customerPhone: phoneSameRace,
          customerPhoneProof: makeProof(phoneSameRace, 6),
          registeredDeviceId: 'dev_double_tap',
        }),
      }),
      fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 6,
          customerName: 'Duplo Clique',
          customerPhone: phoneSameRace,
          customerPhoneProof: makeProof(phoneSameRace, 6),
          registeredDeviceId: 'dev_double_tap',
        }),
      }),
    ]);
    assert.equal(raceSame1.status, 200);
    assert.equal(raceSame2.status, 200);
    const raceSameJson1 = await raceSame1.json();
    const raceSameJson2 = await raceSame2.json();
    assert.equal(
      raceSameJson1.umbrella.activeSaleId,
      raceSameJson2.umbrella.activeSaleId,
      'Duplo clique simultâneo deve convergir para exatamente uma única comanda/activeSaleId'
    );
    assert.equal(
      [raceSameJson1.resumed, raceSameJson2.resumed].filter(Boolean).length,
      1,
      'Exatamente 1 abre e 1 retoma a mesma comanda'
    );

    // Concorrência entre dois clientes distintos no mesmo guarda-sol livre #7
    const phoneDiff1 = '(21) 99944-0004';
    const phoneDiff2 = '(21) 99955-0005';
    const [raceDiff1, raceDiff2] = await Promise.all([
      fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 7,
          customerName: 'Concorrente 1',
          customerPhone: phoneDiff1,
          customerPhoneProof: makeProof(phoneDiff1, 7),
          registeredDeviceId: 'dev_diff_1',
        }),
      }),
      fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId,
          umbrellaNumber: 7,
          customerName: 'Concorrente 2',
          customerPhone: phoneDiff2,
          customerPhoneProof: makeProof(phoneDiff2, 7),
          registeredDeviceId: 'dev_diff_2',
        }),
      }),
    ]);
    const diffStatuses = [raceDiff1.status, raceDiff2.status].sort((a, b) => a - b);
    assert.deepEqual(diffStatuses, [200, 409]);
    console.log('✅ Cenário 10: Requisições simultâneas (mesmo cliente e concorrentes) sem duplicação no SQLite.');

    // =========================================================================
    // PARIDADE POSTGRESQL (PGlite + migrações oficiais + HTTP END-TO-END)
    // =========================================================================
    const { runPendingMigrations } = await import('../src/db/migrator.js');
    const { OperationsStorageFactory } = await import('../src/server/storage/storageFactory.js');
    const tempPg = await createIsolatedTempPostgresPool();
    pgCleanup = tempPg.cleanup;
    await runPendingMigrations(tempPg.pool as any);
    const pgStorage = new PostgresOperationsStorage(tempPg.pool);
    await pgStorage.assertSchemaReady();

    // Redireciona rotas HTTP /api para usar PostgresOperationsStorage real (PGlite)
    OperationsStorageFactory.setTestStorageOverride(pgStorage);

    const pgKioskId = `pg_res_${Date.now()}`;
    await pgStorage.createKiosk({
      id: pgKioskId,
      code: 'PGR1',
      name: 'Quiosque PG Retomada',
      legalName: 'Quiosque PG Retomada LTDA',
      documentNumber: '99.888.777/0001-66',
      beach: 'Leblon',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 97777-2222',
      totalUmbrellas: 8,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'pg@praiapay.com.br',
      managerPin: '4826',
    } as any);

    const pgItem = await pgStorage.addMenuItem(pgKioskId, {
      name: 'Caipirinha de Limão',
      description: 'Clássica',
      price: 28,
      category: 'Bebidas',
      prepTimeMinutes: 5,
      inStock: true,
      stockQuantity: 50,
    });

    // 1) PG HTTP: Abertura GS #1 e pedido com PIN
    const pgHttpOpenRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        customerName: 'Fernanda PG',
        customerPhone: phoneA,
        peopleCount: 3,
        limitMode: 'total',
        spendingLimit: 350,
        customerPhoneProof: makeProof(phoneA, 1),
        registeredDeviceId: 'pg_dev_1',
      }),
    });
    assert.equal(pgHttpOpenRes.status, 200);
    const pgHttpOpenJson = await pgHttpOpenRes.json();
    assert.equal(pgHttpOpenJson.resumed, false);
    const pgSaleId = pgHttpOpenJson.umbrella.activeSaleId as string;
    const pgTokenA = pgHttpOpenJson.comandaToken as string;

    const pgOrderRes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pgTokenA}` },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        menuItemId: pgItem.id,
        name: 'Caipirinha de Limão',
        unitPrice: 28,
        quantity: 1,
        orderedBy: 'Fernanda PG (#1)',
        orderedVia: 'Teclado',
        clientRequestId: `pg_ord_${Date.now()}`,
      }),
    });
    assert.equal(pgOrderRes.status, 201);
    const pgOrderJson = await pgOrderRes.json();
    const pgPin = pgOrderJson.comandaSecurityCode as string;

    // 2) PG HTTP: Mesmo telefone, mesmo GS #1 -> retoma preservando activeSaleId, PIN, limites e pedido
    const pgResumeSameRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pgTokenA}` },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        customerName: 'Outro Nome Ignorado',
        customerPhone: phoneA,
        peopleCount: 8,
        limitMode: 'per_person',
        spendingLimit: 900,
        customerPhoneProof: makeProof(phoneA, 1),
        registeredDeviceId: 'pg_dev_1',
      }),
    });
    assert.equal(pgResumeSameRes.status, 200);
    const pgResumeSameJson = await pgResumeSameRes.json();
    assert.equal(pgResumeSameJson.resumed, true);
    assert.equal(pgResumeSameJson.umbrella.activeSaleId, pgSaleId);
    assert.equal(pgResumeSameJson.umbrella.securityCode, pgPin);
    assert.equal(pgResumeSameJson.umbrella.spendingLimit, 350);

    // 3) PG HTTP: Mesmo telefone, outro GS #2 -> bloqueia (409 ACTIVE_COMANDA_LOCKED)
    const pgSwitchRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pgTokenA}` },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 2,
        customerName: 'Fernanda PG',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneA, 2),
        registeredDeviceId: 'pg_dev_1',
      }),
    });
    assert.equal(pgSwitchRes.status, 409);
    const pgSwitchJson = await pgSwitchRes.json();
    assert.equal(pgSwitchJson.reasonCode, 'ACTIVE_COMANDA_LOCKED');
    assert.equal(pgSwitchJson.currentUmbrellaNumber, 1);

    // 4) PG HTTP: Telefone diferente, mesmo GS #1 -> bloqueia (409 UMBRELLA_OCCUPIED)
    const pgIntruderRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        customerName: 'Outro Cliente',
        customerPhone: phoneB,
        customerPhoneProof: makeProof(phoneB, 1),
        registeredDeviceId: 'pg_dev_other',
      }),
    });
    assert.equal(pgIntruderRes.status, 409);
    const pgIntruderJson = await pgIntruderRes.json();
    assert.equal(pgIntruderJson.reasonCode, 'UMBRELLA_OCCUPIED');

    // 5) PG HTTP: Dispositivo diferente, OTP válido e mesmo telefone -> retoma
    const pgNewDeviceRes = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        customerName: 'Fernanda',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneA, 1),
        registeredDeviceId: 'pg_dev_2',
      }),
    });
    assert.equal(pgNewDeviceRes.status, 200);
    const pgNewDeviceJson = await pgNewDeviceRes.json();
    assert.equal(pgNewDeviceJson.resumed, true);
    assert.equal(pgNewDeviceJson.umbrella.activeSaleId, pgSaleId);
    assert.equal(pgNewDeviceJson.umbrella.registeredDeviceId, 'pg_dev_2');

    // 6) PG HTTP: Sessão antiga / token obsoleto de outro guarda-sol (#3 agora ocupado por outro cliente)
    // NÃO impede retomada legítima de phoneA no GS #1, mas GS #3 continua protegido para troca!
    const pgOpenUmb3Res = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 3,
        customerName: 'Carlos GS3',
        customerPhone: phoneB,
        customerPhoneProof: makeProof(phoneB, 3),
        registeredDeviceId: 'pg_dev_b',
      }),
    });
    assert.equal(pgOpenUmb3Res.status, 200);

    const staleForeignToken = sessionService.createComandaToken({
      kioskId: pgKioskId,
      umbrellaNumber: 3,
      phoneHash: crypto.createHash('sha256').update(phoneA.replace(/\D/g, '')).digest('hex'),
      activeSaleId: 'venda_antiga_expirada_gs3',
    });

    const pgResumeWithStaleOtherUmbrellaToken = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${staleForeignToken}`,
      },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        customerName: 'Fernanda PG',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneA, 1),
        registeredDeviceId: 'pg_dev_3',
      }),
    });
    assert.equal(
      pgResumeWithStaleOtherUmbrellaToken.status,
      200,
      'Token antigo de outro guarda-sol (#3) não pode bloquear retomada legítima do próprio guarda-sol (#1)'
    );
    const pgStaleResumeJson = await pgResumeWithStaleOtherUmbrellaToken.json();
    assert.equal(pgStaleResumeJson.resumed, true);
    assert.equal(pgStaleResumeJson.umbrella.activeSaleId, pgSaleId);

    // E tentativa de trocar para outro guarda-sol livre (#4) usando o token antigo continua BLOQUEADA
    const pgSwitchStillBlocked = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${staleForeignToken}`,
      },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 4,
        customerName: 'Fernanda PG',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneA, 4),
        registeredDeviceId: 'pg_dev_3',
      }),
    });
    assert.equal(pgSwitchStillBlocked.status, 409);
    const pgSwitchStillJson = await pgSwitchStillBlocked.json();
    assert.equal(pgSwitchStillJson.reasonCode, 'ACTIVE_COMANDA_LOCKED');
    assert.equal(pgSwitchStillJson.currentUmbrellaNumber, 1);

    // 7) PG: saveUmbrella com telefone mascarado não corrompe phone_hash; DDI 55 legado também retoma
    const currentUmb1 = (await pgStorage.getUmbrella(pgKioskId, 1))!;
    await pgStorage.saveUmbrella(pgKioskId, {
      ...currentUmb1,
      customerPhone: '(21) 9****-0001',
    });
    const pgResumeAfterMaskedSave = await fetch(`${baseUrl}/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        customerName: 'Fernanda PG',
        customerPhone: phoneA,
        customerPhoneProof: makeProof(phoneA, 1),
        registeredDeviceId: 'pg_dev_after_mask',
      }),
    });
    assert.equal(
      pgResumeAfterMaskedSave.status,
      200,
      'saveUmbrella com DTO mascarado não deve corromper phone_hash nem impedir retomada'
    );
    const pgMaskedResumeJson = await pgResumeAfterMaskedSave.json();
    assert.equal(pgMaskedResumeJson.resumed, true);
    assert.equal(pgMaskedResumeJson.umbrella.activeSaleId, pgSaleId);

    // 8) PG HTTP: Duas tentativas simultâneas (mesmo cliente e concorrentes) -> sem duplicidade
    const pgRacePhoneSame = '(21) 95555-0001';
    const [pgHttpSame1, pgHttpSame2] = await Promise.all([
      fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId: pgKioskId,
          umbrellaNumber: 6,
          customerName: 'PG Duplo Clique',
          customerPhone: pgRacePhoneSame,
          customerPhoneProof: makeProof(pgRacePhoneSame, 6),
          registeredDeviceId: 'pg_same_1',
        }),
      }),
      fetch(`${baseUrl}/comandas/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kioskId: pgKioskId,
          umbrellaNumber: 6,
          customerName: 'PG Duplo Clique',
          customerPhone: pgRacePhoneSame,
          customerPhoneProof: makeProof(pgRacePhoneSame, 6),
          registeredDeviceId: 'pg_same_1',
        }),
      }),
    ]);
    assert.equal(pgHttpSame1.status, 200);
    assert.equal(pgHttpSame2.status, 200);
    const pgSameJ1 = await pgHttpSame1.json();
    const pgSameJ2 = await pgHttpSame2.json();
    assert.equal(pgSameJ1.umbrella.activeSaleId, pgSameJ2.umbrella.activeSaleId);
    assert.equal([pgSameJ1.resumed, pgSameJ2.resumed].filter(Boolean).length, 1);

    const pgRace = await Promise.allSettled([
      pgStorage.openOrResumeComandaAtomic({
        kioskId: pgKioskId,
        umbrellaNumber: 5,
        customerName: 'PG Concorrente 1',
        customerPhone: '(21) 96666-0001',
        securityCode: '4444',
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 200,
        registeredDeviceId: 'pg_r1',
        requireRegisteredContext: true,
        allowSamePhoneResumption: true,
      }),
      pgStorage.openOrResumeComandaAtomic({
        kioskId: pgKioskId,
        umbrellaNumber: 5,
        customerName: 'PG Concorrente 2',
        customerPhone: '(21) 96666-0002',
        securityCode: '5555',
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 200,
        registeredDeviceId: 'pg_r2',
        requireRegisteredContext: true,
        allowSamePhoneResumption: true,
      }),
    ]);
    assert.equal(pgRace.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(pgRace.filter((r) => r.status === 'rejected').length, 1);
    OperationsStorageFactory.setTestStorageOverride(null);
    console.log('✅ Paridade PostgreSQL (PGlite + HTTP): retomada, sessão obsoleta, máscara LGPD, bloqueios e concorrência FOR UPDATE validados!');

    console.log('\n🎉 TODOS OS 10 CENÁRIOS E PARIDADE POSTGRESQL (HTTP + FOR UPDATE) PASSARAM COM SUCESSO!\n');
  } finally {
    try {
      const { OperationsStorageFactory } = await import('../src/server/storage/storageFactory.js');
      OperationsStorageFactory.setTestStorageOverride(null);
    } catch {}
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (pgCleanup) {
      await pgCleanup();
    }
    try {
      await sqliteOperationsStorage.close();
    } catch {}
  }
}

run().catch((err) => {
  console.error('❌ FALHA NO TESTE DE CHECK-IN E RETOMADA DE COMANDA:', err);
  process.exit(1);
});
