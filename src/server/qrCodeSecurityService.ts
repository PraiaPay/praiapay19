/**
 * PRAIAPAY — Serviço Criptográfico de QR Codes Individuais por Guarda-Sol
 *
 * Responsabilidades:
 * 1. Assinar tokens QR com HMAC-SHA256 usando segredo exclusivo do servidor.
 * 2. Validar tokens recebidos via comparação em tempo constante (`crypto.timingSafeEqual`).
 * 3. Verificar protocolo/versão, integridade do payload, existência e status ativo do quiosque
 *    e existência/versão/ativação do guarda-sol diretamente no banco oficial (somente leitura).
 * 4. Garantir zero exposição de dados pessoais ou credenciais no token e na resposta pública.
 * 5. Proibir segredos fixos ou improvisados no código-fonte.
 */

import crypto from 'node:crypto';
import type { IOperationsStorage, QrValidationLookupRecord } from './storage/IOperationsStorage.js';
import {
  MIN_SERVER_SECRET_LENGTH,
  validateServerSecretValue,
} from './utils/serverSecrets.js';

export const QR_TOKEN_PREFIX = 'ppqr';
export const CURRENT_QR_TOKEN_VERSION = 1;

export interface QrTokenPayload {
  v: number;
  qv: number;
  kid: string;
  uid: string;
  u: number;
}

export type QrValidationFailureCode =
  | 'MALFORMED_TOKEN'
  | 'INCOMPATIBLE_VERSION'
  | 'INVALID_SIGNATURE'
  | 'KIOSK_NOT_FOUND'
  | 'KIOSK_INACTIVE'
  | 'UMBRELLA_NOT_FOUND'
  | 'QR_DEACTIVATED';

export interface ValidatedQrContext {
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
}

export interface RejectedQrValidation {
  valid: false;
  statusCode: 400 | 403 | 404;
  reasonCode: QrValidationFailureCode;
  errorMessage: string;
}

export type QrValidationResult = ValidatedQrContext | RejectedQrValidation;

const EPHEMERAL_SECRET_SYMBOL = Symbol.for('praiapay.qrCodeSecurity.ephemeralSecret');

function getOrCreateEphemeralDevSecret(): string {
  const globalStore = globalThis as Record<symbol, string | undefined>;
  if (!globalStore[EPHEMERAL_SECRET_SYMBOL]) {
    globalStore[EPHEMERAL_SECRET_SYMBOL] = crypto.randomBytes(32).toString('hex');
  }
  return globalStore[EPHEMERAL_SECRET_SYMBOL]!;
}

export class QrCodeSecurityService {
  private readonly explicitSecret?: string;

  constructor(options?: { secret?: string }) {
    if (options?.secret !== undefined) {
      this.explicitSecret = validateServerSecretValue('QR_TOKEN_SECRET', options.secret);
    } else if (process.env.NODE_ENV === 'production') {
      // Validação fail-fast em produção: exige QR_TOKEN_SECRET exclusivo e forte configurado no servidor
      this.resolveServerSecret();
    } else if (process.env.QR_TOKEN_SECRET?.trim()) {
      validateServerSecretValue('QR_TOKEN_SECRET', process.env.QR_TOKEN_SECRET);
    }
  }

