/**
 * PRAIAPAY — Cliente HTTP da API de Verificação (Frontend -> Backend)
 * 
 * Responsabilidade:
 * - Realizar chamadas HTTP estritas para os endpoints `/api/verification/*` do servidor backend.
 * - NENHUMA lógica de geração de código, sal secreto, conferência de hash ou emissão de assinatura
 *   ocorre no navegador do usuário.
 * - Toda validação é processada e autorizada pelo servidor Node.js/Express.
 */

import {
  OtpChannel,
  SendEmailVerificationRequest,
  SendEmailVerificationResult,
  SendOtpRequest,
  SendOtpResult,
  VerificationTargetType,
  VerifyEmailCodeRequest,
  VerifyEmailCodeResult,
  VerifyOtpRequest,
  VerifyOtpResult,
} from './types';
import { ServerVerificationTokenPayload } from '../../server/serverVerificationService';

export class VerificationApiClient {
  private baseUrl: string;

  constructor(baseUrl = '') {
    this.baseUrl = baseUrl;
  }

  /**
   * Consulta os canais de envio de OTP configurados no servidor
   */
  async getAvailableChannels(): Promise<{
    availableOtpChannels: OtpChannel[];
    isEmailAvailable: boolean;
    isDevHomologationMode?: boolean;
  }> {
    try {
      const res = await fetch(`${this.baseUrl}/api/verification/channels`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        return { availableOtpChannels: [], isEmailAvailable: false, isDevHomologationMode: false };
      }
      const data = await res.json();
      return {
        availableOtpChannels: data.availableOtpChannels || [],
        isEmailAvailable: Boolean(data.isEmailAvailable),
        isDevHomologationMode: Boolean(data.isDevHomologationMode),
      };
    } catch (err) {
      console.warn('[VerificationApiClient] Servidor indisponível para consulta de canais:', err);
      return { availableOtpChannels: [], isEmailAvailable: false, isDevHomologationMode: false };
    }
  }

  /**
   * Solicita envio de código OTP ao backend
   */
  async sendOtp(request: SendOtpRequest): Promise<SendOtpResult> {
    try {
      const res = await fetch(`${this.baseUrl}/api/verification/otp/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(request),
      });

      const data = await res.json();
      return data;
    } catch (err) {
      console.error('[VerificationApiClient] Erro ao comunicar com backend para envio de OTP:', err);
      return {
        success: false,
        verificationId: '',
        channel: request.channel,
        destinationMasked: '****',
        expiresInSeconds: 0,
        resendAvailableInSeconds: 0,
        errorCode: 'PROVIDER_UNAVAILABLE',
        errorMessage: 'Não foi possível conectar ao servidor backend de verificação.',
      };
    }
  }

  /**
   * Valida código OTP no servidor backend
   */
  async verifyOtp(
    request: VerifyOtpRequest
  ): Promise<VerifyOtpResult & { serverToken?: ServerVerificationTokenPayload }> {
    try {
      const res = await fetch(`${this.baseUrl}/api/verification/otp/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(request),
      });

      const data = await res.json();
      return data;
    } catch (err) {
      console.error('[VerificationApiClient] Erro ao validar OTP no backend:', err);
      return {
        success: false,
        verified: false,
        targetType: request.targetType,
        targetId: request.targetId,
        channel: 'sms',
        remainingAttempts: 0,
        errorCode: 'SESSION_NOT_FOUND',
        errorMessage: 'Falha de comunicação com o servidor backend.',
      };
    }
  }

  /**
   * Solicita envio de verificação de e-mail ao backend
   */
  async sendEmailVerification(request: SendEmailVerificationRequest): Promise<SendEmailVerificationResult> {
    try {
      const res = await fetch(`${this.baseUrl}/api/verification/email/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(request),
      });

      const data = await res.json();
      return data;
    } catch (err) {
      console.error('[VerificationApiClient] Erro ao solicitar verificação de e-mail no backend:', err);
      return {
        success: false,
        verificationId: '',
        destinationMasked: '***@***.***',
        expiresInSeconds: 0,
        resendAvailableInSeconds: 0,
        errorCode: 'PROVIDER_UNAVAILABLE',
        errorMessage: 'Não foi possível conectar ao servidor backend.',
      };
    }
  }

  /**
   * Valida código de e-mail no backend
   */
  async verifyEmailCode(
    request: VerifyEmailCodeRequest
  ): Promise<VerifyEmailCodeResult & { serverToken?: ServerVerificationTokenPayload }> {
    try {
      const res = await fetch(`${this.baseUrl}/api/verification/email/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(request),
      });

      const data = await res.json();
      return data;
    } catch (err) {
      console.error('[VerificationApiClient] Erro ao validar e-mail no backend:', err);
      return {
        success: false,
        verified: false,
        targetType: request.targetType,
        targetId: request.targetId,
        remainingAttempts: 0,
        errorCode: 'SESSION_NOT_FOUND',
        errorMessage: 'Falha de comunicação com o servidor backend.',
      };
    }
  }

  /**
   * Valida um token de autorização emitido pelo servidor (anti-tampering de localStorage)
   */
  async validateServerToken(
    serverToken: unknown,
    expectedTargetType?: VerificationTargetType,
    expectedTargetId?: string
  ): Promise<{ isValid: boolean; reason?: string }> {
    if (!serverToken) {
      return { isValid: false, reason: 'Token do servidor ausente.' };
    }

    try {
      const res = await fetch(`${this.baseUrl}/api/verification/token/validate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          serverToken,
          expectedTargetType,
          expectedTargetId,
        }),
      });

      const data = await res.json();
      return data;
    } catch (err) {
      console.warn('[VerificationApiClient] Não foi possível validar token no servidor:', err);
      return { isValid: false, reason: 'Servidor indisponível para conferência de autenticidade.' };
    }
  }

  /**
   * Consulta status de verificação no servidor
   */
  async getStatus(targetType: VerificationTargetType, targetId: string) {
    try {
      const params = new URLSearchParams({ targetType, targetId });
      const res = await fetch(`${this.baseUrl}/api/verification/status?${params.toString()}`);
      if (!res.ok) return { phoneVerified: false, emailVerified: false };
      return await res.json();
    } catch {
      return { phoneVerified: false, emailVerified: false };
    }
  }
}

export const verificationApiClient = new VerificationApiClient();
