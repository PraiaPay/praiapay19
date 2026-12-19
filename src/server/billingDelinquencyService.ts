/**
 * PRAIAPAY — Serviço de Suspensão Seletiva por Inadimplência, Quitação e Modo Financeiro (Etapa C)
 *
 * Responsabilidades:
 * 1. Identificar quiosques elegíveis à suspensão após 15 dias corridos de atraso do vencimento (`due_date`).
 * 2. Executar suspensão operacional seletiva e idempotente mantendo trilha imutável de auditoria.
 * 3. Registrar quitações/pagamentos parciais ou integrais de ciclos e disparar reativação automática
 *    quando todos os débitos vencidos há >= 15 dias forem regularizados.
 * 4. Fornecer visão consolidada e exportação segura (JSON e CSV) para o modo de acesso financeiro
 *    disponível ao proprietário e gerente durante a suspensão por inadimplência.
 *
 * Restrições respeitadas:
 * - Não envia e-mails nem dispara notificações.
 * - Não altera ou apaga registros históricos financeiros.
 */

import type {
  BillingCycleStatus,
  DelinquentKioskEligibility,
  EvaluateReactivateKioskParams,
  IOperationsStorage,
  KioskBillingCycleRecord,
  KioskBillingPaymentRecord,
  KioskBillingStatus,
  KioskClosedReceiptHistoryItem,
  KioskSalesHistoryItem,
  DailyCashClosingEntry,
  ReactivateKioskDelinquencyOutcome,
  RecordBillingPaymentOutcome,
  RecordBillingPaymentParams,
  SuspendKioskDelinquencyOutcome,
} from './storage/IOperationsStorage.js';
import {
  DEFAULT_DELINQUENCY_SUSPENSION_DAYS,
  escapeCsvCell,
  formatPosPaymentBreakdown,
  fromCents,
  toCents,
} from './utils/financialMath.js';
import { getBrazilDateStr } from '../utils/brazilTime.js';

export interface EvaluateDelinquencyParams {
  kioskId?: string;
  asOfDate?: string;
  asOfMs?: number;
  suspensionDays?: number;
  performedByAdminId?: string;
  performedByAdminName?: string;
  performedByAdminEmail?: string;
  justification?: string;
  skipStatusRefresh?: boolean;
}

export interface EvaluateDelinquencyResult {
  asOfDate: string;
  suspensionDays: number;
  eligibleKiosksCount: number;
  suspendedCount: number;
  alreadySuspendedCount: number;
  outcomes: SuspendKioskDelinquencyOutcome[];
}

export interface KioskFinancialOverview {
  generatedAt: number;
  kiosk: {
    id: string;
    code: string;
    name: string;
    operationalStatus: string;
    billingStatus: KioskBillingStatus;
    suspensionReason: string | null;
    suspendedAt: number | null;
    commissionPercentage: number;
    billingFrequency: string;
    settlementMode: string;
  };
  summary: {
    totalCycles: number;
    openOrIssuedCycles: number;
    overdueCycles: number;
    delinquentCycles: number;
    paidCycles: number;
    totalNetCommissionDue: number;
    totalPaidAmount: number;
    totalRemainingBalance: number;
    totalOverdueBalance: number;
    totalSalesCount: number;
    totalSalesSubtotal: number;
    totalTipsExcluded: number;
    totalConfirmedPaymentsCount: number;
    totalConfirmedPaymentsAmount: number;
  };
  cycles: KioskBillingCycleRecord[];
  payments: KioskBillingPaymentRecord[];
  sales: KioskSalesHistoryItem[];
  closedReceipts: KioskClosedReceiptHistoryItem[];
  dailyCashClosings: DailyCashClosingEntry[];
}

export interface KioskFinancialExportResult {
  format: 'json' | 'csv';
  filename: string;
  contentType: string;
  overview: KioskFinancialOverview;
  csvContent?: string;
}

/**
 * Lista os quiosques com ciclos vencidos há >= 15 dias corridos e saldo devedor > 0.
 */
export async function findKiosksEligibleForSuspension(
  storage: IOperationsStorage,
  params?: {
    kioskId?: string;
    asOfDate?: string;
    asOfMs?: number;
    suspensionDays?: number;
  }
): Promise<DelinquentKioskEligibility[]> {
  return storage.findDelinquentKiosksEligibleForSuspension(params);
}

