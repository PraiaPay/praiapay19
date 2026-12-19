import React from 'react';
import { QrCode, Utensils, Receipt, Store } from 'lucide-react';
import { MobileTab } from './AndroidNavBar';

interface IPhoneNavBarProps {
  activeTab: MobileTab;
  onTabChange: (tab: MobileTab) => void;
  activeOrdersCount: number;
}

export const IPhoneNavBar: React.FC<IPhoneNavBarProps> = ({
  activeTab,
  onTabChange,
  activeOrdersCount,
}) => {
  const tabs: {
    id: MobileTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }[] = [
    { id: 'checkin', label: 'Guarda-Sol', icon: QrCode },
    { id: 'menu', label: 'Cardápio', icon: Utensils },
    { id: 'account', label: 'Comanda', icon: Receipt },
    { id: 'kiosks', label: 'Quiosques', icon: Store },
  ];

  const handleTap = (tabId: MobileTab) => {
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      try {
        navigator.vibrate(20);
      } catch {
        // safe ignore on iOS
      }
    }
    onTabChange(tabId);
  };

  return (
    <nav className="sticky bottom-0 left-0 right-0 z-40 bg-white/85 backdrop-blur-xl border-t border-slate-200/60 pt-2 pb-[calc(env(safe-area-inset-bottom,0px)+10px)] select-none transition-all">
      <div className="max-w-md mx-auto grid grid-cols-4 items-center px-3">
        {tabs.map((tab) => {
          const isActive = activeTab === tab.id;
          const Icon = tab.icon;

          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => handleTap(tab.id)}
              className="relative min-h-[44px] flex flex-col items-center justify-center transition-transform active:scale-90"
            >
              <div className="relative">
                <Icon
                  className={`w-5 h-5 transition-colors ${
                    isActive
                      ? 'text-[#007AFF] stroke-[2.4]'
                      : 'text-slate-400 hover:text-slate-600 stroke-[1.8]'
                  }`}
                />

                {/* Badge for active orders */}
                {tab.id === 'menu' && activeOrdersCount > 0 && (
                  <span className="absolute -top-1 -right-2 min-w-4 h-4 px-1 bg-[#FF3B30] text-white text-[9px] font-bold rounded-full flex items-center justify-center font-mono">
                    {activeOrdersCount}
                  </span>
                )}
              </div>

              <span
                className={`text-[10px] mt-1 font-medium tracking-tight transition-colors ${
                  isActive ? 'text-[#007AFF] font-semibold' : 'text-slate-400'
                }`}
              >
                {tab.label}
              </span>
            </button>
          );
        })}
      </div>

      {/* iOS Cupertino Home Indicator */}
      <div className="w-36 h-1 bg-slate-900/40 rounded-full mx-auto mt-2" />
    </nav>
  );
};
