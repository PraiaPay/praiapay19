import React, { useState, useEffect, useRef } from 'react';
import {
  QrCode,
  ShieldCheck,
  MapPin,
  CheckCircle2,
  Clock,
  Lock,
  ArrowRight,
  Camera,
  Compass,
  Phone,
  KeyRound,
  ShieldAlert,
  AlertTriangle,
  Smartphone,
  Users,
  Sparkles,
  Percent,
  Check,
  X,
  FileText,
  Shield,
  UtensilsCrossed,
  CheckSquare,
  Square,
  Navigation,
  ChevronRight,
  RotateCcw,
  Mail,
  Store,
  Building2,
  RefreshCw,
  AlertCircle,
  Search,
  Loader2,
} from 'lucide-react';
import { KioskProfile, UmbrellaSession } from '../data/kiosksData';
import { ContactVerificationModal } from './ContactVerificationModal';
import { VerificationProofToken } from '../services/contactVerification';
import { getDisplayableComandaPin } from '../utils/clientOrderSelectors';
import { verificationApiClient } from '../services/contactVerification/apiClient';
import { operationsApiClient } from '../services/operationsApiClient';
import { areJsonValuesEqual } from '../utils/clientSyncStability';

interface MobileUmbrellaCheckInProps {
  kiosk: KioskProfile;
  kiosks?: KioskProfile[];
  onSelectKiosk?: (kioskId: string) => void;
  activeUmbrella: UmbrellaSession;
  validatedQrLock?: {
    token?: string;
    kioskId: string;
    kioskName: string;
    umbrellaId: string;
    umbrellaNumber: number;
    qrVersion: number;
    umbrellaStatus?: 'Livre' | 'Ocupado';
  } | null;
  currentDeviceId?: string;
  onUpdateUmbrella: (updated: UmbrellaSession) => void;
  onConfirmByKiosk: (umbrellaNumber: number) => void;
  onNavigateToMenu: () => void;
  onSwitchDevice?: (deviceId: string) => void;
  initialStep?: CheckInStep;
  initialShowPhoneVerificationError?: boolean;
  isRegistrationConfirmedByBackend?: boolean;
}

export type CheckInStep = 'welcome' | 'scanning' | 'registration' | 'active_comanda';

/**
 * Só marca o guarda-sol selecionado como ocupado localmente quando o backend
 * confirmar explicitamente `reasonCode === 'UMBRELLA_OCCUPIED'`.
 * Erros `409` de outra natureza (ex.: `ACTIVE_COMANDA_LOCKED`) nunca devem
 * marcar um guarda-sol livre como ocupado nem disparar bloqueio antifraude falso.
 */
export function shouldMarkUmbrellaOccupiedFromCheckInError(res: {
  statusCode?: number;
  reasonCode?: string;
}): boolean {
  return res.statusCode === 409 && res.reasonCode === 'UMBRELLA_OCCUPIED';
}

