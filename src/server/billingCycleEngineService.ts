/**
 * PRAIAPAY — Serviço do Motor de Cobrança Quinzenal da Comissão (Etapa B)
 *
 * Responsabilidades:
 * 1. Resolver janelas quinzenais por calendário (Ciclo 1: dias 01–15 / Q1; Ciclo 2: dias 16–fim do mês / Q2)
 *    com vencimento em 5 dias corridos após a emissão.
 * 2. Consolidar vendas efetivamente pagas (`daily_closings.payment_status = 'pago'`) por quiosque e período,
 *    excluindo gorjetas/taxa de serviço (10%), pedidos cancelados e estornos.
 * 3. Aplicar a alíquota configurada em `kiosks.commission_percentage` (padrão 2.0%), apurar valores já pagos
 *    (`kiosk_billing_payments`) e atualizar saldo/status (`aberto`, `emitido`, `parcialmente_pago`, `pago`,
 *    `vencido`, `sem_movimento`).
 * 4. Garantir idempotência e reprocessamento seguro sem duplicidade em `kiosk_billing_cycles`.
 * 5. Manter `billing_frequency = 'quinzenal'` sem mudança automática para mensal após 90 dias.
 *
 * Restrições da Etapa B respeitadas:
 * - Não executa suspensão de quiosques.
 * - Não dispara notificações ou e-mails.
 * - Não realiza cobrança automática ou integração externa de pagamentos.
 */

import type {
  BillingCycleStatus,
  BillingFrequency,
  IOperationsStorage,
  KioskBillingCycleRecord,
  RefreshBillingCycleStatusesOutcome,
  UpsertBillingCycleOutcome,
} from './storage/IOperationsStorage.js';
import {
  DEFAULT_BILLING_DUE_DAYS,
  isCycleKeyBiweekly,
  isCycleKeyMonthly,
  listCalendarBiweeklyCyclesInRange,
  listCalendarMonthlyCyclesInRange,
  resolveCalendarBiweeklyCycle,
  resolveCalendarMonthlyCycle,
  resolvePreviousClosedBiweeklyCycle,
  resolvePreviousClosedMonthlyCycle,
  type CalendarBillingCycleWindow,
  type CalendarBiweeklyCycleWindow,
  type CalendarMonthlyCycleWindow,
} from './utils/financialMath.js';
import { getBrazilDateStr } from '../utils/brazilTime.js';

export interface GenerateKioskBiweeklyCycleParams {
  kioskId: string;
  /** Data de referência dentro do ciclo desejado (YYYY-MM-DD). */
  referenceDate?: string;
  /** Chave canônica do ciclo (ex.: '2026-11-Q1' ou '2026-11-Q2'). */
  cycleKey?: string;
  /** Data de avaliação para emissão/vencimento (YYYY-MM-DD, padrão hoje em America/Sao_Paulo). */
  asOfDate?: string;
  /** Timestamp de referência em ms (opcional, usado para testes determinísticos). */
  asOfMs?: number;
  /** Dias corridos para vencimento após a emissão (padrão 5). */
  dueDays?: number;
  /** Observações opcionais para o demonstrativo. */
  notes?: string | null;
}

export interface GenerateKioskBiweeklyCycleResult extends UpsertBillingCycleOutcome {
  window: CalendarBiweeklyCycleWindow;
}

export interface GenerateKioskBillingCycleParams extends GenerateKioskBiweeklyCycleParams {
  /** Frequência alvo opcional (quando omitida, usa a frequência configurada no quiosque ou inferida por cycleKey). */
  billingFrequency?: BillingFrequency;
}

export interface GenerateKioskBillingCycleResult extends UpsertBillingCycleOutcome {
  window: CalendarBillingCycleWindow;
}

