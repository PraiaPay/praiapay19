import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { SqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { PostgresOperationsStorage } from '../src/server/storage/PostgresOperationsStorage.js';
import { runPendingMigrations } from '../src/db/migrator.js';
import { operationsRouter } from '../src/server/operationsRoutes.js';
import { sessionService } from '../src/server/sessionService.js';
import { OperationsStorageFactory } from '../src/server/storage/storageFactory.js';
import {
  calculatePaymentModalityFee,
  formatPosModalityLabel,
  getBrazilIsoDate,
  resolveFinancialDateRange,
  validatePaymentFeePercentage,
} from '../src/server/utils/financialMath.js';
import {
  buildFinancialCsv,
  buildFinancialPdfBuffer,
} from '../src/server/utils/financialReportExporter.js';
import { KioskConferenciaWizard } from '../src/components/kiosk/KioskConferenciaWizard.js';
import { KioskConfiguracoesScreen } from '../src/components/kiosk/KioskConfiguracoesScreen.js';
import type { KioskProfile } from '../src/data/kiosksData.js';

function createTempDbPath(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'praiapay-fin-'));
  return path.join(dir, `${prefix}.sqlite`);
}

function createSeededKiosk(id: string, name: string, code: string): KioskProfile {
  return {
    id,
    code,
    name,
    beach: 'Ipanema',
    city: 'Rio de Janeiro',
    state: 'RJ',
    phone: '21999990000',
    region: 'Sudeste',
    totalUmbrellas: 10,
    occupiedUmbrellas: 0,
    activeOrdersCount: 0,
    avgWaitMinutes: 10,
    monthlyRevenue: 0,
    monthlyGrowthPercent: 0,
    targetGrowthPercent: 0,
    monetizationModel: 'percentage',
    fixedMonthlyFee: 0,
    commissionPercentage: 2.0,
    managerName: `Dono ${name}`,
    rating: 4.9,
    status: 'ativo',
    attendants: [
      {
        id: `att_${id}_1`,
        kioskId: id,
        name: 'Carlos Atendente',
        role: 'atendente',
        isAvailable: true,
        avatarInitials: 'CA',
        status: 'ativo',
      },
    ],
    menu: [
      {
        id: `menu_${id}_1`,
        name: 'Água de Coco',
        category: 'Bebidas',
        description: 'Gelada',
        price: 10,
        prepTimeMinutes: 5,
        inStock: true,
        servingInfo: '1 unidade',
        voiceKeywords: ['agua'],
        imageUrl: '',
      },
    ],
    umbrellas: Array.from({ length: 10 }, (_, idx) => ({
      umbrellaNumber: idx + 1,
      qrCodeHash: `qr_${id}_${idx + 1}`,
      status: 'Livre' as const,
      customerName: '',
      customerPhone: '',
      securityCode: '',
      locationEnabled: false,
      coordinates: '',
      peopleCount: 2,
      limitMode: 'per_person' as const,
      spendingLimit: 150,
      checkInTime: '',
    })),
    orders: [],
  };
}

