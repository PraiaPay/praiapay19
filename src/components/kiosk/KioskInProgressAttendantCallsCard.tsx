import React from 'react';
import { BellRing, CheckCircle2, Clock, Umbrella, UserCheck, AlertCircle } from 'lucide-react';
import { AttendantCallEntry } from '../../data/kiosksData';

interface KioskInProgressAttendantCallsCardProps {
  calls: AttendantCallEntry[];
  currentAttendantId?: string | null;
  currentRole?: string | null;
  closingCallId?: string | null;
  errorMessage?: string | null;
  onCloseCall: (callId: string) => void;
  onDismissError?: () => void;
  unbounded?: boolean;
  hideHeader?: boolean;
  testId?: string;
}

export function sortInProgressAttendantCalls(calls: AttendantCallEntry[]): AttendantCallEntry[] {
  return [...calls].sort((a, b) => {
    const timeDiff = (b.acceptedAt ?? b.createdAt) - (a.acceptedAt ?? a.createdAt);
    if (timeDiff !== 0) return timeDiff;
    const createdDiff = (b.createdAt ?? 0) - (a.createdAt ?? 0);
    if (createdDiff !== 0) return createdDiff;
    return String(b.id).localeCompare(String(a.id));
  });
}

export function canOperatorCloseAttendantCall(
  call: AttendantCallEntry,
  currentAttendantId?: string | null,
  currentRole?: string | null
): boolean {
  const isManagerOrOwner =
    currentRole === 'proprietario' || currentRole === 'gerente';
  const isOwner = !currentAttendantId || call.acceptedByAttendantId === currentAttendantId;
  return isOwner || isManagerOrOwner;
}

export const KioskInProgressAttendantCallsCard: React.FC<KioskInProgressAttendantCallsCardProps> = ({
  calls,
  currentAttendantId = null,
  currentRole = null,
  closingCallId = null,
  errorMessage = null,
  onCloseCall,
  onDismissError,
  unbounded = false,
  hideHeader = false,
  testId = 'kiosk-in-progress-calls-section',
}) => {
  const orderedCalls = sortInProgressAttendantCalls(calls);

  if (orderedCalls.length === 0 && !errorMessage) {
    return null;
  }

  const hasOverflowList = !unbounded && orderedCalls.length > 2;

  return (
    <div
      data-testid={testId}
      className="bg-white rounded-2xl border-2 border-emerald-500 shadow-xs overflow-hidden text-slate-900 shrink-0"
    >
      {!hideHeader && (
        <div className="px-3.5 py-2.5 bg-emerald-700 text-white flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <BellRing className="w-4 h-4 shrink-0" />
            <h3 className="text-xs font-black uppercase tracking-wider break-words">
              Atendimentos em Andamento
            </h3>
          </div>
          <span className="text-xs font-mono tabular-nums font-black bg-emerald-950 text-white px-2.5 py-0.5 rounded-full shrink-0">
            {orderedCalls.length}
          </span>
        </div>
      )}

      {errorMessage && (
        <div className="px-3 py-2.5 bg-rose-50 border-b-2 border-rose-300 text-rose-950 text-xs font-bold flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <AlertCircle className="w-4 h-4 text-rose-700 shrink-0" />
            <span className="break-words">{errorMessage}</span>
          </div>
          {onDismissError && (
            <button
              type="button"
              onClick={onDismissError}
              aria-label="Fechar erro"
              className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-xl bg-rose-100 hover:bg-rose-200 text-rose-900 font-black flex items-center justify-center shrink-0 cursor-pointer"
            >
              ×
            </button>
          )}
        </div>
      )}

      {orderedCalls.length > 0 && (
        <>
          <div
            data-testid="in-progress-calls-list"
            className={`p-3 space-y-2.5 ${hasOverflowList ? 'max-h-60 overflow-y-auto' : ''}`}
          >
            {orderedCalls.map((call) => {
              const isClosing = closingCallId === call.id;
              const canClose = canOperatorCloseAttendantCall(
                call,
                currentAttendantId,
                currentRole
              );
              const timeLabel = new Date(call.acceptedAt || call.createdAt).toLocaleTimeString('pt-BR', {
                hour: '2-digit',
                minute: '2-digit',
              });

              return (
                <div
                  key={call.id}
                  data-testid={`in-progress-call-item-${call.id}`}
                  className="p-3 rounded-xl bg-emerald-50 border-2 border-emerald-400 flex items-center justify-between gap-2.5"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="inline-flex items-center gap-1 font-mono tabular-nums font-black text-xs text-sky-950 bg-white px-2.5 py-0.5 rounded-md border-2 border-sky-300">
                        <Umbrella className="w-3.5 h-3.5 text-sky-800" />
                        Guarda-sol {call.umbrellaNumber}
                      </span>
                      <span className="text-xs font-bold font-mono tabular-nums text-slate-700 flex items-center gap-1">
                        <Clock className="w-3.5 h-3.5" />
                        {timeLabel}
                      </span>
                    </div>

                    <p className="text-sm font-black text-slate-950 break-words">
                      {call.customerName}
                    </p>

                    {call.acceptedByName && (
                      <p className="text-xs font-bold text-emerald-950 flex items-center gap-1 break-words">
                        <UserCheck className="w-3.5 h-3.5 text-emerald-800 shrink-0" />
                        <span>Atendente: {call.acceptedByName}</span>
                      </p>
                    )}
                  </div>

                  {canClose && (
                    <button
                      type="button"
                      data-testid={`attendant-call-close-btn-${call.id}`}
                      disabled={isClosing}
                      onClick={() => onCloseCall(call.id)}
                      className="min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:bg-slate-300 disabled:text-slate-700 text-white text-xs font-black flex items-center gap-1.5 shrink-0 whitespace-nowrap shadow-xs transition-all active:scale-[0.98] cursor-pointer disabled:cursor-not-allowed"
                    >
                      <CheckCircle2 className="w-4 h-4 text-emerald-300 shrink-0" />
                      <span>{isClosing ? 'Encerrando...' : 'Encerrar chamado'}</span>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          {hasOverflowList && (
            <div
              data-testid="in-progress-calls-scroll-indicator"
              className="px-3 py-2 bg-emerald-100 border-t-2 border-emerald-300 text-xs font-bold text-emerald-950 flex items-center justify-between gap-2"
            >
              <span>Mais recente no topo</span>
              <span>Role a lista para ver todos ({orderedCalls.length}) ↓</span>
            </div>
          )}
        </>
      )}
    </div>
  );
};
