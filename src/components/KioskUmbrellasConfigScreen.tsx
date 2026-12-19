import React, { useEffect, useState } from 'react';
import {
  Umbrella,
  Save,
  CheckCircle2,
  QrCode,
  AlertTriangle,
  KeyRound,
} from 'lucide-react';
import { KioskProfile } from '../data/kiosksData';

interface KioskUmbrellasConfigScreenProps {
  activeKiosk: KioskProfile;
  onUpdateTotalUmbrellas: (total: number) => Promise<{ success: boolean; errorMessage?: string } | void> | void;
  onSelectUmbrella?: (umbrellaNumber: number) => void;
  onOpenQrManagement?: () => void;
  onOpenAccessModal?: () => void;
}

export const KioskUmbrellasConfigScreen: React.FC<KioskUmbrellasConfigScreenProps> = ({
  activeKiosk,
  onUpdateTotalUmbrellas,
  onSelectUmbrella,
  onOpenQrManagement,
  onOpenAccessModal,
}) => {
  const [totalCount, setTotalCount] = useState<number>(activeKiosk.totalUmbrellas || 40);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  useEffect(() => {
    setTotalCount(activeKiosk.totalUmbrellas || 40);
  }, [activeKiosk.id, activeKiosk.totalUmbrellas]);

  const presets = [20, 30, 40, 50, 60, 80];

  const handleAdjust = (delta: number) => {
    setFeedback(null);
    setTotalCount((prev) => Math.max(1, Math.min(200, prev + delta)));
  };

  const handleSave = async () => {
    setFeedback(null);
    setIsSaving(true);
    try {
      const result = await onUpdateTotalUmbrellas(totalCount);
      if (result && result.success === false) {
        setFeedback({
          type: 'error',
          message: result.errorMessage || 'Não foi possível salvar a quantidade de guarda-sóis.',
        });
        return;
      }
      setFeedback({
        type: 'success',
        message: `Quantidade de guarda-sóis salva no servidor (${totalCount} unidades)!`,
      });
      setTimeout(() => setFeedback(null), 4000);
    } finally {
      setIsSaving(false);
    }
  };

  const occupiedCount = (activeKiosk?.umbrellas ?? []).filter((u) => u.status !== 'Livre').length;
  const freeCount = Math.max(0, totalCount - occupiedCount);

  // Generate complete list of umbrellas up to totalCount
  const allUmbrellasList = Array.from({ length: totalCount }, (_, i) => {
    const num = i + 1;
    const existing = (activeKiosk?.umbrellas ?? []).find((u) => u.umbrellaNumber === num);
    return (
      existing || {
        umbrellaNumber: num,
        qrCodeHash: `QR-${activeKiosk.id}-GS${num}`,
        status: 'Livre' as const,
        customerName: '',
        customerPhone: '',
        securityCode: '4321',
        locationEnabled: true,
        coordinates: 'Orla da Praia',
        peopleCount: 2,
        limitMode: 'per_person' as const,
        spendingLimit: 120,
        checkInTime: '',
      }
    );
  });

  return (
    <div className="space-y-4 pb-20 animate-fade-in">
      {/* Feedback de Persistência */}
      {feedback && (
        <div
          data-testid="umbrellas-config-feedback"
          className={`p-3 border rounded-2xl text-xs flex items-center justify-between gap-2 shadow-md ${
            feedback.type === 'success'
              ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
              : 'bg-rose-50 border-rose-300 text-rose-950'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
            )}
            <span className="font-bold">{feedback.message}</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {feedback.type === 'error' && onOpenAccessModal && (
              <button
                type="button"
                onClick={onOpenAccessModal}
                className="px-2.5 py-1 rounded-lg bg-slate-950 text-amber-300 text-[11px] font-black flex items-center gap-1 cursor-pointer"
              >
                <KeyRound className="w-3 h-3" />
                <span>Entrar</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setFeedback(null)}
              className="font-bold p-1 cursor-pointer"
            >
              ×
            </button>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* CARD PRINCIPAL: DEFINIR QUANTIDADE DE GUARDA-SÓIS DO QUIOSQUE              */}
      {/* ========================================================================= */}
      <div className="bg-white rounded-3xl p-5 border border-slate-200 shadow-sm space-y-4 text-slate-900">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-2xl bg-sky-600 text-white flex items-center justify-center shadow-md shadow-sky-600/20 shrink-0">
              <Umbrella className="w-5 h-5" />
            </div>
            <div>
              <span className="text-[10px] uppercase font-bold tracking-wider text-sky-700 bg-sky-50 px-2 py-0.5 rounded-full inline-block">
                Capacidade da Areia
              </span>
              <h2 className="text-base font-bold text-slate-900 leading-tight mt-0.5">
                Quantidade de Guarda-Sóis
              </h2>
            </div>
          </div>

          <span className="text-xs font-mono font-bold px-2.5 py-1 bg-slate-900 text-white rounded-xl">
            {activeKiosk.name}
          </span>
        </div>

        <p className="text-xs text-slate-600 leading-relaxed">
          Defina quantos guarda-sóis o quiosque disponibiliza na faixa de areia. O sistema gerencia as comandas e os QR Codes individuais de cada um.
        </p>

        {/* Stepper & Campo Editável de Alto Contraste */}
        <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200 flex flex-col items-center gap-3">
          <div className="w-full flex items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => handleAdjust(-5)}
                className="w-10 h-10 rounded-xl bg-white border border-slate-300 text-slate-800 hover:bg-slate-100 flex items-center justify-center font-bold text-xs shadow-xs active:scale-95 transition-all cursor-pointer"
                title="Diminuir 5"
              >
                -5
              </button>
              <button
                type="button"
                onClick={() => handleAdjust(-1)}
                className="w-10 h-10 rounded-xl bg-white border border-slate-300 text-slate-800 hover:bg-slate-100 flex items-center justify-center font-bold text-xs shadow-xs active:scale-95 transition-all cursor-pointer"
                title="Diminuir 1"
              >
                -1
              </button>
            </div>

            <div className="text-center flex flex-col items-center">
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  min="1"
                  max="200"
                  value={totalCount}
                  onChange={(e) => setTotalCount(Math.max(1, Math.min(200, parseInt(e.target.value) || 1)))}
                  className="w-24 text-center text-3xl font-black font-display font-mono text-slate-950 bg-white border-2 border-sky-500 rounded-xl py-1 shadow-inner focus:outline-none focus:ring-2 focus:ring-sky-400"
                />
              </div>
              <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider mt-1">
                Guarda-sóis na Praia (Editável)
              </span>
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => handleAdjust(1)}
                className="w-10 h-10 rounded-xl bg-sky-100 border border-sky-300 text-sky-800 hover:bg-sky-200 flex items-center justify-center font-bold text-xs shadow-xs active:scale-95 transition-all cursor-pointer"
                title="Aumentar 1"
              >
                +1
              </button>
              <button
                type="button"
                onClick={() => handleAdjust(5)}
                className="w-10 h-10 rounded-xl bg-sky-600 text-white hover:bg-sky-500 flex items-center justify-center font-bold text-xs shadow-md shadow-sky-600/20 active:scale-95 transition-all cursor-pointer"
                title="Aumentar 5"
              >
                +5
              </button>
            </div>
          </div>
        </div>

        {/* Presets Rápidos com 1 Toque */}
        <div className="space-y-1.5">
          <span className="text-[11px] font-semibold text-slate-500">
            Ou selecione uma quantidade padrão:
          </span>
          <div className="grid grid-cols-6 gap-1.5">
            {presets.map((num) => (
              <button
                key={num}
                type="button"
                onClick={() => setTotalCount(num)}
                className={`py-2 rounded-xl text-xs font-mono font-bold border transition-all active:scale-95 ${
                  totalCount === num
                    ? 'bg-slate-900 text-white border-slate-900 shadow-sm'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                }`}
              >
                {num}
              </button>
            ))}
          </div>
        </div>

        {/* Resumo de Ocupação Atual */}
        <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-100 text-center">
          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-[10px] text-slate-500 block font-medium">Total</span>
            <span className="text-sm font-bold font-mono text-slate-900">{totalCount}</span>
          </div>
          <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-100">
            <span className="text-[10px] text-emerald-800 block font-medium">Livres</span>
            <span className="text-sm font-bold font-mono text-emerald-700">{freeCount}</span>
          </div>
          <div className="p-2.5 rounded-xl bg-sky-50 border border-sky-100">
            <span className="text-[10px] text-sky-800 block font-medium">Ocupados</span>
            <span className="text-sm font-bold font-mono text-sky-700">{occupiedCount}</span>
          </div>
        </div>

        {/* Botão de Salvar Alteração */}
        <button
          type="button"
          data-testid="save-total-umbrellas-btn"
          disabled={isSaving}
          onClick={handleSave}
          className="w-full min-h-[50px] rounded-2xl bg-slate-900 hover:bg-slate-800 disabled:opacity-50 active:scale-[0.98] text-white text-sm font-bold flex items-center justify-center gap-2 shadow-md transition-all cursor-pointer"
        >
          <Save className="w-4 h-4 text-amber-400" />
          <span>{isSaving ? 'Salvando no servidor...' : `Salvar Quantidade (${totalCount} Guarda-Sóis)`}</span>
        </button>
      </div>

      {/* ========================================================================= */}
      {/* GRADE DE GUARDA-SÓIS E ATALHO PARA GESTÃO OFICIAL DE QR CODES             */}
      {/* ========================================================================= */}
      <div className="bg-white rounded-3xl p-5 border border-slate-200 shadow-sm space-y-3">
        {onOpenQrManagement && (
          <button
            type="button"
            data-testid="umbrellas-open-qr-management-btn"
            onClick={onOpenQrManagement}
            className="w-full min-h-[44px] px-3.5 py-2.5 rounded-2xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-black flex items-center justify-between gap-2 cursor-pointer transition-colors"
          >
            <span className="flex items-center gap-2">
              <QrCode className="w-4 h-4 text-sky-400" />
              <span>Gestão Oficial de QR Codes (Visualizar, Baixar e Imprimir)</span>
            </span>
            <span className="text-[10px] font-bold text-sky-300">Abrir →</span>
          </button>
        )}

        <div className="flex items-center justify-between border-b border-slate-100 pb-2">
          <div>
            <h3 className="text-sm font-bold text-slate-900">
              Grade Geral de Guarda-Sóis ({totalCount})
            </h3>
            <p className="text-[11px] text-slate-500">
              {onOpenQrManagement
                ? 'Para gerar ou imprimir QR Codes oficiais, acesse a gestão de QR Codes acima'
                : 'Acompanhe a ocupação dos guarda-sóis na faixa de areia'}
            </p>
          </div>

          <div className="flex items-center gap-2 text-[10px]">
            <span className="flex items-center gap-1 font-medium text-emerald-700">
              <span className="w-2 h-2 rounded-full bg-emerald-500" />
              Livre
            </span>
            <span className="flex items-center gap-1 font-medium text-sky-700">
              <span className="w-2 h-2 rounded-full bg-sky-500" />
              Ocupado
            </span>
          </div>
        </div>

        <div className="grid grid-cols-4 sm:grid-cols-6 gap-2">
          {allUmbrellasList.map((u) => {
            const isLivre = u.status === 'Livre';
            const isClosing = u.billClosing?.status === 'solicitado';

            return (
              <button
                key={u.umbrellaNumber}
                type="button"
                onClick={() => {
                  if (onOpenQrManagement) {
                    onOpenQrManagement();
                  } else if (onSelectUmbrella) {
                    onSelectUmbrella(u.umbrellaNumber);
                  }
                }}
                className={`p-2.5 rounded-2xl border text-center transition-all active:scale-95 relative flex flex-col items-center justify-between min-h-[76px] cursor-pointer ${
                  isClosing
                    ? 'bg-amber-50 border-amber-400 shadow-xs ring-2 ring-amber-400/50'
                    : !isLivre
                    ? 'bg-sky-50 border-sky-300 shadow-xs'
                    : 'bg-slate-50 hover:bg-slate-100 border-slate-200'
                }`}
              >
                <span className="text-[10px] text-slate-500 font-bold block">GS</span>
                <span className="text-base font-black font-mono text-slate-900">
                  #{u.umbrellaNumber}
                </span>

                <span
                  className={`text-[9px] font-bold px-1.5 py-0.2 rounded-full mt-1 ${
                    isClosing
                      ? 'bg-amber-400 text-slate-950 animate-pulse'
                      : !isLivre
                      ? 'bg-sky-600 text-white'
                      : 'bg-emerald-100 text-emerald-800'
                  }`}
                >
                  {isClosing ? 'Conta' : isLivre ? 'Livre' : 'Ocupado'}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};
