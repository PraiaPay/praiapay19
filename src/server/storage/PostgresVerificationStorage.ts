/**
 * PRAIAPAY — Armazenamento Persistente de Verificações em PostgreSQL
 * 
 * Implementação de IVerificationStorage para ambientes distribuídos (Google Cloud Run / Cloud SQL):
 * 1. Persistência atômica e multi-instância de registros de OTP (hashes scrypt/sha256).
 * 2. Sessões verificadas compartilhadas entre réplicas com índice de expiração.
 * 3. Rate limiting atômico usando transação e bloqueio pessimista (FOR UPDATE) no PostgreSQL.
 * 4. Validação de prontidão de esquema (assertSchemaReady).
 * 5. Sanitização estrita de credenciais e ausência de logs de dados pessoais sensíveis.
 */

import pg from 'pg';
const { Pool } = pg;
import {
  OtpDeliveryStatus,
  SecureVerificationRecord,
  VerificationTargetType,
} from '../../services/contactVerification/types.js';
import type {
  IVerificationStorage,
  ServerVerificationSession,
  WhatsAppWebhookStatusUpdateInput,
  WhatsAppWebhookStatusUpdateResult,
} from './IVerificationStorage.js';
import { maskDatabaseUrl } from '../utils/testDatabaseSafety.js';
import { hasPostgresEnvConfig, resolvePostgresPoolConfig } from './postgresConfig.js';
import { canAdvanceDeliveryStatus } from './MemoryVerificationStorage.js';

interface DbVerificationRow {
  id: string;
  target_type: string;
  target_id: string;
  channel: string;
  destination_hash: string;
  destination_masked: string;
  code_hash: string;
  salt: string;
  created_at: string | number;
  expires_at: string | number;
  consumed: number;
  consumed_at: string | number | null;
  attempts_count: number;
  max_attempts: number;
  resend_count: number;
  last_sent_at: string | number;
  cooldown_seconds: number;
  external_message_id: string | null;
  provider_name: string | null;
  delivery_status: string | null;
  delivery_status_updated_at: string | number | null;
  delivery_error_code: string | null;
  delivery_error_message: string | null;
}

interface DbSessionRow {
  session_key: string;
  target_type: string;
  target_id: string;
  contact_type: string;
  contact_hash: string;
  contact_masked: string;
  verified_at: string | number;
  expires_at: string | number;
  server_signature: string;
}

function isPoolInstance(val: any): val is pg.Pool {
  return Boolean(val && typeof val === 'object' && typeof val.connect === 'function' && typeof val.query === 'function');
}

export class PostgresVerificationStorage implements IVerificationStorage {
  private pool: pg.Pool;
  private isExternalPool = false;

  constructor(connectionOrPool?: string | pg.PoolConfig | pg.Pool) {
    if (isPoolInstance(connectionOrPool)) {
      this.pool = connectionOrPool;
      this.isExternalPool = true;
    } else {
      if (!connectionOrPool && !hasPostgresEnvConfig() && process.env.NODE_ENV === 'production') {
        throw new Error(
          'CRITICAL CONFIGURATION ERROR: PostgreSQL connection config is strictly required for PostgresVerificationStorage in production.'
        );
      }

      const poolConfig = resolvePostgresPoolConfig(connectionOrPool, process.env, { max: 5 });
      this.pool = new Pool(poolConfig);

      this.pool.on('error', (err) => {
        const sanitized = maskDatabaseUrl(String(err?.message || err));
        console.error('[POSTGRES VERIFICATION STORAGE POOL ERROR]:', sanitized);
      });
    }
  }

  private buildSessionKey(targetType: string, targetId: string, contactType: string): string {
    return `${targetType}::${targetId}::${contactType}`;
  }

  private mapRowToRecord(row: DbVerificationRow): SecureVerificationRecord {
    return {
      id: row.id,
      targetType: row.target_type as VerificationTargetType,
      targetId: row.target_id,
      channel: row.channel as any,
      destinationHash: row.destination_hash,
      destinationMasked: row.destination_masked,
      codeHash: row.code_hash,
      salt: row.salt,
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      consumed: Boolean(row.consumed),
      consumedAt: row.consumed_at ? Number(row.consumed_at) : undefined,
      attemptsCount: Number(row.attempts_count),
      maxAttempts: Number(row.max_attempts),
      resendCount: Number(row.resend_count),
      lastSentAt: Number(row.last_sent_at),
      cooldownSeconds: Number(row.cooldown_seconds),
      externalMessageId: row.external_message_id ?? undefined,
      providerName: row.provider_name ?? undefined,
      deliveryStatus: (row.delivery_status as OtpDeliveryStatus | null) ?? undefined,
      deliveryStatusUpdatedAt: row.delivery_status_updated_at
        ? Number(row.delivery_status_updated_at)
        : undefined,
      deliveryErrorCode: row.delivery_error_code ?? undefined,
      deliveryErrorMessage: row.delivery_error_message ?? undefined,
    };
  }