async function openOrderAndRequestClosing(
  storage: SqliteOperationsStorage | PostgresOperationsStorage,
  kioskId: string,
  umbrellaNumber: number,
  quantity: number,
  tipIncluded: boolean,
  customerPhone: string,
  menuItemIdOverride?: string
): Promise<{ subtotal: number; tipAmount: number; totalAmount: number }> {
  await storage.openComandaAtomic({
    kioskId,
    umbrellaNumber,
    customerName: `Cliente GS${umbrellaNumber}`,
    customerPhone,
    securityCode: '1234',
    registeredDeviceId: `dev_${kioskId}_${umbrellaNumber}`,
    peopleCount: 2,
    limitMode: 'total',
    spendingLimit: 500,
    customerPhoneProof: { verified: true },
  });

  const { order } = await storage.placeOrder({
    kioskId,
    umbrellaNumber,
    menuItemId: menuItemIdOverride || `menu_${kioskId}_1`,
    quantity,
    notes: '',
    orderedVia: 'Teclado',
    clientRequestId: `req_${kioskId}_${umbrellaNumber}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
  });

  await storage.updateOrderStatus({ kioskId, orderId: order.id, newStatus: 'Aceite · Preparando' });
  await storage.updateOrderStatus({ kioskId, orderId: order.id, newStatus: 'Pronto para entrega' });

  await storage.confirmOrderReceipt({
    kioskId,
    umbrellaNumber,
    orderId: order.id,
    pin: order.deliveryPin || '1234',
    confirmedByAttendantId: `att_${kioskId}_1`,
    confirmedByAttendantName: 'Carlos Atendente',
  });

  const requested = await storage.requestBillClosing({
    kioskId,
    umbrellaNumber,
    tipIncluded,
    peopleCount: 2,
    paymentMethod: 'card_100',
  });
  await storage.acceptBillClosing({
    kioskId,
    umbrellaNumber,
    attendantId: `att_${kioskId}_1`,
    attendantName: 'Carlos Atendente',
  });

  const bc = requested.billClosing!;
  return {
    subtotal: bc.subtotal,
    tipAmount: bc.tipAmount,
    totalAmount: bc.totalAmount,
  };
}

async function runTests() {
  console.log('========================================================================');
  console.log('🧪 BATERIA COMPLETA — MÓDULO FINANCEIRO + MODALIDADE DINHEIRO (20 CENÁRIOS)');
  console.log('========================================================================');

  // --------------------------------------------------------------------------
  // BLOCO A: Cálculos monetários puros, validação de taxas e rótulos
  // --------------------------------------------------------------------------
  assert.equal(formatPosModalityLabel('dinheiro'), 'Dinheiro');
  assert.equal(formatPosModalityLabel('credito'), 'Crédito');
  assert.equal(formatPosModalityLabel('debito'), 'Débito');
  assert.equal(formatPosModalityLabel('pix'), 'Pix');
  // Modalidade desconhecida nunca é convertida para dinheiro
  assert.ok(!formatPosModalityLabel('legacy_unknown').includes('Dinheiro'));

  const feeCredit = calculatePaymentModalityFee(11000, 3.49);
  assert.equal(feeCredit.feeCents, 384); // R$ 3,84 (110,00 * 3,49% = 3,839 -> half-up 3,84)
  assert.equal(feeCredit.netCents, 10616); // R$ 106,16
  assert.equal(feeCredit.feeAmount, 3.84);
  assert.equal(feeCredit.netAmount, 106.16);

  const feeCashZero = calculatePaymentModalityFee(10000, 0);
  assert.equal(feeCashZero.feeCents, 0);
  assert.equal(feeCashZero.netCents, 10000);

  assert.equal(validatePaymentFeePercentage('2,50').value, 2.5);
  assert.equal(validatePaymentFeePercentage(-1).valid, false);
  assert.equal(validatePaymentFeePercentage(101).valid, false);
  assert.equal(validatePaymentFeePercentage('1.234').valid, false);
  console.log('  ✓ [7] Cálculos de taxa/líquido em centavos e validações ok');

  // --------------------------------------------------------------------------
  // BLOCO B: Testes completos em SQLite (persistência real após reinicialização)
  // --------------------------------------------------------------------------
  const dbPath = createTempDbPath('financial_module');
  let sqlite = new SqliteOperationsStorage(dbPath);
  OperationsStorageFactory.setTestStorageOverride(sqlite as any);

  const kioskA = createSeededKiosk('kiosk_fin_a', 'Quiosque A Sol', 'QFA');
  const kioskB = createSeededKiosk('kiosk_fin_b', 'Quiosque B Mar', 'QFB');
  await sqlite.seedInitialKiosksIfEmpty([kioskA, kioskB]);
  const ownerA = await sqlite.createOperatorAccount({
    kioskId: kioskA.id,
    username: 'dono_a',
    password: 'Password!123',
    name: 'Proprietário A',
    role: 'proprietario',
  });
  const attendantOpA = await sqlite.createOperatorAccount({
    kioskId: kioskA.id,
    username: 'atendente_a',
    password: 'Password!123',
    name: 'Carlos Atendente',
    role: 'atendente',
  });
  const ownerB = await sqlite.createOperatorAccount({
    kioskId: kioskB.id,
    username: 'dono_b',
    password: 'Password!123',
    name: 'Proprietário B',
    role: 'proprietario',
  });

  // [5] Taxa inicial de dinheiro = 0% e demais 0%
  const initialRates = await sqlite.getKioskPaymentRates(kioskA.id);
  assert.equal(initialRates.credito, 0);
  assert.equal(initialRates.debito, 0);
  assert.equal(initialRates.pix, 0);
  assert.equal(initialRates.dinheiro, 0);

  // Configurar taxas individuais por quiosque (ex: crédito 3.5%, débito 1.8%, pix 0.5%, dinheiro 0%)
  const savedA = await sqlite.updateKioskPaymentRates({
    kioskId: kioskA.id,
    rates: { credito: 3.5, debito: 1.8, pix: 0.5, dinheiro: 0 },
    updatedByOperatorId: 'op_dono_a',
    updatedByName: 'Proprietário A',
  });
  assert.equal(savedA.rates.credito, 3.5);
  assert.equal(savedA.rates.debito, 1.8);
  assert.equal(savedA.rates.pix, 0.5);
  assert.equal(savedA.rates.dinheiro, 0);
  assert.ok(savedA.history.length >= 1);

  // Quiosque B tem taxas independentes
  await sqlite.updateKioskPaymentRates({
    kioskId: kioskB.id,
    rates: { credito: 4.9, debito: 2.2, pix: 0.9, dinheiro: 0.5 },
    updatedByOperatorId: 'op_dono_b',
    updatedByName: 'Proprietário B',
  });

  // [6] Fechar e reabrir banco SQLite para validar persistência após reinicialização
  await sqlite.close();
  sqlite = new SqliteOperationsStorage(dbPath);
  OperationsStorageFactory.setTestStorageOverride(sqlite as any);

  const reloadedRatesA = await sqlite.getKioskPaymentRates(kioskA.id);
  assert.equal(reloadedRatesA.credito, 3.5);
  assert.equal(reloadedRatesA.debito, 1.8);
  assert.equal(reloadedRatesA.pix, 0.5);
  assert.equal(reloadedRatesA.dinheiro, 0);
  const reloadedRatesB = await sqlite.getKioskPaymentRates(kioskB.id);
  assert.equal(reloadedRatesB.dinheiro, 0.5);
  console.log('  ✓ [5,6] Configuração individual e persistência após reinicialização validadas');

  // [1] Fechamento com Crédito (com 10% serviço -> 10 itens * R$ 10 = R$ 100 subtotal + R$ 10 serviço = R$ 110)
  const bill1 = await openOrderAndRequestClosing(sqlite, kioskA.id, 1, 10, true, '21999990001');
  assert.equal(bill1.subtotal, 100);
  assert.equal(bill1.tipAmount, 10);
  assert.equal(bill1.totalAmount, 110);
  await sqlite.finalizeBillClosing({
    kioskId: kioskA.id,
    umbrellaNumber: 1,
    paymentEntries: [{ modality: 'credito', amount: bill1.totalAmount }],
    posAmountReceived: bill1.totalAmount,
    closedByAttendantId: `att_${kioskA.id}_1`,
    closedByAttendantName: 'Carlos Atendente',
  });

  // [15] Prevenção de pagamento duplicado no mesmo fechamento já finalizado
  const dupRes = await sqlite.finalizeBillClosing({
    kioskId: kioskA.id,
    umbrellaNumber: 1,
    paymentEntries: [{ modality: 'credito', amount: bill1.totalAmount }],
    posAmountReceived: bill1.totalAmount,
    closedByAttendantId: `att_${kioskA.id}_1`,
    closedByAttendantName: 'Carlos Atendente',
  });
  assert.equal(dupRes.alreadyFinalized, true);

  // [2] Fechamento com Débito (sem 10% serviço -> R$ 50)
  const bill2 = await openOrderAndRequestClosing(sqlite, kioskA.id, 2, 5, false, '21999990002');
  assert.equal(bill2.totalAmount, 50);
  await sqlite.finalizeBillClosing({
    kioskId: kioskA.id,
    umbrellaNumber: 2,
    paymentEntries: [{ modality: 'debito', amount: bill2.totalAmount }],
    posAmountReceived: bill2.totalAmount,
    closedByAttendantId: `att_${kioskA.id}_1`,
    closedByAttendantName: 'Carlos Atendente',
  });

  // [3] Fechamento com Pix (R$ 40)
  const bill3 = await openOrderAndRequestClosing(sqlite, kioskA.id, 3, 4, false, '21999990003');
  assert.equal(bill3.totalAmount, 40);
  await sqlite.finalizeBillClosing({
    kioskId: kioskA.id,
    umbrellaNumber: 3,
    paymentEntries: [{ modality: 'pix', amount: bill3.totalAmount }],
    posAmountReceived: bill3.totalAmount,
    closedByAttendantId: `att_${kioskA.id}_1`,
    closedByAttendantName: 'Carlos Atendente',
  });

  // [4] Fechamento com Dinheiro (R$ 60) + Fechamento Misto Pix+Dinheiro (R$ 25 + R$ 25 = R$ 50)
  const bill4 = await openOrderAndRequestClosing(sqlite, kioskA.id, 4, 6, false, '21999990004');
  assert.equal(bill4.totalAmount, 60);
  await sqlite.finalizeBillClosing({
    kioskId: kioskA.id,
    umbrellaNumber: 4,
    paymentEntries: [{ modality: 'dinheiro', amount: bill4.totalAmount }],
    posAmountReceived: bill4.totalAmount,
    closedByAttendantId: `att_${kioskA.id}_1`,
    closedByAttendantName: 'Carlos Atendente',
  });

  // Fechamento no Quiosque B (para provar isolamento!)
  const billB = await openOrderAndRequestClosing(sqlite, kioskB.id, 1, 20, false, '21999990099');
  await sqlite.finalizeBillClosing({
    kioskId: kioskB.id,
    umbrellaNumber: 1,
    paymentEntries: [{ modality: 'dinheiro', amount: billB.totalAmount }],
    posAmountReceived: billB.totalAmount,
    closedByAttendantId: `att_${kioskB.id}_1`,
    closedByAttendantName: 'Carlos Atendente',
  });

  console.log('  ✓ [1,2,3,4,15] Fechamentos Crédito, Débito, Pix e Dinheiro + proteção contra duplicidade validados');

  // [8] Alterar taxas após pagamentos e comprovar que histórico anterior NÃO muda!
  await sqlite.updateKioskPaymentRates({
    kioskId: kioskA.id,
    rates: { credito: 5.0, debito: 2.5, pix: 1.0, dinheiro: 0.75 },
    updatedByOperatorId: 'op_dono_a',
    updatedByName: 'Proprietário A',
  });

  // Novo pagamento em Dinheiro agora usa 0.75%
  const bill5 = await openOrderAndRequestClosing(sqlite, kioskA.id, 5, 10, false, '21999990005');
  await sqlite.finalizeBillClosing({
    kioskId: kioskA.id,
    umbrellaNumber: 5,
    paymentEntries: [{ modality: 'dinheiro', amount: bill5.totalAmount }],
    posAmountReceived: bill5.totalAmount,
    closedByAttendantId: `att_${kioskA.id}_1`,
    closedByAttendantName: 'Carlos Atendente',
  });

  const reportA = await sqlite.getKioskFinancialReport({
    kioskId: kioskA.id,
    periodPreset: 'este_mes',
  });

  // 5 transações confirmadas no quiosque A:
  // GS1: Crédito R$ 110 @ 3.5% -> taxa 3.85, líq 106.15
  // GS2: Débito R$ 50 @ 1.8% -> taxa 0.90, líq 49.10
  // GS3: Pix R$ 40 @ 0.5% -> taxa 0.20, líq 39.80
  // GS4: Dinheiro R$ 60 @ 0.0% -> taxa 0.00, líq 60.00
  // GS5: Dinheiro R$ 100 @ 0.75% -> taxa 0.75, líq 99.25
  assert.equal(reportA.totals.transactionsCount, 5);
  assert.equal(reportA.totals.grossRevenue, 360);
  assert.equal(reportA.totals.estimatedFees, 5.7);
  assert.equal(reportA.totals.estimatedNetRevenue, 354.3);
  assert.equal(reportA.totals.averageTicket, 72);

  // Confere preservação da taxa histórica do crédito (3.5%, não 5.0%)
  const creditTx = reportA.transactions.find((t) => t.modality === 'credito')!;
  assert.equal(creditTx.feePercentage, 3.5);
  assert.equal(creditTx.feeAmount, 3.85);
  assert.equal(creditTx.netAmount, 106.15);

  const cashTxs = reportA.transactions.filter((t) => t.modality === 'dinheiro');
  assert.equal(cashTxs.length, 2);
  assert.equal(cashTxs.find((t) => t.umbrellaNumber === 4)!.feePercentage, 0);
  assert.equal(cashTxs.find((t) => t.umbrellaNumber === 5)!.feePercentage, 0.75);
  console.log('  ✓ [8,11,20] Preservação de taxas históricas, histórico individual e integridade ok');

  // [18,19] Comissão de 2% do PraiaPay estritamente sobre subtotal + taxa opcional de 10% intacta
  const dailySummary = await sqlite.getDailyClosingSummary(kioskA.id);
  // Subtotal produtos GS1..GS5 = 100 + 50 + 40 + 60 + 100 = 350 -> 2% = R$ 7,00 (sem 10%!)
  assert.equal(dailySummary.daySalesSubtotal, 350);
  assert.equal(dailySummary.dayTipsCollected, 10);
  assert.equal(dailySummary.dayCommissionDue, 7);
  // Indicador Comissão do PraiaPay no relatório financeiro acompanha exatamente o cálculo oficial e permanece separado das taxas das operadoras
  assert.equal(reportA.totals.platformCommissionPercentage, 2);
  assert.equal(reportA.totals.platformCommissionBaseSubtotal, 350);
  assert.equal(reportA.totals.platformCommissionAmount, 7);
  assert.equal(reportA.totals.estimatedFees, 5.7);
  assert.equal(reportA.totals.estimatedNetRevenue, 354.3);
  console.log('  ✓ [18,19] Comissão PraiaPay (2% sobre subtotal) e serviço opcional (10%) preservados e exibidos no Financeiro');

  // [9,10] Filtros combináveis e período personalizado
  const cashOnlyReport = await sqlite.getKioskFinancialReport({
    kioskId: kioskA.id,
    periodPreset: 'hoje',
    modality: 'dinheiro',
  });
  assert.equal(cashOnlyReport.totals.transactionsCount, 2);
  assert.equal(cashOnlyReport.totals.grossRevenue, 160);
  assert.equal(cashOnlyReport.totals.estimatedFees, 0.75);
  assert.equal(cashOnlyReport.totals.platformCommissionBaseSubtotal, 160);
  assert.equal(cashOnlyReport.totals.platformCommissionAmount, 3.2);

  const todayIso = getBrazilIsoDate();
  const customRange = await sqlite.getKioskFinancialReport({
    kioskId: kioskA.id,
    periodPreset: 'personalizado',
    startDate: todayIso,
    endDate: todayIso,
    search: 'GS #3',
  });
  assert.equal(customRange.totals.transactionsCount, 1);
  assert.equal(customRange.transactions[0].modality, 'pix');
  assert.throws(() =>
    resolveFinancialDateRange({ preset: 'personalizado', startDate: '2026-12-30', endDate: '2026-12-01' })
  );
  console.log('  ✓ [9,10] Filtros combinados e período personalizado validados');

  // [13,14] Tratamento de pendentes, cancelamentos e estornos (não entram como recebidos!)
  const pendingTxRow = reportA.transactions.find((t) => t.umbrellaNumber === 2)!;
  const dbRaw = (sqlite as any).db;
  dbRaw
    .prepare(
      `INSERT INTO comanda_payment_entries (
        id, receipt_id, daily_closing_id, kiosk_id, umbrella_number,
        payment_method, amount, amount_cents, entry_order,
        fee_percentage, fee_amount, fee_amount_cents, net_amount, net_amount_cents,
        payment_status, transaction_ref, customer_name, updated_at, created_at
      ) VALUES (?, ?, NULL, ?, 9, 'pix', 80, 8000, 1, 0.5, 0.4, 40, 79.6, 7960, 'pendente', 'tx_pend_1', 'Cliente Pendente', ?, ?)`
    )
    .run('cpe_pending_test_1', pendingTxRow.receiptId, kioskA.id, Date.now(), Date.now());

  dbRaw
    .prepare(
      `INSERT INTO comanda_payment_entries (
        id, receipt_id, daily_closing_id, kiosk_id, umbrella_number,
        payment_method, amount, amount_cents, entry_order,
        fee_percentage, fee_amount, fee_amount_cents, net_amount, net_amount_cents,
        payment_status, transaction_ref, customer_name, updated_at, created_at
      ) VALUES (?, ?, NULL, ?, 10, 'credito', 90, 9000, 2, 3.5, 3.15, 315, 86.85, 8685, 'cancelado', 'tx_canc_1', 'Cliente Cancelado', ?, ?)`
    )
    .run('cpe_cancel_test_1', pendingTxRow.receiptId, kioskA.id, Date.now(), Date.now());

  const reportWithPendCanc = await sqlite.getKioskFinancialReport({
    kioskId: kioskA.id,
    periodPreset: 'este_mes',
  });
  // Pendente e cancelado NÃO entram em grossRevenue (360) nem em transactionsCount (5)
  assert.equal(reportWithPendCanc.totals.grossRevenue, 360);
  assert.equal(reportWithPendCanc.totals.transactionsCount, 5);
  assert.equal(reportWithPendCanc.totals.pendingCount, 1);
  assert.equal(reportWithPendCanc.totals.pendingAmount, 80);
  assert.equal(reportWithPendCanc.totals.cancelledCount, 1);
  assert.equal(reportWithPendCanc.totals.cancelledAmount, 90);

  // Estorno preserva registro original e retira do faturamento recebido
  const refunded = await sqlite.updateFinancialTransactionStatus({
    kioskId: kioskA.id,
    entryId: creditTx.id,
    newStatus: 'estornado',
    reason: 'Estorno teste',
    updatedByOperatorId: 'op_dono_a',
    updatedByName: 'Proprietário A',
  });
  assert.equal(refunded.status, 'estornado');
  assert.equal(refunded.feePercentage, 3.5);
  assert.equal(refunded.statusReason, 'Estorno teste');

  const reportAfterRefund = await sqlite.getKioskFinancialReport({
    kioskId: kioskA.id,
    periodPreset: 'este_mes',
  });
  assert.equal(reportAfterRefund.totals.transactionsCount, 4);
  assert.equal(reportAfterRefund.totals.grossRevenue, 250);
  assert.equal(reportAfterRefund.totals.refundedCount, 1);
  assert.equal(reportAfterRefund.totals.refundedAmount, 110);
  // GS1 (subtotal R$ 100) estornado sai da base da comissão do PraiaPay: 350 -> 250 => R$ 5,00
  assert.equal(reportAfterRefund.totals.platformCommissionBaseSubtotal, 250);
  assert.equal(reportAfterRefund.totals.platformCommissionAmount, 5);
  console.log('  ✓ [13,14] Pendentes, cancelados e estornos (preservando histórico e comissão) validados');

  // [12] Exportação CSV e PDF válidas
  const csv = buildFinancialCsv(reportAfterRefund);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('Quiosque A Sol'));
  assert.ok(csv.includes('Dinheiro'));
  assert.ok(csv.includes('Comissao do PraiaPay (2% sobre produtos)'));
  assert.ok(csv.includes('R$ 5,00'));
  assert.ok(csv.includes('TOTAL CONSOLIDADO'));

  const pdfBuf = buildFinancialPdfBuffer(reportAfterRefund);
  const pdfStr = pdfBuf.toString('latin1');
  assert.ok(pdfStr.startsWith('%PDF-1.4'));
  assert.ok(pdfStr.includes('PRAIAPAY'));
  assert.ok(pdfStr.includes('COMISS'));
  assert.ok(pdfStr.includes('R$ 5,00'));
  assert.ok(pdfStr.includes('xref'));
  assert.ok(pdfStr.trim().endsWith('%%EOF'));
  assert.ok(pdfBuf.length > 1000);
  console.log('  ✓ [12] Exportações CSV e PDF validadas (estruturas, Comissão do PraiaPay, filtros e totais)');

  // --------------------------------------------------------------------------
  // BLOCO C: Segurança HTTP, permissões (proprietário vs operador) e isolamento
  // --------------------------------------------------------------------------
  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}/api`;

  try {
    const ownerTokenA = sessionService.createOperatorToken({
      kioskId: kioskA.id,
      operatorId: ownerA.id,
      name: ownerA.name,
      role: 'proprietario',
      tokenVersion: ownerA.tokenVersion ?? 1,
      deviceId: 'dev_owner_a',
    });
    const attendantTokenA = sessionService.createOperatorToken({
      kioskId: kioskA.id,
      operatorId: attendantOpA.id,
      name: attendantOpA.name,
      role: 'atendente',
      tokenVersion: attendantOpA.tokenVersion ?? 1,
      deviceId: 'dev_att_a',
    });
    const ownerTokenB = sessionService.createOperatorToken({
      kioskId: kioskB.id,
      operatorId: ownerB.id,
      name: ownerB.name,
      role: 'proprietario',
      tokenVersion: ownerB.tokenVersion ?? 1,
      deviceId: 'dev_owner_b',
    });

    // Atendente bloqueado no Financeiro (403)
    const attRatesRes = await fetch(`${baseUrl}/kiosks/${kioskA.id}/finance/rates`, {
      headers: { Authorization: `Bearer ${attendantTokenA}` },
    });
    assert.equal(attRatesRes.status, 403);

    const attSummaryRes = await fetch(`${baseUrl}/kiosks/${kioskA.id}/finance/summary`, {
      headers: { Authorization: `Bearer ${attendantTokenA}` },
    });
    assert.equal(attSummaryRes.status, 403);

    // [16] Isolamento cross-kiosk: proprietário B NÃO acessa dados de A (403)
    const crossRes = await fetch(`${baseUrl}/kiosks/${kioskA.id}/finance/summary`, {
      headers: { Authorization: `Bearer ${ownerTokenB}` },
    });
    assert.equal(crossRes.status, 403);

    const crossPutRes = await fetch(`${baseUrl}/kiosks/${kioskA.id}/finance/rates`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${ownerTokenB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ credito: 1, debito: 1, pix: 1, dinheiro: 1 }),
    });
    assert.equal(crossPutRes.status, 403);

    // Proprietário A acessa summary, CSV e PDF (200)
    const ownerSumRes = await fetch(`${baseUrl}/kiosks/${kioskA.id}/finance/summary?modality=dinheiro`, {
      headers: { Authorization: `Bearer ${ownerTokenA}` },
    });
    assert.equal(ownerSumRes.status, 200);
    const ownerSumJson: any = await ownerSumRes.json();
    assert.equal(ownerSumJson.report.totals.grossRevenue, 160);

    const csvHttpRes = await fetch(`${baseUrl}/kiosks/${kioskA.id}/finance/export/csv?modality=dinheiro`, {
      headers: { Authorization: `Bearer ${ownerTokenA}` },
    });
    assert.equal(csvHttpRes.status, 200);
    assert.ok((csvHttpRes.headers.get('content-type') || '').includes('text/csv'));

    const pdfHttpRes = await fetch(`${baseUrl}/kiosks/${kioskA.id}/finance/export/pdf?modality=dinheiro`, {
      headers: { Authorization: `Bearer ${ownerTokenA}` },
    });
    assert.equal(pdfHttpRes.status, 200);
    assert.ok((pdfHttpRes.headers.get('content-type') || '').includes('application/pdf'));
    const pdfBytes = Buffer.from(await pdfHttpRes.arrayBuffer());
    assert.ok(pdfBytes.toString('latin1').startsWith('%PDF-1.4'));

    console.log('  ✓ [16,17] Isolamento cross-kiosk, permissões (proprietário/atendente) e exportações HTTP validadas');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sqlite.close();
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
  }

  // --------------------------------------------------------------------------
  // BLOCO D: Paridade PostgreSQL (PGlite + migração 019 real)
  // --------------------------------------------------------------------------
  const pgHandle = await createIsolatedTempPostgresPool();
  const migrationRun1 = await runPendingMigrations(pgHandle.pool as any);
  assert.ok(
    migrationRun1.applied.includes('019_financial_module_and_cash_modality'),
    'Migração 019_financial_module_and_cash_modality deve ser aplicada'
  );
  const pgStorage = new PostgresOperationsStorage(pgHandle.pool as any);
  await pgStorage.assertSchemaReady();
  await pgStorage.seedInitialKiosksIfEmpty([kioskA]);
  const pgItem = await pgStorage.addMenuItem(kioskA.id, {
    name: 'Água de Coco',
    category: 'Bebidas',
    description: 'Gelada',
    price: 10,
    prepTimeMinutes: 5,
    inStock: true,
    stockQuantity: 100,
  });
  await pgStorage.updateKioskPaymentRates({
    kioskId: kioskA.id,
    rates: { credito: 3.0, debito: 1.5, pix: 0.4, dinheiro: 0 },
    updatedByOperatorId: 'op_pg',
    updatedByName: 'Proprietário PG',
  });

  const pgBill = await openOrderAndRequestClosing(pgStorage, kioskA.id, 1, 5, false, '21999998888', pgItem.id);
  await pgStorage.finalizeBillClosing({
    kioskId: kioskA.id,
    umbrellaNumber: 1,
    paymentEntries: [
      { modality: 'dinheiro', amount: 30 },
      { modality: 'pix', amount: 20 },
    ],
    posAmountReceived: pgBill.totalAmount,
    closedByAttendantId: `att_${kioskA.id}_1`,
    closedByAttendantName: 'Carlos Atendente',
  });

  const pgReport = await pgStorage.getKioskFinancialReport({
    kioskId: kioskA.id,
    periodPreset: 'este_mes',
  });
  assert.equal(pgReport.totals.transactionsCount, 2);
  assert.equal(pgReport.totals.grossRevenue, 50);
  // Pix R$ 20 @ 0.4% = R$ 0.08 | Dinheiro R$ 30 @ 0% = R$ 0.00
  assert.equal(pgReport.totals.estimatedFees, 0.08);
  assert.equal(pgReport.totals.estimatedNetRevenue, 49.92);
  // Pagamento misto (2 lançamentos no mesmo recibo de R$ 50) -> comissão do PraiaPay contabilizada UMA vez: R$ 1,00 (sem duplicidade!)
  assert.equal(pgReport.totals.platformCommissionPercentage, 2);
  assert.equal(pgReport.totals.platformCommissionBaseSubtotal, 50);
  assert.equal(pgReport.totals.platformCommissionAmount, 1);

  // Filtro por modalidade em pagamento misto aloca proporcionalmente sem duplicar a comissão (0.60 + 0.40 = 1.00)
  const pgCashReport = await pgStorage.getKioskFinancialReport({
    kioskId: kioskA.id,
    periodPreset: 'este_mes',
    modality: 'dinheiro',
  });
  const pgPixReport = await pgStorage.getKioskFinancialReport({
    kioskId: kioskA.id,
    periodPreset: 'este_mes',
    modality: 'pix',
  });
  assert.equal(pgCashReport.totals.platformCommissionAmount, 0.6);
  assert.equal(pgPixReport.totals.platformCommissionAmount, 0.4);
  await pgHandle.cleanup();
  console.log('  ✓ [PG] Migração 019 + PostgresOperationsStorage (misto Dinheiro + Pix + Comissão PraiaPay sem duplicidade) validados com sucesso');

  // --------------------------------------------------------------------------
  // BLOCO E: Renderização de UI (Dinheiro no fechamento + Financeiro em Configurações)
  // --------------------------------------------------------------------------
  const wizardHtml = renderToStaticMarkup(
    React.createElement(KioskConferenciaWizard, {
      umbrellaNumber: 1,
      activeKiosk: kioskA,
      onCancel: () => {},
      onComplete: async () => {},
    })
  );
  assert.ok(wizardHtml.includes('pos-modality-credito'));
  assert.ok(wizardHtml.includes('pos-modality-debito'));
  assert.ok(wizardHtml.includes('pos-modality-pix'));
  assert.ok(wizardHtml.includes('pos-modality-dinheiro'));
  assert.ok(wizardHtml.includes('Dinheiro'));

  const settingsHtml = renderToStaticMarkup(
    React.createElement(KioskConfiguracoesScreen, {
      kiosks: [kioskA],
      activeKiosk: kioskA,
      currentRole: 'proprietario',
      onBack: () => {},
      onSelectKiosk: () => {},
      onUpdateKiosk: () => {},
      onUpdateMenu: () => {},
      onToggleMenuStock: () => {},
    })
  );
  assert.ok(settingsHtml.includes('config-financeiro-btn'));
  assert.ok(settingsHtml.includes('Financeiro'));
  console.log('  ✓ [UI] Botão Dinheiro no fechamento e módulo Financeiro em Configurações validados');

  console.log('\n🎉 TODOS OS 20 CENÁRIOS DO MÓDULO FINANCEIRO E MODALIDADE DINHEIRO PASSARAM!');
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes do módulo financeiro:', err);
  process.exit(1);
});
