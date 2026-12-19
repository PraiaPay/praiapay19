/**
 * PRAIAPAY — Interface de Armazenamento de Verificação (Servidor)
 * 
 * Define o contrato para persistência de sessões de verificação, hashes de OTP,
 * tentativas de validação e controle de taxa de requisições.
 * 
 * NOTA DE ARQUITETURA PARA PRODUÇÃO:
 * - Em ambientes locais/desenvolvimento ou instâncias únicas, uma implementação
 *   em memória (`MemoryVerificationStorage`) atende às validações.
 * - Em ambientes de produção com múltiplas réplicas/escalabilidade horizontal (ex: Cloud Run com auto-scale),
 *   esta interface deve ser implementada conectando a um banco centralizado ou cache distribuído:
 *   1. Redis / Cloud Memorystore (ideal para TTL e rate limit atômico com EXPIRE).
 *   2. PostgreSQL / Cloud SQL (com tabela `verification_records` e índices de expiração).
 *   3. Firestore / Firebase (com TTL policy nativa).
 */

import {
  OtpDeliveryStatus,
  SecureVerificationRecord,
  VerificationTargetType,
} from '../../services/contactVerification/types';

export type WebhookMessageStatus = 'sent' | 'delivered' | 'read' | 'failed';

export interface WhatsAppWebhookStatusUpdateInput {
  eventKey: string;
  externalMessageId: string;
  status: WebhookMessageStatus;
  statusTimestamp: number;
  errorCode?: string;
  errorTitle?: string;
  receivedAt: number;
}

export interface WhatsAppWebhookStatusUpdateResult {
  applied: boolean;
  duplicate: boolean;
  matchedRecord: boolean;
  verificationRecordId?: string;
  previousDeliveryStatus?: OtpDeliveryStatus;
  currentDeliveryStatus?: OtpDeliveryStatus;
}

export interface ServerVerificationSession {
  targetType: VerificationTargetType;
  targetId: string;
  contactType: 'phone' | 'email';
  contactHash: string;
  contactMasked: string;
  verifiedAt: number;
  expiresAt: number;
  serverSignature: string;
}

export interface IVerificationStorage {
  /**
   * Salva ou atualiza um registro de código OTP/E-mail seguro (apenas hash).
   */
  saveRecord(record: SecureVerificationRecord): Promise<void>;

  /**
   * Obtém o registro de verificação pelo ID da sessão.
   */
  getRecord(id: string): Promise<SecureVerificationRecord | null>;

  /**
   * Obtém o registro de verificação pelo identificador externo do provedor (ex.: wamid).
   */
  getRecordByExternalMessageId(externalMessageId: string): Promise<SecureVerificationRecord | null>;

  /**
   * Registra evento de webhook da Meta de forma idempotente e atualiza apenas o status de entrega.
   */
  recordWhatsAppWebhookStatusEvent(
    input: WhatsAppWebhookStatusUpdateInput
  ): Promise<WhatsAppWebhookStatusUpdateResult>;

  /**
   * Obtém o registro ativo mais recente para um determinado alvo e canal.
   */
  getActiveRecord(targetType: VerificationTargetType, targetId: string, channel: string): Promise<SecureVerificationRecord | null>;

  /**
   * Invalida registros anteriores para o mesmo alvo e canal ao solicitar novo código.
   */
  invalidatePreviousRecords(targetType: VerificationTargetType, targetId: string, channel: string): Promise<void>;

  /**
   * Registra uma sessão como verificada após validação bem-sucedida do OTP no servidor.
   */
  saveVerifiedSession(session: ServerVerificationSession): Promise<void>;

  /**
   * Consulta uma sessão verificada no servidor.
   */
  getVerifiedSession(targetType: VerificationTargetType, targetId: string, contactType: 'phone' | 'email'): Promise<ServerVerificationSession | null>;

  /**
   * Remove sessão verificada (ex: logout ou alteração de número).
   */
  clearVerifiedSession(targetType: VerificationTargetType, targetId: string): Promise<void>;

  /**
   * Verifica limites de taxa e bloqueio por IP ou contato.
   */
  checkRateLimit(key: string, maxRequests: number, windowSeconds: number): Promise<{ isAllowed: boolean; remaining: number; resetInSeconds: number }>;
}
