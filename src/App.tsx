/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  AttendantCallEntry,
  KioskProfile,
  OrderItemEntry,
  MenuItem,
  UmbrellaSession,
  ClosedComandaReceipt,
} from './data/kiosksData';
import { getFinancialGateway } from './services/financialAdapter';
import { inventoryManager } from './services/inventoryService';
import { playBeachAlertSound } from './utils/audioAlert';
import { getCurrentDeviceId } from './utils/deviceSession';
import { operationsApiClient, UpdateKioskProfilePayload } from './services/operationsApiClient';
import { calculateServiceFee, addMoney, calculateCommission } from './server/utils/financialMath';
import { AppPraiaPayCliente, ClientMobileTab } from './apps/AppPraiaPayCliente';
import { clearUmbrellaOrders, mergePolledClientOrders } from './utils/clientOrderSelectors';
import {
  ACTIVE_KIOSK_ID_STORAGE_KEY,
  KIOSKS_STATE_STORAGE_KEY,
  SELECTED_UMBRELLA_STORAGE_KEY,
  MonotonicKioskSyncGuard,
  handleKioskNotFound404,
  mergeKioskListEntry,
  mergeRefreshedKioskEntry,
  reconcileKiosksWithServerList,
  sanitizeKiosksForLocalCache,
} from './utils/kioskSyncState';
import {
  areJsonValuesEqual,
  hasSameQrContext,
  mergeClientUmbrellaAndOrdersIntoKiosk,
  mergeKioskPublicMetadata,
  MonotonicComandaSyncGuard,
} from './utils/clientSyncStability';
import {
  buildClientPwaUrlWithContext,
  clearPendingQrEntryContext,
  extractQrEntryContextFromUrl,
  getInitialClientLaunchMode,
  isStandaloneDisplayMode,
  QrEntryContext,
  restorePendingQrEntryContext,
  restorePendingQrEntryContextAsync,
  savePendingQrEntryContextAsync,
  STANDALONE_DISPLAY_MODE_QUERIES,
} from './utils/pwaEntryContext';
import { AppPraiaPayQuiosque } from './apps/AppPraiaPayQuiosque';
import { AppPraiaPayAdmin } from './apps/AppPraiaPayAdmin';
import {
  PraiaPayKioskEntryScreen,
  PraiaPayWelcomeScreen,
} from './components/PraiaPayEntryScreens';
import { KioskNovoCadastroWizard } from './components/kiosk/KioskNovoCadastroWizard';
import { DeviceTestModal } from './components/DeviceTestModal';
import {
  Bell,
  X,
  ArrowRight,
  CheckCircle2,
  Footprints,
  Store,
  Umbrella as UmbrellaIcon,
  Sparkles,
  RefreshCw,
  Zap,
  Lock,
  Receipt,
  CreditCard,
  RotateCcw,
} from 'lucide-react';

export type AppViewMode =
  | 'welcome'
  | 'quiosque_entry'
  | 'cliente'
  | 'quiosque'
  | 'split'
  | 'admin';

interface GlobalAlertNotification {
  id: string;
  title: string;
  message: string;
  type: 'info' | 'success' | 'alert';
  umbrellaNumber?: number;
  sourceApp?: 'cliente' | 'quiosque';
  actionTargetApp?: AppViewMode;
  actionTab?: ClientMobileTab | 'kiosks';
  actionLabel?: string;
}

const DEFAULT_FALLBACK_UMBRELLA: UmbrellaSession = {
  umbrellaNumber: 1,
  qrCodeHash: 'QR-GS1',
  status: 'Livre',
  customerName: '',
  customerPhone: '',
  securityCode: '',
  locationEnabled: false,
  coordinates: '',
  peopleCount: 1,
  limitMode: 'total',
  spendingLimit: 300,
  checkInTime: '',
};

function getInitialAppMode(): AppViewMode {
  if (typeof window !== 'undefined') {
    return getInitialClientLaunchMode({
      search: window.location.search,
      pathname: window.location.pathname,
      isStandalone: isStandaloneDisplayMode(window),
      savedMode: localStorage.getItem('praiapay_active_app_view'),
      innerWidth: window.innerWidth,
    });
  }
  return 'welcome';
}

const EXCLUDED_SOFT_DELETED_KIOSK_IDS = new Set([
  'kiosk-ipanema',
  'kiosk-cumbuco',
  'kiosk-jurere',
  'kiosk-carneiros',
  'kiosk_novo_1794396612214',
  'kiosk_isolado_1794396612787',
  'kiosk_cep_test_1794396615655',
  'kiosk_novo_1794396809436',
  'kiosk_isolado_1794396809818',
  'kiosk_cep_test_1794396811194',
  'kiosk_atd_1_1794403866986_7708',
  'kiosk_atd_2_1794403866986_7708',
  'kiosk_atd_1_1794405194256_7455',
  'kiosk_atd_2_1794405194256_7455',
]);

