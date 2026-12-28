import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AttendantCallEntry,
  KioskProfile,
  OrderItemEntry,
  UmbrellaSession,
} from '../data/kiosksData';
import { MobileUmbrellaCheckIn } from '../components/MobileUmbrellaCheckIn';
import { MobileDigitalMenuVoice } from '../components/MobileDigitalMenuVoice';
import { MobileClientOrdersTracker } from '../components/MobileClientOrdersTracker';
import { MobileAccountSplitLimit } from '../components/MobileAccountSplitLimit';
import { IPhoneStatusBar } from '../components/IPhoneStatusBar';
import { AndroidStatusBar } from '../components/AndroidStatusBar';
import { ClientProductOutOfStockAlertModal } from '../components/ClientProductOutOfStockAlertModal';
import { ClientCallAttendantConfirmModal } from '../components/ClientCallAttendantConfirmModal';
import { ClientPwaInstallGate } from '../components/ClientPwaInstallGate';
import { usePWAInstall } from '../hooks/usePWAInstall';
import { QrEntryContext } from '../utils/pwaEntryContext';
import { getClientDeliveredOrders, getClientInProgressOrders } from '../utils/clientOrderSelectors';
import {
  Utensils,
  Clock,
  Receipt,
  Umbrella as UmbrellaIcon,
  QrCode,
  RefreshCw,
  Lock,
  Building2,
  BellRing,
  CheckCircle2,
} from 'lucide-react';

export type ClientMobileTab = 'menu' | 'orders' | 'account';

export interface AppPraiaPayClienteProps {
  kiosk: KioskProfile | null;
  kiosks?: KioskProfile[];
  onSelectKiosk?: (kioskId: string) => void;
  activeUmbrella: UmbrellaSession | null;
  currentDeviceId: string;
  deviceMode?: 'iphone' | 'android';
  onUpdateUmbrella: (session: UmbrellaSession) => void;
  onCancelBillClosing?: (
    umbrellaNumber: number
  ) => Promise<{ success: boolean; umbrella?: UmbrellaSession; errorMessage?: string }>;
  onConfirmByKiosk?: (umbrellaNumber: number) => void;
  onPlaceOrder: (order: Omit<OrderItemEntry, 'id' | 'timestamp'>) => Promise<boolean | void> | void;
  onPlaceOrderBatch?: (orders: Array<Omit<OrderItemEntry, 'id' | 'timestamp'>>) => Promise<boolean | void> | void;
  onAcceptOrder?: (orderId: string) => void;
  onDeliverOrder?: (orderId: string, verifiedCode?: string) => void;
  onConfirmOrderReceipt?: (orderId: string, pin: string) => Promise<{ success: boolean; errorMessage?: string }>;
  onToggleMenuStock?: (menuItemId: string) => void;
  onSwitchDevice?: (deviceId: string) => void;
  onOpenTestModal?: () => void;
  externalActiveTab?: ClientMobileTab;
  onTabChange?: (tab: ClientMobileTab) => void;
  deniedAlertOrder?: OrderItemEntry | null;
  onClearDeniedAlertOrder?: () => void;
  closedReceipt?: any;
  requireInstalledPwa?: boolean;
  isStandalonePwa?: boolean;
  pendingQrContext?: QrEntryContext | null;
  validatedQrLock?: {
    token: string;
    kioskId: string;
    kioskName: string;
    umbrellaId: string;
    umbrellaNumber: number;
    qrVersion: number;
    umbrellaStatus?: 'Livre' | 'Ocupado';
  } | null;
  qrValidationError?: string | null;
  isValidatingQrToken?: boolean;
  onDismissQrError?: () => void;
  isSyncingKiosks?: boolean;
  onRefreshKiosks?: () => void;
  isRegistrationConfirmedByBackend?: boolean;
  activeAttendantCall?: AttendantCallEntry | null;
  onCallAttendant?: () => Promise<boolean | void> | void;
  isCallingAttendant?: boolean;
  attendantCallError?: string | null;
  onClearAttendantCallError?: () => void;
}

