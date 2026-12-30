/**
 * PRAIAPAY — Bateria de Testes de Segurança:
 * Bloqueio de Fechamento Unilateral sem Solicitação Prévia do Cliente
 *
 * Cobre todos os 13 cenários obrigatórios (SQLite HTTP + PostgreSQL PGlite + UI SSR):
 *  1. Atendente tentando finalizar comanda com consumo sem solicitação do cliente -> 403 + auditoria
 *  2. Proprietário tentando finalizar sem solicitação do cliente -> 403 + auditoria
 *  3. Gerente tentando finalizar sem solicitação do cliente -> 403 + auditoria
 *  4. Cliente solicitando fechamento com comandaToken -> 200 (e operador tentando /request-closing -> 403)
 *  5. Atendente finalizando comanda após solicitação válida do cliente -> 200
 *  6. Tentativa de finalizar com solicitação cancelada -> bloqueada
 *  7. Tentativa de reutilizar solicitação antiga / já consumida (cobrado_concluido / requestId divergente) -> bloqueada
 *  8. Solicitação pertencente a outra comanda (activeSaleId/phoneHash) ou outro quiosque/guarda-sol -> bloqueada
 *  9. Duas finalizações concorrentes -> apenas uma efetiva, segunda idempotente, 1 recibo / 1 daily_closing
 * 10. Encerramento sem consumo sem solicitação do cliente -> bloqueado (403) + operador bloqueado em /request-zero-consumption-closing
 * 11. Tentativa de falsificar autoria (attendantId/attendantName) em /accept-closing e /confirm-zero-consumption-closing -> ignorada
 * 12. Decisão de taxa de serviço 10% (true/false) preservada e comissão de 2% apenas sobre subtotal de produtos
 * 13. Paridade PostgreSQL vs SQLite incluindo trilha de auditoria (inclusive tentativas bloqueadas fora do rollback) e UI SSR
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { INITIAL_KIOSKS, type KioskProfile } from '../src/data/kiosksData.js';
import {
  CLIENT_CLOSING_REQUEST_REQUIRED_MESSAGE,
  ClientClosingRequestRequiredError,
} from '../src/server/utils/financialMath.js';
import { KioskComandaDetailsScreen } from '../src/components/kiosk/KioskComandaDetailsScreen.js';
import { KioskConferenciaWizard } from '../src/components/kiosk/KioskConferenciaWizard.js';
import { KioskFechamentosScreen } from '../src/components/kiosk/KioskFechamentosScreen.js';

const testDbFilename = `test_client_closing_enforcement_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function postJson(
  baseUrl: string,
  route: string,
  body: Record<string, any>,
  token?: string,
  extraHeaders?: Record<string, string>
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(extraHeaders || {}),
  };
  const res = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

function listSqliteAuditActions(dbPath: string, kioskId: string): Array<{ action: string; attendant_id: string | null; operator_id: string | null; details: string | null }> {
  const db = new DatabaseSync(dbPath);
  try {
    return db
      .prepare('SELECT action, attendant_id, operator_id, details FROM attendant_audit_log WHERE kiosk_id = ? ORDER BY timestamp ASC')
      .all(kioskId) as any[];
  } finally {
    db.close();
  }
}

async function runTests() {
  console.log('\n================================================================================');
  console.log('🛡️  TESTES DE SEGURANÇA: SOLICITAÇÃO PRÉVIA OBRIGATÓRIA DO CLIENTE NO FECHAMENTO');
  console.log('================================================================================\n');

  // -------------------------------------------------------------------------
  // 0. VERIFICAÇÃO SSR DAS TELAS DO QUIOSQUE
  // -------------------------------------------------------------------------
  console.log('0. Validando guardas visuais SSR nas telas do quiosque...');
  const mockKioskNoClosing: KioskProfile = {
    ...INITIAL_KIOSKS[0],
    id: 'kiosk-ui-client-req',
    name: 'Quiosque UI Solicitação',
    attendants: [
      { id: 'att-ui-1', name: 'Rafael Garçom', role: 'Garçom de Areia', isAvailable: true, avatarInitials: 'RG' },
    ],
    orders: [
      {
        id: 'ORD-UI-1',
        umbrellaNumber: 5,
        menuItemId: 'm-1',
        name: 'Água de Coco',
        unitPrice: 10,
        quantity: 2,
        notes: '',
        orderedBy: 'Ana',
        orderedVia: 'Teclado',
        status: 'Entregue no Guarda-Sol',
        timestamp: '12:00',
        estimatedMinutes: 5,
        createdAt: Date.now(),
      },
    ],
    umbrellas: [
      {
        umbrellaNumber: 5,
        qrCodeHash: 'QR-UI-5',
        status: 'Confirmado pelo Quiosque',
        customerName: 'Ana Praia',
        customerPhone: '(21) 99999-5555',
        securityCode: '',
        locationEnabled: true,
        coordinates: '',
        checkInTime: '11:45',
        peopleCount: 1,
        limitMode: 'total',
        spendingLimit: 200,
      },
    ],
  };

  const detailsHtml = renderToStaticMarkup(
    React.createElement(KioskComandaDetailsScreen, {
      umbrellaNumber: 5,
      activeKiosk: mockKioskNoClosing,
      onBack: () => {},
      onStartConferencia: () => {},
    })
  );
  assert.ok(detailsHtml.includes('data-testid="kiosk-awaiting-client-closing-notice"'));
  assert.ok(detailsHtml.includes(CLIENT_CLOSING_REQUEST_REQUIRED_MESSAGE));
  assert.ok(detailsHtml.includes('Conferir Conta'), 'Botão Conferir Conta deve continuar disponível para consulta');

  const wizardHtml = renderToStaticMarkup(
    React.createElement(KioskConferenciaWizard, {
      umbrellaNumber: 5,
      activeKiosk: mockKioskNoClosing,
      onCancel: () => {},
      onComplete: () => {},
    })
  );
  assert.ok(wizardHtml.includes('data-testid="wizard-client-closing-required-block"'));
  assert.ok(wizardHtml.includes(CLIENT_CLOSING_REQUEST_REQUIRED_MESSAGE));
  assert.match(wizardHtml, /<button[^>]*disabled=""[^>]*><span>Continuar<\/span>/, 'Botão Continuar deve estar desabilitado sem solicitação do cliente');

  const fechamentosForgedHtml = renderToStaticMarkup(
    React.createElement(KioskFechamentosScreen, {
      activeKiosk: {
        ...mockKioskNoClosing,
        umbrellas: [
          {
            ...mockKioskNoClosing.umbrellas[0],
            billClosing: {
              requestedAt: '12:05',
              subtotal: 20,
              tipIncluded: true,
              tipAmount: 2,
              totalAmount: 22,
              peopleCount: 1,
              amountPerPerson: 22,
              paymentMethod: 'card_100',
              status: 'solicitado',
            },
          },
        ],
      },
      onBack: () => {},
      onAcceptClosing: () => {},
      onStartConferencia: () => {},
    })
  );
  assert.ok(fechamentosForgedHtml.includes('data-testid="fechamento-client-closing-required-5"'));
  assert.ok(fechamentosForgedHtml.includes(CLIENT_CLOSING_REQUEST_REQUIRED_MESSAGE));
  console.log('   ✅ Telas do quiosque mantêm Conferir Conta para consulta e bloqueiam finalização sem cliente!\n');

  // -------------------------------------------------------------------------
  // 1. BACKEND SQLITE + EXPRESS HTTP (Cenários 1 a 12)
  // -------------------------------------------------------------------------
  const express = (await import('express')).default;
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { OperationsApiClient } = await import('../src/services/operationsApiClient.js');

  await sqliteOperationsStorage.assertSchemaReady();

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  let sqliteSnapshotForParity: {
    auditActions: string[];
    receiptWithTip: any;
    receiptWithoutTip: any;
    zeroClosingRecord: any;
  } | null = null;

  try {
    const kioskId = `kiosk_sec_close_${Date.now()}`;
    const otherKioskId = `kiosk_sec_other_${Date.now()}`;
    for (const [id, code, name, doc] of [
      [kioskId, 'SEC-01', 'Quiosque Segurança Fechamento', '55.555.555/0001-55'],
      [otherKioskId, 'SEC-02', 'Quiosque Vizinho', '66.666.666/0001-66'],
    ] as const) {
      await sqliteOperationsStorage.createKiosk({
        id,
        code,
        name,
        legalName: `${name} LTDA`,
        documentNumber: doc,
        beach: 'Copacabana',
        city: 'Rio de Janeiro',
        state: 'RJ',
        phone: '(21) 98888-5555',
        totalUmbrellas: 20,
        occupiedUmbrellas: 0,
        commissionPercentage: 2.0,
        pixKey: `${id}@praiapay.com.br`,
        managerPin: '1234',
      } as any);
    }

    const ownerAcc = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: `owner_${Date.now()}`,
      password: 'Owner#Strong2026!',
      role: 'proprietario',
      name: 'Dono Real',
    });
    const managerAcc = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: `mgr_${Date.now()}`,
      password: 'Manager#Strong2026!',
      role: 'gerente',
      name: 'Gerente Real',
    });
    const attendantAcc = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: `att_${Date.now()}`,
      password: 'Attendant#Strong2026!',
      role: 'atendente',
      name: 'Atendente Real',
    });

    const ownerToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: ownerAcc.id,
      name: ownerAcc.name,
      role: 'proprietario',
      attendantId: ownerAcc.id,
      tokenVersion: ownerAcc.tokenVersion,
    });
    const managerToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: managerAcc.id,
      name: managerAcc.name,
      role: 'gerente',
      attendantId: managerAcc.id,
      tokenVersion: managerAcc.tokenVersion,
    });
    const pairRes = await postJson(
      baseUrl,
      `/kiosks/${kioskId}/devices/pairing-ticket`,
      { attendantName: 'Atendente Real', deviceLabel: 'Celular Atendente Real' },
      ownerToken
    );
    assert.equal(pairRes.status, 200, JSON.stringify(pairRes.json));
    const devAttId = `dev_att_sec_${Date.now()}`;
    const redeemRes = await postJson(baseUrl, `/kiosks/${kioskId}/devices/redeem-pairing`, {
      ticketCode: pairRes.json.ticket.ticketCode,
      deviceId: devAttId,
    });
    assert.equal(redeemRes.status, 200, JSON.stringify(redeemRes.json));

    const attendantToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: attendantAcc.id,
      name: attendantAcc.name,
      role: 'atendente',
      attendantId: attendantAcc.id,
      deviceId: devAttId,
      tokenVersion: attendantAcc.tokenVersion,
    });

    const menuItem = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Porção de Lula',
      category: 'Pratos',
      description: 'Empanada',
      price: 100.0,
      prepTimeMinutes: 10,
      inStock: true,
      stockQuantity: 100,
    });

    const openComanda = async (targetKiosk: string, umbNum: number, phoneSuffix: string) => {
      const rawPhone = `(21) 97777-${phoneSuffix}`;
      const cleanPhone = `2197777${phoneSuffix}`;
      const phoneHash = crypto.createHash('sha256').update(cleanPhone).digest('hex');
      const proof = serverVerificationService.generateServerToken(
        'cliente',
        String(umbNum),
        'phone',
        phoneHash,
        `(21) 9****-${phoneSuffix}`,
        Date.now()
      );
      await sqliteOperationsStorage.openComandaAtomic({
        kioskId: targetKiosk,
        umbrellaNumber: umbNum,
        customerName: `Cliente GS ${umbNum}`,
        customerPhone: rawPhone,
        securityCode: '1234',
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 1000,
        customerPhoneProof: proof,
        registeredDeviceId: `dev_${targetKiosk}_${umbNum}`,
      });
      const umb = await sqliteOperationsStorage.getUmbrella(targetKiosk, umbNum);
      assert.ok(umb?.activeSaleId);
      const clientToken = sessionService.createComandaToken({
        kioskId: targetKiosk,
        umbrellaNumber: umbNum,
        phoneHash,
        activeSaleId: umb.activeSaleId!,
      });
      return { phoneHash, activeSaleId: umb.activeSaleId!, clientToken, rawPhone };
    };

    const addDeliveredOrder = async (targetKiosk: string, umbNum: number) => {
      const { order } = await sqliteOperationsStorage.placeOrder({
        kioskId: targetKiosk,
        umbrellaNumber: umbNum,
        menuItemId: menuItem.id,
        quantity: 1,
        orderedVia: 'Teclado',
      });
      await sqliteOperationsStorage.updateOrderStatus({ kioskId: targetKiosk, orderId: order.id, newStatus: 'Aceite · Preparando' });
      await sqliteOperationsStorage.updateOrderStatus({ kioskId: targetKiosk, orderId: order.id, newStatus: 'Pronto para entrega' });
      await sqliteOperationsStorage.confirmOrderReceipt({
        kioskId: targetKiosk,
        orderId: order.id,
        umbrellaNumber: umbNum,
        pin: order.deliveryPin!,
      });
      return order;
    };

    // --- Cenários 1, 2, 3: Atendente, Proprietário e Gerente bloqueados sem solicitação do cliente ---
    console.log('1-3. Testando bloqueio unilateral para atendente, proprietário e gerente...');
    const session1 = await openComanda(kioskId, 1, '1001');
    await addDeliveredOrder(kioskId, 1);

    for (const [label, tok] of [
      ['atendente', attendantToken],
      ['proprietario', ownerToken],
      ['gerente', managerToken],
    ] as const) {
      const r = await postJson(
        baseUrl,
        '/comandas/finalize',
        {
          kioskId,
          umbrellaNumber: 1,
          paymentEntries: [{ modality: 'pix', amount: 110 }],
          posAmountReceived: 110,
        },
        tok
      );
      assert.equal(r.status, 403, `${label} deveria receber 403 sem solicitação do cliente, recebeu ${r.status}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.errorCode, 'CLIENT_CLOSING_REQUEST_REQUIRED', `${label} json=${JSON.stringify(r.json)}`);
    }

    // Operador tentando iniciar /request-closing em nome do cliente -> 403
    const opReqAttempt = await postJson(
      baseUrl,
      '/comandas/request-closing',
      {
        kioskId,
        umbrellaNumber: 1,
        peopleCount: 2,
        tipIncluded: false,
        paymentMethod: 'card_100',
        origin: 'cliente', // tentativa de spoofing no body deve ser ignorada
        requestedByRole: 'cliente',
      },
      attendantToken
    );
    assert.equal(opReqAttempt.status, 403);
    assert.equal(opReqAttempt.json.errorCode, 'CLIENT_CLOSING_REQUEST_REQUIRED');

    // Garante que OperationsApiClient NÃO cai para operatorToken em requestBillClosing / requestZeroConsumptionClosing
    const apiNoClient = new OperationsApiClient(baseUrl);
    apiNoClient.setOperatorToken(kioskId, attendantToken);
    const apiReqNoClient = await apiNoClient.requestBillClosing({
      kioskId,
      umbrellaNumber: 1,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    assert.equal(apiReqNoClient.success, false);
    assert.equal(apiReqNoClient.statusCode, 401);

    const apiZeroNoClient = await apiNoClient.requestZeroConsumptionClosing({
      kioskId,
      umbrellaNumber: 1,
    });
    assert.equal(apiZeroNoClient.success, false);
    assert.equal(apiZeroNoClient.statusCode, 401);

    // Storage direto também rejeita origin != 'cliente'
    await assert.rejects(
      () =>
        sqliteOperationsStorage.requestBillClosing({
          kioskId,
          umbrellaNumber: 1,
          peopleCount: 1,
          tipIncluded: true,
          paymentMethod: 'card_100',
          origin: 'atendente' as any,
          requestedByRole: 'atendente' as any,
        }),
      (err: any) => err instanceof ClientClosingRequestRequiredError && err.statusCode === 403
    );
    console.log('   ✅ Cenários 1, 2 e 3 validados!\n');

    // --- Cenário 4, 5, 11 e 12: Cliente solicita (com 10%), spoofing em /accept-closing ignorado, atendente finaliza ---
    console.log('4, 5, 11, 12. Testando solicitação do cliente (10% = true), spoofing em /accept-closing e finalização...');
    const clientReq1 = await postJson(
      baseUrl,
      '/comandas/request-closing',
      {
        kioskId,
        umbrellaNumber: 1,
        peopleCount: 2,
        tipIncluded: true,
        paymentMethod: 'card_100',
      },
      session1.clientToken
    );
    assert.equal(clientReq1.status, 200, JSON.stringify(clientReq1.json));
    const req1Meta = clientReq1.json.umbrella.billClosing;
    assert.equal(req1Meta.origin, 'cliente');
    assert.equal(req1Meta.requestedByRole, 'cliente');
    assert.ok(req1Meta.requestId);
    assert.equal(req1Meta.tipIncluded, true);
    assert.equal(req1Meta.subtotal, 100);
    assert.equal(req1Meta.tipAmount, 10);
    assert.equal(req1Meta.totalAmount, 110);
    assert.equal(req1Meta.phoneHash, undefined, 'phoneHash não pode vazar na resposta HTTP');

    // Spoofing em /accept-closing: tenta atribuir a "Impostor Fake"
    const acceptSpoof = await postJson(
      baseUrl,
      '/comandas/accept-closing',
      {
        kioskId,
        umbrellaNumber: 1,
        attendantId: 'fake-id-999',
        attendantName: 'Impostor Fake',
      },
      attendantToken
    );
    assert.equal(acceptSpoof.status, 200, JSON.stringify(acceptSpoof.json));
    assert.equal(acceptSpoof.json.umbrella.billClosing.attendantId, attendantAcc.id);
    assert.equal(acceptSpoof.json.umbrella.billClosing.attendantName, 'Atendente Real');
    assert.equal(acceptSpoof.json.umbrella.billClosing.acceptedByRole, 'atendente');

    // Atendente finaliza após solicitação válida do cliente
    const finalize1 = await postJson(
      baseUrl,
      '/comandas/finalize',
      {
        kioskId,
        umbrellaNumber: 1,
        paymentEntries: [{ modality: 'credito', amount: 110 }],
        posAmountReceived: 110,
        closingRequestId: req1Meta.requestId,
      },
      attendantToken
    );
    assert.equal(finalize1.status, 200, JSON.stringify(finalize1.json));
    assert.equal(finalize1.json.alreadyFinalized, false);
    assert.equal(finalize1.json.umbrella.status, 'Livre');

    // Verifica comissão de 2% apenas sobre subtotal (R$ 100 -> R$ 2,00, NÃO sobre R$ 110!)
    const dbCheck = new DatabaseSync(testDbPath);
    const receiptWithTip = dbCheck
      .prepare('SELECT * FROM closed_comanda_receipts WHERE kiosk_id = ? AND umbrella_number = 1 ORDER BY finalized_at DESC LIMIT 1')
      .get(kioskId) as any;
    const closingWithTip = dbCheck
      .prepare('SELECT * FROM daily_closings WHERE kiosk_id = ? AND umbrella_number = 1 ORDER BY closed_at DESC LIMIT 1')
      .get(kioskId) as any;
    dbCheck.close();

    assert.equal(Number(closingWithTip.day_sales_subtotal), 100);
    assert.equal(Number(closingWithTip.day_tips_collected), 10);
    assert.equal(Number(closingWithTip.pos_amount_received), 110);
    assert.equal(Number(closingWithTip.commission_due), 2.0, 'Comissão deve ser 2% apenas sobre produtos');
    assert.equal(JSON.parse(receiptWithTip.bill_closing_json).status, 'cobrado_concluido');
    assert.ok(JSON.parse(receiptWithTip.bill_closing_json).consumedAt);
    console.log('   ✅ Fluxo legítimo com 10%, comissão 2% e anti-spoofing validados!\n');

    // --- Cenário 6: Solicitação cancelada bloqueia finalização ---
    console.log('6. Testando bloqueio com solicitação cancelada...');
    const session2 = await openComanda(kioskId, 2, '1002');
    await addDeliveredOrder(kioskId, 2);
    const clientReq2 = await postJson(
      baseUrl,
      '/comandas/request-closing',
      {
        kioskId,
        umbrellaNumber: 2,
        peopleCount: 1,
        tipIncluded: false,
        paymentMethod: 'card_100',
      },
      session2.clientToken
    );
    assert.equal(clientReq2.status, 200);
    const req2Id = clientReq2.json.umbrella.billClosing.requestId;

    const cancel2 = await postJson(
      baseUrl,
      '/comandas/cancel-closing',
      { kioskId, umbrellaNumber: 2 },
      session2.clientToken
    );
    assert.equal(cancel2.status, 200);

    const finalizeCancelled = await postJson(
      baseUrl,
      '/comandas/finalize',
      {
        kioskId,
        umbrellaNumber: 2,
        paymentEntries: [{ modality: 'pix', amount: 100 }],
        posAmountReceived: 100,
        closingRequestId: req2Id,
      },
      attendantToken
    );
    assert.ok([403, 409].includes(finalizeCancelled.status));
    assert.equal(finalizeCancelled.json.errorCode, 'CLIENT_CLOSING_REQUEST_REQUIRED');
    console.log('   ✅ Solicitação cancelada bloqueada!\n');

    // --- Cenário 7: Reutilização de requestId antigo / já consumido bloqueada ---
    console.log('7. Testando bloqueio de reutilização de solicitação antiga/consumida...');
    const clientReq2Again = await postJson(
      baseUrl,
      '/comandas/request-closing',
      {
        kioskId,
        umbrellaNumber: 2,
        peopleCount: 1,
        tipIncluded: false,
        paymentMethod: 'card_100',
      },
      session2.clientToken
    );
    assert.equal(clientReq2Again.status, 200);
    const req2NewId = clientReq2Again.json.umbrella.billClosing.requestId;
    assert.notEqual(req2NewId, req2Id, 'Nova solicitação deve gerar novo requestId');

    // Tenta finalizar com o requestId cancelado anterior
    const reuseOldReqId = await postJson(
      baseUrl,
      '/comandas/finalize',
      {
        kioskId,
        umbrellaNumber: 2,
        paymentEntries: [{ modality: 'pix', amount: 100 }],
        posAmountReceived: 100,
        closingRequestId: req2Id,
      },
      attendantToken
    );
    assert.equal(reuseOldReqId.status, 409);
    assert.equal(reuseOldReqId.json.errorCode, 'CLIENT_CLOSING_REQUEST_REQUIRED');

    // Tenta injetar status cobrado_concluido diretamente no DB e finalizar
    const dbOld = new DatabaseSync(testDbPath);
    const oldClosing = JSON.parse(
      (dbOld.prepare('SELECT bill_closing FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = 2').get(kioskId) as any).bill_closing
    );
    dbOld
      .prepare('UPDATE umbrellas SET bill_closing = ? WHERE kiosk_id = ? AND umbrella_number = 2')
      .run(JSON.stringify({ ...oldClosing, status: 'cobrado_concluido' }), kioskId);
    dbOld.close();

    const finalizeConsumed = await postJson(
      baseUrl,
      '/comandas/finalize',
      {
        kioskId,
        umbrellaNumber: 2,
        paymentEntries: [{ modality: 'pix', amount: 100 }],
        posAmountReceived: 100,
      },
      attendantToken
    );
    assert.equal(finalizeConsumed.status, 409);
    assert.equal(finalizeConsumed.json.errorCode, 'CLIENT_CLOSING_REQUEST_REQUIRED');

    // Restaura snapshot válido para validar tipIncluded = false
    const dbRestore = new DatabaseSync(testDbPath);
    dbRestore
      .prepare('UPDATE umbrellas SET bill_closing = ? WHERE kiosk_id = ? AND umbrella_number = 2')
      .run(JSON.stringify({ ...oldClosing, status: 'solicitado' }), kioskId);
    dbRestore.close();

    const finalizeNoTip = await postJson(
      baseUrl,
      '/comandas/finalize',
      {
        kioskId,
        umbrellaNumber: 2,
        paymentEntries: [{ modality: 'dinheiro', amount: 100 }],
        posAmountReceived: 100,
        closingRequestId: req2NewId,
      },
      attendantToken
    );
    assert.equal(finalizeNoTip.status, 200, JSON.stringify(finalizeNoTip.json));

    const dbCheck2 = new DatabaseSync(testDbPath);
    const receiptWithoutTip = dbCheck2
      .prepare('SELECT * FROM closed_comanda_receipts WHERE kiosk_id = ? AND umbrella_number = 2 ORDER BY finalized_at DESC LIMIT 1')
      .get(kioskId) as any;
    const closingWithoutTip = dbCheck2
      .prepare('SELECT * FROM daily_closings WHERE kiosk_id = ? AND umbrella_number = 2 ORDER BY closed_at DESC LIMIT 1')
      .get(kioskId) as any;
    dbCheck2.close();
    assert.equal(Number(closingWithoutTip.day_tips_collected), 0, 'Decisão explícita tipIncluded=false deve ser preservada');
    assert.equal(Number(closingWithoutTip.pos_amount_received), 100);
    assert.equal(Number(closingWithoutTip.commission_due), 2.0);
    console.log('   ✅ Reutilização bloqueada e tipIncluded=false preservado!\n');

    // --- Cenário 8: Solicitação de outra comanda / outro quiosque / guarda-sol ---
    console.log('8. Testando bloqueio de solicitação de outra comanda/quiosque/guarda-sol...');
    const session3 = await openComanda(kioskId, 3, '1003');
    await addDeliveredOrder(kioskId, 3);
    const validSnap3 = {
      requestId: 'req_close_cross_test',
      origin: 'cliente',
      requestedByRole: 'cliente',
      closingType: 'consumo',
      requestedAt: '12:00',
      kioskId,
      umbrellaNumber: 3,
      activeSaleId: session3.activeSaleId,
      phoneHash: session3.phoneHash,
      subtotal: 100,
      tipIncluded: false,
      tipAmount: 0,
      totalAmount: 100,
      peopleCount: 1,
      amountPerPerson: 100,
      paymentMethod: 'card_100',
      status: 'solicitado',
    };

    for (const [label, mutated] of [
      ['outro quiosque', { ...validSnap3, kioskId: otherKioskId }],
      ['outro guarda-sol', { ...validSnap3, umbrellaNumber: 9 }],
      ['outra comanda (activeSaleId)', { ...validSnap3, activeSaleId: 'VND-OUTRA-COMANDA' }],
      ['outro cliente (phoneHash)', { ...validSnap3, phoneHash: 'f'.repeat(64) }],
    ] as const) {
      const dbM = new DatabaseSync(testDbPath);
      dbM
        .prepare('UPDATE umbrellas SET bill_closing = ? WHERE kiosk_id = ? AND umbrella_number = 3')
        .run(JSON.stringify(mutated), kioskId);
      dbM.close();

      const resM = await postJson(
        baseUrl,
        '/comandas/finalize',
        {
          kioskId,
          umbrellaNumber: 3,
          paymentEntries: [{ modality: 'pix', amount: 100 }],
          posAmountReceived: 100,
        },
        ownerToken
      );
      assert.ok([403, 409].includes(resM.status), `Cenário "${label}" deveria bloquear, recebeu ${resM.status}`);
      assert.equal(resM.json.errorCode, 'CLIENT_CLOSING_REQUEST_REQUIRED');
    }
    console.log('   ✅ Cross-comanda, cross-quiosque, cross-guarda-sol e cross-cliente bloqueados!\n');

    // --- Cenário 9: Duas finalizações concorrentes ---
    console.log('9. Testando duas finalizações concorrentes (apenas uma efetiva)...');
    const session4 = await openComanda(kioskId, 4, '1004');
    await addDeliveredOrder(kioskId, 4);
    const clientReq4 = await postJson(
      baseUrl,
      '/comandas/request-closing',
      {
        kioskId,
        umbrellaNumber: 4,
        peopleCount: 1,
        tipIncluded: true,
        paymentMethod: 'card_100',
      },
      session4.clientToken
    );
    assert.equal(clientReq4.status, 200);
    const req4Id = clientReq4.json.umbrella.billClosing.requestId;

    const [concA, concB] = await Promise.all([
      postJson(
        baseUrl,
        '/comandas/finalize',
        {
          kioskId,
          umbrellaNumber: 4,
          paymentEntries: [{ modality: 'pix', amount: 110 }],
          posAmountReceived: 110,
          closingRequestId: req4Id,
        },
        attendantToken
      ),
      postJson(
        baseUrl,
        '/comandas/finalize',
        {
          kioskId,
          umbrellaNumber: 4,
          paymentEntries: [{ modality: 'pix', amount: 110 }],
          posAmountReceived: 110,
          closingRequestId: req4Id,
        },
        ownerToken
      ),
    ]);
    assert.equal(concA.status, 200);
    assert.equal(concB.status, 200);
    const flags = [Boolean(concA.json.alreadyFinalized), Boolean(concB.json.alreadyFinalized)].sort();
    assert.deepEqual(flags, [false, true], 'Exatamente uma finalização deve concluir e a outra ser idempotente');

    const dbConc = new DatabaseSync(testDbPath);
    const dcCount = (dbConc.prepare('SELECT COUNT(*) as c FROM daily_closings WHERE kiosk_id = ? AND umbrella_number = 4').get(kioskId) as any).c;
    const rcCount = (dbConc.prepare('SELECT COUNT(*) as c FROM closed_comanda_receipts WHERE kiosk_id = ? AND umbrella_number = 4').get(kioskId) as any).c;
    const peCount = (dbConc.prepare('SELECT COUNT(*) as c FROM comanda_payment_entries WHERE kiosk_id = ? AND umbrella_number = 4').get(kioskId) as any).c;
    dbConc.close();
    assert.equal(Number(dcCount), 1);
    assert.equal(Number(rcCount), 1);
    assert.equal(Number(peCount), 1);
    console.log('   ✅ Concorrência dupla validada (1 recibo, 1 fechamento diário, 1 lançamento POS)!\n');

    // --- Cenário 10: Encerramento sem consumo sem solicitação + spoofing em confirmação ---
    console.log('10. Testando encerramento sem consumo (bloqueio sem cliente + fluxo legítimo + anti-spoofing)...');
    const session5 = await openComanda(kioskId, 5, '1005');

    // Operador tentando confirmar sem solicitação do cliente -> 403
    const confirmZeroWithoutReq = await postJson(
      baseUrl,
      '/comandas/confirm-zero-consumption-closing',
      {
        kioskId,
        umbrellaNumber: 5,
        attendantId: 'fake-id',
        attendantName: 'Fake User',
      },
      ownerToken
    );
    assert.equal(confirmZeroWithoutReq.status, 403);
    assert.equal(confirmZeroWithoutReq.json.errorCode, 'CLIENT_CLOSING_REQUEST_REQUIRED');

    // Operador tentando solicitar sem consumo em nome do cliente -> 403
    const opZeroReq = await postJson(
      baseUrl,
      '/comandas/request-zero-consumption-closing',
      { kioskId, umbrellaNumber: 5 },
      attendantToken
    );
    assert.equal(opZeroReq.status, 403);
    assert.equal(opZeroReq.json.errorCode, 'CLIENT_CLOSING_REQUEST_REQUIRED');

    // Cliente solicita sem consumo -> 200
    const clientZeroReq = await postJson(
      baseUrl,
      '/comandas/request-zero-consumption-closing',
      { kioskId, umbrellaNumber: 5 },
      session5.clientToken
    );
    assert.equal(clientZeroReq.status, 200);
    assert.equal(clientZeroReq.json.umbrella.billClosing.origin, 'cliente');

    // Gerente confirma tentando falsificar attendantId/attendantName -> usa sessão real do gerente!
    const confirmZeroOk = await postJson(
      baseUrl,
      '/comandas/confirm-zero-consumption-closing',
      {
        kioskId,
        umbrellaNumber: 5,
        attendantId: 'spoofed-id',
        attendantName: 'Nome Falsificado',
      },
      managerToken
    );
    assert.equal(confirmZeroOk.status, 200, JSON.stringify(confirmZeroOk.json));
    assert.equal(confirmZeroOk.json.closingRecord.confirmedByAttendantId, managerAcc.id);
    assert.equal(confirmZeroOk.json.closingRecord.confirmedByAttendantName, 'Gerente Real');
    assert.equal(confirmZeroOk.json.umbrella.status, 'Livre');
    console.log('   ✅ Encerramento sem consumo e anti-spoofing validados!\n');

    // Auditoria SQLite (incluindo bloqueios gravados fora do rollback!)
    const sqliteAudits = listSqliteAuditActions(testDbPath, kioskId);
    const sqliteActionSet = new Set(sqliteAudits.map((a) => a.action));
    for (const expectedAction of [
      'unilateral_closing_finalize_blocked',
      'unilateral_closing_request_blocked',
      'unilateral_zero_closing_request_blocked',
      'unilateral_zero_closing_confirm_blocked',
      'bill_closing_requested',
      'accept_bill_closing_locked',
      'cancel_bill_closing',
      'bill_closed_finalized',
      'zero_consumption_closing_requested',
      'zero_consumption_closing_confirmed',
    ]) {
      assert.ok(sqliteActionSet.has(expectedAction), `Auditoria SQLite ausente: ${expectedAction}`);
    }

    // Verifica que accept_bill_closing_locked gravou o papel real ('atendente'), não 'operador'
    const acceptAudit = sqliteAudits.find((a) => a.action === 'accept_bill_closing_locked');
    assert.ok(acceptAudit?.details);
    assert.equal(JSON.parse(acceptAudit!.details!).performedByRole, 'atendente');
    assert.equal(acceptAudit!.attendant_id, attendantAcc.id);

    sqliteSnapshotForParity = {
      auditActions: [...sqliteActionSet].sort(),
      receiptWithTip,
      receiptWithoutTip,
      zeroClosingRecord: confirmZeroOk.json.closingRecord,
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sqliteOperationsStorage.close();
  }

  // -------------------------------------------------------------------------
  // 2. PARIDADE POSTGRESQL (PGlite + FOR UPDATE) — Cenário 13
  // -------------------------------------------------------------------------
  console.log('13. Validando paridade completa PostgreSQL (PGlite + FOR UPDATE + auditoria)...');
  const { PostgresOperationsStorage } = await import('../src/server/storage/PostgresOperationsStorage.js');
  const { runPendingMigrations } = await import('../src/db/migrator.js');
  const pgHandle = await createIsolatedTempPostgresPool();
  await runPendingMigrations(pgHandle.pool as any);
  const pgStorage = new PostgresOperationsStorage(pgHandle.pool as any);

  try {
    await pgStorage.assertSchemaReady();
    const pgKioskId = `kiosk_pg_sec_close_${Date.now()}`;
    await pgStorage.createKiosk({
      id: pgKioskId,
      code: 'PGSC-01',
      name: 'Quiosque PG Segurança Fechamento',
      legalName: 'Quiosque PG Segurança LTDA',
      documentNumber: '77.777.777/0001-77',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 96666-7777',
      totalUmbrellas: 10,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'pgsec@praiapay.com.br',
      managerPin: '1234',
    } as any);

    const pgItem = await pgStorage.addMenuItem(pgKioskId, {
      name: 'Camarão PG',
      category: 'Pratos',
      description: 'Alho e óleo',
      price: 100.0,
      prepTimeMinutes: 10,
      inStock: true,
      stockQuantity: 100,
    });

    const openPgComanda = async (umbNum: number, phoneSuffix: string) => {
      const cleanPhone = `2196666${phoneSuffix}`;
      const phoneHash = crypto.createHash('sha256').update(cleanPhone).digest('hex');
      const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
      const proof = serverVerificationService.generateServerToken(
        'cliente',
        String(umbNum),
        'phone',
        phoneHash,
        `(21) 9****-${phoneSuffix}`,
        Date.now()
      );
      await pgStorage.openComandaAtomic({
        kioskId: pgKioskId,
        umbrellaNumber: umbNum,
        customerName: `Cliente PG ${umbNum}`,
        customerPhone: `(21) 96666-${phoneSuffix}`,
        securityCode: '1234',
        peopleCount: 1,
        limitMode: 'total',
        spendingLimit: 1000,
        customerPhoneProof: proof,
      });
      const umb = await pgStorage.getUmbrella(pgKioskId, umbNum);
      return { phoneHash, activeSaleId: umb!.activeSaleId! };
    };

    const addPgDeliveredOrder = async (umbNum: number) => {
      const { order } = await pgStorage.placeOrder({
        kioskId: pgKioskId,
        umbrellaNumber: umbNum,
        menuItemId: pgItem.id,
        quantity: 1,
        orderedVia: 'Teclado',
      });
      await pgStorage.updateOrderStatus({ kioskId: pgKioskId, orderId: order.id, newStatus: 'Aceite · Preparando' });
      await pgStorage.updateOrderStatus({ kioskId: pgKioskId, orderId: order.id, newStatus: 'Pronto para entrega' });
      await pgStorage.confirmOrderReceipt({
        kioskId: pgKioskId,
        orderId: order.id,
        umbrellaNumber: umbNum,
        pin: order.deliveryPin!,
      });
    };

    // PG bloqueia requestBillClosing / requestZeroConsumptionClosing com origin != 'cliente'
    const pg1 = await openPgComanda(1, '2001');
    await addPgDeliveredOrder(1);

    await assert.rejects(
      () =>
        pgStorage.requestBillClosing({
          kioskId: pgKioskId,
          umbrellaNumber: 1,
          peopleCount: 1,
          tipIncluded: true,
          paymentMethod: 'card_100',
          origin: 'operador' as any,
          requestedByRole: 'atendente' as any,
        }),
      (err: any) => err instanceof ClientClosingRequestRequiredError && err.statusCode === 403
    );

    // PG bloqueia finalizeBillClosing sem solicitação do cliente
    await assert.rejects(
      () =>
        pgStorage.finalizeBillClosing({
          kioskId: pgKioskId,
          umbrellaNumber: 1,
          paymentEntries: [{ modality: 'pix', amount: 110 }],
          posAmountReceived: 110,
          closedByAttendantId: 'att-pg-1',
          closedByRole: 'atendente',
        }),
      (err: any) => err instanceof ClientClosingRequestRequiredError && err.statusCode === 403
    );

    // PG fluxo completo com solicitação do cliente, accept com role real, cancel, nova solicitação, finalize concorrente
    await pgStorage.requestBillClosing({
      kioskId: pgKioskId,
      umbrellaNumber: 1,
      peopleCount: 1,
      tipIncluded: true,
      paymentMethod: 'card_100',
      origin: 'cliente',
      requestedByRole: 'cliente',
      expectedActiveSaleId: pg1.activeSaleId,
      expectedPhoneHash: pg1.phoneHash,
    });
    const pgAccepted = await pgStorage.acceptBillClosing({
      kioskId: pgKioskId,
      umbrellaNumber: 1,
      attendantId: 'att-pg-1',
      attendantName: 'Atendente PG',
      performedByRole: 'atendente',
    });
    assert.equal(pgAccepted.billClosing?.acceptedByRole, 'atendente');

    const [pgConcA, pgConcB] = await Promise.all([
      pgStorage.finalizeBillClosing({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        paymentEntries: [{ modality: 'credito', amount: 110 }],
        posAmountReceived: 110,
        closedByAttendantId: 'att-pg-1',
        closedByRole: 'atendente',
      }),
      pgStorage.finalizeBillClosing({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        paymentEntries: [{ modality: 'credito', amount: 110 }],
        posAmountReceived: 110,
        closedByAttendantId: 'owner-pg-1',
        closedByRole: 'proprietario',
      }),
    ]);
    assert.deepEqual(
      [pgConcA.alreadyFinalized, pgConcB.alreadyFinalized].sort(),
      [false, true],
      'PG concorrente deve efetivar apenas uma finalização'
    );

    const pgDc = await pgHandle.pool.query('SELECT * FROM daily_closings WHERE kiosk_id = $1 AND umbrella_number = 1', [pgKioskId]);
    assert.equal(pgDc.rows.length, 1);
    assert.equal(Number(pgDc.rows[0].day_sales_subtotal), 100);
    assert.equal(Number(pgDc.rows[0].day_tips_collected), 10);
    assert.equal(Number(pgDc.rows[0].commission_due), 2.0);

    // PG sem consumo
    const pg2 = await openPgComanda(2, '2002');
    await assert.rejects(
      () =>
        pgStorage.requestZeroConsumptionClosing({
          kioskId: pgKioskId,
          umbrellaNumber: 2,
          origin: 'atendente' as any,
          requestedByRole: 'atendente' as any,
        }),
      (err: any) => err instanceof ClientClosingRequestRequiredError && err.statusCode === 403
    );
    await assert.rejects(
      () =>
        pgStorage.confirmZeroConsumptionClosing({
          kioskId: pgKioskId,
          umbrellaNumber: 2,
          attendantId: 'mgr-pg-1',
          attendantName: 'Gerente PG',
          performedByRole: 'gerente',
        }),
      (err: any) => err instanceof ClientClosingRequestRequiredError && err.statusCode === 403
    );
    await pgStorage.requestZeroConsumptionClosing({
      kioskId: pgKioskId,
      umbrellaNumber: 2,
      origin: 'cliente',
      requestedByRole: 'cliente',
      expectedActiveSaleId: pg2.activeSaleId,
      expectedPhoneHash: pg2.phoneHash,
    });
    const pgZeroDone = await pgStorage.confirmZeroConsumptionClosing({
      kioskId: pgKioskId,
      umbrellaNumber: 2,
      attendantId: 'mgr-pg-1',
      attendantName: 'Gerente PG',
      performedByRole: 'gerente',
    });
    assert.equal(pgZeroDone.umbrella.status, 'Livre');

    // PG auditoria
    const pgAuditRes = await pgHandle.pool.query('SELECT action, details FROM attendant_audit_log WHERE kiosk_id = $1', [pgKioskId]);
    const pgAuditSet = new Set(pgAuditRes.rows.map((r: any) => String(r.action)));
    for (const expectedAction of [
      'unilateral_closing_request_blocked',
      'unilateral_closing_finalize_blocked',
      'unilateral_zero_closing_request_blocked',
      'unilateral_zero_closing_confirm_blocked',
      'bill_closing_requested',
      'accept_bill_closing_locked',
      'bill_closed_finalized',
      'zero_consumption_closing_requested',
      'zero_consumption_closing_confirmed',
    ]) {
      assert.ok(pgAuditSet.has(expectedAction), `Auditoria PG ausente: ${expectedAction}`);
    }
    const pgAcceptRow = pgAuditRes.rows.find((r: any) => r.action === 'accept_bill_closing_locked');
    assert.equal(JSON.parse(pgAcceptRow.details).performedByRole, 'atendente');

    assert.ok(sqliteSnapshotForParity);
    assert.equal(
      Number(sqliteSnapshotForParity.zeroClosingRecord.consumptionSubtotal ?? 0),
      0
    );
    console.log('   ✅ Paridade PostgreSQL (FOR UPDATE + concorrência + auditoria) validada!\n');
  } finally {
    await pgHandle.cleanup();
    if (fs.existsSync(testDbPath)) {
      fs.unlinkSync(testDbPath);
    }
  }

  console.log('🎉 TODOS OS 13 CENÁRIOS DE SEGURANÇA DO FECHAMENTO PASSARAM COM SUCESSO!\n');
}

runTests().catch((err) => {
  console.error('❌ FALHA NOS TESTES DE SEGURANÇA:', err);
  process.exit(1);
});
