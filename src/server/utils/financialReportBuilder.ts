/**
 * PRAIAPAY — Agregador Canônico do Módulo Financeiro
 *
 * Fonte única de verdade para o cálculo de KPIs, participação por modalidade,
 * séries temporais diárias, comparativo entre períodos e resumos de status.
 * Reutilizado integralmente por PostgresOperationsStorage e SqliteOperationsStorage.
 *
 * Regras obrigatórias:
 * - Somente pagamentos com status 'confirmado' entram no faturamento bruto,
 *   taxas estimadas, faturamento líquido estimado, quantidade e ticket médio.
 * - Pagamentos 'pendente', 'cancelado' e 'estornado' são contabilizados separadamente.
 * - Registros de modalidades legadas/desconhecidas NUNCA são convertidos em 'dinheiro'.
 * - Valores históricos de taxa (`feePercentage`, `feeAmount`, `netAmount`) são preservados
 *   exatamente como foram registrados no momento de cada pagamento.
 */

import type {
  FinancialDailySeriesPoint,
  FinancialModalityBreakdown,
  FinancialPeriodComparison,
  FinancialPeriodPreset,
  FinancialReportSummary,
  FinancialStatusSummary,
  FinancialTransactionEntry,
  KioskPaymentModalityRates,
  PaymentEntryStatus,
  PosPaymentModality,
} from '../../data/kiosksData.js';
import {
  POS_PAYMENT_MODALITIES,
  PAYMENT_ENTRY_STATUSES,
  addCalendarDaysIso,
  calculateCommission,
  calculatePercentChange,
  formatPosModalityLabel,
  fromCents,
  getBrazilIsoDate,
  isValidPaymentEntryStatus,
  isValidPosPaymentModality,
  resolveFinancialDateRange,
  resolveKioskCommissionPercentage,
  toCents,
} from './financialMath.js';

export interface RawFinancialPaymentRow {
  id: string;
  receipt_id: string;
  daily_closing_id?: string | null;
  kiosk_id: string;
  umbrella_number: number;
  customer_name?: string | null;
  payment_method: string;
  amount: number | string;
  amount_cents?: number | string | null;
  fee_percentage?: number | string | null;
  fee_amount?: number | string | null;
  fee_amount_cents?: number | string | null;
  net_amount?: number | string | null;
  net_amount_cents?: number | string | null;
  payment_status?: string | null;
  transaction_ref?: string | null;
  entry_order?: number | string | null;
  receipt_subtotal?: number | string | null;
  receipt_tip_included?: number | boolean | null;
  receipt_tip_amount?: number | string | null;
  receipt_total_amount?: number | string | null;
  receipt_payment_method?: string | null;
  closed_by_attendant_name?: string | null;
  status_updated_at?: number | string | null;
  status_updated_by?: string | null;
  status_reason?: string | null;
  created_at: number | string;
}

