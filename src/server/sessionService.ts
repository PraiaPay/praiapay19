/**
 * PRAIAPAY — Serviço Central de Sessões Criptográficas do Backend
 * 
 * Gerencia autenticação e autorização para:
 * 1. Sessões de Comandas de Clientes na Areia (vinculadas a kioskId + umbrellaNumber + hash do telefone)
 * 2. Sessões de Operadores e Quiosques (vinculadas a kioskId + operatorId + papel/role)
 * 
 * Regras Obrigatórias de Segurança:
 * - Assinatura digital HMAC-SHA256 gerada no servidor via serverSecret do backend.
 * - Comparação timing-safe para evitar ataques de canal lateral.
 * - Expiração estrita (comanda: 12 horas; operador: 24 horas).
 * - Zero confiança em parâmetros de cliente (kioskId/umbrellaNumber no corpo não contornam a assinatura).
 * - Impossibilidade de forjar ou adulterar sessões no navegador.
 */

import crypto from 'node:crypto';
import { Request, Response, NextFunction } from 'express';
import {
  MIN_SERVER_SECRET_LENGTH,
  validateServerSecretValue,
} from './utils/serverSecrets.js';

export interface ComandaSessionPayload {
  version: 1;
  type: 'comanda_session';
  kioskId: string;
  umbrellaNumber: number;
  phoneHash: string;
  activeSaleId?: string;
  createdAt: number;
  expiresAt: number;
}

export interface OperatorSessionPayload {
  version: 1;
  type: 'operator_session';
  kioskId: string;
  operatorId: string;
  name?: string;
  role: 'proprietario' | 'gerente' | 'supervisor' | 'atendente';
  tokenVersion?: number;
  sessionId?: string;
  attendantId?: string;
  deviceId?: string;
  createdAt: number;
  expiresAt: number;
}

export interface AdminSessionPayload {
  version: 1;
  type: 'admin_session';
  adminId: string;
  email: string;
  name: string;
  role: 'superadmin' | 'analista_cadastral' | 'auditor_financeiro';
  tokenVersion: number;
  createdAt: number;
  expiresAt: number;
}

export interface AuthenticatedRequest extends Request {
  comandaSession?: ComandaSessionPayload;
  operatorSession?: OperatorSessionPayload;
  adminSession?: AdminSessionPayload;
}

const EPHEMERAL_SESSION_SECRET_SYMBOL = Symbol.for('praiapay.sessionService.ephemeralSecret');

function getOrCreateEphemeralDevSessionSecret(): string {
  const globalStore = globalThis as Record<symbol, string | undefined>;
  if (!globalStore[EPHEMERAL_SESSION_SECRET_SYMBOL]) {
    globalStore[EPHEMERAL_SESSION_SECRET_SYMBOL] = crypto.randomBytes(32).toString('hex');
  }
  return globalStore[EPHEMERAL_SESSION_SECRET_SYMBOL]!;
}

export class SessionService {
  private readonly explicitSecret?: string;

  constructor(options?: { secret?: string }) {
    if (options?.secret !== undefined) {
      this.explicitSecret = validateServerSecretValue('BACKEND_SESSION_SECRET', options.secret);
    } else if (process.env.NODE_ENV === 'production') {
      // Validação fail-fast em produção: exige BACKEND_SESSION_SECRET externa e forte
      this.resolveServerSecret();
    } else if (process.env.BACKEND_SESSION_SECRET?.trim()) {
      validateServerSecretValue('BACKEND_SESSION_SECRET', process.env.BACKEND_SESSION_SECRET);
    }
  }

