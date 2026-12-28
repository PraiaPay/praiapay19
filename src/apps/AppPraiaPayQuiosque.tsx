import React, { useState, useRef } from 'react';
import {
  AttendantCallEntry,
  KioskProfile,
  MenuItem,
} from '../data/kiosksData';
import { IPhoneStatusBar } from '../components/IPhoneStatusBar';
import { AndroidStatusBar } from '../components/AndroidStatusBar';
import { KioskScreenState, MobileKiosksOperator } from '../components/MobileKiosksOperator';
import { KioskNewOrderAlertModal } from '../components/KioskNewOrderAlertModal';
import { KioskAttendantCallAlertModal } from '../components/KioskAttendantCallAlertModal';
import { Store, RefreshCw } from 'lucide-react';

import type { UpdateKioskProfilePayload } from '../services/operationsApiClient';

interface AppPraiaPayQuiosqueProps {
  kiosks: KioskProfile[];
  activeKiosk: KioskProfile | null;
  deviceMode?: 'iphone' | 'android';
  onSelectKiosk: (kioskId: string) => void;
  onUpdateKiosk?: (updated: KioskProfile) => void;
  onSaveKioskProfile?: (
    kioskId: string,
    payload: UpdateKioskProfilePayload
  ) => Promise<{ success: boolean; kiosk?: KioskProfile; errorMessage?: string }>;
  onRegisterNewKiosk?: (newKiosk: KioskProfile) => void;
  onUpdateMenu?: (updatedMenu: MenuItem[]) => void;
  onUpdateTotalUmbrellas?: (total: number) => Promise<{ success: boolean; errorMessage?: string } | void> | void;
  onConfirmUmbrella: (umbrellaNumber: number) => void;
  onReleaseUmbrella?: (umbrellaNumber: number) => void;
  onTransferUmbrella?: (
    fromUmbrellaNumber: number,
    toUmbrellaNumber: number,
    reason?: string
  ) => Promise<void> | void;
  onAcceptOrder: (orderId: string) => void;
  onDenyOrder?: (orderId: string, reason?: string) => void;
  onReadyOrder?: (orderId: string) => void;
  onDeliverOrder: (orderId: string, verifiedCode?: string) => Promise<{ success: boolean; errorMessage?: string } | void> | void;
  onToggleMenuStock: (menuItemId: string) => void;
  onUpdateMonetization?: (
    kioskId: string,
    model: 'fixed' | 'percentage',
    commissionPercentage: number,
    monthlyGrowthPercent: number
  ) => void;
  onAcceptBillClosing?: (umbrellaNumber: number, attendantId: string) => void;
  onConfirmZeroConsumptionClosing?: (umbrellaNumber: number, attendantId: string) => void;
  onFinalizeBillClosing?: (
    umbrellaNumber: number,
    posDetails: {
      posAmountReceived: number;
      subtotal: number;
      posReconciled: boolean;
      paymentEntries?: Array<{ modality: 'credito' | 'debito' | 'pix' | 'dinheiro'; amount: number }>;
      paymentMethod?: 'credito' | 'debito' | 'pix' | 'dinheiro' | 'misto';
    }
  ) => Promise<void> | void;
  onToggleAttendantAvailability?: (kioskId: string, attendantId: string) => void;
  onDailyClosing?: (
    kioskId: string,
    action: 'encerrar_dia',
    notes?: string
  ) => Promise<void> | void;
  onOpenTestModal?: () => void;
  latestNewOrder?: any;
  onClearLatestNewOrder?: () => void;
  onSelectUmbrella?: (umbrellaNumber: number) => void;
  initialScreen?: any;
  isSyncingKiosks?: boolean;
  enforceOperatorAuth?: boolean;
  onRefreshActiveKiosk?: (
    kioskId?: string
  ) => Promise<{
    success: boolean;
    errorMessage?: string;
    mustChangePassword?: boolean;
    mustChangePin?: boolean;
  } | void> | void;
  operatorKioskLoadError?: string | null;
  operatorKioskLoaded?: boolean;
  onRefreshKiosks?: () => void;
  pendingAttendantCalls?: AttendantCallEntry[];
  onAcceptAttendantCall?: (callId: string) => Promise<boolean | void> | void;
  acceptingAttendantCallId?: string | null;
  inProgressAttendantCalls?: AttendantCallEntry[];
  onCloseAttendantCall?: (callId: string) => Promise<void> | void;
  closingAttendantCallId?: string | null;
  attendantCallError?: string | null;
  onClearAttendantCallError?: () => void;
}

