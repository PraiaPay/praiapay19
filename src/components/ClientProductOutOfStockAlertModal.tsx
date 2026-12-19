import React, { useEffect } from 'react';
import { AlertTriangle, Utensils, X, Check, Volume2, ShieldAlert } from 'lucide-react';
import { OrderItemEntry } from '../data/kiosksData';
import { playBeachAlertSound } from '../utils/audioAlert';

interface ClientProductOutOfStockAlertModalProps {
  deniedOrder: OrderItemEntry;
  onClose: () => void;
  onNavigateToMenu: () => void;
}

export const ClientProductOutOfStockAlertModal: React.FC<ClientProductOutOfStockAlertModalProps> = ({
  deniedOrder,
  onClose,
  onNavigateToMenu,
}) => {
  useEffect(() => {
    // Play identical beach alert chime to immediately notify client under the sun
    playBeachAlertSound();
  }, [deniedOrder.id]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-xs animate-fade-in">
      <div className="w-full max-w-sm bg-white rounded-3xl shadow-2xl border-4 border-amber-500 overflow-hidden text-slate-900 animate-scale-up">
        {/* Header - Alerta Visual de Alto Impacto para Sol da Praia */}
        <div className="bg-gradient-to-r from-amber-500 via-orange-500 to-red-500 p-4 text-white flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-2xl bg-white text-amber-600 flex items-center justify-center shadow-md animate-bounce shrink-0">
              <AlertTriangle className="w-6 h-6 stroke-[2.5]" />
            </div>
            <div>
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] uppercase font-black tracking-widest bg-slate-950/20 px-2 py-0.5 rounded-full">
                  Aviso do Quiosque
                </span>
                <span className="flex items-center gap-1 text-[10px] font-bold text-amber-100">
                  <Volume2 className="w-3 h-3" />
                  Alerta Imediato
                </span>
              </div>
              <h2 className="text-base font-black tracking-tight leading-tight mt-0.5">
                Produto Esgotado!
              </h2>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded-full bg-black/20 hover:bg-black/40 text-white flex items-center justify-center transition-colors"
            aria-label="Fechar aviso"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Conteúdo */}
        <div className="p-5 space-y-4 text-center">
          <div className="p-3.5 bg-amber-50 rounded-2xl border-2 border-amber-200 text-left space-y-1.5">
            <span className="text-[11px] font-bold text-amber-900 uppercase tracking-wide block">
              Item Solicitado:
            </span>
            <div className="flex items-center justify-between">
              <h3 className="font-black text-sm text-slate-900">
                {deniedOrder.quantity}x {deniedOrder.name}
              </h3>
              <span className="text-xs font-mono font-bold text-amber-900 line-through">
                R$ {(deniedOrder.unitPrice * deniedOrder.quantity).toFixed(2).replace('.', ',')}
              </span>
            </div>
            {deniedOrder.notes && (
              <p className="text-[11px] text-slate-500 italic">
                Obs: "{deniedOrder.notes}"
              </p>
            )}
          </div>

          <div className="space-y-1.5 text-xs text-slate-600">
            <p className="font-bold text-slate-900 text-sm">
              Pedimos desculpas! O produto acabou no estoque da cozinha.
            </p>
            <p className="text-slate-500 leading-snug">
              Este item foi <strong>cancelado da sua comanda</strong> e nenhuma cobrança será efetuada.
            </p>
          </div>

          <div className="p-2.5 bg-emerald-50 rounded-xl border border-emerald-200 text-emerald-900 text-xs font-semibold flex items-center justify-center gap-1.5">
            <Check className="w-4 h-4 text-emerald-600" />
            <span>Valor cancelado da conta com sucesso</span>
          </div>

          {/* Ações */}
          <div className="space-y-2 pt-1">
            <button
              type="button"
              onClick={() => {
                onNavigateToMenu();
                onClose();
              }}
              className="w-full min-h-[48px] rounded-2xl bg-sky-600 hover:bg-sky-500 active:scale-[0.98] text-white text-xs font-bold flex items-center justify-center gap-2 shadow-md shadow-sky-600/20 transition-all"
            >
              <Utensils className="w-4 h-4" />
              <span>Escolher Outra Opção no Cardápio</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              className="w-full py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition-colors"
            >
              OK, Entendido
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
