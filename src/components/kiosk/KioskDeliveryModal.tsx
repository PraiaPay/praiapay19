import React, { useState, useEffect } from 'react';
import {
  KeyRound,
  X,
  AlertCircle,
  CheckCircle2,
  Delete,
} from 'lucide-react';
import { OrderItemEntry } from '../../data/kiosksData';

interface KioskDeliveryModalProps {
  isOpen: boolean;
  onClose: () => void;
  order: OrderItemEntry | null;
  groupOrders?: OrderItemEntry[];
  onConfirmDelivery: (orderId: string, pin: string) => Promise<{ success: boolean; errorMessage?: string } | void> | void;
}

export const KioskDeliveryModal: React.FC<KioskDeliveryModalProps> = ({
  isOpen,
  onClose,
  order,
  groupOrders,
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
    if (digits.length < 4 && /^\d$/.test(num)) {
      setErrorMsg(null);
      const next = digits + num;
      setDigits(next);

      // Auto submete ao atingir 4 dígitos
      if (next.length === 4) {
        submitPin(next);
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

  const submitPin = async (codeToVerify: string) => {
    if (codeToVerify.length !== 4) {
      setErrorMsg('O PIN deve conter exatamente 4 dígitos.');
      return;
    }

    setIsSubmitting(true);
    setErrorMsg(null);

    try {
      const result = await onConfirmDelivery(order.id, codeToVerify);

      if (result && typeof result === 'object' && result.success === false) {
        if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
          try {
            navigator.vibrate([80, 60, 80]);
          } catch {}
        }
        setErrorMsg(result.errorMessage || 'Código PIN incorreto.');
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
      setErrorMsg(err?.message || 'Falha ao confirmar entrega do pedido.');
      setIsSubmitting(false);
      setTimeout(() => {
        setDigits('');
      }, 900);
    }
  };

  let umbrellaNum = order.umbrellaNumber;
  if (!umbrellaNum && order.orderedBy) {
    const match = order.orderedBy.match(/#(\d+)/);
    if (match) umbrellaNum = parseInt(match[1], 10);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/80 backdrop-blur-md animate-fade-in">
      <div
        className="w-full max-w-sm bg-white rounded-3xl shadow-2xl border-2 border-slate-300 overflow-hidden text-slate-950 flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b-2 border-slate-200 flex items-center justify-between gap-2 bg-emerald-50">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shadow-xs shrink-0">
              <KeyRound className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-base font-black text-slate-950 leading-tight">
                Confirmar Entrega do Pedido
              </h3>
              <p className="text-xs font-bold text-emerald-950 break-words">
                Guarda-Sol #{umbrellaNum || '—'} · {order.orderedBy || 'Cliente'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Fechar"
            className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-full bg-slate-200 hover:bg-slate-300 text-slate-900 flex items-center justify-center transition-colors shrink-0 disabled:bg-slate-200 disabled:text-slate-600"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Content */}
        <div className="p-5 space-y-4">
          {/* Order Details Badge */}
          {(() => {
            const modalItems = (groupOrders && groupOrders.length > 0 ? groupOrders : [order]).filter(
              (item) => item.status !== 'Negado · Produto Acabou'
            );
            const itemsToShow = modalItems.length > 0 ? modalItems : [order];
            const orderGroupId = order.orderGroupId || order.id;
            const totalOrderValue = itemsToShow.reduce(
              (sum, item) => sum + Number(item.unitPrice || 0) * Number(item.quantity || 0),
              0
            );
            return (
              <div className="p-3 rounded-2xl bg-slate-100 border-2 border-slate-300 space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-xs font-mono font-bold text-slate-800">
                    Pedido #{orderGroupId.slice(-6)} · {order.timestamp}
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-sm font-mono font-black text-slate-950">
                      R$ {totalOrderValue.toFixed(2).replace('.', ',')}
                    </span>
                    <span className="px-2.5 py-0.5 rounded-full bg-emerald-100 border border-emerald-400 text-emerald-950 font-mono font-black text-xs">
                      GS #{umbrellaNum || '—'}
                    </span>
                  </div>
                </div>
                <div className="space-y-1.5 max-h-28 overflow-y-auto">
                  {itemsToShow.map((item) => (
                    <div key={item.id} className="text-sm font-bold text-slate-950 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
                      <span className="break-words">
                        {item.quantity}x {item.name}
                      </span>
                      {item.notes ? (
                        <span className="text-xs font-bold text-amber-900 break-words">
                          Obs: {item.notes}
                        </span>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}

          {/* Attendant Instruction */}
          <div className="text-center space-y-1">
            <p className="text-sm font-bold text-slate-950">
              Solicite o PIN de 4 dígitos ao cliente no guarda-sol:
            </p>
            <p className="text-xs font-semibold text-slate-700 leading-snug">
              Digite os 4 números informados verbalmente pelo cliente para validar e concluir a entrega.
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
                  className={`w-12 h-14 rounded-2xl border-2 flex items-center justify-center text-xl font-black font-mono transition-all ${
                    isSuccess
                      ? 'border-emerald-600 bg-emerald-50 text-emerald-900'
                      : errorMsg
                      ? 'border-red-500 bg-red-50 text-red-900'
                      : isFilled
                      ? 'border-emerald-700 bg-emerald-50 text-emerald-900 shadow-xs'
                      : isCurrent
                      ? 'border-slate-600 bg-white ring-2 ring-emerald-200 text-slate-950'
                      : 'border-slate-300 bg-slate-100 text-slate-600'
                  }`}
                >
                  {isFilled ? char : '•'}
                </div>
              );
            })}
          </div>

          {/* Success or Error Notifications */}
          {isSuccess && (
            <div className="p-2.5 rounded-xl bg-emerald-50 text-emerald-900 border-2 border-emerald-400 flex items-center justify-center gap-2 text-sm font-bold animate-fade-in">
              <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
              <span>PIN correto! Entrega validada com sucesso no sistema.</span>
            </div>
          )}

          {errorMsg && (
            <div className="p-2.5 rounded-xl bg-red-50 text-red-900 border-2 border-red-400 flex items-start gap-2 text-xs font-bold leading-snug animate-shake">
              <AlertCircle className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
              <span className="break-words">{errorMsg}</span>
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
                className="h-12 min-h-[48px] rounded-xl bg-slate-100 hover:bg-slate-200 active:bg-emerald-100 active:text-emerald-900 border-2 border-slate-300 font-mono text-lg font-black text-slate-950 flex items-center justify-center transition-all shadow-2xs disabled:bg-slate-200 disabled:text-slate-600 disabled:border-slate-300"
              >
                {digit}
              </button>
            ))}

            <button
              type="button"
              onClick={handleClear}
              disabled={isSuccess || isSubmitting || digits.length === 0}
              className="h-12 min-h-[48px] rounded-xl bg-slate-100 hover:bg-slate-200 border-2 border-slate-300 text-slate-900 font-bold text-sm flex items-center justify-center transition-all disabled:bg-slate-200 disabled:text-slate-600 disabled:border-slate-300"
            >
              Limpar
            </button>

            <button
              type="button"
              onClick={() => handleKeyPress('0')}
              disabled={isSuccess || isSubmitting}
              className="h-12 min-h-[48px] rounded-xl bg-slate-100 hover:bg-slate-200 active:bg-emerald-100 active:text-emerald-900 border-2 border-slate-300 font-mono text-lg font-black text-slate-950 flex items-center justify-center transition-all shadow-2xs disabled:bg-slate-200 disabled:text-slate-600 disabled:border-slate-300"
            >
              0
            </button>

            <button
              type="button"
              onClick={handleDelete}
              disabled={isSuccess || isSubmitting || digits.length === 0}
              aria-label="Apagar dígito"
              className="h-12 min-h-[48px] rounded-xl bg-slate-100 hover:bg-slate-200 border-2 border-slate-300 text-slate-900 flex items-center justify-center transition-all active:scale-95 disabled:bg-slate-200 disabled:text-slate-600 disabled:border-slate-300"
            >
              <Delete className="w-5 h-5" />
            </button>
          </div>

          {/* Botão de Confirmação Manual caso já tenha os 4 dígitos */}
          {digits.length === 4 && !isSuccess && (
            <button
              type="button"
              onClick={() => submitPin(digits)}
              disabled={isSubmitting}
              className="w-full min-h-[48px] rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-sm flex items-center justify-center gap-2 shadow-sm transition-all disabled:bg-slate-300 disabled:text-slate-700"
            >
              {isSubmitting ? (
                <span>Validando PIN no servidor...</span>
              ) : (
                <>
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Validar e Entregar Pedido</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
