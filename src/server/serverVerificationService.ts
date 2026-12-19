/**
 * PRAIAPAY — Serviço de Verificação Executado 100% no Servidor (Backend)
 * 
 * Regras Obrigatórias de Segurança:
 * 1. Geração Criptográfica Segura: Códigos de 6 dígitos gerados via `crypto.randomInt` no Node.js.
 * 2. Armazenamento Seguro: O código em texto puro NUNCA é salvo no banco/memória. Apenas o hash SHA-256 com salt.
 * 3. Validade Curta: 5 minutos (300 segundos).
 * 4. Invalidação de Uso Único: O código é imediatamente invalidado após a primeira conferência bem-sucedida.
 * 5. Limite de Tentativas: Máximo de 3 tentativas incorretas antes do cancelamento do código por segurança.
 * 6. Intervalo de Reenvio: Cooldown de 60 segundos entre solicitações.
 * 7. Token de Autorização do Servidor: Apenas o servidor emite o token assinado via HMAC-SHA256.
 *    O navegador NÃO pode gerar ou forjar este token.
 * 8. Zero Provedores Pagos Simulados: Se o provedor não estiver conectado, o envio real é suspenso com erro claro.
 */

import crypto from 'node:crypto';
import { IVerificationStorage } from './storage/IVerificationStorage.js';
import { MemoryVerificationStorage } from './storage/MemoryVerificationStorage.js';
import { SqliteVerificationStorage } from './storage/SqliteVerificationStorage.js';
import { VerificationStorageFactory } from './storage/verificationStorageFactory.js';
import {
  MIN_SERVER_SECRET_LENGTH,
  validateServerSecretValue,
} from './utils/serverSecrets.js';
import {
  OtpChannel,
  OtpDeliveryStatus,
  SecureVerificationRecord,
  SendEmailVerificationRequest,
  SendEmailVerificationResult,
  SendOtpRequest,
  SendOtpResult,
  VerificationTargetType,
  VerifyEmailCodeRequest,
  VerifyEmailCodeResult,
  VerifyOtpRequest,
  VerifyOtpResult,
} from '../services/contactVerification/types';
import { OtpDeliveryProvider } from '../services/contactVerification/OtpDeliveryProvider';
import { SmsOtpProvider } from '../services/contactVerification/SmsOtpProvider';
import { PRAIAPAY_BRAND_NAME } from '../services/contactVerification/messageBranding';
import { MetaWhatsAppOtpProvider } from './metaWhatsAppOtpProvider.js';
import { redactSensitiveText } from './utils/sensitiveRedaction.js';
import {
  EmailDeliveryPayload,
  EmailVerificationProvider,
  EmailVerificationProviderInterface,
} from '../services/contactVerification/EmailVerificationProvider';

export interface ServerVerificationTokenPayload {
  version: number;
  targetType: VerificationTargetType;
  targetId: string;
  contactType: 'phone' | 'email';
  contactHash: string;
  contactMasked: string;
  verifiedAt: number;
  expiresAt: number;
  serverSignature: string;
}

export class ServerVerificationService {
  private storage: IVerificationStorage;
  private smsProvider: OtpDeliveryProvider;
  private whatsAppProvider: OtpDeliveryProvider;
  private emailProvider: EmailVerificationProviderInterface;

  // Segredo efêmero usado apenas em desenvolvimento/testes quando BACKEND_SESSION_SECRET não está definido
  private ephemeralDevSecret?: string;

  readonly OTP_TTL_SECONDS = 300; // 5 minutos
  readonly MAX_ATTEMPTS = 3; // 3 tentativas incorretas
  readonly RESEND_COOLDOWN_SECONDS = 60; // 60s
  readonly MAX_RESENDS = 3;
  readonly TOKEN_TTL_SECONDS = 86400; // 24 horas de validade de sessão verificada

