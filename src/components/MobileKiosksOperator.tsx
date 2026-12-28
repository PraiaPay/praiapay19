import React, { useState, useEffect, useRef } from 'react';
import {
  Lock,
  ShieldCheck,
  ArrowLeft,
  X,
  CheckCircle2,
  KeyRound,
  Eye,
  EyeOff,
  LogOut,
  AlertCircle,
  UserCheck,
  Store,
  Smartphone,
  BellRing,
} from 'lucide-react';
import {
  AttendantCallEntry,
  KioskProfile,
  MenuItem,
  DailyClosingRecord,
} from '../data/kiosksData';
import {
  operationsApiClient,
  OperatorSessionMeta,
  UpdateKioskProfilePayload,
} from '../services/operationsApiClient';

// Modular single-screen components
import { KioskDashboardScreen } from './kiosk/KioskDashboardScreen';
import { KioskComandasListScreen } from './kiosk/KioskComandasListScreen';
import { KioskComandaDetailsScreen } from './kiosk/KioskComandaDetailsScreen';
import { KioskPedidosScreen } from './kiosk/KioskPedidosScreen';
import { KioskFechamentosScreen } from './kiosk/KioskFechamentosScreen';
import { KioskConferenciaWizard } from './kiosk/KioskConferenciaWizard';
import { KioskComissoesDiarioScreen } from './kiosk/KioskComissoesDiarioScreen';
import { KioskConfiguracoesScreen } from './kiosk/KioskConfiguracoesScreen';
import { KioskMenuManagementScreen } from './KioskMenuManagementScreen';
import { KioskStaffManagementScreen } from './kiosk/KioskStaffManagementScreen';
import { KioskAttendantLoginModal } from './kiosk/KioskAttendantLoginModal';
import { KioskQrCodesManagementScreen } from './kiosk/KioskQrCodesManagementScreen';
import { KioskInProgressAttendantCallsCard } from './kiosk/KioskInProgressAttendantCallsCard';
import { KioskAtendimentoScreen } from './kiosk/KioskAtendimentoScreen';

export type KioskScreenState =
  | 'painel'
  | 'atendimento'
  | 'gerenciar_cardapio'
  | 'comandas'
  | 'detalhes_comanda'
  | 'pedidos'
  | 'fechamentos'
  | 'conferencia'
  | 'fechamento_diario'
  | 'configuracoes'
  | 'qr_codes'
  | 'auditoria'
  | 'staff_management';

export interface MobileKiosksOperatorProps {
  kiosks: KioskProfile[];
  activeKiosk: KioskProfile;
  onSelectKiosk: (kioskId: string) => void;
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
  onDeliverOrder: (orderId: string, verifiedCode?: string) => void;
  onToggleMenuStock?: (menuItemId: string) => void;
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
  onUpdateKiosk?: (updated: KioskProfile) => void;
  onSaveKioskProfile?: (
    kioskId: string,
    payload: UpdateKioskProfilePayload
  ) => Promise<{ success: boolean; kiosk?: KioskProfile; errorMessage?: string }>;
  onRegisterNewKiosk?: (newKiosk: KioskProfile) => void;
  onUpdateMenu?: (updatedMenu: MenuItem[]) => void;
  onUpdateTotalUmbrellas?: (total: number) => Promise<{ success: boolean; errorMessage?: string } | void> | void;
  initialScreen?: KioskScreenState;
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
  pendingAttendantCalls?: AttendantCallEntry[];
  onAcceptAttendantCall?: (callId: string) => Promise<boolean | void> | void;
  acceptingAttendantCallId?: string | null;
  inProgressAttendantCalls?: AttendantCallEntry[];
  onCloseAttendantCall?: (callId: string) => Promise<void> | void;
  closingAttendantCallId?: string | null;
  attendantCallError?: string | null;
  onClearAttendantCallError?: () => void;
  navigateToScreenRequest?: { screen: KioskScreenState; nonce: number } | null;
  onScreenChange?: (screen: KioskScreenState) => void;
}