  private mapRowToSession(row: DbSessionRow): ServerVerificationSession {
    return {
      targetType: row.target_type as VerificationTargetType,
      targetId: row.target_id,
      contactType: row.contact_type as 'phone' | 'email',
      contactHash: row.contact_hash,
      contactMasked: row.contact_masked,
      verifiedAt: Number(row.verified_at),
      expiresAt: Number(row.expires_at),
      serverSignature: row.server_signature,
    };
  }

  public async assertSchemaReady(): Promise<void> {
    try {
      const res = await this.pool.query(
        "SELECT to_regclass('public.verification_records') as verif_table, to_regclass('public.verified_sessions') as sess_table, to_regclass('public.whatsapp_webhook_status_events') as webhook_table"
      );
      const row = res.rows[0];
      if (!row || !row.verif_table || !row.sess_table || !row.webhook_table) {
        throw new Error(
          'Tabelas de verificação ("verification_records", "verified_sessions", "whatsapp_webhook_status_events") não encontradas no PostgreSQL. Execute "npm run migrate:up" antes de iniciar o servidor.'
        );
      }
      const colRes = await this.pool.query(
        "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'verification_records' AND column_name = 'external_message_id'"
      );
      if (colRes.rows.length === 0) {
        throw new Error(
          'Coluna de observabilidade "external_message_id" ausente em "verification_records". Execute "npm run migrate:up" antes de iniciar o servidor.'
        );
      }
    } catch (err: any) {
      const safeErr = maskDatabaseUrl(String(err?.message || err));
      throw new Error(`[POSTGRES_VERIFICATION_SCHEMA_ERROR] ${safeErr}`);
    }
  }

  public async saveRecord(record: SecureVerificationRecord): Promise<void> {
    const query = `
      INSERT INTO verification_records (
        id, target_type, target_id, channel, destination_hash, destination_masked,
        code_hash, salt, created_at, expires_at, consumed, consumed_at,
        attempts_count, max_attempts, resend_count, last_sent_at, cooldown_seconds,
        external_message_id, provider_name, delivery_status, delivery_status_updated_at,
        delivery_error_code, delivery_error_message
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
      ON CONFLICT(id) DO UPDATE SET
        target_type = EXCLUDED.target_type,
        target_id = EXCLUDED.target_id,
        channel = EXCLUDED.channel,
        destination_hash = EXCLUDED.destination_hash,
        destination_masked = EXCLUDED.destination_masked,
        code_hash = EXCLUDED.code_hash,
        salt = EXCLUDED.salt,
        created_at = EXCLUDED.created_at,
        expires_at = EXCLUDED.expires_at,
        consumed = EXCLUDED.consumed,
        consumed_at = EXCLUDED.consumed_at,
        attempts_count = EXCLUDED.attempts_count,
        max_attempts = EXCLUDED.max_attempts,
        resend_count = EXCLUDED.resend_count,
        last_sent_at = EXCLUDED.last_sent_at,
        cooldown_seconds = EXCLUDED.cooldown_seconds,
        external_message_id = COALESCE(EXCLUDED.external_message_id, verification_records.external_message_id),
        provider_name = COALESCE(EXCLUDED.provider_name, verification_records.provider_name),
        delivery_status = COALESCE(EXCLUDED.delivery_status, verification_records.delivery_status),
        delivery_status_updated_at = COALESCE(EXCLUDED.delivery_status_updated_at, verification_records.delivery_status_updated_at),
        delivery_error_code = COALESCE(EXCLUDED.delivery_error_code, verification_records.delivery_error_code),
        delivery_error_message = COALESCE(EXCLUDED.delivery_error_message, verification_records.delivery_error_message)
    `;

    await this.pool.query(query, [
      record.id,
      record.targetType,
      record.targetId,
      record.channel,
      record.destinationHash,
      record.destinationMasked,
      record.codeHash,
      record.salt,
      record.createdAt,
      record.expiresAt,
      record.consumed ? 1 : 0,
      record.consumedAt || null,
      record.attemptsCount,
      record.maxAttempts,
      record.resendCount,
      record.lastSentAt,
      record.cooldownSeconds,
      record.externalMessageId ?? null,
      record.providerName ?? null,
      record.deliveryStatus ?? null,
      record.deliveryStatusUpdatedAt ?? null,
      record.deliveryErrorCode ?? null,
      record.deliveryErrorMessage ?? null,
    ]);
  }