  public resolveServerSecret(): string {
    if (this.explicitSecret) {
      return this.explicitSecret;
    }

    const dedicatedSecret = process.env.QR_TOKEN_SECRET?.trim();
    if (dedicatedSecret) {
      return validateServerSecretValue('QR_TOKEN_SECRET', dedicatedSecret);
    }

    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        `[FATAL_SECURITY_ERROR] QR_TOKEN_SECRET obrigatória em produção com no mínimo ${MIN_SERVER_SECRET_LENGTH} caracteres seguros.`
      );
    }

    // Ambiente de desenvolvimento/teste sem variável configurada: chave aleatória CSPRNG em memória (nunca fixa no código)
    return getOrCreateEphemeralDevSecret();
  }

  private computeHmacDigest(signingInput: string): Buffer {
    const secret = this.resolveServerSecret();
    return crypto.createHmac('sha256', secret).update(signingInput, 'utf8').digest();
  }

  private timingSafeVerifySignature(signingInput: string, providedSigB64Url: string): boolean {
    if (!/^[A-Za-z0-9_-]{43}$/.test(providedSigB64Url)) {
      return false;
    }

    const expectedDigest = this.computeHmacDigest(signingInput);
    const providedDigest = Buffer.from(providedSigB64Url, 'base64url');
    if (providedDigest.length !== expectedDigest.length) {
      return false;
    }

    const canonicalExpectedSig = expectedDigest.toString('base64url');
    const expectedSigBuf = Buffer.from(canonicalExpectedSig, 'utf8');
    const providedSigBuf = Buffer.from(providedSigB64Url, 'utf8');
    if (expectedSigBuf.length !== providedSigBuf.length) {
      return false;
    }

    return (
      crypto.timingSafeEqual(expectedDigest, providedDigest) &&
      crypto.timingSafeEqual(expectedSigBuf, providedSigBuf)
    );
  }

  /**
   * Emite um token QR assinado com HMAC-SHA256 exclusivamente para identificação
   * do quiosque e do guarda-sol (sem PII ou credenciais).
   */
  public signUmbrellaToken(params: {
    kioskId: string;
    umbrellaId: string;
    umbrellaNumber: number;
    qrVersion?: number;
  }): string {
    const kioskId = String(params.kioskId || '').trim();
    const umbrellaId = String(params.umbrellaId || '').trim();
    const umbrellaNumber = Number(params.umbrellaNumber);
    const qrVersion = params.qrVersion !== undefined ? Number(params.qrVersion) : 1;

    if (!kioskId || !umbrellaId || !Number.isInteger(umbrellaNumber) || umbrellaNumber <= 0) {
      throw new Error('Dados inválidos para geração do token de QR Code do guarda-sol.');
    }
    if (!Number.isInteger(qrVersion) || qrVersion < 1) {
      throw new Error('Versão do QR Code do guarda-sol inválida.');
    }

    const payload: QrTokenPayload = {
      v: CURRENT_QR_TOKEN_VERSION,
      qv: qrVersion,
      kid: kioskId,
      uid: umbrellaId,
      u: umbrellaNumber,
    };

    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signingInput = `${QR_TOKEN_PREFIX}.v${CURRENT_QR_TOKEN_VERSION}.${payloadB64}`;
    const signatureB64 = this.computeHmacDigest(signingInput).toString('base64url');

    return `${signingInput}.${signatureB64}`;
  }

  /**
   * Verifica estrutura, versão e assinatura HMAC-SHA256 de um token QR (stateless).
   */
  public verifyTokenSignature(rawToken: unknown):
    | { ok: true; payload: QrTokenPayload }
    | { ok: false; statusCode: 400 | 403; reasonCode: QrValidationFailureCode; errorMessage: string } {
    if (typeof rawToken !== 'string') {
      return {
        ok: false,
        statusCode: 400,
        reasonCode: 'MALFORMED_TOKEN',
        errorMessage: 'Token do QR Code é obrigatório.',
      };
    }

    const token = rawToken.trim();
    if (!token || token.length > 512) {
      return {
        ok: false,
        statusCode: 400,
        reasonCode: 'MALFORMED_TOKEN',
        errorMessage: 'Formato do token de QR Code inválido.',
      };
    }

    const parts = token.split('.');
    if (parts.length !== 4 || parts[0] !== QR_TOKEN_PREFIX) {
      return {
        ok: false,
        statusCode: 400,
        reasonCode: 'MALFORMED_TOKEN',
        errorMessage: 'QR Code inválido ou não pertence ao PraiaPay.',
      };
    }

    const versionSegment = parts[1];
    const payloadB64 = parts[2];
    const sigB64 = parts[3];

    if (!/^v\d+$/.test(versionSegment)) {
      return {
        ok: false,
        statusCode: 400,
        reasonCode: 'MALFORMED_TOKEN',
        errorMessage: 'Versão do protocolo do QR Code malformada.',
      };
    }

    const parsedHeaderVersion = Number.parseInt(versionSegment.slice(1), 10);
    if (parsedHeaderVersion !== CURRENT_QR_TOKEN_VERSION) {
      return {
        ok: false,
        statusCode: 403,
        reasonCode: 'INCOMPATIBLE_VERSION',
        errorMessage: 'Versão do QR Code incompatível ou descontinuada. Escaneie a etiqueta atualizada do guarda-sol.',
      };
    }

    if (!/^[A-Za-z0-9_-]{8,360}$/.test(payloadB64)) {
      return {
        ok: false,
        statusCode: 400,
        reasonCode: 'MALFORMED_TOKEN',
        errorMessage: 'Conteúdo do token de QR Code inválido.',
      };
    }

    const signingInput = `${parts[0]}.${versionSegment}.${payloadB64}`;
    if (!this.timingSafeVerifySignature(signingInput, sigB64)) {
      return {
        ok: false,
        statusCode: 403,
        reasonCode: 'INVALID_SIGNATURE',
        errorMessage: 'QR Code adulterado ou assinatura criptográfica inválida.',
      };
    }

    let decodedPayload: any;
    try {
      const jsonStr = Buffer.from(payloadB64, 'base64url').toString('utf8');
      decodedPayload = JSON.parse(jsonStr);
    } catch {
      return {
        ok: false,
        statusCode: 400,
        reasonCode: 'MALFORMED_TOKEN',
        errorMessage: 'Payload do QR Code ilegível.',
      };
    }

    if (!decodedPayload || typeof decodedPayload !== 'object') {
      return {
        ok: false,
        statusCode: 400,
        reasonCode: 'MALFORMED_TOKEN',
        errorMessage: 'Payload do QR Code inválido.',
      };
    }

    const { v, qv, kid, uid, u } = decodedPayload;
    if (v !== CURRENT_QR_TOKEN_VERSION) {
      return {
        ok: false,
        statusCode: 403,
        reasonCode: 'INCOMPATIBLE_VERSION',
        errorMessage: 'Versão do QR Code incompatível com a versão oficial do sistema.',
      };
    }

    if (
      typeof kid !== 'string' ||
      !kid.trim() ||
      typeof uid !== 'string' ||
      !uid.trim() ||
      typeof u !== 'number' ||
      !Number.isInteger(u) ||
      u <= 0 ||
      typeof qv !== 'number' ||
      !Number.isInteger(qv) ||
      qv < 1
    ) {
      return {
        ok: false,
        statusCode: 400,
        reasonCode: 'MALFORMED_TOKEN',
        errorMessage: 'Dados estruturais do QR Code incompletos ou inválidos.',
      };
    }

    return {
      ok: true,
      payload: {
        v,
        qv,
        kid: kid.trim(),
        uid: uid.trim(),
        u,
      },
    };
  }

  /**
   * Validação completa e somente-leitura contra o banco oficial:
   * assinatura, versão do protocolo, existência e status do quiosque,
   * existência, identificador permanente, ativação e versão do guarda-sol.
   */
  public async validateQrToken(
    rawToken: unknown,
    storage: IOperationsStorage
  ): Promise<QrValidationResult> {
    const sigCheck = this.verifyTokenSignature(rawToken);
    if (!sigCheck.ok) {
      return {
        valid: false,
        statusCode: sigCheck.statusCode,
        reasonCode: sigCheck.reasonCode,
        errorMessage: sigCheck.errorMessage,
      };
    }

    const payload = sigCheck.payload;
    const record: QrValidationLookupRecord | null = await storage.getQrValidationContext({
      kioskId: payload.kid,
      umbrellaId: payload.uid,
      umbrellaNumber: payload.u,
    });

    if (!record || !record.kioskExists || record.kioskDeleted) {
      return {
        valid: false,
        statusCode: 404,
        reasonCode: 'KIOSK_NOT_FOUND',
        errorMessage: 'Quiosque vinculado a este QR Code não existe ou foi removido.',
      };
    }

    if (record.kioskStatus !== 'ativo') {
      return {
        valid: false,
        statusCode: 403,
        reasonCode: 'KIOSK_INACTIVE',
        errorMessage: 'Este quiosque não está ativo no momento.',
      };
    }

    if (
      !record.umbrellaExists ||
      !record.umbrellaId ||
      record.umbrellaId !== payload.uid ||
      record.umbrellaNumber !== payload.u
    ) {
      return {
        valid: false,
        statusCode: 404,
        reasonCode: 'UMBRELLA_NOT_FOUND',
        errorMessage: 'Guarda-sol vinculado a este QR Code não foi encontrado no quiosque.',
      };
    }

    if (!record.qrActive) {
      return {
        valid: false,
        statusCode: 403,
        reasonCode: 'QR_DEACTIVATED',
        errorMessage: 'Este QR Code foi desativado pelo quiosque.',
      };
    }

    if (record.qrVersion !== payload.qv) {
      return {
        valid: false,
        statusCode: 403,
        reasonCode: 'INCOMPATIBLE_VERSION',
        errorMessage: 'Este QR Code está desatualizado ou incompatível. Solicite ou escaneie a etiqueta atual.',
      };
    }

    return {
      valid: true,
      protocolVersion: payload.v,
      kiosk: {
        id: record.kioskId,
        code: record.kioskCode || record.kioskId,
        name: record.kioskName || 'Quiosque',
        beach: record.kioskBeach || '',
        city: record.kioskCity || '',
        state: record.kioskState || '',
        region: record.kioskRegion || '',
        totalUmbrellas: record.totalUmbrellas || 0,
      },
      umbrella: {
        umbrellaId: record.umbrellaId,
        umbrellaNumber: record.umbrellaNumber,
        qrVersion: record.qrVersion,
        qrActive: true,
        status: record.umbrellaOccupancyStatus === 'Livre' ? 'Livre' : 'Ocupado',
      },
    };
  }
}

export const qrCodeSecurityService = new QrCodeSecurityService();