export function normalizeRawFinancialRow(row: RawFinancialPaymentRow): FinancialTransactionEntry | null {
  const rawMethod = String(row.payment_method || '').trim();
  if (!isValidPosPaymentModality(rawMethod)) {
    return null;
  }

  const grossAmountCents =
    row.amount_cents !== undefined && row.amount_cents !== null && Number(row.amount_cents) > 0
      ? Math.round(Number(row.amount_cents))
      : Math.max(0, toCents(Number(row.amount || 0)));

  const feePctRaw = Number(row.fee_percentage ?? 0);
  const feePercentage = Number.isFinite(feePctRaw)
    ? Math.max(0, Math.min(100, Math.round(feePctRaw * 100) / 100))
    : 0;

  const storedFeeCents =
    row.fee_amount_cents !== undefined && row.fee_amount_cents !== null
      ? Math.max(0, Math.round(Number(row.fee_amount_cents)))
      : Math.max(0, toCents(Number(row.fee_amount ?? 0)));

  const storedNetCentsRaw =
    row.net_amount_cents !== undefined && row.net_amount_cents !== null
      ? Math.round(Number(row.net_amount_cents))
      : toCents(Number(row.net_amount ?? 0));

  // Se o registro é legado (antes da migração 019) e não tinha net_amount preenchido, mantém líquido = bruto - taxa gravada
  const netAmountCents =
    storedNetCentsRaw > 0 || (grossAmountCents > 0 && storedFeeCents === grossAmountCents)
      ? Math.max(0, storedNetCentsRaw)
      : Math.max(0, grossAmountCents - storedFeeCents);

  const rawStatus = String(row.payment_status || 'confirmado').trim();
  const status: PaymentEntryStatus = isValidPaymentEntryStatus(rawStatus)
    ? rawStatus
    : 'confirmado';

  return {
    id: String(row.id),
    receiptId: String(row.receipt_id),
    dailyClosingId: row.daily_closing_id ? String(row.daily_closing_id) : null,
    kioskId: String(row.kiosk_id),
    umbrellaNumber: Number(row.umbrella_number || 0),
    customerName: row.customer_name ? String(row.customer_name) : null,
    modality: rawMethod,
    grossAmount: fromCents(grossAmountCents),
    grossAmountCents,
    feePercentage,
    feeAmount: fromCents(storedFeeCents),
    feeAmountCents: storedFeeCents,
    netAmount: fromCents(netAmountCents),
    netAmountCents,
    status,
    transactionRef: row.transaction_ref ? String(row.transaction_ref) : String(row.id),
    entryOrder: Number(row.entry_order ?? 0),
    receiptSubtotal:
      row.receipt_subtotal !== undefined && row.receipt_subtotal !== null
        ? Number(row.receipt_subtotal)
        : undefined,
    receiptTipIncluded:
      row.receipt_tip_included !== undefined && row.receipt_tip_included !== null
        ? Boolean(Number(row.receipt_tip_included))
        : undefined,
    receiptTipAmount:
      row.receipt_tip_amount !== undefined && row.receipt_tip_amount !== null
        ? Number(row.receipt_tip_amount)
        : undefined,
    receiptTotalAmount:
      row.receipt_total_amount !== undefined && row.receipt_total_amount !== null
        ? Number(row.receipt_total_amount)
        : undefined,
    receiptPaymentMethod: row.receipt_payment_method ? String(row.receipt_payment_method) : null,
    closedByAttendantName: row.closed_by_attendant_name ? String(row.closed_by_attendant_name) : null,
    statusUpdatedAt:
      row.status_updated_at !== undefined && row.status_updated_at !== null
        ? Number(row.status_updated_at)
        : null,
    statusUpdatedBy: row.status_updated_by ? String(row.status_updated_by) : null,
    statusReason: row.status_reason ? String(row.status_reason) : null,
    createdAt: Number(row.created_at || 0),
  };
}