export const MobileUmbrellaCheckIn: React.FC<MobileUmbrellaCheckInProps> = ({
  kiosk,
  kiosks = [],
  onSelectKiosk,
  activeUmbrella,
  validatedQrLock = null,
  currentDeviceId = 'dev_primary_titular',
  onUpdateUmbrella,
  onConfirmByKiosk,
  onNavigateToMenu,
  onSwitchDevice,
  initialStep = 'welcome',
  initialShowPhoneVerificationError = false,
  isRegistrationConfirmedByBackend,
}) => {
  const isQrLocked = Boolean(validatedQrLock);
  const isDevEnvironment = process.env.NODE_ENV !== 'production';
  const isBackendConfirmed =
    typeof isRegistrationConfirmedByBackend === 'boolean' ? isRegistrationConfirmedByBackend : true;

  const ACTIVE_UMBRELLA_LOCK_MESSAGE =
    'Seu guarda-sol já está vinculado. Para mudar de lugar, solicite ajuda ao atendente.';

  const isActiveComandaLocked = Boolean(
    isBackendConfirmed &&
      activeUmbrella.status !== 'Livre' &&
      activeUmbrella.billClosing?.status !== 'cobrado_concluido' &&
      (!activeUmbrella.registeredDeviceId || activeUmbrella.registeredDeviceId === currentDeviceId)
  );

  // Step navigation: starts on 'active_comanda' when already locked to an active session
  const [currentStep, setCurrentStep] = useState<CheckInStep>(() =>
    isActiveComandaLocked ? 'active_comanda' : initialStep
  );

  // Terms of Use mandatory acceptance (already satisfied on active locked sessions)
  const [termsAccepted, setTermsAccepted] = useState(() => isActiveComandaLocked);
  const [termsError, setTermsError] = useState(false);
  const [isTermsModalOpen, setIsTermsModalOpen] = useState(false);

  // Simulation Modal State (Local Dev / Homologação)
  const [isSimulateModalOpen, setIsSimulateModalOpen] = useState(false);
  const [registeredKiosks, setRegisteredKiosks] = useState<KioskProfile[]>([]);
  const [isLoadingKiosks, setIsLoadingKiosks] = useState(false);
  const [selectedKioskForSim, setSelectedKioskForSim] = useState<KioskProfile | null>(null);
  const [selectedUmbrellaNumForSim, setSelectedUmbrellaNumForSim] = useState<number>(1);
  const [simError, setSimError] = useState<string | null>(null);

  // Form & Session state
  const [selectedUmbrellaNum, setSelectedUmbrellaNum] = useState(
    validatedQrLock?.umbrellaNumber || activeUmbrella.umbrellaNumber || kiosk.umbrellas?.[0]?.umbrellaNumber || 1
  );

  useEffect(() => {
    if (isActiveComandaLocked && activeUmbrella.umbrellaNumber) {
      setSelectedUmbrellaNum(activeUmbrella.umbrellaNumber);
      setTermsAccepted(true);
      setTermsError(false);
      setIsRecoveryMode(false);
      setIsSimulateModalOpen(false);
      setCurrentStep('active_comanda');
      return;
    }
    if (validatedQrLock?.umbrellaNumber && !isActiveComandaLocked) {
      setSelectedUmbrellaNum(validatedQrLock.umbrellaNumber);
      setCurrentStep((prev) => (prev === 'scanning' ? 'registration' : prev));
    }
  }, [validatedQrLock?.token, validatedQrLock?.umbrellaNumber, isActiveComandaLocked, activeUmbrella.umbrellaNumber]);
  const [customerName, setCustomerName] = useState(activeUmbrella.customerName || '');
  const [customerPhone, setCustomerPhone] = useState(
    activeUmbrella.customerPhone || ''
  );
  const [customerEmail, setCustomerEmail] = useState(activeUmbrella.customerEmail || '');
  
  const [phoneProofToken, setPhoneProofToken] = useState<VerificationProofToken | undefined>(
    activeUmbrella.customerPhoneVerificationProof
  );
  const [emailProofToken, setEmailProofToken] = useState<VerificationProofToken | undefined>(
    activeUmbrella.customerEmailVerificationProof
  );

  // Estados de verificação blindados: iniciam SEMPRE como false (não verificado)
  // O cliente NUNCA presume verificação a partir do localStorage sem validação criptográfica do backend
  const [isPhoneVerified, setIsPhoneVerified] = useState<boolean>(false);
  const [isEmailVerified, setIsEmailVerified] = useState<boolean>(false);

  const freshlyVerifiedProofSigRef = useRef<string | null>(null);
  const [checkInError, setCheckInError] = useState<string | null>(null);

  // Validação assíncrona contra o servidor backend (anti-tampering de localStorage e fail-secure se offline)
  useEffect(() => {
    let cancelled = false;
    const umbrellaId = (selectedUmbrellaNum || activeUmbrella.umbrellaNumber || 1).toString();
    if (phoneProofToken) {
      if (
        phoneProofToken.serverSignature &&
        phoneProofToken.serverSignature === freshlyVerifiedProofSigRef.current &&
        phoneProofToken.targetId === umbrellaId
      ) {
        setIsPhoneVerified(true);
        setShowPhoneVerificationError(false);
        return () => {
          cancelled = true;
        };
      }
      verificationApiClient
        .validateServerToken(phoneProofToken, 'cliente', umbrellaId)
        .then((res) => {
          if (cancelled) return;
          if (!res.isValid) {
            setIsPhoneVerified(false);
            setPhoneProofToken(undefined);
            freshlyVerifiedProofSigRef.current = null;
          } else {
            setIsPhoneVerified(true);
            setShowPhoneVerificationError(false);
          }
        })
        .catch(() => {
          if (cancelled) return;
          // Servidor offline ou indisponível: falha segura (NUNCA considerar verificado por padrão)
          setIsPhoneVerified(false);
          setPhoneProofToken(undefined);
          freshlyVerifiedProofSigRef.current = null;
        });
    } else {
      setIsPhoneVerified(false);
    }
    return () => {
      cancelled = true;
    };
  }, [phoneProofToken, selectedUmbrellaNum, activeUmbrella.umbrellaNumber]);

  useEffect(() => {
    const umbrellaId = (selectedUmbrellaNum || activeUmbrella.umbrellaNumber || 1).toString();
    if (emailProofToken) {
      verificationApiClient
        .validateServerToken(emailProofToken, 'cliente', umbrellaId)
        .then((res) => {
          if (!res.isValid) {
            setIsEmailVerified(false);
            setEmailProofToken(undefined);
          } else {
            setIsEmailVerified(true);
          }
        })
        .catch(() => {
          // Servidor offline ou indisponível: falha segura (NUNCA considerar verificado por padrão)
          setIsEmailVerified(false);
          setEmailProofToken(undefined);
        });
    } else {
      setIsEmailVerified(false);
    }
  }, [emailProofToken, selectedUmbrellaNum, activeUmbrella.umbrellaNumber]);

  const [isVerificationModalOpen, setIsVerificationModalOpen] = useState(false);
  const [modalVerificationType, setModalVerificationType] = useState<'phone' | 'email'>('phone');
  const [locationEnabled, setLocationEnabled] = useState(activeUmbrella.locationEnabled);
   const [isScanning, setIsScanning] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [showPhoneVerificationError, setShowPhoneVerificationError] = useState<boolean>(
    initialShowPhoneVerificationError
  );
  const [isSubmittingCheckIn, setIsSubmittingCheckIn] = useState(false);
  const [isRecoveryMode, setIsRecoveryMode] = useState(false);
  const [confirmedCheckInUmbrellaNum, setConfirmedCheckInUmbrellaNum] = useState<number | null>(null);

  const [limitMode] = useState<'total' | 'per_person'>('total');
  const [spendingLimit] = useState<number>(0);
  const [limitPeopleCount] = useState<number>(activeUmbrella.peopleCount || 4);

  // Disponibilidade real em tempo real vinda do backend (LGPD compliant: apenas umbrellaNumber e status)
  const [umbrellaAvailability, setUmbrellaAvailability] = useState<Record<number, 'Livre' | 'Ocupado'>>({});
  const [simKioskAvailability, setSimKioskAvailability] = useState<Record<number, 'Livre' | 'Ocupado'>>({});
  const [liveTotalUmbrellas, setLiveTotalUmbrellas] = useState<number | null>(null);

  // Consulta periódica da disponibilidade real de guarda-sóis no quiosque ativo
  // Pausa quando a aba está oculta ou quando a comanda já está vinculada/travada
  useEffect(() => {
    if (!kiosk?.id || isActiveComandaLocked) return;
    let isMounted = true;

    const fetchAvailability = async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      try {
        const res = await operationsApiClient.getUmbrellaAvailability(kiosk.id);
        if (isMounted && res.success && res.data) {
          const map: Record<number, 'Livre' | 'Ocupado'> = {};
          for (const item of res.data.availability) {
            map[item.umbrellaNumber] = item.status;
          }
          setUmbrellaAvailability((prev) => (areJsonValuesEqual(prev, map) ? prev : map));
          if (typeof res.data.totalUmbrellas === 'number' && res.data.totalUmbrellas > 0) {
            const nextTotal = res.data.totalUmbrellas;
            setLiveTotalUmbrellas((prev) => (prev === nextTotal ? prev : nextTotal));
          }
        }
      } catch {
        // Falha transitória não bloqueia a aplicação
      }
    };

    void fetchAvailability();
    const interval = setInterval(fetchAvailability, 2500);
    return () => {
      isMounted = false;
      clearInterval(interval);
    };
  }, [kiosk?.id, isActiveComandaLocked]);

  // Consulta disponibilidade para quiosque selecionado no modal de simulação
  useEffect(() => {
    if (!selectedKioskForSim?.id) return;
    let isMounted = true;

    const fetchSimAvailability = async () => {
      try {
        const res = await operationsApiClient.getUmbrellaAvailability(selectedKioskForSim.id);
        if (isMounted && res.success && res.data) {
          const map: Record<number, 'Livre' | 'Ocupado'> = {};
          for (const item of res.data.availability) {
            map[item.umbrellaNumber] = item.status;
          }
          setSimKioskAvailability(map);
        }
      } catch {
        // Ignora erro transitório
      }
    };

    fetchSimAvailability();
  }, [selectedKioskForSim?.id]);

  // Capacidade total real cadastrada no quiosque (prioriza dado do quiosque/backend)
  const effectiveTotalUmbrellas =
    liveTotalUmbrellas ||
    (typeof kiosk.totalUmbrellas === 'number' && kiosk.totalUmbrellas > 0 ? kiosk.totalUmbrellas : null) ||
    (Array.isArray(kiosk.umbrellas) && kiosk.umbrellas.length > 0 ? kiosk.umbrellas.length : null);

  const isKioskDataUnavailable = effectiveTotalUmbrellas === null || effectiveTotalUmbrellas <= 0;

  // Numeração válida se estiver entre 1 e effectiveTotalUmbrellas
  const isUmbrellaValidInKiosk = !isKioskDataUnavailable && selectedUmbrellaNum >= 1 && selectedUmbrellaNum <= effectiveTotalUmbrellas;

  const targetUmbrella: UmbrellaSession =
    (kiosk.umbrellas ?? []).find((u) => u.umbrellaNumber === selectedUmbrellaNum) ||
    (activeUmbrella.umbrellaNumber === selectedUmbrellaNum
      ? activeUmbrella
      : {
          umbrellaNumber: selectedUmbrellaNum,
          qrCodeHash: '',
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
          registeredDeviceId: undefined,
        });

  // O guarda-sol está livre somente se:
  // 1. targetUmbrella não estiver ocupado localmente
  // 2. A disponibilidade real do backend indicar 'Livre' (ou não ocupado)
  const polledAvailabilityStatus = umbrellaAvailability[selectedUmbrellaNum];
  const isBackendOccupied =
    polledAvailabilityStatus !== undefined
      ? polledAvailabilityStatus === 'Ocupado'
      : Boolean(isQrLocked && validatedQrLock?.umbrellaStatus === 'Ocupado');
  const isLocalOccupied = targetUmbrella.status !== 'Livre';
  const isUmbrellaLivre = !isBackendOccupied && !isLocalOccupied;

  // Rule 6: Current device is the registered owner
  const isLocallyConfirmedOwner =
    confirmedCheckInUmbrellaNum !== null &&
    confirmedCheckInUmbrellaNum === selectedUmbrellaNum;
  const isOwnedByCurrentDevice =
    isLocallyConfirmedOwner ||
    (isBackendConfirmed &&
      (Boolean(
        activeUmbrella.umbrellaNumber === selectedUmbrellaNum &&
          activeUmbrella.status !== 'Livre' &&
          (!activeUmbrella.registeredDeviceId || activeUmbrella.registeredDeviceId === currentDeviceId)
      ) ||
        Boolean(
          !isUmbrellaLivre &&
            targetUmbrella.registeredDeviceId &&
            targetUmbrella.registeredDeviceId === currentDeviceId
        )));

  // Rule 6: Umbrella is locked to another device
  // Ocupado se o backend marcar como ocupado (e não for comanda ativa deste dispositivo)
  // OU se localmente o targetUmbrella tiver status diferente de Livre e pertence a outro device
  const isOccupiedByAnotherDevice = Boolean(
    isBackendOccupied && !isOwnedByCurrentDevice
  ) || Boolean(
    !isUmbrellaLivre &&
      targetUmbrella.registeredDeviceId &&
      targetUmbrella.registeredDeviceId !== currentDeviceId
  );

  const handlePhoneChange = (val: string) => {
    const digits = val.replace(/\D/g, '').slice(0, 11);
    let formatted = digits;
    if (digits.length > 2) {
      formatted = `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
    }
    if (digits.length > 7) {
      formatted = `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
    }
    // Ao alterar o número, invalida a verificação prévia e descarta a prova anterior por segurança
    if (formatted !== customerPhone) {
      freshlyVerifiedProofSigRef.current = null;
      setIsPhoneVerified(false);
      setPhoneProofToken(undefined);
      setShowPhoneVerificationError(false);
      setCheckInError(null);
    }
    setCustomerPhone(formatted);
  };

  const handleToggleLocation = () => {
    const next = !locationEnabled;
    setLocationEnabled(next);
    onUpdateUmbrella({
      ...activeUmbrella,
      locationEnabled: next,
      coordinates: next
        ? '-22.9866° S, -43.2046° W (Precisão de 4m na areia)'
        : 'Localização desativada pelo utilizador',
    });
  };

  // Abertura da Modal de Simulação de Leitura de QR Code (Dev Local / Homologação)
  const handleOpenSimulateModal = async () => {
    if (isActiveComandaLocked) {
      setToastMessage(ACTIVE_UMBRELLA_LOCK_MESSAGE);
      setCurrentStep('active_comanda');
      return;
    }
    if (!termsAccepted) {
      setTermsError(true);
      return;
    }
    setTermsError(false);
    setIsSimulateModalOpen(true);
    setIsLoadingKiosks(true);
    setSimError(null);

    try {
      const res = await operationsApiClient.getKiosks();
      if (res.success && res.data) {
        setRegisteredKiosks(res.data);
        if (res.data.length > 0) {
          setSelectedKioskForSim(res.data[0]);
          setSelectedUmbrellaNumForSim(1);
        } else {
          setSelectedKioskForSim(null);
        }
      } else {
        setRegisteredKiosks([]);
        setSimError(res.errorMessage || 'Falha ao consultar quiosques.');
      }
    } catch {
      setRegisteredKiosks([]);
      setSimError('Erro ao comunicar com o servidor backend.');
    } finally {
      setIsLoadingKiosks(false);
    }
  };

  // Executa o mesmo fluxo de leitura do QR Code usando dados reais do quiosque consultado no SQLite
  const handleConfirmSimulatedQr = async (targetKioskId: string, umbrellaNum: number) => {
    if (isActiveComandaLocked) {
      setSimError(ACTIVE_UMBRELLA_LOCK_MESSAGE);
      setToastMessage(ACTIVE_UMBRELLA_LOCK_MESSAGE);
      setIsSimulateModalOpen(false);
      setCurrentStep('active_comanda');
      return;
    }
    setIsLoadingKiosks(true);
    try {
      // Carrega perfil completo do quiosque no backend
      const res = await operationsApiClient.getKiosk(targetKioskId);
      let targetKiosk = kiosk;
      if (res.success && res.data) {
        targetKiosk = res.data;
      }

      // Sincroniza quiosque ativo no App principal
      if (onSelectKiosk) {
        onSelectKiosk(targetKioskId);
      }

      setIsSimulateModalOpen(false);
      setSelectedUmbrellaNum(umbrellaNum);

      const existing = (targetKiosk.umbrellas ?? []).find((u) => u.umbrellaNumber === umbrellaNum);
      if (existing) {
        onUpdateUmbrella(existing);
        setCustomerName(existing.customerName || '');
        if (existing.customerPhone) setCustomerPhone(existing.customerPhone);
        if (existing.customerPhoneVerificationProof) {
          const proof = existing.customerPhoneVerificationProof;
          const umbrellaStr = umbrellaNum.toString();
          setIsPhoneVerified(false);
          setPhoneProofToken(proof);
          verificationApiClient
            .validateServerToken(proof, 'cliente', umbrellaStr)
            .then((vRes) => {
              if (vRes.isValid) {
                setIsPhoneVerified(true);
              } else {
                setIsPhoneVerified(false);
                setPhoneProofToken(undefined);
              }
            })
            .catch(() => {
              setIsPhoneVerified(false);
              setPhoneProofToken(undefined);
            });
        } else {
          setIsPhoneVerified(false);
          setPhoneProofToken(undefined);
        }
      }

      // Avança exatamente para a tela de cadastro do cliente (Passo 3)
      setIsRecoveryMode(false);
      setShowPhoneVerificationError(false);
      setCurrentStep('registration');
      setToastMessage(`QR Code lido (Simulação): Guarda-Sol #${umbrellaNum} reconhecido para o ${targetKiosk.name}.`);
    } catch {
      setSimError('Falha ao processar leitura simulada no backend.');
    } finally {
      setIsLoadingKiosks(false);
    }
  };

  // Step 1 -> Step 2 (ou direto ao Passo 3 se QR Code já validado e bloqueado)
  const handleStartQrScan = () => {
    if (isActiveComandaLocked) {
      if (isQrLocked && validatedQrLock && validatedQrLock.umbrellaNumber === activeUmbrella.umbrellaNumber) {
        setSelectedUmbrellaNum(validatedQrLock.umbrellaNumber);
        setCurrentStep('active_comanda');
        return;
      }
      setToastMessage(ACTIVE_UMBRELLA_LOCK_MESSAGE);
      setCurrentStep('active_comanda');
      return;
    }
    if (!termsAccepted) {
      setTermsError(true);
      return;
    }
    setTermsError(false);
    setShowPhoneVerificationError(false);
    if (isQrLocked && validatedQrLock) {
      setSelectedUmbrellaNum(validatedQrLock.umbrellaNumber);
      setCurrentStep('registration');
      return;
    }
    setCurrentStep('scanning');
  };

  // Step 2 -> Step 3: Scan umbrella QR code
  const handleSimulateScan = (num: number) => {
    if (isActiveComandaLocked) {
      setToastMessage(ACTIVE_UMBRELLA_LOCK_MESSAGE);
      setCurrentStep('active_comanda');
      return;
    }
    setIsScanning(true);
    setTimeout(() => {
      setIsScanning(false);
      setSelectedUmbrellaNum(num);
      const existing = (kiosk.umbrellas ?? []).find((u) => u.umbrellaNumber === num);
      if (existing) {
        onUpdateUmbrella(existing);
        setCustomerName(existing.customerName || '');
        if (existing.customerPhone) setCustomerPhone(existing.customerPhone);
        if (existing.customerPhoneVerificationProof) {
          const proof = existing.customerPhoneVerificationProof;
          const umbrellaStr = num.toString();
          setIsPhoneVerified(false);
          setPhoneProofToken(proof);
          verificationApiClient
            .validateServerToken(proof, 'cliente', umbrellaStr)
            .then((res) => {
              if (res.isValid) {
                setIsPhoneVerified(true);
              } else {
                setIsPhoneVerified(false);
                setPhoneProofToken(undefined);
              }
            })
            .catch(() => {
              setIsPhoneVerified(false);
              setPhoneProofToken(undefined);
            });
        } else {
          setIsPhoneVerified(false);
          setPhoneProofToken(undefined);
        }
      }
      // Advance to registration step, displaying kiosk name and umbrella detected
      setIsRecoveryMode(false);
      setShowPhoneVerificationError(false);
      setCurrentStep('registration');
      setToastMessage(`QR Code lido: Guarda-Sol #${num} reconhecido para o ${kiosk.name}.`);
    }, 400);
  };

  // Step 3: Submit customer registration
  const performCheckInAndOpenComanda = async (overrides?: {
    phoneVerified?: boolean;
    phoneVal?: string;
    phoneProof?: VerificationProofToken;
    emailVerified?: boolean;
    emailVal?: string;
    emailProof?: VerificationProofToken;
  }) => {
    if (isSubmittingCheckIn) return;

    const isPhoneOk = overrides?.phoneVerified ?? isPhoneVerified;
    const isEmailOk = overrides?.emailVerified ?? isEmailVerified;
    const finalPhone = (overrides?.phoneVal ?? customerPhone).trim();
    const finalEmail = (overrides?.emailVal ?? customerEmail).trim();
    const finalPhoneProof = overrides?.phoneProof ?? phoneProofToken;
    const finalEmailProof = overrides?.emailProof ?? emailProofToken;

    if (!isRecoveryMode && (!customerName.trim() || customerName.trim().length < 2)) {
      setToastMessage('Nome completo do responsável é obrigatório (mínimo 2 caracteres).');
      return;
    }

    // REGRA DE VERIFICAÇÃO: Exigir que o telefone esteja verificado pelo botão "Verificar (SMS/WhatsApp)"
    if (!isPhoneOk) {
      setShowPhoneVerificationError(true);
      setToastMessage('É obrigatório verificar a titularidade do WhatsApp por código de confirmação antes de abrir a comanda.');
      return;
    }

    setCheckInError(null);
    setIsSubmittingCheckIn(true);

    try {
      const checkInPayload = {
        kioskId: kiosk.id,
        umbrellaNumber: selectedUmbrellaNum,
        qrToken: validatedQrLock?.token,
        customerName: customerName.trim() || 'Cliente',
        customerPhone: finalPhone,
        peopleCount: limitPeopleCount,
        limitMode,
        spendingLimit,
        customerPhoneProof: finalPhoneProof,
        customerEmail: finalEmail || undefined,
        customerEmailProof: isEmailOk ? finalEmailProof : undefined,
        registeredDeviceId: currentDeviceId,
        registeredDeviceLabel:
          currentDeviceId === 'dev_primary_titular'
            ? 'Celular Titular (Cadastrado)'
            : 'Aparelho Cadastrado',
      };

      const res = await operationsApiClient.checkinComanda(checkInPayload);

      if (!res.success || !res.data) {
        if (shouldMarkUmbrellaOccupiedFromCheckInError(res)) {
          setUmbrellaAvailability((prev) => ({ ...prev, [selectedUmbrellaNum]: 'Ocupado' }));
          setIsRecoveryMode(false);
        }
        const errorMsg = res.errorMessage || 'Erro ao abrir comanda no servidor. Tente novamente.';
        setCheckInError(errorMsg);
        setToastMessage(errorMsg);
        setIsSubmittingCheckIn(false);
        return;
      }

      const confirmedData = res.data;
      const wasResumed = Boolean(confirmedData.resumed);
      const confirmedUmbrella: UmbrellaSession = {
        ...targetUmbrella,
        ...confirmedData,
        umbrellaId: confirmedData.umbrellaId || validatedQrLock?.umbrellaId || targetUmbrella.umbrellaId,
        qrVersion: confirmedData.qrVersion || validatedQrLock?.qrVersion || targetUmbrella.qrVersion,
        umbrellaNumber: confirmedData.umbrellaNumber || selectedUmbrellaNum,
        customerName: confirmedData.customerName || customerName.trim(),
        customerPhone: confirmedData.customerPhone || finalPhone,
        customerPhoneVerified: true,
        customerPhoneVerificationStatus: 'verificado',
        customerPhoneVerificationProof: finalPhoneProof,
        customerEmail: finalEmail || undefined,
        customerEmailVerified: isEmailOk,
        customerEmailVerificationStatus: isEmailOk
          ? 'verificado'
          : finalEmail
          ? 'pendente'
          : 'nao_informado',
        customerEmailVerificationProof: isEmailOk ? finalEmailProof : undefined,
        securityCode:
          confirmedData.securityCode ||
          (wasResumed && isOwnedByCurrentDevice ? targetUmbrella.securityCode : '') ||
          '',
        registeredDeviceId: confirmedData.registeredDeviceId || currentDeviceId,
        registeredDeviceLabel:
          confirmedData.registeredDeviceLabel ||
          (currentDeviceId === 'dev_primary_titular'
            ? 'Celular Titular (Cadastrado)'
            : 'Aparelho Cadastrado'),
        locationEnabled,
        status: confirmedData.status || 'Confirmado pelo Quiosque',
        checkInTime: confirmedData.checkInTime || new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }),
      };

      setConfirmedCheckInUmbrellaNum(confirmedUmbrella.umbrellaNumber);
      setIsRecoveryMode(false);
      onUpdateUmbrella({
        ...confirmedUmbrella,
        ...(wasResumed ? { resumed: true } : {}),
      } as UmbrellaSession);
      setToastMessage(
        wasResumed
          ? `Comanda retomada com sucesso! Seus pedidos e consumo do Guarda-Sol #${confirmedUmbrella.umbrellaNumber} no ${kiosk.name} foram restaurados.`
          : `Comanda aberta com sucesso! Guarda-Sol #${confirmedUmbrella.umbrellaNumber} vinculado ao ${kiosk.name}. Seu PIN de acesso é gerado aleatoriamente pelo PraiaPay.`
      );
      setCurrentStep('active_comanda');
      onNavigateToMenu();
    } catch (err: any) {
      const errorMsg = err?.message || 'Falha de comunicação ao abrir comanda. Verifique a conexão.';
      setCheckInError(errorMsg);
      setToastMessage(errorMsg);
    } finally {
      setIsSubmittingCheckIn(false);
    }
  };

  // Step 3: Submit customer registration
  const handleSaveAndSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void performCheckInAndOpenComanda();
  };

  return (
    <div className="space-y-4 pb-20">
      {/* Toast Notification */}
      {toastMessage && (
        <div className="p-3 bg-sky-50 border-2 border-sky-300 text-sky-950 rounded-xl text-xs font-semibold flex items-center justify-between gap-2 shadow-xs">
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-sky-700 shrink-0" />
            <span className="break-words">{toastMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setToastMessage(null)}
            className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-xl text-slate-800 hover:bg-sky-100 text-lg font-bold shrink-0 flex items-center justify-center cursor-pointer"
            aria-label="Fechar"
          >
            ×
          </button>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TELA 1: APRESENTAÇÃO DO APLICATIVO (WELCOME SCREEN SIMPLIFICADA PARA PRAIA) */}
      {/* ========================================================================= */}
      {currentStep === 'welcome' && !isActiveComandaLocked && (
        <div className="space-y-4 animate-fade-in pt-2">
          {/* Hero Card de Alto Contraste para o Sol */}
          <div className="bg-white rounded-3xl p-6 border-2 border-slate-300 shadow-sm text-center space-y-3">
            <div className="w-16 h-16 rounded-3xl bg-sky-600 text-white flex items-center justify-center shadow-lg shadow-sky-500/20 mx-auto">
              <QrCode className="w-8 h-8" />
            </div>

            <div>
              <h1 className="text-xl font-black text-slate-950 tracking-tight">
                PraiaPay
              </h1>
              <p className="text-sm text-slate-700 font-semibold mt-1">
                Peça direto da sua cadeira de praia
              </p>
            </div>

            {/* Aceite Rápido dos Termos de Uso */}
            <div className={`p-3 rounded-2xl border-2 transition-all text-left flex items-center gap-3 ${
              termsError ? 'border-red-500 bg-red-50' : 'border-slate-300 bg-slate-50'
            }`}>
              <button
                type="button"
                onClick={() => {
                  const next = !termsAccepted;
                  setTermsAccepted(next);
                  if (next) setTermsError(false);
                }}
                className="w-11 h-11 min-w-[44px] min-h-[44px] -m-1.5 rounded-xl flex items-center justify-center shrink-0 cursor-pointer"
                aria-label="Aceitar termos de uso"
              >
                <span
                  className={`w-6 h-6 rounded-lg border-2 flex items-center justify-center transition-all ${
                    termsAccepted
                      ? 'bg-sky-700 border-sky-700 text-white shadow-xs'
                      : 'bg-white border-slate-400 text-transparent'
                  }`}
                >
                  <Check className="w-4 h-4 stroke-[3]" />
                </span>
              </button>

              <label
                onClick={() => {
                  const next = !termsAccepted;
                  setTermsAccepted(next);
                  if (next) setTermsError(false);
                }}
                className="text-xs font-bold text-slate-900 cursor-pointer select-none leading-snug"
              >
                Concordo com os <button type="button" onClick={(e) => { e.stopPropagation(); setIsTermsModalOpen(true); }} className="text-sky-800 underline font-black py-1 cursor-pointer">Termos de Uso</button>
              </label>
            </div>

            {termsError && (
              <p className="text-xs font-bold text-red-700 text-left flex items-center gap-1.5 px-1">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>Marque a caixa acima para prosseguir</span>
              </p>
            )}

            {isQrLocked && validatedQrLock && (
              <div
                data-testid="qr-locked-context-badge"
                className="p-3 rounded-2xl bg-emerald-50 border-2 border-emerald-300 text-emerald-950 text-xs font-bold flex items-center justify-center gap-2"
              >
                <Lock className="w-4 h-4 text-emerald-800 shrink-0" />
                <span>
                  {validatedQrLock.kioskName} · Guarda-Sol #{validatedQrLock.umbrellaNumber} (Validado via QR)
                </span>
              </div>
            )}

            {isQrLocked && validatedQrLock && isOccupiedByAnotherDevice && !isOwnedByCurrentDevice ? (
              <div
                data-testid="qr-occupied-block-banner"
                className="p-4 rounded-2xl bg-red-50 border-2 border-red-400 text-left space-y-3 mt-2"
              >
                <div className="flex items-center gap-2 text-red-950 font-extrabold text-xs uppercase tracking-wide">
                  <ShieldAlert className="w-4 h-4 text-red-700 shrink-0" />
                  <span>Guarda-Sol #{validatedQrLock.umbrellaNumber} Ocupado</span>
                </div>
                <p className="text-xs font-medium text-red-900 leading-snug">
                  O <strong>Guarda-Sol #{validatedQrLock.umbrellaNumber}</strong> do <strong>{validatedQrLock.kioskName}</strong> já possui uma comanda aberta em outro celular. Não é possível abrir comanda duplicada neste guarda-sol.
                </p>
                <button
                  type="button"
                  data-testid="qr-occupied-recover-button"
                  onClick={() => {
                    if (!termsAccepted) {
                      setTermsError(true);
                      return;
                    }
                    setTermsError(false);
                    setSelectedUmbrellaNum(validatedQrLock.umbrellaNumber);
                    setIsRecoveryMode(true);
                    setShowPhoneVerificationError(false);
                    setCurrentStep('registration');
                  }}
                  className="w-full min-h-[44px] py-2.5 px-3 bg-white hover:bg-red-100 text-red-950 border-2 border-red-300 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-colors cursor-pointer"
                >
                  <Smartphone className="w-4 h-4 text-red-700 shrink-0" />
                  <span>Já tenho comanda aqui · Recuperar via WhatsApp</span>
                </button>
              </div>
            ) : (
              /* Botão Principal Gigante de Alto Contraste */
              <button
                type="button"
                onClick={handleStartQrScan}
                className="w-full min-h-[58px] rounded-2xl bg-slate-900 hover:bg-slate-800 active:scale-[0.98] text-white text-base font-bold flex items-center justify-center gap-3 shadow-md transition-all mt-2 cursor-pointer"
              >
                <Camera className="w-6 h-6 text-sky-300" />
                <span>
                  {isQrLocked && validatedQrLock
                    ? `Abrir Comanda · Guarda-Sol #${validatedQrLock.umbrellaNumber}`
                    : 'Ler QR Code do Guarda-Sol'}
                </span>
                <ArrowRight className="w-5 h-5 ml-1 text-slate-200" />
              </button>
            )}

            {/* Opção 2: Simular leitura de QR Code (Exclusivo para DEV e bloqueada quando há QR já validado) */}
            {isDevEnvironment && !isQrLocked && (
              <button
                type="button"
                onClick={handleOpenSimulateModal}
                className="w-full min-h-[52px] rounded-2xl bg-amber-50 hover:bg-amber-100 border-2 border-amber-400 active:scale-[0.98] text-amber-950 text-sm font-bold flex items-center justify-center gap-2.5 shadow-xs transition-all mt-3 cursor-pointer"
              >
                <QrCode className="w-5 h-5 text-amber-800" />
                <span>Simular leitura de QR Code</span>
                <span className="text-xs uppercase tracking-wider bg-amber-200 text-amber-950 px-2 py-0.5 rounded-md font-extrabold ml-1 border border-amber-400">
                  DEV
                </span>
              </button>
            )}
          </div>

          {/* Quick GPS Status Badge */}
          <div className="flex items-center justify-between gap-2 px-4 py-2.5 bg-white rounded-2xl border-2 border-slate-300 text-xs text-slate-800">
            <div className="flex items-center gap-2">
              <MapPin className="w-4 h-4 text-sky-700 shrink-0" />
              <span className="font-bold">Localização na Areia:</span>
            </div>
            <button
              type="button"
              onClick={handleToggleLocation}
              className={`min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-bold transition-all border-2 cursor-pointer ${
                locationEnabled
                  ? 'bg-emerald-100 text-emerald-950 border-emerald-400'
                  : 'bg-slate-100 text-slate-800 border-slate-300 hover:bg-slate-200'
              }`}
            >
              {locationEnabled ? 'GPS Ativo ✓' : 'Ativar GPS'}
            </button>
          </div>

          {/* Atalho se já tiver comanda aberta */}
          {isOwnedByCurrentDevice && (
            <div className="pt-1 text-center">
              <button
                type="button"
                onClick={() => setCurrentStep('active_comanda')}
                className="min-h-[44px] text-sm text-sky-800 hover:underline font-bold inline-flex items-center gap-1 px-3 py-2 cursor-pointer"
              >
                <span>Ver Comanda Ativa no Guarda-Sol #{targetUmbrella.umbrellaNumber}</span>
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* ========================================================================= */}
      {/* TELA 2: VISOR DA CÂMERA / LEITURA DO QR CODE DO GUARDA-SOL                 */}
      {/* ========================================================================= */}
      {currentStep === 'scanning' && !isQrLocked && !isActiveComandaLocked && (
        <div className="space-y-4 animate-fade-in">
          {/* Header with back button */}
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setCurrentStep('welcome')}
              className="min-h-[44px] text-xs font-bold text-slate-900 hover:bg-slate-100 flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white border-2 border-slate-300 transition-colors shadow-2xs cursor-pointer"
            >
              <RotateCcw className="w-4 h-4" />
              <span>Voltar à Apresentação</span>
            </button>

            <span className="text-xs font-mono font-bold text-slate-700">
              Passo 2 de 3
            </span>
          </div>

          {/* QR Code Scanner Section */}
          <div className="bg-white rounded-3xl p-5 border-2 border-slate-300 shadow-sm space-y-4">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-sky-100 flex items-center justify-center text-sky-800">
                <QrCode className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-sm font-bold text-slate-950">Leitor QR do Guarda-Sol</h2>
                <p className="text-xs font-medium text-slate-700">Aponte a câmera para a plaqueta na haste</p>
              </div>
            </div>

            {/* Viewfinder simulation */}
            <div className="relative rounded-2xl bg-slate-950 p-5 sm:p-6 flex flex-col items-center justify-center text-center overflow-hidden border-2 border-slate-800 shadow-inner">
              <div className="w-40 h-40 border-2 border-dashed border-sky-400 rounded-2xl flex items-center justify-center relative shadow-lg shadow-sky-500/10">
                <Camera className="w-9 h-9 text-sky-400 animate-pulse" />
                <div className="absolute inset-0 bg-sky-500/10" />
                {/* Laser scan line effect */}
                <div className="absolute left-0 right-0 h-0.5 bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.8)] animate-bounce" />
              </div>

              <p className="text-sm font-semibold text-white mt-3">
                {isScanning ? 'Lendo código do guarda-sol...' : 'Enquadre o QR Code do seu guarda-sol'}
              </p>
              <p className="text-xs text-slate-200 mt-0.5">
                Identificará automaticamente o quiosque e liberará o cadastro
              </p>

              {/* Simulation Quick Umbrella Buttons */}
              <div className="w-full pt-4 mt-3 border-t border-slate-800">
                <span className="text-xs uppercase font-bold text-slate-200 tracking-wider block mb-2.5">
                  Simular Leitura do QR Code de Guarda-Sóis:
                </span>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {(
                    Array.from({ length: effectiveTotalUmbrellas || 10 }, (_, i) => i + 1)
                      .filter((num) => umbrellaAvailability[num] !== 'Ocupado')
                      .slice(0, 8)
                  ).map((num) => (
                    <button
                      key={num}
                      type="button"
                      onClick={() => handleSimulateScan(num)}
                      className={`min-h-[44px] py-2 rounded-xl text-xs font-mono font-bold transition-all active:scale-95 border-2 cursor-pointer ${
                        selectedUmbrellaNum === num
                          ? 'bg-sky-600 text-white border-sky-300 shadow-sm'
                          : 'bg-slate-900 text-white border-slate-600 hover:bg-slate-800'
                      }`}
                    >
                      GS #{num}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TELA 3: CADASTRO DO CLIENTE (APÓS A LEITURA DO QR CODE)                   */}
      {/* Exigência do Usuário:                                                     */}
      {/* "Após a leitura do QRCode, mostrar o nome do quiosque que pertence esse   */}
      {/* guarda sol e entrar na tela de cadastro do cliente."                     */}
      {/* ========================================================================= */}
      {currentStep === 'registration' && !isActiveComandaLocked && (
        <div className="space-y-4 animate-fade-in">
          {/* Card mostrando com destaque o nome do quiosque a que pertence esse guarda-sol */}
          <div className="bg-sky-50 rounded-2xl p-4 border-2 border-sky-300 shadow-xs space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-bold text-sky-900 bg-sky-200 px-2.5 py-1 rounded-full uppercase tracking-wider flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5 text-sky-800" />
                <span>QR Code Lido com Sucesso</span>
              </span>

              <span className="text-xs font-mono font-bold px-2.5 py-1 bg-slate-900 text-white rounded-lg shadow-2xs">
                Guarda-Sol #{selectedUmbrellaNum}
              </span>
            </div>

            <div>
              <span className="text-xs font-semibold text-slate-700 block">Quiosque do Guarda-Sol:</span>
              <h2 className="text-lg font-bold text-slate-950 leading-tight">
                {kiosk.name}
              </h2>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-sky-200 text-xs text-slate-800">
              <div className="flex items-center gap-1.5 font-medium">
                <Compass className="w-4 h-4 text-sky-700 shrink-0" />
                <span>{kiosk.beach} · {kiosk.city}/{kiosk.state}</span>
              </div>
              {isQrLocked || isActiveComandaLocked ? (
                <span
                  data-testid="qr-locked-indicator"
                  className="inline-flex items-center gap-1 text-xs font-bold text-emerald-950 bg-emerald-200 px-2.5 py-1 rounded-md border border-emerald-400"
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>{isActiveComandaLocked ? 'Guarda-sol vinculado' : 'Fixado pelo QR'}</span>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => setCurrentStep('scanning')}
                  className="min-h-[44px] px-3 py-1.5 rounded-xl bg-white border-2 border-sky-300 text-xs text-sky-800 hover:bg-sky-100 font-bold cursor-pointer"
                >
                  Trocar Guarda-Sol
                </button>
              )}
            </div>
          </div>

          {/* CASE A: OCCUPIED BY ANOTHER DEVICE (Fraud lock rule) */}
          {isOccupiedByAnotherDevice && !isSubmittingCheckIn && !isRecoveryMode && (
            <div className="bg-white rounded-2xl p-5 border-2 border-red-500 shadow-md space-y-4 text-slate-900 animate-fade-in">
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-2xl bg-red-100 text-red-700 flex items-center justify-center shrink-0">
                  <ShieldAlert className="w-5 h-5" />
                </div>
                <div>
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-red-100 text-red-900 text-xs font-bold uppercase tracking-wider mb-1 border border-red-300">
                    <Lock className="w-3 h-3" />
                    Acesso Bloqueado Antifraude
                  </div>
                  <h3 className="text-sm font-bold text-slate-950 leading-tight">
                    Guarda-Sol #{selectedUmbrellaNum} Ocupado
                  </h3>
                  <p className="text-xs font-medium text-slate-800 mt-1 leading-snug">
                    O <strong>Guarda-Sol #{selectedUmbrellaNum}</strong> do <strong>{kiosk.name}</strong> já possui uma comanda aberta e vinculada com exclusividade a outro celular.
                  </p>
                </div>
              </div>

              <div className="p-3 bg-red-50 rounded-xl border-2 border-red-300 space-y-2 text-xs text-red-950">
                <div className="font-bold flex items-center gap-1.5 text-red-950">
                  <AlertTriangle className="w-4 h-4 text-red-700 shrink-0" />
                  <span>Regras de Proteção de Comanda:</span>
                </div>
                <ul className="text-xs space-y-1 pl-4 list-disc text-red-950 font-medium leading-snug">
                  <li>Após o primeiro celular cadastrar, outro aparelho não pode abrir comanda no mesmo guarda-sol.</li>
                  <li>Se você for o titular e trocou de navegador ou reabriu o app, confirme seu WhatsApp abaixo para retomar sua comanda.</li>
                </ul>
              </div>

              <div className="space-y-2 pt-1">
                <button
                  type="button"
                  data-testid="case-a-recover-button"
                  onClick={() => {
                    setIsRecoveryMode(true);
                    setShowPhoneVerificationError(false);
                  }}
                  className="w-full min-h-[44px] py-2.5 px-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-2 shadow-sm transition-all cursor-pointer"
                >
                  <Smartphone className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span>Já tenho comanda aqui · Recuperar via WhatsApp</span>
                </button>

                {!isQrLocked && (
                  <button
                    type="button"
                    onClick={() => handleSimulateScan(7)}
                    className="w-full min-h-[44px] py-2.5 px-3 bg-[#0284C7] hover:bg-[#0369A1] text-white rounded-xl text-sm font-bold flex items-center justify-center gap-2 shadow-sm transition-all cursor-pointer"
                  >
                    <QrCode className="w-4 h-4" />
                    <span>Escanear Guarda-Sol Livre (#7)</span>
                  </button>
                )}

                {isDevEnvironment && !isQrLocked && onSwitchDevice && (
                  <button
                    type="button"
                    onClick={() => onSwitchDevice('dev_primary_titular')}
                    className="w-full min-h-[44px] py-2.5 px-3 bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-900 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <Smartphone className="w-4 h-4 text-sky-700" />
                    <span>Simular Alternar para Celular Titular</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* CASE D: DADOS DO QUIOSQUE INDISPONÍVEIS OU INVÁLIDOS */}
          {!isOccupiedByAnotherDevice && isKioskDataUnavailable && (
            <div className="bg-red-50 rounded-2xl p-5 border-2 border-red-400 shadow-md space-y-4 text-slate-900 animate-fade-in">
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-2xl bg-red-100 text-red-700 flex items-center justify-center shrink-0">
                  <AlertCircle className="w-5 h-5" />
                </div>
                <div>
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-red-100 text-red-900 text-xs font-bold uppercase tracking-wider mb-1 border border-red-300">
                    Dados Indisponíveis
                  </div>
                  <h3 className="text-sm font-bold text-slate-950 leading-tight">
                    Capacidade do Quiosque Não Informada
                  </h3>
                  <p className="text-xs font-medium text-slate-800 mt-1 leading-snug">
                    Não foi possível verificar a capacidade de guarda-sóis do quiosque <strong>{kiosk.name}</strong>. O check-in está temporariamente bloqueado.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* CASE C: GUARDA-SOL INEXISTENTE NO QUIOSQUE */}
          {!isOccupiedByAnotherDevice && !isKioskDataUnavailable && !isUmbrellaValidInKiosk && (
            <div className="bg-amber-50 rounded-2xl p-5 border-2 border-amber-400 shadow-md space-y-4 text-slate-900 animate-fade-in">
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-2xl bg-amber-100 text-amber-800 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <div>
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-950 text-xs font-bold uppercase tracking-wider mb-1 border border-amber-300">
                    Guarda-Sol Inexistente
                  </div>
                  <h3 className="text-sm font-bold text-slate-950 leading-tight">
                    Guarda-Sol #{selectedUmbrellaNum} Não Encontrado
                  </h3>
                  <p className="text-xs font-medium text-slate-800 mt-1 leading-snug">
                    O quiosque <strong>{kiosk.name}</strong> possui apenas guarda-sóis de{' '}
                    <strong>#1 a #{effectiveTotalUmbrellas}</strong>.
                  </p>
                </div>
              </div>

              {!isQrLocked && (
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      const firstValid = kiosk.umbrellas?.[0]?.umbrellaNumber || 1;
                      setSelectedUmbrellaNum(firstValid);
                      handleSimulateScan(firstValid);
                    }}
                    className="w-full min-h-[44px] py-2.5 px-3 bg-amber-600 hover:bg-amber-700 text-white rounded-xl text-sm font-bold flex items-center justify-center gap-2 shadow-sm transition-all cursor-pointer"
                  >
                    <RotateCcw className="w-4 h-4" />
                    <span>Selecionar Guarda-Sol Válido</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* CASE B: TELA DE CADASTRO DO CLIENTE (LIVRE, TITULAR OU RECUPERAÇÃO OTP) */}
          {(!isOccupiedByAnotherDevice || isRecoveryMode || isSubmittingCheckIn) && isUmbrellaValidInKiosk && (
            <div className="bg-white rounded-2xl p-4 border-2 border-slate-300 shadow-xs space-y-4">
              <div className="flex items-start justify-between gap-2.5 border-b-2 border-slate-200 pb-3">
                <div className="flex items-start gap-2.5">
                  <div className="w-8 h-8 rounded-lg bg-emerald-100 flex items-center justify-center text-emerald-800 shrink-0 mt-0.5">
                    <ShieldCheck className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-slate-950">
                      {isRecoveryMode
                        ? `Recuperar Comanda no Guarda-Sol #${selectedUmbrellaNum}`
                        : `Cadastro do Cliente no Guarda-Sol #${selectedUmbrellaNum}`}
                    </h3>
                    <p className="text-xs font-medium text-slate-700 leading-snug">
                      {isRecoveryMode
                        ? `Confirme seu celular cadastrado via WhatsApp para retomar sua comanda no ${kiosk.name} sem perder pedidos ou saldo.`
                        : `Preencha seus dados para abrir a comanda. Este aparelho será o único autorizado a pedir neste guarda-sol do ${kiosk.name}.`}
                    </p>
                  </div>
                </div>
                {isRecoveryMode && (
                  <button
                    type="button"
                    onClick={() => setIsRecoveryMode(false)}
                    className="text-xs font-bold text-slate-700 hover:text-slate-950 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-slate-100 shrink-0 cursor-pointer"
                  >
                    Voltar
                  </button>
                )}
              </div>

              <form onSubmit={handleSaveAndSubmit} className="space-y-3.5">
                <div>
                  <label className="block text-xs font-bold text-slate-900 mb-1">
                    {isRecoveryMode
                      ? 'Nome do Responsável (Opcional na recuperação)'
                      : 'Nome Completo do Responsável *'}
                  </label>
                  <input
                    type="text"
                    required={!isRecoveryMode}
                    value={customerName}
                    onChange={(e) => {
                      setCustomerName(e.target.value);
                      if (checkInError) setCheckInError(null);
                    }}
                    className="w-full min-h-[44px] px-3 py-2 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder:text-slate-500 focus:outline-none focus:border-[#0284C7]"
                    placeholder={isRecoveryMode ? 'Seu nome (opcional)' : 'Digite o nome completo'}
                  />
                </div>

                <div>
                  <div className="flex flex-wrap items-center justify-between gap-1.5 mb-1.5">
                    <label className="block text-xs font-bold text-slate-900">
                      Celular do Responsável (WhatsApp / Notificação) *
                    </label>
                    {isPhoneVerified ? (
                      <span className="text-xs font-bold text-emerald-900 bg-emerald-100 border border-emerald-300 px-2.5 py-1 rounded-full flex items-center gap-1">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700" />
                        <span>Verificado</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          const digits = customerPhone.replace(/\D/g, '');
                          if (digits.length < 10) {
                            setToastMessage('Por favor, informe um número de celular válido com DDD (mínimo 10 dígitos) antes de solicitar o código.');
                            return;
                          }
                          setModalVerificationType('phone');
                          setIsVerificationModalOpen(true);
                        }}
                        className="min-h-[44px] text-xs font-bold text-sky-900 hover:text-sky-950 bg-sky-100 border-2 border-sky-400 hover:border-sky-500 px-3 py-1.5 rounded-xl flex items-center gap-1.5 cursor-pointer transition-all"
                      >
                        <ShieldAlert className="w-4 h-4 text-sky-800 shrink-0" />
                        <span>Verificar (SMS/WhatsApp)</span>
                      </button>
                    )}
                  </div>
                  <div className="relative">
                    <input
                      type="tel"
                      required
                      value={customerPhone}
                      onChange={(e) => handlePhoneChange(e.target.value)}
                      maxLength={15}
                      className="w-full min-h-[44px] pl-9 pr-3 py-2 text-sm font-mono tabular-nums bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder:text-slate-500 focus:outline-none focus:border-[#0284C7]"
                      placeholder="(00) 00000-0000"
                    />
                    <Phone className="w-4 h-4 text-slate-600 absolute left-3 top-3.5" />
                  </div>
                  {!isPhoneVerified && showPhoneVerificationError && (
                    <div
                      data-testid="phone-verification-required-alert"
                      role="alert"
                      className="text-xs text-rose-900 font-bold mt-2 p-2.5 bg-rose-50 border-2 border-rose-300 rounded-xl flex items-start gap-2 animate-shake"
                    >
                      <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                      <div className="space-y-0.5 leading-snug">
                        <p>
                          É obrigatório verificar a titularidade do WhatsApp por código de confirmação antes de abrir a comanda.
                        </p>
                        <p className="text-xs font-semibold text-rose-900">
                          Clique em &ldquo;Verificar (SMS/WhatsApp)&rdquo; acima para validar seu celular antes de continuar.
                        </p>
                      </div>
                    </div>
                  )}
                </div>

                {/* E-mail Opcional do Cliente */}
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-1.5 mb-1">
                    <label className="block text-xs font-bold text-slate-900">
                      E-mail do Responsável (Opcional)
                    </label>
                    {customerEmail.trim() && (
                      isEmailVerified ? (
                        <span className="text-xs font-bold text-emerald-900 bg-emerald-100 border border-emerald-300 px-2.5 py-1 rounded-full flex items-center gap-1">
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700" />
                          <span>E-mail Verificado</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setModalVerificationType('email');
                            setIsVerificationModalOpen(true);
                          }}
                          className="min-h-[44px] text-xs font-bold text-slate-900 bg-slate-100 border border-slate-300 px-3 py-1.5 rounded-xl flex items-center gap-1.5 cursor-pointer"
                        >
                          <Mail className="w-3.5 h-3.5 text-slate-700" />
                          <span>Verificar E-mail</span>
                        </button>
                      )
                    )}
                  </div>
                  <div className="relative">
                    <input
                      type="email"
                      value={customerEmail}
                      onChange={(e) => {
                        setCustomerEmail(e.target.value);
                        setIsEmailVerified(false);
                      }}
                      className="w-full min-h-[44px] pl-9 pr-3 py-2 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder:text-slate-500 focus:outline-none focus:border-[#0284C7]"
                      placeholder="seu.email@exemplo.com (para comprovantes)"
                    />
                    <Mail className="w-4 h-4 text-slate-600 absolute left-3 top-3.5" />
                  </div>
                  <p className="text-xs text-slate-700 font-medium mt-1">
                    Utilizado para envio de extrato da comanda e recuperação de conta.
                  </p>
                </div>

                {/* Aviso sobre o PIN de Acesso */}
                <div
                  data-testid="checkin-pin-info"
                  className="flex items-start gap-2.5 p-3 bg-amber-50 rounded-2xl border-2 border-amber-300"
                >
                  <KeyRound className="w-4 h-4 text-amber-800 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <span className="text-xs font-bold text-amber-950 block">PIN da Comanda:</span>
                    <p className="text-xs font-medium text-amber-950 leading-snug mt-0.5">
                      Seu PIN de acesso é gerado aleatoriamente pelo sistema. Ele não corresponde aos quatro últimos números do seu celular. Utilize o PIN que foi gerado e informado pelo PraiaPay.
                    </p>
                    <p className="text-xs font-semibold text-amber-900 leading-snug mt-1">
                      O PIN da comanda ficará visível exclusivamente para você após a confirmação do seu primeiro pedido.
                    </p>
                  </div>
                </div>

                {checkInError && (
                  <div
                    role="alert"
                    data-testid="checkin-submit-error"
                    className="flex items-start gap-2.5 p-3 rounded-xl bg-rose-50 border-2 border-rose-400 text-rose-950 text-xs font-semibold leading-snug"
                  >
                    <AlertCircle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                    <span className="break-words">{checkInError}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={isSubmittingCheckIn}
                  className={`w-full min-h-[54px] ${isSubmittingCheckIn ? 'bg-slate-300 text-slate-800 border-2 border-slate-400 cursor-not-allowed' : 'bg-slate-900 hover:bg-slate-800 text-white cursor-pointer'} text-sm font-bold rounded-2xl active:scale-[0.98] transition-all flex items-center justify-center gap-2 shadow-md`}
                >
                  {isSubmittingCheckIn ? (
                    <>
                      <Loader2 className="w-5 h-5 animate-spin text-slate-800" />
                      <span>
                        {isRecoveryMode
                          ? 'Retomando comanda no servidor...'
                          : 'Abrindo comanda no servidor...'}
                      </span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                      <span>
                        {isRecoveryMode
                          ? 'Recuperar Minha Comanda'
                          : 'Abrir Comanda no Guarda-Sol'}
                      </span>
                      <ArrowRight className="w-4 h-4 ml-1 text-slate-200" />
                    </>
                  )}
                </button>
              </form>
            </div>
          )}
        </div>
      )}

      {/* ========================================================================= */}
      {/* TELA 4: COMANDA ATIVA (SE JÁ ABERTA E CONFIRMADA PELO APARELHO TITULAR)    */}
      {/* ========================================================================= */}
      {currentStep === 'active_comanda' && isOwnedByCurrentDevice && (
        <div className="space-y-4 animate-fade-in">
          {/* Active Comanda Banner */}
          <div className="bg-white rounded-2xl p-5 border-2 border-emerald-400 shadow-xs space-y-4 text-slate-900">
            <div className="flex items-start justify-between gap-2 border-b-2 border-slate-100 pb-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-emerald-100 text-emerald-800 flex items-center justify-center shrink-0">
                  <CheckCircle2 className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <div className="inline-flex items-center gap-1 text-xs font-bold text-emerald-900 bg-emerald-100 px-2.5 py-0.5 rounded-full border border-emerald-300">
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-800" />
                    Comanda Ativa Exclusiva
                  </div>
                  <h3 className="text-base font-bold text-slate-900 mt-1 break-words">
                    Guarda-Sol #{selectedUmbrellaNum} · {targetUmbrella.customerName}
                  </h3>
                  <p className="text-xs font-medium text-slate-700">
                    {kiosk.name} · {kiosk.beach}
                  </p>
                </div>
              </div>

              <span className="text-xs font-mono tabular-nums font-bold px-2.5 py-1 bg-sky-100 text-sky-900 border border-sky-300 rounded-md shrink-0">
                GS #{selectedUmbrellaNum}
              </span>
            </div>

            {/* Active Comanda Info Box */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
              <div className="p-3 rounded-xl bg-slate-100 border border-slate-300">
                <span className="text-xs font-bold text-slate-700 block">Celular Cadastrado</span>
                <span className="font-mono font-bold text-slate-950 text-sm">
                  {targetUmbrella.customerPhone}
                </span>
              </div>
              <div className="p-3 rounded-xl bg-slate-100 border border-slate-300">
                <span className="text-xs font-bold text-slate-700 block">Pagamento no Fechamento</span>
                <span className="font-bold text-slate-950 text-sm">
                  Maquininha do Quiosque
                </span>
              </div>
            </div>

            {/* Bloqueio definitivo de troca de guarda-sol pelo cliente */}
            <div
              data-testid="active-umbrella-locked-notice"
              className="p-3 rounded-xl bg-sky-50 border-2 border-sky-300 text-sky-950 text-xs font-bold flex items-start gap-2"
            >
              <Lock className="w-4 h-4 text-sky-700 shrink-0 mt-0.5" />
              <span className="leading-snug">{ACTIVE_UMBRELLA_LOCK_MESSAGE}</span>
            </div>

            {/* Security Delivery PIN Highlight */}
            {(() => {
              const displayableComandaPin = isOwnedByCurrentDevice
                ? getDisplayableComandaPin(kiosk.orders, targetUmbrella)
                : null;
              return (
                <div
                  data-testid="active-comanda-pin-info"
                  className="p-3.5 bg-amber-50 rounded-xl border-2 border-amber-300 shadow-2xs space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-amber-950 font-bold text-xs uppercase tracking-wide">
                      <KeyRound className="w-4 h-4 text-amber-800 shrink-0" />
                      <span>PIN da Comanda</span>
                    </div>
                    {displayableComandaPin && (
                      <span
                        data-testid="active-comanda-pin-value"
                        className="px-3 py-1 rounded-lg bg-amber-200 text-amber-950 font-mono font-black text-base tracking-widest border-2 border-amber-400 shadow-2xs shrink-0"
                      >
                        {displayableComandaPin}
                      </span>
                    )}
                  </div>
                  <p className="text-xs font-medium text-amber-950 leading-snug">
                    {displayableComandaPin
                      ? 'Seu PIN de acesso é gerado aleatoriamente pelo sistema. Ele não corresponde aos quatro últimos números do seu celular. Utilize o PIN que foi gerado e informado pelo PraiaPay. Ele identifica exclusivamente esta comanda.'
                      : 'Seu PIN de acesso é gerado aleatoriamente pelo sistema. Ele não corresponde aos quatro últimos números do seu celular. Utilize o PIN que foi gerado e informado pelo PraiaPay. Ele será exibido exclusivamente para você após a confirmação do primeiro pedido.'}
                  </p>
                </div>
              );
            })()}

            {/* Actions */}
            <div className="space-y-2 pt-1">
              <button
                type="button"
                onClick={onNavigateToMenu}
                className="w-full min-h-[48px] py-3 px-4 bg-[#0284C7] hover:bg-[#0369A1] text-white rounded-xl text-sm font-bold flex items-center justify-center gap-2 shadow-sm transition-all cursor-pointer"
              >
                <span>Acessar Cardápio Digital & Fazer Pedidos</span>
                <ArrowRight className="w-4 h-4" />
              </button>

              {!isActiveComandaLocked && (
                <button
                  type="button"
                  onClick={() => setCurrentStep('welcome')}
                  className="w-full min-h-[44px] py-2.5 px-3 bg-slate-200 hover:bg-slate-300 text-slate-900 rounded-xl text-sm font-bold transition-colors text-center cursor-pointer"
                >
                  Ver Apresentação do Quiosque
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: RESUMO DOS TERMOS DE USO E POLÍTICA DE PRIVACIDADE                  */}
      {/* ========================================================================= */}
      {isTermsModalOpen && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-xs z-50 flex items-end sm:items-center justify-center p-3 sm:p-4 animate-fade-in">
          <div className="bg-white rounded-3xl w-full max-w-md p-5 shadow-2xl border-2 border-slate-300 space-y-4 max-h-[85vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-2 border-b-2 border-slate-200 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-sky-100 text-[#0369A1] flex items-center justify-center shrink-0">
                  <FileText className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-900">Termos de Uso e Privacidade</h3>
                  <p className="text-xs font-medium text-slate-700">PraiaPay Autoatendimento de Praia</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsTermsModalOpen(false)}
                className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-full bg-slate-200 hover:bg-slate-300 text-slate-900 flex items-center justify-center shrink-0 transition-colors cursor-pointer"
                aria-label="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="text-xs text-slate-800 space-y-3 leading-relaxed">
              <div className="p-3 bg-slate-100 rounded-xl border border-slate-300">
                <h4 className="font-bold text-sm text-slate-900 mb-1">1. Comanda Única e Aparelho Exclusivo</h4>
                <p className="text-xs text-slate-800">
                  Cada guarda-sol aceita apenas um único celular cadastrado por vez. Não é permitida a abertura de comandas duplicadas no mesmo ponto da praia.
                </p>
              </div>

              <div className="p-3 bg-slate-100 rounded-xl border border-slate-300">
                <h4 className="font-bold text-sm text-slate-900 mb-1">2. PIN da Comanda e Código de Entrega</h4>
                <p className="text-xs text-slate-800">
                  O PIN da comanda é gerado aleatoriamente para identificar sua comanda e não corresponde aos quatro últimos números do seu celular. Já a confirmação de entrega de cada pedido utiliza um código separado, exibido na aba Pedidos somente quando o pedido estiver pronto para entrega.
                </p>
              </div>

              <div className="p-3 bg-slate-100 rounded-xl border border-slate-300">
                <h4 className="font-bold text-sm text-slate-900 mb-1">3. Geolocalização GPS</h4>
                <p className="text-xs text-slate-800">
                  A localização precisa é usada exclusivamente para que os atendentes identifiquem onde está posicionado o seu guarda-sol na areia.
                </p>
              </div>

              <div className="p-3 bg-slate-100 rounded-xl border border-slate-300">
                <h4 className="font-bold text-sm text-slate-900 mb-1">4. Pagamento na Maquininha do Quiosque</h4>
                <p className="text-xs text-slate-800">
                  Não é necessário cadastrar ou salvar cartão de crédito antecipadamente no aplicativo. Todo o pagamento do consumo (cartão de crédito, cartão de débito ou Pix) é realizado presencialmente na areia ao final da comanda, na maquininha física do próprio quiosque levada pelo atendente.
                </p>
              </div>

              <div className="p-3 bg-slate-100 rounded-xl border border-slate-300">
                <h4 className="font-bold text-sm text-slate-900 mb-1">5. Fechamento de Conta e Divisão</h4>
                <p className="text-xs text-slate-800">
                  Ao solicitar o encerramento da comanda, você pode optar por dividir entre amigos e aceitar a taxa de serviço opcional (10%). O atendente irá até o seu guarda-sol para efetuar a cobrança na maquininha física do quiosque.
                </p>
              </div>
            </div>

            <div className="pt-2 border-t-2 border-slate-200">
              <button
                type="button"
                onClick={() => {
                  setTermsAccepted(true);
                  setTermsError(false);
                  setIsTermsModalOpen(false);
                }}
                className="w-full min-h-[48px] py-3 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] text-white text-sm font-bold transition-colors cursor-pointer"
              >
                Li e Aceito os Termos de Uso
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Simulação de Leitura de QR Code (Dev Local / Homologação) */}
      {isSimulateModalOpen && isDevEnvironment && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-xs z-50 flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto border-2 border-amber-300">
            {/* Header */}
            <div className="flex items-start justify-between gap-2 pb-3 border-b-2 border-slate-200">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-2xl bg-amber-100 border border-amber-300 text-amber-900 flex items-center justify-center shrink-0">
                  <QrCode className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-extrabold text-slate-900 text-base">
                    Simular QR Code
                  </h3>
                  <p className="text-xs text-amber-900 font-bold">
                    Ambiente de Homologação Local (DEV)
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsSimulateModalOpen(false)}
                className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-full bg-slate-200 hover:bg-slate-300 text-slate-900 flex items-center justify-center shrink-0 transition-colors cursor-pointer"
                aria-label="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {simError && (
              <div className="p-3 bg-red-50 border-2 border-red-300 text-red-900 rounded-xl text-xs flex items-center gap-2 font-bold">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{simError}</span>
              </div>
            )}

            {isLoadingKiosks ? (
              <div className="py-10 text-center space-y-3">
                <RefreshCw className="w-8 h-8 text-amber-700 animate-spin mx-auto" />
                <p className="text-sm text-slate-800 font-bold">
                  Consultando quiosques cadastrados no SQLite...
                </p>
              </div>
            ) : registeredKiosks.length === 0 ? (
              <div className="space-y-4 py-2">
                <div className="p-4 bg-amber-50 border-2 border-amber-300 rounded-2xl text-xs text-amber-950 space-y-2">
                  <div className="flex items-center gap-2 font-bold text-amber-900 text-sm">
                    <AlertCircle className="w-5 h-5 text-amber-800 shrink-0" />
                    <span>Nenhum quiosque cadastrado</span>
                  </div>
                  <p className="leading-relaxed font-medium">
                    Não existem quiosques cadastrados no banco de dados local SQLite.
                  </p>
                  <p className="text-slate-800 font-medium pt-1">
                    Para testar a simulação de QR Code, abra o painel do <strong>Quiosque (appPraiaPay_Quiosque)</strong>, cadastre um quiosque manualmente com seu nome real e tente novamente.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={handleOpenSimulateModal}
                  className="w-full min-h-[44px] py-2.5 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-900 text-sm font-bold flex items-center justify-center gap-2 transition-colors cursor-pointer"
                >
                  <RefreshCw className="w-4 h-4 text-slate-800" />
                  <span>Atualizar lista do banco SQLite</span>
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                <p className="text-xs font-medium text-slate-800 leading-relaxed">
                  Selecione um quiosque real cadastrado no banco SQLite e o número do guarda-sol para simular o escaneamento:
                </p>

                {/* Seleção do Quiosque */}
                <div className="space-y-2">
                  <label className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                    <Building2 className="w-4 h-4 text-slate-700" />
                    <span>Quiosque Cadastrado:</span>
                  </label>
                  <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                    {registeredKiosks.map((k) => {
                      const isSelected = selectedKioskForSim?.id === k.id;
                      return (
                        <button
                          key={k.id}
                          type="button"
                          onClick={() => {
                            setSelectedKioskForSim(k);
                            setSelectedUmbrellaNumForSim(1);
                          }}
                          className={`w-full min-h-[48px] text-left p-3 rounded-2xl border-2 transition-all cursor-pointer ${
                            isSelected
                              ? 'border-amber-600 bg-amber-50 ring-2 ring-amber-500/25'
                              : 'border-slate-300 bg-white hover:bg-slate-100'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-bold text-sm text-slate-900 break-words">{k.name}</span>
                            <span className="text-xs text-slate-700 bg-slate-100 px-2 py-0.5 rounded-md border border-slate-300 font-mono shrink-0">
                              ID: {k.id.slice(0, 8)}...
                            </span>
                          </div>
                          {k.beach && (
                            <p className="text-xs font-medium text-slate-700 mt-0.5 flex items-center gap-1">
                              <MapPin className="w-3.5 h-3.5 text-slate-700 shrink-0" />
                              <span>{k.beach}{k.city ? ` - ${k.city}` : ''}</span>
                            </p>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Seleção do Guarda-Sol */}
                {selectedKioskForSim && (
                  <div className="space-y-2 pt-2 border-t-2 border-slate-200">
                    <label className="text-xs font-bold text-slate-900 flex items-center justify-between">
                      <span className="flex items-center gap-1.5">
                        <Store className="w-4 h-4 text-slate-700" />
                        <span>Número do Guarda-Sol:</span>
                      </span>
                      <span className="text-amber-950 font-bold bg-amber-200 border border-amber-400 px-2.5 py-0.5 rounded-lg text-xs">
                        Guarda-Sol #{selectedUmbrellaNumForSim}
                      </span>
                    </label>

                    <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
                      {Array.from(
                        { length: selectedKioskForSim.totalUmbrellas || selectedKioskForSim.umbrellas?.length || 10 },
                        (_, i) => i + 1
                      ).map((num) => {
                        const isOccupied = simKioskAvailability[num] === 'Ocupado';
                        const isSel = selectedUmbrellaNumForSim === num;
                        return (
                          <button
                            key={num}
                            type="button"
                            disabled={isOccupied}
                            onClick={() => setSelectedUmbrellaNumForSim(num)}
                            className={`min-h-[48px] py-2 px-1 rounded-xl text-xs font-bold transition-all flex flex-col items-center justify-center ${
                              isOccupied
                                ? 'bg-rose-100 text-rose-900 border-2 border-rose-300 cursor-not-allowed'
                                : isSel
                                ? 'bg-amber-700 text-white border-2 border-amber-800 shadow-xs cursor-pointer'
                                : 'bg-slate-100 text-slate-900 border-2 border-slate-300 hover:bg-slate-200 cursor-pointer'
                            }`}
                          >
                            <span>#{num}</span>
                            <span className="text-xs font-semibold leading-tight mt-0.5">
                              {isOccupied ? 'Ocupado' : 'Livre'}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Botão de Confirmação */}
                <div className="pt-3">
                  <button
                    type="button"
                    onClick={() => {
                      if (selectedKioskForSim) {
                        handleConfirmSimulatedQr(selectedKioskForSim.id, selectedUmbrellaNumForSim);
                      }
                    }}
                    disabled={!selectedKioskForSim}
                    className={`w-full min-h-[48px] py-3 rounded-2xl text-sm font-bold shadow-md transition-all flex items-center justify-center gap-2 ${
                      !selectedKioskForSim
                        ? 'bg-slate-300 text-slate-700 border-2 border-slate-400 cursor-not-allowed'
                        : 'bg-amber-700 hover:bg-amber-800 text-white cursor-pointer'
                    }`}
                  >
                    <CheckCircle2 className="w-5 h-5" />
                    <span>Confirmar Leitura do QR Code</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Modal de Verificação de Telefone e E-mail */}
      <ContactVerificationModal
        isOpen={isVerificationModalOpen}
        onClose={() => setIsVerificationModalOpen(false)}
        targetType="cliente"
        targetId={selectedUmbrellaNum.toString()}
        initialPhone={customerPhone}
        initialEmail={customerEmail}
        verificationType={modalVerificationType}
        onVerificationSuccess={(contactType, verifiedValue, proofToken) => {
          if (contactType === 'phone') {
            if (isOccupiedByAnotherDevice) {
              setIsRecoveryMode(true);
            }
            freshlyVerifiedProofSigRef.current = proofToken?.serverSignature || null;
            setCheckInError(null);
            setIsPhoneVerified(true);
            setShowPhoneVerificationError(false);
            setCustomerPhone(verifiedValue);
            setPhoneProofToken(proofToken);
            setIsVerificationModalOpen(false);
            setToastMessage('Celular verificado com sucesso!');
          } else {
            setIsEmailVerified(true);
            setCustomerEmail(verifiedValue);
            setEmailProofToken(proofToken);
            setIsVerificationModalOpen(false);
            setToastMessage('E-mail verificado com sucesso!');
          }
        }}
      />
    </div>
  );
};
