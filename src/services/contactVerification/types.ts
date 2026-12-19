/**
 * PRAIAPAY — Módulo de Verificação de Contatos (Telefone e E-mail)
 * 
 * Arquitetura Limpa e Independente de Provedor:
 * - Suporte a múltiplos canais: SMS e WhatsApp para códigos OTP.
 * - Suporte a verificação de E-mail via código ou link seguro.
 * - Provedores configuráveis por variáveis de ambiente sem acoplamento à UI.
 * - Separação estrita entre verificação de contatos e aprovação cadastral do quiosque.
 * - Isolamento completo entre sessões de clientes e quiosques.
 * - Segurança criptográfica: hashes seguros (SHA-256), expiração em 5 minutos,
 *   invalidação no primeiro uso, limite de tentativas e intervalo entre reenvios.
 * - Nenhuma credencial ou código OTP exposto no frontend ou localStorage.
 */

export type ContactVerificationStatus =
  | 'nao_informado'
  | 'pendente'
  | 'verificado'
  | 'falha';

export type EstablishmentApprovalStatus =
  | 'pendente_documentacao'
  | 'em_analise_juridica'
  | 'aprovado'
  | 'reprovado';

export type KioskUserRole = 'proprietario' | 'gerente' | 'supervisor' | 'atendente';

export interface RolePermissions {
  role: KioskUserRole;
  label: string;
  canManageMenu: boolean;
  canManageAttendants: boolean;
  canViewFinancials: boolean;
  canPerformDailyClosing: boolean;
  canChangeBankData: boolean; // Requer aprovação cadastral além de verificação
  canAcceptOrders: boolean;
  canDeliverOrders: boolean;
}

export const ROLE_PERMISSIONS: Record<KioskUserRole, RolePermissions> = {
  proprietario: {
    role: 'proprietario',
    label: 'Proprietário do Quiosque',
    canManageMenu: true,
    canManageAttendants: true,
    canViewFinancials: true,
    canPerformDailyClosing: true,
    canChangeBankData: true,
    canAcceptOrders: true,
    canDeliverOrders: true,
  },
  gerente: {
    role: 'gerente',
    label: 'Gerente Operacional',
    canManageMenu: true,
    canManageAttendants: true,
    canViewFinancials: true,
    canPerformDailyClosing: true,
    canChangeBankData: false,
    canAcceptOrders: true,
    canDeliverOrders: true,
  },
  supervisor: {
    role: 'supervisor',
    label: 'Supervisor de Areia',
    canManageMenu: false,
    canManageAttendants: true,
    canViewFinancials: false,
    canPerformDailyClosing: false,
    canChangeBankData: false,
    canAcceptOrders: true,
    canDeliverOrders: true,
  },
  atendente: {
    role: 'atendente',
    label: 'Atendente de Praia / Garçom',
    canManageMenu: false,
    canManageAttendants: false,
    canViewFinancials: false,
    canPerformDailyClosing: false,
    canChangeBankData: false,
    canAcceptOrders: true,
    canDeliverOrders: true,
  },
};

export type OtpChannel = 'sms' | 'whatsapp';

export type OtpDeliveryStatus =
  | 'not_applicable'
  | 'simulated'
  | 'accepted_by_provider'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed';

export type VerificationTargetType = 'cliente' | 'quiosque_responsavel';

export interface SendOtpRequest {
  targetType: VerificationTargetType;
  targetId: string; // ID do guarda-sol/cliente ou ID do quiosque
  phoneNumber: string;
  channel: OtpChannel;
  locale?: string;
  clientIp?: string;
}

export interface SendOtpResult {
  success: boolean;
  verificationId: string;
  channel: OtpChannel;
  destinationMasked: string;
  expiresInSeconds: number;
  resendAvailableInSeconds: number;
  deliveryStatus?: OtpDeliveryStatus; // Aceite na API ('accepted_by_provider') != entrega confirmada
  isSimulated?: boolean; // Flag indicando que o envio foi simulado em ambiente dev/homologacao
  devTestCode?: string; // Disponibilizado apenas em ambiente de desenvolvimento local quando não há gateway externo configurado
  errorCode?:
    | 'PROVIDER_NOT_CONFIGURED'
    | 'PROVIDER_UNAVAILABLE'
    | 'INVALID_PHONE_NUMBER'
    | 'RATE_LIMIT_EXCEEDED'
    | 'RESEND_COOLDOWN_ACTIVE'
    | 'INTERNAL_ERROR';
  errorMessage?: string;
}

export interface VerifyOtpRequest {
  targetType: VerificationTargetType;
  targetId: string;
  verificationId: string;
  code: string;
}

export interface VerificationProofToken {
  version: number;
  targetType: VerificationTargetType;
  targetId: string;
  contactType: 'phone' | 'email';
  contactMasked: string;
  contactHash: string;
  verifiedAt: number;
  expiresAt: number;
  signature: string; // HMAC/SHA-256 integrity signature
  serverSignature?: string; // Assinatura exclusiva emitida pelo backend
  isServerVerified?: boolean; // Flag indicando emissão pelo backend Node.js
  issuedBy?: 'server' | 'local_service';
}

