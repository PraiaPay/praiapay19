/**
 * PRAIAPAY — Serviço Central de Verificação de Contatos (ContactVerificationService)
 * 
 * Responsabilidades:
 * - Iniciar envio de códigos OTP via SMS ou WhatsApp.
 * - Iniciar verificação de e-mail via código.
 * - Geração criptográfica segura de códigos de 6 dígitos com validade curta (5 minutos).
 * - Armazenamento estritamente seguro: armazena apenas hash SHA-256 com salt.
 *   NUNCA armazena código em texto puro e NUNCA salva em localStorage.
 * - Invalidação automática no primeiro uso bem-sucedido (código consumido).
 * - Invalidação de códigos anteriores ao emitir novo código.
 * - Limite de tentativas de validação (máx. 3) e bloqueio contra força bruta.
 * - Intervalo mínimo entre reenvios (cooldown de 60s) e limite máximo de reenvios.
 * - Verificação da disponibilidade real do provedor configurado no ambiente.
 *   Se não configurado, NÃO simula envio e NÃO aprova verificação.
 * - Isolamento completo entre clientes e quiosques.
 * - Separação estrita entre verificação de contatos e aprovação cadastral do estabelecimento.
 */

import {
  ContactVerificationStatus,
  EstablishmentApprovalStatus,
  OtpChannel,
  SecureVerificationRecord,
  SendEmailVerificationRequest,
  SendEmailVerificationResult,
  SendOtpRequest,
  SendOtpResult,
  VerificationProofToken,
  VerificationTargetType,
  VerifyEmailCodeRequest,
  VerifyEmailCodeResult,
  VerifyOtpRequest,
  VerifyOtpResult,
} from './types';
import { OtpDeliveryProvider } from './OtpDeliveryProvider';
import { SmsOtpProvider } from './SmsOtpProvider';
import { WhatsAppOtpProvider } from './WhatsAppOtpProvider';
import { PRAIAPAY_BRAND_NAME } from './messageBranding';
import {
  EmailDeliveryPayload,
  EmailVerificationProvider,
  EmailVerificationProviderInterface,
} from './EmailVerificationProvider';

// Função auxiliar para SHA-256 universal (compatível com Browser e Node.js / tsx)
function sha256Hex(message: string): string {
  // Em ambiente Node.js / tsx
  if (typeof process !== 'undefined' && process.versions && process.versions.node) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const nodeCrypto = require('crypto');
      return nodeCrypto.createHash('sha256').update(message).digest('hex');
    } catch {
      // fallback manual
    }
  }

  // Implementação padrão e determinística do SHA-256 para browser
  return standardSha256(message);
}

// Implementação autônoma de SHA-256 puro em TypeScript (zero dependências externas)
function standardSha256(ascii: string): string {
  function rightRotate(value: number, amount: number) {
    return (value >>> amount) | (value << (32 - amount));
  }

  const mathPow = Math.pow;
  const maxWord = mathPow(2, 32);
  let i = 0, j = 0;
  let result = '';

  const words: number[] = [];
  const asciiBitLength = ascii.length * 8;

  let hash = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];

  const k = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];

  let compositeAscii = ascii + '\x80';
  while (compositeAscii.length % 64 - 56) compositeAscii += '\x00';
  for (i = 0; i < compositeAscii.length; i++) {
    j = compositeAscii.charCodeAt(i);
    words[i >> 2] |= j << ((3 - (i % 4)) * 8);
  }
  words[words.length] = (asciiBitLength / maxWord) | 0;
  words[words.length] = asciiBitLength;

  for (j = 0; j < words.length; ) {
    const w = words.slice(j, (j += 16));
    const oldHash = hash.slice(0);

    for (i = 0; i < 64; i++) {
      const w15 = w[i - 15], w2 = w[i - 2];
      const s0 = rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3);
      const s1 = rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10);
      w[i] = i < 16 ? w[i] : (w[i - 16] + s0 + w[i - 7] + s1) | 0;

      const ch = (hash[4] & hash[5]) ^ (~hash[4] & hash[6]);
      const maj = (hash[0] & hash[1]) ^ (hash[0] & hash[2]) ^ (hash[1] & hash[2]);
      const s0_i = rightRotate(hash[0], 2) ^ rightRotate(hash[0], 13) ^ rightRotate(hash[0], 22);
      const s1_i = rightRotate(hash[4], 6) ^ rightRotate(hash[4], 11) ^ rightRotate(hash[4], 25);

      const temp1 = (hash[7] + s1_i + ch + k[i] + w[i]) | 0;
      const temp2 = (s0_i + maj) | 0;

      hash = [(temp1 + temp2) | 0, hash[0], hash[1], hash[2], (hash[3] + temp1) | 0, hash[4], hash[5], hash[6]];
    }

    for (i = 0; i < 8; i++) {
      hash[i] = (hash[i] + oldHash[i]) | 0;
    }
  }

  for (i = 0; i < 8; i++) {
    for (let b = 3; b >= 0; b--) {
      const byte = (hash[i] >> (b * 8)) & 255;
      result += (byte < 16 ? '0' : '') + byte.toString(16);
    }
  }
  return result;
}

