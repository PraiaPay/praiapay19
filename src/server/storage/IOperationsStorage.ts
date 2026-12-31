/**
 * PRAIAPAY — Interface Unificada de Armazenamento de Operações
 * 
 * Define o contrato totalmente assíncrono para operações de backend:
 * - Quiosques, Cardápios Oficiais, Estoque e Imagens
 * - Comandas de Guarda-Sóis e Fechamento
 * - Fila de Pedidos, Idempotência e Entrega por PIN
 * - Autenticação e Controle de Sessão de Operadores
 * 
 * Permite alternar de forma transparente entre implementações de armazenamento:
 * 1. SqliteOperationsStorage (desenvolvimento local e testes automatizados)
 * 2. PostgresOperationsStorage (produção e escalabilidade em nuvem / Cloud Run)
 */

import {
  KioskProfile,
  MenuItem,
  OrderItemEntry,
  UmbrellaSession,
  BillClosingRequest,
  ClosedReceiptItem,
  ClosedComandaReceipt,
  ZeroConsumptionClosingRecord,
  AttendantCallEntry,
  PosPaymentModality,
  PaymentEntryStatus,
  FinancialPeriodPreset,
  KioskPaymentModalityRates,
  FinancialRateHistoryEntry,
  FinancialReportSummary,
  FinancialTransactionEntry,
} from '../../data/kiosksData';
import type {
  KioskSupportRequestType,
  KioskSupportRequestStatus,
  KioskSupportRequestEventType,
  KioskSupportActorType,
  KioskProfileProposedChanges,
  KioskSupportRequestEventRecord,
  KioskSupportRequestRecord,
} from '../../utils/kioskSupportRequests';

export type {
  KioskSupportRequestType,
  KioskSupportRequestStatus,
  KioskSupportRequestEventType,
  KioskSupportActorType,
  KioskProfileProposedChanges,
  KioskSupportRequestEventRecord,
  KioskSupportRequestRecord,
};

export interface PublicKioskProfile {
  id: string;
  code: string;
  name: string;
  beach: string;
  address?: string;
  cep?: string;
  street?: string;
  number?: string;
  neighborhood?: string;
  complement?: string;
  referencePoint?: string;
  city: string;
  state: string;
  phone: string;
  whatsapp?: string;
  region: string;
  totalUmbrellas: number;
  occupiedUmbrellas: number;
  activeOrdersCount: number;
  avgWaitMinutes: number;
  rating: number;
  status?: 'ativo' | 'suspenso';
  menu: MenuItem[];
}

export interface OperatorAuthResult {
  success: boolean;
  reason?: string;
  locked?: boolean;
  financialReadOnlyMode?: boolean;
  suspensionType?: 'delinquency' | 'admin';
  billingStatus?: KioskBillingStatus;
  suspensionReason?: string;
  operator?: {
    id: string;
    kioskId: string;
    role: 'proprietario' | 'gerente' | 'atendente';
    name: string;
    mustChangePassword?: boolean;
    tokenVersion?: number;
  };
}

export interface OperatorRecord {
  id: string;
  kioskId: string;
  username: string;
  role: string;
  name: string;
  mustChangePassword?: boolean;
  tokenVersion?: number;
}

export interface OperatorSecurityState {
  exists: boolean;
  active: boolean;
  kioskId?: string;
  role?: 'proprietario' | 'gerente' | 'atendente';
  name?: string;
  mustChangePassword: boolean;
  tokenVersion: number;
}

export interface ChangeOperatorPasswordParams {
  operatorId: string;
  kioskId: string;
  currentPassword: string;
  newPassword: string;
  clientIp?: string;
}

export interface ChangeOperatorPasswordResult {
  success: boolean;
  errorMessage?: string;
  locked?: boolean;
  operator?: {
    id: string;
    kioskId: string;
    role: 'proprietario' | 'gerente' | 'atendente';
    name: string;
    mustChangePassword: boolean;
    tokenVersion: number;
  };
}

export interface ManagerAuthValidationResult {
  success: boolean;
  errorMessage?: string;
  remainingAttempts?: number;
  locked?: boolean;
  lockedRemainingSeconds?: number;
  managerName?: string;
  mustChangePin?: boolean;
}

export interface UpdateAttendantParams {
  name?: string;
  role?: 'gerente' | 'supervisor' | 'atendente';
  status?: 'ativo' | 'pausado' | 'desativado';
  pin?: string;
}

export interface CreateOperatorParams {
  id?: string;
  kioskId: string;
  username: string;
  password: string;
  role: 'proprietario' | 'gerente' | 'atendente';
  name: string;
  mustChangePassword?: boolean;
}

export interface OpenComandaParams {
  kioskId: string;
  umbrellaNumber: number;
  customerName: string;
  customerPhone: string;
  securityCode: string;
  peopleCount: number;
  limitMode: 'total' | 'per_person';
  spendingLimit: number;
  customerPhoneProof?: any;
  customerEmail?: string;
  customerEmailProof?: any;
  registeredDeviceId?: string;
  registeredDeviceLabel?: string;
  isContinuationAuthorized?: boolean;
  requireRegisteredContext?: boolean;
  allowSamePhoneResumption?: boolean;
  customerCpfHash?: string | null;
}

export interface PlaceOrderParams {
  kioskId: string;
  umbrellaNumber: number;
  menuItemId: string;
  quantity: number;
  notes?: string;
  orderedVia: 'Voz' | 'Teclado';
  clientRequestId?: string;
  // Dados de autoria preenchidos exclusivamente pelo backend via sessão autenticada
  placedByOperatorId?: string;
  placedByOperatorName?: string;
  originDeviceId?: string;
}

export interface PlaceOrderBatchItemInput {
  menuItemId: string;
  quantity: number;
  notes?: string;
  clientRequestId?: string;
}

export interface PlaceOrderBatchParams {
  kioskId: string;
  umbrellaNumber: number;
  items: PlaceOrderBatchItemInput[];
  orderedVia: 'Voz' | 'Teclado';
  clientRequestId?: string;
  // Dados de autoria preenchidos exclusivamente pelo backend via sessão autenticada
  placedByOperatorId?: string;
  placedByOperatorName?: string;
  originDeviceId?: string;
}

export interface PlaceOrderBatchResult {
  orderGroupId: string;
  orders: OrderItemEntry[];
  deliveryPin?: string;
  isDuplicate: boolean;
}

export interface UpdateOrderStatusParams {
  kioskId: string;
  orderId: string;
  newStatus: OrderItemEntry['status'];
  deniedReason?: string;
  applyToGroup?: boolean;
  performedByAttendantId?: string;
  performedByAttendantName?: string;
  performedByDeviceId?: string;
}

export interface DeliverOrderParams {
  kioskId: string;
  orderId: string;
  securityCode: string;
  performedByAttendantId?: string;
  performedByAttendantName?: string;
  performedByDeviceId?: string;
}

export interface RequestBillClosingParams {
  kioskId: string;
  umbrellaNumber: number;
  peopleCount: number;
  tipIncluded: boolean;
  paymentMethod: 'card_100' | 'hybrid' | 'cash_attempt';
  cashPct?: number;
  origin?: 'cliente' | string;
  requestedByRole?: 'cliente' | string;
  requestedById?: string;
  expectedActiveSaleId?: string | null;
  expectedPhoneHash?: string | null;
  deviceId?: string;
  clientIp?: string;
}

export interface RequestZeroConsumptionClosingParams {
  kioskId: string;
  umbrellaNumber: number;
  customerPhone?: string;
  registeredDeviceId?: string;
  origin?: 'cliente' | string;
  requestedByRole?: 'cliente' | string;
  requestedById?: string;
  expectedActiveSaleId?: string | null;
  expectedPhoneHash?: string | null;
  clientIp?: string;
}

export interface ConfirmZeroConsumptionClosingParams {
  kioskId: string;
  umbrellaNumber: number;
  attendantId: string;
  attendantName?: string;
  performedByRole?: string;
  deviceId?: string;
  clientIp?: string;
  closingRequestId?: string;
}

