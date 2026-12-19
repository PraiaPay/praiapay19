import React, { useState, useEffect, useRef } from 'react';
import { ShieldCheck, Lock, AlertTriangle, X, Check, Clock } from 'lucide-react';
import { operationsApiClient } from '../../services/operationsApiClient';

export interface ManagerPinAuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (pin: string) => Promise<{ success: boolean; errorMessage?: string; locked?: boolean; lockedRemainingSeconds?: number; remainingAttempts?: number } | void>;
  kioskId: string;
  actionTitle?: string;
  actionDescription?: string;
  targetName?: string;
  targetType?: string;
  isDeletion?: boolean;
}

export const ManagerPinAuthModal: React.FC<ManagerPinAuthModalProps> = ({
  isOpen,
  onClose,
  onConfirm,
  kioskId,
  actionTitle = 'Autorização do gerente',
  actionDescription,
  targetName,
  targetType,
  isDeletion = false,
}) => {
  const [pin, setPin] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isLocked, setIsLocked] = useState(false);
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  // Consulta o status de bloqueio do quiosque ao abrir a modal
  useEffect(() => {
    if (isOpen) {
      setPin('');
      setErrorMessage(null);
      setIsSubmitting(false);

      operationsApiClient.getManagerLockoutStatus(kioskId).then((res) => {
        if (res.success && res.data?.locked && res.data.lockedRemainingSeconds > 0) {
          setIsLocked(true);
          setRemainingSeconds(res.data.lockedRemainingSeconds);
          setErrorMessage(
            `Acesso temporariamente bloqueado por excesso de tentativas. Aguarde o término do bloqueio.`
          );
        } else {
          setIsLocked(false);
          setRemainingSeconds(0);
          setTimeout(() => inputRef.current?.focus(), 100);
        }
      }).catch(() => {
        setTimeout(() => inputRef.current?.focus(), 100);
      });
    }
  }, [isOpen, kioskId]);

  // Timer decrescente ativo de 1 em 1 segundo durante o período de bloqueio
  useEffect(() => {
    if (!isLocked || remainingSeconds <= 0) return;

    const interval = setInterval(() => {
      setRemainingSeconds((prev) => {
        if (prev <= 1) {
          clearInterval(interval);
          setIsLocked(false);
          setErrorMessage(null);
          setTimeout(() => inputRef.current?.focus(), 100);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [isLocked, remainingSeconds]);

  if (!isOpen) return null;

  const formatCountdown = (totalSec: number) => {
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLocked) return;

    const cleanPin = pin.trim();
    if (!cleanPin || cleanPin.length < 4) {
      setErrorMessage('Digite o PIN de 4 a 6 dígitos do gerente.');
      return;
    }

    setIsSubmitting(true);
    setErrorMessage(null);

    try {
      const result = await onConfirm(cleanPin);
      if (result && !result.success) {
        if (result.locked) {
          setIsLocked(true);
          setRemainingSeconds(result.lockedRemainingSeconds || 300);
          setErrorMessage(result.errorMessage || 'Acesso temporariamente bloqueado por 5 minutos.');
        } else {
          setErrorMessage(result.errorMessage || 'PIN incorreto.');
          setPin('');
          inputRef.current?.focus();
        }
      }
    } catch (err: any) {
      setErrorMessage(err?.message || 'Erro ao processar autorização.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-xs p-4 animate-fade-in">
      <div className="w-full max-w-sm bg-white border-2 border-slate-300 rounded-3xl shadow-2xl p-6 text-slate-950 relative">
        {/* Botão Fechar no canto superior */}
        <button
          type="button"
          onClick={onClose}
          className="absolute top-3 right-3 w-11 h-11 min-w-[44px] min-h-[44px] rounded-full bg-slate-200 hover:bg-slate-300 text-slate-900 flex items-center justify-center transition-colors cursor-pointer"
          aria-label="Cancelar"
        >
          <X className="w-5 h-5" />
        </button>

        {/* Cabeçalho */}
        <div className="flex items-center gap-3 mb-4 pr-10">
          <div
            className={`w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 border-2 ${
              isDeletion
                ? 'bg-rose-100 text-rose-800 border-rose-400'
                : 'bg-amber-100 text-amber-900 border-amber-400'
            }`}
          >
            {isDeletion ? <AlertTriangle className="w-5 h-5 stroke-[2.5]" /> : <ShieldCheck className="w-6 h-6" />}
          </div>
          <div className="min-w-0">
            <h2 className="text-base font-black text-slate-950 leading-tight">{actionTitle}</h2>
            <p className="text-xs font-semibold text-slate-700 mt-0.5">
              Digite o PIN do gerente para confirmar esta operação
            </p>
          </div>
        </div>

        {/* Detalhe da Operação (Exclusão ou Edição) */}
        {targetName && (
          <div
            className={`p-3 rounded-2xl text-xs font-semibold mb-4 border-2 ${
              isDeletion
                ? 'bg-rose-50 border-rose-400 text-rose-950'
                : 'bg-slate-100 border-slate-300 text-slate-900'
            }`}
          >
            {actionDescription ? (
              <p className="leading-snug">{actionDescription}</p>
            ) : isDeletion ? (
              <p className="leading-snug">
                Você está prestes a excluir permanentemente <strong className="text-slate-950 font-black">{targetName}</strong>. Esta ação não poderá ser desfeita.
              </p>
            ) : (
              <p className="leading-snug">
                Confirmar alterações em <strong className="text-slate-950 font-black">{targetName}</strong>.
              </p>
            )}
          </div>
        )}

        {/* Alerta de Erro ou Bloqueio */}
        {errorMessage && (
          <div
            className={`p-3 rounded-2xl text-xs mb-4 flex items-start gap-2 border-2 leading-snug ${
              isLocked
                ? 'bg-amber-50 border-amber-400 text-amber-950'
                : 'bg-rose-50 border-rose-400 text-rose-950'
            }`}
          >
            {isLocked ? (
              <Lock className="w-4 h-4 text-amber-800 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
            )}
            <div className="flex-1">
              <span className="font-bold">{errorMessage}</span>
              {isLocked && remainingSeconds > 0 && (
                <div className="mt-1 flex items-center gap-1.5 font-mono text-amber-900 font-black text-xs">
                  <Clock className="w-3.5 h-3.5" />
                  <span>Desbloqueio em: {formatCountdown(remainingSeconds)}</span>
                </div>
              )}
            </div>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-bold text-slate-900 mb-1.5">
              PIN de 4 a 6 dígitos
            </label>
            <input
              ref={inputRef}
              type="password"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={6}
              disabled={isLocked || isSubmitting}
              value={pin}
              onChange={(e) => {
                const val = e.target.value.replace(/\D/g, '').slice(0, 6);
                setPin(val);
                if (errorMessage && !isLocked) setErrorMessage(null);
              }}
              placeholder="••••"
              className={`w-full min-h-[52px] text-center text-xl tracking-[0.35em] font-mono font-black border-2 rounded-2xl py-3 px-4 focus:outline-hidden transition-all ${
                isLocked
                  ? 'bg-slate-200 border-slate-300 text-slate-600 cursor-not-allowed'
                  : 'bg-slate-50 border-slate-400 text-slate-950 focus:border-amber-600 focus:bg-white'
              }`}
            />
          </div>

          <div className="flex gap-2.5 pt-1">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="flex-1 min-h-[48px] py-3 bg-slate-100 hover:bg-slate-200 border-2 border-slate-300 text-slate-900 font-bold rounded-2xl text-sm transition-colors cursor-pointer disabled:bg-slate-200 disabled:text-slate-600"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={isLocked || isSubmitting || pin.length < 4}
              className={`flex-1 min-h-[48px] py-3 rounded-2xl text-sm font-black uppercase tracking-wide flex items-center justify-center gap-1.5 transition-all shadow-md ${
                isLocked || pin.length < 4
                  ? 'bg-slate-200 text-slate-600 border-2 border-slate-300 cursor-not-allowed'
                  : isDeletion
                  ? 'bg-rose-600 hover:bg-rose-700 text-white cursor-pointer active:scale-95'
                  : 'bg-amber-500 hover:bg-amber-400 text-slate-950 border-2 border-amber-600 cursor-pointer active:scale-95'
              }`}
            >
              {isSubmitting ? (
                <span>Validando...</span>
              ) : (
                <>
                  <Check className="w-4 h-4 stroke-[3]" />
                  <span>Confirmar</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