/**
 * Avalia e suspende operacionalmente os quiosques inadimplentes (>= 15 dias após vencimento).
 * Idempotente: não regrava auditoria duplicada se o quiosque já estiver suspenso por inadimplência.
 */
export async function evaluateAndSuspendDelinquentKiosks(
  storage: IOperationsStorage,
  params: EvaluateDelinquencyParams = {}
): Promise<EvaluateDelinquencyResult> {
  const nowMs = params.asOfMs ?? Date.now();
  const asOfDate = params.asOfDate?.trim() || getBrazilDateStr(nowMs);
  const suspensionDays = Math.max(
    1,
    Math.floor(params.suspensionDays ?? DEFAULT_DELINQUENCY_SUSPENSION_DAYS)
  );

  if (!params.skipStatusRefresh) {
    await storage.recalculateBillingCycleStatusesAtomic({
      kioskId: params.kioskId,
      asOfDate,
      asOfMs: nowMs,
      syncKioskBillingStatus: true,
    });
  }

  const eligible = await storage.findDelinquentKiosksEligibleForSuspension({
    kioskId: params.kioskId,
    asOfDate,
    asOfMs: nowMs,
    suspensionDays,
  });

  const outcomes: SuspendKioskDelinquencyOutcome[] = [];
  let suspendedCount = 0;
  let alreadySuspendedCount = 0;

  for (const item of eligible) {
    const outcome = await storage.suspendKioskForDelinquencyAtomic({
      kioskId: item.kioskId,
      asOfDate,
      asOfMs: nowMs,
      suspensionDays,
      performedByAdminId: params.performedByAdminId,
      performedByAdminName: params.performedByAdminName,
      performedByAdminEmail: params.performedByAdminEmail,
      justification: params.justification,
    });

    if (outcome.alreadySuspended) {
      alreadySuspendedCount += 1;
    } else if (outcome.suspended) {
      suspendedCount += 1;
    }
    outcomes.push(outcome);
  }

  return {
    asOfDate,
    suspensionDays,
    eligibleKiosksCount: eligible.length,
    suspendedCount,
    alreadySuspendedCount,
    outcomes,
  };
}

/**
 * Registra pagamento (parcial ou integral) de um demonstrativo e executa
 * automaticamente a reativação do quiosque caso nenhum débito >= 15 dias permaneça em aberto.
 */
export async function recordBillingPaymentAndRegularize(
  storage: IOperationsStorage,
  params: RecordBillingPaymentParams
): Promise<RecordBillingPaymentOutcome> {
  return storage.recordBillingPaymentAtomic(params);
}

/**
 * Reavalia se todos os débitos vencidos >= 15 dias foram regularizados e reativa o quiosque automaticamente.
 */
export async function evaluateAndReactivateKioskIfRegularized(
  storage: IOperationsStorage,
  params: EvaluateReactivateKioskParams
): Promise<ReactivateKioskDelinquencyOutcome> {
  return storage.evaluateAndReactivateKioskIfRegularizedAtomic(params);
}

/**
 * Consolida a visão financeira completa de um quiosque para o Modo de Acesso Financeiro
 * (demonstrativos, histórico de vendas/comandas, pagamentos e fechamentos de caixa).
 */