export function buildFinancialReportFromRows(params: {
  kioskId: string;
  kioskName: string;
  commissionPercentage?: number | string | null;
  rates: KioskPaymentModalityRates;
  periodPreset?: FinancialPeriodPreset | string | null;
  startDate?: string | null;
  endDate?: string | null;
  modalityFilter?: PosPaymentModality | null;
  statusFilter?: PaymentEntryStatus | null;
  search?: string | null;
  currentPeriodRows: RawFinancialPaymentRow[];
  previousPeriodRows: RawFinancialPaymentRow[];
  nowMs?: number;
  limit?: number;
}): FinancialReportSummary {
  const commissionPercentage = resolveKioskCommissionPercentage(params.commissionPercentage);
  const nowMs = params.nowMs ?? Date.now();
  const range = resolveFinancialDateRange({
    preset: params.periodPreset,
    startDate: params.startDate,
    endDate: params.endDate,
    nowMs,
  });

  const normalizedSearch = String(params.search || '').trim().toLowerCase();
  const matchesSearch = (tx: FinancialTransactionEntry): boolean => {
    if (!normalizedSearch) return true;
    const cleanedNum = normalizedSearch.replace(/^#/, '').replace(/^gs\s*#?/, '').trim();
    if (cleanedNum && String(tx.umbrellaNumber) === cleanedNum) return true;
    return (
      tx.receiptId.toLowerCase().includes(normalizedSearch) ||
      tx.id.toLowerCase().includes(normalizedSearch) ||
      String(tx.transactionRef || '').toLowerCase().includes(normalizedSearch) ||
      String(tx.customerName || '').toLowerCase().includes(normalizedSearch)
    );
  };

  let legacyUnclassifiedCount = 0;
  const currentAllValid: FinancialTransactionEntry[] = [];
  for (const row of params.currentPeriodRows) {
    const normalized = normalizeRawFinancialRow(row);
    if (!normalized) {
      legacyUnclassifiedCount += 1;
      continue;
    }
    if (params.modalityFilter && normalized.modality !== params.modalityFilter) continue;
    if (!matchesSearch(normalized)) continue;
    currentAllValid.push(normalized);
  }

  // Ordena mais recente primeiro
  currentAllValid.sort((a, b) => b.createdAt - a.createdAt || a.entryOrder - b.entryOrder);

  const filteredTransactions = params.statusFilter
    ? currentAllValid.filter((tx) => tx.status === params.statusFilter)
    : currentAllValid;

  // Totais por status (respeita filtro de modalidade e busca)
  const statusMap = new Map<
    PaymentEntryStatus,
    { count: number; grossCents: number; feeCents: number; netCents: number }
  >();
  for (const st of PAYMENT_ENTRY_STATUSES) {
    statusMap.set(st, { count: 0, grossCents: 0, feeCents: 0, netCents: 0 });
  }

  // Quebra por modalidade (respeita filtros de modalidade, status e busca)
  const modalityMap = new Map<
    PosPaymentModality,
    {
      confirmedCount: number;
      grossCents: number;
      feeCents: number;
      netCents: number;
      weightedPctSum: number;
      pendingCount: number;
      pendingCents: number;
      cancelledCount: number;
      cancelledCents: number;
      refundedCount: number;
      refundedCents: number;
    }
  >();
  for (const mod of POS_PAYMENT_MODALITIES) {
    modalityMap.set(mod, {
      confirmedCount: 0,
      grossCents: 0,
      feeCents: 0,
      netCents: 0,
      weightedPctSum: 0,
      pendingCount: 0,
      pendingCents: 0,
      cancelledCount: 0,
      cancelledCents: 0,
      refundedCount: 0,
      refundedCents: 0,
    });
  }

  // Quando o usuário filtra explicitamente por status, statusMap e modalityMap refletem o recorte filtrado
  const sourceForMetrics = params.statusFilter ? filteredTransactions : currentAllValid;

  let confirmedCount = 0;
  let grossCents = 0;
  let feeCents = 0;
  let netCents = 0;

  let pendingCount = 0;
  let pendingCents = 0;
  let cancelledCount = 0;
  let cancelledCents = 0;
  let refundedCount = 0;
  let refundedCents = 0;

  const dailyMap = new Map<
    string,
    {
      grossCents: number;
      feeCents: number;
      netCents: number;
      transactionsCount: number;
      creditoCents: number;
      debitoCents: number;
      pixCents: number;
      dinheiroCents: number;
    }
  >();

  // Preenche todos os dias do intervalo se o período for de até 62 dias (gráfico contínuo)
  const startCursor = range.startDate;
  const endCursor = range.endDate;
  let dayGuard = 0;
  let cursor = startCursor;
  while (cursor <= endCursor && dayGuard < 62) {
    dailyMap.set(cursor, {
      grossCents: 0,
      feeCents: 0,
      netCents: 0,
      transactionsCount: 0,
      creditoCents: 0,
      debitoCents: 0,
      pixCents: 0,
      dinheiroCents: 0,
    });
    cursor = addCalendarDaysIso(cursor, 1);
    dayGuard += 1;
  }

  const seenConfirmedReceiptIds = new Set<string>();
  let commissionBaseSubtotalCents = 0;

  for (const tx of sourceForMetrics) {
    const sBucket = statusMap.get(tx.status)!;
    sBucket.count += 1;
    sBucket.grossCents += tx.grossAmountCents;
    sBucket.feeCents += tx.feeAmountCents;
    sBucket.netCents += tx.netAmountCents;

    const mBucket = modalityMap.get(tx.modality)!;

    if (tx.status === 'confirmado') {
      confirmedCount += 1;
      grossCents += tx.grossAmountCents;
      feeCents += tx.feeAmountCents;
      netCents += tx.netAmountCents;

      // Comissão do PraiaPay (2% exclusivamente sobre subtotal de produtos, sem gorjeta de 10% e sem duplicidade em pagamentos mistos)
      const receiptSubtotalCents =
        tx.receiptSubtotal !== undefined && Number.isFinite(tx.receiptSubtotal) && tx.receiptSubtotal > 0
          ? toCents(tx.receiptSubtotal)
          : 0;
      if (receiptSubtotalCents > 0) {
        if (!params.modalityFilter) {
          if (!seenConfirmedReceiptIds.has(tx.receiptId)) {
            seenConfirmedReceiptIds.add(tx.receiptId);
            commissionBaseSubtotalCents += receiptSubtotalCents;
          }
        } else {
          const receiptTotalCents =
            tx.receiptTotalAmount !== undefined &&
            Number.isFinite(tx.receiptTotalAmount) &&
            tx.receiptTotalAmount > 0
              ? toCents(tx.receiptTotalAmount)
              : 0;
          if (receiptTotalCents > 0) {
            commissionBaseSubtotalCents += Math.round(
              receiptSubtotalCents * (tx.grossAmountCents / receiptTotalCents)
            );
          } else if (!seenConfirmedReceiptIds.has(tx.receiptId)) {
            seenConfirmedReceiptIds.add(tx.receiptId);
            commissionBaseSubtotalCents += receiptSubtotalCents;
          }
        }
      }

      mBucket.confirmedCount += 1;
      mBucket.grossCents += tx.grossAmountCents;
      mBucket.feeCents += tx.feeAmountCents;
      mBucket.netCents += tx.netAmountCents;
      mBucket.weightedPctSum += tx.grossAmountCents * tx.feePercentage;

      const dayKey = getBrazilIsoDate(tx.createdAt);
      const dayBucket = dailyMap.get(dayKey) || {
        grossCents: 0,
        feeCents: 0,
        netCents: 0,
        transactionsCount: 0,
        creditoCents: 0,
        debitoCents: 0,
        pixCents: 0,
        dinheiroCents: 0,
      };
      dayBucket.grossCents += tx.grossAmountCents;
      dayBucket.feeCents += tx.feeAmountCents;
      dayBucket.netCents += tx.netAmountCents;
      dayBucket.transactionsCount += 1;
      if (tx.modality === 'credito') dayBucket.creditoCents += tx.grossAmountCents;
      if (tx.modality === 'debito') dayBucket.debitoCents += tx.grossAmountCents;
      if (tx.modality === 'pix') dayBucket.pixCents += tx.grossAmountCents;
      if (tx.modality === 'dinheiro') dayBucket.dinheiroCents += tx.grossAmountCents;
      dailyMap.set(dayKey, dayBucket);
    } else if (tx.status === 'pendente') {
      pendingCount += 1;
      pendingCents += tx.grossAmountCents;
      mBucket.pendingCount += 1;
      mBucket.pendingCents += tx.grossAmountCents;
    } else if (tx.status === 'cancelado') {
      cancelledCount += 1;
      cancelledCents += tx.grossAmountCents;
      mBucket.cancelledCount += 1;
      mBucket.cancelledCents += tx.grossAmountCents;
    } else if (tx.status === 'estornado') {
      refundedCount += 1;
      refundedCents += tx.grossAmountCents;
      mBucket.refundedCount += 1;
      mBucket.refundedCents += tx.grossAmountCents;
    }
  }

  const byModality: FinancialModalityBreakdown[] = POS_PAYMENT_MODALITIES.map((mod) => {
    const b = modalityMap.get(mod)!;
    const sharePercent =
      grossCents > 0 ? Math.round((b.grossCents / grossCents) * 1000) / 10 : 0;
    const averageFeePercentage =
      b.grossCents > 0 ? Math.round((b.weightedPctSum / b.grossCents) * 100) / 100 : 0;
    return {
      modality: mod,
      label: formatPosModalityLabel(mod),
      confirmedCount: b.confirmedCount,
      grossAmount: fromCents(b.grossCents),
      feeAmount: fromCents(b.feeCents),
      netAmount: fromCents(b.netCents),
      sharePercent,
      averageFeePercentage,
      configuredFeePercentage: params.rates[mod] ?? 0,
      pendingCount: b.pendingCount,
      pendingAmount: fromCents(b.pendingCents),
      cancelledCount: b.cancelledCount,
      cancelledAmount: fromCents(b.cancelledCents),
      refundedCount: b.refundedCount,
      refundedAmount: fromCents(b.refundedCents),
    };
  });

  const byStatus: FinancialStatusSummary[] = PAYMENT_ENTRY_STATUSES.map((st) => {
    const b = statusMap.get(st)!;
    return {
      status: st,
      count: b.count,
      grossAmount: fromCents(b.grossCents),
      feeAmount: fromCents(b.feeCents),
      netAmount: fromCents(b.netCents),
    };
  });

  // Comparativo com período anterior (somente pagamentos confirmados)
  let prevConfirmedCount = 0;
  let prevGrossCents = 0;
  let prevFeeCents = 0;
  let prevNetCents = 0;
  let prevCommissionBaseSubtotalCents = 0;
  const prevSeenConfirmedReceiptIds = new Set<string>();
  for (const row of params.previousPeriodRows) {
    const normalized = normalizeRawFinancialRow(row);
    if (!normalized) continue;
    if (params.modalityFilter && normalized.modality !== params.modalityFilter) continue;
    if (!matchesSearch(normalized)) continue;
    if (normalized.status !== 'confirmado') continue;
    if (params.statusFilter && params.statusFilter !== 'confirmado') continue;
    prevConfirmedCount += 1;
    prevGrossCents += normalized.grossAmountCents;
    prevFeeCents += normalized.feeAmountCents;
    prevNetCents += normalized.netAmountCents;

    const prevReceiptSubtotalCents =
      normalized.receiptSubtotal !== undefined &&
      Number.isFinite(normalized.receiptSubtotal) &&
      normalized.receiptSubtotal > 0
        ? toCents(normalized.receiptSubtotal)
        : 0;
    if (prevReceiptSubtotalCents > 0) {
      if (!params.modalityFilter) {
        if (!prevSeenConfirmedReceiptIds.has(normalized.receiptId)) {
          prevSeenConfirmedReceiptIds.add(normalized.receiptId);
          prevCommissionBaseSubtotalCents += prevReceiptSubtotalCents;
        }
      } else {
        const prevReceiptTotalCents =
          normalized.receiptTotalAmount !== undefined &&
          Number.isFinite(normalized.receiptTotalAmount) &&
          normalized.receiptTotalAmount > 0
            ? toCents(normalized.receiptTotalAmount)
            : 0;
        if (prevReceiptTotalCents > 0) {
          prevCommissionBaseSubtotalCents += Math.round(
            prevReceiptSubtotalCents * (normalized.grossAmountCents / prevReceiptTotalCents)
          );
        } else if (!prevSeenConfirmedReceiptIds.has(normalized.receiptId)) {
          prevSeenConfirmedReceiptIds.add(normalized.receiptId);
          prevCommissionBaseSubtotalCents += prevReceiptSubtotalCents;
        }
      }
    }
  }

  const platformCommissionBaseSubtotal = fromCents(commissionBaseSubtotalCents);
  const platformCommissionAmount = calculateCommission(
    platformCommissionBaseSubtotal,
    commissionPercentage
  );
  const previousPlatformCommissionBaseSubtotal = fromCents(prevCommissionBaseSubtotalCents);
  const previousPlatformCommissionAmount = calculateCommission(
    previousPlatformCommissionBaseSubtotal,
    commissionPercentage
  );

  const averageTicketCents =
    confirmedCount > 0 ? Math.round(grossCents / confirmedCount) : 0;
  const prevAverageTicketCents =
    prevConfirmedCount > 0 ? Math.round(prevGrossCents / prevConfirmedCount) : 0;

  const comparison: FinancialPeriodComparison = {
    previousStartDate: range.previousStartDate,
    previousEndDate: range.previousEndDate,
    previousGrossAmount: fromCents(prevGrossCents),
    previousFeeAmount: fromCents(prevFeeCents),
    previousNetAmount: fromCents(prevNetCents),
    previousTransactionsCount: prevConfirmedCount,
    previousAverageTicket: fromCents(prevAverageTicketCents),
    previousPlatformCommissionAmount,
    grossChangePercent: calculatePercentChange(grossCents, prevGrossCents),
    netChangePercent: calculatePercentChange(netCents, prevNetCents),
    transactionsChangePercent: calculatePercentChange(confirmedCount, prevConfirmedCount),
    ticketChangePercent: calculatePercentChange(averageTicketCents, prevAverageTicketCents),
    platformCommissionChangePercent: calculatePercentChange(
      toCents(platformCommissionAmount),
      toCents(previousPlatformCommissionAmount)
    ),
  };

  const dailySeries: FinancialDailySeriesPoint[] = Array.from(dailyMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, b]) => ({
      date,
      grossAmount: fromCents(b.grossCents),
      feeAmount: fromCents(b.feeCents),
      netAmount: fromCents(b.netCents),
      transactionsCount: b.transactionsCount,
      creditoAmount: fromCents(b.creditoCents),
      debitoAmount: fromCents(b.debitoCents),
      pixAmount: fromCents(b.pixCents),
      dinheiroAmount: fromCents(b.dinheiroCents),
    }));

  const maxLimit = params.limit && params.limit > 0 ? Math.min(2000, params.limit) : 500;
  const limitedTransactions = filteredTransactions.slice(0, maxLimit);

  return {
    kioskId: params.kioskId,
    kioskName: params.kioskName,
    periodPreset: range.preset,
    startDate: range.startDate,
    endDate: range.endDate,
    generatedAt: nowMs,
    filters: {
      modality: params.modalityFilter || null,
      status: params.statusFilter || null,
      search: normalizedSearch || null,
    },
    totals: {
      grossRevenue: fromCents(grossCents),
      estimatedFees: fromCents(feeCents),
      estimatedNetRevenue: fromCents(netCents),
      transactionsCount: confirmedCount,
      averageTicket: fromCents(averageTicketCents),
      platformCommissionPercentage: commissionPercentage,
      platformCommissionBaseSubtotal,
      platformCommissionAmount,
      pendingCount,
      pendingAmount: fromCents(pendingCents),
      cancelledCount,
      cancelledAmount: fromCents(cancelledCents),
      refundedCount,
      refundedAmount: fromCents(refundedCents),
      platformCommissionNote:
        `A comissão de ${commissionPercentage.toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}% do PraiaPay incide exclusivamente sobre o subtotal dos produtos e permanece independente das taxas das operadoras.`,
      serviceFeeNote:
        'A taxa opcional de serviço de 10% paga pelo cliente permanece independente das taxas das operadoras e da comissão PraiaPay.',
    },
    rates: params.rates,
    byModality,
    byStatus,
    comparison,
    dailySeries,
    transactions: limitedTransactions,
    totalTransactionsMatching: filteredTransactions.length,
    legacyUnclassifiedCount,
  };
}
