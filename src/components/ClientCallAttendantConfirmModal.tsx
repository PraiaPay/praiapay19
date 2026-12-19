import React from 'react';
import { BellRing, Loader2, X } from 'lucide-react';

interface ClientCallAttendantConfirmModalProps {
  isOpen: boolean;
  isSubmitting?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export const ClientCallAttendantConfirmModal: React.FC<ClientCallAttendantConfirmModalProps> = ({
  isOpen,
  isSubmitting = false,
  onCancel,
  onConfirm,
}) => {
  if (!isOpen) {
    return null;
  }

  return (
    <div
      data-testid="client-call-attendant-confirm-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="client-call-attendant-confirm-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-xs animate-fade-in"
    >
      <div className="w-full max-w-sm bg-white rounded-3xl shadow-2xl border-2 border-sky-500 overflow-hidden text-slate-900">
        <div className="bg-gradient-to-r from-sky-600 via-sky-500 to-cyan-600 p-4 text-white flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-2xl bg-white text-[#0284C7] flex items-center justify-center shadow-sm shrink-0">
              <BellRing className="w-5 h-5 stroke-[2.25]" />
            </div>
            <h2
              id="client-call-attendant-confirm-title"
              className="text-base font-black tracking-tight leading-tight"
            >
              Chamar atendente?
            </h2>
          </div>

          <button
            type="button"
            disabled={isSubmitting}
            onClick={onCancel}
            className="w-7 h-7 rounded-full bg-black/20 hover:bg-black/35 disabled:opacity-50 text-white flex items-center justify-center transition-colors cursor-pointer disabled:cursor-not-allowed"
            aria-label="Fechar confirmação"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-5 text-center">
          <p className="text-sm font-semibold text-slate-700 leading-relaxed">
            Tem certeza que quer chamar o atendente?
          </p>

          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              data-testid="client-call-attendant-cancel-btn"
              disabled={isSubmitting}
              onClick={onCancel}
              className="min-h-[46px] rounded-2xl bg-slate-100 hover:bg-slate-200 disabled:opacity-50 text-slate-800 text-xs font-black tracking-wide transition-all active:scale-[0.98] cursor-pointer disabled:cursor-not-allowed"
            >
              NÃO
            </button>

            <button
              type="button"
              data-testid="client-call-attendant-confirm-btn"
              disabled={isSubmitting}
              onClick={onConfirm}
              className="min-h-[46px] rounded-2xl bg-[#0284C7] hover:bg-sky-600 disabled:bg-sky-400 text-white text-xs font-black tracking-wide flex items-center justify-center gap-2 shadow-md shadow-sky-600/20 transition-all active:scale-[0.98] cursor-pointer disabled:cursor-not-allowed"
            >
              {isSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
              <span>SIM</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