export interface AuthorizedDeviceRecord {
  id: string;
  kioskId: string;
  deviceId: string;
  deviceLabel: string;
  attendantId?: string | null;
  attendantName: string;
  isManagerDevice: boolean;
  status: 'ativo' | 'desativado';
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number | null;
  createdByOperatorId: string;
}

export interface RegisterDeviceParams {
  kioskId: string;
  deviceId: string;
  deviceLabel: string;
  attendantId?: string | null;
  attendantName: string;
  isManagerDevice?: boolean;
  createdByOperatorId: string;
}

export interface PairingTicketRecord {
  ticketCode: string;
  kioskId: string;
  attendantId?: string | null;
  attendantName?: string | null;
  isManagerDevice: boolean;
  deviceLabel?: string | null;
  expiresAt: number;
  usedAt?: number | null;
  usedByDeviceId?: string | null;
  createdAt: number;
  createdByOperatorId: string;
}

export interface AdminActionTicketRecord {
  ticketId: string;
  kioskId: string;
  operatorId: string;
  action: 'manage_devices' | 'transfer_manager' | 'update_notifications';
  expiresAt: number;
  usedAt?: number | null;
  createdAt: number;
}

export interface FinalizeBillClosingParams {
  kioskId: string;
  umbrellaNumber: number;
  paymentEntries?: Array<{ modality: PosPaymentModality; amount: number }>;
  posAmountReceived?: number;
  posDifference?: number;
  providedSubtotal?: number;
  providedTipAmount?: number;
  providedTotalAmount?: number;
  closedByAttendantId?: string;
  closedByAttendantName?: string;
  closedByRole?: string;
  closedByDeviceId?: string;
  clientIp?: string;
  closingRequestId?: string;
}

export interface DailyCashClosingEntry {
  id: string;
  kioskId: string;
  closingDate: string; // YYYY-MM-DD (America/Sao_Paulo)
  displayDate: string; // DD/MM/YYYY
  periodStart: number;
  periodEnd: number;
  salesCount: number;
  daySalesSubtotal: number;
  dayTipsCollected: number;
  totalPosReceived: number;
  commissionPercentage: number; // 2.0
  commissionDue: number; // 2% exclusivamente sobre daySalesSubtotal (sem gorjetas)
  status: 'fechado';
  closedByOperatorId: string;
  closedByOperatorName: string;
  closedByRole: string;
  closedByDeviceId?: string;
  notes?: string;
  closedAt: number;
  createdAt: number;
}

export interface DailyClosingSummaryData {
  kioskId: string;
  closingDate: string;
  displayDate: string;
  commissionPercentage: number;
  daySalesCount: number;
  daySalesSubtotal: number;
  dayTipsCollected: number;
  dayTotalPosReceived: number;
  dayCommissionDue: number;
  pendingSalesCount: number;
  pendingSalesSubtotal: number;
  pendingTipsCollected: number;
  pendingTotalPosReceived: number;
  pendingCommissionDue: number;
  status: 'aberto' | 'fechado';
  latestClosing: DailyCashClosingEntry | null;
  closingsForDate: DailyCashClosingEntry[];
}

export interface CreateDailyCashClosingParams {
  kioskId: string;
  closingDate?: string;
  closedByOperatorId: string;
  closedByOperatorName: string;
  closedByRole: string;
  closedByDeviceId?: string;
  notes?: string;
}

export interface AcceptBillClosingParams {
  kioskId: string;
  umbrellaNumber: number;
  attendantId: string;
  attendantName?: string;
  performedByRole?: string;
  deviceId?: string;
  clientIp?: string;
  closingRequestId?: string;
}

export interface CancelBillClosingParams {
  kioskId: string;
  umbrellaNumber: number;
  canceledByClient?: boolean;
  performedByOperatorId?: string;
  performedByRole?: string;
  deviceId?: string;
  clientIp?: string;
}

export interface AddMenuItemParams {
  id?: string;
  name: string;
  category: string;
  description?: string;
  price: number;
  prepTimeMinutes?: number;
  inStock?: boolean;
  stockQuantity?: number | null;
  imageUrl?: string;
  servingInfo?: string;
  voiceKeywords?: string[];
}

