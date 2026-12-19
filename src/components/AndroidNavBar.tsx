import React from 'react';
import {
  QrCode,
  Utensils,
  Receipt,
  Store,
  Compass,
} from 'lucide-react';

export type MobileTab = 'checkin' | 'menu' | 'account' | 'kiosks';

interface AndroidNavBarProps {
  activeTab: MobileTab;
  onTabChange: (tab: MobileTab) => void;
  activeOrdersCount: number;
}

export const AndroidNavBar: React.FC<AndroidNavBarProps> = ({
  activeTab,
  onTabChange,
  activeOrdersCount,
}) => {
  const tabs: { id: MobileTab; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
    { id: 'checkin', label: 'Guarda-Sol', icon: QrCode },
    { id: 'menu', label: 'Cardápio', icon: Utensils },
    { id: 'account', label: 'Comanda', icon: Receipt },
    { id: 'kiosks', label: 'Quiosques', icon: Store },
  ];

  const handleTap = (tabId: MobileTab) => {
    // Android haptic vibration on touch
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      try {
        navigator.vibrate(25);
      } catch {
        // ignore
      }
    }
    onTabChange(tabId);
  };

  return (
    <nav className="sticky bottom-0 left-0 right-0 z-40 bg-white/95 backdrop-blur-md border-t border-slate-200 pb-[calc(env(safe-area-inset-bottom,0px)+8px)]">
      <div className="max-w-md mx-auto grid grid-cols-4 h-16 items-center px-2">
        {tabs.map((tab) => {
          const isActive = activeTab === tab.id;
          const Icon = tab.icon;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => handleTap(tab.id)}
              className="relative min-h-[48px] flex flex-col items-center justify-center py-1 transition-all active:scale-95"
            >
              <div
                className={`flex items-center justify-center w-8 h-8 rounded-full transition-colors ${
                  isActive ? 'bg-[#0284C7] text-white shadow-xs' : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                <Icon className="w-4 h-4" />
              </div>
              <span
                className={`text-[10px] font-medium tracking-tight mt-0.5 truncate max-w-[72px] ${
                  isActive ? 'text-[#0284C7] font-semibold' : 'text-slate-500'
                }`}
              >
                {tab.label}
              </span>

              {/* Order counter badge on Menu or Comanda */}
              {tab.id === 'menu' && activeOrdersCount > 0 && (
                <span className="absolute top-1 right-3 w-4 h-4 bg-amber-500 text-white text-[9px] font-bold rounded-full flex items-center justify-center font-mono tabular-nums">
                  {activeOrdersCount}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Android Gesture Bar */}
      <div className="w-32 h-1 bg-slate-300 rounded-full mx-auto mb-1" />
    </nav>
  );
};