export const AppPraiaPayCliente: React.FC<AppPraiaPayClienteProps> = ({
  kiosk,
  kiosks = [],
  onSelectKiosk,
  activeUmbrella,
  currentDeviceId,
  deviceMode = 'iphone',
  closedReceipt,
  onUpdateUmbrella,
  onCancelBillClosing,
  onConfirmByKiosk,
  onPlaceOrder,
  onPlaceOrderBatch,
  onAcceptOrder,
  onDeliverOrder,
  onConfirmOrderReceipt,
  onToggleMenuStock,
  onSwitchDevice,
  externalActiveTab,
  onTabChange,
  deniedAlertOrder,
  onClearDeniedAlertOrder,
  requireInstalledPwa = false,
  isStandalonePwa,
  pendingQrContext,
  validatedQrLock = null,
  qrValidationError = null,
  isValidatingQrToken = false,
  onDismissQrError,
  isSyncingKiosks = false,
  onRefreshKiosks,
  isRegistrationConfirmedByBackend,
  activeAttendantCall = null,
  onCallAttendant,
  isCallingAttendant = false,
  attendantCallError = null,
  onClearAttendantCallError,
}) => {
  const { isInstalled } = usePWAInstall();
  const effectiveIsInstalled =
    typeof isStandalonePwa === 'boolean' ? isStandalonePwa : isInstalled;

  const isUmbrellaOwnedByClient = Boolean(
    activeUmbrella &&
      activeUmbrella.status !== 'Livre' &&
      (!activeUmbrella.registeredDeviceId || activeUmbrella.registeredDeviceId === currentDeviceId)
  );
  const isRegistrationComplete =
    typeof isRegistrationConfirmedByBackend === 'boolean'
      ? isRegistrationConfirmedByBackend && isUmbrellaOwnedByClient
      : isUmbrellaOwnedByClient;
  const isCheckedIn = isRegistrationComplete;

  const [internalTab, setInternalTab] = useState<ClientMobileTab>('menu');
  const [showCheckIn, setShowCheckIn] = useState<boolean>(() => !isRegistrationComplete && !closedReceipt);
  const [showCallAttendantConfirm, setShowCallAttendantConfirm] = useState<boolean>(false);
  const [isSubmittingAttendantCall, setIsSubmittingAttendantCall] = useState<boolean>(false);
  const callAttendantInFlightRef = useRef<boolean>(false);
  const prevCheckedInRef = useRef<boolean>(isRegistrationComplete);
  const prevQrLockTokenRef = useRef<string | undefined>(validatedQrLock?.token);

  const activeTab: ClientMobileTab = externalActiveTab || internalTab;

  // Mantém abas visitadas montadas em segundo plano (hidden) para evitar desmontagem/remontagem,
  // perda do carrinho, categoria do cardápio, estado de divisão/taxa e piscadas ao trocar de aba.
  const [visitedTabs, setVisitedTabs] = useState<Record<ClientMobileTab, boolean>>(() => ({
    menu: activeTab === 'menu',
    orders: activeTab === 'orders',
    account: activeTab === 'account',
  }));

  useEffect(() => {
    if (!isRegistrationComplete) {
      setVisitedTabs((prev) => {
        if (prev.menu === (activeTab === 'menu') && prev.orders === (activeTab === 'orders') && prev.account === (activeTab === 'account')) {
          return prev;
        }
        return {
          menu: activeTab === 'menu',
          orders: activeTab === 'orders',
          account: activeTab === 'account',
        };
      });
      return;
    }
    setVisitedTabs((prev) => (prev[activeTab] ? prev : { ...prev, [activeTab]: true }));
  }, [activeTab, isRegistrationComplete]);

  const setActiveTab = useCallback(
    (tab: ClientMobileTab) => {
      if (!isRegistrationComplete) {
        setShowCheckIn(true);
        return;
      }
      setShowCheckIn(false);
      setVisitedTabs((prev) => (prev[tab] ? prev : { ...prev, [tab]: true }));
      setInternalTab(tab);
      if (onTabChange) onTabChange(tab);
    },
    [isRegistrationComplete, onTabChange]
  );

  const handleNavigateToMenuAfterCheckIn = useCallback(() => {
    setShowCheckIn(false);
    setVisitedTabs((prev) => (prev.menu ? prev : { ...prev, menu: true }));
    setInternalTab('menu');
    if (onTabChange) onTabChange('menu');
  }, [onTabChange]);

  const handleNavigateToMenu = useCallback(() => setActiveTab('menu'), [setActiveTab]);
  const handleNavigateToCheckInIfIncomplete = useCallback(() => {
    if (!isRegistrationComplete) setShowCheckIn(true);
  }, [isRegistrationComplete]);
  const handleOpenCheckIn = useCallback(() => setShowCheckIn(true), []);
  const handleNoop = useCallback(() => {}, []);

  useEffect(() => {
    const wasCheckedIn = prevCheckedInRef.current;
    if (isRegistrationComplete) {
      setShowCheckIn(false);
    } else if (wasCheckedIn && !isRegistrationComplete && !closedReceipt) {
      setShowCheckIn(true);
    }
    prevCheckedInRef.current = isRegistrationComplete;
  }, [isRegistrationComplete, closedReceipt]);

  useEffect(() => {
    const nextToken = validatedQrLock?.token;
    if (nextToken && nextToken !== prevQrLockTokenRef.current) {
      if (!isRegistrationComplete) {
        setShowCheckIn(true);
      }
    }
    prevQrLockTokenRef.current = nextToken;
  }, [validatedQrLock?.token, isRegistrationComplete]);

  const hasOpenAttendantCall =
    activeAttendantCall?.status === 'pendente' || activeAttendantCall?.status === 'aceito';

  useEffect(() => {
    if (!isRegistrationComplete || hasOpenAttendantCall) {
      setShowCallAttendantConfirm(false);
    }
  }, [isRegistrationComplete, hasOpenAttendantCall]);

  const handleConfirmCallAttendant = async () => {
    if (
      callAttendantInFlightRef.current ||
      isSubmittingAttendantCall ||
      isCallingAttendant ||
      hasOpenAttendantCall
    ) {
      return;
    }

    callAttendantInFlightRef.current = true;
    setIsSubmittingAttendantCall(true);
    try {
      if (onCallAttendant) {
        await onCallAttendant();
      }
      setShowCallAttendantConfirm(false);
    } finally {
      callAttendantInFlightRef.current = false;
      setIsSubmittingAttendantCall(false);
    }
  };

  const inProgressOrders = useMemo(
    () => (activeUmbrella ? getClientInProgressOrders(kiosk?.orders, activeUmbrella) : []),
    [kiosk?.orders, activeUmbrella]
  );
  const deliveredOrders = useMemo(
    () => (activeUmbrella ? getClientDeliveredOrders(kiosk?.orders, activeUmbrella) : []),
    [kiosk?.orders, activeUmbrella]
  );
  const activeOrdersCount = inProgressOrders.length;
  const hasValidClientKioskContext = Boolean(kiosk && activeUmbrella);

  if (requireInstalledPwa && !effectiveIsInstalled) {
    return (
      <ClientPwaInstallGate
        kioskName={kiosk?.name || validatedQrLock?.kioskName || 'PraiaPay'}
        qrContext={pendingQrContext}
        validatedQrLock={validatedQrLock}
        qrValidationError={qrValidationError}
        isValidatingQrToken={isValidatingQrToken}
      />
    );
  }

  return (
    <div className="w-full h-full flex flex-col bg-[#F8FAFC] text-slate-900 select-none overflow-hidden font-sans">
      {/* Device Status Bar */}
      <div className="shrink-0">
        {deviceMode === 'iphone' ? (
          <IPhoneStatusBar
            umbrellaNumber={activeUmbrella?.umbrellaNumber || 0}
            kioskName={kiosk?.name || 'PraiaPay'}
            activeOrdersCount={activeOrdersCount}
            securityCode={activeUmbrella?.securityCode || ''}
          />
        ) : (
          <AndroidStatusBar />
        )}
      </div>

      {/* App Header Exclusivo do Cliente - Alto Contraste para o Sol da Praia */}
      {(() => {
        const isCenteredFirstScreenHeader =
          hasValidClientKioskContext && !isCheckedIn && !validatedQrLock;

        return (
          <header
            className={`shrink-0 px-3 sm:px-4 py-2.5 bg-white border-b border-slate-200 z-20 flex items-center gap-2 shadow-xs ${
              isCenteredFirstScreenHeader ? 'justify-center' : 'justify-between'
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-9 h-9 rounded-2xl bg-sky-600 flex items-center justify-center text-white shadow-xs shrink-0">
                <UmbrellaIcon className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h1 className="font-black text-sm text-slate-900 tracking-tight leading-none">
                  PraiaPay
                </h1>
                {!isCenteredFirstScreenHeader && (
                  <p className="text-xs font-semibold text-slate-800 break-words mt-0.5">
                    {kiosk
                      ? kiosk.name
                      : validatedQrLock
                        ? validatedQrLock.kioskName
                        : isSyncingKiosks
                          ? 'Sincronizando quiosques...'
                          : 'Nenhum quiosque selecionado'}
                  </p>
                )}
              </div>
            </div>

            {(!hasValidClientKioskContext || (isCheckedIn && activeUmbrella) || validatedQrLock) && (
              <div className="flex items-center gap-2 shrink-0">
                {!hasValidClientKioskContext ? (
                  <button
                    type="button"
                    data-testid="client-header-no-session"
                    onClick={() => setShowCheckIn(true)}
                    className="min-h-[44px] flex items-center gap-1.5 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 border-2 border-slate-300 rounded-xl text-slate-900 text-xs font-bold transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <QrCode className="w-4 h-4 text-slate-700 shrink-0" />
                    <span>{isSyncingKiosks ? 'Carregando' : 'Sem quiosque'}</span>
                  </button>
                ) : isCheckedIn && activeUmbrella ? (
                  <div
                    data-testid="client-header-active-umbrella"
                    aria-label={`Guarda-Sol #${activeUmbrella.umbrellaNumber} vinculado à sessão`}
                    className="min-h-[44px] flex items-center gap-1.5 px-3 py-1.5 bg-slate-900 text-white rounded-xl text-xs sm:text-sm font-bold font-mono tabular-nums shadow-xs whitespace-nowrap select-none"
                  >
                    <span>GS #{activeUmbrella.umbrellaNumber}</span>
                    {activeUmbrella.securityCode && (
                      <span className="text-amber-300 font-black">
                        · PIN {activeUmbrella.securityCode}
                      </span>
                    )}
                  </div>
                ) : validatedQrLock ? (
                  <button
                    type="button"
                    data-testid="client-header-checkin-pending"
                    onClick={() => setShowCheckIn(true)}
                    className="min-h-[44px] flex items-center gap-1.5 px-3 py-1.5 bg-amber-100 hover:bg-amber-200 border-2 border-amber-400 rounded-xl text-amber-950 text-xs font-bold transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <QrCode className="w-4 h-4 text-amber-800" />
                    <span>{`GS #${validatedQrLock.umbrellaNumber} · Cadastro`}</span>
                  </button>
                ) : null}
              </div>
            )}
          </header>
        );
      })()}

      {/* Conteúdo Principal Independente do Cliente */}
      <main className="flex-1 min-h-0 overflow-y-auto px-4 pt-3 pb-4 no-scrollbar">
        {isValidatingQrToken && (
          <div
            data-testid="qr-validating-banner"
            className="mb-3 p-3.5 rounded-2xl bg-sky-50 border border-sky-200 text-sky-900 text-xs font-semibold flex items-center gap-2.5"
          >
            <RefreshCw className="w-4 h-4 text-[#0284C7] animate-spin shrink-0" />
            <span>Validando QR Code do guarda-sol com segurança...</span>
          </div>
        )}

        {qrValidationError && (
          <div
            data-testid="qr-validation-error-banner"
            className="mb-3 p-4 rounded-2xl bg-red-50 border-2 border-red-300 text-red-950 space-y-2 shadow-xs"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-start gap-2">
                <Lock className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                <div>
                  <h3 className="text-xs font-extrabold text-red-900 uppercase tracking-wide">
                    QR Code Rejeitado
                  </h3>
                  <p className="text-xs text-red-800 mt-0.5 leading-snug">
                    {qrValidationError}
                  </p>
                </div>
              </div>
              {onDismissQrError && (
                <button
                  type="button"
                  onClick={onDismissQrError}
                  className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl bg-red-100 hover:bg-red-200 text-red-900 text-base font-black shrink-0 cursor-pointer"
                  aria-label="Fechar alerta de QR Code"
                >
                  ×
                </button>
              )}
            </div>
          </div>
        )}

        {isRegistrationComplete && activeUmbrella && activeAttendantCall?.status === 'aceito' && (
          <div
            data-testid="client-attendant-call-accepted-banner"
            className="mb-3 p-3.5 rounded-2xl bg-emerald-50 border-2 border-emerald-500 text-emerald-950 flex items-center gap-2.5 shadow-xs"
          >
            <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0" />
            <div className="min-w-0">
              <p className="text-sm font-black text-emerald-950 leading-snug break-words">
                {`${activeAttendantCall.acceptedByName || 'Atendente'} aceitou seu chamado.`}
              </p>
              <p className="text-xs font-semibold text-emerald-900 mt-0.5">
                {`Guarda-sol ${activeUmbrella.umbrellaNumber} · Atendimento a caminho.`}
              </p>
            </div>
          </div>
        )}

        {isRegistrationComplete && activeUmbrella && activeAttendantCall?.status === 'pendente' && (
          <div
            data-testid="client-attendant-call-pending-banner"
            className="mb-3 p-3.5 rounded-2xl bg-sky-50 border-2 border-sky-400 text-sky-950 flex items-center gap-2.5 shadow-xs"
          >
            <BellRing className="w-5 h-5 text-[#0284C7] animate-bounce shrink-0" />
            <div className="min-w-0">
              <p className="text-sm font-black text-sky-950 leading-snug">
                {`Chamado enviado para o Guarda-sol ${activeUmbrella.umbrellaNumber}.`}
              </p>
              <p className="text-xs font-semibold text-sky-900 mt-0.5">
                Aguardando um atendente aceitar sua solicitação.
              </p>
            </div>
          </div>
        )}

        {isRegistrationComplete && attendantCallError && (
          <div
            data-testid="client-attendant-call-error-banner"
            className="mb-3 p-3 rounded-2xl bg-rose-50 border-2 border-rose-300 text-rose-950 text-xs font-bold flex items-center justify-between gap-2"
          >
            <span>{attendantCallError}</span>
            {onClearAttendantCallError && (
              <button
                type="button"
                onClick={onClearAttendantCallError}
                className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl bg-rose-100 hover:bg-rose-200 text-rose-900 text-base font-black shrink-0 cursor-pointer"
                aria-label="Fechar aviso de chamado"
              >
                ×
              </button>
            )}
          </div>
        )}

        {!hasValidClientKioskContext ? (
          <div data-testid="client-empty-db-state" className="space-y-4 pb-6 animate-fade-in">
            <div className="bg-white rounded-3xl p-5 sm:p-6 border border-slate-200 shadow-sm text-center space-y-4">
              <div className="w-14 h-14 rounded-2xl bg-sky-100 text-[#0284C7] flex items-center justify-center mx-auto">
                <UmbrellaIcon className="w-7 h-7" />
              </div>

              <div className="space-y-1.5">
                <h2 className="text-base font-black text-slate-900">
                  {validatedQrLock
                    ? `${validatedQrLock.kioskName} · Guarda-Sol #${validatedQrLock.umbrellaNumber}`
                    : isSyncingKiosks
                      ? 'Carregando aplicativo PraiaPay...'
                      : kiosks.length === 0
                        ? 'Nenhum quiosque ativo no momento'
                        : 'Nenhum quiosque selecionado'}
                </h2>
                <p className="text-xs text-slate-600 max-w-xs mx-auto leading-relaxed">
                  {validatedQrLock
                    ? 'Sincronizando os dados oficiais do quiosque identificado pelo QR Code para iniciar o seu check-in.'
                    : isSyncingKiosks
                      ? 'Sincronizando os quiosques disponíveis no servidor oficial do PraiaPay.'
                      : kiosks.length === 0
                        ? 'Ainda não existem quiosques ativos disponíveis. Assim que um quiosque for cadastrado e aprovado, escaneie o QR Code do guarda-sol para iniciar.'
                        : 'Selecione um quiosque disponível abaixo ou leia o QR Code do guarda-sol para iniciar o seu cadastro no atendimento.'}
                </p>
              </div>

              {!isSyncingKiosks && !validatedQrLock && kiosks.length > 0 && onSelectKiosk && (
                <div className="space-y-2 text-left pt-1">
                  <span className="text-xs font-extrabold text-slate-800 uppercase tracking-wider block">
                    Quiosques disponíveis:
                  </span>
                  <div className="space-y-2">
                    {kiosks.map((availableKiosk) => (
                      <button
                        key={availableKiosk.id}
                        type="button"
                        onClick={() => onSelectKiosk(availableKiosk.id)}
                        className="w-full min-h-[48px] p-3 rounded-2xl border-2 border-slate-300 bg-slate-50 hover:bg-sky-50 hover:border-sky-400 text-left flex items-center justify-between gap-2 transition-colors cursor-pointer"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <Building2 className="w-4 h-4 text-[#0284C7] shrink-0" />
                          <div className="min-w-0">
                            <span className="text-sm font-bold text-slate-950 block break-words">
                              {availableKiosk.name}
                            </span>
                            {availableKiosk.beach && (
                              <span className="text-xs font-medium text-slate-700 block break-words">
                                {availableKiosk.beach}
                              </span>
                            )}
                          </div>
                        </div>
                        <span className="text-xs font-extrabold text-[#0369A1] shrink-0">
                          Selecionar
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="p-3 rounded-2xl bg-slate-100 border border-slate-300 text-xs font-medium text-slate-800 flex items-start gap-2 text-left">
                <Lock className="w-4 h-4 text-slate-700 shrink-0 mt-0.5" />
                <span className="leading-snug">
                  A abertura de comanda e o envio de pedidos ficam bloqueados até você concluir o cadastro em um guarda-sol ativo.
                </span>
              </div>

              {onRefreshKiosks && !isSyncingKiosks && (
                <div className="flex flex-col sm:flex-row gap-2 pt-1">
                  <button
                    type="button"
                    onClick={onRefreshKiosks}
                    className="flex-1 min-h-[44px] px-4 py-2.5 rounded-2xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-bold flex items-center justify-center gap-2 transition-colors cursor-pointer"
                  >
                    <RefreshCw className="w-4 h-4 text-sky-400" />
                    <span>Atualizar quiosques</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        ) : !isRegistrationComplete && !(closedReceipt && activeTab === 'account' && !showCheckIn) ? (
          <MobileUmbrellaCheckIn
            kiosk={kiosk!}
            kiosks={kiosks}
            onSelectKiosk={validatedQrLock ? undefined : onSelectKiosk}
            activeUmbrella={activeUmbrella!}
            validatedQrLock={validatedQrLock}
            currentDeviceId={currentDeviceId}
            isRegistrationConfirmedByBackend={isRegistrationConfirmedByBackend}
            onUpdateUmbrella={onUpdateUmbrella}
            onConfirmByKiosk={onConfirmByKiosk || handleNoop}
            onNavigateToMenu={handleNavigateToMenuAfterCheckIn}
            onSwitchDevice={onSwitchDevice}
          />
        ) : !isRegistrationComplete && closedReceipt && activeTab === 'account' && !showCheckIn && kiosk && activeUmbrella ? (
          <MobileAccountSplitLimit
            kiosk={kiosk}
            activeUmbrella={activeUmbrella}
            currentDeviceId={currentDeviceId}
            closedReceipt={closedReceipt}
            onUpdateUmbrella={onUpdateUmbrella}
            onCancelBillClosing={onCancelBillClosing}
            onNavigateToCheckIn={handleOpenCheckIn}
          />
        ) : showCheckIn && !isRegistrationComplete && kiosk && activeUmbrella ? (
          <MobileUmbrellaCheckIn
            kiosk={kiosk}
            kiosks={kiosks}
            onSelectKiosk={validatedQrLock ? undefined : onSelectKiosk}
            activeUmbrella={activeUmbrella}
            validatedQrLock={validatedQrLock}
            currentDeviceId={currentDeviceId}
            isRegistrationConfirmedByBackend={isRegistrationConfirmedByBackend}
            onUpdateUmbrella={onUpdateUmbrella}
            onConfirmByKiosk={onConfirmByKiosk || handleNoop}
            onNavigateToMenu={handleNavigateToMenuAfterCheckIn}
            onSwitchDevice={onSwitchDevice}
          />
        ) : kiosk && activeUmbrella ? (
          <>
            {(visitedTabs.menu || activeTab === 'menu') && (
              <div
                data-testid="client-tab-panel-menu"
                aria-hidden={activeTab !== 'menu'}
                className={activeTab === 'menu' ? undefined : 'hidden'}
              >
                <MobileDigitalMenuVoice
                  kiosk={kiosk}
                  activeUmbrella={activeUmbrella}
                  currentDeviceId={currentDeviceId}
                  onPlaceOrder={onPlaceOrder}
                  onPlaceOrderBatch={onPlaceOrderBatch}
                  onAcceptOrder={onAcceptOrder || handleNoop}
                  onDeliverOrder={onDeliverOrder}
                  onConfirmOrderReceipt={onConfirmOrderReceipt}
                  onToggleMenuStock={onToggleMenuStock || handleNoop}
                  onNavigateToCheckIn={handleNavigateToCheckInIfIncomplete}
                />
              </div>
            )}

            {(visitedTabs.orders || activeTab === 'orders') && (
              <div
                data-testid="client-tab-panel-orders"
                aria-hidden={activeTab !== 'orders'}
                className={activeTab === 'orders' ? undefined : 'hidden'}
              >
                <MobileClientOrdersTracker
                  kiosk={kiosk}
                  activeUmbrella={activeUmbrella}
                  onNavigateToMenu={handleNavigateToMenu}
                  onNavigateToCheckIn={handleNavigateToCheckInIfIncomplete}
                />
              </div>
            )}

            {(visitedTabs.account || activeTab === 'account') && (
              <div
                data-testid="client-tab-panel-account"
                aria-hidden={activeTab !== 'account'}
                className={activeTab === 'account' ? undefined : 'hidden'}
              >
                <MobileAccountSplitLimit
                  kiosk={kiosk}
                  activeUmbrella={activeUmbrella}
                  currentDeviceId={currentDeviceId}
                  closedReceipt={closedReceipt}
                  onUpdateUmbrella={onUpdateUmbrella}
                  onCancelBillClosing={onCancelBillClosing}
                  onNavigateToCheckIn={handleNavigateToCheckInIfIncomplete}
                />
              </div>
            )}
          </>
        ) : null}
      </main>

      {/* Barra de Navegação Fixa Inferior do Cliente: exibida SOMENTE após cadastro concluído e confirmado pelo backend */}
      {isRegistrationComplete && (
        <nav
          aria-label="Navegação principal do cliente"
          className="shrink-0 z-30 bg-white border-t-2 border-slate-300 pb-[calc(env(safe-area-inset-bottom,0px)+6px)] pt-1.5"
        >
          <div className="max-w-md mx-auto grid grid-cols-4 items-center px-1.5 gap-1">
            {/* Aba 1: Cardápio */}
            <button
              type="button"
              onClick={() => setActiveTab('menu')}
              aria-current={!showCheckIn && activeTab === 'menu' ? 'page' : undefined}
              className={`relative min-h-[50px] flex flex-col items-center justify-center py-1 px-0.5 rounded-2xl transition-all active:scale-95 cursor-pointer ${
                !showCheckIn && activeTab === 'menu'
                  ? 'bg-sky-100 text-[#0369A1]'
                  : 'text-slate-800 hover:bg-slate-100'
              }`}
            >
              <div
                className={`flex items-center justify-center w-8 h-8 rounded-full transition-colors ${
                  !showCheckIn && activeTab === 'menu'
                    ? 'bg-[#0284C7] text-white shadow-xs'
                    : 'text-slate-700'
                }`}
              >
                <Utensils className="w-4 h-4" />
              </div>
              <span
                className={`text-xs mt-0.5 whitespace-nowrap transition-colors ${
                  !showCheckIn && activeTab === 'menu'
                    ? 'font-black text-[#0369A1]'
                    : 'font-bold text-slate-800'
                }`}
              >
                Cardápio
              </span>
            </button>

            {/* Aba 2: Pedidos */}
            <button
              type="button"
              onClick={() => setActiveTab('orders')}
              aria-current={!showCheckIn && activeTab === 'orders' ? 'page' : undefined}
              className={`relative min-h-[50px] flex flex-col items-center justify-center py-1 px-0.5 rounded-2xl transition-all active:scale-95 cursor-pointer ${
                !showCheckIn && activeTab === 'orders'
                  ? 'bg-sky-100 text-[#0369A1]'
                  : 'text-slate-800 hover:bg-slate-100'
              }`}
            >
              <div
                className={`flex items-center justify-center w-8 h-8 rounded-full transition-colors ${
                  !showCheckIn && activeTab === 'orders'
                    ? 'bg-[#0284C7] text-white shadow-xs'
                    : 'text-slate-700'
                }`}
              >
                <Clock className="w-4 h-4" />
              </div>
              <span
                className={`text-xs mt-0.5 whitespace-nowrap transition-colors ${
                  !showCheckIn && activeTab === 'orders'
                    ? 'font-black text-[#0369A1]'
                    : 'font-bold text-slate-800'
                }`}
              >
                Pedidos
              </span>
              {activeOrdersCount > 0 && (
                <span className="absolute top-1 right-4 min-w-[20px] h-5 px-1 bg-amber-500 text-slate-950 rounded-full text-xs font-black font-mono tabular-nums flex items-center justify-center shadow-2xs">
                  {activeOrdersCount}
                </span>
              )}
            </button>

            {/* Aba 3: Comanda */}
            <button
              type="button"
              onClick={() => setActiveTab('account')}
              aria-current={!showCheckIn && activeTab === 'account' ? 'page' : undefined}
              className={`relative min-h-[50px] flex flex-col items-center justify-center py-1 px-0.5 rounded-2xl transition-all active:scale-95 cursor-pointer ${
                !showCheckIn && activeTab === 'account'
                  ? 'bg-sky-100 text-[#0369A1]'
                  : 'text-slate-800 hover:bg-slate-100'
              }`}
            >
              <div
                className={`flex items-center justify-center w-8 h-8 rounded-full transition-colors ${
                  !showCheckIn && activeTab === 'account'
                    ? 'bg-[#0284C7] text-white shadow-xs'
                    : 'text-slate-700'
                }`}
              >
                <Receipt className="w-4 h-4" />
              </div>
              <span
                className={`text-xs mt-0.5 whitespace-nowrap transition-colors ${
                  !showCheckIn && activeTab === 'account'
                    ? 'font-black text-[#0369A1]'
                    : 'font-bold text-slate-800'
                }`}
              >
                Comanda
              </span>
              {activeUmbrella?.billClosing?.status === 'solicitado' ? (
                <span className="absolute top-1.5 right-5 w-2.5 h-2.5 bg-emerald-600 rounded-full animate-ping" />
              ) : deliveredOrders.length > 0 ? (
                <span className="absolute top-1 right-4 min-w-[20px] h-5 px-1 bg-emerald-600 text-white rounded-full text-xs font-black font-mono tabular-nums flex items-center justify-center shadow-2xs">
                  {deliveredOrders.length}
                </span>
              ) : null}
            </button>

            {/* Botão 4: Chamar atendente */}
            <button
              type="button"
              data-testid="client-call-attendant-btn"
              disabled={
                isCallingAttendant ||
                isSubmittingAttendantCall ||
                hasOpenAttendantCall
              }
              onClick={() => {
                if (
                  isCallingAttendant ||
                  isSubmittingAttendantCall ||
                  callAttendantInFlightRef.current ||
                  hasOpenAttendantCall
                ) {
                  return;
                }
                setShowCallAttendantConfirm(true);
              }}
              className={`relative min-h-[50px] flex flex-col items-center justify-center py-1 px-0.5 rounded-2xl transition-all active:scale-95 ${
                activeAttendantCall?.status === 'pendente'
                  ? 'bg-amber-100 text-amber-950 border border-amber-400 cursor-default'
                  : activeAttendantCall?.status === 'aceito'
                    ? 'bg-emerald-100 text-emerald-950 border border-emerald-400 cursor-default'
                    : 'text-slate-900 hover:bg-sky-50 cursor-pointer'
              }`}
            >
              <div
                className={`flex items-center justify-center w-8 h-8 rounded-full transition-colors ${
                  activeAttendantCall?.status === 'pendente'
                    ? 'bg-amber-500 text-slate-950 shadow-xs'
                    : activeAttendantCall?.status === 'aceito'
                      ? 'bg-emerald-600 text-white shadow-xs'
                      : 'bg-sky-100 text-[#0369A1]'
                }`}
              >
                <BellRing className="w-4 h-4" />
              </div>
              <span className="text-xs leading-tight mt-0.5 font-extrabold text-center">
                {isCallingAttendant || isSubmittingAttendantCall ? 'Chamando...' : 'Chamar atendente'}
              </span>
              {activeAttendantCall?.status === 'pendente' && (
                <span className="absolute top-1.5 right-3 w-2.5 h-2.5 bg-amber-600 rounded-full animate-ping" />
              )}
            </button>
          </div>
        </nav>
      )}

      {/* Janela de Confirmação antes de Chamar Atendente */}
      <ClientCallAttendantConfirmModal
        isOpen={showCallAttendantConfirm}
        isSubmitting={isCallingAttendant || isSubmittingAttendantCall}
        onCancel={() => {
          if (isCallingAttendant || isSubmittingAttendantCall || callAttendantInFlightRef.current) {
            return;
          }
          setShowCallAttendantConfirm(false);
        }}
        onConfirm={() => {
          void handleConfirmCallAttendant();
        }}
      />

      {/* Alerta Imediato para o Cliente quando o Produto Acaba na Cozinha */}
      {deniedAlertOrder && (
        <ClientProductOutOfStockAlertModal
          deniedOrder={deniedAlertOrder}
          onClose={() => {
            if (onClearDeniedAlertOrder) onClearDeniedAlertOrder();
          }}
          onNavigateToMenu={() => {
            setActiveTab('menu');
            if (onClearDeniedAlertOrder) onClearDeniedAlertOrder();
          }}
        />
      )}
    </div>
  );
};
