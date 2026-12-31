/**
 * PRAIAPAY — Cliente HTTP Oficial para API do Painel Administrativo (/api/admin/*)
 *
 * Regras Obrigatórias de Segurança:
 * 1. O backend é a autoridade exclusiva de autenticação, sessão e controle de acesso (RBAC).
 * 2. Nenhuma senha é armazenada no navegador.
 * 3. Nenhum token é exposto em logs do console.
 * 4. Tratamento automático de expiração (HTTP 401) e revogação/bloqueio de conta (HTTP 403).
 */

import type { KioskProfile } from '../data/kiosksData';
import type {
  PlatformAdminRole,
  OnboardingRequestStatus,
  OnboardingRequestOrigin,
  KioskOnboardingRequestRecord,
  AdminAuditLogRecord,
  BillingCycleStatus,
  BillingFrequency,
  BillingNoticeChannel,
  BillingNoticeDeliveryStatus,
  BillingNoticeType,
  BillingPaymentMethod,
  BillingPaymentStatus,
  BillingSettlementMode,
  DailyCashClosingEntry,
  DelinquentCycleSummary,
  DelinquentKioskEligibility,
  KioskBillingCycleRecord,
  KioskBillingNoticeRecord,
  KioskBillingPaymentRecord,
  KioskBillingStatus,
  KioskClosedReceiptHistoryItem,
  KioskSalesHistoryItem,
  MonthlyEligibilityDecision,
  MonthlyEligibleKioskItem,
  ReactivateKioskDelinquencyOutcome,
  RecordBillingPaymentOutcome,
  ReviewMonthlyBillingEligibilityOutcome,
  SuspendKioskDelinquencyOutcome,
  CustomerRestrictionStatus,
  CustomerRestrictionIdentifierType,
  CustomerRestrictionAction,
  CustomerRestrictionRecord,
  CustomerSearchResultItem,
  ApplyCustomerRestrictionResult,
} from '../server/storage/IOperationsStorage';
import type {
  EvaluateDelinquencyResult,
  KioskFinancialOverview,
} from '../server/billingDelinquencyService';
import type {
  BillingNoticeDispatchFailure,
  EvaluateBillingNoticesResult,
} from '../server/billingNoticeService';

export type {
  PlatformAdminRole,
  OnboardingRequestStatus,
  OnboardingRequestOrigin,
  KioskOnboardingRequestRecord,
  AdminAuditLogRecord,
  BillingCycleStatus,
  BillingFrequency,
  BillingNoticeChannel,
  BillingNoticeDeliveryStatus,
  BillingNoticeType,
  BillingPaymentMethod,
  BillingPaymentStatus,
  BillingSettlementMode,
  DailyCashClosingEntry,
  DelinquentCycleSummary,
  DelinquentKioskEligibility,
  KioskBillingCycleRecord,
  KioskBillingNoticeRecord,
  KioskBillingPaymentRecord,
  KioskBillingStatus,
  KioskClosedReceiptHistoryItem,
  KioskSalesHistoryItem,
  MonthlyEligibilityDecision,
  MonthlyEligibleKioskItem,
  ReactivateKioskDelinquencyOutcome,
  RecordBillingPaymentOutcome,
  ReviewMonthlyBillingEligibilityOutcome,
  SuspendKioskDelinquencyOutcome,
  CustomerRestrictionStatus,
  CustomerRestrictionIdentifierType,
  CustomerRestrictionAction,
  CustomerRestrictionRecord,
  CustomerSearchResultItem,
  ApplyCustomerRestrictionResult,
  EvaluateDelinquencyResult,
  KioskFinancialOverview,
  BillingNoticeDispatchFailure,
  EvaluateBillingNoticesResult,
};

export interface AuthenticatedAdminProfile {
  id: string;
  email: string;
  name: string;
  role: PlatformAdminRole;
  tokenVersion?: number;
  lastLoginAt?: number | null;
}

export interface AdminLoginResponse {
  success: boolean;
  token?: string;
  admin?: AuthenticatedAdminProfile;
  errorMessage?: string;
  locked?: boolean;
  statusCode: number;
}

export interface ApproveOnboardingApiResponse {
  success: boolean;
  message?: string;
  request?: KioskOnboardingRequestRecord;
  kiosk?: KioskProfile;
  operatorCredentials?: {
    username: string;
    role: string;
    name: string;
    generatedPassword?: string;
    initialManagerPin: string;
  };
  errorMessage?: string;
  statusCode: number;
}

export interface AdminApiResult<T> {
  success: boolean;
  data?: T;
  message?: string;
  errorMessage?: string;
  statusCode: number;
  sessionExpired?: boolean;
  locked?: boolean;
}

export interface GetDelinquentKiosksFilters {
  kioskId?: string;
  asOfDate?: string;
  suspensionDays?: number;
}

export interface GetDelinquentKiosksResponse {
  success?: boolean;
  count: number;
  delinquentKiosks: DelinquentKioskEligibility[];
}

export interface EvaluateDelinquencyRequest {
  kioskId?: string;
  asOfDate?: string;
  suspensionDays?: number;
  justification?: string;
  skipStatusRefresh?: boolean;
}

export interface EvaluateDelinquencyResponse extends EvaluateDelinquencyResult {
  success?: boolean;
}

export interface GetKioskBillingCyclesFilters {
  status?: BillingCycleStatus;
  limit?: number;
}

export interface GetKioskBillingCyclesResponse {
  success?: boolean;
  kioskId: string;
  kioskStatus: string;
  billingStatus: KioskBillingStatus;
  suspensionReason: string | null;
  cycles: KioskBillingCycleRecord[];
}