export interface AttendantMemberRecord {
  id: string;
  kioskId: string;
  name: string;
  role: 'gerente' | 'supervisor' | 'atendente';
  status: 'ativo' | 'pausado' | 'desativado';
  currentDeviceId?: string;
  failedPinAttempts: number;
  lockedUntil: number;
  mustChangePin?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface UmbrellaAssignmentRecord {
  kioskId: string;
  umbrellaNumber: number;
  attendantId: string | null;
  attendantName: string | null;
  assignedByOperatorId: string | null;
  assignedAt: number | null;
  transferStatus: 'nenhum' | 'solicitado';
  pendingTargetAttendantId?: string | null;
  pendingTargetAttendantName?: string | null;
  pendingRequestedAt?: number | null;
}

export type PlatformAdminRole = 'superadmin' | 'analista_cadastral' | 'auditor_financeiro';

export interface AdminUserRecord {
  id: string;
  email: string;
  name: string;
  role: PlatformAdminRole;
  active: boolean;
  failedLoginAttempts: number;
  lockedUntil: number;
  tokenVersion: number;
  lastLoginAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateAdminUserParams {
  id?: string;
  email: string;
  name: string;
  password: string;
  role?: PlatformAdminRole;
  performedByAdminId?: string;
}

export interface AdminAuthResult {
  success: boolean;
  reason?: string;
  locked?: boolean;
  admin?: AdminUserRecord;
}

export interface ChangeAdminPasswordParams {
  adminId: string;
  currentPassword: string;
  newPassword: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface ChangeAdminPasswordResult {
  success: boolean;
  errorMessage?: string;
  locked?: boolean;
  admin?: AdminUserRecord;
}

export interface CreateAdminPasswordResetChallengeParams {
  email: string;
  ipAddress?: string;
  ttlSeconds?: number;
  cooldownSeconds?: number;
  maxAttempts?: number;
}

export interface CreateAdminPasswordResetChallengeResult {
  created: boolean;
  challengeId?: string;
  otpCode?: string;
  expiresInSeconds?: number;
  cooldownSeconds?: number;
  locked?: boolean;
  retryAfterSeconds?: number;
  admin?: Pick<AdminUserRecord, 'id' | 'email' | 'name' | 'role'>;
  reason?: string;
}

export interface ConfirmAdminPasswordResetParams {
  email: string;
  otpCode: string;
  newPassword: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface ConfirmAdminPasswordResetResult {
  success: boolean;
  errorMessage?: string;
  errorCode?:
    | 'INVALID_INPUT'
    | 'LOCKED'
    | 'INVALID_OR_EXPIRED_OTP'
    | 'OTP_ATTEMPTS_EXCEEDED'
    | 'WEAK_PASSWORD'
    | 'SAME_AS_CURRENT'
    | 'ACCOUNT_INACTIVE';
  locked?: boolean;
  retryAfterSeconds?: number;
  remainingAttempts?: number;
  admin?: AdminUserRecord;
}

export type OnboardingRequestStatus =
  | 'pre_cadastro'
  | 'em_analise'
  | 'pendente_documentos'
  | 'aprovado'
  | 'reprovado'
  | 'rejeitado'
  | 'suspenso';

export type OnboardingRequestOrigin = 'pre_cadastro' | 'direto_admin';

export interface KioskOnboardingRequestRecord {
  id: string;
  protocol: string;
  origin: OnboardingRequestOrigin;
  kioskName: string;
  legalName?: string;
  documentType?: 'CNPJ' | 'CPF';
  documentNumber?: string;
  beach: string;
  cep?: string;
  street?: string;
  number?: string;
  neighborhood?: string;
  complement?: string;
  referencePoint?: string;
  city: string;
  state: string;
  region: string;
  phone: string;
  whatsapp?: string;
  email: string;
  managerName: string;
  requestedUmbrellas: number;
  phoneVerified: boolean;
  emailVerified: boolean;
  status: OnboardingRequestStatus;
  reviewerAdminId?: string | null;
  reviewerNotes?: string | null;
  rejectionReason?: string | null;
  internalNotes?: string | null;
  documents?: string | null;
  approvedKioskId?: string | null;
  reviewedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateOnboardingRequestParams {
  id?: string;
  protocol?: string;
  origin?: OnboardingRequestOrigin;
  kioskName: string;
  legalName?: string;
  documentType?: 'CNPJ' | 'CPF';
  documentNumber?: string;
  beach: string;
  cep?: string;
  street?: string;
  number?: string;
  neighborhood?: string;
  complement?: string;
  referencePoint?: string;
  city: string;
  state: string;
  region?: string;
  phone: string;
  whatsapp?: string;
  email: string;
  managerName: string;
  requestedUmbrellas?: number;
  phoneVerified?: boolean;
  emailVerified?: boolean;
  status?: OnboardingRequestStatus;
  documents?: string[];
  internalNotes?: string;
}

export interface RequestOnboardingInfoParams {
  requestId: string;
  reviewerAdminId: string;
  notes: string;
  requestedItems?: string[];
}

export interface RejectOnboardingRequestParams {
  requestId: string;
  reviewerAdminId: string;
  rejectionReason: string;
  notes?: string;
}

export interface ApproveOnboardingRequestParams {
  requestId: string;
  reviewerAdminId: string;
  notes?: string;
  initialCommissionPercentage?: number;
  managerPassword?: string;
}

export interface ApproveOnboardingResult {
  request: KioskOnboardingRequestRecord;
  kiosk: KioskProfile;
  managerOperator: OperatorRecord;
  generatedPassword?: string;
  initialManagerPin?: string;
}

export interface ChangeAttendantPinParams {
  kioskId: string;
  attendantId: string;
  currentPin: string;
  newPin: string;
  requestingAttendantId?: string;
}

export interface SuspendKioskParams {
  kioskId: string;
  adminId: string;
  reason: string;
}

export interface ReactivateKioskParams {
  kioskId: string;
  adminId: string;
  justification?: string;
}

export interface RecoverKioskAccessParams {
  kioskId: string;
  adminId: string;
  username?: string;
  password?: string;
  name?: string;
  justification: string;
}

export interface RecoverKioskAccessResult {
  kiosk: {
    id: string;
    code: string;
    name: string;
    status: string;
  };
  operator: OperatorRecord;
  generatedPassword?: string;
  revokedOwnerAccountsCount: number;
  revokedOwnerUsernames: string[];
}

export interface UpdateKioskProfileParams {
  kioskId: string;
  name: string;
  legalName: string;
  documentType: 'CNPJ' | 'CPF';
  documentNumber: string;
  beach: string;
  cep?: string;
  street?: string;
  number?: string;
  neighborhood?: string;
  complement?: string;
  referencePoint?: string;
  address?: string;
  city: string;
  state: string;
  phone?: string;
  whatsapp?: string;
  email: string;
  managerName: string;
  performedByOperatorId?: string;
  performedByRole?: string;
  deviceId?: string;
  clientIp?: string;
}

export interface AdminAuditLogRecord {
  id: string;
  adminId: string;
  adminName: string;
  adminEmail: string;
  targetType: 'kiosk' | 'onboarding_request' | 'admin_user' | 'system_setting' | 'billing_cycle' | 'customer' | 'kiosk_support_request';
  targetId: string;
  action: string;
  previousState?: string | null;
  newState?: string | null;
  justification?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  createdAt: number;
}

export interface CreateAdminAuditLogParams {
  adminId: string;
  adminName: string;
  adminEmail: string;
  targetType: 'kiosk' | 'onboarding_request' | 'admin_user' | 'system_setting' | 'billing_cycle' | 'customer' | 'kiosk_support_request';
  targetId: string;
  action: string;
  previousState?: any;
  newState?: any;
  justification?: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface QrValidationLookupRecord {
  kioskExists: boolean;
  kioskDeleted: boolean;
  kioskId: string;
  kioskCode?: string;
  kioskName?: string;
  kioskBeach?: string;
  kioskCity?: string;
  kioskState?: string;
  kioskRegion?: string;
  kioskStatus: 'ativo' | 'suspenso' | string;
  totalUmbrellas: number;
  umbrellaExists: boolean;
  umbrellaId?: string;
  umbrellaNumber: number;
  qrVersion: number;
  qrActive: boolean;
  umbrellaOccupancyStatus: string;
}

export interface IOperationsStorage {
  // Operadores e Autenticação Clássica
  isOperatorActive(operatorId: string): Promise<boolean>;
  revokeOperatorSession(operatorId: string): Promise<boolean>;
  createOperatorAccount(params: CreateOperatorParams): Promise<OperatorRecord>;
  authenticateOperator(username: string, password: string, requestedKioskId?: string): Promise<OperatorAuthResult>;
  getOperatorSecurityState(operatorId: string): Promise<OperatorSecurityState>;
  hasPendingOwnerPasswordChange(kioskId: string): Promise<boolean>;
  changeOperatorPassword(params: ChangeOperatorPasswordParams): Promise<ChangeOperatorPasswordResult>;

  // Gestão de Atendentes e PIN
  getAttendants(kioskId: string): Promise<AttendantMemberRecord[]>;
  getAttendant(kioskId: string, attendantId: string): Promise<AttendantMemberRecord | null>;
  createAttendant(kioskId: string, params: { name: string; role: 'gerente' | 'supervisor' | 'atendente'; pin: string; performedByOperatorId: string }): Promise<AttendantMemberRecord>;
  updateAttendant(kioskId: string, attendantId: string, updates: UpdateAttendantParams, performedByOperatorId: string): Promise<AttendantMemberRecord>;
  deleteAttendant(kioskId: string, attendantId: string, performedByOperatorId: string): Promise<boolean>;
  updateAttendantStatus(kioskId: string, attendantId: string, newStatus: 'ativo' | 'pausado' | 'desativado', performedByOperatorId: string, justification?: string): Promise<AttendantMemberRecord>;
  resetAttendantPin(kioskId: string, attendantId: string, newPin: string, performedByOperatorId: string): Promise<boolean>;
  changeAttendantPin?(params: ChangeAttendantPinParams): Promise<{ success: boolean; errorMessage?: string; locked?: boolean }>;
  unlockAttendantAccount(kioskId: string, attendantId: string, performedByOperatorId: string): Promise<boolean>;
  authenticateAttendantPin(params: { kioskId: string; attendantId: string; pin: string; deviceId: string; clientIp?: string }): Promise<{ success: boolean; reason?: string; locked?: boolean; attendant?: AttendantMemberRecord; sessionId?: string }>;
  authenticateKioskPin(params: { kioskId: string; pin: string; deviceId: string; clientIp?: string }): Promise<{ success: boolean; reason?: string; locked?: boolean; attendant?: AttendantMemberRecord; sessionId?: string }>;

  // Validação Segura de PIN do Gerente com Bloqueio Persistido de 5 minutos
  validateManagerPinAction(kioskId: string, pin: string): Promise<ManagerAuthValidationResult>;
  getManagerLockoutStatus(kioskId: string): Promise<{ locked: boolean; isLocked?: boolean; lockedRemainingSeconds: number; failedAttempts: number }>;

  // Sessões por Dispositivo e Revogação
  isDeviceSessionActive(sessionId: string): Promise<boolean>;
  revokeDeviceSession(sessionId: string, performedByOperatorId?: string): Promise<boolean>;

