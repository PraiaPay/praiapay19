/**
 * PRAIAPAY — Serviço Operacional de Avisos de Cobrança e Inadimplência (Pendência 3)
 *
 * Responsabilidades:
 * 1. Avaliar ciclos de cobrança (quinzenais e mensais) e emitir os 7 tipos canônicos de avisos:
 *    - emissao
 *    - lembrete_vencimento (D-2 até D0 antes do vencimento)
 *    - atraso_d1 (1 a 6 dias após vencimento)
 *    - atraso_d7 (7 a 11 dias após vencimento)
 *    - atraso_d12 (12+ dias após vencimento, pré-suspensão sem suspender antes de 15 dias)
 *    - suspensao_inadimplencia (somente após suspensão operacional efetiva >= 15 dias)
 *    - regularizacao (após quitação de ciclo vencido/notificado/suspenso)
 * 2. Persistência idempotente em `kiosk_billing_notices` via `dedup_key` UNIQUE e claim atômico
 *    (zero duplicidade sob reprocessamento ou concorrência).
 * 3. Integração desacoplada com `adminEmailService`: por segurança, envio externo de e-mails
 *    permanece desativado por padrão (`PRAIAPAY_BILLING_EMAIL_ENABLED !== 'true'`), registrando
 *    status `'nao_configurado'` sem disparar chamadas HTTP externas reais, exceto quando
 *    dispatcher customizado (mock) for injetado em testes ou quando explicitamente autorizado.
 * 4. Registro auditável (`admin_audit_log`) sem exposição de segredos ou credenciais.
 */

import { adminEmailService } from './adminEmailService.js';
import type {
  BillingNoticeChannel,
  BillingNoticeType,
  IOperationsStorage,
  KioskBillingCycleRecord,
  KioskBillingNoticeRecord,
} from './storage/IOperationsStorage.js';
import {
  DEFAULT_DELINQUENCY_SUSPENSION_DAYS,
  addCalendarDaysIso,
  calculateDaysPastDue,
} from './utils/financialMath.js';
import { getBrazilDateStr } from '../utils/brazilTime.js';
import { maskEmail, sanitizeErrorMessage } from './utils/sensitiveRedaction.js';

export const ALL_BILLING_NOTICE_TYPES: readonly BillingNoticeType[] = [
  'emissao',
  'lembrete_vencimento',
  'atraso_d1',
  'atraso_d7',
  'atraso_d12',
  'suspensao_inadimplencia',
  'regularizacao',
];

const PRIOR_WARNING_OR_DELINQUENCY_TYPES = new Set<BillingNoticeType>([
  'lembrete_vencimento',
  'atraso_d1',
  'atraso_d7',
  'atraso_d12',
  'suspensao_inadimplencia',
]);

function formatIsoDateBR(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((isoDate || '').trim());
  if (!match) return isoDate;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

function formatBRL(value: number): string {
  return `R$ ${(Number.isFinite(value) ? value : 0).toFixed(2).replace('.', ',')}`;
}

function isValidEmailAddress(email?: string | null): boolean {
  if (!email) return false;
  const clean = email.trim();
  if (!clean || /[\r\n]/.test(clean)) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean);
}

/**
 * Regra pura e determinística dos 7 tipos de aviso de cobrança por ciclo.
 * Preserva estritamente:
 * - Vencimento em 5 dias corridos após o fechamento do ciclo.
 * - Suspensão operacional somente a partir de 15 dias corridos de atraso (`DEFAULT_DELINQUENCY_SUSPENSION_DAYS`).
 */
