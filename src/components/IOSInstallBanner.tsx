import React, { useState } from 'react';
import { Share, PlusSquare, X, Smartphone, ArrowUpRight } from 'lucide-react';

interface IOSInstallBannerProps {
  onOpenGuide: () => void;
  isStandalone?: boolean;
}

export const IOSInstallBanner: React.FC<IOSInstallBannerProps> = ({
  onOpenGuide,
  isStandalone = false,
}) => {
  const [dismissed, setDismissed] = useState(false);

  if (isStandalone || dismissed) {
    return null;
  }

  return (
    <div className="bg-gradient-to-r from-slate-900 via-sky-950 to-slate-900 text-white px-3.5 py-2.5 shadow-md flex items-center justify-between gap-2.5 z-30 transition-all border-b border-sky-800/40">
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="w-8 h-8 rounded-xl bg-white/10 backdrop-blur-sm flex items-center justify-center shrink-0 border border-white/20">
          <Smartphone className="w-4 h-4 text-sky-300" />
        </div>
        <div className="min-w-0">
          <div className="text-xs font-bold leading-tight truncate flex items-center gap-1.5">
            Instalar no iPhone (iOS Safari)
            <span className="hidden xs:inline-block px-1.5 py-0.2 bg-[#007AFF] text-white font-bold text-[9px] rounded-full uppercase">
              Web Clip
            </span>
          </div>
          <div className="text-[10px] text-sky-200/90 truncate">
            Toque em Compartilhar e Adicionar à Tela de Início
          </div>
        </div>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={onOpenGuide}
          className="px-3 py-1.5 rounded-lg bg-sky-500 hover:bg-sky-400 active:scale-95 text-white font-bold text-xs transition-all shadow-sm flex items-center gap-1.5 shrink-0"
        >
          <Share className="w-3.5 h-3.5" />
          <span>Ver Como</span>
        </button>

        <button
          type="button"
          onClick={() => setDismissed(true)}
          aria-label="Dispensar aviso de instalação do iOS"
          className="w-7 h-7 rounded-lg hover:bg-white/10 text-slate-300 hover:text-white flex items-center justify-center transition-colors shrink-0"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};
