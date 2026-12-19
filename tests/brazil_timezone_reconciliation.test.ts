import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BRAZIL_TIMEZONE,
  getBrazilTimeStr,
  getBrazilTimeWithSecondsStr,
  getBrazilDateStr,
  getBrazilDisplayDateStr,
  getBrazilDateTimeStr,
  formatOrderTime,
  formatReceiptDateTime,
} from '../src/utils/brazilTime.js';
import { SqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import {
  calculateSubtotal,
  calculateServiceFee,
  calculateCommission,
  addMoney,
  divideMoney,
} from '../src/server/utils/financialMath.js';

test('1. Horário brasileiro no padrão HH:mm e com timezone America/Sao_Paulo', () => {
  assert.equal(BRAZIL_TIMEZONE, 'America/Sao_Paulo');
  
  const timeNow = getBrazilTimeStr();
  assert.match(timeNow, /^\d{2}:\d{2}$/, 'Deve estar no formato HH:mm');

  // Validação com timestamp fixo: 2026-06-15 15:30:00 UTC -> 12:30 em Brasília (UTC-3)
  const utcDate = new Date('2026-06-15T15:30:00.000Z');
  const brTime = getBrazilTimeStr(utcDate);
  assert.equal(brTime, '12:30', '15:30 UTC deve ser 12:30 em Brasília');
});

test('2. Data brasileira no formato YYYY-MM-DD e exibição DD/MM/YYYY', () => {
  const utcDate = new Date('2026-06-15T15:30:00.000Z');
  const brDate = getBrazilDateStr(utcDate);
  assert.equal(brDate, '2026-06-15', 'Data deve ser YYYY-MM-DD no horário de Brasília');

  const displayDate = getBrazilDisplayDateStr(utcDate);
  assert.equal(displayDate, '15/06/2026', 'Data de exibição deve ser DD/MM/YYYY');
});

test('3. Conversão de timestamp numérico UTC para horário de São Paulo', () => {
  // Timestamp em milissegundos representando 2026-11-11 18:45:00 UTC
  const epochMs = new Date('2026-11-11T18:45:00.000Z').getTime();
  const brTime = getBrazilTimeStr(epochMs);
  // UTC 18:45 -> Brasília 15:45 (UTC-3)
  assert.equal(brTime, '15:45', 'Timestamp numérico de 18:45 UTC deve converter para 15:45');
});

test('4. 20:59 BRT permanece na data brasileira correta', () => {
  // 20:59 em Brasília = 23:59 UTC do mesmo dia
  const dateAt2059BRT = new Date('2026-11-11T23:59:00.000Z');
  const brDate = getBrazilDateStr(dateAt2059BRT);
  const brTime = getBrazilTimeStr(dateAt2059BRT);
  
  assert.equal(brDate, '2026-11-11', '20:59 BRT deve pertencer a 2026-11-11');
  assert.equal(brTime, '20:59', 'Horário deve ser 20:59');
});

test('5. 21:00 BRT permanece na data brasileira correta (sem virada prematura para o dia seguinte)', () => {
  // 21:00 BRT = 00:00 UTC do dia SEGUINTE (2026-11-12T00:00:00Z)
  // O bug antigo com .toISOString().slice(0, 10) produzia "2026-11-12" às 21h da noite!
  const dateAt2100BRT = new Date('2026-11-12T00:00:00.000Z');
  
  const brDate = getBrazilDateStr(dateAt2100BRT);
  const brTime = getBrazilTimeStr(dateAt2100BRT);

  assert.equal(brDate, '2026-11-11', 'Às 21:00 BRT ainda é 2026-11-11 no Brasil, NÃO 2026-11-12!');
  assert.equal(brTime, '21:00', 'Horário em Brasília deve ser 21:00');
});

test('6. 23:59 BRT permanece na data brasileira correta', () => {
  // 23:59 BRT = 02:59 UTC do dia seguinte (2026-11-12T02:59:00Z)
  const dateAt2359BRT = new Date('2026-11-12T02:59:00.000Z');
  
  const brDate = getBrazilDateStr(dateAt2359BRT);
  const brTime = getBrazilTimeStr(dateAt2359BRT);

  assert.equal(brDate, '2026-11-11', 'Às 23:59 BRT ainda é 2026-11-11 no Brasil');
  assert.equal(brTime, '23:59', 'Horário em Brasília deve ser 23:59');
});

test('7. Apresentação retroativa correta de pedidos históricos com createdAt', () => {
  // Pedido histórico criado às 2026-11-11T17:20:00.000Z (14:20 BRT)
  const createdAtMs = new Date('2026-11-11T17:20:00.000Z').getTime();
  // String legada que foi salva com o horário do servidor UTC ("17:20")
  const legacyTimestamp = '17:20';

  // formatOrderTime deve priorizar createdAt e converter para horário de Brasília (14:20)
  const formattedTime = formatOrderTime(createdAtMs, legacyTimestamp);
  assert.equal(formattedTime, '14:20', 'Deve calcular 14:20 em Brasília a partir do createdAt Unix');
});

test('8. Fallback seguro para string legada quando createdAt estiver ausente', () => {
  const legacyTimestamp = '16:45';
  const formattedTime = formatOrderTime(undefined, legacyTimestamp);
  assert.equal(formattedTime, '16:45', 'Deve manter a string legada intacta como fallback');

  const emptyFormatted = formatOrderTime(undefined, '');
  assert.equal(emptyFormatted, '', 'Retorna vazio se nenhum dado estiver disponível');
});

test('9. Consistência em banco SQLite temporário isolado (sem afetar produção)', async () => {
  const testDbDir = path.join(process.cwd(), '.data', 'test_tz_iso');
  fs.mkdirSync(testDbDir, { recursive: true });
  const testDbPath = path.join(testDbDir, `tz_test_${Date.now()}.sqlite`);

  try {
    const storage = new SqliteOperationsStorage(testDbPath);

    const testKioskId = `kiosk-tz-${Date.now()}`;
    await storage.createKiosk({
      id: testKioskId,
      code: 'TZ-SP-01',
      name: 'Quiosque Teste Fuso',
      beach: 'Praia de Moema',
      city: 'São Paulo',
      state: 'SP',
      phone: '11999999999',
      region: 'Sudeste',
      totalUmbrellas: 10,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 15,
      rating: 5.0,
      menu: [],
    } as any);

    await storage.addMenuItem(testKioskId, {
      id: 'item-coco',
      name: 'Água de Coco Gelada',
      price: 12.00,
      category: 'Bebidas',
      inStock: true,
      stockQuantity: 50,
      description: 'Coco verde natural gelado',
    } as any);

    // Abre comanda
    const umbrella = await storage.openComandaAtomic({
      kioskId: testKioskId,
      umbrellaNumber: 5,
      customerName: 'Cliente Teste Fuso',
      customerPhone: '11988887777',
      securityCode: '4321',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 0,
    });

    assert.equal(umbrella.status, 'Confirmado pelo Quiosque');
    assert.match(umbrella.checkInTime || '', /^\d{2}:\d{2}$/, 'checkInTime gravado no formato HH:mm Brasil');

    // Faz pedido
    const orderRes = await storage.placeOrder({
      kioskId: testKioskId,
      umbrellaNumber: 5,
      menuItemId: 'item-coco',
      quantity: 2,
      notes: 'Bem gelada',
      orderedVia: 'Teclado',
    });

    assert.equal(orderRes.order.quantity, 2);
    assert.match(orderRes.order.timestamp, /^\d{2}:\d{2}$/, 'timestamp gravado no formato HH:mm Brasil');
    assert.ok(orderRes.order.createdAt, 'createdAt numérico registrado no pedido');
    
    // Verifica apresentação via formatOrderTime
    const displayedTime = formatOrderTime(orderRes.order.createdAt, orderRes.order.timestamp);
    assert.equal(displayedTime, orderRes.order.timestamp, 'Timestamp exibido bate com o gerado em Brasília');

    // Conclui entrega do pedido antes do fechamento da conta
    await storage.updateOrderStatus({
      kioskId: testKioskId,
      orderId: orderRes.order.id,
      newStatus: 'Pronto para entrega',
    });
    await storage.confirmOrderReceipt({
      kioskId: testKioskId,
      orderId: orderRes.order.id,
      umbrellaNumber: 5,
      pin: orderRes.order.deliveryPin!,
    });

    // Solicitação de fechamento
    const billRes = await storage.requestBillClosing({
      kioskId: testKioskId,
      umbrellaNumber: 5,
      paymentMethod: 'card_100',
      peopleCount: 2,
      tipIncluded: true,
    });

    assert.ok(billRes.billClosing);
    assert.match(billRes.billClosing.requestedAt, /^\d{2}:\d{2}$/, 'requestedAt gravado no formato HH:mm Brasil');

    // Aceite de fechamento
    const acceptRes = await storage.acceptBillClosing({
      kioskId: testKioskId,
      umbrellaNumber: 5,
      attendantId: 'att-1',
      attendantName: 'Garçom João',
    });
    assert.match(acceptRes.billClosing?.acceptedAt || '', /^\d{2}:\d{2}$/, 'acceptedAt gravado no formato HH:mm Brasil');

    // Finalização e verificação do daily closing
    await storage.finalizeBillClosing({
      kioskId: testKioskId,
      umbrellaNumber: 5,
      paymentEntries: [{ modality: 'credito', amount: 26.40 }],
      posAmountReceived: 26.40,
    });

    const kioskData = await storage.getKiosk(testKioskId);
    assert.ok(kioskData);

    await storage.close();
  } finally {
    if (fs.existsSync(testDbPath)) {
      try {
        fs.unlinkSync(testDbPath);
      } catch {}
    }
    if (fs.existsSync(testDbDir)) {
      try {
        fs.rmdirSync(testDbDir);
      } catch {}
    }
  }
});

test('10. Cálculos financeiros e comissão de contrato (2%) estritamente inalterados', () => {
  // Consumo de produtos (subtotal)
  const items = [
    { unitPrice: 25.00, quantity: 2 }, // R$ 50,00
    { unitPrice: 50.00, quantity: 1 }, // R$ 50,00
  ];
  const subtotal = calculateSubtotal(items);
  assert.equal(subtotal, 100.00, 'Subtotal deve ser R$ 100,00');

  // Taxa de serviço de 10% (opcional do cliente)
  const serviceFee = calculateServiceFee(subtotal, true);
  assert.equal(serviceFee, 10.00, 'Taxa de serviço de 10% deve ser R$ 10,00');

  // Total devido pelo cliente
  const totalAmount = addMoney(subtotal, serviceFee);
  assert.equal(totalAmount, 110.00, 'Total deve ser R$ 110,00');

  // Regra de contrato: comissão do PraiaPay é 2.0% EXCLUSIVAMENTE sobre o consumo (subtotal),
  // sem incidir sobre a taxa de serviço (gorjeta do garçom)
  const commission = calculateCommission(subtotal, 2.0);
  assert.equal(commission, 2.00, 'Comissão de 2% sobre R$ 100,00 deve ser R$ 2,00');

  // Verificação de que gorjeta NÃO é base de comissão
  const wrongCommissionWithTip = calculateCommission(totalAmount, 2.0);
  assert.notEqual(commission, wrongCommissionWithTip, 'Comissão não pode incidir sobre o total com serviço');

  // Rateio por pessoa
  const perPerson = divideMoney(totalAmount, 2);
  assert.equal(perPerson, 55.00, 'Rateio por pessoa deve ser R$ 55,00');
});