export interface GetKioskBillingPaymentsFilters {
  cycleId?: string;
  status?: BillingPaymentStatus;
  limit?: number;
}

export interface GetKioskBillingPaymentsResponse {
  success?: boolean;
  kioskId: string;
  payments: KioskBillingPaymentRecord[];
}

export interface RecordKioskBillingPaymentRequest {
  cycleId: string;
  idempotencyKey: string;
  amount: number;
  paymentMethod?: BillingPaymentMethod;
  paymentReference?: string | null;
  paidAt?: number;
  notes?: string | null;
  asOfDate?: string;
  suspensionDays?: number;
}

export interface RecordKioskBillingPaymentResponse extends RecordBillingPaymentOutcome {
  success?: boolean;
}

export interface EvaluateKioskReactivationRequest {
  asOfDate?: string;
  suspensionDays?: number;
  justification?: string;
}

export interface EvaluateKioskReactivationResponse extends ReactivateKioskDelinquencyOutcome {
  success?: boolean;
}

export interface ExportKioskBillingFilters {
  startDate?: string;
  endDate?: string;
  limit?: number;
}

export interface ExportKioskBillingJsonResponse extends KioskFinancialOverview {
  success?: boolean;
  filename: string;
}

export interface ExportKioskBillingCsvResponse {
  filename: string;
  contentType: string;
  csvContent: string;
}

export interface GetMonthlyEligibleKiosksFilters {
  kioskId?: string;
  includeReviewed?: boolean;
  asOfMs?: number;
}

export interface GetMonthlyEligibleKiosksResponse {
  success?: boolean;
  count: number;
  eligibleKiosks: MonthlyEligibleKioskItem[];
}

export interface ReviewMonthlyBillingEligibilityRequest {
  decision: MonthlyEligibilityDecision;
  justification?: string;
  asOfMs?: number;
}

export interface ReviewMonthlyBillingEligibilityResponse
  extends ReviewMonthlyBillingEligibilityOutcome {
  success?: boolean;
}

export interface GenerateBillingCyclesRequest {
  kioskId?: string;
  cycleKey?: string;
  asOfDate?: string;
  lookbackMonths?: number;
  refreshExistingStatuses?: boolean;
  justification?: string;
}

export interface GenerateBillingCyclesResponse {
  success?: boolean;
  mode: 'single_cycle' | 'cycle_key_batch' | 'catchup_batch';
  lockAcquired?: boolean;
  asOfDate: string;
  processedKiosks: number;
  processedWindows: number;
  createdCount: number;
  updatedCount: number;
  unchangedCount: number;
  skippedOverlapCount: number;
}

export interface GetKioskBillingNoticesFilters {
  cycleId?: string;
  noticeType?: BillingNoticeType;
  channel?: BillingNoticeChannel;
  deliveryStatus?: BillingNoticeDeliveryStatus;
  limit?: number;
}

export interface GetKioskBillingNoticesResponse {
  success?: boolean;
  kioskId: string;
  externalEmailEnabled: boolean;
  notices: KioskBillingNoticeRecord[];
}

export interface EvaluateBillingNoticesRequest {
  kioskId?: string;
  cycleId?: string;
  asOfDate?: string;
  channels?: BillingNoticeChannel[];
  retryFailed?: boolean;
  retryUnconfigured?: boolean;
  suspensionDays?: number;
}

export interface EvaluateBillingNoticesResponse extends EvaluateBillingNoticesResult {
  success?: boolean;
}

export interface InternalNoteItem {
  id: string;
  adminId: string;
  adminName: string;
  text: string;
  createdAt: number;
}

const ADMIN_TOKEN_STORAGE_KEY = 'praiapay_admin_session_token';

export function parseInternalNotes(raw?: string | null): InternalNoteItem[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map((item, idx) => ({
        id: String(item.id || `note_${idx}`),
        adminId: String(item.adminId || ''),
        adminName: String(item.adminName || 'Administrador'),
        text: String(item.text || item.note || ''),
        createdAt: Number(item.createdAt) || 0,
      }));
    }
  } catch {
    // Fallback para nota simples em string
  }
  return [
    {
      id: 'note_initial',
      adminId: '',
      adminName: 'Registro Inicial',
      text: raw.trim(),
      createdAt: 0,
    },
  ];
}

export function parseDocumentsList(raw?: string | null): string[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map((d) => String(d).trim()).filter(Boolean);
    }
  } catch {
    // Fallback para lista separada por vírgula
  }
  return raw
    .split(',')
    .map((d) => d.trim())
    .filter(Boolean);
}