export function determineDueBillingNoticeTypes(params: {
  cycle: KioskBillingCycleRecord;
  asOfDate: string;
  kioskStatus?: string | null;
  kioskBillingStatus?: string | null;
  existingNoticeTypes?: Iterable<BillingNoticeType>;
  wasSuspendedOrDelinquent?: boolean;
  suspensionDays?: number;
}): BillingNoticeType[] {
  const { cycle, asOfDate } = params;
  if (
    cycle.status === 'cancelado' ||
    cycle.status === 'sem_movimento' ||
    cycle.status === 'aberto'
  ) {
    return [];
  }

  const existingSet = new Set<BillingNoticeType>(params.existingNoticeTypes || []);
  const suspensionDays = Math.max(
    1,
    Math.floor(params.suspensionDays ?? DEFAULT_DELINQUENCY_SUSPENSION_DAYS)
  );

  // Ciclo quitado (ou saldo zero com comissão líquida devida)
  if (cycle.status === 'pago' || (cycle.remainingAmount <= 0 && cycle.netCommissionDue > 0)) {
    const hadPriorWarning = Array.from(existingSet).some((t) =>
      PRIOR_WARNING_OR_DELINQUENCY_TYPES.has(t)
    );
    const settledAfterDue = asOfDate > cycle.dueDate;
    const hadSuspensionHistory =
      cycle.suspendedAt !== null || Boolean(params.wasSuspendedOrDelinquent);

    if (hadPriorWarning || settledAfterDue || hadSuspensionHistory) {
      return ['regularizacao'];
    }
    return [];
  }

  // Sem saldo devedor restante em status não pago não gera cobrança adicional
  if (cycle.remainingAmount <= 0) {
    return [];
  }

  const dueTypes: BillingNoticeType[] = [];

  if (asOfDate >= cycle.issuedDate) {
    dueTypes.push('emissao');
  }

  const daysPastDue = calculateDaysPastDue(cycle.dueDate, asOfDate);

  if (daysPastDue === 0) {
    const warningStartDate = addCalendarDaysIso(cycle.dueDate, -2);
    if (
      asOfDate >= cycle.issuedDate &&
      asOfDate >= warningStartDate &&
      asOfDate <= cycle.dueDate
    ) {
      dueTypes.push('lembrete_vencimento');
    }
  } else if (daysPastDue >= 1 && daysPastDue < 7) {
    dueTypes.push('atraso_d1');
  } else if (daysPastDue >= 7 && daysPastDue < 12) {
    dueTypes.push('atraso_d7');
  } else if (daysPastDue >= 12) {
    dueTypes.push('atraso_d12');
  }

  const isCycleSuspended = cycle.status === 'inadimplente_suspenso';
  const isKioskSuspendedForDelinquency =
    params.kioskStatus === 'suspenso' &&
    params.kioskBillingStatus === 'suspenso_inadimplencia' &&
    daysPastDue >= suspensionDays;

  if (isCycleSuspended || isKioskSuspendedForDelinquency) {
    dueTypes.push('suspensao_inadimplencia');
  }

  return dueTypes;
}

export interface BuiltBillingNoticeContent {
  title: string;
  message: string;
  emailSubject: string;
  emailTextBody: string;
}

