/**
 * PRAIAPAY — Agendador Automático do Motor de Ciclos de Cobrança (Quinzenal e Mensal)
 *
 * Responsabilidades:
 * 1. Executar catch-up inicial após prontidão do esquema do banco de dados.
 * 2. Executar varreduras periódicas para emitir ciclos quinzenais/mensais encerrados e atualizar status.
 * 3. Prevenir execução paralela no mesmo processo (mutex single-flight) e entre réplicas (lock no PostgreSQL).
 * 4. Permitir encerramento limpo (`stop()`) durante `SIGINT` / `SIGTERM`.
 *
 * Restrições preservadas:
 * - Nunca altera `billing_frequency` de `'quinzenal'` para `'mensal'` automaticamente após 90 dias.
 * - Não executa cobranças externas nem envia e-mails.
 */

import type { IOperationsStorage } from './storage/IOperationsStorage.js';
import {
  runBillingCyclesCatchupAndRefresh,
  type RunBillingCatchupResult,
} from './billingCycleEngineService.js';
import { evaluateAndDispatchBillingNotices } from './billingNoticeService.js';
import { sanitizeErrorMessage } from './utils/sensitiveRedaction.js';

export const DEFAULT_BILLING_SCHEDULER_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_BILLING_SCHEDULER_INITIAL_DELAY_MS = 5000;

export interface BillingSchedulerOptions {
  storage: IOperationsStorage;
  intervalMs?: number;
  initialDelayMs?: number;
  lookbackMonths?: number;
  asOfDateProvider?: () => string | undefined;
  onError?: (message: string) => void;
}

export interface BillingSchedulerHandle {
  runNow: (reason?: string) => Promise<RunBillingCatchupResult | null>;
  stop: () => Promise<void>;
  isRunning: () => boolean;
}

export function resolveBillingSchedulerIntervalMs(rawValue?: string | number): number {
  const parsed = Number(rawValue ?? process.env.PRAIAPAY_BILLING_SCHEDULER_INTERVAL_MS);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_BILLING_SCHEDULER_INTERVAL_MS;
  }
  return Math.max(500, Math.floor(parsed));
}

export function startBillingScheduler(options: BillingSchedulerOptions): BillingSchedulerHandle {
  const intervalMs = Math.max(250, Math.floor(options.intervalMs ?? resolveBillingSchedulerIntervalMs()));
  const initialDelayMs = Math.max(
    0,
    Math.floor(options.initialDelayMs ?? DEFAULT_BILLING_SCHEDULER_INITIAL_DELAY_MS)
  );
  const lookbackMonths = Math.max(0, Math.min(12, Math.floor(options.lookbackMonths ?? 3)));

  let stopped = false;
  let inFlightRun: Promise<RunBillingCatchupResult | null> | null = null;
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;

  const runNow = async (reason = 'manual'): Promise<RunBillingCatchupResult | null> => {
    if (stopped) return null;
    if (inFlightRun) {
      return inFlightRun;
    }

    inFlightRun = (async () => {
      try {
        const asOfDate = options.asOfDateProvider ? options.asOfDateProvider() : undefined;
        const result = await runBillingCyclesCatchupAndRefresh(options.storage, {
          asOfDate,
          lookbackMonths,
          refreshExistingStatuses: true,
        });

        if (result.lockAcquired && (result.createdCount > 0 || result.updatedCount > 0)) {
          console.log(
            `[BillingScheduler:${reason}] Ciclos processados (data=${result.asOfDate}): criados=${result.createdCount}, atualizados=${result.updatedCount}, inalterados=${result.unchangedCount}.`
          );
        }

        if (
          result.lockAcquired &&
          typeof options.storage.upsertBillingNoticeIdempotentAtomic === 'function'
        ) {
          try {
            const noticeResult = await evaluateAndDispatchBillingNotices(options.storage, {
              asOfDate: result.asOfDate,
              channels: ['in_app', 'email'],
              triggerSource: 'scheduler',
            });
            if (noticeResult.createdCount > 0 || noticeResult.failedCount > 0) {
              console.log(
                `[BillingScheduler:${reason}] Avisos avaliados (data=${noticeResult.asOfDate}): criados=${noticeResult.createdCount}, enviados=${noticeResult.sentCount}, falhas=${noticeResult.failedCount}, nao_configurado=${noticeResult.unconfiguredCount}.`
              );
            }
          } catch (noticeErr: any) {
            const noticeMsg = sanitizeErrorMessage(
              noticeErr,
              'Erro ao avaliar avisos de cobrança no agendador.'
            );
            if (options.onError) {
              options.onError(noticeMsg);
            } else {
              console.error(`[BillingScheduler:${reason}] ${noticeMsg}`);
            }
          }
        }
        return result;
      } catch (err: any) {
        const msg = sanitizeErrorMessage(err, 'Erro na execução do agendador de cobrança.');
        if (options.onError) {
          options.onError(msg);
        } else {
          console.error(`[BillingScheduler:${reason}] ${msg}`);
        }
        return null;
      } finally {
        inFlightRun = null;
      }
    })();

    return inFlightRun;
  };

  if (initialDelayMs === 0) {
    void runNow('startup');
  } else {
    initialTimer = setTimeout(() => {
      initialTimer = null;
      void runNow('startup');
    }, initialDelayMs);
    initialTimer.unref?.();
  }

  intervalTimer = setInterval(() => {
    void runNow('interval');
  }, intervalMs);
  intervalTimer.unref?.();

  const stop = async (): Promise<void> => {
    stopped = true;
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
    if (inFlightRun) {
      await inFlightRun.catch(() => null);
    }
  };

  return {
    runNow,
    stop,
    isRunning: () => inFlightRun !== null,
  };
}