export default function App() {
  const [appMode, setAppMode] = useState<AppViewMode>(getInitialAppMode);

  const [kiosks, setKiosks] = useState<KioskProfile[]>(() => {
    if (typeof window !== 'undefined') {
      const initialMode = getInitialAppMode();
      if (initialMode === 'cliente') {
        try {
          localStorage.removeItem(KIOSKS_STATE_STORAGE_KEY);
        } catch {}
      }
    }
    // Nunca hidrata dados operacionais antigos do localStorage antes da confirmação oficial do servidor
    return [];
  });
  const [isSyncingKiosks, setIsSyncingKiosks] = useState<boolean>(true);

  const [isStandalone, setIsStandalone] = useState<boolean>(() => isStandaloneDisplayMode());
  const [pendingQrContext, setPendingQrContext] = useState<QrEntryContext | null>(() => {
    if (typeof window === 'undefined') return null;
    return restorePendingQrEntryContext({
      search: window.location.search,
      pathname: window.location.pathname,
    });
  });
  const [validatedQrLock, setValidatedQrLock] = useState<{
    token: string;
    kioskId: string;
    kioskName: string;
    umbrellaId: string;
    umbrellaNumber: number;
    qrVersion: number;
    umbrellaStatus?: 'Livre' | 'Ocupado';
  } | null>(null);
  const [qrValidationError, setQrValidationError] = useState<string | null>(null);
  const [isValidatingQrToken, setIsValidatingQrToken] = useState<boolean>(false);

  const [activeKioskId, setActiveKioskId] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const restored = restorePendingQrEntryContext({
        search: window.location.search,
        pathname: window.location.pathname,
      });
      if (restored?.kioskId && !EXCLUDED_SOFT_DELETED_KIOSK_IDS.has(restored.kioskId)) {
        return restored.kioskId;
      }
      const saved = localStorage.getItem(ACTIVE_KIOSK_ID_STORAGE_KEY);
      if (saved && !EXCLUDED_SOFT_DELETED_KIOSK_IDS.has(saved)) {
        return saved;
      }
    }
    return '';
  });

  const [selectedUmbrellaNumber, setSelectedUmbrellaNumber] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      const restored = restorePendingQrEntryContext({
        search: window.location.search,
        pathname: window.location.pathname,
      });
      if (restored?.umbrellaNumber && restored.umbrellaNumber > 0) {
        return restored.umbrellaNumber;
      }
      const saved = localStorage.getItem('praiapay_selected_umbrella_num');
      if (saved) {
        const parsed = parseInt(saved, 10);
        if (!isNaN(parsed) && parsed > 0) return parsed;
      }
    }
    return 1;
  });

  const [currentDeviceId, setCurrentDeviceId] = useState<string>(() => getCurrentDeviceId());

  const [showDeviceFrame] = useState<boolean>(true);
  const [isTestModalOpen, setIsTestModalOpen] = useState<boolean>(false);
  const [clientActiveTab, setClientActiveTab] = useState<ClientMobileTab>('menu');
  const [globalAlert, setGlobalAlert] = useState<GlobalAlertNotification | null>(null);
  const [latestNewOrder, setLatestNewOrder] = useState<OrderItemEntry | null>(null);
  const [deniedAlertOrder, setDeniedAlertOrder] = useState<OrderItemEntry | null>(null);
  const [kioskInitialScreen, setKioskInitialScreen] = useState<string | undefined>(undefined);
  const [isPublicKioskOnboardingOpen, setIsPublicKioskOnboardingOpen] = useState<boolean>(false);
  const [pendingKioskSubmission, setPendingKioskSubmission] = useState<{
    protocol: string;
    kioskName: string;
  } | null>(null);
  const [closedReceipt, setClosedReceipt] = useState<ClosedComandaReceipt | null>(null);
  const [activeClientAttendantCall, setActiveClientAttendantCall] = useState<AttendantCallEntry | null>(null);
  const [isCallingAttendant, setIsCallingAttendant] = useState<boolean>(false);
  const [clientAttendantCallError, setClientAttendantCallError] = useState<string | null>(null);
  const [acceptingAttendantCallId, setAcceptingAttendantCallId] = useState<string | null>(null);
  const [closingAttendantCallId, setClosingAttendantCallId] = useState<string | null>(null);
  const [kioskAttendantCallError, setKioskAttendantCallError] = useState<string | null>(null);

  // Refs para controle de alertas sonoros/visuais únicos por ID de pedido e estado atual
  const knownOrderIdsRef = useRef<Set<string>>(new Set());
  const alertedOrderIdsRef = useRef<Set<string>>(new Set());
  const alertedDeniedOrderIdsRef = useRef<Set<string>>(new Set());
  const alertedAttendantCallIdsRef = useRef<Set<string>>(new Set());
  const isCallingAttendantRef = useRef<boolean>(false);
  const isInitialSyncRef = useRef<boolean>(true);
  const kioskSyncGuardRef = useRef<MonotonicKioskSyncGuard>(new MonotonicKioskSyncGuard());
  const comandaSyncGuardRef = useRef<MonotonicComandaSyncGuard>(new MonotonicComandaSyncGuard());
  const lastOperatorTokenByKioskRef = useRef<Map<string, string>>(new Map());
  const [operatorKioskLoadErrorByKiosk, setOperatorKioskLoadErrorByKiosk] = useState<
    Record<string, string | null>
  >({});
  const [operatorKioskLoadedByKiosk, setOperatorKioskLoadedByKiosk] = useState<
    Record<string, boolean>
  >({});
  const hasActiveServerComandaRef = useRef<boolean>(false);
  const [hasConfirmedServerComanda, setHasConfirmedServerComanda] = useState<boolean>(false);
  const kiosksRef = useRef<KioskProfile[]>(kiosks);
  const activeKioskIdRef = useRef<string>(activeKioskId);
  const selectedUmbrellaNumberRef = useRef<number>(selectedUmbrellaNumber);
  const validatedQrLockRef = useRef<typeof validatedQrLock>(validatedQrLock);
  const pendingQrContextRef = useRef<QrEntryContext | null>(pendingQrContext);
  const appModeRef = useRef<AppViewMode>(appMode);

  useEffect(() => {
    kiosksRef.current = kiosks;
  }, [kiosks]);

  useEffect(() => {
    activeKioskIdRef.current = activeKioskId;
  }, [activeKioskId]);

  useEffect(() => {
    selectedUmbrellaNumberRef.current = selectedUmbrellaNumber;
  }, [selectedUmbrellaNumber]);

  useEffect(() => {
    validatedQrLockRef.current = validatedQrLock;
  }, [validatedQrLock]);

  useEffect(() => {
    pendingQrContextRef.current = pendingQrContext;
  }, [pendingQrContext]);

  useEffect(() => {
    appModeRef.current = appMode;
  }, [appMode]);

  // Sincronização de modo standalone PWA e preservação do contexto de entrada por QR Code
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const hasExplicitNonClientParam = () => {
      const paramApp = new URLSearchParams(window.location.search).get('app');
      return paramApp === 'quiosque' || paramApp === 'admin' || paramApp === 'split';
    };

    const syncStandaloneAndContext = async () => {
      const standalone = isStandaloneDisplayMode(window);
      setIsStandalone(standalone);
      if (standalone && !hasExplicitNonClientParam()) {
        setAppMode((prev) => (prev === 'cliente' ? prev : 'cliente'));
      }

      const urlContext = extractQrEntryContextFromUrl(
        window.location.search,
        window.location.pathname
      );

      if (urlContext) {
        const changed = !hasSameQrContext(pendingQrContextRef.current, urlContext);
        if (changed) {
          pendingQrContextRef.current = urlContext;
          setPendingQrContext((prev) => (hasSameQrContext(prev, urlContext) ? prev : urlContext));
          await savePendingQrEntryContextAsync(urlContext);
        }
      } else if (standalone && !hasExplicitNonClientParam()) {
        const recovered = await restorePendingQrEntryContextAsync({
          search: window.location.search,
          pathname: window.location.pathname,
        });
        if (recovered && !hasSameQrContext(pendingQrContextRef.current, recovered)) {
          pendingQrContextRef.current = recovered;
          setPendingQrContext((prev) => (hasSameQrContext(prev, recovered) ? prev : recovered));
        }
      }
    };

    void syncStandaloneAndContext();

    const mediaQueries =
      typeof window.matchMedia === 'function'
        ? STANDALONE_DISPLAY_MODE_QUERIES.map((q) => window.matchMedia(q))
        : [];
    const handleDisplayModeChange = () => {
      void syncStandaloneAndContext();
    };
    const handleVisibilityOrResume = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void syncStandaloneAndContext();
      }
    };

    for (const mq of mediaQueries) {
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', handleDisplayModeChange);
      } else if (typeof mq.addListener === 'function') {
        mq.addListener(handleDisplayModeChange);
      }
    }
    window.addEventListener('pageshow', handleDisplayModeChange);
    window.addEventListener('focus', handleVisibilityOrResume);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityOrResume);
    }

    return () => {
      for (const mq of mediaQueries) {
        if (typeof mq.removeEventListener === 'function') {
          mq.removeEventListener('change', handleDisplayModeChange);
        } else if (typeof mq.removeListener === 'function') {
          mq.removeListener(handleDisplayModeChange);
        }
      }
      window.removeEventListener('pageshow', handleDisplayModeChange);
      window.removeEventListener('focus', handleVisibilityOrResume);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityOrResume);
      }
    };
  }, []);

  // Preserva parâmetros de QR Code + ?app=cliente na URL apenas quando o modo Cliente está ativo
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!isStandalone && appMode === 'cliente') {
      try {
        const nextUrl = buildClientPwaUrlWithContext(window.location.href);
        if (nextUrl !== window.location.href) {
          window.history.replaceState({}, '', nextUrl);
        }
      } catch {
        // Ignore invalid URL replacement errors
      }
    }
  }, [appMode, isStandalone]);

  // Validação obrigatória do qrToken no servidor (somente leitura) + trava pós-validação
  useEffect(() => {
    const token = pendingQrContext?.qrToken;
    if (!token) return;

    let cancelled = false;
    setIsValidatingQrToken(true);
    setQrValidationError(null);

    operationsApiClient
      .validateQrToken(token)
      .then((res) => {
        if (cancelled) return;
        if (!res.success || !res.data?.valid) {
          setValidatedQrLock(null);
          setQrValidationError(res.errorMessage || 'QR Code inválido, adulterado ou desativado.');
          void clearPendingQrEntryContext();
          return;
        }

        const lockData = {
          token,
          kioskId: res.data.kiosk.id,
          kioskName: res.data.kiosk.name,
          umbrellaId: res.data.umbrella.umbrellaId,
          umbrellaNumber: res.data.umbrella.umbrellaNumber,
          qrVersion: res.data.umbrella.qrVersion,
          umbrellaStatus: res.data.umbrella.status,
        };

        if (
          hasActiveServerComandaRef.current &&
          (activeKioskIdRef.current !== lockData.kioskId ||
            selectedUmbrellaNumberRef.current !== lockData.umbrellaNumber)
        ) {
          setValidatedQrLock(null);
          setQrValidationError(
            'Seu guarda-sol já está vinculado. Para mudar de lugar, solicite ajuda ao atendente.'
          );
          if (isStandalone) {
            void clearPendingQrEntryContext();
          }
          return;
        }

        setValidatedQrLock(lockData);
        setQrValidationError(null);

        if (!hasActiveServerComandaRef.current) {
          setActiveKioskId(lockData.kioskId);
          setSelectedUmbrellaNumber(lockData.umbrellaNumber);
        }

        if (isStandalone) {
          void clearPendingQrEntryContext();
        }
      })
      .catch(() => {
        if (cancelled) return;
        setValidatedQrLock(null);
        setQrValidationError('Não foi possível validar o QR Code no servidor.');
      })
      .finally(() => {
        if (!cancelled) {
          setIsValidatingQrToken(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [pendingQrContext?.qrToken, isStandalone]);

  // Aplica contexto de QR Code restaurado (somente quando validado no backend ou sem qrToken legado)
  useEffect(() => {
    if (!pendingQrContext || hasActiveServerComandaRef.current) return;
    if (pendingQrContext.qrToken) return;

    if (pendingQrContext.umbrellaNumber && pendingQrContext.umbrellaNumber > 0) {
      setSelectedUmbrellaNumber(pendingQrContext.umbrellaNumber);
    }

    if (pendingQrContext.kioskId && kiosks.some((k) => k.id === pendingQrContext.kioskId)) {
      setActiveKioskId(pendingQrContext.kioskId);
    }

    if (isStandalone && kiosks.length > 0) {
      // Contexto já restaurado na primeira abertura do aplicativo instalado
      void clearPendingQrEntryContext();
    }
  }, [pendingQrContext, kiosks, isStandalone]);

  // 1. Carga oficial a partir da API central do backend (nunca recria quiosques/comandas fictícias)
  const syncKiosksFromServer = useCallback(async () => {
    try {
      const res = await operationsApiClient.getKiosks();
      if (!res.success || !Array.isArray(res.data)) {
        return;
      }

      const backendKiosks = res.data;
      const currentQrLock = validatedQrLockRef.current;
      const storage = typeof window !== 'undefined' ? window.localStorage : null;
      const reconciled = reconcileKiosksWithServerList({
        backendKiosks,
        currentActiveKioskId: activeKioskIdRef.current,
        pendingQrKioskId: currentQrLock?.kioskId || pendingQrContext?.kioskId,
        storage,
      });

      if (currentQrLock) {
        const lockedKioskStillActive = reconciled.kiosks.some((k) => k.id === currentQrLock.kioskId);
        if (!lockedKioskStillActive) {
          setValidatedQrLock(null);
          setQrValidationError('O quiosque vinculado a este QR Code não está ativo no momento.');
          setActiveKioskId(reconciled.activeKioskId);
          if (typeof reconciled.selectedUmbrellaNumber === 'number') {
            setSelectedUmbrellaNumber(reconciled.selectedUmbrellaNumber);
          }
        } else if (!hasActiveServerComandaRef.current) {
          setActiveKioskId(currentQrLock.kioskId);
          setSelectedUmbrellaNumber(currentQrLock.umbrellaNumber);
        } else {
          setActiveKioskId(reconciled.activeKioskId);
          if (typeof reconciled.selectedUmbrellaNumber === 'number') {
            setSelectedUmbrellaNumber(reconciled.selectedUmbrellaNumber);
          }
        }
      } else {
        setActiveKioskId(reconciled.activeKioskId);
        if (typeof reconciled.selectedUmbrellaNumber === 'number') {
          setSelectedUmbrellaNumber(reconciled.selectedUmbrellaNumber);
        }
      }

      if (reconciled.kiosks.length === 0) {
        hasActiveServerComandaRef.current = false;
        setHasConfirmedServerComanda(false);
        setClosedReceipt(null);
        setKiosks([]);
        isInitialSyncRef.current = false;
        return;
      }

      const rawBackendById = new Map(backendKiosks.map((item) => [item.id, item]));
      setKiosks((prev) => {
        let anyChanged = prev.length !== reconciled.kiosks.length;
        const nextList = reconciled.kiosks.map((bk, idx) => {
          const existingInSession = prev.find((k) => k.id === bk.id);
          const merged = mergeKioskListEntry(existingInSession, bk, rawBackendById.get(bk.id));
          if (merged !== existingInSession || prev[idx] !== merged) {
            anyChanged = true;
          }
          return merged;
        });
        return anyChanged ? nextList : prev;
      });

      reconciled.kiosks.forEach((k) => {
        (k.orders ?? []).forEach((o) => {
          knownOrderIdsRef.current.add(o.id);
          alertedOrderIdsRef.current.add(o.id);
          if (o.status === 'Negado · Produto Acabou') {
            alertedDeniedOrderIdsRef.current.add(o.id);
          }
        });
      });
      isInitialSyncRef.current = false;
    } finally {
      setIsSyncingKiosks(false);
    }
  }, [pendingQrContext?.kioskId, validatedQrLock?.kioskId]);

  useEffect(() => {
    void syncKiosksFromServer();
  }, [syncKiosksFromServer]);

  // 2. Sincronização imediata + Consulta periódica (Polling a cada 2.5s) do quiosque ativo
  const refreshActiveKiosk = useCallback(
    async (
      targetKioskId?: string
    ): Promise<{
      success: boolean;
      errorMessage?: string;
      mustChangePassword?: boolean;
      mustChangePin?: boolean;
    } | void> => {
      const kioskId = (targetKioskId || activeKioskIdRef.current || '').trim();
      if (!kioskId) return;

      const getSeq = kioskSyncGuardRef.current.startGet(kioskId);
      let requestToken: string | null = null;

      try {
        let opToken = operationsApiClient.getOperatorToken(kioskId);
        if (opToken && !lastOperatorTokenByKioskRef.current.has(kioskId)) {
          lastOperatorTokenByKioskRef.current.set(kioskId, opToken);
        }
        if (!opToken && appModeRef.current !== 'cliente') {
          const currentKioskObj = kiosksRef.current.find((k) => k.id === kioskId);
          const pin = currentKioskObj?.managerPin || (currentKioskObj as any)?.pin;
          if (pin) {
            const boot = await operationsApiClient.bootstrapOperatorSession(kioskId, pin, currentDeviceId);
            if (boot.success && boot.data?.operatorToken) {
              opToken = boot.data.operatorToken;
              lastOperatorTokenByKioskRef.current.set(kioskId, opToken);
            }
          }
        }
        requestToken = opToken;

        const res = await operationsApiClient.getKiosk(kioskId);

        if (!kioskSyncGuardRef.current.canApplyGet(kioskId, getSeq)) {
          return;
        }

        if (!res.success) {
          if (res.statusCode === 404) {
            if (!kioskSyncGuardRef.current.commitGetIfLatest(kioskId, getSeq)) {
              return;
            }
            const storage = typeof window !== 'undefined' ? window.localStorage : null;
            const resolved = handleKioskNotFound404({
              kiosks: kiosksRef.current,
              missingKioskId: kioskId,
              currentActiveKioskId: activeKioskIdRef.current,
              storage,
              clearOperatorTokenForKiosk: (id) =>
                operationsApiClient.clearOperatorToken(id, { expired: false }),
            });
            setKiosks(resolved.kiosks);
            setActiveKioskId(resolved.activeKioskId);
            setSelectedUmbrellaNumber(resolved.selectedUmbrellaNumber);
            if (resolved.kiosks.length === 0) {
              hasActiveServerComandaRef.current = false;
              setHasConfirmedServerComanda(false);
              setClosedReceipt(null);
            }
            void syncKiosksFromServer();
            return { success: false, errorMessage: res.errorMessage };
          }
          if (res.statusCode === 403 && res.mustChangePassword) {
            operationsApiClient.notifyMandatorySecurityRequirement(kioskId, {
              mustChangePassword: true,
            });
            return { success: false, mustChangePassword: true, errorMessage: res.errorMessage };
          }
          if (res.statusCode === 403 && res.mustChangePin) {
            operationsApiClient.notifyMandatorySecurityRequirement(kioskId, {
              mustChangePin: true,
            });
            return { success: false, mustChangePin: true, errorMessage: res.errorMessage };
          }
          if (res.statusCode === 401) {
            if (!kioskSyncGuardRef.current.commitGetIfLatest(kioskId, getSeq)) {
              return;
            }
            const currentToken = operationsApiClient.getOperatorToken(kioskId);
            if (!requestToken || currentToken !== requestToken) {
              return { success: false, errorMessage: res.errorMessage };
            }
            operationsApiClient.clearOperatorToken(kioskId, { expired: true });
            setKiosks((prev) =>
              prev.map((k) => {
                if (k.id !== kioskId) return k;
                const activeDeviceUmbrella = (k.umbrellas ?? []).find(
                  (u) =>
                    Boolean(
                      u.registeredDeviceId &&
                      u.registeredDeviceId === currentDeviceId &&
                      u.status !== 'Livre'
                    )
                );
                return {
                  ...k,
                  umbrellas: activeDeviceUmbrella ? [activeDeviceUmbrella] : [],
                  orders: [],
                  attendants: [],
                  pendingAttendantCalls: [],
                  inProgressAttendantCalls: [],
                };
              })
            );
            return { success: false, errorMessage: res.errorMessage };
          }
          const errorMessage =
            res.errorMessage || 'Não foi possível carregar os dados do quiosque. Tente novamente.';
          const currentToken = operationsApiClient.getOperatorToken(kioskId);
          if (requestToken && currentToken === requestToken) {
            setOperatorKioskLoadErrorByKiosk((prev) => ({
              ...prev,
              [kioskId]: errorMessage,
            }));
          }
          return { success: false, errorMessage };
        }

        if (!res.data) {
          const errorMessage = 'Resposta incompleta ao carregar os dados do quiosque. Tente novamente.';
          const currentToken = operationsApiClient.getOperatorToken(kioskId);
          if (requestToken && currentToken === requestToken) {
            setOperatorKioskLoadErrorByKiosk((prev) => ({
              ...prev,
              [kioskId]: errorMessage,
            }));
          }
          return { success: false, errorMessage };
        }

        if (!kioskSyncGuardRef.current.commitGetIfLatest(kioskId, getSeq)) {
          return;
        }

        const backendKiosk = res.data;
        const currentTokenAfterGet = operationsApiClient.getOperatorToken(kioskId);
        if (requestToken && currentTokenAfterGet === requestToken) {
          if (Array.isArray(backendKiosk.umbrellas)) {
            setOperatorKioskLoadErrorByKiosk((prev) =>
              prev[kioskId] ? { ...prev, [kioskId]: null } : prev
            );
            setOperatorKioskLoadedByKiosk((prev) =>
              prev[kioskId] ? prev : { ...prev, [kioskId]: true }
            );
          } else {
            const errorMessage =
              'Não foi possível confirmar os dados operacionais do quiosque com esta sessão. Tente novamente ou faça login novamente.';
            setOperatorKioskLoadErrorByKiosk((prev) => ({
              ...prev,
              [kioskId]: errorMessage,
            }));
            setKiosks((prev) =>
              prev.map((k) =>
                k.id !== backendKiosk.id
                  ? k
                  : mergeRefreshedKioskEntry(k, backendKiosk, currentDeviceId)
              )
            );
            return { success: false, errorMessage };
          }
        }

        // Filtro Sonoro Definitivo da Etapa 4:
        // Configuração Persistida no Backend: 'todos' vs 'responsavel_apenas'
        const notifTarget = (backendKiosk as any).notificationTarget || 'todos';

        // Identifica se o aparelho atual é o Aparelho Principal do Responsável no backend
        const currentDevObj = ((backendKiosk as any).authorizedDevices || []).find(
          (d: any) => d.deviceId === currentDeviceId
        );
        const isPrimaryManagerDevice = Boolean(currentDevObj?.isManagerDevice);

        const shouldTriggerAudioVisualAlert =
          notifTarget === 'todos' || (notifTarget === 'responsavel_apenas' && isPrimaryManagerDevice);

        // Se for a primeira sincronização, apenas registra os pedidos conhecidos
        if (isInitialSyncRef.current) {
          (backendKiosk.orders ?? []).forEach((o) => {
            knownOrderIdsRef.current.add(o.id);
            alertedOrderIdsRef.current.add(o.id);
            if (o.status === 'Negado · Produto Acabou') {
              alertedDeniedOrderIdsRef.current.add(o.id);
            }
          });
          isInitialSyncRef.current = false;
        } else {
          // Detecta novos pedidos que chegaram no backend vindos de outro celular/dispositivo
          for (const order of backendKiosk.orders ?? []) {
            if (!alertedOrderIdsRef.current.has(order.id)) {
              alertedOrderIdsRef.current.add(order.id);
              knownOrderIdsRef.current.add(order.id);

              if (order.status === 'Aguardando Aceite') {
                if (shouldTriggerAudioVisualAlert) {
                  playBeachAlertSound();
                  setLatestNewOrder(order);

                  setGlobalAlert({
                    id: `order_arrived_${order.id}`,
                    title: 'Novo Pedido Recebido no appPraiaPay_Quiosque!',
                    message: `${order.name} (x${order.quantity}) para ${order.orderedBy}. Em preparo na cozinha.`,
                    type: 'info',
                    sourceApp: 'cliente',
                    actionTargetApp: 'quiosque',
                    actionLabel: 'Ver no Quiosque',
                  });
                }
              }
            }

            if (
              order.status === 'Negado · Produto Acabou' &&
              !alertedDeniedOrderIdsRef.current.has(order.id)
            ) {
              alertedDeniedOrderIdsRef.current.add(order.id);
              playBeachAlertSound();
              setDeniedAlertOrder(order);
            }
          }
        }

        // Chamados de atendente ("Chamar atendente"): notifica TODOS os atendentes ativos
        // do quiosque independentemente de notificationTarget ('todos' vs 'responsavel_apenas')
        for (const call of backendKiosk.pendingAttendantCalls ?? []) {
          if (!alertedAttendantCallIdsRef.current.has(call.id)) {
            alertedAttendantCallIdsRef.current.add(call.id);
            playBeachAlertSound();
            setGlobalAlert({
              id: `attendant_call_${call.id}`,
              title: 'Cliente Chamando Atendente!',
              message: `${call.customerName} — Guarda-sol ${call.umbrellaNumber} — solicitando a presença.`,
              type: 'alert',
              umbrellaNumber: call.umbrellaNumber,
              sourceApp: 'cliente',
              actionTargetApp: 'quiosque',
              actionLabel: 'Atender Chamado',
            });
          }
        }

        // Atualiza o estado do quiosque ativo com os dados oficiais do backend.
        // Quando a resposta for pública (sem token de operador / modo cliente), preserva
        // integralmente comanda, pedidos e PINs da sessão autenticada e mantém a referência
        // intacta se nenhum campo mudou (evita piscadas por polling).
        const isPublicResponse = !Array.isArray(backendKiosk.umbrellas);
        setKiosks((prev) => {
          let anyChanged = false;
          const next = prev.map((k) => {
            if (k.id !== backendKiosk.id) return k;
            const merged = isPublicResponse
              ? mergeKioskPublicMetadata(k, backendKiosk)
              : mergeRefreshedKioskEntry(k, backendKiosk, currentDeviceId);
            if (merged !== k) anyChanged = true;
            return merged;
          });
          return anyChanged ? next : prev;
        });
        return { success: true };
      } catch {
        const errorMessage =
          'Falha de conexão ao carregar os dados do quiosque. Verifique sua internet e tente novamente.';
        const currentToken = operationsApiClient.getOperatorToken(kioskId);
        if (
          requestToken &&
          currentToken === requestToken &&
          kioskSyncGuardRef.current.canApplyGet(kioskId, getSeq)
        ) {
          setOperatorKioskLoadErrorByKiosk((prev) => ({
            ...prev,
            [kioskId]: errorMessage,
          }));
        }
        return { success: false, errorMessage };
      }
    },
    [currentDeviceId, syncKiosksFromServer]
  );

  useEffect(() => {
    const unsubscribe = operationsApiClient.onSecurityStateChange((kId, updatedMeta) => {
      if (updatedMeta === null) {
        lastOperatorTokenByKioskRef.current.delete(kId);
        setOperatorKioskLoadErrorByKiosk((prev) => {
          if (!(kId in prev)) return prev;
          const next = { ...prev };
          delete next[kId];
          return next;
        });
        setOperatorKioskLoadedByKiosk((prev) => {
          if (!(kId in prev)) return prev;
          const next = { ...prev };
          delete next[kId];
          return next;
        });
        setKiosks((prev) =>
          prev.map((k) => {
            if (k.id !== kId) return k;
            const activeDeviceUmbrella = (k.umbrellas ?? []).find(
              (u) =>
                Boolean(
                  u.registeredDeviceId &&
                  u.registeredDeviceId === currentDeviceId &&
                  u.status !== 'Livre'
                )
            );
            return {
              ...k,
              umbrellas: activeDeviceUmbrella ? [activeDeviceUmbrella] : [],
              orders: [],
              attendants: [],
              pendingAttendantCalls: [],
              inProgressAttendantCalls: [],
            };
          })
        );
      } else {
        const currentToken = operationsApiClient.getOperatorToken(kId);
        const previousToken = lastOperatorTokenByKioskRef.current.get(kId);
        if (currentToken && currentToken !== previousToken) {
          lastOperatorTokenByKioskRef.current.set(kId, currentToken);
          kioskSyncGuardRef.current.markMutationApplied(kId);
          setOperatorKioskLoadErrorByKiosk((prev) =>
            prev[kId] ? { ...prev, [kId]: null } : prev
          );
          setOperatorKioskLoadedByKiosk((prev) =>
            prev[kId] ? { ...prev, [kId]: false } : prev
          );
        }
      }
    });
    return unsubscribe;
  }, [currentDeviceId]);

  useEffect(() => {
    if (!activeKioskId) return;

    const pollBackendKiosk = async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      await refreshActiveKiosk(activeKioskId);
    };

    const handleVisibilityOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      void pollBackendKiosk();
    };

    void pollBackendKiosk();
    const intervalId = setInterval(pollBackendKiosk, 2500);

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', handleVisibilityOrFocus);
    }

    return () => {
      clearInterval(intervalId);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', handleVisibilityOrFocus);
      }
    };
  }, [activeKioskId, refreshActiveKiosk]);

  // Ref para evitar requisições concorrentes duplicadas de pedidos da comanda
  const isSyncingComandaOrdersRef = useRef<boolean>(false);
  const cancelClosingInFlightRef = useRef<Set<string>>(new Set());
  const lastSaleIdByUmbrellaRef = useRef<Map<string, string>>(new Map());

  // Recupera e sincroniza a comanda ativa e os pedidos do dispositivo atual diretamente no backend
  useEffect(() => {
    if (!currentDeviceId) return;
    if (appMode !== 'cliente' && appMode !== 'split') return;
    let isMounted = true;

    const syncMyActiveComanda = async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (isSyncingComandaOrdersRef.current) return;
      isSyncingComandaOrdersRef.current = true;
      const syncSeq = comandaSyncGuardRef.current.startSync();
      try {
        const res = await operationsApiClient.getMyActiveComanda(currentDeviceId);
        if (!isMounted || !res.success) return;
        if (!comandaSyncGuardRef.current.canApply(syncSeq)) return;

        if (!res.data) {
          if (!comandaSyncGuardRef.current.commitIfLatest(syncSeq)) return;
          hasActiveServerComandaRef.current = false;
          setHasConfirmedServerComanda((prev) => (prev ? false : prev));
          setClosedReceipt((prev) => (prev === null ? prev : null));
          setActiveClientAttendantCall((prev) => (prev === null ? prev : null));
          return;
        }

        const { kioskId, umbrella, attendantCall, transferredFromUmbrellaNumber } = res.data;
        const isServerActive = Boolean(
          umbrella &&
            umbrella.status !== 'Livre' &&
            umbrella.billClosing?.status !== 'cobrado_concluido'
        );

        let fetchedOrders: OrderItemEntry[] | null = null;
        if (umbrella && umbrella.umbrellaNumber && umbrella.status !== 'Livre') {
          const ordersRes = await operationsApiClient.getOrders(kioskId, {
            umbrellaNumber: umbrella.umbrellaNumber,
          });
          if (!isMounted) return;
          if (!comandaSyncGuardRef.current.canApply(syncSeq)) return;
          if (ordersRes.success && ordersRes.data?.orders) {
            fetchedOrders = ordersRes.data.orders.filter((o) => o.status !== 'Arquivado');
          }
        }

        if (!comandaSyncGuardRef.current.commitIfLatest(syncSeq)) return;

        hasActiveServerComandaRef.current = isServerActive;
        if (isServerActive && kioskId) {
          activeKioskIdRef.current = kioskId;
        }
        if (isServerActive && umbrella?.umbrellaNumber) {
          selectedUmbrellaNumberRef.current = umbrella.umbrellaNumber;
        }
        if (isServerActive && kioskId && umbrella?.umbrellaNumber && validatedQrLockRef.current) {
          const matchesActiveComanda =
            validatedQrLockRef.current.kioskId === kioskId &&
            validatedQrLockRef.current.umbrellaNumber === umbrella.umbrellaNumber;
          if (!matchesActiveComanda) {
            setValidatedQrLock(null);
            setQrValidationError(
              'Seu guarda-sol já está vinculado. Para mudar de lugar, solicite ajuda ao atendente.'
            );
          } else {
            setQrValidationError((prev) => (prev === null ? prev : null));
          }
        }

        setHasConfirmedServerComanda((prev) => (prev === isServerActive ? prev : isServerActive));
        const nextCall = isServerActive ? (attendantCall ?? null) : null;
        setActiveClientAttendantCall((prev) => (areJsonValuesEqual(prev, nextCall) ? prev : nextCall));
        if (kioskId && umbrella && isServerActive) {
          setActiveKioskId((prev) => (prev !== kioskId ? kioskId : prev));
        }

        // Isolamento estrito de sessão:
        // Se o guarda-sol possui comanda ativa em andamento (status !== 'Livre'),
        // a sessão atual é ativa e o extrato anterior NUNCA deve sobrescrever a nova sessão.
        const nextReceipt =
          umbrella && umbrella.status !== 'Livre'
            ? res.data.closedReceipt || null
            : res.data.closedReceipt || null;
        setClosedReceipt((prev) => (areJsonValuesEqual(prev, nextReceipt) ? prev : nextReceipt));

        if (
          !pendingQrContextRef.current?.umbrellaNumber &&
          res.data.closedReceipt &&
          (!umbrella || umbrella.status === 'Livre')
        ) {
          const umbNum = res.data.closedReceipt.umbrellaNumber;
          selectedUmbrellaNumberRef.current = umbNum;
          setSelectedUmbrellaNumber((prev) => (prev !== umbNum ? umbNum : prev));
        }

        if (umbrella && umbrella.umbrellaNumber) {
          const umbNum = umbrella.umbrellaNumber;
          const prevUmbrellaNum =
            transferredFromUmbrellaNumber && transferredFromUmbrellaNumber !== umbNum
              ? transferredFromUmbrellaNumber
              : null;
          selectedUmbrellaNumberRef.current = umbNum;
          setSelectedUmbrellaNumber((prev) => (prev !== umbNum ? umbNum : prev));

          const saleKey = `${kioskId}:${umbNum}`;
          const previousSaleId = lastSaleIdByUmbrellaRef.current.get(saleKey);
          const currentSaleId = umbrella.activeSaleId;
          const saleChanged = Boolean(
            !prevUmbrellaNum && previousSaleId && currentSaleId && previousSaleId !== currentSaleId
          );
          if (currentSaleId && umbrella.status !== 'Livre') {
            lastSaleIdByUmbrellaRef.current.set(saleKey, currentSaleId);
          } else if (umbrella.status === 'Livre') {
            lastSaleIdByUmbrellaRef.current.delete(saleKey);
          }

          // Atualização ATÔMICA única de comanda + pedidos (retorna prev se nada mudou)
          setKiosks((prev) => {
            let anyChanged = false;
            const next = prev.map((k) => {
              if (k.id !== kioskId) return k;
              const merged = mergeClientUmbrellaAndOrdersIntoKiosk({
                kiosk: k,
                umbrella,
                currentDeviceId,
                transferredFromUmbrellaNumber: prevUmbrellaNum,
                fetchedOrders,
                saleChanged,
              });
              if (merged !== k) anyChanged = true;
              return merged;
            });
            return anyChanged ? next : prev;
          });

          if (prevUmbrellaNum) {
            const oldSaleKey = `${kioskId}:${prevUmbrellaNum}`;
            const oldSaleId = lastSaleIdByUmbrellaRef.current.get(oldSaleKey);
            if (oldSaleId) {
              lastSaleIdByUmbrellaRef.current.set(`${kioskId}:${umbNum}`, oldSaleId);
              lastSaleIdByUmbrellaRef.current.delete(oldSaleKey);
            }
            setGlobalAlert({
              id: String(Date.now()),
              title: 'Guarda-sol atualizado pelo atendente',
              message: `Sua comanda foi transferida do guarda-sol #${prevUmbrellaNum} para o #${umbNum}. Todo o seu consumo e pedidos foram preservados.`,
              type: 'info',
              sourceApp: 'cliente',
            });
          }
        } else if (res.data.closedReceipt?.umbrellaNumber) {
          const umbNum = res.data.closedReceipt.umbrellaNumber;
          setKiosks((prev) => {
            let anyChanged = false;
            const next = prev.map((k) => {
              if (k.id !== kioskId) return k;
              const existingUmbrellas = k.umbrellas ?? [];
              let umbrellasChanged = false;
              const nextUmbrellas = existingUmbrellas.map((u) => {
                if (u.umbrellaNumber === umbNum && u.status !== 'Livre') {
                  umbrellasChanged = true;
                  return { ...u, status: 'Livre' as const };
                }
                return u;
              });
              const clearedOrders = clearUmbrellaOrders(k.orders ?? [], umbNum);
              const ordersChanged = !areJsonValuesEqual(k.orders ?? [], clearedOrders);
              if (!umbrellasChanged && !ordersChanged) return k;
              anyChanged = true;
              return {
                ...k,
                umbrellas: umbrellasChanged ? nextUmbrellas : existingUmbrellas,
                orders: ordersChanged ? clearedOrders : (k.orders ?? []),
              };
            });
            return anyChanged ? next : prev;
          });
        }
      } catch {
        // Ignora falhas transitórias de conexão
      } finally {
        isSyncingComandaOrdersRef.current = false;
      }
    };

    const handleVisibilityOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void syncMyActiveComanda();
    };

    void syncMyActiveComanda();
    const intervalId = setInterval(syncMyActiveComanda, 2500);
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', handleVisibilityOrFocus);
    }

    return () => {
      isMounted = false;
      clearInterval(intervalId);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', handleVisibilityOrFocus);
      }
    };
  }, [currentDeviceId, appMode]);


  // Sincronização do localStorage apenas para metadados sanitizados (nunca grava comandas ou lista vazia)
  useEffect(() => {
    if (typeof window !== 'undefined') {
      // REGRA LGPD MANDATÓRIA: No modo Cliente exclusivo ou quando o banco está vazio, remover praiapay_kiosks_state
      if (appMode === 'cliente' || kiosks.length === 0) {
        try {
          localStorage.removeItem(KIOSKS_STATE_STORAGE_KEY);
        } catch {}
        return;
      }

      try {
        localStorage.setItem(
          KIOSKS_STATE_STORAGE_KEY,
          JSON.stringify(sanitizeKiosksForLocalCache(kiosks))
        );
      } catch (err) {
        console.warn('Erro ao salvar estado de quiosques no cache:', err);
      }
    }
  }, [kiosks, appMode]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      try {
        if (activeKioskId) {
          localStorage.setItem(ACTIVE_KIOSK_ID_STORAGE_KEY, activeKioskId);
        } else {
          localStorage.removeItem(ACTIVE_KIOSK_ID_STORAGE_KEY);
        }
      } catch {}
    }
  }, [activeKioskId]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      try {
        if (activeKioskId) {
          localStorage.setItem(SELECTED_UMBRELLA_STORAGE_KEY, String(selectedUmbrellaNumber));
        } else {
          localStorage.removeItem(SELECTED_UMBRELLA_STORAGE_KEY);
        }
      } catch {}
    }
  }, [selectedUmbrellaNumber, activeKioskId]);

  const [deviceMode] = useState<'iphone' | 'android'>(() => {
    if (typeof window !== 'undefined') {
      const ua = window.navigator.userAgent.toLowerCase();
      if (/android/.test(ua)) return 'android';
      if (/iphone|ipad|ipod/.test(ua)) return 'iphone';
    }
    return 'iphone';
  });

  // Keep URL query param in sync with app mode for easy sharing and reload
  const handleSelectAppMode = (mode: AppViewMode) => {
    setAppMode(mode);
    if (mode !== 'quiosque_entry') {
      setIsPublicKioskOnboardingOpen(false);
    }
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (mode === 'welcome' || mode === 'quiosque_entry') {
        url.searchParams.delete('app');
      } else {
        localStorage.setItem('praiapay_active_app_view', mode);
        if (mode === 'cliente') {
          try {
            localStorage.removeItem(KIOSKS_STATE_STORAGE_KEY);
          } catch {}
        }
        url.searchParams.set('app', mode);
      }
      window.history.replaceState({}, '', url.toString());
    }
  };

  const activeKiosk: KioskProfile | null = useMemo(() => {
    if (kiosks.length === 0) return null;
    if (validatedQrLock && !hasActiveServerComandaRef.current) {
      return kiosks.find((k) => k.id === validatedQrLock.kioskId) || null;
    }
    return kiosks.find((k) => k.id === activeKioskId) || kiosks[0] || null;
  }, [kiosks, validatedQrLock, activeKioskId, hasConfirmedServerComanda]);

  const activeUmbrellaList: UmbrellaSession[] = activeKiosk?.umbrellas ?? [];

  const activeUmbrella: UmbrellaSession | null = useMemo(() => {
    if (!activeKiosk) return null;
    const found = (activeKiosk.umbrellas ?? []).find(
      (u) => u.umbrellaNumber === selectedUmbrellaNumber
    );
    if (found) return found;
    return {
      ...DEFAULT_FALLBACK_UMBRELLA,
      umbrellaNumber: selectedUmbrellaNumber,
      status: 'Livre',
      registeredDeviceId: undefined,
      customerName: '',
      customerPhone: '',
    };
  }, [activeKiosk, selectedUmbrellaNumber]);

  const handleOpenTestModal = useCallback(() => setIsTestModalOpen(true), []);
  const handleClearDeniedAlertOrder = useCallback(() => setDeniedAlertOrder(null), []);
  const handleDismissQrError = useCallback(() => setQrValidationError(null), []);
  const handleClearAttendantCallError = useCallback(() => setClientAttendantCallError(null), []);
  const handleRefreshKiosks = useCallback(() => {
    void syncKiosksFromServer();
  }, [syncKiosksFromServer]);

  const handleSwitchDevice = (deviceId: string) => {
    setCurrentDeviceId(deviceId);
    if (typeof window !== 'undefined') {
      localStorage.setItem('praiapay_device_id', deviceId);
    }
  };

  const handleSelectKiosk = (nextKioskId: string) => {
    if (validatedQrLock && nextKioskId !== validatedQrLock.kioskId) {
      return;
    }
    const nextKiosk = kiosks.find((k) => k.id === nextKioskId);
    if (!nextKiosk) return;
    setActiveKioskId(nextKioskId);
    const umbrellas = nextKiosk.umbrellas ?? [];
    if (umbrellas.length > 0) {
      setSelectedUmbrellaNumber(umbrellas[0].umbrellaNumber);
    }
  };

  const handleUpdateUmbrella = async (
    updatedSession: UmbrellaSession & { resumed?: boolean }
  ): Promise<{ success: boolean; errorMessage?: string } | void> => {
    if (!activeKiosk || !activeUmbrella) return;
    const isResumedSession = Boolean(updatedSession.resumed);
    const cleanSession: UmbrellaSession = { ...updatedSession };
    delete (cleanSession as UmbrellaSession & { resumed?: boolean }).resumed;

    selectedUmbrellaNumberRef.current = cleanSession.umbrellaNumber;
    setSelectedUmbrellaNumber(cleanSession.umbrellaNumber);
    if (typeof window !== 'undefined') {
      localStorage.setItem(SELECTED_UMBRELLA_STORAGE_KEY, String(cleanSession.umbrellaNumber));
    }

    // Se for uma comanda recém-aberta/retomada com token emitido pelo backend após check-in,
    // confirma sessão ativa e limpa imediatamente o extrato anterior
    if (
      cleanSession.status !== 'Livre' &&
      cleanSession.billClosing?.status !== 'cobrado_concluido' &&
      (!cleanSession.registeredDeviceId || cleanSession.registeredDeviceId === currentDeviceId) &&
      Boolean(operationsApiClient.getComandaToken(activeKiosk.id, cleanSession.umbrellaNumber))
    ) {
      activeKioskIdRef.current = activeKiosk.id;
      selectedUmbrellaNumberRef.current = cleanSession.umbrellaNumber;
      hasActiveServerComandaRef.current = true;
      comandaSyncGuardRef.current.markMutation();
      setHasConfirmedServerComanda(true);
    }

    if (cleanSession.status !== 'Livre' && !cleanSession.billClosing) {
      setClosedReceipt(null);
    }

    // Fechamento aceito/finalizado é definitivo: bloqueia qualquer tentativa local ou reenvio de alterar taxa/valores
    const currentClosingStatus = activeUmbrella.billClosing?.status;
    const isCurrentClosingLocked =
      currentClosingStatus === 'aceito_em_deslocamento' ||
      currentClosingStatus === 'cobrado_concluido' ||
      currentClosingStatus === 'encerrado_sem_consumo';
    if (isCurrentClosingLocked && updatedSession.billClosing?.status === 'solicitado') {
      const lockedMsg =
        currentClosingStatus === 'aceito_em_deslocamento'
          ? 'O fechamento já foi aceito pelo quiosque e está bloqueado definitivamente. Não é possível alterar a taxa de serviço, reabrir a conta ou modificar os valores.'
          : 'Esta comanda já foi encerrada definitivamente e não pode ser alterada ou reaberta.';
      setGlobalAlert({
        id: String(Date.now()),
        title: 'Fechamento Definitivo',
        message: lockedMsg,
        type: 'alert',
        umbrellaNumber: updatedSession.umbrellaNumber,
        sourceApp: 'cliente',
      });
      return { success: false, errorMessage: lockedMsg };
    }

    // Solicitação oficial de encerramento: aguarda validação transacional do backend antes de confirmar
    if (
      updatedSession.billClosing?.status === 'solicitado' &&
      activeUmbrella.billClosing?.status !== 'solicitado'
    ) {
      try {
        const res = await operationsApiClient.requestBillClosing({
          kioskId: activeKiosk.id,
          umbrellaNumber: updatedSession.umbrellaNumber,
          peopleCount: updatedSession.billClosing.peopleCount,
          tipIncluded: updatedSession.billClosing.tipIncluded,
          paymentMethod: updatedSession.billClosing.paymentMethod,
          cashPct: updatedSession.billClosing.cashPct,
        });

        if (!res.success || !res.data) {
          const errorMsg = res.errorMessage || 'Não foi possível solicitar o fechamento da conta.';
          setGlobalAlert({
            id: String(Date.now()),
            title: 'Fechamento de Conta Bloqueado',
            message: errorMsg,
            type: 'alert',
            umbrellaNumber: updatedSession.umbrellaNumber,
            sourceApp: 'cliente',
          });
          if (res.errorCode === 'OPEN_ORDERS_EXIST') {
            try {
              const ordersRes = await operationsApiClient.getOrders(activeKiosk.id, {
                umbrellaNumber: updatedSession.umbrellaNumber,
              });
              if (ordersRes.success && ordersRes.data?.orders) {
                const fetchedOrders = ordersRes.data.orders.filter((o) => o.status !== 'Arquivado');
                setKiosks((prev) =>
                  prev.map((k) =>
                    k.id === activeKiosk.id
                      ? {
                          ...k,
                          orders: mergePolledClientOrders(
                            k.orders ?? [],
                            fetchedOrders,
                            updatedSession.umbrellaNumber
                          ),
                        }
                      : k
                  )
                );
              }
            } catch {}
          }
          return { success: false, errorMessage: errorMsg };
        }

        const confirmedUmbrella = res.data;
        comandaSyncGuardRef.current.markMutation();
        setKiosks((prev) =>
          prev.map((k) => {
            if (k.id !== activeKiosk.id) return k;
            const umbrellas = k.umbrellas ?? [];
            const exists = umbrellas.some(
              (u) => u.umbrellaNumber === updatedSession.umbrellaNumber
            );
            const updatedList = exists
              ? umbrellas.map((u) =>
                  u.umbrellaNumber === updatedSession.umbrellaNumber
                    ? { ...u, ...confirmedUmbrella }
                    : u
                )
              : [confirmedUmbrella, ...umbrellas];
            return { ...k, umbrellas: updatedList };
          })
        );

        const confirmedTotal =
          confirmedUmbrella.billClosing?.totalAmount ?? updatedSession.billClosing.totalAmount;
        const confirmedTipIncluded =
          confirmedUmbrella.billClosing?.tipIncluded ?? updatedSession.billClosing.tipIncluded;

        if (appMode === 'cliente') {
          setGlobalAlert({
            id: String(Date.now()),
            title: 'Solicitação de Fechamento Enviada!',
            message: `Total: R$ ${confirmedTotal.toFixed(2).replace('.', ',')} (${
              confirmedTipIncluded ? 'com 10% de serviço' : 'sem taxa de serviço'
            }). Aguarde um atendente vir até o seu guarda-sol com a maquininha.`,
            type: 'success',
            umbrellaNumber: updatedSession.umbrellaNumber,
            sourceApp: 'cliente',
            actionTargetApp: 'cliente',
            actionTab: 'account',
            actionLabel: 'Ver Resumo na Comanda',
          });
        } else {
          setGlobalAlert({
            id: String(Date.now()),
            title: `Guarda-Sol #${updatedSession.umbrellaNumber} solicitou Fechamento da Conta!`,
            message: `Total: R$ ${confirmedTotal.toFixed(2).replace('.', ',')} (${
              confirmedTipIncluded ? '10% de serviço aceito' : 'sem taxa'
            }). Despache um atendente com a maquininha do quiosque.`,
            type: 'alert',
            umbrellaNumber: updatedSession.umbrellaNumber,
            sourceApp: 'cliente',
            actionTargetApp: 'quiosque',
            actionLabel: 'Ver no appPraiaPay_Quiosque',
          });
        }

        if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
          try {
            navigator.vibrate([100, 50, 100]);
          } catch {}
        }

        return { success: true };
      } catch (err: any) {
        const errorMsg = err?.message || 'Falha de comunicação ao solicitar fechamento da conta.';
        setGlobalAlert({
          id: String(Date.now()),
          title: 'Fechamento de Conta Bloqueado',
          message: errorMsg,
          type: 'alert',
          umbrellaNumber: updatedSession.umbrellaNumber,
          sourceApp: 'cliente',
        });
        return { success: false, errorMessage: errorMsg };
      }
    }

    // Atualiza imediatamente o estado de quiosques local para refletir a alteração sem delay
    setKiosks((prev) =>
      prev.map((k) => {
        if (k.id !== activeKiosk.id) return k;
        const umbrellas = k.umbrellas ?? [];
        const exists = umbrellas.some((u) => u.umbrellaNumber === cleanSession.umbrellaNumber);
        const updatedList = exists
          ? umbrellas.map((u) =>
              u.umbrellaNumber === cleanSession.umbrellaNumber
                ? {
                    ...u,
                    ...cleanSession,
                    billClosing: cleanSession.billClosing,
                  }
                : u
            )
          : [{ ...cleanSession }, ...umbrellas];

        // Somente limpa pedidos locais quando uma NOVA comanda (activeSaleId novo) for aberta, nunca na retomada
        const isFreshComanda =
          cleanSession.status !== 'Livre' &&
          !cleanSession.billClosing &&
          !isResumedSession &&
          activeUmbrella.activeSaleId !== cleanSession.activeSaleId;
        const updatedOrders = isFreshComanda
          ? (k.orders ?? []).filter((o) => o.umbrellaNumber !== cleanSession.umbrellaNumber && o.status !== 'Arquivado')
          : (k.orders ?? []).filter((o) => o.status !== 'Arquivado');

        return { ...k, umbrellas: updatedList, orders: updatedOrders };
      })
    );

    if (isResumedSession && cleanSession.status !== 'Livre') {
      try {
        const targetKioskId = activeKiosk.id;
        const ordersRes = await operationsApiClient.getOrders(targetKioskId, {
          umbrellaNumber: cleanSession.umbrellaNumber,
        });
        if (ordersRes.success && ordersRes.data?.orders) {
          const fetchedOrders = ordersRes.data.orders.filter((o) => o.status !== 'Arquivado');
          setKiosks((prev) =>
            prev.map((k) =>
              k.id === targetKioskId
                ? {
                    ...k,
                    orders: mergePolledClientOrders(k.orders ?? [], fetchedOrders, cleanSession.umbrellaNumber),
                  }
                : k
            )
          );
        }
      } catch {
        // O polling periódico syncMyActiveComanda garante a sincronização em seguida
      }
    }
  };

  const handleCancelBillClosing = async (
    umbrellaNumber: number
  ): Promise<{ success: boolean; umbrella?: UmbrellaSession; errorMessage?: string }> => {
    if (!activeKiosk) {
      return {
        success: false,
        errorMessage: 'O cancelamento não foi confirmado: nenhum quiosque ativo selecionado.',
      };
    }

    const requestKey = `${activeKiosk.id}:${umbrellaNumber}`;
    if (cancelClosingInFlightRef.current.has(requestKey)) {
      return {
        success: false,
        errorMessage: 'Já existe uma solicitação de cancelamento em andamento para este guarda-sol.',
      };
    }

    cancelClosingInFlightRef.current.add(requestKey);
    try {
      const res = await operationsApiClient.cancelBillClosing({
        kioskId: activeKiosk.id,
        umbrellaNumber,
        deviceId: currentDeviceId,
      });

      if (!res.success || !res.data) {
        const isConnectivityOrTimeout = res.statusCode === 408 || res.statusCode === 0;
        const baseError =
          res.errorMessage || 'O cancelamento não foi confirmado pelo servidor.';
        return {
          success: false,
          errorMessage: isConnectivityOrTimeout
            ? `O cancelamento não foi confirmado por falha de conexão ou tempo limite esgotado. A solicitação de fechamento permanece ativa. (${baseError})`
            : baseError.toLowerCase().includes('não foi confirmado')
            ? baseError
            : `O cancelamento não foi confirmado pelo servidor: ${baseError}`,
        };
      }

      const confirmedUmbrella = res.data;
      comandaSyncGuardRef.current.markMutation();
      setKiosks((prev) =>
        prev.map((k) => {
          if (k.id !== activeKiosk.id) return k;
          const umbrellas = k.umbrellas ?? [];
          const exists = umbrellas.some((u) => u.umbrellaNumber === umbrellaNumber);
          const updatedList = exists
            ? umbrellas.map((u) =>
                u.umbrellaNumber === umbrellaNumber
                  ? {
                      ...u,
                      ...confirmedUmbrella,
                      billClosing: confirmedUmbrella.billClosing,
                    }
                  : u
              )
            : [{ ...confirmedUmbrella, billClosing: confirmedUmbrella.billClosing }, ...umbrellas];
          return { ...k, umbrellas: updatedList };
        })
      );

      return { success: true, umbrella: confirmedUmbrella };
    } catch {
      return {
        success: false,
        errorMessage:
          'O cancelamento não foi confirmado por erro de comunicação com o servidor. A solicitação de fechamento permanece ativa.',
      };
    } finally {
      cancelClosingInFlightRef.current.delete(requestKey);
    }
  };

  const handleReleaseUmbrella = async (umbrellaNumber: number): Promise<void> => {
    if (!activeKiosk) return;
    try {
      // Assegura que o token de operador do quiosque ativo esteja pronto antes de disparar
      let opToken = operationsApiClient.getOperatorToken(activeKiosk.id);
      if (!opToken) {
        const pin = activeKiosk.managerPin || (activeKiosk as any).pin;
        if (pin) {
          await operationsApiClient.bootstrapOperatorSession(activeKiosk.id, pin, currentDeviceId);
        }
      }

      const res = await operationsApiClient.releaseUmbrella({
        kioskId: activeKiosk.id,
        umbrellaNumber,
      });

      if (!res.success || !res.data) {
        const errorMsg = res.errorMessage || 'Não foi possível liberar o guarda-sol.';
        setGlobalAlert({
          id: String(Date.now()),
          title: 'Não foi possível liberar a mesa',
          message: errorMsg,
          type: 'alert',
          sourceApp: 'quiosque',
        });
        throw new Error(errorMsg);
      }

      const confirmedUmbrella = res.data;

      if (confirmedUmbrella.status === 'Livre' && umbrellaNumber === selectedUmbrellaNumber) {
        hasActiveServerComandaRef.current = false;
        comandaSyncGuardRef.current.markMutation();
        setHasConfirmedServerComanda(false);
      }

      // Sincroniza imediatamente o estado local do quiosque com o resultado oficial do backend
      setKiosks((prev) =>
        prev.map((k) => {
          if (k.id !== activeKiosk.id) return k;
          const umbrellas = k.umbrellas ?? [];
          const updatedUmbrellas = umbrellas.map((u) =>
            u.umbrellaNumber === umbrellaNumber ? { ...u, ...confirmedUmbrella } : u
          );
          return {
            ...k,
            occupiedUmbrellas: Math.max(0, updatedUmbrellas.filter((u) => u.status !== 'Livre').length),
            umbrellas: updatedUmbrellas,
          };
        })
      );

      setGlobalAlert({
        id: String(Date.now()),
        title: 'Mesa Liberada com Sucesso!',
        message: `O Guarda-Sol #${umbrellaNumber} foi liberado e está disponível no servidor para novos clientes.`,
        type: 'success',
        sourceApp: 'quiosque',
      });
    } catch (err: any) {
      throw err;
    }
  };

  const handleTransferUmbrella = async (
    fromUmbrellaNumber: number,
    toUmbrellaNumber: number,
    reason?: string
  ): Promise<void> => {
    if (!activeKiosk) return;
    const res = await operationsApiClient.transferUmbrella({
      kioskId: activeKiosk.id,
      fromUmbrellaNumber,
      toUmbrellaNumber,
      reason,
    });

    if (!res.success || !res.data) {
      const errorMsg = res.errorMessage || 'Não foi possível transferir o cliente de guarda-sol.';
      setGlobalAlert({
        id: String(Date.now()),
        title: 'Transferência não realizada',
        message: errorMsg,
        type: 'alert',
        sourceApp: 'quiosque',
      });
      throw new Error(errorMsg);
    }

    const { sourceUmbrella, targetUmbrella, transfer } = res.data;
    kioskSyncGuardRef.current.markMutationApplied(activeKiosk.id);
    comandaSyncGuardRef.current.markMutation();

    setKiosks((prev) =>
      prev.map((k) => {
        if (k.id !== activeKiosk.id) return k;
        const umbrellas = k.umbrellas ?? [];
        const hasSource = umbrellas.some((u) => u.umbrellaNumber === fromUmbrellaNumber);
        const hasTarget = umbrellas.some((u) => u.umbrellaNumber === toUmbrellaNumber);
        let updatedUmbrellas = umbrellas.map((u) => {
          if (u.umbrellaNumber === fromUmbrellaNumber) return { ...u, ...sourceUmbrella };
          if (u.umbrellaNumber === toUmbrellaNumber) return { ...u, ...targetUmbrella };
          return u;
        });
        if (!hasSource) updatedUmbrellas = [...updatedUmbrellas, sourceUmbrella];
        if (!hasTarget) updatedUmbrellas = [...updatedUmbrellas, targetUmbrella];

        const updatedOrders = (k.orders ?? []).map((o) => {
          const orderSaleId = (o as { activeSaleId?: string }).activeSaleId;
          if (
            o.umbrellaNumber === fromUmbrellaNumber &&
            o.status !== 'Arquivado' &&
            (!transfer.activeSaleId || !orderSaleId || orderSaleId === transfer.activeSaleId)
          ) {
            return { ...o, umbrellaNumber: toUmbrellaNumber };
          }
          return o;
        });

        return {
          ...k,
          occupiedUmbrellas: Math.max(0, updatedUmbrellas.filter((u) => u.status !== 'Livre').length),
          umbrellas: updatedUmbrellas,
          orders: updatedOrders,
        };
      })
    );

    if (selectedUmbrellaNumberRef.current === fromUmbrellaNumber) {
      setSelectedUmbrellaNumber(toUmbrellaNumber);
    }

    setGlobalAlert({
      id: String(Date.now()),
      title: 'Transferência concluída',
      message: `Cliente transferido do guarda-sol #${fromUmbrellaNumber} para o #${toUmbrellaNumber}. Todo o consumo foi preservado.`,
      type: 'success',
      sourceApp: 'quiosque',
    });

    await refreshActiveKiosk(activeKiosk.id);
  };

  const handleConfirmUmbrellaByKiosk = (umbrellaNumber: number) => {
    if (!activeKiosk) return;
    setKiosks((prev) =>
      prev.map((k) => {
        if (k.id !== activeKiosk.id) return k;
        return {
          ...k,
          umbrellas: (k.umbrellas ?? []).map((u) =>
            u.umbrellaNumber === umbrellaNumber
              ? { ...u, status: 'Confirmado pelo Quiosque' }
              : u
          ),
        };
      })
    );
  };

  const handlePlaceOrder = async (newOrder: Omit<OrderItemEntry, 'id' | 'timestamp'>) => {
    if (!activeKiosk || !activeUmbrella) return false;
    // Regra de Integridade (Cenário 6): Cliente não verificado não realiza pedidos
    if (activeUmbrella.status === 'Livre' || (!activeUmbrella.customerPhoneVerificationProof && !activeUmbrella.customerPhoneVerified)) {
      setGlobalAlert({
        id: String(Date.now()),
        title: 'Pedido Não Autorizado',
        message: 'Apenas clientes com comanda aberta e telefone verificado podem realizar pedidos.',
        type: 'alert',
        sourceApp: 'cliente',
      });
      return false;
    }

    const isSessionEnded = activeUmbrella.billClosing?.status === 'cobrado_concluido';
    if (isSessionEnded) {
      setGlobalAlert({
        id: String(Date.now()),
        title: 'Comanda Encerrada e Paga',
        message: 'Esta comanda já foi encerrada e paga com sucesso. Não é permitido realizar novos pedidos nesta sessão.',
        type: 'alert',
        sourceApp: 'cliente',
      });
      return false;
    }

    // Identificador único de requisição para idempotência mandatória
    const clientRequestId = `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

    try {
      const res = await operationsApiClient.placeOrder({
        kioskId: activeKiosk.id,
        umbrellaNumber: activeUmbrella.umbrellaNumber,
        menuItemId: newOrder.menuItemId,
        quantity: newOrder.quantity,
        notes: newOrder.notes,
        orderedVia: newOrder.orderedVia,
        clientRequestId,
      });

      if (!res.success || !res.data) {
        setGlobalAlert({
          id: String(Date.now()),
          title: 'Pedido Não Realizado',
          message: res.errorMessage || 'Falha ao processar o pedido no servidor.',
          type: 'alert',
          sourceApp: 'cliente',
        });
        return false;
      }

      const confirmedOrder = res.data.order;
      const confirmedComandaPin = res.data.comandaSecurityCode;
      knownOrderIdsRef.current.add(confirmedOrder.id);
      alertedOrderIdsRef.current.add(confirmedOrder.id);

      // Atualiza o estado imediatamente com o pedido oficial confirmado pelo backend
      comandaSyncGuardRef.current.markMutation();
      setKiosks((prev) =>
        prev.map((k) => {
          if (k.id !== activeKiosk.id) return k;
          const currentOrders = k.orders ?? [];
          const exists = currentOrders.some((o) => o.id === confirmedOrder.id);
          const updatedOrders = exists
            ? currentOrders.map((o) => (o.id === confirmedOrder.id ? confirmedOrder : o))
            : [confirmedOrder, ...currentOrders];
          const updatedUmbrellas = confirmedComandaPin
            ? (k.umbrellas ?? []).map((u) =>
                u.umbrellaNumber === activeUmbrella.umbrellaNumber
                  ? { ...u, securityCode: confirmedComandaPin }
                  : u
              )
            : k.umbrellas;
          return {
            ...k,
            umbrellas: updatedUmbrellas,
            activeOrdersCount: updatedOrders.filter(
              (o) => o.status !== 'Entregue no Guarda-Sol' && o.status !== 'Negado · Produto Acabou'
            ).length,
            orders: updatedOrders,
          };
        })
      );

      // Trigger instant alert in Kiosk app if in split or quiosque view
      if (appMode === 'split' || appMode === 'quiosque') {
        setLatestNewOrder(confirmedOrder);
      }

      if (appMode === 'cliente') {
        setGlobalAlert({
          id: String(Date.now()),
          title: 'Pedido Enviado!',
          message: `${confirmedOrder.name} (x${confirmedOrder.quantity}) enviado para preparo. Acompanhe o status na aba Pedidos.`,
          type: 'success',
          sourceApp: 'cliente',
          actionTargetApp: 'cliente',
          actionTab: 'orders',
          actionLabel: 'Acompanhar Pedido',
        });
      } else {
        setGlobalAlert({
          id: String(Date.now()),
          title: 'Novo Pedido Confirmado pelo Servidor!',
          message: `${confirmedOrder.name} (x${confirmedOrder.quantity}) para ${confirmedOrder.orderedBy}. Em preparo na cozinha.`,
          type: 'info',
          sourceApp: 'cliente',
          actionTargetApp: 'quiosque',
          actionLabel: 'Ver no Quiosque',
        });
      }
      return true;
    } catch {
      setGlobalAlert({
        id: String(Date.now()),
        title: 'Falha de Conexão',
        message: 'Não foi possível contatar o servidor para confirmar seu pedido.',
        type: 'alert',
        sourceApp: 'cliente',
      });
      return false;
    }
  };

  const mergeOrdersIntoList = (
    currentOrders: OrderItemEntry[],
    incomingOrders: OrderItemEntry[]
  ): OrderItemEntry[] => {
    const incomingMap = new Map(incomingOrders.map((o) => [o.id, o]));
    const updated = currentOrders.map((o) => incomingMap.get(o.id) || o);
    const existingIds = new Set(currentOrders.map((o) => o.id));
    const additions = incomingOrders.filter((o) => !existingIds.has(o.id));
    return [...additions, ...updated];
  };

  const handlePlaceOrderBatch = async (
    itemsToOrder: Array<Omit<OrderItemEntry, 'id' | 'timestamp'>>
  ): Promise<boolean> => {
    if (!activeKiosk || !activeUmbrella || itemsToOrder.length === 0) return false;
    if (
      activeUmbrella.status === 'Livre' ||
      (!activeUmbrella.customerPhoneVerificationProof && !activeUmbrella.customerPhoneVerified)
    ) {
      setGlobalAlert({
        id: String(Date.now()),
        title: 'Pedido Não Autorizado',
        message: 'Apenas clientes com comanda aberta e telefone verificado podem realizar pedidos.',
        type: 'alert',
        sourceApp: 'cliente',
      });
      return false;
    }

    const isSessionEnded = activeUmbrella.billClosing?.status === 'cobrado_concluido';
    if (isSessionEnded) {
      setGlobalAlert({
        id: String(Date.now()),
        title: 'Comanda Encerrada e Paga',
        message: 'Esta comanda já foi encerrada e paga com sucesso. Não é permitido realizar novos pedidos nesta sessão.',
        type: 'alert',
        sourceApp: 'cliente',
      });
      return false;
    }

    const clientRequestId = `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const orderedVia = itemsToOrder.some((i) => i.orderedVia === 'Voz') ? 'Voz' : 'Teclado';

    try {
      const res = await operationsApiClient.placeOrderBatch({
        kioskId: activeKiosk.id,
        umbrellaNumber: activeUmbrella.umbrellaNumber,
        items: itemsToOrder.map((entry) => ({
          menuItemId: entry.menuItemId,
          quantity: entry.quantity,
          notes: entry.notes,
        })),
        orderedVia,
        clientRequestId,
      });

      if (!res.success || !res.data) {
        setGlobalAlert({
          id: String(Date.now()),
          title: 'Pedido Não Realizado',
          message: res.errorMessage || 'Falha ao processar o pedido no servidor.',
          type: 'alert',
          sourceApp: 'cliente',
        });
        return false;
      }

      const confirmedOrders = res.data.orders;
      const confirmedComandaPin = res.data.comandaSecurityCode;
      for (const ord of confirmedOrders) {
        knownOrderIdsRef.current.add(ord.id);
        alertedOrderIdsRef.current.add(ord.id);
      }

      comandaSyncGuardRef.current.markMutation();
      setKiosks((prev) =>
        prev.map((k) => {
          if (k.id !== activeKiosk.id) return k;
          const updatedOrders = mergeOrdersIntoList(k.orders ?? [], confirmedOrders);
          const updatedUmbrellas = confirmedComandaPin
            ? (k.umbrellas ?? []).map((u) =>
                u.umbrellaNumber === activeUmbrella.umbrellaNumber
                  ? { ...u, securityCode: confirmedComandaPin }
                  : u
              )
            : k.umbrellas;
          return {
            ...k,
            umbrellas: updatedUmbrellas,
            activeOrdersCount: updatedOrders.filter(
              (o) => o.status !== 'Entregue no Guarda-Sol' && o.status !== 'Negado · Produto Acabou'
            ).length,
            orders: updatedOrders,
          };
        })
      );

      if ((appMode === 'split' || appMode === 'quiosque') && confirmedOrders[0]) {
        setLatestNewOrder(confirmedOrders[0]);
      }

      const totalQty = confirmedOrders.reduce((sum, o) => sum + o.quantity, 0);
      if (appMode === 'cliente') {
        setGlobalAlert({
          id: String(Date.now()),
          title: 'Pedido Enviado!',
          message: `${confirmedOrders.length} ${confirmedOrders.length === 1 ? 'produto' : 'produtos'} (${totalQty} un.) enviado(s) para preparo. Acompanhe o status na aba Pedidos.`,
          type: 'success',
          sourceApp: 'cliente',
          actionTargetApp: 'cliente',
          actionTab: 'orders',
          actionLabel: 'Acompanhar Pedido',
        });
      } else {
        setGlobalAlert({
          id: String(Date.now()),
          title: 'Novo Pedido Confirmado pelo Servidor!',
          message: `${confirmedOrders.length} ${confirmedOrders.length === 1 ? 'produto' : 'produtos'} (${totalQty} un.) para Guarda-Sol #${activeUmbrella.umbrellaNumber}. PIN único do pedido gerado.`,
          type: 'info',
          sourceApp: 'cliente',
          actionTargetApp: 'quiosque',
          actionLabel: 'Ver no Quiosque',
        });
      }
      return true;
    } catch {
      setGlobalAlert({
        id: String(Date.now()),
        title: 'Falha de Conexão',
        message: 'Não foi possível contatar o servidor para confirmar seu pedido.',
        type: 'alert',
        sourceApp: 'cliente',
      });
      return false;
    }
  };

  const handleUpdateKiosk = (updatedKiosk: KioskProfile) => {
    setKiosks((prev) =>
      prev.map((k) => (k.id === updatedKiosk.id ? updatedKiosk : k))
    );
  };

  const handleSaveKioskProfile = async (
    kioskId: string,
    payload: UpdateKioskProfilePayload
  ): Promise<{ success: boolean; kiosk?: KioskProfile; errorMessage?: string }> => {
    const res = await operationsApiClient.updateKioskProfile(kioskId, payload);
    if (!res.success || !res.data) {
      if (res.statusCode === 403 && res.mustChangePassword) {
        operationsApiClient.notifyMandatorySecurityRequirement(kioskId, {
          mustChangePassword: true,
        });
      } else if (res.statusCode === 403 && res.mustChangePin) {
        operationsApiClient.notifyMandatorySecurityRequirement(kioskId, {
          mustChangePin: true,
        });
      }
      return {
        success: false,
        errorMessage:
          res.errorMessage ||
          'Não foi possível salvar os dados cadastrais do quiosque no servidor.',
      };
    }

    const confirmedKiosk = res.data;
    setKiosks((prev) =>
      prev.map((k) => {
        if (k.id !== confirmedKiosk.id) return k;
        return {
          ...k,
          ...confirmedKiosk,
          menu:
            Array.isArray(confirmedKiosk.menu) && confirmedKiosk.menu.length > 0
              ? confirmedKiosk.menu
              : (k.menu ?? []),
          umbrellas:
            Array.isArray(confirmedKiosk.umbrellas) && confirmedKiosk.umbrellas.length > 0
              ? confirmedKiosk.umbrellas
              : (k.umbrellas ?? []),
          orders:
            Array.isArray(confirmedKiosk.orders) && confirmedKiosk.orders.length > 0
              ? confirmedKiosk.orders
              : (k.orders ?? []),
          attendants:
            Array.isArray(confirmedKiosk.attendants) && confirmedKiosk.attendants.length > 0
              ? confirmedKiosk.attendants
              : (k.attendants ?? []),
        };
      })
    );

    return { success: true, kiosk: confirmedKiosk };
  };

  const handleRegisterNewKiosk = (_newKiosk: KioskProfile) => {
    // Novos quiosques passam exclusivamente pelo fluxo oficial de solicitação e aprovação administrativa (/api/admin/onboarding/request).
  };

  const handleUpdateMenu = (updatedMenu: MenuItem[]) => {
    if (!activeKiosk) return;
    setKiosks((prev) =>
      prev.map((k) => (k.id === activeKiosk.id ? { ...k, menu: updatedMenu } : k))
    );
  };

  const handleUpdateTotalUmbrellas = async (
    total: number
  ): Promise<{ success: boolean; errorMessage?: string }> => {
    if (!activeKiosk) {
      return { success: false, errorMessage: 'Nenhum quiosque selecionado.' };
    }

    const res = await operationsApiClient.updateTotalUmbrellas(activeKiosk.id, total);
    if (!res.success || !res.data) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Não foi possível salvar a quantidade de guarda-sóis.',
      };
    }

    setKiosks((prev) =>
      prev.map((k) => {
        if (k.id !== activeKiosk.id) return k;
        return {
          ...k,
          totalUmbrellas: res.data!.totalUmbrellas,
          umbrellas: res.data!.umbrellas,
        };
      })
    );

    return { success: true };
  };

  const handleAcceptOrder = async (orderId: string) => {
    if (!activeKiosk) return;
    try {
      const res = await operationsApiClient.updateOrderStatus({
        kioskId: activeKiosk.id,
        orderId,
        newStatus: 'Aceite · Preparando',
        applyToGroup: true,
      });

      if (!res.success || !res.data) {
        setGlobalAlert({
          id: String(Date.now()),
          title: 'Estoque Esgotado ou Falha no Pedido!',
          message: res.errorMessage || 'O pedido não pôde ser aceito no servidor.',
          type: 'alert',
          actionLabel: 'OK',
        });
        return;
      }

      const updatedOrdersList = res.groupOrders && res.groupOrders.length > 0 ? res.groupOrders : [res.data];
      setKiosks((prev) =>
        prev.map((k) => {
          if (k.id !== activeKiosk.id) return k;
          return {
            ...k,
            orders: mergeOrdersIntoList(k.orders ?? [], updatedOrdersList),
          };
        })
      );
    } catch {
      // transient network error
    }
  };

  const handleReadyOrder = async (orderId: string) => {
    if (!activeKiosk) return;
    try {
      const res = await operationsApiClient.updateOrderStatus({
        kioskId: activeKiosk.id,
        orderId,
        newStatus: 'Pronto para entrega',
        applyToGroup: true,
      });

      if (!res.success || !res.data) {
        setGlobalAlert({
          id: String(Date.now()),
          title: 'Falha ao Marcar como Pronto',
          message: res.errorMessage || 'Não foi possível atualizar o pedido no servidor.',
          type: 'alert',
          actionLabel: 'OK',
        });
        return;
      }

      const updatedOrder = res.data;
      const updatedOrdersList = res.groupOrders && res.groupOrders.length > 0 ? res.groupOrders : [updatedOrder];
      setKiosks((prev) =>
        prev.map((k) => {
          if (k.id !== activeKiosk.id) return k;
          return {
            ...k,
            orders: mergeOrdersIntoList(k.orders ?? [], updatedOrdersList),
          };
        })
      );

      setGlobalAlert({
        id: String(Date.now()),
        title: 'Pedido Pronto para Entrega!',
        message: `Pedido #${updatedOrder.orderGroupId || updatedOrder.id} para ${updatedOrder.orderedBy} está pronto. Despache o garçom para entregar na areia e conferir o PIN.`,
        type: 'info',
        sourceApp: 'quiosque',
      });
    } catch {
      // transient network error
    }
  };

  const handleDenyOrder = async (orderId: string, reason?: string) => {
    if (!activeKiosk) return;
    try {
      const res = await operationsApiClient.updateOrderStatus({
        kioskId: activeKiosk.id,
        orderId,
        newStatus: 'Negado · Produto Acabou',
        deniedReason: reason,
      });

      if (!res.success || !res.data) {
        setGlobalAlert({
          id: String(Date.now()),
          title: 'Falha ao Negar Pedido',
          message: res.errorMessage || 'Não foi possível atualizar o pedido no servidor.',
          type: 'alert',
        });
        return;
      }

      const deniedItem = res.data;
      alertedDeniedOrderIdsRef.current.add(deniedItem.id);

      setKiosks((prev) =>
        prev.map((k) => {
          if (k.id !== activeKiosk.id) return k;
          return {
            ...k,
            orders: (k.orders ?? []).map((o) => (o.id === orderId ? deniedItem : o)),
          };
        })
      );

      playBeachAlertSound();
      setDeniedAlertOrder(deniedItem);

      setGlobalAlert({
        id: String(Date.now()),
        title: 'Produto Acabou! Pedido Negado pelo Quiosque',
        message: `O item "${deniedItem.name}" acabou no estoque. O cliente no Guarda-Sol #${deniedItem.umbrellaNumber || activeUmbrella?.umbrellaNumber || 1} foi alertado na mesma hora e nenhuma cobrança será efetuada na comanda.`,
        type: 'alert',
        umbrellaNumber: deniedItem.umbrellaNumber,
        sourceApp: 'quiosque',
        actionTargetApp: 'cliente',
        actionTab: 'orders',
        actionLabel: 'Ver Alerta no Cliente',
      });
    } catch {
      // transient network error
    }
  };

  const handleConfirmOrderReceipt = async (orderId: string, pin: string): Promise<{ success: boolean; errorMessage?: string }> => {
    if (!activeKiosk || !activeUmbrella) {
      return { success: false, errorMessage: 'Nenhum quiosque ativo no momento.' };
    }
    try {
      const res = await operationsApiClient.confirmOrderReceipt({
        kioskId: activeKiosk.id,
        orderId,
        pin,
        umbrellaNumber: activeUmbrella.umbrellaNumber,
      });

      if (!res.success || !res.data) {
        return {
          success: false,
          errorMessage: res.errorMessage || 'Código PIN de entrega incorreto.',
        };
      }

      const deliveredOrder = res.data;
      const deliveredGroup = res.groupOrders && res.groupOrders.length > 0 ? res.groupOrders : [deliveredOrder];
      setKiosks((prev) =>
        prev.map((k) => {
          if (k.id !== activeKiosk.id) return k;
          return {
            ...k,
            orders: mergeOrdersIntoList(k.orders ?? [], deliveredGroup),
          };
        })
      );

      setGlobalAlert({
        id: String(Date.now()),
        title: 'Recebimento Confirmado!',
        message: `Entrega do pedido #${deliveredOrder.orderGroupId || orderId} confirmada com sucesso pelo cliente!`,
        type: 'success',
        sourceApp: 'cliente',
      });

      return { success: true };
    } catch (err: any) {
      return { success: false, errorMessage: err?.message || 'Erro ao confirmar recebimento.' };
    }
  };

  const handleDeliverOrder = async (orderId: string, verifiedCode?: string): Promise<{ success: boolean; errorMessage?: string }> => {
    if (!activeKiosk) {
      return { success: false, errorMessage: 'Nenhum quiosque ativo no momento.' };
    }
    if (!verifiedCode || verifiedCode.trim().length !== 4) {
      return { success: false, errorMessage: 'Digite o PIN de 4 dígitos informado pelo cliente.' };
    }
    try {
      const res = await operationsApiClient.deliverOrder({
        kioskId: activeKiosk.id,
        orderId,
        pin: verifiedCode.trim(),
        securityCode: verifiedCode.trim(),
      });

      if (!res.success || !res.data) {
        return {
          success: false,
          errorMessage: res.errorMessage || 'Código PIN incorreto.',
        };
      }

      const deliveredOrder = res.data;
      const deliveredGroup = res.groupOrders && res.groupOrders.length > 0 ? res.groupOrders : [deliveredOrder];
      setKiosks((prev) =>
        prev.map((k) => {
          if (k.id !== activeKiosk.id) return k;
          return {
            ...k,
            orders: mergeOrdersIntoList(k.orders ?? [], deliveredGroup),
          };
        })
      );

      setGlobalAlert({
        id: String(Date.now()),
        title: 'Pedido Entregue no Guarda-Sol!',
        message: `Entrega do pedido #${(deliveredOrder.orderGroupId || orderId).slice(-6)} confirmada com o PIN do cliente!`,
        type: 'success',
        sourceApp: 'quiosque',
      });

      return { success: true };
    } catch (err: any) {
      return { success: false, errorMessage: err?.message || 'Falha ao confirmar entrega no servidor.' };
    }
  };

  const handleToggleMenuStock = async (menuItemId: string) => {
    if (!activeKiosk) return;
    const currentItem = activeKiosk.menu.find((m) => m.id === menuItemId);
    if (!currentItem) return;
    const targetStock = !currentItem.inStock;

    try {
      const res = await operationsApiClient.updateMenuItemStock(
        activeKiosk.id,
        menuItemId,
        targetStock
      );
      if (res.success) {
        setKiosks((prev) =>
          prev.map((k) => {
            if (k.id !== activeKiosk.id) return k;
            return {
              ...k,
              menu: k.menu.map((item) =>
                item.id === menuItemId ? { ...item, inStock: targetStock } : item
              ),
            };
          })
        );
      }
    } catch {
      // transient network error
    }
  };


  const handleUpdateMonetization = (
    kioskId: string,
    model: 'fixed' | 'percentage',
    commissionPercentage: number,
    monthlyGrowthPercent: number
  ) => {
    setKiosks((prev) =>
      prev.map((k) =>
        k.id === kioskId
          ? {
              ...k,
              monetizationModel: model,
              commissionPercentage,
              monthlyGrowthPercent,
            }
          : k
      )
    );
  };

  const handleAcceptBillClosing = (umbrellaNumber: number, attendantId: string) => {
    if (!activeKiosk) return;
    const attendant = activeKiosk.attendants?.find((a) => a.id === attendantId);
    const attendantName = attendant?.name || 'Tiago Silva';

    operationsApiClient
      .acceptBillClosing({
        kioskId: activeKiosk.id,
        umbrellaNumber,
        attendantId,
        attendantName,
      })
      .then(async (res) => {
        if (res.success && res.data) {
          const confirmedUmbrella = res.data;
          setKiosks((prev) =>
            prev.map((k) => {
              if (k.id !== activeKiosk.id) return k;

              const updatedAttendants = (k.attendants || []).map((a) =>
                a.id === attendantId
                  ? { ...a, isAvailable: false, assignedUmbrella: umbrellaNumber }
                  : a
              );

              const umbrellas = k.umbrellas ?? [];
              const updatedUmbrellas = umbrellas.map((u) => {
                if (u.umbrellaNumber !== umbrellaNumber) return u;
                return {
                  ...u,
                  ...confirmedUmbrella,
                  billClosing: confirmedUmbrella.billClosing || u.billClosing,
                };
              });

              return {
                ...k,
                attendants: updatedAttendants,
                umbrellas: updatedUmbrellas,
              };
            })
          );

          // Notify client:
          setGlobalAlert({
            id: String(Date.now()),
            title: 'Fechamento Aceito pelo Quiosque!',
            message: `O atendente ${attendantName} já está se deslocando até o Guarda-Sol #${umbrellaNumber} com a maquininha do quiosque para efetuar a cobrança na areia.`,
            type: 'success',
            umbrellaNumber,
            sourceApp: 'quiosque',
            actionTargetApp: 'cliente',
            actionTab: 'account',
            actionLabel: 'Ver no appPraiaPay_Cliente',
          });
        } else {
          const errorMsg = res.errorMessage || 'Não foi possível aceitar o fechamento da comanda.';
          setGlobalAlert({
            id: String(Date.now()),
            title: 'Fechamento de Conta Bloqueado',
            message: errorMsg,
            type: 'alert',
            umbrellaNumber,
            sourceApp: 'quiosque',
          });
          if (res.errorCode === 'OPEN_ORDERS_EXIST') {
            try {
              const ordersRes = await operationsApiClient.getOrders(activeKiosk.id);
              if (ordersRes.success && ordersRes.data?.orders) {
                setKiosks((prev) =>
                  prev.map((k) =>
                    k.id === activeKiosk.id
                      ? { ...k, orders: ordersRes.data!.orders }
                      : k
                  )
                );
              }
            } catch {}
          }
        }
      })
      .catch((err) => {
        console.error('Erro ao aceitar fechamento no backend:', err);
      });
  };

  const handleConfirmZeroConsumptionClosing = async (umbrellaNumber: number, attendantId: string) => {
    if (!activeKiosk) return;
    let opToken = operationsApiClient.getOperatorToken(activeKiosk.id);
    if (!opToken) {
      const pin = activeKiosk.managerPin || (activeKiosk as any).pin;
      if (pin) {
        await operationsApiClient.bootstrapOperatorSession(activeKiosk.id, pin, currentDeviceId);
        opToken = operationsApiClient.getOperatorToken(activeKiosk.id);
      }
    }

    const attendant = activeKiosk.attendants?.find((a) => a.id === attendantId);
    const attendantName = attendant?.name || 'Atendente';

    try {
      const res = await operationsApiClient.confirmZeroConsumptionClosing({
        kioskId: activeKiosk.id,
        umbrellaNumber,
        attendantId,
        attendantName,
        deviceId: currentDeviceId,
      });

      if (!res.success) {
        setGlobalAlert({
          id: String(Date.now()),
          title: 'Não foi possível encerrar sem consumo',
          message: res.errorMessage || 'Falha ao confirmar encerramento.',
          type: 'alert',
          sourceApp: 'quiosque',
        });
        return;
      }

      setKiosks((prev) =>
        prev.map((k) => {
          if (k.id !== activeKiosk.id) return k;

          const updatedAttendants = (k.attendants || []).map((a) =>
            a.assignedUmbrella === umbrellaNumber
              ? { ...a, isAvailable: true, assignedUmbrella: undefined }
              : a
          );

          const updatedUmbrellas = (k.umbrellas ?? []).map((u) => {
            if (u.umbrellaNumber !== umbrellaNumber) return u;
            return {
              ...u,
              status: 'Livre' as const,
              customerName: '',
              customerPhone: '',
              securityCode: '',
              registeredDeviceId: undefined,
              registeredDeviceLabel: undefined,
              checkInTime: '',
              activeSaleId: undefined,
              billClosing: undefined,
            };
          });

          return {
            ...k,
            occupiedUmbrellas: Math.max(0, k.occupiedUmbrellas - 1),
            attendants: updatedAttendants,
            umbrellas: updatedUmbrellas,
          };
        })
      );

      setGlobalAlert({
        id: String(Date.now()),
        title: 'Comanda Encerrada sem Consumo',
        message: `Guarda-Sol #${umbrellaNumber} foi liberado sem cobrança de consumação nem taxas. Registro arquivado em histórico.`,
        type: 'success',
        umbrellaNumber,
        sourceApp: 'quiosque',
      });
    } catch (err: any) {
      setGlobalAlert({
        id: String(Date.now()),
        title: 'Erro ao Confirmar Encerramento',
        message: err?.message || 'Falha de comunicação com o servidor.',
        type: 'alert',
        sourceApp: 'quiosque',
      });
    }
  };

  const handleCallAttendant = async (): Promise<boolean> => {
    if (!activeKiosk || !activeUmbrella || activeUmbrella.status === 'Livre') {
      setClientAttendantCallError('Abra ou confirme sua comanda antes de chamar um atendente.');
      return false;
    }
    if (isCallingAttendantRef.current) return false;
    if (
      activeClientAttendantCall?.status === 'pendente' ||
      activeClientAttendantCall?.status === 'aceito'
    ) {
      return true;
    }

    isCallingAttendantRef.current = true;
    setIsCallingAttendant(true);
    setClientAttendantCallError(null);

    try {
      const res = await operationsApiClient.callAttendant({
        kioskId: activeKiosk.id,
        umbrellaNumber: activeUmbrella.umbrellaNumber,
        deviceId: currentDeviceId,
      });

      if (!res.success || !res.data?.call) {
        if (res.statusCode === 409 && res.reasonCode === 'CALL_ALREADY_IN_PROGRESS') {
          const activeRes = await operationsApiClient.getMyActiveComanda(
            currentDeviceId,
            activeKiosk.id,
            activeUmbrella.umbrellaNumber
          );
          if (activeRes.success && activeRes.data?.attendantCall) {
            setActiveClientAttendantCall(activeRes.data.attendantCall);
          }
        }
        setClientAttendantCallError(res.errorMessage || 'Não foi possível chamar um atendente agora.');
        return false;
      }

      const createdCall = res.data.call;
      comandaSyncGuardRef.current.markMutation();
      setActiveClientAttendantCall(createdCall);

      if (appMode === 'split' || operationsApiClient.getOperatorToken(activeKiosk.id)) {
        void refreshActiveKiosk(activeKiosk.id);
      }
      return true;
    } catch (err: any) {
      setClientAttendantCallError(err?.message || 'Falha de conexão ao chamar o atendente.');
      return false;
    } finally {
      isCallingAttendantRef.current = false;
      setIsCallingAttendant(false);
    }
  };

  const handleAcceptAttendantCall = async (callId: string): Promise<boolean> => {
    if (!activeKiosk || !callId) return false;
    const targetKioskId = activeKiosk.id;
    setAcceptingAttendantCallId(callId);
    setKioskAttendantCallError(null);

    try {
      const res = await operationsApiClient.acceptAttendantCall({
        kioskId: targetKioskId,
        callId,
        deviceId: currentDeviceId,
      });

      if (res.success && res.data) {
        const acceptedCall = res.data;
        kioskSyncGuardRef.current.markMutationApplied(targetKioskId);
        setKiosks((prev) =>
          prev.map((k) => {
            if (k.id !== targetKioskId) return k;
            const existingInProgress = k.inProgressAttendantCalls ?? [];
            const nextInProgress = existingInProgress.some((c) => c.id === acceptedCall.id)
              ? existingInProgress.map((c) => (c.id === acceptedCall.id ? acceptedCall : c))
              : [...existingInProgress, acceptedCall];
            return {
              ...k,
              pendingAttendantCalls: (k.pendingAttendantCalls ?? []).filter((c) => c.id !== callId),
              inProgressAttendantCalls: nextInProgress,
            };
          })
        );
        if (
          activeClientAttendantCall?.id === callId ||
          (activeUmbrella &&
            acceptedCall.kioskId === targetKioskId &&
            acceptedCall.umbrellaNumber === activeUmbrella.umbrellaNumber &&
            activeUmbrella.status !== 'Livre')
        ) {
          setActiveClientAttendantCall(acceptedCall);
        }
        setGlobalAlert({
          id: `attendant_call_accepted_${callId}`,
          title: 'Chamado Aceito!',
          message: `${acceptedCall.acceptedByName || 'Atendente'} aceitou o chamado do Guarda-sol ${acceptedCall.umbrellaNumber}.`,
          type: 'success',
          umbrellaNumber: acceptedCall.umbrellaNumber,
          sourceApp: 'quiosque',
        });
        void refreshActiveKiosk(targetKioskId);
        return true;
      }

      if (res.statusCode === 409) {
        kioskSyncGuardRef.current.markMutationApplied(targetKioskId);
        if (res.reasonCode === 'CALL_NOT_OLDEST_PENDING') {
          setKioskAttendantCallError(
            res.errorMessage || 'Aceite primeiro o chamado pendente mais antigo da fila.'
          );
          void refreshActiveKiosk(targetKioskId);
          return false;
        }
        setKiosks((prev) =>
          prev.map((k) =>
            k.id === targetKioskId
              ? {
                  ...k,
                  pendingAttendantCalls: (k.pendingAttendantCalls ?? []).filter((c) => c.id !== callId),
                }
              : k
          )
        );
        setKioskAttendantCallError(
          res.errorMessage || 'Este chamado já foi aceito por outro atendente.'
        );
        void refreshActiveKiosk(targetKioskId);
        return false;
      }

      setKioskAttendantCallError(res.errorMessage || 'Não foi possível aceitar este chamado.');
      return false;
    } catch (err: any) {
      setKioskAttendantCallError(err?.message || 'Falha de comunicação ao aceitar chamado.');
      return false;
    } finally {
      setAcceptingAttendantCallId(null);
    }
  };

  const handleCloseAttendantCall = async (callId: string): Promise<void> => {
    if (!activeKiosk || !callId) return;
    const targetKioskId = activeKiosk.id;
    setClosingAttendantCallId(callId);
    setKioskAttendantCallError(null);

    try {
      const res = await operationsApiClient.closeAttendantCall({
        kioskId: targetKioskId,
        callId,
        deviceId: currentDeviceId,
      });

      if (res.success && res.data) {
        const closedCall = res.data;
        kioskSyncGuardRef.current.markMutationApplied(targetKioskId);
        setKiosks((prev) =>
          prev.map((k) =>
            k.id === targetKioskId
              ? {
                  ...k,
                  inProgressAttendantCalls: (k.inProgressAttendantCalls ?? []).filter(
                    (c) => c.id !== callId
                  ),
                }
              : k
          )
        );
        if (
          activeClientAttendantCall?.id === callId ||
          (activeUmbrella &&
            closedCall.kioskId === targetKioskId &&
            closedCall.umbrellaNumber === activeUmbrella.umbrellaNumber &&
            activeClientAttendantCall?.status !== 'pendente')
        ) {
          setActiveClientAttendantCall(null);
        }
        setGlobalAlert({
          id: `attendant_call_closed_${callId}`,
          title: 'Chamado Encerrado',
          message: `Atendimento do Guarda-sol ${closedCall.umbrellaNumber} encerrado com sucesso.`,
          type: 'success',
          umbrellaNumber: closedCall.umbrellaNumber,
          sourceApp: 'quiosque',
        });
        void refreshActiveKiosk(targetKioskId);
        return;
      }

      if (res.statusCode === 409 && res.reasonCode === 'CALL_ALREADY_CLOSED') {
        kioskSyncGuardRef.current.markMutationApplied(targetKioskId);
        setKiosks((prev) =>
          prev.map((k) =>
            k.id === targetKioskId
              ? {
                  ...k,
                  inProgressAttendantCalls: (k.inProgressAttendantCalls ?? []).filter(
                    (c) => c.id !== callId
                  ),
                }
              : k
          )
        );
        setKioskAttendantCallError(res.errorMessage || 'Este chamado já foi encerrado.');
        void refreshActiveKiosk(targetKioskId);
        return;
      }

      setKioskAttendantCallError(res.errorMessage || 'Não foi possível encerrar este chamado.');
    } catch (err: any) {
      setKioskAttendantCallError(err?.message || 'Falha de comunicação ao encerrar chamado.');
    } finally {
      setClosingAttendantCallId(null);
    }
  };

  const handleFinalizeBillClosing = async (
    umbrellaNumber: number,
    posDetails?: {
      posAmountReceived?: number;
      subtotal?: number;
      posReconciled?: boolean;
      paymentEntries?: Array<{ modality: 'credito' | 'debito' | 'pix' | 'dinheiro'; amount: number }>;
      paymentMethod?: 'credito' | 'debito' | 'pix' | 'dinheiro' | 'misto';
    }
  ): Promise<void> => {
    if (!activeKiosk) return;
    // 1. Assegura que o token de operador do quiosque ativo esteja pronto antes de disparar
    let opToken = operationsApiClient.getOperatorToken(activeKiosk.id);
    if (!opToken) {
      const pin = activeKiosk.managerPin || (activeKiosk as any).pin;
      if (pin) {
        await operationsApiClient.bootstrapOperatorSession(activeKiosk.id, pin, currentDeviceId);
        opToken = operationsApiClient.getOperatorToken(activeKiosk.id);
      }
    }

    if (!opToken) {
      const errorMsg = 'Sessão de operador ausente ou expirada. Realize o login no quiosque antes de finalizar.';
      setGlobalAlert({
        id: String(Date.now()),
        title: 'Autenticação de Operador Obrigatória',
        message: errorMsg,
        type: 'alert',
        sourceApp: 'quiosque',
      });
      throw new Error(errorMsg);
    }

    const currentUmbrellas = activeKiosk.umbrellas ?? [];
    const targetUmb = currentUmbrellas.find((u) => u.umbrellaNumber === umbrellaNumber);
    const subtotal = posDetails?.subtotal || targetUmb?.billClosing?.subtotal || 0;
    const tipIncluded = Boolean(targetUmb?.billClosing?.tipIncluded);
    const tipAmount = tipIncluded ? targetUmb?.billClosing?.tipAmount ?? calculateServiceFee(subtotal, true) : 0;
    const totalAmount = targetUmb?.billClosing?.totalAmount ?? addMoney(subtotal, tipAmount);
    const posReceived = posDetails?.posAmountReceived ?? totalAmount;
    const paymentEntries = posDetails?.paymentEntries ?? [];
    const resolvedMethod =
      posDetails?.paymentMethod ??
      (paymentEntries.length === 1 ? paymentEntries[0].modality : paymentEntries.length > 1 ? 'misto' : 'credito');

    // 2. Dispara a persistência oficial no backend via transação com token do operador
    const res = await operationsApiClient.finalizeBillClosing({
      kioskId: activeKiosk.id,
      umbrellaNumber,
      paymentEntries,
      posAmountReceived: posReceived,
      posDifference: Math.max(0, totalAmount - posReceived),
      subtotal,
      tipAmount,
      totalAmount,
    });

    if (!res.success || !res.data) {
      const errorMsg = res.errorMessage || 'Falha ao finalizar comanda no servidor.';
      if (res.errorCode === 'OPEN_ORDERS_EXIST') {
        try {
          const ordersRes = await operationsApiClient.getOrders(activeKiosk.id);
          if (ordersRes.success && ordersRes.data?.orders) {
            setKiosks((prev) =>
              prev.map((k) =>
                k.id === activeKiosk.id
                  ? { ...k, orders: ordersRes.data!.orders }
                  : k
              )
            );
          }
        } catch {}
      }
      setGlobalAlert({
        id: String(Date.now()),
        title: 'Não foi possível encerrar a comanda',
        message: errorMsg,
        type: 'alert',
        sourceApp: 'quiosque',
      });
      throw new Error(errorMsg);
    }

    // 3. Somente com confirmação oficial de sucesso do backend atualiza o estado local do React
    const saleId = targetUmb?.activeSaleId || `VND-20261014-U${umbrellaNumber}-${Math.floor(100 + Math.random() * 900)}`;
    const idempotencyKey = `idem_close_u${umbrellaNumber}_${saleId}`;

    try {
      getFinancialGateway().processPayment({
        idempotencyKey,
        saleId,
        kioskId: activeKiosk.id,
        umbrellaNumber,
        customerName: targetUmb?.customerName || 'Cliente PraiaPay',
        customerPhone: targetUmb?.customerPhone || '(11) 98765-4321',
        items: (activeKiosk.orders ?? [])
          .filter((o) => o.orderedBy.includes(`#${umbrellaNumber}`))
          .map((o) => ({
            id: o.menuItemId,
            name: o.name,
            quantity: o.quantity,
            unitPrice: o.unitPrice,
            subtotal: o.unitPrice * o.quantity,
          })),
        subtotal,
        tipIncluded,
        serviceFeeAmount: tipAmount,
        totalAmount,
        contractCommissionRate: activeKiosk.commissionPercentage,
        posAmountReceived: posReceived,
      });
    } catch {
      // gateway processed
    }

    setKiosks((prev) =>
      prev.map((k) => {
        if (k.id !== activeKiosk.id) return k;

        const updatedAttendants = (k.attendants || []).map((a) =>
          a.assignedUmbrella === umbrellaNumber
            ? { ...a, isAvailable: true, assignedUmbrella: undefined }
            : a
        );

        const updatedUmbrellas = (k.umbrellas ?? []).map((u) => {
          if (u.umbrellaNumber !== umbrellaNumber) return u;
          return {
            ...u,
            status: 'Livre' as const,
            customerName: '',
            customerPhone: '',
            securityCode: '',
            registeredDeviceId: undefined,
            registeredDeviceLabel: undefined,
            checkInTime: '',
            activeSaleId: saleId,
            billClosing: {
              ...(u.billClosing || {
                requestedAt: '',
                subtotal,
                tipIncluded,
                tipAmount,
                totalAmount,
                peopleCount: 2,
                amountPerPerson: totalAmount / 2,
                paymentMethod: resolvedMethod,
              }),
              paymentMethod: resolvedMethod,
              paymentEntries,
              status: 'cobrado_concluido' as const,
              posAmountReceived: posReceived,
              posReconciled: posDetails?.posReconciled ?? true,
              posDifference: Math.max(0, totalAmount - posReceived),
              finalizedAt: new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }),
            },
          };
        });

        const prevDaily = k.dailyClosing || {
          date: new Date().toLocaleDateString('pt-BR'),
          salesCount: 0,
          daySalesSubtotal: 0,
          dayTipsCollected: 0,
          commissionPercentage: 2.0,
          commissionDue: 0,
          status: 'aberto' as const,
          isAccessBlockedNextDay: false,
        };

        const newDaySubtotal = addMoney(prevDaily.daySalesSubtotal, subtotal);
        const newDayTips = addMoney(prevDaily.dayTipsCollected, tipAmount);
        const newCommission = calculateCommission(newDaySubtotal, 2.0);

        return {
          ...k,
          occupiedUmbrellas: Math.max(0, k.occupiedUmbrellas - 1),
          attendants: updatedAttendants,
          umbrellas: updatedUmbrellas,
          dailyClosing: {
            ...prevDaily,
            salesCount: (prevDaily.salesCount || 0) + 1,
            daySalesSubtotal: newDaySubtotal,
            dayTipsCollected: newDayTips,
            commissionPercentage: 2.0,
            commissionDue: newCommission,
            status: 'aberto' as const,
          },
        };
      })
    );

    setGlobalAlert({
      id: String(Date.now()),
      title: 'Cobrança Realizada na Maquininha do Quiosque!',
      message: `Comanda do Guarda-Sol #${umbrellaNumber} encerrada com identificador único. Base de cálculo registrada estritamente sem os 10% de serviço.`,
      type: 'info',
      umbrellaNumber,
      sourceApp: 'quiosque',
      actionTargetApp: 'quiosque',
      actionLabel: 'Ver Painel de Vendas',
    });
  };

  const handleDailyClosing = async (
    kioskId: string,
    _action: 'encerrar_dia',
    notes?: string
  ): Promise<void> => {
    const res = await operationsApiClient.recordDailyCashClosing(kioskId, { notes });
    if (!res.success || !res.data?.closing) {
      throw new Error(res.errorMessage || 'Falha ao registrar fechamento diário no servidor.');
    }

    const { closing, summary } = res.data;
    setKiosks((prev) =>
      prev.map((k) => {
        if (k.id !== kioskId) return k;
        return {
          ...k,
          dailyClosing: {
            id: closing.id,
            kioskId: summary.kioskId,
            date: summary.closingDate,
            displayDate: summary.displayDate,
            salesCount: summary.daySalesCount,
            daySalesSubtotal: summary.daySalesSubtotal,
            dayTipsCollected: summary.dayTipsCollected,
            totalPosReceived: summary.dayTotalPosReceived,
            commissionPercentage: summary.commissionPercentage,
            commissionDue: summary.dayCommissionDue,
            status: summary.status,
            periodStart: closing.periodStart,
            periodEnd: closing.periodEnd,
            closedAt: closing.closedAt,
            closedByOperatorId: closing.closedByOperatorId,
            closedByOperatorName: closing.closedByOperatorName,
            closedByRole: closing.closedByRole,
            closedByDeviceId: closing.closedByDeviceId,
            notes: closing.notes,
            pendingSalesCount: summary.pendingSalesCount,
            pendingSalesSubtotal: summary.pendingSalesSubtotal,
            pendingTipsCollected: summary.pendingTipsCollected,
            pendingCommissionDue: summary.pendingCommissionDue,
            isAccessBlockedNextDay: false,
          },
        };
      })
    );

    setGlobalAlert({
      id: String(Date.now()),
      title: 'Fechamento Diário Registrado!',
      message: `Fechamento de ${summary.displayDate} salvo no banco de dados. Base: R$ ${summary.daySalesSubtotal
        .toFixed(2)
        .replace('.', ',')} · Comissão 2%: R$ ${summary.dayCommissionDue
        .toFixed(2)
        .replace('.', ',')}.`,
      type: 'info',
      sourceApp: 'quiosque',
      actionTargetApp: 'quiosque',
      actionLabel: 'Fechamento Diário',
    });
  };

  const handleToggleAttendantAvailability = (kioskId: string, attendantId: string) => {
    setKiosks((prev) =>
      prev.map((k) => {
        if (k.id !== kioskId) return k;
        return {
          ...k,
          attendants: (k.attendants || []).map((a) =>
            a.id === attendantId ? { ...a, isAvailable: !a.isAvailable } : a
          ),
        };
      })
    );
  };

  const handleQuickClosingSimulation = () => {
    if (!activeKiosk || !activeUmbrella) return;
    const subtotal = (activeKiosk.orders ?? []).reduce((acc, i) => acc + i.unitPrice * i.quantity, 0) || 120.0;
    const tip = subtotal * 0.1;
    handleUpdateUmbrella({
      ...activeUmbrella,
      status: 'Confirmado pelo Quiosque',
      billClosing: {
        requestedAt: new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }),
        subtotal,
        tipIncluded: true,
        tipAmount: tip,
        totalAmount: subtotal + tip,
        peopleCount: 4,
        amountPerPerson: (subtotal + tip) / 4,
        paymentMethod: 'card_100',
        status: 'solicitado',
      },
    });
  };

  if (appMode === 'welcome') {
    return (
      <PraiaPayWelcomeScreen
        onSelectClient={() => {
          handleSelectAppMode('cliente');
        }}
        onSelectKiosk={() => {
          setPendingKioskSubmission(null);
          setIsPublicKioskOnboardingOpen(false);
          handleSelectAppMode('quiosque_entry');
        }}
      />
    );
  }

  if (appMode === 'quiosque_entry' && isPublicKioskOnboardingOpen) {
    return (
      <div
        data-testid="public-kiosk-onboarding-container"
        className="min-h-[100dvh] w-full bg-[#F8FAFC] text-slate-950 flex flex-col items-center justify-start sm:py-4 overflow-x-hidden"
      >
        <div className="w-full max-w-2xl h-[100dvh] sm:h-[880px] sm:rounded-3xl sm:border-2 sm:border-slate-300 sm:shadow-xl overflow-hidden bg-slate-50 flex flex-col">
          <KioskNovoCadastroWizard
            activeKiosk={null}
            onCancel={() => {
              setIsPublicKioskOnboardingOpen(false);
            }}
            onSuccess={(submission) => {
              setPendingKioskSubmission(submission);
              setIsPublicKioskOnboardingOpen(false);
            }}
          />
        </div>
      </div>
    );
  }

  if (appMode === 'quiosque_entry') {
    return (
      <PraiaPayKioskEntryScreen
        pendingSubmission={pendingKioskSubmission}
        onBack={() => {
          setPendingKioskSubmission(null);
          handleSelectAppMode('welcome');
        }}
        onExistingKioskLogin={() => {
          setKioskInitialScreen(undefined);
          setIsPublicKioskOnboardingOpen(false);
          handleSelectAppMode('quiosque');
        }}
        onNewKioskRegister={() => {
          setPendingKioskSubmission(null);
          setIsPublicKioskOnboardingOpen(true);
        }}
      />
    );
  }

  return (
    <div
      className={`min-h-screen w-full overflow-x-hidden text-slate-100 flex flex-col items-center justify-start selection:bg-[#0284C7]/20 font-sans ${
        (isStandalone && appMode === 'cliente') || appMode === 'cliente' || appMode === 'quiosque'
          ? 'bg-[#F8FAFC] p-0 sm:py-4'
          : 'bg-[#070B14] p-0 sm:py-4'
      }`}
    >
      {/* Floating Real-Time Alert Toast — isolamento estrito: nunca exibe ações do App Quiosque para o Cliente */}
      {globalAlert &&
        !(
          appMode === 'cliente' &&
          (globalAlert.actionTargetApp === 'quiosque' ||
            (globalAlert.sourceApp === 'quiosque' && globalAlert.actionTargetApp !== 'cliente'))
        ) && (
        <div
          data-testid="global-alert-toast"
          className="w-full max-w-lg mx-auto px-4 mb-3 z-40 animate-fade-in"
        >
          <div className="p-3 rounded-2xl bg-slate-900 text-white shadow-2xl border border-slate-700 flex items-start gap-3">
            <div
              className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
                globalAlert.type === 'alert'
                  ? 'bg-amber-500 text-slate-950 animate-bounce'
                  : globalAlert.type === 'success'
                  ? 'bg-emerald-500 text-slate-950'
                  : 'bg-sky-500 text-slate-950'
              }`}
            >
              {globalAlert.type === 'alert' ? (
                <Bell className="w-4 h-4" />
              ) : globalAlert.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4" />
              ) : (
                <Footprints className="w-4 h-4" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-1">
                <span className="font-bold text-xs text-white truncate">
                  {globalAlert.title}
                </span>
                <button
                  type="button"
                  onClick={() => setGlobalAlert(null)}
                  className="text-slate-400 hover:text-white p-0.5"
                  aria-label="Fechar notificação"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <p className="text-[11px] text-slate-300 mt-0.5 leading-snug">
                {globalAlert.message}
              </p>
              {globalAlert.actionTargetApp &&
                !(appMode === 'cliente' && globalAlert.actionTargetApp === 'quiosque') && (
                <div className="mt-2 flex items-center gap-2">
                  <button
                    type="button"
                    data-testid="global-alert-action-btn"
                    onClick={() => {
                      if (appMode === 'cliente' && globalAlert.actionTargetApp === 'quiosque') {
                        setGlobalAlert(null);
                        return;
                      }
                      if (globalAlert.actionTargetApp && appMode !== 'split' && appMode !== 'cliente') {
                        handleSelectAppMode(globalAlert.actionTargetApp);
                      }
                      if (appMode !== 'cliente' && globalAlert.id?.startsWith('attendant_call_')) {
                        setKioskInitialScreen('atendimento');
                      }
                      if (globalAlert.actionTab) {
                        setClientActiveTab(globalAlert.actionTab as ClientMobileTab);
                      }
                      setGlobalAlert(null);
                    }}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-slate-950 text-[10px] font-bold transition-colors ${
                      globalAlert.type === 'success'
                        ? 'bg-emerald-400 hover:bg-emerald-300'
                        : 'bg-sky-500 hover:bg-sky-400'
                    }`}
                  >
                    <span>{globalAlert.actionLabel || 'Ver no App'}</span>
                    <ArrowRight className="w-3 h-3" />
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* CORPO DE APRESENTAÇÃO DOS APLICATIVOS (MODO ÚNICO OU MODO SPLIT LADO A LADO) */}
      {/* ========================================================================= */}
      <div className="w-full flex-1 flex flex-col items-center justify-center">
        {/* ========================================================================= */}
        {/* MODO 1: APENAS appPraiaPay_Cliente                                        */}
        {/* ========================================================================= */}
        {appMode === 'cliente' && (
          <div className="w-full flex flex-col items-center justify-center">
            <div
              className={`w-full h-[100dvh] bg-[#F8FAFC] text-slate-900 relative flex flex-col transition-all overflow-hidden ${
                isStandalone
                  ? 'max-w-md mx-auto'
                  : showDeviceFrame
                    ? deviceMode === 'iphone'
                      ? 'sm:max-w-[412px] sm:h-[880px] sm:rounded-[52px] sm:border-[10px] sm:border-slate-800 sm:shadow-2xl sm:shadow-black/70 sm:ring-1 sm:ring-slate-700/50'
                      : 'sm:max-w-[412px] sm:h-[880px] sm:rounded-[44px] sm:border-[10px] sm:border-slate-800 sm:shadow-2xl sm:shadow-black/70'
                    : 'max-w-md'
              }`}
            >
              <AppPraiaPayCliente
                kiosk={activeKiosk}
                kiosks={kiosks}
                onSelectKiosk={validatedQrLock ? undefined : handleSelectKiosk}
                activeUmbrella={activeUmbrella}
                currentDeviceId={currentDeviceId}
                deviceMode={deviceMode}
                closedReceipt={closedReceipt}
                onUpdateUmbrella={handleUpdateUmbrella}
                onCancelBillClosing={handleCancelBillClosing}
                onConfirmByKiosk={handleConfirmUmbrellaByKiosk}
                onPlaceOrder={handlePlaceOrder}
                onPlaceOrderBatch={handlePlaceOrderBatch}
                onAcceptOrder={handleAcceptOrder}
                onDeliverOrder={handleDeliverOrder}
                onConfirmOrderReceipt={handleConfirmOrderReceipt}
                onToggleMenuStock={handleToggleMenuStock}
                onSwitchDevice={handleSwitchDevice}
                onOpenTestModal={handleOpenTestModal}
                externalActiveTab={clientActiveTab}
                onTabChange={setClientActiveTab}
                deniedAlertOrder={deniedAlertOrder}
                onClearDeniedAlertOrder={handleClearDeniedAlertOrder}
                requireInstalledPwa={true}
                isStandalonePwa={isStandalone}
                pendingQrContext={pendingQrContext}
                validatedQrLock={validatedQrLock}
                qrValidationError={qrValidationError}
                isValidatingQrToken={isValidatingQrToken}
                onDismissQrError={handleDismissQrError}
                isSyncingKiosks={isSyncingKiosks}
                onRefreshKiosks={handleRefreshKiosks}
                isRegistrationConfirmedByBackend={hasConfirmedServerComanda}
                activeAttendantCall={activeClientAttendantCall}
                onCallAttendant={handleCallAttendant}
                isCallingAttendant={isCallingAttendant}
                attendantCallError={clientAttendantCallError}
                onClearAttendantCallError={handleClearAttendantCallError}
              />
            </div>
          </div>
        )}

        {/* ========================================================================= */}
        {/* MODO 2: APENAS appPraiaPay_Quiosque                                        */}
        {/* ========================================================================= */}
        {appMode === 'quiosque' && (
          <div className="w-full flex flex-col items-center justify-center">
            <div
              className={`w-full bg-[#F8FAFC] text-slate-900 relative flex flex-col transition-all overflow-hidden ${
                showDeviceFrame
                  ? deviceMode === 'iphone'
                    ? 'sm:max-w-[420px] sm:h-[880px] sm:rounded-[52px] sm:border-[10px] sm:border-slate-800 sm:shadow-2xl sm:shadow-black/70 sm:ring-1 sm:ring-slate-700/50'
                    : 'sm:max-w-[420px] sm:h-[880px] sm:rounded-[44px] sm:border-[10px] sm:border-slate-800 sm:shadow-2xl sm:shadow-black/70'
                  : 'max-w-xl min-h-screen'
              }`}
            >
              <AppPraiaPayQuiosque
                kiosks={kiosks}
                activeKiosk={activeKiosk}
                deviceMode={deviceMode}
                onSelectKiosk={handleSelectKiosk}
                onUpdateKiosk={handleUpdateKiosk}
                onSaveKioskProfile={handleSaveKioskProfile}
                onRegisterNewKiosk={handleRegisterNewKiosk}
                onUpdateMenu={handleUpdateMenu}
                onUpdateTotalUmbrellas={handleUpdateTotalUmbrellas}
                onConfirmUmbrella={handleConfirmUmbrellaByKiosk}
                onReleaseUmbrella={handleReleaseUmbrella}
                onTransferUmbrella={handleTransferUmbrella}
                onAcceptOrder={handleAcceptOrder}
                onDenyOrder={handleDenyOrder}
                onReadyOrder={handleReadyOrder}
                onDeliverOrder={handleDeliverOrder}
                onToggleMenuStock={handleToggleMenuStock}
                onUpdateMonetization={handleUpdateMonetization}
                onAcceptBillClosing={handleAcceptBillClosing}
                onConfirmZeroConsumptionClosing={handleConfirmZeroConsumptionClosing}
                onFinalizeBillClosing={handleFinalizeBillClosing}
                onToggleAttendantAvailability={handleToggleAttendantAvailability}
                onDailyClosing={handleDailyClosing}
                onOpenTestModal={() => setIsTestModalOpen(true)}
                latestNewOrder={latestNewOrder}
                onClearLatestNewOrder={() => setLatestNewOrder(null)}
                onSelectUmbrella={(num) => setSelectedUmbrellaNumber(num)}
                initialScreen={kioskInitialScreen}
                isSyncingKiosks={isSyncingKiosks}
                enforceOperatorAuth={true}
                onRefreshActiveKiosk={refreshActiveKiosk}
                operatorKioskLoadError={
                  activeKiosk ? operatorKioskLoadErrorByKiosk[activeKiosk.id] || null : null
                }
                operatorKioskLoaded={
                  activeKiosk ? Boolean(operatorKioskLoadedByKiosk[activeKiosk.id]) : false
                }
                onRefreshKiosks={() => {
                  void syncKiosksFromServer();
                }}
                pendingAttendantCalls={activeKiosk?.pendingAttendantCalls}
                onAcceptAttendantCall={handleAcceptAttendantCall}
                acceptingAttendantCallId={acceptingAttendantCallId}
                inProgressAttendantCalls={activeKiosk?.inProgressAttendantCalls}
                onCloseAttendantCall={handleCloseAttendantCall}
                closingAttendantCallId={closingAttendantCallId}
                attendantCallError={kioskAttendantCallError}
                onClearAttendantCallError={() => setKioskAttendantCallError(null)}
              />
            </div>
          </div>
        )}

        {/* ========================================================================= */}
        {/* MODO 3: TESTE INTEGRADO LADO A LADO (SPLIT SCREEN SIMULTÂNEO)             */}
        {/* Permite testar pedidos, fechamento, divisão e reconciliação em tempo real! */}
        {/* ========================================================================= */}
        {appMode === 'split' && (
          <div className="w-full max-w-6xl px-2 sm:px-4 flex flex-col lg:flex-row items-center lg:items-start justify-center gap-6">
            {/* COLUNA ESQUERDA: Celular do Cliente (appPraiaPay_Cliente) */}
            <div className="w-full max-w-[412px] flex flex-col items-center">
              <div className="w-full flex items-center justify-between mb-2 px-3 text-xs text-sky-400 font-bold">
                <div className="flex items-center gap-1.5">
                  <UmbrellaIcon className="w-4 h-4 text-sky-400" />
                  <span>appPraiaPay_Cliente</span>
                </div>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-sky-500/20 text-sky-300 border border-sky-500/30">
                  📱 Celular do Cliente
                </span>
              </div>

              <div
                className={`w-full bg-[#F8FAFC] text-slate-900 relative flex flex-col overflow-hidden sm:h-[850px] ${
                  showDeviceFrame
                    ? deviceMode === 'iphone'
                      ? 'sm:rounded-[48px] sm:border-[8px] sm:border-slate-800 sm:shadow-2xl sm:shadow-black/60'
                      : 'sm:rounded-[40px] sm:border-[8px] sm:border-slate-800 sm:shadow-2xl sm:shadow-black/60'
                    : 'rounded-2xl border border-slate-700'
                }`}
              >
                <AppPraiaPayCliente
                  kiosk={activeKiosk}
                  kiosks={kiosks}
                  onSelectKiosk={handleSelectKiosk}
                  activeUmbrella={activeUmbrella}
                  currentDeviceId={currentDeviceId}
                  deviceMode={deviceMode}
                  closedReceipt={closedReceipt}
                  onUpdateUmbrella={handleUpdateUmbrella}
                  onCancelBillClosing={handleCancelBillClosing}
                  onConfirmByKiosk={handleConfirmUmbrellaByKiosk}
                  onPlaceOrder={handlePlaceOrder}
                  onPlaceOrderBatch={handlePlaceOrderBatch}
                  onAcceptOrder={handleAcceptOrder}
                  onDeliverOrder={handleDeliverOrder}
                  onConfirmOrderReceipt={handleConfirmOrderReceipt}
                  onToggleMenuStock={handleToggleMenuStock}
                  onSwitchDevice={handleSwitchDevice}
                  onOpenTestModal={() => setIsTestModalOpen(true)}
                  externalActiveTab={clientActiveTab}
                  onTabChange={setClientActiveTab}
                  deniedAlertOrder={deniedAlertOrder}
                  onClearDeniedAlertOrder={() => setDeniedAlertOrder(null)}
                  isSyncingKiosks={isSyncingKiosks}
                  onRefreshKiosks={() => {
                    void syncKiosksFromServer();
                  }}
                  isRegistrationConfirmedByBackend={hasConfirmedServerComanda}
                  activeAttendantCall={activeClientAttendantCall}
                  onCallAttendant={handleCallAttendant}
                  isCallingAttendant={isCallingAttendant}
                  attendantCallError={clientAttendantCallError}
                  onClearAttendantCallError={() => setClientAttendantCallError(null)}
                />
              </div>
            </div>

            {/* PONTE DE INTERAÇÃO & INDICADOR DE SINCRONIZAÇÃO EM TEMPO REAL */}
            <div className="hidden lg:flex flex-col items-center justify-center pt-48 gap-3 shrink-0 text-center w-24">
              <div className="w-10 h-10 rounded-full bg-gradient-to-tr from-sky-500 to-amber-500 flex items-center justify-center text-slate-950 font-bold shadow-lg shadow-sky-500/20 animate-pulse">
                <Zap className="w-5 h-5 text-white" />
              </div>
              <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest leading-tight">
                Tempo Real
              </div>
              <p className="text-[10px] text-slate-500 leading-tight">
                Ações no Cliente refletem no Quiosque
              </p>
            </div>

            {/* COLUNA DIREITA: Terminal do Quiosque (appPraiaPay_Quiosque) */}
            <div className="w-full max-w-[412px] flex flex-col items-center">
              <div className="w-full flex items-center justify-between mb-2 px-3 text-xs text-amber-400 font-bold">
                <div className="flex items-center gap-1.5">
                  <Store className="w-4 h-4 text-amber-400" />
                  <span>appPraiaPay_Quiosque</span>
                </div>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/30">
                  🏪 Terminal / PDV
                </span>
              </div>

              <div
                className={`w-full bg-[#F8FAFC] text-slate-900 relative flex flex-col overflow-hidden sm:h-[850px] ${
                  showDeviceFrame
                    ? deviceMode === 'iphone'
                      ? 'sm:rounded-[48px] sm:border-[8px] sm:border-slate-800 sm:shadow-2xl sm:shadow-black/60'
                      : 'sm:rounded-[40px] sm:border-[8px] sm:border-slate-800 sm:shadow-2xl sm:shadow-black/60'
                    : 'rounded-2xl border border-slate-700'
                }`}
              >
                <AppPraiaPayQuiosque
                  kiosks={kiosks}
                  activeKiosk={activeKiosk}
                  deviceMode={deviceMode}
                  onSelectKiosk={handleSelectKiosk}
                  onUpdateKiosk={handleUpdateKiosk}
                  onSaveKioskProfile={handleSaveKioskProfile}
                  onRegisterNewKiosk={handleRegisterNewKiosk}
                  onUpdateMenu={handleUpdateMenu}
                  onUpdateTotalUmbrellas={handleUpdateTotalUmbrellas}
                  onConfirmUmbrella={handleConfirmUmbrellaByKiosk}
                  onReleaseUmbrella={handleReleaseUmbrella}
                  onTransferUmbrella={handleTransferUmbrella}
                  onAcceptOrder={handleAcceptOrder}
                  onDenyOrder={handleDenyOrder}
                  onReadyOrder={handleReadyOrder}
                  onDeliverOrder={handleDeliverOrder}
                  onToggleMenuStock={handleToggleMenuStock}
                  onUpdateMonetization={handleUpdateMonetization}
                  onAcceptBillClosing={handleAcceptBillClosing}
                  onConfirmZeroConsumptionClosing={handleConfirmZeroConsumptionClosing}
                  onFinalizeBillClosing={handleFinalizeBillClosing}
                  onToggleAttendantAvailability={handleToggleAttendantAvailability}
                  onDailyClosing={handleDailyClosing}
                  onOpenTestModal={() => setIsTestModalOpen(true)}
                  latestNewOrder={latestNewOrder}
                  onClearLatestNewOrder={() => setLatestNewOrder(null)}
                  onSelectUmbrella={(num) => setSelectedUmbrellaNumber(num)}
                  initialScreen={kioskInitialScreen}
                  isSyncingKiosks={isSyncingKiosks}
                  enforceOperatorAuth={true}
                  onRefreshActiveKiosk={refreshActiveKiosk}
                  operatorKioskLoadError={
                    activeKiosk ? operatorKioskLoadErrorByKiosk[activeKiosk.id] || null : null
                  }
                  operatorKioskLoaded={
                    activeKiosk ? Boolean(operatorKioskLoadedByKiosk[activeKiosk.id]) : false
                  }
                  onRefreshKiosks={() => {
                    void syncKiosksFromServer();
                  }}
                  pendingAttendantCalls={activeKiosk?.pendingAttendantCalls}
                  onAcceptAttendantCall={handleAcceptAttendantCall}
                  acceptingAttendantCallId={acceptingAttendantCallId}
                  inProgressAttendantCalls={activeKiosk?.inProgressAttendantCalls}
                  onCloseAttendantCall={handleCloseAttendantCall}
                  closingAttendantCallId={closingAttendantCallId}
                  attendantCallError={kioskAttendantCallError}
                  onClearAttendantCallError={() => setKioskAttendantCallError(null)}
                />
              </div>
            </div>
          </div>
        )}

        {/* ========================================================================= */}
        {/* MODO 4: PAINEL ADMINISTRATIVO DA PLATAFORMA (appPraiaPay_Admin)           */}
        {/* ========================================================================= */}
        {appMode === 'admin' && (
          <div className="w-full max-w-6xl px-3 sm:px-4">
            <AppPraiaPayAdmin
              onKiosksUpdated={() => {
                void syncKiosksFromServer();
              }}
            />
          </div>
        )}
      </div>

      {/* Universal Real Device Testing & QR Modal (iPhone + Android + App Selector) */}
      <DeviceTestModal
        isOpen={isTestModalOpen}
        onClose={() => setIsTestModalOpen(false)}
        initialPlatform={deviceMode}
        initialApp={appMode === 'admin' ? 'cliente' : appMode}
      />
    </div>
  );
}