export function buildBillingNoticeContent(params: {
  noticeType: BillingNoticeType;
  kioskName: string;
  kioskCode?: string;
  cycle: KioskBillingCycleRecord;
  asOfDate: string;
}): BuiltBillingNoticeContent {
  const { noticeType, kioskName, kioskCode, cycle, asOfDate } = params;
  const kioskLabel = kioskCode ? `${kioskName} (${kioskCode})` : kioskName;
  const periodLabel = `${formatIsoDateBR(cycle.periodStartDate)} a ${formatIsoDateBR(cycle.periodEndDate)}`;
  const dueDateLabel = formatIsoDateBR(cycle.dueDate);
  const netDueLabel = formatBRL(cycle.netCommissionDue);
  const remainingLabel = formatBRL(cycle.remainingAmount);
  const daysPastDue = calculateDaysPastDue(cycle.dueDate, asOfDate);

  let title = '';
  let message = '';

  switch (noticeType) {
    case 'emissao':
      title = `Demonstrativo de comissão emitido — Ciclo ${cycle.cycleKey}`;
      message = `O demonstrativo de comissão do quiosque ${kioskLabel} referente ao período ${periodLabel} foi emitido no valor líquido de ${netDueLabel} (saldo em aberto: ${remainingLabel}), com vencimento em ${dueDateLabel}.`;
      break;
    case 'lembrete_vencimento':
      title = `Lembrete de vencimento — Ciclo ${cycle.cycleKey}`;
      message = `Lembrete: o demonstrativo de comissão do quiosque ${kioskLabel} (ciclo ${cycle.cycleKey}) vence em ${dueDateLabel}. Saldo em aberto: ${remainingLabel}.`;
      break;
    case 'atraso_d1':
      title = `Cobrança em atraso (1+ dia) — Ciclo ${cycle.cycleKey}`;
      message = `O demonstrativo do quiosque ${kioskLabel} (ciclo ${cycle.cycleKey}, vencido em ${dueDateLabel}) está com ${daysPastDue} dia(s) de atraso. Saldo pendente: ${remainingLabel}.`;
      break;
    case 'atraso_d7':
      title = `Cobrança em atraso (7+ dias) — Ciclo ${cycle.cycleKey}`;
      message = `Aviso de atraso: o ciclo ${cycle.cycleKey} do quiosque ${kioskLabel} completou ${daysPastDue} dia(s) após o vencimento (${dueDateLabel}). Saldo pendente: ${remainingLabel}. Regularize para evitar suspensão operacional após 15 dias.`;
      break;
    case 'atraso_d12':
      title = `Aviso pré-suspensão (12+ dias de atraso) — Ciclo ${cycle.cycleKey}`;
      message = `Aviso importante: o ciclo ${cycle.cycleKey} do quiosque ${kioskLabel} completou ${daysPastDue} dia(s) de atraso após ${dueDateLabel} (saldo: ${remainingLabel}). Caso não haja quitação até o 15º dia de atraso, as operações de novos pedidos serão suspensas seletivamente, preservando demonstrativos e exportação financeira.`;
      break;
    case 'suspensao_inadimplencia':
      title = `Suspensão operacional por inadimplência — Ciclo ${cycle.cycleKey}`;
      message = `O quiosque ${kioskLabel} teve novas comandas e pedidos suspensos por inadimplência no ciclo ${cycle.cycleKey} (vencido em ${dueDateLabel}, saldo: ${remainingLabel}). O acesso ao painel financeiro, demonstrativos, histórico e exportação JSON/CSV permanece liberado para proprietário e gerente.`;
      break;
    case 'regularizacao':
      title = `Cobrança regularizada — Ciclo ${cycle.cycleKey}`;
      message = `Confirmamos a regularização integral do ciclo ${cycle.cycleKey} do quiosque ${kioskLabel} (valor líquido ${netDueLabel}). Caso não existam outros ciclos vencidos há 15 dias ou mais, a operação é restabelecida normalmente.`;
      break;
  }

  const emailSubject = `PraiaPay — ${title}`;
  const emailTextBody = [
    `Quiosque: ${kioskLabel}`,
    `Ciclo: ${cycle.cycleKey} (${periodLabel})`,
    `Vencimento: ${dueDateLabel}`,
    '',
    message,
    '',
    'Observação: Demonstrativos, histórico de vendas e exportações continuam acessíveis no portal financeiro do quiosque.',
  ].join('\n');

  return {
    title,
    message,
    emailSubject,
    emailTextBody,
  };
}

export interface EvaluateBillingNoticesParams {
  kioskId?: string;
  cycleId?: string;
  asOfDate?: string;
  asOfMs?: number;
  channels?: BillingNoticeChannel[];
  retryFailed?: boolean;
  retryUnconfigured?: boolean;
  suspensionDays?: number;
  performedByAdminId?: string;
  performedByAdminName?: string;
  performedByAdminEmail?: string;
  triggerSource?: 'scheduler' | 'admin_manual' | 'admin_billing_action';
  recordSummaryAudit?: boolean;
  ipAddress?: string | null;
}

export interface BillingNoticeDispatchFailure {
  noticeId: string;
  kioskId: string;
  cycleId: string;
  noticeType: BillingNoticeType;
  errorCode: string;
  errorMessage: string;
}