  public async getRecord(id: string): Promise<SecureVerificationRecord | null> {
    const res = await this.pool.query('SELECT * FROM verification_records WHERE id = $1', [id]);
    if (res.rows.length === 0) return null;
    return this.mapRowToRecord(res.rows[0]);
  }

  public async getRecordByExternalMessageId(
    externalMessageId: string
  ): Promise<SecureVerificationRecord | null> {
    const cleanId = String(externalMessageId || '').trim();
    if (!cleanId) return null;
    const res = await this.pool.query(
      'SELECT * FROM verification_records WHERE external_message_id = $1 ORDER BY created_at DESC LIMIT 1',
      [cleanId]
    );
    if (res.rows.length === 0) return null;
    return this.mapRowToRecord(res.rows[0]);
  }

  public async recordWhatsAppWebhookStatusEvent(
    input: WhatsAppWebhookStatusUpdateInput
  ): Promise<WhatsAppWebhookStatusUpdateResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const matchedRes = await client.query(
        `SELECT id, delivery_status, delivery_error_code, delivery_error_message
         FROM verification_records
         WHERE external_message_id = $1
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [input.externalMessageId]
      );
      const matchedRow = matchedRes.rows[0] as
        | {
            id: string;
            delivery_status: string | null;
            delivery_error_code: string | null;
            delivery_error_message: string | null;
          }
        | undefined;

      const insertRes = await client.query(
        `INSERT INTO whatsapp_webhook_status_events (
          event_key, external_message_id, verification_record_id, status,
          status_timestamp, error_code, error_title, received_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT(event_key) DO NOTHING
        RETURNING event_key`,
        [
          input.eventKey,
          input.externalMessageId,
          matchedRow?.id ?? null,
          input.status,
          input.statusTimestamp,
          input.errorCode ?? null,
          input.errorTitle ?? null,
          input.receivedAt,
        ]
      );

      if (insertRes.rowCount === 0) {
        await client.query('COMMIT');
        return {
          applied: false,
          duplicate: true,
          matchedRecord: Boolean(matchedRow),
          verificationRecordId: matchedRow?.id,
          previousDeliveryStatus: (matchedRow?.delivery_status as OtpDeliveryStatus | null) ?? undefined,
          currentDeliveryStatus: (matchedRow?.delivery_status as OtpDeliveryStatus | null) ?? undefined,
        };
      }

      if (!matchedRow) {
        await client.query('COMMIT');
        return {
          applied: false,
          duplicate: false,
          matchedRecord: false,
        };
      }

      const prevStatus = (matchedRow.delivery_status as OtpDeliveryStatus | null) ?? undefined;
      if (!canAdvanceDeliveryStatus(prevStatus, input.status)) {
        await client.query('COMMIT');
        return {
          applied: false,
          duplicate: false,
          matchedRecord: true,
          verificationRecordId: matchedRow.id,
          previousDeliveryStatus: prevStatus,
          currentDeliveryStatus: prevStatus,
        };
      }

      const nextErrorCode =
        input.status === 'failed'
          ? input.errorCode ?? matchedRow.delivery_error_code ?? null
          : matchedRow.delivery_error_code ?? null;
      const nextErrorMsg =
        input.status === 'failed'
          ? input.errorTitle ?? matchedRow.delivery_error_message ?? null
          : matchedRow.delivery_error_message ?? null;

      await client.query(
        `UPDATE verification_records
         SET delivery_status = $1,
             delivery_status_updated_at = $2,
             delivery_error_code = $3,
             delivery_error_message = $4
         WHERE id = $5`,
        [
          input.status,
          input.statusTimestamp || input.receivedAt,
          nextErrorCode,
          nextErrorMsg,
          matchedRow.id,
        ]
      );

      await client.query('COMMIT');
      return {
        applied: true,
        duplicate: false,
        matchedRecord: true,
        verificationRecordId: matchedRow.id,
        previousDeliveryStatus: prevStatus,
        currentDeliveryStatus: input.status,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  public async getActiveRecord(
    targetType: VerificationTargetType,
    targetId: string,
    channel: string
  ): Promise<SecureVerificationRecord | null> {
    const now = Date.now();
    const query = `
      SELECT * FROM verification_records
      WHERE target_type = $1 AND target_id = $2 AND channel = $3 AND consumed = 0 AND expires_at >= $4
      ORDER BY created_at DESC
      LIMIT 1
    `;
    const res = await this.pool.query(query, [targetType, targetId, channel, now]);
    if (res.rows.length === 0) return null;
    return this.mapRowToRecord(res.rows[0]);
  }

  public async invalidatePreviousRecords(
    targetType: VerificationTargetType,
    targetId: string,
    channel: string
  ): Promise<void> {
    const now = Date.now();
    await this.pool.query(
      `UPDATE verification_records
       SET consumed = 1, consumed_at = $1
       WHERE target_type = $2 AND target_id = $3 AND channel = $4 AND consumed = 0`,
      [now, targetType, targetId, channel]
    );
  }

  public async saveVerifiedSession(session: ServerVerificationSession): Promise<void> {
    const key = this.buildSessionKey(session.targetType, session.targetId, session.contactType);
    const query = `
      INSERT INTO verified_sessions (
        session_key, target_type, target_id, contact_type,
        contact_hash, contact_masked, verified_at, expires_at, server_signature
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT(session_key) DO UPDATE SET
        contact_hash = EXCLUDED.contact_hash,
        contact_masked = EXCLUDED.contact_masked,
        verified_at = EXCLUDED.verified_at,
        expires_at = EXCLUDED.expires_at,
        server_signature = EXCLUDED.server_signature
    `;
    await this.pool.query(query, [
      key,
      session.targetType,
      session.targetId,
      session.contactType,
      session.contactHash,
      session.contactMasked,
      session.verifiedAt,
      session.expiresAt,
      session.serverSignature,
    ]);
  }

  public async getVerifiedSession(
    targetType: VerificationTargetType,
    targetId: string,
    contactType: 'phone' | 'email'
  ): Promise<ServerVerificationSession | null> {
    const key = this.buildSessionKey(targetType, targetId, contactType);
    const res = await this.pool.query('SELECT * FROM verified_sessions WHERE session_key = $1', [key]);
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    if (Date.now() > Number(row.expires_at)) {
      await this.pool.query('DELETE FROM verified_sessions WHERE session_key = $1', [key]);
      return null;
    }
    return this.mapRowToSession(row);
  }

  public async clearVerifiedSession(targetType: VerificationTargetType, targetId: string): Promise<void> {
    const now = Date.now();
    await this.pool.query(
      'DELETE FROM verified_sessions WHERE target_type = $1 AND target_id = $2',
      [targetType, targetId]
    );
    await this.pool.query(
      `UPDATE verification_records
       SET consumed = 1, consumed_at = $1
       WHERE target_type = $2 AND target_id = $3 AND consumed = 0`,
      [now, targetType, targetId]
    );
  }

  /**
   * Controle atômico de taxa de requisições por chave (IP ou contato).
   * Utiliza transação com SELECT ... FOR UPDATE para evitar race conditions em múltiplas instâncias.
   */
  public async checkRateLimit(
    key: string,
    maxRequests: number,
    windowSeconds: number
  ): Promise<{ isAllowed: boolean; remaining: number; resetInSeconds: number }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const now = Date.now();
      const windowMs = windowSeconds * 1000;

      const selRes = await client.query(
        'SELECT count, first_request_at FROM verification_rate_limits WHERE key = $1 FOR UPDATE',
        [key]
      );

      if (selRes.rows.length === 0 || now - Number(selRes.rows[0].first_request_at) > windowMs) {
        await client.query(
          `INSERT INTO verification_rate_limits (key, count, first_request_at)
           VALUES ($1, 1, $2)
           ON CONFLICT(key) DO UPDATE SET count = 1, first_request_at = EXCLUDED.first_request_at`,
          [key, now]
        );
        await client.query('COMMIT');
        return { isAllowed: true, remaining: maxRequests - 1, resetInSeconds: windowSeconds };
      }

      const currentCount = Number(selRes.rows[0].count);
      const firstRequestAt = Number(selRes.rows[0].first_request_at);

      if (currentCount >= maxRequests) {
        await client.query('COMMIT');
        const resetInSeconds = Math.ceil((firstRequestAt + windowMs - now) / 1000);
        return { isAllowed: false, remaining: 0, resetInSeconds };
      }

      const newCount = currentCount + 1;
      await client.query('UPDATE verification_rate_limits SET count = $1 WHERE key = $2', [newCount, key]);
      await client.query('COMMIT');

      const remaining = maxRequests - newCount;
      const resetInSeconds = Math.ceil((firstRequestAt + windowMs - now) / 1000);
      return { isAllowed: true, remaining, resetInSeconds };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  public async close(): Promise<void> {
    if (!this.isExternalPool) {
      await this.pool.end();
    }
  }
}
