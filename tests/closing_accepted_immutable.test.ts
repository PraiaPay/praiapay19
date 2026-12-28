/**
 * PRAIAPAY — Testes Automatizados:
 * Regra Obrigatória — Fechamento Aceito é Definitivo
 *
 * Cobre todos os cenários obrigatórios:
 * 1. Cliente escolhe pagar 10%, quiosque aceita: não pode alterar posteriormente (HTTP 409 CLOSING_LOCKED).
 * 2. Cliente escolhe NÃO pagar 10%, quiosque aceita: não pode alterar posteriormente (HTTP 409 CLOSING_LOCKED).
 * 3. Atualizar a página após aceitação: interface renderiza estado bloqueado, sem toggle dos 10% nem modal de fechamento.
 * 4. Voltar pelo navegador (popstate/pageshow): listeners e travas de modal impedem reabertura.
 * 5. Tentativas diretas via API (request-closing, request-zero-consumption-closing, cancel-closing pelo cliente): rejeitadas.
 * 6. Tentativa de liberar/reabrir a comanda após aceitação (releaseUmbrella / cancel-closing): rejeitada.
 * 7. Corrida concorrente (acceptBillClosing vs requestBillClosing / dupla aceitação) + preservação de cálculos, auditoria e histórico financeiro.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { INITIAL_KIOSKS, type KioskProfile, type OrderItemEntry } from '../src/data/kiosksData.js';
import { MobileAccountSplitLimit } from '../src/components/MobileAccountSplitLimit.js';

const testDbFilename = `test_closing_immutable_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function run() {
  console.log('\n====================================================================');
  console.log('🔒 TESTES — FECHAMENTO ACEITO É DEFINITIVO (BACKEND + UI + API)');
  console.log('====================================================================\n');

  const express = (await import('express')).default;
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { sessionService } = await import('../src/server/sessionService.js');

  await sqliteOperationsStorage.assertSchemaReady();

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address() as any;
  const baseUrl = `http://localhost:${address.port}`;

  try {
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const kioskId = `kiosk_lock_${suffix}`;

    await sqliteOperationsStorage.createKiosk({
      id: kioskId,
      name: 'Quiosque Fechamento Definitivo',
      legalName: 'Quiosque Definitivo LTDA',
      documentNumber: '33.444.555/0001-66',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      managerName: 'Gerente Ana',
      phone: '21988882222',
      email: `lock_${suffix}@praiapay.com.br`,
      totalUmbrellas: 15,
      phoneVerificationStatus: 'verificado',
      emailVerificationStatus: 'verificado',
      managerPin: '1234',
    } as any);

    const owner = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: `owner_lock_${suffix}`,
      password: 'OwnerPassword#2026!',
      role: 'proprietario',
      name: 'Ana Proprietária',
    });

    const operatorToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: owner.id,
      role: 'proprietario',
      name: owner.name,
    });

    const dish = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Moqueca Especial',
      category: 'Pratos',
      price: 120.0,
      inStock: true,
    });

    const setupDeliveredComanda = async (umbrellaNumber: number, phone: string) => {
      const phoneHash = crypto.createHash('sha256').update(phone).digest('hex');
      const proof = serverVerificationService.generateServerToken(
        'cliente',
        String(umbrellaNumber),
        'phone',
        phoneHash,
        '(21) 9****-0000',
        Date.now()
      );
      await sqliteOperationsStorage.openComandaAtomic({
        kioskId,
        umbrellaNumber,
        customerName: `Cliente ${umbrellaNumber}`,
        customerPhone: phone,
        securityCode: String(2000 + umbrellaNumber),
        customerPhoneProof: proof,
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 500,
        registeredDeviceId: `dev_lock_${umbrellaNumber}`,
      });
      const comandaToken = sessionService.createComandaToken({
        kioskId,
        umbrellaNumber,
        phoneHash,
      });
      const placed = await sqliteOperationsStorage.placeOrder({
        kioskId,
        umbrellaNumber,
        menuItemId: dish.id,
        quantity: 1,
        orderedVia: 'Teclado',
        clientRequestId: `req_lock_${umbrellaNumber}_${suffix}`,
      });
      await sqliteOperationsStorage.updateOrderStatus({ kioskId, orderId: placed.order.id, newStatus: 'Aceite · Preparando' });
      await sqliteOperationsStorage.updateOrderStatus({ kioskId, orderId: placed.order.id, newStatus: 'Pronto para entrega' });
      await sqliteOperationsStorage.confirmOrderReceipt({
        kioskId,
        orderId: placed.order.id,
        pin: placed.order.deliveryPin!,
        confirmedByAttendantId: owner.id,
        confirmedByAttendantName: owner.name,
      });
      return { comandaToken, order: placed.order };
    };

    // ------------------------------------------------------------------
    // 1. Cliente escolhe PAGAR 10%, quiosque aceita -> bloqueio definitivo
    // ------------------------------------------------------------------
    const u1 = await setupDeliveredComanda(1, '21977770101');
    const req1 = await fetch(`${baseUrl}/api/comandas/request-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${u1.comandaToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        peopleCount: 2,
        tipIncluded: true,
        paymentMethod: 'card_100',
      }),
    });
    assert.equal(req1.status, 200);
    const req1Body = await req1.json();
    assert.equal(req1Body.umbrella.billClosing.tipIncluded, true);
    assert.equal(req1Body.umbrella.billClosing.totalAmount, 132);

    const acc1 = await fetch(`${baseUrl}/api/comandas/accept-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${operatorToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        attendantId: owner.id,
        attendantName: owner.name,
      }),
    });
    assert.equal(acc1.status, 200);
    const acc1Body = await acc1.json();
    assert.equal(acc1Body.umbrella.billClosing.status, 'aceito_em_deslocamento');
    assert.equal(acc1Body.umbrella.billClosing.locked, true);
    assert.ok(acc1Body.umbrella.billClosing.lockedAt);
    assert.equal(acc1Body.umbrella.billClosing.tipIncluded, true);
    assert.equal(acc1Body.umbrella.billClosing.tipAmount, 12);
    assert.equal(acc1Body.umbrella.billClosing.totalAmount, 132);

    // Tentativa direta via API de remover os 10% -> HTTP 409 CLOSING_LOCKED
    const alter1 = await fetch(`${baseUrl}/api/comandas/request-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${u1.comandaToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 1,
        peopleCount: 2,
        tipIncluded: false,
        paymentMethod: 'card_100',
      }),
    });
    assert.equal(alter1.status, 409);
    const alter1Body = await alter1.json();
    assert.equal(alter1Body.errorCode, 'CLOSING_LOCKED');

    // Persiste exatamente como aceito (com 10%)
    const u1After = await sqliteOperationsStorage.getUmbrella(kioskId, 1);
    assert.equal(u1After?.billClosing?.status, 'aceito_em_deslocamento');
    assert.equal(u1After?.billClosing?.tipIncluded, true);
    assert.equal(u1After?.billClosing?.tipAmount, 12);
    assert.equal(u1After?.billClosing?.totalAmount, 132);
    console.log('  ✓ [1] Cliente escolheu pagar 10%, quiosque aceitou: alteração posterior bloqueada (HTTP 409)');

    // ------------------------------------------------------------------
    // 2. Cliente escolhe NÃO PAGAR 10%, quiosque aceita -> bloqueio definitivo
    // ------------------------------------------------------------------
    const u2 = await setupDeliveredComanda(2, '21977770202');
    const req2 = await fetch(`${baseUrl}/api/comandas/request-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${u2.comandaToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        peopleCount: 2,
        tipIncluded: false,
        paymentMethod: 'card_100',
      }),
    });
    assert.equal(req2.status, 200);
    const acc2 = await fetch(`${baseUrl}/api/comandas/accept-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${operatorToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        attendantId: owner.id,
        attendantName: owner.name,
      }),
    });
    assert.equal(acc2.status, 200);

    // Tentativa direta via API de adicionar os 10% -> HTTP 409 CLOSING_LOCKED
    const alter2 = await fetch(`${baseUrl}/api/comandas/request-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${u2.comandaToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 2,
        peopleCount: 2,
        tipIncluded: true,
        paymentMethod: 'card_100',
      }),
    });
    assert.equal(alter2.status, 409);

    const u2After = await sqliteOperationsStorage.getUmbrella(kioskId, 2);
    assert.equal(u2After?.billClosing?.status, 'aceito_em_deslocamento');
    assert.equal(u2After?.billClosing?.tipIncluded, false);
    assert.equal(u2After?.billClosing?.tipAmount, 0);
    assert.equal(u2After?.billClosing?.totalAmount, 120);
    console.log('  ✓ [2] Cliente escolheu não pagar 10%, quiosque aceitou: alteração posterior bloqueada (HTTP 409)');

    // ------------------------------------------------------------------
    // 3 & 4. Refresh da página e navegação do navegador (SSR + travas UI)
    // ------------------------------------------------------------------
    const deliveredMock1: OrderItemEntry = { ...u1.order, status: 'Entregue no Guarda-Sol' };
    const kioskForU1: KioskProfile = {
      ...INITIAL_KIOSKS[0],
      id: kioskId,
      umbrellas: [u1After!],
      orders: [deliveredMock1],
    };
    const htmlU1 = renderToStaticMarkup(
      React.createElement(MobileAccountSplitLimit, {
        kiosk: kioskForU1,
        activeUmbrella: u1After!,
        currentDeviceId: 'dev_lock_1',
        onUpdateUmbrella: () => {},
      })
    );
    assert.ok(htmlU1.includes('service-fee-locked-badge'), 'Após refresh, taxa de serviço deve exibir selo bloqueado');
    assert.equal(htmlU1.includes('service-fee-quick-toggle'), false, 'Toggle dos 10% NÃO pode aparecer após aceitação');
    assert.equal(htmlU1.includes('cancel-closing-btn'), false, 'Botão de cancelar fechamento NÃO pode aparecer após aceitação');
    assert.ok(htmlU1.includes('R$ 132,00'), 'Valor total oficial com 10% deve ser preservado');

    const deliveredMock2: OrderItemEntry = { ...u2.order, status: 'Entregue no Guarda-Sol' };
    const kioskForU2: KioskProfile = {
      ...INITIAL_KIOSKS[0],
      id: kioskId,
      umbrellas: [u2After!],
      orders: [deliveredMock2],
    };
    const htmlU2 = renderToStaticMarkup(
      React.createElement(MobileAccountSplitLimit, {
        kiosk: kioskForU2,
        activeUmbrella: u2After!,
        currentDeviceId: 'dev_lock_2',
        onUpdateUmbrella: () => {},
      })
    );
    assert.ok(htmlU2.includes('Não incluída · Confirmada'), 'Após refresh, decisão de não pagar 10% deve aparecer bloqueada');
    assert.equal(htmlU2.includes('service-fee-quick-toggle'), false);
    assert.ok(htmlU2.includes('R$ 120,00'), 'Valor total oficial sem 10% deve ser preservado');

    const splitSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/MobileAccountSplitLimit.tsx'), 'utf-8');
    assert.ok(splitSrc.includes("window.addEventListener('popstate', enforceLockedModalsClosed)"));
    assert.ok(splitSrc.includes("window.addEventListener('pageshow', enforceLockedModalsClosed)"));
    assert.ok(splitSrc.includes('{isClosingModalOpen && !isClosingActiveOrLocked && ('));
    assert.ok(splitSrc.includes('{isSkipServiceFeeConfirmOpen && !isClosingActiveOrLocked && ('));
    console.log('  ✓ [3,4] Refresh e retorno pelo navegador mantêm fechamento e taxa bloqueados');

    // ------------------------------------------------------------------
    // 5 & 6. Tentativas de cancelar / reabrir / zerar / liberar após aceitação
    // ------------------------------------------------------------------
    const cancelByClient = await fetch(`${baseUrl}/api/comandas/cancel-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${u1.comandaToken}`,
      },
      body: JSON.stringify({ kioskId, umbrellaNumber: 1 }),
    });
    assert.equal(cancelByClient.status, 403, 'Cliente NÃO pode cancelar fechamento após aceitação');

    const zeroAttempt = await fetch(`${baseUrl}/api/comandas/request-zero-consumption-closing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${u1.comandaToken}`,
      },
      body: JSON.stringify({ kioskId, umbrellaNumber: 1 }),
    });
    assert.notEqual(zeroAttempt.status, 200, 'Encerramento sem consumo após aceitação deve ser bloqueado');

    const releaseAttempt = await fetch(`${baseUrl}/api/comandas/release`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${operatorToken}`,
      },
      body: JSON.stringify({ kioskId, umbrellaNumber: 1 }),
    });
    assert.equal(releaseAttempt.status, 400, 'Não deve liberar guarda-sol com fechamento aceito pendente');

    // Também testa requestZeroConsumptionClosing diretamente em comanda sem consumo já aceita (bug do catch engolido)
    const phone3 = '21977770303';
    const hash3 = crypto.createHash('sha256').update(phone3).digest('hex');
    const proof3 = serverVerificationService.generateServerToken('cliente', '3', 'phone', hash3, '(21) 9****-0303', Date.now());
    await sqliteOperationsStorage.openComandaAtomic({
      kioskId,
      umbrellaNumber: 3,
      customerName: 'Cliente 3',
      customerPhone: phone3,
      securityCode: '2003',
      customerPhoneProof: proof3,
      peopleCount: 1,
      limitMode: 'total',
      spendingLimit: 200,
      registeredDeviceId: 'dev_lock_3',
    });
    await sqliteOperationsStorage.requestZeroConsumptionClosing({
      kioskId,
      umbrellaNumber: 3,
      registeredDeviceId: 'dev_lock_3',
    });
    await sqliteOperationsStorage.acceptBillClosing({
      kioskId,
      umbrellaNumber: 3,
      attendantId: owner.id,
      attendantName: owner.name,
    });
    await assert.rejects(
      () =>
        sqliteOperationsStorage.requestZeroConsumptionClosing({
          kioskId,
          umbrellaNumber: 3,
          registeredDeviceId: 'dev_lock_3',
        }),
      /fechamento aceito/i,
      'requestZeroConsumptionClosing não pode engolir o erro nem sobrescrever fechamento aceito'
    );
    console.log('  ✓ [5,6] API bloqueia alteração de taxa, cancelamento, reabertura e encerramento sem consumo após aceitação');

    // ------------------------------------------------------------------
    // 7. Corrida concorrente + dupla aceitação + finalização financeira
    // ------------------------------------------------------------------
    const u4 = await setupDeliveredComanda(4, '21977770404');
    await sqliteOperationsStorage.requestBillClosing({
      kioskId,
      umbrellaNumber: 4,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    const [rAccept1, rAccept2] = await Promise.all([
      sqliteOperationsStorage.acceptBillClosing({ kioskId, umbrellaNumber: 4, attendantId: owner.id, attendantName: owner.name }),
      sqliteOperationsStorage.acceptBillClosing({ kioskId, umbrellaNumber: 4, attendantId: 'outro_atendente', attendantName: 'Outro' }),
    ]);
    assert.equal(rAccept1.billClosing?.status, 'aceito_em_deslocamento');
    assert.equal(rAccept2.billClosing?.status, 'aceito_em_deslocamento');
    // Idempotência: preserva exatamente o primeiro atendente e decisão de 10%
    const u4Locked = await sqliteOperationsStorage.getUmbrella(kioskId, 4);
    assert.equal(u4Locked?.billClosing?.tipIncluded, true);
    assert.equal(u4Locked?.billClosing?.totalAmount, 132);
    assert.equal(u4Locked?.billClosing?.locked, true);
    assert.equal(rAccept1.billClosing?.acceptedAt, u4Locked?.billClosing?.acceptedAt);
    assert.equal(rAccept2.billClosing?.acceptedAt, u4Locked?.billClosing?.acceptedAt);

    // Finalização preserva exatamente o snapshot financeiro (subtotal 120, taxa 12, total 132)
    const fin = await sqliteOperationsStorage.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 4,
      paymentEntries: [{ modality: 'pix', amount: 132 }],
      posAmountReceived: 132,
      posDifference: 0,
      closedByAttendantId: owner.id,
      closedByAttendantName: owner.name,
    });
    assert.equal(fin.alreadyFinalized, false);
    assert.equal(fin.umbrella.status, 'Livre');

    const receipt4 = await sqliteOperationsStorage.getLatestClosedReceipt({
      kioskId,
      umbrellaNumber: 4,
      phoneHash: crypto.createHash('sha256').update('21977770404').digest('hex'),
    });
    assert.ok(receipt4, 'Comprovante oficial deve existir após a finalização');
    assert.equal(receipt4.subtotal, 120);
    assert.equal(receipt4.tipIncluded, true);
    assert.equal(receipt4.tipAmount, 12);
    assert.equal(receipt4.totalAmount, 132);

    // Após finalização (comanda liberada), qualquer tentativa de reabertura/alteração é rejeitada
    await assert.rejects(
      () =>
        sqliteOperationsStorage.requestBillClosing({
          kioskId,
          umbrellaNumber: 4,
          peopleCount: 1,
          tipIncluded: false,
          paymentMethod: 'card_100',
        }),
      /Não há comanda aberta|encerrada definitivamente/i
    );
    await assert.rejects(
      () =>
        sqliteOperationsStorage.cancelBillClosing({
          kioskId,
          umbrellaNumber: 4,
          canceledByClient: false,
          performedByOperatorId: owner.id,
          performedByRole: 'proprietario',
        }),
      /Não há comanda aberta|já foi pago e concluído/i
    );
    console.log('  ✓ [7] Concorrência atômica, idempotência e preservação financeira/histórico validadas');

    console.log('\n🎉 TODOS OS 7 CENÁRIOS DE FECHAMENTO DEFINITIVO PASSARAM!\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      sqliteOperationsStorage.close();
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
      if (fs.existsSync(`${testDbPath}-wal`)) fs.unlinkSync(`${testDbPath}-wal`);
      if (fs.existsSync(`${testDbPath}-shm`)) fs.unlinkSync(`${testDbPath}-shm`);
    } catch {
      // ignore cleanup error
    }
  }
}

run().catch((err) => {
  console.error('❌ Falha nos testes de fechamento definitivo:', err);
  process.exit(1);
});
