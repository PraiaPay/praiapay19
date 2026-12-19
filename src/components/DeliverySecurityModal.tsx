import React, { useState, useEffect } from 'react';
import {
  KeyRound,
  X,
  AlertCircle,
  CheckCircle2,
  Delete,
} from 'lucide-react';
import { OrderItemEntry, UmbrellaSession } from '../data/kiosksData';

interface DeliverySecurityModalProps {
  isOpen: boolean;
  onClose: () => void;
  order: OrderItemEntry | null;
  umbrella: UmbrellaSession;
  onConfirmDelivery: (orderId: string, verifiedCode: string) => Promise<{ success: boolean; errorMessage?: string } | void> | void;
}

export const DeliverySecurityModal: React.FC<DeliverySecurityModalProps> = ({
  isOpen,
  onClose,
  order,
  umbrella,
  onConfirmDelivery,
}) => {
  const [digits, setDigits] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isSuccess, setIsSuccess] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);

  useEffect(() => {
    if (isOpen) {
      setDigits('');
      setErrorMsg(null);
      setIsSuccess(false);
      setIsSubmitting(false);
    }
  }, [isOpen, order]);

  if (!isOpen || !order) return null;

  const handleKeyPress = (num: string) => {
    if (isSubmitting || isSuccess) return;
    if (digits.length < 4) {
      setErrorMsg(null);
      const next = digits + num;
      setDigits(next);

      // Validação automática ao atingir 4 dígitos
      if (next.length === 4) {
        verifyCode(next);
      }
    }
  };

  const handleDelete = () => {
    if (isSubmitting || isSuccess) return;
    setErrorMsg(null);
    setDigits((prev) => prev.slice(0, -1));
  };

  const handleClear = () => {
    if (isSubmitting || isSuccess) return;
    setErrorMsg(null);
    setDigits('');
  };

  const verifyCode = async (codeToVerify: string) => {
    setIsSubmitting(true);
    setErrorMsg(null);

    try {
      const result = await onConfirmDelivery(order.id, codeToVerify);

      // Se a função de callback retornar objeto de status, valida o retorno do backend
      if (result && typeof result === 'object' && result.success === false) {
        if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
          try {
            navigator.vibrate([80, 60, 80]);
          } catch {}
        }
        setErrorMsg(result.errorMessage || 'Código PIN de entrega incorreto.');
        setIsSubmitting(false);
        setTimeout(() => {
          setDigits('');
        }, 900);
        return;
      }

      setIsSuccess(true);
      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        try {
          navigator.vibrate([40, 80, 40]);
        } catch {}
      }
      setTimeout(() => {
        onClose();
      }, 700);
    } catch (err: any) {
      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        try {
          navigator.vibrate([80, 60, 80]);
        } catch {}
      }
      setErrorMsg(err?.message || 'Falha ao confirmar recebimento do pedido no servidor.');
      setIsSubmitting(false);
      setTimeout(() => {
        setDigits('');
      }, 900);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/80 backdrop-blur-md animate-fade-in">
      <div
        className="w-full max-w-sm bg-white rounded-3xl shadow-2xl border border-slate-200 overflow-hidden text-slate-900 flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between bg-gradient-to-r from-emerald-50 to-teal-50">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-emerald-600 text-white flex items-center justify-center shadow-xs">
              <KeyRound className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                Confirmar Recebimento
              </h3>
              <p className="text-[11px] text-emerald-900/80">
                Guarda-Sol #{umbrella.umbrellaNumber} · Pedido #{order.id.slice(-6)}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Fechar"
            className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-500 flex items-center justify-center transition-colors disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Modal Content */}
        <div className="p-5 space-y-4">
          {/* Order Details Badge */}
          <div className="p-3 rounded-2xl bg-slate-50 border border-slate-200/80 flex items-center justify-between">
            <div className="min-w-0 pr-2">
              <div className="text-xs font-bold text-slate-900 truncate">
                {order.quantity}x {order.name}
              </div>
              <div className="text-[10px] text-slate-500 truncate">
                Pedido: #{order.id} · {order.timestamp} {order.notes ? `· Obs: ${order.notes}` : ''}
              </div>
            </div>
            <span className="shrink-0 px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-mono font-bold text-[10px]">
              GS #{umbrella.umbrellaNumber}
            </span>
          </div>

          {/* Customer Instruction */}
          <div className="text-center space-y-1">
            <p className="text-xs font-semibold text-slate-800">
              Digite o PIN de segurança de 4 dígitos deste pedido exibido no aplicativo PraiaPay:
            </p>
            <p className="text-[11px] text-slate-500 leading-tight">
              O código PIN exclusivo foi gerado no envio do pedido no aplicativo PraiaPay.
            </p>
          </div>

          {/* 4 Digit PIN Boxes */}
          <div className="flex justify-center gap-3 py-1">
            {[0, 1, 2, 3].map((idx) => {
              const char = digits[idx] || '';
              const isFilled = char !== '';
              const isCurrent = digits.length === idx;

              return (
                <div
                  key={idx}
                  className={`w-12 h-14 rounded-2xl border-2 flex items-center justify-center text-xl font-bold font-mono transition-all ${
                    isSuccess
                      ? 'border-emerald-500 bg-emerald-50 text-emerald-700'
                      : errorMsg
                      ? 'border-red-400 bg-red-50 text-red-700'
                      : isFilled
                      ? 'border-emerald-600 bg-emerald-50 text-emerald-700 shadow-xs'
                      : isCurrent
                      ? 'border-slate-400 bg-white ring-2 ring-emerald-100'
                      : 'border-slate-200 bg-slate-50 text-slate-300'
                  }`}
                >
                  {isFilled ? char : '•'}
                </div>
              );
            })}
          </div>

          {/* Success or Error Notifications */}
          {isSuccess && (
            <div className="p-2.5 rounded-xl bg-emerald-50 text-emerald-800 border border-emerald-200 flex items-center justify-center gap-2 text-xs font-bold animate-fade-in">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>Recebimento confirmado com sucesso! Bom apetite.</span>
            </div>
          )}

          {errorMsg && (
            <div className="p-2.5 rounded-xl bg-red-50 text-red-800 border border-red-200 flex items-start gap-2 text-[11px] leading-tight animate-shake">
              <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* On-screen Beach Keypad */}
          <div className="grid grid-cols-3 gap-2 pt-1 select-none">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
              <button
                key={digit}
                type="button"
                onClick={() => handleKeyPress(digit)}
                disabled={isSuccess || isSubmitting}
                className="h-12 rounded-xl bg-slate-100 hover:bg-slate-200 active:bg-emerald-100 active:text-emerald-700 font-mono text-base font-bold text-slate-800 flex items-center justify-center transition-all shadow-2xs disabled:opacity-40"
              >
                {digit}
              </button>
            ))}

            <button
              type="button"
              onClick={handleClear}
              disabled={isSuccess || isSubmitting || digits.length === 0}
              className="h-12 rounded-xl bg-slate-50 hover:bg-slate-100 text-slate-500 font-semibold text-xs flex items-center justify-center transition-all disabled:opacity-40"
            >
              Limpar
            </button>

            <button
              type="button"
              onClick={() => handleKeyPress('0')}
              disabled={isSuccess || isSubmitting}
              className="h-12 rounded-xl bg-slate-100 hover:bg-slate-200 active:bg-emerald-100 active:text-emerald-700 font-mono text-base font-bold text-slate-800 flex items-center justify-center transition-all shadow-2xs disabled:opacity-40"
            >
              0
            </button>

            <button
              type="button"
              onClick={handleDelete}
              disabled={isSuccess || isSubmitting || digits.length === 0}
              aria-label="Apagar dígito"
              className="h-12 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 flex items-center justify-center transition-all active:scale-95 disabled:opacity-40"
            >
              <Delete className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