export class AdminApiClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private memoryToken: string | null = null;
  private onSessionInvalidatedCallback: ((reason: string) => void) | null = null;

  constructor(baseUrl = '/api/admin', timeoutMs = 10000) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.timeoutMs = timeoutMs;
  }

  public onSessionInvalidated(cb: ((reason: string) => void) | null) {
    this.onSessionInvalidatedCallback = cb;
  }

  public setToken(token: string | null) {
    this.memoryToken = token ? token.trim() : null;
    if (typeof window !== 'undefined') {
      try {
        if (this.memoryToken) {
          sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, this.memoryToken);
        } else {
          sessionStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);
        }
      } catch {
        // Ignora restrições de storage privado
      }
    }
  }

  public getToken(): string | null {
    if (this.memoryToken) return this.memoryToken;
    if (typeof window !== 'undefined') {
      try {
        const saved = sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY);
        if (saved && saved.trim()) {
          this.memoryToken = saved.trim();
          return this.memoryToken;
        }
      } catch {
        return null;
      }
    }
    return null;
  }

  public clearToken() {
    this.setToken(null);
  }

  private async request<T>(
    endpoint: string,
    options: {
      method?: 'GET' | 'POST' | 'DELETE';
      body?: Record<string, unknown>;
      requiresAuth?: boolean;
      skipSessionInvalidationOn403?: boolean;
      responseType?: 'json' | 'text';
    } = {}
  ): Promise<AdminApiResult<T>> {
    const {
      method = 'GET',
      body,
      requiresAuth = true,
      skipSessionInvalidationOn403 = true,
      responseType = 'json',
    } = options;

    const token = this.getToken();
    if (requiresAuth && !token) {
      return {
        success: false,
        statusCode: 401,
        sessionExpired: true,
        errorMessage: 'Autenticação de administrador da plataforma obrigatória.',
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };

      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
        headers['x-admin-token'] = token;
      }

      const res = await fetch(`${this.baseUrl}${endpoint}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (res.ok && responseType === 'text') {
        const csvContent = await res.text();
        const disposition = res.headers.get('content-disposition') || '';
        const fnMatch = /filename="([^"]+)"|filename=([^;\s]+)/i.exec(disposition);
        const filename = (fnMatch?.[1] || fnMatch?.[2] || 'praiapay-financeiro.csv').trim();
        const contentType = res.headers.get('content-type') || 'text/csv; charset=utf-8';
        return {
          success: true,
          statusCode: res.status,
          data: {
            csvContent,
            filename,
            contentType,
          } as unknown as T,
        };
      }

      let payload: any = null;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }

      // Se a sessão expirou, foi revogada ou a conta administrativa foi desativada
      if (res.status === 401) {
        this.clearToken();
        const reason =
          payload?.errorMessage || 'Sua sessão administrativa expirou ou foi revogada. Faça login novamente.';
        if (this.onSessionInvalidatedCallback) {
          this.onSessionInvalidatedCallback(reason);
        }
        return {
          success: false,
          statusCode: 401,
          sessionExpired: true,
          errorMessage: reason,
        };
      }

      if (res.status === 403) {
        const errMsg = payload?.errorMessage || 'Acesso negado: permissão insuficiente.';
        // Se a conta administrativa em si foi desativada, encerra a sessão local
        if (
          !skipSessionInvalidationOn403 ||
          errMsg.toLowerCase().includes('desativada') ||
          errMsg.toLowerCase().includes('inexistente')
        ) {
          this.clearToken();
          if (this.onSessionInvalidatedCallback) {
            this.onSessionInvalidatedCallback(errMsg);
          }
          return {
            success: false,
            statusCode: 403,
            sessionExpired: true,
            errorMessage: errMsg,
          };
        }

        return {
          success: false,
          statusCode: 403,
          errorMessage: errMsg,
        };
      }

      if (!res.ok || (payload && payload.success === false)) {
        return {
          success: false,
          statusCode: res.status,
          locked: Boolean(payload?.locked || res.status === 429),
          errorMessage: payload?.errorMessage || `Falha na operação administrativa (HTTP ${res.status}).`,
        };
      }

      return {
        success: true,
        statusCode: res.status,
        data: payload as T,
        message: payload?.message,
      };
    } catch (err: any) {
      const isTimeout = err?.name === 'AbortError';
      return {
        success: false,
        statusCode: 0,
        errorMessage: isTimeout
          ? 'Tempo limite de comunicação com o servidor esgotado.'
          : 'Erro de comunicação com o servidor administrativo.',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // ==========================================================================
  // 1. AUTENTICAÇÃO E SESSÃO ADMINISTRATIVA
  // ==========================================================================

  public async login(email: string, password: string): Promise<AdminLoginResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await fetch(`${this.baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password }),
        signal: controller.signal,
      });

      let payload: any = null;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }

      if (!res.ok || !payload?.success || !payload?.token) {
        return {
          success: false,
          statusCode: res.status,
          locked: Boolean(payload?.locked || res.status === 429),
          errorMessage: payload?.errorMessage || 'Credenciais administrativas inválidas.',
        };
      }

      this.setToken(payload.token);
      return {
        success: true,
        statusCode: res.status,
        token: payload.token,
        admin: payload.admin,
      };
    } catch {
      return {
        success: false,
        statusCode: 0,
        errorMessage: 'Não foi possível conectar ao serviço de autenticação administrativa.',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public async getMe(): Promise<AdminApiResult<{ admin: AuthenticatedAdminProfile }>> {
    return this.request<{ admin: AuthenticatedAdminProfile }>('/auth/me', {
      method: 'GET',
      skipSessionInvalidationOn403: false,
    });
  }

  public async logout(): Promise<AdminApiResult<{ message: string }>> {
    const res = await this.request<{ message: string }>('/auth/logout', {
      method: 'POST',
    });
    this.clearToken();
    return res;
  }

  public async changePassword(params: {
    currentPassword: string;
    newPassword: string;
    confirmPassword: string;
  }): Promise<
    AdminApiResult<{
      message: string;
      token: string;
      admin: AuthenticatedAdminProfile;
    }>
  > {
    const res = await this.request<{
      message: string;
      token: string;
      admin: AuthenticatedAdminProfile;
    }>('/auth/change-password', {
      method: 'POST',
      body: {
        currentPassword: params.currentPassword,
        newPassword: params.newPassword,
        confirmPassword: params.confirmPassword,
      },
    });

    if (res.success && res.data?.token) {
      this.setToken(res.data.token);
    }

    return res;
  }

  public async revokeAdminSessions(
    targetAdminId: string,
    justification?: string
  ): Promise<AdminApiResult<{ message: string }>> {
    return this.request<{ message: string }>('/auth/revoke', {
      method: 'POST',
      body: { targetAdminId: targetAdminId.trim(), justification: justification?.trim() },
    });
  }

  public async getPasswordResetStatus(): Promise<
    AdminApiResult<{
      emailServiceConfigured: boolean;
      providerName: string | null;
      notice?: string;
    }>
  > {
    return this.request<{
      emailServiceConfigured: boolean;
      providerName: string | null;
      notice?: string;
    }>('/auth/password-reset/status', {
      method: 'GET',
      requiresAuth: false,
    });
  }

  public async requestPasswordReset(email: string): Promise<{
    success: boolean;
    statusCode: number;
    emailServiceConfigured?: boolean;
    expiresInMinutes?: number;
    cooldownSeconds?: number;
    locked?: boolean;
    retryAfterSeconds?: number;
    errorCode?: string;
    message?: string;
    errorMessage?: string;
  }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim() }),
        signal: controller.signal,
      });

      let payload: any = null;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }

      return {
        success: Boolean(res.ok && payload?.success),
        statusCode: res.status,
        emailServiceConfigured: payload?.emailServiceConfigured,
        expiresInMinutes: payload?.expiresInMinutes,
        cooldownSeconds: payload?.cooldownSeconds,
        locked: Boolean(payload?.locked || res.status === 429),
        retryAfterSeconds: payload?.retryAfterSeconds,
        errorCode: payload?.errorCode,
        message: payload?.message,
        errorMessage: payload?.errorMessage,
      };
    } catch {
      return {
        success: false,
        statusCode: 0,
        errorMessage: 'Erro de comunicação ao solicitar recuperação de senha administrativa.',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public async confirmPasswordReset(params: {
    email: string;
    otpCode: string;
    newPassword: string;
    confirmPassword: string;
  }): Promise<{
    success: boolean;
    statusCode: number;
    locked?: boolean;
    retryAfterSeconds?: number;
    remainingAttempts?: number;
    errorCode?: string;
    message?: string;
    errorMessage?: string;
  }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: params.email.trim(),
          otpCode: params.otpCode.trim(),
          newPassword: params.newPassword,
          confirmPassword: params.confirmPassword,
        }),
        signal: controller.signal,
      });

      let payload: any = null;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }

      return {
        success: Boolean(res.ok && payload?.success),
        statusCode: res.status,
        locked: Boolean(payload?.locked || res.status === 429),
        retryAfterSeconds: payload?.retryAfterSeconds,
        remainingAttempts: payload?.remainingAttempts,
        errorCode: payload?.errorCode,
        message: payload?.message,
        errorMessage: payload?.errorMessage,
      };
    } catch {
      return {
        success: false,
        statusCode: 0,
        errorMessage: 'Erro de comunicação ao confirmar redefinição de senha administrativa.',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // ==========================================================================
  // 2. GESTÃO DE SOLICITAÇÕES DE CADASTRO (ONBOARDING)
  // ==========================================================================

  public async getOnboardingRequests(
    status?: OnboardingRequestStatus
  ): Promise<AdminApiResult<{ requests: KioskOnboardingRequestRecord[] }>> {
    const query = status ? `?status=${encodeURIComponent(status)}` : '';
    return this.request<{ requests: KioskOnboardingRequestRecord[] }>(
      `/onboarding/requests${query}`,
      { method: 'GET' }
    );
  }

  public async getOnboardingRequestById(
    id: string
  ): Promise<AdminApiResult<{ request: KioskOnboardingRequestRecord }>> {
    return this.request<{ request: KioskOnboardingRequestRecord }>(
      `/onboarding/requests/${encodeURIComponent(id)}`,
      { method: 'GET' }
    );
  }

  public async createInternalOnboardingRequest(params: {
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
  }): Promise<AdminApiResult<{ protocol: string; message: string }>> {
    return this.request<{ protocol: string; message: string }>('/onboarding/request', {
      method: 'POST',
      body: {
        ...params,
        origin: 'direto_admin',
      },
    });
  }

  public async addInternalNote(
    requestId: string,
    note: string
  ): Promise<AdminApiResult<{ request: KioskOnboardingRequestRecord; message: string }>> {
    return this.request<{ request: KioskOnboardingRequestRecord; message: string }>(
      `/onboarding/requests/${encodeURIComponent(requestId)}/notes`,
      {
        method: 'POST',
        body: { note: note.trim() },
      }
    );
  }

  public async requestOnboardingInfo(
    requestId: string,
    notes: string,
    requestedItems?: string[]
  ): Promise<AdminApiResult<{ request: KioskOnboardingRequestRecord; message: string }>> {
    return this.request<{ request: KioskOnboardingRequestRecord; message: string }>(
      `/onboarding/requests/${encodeURIComponent(requestId)}/request-info`,
      {
        method: 'POST',
        body: {
          notes: notes.trim(),
          requestedItems: requestedItems && requestedItems.length > 0 ? requestedItems : undefined,
        },
      }
    );
  }

  public async rejectOnboardingRequest(
    requestId: string,
    reason: string,
    notes?: string
  ): Promise<AdminApiResult<{ request: KioskOnboardingRequestRecord; message: string }>> {
    return this.request<{ request: KioskOnboardingRequestRecord; message: string }>(
      `/onboarding/requests/${encodeURIComponent(requestId)}/reject`,
      {
        method: 'POST',
        body: {
          reason: reason.trim(),
          notes: notes?.trim() || undefined,
        },
      }
    );
  }

  public async approveOnboardingRequest(
    requestId: string,
    notes?: string,
    managerPassword?: string
  ): Promise<ApproveOnboardingApiResponse> {
    const res = await this.request<{
      message: string;
      request: KioskOnboardingRequestRecord;
      kiosk: KioskProfile;
      operatorCredentials: {
        username: string;
        role: string;
        name: string;
        generatedPassword?: string;
        initialManagerPin: string;
      };
    }>(`/onboarding/requests/${encodeURIComponent(requestId)}/approve`, {
      method: 'POST',
      body: {
        notes: notes?.trim() || undefined,
        managerPassword: managerPassword?.trim() || undefined,
      },
    });

    if (!res.success || !res.data) {
      return {
        success: false,
        statusCode: res.statusCode,
        errorMessage: res.errorMessage || 'Falha ao aprovar solicitação de cadastro.',
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      message: res.data.message,
      request: res.data.request,
      kiosk: res.data.kiosk,
      operatorCredentials: res.data.operatorCredentials,
    };
  }

  // ==========================================================================
  // 3. GESTÃO OPERACIONAL E SUSPENSÃO DE QUIOSQUES
  // ==========================================================================

  public async getKiosks(): Promise<AdminApiResult<{ kiosks: KioskProfile[] }>> {
    return this.request<{ kiosks: KioskProfile[] }>('/kiosks', { method: 'GET' });
  }

  public async suspendKiosk(
    kioskId: string,
    reason: string
  ): Promise<AdminApiResult<{ kiosk: KioskProfile; message: string }>> {
    return this.request<{ kiosk: KioskProfile; message: string }>(
      `/kiosks/${encodeURIComponent(kioskId)}/suspend`,
      {
        method: 'POST',
        body: { reason: reason.trim() },
      }
    );
  }

  public async reactivateKiosk(
    kioskId: string,
    justification?: string
  ): Promise<AdminApiResult<{ kiosk: KioskProfile; message: string }>> {
    return this.request<{ kiosk: KioskProfile; message: string }>(
      `/kiosks/${encodeURIComponent(kioskId)}/reactivate`,
      {
        method: 'POST',
        body: { justification: justification?.trim() || undefined },
      }
    );
  }

  public async softDeleteKiosk(
    kioskId: string,
    reason?: string
  ): Promise<AdminApiResult<{ message: string }>> {
    return this.request<{ message: string }>(`/kiosks/${encodeURIComponent(kioskId)}`, {
      method: 'DELETE',
      body: { reason: reason?.trim() || 'Exclusão lógica administrativa' },
    });
  }

  public async recoverKioskAccess(
    kioskId: string,
    payload: {
      username?: string;
      password?: string;
      name?: string;
      justification: string;
    }
  ): Promise<
    AdminApiResult<{
      kiosk: { id: string; code: string; name: string; status: string };
      operator: {
        id: string;
        kioskId: string;
        username: string;
        role: string;
        name: string;
        mustChangePassword: boolean;
      };
      generatedPassword?: string;
      revokedOwnerAccountsCount: number;
      revokedOwnerUsernames: string[];
      message: string;
    }>
  > {
    const body: Record<string, string> = {
      justification: payload.justification.trim(),
    };
    if (payload.username?.trim()) body.username = payload.username.trim();
    if (payload.password) body.password = payload.password;
    if (payload.name?.trim()) body.name = payload.name.trim();

    return this.request(`/kiosks/${encodeURIComponent(kioskId)}/recover-access`, {
      method: 'POST',
      body,
    });
  }

  // ==========================================================================
  // 4. AUDITORIA ADMINISTRATIVA
  // ==========================================================================

  public async getAuditLogs(filters?: {
    adminId?: string;
    targetType?: string;
    targetId?: string;
    limit?: number;
  }): Promise<AdminApiResult<{ logs: AdminAuditLogRecord[] }>> {
    const params = new URLSearchParams();
    if (filters?.adminId?.trim()) params.set('adminId', filters.adminId.trim());
    if (filters?.targetType?.trim()) params.set('targetType', filters.targetType.trim());
    if (filters?.targetId?.trim()) params.set('targetId', filters.targetId.trim());
    if (filters?.limit) params.set('limit', String(filters.limit));

    const qs = params.toString() ? `?${params.toString()}` : '';
    return this.request<{ logs: AdminAuditLogRecord[] }>(`/audit-logs${qs}`, {
      method: 'GET',
    });
  }

  // ==========================================================================
  // 5. COBRANÇA QUINZENAL, INADIMPLÊNCIA, PAGAMENTOS E EXPORTAÇÃO (ETAPA E1)
  // ==========================================================================

  public async getDelinquentKiosks(
    filters?: GetDelinquentKiosksFilters
  ): Promise<AdminApiResult<GetDelinquentKiosksResponse>> {
    const params = new URLSearchParams();
    if (filters?.kioskId?.trim()) params.set('kioskId', filters.kioskId.trim());
    if (filters?.asOfDate?.trim()) params.set('asOfDate', filters.asOfDate.trim());
    if (filters?.suspensionDays !== undefined) {
      params.set('suspensionDays', String(filters.suspensionDays));
    }

    const qs = params.toString() ? `?${params.toString()}` : '';
    return this.request<GetDelinquentKiosksResponse>(`/billing/delinquent-kiosks${qs}`, {
      method: 'GET',
    });
  }

  public async evaluateDelinquency(
    payload?: EvaluateDelinquencyRequest
  ): Promise<AdminApiResult<EvaluateDelinquencyResponse>> {
    return this.request<EvaluateDelinquencyResponse>('/billing/evaluate-delinquency', {
      method: 'POST',
      body: {
        kioskId: payload?.kioskId?.trim() || undefined,
        asOfDate: payload?.asOfDate?.trim() || undefined,
        suspensionDays: payload?.suspensionDays,
        justification: payload?.justification?.trim() || undefined,
        skipStatusRefresh: payload?.skipStatusRefresh,
      },
    });
  }

  public async getKioskBillingCycles(
    kioskId: string,
    filters?: GetKioskBillingCyclesFilters
  ): Promise<AdminApiResult<GetKioskBillingCyclesResponse>> {
    const cleanKioskId = String(kioskId || '').trim();
    if (!cleanKioskId) {
      return {
        success: false,
        statusCode: 400,
        errorMessage: 'ID do quiosque é obrigatório.',
      };
    }

    const params = new URLSearchParams();
    if (filters?.status) params.set('status', filters.status);
    if (filters?.limit !== undefined) params.set('limit', String(filters.limit));

    const qs = params.toString() ? `?${params.toString()}` : '';
    return this.request<GetKioskBillingCyclesResponse>(
      `/kiosks/${encodeURIComponent(cleanKioskId)}/billing/cycles${qs}`,
      { method: 'GET' }
    );
  }

  public async getKioskBillingPayments(
    kioskId: string,
    filters?: GetKioskBillingPaymentsFilters
  ): Promise<AdminApiResult<GetKioskBillingPaymentsResponse>> {
    const cleanKioskId = String(kioskId || '').trim();
    if (!cleanKioskId) {
      return {
        success: false,
        statusCode: 400,
        errorMessage: 'ID do quiosque é obrigatório.',
      };
    }

    const params = new URLSearchParams();
    if (filters?.cycleId?.trim()) params.set('cycleId', filters.cycleId.trim());
    if (filters?.status) params.set('status', filters.status);
    if (filters?.limit !== undefined) params.set('limit', String(filters.limit));

    const qs = params.toString() ? `?${params.toString()}` : '';
    return this.request<GetKioskBillingPaymentsResponse>(
      `/kiosks/${encodeURIComponent(cleanKioskId)}/billing/payments${qs}`,
      { method: 'GET' }
    );
  }

  public async recordKioskBillingPayment(
    kioskId: string,
    payload: RecordKioskBillingPaymentRequest
  ): Promise<AdminApiResult<RecordKioskBillingPaymentResponse>> {
    const cleanKioskId = String(kioskId || '').trim();
    if (!cleanKioskId) {
      return {
        success: false,
        statusCode: 400,
        errorMessage: 'ID do quiosque é obrigatório.',
      };
    }

    return this.request<RecordKioskBillingPaymentResponse>(
      `/kiosks/${encodeURIComponent(cleanKioskId)}/billing/payments`,
      {
        method: 'POST',
        body: {
          cycleId: payload.cycleId.trim(),
          idempotencyKey: payload.idempotencyKey.trim(),
          amount: payload.amount,
          paymentMethod: payload.paymentMethod,
          paymentReference:
            payload.paymentReference === null
              ? null
              : payload.paymentReference?.trim() ?? undefined,
          paidAt: payload.paidAt,
          notes: payload.notes === null ? null : payload.notes?.trim() ?? undefined,
          asOfDate: payload.asOfDate?.trim() || undefined,
          suspensionDays: payload.suspensionDays,
        },
      }
    );
  }

  public async evaluateKioskReactivation(
    kioskId: string,
    payload?: EvaluateKioskReactivationRequest
  ): Promise<AdminApiResult<EvaluateKioskReactivationResponse>> {
    const cleanKioskId = String(kioskId || '').trim();
    if (!cleanKioskId) {
      return {
        success: false,
        statusCode: 400,
        errorMessage: 'ID do quiosque é obrigatório.',
      };
    }

    return this.request<EvaluateKioskReactivationResponse>(
      `/kiosks/${encodeURIComponent(cleanKioskId)}/billing/evaluate-reactivation`,
      {
        method: 'POST',
        body: {
          asOfDate: payload?.asOfDate?.trim() || undefined,
          suspensionDays: payload?.suspensionDays,
          justification: payload?.justification?.trim() || undefined,
        },
      }
    );
  }

  public async exportKioskBillingJson(
    kioskId: string,
    filters?: ExportKioskBillingFilters
  ): Promise<AdminApiResult<ExportKioskBillingJsonResponse>> {
    const cleanKioskId = String(kioskId || '').trim();
    if (!cleanKioskId) {
      return {
        success: false,
        statusCode: 400,
        errorMessage: 'ID do quiosque é obrigatório.',
      };
    }

    const params = new URLSearchParams();
    params.set('format', 'json');
    if (filters?.startDate?.trim()) params.set('startDate', filters.startDate.trim());
    if (filters?.endDate?.trim()) params.set('endDate', filters.endDate.trim());
    if (filters?.limit !== undefined) params.set('limit', String(filters.limit));

    return this.request<ExportKioskBillingJsonResponse>(
      `/kiosks/${encodeURIComponent(cleanKioskId)}/billing/export?${params.toString()}`,
      { method: 'GET' }
    );
  }

  public async exportKioskBillingCsv(
    kioskId: string,
    filters?: ExportKioskBillingFilters
  ): Promise<AdminApiResult<ExportKioskBillingCsvResponse>> {
    const cleanKioskId = String(kioskId || '').trim();
    if (!cleanKioskId) {
      return {
        success: false,
        statusCode: 400,
        errorMessage: 'ID do quiosque é obrigatório.',
      };
    }

    const params = new URLSearchParams();
    params.set('format', 'csv');
    if (filters?.startDate?.trim()) params.set('startDate', filters.startDate.trim());
    if (filters?.endDate?.trim()) params.set('endDate', filters.endDate.trim());
    if (filters?.limit !== undefined) params.set('limit', String(filters.limit));

    return this.request<ExportKioskBillingCsvResponse>(
      `/kiosks/${encodeURIComponent(cleanKioskId)}/billing/export?${params.toString()}`,
      { method: 'GET', responseType: 'text' }
    );
  }

  public async getMonthlyEligibleKiosks(
    filters?: GetMonthlyEligibleKiosksFilters
  ): Promise<AdminApiResult<GetMonthlyEligibleKiosksResponse>> {
    const params = new URLSearchParams();
    if (filters?.kioskId?.trim()) params.set('kioskId', filters.kioskId.trim());
    if (filters?.includeReviewed !== undefined) {
      params.set('includeReviewed', String(filters.includeReviewed));
    }
    if (filters?.asOfMs !== undefined) params.set('asOfMs', String(filters.asOfMs));
    const qs = params.toString() ? `?${params.toString()}` : '';
    return this.request<GetMonthlyEligibleKiosksResponse>(`/billing/monthly-eligible${qs}`, {
      method: 'GET',
    });
  }

  public async reviewKioskMonthlyBillingEligibility(
    kioskId: string,
    payload: ReviewMonthlyBillingEligibilityRequest
  ): Promise<AdminApiResult<ReviewMonthlyBillingEligibilityResponse>> {
    const cleanKioskId = String(kioskId || '').trim();
    if (!cleanKioskId) {
      return {
        success: false,
        statusCode: 400,
        errorMessage: 'ID do quiosque é obrigatório.',
      };
    }
    return this.request<ReviewMonthlyBillingEligibilityResponse>(
      `/kiosks/${encodeURIComponent(cleanKioskId)}/billing/monthly-eligibility`,
      {
        method: 'POST',
        body: {
          decision: payload.decision,
          justification: payload.justification?.trim() || undefined,
          asOfMs: payload.asOfMs,
        },
      }
    );
  }

  public async generateBillingCycles(
    payload?: GenerateBillingCyclesRequest
  ): Promise<AdminApiResult<GenerateBillingCyclesResponse>> {
    return this.request<GenerateBillingCyclesResponse>('/billing/generate-cycles', {
      method: 'POST',
      body: {
        kioskId: payload?.kioskId?.trim() || undefined,
        cycleKey: payload?.cycleKey?.trim() || undefined,
        asOfDate: payload?.asOfDate?.trim() || undefined,
        lookbackMonths: payload?.lookbackMonths,
        refreshExistingStatuses: payload?.refreshExistingStatuses,
        justification: payload?.justification?.trim() || undefined,
      },
    });
  }

  public async getKioskBillingNotices(
    kioskId: string,
    filters?: GetKioskBillingNoticesFilters
  ): Promise<AdminApiResult<GetKioskBillingNoticesResponse>> {
    const cleanKioskId = String(kioskId || '').trim();
    if (!cleanKioskId) {
      return {
        success: false,
        statusCode: 400,
        errorMessage: 'ID do quiosque é obrigatório.',
      };
    }

    const params = new URLSearchParams();
    if (filters?.cycleId?.trim()) params.set('cycleId', filters.cycleId.trim());
    if (filters?.noticeType) params.set('noticeType', filters.noticeType);
    if (filters?.channel) params.set('channel', filters.channel);
    if (filters?.deliveryStatus) params.set('deliveryStatus', filters.deliveryStatus);
    if (filters?.limit !== undefined) params.set('limit', String(filters.limit));

    const qs = params.toString() ? `?${params.toString()}` : '';
    return this.request<GetKioskBillingNoticesResponse>(
      `/kiosks/${encodeURIComponent(cleanKioskId)}/billing/notices${qs}`,
      { method: 'GET' }
    );
  }

  public async evaluateBillingNotices(
    payload?: EvaluateBillingNoticesRequest
  ): Promise<AdminApiResult<EvaluateBillingNoticesResponse>> {
    return this.request<EvaluateBillingNoticesResponse>('/billing/evaluate-notices', {
      method: 'POST',
      body: {
        kioskId: payload?.kioskId?.trim() || undefined,
        cycleId: payload?.cycleId?.trim() || undefined,
        asOfDate: payload?.asOfDate?.trim() || undefined,
        channels: payload?.channels,
        retryFailed: payload?.retryFailed,
        retryUnconfigured: payload?.retryUnconfigured,
        suspensionDays: payload?.suspensionDays,
      },
    });
  }

  // ==========================================================================
  // 6. BLOQUEIO E SUSPENSÃO GLOBAL DE CLIENTES (EXCLUSIVO SUPERADMIN)
  // ==========================================================================

  public async searchCustomers(
    query: string
  ): Promise<AdminApiResult<{ count: number; customers: CustomerSearchResultItem[] }>> {
    const cleanQuery = String(query || '').trim();
    if (!cleanQuery) {
      return {
        success: false,
        statusCode: 400,
        errorMessage: 'Informe um CPF ou telefone para pesquisar.',
      };
    }
    return this.request<{ count: number; customers: CustomerSearchResultItem[] }>(
      `/customers/search?q=${encodeURIComponent(cleanQuery)}`,
      { method: 'GET' }
    );
  }

  public async getCustomerRestrictions(filters?: {
    status?: CustomerRestrictionStatus | 'todos';
    query?: string;
    limit?: number;
  }): Promise<AdminApiResult<{ count: number; restrictions: CustomerRestrictionRecord[] }>> {
    const params = new URLSearchParams();
    if (filters?.status) params.set('status', filters.status);
    if (filters?.query?.trim()) params.set('q', filters.query.trim());
    if (filters?.limit !== undefined) params.set('limit', String(filters.limit));

    const qs = params.toString() ? `?${params.toString()}` : '';
    return this.request<{ count: number; restrictions: CustomerRestrictionRecord[] }>(
      `/customers/restrictions${qs}`,
      { method: 'GET' }
    );
  }

  public async applyCustomerRestrictionAction(payload: {
    action: CustomerRestrictionAction;
    phone?: string | null;
    phoneHash?: string | null;
    phoneMasked?: string | null;
    cpf?: string | null;
    cpfHash?: string | null;
    cpfMasked?: string | null;
    customerName?: string | null;
    justification: string;
  }): Promise<AdminApiResult<ApplyCustomerRestrictionResult>> {
    const body: Record<string, unknown> = {
      action: payload.action,
      justification: payload.justification.trim(),
    };
    if (payload.phone?.trim()) body.phone = payload.phone.trim();
    if (payload.phoneHash?.trim()) body.phoneHash = payload.phoneHash.trim();
    if (payload.phoneMasked?.trim()) body.phoneMasked = payload.phoneMasked.trim();
    if (payload.cpf?.trim()) body.cpf = payload.cpf.trim();
    if (payload.cpfHash?.trim()) body.cpfHash = payload.cpfHash.trim();
    if (payload.cpfMasked?.trim()) body.cpfMasked = payload.cpfMasked.trim();
    if (payload.customerName?.trim()) body.customerName = payload.customerName.trim();

    return this.request<ApplyCustomerRestrictionResult>('/customers/restrictions/action', {
      method: 'POST',
      body,
    });
  }

  public async getCustomerRestrictionAuditLogs(
    limit = 100
  ): Promise<AdminApiResult<{ count: number; logs: AdminAuditLogRecord[] }>> {
    return this.request<{ count: number; logs: AdminAuditLogRecord[] }>(
      `/customers/restrictions/audit?limit=${encodeURIComponent(String(limit))}`,
      { method: 'GET' }
    );
  }

  // ==========================================================================
  // 7. SOLICITAÇÕES DOS QUIOSQUES (EXCLUSIVO SUPERADMIN)
  // ==========================================================================

  public async getKioskRequestsUnreadCount(): Promise<AdminApiResult<{ unreadCount: number }>> {
    return this.request<{ unreadCount: number }>('/kiosk-requests/unread-count', {
      method: 'GET',
    });
  }

  public async getKioskRequests(filters?: {
    status?: import('../utils/kioskSupportRequests').KioskSupportRequestStatus | 'todos';
    kioskId?: string;
    query?: string;
    unreadOnly?: boolean;
    limit?: number;
  }): Promise<
    AdminApiResult<{
      count: number;
      unreadCount: number;
      requests: import('../utils/kioskSupportRequests').KioskSupportRequestRecord[];
    }>
  > {
    const params = new URLSearchParams();
    if (filters?.status) params.set('status', filters.status);
    if (filters?.kioskId?.trim()) params.set('kioskId', filters.kioskId.trim());
    if (filters?.query?.trim()) params.set('q', filters.query.trim());
    if (filters?.unreadOnly) params.set('unreadOnly', 'true');
    if (filters?.limit !== undefined) params.set('limit', String(filters.limit));
    const qs = params.toString() ? `?${params.toString()}` : '';
    return this.request(`/kiosk-requests${qs}`, { method: 'GET' });
  }

  public async getKioskRequestById(
    requestId: string
  ): Promise<
    AdminApiResult<{
      request: import('../utils/kioskSupportRequests').KioskSupportRequestRecord;
    }>
  > {
    return this.request(`/kiosk-requests/${encodeURIComponent(requestId)}`, {
      method: 'GET',
    });
  }

  public async markKioskRequestInReview(
    requestId: string
  ): Promise<
    AdminApiResult<{
      request: import('../utils/kioskSupportRequests').KioskSupportRequestRecord;
      unreadCount: number;
    }>
  > {
    return this.request(`/kiosk-requests/${encodeURIComponent(requestId)}/review`, {
      method: 'POST',
      body: {},
    });
  }

  public async replyKioskRequest(
    requestId: string,
    payload: { message: string; markStatus?: 'respondida' | 'concluida' }
  ): Promise<
    AdminApiResult<{
      request: import('../utils/kioskSupportRequests').KioskSupportRequestRecord;
      unreadCount: number;
    }>
  > {
    return this.request(`/kiosk-requests/${encodeURIComponent(requestId)}/reply`, {
      method: 'POST',
      body: {
        message: payload.message.trim(),
        markStatus: payload.markStatus || 'respondida',
      },
    });
  }

  public async completeKioskRequest(
    requestId: string,
    note?: string
  ): Promise<
    AdminApiResult<{
      request: import('../utils/kioskSupportRequests').KioskSupportRequestRecord;
      unreadCount: number;
    }>
  > {
    return this.request(`/kiosk-requests/${encodeURIComponent(requestId)}/complete`, {
      method: 'POST',
      body: { note: note?.trim() || undefined },
    });
  }

  public async rejectKioskRequest(
    requestId: string,
    reason: string
  ): Promise<
    AdminApiResult<{
      request: import('../utils/kioskSupportRequests').KioskSupportRequestRecord;
      unreadCount: number;
    }>
  > {
    return this.request(`/kiosk-requests/${encodeURIComponent(requestId)}/reject`, {
      method: 'POST',
      body: { reason: reason.trim() },
    });
  }

  public async approveKioskProfileChange(
    requestId: string,
    note?: string
  ): Promise<
    AdminApiResult<{
      message: string;
      request: import('../utils/kioskSupportRequests').KioskSupportRequestRecord;
      kiosk: KioskProfile;
      unreadCount: number;
    }>
  > {
    return this.request(`/kiosk-requests/${encodeURIComponent(requestId)}/approve-change`, {
      method: 'POST',
      body: { note: note?.trim() || undefined },
    });
  }
}

export const adminApiClient = new AdminApiClient();