export const AppPraiaPayQuiosque: React.FC<AppPraiaPayQuiosqueProps> = ({
  kiosks,
  activeKiosk,
  deviceMode = 'iphone',
  onSelectKiosk,
  onUpdateKiosk,
  onSaveKioskProfile,
  onRegisterNewKiosk,
  onUpdateMenu,
  onUpdateTotalUmbrellas,
  onConfirmUmbrella,
  onReleaseUmbrella,
  onTransferUmbrella,
  onAcceptOrder,
  onDenyOrder,
  onReadyOrder,
  onDeliverOrder,
  onToggleMenuStock,
  onUpdateMonetization,
  onAcceptBillClosing,
  onConfirmZeroConsumptionClosing,
  onFinalizeBillClosing,
  onToggleAttendantAvailability,
  onDailyClosing,
  onOpenTestModal,
  latestNewOrder,
  onClearLatestNewOrder,
  onSelectUmbrella,
  initialScreen,
  isSyncingKiosks = false,
  enforceOperatorAuth = false,
  onRefreshActiveKiosk,
  operatorKioskLoadError = null,
  operatorKioskLoaded = false,
  onRefreshKiosks,
  pendingAttendantCalls,
  onAcceptAttendantCall,
  acceptingAttendantCallId = null,
  inProgressAttendantCalls,
  onCloseAttendantCall,
  closingAttendantCallId = null,
  attendantCallError = null,
  onClearAttendantCallError,
}) => {
  const [currentOperatorScreen, setCurrentOperatorScreen] = useState<KioskScreenState>(
    initialScreen || 'painel'
  );
  const [navigateRequest, setNavigateRequest] = useState<{
    screen: KioskScreenState;
    nonce: number;
  } | null>(null);
  const navNonceRef = useRef<number>(0);
  const [minimizedCallIds, setMinimizedCallIds] = useState<string[]>([]);

  if (!activeKiosk) {
    return (
      <div className="w-full h-full flex flex-col bg-[#F8FAFC] text-slate-900 select-none overflow-hidden font-sans relative">
        {deviceMode === 'iphone' ? (
          <IPhoneStatusBar
            umbrellaNumber={0}
            kioskName="PraiaPay Quiosque"
            activeOrdersCount={0}
            securityCode="OPR"
          />
        ) : (
          <AndroidStatusBar />
        )}

        <main className="flex-1 w-full overflow-hidden relative">
          <div
            data-testid="kiosk-empty-db-state"
            className="w-full h-full flex flex-col items-center justify-center p-5 text-center space-y-4 overflow-y-auto"
          >
            <div className="w-14 h-14 rounded-2xl bg-amber-500/15 border border-amber-500/30 text-amber-600 flex items-center justify-center">
              <Store className="w-7 h-7" />
            </div>

            <div className="space-y-1.5 max-w-xs">
              <h2 className="text-base font-black text-slate-950">
                {isSyncingKiosks
                  ? 'Sincronizando com o servidor...'
                  : 'Nenhum quiosque ativo no banco oficial'}
              </h2>
              <p className="text-xs text-slate-600 leading-relaxed">
                {isSyncingKiosks
                  ? 'Consultando os quiosques oficiais cadastrados no PraiaPay.'
                  : 'Não há quiosques ativos disponíveis no servidor. Aguarde a aprovação administrativa ou atualize a página. Para um primeiro cadastro, utilize a opção “Sou do Quiosque → Primeiro acesso” na tela inicial.'}
              </p>
            </div>

            <div className="flex flex-wrap items-center justify-center gap-2 w-full max-w-xs pt-1">
              {onRefreshKiosks && (
                <button
                  type="button"
                  data-testid="kiosk-empty-refresh-btn"
                  onClick={onRefreshKiosks}
                  className="min-h-[40px] px-3.5 py-2 rounded-xl bg-white hover:bg-slate-100 border border-slate-300 text-slate-800 text-xs font-bold flex items-center gap-1.5 shadow-2xs cursor-pointer active:scale-95 transition-all"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Atualizar</span>
                </button>
              )}
            </div>
          </div>
        </main>
      </div>
    );
  }

  // Filter orders waiting for kitchen acceptance
  const pendingArrivalOrders = (activeKiosk?.orders ?? []).filter(
    (o) => o.status === 'Aguardando Aceite'
  );

  const pendingOrders = (activeKiosk?.orders ?? []).filter(
    (o) => o.status !== 'Entregue no Guarda-Sol' && o.status !== 'Negado · Produto Acabou'
  );

  const handleUpdateKioskData = (updated: KioskProfile) => {
    if (onUpdateKiosk) {
      onUpdateKiosk(updated);
    }
  };

  const handleUpdateMenuData = (updatedMenu: MenuItem[]) => {
    if (onUpdateMenu) {
      onUpdateMenu(updatedMenu);
    } else if (onUpdateKiosk) {
      onUpdateKiosk({
        ...activeKiosk,
        menu: updatedMenu,
      });
    }
  };

  const handleUpdateTotalUmbrellasData = async (total: number) => {
    if (onUpdateTotalUmbrellas) {
      return onUpdateTotalUmbrellas(total);
    }
    return {
      success: false,
      errorMessage: 'Serviço de atualização persistente de guarda-sóis indisponível.',
    };
  };

  const resolvedPendingAttendantCalls =
    pendingAttendantCalls ?? activeKiosk.pendingAttendantCalls ?? [];

  const handleAcceptCallFromOperator = async (callId: string): Promise<boolean> => {
    if (!onAcceptAttendantCall) return false;
    const confirmed = await onAcceptAttendantCall(callId);
    if (confirmed === true) {
      navNonceRef.current += 1;
      setNavigateRequest({ screen: 'atendimento', nonce: navNonceRef.current });
      return true;
    }
    return false;
  };

  const handleMinimizeModal = () => {
    const currentIds = resolvedPendingAttendantCalls.map((c) => c.id);
    setMinimizedCallIds((prev) => Array.from(new Set([...prev, ...currentIds])));
  };

  const handleOpenAtendimentoFromModal = () => {
    handleMinimizeModal();
    navNonceRef.current += 1;
    setNavigateRequest({ screen: 'atendimento', nonce: navNonceRef.current });
  };

  const hasUnminimizedPendingCalls = resolvedPendingAttendantCalls.some(
    (c) => !minimizedCallIds.includes(c.id)
  );
  const shouldShowAttendantCallModal =
    currentOperatorScreen !== 'atendimento' &&
    Boolean(onAcceptAttendantCall) &&
    resolvedPendingAttendantCalls.length > 0 &&
    hasUnminimizedPendingCalls;

  return (
    <div className="w-full h-full flex flex-col bg-[#F8FAFC] text-slate-900 select-none overflow-hidden font-sans relative">
      {/* Device Status Bar */}
      {deviceMode === 'iphone' ? (
        <IPhoneStatusBar
          umbrellaNumber={14}
          kioskName={activeKiosk.name}
          activeOrdersCount={pendingOrders.length}
          securityCode="OPR"
        />
      ) : (
        <AndroidStatusBar />
      )}

      {/* Main Single-Screen Content (One screen at a time, zero whole-page scroll) */}
      <main className="flex-1 w-full overflow-hidden relative">
        <MobileKiosksOperator
          kiosks={kiosks}
          activeKiosk={activeKiosk}
          onSelectKiosk={onSelectKiosk}
          onConfirmUmbrella={onConfirmUmbrella}
          onReleaseUmbrella={onReleaseUmbrella}
          onTransferUmbrella={onTransferUmbrella}
          onAcceptOrder={onAcceptOrder}
          onDenyOrder={onDenyOrder}
          onReadyOrder={onReadyOrder}
          onDeliverOrder={onDeliverOrder}
          onToggleMenuStock={onToggleMenuStock}
          onUpdateMonetization={onUpdateMonetization}
          onAcceptBillClosing={onAcceptBillClosing}
          onConfirmZeroConsumptionClosing={onConfirmZeroConsumptionClosing}
          onFinalizeBillClosing={onFinalizeBillClosing}
          onToggleAttendantAvailability={onToggleAttendantAvailability}
          onDailyClosing={onDailyClosing}
          onUpdateKiosk={handleUpdateKioskData}
          onSaveKioskProfile={onSaveKioskProfile}
          onRegisterNewKiosk={onRegisterNewKiosk}
          onUpdateMenu={handleUpdateMenuData}
          onUpdateTotalUmbrellas={handleUpdateTotalUmbrellasData}
          initialScreen={initialScreen}
          enforceOperatorAuth={enforceOperatorAuth}
          onRefreshActiveKiosk={onRefreshActiveKiosk}
          operatorKioskLoadError={operatorKioskLoadError}
          operatorKioskLoaded={operatorKioskLoaded}
          pendingAttendantCalls={resolvedPendingAttendantCalls}
          onAcceptAttendantCall={handleAcceptCallFromOperator}
          acceptingAttendantCallId={acceptingAttendantCallId}
          inProgressAttendantCalls={inProgressAttendantCalls ?? activeKiosk.inProgressAttendantCalls}
          onCloseAttendantCall={onCloseAttendantCall}
          closingAttendantCallId={closingAttendantCallId}
          attendantCallError={attendantCallError}
          onClearAttendantCallError={onClearAttendantCallError}
          navigateToScreenRequest={navigateRequest}
          onScreenChange={setCurrentOperatorScreen}
        />
      </main>

      {/* ========================================================================= */}
      {/* POP-UP / TELA DE ALERTA IMEDIATA NA HORA QUE O PEDIDO CHEGA                */}
      {/* Exigência do Usuário:                                                     */}
      {/* "Quando houver mais de um pedido simultaneamente exibir uma lista por     */}
      {/* ordem de chegada. Essa lista deve ficar exibida na tela até que todos os */}
      {/* pedidos sejam aceitos ou não. Deve haver botão para aceitar e para negar  */}
      {/* informando que o produto acabou..."                                       */}
      {/* ========================================================================= */}
      {pendingArrivalOrders.length > 0 && (
        <KioskNewOrderAlertModal
          orders={pendingArrivalOrders}
          menu={activeKiosk.menu}
          onAcceptOrder={(orderId) => {
            onAcceptOrder(orderId);
            if (pendingArrivalOrders.length <= 1 && onClearLatestNewOrder) {
              onClearLatestNewOrder();
            }
          }}
          onDenyOrder={(orderId, reason) => {
            if (onDenyOrder) {
              onDenyOrder(orderId, reason);
            }
            if (pendingArrivalOrders.length <= 1 && onClearLatestNewOrder) {
              onClearLatestNewOrder();
            }
          }}
          onAcceptAll={() => {
            const seenGroups = new Set<string>();
            for (const o of pendingArrivalOrders) {
              const gId = o.orderGroupId || o.id;
              if (seenGroups.has(gId)) continue;
              seenGroups.add(gId);
              onAcceptOrder(o.id);
            }
            if (onClearLatestNewOrder) onClearLatestNewOrder();
          }}
        />
      )}

      {shouldShowAttendantCallModal && (
        <KioskAttendantCallAlertModal
          calls={resolvedPendingAttendantCalls}
          acceptingCallId={acceptingAttendantCallId}
          errorMessage={attendantCallError}
          onAcceptCall={(callId) => {
            void handleAcceptCallFromOperator(callId);
          }}
          onDismissError={onClearAttendantCallError}
          onMinimize={handleMinimizeModal}
          onOpenAtendimento={handleOpenAtendimentoFromModal}
        />
      )}
    </div>
  );
};