export interface EvaluateBillingNoticesResult {
  asOfDate: string;
  evaluatedKiosksCount: number;
  evaluatedCyclesCount: number;
  createdCount: number;
  alreadyExistedCount: number;
  sentCount: number;
  failedCount: number;
  unconfiguredCount: number;
  externalEmailEnabled: boolean;
  notices: KioskBillingNoticeRecord[];
  failures: BillingNoticeDispatchFailure[];
}

export async function evaluateAndDispatchBillingNotices(
  storage: IOperationsStorage,
  params?: EvaluateBillingNoticesParams
): Promise<EvaluateBillingNoticesResult> {
  if (
    typeof storage.upsertBillingNoticeIdempotentAtomic !== 'function' ||
    typeof storage.updateBillingNoticeDeliveryStatusAtomic !== 'function' ||
    typeof storage.listKioskBillingNotices !== 'function'
  ) {
    throw new Error('Adaptador de armazenamento não suporta persistência de avisos de cobrança.');
  }

  const nowMs = params?.asOfMs ?? Date.now();
  const asOfDate = params?.asOfDate?.trim() || getBrazilDateStr(nowMs);
  const channels: BillingNoticeChannel[] =
    params?.channels && params.channels.length > 0 ? params.channels : ['in_app', 'email'];
  const retryFailed = Boolean(params?.retryFailed);
  const retryUnconfigured = Boolean(params?.retryUnconfigured);
  const suspensionDays = Math.max(
    1,
    Math.floor(params?.suspensionDays ?? DEFAULT_DELINQUENCY_SUSPENSION_DAYS)
  );
  const externalEmailEnabled = adminEmailService.isBillingExternalDeliveryEnabled();

  const targetKioskIds = params?.kioskId?.trim()
    ? [params.kioskId.trim()]
    : typeof storage.listKioskIdsForBilling === 'function'
    ? await storage.listKioskIdsForBilling()
    : (await storage.getKiosks()).map((k) => k.id);

  let evaluatedKiosksCount = 0;
  let evaluatedCyclesCount = 0;
  let createdCount = 0;
  let alreadyExistedCount = 0;
  let sentCount = 0;
  let failedCount = 0;
  let unconfiguredCount = 0;
  const emittedNotices: KioskBillingNoticeRecord[] = [];
  const failures: BillingNoticeDispatchFailure[] = [];

  const actorAdminId = params?.performedByAdminId?.trim() || 'system_billing_notices';
  const actorAdminName = params?.performedByAdminName?.trim() || 'Sistema PraiaPay';
  const actorAdminEmail =
    maskEmail(params?.performedByAdminEmail?.trim() || 'avisos@praiapay.local') ||
    'avisos@praiapay.local';

  for (const kioskId of targetKioskIds) {
    const kiosk = await storage.getKiosk(kioskId);
    if (!kiosk) continue;
    evaluatedKiosksCount += 1;

    const cycles = await storage.getBillingCycles({ kioskId, limit: 200 });
    const filteredCycles = params?.cycleId?.trim()
      ? cycles.filter((c) => c.id === params.cycleId!.trim())
      : cycles;

    const existingNotices = await storage.listKioskBillingNotices({
      kioskId,
      limit: 500,
    });
    const existingByCycle = new Map<string, Set<BillingNoticeType>>();
    for (const notice of existingNotices) {
      if (!existingByCycle.has(notice.cycleId)) {
        existingByCycle.set(notice.cycleId, new Set<BillingNoticeType>());
      }
      existingByCycle.get(notice.cycleId)!.add(notice.noticeType);
    }

    for (const cycle of filteredCycles) {
      evaluatedCyclesCount += 1;
      const dueNoticeTypes = determineDueBillingNoticeTypes({
        cycle,
        asOfDate,
        kioskStatus: kiosk.status || 'ativo',
        kioskBillingStatus: kiosk.billingStatus || 'regular',
        existingNoticeTypes: existingByCycle.get(cycle.id),
        suspensionDays,
      });

      for (const noticeType of dueNoticeTypes) {
        const content = buildBillingNoticeContent({
          noticeType,
          kioskName: kiosk.name,
          kioskCode: kiosk.code,
          cycle,
          asOfDate,
        });

        for (const channel of channels) {
          const dedupKey = `${cycle.id}:${noticeType}:${channel}`;

          if (channel === 'in_app') {
            const outcome = await storage.upsertBillingNoticeIdempotentAtomic({
              cycleId: cycle.id,
              kioskId,
              noticeType,
              channel: 'in_app',
              deliveryStatus: 'enviado',
              dedupKey,
              title: content.title,
              message: content.message,
              scheduledFor: nowMs,
              sentAt: nowMs,
              nowMs,
              claimForDispatch: false,
            });
            if (outcome.created) {
              createdCount += 1;
              sentCount += 1;
              emittedNotices.push(outcome.notice);
            } else {
              alreadyExistedCount += 1;
            }
            continue;
          }

          // Canal 'email'
          const recipientEmail = String(kiosk.email || '').trim();
          const hasValidEmail = isValidEmailAddress(recipientEmail);
          const canAttemptExternalEmail = externalEmailEnabled && hasValidEmail;

          if (!canAttemptExternalEmail) {
            const outcome = await storage.upsertBillingNoticeIdempotentAtomic({
              cycleId: cycle.id,
              kioskId,
              noticeType,
              channel: 'email',
              deliveryStatus: 'nao_configurado',
              dedupKey,
              title: content.title,
              message: content.message,
              scheduledFor: nowMs,
              sentAt: null,
              nowMs,
              claimForDispatch: false,
            });
            if (outcome.created) {
              createdCount += 1;
              unconfiguredCount += 1;
              emittedNotices.push(outcome.notice);
            } else {
              alreadyExistedCount += 1;
              if (outcome.notice.deliveryStatus === 'nao_configurado') {
                unconfiguredCount += 1;
              }
            }
            continue;
          }

          const claimOutcome = await storage.upsertBillingNoticeIdempotentAtomic({
            cycleId: cycle.id,
            kioskId,
            noticeType,
            channel: 'email',
            deliveryStatus: 'pendente',
            dedupKey,
            title: content.title,
            message: content.message,
            scheduledFor: nowMs,
            sentAt: null,
            nowMs,
            claimForDispatch: true,
            retryIfFailed: retryFailed,
            retryIfUnconfigured: retryUnconfigured,
          });

          if (claimOutcome.created) {
            createdCount += 1;
          } else {
            alreadyExistedCount += 1;
          }

          if (!claimOutcome.claimedForDispatch) {
            continue;
          }

          const dispatchRes = await adminEmailService.sendBillingNoticeEmail({
            toEmail: recipientEmail,
            recipientName: kiosk.managerName || kiosk.name,
            subject: content.emailSubject,
            textBody: content.emailTextBody,
          });

          if (dispatchRes.delivered) {
            const updated = await storage.updateBillingNoticeDeliveryStatusAtomic({
              noticeId: claimOutcome.notice.id,
              deliveryStatus: 'enviado',
              sentAt: Date.now(),
            });
            sentCount += 1;
            if (updated) emittedNotices.push(updated);

            if (typeof storage.recordAdminAuditLog === 'function') {
              await storage.recordAdminAuditLog({
                adminId: actorAdminId,
                adminName: actorAdminName,
                adminEmail: actorAdminEmail,
                targetType: 'billing_cycle',
                targetId: cycle.id,
                action: 'billing_notice_sent',
                previousState: {
                  noticeId: claimOutcome.notice.id,
                  deliveryStatus: 'pendente',
                },
                newState: {
                  noticeId: claimOutcome.notice.id,
                  kioskId,
                  noticeType,
                  channel: 'email',
                  deliveryStatus: 'enviado',
                  provider: dispatchRes.providerName || 'custom',
                  recipientEmail: maskEmail(recipientEmail),
                },
                justification: `Aviso de cobrança (${noticeType}) enviado por e-mail para o ciclo ${cycle.cycleKey}.`,
                ipAddress: params?.ipAddress || undefined,
              });
            }
          } else if (
            dispatchRes.errorCode === 'BILLING_EMAIL_DISABLED' ||
            dispatchRes.errorCode === 'EMAIL_SERVICE_NOT_CONFIGURED'
          ) {
            const updated = await storage.updateBillingNoticeDeliveryStatusAtomic({
              noticeId: claimOutcome.notice.id,
              deliveryStatus: 'nao_configurado',
              sentAt: null,
            });
            unconfiguredCount += 1;
            if (updated) emittedNotices.push(updated);
          } else {
            const safeErrorMsg = sanitizeErrorMessage(
              dispatchRes.errorMessage,
              'Falha ao enviar aviso de cobrança por e-mail.'
            );
            const errorCode = dispatchRes.errorCode || 'EMAIL_DISPATCH_FAILED';
            const updated = await storage.updateBillingNoticeDeliveryStatusAtomic({
              noticeId: claimOutcome.notice.id,
              deliveryStatus: 'falhou',
              sentAt: null,
            });
            failedCount += 1;
            if (updated) emittedNotices.push(updated);
            failures.push({
              noticeId: claimOutcome.notice.id,
              kioskId,
              cycleId: cycle.id,
              noticeType,
              errorCode,
              errorMessage: safeErrorMsg,
            });

            if (typeof storage.recordAdminAuditLog === 'function') {
              await storage.recordAdminAuditLog({
                adminId: actorAdminId,
                adminName: actorAdminName,
                adminEmail: actorAdminEmail,
                targetType: 'billing_cycle',
                targetId: cycle.id,
                action: 'billing_notice_failed',
                previousState: {
                  noticeId: claimOutcome.notice.id,
                  deliveryStatus: 'pendente',
                },
                newState: {
                  noticeId: claimOutcome.notice.id,
                  kioskId,
                  noticeType,
                  channel: 'email',
                  deliveryStatus: 'falhou',
                  errorCode,
                  errorMessage: safeErrorMsg,
                },
                justification: `Falha no envio de e-mail do aviso (${noticeType}) para o ciclo ${cycle.cycleKey}.`,
                ipAddress: params?.ipAddress || undefined,
              });
            }
          }
        }
      }
    }
  }

  const shouldRecordSummary =
    params?.recordSummaryAudit !== false &&
    (params?.triggerSource === 'admin_manual' || createdCount > 0 || failedCount > 0);

  if (shouldRecordSummary && typeof storage.recordAdminAuditLog === 'function') {
    await storage.recordAdminAuditLog({
      adminId: actorAdminId,
      adminName: actorAdminName,
      adminEmail: actorAdminEmail,
      targetType: params?.kioskId?.trim() ? 'kiosk' : 'billing_cycle',
      targetId: params?.kioskId?.trim() || `notices_${asOfDate}`,
      action: 'billing_notices_evaluated',
      previousState: null,
      newState: {
        asOfDate,
        triggerSource: params?.triggerSource || 'admin_billing_action',
        evaluatedKiosksCount,
        evaluatedCyclesCount,
        createdCount,
        alreadyExistedCount,
        sentCount,
        failedCount,
        unconfiguredCount,
        externalEmailEnabled,
      },
      justification: `Avaliação de avisos de cobrança executada para ${asOfDate}: ${createdCount} novo(s), ${sentCount} enviado(s), ${failedCount} falha(s).`,
      ipAddress: params?.ipAddress || undefined,
    });
  }

  return {
    asOfDate,
    evaluatedKiosksCount,
    evaluatedCyclesCount,
    createdCount,
    alreadyExistedCount,
    sentCount,
    failedCount,
    unconfiguredCount,
    externalEmailEnabled,
    notices: emittedNotices,
    failures,
  };
}
