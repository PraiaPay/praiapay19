import React, { useState } from 'react';
import { usePWAInstall } from '../hooks/usePWAInstall';
import { Download, Smartphone, X, Check, Sparkles } from 'lucide-react';

interface PWAInstallBannerProps {
  onOpenDeviceGuide?: () => void;
}

export const PWAInstallBanner: React.FC<PWAInstallBannerProps> = ({ onOpenDeviceGuide }) => {
  const { isInstallable, isInstalled, install } = usePWAInstall();
  const [dismissed, setDismissed] = useState(false);
  const [installing, setInstalling] = useState(false);

  // If already running standalone as an installed app or dismissed by user
  if (isInstalled || dismissed) {
    return null;
  }

  const handleInstallClick = async () => {
    if (isInstallable) {
      setInstalling(true);
      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        navigator.vibrate?.([30, 40, 30]);
      }
      const success = await install();
      setInstalling(false);
      if (success) {
        setDismissed(true);
      }
    } else if (onOpenDeviceGuide) {
      onOpenDeviceGuide();
    }
  };

  return (
    <div className="bg-gradient-to-r from-sky-600 via-sky-700 to-indigo-700 text-white px-3.5 py-2.5 shadow-md flex items-center justify-between gap-2.5 z-30 transition-all">
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="w-8 h-8 rounded-xl bg-white/20 backdrop-blur-sm flex items-center justify-center shrink-0 border border-white/20">
          <Smartphone className="w-4 h-4 text-white" />
        </div>
        <div className="min-w-0">
          <div className="text-xs font-bold leading-tight truncate flex items-center gap-1.5">
            Instalar App no Android
            <span className="hidden xs:inline-block px-1.5 py-0.2 bg-amber-400 text-slate-950 font-bold text-[9px] rounded-full uppercase">
              WebAPK
            </span>
          </div>
          <div className="text-[10px] text-sky-100 truncate">
            {isInstallable
              ? 'Instale agora para usar em tela cheia e offline na praia'
              : 'Adicione à tela inicial para ter ícone de app nativo'}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={handleInstallClick}
          disabled={installing}
          className="px-3 py-1.5 rounded-lg bg-white text-sky-900 font-bold text-xs hover:bg-sky-50 active:scale-95 transition-all shadow-sm flex items-center gap-1.5 shrink-0"
        >
          <Download className="w-3.5 h-3.5 text-sky-600" />
          <span>{installing ? 'Instalando...' : 'Instalar'}</span>
        </button>

        <button
          type="button"
          onClick={() => setDismissed(true)}
          aria-label="Dispensar aviso de instalação"
          className="w-7 h-7 rounded-lg hover:bg-white/10 text-sky-200 hover:text-white flex items-center justify-center transition-colors shrink-0"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};
