import React from 'react';
import {
  ArrowLeft,
  BellRing,
  CheckCircle2,
  Clock,
  RefreshCw,
  Umbrella,
  AlertCircle,
  UserCheck,
} from 'lucide-react';
import { AttendantCallEntry, KioskProfile } from '../../data/kiosksData';
import { KioskInProgressAttendantCallsCard } from './KioskInProgressAttendantCallsCard';

export interface KioskAtendimentoScreenProps {
  activeKiosk: KioskProfile;
  pendingCalls: AttendantCallEntry[];
  inProgressCalls: AttendantCallEntry[];
  currentAttendantId?: string | null;
  currentRole?: string | null;
  acceptingCallId?: string | null;
  closingCallId?: string | null;
  attendantCallError?: string | null;
  onAcceptCall: (callId: string) => void;
  onCloseCall: (callId: string) => void;
  onDismissError?: () => void;
  onBack: () => void;
  onRefresh?: () => void;
}

export function sortPendingAttendantCallsFifo(calls: AttendantCallEntry[]): AttendantCallEntry[] {
  return [...calls].sort(
    (a, b) => a.createdAt - b.createdAt || String(a.id).localeCompare(String(b.id))
  );
}

export const KioskAtendimentoScreen: React.FC<KioskAtendimentoScreenProps> = ({
  activeKiosk,
  pendingCalls,
  inProgressCalls,
  currentAttendantId = null,
  currentRole = null,
  acceptingCallId = null,
  closingCallId = null,
  attendantCallError = null,
  onAcceptCall,
  onCloseCall,
  onDismissError,
  onBack,
  onRefresh,
}) => {
  const orderedPendingCalls = sortPendingAttendantCallsFifo(pendingCalls);

  return (
    <div
      data-testid="kiosk-atendimento-screen"
      className="w-full h-full flex flex-col bg-slate-100 text-slate-900 select-none overflow-hidden"
    >
      {/* Topo da tela Atendimento */}
      <div className="px-3 py-2.5 sm:px-4 bg-white border-b-2 border-slate-200 flex items-center justify-between gap-2 shrink-0">
        <button
          type="button"
          data-testid="atendimento-back-btn"
          onClick={onBack}
          className="min-h-[44px] px-3 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 text-sm font-bold text-slate-900 flex items-center gap-1.5 active:scale-95 cursor-pointer shrink-0"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Painel</span>
        </button>

        <div className="text-center min-w-0 flex-1">
          <h1 className="text-base font-black text-slate-950 break-words">Atendimento</h1>
          <p className="text-xs font-bold font-mono tabular-nums text-slate-700 break-words">
            {orderedPendingCalls.length} pendente{orderedPendingCalls.length === 1 ? '' : 's'} ·{' '}
            {inProgressCalls.length} em atendimento
          </p>
        </div>

        {onRefresh ? (
          <button
            type="button"
            data-testid="atendimento-refresh-btn"
            onClick={onRefresh}
            className="w-11 h-11 min-h-[44px] min-w-[44px] rounded-xl bg-sky-100 hover:bg-sky-200 border-2 border-sky-300 text-sky-900 text-xs font-bold flex items-center justify-center active:scale-95 cursor-pointer shrink-0"
            title="Atualizar fila de atendimento agora"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        ) : (
          <div className="w-11 shrink-0" />
        )}
      </div>

      {/* Mensagem de erro operacional, se houver */}
      {attendantCallError && (
        <div
          data-testid="atendimento-error-banner"
          className="mx-3 mt-2.5 p-3 rounded-xl bg-rose-50 border-2 border-rose-400 text-rose-950 text-xs font-bold flex items-center justify-between gap-2 shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 text-rose-700 shrink-0" />
            <span className="break-words">{attendantCallError}</span>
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

      {/* Conteúdo rolável com as 2 seções */}
      <div className="flex-1 min-h-0 overflow-y-auto p-3 sm:p-4 space-y-4 no-scrollbar">
        {/* SEÇÃO 1: CHAMADOS PENDENTES (FILA FIFO) */}
        <section
          data-testid="atendimento-pending-section"
          className="space-y-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <div className="w-8 h-8 rounded-lg bg-sky-700 text-white flex items-center justify-center shrink-0">
                <BellRing className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <h2 className="text-sm font-black uppercase tracking-wider text-slate-950 break-words">
                  Chamados Pendentes
                </h2>
                <p className="text-xs font-semibold text-slate-700 break-words">
                  {activeKiosk.name} · Ordem de chegada (FIFO)
                </p>
              </div>
            </div>
            <span
              data-testid="atendimento-pending-count"
              className="text-xs font-mono tabular-nums font-black px-2.5 py-1 rounded-lg bg-sky-100 text-sky-950 border-2 border-sky-300 shrink-0"
            >
              {orderedPendingCalls.length}
            </span>
          </div>

          {orderedPendingCalls.length === 0 ? (
            <div
              data-testid="atendimento-pending-empty"
              className="p-4 rounded-2xl bg-white border-2 border-slate-300 text-center text-sm text-slate-700 font-bold"
            >
              Nenhum cliente aguardando chamado neste momento.
            </div>
          ) : (
            <div className="space-y-2.5">
              {orderedPendingCalls.map((call, idx) => {
                const isOldestPending = idx === 0;
                const isAccepting = acceptingCallId === call.id;
                const timeLabel = new Date(call.createdAt).toLocaleTimeString('pt-BR', {
                  hour: '2-digit',
                  minute: '2-digit',
                });

                return (
                  <div
                    key={call.id}
                    data-testid={`atendimento-pending-item-${call.id}`}
                    className={`p-3.5 rounded-2xl border-2 shadow-2xs space-y-2.5 transition-colors ${
                      isOldestPending
                        ? 'bg-sky-50 border-sky-600'
                        : 'bg-white border-slate-300'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span
                          className={`w-8 h-8 rounded-lg text-xs font-mono tabular-nums font-black flex items-center justify-center shrink-0 ${
                            isOldestPending
                              ? 'bg-slate-950 text-sky-300'
                              : 'bg-slate-200 text-slate-900 border border-slate-300'
                          }`}
                        >
                          {idx + 1}º
                        </span>
                        <span className="inline-flex items-center gap-1 font-mono tabular-nums font-black text-sm text-sky-950 bg-white px-2.5 py-1 rounded-lg border-2 border-sky-300">
                          <Umbrella className="w-4 h-4 text-sky-800" />
                          Guarda-sol {call.umbrellaNumber}
                        </span>
                        {isOldestPending && (
                          <span className="text-xs font-black uppercase tracking-wider bg-emerald-100 text-emerald-950 px-2.5 py-0.5 rounded-md border border-emerald-400">
                            Próximo da fila
                          </span>
                        )}
                      </div>

                      <span className="text-xs font-mono tabular-nums font-bold text-slate-700 flex items-center gap-1 shrink-0">
                        <Clock className="w-3.5 h-3.5" />
                        {timeLabel}
                      </span>
                    </div>

                    <p className="text-sm font-black text-slate-950 bg-white px-3 py-2.5 rounded-xl border border-slate-300 leading-snug break-words">
                      {`${call.customerName} — Guarda-sol ${call.umbrellaNumber} — solicitando a presença.`}
                    </p>

                    <button
                      type="button"
                      data-testid={`attendant-call-accept-btn-${call.id}`}
                      disabled={Boolean(acceptingCallId) || !isOldestPending}
                      onClick={() => onAcceptCall(call.id)}
                      className={`w-full min-h-[48px] px-4 py-2.5 rounded-xl text-sm font-black uppercase tracking-wider flex items-center justify-center gap-2 transition-all active:scale-[0.98] ${
                        isOldestPending
                          ? 'bg-emerald-700 hover:bg-emerald-600 disabled:bg-slate-300 disabled:text-slate-700 text-white shadow-sm cursor-pointer'
                          : 'bg-slate-200 text-slate-700 border-2 border-slate-300 cursor-not-allowed'
                      } disabled:cursor-not-allowed`}
                    >
                      <CheckCircle2 className="w-4 h-4 stroke-[2.5]" />
                      <span>
                        {isAccepting
                          ? 'Confirmando aceite...'
                          : isOldestPending
                            ? 'Aceitar'
                            : 'Aguardando chamado anterior'}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* SEÇÃO 2: EM ATENDIMENTO */}
        <section
          data-testid="atendimento-in-progress-section"
          className="space-y-2.5 pt-3 border-t-2 border-slate-200"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <div className="w-8 h-8 rounded-lg bg-emerald-700 text-white flex items-center justify-center shrink-0">
                <UserCheck className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <h2 className="text-sm font-black uppercase tracking-wider text-slate-950 break-words">
                  Em Atendimento
                </h2>
                <p className="text-xs font-semibold text-slate-700 break-words">
                  Encerre individualmente ao concluir cada guarda-sol
                </p>
              </div>
            </div>
            <span
              data-testid="atendimento-in-progress-count"
              className="text-xs font-mono tabular-nums font-black px-2.5 py-1 rounded-lg bg-emerald-100 text-emerald-950 border-2 border-emerald-300 shrink-0"
            >
              {inProgressCalls.length}
            </span>
          </div>

          {inProgressCalls.length === 0 ? (
            <div
              data-testid="atendimento-in-progress-empty"
              className="p-4 rounded-2xl bg-white border-2 border-slate-300 text-center text-sm text-slate-700 font-bold"
            >
              Nenhum chamado em atendimento no momento.
            </div>
          ) : (
            <KioskInProgressAttendantCallsCard
              calls={inProgressCalls}
              currentAttendantId={currentAttendantId}
              currentRole={currentRole}
              closingCallId={closingCallId}
              onCloseCall={onCloseCall}
              unbounded
              hideHeader
              testId="atendimento-in-progress-list-card"
            />
          )}
        </section>
      </div>
    </div>
  );
};