export interface GenerateBiweeklyBatchParams {
  /** Lista opcional de quiosques; se omitida, processa todos os elegíveis. */
  kioskIds?: string[];
  /** Data dentro do ciclo desejado (YYYY-MM-DD). Se omitida junto a cycleKey, usa o último ciclo encerrado. */
  referenceDate?: string;
  /** Chave canônica do ciclo (ex.: '2026-11-Q1'). */
  cycleKey?: string;
  /** Data de avaliação para emissão/vencimento (YYYY-MM-DD, padrão hoje em America/Sao_Paulo). */
  asOfDate?: string;
  /** Timestamp de referência em ms (opcional). */
  asOfMs?: number;
  /** Dias corridos para vencimento após emissão (padrão 5). */
  dueDays?: number;
  /** Atualiza também os status de ciclos pré-existentes conforme saldo e vencimento. */
  refreshExistingStatuses?: boolean;
}

export interface GenerateBiweeklyBatchResult {
  window: CalendarBiweeklyCycleWindow;
  asOfDate: string;
  processedKiosks: number;
  createdCount: number;
  updatedCount: number;
  unchangedCount: number;
  statusRefreshOutcome: RefreshBillingCycleStatusesOutcome | null;
  results: GenerateKioskBiweeklyCycleResult[];
}

export interface ReprocessBiweeklyCycleParams {
  kioskId: string;
  cycleKey?: string;
  referenceDate?: string;
  asOfDate?: string;
  asOfMs?: number;
  dueDays?: number;
  notes?: string | null;
}

export interface RefreshBiweeklyStatusesParams {
  kioskId?: string;
  cycleKey?: string;
  asOfDate?: string;
  asOfMs?: number;
}

export interface RunBillingCatchupParams {
  kioskIds?: string[];
  asOfDate?: string;
  asOfMs?: number;
  dueDays?: number;
  lookbackMonths?: number;
  refreshExistingStatuses?: boolean;
  skipDistributedLock?: boolean;
}

export interface RunBillingCatchupResult {
  lockAcquired: boolean;
  asOfDate: string;
  processedKiosks: number;
  processedWindows: number;
  createdCount: number;
  updatedCount: number;
  unchangedCount: number;
  skippedOverlapCount: number;
  statusRefreshOutcome: RefreshBillingCycleStatusesOutcome | null;
  results: GenerateKioskBillingCycleResult[];
}

/**
 * Converte uma chave canônica quinzenal ('YYYY-MM-Q1' ou 'YYYY-MM-Q2') em data de referência ISO.
 */
