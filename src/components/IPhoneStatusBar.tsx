import React, { useEffect, useState } from 'react';
import { Wifi, Umbrella, Bell, Sparkles } from 'lucide-react';
import { getBrazilTimeStr } from '../utils/brazilTime';

interface IPhoneStatusBarProps {
  umbrellaNumber?: number;
  kioskName?: string;
  activeOrdersCount?: number;
  securityCode?: string;
}

export const IPhoneStatusBar: React.FC<IPhoneStatusBarProps> = React.memo(({
  umbrellaNumber = 14,
  kioskName = 'Quiosque Estrela do Mar',
  activeOrdersCount = 0,
  securityCode = '',
}) => {
  const [time, setTime] = useState<string>(() => getBrazilTimeStr());
  const [islandExpanded, setIslandExpanded] = useState<boolean>(false);

  useEffect(() => {
    const updateTime = () => {
      const next = getBrazilTimeStr();
      setTime((prev) => (prev === next ? prev : next));
    };
    updateTime();
    const interval = setInterval(updateTime, 30000);
    return () => clearInterval(interval);
  }, []);

  return (
    <div className="hidden sm:block relative z-40 select-none">
      {/* Top iOS Status Bar row */}
      <div className="flex items-center justify-between px-7 pt-3.5 pb-2 text-[13px] font-semibold tracking-tight text-slate-900">
        {/* Left: Time */}
        <span className="font-semibold tracking-tight text-[13px] w-14">{time}</span>

        {/* Center: Dynamic Island */}
        <div
          onClick={() => setIslandExpanded(!islandExpanded)}
          title="Dynamic Island (Toque para expandir Live Activity)"
          className={`cursor-pointer transition-all duration-300 ease-out bg-black text-white rounded-full flex items-center justify-between shadow-md hover:scale-[1.02] active:scale-95 ${
            islandExpanded
              ? 'w-64 h-11 px-4 py-1.5 rounded-3xl'
              : 'w-28 h-7 px-2.5'
          }`}
        >
          {islandExpanded ? (
            <div className="w-full flex items-center justify-between gap-2 text-[11px] animate-fade-in">
              <div className="flex items-center gap-1.5 truncate">
                <div className="w-5 h-5 rounded-full bg-sky-500 text-white flex items-center justify-center shrink-0">
                  <Umbrella className="w-3 h-3" />
                </div>
                <div className="truncate text-left leading-tight">
                  <div className="font-bold text-[10px] text-sky-300 truncate">
                    GS #{umbrellaNumber} · {kioskName}
                  </div>
                  <div className="text-[9px] text-slate-300">
                    {activeOrdersCount > 0 ? `${activeOrdersCount} pedido(s) em preparo` : 'Mesa ativa na praia'}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <span className="text-[9px] font-mono px-2 py-0.5 rounded-full bg-amber-400 text-slate-950 font-bold shrink-0 shadow-2xs">
                  Cód: {securityCode}
                </span>
                <span className="text-[9px] font-mono px-1.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 font-semibold shrink-0">
                  Ao Vivo
                </span>
              </div>
            </div>
          ) : (
            <div className="w-full flex items-center justify-between px-1">
              {/* Left Island Dot */}
              <div className="flex items-center gap-1">
                <span className="w-2.5 h-2.5 rounded-full bg-sky-400" />
                <span className="text-[9px] font-bold text-slate-300 font-mono">
                  #{umbrellaNumber}
                </span>
              </div>
              {/* Camera Lens simulator */}
              <div className="w-3 h-3 rounded-full bg-slate-900 ring-1 ring-slate-800 flex items-center justify-center">
                <div className="w-1.5 h-1.5 rounded-full bg-[#111] ring-1 ring-sky-950" />
              </div>
            </div>
          )}
        </div>

        {/* Right: iOS Cellular, Wi-Fi, Battery Pill */}
        <div className="flex items-center gap-1.5 w-14 justify-end text-slate-900">
          {/* iOS 4 Cellular Signal Bars */}
          <div className="flex items-end gap-[1.5px] h-3">
            <span className="w-[2.5px] h-1 bg-slate-900 rounded-[0.5px]" />
            <span className="w-[2.5px] h-1.5 bg-slate-900 rounded-[0.5px]" />
            <span className="w-[2.5px] h-2 bg-slate-900 rounded-[0.5px]" />
            <span className="w-[2.5px] h-2.5 bg-slate-900 rounded-[0.5px]" />
          </div>

          {/* Wi-Fi Icon */}
          <Wifi className="w-3.5 h-3.5 stroke-[2.5]" />

          {/* iOS Battery Pill */}
          <div className="relative flex items-center ml-0.5">
            <div className="w-5 h-2.5 rounded-[4px] border-[1.5px] border-slate-900 p-[1px] flex items-center">
              <div className="w-full h-full bg-slate-900 rounded-[1.5px]" />
            </div>
            <div className="w-[1.5px] h-1 bg-slate-900 rounded-r-[1px] -ml-[0.5px]" />
          </div>
        </div>
      </div>
    </div>
  );
});
