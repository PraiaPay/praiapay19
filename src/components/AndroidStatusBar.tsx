import React, { useEffect, useState } from 'react';
import { Wifi, BatteryMedium, SignalHigh } from 'lucide-react';
import { getBrazilTimeStr } from '../utils/brazilTime';

interface AndroidStatusBarProps {
  darkTheme?: boolean;
}

export const AndroidStatusBar: React.FC<AndroidStatusBarProps> = ({ darkTheme = false }) => {
  const [time, setTime] = useState<string>('11:42');

  useEffect(() => {
    const updateTime = () => {
      setTime(getBrazilTimeStr());
    };
    updateTime();
    const interval = setInterval(updateTime, 30000);
    return () => clearInterval(interval);
  }, []);

  const textColor = darkTheme ? 'text-white' : 'text-slate-900';

  return (
    <div
      className={`hidden sm:flex relative z-30 items-center justify-between px-6 pt-3 pb-2 text-[12px] font-medium select-none ${textColor}`}
    >
      {/* Current Time */}
      <span className="font-semibold tracking-tight">{time}</span>

      {/* Front Camera Punch Hole */}
      <div className="absolute left-1/2 top-3 -translate-x-1/2 w-4 h-4 bg-black rounded-full ring-2 ring-black/10 shadow-inner" />

      {/* Android System Icons (5G, Wi-Fi, Battery) */}
      <div className="flex items-center gap-1.5 opacity-90">
        <span className="text-[10px] font-bold font-mono tracking-tighter mr-0.5">5G</span>
        <SignalHigh className="w-3.5 h-3.5" />
        <Wifi className="w-3.5 h-3.5" />
        <div className="flex items-center gap-0.5">
          <BatteryMedium className="w-4 h-4" />
          <span className="text-[10px] font-mono tabular-nums">89%</span>
        </div>
      </div>
    </div>
  );
};