  // Gestão de Dispositivos Autorizados e Aparelho Principal
  getAuthorizedDevices(kioskId: string): Promise<AuthorizedDeviceRecord[]>;
  getAuthorizedDevice(kioskId: string, deviceId: string): Promise<AuthorizedDeviceRecord | null>;
  isDeviceAuthorized(kioskId: string, deviceId: string): Promise<boolean>;
  registerAuthorizedDeviceAtomic(params: RegisterDeviceParams): Promise<AuthorizedDeviceRecord>;
  setManagerDeviceAtomic(kioskId: string, deviceId: string, performedByOperatorId: string): Promise<AuthorizedDeviceRecord>;
  updateDeviceStatusAtomic(kioskId: string, deviceId: string, newStatus: 'ativo' | 'desativado', performedByOperatorId: string): Promise<AuthorizedDeviceRecord>;
  removeAuthorizedDeviceAtomic(kioskId: string, deviceId: string, performedByOperatorId: string): Promise<boolean>;

  // Pareamento Seguro e Temporário (Uso Único)
  createPairingTicketAtomic(params: { kioskId: string; attendantId?: string | null; attendantName?: string | null; isManagerDevice?: boolean; deviceLabel?: string | null; ttlMinutes?: number; createdByOperatorId: string }): Promise<PairingTicketRecord>;
  redeemPairingTicketAtomic(params: { kioskId: string; ticketCode: string; deviceId: string; deviceLabel?: string; clientIp?: string }): Promise<{ success: boolean; device?: AuthorizedDeviceRecord; reason?: string; locked?: boolean; rateLimited?: boolean; retryAfterSeconds?: number }>;

  // Autorização Administrativa Temporária (Sem tráfego repetido de PIN)
  createAdminActionTicket(params: { kioskId: string; operatorId: string; action: 'manage_devices' | 'transfer_manager' | 'update_notifications'; ttlMinutes?: number }): Promise<AdminActionTicketRecord>;
  validateAndConsumeAdminActionTicket(ticketId: string, kioskId: string, expectedAction: 'manage_devices' | 'transfer_manager' | 'update_notifications'): Promise<boolean>;

  // Configuração de Destino de Notificações
  getNotificationConfig(kioskId: string): Promise<{ notificationTarget: 'todos' | 'responsavel_apenas'; managerDeviceId: string | null }>;
  updateNotificationConfig(kioskId: string, notificationTarget: 'todos' | 'responsavel_apenas', performedByOperatorId: string): Promise<{ notificationTarget: 'todos' | 'responsavel_apenas' }>;

  // Atribuição Oficial de Guarda-Sóis e Histórico Transacional
  getUmbrellaAssignments(kioskId: string): Promise<Record<number, UmbrellaAssignmentRecord>>;
  assignUmbrellaAtomic(params: { kioskId: string; umbrellaNumber: number; newAttendantId: string | null; performedByOperatorId: string; performedByName: string; justification?: string }): Promise<void>;
  requestUmbrellaTransferAtomic(params: { kioskId: string; umbrellaNumber: number; targetAttendantId: string; requestedByOperatorId: string; requestedByName: string }): Promise<void>;
  confirmUmbrellaTransferAtomic(params: { kioskId: string; umbrellaNumber: number; accepted: boolean; confirmedByOperatorId: string; confirmedByName: string }): Promise<void>;
  directUmbrellaTransferAtomic(params: { kioskId: string; umbrellaNumber: number; newAttendantId: string; performedByOperatorId: string; performedByName: string; justification: string }): Promise<void>;
  getUmbrellaAssignmentHistory(kioskId: string, umbrellaNumber?: number): Promise<any[]>;

  // Auditoria Operacional
  recordAuditLog(params: { kioskId: string; attendantId?: string | null; action: string; performedById?: string; performedByRole?: string; deviceId?: string; clientIp?: string; details?: string }): Promise<void>;
  getAuditLogs(kioskId: string, limit?: number): Promise<any[]>;

  // Quiosques
  createKiosk?(kiosk: KioskProfile): Promise<KioskProfile>;
  updateKioskProfile?(params: UpdateKioskProfileParams): Promise<KioskProfile>;
  getKiosks(): Promise<KioskProfile[]>;
  getKiosk(kioskId: string): Promise<KioskProfile | null>;
  getPublicKiosks(): Promise<PublicKioskProfile[]>;
  getPublicKiosk(kioskId: string): Promise<PublicKioskProfile | null>;
  softDeleteKiosk?(kioskId: string): Promise<boolean>;

  // Cardápio
  getMenu(kioskId: string): Promise<MenuItem[]>;
  getMenuItem(kioskId: string, itemId: string): Promise<MenuItem | null>;
  addMenuItem(kioskId: string, item: AddMenuItemParams): Promise<MenuItem>;
  updateMenuItem(kioskId: string, itemId: string, updates: Partial<MenuItem>): Promise<MenuItem>;
  deleteMenuItem(kioskId: string, itemId: string): Promise<boolean>;
  updateMenuItemStock(kioskId: string, itemId: string, inStock: boolean, stockQuantity?: number): Promise<void>;

  // Imagens
  saveProductImage(kioskId: string, mimeType: string, base64Data: string, sizeBytes: number): Promise<{ id: string; url: string }>;
  getProductImage(kioskId: string, imageId: string): Promise<{ mimeType: string; data: string } | null>;

  // Comandas e Guarda-sóis
  getUmbrellas(kioskId: string): Promise<UmbrellaSession[]>;
  getUmbrella(kioskId: string, umbrellaNumber: number): Promise<UmbrellaSession | null>;
  getUmbrellaPhoneHash?(kioskId: string, umbrellaNumber: number): Promise<string | null>;
  getOwnerComandaPinIfHasOrder?(params: {
    kioskId: string;
    umbrellaNumber: number;
    phoneHash: string;
    activeSaleId?: string | null;
  }): Promise<string | null>;
  getQrValidationContext(params: {
    kioskId: string;
    umbrellaId?: string;
    umbrellaNumber?: number;
  }): Promise<QrValidationLookupRecord | null>;
  updateUmbrellaQrSecurity?(params: {
    kioskId: string;
    umbrellaNumber: number;
    qrActive?: boolean;
    rotateVersion?: boolean;
  }): Promise<UmbrellaSession | null>;
  updateTotalUmbrellas?(params: {
    kioskId: string;
    totalUmbrellas: number;
    performedByOperatorId?: string;
    performedByRole?: string;
  }): Promise<{
    kioskId: string;
    totalUmbrellas: number;
    umbrellas: UmbrellaSession[];
    createdCount: number;
  }>;
  getActiveComandaByDevice?(deviceId: string, kioskId?: string): Promise<{ kioskId: string; umbrella: UmbrellaSession } | null>;
  findActiveUmbrellaByPhoneHash?(
    kioskId: string,
    phoneHash: string,
    preferredUmbrellaNumber?: number
  ): Promise<{ umbrellaNumber: number; activeSaleId?: string | null; status: string } | null>;
  resolveActiveComandaForSession?(params: {
    kioskId: string;
    umbrellaNumber: number;
    phoneHash: string;
    activeSaleId?: string | null;
  }): Promise<{ umbrella: UmbrellaSession; umbrellaNumber: number; wasTransferred: boolean } | null>;
  transferUmbrellaAtomic?(params: {
    kioskId: string;
    fromUmbrellaNumber: number;
    toUmbrellaNumber: number;
    reason?: string;
    performedByOperatorId: string;
    performedByName?: string;
    performedByRole: string;
    attendantId?: string | null;
    deviceId?: string;
    clientIp?: string;
  }): Promise<{
    sourceUmbrella: UmbrellaSession;
    targetUmbrella: UmbrellaSession;
    fromUmbrellaNumber: number;
    toUmbrellaNumber: number;
    activeSaleId: string | null;
    ordersTransferred: number;
    transferredAt: number;
    reason: string | null;
  }>;
  saveUmbrella(kioskId: string, umbrella: UmbrellaSession): Promise<void>;
  openComandaAtomic(params: OpenComandaParams): Promise<UmbrellaSession>;
  openOrResumeComandaAtomic?(params: OpenComandaParams): Promise<{
    umbrella: UmbrellaSession;
    resumed: boolean;
  }>;

