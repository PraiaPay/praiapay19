/**
 * PRAIAPAY — Testes Automatizados:
 * Confirmação de Conscientização ao Não Pagar os 10% de Taxa de Serviço
 *
 * Valida:
 * 1. Seleção de não pagar exibe a confirmação com a mensagem exata exigida.
 * 2. "Voltar e pagar 10%" retorna à opção de pagamento e inclui os 10% corretamente.
 * 3. "Continuar sem pagar" fecha a conta sem a taxa e não exibe a mensagem novamente durante aquele fechamento.
 * 4. Quando o cliente aceita pagar, a mensagem de conscientização não aparece.
 * 5. Não ocorre cobrança duplicada nem alteração nos cálculos (subtotal, 10%, total, divisão e backend SQLite).
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { INITIAL_KIOSKS, type KioskProfile, type OrderItemEntry, type UmbrellaSession } from '../src/data/kiosksData.js';
import { MobileAccountSplitLimit } from '../src/components/MobileAccountSplitLimit.js';
import {
  calculateSubtotal,
  calculateServiceFee,
  addMoney,
  divideMoney,
} from '../src/server/utils/financialMath.js';

const EXPECTED_MESSAGE =
  'Os 10% de serviço valorizam o trabalho de nossa equipe e reconhecem a dedicação de quem cuida do seu atendimento. Sua contribuição faz a diferença! ❤️';

const testDbFilename = `test_service_fee_confirm_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function run() {
  console.log('\n================================================================');
  console.log('🧪 TESTES — CONSCIENTIZAÇÃO AO NÃO PAGAR OS 10% DE SERVIÇO');
  console.log('================================================================\n');

  const source = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/MobileAccountSplitLimit.tsx'),
    'utf-8'
  );

  // 1. Mensagem exata e botões obrigatórios
  assert.ok(
    source.includes(EXPECTED_MESSAGE),
    'A mensagem de conscientização deve corresponder exatamente ao texto solicitado'
  );
  assert.ok(
    source.includes('Voltar e pagar 10%'),
    'Botão "Voltar e pagar 10%" deve existir no diálogo'
  );
  assert.ok(
    source.includes('Continuar sem pagar'),
    'Botão "Continuar sem pagar" deve existir no diálogo'
  );
  assert.ok(
    source.includes('onClick={handleSelectSkipServiceFee}'),
    'Opção "Não, manter sem taxa de serviço" deve disparar handleSelectSkipServiceFee'
  );
  assert.ok(
    source.includes("serviceFeeChoice === 'accept' ? handleSelectSkipServiceFee() : setServiceFeeChoice('accept')"),
    'Alternância rápida da taxa também deve respeitar a confirmação ao desmarcar os 10%'
  );
  console.log('  ✓ [1] Mensagem exata, gatilhos e botões obrigatórios verificados');

  // 2. "Voltar e pagar 10%" inclui a taxa corretamente
  assert.ok(
    source.includes("const handleAcceptServiceFeeFromConfirm = () => {\n    if (isClosingActiveOrLocked) return;\n    setServiceFeeChoice('accept');\n    setIsSkipServiceFeeConfirmOpen(false);\n  };"),
    '"Voltar e pagar 10%" deve restaurar serviceFeeChoice = accept e fechar o modal'
  );
  console.log('  ✓ [2] Opção "Voltar e pagar 10%" mantém a taxa de 10% corretamente');

  // 3. "Continuar sem pagar" fecha sem taxa e não reexibe durante o mesmo fechamento
  assert.ok(
    source.includes("if (isClosingActiveOrLocked) return;\n    if (hasConfirmedSkipServiceFee) {\n      setServiceFeeChoice('deny');\n      return;\n    }"),
    'Não deve exibir novamente após o cliente confirmar no mesmo fechamento'
  );
  assert.ok(
    source.includes("const handleContinueWithoutServiceFee = () => {\n    if (isClosingActiveOrLocked) return;\n    setServiceFeeChoice('deny');\n    setHasConfirmedSkipServiceFee(true);\n    setIsSkipServiceFeeConfirmOpen(false);\n  };"),
    '"Continuar sem pagar" deve definir deny, marcar confirmação e fechar o modal'
  );
  assert.ok(
    source.includes("if (serviceFeeChoice === 'deny' && !hasConfirmedSkipServiceFee) {\n      setIsSkipServiceFeeConfirmOpen(true);\n      return;\n    }"),
    'Guarda defensiva impede fechar sem confirmar caso o cliente opte por não pagar'
  );
  assert.ok(
    source.includes('setHasConfirmedSkipServiceFee(false);'),
    'Estado de confirmação deve ser limpo após concluir a solicitação de fechamento'
  );
  console.log('  ✓ [3] "Continuar sem pagar" prossegue sem taxa e sem repetir o modal no mesmo fechamento');

  // 4. Quando o cliente aceita pagar 10%, o modal de conscientização não aparece
  const umbrella: UmbrellaSession = {
    umbrellaNumber: 6,
    qrCodeHash: 'qr-fee-confirm-6',
    status: 'Confirmado pelo Quiosque',
    customerName: 'Cliente Taxa',
    customerPhone: '21999990006',
    securityCode: '6123',
    registeredDeviceId: 'dev_fee_1',
    locationEnabled: false,
    coordinates: '',
    peopleCount: 2,
    limitMode: 'total',
    spendingLimit: 400,
    checkInTime: '12:00',
  };

  const deliveredOrder: OrderItemEntry = {
    id: 'ord_fee_1',
    umbrellaNumber: 6,
    menuItemId: 'item_fee_1',
    name: 'Peixe Grelhado',
    unitPrice: 120,
    quantity: 1,
    notes: '',
    orderedBy: 'Cliente Taxa',
    estimatedMinutes: 20,
    status: 'Entregue no Guarda-Sol',
    timestamp: '12:15',
    orderedVia: 'Teclado',
  };

  const kiosk: KioskProfile = {
    ...INITIAL_KIOSKS[0],
    id: 'kiosk_fee_confirm_test',
    umbrellas: [umbrella],
    orders: [deliveredOrder],
  };

  const htmlDefault = renderToStaticMarkup(
    React.createElement(MobileAccountSplitLimit, {
      kiosk,
      activeUmbrella: umbrella,
      currentDeviceId: 'dev_fee_1',
      onUpdateUmbrella: () => {},
    })
  );
  assert.equal(
    htmlDefault.includes('skip-service-fee-confirm-modal'),
    false,
    'Modal de conscientização não deve aparecer quando o cliente aceita pagar os 10%'
  );
  assert.equal(
    htmlDefault.includes(EXPECTED_MESSAGE),
    false,
    'Mensagem de conscientização não deve aparecer por padrão'
  );
  console.log('  ✓ [4] Mensagem não aparece quando o cliente aceita pagar os 10%');

  // 5. Integridade matemática e persistência SQLite sem cobrança duplicada
  const subtotal = calculateSubtotal([{ unitPrice: 120, quantity: 1 }]);
  const tipWithFee = calculateServiceFee(subtotal, true);
  const totalWithFee = addMoney(subtotal, tipWithFee);
  const perPersonWithFee = divideMoney(totalWithFee, 2);

  const tipWithoutFee = calculateServiceFee(subtotal, false);
  const totalWithoutFee = addMoney(subtotal, tipWithoutFee);
  const perPersonWithoutFee = divideMoney(totalWithoutFee, 2);

  assert.equal(subtotal, 120);
  assert.equal(tipWithFee, 12);
  assert.equal(totalWithFee, 132);
  assert.equal(perPersonWithFee, 66);
  assert.equal(tipWithoutFee, 0);
  assert.equal(totalWithoutFee, 120);
  assert.equal(perPersonWithoutFee, 60);

  const { SqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const storage = new SqliteOperationsStorage(testDbPath);
  await storage.assertSchemaReady();

  try {
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const kioskId = `kiosk_fee_${suffix}`;
    await storage.createKiosk({
      id: kioskId,
      name: 'Quiosque Taxa',
      legalName: 'Quiosque Taxa LTDA',
      documentNumber: '11.222.333/0001-88',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      managerName: 'Gerente',
      phone: '21988881111',
      email: `taxa_${suffix}@praiapay.com.br`,
      totalUmbrellas: 10,
      phoneVerificationStatus: 'verificado',
      emailVerificationStatus: 'verificado',
      managerPin: '1234',
    } as any);

    const menuItem = await storage.addMenuItem(kioskId, {
      name: 'Peixe Grelhado',
      category: 'Pratos',
      price: 120,
      inStock: true,
    });

    const openAndDeliver = async (umbrellaNumber: number, phone: string) => {
      const phoneHash = crypto.createHash('sha256').update(phone).digest('hex');
      const proof = serverVerificationService.generateServerToken(
        'cliente',
        String(umbrellaNumber),
        'phone',
        phoneHash,
        '(21) 9****-0000',
        Date.now()
      );
      await storage.openComandaAtomic({
        kioskId,
        umbrellaNumber,
        customerName: `Cliente ${umbrellaNumber}`,
        customerPhone: phone,
        securityCode: String(1000 + umbrellaNumber),
        customerPhoneProof: proof,
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 500,
      });
      const placed = await storage.placeOrder({
        kioskId,
        umbrellaNumber,
        menuItemId: menuItem.id,
        quantity: 1,
        orderedVia: 'Teclado',
        clientRequestId: `req_fee_${umbrellaNumber}_${suffix}`,
      });
      await storage.updateOrderStatus({ kioskId, orderId: placed.order.id, newStatus: 'Aceite · Preparando' });
      await storage.updateOrderStatus({ kioskId, orderId: placed.order.id, newStatus: 'Pronto para entrega' });
      await storage.confirmOrderReceipt({
        kioskId,
        orderId: placed.order.id,
        pin: placed.order.deliveryPin!,
        confirmedByAttendantId: 'atd_1',
        confirmedByAttendantName: 'Atendente Teste',
      });
    };

    // Com 10%
    await openAndDeliver(1, '21977770001');
    const closedWithFee = await storage.requestBillClosing({
      kioskId,
      umbrellaNumber: 1,
      tipIncluded: true,
      peopleCount: 2,
      paymentMethod: 'card_100',
      cashPct: 0,
    });
    assert.equal(closedWithFee.billClosing?.tipIncluded, true);
    assert.equal(closedWithFee.billClosing?.tipAmount, 12);
    assert.equal(closedWithFee.billClosing?.totalAmount, 132);
    assert.equal(closedWithFee.billClosing?.amountPerPerson, 66);

    // Sem 10%
    await openAndDeliver(2, '21977770002');
    const closedWithoutFee = await storage.requestBillClosing({
      kioskId,
      umbrellaNumber: 2,
      tipIncluded: false,
      peopleCount: 2,
      paymentMethod: 'card_100',
      cashPct: 0,
    });
    assert.equal(closedWithoutFee.billClosing?.tipIncluded, false);
    assert.equal(closedWithoutFee.billClosing?.tipAmount, 0);
    assert.equal(closedWithoutFee.billClosing?.totalAmount, 120);
    assert.equal(closedWithoutFee.billClosing?.amountPerPerson, 60);

    console.log('  ✓ [5] Cálculos financeiros, divisão e persistência com/sem 10% íntegros');
  } finally {
    try {
      storage.close();
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
      if (fs.existsSync(`${testDbPath}-wal`)) fs.unlinkSync(`${testDbPath}-wal`);
      if (fs.existsSync(`${testDbPath}-shm`)) fs.unlinkSync(`${testDbPath}-shm`);
    } catch {
      // ignore cleanup error
    }
  }

  console.log('\n🎉 TODOS OS 5 CENÁRIOS DE CONSCIENTIZAÇÃO DOS 10% PASSARAM!\n');
}

run().catch((err) => {
  console.error('❌ Falha nos testes de conscientização dos 10%:', err);
  process.exit(1);
});