  public resolveServerSecret(): string {
    if (this.explicitSecret) {
      return this.explicitSecret;
    }

    const configuredSecret = process.env.BACKEND_SESSION_SECRET?.trim();
    if (configuredSecret) {
      return validateServerSecretValue('BACKEND_SESSION_SECRET', configuredSecret);
    }

    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        `[FATAL_SECURITY_ERROR] BACKEND_SESSION_SECRET obrigatória em produção com no mínimo ${MIN_SERVER_SECRET_LENGTH} caracteres seguros.`
      );
    }

    // Desenvolvimento/teste sem variável configurada: chave CSPRNG em memória do processo (nunca fixa no código)
    return getOrCreateEphemeralDevSessionSecret();
  }

  private computeSignature(payload: string): string {
    const secret = this.resolveServerSecret();
    return crypto.createHmac('sha256', secret).update(payload).digest('hex');
  }

  private timingSafeCompare(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf-8');
    const bufB = Buffer.from(b, 'utf-8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  }

  /**
   * Cria token assinado de sessão de comanda para cliente
   */
  createComandaToken(params: {
    kioskId: string;
    umbrellaNumber: number;
    phoneHash: string;
    activeSaleId?: string;
    ttlHours?: number;
  }): string {
    const now = Date.now();
    const ttl = (params.ttlHours || 12) * 3600 * 1000;
    const expiresAt = now + ttl;

    const payload: ComandaSessionPayload = {
      version: 1,
      type: 'comanda_session',
      kioskId: params.kioskId.trim(),
      umbrellaNumber: Number(params.umbrellaNumber),
      phoneHash: params.phoneHash.trim(),
      ...(params.activeSaleId && params.activeSaleId.trim() ? { activeSaleId: params.activeSaleId.trim() } : {}),
      createdAt: now,
      expiresAt,
    };

    const raw = JSON.stringify(payload);
    const signature = this.computeSignature(raw);
    const token = `${Buffer.from(raw, 'utf-8').toString('base64url')}.${signature}`;
    return token;
  }

  /**
   * Valida token de comanda e confere integridade criptográfica
   */
  verifyComandaToken(token: unknown): { isValid: boolean; payload?: ComandaSessionPayload; reason?: string } {
    if (!token || typeof token !== 'string') {
      return { isValid: false, reason: 'Token de comanda ausente ou inválido.' };
    }

    const parts = token.trim().split('.');
    if (parts.length !== 2) {
      return { isValid: false, reason: 'Formato de token malformado.' };
    }

    const [b64Payload, signature] = parts;
    try {
      const raw = Buffer.from(b64Payload, 'base64url').toString('utf-8');
      const expectedSig = this.computeSignature(raw);

      if (!this.timingSafeCompare(signature, expectedSig)) {
        return { isValid: false, reason: 'Assinatura inválida: token de comanda adulterado.' };
      }

      const payload = JSON.parse(raw) as ComandaSessionPayload;
      if (payload.type !== 'comanda_session' || payload.version !== 1) {
        return { isValid: false, reason: 'Tipo de sessão incompatível.' };
      }

      if (Date.now() > payload.expiresAt) {
        return { isValid: false, reason: 'Sessão da comanda expirada.' };
      }

      return { isValid: true, payload };
    } catch {
      return { isValid: false, reason: 'Falha ao decodificar token de comanda.' };
    }
  }

  /**
   * Cria token assinado de operador de quiosque
   */
  createOperatorToken(params: {
    kioskId: string;
    operatorId: string;
    name?: string;
    role?: 'proprietario' | 'gerente' | 'supervisor' | 'atendente';
    tokenVersion?: number;
    sessionId?: string;
    attendantId?: string;
    deviceId?: string;
    ttlHours?: number;
  }): string {
    const now = Date.now();
    const ttl = (params.ttlHours || 24) * 3600 * 1000;
    const expiresAt = now + ttl;

    const payload: OperatorSessionPayload = {
      version: 1,
      type: 'operator_session',
      kioskId: params.kioskId.trim(),
      operatorId: params.operatorId.trim(),
      name: params.name?.trim(),
      role: params.role || 'proprietario',
      tokenVersion: params.tokenVersion !== undefined ? Number(params.tokenVersion) : undefined,
      sessionId: params.sessionId,
      attendantId: params.attendantId,
      deviceId: params.deviceId,
      createdAt: now,
      expiresAt,
    };

    const raw = JSON.stringify(payload);
    const signature = this.computeSignature(raw);
    const token = `${Buffer.from(raw, 'utf-8').toString('base64url')}.${signature}`;
    return token;
  }

  /**
   * Valida token de operador e confere integridade criptográfica
   */
  verifyOperatorToken(token: unknown): { isValid: boolean; payload?: OperatorSessionPayload; reason?: string } {
    if (!token || typeof token !== 'string') {
      return { isValid: false, reason: 'Token de operador ausente.' };
    }

    const parts = token.trim().split('.');
    if (parts.length !== 2) {
      return { isValid: false, reason: 'Formato de token de operador malformado.' };
    }

    const [b64Payload, signature] = parts;
    try {
      const raw = Buffer.from(b64Payload, 'base64url').toString('utf-8');
      const expectedSig = this.computeSignature(raw);

      if (!this.timingSafeCompare(signature, expectedSig)) {
        return { isValid: false, reason: 'Assinatura inválida: token de operador adulterado.' };
      }

      const payload = JSON.parse(raw) as OperatorSessionPayload;
      if (payload.type !== 'operator_session' || payload.version !== 1) {
        return { isValid: false, reason: 'Tipo de sessão de operador incompatível.' };
      }

      if (Date.now() > payload.expiresAt) {
        return { isValid: false, reason: 'Sessão de operador expirada.' };
      }

      return { isValid: true, payload };
    } catch {
      return { isValid: false, reason: 'Falha ao decodificar token de operador.' };
    }
  }

  /**
   * Cria token assinado de administrador da plataforma (TTL: 4 horas)
   */
  createAdminToken(params: {
    adminId: string;
    email: string;
    name: string;
    role: 'superadmin' | 'analista_cadastral' | 'auditor_financeiro';
    tokenVersion: number;
    ttlHours?: number;
  }): string {
    const now = Date.now();
    const ttl = (params.ttlHours ?? 4) * 3600 * 1000;
    const expiresAt = now + ttl;

    const payload: AdminSessionPayload = {
      version: 1,
      type: 'admin_session',
      adminId: params.adminId.trim(),
      email: params.email.trim().toLowerCase(),
      name: params.name.trim(),
      role: params.role,
      tokenVersion: params.tokenVersion,
      createdAt: now,
      expiresAt,
    };

    const raw = JSON.stringify(payload);
    const signature = this.computeSignature(raw);
    const token = `${Buffer.from(raw, 'utf-8').toString('base64url')}.${signature}`;
    return token;
  }

  /**
   * Valida token de administrador e confere integridade criptográfica
   */
  verifyAdminToken(token: unknown): { isValid: boolean; payload?: AdminSessionPayload; reason?: string } {
    if (!token || typeof token !== 'string') {
      return { isValid: false, reason: 'Token de administrador ausente.' };
    }

    const parts = token.trim().split('.');
    if (parts.length !== 2) {
      return { isValid: false, reason: 'Formato de token de administrador malformado.' };
    }

    const [b64Payload, signature] = parts;
    try {
      const raw = Buffer.from(b64Payload, 'base64url').toString('utf-8');
      const expectedSig = this.computeSignature(raw);

      if (!this.timingSafeCompare(signature, expectedSig)) {
        return { isValid: false, reason: 'Assinatura inválida: token de administrador adulterado.' };
      }

      const payload = JSON.parse(raw) as AdminSessionPayload;
      if (payload.type !== 'admin_session' || payload.version !== 1) {
        return { isValid: false, reason: 'Tipo de sessão de administrador incompatível.' };
      }

      if (Date.now() > payload.expiresAt) {
        return { isValid: false, reason: 'Sessão de administrador expirada.' };
      }

      return { isValid: true, payload };
    } catch {
      return { isValid: false, reason: 'Falha ao decodificar token de administrador.' };
    }
  }

  /**
   * Extrai token exclusivamente de cabeçalhos HTTP seguros (`customHeader` ou `Authorization: Bearer ...`).
   * Tokens enviados via URL/querystring são estritamente ignorados/rejeitados por segurança.
   */
  extractBearerToken(req: Request, customHeader?: string): string | null {
    if (customHeader && req.headers[customHeader.toLowerCase()]) {
      const val = req.headers[customHeader.toLowerCase()];
      if (typeof val === 'string' && val.trim()) return val.trim();
    }

    const authHeader = req.headers['authorization'];
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }

    return null;
  }
}

export const sessionService = new SessionService();
