import React, { useEffect, useRef } from 'react';
import {
  BellRing,
  CheckCircle2,
  Clock,
  Umbrella,
  Volume2,
  AlertCircle,
  Minimize2,
  ArrowRight,
} from 'lucide-react';
import { AttendantCallEntry } from '../data/kiosksData';
import { playBeachAlertSound } from '../utils/audioAlert';

interface KioskAttendantCallAlertModalProps {
  calls: AttendantCallEntry[];
  acceptingCallId?: string | null;
  errorMessage?: string | null;
  onAcceptCall: (callId: string) => void;
  onDismissError?: () => void;
  onMinimize?: () => void;
  onOpenAtendimento?: () => void;
}

export const KioskAttendantCallAlertModal: React.FC<KioskAttendantCallAlertModalProps> = ({
  calls,
  acceptingCallId = null,
  errorMessage = null,
  onAcceptCall,
  onDismissError,
  onMinimize,
  onOpenAtendimento,
}) => {
  const prevCountRef = useRef<number>(0);

  useEffect(() => {
    if (calls.length > 0 && calls.length > prevCountRef.current) {
      playBeachAlertSound();
    }
    prevCountRef.current = calls.length;
  }, [calls.length]);

  if (calls.length === 0) {
    return null;
  }

  const orderedCalls = [...calls].sort(
    (a, b) => a.createdAt - b.createdAt || String(a.id).localeCompare(String(b.id))
  );

  return (
    <div
      data-testid="kiosk-attendant-call-modal"
      className="fixed inset-0 z-[55] flex items-center justify-center p-3 sm:p-4 bg-slate-950/85 backdrop-blur-xs animate-fade-in"
    >
      <div className="w-full max-w-lg bg-white rounded-3xl shadow-2xl border-4 border-sky-600 overflow-hidden text-slate-950 flex flex-col max-h-[90vh]">
        <div className="bg-gradient-to-r from-sky-700 via-sky-600 to-cyan-700 p-4 text-white flex items-center justify-between gap-2 shadow-md shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-2xl bg-slate-950 text-sky-300 flex items-center justify-center shadow-md animate-bounce shrink-0">
              <BellRing className="w-5 h-5 stroke-[2.5]" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs uppercase font-black tracking-wide bg-slate-950 text-sky-300 px-2.5 py-0.5 rounded-full">
                  Fila de Atendimento (Ordem de Chegada)
                </span>
                <span className="flex items-center gap-1 text-xs font-bold text-white">
                  <Volume2 className="w-3.5 h-3.5" />
                  Alerta Ativo
                </span>
              </div>
              <h2 className="text-lg font-black tracking-tight leading-tight mt-0.5 break-words">
                {orderedCalls.length === 1
                  ? '1 Cliente Chamando Atendente'
                  : `${orderedCalls.length} Clientes Chamando Atendente`}
              </h2>
            </div>
          </div>

          <span className="px-2.5 py-1 bg-slate-950 text-sky-300 font-mono tabular-nums font-bold text-xs rounded-xl shadow-xs shrink-0">
            {orderedCalls.length} pendente{orderedCalls.length === 1 ? '' : 's'}
          </span>
        </div>

        {errorMessage && (
          <div className="px-4 py-2.5 bg-rose-50 border-b-2 border-rose-300 text-rose-950 text-xs font-bold flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle className="w-4 h-4 text-rose-700 shrink-0" />
              <span className="break-words">{errorMessage}</span>
            </div>
            {onDismissError && (
              <button
                type="button"
                onClick={onDismissError}
                aria-label="Fechar erro"
                className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-xl bg-rose-100 hover:bg-rose-200 text-rose-900 font-black text-lg flex items-center justify-center shrink-0 cursor-pointer"
              >
                ×
              </button>
            )}
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-4 space-y-3 no-scrollbar">
          {orderedCalls.map((call, idx) => {
            const isAccepting = acceptingCallId === call.id;
            const isOldestPending = idx === 0;
            const timeLabel = new Date(call.createdAt).toLocaleTimeString('pt-BR', {
              hour: '2-digit',
              minute: '2-digit',
            });

            return (
              <div
                key={call.id}
                data-testid={`attendant-call-card-${call.id}`}
                className={`p-4 rounded-2xl border-2 shadow-sm space-y-3 ${
                  isOldestPending
                    ? 'bg-sky-50 border-sky-500'
                    : 'bg-slate-100 border-slate-300'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span
                      className={`w-8 h-8 rounded-xl text-sm font-mono tabular-nums font-black flex items-center justify-center shrink-0 ${
                        isOldestPending
                          ? 'bg-slate-900 text-sky-400'
                          : 'bg-slate-300 text-slate-900'
                      }`}
                    >
                      {idx + 1}º
                    </span>
                    <span className="font-mono tabular-nums font-black text-sm text-sky-900 bg-white px-2.5 py-1 rounded-lg border-2 border-sky-400 flex items-center gap-1">
                      <Umbrella className="w-4 h-4 text-sky-700" />
                      <span>Guarda-sol {call.umbrellaNumber}</span>
                    </span>
                    {isOldestPending && (
                      <span className="text-xs font-black uppercase tracking-wide bg-emerald-100 border border-emerald-400 text-emerald-950 px-2.5 py-0.5 rounded-full">
                        Próximo da fila
                      </span>
                    )}
                  </div>
                  <span className="text-xs font-mono tabular-nums font-bold text-slate-700 flex items-center gap-1 shrink-0">
                    <Clock className="w-3.5 h-3.5" />
                    {timeLabel}
                  </span>
                </div>

                <p
                  data-testid={`attendant-call-text-${call.id}`}
                  className="text-sm font-black text-slate-950 leading-snug bg-white p-3 rounded-xl border-2 border-slate-300 break-words"
                >
                  {`${call.customerName} — Guarda-sol ${call.umbrellaNumber} — solicitando a presença.`}
                </p>

                <button
                  type="button"
                  data-testid={`attendant-call-accept-btn-${call.id}`}
                  disabled={Boolean(acceptingCallId) || !isOldestPending}
                  onClick={() => onAcceptCall(call.id)}
                  className={`w-full min-h-[48px] py-2.5 px-4 rounded-xl text-sm font-black flex items-center justify-center gap-2 transition-all active:scale-[0.98] ${
                    isOldestPending
                      ? 'bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-300 disabled:text-slate-700 text-white shadow-md cursor-pointer'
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

        <div className="p-3 bg-slate-100 border-t-2 border-slate-300 space-y-2.5 shrink-0">
          {(onMinimize || onOpenAtendimento) && (
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
              {onMinimize && (
                <button
                  type="button"
                  data-testid="attendant-call-modal-minimize-btn"
                  onClick={onMinimize}
                  className="flex-1 min-h-[44px] px-3 py-2 rounded-xl bg-white hover:bg-slate-200 border-2 border-slate-300 text-slate-900 text-sm font-bold flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98]"
                >
                  <Minimize2 className="w-4 h-4 text-slate-700 shrink-0" />
                  <span>Minimizar alerta</span>
                </button>
              )}
              {onOpenAtendimento && (
                <button
                  type="button"
                  data-testid="attendant-call-modal-open-atendimento-btn"
                  onClick={onOpenAtendimento}
                  className="flex-1 min-h-[44px] px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-black flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98]"
                >
                  <span>Ir para Atendimento</span>
                  <ArrowRight className="w-4 h-4 text-sky-400 shrink-0" />
                </button>
              )}
            </div>
          )}
          <p className="text-xs text-slate-800 font-bold text-center">
            O atendimento segue rigorosamente a ordem de chegada: aceite o 1º chamado da fila para liberar o próximo.
          </p>
        </div>
      </div>
    </div>
  );
};