  constructor(
    storage?: IVerificationStorage,
    customSms?: OtpDeliveryProvider,
    customWpp?: OtpDeliveryProvider,
    customEmail?: EmailVerificationProviderInterface
  ) {
    // Utiliza fábrica para resolução dinâmica por ambiente (SQLite em dev, PostgreSQL em produção)
    this.storage = storage || VerificationStorageFactory.getStorage();
    this.smsProvider = customSms || new SmsOtpProvider();
    this.whatsAppProvider = customWpp || new MetaWhatsAppOtpProvider();
    this.emailProvider = customEmail || new EmailVerificationProvider();

    // Em produção, exige segredo criptograficamente estável e forte configurado no ambiente
    if (process.env.NODE_ENV === 'production') {
      validateServerSecretValue('BACKEND_SESSION_SECRET', process.env.BACKEND_SESSION_SECRET);
    } else if (process.env.BACKEND_SESSION_SECRET?.trim()) {
      validateServerSecretValue('BACKEND_SESSION_SECRET', process.env.BACKEND_SESSION_SECRET);
    } else {
      // Em desenvolvimento e testes sem variável configurada, gera sal de alta entropia por instância
      this.ephemeralDevSecret = crypto.randomBytes(32).toString('hex');
    }
  }

  public resolveServerSecret(): string {
    const configured = process.env.BACKEND_SESSION_SECRET?.trim();
    if (configured) {
      return validateServerSecretValue('BACKEND_SESSION_SECRET', configured);
    }
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        `[FATAL_SECURITY_ERROR] Em ambiente de produção, a variável BACKEND_SESSION_SECRET é estritamente obrigatória e deve possuir no mínimo ${MIN_SERVER_SECRET_LENGTH} caracteres seguros. A geração silenciosa de segredos temporários está bloqueada por política de segurança.`
      );
    }
    if (!this.ephemeralDevSecret) {
      this.ephemeralDevSecret = crypto.randomBytes(32).toString('hex');
    }
    return this.ephemeralDevSecret;
  }

  setSmsProvider(provider: OtpDeliveryProvider) {
    this.smsProvider = provider;
  }

  setWhatsAppProvider(provider: OtpDeliveryProvider) {
    this.whatsAppProvider = provider;
  }

  setEmailProvider(provider: EmailVerificationProviderInterface) {
    this.emailProvider = provider;
  }

  isSmsAvailable(): boolean {
    return this.smsProvider ? this.smsProvider.isAvailable() : false;
  }

  isWhatsAppAvailable(): boolean {
    return this.whatsAppProvider ? this.whatsAppProvider.isAvailable() : false;
  }

  isEmailAvailable(): boolean {
    return this.emailProvider ? this.emailProvider.isAvailable() : false;
  }

  getStorage(): IVerificationStorage {
    return this.storage;
  }

  /**
   * Mascara telefone para resposta genérica segura
   */
  maskPhoneNumber(phone: string): string {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 8) return '****-****';
    const ddd = digits.length >= 10 ? `(${digits.slice(0, 2)}) ` : '';
    const last4 = digits.slice(-4);
    const firstDigit = digits.length >= 11 ? digits.slice(2, 3) : '';
    return `${ddd}${firstDigit}****-${last4}`;
  }

  /**
   * Mascara e-mail para resposta genérica segura
   */
  maskEmail(email: string): string {
    const trimmed = email.trim();
    const atIndex = trimmed.indexOf('@');
    if (atIndex <= 1) return '***@***.***';
    const local = trimmed.slice(0, atIndex);
    const domain = trimmed.slice(atIndex);
    const firstChar = local[0];
    const lastChar = local[local.length - 1];
    return `${firstChar}****${lastChar}${domain}`;
  }

  /**
   * Geração segura de código numérico de 6 dígitos no servidor
   */
  private generateSecure6DigitCode(): string {
    const num = crypto.randomInt(100000, 1000000);
    return num.toString();
  }

  private hashSha256(data: string): string {
    return crypto.createHash('sha256').update(data).digest('hex');
  }

  private computeHmacSignature(payload: string): string {
    const secret = this.resolveServerSecret();
    return crypto.createHmac('sha256', secret).update(payload).digest('hex');
  }

  /**
   * Emite um token de autorização assinado pelo servidor
   */
  generateServerToken(
    targetType: VerificationTargetType,
    targetId: string,
    contactType: 'phone' | 'email',
    contactHash: string,
    contactMasked: string,
    verifiedAt: number
  ): ServerVerificationTokenPayload {
    const expiresAt = verifiedAt + this.TOKEN_TTL_SECONDS * 1000;
    const rawData = `praiapay::${targetType}::${targetId}::${contactType}::${contactHash}::${verifiedAt}::${expiresAt}`;
    const serverSignature = this.computeHmacSignature(rawData);

    return {
      version: 1,
      targetType,
      targetId,
      contactType,
      contactHash,
      contactMasked,
      verifiedAt,
      expiresAt,
      serverSignature,
    };
  }

  /**
   * Valida um token de autorização do servidor (anti-tampering de localStorage)
   */
  validateServerToken(
    token: unknown,
    expectedTargetType?: VerificationTargetType,
    expectedTargetId?: string
  ): { isValid: boolean; reason?: string; payload?: ServerVerificationTokenPayload } {
    if (!token || typeof token !== 'object') {
      return { isValid: false, reason: 'Token ausente ou formato inválido.' };
    }

    const t = token as ServerVerificationTokenPayload;
    if (!t.serverSignature || !t.targetType || !t.targetId || !t.contactHash || !t.verifiedAt || !t.expiresAt) {
      return { isValid: false, reason: 'Campos obrigatórios ausentes no token do servidor.' };
    }

    // Isolamento estrito entre clientes e quiosques
    if (expectedTargetType && t.targetType !== expectedTargetType) {
      return { isValid: false, reason: 'Isolamento violado: o tipo de alvo não corresponde ao token.' };
    }

    if (expectedTargetId && t.targetId !== expectedTargetId) {
      return { isValid: false, reason: 'Identificador de alvo divergente.' };
    }

    // Expiração
    if (Date.now() > t.expiresAt) {
      return { isValid: false, reason: 'Token de verificação expirado no servidor.' };
    }

    if (t.contactType !== 'phone' && t.contactType !== 'email') {
      return { isValid: false, reason: 'Tipo de contato inválido no token do servidor.' };
    }

    if (!t.contactHash || typeof t.contactHash !== 'string' || t.contactHash.length < 8) {
      return { isValid: false, reason: 'Hash de contato inválido no token do servidor.' };
    }

    // Validação da assinatura matemática HMAC exclusiva do servidor
    const rawData = `praiapay::${t.targetType}::${t.targetId}::${t.contactType}::${t.contactHash}::${t.verifiedAt}::${t.expiresAt}`;
    const expectedSig = this.computeHmacSignature(rawData);

    // Comparação de tempo constante (timing-safe) imune a ataques de canal lateral
    const expectedBuf = Buffer.from(expectedSig, 'utf-8');
    const actualBuf = Buffer.from(t.serverSignature, 'utf-8');
    if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      return { isValid: false, reason: 'Assinatura inválida: tentativa de falsificação ou adulteração detectada.' };
    }

    return { isValid: true, payload: t };
  }

  /**
   * Envia código OTP via SMS ou WhatsApp no servidor
   */
  async sendOtp(request: SendOtpRequest): Promise<SendOtpResult> {
    const { targetType, targetId, phoneNumber, channel, clientIp } = request;
    const cleanDigits = phoneNumber.replace(/\D/g, '');

    // Validação de formato (DDD + 8 ou 9 dígitos no Brasil)
    if (cleanDigits.length < 10 || cleanDigits.length > 11) {
      return {
        success: false,
        verificationId: '',
        channel,
        destinationMasked: this.maskPhoneNumber(phoneNumber),
        expiresInSeconds: 0,
        resendAvailableInSeconds: 0,
        errorCode: 'INVALID_PHONE_NUMBER',
        errorMessage: 'Número de telefone inválido. Informe DDD + 8 ou 9 dígitos.',
      };
    }

    // Proteção de Rate Limit por Destinatário (telefone normalizado)
    const phoneHash = this.hashSha256(cleanDigits);
    const phoneLimit = await this.storage.checkRateLimit(`phone_dest::${phoneHash}`, 5, 60);
    if (!phoneLimit.isAllowed) {
      return {
        success: false,
        verificationId: '',
        channel,
        destinationMasked: this.maskPhoneNumber(phoneNumber),
        expiresInSeconds: 0,
        resendAvailableInSeconds: phoneLimit.resetInSeconds,
        errorCode: 'RATE_LIMIT_EXCEEDED',
        errorMessage: 'Muitas solicitações para este número de telefone. Aguarde um minuto.',
      };
    }

    // Proteção de Rate Limit por IP (se disponível)
    if (clientIp) {
      const ipLimit = await this.storage.checkRateLimit(`ip::${clientIp}`, 10, 60);
      if (!ipLimit.isAllowed) {
        return {
          success: false,
          verificationId: '',
          channel,
          destinationMasked: this.maskPhoneNumber(phoneNumber),
          expiresInSeconds: 0,
          resendAvailableInSeconds: ipLimit.resetInSeconds,
          errorCode: 'RATE_LIMIT_EXCEEDED',
          errorMessage: 'Muitas tentativas a partir deste IP. Aguarde um minuto.',
        };
      }
    }

    const provider = channel === 'whatsapp' ? this.whatsAppProvider : this.smsProvider;
    const isRealProviderConfigured = provider.isAvailable();
    const isProduction = process.env.NODE_ENV === 'production';

    // Regra mandatória: em ambiente de produção, a ausência de provedor bloqueia estritamente o envio
    if (!isRealProviderConfigured && isProduction) {
      return {
        success: false,
        verificationId: '',
        channel,
        destinationMasked: this.maskPhoneNumber(phoneNumber),
        expiresInSeconds: 0,
        resendAvailableInSeconds: 0,
        errorCode: 'PROVIDER_NOT_CONFIGURED',
        errorMessage: `A verificação por ${channel.toUpperCase()} não está configurada no servidor. Nenhum provedor ativo foi definido.`,
      };
    }

    // Consulta registro anterior para checar cooldown e contagem de reenvios
    const existing = await this.storage.getActiveRecord(targetType, targetId, channel);
    const now = Date.now();

    if (existing) {
      const elapsed = Math.floor((now - existing.lastSentAt) / 1000);
      if (elapsed < this.RESEND_COOLDOWN_SECONDS) {
        const remaining = this.RESEND_COOLDOWN_SECONDS - elapsed;
        return {
          success: false,
          verificationId: existing.id,
          channel,
          destinationMasked: existing.destinationMasked,
          expiresInSeconds: Math.max(0, Math.floor((existing.expiresAt - now) / 1000)),
          resendAvailableInSeconds: remaining,
          errorCode: 'RESEND_COOLDOWN_ACTIVE',
          errorMessage: `Aguarde ${remaining} segundos antes de solicitar um novo código.`,
        };
      }

      if (existing.resendCount >= this.MAX_RESENDS) {
        return {
          success: false,
          verificationId: existing.id,
          channel,
          destinationMasked: existing.destinationMasked,
          expiresInSeconds: Math.max(0, Math.floor((existing.expiresAt - now) / 1000)),
          resendAvailableInSeconds: 0,
          errorCode: 'RATE_LIMIT_EXCEEDED',
          errorMessage: 'Limite máximo de reenvios excedido para esta sessão. Tente novamente mais tarde.',
        };
      }
    }

    // Invalida códigos ativos anteriores
    await this.storage.invalidatePreviousRecords(targetType, targetId, channel);

    // Geração no servidor (código dinâmico de 6 dígitos via crypto.randomInt)
    const rawCode = this.generateSecure6DigitCode();
    const salt = crypto.randomBytes(16).toString('hex');
    const codeHash = this.hashSha256(`${salt}:${rawCode}`);
    const verificationId = `srv_v_${now}_${crypto.randomBytes(4).toString('hex')}`;
    const destinationMasked = this.maskPhoneNumber(phoneNumber);
    const resendCount = existing ? existing.resendCount + 1 : 0;

    let externalMessageId: string | undefined;
    let providerName: string | undefined;
    let deliveryStatus: OtpDeliveryStatus = isProduction || isRealProviderConfigured ? 'not_applicable' : 'simulated';
    let deliveryStatusUpdatedAt: number | undefined = now;

    // Despacho pelo provedor externo apenas se configurado
    if (isRealProviderConfigured) {
      const dispatchResult = await provider.dispatchOtp({
        destinationPhoneNumber: cleanDigits,
        code: rawCode,
        ttlMinutes: 5,
        appName: PRAIAPAY_BRAND_NAME,
      });

      if (!dispatchResult.delivered) {
        return {
          success: false,
          verificationId: '',
          channel,
          destinationMasked,
          expiresInSeconds: 0,
          resendAvailableInSeconds: 0,
          errorCode: 'PROVIDER_UNAVAILABLE',
          errorMessage: dispatchResult.errorMessage || 'Falha na entrega do código pelo gateway configurado.',
        };
      }

      externalMessageId = dispatchResult.externalMessageId?.trim() || undefined;
      providerName = dispatchResult.providerName || (channel === 'whatsapp' ? 'meta_cloud_api' : 'sms');
      // HTTP 2xx + wamid significa apenas aceite pela API do provedor (nunca confirmação de entrega)
      deliveryStatus = externalMessageId ? 'accepted_by_provider' : 'not_applicable';
      deliveryStatusUpdatedAt = Date.now();

      console.log(
        '[OTP_PROVIDER_ACCEPTED]',
        JSON.stringify({
          verificationId,
          channel,
          providerName,
          deliveryStatus,
          externalMessageId: externalMessageId ? redactSensitiveText(externalMessageId) : null,
        })
      );
    } else if (!isProduction) {
      providerName = 'simulated';
      deliveryStatus = 'simulated';
    }

    // Salva registro seguro no servidor (NUNCA salva rawCode no banco)
    const newRecord: SecureVerificationRecord = {
      id: verificationId,
      targetType,
      targetId,
      channel,
      destinationHash: this.hashSha256(cleanDigits),
      destinationMasked,
      codeHash,
      salt,
      createdAt: now,
      expiresAt: now + this.OTP_TTL_SECONDS * 1000,
      consumed: false,
      attemptsCount: 0,
      maxAttempts: this.MAX_ATTEMPTS,
      resendCount,
      lastSentAt: now,
      cooldownSeconds: this.RESEND_COOLDOWN_SECONDS,
      externalMessageId,
      providerName,
      deliveryStatus,
      deliveryStatusUpdatedAt,
    };

    await this.storage.saveRecord(newRecord);

    const isSimulated = !isProduction && !isRealProviderConfigured;

    return {
      success: true,
      verificationId,
      channel,
      destinationMasked,
      expiresInSeconds: this.OTP_TTL_SECONDS,
      resendAvailableInSeconds: this.RESEND_COOLDOWN_SECONDS,
      deliveryStatus,
      isSimulated,
      devTestCode: isSimulated ? rawCode : undefined,
    };
  }

  /**
   * Valida código OTP no servidor
   */
  async verifyOtp(request: VerifyOtpRequest): Promise<VerifyOtpResult & { serverToken?: ServerVerificationTokenPayload }> {
    const { targetType, targetId, verificationId, code } = request;
    const now = Date.now();

    const record = await this.storage.getRecord(verificationId);

    if (!record) {
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        channel: 'sms',
        remainingAttempts: 0,
        errorCode: 'SESSION_NOT_FOUND',
        errorMessage: 'Sessão de verificação não encontrada no servidor ou expirada.',
      };
    }

    // Isolamento estrito
    if (record.targetType !== targetType) {
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        channel: (record.channel as OtpChannel) || 'sms',
        remainingAttempts: 0,
        errorCode: 'TARGET_TYPE_MISMATCH',
        errorMessage: 'Isolamento de segurança violado: tipo de alvo incompatível.',
      };
    }

    if (record.targetId !== targetId) {
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        channel: (record.channel as OtpChannel) || 'sms',
        remainingAttempts: 0,
        errorCode: 'SESSION_NOT_FOUND',
        errorMessage: 'Identificador de alvo incorreto.',
      };
    }

    const channel = (record.channel as OtpChannel) || 'sms';

    // 1. Já consumido (uso único)
    if (record.consumed) {
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        channel,
        remainingAttempts: 0,
        errorCode: 'CODE_ALREADY_USED',
        errorMessage: 'Este código já foi utilizado anteriormente no servidor.',
      };
    }

    // 2. Expirado (5 minutos)
    if (now > record.expiresAt) {
      record.consumed = true;
      record.consumedAt = now;
      await this.storage.saveRecord(record);
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        channel,
        remainingAttempts: 0,
        errorCode: 'CODE_EXPIRED',
        errorMessage: 'O código de verificação expirou no servidor. Solicite um novo código.',
      };
    }

    // 3. Limite de tentativas incorretas
    if (record.attemptsCount >= record.maxAttempts) {
      record.consumed = true;
      record.consumedAt = now;
      await this.storage.saveRecord(record);
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        channel,
        remainingAttempts: 0,
        errorCode: 'MAX_ATTEMPTS_EXCEEDED',
        errorMessage: 'Limite de tentativas incorretas excedido. Código cancelado por segurança.',
      };
    }

    // 4. Confronta o Hash SHA-256
    const computedHash = this.hashSha256(`${record.salt}:${code.trim()}`);
    if (computedHash !== record.codeHash) {
      record.attemptsCount += 1;
      const remaining = Math.max(0, record.maxAttempts - record.attemptsCount);

      if (remaining === 0) {
        record.consumed = true;
        record.consumedAt = now;
      }
      await this.storage.saveRecord(record);

      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        channel,
        remainingAttempts: remaining,
        errorCode: remaining === 0 ? 'MAX_ATTEMPTS_EXCEEDED' : 'CODE_INVALID',
        errorMessage: remaining === 0
          ? 'Limite de tentativas incorretas excedido. Solicite um novo código.'
          : `Código incorreto. Você ainda tem ${remaining} tentativa(s).`,
      };
    }

    // 5. Sucesso: invalidação imediata e emissão do Server Token
    record.consumed = true;
    record.consumedAt = now;
    await this.storage.saveRecord(record);

    const serverToken = this.generateServerToken(
      targetType,
      targetId,
      'phone',
      record.destinationHash,
      record.destinationMasked,
      now
    );

    // Registra a sessão verificada no servidor
    await this.storage.saveVerifiedSession({
      targetType,
      targetId,
      contactType: 'phone',
      contactHash: record.destinationHash,
      contactMasked: record.destinationMasked,
      verifiedAt: now,
      expiresAt: serverToken.expiresAt,
      serverSignature: serverToken.serverSignature,
    });

    return {
      success: true,
      verified: true,
      targetType,
      targetId,
      channel,
      remainingAttempts: record.maxAttempts - record.attemptsCount,
      serverToken,
    };
  }

  /**
   * Envia verificação de e-mail no servidor
   */
  async sendEmailVerification(request: SendEmailVerificationRequest): Promise<SendEmailVerificationResult> {
    const { targetType, targetId, email, clientIp } = request;
    const cleanEmail = email.trim().toLowerCase();

    if (!cleanEmail.includes('@') || !cleanEmail.includes('.')) {
      return {
        success: false,
        verificationId: '',
        destinationMasked: this.maskEmail(cleanEmail),
        expiresInSeconds: 0,
        resendAvailableInSeconds: 0,
        errorCode: 'INVALID_EMAIL',
        errorMessage: 'Endereço de e-mail inválido.',
      };
    }

    // Proteção de Rate Limit por Destinatário (e-mail normalizado)
    const emailHash = this.hashSha256(cleanEmail);
    const emailLimit = await this.storage.checkRateLimit(`email_dest::${emailHash}`, 5, 60);
    if (!emailLimit.isAllowed) {
      return {
        success: false,
        verificationId: '',
        destinationMasked: this.maskEmail(cleanEmail),
        expiresInSeconds: 0,
        resendAvailableInSeconds: emailLimit.resetInSeconds,
        errorCode: 'RATE_LIMIT_EXCEEDED',
        errorMessage: 'Muitas solicitações para este endereço de e-mail. Aguarde um minuto.',
      };
    }

    if (clientIp) {
      const ipLimit = await this.storage.checkRateLimit(`ip::${clientIp}`, 10, 60);
      if (!ipLimit.isAllowed) {
        return {
          success: false,
          verificationId: '',
          destinationMasked: this.maskEmail(cleanEmail),
          expiresInSeconds: 0,
          resendAvailableInSeconds: ipLimit.resetInSeconds,
          errorCode: 'RATE_LIMIT_EXCEEDED',
          errorMessage: 'Muitas requisições deste IP. Aguarde um minuto.',
        };
      }
    }

    const isRealProviderConfigured = this.emailProvider.isAvailable();
    const isProduction = process.env.NODE_ENV === 'production';

    // Regra mandatória: em ambiente de produção, ausência de provedor configurado bloqueia o envio
    if (!isRealProviderConfigured && isProduction) {
      return {
        success: false,
        verificationId: '',
        destinationMasked: this.maskEmail(cleanEmail),
        expiresInSeconds: 0,
        resendAvailableInSeconds: 0,
        errorCode: 'PROVIDER_NOT_CONFIGURED',
        errorMessage: 'A verificação por E-mail não está configurada no servidor.',
      };
    }

    const existing = await this.storage.getActiveRecord(targetType, targetId, 'email');
    const now = Date.now();

    if (existing) {
      const elapsed = Math.floor((now - existing.lastSentAt) / 1000);
      if (elapsed < this.RESEND_COOLDOWN_SECONDS) {
        const remaining = this.RESEND_COOLDOWN_SECONDS - elapsed;
        return {
          success: false,
          verificationId: existing.id,
          destinationMasked: existing.destinationMasked,
          expiresInSeconds: Math.max(0, Math.floor((existing.expiresAt - now) / 1000)),
          resendAvailableInSeconds: remaining,
          errorCode: 'RESEND_COOLDOWN_ACTIVE',
          errorMessage: `Aguarde ${remaining} segundos antes de solicitar um novo e-mail.`,
        };
      }
    }

    await this.storage.invalidatePreviousRecords(targetType, targetId, 'email');

    const rawCode = this.generateSecure6DigitCode();
    const salt = crypto.randomBytes(16).toString('hex');
    const codeHash = this.hashSha256(`${salt}:${rawCode}`);
    const verificationId = `srv_em_${now}_${crypto.randomBytes(4).toString('hex')}`;
    const destinationMasked = this.maskEmail(cleanEmail);
    const resendCount = existing ? existing.resendCount + 1 : 0;

    // Despacho pelo gateway de e-mail apenas se configurado
    if (isRealProviderConfigured) {
      const payload: EmailDeliveryPayload = {
        destinationEmail: cleanEmail,
        code: rawCode,
        verificationLink: `https://app.praiapay.com.br/verify-email?token=${verificationId}`,
        ttlMinutes: 5,
      };

      const dispatchResult = await this.emailProvider.dispatchEmail(payload);
      if (!dispatchResult.delivered) {
        return {
          success: false,
          verificationId: '',
          destinationMasked,
          expiresInSeconds: 0,
          resendAvailableInSeconds: 0,
          errorCode: 'PROVIDER_UNAVAILABLE',
          errorMessage: dispatchResult.errorMessage || 'Falha no envio de e-mail pelo gateway.',
        };
      }
    }

    const newRecord: SecureVerificationRecord = {
      id: verificationId,
      targetType,
      targetId,
      channel: 'email',
      destinationHash: this.hashSha256(cleanEmail),
      destinationMasked,
      codeHash,
      salt,
      createdAt: now,
      expiresAt: now + this.OTP_TTL_SECONDS * 1000,
      consumed: false,
      attemptsCount: 0,
      maxAttempts: this.MAX_ATTEMPTS,
      resendCount,
      lastSentAt: now,
      cooldownSeconds: this.RESEND_COOLDOWN_SECONDS,
    };

    await this.storage.saveRecord(newRecord);

    const isSimulated = !isProduction && !isRealProviderConfigured;

    return {
      success: true,
      verificationId,
      destinationMasked,
      expiresInSeconds: this.OTP_TTL_SECONDS,
      resendAvailableInSeconds: this.RESEND_COOLDOWN_SECONDS,
      isSimulated,
      devTestCode: isSimulated ? rawCode : undefined,
    };
  }

  /**
   * Valida código de e-mail no servidor
   */
  async verifyEmailCode(
    request: VerifyEmailCodeRequest
  ): Promise<VerifyEmailCodeResult & { serverToken?: ServerVerificationTokenPayload }> {
    const { targetType, targetId, verificationId, code } = request;
    const now = Date.now();

    const record = await this.storage.getRecord(verificationId);
    if (!record) {
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        remainingAttempts: 0,
        errorCode: 'SESSION_NOT_FOUND',
        errorMessage: 'Sessão de verificação de e-mail não encontrada no servidor.',
      };
    }

    if (record.targetType !== targetType) {
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        remainingAttempts: 0,
        errorCode: 'TARGET_TYPE_MISMATCH',
        errorMessage: 'Isolamento de segurança violado: tipo de alvo incompatível.',
      };
    }

    if (record.targetId !== targetId) {
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        remainingAttempts: 0,
        errorCode: 'SESSION_NOT_FOUND',
        errorMessage: 'Identificador de alvo incorreto.',
      };
    }

    if (record.consumed) {
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        remainingAttempts: 0,
        errorCode: 'CODE_ALREADY_USED',
        errorMessage: 'Este código de e-mail já foi utilizado anteriormente no servidor.',
      };
    }

    if (now > record.expiresAt) {
      record.consumed = true;
      record.consumedAt = now;
      await this.storage.saveRecord(record);
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        remainingAttempts: 0,
        errorCode: 'CODE_EXPIRED',
        errorMessage: 'O código de verificação expirou no servidor.',
      };
    }

    if (record.attemptsCount >= record.maxAttempts) {
      record.consumed = true;
      record.consumedAt = now;
      await this.storage.saveRecord(record);
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        remainingAttempts: 0,
        errorCode: 'MAX_ATTEMPTS_EXCEEDED',
        errorMessage: 'Limite de tentativas incorretas excedido.',
      };
    }

    const computedHash = this.hashSha256(`${record.salt}:${code.trim()}`);
    if (computedHash !== record.codeHash) {
      record.attemptsCount += 1;
      const remaining = Math.max(0, record.maxAttempts - record.attemptsCount);
      if (remaining === 0) {
        record.consumed = true;
        record.consumedAt = now;
      }
      await this.storage.saveRecord(record);

      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        remainingAttempts: remaining,
        errorCode: remaining === 0 ? 'MAX_ATTEMPTS_EXCEEDED' : 'CODE_INVALID',
        errorMessage: remaining === 0 ? 'Limite de tentativas excedido.' : `Código incorreto. ${remaining} tentativa(s) restante(s).`,
      };
    }

    record.consumed = true;
    record.consumedAt = now;
    await this.storage.saveRecord(record);

    const serverToken = this.generateServerToken(
      targetType,
      targetId,
      'email',
      record.destinationHash,
      record.destinationMasked,
      now
    );

    await this.storage.saveVerifiedSession({
      targetType,
      targetId,
      contactType: 'email',
      contactHash: record.destinationHash,
      contactMasked: record.destinationMasked,
      verifiedAt: now,
      expiresAt: serverToken.expiresAt,
      serverSignature: serverToken.serverSignature,
    });

    return {
      success: true,
      verified: true,
      targetType,
      targetId,
      remainingAttempts: record.maxAttempts - record.attemptsCount,
      serverToken,
    };
  }

  /**
   * Consulta status resumido de verificação no servidor (apenas sinalizadores booleanos, sem segredos ou provas)
   */
  async getStatus(targetType: VerificationTargetType, targetId: string): Promise<{
    phoneVerified: boolean;
    emailVerified: boolean;
  }> {
    const phoneSession = await this.storage.getVerifiedSession(targetType, targetId, 'phone');
    const emailSession = await this.storage.getVerifiedSession(targetType, targetId, 'email');

    return {
      phoneVerified: Boolean(phoneSession && Date.now() <= phoneSession.expiresAt),
      emailVerified: Boolean(emailSession && Date.now() <= emailSession.expiresAt),
    };
  }

  /**
   * Controle de taxa persistente para endpoints de verificação (OTP verify, e-mail verify, token validate).
   */
  async checkEndpointRateLimit(
    scope: 'otp_verify' | 'email_verify' | 'token_validate',
    clientIp: string,
    maxRequests: number,
    windowSeconds: number
  ): Promise<{ isAllowed: boolean; remaining: number; resetInSeconds: number }> {
    const cleanIp = (clientIp || '127.0.0.1').trim() || '127.0.0.1';
    return this.storage.checkRateLimit(`endpoint:${scope}:ip:${cleanIp}`, maxRequests, windowSeconds);
  }
}

// Singleton no processo backend
export const serverVerificationService = new ServerVerificationService();