  // Pedidos
  getOrders(kioskId: string, sinceCreatedAt?: number, isClientSession?: boolean, clientUmbrellaNumber?: number): Promise<OrderItemEntry[]>;
  getOrdersByOrderGroup?(kioskId: string, orderGroupId: string, isClientSession?: boolean, clientUmbrellaNumber?: number): Promise<OrderItemEntry[]>;
  placeOrder(params: PlaceOrderParams): Promise<{ order: OrderItemEntry; isDuplicate: boolean }>;
  placeOrderBatch?(params: PlaceOrderBatchParams): Promise<PlaceOrderBatchResult>;
  updateOrderStatus(params: UpdateOrderStatusParams): Promise<OrderItemEntry>;
  confirmOrderReceipt(params: { kioskId: string; umbrellaNumber?: number; clientUmbrellaNumber?: number; orderId: string; pin: string; confirmedByAttendantId?: string; confirmedByAttendantName?: string }): Promise<OrderItemEntry>;

  // Fechamento de Conta e Liberação
  requestBillClosing(params: RequestBillClosingParams): Promise<UmbrellaSession>;
  acceptBillClosing(params: AcceptBillClosingParams): Promise<UmbrellaSession>;
  cancelBillClosing(params: CancelBillClosingParams): Promise<UmbrellaSession>;
  finalizeBillClosing(params: FinalizeBillClosingParams): Promise<{ umbrella: UmbrellaSession; alreadyFinalized: boolean }>;
  releaseUmbrella(params: { kioskId: string; umbrellaNumber: number }): Promise<UmbrellaSession>;

  // Fechamento Diário Consolidado do Caixa (Etapa 2.1)
  getDailyClosingSummary(kioskId: string, closingDate?: string): Promise<DailyClosingSummaryData>;
  getDailyCashClosings(kioskId: string, options?: { date?: string; limit?: number }): Promise<DailyCashClosingEntry[]>;
  recordDailyCashClosing(params: CreateDailyCashClosingParams): Promise<{ closing: DailyCashClosingEntry; alreadyClosed: boolean }>;

  // Encerramento de Comanda Sem Consumo
  requestZeroConsumptionClosing(params: RequestZeroConsumptionClosingParams): Promise<UmbrellaSession>;
  confirmZeroConsumptionClosing(params: ConfirmZeroConsumptionClosingParams): Promise<{ umbrella: UmbrellaSession; closingRecord: ZeroConsumptionClosingRecord }>;
  getZeroConsumptionClosing?(params: { kioskId: string; umbrellaNumber?: number; phoneHash?: string }): Promise<ZeroConsumptionClosingRecord | null>;

  // Extrato Finalizado de Conta Encerrada (Somente Leitura)
  getLatestClosedReceipt?(params: { kioskId: string; umbrellaNumber?: number; phoneHash?: string; deviceId?: string; comandaToken?: string }): Promise<ClosedComandaReceipt | null>;
  saveClosedReceipt?(receipt: Omit<ClosedComandaReceipt, 'createdAt'>): Promise<ClosedComandaReceipt>;

  // Módulo Financeiro Completo (Taxas por Modalidade, Relatórios e Histórico)
  getKioskPaymentRates?(kioskId: string): Promise<KioskPaymentModalityRates>;
  updateKioskPaymentRates?(params: {
    kioskId: string;
    rates: { credito: number; debito: number; pix: number; dinheiro: number };
    updatedByOperatorId?: string;
    updatedByName?: string;
    deviceId?: string;
    clientIp?: string;
  }): Promise<{ rates: KioskPaymentModalityRates; history: FinancialRateHistoryEntry[] }>;
  getKioskPaymentRateHistory?(kioskId: string, limit?: number): Promise<FinancialRateHistoryEntry[]>;
  getKioskFinancialReport?(params: {
    kioskId: string;
    periodPreset?: FinancialPeriodPreset | string | null;
    startDate?: string | null;
    endDate?: string | null;
    modality?: PosPaymentModality | null;
    status?: PaymentEntryStatus | null;
    search?: string | null;
    limit?: number;
  }): Promise<FinancialReportSummary>;
  getKioskFinancialTransactionById?(
    kioskId: string,
    entryId: string
  ): Promise<FinancialTransactionEntry | null>;
  updateFinancialTransactionStatus?(params: {
    kioskId: string;
    entryId: string;
    newStatus: PaymentEntryStatus;
    reason?: string | null;
    updatedByOperatorId?: string;
    updatedByName?: string;
    deviceId?: string;
    clientIp?: string;
  }): Promise<FinancialTransactionEntry>;

  // Manutenção e ciclo de vida
  archivePastOrders(kioskId: string, umbrellaNumber: number): Promise<void>;
  assertSchemaReady?(): Promise<void>;
  close(): Promise<void>;

  // Administração da Plataforma — Passo 1: Autenticação e Modelagem
  createAdminUser?(params: CreateAdminUserParams): Promise<AdminUserRecord>;
  authenticateAdmin?(email: string, password: string, clientIp?: string): Promise<AdminAuthResult>;
  getAdminById?(adminId: string): Promise<AdminUserRecord | null>;
  getAdminByEmail?(email: string): Promise<AdminUserRecord | null>;
  changeAdminPassword?(params: ChangeAdminPasswordParams): Promise<ChangeAdminPasswordResult>;
  createAdminPasswordResetChallenge?(
    params: CreateAdminPasswordResetChallengeParams
  ): Promise<CreateAdminPasswordResetChallengeResult>;
  revokeAdminPasswordResetChallenge?(challengeId: string): Promise<void>;
  confirmAdminPasswordResetWithOtp?(
    params: ConfirmAdminPasswordResetParams
  ): Promise<ConfirmAdminPasswordResetResult>;
  revokeAdminSessions?(adminId: string, performedByAdminId?: string, justification?: string): Promise<boolean>;
  setAdminActive?(adminId: string, active: boolean, performedByAdminId?: string, justification?: string): Promise<boolean>;

  // Solicitações de Cadastro de Quiosques (Onboarding)
  createOnboardingRequest?(params: CreateOnboardingRequestParams): Promise<KioskOnboardingRequestRecord>;
  getOnboardingRequests?(filters?: { status?: OnboardingRequestStatus; query?: string }): Promise<KioskOnboardingRequestRecord[]>;
  getOnboardingRequestById?(id: string): Promise<KioskOnboardingRequestRecord | null>;
  addOnboardingInternalNote?(requestId: string, adminId: string, note: string): Promise<KioskOnboardingRequestRecord>;
  requestOnboardingInfo?(params: RequestOnboardingInfoParams): Promise<KioskOnboardingRequestRecord>;
  rejectOnboardingRequest?(params: RejectOnboardingRequestParams): Promise<KioskOnboardingRequestRecord>;
  approveOnboardingRequest?(params: ApproveOnboardingRequestParams): Promise<ApproveOnboardingResult>;
  checkPreRegisterRateLimit?(ip: string): Promise<boolean>;
  checkRateLimit?(
    key: string,
    maxRequests: number,
    windowSeconds: number
  ): Promise<{ isAllowed: boolean; remaining: number; resetInSeconds: number }>;

  // Controle Operacional e Suspensão de Quiosques
  suspendKiosk?(params: SuspendKioskParams): Promise<KioskProfile>;
  reactivateKiosk?(params: ReactivateKioskParams): Promise<KioskProfile>;
  recoverKioskAccess?(params: RecoverKioskAccessParams): Promise<RecoverKioskAccessResult>;

  // Auditoria Administrativa
  recordAdminAuditLog?(params: CreateAdminAuditLogParams): Promise<AdminAuditLogRecord>;
  getAdminAuditLogs?(filters?: { adminId?: string; targetType?: string; targetId?: string; limit?: number }): Promise<AdminAuditLogRecord[]>;

