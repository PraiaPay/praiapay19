/**
 * PRAIAPAY — Cliente HTTP Oficial para API de Operações Centralizadas (/api/*)
 * 
 * Centraliza a comunicação dos apps Cliente e Quiosque com o backend:
 * - Cardápio e disponibilidade de estoque
 * - Abertura e consulta de comandas com tokens assinados (HMAC-SHA256)
 * - Fila de pedidos com isolamento estrito de cliente e operador
 * - PIN de entrega na areia e conciliação de fechamento
 * 
 * Regras:
 * 1. Tratamento seguro de falhas de rede, timeouts e respostas inválidas.
 * 2. Zero exposição de segredos ou tokens sensíveis nos logs.
 * 3. Utiliza URLs relativas (/api/...) compativel com o proxy Vite e produção.
 */

import {
  KioskProfile,
  MenuItem,
  OrderItemEntry,
  UmbrellaSession,
  ClosedComandaReceipt,
  ZeroConsumptionClosingRecord,
  BillClosingRequest,
  AttendantCallEntry,
  PosPaymentModality,
  PaymentEntryStatus,
  FinancialPeriodPreset,
  KioskPaymentModalityRates,
  FinancialRateHistoryEntry,
  FinancialReportSummary,
  FinancialTransactionEntry,
} from '../data/kiosksData';
import type { VerificationProofToken } from './contactVerification';
import type {
  BillingNoticeChannel,
  BillingNoticeDeliveryStatus,
  BillingNoticeType,
  DailyCashClosingEntry,
  DailyClosingSummaryData,
  KioskBillingNoticeRecord,
} from '../server/storage/IOperationsStorage';

export type {
  BillingNoticeChannel,
  BillingNoticeDeliveryStatus,
  BillingNoticeType,
  DailyCashClosingEntry,
  DailyClosingSummaryData,
  KioskBillingNoticeRecord,
};

export interface ApiResult<T> {
  success: boolean;
  data?: T;
  groupOrders?: OrderItemEntry[];
  errorMessage?: string;
  errorCode?: string;
  openOrdersCount?: number;
  reasonCode?: string;
  statusCode?: number;
  locked?: boolean;
  lockedRemainingSeconds?: number;
  remainingAttempts?: number;
  mustChangePassword?: boolean;
  mustChangePin?: boolean;
}

export interface OperatorSessionMeta {
  kioskId: string;
  operatorId?: string;
  attendantId?: string;
  operatorName: string;
  role: string;
  authType: 'operator_account' | 'attendant_pin';
  mustChangePassword: boolean;
  mustChangePin: boolean;
}

export interface UpdateKioskProfilePayload {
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
}

type SecurityStateListener = (kioskId: string, meta: OperatorSessionMeta | null) => void;