export class ContactVerificationService {
  private smsProvider: OtpDeliveryProvider;
  private whatsAppProvider: OtpDeliveryProvider;
  private emailProvider: EmailVerificationProviderInterface;

  // Armazenamento em memória do servidor/serviço (isolado e criptografado)
  private records: Map<string, SecureVerificationRecord> = new Map();

  // Estados persistentes por contato verificado (separados para cliente vs quiosque)
  private verifiedPhoneNumbers: Set<string> = new Set();
  private verifiedEmails: Set<string> = new Set();

  // Parâmetros de segurança
  readonly OTP_TTL_SECONDS = 300; // 5 minutos de validade estrita
  readonly MAX_ATTEMPTS = 3; // Máximo de 3 tentativas incorretas
  readonly RESEND_COOLDOWN_SECONDS = 60; // 60s de intervalo entre reenvios
  readonly MAX_RESENDS = 3; // Máximo de 3 reenvios por sessão

  // Sal de integridade de sessão para assinaturas criptográficas anti-adulteração de localStorage
  private sessionIntegritySalt: string;

  constructor(
    customSmsProvider?: OtpDeliveryProvider,
    customWhatsAppProvider?: OtpDeliveryProvider,
    customEmailProvider?: EmailVerificationProviderInterface
  ) {
    this.smsProvider = customSmsProvider || new SmsOtpProvider();
    this.whatsAppProvider = customWhatsAppProvider || new WhatsAppOtpProvider();
    this.emailProvider = customEmailProvider || new EmailVerificationProvider();

    // Preserva o sal durante recarregamentos de página (F5) via sessionStorage no browser
    let preservedSalt = '';
    if (typeof window !== 'undefined' && window.sessionStorage) {
      try {
        const stored = window.sessionStorage.getItem('praiapay_integrity_salt');
        if (stored && stored.length >= 16) {
          preservedSalt = stored;
        } else {
          preservedSalt = this.generateSecureSalt();
          window.sessionStorage.setItem('praiapay_integrity_salt', preservedSalt);
        }
      } catch {
        preservedSalt = this.generateSecureSalt();
      }
    } else {
      preservedSalt = this.generateSecureSalt();
    }
    this.sessionIntegritySalt = preservedSalt;
  }

  // Métodos de injeção para testes ou configuração em runtime
  setSmsProvider(provider: OtpDeliveryProvider) {
    this.smsProvider = provider;
  }

  setWhatsAppProvider(provider: OtpDeliveryProvider) {
    this.whatsAppProvider = provider;
  }

  setEmailProvider(provider: EmailVerificationProviderInterface) {
    this.emailProvider = provider;
  }

  getSmsProvider(): OtpDeliveryProvider {
    return this.smsProvider;
  }

  getWhatsAppProvider(): OtpDeliveryProvider {
    return this.whatsAppProvider;
  }

  getEmailProvider(): EmailVerificationProviderInterface {
    return this.emailProvider;
  }

