/**
 * PRAIAPAY — Suíte de Testes Isolados: Etapa A (Fundação do Controle de Cobrança da Comissão)
 *
 * Cobre integralmente:
 * 1. Helpers puros de cálculo de comissão em centavos, alíquota configurável e ciclos quinzenais por calendário (1–15 / 16–fim do mês, vencimento +5 dias, elegibilidade mensal 90 dias sem mudança automática).
 * 2. Paridade SQLite + PostgreSQL (PGlite) em bancos temporários isolados (os.tmpdir()).
 * 3. Alíquota configurável via `kiosks.commission_percentage` (padrão 2.0% e personalizada 3.5%) em finalizeBillClosing, getDailyClosingSummary e recordDailyCashClosing.
 * 4. Revalidação de pedidos e recálculo de subtotal no momento da finalização (excluindo negados, cancelados e taxa de serviço de 10%).
 * 5. Exclusão de vendas estornadas/canceladas (`payment_status != 'pago'`) das apurações financeiras.
 * 6. Idempotência da migração PostgreSQL 012 e do schema SQLite, além de backfill sem alterar `billing_frequency` automaticamente.
 * 7. Integridade referencial (FKs, ON DELETE RESTRICT/CASCADE/SET NULL) e unicidade (UNIQUE/CHECK) em `kiosk_billing_cycles`, `kiosk_billing_payments`, `kiosk_billing_notices` e `daily_closings`.
 * 8. Verificação de integridade SHA-256 dos bancos oficiais (zero alteração).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  calculateCommission,
  calculateMonthlyBillingEligibleAt,
  isBillableOrderStatus,
  MONTHLY_BILLING_EVALUATION_MS,
  resolveCalendarBiweeklyCycle,
  resolveKioskCommissionPercentage,
} from '../src/server/utils/financialMath.js';
import { SqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { PostgresOperationsStorage } from '../src/server/storage/PostgresOperationsStorage.js';
import { runPendingMigrations } from '../src/db/migrator.js';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import type { KioskProfile } from '../src/data/kiosksData.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function sha256File(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function makeTestKiosk(id: string, commissionPercentage: number): KioskProfile {
  return {
    id,
    code: `TST-${id.slice(-4).toUpperCase()}`,
    name: `Quiosque ${id}`,
    legalName: `Quiosque ${id} Ltda`,
    documentType: 'CNPJ',
    documentNumber: '12345678000199',
    beach: 'Copacabana',
    address: 'Av. Atlântica, 100',
    city: 'Rio de Janeiro',
    state: 'RJ',
    phone: '21999990000',
    email: `${id}@praiapay.test`,
    region: 'Sudeste',
    totalUmbrellas: 10,
    occupiedUmbrellas: 0,
    activeOrdersCount: 0,
    avgWaitMinutes: 15,
    monthlyRevenue: 0,
    monthlyGrowthPercent: 0,
    targetGrowthPercent: 20,
    monetizationModel: 'percentage',
    fixedMonthlyFee: 0,
    commissionPercentage,
    managerName: 'Gestor Teste',
    rating: 5.0,
    trialDaysLeft: 0,
    trialStartDate: '01/01/2026',
    isTrialActive: false,
    attendants: [],
    menu: [],
    umbrellas: [],
    orders: [],
  };
}

function testPureFinancialAndCalendarRules() {
  console.log('1. Validando regras puras de comissão, status faturáveis e ciclos quinzenais por calendário...');

  // Comissão em centavos (arredondamento comercial half-up)
  assert.equal(calculateCommission(33.33, 2.0), 0.67);
  assert.equal(calculateCommission(19.99, 2.0), 0.4);
  assert.equal(calculateCommission(123.45, 3.5), 4.32);
  assert.equal(calculateCommission(100.0, 2.0), 2.0);
  assert.equal(calculateCommission(0, 2.0), 0);

  // Alíquota configurável com fallback seguro para 2.0%
  assert.equal(resolveKioskCommissionPercentage(undefined), 2.0);
  assert.equal(resolveKioskCommissionPercentage(null), 2.0);
  assert.equal(resolveKioskCommissionPercentage(''), 2.0);
  assert.equal(resolveKioskCommissionPercentage(-5), 2.0);
  assert.equal(resolveKioskCommissionPercentage(150), 2.0);
  assert.equal(resolveKioskCommissionPercentage(3.5), 3.5);
  assert.equal(resolveKioskCommissionPercentage('1.75'), 1.75);
  assert.equal(resolveKioskCommissionPercentage(0), 0);

  // Status de pedido faturáveis vs excluídos
  assert.equal(isBillableOrderStatus('Aguardando Aceite'), true);
  assert.equal(isBillableOrderStatus('Aceite · Preparando'), true);
  assert.equal(isBillableOrderStatus('Pronto para entrega'), true);
  assert.equal(isBillableOrderStatus('Pronto para Entrega'), true);
  assert.equal(isBillableOrderStatus('Entregue no Guarda-Sol'), true);
  assert.equal(isBillableOrderStatus('Negado · Produto Acabou'), false);
  assert.equal(isBillableOrderStatus('Cancelado'), false);
  assert.equal(isBillableOrderStatus('Estornado'), false);
  assert.equal(isBillableOrderStatus('Arquivado'), false);

  // Ciclos por calendário: dias 1-15 e 16-último dia do mês, vencimento +5 dias da emissão
  const novQ1 = resolveCalendarBiweeklyCycle('2026-11-05');
  assert.equal(novQ1.cycleKey, '2026-11-Q1');
  assert.equal(novQ1.periodStartDate, '2026-11-01');
  assert.equal(novQ1.periodEndDate, '2026-11-15');
  assert.equal(novQ1.issuedDate, '2026-11-16');
  assert.equal(novQ1.dueDate, '2026-11-21');
  assert.ok(novQ1.periodEndMs > novQ1.periodStartMs);

  const novQ2 = resolveCalendarBiweeklyCycle('2026-11-20');
  assert.equal(novQ2.cycleKey, '2026-11-Q2');
  assert.equal(novQ2.periodStartDate, '2026-11-16');
  assert.equal(novQ2.periodEndDate, '2026-11-30');
  assert.equal(novQ2.issuedDate, '2026-12-01');
  assert.equal(novQ2.dueDate, '2026-12-06');

  // Fevereiro normal e bissexto
  const feb2026 = resolveCalendarBiweeklyCycle('2026-02-18');
  assert.equal(feb2026.periodEndDate, '2026-02-28');
  assert.equal(feb2026.issuedDate, '2026-03-01');
  assert.equal(feb2026.dueDate, '2026-03-06');

  const feb2028 = resolveCalendarBiweeklyCycle('2028-02-20');
  assert.equal(feb2028.periodEndDate, '2028-02-29');
  assert.equal(feb2028.issuedDate, '2028-03-01');
  assert.equal(feb2028.dueDate, '2028-03-06');

  // Virada de ano
  const decQ2 = resolveCalendarBiweeklyCycle('2026-12-29');
  assert.equal(decQ2.periodEndDate, '2026-12-31');
  assert.equal(decQ2.issuedDate, '2027-01-01');
  assert.equal(decQ2.dueDate, '2027-01-06');

  // Elegibilidade mensal = +90 dias corridos
  const startMs = Date.parse('2026-01-01T12:00:00.000Z');
  assert.equal(calculateMonthlyBillingEligibleAt(startMs), startMs + MONTHLY_BILLING_EVALUATION_MS);
}

async function testSqliteIsolated() {
  console.log('2. Testando Etapa A em SQLite temporário isolado...');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'praiapay-etapa-a-sqlite-'));
  const dbPath = path.join(tempDir, 'operations_etapa_a.sqlite');

  let storage: SqliteOperationsStorage | null = null;
  let storageReopened: SqliteOperationsStorage | null = null;

  try {
    storage = new SqliteOperationsStorage(dbPath);

    // 2.1 Quiosque padrão (2.0%) e quiosque personalizado (3.5%)
    const kioskDefault = makeTestKiosk('kiosk-a-default', 2.0);
    const kioskCustom = makeTestKiosk('kiosk-a-custom', 3.5);
    await storage.createKiosk(kioskDefault);
    await storage.createKiosk(kioskCustom);

    // 2.2 Revalidação de pedidos e subtotal em finalizeBillClosing (excluindo negados, cancelados e taxa de 10%)
    const itemA = await storage.addMenuItem(kioskCustom.id, {
      name: 'Peixe Grelhado',
      category: 'Porções & Petiscos',
      price: 100.0,
      inStock: true,
      stockQuantity: 20,
    });
    const itemB = await storage.addMenuItem(kioskCustom.id, {
      name: 'Camarão Empanado',
      category: 'Porções & Petiscos',
      price: 50.0,
      inStock: true,
      stockQuantity: 20,
    });
    const itemC = await storage.addMenuItem(kioskCustom.id, {
      name: 'Água de Coco',
      category: 'Bebidas',
      price: 40.0,
      inStock: true,
      stockQuantity: 20,
    });

    await storage.openComandaAtomic({
      kioskId: kioskCustom.id,
      umbrellaNumber: 1,
      customerName: 'Cliente Etapa A',
      customerPhone: '21988881111',
      securityCode: '1234',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 500,
    });

    const ordA = await storage.placeOrder({
      kioskId: kioskCustom.id,
      umbrellaNumber: 1,
      menuItemId: itemA.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });
    const ordB = await storage.placeOrder({
      kioskId: kioskCustom.id,
      umbrellaNumber: 1,
      menuItemId: itemB.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });
    const ordC = await storage.placeOrder({
      kioskId: kioskCustom.id,
      umbrellaNumber: 1,
      menuItemId: itemC.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });

    // Conclui ordA via PIN, nega ordB e cancela ordC antes de solicitar o fechamento da conta
    await storage.updateOrderStatus({ kioskId: kioskCustom.id, orderId: ordA.order.id, newStatus: 'Pronto para entrega' });
    await storage.confirmOrderReceipt({
      kioskId: kioskCustom.id,
      orderId: ordA.order.id,
      umbrellaNumber: 1,
      pin: ordA.order.deliveryPin!,
    });
    await storage.updateOrderStatus({
      kioskId: kioskCustom.id,
      orderId: ordB.order.id,
      newStatus: 'Negado · Produto Acabou',
      deniedReason: 'Acabou na cozinha',
    });

    // Simula cancelamento direto do pedido ordC antes do fechamento
    await storage.close();
    const rawDb1 = new DatabaseSync(dbPath);
    rawDb1.prepare("UPDATE orders SET status = 'Cancelado' WHERE id = ?").run(ordC.order.id);
    rawDb1.close();

    // Reabre storage (também valida idempotência do schema SQLite)
    storage = new SqliteOperationsStorage(dbPath);

    // Solicita fechamento após todos os pedidos estarem concluídos/negados/cancelados (subtotal = 100, gorjeta = 10)
    const billReq = await storage.requestBillClosing({
      kioskId: kioskCustom.id,
      umbrellaNumber: 1,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    assert.equal(billReq.billClosing?.subtotal, 100);
    assert.equal(billReq.billClosing?.tipAmount, 10);

    // Simula snapshot defasado no bill_closing (subtotal 190) para provar que finalizeBillClosing sempre recalcula pelos pedidos entregues
    await storage.close();
    const rawDbStale = new DatabaseSync(dbPath);
    rawDbStale
      .prepare('UPDATE umbrellas SET bill_closing = ? WHERE kiosk_id = ? AND umbrella_number = 1')
      .run(
        JSON.stringify({
          ...(billReq.billClosing || {}),
          subtotal: 190,
          tipAmount: 19,
          totalAmount: 209,
        }),
        kioskCustom.id
      );
    rawDbStale.close();
    storage = new SqliteOperationsStorage(dbPath);

    // Finaliza comanda -> DEVE recalcular subtotal = 100.00, gorjeta 10% = 10.00, comissão 3.5% = 3.50 (nunca 3.85 nem 6.65!)
    const finCustom = await storage.finalizeBillClosing({
      kioskId: kioskCustom.id,
      umbrellaNumber: 1,
      paymentEntries: [{ modality: 'pix', amount: 110.0 }],
      posAmountReceived: 110.0,
      posDifference: 0,
      closedByAttendantId: 'att_1',
      closedByAttendantName: 'Atendente 1',
    });
    assert.equal(finCustom.alreadyFinalized, false);
    assert.equal(finCustom.umbrella.status, 'Livre');

    // Recibo imutável deve refletir o subtotal revalidado (100 + 10 = 110)
    const receipt = await storage.getLatestClosedReceipt({
      kioskId: kioskCustom.id,
      umbrellaNumber: 1,
      phoneHash: crypto.createHash('sha256').update('21988881111').digest('hex'),
    });
    assert.ok(receipt, 'Recibo deve ser gravado');
    assert.equal(receipt.subtotal, 100);
    assert.equal(receipt.tipAmount, 10);
    assert.equal(receipt.totalAmount, 110);

    // Apuração diária e fechamento de caixa devem respeitar 3.5% configurado no quiosque
    const summaryCustom = await storage.getDailyClosingSummary(kioskCustom.id);
    assert.equal(summaryCustom.commissionPercentage, 3.5);
    assert.equal(summaryCustom.daySalesCount, 1);
    assert.equal(summaryCustom.daySalesSubtotal, 100);
    assert.equal(summaryCustom.dayTipsCollected, 10);
    assert.equal(summaryCustom.dayCommissionDue, 3.5);

    const cashCloseCustom = await storage.recordDailyCashClosing({
      kioskId: kioskCustom.id,
      closedByOperatorId: 'op_owner_1',
      closedByOperatorName: 'Proprietário Custom',
      closedByRole: 'proprietario',
    });
    assert.equal(cashCloseCustom.closing.commissionPercentage, 3.5);
    assert.equal(cashCloseCustom.closing.commissionDue, 3.5);

    // 2.3 Precisão de centavos com alíquota padrão de 2.0% (R$ 33,33 -> comissão R$ 0,67)
    const itemCent = await storage.addMenuItem(kioskDefault.id, {
      name: 'Drink Especial',
      category: 'Bebidas',
      price: 33.33,
      inStock: true,
      stockQuantity: 10,
    });
    await storage.openComandaAtomic({
      kioskId: kioskDefault.id,
      umbrellaNumber: 2,
      customerName: 'Cliente Centavos',
      customerPhone: '21977772222',
      securityCode: '4321',
      peopleCount: 1,
      limitMode: 'total',
      spendingLimit: 200,
    });
    const ordCent = await storage.placeOrder({
      kioskId: kioskDefault.id,
      umbrellaNumber: 2,
      menuItemId: itemCent.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });
    await storage.updateOrderStatus({
      kioskId: kioskDefault.id,
      orderId: ordCent.order.id,
      newStatus: 'Pronto para entrega',
    });
    await storage.confirmOrderReceipt({
      kioskId: kioskDefault.id,
      orderId: ordCent.order.id,
      umbrellaNumber: 2,
      pin: ordCent.order.deliveryPin!,
    });
    await storage.requestBillClosing({
      kioskId: kioskDefault.id,
      umbrellaNumber: 2,
      peopleCount: 1,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    await storage.finalizeBillClosing({
      kioskId: kioskDefault.id,
      umbrellaNumber: 2,
      paymentEntries: [{ modality: 'debito', amount: 36.66 }],
      posAmountReceived: 36.66,
    });
    const summaryDefault = await storage.getDailyClosingSummary(kioskDefault.id);
    assert.equal(summaryDefault.commissionPercentage, 2.0);
    assert.equal(summaryDefault.daySalesSubtotal, 33.33);
    assert.equal(summaryDefault.dayTipsCollected, 3.33);
    assert.equal(summaryDefault.dayCommissionDue, 0.67);

    // 2.4 Comanda com TODOS os itens cancelados não gera venda paga nem comissão
    await storage.openComandaAtomic({
      kioskId: kioskCustom.id,
      umbrellaNumber: 3,
      customerName: 'Cliente Sem Itens Validos',
      customerPhone: '21966663333',
      securityCode: '5678',
      peopleCount: 1,
      limitMode: 'total',
      spendingLimit: 200,
    });
    const ordOnlyDenied = await storage.placeOrder({
      kioskId: kioskCustom.id,
      umbrellaNumber: 3,
      menuItemId: itemB.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });
    await storage.updateOrderStatus({
      kioskId: kioskCustom.id,
      orderId: ordOnlyDenied.order.id,
      newStatus: 'Negado · Produto Acabou',
      deniedReason: 'Sem estoque',
    });
    await storage.requestBillClosing({
      kioskId: kioskCustom.id,
      umbrellaNumber: 3,
      peopleCount: 1,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    await storage.finalizeBillClosing({
      kioskId: kioskCustom.id,
      umbrellaNumber: 3,
      posAmountReceived: 0,
    });
    const summaryAfterCancelled = await storage.getDailyClosingSummary(kioskCustom.id);
    assert.equal(summaryAfterCancelled.daySalesCount, 1, 'Comanda totalmente cancelada não entra nas vendas pagas');
    assert.equal(summaryAfterCancelled.daySalesSubtotal, 100);
    assert.equal(summaryAfterCancelled.dayCommissionDue, 3.5);

    // 2.5 Estorno em daily_closings exclui automaticamente a venda das apurações
    await storage.close();
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec('PRAGMA foreign_keys = ON;');

    const closingsCustom = rawDb
      .prepare('SELECT id, day_sales_subtotal, commission_percentage, commission_due, payment_status, settlement_mode FROM daily_closings WHERE kiosk_id = ? ORDER BY closed_at ASC')
      .all(kioskCustom.id) as any[];
    assert.equal(closingsCustom.length, 2);
    assert.equal(closingsCustom[0].payment_status, 'pago');
    assert.equal(closingsCustom[0].commission_percentage, 3.5);
    assert.equal(closingsCustom[0].commission_due, 3.5);
    assert.equal(closingsCustom[0].settlement_mode, 'fatura_manual');
    assert.equal(closingsCustom[1].payment_status, 'cancelado');
    assert.equal(closingsCustom[1].day_sales_subtotal, 0);
    assert.equal(closingsCustom[1].commission_due, 0);

    // Marca a venda paga do kioskDefault como estornada e verifica exclusão no summary
    rawDb
      .prepare("UPDATE daily_closings SET payment_status = 'estornado', refunded_at = ?, refund_reason = 'Estorno teste' WHERE kiosk_id = ?")
      .run(Date.now(), kioskDefault.id);

    // Simula quiosque legado criado há 120 dias sem colunas de backfill para validar backfill idempotente sem mudança automática para mensal
    const created120DaysAgo = Date.now() - 120 * 24 * 60 * 60 * 1000;
    rawDb
      .prepare('UPDATE kiosks SET created_at = ?, billing_started_at = NULL, monthly_billing_eligible_at = NULL WHERE id = ?')
      .run(created120DaysAgo, kioskDefault.id);

    // 2.6 Integridade referencial, unicidade e CHECK constraints no SQLite
    const now = Date.now();
    const cycleWin = resolveCalendarBiweeklyCycle('2026-11-10');
    const issuedAt = Date.parse(`${cycleWin.issuedDate}T00:00:00.000-03:00`);
    const dueAt = Date.parse(`${cycleWin.dueDate}T23:59:59.999-03:00`);

    // FK rejeita quiosque inexistente
    assert.throws(() => {
      rawDb
        .prepare(
          `INSERT INTO kiosk_billing_cycles (
            id, kiosk_id, cycle_key, billing_frequency, period_start_date, period_end_date,
            period_start_ms, period_end_ms, issued_date, issued_at, due_date, due_at,
            sales_count, products_subtotal, tips_excluded_total, commission_percentage,
            gross_commission_due, already_split_amount, net_commission_due, paid_amount, remaining_amount,
            status, settlement_mode, created_at, updated_at
          ) VALUES (?, ?, ?, 'quinzenal', ?, ?, ?, ?, ?, ?, ?, ?, 1, 100, 10, 3.5, 3.5, 0, 3.5, 0, 3.5, 'emitido', 'fatura_manual', ?, ?)`
        )
        .run(
          'cyc_fk_fail',
          'kiosk-nao-existe',
          cycleWin.cycleKey,
          cycleWin.periodStartDate,
          cycleWin.periodEndDate,
          cycleWin.periodStartMs,
          cycleWin.periodEndMs,
          cycleWin.issuedDate,
          issuedAt,
          cycleWin.dueDate,
          dueAt,
          now,
          now
        );
    }, /FOREIGN KEY/i);

    // Inserção válida de ciclo
    rawDb
      .prepare(
        `INSERT INTO kiosk_billing_cycles (
          id, kiosk_id, cycle_key, billing_frequency, period_start_date, period_end_date,
          period_start_ms, period_end_ms, issued_date, issued_at, due_date, due_at,
          sales_count, products_subtotal, tips_excluded_total, commission_percentage,
          gross_commission_due, already_split_amount, net_commission_due, paid_amount, remaining_amount,
          status, settlement_mode, created_at, updated_at
        ) VALUES (?, ?, ?, 'quinzenal', ?, ?, ?, ?, ?, ?, ?, ?, 1, 100, 10, 3.5, 3.5, 0, 3.5, 0, 3.5, 'emitido', 'fatura_manual', ?, ?)`
      )
      .run(
        'cyc_sqlite_1',
        kioskCustom.id,
        cycleWin.cycleKey,
        cycleWin.periodStartDate,
        cycleWin.periodEndDate,
        cycleWin.periodStartMs,
        cycleWin.periodEndMs,
        cycleWin.issuedDate,
        issuedAt,
        cycleWin.dueDate,
        dueAt,
        now,
        now
      );

    // Idempotência: ciclo duplicado para mesmo quiosque e chave falha com UNIQUE
    assert.throws(() => {
      rawDb
        .prepare(
          `INSERT INTO kiosk_billing_cycles (
            id, kiosk_id, cycle_key, billing_frequency, period_start_date, period_end_date,
            period_start_ms, period_end_ms, issued_date, issued_at, due_date, due_at,
            sales_count, products_subtotal, tips_excluded_total, commission_percentage,
            gross_commission_due, already_split_amount, net_commission_due, paid_amount, remaining_amount,
            status, settlement_mode, created_at, updated_at
          ) VALUES (?, ?, ?, 'quinzenal', ?, ?, ?, ?, ?, ?, ?, ?, 1, 100, 10, 3.5, 3.5, 0, 3.5, 0, 3.5, 'emitido', 'fatura_manual', ?, ?)`
        )
        .run(
          'cyc_sqlite_dup',
          kioskCustom.id,
          cycleWin.cycleKey,
          cycleWin.periodStartDate,
          cycleWin.periodEndDate,
          cycleWin.periodStartMs,
          cycleWin.periodEndMs,
          cycleWin.issuedDate,
          issuedAt,
          cycleWin.dueDate,
          dueAt,
          now,
          now
        );
    }, /UNIQUE/i);

    // Vincula daily_closings ao ciclo válido e testa rejeição de ciclo inválido
    rawDb.prepare('UPDATE daily_closings SET billing_cycle_id = ? WHERE id = ?').run('cyc_sqlite_1', closingsCustom[0].id);
    assert.throws(() => {
      rawDb.prepare('UPDATE daily_closings SET billing_cycle_id = ? WHERE id = ?').run('cyc_inexistente', closingsCustom[0].id);
    }, /FOREIGN KEY/i);

    // Pagamento com valor <= 0 é rejeitado por CHECK
    assert.throws(() => {
      rawDb
        .prepare(
          `INSERT INTO kiosk_billing_payments (id, cycle_id, kiosk_id, idempotency_key, amount, payment_method, status, paid_at, created_at)
           VALUES ('pay_zero', 'cyc_sqlite_1', ?, 'idem_zero', 0, 'pix', 'confirmado', ?, ?)`
        )
        .run(kioskCustom.id, now, now);
    }, /CHECK/i);

    // Pagamento válido + rejeição de idempotency_key duplicada
    rawDb
      .prepare(
        `INSERT INTO kiosk_billing_payments (id, cycle_id, kiosk_id, idempotency_key, amount, payment_method, payment_reference, status, paid_at, created_at)
         VALUES ('pay_1', 'cyc_sqlite_1', ?, 'idem_pay_1', 3.50, 'pix', 'TXID-001', 'confirmado', ?, ?)`
      )
      .run(kioskCustom.id, now, now);

    assert.throws(() => {
      rawDb
        .prepare(
          `INSERT INTO kiosk_billing_payments (id, cycle_id, kiosk_id, idempotency_key, amount, payment_method, status, paid_at, created_at)
           VALUES ('pay_2', 'cyc_sqlite_1', ?, 'idem_pay_1', 3.50, 'pix', 'confirmado', ?, ?)`
        )
        .run(kioskCustom.id, now, now);
    }, /UNIQUE/i);

    // Aviso válido + rejeição de dedup_key duplicada
    rawDb
      .prepare(
        `INSERT INTO kiosk_billing_notices (id, cycle_id, kiosk_id, notice_type, channel, delivery_status, dedup_key, title, message, created_at)
         VALUES ('not_1', 'cyc_sqlite_1', ?, 'emissao', 'in_app', 'enviado', 'cyc_sqlite_1:emissao:in_app', 'Demonstrativo emitido', 'Vencimento em 5 dias', ?)`
      )
      .run(kioskCustom.id, now);

    assert.throws(() => {
      rawDb
        .prepare(
          `INSERT INTO kiosk_billing_notices (id, cycle_id, kiosk_id, notice_type, channel, delivery_status, dedup_key, title, message, created_at)
           VALUES ('not_2', 'cyc_sqlite_1', ?, 'emissao', 'in_app', 'enviado', 'cyc_sqlite_1:emissao:in_app', 'Duplicado', 'Duplicado', ?)`
        )
        .run(kioskCustom.id, now);
    }, /UNIQUE/i);

    // ON DELETE RESTRICT impede apagar ciclo com pagamento ou quiosque com ciclo
    assert.throws(() => {
      rawDb.prepare('DELETE FROM kiosk_billing_cycles WHERE id = ?').run('cyc_sqlite_1');
    }, /FOREIGN KEY/i);
    assert.throws(() => {
      rawDb.prepare('DELETE FROM kiosks WHERE id = ?').run(kioskCustom.id);
    }, /FOREIGN KEY/i);

    rawDb.close();

    // Reabre SqliteOperationsStorage para validar:
    // (a) backfill do quiosque de 120 dias sem mudança automática para 'mensal'
    // (b) summary do kioskDefault zerado após estorno
    // (c) createKiosk (ON CONFLICT DO UPDATE) preserva FKs e campos de cobrança
    storageReopened = new SqliteOperationsStorage(dbPath);
    const summaryRefunded = await storageReopened.getDailyClosingSummary(kioskDefault.id);
    assert.equal(summaryRefunded.daySalesCount, 0, 'Venda estornada não deve entrar no summary diário');
    assert.equal(summaryRefunded.daySalesSubtotal, 0);
    assert.equal(summaryRefunded.dayCommissionDue, 0);

    await storageReopened.createKiosk({ ...kioskCustom, name: 'Quiosque Custom Atualizado' });
    await storageReopened.close();

    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    const legacyRow = inspectDb
      .prepare('SELECT billing_frequency, billing_started_at, billing_status, monthly_billing_eligible_at, settlement_mode FROM kiosks WHERE id = ?')
      .get(kioskDefault.id) as any;
    assert.equal(legacyRow.billing_frequency, 'quinzenal', 'Mesmo após 90+ dias, billing_frequency NÃO muda automaticamente');
    assert.equal(legacyRow.billing_started_at, created120DaysAgo);
    assert.equal(legacyRow.monthly_billing_eligible_at, created120DaysAgo + MONTHLY_BILLING_EVALUATION_MS);
    assert.equal(legacyRow.billing_status, 'regular');
    assert.equal(legacyRow.settlement_mode, 'fatura_manual');
    inspectDb.close();

    console.log('   ✅ SQLite isolado: todos os cenários da Etapa A aprovados!');
  } finally {
    if (storage) {
      try {
        await storage.close();
      } catch {}
    }
    if (storageReopened) {
      try {
        await storageReopened.close();
      } catch {}
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function testPostgresIsolated() {
  console.log('3. Testando Etapa A em PostgreSQL (PGlite) temporário isolado...');
  const pgHandle = await createIsolatedTempPostgresPool();

  try {
    // 3.1 Aplica todas as migrações incluindo 012_platform_commission_billing.sql
    const migResult = await runPendingMigrations(pgHandle.pool);
    assert.ok(
      migResult.applied.includes('012_platform_commission_billing'),
      'Migração 012 deve ser aplicada pelo migrador'
    );

    // 3.2 Testa idempotência absoluta reexecutando o SQL da 012 uma segunda vez diretamente
    const sql012 = fs.readFileSync(
      path.join(PROJECT_ROOT, 'src/db/migrations/012_platform_commission_billing.sql'),
      'utf-8'
    );
    await pgHandle.pool.query(sql012);

    const storage = new PostgresOperationsStorage(pgHandle.pool);

    const kioskDefault = makeTestKiosk('pg-kiosk-default', 2.0);
    const kioskCustom = makeTestKiosk('pg-kiosk-custom', 3.5);
    await storage.createKiosk(kioskDefault);
    await storage.createKiosk(kioskCustom);

    // 3.3 Revalidação de pedidos e recálculo de subtotal no momento da finalização (3.5%, excluindo 10% e negado/cancelado)
    const itemA = await storage.addMenuItem(kioskCustom.id, {
      name: 'Moqueca',
      category: 'Porções & Petiscos',
      price: 100.0,
      inStock: true,
      stockQuantity: 10,
    });
    const itemB = await storage.addMenuItem(kioskCustom.id, {
      name: 'Bolinho',
      category: 'Porções & Petiscos',
      price: 50.0,
      inStock: true,
      stockQuantity: 10,
    });
    const itemC = await storage.addMenuItem(kioskCustom.id, {
      name: 'Suco',
      category: 'Bebidas',
      price: 40.0,
      inStock: true,
      stockQuantity: 10,
    });

    await storage.openComandaAtomic({
      kioskId: kioskCustom.id,
      umbrellaNumber: 1,
      customerName: 'Cliente PG',
      customerPhone: '21955551111',
      securityCode: '2222',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 500,
    });

    const ordA = await storage.placeOrder({
      kioskId: kioskCustom.id,
      umbrellaNumber: 1,
      menuItemId: itemA.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });
    const ordB = await storage.placeOrder({
      kioskId: kioskCustom.id,
      umbrellaNumber: 1,
      menuItemId: itemB.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });
    const ordC = await storage.placeOrder({
      kioskId: kioskCustom.id,
      umbrellaNumber: 1,
      menuItemId: itemC.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });

    await storage.updateOrderStatus({ kioskId: kioskCustom.id, orderId: ordA.order.id, newStatus: 'Pronto para entrega' });
    await storage.confirmOrderReceipt({
      kioskId: kioskCustom.id,
      orderId: ordA.order.id,
      umbrellaNumber: 1,
      pin: ordA.order.deliveryPin!,
    });
    await storage.updateOrderStatus({
      kioskId: kioskCustom.id,
      orderId: ordB.order.id,
      newStatus: 'Negado · Produto Acabou',
      deniedReason: 'Faltou ingrediente',
    });
    await pgHandle.pool.query("UPDATE orders SET status = 'Cancelado' WHERE id = $1", [ordC.order.id]);

    const billReq = await storage.requestBillClosing({
      kioskId: kioskCustom.id,
      umbrellaNumber: 1,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    assert.equal(billReq.billClosing?.subtotal, 100);

    // Simula snapshot defasado para garantir que finalizeBillClosing recalcula no PG
    await pgHandle.pool.query(
      'UPDATE umbrellas SET bill_closing = $1 WHERE kiosk_id = $2 AND umbrella_number = 1',
      [
        JSON.stringify({
          ...(billReq.billClosing || {}),
          subtotal: 190,
          tipAmount: 19,
          totalAmount: 209,
        }),
        kioskCustom.id,
      ]
    );

    const fin = await storage.finalizeBillClosing({
      kioskId: kioskCustom.id,
      umbrellaNumber: 1,
      paymentEntries: [{ modality: 'pix', amount: 110.0 }],
      posAmountReceived: 110.0,
      posDifference: 0,
      closedByAttendantId: 'att_pg_1',
      closedByAttendantName: 'Atendente PG',
    });
    assert.equal(fin.alreadyFinalized, false);

    const receiptPg = await storage.getLatestClosedReceipt({
      kioskId: kioskCustom.id,
      umbrellaNumber: 1,
      phoneHash: crypto.createHash('sha256').update('21955551111').digest('hex'),
    });
    assert.ok(receiptPg);
    assert.equal(receiptPg.subtotal, 100);
    assert.equal(receiptPg.tipAmount, 10);
    assert.equal(receiptPg.totalAmount, 110);

    const summaryPg = await storage.getDailyClosingSummary(kioskCustom.id);
    assert.equal(summaryPg.commissionPercentage, 3.5);
    assert.equal(summaryPg.daySalesSubtotal, 100);
    assert.equal(summaryPg.dayTipsCollected, 10);
    assert.equal(summaryPg.dayCommissionDue, 3.5);

    const cashClosePg = await storage.recordDailyCashClosing({
      kioskId: kioskCustom.id,
      closedByOperatorId: 'op_pg_1',
      closedByOperatorName: 'Gestor PG',
      closedByRole: 'proprietario',
    });
    assert.equal(cashClosePg.closing.commissionPercentage, 3.5);
    assert.equal(cashClosePg.closing.commissionDue, 3.5);

    // 3.4 Paridade exata de centavos em 2.0% (R$ 33,33 -> R$ 0,67) + exclusão de estorno
    const itemCent = await storage.addMenuItem(kioskDefault.id, {
      name: 'Drink PG',
      category: 'Bebidas',
      price: 33.33,
      inStock: true,
      stockQuantity: 10,
    });
    await storage.openComandaAtomic({
      kioskId: kioskDefault.id,
      umbrellaNumber: 2,
      customerName: 'Cliente Cent PG',
      customerPhone: '21944442222',
      securityCode: '3333',
      peopleCount: 1,
      limitMode: 'total',
      spendingLimit: 200,
    });
    const ordCentPg = await storage.placeOrder({
      kioskId: kioskDefault.id,
      umbrellaNumber: 2,
      menuItemId: itemCent.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });
    await storage.updateOrderStatus({
      kioskId: kioskDefault.id,
      orderId: ordCentPg.order.id,
      newStatus: 'Pronto para entrega',
    });
    await storage.confirmOrderReceipt({
      kioskId: kioskDefault.id,
      orderId: ordCentPg.order.id,
      umbrellaNumber: 2,
      pin: ordCentPg.order.deliveryPin!,
    });
    await storage.requestBillClosing({
      kioskId: kioskDefault.id,
      umbrellaNumber: 2,
      peopleCount: 1,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    await storage.finalizeBillClosing({
      kioskId: kioskDefault.id,
      umbrellaNumber: 2,
      paymentEntries: [{ modality: 'credito', amount: 36.66 }],
      posAmountReceived: 36.66,
    });

    const summaryPgDefault = await storage.getDailyClosingSummary(kioskDefault.id);
    assert.equal(summaryPgDefault.commissionPercentage, 2.0);
    assert.equal(summaryPgDefault.dayCommissionDue, 0.67);

    // Estorna e confirma exclusão imediata
    await pgHandle.pool.query(
      "UPDATE daily_closings SET payment_status = 'estornado', refunded_at = $1, refund_reason = 'Estorno PG' WHERE kiosk_id = $2",
      [Date.now(), kioskDefault.id]
    );
    const summaryPgRefunded = await storage.getDailyClosingSummary(kioskDefault.id);
    assert.equal(summaryPgRefunded.daySalesCount, 0);
    assert.equal(summaryPgRefunded.dayCommissionDue, 0);

    // 3.5 Backfill 012 para quiosque > 90 dias sem mudança automática para mensal
    const created120DaysAgo = Date.now() - 120 * 24 * 60 * 60 * 1000;
    await pgHandle.pool.query(
      'UPDATE kiosks SET created_at = $1, billing_started_at = NULL, monthly_billing_eligible_at = NULL WHERE id = $2',
      [created120DaysAgo, kioskDefault.id]
    );
    await pgHandle.pool.query(sql012);
    const kioskPgRow = (
      await pgHandle.pool.query(
        'SELECT billing_frequency, billing_started_at, billing_status, monthly_billing_eligible_at, settlement_mode FROM kiosks WHERE id = $1',
        [kioskDefault.id]
      )
    ).rows[0];
    assert.equal(kioskPgRow.billing_frequency, 'quinzenal');
    assert.equal(Number(kioskPgRow.billing_started_at), created120DaysAgo);
    assert.equal(Number(kioskPgRow.monthly_billing_eligible_at), created120DaysAgo + MONTHLY_BILLING_EVALUATION_MS);
    assert.equal(kioskPgRow.billing_status, 'regular');
    assert.equal(kioskPgRow.settlement_mode, 'fatura_manual');

    // 3.6 Integridade referencial, unicidade e CHECK constraints no PostgreSQL
    const now = Date.now();
    const cycleWin = resolveCalendarBiweeklyCycle('2026-11-10');
    const issuedAt = Date.parse(`${cycleWin.issuedDate}T00:00:00.000-03:00`);
    const dueAt = Date.parse(`${cycleWin.dueDate}T23:59:59.999-03:00`);

    await assert.rejects(async () => {
      await pgHandle.pool.query(
        `INSERT INTO kiosk_billing_cycles (
          id, kiosk_id, cycle_key, billing_frequency, period_start_date, period_end_date,
          period_start_ms, period_end_ms, issued_date, issued_at, due_date, due_at,
          sales_count, products_subtotal, tips_excluded_total, commission_percentage,
          gross_commission_due, already_split_amount, net_commission_due, paid_amount, remaining_amount,
          status, settlement_mode, created_at, updated_at
        ) VALUES ($1, $2, $3, 'quinzenal', $4, $5, $6, $7, $8, $9, $10, $11, 1, 100.00, 10.00, 3.50, 3.50, 0.00, 3.50, 0.00, 3.50, 'emitido', 'fatura_manual', $12, $13)`,
        [
          'cyc_pg_fk_fail',
          'kiosk-inexistente',
          cycleWin.cycleKey,
          cycleWin.periodStartDate,
          cycleWin.periodEndDate,
          cycleWin.periodStartMs,
          cycleWin.periodEndMs,
          cycleWin.issuedDate,
          issuedAt,
          cycleWin.dueDate,
          dueAt,
          now,
          now,
        ]
      );
    });

    await pgHandle.pool.query(
      `INSERT INTO kiosk_billing_cycles (
        id, kiosk_id, cycle_key, billing_frequency, period_start_date, period_end_date,
        period_start_ms, period_end_ms, issued_date, issued_at, due_date, due_at,
        sales_count, products_subtotal, tips_excluded_total, commission_percentage,
        gross_commission_due, already_split_amount, net_commission_due, paid_amount, remaining_amount,
        status, settlement_mode, created_at, updated_at
      ) VALUES ($1, $2, $3, 'quinzenal', $4, $5, $6, $7, $8, $9, $10, $11, 1, 100.00, 10.00, 3.50, 3.50, 0.00, 3.50, 0.00, 3.50, 'emitido', 'fatura_manual', $12, $13)`,
      [
        'cyc_pg_1',
        kioskCustom.id,
        cycleWin.cycleKey,
        cycleWin.periodStartDate,
        cycleWin.periodEndDate,
        cycleWin.periodStartMs,
        cycleWin.periodEndMs,
        cycleWin.issuedDate,
        issuedAt,
        cycleWin.dueDate,
        dueAt,
        now,
        now,
      ]
    );

    // Duplicidade de ciclo bloqueada
    await assert.rejects(async () => {
      await pgHandle.pool.query(
        `INSERT INTO kiosk_billing_cycles (
          id, kiosk_id, cycle_key, billing_frequency, period_start_date, period_end_date,
          period_start_ms, period_end_ms, issued_date, issued_at, due_date, due_at,
          sales_count, products_subtotal, tips_excluded_total, commission_percentage,
          gross_commission_due, already_split_amount, net_commission_due, paid_amount, remaining_amount,
          status, settlement_mode, created_at, updated_at
        ) VALUES ($1, $2, $3, 'quinzenal', $4, $5, $6, $7, $8, $9, $10, $11, 1, 100.00, 10.00, 3.50, 3.50, 0.00, 3.50, 0.00, 3.50, 'emitido', 'fatura_manual', $12, $13)`,
        [
          'cyc_pg_dup',
          kioskCustom.id,
          cycleWin.cycleKey,
          cycleWin.periodStartDate,
          cycleWin.periodEndDate,
          cycleWin.periodStartMs,
          cycleWin.periodEndMs,
          cycleWin.issuedDate,
          issuedAt,
          cycleWin.dueDate,
          dueAt,
          now,
          now,
        ]
      );
    });

    // Vínculo daily_closings -> kiosk_billing_cycles + FK
    await pgHandle.pool.query(
      'UPDATE daily_closings SET billing_cycle_id = $1 WHERE kiosk_id = $2',
      ['cyc_pg_1', kioskCustom.id]
    );
    await assert.rejects(async () => {
      await pgHandle.pool.query(
        'UPDATE daily_closings SET billing_cycle_id = $1 WHERE kiosk_id = $2',
        ['cyc_inexistente', kioskCustom.id]
      );
    });

    // Pagamento válido + idempotência + CHECK amount > 0
    await assert.rejects(async () => {
      await pgHandle.pool.query(
        `INSERT INTO kiosk_billing_payments (id, cycle_id, kiosk_id, idempotency_key, amount, payment_method, status, paid_at, created_at)
         VALUES ('pay_pg_bad', 'cyc_pg_1', $1, 'idem_bad', -10.00, 'pix', 'confirmado', $2, $3)`,
        [kioskCustom.id, now, now]
      );
    });

    await pgHandle.pool.query(
      `INSERT INTO kiosk_billing_payments (id, cycle_id, kiosk_id, idempotency_key, amount, payment_method, payment_reference, status, paid_at, created_at)
       VALUES ('pay_pg_1', 'cyc_pg_1', $1, 'idem_pg_1', 3.50, 'pix', 'TX-PG-1', 'confirmado', $2, $3)`,
      [kioskCustom.id, now, now]
    );

    await assert.rejects(async () => {
      await pgHandle.pool.query(
        `INSERT INTO kiosk_billing_payments (id, cycle_id, kiosk_id, idempotency_key, amount, payment_method, status, paid_at, created_at)
         VALUES ('pay_pg_dup', 'cyc_pg_1', $1, 'idem_pg_1', 3.50, 'pix', 'confirmado', $2, $3)`,
        [kioskCustom.id, now, now]
      );
    });

    // Aviso válido + dedup_key UNIQUE
    await pgHandle.pool.query(
      `INSERT INTO kiosk_billing_notices (id, cycle_id, kiosk_id, notice_type, channel, delivery_status, dedup_key, title, message, created_at)
       VALUES ('not_pg_1', 'cyc_pg_1', $1, 'emissao', 'in_app', 'enviado', 'cyc_pg_1:emissao:in_app', 'Demonstrativo emitido', 'Vencimento em 5 dias', $2)`,
      [kioskCustom.id, now]
    );

    await assert.rejects(async () => {
      await pgHandle.pool.query(
        `INSERT INTO kiosk_billing_notices (id, cycle_id, kiosk_id, notice_type, channel, delivery_status, dedup_key, title, message, created_at)
         VALUES ('not_pg_dup', 'cyc_pg_1', $1, 'emissao', 'in_app', 'enviado', 'cyc_pg_1:emissao:in_app', 'Dup', 'Dup', $2)`,
        [kioskCustom.id, now]
      );
    });

    // ON DELETE RESTRICT protege ciclo com pagamento e quiosque com ciclo
    await assert.rejects(async () => {
      await pgHandle.pool.query('DELETE FROM kiosk_billing_cycles WHERE id = $1', ['cyc_pg_1']);
    });
    await assert.rejects(async () => {
      await pgHandle.pool.query('DELETE FROM kiosks WHERE id = $1', [kioskCustom.id]);
    });

    // Ciclo sem pagamento ao ser apagado dispara CASCADE nos avisos e SET NULL em daily_closings
    const cycleWin2 = resolveCalendarBiweeklyCycle('2026-11-20');
    await pgHandle.pool.query(
      `INSERT INTO kiosk_billing_cycles (
        id, kiosk_id, cycle_key, billing_frequency, period_start_date, period_end_date,
        period_start_ms, period_end_ms, issued_date, issued_at, due_date, due_at,
        sales_count, products_subtotal, tips_excluded_total, commission_percentage,
        gross_commission_due, already_split_amount, net_commission_due, paid_amount, remaining_amount,
        status, settlement_mode, created_at, updated_at
      ) VALUES ($1, $2, $3, 'quinzenal', $4, $5, $6, $7, $8, $9, $10, $11, 0, 0.00, 0.00, 2.00, 0.00, 0.00, 0.00, 0.00, 0.00, 'sem_movimento', 'fatura_manual', $12, $13)`,
      [
        'cyc_pg_deletable',
        kioskDefault.id,
        cycleWin2.cycleKey,
        cycleWin2.periodStartDate,
        cycleWin2.periodEndDate,
        cycleWin2.periodStartMs,
        cycleWin2.periodEndMs,
        cycleWin2.issuedDate,
        Date.parse(`${cycleWin2.issuedDate}T00:00:00.000-03:00`),
        cycleWin2.dueDate,
        Date.parse(`${cycleWin2.dueDate}T23:59:59.999-03:00`),
        now,
        now,
      ]
    );
    await pgHandle.pool.query(
      `INSERT INTO kiosk_billing_notices (id, cycle_id, kiosk_id, notice_type, channel, delivery_status, dedup_key, title, message, created_at)
       VALUES ('not_pg_cascade', 'cyc_pg_deletable', $1, 'emissao', 'in_app', 'enviado', 'cyc_pg_deletable:emissao:in_app', 'Sem movimento', 'Zero', $2)`,
      [kioskDefault.id, now]
    );
    await pgHandle.pool.query(
      'UPDATE daily_closings SET billing_cycle_id = $1 WHERE kiosk_id = $2',
      ['cyc_pg_deletable', kioskDefault.id]
    );
    await pgHandle.pool.query('DELETE FROM kiosk_billing_cycles WHERE id = $1', ['cyc_pg_deletable']);

    const cascadeNotice = (
      await pgHandle.pool.query("SELECT id FROM kiosk_billing_notices WHERE id = 'not_pg_cascade'")
    ).rows;
    assert.equal(cascadeNotice.length, 0, 'ON DELETE CASCADE remove avisos do ciclo removido');

    const unlinkedClosing = (
      await pgHandle.pool.query('SELECT billing_cycle_id FROM daily_closings WHERE kiosk_id = $1', [kioskDefault.id])
    ).rows[0];
    assert.equal(unlinkedClosing.billing_cycle_id, null, 'ON DELETE SET NULL limpa billing_cycle_id em daily_closings');

    console.log('   ✅ PostgreSQL (PGlite) isolado: todos os cenários da Etapa A aprovados!');
  } finally {
    await pgHandle.cleanup();
  }
}

async function main() {
  const officialOpsPath = path.join(PROJECT_ROOT, '.data/praiapay_operations.sqlite');
  const officialVerifPath = path.join(PROJECT_ROOT, '.data/praiapay_verification.sqlite');

  const opsHashBefore = sha256File(officialOpsPath);
  const verifHashBefore = sha256File(officialVerifPath);

  console.log('=== INICIANDO SUÍTE DE TESTES ISOLADOS — ETAPA A (COBRANÇA DA COMISSÃO) ===');

  testPureFinancialAndCalendarRules();
  await testSqliteIsolated();
  await testPostgresIsolated();

  const opsHashAfter = sha256File(officialOpsPath);
  const verifHashAfter = sha256File(officialVerifPath);

  assert.equal(opsHashAfter, opsHashBefore, 'Banco oficial praiapay_operations.sqlite NÃO pode ser alterado!');
  assert.equal(verifHashAfter, verifHashBefore, 'Banco oficial praiapay_verification.sqlite NÃO pode ser alterado!');

  console.log('4. Integridade dos bancos oficiais confirmada (SHA-256 idêntico antes e depois).');
  console.log('=== TODOS OS TESTES DA ETAPA A FORAM APROVADOS COM SUCESSO ===');
}

main().catch((err) => {
  console.error('❌ Falha nos testes da Etapa A:', err);
  process.exit(1);
});