export function cycleKeyToReferenceDate(cycleKey: string): string {
  const match = /^(\d{4})-(\d{2})-(Q1|Q2)$/.exec((cycleKey || '').trim());
  if (!match) {
    throw new Error(`Chave de ciclo inválida: "${cycleKey}". Formato esperado: YYYY-MM-Q1 ou YYYY-MM-Q2.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) {
    throw new Error(`Mês inválido na chave de ciclo: "${cycleKey}".`);
  }
  const monthStr = String(month).padStart(2, '0');
  const dayStr = match[3] === 'Q1' ? '01' : '16';
  return `${year}-${monthStr}-${dayStr}`;
}

/**
 * Converte uma chave canônica mensal ('YYYY-MM') em data de referência ISO ('YYYY-MM-01').
 */
export function monthlyCycleKeyToReferenceDate(cycleKey: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec((cycleKey || '').trim());
  if (!match) {
    throw new Error(`Chave de ciclo mensal inválida: "${cycleKey}". Formato esperado: YYYY-MM.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) {
    throw new Error(`Mês inválido na chave de ciclo mensal: "${cycleKey}".`);
  }
  return `${year}-${String(month).padStart(2, '0')}-01`;
}

/**
 * Resolve a janela quinzenal alvo com base em `cycleKey`, `referenceDate` ou no último ciclo encerrado.
 */
export function resolveTargetBiweeklyWindow(params: {
  cycleKey?: string;
  referenceDate?: string;
  asOfDate?: string;
  asOfMs?: number;
  dueDays?: number;
}): { window: CalendarBiweeklyCycleWindow; asOfDate: string; asOfMs: number } {
  const nowMs = params.asOfMs ?? Date.now();
  const asOfDate = params.asOfDate?.trim() || getBrazilDateStr(nowMs);
  const dueDays = params.dueDays ?? DEFAULT_BILLING_DUE_DAYS;

  let window: CalendarBiweeklyCycleWindow;
  if (params.cycleKey?.trim()) {
    const refFromKey = cycleKeyToReferenceDate(params.cycleKey);
    window = resolveCalendarBiweeklyCycle(refFromKey, dueDays);
  } else if (params.referenceDate?.trim()) {
    window = resolveCalendarBiweeklyCycle(params.referenceDate, dueDays);
  } else {
    window = resolvePreviousClosedBiweeklyCycle(asOfDate, dueDays);
  }

  return { window, asOfDate, asOfMs: nowMs };
}

/**
 * Resolve janela alvo quinzenal ou mensal conforme `cycleKey` explícito ou `billingFrequency`.
 */
export function resolveTargetBillingWindow(params: {
  cycleKey?: string;
  referenceDate?: string;
  billingFrequency?: BillingFrequency;
  asOfDate?: string;
  asOfMs?: number;
  dueDays?: number;
}): { window: CalendarBillingCycleWindow; asOfDate: string; asOfMs: number } {
  const nowMs = params.asOfMs ?? Date.now();
  const asOfDate = params.asOfDate?.trim() || getBrazilDateStr(nowMs);
  const dueDays = params.dueDays ?? DEFAULT_BILLING_DUE_DAYS;
  const cleanKey = params.cycleKey?.trim();

  if (cleanKey) {
    if (isCycleKeyBiweekly(cleanKey)) {
      const refFromKey = cycleKeyToReferenceDate(cleanKey);
      return {
        window: resolveCalendarBiweeklyCycle(refFromKey, dueDays),
        asOfDate,
        asOfMs: nowMs,
      };
    }
    if (isCycleKeyMonthly(cleanKey)) {
      const refFromKey = monthlyCycleKeyToReferenceDate(cleanKey);
      return {
        window: resolveCalendarMonthlyCycle(refFromKey, dueDays),
        asOfDate,
        asOfMs: nowMs,
      };
    }
    throw new Error(
      `Chave de ciclo inválida: "${cleanKey}". Utilize YYYY-MM-Q1, YYYY-MM-Q2 ou YYYY-MM.`
    );
  }

  const freq: BillingFrequency = params.billingFrequency === 'mensal' ? 'mensal' : 'quinzenal';
  if (freq === 'mensal') {
    const window = params.referenceDate?.trim()
      ? resolveCalendarMonthlyCycle(params.referenceDate, dueDays)
      : resolvePreviousClosedMonthlyCycle(asOfDate, dueDays);
    return { window, asOfDate, asOfMs: nowMs };
  }

  const window = params.referenceDate?.trim()
    ? resolveCalendarBiweeklyCycle(params.referenceDate, dueDays)
    : resolvePreviousClosedBiweeklyCycle(asOfDate, dueDays);
  return { window, asOfDate, asOfMs: nowMs };
}

export function resolveBiweeklyWindow(
  referenceDate: string,
  dueDays: number = DEFAULT_BILLING_DUE_DAYS
): CalendarBiweeklyCycleWindow {
  return resolveCalendarBiweeklyCycle(referenceDate, dueDays);
}

export function resolveMonthlyWindow(
  referenceDate: string,
  dueDays: number = DEFAULT_BILLING_DUE_DAYS
): CalendarMonthlyCycleWindow {
  return resolveCalendarMonthlyCycle(referenceDate, dueDays);
}

export function resolvePreviousClosedBiweeklyWindow(
  asOfDate?: string,
  dueDays: number = DEFAULT_BILLING_DUE_DAYS
): CalendarBiweeklyCycleWindow {
  const effectiveAsOf = asOfDate?.trim() || getBrazilDateStr();
  return resolvePreviousClosedBiweeklyCycle(effectiveAsOf, dueDays);
}

export function resolvePreviousClosedMonthlyWindow(
  asOfDate?: string,
  dueDays: number = DEFAULT_BILLING_DUE_DAYS
): CalendarMonthlyCycleWindow {
  const effectiveAsOf = asOfDate?.trim() || getBrazilDateStr();
  return resolvePreviousClosedMonthlyCycle(effectiveAsOf, dueDays);
}

export function listBiweeklyWindowsBetween(
  startIsoDate: string,
  endIsoDate: string,
  dueDays: number = DEFAULT_BILLING_DUE_DAYS
): CalendarBiweeklyCycleWindow[] {
  return listCalendarBiweeklyCyclesInRange(startIsoDate, endIsoDate, dueDays);
}

export function listMonthlyWindowsBetween(
  startIsoDate: string,
  endIsoDate: string,
  dueDays: number = DEFAULT_BILLING_DUE_DAYS
): CalendarMonthlyCycleWindow[] {
  return listCalendarMonthlyCyclesInRange(startIsoDate, endIsoDate, dueDays);
}

/**
 * Planeja com segurança as janelas de ciclos encerrados para um quiosque em [rangeStartDate .. asOfDate],
 * garantindo transição segura de `quinzenal` -> `mensal`:
 * - Se um mês já possui ciclo quinzenal (Q1/Q2) emitido, o mês é concluído em regime quinzenal (Q2),
 *   sem gerar ciclo mensal sobreposto.
 * - O primeiro ciclo mensal ('YYYY-MM') só é planejado para meses encerrados sem ciclos quinzenais prévios.
 * - Períodos anteriores a `billingStartedAtDate` só entram caso já exista ciclo ou fechamento desvinculado.
 */
export function planKioskClosedBillingWindows(params: {
  kioskBillingFrequency: BillingFrequency;
  billingStartedAtDate: string;
  existingCycles: KioskBillingCycleRecord[];
  unlinkedClosingDates?: string[];
  asOfDate: string;
  lookbackMonths?: number;
  dueDays?: number;
}): CalendarBillingCycleWindow[] {
  const dueDays = params.dueDays ?? DEFAULT_BILLING_DUE_DAYS;
  const lookbackMonths = Math.max(0, Math.min(12, Math.floor(params.lookbackMonths ?? 3)));
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((params.asOfDate || '').trim());
  if (!match) {
    throw new Error(`Data asOfDate inválida para planejamento de ciclos: "${params.asOfDate}".`);
  }

  const asOfYear = Number(match[1]);
  const asOfMonth = Number(match[2]);
  const startMonthDt = new Date(Date.UTC(asOfYear, asOfMonth - 1 - lookbackMonths, 1));
  const rangeStartDate = `${startMonthDt.getUTCFullYear()}-${String(
    startMonthDt.getUTCMonth() + 1
  ).padStart(2, '0')}-01`;

  const monthWindows = listCalendarMonthlyCyclesInRange(rangeStartDate, params.asOfDate, dueDays);
  const nonCancelledCycles = params.existingCycles.filter((c) => c.status !== 'cancelado');
  const unlinkedDates = params.unlinkedClosingDates || [];
  const planned: CalendarBillingCycleWindow[] = [];

  for (const monthWin of monthWindows) {
    const q1Win = resolveCalendarBiweeklyCycle(monthWin.periodStartDate, dueDays);
    const q2Win = resolveCalendarBiweeklyCycle(`${monthWin.cycleKey}-16`, dueDays);

    const existingBiweeklyInMonth = nonCancelledCycles.filter(
      (c) =>
        c.cycleKey === q1Win.cycleKey ||
        c.cycleKey === q2Win.cycleKey ||
        (c.billingFrequency === 'quinzenal' &&
          c.periodStartDate <= monthWin.periodEndDate &&
          c.periodEndDate >= monthWin.periodStartDate)
    );

    const existingMonthlyInMonth = nonCancelledCycles.find(
      (c) => c.cycleKey === monthWin.cycleKey
    );

    const hasUnlinkedInRange = (startDate: string, endDate: string) =>
      unlinkedDates.some((d) => d >= startDate && d <= endDate);

    if (existingBiweeklyInMonth.length > 0) {
      for (const halfWin of [q1Win, q2Win]) {
        const alreadyExists = existingBiweeklyInMonth.some((c) => c.cycleKey === halfWin.cycleKey);
        const isClosed = halfWin.periodEndDate < params.asOfDate;
        const withinKioskTenure =
          halfWin.periodEndDate >= params.billingStartedAtDate ||
          hasUnlinkedInRange(halfWin.periodStartDate, halfWin.periodEndDate);
        if (isClosed && (alreadyExists || withinKioskTenure)) {
          planned.push(halfWin);
        }
      }
      continue;
    }

    if (existingMonthlyInMonth) {
      if (monthWin.periodEndDate < params.asOfDate) {
        planned.push(monthWin);
      }
      continue;
    }

    if (params.kioskBillingFrequency === 'mensal') {
      const isClosed = monthWin.periodEndDate < params.asOfDate;
      const withinKioskTenure =
        monthWin.periodEndDate >= params.billingStartedAtDate ||
        hasUnlinkedInRange(monthWin.periodStartDate, monthWin.periodEndDate);
      if (isClosed && withinKioskTenure) {
        planned.push(monthWin);
      }
    } else {
      for (const halfWin of [q1Win, q2Win]) {
        const isClosed = halfWin.periodEndDate < params.asOfDate;
        const withinKioskTenure =
          halfWin.periodEndDate >= params.billingStartedAtDate ||
          hasUnlinkedInRange(halfWin.periodStartDate, halfWin.periodEndDate);
        if (isClosed && withinKioskTenure) {
          planned.push(halfWin);
        }
      }
    }
  }

  return planned;
}

/**
 * Gera ou reprocessa de forma atômica e idempotente o demonstrativo quinzenal de um quiosque.
 * - Preserva `billing_frequency = 'quinzenal'` sem alteração automática após 90 dias.
 * - Não executa suspensão nem envio de notificações.
 */
export async function generateBiweeklyCycleForKiosk(
  storage: IOperationsStorage,
  params: GenerateKioskBiweeklyCycleParams
): Promise<GenerateKioskBiweeklyCycleResult> {
  const cleanKioskId = String(params.kioskId || '').trim();
  if (!cleanKioskId) {
    throw new Error('kioskId é obrigatório para gerar o demonstrativo quinzenal.');
  }

  const { window, asOfDate, asOfMs } = resolveTargetBiweeklyWindow({
    cycleKey: params.cycleKey,
    referenceDate: params.referenceDate,
    asOfDate: params.asOfDate,
    asOfMs: params.asOfMs,
    dueDays: params.dueDays,
  });

  const billingFrequency: BillingFrequency = 'quinzenal';

  const outcome = await storage.upsertBillingCycleAtomic({
    kioskId: cleanKioskId,
    cycleKey: window.cycleKey,
    billingFrequency,
    periodStartDate: window.periodStartDate,
    periodEndDate: window.periodEndDate,
    periodStartMs: window.periodStartMs,
    periodEndMs: window.periodEndMs,
    issuedDate: window.issuedDate,
    dueDate: window.dueDate,
    asOfDate,
    asOfMs,
    nowMs: params.asOfMs ?? Date.now(),
    notes: params.notes,
  });

  return {
    ...outcome,
    window,
  };
}

/**
 * Gera ou reprocessa de forma atômica e idempotente o demonstrativo (quinzenal ou mensal) de um quiosque,
 * respeitando a periodicidade configurada no quiosque e impedindo sobreposição durante transições.
 */
export async function generateBillingCycleForKiosk(
  storage: IOperationsStorage,
  params: GenerateKioskBillingCycleParams
): Promise<GenerateKioskBillingCycleResult> {
  const cleanKioskId = String(params.kioskId || '').trim();
  if (!cleanKioskId) {
    throw new Error('kioskId é obrigatório para gerar o demonstrativo de cobrança.');
  }

  const cleanCycleKey = params.cycleKey?.trim();
  let effectiveFrequency: BillingFrequency | undefined = params.billingFrequency;
  if (cleanCycleKey && isCycleKeyBiweekly(cleanCycleKey)) {
    effectiveFrequency = 'quinzenal';
  } else if (cleanCycleKey && isCycleKeyMonthly(cleanCycleKey)) {
    effectiveFrequency = 'mensal';
  } else if (!effectiveFrequency) {
    const meta = storage.getKioskBillingMetadata
      ? await storage.getKioskBillingMetadata(cleanKioskId)
      : null;
    effectiveFrequency = meta?.billingFrequency || 'quinzenal';
  }

  const { window, asOfDate, asOfMs } = resolveTargetBillingWindow({
    cycleKey: cleanCycleKey,
    referenceDate: params.referenceDate,
    billingFrequency: effectiveFrequency,
    asOfDate: params.asOfDate,
    asOfMs: params.asOfMs,
    dueDays: params.dueDays,
  });

  const existingCycles = await storage.getBillingCycles({ kioskId: cleanKioskId, limit: 300 });
  const sameKeyExisting = existingCycles.find((c) => c.cycleKey === window.cycleKey);
  if (!sameKeyExisting) {
    const overlapping = existingCycles.find(
      (c) =>
        c.status !== 'cancelado' &&
        c.periodStartDate <= window.periodEndDate &&
        c.periodEndDate >= window.periodStartDate
    );
    if (overlapping) {
      throw new Error(
        `Conflito de período de cobrança: o quiosque já possui o ciclo ${overlapping.cycleKey} (${overlapping.periodStartDate} a ${overlapping.periodEndDate}) sobrepondo ${window.periodStartDate} a ${window.periodEndDate}.`
      );
    }
  }

  const outcome = await storage.upsertBillingCycleAtomic({
    kioskId: cleanKioskId,
    cycleKey: window.cycleKey,
    billingFrequency: window.billingFrequency,
    periodStartDate: window.periodStartDate,
    periodEndDate: window.periodEndDate,
    periodStartMs: window.periodStartMs,
    periodEndMs: window.periodEndMs,
    issuedDate: window.issuedDate,
    dueDate: window.dueDate,
    asOfDate,
    asOfMs,
    nowMs: params.asOfMs ?? Date.now(),
    notes: params.notes,
  });

  return {
    ...outcome,
    window,
  };
}

/**
 * Reprocessamento seguro e idempotente de um demonstrativo quinzenal existente (ou pendente).
 * Nunca cria registros duplicados para o mesmo quiosque e ciclo.
 */
export async function reprocessBiweeklyCycle(
  storage: IOperationsStorage,
  params: ReprocessBiweeklyCycleParams
): Promise<GenerateKioskBiweeklyCycleResult> {
  return generateBiweeklyCycleForKiosk(storage, params);
}

/**
 * Gera ou reprocessa em lote os demonstrativos quinzenais de todos os quiosques elegíveis para o período.
 * Opcionalmente atualiza também os status dos ciclos já emitidos conforme saldo e vencimento.
 */
export async function generateBiweeklyCyclesBatch(
  storage: IOperationsStorage,
  params: GenerateBiweeklyBatchParams = {}
): Promise<GenerateBiweeklyBatchResult> {
  const { window, asOfDate, asOfMs } = resolveTargetBiweeklyWindow({
    cycleKey: params.cycleKey,
    referenceDate: params.referenceDate,
    asOfDate: params.asOfDate,
    asOfMs: params.asOfMs,
    dueDays: params.dueDays,
  });

  const kioskIds =
    Array.isArray(params.kioskIds) && params.kioskIds.length > 0
      ? Array.from(new Set(params.kioskIds.map((id) => String(id || '').trim()).filter(Boolean)))
      : storage.listKioskIdsForBilling
        ? await storage.listKioskIdsForBilling({
            periodStartDate: window.periodStartDate,
            periodEndDate: window.periodEndDate,
          })
        : (await storage.getKiosks()).map((k) => k.id);

  const results: GenerateKioskBiweeklyCycleResult[] = [];
  let createdCount = 0;
  let updatedCount = 0;
  let unchangedCount = 0;

  for (const kioskId of kioskIds) {
    const res = await generateBiweeklyCycleForKiosk(storage, {
      kioskId,
      cycleKey: window.cycleKey,
      asOfDate,
      asOfMs,
      dueDays: params.dueDays,
    });

    if (res.created) createdCount += 1;
    else if (res.updated) updatedCount += 1;
    else unchangedCount += 1;

    results.push(res);
  }

  let statusRefreshOutcome: RefreshBillingCycleStatusesOutcome | null = null;
  if (params.refreshExistingStatuses) {
    statusRefreshOutcome = await storage.recalculateBillingCycleStatusesAtomic({
      asOfDate,
      asOfMs,
    });
  }

  return {
    window,
    asOfDate,
    processedKiosks: kioskIds.length,
    createdCount,
    updatedCount,
    unchangedCount,
    statusRefreshOutcome,
    results,
  };
}

/**
 * Executa geração automática e catch-up de ciclos quinzenais e mensais por quiosque,
 * respeitando a periodicidade individual, sem alterar `billing_frequency` automaticamente após 90 dias,
 * com proteção contra concorrência (lock distribuído no PostgreSQL quando disponível) e transição segura.
 */
export async function runBillingCyclesCatchupAndRefresh(
  storage: IOperationsStorage,
  params: RunBillingCatchupParams = {}
): Promise<RunBillingCatchupResult> {
  const nowMs = params.asOfMs ?? Date.now();
  const asOfDate = params.asOfDate?.trim() || getBrazilDateStr(nowMs);
  const dueDays = params.dueDays ?? DEFAULT_BILLING_DUE_DAYS;
  const lookbackMonths = Math.max(0, Math.min(12, Math.floor(params.lookbackMonths ?? 3)));

  const execute = async (): Promise<Omit<RunBillingCatchupResult, 'lockAcquired'>> => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(asOfDate);
    if (!match) {
      throw new Error(`Data asOfDate inválida: "${asOfDate}". Use YYYY-MM-DD.`);
    }
    const lookbackStartDt = new Date(
      Date.UTC(Number(match[1]), Number(match[2]) - 1 - lookbackMonths, 1)
    );
    const rangeStartDate = `${lookbackStartDt.getUTCFullYear()}-${String(
      lookbackStartDt.getUTCMonth() + 1
    ).padStart(2, '0')}-01`;

    const kioskIds =
      Array.isArray(params.kioskIds) && params.kioskIds.length > 0
        ? Array.from(new Set(params.kioskIds.map((id) => String(id || '').trim()).filter(Boolean)))
        : storage.listKioskIdsForBilling
          ? await storage.listKioskIdsForBilling({
              periodStartDate: rangeStartDate,
              periodEndDate: asOfDate,
            })
          : (await storage.getKiosks()).map((k) => k.id);

    const results: GenerateKioskBillingCycleResult[] = [];
    let processedWindows = 0;
    let createdCount = 0;
    let updatedCount = 0;
    let unchangedCount = 0;
    let skippedOverlapCount = 0;

    for (const kioskId of kioskIds) {
      const meta = storage.getKioskBillingMetadata
        ? await storage.getKioskBillingMetadata(kioskId)
        : null;
      if (!meta || meta.deletedAt !== null) {
        continue;
      }

      const billingStartedAtDate = getBrazilDateStr(meta.billingStartedAt);
      const existingCycles = await storage.getBillingCycles({ kioskId, limit: 300 });

      let unlinkedClosingDates: string[] = [];
      try {
        const history = await storage.getKioskFinancialHistory(kioskId, {
          startDate: rangeStartDate,
          endDate: asOfDate,
          limit: 500,
        });
        unlinkedClosingDates = history.sales
          .filter((s) => !s.billingCycleId)
          .map((s) => s.date);
      } catch {
        unlinkedClosingDates = [];
      }

      const plannedWindows = planKioskClosedBillingWindows({
        kioskBillingFrequency: meta.billingFrequency,
        billingStartedAtDate,
        existingCycles,
        unlinkedClosingDates,
        asOfDate,
        lookbackMonths,
        dueDays,
      });

      for (const win of plannedWindows) {
        processedWindows += 1;
        try {
          const res = await storage.upsertBillingCycleAtomic({
            kioskId,
            cycleKey: win.cycleKey,
            billingFrequency: win.billingFrequency,
            periodStartDate: win.periodStartDate,
            periodEndDate: win.periodEndDate,
            periodStartMs: win.periodStartMs,
            periodEndMs: win.periodEndMs,
            issuedDate: win.issuedDate,
            dueDate: win.dueDate,
            asOfDate,
            asOfMs: nowMs,
            nowMs,
          });

          if (res.created) createdCount += 1;
          else if (res.updated) updatedCount += 1;
          else unchangedCount += 1;

          results.push({
            ...res,
            window: win,
          });
        } catch (err: any) {
          const msg = String(err?.message || err);
          if (msg.includes('Conflito de período de cobrança')) {
            skippedOverlapCount += 1;
            continue;
          }
          throw err;
        }
      }
    }

    let statusRefreshOutcome: RefreshBillingCycleStatusesOutcome | null = null;
    if (params.refreshExistingStatuses !== false) {
      statusRefreshOutcome = await storage.recalculateBillingCycleStatusesAtomic({
        kioskId: kioskIds.length === 1 ? kioskIds[0] : undefined,
        asOfDate,
        asOfMs: nowMs,
        syncKioskBillingStatus: true,
      });
    }

    return {
      asOfDate,
      processedKiosks: kioskIds.length,
      processedWindows,
      createdCount,
      updatedCount,
      unchangedCount,
      skippedOverlapCount,
      statusRefreshOutcome,
      results,
    };
  };

  if (!params.skipDistributedLock && typeof storage.runWithBillingSchedulerLock === 'function') {
    const lockOutcome = await storage.runWithBillingSchedulerLock(execute);
    if (!lockOutcome.acquired || !lockOutcome.result) {
      return {
        lockAcquired: false,
        asOfDate,
        processedKiosks: 0,
        processedWindows: 0,
        createdCount: 0,
        updatedCount: 0,
        unchangedCount: 0,
        skippedOverlapCount: 0,
        statusRefreshOutcome: null,
        results: [],
      };
    }
    return {
      lockAcquired: true,
      ...lockOutcome.result,
    };
  }

  const outcome = await execute();
  return {
    lockAcquired: true,
    ...outcome,
  };
}

/**
 * Atualiza os status dos ciclos conforme pagamentos confirmados, saldo devedor e data de vencimento
 * (`aberto`, `emitido`, `parcialmente_pago`, `pago`, `vencido`, `sem_movimento`),
 * sem aplicar suspensão operacional ou disparar avisos/e-mails.
 */
export async function refreshBiweeklyCycleStatuses(
  storage: IOperationsStorage,
  params: RefreshBiweeklyStatusesParams = {}
): Promise<RefreshBillingCycleStatusesOutcome> {
  const asOfMs = params.asOfMs ?? Date.now();
  const asOfDate = params.asOfDate?.trim() || getBrazilDateStr(asOfMs);
  return storage.recalculateBillingCycleStatusesAtomic({
    kioskId: params.kioskId,
    cycleKey: params.cycleKey,
    asOfDate,
    asOfMs,
  });
}

export async function listKioskBillingStatements(
  storage: IOperationsStorage,
  filters?: {
    kioskId?: string;
    cycleKey?: string;
    status?: BillingCycleStatus;
    limit?: number;
  }
): Promise<KioskBillingCycleRecord[]> {
  return storage.getBillingCycles(filters);
}
