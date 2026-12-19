/**
 * PRAIAPAY — Armazenamento Persistente com SQLite (Servidor)
 * 
 * Implementa `IVerificationStorage` utilizando SQLite nativo do Node.js (`node:sqlite`).
 * 
 * Vantagens:
 * - Persistência real em arquivo local (`.data/praiapay_verification.sqlite`), sobrevivendo
 *   a reinicializações do servidor Express e quedas de processo.
 * - Zero serviços pagos ou provedores de nuvem contratados nesta fase.
 * - Zero dependências externas nativas (C++/node-gyp), usando o motor SQLite 3 embutido no Node.js 22.
 * - Total compatibilidade com as regras de segurança: códigos (hashes SHA-256), tentativas,
 *   expiração, uso único, cooldown e rate limiting.
 * 
 * NOTA DE ARQUITETURA PARA ESCALA EM NUVEM (DOCUMENTAÇÃO DE LIMITAÇÕES):
 * - O SQLite é baseado em arquivo no sistema de arquivos local.
 * - Limitação 1 (Múltiplas instâncias): Se o PraiaPay for executado em múltiplas réplicas
 *   horizontais (ex: Cloud Run com 2+ contêineres simultâneos) sem volume de disco compartilhado,
 *   cada réplica teria seu próprio arquivo de banco de dados.
 * - Limitação 2 (Containers efêmeros): Em ambientes serverless puros com disco descartável,
 *   o arquivo SQLite é reinicializado quando a instância é reciclada.
 * - Solução para produção em nuvem distribuída: Conectar esta mesma interface `IVerificationStorage`
 *   ao Cloud SQL (PostgreSQL), Redis (Memorystore) ou Firestore, mantendo a exata mesma API.
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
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
import {
  assertTestDbIsolation,
  OFFICIAL_VERIFICATION_DB_PATH,
  resolveSqliteDbPath,
  SqlitePathSource,
} from './dbPaths.js';
import { sanitizeErrorMessage } from '../utils/sensitiveRedaction.js';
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
  created_at: number;
  expires_at: number;
  consumed: number;
  consumed_at: number | null;
  attempts_count: number;
  max_attempts: number;
  resend_count: number;
  last_sent_at: number;
  cooldown_seconds: number;
  external_message_id: string | null;
  provider_name: string | null;
  delivery_status: string | null;
  delivery_status_updated_at: number | null;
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
  verified_at: number;
  expires_at: number;
  server_signature: string;
}

interface DbRateLimitRow {
  key: string;
  count: number;
  first_request_at: number;
}

export class SqliteVerificationStorage implements IVerificationStorage {
  private db: DatabaseSync;
  private readonly dbPath: string;
  private readonly resolvedSource: SqlitePathSource;
  private readonly existedBeforeOpen: boolean;
  private journalMode = 'unknown';
  private isClosed = false;

  constructor(customPath?: string) {
    const resolved = resolveSqliteDbPath({
      customPath,
      envVarName: 'VERIFICATION_DB_PATH',
      defaultPath: OFFICIAL_VERIFICATION_DB_PATH,
    });
    assertTestDbIsolation({
      resolvedPath: resolved.dbPath,
      officialPath: OFFICIAL_VERIFICATION_DB_PATH,
      envVarName: 'VERIFICATION_DB_PATH',
    });
    this.dbPath = resolved.dbPath;
    this.resolvedSource = resolved.source;

    if (this.dbPath !== ':memory:') {
      if (fs.existsSync(this.dbPath) && fs.statSync(this.dbPath).isDirectory()) {
        throw new Error(
          `[SQLITE_INVALID_PATH] Caminho do banco de verificação aponta para um diretório: "${this.dbPath}".`
        );
      }
      this.existedBeforeOpen = fs.existsSync(this.dbPath);

      const dir = path.dirname(this.dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      } else {
        try {
          fs.chmodSync(dir, 0o700);
        } catch {
          // ignora se o sistema de arquivos não suportar chmod
        }
      }
    } else {
      this.existedBeforeOpen = false;
    }

    try {
      this.db = new DatabaseSync(this.dbPath);
    } catch (err: any) {
      throw new Error(
        `[SQLITE_OPEN_ERROR] Falha ao abrir banco de verificação em "${this.dbPath}": ${sanitizeErrorMessage(err)}`
      );
    }

    if (this.dbPath !== ':memory:') {
      try {
        fs.chmodSync(this.dbPath, 0o600);
      } catch {
        // ignora se o sistema de arquivos não suportar chmod
      }
    }

    this.initializeSchema();
  }

  private initializeSchema(): void {
    if (this.dbPath !== ':memory:') {
      try {
        const walRow = this.db.prepare('PRAGMA journal_mode = WAL;').get() as
          | { journal_mode?: string }
          | undefined;
        this.journalMode = String(walRow?.journal_mode || 'wal').toLowerCase();
        this.db.exec('PRAGMA synchronous = NORMAL;');
        this.db.exec('PRAGMA busy_timeout = 5000;');
      } catch (err: any) {
        throw new Error(
          `[SQLITE_WAL_ERROR] Falha ao configurar modo WAL no banco de verificação "${this.dbPath}": ${sanitizeErrorMessage(err)}`
        );
      }
    } else {
      this.journalMode = 'memory';
    }

    // Tabela de registros de verificação (hashes, tentativas, validade e observabilidade de entrega)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS verification_records (
        id TEXT PRIMARY KEY,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        destination_hash TEXT NOT NULL,
        destination_masked TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0,
        consumed_at INTEGER,
        attempts_count INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        resend_count INTEGER NOT NULL DEFAULT 0,
        last_sent_at INTEGER NOT NULL,
        cooldown_seconds INTEGER NOT NULL DEFAULT 60,
        external_message_id TEXT,
        provider_name TEXT,
        delivery_status TEXT,
        delivery_status_updated_at INTEGER,
        delivery_error_code TEXT,
        delivery_error_message TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_records_lookup 
        ON verification_records (target_type, target_id, channel, consumed, expires_at);
    `);

    const existingCols = new Set(
      (
        this.db.prepare('PRAGMA table_info(verification_records)').all() as Array<{ name: string }>
      ).map((col) => col.name)
    );
    const observabilityColumns: Array<[string, string]> = [
      ['external_message_id', 'TEXT'],
      ['provider_name', 'TEXT'],
      ['delivery_status', 'TEXT'],
      ['delivery_status_updated_at', 'INTEGER'],
      ['delivery_error_code', 'TEXT'],
      ['delivery_error_message', 'TEXT'],
    ];
    for (const [colName, colType] of observabilityColumns) {
      if (!existingCols.has(colName)) {
        this.db.exec(`ALTER TABLE verification_records ADD COLUMN ${colName} ${colType};`);
      }
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_verif_external_message_id
        ON verification_records (external_message_id)
        WHERE external_message_id IS NOT NULL;
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS whatsapp_webhook_status_events (
        event_key TEXT PRIMARY KEY,
        external_message_id TEXT NOT NULL,
        verification_record_id TEXT,
        status TEXT NOT NULL,
        status_timestamp INTEGER NOT NULL,
        error_code TEXT,
        error_title TEXT,
        received_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_wpp_webhook_events_wamid
        ON whatsapp_webhook_status_events (external_message_id, received_at DESC);
    `);

    // Tabela de sessões autenticadas e verificadas pelo backend
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS verified_sessions (
        session_key TEXT PRIMARY KEY,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        contact_type TEXT NOT NULL,
        contact_hash TEXT NOT NULL,
        contact_masked TEXT NOT NULL,
        verified_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        server_signature TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_expiry 
        ON verified_sessions (expires_at);
    `);

    // Tabela de controle de taxa de requisições (rate limiting)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rate_limits (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        first_request_at INTEGER NOT NULL
      );
    `);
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

  async saveRecord(record: SecureVerificationRecord): Promise<void> {
    const stmt = this.db.prepare(`
      INSERT INTO verification_records (
        id, target_type, target_id, channel, destination_hash, destination_masked,
        code_hash, salt, created_at, expires_at, consumed, consumed_at,
        attempts_count, max_attempts, resend_count, last_sent_at, cooldown_seconds,
        external_message_id, provider_name, delivery_status, delivery_status_updated_at,
        delivery_error_code, delivery_error_message
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        target_type = excluded.target_type,
        target_id = excluded.target_id,
        channel = excluded.channel,
        destination_hash = excluded.destination_hash,
        destination_masked = excluded.destination_masked,
        code_hash = excluded.code_hash,
        salt = excluded.salt,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at,
        consumed = excluded.consumed,
        consumed_at = excluded.consumed_at,
        attempts_count = excluded.attempts_count,
        max_attempts = excluded.max_attempts,
        resend_count = excluded.resend_count,
        last_sent_at = excluded.last_sent_at,
        cooldown_seconds = excluded.cooldown_seconds,
        external_message_id = COALESCE(excluded.external_message_id, verification_records.external_message_id),
        provider_name = COALESCE(excluded.provider_name, verification_records.provider_name),
        delivery_status = COALESCE(excluded.delivery_status, verification_records.delivery_status),
        delivery_status_updated_at = COALESCE(excluded.delivery_status_updated_at, verification_records.delivery_status_updated_at),
        delivery_error_code = COALESCE(excluded.delivery_error_code, verification_records.delivery_error_code),
        delivery_error_message = COALESCE(excluded.delivery_error_message, verification_records.delivery_error_message)
    `);

    stmt.run(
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
      record.deliveryErrorMessage ?? null
    );
  }

  async getRecord(id: string): Promise<SecureVerificationRecord | null> {
    const stmt = this.db.prepare('SELECT * FROM verification_records WHERE id = ?');
    const row = stmt.get(id) as DbVerificationRow | undefined;
    if (!row) return null;
    return this.mapRowToRecord(row);
  }

  async getRecordByExternalMessageId(
    externalMessageId: string
  ): Promise<SecureVerificationRecord | null> {
    const cleanId = String(externalMessageId || '').trim();
    if (!cleanId) return null;
    const stmt = this.db.prepare(
      'SELECT * FROM verification_records WHERE external_message_id = ? ORDER BY created_at DESC LIMIT 1'
    );
    const row = stmt.get(cleanId) as DbVerificationRow | undefined;
    if (!row) return null;
    return this.mapRowToRecord(row);
  }

  async recordWhatsAppWebhookStatusEvent(
    input: WhatsAppWebhookStatusUpdateInput
  ): Promise<WhatsAppWebhookStatusUpdateResult> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const matchedRow = this.db
        .prepare(
          'SELECT id, delivery_status, delivery_error_code, delivery_error_message FROM verification_records WHERE external_message_id = ? ORDER BY created_at DESC LIMIT 1'
        )
        .get(input.externalMessageId) as
        | {
            id: string;
            delivery_status: string | null;
            delivery_error_code: string | null;
            delivery_error_message: string | null;
          }
        | undefined;

      const insertRes = this.db
        .prepare(
          `INSERT INTO whatsapp_webhook_status_events (
            event_key, external_message_id, verification_record_id, status,
            status_timestamp, error_code, error_title, received_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(event_key) DO NOTHING`
        )
        .run(
          input.eventKey,
          input.externalMessageId,
          matchedRow?.id ?? null,
          input.status,
          input.statusTimestamp,
          input.errorCode ?? null,
          input.errorTitle ?? null,
          input.receivedAt
        );

      if (insertRes.changes === 0) {
        this.db.exec('COMMIT');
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
        this.db.exec('COMMIT');
        return {
          applied: false,
          duplicate: false,
          matchedRecord: false,
        };
      }

      const prevStatus = (matchedRow.delivery_status as OtpDeliveryStatus | null) ?? undefined;
      if (!canAdvanceDeliveryStatus(prevStatus, input.status)) {
        this.db.exec('COMMIT');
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

      this.db
        .prepare(
          `UPDATE verification_records
           SET delivery_status = ?,
               delivery_status_updated_at = ?,
               delivery_error_code = ?,
               delivery_error_message = ?
           WHERE id = ?`
        )
        .run(
          input.status,
          input.statusTimestamp || input.receivedAt,
          nextErrorCode,
          nextErrorMsg,
          matchedRow.id
        );

      this.db.exec('COMMIT');
      return {
        applied: true,
        duplicate: false,
        matchedRecord: true,
        verificationRecordId: matchedRow.id,
        previousDeliveryStatus: prevStatus,
        currentDeliveryStatus: input.status,
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  async getActiveRecord(
    targetType: VerificationTargetType,
    targetId: string,
    channel: string
  ): Promise<SecureVerificationRecord | null> {
    const now = Date.now();
    const stmt = this.db.prepare(`
      SELECT * FROM verification_records
      WHERE target_type = ? AND target_id = ? AND channel = ? AND consumed = 0 AND expires_at >= ?
      ORDER BY created_at DESC
      LIMIT 1
    `);

    const row = stmt.get(targetType, targetId, channel, now) as DbVerificationRow | undefined;
    if (!row) return null;
    return this.mapRowToRecord(row);
  }

  async invalidatePreviousRecords(
    targetType: VerificationTargetType,
    targetId: string,
    channel: string
  ): Promise<void> {
    const now = Date.now();
    const stmt = this.db.prepare(`
      UPDATE verification_records
      SET consumed = 1, consumed_at = ?
      WHERE target_type = ? AND target_id = ? AND channel = ? AND consumed = 0
    `);
    stmt.run(now, targetType, targetId, channel);
  }

  async saveVerifiedSession(session: ServerVerificationSession): Promise<void> {
    const key = this.buildSessionKey(session.targetType, session.targetId, session.contactType);
    const stmt = this.db.prepare(`
      INSERT INTO verified_sessions (
        session_key, target_type, target_id, contact_type,
        contact_hash, contact_masked, verified_at, expires_at, server_signature
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_key) DO UPDATE SET
        contact_hash = excluded.contact_hash,
        contact_masked = excluded.contact_masked,
        verified_at = excluded.verified_at,
        expires_at = excluded.expires_at,
        server_signature = excluded.server_signature
    `);

    stmt.run(
      key,
      session.targetType,
      session.targetId,
      session.contactType,
      session.contactHash,
      session.contactMasked,
      session.verifiedAt,
      session.expiresAt,
      session.serverSignature
    );
  }

  async getVerifiedSession(
    targetType: VerificationTargetType,
    targetId: string,
    contactType: 'phone' | 'email'
  ): Promise<ServerVerificationSession | null> {
    const key = this.buildSessionKey(targetType, targetId, contactType);
    const stmt = this.db.prepare('SELECT * FROM verified_sessions WHERE session_key = ?');
    const row = stmt.get(key) as DbSessionRow | undefined;
    if (!row) return null;

    if (Date.now() > Number(row.expires_at)) {
      const deleteStmt = this.db.prepare('DELETE FROM verified_sessions WHERE session_key = ?');
      deleteStmt.run(key);
      return null;
    }

    return this.mapRowToSession(row);
  }

  async clearVerifiedSession(targetType: VerificationTargetType, targetId: string): Promise<void> {
    const deleteSessions = this.db.prepare('DELETE FROM verified_sessions WHERE target_type = ? AND target_id = ?');
    deleteSessions.run(targetType, targetId);

    const now = Date.now();
    const invalidateRecords = this.db.prepare(`
      UPDATE verification_records
      SET consumed = 1, consumed_at = ?
      WHERE target_type = ? AND target_id = ? AND consumed = 0
    `);
    invalidateRecords.run(now, targetType, targetId);
  }

  async checkRateLimit(
    key: string,
    maxRequests: number,
    windowSeconds: number
  ): Promise<{ isAllowed: boolean; remaining: number; resetInSeconds: number }> {
    const now = Date.now();
    const windowMs = windowSeconds * 1000;

    const selectStmt = this.db.prepare('SELECT count, first_request_at FROM rate_limits WHERE key = ?');
    const row = selectStmt.get(key) as DbRateLimitRow | undefined;

    if (!row || now - Number(row.first_request_at) > windowMs) {
      const upsertStmt = this.db.prepare(`
        INSERT INTO rate_limits (key, count, first_request_at) VALUES (?, 1, ?)
        ON CONFLICT(key) DO UPDATE SET count = 1, first_request_at = excluded.first_request_at
      `);
      upsertStmt.run(key, now);
      return { isAllowed: true, remaining: maxRequests - 1, resetInSeconds: windowSeconds };
    }

    const currentCount = Number(row.count);
    const firstRequestAt = Number(row.first_request_at);

    if (currentCount >= maxRequests) {
      const resetInSeconds = Math.ceil((firstRequestAt + windowMs - now) / 1000);
      return { isAllowed: false, remaining: 0, resetInSeconds };
    }

    const newCount = currentCount + 1;
    const updateStmt = this.db.prepare('UPDATE rate_limits SET count = ? WHERE key = ?');
    updateStmt.run(newCount, key);

    const remaining = maxRequests - newCount;
    const resetInSeconds = Math.ceil((firstRequestAt + windowMs - now) / 1000);
    return { isAllowed: true, remaining, resetInSeconds };
  }

  getDbPath(): string {
    return this.dbPath;
  }

  public getStartupDiagnostics() {
    const tables = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;

    return {
      adapter: 'sqlite' as const,
      dbPath: this.dbPath,
      source: this.resolvedSource,
      existedBeforeOpen: this.existedBeforeOpen,
      isOpen: !this.isClosed,
      journalMode: this.journalMode,
      tableCount: tables.length,
    };
  }

  async assertSchemaReady(): Promise<void> {
    if (this.isClosed) {
      throw new Error(`[SQLITE_CLOSED] O banco de verificação "${this.dbPath}" já foi encerrado.`);
    }
    try {
      const quickCheck = this.db.prepare('PRAGMA quick_check(1)').get() as
        | { quick_check?: string }
        | undefined;
      if (quickCheck?.quick_check !== 'ok') {
        throw new Error(`Falha no PRAGMA quick_check em "${this.dbPath}".`);
      }

      const tableRows = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>;
      const existing = new Set(tableRows.map((r) => r.name));
      for (const req of ['verification_records', 'verified_sessions', 'rate_limits']) {
        if (!existing.has(req)) {
          throw new Error(`Tabela obrigatória ausente no banco de verificação: ${req}`);
        }
      }
    } catch (err: any) {
      throw new Error(
        `[SQLITE_VERIFICATION_SCHEMA_ERROR] Falha ao validar "${this.dbPath}": ${sanitizeErrorMessage(err)}`
      );
    }
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    try {
      if (this.dbPath !== ':memory:') {
        try {
          this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
          // ignora falha secundária de checkpoint
        }
      }
      this.db.close();
    } catch {
      // Ignora se já estiver fechada
    }
  }
}
