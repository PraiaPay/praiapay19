import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  ShieldCheck,
  LayoutDashboard,
  FileCheck2,
  Store,
  ScrollText,
  LogOut,
  RefreshCw,
  Search,
  Lock,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  FileWarning,
  Eye,
  EyeOff,
  Plus,
  Copy,
  Check,
  KeyRound,
  Ban,
  RotateCcw,
  Trash2,
  MessageSquarePlus,
  X,
  UserCheck,
  Building2,
  MapPin,
  Phone,
  Mail,
  FileText,
  Clock,
  ShieldAlert,
  Receipt,
  ArrowLeft,
  Download,
  DollarSign,
  UserX,
  MessageSquare,
} from 'lucide-react';
import { AdminCustomerRestrictionsPanel } from '../components/AdminCustomerRestrictionsPanel';
import { AdminKioskRequestsPanel } from '../components/AdminKioskRequestsPanel';
import type { KioskProfile } from '../data/kiosksData';
import {
  adminApiClient,
  AuthenticatedAdminProfile,
  KioskOnboardingRequestRecord,
  AdminAuditLogRecord,
  ApproveOnboardingApiResponse,
  BillingCycleStatus,
  BillingNoticeChannel,
  BillingNoticeDeliveryStatus,
  BillingNoticeType,
  BillingPaymentMethod,
  DelinquentKioskEligibility,
  KioskBillingCycleRecord,
  KioskBillingNoticeRecord,
  KioskBillingPaymentRecord,
  KioskBillingStatus,
  MonthlyEligibilityDecision,
  MonthlyEligibleKioskItem,
  parseInternalNotes,
  parseDocumentsList,
  PlatformAdminRole,
} from '../services/adminApiClient';
import { getBrazilDateTimeStr, getBrazilDisplayDateStr } from '../utils/brazilTime';

export type AdminSectionTab = 'dashboard' | 'onboarding' | 'kiosks' | 'kiosk_requests' | 'billing' | 'customers' | 'audit';

export type OnboardingFilterTab =
  | 'todos'
  | 'em_analise'
  | 'pendente_documentos'
  | 'aprovado'
  | 'reprovado';

export type KioskStatusFilter = 'todos' | 'ativo' | 'suspenso' | 'inconsistente';

interface AppPraiaPayAdminProps {
  onKiosksUpdated?: () => void;
}

const ROLE_LABELS: Record<PlatformAdminRole, string> = {
  superadmin: 'Superadministrador',
  analista_cadastral: 'Analista Cadastral',
  auditor_financeiro: 'Auditor Financeiro',
};

const ONBOARDING_STATUS_LABELS: Record<string, string> = {
  pre_cadastro: 'Em Análise',
  em_analise: 'Em Análise',
  pendente_documentos: 'Aguardando Complementação',
  aprovado: 'Aprovado',
  reprovado: 'Reprovado',
  rejeitado: 'Reprovado',
  suspenso: 'Suspenso',
};

const BILLING_STATUS_LABELS: Record<KioskBillingStatus, string> = {
  regular: 'Regular',
  aviso_vencimento: 'Aviso de Vencimento',
  em_atraso: 'Em Atraso',
  suspenso_inadimplencia: 'Suspenso por Inadimplência',
};

const BILLING_CYCLE_STATUS_LABELS: Record<BillingCycleStatus, string> = {
  aberto: 'Em Aberto',
  emitido: 'Emitido',
  parcialmente_pago: 'Parcialmente Pago',
  pago: 'Pago',
  vencido: 'Vencido',
  inadimplente_suspenso: 'Inadimplente (Suspenso)',
  sem_movimento: 'Sem Movimento',
  cancelado: 'Cancelado',
};

const BILLING_PAYMENT_METHOD_LABELS: Record<BillingPaymentMethod, string> = {
  pix: 'PIX',
  boleto: 'Boleto',
  transferencia: 'Transferência',
  split_automatico: 'Split Automático',
  ajuste_manual: 'Ajuste Manual',
};

const BILLING_NOTICE_TYPE_LABELS: Record<BillingNoticeType, string> = {
  emissao: 'Emissão do Demonstrativo',
  lembrete_vencimento: 'Lembrete de Vencimento',
  atraso_d1: 'Atraso (1+ dia)',
  atraso_d7: 'Atraso (7+ dias)',
  atraso_d12: 'Pré-Suspensão (12+ dias)',
  suspensao_inadimplencia: 'Suspensão por Inadimplência',
  regularizacao: 'Regularização Financeira',
};

const BILLING_NOTICE_CHANNEL_LABELS: Record<BillingNoticeChannel, string> = {
  in_app: 'Painel do Quiosque',
  email: 'E-mail',
};

const BILLING_NOTICE_DELIVERY_STATUS_LABELS: Record<BillingNoticeDeliveryStatus, string> = {
  pendente: 'Pendente',
  enviado: 'Enviado',
  falhou: 'Falhou',
  nao_configurado: 'Envio Externo Desativado',
};

const brlFormatter = new Intl.NumberFormat('pt-BR', {
  style: 'currency',
  currency: 'BRL',
});

function formatCurrencyBRL(value: number): string {
  return brlFormatter.format(Number.isFinite(value) ? value : 0);
}

function formatIsoDateBR(isoDate?: string | null): string {
  if (!isoDate) return '—';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim());
  if (!match) return isoDate;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

export function parseCurrencyAmountInput(raw: string): number | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim().replace(/R\$/gi, '').replace(/\s+/g, '');
  if (!cleaned) return null;

  const lastComma = cleaned.lastIndexOf(',');
  const lastDot = cleaned.lastIndexOf('.');

  if (lastComma !== -1 && lastDot !== -1) {
    if (lastComma > lastDot) {
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      cleaned = cleaned.replace(/,/g, '');
    }
  } else if (lastComma !== -1) {
    cleaned = cleaned.replace(',', '.');
  }

  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed)) return null;
  return Math.round(parsed * 100) / 100;
}

export interface BillingPaymentValidationResult {
  valid: boolean;
  errorMessage: string | null;
  amount: number | null;
  amountCents: number;
  remainingAfter: number;
  isFullSettlement: boolean;
}

export function validateBillingPaymentInput(params: {
  rawAmount: string;
  cycleRemainingAmount: number;
  cycleId?: string | null;
}): BillingPaymentValidationResult {
  const remainingCents = Math.max(0, Math.round((Number(params.cycleRemainingAmount) || 0) * 100));

  if (!params.cycleId || !params.cycleId.trim()) {
    return {
      valid: false,
      errorMessage: 'Selecione um ciclo de cobrança com saldo pendente.',
      amount: null,
      amountCents: 0,
      remainingAfter: remainingCents / 100,
      isFullSettlement: false,
    };
  }

  if (remainingCents <= 0) {
    return {
      valid: false,
      errorMessage: 'O ciclo selecionado não possui saldo pendente para pagamento.',
      amount: null,
      amountCents: 0,
      remainingAfter: 0,
      isFullSettlement: false,
    };
  }

  const parsed = parseCurrencyAmountInput(params.rawAmount);
  if (parsed === null) {
    return {
      valid: false,
      errorMessage: 'Informe um valor numérico válido para o pagamento.',
      amount: null,
      amountCents: 0,
      remainingAfter: remainingCents / 100,
      isFullSettlement: false,
    };
  }

  const amountCents = Math.round(parsed * 100);
  if (amountCents <= 0) {
    return {
      valid: false,
      errorMessage: 'O valor do pagamento deve ser maior que zero.',
      amount: null,
      amountCents,
      remainingAfter: remainingCents / 100,
      isFullSettlement: false,
    };
  }

  if (amountCents > remainingCents) {
    return {
      valid: false,
      errorMessage: `O valor informado (${formatCurrencyBRL(
        amountCents / 100
      )}) supera o saldo pendente do ciclo (${formatCurrencyBRL(remainingCents / 100)}).`,
      amount: null,
      amountCents,
      remainingAfter: remainingCents / 100,
      isFullSettlement: false,
    };
  }

  const remainingAfterCents = Math.max(0, remainingCents - amountCents);
  return {
    valid: true,
    errorMessage: null,
    amount: amountCents / 100,
    amountCents,
    remainingAfter: remainingAfterCents / 100,
    isFullSettlement: remainingAfterCents === 0,
  };
}

function buildBillingPaymentIdempotencyKey(kioskId: string, cycleId: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `bpay_admin_${kioskId}_${cycleId}_${Date.now()}_${rand}`;
}