export interface VerifyOtpResult {
  success: boolean;
  verified: boolean;
  targetType: VerificationTargetType;
  targetId: string;
  channel: OtpChannel;
  remainingAttempts: number;
  proofToken?: VerificationProofToken;
  serverToken?: unknown;
  errorCode?:
    | 'CODE_EXPIRED'
    | 'CODE_INVALID'
    | 'CODE_ALREADY_USED'
    | 'MAX_ATTEMPTS_EXCEEDED'
    | 'SESSION_NOT_FOUND'
    | 'TARGET_TYPE_MISMATCH';
  errorMessage?: string;
}

export interface SendEmailVerificationRequest {
  targetType: VerificationTargetType;
  targetId: string;
  email: string;
  type?: 'code' | 'link';
  clientIp?: string;
}

export interface SendEmailVerificationResult {
  success: boolean;
  verificationId: string;
  destinationMasked: string;
  expiresInSeconds: number;
  resendAvailableInSeconds: number;
  isSimulated?: boolean; // Flag indicando que o envio foi simulado em ambiente dev/homologacao
  devTestCode?: string; // Disponibilizado apenas em ambiente de desenvolvimento local quando não há gateway externo configurado
  errorCode?:
    | 'PROVIDER_NOT_CONFIGURED'
    | 'PROVIDER_UNAVAILABLE'
    | 'INVALID_EMAIL'
    | 'RATE_LIMIT_EXCEEDED'
    | 'RESEND_COOLDOWN_ACTIVE'
    | 'INTERNAL_ERROR';
  errorMessage?: string;
}

export interface VerifyEmailCodeRequest {
  targetType: VerificationTargetType;
  targetId: string;
  verificationId: string;
  code: string;
}

export interface VerifyEmailCodeResult {
  success: boolean;
  verified: boolean;
  targetType: VerificationTargetType;
  targetId: string;
  remainingAttempts: number;
  proofToken?: VerificationProofToken;
  serverToken?: unknown;
  errorCode?:
    | 'CODE_EXPIRED'
    | 'CODE_INVALID'
    | 'CODE_ALREADY_USED'
    | 'MAX_ATTEMPTS_EXCEEDED'
    | 'SESSION_NOT_FOUND'
    | 'TARGET_TYPE_MISMATCH';
  errorMessage?: string;
}

/**
 * Estado interno seguro do registro de verificação no servidor/serviço.
 * NUNCA armazena código em texto puro. Apenas o hash SHA-256 + salt criptográfico.
 */
export interface SecureVerificationRecord {
  id: string;
  targetType: VerificationTargetType;
  targetId: string;
  channel: OtpChannel | 'email';
  destinationHash: string; // Hash do número ou e-mail para privacidade
  destinationMasked: string; // Formato amigável mascarado, ex: (11) 9****-4321
  codeHash: string; // SHA-256(salt + code)
  salt: string;
  createdAt: number;
  expiresAt: number;
  consumed: boolean;
  consumedAt?: number;
  attemptsCount: number;
  maxAttempts: number;
  resendCount: number;
  lastSentAt: number;
  cooldownSeconds: number;
  externalMessageId?: string;
  providerName?: string;
  deliveryStatus?: OtpDeliveryStatus;
  deliveryStatusUpdatedAt?: number;
  deliveryErrorCode?: string;
  deliveryErrorMessage?: string;
}

/**
 * Contrato de Endpoints da API REST para backend futuro:
 * 
 * POST /api/v1/verification/otp/send
 * Body: { targetType, targetId, phoneNumber, channel }
 * Response: SendOtpResult
 * 
 * POST /api/v1/verification/otp/verify
 * Body: { targetType, targetId, verificationId, code }
 * Response: VerifyOtpResult
 * 
 * POST /api/v1/verification/email/send
 * Body: { targetType, targetId, email }
 * Response: SendEmailVerificationResult
 * 
 * POST /api/v1/verification/email/verify
 * Body: { targetType, targetId, verificationId, code }
 * Response: VerifyEmailCodeResult
 * 
 * GET /api/v1/verification/status?targetType=...&targetId=...
 * Response: { phoneStatus: ContactVerificationStatus, emailStatus: ContactVerificationStatus }
 * 
 * POST /api/v1/verification/contact/change
 * Body: { targetType, targetId, newContact, contactType, authToken }
 * Response: { success: boolean, requiresVerification: boolean }
 */
export interface VerificationApiContract {
  sendOtp(request: SendOtpRequest): Promise<SendOtpResult>;
  verifyOtp(request: VerifyOtpRequest): Promise<VerifyOtpResult>;
  sendEmailVerification(request: SendEmailVerificationRequest): Promise<SendEmailVerificationResult>;
  verifyEmailCode(request: VerifyEmailCodeRequest): Promise<VerifyEmailCodeResult>;
  getVerificationStatus(targetType: VerificationTargetType, targetId: string): Promise<{
    phoneStatus: ContactVerificationStatus;
    emailStatus: ContactVerificationStatus;
  }>;
}