export async function getKioskFinancialOverview(
  storage: IOperationsStorage,
  params: {
    kioskId: string;
    startDate?: string;
    endDate?: string;
    cycleStatus?: BillingCycleStatus;
    limit?: number;
  }
): Promise<KioskFinancialOverview> {
  const cleanKioskId = String(params.kioskId || '').trim();
  if (!cleanKioskId) {
    throw new Error('kioskId é obrigatório para consultar o extrato financeiro.');
  }

  const [kiosk, billingMeta, allCycles, allPayments, history] = await Promise.all([
    storage.getKiosk(cleanKioskId),
    storage.getKioskBillingMetadata ? storage.getKioskBillingMetadata(cleanKioskId) : Promise.resolve(null),
    storage.getBillingCycles({
      kioskId: cleanKioskId,
      status: params.cycleStatus,
      limit: params.limit ?? 200,
    }),
    storage.getBillingPayments({
      kioskId: cleanKioskId,
      limit: params.limit ?? 300,
    }),
    storage.getKioskFinancialHistory(cleanKioskId, {
      startDate: params.startDate,
      endDate: params.endDate,
      limit: params.limit ?? 300,
    }),
  ]);

  if (!kiosk) {
    throw new Error('Quiosque não encontrado.');
  }

  const startDate = params.startDate?.trim();
  const endDate = params.endDate?.trim();

  const cycles = allCycles.filter((c) => {
    if (startDate && c.periodEndDate < startDate) return false;
    if (endDate && c.periodStartDate > endDate) return false;
    return true;
  });

  const payments = allPayments.filter((p) => {
    const pDate = getBrazilDateStr(p.paidAt);
    if (startDate && pDate < startDate) return false;
    if (endDate && pDate > endDate) return false;
    return true;
  });

  const closedReceipts = history.closedReceipts.filter((r) => {
    const rDate = getBrazilDateStr(r.finalizedAt);
    if (startDate && rDate < startDate) return false;
    if (endDate && rDate > endDate) return false;
    return true;
  });

  const dailyCashClosings = history.dailyCashClosings.filter((d) => {
    if (startDate && d.closingDate < startDate) return false;
    if (endDate && d.closingDate > endDate) return false;
    return true;
  });

  let openOrIssuedCycles = 0;
  let overdueCycles = 0;
  let delinquentCycles = 0;
  let paidCycles = 0;
  let totalNetCommissionCents = 0;
  let totalPaidCents = 0;
  let totalRemainingCents = 0;
  let totalOverdueCents = 0;

  for (const c of cycles) {
    if (c.status === 'cancelado') continue;
    if (c.status === 'aberto' || c.status === 'emitido' || c.status === 'parcialmente_pago') {
      openOrIssuedCycles += 1;
    }
    if (c.status === 'vencido') overdueCycles += 1;
    if (c.status === 'inadimplente_suspenso') delinquentCycles += 1;
    if (c.status === 'pago') paidCycles += 1;

    totalNetCommissionCents += toCents(c.netCommissionDue);
    totalPaidCents += toCents(c.paidAmount);
    totalRemainingCents += toCents(c.remainingAmount);
    if (c.status === 'vencido' || c.status === 'inadimplente_suspenso') {
      totalOverdueCents += toCents(c.remainingAmount);
    }
  }

  let totalSalesSubtotalCents = 0;
  let totalTipsExcludedCents = 0;
  for (const s of history.sales) {
    if (s.paymentStatus === 'pago') {
      totalSalesSubtotalCents += toCents(s.daySalesSubtotal);
      totalTipsExcludedCents += toCents(s.dayTipsCollected);
    }
  }

  let totalConfirmedPaymentsCount = 0;
  let totalConfirmedPaymentsCents = 0;
  for (const p of payments) {
    if (p.status === 'confirmado') {
      totalConfirmedPaymentsCount += 1;
      totalConfirmedPaymentsCents += toCents(p.amount);
    }
  }

  return {
    generatedAt: Date.now(),
    kiosk: {
      id: kiosk.id,
      code: kiosk.code,
      name: kiosk.name,
      operationalStatus: kiosk.status || 'ativo',
      billingStatus: (kiosk.billingStatus || billingMeta?.billingStatus || 'regular') as KioskBillingStatus,
      suspensionReason: kiosk.suspensionReason || null,
      suspendedAt: kiosk.suspendedAt ?? null,
      commissionPercentage: kiosk.commissionPercentage,
      billingFrequency: billingMeta?.billingFrequency || 'quinzenal',
      settlementMode: billingMeta?.settlementMode || 'fatura_manual',
    },
    summary: {
      totalCycles: cycles.length,
      openOrIssuedCycles,
      overdueCycles,
      delinquentCycles,
      paidCycles,
      totalNetCommissionDue: fromCents(totalNetCommissionCents),
      totalPaidAmount: fromCents(totalPaidCents),
      totalRemainingBalance: fromCents(totalRemainingCents),
      totalOverdueBalance: fromCents(totalOverdueCents),
      totalSalesCount: history.sales.filter((s) => s.paymentStatus === 'pago').length,
      totalSalesSubtotal: fromCents(totalSalesSubtotalCents),
      totalTipsExcluded: fromCents(totalTipsExcludedCents),
      totalConfirmedPaymentsCount,
      totalConfirmedPaymentsAmount: fromCents(totalConfirmedPaymentsCents),
    },
    cycles,
    payments,
    sales: history.sales,
    closedReceipts,
    dailyCashClosings,
  };
}