export const MobileKiosksOperator: React.FC<MobileKiosksOperatorProps> = ({
  kiosks,
  activeKiosk,
  onSelectKiosk,
  onReleaseUmbrella,
  onTransferUmbrella,
  onAcceptOrder,
  onDenyOrder,
  onReadyOrder,
  onDeliverOrder,
  onToggleMenuStock = () => {},
  onAcceptBillClosing,
  onConfirmZeroConsumptionClosing,
  onFinalizeBillClosing,
  onToggleAttendantAvailability,
  onDailyClosing = () => {},
  onUpdateKiosk = () => {},
  onSaveKioskProfile,
  onRegisterNewKiosk,
  onUpdateMenu = () => {},
  onUpdateTotalUmbrellas,
  initialScreen,
  enforceOperatorAuth = false,
  onRefreshActiveKiosk,
  operatorKioskLoadError = null,
  operatorKioskLoaded = false,
  pendingAttendantCalls,
  onAcceptAttendantCall,
  acceptingAttendantCallId = null,
  inProgressAttendantCalls,
  onCloseAttendantCall,
  closingAttendantCallId = null,
  attendantCallError = null,
  onClearAttendantCallError,
  navigateToScreenRequest = null,
  onScreenChange,
}) => {
  const [currentScreen, setCurrentScreen] = useState<KioskScreenState>(
    initialScreen || 'painel'
  );
  const [screenHistory, setScreenHistory] = useState<KioskScreenState[]>([]);
  const lastHandledNavNonceRef = useRef<number | null>(null);

  useEffect(() => {
    if (initialScreen) {
      setCurrentScreen(initialScreen);
    }
  }, [initialScreen]);

  useEffect(() => {
    onScreenChange?.(currentScreen);
  }, [currentScreen, onScreenChange]);

  useEffect(() => {
    if (
      !navigateToScreenRequest ||
      navigateToScreenRequest.nonce === lastHandledNavNonceRef.current
    ) {
      return;
    }
    lastHandledNavNonceRef.current = navigateToScreenRequest.nonce;
    if (navigateToScreenRequest.screen === 'configuracoes') {
      void requestOpenSettings();
      return;
    }
    if (currentScreen !== navigateToScreenRequest.screen) {
      setScreenHistory((prev) => [...prev, currentScreen]);
      setCurrentScreen(navigateToScreenRequest.screen);
    }
  }, [navigateToScreenRequest, currentScreen]);

  const [selectedUmbrellaNumber, setSelectedUmbrellaNumber] = useState<number>(() => {
    const firstOccupied = (activeKiosk?.umbrellas ?? []).find((u) => u.status !== 'Livre');
    return firstOccupied ? firstOccupied.umbrellaNumber : 14;
  });
  const [closingSuccessFeedback, setClosingSuccessFeedback] = useState<string | null>(null);
  const [settingsAccessError, setSettingsAccessError] = useState<string | null>(null);
  const [isCheckingSettingsAccess, setIsCheckingSettingsAccess] = useState<boolean>(false);
  const [verifiedSettingsKioskId, setVerifiedSettingsKioskId] = useState<string | null>(null);
  const pendingOpenSettingsAfterOwnerLoginRef = useRef<boolean>(false);
  const [showAttendantLoginModal, setShowAttendantLoginModal] = useState<boolean>(false);
  const [loginModalInitialMode, setLoginModalInitialMode] = useState<'owner' | 'login' | 'pairing'>('login');

  const OWNER_ONLY_SETTINGS_MESSAGE = 'Acesso exclusivo ao proprietário do quiosque';

  // Estado de segurança sincronizado com operationsApiClient (troca obrigatória de senha, PIN e sessão expirada)
  const [sessionMeta, setSessionMeta] = useState<OperatorSessionMeta | null>(() =>
    operationsApiClient.getOperatorSessionMeta(activeKiosk.id)
  );
  const [currentAttendant, setCurrentAttendant] = useState<{ id: string; name: string; role: string } | null>(() => {
    const meta = operationsApiClient.getOperatorSessionMeta(activeKiosk.id);
    if (!meta) return null;
    return {
      id: meta.attendantId || meta.operatorId || 'op',
      name: meta.operatorName,
      role: meta.role,
    };
  });
  const [isSessionExpired, setIsSessionExpired] = useState<boolean>(() =>
    operationsApiClient.isOperatorSessionExpired(activeKiosk.id)
  );
  const [isRefreshingAfterLogin, setIsRefreshingAfterLogin] = useState<boolean>(false);
  const lastOperatorTokenByKioskRef = useRef<Map<string, string>>(new Map());
  const [localRefreshErrorByKiosk, setLocalRefreshErrorByKiosk] = useState<
    Record<string, string | null>
  >({});
  const [localLoadedKioskIds, setLocalLoadedKioskIds] = useState<Record<string, boolean>>({});

  // Estado da tela bloqueante de troca obrigatória da senha inicial do proprietário (nunca salvo em storage)
  const [currentPasswordInput, setCurrentPasswordInput] = useState<string>('');
  const [newPasswordInput, setNewPasswordInput] = useState<string>('');
  const [confirmPasswordInput, setConfirmPasswordInput] = useState<string>('');
  const [showPasswords, setShowPasswords] = useState<boolean>(false);
  const [passwordChangeLoading, setPasswordChangeLoading] = useState<boolean>(false);
  const [passwordChangeError, setPasswordChangeError] = useState<string | null>(null);

  // Estado de login direto do proprietário quando bloqueio de senha inicial foi detectado sem sessão ativa do proprietário
  const [gateOwnerUsername, setGateOwnerUsername] = useState<string>('');
  const [gateOwnerPassword, setGateOwnerPassword] = useState<string>('');
  const [gateOwnerLoading, setGateOwnerLoading] = useState<boolean>(false);
  const [gateOwnerError, setGateOwnerError] = useState<string | null>(null);

  // Estado da tela bloqueante de troca obrigatória do PIN inicial do gestor (nunca salvo em storage)
  const [currentPinInput, setCurrentPinInput] = useState<string>('');
  const [newPinInput, setNewPinInput] = useState<string>('');
  const [confirmPinInput, setConfirmPinInput] = useState<string>('');
  const [pinChangeLoading, setPinChangeLoading] = useState<boolean>(false);
  const [pinChangeError, setPinChangeError] = useState<string | null>(null);

  useEffect(() => {
    const meta = operationsApiClient.getOperatorSessionMeta(activeKiosk.id);
    setSessionMeta(meta);
    setIsSessionExpired(operationsApiClient.isOperatorSessionExpired(activeKiosk.id));
    if (meta) {
      setCurrentAttendant({
        id: meta.attendantId || meta.operatorId || 'op',
        name: meta.operatorName,
        role: meta.role,
      });
    } else {
      setCurrentAttendant(null);
    }

    const existingToken = operationsApiClient.getOperatorToken(activeKiosk.id);
    if (existingToken && !lastOperatorTokenByKioskRef.current.has(activeKiosk.id)) {
      lastOperatorTokenByKioskRef.current.set(activeKiosk.id, existingToken);
    }

    const unsubscribe = operationsApiClient.onSecurityStateChange((kioskId, updatedMeta) => {
      if (updatedMeta === null) {
        lastOperatorTokenByKioskRef.current.delete(kioskId);
        setLocalRefreshErrorByKiosk((prev) => {
          if (!(kioskId in prev)) return prev;
          const next = { ...prev };
          delete next[kioskId];
          return next;
        });
        setLocalLoadedKioskIds((prev) => {
          if (!(kioskId in prev)) return prev;
          const next = { ...prev };
          delete next[kioskId];
          return next;
        });
      } else {
        const currentToken = operationsApiClient.getOperatorToken(kioskId);
        const previousToken = lastOperatorTokenByKioskRef.current.get(kioskId);
        if (currentToken && currentToken !== previousToken) {
          lastOperatorTokenByKioskRef.current.set(kioskId, currentToken);
          setLocalRefreshErrorByKiosk((prev) => {
            if (!(kioskId in prev)) return prev;
            const next = { ...prev };
            delete next[kioskId];
            return next;
          });
          setLocalLoadedKioskIds((prev) => {
            if (!(kioskId in prev)) return prev;
            const next = { ...prev };
            delete next[kioskId];
            return next;
          });
        }
      }

      if (kioskId === activeKiosk.id) {
        setSessionMeta(updatedMeta);
        setIsSessionExpired(operationsApiClient.isOperatorSessionExpired(activeKiosk.id));
        if (updatedMeta) {
          setCurrentAttendant({
            id: updatedMeta.attendantId || updatedMeta.operatorId || 'op',
            name: updatedMeta.operatorName,
            role: updatedMeta.role,
          });
        } else {
          setCurrentAttendant(null);
        }
      }
    });

    if (operationsApiClient.getOperatorToken(activeKiosk.id) && !meta) {
      void operationsApiClient.getKiosk(activeKiosk.id);
    }

    setVerifiedSettingsKioskId(null);
    setSettingsAccessError(null);
    return unsubscribe;
  }, [activeKiosk.id]);

  // Verifica autorização no backend se o usuário chegar diretamente à tela 'configuracoes'
  useEffect(() => {
    if (currentScreen !== 'configuracoes') return;
    if (verifiedSettingsKioskId === activeKiosk.id) return;
    const token = operationsApiClient.getOperatorToken(activeKiosk.id);
    if (!token) return;

    let cancelled = false;
    void (async () => {
      setIsCheckingSettingsAccess(true);
      const res = await operationsApiClient.checkKioskSettingsAccess(activeKiosk.id);
      if (cancelled) return;
      setIsCheckingSettingsAccess(false);
      if (res.success && res.data?.authorized && res.data.role === 'proprietario' && res.data.kioskId === activeKiosk.id) {
        setVerifiedSettingsKioskId(activeKiosk.id);
        setSettingsAccessError(null);
      } else if (res.statusCode === 401) {
        setVerifiedSettingsKioskId(null);
        setIsSessionExpired(true);
      } else {
        setVerifiedSettingsKioskId(null);
        setSettingsAccessError(res.errorMessage || OWNER_ONLY_SETTINGS_MESSAGE);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [currentScreen, activeKiosk.id, verifiedSettingsKioskId, currentAttendant?.id, currentAttendant?.role]);

  const triggerImmediateKioskRefresh = async (targetKioskId?: string) => {
    const kId = (targetKioskId || activeKiosk.id || '').trim();
    if (!kId) return;
    setIsRefreshingAfterLogin(true);
    setLocalRefreshErrorByKiosk((prev) => (prev[kId] ? { ...prev, [kId]: null } : prev));
    try {
      if (onRefreshActiveKiosk) {
        const result = await onRefreshActiveKiosk(kId);
        if (
          result &&
          result.success === false &&
          !result.mustChangePassword &&
          !result.mustChangePin &&
          operationsApiClient.getOperatorToken(kId)
        ) {
          setLocalRefreshErrorByKiosk((prev) => ({
            ...prev,
            [kId]:
              result.errorMessage ||
              'Não foi possível carregar os dados do quiosque. Tente novamente.',
          }));
        }
      } else {
        const res = await operationsApiClient.getKiosk(kId);
        if (res.success && res.data) {
          onUpdateKiosk(res.data);
          if (Array.isArray(res.data.umbrellas)) {
            setLocalLoadedKioskIds((prev) => (prev[kId] ? prev : { ...prev, [kId]: true }));
          } else if (operationsApiClient.getOperatorToken(kId)) {
            setLocalRefreshErrorByKiosk((prev) => ({
              ...prev,
              [kId]:
                'Não foi possível confirmar os dados operacionais do quiosque com esta sessão. Tente novamente ou faça login novamente.',
            }));
          }
        } else if (
          operationsApiClient.getOperatorToken(kId) &&
          !res.mustChangePassword &&
          !res.mustChangePin
        ) {
          setLocalRefreshErrorByKiosk((prev) => ({
            ...prev,
            [kId]:
              res.errorMessage ||
              'Não foi possível carregar os dados do quiosque. Tente novamente.',
          }));
        }
      }
    } catch {
      if (operationsApiClient.getOperatorToken(kId)) {
        setLocalRefreshErrorByKiosk((prev) => ({
          ...prev,
          [kId]:
            'Falha de conexão ao carregar os dados do quiosque. Verifique sua internet e tente novamente.',
        }));
      }
    } finally {
      setIsRefreshingAfterLogin(false);
    }
  };

  const dailyClosing: DailyClosingRecord = activeKiosk.dailyClosing || {
    date: new Date().toLocaleDateString('pt-BR'),
    salesCount: 0,
    daySalesSubtotal: 0,
    dayTipsCollected: 0,
    commissionPercentage: activeKiosk.commissionPercentage || 2.0,
    commissionDue: 0,
    status: 'aberto',
    isAccessBlockedNextDay: false,
  };

  const requestOpenSettings = async (targetKioskIdOverride?: string) => {
    const targetKioskId = (targetKioskIdOverride || activeKiosk.id || '').trim();
    if (!targetKioskId) return;

    const token = operationsApiClient.getOperatorToken(targetKioskId);
    if (!token) {
      setVerifiedSettingsKioskId(null);
      setSettingsAccessError(OWNER_ONLY_SETTINGS_MESSAGE);
      pendingOpenSettingsAfterOwnerLoginRef.current = true;
      setLoginModalInitialMode('owner');
      setShowAttendantLoginModal(true);
      return;
    }

    setIsCheckingSettingsAccess(true);
    const res = await operationsApiClient.checkKioskSettingsAccess(targetKioskId);
    setIsCheckingSettingsAccess(false);

    if (
      res.success &&
      res.data?.authorized &&
      res.data.role === 'proprietario' &&
      res.data.kioskId === targetKioskId
    ) {
      setSettingsAccessError(null);
      setVerifiedSettingsKioskId(targetKioskId);
      setScreenHistory((prev) => (currentScreen === 'configuracoes' ? prev : [...prev, currentScreen]));
      setCurrentScreen('configuracoes');
      return;
    }

    setVerifiedSettingsKioskId(null);
    if (res.statusCode === 401) {
      setIsSessionExpired(true);
      setSettingsAccessError(OWNER_ONLY_SETTINGS_MESSAGE);
      return;
    }

    setSettingsAccessError(res.errorMessage || OWNER_ONLY_SETTINGS_MESSAGE);
  };

  const navigateTo = (screen: KioskScreenState) => {
    if (screen === 'configuracoes') {
      void requestOpenSettings();
      return;
    }
    setScreenHistory((prev) => [...prev, currentScreen]);
    setCurrentScreen(screen);
  };

  const goBack = () => {
    if (screenHistory.length > 0) {
      const prev = screenHistory[screenHistory.length - 1];
      setScreenHistory((h) => h.slice(0, -1));
      setCurrentScreen(prev);
    } else {
      setCurrentScreen('painel');
    }
  };

  const handleCompleteClosing = async (
    umbrellaNum: number,
    posDetails: {
      posAmountReceived: number;
      subtotal: number;
      posReconciled: boolean;
      paymentEntries?: Array<{ modality: 'credito' | 'debito' | 'pix' | 'dinheiro'; amount: number }>;
      paymentMethod?: 'credito' | 'debito' | 'pix' | 'dinheiro' | 'misto';
    }
  ): Promise<void> => {
    if (onFinalizeBillClosing) {
      await onFinalizeBillClosing(umbrellaNum, posDetails);
    }

    setClosingSuccessFeedback(
      `Comanda do Guarda-Sol #${umbrellaNum} encerrada com sucesso! Recebidos R$ ${posDetails.posAmountReceived
        .toFixed(2)
        .replace('.', ',')}. Mesa liberada.`
    );
    setTimeout(() => setClosingSuccessFeedback(null), 4000);
  };

  // =========================================================================
  // VALIDAÇÕES LOCAIS DE SENHA FORTE (ESPELHANDO POLÍTICA DO BACKEND)
  // =========================================================================
  const hasMinLen = newPasswordInput.length >= 10;
  const hasUpper = /[A-Z]/.test(newPasswordInput);
  const hasLower = /[a-z]/.test(newPasswordInput);
  const hasDigit = /[0-9]/.test(newPasswordInput);
  const hasSpecial = /[^A-Za-z0-9]/.test(newPasswordInput);
  const isDistinctPassword =
    Boolean(newPasswordInput) && newPasswordInput !== currentPasswordInput;
  const passwordsMatch =
    Boolean(newPasswordInput) && newPasswordInput === confirmPasswordInput;
  const canSubmitNewPassword =
    Boolean(currentPasswordInput) &&
    hasMinLen &&
    hasUpper &&
    hasLower &&
    hasDigit &&
    hasSpecial &&
    isDistinctPassword &&
    passwordsMatch &&
    !passwordChangeLoading;

  const handleGateOwnerLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!gateOwnerUsername.trim() || !gateOwnerPassword) {
      setGateOwnerError('Informe o usuário e a senha inicial do proprietário.');
      return;
    }
    setGateOwnerLoading(true);
    setGateOwnerError(null);

    const res = await operationsApiClient.loginOperator({
      username: gateOwnerUsername.trim(),
      password: gateOwnerPassword,
    });

    setGateOwnerPassword('');
    setGateOwnerLoading(false);

    if (!res.success || !res.data) {
      setGateOwnerError(res.errorMessage || 'Credenciais inválidas.');
      return;
    }

    if (res.data.kioskId && res.data.kioskId !== activeKiosk.id) {
      onSelectKiosk(res.data.kioskId);
    }
    if (!res.data.mustChangePassword && !res.data.mustChangePin) {
      await triggerImmediateKioskRefresh(res.data.kioskId || activeKiosk.id);
    }
  };

  const handleMandatoryPasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmitNewPassword) return;

    setPasswordChangeLoading(true);
    setPasswordChangeError(null);

    const res = await operationsApiClient.changeOperatorPassword({
      kioskId: activeKiosk.id,
      currentPassword: currentPasswordInput,
      newPassword: newPasswordInput,
    });

    setPasswordChangeLoading(false);

    if (!res.success) {
      setPasswordChangeError(res.errorMessage || 'Falha ao atualizar a senha.');
      return;
    }

    // Limpa imediatamente todas as senhas do estado em memória
    setCurrentPasswordInput('');
    setNewPasswordInput('');
    setConfirmPasswordInput('');
    setPasswordChangeError(null);

    setClosingSuccessFeedback(
      'Senha definitiva configurada com sucesso! Sessão segura atualizada.'
    );
    setTimeout(() => setClosingSuccessFeedback(null), 4000);
    await triggerImmediateKioskRefresh(activeKiosk.id);
  };

  const handleMandatoryPinSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanCurrent = currentPinInput.trim();
    const cleanNew = newPinInput.trim();
    const cleanConfirm = confirmPinInput.trim();

    if (!/^\d{4,6}$/.test(cleanCurrent) || !/^\d{4,6}$/.test(cleanNew)) {
      setPinChangeError('O PIN atual e o novo PIN devem conter de 4 a 6 dígitos numéricos.');
      return;
    }
    if (cleanCurrent === cleanNew) {
      setPinChangeError('O novo PIN não pode ser idêntico ao PIN inicial.');
      return;
    }
    if (cleanNew !== cleanConfirm) {
      setPinChangeError('A confirmação do novo PIN não confere.');
      return;
    }

    setPinChangeLoading(true);
    setPinChangeError(null);

    const deviceId =
      (typeof window !== 'undefined' && localStorage.getItem('praiapay_device_id')) ||
      'dev-kiosk-terminal';

    // Se o usuário estiver logado como proprietário (operator_account), autentica o gestor via PIN inicial,
    // executa a troca obrigatória e restaura o token do proprietário.
    const wasOwnerAccountSession = sessionMeta?.authType === 'operator_account';
    const savedOwnerToken = wasOwnerAccountSession
      ? operationsApiClient.getOperatorToken(activeKiosk.id)
      : null;
    const savedOwnerMeta = wasOwnerAccountSession ? sessionMeta : null;

    let targetAttendantId = sessionMeta?.attendantId;
    if (!targetAttendantId) {
      const pinLogin = await operationsApiClient.loginAttendantPin(
        activeKiosk.id,
        cleanCurrent,
        deviceId
      );
      if (!pinLogin.success || !pinLogin.data?.attendant?.id) {
        if (savedOwnerToken && savedOwnerMeta) {
          operationsApiClient.setOperatorToken(activeKiosk.id, savedOwnerToken);
          operationsApiClient.setOperatorSessionMeta(activeKiosk.id, savedOwnerMeta);
        }
        setPinChangeLoading(false);
        setPinChangeError(pinLogin.errorMessage || 'PIN inicial do gestor incorreto.');
        return;
      }
      targetAttendantId = pinLogin.data.attendant.id;
    }

    const changeRes = await operationsApiClient.changeAttendantPin(
      activeKiosk.id,
      targetAttendantId!,
      cleanCurrent,
      cleanNew
    );

    if (!changeRes.success) {
      if (savedOwnerToken && savedOwnerMeta) {
        operationsApiClient.setOperatorToken(activeKiosk.id, savedOwnerToken);
        operationsApiClient.setOperatorSessionMeta(activeKiosk.id, savedOwnerMeta);
      }
      setPinChangeLoading(false);
      setPinChangeError(changeRes.errorMessage || 'Não foi possível alterar o PIN.');
      return;
    }

    if (savedOwnerToken && savedOwnerMeta) {
      operationsApiClient.setOperatorToken(activeKiosk.id, savedOwnerToken);
      operationsApiClient.setOperatorSessionMeta(activeKiosk.id, {
        ...savedOwnerMeta,
        mustChangePin: false,
      });
    }

    setCurrentPinInput('');
    setNewPinInput('');
    setConfirmPinInput('');
    setPinChangeLoading(false);
    setPinChangeError(null);

    setClosingSuccessFeedback('PIN inicial de gerência alterado com sucesso! Quiosque liberado.');
    setTimeout(() => setClosingSuccessFeedback(null), 4000);
    await triggerImmediateKioskRefresh(activeKiosk.id);
  };

  // =========================================================================
  // 0A. TELA BLOQUEANTE DE TROCA OBRIGATÓRIA DA SENHA INICIAL DO PROPRIETÁRIO
  // =========================================================================
  const hasActiveOperatorToken = Boolean(operationsApiClient.getOperatorToken(activeKiosk.id));
  const isOwnerAuthenticatedForPasswordChange =
    hasActiveOperatorToken && sessionMeta?.authType === 'operator_account';

  if (sessionMeta?.mustChangePassword) {
    return (
      <div className="w-full h-full flex flex-col justify-between p-4 bg-slate-100 text-slate-950 select-none overflow-y-auto no-scrollbar">
        <div className="space-y-4 my-auto">
          <div className="flex items-center justify-between gap-2 border-b-2 border-slate-300 pb-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-10 h-10 rounded-2xl bg-amber-100 border-2 border-amber-400 text-amber-900 flex items-center justify-center shrink-0">
                <Lock className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <p className="text-xs font-black uppercase tracking-wide text-amber-900">
                  Primeiro Acesso Obrigatório
                </p>
                <h1 className="text-base font-black text-slate-950 break-words">
                  {activeKiosk.name}
                </h1>
              </div>
            </div>

            <button
              type="button"
              onClick={() => {
                setCurrentPasswordInput('');
                setNewPasswordInput('');
                setConfirmPasswordInput('');
                setGateOwnerPassword('');
                operationsApiClient.clearOperatorToken(activeKiosk.id);
              }}
              className="min-h-[44px] px-3 py-2 rounded-xl bg-white hover:bg-slate-200 border-2 border-slate-300 text-slate-900 text-xs font-black flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap"
            >
              <LogOut className="w-4 h-4" />
              <span>Sair</span>
            </button>
          </div>

          {isOwnerAuthenticatedForPasswordChange ? (
            <form onSubmit={handleMandatoryPasswordSubmit} className="space-y-3.5">
              <div className="p-3 rounded-2xl bg-amber-50 border-2 border-amber-400 text-xs sm:text-sm text-slate-950 font-semibold leading-relaxed">
                Olá, <strong>{sessionMeta.operatorName}</strong>. Por segurança, defina uma nova senha pessoal antes de liberar qualquer operação do quiosque ou acesso da equipe por PIN.
              </div>

              {passwordChangeError && (
                <div className="p-3 bg-rose-50 border-2 border-rose-400 rounded-xl flex items-start gap-2 text-rose-950 text-xs font-bold">
                  <AlertCircle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                  <span className="break-words">{passwordChangeError}</span>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-900 mb-1">
                  Senha Inicial Temporária
                </label>
                <div className="relative">
                  <input
                    type={showPasswords ? 'text' : 'password'}
                    required
                    autoComplete="current-password"
                    value={currentPasswordInput}
                    onChange={(e) => {
                      setCurrentPasswordInput(e.target.value);
                      setPasswordChangeError(null);
                    }}
                    placeholder="Informe a senha recebida na aprovação"
                    className="w-full min-h-[46px] bg-white border-2 border-slate-300 focus:border-amber-600 rounded-xl pl-3.5 pr-12 py-2.5 text-sm text-slate-950 font-semibold placeholder:text-slate-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPasswords((v) => !v)}
                    className="absolute right-1 top-1/2 -translate-y-1/2 w-11 h-11 rounded-lg text-slate-700 hover:text-slate-950 flex items-center justify-center cursor-pointer"
                    aria-label={showPasswords ? 'Ocultar senhas' : 'Mostrar senhas'}
                  >
                    {showPasswords ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-900 mb-1">
                  Nova Senha Definitiva
                </label>
                <input
                  type={showPasswords ? 'text' : 'password'}
                  required
                  autoComplete="new-password"
                  value={newPasswordInput}
                  onChange={(e) => {
                    setNewPasswordInput(e.target.value);
                    setPasswordChangeError(null);
                  }}
                  placeholder="Mínimo de 10 caracteres"
                  className="w-full min-h-[46px] bg-white border-2 border-slate-300 focus:border-amber-600 rounded-xl px-3.5 py-2.5 text-sm text-slate-950 font-semibold placeholder:text-slate-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-900 mb-1">
                  Confirmar Nova Senha
                </label>
                <input
                  type={showPasswords ? 'text' : 'password'}
                  required
                  autoComplete="new-password"
                  value={confirmPasswordInput}
                  onChange={(e) => {
                    setConfirmPasswordInput(e.target.value);
                    setPasswordChangeError(null);
                  }}
                  placeholder="Repita a nova senha"
                  className="w-full min-h-[46px] bg-white border-2 border-slate-300 focus:border-amber-600 rounded-xl px-3.5 py-2.5 text-sm text-slate-950 font-semibold placeholder:text-slate-500 focus:outline-none"
                />
              </div>

              {/* Checklist de Requisitos */}
              <div className="p-3 bg-white border-2 border-slate-300 rounded-xl grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-xs">
                <span className={hasMinLen ? 'text-emerald-800 font-bold' : 'text-slate-700 font-semibold'}>
                  {hasMinLen ? '✓' : '•'} Mínimo 10 caracteres
                </span>
                <span className={hasUpper && hasLower ? 'text-emerald-800 font-bold' : 'text-slate-700 font-semibold'}>
                  {hasUpper && hasLower ? '✓' : '•'} Maiúscula e minúscula
                </span>
                <span className={hasDigit ? 'text-emerald-800 font-bold' : 'text-slate-700 font-semibold'}>
                  {hasDigit ? '✓' : '•'} Pelo menos 1 número
                </span>
                <span className={hasSpecial ? 'text-emerald-800 font-bold' : 'text-slate-700 font-semibold'}>
                  {hasSpecial ? '✓' : '•'} Caractere especial
                </span>
                <span className={isDistinctPassword ? 'text-emerald-800 font-bold' : 'text-slate-700 font-semibold'}>
                  {isDistinctPassword ? '✓' : '•'} Diferente da atual
                </span>
                <span className={passwordsMatch ? 'text-emerald-800 font-bold' : 'text-slate-700 font-semibold'}>
                  {passwordsMatch ? '✓' : '•'} Confirmação idêntica
                </span>
              </div>

              <button
                type="submit"
                disabled={!canSubmitNewPassword}
                className="w-full min-h-[48px] py-3 px-4 rounded-xl bg-amber-500 hover:bg-amber-400 border-2 border-amber-600 disabled:bg-slate-200 disabled:text-slate-600 disabled:border-slate-300 disabled:cursor-not-allowed text-slate-950 font-black text-sm uppercase tracking-wider flex items-center justify-center gap-2 shadow-lg active:scale-[0.98] cursor-pointer whitespace-nowrap"
              >
                <ShieldCheck className="w-4 h-4 stroke-[2.5]" />
                <span>
                  {passwordChangeLoading ? 'Atualizando Senha...' : 'Salvar Nova Senha e Liberar'}
                </span>
              </button>
            </form>
          ) : (
            <form onSubmit={handleGateOwnerLogin} className="space-y-3.5">
              <div className="p-3 rounded-2xl bg-amber-50 border-2 border-amber-400 text-xs sm:text-sm text-slate-950 font-semibold leading-relaxed">
                Este quiosque aguarda a troca obrigatória da senha inicial do proprietário. Nenhum acesso operacional ou por PIN é permitido antes dessa ativação.
              </div>

              {gateOwnerError && (
                <div className="p-3 bg-rose-50 border-2 border-rose-400 rounded-xl flex items-start gap-2 text-rose-950 text-xs font-bold">
                  <AlertCircle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                  <span className="break-words">{gateOwnerError}</span>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-900 mb-1">
                  Usuário do Proprietário
                </label>
                <input
                  type="text"
                  required
                  autoComplete="username"
                  value={gateOwnerUsername}
                  onChange={(e) => {
                    setGateOwnerUsername(e.target.value);
                    setGateOwnerError(null);
                  }}
                  placeholder="Ex: gestor_kpraia123"
                  className="w-full min-h-[46px] bg-white border-2 border-slate-300 focus:border-amber-600 rounded-xl px-3.5 py-2.5 text-sm text-slate-950 font-semibold placeholder:text-slate-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-900 mb-1">
                  Senha Inicial Temporária
                </label>
                <input
                  type="password"
                  required
                  autoComplete="current-password"
                  value={gateOwnerPassword}
                  onChange={(e) => {
                    setGateOwnerPassword(e.target.value);
                    setGateOwnerError(null);
                  }}
                  placeholder="Informe a senha inicial"
                  className="w-full min-h-[46px] bg-white border-2 border-slate-300 focus:border-amber-600 rounded-xl px-3.5 py-2.5 text-sm text-slate-950 font-semibold placeholder:text-slate-500 focus:outline-none"
                />
              </div>

              <button
                type="submit"
                disabled={gateOwnerLoading || !gateOwnerUsername.trim() || !gateOwnerPassword}
                className="w-full min-h-[48px] py-3 px-4 rounded-xl bg-amber-500 hover:bg-amber-400 border-2 border-amber-600 disabled:bg-slate-200 disabled:text-slate-600 disabled:border-slate-300 disabled:cursor-not-allowed text-slate-950 font-black text-xs sm:text-sm uppercase tracking-wide flex items-center justify-center gap-2 shadow-lg active:scale-[0.98] cursor-pointer"
              >
                <UserCheck className="w-4 h-4 stroke-[2.5] shrink-0" />
                <span>
                  {gateOwnerLoading ? 'Autenticando...' : 'Autenticar Proprietário para Trocar Senha'}
                </span>
              </button>
            </form>
          )}
        </div>
      </div>
    );
  }

  // =========================================================================
  // 0B. TELA BLOQUEANTE DE TROCA OBRIGATÓRIA DO PIN INICIAL DE GERÊNCIA
  // =========================================================================
  if (sessionMeta?.mustChangePin) {
    return (
      <div className="w-full h-full flex flex-col justify-between p-4 bg-slate-100 text-slate-950 select-none overflow-y-auto no-scrollbar">
        <div className="space-y-4 my-auto">
          <div className="flex items-center justify-between gap-2 border-b-2 border-slate-300 pb-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-10 h-10 rounded-2xl bg-sky-100 border-2 border-sky-400 text-sky-900 flex items-center justify-center shrink-0">
                <KeyRound className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <p className="text-xs font-black uppercase tracking-wide text-sky-900">
                  Segurança da Gerência
                </p>
                <h1 className="text-base font-black text-slate-950 break-words">
                  Trocar PIN Inicial do Gestor
                </h1>
              </div>
            </div>

            <button
              type="button"
              onClick={() => {
                setCurrentPinInput('');
                setNewPinInput('');
                setConfirmPinInput('');
                operationsApiClient.clearOperatorToken(activeKiosk.id);
              }}
              className="min-h-[44px] px-3 py-2 rounded-xl bg-white hover:bg-slate-200 border-2 border-slate-300 text-slate-900 text-xs font-black flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap"
            >
              <LogOut className="w-4 h-4" />
              <span>Sair</span>
            </button>
          </div>

          <form onSubmit={handleMandatoryPinSubmit} className="space-y-3.5">
            <div className="p-3 rounded-2xl bg-sky-50 border-2 border-sky-400 text-xs sm:text-sm text-slate-950 font-semibold leading-relaxed">
              O PIN inicial de 6 dígitos gerado na aprovação precisa ser substituído por um novo PIN numérico (4 a 6 dígitos) para liberar as operações do quiosque.
            </div>

            {pinChangeError && (
              <div className="p-3 bg-rose-50 border-2 border-rose-400 rounded-xl flex items-start gap-2 text-rose-950 text-xs font-bold">
                <AlertCircle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                <span className="break-words">{pinChangeError}</span>
              </div>
            )}

            <div>
              <label className="block text-xs font-bold text-slate-900 mb-1">
                PIN Inicial / Atual (4 a 6 dígitos)
              </label>
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                required
                value={currentPinInput}
                onChange={(e) => {
                  setCurrentPinInput(e.target.value.replace(/\D/g, ''));
                  setPinChangeError(null);
                }}
                placeholder="Digite o PIN inicial"
                className="w-full min-h-[46px] bg-white border-2 border-slate-300 focus:border-sky-600 rounded-xl px-3.5 py-2.5 text-base font-mono tabular-nums tracking-widest text-slate-950 font-black placeholder:text-slate-500 placeholder:font-sans placeholder:tracking-normal placeholder:text-sm focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-900 mb-1">
                Novo PIN de Gerência (4 a 6 dígitos)
              </label>
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                required
                value={newPinInput}
                onChange={(e) => {
                  setNewPinInput(e.target.value.replace(/\D/g, ''));
                  setPinChangeError(null);
                }}
                placeholder="Novo PIN numérico"
                className="w-full min-h-[46px] bg-white border-2 border-slate-300 focus:border-sky-600 rounded-xl px-3.5 py-2.5 text-base font-mono tabular-nums tracking-widest text-slate-950 font-black placeholder:text-slate-500 placeholder:font-sans placeholder:tracking-normal placeholder:text-sm focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-900 mb-1">
                Confirmar Novo PIN
              </label>
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                required
                value={confirmPinInput}
                onChange={(e) => {
                  setConfirmPinInput(e.target.value.replace(/\D/g, ''));
                  setPinChangeError(null);
                }}
                placeholder="Repita o novo PIN"
                className="w-full min-h-[46px] bg-white border-2 border-slate-300 focus:border-sky-600 rounded-xl px-3.5 py-2.5 text-base font-mono tabular-nums tracking-widest text-slate-950 font-black placeholder:text-slate-500 placeholder:font-sans placeholder:tracking-normal placeholder:text-sm focus:outline-none"
              />
            </div>

            <button
              type="submit"
              disabled={
                pinChangeLoading ||
                currentPinInput.length < 4 ||
                newPinInput.length < 4 ||
                confirmPinInput.length < 4
              }
              className="w-full min-h-[48px] py-3 px-4 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:bg-slate-200 disabled:text-slate-600 disabled:border-2 disabled:border-slate-300 disabled:cursor-not-allowed text-white font-black text-sm uppercase tracking-wider flex items-center justify-center gap-2 shadow-lg active:scale-[0.98] cursor-pointer whitespace-nowrap"
            >
              <ShieldCheck className="w-4 h-4 stroke-[2.5]" />
              <span>{pinChangeLoading ? 'Atualizando PIN...' : 'Confirmar Novo PIN e Operar'}</span>
            </button>
          </form>
        </div>
      </div>
    );
  }

  const loginModalElement = showAttendantLoginModal ? (
    <KioskAttendantLoginModal
      kioskId={activeKiosk.id}
      kioskName={activeKiosk.name}
      initialMode={loginModalInitialMode}
      currentAttendant={currentAttendant}
      onLoginSuccess={(att) => {
        setCurrentAttendant(att);
        setShowAttendantLoginModal(false);
        setIsSessionExpired(false);
        if (!att.mustChangePin) {
          void triggerImmediateKioskRefresh(activeKiosk.id);
        }
      }}
      onOperatorAccountLoginSuccess={(session) => {
        const targetKiosk = session.kioskId || activeKiosk.id;
        if (session.kioskId && session.kioskId !== activeKiosk.id) {
          onSelectKiosk(session.kioskId);
        }
        setCurrentAttendant({
          id: session.operatorId || 'owner',
          name: session.name,
          role: session.role,
        });
        setShowAttendantLoginModal(false);
        setIsSessionExpired(false);
        setVerifiedSettingsKioskId(null);
        if (session.role === 'proprietario' && !session.mustChangePassword && !session.mustChangePin) {
          setSettingsAccessError(null);
          const shouldOpenSettings = pendingOpenSettingsAfterOwnerLoginRef.current;
          pendingOpenSettingsAfterOwnerLoginRef.current = false;
          void triggerImmediateKioskRefresh(targetKiosk);
          if (shouldOpenSettings) {
            void requestOpenSettings(targetKiosk);
          }
        } else {
          pendingOpenSettingsAfterOwnerLoginRef.current = false;
          if (!session.mustChangePassword && !session.mustChangePin) {
            void triggerImmediateKioskRefresh(targetKiosk);
          }
        }
      }}
      onLogout={async () => {
        await operationsApiClient.logoutAttendant(activeKiosk.id);
        setCurrentAttendant(null);
        setVerifiedSettingsKioskId(null);
        setSettingsAccessError(null);
        if (currentScreen === 'configuracoes') {
          setCurrentScreen('painel');
        }
      }}
      onClose={() => setShowAttendantLoginModal(false)}
    />
  ) : null;

  // =========================================================================
  // 0C. TELA DE SESSÃO EXPIRADA OU AUTENTICAÇÃO OBRIGATÓRIA DO OPERADOR
  // =========================================================================
  const hasFullUmbrellaList =
    Array.isArray(activeKiosk.umbrellas) &&
    activeKiosk.umbrellas.length > 0 &&
    (!activeKiosk.totalUmbrellas || activeKiosk.umbrellas.length >= activeKiosk.totalUmbrellas);

  const hasSanitizedOccupiedSummary =
    !hasFullUmbrellaList &&
    ((activeKiosk.occupiedUmbrellas ?? 0) > 0 || (activeKiosk.activeOrdersCount ?? 0) > 0);

  const shouldShowOperatorLoginGate =
    isSessionExpired ||
    (!hasActiveOperatorToken && (enforceOperatorAuth || hasSanitizedOccupiedSummary));

  if (shouldShowOperatorLoginGate) {
    return (
      <div
        data-testid="operator-auth-gate"
        className="w-full h-full flex flex-col justify-between p-4 bg-slate-100 text-slate-950 select-none overflow-y-auto no-scrollbar"
      >
        <div className="space-y-4 my-auto">
          <div className="flex items-center justify-between gap-2 border-b-2 border-slate-300 pb-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div
                className={`w-10 h-10 rounded-2xl border-2 flex items-center justify-center shrink-0 ${
                  isSessionExpired
                    ? 'bg-rose-100 border-rose-400 text-rose-800'
                    : 'bg-amber-100 border-amber-400 text-amber-900'
                }`}
              >
                <Lock className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <p
                  className={`text-xs font-black uppercase tracking-wide ${
                    isSessionExpired ? 'text-rose-800' : 'text-amber-900'
                  }`}
                >
                  {isSessionExpired ? 'Sessão Expirada · Login Necessário' : 'Acesso Restrito do Operador'}
                </p>
                <h1 className="text-base font-black text-slate-950 break-words">{activeKiosk.name}</h1>
                <p className="text-xs font-semibold text-slate-700 break-words">
                  {activeKiosk.beach} · {activeKiosk.city}
                </p>
              </div>
            </div>
          </div>

          {isSessionExpired ? (
            <div
              data-testid="operator-session-expired-notice"
              className="p-3.5 rounded-2xl bg-rose-50 border-2 border-rose-400 flex items-start gap-2.5 text-xs sm:text-sm text-slate-950 leading-relaxed"
            >
              <AlertCircle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-black text-rose-900">
                  Sessão expirada ou inválida. Faça login novamente.
                </p>
                <p className="font-medium text-slate-900">
                  Por segurança, os guarda-sóis, comandas e pedidos não são exibidos sem uma sessão de operador válida.
                </p>
              </div>
            </div>
          ) : (
            <div
              data-testid="operator-login-required-notice"
              className="p-3.5 rounded-2xl bg-sky-50 border-2 border-sky-400 flex items-start gap-2.5 text-xs sm:text-sm text-slate-950 leading-relaxed"
            >
              <ShieldCheck className="w-4 h-4 text-sky-800 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-black text-sky-950">Autenticação do operador necessária</p>
                <p className="font-medium text-slate-900">
                  Entre como proprietário ou com o PIN da equipe para carregar o status real dos guarda-sóis, comandas e pedidos.
                </p>
              </div>
            </div>
          )}

          {kiosks.length > 1 && (
            <div className="space-y-1">
              <label className="block text-xs font-bold text-slate-800 uppercase tracking-wider">
                Quiosque Selecionado
              </label>
              <select
                value={activeKiosk.id}
                onChange={(e) => onSelectKiosk(e.target.value)}
                className="w-full min-h-[44px] bg-white border-2 border-slate-300 rounded-xl px-3 py-2 text-sm font-bold text-slate-950 focus:outline-none focus:border-amber-600"
              >
                {kiosks.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.name} · {k.beach}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="p-3 rounded-2xl bg-white border-2 border-slate-300 flex items-center gap-2.5 text-xs sm:text-sm font-semibold text-slate-900">
            <Store className="w-4 h-4 text-amber-800 shrink-0" />
            <span>
              Os dados completos de guarda-sóis, comandas e cozinha serão carregados imediatamente após o login.
            </span>
          </div>

          <div className="space-y-2.5 pt-1">
            <button
              type="button"
              data-testid="operator-auth-owner-btn"
              onClick={() => {
                setLoginModalInitialMode('owner');
                setShowAttendantLoginModal(true);
              }}
              className="w-full min-h-[48px] py-3 px-4 rounded-xl bg-amber-500 hover:bg-amber-400 border-2 border-amber-600 text-slate-950 font-black text-sm uppercase tracking-wider flex items-center justify-center gap-2 shadow-lg active:scale-[0.98] cursor-pointer"
            >
              <UserCheck className="w-4 h-4 stroke-[2.5]" />
              <span>Entrar como Proprietário</span>
            </button>

            <button
              type="button"
              data-testid="operator-auth-pin-btn"
              onClick={() => {
                setLoginModalInitialMode('login');
                setShowAttendantLoginModal(true);
              }}
              className="w-full min-h-[46px] py-2.5 px-4 rounded-xl bg-white hover:bg-slate-200 border-2 border-slate-400 text-slate-950 font-bold text-sm flex items-center justify-center gap-2 active:scale-[0.98] cursor-pointer"
            >
              <KeyRound className="w-4 h-4 text-sky-800" />
              <span>Entrar com PIN da Equipe</span>
            </button>

            <button
              type="button"
              data-testid="operator-auth-pairing-btn"
              onClick={() => {
                setLoginModalInitialMode('pairing');
                setShowAttendantLoginModal(true);
              }}
              className="w-full min-h-[44px] py-2 px-4 rounded-xl bg-white hover:bg-slate-200 border-2 border-slate-300 text-slate-900 font-bold text-sm flex items-center justify-center gap-2 active:scale-[0.98] cursor-pointer"
            >
              <Smartphone className="w-4 h-4 text-amber-800" />
              <span>Parear este Celular</span>
            </button>
          </div>
        </div>

        {loginModalElement}
      </div>
    );
  }

  const effectiveRefreshError =
    operatorKioskLoadError || localRefreshErrorByKiosk[activeKiosk.id] || null;
  const hasLoadedAuthenticatedKiosk =
    Boolean(operatorKioskLoaded) || Boolean(localLoadedKioskIds[activeKiosk.id]);

  if (hasActiveOperatorToken && !isRefreshingAfterLogin && effectiveRefreshError) {
    return (
      <div
        data-testid="operator-kiosk-load-error"
        className="w-full h-full flex flex-col items-center justify-center p-6 bg-slate-100 text-slate-950 text-center space-y-4 select-none"
      >
        <div className="w-12 h-12 rounded-2xl bg-rose-100 border-2 border-rose-400 text-rose-800 flex items-center justify-center">
          <AlertCircle className="w-6 h-6" />
        </div>
        <div className="space-y-1 max-w-xs">
          <h2 className="text-base font-black text-slate-950">{activeKiosk.name}</h2>
          <p className="text-sm font-bold text-rose-900">
            Não foi possível abrir o painel do quiosque
          </p>
          <p className="text-xs sm:text-sm font-medium text-slate-800 leading-relaxed break-words">
            {effectiveRefreshError}
          </p>
        </div>
        <div className="w-full max-w-xs space-y-2.5">
          <button
            type="button"
            data-testid="operator-kiosk-retry-btn"
            onClick={() => void triggerImmediateKioskRefresh(activeKiosk.id)}
            className="w-full min-h-[46px] py-2.5 px-4 rounded-xl bg-amber-500 hover:bg-amber-400 border-2 border-amber-600 text-slate-950 font-black text-sm uppercase tracking-wide active:scale-[0.98] cursor-pointer"
          >
            Tentar novamente
          </button>
          <button
            type="button"
            data-testid="operator-kiosk-relogin-btn"
            onClick={() => {
              setLocalRefreshErrorByKiosk((prev) => ({ ...prev, [activeKiosk.id]: null }));
              operationsApiClient.clearOperatorToken(activeKiosk.id, { expired: false });
              setLoginModalInitialMode('owner');
              setShowAttendantLoginModal(true);
            }}
            className="w-full min-h-[44px] py-2 px-4 rounded-xl bg-white hover:bg-slate-200 border-2 border-slate-400 text-slate-950 font-bold text-sm active:scale-[0.98] cursor-pointer"
          >
            Entrar novamente
          </button>
        </div>
        {loginModalElement}
      </div>
    );
  }

  const shouldShowCheckingSessionLoader =
    hasActiveOperatorToken &&
    !effectiveRefreshError &&
    (isRefreshingAfterLogin ||
      (enforceOperatorAuth &&
        !hasLoadedAuthenticatedKiosk &&
        !hasFullUmbrellaList &&
        (activeKiosk.totalUmbrellas ?? 0) > 0));

  if (shouldShowCheckingSessionLoader) {
    return (
      <div
        data-testid="operator-kiosk-loading"
        className="w-full h-full flex flex-col items-center justify-center p-6 bg-slate-100 text-slate-950 text-center space-y-3 select-none"
      >
        <div className="w-12 h-12 rounded-2xl bg-amber-100 border-2 border-amber-400 text-amber-900 flex items-center justify-center animate-pulse">
          <Store className="w-6 h-6" />
        </div>
        <h2 className="text-base font-black text-slate-950">{activeKiosk.name}</h2>
        <p className="text-sm font-semibold text-slate-700 max-w-xs">
          Carregando guarda-sóis, comandas e pedidos do servidor...
        </p>
      </div>
    );
  }

  // =========================================================================
  // RENDERIZAÇÃO DE UMA TELA POR VEZ (SISTEMA DE NAVEGAÇÃO ENTRE ETAPAS)
  // =========================================================================
  const resolvedPendingAttendantCalls =
    pendingAttendantCalls ?? activeKiosk.pendingAttendantCalls ?? [];
  const resolvedInProgressAttendantCalls =
    inProgressAttendantCalls ?? activeKiosk.inProgressAttendantCalls ?? [];
  const isOperationalAttendantCallScreen =
    currentScreen === 'painel' ||
    currentScreen === 'comandas' ||
    currentScreen === 'detalhes_comanda' ||
    currentScreen === 'pedidos' ||
    currentScreen === 'fechamentos';
  const isOperatorAuthenticatedForCalls =
    !enforceOperatorAuth || (hasActiveOperatorToken && !isSessionExpired);
  const shouldRenderInProgressAttendantCalls =
    isOperatorAuthenticatedForCalls &&
    isOperationalAttendantCallScreen &&
    Boolean(onCloseAttendantCall) &&
    (resolvedInProgressAttendantCalls.length > 0 || Boolean(attendantCallError));
  const shouldRenderAtendimentoTopShortcut =
    isOperatorAuthenticatedForCalls &&
    currentScreen !== 'atendimento' &&
    currentScreen !== 'painel';

  return (
    <div className="w-full h-full flex flex-col justify-between overflow-hidden bg-slate-50 text-slate-900 select-none">
      {/* Alerta inline de acesso restrito às Configurações */}
      {settingsAccessError && (
        <div
          role="alert"
          data-testid="settings-access-denied-alert"
          className="px-3 pt-2 sm:px-4 shrink-0 bg-slate-50"
        >
          <div className="p-3 bg-rose-50 border-2 border-rose-400 rounded-xl shadow-xs text-xs text-rose-950 flex items-start justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              <Lock className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
              <div className="space-y-1.5 min-w-0">
                <p className="font-black text-rose-950">{settingsAccessError}</p>
                <button
                  type="button"
                  data-testid="settings-access-owner-login-btn"
                  onClick={() => {
                    pendingOpenSettingsAfterOwnerLoginRef.current = true;
                    setLoginModalInitialMode('owner');
                    setShowAttendantLoginModal(true);
                  }}
                  className="min-h-[36px] px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 border border-amber-700 text-slate-950 font-black text-xs cursor-pointer"
                >
                  Entrar como Proprietário
                </button>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSettingsAccessError(null)}
              className="p-1 text-rose-700 hover:text-rose-950 cursor-pointer shrink-0"
              aria-label="Fechar aviso"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Toast de Sucesso */}
      {closingSuccessFeedback && (
        <div className="absolute top-2 left-3 right-3 z-30 p-2.5 bg-emerald-600 text-white rounded-xl shadow-lg border border-emerald-400 text-xs font-bold flex items-center justify-between gap-2 animate-fade-in">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{closingSuccessFeedback}</span>
          </div>
          <button
            type="button"
            onClick={() => setClosingSuccessFeedback(null)}
            className="p-1 text-emerald-200 hover:text-white"
            aria-label="Fechar mensagem"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Barra persistente de acesso rápido ao módulo Atendimento em qualquer tela secundária */}
      {shouldRenderAtendimentoTopShortcut && (
        <div className="px-2.5 pt-2 sm:px-4 shrink-0 bg-slate-50">
          <button
            type="button"
            data-testid="kiosk-nav-atendimento-shortcut"
            onClick={() => navigateTo('atendimento')}
            className={`w-full min-h-[44px] px-3 py-2 rounded-xl border-2 text-xs sm:text-sm font-bold flex items-center justify-between gap-2 cursor-pointer transition-colors ${
              resolvedPendingAttendantCalls.length > 0
                ? 'bg-sky-50 border-sky-500 text-sky-950 hover:bg-sky-100'
                : 'bg-white border-slate-300 text-slate-900 hover:bg-slate-100'
            }`}
          >
            <span className="flex items-center gap-1.5 min-w-0 truncate">
              <BellRing className="w-4 h-4 text-sky-700 shrink-0" />
              <span>Atendimento</span>
            </span>
            <span className="text-xs font-mono tabular-nums font-black text-slate-800 shrink-0">
              {resolvedPendingAttendantCalls.length} pend. · {resolvedInProgressAttendantCalls.length} em atend.
            </span>
          </button>
        </div>
      )}

      {/* Atendimentos em Andamento (Visível em Painel, Comandas, Detalhes, Pedidos e Fechamentos) */}
      {shouldRenderInProgressAttendantCalls && onCloseAttendantCall && (
        <div className="px-2.5 pt-2.5 sm:px-4 sm:pt-3 shrink-0 bg-slate-50">
          <KioskInProgressAttendantCallsCard
            calls={resolvedInProgressAttendantCalls}
            currentAttendantId={currentAttendant?.id || null}
            currentRole={currentAttendant?.role || null}
            closingCallId={closingAttendantCallId}
            errorMessage={attendantCallError}
            onCloseCall={(callId) => void onCloseAttendantCall(callId)}
            onDismissError={onClearAttendantCallError}
          />
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-hidden w-full">
        {/* 1. TELA: PAINEL INICIAL (DASHBOARD) */}
        {currentScreen === 'painel' && (
          <KioskDashboardScreen
            activeKiosk={activeKiosk}
            onNavigate={(screen) => navigateTo(screen as KioskScreenState)}
            onSelectUmbrella={(num) => {
              setSelectedUmbrellaNumber(num);
              navigateTo('detalhes_comanda');
            }}
            operatorName={currentAttendant?.name || null}
            pendingAttendantCallsCount={resolvedPendingAttendantCalls.length}
            inProgressAttendantCallsCount={resolvedInProgressAttendantCalls.length}
            onOpenAccessModal={() => {
              setLoginModalInitialMode(sessionMeta ? 'login' : 'owner');
              setShowAttendantLoginModal(true);
            }}
          />
        )}

        {/* 1B. TELA INDEPENDENTE: MÓDULO DE ATENDIMENTO */}
        {currentScreen === 'atendimento' && (
          <KioskAtendimentoScreen
            activeKiosk={activeKiosk}
            pendingCalls={resolvedPendingAttendantCalls}
            inProgressCalls={resolvedInProgressAttendantCalls}
            currentAttendantId={currentAttendant?.id || null}
            currentRole={currentAttendant?.role || null}
            acceptingCallId={acceptingAttendantCallId}
            closingCallId={closingAttendantCallId}
            attendantCallError={attendantCallError}
            onAcceptCall={(callId) => {
              if (onAcceptAttendantCall) {
                void onAcceptAttendantCall(callId);
              }
            }}
            onCloseCall={(callId) => {
              if (onCloseAttendantCall) {
                void onCloseAttendantCall(callId);
              }
            }}
            onDismissError={onClearAttendantCallError}
            onBack={goBack}
            onRefresh={() => {
              void triggerImmediateKioskRefresh(activeKiosk.id);
            }}
          />
        )}

      {/* 2. TELA: COMANDAS ABERTAS */}
      {currentScreen === 'comandas' && (
        <KioskComandasListScreen
          activeKiosk={activeKiosk}
          onBack={goBack}
          onSelectUmbrellaDetails={(num) => {
            setSelectedUmbrellaNumber(num);
            navigateTo('detalhes_comanda');
          }}
        />
      )}

      {/* 3. TELA: DETALHES DA COMANDA */}
      {currentScreen === 'detalhes_comanda' && (
        <KioskComandaDetailsScreen
          umbrellaNumber={selectedUmbrellaNumber}
          activeKiosk={activeKiosk}
          onBack={goBack}
          onStartConferencia={(num) => {
            setSelectedUmbrellaNumber(num);
            navigateTo('conferencia');
          }}
          onAcceptClosing={(num, attendantId) => {
            if (onAcceptBillClosing) {
              onAcceptBillClosing(num, attendantId);
            }
          }}
          onReleaseUmbrella={onReleaseUmbrella}
          onTransferUmbrella={onTransferUmbrella}
          onUmbrellaTransferred={(newUmbrellaNumber) => {
            setSelectedUmbrellaNumber(newUmbrellaNumber);
          }}
        />
      )}

      {/* 4. TELA: PEDIDOS DA COZINHA */}
      {currentScreen === 'pedidos' && (
        <KioskPedidosScreen
          activeKiosk={activeKiosk}
          onBack={goBack}
          onAcceptOrder={onAcceptOrder}
          onDenyOrder={onDenyOrder}
          onReadyOrder={onReadyOrder}
          onDeliverOrder={onDeliverOrder}
        />
      )}

      {/* 5. TELA: SOLICITAÇÕES DE FECHAMENTO */}
      {currentScreen === 'fechamentos' && (
        <KioskFechamentosScreen
          activeKiosk={activeKiosk}
          onBack={goBack}
          onAcceptClosing={(num, attendantId) => {
            if (onAcceptBillClosing) {
              onAcceptBillClosing(num, attendantId);
            }
          }}
          onConfirmZeroConsumptionClosing={(num, attendantId) => {
            if (onConfirmZeroConsumptionClosing) {
              onConfirmZeroConsumptionClosing(num, attendantId);
            }
          }}
          onStartConferencia={(num) => {
            setSelectedUmbrellaNumber(num);
            navigateTo('conferencia');
          }}
        />
      )}

      {/* 6 & 7. TELA: CONFERÊNCIA DE PAGAMENTO */}
      {currentScreen === 'conferencia' && (
        <KioskConferenciaWizard
          umbrellaNumber={selectedUmbrellaNumber}
          activeKiosk={activeKiosk}
          onCancel={goBack}
          onComplete={handleCompleteClosing}
        />
      )}

      {/* 8. TELA: COMISSÕES E FECHAMENTO DIÁRIO */}
      {currentScreen === 'fechamento_diario' && (
        <KioskComissoesDiarioScreen
          activeKiosk={activeKiosk}
          onBack={goBack}
          onDailyClosing={onDailyClosing}
          onOpenAuditReport={() => navigateTo('auditoria')}
        />
      )}

      {/* 9. TELA: CONFIGURAÇÕES (EXCLUSIVO PROPRIETÁRIO AUTENTICADO NO BACKEND) */}
      {currentScreen === 'configuracoes' && (() => {
        const isClientSessionOwner =
          Boolean(sessionMeta) &&
          sessionMeta?.role === 'proprietario' &&
          sessionMeta?.kioskId === activeKiosk.id;
        const isBackendVerifiedOwner =
          isClientSessionOwner && verifiedSettingsKioskId === activeKiosk.id;

        if (!isBackendVerifiedOwner) {
          return (
            <div
              data-testid="settings-owner-only-guard"
              role="alert"
              className="w-full h-full flex flex-col items-center justify-center p-6 bg-slate-50 text-slate-950 text-center space-y-4 select-none"
            >
              <div className="w-12 h-12 rounded-2xl bg-rose-100 border-2 border-rose-400 text-rose-800 flex items-center justify-center">
                <Lock className="w-6 h-6" />
              </div>
              <div className="space-y-1 max-w-xs">
                <h2 className="text-base font-black text-slate-950">
                  {isCheckingSettingsAccess
                    ? 'Verificando permissão do proprietário...'
                    : OWNER_ONLY_SETTINGS_MESSAGE}
                </h2>
                <p className="text-xs font-semibold text-slate-700">
                  {isCheckingSettingsAccess
                    ? 'Validando sessão no servidor.'
                    : 'Somente o proprietário autenticado deste quiosque pode acessar as configurações.'}
                </p>
              </div>
              {!isCheckingSettingsAccess && (
                <div className="flex flex-col gap-2 w-full max-w-xs">
                  <button
                    type="button"
                    data-testid="settings-guard-owner-login-btn"
                    onClick={() => {
                      pendingOpenSettingsAfterOwnerLoginRef.current = true;
                      setLoginModalInitialMode('owner');
                      setShowAttendantLoginModal(true);
                    }}
                    className="min-h-[44px] w-full px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 border-2 border-amber-600 text-slate-950 text-xs font-black cursor-pointer"
                  >
                    Entrar como Proprietário
                  </button>
                  <button
                    type="button"
                    onClick={goBack}
                    className="min-h-[44px] w-full px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer"
                  >
                    Voltar ao Painel
                  </button>
                </div>
              )}
            </div>
          );
        }

        return (
          <KioskConfiguracoesScreen
            kiosks={kiosks}
            activeKiosk={activeKiosk}
            currentRole={sessionMeta?.role || null}
            onBack={goBack}
            onSelectKiosk={onSelectKiosk}
            onUpdateKiosk={onUpdateKiosk}
            onSaveKioskProfile={onSaveKioskProfile}
            onRegisterNewKiosk={onRegisterNewKiosk}
            onUpdateMenu={onUpdateMenu}
            onUpdateTotalUmbrellas={onUpdateTotalUmbrellas}
            onToggleMenuStock={onToggleMenuStock}
            onToggleAttendantAvailability={(attId) =>
              onToggleAttendantAvailability?.(activeKiosk.id, attId)
            }
            onSelectUmbrella={(num) => {
              setSelectedUmbrellaNumber(num);
              navigateTo('detalhes_comanda');
            }}
            onOpenAccessModal={() => {
              setLoginModalInitialMode('owner');
              setShowAttendantLoginModal(true);
            }}
          />
        );
      })()}

      {/* 9B. TELA: GERENCIAMENTO DE QR CODES */}
      {currentScreen === 'qr_codes' && (
        <div className="w-full h-full flex flex-col justify-between overflow-hidden bg-slate-50">
          <div className="p-3 bg-white border-b border-slate-200 flex items-center justify-between shrink-0">
            <button
              type="button"
              onClick={goBack}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 active:scale-95 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Painel</span>
            </button>
            <span className="text-xs font-black text-slate-900">QR Codes dos Guarda-Sóis</span>
            <div className="w-12" />
          </div>
          <div className="flex-1 overflow-y-auto no-scrollbar p-3">
            <KioskQrCodesManagementScreen
              activeKiosk={activeKiosk}
              onUpdateKiosk={onUpdateKiosk}
              onOpenAccessModal={() => {
                setLoginModalInitialMode(sessionMeta ? 'login' : 'owner');
                setShowAttendantLoginModal(true);
              }}
            />
          </div>
        </div>
      )}

      {/* 11. TELA: GERENCIAR CARDÁPIO */}
      {currentScreen === 'gerenciar_cardapio' && (
        <div className="w-full h-full flex flex-col justify-between overflow-hidden bg-slate-50">
          <div className="p-3 bg-white border-b border-slate-200 flex items-center justify-between shrink-0">
            <button
              type="button"
              onClick={goBack}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 active:scale-95 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Painel</span>
            </button>
            <span className="text-xs font-black text-slate-900">Gerenciar Cardápio</span>
            <div className="w-12" />
          </div>
          <div className="flex-1 overflow-y-auto no-scrollbar p-3">
            <KioskMenuManagementScreen
              activeKiosk={activeKiosk}
              onUpdateMenu={onUpdateMenu}
              onToggleStock={onToggleMenuStock}
            />
          </div>
        </div>
      )}

      {/* 11. TELA: RESUMO CONTÁBIL & REGRA DA COMISSÃO */}
      {currentScreen === 'auditoria' && (
        <div className="w-full h-full flex flex-col justify-between p-3 sm:p-4 bg-slate-100 text-slate-950 overflow-hidden select-none">
          <div className="shrink-0 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={goBack}
                className="min-h-[44px] flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white hover:bg-slate-200 border-2 border-slate-300 text-sm font-bold text-slate-900 cursor-pointer"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>Voltar</span>
              </button>
              <span className="text-sm font-black text-sky-900">Resumo Contábil do Dia</span>
              <div className="w-12" />
            </div>
            <p className="text-xs font-semibold text-slate-700">
              Valores apurados no banco de dados e base de cálculo fixa de 2%
            </p>
          </div>

          <div className="flex-1 my-3 overflow-y-auto no-scrollbar space-y-3 text-sm">
            <div className="p-3.5 bg-white border-2 border-slate-300 rounded-2xl space-y-2.5 shadow-xs">
              <span className="text-xs text-slate-800 font-black uppercase tracking-wide block">
                Apuração Persistida ({dailyClosing.displayDate || dailyClosing.date}):
              </span>
              <div className="flex justify-between items-center gap-2">
                <span className="text-slate-700 font-semibold">Comandas Concluídas:</span>
                <span className="font-mono tabular-nums font-black text-slate-950">
                  {dailyClosing.salesCount ?? 0}
                </span>
              </div>
              <div className="flex justify-between items-center gap-2">
                <span className="text-slate-700 font-semibold">Subtotal de Produtos:</span>
                <span className="font-mono tabular-nums font-black text-slate-950">
                  R$ {dailyClosing.daySalesSubtotal.toFixed(2).replace('.', ',')}
                </span>
              </div>
              <div className="flex justify-between items-center gap-2">
                <span className="text-slate-700 font-semibold">Gorjetas 10% (Isentas):</span>
                <span className="font-mono tabular-nums font-bold text-slate-800">
                  R$ {dailyClosing.dayTipsCollected.toFixed(2).replace('.', ',')}
                </span>
              </div>
              <div className="flex justify-between items-center gap-2">
                <span className="text-slate-700 font-semibold">Comissão PraiaPay ({dailyClosing.commissionPercentage.toFixed(1)}%):</span>
                <span className="font-mono tabular-nums font-black text-emerald-800">
                  R$ {dailyClosing.commissionDue.toFixed(2).replace('.', ',')}
                </span>
              </div>
              <div className="flex justify-between items-center gap-2">
                <span className="text-slate-700 font-semibold">Situação do Caixa:</span>
                <span className="font-mono tabular-nums font-black text-sky-900 uppercase">
                  {dailyClosing.status === 'fechado' ? 'Fechado' : 'Aberto'}
                </span>
              </div>
            </div>

            <div className="p-3.5 bg-amber-50 rounded-2xl border-2 border-amber-400 space-y-1.5 text-xs">
              <span className="text-amber-950 font-black flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-amber-800 shrink-0" />
                Regra Legal do Contrato:
              </span>
              <p className="text-slate-900 font-medium text-xs leading-relaxed">
                A maquininha utilizada na areia pertence ao quiosque. A comissão de 2% do aplicativo incide exclusivamente sobre o total de produtos consumidos, sendo a taxa de serviço (10%) repassada 100% aos garçons, sem qualquer retenção.
              </p>
            </div>
          </div>

          <div className="shrink-0 pt-2 border-t-2 border-slate-300">
            <button
              type="button"
              onClick={goBack}
              className="w-full min-h-[48px] py-2.5 px-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-sm font-black flex items-center justify-center gap-1 cursor-pointer"
            >
              <span>Concluir</span>
            </button>
          </div>
        </div>
      )}

      {/* 12. TELA: MÓDULO DE ATENDENTES & ATRIBUIÇÕES */}
      {currentScreen === 'staff_management' && (
        <div className="w-full h-full flex flex-col justify-between overflow-hidden bg-slate-100">
          <div className="p-3 bg-white border-b-2 border-slate-300 flex items-center justify-between shrink-0">
            <button
              type="button"
              onClick={goBack}
              className="min-h-[44px] flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 border-2 border-slate-300 text-sm font-bold text-slate-900 active:scale-95 cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Painel</span>
            </button>
            <span className="text-sm font-black text-slate-950">Equipe & Guarda-Sóis</span>
            <div className="w-12" />
          </div>
          <div className="flex-1 overflow-y-auto">
            <KioskStaffManagementScreen
              activeKiosk={activeKiosk}
              currentAttendant={currentAttendant}
              onRefresh={() => {
                void triggerImmediateKioskRefresh(activeKiosk.id);
              }}
            />
          </div>
        </div>
      )}

      {/* Modal Integrado: Proprietário (Usuário/Senha), Equipe (PIN) e Pareamento */}
      </div>
      {loginModalElement}
    </div>
  );
};