  // Motor de Cobrança Quinzenal e Mensal (Etapa B / Pendência 2)
  getKioskBillingMetadata?(kioskId: string): Promise<KioskBillingMetadata | null>;
  listKioskIdsForBilling?(options?: {
    periodStartDate?: string;
    periodEndDate?: string;
  }): Promise<string[]>;
  upsertBillingCycleAtomic(params: UpsertBillingCycleParams): Promise<UpsertBillingCycleOutcome>;
  recalculateBillingCycleStatusesAtomic(params?: {
    kioskId?: string;
    cycleKey?: string;
    asOfDate?: string;
    asOfMs?: number;
    syncKioskBillingStatus?: boolean;
  }): Promise<RefreshBillingCycleStatusesOutcome>;
  getBillingCycles(filters?: {
    kioskId?: string;
    cycleKey?: string;
    status?: BillingCycleStatus;
    limit?: number;
  }): Promise<KioskBillingCycleRecord[]>;
  getBillingCycleById(cycleId: string): Promise<KioskBillingCycleRecord | null>;
  getBillingCycleByKioskAndKey(kioskId: string, cycleKey: string): Promise<KioskBillingCycleRecord | null>;
  getBillingCycleClosings(cycleId: string): Promise<BillingCycleClosingItem[]>;
  listMonthlyBillingEligibleKiosks?(params?: {
    asOfMs?: number;
    includeReviewed?: boolean;
    kioskId?: string;
  }): Promise<MonthlyEligibleKioskItem[]>;
  reviewKioskMonthlyBillingEligibilityAtomic?(
    params: ReviewMonthlyBillingEligibilityParams
  ): Promise<ReviewMonthlyBillingEligibilityOutcome>;
  runWithBillingSchedulerLock?<T>(
    fn: () => Promise<T>
  ): Promise<{ acquired: boolean; result?: T }>;

  // Suspensão Seletiva por Inadimplência, Quitação e Reativação Automática (Etapa C)
  findDelinquentKiosksEligibleForSuspension(params?: {
    kioskId?: string;
    asOfDate?: string;
    asOfMs?: number;
    suspensionDays?: number;
  }): Promise<DelinquentKioskEligibility[]>;
  suspendKioskForDelinquencyAtomic(
    params: SuspendKioskDelinquencyParams
  ): Promise<SuspendKioskDelinquencyOutcome>;
  recordBillingPaymentAtomic(
    params: RecordBillingPaymentParams
  ): Promise<RecordBillingPaymentOutcome>;
  evaluateAndReactivateKioskIfRegularizedAtomic(
    params: EvaluateReactivateKioskParams
  ): Promise<ReactivateKioskDelinquencyOutcome>;
  getBillingPayments(filters?: {
    kioskId?: string;
    cycleId?: string;
    status?: BillingPaymentStatus;
    limit?: number;
  }): Promise<KioskBillingPaymentRecord[]>;
  getKioskFinancialHistory(
    kioskId: string,
    options?: { startDate?: string; endDate?: string; limit?: number }
  ): Promise<KioskFinancialHistoryResult>;

  // Avisos de Cobrança e Inadimplência (Pendência 3)
  upsertBillingNoticeIdempotentAtomic?(
    params: UpsertBillingNoticeParams
  ): Promise<UpsertBillingNoticeOutcome>;
  updateBillingNoticeDeliveryStatusAtomic?(
    params: UpdateBillingNoticeDeliveryParams
  ): Promise<KioskBillingNoticeRecord | null>;
  listKioskBillingNotices?(
    filters?: ListKioskBillingNoticesFilters
  ): Promise<KioskBillingNoticeRecord[]>;
  markBillingNoticeAsReadAtomic?(params: {
    kioskId: string;
    noticeId: string;
    readAt?: number;
  }): Promise<MarkBillingNoticeReadOutcome>;

  // Chamados de Atendente ("Chamar atendente")
  createAttendantCall?(params: CreateAttendantCallParams): Promise<CreateAttendantCallResult>;
  getPendingAttendantCalls?(kioskId: string): Promise<AttendantCallEntry[]>;
  getInProgressAttendantCalls?(kioskId: string): Promise<AttendantCallEntry[]>;
  getActiveComandaAttendantCall?(params: {
    kioskId: string;
    umbrellaNumber: number;
    activeSaleId?: string | null;
    phoneHash?: string | null;
  }): Promise<AttendantCallEntry | null>;
  acceptAttendantCall?(params: AcceptAttendantCallParams): Promise<AcceptAttendantCallResult>;
  closeAttendantCall?(params: CloseAttendantCallParams): Promise<CloseAttendantCallResult>;

  // Bloqueio e Suspensão Global de Clientes (Exclusivo Superadmin)
  checkCustomerRestriction?(params: CheckCustomerRestrictionParams): Promise<CheckCustomerRestrictionResult>;
  searchCustomersForAdmin?(query: string): Promise<CustomerSearchResultItem[]>;
  listCustomerRestrictions?(filters?: ListCustomerRestrictionsFilters): Promise<CustomerRestrictionRecord[]>;
  applyCustomerRestrictionAtomic?(params: ApplyCustomerRestrictionParams): Promise<ApplyCustomerRestrictionResult>;