export class OperationsApiClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private operatorTokens = new Map<string, string>();
  private operatorSessionMetas = new Map<string, OperatorSessionMeta>();
  private expiredOperatorKioskIds = new Set<string>();
  private securityListeners = new Set<SecurityStateListener>();
  private comandaTokens = new Map<string, string>();

  constructor(baseUrl = '/api', timeoutMs = 8000) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.timeoutMs = timeoutMs;
  }

  // ==========================================================================
  // GESTÃO DE SESSÕES E TOKENS CRIPTOGRÁFICOS
  // ==========================================================================

  onSecurityStateChange(listener: SecurityStateListener): () => void {
    this.securityListeners.add(listener);
    return () => {
      this.securityListeners.delete(listener);
    };
  }

  private emitSecurityState(kioskId: string, meta: OperatorSessionMeta | null) {
    for (const listener of this.securityListeners) {
      try {
        listener(kioskId, meta);
      } catch {}
    }
  }

  setOperatorSessionMeta(kioskId: string, meta: OperatorSessionMeta) {
    if (!kioskId) return;
    this.operatorSessionMetas.set(kioskId, meta);
    if (typeof window !== 'undefined') {
      try {
        const serialized = JSON.stringify(meta);
        sessionStorage.setItem(`praiapay_op_meta_${kioskId}`, serialized);
        localStorage.setItem(`praiapay_op_meta_${kioskId}`, serialized);
      } catch {}
    }
    this.emitSecurityState(kioskId, meta);
  }

  getOperatorSessionMeta(kioskId: string): OperatorSessionMeta | null {
    if (!kioskId) return null;
    if (this.operatorSessionMetas.has(kioskId)) {
      return this.operatorSessionMetas.get(kioskId)!;
    }
    if (typeof window !== 'undefined') {
      try {
        const raw =
          sessionStorage.getItem(`praiapay_op_meta_${kioskId}`) ||
          localStorage.getItem(`praiapay_op_meta_${kioskId}`);
        if (raw) {
          const parsed = JSON.parse(raw) as OperatorSessionMeta;
          if (parsed && parsed.kioskId === kioskId) {
            this.operatorSessionMetas.set(kioskId, parsed);
            return parsed;
          }
        }
      } catch {}
    }
    return null;
  }

  notifyMandatorySecurityRequirement(
    kioskId: string,
    flags: { mustChangePassword?: boolean; mustChangePin?: boolean }
  ) {
    if (!kioskId) return;
    const existing = this.getOperatorSessionMeta(kioskId);
    const hasToken = Boolean(this.getOperatorToken(kioskId));
    const nextMeta: OperatorSessionMeta = existing
      ? {
          ...existing,
          mustChangePassword:
            flags.mustChangePassword !== undefined ? flags.mustChangePassword : existing.mustChangePassword,
          mustChangePin: flags.mustChangePin !== undefined ? flags.mustChangePin : existing.mustChangePin,
        }
      : {
          kioskId,
          operatorName: 'Operador do Quiosque',
          role: 'proprietario',
          authType: hasToken ? 'operator_account' : 'attendant_pin',
          mustChangePassword: Boolean(flags.mustChangePassword),
          mustChangePin: Boolean(flags.mustChangePin),
        };
    this.setOperatorSessionMeta(kioskId, nextMeta);
  }

  isOperatorSessionExpired(kioskId: string): boolean {
    if (!kioskId) return false;
    return this.expiredOperatorKioskIds.has(kioskId);
  }

  markOperatorSessionExpired(kioskId: string) {
    if (!kioskId) return;
    this.expiredOperatorKioskIds.add(kioskId);
  }

  clearOperatorSessionExpired(kioskId: string) {
    if (!kioskId) return;
    this.expiredOperatorKioskIds.delete(kioskId);
  }

  setOperatorToken(kioskId: string, token: string) {
    if (!kioskId) return;
    this.expiredOperatorKioskIds.delete(kioskId);
    this.operatorTokens.set(kioskId, token);
    if (typeof window !== 'undefined') {
      try {
        sessionStorage.setItem(`praiapay_op_token_${kioskId}`, token);
        localStorage.setItem(`praiapay_op_token_${kioskId}`, token);
      } catch {}
    }
  }

  getOperatorToken(kioskId: string): string | null {
    if (!kioskId) return null;
    if (this.operatorTokens.has(kioskId)) {
      return this.operatorTokens.get(kioskId)!;
    }
    if (typeof window !== 'undefined') {
      try {
        const stored =
          sessionStorage.getItem(`praiapay_op_token_${kioskId}`) ||
          localStorage.getItem(`praiapay_op_token_${kioskId}`);
        if (stored) {
          this.operatorTokens.set(kioskId, stored);
          return stored;
        }
      } catch {}
    }
    return null;
  }

  clearOperatorToken(kioskId: string, options?: { expired?: boolean }) {
    if (!kioskId) return;
    if (options?.expired === true) {
      this.expiredOperatorKioskIds.add(kioskId);
    } else if (options?.expired === false) {
      this.expiredOperatorKioskIds.delete(kioskId);
    }
    this.operatorTokens.delete(kioskId);
    this.operatorSessionMetas.delete(kioskId);
    if (typeof window !== 'undefined') {
      try {
        sessionStorage.removeItem(`praiapay_op_token_${kioskId}`);
        localStorage.removeItem(`praiapay_op_token_${kioskId}`);
        sessionStorage.removeItem(`praiapay_op_meta_${kioskId}`);
        localStorage.removeItem(`praiapay_op_meta_${kioskId}`);
      } catch {}
    }
    this.emitSecurityState(kioskId, null);
  }

  setComandaToken(kioskId: string, umbrellaNumber: number, token: string) {
    const key = `${kioskId}:${umbrellaNumber}`;
    this.comandaTokens.set(key, token);
    if (typeof window !== 'undefined') {
      try {
        sessionStorage.setItem(`praiapay_comanda_token_${key}`, token);
        localStorage.setItem(`praiapay_comanda_token_${key}`, token);
        sessionStorage.setItem('praiapay_active_comanda_key', key);
        localStorage.setItem('praiapay_active_comanda_key', key);
      } catch {}
    }
  }

  getComandaToken(kioskId: string, umbrellaNumber: number): string | null {
    const key = `${kioskId}:${umbrellaNumber}`;
    if (this.comandaTokens.has(key)) {
      return this.comandaTokens.get(key)!;
    }
    if (typeof window !== 'undefined') {
      try {
        const stored =
          sessionStorage.getItem(`praiapay_comanda_token_${key}`) ||
          localStorage.getItem(`praiapay_comanda_token_${key}`);
        if (stored) {
          this.comandaTokens.set(key, stored);
          return stored;
        }
      } catch {}
    }
    return null;
  }

  clearComandaToken(kioskId: string, umbrellaNumber?: number) {
    if (umbrellaNumber !== undefined) {
      const key = `${kioskId}:${umbrellaNumber}`;
      this.comandaTokens.delete(key);
      if (typeof window !== 'undefined') {
        try {
          sessionStorage.removeItem(`praiapay_comanda_token_${key}`);
          localStorage.removeItem(`praiapay_comanda_token_${key}`);
          if (sessionStorage.getItem('praiapay_active_comanda_key') === key) {
            sessionStorage.removeItem('praiapay_active_comanda_key');
          }
          if (localStorage.getItem('praiapay_active_comanda_key') === key) {
            localStorage.removeItem('praiapay_active_comanda_key');
          }
        } catch {}
      }
    } else {
      for (const k of Array.from(this.comandaTokens.keys())) {
        if (k.startsWith(`${kioskId}:`)) {
          this.comandaTokens.delete(k);
        }
      }
      if (typeof window !== 'undefined') {
        try {
          for (let i = localStorage.length - 1; i >= 0; i--) {
            const key = localStorage.key(i);
            if (key && key.startsWith(`praiapay_comanda_token_${kioskId}:`)) {
              localStorage.removeItem(key);
            }
          }
          for (let i = sessionStorage.length - 1; i >= 0; i--) {
            const key = sessionStorage.key(i);
            if (key && key.startsWith(`praiapay_comanda_token_${kioskId}:`)) {
              sessionStorage.removeItem(key);
            }
          }
          const activeKey = localStorage.getItem('praiapay_active_comanda_key');
          if (activeKey && activeKey.startsWith(`${kioskId}:`)) {
            localStorage.removeItem('praiapay_active_comanda_key');
            sessionStorage.removeItem('praiapay_active_comanda_key');
          }
        } catch {}
      }
    }
  }

  private getActiveComandaTokenEntry(
    kioskId?: string,
    umbrellaNumber?: number
  ): { key: string; token: string } | null {
    if (kioskId && umbrellaNumber) {
      const token = this.getComandaToken(kioskId, umbrellaNumber);
      return token ? { key: `${kioskId}:${umbrellaNumber}`, token } : null;
    }
    if (typeof window !== 'undefined') {
      try {
        const activeKey =
          sessionStorage.getItem('praiapay_active_comanda_key') ||
          localStorage.getItem('praiapay_active_comanda_key');
        if (activeKey) {
          const parts = activeKey.split(':');
          if (parts.length === 2) {
            const token = this.getComandaToken(parts[0], Number(parts[1]));
            if (token) return { key: activeKey, token };
          }
        }
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key && key.startsWith('praiapay_comanda_token_')) {
            const token = localStorage.getItem(key);
            if (token) {
              return { key: key.slice('praiapay_comanda_token_'.length), token };
            }
          }
        }
        for (let i = 0; i < sessionStorage.length; i++) {
          const key = sessionStorage.key(i);
          if (key && key.startsWith('praiapay_comanda_token_')) {
            const token = sessionStorage.getItem(key);
            if (token) {
              return { key: key.slice('praiapay_comanda_token_'.length), token };
            }
          }
        }
      } catch {}
    }
    return null;
  }

  getActiveComandaToken(kioskId?: string, umbrellaNumber?: number): string | null {
    return this.getActiveComandaTokenEntry(kioskId, umbrellaNumber)?.token || null;
  }

  /**
   * Autentica o operador com credenciais válidas e armazena o token assinado
   */
  async loginOperator(credentials: {
    username: string;
    password: string;
    kioskId?: string;
  }): Promise<
    ApiResult<{
      operatorToken: string;
      kioskId: string;
      kioskName?: string;
      operatorId?: string;
      role: string;
      operatorName: string;
      mustChangePassword: boolean;
      mustChangePin: boolean;
    }>
  > {
    const res = await this.request<{
      success: boolean;
      operatorToken: string;
      kioskId: string;
      kioskName?: string;
      operatorId?: string;
      role: string;
      operatorName: string;
      mustChangePassword?: boolean;
      mustChangePin?: boolean;
    }>('/auth/operator/session', {
      method: 'POST',
      body: JSON.stringify(credentials),
    });
    if (res.success && res.data?.operatorToken) {
      const mustChangePassword = Boolean(res.data.mustChangePassword);
      const mustChangePin = Boolean(res.data.mustChangePin);
      this.setOperatorToken(res.data.kioskId, res.data.operatorToken);
      this.setOperatorSessionMeta(res.data.kioskId, {
        kioskId: res.data.kioskId,
        operatorId: res.data.operatorId,
        operatorName: res.data.operatorName,
        role: res.data.role,
        authType: 'operator_account',
        mustChangePassword,
        mustChangePin,
      });
      return {
        success: true,
        mustChangePassword,
        mustChangePin,
        data: {
          operatorToken: res.data.operatorToken,
          kioskId: res.data.kioskId,
          kioskName: res.data.kioskName,
          operatorId: res.data.operatorId,
          role: res.data.role,
          operatorName: res.data.operatorName,
          mustChangePassword,
          mustChangePin,
        },
      };
    }
    return {
      success: false,
      errorMessage: res.errorMessage || 'Falha ao autenticar operador.',
      statusCode: res.statusCode,
      locked: res.locked,
      mustChangePassword: res.mustChangePassword,
      mustChangePin: res.mustChangePin,
    };
  }

  /**
   * Troca a senha da conta de operador (operator_accounts) e substitui imediatamente o operatorToken local
   */
  async changeOperatorPassword(params: {
    kioskId: string;
    currentPassword: string;
    newPassword: string;
  }): Promise<
    ApiResult<{
      operatorToken: string;
      kioskId: string;
      operatorId?: string;
      operatorName: string;
      role: string;
      mustChangePassword: false;
      mustChangePin?: boolean;
    }>
  > {
    const token = this.getOperatorToken(params.kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Sessão do operador não encontrada. Faça login novamente.',
      };
    }

    const res = await this.request<{
      success: boolean;
      operatorToken: string;
      kioskId: string;
      operatorId?: string;
      operatorName: string;
      role: string;
      mustChangePassword: false;
      mustChangePin?: boolean;
    }>('/auth/operator/change-password', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        currentPassword: params.currentPassword,
        newPassword: params.newPassword,
      }),
    });

    if (!res.success || !res.data?.operatorToken) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Não foi possível alterar a senha.',
        statusCode: res.statusCode,
        locked: res.locked,
        mustChangePassword: res.mustChangePassword,
        mustChangePin: res.mustChangePin,
      };
    }

    const targetKioskId = res.data.kioskId || params.kioskId;
    this.setOperatorToken(targetKioskId, res.data.operatorToken);
    const existingMeta = this.getOperatorSessionMeta(targetKioskId);
    const mustChangePin =
      res.data.mustChangePin !== undefined
        ? Boolean(res.data.mustChangePin)
        : Boolean(existingMeta?.mustChangePin);
    this.setOperatorSessionMeta(targetKioskId, {
      kioskId: targetKioskId,
      operatorId: res.data.operatorId || existingMeta?.operatorId,
      operatorName: res.data.operatorName || existingMeta?.operatorName || 'Proprietário',
      role: res.data.role || existingMeta?.role || 'proprietario',
      authType: 'operator_account',
      mustChangePassword: false,
      mustChangePin,
    });

    return {
      success: true,
      mustChangePassword: false,
      mustChangePin,
      data: {
        operatorToken: res.data.operatorToken,
        kioskId: targetKioskId,
        operatorId: res.data.operatorId,
        operatorName: res.data.operatorName,
        role: res.data.role,
        mustChangePassword: false,
        mustChangePin,
      },
    };
  }

  /**
   * Obtém a sessão de operador do quiosque utilizando token armazenado ou bootstrap com PIN
   */
  async bootstrapOperatorSession(
    kioskId: string,
    managerPin?: string,
    deviceId?: string
  ): Promise<ApiResult<{ operatorToken: string }>> {
    if (!kioskId) {
      return { success: false, errorMessage: 'ID do quiosque é obrigatório.' };
    }
    const existing = this.getOperatorToken(kioskId);
    if (existing) {
      return { success: true, data: { operatorToken: existing } };
    }

    if (managerPin && managerPin.trim()) {
      const devId =
        deviceId ||
        (typeof window !== 'undefined'
          ? localStorage.getItem('praiapay_device_id')
          : undefined) ||
        'dev_operator_default';
      const loginRes = await this.loginAttendantPin(kioskId, managerPin.trim(), devId);
      if (loginRes.success && loginRes.data?.operatorToken) {
        return { success: true, data: { operatorToken: loginRes.data.operatorToken } };
      }
    }

    return {
      success: false,
      errorMessage: 'Sessão de operador necessária. Realize o login com o PIN da gerência ou proprietário.',
    };
  }

  /**
   * Helper privado para obter token existente ou inicializar sessão válida
   */
  private async getOrBootstrapOperatorToken(kioskId: string): Promise<string | null> {
    let token = this.getOperatorToken(kioskId);
    if (!token) {
      const boot = await this.bootstrapOperatorSession(kioskId);
      if (boot.success && boot.data?.operatorToken) {
        token = boot.data.operatorToken;
      }
    }
    return token;
  }

  /**
   * Executa requisição HTTP segura com timeout e tratamento de erros
   */
  private async request<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<ApiResult<T>> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(options.headers as Record<string, string>),
    };

    try {
      const url = `${this.baseUrl}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;
      const response = await fetch(url, {
        ...options,
        headers,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      let json: any = null;
      try {
        json = await response.json();
      } catch {
        json = null;
      }

      if (!response.ok) {
        const authHeader = headers['Authorization'] || headers['authorization'] || '';
        if (authHeader.startsWith('Bearer ')) {
          const sentToken = authHeader.slice(7).trim();
          for (const [kId, storedTok] of this.operatorTokens.entries()) {
            if (storedTok === sentToken) {
              if (response.status === 403 && json?.mustChangePassword) {
                this.notifyMandatorySecurityRequirement(kId, { mustChangePassword: true });
              } else if (response.status === 403 && json?.mustChangePin) {
                this.notifyMandatorySecurityRequirement(kId, { mustChangePin: true });
              } else if (
                response.status === 401 &&
                endpoint !== '/auth/operator/session' &&
                !endpoint.endsWith('/pin-login') &&
                !endpoint.endsWith('/attendants/logout')
              ) {
                this.clearOperatorToken(kId, { expired: true });
              }
              break;
            }
          }
        }

        const errorMsg =
          json?.errorMessage ||
          json?.message ||
          `Erro HTTP ${response.status}: ${response.statusText}`;
        return {
          success: false,
          errorMessage: errorMsg,
          errorCode: typeof json?.errorCode === 'string' ? json.errorCode : undefined,
          openOrdersCount: typeof json?.openOrdersCount === 'number' ? json.openOrdersCount : undefined,
          reasonCode: typeof json?.reasonCode === 'string' ? json.reasonCode : undefined,
          statusCode: response.status,
          locked: Boolean(json?.locked),
          lockedRemainingSeconds: json?.lockedRemainingSeconds,
          remainingAttempts: json?.remainingAttempts,
          mustChangePassword: Boolean(json?.mustChangePassword),
          mustChangePin: Boolean(json?.mustChangePin),
        };
      }

      return {
        success: true,
        data: json as T,
        statusCode: response.status,
      };
    } catch (err: unknown) {
      clearTimeout(timeoutId);
      if (err instanceof Error) {
        if (err.name === 'AbortError') {
          return {
            success: false,
            errorMessage: 'Tempo limite esgotado ao contatar o servidor.',
            statusCode: 408,
          };
        }
        return {
          success: false,
          errorMessage: `Falha de conexão com o servidor: ${err.message}`,
          statusCode: 0,
        };
      }
      return {
        success: false,
        errorMessage: 'Erro desconhecido na comunicação com o servidor.',
        statusCode: 0,
      };
    }
  }

  // ==========================================================================
  // QUIOSQUES E CARDÁPIOS
  // ==========================================================================

  async getKiosks(): Promise<ApiResult<KioskProfile[]>> {
    const res = await this.request<{ success: boolean; kiosks: KioskProfile[] }>('/kiosks');
    if (!res.success || !res.data?.kiosks) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao buscar quiosques.',
      };
    }
    return { success: true, data: res.data.kiosks };
  }

  async validateQrToken(token: string): Promise<
    ApiResult<{
      valid: true;
      protocolVersion: number;
      kiosk: {
        id: string;
        code: string;
        name: string;
        beach: string;
        city: string;
        state: string;
        region: string;
        totalUmbrellas: number;
      };
      umbrella: {
        umbrellaId: string;
        umbrellaNumber: number;
        qrVersion: number;
        qrActive: true;
        status: 'Livre' | 'Ocupado';
      };
    }>
  > {
    const res = await this.request<{
      success: boolean;
      valid: boolean;
      protocolVersion?: number;
      reasonCode?: string;
      errorMessage?: string;
      kiosk?: {
        id: string;
        code: string;
        name: string;
        beach: string;
        city: string;
        state: string;
        region: string;
        totalUmbrellas: number;
      };
      umbrella?: {
        umbrellaId: string;
        umbrellaNumber: number;
        qrVersion: number;
        qrActive: true;
        status: 'Livre' | 'Ocupado';
      };
    }>('/qr/validate', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });

    if (!res.success || !res.data?.valid || !res.data?.kiosk || !res.data?.umbrella) {
      return {
        success: false,
        statusCode: res.statusCode,
        reasonCode: res.reasonCode || res.data?.reasonCode,
        errorMessage: res.errorMessage || res.data?.errorMessage || 'QR Code inválido.',
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      data: {
        valid: true,
        protocolVersion: res.data.protocolVersion ?? 1,
        kiosk: res.data.kiosk,
        umbrella: res.data.umbrella,
      },
    };
  }

  async submitOnboardingRequest(params: {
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
    phoneVerificationProof?: VerificationProofToken;
    emailVerificationProof?: VerificationProofToken;
  }): Promise<ApiResult<{ protocol: string; message: string }>> {
    const res = await this.request<{ success: boolean; protocol: string; message: string }>(
      '/admin/onboarding/request',
      {
        method: 'POST',
        body: JSON.stringify({
          ...params,
          origin: 'pre_cadastro',
        }),
      }
    );
    if (!res.success || !res.data?.protocol) {
      return {
        success: false,
        statusCode: res.statusCode,
        errorMessage: res.errorMessage || 'Falha ao enviar solicitação de cadastro.',
      };
    }
    return {
      success: true,
      statusCode: res.statusCode,
      data: {
        protocol: res.data.protocol,
        message: res.data.message,
      },
    };
  }

  async createKiosk(kiosk: KioskProfile): Promise<ApiResult<KioskProfile>> {
    const res = await this.request<{ success: boolean; kiosk: KioskProfile }>('/kiosks', {
      method: 'POST',
      body: JSON.stringify(kiosk),
    });
    if (!res.success || !res.data?.kiosk) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao registrar quiosque.',
      };
    }
    return { success: true, data: res.data.kiosk };
  }

  async getKiosk(kioskId: string): Promise<ApiResult<KioskProfile>> {
    const opToken = this.getOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (opToken) headers['Authorization'] = `Bearer ${opToken}`;

    const res = await this.request<{
      success: boolean;
      kiosk: KioskProfile;
      mustChangePassword?: boolean;
      mustChangePin?: boolean;
    }>(
      `/kiosks/${encodeURIComponent(kioskId)}`,
      { headers }
    );
    if (!res.success || !res.data?.kiosk) {
      if (opToken && res.statusCode === 403 && res.mustChangePassword) {
        this.notifyMandatorySecurityRequirement(kioskId, { mustChangePassword: true });
      } else if (opToken && res.statusCode === 403 && res.mustChangePin) {
        this.notifyMandatorySecurityRequirement(kioskId, { mustChangePin: true });
      }
      return {
        success: false,
        errorMessage: res.errorMessage || 'Quiosque não encontrado.',
        errorCode: res.errorCode,
        statusCode: res.statusCode,
        mustChangePassword: res.mustChangePassword,
        mustChangePin: res.mustChangePin,
      };
    }
    const pendingPin = Boolean(res.data.mustChangePin);
    if (opToken && Array.isArray(res.data.kiosk.umbrellas)) {
      const existingMeta = this.getOperatorSessionMeta(kioskId);
      if (pendingPin || existingMeta?.mustChangePin || !existingMeta) {
        this.notifyMandatorySecurityRequirement(kioskId, {
          mustChangePassword: false,
          mustChangePin: pendingPin,
        });
      }
    }
    return {
      success: true,
      data: res.data.kiosk,
      statusCode: res.statusCode,
      mustChangePin: pendingPin,
    };
  }

  async getMenu(kioskId: string): Promise<ApiResult<MenuItem[]>> {
    const res = await this.request<{ success: boolean; menu: MenuItem[] }>(
      `/kiosks/${encodeURIComponent(kioskId)}/menu`
    );
    if (!res.success || !res.data?.menu) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao buscar cardápio.',
      };
    }
    return { success: true, data: res.data.menu };
  }

  async updateMenuItemStock(
    kioskId: string,
    itemId: string,
    inStock: boolean,
    stockQuantity?: number
  ): Promise<ApiResult<{ message: string }>> {
    let opToken = this.getOperatorToken(kioskId);
    if (!opToken) {
      const boot = await this.bootstrapOperatorSession(kioskId);
      if (boot.success && boot.data?.operatorToken) opToken = boot.data.operatorToken;
    }

    const headers: Record<string, string> = {};
    if (opToken) headers['Authorization'] = `Bearer ${opToken}`;

    return this.request<{ message: string }>(
      `/kiosks/${encodeURIComponent(kioskId)}/menu/${encodeURIComponent(itemId)}/stock`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ inStock, stockQuantity }),
      }
    );
  }

  async addMenuItem(
    kioskId: string,
    item: {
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
  ): Promise<ApiResult<MenuItem>> {
    let opToken = this.getOperatorToken(kioskId);
    if (!opToken) {
      const boot = await this.bootstrapOperatorSession(kioskId);
      if (boot.success && boot.data?.operatorToken) opToken = boot.data.operatorToken;
    }

    const headers: Record<string, string> = {};
    if (opToken) headers['Authorization'] = `Bearer ${opToken}`;

    const res = await this.request<{ success: boolean; item: MenuItem }>(
      `/kiosks/${encodeURIComponent(kioskId)}/menu`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(item),
      }
    );
    if (!res.success || !res.data?.item) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao cadastrar produto.',
        reasonCode: res.reasonCode,
        statusCode: res.statusCode,
        locked: res.locked,
        mustChangePassword: res.mustChangePassword,
        mustChangePin: res.mustChangePin,
      };
    }
    return { success: true, data: res.data.item, statusCode: res.statusCode };
  }

  async updateMenuItem(
    kioskId: string,
    itemId: string,
    updates: Partial<MenuItem>,
    managerPin?: string
  ): Promise<ApiResult<MenuItem>> {
    let opToken = this.getOperatorToken(kioskId);
    if (!opToken) {
      const boot = await this.bootstrapOperatorSession(kioskId);
      if (boot.success && boot.data?.operatorToken) opToken = boot.data.operatorToken;
    }

    const headers: Record<string, string> = {};
    if (opToken) headers['Authorization'] = `Bearer ${opToken}`;
    if (managerPin) headers['x-manager-pin'] = managerPin;

    const payload = managerPin ? { ...updates, managerPin } : updates;

    const res = await this.request<{ success: boolean; item: MenuItem }>(
      `/kiosks/${encodeURIComponent(kioskId)}/menu/${encodeURIComponent(itemId)}`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify(payload),
      }
    );
    if (!res.success || !res.data?.item) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao atualizar produto.',
        statusCode: res.statusCode,
        locked: res.locked,
        lockedRemainingSeconds: res.lockedRemainingSeconds,
        remainingAttempts: res.remainingAttempts,
      };
    }
    return { success: true, data: res.data.item };
  }

  async deleteMenuItem(
    kioskId: string,
    itemId: string,
    managerPin?: string
  ): Promise<ApiResult<{ success: boolean; message: string }>> {
    let opToken = this.getOperatorToken(kioskId);
    if (!opToken) {
      const boot = await this.bootstrapOperatorSession(kioskId);
      if (boot.success && boot.data?.operatorToken) opToken = boot.data.operatorToken;
    }

    const headers: Record<string, string> = {};
    if (opToken) headers['Authorization'] = `Bearer ${opToken}`;
    if (managerPin) headers['x-manager-pin'] = managerPin;

    const res = await this.request<{ success: boolean; message: string }>(
      `/kiosks/${encodeURIComponent(kioskId)}/menu/${encodeURIComponent(itemId)}`,
      {
        method: 'DELETE',
        headers,
        body: managerPin ? JSON.stringify({ managerPin }) : undefined,
      }
    );
    if (!res.success) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao excluir produto.',
        statusCode: res.statusCode,
        locked: res.locked,
        lockedRemainingSeconds: res.lockedRemainingSeconds,
        remainingAttempts: res.remainingAttempts,
      };
    }
    return { success: true, data: res.data };
  }

  async uploadProductImage(
    kioskId: string,
    imageData: string,
    mimeType?: string
  ): Promise<ApiResult<{ imageUrl: string; imageId: string }>> {
    let opToken = this.getOperatorToken(kioskId);
    if (!opToken) {
      const boot = await this.bootstrapOperatorSession(kioskId);
      if (boot.success && boot.data?.operatorToken) opToken = boot.data.operatorToken;
    }

    const headers: Record<string, string> = {};
    if (opToken) headers['Authorization'] = `Bearer ${opToken}`;

    return this.request<{ success: boolean; imageUrl: string; imageId: string }>(
      `/kiosks/${encodeURIComponent(kioskId)}/menu/upload-image`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ imageData, mimeType }),
      }
    );
  }

  // ==========================================================================
  // GUARDA-SÓIS E COMANDAS
  // ==========================================================================

  async getUmbrellas(kioskId: string): Promise<ApiResult<UmbrellaSession[]>> {
    let opToken = this.getOperatorToken(kioskId);
    if (!opToken) {
      const boot = await this.bootstrapOperatorSession(kioskId);
      if (boot.success && boot.data?.operatorToken) opToken = boot.data.operatorToken;
    }

    const headers: Record<string, string> = {};
    if (opToken) headers['Authorization'] = `Bearer ${opToken}`;

    const res = await this.request<{ success: boolean; umbrellas: UmbrellaSession[] }>(
      `/kiosks/${encodeURIComponent(kioskId)}/umbrellas`,
      { headers }
    );
    if (!res.success || !res.data?.umbrellas) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao buscar guarda-sóis.',
        reasonCode: res.reasonCode,
        statusCode: res.statusCode,
        mustChangePassword: res.mustChangePassword,
        mustChangePin: res.mustChangePin,
      };
    }
    return { success: true, data: res.data.umbrellas, statusCode: res.statusCode };
  }

  async getUmbrellaAvailability(
    kioskId: string
  ): Promise<ApiResult<{ kioskId: string; totalUmbrellas: number; availability: Array<{ umbrellaNumber: number; status: 'Livre' | 'Ocupado' }> }>> {
    const res = await this.request<{
      success: boolean;
      kioskId: string;
      totalUmbrellas: number;
      availability: Array<{ umbrellaNumber: number; status: 'Livre' | 'Ocupado' }>;
    }>(`/kiosks/${encodeURIComponent(kioskId)}/umbrellas/availability`);

    if (!res.success || !res.data) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao consultar disponibilidade de guarda-sóis.',
        statusCode: res.statusCode,
      };
    }
    return { success: true, data: res.data };
  }

  async getUmbrella(
    kioskId: string,
    umbrellaNumber: number
  ): Promise<ApiResult<UmbrellaSession>> {
    const token = this.getOperatorToken(kioskId) || this.getComandaToken(kioskId, umbrellaNumber);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; umbrella: UmbrellaSession }>(
      `/kiosks/${encodeURIComponent(kioskId)}/umbrellas/${umbrellaNumber}`,
      { headers }
    );
    if (!res.success || !res.data?.umbrella) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Guarda-sol não encontrado.',
        statusCode: res.statusCode,
      };
    }
    return { success: true, data: res.data.umbrella };
  }

  async checkinComanda(data: {
    kioskId: string;
    umbrellaNumber: number;
    qrToken?: string;
    customerName: string;
    customerPhone: string;
    securityCode?: string;
    peopleCount?: number;
    limitMode?: 'total' | 'per_person';
    spendingLimit?: number;
    customerPhoneProof?: any;
    customerEmail?: string;
    customerEmailProof?: any;
    registeredDeviceId?: string;
    registeredDeviceLabel?: string;
  }): Promise<ApiResult<UmbrellaSession & { resumed?: boolean }>> {
    const headers: Record<string, string> = {};
    if (data.registeredDeviceId) {
      headers['X-Device-Id'] = data.registeredDeviceId;
    }
    const existingSameUmbrellaToken = this.getComandaToken(data.kioskId, data.umbrellaNumber);
    if (existingSameUmbrellaToken) {
      headers['Authorization'] = `Bearer ${existingSameUmbrellaToken}`;
    }

    const res = await this.request<{
      success: boolean;
      resumed?: boolean;
      umbrella: UmbrellaSession;
      comandaToken?: string;
    }>(
      '/comandas/checkin',
      {
        method: 'POST',
        headers,
        body: JSON.stringify(data),
      }
    );
    if (!res.success || !res.data?.umbrella) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao abrir comanda.',
        reasonCode: res.reasonCode,
        statusCode: res.statusCode,
      };
    }

    if (res.data.comandaToken) {
      this.setComandaToken(data.kioskId, res.data.umbrella.umbrellaNumber || data.umbrellaNumber, res.data.comandaToken);
    }

    return {
      success: true,
      data: {
        ...res.data.umbrella,
        ...(res.data.resumed ? { resumed: true } : {}),
      },
    };
  }

  /**
   * Consulta a comanda ativa associada exclusivamente ao dispositivo do cliente
   */
  async getMyActiveComanda(
    deviceId: string,
    kioskId?: string,
    umbrellaNumber?: number
  ): Promise<
    ApiResult<{
      kioskId: string;
      umbrella: UmbrellaSession | null;
      attendantCall?: AttendantCallEntry | null;
      closedReceipt?: ClosedComandaReceipt | null;
      transferredFromUmbrellaNumber?: number;
    } | null>
  > {
    const tokenEntry = this.getActiveComandaTokenEntry(kioskId, umbrellaNumber);
    const token = tokenEntry?.token || null;

    const clearStaleToken = () => {
      if (!tokenEntry?.key) return;
      const sepIdx = tokenEntry.key.lastIndexOf(':');
      if (sepIdx <= 0) return;
      const staleKioskId = tokenEntry.key.slice(0, sepIdx);
      const staleUmbrellaNum = Number(tokenEntry.key.slice(sepIdx + 1));
      if (staleKioskId && Number.isFinite(staleUmbrellaNum)) {
        this.clearComandaToken(staleKioskId, staleUmbrellaNum);
      }
    };

    const headers: Record<string, string> = {};
    if (deviceId) headers['X-Device-Id'] = deviceId;
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const res = await this.request<{
      success: boolean;
      comandaToken?: string;
      activeComanda?: {
        kioskId: string;
        umbrella: UmbrellaSession;
        attendantCall?: AttendantCallEntry | null;
        transferredFromUmbrellaNumber?: number;
      } | null;
      closedReceipt?: ClosedComandaReceipt | null;
    }>(`/comandas/my-active`, {
      headers,
    });

    if (res.statusCode === 401 || res.statusCode === 403) {
      clearStaleToken();
      return {
        success: true,
        data: null,
      };
    }

    if (!res.success) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao consultar comanda ativa.',
      };
    }

    if (res.data?.activeComanda) {
      const activeKioskId = res.data.activeComanda.kioskId;
      const activeUmbrella = res.data.activeComanda.umbrella;
      const transferredFrom = res.data.activeComanda.transferredFromUmbrellaNumber;

      if (res.data.comandaToken && activeKioskId && activeUmbrella?.umbrellaNumber) {
        if (transferredFrom && transferredFrom !== activeUmbrella.umbrellaNumber) {
          this.clearComandaToken(activeKioskId, transferredFrom);
        }
        this.setComandaToken(activeKioskId, activeUmbrella.umbrellaNumber, res.data.comandaToken);
      }

      return {
        success: true,
        data: {
          kioskId: activeKioskId,
          umbrella: activeUmbrella,
          attendantCall: res.data.activeComanda.attendantCall || null,
          closedReceipt: res.data.closedReceipt || null,
          ...(transferredFrom ? { transferredFromUmbrellaNumber: transferredFrom } : {}),
        },
      };
    }

    if (res.data?.closedReceipt) {
      return {
        success: true,
        data: {
          kioskId: res.data.closedReceipt.kioskId,
          umbrella: null,
          closedReceipt: res.data.closedReceipt,
        },
      };
    }

    clearStaleToken();
    return {
      success: true,
      data: null,
    };
  }

  /**
   * Consulta o extrato da conta encerrada e paga mais recente (somente leitura para o cliente proprietário)
   */
  async getLatestClosedReceipt(
    kioskId?: string,
    umbrellaNumber?: number
  ): Promise<ApiResult<ClosedComandaReceipt | null>> {
    const token = this.getActiveComandaToken(kioskId, umbrellaNumber);
    const headers: Record<string, string> = {};
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const res = await this.request<{
      success: boolean;
      receipt?: ClosedComandaReceipt;
    }>('/comandas/receipt/latest', { headers });

    if (res.statusCode === 404 || res.statusCode === 401 || res.statusCode === 403) {
      return { success: true, data: null };
    }

    if (!res.success) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao consultar extrato da conta encerrada.',
      };
    }

    return {
      success: true,
      data: res.data?.receipt || null,
    };
  }

  // ==========================================================================
  // FILA CENTRAL DE PEDIDOS
  // ==========================================================================


  async getOrders(
    kioskId: string,
    options?: { since?: number; umbrellaNumber?: number }
  ): Promise<ApiResult<{ orders: OrderItemEntry[]; serverTime: number }>> {
    const params = new URLSearchParams();
    params.set('kioskId', kioskId);
    if (options?.since) params.set('since', String(options.since));
    if (options?.umbrellaNumber) params.set('umbrellaNumber', String(options.umbrellaNumber));

    let token: string | null = null;

    if (options?.umbrellaNumber) {
      // Consulta originada do cliente/guarda-sol: EXIGE comandaToken legítimo deste guarda-sol
      token = this.getComandaToken(kioskId, options.umbrellaNumber);
      if (!token) {
        return {
          success: false,
          errorMessage: 'Sessão de comanda não autenticada para este guarda-sol.',
          statusCode: 401,
        };
      }
    } else {
      // Consulta originada do quiosque/operador (geral de pedidos do quiosque)
      token = this.getOperatorToken(kioskId);
      if (!token) {
        const boot = await this.bootstrapOperatorSession(kioskId);
        if (boot.success && boot.data?.operatorToken) token = boot.data.operatorToken;
      }
    }

    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{
      success: boolean;
      orders: OrderItemEntry[];
      serverTime: number;
    }>(`/orders?${params.toString()}`, { headers });

    if (!res.success || !res.data?.orders) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao consultar pedidos.',
      };
    }
    return {
      success: true,
      data: { orders: res.data.orders, serverTime: res.data.serverTime || Date.now() },
    };
  }

  async placeOrder(data: {
    kioskId: string;
    umbrellaNumber: number;
    menuItemId: string;
    quantity: number;
    notes?: string;
    orderedVia: 'Voz' | 'Teclado';
    clientRequestId?: string;
  }): Promise<ApiResult<{ order: OrderItemEntry; comandaSecurityCode?: string; isDuplicate: boolean }>> {
    const token = this.getComandaToken(data.kioskId, data.umbrellaNumber) ||
                  this.getOperatorToken(data.kioskId);

    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{
      success: boolean;
      order: OrderItemEntry;
      comandaSecurityCode?: string;
      isDuplicate: boolean;
    }>('/orders', {
      method: 'POST',
      headers,
      body: JSON.stringify(data),
    });

    if (!res.success || !res.data?.order) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao registrar pedido.',
        statusCode: res.statusCode,
      };
    }

    return {
      success: true,
      data: {
        order: res.data.order,
        comandaSecurityCode: res.data.comandaSecurityCode,
        isDuplicate: res.data.isDuplicate,
      },
    };
  }

  async placeOrderBatch(data: {
    kioskId: string;
    umbrellaNumber: number;
    items: Array<{
      menuItemId: string;
      quantity: number;
      notes?: string;
      clientRequestId?: string;
    }>;
    orderedVia: 'Voz' | 'Teclado';
    clientRequestId?: string;
  }): Promise<ApiResult<{ orderGroupId: string; orders: OrderItemEntry[]; deliveryPin?: string; comandaSecurityCode?: string; isDuplicate: boolean }>> {
    const token = this.getComandaToken(data.kioskId, data.umbrellaNumber) ||
                  this.getOperatorToken(data.kioskId);

    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{
      success: boolean;
      orderGroupId: string;
      orders: OrderItemEntry[];
      deliveryPin?: string;
      comandaSecurityCode?: string;
      isDuplicate: boolean;
    }>('/orders/batch', {
      method: 'POST',
      headers,
      body: JSON.stringify(data),
    });

    if (!res.success || !res.data?.orders) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao registrar pedido.',
        statusCode: res.statusCode,
      };
    }

    return {
      success: true,
      data: {
        orderGroupId: res.data.orderGroupId,
        orders: res.data.orders,
        deliveryPin: res.data.deliveryPin,
        comandaSecurityCode: res.data.comandaSecurityCode,
        isDuplicate: res.data.isDuplicate,
      },
    };
  }

  async updateOrderStatus(params: {
    kioskId: string;
    orderId: string;
    newStatus: OrderItemEntry['status'];
    deniedReason?: string;
    applyToGroup?: boolean;
  }): Promise<ApiResult<OrderItemEntry>> {
    let opToken = this.getOperatorToken(params.kioskId);
    if (!opToken) {
      const boot = await this.bootstrapOperatorSession(params.kioskId);
      if (boot.success && boot.data?.operatorToken) opToken = boot.data.operatorToken;
    }

    const headers: Record<string, string> = {};
    if (opToken) headers['Authorization'] = `Bearer ${opToken}`;

    const res = await this.request<{ success: boolean; order: OrderItemEntry; orders?: OrderItemEntry[] }>(
      `/orders/${encodeURIComponent(params.orderId)}/status`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          kioskId: params.kioskId,
          newStatus: params.newStatus,
          deniedReason: params.deniedReason,
          applyToGroup: Boolean(params.applyToGroup),
        }),
      }
    );

    if (!res.success || !res.data?.order) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao atualizar status do pedido.',
        statusCode: res.statusCode,
      };
    }
    return {
      success: true,
      data: res.data.order,
      groupOrders: res.data.orders,
    };
  }

  async markOrderReady(params: {
    kioskId: string;
    orderId: string;
    applyToGroup?: boolean;
  }): Promise<ApiResult<OrderItemEntry>> {
    return this.updateOrderStatus({
      kioskId: params.kioskId,
      orderId: params.orderId,
      newStatus: 'Pronto para entrega',
      applyToGroup: params.applyToGroup,
    });
  }

  async deliverOrder(params: {
    kioskId: string;
    orderId: string;
    pin?: string;
    securityCode?: string;
    umbrellaNumber?: number;
  }): Promise<ApiResult<OrderItemEntry>> {
    let opToken = this.getOperatorToken(params.kioskId);
    if (!opToken) {
      const boot = await this.bootstrapOperatorSession(params.kioskId);
      if (boot.success && boot.data?.operatorToken) opToken = boot.data.operatorToken;
    }

    const headers: Record<string, string> = {};
    if (opToken) headers['Authorization'] = `Bearer ${opToken}`;

    const deliveryPin = params.pin || params.securityCode;

    const res = await this.request<{ success: boolean; order: OrderItemEntry; orders?: OrderItemEntry[] }>(
      `/orders/${encodeURIComponent(params.orderId)}/deliver`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          kioskId: params.kioskId,
          orderId: params.orderId,
          pin: deliveryPin,
          securityCode: deliveryPin,
          umbrellaNumber: params.umbrellaNumber,
        }),
      }
    );

    if (!res.success || !res.data?.order) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao entregar pedido.',
        statusCode: res.statusCode,
      };
    }
    return {
      success: true,
      data: res.data.order,
      groupOrders: res.data.orders,
    };
  }

  async confirmOrderReceipt(params: {
    kioskId: string;
    orderId: string;
    pin: string;
    umbrellaNumber?: number;
  }): Promise<ApiResult<OrderItemEntry>> {
    const token = (params.umbrellaNumber ? this.getComandaToken(params.kioskId, params.umbrellaNumber) : null) ||
                  this.getActiveComandaToken(params.kioskId, params.umbrellaNumber);

    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; order: OrderItemEntry; orders?: OrderItemEntry[] }>(
      `/orders/${encodeURIComponent(params.orderId)}/confirm-receipt`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          kioskId: params.kioskId,
          pin: params.pin,
        }),
      }
    );

    if (!res.success || !res.data?.order) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao confirmar recebimento do pedido.',
        statusCode: res.statusCode,
      };
    }
    return {
      success: true,
      data: res.data.order,
      groupOrders: res.data.orders,
    };
  }

  // ==========================================================================
  // FECHAMENTO E CONCILIAÇÃO DE COMANDAS
  // ==========================================================================

  async requestBillClosing(data: {
    kioskId: string;
    umbrellaNumber: number;
    peopleCount: number;
    tipIncluded: boolean;
    paymentMethod: BillClosingRequest['paymentMethod'];
    cashPct?: number;
  }): Promise<ApiResult<UmbrellaSession>> {
    const token = this.getComandaToken(data.kioskId, data.umbrellaNumber);

    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; umbrella: UmbrellaSession }>(
      '/comandas/request-closing',
      {
        method: 'POST',
        headers,
        body: JSON.stringify(data),
      }
    );

    if (!res.success || !res.data?.umbrella) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao solicitar fechamento da conta.',
        errorCode: res.errorCode,
        openOrdersCount: res.openOrdersCount,
        statusCode: res.statusCode,
      };
    }
    return { success: true, data: res.data.umbrella };
  }

  async acceptBillClosing(data: {
    kioskId: string;
    umbrellaNumber: number;
    attendantId: string;
    attendantName?: string;
  }): Promise<ApiResult<UmbrellaSession>> {
    let opToken = this.getOperatorToken(data.kioskId);
    if (!opToken) {
      const boot = await this.bootstrapOperatorSession(data.kioskId);
      if (boot.success && boot.data?.operatorToken) opToken = boot.data.operatorToken;
    }

    const headers: Record<string, string> = {};
    if (opToken) headers['Authorization'] = `Bearer ${opToken}`;

    const res = await this.request<{
      success: boolean;
      umbrella: UmbrellaSession;
    }>('/comandas/accept-closing', {
      method: 'POST',
      headers,
      body: JSON.stringify(data),
    });

    if (!res.success || !res.data?.umbrella) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao aceitar fechamento da comanda.',
        errorCode: res.errorCode,
        openOrdersCount: res.openOrdersCount,
        statusCode: res.statusCode,
      };
    }
    return { success: true, data: res.data.umbrella };
  }

  async cancelBillClosing(data: {
    kioskId: string;
    umbrellaNumber: number;
    deviceId?: string;
  }): Promise<ApiResult<UmbrellaSession>> {
    const token = this.getComandaToken(data.kioskId, data.umbrellaNumber) ||
                  this.getOperatorToken(data.kioskId);

    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (data.deviceId) headers['X-Device-Id'] = data.deviceId;

    const res = await this.request<{
      success: boolean;
      umbrella: UmbrellaSession;
    }>('/comandas/cancel-closing', {
      method: 'POST',
      headers,
      body: JSON.stringify(data),
    });

    if (!res.success || !res.data?.umbrella) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao cancelar solicitação de fechamento.',
        statusCode: res.statusCode,
      };
    }
    return { success: true, data: res.data.umbrella };
  }

  async requestZeroConsumptionClosing(data: {
    kioskId: string;
    umbrellaNumber: number;
    deviceId?: string;
  }): Promise<ApiResult<UmbrellaSession>> {
    const token = this.getComandaToken(data.kioskId, data.umbrellaNumber);

    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (data.deviceId) headers['X-Device-Id'] = data.deviceId;

    const res = await this.request<{ success: boolean; umbrella: UmbrellaSession }>(
      '/comandas/request-zero-consumption-closing',
      {
        method: 'POST',
        headers,
        body: JSON.stringify(data),
      }
    );

    if (!res.success || !res.data?.umbrella) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao solicitar encerramento sem consumo.',
        errorCode: res.errorCode,
        statusCode: res.statusCode,
      };
    }
    return { success: true, data: res.data.umbrella };
  }

  async confirmZeroConsumptionClosing(data: {
    kioskId: string;
    umbrellaNumber: number;
    attendantId: string;
    attendantName?: string;
    deviceId?: string;
  }): Promise<ApiResult<{ umbrella: UmbrellaSession; closingRecord: ZeroConsumptionClosingRecord }>> {
    let opToken = this.getOperatorToken(data.kioskId);
    if (!opToken) {
      const boot = await this.bootstrapOperatorSession(data.kioskId);
      if (boot.success && boot.data?.operatorToken) opToken = boot.data.operatorToken;
    }

    const headers: Record<string, string> = {};
    if (opToken) headers['Authorization'] = `Bearer ${opToken}`;
    if (data.deviceId) headers['X-Device-Id'] = data.deviceId;

    const res = await this.request<{
      success: boolean;
      umbrella: UmbrellaSession;
      closingRecord: ZeroConsumptionClosingRecord;
    }>('/comandas/confirm-zero-consumption-closing', {
      method: 'POST',
      headers,
      body: JSON.stringify(data),
    });

    if (!res.success || !res.data?.umbrella) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao confirmar encerramento sem consumo.',
        errorCode: res.errorCode,
        openOrdersCount: res.openOrdersCount,
        statusCode: res.statusCode,
      };
    }
    return { success: true, data: res.data };
  }

  async callAttendant(params: {
    kioskId: string;
    umbrellaNumber: number;
    deviceId?: string;
  }): Promise<ApiResult<{ call: AttendantCallEntry; alreadyPending: boolean }>> {
    const token =
      this.getComandaToken(params.kioskId, params.umbrellaNumber) ||
      this.getActiveComandaToken(params.kioskId, params.umbrellaNumber);

    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (params.deviceId) headers['X-Device-Id'] = params.deviceId;

    const res = await this.request<{
      success: boolean;
      alreadyPending?: boolean;
      call?: AttendantCallEntry;
    }>('/comandas/call-attendant', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        kioskId: params.kioskId,
        umbrellaNumber: params.umbrellaNumber,
      }),
    });

    if (!res.success || !res.data?.call) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao chamar atendente.',
        reasonCode: res.reasonCode,
        statusCode: res.statusCode,
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      data: {
        call: res.data.call,
        alreadyPending: Boolean(res.data.alreadyPending),
      },
    };
  }

  async acceptAttendantCall(params: {
    kioskId: string;
    callId: string;
    deviceId?: string;
  }): Promise<ApiResult<AttendantCallEntry>> {
    const opToken = this.getOperatorToken(params.kioskId);
    const headers: Record<string, string> = {};
    if (opToken) headers['Authorization'] = `Bearer ${opToken}`;

    const effectiveDeviceId =
      params.deviceId ||
      (typeof window !== 'undefined' ? window.localStorage?.getItem('praiapay_device_id') || undefined : undefined);
    if (effectiveDeviceId) {
      headers['X-Device-Id'] = effectiveDeviceId;
    }

    const res = await this.request<{
      success: boolean;
      call?: AttendantCallEntry;
    }>(
      `/kiosks/${encodeURIComponent(params.kioskId)}/attendant-calls/${encodeURIComponent(params.callId)}/accept`,
      {
        method: 'POST',
        headers,
      }
    );

    if (!res.success || !res.data?.call) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao aceitar chamado.',
        errorCode: res.errorCode,
        reasonCode: res.reasonCode,
        statusCode: res.statusCode,
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      data: res.data.call,
    };
  }

  async closeAttendantCall(params: {
    kioskId: string;
    callId: string;
    deviceId?: string;
  }): Promise<ApiResult<AttendantCallEntry>> {
    const opToken = this.getOperatorToken(params.kioskId);
    const headers: Record<string, string> = {};
    if (opToken) headers['Authorization'] = `Bearer ${opToken}`;

    const effectiveDeviceId =
      params.deviceId ||
      (typeof window !== 'undefined' ? window.localStorage?.getItem('praiapay_device_id') || undefined : undefined);
    if (effectiveDeviceId) {
      headers['X-Device-Id'] = effectiveDeviceId;
    }

    const res = await this.request<{
      success: boolean;
      call?: AttendantCallEntry;
    }>(
      `/kiosks/${encodeURIComponent(params.kioskId)}/attendant-calls/${encodeURIComponent(params.callId)}/close`,
      {
        method: 'POST',
        headers,
      }
    );

    if (!res.success || !res.data?.call) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao encerrar chamado.',
        errorCode: res.errorCode,
        reasonCode: res.reasonCode,
        statusCode: res.statusCode,
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      data: res.data.call,
    };
  }

  async finalizeBillClosing(data: {
    kioskId: string;
    umbrellaNumber: number;
    paymentEntries: Array<{ modality: PosPaymentModality; amount: number }>;
    posAmountReceived?: number;
    posDifference?: number;
    subtotal?: number;
    tipAmount?: number;
    totalAmount?: number;
    closingRequestId?: string;
  }): Promise<ApiResult<{ umbrella: UmbrellaSession; alreadyFinalized: boolean }>> {
    if (!data.kioskId || typeof data.kioskId !== 'string') {
      return {
        success: false,
        errorMessage: 'ID do quiosque é obrigatório.',
        statusCode: 400,
      };
    }

    if (!Array.isArray(data.paymentEntries)) {
      return {
        success: false,
        errorMessage: 'Informe ao menos uma modalidade de pagamento (Crédito, Débito, Pix ou Dinheiro) e o respectivo valor.',
        statusCode: 400,
      };
    }

    const opToken = this.getOperatorToken(data.kioskId.trim());
    if (!opToken) {
      return {
        success: false,
        errorMessage: 'Sessão de operador ausente ou expirada. Realize o login no quiosque antes de finalizar.',
        statusCode: 401,
      };
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${opToken}`,
    };

    const res = await this.request<{
      success: boolean;
      alreadyFinalized: boolean;
      umbrella: UmbrellaSession;
    }>('/comandas/finalize', {
      method: 'POST',
      headers,
      body: JSON.stringify(data),
    });

    if (!res.success || !res.data?.umbrella) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao finalizar comanda.',
        errorCode: res.errorCode,
        openOrdersCount: res.openOrdersCount,
        statusCode: res.statusCode,
      };
    }
    return {
      success: true,
      data: {
        umbrella: res.data.umbrella,
        alreadyFinalized: Boolean(res.data.alreadyFinalized),
      },
    };
  }

  // ==========================================================================
  // MÓDULO DE ATENDENTES E ATRIBUIÇÕES DE GUARDA-SÓIS
  // ==========================================================================

  async loginAttendantPin(
    kioskId: string,
    pin: string,
    deviceId: string,
    attendantId?: string
  ): Promise<ApiResult<{ operatorToken: string; sessionId: string; attendant: any; mustChangePin?: boolean }>> {
    const res = await this.request<{
      success: boolean;
      operatorToken: string;
      sessionId: string;
      mustChangePin?: boolean;
      attendant: any;
    }>(`/kiosks/${kioskId}/attendants/pin-login`, {
      method: 'POST',
      body: JSON.stringify({ attendantId, pin, deviceId }),
    });

    if (!res.success || !res.data?.operatorToken) {
      if (res.statusCode === 403 && res.mustChangePassword) {
        this.notifyMandatorySecurityRequirement(kioskId, { mustChangePassword: true });
      }
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao autenticar PIN.',
        statusCode: res.statusCode,
        locked: res.locked,
        mustChangePassword: res.mustChangePassword,
        mustChangePin: res.mustChangePin,
      };
    }

    const mustChangePin = Boolean(res.data.mustChangePin || res.data.attendant?.mustChangePin);
    this.setOperatorToken(kioskId, res.data.operatorToken);
    this.setOperatorSessionMeta(kioskId, {
      kioskId,
      operatorId: res.data.attendant?.id,
      attendantId: res.data.attendant?.id,
      operatorName: res.data.attendant?.name || 'Gestor',
      role: res.data.attendant?.role || 'gerente',
      authType: 'attendant_pin',
      mustChangePassword: false,
      mustChangePin,
    });
    return {
      success: true,
      data: {
        ...res.data,
        mustChangePin,
      },
      mustChangePin,
    };
  }

  async changeAttendantPin(
    kioskId: string,
    attendantId: string,
    currentPin: string,
    newPin: string
  ): Promise<ApiResult<{ message?: string }>> {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Sessão não encontrada para alteração de PIN.',
      };
    }

    const res = await this.request<{ success: boolean; message?: string }>(
      `/kiosks/${encodeURIComponent(kioskId)}/attendants/${encodeURIComponent(attendantId)}/change-pin`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ currentPin, newPin }),
      }
    );

    if (!res.success) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Erro ao alterar o PIN.',
        statusCode: res.statusCode,
        locked: res.locked,
        mustChangePassword: res.mustChangePassword,
      };
    }

    const existing = this.getOperatorSessionMeta(kioskId);
    if (existing) {
      this.setOperatorSessionMeta(kioskId, {
        ...existing,
        mustChangePin: false,
      });
    }

    return { success: true, data: res.data };
  }

  async logoutAttendant(kioskId: string): Promise<ApiResult<void>> {
    const token = this.getOperatorToken(kioskId);
    const meta = this.getOperatorSessionMeta(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    let res: ApiResult<{ success: boolean }> = { success: true };
    if (token && (!meta || meta.authType === 'attendant_pin')) {
      res = await this.request<{ success: boolean }>(`/kiosks/${kioskId}/attendants/logout`, {
        method: 'POST',
        headers,
      });
    }

    this.clearOperatorToken(kioskId, { expired: false });
    return { success: res.success, errorMessage: res.errorMessage };
  }

  async getAttendants(kioskId: string): Promise<ApiResult<any[]>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; attendants: any[] }>(`/kiosks/${kioskId}/attendants`, {
      method: 'GET',
      headers,
    });

    return { success: res.success, data: res.data?.attendants || [], errorMessage: res.errorMessage };
  }

  async createAttendant(kioskId: string, data: { name: string; pin: string; role: string }): Promise<ApiResult<any>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; attendant: any }>(`/kiosks/${kioskId}/attendants`, {
      method: 'POST',
      headers,
      body: JSON.stringify(data),
    });

    return { success: res.success, data: res.data?.attendant, errorMessage: res.errorMessage };
  }

  async updateAttendant(
    kioskId: string,
    attendantId: string,
    updates: { name?: string; role?: string; status?: string; pin?: string },
    managerPin: string
  ): Promise<ApiResult<any>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (managerPin) headers['x-manager-pin'] = managerPin;

    const payload = { ...updates, managerPin };

    const res = await this.request<{ success: boolean; attendant: any }>(
      `/kiosks/${encodeURIComponent(kioskId)}/attendants/${encodeURIComponent(attendantId)}`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify(payload),
      }
    );

    return {
      success: res.success,
      data: res.data?.attendant,
      errorMessage: res.errorMessage,
      statusCode: res.statusCode,
      locked: res.locked,
      lockedRemainingSeconds: res.lockedRemainingSeconds,
      remainingAttempts: res.remainingAttempts,
    };
  }

  async deleteAttendant(
    kioskId: string,
    attendantId: string,
    managerPin: string
  ): Promise<ApiResult<void>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (managerPin) headers['x-manager-pin'] = managerPin;

    const res = await this.request<{ success: boolean; message: string }>(
      `/kiosks/${encodeURIComponent(kioskId)}/attendants/${encodeURIComponent(attendantId)}`,
      {
        method: 'DELETE',
        headers,
        body: JSON.stringify({ managerPin }),
      }
    );

    return {
      success: res.success,
      errorMessage: res.errorMessage,
      statusCode: res.statusCode,
      locked: res.locked,
      lockedRemainingSeconds: res.lockedRemainingSeconds,
      remainingAttempts: res.remainingAttempts,
    };
  }

  async getManagerLockoutStatus(
    kioskId: string
  ): Promise<ApiResult<{ locked: boolean; lockedRemainingSeconds: number; failedAttempts: number }>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; locked: boolean; lockedRemainingSeconds: number; failedAttempts: number }>(
      `/kiosks/${encodeURIComponent(kioskId)}/manager-auth/status`,
      { headers }
    );
    if (!res.success || !res.data) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao consultar status de bloqueio.',
        statusCode: res.statusCode,
      };
    }
    return {
      success: true,
      data: {
        locked: Boolean(res.data.locked),
        lockedRemainingSeconds: Number(res.data.lockedRemainingSeconds || 0),
        failedAttempts: Number(res.data.failedAttempts || 0),
      },
    };
  }

  async updateAttendantStatus(kioskId: string, attendantId: string, status: string, justification?: string): Promise<ApiResult<void>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean }>(`/kiosks/${kioskId}/attendants/${attendantId}/status`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status, justification }),
    });

    return { success: res.success, errorMessage: res.errorMessage };
  }

  async resetAttendantPin(kioskId: string, attendantId: string, newPin: string): Promise<ApiResult<void>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean }>(`/kiosks/${kioskId}/attendants/${attendantId}/reset-pin`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ newPin }),
    });

    return { success: res.success, errorMessage: res.errorMessage };
  }

  async unlockAttendantAccount(kioskId: string, attendantId: string): Promise<ApiResult<void>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean }>(`/kiosks/${kioskId}/attendants/${attendantId}/unlock`, {
      method: 'POST',
      headers,
    });

    return { success: res.success, errorMessage: res.errorMessage };
  }

  async getUmbrellaAssignments(kioskId: string): Promise<ApiResult<Record<number, any>>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; assignments: Record<number, any> }>(`/kiosks/${kioskId}/umbrellas/assignments`, {
      method: 'GET',
      headers,
    });

    return { success: res.success, data: res.data?.assignments || {}, errorMessage: res.errorMessage };
  }

  async assignUmbrella(kioskId: string, umbrellaNumber: number, attendantId: string | null, justification?: string): Promise<ApiResult<void>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean }>(`/kiosks/${kioskId}/umbrellas/assign`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ umbrellaNumber, attendantId, justification }),
    });

    return { success: res.success, errorMessage: res.errorMessage };
  }

  async requestUmbrellaTransfer(kioskId: string, umbrellaNumber: number, targetAttendantId: string): Promise<ApiResult<void>> {
    const token = this.getOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean }>(`/kiosks/${kioskId}/umbrellas/transfer/request`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ umbrellaNumber, targetAttendantId }),
    });

    return { success: res.success, errorMessage: res.errorMessage };
  }

  async confirmUmbrellaTransfer(kioskId: string, umbrellaNumber: number, accept: boolean): Promise<ApiResult<void>> {
    const token = this.getOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean }>(`/kiosks/${kioskId}/umbrellas/transfer/confirm`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ umbrellaNumber, accept }),
    });

    return { success: res.success, errorMessage: res.errorMessage };
  }

  async directUmbrellaTransfer(kioskId: string, umbrellaNumber: number, targetAttendantId: string, justification: string): Promise<ApiResult<void>> {
    const token = this.getOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean }>(`/kiosks/${kioskId}/umbrellas/transfer/direct`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ umbrellaNumber, targetAttendantId, justification }),
    });

    return { success: res.success, errorMessage: res.errorMessage };
  }

  async getUmbrellaAssignmentHistory(kioskId: string, umbrellaNumber: number): Promise<ApiResult<any[]>> {
    const token = this.getOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; history: any[] }>(`/kiosks/${kioskId}/umbrellas/${umbrellaNumber}/history`, {
      method: 'GET',
      headers,
    });

    return { success: res.success, data: res.data?.history || [], errorMessage: res.errorMessage };
  }

  async getAuditLogs(kioskId: string, limit = 100): Promise<ApiResult<any[]>> {
    const token = this.getOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; logs: any[] }>(`/kiosks/${kioskId}/attendants/audit-log?limit=${limit}`, {
      method: 'GET',
      headers,
    });

    return { success: res.success, data: res.data?.logs || [], errorMessage: res.errorMessage };
  }

  async releaseUmbrella(params: {
    kioskId: string;
    umbrellaNumber: number;
  }): Promise<ApiResult<UmbrellaSession>> {
    const { kioskId, umbrellaNumber } = params;
    let token = this.getOperatorToken(kioskId);
    if (!token) {
      const anyToken = Array.from(this.operatorTokens.values())[0];
      token = anyToken || (await this.getOrBootstrapOperatorToken(kioskId));
    }
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; umbrella: UmbrellaSession }>(
      '/comandas/release',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ kioskId, umbrellaNumber }),
      }
    );

    if (!res.success || !res.data) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao liberar guarda-sol.',
        statusCode: res.statusCode,
      };
    }

    return {
      success: true,
      data: res.data.umbrella,
    };
  }

  /**
   * Transfere atomicamente uma comanda ativa de um guarda-sol para outro preservando todo o consumo.
   */
  async transferUmbrella(params: {
    kioskId: string;
    fromUmbrellaNumber: number;
    toUmbrellaNumber: number;
    reason?: string;
  }): Promise<
    ApiResult<{
      sourceUmbrella: UmbrellaSession;
      targetUmbrella: UmbrellaSession;
      transfer: {
        fromUmbrellaNumber: number;
        toUmbrellaNumber: number;
        activeSaleId: string | null;
        ordersTransferred: number;
        transferredAt: number;
        reason: string | null;
        performedByOperatorId: string;
        performedByName: string;
      };
    }>
  > {
    const { kioskId, fromUmbrellaNumber, toUmbrellaNumber, reason } = params;
    let token = this.getOperatorToken(kioskId);
    if (!token) {
      const anyToken = Array.from(this.operatorTokens.values())[0];
      token = anyToken || (await this.getOrBootstrapOperatorToken(kioskId));
    }
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{
      success: boolean;
      sourceUmbrella: UmbrellaSession;
      targetUmbrella: UmbrellaSession;
      transfer: {
        fromUmbrellaNumber: number;
        toUmbrellaNumber: number;
        activeSaleId: string | null;
        ordersTransferred: number;
        transferredAt: number;
        reason: string | null;
        performedByOperatorId: string;
        performedByName: string;
      };
    }>('/comandas/transfer-umbrella', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        kioskId,
        fromUmbrellaNumber,
        toUmbrellaNumber,
        ...(reason && reason.trim() ? { reason: reason.trim() } : {}),
      }),
    });

    if (!res.success || !res.data) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao transferir cliente de guarda-sol.',
        statusCode: res.statusCode,
      };
    }

    return {
      success: true,
      data: {
        sourceUmbrella: res.data.sourceUmbrella,
        targetUmbrella: res.data.targetUmbrella,
        transfer: res.data.transfer,
      },
    };
  }

  // ============================================================================
  // DISPOSITIVOS MÓVEIS (CELULARES AUTORIZADOS) E NOTIFICAÇÕES (ETAPA 2/3)
  // ============================================================================

  async getAuthorizedDevices(kioskId: string): Promise<ApiResult<any[]>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; devices: any[] }>(
      `/kiosks/${encodeURIComponent(kioskId)}/authorized-devices`,
      { method: 'GET', headers }
    );
    return { success: res.success, data: res.data?.devices || [], errorMessage: res.errorMessage, statusCode: res.statusCode };
  }

  async createPairingTicket(
    kioskId: string,
    params: {
      attendantId?: string;
      attendantName?: string;
      isManagerDevice?: boolean;
      deviceLabel?: string;
      ttlMinutes?: number;
    }
  ): Promise<ApiResult<any>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; ticket: any }>(
      `/kiosks/${encodeURIComponent(kioskId)}/devices/pairing-ticket`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(params),
      }
    );
    return { success: res.success, data: res.data?.ticket, errorMessage: res.errorMessage, statusCode: res.statusCode };
  }

  async redeemPairingTicket(
    kioskId: string,
    params: {
      ticketCode: string;
      deviceId: string;
      deviceLabel?: string;
    }
  ): Promise<ApiResult<any>> {
    const res = await this.request<{ success: boolean; device: any; message: string }>(
      `/kiosks/${encodeURIComponent(kioskId)}/devices/redeem-pairing`,
      {
        method: 'POST',
        body: JSON.stringify(params),
      }
    );
    return { success: res.success, data: res.data?.device, errorMessage: res.errorMessage, statusCode: res.statusCode };
  }

  async updateDeviceStatus(
    kioskId: string,
    deviceId: string,
    status: 'ativo' | 'desativado'
  ): Promise<ApiResult<any>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; device: any }>(
      `/kiosks/${encodeURIComponent(kioskId)}/authorized-devices/${encodeURIComponent(deviceId)}/status`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ status }),
      }
    );
    return { success: res.success, data: res.data?.device, errorMessage: res.errorMessage, statusCode: res.statusCode };
  }

  async removeAuthorizedDevice(kioskId: string, deviceId: string): Promise<ApiResult<void>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; message: string }>(
      `/kiosks/${encodeURIComponent(kioskId)}/authorized-devices/${encodeURIComponent(deviceId)}`,
      {
        method: 'DELETE',
        headers,
      }
    );
    return { success: res.success, errorMessage: res.errorMessage, statusCode: res.statusCode };
  }

  async setManagerDevice(kioskId: string, deviceId: string): Promise<ApiResult<any>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; device: any }>(
      `/kiosks/${encodeURIComponent(kioskId)}/authorized-devices/${encodeURIComponent(deviceId)}/set-manager`,
      {
        method: 'POST',
        headers,
      }
    );
    return { success: res.success, data: res.data?.device, errorMessage: res.errorMessage, statusCode: res.statusCode };
  }

  async getNotificationConfig(kioskId: string): Promise<ApiResult<{ notificationTarget: 'todos' | 'responsavel_apenas' }>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; config: { notificationTarget: 'todos' | 'responsavel_apenas' } }>(
      `/kiosks/${encodeURIComponent(kioskId)}/notifications/config`,
      { method: 'GET', headers }
    );
    return { success: res.success, data: res.data?.config, errorMessage: res.errorMessage, statusCode: res.statusCode };
  }

  async updateNotificationConfig(
    kioskId: string,
    notificationTarget: 'todos' | 'responsavel_apenas'
  ): Promise<ApiResult<{ notificationTarget: 'todos' | 'responsavel_apenas' }>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; config: { notificationTarget: 'todos' | 'responsavel_apenas' } }>(
      `/kiosks/${encodeURIComponent(kioskId)}/notifications/config`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({ notificationTarget }),
      }
    );
    return { success: res.success, data: res.data?.config, errorMessage: res.errorMessage, statusCode: res.statusCode };
  }

  async createAdminActionTicket(
    kioskId: string,
    pin: string,
    action: 'manage_devices' | 'transfer_manager' | 'update_notifications'
  ): Promise<ApiResult<any>> {
    const token = await this.getOrBootstrapOperatorToken(kioskId);
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await this.request<{ success: boolean; ticket: any }>(
      `/kiosks/${encodeURIComponent(kioskId)}/admin-action-ticket`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ pin, action }),
      }
    );
    return {
      success: res.success,
      data: res.data?.ticket,
      errorMessage: res.errorMessage,
      statusCode: res.statusCode,
      locked: res.locked,
      lockedRemainingSeconds: res.lockedRemainingSeconds,
    };
  }

  // ============================================================================
  // FECHAMENTO DIÁRIO CONSOLIDADO DO CAIXA (ETAPA 2.1)
  // ============================================================================

  async getDailyClosingSummary(
    kioskId: string,
    options?: { date?: string; limit?: number }
  ): Promise<ApiResult<{ summary: DailyClosingSummaryData; closings: DailyCashClosingEntry[] }>> {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Sessão de proprietário ou gerente necessária para consultar o fechamento diário.',
      };
    }

    const params = new URLSearchParams();
    if (options?.date) params.set('date', options.date);
    if (options?.limit) params.set('limit', String(options.limit));
    const qs = params.toString();

    const res = await this.request<{
      success: boolean;
      summary: DailyClosingSummaryData;
      closings: DailyCashClosingEntry[];
    }>(`/kiosks/${encodeURIComponent(kioskId)}/daily-closing${qs ? `?${qs}` : ''}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!res.success || !res.data?.summary) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao consultar fechamento diário do caixa.',
        statusCode: res.statusCode,
        mustChangePassword: res.mustChangePassword,
        mustChangePin: res.mustChangePin,
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      data: {
        summary: res.data.summary,
        closings: res.data.closings || [],
      },
    };
  }

  async recordDailyCashClosing(
    kioskId: string,
    params?: { date?: string; notes?: string }
  ): Promise<
    ApiResult<{
      alreadyClosed: boolean;
      message: string;
      closing: DailyCashClosingEntry;
      summary: DailyClosingSummaryData;
      closings: DailyCashClosingEntry[];
      closedAt: number;
    }>
  > {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Sessão de proprietário ou gerente necessária para registrar o fechamento diário.',
      };
    }

    const res = await this.request<{
      success: boolean;
      alreadyClosed: boolean;
      message: string;
      closing: DailyCashClosingEntry;
      summary: DailyClosingSummaryData;
      closings: DailyCashClosingEntry[];
      closedAt: number;
    }>(`/kiosks/${encodeURIComponent(kioskId)}/daily-closing`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ...(params?.date ? { date: params.date } : {}),
        ...(params?.notes ? { notes: params.notes } : {}),
      }),
    });

    if (!res.success || !res.data?.closing) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao registrar fechamento diário do caixa.',
        statusCode: res.statusCode,
        mustChangePassword: res.mustChangePassword,
        mustChangePin: res.mustChangePin,
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      data: {
        alreadyClosed: Boolean(res.data.alreadyClosed),
        message: res.data.message,
        closing: res.data.closing,
        summary: res.data.summary,
        closings: res.data.closings || [],
        closedAt: res.data.closedAt,
      },
    };
  }

  // ============================================================================
  // GERENCIAMENTO E SEGURANÇA DE QR CODES DOS GUARDA-SÓIS (ETAPA 2.2)
  // ============================================================================

  async getUmbrellaQrToken(
    kioskId: string,
    umbrellaNumber: number
  ): Promise<
    ApiResult<{
      token: string;
      kioskId: string;
      umbrellaId: string;
      umbrellaNumber: number;
      qrVersion: number;
      qrActive: boolean;
    }>
  > {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Sessão de proprietário, gerente ou supervisor necessária para gerar QR Codes.',
      };
    }

    const res = await this.request<{
      success: boolean;
      token: string;
      kioskId: string;
      umbrellaId: string;
      umbrellaNumber: number;
      qrVersion: number;
      qrActive: boolean;
    }>(
      `/kiosks/${encodeURIComponent(kioskId)}/umbrellas/${umbrellaNumber}/qr-token`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }
    );

    if (!res.success || !res.data?.token) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao emitir token do QR Code.',
        statusCode: res.statusCode,
        mustChangePassword: res.mustChangePassword,
        mustChangePin: res.mustChangePin,
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      data: {
        token: res.data.token,
        kioskId: res.data.kioskId,
        umbrellaId: res.data.umbrellaId,
        umbrellaNumber: res.data.umbrellaNumber,
        qrVersion: res.data.qrVersion,
        qrActive: res.data.qrActive !== false,
      },
    };
  }

  async updateUmbrellaQrSecurity(
    kioskId: string,
    umbrellaNumber: number,
    params: { qrActive?: boolean; rotateVersion?: boolean }
  ): Promise<
    ApiResult<{
      umbrellaId: string;
      umbrellaNumber: number;
      qrVersion: number;
      qrActive: boolean;
      token?: string;
    }>
  > {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage:
          'Sessão de proprietário, gerente ou supervisor necessária para gerenciar segurança do QR Code.',
      };
    }

    const res = await this.request<{
      success: boolean;
      umbrellaId: string;
      umbrellaNumber: number;
      qrVersion: number;
      qrActive: boolean;
      token?: string;
    }>(
      `/kiosks/${encodeURIComponent(kioskId)}/umbrellas/${umbrellaNumber}/qr-security`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(params),
      }
    );

    if (!res.success || !res.data?.umbrellaId) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao atualizar segurança do QR Code.',
        statusCode: res.statusCode,
        mustChangePassword: res.mustChangePassword,
        mustChangePin: res.mustChangePin,
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      data: {
        umbrellaId: res.data.umbrellaId,
        umbrellaNumber: res.data.umbrellaNumber,
        qrVersion: res.data.qrVersion,
        qrActive: res.data.qrActive !== false,
        ...(res.data.token ? { token: res.data.token } : {}),
      },
    };
  }

  async updateTotalUmbrellas(
    kioskId: string,
    totalUmbrellas: number
  ): Promise<
    ApiResult<{
      kioskId: string;
      totalUmbrellas: number;
      createdCount: number;
      umbrellas: UmbrellaSession[];
    }>
  > {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Acesso exclusivo ao proprietário do quiosque',
      };
    }

    const res = await this.request<{
      success: boolean;
      kioskId: string;
      totalUmbrellas: number;
      createdCount: number;
      umbrellas: UmbrellaSession[];
    }>(`/kiosks/${encodeURIComponent(kioskId)}/umbrellas/total`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ totalUmbrellas }),
    });

    if (!res.success || !res.data || typeof res.data.totalUmbrellas !== 'number') {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao salvar quantidade de guarda-sóis no servidor.',
        statusCode: res.statusCode,
        mustChangePassword: res.mustChangePassword,
        mustChangePin: res.mustChangePin,
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      data: {
        kioskId: res.data.kioskId,
        totalUmbrellas: res.data.totalUmbrellas,
        createdCount: res.data.createdCount ?? 0,
        umbrellas: Array.isArray(res.data.umbrellas) ? res.data.umbrellas : [],
      },
    };
  }

  async updateKioskProfile(
    kioskId: string,
    payload: UpdateKioskProfilePayload
  ): Promise<ApiResult<KioskProfile>> {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Acesso exclusivo ao proprietário do quiosque',
      };
    }

    const res = await this.request<{
      success: boolean;
      kiosk: KioskProfile;
    }>(`/kiosks/${encodeURIComponent(kioskId)}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });

    if (!res.success || !res.data?.kiosk) {
      return {
        success: false,
        errorMessage:
          res.errorMessage || 'Falha ao salvar alterações cadastrais do quiosque no servidor.',
        statusCode: res.statusCode,
        mustChangePassword: res.mustChangePassword,
        mustChangePin: res.mustChangePin,
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      data: res.data.kiosk,
    };
  }

  async submitSupportRequest(
    kioskId: string,
    payload: {
      subject: string;
      description: string;
      requestType?: 'geral' | 'alteracao_cadastro';
      proposedChanges?: Record<string, string>;
    }
  ): Promise<ApiResult<import('../utils/kioskSupportRequests').KioskSupportRequestRecord>> {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Acesso exclusivo ao proprietário do quiosque',
      };
    }

    const res = await this.request<{
      success: boolean;
      request: import('../utils/kioskSupportRequests').KioskSupportRequestRecord;
    }>('/kiosks/me/support-requests', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });

    if (!res.success || !res.data?.request) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao enviar solicitação.',
        statusCode: res.statusCode,
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      data: res.data.request,
    };
  }

  async listSupportRequests(
    kioskId: string
  ): Promise<ApiResult<import('../utils/kioskSupportRequests').KioskSupportRequestRecord[]>> {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Acesso exclusivo ao proprietário do quiosque',
      };
    }

    const res = await this.request<{
      success: boolean;
      requests: import('../utils/kioskSupportRequests').KioskSupportRequestRecord[];
    }>('/kiosks/me/support-requests', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!res.success || !Array.isArray(res.data?.requests)) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao carregar solicitações do quiosque.',
        statusCode: res.statusCode,
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      data: res.data.requests,
    };
  }

  async checkKioskSettingsAccess(kioskId: string): Promise<
    ApiResult<{
      authorized: boolean;
      kioskId: string;
      role: string;
      operatorId: string;
      operatorName: string;
    }>
  > {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Acesso exclusivo ao proprietário do quiosque',
      };
    }

    const res = await this.request<{
      success: boolean;
      authorized: boolean;
      kioskId: string;
      role: string;
      operatorId: string;
      operatorName: string;
    }>(`/kiosks/${encodeURIComponent(kioskId)}/settings/access`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!res.success || !res.data?.authorized) {
      return {
        success: false,
        statusCode: res.statusCode,
        errorMessage: res.errorMessage || 'Acesso exclusivo ao proprietário do quiosque',
        mustChangePassword: res.mustChangePassword,
        mustChangePin: res.mustChangePin,
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      data: {
        authorized: true,
        kioskId: res.data.kioskId,
        role: res.data.role,
        operatorId: res.data.operatorId,
        operatorName: res.data.operatorName,
      },
    };
  }

  // ============================================================================
  // AVISOS DE COBRANÇA E INADIMPLÊNCIA DO QUIOSQUE (PENDÊNCIA 3)
  // ============================================================================

  async getKioskBillingNotices(
    kioskId: string,
    options?: {
      cycleId?: string;
      noticeType?: BillingNoticeType;
      channel?: BillingNoticeChannel;
      deliveryStatus?: BillingNoticeDeliveryStatus;
      unreadOnly?: boolean;
      limit?: number;
    }
  ): Promise<
    ApiResult<{
      financialReadOnlyMode: boolean;
      kioskId: string;
      kioskStatus: string;
      billingStatus: string;
      unreadCount: number;
      notices: KioskBillingNoticeRecord[];
    }>
  > {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Sessão de proprietário ou gerente necessária para consultar os avisos de cobrança.',
      };
    }

    const params = new URLSearchParams();
    if (options?.cycleId) params.set('cycleId', options.cycleId);
    if (options?.noticeType) params.set('noticeType', options.noticeType);
    if (options?.channel) params.set('channel', options.channel);
    if (options?.deliveryStatus) params.set('deliveryStatus', options.deliveryStatus);
    if (options?.unreadOnly) params.set('unreadOnly', 'true');
    if (options?.limit) params.set('limit', String(options.limit));
    const qs = params.toString();

    const res = await this.request<{
      success: boolean;
      financialReadOnlyMode: boolean;
      kioskId: string;
      kioskStatus: string;
      billingStatus: string;
      unreadCount: number;
      notices: KioskBillingNoticeRecord[];
    }>(`/kiosks/${encodeURIComponent(kioskId)}/billing/notices${qs ? `?${qs}` : ''}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!res.success || !res.data) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao consultar avisos de cobrança do quiosque.',
        statusCode: res.statusCode,
        mustChangePassword: res.mustChangePassword,
        mustChangePin: res.mustChangePin,
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      data: {
        financialReadOnlyMode: Boolean(res.data.financialReadOnlyMode),
        kioskId: res.data.kioskId,
        kioskStatus: res.data.kioskStatus,
        billingStatus: res.data.billingStatus,
        unreadCount: res.data.unreadCount ?? 0,
        notices: res.data.notices || [],
      },
    };
  }

  async markKioskBillingNoticeRead(
    kioskId: string,
    noticeId: string
  ): Promise<
    ApiResult<{
      financialReadOnlyMode: boolean;
      alreadyRead: boolean;
      notice: KioskBillingNoticeRecord;
    }>
  > {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Sessão de proprietário ou gerente necessária para confirmar leitura do aviso.',
      };
    }

    const res = await this.request<{
      success: boolean;
      financialReadOnlyMode: boolean;
      alreadyRead: boolean;
      notice: KioskBillingNoticeRecord;
    }>(
      `/kiosks/${encodeURIComponent(kioskId)}/billing/notices/${encodeURIComponent(noticeId)}/read`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }
    );

    if (!res.success || !res.data?.notice) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao marcar aviso de cobrança como lido.',
        statusCode: res.statusCode,
        mustChangePassword: res.mustChangePassword,
        mustChangePin: res.mustChangePin,
      };
    }

    return {
      success: true,
      statusCode: res.statusCode,
      data: {
        financialReadOnlyMode: Boolean(res.data.financialReadOnlyMode),
        alreadyRead: Boolean(res.data.alreadyRead),
        notice: res.data.notice,
      },
    };
  }

  // ==========================================================================
  // MÓDULO FINANCEIRO COMPLETO (TAXAS, RELATÓRIOS, HISTÓRICO E EXPORTAÇÃO)
  // ==========================================================================

  private buildFinancialQueryString(params: {
    periodPreset?: FinancialPeriodPreset;
    startDate?: string;
    endDate?: string;
    modality?: PosPaymentModality | 'todas';
    status?: PaymentEntryStatus | 'todos';
    search?: string;
    limit?: number;
  }): string {
    const qs = new URLSearchParams();
    if (params.periodPreset) qs.set('periodPreset', params.periodPreset);
    if (params.startDate) qs.set('startDate', params.startDate);
    if (params.endDate) qs.set('endDate', params.endDate);
    if (params.modality && params.modality !== 'todas') qs.set('modality', params.modality);
    if (params.status && params.status !== 'todos') qs.set('status', params.status);
    if (params.search && params.search.trim()) qs.set('search', params.search.trim());
    if (params.limit && params.limit > 0) qs.set('limit', String(Math.floor(params.limit)));
    const str = qs.toString();
    return str ? `?${str}` : '';
  }

  async getKioskPaymentRates(
    kioskId: string
  ): Promise<ApiResult<{ rates: KioskPaymentModalityRates; history: FinancialRateHistoryEntry[] }>> {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Sessão de proprietário necessária para consultar taxas de pagamento.',
      };
    }
    const res = await this.request<{
      success: boolean;
      rates: KioskPaymentModalityRates;
      history: FinancialRateHistoryEntry[];
    }>(`/kiosks/${encodeURIComponent(kioskId)}/finance/rates`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.success || !res.data?.rates) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao consultar taxas de pagamento.',
        statusCode: res.statusCode,
      };
    }
    return {
      success: true,
      statusCode: res.statusCode,
      data: {
        rates: res.data.rates,
        history: Array.isArray(res.data.history) ? res.data.history : [],
      },
    };
  }

  async updateKioskPaymentRates(
    kioskId: string,
    rates: { credito: number; debito: number; pix: number; dinheiro: number }
  ): Promise<ApiResult<{ rates: KioskPaymentModalityRates; history: FinancialRateHistoryEntry[] }>> {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Sessão de proprietário necessária para alterar taxas de pagamento.',
      };
    }
    const res = await this.request<{
      success: boolean;
      rates: KioskPaymentModalityRates;
      history: FinancialRateHistoryEntry[];
    }>(`/kiosks/${encodeURIComponent(kioskId)}/finance/rates`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(rates),
    });
    if (!res.success || !res.data?.rates) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao salvar taxas de pagamento.',
        statusCode: res.statusCode,
      };
    }
    return {
      success: true,
      statusCode: res.statusCode,
      data: {
        rates: res.data.rates,
        history: Array.isArray(res.data.history) ? res.data.history : [],
      },
    };
  }

  async getKioskFinancialSummary(
    kioskId: string,
    filters: {
      periodPreset?: FinancialPeriodPreset;
      startDate?: string;
      endDate?: string;
      modality?: PosPaymentModality | 'todas';
      status?: PaymentEntryStatus | 'todos';
      search?: string;
      limit?: number;
    } = {}
  ): Promise<ApiResult<{ report: FinancialReportSummary }>> {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Sessão de proprietário necessária para acessar o módulo financeiro.',
      };
    }
    const qs = this.buildFinancialQueryString(filters);
    const res = await this.request<{ success: boolean; report: FinancialReportSummary }>(
      `/kiosks/${encodeURIComponent(kioskId)}/finance/summary${qs}`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    if (!res.success || !res.data?.report) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao carregar relatório financeiro.',
        statusCode: res.statusCode,
      };
    }
    return {
      success: true,
      statusCode: res.statusCode,
      data: { report: res.data.report },
    };
  }

  async updateFinancialTransactionStatus(
    kioskId: string,
    entryId: string,
    status: PaymentEntryStatus,
    reason?: string
  ): Promise<ApiResult<{ transaction: FinancialTransactionEntry }>> {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        statusCode: 401,
        errorMessage: 'Sessão de proprietário necessária para alterar o status do pagamento.',
      };
    }
    const res = await this.request<{ success: boolean; transaction: FinancialTransactionEntry }>(
      `/kiosks/${encodeURIComponent(kioskId)}/finance/transactions/${encodeURIComponent(entryId)}/status`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ status, reason: reason || undefined }),
      }
    );
    if (!res.success || !res.data?.transaction) {
      return {
        success: false,
        errorMessage: res.errorMessage || 'Falha ao atualizar status do pagamento.',
        statusCode: res.statusCode,
      };
    }
    return {
      success: true,
      statusCode: res.statusCode,
      data: { transaction: res.data.transaction },
    };
  }

  async downloadKioskFinancialExport(
    kioskId: string,
    format: 'csv' | 'pdf',
    filters: {
      periodPreset?: FinancialPeriodPreset;
      startDate?: string;
      endDate?: string;
      modality?: PosPaymentModality | 'todas';
      status?: PaymentEntryStatus | 'todos';
      search?: string;
    } = {}
  ): Promise<{ success: boolean; errorMessage?: string; blob?: Blob; fileName?: string }> {
    const token = this.getOperatorToken(kioskId);
    if (!token) {
      return {
        success: false,
        errorMessage: 'Sessão de proprietário necessária para exportar o relatório.',
      };
    }
    try {
      const qs = this.buildFinancialQueryString(filters);
      const response = await fetch(
        `${this.baseUrl}/kiosks/${encodeURIComponent(kioskId)}/finance/export/${format}${qs}`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
        }
      );
      if (!response.ok) {
        let errMsg = `Erro ao gerar relatório ${format.toUpperCase()}.`;
        try {
          const json = await response.json();
          if (json?.errorMessage) errMsg = json.errorMessage;
        } catch {
          // ignore
        }
        return { success: false, errorMessage: errMsg };
      }
      const disposition = response.headers.get('Content-Disposition') || '';
      const fileMatch = /filename="([^"]+)"/.exec(disposition);
      const fileName =
        fileMatch?.[1] ||
        `praiapay-financeiro.${format}`;
      const blob = await response.blob();
      return { success: true, blob, fileName };
    } catch (err: any) {
      return {
        success: false,
        errorMessage: err?.message || `Falha de rede ao exportar ${format.toUpperCase()}.`,
      };
    }
  }
}

export const operationsApiClient = new OperationsApiClient();
