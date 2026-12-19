/**
 * PRAIAPAY — Implementação de Armazenamento em Memória (Servidor)
 * 
 * Implementa `IVerificationStorage` para desenvolvimento e validação de segurança.
 * 
 * AVISO OBRIGATÓRIO DE PRODUÇÃO:
 * - Esta classe armazena os hashes no processo Node.js atual.
 * - Caso a aplicação seja reiniciada ou execute em contêineres múltiplos (auto-scaling),
 *   os registros não são compartilhados entre nós.
 * - Para produção distribuída de alta disponibilidade, substitua esta classe por uma
 *   implementação baseada em Redis (`RedisVerificationStorage`) ou banco SQL/NoSQL.
 */

import {
  IVerificationStorage,
  ServerVerificationSession,
  WhatsAppWebhookStatusUpdateInput,
  WhatsAppWebhookStatusUpdateResult,
} from './IVerificationStorage';
import {
  OtpDeliveryStatus,
  SecureVerificationRecord,
  VerificationTargetType,
} from '../../services/contactVerification/types';

interface RateLimitEntry {
  count: number;
  firstRequestAt: number;
}

const DELIVERY_STATUS_RANK: Record<OtpDeliveryStatus, number> = {
  not_applicable: 0,
  simulated: 0,
  accepted_by_provider: 1,
  sent: 2,
  failed: 3,
  delivered: 4,
  read: 5,
};

export function canAdvanceDeliveryStatus(
  current: OtpDeliveryStatus | undefined,
  next: OtpDeliveryStatus
): boolean {
  if (!current) return true;
  return DELIVERY_STATUS_RANK[next] > DELIVERY_STATUS_RANK[current];
}

export class MemoryVerificationStorage implements IVerificationStorage {
  private recordsById: Map<string, SecureVerificationRecord> = new Map();
  private webhookEventKeys: Set<string> = new Set();
  private verifiedSessions: Map<string, ServerVerificationSession> = new Map();
  private rateLimits: Map<string, RateLimitEntry> = new Map();

  private buildSessionKey(targetType: VerificationTargetType, targetId: string, channel: string): string {
    return `${targetType}::${targetId}::${channel}`;
  }

  private buildVerifiedKey(targetType: VerificationTargetType, targetId: string, contactType: 'phone' | 'email'): string {
    return `${targetType}::${targetId}::${contactType}`;
  }

  async saveRecord(record: SecureVerificationRecord): Promise<void> {
    this.recordsById.set(record.id, { ...record });
  }

  async getRecord(id: string): Promise<SecureVerificationRecord | null> {
    const rec = this.recordsById.get(id);
    return rec ? { ...rec } : null;
  }

  async getRecordByExternalMessageId(
    externalMessageId: string
  ): Promise<SecureVerificationRecord | null> {
    const cleanId = String(externalMessageId || '').trim();
    if (!cleanId) return null;
    for (const record of this.recordsById.values()) {
      if (record.externalMessageId === cleanId) {
        return { ...record };
      }
    }
    return null;
  }

  async recordWhatsAppWebhookStatusEvent(
    input: WhatsAppWebhookStatusUpdateInput
  ): Promise<WhatsAppWebhookStatusUpdateResult> {
    if (this.webhookEventKeys.has(input.eventKey)) {
      return {
        applied: false,
        duplicate: true,
        matchedRecord: false,
      };
    }

    this.webhookEventKeys.add(input.eventKey);

    let matched: SecureVerificationRecord | undefined;
    for (const rec of this.recordsById.values()) {
      if (rec.externalMessageId === input.externalMessageId) {
        matched = rec;
        break;
      }
    }

    if (!matched) {
      return {
        applied: false,
        duplicate: false,
        matchedRecord: false,
      };
    }

    const prevStatus = matched.deliveryStatus;
    if (!canAdvanceDeliveryStatus(prevStatus, input.status)) {
      return {
        applied: false,
        duplicate: false,
        matchedRecord: true,
        verificationRecordId: matched.id,
        previousDeliveryStatus: prevStatus,
        currentDeliveryStatus: prevStatus,
      };
    }

    matched.deliveryStatus = input.status;
    matched.deliveryStatusUpdatedAt = input.statusTimestamp || input.receivedAt;
    if (input.status === 'failed') {
      matched.deliveryErrorCode = input.errorCode || matched.deliveryErrorCode;
      matched.deliveryErrorMessage = input.errorTitle || matched.deliveryErrorMessage;
    }

    return {
      applied: true,
      duplicate: false,
      matchedRecord: true,
      verificationRecordId: matched.id,
      previousDeliveryStatus: prevStatus,
      currentDeliveryStatus: matched.deliveryStatus,
    };
  }