  // Solicitações dos Quiosques ("Fale Conosco" e Alterações Cadastrais com Aprovação)
  createKioskSupportRequest?(params: CreateKioskSupportRequestParams): Promise<KioskSupportRequestRecord>;
  listKioskSupportRequestsForKiosk?(kioskId: string): Promise<KioskSupportRequestRecord[]>;
  listAllKioskSupportRequestsForAdmin?(filters?: ListKioskSupportRequestsAdminFilters): Promise<KioskSupportRequestRecord[]>;
  getKioskSupportRequestById?(requestId: string): Promise<KioskSupportRequestRecord | null>;
  getKioskSupportUnreadCountForAdmin?(): Promise<number>;
  markKioskSupportRequestInReview?(params: KioskSupportAdminActionParams): Promise<KioskSupportRequestRecord>;
  replyKioskSupportRequest?(params: ReplyKioskSupportRequestParams): Promise<KioskSupportRequestRecord>;
  completeKioskSupportRequest?(params: KioskSupportAdminActionParams & { note?: string }): Promise<KioskSupportRequestRecord>;
  rejectKioskSupportRequest?(params: KioskSupportAdminActionParams & { reason: string }): Promise<KioskSupportRequestRecord>;
  approveKioskProfileChangeRequest?(params: KioskSupportAdminActionParams & { note?: string }): Promise<{
    request: KioskSupportRequestRecord;
    kiosk: KioskProfile;
  }>;
}

export interface CreateAttendantCallParams {
  kioskId: string;
  umbrellaNumber: number;
  phoneHash?: string;
}

export interface CreateAttendantCallResult {
  call: AttendantCallEntry;
  alreadyPending: boolean;
  alreadyInProgress?: boolean;
}

export interface AcceptAttendantCallParams {
  kioskId: string;
  callId: string;
  attendantId: string;
  attendantName: string;
}

export interface AcceptAttendantCallResult {
  success: boolean;
  statusCode: 200 | 404 | 409;
  reasonCode?:
    | 'CALL_NOT_FOUND'
    | 'CALL_ALREADY_ACCEPTED'
    | 'CALL_NOT_OLDEST_PENDING'
    | 'CALL_CANCELLED'
    | 'CALL_CLOSED';
  errorMessage?: string;
  call?: AttendantCallEntry;
  oldestPendingCallId?: string;
}

export interface CloseAttendantCallParams {
  kioskId: string;
  callId: string;
  closedByAttendantId: string;
  closedByName: string;
  allowManagerOverride?: boolean;
}

export interface CloseAttendantCallResult {
  success: boolean;
  statusCode: 200 | 403 | 404 | 409;
  reasonCode?:
    | 'CALL_NOT_FOUND'
    | 'CALL_ALREADY_CLOSED'
    | 'CALL_NOT_ACCEPTED'
    | 'CALL_FORBIDDEN_OTHER_ATTENDANT';
  errorMessage?: string;
  call?: AttendantCallEntry;
}

// ============================================================================
// CONTROLE DE COBRANÇA DA COMISSÃO DA PLATAFORMA (ETAPA A)
// ============================================================================

export type BillingFrequency = 'quinzenal' | 'mensal';

export type KioskBillingStatus =
  | 'regular'
  | 'aviso_vencimento'
  | 'em_atraso'
  | 'suspenso_inadimplencia';

export type BillingSettlementMode = 'fatura_manual' | 'split_automatico';

export type DailyClosingPaymentStatus = 'pago' | 'estornado' | 'cancelado';

export type BillingCycleStatus =
  | 'aberto'
  | 'emitido'
  | 'parcialmente_pago'
  | 'pago'
  | 'vencido'
  | 'inadimplente_suspenso'
  | 'sem_movimento'
  | 'cancelado';

export type BillingPaymentMethod =
  | 'pix'
  | 'boleto'
  | 'transferencia'
  | 'split_automatico'
  | 'ajuste_manual';

export type BillingPaymentStatus = 'confirmado' | 'estornado';

export type BillingNoticeType =
  | 'emissao'
  | 'lembrete_vencimento'
  | 'atraso_d1'
  | 'atraso_d7'
  | 'atraso_d12'
  | 'suspensao_inadimplencia'
  | 'regularizacao';

export type BillingNoticeChannel = 'in_app' | 'email';

export type BillingNoticeDeliveryStatus =
  | 'pendente'
  | 'enviado'
  | 'falhou'
  | 'nao_configurado';

export interface KioskBillingCycleRecord {
  id: string;
  kioskId: string;
  cycleKey: string;
  billingFrequency: BillingFrequency;
  periodStartDate: string;
  periodEndDate: string;
  periodStartMs: number;
  periodEndMs: number;
  issuedDate: string;
  issuedAt: number;
  dueDate: string;
  dueAt: number;
  salesCount: number;
  productsSubtotal: number;
  tipsExcludedTotal: number;
  cancelledExcludedCount: number;
  cancelledExcludedTotal: number;
  commissionPercentage: number;
  grossCommissionDue: number;
  alreadySplitAmount: number;
  netCommissionDue: number;
  paidAmount: number;
  remainingAmount: number;
  status: BillingCycleStatus;
  settlementMode: BillingSettlementMode;
  paidAt: number | null;
  suspendedAt: number | null;
  notes: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface KioskBillingPaymentRecord {
  id: string;
  cycleId: string;
  kioskId: string;
  idempotencyKey: string;
  amount: number;
  paymentMethod: BillingPaymentMethod;
  paymentReference: string | null;
  status: BillingPaymentStatus;
  paidAt: number;
  recordedByAdminId: string | null;
  recordedByAdminName: string | null;
  notes: string | null;
  reversedAt: number | null;
  reversalReason: string | null;
  createdAt: number;
}

export interface KioskBillingNoticeRecord {
  id: string;
  cycleId: string;
  kioskId: string;
  noticeType: BillingNoticeType;
  channel: BillingNoticeChannel;
  deliveryStatus: BillingNoticeDeliveryStatus;
  dedupKey: string;
  title: string;
  message: string;
  scheduledFor: number | null;
  sentAt: number | null;
  readAt: number | null;
  createdAt: number;
}

export interface UpsertBillingNoticeParams {
  cycleId: string;
  kioskId: string;
  noticeType: BillingNoticeType;
  channel: BillingNoticeChannel;
  deliveryStatus: BillingNoticeDeliveryStatus;
  dedupKey: string;
  title: string;
  message: string;
  scheduledFor?: number | null;
  sentAt?: number | null;
  nowMs?: number;
  claimForDispatch?: boolean;
  retryIfFailed?: boolean;
  retryIfUnconfigured?: boolean;
}

export interface UpsertBillingNoticeOutcome {
  notice: KioskBillingNoticeRecord;
  created: boolean;
  claimedForDispatch: boolean;
}

export interface UpdateBillingNoticeDeliveryParams {
  noticeId: string;
  deliveryStatus: BillingNoticeDeliveryStatus;
  sentAt?: number | null;
}

export interface ListKioskBillingNoticesFilters {
  kioskId?: string;
  cycleId?: string;
  noticeType?: BillingNoticeType;
  channel?: BillingNoticeChannel;
  deliveryStatus?: BillingNoticeDeliveryStatus;
  unreadOnly?: boolean;
  limit?: number;
}

export interface MarkBillingNoticeReadOutcome {
  found: boolean;
  alreadyRead: boolean;
  notice: KioskBillingNoticeRecord | null;
}

// ============================================================================
// MOTOR DE COBRANÇA QUINZENAL (ETAPA B)
// ============================================================================

export interface KioskBillingMetadata {
  kioskId: string;
  commissionPercentage: number;
  billingFrequency: BillingFrequency;
  billingStartedAt: number;
  billingStatus: KioskBillingStatus;
  monthlyBillingEligibleAt: number;
  monthlyEligibilityReviewedAt: number | null;
  settlementMode: BillingSettlementMode;
  operationalStatus: string;
  deletedAt: number | null;
}

export interface UpsertBillingCycleParams {
  kioskId: string;
  cycleKey: string;
  billingFrequency?: BillingFrequency;
  periodStartDate: string;
  periodEndDate: string;
  periodStartMs: number;
  periodEndMs: number;
  issuedDate: string;
  dueDate: string;
  asOfDate: string;
  asOfMs?: number;
  nowMs?: number;
  notes?: string | null;
}

export interface UpsertBillingCycleOutcome {
  cycle: KioskBillingCycleRecord;
  created: boolean;
  updated: boolean;
  linkedClosingIds: string[];
  kioskBillingFrequency: BillingFrequency;
  monthlyBillingEligibleAt: number;
  monthlyEvaluationEligible: boolean;
}

export interface BillingCycleClosingItem {
  id: string;
  date: string;
  umbrellaNumber: number | null;
  daySalesSubtotal: number;
  dayTipsCollected: number;
  commissionPercentage: number;
  commissionDue: number;
  paymentStatus: DailyClosingPaymentStatus;
  settlementMode: BillingSettlementMode;
  splitReferenceId: string | null;
  closedAt: number;
}

export interface RefreshBillingCycleStatusesOutcome {
  evaluatedCount: number;
  updatedCount: number;
  cycles: KioskBillingCycleRecord[];
}

export type MonthlyEligibilityDecision = 'approve_monthly' | 'keep_biweekly';

export interface MonthlyEligibleKioskItem {
  kioskId: string;
  code: string;
  name: string;
  operationalStatus: string;
  billingStatus: KioskBillingStatus;
  billingFrequency: BillingFrequency;
  commissionPercentage: number;
  billingStartedAt: number;
  monthlyBillingEligibleAt: number;
  daysSinceBillingStart: number;
  monthlyEligibilityReviewedAt: number | null;
  monthlyEligibilityReviewedByAdminId: string | null;
  alreadyReviewed: boolean;
  overdueOrDelinquentCyclesCount: number;
  openBalanceTotal: number;
}

export interface ReviewMonthlyBillingEligibilityParams {
  kioskId: string;
  decision: MonthlyEligibilityDecision;
  performedByAdminId: string;
  performedByAdminName?: string;
  performedByAdminEmail?: string;
  justification?: string;
  ipAddress?: string | null;
  asOfMs?: number;
}

export interface ReviewMonthlyBillingEligibilityOutcome {
  kioskId: string;
  decision: MonthlyEligibilityDecision;
  previousBillingFrequency: BillingFrequency;
  newBillingFrequency: BillingFrequency;
  billingStartedAt: number;
  monthlyBillingEligibleAt: number;
  monthlyEligibilityReviewedAt: number;
  monthlyEligibilityReviewedByAdminId: string;
  effectiveNote: string;
}

// ============================================================================
// SUSPENSÃO OPERACIONAL SELETIVA POR INADIMPLÊNCIA (ETAPA C)
// ============================================================================

export interface DelinquentCycleSummary {
  cycleId: string;
  cycleKey: string;
  dueDate: string;
  daysPastDue: number;
  netCommissionDue: number;
  paidAmount: number;
  remainingAmount: number;
  currentStatus: BillingCycleStatus;
}

export interface DelinquentKioskEligibility {
  kioskId: string;
  kioskCode: string;
  kioskName: string;
  currentOperationalStatus: string;
  currentBillingStatus: KioskBillingStatus;
  alreadySuspendedForDelinquency: boolean;
  eligibleCycles: DelinquentCycleSummary[];
  totalOverdueRemaining: number;
  maxDaysPastDue: number;
  oldestDueDate: string;
}

export interface SuspendKioskDelinquencyParams {
  kioskId: string;
  asOfDate?: string;
  asOfMs?: number;
  suspensionDays?: number;
  performedByAdminId?: string;
  performedByAdminName?: string;
  performedByAdminEmail?: string;
  justification?: string;
}

export interface SuspendKioskDelinquencyOutcome {
  kioskId: string;
  suspended: boolean;
  alreadySuspended: boolean;
  skippedReason?: string;
  previousOperationalStatus: string;
  newOperationalStatus: string;
  previousBillingStatus: KioskBillingStatus;
  newBillingStatus: KioskBillingStatus;
  suspendedCycles: KioskBillingCycleRecord[];
  totalOverdueRemaining: number;
  maxDaysPastDue: number;
  suspensionReason: string | null;
}

export interface RecordBillingPaymentParams {
  kioskId: string;
  cycleId: string;
  idempotencyKey: string;
  amount: number;
  paymentMethod?: BillingPaymentMethod;
  paymentReference?: string | null;
  paidAt?: number;
  recordedByAdminId?: string | null;
  recordedByAdminName?: string | null;
  recordedByAdminEmail?: string | null;
  ipAddress?: string | null;
  notes?: string | null;
  asOfDate?: string;
  asOfMs?: number;
  suspensionDays?: number;
}

export interface RecordBillingPaymentOutcome {
  payment: KioskBillingPaymentRecord;
  cycle: KioskBillingCycleRecord;
  isDuplicate: boolean;
  reactivated: boolean;
  kioskStatus: string;
  billingStatus: KioskBillingStatus;
  remainingDelinquentCyclesCount: number;
}

export interface EvaluateReactivateKioskParams {
  kioskId: string;
  asOfDate?: string;
  asOfMs?: number;
  suspensionDays?: number;
  performedByAdminId?: string;
  performedByAdminName?: string;
  performedByAdminEmail?: string;
  justification?: string;
}

export interface ReactivateKioskDelinquencyOutcome {
  kioskId: string;
  reactivated: boolean;
  previousOperationalStatus: string;
  newOperationalStatus: string;
  previousBillingStatus: KioskBillingStatus;
  newBillingStatus: KioskBillingStatus;
  remainingDelinquentCyclesCount: number;
  updatedCycles: KioskBillingCycleRecord[];
  reason: string;
}

export interface KioskSalesHistoryItem {
  id: string;
  kioskId: string;
  date: string;
  umbrellaNumber: number | null;
  daySalesSubtotal: number;
  dayTipsCollected: number;
  posAmountReceived: number | null;
  paymentMethod?: string | null;
  paymentEntries?: Array<{ modality: PosPaymentModality; amount: number }>;
  commissionPercentage: number;
  commissionDue: number;
  paymentStatus: DailyClosingPaymentStatus;
  settlementMode: BillingSettlementMode;
  splitReferenceId: string | null;
  billingCycleId: string | null;
  closedAt: number;
}

export interface KioskClosedReceiptHistoryItem {
  id: string;
  kioskId: string;
  umbrellaNumber: number;
  customerName: string;
  subtotal: number;
  tipIncluded: boolean;
  tipAmount: number;
  totalAmount: number;
  peopleCount: number;
  amountPerPerson: number;
  paymentMethod: string;
  paymentEntries?: Array<{ modality: PosPaymentModality; amount: number }>;
  posAmountReceived?: number;
  posDifference?: number;
  closedByAttendantName?: string;
  finalizedAt: number;
  status: string;
}

export interface KioskFinancialHistoryResult {
  kioskId: string;
  sales: KioskSalesHistoryItem[];
  closedReceipts: KioskClosedReceiptHistoryItem[];
  dailyCashClosings: DailyCashClosingEntry[];
}

export type CustomerRestrictionStatus = 'ativo' | 'bloqueado' | 'suspenso';
export type CustomerRestrictionIdentifierType = 'phone' | 'cpf';
export type CustomerRestrictionAction = 'bloquear' | 'suspender' | 'desbloquear' | 'reativar';

export interface CustomerRestrictionRecord {
  id: string;
  identifierType: CustomerRestrictionIdentifierType;
  identifierHash: string;
  identifierMasked: string;
  customerName: string | null;
  phoneHash: string | null;
  phoneMasked: string | null;
  cpfHash: string | null;
  cpfMasked: string | null;
  status: CustomerRestrictionStatus;
  reason: string;
  updatedByAdminId: string;
  updatedByAdminName: string;
  updatedByAdminEmail: string;
  createdAt: number;
  updatedAt: number;
}

export interface CustomerSearchResultItem {
  key: string;
  customerName: string | null;
  phoneHash: string | null;
  phoneMasked: string | null;
  cpfHash: string | null;
  cpfMasked: string | null;
  restrictionStatus: CustomerRestrictionStatus;
  restrictionReason: string | null;
  restrictionUpdatedAt: number | null;
  restrictionUpdatedByName: string | null;
  activeComandasCount: number;
  closedReceiptsCount: number;
  lastKioskId: string | null;
  lastKioskName: string | null;
  lastActivityAt: number | null;
  source: 'restricao' | 'comanda_ativa' | 'historico' | 'misto';
}

export interface CheckCustomerRestrictionParams {
  phone?: string | null;
  phoneHash?: string | null;
  phoneHashes?: string[];
  cpf?: string | null;
  cpfHash?: string | null;
  cpfHashes?: string[];
  kioskId?: string | null;
  umbrellaNumber?: number | null;
}

export interface CheckCustomerRestrictionResult {
  restricted: boolean;
  status?: 'bloqueado' | 'suspenso';
  identifierType?: CustomerRestrictionIdentifierType;
  updatedAt?: number;
}

export interface ListCustomerRestrictionsFilters {
  status?: CustomerRestrictionStatus | 'todos';
  query?: string;
  limit?: number;
}

export interface ApplyCustomerRestrictionParams {
  action: CustomerRestrictionAction;
  phone?: string | null;
  phoneHash?: string | null;
  phoneMasked?: string | null;
  cpf?: string | null;
  cpfHash?: string | null;
  cpfMasked?: string | null;
  customerName?: string | null;
  justification: string;
  adminId: string;
  adminName: string;
  adminEmail: string;
  ipAddress?: string | null;
}

export interface ApplyCustomerRestrictionResult {
  records: CustomerRestrictionRecord[];
  status: CustomerRestrictionStatus;
  action: CustomerRestrictionAction;
  previousStates: Array<{ identifierType: CustomerRestrictionIdentifierType; identifierMasked: string; status: CustomerRestrictionStatus }>;
  newStates: Array<{ identifierType: CustomerRestrictionIdentifierType; identifierMasked: string; status: CustomerRestrictionStatus }>;
  auditLogId: string;
}

export interface CreateKioskSupportRequestParams {
  kioskId: string;
  ownerOperatorId: string;
  ownerName: string;
  requestType?: KioskSupportRequestType;
  subject: string;
  description: string;
  proposedChanges?: KioskProfileProposedChanges | null;
  clientIp?: string | null;
}

export interface ListKioskSupportRequestsAdminFilters {
  status?: KioskSupportRequestStatus | 'todos';
  kioskId?: string;
  unreadOnly?: boolean;
  query?: string;
  limit?: number;
}

export interface KioskSupportAdminActionParams {
  requestId: string;
  adminId: string;
  adminName: string;
  adminEmail: string;
  ipAddress?: string | null;
}

export interface ReplyKioskSupportRequestParams extends KioskSupportAdminActionParams {
  message: string;
  markStatus?: 'respondida' | 'concluida';
}