function triggerFileDownload(content: string, filename: string, mimeType: string) {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const blob = new Blob([content], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(objectUrl);
}

const AUDIT_ACTION_LABELS: Record<string, string> = {
  admin_login_success: 'Login administrativo realizado',
  admin_password_changed: 'Alteração de senha administrativa',
  admin_password_change_failed: 'Tentativa inválida de alteração de senha',
  admin_password_change_locked: 'Bloqueio por tentativas na alteração de senha',
  admin_password_reset_requested: 'Solicitação de código OTP de recuperação de senha',
  admin_password_reset_dispatch_failed: 'Falha no envio real de e-mail de recuperação de senha',
  admin_password_reset_failed: 'Tentativa inválida de recuperação de senha por OTP',
  admin_password_reset_locked: 'Bloqueio temporário na recuperação de senha',
  admin_password_reset_completed: 'Redefinição de senha administrativa concluída via OTP',
  revoke_admin_sessions: 'Revogação de sessão administrativa',
  admin_session_revoked: 'Revogação de sessão administrativa',
  admin_status_changed: 'Alteração de status de administrador',
  create_onboarding_request: 'Abertura de solicitação de cadastro',
  add_internal_note: 'Registro de nota interna na solicitação',
  request_onboarding_documents: 'Solicitação de complementação documental',
  reject_onboarding_request: 'Reprovação de solicitação de cadastro',
  approve_and_activate_kiosk: 'Aprovação e ativação operacional de quiosque',
  suspend_kiosk: 'Suspensão operacional de quiosque',
  reactivate_kiosk: 'Reativação operacional de quiosque',
  recover_kiosk_access: 'Recuperação de acesso de quiosque (novas credenciais)',
  kiosk_soft_delete: 'Exclusão lógica de quiosque',
  suspend_kiosk_delinquency: 'Suspensão seletiva por inadimplência',
  kiosk_suspended_delinquency: 'Quiosque suspenso por inadimplência',
  reactivate_kiosk_delinquency_regularized: 'Reativação automática por regularização financeira',
  kiosk_reactivated_payment_settled: 'Quiosque reativado após quitação de cobrança',
  record_billing_payment: 'Registro manual de pagamento de comissão',
  billing_payment_recorded: 'Pagamento de comissão registrado',
  evaluate_delinquency: 'Avaliação de inadimplência executada',
  auto_reactivate_kiosk_billing: 'Reativação automática de cobrança do quiosque',
  reactivate_kiosk_billing_manual: 'Reativação manual de cobrança do quiosque',
  kiosk_monthly_billing_approved: 'Aprovação de cobrança mensal para quiosque',
  kiosk_monthly_billing_kept_biweekly: 'Revisão mantendo cobrança quinzenal',
  billing_cycles_generated_manual: 'Geração manual de ciclos de cobrança',
  billing_notices_evaluated: 'Avaliação de avisos de cobrança executada',
  billing_notice_sent: 'Aviso de cobrança enviado por e-mail',
  billing_notice_failed: 'Falha no envio de aviso de cobrança por e-mail',
};

const AUDIT_TARGET_TYPE_LABELS: Record<string, string> = {
  kiosk: 'Quiosque',
  onboarding_request: 'Solicitação de Cadastro',
  admin_user: 'Administrador',
  billing_cycle: 'Ciclo de Cobrança',
  billing_payment: 'Pagamento de Comissão',
};

export function formatAuditActionLabel(action: string): string {
  const clean = String(action || '').trim();
  if (!clean) return 'Ação administrativa';
  if (AUDIT_ACTION_LABELS[clean]) return AUDIT_ACTION_LABELS[clean];
  return clean
    .replace(/_+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function formatAuditTargetTypeLabel(targetType: string): string {
  const clean = String(targetType || '').trim();
  if (!clean) return 'Registro';
  if (AUDIT_TARGET_TYPE_LABELS[clean]) return AUDIT_TARGET_TYPE_LABELS[clean];
  return clean
    .replace(/_+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export const AppPraiaPayAdmin: React.FC<AppPraiaPayAdminProps> = ({ onKiosksUpdated }) => {
  // ==========================================================================
  // 1. ESTADO DE AUTENTICAÇÃO E SESSÃO ADMINISTRATIVA
  // ==========================================================================
  const [adminUser, setAdminUser] = useState<AuthenticatedAdminProfile | null>(null);
  const [isCheckingSession, setIsCheckingSession] = useState<boolean>(true);

  // Formulário de Login (nunca armazena senha após o envio)
  const [loginEmail, setLoginEmail] = useState<string>('');
  const [loginPassword, setLoginPassword] = useState<string>('');
  const [isLoggingIn, setIsLoggingIn] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authSuccessNotice, setAuthSuccessNotice] = useState<string | null>(null);
  const [isAccountLocked, setIsAccountLocked] = useState<boolean>(false);

  // Fluxo de Recuperação de Senha Administrativa via OTP ("Esqueci minha senha")
  const [recoveryStep, setRecoveryStep] = useState<'none' | 'request' | 'confirm'>('none');
  const [recoveryEmail, setRecoveryEmail] = useState<string>('');
  const [recoveryOtp, setRecoveryOtp] = useState<string>('');
  const [recoveryNewPassword, setRecoveryNewPassword] = useState<string>('');
  const [recoveryConfirmPassword, setRecoveryConfirmPassword] = useState<string>('');
  const [showRecoveryNewPassword, setShowRecoveryNewPassword] = useState<boolean>(false);
  const [showRecoveryConfirmPassword, setShowRecoveryConfirmPassword] = useState<boolean>(false);
  const [isCheckingRecoveryStatus, setIsCheckingRecoveryStatus] = useState<boolean>(false);
  const [recoveryEmailServiceConfigured, setRecoveryEmailServiceConfigured] = useState<boolean | null>(null);
  const [recoveryServiceNotice, setRecoveryServiceNotice] = useState<string | null>(null);
  const [isSubmittingRecovery, setIsSubmittingRecovery] = useState<boolean>(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [recoveryLocked, setRecoveryLocked] = useState<boolean>(false);
  const [recoveryInfoMessage, setRecoveryInfoMessage] = useState<string | null>(null);

  // Navegação Lateral
  const [activeSection, setActiveSection] = useState<AdminSectionTab>('dashboard');

  // Dados Reais Carregados do Backend
  const [kiosks, setKiosks] = useState<KioskProfile[]>([]);
  const [onboardingRequests, setOnboardingRequests] = useState<KioskOnboardingRequestRecord[]>([]);
  const [auditLogs, setAuditLogs] = useState<AdminAuditLogRecord[]>([]);
  const [statusOverrides, setStatusOverrides] = useState<Record<string, 'ativo' | 'suspenso'>>({});
  const [kioskRequestsUnreadCount, setKioskRequestsUnreadCount] = useState<number>(0);

  // Estados de Carregamento e Feedback Global
  const [isLoadingData, setIsLoadingData] = useState<boolean>(false);
  const [globalFeedback, setGlobalFeedback] = useState<{
    type: 'success' | 'error' | 'warning';
    message: string;
  } | null>(null);

  // ==========================================================================
  // 2. ESTADOS DA GESTÃO DE CADASTROS (ONBOARDING)
  // ==========================================================================
  const [onboardingFilter, setOnboardingFilter] = useState<OnboardingFilterTab>('em_analise');
  const [onboardingSearch, setOnboardingSearch] = useState<string>('');
  const [selectedRequest, setSelectedRequest] = useState<KioskOnboardingRequestRecord | null>(null);
  const [isLoadingRequestDetail, setIsLoadingRequestDetail] = useState<boolean>(false);

  // Nota interna
  const [newInternalNote, setNewInternalNote] = useState<string>('');
  const [isSavingNote, setIsSavingNote] = useState<boolean>(false);

  // Modais de Decisão de Onboarding (Aprovar, Complementar, Reprovar)
  const [onboardingModalMode, setOnboardingModalMode] = useState<
    'approve' | 'request_info' | 'reject' | null
  >(null);
  const [decisionNotes, setDecisionNotes] = useState<string>('');
  const [decisionReason, setDecisionReason] = useState<string>('');
  const [decisionRequestedItems, setDecisionRequestedItems] = useState<string>('');
  const [customManagerPassword, setCustomManagerPassword] = useState<string>('');
  const [isSubmittingDecision, setIsSubmittingDecision] = useState<boolean>(false);
  const [decisionError, setDecisionError] = useState<string | null>(null);

  // Resultado da Aprovação com Credenciais Geradas (exibido apenas 1 vez após aprovação)
  const [approvalResultModal, setApprovalResultModal] =
    useState<ApproveOnboardingApiResponse | null>(null);
  const [copiedCredentialField, setCopiedCredentialField] = useState<string | null>(null);

  // Modal de Novo Pré-Cadastro Interno pelo Administrador (origin: direto_admin)
  const [isNewRequestModalOpen, setIsNewRequestModalOpen] = useState<boolean>(false);
  const [newReqForm, setNewReqForm] = useState({
    kioskName: '',
    legalName: '',
    documentType: 'CNPJ' as 'CNPJ' | 'CPF',
    documentNumber: '',
    beach: '',
    city: '',
    state: 'RJ',
    region: 'Sudeste',
    cep: '',
    street: '',
    number: '',
    neighborhood: '',
    phone: '',
    whatsapp: '',
    email: '',
    managerName: '',
    requestedUmbrellas: 20,
  });
  const [isCreatingNewReq, setIsCreatingNewReq] = useState<boolean>(false);
  const [newReqError, setNewReqError] = useState<string | null>(null);

  // ==========================================================================
  // 3. ESTADOS DA GESTÃO DE QUIOSQUES OPERACIONAIS
  // ==========================================================================
  const [kioskFilter, setKioskFilter] = useState<KioskStatusFilter>('todos');
  const [kioskSearch, setKioskSearch] = useState<string>('');
  const [kioskActionTarget, setKioskActionTarget] = useState<{
    kiosk: KioskProfile;
    action: 'suspend' | 'reactivate' | 'soft_delete';
  } | null>(null);
  const [kioskActionReason, setKioskActionReason] = useState<string>('');
  const [isSubmittingKioskAction, setIsSubmittingKioskAction] = useState<boolean>(false);
  const [kioskActionError, setKioskActionError] = useState<string | null>(null);

  // Estados de recuperação de acesso do proprietário do quiosque (exclusivo superadmin)
  const [recoverTargetKiosk, setRecoverTargetKiosk] = useState<KioskProfile | null>(null);
  const [recoverUsername, setRecoverUsername] = useState<string>('');
  const [recoverOwnerName, setRecoverOwnerName] = useState<string>('');
  const [recoverPassword, setRecoverPassword] = useState<string>('');
  const [recoverConfirmPassword, setRecoverConfirmPassword] = useState<string>('');
  const [recoverJustification, setRecoverJustification] = useState<string>('');
  const [showRecoverPassword, setShowRecoverPassword] = useState<boolean>(false);
  const [isSubmittingRecover, setIsSubmittingRecover] = useState<boolean>(false);
  const [recoverError, setRecoverError] = useState<string | null>(null);
  const [recoverResultModal, setRecoverResultModal] = useState<{
    kiosk: { id: string; code: string; name: string; status: string };
    username: string;
    ownerName: string;
    generatedPassword?: string;
    revokedOwnerAccountsCount: number;
    revokedOwnerUsernames: string[];
  } | null>(null);

  // ==========================================================================
  // 4. ESTADOS DE AUDITORIA E REVOGAÇÃO DE SESSÕES
  // ==========================================================================
  const [auditTargetTypeFilter, setAuditTargetTypeFilter] = useState<string>('');
  const [auditTargetIdFilter, setAuditTargetIdFilter] = useState<string>('');
  const [auditLimitFilter, setAuditLimitFilter] = useState<number>(50);
  const [selectedAuditLog, setSelectedAuditLog] = useState<AdminAuditLogRecord | null>(null);
  const [auditAccessError, setAuditAccessError] = useState<string | null>(null);

  // ==========================================================================
  // 4.1. ESTADOS DE COBRANÇA E INADIMPLÊNCIA (ETAPA E2.1 / E2.2)
  // ==========================================================================
  const [delinquentKiosks, setDelinquentKiosks] = useState<DelinquentKioskEligibility[]>([]);
  const [isLoadingBilling, setIsLoadingBilling] = useState<boolean>(false);
  const [billingError, setBillingError] = useState<string | null>(null);
  const [isEvaluatingDelinquency, setIsEvaluatingDelinquency] = useState<boolean>(false);
  const [selectedBillingKiosk, setSelectedBillingKiosk] =
    useState<DelinquentKioskEligibility | null>(null);
  const [billingDetailCycles, setBillingDetailCycles] = useState<KioskBillingCycleRecord[]>([]);
  const [billingDetailPayments, setBillingDetailPayments] = useState<
    KioskBillingPaymentRecord[]
  >([]);
  const [billingDetailNotices, setBillingDetailNotices] = useState<KioskBillingNoticeRecord[]>([]);
  const [billingDetailStatusInfo, setBillingDetailStatusInfo] = useState<{
    kioskStatus: string;
    billingStatus: KioskBillingStatus;
    suspensionReason: string | null;
  } | null>(null);
  const [isLoadingBillingDetail, setIsLoadingBillingDetail] = useState<boolean>(false);
  const [billingDetailError, setBillingDetailError] = useState<string | null>(null);
  const [billingExportError, setBillingExportError] = useState<string | null>(null);
  const [isExportingBilling, setIsExportingBilling] = useState<'json' | 'csv' | null>(null);
  const [monthlyEligibleKiosks, setMonthlyEligibleKiosks] = useState<MonthlyEligibleKioskItem[]>([]);
  const [isGeneratingBillingCycles, setIsGeneratingBillingCycles] = useState<boolean>(false);
  const [isEvaluatingBillingNotices, setIsEvaluatingBillingNotices] = useState<boolean>(false);
  const [reviewingMonthlyKioskId, setReviewingMonthlyKioskId] = useState<string | null>(null);

  // Modal de Registro Manual de Pagamento de Comissão (Etapa E2.3 — exclusivo superadmin)
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState<boolean>(false);
  const [paymentCycleId, setPaymentCycleId] = useState<string>('');
  const [paymentAmountInput, setPaymentAmountInput] = useState<string>('');
  const [paymentMethodInput, setPaymentMethodInput] = useState<BillingPaymentMethod>('pix');
  const [paymentReferenceInput, setPaymentReferenceInput] = useState<string>('');
  const [paymentNotesInput, setPaymentNotesInput] = useState<string>('');
  const [paymentIdempotencyKey, setPaymentIdempotencyKey] = useState<string>('');
  const [paymentFormError, setPaymentFormError] = useState<string | null>(null);
  const [isSubmittingPayment, setIsSubmittingPayment] = useState<boolean>(false);
  const paymentSubmitLockRef = useRef<boolean>(false);

  // Modal de Revogação de Sessão de Administrador (Superadmin)
  const [isRevokeModalOpen, setIsRevokeModalOpen] = useState<boolean>(false);
  const [revokeTargetAdminId, setRevokeTargetAdminId] = useState<string>('');
  const [revokeJustification, setRevokeJustification] = useState<string>('');
  const [isRevokingSession, setIsRevokingSession] = useState<boolean>(false);

  // Modal de Alteração da Própria Senha Administrativa (nunca persiste senhas)
  const [isChangePasswordModalOpen, setIsChangePasswordModalOpen] = useState<boolean>(false);
  const [currentPasswordInput, setCurrentPasswordInput] = useState<string>('');
  const [newPasswordInput, setNewPasswordInput] = useState<string>('');
  const [confirmPasswordInput, setConfirmPasswordInput] = useState<string>('');
  const [showCurrentPassword, setShowCurrentPassword] = useState<boolean>(false);
  const [showNewPassword, setShowNewPassword] = useState<boolean>(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState<boolean>(false);
  const [isChangingPassword, setIsChangingPassword] = useState<boolean>(false);
  const [changePasswordError, setChangePasswordError] = useState<string | null>(null);

  // ==========================================================================
  // PERMISSÕES DERIVADAS DO PAPEL DO ADMINISTRADOR (VALIDADAS NO BACKEND)
  // ==========================================================================
  const canManageOnboarding = useMemo(() => {
    if (!adminUser) return false;
    return adminUser.role === 'superadmin' || adminUser.role === 'analista_cadastral';
  }, [adminUser]);

  const canManageKiosks = useMemo(() => {
    if (!adminUser) return false;
    return adminUser.role === 'superadmin';
  }, [adminUser]);

  const canViewAuditLogs = useMemo(() => {
    if (!adminUser) return false;
    return adminUser.role === 'superadmin' || adminUser.role === 'auditor_financeiro';
  }, [adminUser]);

  const canViewBilling = useMemo(() => {
    if (!adminUser) return false;
    return adminUser.role === 'superadmin' || adminUser.role === 'auditor_financeiro';
  }, [adminUser]);

  const canEvaluateDelinquency = useMemo(() => {
    if (!adminUser) return false;
    return adminUser.role === 'superadmin';
  }, [adminUser]);

  // ==========================================================================
  // CARREGAMENTO DE DADOS REAIS DO BACKEND
  // ==========================================================================
  const loadDelinquentKiosks = useCallback(async () => {
    setIsLoadingBilling(true);
    setBillingError(null);
    try {
      const [billingRes, eligibleRes] = await Promise.all([
        adminApiClient.getDelinquentKiosks(),
        adminApiClient.getMonthlyEligibleKiosks(),
      ]);
      if (billingRes.success && billingRes.data) {
        setDelinquentKiosks(billingRes.data.delinquentKiosks || []);
      } else {
        setBillingError(
          billingRes.errorMessage || 'Erro ao carregar quiosques inadimplentes.'
        );
      }
      if (eligibleRes.success && eligibleRes.data) {
        setMonthlyEligibleKiosks(eligibleRes.data.eligibleKiosks || []);
      }
    } finally {
      setIsLoadingBilling(false);
    }
  }, []);

  const loadPlatformData = useCallback(
    async (currentAdmin: AuthenticatedAdminProfile) => {
      setIsLoadingData(true);
      setAuditAccessError(null);
      try {
        const [kiosksRes, requestsRes] = await Promise.all([
          adminApiClient.getKiosks(),
          adminApiClient.getOnboardingRequests(),
        ]);

        if (kiosksRes.success && kiosksRes.data?.kiosks) {
          setKiosks(kiosksRes.data.kiosks);
        }

        if (requestsRes.success && requestsRes.data?.requests) {
          setOnboardingRequests(requestsRes.data.requests);
          setSelectedRequest((prev) => {
            if (!prev) return null;
            return requestsRes.data!.requests.find((r) => r.id === prev.id) || prev;
          });
        }

        if (currentAdmin.role === 'superadmin') {
          void adminApiClient.getKioskRequestsUnreadCount().then((unreadRes) => {
            if (unreadRes.success && unreadRes.data) {
              setKioskRequestsUnreadCount(unreadRes.data.unreadCount);
            }
          });
        } else {
          setKioskRequestsUnreadCount(0);
        }

        if (currentAdmin.role === 'superadmin' || currentAdmin.role === 'auditor_financeiro') {
          const [logsRes] = await Promise.all([
            adminApiClient.getAuditLogs({
              targetType: auditTargetTypeFilter || undefined,
              targetId: auditTargetIdFilter || undefined,
              limit: auditLimitFilter,
            }),
            loadDelinquentKiosks(),
          ]);
          if (logsRes.success && logsRes.data?.logs) {
            setAuditLogs(logsRes.data.logs);
          } else if (!logsRes.success) {
            setAuditAccessError(logsRes.errorMessage || 'Erro ao carregar trilha de auditoria.');
          }
        } else {
          setAuditLogs([]);
          setDelinquentKiosks([]);
          setMonthlyEligibleKiosks([]);
          setBillingError(null);
          setSelectedBillingKiosk(null);
          setBillingDetailCycles([]);
          setBillingDetailPayments([]);
          setBillingDetailStatusInfo(null);
          setBillingDetailError(null);
          setBillingExportError(null);
          setIsPaymentModalOpen(false);
          setPaymentFormError(null);
        }
      } finally {
        setIsLoadingData(false);
      }
    },
    [auditTargetTypeFilter, auditTargetIdFilter, auditLimitFilter, loadDelinquentKiosks]
  );

  // Registro de callback de expiração/revogação de sessão e checagem inicial
  useEffect(() => {
    adminApiClient.onSessionInvalidated((reason) => {
      setAdminUser(null);
      setSelectedRequest(null);
      setApprovalResultModal(null);
      setDelinquentKiosks([]);
      setBillingError(null);
      setSelectedBillingKiosk(null);
      setBillingDetailCycles([]);
      setBillingDetailPayments([]);
      setBillingDetailStatusInfo(null);
      setBillingDetailError(null);
      setBillingExportError(null);
      setIsPaymentModalOpen(false);
      setPaymentFormError(null);
      paymentSubmitLockRef.current = false;
      setAuthError(reason);
    });

    const verifyExistingSession = async () => {
      const token = adminApiClient.getToken();
      if (!token) {
        setIsCheckingSession(false);
        return;
      }

      const meRes = await adminApiClient.getMe();
      if (meRes.success && meRes.data?.admin) {
        setAdminUser(meRes.data.admin);
        await loadPlatformData(meRes.data.admin);
      } else {
        adminApiClient.clearToken();
        setAdminUser(null);
        if (meRes.errorMessage) {
          setAuthError(meRes.errorMessage);
        }
      }
      setIsCheckingSession(false);
    };

    verifyExistingSession();

    return () => {
      adminApiClient.onSessionInvalidated(null);
    };
  }, [loadPlatformData]);

  // ==========================================================================
  // HANDLERS DE AUTENTICAÇÃO
  // ==========================================================================
  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthSuccessNotice(null);
    setIsAccountLocked(false);

    const cleanEmail = loginEmail.trim();
    const submittedPassword = loginPassword;
    // Nunca mantém a senha em memória após disparo
    setLoginPassword('');

    if (!cleanEmail || !submittedPassword) {
      setAuthError('Informe o e-mail corporativo e a senha administrativa.');
      return;
    }

    setIsLoggingIn(true);
    try {
      const res = await adminApiClient.login(cleanEmail, submittedPassword);
      if (!res.success || !res.admin) {
        setIsAccountLocked(Boolean(res.locked));
        setAuthError(res.errorMessage || 'Credenciais administrativas inválidas.');
        return;
      }

      setAdminUser(res.admin);
      setGlobalFeedback(null);
      if (res.admin.role === 'auditor_financeiro') {
        setActiveSection('audit');
      } else {
        setActiveSection('dashboard');
      }
      await loadPlatformData(res.admin);
    } finally {
      setIsLoggingIn(false);
    }
  };

  const resetRecoverySecrets = useCallback(() => {
    setRecoveryOtp('');
    setRecoveryNewPassword('');
    setRecoveryConfirmPassword('');
    setShowRecoveryNewPassword(false);
    setShowRecoveryConfirmPassword(false);
  }, []);

  const handleOpenPasswordRecovery = async () => {
    setAuthError(null);
    setAuthSuccessNotice(null);
    setRecoveryError(null);
    setRecoveryInfoMessage(null);
    setRecoveryLocked(false);
    resetRecoverySecrets();
    setRecoveryEmail(loginEmail.trim());
    setRecoveryStep('request');
    setIsCheckingRecoveryStatus(true);
    try {
      const statusRes = await adminApiClient.getPasswordResetStatus();
      if (statusRes.success && statusRes.data) {
        setRecoveryEmailServiceConfigured(statusRes.data.emailServiceConfigured);
        setRecoveryServiceNotice(statusRes.data.notice || null);
      } else {
        setRecoveryEmailServiceConfigured(false);
        setRecoveryServiceNotice(
          'Não foi possível confirmar a disponibilidade do serviço real de e-mail no servidor.'
        );
      }
    } finally {
      setIsCheckingRecoveryStatus(false);
    }
  };

  const handleClosePasswordRecovery = () => {
    resetRecoverySecrets();
    setRecoveryError(null);
    setRecoveryInfoMessage(null);
    setRecoveryLocked(false);
    setRecoveryStep('none');
  };

  const recoveryPasswordChecks = useMemo(() => {
    const minLength = recoveryNewPassword.length >= 10;
    const hasUpper = /[A-Z]/.test(recoveryNewPassword);
    const hasLower = /[a-z]/.test(recoveryNewPassword);
    const hasNumber = /[0-9]/.test(recoveryNewPassword);
    const hasSpecial = /[^A-Za-z0-9]/.test(recoveryNewPassword);
    const matchesConfirm =
      recoveryConfirmPassword.length > 0 && recoveryNewPassword === recoveryConfirmPassword;
    const hasValidOtp = /^\d{6}$/.test(recoveryOtp.trim());
    return {
      minLength,
      hasUpper,
      hasLower,
      hasNumber,
      hasSpecial,
      matchesConfirm,
      hasValidOtp,
      allValid:
        hasValidOtp &&
        minLength &&
        hasUpper &&
        hasLower &&
        hasNumber &&
        hasSpecial &&
        matchesConfirm,
    };
  }, [recoveryNewPassword, recoveryConfirmPassword, recoveryOtp]);

  const handleRequestRecoveryOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setRecoveryError(null);
    setRecoveryInfoMessage(null);
    setRecoveryLocked(false);

    const cleanEmail = recoveryEmail.trim();
    if (!cleanEmail) {
      setRecoveryError('Informe o e-mail administrativo cadastrado.');
      return;
    }

    setIsSubmittingRecovery(true);
    try {
      const res = await adminApiClient.requestPasswordReset(cleanEmail);
      if (res.emailServiceConfigured === false) {
        setRecoveryEmailServiceConfigured(false);
      }
      if (!res.success) {
        setRecoveryLocked(Boolean(res.locked));
        setRecoveryError(
          res.errorMessage || 'Não foi possível enviar o código OTP de recuperação.'
        );
        return;
      }

      setRecoveryInfoMessage(
        res.message ||
          'Se o e-mail informado estiver cadastrado e ativo, um código OTP de uso único foi enviado.'
      );
      setRecoveryStep('confirm');
    } finally {
      setIsSubmittingRecovery(false);
    }
  };

  const handleConfirmPasswordRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    setRecoveryError(null);
    setRecoveryLocked(false);

    const cleanEmail = recoveryEmail.trim();
    const cleanOtp = recoveryOtp.trim();
    const newPass = recoveryNewPassword;
    const confirmPass = recoveryConfirmPassword;

    if (!cleanEmail || !/^\d{6}$/.test(cleanOtp)) {
      setRecoveryError('Informe o e-mail cadastrado e o código OTP de 6 dígitos.');
      return;
    }
    if (newPass !== confirmPass) {
      setRecoveryError('A confirmação da nova senha não coincide com a nova senha.');
      return;
    }

    setIsSubmittingRecovery(true);
    try {
      const res = await adminApiClient.confirmPasswordReset({
        email: cleanEmail,
        otpCode: cleanOtp,
        newPassword: newPass,
        confirmPassword: confirmPass,
      });

      if (!res.success) {
        setRecoveryLocked(Boolean(res.locked));
        setRecoveryError(res.errorMessage || 'Não foi possível concluir a redefinição de senha.');
        return;
      }

      resetRecoverySecrets();
      setLoginEmail(cleanEmail);
      setLoginPassword('');
      setRecoveryStep('none');
      setAuthError(null);
      setIsAccountLocked(false);
      setAuthSuccessNotice(
        res.message ||
          'Senha administrativa redefinida com sucesso. Todas as sessões anteriores foram invalidadas; faça login com a nova senha.'
      );
    } finally {
      setIsSubmittingRecovery(false);
    }
  };

  const handleLogout = async () => {
    await adminApiClient.logout();
    setAdminUser(null);
    setSelectedRequest(null);
    setApprovalResultModal(null);
    setKiosks([]);
    setOnboardingRequests([]);
    setAuditLogs([]);
    setDelinquentKiosks([]);
    setBillingError(null);
    setSelectedBillingKiosk(null);
    setBillingDetailCycles([]);
    setBillingDetailPayments([]);
    setBillingDetailStatusInfo(null);
    setBillingDetailError(null);
    setBillingExportError(null);
    setIsPaymentModalOpen(false);
    setPaymentFormError(null);
    paymentSubmitLockRef.current = false;
    setAuthError(null);
    setGlobalFeedback(null);
  };

  const handleRevokeAdminSessions = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!revokeTargetAdminId.trim()) return;
    setIsRevokingSession(true);
    try {
      const res = await adminApiClient.revokeAdminSessions(
        revokeTargetAdminId.trim(),
        revokeJustification.trim() || undefined
      );
      if (!res.success) {
        setGlobalFeedback({
          type: 'error',
          message: res.errorMessage || 'Não foi possível revogar as sessões do administrador.',
        });
      } else {
        setGlobalFeedback({
          type: 'success',
          message: res.message || 'Sessões revogadas com sucesso.',
        });
        setIsRevokeModalOpen(false);
        setRevokeTargetAdminId('');
        setRevokeJustification('');
        // Se revogou a própria sessão, valida imediatamente com o backend
        if (adminUser && revokeTargetAdminId.trim() === adminUser.id) {
          await adminApiClient.getMe();
        } else if (adminUser) {
          await loadPlatformData(adminUser);
        }
      }
    } finally {
      setIsRevokingSession(false);
    }
  };

  const resetChangePasswordFields = useCallback(() => {
    setCurrentPasswordInput('');
    setNewPasswordInput('');
    setConfirmPasswordInput('');
    setShowCurrentPassword(false);
    setShowNewPassword(false);
    setShowConfirmPassword(false);
  }, []);

  const handleOpenChangePasswordModal = () => {
    resetChangePasswordFields();
    setChangePasswordError(null);
    setIsChangePasswordModalOpen(true);
  };

  const handleCloseChangePasswordModal = () => {
    resetChangePasswordFields();
    setChangePasswordError(null);
    setIsChangePasswordModalOpen(false);
  };

  const passwordValidationChecks = useMemo(() => {
    const hasCurrent = currentPasswordInput.length > 0;
    const minLength = newPasswordInput.length >= 10;
    const hasUpper = /[A-Z]/.test(newPasswordInput);
    const hasLower = /[a-z]/.test(newPasswordInput);
    const hasNumber = /[0-9]/.test(newPasswordInput);
    const hasSpecial = /[^A-Za-z0-9]/.test(newPasswordInput);
    const notSameAsCurrent =
      newPasswordInput.length > 0 &&
      (currentPasswordInput.length === 0 || newPasswordInput !== currentPasswordInput);
    const matchesConfirm =
      confirmPasswordInput.length > 0 && newPasswordInput === confirmPasswordInput;

    const allValid =
      hasCurrent &&
      minLength &&
      hasUpper &&
      hasLower &&
      hasNumber &&
      hasSpecial &&
      newPasswordInput !== currentPasswordInput &&
      matchesConfirm;

    return {
      hasCurrent,
      minLength,
      hasUpper,
      hasLower,
      hasNumber,
      hasSpecial,
      notSameAsCurrent,
      matchesConfirm,
      allValid,
    };
  }, [currentPasswordInput, newPasswordInput, confirmPasswordInput]);

  const handleChangePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordValidationChecks.allValid || isChangingPassword) {
      return;
    }

    const submittedCurrent = currentPasswordInput;
    const submittedNew = newPasswordInput;
    const submittedConfirm = confirmPasswordInput;

    setChangePasswordError(null);
    setIsChangingPassword(true);

    try {
      const res = await adminApiClient.changePassword({
        currentPassword: submittedCurrent,
        newPassword: submittedNew,
        confirmPassword: submittedConfirm,
      });

      // Limpa os campos de senha imediatamente após a resposta da operação
      resetChangePasswordFields();

      if (!res.success || !res.data?.admin || !res.data?.token) {
        setChangePasswordError(
          res.errorMessage || 'Não foi possível alterar a senha administrativa.'
        );
        return;
      }

      const updatedAdmin = res.data.admin;
      setAdminUser(updatedAdmin);
      setIsChangePasswordModalOpen(false);
      setGlobalFeedback({
        type: 'success',
        message:
          res.data.message ||
          'Senha administrativa alterada com sucesso. Sessões anteriores foram invalidadas.',
      });
      await loadPlatformData(updatedAdmin);
    } finally {
      setIsChangingPassword(false);
    }
  };

  // ==========================================================================
  // RESOLUÇÃO REAL DE STATUS E DATA DE CADASTRO DOS QUIOSQUES
  // ==========================================================================
  const resolveKioskStatus = useCallback(
    (kiosk: KioskProfile): 'ativo' | 'suspenso' | 'inconsistente' => {
      // Prioridade 1: Override de ação imediata realizada pelo administrador na sessão atual
      if (statusOverrides[kiosk.id]) {
        return statusOverrides[kiosk.id];
      }
      // Prioridade 2: Status oficial retornado diretamente da coluna do banco de dados
      if (kiosk.status === 'ativo') {
        return 'ativo';
      }
      if (kiosk.status === 'suspenso') {
        return 'suspenso';
      }
      // Se status ausente ou inválido, NÃO assume ativo — marca estritamente como inconsistente
      return 'inconsistente';
    },
    [statusOverrides]
  );

  const resolveKioskRegistrationDate = useCallback(
    (kiosk: KioskProfile): string => {
      const rawCreatedAt = (kiosk as any).createdAt ?? (kiosk as any).created_at;
      if (typeof rawCreatedAt === 'number' && Number.isFinite(rawCreatedAt) && rawCreatedAt > 0) {
        const formatted = getBrazilDisplayDateStr(rawCreatedAt);
        if (formatted) return formatted;
      }
      return 'Data não informada';
    },
    []
  );

  // ==========================================================================
  // INDICADORES REAIS DO DASHBOARD (OBTIDOS DIRETAMENTE DO BACKEND)
  // ==========================================================================
  const dashboardMetrics = useMemo(() => {
    const totalKiosks = kiosks.length;
    let activeKiosksCount = 0;
    let suspendedKiosksCount = 0;
    let inconsistentKiosksCount = 0;

    for (const k of kiosks) {
      const st = resolveKioskStatus(k);
      if (st === 'suspenso') {
        suspendedKiosksCount++;
      } else if (st === 'ativo') {
        activeKiosksCount++;
      } else {
        inconsistentKiosksCount++;
      }
    }

    const inAnalysisCount = onboardingRequests.filter(
      (r) => r.status === 'em_analise' || r.status === 'pre_cadastro'
    ).length;
    const pendingDocsCount = onboardingRequests.filter(
      (r) => r.status === 'pendente_documentos'
    ).length;
    const approvedRequestsCount = onboardingRequests.filter(
      (r) => r.status === 'aprovado'
    ).length;
    const rejectedRequestsCount = onboardingRequests.filter(
      (r) => r.status === 'reprovado' || r.status === 'rejeitado'
    ).length;

    return {
      totalKiosks,
      activeKiosksCount,
      suspendedKiosksCount,
      inconsistentKiosksCount,
      inAnalysisCount,
      pendingDocsCount,
      approvedRequestsCount,
      rejectedRequestsCount,
    };
  }, [kiosks, onboardingRequests, resolveKioskStatus]);

  // ==========================================================================
  // FILTROS E BUSCA — ONBOARDING E QUIOSQUES
  // ==========================================================================
  const filteredOnboardingRequests = useMemo(() => {
    return onboardingRequests.filter((req) => {
      if (onboardingFilter === 'em_analise') {
        if (req.status !== 'em_analise' && req.status !== 'pre_cadastro') return false;
      } else if (onboardingFilter === 'pendente_documentos') {
        if (req.status !== 'pendente_documentos') return false;
      } else if (onboardingFilter === 'aprovado') {
        if (req.status !== 'aprovado') return false;
      } else if (onboardingFilter === 'reprovado') {
        if (req.status !== 'reprovado' && req.status !== 'rejeitado') return false;
      }

      if (onboardingSearch.trim()) {
        const q = onboardingSearch.trim().toLowerCase();
        const match =
          req.protocol?.toLowerCase().includes(q) ||
          req.kioskName.toLowerCase().includes(q) ||
          (req.legalName || '').toLowerCase().includes(q) ||
          (req.documentNumber || '').toLowerCase().includes(q) ||
          req.managerName.toLowerCase().includes(q) ||
          req.email.toLowerCase().includes(q) ||
          req.beach.toLowerCase().includes(q) ||
          req.city.toLowerCase().includes(q);
        if (!match) return false;
      }
      return true;
    });
  }, [onboardingRequests, onboardingFilter, onboardingSearch]);

  const filteredKiosks = useMemo(() => {
    return kiosks.filter((k) => {
      const st = resolveKioskStatus(k);
      if (kioskFilter !== 'todos' && st !== kioskFilter) {
        return false;
      }
      if (kioskSearch.trim()) {
        const q = kioskSearch.trim().toLowerCase();
        const match =
          k.name.toLowerCase().includes(q) ||
          k.code.toLowerCase().includes(q) ||
          k.managerName.toLowerCase().includes(q) ||
          (k.documentNumber || '').toLowerCase().includes(q) ||
          k.beach.toLowerCase().includes(q) ||
          k.city.toLowerCase().includes(q);
        if (!match) return false;
      }
      return true;
    });
  }, [kiosks, kioskFilter, kioskSearch, resolveKioskStatus]);

  // ==========================================================================
  // HANDLERS DE GESTÃO DE CADASTROS (ONBOARDING)
  // ==========================================================================
  const handleSelectOnboardingRequest = async (reqItem: KioskOnboardingRequestRecord) => {
    setSelectedRequest(reqItem);
    setNewInternalNote('');
    setIsLoadingRequestDetail(true);
    try {
      const detailRes = await adminApiClient.getOnboardingRequestById(reqItem.id);
      if (detailRes.success && detailRes.data?.request) {
        setSelectedRequest(detailRes.data.request);
      }
    } finally {
      setIsLoadingRequestDetail(false);
    }
  };

  const handleAddInternalNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRequest || !newInternalNote.trim() || !canManageOnboarding) return;
    setIsSavingNote(true);
    try {
      const res = await adminApiClient.addInternalNote(selectedRequest.id, newInternalNote.trim());
      if (!res.success || !res.data?.request) {
        setGlobalFeedback({
          type: 'error',
          message: res.errorMessage || 'Erro ao salvar observação interna.',
        });
        return;
      }
      setSelectedRequest(res.data.request);
      setNewInternalNote('');
      setGlobalFeedback({
        type: 'success',
        message: res.data.message || 'Observação interna registrada com sucesso.',
      });
      if (adminUser) {
        await loadPlatformData(adminUser);
      }
    } finally {
      setIsSavingNote(false);
    }
  };

  const openDecisionModal = (mode: 'approve' | 'request_info' | 'reject') => {
    setOnboardingModalMode(mode);
    setDecisionNotes('');
    setDecisionReason('');
    setDecisionRequestedItems('');
    setCustomManagerPassword('');
    setDecisionError(null);
  };

  const handleConfirmOnboardingDecision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRequest || !onboardingModalMode || !adminUser) return;
    setDecisionError(null);

    if (onboardingModalMode === 'request_info' && !decisionNotes.trim()) {
      setDecisionError('Informe as orientações sobre os documentos ou dados pendentes.');
      return;
    }

    if (onboardingModalMode === 'reject' && !decisionReason.trim()) {
      setDecisionError('A justificativa formal da reprovação é obrigatória.');
      return;
    }

    setIsSubmittingDecision(true);
    try {
      if (onboardingModalMode === 'approve') {
        const res = await adminApiClient.approveOnboardingRequest(
          selectedRequest.id,
          decisionNotes.trim() || undefined,
          customManagerPassword.trim() || undefined
        );
        // Limpa eventual senha customizada da memória imediatamente
        setCustomManagerPassword('');

        if (!res.success) {
          setDecisionError(res.errorMessage || 'Não foi possível aprovar a solicitação.');
          return;
        }

        setOnboardingModalMode(null);
        if (res.request) {
          setSelectedRequest(res.request);
        }
        if (res.kiosk) {
          setStatusOverrides((prev) => ({ ...prev, [res.kiosk!.id]: 'ativo' }));
        }
        setApprovalResultModal(res);
        setGlobalFeedback({
          type: 'success',
          message:
            res.message ||
            `Solicitação ${selectedRequest.protocol} aprovada e quiosque ativado com sucesso.`,
        });
        await loadPlatformData(adminUser);
        if (onKiosksUpdated) onKiosksUpdated();
      } else if (onboardingModalMode === 'request_info') {
        const itemsList = decisionRequestedItems
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);

        const res = await adminApiClient.requestOnboardingInfo(
          selectedRequest.id,
          decisionNotes.trim(),
          itemsList.length > 0 ? itemsList : undefined
        );

        if (!res.success || !res.data?.request) {
          setDecisionError(
            res.errorMessage || 'Não foi possível registrar o pedido de complementação.'
          );
          return;
        }

        setOnboardingModalMode(null);
        setSelectedRequest(res.data.request);
        setGlobalFeedback({
          type: 'success',
          message:
            res.data.message ||
            `Solicitação ${selectedRequest.protocol} movida para Aguardando Complementação.`,
        });
        await loadPlatformData(adminUser);
      } else if (onboardingModalMode === 'reject') {
        const res = await adminApiClient.rejectOnboardingRequest(
          selectedRequest.id,
          decisionReason.trim(),
          decisionNotes.trim() || undefined
        );

        if (!res.success || !res.data?.request) {
          setDecisionError(res.errorMessage || 'Não foi possível reprovar a solicitação.');
          return;
        }

        setOnboardingModalMode(null);
        setSelectedRequest(res.data.request);
        setGlobalFeedback({
          type: 'success',
          message: res.data.message || `Solicitação ${selectedRequest.protocol} reprovada.`,
        });
        await loadPlatformData(adminUser);
      }
    } finally {
      setIsSubmittingDecision(false);
    }
  };

  const handleCreateInternalRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminUser) return;
    setNewReqError(null);

    if (
      !newReqForm.kioskName.trim() ||
      !newReqForm.beach.trim() ||
      !newReqForm.city.trim() ||
      !newReqForm.state.trim() ||
      !newReqForm.phone.trim() ||
      !newReqForm.email.trim() ||
      !newReqForm.managerName.trim()
    ) {
      setNewReqError('Preencha todos os campos obrigatórios marcados com asterisco (*).');
      return;
    }

    setIsCreatingNewReq(true);
    try {
      const res = await adminApiClient.createInternalOnboardingRequest({
        kioskName: newReqForm.kioskName.trim(),
        legalName: newReqForm.legalName.trim() || undefined,
        documentType: newReqForm.documentType,
        documentNumber: newReqForm.documentNumber.trim() || undefined,
        beach: newReqForm.beach.trim(),
        city: newReqForm.city.trim(),
        state: newReqForm.state.trim(),
        region: newReqForm.region,
        cep: newReqForm.cep.trim() || undefined,
        street: newReqForm.street.trim() || undefined,
        number: newReqForm.number.trim() || undefined,
        neighborhood: newReqForm.neighborhood.trim() || undefined,
        phone: newReqForm.phone.trim(),
        whatsapp: newReqForm.whatsapp.trim() || undefined,
        email: newReqForm.email.trim(),
        managerName: newReqForm.managerName.trim(),
        requestedUmbrellas: Number(newReqForm.requestedUmbrellas) || 20,
      });

      if (!res.success || !res.data) {
        setNewReqError(res.errorMessage || 'Falha ao registrar solicitação na fila de análise.');
        return;
      }

      setIsNewRequestModalOpen(false);
      setNewReqForm({
        kioskName: '',
        legalName: '',
        documentType: 'CNPJ',
        documentNumber: '',
        beach: '',
        city: '',
        state: 'RJ',
        region: 'Sudeste',
        cep: '',
        street: '',
        number: '',
        neighborhood: '',
        phone: '',
        whatsapp: '',
        email: '',
        managerName: '',
        requestedUmbrellas: 20,
      });
      setOnboardingFilter('em_analise');
      setGlobalFeedback({
        type: 'success',
        message: `Solicitação interna registrada na fila de análise com protocolo ${res.data.protocol}.`,
      });
      await loadPlatformData(adminUser);
    } finally {
      setIsCreatingNewReq(false);
    }
  };

  // ==========================================================================
  // HANDLERS DE GESTÃO DE QUIOSQUES (SUSPENSÃO, REATIVAÇÃO, SOFT DELETE)
  // ==========================================================================
  const handleConfirmKioskAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!kioskActionTarget || !adminUser) return;
    setKioskActionError(null);

    const { kiosk, action } = kioskActionTarget;

    if (action === 'suspend' && !kioskActionReason.trim()) {
      setKioskActionError('O motivo da suspensão operacional é obrigatório.');
      return;
    }

    setIsSubmittingKioskAction(true);
    try {
      if (action === 'suspend') {
        const res = await adminApiClient.suspendKiosk(kiosk.id, kioskActionReason.trim());
        if (!res.success) {
          setKioskActionError(res.errorMessage || 'Não foi possível suspender o quiosque.');
          return;
        }
        setStatusOverrides((prev) => ({ ...prev, [kiosk.id]: 'suspenso' }));
        setKioskActionTarget(null);
        setKioskActionReason('');
        setGlobalFeedback({
          type: 'success',
          message: res.data?.message || `Quiosque "${kiosk.name}" suspenso com sucesso.`,
        });
        await loadPlatformData(adminUser);
        if (onKiosksUpdated) onKiosksUpdated();
      } else if (action === 'reactivate') {
        const res = await adminApiClient.reactivateKiosk(
          kiosk.id,
          kioskActionReason.trim() || undefined
        );
        if (!res.success) {
          setKioskActionError(res.errorMessage || 'Não foi possível reativar o quiosque.');
          return;
        }
        setStatusOverrides((prev) => ({ ...prev, [kiosk.id]: 'ativo' }));
        setKioskActionTarget(null);
        setKioskActionReason('');
        setGlobalFeedback({
          type: 'success',
          message: res.data?.message || `Quiosque "${kiosk.name}" reativado com sucesso.`,
        });
        await loadPlatformData(adminUser);
        if (onKiosksUpdated) onKiosksUpdated();
      } else if (action === 'soft_delete') {
        const res = await adminApiClient.softDeleteKiosk(
          kiosk.id,
          kioskActionReason.trim() || 'Exclusão lógica administrativa'
        );
        if (!res.success) {
          setKioskActionError(
            res.errorMessage || 'Não foi possível realizar a exclusão lógica do quiosque.'
          );
          return;
        }
        setKioskActionTarget(null);
        setKioskActionReason('');
        setGlobalFeedback({
          type: 'success',
          message: res.data?.message || `Quiosque "${kiosk.name}" excluído logicamente.`,
        });
        await loadPlatformData(adminUser);
        if (onKiosksUpdated) onKiosksUpdated();
      }
    } finally {
      setIsSubmittingKioskAction(false);
    }
  };

  const handleOpenRecoverModal = (kiosk: KioskProfile) => {
    setRecoverError(null);
    setRecoverUsername('');
    setRecoverOwnerName(kiosk.managerName || '');
    setRecoverPassword('');
    setRecoverConfirmPassword('');
    setRecoverJustification('');
    setShowRecoverPassword(false);
    setRecoverTargetKiosk(kiosk);
  };

  const handleCloseRecoverModal = () => {
    setRecoverTargetKiosk(null);
    setRecoverUsername('');
    setRecoverOwnerName('');
    setRecoverPassword('');
    setRecoverConfirmPassword('');
    setRecoverJustification('');
    setShowRecoverPassword(false);
    setRecoverError(null);
  };

  const handleSubmitRecoverKioskAccess = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!recoverTargetKiosk || !adminUser) return;
    setRecoverError(null);

    const justification = recoverJustification.trim();
    if (justification.length < 3) {
      setRecoverError('Informe uma justificativa administrativa válida (mínimo 3 caracteres).');
      return;
    }

    const customUsername = recoverUsername.trim().toLowerCase();
    if (customUsername && !/^[a-z0-9._-]{3,50}$/.test(customUsername)) {
      setRecoverError(
        'O usuário deve ter entre 3 e 50 caracteres e conter apenas letras minúsculas, números, ponto, hífen ou sublinhado.'
      );
      return;
    }

    const customPassword = recoverPassword;
    if (customPassword.length > 0) {
      const hasMin = customPassword.length >= 10;
      const hasUpper = /[A-Z]/.test(customPassword);
      const hasLower = /[a-z]/.test(customPassword);
      const hasDigit = /[0-9]/.test(customPassword);
      const hasSpecial = /[^A-Za-z0-9]/.test(customPassword);
      if (!hasMin || !hasUpper || !hasLower || !hasDigit || !hasSpecial) {
        setRecoverError(
          'A nova senha deve ter no mínimo 10 caracteres, incluindo letra maiúscula, minúscula, número e caractere especial.'
        );
        return;
      }
      if (customPassword !== recoverConfirmPassword) {
        setRecoverError('A confirmação da nova senha não confere.');
        return;
      }
    }

    setIsSubmittingRecover(true);
    try {
      const res = await adminApiClient.recoverKioskAccess(recoverTargetKiosk.id, {
        username: customUsername || undefined,
        password: customPassword.length > 0 ? customPassword : undefined,
        name: recoverOwnerName.trim() || undefined,
        justification,
      });

      if (!res.success || !res.data) {
        setRecoverError(res.errorMessage || 'Não foi possível recuperar o acesso do quiosque.');
        return;
      }

      const targetName = recoverTargetKiosk.name;
      // Limpa imediatamente as senhas da memória do formulário
      handleCloseRecoverModal();

      setRecoverResultModal({
        kiosk: res.data.kiosk,
        username: res.data.operator.username,
        ownerName: res.data.operator.name,
        generatedPassword: res.data.generatedPassword,
        revokedOwnerAccountsCount: res.data.revokedOwnerAccountsCount,
        revokedOwnerUsernames: res.data.revokedOwnerUsernames || [],
      });

      setGlobalFeedback({
        type: 'success',
        message:
          res.data.message ||
          `Acesso do quiosque "${targetName}" recuperado com sucesso.`,
      });
      await loadPlatformData(adminUser);
      if (onKiosksUpdated) onKiosksUpdated();
    } finally {
      setIsSubmittingRecover(false);
    }
  };

  const handleEvaluateDelinquency = async () => {
    if (!adminUser || !canEvaluateDelinquency || isEvaluatingDelinquency) return;
    setIsEvaluatingDelinquency(true);
    setBillingError(null);
    try {
      const res = await adminApiClient.evaluateDelinquency();
      if (!res.success || !res.data) {
        const errMsg =
          res.errorMessage || 'Não foi possível atualizar a avaliação de inadimplência.';
        setBillingError(errMsg);
        setGlobalFeedback({
          type: 'error',
          message: errMsg,
        });
        return;
      }

      const { eligibleKiosksCount, suspendedCount, alreadySuspendedCount, outcomes } = res.data;
      const newOverrides: Record<string, 'ativo' | 'suspenso'> = {};
      for (const outcome of outcomes || []) {
        if (outcome.newOperationalStatus === 'suspenso') {
          newOverrides[outcome.kioskId] = 'suspenso';
        }
      }
      if (Object.keys(newOverrides).length > 0) {
        setStatusOverrides((prev) => ({ ...prev, ...newOverrides }));
      }

      setGlobalFeedback({
        type: 'success',
        message:
          eligibleKiosksCount === 0
            ? 'Avaliação concluída: nenhum quiosque elegível à suspensão por inadimplência.'
            : `Avaliação concluída: ${eligibleKiosksCount} elegível(is), ${suspendedCount} suspenso(s) nesta execução e ${alreadySuspendedCount} já suspenso(s).`,
      });

      await loadPlatformData(adminUser);
      if (suspendedCount > 0 && onKiosksUpdated) {
        onKiosksUpdated();
      }
    } finally {
      setIsEvaluatingDelinquency(false);
    }
  };

  const handleGenerateBillingCycles = async () => {
    if (!adminUser || !canEvaluateDelinquency || isGeneratingBillingCycles) return;
    setIsGeneratingBillingCycles(true);
    try {
      const res = await adminApiClient.generateBillingCycles();
      if (!res.success || !res.data) {
        setGlobalFeedback({
          type: 'error',
          message: res.errorMessage || 'Não foi possível gerar os ciclos de cobrança.',
        });
        return;
      }
      setGlobalFeedback({
        type: 'success',
        message: `Motor executado (${res.data.asOfDate}): ${res.data.createdCount} ciclo(s) criado(s), ${res.data.updatedCount} atualizado(s) e ${res.data.unchangedCount} inalterado(s).`,
      });
      await loadPlatformData(adminUser);
    } finally {
      setIsGeneratingBillingCycles(false);
    }
  };

  const handleReviewMonthlyEligibility = async (
    kioskId: string,
    decision: MonthlyEligibilityDecision
  ) => {
    if (!adminUser || !canEvaluateDelinquency || reviewingMonthlyKioskId) return;
    setReviewingMonthlyKioskId(kioskId);
    try {
      const res = await adminApiClient.reviewKioskMonthlyBillingEligibility(kioskId, {
        decision,
      });
      if (!res.success || !res.data) {
        setGlobalFeedback({
          type: 'error',
          message: res.errorMessage || 'Não foi possível registrar a revisão de periodicidade.',
        });
        return;
      }
      setGlobalFeedback({
        type: 'success',
        message: res.data.effectiveNote,
      });
      await loadPlatformData(adminUser);
    } finally {
      setReviewingMonthlyKioskId(null);
    }
  };

  const loadKioskBillingDetails = useCallback(async (kioskItem: DelinquentKioskEligibility) => {
    setIsLoadingBillingDetail(true);
    setBillingDetailError(null);
    try {
      const [cyclesRes, paymentsRes, noticesRes] = await Promise.all([
        adminApiClient.getKioskBillingCycles(kioskItem.kioskId),
        adminApiClient.getKioskBillingPayments(kioskItem.kioskId),
        adminApiClient.getKioskBillingNotices(kioskItem.kioskId),
      ]);

      if (!cyclesRes.success || !cyclesRes.data) {
        setBillingDetailError(
          cyclesRes.errorMessage || 'Não foi possível carregar os ciclos de cobrança do quiosque.'
        );
        return;
      }

      if (!paymentsRes.success || !paymentsRes.data) {
        setBillingDetailError(
          paymentsRes.errorMessage ||
            'Não foi possível carregar o histórico de pagamentos do quiosque.'
        );
        return;
      }

      setBillingDetailCycles(cyclesRes.data.cycles || []);
      setBillingDetailStatusInfo({
        kioskStatus: cyclesRes.data.kioskStatus,
        billingStatus: cyclesRes.data.billingStatus,
        suspensionReason: cyclesRes.data.suspensionReason,
      });
      setBillingDetailPayments(paymentsRes.data.payments || []);
      if (noticesRes.success && noticesRes.data) {
        setBillingDetailNotices(noticesRes.data.notices || []);
      } else {
        setBillingDetailNotices([]);
      }
    } finally {
      setIsLoadingBillingDetail(false);
    }
  }, []);

  const handleEvaluateBillingNotices = async (options?: {
    kioskId?: string;
    retryFailed?: boolean;
  }) => {
    if (!adminUser || !canEvaluateDelinquency || isEvaluatingBillingNotices) return;
    setIsEvaluatingBillingNotices(true);
    try {
      const res = await adminApiClient.evaluateBillingNotices({
        kioskId: options?.kioskId,
        retryFailed: options?.retryFailed,
      });
      if (!res.success || !res.data) {
        setGlobalFeedback({
          type: 'error',
          message: res.errorMessage || 'Não foi possível avaliar os avisos de cobrança.',
        });
        return;
      }
      const d = res.data;
      setGlobalFeedback({
        type: d.failedCount > 0 ? 'warning' : 'success',
        message: `Avisos avaliados (${d.asOfDate}): ${d.createdCount} novo(s), ${d.sentCount} enviado(s), ${d.failedCount} falha(s) e ${d.unconfiguredCount} sem envio externo ativo.`,
      });
      await loadPlatformData(adminUser);
      if (selectedBillingKiosk) {
        await loadKioskBillingDetails(selectedBillingKiosk);
      }
    } finally {
      setIsEvaluatingBillingNotices(false);
    }
  };

  const handleSelectBillingKiosk = async (kioskItem: DelinquentKioskEligibility) => {
    if (!canViewBilling) return;
    setSelectedBillingKiosk(kioskItem);
    setBillingDetailCycles([]);
    setBillingDetailPayments([]);
    setBillingDetailNotices([]);
    setBillingDetailStatusInfo(null);
    setBillingExportError(null);
    await loadKioskBillingDetails(kioskItem);
  };

  const handleBackToDelinquentList = () => {
    setSelectedBillingKiosk(null);
    setBillingDetailCycles([]);
    setBillingDetailPayments([]);
    setBillingDetailNotices([]);
    setBillingDetailStatusInfo(null);
    setBillingDetailError(null);
    setBillingExportError(null);
    setIsPaymentModalOpen(false);
    setPaymentFormError(null);
  };

  const handleRefreshWorkspaceData = async () => {
    if (!adminUser) return;
    if (canViewBilling && selectedBillingKiosk) {
      await Promise.all([
        loadPlatformData(adminUser),
        loadKioskBillingDetails(selectedBillingKiosk),
      ]);
      return;
    }
    await loadPlatformData(adminUser);
  };

  const handleExportKioskBilling = async (format: 'json' | 'csv') => {
    if (!canViewBilling || !selectedBillingKiosk || isExportingBilling) return;
    setIsExportingBilling(format);
    setBillingExportError(null);
    try {
      if (format === 'json') {
        const res = await adminApiClient.exportKioskBillingJson(selectedBillingKiosk.kioskId);
        if (!res.success || !res.data) {
          const msg = res.errorMessage || 'Não foi possível exportar o extrato JSON do quiosque.';
          setBillingExportError(msg);
          setGlobalFeedback({ type: 'error', message: msg });
          return;
        }
        const filename = res.data.filename || `praiapay-financeiro-${selectedBillingKiosk.kioskId}.json`;
        triggerFileDownload(
          JSON.stringify(res.data, null, 2),
          filename,
          'application/json;charset=utf-8'
        );
        setGlobalFeedback({
          type: 'success',
          message: `Exportação JSON concluída (${filename}).`,
        });
      } else {
        const res = await adminApiClient.exportKioskBillingCsv(selectedBillingKiosk.kioskId);
        if (!res.success || !res.data) {
          const msg = res.errorMessage || 'Não foi possível exportar o extrato CSV do quiosque.';
          setBillingExportError(msg);
          setGlobalFeedback({ type: 'error', message: msg });
          return;
        }
        const filename = res.data.filename || `praiapay-financeiro-${selectedBillingKiosk.kioskId}.csv`;
        triggerFileDownload(
          res.data.csvContent,
          filename,
          res.data.contentType || 'text/csv;charset=utf-8'
        );
        setGlobalFeedback({
          type: 'success',
          message: `Exportação CSV concluída (${filename}).`,
        });
      }
    } finally {
      setIsExportingBilling(null);
    }
  };

  const billingDetailTotals = useMemo(() => {
    let totalDueCents = 0;
    let totalPaidCents = 0;
    let totalRemainingCents = 0;
    for (const cycle of billingDetailCycles) {
      if (cycle.status === 'cancelado') continue;
      totalDueCents += Math.round((Number(cycle.netCommissionDue) || 0) * 100);
      totalPaidCents += Math.round((Number(cycle.paidAmount) || 0) * 100);
      totalRemainingCents += Math.round((Number(cycle.remainingAmount) || 0) * 100);
    }
    return {
      totalDue: totalDueCents / 100,
      totalPaid: totalPaidCents / 100,
      totalRemaining: totalRemainingCents / 100,
    };
  }, [billingDetailCycles]);

  const selectedBillingKioskProfile = useMemo(() => {
    if (!selectedBillingKiosk) return null;
    return kiosks.find((k) => k.id === selectedBillingKiosk.kioskId) || null;
  }, [kiosks, selectedBillingKiosk]);

  const openPayableCycles = useMemo(() => {
    return billingDetailCycles
      .filter(
        (cycle) =>
          cycle.status !== 'cancelado' &&
          Math.round((Number(cycle.remainingAmount) || 0) * 100) > 0
      )
      .sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)));
  }, [billingDetailCycles]);

  const selectedPaymentCycle = useMemo(() => {
    if (openPayableCycles.length === 0) return null;
    return openPayableCycles.find((c) => c.id === paymentCycleId) || openPayableCycles[0];
  }, [openPayableCycles, paymentCycleId]);

  const paymentValidationPreview = useMemo(() => {
    if (!selectedPaymentCycle) return null;
    return validateBillingPaymentInput({
      rawAmount: paymentAmountInput,
      cycleRemainingAmount: selectedPaymentCycle.remainingAmount,
      cycleId: selectedPaymentCycle.id,
    });
  }, [selectedPaymentCycle, paymentAmountInput]);

  const handleOpenRecordPaymentModal = () => {
    if (!canEvaluateDelinquency || !selectedBillingKiosk || openPayableCycles.length === 0) return;
    const defaultCycle = openPayableCycles[0];
    setPaymentCycleId(defaultCycle.id);
    setPaymentAmountInput(defaultCycle.remainingAmount.toFixed(2).replace('.', ','));
    setPaymentMethodInput('pix');
    setPaymentReferenceInput('');
    setPaymentNotesInput('');
    setPaymentFormError(null);
    setPaymentIdempotencyKey(
      buildBillingPaymentIdempotencyKey(selectedBillingKiosk.kioskId, defaultCycle.id)
    );
    paymentSubmitLockRef.current = false;
    setIsPaymentModalOpen(true);
  };

  const handleCloseRecordPaymentModal = () => {
    if (isSubmittingPayment || paymentSubmitLockRef.current) return;
    setIsPaymentModalOpen(false);
    setPaymentFormError(null);
  };

  const handleConfirmBillingPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (paymentSubmitLockRef.current || isSubmittingPayment) return;
    if (!adminUser || !canEvaluateDelinquency || !selectedBillingKiosk || !selectedPaymentCycle) {
      return;
    }

    const validation = validateBillingPaymentInput({
      rawAmount: paymentAmountInput,
      cycleRemainingAmount: selectedPaymentCycle.remainingAmount,
      cycleId: selectedPaymentCycle.id,
    });

    if (!validation.valid || validation.amount === null) {
      setPaymentFormError(validation.errorMessage || 'Informe um valor de pagamento válido.');
      return;
    }

    const idempotencyKeyToSend =
      paymentIdempotencyKey.trim() ||
      buildBillingPaymentIdempotencyKey(selectedBillingKiosk.kioskId, selectedPaymentCycle.id);
    if (!paymentIdempotencyKey.trim()) {
      setPaymentIdempotencyKey(idempotencyKeyToSend);
    }

    paymentSubmitLockRef.current = true;
    setIsSubmittingPayment(true);
    setPaymentFormError(null);

    try {
      const res = await adminApiClient.recordKioskBillingPayment(selectedBillingKiosk.kioskId, {
        cycleId: selectedPaymentCycle.id,
        idempotencyKey: idempotencyKeyToSend,
        amount: validation.amount,
        paymentMethod: paymentMethodInput,
        paymentReference: paymentReferenceInput.trim() || undefined,
        notes: paymentNotesInput.trim() || undefined,
      });

      if (!res.success || !res.data) {
        setPaymentFormError(
          res.errorMessage || 'Não foi possível registrar o pagamento da comissão.'
        );
        return;
      }

      const outcome = res.data;
      const updatedKioskItem: DelinquentKioskEligibility = {
        ...selectedBillingKiosk,
        currentOperationalStatus: outcome.kioskStatus,
        currentBillingStatus: outcome.billingStatus,
        alreadySuspendedForDelinquency: outcome.billingStatus === 'suspenso_inadimplencia',
        maxDaysPastDue:
          outcome.billingStatus === 'regular' || outcome.remainingDelinquentCyclesCount === 0
            ? 0
            : selectedBillingKiosk.maxDaysPastDue,
      };
      setSelectedBillingKiosk(updatedKioskItem);

      if (outcome.reactivated) {
        setStatusOverrides((prev) => ({
          ...prev,
          [selectedBillingKiosk.kioskId]: 'ativo',
        }));
      }

      await Promise.all([
        loadKioskBillingDetails(updatedKioskItem),
        loadPlatformData(adminUser),
      ]);

      if (outcome.reactivated && onKiosksUpdated) {
        onKiosksUpdated();
      }

      setIsPaymentModalOpen(false);
      setPaymentFormError(null);
      setGlobalFeedback({
        type: 'success',
        message: outcome.isDuplicate
          ? `Pagamento já registrado anteriormente para o ciclo ${selectedPaymentCycle.cycleKey} (idempotência preservada).`
          : outcome.reactivated
          ? `Pagamento de ${formatCurrencyBRL(
              outcome.payment.amount
            )} registrado e quiosque reativado automaticamente após regularização!`
          : `Pagamento de ${formatCurrencyBRL(
              outcome.payment.amount
            )} registrado no ciclo ${selectedPaymentCycle.cycleKey}. Saldo restante do ciclo: ${formatCurrencyBRL(
              outcome.cycle.remainingAmount
            )}.`,
      });
    } finally {
      paymentSubmitLockRef.current = false;
      setIsSubmittingPayment(false);
    }
  };

  const handleCopyText = async (value: string, key: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedCredentialField(key);
      setTimeout(() => setCopiedCredentialField(null), 2000);
    } catch {
      setCopiedCredentialField(key);
      setTimeout(() => setCopiedCredentialField(null), 2000);
    }
  };

  // ==========================================================================
  // TELA DE VERIFICAÇÃO INICIAL DE SESSÃO
  // ==========================================================================
  if (isCheckingSession) {
    return (
      <div className="w-full min-h-[760px] bg-slate-100 text-slate-950 flex flex-col items-center justify-center p-6 rounded-2xl border-2 border-slate-300">
        <RefreshCw className="w-7 h-7 text-sky-700 animate-spin mb-3" />
        <p className="text-sm font-bold text-slate-900 text-center">
          Validando sessão criptográfica com o servidor administrativo...
        </p>
      </div>
    );
  }

  // ==========================================================================
  // A. TELA DE LOGIN ADMINISTRATIVO (PROTEÇÃO ESTRITA DE ACESSO)
  // ==========================================================================
  if (!adminUser) {
    return (
      <div className="w-full min-h-[780px] bg-slate-100 text-slate-950 flex flex-col justify-between p-4 sm:p-8 rounded-2xl border-2 border-slate-300">
        {/* Top bar minimalista institucional */}
        <header className="flex flex-wrap items-center justify-between gap-4 pb-5 border-b-2 border-slate-300">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-xl bg-sky-700 flex items-center justify-center text-white shrink-0">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <span className="text-base sm:text-lg font-black tracking-tight text-slate-950">
              PraiaPay Governança
            </span>
          </div>
          <span className="text-xs font-bold text-slate-700">
            Ambiente Restrito · Autenticação HMAC-SHA256
          </span>
        </header>

        {/* Card Central de Autenticação */}
        <div className="w-full max-w-md mx-auto my-auto py-6">
          <div className="bg-white border-2 border-slate-300 rounded-2xl p-6 sm:p-8 shadow-md">
            {recoveryStep === 'none' ? (
              <>
                <div className="mb-6">
                  <p className="text-xs font-black uppercase tracking-wider text-sky-800 mb-1">
                    Acesso Corporativo da Plataforma
                  </p>
                  <h1 className="text-xl font-black text-slate-950 tracking-tight">
                    Painel Administrativo PraiaPay
                  </h1>
                  <p className="text-xs font-medium text-slate-700 mt-1.5 leading-relaxed">
                    Autentique-se com suas credenciais provisionadas via console seguro. Sessões de
                    clientes e operadores de quiosques são bloqueadas neste módulo.
                  </p>
                </div>

                {authSuccessNotice && (
                  <div
                    role="status"
                    data-testid="admin-login-success-notice"
                    className="mb-5 p-3.5 rounded-xl border-2 bg-emerald-50 border-emerald-500 text-emerald-950 text-xs font-semibold leading-relaxed flex items-start gap-2.5"
                  >
                    <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                    <p>{authSuccessNotice}</p>
                  </div>
                )}

                {authError && (
                  <div
                    role="alert"
                    data-testid="admin-login-error"
                    className={`mb-5 p-3.5 rounded-xl border-2 text-xs leading-relaxed flex items-start gap-2.5 ${
                      isAccountLocked
                        ? 'bg-amber-50 border-amber-500 text-amber-950'
                        : 'bg-rose-50 border-rose-500 text-rose-950'
                    }`}
                  >
                    {isAccountLocked ? (
                      <Lock className="w-4 h-4 text-amber-800 shrink-0 mt-0.5" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                    )}
                    <div className="flex-1">
                      <p className="font-black text-sm">
                        {isAccountLocked
                          ? 'Conta Temporariamente Bloqueada (Proteção Anti-Força Bruta)'
                          : 'Falha na Autenticação Administrativa'}
                      </p>
                      <p className="mt-0.5 font-medium text-slate-900">{authError}</p>
                    </div>
                  </div>
                )}

                <form onSubmit={handleLoginSubmit} className="space-y-4" autoComplete="off">
                  <div>
                    <label
                      htmlFor="admin-email-input"
                      className="block text-sm font-bold text-slate-900 mb-1.5"
                    >
                      E-mail Corporativo
                    </label>
                    <input
                      id="admin-email-input"
                      data-testid="admin-email-input"
                      type="email"
                      required
                      value={loginEmail}
                      onChange={(e) => setLoginEmail(e.target.value)}
                      placeholder="nome@praiapay.com.br"
                      autoComplete="username"
                      className="w-full min-h-[44px] px-3.5 py-2.5 text-sm font-medium bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-500 focus:outline-none focus:border-sky-600 transition-colors"
                    />
                  </div>

                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                      <label
                        htmlFor="admin-password-input"
                        className="block text-sm font-bold text-slate-900"
                      >
                        Senha Administrativa
                      </label>
                      <button
                        type="button"
                        data-testid="admin-forgot-password-btn"
                        onClick={handleOpenPasswordRecovery}
                        className="min-h-[44px] px-2 text-xs font-bold text-sky-800 hover:text-sky-950 underline underline-offset-2 transition-colors cursor-pointer"
                      >
                        Esqueci minha senha
                      </button>
                    </div>
                    <input
                      id="admin-password-input"
                      data-testid="admin-password-input"
                      type="password"
                      required
                      value={loginPassword}
                      onChange={(e) => setLoginPassword(e.target.value)}
                      placeholder="••••••••••••"
                      autoComplete="new-password"
                      className="w-full min-h-[44px] px-3.5 py-2.5 text-sm font-medium bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-500 focus:outline-none focus:border-sky-600 transition-colors"
                    />
                  </div>

                  <button
                    type="submit"
                    data-testid="admin-login-submit"
                    disabled={isLoggingIn}
                    className="w-full min-h-[48px] py-3 px-4 rounded-xl bg-sky-700 hover:bg-sky-800 disabled:bg-slate-200 disabled:text-slate-600 text-white text-sm font-black transition-colors flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {isLoggingIn ? (
                      <>
                        <RefreshCw className="w-4 h-4 animate-spin" />
                        <span>Autenticando...</span>
                      </>
                    ) : (
                      <>
                        <KeyRound className="w-4 h-4" />
                        <span>Entrar no Painel Administrativo</span>
                      </>
                    )}
                  </button>
                </form>

                <div className="mt-6 pt-5 border-t-2 border-slate-200 text-xs font-medium text-slate-700 space-y-1.5">
                  <p>
                    Política de Segurança: 5 tentativas incorretas bloqueiam temporariamente a conta por
                    15 minutos.
                  </p>
                  <p>
                    O cadastro público de administradores é proibido. Novos acessos são provisionados
                    exclusivamente via CLI restrita do servidor.
                  </p>
                </div>
              </>
            ) : (
              <div data-testid="admin-password-recovery-panel">
                <div className="flex items-start justify-between gap-3 mb-5">
                  <div>
                    <p className="text-xs font-black uppercase tracking-wider text-sky-800 mb-1">
                      Recuperação Segura via OTP
                    </p>
                    <h1 className="text-xl font-black text-slate-950 tracking-tight">
                      Redefinir Senha Administrativa
                    </h1>
                    <p className="text-xs font-medium text-slate-700 mt-1.5 leading-relaxed">
                      A redefinição exige confirmação por código OTP de 6 dígitos (uso único e validade
                      de 10 minutos) enviado para o e-mail corporativo cadastrado.
                    </p>
                  </div>
                  <button
                    type="button"
                    data-testid="admin-recovery-back-btn"
                    onClick={handleClosePasswordRecovery}
                    className="w-11 h-11 rounded-full bg-slate-200 hover:bg-slate-300 text-slate-900 flex items-center justify-center transition-colors cursor-pointer shrink-0"
                    aria-label="Voltar ao login"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>

                {isCheckingRecoveryStatus && (
                  <div className="mb-4 p-3 rounded-xl bg-slate-100 border-2 border-slate-300 text-xs font-semibold text-slate-900 flex items-center gap-2">
                    <RefreshCw className="w-4 h-4 text-sky-700 animate-spin shrink-0" />
                    <span>Verificando disponibilidade do serviço real de e-mail no servidor...</span>
                  </div>
                )}

                {!isCheckingRecoveryStatus && recoveryEmailServiceConfigured === false && (
                  <div
                    role="alert"
                    data-testid="admin-recovery-email-unconfigured"
                    className="mb-5 p-3.5 rounded-xl border-2 bg-amber-50 border-amber-500 text-amber-950 text-xs leading-relaxed flex items-start gap-2.5"
                  >
                    <ShieldAlert className="w-5 h-5 text-amber-800 shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <p className="font-black text-sm text-amber-950">
                        Serviço real de envio de e-mail não configurado
                      </p>
                      <p className="font-medium">
                        {recoveryServiceNotice ||
                          'O envio real de e-mail transacional não está configurado neste servidor. Nenhum código OTP será simulado e nenhuma senha padrão é criada.'}
                      </p>
                      <p className="font-semibold text-amber-900">
                        Configure as credenciais de e-mail exclusivamente no backend (SendGrid ou
                        Resend) ou utilize o console restrito do servidor para gerenciar o acesso
                        administrativo.
                      </p>
                    </div>
                  </div>
                )}

                {recoveryInfoMessage && (
                  <div
                    role="status"
                    data-testid="admin-recovery-info"
                    className="mb-4 p-3.5 rounded-xl border-2 bg-sky-50 border-sky-500 text-sky-950 text-xs font-semibold leading-relaxed flex items-start gap-2.5"
                  >
                    <Mail className="w-4 h-4 text-sky-700 shrink-0 mt-0.5" />
                    <span>{recoveryInfoMessage}</span>
                  </div>
                )}

                {recoveryError && (
                  <div
                    role="alert"
                    data-testid="admin-recovery-error"
                    className={`mb-4 p-3.5 rounded-xl border-2 text-xs font-semibold leading-relaxed flex items-start gap-2.5 ${
                      recoveryLocked
                        ? 'bg-amber-50 border-amber-500 text-amber-950'
                        : 'bg-rose-50 border-rose-500 text-rose-950'
                    }`}
                  >
                    {recoveryLocked ? (
                      <Lock className="w-4 h-4 text-amber-800 shrink-0 mt-0.5" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                    )}
                    <span>{recoveryError}</span>
                  </div>
                )}

                {recoveryStep === 'request' ? (
                  <form onSubmit={handleRequestRecoveryOtp} className="space-y-4" autoComplete="off">
                    <div>
                      <label
                        htmlFor="admin-recovery-email-input"
                        className="block text-sm font-bold text-slate-900 mb-1.5"
                      >
                        E-mail Administrativo Cadastrado
                      </label>
                      <input
                        id="admin-recovery-email-input"
                        data-testid="admin-recovery-email-input"
                        type="email"
                        required
                        value={recoveryEmail}
                        onChange={(e) => setRecoveryEmail(e.target.value)}
                        placeholder="nome@praiapay.com.br"
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-sm font-medium bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-500 focus:outline-none focus:border-sky-600 transition-colors"
                      />
                    </div>

                    <button
                      type="submit"
                      data-testid="admin-recovery-request-submit"
                      disabled={isSubmittingRecovery || isCheckingRecoveryStatus}
                      className="w-full min-h-[48px] py-3 px-4 rounded-xl bg-sky-700 hover:bg-sky-800 disabled:bg-slate-200 disabled:text-slate-600 text-white text-sm font-black transition-colors flex items-center justify-center gap-2 cursor-pointer"
                    >
                      {isSubmittingRecovery ? (
                        <>
                          <RefreshCw className="w-4 h-4 animate-spin" />
                          <span>Solicitando código OTP...</span>
                        </>
                      ) : (
                        <>
                          <Mail className="w-4 h-4" />
                          <span>Enviar Código OTP por E-mail</span>
                        </>
                      )}
                    </button>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 text-xs">
                      <button
                        type="button"
                        onClick={handleClosePasswordRecovery}
                        className="min-h-[44px] px-2 font-bold text-slate-700 hover:text-slate-950 transition-colors cursor-pointer"
                      >
                        Voltar ao login
                      </button>
                      {recoveryEmailServiceConfigured && (
                        <button
                          type="button"
                          data-testid="admin-recovery-have-otp-btn"
                          onClick={() => {
                            setRecoveryError(null);
                            setRecoveryStep('confirm');
                          }}
                          className="min-h-[44px] px-2 text-sky-800 hover:text-sky-950 font-bold underline underline-offset-2 transition-colors cursor-pointer"
                        >
                          Já recebi o código OTP
                        </button>
                      )}
                    </div>
                  </form>
                ) : (
                  <form onSubmit={handleConfirmPasswordRecovery} className="space-y-3.5 text-sm" autoComplete="off">
                    <div>
                      <label
                        htmlFor="admin-recovery-confirm-email"
                        className="block text-sm font-bold text-slate-900 mb-1"
                      >
                        E-mail Cadastrado
                      </label>
                      <input
                        id="admin-recovery-confirm-email"
                        type="email"
                        required
                        value={recoveryEmail}
                        onChange={(e) => setRecoveryEmail(e.target.value)}
                        className="w-full min-h-[44px] px-3 py-2 bg-white border-2 border-slate-300 rounded-xl text-sm font-medium text-slate-950 focus:outline-none focus:border-sky-600"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="admin-recovery-otp-input"
                        className="block text-sm font-bold text-slate-900 mb-1"
                      >
                        Código OTP de 6 dígitos (uso único)
                      </label>
                      <input
                        id="admin-recovery-otp-input"
                        data-testid="admin-recovery-otp-input"
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        required
                        value={recoveryOtp}
                        onChange={(e) => setRecoveryOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="000000"
                        className="w-full min-h-[44px] px-3 py-2 bg-white border-2 border-slate-300 rounded-xl text-slate-950 font-mono font-bold tracking-widest text-base focus:outline-none focus:border-sky-600"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="admin-recovery-new-password"
                        className="block text-sm font-bold text-slate-900 mb-1"
                      >
                        Nova Senha Forte
                      </label>
                      <div className="relative">
                        <input
                          id="admin-recovery-new-password"
                          data-testid="admin-recovery-new-password"
                          type={showRecoveryNewPassword ? 'text' : 'password'}
                          required
                          autoComplete="new-password"
                          value={recoveryNewPassword}
                          onChange={(e) => setRecoveryNewPassword(e.target.value)}
                          placeholder="Mínimo 10 caracteres"
                          className="w-full min-h-[44px] pl-3 pr-12 py-2 bg-white border-2 border-slate-300 rounded-xl text-sm font-medium text-slate-950 focus:outline-none focus:border-sky-600"
                        />
                        <button
                          type="button"
                          onClick={() => setShowRecoveryNewPassword((prev) => !prev)}
                          className="absolute inset-y-0 right-0 min-w-[44px] px-3 flex items-center justify-center text-slate-700 hover:text-slate-950 cursor-pointer"
                          aria-label="Alternar visibilidade da nova senha"
                        >
                          {showRecoveryNewPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                    </div>

                    <div>
                      <label
                        htmlFor="admin-recovery-confirm-password"
                        className="block text-sm font-bold text-slate-900 mb-1"
                      >
                        Confirmar Nova Senha
                      </label>
                      <div className="relative">
                        <input
                          id="admin-recovery-confirm-password"
                          data-testid="admin-recovery-confirm-password"
                          type={showRecoveryConfirmPassword ? 'text' : 'password'}
                          required
                          autoComplete="new-password"
                          value={recoveryConfirmPassword}
                          onChange={(e) => setRecoveryConfirmPassword(e.target.value)}
                          placeholder="Repita a nova senha"
                          className="w-full min-h-[44px] pl-3 pr-12 py-2 bg-white border-2 border-slate-300 rounded-xl text-sm font-medium text-slate-950 focus:outline-none focus:border-sky-600"
                        />
                        <button
                          type="button"
                          onClick={() => setShowRecoveryConfirmPassword((prev) => !prev)}
                          className="absolute inset-y-0 right-0 min-w-[44px] px-3 flex items-center justify-center text-slate-700 hover:text-slate-950 cursor-pointer"
                          aria-label="Alternar visibilidade da confirmação"
                        >
                          {showRecoveryConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                    </div>

                    <ul className="pt-1 space-y-1.5 text-xs font-semibold">
                      {[
                        { ok: recoveryPasswordChecks.hasValidOtp, label: 'Código OTP de 6 dígitos preenchido' },
                        { ok: recoveryPasswordChecks.minLength, label: 'Mínimo de 10 caracteres' },
                        { ok: recoveryPasswordChecks.hasUpper && recoveryPasswordChecks.hasLower, label: 'Letras maiúsculas e minúsculas' },
                        { ok: recoveryPasswordChecks.hasNumber && recoveryPasswordChecks.hasSpecial, label: 'Números e caractere especial' },
                        { ok: recoveryPasswordChecks.matchesConfirm, label: 'Confirmação idêntica à nova senha' },
                      ].map((item) => (
                        <li
                          key={item.label}
                          className={`flex items-center gap-1.5 ${
                            item.ok ? 'text-emerald-800' : 'text-slate-700'
                          }`}
                        >
                          {item.ok ? (
                            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                          ) : (
                            <XCircle className="w-4 h-4 text-slate-500 shrink-0" />
                          )}
                          <span>{item.label}</span>
                        </li>
                      ))}
                    </ul>

                    <button
                      type="submit"
                      data-testid="admin-recovery-confirm-submit"
                      disabled={!recoveryPasswordChecks.allValid || isSubmittingRecovery}
                      className="w-full min-h-[48px] py-3 px-4 rounded-xl bg-sky-700 hover:bg-sky-800 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed text-white text-sm font-black transition-colors flex items-center justify-center gap-2 cursor-pointer"
                    >
                      {isSubmittingRecovery ? 'Validando OTP e redefinindo...' : 'Confirmar Redefinição de Senha'}
                    </button>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 text-xs">
                      <button
                        type="button"
                        onClick={() => {
                          setRecoveryError(null);
                          setRecoveryStep('request');
                        }}
                        className="min-h-[44px] px-2 font-bold text-sky-800 hover:text-sky-950 transition-colors cursor-pointer"
                      >
                        Solicitar novo código
                      </button>
                      <button
                        type="button"
                        onClick={handleClosePasswordRecovery}
                        className="min-h-[44px] px-2 font-bold text-slate-700 hover:text-slate-950 transition-colors cursor-pointer"
                      >
                        Voltar ao login
                      </button>
                    </div>
                  </form>
                )}

                <div className="mt-5 pt-4 border-t-2 border-slate-200 text-xs font-medium text-slate-700 space-y-1">
                  <p>
                    Ao redefinir a senha, todas as sessões administrativas anteriores são revogadas
                    automaticamente e o evento fica registrado na trilha de auditoria.
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>

        <footer className="pt-4 border-t-2 border-slate-300 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs font-semibold text-slate-700">
          <span>PraiaPay Plataforma de Gestão de Orla</span>
          <span>Fuso Horário Oficial: America/Sao_Paulo (Horário de Brasília)</span>
        </footer>
      </div>
    );
  }

  // ==========================================================================
  // ÁREA INTERNA AUTENTICADA DO PAINEL ADMINISTRATIVO (SIDEBAR + WORKSPACE)
  // ==========================================================================
  const internalNotesList = selectedRequest
    ? parseInternalNotes(selectedRequest.internalNotes)
    : [];
  const documentsList = selectedRequest ? parseDocumentsList(selectedRequest.documents) : [];

  return (
    <div className="w-full min-h-[840px] bg-slate-100 text-slate-950 rounded-2xl border-2 border-slate-300 overflow-hidden flex flex-col lg:flex-row">
      {/* ===================================================================== */}
      {/* MENU LATERAL DE NAVEGAÇÃO (SIDEBAR 260px)                             */}
      {/* ===================================================================== */}
      <aside className="w-full lg:w-68 bg-white border-b-2 lg:border-b-0 lg:border-r-2 border-slate-300 flex flex-col justify-between shrink-0">
        <div>
          {/* Identificação do Módulo */}
          <div className="p-4 sm:p-5 border-b-2 border-slate-200">
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-xl bg-sky-700 flex items-center justify-center text-white shrink-0">
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h2 className="text-base font-black text-slate-950 break-words">PraiaPay Admin</h2>
                <p className="text-xs font-semibold text-slate-700 break-words">Governança & Onboarding</p>
              </div>
            </div>
          </div>

          {/* Perfil do Administrador Logado */}
          <div className="px-4 sm:px-5 py-4 border-b-2 border-slate-200 bg-slate-50">
            <p className="text-sm font-black text-slate-950 break-words" data-testid="admin-user-name">
              {adminUser.name}
            </p>
            <p className="text-xs font-medium text-slate-700 break-all mt-0.5">{adminUser.email}</p>
            <div className="mt-2 flex items-center gap-1.5 text-xs text-sky-800 font-bold">
              <UserCheck className="w-4 h-4 shrink-0" />
              <span data-testid="admin-user-role">{ROLE_LABELS[adminUser.role]}</span>
            </div>
          </div>

          {/* Links de Navegação */}
          <nav className="p-3 flex lg:flex-col gap-1.5 overflow-x-auto lg:overflow-x-visible" aria-label="Menu Administrativo">
            <button
              type="button"
              data-testid="nav-dashboard"
              onClick={() => setActiveSection('dashboard')}
              className={`min-h-[44px] lg:w-full flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl text-sm font-bold transition-colors cursor-pointer shrink-0 border-2 ${
                activeSection === 'dashboard'
                  ? 'bg-sky-700 text-white border-sky-800 shadow-xs'
                  : 'bg-slate-50 border-slate-200 text-slate-900 hover:bg-slate-200'
              }`}
            >
              <span className="flex items-center gap-2.5 whitespace-nowrap">
                <LayoutDashboard className="w-4 h-4 shrink-0" />
                <span>Visão Geral</span>
              </span>
            </button>

            <button
              type="button"
              data-testid="nav-onboarding"
              onClick={() => setActiveSection('onboarding')}
              className={`min-h-[44px] lg:w-full flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl text-sm font-bold transition-colors cursor-pointer shrink-0 border-2 ${
                activeSection === 'onboarding'
                  ? 'bg-sky-700 text-white border-sky-800 shadow-xs'
                  : 'bg-slate-50 border-slate-200 text-slate-900 hover:bg-slate-200'
              }`}
            >
              <span className="flex items-center gap-2.5 whitespace-nowrap">
                <FileCheck2 className="w-4 h-4 shrink-0" />
                <span>Gestão de Cadastros</span>
              </span>
              <span className={`font-mono tabular-nums text-xs font-black px-2 py-0.5 rounded-full ${
                activeSection === 'onboarding' ? 'bg-sky-800 text-white' : 'bg-slate-200 text-slate-900'
              }`}>
                {dashboardMetrics.inAnalysisCount + dashboardMetrics.pendingDocsCount}
              </span>
            </button>

            <button
              type="button"
              data-testid="nav-kiosks"
              onClick={() => setActiveSection('kiosks')}
              className={`min-h-[44px] lg:w-full flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl text-sm font-bold transition-colors cursor-pointer shrink-0 border-2 ${
                activeSection === 'kiosks'
                  ? 'bg-sky-700 text-white border-sky-800 shadow-xs'
                  : 'bg-slate-50 border-slate-200 text-slate-900 hover:bg-slate-200'
              }`}
            >
              <span className="flex items-center gap-2.5 whitespace-nowrap">
                <Store className="w-4 h-4 shrink-0" />
                <span>Gestão de Quiosques</span>
              </span>
              <span className={`font-mono tabular-nums text-xs font-black px-2 py-0.5 rounded-full ${
                activeSection === 'kiosks' ? 'bg-sky-800 text-white' : 'bg-slate-200 text-slate-900'
              }`}>
                {dashboardMetrics.totalKiosks}
              </span>
            </button>

            {canViewBilling && (
              <button
                type="button"
                data-testid="nav-billing"
                onClick={() => {
                  if (selectedBillingKiosk) {
                    handleBackToDelinquentList();
                  }
                  setActiveSection('billing');
                }}
                className={`min-h-[44px] lg:w-full flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl text-sm font-bold transition-colors cursor-pointer shrink-0 border-2 ${
                  activeSection === 'billing'
                    ? 'bg-sky-700 text-white border-sky-800 shadow-xs'
                    : 'bg-slate-50 border-slate-200 text-slate-900 hover:bg-slate-200'
                }`}
              >
                <span className="flex items-center gap-2.5 whitespace-nowrap">
                  <Receipt className="w-4 h-4 shrink-0" />
                  <span>Cobrança e Inadimplência</span>
                </span>
                <span className={`font-mono tabular-nums text-xs font-black px-2 py-0.5 rounded-full ${
                  activeSection === 'billing' ? 'bg-sky-800 text-white' : 'bg-slate-200 text-slate-900'
                }`}>
                  {delinquentKiosks.length}
                </span>
              </button>
            )}

            {adminUser.role === 'superadmin' && (
              <>
                <button
                  type="button"
                  data-testid="nav-kiosk-requests"
                  onClick={() => setActiveSection('kiosk_requests')}
                  className={`min-h-[44px] lg:w-full flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl text-sm font-bold transition-colors cursor-pointer shrink-0 border-2 ${
                    activeSection === 'kiosk_requests'
                      ? 'bg-sky-700 text-white border-sky-800 shadow-xs'
                      : kioskRequestsUnreadCount > 0
                      ? 'bg-amber-50 border-amber-400 text-slate-950 hover:bg-amber-100'
                      : 'bg-slate-50 border-slate-200 text-slate-900 hover:bg-slate-200'
                  }`}
                >
                  <span className="flex items-center gap-2.5 whitespace-nowrap">
                    <MessageSquare className="w-4 h-4 shrink-0" />
                    <span>Solicitações dos Quiosques</span>
                  </span>
                  <span
                    data-testid="nav-kiosk-requests-badge"
                    className={`font-mono tabular-nums text-xs font-black px-2 py-0.5 rounded-full ${
                      kioskRequestsUnreadCount > 0
                        ? 'bg-rose-600 text-white'
                        : activeSection === 'kiosk_requests'
                        ? 'bg-sky-800 text-white'
                        : 'bg-slate-200 text-slate-900'
                    }`}
                  >
                    {kioskRequestsUnreadCount}
                  </span>
                </button>

                <button
                  type="button"
                  data-testid="nav-customers"
                  onClick={() => setActiveSection('customers')}
                  className={`min-h-[44px] lg:w-full flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl text-sm font-bold transition-colors cursor-pointer shrink-0 border-2 ${
                    activeSection === 'customers'
                      ? 'bg-sky-700 text-white border-sky-800 shadow-xs'
                      : 'bg-slate-50 border-slate-200 text-slate-900 hover:bg-slate-200'
                  }`}
                >
                  <span className="flex items-center gap-2.5 whitespace-nowrap">
                    <UserX className="w-4 h-4 shrink-0" />
                    <span>Bloqueio de Clientes</span>
                  </span>
                </button>
              </>
            )}

            <button
              type="button"
              data-testid="nav-audit"
              onClick={() => setActiveSection('audit')}
              className={`min-h-[44px] lg:w-full flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl text-sm font-bold transition-colors cursor-pointer shrink-0 border-2 ${
                activeSection === 'audit'
                  ? 'bg-sky-700 text-white border-sky-800 shadow-xs'
                  : 'bg-slate-50 border-slate-200 text-slate-900 hover:bg-slate-200'
              }`}
            >
              <span className="flex items-center gap-2.5 whitespace-nowrap">
                <ScrollText className="w-4 h-4 shrink-0" />
                <span>Trilha de Auditoria</span>
              </span>
            </button>
          </nav>
        </div>

        {/* Rodapé da Sidebar: Revogação (Superadmin) e Encerramento de Sessão */}
        <div className="p-3 border-t-2 border-slate-200 flex lg:flex-col gap-1.5 flex-wrap">
          {adminUser.role === 'superadmin' && (
            <button
              type="button"
              onClick={() => setIsRevokeModalOpen(true)}
              className="min-h-[44px] flex-1 lg:w-full flex items-center justify-center lg:justify-start gap-2 px-3.5 py-2 rounded-xl text-xs font-black text-amber-950 bg-amber-50 hover:bg-amber-100 border border-amber-400 transition-colors cursor-pointer whitespace-nowrap"
            >
              <KeyRound className="w-4 h-4 shrink-0 text-amber-800" />
              <span>Revogar Sessões de Admin</span>
            </button>
          )}

          <button
            type="button"
            data-testid="admin-logout-btn"
            onClick={handleLogout}
            className="min-h-[44px] flex-1 lg:w-full flex items-center justify-center lg:justify-start gap-2 px-3.5 py-2 rounded-xl text-xs font-black text-rose-950 bg-rose-50 hover:bg-rose-100 border border-rose-400 transition-colors cursor-pointer whitespace-nowrap"
          >
            <LogOut className="w-4 h-4 shrink-0 text-rose-700" />
            <span>Encerrar Sessão</span>
          </button>
        </div>
      </aside>

      {/* ===================================================================== */}
      {/* ÁREA DE CONTEÚDO PRINCIPAL (WORKSPACE CANVAS)                         */}
      {/* ===================================================================== */}
      <main className="flex-1 flex flex-col min-w-0 bg-slate-100">
        {/* Top Header Contextual (3-Zone Contract) */}
        <header
          data-testid="admin-workspace-header"
          className="px-4 sm:px-6 py-3.5 sm:py-4 bg-white border-b-2 border-slate-300 flex flex-wrap items-center justify-between gap-3 sm:gap-6"
        >
          <div className="flex items-center gap-2 text-sm text-slate-700 min-w-0 flex-wrap">
            <span className="font-black text-slate-950">Administração</span>
            <span aria-hidden="true" className="text-slate-500">/</span>
            <span className="text-sky-800 font-bold break-words">
              {activeSection === 'dashboard' && 'Dashboard e Indicadores'}
              {activeSection === 'onboarding' && 'Fila de Análise e Onboarding'}
              {activeSection === 'kiosks' && 'Quiosques Cadastrados na Plataforma'}
              {activeSection === 'kiosk_requests' && 'Solicitações dos Quiosques'}
              {activeSection === 'billing' && 'Cobrança e Inadimplência'}
              {activeSection === 'customers' && 'Bloqueio e Suspensão Global de Clientes'}
              {activeSection === 'audit' && 'Registros de Auditoria Oficial'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 sm:gap-3 shrink-0">
            <button
              type="button"
              data-testid="admin-open-change-password-btn"
              onClick={handleOpenChangePasswordModal}
              className="min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 border-2 border-slate-300 text-xs font-bold text-slate-950 flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Lock className="w-4 h-4 text-sky-700 shrink-0" />
              <span>Alterar Senha</span>
            </button>

            <button
              type="button"
              data-testid="admin-refresh-data-btn"
              onClick={handleRefreshWorkspaceData}
              disabled={isLoadingData || isLoadingBillingDetail}
              className="min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 border-2 border-slate-300 disabled:bg-slate-200 disabled:text-slate-600 text-xs font-bold text-slate-950 flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw
                className={`w-4 h-4 text-sky-700 ${
                  isLoadingData || isLoadingBillingDetail ? 'animate-spin' : ''
                }`}
              />
              <span>Atualizar Dados</span>
            </button>
          </div>
        </header>

        {/* Feedback de Ações Administrativas */}
        {globalFeedback && (
          <div className="px-4 sm:px-6 pt-4">
            <div
              role="status"
              className={`p-3.5 rounded-xl border-2 text-sm font-semibold flex items-center justify-between gap-3 ${
                globalFeedback.type === 'success'
                  ? 'bg-emerald-50 border-emerald-500 text-emerald-950'
                  : globalFeedback.type === 'warning'
                  ? 'bg-amber-50 border-amber-500 text-amber-950'
                  : 'bg-rose-50 border-rose-500 text-rose-950'
              }`}
            >
              <div className="flex items-center gap-2.5">
                {globalFeedback.type === 'success' ? (
                  <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0" />
                ) : (
                  <AlertTriangle className={`w-5 h-5 shrink-0 ${globalFeedback.type === 'warning' ? 'text-amber-800' : 'text-rose-700'}`} />
                )}
                <span>{globalFeedback.message}</span>
              </div>
              <button
                type="button"
                onClick={() => setGlobalFeedback(null)}
                className="w-11 h-11 rounded-full bg-white hover:bg-slate-100 text-slate-900 flex items-center justify-center shrink-0 cursor-pointer border-2 border-slate-300"
                aria-label="Fechar aviso"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>
        )}

        {/* Corpo da Seção Ativa */}
        <div className="p-4 sm:p-6 flex-1 overflow-y-auto space-y-6">
          {/* ================================================================= */}
          {/* B. DASHBOARD INICIAL (INDICADORES REAIS DO BACKEND)               */}
          {/* ================================================================= */}
          {activeSection === 'dashboard' && (
            <div className="space-y-6" data-testid="admin-dashboard-section">
              <div>
                <h1 className="text-xl font-black text-slate-950">Indicadores Operacionais Reais</h1>
                <p className="text-sm text-slate-700 mt-1">
                  Contagem em tempo real obtida diretamente do banco de dados da plataforma.
                </p>
              </div>

              {/* Grade de Indicadores (Tabular Numerals, Single Elevation) */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-4">
                <div className="p-4 rounded-xl bg-white border-2 border-slate-300 shadow-xs">
                  <p className="text-xs font-bold text-slate-700 uppercase tracking-wide">Total de Quiosques</p>
                  <p
                    className="text-3xl font-black font-mono tabular-nums text-slate-950 mt-2"
                    data-testid="metric-total-kiosks"
                  >
                    {dashboardMetrics.totalKiosks}
                  </p>
                  <p className="text-xs font-medium text-slate-700 mt-1">Registrados na base</p>
                </div>

                <div className="p-4 rounded-xl bg-white border-2 border-slate-300 shadow-xs">
                  <p className="text-xs font-bold text-slate-700 uppercase tracking-wide">Em Análise</p>
                  <p
                    className="text-3xl font-black font-mono tabular-nums text-amber-800 mt-2"
                    data-testid="metric-in-analysis"
                  >
                    {dashboardMetrics.inAnalysisCount}
                  </p>
                  <p className="text-xs font-medium text-slate-700 mt-1">
                    {dashboardMetrics.pendingDocsCount > 0
                      ? `+${dashboardMetrics.pendingDocsCount} aguard. doc.`
                      : 'Fila de triagem'}
                  </p>
                </div>

                <div className="p-4 rounded-xl bg-white border-2 border-slate-300 shadow-xs">
                  <p className="text-xs font-bold text-slate-700 uppercase tracking-wide">Solicitações Aprovadas</p>
                  <p
                    className="text-3xl font-black font-mono tabular-nums text-sky-800 mt-2"
                    data-testid="metric-approved-requests"
                  >
                    {dashboardMetrics.approvedRequestsCount}
                  </p>
                  <p className="text-xs font-medium text-slate-700 mt-1">Histórico onboarding</p>
                </div>

                <div className="p-4 rounded-xl bg-white border-2 border-slate-300 shadow-xs">
                  <p className="text-xs font-bold text-slate-700 uppercase tracking-wide">Solicitações Reprovadas</p>
                  <p
                    className="text-3xl font-black font-mono tabular-nums text-rose-800 mt-2"
                    data-testid="metric-rejected-requests"
                  >
                    {dashboardMetrics.rejectedRequestsCount}
                  </p>
                  <p className="text-xs font-medium text-slate-700 mt-1">Com motivo formal</p>
                </div>

                <div className="p-4 rounded-xl bg-white border-2 border-slate-300 shadow-xs">
                  <p className="text-xs font-bold text-slate-700 uppercase tracking-wide">Quiosques Ativos</p>
                  <p
                    className="text-3xl font-black font-mono tabular-nums text-emerald-800 mt-2"
                    data-testid="metric-active-kiosks"
                  >
                    {dashboardMetrics.activeKiosksCount}
                  </p>
                  <p className="text-xs font-medium text-slate-700 mt-1">Liberados para operar</p>
                </div>

                <div className="p-4 rounded-xl bg-white border-2 border-slate-300 shadow-xs">
                  <p className="text-xs font-bold text-slate-700 uppercase tracking-wide">Quiosques Suspensos</p>
                  <p
                    className="text-3xl font-black font-mono tabular-nums text-red-700 mt-2"
                    data-testid="metric-suspended-kiosks"
                  >
                    {dashboardMetrics.suspendedKiosksCount}
                  </p>
                  <p className="text-xs font-medium text-slate-700 mt-1">Operação bloqueada</p>
                </div>

                {dashboardMetrics.inconsistentKiosksCount > 0 && (
                  <div className="p-4 rounded-xl bg-amber-50 border-2 border-amber-500 shadow-xs">
                    <p className="text-xs font-bold text-amber-950 uppercase tracking-wide">Status Inconsistente</p>
                    <p
                      className="text-3xl font-black font-mono tabular-nums text-amber-900 mt-2"
                      data-testid="metric-inconsistent-kiosks"
                    >
                      {dashboardMetrics.inconsistentKiosksCount}
                    </p>
                    <p className="text-xs font-semibold text-amber-900 mt-1">Requer regularização</p>
                  </div>
                )}
              </div>

              {/* Resumo Rápido em Duas Colunas */}
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
                {/* Coluna 1: Últimas Solicitações de Cadastro */}
                <div className="bg-white border-2 border-slate-300 rounded-xl overflow-hidden shadow-xs">
                  <div className="px-5 py-3.5 border-b-2 border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-sm font-black text-slate-950">
                      Solicitações de Cadastro Recentes
                    </h2>
                    <button
                      type="button"
                      onClick={() => setActiveSection('onboarding')}
                      className="min-h-[44px] px-3 py-2 rounded-lg text-sm text-sky-800 hover:bg-sky-100 font-bold cursor-pointer inline-flex items-center"
                    >
                      Abrir fila completa
                    </button>
                  </div>
                  {onboardingRequests.length === 0 ? (
                    <div className="p-6 text-center text-sm text-slate-700 font-medium">
                      Nenhuma solicitação de cadastro registrada no banco de dados.
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-200">
                      {onboardingRequests.slice(0, 5).map((req) => (
                        <div
                          key={req.id}
                          className="px-5 py-3.5 flex flex-wrap sm:flex-nowrap items-start sm:items-center justify-between gap-3 hover:bg-slate-50 transition-colors"
                        >
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-bold text-slate-950 break-words">
                              {req.kioskName}
                            </p>
                            <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-700 mt-1">
                              <span className="font-mono tabular-nums font-semibold text-sky-800">{req.protocol}</span>
                              <span aria-hidden="true">·</span>
                              <span className="break-words">
                                {req.beach}, {req.city}/{req.state}
                              </span>
                            </div>
                          </div>
                          <div className="text-left sm:text-right shrink-0">
                            <span
                              className={`text-xs font-bold ${
                                req.status === 'aprovado'
                                  ? 'text-emerald-800'
                                  : req.status === 'reprovado' || req.status === 'rejeitado'
                                  ? 'text-rose-800'
                                  : req.status === 'pendente_documentos'
                                  ? 'text-sky-800'
                                  : 'text-amber-800'
                              }`}
                            >
                              {ONBOARDING_STATUS_LABELS[req.status] || req.status}
                            </span>
                            <p className="text-xs font-mono tabular-nums text-slate-700 mt-0.5">
                              {getBrazilDisplayDateStr(req.createdAt)}
                            </p>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Coluna 2: Quiosques Operacionais Cadastrados */}
                <div className="bg-white border-2 border-slate-300 rounded-xl overflow-hidden shadow-xs">
                  <div className="px-5 py-3.5 border-b-2 border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-sm font-black text-slate-950">Quiosques na Plataforma</h2>
                    <button
                      type="button"
                      onClick={() => setActiveSection('kiosks')}
                      className="min-h-[44px] px-3 py-2 rounded-lg text-sm text-sky-800 hover:bg-sky-100 font-bold cursor-pointer inline-flex items-center"
                    >
                      Gerenciar quiosques
                    </button>
                  </div>
                  {kiosks.length === 0 ? (
                    <div className="p-6 text-center text-sm text-slate-700 font-medium">
                      Nenhum quiosque operacional registrado no banco de dados.
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-200">
                      {kiosks.slice(0, 5).map((k) => {
                        const st = resolveKioskStatus(k);
                        return (
                          <div
                            key={k.id}
                            className="px-5 py-3.5 flex flex-wrap sm:flex-nowrap items-start sm:items-center justify-between gap-3 hover:bg-slate-50 transition-colors"
                          >
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-bold text-slate-950 break-words">{k.name}</p>
                              <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-700 mt-1">
                                <span className="font-mono tabular-nums font-semibold text-sky-800">{k.code}</span>
                                <span aria-hidden="true">·</span>
                                <span className="break-words">Resp.: {k.managerName}</span>
                              </div>
                            </div>
                            <div className="text-left sm:text-right shrink-0">
                              <span
                                className={`text-xs font-bold ${
                                  st === 'suspenso'
                                    ? 'text-red-700'
                                    : st === 'ativo'
                                    ? 'text-emerald-800'
                                    : 'text-amber-800'
                                }`}
                              >
                                {st === 'suspenso' ? 'Suspenso' : st === 'ativo' ? 'Ativo' : 'Inconsistente'}
                              </span>
                              <p className="text-xs font-mono tabular-nums text-slate-700 mt-0.5">
                                Comissão: {Number(k.commissionPercentage || 2).toFixed(1)}%
                              </p>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ================================================================= */}
          {/* C & D. GESTÃO DE CADASTROS (FILA DE ANÁLISE, APROVAÇÃO, REPROVAÇÃO) */}
          {/* ================================================================= */}
          {activeSection === 'onboarding' && (
            <div className="space-y-5" data-testid="admin-onboarding-section">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h1 className="text-xl font-black text-slate-950">
                    Fila de Análise e Onboarding de Quiosques
                  </h1>
                  <p className="text-sm text-slate-700 mt-1">
                    Avalie solicitações de pré-cadastro, solicite documentos complementares, aprove
                    ou reprove formalmente.
                  </p>
                </div>

                {canManageOnboarding && (
                  <button
                    type="button"
                    data-testid="open-new-internal-onboarding-btn"
                    onClick={() => {
                      setNewReqError(null);
                      setIsNewRequestModalOpen(true);
                    }}
                    className="min-h-[44px] px-4 py-2.5 rounded-xl bg-sky-700 hover:bg-sky-800 text-white text-sm font-bold flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap self-start shadow-xs"
                  >
                    <Plus className="w-4 h-4 shrink-0" />
                    <span>Registrar Solicitação Interna</span>
                  </button>
                )}
              </div>

              {/* Barra de Filtros Segmentados e Busca */}
              <div className="flex flex-col lg:flex-row items-stretch lg:items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-1.5 p-1.5 bg-white border-2 border-slate-300 rounded-xl">
                  {[
                    {
                      id: 'em_analise' as const,
                      label: 'Em análise',
                      count: dashboardMetrics.inAnalysisCount,
                    },
                    {
                      id: 'pendente_documentos' as const,
                      label: 'Aguardando complementação',
                      count: dashboardMetrics.pendingDocsCount,
                    },
                    {
                      id: 'aprovado' as const,
                      label: 'Aprovados',
                      count: dashboardMetrics.approvedRequestsCount,
                    },
                    {
                      id: 'reprovado' as const,
                      label: 'Reprovados',
                      count: dashboardMetrics.rejectedRequestsCount,
                    },
                    {
                      id: 'todos' as const,
                      label: 'Todos',
                      count: onboardingRequests.length,
                    },
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      data-testid={`onboarding-filter-${tab.id}`}
                      onClick={() => setOnboardingFilter(tab.id)}
                      className={`min-h-[44px] px-3.5 py-2 rounded-lg text-sm font-bold transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                        onboardingFilter === tab.id
                          ? 'bg-sky-700 text-white shadow-xs'
                          : 'bg-slate-100 text-slate-800 hover:bg-slate-200'
                      }`}
                    >
                      <span>{tab.label}</span>
                      <span
                        className={`font-mono tabular-nums text-xs ${
                          onboardingFilter === tab.id ? 'text-sky-100' : 'text-slate-700'
                        }`}
                      >
                        ({tab.count})
                      </span>
                    </button>
                  ))}
                </div>

                <div className="relative w-full lg:w-80">
                  <Search className="w-4 h-4 text-slate-600 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={onboardingSearch}
                    onChange={(e) => setOnboardingSearch(e.target.value)}
                    placeholder="Buscar protocolo, quiosque, CNPJ/CPF..."
                    className="w-full min-h-[44px] pl-10 pr-3.5 py-2.5 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                  />
                </div>
              </div>

              {/* Layout Mestre-Detalhe: Tabela à Esquerda + Painel Detalhado à Direita */}
              <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
                {/* Tabela da Fila de Solicitações */}
                <div
                  className={`${
                    selectedRequest ? 'xl:col-span-7' : 'xl:col-span-12'
                  } bg-white border-2 border-slate-300 rounded-xl overflow-hidden shadow-xs`}
                >
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b-2 border-slate-300 text-xs font-black text-slate-800 bg-slate-100">
                          <th className="py-3.5 px-4">Protocolo</th>
                          <th className="py-3.5 px-4">Quiosque / Documento</th>
                          <th className="py-3.5 px-4">Localização</th>
                          <th className="py-3.5 px-4">Responsável</th>
                          <th className="py-3.5 px-4">Situação</th>
                          <th className="py-3.5 px-4 text-right">Ação</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 text-sm">
                        {filteredOnboardingRequests.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="py-8 px-4 text-center text-sm text-slate-700 font-medium">
                              Nenhuma solicitação encontrada para o filtro selecionado.
                            </td>
                          </tr>
                        ) : (
                          filteredOnboardingRequests.map((req) => {
                            const isSelected = selectedRequest?.id === req.id;
                            return (
                              <tr
                                key={req.id}
                                data-testid={`onboarding-row-${req.id}`}
                                onClick={() => handleSelectOnboardingRequest(req)}
                                className={`transition-colors cursor-pointer ${
                                  isSelected ? 'bg-sky-50' : 'hover:bg-slate-50'
                                }`}
                              >
                                <td className="py-3.5 px-4 font-mono tabular-nums text-sky-800 font-bold whitespace-nowrap text-xs">
                                  {req.protocol}
                                </td>
                                <td className="py-3.5 px-4">
                                  <p className="font-bold text-slate-950">{req.kioskName}</p>
                                  <p className="text-xs text-slate-700 font-mono tabular-nums mt-0.5">
                                    {req.documentType ? `${req.documentType}: ` : ''}
                                    {req.documentNumber || 'Não informado'}
                                  </p>
                                </td>
                                <td className="py-3.5 px-4 text-slate-900">
                                  <p className="font-semibold">{req.beach}</p>
                                  <p className="text-xs text-slate-700">
                                    {req.city}/{req.state}
                                  </p>
                                </td>
                                <td className="py-3.5 px-4 text-slate-900">
                                  <p className="font-semibold">{req.managerName}</p>
                                  <p className="text-xs text-slate-700 font-mono tabular-nums">
                                    {req.phone}
                                  </p>
                                </td>
                                <td className="py-3.5 px-4 whitespace-nowrap">
                                  <span
                                    className={`text-xs font-bold ${
                                      req.status === 'aprovado'
                                        ? 'text-emerald-800'
                                        : req.status === 'reprovado' || req.status === 'rejeitado'
                                        ? 'text-rose-800'
                                        : req.status === 'pendente_documentos'
                                        ? 'text-sky-800'
                                        : 'text-amber-800'
                                    }`}
                                  >
                                    {ONBOARDING_STATUS_LABELS[req.status] || req.status}
                                  </span>
                                  <p className="text-xs font-mono tabular-nums text-slate-700 mt-0.5">
                                    {getBrazilDisplayDateStr(req.createdAt)}
                                  </p>
                                </td>
                                <td className="py-3.5 px-4 text-right whitespace-nowrap">
                                  <button
                                    type="button"
                                    data-testid={`open-request-btn-${req.id}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleSelectOnboardingRequest(req);
                                    }}
                                    className="min-h-[44px] px-3.5 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-950 text-sm font-bold inline-flex items-center gap-1.5 cursor-pointer"
                                  >
                                    <Eye className="w-4 h-4 text-sky-800" />
                                    <span>Analisar</span>
                                  </button>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Dossiê Detalhado da Solicitação Selecionada */}
                {selectedRequest && (
                  <div
                    className="xl:col-span-5 bg-white border-2 border-slate-300 rounded-xl p-5 space-y-5 shadow-xs"
                    data-testid="onboarding-detail-panel"
                  >
                    <div className="flex items-start justify-between gap-3 pb-4 border-b-2 border-slate-200">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-700 font-medium">
                          <span className="font-mono tabular-nums text-sky-800 font-bold">
                            {selectedRequest.protocol}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>
                            Origem:{' '}
                            {selectedRequest.origin === 'direto_admin'
                              ? 'Cadastro Interno Admin'
                              : 'Pré-Cadastro Público'}
                          </span>
                        </div>
                        <h2 className="text-lg font-black text-slate-950 mt-1 break-words">
                          {selectedRequest.kioskName}
                        </h2>
                        {selectedRequest.legalName && (
                          <p className="text-sm text-slate-700 break-words">{selectedRequest.legalName}</p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => setSelectedRequest(null)}
                        className="w-11 h-11 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-900 flex items-center justify-center shrink-0 cursor-pointer"
                        aria-label="Fechar detalhes"
                      >
                        <X className="w-5 h-5" />
                      </button>
                    </div>

                    {isLoadingRequestDetail && (
                      <div className="text-sm font-medium text-slate-800 flex items-center gap-2">
                        <RefreshCw className="w-4 h-4 animate-spin text-sky-700" />
                        <span>Sincronizando dados atualizados da solicitação...</span>
                      </div>
                    )}

                    {/* Status e Histórico de Decisão */}
                    <div className="p-4 rounded-xl bg-slate-50 border-2 border-slate-200 space-y-2 text-sm">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-slate-700 font-medium">Situação Cadastral:</span>
                        <span
                          data-testid="detail-request-status"
                          className={`font-bold ${
                            selectedRequest.status === 'aprovado'
                              ? 'text-emerald-800'
                              : selectedRequest.status === 'reprovado' ||
                                selectedRequest.status === 'rejeitado'
                              ? 'text-rose-800'
                              : selectedRequest.status === 'pendente_documentos'
                              ? 'text-sky-800'
                              : 'text-amber-800'
                          }`}
                        >
                          {ONBOARDING_STATUS_LABELS[selectedRequest.status] ||
                            selectedRequest.status}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-slate-700 font-medium">Recebido em:</span>
                        <span className="font-mono tabular-nums text-slate-950 font-semibold text-xs">
                          {getBrazilDateTimeStr(selectedRequest.createdAt)}
                        </span>
                      </div>
                      {selectedRequest.reviewedAt && (
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-slate-700 font-medium">Última avaliação:</span>
                          <span className="font-mono tabular-nums text-slate-950 font-semibold text-xs">
                            {getBrazilDateTimeStr(selectedRequest.reviewedAt)}
                          </span>
                        </div>
                      )}
                      {selectedRequest.approvedKioskId && (
                        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-300">
                          <span className="text-slate-700 font-medium">ID Operacional Vinculado:</span>
                          <span className="font-mono tabular-nums text-emerald-800 font-bold text-xs">
                            {selectedRequest.approvedKioskId}
                          </span>
                        </div>
                      )}
                      {selectedRequest.rejectionReason && (
                        <div className="pt-2 border-t border-slate-300 text-rose-900">
                          <p className="font-bold">Motivo da Reprovação:</p>
                          <p className="mt-0.5 text-slate-950">{selectedRequest.rejectionReason}</p>
                        </div>
                      )}
                      {selectedRequest.reviewerNotes && (
                        <div className="pt-2 border-t border-slate-300 text-sky-900">
                          <p className="font-bold">Parecer / Orientações da Análise:</p>
                          <p className="mt-0.5 text-slate-950">{selectedRequest.reviewerNotes}</p>
                        </div>
                      )}
                    </div>

                    {/* Dados Cadastrais, Endereço e Contatos */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                      <div className="p-3.5 rounded-xl bg-slate-50 border-2 border-slate-200 space-y-1.5">
                        <p className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                          <Building2 className="w-4 h-4 text-sky-700 shrink-0" />
                          <span>Identificação Fiscal</span>
                        </p>
                        <p className="text-slate-950 font-mono tabular-nums font-semibold text-xs">
                          {selectedRequest.documentType || 'Doc'}:{' '}
                          {selectedRequest.documentNumber || 'Não informado'}
                        </p>
                        <p className="text-slate-800 text-xs">
                          Guarda-sóis solicitados:{' '}
                          <span className="font-mono tabular-nums font-bold text-slate-950">
                            {selectedRequest.requestedUmbrellas}
                          </span>
                        </p>
                      </div>

                      <div className="p-3.5 rounded-xl bg-slate-50 border-2 border-slate-200 space-y-1.5">
                        <p className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                          <MapPin className="w-4 h-4 text-sky-700 shrink-0" />
                          <span>Localização na Orla</span>
                        </p>
                        <p className="text-slate-950 font-bold">{selectedRequest.beach}</p>
                        <p className="text-slate-800 text-xs">
                          {selectedRequest.city}/{selectedRequest.state} · {selectedRequest.region}
                        </p>
                        {(selectedRequest.street || selectedRequest.cep) && (
                          <p className="text-xs text-slate-700">
                            {selectedRequest.street || ''} {selectedRequest.number || ''}{' '}
                            {selectedRequest.neighborhood
                              ? `- ${selectedRequest.neighborhood}`
                              : ''}{' '}
                            {selectedRequest.cep ? `(${selectedRequest.cep})` : ''}
                          </p>
                        )}
                      </div>

                      <div className="sm:col-span-2 p-3.5 rounded-xl bg-slate-50 border-2 border-slate-200 space-y-1.5">
                        <p className="text-xs font-bold text-slate-700">
                          Responsável & Contatos
                        </p>
                        <p className="text-slate-950 font-bold text-sm">{selectedRequest.managerName}</p>
                        <div className="flex flex-wrap items-center gap-3 text-slate-800 pt-0.5 text-xs font-medium">
                          <span className="flex items-center gap-1.5 font-mono tabular-nums">
                            <Phone className="w-4 h-4 text-slate-700" />
                            {selectedRequest.phone}
                          </span>
                          <span className="flex items-center gap-1.5 break-all">
                            <Mail className="w-4 h-4 text-slate-700 shrink-0" />
                            {selectedRequest.email}
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Documentos Vinculados */}
                    <div className="space-y-2">
                      <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                        <FileText className="w-4 h-4 text-sky-700" />
                        <span>Documentação Informada</span>
                      </h3>
                      {documentsList.length === 0 ? (
                        <p className="text-sm text-slate-700">
                          Nenhum anexo documental listado no registro.
                        </p>
                      ) : (
                        <ul className="space-y-1.5 text-sm text-slate-900">
                          {documentsList.map((doc, idx) => (
                            <li
                              key={idx}
                              className="px-3.5 py-2 rounded-lg bg-slate-50 border border-slate-300 font-medium"
                            >
                              {doc}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    {/* Ações de Decisão Cadastral (Somente Superadmin e Analista Cadastral) */}
                    {canManageOnboarding ? (
                      selectedRequest.status !== 'aprovado' &&
                      selectedRequest.status !== 'reprovado' &&
                      selectedRequest.status !== 'rejeitado' &&
                      selectedRequest.status !== 'suspenso' ? (
                        <div className="pt-3 border-t-2 border-slate-200 space-y-2.5">
                          <p className="text-sm font-bold text-slate-900">
                            Decisões Administrativas Autorizadas:
                          </p>
                          <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch gap-2.5">
                            <button
                              type="button"
                              data-testid="btn-open-approve-modal"
                              onClick={() => openDecisionModal('approve')}
                              className="w-full sm:w-auto sm:flex-1 sm:min-w-[150px] min-h-[44px] py-2.5 px-4 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-sm font-bold leading-snug flex items-center justify-center gap-2 text-center whitespace-normal transition-colors cursor-pointer"
                            >
                              <CheckCircle2 className="w-4 h-4 shrink-0" />
                              <span className="min-w-0">Aprovar Quiosque</span>
                            </button>

                            <button
                              type="button"
                              data-testid="btn-open-request-info-modal"
                              onClick={() => openDecisionModal('request_info')}
                              className="w-full sm:w-auto sm:flex-1 sm:min-w-[150px] min-h-[44px] py-2.5 px-4 rounded-xl bg-sky-700 hover:bg-sky-800 text-white text-sm font-bold leading-snug flex items-center justify-center gap-2 text-center whitespace-normal transition-colors cursor-pointer"
                            >
                              <FileWarning className="w-4 h-4 shrink-0" />
                              <span className="min-w-0">Pedir Complemento</span>
                            </button>

                            <button
                              type="button"
                              data-testid="btn-open-reject-modal"
                              onClick={() => openDecisionModal('reject')}
                              className="w-full sm:w-auto sm:flex-1 sm:min-w-[150px] min-h-[44px] py-2.5 px-4 rounded-xl bg-rose-700 hover:bg-rose-800 text-white text-sm font-bold leading-snug flex items-center justify-center gap-2 text-center whitespace-normal transition-colors cursor-pointer"
                            >
                              <XCircle className="w-4 h-4 shrink-0" />
                              <span className="min-w-0">Reprovar</span>
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="p-3.5 rounded-xl bg-slate-100 border border-slate-300 text-sm text-slate-800">
                          Esta solicitação já possui decisão final registrada (
                          <strong className="text-slate-950">
                            {ONBOARDING_STATUS_LABELS[selectedRequest.status]}
                          </strong>
                          ).
                        </div>
                      )
                    ) : (
                      <div className="p-3.5 rounded-xl bg-slate-100 border border-slate-300 text-sm text-slate-800">
                        Visualização em modo somente leitura para o perfil{' '}
                        <strong className="text-slate-950">{ROLE_LABELS[adminUser.role]}</strong>.
                      </div>
                    )}

                    {/* Notas Internas da Equipe Administrativa */}
                    <div className="pt-3 border-t-2 border-slate-200 space-y-3">
                      <h3 className="text-sm font-bold text-slate-900">
                        Notas Internas da Análise ({internalNotesList.length})
                      </h3>

                      {internalNotesList.length === 0 ? (
                        <p className="text-sm text-slate-700">
                          Nenhuma observação interna registrada até o momento.
                        </p>
                      ) : (
                        <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                          {internalNotesList.map((note) => (
                            <div
                              key={note.id}
                              className="p-3 rounded-xl bg-slate-50 border border-slate-300 text-sm"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-700 mb-1">
                                <span className="font-bold text-sky-800">{note.adminName}</span>
                                {note.createdAt > 0 && (
                                  <span className="font-mono tabular-nums font-medium">
                                    {getBrazilDateTimeStr(note.createdAt)}
                                  </span>
                                )}
                              </div>
                              <p className="text-slate-950 leading-relaxed">{note.text}</p>
                            </div>
                          ))}
                        </div>
                      )}

                      {canManageOnboarding && (
                        <form onSubmit={handleAddInternalNote} className="flex flex-col sm:flex-row gap-2">
                          <input
                            type="text"
                            data-testid="internal-note-input"
                            value={newInternalNote}
                            onChange={(e) => setNewInternalNote(e.target.value)}
                            placeholder="Adicionar observação interna da equipe..."
                            className="flex-1 min-h-[44px] px-3.5 py-2.5 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                          />
                          <button
                            type="submit"
                            data-testid="submit-internal-note-btn"
                            disabled={isSavingNote || !newInternalNote.trim()}
                            className="min-h-[44px] px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed text-sm font-bold text-white flex items-center justify-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
                          >
                            <MessageSquarePlus className="w-4 h-4" />
                            <span>Registrar</span>
                          </button>
                        </form>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ================================================================= */}
          {/* E. GESTÃO DE QUIOSQUES (LISTAGEM, SUSPENSÃO, REATIVAÇÃO, EXCLUSÃO) */}
          {/* ================================================================= */}
          {activeSection === 'kiosks' && (
            <div className="space-y-5" data-testid="admin-kiosks-section">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h1 className="text-xl font-black text-slate-950">Gestão de Quiosques Cadastrados</h1>
                  <p className="text-sm text-slate-700 mt-1">
                    Acompanhe a situação operacional, comissão cadastrada e controle de suspensão.
                  </p>
                </div>
              </div>

              {/* Filtros e Busca de Quiosques */}
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-1.5 p-1.5 bg-white border-2 border-slate-300 rounded-xl self-start">
                  {[
                    { id: 'todos' as const, label: 'Todos', count: dashboardMetrics.totalKiosks },
                    {
                      id: 'ativo' as const,
                      label: 'Ativos',
                      count: dashboardMetrics.activeKiosksCount,
                    },
                    {
                      id: 'suspenso' as const,
                      label: 'Suspensos',
                      count: dashboardMetrics.suspendedKiosksCount,
                    },
                    ...(dashboardMetrics.inconsistentKiosksCount > 0
                      ? [
                          {
                            id: 'inconsistente' as const,
                            label: 'Inconsistentes',
                            count: dashboardMetrics.inconsistentKiosksCount,
                          },
                        ]
                      : []),
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setKioskFilter(tab.id)}
                      className={`min-h-[44px] px-3.5 py-2 rounded-lg text-sm font-bold transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                        kioskFilter === tab.id
                          ? 'bg-sky-700 text-white shadow-xs'
                          : 'bg-slate-100 text-slate-800 hover:bg-slate-200'
                      }`}
                    >
                      <span>{tab.label}</span>
                      <span
                        className={`font-mono tabular-nums text-xs ${
                          kioskFilter === tab.id ? 'text-sky-100' : 'text-slate-700'
                        }`}
                      >
                        ({tab.count})
                      </span>
                    </button>
                  ))}
                </div>

                <div className="relative w-full sm:w-80">
                  <Search className="w-4 h-4 text-slate-600 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={kioskSearch}
                    onChange={(e) => setKioskSearch(e.target.value)}
                    placeholder="Buscar quiosque, código, responsável..."
                    className="w-full min-h-[44px] pl-10 pr-3.5 py-2.5 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                  />
                </div>
              </div>

              {/* Tabela de Quiosques */}
              <div className="bg-white border-2 border-slate-300 rounded-xl overflow-hidden shadow-xs">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b-2 border-slate-300 text-xs font-black text-slate-800 bg-slate-100">
                        <th className="py-3.5 px-4">Quiosque</th>
                        <th className="py-3.5 px-4">Responsável</th>
                        <th className="py-3.5 px-4">Praia / Cidade</th>
                        <th className="py-3.5 px-4">Situação</th>
                        <th className="py-3.5 px-4 text-right">Comissão</th>
                        <th className="py-3.5 px-4">Data de Cadastro</th>
                        <th className="py-3.5 px-4 text-right">Ações Administrativas</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 text-sm">
                      {filteredKiosks.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="py-8 px-4 text-center text-sm text-slate-700 font-medium">
                            Nenhum quiosque encontrado para os critérios informados.
                          </td>
                        </tr>
                      ) : (
                        filteredKiosks.map((kiosk) => {
                          const currentStatus = resolveKioskStatus(kiosk);
                          const regDate = resolveKioskRegistrationDate(kiosk);
                          const isProtectedOfficial = kiosk.id === 'kiosk-1794397869822';

                          return (
                            <tr
                              key={kiosk.id}
                              data-testid={`kiosk-row-${kiosk.id}`}
                              className="hover:bg-slate-50 transition-colors"
                            >
                              <td className="py-3.5 px-4">
                                <p className="font-bold text-slate-950">{kiosk.name}</p>
                                <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-700 font-mono tabular-nums mt-0.5">
                                  <span className="font-semibold text-sky-800">{kiosk.code}</span>
                                  <span aria-hidden="true">·</span>
                                  <span>{kiosk.totalUmbrellas} guarda-sóis</span>
                                </div>
                              </td>
                              <td className="py-3.5 px-4">
                                <p className="text-slate-950 font-semibold">{kiosk.managerName}</p>
                                <p className="text-xs text-slate-700 font-mono tabular-nums">
                                  {kiosk.phone}
                                </p>
                              </td>
                              <td className="py-3.5 px-4 text-slate-900">
                                <p className="font-semibold">{kiosk.beach}</p>
                                <p className="text-xs text-slate-700">
                                  {kiosk.city}/{kiosk.state}
                                </p>
                              </td>
                              <td className="py-3.5 px-4 whitespace-nowrap">
                                <span
                                  data-testid={`kiosk-status-${kiosk.id}`}
                                  className={`text-xs font-bold ${
                                    currentStatus === 'suspenso'
                                      ? 'text-red-700'
                                      : currentStatus === 'ativo'
                                      ? 'text-emerald-800'
                                      : 'text-amber-800'
                                  }`}
                                >
                                  {currentStatus === 'suspenso'
                                    ? 'Suspenso'
                                    : currentStatus === 'ativo'
                                    ? 'Ativo'
                                    : 'Inconsistente'}
                                </span>
                              </td>
                              <td className="py-3.5 px-4 text-right font-mono tabular-nums text-slate-950 font-bold whitespace-nowrap">
                                {Number(kiosk.commissionPercentage ?? 2.0).toFixed(1)}%
                              </td>
                              <td className="py-3.5 px-4 font-mono tabular-nums text-slate-800 font-medium whitespace-nowrap text-xs">
                                {regDate}
                              </td>
                              <td className="py-3.5 px-4 text-right whitespace-nowrap">
                                {canManageKiosks ? (
                                  <div className="inline-flex items-center justify-end gap-2">
                                    {currentStatus === 'ativo' ? (
                                      <button
                                        type="button"
                                        data-testid={`btn-suspend-kiosk-${kiosk.id}`}
                                        onClick={() => {
                                          setKioskActionError(null);
                                          setKioskActionReason('');
                                          setKioskActionTarget({ kiosk, action: 'suspend' });
                                        }}
                                        className="min-h-[44px] px-3.5 py-2 rounded-lg bg-amber-100 hover:bg-amber-200 border-2 border-amber-500 text-amber-950 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                                      >
                                        <Ban className="w-4 h-4" />
                                        <span>Suspender</span>
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        data-testid={`btn-reactivate-kiosk-${kiosk.id}`}
                                        onClick={() => {
                                          setKioskActionError(null);
                                          setKioskActionReason('');
                                          setKioskActionTarget({ kiosk, action: 'reactivate' });
                                        }}
                                        className="min-h-[44px] px-3.5 py-2 rounded-lg bg-emerald-100 hover:bg-emerald-200 border-2 border-emerald-500 text-emerald-950 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                                        title={
                                          currentStatus === 'suspenso'
                                            ? 'Reativar quiosque'
                                            : 'Regularizar e ativar quiosque com status inconsistente'
                                        }
                                      >
                                        <RotateCcw className="w-4 h-4" />
                                        <span>{currentStatus === 'suspenso' ? 'Reativar' : 'Ativar'}</span>
                                      </button>
                                    )}

                                    <button
                                      type="button"
                                      data-testid={`btn-recover-kiosk-${kiosk.id}`}
                                      onClick={() => handleOpenRecoverModal(kiosk)}
                                      className="min-h-[44px] px-3.5 py-2 rounded-lg bg-sky-100 hover:bg-sky-200 border-2 border-sky-500 text-sky-950 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                                      title="Gerar novo usuário e senha de proprietário (revoga acessos anteriores)"
                                    >
                                      <KeyRound className="w-4 h-4" />
                                      <span>Recuperar Acesso</span>
                                    </button>

                                    {!isProtectedOfficial && (
                                      <button
                                        type="button"
                                        data-testid={`btn-delete-kiosk-${kiosk.id}`}
                                        onClick={() => {
                                          setKioskActionError(null);
                                          setKioskActionReason('');
                                          setKioskActionTarget({ kiosk, action: 'soft_delete' });
                                        }}
                                        className="min-h-[44px] px-3.5 py-2 rounded-lg bg-rose-100 hover:bg-rose-200 border-2 border-rose-500 text-rose-950 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                                        title="Exclusão lógica (Soft Delete)"
                                      >
                                        <Trash2 className="w-4 h-4" />
                                        <span>Excluir</span>
                                      </button>
                                    )}
                                  </div>
                                ) : (
                                  <span className="text-xs font-medium text-slate-700">
                                    Restrito a Superadmin
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* ================================================================= */}
          {/* E2.1 & E2.2. COBRANÇA E INADIMPLÊNCIA + DETALHE FINANCEIRO        */}
          {/* ================================================================= */}
          {activeSection === 'billing' && (
            <div className="space-y-5" data-testid="admin-billing-section">
              {!canViewBilling ? (
                <>
                  <div>
                    <h1 className="text-xl font-black text-slate-950">Cobrança e Inadimplência</h1>
                    <p className="text-sm text-slate-700 mt-1">
                      Acompanhamento de quiosques com cobranças vencidas há 15 dias corridos ou mais.
                    </p>
                  </div>
                  <div
                    data-testid="billing-permission-denied"
                    className="p-6 rounded-xl bg-amber-50 border-2 border-amber-400 flex items-start gap-3 text-sm text-amber-950"
                  >
                    <ShieldAlert className="w-5 h-5 text-amber-800 shrink-0 mt-0.5" />
                    <div>
                      <p className="font-bold text-slate-950">
                        Permissão Insuficiente para Cobrança e Inadimplência
                      </p>
                      <p className="mt-1 text-slate-800">
                        Seu perfil atual (<strong>{ROLE_LABELS[adminUser.role]}</strong>) é dedicado à
                        análise cadastral e onboarding. A consulta financeira e de inadimplência é
                        restrita aos papéis <strong>Superadministrador</strong> e{' '}
                        <strong>Auditor Financeiro</strong>.
                      </p>
                    </div>
                  </div>
                </>
              ) : selectedBillingKiosk ? (
                <div className="space-y-5" data-testid="billing-kiosk-detail">
                  {/* Barra Superior do Detalhe: Voltar + Badge Somente Leitura + Exportações JSON/CSV */}
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <button
                      type="button"
                      data-testid="billing-back-to-list-btn"
                      onClick={handleBackToDelinquentList}
                      className="min-h-[44px] px-4 py-2 rounded-xl bg-white hover:bg-slate-100 border-2 border-slate-300 text-sm font-bold text-slate-900 inline-flex items-center gap-2 transition-colors cursor-pointer self-start shadow-xs"
                    >
                      <ArrowLeft className="w-4 h-4" />
                      <span>Voltar à Lista</span>
                    </button>

                    <div className="flex flex-wrap items-center gap-2.5">
                      {!canEvaluateDelinquency && (
                        <div
                          data-testid="billing-readonly-badge"
                          className="min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-200 border-2 border-slate-300 text-xs font-bold text-slate-900 flex items-center gap-1.5 whitespace-nowrap"
                        >
                          <Lock className="w-4 h-4 text-slate-800 shrink-0" />
                          <span>Acesso Somente Leitura</span>
                        </div>
                      )}

                      {canEvaluateDelinquency && (
                        <button
                          type="button"
                          data-testid="open-record-payment-modal-btn"
                          onClick={handleOpenRecordPaymentModal}
                          disabled={isLoadingBillingDetail || openPayableCycles.length === 0}
                          title={
                            openPayableCycles.length === 0
                              ? 'Não há ciclos com saldo pendente para pagamento.'
                              : 'Registrar pagamento manual de comissão'
                          }
                          className="min-h-[44px] px-4 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed text-sm font-bold text-white inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shadow-xs"
                        >
                          <DollarSign className="w-4 h-4" />
                          <span>Registrar Pagamento</span>
                        </button>
                      )}

                      <button
                        type="button"
                        data-testid="billing-export-json-btn"
                        onClick={() => handleExportKioskBilling('json')}
                        disabled={isExportingBilling !== null || isLoadingBillingDetail}
                        className="min-h-[44px] px-4 py-2 rounded-xl bg-white hover:bg-slate-100 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed border-2 border-slate-300 text-sm font-bold text-slate-900 inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shadow-xs"
                      >
                        <Download className="w-4 h-4 text-sky-700" />
                        <span>
                          {isExportingBilling === 'json' ? 'Exportando JSON...' : 'Exportar JSON'}
                        </span>
                      </button>

                      <button
                        type="button"
                        data-testid="billing-export-csv-btn"
                        onClick={() => handleExportKioskBilling('csv')}
                        disabled={isExportingBilling !== null || isLoadingBillingDetail}
                        className="min-h-[44px] px-4 py-2 rounded-xl bg-sky-700 hover:bg-sky-800 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed text-sm font-bold text-white inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shadow-xs"
                      >
                        <Download className="w-4 h-4" />
                        <span>
                          {isExportingBilling === 'csv' ? 'Exportando CSV...' : 'Exportar CSV'}
                        </span>
                      </button>
                    </div>
                  </div>

                  {/* Feedback independente de erro de exportação (preserva os detalhes na tela) */}
                  {billingExportError && (
                    <div
                      role="alert"
                      data-testid="billing-export-error"
                      className="p-4 rounded-xl bg-rose-50 border-2 border-rose-500 flex items-center justify-between gap-3 text-sm font-medium text-rose-950"
                    >
                      <div className="flex items-start gap-2.5">
                        <AlertTriangle className="w-5 h-5 text-rose-700 shrink-0 mt-0.5" />
                        <span>{billingExportError}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setBillingExportError(null)}
                        className="w-11 h-11 rounded-full bg-white hover:bg-rose-100 border border-rose-300 text-slate-900 flex items-center justify-center shrink-0 cursor-pointer"
                        aria-label="Fechar erro de exportação"
                      >
                        <X className="w-5 h-5" />
                      </button>
                    </div>
                  )}

                  {/* 1. Identificação do Quiosque */}
                  <div
                    data-testid="billing-detail-kiosk-header"
                    className="p-5 rounded-xl bg-white border-2 border-slate-300 flex flex-col lg:flex-row lg:items-center justify-between gap-4 shadow-xs"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-700 font-mono tabular-nums font-semibold">
                        <span className="text-sky-800 font-bold">
                          {selectedBillingKiosk.kioskCode}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>ID: {selectedBillingKiosk.kioskId}</span>
                      </div>
                      <h1 className="text-xl font-black text-slate-950 break-words">
                        {selectedBillingKiosk.kioskName}
                      </h1>
                      {selectedBillingKioskProfile && (
                        <p className="text-sm text-slate-700 font-medium">
                          Resp.: {selectedBillingKioskProfile.managerName} ·{' '}
                          {selectedBillingKioskProfile.beach},{' '}
                          {selectedBillingKioskProfile.city}/{selectedBillingKioskProfile.state}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-col sm:items-end gap-1.5 text-sm">
                      {(() => {
                        const effectiveBillingStatus =
                          billingDetailStatusInfo?.billingStatus ||
                          selectedBillingKiosk.currentBillingStatus;
                        const effectiveOperationalStatus =
                          billingDetailStatusInfo?.kioskStatus ||
                          selectedBillingKiosk.currentOperationalStatus;
                        const isSuspended =
                          effectiveBillingStatus === 'suspenso_inadimplencia' ||
                          effectiveOperationalStatus === 'suspenso';
                        const isRegularized =
                          effectiveBillingStatus === 'regular' ||
                          (billingDetailCycles.length > 0 &&
                            billingDetailTotals.totalRemaining === 0);
                        const effectiveMaxDaysPastDue = isRegularized
                          ? 0
                          : selectedBillingKiosk.maxDaysPastDue;
                        const statusColorClass = isSuspended
                          ? 'text-red-700'
                          : isRegularized
                          ? 'text-emerald-700'
                          : 'text-amber-800';

                        return (
                          <>
                            <span
                              data-testid="billing-detail-status-label"
                              className={`text-sm font-black ${statusColorClass}`}
                            >
                              {BILLING_STATUS_LABELS[effectiveBillingStatus] ||
                                effectiveBillingStatus}
                            </span>
                            <span className="text-xs font-medium text-slate-700">
                              Operacional:{' '}
                              <strong className="text-slate-950">
                                {effectiveOperationalStatus === 'suspenso'
                                  ? 'Suspenso'
                                  : effectiveOperationalStatus === 'ativo'
                                  ? 'Ativo'
                                  : effectiveOperationalStatus}
                              </strong>{' '}
                              · Atraso máximo:{' '}
                              <span
                                data-testid="billing-detail-max-days"
                                className={`font-mono tabular-nums font-bold ${
                                  effectiveMaxDaysPastDue === 0
                                    ? 'text-emerald-700'
                                    : 'text-amber-800'
                                }`}
                              >
                                {effectiveMaxDaysPastDue}{' '}
                                {effectiveMaxDaysPastDue === 1 ? 'dia' : 'dias'}
                              </span>
                            </span>
                            {billingDetailStatusInfo?.suspensionReason && (
                              <span className="text-xs font-semibold text-red-800">
                                Motivo: {billingDetailStatusInfo.suspensionReason}
                              </span>
                            )}
                          </>
                        );
                      })()}
                    </div>
                  </div>

                  {isLoadingBillingDetail ? (
                    <div
                      data-testid="billing-detail-loading"
                      className="p-8 rounded-xl bg-white border-2 border-slate-300 flex flex-col items-center justify-center gap-3 text-sm font-semibold text-slate-800"
                    >
                      <RefreshCw className="w-6 h-6 text-sky-700 animate-spin" />
                      <span>Carregando demonstrativos e pagamentos do quiosque...</span>
                    </div>
                  ) : billingDetailError ? (
                    <div
                      data-testid="billing-detail-error"
                      className="p-5 rounded-xl bg-rose-50 border-2 border-rose-500 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-sm text-rose-950"
                    >
                      <div className="flex items-start gap-2.5">
                        <AlertTriangle className="w-5 h-5 text-rose-700 shrink-0 mt-0.5" />
                        <div>
                          <p className="font-bold text-slate-950">
                            Erro ao carregar detalhamento financeiro
                          </p>
                          <p className="mt-0.5 text-rose-900">{billingDetailError}</p>
                        </div>
                      </div>
                      <button
                        type="button"
                        data-testid="billing-detail-retry-btn"
                        onClick={() => loadKioskBillingDetails(selectedBillingKiosk)}
                        className="min-h-[44px] px-4 py-2 rounded-xl bg-white hover:bg-slate-100 border-2 border-rose-400 text-sm font-bold text-slate-950 flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap self-start sm:self-auto"
                      >
                        <RefreshCw className="w-4 h-4" />
                        <span>Tentar Novamente</span>
                      </button>
                    </div>
                  ) : (
                    <>
                      {/* 2. Resumo Financeiro: Total Devido, Total Pago e Saldo Pendente */}
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                        <div className="p-4 rounded-xl bg-white border-2 border-slate-300 shadow-xs">
                          <p className="text-xs font-bold text-slate-700 uppercase tracking-wide">Total Devido (Comissões)</p>
                          <p
                            data-testid="billing-detail-total-due"
                            className="text-2xl sm:text-3xl font-black font-mono tabular-nums text-slate-950 mt-2"
                          >
                            {formatCurrencyBRL(billingDetailTotals.totalDue)}
                          </p>
                          <p className="text-xs font-medium text-slate-700 mt-1">
                            Soma líquida dos ciclos emitidos
                          </p>
                        </div>

                        <div className="p-4 rounded-xl bg-white border-2 border-slate-300 shadow-xs">
                          <p className="text-xs font-bold text-slate-700 uppercase tracking-wide">Total Pago</p>
                          <p
                            data-testid="billing-detail-total-paid"
                            className="text-2xl sm:text-3xl font-black font-mono tabular-nums text-emerald-700 mt-2"
                          >
                            {formatCurrencyBRL(billingDetailTotals.totalPaid)}
                          </p>
                          <p className="text-xs font-medium text-slate-700 mt-1">
                            Valores já amortizados/quitados
                          </p>
                        </div>

                        <div className="p-4 rounded-xl bg-white border-2 border-slate-300 shadow-xs">
                          <p className="text-xs font-bold text-slate-700 uppercase tracking-wide">Saldo Pendente</p>
                          <p
                            data-testid="billing-detail-total-remaining"
                            className={`text-2xl sm:text-3xl font-black font-mono tabular-nums mt-2 ${
                              billingDetailTotals.totalRemaining > 0
                                ? 'text-amber-800'
                                : 'text-emerald-700'
                            }`}
                          >
                            {formatCurrencyBRL(billingDetailTotals.totalRemaining)}
                          </p>
                          <p className="text-xs font-medium text-slate-700 mt-1">
                            Saldo em aberto para regularização
                          </p>
                        </div>
                      </div>

                      {/* 3. Histórico de Ciclos de Cobrança */}
                      <div className="bg-white border-2 border-slate-300 rounded-xl overflow-hidden shadow-xs">
                        <div className="px-5 py-3.5 border-b-2 border-slate-200 bg-slate-50 flex items-center justify-between">
                          <h2 className="text-sm font-black text-slate-950">
                            Histórico de Ciclos de Cobrança ({billingDetailCycles.length})
                          </h2>
                        </div>
                        <div className="overflow-x-auto">
                          <table
                            data-testid="billing-detail-cycles-table"
                            className="w-full text-left border-collapse"
                          >
                            <thead>
                              <tr className="border-b-2 border-slate-300 text-xs font-black text-slate-800 bg-slate-100">
                                <th className="py-3.5 px-4">Período</th>
                                <th className="py-3.5 px-4 whitespace-nowrap">Vencimento</th>
                                <th className="py-3.5 px-4 text-right whitespace-nowrap">Comissão</th>
                                <th className="py-3.5 px-4 text-right whitespace-nowrap">Valor Pago</th>
                                <th className="py-3.5 px-4 text-right whitespace-nowrap">Saldo</th>
                                <th className="py-3.5 px-4">Status</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-200 text-sm">
                              {billingDetailCycles.length === 0 ? (
                                <tr>
                                  <td colSpan={6} className="py-8 px-4 text-center text-sm text-slate-700 font-medium">
                                    Nenhum ciclo de cobrança registrado para este quiosque.
                                  </td>
                                </tr>
                              ) : (
                                billingDetailCycles.map((cycle) => {
                                  const statusColor =
                                    cycle.status === 'pago'
                                      ? 'text-emerald-800'
                                      : cycle.status === 'inadimplente_suspenso'
                                      ? 'text-red-700'
                                      : cycle.status === 'vencido' ||
                                        cycle.status === 'parcialmente_pago'
                                      ? 'text-amber-800'
                                      : cycle.status === 'cancelado' ||
                                        cycle.status === 'sem_movimento'
                                      ? 'text-slate-700'
                                      : 'text-sky-800';

                                  return (
                                    <tr
                                      key={cycle.id}
                                      data-testid={`billing-cycle-row-${cycle.id}`}
                                      className="hover:bg-slate-50 transition-colors"
                                    >
                                      <td className="py-3.5 px-4 whitespace-nowrap">
                                        <p className="font-bold text-slate-950 font-mono tabular-nums text-xs">
                                          {formatIsoDateBR(cycle.periodStartDate)} –{' '}
                                          {formatIsoDateBR(cycle.periodEndDate)}
                                        </p>
                                        <p className="text-xs text-slate-700 font-mono tabular-nums mt-0.5">
                                          Ciclo {cycle.cycleKey}
                                        </p>
                                      </td>
                                      <td className="py-3.5 px-4 font-mono tabular-nums text-slate-800 font-medium whitespace-nowrap text-xs">
                                        {formatIsoDateBR(cycle.dueDate)}
                                      </td>
                                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-slate-950 font-bold whitespace-nowrap">
                                        {formatCurrencyBRL(cycle.netCommissionDue)}
                                      </td>
                                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-emerald-700 font-bold whitespace-nowrap">
                                        {formatCurrencyBRL(cycle.paidAmount)}
                                      </td>
                                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-amber-800 font-bold whitespace-nowrap">
                                        {formatCurrencyBRL(cycle.remainingAmount)}
                                      </td>
                                      <td className="py-3.5 px-4 whitespace-nowrap">
                                        <span className={`text-xs font-bold ${statusColor}`}>
                                          {BILLING_CYCLE_STATUS_LABELS[cycle.status] ||
                                            cycle.status}
                                        </span>
                                      </td>
                                    </tr>
                                  );
                                })
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>

                      {/* 4. Histórico de Pagamentos Registrados */}
                      <div className="bg-white border-2 border-slate-300 rounded-xl overflow-hidden shadow-xs">
                        <div className="px-5 py-3.5 border-b-2 border-slate-200 bg-slate-50 flex items-center justify-between">
                          <h2 className="text-sm font-black text-slate-950">
                            Histórico de Pagamentos Registrados ({billingDetailPayments.length})
                          </h2>
                        </div>
                        <div className="overflow-x-auto">
                          <table
                            data-testid="billing-detail-payments-table"
                            className="w-full text-left border-collapse"
                          >
                            <thead>
                              <tr className="border-b-2 border-slate-300 text-xs font-black text-slate-800 bg-slate-100">
                                <th className="py-3.5 px-4">Data</th>
                                <th className="py-3.5 px-4 text-right">Valor</th>
                                <th className="py-3.5 px-4">Método</th>
                                <th className="py-3.5 px-4">Referência</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-200 text-sm">
                              {billingDetailPayments.length === 0 ? (
                                <tr data-testid="billing-detail-payments-empty">
                                  <td colSpan={4} className="py-8 px-4 text-center text-sm text-slate-700 font-medium">
                                    Nenhum pagamento registrado para este quiosque até o momento.
                                  </td>
                                </tr>
                              ) : (
                                billingDetailPayments.map((payment) => (
                                  <tr
                                    key={payment.id}
                                    data-testid={`billing-payment-row-${payment.id}`}
                                    className="hover:bg-slate-50 transition-colors"
                                  >
                                    <td className="py-3.5 px-4 font-mono tabular-nums text-slate-800 font-medium whitespace-nowrap text-xs">
                                      {getBrazilDateTimeStr(payment.paidAt)}
                                    </td>
                                    <td className="py-3.5 px-4 text-right font-mono tabular-nums font-bold text-emerald-700 whitespace-nowrap">
                                      {formatCurrencyBRL(payment.amount)}
                                    </td>
                                    <td className="py-3.5 px-4 text-slate-950 font-semibold whitespace-nowrap">
                                      <span>
                                        {BILLING_PAYMENT_METHOD_LABELS[payment.paymentMethod] ||
                                          payment.paymentMethod}
                                      </span>
                                      {payment.status === 'estornado' && (
                                        <span className="ml-2 text-xs text-red-700 font-bold">
                                          (Estornado)
                                        </span>
                                      )}
                                    </td>
                                    <td className="py-3.5 px-4 font-mono tabular-nums text-slate-800 text-xs break-all">
                                      {payment.paymentReference || '—'}
                                    </td>
                                  </tr>
                                ))
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                      {/* 5. Histórico de Avisos de Cobrança e Inadimplência */}
                      <div className="bg-white border-2 border-slate-300 rounded-xl overflow-hidden shadow-xs">
                        <div className="px-5 py-3.5 border-b-2 border-slate-200 bg-slate-50 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                          <h2 className="text-sm font-black text-slate-950">
                            Histórico de Avisos de Cobrança e Inadimplência ({billingDetailNotices.length})
                          </h2>
                          {canEvaluateDelinquency && (
                            <div className="flex flex-wrap items-center gap-2">
                              {billingDetailNotices.some((n) => n.deliveryStatus === 'falhou') && (
                                <button
                                  type="button"
                                  data-testid="retry-failed-notices-btn"
                                  onClick={() =>
                                    handleEvaluateBillingNotices({
                                      kioskId: selectedBillingKiosk.kioskId,
                                      retryFailed: true,
                                    })
                                  }
                                  disabled={isEvaluatingBillingNotices || isLoadingBillingDetail}
                                  className="min-h-[44px] px-3.5 py-2 rounded-xl bg-amber-700 hover:bg-amber-800 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                                >
                                  <RefreshCw
                                    className={`w-4 h-4 ${isEvaluatingBillingNotices ? 'animate-spin' : ''}`}
                                  />
                                  <span>Reenviar Falhas</span>
                                </button>
                              )}
                              <button
                                type="button"
                                data-testid="evaluate-kiosk-notices-btn"
                                onClick={() =>
                                  handleEvaluateBillingNotices({
                                    kioskId: selectedBillingKiosk.kioskId,
                                  })
                                }
                                disabled={isEvaluatingBillingNotices || isLoadingBillingDetail}
                                className="min-h-[44px] px-3.5 py-2 rounded-xl bg-white hover:bg-slate-100 border-2 border-slate-300 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed text-slate-900 text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                              >
                                <Mail className="w-4 h-4 text-sky-700" />
                                <span>
                                  {isEvaluatingBillingNotices ? 'Avaliando Avisos...' : 'Atualizar Avisos'}
                                </span>
                              </button>
                            </div>
                          )}
                        </div>
                        <div className="overflow-x-auto">
                          <table
                            data-testid="billing-detail-notices-table"
                            className="w-full text-left border-collapse"
                          >
                            <thead>
                              <tr className="border-b-2 border-slate-300 text-xs font-black text-slate-800 bg-slate-100">
                                <th className="py-3.5 px-4">Data</th>
                                <th className="py-3.5 px-4">Tipo de Aviso</th>
                                <th className="py-3.5 px-4">Canal</th>
                                <th className="py-3.5 px-4">Entrega</th>
                                <th className="py-3.5 px-4">Leitura</th>
                                <th className="py-3.5 px-4">Mensagem</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-200 text-sm">
                              {billingDetailNotices.length === 0 ? (
                                <tr data-testid="billing-detail-notices-empty">
                                  <td colSpan={6} className="py-8 px-4 text-center text-sm text-slate-700 font-medium">
                                    Nenhum aviso de cobrança ou inadimplência registrado para este quiosque.
                                  </td>
                                </tr>
                              ) : (
                                billingDetailNotices.map((notice) => {
                                  const deliveryColor =
                                    notice.deliveryStatus === 'enviado'
                                      ? 'text-emerald-800'
                                      : notice.deliveryStatus === 'falhou'
                                      ? 'text-red-700'
                                      : notice.deliveryStatus === 'nao_configurado'
                                      ? 'text-slate-700'
                                      : 'text-amber-800';

                                  return (
                                    <tr
                                      key={notice.id}
                                      data-testid={`billing-notice-row-${notice.id}`}
                                      className="hover:bg-slate-50 transition-colors align-top"
                                    >
                                      <td className="py-3.5 px-4 font-mono tabular-nums text-slate-800 font-medium whitespace-nowrap text-xs">
                                        {getBrazilDateTimeStr(
                                          notice.sentAt ?? notice.scheduledFor ?? notice.createdAt
                                        )}
                                      </td>
                                      <td className="py-3.5 px-4 font-bold text-slate-950 whitespace-nowrap">
                                        {BILLING_NOTICE_TYPE_LABELS[notice.noticeType] ||
                                          notice.noticeType}
                                      </td>
                                      <td className="py-3.5 px-4 text-slate-800 font-medium whitespace-nowrap">
                                        {BILLING_NOTICE_CHANNEL_LABELS[notice.channel] ||
                                          notice.channel}
                                      </td>
                                      <td className="py-3.5 px-4 whitespace-nowrap">
                                        <span className={`text-xs font-bold ${deliveryColor}`}>
                                          {BILLING_NOTICE_DELIVERY_STATUS_LABELS[
                                            notice.deliveryStatus
                                          ] || notice.deliveryStatus}
                                        </span>
                                      </td>
                                      <td className="py-3.5 px-4 font-mono tabular-nums text-slate-800 whitespace-nowrap text-xs">
                                        {notice.readAt ? (
                                          <span className="text-emerald-800 font-bold">
                                            Lido em {getBrazilDateTimeStr(notice.readAt)}
                                          </span>
                                        ) : (
                                          <span className="text-slate-700 font-medium">Não lido</span>
                                        )}
                                      </td>
                                      <td className="py-3.5 px-4 text-slate-800 min-w-[260px]">
                                        <p className="font-bold text-slate-950">{notice.title}</p>
                                        <p className="text-xs text-slate-700 mt-0.5 leading-relaxed">
                                          {notice.message}
                                        </p>
                                      </td>
                                    </tr>
                                  );
                                })
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              ) : (
                <>
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                      <h1 className="text-xl font-black text-slate-950">Cobrança e Inadimplência</h1>
                      <p className="text-sm text-slate-700 mt-1">
                        Acompanhamento de quiosques com cobranças vencidas há 15 dias corridos ou mais.
                      </p>
                    </div>

                    {canEvaluateDelinquency ? (
                      <div className="flex flex-wrap items-center gap-2.5 self-start">
                        <button
                          type="button"
                          data-testid="generate-billing-cycles-btn"
                          onClick={handleGenerateBillingCycles}
                          disabled={isGeneratingBillingCycles || isLoadingBilling}
                          className="min-h-[44px] px-4 py-2 rounded-xl bg-white hover:bg-slate-100 border-2 border-slate-300 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed text-slate-900 text-sm font-bold flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shadow-xs"
                        >
                          <RefreshCw
                            className={`w-4 h-4 text-sky-700 ${isGeneratingBillingCycles ? 'animate-spin' : ''}`}
                          />
                          <span>
                            {isGeneratingBillingCycles ? 'Gerando Ciclos...' : 'Gerar Ciclos Pendentes'}
                          </span>
                        </button>
                        <button
                          type="button"
                          data-testid="evaluate-billing-notices-btn"
                          onClick={() => handleEvaluateBillingNotices()}
                          disabled={isEvaluatingBillingNotices || isLoadingBilling}
                          className="min-h-[44px] px-4 py-2 rounded-xl bg-white hover:bg-slate-100 border-2 border-slate-300 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed text-slate-900 text-sm font-bold flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shadow-xs"
                        >
                          <Mail className="w-4 h-4 text-amber-700" />
                          <span>
                            {isEvaluatingBillingNotices ? 'Avaliando Avisos...' : 'Avaliar Avisos'}
                          </span>
                        </button>
                        <button
                          type="button"
                          data-testid="evaluate-delinquency-btn"
                          onClick={handleEvaluateDelinquency}
                          disabled={isEvaluatingDelinquency || isLoadingBilling}
                          className="min-h-[44px] px-4 py-2 rounded-xl bg-sky-700 hover:bg-sky-800 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed text-white text-sm font-bold flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shadow-xs"
                        >
                          <RefreshCw
                            className={`w-4 h-4 ${isEvaluatingDelinquency ? 'animate-spin' : ''}`}
                          />
                          <span>
                            {isEvaluatingDelinquency
                              ? 'Atualizando Inadimplência...'
                              : 'Atualizar Inadimplência'}
                          </span>
                        </button>
                      </div>
                    ) : (
                      <div
                        data-testid="billing-readonly-badge"
                        className="min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-200 border-2 border-slate-300 text-xs font-bold text-slate-900 flex items-center gap-1.5 self-start whitespace-nowrap"
                      >
                        <Lock className="w-4 h-4 text-slate-800 shrink-0" />
                        <span>Acesso Somente Leitura</span>
                      </div>
                    )}
                  </div>

                  {isLoadingBilling ? (
                    <div
                      data-testid="billing-loading-state"
                      className="p-8 rounded-xl bg-white border-2 border-slate-300 flex flex-col items-center justify-center gap-3 text-sm font-semibold text-slate-800"
                    >
                      <RefreshCw className="w-6 h-6 text-sky-700 animate-spin" />
                      <span>Carregando quiosques inadimplentes...</span>
                    </div>
                  ) : billingError ? (
                    <div
                      data-testid="billing-error-state"
                      className="p-5 rounded-xl bg-rose-50 border-2 border-rose-500 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-sm text-rose-950"
                    >
                      <div className="flex items-start gap-2.5">
                        <AlertTriangle className="w-5 h-5 text-rose-700 shrink-0 mt-0.5" />
                        <div>
                          <p className="font-bold text-slate-950">
                            Erro ao consultar quiosques inadimplentes
                          </p>
                          <p className="mt-0.5 text-rose-900">{billingError}</p>
                        </div>
                      </div>
                      <button
                        type="button"
                        data-testid="billing-retry-btn"
                        onClick={loadDelinquentKiosks}
                        className="min-h-[44px] px-4 py-2 rounded-xl bg-white hover:bg-slate-100 border-2 border-rose-400 text-sm font-bold text-slate-950 flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap self-start sm:self-auto"
                      >
                        <RefreshCw className="w-4 h-4" />
                        <span>Tentar Novamente</span>
                      </button>
                    </div>
                  ) : delinquentKiosks.length === 0 ? (
                    <div
                      data-testid="billing-empty-state"
                      className="p-8 rounded-xl bg-white border-2 border-slate-300 flex flex-col items-center justify-center text-center gap-2.5"
                    >
                      <CheckCircle2 className="w-7 h-7 text-emerald-700" />
                      <p className="text-base font-bold text-slate-950">
                        Nenhum quiosque inadimplente encontrado
                      </p>
                      <p className="text-sm text-slate-700">
                        Não há quiosques com ciclos vencidos há 15 dias corridos ou mais no momento.
                      </p>
                    </div>
                  ) : (
                    <div
                      data-testid="billing-delinquent-table"
                      className="bg-white border-2 border-slate-300 rounded-xl overflow-hidden shadow-xs"
                    >
                      <div className="overflow-x-auto">
                        <table className="w-full text-left border-collapse">
                          <thead>
                            <tr className="border-b-2 border-slate-300 text-xs font-black text-slate-800 bg-slate-100">
                              <th className="py-3.5 px-4">Quiosque</th>
                              <th className="py-3.5 px-4 text-right">Valor Devido</th>
                              <th className="py-3.5 px-4 text-right">Dias de Atraso</th>
                              <th className="py-3.5 px-4">Status</th>
                              <th className="py-3.5 px-4 text-right">Ação</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-200 text-sm">
                            {delinquentKiosks.map((item) => {
                              const isSuspended =
                                item.alreadySuspendedForDelinquency ||
                                item.currentBillingStatus === 'suspenso_inadimplencia' ||
                                item.currentOperationalStatus === 'suspenso';
                              return (
                                <tr
                                  key={item.kioskId}
                                  data-testid={`delinquent-kiosk-row-${item.kioskId}`}
                                  onClick={() => handleSelectBillingKiosk(item)}
                                  className="hover:bg-slate-50 transition-colors cursor-pointer"
                                >
                                  <td className="py-3.5 px-4">
                                    <p className="font-bold text-slate-950">{item.kioskName}</p>
                                    <p className="text-xs text-slate-700 font-mono tabular-nums mt-0.5 font-semibold">
                                      {item.kioskCode}
                                    </p>
                                  </td>
                                  <td className="py-3.5 px-4 text-right font-mono tabular-nums font-bold text-slate-950 whitespace-nowrap">
                                    {formatCurrencyBRL(item.totalOverdueRemaining)}
                                  </td>
                                  <td className="py-3.5 px-4 text-right font-mono tabular-nums font-bold text-amber-800 whitespace-nowrap">
                                    {item.maxDaysPastDue}{' '}
                                    {item.maxDaysPastDue === 1 ? 'dia' : 'dias'}
                                  </td>
                                  <td className="py-3.5 px-4 whitespace-nowrap">
                                    <span
                                      data-testid={`delinquent-kiosk-status-${item.kioskId}`}
                                      className={`text-xs font-bold ${
                                        isSuspended ? 'text-red-700' : 'text-amber-800'
                                      }`}
                                    >
                                      {BILLING_STATUS_LABELS[item.currentBillingStatus] ||
                                        item.currentBillingStatus}
                                    </span>
                                    <p className="text-xs text-slate-700 mt-0.5 font-medium">
                                      Operacional:{' '}
                                      {item.currentOperationalStatus === 'suspenso'
                                        ? 'Suspenso'
                                        : item.currentOperationalStatus === 'ativo'
                                        ? 'Ativo'
                                        : item.currentOperationalStatus}
                                    </p>
                                  </td>
                                  <td className="py-3.5 px-4 text-right whitespace-nowrap">
                                    <button
                                      type="button"
                                      data-testid={`open-billing-detail-btn-${item.kioskId}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleSelectBillingKiosk(item);
                                      }}
                                      className="min-h-[44px] px-3.5 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-950 text-sm font-bold inline-flex items-center gap-1.5 cursor-pointer"
                                    >
                                      <Eye className="w-4 h-4 text-sky-800" />
                                      <span>Detalhes</span>
                                    </button>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {/* Elegibilidade à Cobrança Mensal após 90 dias (decisão explícita do superadmin) */}
                  <div
                    data-testid="billing-monthly-eligible-section"
                    className="bg-white border-2 border-slate-300 rounded-xl overflow-hidden shadow-xs"
                  >
                    <div className="px-5 py-3.5 border-b-2 border-slate-200 bg-slate-50 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div>
                        <h2 className="text-sm font-black text-slate-950">
                          Elegibilidade para Cobrança Mensal (90+ dias)
                        </h2>
                        <p className="text-xs text-slate-700 mt-0.5">
                          Quiosques em regime quinzenal que completaram 90 dias. A conversão para mensal exige aprovação explícita do superadministrador.
                        </p>
                      </div>
                      <span className="text-xs font-mono tabular-nums font-bold text-slate-900 bg-slate-200 px-3 py-1.5 rounded-lg self-start sm:self-auto">
                        {monthlyEligibleKiosks.length} elegível(is)
                      </span>
                    </div>

                    {monthlyEligibleKiosks.length === 0 ? (
                      <div className="p-6 text-center text-sm text-slate-700 font-medium">
                        Nenhum quiosque em cobrança quinzenal elegível à transição mensal no momento.
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left border-collapse">
                          <thead>
                            <tr className="border-b-2 border-slate-300 text-xs font-black text-slate-800 bg-slate-100">
                              <th className="py-3.5 px-4">Quiosque</th>
                              <th className="py-3.5 px-4 text-right">Dias Operando</th>
                              <th className="py-3.5 px-4 text-right">Saldo em Aberto</th>
                              <th className="py-3.5 px-4">Revisão</th>
                              {canEvaluateDelinquency && <th className="py-3.5 px-4 text-right">Decisão</th>}
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-200 text-sm">
                            {monthlyEligibleKiosks.map((item) => (
                              <tr key={item.kioskId} data-testid={`monthly-eligible-row-${item.kioskId}`} className="hover:bg-slate-50 transition-colors">
                                <td className="py-3.5 px-4">
                                  <p className="font-bold text-slate-950">{item.name}</p>
                                  <p className="text-xs text-slate-700 font-mono tabular-nums mt-0.5 font-semibold">
                                    {item.code}
                                  </p>
                                </td>
                                <td className="py-3.5 px-4 text-right font-mono tabular-nums text-slate-900 font-semibold">
                                  {item.daysSinceBillingStart} dias
                                </td>
                                <td className="py-3.5 px-4 text-right font-mono tabular-nums text-slate-950 font-bold">
                                  {formatCurrencyBRL(item.openBalanceTotal)}
                                </td>
                                <td className="py-3.5 px-4 text-slate-800 font-medium">
                                  {item.alreadyReviewed ? 'Revisado (mantido quinzenal)' : 'Aguardando revisão'}
                                </td>
                                {canEvaluateDelinquency && (
                                  <td className="py-3.5 px-4 text-right whitespace-nowrap">
                                    <div className="inline-flex items-center gap-2">
                                      <button
                                        type="button"
                                        data-testid={`approve-monthly-btn-${item.kioskId}`}
                                        disabled={reviewingMonthlyKioskId === item.kioskId}
                                        onClick={() => handleReviewMonthlyEligibility(item.kioskId, 'approve_monthly')}
                                        className="min-h-[44px] px-3.5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed text-white text-xs font-bold cursor-pointer"
                                      >
                                        Aprovar Mensal
                                      </button>
                                      <button
                                        type="button"
                                        data-testid={`keep-biweekly-btn-${item.kioskId}`}
                                        disabled={reviewingMonthlyKioskId === item.kioskId}
                                        onClick={() => handleReviewMonthlyEligibility(item.kioskId, 'keep_biweekly')}
                                        className="min-h-[44px] px-3.5 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed text-slate-900 text-xs font-bold cursor-pointer"
                                      >
                                        Manter Quinzenal
                                      </button>
                                    </div>
                                  </td>
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {/* ================================================================= */}
          {/* F. BLOQUEIO E SUSPENSÃO GLOBAL DE CLIENTES (SUPERADMIN)           */}
          {/* ================================================================= */}
          {activeSection === 'kiosk_requests' && (
            <AdminKioskRequestsPanel
              adminRole={adminUser.role}
              kiosks={kiosks}
              onUnreadCountChange={setKioskRequestsUnreadCount}
              onKioskProfileApproved={() => {
                if (adminUser) {
                  void loadPlatformData(adminUser);
                }
                onKiosksUpdated?.();
              }}
              onGlobalFeedback={setGlobalFeedback}
            />
          )}

          {activeSection === 'customers' && (
            <AdminCustomerRestrictionsPanel
              adminRole={adminUser.role}
              onGlobalFeedback={setGlobalFeedback}
            />
          )}

          {/* ================================================================= */}
          {/* G. TRILHA DE AUDITORIA ADMINISTRATIVA                             */}
          {/* ================================================================= */}
          {activeSection === 'audit' && (
            <div className="space-y-5" data-testid="admin-audit-section">
              <div>
                <h1 className="text-xl font-black text-slate-950">
                  Trilha de Auditoria Administrativa
                </h1>
                <p className="text-sm text-slate-700 mt-1">
                  Histórico imutável e sanitizado de decisões cadastrais, ativações, suspensões e
                  acessos administrativos.
                </p>
              </div>

              {!canViewAuditLogs ? (
                <div
                  data-testid="audit-permission-denied"
                  className="p-6 rounded-xl bg-amber-50 border-2 border-amber-400 flex items-start gap-3 text-sm text-amber-950"
                >
                  <ShieldAlert className="w-5 h-5 text-amber-800 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-bold text-slate-950">
                      Permissão Insuficiente para Trilha de Auditoria
                    </p>
                    <p className="mt-1 text-slate-800">
                      Seu perfil atual (<strong>{ROLE_LABELS[adminUser.role]}</strong>) é dedicado à
                      análise cadastral e onboarding. A consulta de logs de auditoria é restrita aos
                      papéis <strong>Superadministrador</strong> e{' '}
                      <strong>Auditor Financeiro</strong>.
                    </p>
                  </div>
                </div>
              ) : (
                <>
                  {/* Barra de Filtros da Auditoria */}
                  <div className="p-4 rounded-xl bg-white border-2 border-slate-300 flex flex-wrap items-end gap-3.5 shadow-xs">
                    <div className="w-full sm:w-auto">
                      <label className="block text-xs font-bold text-slate-800 mb-1.5">
                        Tipo de Alvo
                      </label>
                      <select
                        value={auditTargetTypeFilter}
                        onChange={(e) => setAuditTargetTypeFilter(e.target.value)}
                        className="w-full sm:w-auto min-h-[44px] px-3.5 py-2.5 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 font-medium focus:outline-none focus:border-sky-600"
                      >
                        <option value="">Todos os alvos</option>
                        <option value="onboarding_request">Solicitações de Onboarding</option>
                        <option value="kiosk">Quiosques Operacionais</option>
                        <option value="admin_user">Contas Administrativas</option>
                      </select>
                    </div>

                    <div className="flex-1 min-w-[220px]">
                      <label className="block text-xs font-bold text-slate-800 mb-1.5">
                        Filtrar por ID do Alvo (Quiosque, Solicitação ou Admin)
                      </label>
                      <input
                        type="text"
                        value={auditTargetIdFilter}
                        onChange={(e) => setAuditTargetIdFilter(e.target.value)}
                        placeholder="Ex: kiosk-1794397869822"
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                      />
                    </div>

                    <div className="w-full sm:w-auto">
                      <label className="block text-xs font-bold text-slate-800 mb-1.5">
                        Limite de Registros
                      </label>
                      <select
                        value={auditLimitFilter}
                        onChange={(e) => setAuditLimitFilter(Number(e.target.value))}
                        className="w-full sm:w-auto min-h-[44px] px-3.5 py-2.5 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 font-medium focus:outline-none focus:border-sky-600"
                      >
                        <option value={25}>Últimos 25</option>
                        <option value={50}>Últimos 50</option>
                        <option value={100}>Últimos 100</option>
                      </select>
                    </div>

                    <button
                      type="button"
                      onClick={() => loadPlatformData(adminUser)}
                      className="min-h-[44px] px-5 py-2.5 rounded-xl bg-sky-700 hover:bg-sky-800 text-white text-sm font-bold transition-colors cursor-pointer whitespace-nowrap shadow-xs"
                    >
                      Aplicar Filtros
                    </button>
                  </div>

                  {auditAccessError && (
                    <div className="p-4 rounded-xl bg-rose-50 border-2 border-rose-500 text-sm font-medium text-rose-950">
                      {auditAccessError}
                    </div>
                  )}

                  {/* Tabela de Logs de Auditoria */}
                  <div className="bg-white border-2 border-slate-300 rounded-xl overflow-hidden shadow-xs">
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="border-b-2 border-slate-300 text-xs font-black text-slate-800 bg-slate-100">
                            <th className="py-3.5 px-4">Data / Hora (SP)</th>
                            <th className="py-3.5 px-4">Administrador</th>
                            <th className="py-3.5 px-4">Ação Executada</th>
                            <th className="py-3.5 px-4">Alvo</th>
                            <th className="py-3.5 px-4">Justificativa</th>
                            <th className="py-3.5 px-4 text-right">Detalhes</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200 text-sm">
                          {auditLogs.length === 0 ? (
                            <tr>
                              <td colSpan={6} className="py-8 px-4 text-center text-sm text-slate-700 font-medium">
                                Nenhum registro de auditoria encontrado.
                              </td>
                            </tr>
                          ) : (
                            auditLogs.map((log) => (
                              <tr
                                key={log.id}
                                data-testid={`audit-row-${log.id}`}
                                className="hover:bg-slate-50 transition-colors align-top"
                              >
                                <td className="py-3.5 px-4 font-mono tabular-nums text-slate-800 font-medium whitespace-nowrap text-xs">
                                  {getBrazilDateTimeStr(log.createdAt)}
                                </td>
                                <td className="py-3.5 px-4">
                                  <p className="font-bold text-slate-950">{log.adminName}</p>
                                  <p className="text-xs text-slate-700 break-all">{log.adminEmail}</p>
                                </td>
                                <td className="py-3.5 px-4">
                                  <p className="font-bold text-sky-800">
                                    {formatAuditActionLabel(log.action)}
                                  </p>
                                </td>
                                <td className="py-3.5 px-4 font-mono tabular-nums text-slate-900 text-xs">
                                  <span className="text-slate-700 font-semibold">
                                    {formatAuditTargetTypeLabel(log.targetType)}:
                                  </span>{' '}
                                  {log.targetId}
                                </td>
                                <td className="py-3.5 px-4 text-slate-800 min-w-[220px] break-words leading-relaxed">
                                  {log.justification || '—'}
                                </td>
                                <td className="py-3.5 px-4 text-right whitespace-nowrap">
                                  <button
                                    type="button"
                                    onClick={() => setSelectedAuditLog(log)}
                                    className="min-h-[44px] px-3.5 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-950 text-sm font-bold cursor-pointer"
                                  >
                                    Inspecionar
                                  </button>
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </main>

      {/* ===================================================================== */}
      {/* MODAL DE CONFIRMAÇÃO DE DECISÃO DE ONBOARDING                         */}
      {/* ===================================================================== */}
      {onboardingModalMode && selectedRequest && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div
            className="w-full max-w-lg max-h-[90vh] flex flex-col bg-white border-2 border-slate-300 rounded-2xl p-6 shadow-2xl space-y-4 overflow-y-auto text-slate-950"
            data-testid="onboarding-decision-modal"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-mono tabular-nums font-bold text-sky-800">
                  Protocolo: {selectedRequest.protocol}
                </p>
                <h3 className="text-lg font-black text-slate-950 mt-0.5 break-words">
                  {onboardingModalMode === 'approve' &&
                    `Confirmar Aprovação e Ativação de "${selectedRequest.kioskName}"`}
                  {onboardingModalMode === 'request_info' &&
                    `Solicitar Complementação Documental — "${selectedRequest.kioskName}"`}
                  {onboardingModalMode === 'reject' &&
                    `Confirmar Reprovação Formal — "${selectedRequest.kioskName}"`}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setOnboardingModalMode(null)}
                className="w-11 h-11 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-900 flex items-center justify-center shrink-0 cursor-pointer"
                aria-label="Fechar modal"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {decisionError && (
              <div className="p-3.5 rounded-xl bg-rose-50 border-2 border-rose-500 text-sm font-medium text-rose-950">
                {decisionError}
              </div>
            )}

            <form onSubmit={handleConfirmOnboardingDecision} className="space-y-4">
              {onboardingModalMode === 'approve' && (
                <>
                  <div className="p-4 rounded-xl bg-slate-50 border-2 border-slate-200 text-sm text-slate-800 space-y-1 leading-relaxed">
                    <p>
                      Ao confirmar, o backend criará de forma atômica o quiosque ativo na plataforma
                      com <strong className="text-slate-950">{selectedRequest.requestedUmbrellas} guarda-sóis</strong>, comissão
                      padrão de <strong className="text-slate-950">2.0%</strong>, conta de operador e PIN inicial de gerência.
                    </p>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-800 mb-1.5">
                      Observações da Aprovação (Opcional)
                    </label>
                    <textarea
                      rows={2}
                      data-testid="approve-notes-input"
                      value={decisionNotes}
                      onChange={(e) => setDecisionNotes(e.target.value)}
                      placeholder="Ex: Documentação e alvará conferidos pela equipe cadastral."
                      className="w-full min-h-[44px] px-3.5 py-2.5 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                    />
                  </div>
                </>
              )}

              {onboardingModalMode === 'request_info' && (
                <>
                  <div>
                    <label className="block text-xs font-bold text-slate-800 mb-1.5">
                      Orientações sobre os Documentos ou Dados Pendentes *
                    </label>
                    <textarea
                      rows={3}
                      required
                      data-testid="request-info-notes-input"
                      value={decisionNotes}
                      onChange={(e) => setDecisionNotes(e.target.value)}
                      placeholder="Descreva claramente quais documentos ou informações precisam ser complementados..."
                      className="w-full min-h-[44px] px-3.5 py-2.5 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-800 mb-1.5">
                      Itens Solicitados Separados por Vírgula (Opcional)
                    </label>
                    <input
                      type="text"
                      value={decisionRequestedItems}
                      onChange={(e) => setDecisionRequestedItems(e.target.value)}
                      placeholder="Ex: Alvará Municipal, Comprovante de CNPJ, Documento com Foto"
                      className="w-full min-h-[44px] px-3.5 py-2.5 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                    />
                  </div>
                </>
              )}

              {onboardingModalMode === 'reject' && (
                <>
                  <div>
                    <label className="block text-xs font-bold text-slate-800 mb-1.5">
                      Motivo / Justificativa Obrigatória da Reprovação *
                    </label>
                    <textarea
                      rows={3}
                      required
                      data-testid="reject-reason-input"
                      value={decisionReason}
                      onChange={(e) => setDecisionReason(e.target.value)}
                      placeholder="Informe o motivo formal da reprovação que ficará registrado na auditoria..."
                      className="w-full min-h-[44px] px-3.5 py-2.5 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-800 mb-1.5">
                      Notas Adicionais da Revisão (Opcional)
                    </label>
                    <input
                      type="text"
                      value={decisionNotes}
                      onChange={(e) => setDecisionNotes(e.target.value)}
                      placeholder="Observação complementar da análise..."
                      className="w-full min-h-[44px] px-3.5 py-2.5 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                    />
                  </div>
                </>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setOnboardingModalMode(null)}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-300 text-sm font-bold text-slate-900 cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  data-testid="confirm-onboarding-decision-btn"
                  disabled={isSubmittingDecision}
                  className={`min-h-[44px] px-5 py-2 rounded-xl text-sm font-bold text-white cursor-pointer disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed ${
                    onboardingModalMode === 'approve'
                      ? 'bg-emerald-700 hover:bg-emerald-800'
                      : onboardingModalMode === 'reject'
                      ? 'bg-rose-700 hover:bg-rose-800'
                      : 'bg-sky-700 hover:bg-sky-800'
                  }`}
                >
                  {isSubmittingDecision ? 'Processando no Backend...' : 'Confirmar Decisão'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL DE RESULTADO DA APROVAÇÃO E CREDENCIAIS INICIAIS GERADAS        */}
      {/* ===================================================================== */}
      {approvalResultModal && approvalResultModal.kiosk && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div
            className="w-full max-w-lg max-h-[90vh] flex flex-col bg-white border-2 border-emerald-600 rounded-2xl p-6 shadow-2xl space-y-4 overflow-y-auto text-slate-950"
            data-testid="approval-result-modal"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <CheckCircle2 className="w-6 h-6 text-emerald-700 shrink-0" />
                <div>
                  <h3 className="text-lg font-black text-slate-950">
                    Quiosque Aprovado e Ativado no Backend
                  </h3>
                  <p className="text-xs text-slate-700 font-mono tabular-nums font-medium mt-0.5">
                    Protocolo: {approvalResultModal.request?.protocol} · ID:{' '}
                    {approvalResultModal.kiosk.id}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setApprovalResultModal(null)}
                className="w-11 h-11 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-900 flex items-center justify-center shrink-0 cursor-pointer"
                aria-label="Fechar modal"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-sm text-slate-800 leading-relaxed">
              {approvalResultModal.message} As credenciais operacionais abaixo foram geradas pelo
              servidor e devem ser entregues com segurança ao responsável pelo estabelecimento:
            </p>

            <div className="p-4 rounded-xl bg-slate-50 border-2 border-slate-200 space-y-2.5 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-slate-700 font-medium">Código Oficial do Quiosque:</span>
                <span className="font-mono tabular-nums font-black text-slate-950">
                  {approvalResultModal.kiosk.code}
                </span>
              </div>

              {approvalResultModal.operatorCredentials && (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-slate-300">
                    <span className="text-slate-700 font-medium">Usuário do Operador:</span>
                    <div className="flex items-center gap-2">
                      <span
                        className="font-mono tabular-nums font-bold text-sky-800"
                        data-testid="generated-operator-username"
                      >
                        {approvalResultModal.operatorCredentials.username}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          handleCopyText(
                            approvalResultModal.operatorCredentials!.username,
                            'username'
                          )
                        }
                        className="min-h-[44px] min-w-[44px] rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-800 flex items-center justify-center cursor-pointer"
                        title="Copiar usuário"
                        aria-label="Copiar usuário"
                      >
                        {copiedCredentialField === 'username' ? (
                          <Check className="w-4 h-4 text-emerald-700" />
                        ) : (
                          <Copy className="w-4 h-4" />
                        )}
                      </button>
                    </div>
                  </div>

                  {approvalResultModal.operatorCredentials.generatedPassword && (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-slate-300">
                      <span className="text-slate-700 font-medium">Senha Inicial do Operador:</span>
                      <div className="flex items-center gap-2">
                        <span
                          className="font-mono tabular-nums font-bold text-amber-800"
                          data-testid="generated-operator-password"
                        >
                          {approvalResultModal.operatorCredentials.generatedPassword}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            handleCopyText(
                              approvalResultModal.operatorCredentials!.generatedPassword!,
                              'password'
                            )
                          }
                          className="min-h-[44px] min-w-[44px] rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-800 flex items-center justify-center cursor-pointer"
                          title="Copiar senha"
                          aria-label="Copiar senha"
                        >
                          {copiedCredentialField === 'password' ? (
                            <Check className="w-4 h-4 text-emerald-700" />
                          ) : (
                            <Copy className="w-4 h-4" />
                          )}
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-slate-300">
                    <span className="text-slate-700 font-medium">PIN Inicial de Gerência (Troca Obrigatória):</span>
                    <div className="flex items-center gap-2">
                      <span
                        className="font-mono tabular-nums font-black text-emerald-700"
                        data-testid="generated-manager-pin"
                      >
                        {approvalResultModal.operatorCredentials.initialManagerPin}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          handleCopyText(
                            approvalResultModal.operatorCredentials!.initialManagerPin,
                            'pin'
                          )
                        }
                        className="min-h-[44px] min-w-[44px] rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-800 flex items-center justify-center cursor-pointer"
                        title="Copiar PIN"
                        aria-label="Copiar PIN"
                      >
                        {copiedCredentialField === 'pin' ? (
                          <Check className="w-4 h-4 text-emerald-700" />
                        ) : (
                          <Copy className="w-4 h-4" />
                        )}
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>

            <div className="flex justify-end pt-2">
              <button
                type="button"
                data-testid="close-approval-result-btn"
                onClick={() => setApprovalResultModal(null)}
                className="min-h-[44px] px-5 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-sm font-bold text-white cursor-pointer"
              >
                Concluir e Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL DE CONFIRMAÇÃO DE AÇÃO EM QUIOSQUE (SUSPENDER / REATIVAR / DEL) */}
      {/* ===================================================================== */}
      {kioskActionTarget && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div
            className="w-full max-w-md max-h-[90vh] flex flex-col bg-white border-2 border-slate-300 rounded-2xl p-6 shadow-2xl space-y-4 overflow-y-auto text-slate-950"
            data-testid="kiosk-action-modal"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-mono tabular-nums font-bold text-sky-800">
                  Quiosque: {kioskActionTarget.kiosk.code}
                </p>
                <h3 className="text-lg font-black text-slate-950 mt-0.5 break-words">
                  {kioskActionTarget.action === 'suspend' &&
                    `Suspender "${kioskActionTarget.kiosk.name}"`}
                  {kioskActionTarget.action === 'reactivate' &&
                    `Reativar "${kioskActionTarget.kiosk.name}"`}
                  {kioskActionTarget.action === 'soft_delete' &&
                    `Excluir Logicamente "${kioskActionTarget.kiosk.name}"`}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setKioskActionTarget(null)}
                className="w-11 h-11 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-900 flex items-center justify-center shrink-0 cursor-pointer"
                aria-label="Fechar modal"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {kioskActionError && (
              <div className="p-3.5 rounded-xl bg-rose-50 border-2 border-rose-500 text-sm font-medium text-rose-950">
                {kioskActionError}
              </div>
            )}

            <form onSubmit={handleConfirmKioskAction} className="space-y-4">
              <p className="text-sm text-slate-800 leading-relaxed">
                {kioskActionTarget.action === 'suspend' &&
                  'A suspensão bloqueia imediatamente novos logins de operadores, abertura de comandas e oculta o quiosque da busca pública do aplicativo Cliente.'}
                {kioskActionTarget.action === 'reactivate' &&
                  'A reativação restabelece o status ativo do quiosque, permitindo operações e listagem pública.'}
                {kioskActionTarget.action === 'soft_delete' &&
                  'A exclusão lógica marca o registro como desativado sem apagar o histórico financeiro do banco de dados.'}
              </p>

              <div>
                <label className="block text-xs font-bold text-slate-800 mb-1.5">
                  {kioskActionTarget.action === 'suspend'
                    ? 'Motivo da Suspensão (Obrigatório) *'
                    : 'Justificativa Administrativa'}
                </label>
                <textarea
                  rows={3}
                  required={kioskActionTarget.action === 'suspend'}
                  data-testid="kiosk-action-reason-input"
                  value={kioskActionReason}
                  onChange={(e) => setKioskActionReason(e.target.value)}
                  placeholder="Informe a justificativa para registro na trilha de auditoria..."
                  className="w-full min-h-[44px] px-3.5 py-2.5 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                />
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setKioskActionTarget(null)}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-300 text-sm font-bold text-slate-900 cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  data-testid="confirm-kiosk-action-btn"
                  disabled={isSubmittingKioskAction}
                  className={`min-h-[44px] px-5 py-2 rounded-xl text-sm font-bold text-white cursor-pointer disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed ${
                    kioskActionTarget.action === 'reactivate'
                      ? 'bg-emerald-700 hover:bg-emerald-800'
                      : kioskActionTarget.action === 'suspend'
                      ? 'bg-amber-700 hover:bg-amber-800'
                      : 'bg-rose-700 hover:bg-rose-800'
                  }`}
                >
                  {isSubmittingKioskAction ? 'Executando...' : 'Confirmar'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL DE RECUPERAÇÃO DE ACESSO DO QUIOSQUE (NOVO USUÁRIO E SENHA)     */}
      {/* ===================================================================== */}
      {recoverTargetKiosk && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div
            className="w-full max-w-lg max-h-[90vh] flex flex-col bg-white border-2 border-slate-300 rounded-2xl p-6 shadow-2xl space-y-4 my-4 overflow-y-auto text-slate-950"
            data-testid="recover-kiosk-access-modal"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-mono tabular-nums font-bold text-sky-800">
                  Quiosque: {recoverTargetKiosk.code}
                </p>
                <h3 className="text-lg font-black text-slate-950 mt-0.5 break-words flex items-center gap-2">
                  <KeyRound className="w-5 h-5 text-sky-700 shrink-0" />
                  <span>Recuperar Acesso — &quot;{recoverTargetKiosk.name}&quot;</span>
                </h3>
              </div>
              <button
                type="button"
                onClick={handleCloseRecoverModal}
                className="w-11 h-11 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-900 flex items-center justify-center shrink-0 cursor-pointer"
                aria-label="Fechar modal de recuperação"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-3.5 rounded-xl bg-amber-50 border-2 border-amber-400 text-xs text-amber-950 leading-relaxed flex items-start gap-2.5">
              <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold">Ação de segurança crítica:</p>
                <p className="mt-0.5">
                  Todas as credenciais e sessões ativas anteriores de <strong>proprietário</strong> deste
                  quiosque serão <strong>revogadas imediatamente</strong>. Pedidos, cardápio, guarda-sóis,
                  cobranças e status operacional atual ({recoverTargetKiosk.status || 'ativo'}) serão preservados.
                </p>
              </div>
            </div>

            {recoverError && (
              <div
                className="p-3.5 rounded-xl bg-rose-50 border-2 border-rose-500 text-sm font-medium text-rose-950"
                data-testid="recover-kiosk-error"
              >
                {recoverError}
              </div>
            )}

            <form onSubmit={handleSubmitRecoverKioskAccess} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">
                    Novo Usuário (Opcional)
                  </label>
                  <input
                    type="text"
                    autoComplete="off"
                    data-testid="recover-kiosk-username-input"
                    value={recoverUsername}
                    onChange={(e) => setRecoverUsername(e.target.value)}
                    placeholder="Em branco = gerar automático"
                    className="w-full min-h-[44px] px-3.5 py-2 text-sm font-mono bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-500 focus:outline-none focus:border-sky-600"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">
                    Nome do Proprietário (Opcional)
                  </label>
                  <input
                    type="text"
                    data-testid="recover-kiosk-name-input"
                    value={recoverOwnerName}
                    onChange={(e) => setRecoverOwnerName(e.target.value)}
                    placeholder={recoverTargetKiosk.managerName || 'Proprietário'}
                    className="w-full min-h-[44px] px-3.5 py-2 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-500 focus:outline-none focus:border-sky-600"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">
                    Nova Senha (Opcional)
                  </label>
                  <div className="relative">
                    <input
                      type={showRecoverPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      data-testid="recover-kiosk-password-input"
                      value={recoverPassword}
                      onChange={(e) => setRecoverPassword(e.target.value)}
                      placeholder="Em branco = gerar forte"
                      className="w-full min-h-[44px] pl-3.5 pr-11 py-2 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-500 focus:outline-none focus:border-sky-600"
                    />
                    <button
                      type="button"
                      onClick={() => setShowRecoverPassword((prev) => !prev)}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 w-9 h-9 rounded-lg hover:bg-slate-100 text-slate-700 flex items-center justify-center cursor-pointer"
                      aria-label={showRecoverPassword ? 'Ocultar senha' : 'Mostrar senha'}
                    >
                      {showRecoverPassword ? (
                        <EyeOff className="w-4 h-4" />
                      ) : (
                        <Eye className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">
                    Confirmar Nova Senha
                  </label>
                  <input
                    type={showRecoverPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    data-testid="recover-kiosk-confirm-password-input"
                    value={recoverConfirmPassword}
                    onChange={(e) => setRecoverConfirmPassword(e.target.value)}
                    disabled={!recoverPassword}
                    placeholder={recoverPassword ? 'Repita a nova senha' : 'Não necessário'}
                    className="w-full min-h-[44px] px-3.5 py-2 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-500 focus:outline-none focus:border-sky-600 disabled:bg-slate-100 disabled:text-slate-500"
                  />
                </div>
              </div>

              {recoverPassword.length > 0 && (
                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 grid grid-cols-2 gap-1.5 text-xs">
                  {[
                    { ok: recoverPassword.length >= 10, label: 'Mínimo 10 caracteres' },
                    { ok: /[A-Z]/.test(recoverPassword), label: 'Letra maiúscula' },
                    { ok: /[a-z]/.test(recoverPassword), label: 'Letra minúscula' },
                    { ok: /[0-9]/.test(recoverPassword), label: 'Número' },
                    { ok: /[^A-Za-z0-9]/.test(recoverPassword), label: 'Caractere especial' },
                    {
                      ok:
                        recoverConfirmPassword.length > 0 &&
                        recoverPassword === recoverConfirmPassword,
                      label: 'Confirmação idêntica',
                    },
                  ].map((rule) => (
                    <div
                      key={rule.label}
                      className={`flex items-center gap-1.5 font-medium ${
                        rule.ok ? 'text-emerald-800' : 'text-slate-600'
                      }`}
                    >
                      {rule.ok ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                      ) : (
                        <Lock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      )}
                      <span>{rule.label}</span>
                    </div>
                  ))}
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-800 mb-1.5">
                  Justificativa Administrativa (Obrigatória) *
                </label>
                <textarea
                  rows={3}
                  required
                  data-testid="recover-kiosk-justification-input"
                  value={recoverJustification}
                  onChange={(e) => setRecoverJustification(e.target.value)}
                  placeholder="Ex.: Proprietário perdeu acesso após troca de aparelho; identidade validada."
                  className="w-full min-h-[44px] px-3.5 py-2.5 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 placeholder-slate-500 focus:outline-none focus:border-sky-600"
                />
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={handleCloseRecoverModal}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-300 text-sm font-bold text-slate-900 cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  data-testid="confirm-recover-kiosk-btn"
                  disabled={isSubmittingRecover}
                  className="min-h-[44px] px-5 py-2 rounded-xl bg-sky-700 hover:bg-sky-800 text-sm font-bold text-white cursor-pointer disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed inline-flex items-center gap-1.5"
                >
                  <KeyRound className="w-4 h-4" />
                  <span>{isSubmittingRecover ? 'Recuperando...' : 'Gerar Novo Acesso'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL DE CREDENCIAIS GERADAS NA RECUPERAÇÃO (EXIBIÇÃO ÚNICA)          */}
      {/* ===================================================================== */}
      {recoverResultModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div
            className="w-full max-w-lg max-h-[90vh] flex flex-col bg-white border-2 border-sky-500 rounded-2xl p-6 shadow-2xl space-y-4 overflow-y-auto text-slate-950"
            data-testid="recover-kiosk-result-modal"
          >
            <div className="flex items-start gap-3">
              <div className="w-11 h-11 rounded-xl bg-sky-100 border border-sky-300 text-sky-800 flex items-center justify-center shrink-0">
                <CheckCircle2 className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-lg font-black text-slate-950">
                  Acesso Recuperado com Sucesso
                </h3>
                <p className="text-sm text-slate-700 mt-0.5">
                  Quiosque <strong>{recoverResultModal.kiosk.name}</strong> ({recoverResultModal.kiosk.code})
                </p>
              </div>
            </div>

            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-300 text-xs text-amber-950 space-y-1">
              <p className="font-bold">
                {recoverResultModal.revokedOwnerAccountsCount > 0
                  ? `${recoverResultModal.revokedOwnerAccountsCount} acesso(s) anterior(es) de proprietário foram revogados imediatamente.`
                  : 'Nenhum acesso ativo anterior de proprietário foi encontrado; nova conta criada.'}
              </p>
              {recoverResultModal.revokedOwnerUsernames.length > 0 && (
                <p className="font-mono text-[11px] text-amber-900">
                  Revogados: {recoverResultModal.revokedOwnerUsernames.join(', ')}
                </p>
              )}
              <p>
                O proprietário será obrigado a <strong>definir uma nova senha pessoal</strong> no primeiro login.
              </p>
              {recoverResultModal.kiosk.status === 'suspenso' && (
                <p className="font-bold text-rose-900">
                  Atenção: o quiosque continua com status SUSPENSO até ser reativado manualmente.
                </p>
              )}
            </div>

            <div className="space-y-3 bg-slate-50 border border-slate-200 rounded-xl p-4">
              <div>
                <p className="text-xs font-bold text-slate-600 uppercase tracking-wide">
                  Novo Usuário de Acesso
                </p>
                <div className="flex items-center justify-between gap-2 mt-1">
                  <code
                    className="text-base font-mono font-black text-slate-950 break-all"
                    data-testid="recover-result-username"
                  >
                    {recoverResultModal.username}
                  </code>
                  <button
                    type="button"
                    onClick={() => handleCopyText(recoverResultModal.username, 'recover_user')}
                    className="min-h-[44px] min-w-[44px] rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-800 flex items-center justify-center shrink-0 cursor-pointer"
                    title="Copiar usuário"
                    aria-label="Copiar usuário"
                  >
                    {copiedCredentialField === 'recover_user' ? (
                      <Check className="w-4 h-4 text-emerald-700" />
                    ) : (
                      <Copy className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>

              {recoverResultModal.generatedPassword ? (
                <div className="pt-3 border-t border-slate-200">
                  <p className="text-xs font-bold text-rose-800 uppercase tracking-wide">
                    Senha Temporária (Exibição Única)
                  </p>
                  <div className="flex items-center justify-between gap-2 mt-1">
                    <code
                      className="text-base font-mono font-black text-slate-950 break-all select-all"
                      data-testid="recover-result-password"
                    >
                      {recoverResultModal.generatedPassword}
                    </code>
                    <button
                      type="button"
                      onClick={() =>
                        handleCopyText(
                          recoverResultModal.generatedPassword || '',
                          'recover_pass'
                        )
                      }
                      className="min-h-[44px] min-w-[44px] rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-800 flex items-center justify-center shrink-0 cursor-pointer"
                      title="Copiar senha temporária"
                      aria-label="Copiar senha temporária"
                    >
                      {copiedCredentialField === 'recover_pass' ? (
                        <Check className="w-4 h-4 text-emerald-700" />
                      ) : (
                        <Copy className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                  <p className="text-xs text-slate-700 mt-1.5">
                    Copie e entregue esta senha por canal seguro ao proprietário. Por segurança, ela não poderá ser consultada novamente após fechar esta janela.
                  </p>
                </div>
              ) : (
                <div className="pt-3 border-t border-slate-200 text-xs text-slate-700">
                  A senha personalizada informada foi aplicada com criptografia segura e não é exibida novamente por proteção.
                </div>
              )}
            </div>

            <div className="flex justify-end pt-2">
              <button
                type="button"
                data-testid="close-recover-result-btn"
                onClick={() => setRecoverResultModal(null)}
                className="min-h-[44px] px-5 py-2.5 rounded-xl bg-sky-700 hover:bg-sky-800 text-sm font-bold text-white cursor-pointer"
              >
                Concluir e Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL DE NOVO CADASTRO INTERNO PELO ADMIN (origin: direto_admin)      */}
      {/* ===================================================================== */}
      {isNewRequestModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="w-full max-w-xl max-h-[90vh] flex flex-col bg-white border-2 border-slate-300 rounded-2xl p-6 shadow-2xl space-y-4 my-4 overflow-y-auto text-slate-950">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-lg font-black text-slate-950">
                  Registrar Solicitação Interna de Quiosque
                </h3>
                <p className="text-sm text-slate-700 mt-0.5">
                  A solicitação entrará na fila unificada com status &quot;Em Análise&quot; para
                  conferência e aprovação.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsNewRequestModalOpen(false)}
                className="w-11 h-11 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-900 flex items-center justify-center shrink-0 cursor-pointer"
                aria-label="Fechar modal"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {newReqError && (
              <div className="p-3.5 rounded-xl bg-rose-50 border-2 border-rose-500 text-sm font-medium text-rose-950">
                {newReqError}
              </div>
            )}

            <form onSubmit={handleCreateInternalRequest} className="space-y-3.5 text-sm">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">
                    Nome Fantasia do Quiosque *
                  </label>
                  <input
                    type="text"
                    required
                    value={newReqForm.kioskName}
                    onChange={(e) => setNewReqForm({ ...newReqForm, kioskName: e.target.value })}
                    placeholder="Ex: Quiosque Maré Mansa"
                    className="w-full min-h-[44px] px-3.5 py-2.5 bg-white border-2 border-slate-300 rounded-xl text-sm text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">
                    Razão Social / Titular
                  </label>
                  <input
                    type="text"
                    value={newReqForm.legalName}
                    onChange={(e) => setNewReqForm({ ...newReqForm, legalName: e.target.value })}
                    placeholder="Ex: Maré Mansa Alimentos Ltda"
                    className="w-full min-h-[44px] px-3.5 py-2.5 bg-white border-2 border-slate-300 rounded-xl text-sm text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">Tipo Doc.</label>
                  <select
                    value={newReqForm.documentType}
                    onChange={(e) =>
                      setNewReqForm({
                        ...newReqForm,
                        documentType: e.target.value as 'CNPJ' | 'CPF',
                      })
                    }
                    className="w-full min-h-[44px] px-3.5 py-2.5 bg-white border-2 border-slate-300 rounded-xl text-sm text-slate-950 font-medium focus:outline-none focus:border-sky-600"
                  >
                    <option value="CNPJ">CNPJ</option>
                    <option value="CPF">CPF</option>
                  </select>
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">
                    Número do Documento
                  </label>
                  <input
                    type="text"
                    value={newReqForm.documentNumber}
                    onChange={(e) =>
                      setNewReqForm({ ...newReqForm, documentNumber: e.target.value })
                    }
                    placeholder="00.000.000/0001-00"
                    className="w-full min-h-[44px] px-3.5 py-2.5 bg-white border-2 border-slate-300 rounded-xl text-sm text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">Praia *</label>
                  <input
                    type="text"
                    required
                    value={newReqForm.beach}
                    onChange={(e) => setNewReqForm({ ...newReqForm, beach: e.target.value })}
                    placeholder="Ex: Praia de Copacabana"
                    className="w-full min-h-[44px] px-3.5 py-2.5 bg-white border-2 border-slate-300 rounded-xl text-sm text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">Cidade *</label>
                  <input
                    type="text"
                    required
                    value={newReqForm.city}
                    onChange={(e) => setNewReqForm({ ...newReqForm, city: e.target.value })}
                    placeholder="Ex: Rio de Janeiro"
                    className="w-full min-h-[44px] px-3.5 py-2.5 bg-white border-2 border-slate-300 rounded-xl text-sm text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">UF *</label>
                  <input
                    type="text"
                    required
                    maxLength={2}
                    value={newReqForm.state}
                    onChange={(e) =>
                      setNewReqForm({ ...newReqForm, state: e.target.value.toUpperCase() })
                    }
                    className="w-full min-h-[44px] px-3.5 py-2.5 bg-white border-2 border-slate-300 rounded-xl text-sm text-slate-950 focus:outline-none focus:border-sky-600"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">
                    Nome do Responsável *
                  </label>
                  <input
                    type="text"
                    required
                    value={newReqForm.managerName}
                    onChange={(e) => setNewReqForm({ ...newReqForm, managerName: e.target.value })}
                    placeholder="Nome completo"
                    className="w-full min-h-[44px] px-3.5 py-2.5 bg-white border-2 border-slate-300 rounded-xl text-sm text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">
                    Guarda-sóis Solicitados
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={200}
                    value={newReqForm.requestedUmbrellas}
                    onChange={(e) =>
                      setNewReqForm({
                        ...newReqForm,
                        requestedUmbrellas: Number(e.target.value) || 20,
                      })
                    }
                    className="w-full min-h-[44px] px-3.5 py-2.5 bg-white border-2 border-slate-300 rounded-xl text-sm text-slate-950 font-mono focus:outline-none focus:border-sky-600"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">
                    Telefone com DDD *
                  </label>
                  <input
                    type="text"
                    required
                    value={newReqForm.phone}
                    onChange={(e) => setNewReqForm({ ...newReqForm, phone: e.target.value })}
                    placeholder="21999998888"
                    className="w-full min-h-[44px] px-3.5 py-2.5 bg-white border-2 border-slate-300 rounded-xl text-sm text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">E-mail *</label>
                  <input
                    type="email"
                    required
                    value={newReqForm.email}
                    onChange={(e) => setNewReqForm({ ...newReqForm, email: e.target.value })}
                    placeholder="contato@quiosque.com.br"
                    className="w-full min-h-[44px] px-3.5 py-2.5 bg-white border-2 border-slate-300 rounded-xl text-sm text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                  />
                </div>
              </div>

              <div className="flex flex-wrap justify-end gap-2.5 pt-3">
                <button
                  type="button"
                  onClick={() => setIsNewRequestModalOpen(false)}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-300 text-sm font-bold text-slate-900 cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isCreatingNewReq}
                  className="min-h-[44px] px-5 py-2 rounded-xl bg-sky-700 hover:bg-sky-800 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed text-sm font-bold text-white cursor-pointer"
                >
                  {isCreatingNewReq ? 'Registrando...' : 'Enviar para Fila de Análise'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL DE INSPEÇÃO DE REGISTRO DE AUDITORIA                            */}
      {/* ===================================================================== */}
      {selectedAuditLog && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="w-full max-w-lg max-h-[90vh] flex flex-col bg-white border-2 border-slate-300 rounded-2xl p-6 shadow-2xl space-y-4 overflow-y-auto text-slate-950">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-mono tabular-nums font-bold text-sky-800">
                  Registro: {selectedAuditLog.id}
                </p>
                <h3 className="text-lg font-black text-slate-950 mt-0.5">
                  {formatAuditActionLabel(selectedAuditLog.action)}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedAuditLog(null)}
                className="w-11 h-11 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-900 flex items-center justify-center shrink-0 cursor-pointer"
                aria-label="Fechar modal"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 rounded-xl bg-slate-50 border-2 border-slate-200 space-y-2 text-sm">
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-slate-700 font-medium">Data/Hora (SP):</span>
                <span className="font-mono tabular-nums font-bold text-slate-950 text-xs">
                  {getBrazilDateTimeStr(selectedAuditLog.createdAt)}
                </span>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-slate-700 font-medium">Administrador:</span>
                <span className="text-slate-950 font-semibold text-right break-all">
                  {selectedAuditLog.adminName} ({selectedAuditLog.adminEmail})
                </span>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-slate-700 font-medium">Alvo:</span>
                <span className="font-mono tabular-nums text-slate-950 font-semibold text-xs">
                  {formatAuditTargetTypeLabel(selectedAuditLog.targetType)} /{' '}
                  {selectedAuditLog.targetId}
                </span>
              </div>
              {selectedAuditLog.ipAddress && (
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="text-slate-700 font-medium">IP de Origem:</span>
                  <span className="font-mono tabular-nums text-slate-900 font-semibold text-xs">
                    {selectedAuditLog.ipAddress}
                  </span>
                </div>
              )}
              {selectedAuditLog.justification && (
                <div className="pt-2 border-t border-slate-300">
                  <span className="text-slate-700 font-bold block mb-0.5 text-xs">Justificativa:</span>
                  <p className="text-slate-950 leading-relaxed">{selectedAuditLog.justification}</p>
                </div>
              )}
            </div>

            {selectedAuditLog.previousState && (
              <div>
                <p className="text-xs font-bold text-slate-800 mb-1.5">
                  Estado Anterior (Sanitizado):
                </p>
                <pre className="p-3.5 rounded-xl bg-slate-50 border-2 border-slate-200 text-xs font-mono text-slate-900 overflow-x-auto">
                  {selectedAuditLog.previousState}
                </pre>
              </div>
            )}

            {selectedAuditLog.newState && (
              <div>
                <p className="text-xs font-bold text-slate-800 mb-1.5">
                  Novo Estado (Sanitizado):
                </p>
                <pre className="p-3.5 rounded-xl bg-slate-50 border-2 border-slate-200 text-xs font-mono text-slate-900 overflow-x-auto">
                  {selectedAuditLog.newState}
                </pre>
              </div>
            )}

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setSelectedAuditLog(null)}
                className="min-h-[44px] px-5 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-sm font-bold text-white cursor-pointer"
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL DE REVOGAÇÃO DE SESSÕES DE ADMINISTRADOR (SUPERADMIN)           */}
      {/* ===================================================================== */}
      {isRevokeModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="w-full max-w-md max-h-[90vh] flex flex-col bg-white border-2 border-slate-300 rounded-2xl p-6 shadow-2xl space-y-4 overflow-y-auto text-slate-950">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-lg font-black text-slate-950">
                  Revogar Sessões de Administrador
                </h3>
                <p className="text-sm text-slate-700 mt-1">
                  Incrementa o token_version no banco e invalida imediatamente todos os tokens
                  ativos da conta informada.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsRevokeModalOpen(false)}
                className="w-11 h-11 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-900 flex items-center justify-center shrink-0 cursor-pointer"
                aria-label="Fechar modal"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleRevokeAdminSessions} className="space-y-4 text-sm">
              <div>
                <label className="block text-xs font-bold text-slate-800 mb-1.5">
                  ID do Administrador Alvo *
                </label>
                <input
                  type="text"
                  required
                  value={revokeTargetAdminId}
                  onChange={(e) => setRevokeTargetAdminId(e.target.value)}
                  placeholder={`Ex: ${adminUser.id}`}
                  className="w-full min-h-[44px] px-3.5 py-2.5 bg-white border-2 border-slate-300 rounded-xl text-sm text-slate-950 font-mono placeholder-slate-600 focus:outline-none focus:border-sky-600"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-800 mb-1.5">
                  Justificativa da Revogação
                </label>
                <input
                  type="text"
                  value={revokeJustification}
                  onChange={(e) => setRevokeJustification(e.target.value)}
                  placeholder="Ex: Rotação preventiva de credenciais"
                  className="w-full min-h-[44px] px-3.5 py-2.5 bg-white border-2 border-slate-300 rounded-xl text-sm text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600"
                />
              </div>

              <div className="flex flex-wrap justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setIsRevokeModalOpen(false)}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-300 text-sm font-bold text-slate-900 cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isRevokingSession}
                  className="min-h-[44px] px-5 py-2 rounded-xl bg-amber-700 hover:bg-amber-800 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed text-sm font-bold text-white cursor-pointer"
                >
                  {isRevokingSession ? 'Revogando...' : 'Revogar Sessões Agora'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL DE ALTERAÇÃO DA PRÓPRIA SENHA ADMINISTRATIVA                    */}
      {/* ===================================================================== */}
      {isChangePasswordModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
          aria-labelledby="admin-change-password-modal-title"
        >
          <div className="w-full max-w-md max-h-[90vh] flex flex-col bg-white border-2 border-slate-300 rounded-2xl p-6 space-y-5 shadow-2xl overflow-y-auto text-slate-950">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3
                  id="admin-change-password-modal-title"
                  className="text-base font-black text-slate-950 flex items-center gap-2"
                >
                  <Lock className="w-5 h-5 text-sky-700 shrink-0" />
                  <span>Alterar Senha</span>
                </h3>
                <p className="text-sm text-slate-700 mt-1 leading-relaxed">
                  Conta autenticada: <span className="text-slate-950 font-bold break-all">{adminUser.email}</span>. Ao confirmar, todas as sessões anteriores serão invalidadas e sua sessão atual receberá um novo token.
                </p>
              </div>
              <button
                type="button"
                onClick={handleCloseChangePasswordModal}
                className="w-11 h-11 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-900 flex items-center justify-center shrink-0 transition-colors cursor-pointer"
                aria-label="Cancelar e fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {changePasswordError && (
              <div
                role="alert"
                data-testid="admin-change-password-error"
                className="p-3.5 rounded-xl bg-rose-50 border-2 border-rose-500 text-sm font-medium text-rose-950 flex items-start gap-2.5"
              >
                <AlertTriangle className="w-5 h-5 text-rose-700 shrink-0 mt-0.5" />
                <span>{changePasswordError}</span>
              </div>
            )}

            <form onSubmit={handleChangePasswordSubmit} className="space-y-4 text-sm" noValidate>
              {/* Campo 1: Senha atual */}
              <div>
                <label
                  htmlFor="admin-current-password-input"
                  className="block text-xs font-bold text-slate-800 mb-1.5"
                >
                  Senha atual
                </label>
                <div className="relative">
                  <input
                    id="admin-current-password-input"
                    data-testid="admin-current-password-input"
                    type={showCurrentPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    value={currentPasswordInput}
                    onChange={(e) => setCurrentPasswordInput(e.target.value)}
                    placeholder="Digite sua senha atual"
                    className="w-full min-h-[44px] pl-3.5 pr-12 py-2.5 bg-white border-2 border-slate-300 focus:border-sky-600 focus:outline-none rounded-xl text-sm text-slate-950 placeholder-slate-600"
                  />
                  <button
                    type="button"
                    onClick={() => setShowCurrentPassword((prev) => !prev)}
                    className="absolute inset-y-0 right-0 min-w-[44px] px-3 flex items-center justify-center text-slate-700 hover:text-slate-950 cursor-pointer"
                    aria-label={showCurrentPassword ? 'Ocultar senha atual' : 'Visualizar senha atual'}
                  >
                    {showCurrentPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                  </button>
                </div>
              </div>

              {/* Campo 2: Nova senha */}
              <div>
                <label
                  htmlFor="admin-new-password-input"
                  className="block text-xs font-bold text-slate-800 mb-1.5"
                >
                  Nova senha
                </label>
                <div className="relative">
                  <input
                    id="admin-new-password-input"
                    data-testid="admin-new-password-input"
                    type={showNewPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={newPasswordInput}
                    onChange={(e) => setNewPasswordInput(e.target.value)}
                    placeholder="Digite a nova senha forte"
                    className="w-full min-h-[44px] pl-3.5 pr-12 py-2.5 bg-white border-2 border-slate-300 focus:border-sky-600 focus:outline-none rounded-xl text-sm text-slate-950 placeholder-slate-600"
                  />
                  <button
                    type="button"
                    onClick={() => setShowNewPassword((prev) => !prev)}
                    className="absolute inset-y-0 right-0 min-w-[44px] px-3 flex items-center justify-center text-slate-700 hover:text-slate-950 cursor-pointer"
                    aria-label={showNewPassword ? 'Ocultar nova senha' : 'Visualizar nova senha'}
                  >
                    {showNewPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                  </button>
                </div>
              </div>

              {/* Campo 3: Confirmar nova senha */}
              <div>
                <label
                  htmlFor="admin-confirm-password-input"
                  className="block text-xs font-bold text-slate-800 mb-1.5"
                >
                  Confirmar nova senha
                </label>
                <div className="relative">
                  <input
                    id="admin-confirm-password-input"
                    data-testid="admin-confirm-password-input"
                    type={showConfirmPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={confirmPasswordInput}
                    onChange={(e) => setConfirmPasswordInput(e.target.value)}
                    placeholder="Repita a nova senha"
                    className="w-full min-h-[44px] pl-3.5 pr-12 py-2.5 bg-white border-2 border-slate-300 focus:border-sky-600 focus:outline-none rounded-xl text-sm text-slate-950 placeholder-slate-600"
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmPassword((prev) => !prev)}
                    className="absolute inset-y-0 right-0 min-w-[44px] px-3 flex items-center justify-center text-slate-700 hover:text-slate-950 cursor-pointer"
                    aria-label={
                      showConfirmPassword
                        ? 'Ocultar confirmação da nova senha'
                        : 'Visualizar confirmação da nova senha'
                    }
                  >
                    {showConfirmPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                  </button>
                </div>
              </div>

              {/* Requisitos de segurança informados antes da confirmação */}
              <div className="pt-3 border-t-2 border-slate-200 space-y-2 text-xs">
                <p className="font-bold text-slate-900">Requisitos obrigatórios da nova senha:</p>
                <ul className="space-y-1.5">
                  {[
                    { ok: passwordValidationChecks.minLength, label: 'Mínimo de 10 caracteres' },
                    { ok: passwordValidationChecks.hasUpper, label: 'Pelo menos uma letra maiúscula (A–Z)' },
                    { ok: passwordValidationChecks.hasLower, label: 'Pelo menos uma letra minúscula (a–z)' },
                    { ok: passwordValidationChecks.hasNumber, label: 'Pelo menos um número (0–9)' },
                    {
                      ok: passwordValidationChecks.hasSpecial,
                      label: 'Pelo menos um caractere especial (ex.: !@#$%&*)',
                    },
                    {
                      ok:
                        newPasswordInput.length > 0 &&
                        currentPasswordInput.length > 0 &&
                        newPasswordInput !== currentPasswordInput,
                      label: 'Diferente da senha atual informada',
                    },
                    {
                      ok: passwordValidationChecks.matchesConfirm,
                      label: 'Confirmação idêntica à nova senha',
                    },
                  ].map((item) => (
                    <li
                      key={item.label}
                      className={`flex items-center gap-2 font-medium ${
                        item.ok ? 'text-emerald-800' : 'text-slate-700'
                      }`}
                    >
                      {item.ok ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                      ) : (
                        <XCircle className="w-4 h-4 text-slate-600 shrink-0" />
                      )}
                      <span>{item.label}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2.5 pt-3 border-t-2 border-slate-200">
                <button
                  type="button"
                  data-testid="admin-cancel-change-password-btn"
                  onClick={handleCloseChangePasswordModal}
                  disabled={isChangingPassword}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-300 disabled:bg-slate-200 disabled:text-slate-600 text-sm font-bold text-slate-900 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  data-testid="admin-submit-change-password-btn"
                  disabled={!passwordValidationChecks.allValid || isChangingPassword}
                  className="min-h-[44px] px-5 py-2 rounded-xl bg-sky-700 hover:bg-sky-800 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed text-sm font-bold text-white transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  {isChangingPassword ? 'Alterando...' : 'Alterar Senha'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL: REGISTRO MANUAL DE PAGAMENTO DE COMISSÃO (ETAPA E2.3)      */}
      {/* ================================================================= */}
      {isPaymentModalOpen && canEvaluateDelinquency && selectedBillingKiosk && selectedPaymentCycle && (
        <div
          data-testid="billing-record-payment-modal"
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
        >
          <div className="w-full max-w-lg max-h-[90vh] flex flex-col bg-white border-2 border-slate-300 rounded-2xl shadow-2xl overflow-hidden text-slate-950">
            <div className="px-6 py-4 border-b-2 border-slate-200 bg-slate-50 flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-xl bg-emerald-100 border-2 border-emerald-500 flex items-center justify-center text-emerald-800 shrink-0">
                  <DollarSign className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-base font-black text-slate-950">Registrar Pagamento de Comissão</h2>
                  <p className="text-xs font-medium text-slate-700">
                    {selectedBillingKiosk.kioskName} · {selectedBillingKiosk.kioskCode}
                  </p>
                </div>
              </div>
              <button
                type="button"
                data-testid="close-record-payment-modal-btn"
                onClick={handleCloseRecordPaymentModal}
                disabled={isSubmittingPayment}
                className="w-11 h-11 rounded-lg bg-white hover:bg-slate-200 border border-slate-300 text-slate-900 flex items-center justify-center disabled:bg-slate-200 disabled:text-slate-600 cursor-pointer shrink-0"
                aria-label="Fechar modal de pagamento"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form
              onSubmit={handleConfirmBillingPayment}
              className="p-6 space-y-4 text-sm overflow-y-auto"
            >
              <div className="p-4 rounded-xl bg-slate-50 border-2 border-slate-200 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-slate-700 font-medium">Saldo pendente do ciclo selecionado</span>
                  <span
                    data-testid="payment-modal-cycle-remaining"
                    className="font-mono tabular-nums font-black text-amber-800"
                  >
                    {formatCurrencyBRL(selectedPaymentCycle.remainingAmount)}
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-slate-700 font-medium">Saldo pendente total do quiosque</span>
                  <span className="font-mono tabular-nums font-bold text-slate-950">
                    {formatCurrencyBRL(billingDetailTotals.totalRemaining)}
                  </span>
                </div>
                {paymentValidationPreview && paymentValidationPreview.valid && (
                  <div
                    data-testid="payment-balance-preview"
                    className="pt-2 border-t border-slate-300 flex flex-wrap items-center justify-between gap-2"
                  >
                    <span className="text-slate-900 font-bold">
                      {paymentValidationPreview.isFullSettlement
                        ? 'Saldo após pagamento (Quitação Total)'
                        : 'Saldo restante após pagamento parcial'}
                    </span>
                    <span
                      className={`font-mono tabular-nums font-black ${
                        paymentValidationPreview.remainingAfter === 0
                          ? 'text-emerald-700'
                          : 'text-sky-800'
                      }`}
                    >
                      {formatCurrencyBRL(paymentValidationPreview.remainingAfter)}
                    </span>
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-800 mb-1.5">
                  Ciclo de Cobrança *
                </label>
                <select
                  data-testid="payment-cycle-select"
                  value={selectedPaymentCycle.id}
                  onChange={(e) => {
                    const nextCycleId = e.target.value;
                    setPaymentCycleId(nextCycleId);
                    setPaymentFormError(null);
                    setPaymentIdempotencyKey(
                      buildBillingPaymentIdempotencyKey(selectedBillingKiosk.kioskId, nextCycleId)
                    );
                  }}
                  disabled={isSubmittingPayment}
                  className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white border-2 border-slate-300 text-sm text-slate-950 font-medium focus:outline-none focus:border-sky-600"
                >
                  {openPayableCycles.map((cycle) => (
                    <option key={cycle.id} value={cycle.id}>
                      Ciclo {cycle.cycleKey} ({formatIsoDateBR(cycle.periodStartDate)} –{' '}
                      {formatIsoDateBR(cycle.periodEndDate)}) · Venc.{' '}
                      {formatIsoDateBR(cycle.dueDate)} · Saldo{' '}
                      {formatCurrencyBRL(cycle.remainingAmount)}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <label className="text-xs font-bold text-slate-800">
                      Valor do Pagamento (R$) *
                    </label>
                    <button
                      type="button"
                      data-testid="payment-fill-full-btn"
                      onClick={() => {
                        setPaymentAmountInput(
                          selectedPaymentCycle.remainingAmount.toFixed(2).replace('.', ',')
                        );
                        setPaymentFormError(null);
                        setPaymentIdempotencyKey(
                          buildBillingPaymentIdempotencyKey(
                            selectedBillingKiosk.kioskId,
                            selectedPaymentCycle.id
                          )
                        );
                      }}
                      disabled={isSubmittingPayment}
                      className="min-h-[36px] px-2.5 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 border border-sky-300 text-xs font-bold text-sky-800 cursor-pointer"
                    >
                      Quitação Total
                    </button>
                  </div>
                  <input
                    type="text"
                    inputMode="decimal"
                    data-testid="payment-amount-input"
                    value={paymentAmountInput}
                    onChange={(e) => {
                      setPaymentAmountInput(e.target.value);
                      if (paymentFormError) setPaymentFormError(null);
                      setPaymentIdempotencyKey(
                        buildBillingPaymentIdempotencyKey(
                          selectedBillingKiosk.kioskId,
                          selectedPaymentCycle.id
                        )
                      );
                    }}
                    disabled={isSubmittingPayment}
                    placeholder="Ex: 150,00"
                    className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white border-2 border-slate-300 text-sm text-slate-950 font-mono tabular-nums font-bold placeholder-slate-600 focus:outline-none focus:border-sky-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1.5">
                    Método de Pagamento *
                  </label>
                  <select
                    data-testid="payment-method-select"
                    value={paymentMethodInput}
                    onChange={(e) => setPaymentMethodInput(e.target.value as BillingPaymentMethod)}
                    disabled={isSubmittingPayment}
                    className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white border-2 border-slate-300 text-sm text-slate-950 font-medium focus:outline-none focus:border-sky-600"
                  >
                    <option value="pix">PIX</option>
                    <option value="boleto">Boleto</option>
                    <option value="transferencia">Transferência</option>
                    <option value="ajuste_manual">Ajuste Manual</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-800 mb-1.5">
                  Referência / Comprovante (opcional)
                </label>
                <input
                  type="text"
                  data-testid="payment-reference-input"
                  value={paymentReferenceInput}
                  onChange={(e) => setPaymentReferenceInput(e.target.value)}
                  disabled={isSubmittingPayment}
                  maxLength={140}
                  placeholder="Ex: E2E-PIX-20261122-001 ou N° do comprovante"
                  className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white border-2 border-slate-300 text-sm text-slate-950 font-mono placeholder-slate-600 focus:outline-none focus:border-sky-600"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-800 mb-1.5">
                  Observações (opcional)
                </label>
                <textarea
                  rows={2}
                  data-testid="payment-notes-input"
                  value={paymentNotesInput}
                  onChange={(e) => setPaymentNotesInput(e.target.value)}
                  disabled={isSubmittingPayment}
                  maxLength={400}
                  placeholder="Detalhes internos da conciliação ou conferência financeira"
                  className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white border-2 border-slate-300 text-sm text-slate-950 placeholder-slate-600 focus:outline-none focus:border-sky-600 resize-none"
                />
              </div>

              {(() => {
                const activePaymentError =
                  paymentFormError ||
                  (paymentAmountInput.trim().length > 0 &&
                  paymentValidationPreview &&
                  !paymentValidationPreview.valid
                    ? paymentValidationPreview.errorMessage
                    : null);
                if (!activePaymentError) return null;
                return (
                  <div
                    data-testid="payment-form-error"
                    className="p-3.5 rounded-xl bg-rose-50 border-2 border-rose-500 text-sm font-medium text-rose-950 flex items-start gap-2"
                  >
                    <AlertTriangle className="w-5 h-5 text-rose-700 shrink-0 mt-0.5" />
                    <span>{activePaymentError}</span>
                  </div>
                );
              })()}

              <div className="flex flex-wrap items-center justify-end gap-2.5 pt-3 border-t-2 border-slate-200">
                <button
                  type="button"
                  data-testid="cancel-record-payment-btn"
                  onClick={handleCloseRecordPaymentModal}
                  disabled={isSubmittingPayment}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-300 disabled:bg-slate-200 disabled:text-slate-600 text-sm font-bold text-slate-900 transition-colors cursor-pointer whitespace-nowrap"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  data-testid="confirm-record-payment-btn"
                  disabled={
                    isSubmittingPayment ||
                    !paymentValidationPreview ||
                    !paymentValidationPreview.valid
                  }
                  className="min-h-[44px] px-5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:bg-slate-200 disabled:text-slate-600 disabled:cursor-not-allowed text-sm font-bold text-white inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
                >
                  {isSubmittingPayment ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      <span>Registrando...</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Confirmar Pagamento</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