/**
 * Gera pacote de exportação financeira (JSON ou CSV com proteção anti-CSV injection)
 * contendo demonstrativos, vendas, comandas encerradas e pagamentos do quiosque.
 */
export async function buildKioskFinancialExport(
  storage: IOperationsStorage,
  params: {
    kioskId: string;
    format?: 'json' | 'csv';
    startDate?: string;
    endDate?: string;
    limit?: number;
  }
): Promise<KioskFinancialExportResult> {
  const format = params.format === 'csv' ? 'csv' : 'json';
  const overview = await getKioskFinancialOverview(storage, {
    kioskId: params.kioskId,
    startDate: params.startDate,
    endDate: params.endDate,
    limit: params.limit ?? 500,
  });

  const safeCode = (overview.kiosk.code || overview.kiosk.id)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-');
  const exportDate = getBrazilDateStr(overview.generatedAt);
  const filename = `praiapay-financeiro-${safeCode}-${exportDate}.${format}`;

  if (format === 'json') {
    return {
      format: 'json',
      filename,
      contentType: 'application/json; charset=utf-8',
      overview,
    };
  }

  const headers = [
    'tipo_registro',
    'id',
    'quiosque_id',
    'data_ou_periodo',
    'ciclo',
    'guarda_sol',
    'descricao_ou_cliente',
    'subtotal_vendas',
    'gorjetas_excluidas',
    'comissao_devida',
    'valor_pago',
    'saldo_restante',
    'status',
    'referencia_ou_metodo',
  ];

  const rows: string[][] = [headers];

  for (const c of overview.cycles) {
    rows.push([
      'DEMONSTRATIVO_CICLO',
      c.id,
      c.kioskId,
      `${c.periodStartDate} a ${c.periodEndDate} (venc: ${c.dueDate})`,
      c.cycleKey,
      '',
      `Vendas elegíveis: ${c.salesCount}`,
      c.productsSubtotal.toFixed(2),
      c.tipsExcludedTotal.toFixed(2),
      c.netCommissionDue.toFixed(2),
      c.paidAmount.toFixed(2),
      c.remainingAmount.toFixed(2),
      c.status,
      c.settlementMode,
    ]);
  }

  for (const p of overview.payments) {
    rows.push([
      'PAGAMENTO_CICLO',
      p.id,
      p.kioskId,
      getBrazilDateStr(p.paidAt),
      p.cycleId,
      '',
      p.recordedByAdminName || 'Sistema PraiaPay',
      '',
      '',
      '',
      p.amount.toFixed(2),
      '',
      p.status,
      `${p.paymentMethod}${p.paymentReference ? ` | ${p.paymentReference}` : ''}`,
    ]);
  }

  for (const s of overview.sales) {
    rows.push([
      'VENDA_FECHADA',
      s.id,
      s.kioskId,
      s.date,
      s.billingCycleId || '',
      s.umbrellaNumber !== null && s.umbrellaNumber !== undefined ? String(s.umbrellaNumber) : '',
      `Comissão ${s.commissionPercentage.toFixed(2)}%`,
      s.daySalesSubtotal.toFixed(2),
      s.dayTipsCollected.toFixed(2),
      s.commissionDue.toFixed(2),
      s.posAmountReceived !== null && s.posAmountReceived !== undefined
        ? s.posAmountReceived.toFixed(2)
        : '',
      '',
      s.paymentStatus,
      s.paymentEntries?.length || s.paymentMethod
        ? `${s.settlementMode} | ${formatPosPaymentBreakdown(s.paymentEntries, s.paymentMethod)}`
        : s.settlementMode,
    ]);
  }

  for (const r of overview.closedReceipts) {
    rows.push([
      'COMANDA_ENCERRADA',
      r.id,
      r.kioskId,
      getBrazilDateStr(r.finalizedAt),
      '',
      String(r.umbrellaNumber),
      r.customerName,
      r.subtotal.toFixed(2),
      r.tipAmount.toFixed(2),
      '',
      r.totalAmount.toFixed(2),
      '',
      r.status,
      formatPosPaymentBreakdown(r.paymentEntries, r.paymentMethod),
    ]);
  }

  const csvBody = rows.map((cols) => cols.map((c) => escapeCsvCell(c)).join(',')).join('\r\n');
  const csvContent = `\uFEFF${csvBody}\r\n`;

  return {
    format: 'csv',
    filename,
    contentType: 'text/csv; charset=utf-8',
    overview,
    csvContent,
  };
}