  async getActiveRecord(
    targetType: VerificationTargetType,
    targetId: string,
    channel: string
  ): Promise<SecureVerificationRecord | null> {
    const now = Date.now();
    for (const record of this.recordsById.values()) {
      if (
        record.targetType === targetType &&
        record.targetId === targetId &&
        record.channel === channel &&
        !record.consumed &&
        now <= record.expiresAt
      ) {
        return { ...record };
      }
    }
    return null;
  }

  async invalidatePreviousRecords(
    targetType: VerificationTargetType,
    targetId: string,
    channel: string
  ): Promise<void> {
    const now = Date.now();
    for (const record of this.recordsById.values()) {
      if (
        record.targetType === targetType &&
        record.targetId === targetId &&
        record.channel === channel &&
        !record.consumed
      ) {
        record.consumed = true;
        record.consumedAt = now;
      }
    }
  }

  async saveVerifiedSession(session: ServerVerificationSession): Promise<void> {
    const key = this.buildVerifiedKey(session.targetType, session.targetId, session.contactType);
    this.verifiedSessions.set(key, { ...session });
  }

  async getVerifiedSession(
    targetType: VerificationTargetType,
    targetId: string,
    contactType: 'phone' | 'email'
  ): Promise<ServerVerificationSession | null> {
    const key = this.buildVerifiedKey(targetType, targetId, contactType);
    const session = this.verifiedSessions.get(key);
    if (!session) return null;
    if (Date.now() > session.expiresAt) {
      this.verifiedSessions.delete(key);
      return null;
    }
    return { ...session };
  }

  async clearVerifiedSession(targetType: VerificationTargetType, targetId: string): Promise<void> {
    this.verifiedSessions.delete(this.buildVerifiedKey(targetType, targetId, 'phone'));
    this.verifiedSessions.delete(this.buildVerifiedKey(targetType, targetId, 'email'));
    // Invalida registros pendentes
    for (const record of this.recordsById.values()) {
      if (record.targetType === targetType && record.targetId === targetId) {
        record.consumed = true;
        record.consumedAt = Date.now();
      }
    }
  }

  async checkRateLimit(
    key: string,
    maxRequests: number,
    windowSeconds: number
  ): Promise<{ isAllowed: boolean; remaining: number; resetInSeconds: number }> {
    const now = Date.now();
    const entry = this.rateLimits.get(key);
    const windowMs = windowSeconds * 1000;

    if (!entry || now - entry.firstRequestAt > windowMs) {
      this.rateLimits.set(key, { count: 1, firstRequestAt: now });
      return { isAllowed: true, remaining: maxRequests - 1, resetInSeconds: windowSeconds };
    }

    if (entry.count >= maxRequests) {
      const resetInSeconds = Math.ceil((entry.firstRequestAt + windowMs - now) / 1000);
      return { isAllowed: false, remaining: 0, resetInSeconds };
    }

    entry.count += 1;
    const remaining = maxRequests - entry.count;
    const resetInSeconds = Math.ceil((entry.firstRequestAt + windowMs - now) / 1000);
    return { isAllowed: true, remaining, resetInSeconds };
  }
}