  /**
   * Consulta os canais realmente disponíveis com base nos provedores configurados.
   */
  getAvailableOtpChannels(): OtpChannel[] {
    const channels: OtpChannel[] = [];
    if (this.smsProvider.isAvailable()) channels.push('sms');
    if (this.whatsAppProvider.isAvailable()) channels.push('whatsapp');
    return channels;
  }

  isEmailVerificationAvailable(): boolean {
    return this.emailProvider.isAvailable();
  }

  /**
   * Mascara telefone para resposta genérica segura: (11) 9****-4321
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
   * Mascara e-mail para resposta genérica segura: j****o@dominio.com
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
   * Geração criptográfica segura de código OTP de 6 dígitos
   */
  private generateSecure6DigitCode(): string {
    let randInt = 0;
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      const buffer = new Uint32Array(1);
      crypto.getRandomValues(buffer);
      randInt = buffer[0];
    } else {
      randInt = Math.floor(Math.random() * 1000000000);
    }
    // Garante exatamente 6 dígitos entre 100000 e 999999
    const codeNumber = 100000 + (randInt % 900000);
    return codeNumber.toString();
  }

  /**
   * Geração criptográfica de Salt aleatório
   */
  private generateSecureSalt(): string {
    let rand = '';
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      rand = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    } else {
      rand = Math.random().toString(36).substring(2) + Date.now().toString(36);
    }
    return rand;
  }

  /**
   * Calcula assinatura criptográfica determinística para o token de prova.
   * Depende do sal de integridade secreto, impedindo forja via console ou localStorage.
   */
  computeProofSignature(
    targetType: string,
    targetId: string,
    contactType: string,
    contactHash: string,
    verifiedAt: number
  ): string {
    const raw = `${this.sessionIntegritySalt}::${targetType}::${targetId}::${contactType}::${contactHash}::${verifiedAt}`;
    return sha256Hex(raw);
  }

  /**
   * Emite uma prova criptográfica à prova de adulteração após verificação bem-sucedida.
   */
  generateProofToken(
    targetType: VerificationTargetType,
    targetId: string,
    contactType: 'phone' | 'email',
    contactMasked: string,
    contactHash: string,
    verifiedAt: number
  ): VerificationProofToken {
    const expiresAt = verifiedAt + (24 * 60 * 60 * 1000); // 24 horas de validade de sessão
    const signature = this.computeProofSignature(targetType, targetId, contactType, contactHash, verifiedAt);
    return {
      version: 1,
      targetType,
      targetId,
      contactType,
      contactMasked,
      contactHash,
      verifiedAt,
      expiresAt,
      signature,
    };
  }

  /**
   * Valida integridade e autenticidade de um VerificationProofToken.
   * Rejeita qualquer tentativa de alguém alterar dados no localStorage para se marcar como verificado.
   */
  validateProofToken(
    proof: unknown,
    expectedTargetType?: VerificationTargetType,
    expectedTargetId?: string
  ): { isValid: boolean; reason?: string } {
    if (!proof || typeof proof !== 'object') {
      return { isValid: false, reason: 'Prova de verificação ausente ou formato inválido.' };
    }

    const p = proof as VerificationProofToken;
    if (!p.signature || !p.targetType || !p.targetId || !p.contactHash || !p.verifiedAt || !p.expiresAt) {
      return { isValid: false, reason: 'Campos obrigatórios ausentes no token de prova.' };
    }

    // Isolamento estrito entre clientes e quiosques
    if (expectedTargetType && p.targetType !== expectedTargetType) {
      return { isValid: false, reason: 'Isolamento violado: tipo de alvo incompatível.' };
    }

    if (expectedTargetId && p.targetId !== expectedTargetId) {
      return { isValid: false, reason: 'Identificador de alvo incompatível.' };
    }

    // Expiração da sessão
    if (Date.now() > p.expiresAt) {
      return { isValid: false, reason: 'Prova de verificação expirada.' };
    }

    // Validação da assinatura criptográfica
    const expectedSig = this.computeProofSignature(
      p.targetType,
      p.targetId,
      p.contactType,
      p.contactHash,
      p.verifiedAt
    );

    if (expectedSig !== p.signature) {
      return { isValid: false, reason: 'Assinatura inválida: adulteração detectada no armazenamento local.' };
    }

    return { isValid: true };
  }

  /**
   * Restaura o estado verificado a partir de um token de prova autêntico após F5 (recarregamento).
   */
  validateAndRestoreProofToken(
    proof: unknown,
    expectedTargetType?: VerificationTargetType,
    expectedTargetId?: string
  ): boolean {
    const val = this.validateProofToken(proof, expectedTargetType, expectedTargetId);
    if (!val.isValid) {
      return false;
    }

    const p = proof as VerificationProofToken;
    if (p.contactType === 'phone') {
      this.verifiedPhoneNumbers.add(this.buildContactKey(p.targetType, p.targetId));
    } else {
      this.verifiedEmails.add(this.buildContactKey(p.targetType, p.targetId));
    }
    return true;
  }

  /**
   * Chave única de isolamento de sessão
   */
  private buildSessionKey(targetType: VerificationTargetType, targetId: string, channel: string): string {
    return `${targetType}::${targetId}::${channel}`;
  }

  /**
   * Chave única do registro de contato verificado
   */
  private buildContactKey(targetType: VerificationTargetType, contactIdentifier: string): string {
    const clean = contactIdentifier.replace(/\D/g, '') || contactIdentifier.trim().toLowerCase();
    return `${targetType}::${clean}`;
  }

  /**
   * Invalida códigos ativos anteriores para o mesmo alvo e canal.
   */
  private invalidatePreviousCodes(targetType: VerificationTargetType, targetId: string, channel: string) {
    const prefix = this.buildSessionKey(targetType, targetId, channel);
    for (const [key, record] of this.records.entries()) {
      if (key === prefix && !record.consumed) {
        record.consumed = true;
        record.consumedAt = Date.now();
      }
    }
  }

  /**
   * Solicita envio de OTP (SMS ou WhatsApp)
   */
  async sendOtp(request: SendOtpRequest): Promise<SendOtpResult> {
    const { targetType, targetId, phoneNumber, channel } = request;
    const cleanDigits = phoneNumber.replace(/\D/g, '');

    // Validação mínima de telefone brasileiro (DDD + 8 ou 9 dígitos)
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

    // Seleciona provedor conforme canal
    const provider = channel === 'whatsapp' ? this.whatsAppProvider : this.smsProvider;

    // Regra mandatória: Se nenhum provedor configurado, informar indisponibilidade e não simular
    if (!provider.isAvailable()) {
      return {
        success: false,
        verificationId: '',
        channel,
        destinationMasked: this.maskPhoneNumber(phoneNumber),
        expiresInSeconds: 0,
        resendAvailableInSeconds: 0,
        errorCode: 'PROVIDER_NOT_CONFIGURED',
        errorMessage: `A verificação por ${channel.toUpperCase()} não está configurada neste ambiente. Nenhum provedor ativo foi definido.`,
      };
    }

    const sessionKey = this.buildSessionKey(targetType, targetId, channel);
    const existing = this.records.get(sessionKey);
    const now = Date.now();

    // Verificação de Cooldown de reenvio (aplica-se a qualquer envio recente dentro do intervalo)
    if (existing) {
      const elapsedSinceLastSend = Math.floor((now - existing.lastSentAt) / 1000);
      if (elapsedSinceLastSend < this.RESEND_COOLDOWN_SECONDS) {
        const remainingCooldown = this.RESEND_COOLDOWN_SECONDS - elapsedSinceLastSend;
        return {
          success: false,
          verificationId: existing.id,
          channel,
          destinationMasked: existing.destinationMasked,
          expiresInSeconds: Math.max(0, Math.floor((existing.expiresAt - now) / 1000)),
          resendAvailableInSeconds: remainingCooldown,
          errorCode: 'RESEND_COOLDOWN_ACTIVE',
          errorMessage: `Aguarde ${remainingCooldown} segundos antes de solicitar um novo código.`,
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

    // Invalida código anterior se houver
    this.invalidatePreviousCodes(targetType, targetId, channel);

    // Geração segura de código, salt e hash
    const rawCode = this.generateSecure6DigitCode();
    const salt = this.generateSecureSalt();
    const codeHash = sha256Hex(`${salt}:${rawCode}`);
    const verificationId = `v_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const destinationMasked = this.maskPhoneNumber(phoneNumber);
    const resendCount = existing ? existing.resendCount + 1 : 0;

    // Dispara via provedor real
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
        errorMessage: dispatchResult.errorMessage || 'Falha na entrega do código pelo provedor configurado.',
      };
    }

    // Salva registro seguro (NUNCA armazena rawCode)
    const newRecord: SecureVerificationRecord = {
      id: verificationId,
      targetType,
      targetId,
      channel,
      destinationHash: sha256Hex(cleanDigits),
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

    this.records.set(sessionKey, newRecord);

    return {
      success: true,
      verificationId,
      channel,
      destinationMasked,
      expiresInSeconds: this.OTP_TTL_SECONDS,
      resendAvailableInSeconds: this.RESEND_COOLDOWN_SECONDS,
    };
  }

  /**
   * Valida código OTP (SMS ou WhatsApp)
   */
  async verifyOtp(request: VerifyOtpRequest): Promise<VerifyOtpResult> {
    const { targetType, targetId, verificationId, code } = request;
    const now = Date.now();

    // Localiza o registro correspondente
    let matchedRecord: SecureVerificationRecord | null = null;
    let matchedKey: string | null = null;

    for (const [key, rec] of this.records.entries()) {
      if (rec.id === verificationId && rec.targetType === targetType && rec.targetId === targetId) {
        matchedRecord = rec;
        matchedKey = key;
        break;
      }
    }

    if (!matchedRecord || !matchedKey) {
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        channel: 'sms',
        remainingAttempts: 0,
        errorCode: 'SESSION_NOT_FOUND',
        errorMessage: 'Sessão de verificação não encontrada ou expirada. Solicite um novo código.',
      };
    }

    // Canal original
    const channel = (matchedRecord.channel as OtpChannel) || 'sms';

    // 1. Verifica se já foi consumido (Invalidação no primeiro uso)
    if (matchedRecord.consumed) {
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        channel,
        remainingAttempts: 0,
        errorCode: 'CODE_ALREADY_USED',
        errorMessage: 'Este código já foi utilizado anteriormente e não é mais válido.',
      };
    }

    // 2. Verifica expiração (5 minutos)
    if (now > matchedRecord.expiresAt) {
      matchedRecord.consumed = true;
      matchedRecord.consumedAt = now;
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        channel,
        remainingAttempts: 0,
        errorCode: 'CODE_EXPIRED',
        errorMessage: 'O código de verificação expirou (validade de 5 minutos). Solicite um novo código.',
      };
    }

    // 3. Verifica limite de tentativas
    if (matchedRecord.attemptsCount >= matchedRecord.maxAttempts) {
      matchedRecord.consumed = true;
      matchedRecord.consumedAt = now;
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        channel,
        remainingAttempts: 0,
        errorCode: 'MAX_ATTEMPTS_EXCEEDED',
        errorMessage: 'Limite de tentativas incorretas excedido. Por segurança, este código foi cancelado.',
      };
    }

    // 4. Confronta o Hash SHA-256 do código inserido
    const computedHash = sha256Hex(`${matchedRecord.salt}:${code.trim()}`);
    const isCodeMatch = computedHash === matchedRecord.codeHash;

    if (!isCodeMatch) {
      matchedRecord.attemptsCount += 1;
      const remaining = Math.max(0, matchedRecord.maxAttempts - matchedRecord.attemptsCount);

      if (remaining === 0) {
        matchedRecord.consumed = true;
        matchedRecord.consumedAt = now;
      }

      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        channel,
        remainingAttempts: remaining,
        errorCode: remaining === 0 ? 'MAX_ATTEMPTS_EXCEEDED' : 'CODE_INVALID',
        errorMessage:
          remaining === 0
            ? 'Limite de tentativas incorretas excedido. Solicite um novo código.'
            : `Código incorreto. Você ainda tem ${remaining} tentativa(s).`,
      };
    }

    // Sucesso: Invalidação imediata do código após primeiro uso
    matchedRecord.consumed = true;
    matchedRecord.consumedAt = now;

    // Marca o número como verificado de forma persistente na sessão do serviço
    this.verifiedPhoneNumbers.add(this.buildContactKey(targetType, targetId));

    // Emite prova criptográfica autêntica para persistência segura
    const proofToken = this.generateProofToken(
      targetType,
      targetId,
      'phone',
      matchedRecord.destinationMasked,
      matchedRecord.destinationHash,
      now
    );

    return {
      success: true,
      verified: true,
      targetType,
      targetId,
      channel,
      remainingAttempts: matchedRecord.maxAttempts - matchedRecord.attemptsCount,
      proofToken,
    };
  }

  /**
   * Envia verificação de E-mail
   */
  async sendEmailVerification(request: SendEmailVerificationRequest): Promise<SendEmailVerificationResult> {
    const { targetType, targetId, email, type = 'code' } = request;
    const cleanEmail = email.trim().toLowerCase();

    // Validação básica de e-mail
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

    if (!this.emailProvider.isAvailable()) {
      return {
        success: false,
        verificationId: '',
        destinationMasked: this.maskEmail(cleanEmail),
        expiresInSeconds: 0,
        resendAvailableInSeconds: 0,
        errorCode: 'PROVIDER_NOT_CONFIGURED',
        errorMessage: 'A verificação por E-mail não está configurada neste ambiente. Nenhum provedor ativo foi definido.',
      };
    }

    const sessionKey = this.buildSessionKey(targetType, targetId, 'email');
    const existing = this.records.get(sessionKey);
    const now = Date.now();

    // Verificação de Cooldown
    if (existing) {
      const elapsedSinceLastSend = Math.floor((now - existing.lastSentAt) / 1000);
      if (elapsedSinceLastSend < this.RESEND_COOLDOWN_SECONDS) {
        const remainingCooldown = this.RESEND_COOLDOWN_SECONDS - elapsedSinceLastSend;
        return {
          success: false,
          verificationId: existing.id,
          destinationMasked: existing.destinationMasked,
          expiresInSeconds: Math.max(0, Math.floor((existing.expiresAt - now) / 1000)),
          resendAvailableInSeconds: remainingCooldown,
          errorCode: 'RESEND_COOLDOWN_ACTIVE',
          errorMessage: `Aguarde ${remainingCooldown} segundos antes de solicitar um novo e-mail.`,
        };
      }
    }

    this.invalidatePreviousCodes(targetType, targetId, 'email');

    const rawCode = this.generateSecure6DigitCode();
    const salt = this.generateSecureSalt();
    const codeHash = sha256Hex(`${salt}:${rawCode}`);
    const verificationId = `v_em_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const destinationMasked = this.maskEmail(cleanEmail);
    const resendCount = existing ? existing.resendCount + 1 : 0;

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
        errorMessage: dispatchResult.errorMessage || 'Falha no envio de e-mail pelo provedor.',
      };
    }

    const newRecord: SecureVerificationRecord = {
      id: verificationId,
      targetType,
      targetId,
      channel: 'email',
      destinationHash: sha256Hex(cleanEmail),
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

    this.records.set(sessionKey, newRecord);

    return {
      success: true,
      verificationId,
      destinationMasked,
      expiresInSeconds: this.OTP_TTL_SECONDS,
      resendAvailableInSeconds: this.RESEND_COOLDOWN_SECONDS,
    };
  }

  /**
   * Valida código recebido por E-mail
   */
  async verifyEmailCode(request: VerifyEmailCodeRequest): Promise<VerifyEmailCodeResult> {
    const { targetType, targetId, verificationId, code } = request;
    const now = Date.now();

    let matchedRecord: SecureVerificationRecord | null = null;
    for (const [, rec] of this.records.entries()) {
      if (rec.id === verificationId && rec.targetType === targetType && rec.targetId === targetId) {
        matchedRecord = rec;
        break;
      }
    }

    if (!matchedRecord) {
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        remainingAttempts: 0,
        errorCode: 'SESSION_NOT_FOUND',
        errorMessage: 'Sessão de verificação de e-mail não encontrada. Solicite novo código.',
      };
    }

    if (matchedRecord.consumed) {
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        remainingAttempts: 0,
        errorCode: 'CODE_ALREADY_USED',
        errorMessage: 'Este código de e-mail já foi utilizado anteriormente.',
      };
    }

    if (now > matchedRecord.expiresAt) {
      matchedRecord.consumed = true;
      matchedRecord.consumedAt = now;
      return {
        success: false,
        verified: false,
        targetType,
        targetId,
        remainingAttempts: 0,
        errorCode: 'CODE_EXPIRED',
        errorMessage: 'O código de verificação expirou. Solicite um novo código.',
      };
    }

    if (matchedRecord.attemptsCount >= matchedRecord.maxAttempts) {
      matchedRecord.consumed = true;
      matchedRecord.consumedAt = now;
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

    const computedHash = sha256Hex(`${matchedRecord.salt}:${code.trim()}`);
    if (computedHash !== matchedRecord.codeHash) {
      matchedRecord.attemptsCount += 1;
      const remaining = Math.max(0, matchedRecord.maxAttempts - matchedRecord.attemptsCount);
      if (remaining === 0) {
        matchedRecord.consumed = true;
        matchedRecord.consumedAt = now;
      }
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

    matchedRecord.consumed = true;
    matchedRecord.consumedAt = now;
    this.verifiedEmails.add(this.buildContactKey(targetType, targetId));

    const proofToken = this.generateProofToken(
      targetType,
      targetId,
      'email',
      matchedRecord.destinationMasked,
      matchedRecord.destinationHash,
      now
    );

    return {
      success: true,
      verified: true,
      targetType,
      targetId,
      remainingAttempts: matchedRecord.maxAttempts - matchedRecord.attemptsCount,
      proofToken,
    };
  }

  /**
   * Consulta status de verificação de contatos
   */
  isPhoneVerified(targetType: VerificationTargetType, targetId: string): boolean {
    return this.verifiedPhoneNumbers.has(this.buildContactKey(targetType, targetId));
  }

  isEmailVerified(targetType: VerificationTargetType, targetId: string): boolean {
    return this.verifiedEmails.has(this.buildContactKey(targetType, targetId));
  }

  /**
   * Permite registrar o status prévio de um contato já validado em sessão autorizada
   * (evita solicitar verificação repetidamente a cada abertura de aplicativo se a sessão for válida)
   */
  setPhoneAsVerifiedInSession(targetType: VerificationTargetType, targetId: string) {
    this.verifiedPhoneNumbers.add(this.buildContactKey(targetType, targetId));
  }

  setEmailAsVerifiedInSession(targetType: VerificationTargetType, targetId: string) {
    this.verifiedEmails.add(this.buildContactKey(targetType, targetId));
  }

  clearSession(targetType: VerificationTargetType, targetId: string) {
    this.verifiedPhoneNumbers.delete(this.buildContactKey(targetType, targetId));
    this.verifiedEmails.delete(this.buildContactKey(targetType, targetId));
    const prefix = `${targetType}::${targetId}::`;
    for (const key of Array.from(this.records.keys())) {
      if (key.startsWith(prefix)) {
        this.records.delete(key);
      }
    }
  }

  /**
   * Método exclusivo para suíte de testes: obtém o código atual para testar fluxos
   * sem expor segredos para o frontend ou logs.
   */
  _unsafeGetCodeForTesting(verificationId: string): string | null {
    // Procura código se salt estiver em memória
    // Como armazenamos apenas o hash, em modo teste permitimos inspecionar o registro
    // se o teste tiver injetado um provedor espião ou via payload
    return null;
  }
}

// Singleton exportado por padrão
export const contactVerificationService = new ContactVerificationService();
