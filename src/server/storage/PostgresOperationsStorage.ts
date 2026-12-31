/**
 * PRAIAPAY — Armazenamento Persistente de Operações (PostgreSQL)
 * 
 * Implementação corporativa de IOperationsStorage para Google Cloud Run e Cloud SQL:
 * 1. Consultas parametrizadas ($1, $2, ...) prevenindo qualquer SQL Injection.
 * 2. Transações atômicas nativas (BEGIN / COMMIT / ROLLBACK).
 * 3. Bloqueio pessimista por linha (SELECT ... FOR UPDATE) prevenindo:
 *    - Estoque negativo em pedidos concorrentes.
 *    - Check-in simultâneo em comanda ocupada.
 *    - Fechamento duplicado de conta.
 *    - Tentativas simultâneas de PIN de entrega.
 * 4. Idempotência garantida via restrição UNIQUE em client_request_id.
 * 5. Fórmulas contábeis exatas: precisão NUMERIC(12, 2), taxa de serviço de 10% e comissão
 *    de 2.0% estritamente sobre o subtotal de consumo (excluindo taxas de serviço e gorjetas).
 */

import pg from 'pg';
const { Pool, Client } = pg;
import crypto from 'node:crypto';
import {
  KioskProfile,
  MenuItem,
  OrderItemEntry,
  UmbrellaSession,
  BillClosingRequest,
  ZeroConsumptionClosingRecord,
  DailyClosingRecord,
  AttendantCallEntry,
  INITIAL_KIOSKS,
} from '../../data/kiosksData.js';
import { getBrazilTimeStr, getBrazilDateStr, getBrazilDisplayDateStr } from '../../utils/brazilTime.js';
import { PAIRING_CODE_PREFIX, PAIRING_CODE_SUFFIX_LENGTH, normalizePairingCode } from '../../utils/pairingCode.js';
import {
  ALLOWED_KIOSK_PROFILE_CHANGE_FIELDS,
  sanitizeProposedKioskChanges,
} from '../../utils/kioskSupportRequests.js';
import { hashPin, verifyPin, validatePasswordStrength } from './cryptoUtils.js';
import { hasPostgresEnvConfig, resolvePostgresPoolConfig } from './postgresConfig.js';
import { maskDatabaseUrl } from '../utils/testDatabaseSafety.js';
import type {
  IOperationsStorage,
  PublicKioskProfile,
  OperatorAuthResult,
  OperatorRecord,
  CreateOperatorParams,
  OpenComandaParams,
  PlaceOrderParams,
  PlaceOrderBatchParams,
  PlaceOrderBatchResult,
  UpdateOrderStatusParams,
  DeliverOrderParams,
  RequestBillClosingParams,
  AcceptBillClosingParams,
  CancelBillClosingParams,
  FinalizeBillClosingParams,
  DailyCashClosingEntry,
  DailyClosingSummaryData,
  CreateDailyCashClosingParams,
  RequestZeroConsumptionClosingParams,
  ConfirmZeroConsumptionClosingParams,
  AddMenuItemParams,
  AttendantMemberRecord,
  UmbrellaAssignmentRecord,
  ManagerAuthValidationResult,
  UpdateAttendantParams,
  AuthorizedDeviceRecord,
  RegisterDeviceParams,
  PairingTicketRecord,
  AdminActionTicketRecord,
  PlatformAdminRole,
  AdminUserRecord,
  CreateAdminUserParams,
  AdminAuthResult,
  ChangeAdminPasswordParams,
  ChangeAdminPasswordResult,
  CreateAdminPasswordResetChallengeParams,
  CreateAdminPasswordResetChallengeResult,
  ConfirmAdminPasswordResetParams,
  ConfirmAdminPasswordResetResult,
  AdminAuditLogRecord,
  CreateAdminAuditLogParams,
  OnboardingRequestStatus,
  OnboardingRequestOrigin,
  KioskOnboardingRequestRecord,
  CreateOnboardingRequestParams,
  RequestOnboardingInfoParams,
  RejectOnboardingRequestParams,
  ApproveOnboardingRequestParams,
  ApproveOnboardingResult,
  ChangeAttendantPinParams,
  SuspendKioskParams,
  ReactivateKioskParams,
  UpdateKioskProfileParams,
  BillingFrequency,
  KioskBillingStatus,
  BillingSettlementMode,
  DailyClosingPaymentStatus,
  BillingCycleStatus,
  KioskBillingCycleRecord,
  KioskBillingMetadata,
  UpsertBillingCycleParams,
  UpsertBillingCycleOutcome,
  BillingCycleClosingItem,
  RefreshBillingCycleStatusesOutcome,
  BillingPaymentMethod,
  BillingPaymentStatus,
  KioskBillingPaymentRecord,
  DelinquentCycleSummary,
  DelinquentKioskEligibility,
  SuspendKioskDelinquencyParams,
  SuspendKioskDelinquencyOutcome,
  RecordBillingPaymentParams,
  RecordBillingPaymentOutcome,
  EvaluateReactivateKioskParams,
  ReactivateKioskDelinquencyOutcome,
  KioskSalesHistoryItem,
  KioskClosedReceiptHistoryItem,
  KioskFinancialHistoryResult,
  MonthlyEligibleKioskItem,
  ReviewMonthlyBillingEligibilityParams,
  ReviewMonthlyBillingEligibilityOutcome,
  BillingNoticeType,
  BillingNoticeChannel,
  BillingNoticeDeliveryStatus,
  KioskBillingNoticeRecord,
  UpsertBillingNoticeParams,
  UpsertBillingNoticeOutcome,
  UpdateBillingNoticeDeliveryParams,
  ListKioskBillingNoticesFilters,
  MarkBillingNoticeReadOutcome,
  CreateAttendantCallParams,
  CreateAttendantCallResult,
  AcceptAttendantCallParams,
  AcceptAttendantCallResult,
  CloseAttendantCallParams,
  CloseAttendantCallResult,
  CustomerRestrictionStatus,
  CustomerRestrictionIdentifierType,
  CustomerRestrictionRecord,
  CustomerSearchResultItem,
  CheckCustomerRestrictionParams,
  CheckCustomerRestrictionResult,
  ListCustomerRestrictionsFilters,
  ApplyCustomerRestrictionParams,
  ApplyCustomerRestrictionResult,
  KioskSupportRequestType,
  KioskSupportRequestStatus,
  KioskSupportRequestEventType,
  KioskSupportActorType,
  KioskProfileProposedChanges,
  KioskSupportRequestEventRecord,
  KioskSupportRequestRecord,
  CreateKioskSupportRequestParams,
  ListKioskSupportRequestsAdminFilters,
  KioskSupportAdminActionParams,
  ReplyKioskSupportRequestParams,
} from './IOperationsStorage.js';
import { hydrateKioskAttendants } from './kioskAttendantHydration.js';
import type {
  ClosedComandaReceipt,
  ClosedReceiptItem,
  PosPaymentEntry,
  PosPaymentModality,
  PaymentEntryStatus,
  FinancialPeriodPreset,
  KioskPaymentModalityRates,
  FinancialRateHistoryEntry,
  FinancialReportSummary,
  FinancialTransactionEntry,
} from '../../data/kiosksData.js';
import {
  toCents,
  fromCents,
  addMoney,
  calculateSubtotal,
  calculateServiceFee,
  calculateCommission,
  divideMoney,
  isBillableOrderStatus,
  isOpenOrderStatus,
  OpenOrdersExistError,
  ClosingLockedError,
  ClientClosingRequestRequiredError,
  CLIENT_CLOSING_OPERATOR_REQUEST_BLOCKED_MESSAGE,
  validateClientBillClosingSnapshot,
  isBillClosingLockedStatus,
  resolveKioskCommissionPercentage,
  calculateMonthlyBillingEligibleAt,
  resolveBiweeklyCycleStatus,
  DEFAULT_DELINQUENCY_SUSPENSION_DAYS,
  calculateDaysPastDue,
  isCycleEligibleForDelinquencySuspension,
  resolveKioskAggregateBillingStatus,
  PosUnderpaymentError,
  validatePosPaymentEntries,
  isValidPosPaymentModality,
  POS_PAYMENT_MODALITIES,
  DEFAULT_PAYMENT_MODALITY_RATES,
  validatePaymentFeePercentage,
  calculatePaymentModalityFee,
  isValidPaymentEntryStatus,
  resolveFinancialDateRange,
  ALLOWED_PAYMENT_STATUS_TRANSITIONS,
} from '../utils/financialMath.js';
import {
  buildFinancialReportFromRows,
  normalizeRawFinancialRow,
  type RawFinancialPaymentRow,
} from '../utils/financialReportBuilder.js';
import { runPendingMigrations, checkSchemaReady } from '../../db/migrator.js';
import { maskEmail, maskPhone, sanitizeAuditValue } from '../utils/sensitiveRedaction.js';
import { validateDocument, formatCPF, formatCNPJ } from '../../utils/documentValidator.js';
import { formatCEP, formatFullAddress } from '../../utils/cepService.js';
import {
  getPhoneHashCandidates,
  hashIdentifier,
  isValidCpfDigits,
  isValidPhoneDigits,
  isValidSha256Hex,
  maskCpfLGPD,
  maskPhoneLGPD,
  normalizeCpfDigits,
  normalizePhoneDigits,
} from '../../utils/customerIdentifier.js';

function isPoolInstance(val: any): val is pg.Pool {
  return Boolean(val && typeof val === 'object' && typeof val.connect === 'function' && typeof val.query === 'function');
}

export function isClientRequestIdUniqueViolation(err: any): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err.code !== '23505') return false;
  const constraint = String(err.constraint || '').toLowerCase();
  const detail = String(err.detail || '').toLowerCase();
  const message = String(err.message || '').toLowerCase();
  return (
    constraint.includes('client_request_id') ||
    constraint.includes('kiosk_client_req') ||
    constraint.includes('uq_orders_kiosk_client_req') ||
    detail.includes('client_request_id') ||
    detail.includes('kiosk_id, client_request_id') ||
    message.includes('client_request_id') ||
    message.includes('uq_orders_kiosk_client_req')
  );
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(password, salt, 64);
  return `${salt}:${derivedKey.toString('hex')}`;
}

export function verifyPassword(password: string, combinedHash: string): boolean {
  try {
    const [salt, key] = combinedHash.split(':');
    if (!salt || !key) return false;
    const keyBuffer = Buffer.from(key, 'hex');
    const derivedKey = crypto.scryptSync(password, salt, keyBuffer.length);
    return crypto.timingSafeEqual(keyBuffer, derivedKey);
  } catch {
    return false;
  }
}

const BILLING_SCHEDULER_LOCK_ID = 94827103;

export class PostgresOperationsStorage implements IOperationsStorage {
  private pool: pg.Pool;
  private poolConfig?: pg.PoolConfig;
  private isInitialized = false;
  private isExternalPool = false;
  private billingSchedulerLockActive = false;

  constructor(connectionOrConfig?: string | pg.PoolConfig | pg.Pool) {
    if (isPoolInstance(connectionOrConfig)) {
      this.pool = connectionOrConfig;
      this.isExternalPool = true;
      const externalOptions = (connectionOrConfig as any)?.options;
      if (externalOptions && typeof externalOptions === 'object') {
        this.poolConfig = externalOptions as pg.PoolConfig;
      }
    } else {
      if (!connectionOrConfig && !hasPostgresEnvConfig() && process.env.NODE_ENV === 'production') {
        throw new Error('CRITICAL: PostgreSQL connection config is strictly required for PostgreSQL in production.');
      }

      const poolConfig = resolvePostgresPoolConfig(connectionOrConfig, process.env, { max: 10 });
      this.poolConfig = poolConfig;
      this.pool = new Pool(poolConfig);

      // Trata erros de clientes ociosos no pool sem derrubar o processo
      this.pool.on('error', (err) => {
        console.error('Unexpected error on idle PostgreSQL client:', maskDatabaseUrl(String(err?.message || err)));
      });
    }
  }

  /**
   * Helper para transações com liberação garantida de conexão
   */
  public async runInTransaction<T>(action: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await action(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Validador de política de senhas fortes para operadores
   */
  public static validatePasswordStrength(password: string): { valid: boolean; reason?: string } {
    return validatePasswordStrength(password);
  }

  /**
   * Executa explicitamente as migrações SQL versionadas (001_initial_schema.sql, etc.)
   * Utilizado em scripts de setup administrativo e testes, NUNCA executado automaticamente
   * por todas as instâncias HTTP para prevenir concorrência de catálogo no Cloud Run.
   */
  public async initializeSchema(): Promise<void> {
    if (this.isInitialized) return;
    await runPendingMigrations(this.pool);
    this.isInitialized = true;
  }

  /**
   * Valida se as migrações oficiais já foram aplicadas no banco de dados.
   * Lança erro explícito se o esquema não estiver pronto.
   */
  public async assertSchemaReady(): Promise<void> {
    try {
      const ready = await checkSchemaReady(this.pool);
      if (!ready) {
        throw new Error(
          'ESQUEMA POSTGRESQL PENDENTE OU INCOMPLETO: As migrações da base de dados ainda não foram aplicadas na totalidade. ' +
          'Execute explicitamente o comando "npm run migrate:up" antes de iniciar as instâncias HTTP.'
        );
      }
      this.isInitialized = true;
    } catch (err: any) {
      const sanitizedMsg = String(err?.message || err).replace(/postgres(ql)?:\/\/[^@]+@/gi, 'postgresql://***:***@');
      throw new Error(sanitizedMsg);
    }
  }

  /**
   * Semeia quiosques iniciais se a tabela estiver vazia
   */
  public async seedInitialKiosksIfEmpty(initialKiosks: KioskProfile[]): Promise<void> {
    const checkRes = await this.pool.query('SELECT COUNT(*) as count FROM kiosks');
    if (Number(checkRes.rows[0]?.count || 0) > 0) {
      return;
    }

    const now = Date.now();
    await this.runInTransaction(async (client) => {
      for (const k of initialKiosks) {
        await client.query(
          `INSERT INTO kiosks (
            id, code, name, legal_name, document_type, document_number,
            beach, address, city, state, phone, whatsapp, email, region,
            total_umbrellas, occupied_umbrellas, active_orders_count,
            avg_wait_minutes, monthly_revenue, monthly_growth_percent,
            target_growth_percent, monetization_model, fixed_monthly_fee,
            commission_percentage, manager_name, rating, raw_attendants,
            raw_rewards, billing_frequency, billing_started_at, billing_status,
            monthly_billing_eligible_at, settlement_mode, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10, $11, $12, $13, $14,
            $15, $16, $17,
            $18, $19, $20,
            $21, $22, $23,
            $24, $25, $26, $27,
            $28, 'quinzenal', $29, 'regular',
            $30, 'fatura_manual', $31, $32
          ) ON CONFLICT (id) DO NOTHING`,
          [
            k.id,
            k.code,
            k.name,
            k.legalName || null,
            k.documentType || 'CNPJ',
            k.documentNumber || k.cnpj || null,
            k.beach,
            k.address || null,
            k.city,
            k.state,
            k.phone,
            k.whatsapp || null,
            k.email || null,
            k.region,
            k.totalUmbrellas,
            k.occupiedUmbrellas,
            k.activeOrdersCount,
            k.avgWaitMinutes,
            k.monthlyRevenue,
            k.monthlyGrowthPercent,
            k.targetGrowthPercent,
            k.monetizationModel,
            k.fixedMonthlyFee,
            resolveKioskCommissionPercentage(k.commissionPercentage),
            k.managerName,
            k.rating,
            JSON.stringify(k.attendants || []),
            JSON.stringify(k.partnerRewards || []),
            now,
            calculateMonthlyBillingEligibleAt(now),
            now,
            now,
          ]
        );

        // Insere guarda-sóis iniciais com identificador permanente
        for (const u of k.umbrellas) {
          const isOccupied = u.status && u.status !== 'Livre';
          const uPhoneHash = isOccupied ? this.computePhoneHash(u.customerPhone) : null;
          await client.query(
            `INSERT INTO umbrellas (
              kiosk_id, umbrella_number, umbrella_id, qr_code_hash, qr_version, qr_active,
              status, customer_name, customer_phone, phone_hash, security_code, registered_device_id, registered_device_label,
              card_brand, card_last4, card_token, card_token_verified, location_enabled,
              coordinates, people_count, limit_mode, spending_limit, check_in_time,
              customer_phone_verified, customer_phone_proof, customer_email,
              customer_email_verified, customer_email_proof, bill_closing, active_sale_id,
              updated_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6,
              $7, $8, $9, $10, $11, $12, $13,
              $14, $15, $16, $17, $18,
              $19, $20, $21, $22, $23,
              $24, $25, $26,
              $27, $28, $29, $30,
              $31
            ) ON CONFLICT (kiosk_id, umbrella_number) DO NOTHING`,
            [
              k.id,
              u.umbrellaNumber,
              u.umbrellaId || `umb_${crypto.randomUUID()}`,
              u.qrCodeHash,
              u.qrVersion ?? 1,
              u.qrActive === false ? 0 : 1,
              u.status,
              u.customerName || null,
              u.customerPhone || null,
              uPhoneHash,
              u.securityCode || null,
              u.registeredDeviceId || null,
              u.registeredDeviceLabel || null,
              null,
              '',
              null,
              0,
              u.locationEnabled ? 1 : 0,
              u.coordinates || '',
              u.peopleCount || 2,
              u.limitMode || 'per_person',
              u.spendingLimit || 150,
              u.checkInTime || '',
              u.customerPhoneVerified ? 1 : 0,
              u.customerPhoneVerificationProof ? JSON.stringify(u.customerPhoneVerificationProof) : null,
              u.customerEmail || null,
              u.customerEmailVerified ? 1 : 0,
              u.customerEmailVerificationProof ? JSON.stringify(u.customerEmailVerificationProof) : null,
              u.billClosing ? JSON.stringify(u.billClosing) : null,
              u.activeSaleId || null,
              now,
            ]
          );
        }
      }
    });
  }

  // ============================================================================
  // OPERADORES E AUTENTICAÇÃO
  // ============================================================================

  public async isOperatorActive(operatorId: string): Promise<boolean> {
    if (!operatorId) return false;
    const res = await this.pool.query('SELECT active FROM operator_accounts WHERE id = $1', [operatorId]);
    if (res.rows[0] && Number(res.rows[0].active) === 1) return true;

    try {
      const attRes = await this.pool.query('SELECT status FROM attendant_members WHERE id = $1', [operatorId]);
      return Boolean(attRes.rows[0] && attRes.rows[0].status === 'ativo');
    } catch {
      return false;
    }
  }

  public async revokeOperatorSession(operatorId: string): Promise<boolean> {
    if (!operatorId) return false;
    const res = await this.pool.query(
      'UPDATE operator_accounts SET active = 0, updated_at = $1 WHERE id = $2',
      [Date.now(), operatorId]
    );
    return (res.rowCount || 0) > 0;
  }

  public async createOperatorAccount(params: CreateOperatorParams): Promise<OperatorRecord> {
    const { kioskId, username, password, role, name } = params;
    const cleanUser = (username || '').trim().toLowerCase();
    if (!cleanUser || cleanUser.length < 3) {
      throw new Error('Nome de usuário deve ter pelo menos 3 caracteres.');
    }

    const strength = PostgresOperationsStorage.validatePasswordStrength(password);
    if (!strength.valid) {
      throw new Error(strength.reason || 'Senha não atende aos requisitos de segurança.');
    }

    const kioskCheck = await this.pool.query('SELECT id FROM kiosks WHERE id = $1', [kioskId.trim()]);
    if (kioskCheck.rows.length === 0) {
      throw new Error(`Quiosque "${kioskId}" não encontrado.`);
    }

    const userCheck = await this.pool.query('SELECT id FROM operator_accounts WHERE LOWER(username) = $1', [cleanUser]);
    if (userCheck.rows.length > 0) {
      throw new Error(`O usuário "${cleanUser}" já está cadastrado no sistema.`);
    }

    const id = params.id || `op_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const passwordHash = hashPassword(password);
    const mustChange = params.mustChangePassword ? 1 : 0;
    const now = Date.now();

    await this.pool.query(
      `INSERT INTO operator_accounts (
        id, kiosk_id, username, password_hash, role, name,
        active, failed_login_attempts, locked_until,
        must_change_password, token_version, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, 1, 0, 0, $7, 1, $8, $9)`,
      [id, kioskId.trim(), cleanUser, passwordHash, role, name.trim(), mustChange, now, now]
    );

    return {
      id,
      kioskId: kioskId.trim(),
      username: cleanUser,
      role,
      name: name.trim(),
      mustChangePassword: mustChange === 1,
      tokenVersion: 1,
    };
  }

  public async authenticateOperator(
    username: string,
    password: string,
    requestedKioskId?: string
  ): Promise<OperatorAuthResult> {
    const cleanUser = (username || '').trim().toLowerCase();
    const cleanPass = password || '';

    if (!cleanUser || !cleanPass) {
      return { success: false, reason: 'Credenciais inválidas.' };
    }

    const res = await this.pool.query(
      'SELECT * FROM operator_accounts WHERE LOWER(username) = $1 AND active = 1',
      [cleanUser]
    );
    const row = res.rows[0];
    const now = Date.now();

    // Se o usuário não existir, executa scrypt de tempo constante para prevenir enumeração de usuários
    if (!row) {
      verifyPassword(
        cleanPass,
        '00000000000000000000000000000000:00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000'
      );
      return { success: false, reason: 'Credenciais inválidas.' };
    }

    // Verifica bloqueio temporário (lockout)
    if (row.locked_until && Number(row.locked_until) > now) {
      const remainingMinutes = Math.max(1, Math.ceil((Number(row.locked_until) - now) / 60000));
      return {
        success: false,
        reason: `Conta bloqueada temporariamente devido a múltiplas tentativas incorretas. Tente novamente em ${remainingMinutes} minuto(s).`,
        locked: true,
      };
    }

    const isValid = verifyPassword(cleanPass, row.password_hash);
    if (!isValid) {
      const baseAttempts =
        row.locked_until && Number(row.locked_until) > 0 && Number(row.locked_until) <= now
          ? 0
          : Number(row.failed_login_attempts || 0);
      const newFailed = baseAttempts + 1;
      const isLocked = newFailed >= 5;
      const lockUntil = isLocked ? now + 15 * 60 * 1000 : 0;

      await this.pool.query(
        'UPDATE operator_accounts SET failed_login_attempts = $1, locked_until = $2, updated_at = $3 WHERE id = $4',
        [newFailed, lockUntil, now, row.id]
      );

      if (isLocked) {
        return {
          success: false,
          reason: 'Limite de 5 tentativas excedido. A conta foi bloqueada temporariamente por 15 minutos.',
          locked: true,
        };
      }
      return { success: false, reason: 'Credenciais inválidas.' };
    }

    // Bloqueio de Operação: se o quiosque estiver suspenso
    const kioskCheckRes = await this.pool.query('SELECT status FROM kiosks WHERE id = $1', [row.kiosk_id]);
    let financialReadOnlyMode = false;
    let suspensionType: 'delinquency' | 'admin' | undefined;
    let kioskBillingStatus: KioskBillingStatus | undefined;
    let suspensionReason: string | undefined;

    if (kioskCheckRes.rows[0] && kioskCheckRes.rows[0].status === 'suspenso') {
      const canAccessDelinquencyFinance = row.role === 'proprietario' || row.role === 'gerente';
      if (canAccessDelinquencyFinance) {
        const billingRes = await this.pool.query(
          'SELECT billing_status, suspension_reason FROM kiosks WHERE id = $1',
          [row.kiosk_id]
        );
        const billingRow = billingRes.rows[0];
        if (billingRow?.billing_status === 'suspenso_inadimplencia') {
          financialReadOnlyMode = true;
          suspensionType = 'delinquency';
          kioskBillingStatus = 'suspenso_inadimplencia';
          suspensionReason = billingRow.suspension_reason || undefined;
        }
      }

      if (!financialReadOnlyMode) {
        return {
          success: false,
          reason: 'Operação bloqueada: o quiosque está temporariamente suspenso pela administração.',
        };
      }
    }

    // Se requestedKioskId for passado, confere vínculo obrigatório
    if (requestedKioskId && requestedKioskId.trim() !== row.kiosk_id) {
      return { success: false, reason: 'Acesso negado: operador não autorizado para este quiosque.' };
    }

    // Sucesso: zera tentativas de falha
    await this.pool.query(
      'UPDATE operator_accounts SET failed_login_attempts = 0, locked_until = 0, updated_at = $1 WHERE id = $2',
      [now, row.id]
    );

    return {
      success: true,
      ...(financialReadOnlyMode
        ? {
            financialReadOnlyMode: true,
            suspensionType,
            billingStatus: kioskBillingStatus,
            suspensionReason,
          }
        : {}),
      operator: {
        id: row.id,
        kioskId: row.kiosk_id,
        role: row.role as any,
        name: row.name,
        mustChangePassword: Number(row.must_change_password || 0) === 1,
        tokenVersion: Number(row.token_version ?? 1),
      },
    };
  }

  public async getOperatorSecurityState(operatorId: string): Promise<{
    exists: boolean;
    active: boolean;
    kioskId?: string;
    role?: 'proprietario' | 'gerente' | 'atendente';
    name?: string;
    mustChangePassword: boolean;
    tokenVersion: number;
  }> {
    if (!operatorId) {
      return { exists: false, active: false, mustChangePassword: false, tokenVersion: 1 };
    }
    const res = await this.pool.query(
      'SELECT id, kiosk_id, role, name, active, must_change_password, token_version FROM operator_accounts WHERE id = $1',
      [operatorId]
    );
    const row = res.rows[0];
    if (!row) {
      return { exists: false, active: false, mustChangePassword: false, tokenVersion: 1 };
    }
    return {
      exists: true,
      active: Number(row.active) === 1,
      kioskId: row.kiosk_id,
      role: row.role as any,
      name: row.name,
      mustChangePassword: Number(row.must_change_password || 0) === 1,
      tokenVersion: Number(row.token_version ?? 1),
    };
  }

  public async hasPendingOwnerPasswordChange(kioskId: string): Promise<boolean> {
    if (!kioskId) return false;
    const res = await this.pool.query(
      "SELECT 1 FROM operator_accounts WHERE kiosk_id = $1 AND role = 'proprietario' AND active = 1 AND must_change_password = 1 LIMIT 1",
      [kioskId.trim()]
    );
    return res.rows.length > 0;
  }

  public async changeOperatorPassword(params: {
    operatorId: string;
    kioskId: string;
    currentPassword: string;
    newPassword: string;
    clientIp?: string;
  }): Promise<{
    success: boolean;
    errorMessage?: string;
    locked?: boolean;
    operator?: {
      id: string;
      kioskId: string;
      role: 'proprietario' | 'gerente' | 'atendente';
      name: string;
      mustChangePassword: boolean;
      tokenVersion: number;
    };
  }> {
    const { operatorId, kioskId, currentPassword, newPassword, clientIp } = params;
    if (!operatorId || !kioskId || !currentPassword || !newPassword) {
      return { success: false, errorMessage: 'Informe a senha atual e a nova senha.' };
    }

    const res = await this.pool.query('SELECT * FROM operator_accounts WHERE id = $1', [operatorId]);
    const row = res.rows[0];
    const now = Date.now();

    if (!row || Number(row.active) !== 1) {
      return { success: false, errorMessage: 'Conta de operador não encontrada ou desativada.' };
    }

    if (row.kiosk_id !== kioskId.trim()) {
      return { success: false, errorMessage: 'Acesso negado: operador não pertence a este quiosque.' };
    }

    if (row.locked_until && Number(row.locked_until) > now) {
      const remainingMinutes = Math.max(1, Math.ceil((Number(row.locked_until) - now) / 60000));
      return {
        success: false,
        locked: true,
        errorMessage: `Conta bloqueada temporariamente devido a múltiplas tentativas incorretas. Tente novamente em ${remainingMinutes} minuto(s).`,
      };
    }

    const isCurrentValid = verifyPassword(currentPassword, row.password_hash);
    if (!isCurrentValid) {
      const baseAttempts =
        row.locked_until && Number(row.locked_until) > 0 && Number(row.locked_until) <= now
          ? 0
          : Number(row.failed_login_attempts || 0);
      const newFailed = baseAttempts + 1;
      const isLocked = newFailed >= 5;
      const lockUntil = isLocked ? now + 15 * 60 * 1000 : 0;

      await this.pool.query(
        'UPDATE operator_accounts SET failed_login_attempts = $1, locked_until = $2, updated_at = $3 WHERE id = $4',
        [newFailed, lockUntil, now, row.id]
      );

      await this.recordAuditLog({
        kioskId: row.kiosk_id,
        action: 'operator_password_change_failed',
        performedById: row.id,
        performedByRole: row.role,
        clientIp,
        details: JSON.stringify({
          operatorId: row.id,
          username: row.username,
          failedAttempts: newFailed,
          locked: isLocked,
        }),
      });

      if (isLocked) {
        return {
          success: false,
          locked: true,
          errorMessage: 'Limite de 5 tentativas excedido. A conta foi bloqueada temporariamente por 15 minutos.',
        };
      }
      return { success: false, errorMessage: 'Senha atual incorreta.' };
    }

    if (currentPassword === newPassword || verifyPassword(newPassword, row.password_hash)) {
      return {
        success: false,
        errorMessage: 'A nova senha deve ser diferente da senha atual.',
      };
    }

    const strength = PostgresOperationsStorage.validatePasswordStrength(newPassword);
    if (!strength.valid) {
      return {
        success: false,
        errorMessage: strength.reason || 'A nova senha não atende aos requisitos mínimos de segurança.',
      };
    }

    const newPasswordHash = hashPassword(newPassword);
    const wasMandatory = Number(row.must_change_password || 0) === 1;
    const newTokenVersion = Number(row.token_version ?? 1) + 1;

    await this.pool.query(
      `UPDATE operator_accounts
       SET password_hash = $1,
           must_change_password = 0,
           token_version = $2,
           failed_login_attempts = 0,
           locked_until = 0,
           updated_at = $3
       WHERE id = $4`,
      [newPasswordHash, newTokenVersion, now, row.id]
    );

    await this.recordAuditLog({
      kioskId: row.kiosk_id,
      action: 'operator_password_changed',
      performedById: row.id,
      performedByRole: row.role,
      clientIp,
      details: JSON.stringify({
        operatorId: row.id,
        username: row.username,
        role: row.role,
        mandatoryRotationCompleted: wasMandatory,
        tokenVersion: newTokenVersion,
      }),
    });

    return {
      success: true,
      operator: {
        id: row.id,
        kioskId: row.kiosk_id,
        role: row.role as any,
        name: row.name,
        mustChangePassword: false,
        tokenVersion: newTokenVersion,
      },
    };
  }

  // ============================================================================
  // QUIOSQUES
  // ============================================================================

  public async getKiosks(): Promise<KioskProfile[]> {
    const res = await this.pool.query('SELECT * FROM kiosks WHERE deleted_at IS NULL ORDER BY name ASC');
    const result: KioskProfile[] = [];

    for (const row of res.rows) {
      const menu = await this.getMenu(row.id);
      const umbrellas = await this.getUmbrellas(row.id);
      const orders = await this.getOrders(row.id);
      const attendantMembers = await this.getAttendants(row.id);
      const summary = await this.computeDailyClosingSummaryPg(this.pool, row.id);
      const dailyClosing = this.toKioskDailyClosingRecord(summary);

      result.push(
        this.mapRowToKioskProfile(row, menu, umbrellas, orders, dailyClosing, attendantMembers)
      );
    }

    return result;
  }

  public async getKiosk(kioskId: string): Promise<KioskProfile | null> {
    const res = await this.pool.query('SELECT * FROM kiosks WHERE id = $1 AND deleted_at IS NULL', [kioskId]);
    const row = res.rows[0];
    if (!row) return null;

    const menu = await this.getMenu(kioskId);
    const umbrellas = await this.getUmbrellas(kioskId);
    const orders = await this.getOrders(kioskId);
    const attendantMembers = await this.getAttendants(kioskId);
    const summary = await this.computeDailyClosingSummaryPg(this.pool, kioskId);
    const dailyClosing = this.toKioskDailyClosingRecord(summary);

    return this.mapRowToKioskProfile(row, menu, umbrellas, orders, dailyClosing, attendantMembers);
  }

  public async createKiosk(k: KioskProfile): Promise<KioskProfile> {
    const now = Date.now();
    return this.runInTransaction(async (client) => {
      await client.query(
        `INSERT INTO kiosks (
          id, code, name, legal_name, document_type, document_number,
          beach, address, cep, street, number, neighborhood, complement, reference_point,
          city, state, phone, whatsapp, email, region,
          total_umbrellas, occupied_umbrellas, active_orders_count,
          avg_wait_minutes, monthly_revenue, monthly_growth_percent,
          target_growth_percent, monetization_model, fixed_monthly_fee,
          commission_percentage, manager_name, rating, raw_attendants,
          raw_rewards, status, deleted_at,
          billing_frequency, billing_started_at, billing_status,
          monthly_billing_eligible_at, settlement_mode,
          created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11, $12, $13, $14,
          $15, $16, $17, $18, $19, $20,
          $21, $22, $23,
          $24, $25, $26,
          $27, $28, $29,
          $30, $31, $32, $33,
          $34, $35, NULL,
          'quinzenal', $36, 'regular',
          $37, 'fatura_manual',
          $38, $39
        )
        ON CONFLICT (id) DO UPDATE SET
          code = EXCLUDED.code,
          name = EXCLUDED.name,
          legal_name = EXCLUDED.legal_name,
          document_type = EXCLUDED.document_type,
          document_number = EXCLUDED.document_number,
          beach = EXCLUDED.beach,
          address = EXCLUDED.address,
          cep = EXCLUDED.cep,
          street = EXCLUDED.street,
          number = EXCLUDED.number,
          neighborhood = EXCLUDED.neighborhood,
          complement = EXCLUDED.complement,
          reference_point = EXCLUDED.reference_point,
          city = EXCLUDED.city,
          state = EXCLUDED.state,
          phone = EXCLUDED.phone,
          whatsapp = EXCLUDED.whatsapp,
          email = EXCLUDED.email,
          region = EXCLUDED.region,
          total_umbrellas = EXCLUDED.total_umbrellas,
          occupied_umbrellas = EXCLUDED.occupied_umbrellas,
          active_orders_count = EXCLUDED.active_orders_count,
          avg_wait_minutes = EXCLUDED.avg_wait_minutes,
          monthly_revenue = EXCLUDED.monthly_revenue,
          monthly_growth_percent = EXCLUDED.monthly_growth_percent,
          target_growth_percent = EXCLUDED.target_growth_percent,
          monetization_model = EXCLUDED.monetization_model,
          fixed_monthly_fee = EXCLUDED.fixed_monthly_fee,
          commission_percentage = EXCLUDED.commission_percentage,
          manager_name = EXCLUDED.manager_name,
          rating = EXCLUDED.rating,
          raw_attendants = EXCLUDED.raw_attendants,
          raw_rewards = EXCLUDED.raw_rewards,
          status = EXCLUDED.status,
          deleted_at = NULL,
          updated_at = EXCLUDED.updated_at`,
        [
          k.id,
          k.code || k.id,
          k.name,
          k.legalName || null,
          k.documentType || 'CNPJ',
          k.documentNumber || k.cnpj || null,
          k.beach,
          k.address || null,
          k.cep || null,
          k.street || null,
          k.number || null,
          k.neighborhood || null,
          k.complement || null,
          k.referencePoint || null,
          k.city,
          k.state,
          k.phone,
          k.whatsapp || null,
          k.email || null,
          k.region || 'Sudeste',
          k.totalUmbrellas,
          k.occupiedUmbrellas || 0,
          k.activeOrdersCount || 0,
          k.avgWaitMinutes || 15,
          k.monthlyRevenue || 0,
          k.monthlyGrowthPercent || 0,
          k.targetGrowthPercent || 20,
          k.monetizationModel || 'percentage',
          k.fixedMonthlyFee || 0,
          resolveKioskCommissionPercentage(k.commissionPercentage),
          k.managerName || '',
          k.rating || 5.0,
          JSON.stringify(k.attendants || []),
          JSON.stringify(k.partnerRewards || []),
          k.status || 'ativo',
          now,
          calculateMonthlyBillingEligibleAt(now),
          now,
          now,
        ]
      );

      if (k.umbrellas && k.umbrellas.length > 0) {
        for (const u of k.umbrellas) {
          const isOccupied = u.status && u.status !== 'Livre';
          const uPhoneHash = isOccupied ? this.computePhoneHash(u.customerPhone) : null;
          await client.query(
            `INSERT INTO umbrellas (
              kiosk_id, umbrella_number, umbrella_id, qr_code_hash, qr_version, qr_active,
              status, customer_name, customer_phone, phone_hash, security_code, registered_device_id, registered_device_label,
              card_brand, card_last4, card_token, card_token_verified, location_enabled,
              coordinates, people_count, limit_mode, spending_limit, check_in_time,
              customer_phone_verified, customer_phone_proof, customer_email,
              customer_email_verified, customer_email_proof, bill_closing, active_sale_id,
              updated_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6,
              $7, $8, $9, $10, $11, $12, $13,
              $14, $15, $16, $17, $18,
              $19, $20, $21, $22, $23,
              $24, $25, $26,
              $27, $28, $29, $30,
              $31
            )
            ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET
              umbrella_id = COALESCE(umbrellas.umbrella_id, EXCLUDED.umbrella_id),
              qr_code_hash = EXCLUDED.qr_code_hash,
              status = EXCLUDED.status,
              customer_name = EXCLUDED.customer_name,
              customer_phone = CASE
                WHEN EXCLUDED.status = 'Livre' THEN NULL
                WHEN EXCLUDED.customer_phone LIKE '%*%' THEN COALESCE(umbrellas.customer_phone, EXCLUDED.customer_phone)
                ELSE EXCLUDED.customer_phone
              END,
              phone_hash = CASE
                WHEN EXCLUDED.status = 'Livre' THEN NULL
                ELSE COALESCE(EXCLUDED.phone_hash, umbrellas.phone_hash)
              END,
              security_code = EXCLUDED.security_code,
              registered_device_id = EXCLUDED.registered_device_id,
              registered_device_label = EXCLUDED.registered_device_label,
              card_brand = EXCLUDED.card_brand,
              card_last4 = EXCLUDED.card_last4,
              card_token = EXCLUDED.card_token,
              card_token_verified = EXCLUDED.card_token_verified,
              location_enabled = EXCLUDED.location_enabled,
              coordinates = EXCLUDED.coordinates,
              people_count = EXCLUDED.people_count,
              limit_mode = EXCLUDED.limit_mode,
              spending_limit = EXCLUDED.spending_limit,
              check_in_time = EXCLUDED.check_in_time,
              customer_phone_verified = EXCLUDED.customer_phone_verified,
              customer_phone_proof = EXCLUDED.customer_phone_proof,
              customer_email = EXCLUDED.customer_email,
              customer_email_verified = EXCLUDED.customer_email_verified,
              customer_email_proof = EXCLUDED.customer_email_proof,
              bill_closing = EXCLUDED.bill_closing,
              active_sale_id = EXCLUDED.active_sale_id,
              updated_at = EXCLUDED.updated_at`,
            [
              k.id,
              u.umbrellaNumber,
              u.umbrellaId || `umb_${crypto.randomUUID()}`,
              u.qrCodeHash,
              u.qrVersion ?? 1,
              u.qrActive === false ? 0 : 1,
              u.status || 'Livre',
              u.customerName || null,
              u.customerPhone || null,
              uPhoneHash,
              u.securityCode || null,
              u.registeredDeviceId || null,
              u.registeredDeviceLabel || null,
              null,
              '',
              null,
              0,
              u.locationEnabled ? 1 : 0,
              u.coordinates || '',
              u.peopleCount || 2,
              u.limitMode || 'per_person',
              u.spendingLimit || 150,
              u.checkInTime || '',
              u.customerPhoneVerified ? 1 : 0,
              u.customerPhoneVerificationProof ? JSON.stringify(u.customerPhoneVerificationProof) : null,
              u.customerEmail || null,
              u.customerEmailVerified ? 1 : 0,
              u.customerEmailVerificationProof ? JSON.stringify(u.customerEmailVerificationProof) : null,
              u.billClosing ? JSON.stringify(u.billClosing) : null,
              u.activeSaleId || null,
              now,
            ]
          );
        }
      }

      const cleanPin = String(k.managerPin || (k as any).pin || '').trim();
      if (/^\d{4,6}$/.test(cleanPin)) {
        const mgrPinHash = hashPin(cleanPin);
        const mgrId = `att_${k.id}_mgr`;
        const mgrName = (k.managerName || 'Responsável').trim();
        const mgrRole = k.userRole === 'gerente' ? 'gerente' : 'proprietario';
        await client.query(
          `INSERT INTO attendant_members (
            id, kiosk_id, name, pin_hash, role, status,
            failed_pin_attempts, locked_until, current_device_id,
            last_login_at, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, 'ativo', 0, 0, NULL, NULL, $6, $7)
          ON CONFLICT(kiosk_id, id) DO UPDATE SET
            name = EXCLUDED.name,
            pin_hash = EXCLUDED.pin_hash,
            role = EXCLUDED.role,
            status = 'ativo',
            updated_at = EXCLUDED.updated_at`,
          [mgrId, k.id, mgrName, mgrPinHash, mgrRole, now, now]
        );
      }

      return k;
    });
  }

  public async softDeleteKiosk(kioskId: string): Promise<boolean> {
    const now = Date.now();
    return this.runInTransaction(async (client) => {
      const res = await client.query(
        'UPDATE kiosks SET deleted_at = $1, updated_at = $2 WHERE id = $3 AND deleted_at IS NULL',
        [now, now, kioskId]
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  public async updateKioskProfile(params: UpdateKioskProfileParams): Promise<KioskProfile> {
    const cleanKioskId = String(params.kioskId || '').trim();
    if (!cleanKioskId) {
      throw new Error('QUIOSQUE_NAO_ENCONTRADO');
    }

    const name = String(params.name || '').trim().slice(0, 128);
    const legalName = String(params.legalName || '').trim().slice(0, 255);
    const documentType = params.documentType === 'CPF' ? 'CPF' : 'CNPJ';
    const rawDoc = String(params.documentNumber || '').trim();
    const docValidation = validateDocument(rawDoc, documentType);
    if (!docValidation.isValid) {
      throw new Error(`DOCUMENTO_INVALIDO:${docValidation.errorMessage || `Informe um ${documentType} válido.`}`);
    }
    const documentNumber = (documentType === 'CPF' ? formatCPF(rawDoc) : formatCNPJ(rawDoc)).slice(0, 32);

    const beach = String(params.beach || '').trim().slice(0, 128);
    const rawCep = String(params.cep || '').trim();
    const cepDigits = rawCep.replace(/\D/g, '');
    if (rawCep && cepDigits.length !== 8) {
      throw new Error('CEP_INVALIDO');
    }
    const cep = cepDigits ? formatCEP(cepDigits).slice(0, 16) : null;

    const street = String(params.street || '').trim().slice(0, 255) || null;
    const number = String(params.number || '').trim().slice(0, 32) || null;
    const neighborhood = String(params.neighborhood || '').trim().slice(0, 128) || null;
    const complement = String(params.complement || '').trim().slice(0, 128) || null;
    const referencePoint = String(params.referencePoint || '').trim().slice(0, 255) || null;
    const city = String(params.city || '').trim().slice(0, 64);
    const state = String(params.state || '').trim().toUpperCase().slice(0, 16);
    const phone = String(params.phone ?? '').trim().slice(0, 32);
    const whatsapp = String(params.whatsapp || '').trim().slice(0, 32) || null;
    const email = String(params.email || '').trim().toLowerCase().slice(0, 128);
    const managerName = String(params.managerName || '').trim().slice(0, 128);

    if (!name || !legalName || !beach || !city || !state || !managerName || !email || (!whatsapp && !phone)) {
      throw new Error('DADOS_CADASTRAIS_OBRIGATORIOS');
    }

    const address =
      formatFullAddress({
        cep: cep || undefined,
        street: street || undefined,
        number: number || undefined,
        neighborhood: neighborhood || undefined,
        complement: complement || undefined,
        referencePoint: referencePoint || undefined,
        city,
        state,
        beach,
        address: params.address,
      }) || null;

    await this.runInTransaction(async (client) => {
      const existingRes = await client.query(
        'SELECT * FROM kiosks WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [cleanKioskId]
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new Error('QUIOSQUE_NAO_ENCONTRADO');
      }

      const now = Date.now();
      await client.query(
        `UPDATE kiosks
         SET name = $1,
             legal_name = $2,
             document_type = $3,
             document_number = $4,
             beach = $5,
             address = $6,
             cep = $7,
             street = $8,
             number = $9,
             neighborhood = $10,
             complement = $11,
             reference_point = $12,
             city = $13,
             state = $14,
             phone = $15,
             whatsapp = $16,
             email = $17,
             manager_name = $18,
             updated_at = $19
         WHERE id = $20 AND deleted_at IS NULL`,
        [
          name,
          legalName,
          documentType,
          documentNumber,
          beach,
          address,
          cep,
          street,
          number,
          neighborhood,
          complement,
          referencePoint,
          city,
          state,
          phone,
          whatsapp,
          email,
          managerName,
          now,
          cleanKioskId,
        ]
      );

      const changedFields: string[] = [];
      const compareField = (field: string, prevVal: unknown, nextVal: unknown) => {
        const a = prevVal === null || prevVal === undefined ? '' : String(prevVal).trim();
        const b = nextVal === null || nextVal === undefined ? '' : String(nextVal).trim();
        if (a !== b) changedFields.push(field);
      };

      compareField('name', existing.name, name);
      compareField('legalName', existing.legal_name, legalName);
      compareField('documentType', existing.document_type, documentType);
      compareField('documentNumber', existing.document_number, documentNumber);
      compareField('beach', existing.beach, beach);
      compareField('cep', existing.cep, cep);
      compareField('street', existing.street, street);
      compareField('number', existing.number, number);
      compareField('neighborhood', existing.neighborhood, neighborhood);
      compareField('complement', existing.complement, complement);
      compareField('referencePoint', existing.reference_point, referencePoint);
      compareField('address', existing.address, address);
      compareField('city', existing.city, city);
      compareField('state', existing.state, state);
      compareField('phone', existing.phone, phone);
      compareField('whatsapp', existing.whatsapp, whatsapp);
      compareField('email', existing.email, email);
      compareField('managerName', existing.manager_name, managerName);

      await this.recordAuditLogWithClient(client, {
        kioskId: cleanKioskId,
        action: 'update_kiosk_profile',
        performedById: params.performedByOperatorId,
        performedByRole: params.performedByRole,
        deviceId: params.deviceId,
        clientIp: params.clientIp,
        details: JSON.stringify({
          changedFields,
          previous: {
            name: existing.name,
            legalName: existing.legal_name,
            documentType: existing.document_type,
            beach: existing.beach,
            city: existing.city,
            state: existing.state,
            managerName: existing.manager_name,
            phoneMasked: maskPhone(existing.phone),
            whatsappMasked: maskPhone(existing.whatsapp),
            emailMasked: maskEmail(existing.email),
          },
          next: {
            name,
            legalName,
            documentType,
            beach,
            city,
            state,
            managerName,
            phoneMasked: maskPhone(phone),
            whatsappMasked: maskPhone(whatsapp),
            emailMasked: maskEmail(email),
          },
        }),
      });
    });

    const updatedKiosk = await this.getKiosk(cleanKioskId);
    if (!updatedKiosk) {
      throw new Error('QUIOSQUE_NAO_ENCONTRADO');
    }
    return updatedKiosk;
  }

  public async getPublicKiosks(): Promise<PublicKioskProfile[]> {
    const res = await this.pool.query("SELECT * FROM kiosks WHERE (status IS NULL OR status = 'ativo') AND deleted_at IS NULL ORDER BY name ASC");
    const result: PublicKioskProfile[] = [];

    for (const row of res.rows) {
      const menu = await this.getMenu(row.id);
      const occRes = await this.pool.query(
        "SELECT COUNT(*) as occupied FROM umbrellas WHERE kiosk_id = $1 AND status != 'Livre'",
        [row.id]
      );
      const occupiedUmbrellas = Number(occRes.rows[0]?.occupied || 0);

      const ordRes = await this.pool.query(
        "SELECT COUNT(*) as active FROM orders WHERE kiosk_id = $1 AND status IN ('Aguardando Aceite', 'Aceite · Preparando')",
        [row.id]
      );
      const activeOrdersCount = Number(ordRes.rows[0]?.active || 0);

      result.push({
        id: row.id,
        code: row.code,
        name: row.name,
        beach: row.beach,
        address: row.address || undefined,
        cep: row.cep || undefined,
        street: row.street || undefined,
        number: row.number || undefined,
        neighborhood: row.neighborhood || undefined,
        complement: row.complement || undefined,
        referencePoint: row.reference_point || undefined,
        city: row.city,
        state: row.state,
        phone: row.phone,
        whatsapp: row.whatsapp || undefined,
        region: row.region as any,
        totalUmbrellas: Number(row.total_umbrellas),
        occupiedUmbrellas,
        activeOrdersCount,
        avgWaitMinutes: Number(row.avg_wait_minutes),
        rating: Number(row.rating),
        status: (row.status as any) || 'ativo',
        menu,
      });
    }

    return result;
  }

  public async getPublicKiosk(kioskId: string): Promise<PublicKioskProfile | null> {
    const res = await this.pool.query(
      "SELECT * FROM kiosks WHERE id = $1 AND deleted_at IS NULL AND (status IS NULL OR status = 'ativo')",
      [kioskId]
    );
    const row = res.rows[0];
    if (!row) return null;

    const menu = await this.getMenu(kioskId);
    const occRes = await this.pool.query(
      "SELECT COUNT(*) as occupied FROM umbrellas WHERE kiosk_id = $1 AND status != 'Livre'",
      [kioskId]
    );
    const occupiedUmbrellas = Number(occRes.rows[0]?.occupied || 0);

    const ordRes = await this.pool.query(
      "SELECT COUNT(*) as active FROM orders WHERE kiosk_id = $1 AND status IN ('Aguardando Aceite', 'Aceite · Preparando')",
      [kioskId]
    );
    const activeOrdersCount = Number(ordRes.rows[0]?.active || 0);

    return {
      id: row.id,
      code: row.code,
      name: row.name,
      beach: row.beach,
      address: row.address || undefined,
      cep: row.cep || undefined,
      street: row.street || undefined,
      number: row.number || undefined,
      neighborhood: row.neighborhood || undefined,
      complement: row.complement || undefined,
      referencePoint: row.reference_point || undefined,
      city: row.city,
      state: row.state,
      phone: row.phone,
      whatsapp: row.whatsapp || undefined,
      region: row.region as any,
      totalUmbrellas: Number(row.total_umbrellas),
      occupiedUmbrellas,
      activeOrdersCount,
      avgWaitMinutes: Number(row.avg_wait_minutes),
      rating: Number(row.rating),
      status: (row.status as any) || 'ativo',
      menu,
    };
  }

  private mapRowToKioskProfile(
    row: any,
    menu: MenuItem[],
    umbrellas: UmbrellaSession[],
    orders: OrderItemEntry[],
    dailyClosing?: DailyClosingRecord,
    attendantMembers: AttendantMemberRecord[] = []
  ): KioskProfile {
    const attendants = hydrateKioskAttendants({
      attendantMembers,
      rawAttendants: row.raw_attendants,
      umbrellas,
    });
    const partnerRewards = typeof row.raw_rewards === 'string'
      ? JSON.parse(row.raw_rewards)
      : (row.raw_rewards || undefined);

    let createdAt: number | undefined;
    if (row.created_at !== undefined && row.created_at !== null) {
      if (typeof row.created_at === 'number' && Number.isFinite(row.created_at)) {
        createdAt = row.created_at;
      } else if (row.created_at instanceof Date) {
        createdAt = row.created_at.getTime();
      } else if (typeof row.created_at === 'string') {
        const asNum = Number(row.created_at);
        if (!Number.isNaN(asNum) && Number.isFinite(asNum)) {
          createdAt = asNum;
        } else {
          const parsed = Date.parse(row.created_at);
          if (!Number.isNaN(parsed)) {
            createdAt = parsed;
          }
        }
      }
    }

    const status = row.status !== undefined && row.status !== null ? String(row.status) : undefined;

    return {
      id: row.id,
      code: row.code,
      name: row.name,
      legalName: row.legal_name || undefined,
      documentType: row.document_type || undefined,
      documentNumber: row.document_number || undefined,
      beach: row.beach,
      address: row.address || undefined,
      cep: row.cep || undefined,
      street: row.street || undefined,
      number: row.number || undefined,
      neighborhood: row.neighborhood || undefined,
      complement: row.complement || undefined,
      referencePoint: row.reference_point || undefined,
      city: row.city,
      state: row.state,
      phone: row.phone,
      whatsapp: row.whatsapp || undefined,
      email: row.email || undefined,
      region: row.region as any,
      totalUmbrellas: Number(row.total_umbrellas),
      occupiedUmbrellas: umbrellas.filter((u) => u.status !== 'Livre').length,
      activeOrdersCount: orders.filter(
        (o) => o.status === 'Aguardando Aceite' || o.status === 'Aceite · Preparando'
      ).length,
      avgWaitMinutes: Number(row.avg_wait_minutes),
      monthlyRevenue: Number(row.monthly_revenue),
      monthlyGrowthPercent: Number(row.monthly_growth_percent),
      targetGrowthPercent: Number(row.target_growth_percent),
      monetizationModel: row.monetization_model as any,
      fixedMonthlyFee: Number(row.fixed_monthly_fee),
      commissionPercentage: Number(row.commission_percentage),
      managerName: row.manager_name,
      rating: Number(row.rating),
      status,
      billingStatus: (row.billing_status || 'regular') as KioskBillingStatus,
      suspensionReason: row.suspension_reason ? String(row.suspension_reason) : undefined,
      suspendedAt: row.suspended_at !== null && row.suspended_at !== undefined ? Number(row.suspended_at) : undefined,
      suspendedByAdminId: row.suspended_by_admin_id ? String(row.suspended_by_admin_id) : undefined,
      createdAt,
      attendants,
      partnerRewards,
      menu,
      umbrellas,
      orders,
      dailyClosing,
    };
  }

  // ============================================================================
  // CARDÁPIOS E ESTOQUE
  // ============================================================================

  public async getMenu(kioskId: string): Promise<MenuItem[]> {
    const res = await this.pool.query(
      'SELECT * FROM menu_items WHERE kiosk_id = $1 ORDER BY category ASC, name ASC',
      [kioskId]
    );

    return res.rows.map((r) => ({
      id: r.id,
      name: r.name,
      category: r.category as any,
      description: r.description,
      price: Number(r.price),
      prepTimeMinutes: Number(r.prep_time_minutes),
      inStock: Boolean(r.in_stock),
      stockQuantity: r.stock_quantity !== null && r.stock_quantity !== undefined ? Number(r.stock_quantity) : undefined,
      imageUrl: r.image_url || '',
      servingInfo: r.serving_info || '',
      voiceKeywords: typeof r.voice_keywords === 'string' ? JSON.parse(r.voice_keywords) : (r.voice_keywords || []),
    }));
  }

  public async getMenuItem(kioskId: string, itemId: string): Promise<MenuItem | null> {
    const res = await this.pool.query(
      'SELECT * FROM menu_items WHERE kiosk_id = $1 AND id = $2',
      [kioskId, itemId]
    );
    const r = res.rows[0];
    if (!r) return null;

    return {
      id: r.id,
      name: r.name,
      category: r.category as any,
      description: r.description || '',
      price: Number(r.price),
      prepTimeMinutes: Number(r.prep_time_minutes),
      inStock: Boolean(r.in_stock),
      stockQuantity: r.stock_quantity !== null && r.stock_quantity !== undefined ? Number(r.stock_quantity) : undefined,
      imageUrl: r.image_url || '',
      servingInfo: r.serving_info || '',
      voiceKeywords: typeof r.voice_keywords === 'string' ? JSON.parse(r.voice_keywords) : (r.voice_keywords || []),
    };
  }

  public async addMenuItem(kioskId: string, item: AddMenuItemParams): Promise<MenuItem> {
    const kioskCheck = await this.pool.query('SELECT id FROM kiosks WHERE id = $1', [kioskId]);
    if (kioskCheck.rows.length === 0) {
      throw new Error(`Quiosque "${kioskId}" não encontrado.`);
    }

    const cleanName = (item.name || '').trim();
    if (!cleanName) throw new Error('O nome do produto é obrigatório.');

    const cleanCategory = (item.category || '').trim();
    if (!cleanCategory) throw new Error('A categoria do produto é obrigatória.');

    const numPrice = fromCents(toCents(Number(item.price)));
    if (isNaN(numPrice) || numPrice <= 0) {
      throw new Error('O preço de venda deve ser um valor numérico positivo em Reais (R$).');
    }

    const now = Date.now();
    const itemId = item.id && item.id.trim() ? item.id.trim() : `prod_${now}_${Math.random().toString(36).slice(2, 7)}`;
    const prepTime = typeof item.prepTimeMinutes === 'number' && item.prepTimeMinutes >= 0 ? Math.floor(item.prepTimeMinutes) : 10;
    const inStock = item.inStock !== false ? 1 : 0;
    const stockQty = typeof item.stockQuantity === 'number' && !isNaN(item.stockQuantity) ? Math.max(0, Math.floor(item.stockQuantity)) : null;

    await this.pool.query(
      `INSERT INTO menu_items (
        id, kiosk_id, name, category, description, price,
        prep_time_minutes, in_stock, stock_quantity, image_url,
        serving_info, voice_keywords, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        itemId,
        kioskId,
        cleanName,
        cleanCategory,
        (item.description || '').trim(),
        numPrice.toFixed(2),
        prepTime,
        inStock,
        stockQty,
        item.imageUrl || null,
        (item.servingInfo || '').trim() || null,
        JSON.stringify(item.voiceKeywords || []),
        now,
        now,
      ]
    );

    return {
      id: itemId,
      name: cleanName,
      category: cleanCategory as any,
      description: (item.description || '').trim(),
      price: numPrice,
      prepTimeMinutes: prepTime,
      inStock: Boolean(inStock),
      stockQuantity: stockQty !== null ? stockQty : undefined,
      imageUrl: item.imageUrl || '',
      servingInfo: (item.servingInfo || '').trim(),
      voiceKeywords: item.voiceKeywords || [],
    };
  }

  public async updateMenuItem(kioskId: string, itemId: string, updates: Partial<MenuItem>): Promise<MenuItem> {
    const existing = await this.getMenuItem(kioskId, itemId);
    if (!existing) {
      throw new Error(`Produto "${itemId}" não encontrado no cardápio do quiosque "${kioskId}".`);
    }

    const updatedName = updates.name !== undefined ? updates.name.trim() : existing.name;
    if (!updatedName) throw new Error('O nome do produto não pode ficar em branco.');

    const updatedCategory = updates.category !== undefined ? updates.category.trim() : existing.category;
    if (!updatedCategory) throw new Error('A categoria do produto não pode ficar em branco.');

    let updatedPrice = existing.price;
    if (updates.price !== undefined) {
      const p = Number(updates.price);
      if (isNaN(p) || p <= 0) throw new Error('O preço de venda deve ser maior que zero.');
      updatedPrice = fromCents(toCents(p));
    }

    const updatedDescription = updates.description !== undefined ? updates.description.trim() : existing.description;
    const updatedPrepTime = updates.prepTimeMinutes !== undefined ? Math.max(0, Math.floor(updates.prepTimeMinutes)) : existing.prepTimeMinutes;
    const updatedInStock = updates.inStock !== undefined ? (updates.inStock ? 1 : 0) : (existing.inStock ? 1 : 0);
    const updatedStockQty = updates.stockQuantity !== undefined
      ? (updates.stockQuantity !== null ? Math.max(0, Math.floor(updates.stockQuantity)) : null)
      : (existing.stockQuantity !== undefined ? existing.stockQuantity : null);
    const updatedImageUrl = updates.imageUrl !== undefined ? updates.imageUrl : existing.imageUrl;
    const updatedServingInfo = updates.servingInfo !== undefined ? updates.servingInfo.trim() : existing.servingInfo;
    const updatedVoiceKeywords = updates.voiceKeywords !== undefined ? updates.voiceKeywords : existing.voiceKeywords;

    const now = Date.now();
    await this.pool.query(
      `UPDATE menu_items 
       SET name = $1, category = $2, description = $3, price = $4,
           prep_time_minutes = $5, in_stock = $6, stock_quantity = $7,
           image_url = $8, serving_info = $9, voice_keywords = $10, updated_at = $11
       WHERE id = $12 AND kiosk_id = $13`,
      [
        updatedName,
        updatedCategory,
        updatedDescription,
        updatedPrice.toFixed(2),
        updatedPrepTime,
        updatedInStock,
        updatedStockQty,
        updatedImageUrl || null,
        updatedServingInfo || null,
        JSON.stringify(updatedVoiceKeywords || []),
        now,
        itemId,
        kioskId,
      ]
    );

    return {
      id: itemId,
      name: updatedName,
      category: updatedCategory as any,
      description: updatedDescription,
      price: updatedPrice,
      prepTimeMinutes: updatedPrepTime,
      inStock: Boolean(updatedInStock),
      stockQuantity: updatedStockQty !== null ? updatedStockQty : undefined,
      imageUrl: updatedImageUrl || '',
      servingInfo: updatedServingInfo,
      voiceKeywords: updatedVoiceKeywords,
    };
  }

  public async deleteMenuItem(kioskId: string, itemId: string): Promise<boolean> {
    const res = await this.pool.query(
      'DELETE FROM menu_items WHERE id = $1 AND kiosk_id = $2',
      [itemId, kioskId]
    );
    return (res.rowCount || 0) > 0;
  }

  public async updateMenuItemStock(
    kioskId: string,
    itemId: string,
    inStock: boolean,
    stockQuantity?: number
  ): Promise<void> {
    const now = Date.now();
    if (stockQuantity !== undefined) {
      await this.pool.query(
        'UPDATE menu_items SET in_stock = $1, stock_quantity = $2, updated_at = $3 WHERE id = $4 AND kiosk_id = $5',
        [inStock ? 1 : 0, stockQuantity, now, itemId, kioskId]
      );
    } else {
      await this.pool.query(
        'UPDATE menu_items SET in_stock = $1, updated_at = $2 WHERE id = $3 AND kiosk_id = $4',
        [inStock ? 1 : 0, now, itemId, kioskId]
      );
    }
  }

  // ============================================================================
  // IMAGENS DE PRODUTOS
  // ============================================================================

  public async saveProductImage(
    kioskId: string,
    mimeType: string,
    base64Data: string,
    sizeBytes: number
  ): Promise<{ id: string; url: string }> {
    const kioskCheck = await this.pool.query('SELECT id FROM kiosks WHERE id = $1', [kioskId]);
    if (kioskCheck.rows.length === 0) {
      throw new Error(`Quiosque "${kioskId}" não encontrado.`);
    }

    const imageId = `img_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const now = Date.now();

    await this.pool.query(
      'INSERT INTO product_images (id, kiosk_id, mime_type, data, size_bytes, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [imageId, kioskId, mimeType, base64Data, sizeBytes, now]
    );

    return {
      id: imageId,
      url: `/api/kiosks/${kioskId}/images/${imageId}`,
    };
  }

  public async getProductImage(kioskId: string, imageId: string): Promise<{ mimeType: string; data: string } | null> {
    const res = await this.pool.query(
      'SELECT mime_type, data FROM product_images WHERE id = $1 AND kiosk_id = $2',
      [imageId, kioskId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      mimeType: row.mime_type,
      data: row.data,
    };
  }

  // ============================================================================
  // GUARDA-SÓIS E COMANDAS
  // ============================================================================

  public async getUmbrellas(kioskId: string): Promise<UmbrellaSession[]> {
    const res = await this.pool.query(
      `SELECT 
         u.*,
         a.attendant_id,
         a.assigned_device_id,
         a.transfer_status,
         a.pending_target_attendant_id,
         a.pending_requested_at,
         m.name AS attendant_name,
         target_m.name AS pending_target_attendant_name
       FROM umbrellas u
       INNER JOIN kiosks k
         ON u.kiosk_id = k.id
       LEFT JOIN umbrella_assignments a
         ON u.kiosk_id = a.kiosk_id AND u.umbrella_number = a.umbrella_number
       LEFT JOIN attendant_members m
         ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
       LEFT JOIN attendant_members target_m
         ON a.kiosk_id = target_m.kiosk_id AND a.pending_target_attendant_id = target_m.id
       WHERE u.kiosk_id = $1
         AND (k.total_umbrellas IS NULL OR k.total_umbrellas <= 0 OR u.umbrella_number <= k.total_umbrellas OR u.status != 'Livre')
       ORDER BY u.umbrella_number ASC`,
      [kioskId]
    );
    return res.rows.map((r) => this.mapRowToUmbrella(r));
  }

  public async getUmbrella(kioskId: string, umbrellaNumber: number): Promise<UmbrellaSession | null> {
    const res = await this.pool.query(
      `SELECT 
         u.*,
         a.attendant_id,
         a.assigned_device_id,
         a.transfer_status,
         a.pending_target_attendant_id,
         a.pending_requested_at,
         m.name AS attendant_name,
         target_m.name AS pending_target_attendant_name
       FROM umbrellas u
       LEFT JOIN umbrella_assignments a
         ON u.kiosk_id = a.kiosk_id AND u.umbrella_number = a.umbrella_number
       LEFT JOIN attendant_members m
         ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
       LEFT JOIN attendant_members target_m
         ON a.kiosk_id = target_m.kiosk_id AND a.pending_target_attendant_id = target_m.id
       WHERE u.kiosk_id = $1 AND u.umbrella_number = $2`,
      [kioskId, umbrellaNumber]
    );
    const row = res.rows[0];
    if (!row) return null;
    return this.mapRowToUmbrella(row);
  }

  public async getActiveComandaByDevice(
    deviceId: string,
    kioskId?: string
  ): Promise<{ kioskId: string; umbrella: UmbrellaSession } | null> {
    if (!deviceId) return null;
    let sql = `
      SELECT 
        u.*,
        a.attendant_id,
        a.assigned_device_id,
        a.transfer_status,
        a.pending_target_attendant_id,
        a.pending_requested_at,
        m.name AS attendant_name,
        target_m.name AS pending_target_attendant_name
      FROM umbrellas u
      LEFT JOIN umbrella_assignments a
        ON u.kiosk_id = a.kiosk_id AND u.umbrella_number = a.umbrella_number
      LEFT JOIN attendant_members m
        ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
      LEFT JOIN attendant_members target_m
        ON a.kiosk_id = target_m.kiosk_id AND a.pending_target_attendant_id = target_m.id
      WHERE u.registered_device_id = $1 AND u.status != 'Livre'
    `;
    const params: any[] = [deviceId];
    if (kioskId) {
      sql += ' AND u.kiosk_id = $2';
      params.push(kioskId);
    }
    sql += ' ORDER BY u.updated_at DESC LIMIT 1';

    const res = await this.pool.query(sql, params);
    const row = res.rows[0];
    if (!row) return null;

    return {
      kioskId: row.kiosk_id,
      umbrella: this.mapRowToUmbrella(row, false),
    };
  }

  private computePhoneHash(rawPhone?: string | null): string | null {
    if (!rawPhone) return null;
    const str = String(rawPhone);
    if (str.includes('*')) return null;
    const digits = str.replace(/\D/g, '');
    if (!digits) return null;
    return crypto.createHash('sha256').update(digits).digest('hex');
  }

  private computePhoneHashLegacy55(rawPhone?: string | null): string | null {
    if (!rawPhone) return null;
    const str = String(rawPhone);
    if (str.includes('*')) return null;
    const digits = str.replace(/\D/g, '');
    if (digits.length >= 12 && digits.length <= 13 && digits.startsWith('55')) {
      return crypto.createHash('sha256').update(digits.slice(2)).digest('hex');
    }
    return null;
  }

  private doesRowMatchPhoneHash(
    row: { phone_hash?: string | null; customer_phone?: string | null } | null | undefined,
    targetHash?: string | null
  ): boolean {
    if (!row || !targetHash) return false;
    const normalizedTarget = String(targetHash).trim().toLowerCase();
    if (!normalizedTarget) return false;

    if (row.phone_hash) {
      const normalizedStored = String(row.phone_hash).trim().toLowerCase();
      if (normalizedStored === normalizedTarget) return true;
    }

    const directPhoneHash = this.computePhoneHash(row.customer_phone);
    if (directPhoneHash && directPhoneHash === normalizedTarget) return true;

    const legacy55Hash = this.computePhoneHashLegacy55(row.customer_phone);
    if (legacy55Hash && legacy55Hash === normalizedTarget) return true;

    return false;
  }

  public async getUmbrellaPhoneHash(kioskId: string, umbrellaNumber: number): Promise<string | null> {
    const res = await this.pool.query(
      'SELECT phone_hash, customer_phone FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2',
      [kioskId, umbrellaNumber]
    );
    const row = res.rows[0];
    if (!row) return null;
    if (row.phone_hash) return String(row.phone_hash).trim().toLowerCase();
    return this.computePhoneHash(row.customer_phone) || this.computePhoneHashLegacy55(row.customer_phone);
  }

  public async getOwnerComandaPinIfHasOrder(params: {
    kioskId: string;
    umbrellaNumber: number;
    phoneHash: string;
    activeSaleId?: string | null;
  }): Promise<string | null> {
    const { kioskId, umbrellaNumber, phoneHash, activeSaleId } = params;
    if (!kioskId || !umbrellaNumber || !phoneHash) return null;

    const res = await this.pool.query(
      `SELECT status, security_code, phone_hash, customer_phone, active_sale_id, bill_closing
       FROM umbrellas
       WHERE kiosk_id = $1 AND umbrella_number = $2`,
      [kioskId, umbrellaNumber]
    );
    const row = res.rows[0];
    if (!row || row.status === 'Livre') return null;

    if (row.bill_closing) {
      try {
        const parsed = typeof row.bill_closing === 'string' ? JSON.parse(row.bill_closing) : row.bill_closing;
        if (parsed?.status === 'cobrado_concluido') return null;
      } catch {
        // Ignora JSON inválido de bill_closing
      }
    }

    if (!this.doesRowMatchPhoneHash(row, phoneHash)) return null;

    const rawPin = row.security_code ? String(row.security_code).trim() : '';
    if (!/^\d{4}$/.test(rawPin)) return null;

    const effectiveSaleId = activeSaleId || (row.active_sale_id ? String(row.active_sale_id) : null);
    const ordRes = effectiveSaleId
      ? await this.pool.query(
          `SELECT 1 AS found
           FROM orders
           WHERE kiosk_id = $1
             AND umbrella_number = $2
             AND active_sale_id = $3
             AND status != 'Arquivado'
             AND status != 'Negado · Produto Acabou'
           LIMIT 1`,
          [kioskId, umbrellaNumber, effectiveSaleId]
        )
      : await this.pool.query(
          `SELECT 1 AS found
           FROM orders
           WHERE kiosk_id = $1
             AND umbrella_number = $2
             AND phone_hash = $3
             AND status != 'Arquivado'
             AND status != 'Negado · Produto Acabou'
           LIMIT 1`,
          [kioskId, umbrellaNumber, phoneHash]
        );

    return ordRes.rows.length > 0 ? rawPin : null;
  }

  private isBillClosingFinalized(rawBillClosing: unknown): boolean {
    if (!rawBillClosing) return false;
    try {
      const parsed = typeof rawBillClosing === 'string' ? JSON.parse(rawBillClosing) : rawBillClosing;
      return (parsed as any)?.status === 'cobrado_concluido';
    } catch {
      return false;
    }
  }

  public async findActiveUmbrellaByPhoneHash(
    kioskId: string,
    phoneHash: string,
    preferredUmbrellaNumber?: number
  ): Promise<{ umbrellaNumber: number; activeSaleId?: string | null; status: string } | null> {
    const normalizedHash = phoneHash ? String(phoneHash).trim().toLowerCase() : '';
    if (!kioskId || !normalizedHash) return null;
    const res = await this.pool.query(
      `SELECT umbrella_number, active_sale_id, status, bill_closing, phone_hash, customer_phone
       FROM umbrellas
       WHERE kiosk_id = $1 AND status != 'Livre'
         AND (LOWER(COALESCE(phone_hash, '')) = $2 OR BTRIM(COALESCE(phone_hash, '')) = '')
       ORDER BY updated_at DESC`,
      [kioskId, normalizedHash]
    );
    const activeMatches: Array<{ umbrellaNumber: number; activeSaleId?: string | null; status: string }> = [];
    for (const row of res.rows) {
      if (!this.doesRowMatchPhoneHash(row, normalizedHash)) continue;
      if (!this.isBillClosingFinalized(row.bill_closing)) {
        activeMatches.push({
          umbrellaNumber: Number(row.umbrella_number),
          activeSaleId: row.active_sale_id || null,
          status: String(row.status),
        });
      }
    }
    if (activeMatches.length === 0) return null;
    if (preferredUmbrellaNumber !== undefined) {
      const preferred = activeMatches.find((m) => m.umbrellaNumber === Number(preferredUmbrellaNumber));
      if (preferred) return preferred;
    }
    return activeMatches[0];
  }

  public async resolveActiveComandaForSession(params: {
    kioskId: string;
    umbrellaNumber: number;
    phoneHash: string;
    activeSaleId?: string | null;
  }): Promise<{ umbrella: UmbrellaSession; umbrellaNumber: number; wasTransferred: boolean } | null> {
    const { kioskId, umbrellaNumber, phoneHash, activeSaleId } = params;
    if (!kioskId || !phoneHash) return null;

    const currentRes = await this.pool.query(
      `SELECT u.*, a.attendant_id, m.name AS attendant_name, a.assigned_device_id,
              a.transfer_status, a.pending_target_attendant_id,
              pm.name AS pending_target_attendant_name, a.pending_requested_at
       FROM umbrellas u
       LEFT JOIN umbrella_assignments a
         ON a.kiosk_id = u.kiosk_id AND a.umbrella_number = u.umbrella_number
       LEFT JOIN attendant_members m
         ON m.kiosk_id = u.kiosk_id AND m.id = a.attendant_id
       LEFT JOIN attendant_members pm
         ON pm.kiosk_id = u.kiosk_id AND pm.id = a.pending_target_attendant_id
       WHERE u.kiosk_id = $1 AND u.umbrella_number = $2`,
      [kioskId, umbrellaNumber]
    );
    const currentRow = currentRes.rows[0];
    if (currentRow && currentRow.status !== 'Livre') {
      const saleMatches =
        !activeSaleId ||
        !currentRow.active_sale_id ||
        String(currentRow.active_sale_id) === String(activeSaleId);
      if (this.doesRowMatchPhoneHash(currentRow, phoneHash) && saleMatches) {
        return {
          umbrella: this.mapRowToUmbrella(currentRow, false),
          umbrellaNumber: Number(currentRow.umbrella_number),
          wasTransferred: false,
        };
      }
    }

    // Fail-closed: só resolve transferência para outro guarda-sol se activeSaleId estiver no token assinado
    if (!activeSaleId) return null;

    const movedRes = await this.pool.query(
      `SELECT u.*, a.attendant_id, m.name AS attendant_name, a.assigned_device_id,
              a.transfer_status, a.pending_target_attendant_id,
              pm.name AS pending_target_attendant_name, a.pending_requested_at
       FROM umbrellas u
       LEFT JOIN umbrella_assignments a
         ON a.kiosk_id = u.kiosk_id AND a.umbrella_number = u.umbrella_number
       LEFT JOIN attendant_members m
         ON m.kiosk_id = u.kiosk_id AND m.id = a.attendant_id
       LEFT JOIN attendant_members pm
         ON pm.kiosk_id = u.kiosk_id AND pm.id = a.pending_target_attendant_id
       WHERE u.kiosk_id = $1 AND u.active_sale_id = $2 AND LOWER(COALESCE(u.phone_hash, '')) = $3 AND u.status != 'Livre'
       LIMIT 1`,
      [kioskId, activeSaleId, String(phoneHash).trim().toLowerCase()]
    );
    const movedRow = movedRes.rows[0];
    if (!movedRow) return null;

    const resolvedNumber = Number(movedRow.umbrella_number);
    return {
      umbrella: this.mapRowToUmbrella(movedRow, false),
      umbrellaNumber: resolvedNumber,
      wasTransferred: resolvedNumber !== Number(umbrellaNumber),
    };
  }

  public async transferUmbrellaAtomic(params: {
    kioskId: string;
    fromUmbrellaNumber: number;
    toUmbrellaNumber: number;
    reason?: string;
    performedByOperatorId: string;
    performedByName?: string;
    performedByRole: string;
    attendantId?: string | null;
    deviceId?: string;
    clientIp?: string;
  }): Promise<{
    sourceUmbrella: UmbrellaSession;
    targetUmbrella: UmbrellaSession;
    fromUmbrellaNumber: number;
    toUmbrellaNumber: number;
    activeSaleId: string | null;
    ordersTransferred: number;
    transferredAt: number;
    reason: string | null;
  }> {
    const {
      kioskId,
      fromUmbrellaNumber,
      toUmbrellaNumber,
      reason,
      performedByOperatorId,
      performedByName,
      performedByRole,
      attendantId,
      deviceId,
      clientIp,
    } = params;

    if (
      !Number.isInteger(fromUmbrellaNumber) ||
      fromUmbrellaNumber <= 0 ||
      !Number.isInteger(toUmbrellaNumber) ||
      toUmbrellaNumber <= 0 ||
      fromUmbrellaNumber === toUmbrellaNumber
    ) {
      throw new Error('TRANSFERENCIA_INVALIDA');
    }

    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 200) : null;

    return this.runInTransaction(async (client) => {
      // Lock do quiosque serializa transferências para guarda-sóis ainda não materializados
      const kioskRes = await client.query(
        'SELECT id, status, deleted_at, total_umbrellas FROM kiosks WHERE id = $1 FOR UPDATE',
        [kioskId]
      );
      const kioskRow = kioskRes.rows[0];
      if (!kioskRow || kioskRow.deleted_at) {
        throw new Error('QUIOSQUE_NAO_ENCONTRADO');
      }
      if (String(kioskRow.status || 'ativo').toLowerCase() !== 'ativo') {
        throw new Error('QUIOSQUE_INATIVO');
      }

      // Lock ordenado por umbrella_number ASC previne deadlocks em transferências cruzadas simultâneas
      const minNum = Math.min(fromUmbrellaNumber, toUmbrellaNumber);
      const maxNum = Math.max(fromUmbrellaNumber, toUmbrellaNumber);
      const lockedRowsRes = await client.query(
        `SELECT * FROM umbrellas
         WHERE kiosk_id = $1 AND umbrella_number IN ($2, $3)
         ORDER BY umbrella_number ASC
         FOR UPDATE`,
        [kioskId, minNum, maxNum]
      );
      const sourceRow = lockedRowsRes.rows.find((r: any) => Number(r.umbrella_number) === fromUmbrellaNumber);
      const destRow = lockedRowsRes.rows.find((r: any) => Number(r.umbrella_number) === toUmbrellaNumber);

      if (!sourceRow || sourceRow.status === 'Livre') {
        throw new Error('ORIGEM_SEM_COMANDA_ATIVA');
      }
      if (this.isBillClosingFinalized(sourceRow.bill_closing)) {
        throw new Error('COMANDA_ORIGEM_ENCERRADA');
      }

      const maxUmbrellas = Number(kioskRow.total_umbrellas || 0);
      if (!destRow && (maxUmbrellas <= 0 || toUmbrellaNumber > maxUmbrellas)) {
        throw new Error('DESTINO_NAO_ENCONTRADO');
      }
      if (destRow) {
        if (destRow.qr_active !== undefined && destRow.qr_active !== null && Number(destRow.qr_active) === 0) {
          throw new Error('DESTINO_BLOQUEADO_OU_INDISPONIVEL');
        }
        if (destRow.status !== 'Livre') {
          throw new Error('DESTINO_OCUPADO');
        }
      }

      const destOrdersRes = await client.query(
        `SELECT 1 AS found FROM orders
         WHERE kiosk_id = $1 AND umbrella_number = $2 AND status != 'Arquivado'
         LIMIT 1`,
        [kioskId, toUmbrellaNumber]
      );
      if (destOrdersRes.rows.length > 0) {
        throw new Error('DESTINO_OCUPADO');
      }

      const now = Date.now();
      const destUmbrellaId = destRow?.umbrella_id || `umb_${crypto.randomUUID()}`;
      const destQrCodeHash = destRow?.qr_code_hash || `QR-${kioskId}-${toUmbrellaNumber}`;
      const destQrVersion = destRow?.qr_version ? Number(destRow.qr_version) : 1;
      const destQrActive =
        destRow?.qr_active !== undefined && destRow?.qr_active !== null
          ? Number(destRow.qr_active) !== 0
          : true;

      await client.query(
        `INSERT INTO umbrellas (
           kiosk_id, umbrella_number, umbrella_id, qr_code_hash, qr_version, qr_active,
           status, customer_name, customer_phone, phone_hash, security_code,
           registered_device_id, registered_device_label, card_brand, card_last4,
           card_token, card_token_verified, location_enabled, coordinates,
           people_count, limit_mode, spending_limit, check_in_time,
           customer_phone_verified, customer_phone_proof, customer_email,
           customer_email_verified, customer_email_proof, bill_closing,
           active_sale_id, last_delivery_pin_hash, updated_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,
           $7,$8,$9,$10,$11,
           $12,$13,$14,$15,
           $16,$17,$18,$19,
           $20,$21,$22,$23,
           $24,$25,$26,
           $27,$28,$29,
           $30,$31,$32
         )
         ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET
           status = EXCLUDED.status,
           customer_name = EXCLUDED.customer_name,
           customer_phone = EXCLUDED.customer_phone,
           phone_hash = EXCLUDED.phone_hash,
           security_code = EXCLUDED.security_code,
           registered_device_id = EXCLUDED.registered_device_id,
           registered_device_label = EXCLUDED.registered_device_label,
           card_brand = EXCLUDED.card_brand,
           card_last4 = EXCLUDED.card_last4,
           card_token = EXCLUDED.card_token,
           card_token_verified = EXCLUDED.card_token_verified,
           location_enabled = EXCLUDED.location_enabled,
           coordinates = EXCLUDED.coordinates,
           people_count = EXCLUDED.people_count,
           limit_mode = EXCLUDED.limit_mode,
           spending_limit = EXCLUDED.spending_limit,
           check_in_time = EXCLUDED.check_in_time,
           customer_phone_verified = EXCLUDED.customer_phone_verified,
           customer_phone_proof = EXCLUDED.customer_phone_proof,
           customer_email = EXCLUDED.customer_email,
           customer_email_verified = EXCLUDED.customer_email_verified,
           customer_email_proof = EXCLUDED.customer_email_proof,
           bill_closing = EXCLUDED.bill_closing,
           active_sale_id = EXCLUDED.active_sale_id,
           last_delivery_pin_hash = EXCLUDED.last_delivery_pin_hash,
           updated_at = EXCLUDED.updated_at`,
        [
          kioskId,
          toUmbrellaNumber,
          destUmbrellaId,
          destQrCodeHash,
          destQrVersion,
          destQrActive ? 1 : 0,
          sourceRow.status,
          sourceRow.customer_name ?? null,
          sourceRow.customer_phone ?? null,
          sourceRow.phone_hash ?? null,
          sourceRow.security_code ?? null,
          sourceRow.registered_device_id ?? null,
          sourceRow.registered_device_label ?? null,
          sourceRow.card_brand ?? null,
          sourceRow.card_last4 ?? '',
          sourceRow.card_token ?? null,
          sourceRow.card_token_verified ? 1 : 0,
          sourceRow.location_enabled ? 1 : 0,
          sourceRow.coordinates ?? null,
          Number(sourceRow.people_count) || 2,
          sourceRow.limit_mode || 'per_person',
          Number(sourceRow.spending_limit) || 0,
          sourceRow.check_in_time ?? null,
          sourceRow.customer_phone_verified ? 1 : 0,
          sourceRow.customer_phone_proof
            ? typeof sourceRow.customer_phone_proof === 'string'
              ? sourceRow.customer_phone_proof
              : JSON.stringify(sourceRow.customer_phone_proof)
            : null,
          sourceRow.customer_email ?? null,
          sourceRow.customer_email_verified ? 1 : 0,
          sourceRow.customer_email_proof
            ? typeof sourceRow.customer_email_proof === 'string'
              ? sourceRow.customer_email_proof
              : JSON.stringify(sourceRow.customer_email_proof)
            : null,
          sourceRow.bill_closing
            ? typeof sourceRow.bill_closing === 'string'
              ? sourceRow.bill_closing
              : JSON.stringify(sourceRow.bill_closing)
            : null,
          sourceRow.active_sale_id ?? null,
          sourceRow.last_delivery_pin_hash ?? null,
          now,
        ]
      );

      await client.query(
        `UPDATE umbrellas
         SET status = 'Livre',
             customer_name = NULL,
             customer_phone = NULL,
             phone_hash = NULL,
             security_code = NULL,
             registered_device_id = NULL,
             registered_device_label = NULL,
             card_brand = NULL,
             card_last4 = '',
             card_token = NULL,
             card_token_verified = 0,
             location_enabled = 0,
             coordinates = NULL,
             people_count = 2,
             limit_mode = 'per_person',
             spending_limit = 150,
             check_in_time = NULL,
             customer_phone_verified = 0,
             customer_phone_proof = NULL,
             customer_email = NULL,
             customer_email_verified = 0,
             customer_email_proof = NULL,
             bill_closing = NULL,
             active_sale_id = NULL,
             last_delivery_pin_hash = NULL,
             updated_at = $1
         WHERE kiosk_id = $2 AND umbrella_number = $3`,
        [now, kioskId, fromUmbrellaNumber]
      );

      const activeSaleId = sourceRow.active_sale_id ? String(sourceRow.active_sale_id) : null;
      const ordersRes = activeSaleId
        ? await client.query(
            `SELECT id, ordered_by FROM orders
             WHERE kiosk_id = $1 AND umbrella_number = $2 AND status != 'Arquivado'
               AND (active_sale_id = $3 OR active_sale_id IS NULL)`,
            [kioskId, fromUmbrellaNumber, activeSaleId]
          )
        : await client.query(
            `SELECT id, ordered_by FROM orders
             WHERE kiosk_id = $1 AND umbrella_number = $2 AND status != 'Arquivado'`,
            [kioskId, fromUmbrellaNumber]
          );

      const tagRegex = new RegExp(`(^|\\s)#${fromUmbrellaNumber}(?=\\b|$)`);
      for (const ord of ordersRes.rows) {
        const currentOrderedBy = String(ord.ordered_by || '');
        const updatedOrderedBy = tagRegex.test(currentOrderedBy)
          ? currentOrderedBy.replace(tagRegex, `$1#${toUmbrellaNumber}`)
          : currentOrderedBy;
        await client.query(
          `UPDATE orders SET umbrella_number = $1, ordered_by = $2, updated_at = $3
           WHERE id = $4 AND kiosk_id = $5`,
          [toUmbrellaNumber, updatedOrderedBy, now, ord.id, kioskId]
        );
      }

      if (activeSaleId) {
        await client.query(
          `UPDATE attendant_calls
           SET umbrella_number = $1
           WHERE kiosk_id = $2 AND umbrella_number = $3 AND status IN ('pendente', 'aceito')
             AND (active_sale_id = $4 OR active_sale_id IS NULL)`,
          [toUmbrellaNumber, kioskId, fromUmbrellaNumber, activeSaleId]
        );
      } else {
        await client.query(
          `UPDATE attendant_calls
           SET umbrella_number = $1
           WHERE kiosk_id = $2 AND umbrella_number = $3 AND status IN ('pendente', 'aceito')`,
          [toUmbrellaNumber, kioskId, fromUmbrellaNumber]
        );
      }

      const srcAttemptRes = await client.query(
        'SELECT failed_attempts, locked_until FROM delivery_pin_attempts WHERE kiosk_id = $1 AND umbrella_number = $2',
        [kioskId, fromUmbrellaNumber]
      );
      await client.query(
        'DELETE FROM delivery_pin_attempts WHERE kiosk_id = $1 AND umbrella_number = $2',
        [kioskId, toUmbrellaNumber]
      );
      if (srcAttemptRes.rows.length > 0) {
        const srcAttempt = srcAttemptRes.rows[0];
        await client.query(
          `INSERT INTO delivery_pin_attempts (kiosk_id, umbrella_number, failed_attempts, locked_until, updated_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [kioskId, toUmbrellaNumber, srcAttempt.failed_attempts, srcAttempt.locked_until, now]
        );
        await client.query(
          'DELETE FROM delivery_pin_attempts WHERE kiosk_id = $1 AND umbrella_number = $2',
          [kioskId, fromUmbrellaNumber]
        );
      }

      const srcAssignRes = await client.query(
        'SELECT * FROM umbrella_assignments WHERE kiosk_id = $1 AND umbrella_number = $2',
        [kioskId, fromUmbrellaNumber]
      );
      const srcAssign = srcAssignRes.rows[0];
      if (srcAssign && srcAssign.attendant_id) {
        const destAssignRes = await client.query(
          'SELECT * FROM umbrella_assignments WHERE kiosk_id = $1 AND umbrella_number = $2',
          [kioskId, toUmbrellaNumber]
        );
        const destAssign = destAssignRes.rows[0];
        if (!destAssign || !destAssign.attendant_id) {
          await client.query(
            `INSERT INTO umbrella_assignments (
               kiosk_id, umbrella_number, attendant_id, assigned_device_id,
               assigned_by_operator_id, assigned_at, transfer_status, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, 'nenhum', $7)
             ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET
               attendant_id = EXCLUDED.attendant_id,
               assigned_device_id = EXCLUDED.assigned_device_id,
               assigned_by_operator_id = EXCLUDED.assigned_by_operator_id,
               assigned_at = EXCLUDED.assigned_at,
               transfer_status = 'nenhum',
               pending_target_attendant_id = NULL,
               pending_requested_by = NULL,
               pending_requested_at = NULL,
               updated_at = EXCLUDED.updated_at`,
            [
              kioskId,
              toUmbrellaNumber,
              srcAssign.attendant_id,
              srcAssign.assigned_device_id ?? null,
              srcAssign.assigned_by_operator_id ?? performedByOperatorId,
              srcAssign.assigned_at ?? now,
              now,
            ]
          );
        }
      }

      await this.recordAuditLogWithClient(client, {
        kioskId,
        attendantId: attendantId || null,
        action: 'comanda_umbrella_transferred',
        performedById: performedByOperatorId,
        performedByRole,
        deviceId,
        clientIp,
        details: JSON.stringify({
          fromUmbrellaNumber,
          toUmbrellaNumber,
          activeSaleId,
          customerName: sourceRow.customer_name || '',
          operatorId: performedByOperatorId,
          operatorName: performedByName || performedByOperatorId,
          operatorRole: performedByRole,
          ordersTransferred: ordersRes.rows.length,
          transferredAt: now,
          reason: cleanReason,
        }),
      });

      const updatedSourceRes = await client.query(
        `SELECT u.*, a.attendant_id, m.name AS attendant_name, a.assigned_device_id,
                a.transfer_status, a.pending_target_attendant_id,
                pm.name AS pending_target_attendant_name, a.pending_requested_at
         FROM umbrellas u
         LEFT JOIN umbrella_assignments a
           ON a.kiosk_id = u.kiosk_id AND a.umbrella_number = u.umbrella_number
         LEFT JOIN attendant_members m
           ON m.kiosk_id = u.kiosk_id AND m.id = a.attendant_id
         LEFT JOIN attendant_members pm
           ON pm.kiosk_id = u.kiosk_id AND pm.id = a.pending_target_attendant_id
         WHERE u.kiosk_id = $1 AND u.umbrella_number = $2`,
        [kioskId, fromUmbrellaNumber]
      );
      const updatedTargetRes = await client.query(
        `SELECT u.*, a.attendant_id, m.name AS attendant_name, a.assigned_device_id,
                a.transfer_status, a.pending_target_attendant_id,
                pm.name AS pending_target_attendant_name, a.pending_requested_at
         FROM umbrellas u
         LEFT JOIN umbrella_assignments a
           ON a.kiosk_id = u.kiosk_id AND a.umbrella_number = u.umbrella_number
         LEFT JOIN attendant_members m
           ON m.kiosk_id = u.kiosk_id AND m.id = a.attendant_id
         LEFT JOIN attendant_members pm
           ON pm.kiosk_id = u.kiosk_id AND pm.id = a.pending_target_attendant_id
         WHERE u.kiosk_id = $1 AND u.umbrella_number = $2`,
        [kioskId, toUmbrellaNumber]
      );

      return {
        sourceUmbrella: this.mapRowToUmbrella(updatedSourceRes.rows[0], false),
        targetUmbrella: this.mapRowToUmbrella(updatedTargetRes.rows[0], false),
        fromUmbrellaNumber,
        toUmbrellaNumber,
        activeSaleId,
        ordersTransferred: ordersRes.rows.length,
        transferredAt: now,
        reason: cleanReason,
      };
    });
  }

  private mapRowToUmbrella(r: any, includeSensitive = false): UmbrellaSession {
    return {
      umbrellaId: r.umbrella_id || undefined,
      umbrellaNumber: Number(r.umbrella_number),
      qrCodeHash: '',
      qrVersion: r.qr_version !== undefined && r.qr_version !== null ? Number(r.qr_version) : 1,
      qrActive: r.qr_active !== undefined && r.qr_active !== null ? Number(r.qr_active) !== 0 : true,
      status: r.status as any,
      customerName: r.customer_name || '',
      customerPhone: r.customer_phone ? maskPhone(String(r.customer_phone)) : '',
      securityCode: includeSensitive ? (r.security_code || '') : '',
      registeredDeviceId: r.registered_device_id || undefined,
      registeredDeviceLabel: r.registered_device_label || undefined,
      locationEnabled: Boolean(r.location_enabled),
      coordinates: '',
      peopleCount: Number(r.people_count) || 2,
      limitMode: (r.limit_mode as any) || 'per_person',
      spendingLimit: Number(r.spending_limit) || 150,
      checkInTime: r.check_in_time || '',
      customerPhoneVerified: Boolean(r.customer_phone_verified),
      customerPhoneVerificationProof: undefined,
      customerEmail: undefined,
      customerEmailVerified: Boolean(r.customer_email_verified),
      customerEmailVerificationProof: undefined,
      billClosing: typeof r.bill_closing === 'string'
        ? JSON.parse(r.bill_closing)
        : (r.bill_closing || undefined),
      activeSaleId: r.active_sale_id || undefined,
      assignedAttendantId: r.attendant_id || undefined,
      assignedAttendantName: r.attendant_name || undefined,
      assignedDeviceId: r.assigned_device_id || undefined,
      transferStatus: r.transfer_status === 'solicitado' ? 'solicitado' : 'nenhum',
      pendingTargetAttendantId: r.pending_target_attendant_id || undefined,
      pendingTargetAttendantName: r.pending_target_attendant_name || undefined,
      pendingRequestedAt: r.pending_requested_at ? Number(r.pending_requested_at) : undefined,
    };
  }

  public async saveUmbrella(kioskId: string, umbrella: UmbrellaSession): Promise<void> {
    const now = Date.now();
    const isFree = umbrella.status === 'Livre';
    const phoneHash = isFree ? null : this.computePhoneHash(umbrella.customerPhone);
    await this.runInTransaction(async (client) => {
      await client.query(
        `INSERT INTO umbrellas (
          kiosk_id, umbrella_number, umbrella_id, qr_code_hash, qr_version, qr_active,
          status, customer_name, customer_phone, phone_hash, security_code, registered_device_id, registered_device_label,
          card_brand, card_last4, card_token, card_token_verified, location_enabled,
          coordinates, people_count, limit_mode, spending_limit, check_in_time,
          customer_phone_verified, customer_phone_proof, customer_email,
          customer_email_verified, customer_email_proof, bill_closing, active_sale_id,
          updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11, $12, $13,
          $14, $15, $16, $17, $18,
          $19, $20, $21, $22, $23,
          $24, $25, $26,
          $27, $28, $29, $30,
          $31
        )
        ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET
          umbrella_id = COALESCE(umbrellas.umbrella_id, EXCLUDED.umbrella_id),
          qr_code_hash = EXCLUDED.qr_code_hash,
          status = EXCLUDED.status,
          customer_name = EXCLUDED.customer_name,
          customer_phone = CASE
            WHEN EXCLUDED.status = 'Livre' THEN NULL
            WHEN EXCLUDED.customer_phone LIKE '%*%' THEN COALESCE(umbrellas.customer_phone, EXCLUDED.customer_phone)
            ELSE EXCLUDED.customer_phone
          END,
          phone_hash = CASE
            WHEN EXCLUDED.status = 'Livre' THEN NULL
            ELSE COALESCE(EXCLUDED.phone_hash, umbrellas.phone_hash)
          END,
          security_code = EXCLUDED.security_code,
          registered_device_id = EXCLUDED.registered_device_id,
          registered_device_label = EXCLUDED.registered_device_label,
          card_brand = EXCLUDED.card_brand,
          card_last4 = EXCLUDED.card_last4,
          card_token = EXCLUDED.card_token,
          card_token_verified = EXCLUDED.card_token_verified,
          location_enabled = EXCLUDED.location_enabled,
          coordinates = EXCLUDED.coordinates,
          people_count = EXCLUDED.people_count,
          limit_mode = EXCLUDED.limit_mode,
          spending_limit = EXCLUDED.spending_limit,
          check_in_time = EXCLUDED.check_in_time,
          customer_phone_verified = EXCLUDED.customer_phone_verified,
          customer_phone_proof = EXCLUDED.customer_phone_proof,
          customer_email = EXCLUDED.customer_email,
          customer_email_verified = EXCLUDED.customer_email_verified,
          customer_email_proof = EXCLUDED.customer_email_proof,
          bill_closing = EXCLUDED.bill_closing,
          active_sale_id = EXCLUDED.active_sale_id,
          updated_at = EXCLUDED.updated_at`,
        [
          kioskId,
          umbrella.umbrellaNumber,
          umbrella.umbrellaId || `umb_${crypto.randomUUID()}`,
          umbrella.qrCodeHash,
          umbrella.qrVersion ?? 1,
          umbrella.qrActive === false ? 0 : 1,
          umbrella.status,
          isFree ? null : (umbrella.customerName || null),
          isFree ? null : (umbrella.customerPhone || null),
          phoneHash,
          isFree ? null : (umbrella.securityCode || null),
          isFree ? null : (umbrella.registeredDeviceId || null),
          isFree ? null : (umbrella.registeredDeviceLabel || null),
          null,
          '',
          null,
          0,
          isFree ? 0 : (umbrella.locationEnabled ? 1 : 0),
          isFree ? null : (umbrella.coordinates || ''),
          isFree ? 2 : (umbrella.peopleCount || 2),
          isFree ? 'per_person' : (umbrella.limitMode || 'per_person'),
          isFree ? 150 : (umbrella.spendingLimit || 150),
          isFree ? null : (umbrella.checkInTime || ''),
          isFree ? 0 : (umbrella.customerPhoneVerified ? 1 : 0),
          isFree ? null : (umbrella.customerPhoneVerificationProof ? JSON.stringify(umbrella.customerPhoneVerificationProof) : null),
          isFree ? null : (umbrella.customerEmail || null),
          isFree ? 0 : (umbrella.customerEmailVerified ? 1 : 0),
          isFree ? null : (umbrella.customerEmailVerificationProof ? JSON.stringify(umbrella.customerEmailVerificationProof) : null),
          isFree ? null : (umbrella.billClosing ? JSON.stringify(umbrella.billClosing) : null),
          isFree ? null : (umbrella.activeSaleId || null),
          now,
        ]
      );

      if (isFree || umbrella.securityCode) {
        await client.query(
          'DELETE FROM delivery_pin_attempts WHERE kiosk_id = $1 AND umbrella_number = $2',
          [kioskId, umbrella.umbrellaNumber]
        );
      }
    });
  }

  public async openComandaAtomic(params: OpenComandaParams): Promise<UmbrellaSession> {
    const result = await this.openOrResumeComandaAtomic(params);
    return result.umbrella;
  }

  public async openOrResumeComandaAtomic(
    params: OpenComandaParams
  ): Promise<{ umbrella: UmbrellaSession; resumed: boolean }> {
    const {
      kioskId,
      umbrellaNumber,
      customerName,
      customerPhone,
      securityCode,
      peopleCount,
      limitMode,
      spendingLimit,
      customerPhoneProof,
      customerEmail,
      customerEmailProof,
      registeredDeviceId,
      registeredDeviceLabel,
      isContinuationAuthorized,
      requireRegisteredContext,
      allowSamePhoneResumption,
      customerCpfHash,
    } = params;

    return this.runInTransaction(async (client) => {
      // 1. Verifica e bloqueia quiosque e guarda-sol sob transação com FOR UPDATE
      const kioskRes = await client.query(
        'SELECT id, status, deleted_at, total_umbrellas FROM kiosks WHERE id = $1 FOR UPDATE',
        [kioskId]
      );
      const kioskRow = kioskRes.rows[0];
      if (requireRegisteredContext) {
        if (!kioskRow || kioskRow.deleted_at) {
          throw new Error('QUIOSQUE_NAO_ENCONTRADO');
        }
        if (String(kioskRow.status || 'ativo').toLowerCase() !== 'ativo') {
          throw new Error('QUIOSQUE_INATIVO');
        }
      } else if (kioskRow && kioskRow.status === 'suspenso') {
        throw new Error('Este quiosque está temporariamente suspenso para novas comandas e pedidos.');
      }

      const checkRes = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2 FOR UPDATE',
        [kioskId, umbrellaNumber]
      );
      const existing = checkRes.rows[0];

      if (requireRegisteredContext) {
        const maxUmbrellas = Number(kioskRow.total_umbrellas || 0);
        if (!existing && (maxUmbrellas <= 0 || umbrellaNumber > maxUmbrellas)) {
          throw new Error('GUARDA_SOL_NAO_CADASTRADO');
        }
      }

      const existingFinalized = Boolean(existing && this.isBillClosingFinalized(existing.bill_closing));
      const isFreshComanda = !existing || existing.status === 'Livre' || existingFinalized;
      const phoneHash = this.computePhoneHash(customerPhone);

      // Verifica retomada legítima da própria comanda ativa no mesmo guarda-sol
      if (existing && existing.status !== 'Livre' && !existingFinalized) {
        if (allowSamePhoneResumption && this.doesRowMatchPhoneHash(existing, phoneHash)) {
          const now = Date.now();
          const newDeviceId = registeredDeviceId ? String(registeredDeviceId) : null;
          const newDeviceLabel = registeredDeviceLabel ? String(registeredDeviceLabel) : null;
          const serializedProof = customerPhoneProof ? JSON.stringify(customerPhoneProof) : null;

          await client.query(
            `UPDATE umbrellas
             SET registered_device_id = COALESCE($1, registered_device_id),
                 registered_device_label = CASE WHEN $1 IS NOT NULL THEN COALESCE($2, registered_device_label) ELSE registered_device_label END,
                 phone_hash = COALESCE(NULLIF(phone_hash, ''), $3),
                 customer_phone_verified = 1,
                 customer_phone_proof = COALESCE($4, customer_phone_proof),
                 updated_at = $5
             WHERE kiosk_id = $6 AND umbrella_number = $7`,
            [newDeviceId, newDeviceLabel, phoneHash, serializedProof, now, kioskId, umbrellaNumber]
          );

          const resumedRes = await client.query(
            `SELECT u.*, a.attendant_id, m.name AS attendant_name, a.assigned_device_id,
                    a.transfer_status, a.pending_target_attendant_id,
                    pm.name AS pending_target_attendant_name, a.pending_requested_at
             FROM umbrellas u
             LEFT JOIN umbrella_assignments a
               ON a.kiosk_id = u.kiosk_id AND a.umbrella_number = u.umbrella_number
             LEFT JOIN attendant_members m
               ON m.kiosk_id = u.kiosk_id AND m.id = a.attendant_id
             LEFT JOIN attendant_members pm
               ON pm.kiosk_id = u.kiosk_id AND pm.id = a.pending_target_attendant_id
             WHERE u.kiosk_id = $1 AND u.umbrella_number = $2`,
            [kioskId, umbrellaNumber]
          );

          return {
            umbrella: this.mapRowToUmbrella(resumedRes.rows[0], false),
            resumed: true,
          };
        }

        if (!isContinuationAuthorized) {
          throw new Error('ESTE_GUARDA_SOL_JA_ESTA_OCUPADO');
        }
      }

      if (requireRegisteredContext && !isContinuationAuthorized && phoneHash) {
        const activeRes = await client.query(
          `SELECT umbrella_number, bill_closing, phone_hash, customer_phone
           FROM umbrellas
           WHERE kiosk_id = $1 AND status != 'Livre'
             AND (LOWER(COALESCE(phone_hash, '')) = $2 OR BTRIM(COALESCE(phone_hash, '')) = '')
           FOR UPDATE`,
          [kioskId, phoneHash]
        );
        for (const r of activeRes.rows) {
          if (
            this.doesRowMatchPhoneHash(r, phoneHash) &&
            Number(r.umbrella_number) !== Number(umbrellaNumber) &&
            !this.isBillClosingFinalized(r.bill_closing)
          ) {
            const lockErr: any = new Error('COMANDA_ATIVA_EXISTENTE');
            lockErr.currentUmbrellaNumber = Number(r.umbrella_number);
            throw lockErr;
          }
        }
      }

      // 2. Se for uma nova comanda em guarda-sol livre (ou com fechamento já concluído), arquiva pedidos antigos, invalida PINs antigos e limpa tentativas de PIN
      const now = Date.now();
      if (isFreshComanda) {
        await client.query(
          `UPDATE orders
           SET status = 'Arquivado',
               delivery_pin_code = NULL,
               delivery_pin_hash = NULL,
               failed_delivery_pin_attempts = 0,
               delivery_pin_locked_until = 0,
               updated_at = $1
           WHERE kiosk_id = $2 AND umbrella_number = $3 AND status != 'Arquivado'`,
          [now, kioskId, umbrellaNumber]
        );
        await client.query(
          'DELETE FROM delivery_pin_attempts WHERE kiosk_id = $1 AND umbrella_number = $2',
          [kioskId, umbrellaNumber]
        );
        await client.query(
          `UPDATE attendant_calls
           SET status = 'cancelado',
               cancelled_at = $1
           WHERE kiosk_id = $2 AND umbrella_number = $3 AND status IN ('pendente', 'aceito')`,
          [now, kioskId, umbrellaNumber]
        );
        if (existingFinalized) {
          await client.query(
            'UPDATE umbrellas SET last_delivery_pin_hash = NULL WHERE kiosk_id = $1 AND umbrella_number = $2',
            [kioskId, umbrellaNumber]
          );
        }
      }

      const umbrellaId = existing?.umbrella_id || `umb_${crypto.randomUUID()}`;
      const qrVersion = existing?.qr_version ? Number(existing.qr_version) : 1;
      const qrActive = existing?.qr_active !== undefined && existing?.qr_active !== null ? Number(existing.qr_active) !== 0 : true;
      const qrCodeHash = existing ? existing.qr_code_hash : `QR-${kioskId}-${umbrellaNumber}`;
      const timeStr = getBrazilTimeStr();

      const canReuseDevice = existing && existing.status !== 'Livre' && !existingFinalized;
      const finalDeviceId = registeredDeviceId || (canReuseDevice ? existing.registered_device_id : undefined);
      const finalDeviceLabel = registeredDeviceLabel || (canReuseDevice ? existing.registered_device_label : undefined);

      const newSession: UmbrellaSession = {
        umbrellaId,
        umbrellaNumber,
        qrCodeHash,
        qrVersion,
        qrActive,
        status: 'Confirmado pelo Quiosque',
        customerName,
        customerPhone,
        securityCode,
        registeredDeviceId: finalDeviceId,
        registeredDeviceLabel: finalDeviceLabel,
        locationEnabled: true,
        coordinates: 'Praia',
        peopleCount,
        limitMode,
        spendingLimit,
        checkInTime: timeStr,
        customerPhoneVerified: true,
        customerPhoneVerificationProof: customerPhoneProof || undefined,
        customerEmail: customerEmail || undefined,
        customerEmailVerified: Boolean(customerEmailProof),
        customerEmailVerificationProof: customerEmailProof || undefined,
        activeSaleId: `venda_${Date.now()}_gs${umbrellaNumber}_${crypto.randomBytes(3).toString('hex')}`,
      };

      await client.query(
        `INSERT INTO umbrellas (
          kiosk_id, umbrella_number, umbrella_id, qr_code_hash, qr_version, qr_active,
          status, customer_name, customer_phone, phone_hash, customer_cpf_hash, security_code, registered_device_id, registered_device_label,
          card_brand, card_last4, card_token, card_token_verified, location_enabled,
          coordinates, people_count, limit_mode, spending_limit, check_in_time,
          customer_phone_verified, customer_phone_proof, customer_email,
          customer_email_verified, customer_email_proof, bill_closing, active_sale_id,
          updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11, $12, $13, $14,
          $15, $16, $17, $18, $19,
          $20, $21, $22, $23, $24,
          $25, $26, $27,
          $28, $29, $30, $31,
          $32
        )
        ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET
          umbrella_id = COALESCE(umbrellas.umbrella_id, EXCLUDED.umbrella_id),
          qr_code_hash = EXCLUDED.qr_code_hash,
          status = EXCLUDED.status,
          customer_name = EXCLUDED.customer_name,
          customer_phone = EXCLUDED.customer_phone,
          phone_hash = EXCLUDED.phone_hash,
          customer_cpf_hash = EXCLUDED.customer_cpf_hash,
          security_code = EXCLUDED.security_code,
          registered_device_id = EXCLUDED.registered_device_id,
          registered_device_label = EXCLUDED.registered_device_label,
          card_brand = EXCLUDED.card_brand,
          card_last4 = EXCLUDED.card_last4,
          card_token = EXCLUDED.card_token,
          card_token_verified = EXCLUDED.card_token_verified,
          location_enabled = EXCLUDED.location_enabled,
          coordinates = EXCLUDED.coordinates,
          people_count = EXCLUDED.people_count,
          limit_mode = EXCLUDED.limit_mode,
          spending_limit = EXCLUDED.spending_limit,
          check_in_time = EXCLUDED.check_in_time,
          customer_phone_verified = EXCLUDED.customer_phone_verified,
          customer_phone_proof = EXCLUDED.customer_phone_proof,
          customer_email = EXCLUDED.customer_email,
          customer_email_verified = EXCLUDED.customer_email_verified,
          customer_email_proof = EXCLUDED.customer_email_proof,
          bill_closing = EXCLUDED.bill_closing,
          active_sale_id = EXCLUDED.active_sale_id,
          last_delivery_pin_hash = CASE WHEN umbrellas.status = 'Livre' THEN NULL ELSE umbrellas.last_delivery_pin_hash END,
          updated_at = EXCLUDED.updated_at`,
        [
          kioskId,
          umbrellaNumber,
          umbrellaId,
          newSession.qrCodeHash,
          qrVersion,
          qrActive ? 1 : 0,
          newSession.status,
          newSession.customerName,
          newSession.customerPhone,
          phoneHash,
          customerCpfHash ? String(customerCpfHash).trim().toLowerCase() : null,
          newSession.securityCode,
          newSession.registeredDeviceId || null,
          newSession.registeredDeviceLabel || null,
          null,
          '',
          null,
          0,
          1,
          newSession.coordinates,
          newSession.peopleCount,
          newSession.limitMode,
          newSession.spendingLimit,
          newSession.checkInTime,
          1,
          customerPhoneProof ? JSON.stringify(customerPhoneProof) : null,
          newSession.customerEmail || null,
          newSession.customerEmailVerified ? 1 : 0,
          customerEmailProof ? JSON.stringify(customerEmailProof) : null,
          null,
          newSession.activeSaleId || null,
          now,
        ]
      );

      return { umbrella: newSession, resumed: false };
    });
  }

  // ============================================================================
  // PEDIDOS E ESTOQUE ATÔMICO
  // ============================================================================

  public async getOrders(kioskId: string, sinceCreatedAt?: number, isClientSession = false, clientUmbrellaNumber?: number): Promise<OrderItemEntry[]> {
    let res: pg.QueryResult;
    if (isClientSession && clientUmbrellaNumber !== undefined) {
      if (sinceCreatedAt !== undefined && sinceCreatedAt > 0) {
        res = await this.pool.query(
          "SELECT * FROM orders WHERE kiosk_id = $1 AND umbrella_number = $2 AND status != 'Arquivado' AND created_at > $3 ORDER BY created_at DESC",
          [kioskId, clientUmbrellaNumber, sinceCreatedAt]
        );
      } else {
        res = await this.pool.query(
          "SELECT * FROM orders WHERE kiosk_id = $1 AND umbrella_number = $2 AND status != 'Arquivado' ORDER BY created_at DESC",
          [kioskId, clientUmbrellaNumber]
        );
      }
    } else {
      if (sinceCreatedAt !== undefined && sinceCreatedAt > 0) {
        res = await this.pool.query(
          "SELECT * FROM orders WHERE kiosk_id = $1 AND status != 'Arquivado' AND created_at > $2 ORDER BY created_at DESC",
          [kioskId, sinceCreatedAt]
        );
      } else {
        res = await this.pool.query(
          "SELECT * FROM orders WHERE kiosk_id = $1 AND status != 'Arquivado' ORDER BY created_at DESC",
          [kioskId]
        );
      }
    }

    return res.rows.map((r) => this.mapRowToOrder(r, isClientSession, clientUmbrellaNumber));
  }

  private mapRowToOrder(r: any, isClientSession = false, clientUmbrellaNumber?: number): OrderItemEntry {
    const isOwnerClient = Boolean(
      isClientSession &&
      clientUmbrellaNumber !== undefined &&
      Number(r.umbrella_number) === clientUmbrellaNumber
    );

    const isFinished = r.status === 'Entregue no Guarda-Sol' || r.status === 'Negado · Produto Acabou';
    const deliveryPin = (isOwnerClient && !isFinished && r.delivery_pin_code) ? String(r.delivery_pin_code) : undefined;

    return {
      id: r.id,
      orderGroupId: r.order_group_id || r.id,
      umbrellaNumber: Number(r.umbrella_number),
      menuItemId: r.menu_item_id,
      name: r.name,
      unitPrice: Number(r.unit_price),
      quantity: Number(r.quantity),
      notes: r.notes || '',
      orderedBy: r.ordered_by,
      orderedVia: r.ordered_via as any,
      status: r.status as any,
      estimatedMinutes: Number(r.estimated_minutes),
      timestamp: r.timestamp,
      acceptedAt: r.accepted_at || undefined,
      readyAt: r.ready_at || undefined,
      deliveredAt: r.delivered_at || undefined,
      verifiedSecurityCode: r.verified_security_code || undefined,
      deniedReason: r.denied_reason || undefined,
      deniedAt: r.denied_at || undefined,
      responsibleAttendantId: r.responsible_attendant_id || undefined,
      responsibleAttendantName: r.responsible_attendant_name || undefined,
      placedByOperatorId: r.placed_by_operator_id || undefined,
      placedByOperatorName: r.placed_by_operator_name || undefined,
      originDeviceId: r.origin_device_id || undefined,
      clientRequestId: r.client_request_id || undefined,
      deliveryPin,
      createdAt: r.created_at ? Number(r.created_at) : undefined,
    };
  }

  public async getOrdersByOrderGroup(
    kioskId: string,
    orderGroupId: string,
    isClientSession = false,
    clientUmbrellaNumber?: number
  ): Promise<OrderItemEntry[]> {
    const res =
      isClientSession && clientUmbrellaNumber !== undefined
        ? await this.pool.query(
            `SELECT * FROM orders
             WHERE kiosk_id = $1 AND umbrella_number = $2 AND COALESCE(order_group_id, id) = $3 AND status != 'Arquivado'
             ORDER BY created_at ASC, id ASC`,
            [kioskId, clientUmbrellaNumber, orderGroupId]
          )
        : await this.pool.query(
            `SELECT * FROM orders
             WHERE kiosk_id = $1 AND COALESCE(order_group_id, id) = $2 AND status != 'Arquivado'
             ORDER BY created_at ASC, id ASC`,
            [kioskId, orderGroupId]
          );
    return res.rows.map((r) => this.mapRowToOrder(r, isClientSession, clientUmbrellaNumber));
  }

  private async generateUniqueOrderIdWithClient(client: pg.PoolClient): Promise<string> {
    let orderId = `ORD-${crypto.randomInt(100, 1000)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    let existing = await client.query('SELECT id FROM orders WHERE id = $1', [orderId]);
    while (existing.rows.length > 0) {
      orderId = `ORD-${crypto.randomInt(100, 1000)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      existing = await client.query('SELECT id FROM orders WHERE id = $1', [orderId]);
    }
    return orderId;
  }

  private async generateUniqueOrderGroupIdWithClient(client: pg.PoolClient): Promise<string> {
    let groupId = `PED-${crypto.randomInt(100, 1000)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    let existing = await client.query('SELECT id FROM orders WHERE id = $1 OR order_group_id = $2 LIMIT 1', [groupId, groupId]);
    while (existing.rows.length > 0) {
      groupId = `PED-${crypto.randomInt(100, 1000)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      existing = await client.query('SELECT id FROM orders WHERE id = $1 OR order_group_id = $2 LIMIT 1', [groupId, groupId]);
    }
    return groupId;
  }

  private async generateDistinctOrderDeliveryPinWithClient(
    client: pg.PoolClient,
    kioskId: string,
    umbrellaNumber: number,
    lastDeliveryPinHash?: string | null
  ): Promise<{ rawDeliveryPin: string; deliveryPinHash: string }> {
    const activePinRes = await client.query(
      `SELECT DISTINCT delivery_pin_code
       FROM orders
       WHERE kiosk_id = $1 AND umbrella_number = $2 AND status != 'Arquivado' AND delivery_pin_code IS NOT NULL`,
      [kioskId, umbrellaNumber]
    );
    const activePinsSet = new Set(activePinRes.rows.map((r: any) => String(r.delivery_pin_code)));

    let rawDeliveryPin = '';
    for (let attempt = 0; attempt < 64; attempt++) {
      const candidate = String(crypto.randomInt(0, 10000)).padStart(4, '0');
      if (activePinsSet.has(candidate)) continue;
      if (lastDeliveryPinHash && verifyPin(candidate, lastDeliveryPinHash)) continue;
      rawDeliveryPin = candidate;
      break;
    }

    if (!rawDeliveryPin) {
      for (let i = 0; i < 10000; i++) {
        const candidate = String(i).padStart(4, '0');
        if (activePinsSet.has(candidate)) continue;
        if (lastDeliveryPinHash && verifyPin(candidate, lastDeliveryPinHash)) continue;
        rawDeliveryPin = candidate;
        break;
      }
    }

    if (!rawDeliveryPin) {
      rawDeliveryPin = String(crypto.randomInt(0, 10000)).padStart(4, '0');
    }

    return {
      rawDeliveryPin,
      deliveryPinHash: hashPin(rawDeliveryPin),
    };
  }

  public async placeOrder(params: PlaceOrderParams): Promise<{ order: OrderItemEntry; isDuplicate: boolean }> {
    const { kioskId, umbrellaNumber, menuItemId, quantity, notes, orderedVia, clientRequestId } = params;

    if (quantity <= 0) {
      throw new Error('Quantidade do item deve ser no mínimo 1.');
    }

    try {
      return await this.runInTransaction(async (client) => {
        // 1. Idempotência: confere se a requisição já foi gravada para este quiosque
        if (clientRequestId) {
          const findReq = await client.query(
            'SELECT * FROM orders WHERE kiosk_id = $1 AND client_request_id = $2',
            [kioskId, clientRequestId]
          );
          if (findReq.rows.length > 0) {
            const isClientSession = !params.placedByOperatorId;
            const clientUmbrella = isClientSession ? Number(findReq.rows[0].umbrella_number) : undefined;
            return {
              order: this.mapRowToOrder(findReq.rows[0], isClientSession, clientUmbrella),
              isDuplicate: true,
            };
          }
        }

        // 1.5 Bloqueio operacional caso o quiosque esteja suspenso ou excluído
        const kioskRes = await client.query(
          'SELECT id, status, billing_status, deleted_at FROM kiosks WHERE id = $1',
          [kioskId]
        );
        const kioskRow = kioskRes.rows[0];
        if (kioskRow && kioskRow.deleted_at) {
          throw new Error('Este quiosque não está mais disponível para novos pedidos.');
        }
        if (kioskRow && kioskRow.status === 'suspenso') {
          throw new Error(
            kioskRow.billing_status === 'suspenso_inadimplencia'
              ? 'Este quiosque está temporariamente suspenso por inadimplência para novas comandas e pedidos.'
              : 'Este quiosque está temporariamente suspenso para novas comandas e pedidos.'
          );
        }

        // 2. Valida comanda do guarda-sol com bloqueio de leitura
        const umbrellaRes = await client.query(
          'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2 FOR UPDATE',
          [kioskId, umbrellaNumber]
        );
        const umbrellaRow = umbrellaRes.rows[0];
        if (!umbrellaRow || umbrellaRow.status === 'Livre') {
          throw new Error('Esta comanda já foi encerrada e paga ou não está aberta. Não é permitido realizar novos pedidos.');
        }

        if (umbrellaRow.bill_closing) {
          const parsedClosing = typeof umbrellaRow.bill_closing === 'string'
            ? JSON.parse(umbrellaRow.bill_closing)
            : umbrellaRow.bill_closing;
          if (parsedClosing) {
            if (
              parsedClosing.status === 'cobrado_concluido' ||
              parsedClosing.status === 'encerrado_sem_consumo'
            ) {
              throw new Error('Esta comanda já foi encerrada e paga. Não é permitido realizar novos pedidos.');
            }
            if (
              parsedClosing.status === 'solicitado' ||
              parsedClosing.status === 'aceito_em_deslocamento'
            ) {
              throw new Error(
                'Não é possível realizar novos pedidos enquanto há um fechamento de conta em andamento. Cancele o fechamento antes de enviar novos pedidos.'
              );
            }
          }
        }

        if (!umbrellaRow.customer_phone_verified && !umbrellaRow.customer_phone_proof) {
          throw new Error('Bloqueio de segurança: o cliente deste guarda-sol não possui telefone verificado.');
        }

        // 3. Consulta e bloqueia o item no cardápio oficial (FOR UPDATE previne estoque negativo concorrente)
        const itemRes = await client.query(
          'SELECT * FROM menu_items WHERE id = $1 AND kiosk_id = $2 FOR UPDATE',
          [menuItemId, kioskId]
        );
        const itemRow = itemRes.rows[0];
        if (!itemRow) {
          throw new Error('Item não encontrado no cardápio oficial deste quiosque.');
        }

        if (Number(itemRow.in_stock) === 0) {
          throw new Error(`O produto "${itemRow.name}" está esgotado no estoque do quiosque.`);
        }

        const availableStock = itemRow.stock_quantity !== null ? Number(itemRow.stock_quantity) : 99;
        if (availableStock < quantity) {
          throw new Error(`Estoque insuficiente para "${itemRow.name}". Disponível: ${availableStock}.`);
        }

        // 4. Debita estoque atomicamente
        const newStock = Math.max(0, availableStock - quantity);
        const now = Date.now();
        await client.query(
          'UPDATE menu_items SET stock_quantity = $1, in_stock = $2, updated_at = $3 WHERE id = $4 AND kiosk_id = $5',
          [newStock, newStock === 0 ? 0 : 1, now, menuItemId, kioskId]
        );

        // 4.5. Consulta atendente oficialmente responsável pelo guarda-sol
        let respAttendantId: string | null = null;
        let respAttendantName: string | null = null;
        const assignRes = await client.query(
          `SELECT a.attendant_id, m.name AS attendant_name
           FROM umbrella_assignments a
           LEFT JOIN attendant_members m ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
           WHERE a.kiosk_id = $1 AND a.umbrella_number = $2`,
          [kioskId, umbrellaNumber]
        );
        if (assignRes.rows[0]?.attendant_id) {
          respAttendantId = assignRes.rows[0].attendant_id;
          respAttendantName = assignRes.rows[0].attendant_name || null;
        }

        // 5. Gera ID oficial do pedido no servidor garantindo unicidade + PIN distinto do pedido anterior
        const orderId = await this.generateUniqueOrderIdWithClient(client);
        const orderGroupId = orderId;
        const timeStr = getBrazilTimeStr(now);
        const officialPrice = Number(itemRow.price);
        const orderNotes = (notes || '').trim().substring(0, 200);
        const { rawDeliveryPin, deliveryPinHash } = await this.generateDistinctOrderDeliveryPinWithClient(
          client,
          kioskId,
          umbrellaNumber,
          umbrellaRow.last_delivery_pin_hash
        );
        const activeSaleId = umbrellaRow.active_sale_id || null;
        const orderPhoneHash = umbrellaRow.phone_hash || this.computePhoneHash(umbrellaRow.customer_phone);

        await client.query(
          `INSERT INTO orders (
            id, order_group_id, kiosk_id, umbrella_number, menu_item_id, name,
            unit_price, quantity, notes, ordered_by, ordered_via,
            status, estimated_minutes, timestamp, created_at,
            client_request_id,
            responsible_attendant_id, responsible_attendant_name,
            placed_by_operator_id, placed_by_operator_name, origin_device_id,
            delivery_pin_hash, delivery_pin_code,
            failed_delivery_pin_attempts, delivery_pin_locked_until,
            active_sale_id, phone_hash, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10, $11,
            $12, $13, $14, $15,
            $16,
            $17, $18,
            $19, $20, $21,
            $22, $23,
            0, 0,
            $24, $25, $26
          )`,
          [
            orderId,
            orderGroupId,
            kioskId,
            umbrellaNumber,
            menuItemId,
            itemRow.name,
            officialPrice.toFixed(2),
            quantity,
            orderNotes,
            `Guarda-Sol #${umbrellaNumber}`,
            orderedVia,
            'Aguardando Aceite',
            Number(itemRow.prep_time_minutes),
            timeStr,
            now,
            clientRequestId || null,
            respAttendantId,
            respAttendantName,
            params.placedByOperatorId || null,
            params.placedByOperatorName || null,
            params.originDeviceId || null,
            deliveryPinHash,
            rawDeliveryPin,
            activeSaleId,
            orderPhoneHash,
            now,
          ]
        );

        await client.query(
          'UPDATE umbrellas SET last_delivery_pin_hash = $1 WHERE kiosk_id = $2 AND umbrella_number = $3',
          [deliveryPinHash, kioskId, umbrellaNumber]
        );

        // 6. Atualiza contador de pedidos do quiosque
        await client.query(
          'UPDATE kiosks SET active_orders_count = active_orders_count + 1, updated_at = $1 WHERE id = $2',
          [now, kioskId]
        );

        const createdOrder: OrderItemEntry = {
          id: orderId,
          orderGroupId,
          umbrellaNumber,
          menuItemId,
          name: itemRow.name,
          unitPrice: officialPrice,
          quantity,
          notes: orderNotes,
          orderedBy: `Guarda-Sol #${umbrellaNumber}`,
          orderedVia,
          status: 'Aguardando Aceite',
          estimatedMinutes: Number(itemRow.prep_time_minutes),
          timestamp: timeStr,
          responsibleAttendantId: respAttendantId || undefined,
          responsibleAttendantName: respAttendantName || undefined,
          placedByOperatorId: params.placedByOperatorId || undefined,
          placedByOperatorName: params.placedByOperatorName || undefined,
          originDeviceId: params.originDeviceId || undefined,
          clientRequestId: clientRequestId || undefined,
          deliveryPin: rawDeliveryPin,
          createdAt: now,
        };

        return { order: createdOrder, isDuplicate: false };
      });
    } catch (err: any) {
      // Concorrência: se duas requisições idênticas simultâneas passarem pelo SELECT inicial,
      // a segunda atinge a restrição UNIQUE em client_request_id (erro PG 23505).
      // Como a transação sofreu ROLLBACK, nenhum estoque foi debitado em duplicidade.
      if (clientRequestId && isClientRequestIdUniqueViolation(err)) {
        const duplicateRes = await this.pool.query(
          'SELECT * FROM orders WHERE kiosk_id = $1 AND client_request_id = $2',
          [kioskId, clientRequestId]
        );
        if (duplicateRes.rows.length > 0) {
          const isClientSession = !params.placedByOperatorId;
          const clientUmbrella = isClientSession ? Number(duplicateRes.rows[0].umbrella_number) : undefined;
          return {
            order: this.mapRowToOrder(duplicateRes.rows[0], isClientSession, clientUmbrella),
            isDuplicate: true,
          };
        }
      }
      // Qualquer outro erro ou violação UNIQUE de outra entidade é repassado sem ocultamento
      throw err;
    }
  }

  public async placeOrderBatch(params: PlaceOrderBatchParams): Promise<PlaceOrderBatchResult> {
    const { kioskId, umbrellaNumber, items, orderedVia, clientRequestId } = params;

    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('Selecione pelo menos um produto antes de enviar o pedido.');
    }
    for (const item of items) {
      if (!item.menuItemId || Number(item.quantity) <= 0) {
        throw new Error('Quantidade do item deve ser no mínimo 1.');
      }
    }

    const primaryReqId = clientRequestId ? `${clientRequestId}__0` : undefined;
    const isClientSession = !params.placedByOperatorId;

    try {
      return await this.runInTransaction(async (client) => {
        if (primaryReqId) {
          const findReq = await client.query(
            'SELECT * FROM orders WHERE kiosk_id = $1 AND client_request_id = $2',
            [kioskId, primaryReqId]
          );
          if (findReq.rows.length > 0) {
            const firstRow = findReq.rows[0];
            const groupId = firstRow.order_group_id || firstRow.id;
            const groupRes = await client.query(
              'SELECT * FROM orders WHERE kiosk_id = $1 AND COALESCE(order_group_id, id) = $2 ORDER BY created_at ASC, id ASC',
              [kioskId, groupId]
            );
            const clientUmbrella = isClientSession ? Number(firstRow.umbrella_number) : undefined;
            const mapped = groupRes.rows.map((r) => this.mapRowToOrder(r, isClientSession, clientUmbrella));
            return {
              orderGroupId: groupId,
              orders: mapped,
              deliveryPin: mapped.find((o) => o.deliveryPin)?.deliveryPin,
              isDuplicate: true,
            };
          }
        }

        const kioskRes = await client.query(
          'SELECT id, status, billing_status, deleted_at FROM kiosks WHERE id = $1',
          [kioskId]
        );
        const kioskRow = kioskRes.rows[0];
        if (kioskRow && kioskRow.deleted_at) {
          throw new Error('Este quiosque não está mais disponível para novos pedidos.');
        }
        if (kioskRow && kioskRow.status === 'suspenso') {
          throw new Error(
            kioskRow.billing_status === 'suspenso_inadimplencia'
              ? 'Este quiosque está temporariamente suspenso por inadimplência para novas comandas e pedidos.'
              : 'Este quiosque está temporariamente suspenso para novas comandas e pedidos.'
          );
        }

        const umbrellaRes = await client.query(
          'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2 FOR UPDATE',
          [kioskId, umbrellaNumber]
        );
        const umbrellaRow = umbrellaRes.rows[0];
        if (!umbrellaRow || umbrellaRow.status === 'Livre') {
          throw new Error('Esta comanda já foi encerrada e paga ou não está aberta. Não é permitido realizar novos pedidos.');
        }

        if (umbrellaRow.bill_closing) {
          const parsedClosing = typeof umbrellaRow.bill_closing === 'string'
            ? JSON.parse(umbrellaRow.bill_closing)
            : umbrellaRow.bill_closing;
          if (parsedClosing) {
            if (
              parsedClosing.status === 'cobrado_concluido' ||
              parsedClosing.status === 'encerrado_sem_consumo'
            ) {
              throw new Error('Esta comanda já foi encerrada e paga. Não é permitido realizar novos pedidos.');
            }
            if (
              parsedClosing.status === 'solicitado' ||
              parsedClosing.status === 'aceito_em_deslocamento'
            ) {
              throw new Error(
                'Não é possível realizar novos pedidos enquanto há um fechamento de conta em andamento. Cancele o fechamento antes de enviar novos pedidos.'
              );
            }
          }
        }

        if (!umbrellaRow.customer_phone_verified && !umbrellaRow.customer_phone_proof) {
          throw new Error('Bloqueio de segurança: o cliente deste guarda-sol não possui telefone verificado.');
        }

        let respAttendantId: string | null = null;
        let respAttendantName: string | null = null;
        const assignRes = await client.query(
          `SELECT a.attendant_id, m.name AS attendant_name
           FROM umbrella_assignments a
           LEFT JOIN attendant_members m ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
           WHERE a.kiosk_id = $1 AND a.umbrella_number = $2`,
          [kioskId, umbrellaNumber]
        );
        if (assignRes.rows[0]?.attendant_id) {
          respAttendantId = assignRes.rows[0].attendant_id;
          respAttendantName = assignRes.rows[0].attendant_name || null;
        }

        const orderGroupId = await this.generateUniqueOrderGroupIdWithClient(client);
        const { rawDeliveryPin, deliveryPinHash } = await this.generateDistinctOrderDeliveryPinWithClient(
          client,
          kioskId,
          umbrellaNumber,
          umbrellaRow.last_delivery_pin_hash
        );

        const now = Date.now();
        const timeStr = getBrazilTimeStr(now);
        const activeSaleId = umbrellaRow.active_sale_id || null;
        const orderPhoneHash = umbrellaRow.phone_hash || this.computePhoneHash(umbrellaRow.customer_phone);

        const createdOrders: OrderItemEntry[] = [];

        for (let idx = 0; idx < items.length; idx++) {
          const entry = items[idx];
          const qty = Number(entry.quantity);

          const itemRes = await client.query(
            'SELECT * FROM menu_items WHERE id = $1 AND kiosk_id = $2 FOR UPDATE',
            [entry.menuItemId, kioskId]
          );
          const itemRow = itemRes.rows[0];
          if (!itemRow) {
            throw new Error('Item não encontrado no cardápio oficial deste quiosque.');
          }
          if (Number(itemRow.in_stock) === 0) {
            throw new Error(`O produto "${itemRow.name}" está esgotado no estoque do quiosque.`);
          }
          const availableStock = itemRow.stock_quantity !== null ? Number(itemRow.stock_quantity) : 99;
          if (availableStock < qty) {
            throw new Error(`Estoque insuficiente para "${itemRow.name}". Disponível: ${availableStock}.`);
          }

          const newStock = Math.max(0, availableStock - qty);
          await client.query(
            'UPDATE menu_items SET stock_quantity = $1, in_stock = $2, updated_at = $3 WHERE id = $4 AND kiosk_id = $5',
            [newStock, newStock === 0 ? 0 : 1, now, entry.menuItemId, kioskId]
          );

          const orderId = await this.generateUniqueOrderIdWithClient(client);
          const officialPrice = Number(itemRow.price);
          const orderNotes = (entry.notes || '').trim().substring(0, 200);
          const itemClientReqId = entry.clientRequestId
            ? String(entry.clientRequestId).trim()
            : clientRequestId
            ? `${clientRequestId}__${idx}`
            : null;

          await client.query(
            `INSERT INTO orders (
              id, order_group_id, kiosk_id, umbrella_number, menu_item_id, name,
              unit_price, quantity, notes, ordered_by, ordered_via,
              status, estimated_minutes, timestamp, created_at,
              client_request_id,
              responsible_attendant_id, responsible_attendant_name,
              placed_by_operator_id, placed_by_operator_name, origin_device_id,
              delivery_pin_hash, delivery_pin_code,
              failed_delivery_pin_attempts, delivery_pin_locked_until,
              active_sale_id, phone_hash, updated_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6,
              $7, $8, $9, $10, $11,
              $12, $13, $14, $15,
              $16,
              $17, $18,
              $19, $20, $21,
              $22, $23,
              0, 0,
              $24, $25, $26
            )`,
            [
              orderId,
              orderGroupId,
              kioskId,
              umbrellaNumber,
              entry.menuItemId,
              itemRow.name,
              officialPrice.toFixed(2),
              qty,
              orderNotes,
              `Guarda-Sol #${umbrellaNumber}`,
              orderedVia,
              'Aguardando Aceite',
              Number(itemRow.prep_time_minutes),
              timeStr,
              now + idx,
              itemClientReqId,
              respAttendantId,
              respAttendantName,
              params.placedByOperatorId || null,
              params.placedByOperatorName || null,
              params.originDeviceId || null,
              deliveryPinHash,
              rawDeliveryPin,
              activeSaleId,
              orderPhoneHash,
              now,
            ]
          );

          createdOrders.push({
            id: orderId,
            orderGroupId,
            umbrellaNumber,
            menuItemId: entry.menuItemId,
            name: itemRow.name,
            unitPrice: officialPrice,
            quantity: qty,
            notes: orderNotes,
            orderedBy: `Guarda-Sol #${umbrellaNumber}`,
            orderedVia,
            status: 'Aguardando Aceite',
            estimatedMinutes: Number(itemRow.prep_time_minutes),
            timestamp: timeStr,
            responsibleAttendantId: respAttendantId || undefined,
            responsibleAttendantName: respAttendantName || undefined,
            placedByOperatorId: params.placedByOperatorId || undefined,
            placedByOperatorName: params.placedByOperatorName || undefined,
            originDeviceId: params.originDeviceId || undefined,
            clientRequestId: itemClientReqId || undefined,
            deliveryPin: isClientSession ? rawDeliveryPin : undefined,
            createdAt: now + idx,
          });
        }

        await client.query(
          'UPDATE umbrellas SET last_delivery_pin_hash = $1 WHERE kiosk_id = $2 AND umbrella_number = $3',
          [deliveryPinHash, kioskId, umbrellaNumber]
        );

        await client.query(
          'UPDATE kiosks SET active_orders_count = active_orders_count + $1, updated_at = $2 WHERE id = $3',
          [items.length, now, kioskId]
        );

        return {
          orderGroupId,
          orders: createdOrders,
          deliveryPin: isClientSession ? rawDeliveryPin : undefined,
          isDuplicate: false,
        };
      });
    } catch (err: any) {
      if (primaryReqId && isClientRequestIdUniqueViolation(err)) {
        const duplicateRes = await this.pool.query(
          'SELECT * FROM orders WHERE kiosk_id = $1 AND client_request_id = $2',
          [kioskId, primaryReqId]
        );
        if (duplicateRes.rows.length > 0) {
          const firstRow = duplicateRes.rows[0];
          const groupId = firstRow.order_group_id || firstRow.id;
          const groupRes = await this.pool.query(
            'SELECT * FROM orders WHERE kiosk_id = $1 AND COALESCE(order_group_id, id) = $2 ORDER BY created_at ASC, id ASC',
            [kioskId, groupId]
          );
          const clientUmbrella = isClientSession ? Number(firstRow.umbrella_number) : undefined;
          const mapped = groupRes.rows.map((r) => this.mapRowToOrder(r, isClientSession, clientUmbrella));
          return {
            orderGroupId: groupId,
            orders: mapped,
            deliveryPin: mapped.find((o) => o.deliveryPin)?.deliveryPin,
            isDuplicate: true,
          };
        }
      }
      throw err;
    }
  }

  public async updateOrderStatus(params: UpdateOrderStatusParams): Promise<OrderItemEntry> {
    const {
      kioskId,
      orderId,
      newStatus,
      deniedReason,
      applyToGroup,
      performedByAttendantId,
      performedByAttendantName,
      performedByDeviceId,
    } = params;

    // Regra de Segurança: A rota de status NÃO pode entregar pedidos diretamente sem PIN
    if (newStatus === 'Entregue no Guarda-Sol') {
      throw new Error('A entrega de pedidos só pode ser realizada através da conferência de PIN de segurança do cliente.');
    }

    return this.runInTransaction(async (client) => {
      const getRes = await client.query(
        'SELECT * FROM orders WHERE id = $1 AND kiosk_id = $2 FOR UPDATE',
        [orderId, kioskId]
      );
      const orderRow = getRes.rows[0];
      if (!orderRow) {
        throw new Error('Pedido não encontrado.');
      }

      if (orderRow.status === 'Entregue no Guarda-Sol') {
        throw new Error('Este pedido já foi entregue anteriormente.');
      }

      const groupId = orderRow.order_group_id || orderRow.id;
      const now = Date.now();
      const timeStr = getBrazilTimeStr(now);

      if (newStatus === 'Aceite · Preparando') {
        if (applyToGroup) {
          await client.query(
            `UPDATE orders
             SET status = $1, accepted_at = $2, accepted_by_attendant_id = $3, accepted_by_attendant_name = $4, updated_at = $5
             WHERE kiosk_id = $6 AND COALESCE(order_group_id, id) = $7 AND status = 'Aguardando Aceite'`,
            [newStatus, timeStr, performedByAttendantId || null, performedByAttendantName || null, now, kioskId, groupId]
          );
        } else {
          await client.query(
            `UPDATE orders
             SET status = $1, accepted_at = $2, accepted_by_attendant_id = $3, accepted_by_attendant_name = $4, updated_at = $5
             WHERE id = $6 AND kiosk_id = $7`,
            [newStatus, timeStr, performedByAttendantId || null, performedByAttendantName || null, now, orderId, kioskId]
          );
        }

        await this.recordAuditLogWithClient(client, {
          kioskId,
          attendantId: performedByAttendantId || null,
          deviceId: performedByDeviceId || undefined,
          action: 'order_accepted',
          performedById: performedByAttendantId || 'atendente',
          details: JSON.stringify({ orderId, orderGroupId: groupId, umbrellaNumber: orderRow.umbrella_number, itemName: orderRow.name }),
        });
      } else if (newStatus === 'Pronto para entrega' || newStatus === 'Pronto para Entrega') {
        if (applyToGroup) {
          await client.query(
            `UPDATE orders
             SET status = 'Pronto para entrega',
                 accepted_at = COALESCE(accepted_at, $1),
                 ready_at = $2,
                 ready_by_attendant_id = $3,
                 ready_by_attendant_name = $4,
                 updated_at = $5
             WHERE kiosk_id = $6 AND COALESCE(order_group_id, id) = $7 AND status IN ('Aguardando Aceite', 'Aceite · Preparando')`,
            [timeStr, timeStr, performedByAttendantId || null, performedByAttendantName || null, now, kioskId, groupId]
          );
        } else {
          await client.query(
            `UPDATE orders
             SET status = 'Pronto para entrega', ready_at = $1, ready_by_attendant_id = $2, ready_by_attendant_name = $3, updated_at = $4
             WHERE id = $5 AND kiosk_id = $6`,
            [timeStr, performedByAttendantId || null, performedByAttendantName || null, now, orderId, kioskId]
          );
        }

        await this.recordAuditLogWithClient(client, {
          kioskId,
          attendantId: performedByAttendantId || null,
          deviceId: performedByDeviceId || undefined,
          action: 'order_ready',
          performedById: performedByAttendantId || 'atendente',
          details: JSON.stringify({ orderId, orderGroupId: groupId, umbrellaNumber: orderRow.umbrella_number, itemName: orderRow.name }),
        });
      } else if (newStatus === 'Negado · Produto Acabou' && orderRow.status !== 'Negado · Produto Acabou') {
        await client.query(
          `UPDATE orders
           SET status = $1,
               denied_reason = $2,
               denied_at = $3,
               delivery_pin_code = NULL,
               delivery_pin_hash = NULL,
               failed_delivery_pin_attempts = 0,
               delivery_pin_locked_until = 0,
               updated_at = $4
           WHERE id = $5 AND kiosk_id = $6`,
          [newStatus, deniedReason || 'Produto esgotado na cozinha', timeStr, now, orderId, kioskId]
        );
      } else {
        await client.query(
          'UPDATE orders SET status = $1, updated_at = $2 WHERE id = $3 AND kiosk_id = $4',
          [newStatus, now, orderId, kioskId]
        );
      }

      const updatedRes = await client.query(
        'SELECT * FROM orders WHERE id = $1 AND kiosk_id = $2',
        [orderId, kioskId]
      );
      return this.mapRowToOrder(updatedRes.rows[0]);
    });
  }

  public async deliverOrder(params: DeliverOrderParams): Promise<OrderItemEntry> {
    throw new Error('Acesso negado: a confirmação de entrega de pedidos é realizada exclusivamente pelo próprio cliente via aplicativo.');
  }

  public async confirmOrderReceipt(params: {
    kioskId: string;
    umbrellaNumber?: number;
    clientUmbrellaNumber?: number;
    orderId: string;
    pin: string;
    confirmedByAttendantId?: string;
    confirmedByAttendantName?: string;
  }): Promise<OrderItemEntry> {
    const { kioskId, orderId, pin, confirmedByAttendantId, confirmedByAttendantName } = params;
    const targetUmbrella = params.clientUmbrellaNumber ?? params.umbrellaNumber;
    const cleanPin = String(pin || '').trim();
    const isAttendant = Boolean(confirmedByAttendantId);

    if (!cleanPin || !/^\d{4}$/.test(cleanPin)) {
      throw new Error('O PIN de confirmação deve possuir exatamente 4 dígitos numéricos.');
    }

    const outcome = await this.runInTransaction(async (client) => {
      let orderRes = await client.query(
        'SELECT * FROM orders WHERE id = $1 AND kiosk_id = $2 FOR UPDATE',
        [orderId, kioskId]
      );
      if (orderRes.rows.length === 0) {
        orderRes = await client.query(
          "SELECT * FROM orders WHERE order_group_id = $1 AND kiosk_id = $2 AND status != 'Arquivado' ORDER BY created_at ASC LIMIT 1 FOR UPDATE",
          [orderId, kioskId]
        );
      }
      const orderRow = orderRes.rows[0];
      if (!orderRow) {
        return { ok: false as const, errorMessage: 'Pedido não encontrado neste quiosque.' };
      }

      const groupId = orderRow.order_group_id || orderRow.id;
      const groupRes = await client.query(
        `SELECT * FROM orders
         WHERE kiosk_id = $1 AND COALESCE(order_group_id, id) = $2 AND status != 'Arquivado'
         ORDER BY created_at ASC, id ASC
         FOR UPDATE`,
        [kioskId, groupId]
      );
      const groupRows = groupRes.rows;

      if (targetUmbrella !== undefined && Number(orderRow.umbrella_number) !== targetUmbrella) {
        return { ok: false as const, errorMessage: 'Acesso negado: este pedido pertence a outro guarda-sol/comanda.' };
      }

      const nonDeniedRows = groupRows.filter((r: any) => r.status !== 'Negado · Produto Acabou');
      if (nonDeniedRows.length === 0) {
        return { ok: false as const, errorMessage: 'Não é possível confirmar o recebimento de um pedido cancelado.' };
      }

      if (orderRow.status === 'Negado · Produto Acabou' && nonDeniedRows.every((r: any) => r.status === 'Entregue no Guarda-Sol')) {
        return { ok: false as const, errorMessage: 'Não é possível confirmar o recebimento de um pedido cancelado.' };
      }

      if (nonDeniedRows.every((r: any) => r.status === 'Entregue no Guarda-Sol')) {
        return { ok: false as const, errorMessage: 'Este pedido já foi entregue e finalizado.' };
      }

      const allReady = nonDeniedRows.every(
        (r: any) => r.status === 'Pronto para entrega' || r.status === 'Pronto para Entrega'
      );
      if (!allReady) {
        return { ok: false as const, errorMessage: 'O pedido ainda não está pronto para entrega.' };
      }

      const now = Date.now();
      const lockedUntil = groupRows.reduce(
        (maxLock: number, r: any) => Math.max(maxLock, Number(r.delivery_pin_locked_until || 0)),
        0
      );
      if (lockedUntil > now) {
        const remainingSecs = Math.ceil((lockedUntil - now) / 1000);
        return {
          ok: false as const,
          errorMessage: `Bloqueio temporário: Tentativas de PIN bloqueadas temporariamente por 5 minutos (${remainingSecs}s restantes).`,
        };
      }

      const pinRefRow =
        nonDeniedRows.find((r: any) => r.id === orderRow.id && (r.delivery_pin_code || r.delivery_pin_hash)) ||
        nonDeniedRows.find((r: any) => r.delivery_pin_code || r.delivery_pin_hash) ||
        orderRow;

      const isMatch =
        (pinRefRow.delivery_pin_code && pinRefRow.delivery_pin_code === cleanPin) ||
        (pinRefRow.delivery_pin_hash && verifyPin(cleanPin, pinRefRow.delivery_pin_hash));

      if (!isMatch) {
        const currentFailed = groupRows.reduce(
          (maxFail: number, r: any) => Math.max(maxFail, Number(r.failed_delivery_pin_attempts || 0)),
          0
        );
        const baseFailed = lockedUntil > 0 && lockedUntil <= now ? 0 : currentFailed;
        const failed = baseFailed + 1;
        const lockDuration = failed >= 3 ? now + 5 * 60 * 1000 : 0;

        await client.query(
          `UPDATE orders SET failed_delivery_pin_attempts = $1, delivery_pin_locked_until = $2, updated_at = $3
           WHERE kiosk_id = $4 AND COALESCE(order_group_id, id) = $5`,
          [failed, lockDuration, now, kioskId, groupId]
        );

        if (failed >= 3) {
          return {
            ok: false as const,
            errorMessage: 'PIN incorreto. Limite de 3 tentativas excedido. Confirmação bloqueada temporariamente por 5 minutos.',
          };
        }
        return {
          ok: false as const,
          errorMessage: `PIN incorreto. Restam ${3 - failed} tentativa(s) antes do bloqueio por 5 minutos.`,
        };
      }

      const timeStr = getBrazilTimeStr();

      const updateRes = await client.query(
        `UPDATE orders 
         SET status = 'Entregue no Guarda-Sol',
             delivered_at = $1,
             verified_security_code = '••••',
             delivery_pin_hash = NULL,
             delivery_pin_code = NULL,
             failed_delivery_pin_attempts = 0,
             delivery_pin_locked_until = 0,
             updated_at = $2
         WHERE kiosk_id = $3
           AND COALESCE(order_group_id, id) = $4
           AND status IN ('Pronto para entrega', 'Pronto para Entrega')`,
        [timeStr, now, kioskId, groupId]
      );

      if (updateRes.rowCount === 0) {
        return { ok: false as const, errorMessage: 'Este pedido já foi entregue e finalizado.' };
      }

      const auditAttendant = confirmedByAttendantId || `client_gs_${targetUmbrella}`;
      const itemIdsStr = nonDeniedRows.map((r: any) => `#${r.id}`).join(', ');
      const auditDetails = isAttendant
        ? (confirmedByAttendantName
            ? `Atendente ${confirmedByAttendantName} (#${confirmedByAttendantId}) confirmou entrega do pedido #${groupId} (itens: ${itemIdsStr}) no Guarda-Sol #${orderRow.umbrella_number} com PIN informado pelo cliente`
            : `Atendente #${confirmedByAttendantId} confirmou entrega do pedido #${groupId} (itens: ${itemIdsStr}) no Guarda-Sol #${orderRow.umbrella_number} com PIN informado pelo cliente`)
        : `Cliente do Guarda-Sol #${targetUmbrella} confirmou o recebimento do pedido #${groupId} (itens: ${itemIdsStr}) via PIN`;

      await this.recordAuditLogWithClient(client, {
        kioskId,
        attendantId: auditAttendant,
        action: isAttendant ? 'order_delivery_confirmed_by_attendant' : 'order_receipt_confirmed_by_client',
        performedById: auditAttendant,
        performedByRole: isAttendant ? 'atendente' : 'cliente',
        details: auditDetails,
      });

      const updatedRes = await client.query(
        'SELECT * FROM orders WHERE id = $1 AND kiosk_id = $2',
        [pinRefRow.id, kioskId]
      );
      // Para atendentes, isClientSession = false garante que deliveryPin NUNCA é devolvido
      return {
        ok: true as const,
        order: this.mapRowToOrder(updatedRes.rows[0], !isAttendant, isAttendant ? undefined : targetUmbrella),
      };
    });

    if (!outcome.ok) {
      throw new Error(outcome.errorMessage);
    }

    return outcome.order;
  }

  // ============================================================================
  // FECHAMENTO E CONCILIAÇÃO
  // ============================================================================

  private async assertNoOpenOrdersForComanda(
    client: pg.PoolClient,
    kioskId: string,
    umbrellaNumber: number,
    activeSaleId?: string | null
  ): Promise<void> {
    const res = await client.query(
      `SELECT id, status, active_sale_id
       FROM orders
       WHERE kiosk_id = $1 AND umbrella_number = $2 AND status != 'Arquivado'`,
      [kioskId, umbrellaNumber]
    );
    const scopedOpenOrders = res.rows.filter((row: any) => {
      if (activeSaleId && row.active_sale_id && String(row.active_sale_id) !== String(activeSaleId)) {
        return false;
      }
      return isOpenOrderStatus(row.status);
    });
    if (scopedOpenOrders.length > 0) {
      throw new OpenOrdersExistError(scopedOpenOrders.length);
    }
  }

  public async requestBillClosing(params: RequestBillClosingParams): Promise<UmbrellaSession> {
    const {
      kioskId,
      umbrellaNumber,
      peopleCount,
      tipIncluded,
      paymentMethod,
      cashPct,
      origin,
      requestedByRole,
      requestedById,
      expectedActiveSaleId,
      expectedPhoneHash,
      deviceId,
      clientIp,
    } = params;

    if (
      (origin !== undefined && origin !== 'cliente') ||
      (requestedByRole !== undefined && requestedByRole !== 'cliente')
    ) {
      await this.recordAuditLog({
        kioskId,
        action: 'unilateral_closing_request_blocked',
        performedById: requestedById || String(requestedByRole || 'operador'),
        performedByRole: String(requestedByRole || origin || 'operador'),
        deviceId,
        clientIp,
        details: JSON.stringify({
          umbrellaNumber,
          reason: 'operator_cannot_request_closing',
          performedByRole: String(requestedByRole || origin || 'operador'),
        }),
      });
      throw new ClientClosingRequestRequiredError(
        'operator_forbidden',
        CLIENT_CLOSING_OPERATOR_REQUEST_BLOCKED_MESSAGE,
        403
      );
    }

    if (typeof tipIncluded !== 'boolean') {
      throw new ClientClosingRequestRequiredError(
        'missing_tip_decision',
        'Informe explicitamente sua decisão sobre a taxa de serviço (10%).',
        400
      );
    }

    return this.runInTransaction(async (client) => {
      const umbrellaRes = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2 FOR UPDATE',
        [kioskId, umbrellaNumber]
      );
      const umbrellaRow = umbrellaRes.rows[0];
      if (!umbrellaRow || umbrellaRow.status === 'Livre') {
        throw new Error('Não há comanda aberta para este guarda-sol.');
      }

      if (expectedActiveSaleId !== undefined && expectedActiveSaleId !== null) {
        if (String(umbrellaRow.active_sale_id || '') !== String(expectedActiveSaleId)) {
          throw new ClientClosingRequestRequiredError(
            'sale_mismatch',
            'A sessão da comanda não corresponde à comanda ativa deste guarda-sol.',
            409
          );
        }
      }

      if (expectedPhoneHash !== undefined && expectedPhoneHash !== null) {
        if (String(umbrellaRow.phone_hash || '') !== String(expectedPhoneHash)) {
          throw new ClientClosingRequestRequiredError(
            'phone_mismatch',
            'A sessão do cliente não corresponde ao titular desta comanda.',
            403
          );
        }
      }

      if (umbrellaRow.bill_closing) {
        let existingClosing: any = null;
        try {
          existingClosing = typeof umbrellaRow.bill_closing === 'string'
            ? JSON.parse(umbrellaRow.bill_closing)
            : umbrellaRow.bill_closing;
        } catch {
          throw new ClosingLockedError('aceito_em_deslocamento', 'Estado de fechamento inválido ou bloqueado. Solicite apoio ao atendente.');
        }
        if (existingClosing && isBillClosingLockedStatus(existingClosing.status)) {
          throw new ClosingLockedError(existingClosing.status);
        }
      }

      await this.assertNoOpenOrdersForComanda(client, kioskId, umbrellaNumber, umbrellaRow.active_sale_id);

      // Calcula subtotal oficial com pedidos ativos em centavos inteiros
      const ordersRes = await client.query(
        `SELECT unit_price, quantity 
         FROM orders 
         WHERE kiosk_id = $1 AND umbrella_number = $2 
           AND status IN ('Aguardando Aceite', 'Aceite · Preparando', 'Pronto para entrega', 'Pronto para Entrega', 'Entregue no Guarda-Sol')`,
        [kioskId, umbrellaNumber]
      );
      const orders = ordersRes.rows;
      const subtotal = calculateSubtotal(orders.map((o) => ({
        unitPrice: Number(o.unit_price),
        quantity: Number(o.quantity),
      })));
      const tipAmount = tipIncluded ? calculateServiceFee(subtotal, true) : 0;
      const totalAmount = addMoney(subtotal, tipAmount);
      const safePeople = Math.max(1, peopleCount);
      const amountPerPerson = divideMoney(totalAmount, safePeople);
      const now = Date.now();
      const requestId = `req_close_${crypto.randomUUID()}`;
      const resolvedPhoneHash = umbrellaRow.phone_hash || this.computePhoneHash(umbrellaRow.customer_phone) || null;
      const resolvedRequestedById =
        requestedById || resolvedPhoneHash || umbrellaRow.active_sale_id || `cliente_gs_${umbrellaNumber}`;

      const billClosing: BillClosingRequest = {
        requestId,
        origin: 'cliente',
        requestedByRole: 'cliente',
        requestedById: resolvedRequestedById,
        requestedAt: getBrazilTimeStr(now),
        requestedAtMs: now,
        kioskId,
        umbrellaNumber,
        activeSaleId: umbrellaRow.active_sale_id || null,
        phoneHash: resolvedPhoneHash,
        registeredDeviceId: umbrellaRow.registered_device_id || null,
        subtotal,
        tipIncluded,
        tipAmount,
        totalAmount,
        peopleCount: safePeople,
        amountPerPerson,
        paymentMethod,
        closingType: 'consumo',
        cashPct,
        status: 'solicitado',
      };

      await client.query(
        'UPDATE umbrellas SET bill_closing = $1, updated_at = $2 WHERE kiosk_id = $3 AND umbrella_number = $4',
        [JSON.stringify(billClosing), now, kioskId, umbrellaNumber]
      );

      await this.recordAuditLogWithClient(client, {
        kioskId,
        attendantId: null,
        action: 'bill_closing_requested',
        performedById: resolvedRequestedById,
        performedByRole: 'cliente',
        deviceId: deviceId || umbrellaRow.registered_device_id || undefined,
        clientIp,
        details: JSON.stringify({
          requestId,
          origin: 'cliente',
          requestedByRole: 'cliente',
          umbrellaNumber,
          activeSaleId: umbrellaRow.active_sale_id || null,
          subtotal,
          tipIncluded,
          tipAmount,
          totalAmount,
          peopleCount: safePeople,
          paymentMethod,
        }),
      });

      const updatedRes = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2',
        [kioskId, umbrellaNumber]
      );
      return this.mapRowToUmbrella(updatedRes.rows[0]);
    });
  }

  public async acceptBillClosing(params: AcceptBillClosingParams): Promise<UmbrellaSession> {
    const { kioskId, umbrellaNumber, attendantId, attendantName, performedByRole, deviceId, clientIp, closingRequestId } = params;

    try {
      return await this.runInTransaction(async (client) => {
      const umbrellaRes = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2 FOR UPDATE',
        [kioskId, umbrellaNumber]
      );
      const umbrellaRow = umbrellaRes.rows[0];
      if (!umbrellaRow || umbrellaRow.status === 'Livre') {
        throw new Error('Não há comanda aberta para este guarda-sol.');
      }

      if (!umbrellaRow.bill_closing) {
        throw new ClientClosingRequestRequiredError('missing_request');
      }

      let rawClosingObj: any = {};
      try {
        rawClosingObj = typeof umbrellaRow.bill_closing === 'string'
          ? JSON.parse(umbrellaRow.bill_closing)
          : (umbrellaRow.bill_closing || {});
      } catch {
        throw new ClientClosingRequestRequiredError('invalid_json');
      }

      if (
        rawClosingObj.status === 'cobrado_concluido' ||
        rawClosingObj.status === 'encerrado_sem_consumo'
      ) {
        throw new ClosingLockedError(rawClosingObj.status, 'Esta comanda já foi encerrada e cobrada.');
      }

      const detectedClosingType: 'consumo' | 'sem_consumo' =
        rawClosingObj.closingType === 'sem_consumo' || rawClosingObj.paymentMethod === 'sem_consumo'
          ? 'sem_consumo'
          : 'consumo';

      const closingCheck = validateClientBillClosingSnapshot({
        rawBillClosing: umbrellaRow.bill_closing,
        kioskId,
        umbrellaNumber,
        activeSaleId: umbrellaRow.active_sale_id,
        phoneHash: umbrellaRow.phone_hash,
        expectedClosingType: detectedClosingType,
        expectedRequestId: closingRequestId,
      });
      if (!closingCheck.valid) {
        throw new ClientClosingRequestRequiredError(
          closingCheck.reason,
          closingCheck.message,
          closingCheck.statusCode
        );
      }
      const billClosingObj = closingCheck.closing;

      // Aceitação é atômica e definitiva: se já foi aceita, preserva exatamente a decisão e o snapshot financeiro bloqueados
      if (billClosingObj.status === 'aceito_em_deslocamento') {
        return this.mapRowToUmbrella(umbrellaRow);
      }

      await this.assertNoOpenOrdersForComanda(client, kioskId, umbrellaNumber, umbrellaRow.active_sale_id);

      let resolvedName = attendantName;
      if (!resolvedName && attendantId) {
        const attRes = await client.query(
          'SELECT name FROM attendant_members WHERE kiosk_id = $1 AND id = $2',
          [kioskId, attendantId]
        );
        if (attRes.rows[0]?.name) {
          resolvedName = attRes.rows[0].name;
        }
      }

      const resolvedRole = performedByRole || 'operador';
      const acceptedAtStr = billClosingObj.acceptedAt || getBrazilTimeStr();
      const updatedBillClosing: Record<string, any> = {
        ...billClosingObj,
        status: 'aceito_em_deslocamento',
        locked: true,
        lockedAt: billClosingObj.lockedAt || acceptedAtStr,
        attendantId,
        attendantName: resolvedName || 'Atendente',
        acceptedAt: acceptedAtStr,
        acceptedByOperatorId: attendantId,
        acceptedByRole: resolvedRole,
        estimatedMinutes: billClosingObj.estimatedMinutes || 2,
      };

      const now = Date.now();
      await client.query(
        'UPDATE umbrellas SET bill_closing = $1, updated_at = $2 WHERE kiosk_id = $3 AND umbrella_number = $4',
        [JSON.stringify(updatedBillClosing), now, kioskId, umbrellaNumber]
      );

      await this.recordAuditLogWithClient(client, {
        kioskId,
        attendantId: attendantId || null,
        action: 'accept_bill_closing_locked',
        performedById: attendantId || 'operador',
        performedByRole: resolvedRole,
        deviceId,
        clientIp,
        details: JSON.stringify({
          requestId: billClosingObj.requestId,
          origin: billClosingObj.origin,
          performedByRole: resolvedRole,
          acceptedByName: resolvedName || 'Atendente',
          umbrellaNumber,
          subtotal: updatedBillClosing.subtotal,
          tipIncluded: Boolean(updatedBillClosing.tipIncluded),
          tipAmount: updatedBillClosing.tipAmount,
          totalAmount: updatedBillClosing.totalAmount,
          peopleCount: updatedBillClosing.peopleCount,
          lockedAt: updatedBillClosing.lockedAt,
        }),
      });

      const updatedRes = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2',
        [kioskId, umbrellaNumber]
      );
      return this.mapRowToUmbrella(updatedRes.rows[0]);
      });
    } catch (err: any) {
      if (err instanceof ClientClosingRequestRequiredError || err?.errorCode === 'CLIENT_CLOSING_REQUEST_REQUIRED') {
        await this.recordAuditLog({
          kioskId,
          attendantId: attendantId || null,
          action: 'unilateral_closing_accept_blocked',
          performedById: attendantId || undefined,
          performedByRole: performedByRole || undefined,
          deviceId: deviceId || undefined,
          clientIp: clientIp || undefined,
          details: JSON.stringify({
            umbrellaNumber,
            reason: err?.reason || 'missing_client_request',
            performedByRole: performedByRole || null,
            performedByName: attendantName || null,
          }),
        }).catch(() => undefined);
      }
      throw err;
    }
  }

  public async cancelBillClosing(params: CancelBillClosingParams): Promise<UmbrellaSession> {
    const { kioskId, umbrellaNumber } = params;

    return this.runInTransaction(async (client) => {
      const umbrellaRes = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2 FOR UPDATE',
        [kioskId, umbrellaNumber]
      );
      const umbrellaRow = umbrellaRes.rows[0];
      if (!umbrellaRow || umbrellaRow.status === 'Livre') {
        throw new Error('Não há comanda aberta para este guarda-sol.');
      }

      if (!umbrellaRow.bill_closing) {
        return this.mapRowToUmbrella(umbrellaRow);
      }

      let billClosingObj: any = {};
      try {
        billClosingObj = typeof umbrellaRow.bill_closing === 'string'
          ? JSON.parse(umbrellaRow.bill_closing)
          : (umbrellaRow.bill_closing || {});
      } catch {
        billClosingObj = {};
      }

      if (
        billClosingObj.status === 'cobrado_concluido' ||
        billClosingObj.status === 'encerrado_sem_consumo'
      ) {
        throw new ClosingLockedError(
          billClosingObj.status,
          'Não é possível cancelar um fechamento que já foi pago e concluído.'
        );
      }

      if (billClosingObj.status === 'aceito_em_deslocamento' && params.canceledByClient !== false) {
        throw new Error('Não é permitido cancelar a solicitação de fechamento após o aceite do quiosque. O atendente já está a caminho com a maquininha.');
      }

      const now = Date.now();
      await client.query(
        'UPDATE umbrellas SET bill_closing = NULL, updated_at = $1 WHERE kiosk_id = $2 AND umbrella_number = $3',
        [now, kioskId, umbrellaNumber]
      );

      const resolvedRole = params.performedByRole || (params.canceledByClient !== false ? 'cliente' : 'operador');
      await this.recordAuditLogWithClient(client, {
        kioskId,
        attendantId: null,
        action: 'cancel_bill_closing',
        performedById: params.performedByOperatorId || (params.canceledByClient !== false ? 'cliente' : 'operador'),
        performedByRole: resolvedRole,
        deviceId: params.deviceId,
        clientIp: params.clientIp,
        details: JSON.stringify({
          requestId: billClosingObj.requestId || null,
          origin: billClosingObj.origin || null,
          performedByRole: resolvedRole,
          umbrellaNumber,
          previousStatus: billClosingObj.status || 'solicitado',
          closingType: billClosingObj.closingType || 'consumo',
          canceledByClient: params.canceledByClient !== false,
        }),
      });

      const updatedRes = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2',
        [kioskId, umbrellaNumber]
      );
      return this.mapRowToUmbrella(updatedRes.rows[0]);
    });
  }

  public async finalizeBillClosing(params: FinalizeBillClosingParams): Promise<{ umbrella: UmbrellaSession; alreadyFinalized: boolean }> {
    const {
      kioskId,
      umbrellaNumber,
      paymentEntries,
      posAmountReceived,
      posDifference,
      providedSubtotal,
      providedTipAmount,
      providedTotalAmount,
      closedByAttendantId,
      closedByAttendantName,
      closedByRole,
      closedByDeviceId,
      clientIp,
      closingRequestId,
    } = params;

    try {
      return await this.runInTransaction(async (client) => {
      const umbrellaRes = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2 FOR UPDATE',
        [kioskId, umbrellaNumber]
      );
      const umbrellaRow = umbrellaRes.rows[0];
      if (!umbrellaRow) {
        throw new Error('Guarda-sol não encontrado.');
      }

      if (umbrellaRow.status === 'Livre') {
        return { umbrella: this.mapRowToUmbrella(umbrellaRow), alreadyFinalized: true };
      }

      // Validação obrigatória e atômica da solicitação prévia originada pelo cliente
      const closingCheck = validateClientBillClosingSnapshot({
        rawBillClosing: umbrellaRow.bill_closing,
        kioskId,
        umbrellaNumber,
        activeSaleId: umbrellaRow.active_sale_id,
        phoneHash: umbrellaRow.phone_hash,
        expectedClosingType: 'consumo',
        expectedRequestId: closingRequestId,
      });
      if (!closingCheck.valid) {
        throw new ClientClosingRequestRequiredError(
          closingCheck.reason,
          closingCheck.message,
          closingCheck.statusCode
        );
      }
      const existingBill = closingCheck.closing;

      await this.assertNoOpenOrdersForComanda(client, kioskId, umbrellaNumber, umbrellaRow.active_sale_id);

      // Revalida pedidos ativos e recalcula subtotal oficial no momento exato da finalização
      // Exclui estritamente pedidos negados, cancelados, estornados ou arquivados e mantém os 10% fora da base comissionável
      const ordersRes = await client.query(
        `SELECT * FROM orders 
         WHERE kiosk_id = $1 AND umbrella_number = $2 AND status != 'Arquivado'
         ORDER BY created_at ASC`,
        [kioskId, umbrellaNumber]
      );
      const rawOrders = ordersRes.rows;
      const billableOrders = rawOrders.filter((o: any) => isBillableOrderStatus(o.status));

      const subtotal = calculateSubtotal(
        billableOrders.map((o: any) => ({
          unitPrice: Number(o.unit_price),
          quantity: Number(o.quantity),
        }))
      );
      const tipIncludedBool = Boolean(existingBill.tipIncluded);
      const tipAmount = calculateServiceFee(subtotal, tipIncludedBool);
      const totalAmount = addMoney(subtotal, tipAmount);

      const validatedPayment = validatePosPaymentEntries({
        expectedTotalDue: totalAmount,
        expectedSubtotal: subtotal,
        expectedTipAmount: tipAmount,
        entries: paymentEntries,
        posAmountReceived,
        posDifference,
        providedSubtotal,
        providedTipAmount,
        providedTotalAmount,
      });

      const confirmedPosAmountReceived = validatedPayment.totalAmount;
      const confirmedPosDifference = 0;
      const normalizedEntries: PosPaymentEntry[] = validatedPayment.entries.map((entry) => ({
        modality: entry.modality,
        amount: entry.amount,
      }));
      const summaryPaymentMethod = validatedPayment.summaryMethod;
      const paymentBreakdownJson = normalizedEntries.length > 0 ? JSON.stringify(normalizedEntries) : null;

      // Busca alíquota configurada do quiosque (padrão 2.0%) e modo de liquidação
      const kioskBillingRes = await client.query(
        'SELECT commission_percentage, settlement_mode FROM kiosks WHERE id = $1',
        [kioskId]
      );
      const kioskBillingRow = kioskBillingRes.rows[0];
      const commissionPct = resolveKioskCommissionPercentage(kioskBillingRow?.commission_percentage);
      const settlementMode =
        kioskBillingRow?.settlement_mode === 'split_automatico' ? 'split_automatico' : 'fatura_manual';

      // FÓRMULA OFICIAL DE CONTRATO: alíquota configurável sobre o subtotal de consumo, SEM incidir sobre taxa de serviço/gorjeta
      const now = Date.now();
      const todayStr = getBrazilDateStr(now);
      const commissionDue = calculateCommission(subtotal, commissionPct);
      const paymentStatus = subtotal > 0 ? 'pago' : 'cancelado';

      const closingId = `close_${now}_${umbrellaNumber}`;
      await client.query(
        `INSERT INTO daily_closings (
          id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
          commission_percentage, commission_due, status, closed_at,
          closed_by_attendant_id, closed_by_attendant_name, closed_by_device_id,
          umbrella_number, pos_amount_received, pos_difference,
          security_card_charged, security_card_charge_reason,
          payment_status, billing_cycle_id, settlement_mode,
          payment_method, payment_breakdown_json
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, NULL, $19, $20, $21)`,
        [
          closingId,
          kioskId,
          todayStr,
          subtotal.toFixed(2),
          tipAmount.toFixed(2),
          commissionPct.toFixed(2),
          commissionDue.toFixed(2),
          'aberto',
          now,
          closedByAttendantId || null,
          closedByAttendantName || null,
          closedByDeviceId || null,
          umbrellaNumber,
          Number(confirmedPosAmountReceived).toFixed(2),
          Number(confirmedPosDifference).toFixed(2),
          0,
          null,
          paymentStatus,
          settlementMode,
          summaryPaymentMethod,
          paymentBreakdownJson,
        ]
      );

      await this.recordAuditLogWithClient(client, {
        kioskId,
        attendantId: closedByAttendantId || null,
        deviceId: closedByDeviceId || undefined,
        clientIp,
        action: 'bill_closed_finalized',
        performedById: closedByAttendantId || 'atendente',
        performedByRole: closedByRole || 'atendente',
        details: JSON.stringify({
          requestId: existingBill.requestId,
          origin: existingBill.origin,
          performedByRole: closedByRole || 'atendente',
          umbrellaNumber,
          closedByAttendantName: closedByAttendantName || null,
          closedByDeviceId: closedByDeviceId || null,
          subtotal,
          tipIncluded: tipIncludedBool,
          tipAmount,
          commissionPercentage: commissionPct,
          commissionDue,
          paymentStatus,
          paymentMethod: summaryPaymentMethod,
          paymentEntries: normalizedEntries,
          posAmountReceived: confirmedPosAmountReceived,
          posDifference: confirmedPosDifference,
        }),
      });

      // Salva extrato imutável da conta encerrada para acesso exclusivo do cliente (somente leitura)
      const items: ClosedReceiptItem[] = rawOrders.map((o: any) => ({
        id: o.id,
        name: o.name,
        quantity: Number(o.quantity),
        unitPrice: Number(o.unit_price),
        totalPrice: Number(o.unit_price) * Number(o.quantity),
        status: o.status,
        orderedVia: o.ordered_via,
        timestamp: o.timestamp,
        notes: o.notes || undefined,
      }));

      const phoneHash = umbrellaRow.phone_hash || this.computePhoneHash(umbrellaRow.customer_phone);
      const receiptId = `rec_${now}_gs${umbrellaNumber}`;
      const peopleCount = Math.max(1, Number(existingBill?.peopleCount || umbrellaRow.people_count || 1));
      const amountPerPerson = divideMoney(totalAmount, peopleCount);
      const tipIncluded = existingBill ? (existingBill.tipIncluded ? 1 : 0) : 0;
      const validatedBillClosingJson = JSON.stringify({
        ...existingBill,
        subtotal,
        tipIncluded: tipIncludedBool,
        tipAmount,
        totalAmount,
        peopleCount,
        amountPerPerson,
        paymentMethod: summaryPaymentMethod,
        paymentEntries: normalizedEntries,
        status: 'cobrado_concluido',
        consumedAt: now,
      });

      await client.query(
        `INSERT INTO closed_comanda_receipts (
          id, kiosk_id, umbrella_number, customer_name, customer_phone, phone_hash,
          registered_device_id, comanda_token, subtotal, tip_included, tip_amount,
          total_amount, people_count, amount_per_person, payment_method,
          payment_breakdown_json, pos_amount_received, pos_difference, closed_by_attendant_id,
          closed_by_attendant_name, closed_by_device_id, finalized_at,
          items_json, bill_closing_json, created_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11,
          $12, $13, $14, $15,
          $16, $17, $18, $19,
          $20, $21, $22,
          $23, $24, $25
        )`,
        [
          receiptId,
          kioskId,
          umbrellaNumber,
          umbrellaRow.customer_name || 'Cliente',
          umbrellaRow.customer_phone || null,
          phoneHash,
          umbrellaRow.registered_device_id || null,
          null,
          subtotal.toFixed(2),
          tipIncluded,
          tipAmount.toFixed(2),
          Number(totalAmount).toFixed(2),
          peopleCount,
          Number(amountPerPerson).toFixed(2),
          summaryPaymentMethod,
          paymentBreakdownJson,
          Number(confirmedPosAmountReceived).toFixed(2),
          Number(confirmedPosDifference).toFixed(2),
          closedByAttendantId || null,
          closedByAttendantName || null,
          closedByDeviceId || null,
          now,
          JSON.stringify(items),
          validatedBillClosingJson,
          now,
        ]
      );

      const ratesRes = await client.query(
        `SELECT modality, fee_percentage FROM kiosk_payment_modality_rates WHERE kiosk_id = $1`,
        [kioskId]
      );
      const snapshotRates: Record<PosPaymentModality, number> = {
        ...DEFAULT_PAYMENT_MODALITY_RATES,
      };
      for (const r of ratesRes.rows) {
        const mod = r.modality;
        if (isValidPosPaymentModality(mod)) {
          const parsed = Number(r.fee_percentage);
          if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 100) {
            snapshotRates[mod] = Math.round(parsed * 100) / 100;
          }
        }
      }

      for (let idx = 0; idx < validatedPayment.entries.length; idx++) {
        const entry = validatedPayment.entries[idx];
        const feeCalc = calculatePaymentModalityFee(entry.amountCents, snapshotRates[entry.modality] ?? 0);
        const entryId = `cpe_${now}_${umbrellaNumber}_${idx}_${crypto.randomUUID().slice(0, 8)}`;
        await client.query(
          `INSERT INTO comanda_payment_entries (
            id, receipt_id, daily_closing_id, kiosk_id, umbrella_number,
            payment_method, amount, amount_cents, entry_order,
            fee_percentage, fee_amount, fee_amount_cents, net_amount, net_amount_cents,
            payment_status, transaction_ref, customer_name, updated_at, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'confirmado', $15, $16, $17, $18)`,
          [
            entryId,
            receiptId,
            closingId,
            kioskId,
            umbrellaNumber,
            entry.modality,
            entry.amount.toFixed(2),
            entry.amountCents,
            idx,
            feeCalc.feePercentage.toFixed(2),
            feeCalc.feeAmount.toFixed(2),
            feeCalc.feeCents,
            feeCalc.netAmount.toFixed(2),
            feeCalc.netCents,
            entryId,
            umbrellaRow.customer_name || 'Cliente',
            now,
            now,
          ]
        );
      }

      // Reseta o guarda-sol para Livre e limpa integralmente dados pessoais, sessão e provas (LGPD)
      await client.query(
        `UPDATE umbrellas 
         SET status = 'Livre',
             customer_name = NULL,
             customer_phone = NULL,
             phone_hash = NULL,
             customer_cpf_hash = NULL,
             security_code = NULL,
             registered_device_id = NULL,
             registered_device_label = NULL,
             card_brand = NULL,
             card_last4 = '',
             card_token = NULL,
             card_token_verified = 0,
             location_enabled = 0,
             coordinates = NULL,
             people_count = 2,
             limit_mode = 'per_person',
             spending_limit = 150,
             check_in_time = NULL,
             customer_phone_verified = 0,
             customer_phone_proof = NULL,
             customer_email = NULL,
             customer_email_verified = 0,
             customer_email_proof = NULL,
             bill_closing = NULL,
             active_sale_id = NULL,
             last_delivery_pin_hash = NULL,
             updated_at = $1
         WHERE kiosk_id = $2 AND umbrella_number = $3`,
        [now, kioskId, umbrellaNumber]
      );

      await client.query(
        `UPDATE orders
         SET status = 'Arquivado',
             delivery_pin_code = NULL,
             delivery_pin_hash = NULL,
             failed_delivery_pin_attempts = 0,
             delivery_pin_locked_until = 0,
             updated_at = $1
         WHERE kiosk_id = $2 AND umbrella_number = $3 AND status != 'Arquivado'`,
        [now, kioskId, umbrellaNumber]
      );

      await client.query(
        'DELETE FROM delivery_pin_attempts WHERE kiosk_id = $1 AND umbrella_number = $2',
        [kioskId, umbrellaNumber]
      );

      await client.query(
        `UPDATE attendant_calls
         SET status = 'cancelado',
             cancelled_at = $1
         WHERE kiosk_id = $2 AND umbrella_number = $3 AND status IN ('pendente', 'aceito')`,
        [now, kioskId, umbrellaNumber]
      );

      const freedRes = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2',
        [kioskId, umbrellaNumber]
      );
      return { umbrella: this.mapRowToUmbrella(freedRes.rows[0]), alreadyFinalized: false };
      });
    } catch (err: any) {
      if (err instanceof ClientClosingRequestRequiredError || err?.errorCode === 'CLIENT_CLOSING_REQUEST_REQUIRED') {
        await this.recordAuditLog({
          kioskId,
          attendantId: closedByAttendantId || null,
          action: 'unilateral_closing_finalize_blocked',
          performedById: closedByAttendantId || undefined,
          performedByRole: closedByRole || undefined,
          deviceId: closedByDeviceId || undefined,
          clientIp: clientIp || undefined,
          details: JSON.stringify({
            umbrellaNumber,
            reason: err?.reason || 'missing_client_request',
            performedByRole: closedByRole || null,
            performedByName: closedByAttendantName || null,
          }),
        }).catch(() => undefined);
      }
      throw err;
    }
  }

  private parsePaymentBreakdownJson(raw: unknown): PosPaymentEntry[] | undefined {
    if (!raw) return undefined;
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (!Array.isArray(parsed)) return undefined;
      const validEntries: PosPaymentEntry[] = [];
      for (const item of parsed) {
        if (
          item &&
          typeof item === 'object' &&
          isValidPosPaymentModality((item as any).modality) &&
          typeof (item as any).amount === 'number' &&
          Number.isFinite((item as any).amount) &&
          (item as any).amount > 0
        ) {
          validEntries.push({
            modality: (item as any).modality,
            amount: Number((item as any).amount),
          });
        }
      }
      return validEntries.length > 0 ? validEntries : undefined;
    } catch {
      return undefined;
    }
  }

  private async loadPaymentEntriesByReceiptIds(receiptIds: string[]): Promise<Map<string, PosPaymentEntry[]>> {
    const map = new Map<string, PosPaymentEntry[]>();
    if (!receiptIds.length) return map;
    const res = await this.pool.query(
      `SELECT receipt_id, payment_method, amount
       FROM comanda_payment_entries
       WHERE receipt_id = ANY($1::text[])
       ORDER BY entry_order ASC, created_at ASC`,
      [receiptIds]
    );
    for (const r of res.rows) {
      if (!isValidPosPaymentModality(r.payment_method)) continue;
      const list = map.get(String(r.receipt_id)) || [];
      list.push({ modality: r.payment_method, amount: Number(r.amount) });
      map.set(String(r.receipt_id), list);
    }
    return map;
  }

  private async loadPaymentEntriesByClosingIds(closingIds: string[]): Promise<Map<string, PosPaymentEntry[]>> {
    const map = new Map<string, PosPaymentEntry[]>();
    if (!closingIds.length) return map;
    const res = await this.pool.query(
      `SELECT daily_closing_id, payment_method, amount
       FROM comanda_payment_entries
       WHERE daily_closing_id = ANY($1::text[])
       ORDER BY entry_order ASC, created_at ASC`,
      [closingIds]
    );
    for (const r of res.rows) {
      if (!r.daily_closing_id || !isValidPosPaymentModality(r.payment_method)) continue;
      const list = map.get(String(r.daily_closing_id)) || [];
      list.push({ modality: r.payment_method, amount: Number(r.amount) });
      map.set(String(r.daily_closing_id), list);
    }
    return map;
  }

  public async getLatestClosedReceipt(params: {
    kioskId: string;
    umbrellaNumber?: number;
    phoneHash?: string;
    deviceId?: string;
    comandaToken?: string;
  }): Promise<ClosedComandaReceipt | null> {
    const { kioskId, umbrellaNumber, phoneHash, deviceId, comandaToken } = params;

    let res: pg.QueryResult | null = null;
    if (phoneHash) {
      if (umbrellaNumber !== undefined) {
        res = await this.pool.query(
          `SELECT * FROM closed_comanda_receipts
           WHERE kiosk_id = $1 AND umbrella_number = $2 AND phone_hash = $3
           ORDER BY finalized_at DESC LIMIT 1`,
          [kioskId, umbrellaNumber, phoneHash]
        );
      } else {
        res = await this.pool.query(
          `SELECT * FROM closed_comanda_receipts
           WHERE kiosk_id = $1 AND phone_hash = $2
           ORDER BY finalized_at DESC LIMIT 1`,
          [kioskId, phoneHash]
        );
      }
    } else if (comandaToken) {
      res = await this.pool.query(
        `SELECT * FROM closed_comanda_receipts
         WHERE kiosk_id = $1 AND comanda_token = $2
         ORDER BY finalized_at DESC LIMIT 1`,
        [kioskId, comandaToken]
      );
    } else if (deviceId && umbrellaNumber !== undefined) {
      res = await this.pool.query(
        `SELECT * FROM closed_comanda_receipts
         WHERE kiosk_id = $1 AND umbrella_number = $2 AND registered_device_id = $3
         ORDER BY finalized_at DESC LIMIT 1`,
        [kioskId, umbrellaNumber, deviceId]
      );
    }

    const row = res?.rows[0];
    if (!row) return null;

    let items: ClosedReceiptItem[] = [];
    try {
      items = typeof row.items_json === 'string' ? JSON.parse(row.items_json) : (row.items_json || []);
    } catch {
      items = [];
    }

    const entriesMap = await this.loadPaymentEntriesByReceiptIds([String(row.id)]);
    const paymentEntries = entriesMap.get(String(row.id)) ?? this.parsePaymentBreakdownJson(row.payment_breakdown_json);

    return {
      id: row.id,
      kioskId: row.kiosk_id,
      umbrellaNumber: Number(row.umbrella_number),
      customerName: row.customer_name || 'Cliente',
      customerPhone: row.customer_phone || undefined,
      phoneHash: row.phone_hash || undefined,
      registeredDeviceId: row.registered_device_id || undefined,
      comandaToken: row.comanda_token || undefined,
      subtotal: Number(row.subtotal),
      tipIncluded: Boolean(row.tip_included),
      tipAmount: Number(row.tip_amount),
      totalAmount: Number(row.total_amount),
      peopleCount: Number(row.people_count) || 1,
      amountPerPerson: Number(row.amount_per_person) || Number(row.total_amount),
      paymentMethod: (row.payment_method || 'card_100') as any,
      ...(paymentEntries ? { paymentEntries } : {}),
      posAmountReceived: row.pos_amount_received !== null && row.pos_amount_received !== undefined ? Number(row.pos_amount_received) : undefined,
      posDifference: row.pos_difference !== null && row.pos_difference !== undefined ? Number(row.pos_difference) : undefined,
      closedByAttendantId: row.closed_by_attendant_id || undefined,
      closedByAttendantName: row.closed_by_attendant_name || undefined,
      finalizedAt: Number(row.finalized_at),
      items,
      status: 'cobrado_concluido',
      successMessage: 'Pagamento efetuado com sucesso!',
      thankYouMessage: 'Obrigado pela preferência! Esperamos você de volta em breve na praia.',
      isReadOnly: true,
      createdAt: Number(row.created_at),
    };
  }

  public async saveClosedReceipt(receipt: Omit<ClosedComandaReceipt, 'createdAt'>): Promise<ClosedComandaReceipt> {
    const now = Date.now();
    const validEntries = Array.isArray(receipt.paymentEntries)
      ? receipt.paymentEntries.filter(
          (e) => e && isValidPosPaymentModality(e.modality) && typeof e.amount === 'number' && Number.isFinite(e.amount) && e.amount > 0
        )
      : [];
    const breakdownJson = validEntries.length > 0 ? JSON.stringify(validEntries) : null;

    await this.runInTransaction(async (client) => {
      await client.query(
        `INSERT INTO closed_comanda_receipts (
          id, kiosk_id, umbrella_number, customer_name, customer_phone, phone_hash,
          registered_device_id, comanda_token, subtotal, tip_included, tip_amount,
          total_amount, people_count, amount_per_person, payment_method,
          payment_breakdown_json, pos_amount_received, pos_difference, closed_by_attendant_id,
          closed_by_attendant_name, closed_by_device_id, finalized_at,
          items_json, bill_closing_json, created_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11,
          $12, $13, $14, $15,
          $16, $17, $18, $19,
          $20, $21, $22,
          $23, $24, $25
        )`,
        [
          receipt.id,
          receipt.kioskId,
          receipt.umbrellaNumber,
          receipt.customerName,
          receipt.customerPhone || null,
          receipt.phoneHash || null,
          receipt.registeredDeviceId || null,
          receipt.comandaToken || null,
          Number(receipt.subtotal).toFixed(2),
          receipt.tipIncluded ? 1 : 0,
          Number(receipt.tipAmount).toFixed(2),
          Number(receipt.totalAmount).toFixed(2),
          receipt.peopleCount,
          Number(receipt.amountPerPerson).toFixed(2),
          receipt.paymentMethod,
          breakdownJson,
          receipt.posAmountReceived !== undefined && receipt.posAmountReceived !== null ? Number(receipt.posAmountReceived).toFixed(2) : null,
          receipt.posDifference !== undefined && receipt.posDifference !== null ? Number(receipt.posDifference).toFixed(2) : null,
          receipt.closedByAttendantId || null,
          receipt.closedByAttendantName || null,
          null,
          receipt.finalizedAt,
          JSON.stringify(receipt.items),
          null,
          now,
        ]
      );

      for (let idx = 0; idx < validEntries.length; idx++) {
        const entry = validEntries[idx];
        await client.query(
          `INSERT INTO comanda_payment_entries (
            id, receipt_id, daily_closing_id, kiosk_id, umbrella_number,
            payment_method, amount, amount_cents, entry_order, created_at
          ) VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8, $9)`,
          [
            `cpe_${now}_${receipt.umbrellaNumber}_${idx}_${crypto.randomUUID().slice(0, 8)}`,
            receipt.id,
            receipt.kioskId,
            receipt.umbrellaNumber,
            entry.modality,
            Number(entry.amount).toFixed(2),
            toCents(entry.amount),
            idx,
            now,
          ]
        );
      }
    });

    return { ...receipt, ...(validEntries.length > 0 ? { paymentEntries: validEntries } : {}), createdAt: now };
  }

  public async releaseUmbrella(params: { kioskId: string; umbrellaNumber: number }): Promise<UmbrellaSession> {
    const { kioskId, umbrellaNumber } = params;

    return this.runInTransaction(async (client) => {
      // 1. Identificar se o guarda-sol existe
      const umbrellaRes = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2 FOR UPDATE',
        [kioskId, umbrellaNumber]
      );
      if (umbrellaRes.rows.length === 0) {
        throw new Error('Guarda-sol não encontrado.');
      }

      const umbrellaRow = umbrellaRes.rows[0];

      // 2. Se já estiver Livre, retorna o estado de forma idempotente
      if (umbrellaRow.status === 'Livre') {
        return this.mapRowToUmbrella(umbrellaRow);
      }

      // 3. Verificar pedidos pendentes em preparo ou aguardando aceite
      const pendingRes = await client.query(
        `SELECT COUNT(*) as count FROM orders
         WHERE kiosk_id = $1 AND umbrella_number = $2
           AND status IN ('Aguardando Aceite', 'Aceite · Preparando', 'Pronto para entrega', 'Pronto para Entrega')`,
        [kioskId, umbrellaNumber]
      );
      if (Number(pendingRes.rows[0]?.count || 0) > 0) {
        throw new Error('Não é possível liberar o guarda-sol: existem pedidos pendentes em preparo ou aguardando aceite.');
      }

      // 4. Verificar consumo entregue não pago ou solicitação de fechamento em andamento
      const deliveredRes = await client.query(
        `SELECT COUNT(*) as count FROM orders
         WHERE kiosk_id = $1 AND umbrella_number = $2
           AND status = 'Entregue no Guarda-Sol'`,
        [kioskId, umbrellaNumber]
      );
      const hasDeliveredConsumption = Number(deliveredRes.rows[0]?.count || 0) > 0;

      let billClosingObj: any = null;
      if (umbrellaRow.bill_closing) {
        try {
          billClosingObj = typeof umbrellaRow.bill_closing === 'string'
            ? JSON.parse(umbrellaRow.bill_closing)
            : umbrellaRow.bill_closing;
        } catch {
          billClosingObj = null;
        }
      }

      const isBillPaid =
        billClosingObj &&
        billClosingObj.status === 'cobrado_concluido' &&
        toCents(Number(billClosingObj.posDifference || 0)) <= 0;
      const isBillInClosingProgress = billClosingObj && (billClosingObj.status === 'solicitado' || billClosingObj.status === 'aceito_em_deslocamento');

      if (isBillInClosingProgress) {
        throw new Error('Não é possível liberar o guarda-sol: existe uma solicitação de fechamento de conta em andamento.');
      }

      if (hasDeliveredConsumption && !isBillPaid) {
        throw new Error('Não é possível liberar o guarda-sol: existe consumo entregue pendente de pagamento. Utilize "Conferir Conta" para realizar a cobrança.');
      }

      // 5. Altera status para Livre e limpa integralmente dados pessoais, sessão e provas (LGPD)
      const now = Date.now();
      await client.query(
        `UPDATE umbrellas 
         SET status = 'Livre',
             customer_name = NULL,
             customer_phone = NULL,
             phone_hash = NULL,
             customer_cpf_hash = NULL,
             security_code = NULL,
             registered_device_id = NULL,
             registered_device_label = NULL,
             card_brand = NULL,
             card_last4 = '',
             card_token = NULL,
             card_token_verified = 0,
             location_enabled = 0,
             coordinates = NULL,
             people_count = 2,
             limit_mode = 'per_person',
             spending_limit = 150,
             check_in_time = NULL,
             customer_phone_verified = 0,
             customer_phone_proof = NULL,
             customer_email = NULL,
             customer_email_verified = 0,
             customer_email_proof = NULL,
             bill_closing = NULL,
             active_sale_id = NULL,
             last_delivery_pin_hash = NULL,
             updated_at = $1
         WHERE kiosk_id = $2 AND umbrella_number = $3`,
        [now, kioskId, umbrellaNumber]
      );

      await client.query(
        `UPDATE orders
         SET status = 'Arquivado',
             delivery_pin_code = NULL,
             delivery_pin_hash = NULL,
             failed_delivery_pin_attempts = 0,
             delivery_pin_locked_until = 0,
             updated_at = $1
         WHERE kiosk_id = $2 AND umbrella_number = $3 AND status != 'Arquivado'`,
        [now, kioskId, umbrellaNumber]
      );

      await client.query(
        'DELETE FROM delivery_pin_attempts WHERE kiosk_id = $1 AND umbrella_number = $2',
        [kioskId, umbrellaNumber]
      );

      await client.query(
        `UPDATE attendant_calls
         SET status = 'cancelado',
             cancelled_at = $1
         WHERE kiosk_id = $2 AND umbrella_number = $3 AND status IN ('pendente', 'aceito')`,
        [now, kioskId, umbrellaNumber]
      );

      const freedRes = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2',
        [kioskId, umbrellaNumber]
      );

      return this.mapRowToUmbrella(freedRes.rows[0]);
    });
  }

  public async archivePastOrders(kioskId: string, umbrellaNumber: number): Promise<void> {
    await this.runInTransaction(async (client) => {
      await client.query(
        'DELETE FROM orders WHERE kiosk_id = $1 AND umbrella_number = $2',
        [kioskId, umbrellaNumber]
      );
      await client.query(
        'DELETE FROM delivery_pin_attempts WHERE kiosk_id = $1 AND umbrella_number = $2',
        [kioskId, umbrellaNumber]
      );
    });
  }

  public async requestZeroConsumptionClosing(params: RequestZeroConsumptionClosingParams): Promise<UmbrellaSession> {
    const {
      kioskId,
      umbrellaNumber,
      registeredDeviceId,
      origin,
      requestedByRole,
      requestedById,
      expectedActiveSaleId,
      expectedPhoneHash,
      clientIp,
    } = params;

    if (
      (origin !== undefined && origin !== 'cliente') ||
      (requestedByRole !== undefined && requestedByRole !== 'cliente')
    ) {
      await this.recordAuditLog({
        kioskId,
        action: 'unilateral_zero_closing_request_blocked',
        performedById: requestedById || String(requestedByRole || 'operador'),
        performedByRole: String(requestedByRole || origin || 'operador'),
        deviceId: registeredDeviceId,
        clientIp,
        details: JSON.stringify({
          umbrellaNumber,
          reason: 'operator_cannot_request_zero_closing',
          performedByRole: String(requestedByRole || origin || 'operador'),
        }),
      });
      throw new ClientClosingRequestRequiredError(
        'operator_forbidden',
        CLIENT_CLOSING_OPERATOR_REQUEST_BLOCKED_MESSAGE,
        403
      );
    }

    return this.runInTransaction(async (client) => {
      const umbrellaRes = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2 FOR UPDATE',
        [kioskId, umbrellaNumber]
      );
      if (umbrellaRes.rows.length === 0 || umbrellaRes.rows[0].status === 'Livre') {
        throw new Error('Não há comanda aberta para este guarda-sol.');
      }
      const umbrellaRow = umbrellaRes.rows[0];

      if (expectedActiveSaleId !== undefined && expectedActiveSaleId !== null) {
        if (String(umbrellaRow.active_sale_id || '') !== String(expectedActiveSaleId)) {
          throw new ClientClosingRequestRequiredError(
            'sale_mismatch',
            'A sessão da comanda não corresponde à comanda ativa deste guarda-sol.',
            409
          );
        }
      }

      if (expectedPhoneHash !== undefined && expectedPhoneHash !== null) {
        if (String(umbrellaRow.phone_hash || '') !== String(expectedPhoneHash)) {
          throw new ClientClosingRequestRequiredError(
            'phone_mismatch',
            'A sessão do cliente não corresponde ao titular desta comanda.',
            403
          );
        }
      }

      if (registeredDeviceId && umbrellaRow.registered_device_id && umbrellaRow.registered_device_id !== registeredDeviceId) {
        throw new Error('Acesso negado: a comanda pertence a outro aparelho/cliente.');
      }

      const validOrdersRes = await client.query(
        `SELECT COUNT(*) as count FROM orders
         WHERE kiosk_id = $1 AND umbrella_number = $2
           AND status IN ('Aguardando Aceite', 'Aceite · Preparando', 'Pronto para entrega', 'Pronto para Entrega', 'Entregue no Guarda-Sol')
           AND status != 'Arquivado'`,
        [kioskId, umbrellaNumber]
      );
      if (Number(validOrdersRes.rows[0]?.count || 0) > 0) {
        throw new Error('Não é possível encerrar sem consumo: existem pedidos ou consumo registrados nesta comanda. Solicite o fechamento normal da conta.');
      }

      if (umbrellaRow.bill_closing) {
        let existing: any = null;
        try {
          existing = typeof umbrellaRow.bill_closing === 'string'
            ? JSON.parse(umbrellaRow.bill_closing)
            : umbrellaRow.bill_closing;
        } catch {
          throw new ClosingLockedError('aceito_em_deslocamento', 'Estado de fechamento inválido ou bloqueado. Solicite apoio ao atendente.');
        }
        if (existing && isBillClosingLockedStatus(existing.status)) {
          throw new ClosingLockedError(
            existing.status,
            existing.status === 'aceito_em_deslocamento'
              ? 'Não é possível solicitar encerramento sem consumo: há um fechamento aceito com atendente a caminho.'
              : 'Esta comanda já foi encerrada definitivamente e não pode ser alterada ou reaberta.'
          );
        }
      }

      const now = Date.now();
      const requestId = `req_zclose_${crypto.randomUUID()}`;
      const resolvedPhoneHash = umbrellaRow.phone_hash || this.computePhoneHash(umbrellaRow.customer_phone) || null;
      const resolvedRequestedById =
        requestedById || resolvedPhoneHash || umbrellaRow.active_sale_id || `cliente_gs_${umbrellaNumber}`;

      const billClosing: BillClosingRequest = {
        requestId,
        origin: 'cliente',
        requestedByRole: 'cliente',
        requestedById: resolvedRequestedById,
        requestedAt: getBrazilTimeStr(now),
        requestedAtMs: now,
        kioskId,
        umbrellaNumber,
        activeSaleId: umbrellaRow.active_sale_id || null,
        phoneHash: resolvedPhoneHash,
        registeredDeviceId: umbrellaRow.registered_device_id || null,
        subtotal: 0,
        tipIncluded: false,
        tipAmount: 0,
        totalAmount: 0,
        peopleCount: 1,
        amountPerPerson: 0,
        paymentMethod: 'sem_consumo',
        closingType: 'sem_consumo',
        status: 'solicitado',
      };

      const updatedRes = await client.query(
        `UPDATE umbrellas 
         SET bill_closing = $1, updated_at = $2
         WHERE kiosk_id = $3 AND umbrella_number = $4
         RETURNING *`,
        [JSON.stringify(billClosing), now, kioskId, umbrellaNumber]
      );

      await this.recordAuditLogWithClient(client, {
        kioskId,
        deviceId: registeredDeviceId || umbrellaRow.registered_device_id || undefined,
        clientIp,
        action: 'zero_consumption_closing_requested',
        performedById: resolvedRequestedById,
        performedByRole: 'cliente',
        details: JSON.stringify({
          requestId,
          origin: 'cliente',
          requestedByRole: 'cliente',
          umbrellaNumber,
          activeSaleId: umbrellaRow.active_sale_id || null,
        }),
      });

      return this.mapRowToUmbrella(updatedRes.rows[0]);
    });
  }

  public async confirmZeroConsumptionClosing(params: ConfirmZeroConsumptionClosingParams): Promise<{ umbrella: UmbrellaSession; closingRecord: ZeroConsumptionClosingRecord }> {
    const { kioskId, umbrellaNumber, attendantId, attendantName, performedByRole, deviceId, clientIp, closingRequestId } = params;

    try {
      return await this.runInTransaction(async (client) => {
      const umbrellaRes = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2 FOR UPDATE',
        [kioskId, umbrellaNumber]
      );
      if (umbrellaRes.rows.length === 0) {
        throw new Error('Guarda-sol não encontrado.');
      }
      const umbrellaRow = umbrellaRes.rows[0];
      if (umbrellaRow.status === 'Livre') {
        throw new Error('O guarda-sol já está liberado.');
      }

      // Validação obrigatória e atômica da solicitação prévia sem consumo originada pelo cliente
      const closingCheck = validateClientBillClosingSnapshot({
        rawBillClosing: umbrellaRow.bill_closing,
        kioskId,
        umbrellaNumber,
        activeSaleId: umbrellaRow.active_sale_id,
        phoneHash: umbrellaRow.phone_hash,
        expectedClosingType: 'sem_consumo',
        expectedRequestId: closingRequestId,
      });
      if (!closingCheck.valid) {
        throw new ClientClosingRequestRequiredError(
          closingCheck.reason,
          closingCheck.message,
          closingCheck.statusCode
        );
      }
      const existingBill = closingCheck.closing;

      const validOrdersRes = await client.query(
        `SELECT COUNT(*) as count FROM orders
         WHERE kiosk_id = $1 AND umbrella_number = $2
           AND status IN ('Aguardando Aceite', 'Aceite · Preparando', 'Pronto para entrega', 'Pronto para Entrega', 'Entregue no Guarda-Sol')
           AND status != 'Arquivado'`,
        [kioskId, umbrellaNumber]
      );
      if (Number(validOrdersRes.rows[0]?.count || 0) > 0) {
        throw new Error('Não é possível confirmar encerramento sem consumo: foram registrados pedidos nesta comanda. Prossiga com o fechamento normal com pagamento.');
      }

      let resolvedName = attendantName;
      if (!resolvedName && attendantId) {
        const attRes = await client.query('SELECT name FROM attendant_members WHERE kiosk_id = $1 AND id = $2', [kioskId, attendantId]);
        resolvedName = attRes.rows[0]?.name || 'Atendente';
      }

      const now = Date.now();
      const phoneHash = umbrellaRow.phone_hash || this.computePhoneHash(umbrellaRow.customer_phone);
      const closingId = `zclose_${now}_${umbrellaNumber}`;
      const openedAt = Number(umbrellaRow.created_at || now);

      await client.query(
        `INSERT INTO zero_consumption_closings (
           id, kiosk_id, umbrella_number, active_sale_id, customer_name,
           customer_phone, phone_hash, registered_device_id, opened_at,
           closed_at, confirmed_by_attendant_id, confirmed_by_attendant_name,
           confirmed_by_device_id, closure_reason, total_amount, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         ON CONFLICT (id) DO NOTHING`,
        [
          closingId,
          kioskId,
          umbrellaNumber,
          umbrellaRow.active_sale_id || null,
          umbrellaRow.customer_name || 'Cliente',
          umbrellaRow.customer_phone || null,
          phoneHash,
          umbrellaRow.registered_device_id || null,
          openedAt,
          now,
          attendantId,
          resolvedName || 'Atendente',
          deviceId || null,
          'Encerrada sem consumo',
          0.0,
          now,
        ]
      );

      await this.recordAuditLogWithClient(client, {
        kioskId,
        attendantId,
        deviceId,
        clientIp,
        action: 'zero_consumption_closing_confirmed',
        performedById: attendantId,
        performedByRole: performedByRole || 'operador',
        details: JSON.stringify({
          requestId: existingBill.requestId,
          origin: existingBill.origin,
          performedByRole: performedByRole || 'operador',
          umbrellaNumber,
          confirmedByAttendantName: resolvedName || 'Atendente',
          reason: 'Encerrada sem consumo',
          totalAmount: 0,
        }),
      });

      await client.query(
        `UPDATE umbrellas 
         SET status = 'Livre',
             customer_name = NULL,
             customer_phone = NULL,
             phone_hash = NULL,
             customer_cpf_hash = NULL,
             security_code = NULL,
             registered_device_id = NULL,
             registered_device_label = NULL,
             card_brand = NULL,
             card_last4 = '',
             card_token = NULL,
             card_token_verified = 0,
             location_enabled = 0,
             coordinates = NULL,
             people_count = 2,
             limit_mode = 'per_person',
             spending_limit = 150,
             check_in_time = NULL,
             customer_phone_verified = 0,
             customer_phone_proof = NULL,
             customer_email = NULL,
             customer_email_verified = 0,
             customer_email_proof = NULL,
             bill_closing = NULL,
             active_sale_id = NULL,
             last_delivery_pin_hash = NULL,
             updated_at = $1
         WHERE kiosk_id = $2 AND umbrella_number = $3`,
        [now, kioskId, umbrellaNumber]
      );

      await client.query(
        `UPDATE orders
         SET status = 'Arquivado',
             delivery_pin_code = NULL,
             delivery_pin_hash = NULL,
             failed_delivery_pin_attempts = 0,
             delivery_pin_locked_until = 0,
             updated_at = $1
         WHERE kiosk_id = $2 AND umbrella_number = $3 AND status != 'Arquivado'`,
        [now, kioskId, umbrellaNumber]
      );

      await client.query(
        'DELETE FROM delivery_pin_attempts WHERE kiosk_id = $1 AND umbrella_number = $2',
        [kioskId, umbrellaNumber]
      );

      await client.query(
        `UPDATE attendant_calls
         SET status = 'cancelado',
             cancelled_at = $1
         WHERE kiosk_id = $2 AND umbrella_number = $3 AND status IN ('pendente', 'aceito')`,
        [now, kioskId, umbrellaNumber]
      );

      const closingRecord: ZeroConsumptionClosingRecord = {
        id: closingId,
        kioskId,
        umbrellaNumber,
        activeSaleId: umbrellaRow.active_sale_id || null,
        customerName: umbrellaRow.customer_name || 'Cliente',
        customerPhone: umbrellaRow.customer_phone || null,
        phoneHash,
        registeredDeviceId: umbrellaRow.registered_device_id || null,
        openedAt,
        closedAt: now,
        confirmedByAttendantId: attendantId,
        confirmedByAttendantName: resolvedName || 'Atendente',
        confirmedByDeviceId: deviceId || null,
        closureReason: 'Encerrada sem consumo',
        totalAmount: 0.0,
        createdAt: now,
      };

      const freedRes = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2',
        [kioskId, umbrellaNumber]
      );

      return { umbrella: this.mapRowToUmbrella(freedRes.rows[0]), closingRecord };
      });
    } catch (err: any) {
      if (err instanceof ClientClosingRequestRequiredError || err?.errorCode === 'CLIENT_CLOSING_REQUEST_REQUIRED') {
        await this.recordAuditLog({
          kioskId,
          attendantId: attendantId || null,
          action: 'unilateral_zero_closing_confirm_blocked',
          performedById: attendantId || undefined,
          performedByRole: performedByRole || undefined,
          deviceId: deviceId || undefined,
          clientIp: clientIp || undefined,
          details: JSON.stringify({
            umbrellaNumber,
            reason: err?.reason || 'missing_client_request',
            performedByRole: performedByRole || null,
            performedByName: attendantName || null,
          }),
        }).catch(() => undefined);
      }
      throw err;
    }
  }

  public async getZeroConsumptionClosing(params: {
    kioskId: string;
    umbrellaNumber?: number;
    phoneHash?: string;
  }): Promise<ZeroConsumptionClosingRecord | null> {
    const { kioskId, umbrellaNumber, phoneHash } = params;

    let res: any = null;
    if (phoneHash) {
      if (umbrellaNumber) {
        res = await this.pool.query(
          `SELECT * FROM zero_consumption_closings 
           WHERE kiosk_id = $1 AND umbrella_number = $2 AND phone_hash = $3
           ORDER BY closed_at DESC LIMIT 1`,
          [kioskId, umbrellaNumber, phoneHash]
        );
      } else {
        res = await this.pool.query(
          `SELECT * FROM zero_consumption_closings 
           WHERE kiosk_id = $1 AND phone_hash = $2
           ORDER BY closed_at DESC LIMIT 1`,
          [kioskId, phoneHash]
        );
      }
    } else if (umbrellaNumber) {
      res = await this.pool.query(
        `SELECT * FROM zero_consumption_closings 
         WHERE kiosk_id = $1 AND umbrella_number = $2
         ORDER BY closed_at DESC LIMIT 1`,
        [kioskId, umbrellaNumber]
      );
    }

    if (!res || res.rows.length === 0) return null;
    const row = res.rows[0];

    return {
      id: row.id,
      kioskId: row.kiosk_id,
      umbrellaNumber: Number(row.umbrella_number),
      activeSaleId: row.active_sale_id || null,
      customerName: row.customer_name || 'Cliente',
      customerPhone: row.customer_phone || null,
      phoneHash: row.phone_hash || null,
      registeredDeviceId: row.registered_device_id || null,
      openedAt: Number(row.opened_at),
      closedAt: Number(row.closed_at),
      confirmedByAttendantId: row.confirmed_by_attendant_id,
      confirmedByAttendantName: row.confirmed_by_attendant_name,
      confirmedByDeviceId: row.confirmed_by_device_id || null,
      closureReason: row.closure_reason || 'Encerrada sem consumo',
      totalAmount: Number(row.total_amount || 0),
      createdAt: Number(row.created_at),
    };
  }

  // =========================================================================
  // GESTÃO DE ATENDENTES, SESSÕES POR DISPOSITIVO, ATRIBUIÇÕES E AUDITORIA (PG)
  // =========================================================================

  public async getAttendants(kioskId: string): Promise<AttendantMemberRecord[]> {
    const res = await this.pool.query(
      `SELECT id, kiosk_id, name, role, status, current_device_id,
              failed_pin_attempts, locked_until, must_change_pin, created_at, updated_at
       FROM attendant_members
       WHERE kiosk_id = $1
       ORDER BY name ASC`,
      [kioskId]
    );
    return res.rows.map((r) => ({
      id: r.id,
      kioskId: r.kiosk_id,
      name: r.name,
      role: r.role as any,
      status: r.status as any,
      currentDeviceId: r.current_device_id || undefined,
      failedPinAttempts: Number(r.failed_pin_attempts),
      lockedUntil: Number(r.locked_until),
      mustChangePin: Number(r.must_change_pin || 0) === 1,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  public async getAttendant(kioskId: string, attendantId: string): Promise<AttendantMemberRecord | null> {
    const res = await this.pool.query(
      `SELECT id, kiosk_id, name, role, status, current_device_id,
              failed_pin_attempts, locked_until, must_change_pin, created_at, updated_at
       FROM attendant_members
       WHERE kiosk_id = $1 AND id = $2`,
      [kioskId, attendantId]
    );
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      kioskId: r.kiosk_id,
      name: r.name,
      role: r.role as any,
      status: r.status as any,
      currentDeviceId: r.current_device_id || undefined,
      failedPinAttempts: Number(r.failed_pin_attempts),
      lockedUntil: Number(r.locked_until),
      mustChangePin: Number(r.must_change_pin || 0) === 1,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  public async createAttendant(
    kioskId: string,
    params: {
      name: string;
      role: 'gerente' | 'supervisor' | 'atendente';
      pin: string;
      performedByOperatorId: string;
    }
  ): Promise<AttendantMemberRecord> {
    const cleanName = (params.name || '').trim();
    if (!cleanName || cleanName.length < 2) {
      throw new Error('Nome do atendente deve ter pelo menos 2 caracteres.');
    }
    const cleanPin = (params.pin || '').trim();
    if (!/^\d{4,6}$/.test(cleanPin)) {
      throw new Error('O PIN deve conter entre 4 e 6 dígitos numéricos.');
    }

    const id = `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const salt = crypto.randomBytes(16).toString('hex');
    const derivedKey = crypto.scryptSync(cleanPin, salt, 32);
    const pinHash = `${salt}:${derivedKey.toString('hex')}`;
    const now = Date.now();

    await this.pool.query(
      `INSERT INTO attendant_members (
        id, kiosk_id, name, pin_hash, role, status,
        failed_pin_attempts, locked_until, current_device_id,
        last_login_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, 'ativo', 0, 0, NULL, NULL, $6, $7)`,
      [id, kioskId, cleanName, pinHash, params.role, now, now]
    );

    await this.recordAuditLog({
      kioskId,
      attendantId: id,
      action: 'attendant_created',
      performedById: params.performedByOperatorId,
      details: JSON.stringify({ name: cleanName, role: params.role }),
    });

    return {
      id,
      kioskId,
      name: cleanName,
      role: params.role,
      status: 'ativo',
      failedPinAttempts: 0,
      lockedUntil: 0,
      createdAt: now,
      updatedAt: now,
    };
  }

  public async updateAttendantStatus(
    kioskId: string,
    attendantId: string,
    newStatus: 'ativo' | 'pausado' | 'desativado',
    performedByOperatorId: string,
    justification?: string
  ): Promise<AttendantMemberRecord> {
    return this.runInTransaction(async (client) => {
      const getRes = await client.query(
        'SELECT * FROM attendant_members WHERE kiosk_id = $1 AND id = $2 FOR UPDATE',
        [kioskId, attendantId]
      );
      if (getRes.rows.length === 0) {
        throw new Error('Atendente não encontrado.');
      }
      const att = getRes.rows[0];
      const now = Date.now();

      if (newStatus === 'desativado') {
        const findUmbrellas = await client.query(
          'SELECT umbrella_number FROM umbrella_assignments WHERE kiosk_id = $1 AND attendant_id = $2',
          [kioskId, attendantId]
        );

        for (const row of findUmbrellas.rows) {
          await client.query(
            `UPDATE umbrella_assignments 
             SET attendant_id = NULL, assigned_device_id = NULL, transfer_status = 'nenhum',
                 pending_target_attendant_id = NULL, pending_requested_by = NULL,
                 pending_requested_at = NULL, updated_at = $1
             WHERE kiosk_id = $2 AND umbrella_number = $3`,
            [now, kioskId, row.umbrella_number]
          );

          const histId = `hist_${now}_${row.umbrella_number}`;
          await client.query(
            `INSERT INTO umbrella_assignment_history (
               id, kiosk_id, umbrella_number, previous_attendant_id,
               previous_attendant_name, new_attendant_id, new_attendant_name,
               requested_by, confirmed_by, action_type, justification, timestamp
             ) VALUES ($1, $2, $3, $4, $5, NULL, NULL, $6, $7, 'desatribuicao_por_desativacao', $8, $9)`,
            [
              histId,
              kioskId,
              row.umbrella_number,
              att.id,
              att.name,
              performedByOperatorId,
              performedByOperatorId,
              justification || 'Desatribuição automática por desativação do colaborador',
              now,
            ]
          );
        }

        await client.query(
          `UPDATE attendant_device_sessions 
           SET revoked = 1, revoked_at = $1
           WHERE kiosk_id = $2 AND attendant_id = $3 AND revoked = 0`,
          [now, kioskId, attendantId]
        );
      }

      await client.query(
        `UPDATE attendant_members
         SET status = $1, updated_at = $2
         WHERE kiosk_id = $3 AND id = $4`,
        [newStatus, now, kioskId, attendantId]
      );

      await this.recordAuditLog({
        kioskId,
        attendantId,
        action: 'status_change',
        performedById: performedByOperatorId,
        details: JSON.stringify({ previousStatus: att.status, newStatus, justification }),
      });

      return {
        id: att.id,
        kioskId: att.kiosk_id,
        name: att.name,
        role: att.role,
        status: newStatus,
        currentDeviceId: att.current_device_id || undefined,
        failedPinAttempts: Number(att.failed_pin_attempts),
        lockedUntil: Number(att.locked_until),
        createdAt: Number(att.created_at),
        updatedAt: now,
      };
    });
  }

  public async resetAttendantPin(
    kioskId: string,
    attendantId: string,
    newPin: string,
    performedByOperatorId: string
  ): Promise<boolean> {
    const cleanPin = (newPin || '').trim();
    if (!/^\d{4,6}$/.test(cleanPin)) {
      throw new Error('O novo PIN deve conter entre 4 e 6 dígitos numéricos.');
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const derivedKey = crypto.scryptSync(cleanPin, salt, 32);
    const pinHash = `${salt}:${derivedKey.toString('hex')}`;
    const now = Date.now();

    return this.runInTransaction(async (client) => {
      const res = await client.query(
        `UPDATE attendant_members
         SET pin_hash = $1, failed_pin_attempts = 0, locked_until = 0, updated_at = $2
         WHERE kiosk_id = $3 AND id = $4`,
        [pinHash, now, kioskId, attendantId]
      );
      if (res.rowCount === 0) return false;

      await client.query(
        `UPDATE attendant_device_sessions
         SET revoked = 1, revoked_at = $1
         WHERE kiosk_id = $2 AND attendant_id = $3 AND revoked = 0`,
        [now, kioskId, attendantId]
      );

      await this.recordAuditLog({
        kioskId,
        attendantId,
        action: 'pin_reset',
        performedById: performedByOperatorId,
        details: 'PIN redefinido pelo gestor/supervisor com revogação de sessões',
      });

      return true;
    });
  }

  public async unlockAttendantAccount(
    kioskId: string,
    attendantId: string,
    performedByOperatorId: string
  ): Promise<boolean> {
    const now = Date.now();
    const res = await this.pool.query(
      `UPDATE attendant_members
       SET failed_pin_attempts = 0, locked_until = 0, updated_at = $1
       WHERE kiosk_id = $2 AND id = $3`,
      [now, kioskId, attendantId]
    );
    if (res.rowCount === 0) return false;

    await this.recordAuditLog({
      kioskId,
      attendantId,
      action: 'account_unlocked',
      performedById: performedByOperatorId,
      details: 'Conta desbloqueada manualmente pelo gestor',
    });

    return true;
  }

  public async authenticateAttendantPin(params: {
    kioskId: string;
    attendantId: string;
    pin: string;
    deviceId: string;
    clientIp?: string;
  }): Promise<{
    success: boolean;
    reason?: string;
    locked?: boolean;
    attendant?: AttendantMemberRecord;
    sessionId?: string;
  }> {
    const now = Date.now();
    const compositeKey = `${params.kioskId}:${params.deviceId}:${params.clientIp || 'unknown'}`;

    const throttleRes = await this.pool.query(
      'SELECT * FROM device_pin_throttling WHERE composite_key = $1',
      [compositeKey]
    );
    const throttleRow = throttleRes.rows[0];
    if (throttleRow && Number(throttleRow.locked_until) > now) {
      return {
        success: false,
        locked: true,
        reason: 'Dispositivo bloqueado temporariamente por tentativas repetidas. Aguarde 15 minutos.',
      };
    }

    const attRes = await this.pool.query(
      'SELECT * FROM attendant_members WHERE kiosk_id = $1 AND id = $2',
      [params.kioskId, params.attendantId]
    );
    const att = attRes.rows[0];

    if (!att) {
      const throttleExpired =
        throttleRow && Number(throttleRow.locked_until || 0) > 0 && Number(throttleRow.locked_until || 0) <= now;
      const curFailed = throttleRow && !throttleExpired ? Number(throttleRow.failed_attempts) + 1 : 1;
      const lockUntil = curFailed >= 10 ? now + 15 * 60 * 1000 : 0;
      await this.pool.query(
        `INSERT INTO device_pin_throttling (composite_key, failed_attempts, locked_until, last_attempt_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT(composite_key) DO UPDATE SET
           failed_attempts = EXCLUDED.failed_attempts,
           locked_until = EXCLUDED.locked_until,
           last_attempt_at = EXCLUDED.last_attempt_at`,
        [compositeKey, curFailed, lockUntil, now]
      );

      await this.recordAuditLog({
        kioskId: params.kioskId,
        attendantId: null,
        action: 'pin_login_failed_unknown_user',
        deviceId: params.deviceId,
        clientIp: params.clientIp,
        details: 'Tentativa de login com identificador de atendente inexistente',
      });

      return { success: false, reason: 'Atendente não encontrado.' };
    }

    if (att.status !== 'ativo') {
      return {
        success: false,
        reason: `Atendente com status "${att.status}". Acesso restrito ao atendimento.`,
      };
    }

    const kioskPinRes = await this.pool.query(
      'SELECT status, billing_status FROM kiosks WHERE id = $1',
      [params.kioskId]
    );
    const kioskPinRow = kioskPinRes.rows[0];
    if (kioskPinRow && kioskPinRow.status === 'suspenso') {
      const isDelinquency = kioskPinRow.billing_status === 'suspenso_inadimplencia';
      if (!isDelinquency || att.role !== 'gerente') {
        return {
          success: false,
          reason: isDelinquency
            ? 'Operação bloqueada: quiosque suspenso por inadimplência. Apenas proprietário ou gerente podem acessar o modo financeiro.'
            : 'Operação bloqueada: o quiosque está temporariamente suspenso pela administração.',
        };
      }
    }

    if (Number(att.locked_until) > now) {
      return {
        success: false,
        locked: true,
        reason: 'Conta bloqueada temporariamente após 5 tentativas incorretas. Solicite o desbloqueio ao gestor.',
      };
    }

    let pinMatch = false;
    try {
      const [salt, key] = String(att.pin_hash).split(':');
      if (salt && key) {
        const keyBuffer = Buffer.from(key, 'hex');
        const derivedKey = crypto.scryptSync(params.pin, salt, keyBuffer.length);
        pinMatch = crypto.timingSafeEqual(keyBuffer, derivedKey);
      }
    } catch {
      pinMatch = false;
    }

    if (!pinMatch) {
      const attExpired =
        Number(att.locked_until || 0) > 0 && Number(att.locked_until || 0) <= now;
      const baseAttempts = attExpired ? 0 : Number(att.failed_pin_attempts || 0);
      const newAttempts = baseAttempts + 1;
      const isLockedNow = newAttempts >= 5;
      const lockUntil = isLockedNow ? now + 15 * 60 * 1000 : 0;

      await this.pool.query(
        `UPDATE attendant_members
         SET failed_pin_attempts = $1, locked_until = $2, updated_at = $3
         WHERE kiosk_id = $4 AND id = $5`,
        [newAttempts, lockUntil, now, params.kioskId, att.id]
      );

      const throttleExpired =
        throttleRow && Number(throttleRow.locked_until || 0) > 0 && Number(throttleRow.locked_until || 0) <= now;
      const curFailed = throttleRow && !throttleExpired ? Number(throttleRow.failed_attempts) + 1 : 1;
      const devLockUntil = curFailed >= 10 ? now + 15 * 60 * 1000 : 0;
      await this.pool.query(
        `INSERT INTO device_pin_throttling (composite_key, failed_attempts, locked_until, last_attempt_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT(composite_key) DO UPDATE SET
           failed_attempts = EXCLUDED.failed_attempts,
           locked_until = EXCLUDED.locked_until,
           last_attempt_at = EXCLUDED.last_attempt_at`,
        [compositeKey, curFailed, devLockUntil, now]
      );

      return {
        success: false,
        locked: isLockedNow,
        reason: isLockedNow
          ? 'Conta bloqueada após 5 tentativas de PIN incorretas. Procure o gestor.'
          : 'PIN incorreto.',
      };
    }

    return this.runInTransaction(async (client) => {
      await client.query(
        `UPDATE attendant_members
         SET failed_pin_attempts = 0, locked_until = 0, current_device_id = $1,
             last_login_at = $2, updated_at = $3
         WHERE kiosk_id = $4 AND id = $5`,
        [params.deviceId, now, now, params.kioskId, att.id]
      );

      await client.query('DELETE FROM device_pin_throttling WHERE composite_key = $1', [compositeKey]);

      await client.query(
        `UPDATE attendant_device_sessions
         SET revoked = 1, revoked_at = $1
         WHERE kiosk_id = $2 AND device_id = $3 AND revoked = 0`,
        [now, params.kioskId, params.deviceId]
      );

      const sessionId = `sess_${Date.now()}_${crypto.randomBytes(16).toString('hex')}`;
      await client.query(
        `INSERT INTO attendant_device_sessions (
           session_id, kiosk_id, attendant_id, device_id,
           created_at, last_active_at, revoked, revoked_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 0, NULL)`,
        [sessionId, params.kioskId, att.id, params.deviceId, now, now]
      );

      await this.recordAuditLog({
        kioskId: params.kioskId,
        attendantId: att.id,
        action: 'pin_login_success',
        deviceId: params.deviceId,
        clientIp: params.clientIp,
        details: `Login autorizado com sucesso no dispositivo ${params.deviceId}`,
      });

      const memberRecord: AttendantMemberRecord = {
        id: att.id,
        kioskId: att.kiosk_id,
        name: att.name,
        role: att.role,
        status: att.status,
        currentDeviceId: params.deviceId,
        failedPinAttempts: 0,
        lockedUntil: 0,
        mustChangePin: Number(att.must_change_pin) === 1,
        createdAt: Number(att.created_at),
        updatedAt: now,
      };

      return {
        success: true,
        attendant: memberRecord,
        sessionId,
      };
    });
  }

  public async authenticateKioskPin(params: {
    kioskId: string;
    pin: string;
    deviceId: string;
    clientIp?: string;
  }): Promise<{
    success: boolean;
    reason?: string;
    locked?: boolean;
    attendant?: AttendantMemberRecord;
    sessionId?: string;
  }> {
    const now = Date.now();
    const compositeKey = `${params.kioskId}:${params.deviceId}:${params.clientIp || 'unknown'}`;

    const throttleRes = await this.pool.query(
      'SELECT * FROM device_pin_throttling WHERE composite_key = $1',
      [compositeKey]
    );
    const throttleRow = throttleRes.rows[0];
    if (throttleRow && Number(throttleRow.locked_until) > now) {
      return {
        success: false,
        locked: true,
        reason: 'Dispositivo bloqueado temporariamente por tentativas repetidas. Aguarde 15 minutos.',
      };
    }

    const attRes = await this.pool.query(
      'SELECT * FROM attendant_members WHERE kiosk_id = $1 ORDER BY created_at ASC',
      [params.kioskId]
    );
    const attendants = attRes.rows;

    if (!attendants || attendants.length === 0) {
      return {
        success: false,
        reason: 'Nenhum operador ou atendente cadastrado para este quiosque.',
      };
    }

    let activeMatch: any = null;
    let inactiveMatch: any = null;

    for (const att of attendants) {
      let pinMatch = false;
      try {
        pinMatch = verifyPin(params.pin, String(att.pin_hash));
      } catch {
        pinMatch = false;
      }
      if (pinMatch) {
        if (att.status === 'ativo') {
          activeMatch = att;
          break;
        } else if (!inactiveMatch) {
          inactiveMatch = att;
        }
      }
    }

    if (!activeMatch && inactiveMatch) {
      await this.recordAuditLog({
        kioskId: params.kioskId,
        attendantId: inactiveMatch.id,
        action: 'pin_login_rejected_inactive',
        deviceId: params.deviceId,
        clientIp: params.clientIp,
        details: `Tentativa de login de atendente com status "${inactiveMatch.status}"`,
      });
      return {
        success: false,
        reason: `Atendente com status "${inactiveMatch.status}". Acesso restrito ao atendimento.`,
      };
    }

    if (!activeMatch) {
      const baseAttempts =
        throttleRow && Number(throttleRow.locked_until) > 0 && Number(throttleRow.locked_until) <= now
          ? 0
          : throttleRow
          ? Number(throttleRow.failed_attempts || 0)
          : 0;
      const curFailed = baseAttempts + 1;
      const isDevLockedNow = curFailed >= 10;
      const devLockUntil = isDevLockedNow ? now + 15 * 60 * 1000 : 0;

      await this.pool.query(
        `INSERT INTO device_pin_throttling (composite_key, failed_attempts, locked_until, last_attempt_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT(composite_key) DO UPDATE SET
           failed_attempts = EXCLUDED.failed_attempts,
           locked_until = EXCLUDED.locked_until,
           last_attempt_at = EXCLUDED.last_attempt_at`,
        [compositeKey, curFailed, devLockUntil, now]
      );

      await this.recordAuditLog({
        kioskId: params.kioskId,
        attendantId: null,
        action: isDevLockedNow ? 'device_locked_pin_attempts' : 'pin_login_failed',
        deviceId: params.deviceId,
        clientIp: params.clientIp,
        details: `Tentativa sem atendente especificado com PIN inválido (${curFailed}/10)`,
      });

      return {
        success: false,
        locked: isDevLockedNow,
        reason: isDevLockedNow
          ? 'Dispositivo bloqueado temporariamente após 10 tentativas incorretas de PIN. Aguarde 15 minutos.'
          : 'PIN incorreto para este quiosque.',
      };
    }

    if (Number(activeMatch.locked_until) > now) {
      return {
        success: false,
        locked: true,
        reason: 'Conta bloqueada temporariamente após 5 tentativas incorretas. Solicite o desbloqueio ao gestor.',
      };
    }

    const kioskPinRes = await this.pool.query(
      'SELECT status, billing_status FROM kiosks WHERE id = $1',
      [params.kioskId]
    );
    const kioskPinRow = kioskPinRes.rows[0];
    if (kioskPinRow && kioskPinRow.status === 'suspenso') {
      const isDelinquency = kioskPinRow.billing_status === 'suspenso_inadimplencia';
      if (!isDelinquency || activeMatch.role !== 'gerente') {
        return {
          success: false,
          reason: isDelinquency
            ? 'Operação bloqueada: quiosque suspenso por inadimplência. Apenas proprietário ou gerente podem acessar o modo financeiro.'
            : 'Operação bloqueada: o quiosque está temporariamente suspenso pela administração.',
        };
      }
    }

    return this.runInTransaction(async (client) => {
      await client.query(
        `UPDATE attendant_members
         SET failed_pin_attempts = 0, locked_until = 0, current_device_id = $1,
             last_login_at = $2, updated_at = $3
         WHERE kiosk_id = $4 AND id = $5`,
        [params.deviceId, now, now, params.kioskId, activeMatch.id]
      );

      await client.query('DELETE FROM device_pin_throttling WHERE composite_key = $1', [compositeKey]);

      await client.query(
        `UPDATE attendant_device_sessions
         SET revoked = 1, revoked_at = $1
         WHERE kiosk_id = $2 AND device_id = $3 AND revoked = 0`,
        [now, params.kioskId, params.deviceId]
      );

      const sessionId = `sess_${Date.now()}_${crypto.randomBytes(16).toString('hex')}`;
      await client.query(
        `INSERT INTO attendant_device_sessions (
           session_id, kiosk_id, attendant_id, device_id,
           created_at, last_active_at, revoked, revoked_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 0, NULL)`,
        [sessionId, params.kioskId, activeMatch.id, params.deviceId, now, now]
      );

      await this.recordAuditLogWithClient(client, {
        kioskId: params.kioskId,
        attendantId: activeMatch.id,
        action: 'pin_login_success',
        deviceId: params.deviceId,
        clientIp: params.clientIp,
        details: `Login autorizado com sucesso no dispositivo ${params.deviceId}`,
      });

      const memberRecord: AttendantMemberRecord = {
        id: activeMatch.id,
        kioskId: activeMatch.kiosk_id,
        name: activeMatch.name,
        role: activeMatch.role,
        status: activeMatch.status,
        currentDeviceId: params.deviceId,
        failedPinAttempts: 0,
        lockedUntil: 0,
        mustChangePin: Number(activeMatch.must_change_pin) === 1,
        createdAt: Number(activeMatch.created_at),
        updatedAt: now,
      };

      return {
        success: true,
        attendant: memberRecord,
        sessionId,
      };
    });
  }

  public async isDeviceSessionActive(sessionId: string): Promise<boolean> {
    if (!sessionId) return false;
    const res = await this.pool.query(
      `SELECT s.revoked, m.status
       FROM attendant_device_sessions s
       JOIN attendant_members m ON s.kiosk_id = m.kiosk_id AND s.attendant_id = m.id
       WHERE s.session_id = $1`,
      [sessionId]
    );
    if (res.rows.length === 0) return false;
    const row = res.rows[0];
    return Number(row.revoked) === 0 && row.status === 'ativo';
  }

  public async revokeDeviceSession(sessionId: string, performedByOperatorId?: string): Promise<boolean> {
    if (!sessionId) return false;
    const now = Date.now();
    const res = await this.pool.query(
      `UPDATE attendant_device_sessions
       SET revoked = 1, revoked_at = $1
       WHERE session_id = $2 AND revoked = 0`,
      [now, sessionId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async getUmbrellaAssignments(kioskId: string): Promise<Record<number, UmbrellaAssignmentRecord>> {
    const res = await this.pool.query(
      `SELECT 
         a.*,
         m.name as attendant_name,
         target_m.name as pending_target_attendant_name
       FROM umbrella_assignments a
       LEFT JOIN attendant_members m 
         ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
       LEFT JOIN attendant_members target_m 
         ON a.kiosk_id = target_m.kiosk_id AND a.pending_target_attendant_id = target_m.id
       WHERE a.kiosk_id = $1`,
      [kioskId]
    );
    const result: Record<number, UmbrellaAssignmentRecord> = {};
    for (const r of res.rows) {
      result[Number(r.umbrella_number)] = {
        kioskId: r.kiosk_id,
        umbrellaNumber: Number(r.umbrella_number),
        attendantId: r.attendant_id || null,
        attendantName: r.attendant_name || null,
        assignedByOperatorId: r.assigned_by_operator_id || null,
        assignedAt: r.assigned_at ? Number(r.assigned_at) : null,
        transferStatus: r.transfer_status as any,
        pendingTargetAttendantId: r.pending_target_attendant_id || null,
        pendingTargetAttendantName: r.pending_target_attendant_name || null,
        pendingRequestedAt: r.pending_requested_at ? Number(r.pending_requested_at) : null,
      };
    }
    return result;
  }

  public async assignUmbrellaAtomic(params: {
    kioskId: string;
    umbrellaNumber: number;
    newAttendantId: string | null;
    performedByOperatorId: string;
    performedByName: string;
    justification?: string;
  }): Promise<void> {
    return this.runInTransaction(async (client) => {
      const now = Date.now();
      const currentRes = await client.query(
        `SELECT a.attendant_id, m.name as attendant_name
         FROM umbrella_assignments a
         LEFT JOIN attendant_members m ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
         WHERE a.kiosk_id = $1 AND a.umbrella_number = $2`,
        [params.kioskId, params.umbrellaNumber]
      );
      const current = currentRes.rows[0];
      const prevId = current ? current.attendant_id : null;
      const prevName = current ? current.attendant_name : null;

      let newAttName: string | null = null;
      if (params.newAttendantId) {
        const attRes = await client.query('SELECT name, status FROM attendant_members WHERE kiosk_id = $1 AND id = $2', [
          params.kioskId,
          params.newAttendantId,
        ]);
        const attRow = attRes.rows[0];
        if (!attRow) throw new Error('Atendente não encontrado.');
        if (attRow.status !== 'ativo') throw new Error('Não é possível atribuir a um atendente inativo ou pausado.');
        newAttName = attRow.name;
      }

      await client.query(
        `INSERT INTO umbrella_assignments (
           kiosk_id, umbrella_number, attendant_id, assigned_device_id,
           assigned_by_operator_id, assigned_at, transfer_status,
           pending_target_attendant_id, pending_requested_by, pending_requested_at,
           updated_at
         ) VALUES ($1, $2, $3, NULL, $4, $5, 'nenhum', NULL, NULL, NULL, $6)
         ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET
           attendant_id = EXCLUDED.attendant_id,
           assigned_by_operator_id = EXCLUDED.assigned_by_operator_id,
           assigned_at = EXCLUDED.assigned_at,
           transfer_status = 'nenhum',
           pending_target_attendant_id = NULL,
           pending_requested_by = NULL,
           pending_requested_at = NULL,
           updated_at = EXCLUDED.updated_at`,
        [params.kioskId, params.umbrellaNumber, params.newAttendantId, params.performedByOperatorId, now, now]
      );

      const histId = `hist_${now}_${params.umbrellaNumber}`;
      await client.query(
        `INSERT INTO umbrella_assignment_history (
           id, kiosk_id, umbrella_number, previous_attendant_id,
           previous_attendant_name, new_attendant_id, new_attendant_name,
           requested_by, confirmed_by, action_type, justification, timestamp
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          histId,
          params.kioskId,
          params.umbrellaNumber,
          prevId,
          prevName,
          params.newAttendantId,
          newAttName,
          params.performedByName,
          params.performedByName,
          params.newAttendantId ? 'atribuicao_inicial' : 'desatribuicao_manual',
          params.justification || null,
          now,
        ]
      );

      await this.recordAuditLog({
        kioskId: params.kioskId,
        attendantId: params.newAttendantId,
        action: 'umbrella_assigned',
        performedById: params.performedByOperatorId,
        details: JSON.stringify({
          umbrellaNumber: params.umbrellaNumber,
          previousAttendantId: prevId,
          newAttendantId: params.newAttendantId,
          justification: params.justification,
        }),
      });
    });
  }

  public async requestUmbrellaTransferAtomic(params: {
    kioskId: string;
    umbrellaNumber: number;
    targetAttendantId: string;
    requestedByOperatorId: string;
    requestedByName: string;
  }): Promise<void> {
    return this.runInTransaction(async (client) => {
      const currentRes = await client.query(
        `SELECT a.attendant_id, m.name as attendant_name
         FROM umbrella_assignments a
         LEFT JOIN attendant_members m ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
         WHERE a.kiosk_id = $1 AND a.umbrella_number = $2`,
        [params.kioskId, params.umbrellaNumber]
      );
      const current = currentRes.rows[0];
      if (!current || !current.attendant_id) {
        throw new Error('Este guarda-sol não possui atendente responsável para transferir.');
      }

      if (current.attendant_id === params.targetAttendantId) {
        throw new Error('O guarda-sol já está atribuído a este atendente.');
      }

      const targetRes = await client.query('SELECT name, status FROM attendant_members WHERE kiosk_id = $1 AND id = $2', [
        params.kioskId,
        params.targetAttendantId,
      ]);
      const target = targetRes.rows[0];
      if (!target || target.status !== 'ativo') {
        throw new Error('Atendente destinatário inválido ou inativo.');
      }

      const now = Date.now();
      await client.query(
        `UPDATE umbrella_assignments
         SET transfer_status = 'solicitado',
             pending_target_attendant_id = $1,
             pending_requested_by = $2,
             pending_requested_at = $3,
             updated_at = $4
         WHERE kiosk_id = $5 AND umbrella_number = $6`,
        [params.targetAttendantId, params.requestedByOperatorId, now, now, params.kioskId, params.umbrellaNumber]
      );

      const histId = `hist_${now}_${params.umbrellaNumber}`;
      await client.query(
        `INSERT INTO umbrella_assignment_history (
           id, kiosk_id, umbrella_number, previous_attendant_id,
           previous_attendant_name, new_attendant_id, new_attendant_name,
           requested_by, confirmed_by, action_type, justification, timestamp
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, 'transferencia_solicitada', NULL, $9)`,
        [
          histId,
          params.kioskId,
          params.umbrellaNumber,
          current.attendant_id,
          current.attendant_name,
          params.targetAttendantId,
          target.name,
          params.requestedByName,
          now,
        ]
      );
    });
  }

  public async confirmUmbrellaTransferAtomic(params: {
    kioskId: string;
    umbrellaNumber: number;
    accepted: boolean;
    confirmedByOperatorId: string;
    confirmedByName: string;
  }): Promise<void> {
    return this.runInTransaction(async (client) => {
      const currentRes = await client.query(
        `SELECT a.*, m.name as current_name, t.name as target_name
         FROM umbrella_assignments a
         LEFT JOIN attendant_members m ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
         LEFT JOIN attendant_members t ON a.kiosk_id = t.kiosk_id AND a.pending_target_attendant_id = t.id
         WHERE a.kiosk_id = $1 AND a.umbrella_number = $2`,
        [params.kioskId, params.umbrellaNumber]
      );
      const row = currentRes.rows[0];
      if (!row || row.transfer_status !== 'solicitado' || !row.pending_target_attendant_id) {
        throw new Error('Não há transferência pendente para este guarda-sol.');
      }

      const now = Date.now();
      const histId = `hist_${now}_${params.umbrellaNumber}`;

      if (params.accepted) {
        await client.query(
          `UPDATE umbrella_assignments
           SET attendant_id = pending_target_attendant_id,
               assigned_at = $1,
               transfer_status = 'nenhum',
               pending_target_attendant_id = NULL,
               pending_requested_by = NULL,
               pending_requested_at = NULL,
               updated_at = $2
           WHERE kiosk_id = $3 AND umbrella_number = $4`,
          [now, now, params.kioskId, params.umbrellaNumber]
        );

        await client.query(
          `INSERT INTO umbrella_assignment_history (
             id, kiosk_id, umbrella_number, previous_attendant_id,
             previous_attendant_name, new_attendant_id, new_attendant_name,
             requested_by, confirmed_by, action_type, justification, timestamp
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'transferencia_confirmada', 'Transferência aceita pelo atendente destinatário', $10)`,
          [
            histId,
            params.kioskId,
            params.umbrellaNumber,
            row.attendant_id,
            row.current_name,
            row.pending_target_attendant_id,
            row.target_name,
            row.pending_requested_by || 'Operador',
            params.confirmedByName,
            now,
          ]
        );
      } else {
        await client.query(
          `UPDATE umbrella_assignments
           SET transfer_status = 'nenhum',
               pending_target_attendant_id = NULL,
               pending_requested_by = NULL,
               pending_requested_at = NULL,
               updated_at = $1
           WHERE kiosk_id = $2 AND umbrella_number = $3`,
          [now, params.kioskId, params.umbrellaNumber]
        );

        await client.query(
          `INSERT INTO umbrella_assignment_history (
             id, kiosk_id, umbrella_number, previous_attendant_id,
             previous_attendant_name, new_attendant_id, new_attendant_name,
             requested_by, confirmed_by, action_type, justification, timestamp
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'transferencia_recusada', 'Transferência recusada pelo atendente destinatário', $10)`,
          [
            histId,
            params.kioskId,
            params.umbrellaNumber,
            row.attendant_id,
            row.current_name,
            row.pending_target_attendant_id,
            row.target_name,
            row.pending_requested_by || 'Operador',
            params.confirmedByName,
            now,
          ]
        );
      }
    });
  }

  public async directUmbrellaTransferAtomic(params: {
    kioskId: string;
    umbrellaNumber: number;
    newAttendantId: string;
    performedByOperatorId: string;
    performedByName: string;
    justification: string;
  }): Promise<void> {
    const cleanJust = (params.justification || '').trim();
    if (cleanJust.length < 5) {
      throw new Error('A transferência gerencial direta exige justificativa obrigatória com no mínimo 5 caracteres.');
    }

    return this.runInTransaction(async (client) => {
      const currentRes = await client.query(
        `SELECT a.attendant_id, m.name as current_name
         FROM umbrella_assignments a
         LEFT JOIN attendant_members m ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
         WHERE a.kiosk_id = $1 AND a.umbrella_number = $2`,
        [params.kioskId, params.umbrellaNumber]
      );
      const current = currentRes.rows[0];

      const targetRes = await client.query('SELECT name, status FROM attendant_members WHERE kiosk_id = $1 AND id = $2', [
        params.kioskId,
        params.newAttendantId,
      ]);
      const target = targetRes.rows[0];
      if (!target || target.status !== 'ativo') {
        throw new Error('Atendente destinatário inválido ou inativo.');
      }

      const now = Date.now();
      await client.query(
        `INSERT INTO umbrella_assignments (
           kiosk_id, umbrella_number, attendant_id, assigned_device_id,
           assigned_by_operator_id, assigned_at, transfer_status,
           pending_target_attendant_id, pending_requested_by, pending_requested_at,
           updated_at
         ) VALUES ($1, $2, $3, NULL, $4, $5, 'nenhum', NULL, NULL, NULL, $6)
         ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET
           attendant_id = EXCLUDED.attendant_id,
           assigned_by_operator_id = EXCLUDED.assigned_by_operator_id,
           assigned_at = EXCLUDED.assigned_at,
           transfer_status = 'nenhum',
           pending_target_attendant_id = NULL,
           pending_requested_by = NULL,
           pending_requested_at = NULL,
           updated_at = EXCLUDED.updated_at`,
        [params.kioskId, params.umbrellaNumber, params.newAttendantId, params.performedByOperatorId, now, now]
      );

      const histId = `hist_${now}_${params.umbrellaNumber}`;
      await client.query(
        `INSERT INTO umbrella_assignment_history (
           id, kiosk_id, umbrella_number, previous_attendant_id,
           previous_attendant_name, new_attendant_id, new_attendant_name,
           requested_by, confirmed_by, action_type, justification, timestamp
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'transferencia_direta_gerencial', $10, $11)`,
        [
          histId,
          params.kioskId,
          params.umbrellaNumber,
          current ? current.attendant_id : null,
          current ? current.current_name : null,
          params.newAttendantId,
          target.name,
          params.performedByName,
          params.performedByName,
          cleanJust,
          now,
        ]
      );
    });
  }

  public async getUmbrellaAssignmentHistory(kioskId: string, umbrellaNumber?: number): Promise<any[]> {
    if (umbrellaNumber !== undefined && umbrellaNumber > 0) {
      const res = await this.pool.query(
        `SELECT * FROM umbrella_assignment_history
         WHERE kiosk_id = $1 AND umbrella_number = $2
         ORDER BY timestamp DESC`,
        [kioskId, umbrellaNumber]
      );
      return res.rows;
    }
    const res = await this.pool.query(
      `SELECT * FROM umbrella_assignment_history
       WHERE kiosk_id = $1
       ORDER BY timestamp DESC
       LIMIT 200`,
      [kioskId]
    );
    return res.rows;
  }

  private async recordAuditLogWithClient(
    queryable: pg.Pool | pg.PoolClient,
    params: {
      kioskId: string;
      attendantId?: string | null;
      action: string;
      performedById?: string;
      performedByRole?: string;
      deviceId?: string;
      clientIp?: string;
      details?: string;
    }
  ): Promise<void> {
    try {
      const id = `audit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const now = Date.now();
      const sanitizedDetails = sanitizeAuditValue(params.details);
      await queryable.query(
        `INSERT INTO attendant_audit_log (
           id, kiosk_id, attendant_id, operator_id, action,
           device_id, ip_address, details, timestamp
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id,
          params.kioskId,
          params.attendantId || null,
          params.performedById || null,
          params.action,
          params.deviceId || null,
          params.clientIp || null,
          sanitizedDetails,
          now,
        ]
      );
    } catch {
      // Ignora erro não-bloqueante
    }
  }

  public async recordAuditLog(params: {
    kioskId: string;
    attendantId?: string | null;
    action: string;
    performedById?: string;
    performedByRole?: string;
    deviceId?: string;
    clientIp?: string;
    details?: string;
  }): Promise<void> {
    await this.recordAuditLogWithClient(this.pool, params);
  }

  public async getAuditLogs(kioskId: string, limit = 100): Promise<any[]> {
    const res = await this.pool.query(
      `SELECT * FROM attendant_audit_log
       WHERE kiosk_id = $1
       ORDER BY timestamp DESC
       LIMIT $2`,
      [kioskId, limit]
    );
    return res.rows;
  }

  public async updateAttendant(
    kioskId: string,
    attendantId: string,
    updates: UpdateAttendantParams,
    performedByOperatorId: string
  ): Promise<AttendantMemberRecord> {
    const res = await this.pool.query(
      `SELECT * FROM attendant_members WHERE kiosk_id = $1 AND id = $2`,
      [kioskId, attendantId]
    );
    const att = res.rows[0];
    if (!att) throw new Error('Colaborador não encontrado.');

    const updatedName = updates.name !== undefined ? updates.name.trim() : att.name;
    const updatedRole = updates.role !== undefined ? updates.role : att.role;
    const updatedStatus = updates.status !== undefined ? updates.status : att.status;

    await this.pool.query(
      `UPDATE attendant_members SET name = $1, role = $2, status = $3, updated_at = $4 WHERE kiosk_id = $5 AND id = $6`,
      [updatedName, updatedRole, updatedStatus, Date.now(), kioskId, attendantId]
    );

    return {
      id: att.id,
      kioskId: att.kiosk_id,
      name: updatedName,
      role: updatedRole,
      status: updatedStatus,
      failedPinAttempts: Number(att.failed_pin_attempts || 0),
      lockedUntil: Number(att.locked_until || 0),
      mustChangePin: Number(att.must_change_pin || 0) === 1,
      createdAt: Number(att.created_at),
      updatedAt: Date.now(),
    };
  }

  public async deleteAttendant(
    kioskId: string,
    attendantId: string,
    performedByOperatorId: string
  ): Promise<boolean> {
    const res = await this.pool.query(
      `DELETE FROM attendant_members WHERE kiosk_id = $1 AND id = $2`,
      [kioskId, attendantId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async validateManagerPinAction(kioskId: string, pin: string): Promise<ManagerAuthValidationResult> {
    const cleanKioskId = (kioskId || '').trim();
    const cleanPin = String(pin || '').trim();
    const now = Date.now();

    return this.runInTransaction(async (client) => {
      const kioskRes = await client.query('SELECT id, name FROM kiosks WHERE id = $1 AND deleted_at IS NULL', [cleanKioskId]);
      if (kioskRes.rows.length === 0) {
        return { success: false, errorMessage: `Quiosque "${cleanKioskId}" não encontrado.` };
      }

      const lockoutRes = await client.query(
        'SELECT * FROM manager_auth_lockout WHERE kiosk_id = $1 FOR UPDATE',
        [cleanKioskId]
      );
      let lockout = lockoutRes.rows[0];

      if (lockout) {
        const lockedUntil = Number(lockout.locked_until || 0);
        if (lockedUntil > now) {
          const remainingSeconds = Math.ceil((lockedUntil - now) / 1000);
          const remainingMinutes = Math.ceil(remainingSeconds / 60);
          return {
            success: false,
            locked: true,
            lockedRemainingSeconds: remainingSeconds,
            errorMessage: `Acesso temporariamente bloqueado por excesso de tentativas. Tente novamente em ${remainingMinutes} minuto(s) (${remainingSeconds}s restantes).`,
          };
        }
        if (lockedUntil > 0 && lockedUntil <= now) {
          await client.query(
            'UPDATE manager_auth_lockout SET failed_attempts = 0, locked_until = 0, last_attempt_at = $1 WHERE kiosk_id = $2',
            [now, cleanKioskId]
          );
          lockout = { ...lockout, failed_attempts: 0, locked_until: 0 };
        }
      }

      if (!cleanPin) {
        return { success: false, errorMessage: 'PIN do gerente é obrigatório para confirmar esta operação.' };
      }

      const mgrsRes = await client.query(
        `SELECT * FROM attendant_members
         WHERE kiosk_id = $1 AND role IN ('proprietario', 'gerente') AND status = 'ativo'`,
        [cleanKioskId]
      );
      const managers = mgrsRes.rows;

      if (!managers || managers.length === 0) {
        return {
          success: false,
          errorMessage: 'Nenhum gerente ou proprietário ativo configurado para este quiosque.',
        };
      }

      let matchedManager: any = null;
      for (const mgr of managers) {
        if (mgr.pin_hash && verifyPin(cleanPin, mgr.pin_hash)) {
          matchedManager = mgr;
          break;
        }
      }

      if (matchedManager) {
        if (Number(matchedManager.must_change_pin) === 1) {
          return {
            success: false,
            mustChangePin: true,
            errorMessage: 'Troca obrigatória do PIN do gestor pendente. Altere o PIN inicial no primeiro acesso antes de executar operações.',
          };
        }

        await client.query(
          `INSERT INTO manager_auth_lockout (kiosk_id, failed_attempts, locked_until, last_attempt_at)
           VALUES ($1, 0, 0, $2)
           ON CONFLICT (kiosk_id) DO UPDATE SET
             failed_attempts = 0,
             locked_until = 0,
             last_attempt_at = EXCLUDED.last_attempt_at`,
          [cleanKioskId, now]
        );

        await this.recordAuditLogWithClient(client, {
          kioskId: cleanKioskId,
          attendantId: matchedManager.id,
          action: 'manager_pin_verified',
          performedById: matchedManager.id,
          performedByRole: matchedManager.role,
          details: 'Autorização por PIN do gerente concedida com sucesso',
        });

        return {
          success: true,
          managerName: matchedManager.name,
        };
      }

      const currentFailed = lockout ? Number(lockout.failed_attempts || 0) : 0;
      const newFailed = currentFailed + 1;
      let lockUntil = 0;
      let locked = false;
      let remainingSeconds = 0;
      let errorMessage = 'PIN incorreto.';

      if (newFailed === 1) {
        errorMessage = 'PIN incorreto.';
      } else if (newFailed === 2) {
        errorMessage = 'PIN incorreto. Resta 1 tentativa antes do bloqueio.';
      } else if (newFailed >= 3) {
        locked = true;
        lockUntil = now + 5 * 60 * 1000;
        remainingSeconds = 300;
        errorMessage = 'PIN incorreto. Limite de tentativas excedido. Acesso bloqueado por 5 minutos.';
      }

      await client.query(
        `INSERT INTO manager_auth_lockout (kiosk_id, failed_attempts, locked_until, last_attempt_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (kiosk_id) DO UPDATE SET
           failed_attempts = EXCLUDED.failed_attempts,
           locked_until = EXCLUDED.locked_until,
           last_attempt_at = EXCLUDED.last_attempt_at`,
        [cleanKioskId, newFailed, lockUntil, now]
      );

      await this.recordAuditLogWithClient(client, {
        kioskId: cleanKioskId,
        attendantId: null,
        action: locked ? 'manager_pin_locked' : 'manager_pin_failed',
        details: locked
          ? `Bloqueio de autorização do gerente acionado por 5 minutos após ${newFailed} tentativas consecutivas`
          : `Tentativa ${newFailed}/3 de autorização do gerente com PIN incorreto`,
      });

      return {
        success: false,
        locked,
        lockedRemainingSeconds: locked ? remainingSeconds : 0,
        remainingAttempts: Math.max(0, 3 - newFailed),
        errorMessage,
      };
    });
  }

  public async getManagerLockoutStatus(kioskId: string): Promise<{ locked: boolean; isLocked?: boolean; lockedRemainingSeconds: number; failedAttempts: number }> {
    const cleanKioskId = (kioskId || '').trim();
    const now = Date.now();
    const res = await this.pool.query('SELECT * FROM manager_auth_lockout WHERE kiosk_id = $1', [cleanKioskId]);
    const row = res.rows[0];
    if (!row) return { locked: false, isLocked: false, lockedRemainingSeconds: 0, failedAttempts: 0 };

    const lockedUntil = Number(row.locked_until || 0);
    if (lockedUntil > now) {
      const remainingSeconds = Math.ceil((lockedUntil - now) / 1000);
      return {
        locked: true,
        isLocked: true,
        lockedRemainingSeconds: remainingSeconds,
        failedAttempts: Number(row.failed_attempts || 0),
      };
    }

    if (lockedUntil > 0 && lockedUntil <= now) {
      await this.pool.query(
        'UPDATE manager_auth_lockout SET failed_attempts = 0, locked_until = 0 WHERE kiosk_id = $1',
        [cleanKioskId]
      );
      return { locked: false, isLocked: false, lockedRemainingSeconds: 0, failedAttempts: 0 };
    }

    return {
      locked: false,
      isLocked: false,
      lockedRemainingSeconds: 0,
      failedAttempts: Number(row.failed_attempts || 0),
    };
  }

  public async changeAttendantPin(params: ChangeAttendantPinParams): Promise<{ success: boolean; errorMessage?: string; locked?: boolean }> {
    const cleanKioskId = (params.kioskId || '').trim();
    const cleanAttendantId = (params.attendantId || '').trim();
    const cleanCurrentPin = String(params.currentPin || '').trim();
    const cleanNewPin = String(params.newPin || '').trim();
    const now = Date.now();

    if (!cleanKioskId || !cleanAttendantId || !cleanCurrentPin || !cleanNewPin) {
      return { success: false, errorMessage: 'Parâmetros obrigatórios ausentes para alteração de PIN.' };
    }

    if (!params.requestingAttendantId || params.requestingAttendantId.trim() !== cleanAttendantId) {
      return { success: false, errorMessage: 'Acesso negado: não é permitido alterar o PIN de outro atendente.' };
    }

    return this.runInTransaction(async (client) => {
      const attRes = await client.query(
        'SELECT * FROM attendant_members WHERE kiosk_id = $1 AND id = $2 FOR UPDATE',
        [cleanKioskId, cleanAttendantId]
      );
      const attendant = attRes.rows[0];
      if (!attendant) {
        return { success: false, errorMessage: 'Atendente não encontrado para este quiosque.' };
      }

      const lockedUntil = Number(attendant.locked_until || 0);
      if (lockedUntil > now) {
        const remainingSeconds = Math.ceil((lockedUntil - now) / 1000);
        const remainingMinutes = Math.ceil(remainingSeconds / 60);
        return {
          success: false,
          locked: true,
          errorMessage: `Acesso do atendente temporariamente bloqueado por excesso de tentativas incorretas. Tente novamente em ${remainingMinutes} minuto(s) (${remainingSeconds}s restantes).`,
        };
      }

      const isPinValid = attendant.pin_hash && verifyPin(cleanCurrentPin, attendant.pin_hash);
      if (!isPinValid) {
        const currentFailed =
          lockedUntil > 0 && lockedUntil <= now
            ? 0
            : Number(attendant.failed_pin_attempts || 0);
        const newFailed = currentFailed + 1;
        const isLockedNow = newFailed >= 3;
        const newLockUntil = isLockedNow ? now + 5 * 60 * 1000 : 0;

        await client.query(
          `UPDATE attendant_members
           SET failed_pin_attempts = $1, locked_until = $2, updated_at = $3
           WHERE kiosk_id = $4 AND id = $5`,
          [newFailed, newLockUntil, now, cleanKioskId, cleanAttendantId]
        );

        if (isLockedNow) {
          return {
            success: false,
            locked: true,
            errorMessage: 'PIN atual incorreto. Limite de 3 tentativas excedido. Acesso bloqueado temporariamente por 5 minutos.',
          };
        }

        const remainingAttempts = 3 - newFailed;
        return {
          success: false,
          errorMessage: `PIN atual incorreto. Restam ${remainingAttempts} tentativa(s) antes do bloqueio por 5 minutos.`,
        };
      }

      if (!/^\d{4,6}$/.test(cleanNewPin)) {
        return { success: false, errorMessage: 'O novo PIN deve conter entre 4 e 6 dígitos numéricos.' };
      }

      if (cleanCurrentPin === cleanNewPin) {
        return { success: false, errorMessage: 'O novo PIN não pode ser idêntico ao PIN atual/inicial.' };
      }

      const newPinHash = hashPin(cleanNewPin);
      await client.query(
        `UPDATE attendant_members
         SET pin_hash = $1, must_change_pin = 0, failed_pin_attempts = 0, locked_until = 0, updated_at = $2
         WHERE kiosk_id = $3 AND id = $4`,
        [newPinHash, now, cleanKioskId, cleanAttendantId]
      );

      await this.recordAuditLogWithClient(client, {
        kioskId: cleanKioskId,
        attendantId: cleanAttendantId,
        action: 'attendant_pin_changed',
        performedById: cleanAttendantId,
        performedByRole: attendant.role,
        details: 'PIN do atendente alterado com sucesso com confirmação de segurança',
      });

      return { success: true };
    });
  }

  public async getAuthorizedDevices(kioskId: string): Promise<AuthorizedDeviceRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM kiosk_authorized_devices WHERE kiosk_id = $1 ORDER BY is_manager_device DESC, created_at ASC`,
      [kioskId]
    );
    return res.rows.map((row: any) => ({
      id: row.id,
      kioskId: row.kiosk_id,
      deviceId: row.device_id,
      deviceLabel: row.device_label,
      attendantId: row.attendant_id || null,
      attendantName: row.attendant_name,
      isManagerDevice: Boolean(row.is_manager_device),
      status: row.status,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      lastUsedAt: row.last_used_at ? Number(row.last_used_at) : null,
      createdByOperatorId: row.created_by_operator_id,
    }));
  }

  public async getAuthorizedDevice(kioskId: string, deviceId: string): Promise<AuthorizedDeviceRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM kiosk_authorized_devices WHERE kiosk_id = $1 AND device_id = $2`,
      [kioskId, deviceId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      kioskId: row.kiosk_id,
      deviceId: row.device_id,
      deviceLabel: row.device_label,
      attendantId: row.attendant_id || null,
      attendantName: row.attendant_name,
      isManagerDevice: Boolean(row.is_manager_device),
      status: row.status,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      lastUsedAt: row.last_used_at ? Number(row.last_used_at) : null,
      createdByOperatorId: row.created_by_operator_id,
    };
  }

  public async isDeviceAuthorized(kioskId: string, deviceId: string): Promise<boolean> {
    const res = await this.pool.query(
      `SELECT status FROM kiosk_authorized_devices WHERE kiosk_id = $1 AND device_id = $2`,
      [kioskId, deviceId]
    );
    const row = res.rows[0];
    return Boolean(row && row.status === 'ativo');
  }

  private async registerAuthorizedDeviceWithClient(
    client: pg.PoolClient,
    params: RegisterDeviceParams
  ): Promise<AuthorizedDeviceRecord> {
    const now = Date.now();
    const isManager = Boolean(params.isManagerDevice);
    const recordId = `dev_${now}_${Math.random().toString(36).slice(2, 8)}`;

    if (isManager) {
      await client.query(
        `UPDATE kiosk_authorized_devices SET is_manager_device = false, updated_at = $1 WHERE kiosk_id = $2 AND is_manager_device = true`,
        [now, params.kioskId]
      );
    }

    await client.query(
      `INSERT INTO kiosk_authorized_devices (
         id, kiosk_id, device_id, device_label, attendant_id, attendant_name,
         is_manager_device, status, created_at, updated_at, last_used_at, created_by_operator_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'ativo', $8, $9, $10, $11)
       ON CONFLICT(kiosk_id, device_id) DO UPDATE SET
         device_label = EXCLUDED.device_label,
         attendant_id = EXCLUDED.attendant_id,
         attendant_name = EXCLUDED.attendant_name,
         is_manager_device = EXCLUDED.is_manager_device,
         status = 'ativo',
         updated_at = EXCLUDED.updated_at`,
      [
        recordId,
        params.kioskId,
        params.deviceId,
        params.deviceLabel,
        params.attendantId || null,
        params.attendantName,
        isManager,
        now,
        now,
        now,
        params.createdByOperatorId,
      ]
    );

    const devRes = await client.query(
      `SELECT * FROM kiosk_authorized_devices WHERE kiosk_id = $1 AND device_id = $2`,
      [params.kioskId, params.deviceId]
    );
    const row = devRes.rows[0];
    return {
      id: row.id,
      kioskId: row.kiosk_id,
      deviceId: row.device_id,
      deviceLabel: row.device_label,
      attendantId: row.attendant_id || null,
      attendantName: row.attendant_name,
      isManagerDevice: Boolean(row.is_manager_device),
      status: row.status,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      lastUsedAt: row.last_used_at ? Number(row.last_used_at) : null,
      createdByOperatorId: row.created_by_operator_id,
    };
  }

  public async registerAuthorizedDeviceAtomic(params: RegisterDeviceParams): Promise<AuthorizedDeviceRecord> {
    return this.runInTransaction(async (client) => this.registerAuthorizedDeviceWithClient(client, params));
  }

  public async setManagerDeviceAtomic(kioskId: string, deviceId: string, performedByOperatorId: string): Promise<AuthorizedDeviceRecord> {
    const now = Date.now();
    return this.runInTransaction(async (client) => {
      await client.query(
        `UPDATE kiosk_authorized_devices SET is_manager_device = false, updated_at = $1 WHERE kiosk_id = $2 AND is_manager_device = true`,
        [now, kioskId]
      );
      await client.query(
        `UPDATE kiosk_authorized_devices SET is_manager_device = true, updated_at = $1 WHERE kiosk_id = $2 AND device_id = $3`,
        [now, kioskId, deviceId]
      );
      const devRes = await client.query(
        `SELECT * FROM kiosk_authorized_devices WHERE kiosk_id = $1 AND device_id = $2`,
        [kioskId, deviceId]
      );
      const row = devRes.rows[0];
      if (!row) throw new Error('Aparelho não encontrado.');
      return {
        id: row.id,
        kioskId: row.kiosk_id,
        deviceId: row.device_id,
        deviceLabel: row.device_label,
        attendantId: row.attendant_id || null,
        attendantName: row.attendant_name,
        isManagerDevice: Boolean(row.is_manager_device),
        status: row.status,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
        lastUsedAt: row.last_used_at ? Number(row.last_used_at) : null,
        createdByOperatorId: row.created_by_operator_id,
      };
    });
  }

  public async updateDeviceStatusAtomic(
    kioskId: string,
    deviceId: string,
    newStatus: 'ativo' | 'desativado',
    performedByOperatorId: string
  ): Promise<AuthorizedDeviceRecord> {
    const now = Date.now();
    await this.pool.query(
      `UPDATE kiosk_authorized_devices SET status = $1, updated_at = $2 WHERE kiosk_id = $3 AND device_id = $4`,
      [newStatus, now, kioskId, deviceId]
    );
    const dev = await this.getAuthorizedDevice(kioskId, deviceId);
    if (!dev) throw new Error('Aparelho não encontrado.');
    return dev;
  }

  public async removeAuthorizedDeviceAtomic(kioskId: string, deviceId: string, performedByOperatorId: string): Promise<boolean> {
    const res = await this.pool.query(
      `DELETE FROM kiosk_authorized_devices WHERE kiosk_id = $1 AND device_id = $2`,
      [kioskId, deviceId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async createPairingTicketAtomic(params: {
    kioskId: string;
    attendantId?: string | null;
    attendantName?: string | null;
    isManagerDevice?: boolean;
    deviceLabel?: string | null;
    ttlMinutes?: number;
    createdByOperatorId: string;
  }): Promise<PairingTicketRecord> {
    const ttlMs = (params.ttlMinutes && params.ttlMinutes > 0 ? params.ttlMinutes : 10) * 60 * 1000;
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const ticketCode = `${PAIRING_CODE_PREFIX}-${crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, PAIRING_CODE_SUFFIX_LENGTH)}`;

    await this.pool.query(
      `INSERT INTO device_pairing_tickets (
         ticket_code, kiosk_id, attendant_id, attendant_name,
         is_manager_device, device_label, expires_at, used_at,
         used_by_device_id, created_at, created_by_operator_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NULL, $8, $9)`,
      [
        ticketCode,
        params.kioskId,
        params.attendantId || null,
        params.attendantName || null,
        Boolean(params.isManagerDevice),
        params.deviceLabel || null,
        expiresAt,
        now,
        params.createdByOperatorId,
      ]
    );

    return {
      ticketCode,
      kioskId: params.kioskId,
      attendantId: params.attendantId || null,
      attendantName: params.attendantName || null,
      isManagerDevice: Boolean(params.isManagerDevice),
      deviceLabel: params.deviceLabel || null,
      expiresAt,
      usedAt: null,
      usedByDeviceId: null,
      createdAt: now,
      createdByOperatorId: params.createdByOperatorId,
    };
  }

  private async checkSlidingWindowRateLimit(
    key: string,
    maxRequests: number,
    windowMs: number,
    now: number
  ): Promise<{ allowed: boolean; remaining: number; retryAfterSeconds: number }> {
    return this.runInTransaction(async (client) => {
      const selRes = await client.query(
        'SELECT failed_attempts, last_attempt_at FROM device_pin_throttling WHERE composite_key = $1 FOR UPDATE',
        [key]
      );
      const row = selRes.rows[0];

      if (!row || now - Number(row.last_attempt_at || 0) > windowMs) {
        await client.query(
          `INSERT INTO device_pin_throttling (composite_key, failed_attempts, locked_until, last_attempt_at)
           VALUES ($1, 1, 0, $2)
           ON CONFLICT(composite_key) DO UPDATE SET
             failed_attempts = 1,
             locked_until = 0,
             last_attempt_at = EXCLUDED.last_attempt_at`,
          [key, now]
        );
        return {
          allowed: true,
          remaining: Math.max(0, maxRequests - 1),
          retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)),
        };
      }

      const count = Number(row.failed_attempts || 0);
      const retryAfterSeconds = Math.max(1, Math.ceil((Number(row.last_attempt_at) + windowMs - now) / 1000));
      if (count >= maxRequests) {
        return { allowed: false, remaining: 0, retryAfterSeconds };
      }

      const newCount = count + 1;
      await client.query('UPDATE device_pin_throttling SET failed_attempts = $1 WHERE composite_key = $2', [newCount, key]);
      return {
        allowed: true,
        remaining: Math.max(0, maxRequests - newCount),
        retryAfterSeconds,
      };
    });
  }

  public async checkRateLimit(
    key: string,
    maxRequests: number,
    windowSeconds: number
  ): Promise<{ isAllowed: boolean; remaining: number; resetInSeconds: number }> {
    const result = await this.checkSlidingWindowRateLimit(
      key,
      maxRequests,
      Math.max(1, windowSeconds) * 1000,
      Date.now()
    );
    return {
      isAllowed: result.allowed,
      remaining: result.remaining,
      resetInSeconds: result.retryAfterSeconds,
    };
  }

  public async redeemPairingTicketAtomic(params: {
    kioskId: string;
    ticketCode: string;
    deviceId: string;
    deviceLabel?: string;
    clientIp?: string;
  }): Promise<{
    success: boolean;
    device?: AuthorizedDeviceRecord;
    reason?: string;
    locked?: boolean;
    rateLimited?: boolean;
    retryAfterSeconds?: number;
  }> {
    const cleanCode = normalizePairingCode(String(params.ticketCode || ''));
    const cleanDeviceId = String(params.deviceId || '').trim();
    const cleanIp = String(params.clientIp || 'unknown').trim() || 'unknown';

    if (!cleanCode || !cleanDeviceId) {
      return { success: false, reason: 'Código de pareamento e identificador do dispositivo são obrigatórios.' };
    }

    const now = Date.now();
    const rlKioskKey = `pairing_rl:${params.kioskId}:${cleanIp}`;
    const rlIpKey = `pairing_rl_ip:${cleanIp}`;
    const failIpKey = `pairing_fail:${params.kioskId}:ip:${cleanIp}`;
    const failDevKey = `pairing_fail:${params.kioskId}:dev:${cleanDeviceId}`;

    const rlKiosk = await this.checkSlidingWindowRateLimit(rlKioskKey, 15, 60 * 1000, now);
    if (!rlKiosk.allowed) {
      return {
        success: false,
        rateLimited: true,
        retryAfterSeconds: rlKiosk.retryAfterSeconds,
        reason: `Muitas requisições de pareamento. Aguarde ${rlKiosk.retryAfterSeconds}s e tente novamente.`,
      };
    }

    const rlIp = await this.checkSlidingWindowRateLimit(rlIpKey, 30, 60 * 1000, now);
    if (!rlIp.allowed) {
      return {
        success: false,
        rateLimited: true,
        retryAfterSeconds: rlIp.retryAfterSeconds,
        reason: `Limite de requisições excedido para este endereço. Aguarde ${rlIp.retryAfterSeconds}s.`,
      };
    }

    for (const k of [failIpKey, failDevKey]) {
      const lockRes = await this.pool.query(
        'SELECT locked_until FROM device_pin_throttling WHERE composite_key = $1',
        [k]
      );
      const lockRow = lockRes.rows[0];
      if (lockRow && Number(lockRow.locked_until || 0) > now) {
        const retryAfterSeconds = Math.max(1, Math.ceil((Number(lockRow.locked_until) - now) / 1000));
        return {
          success: false,
          locked: true,
          retryAfterSeconds,
          reason: 'Muitas tentativas inválidas de pareamento. Acesso temporariamente bloqueado por 15 minutos.',
        };
      }
    }

    return this.runInTransaction(async (client) => {
      const recordPairingFailure = async (failureReason: string) => {
        let lockedNow = false;
        for (const k of [failIpKey, failDevKey]) {
          const rowRes = await client.query(
            'SELECT failed_attempts, locked_until FROM device_pin_throttling WHERE composite_key = $1 FOR UPDATE',
            [k]
          );
          const row = rowRes.rows[0];
          const baseAttempts =
            row && Number(row.locked_until || 0) > 0 && Number(row.locked_until || 0) <= now
              ? 0
              : Number(row?.failed_attempts || 0);
          const nextAttempts = baseAttempts + 1;
          const shouldLock = nextAttempts >= 5;
          if (shouldLock) lockedNow = true;
          const lockUntil = shouldLock ? now + 15 * 60 * 1000 : 0;

          await client.query(
            `INSERT INTO device_pin_throttling (composite_key, failed_attempts, locked_until, last_attempt_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT(composite_key) DO UPDATE SET
               failed_attempts = EXCLUDED.failed_attempts,
               locked_until = EXCLUDED.locked_until,
               last_attempt_at = EXCLUDED.last_attempt_at`,
            [k, nextAttempts, lockUntil, now]
          );
        }

        await this.recordAuditLogWithClient(client, {
          kioskId: params.kioskId,
          deviceId: cleanDeviceId,
          clientIp: cleanIp,
          action: lockedNow ? 'pairing_redeem_locked' : 'pairing_redeem_failed',
          details: failureReason,
        });

        return {
          success: false,
          locked: lockedNow,
          ...(lockedNow ? { retryAfterSeconds: 15 * 60 } : {}),
          reason: lockedNow
            ? 'Limite de tentativas de pareamento excedido. Acesso temporariamente bloqueado por 15 minutos.'
            : failureReason,
        };
      };

      const ticketRes = await client.query(
        `SELECT * FROM device_pairing_tickets WHERE kiosk_id = $1 AND ticket_code = $2 FOR UPDATE`,
        [params.kioskId, cleanCode]
      );
      const ticket = ticketRes.rows[0];
      if (!ticket) {
        return recordPairingFailure('Código de pareamento inválido ou não encontrado para este quiosque.');
      }
      if (ticket.used_at) {
        return recordPairingFailure('Este código de pareamento já foi utilizado.');
      }
      if (now > Number(ticket.expires_at)) {
        return recordPairingFailure('Código de pareamento expirado. Solicite um novo código ao responsável.');
      }

      await client.query('DELETE FROM device_pin_throttling WHERE composite_key IN ($1, $2)', [failIpKey, failDevKey]);

      await client.query(
        `UPDATE device_pairing_tickets SET used_at = $1, used_by_device_id = $2 WHERE ticket_code = $3`,
        [now, cleanDeviceId, cleanCode]
      );

      const registered = await this.registerAuthorizedDeviceWithClient(client, {
        kioskId: params.kioskId,
        deviceId: cleanDeviceId,
        deviceLabel: params.deviceLabel || ticket.device_label || 'Celular Atendente',
        attendantId: ticket.attendant_id,
        attendantName: ticket.attendant_name || 'Atendente',
        isManagerDevice: Boolean(ticket.is_manager_device),
        createdByOperatorId: ticket.created_by_operator_id,
      });

      await this.recordAuditLogWithClient(client, {
        kioskId: params.kioskId,
        attendantId: ticket.attendant_id || null,
        deviceId: cleanDeviceId,
        clientIp: cleanIp,
        action: 'device_paired_via_ticket',
        performedById: ticket.created_by_operator_id,
        details: JSON.stringify({
          deviceId: cleanDeviceId,
          deviceLabel: params.deviceLabel || ticket.device_label || 'Celular Atendente',
          isManagerDevice: Boolean(ticket.is_manager_device),
        }),
      });

      return { success: true, device: registered };
    });
  }

  public async createAdminActionTicket(params: {
    kioskId: string;
    operatorId: string;
    action: 'manage_devices' | 'transfer_manager' | 'update_notifications';
    ttlMinutes?: number;
  }): Promise<AdminActionTicketRecord> {
    const ttlMs = (params.ttlMinutes && params.ttlMinutes > 0 ? params.ttlMinutes : 5) * 60 * 1000;
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const ticketId = `act_${Math.random().toString(36).slice(2, 10)}${Date.now()}`;

    await this.pool.query(
      `INSERT INTO admin_action_tickets (
         ticket_id, kiosk_id, operator_id, action, expires_at, used_at, created_at
       ) VALUES ($1, $2, $3, $4, $5, NULL, $6)`,
      [ticketId, params.kioskId, params.operatorId, params.action, expiresAt, now]
    );

    return {
      ticketId,
      kioskId: params.kioskId,
      operatorId: params.operatorId,
      action: params.action,
      expiresAt,
      usedAt: null,
      createdAt: now,
    };
  }

  public async validateAndConsumeAdminActionTicket(
    ticketId: string,
    kioskId: string,
    expectedAction: 'manage_devices' | 'transfer_manager' | 'update_notifications'
  ): Promise<boolean> {
    const now = Date.now();
    const res = await this.pool.query(
      `UPDATE admin_action_tickets
       SET used_at = $1
       WHERE ticket_id = $2 AND kiosk_id = $3 AND action = $4 AND used_at IS NULL AND expires_at > $1
       RETURNING ticket_id`,
      [now, ticketId, kioskId, expectedAction]
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async getNotificationConfig(kioskId: string): Promise<{ notificationTarget: 'todos' | 'responsavel_apenas'; managerDeviceId: string | null }> {
    const kRes = await this.pool.query('SELECT notification_target FROM kiosks WHERE id = $1', [kioskId]);
    const target = kRes.rows[0]?.notification_target === 'responsavel_apenas' ? 'responsavel_apenas' : 'todos';

    const mRes = await this.pool.query(
      'SELECT device_id FROM kiosk_authorized_devices WHERE kiosk_id = $1 AND is_manager_device = true AND status = $2 LIMIT 1',
      [kioskId, 'ativo']
    );
    return {
      notificationTarget: target,
      managerDeviceId: mRes.rows[0]?.device_id || null,
    };
  }

  public async updateNotificationConfig(
    kioskId: string,
    notificationTarget: 'todos' | 'responsavel_apenas',
    performedByOperatorId: string
  ): Promise<{ notificationTarget: 'todos' | 'responsavel_apenas' }> {
    const validTarget = notificationTarget === 'responsavel_apenas' ? 'responsavel_apenas' : 'todos';
    await this.pool.query(
      'UPDATE kiosks SET notification_target = $1, updated_at = $2 WHERE id = $3',
      [validTarget, Date.now(), kioskId]
    );
    return { notificationTarget: validTarget };
  }

  private mapRowToAdmin(row: any): AdminUserRecord {
    return {
      id: String(row.id),
      email: String(row.email),
      name: String(row.name),
      role: row.role as PlatformAdminRole,
      active: Number(row.active) === 1,
      failedLoginAttempts: Number(row.failed_login_attempts || 0),
      lockedUntil: Number(row.locked_until || 0),
      tokenVersion: Number(row.token_version ?? 1),
      lastLoginAt: row.last_login_at ? Number(row.last_login_at) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private sanitizeAuditState(state: any): string | null {
    return sanitizeAuditValue(state);
  }

  private async recordAdminAuditLogWithClient(
    queryable: pg.Pool | pg.PoolClient,
    params: CreateAdminAuditLogParams
  ): Promise<AdminAuditLogRecord> {
    const id = `audit_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = Date.now();
    const prevSanitized = this.sanitizeAuditState(params.previousState);
    const newSanitized = this.sanitizeAuditState(params.newState);
    const maskedAdminEmail = maskEmail(params.adminEmail) || 'a***@praiapay.local';
    const sanitizedJustification = params.justification ? sanitizeAuditValue(params.justification) : null;

    await queryable.query(
      `INSERT INTO admin_audit_log (
         id, admin_id, admin_name, admin_email, target_type, target_id,
         action, previous_state, new_state, justification, ip_address, user_agent, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        id,
        params.adminId,
        params.adminName,
        maskedAdminEmail,
        params.targetType,
        params.targetId,
        params.action,
        prevSanitized,
        newSanitized,
        sanitizedJustification,
        params.ipAddress || null,
        null,
        now,
      ]
    );

    return {
      id,
      adminId: params.adminId,
      adminName: params.adminName,
      adminEmail: maskedAdminEmail,
      targetType: params.targetType,
      targetId: params.targetId,
      action: params.action,
      previousState: prevSanitized,
      newState: newSanitized,
      justification: sanitizedJustification,
      ipAddress: params.ipAddress || null,
      userAgent: null,
      createdAt: now,
    };
  }

  public async recordAdminAuditLog(params: CreateAdminAuditLogParams): Promise<AdminAuditLogRecord> {
    return this.recordAdminAuditLogWithClient(this.pool, params);
  }

  public async getAdminById(adminId: string): Promise<AdminUserRecord | null> {
    if (!adminId) return null;
    const res = await this.pool.query('SELECT * FROM admin_users WHERE id = $1', [adminId]);
    return res.rows[0] ? this.mapRowToAdmin(res.rows[0]) : null;
  }

  public async getAdminByEmail(email: string): Promise<AdminUserRecord | null> {
    if (!email) return null;
    const res = await this.pool.query('SELECT * FROM admin_users WHERE LOWER(email) = $1', [
      email.trim().toLowerCase(),
    ]);
    return res.rows[0] ? this.mapRowToAdmin(res.rows[0]) : null;
  }

  public async createAdminUser(params: CreateAdminUserParams): Promise<AdminUserRecord> {
    const email = (params.email || '').trim().toLowerCase();
    const name = (params.name || '').trim();
    const role: PlatformAdminRole = params.role || 'analista_cadastral';
    const password = params.password || '';

    if (!email || !email.includes('@') || !email.includes('.')) {
      throw new Error('E-mail institucional inválido.');
    }
    if (!name) {
      throw new Error('Nome do administrador é obrigatório.');
    }

    const strength = PostgresOperationsStorage.validatePasswordStrength(password);
    if (!strength.valid) {
      throw new Error(strength.reason || 'Senha não atende aos requisitos de segurança.');
    }

    const existing = await this.pool.query('SELECT id FROM admin_users WHERE LOWER(email) = $1', [email]);
    if ((existing.rowCount ?? 0) > 0) {
      throw new Error(`O e-mail "${email}" já está cadastrado para outro administrador.`);
    }

    const id = params.id || `admin_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const passwordHash = hashPassword(password);
    const now = Date.now();

    await this.pool.query(
      `INSERT INTO admin_users (
         id, email, name, password_hash, role, active,
         failed_login_attempts, locked_until, token_version, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 1, 0, 0, 1, $6, $7)`,
      [id, email, name, passwordHash, role, now, now]
    );

    if (params.performedByAdminId) {
      const perfAdmin = await this.getAdminById(params.performedByAdminId);
      await this.recordAdminAuditLog({
        adminId: params.performedByAdminId,
        adminName: perfAdmin?.name || 'Administrador',
        adminEmail: perfAdmin?.email || 'admin@praiapay.local',
        targetType: 'admin_user',
        targetId: id,
        action: 'create_admin',
        newState: { id, name, role },
        justification: 'Provisionamento de novo administrador da plataforma',
      });
    }

    return {
      id,
      email,
      name,
      role,
      active: true,
      failedLoginAttempts: 0,
      lockedUntil: 0,
      tokenVersion: 1,
      lastLoginAt: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  public async authenticateAdmin(
    email: string,
    password: string,
    clientIp?: string
  ): Promise<AdminAuthResult> {
    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanPass = password || '';

    if (!cleanEmail || !cleanPass) {
      return { success: false, reason: 'Credenciais inválidas.' };
    }

    const res = await this.pool.query('SELECT * FROM admin_users WHERE LOWER(email) = $1', [cleanEmail]);
    const row = res.rows[0];
    const now = Date.now();

    if (!row) {
      verifyPassword(
        cleanPass,
        '00000000000000000000000000000000:00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000'
      );
      return { success: false, reason: 'Credenciais inválidas.' };
    }

    if (Number(row.active) !== 1) {
      return { success: false, reason: 'Conta administrativa desativada.' };
    }

    if (row.locked_until && Number(row.locked_until) > now) {
      const remainingMinutes = Math.max(1, Math.ceil((Number(row.locked_until) - now) / 60000));
      return {
        success: false,
        reason: `Conta administrativa bloqueada temporariamente devido a múltiplas tentativas incorretas. Tente novamente em ${remainingMinutes} minuto(s).`,
        locked: true,
      };
    }

    const isValid = verifyPassword(cleanPass, row.password_hash);
    if (!isValid) {
      const baseAttempts =
        row.locked_until && Number(row.locked_until) > 0 && Number(row.locked_until) <= now
          ? 0
          : Number(row.failed_login_attempts || 0);
      const newFailed = baseAttempts + 1;
      const isLocked = newFailed >= 5;
      const lockUntil = isLocked ? now + 15 * 60 * 1000 : 0;

      await this.pool.query(
        'UPDATE admin_users SET failed_login_attempts = $1, locked_until = $2, updated_at = $3 WHERE id = $4',
        [newFailed, lockUntil, now, row.id]
      );

      if (isLocked) {
        return {
          success: false,
          reason: 'Limite de 5 tentativas excedido. A conta administrativa foi bloqueada temporariamente por 15 minutos.',
          locked: true,
        };
      }
      return { success: false, reason: 'Credenciais inválidas.' };
    }

    await this.pool.query(
      'UPDATE admin_users SET failed_login_attempts = 0, locked_until = 0, last_login_at = $1, updated_at = $2 WHERE id = $3',
      [now, now, row.id]
    );

    await this.recordAdminAuditLog({
      adminId: row.id,
      adminName: row.name,
      adminEmail: row.email,
      targetType: 'admin_user',
      targetId: row.id,
      action: 'admin_login_success',
      justification: 'Autenticação bem-sucedida no Painel Administrativo',
      ipAddress: clientIp,
    });

    return {
      success: true,
      admin: this.mapRowToAdmin({
        ...row,
        failed_login_attempts: 0,
        locked_until: 0,
        last_login_at: now,
        updated_at: now,
      }),
    };
  }

  public async changeAdminPassword(params: ChangeAdminPasswordParams): Promise<ChangeAdminPasswordResult> {
    const adminId = (params.adminId || '').trim();
    const currentPassword = params.currentPassword || '';
    const newPassword = params.newPassword || '';
    const now = Date.now();

    if (!adminId) {
      return { success: false, errorMessage: 'Identificador do administrador autenticado é obrigatório.' };
    }

    if (!currentPassword || !newPassword) {
      return { success: false, errorMessage: 'A senha atual e a nova senha são obrigatórias.' };
    }

    const res = await this.pool.query('SELECT * FROM admin_users WHERE id = $1', [adminId]);
    const row = res.rows[0];
    if (!row) {
      verifyPassword(
        currentPassword,
        '00000000000000000000000000000000:00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000'
      );
      return { success: false, errorMessage: 'Conta administrativa não encontrada.' };
    }

    if (Number(row.active) !== 1) {
      return { success: false, errorMessage: 'Conta administrativa desativada.' };
    }

    if (row.locked_until && Number(row.locked_until) > now) {
      const remainingMinutes = Math.max(1, Math.ceil((Number(row.locked_until) - now) / 60000));
      return {
        success: false,
        locked: true,
        errorMessage: `Conta administrativa bloqueada temporariamente devido a múltiplas tentativas incorretas. Tente novamente em ${remainingMinutes} minuto(s).`,
      };
    }

    const currentMatches = verifyPassword(currentPassword, row.password_hash);
    if (!currentMatches) {
      const baseAttempts =
        row.locked_until && Number(row.locked_until) > 0 && Number(row.locked_until) <= now
          ? 0
          : Number(row.failed_login_attempts || 0);
      const newFailed = baseAttempts + 1;
      const isLocked = newFailed >= 5;
      const lockUntil = isLocked ? now + 15 * 60 * 1000 : 0;

      await this.pool.query(
        'UPDATE admin_users SET failed_login_attempts = $1, locked_until = $2, updated_at = $3 WHERE id = $4',
        [newFailed, lockUntil, now, row.id]
      );

      await this.recordAdminAuditLog({
        adminId: row.id,
        adminName: row.name,
        adminEmail: row.email,
        targetType: 'admin_user',
        targetId: row.id,
        action: isLocked ? 'admin_password_change_locked' : 'admin_password_change_failed',
        justification: isLocked
          ? 'Bloqueio temporário de 15 minutos após 5 tentativas incorretas na alteração de senha'
          : `Tentativa de alteração de senha com senha atual incorreta (${newFailed}/5)`,
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      });

      return {
        success: false,
        locked: isLocked,
        errorMessage: isLocked
          ? 'Limite de 5 tentativas excedido. A conta administrativa foi bloqueada temporariamente por 15 minutos.'
          : 'A senha atual informada está incorreta.',
      };
    }

    const strength = PostgresOperationsStorage.validatePasswordStrength(newPassword);
    if (!strength.valid) {
      return {
        success: false,
        errorMessage: strength.reason || 'A nova senha não atende aos requisitos mínimos de segurança.',
      };
    }

    if (verifyPassword(newPassword, row.password_hash)) {
      return {
        success: false,
        errorMessage: 'A nova senha deve ser diferente da senha atual.',
      };
    }

    const newPasswordHash = hashPassword(newPassword);
    const previousTokenVersion = Number(row.token_version ?? 1);
    const newTokenVersion = previousTokenVersion + 1;
    const auditId = `audit_${now}_${crypto.randomBytes(4).toString('hex')}`;
    const prevSanitized = this.sanitizeAuditState({ tokenVersion: previousTokenVersion });
    const newSanitized = this.sanitizeAuditState({ tokenVersion: newTokenVersion });

    await this.runInTransaction(async (client) => {
      await client.query(
        `UPDATE admin_users
         SET password_hash = $1,
             token_version = $2,
             failed_login_attempts = 0,
             locked_until = 0,
             updated_at = $3
         WHERE id = $4`,
        [newPasswordHash, newTokenVersion, now, row.id]
      );

      const maskedAdminEmail = maskEmail(row.email) || 'a***@praiapay.local';
      await client.query(
        `INSERT INTO admin_audit_log (
           id, admin_id, admin_name, admin_email, target_type, target_id,
           action, previous_state, new_state, justification, ip_address, user_agent, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          auditId,
          row.id,
          row.name,
          maskedAdminEmail,
          'admin_user',
          row.id,
          'admin_password_changed',
          prevSanitized,
          newSanitized,
          'Alteração autenticada da própria senha administrativa',
          params.ipAddress || null,
          null,
          now,
        ]
      );
    });

    return {
      success: true,
      admin: this.mapRowToAdmin({
        ...row,
        token_version: newTokenVersion,
        failed_login_attempts: 0,
        locked_until: 0,
        updated_at: now,
      }),
    };
  }

  private hashAdminEmail(email: string): string {
    return crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
  }

  private hashAdminOtp(salt: string, otpCode: string): string {
    return crypto.createHash('sha256').update(`${salt}:${otpCode}`).digest('hex');
  }

  private async registerAdminResetLockoutFailure(emailHash: string, now: number): Promise<{
    failedAttempts: number;
    locked: boolean;
    lockedUntil: number;
    retryAfterSeconds: number;
  }> {
    const existingRes = await this.pool.query(
      'SELECT failed_attempts, locked_until FROM admin_password_reset_lockouts WHERE email_hash = $1',
      [emailHash]
    );
    const existing = existingRes.rows[0] as { failed_attempts?: number; locked_until?: number } | undefined;

    const prevLockedUntil = Number(existing?.locked_until || 0);
    const baseAttempts =
      prevLockedUntil > 0 && prevLockedUntil <= now
        ? 0
        : Number(existing?.failed_attempts || 0);
    const failedAttempts = baseAttempts + 1;
    const locked = failedAttempts >= 5;
    const lockedUntil = locked ? now + 15 * 60 * 1000 : 0;

    await this.pool.query(
      `INSERT INTO admin_password_reset_lockouts (email_hash, failed_attempts, locked_until, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (email_hash) DO UPDATE SET
         failed_attempts = EXCLUDED.failed_attempts,
         locked_until = EXCLUDED.locked_until,
         updated_at = EXCLUDED.updated_at`,
      [emailHash, failedAttempts, lockedUntil, now]
    );

    return {
      failedAttempts,
      locked,
      lockedUntil,
      retryAfterSeconds: locked ? Math.max(1, Math.ceil((lockedUntil - now) / 1000)) : 0,
    };
  }

  public async createAdminPasswordResetChallenge(
    params: CreateAdminPasswordResetChallengeParams
  ): Promise<CreateAdminPasswordResetChallengeResult> {
    const cleanEmail = (params.email || '').trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      return { created: false, reason: 'INVALID_EMAIL' };
    }

    const now = Date.now();
    const emailHash = this.hashAdminEmail(cleanEmail);
    const ttlSeconds = Math.max(60, Math.min(1800, params.ttlSeconds ?? 600));
    const cooldownSeconds = Math.max(15, Math.min(600, params.cooldownSeconds ?? 60));
    const maxAttempts = Math.max(1, Math.min(5, params.maxAttempts ?? 3));

    const lockRes = await this.pool.query(
      'SELECT locked_until FROM admin_password_reset_lockouts WHERE email_hash = $1',
      [emailHash]
    );
    const lockRow = lockRes.rows[0] as { locked_until?: number } | undefined;
    if (lockRow && Number(lockRow.locked_until || 0) > now) {
      const retryAfterSeconds = Math.max(1, Math.ceil((Number(lockRow.locked_until) - now) / 1000));
      return {
        created: false,
        locked: true,
        retryAfterSeconds,
        reason: 'Recuperação temporariamente bloqueada devido a múltiplas tentativas inválidas.',
      };
    }

    const adminRes = await this.pool.query(
      'SELECT id, email, name, role, active FROM admin_users WHERE LOWER(email) = $1',
      [cleanEmail]
    );
    const adminRow = adminRes.rows[0];
    if (!adminRow || Number(adminRow.active) !== 1) {
      return { created: false, reason: 'NOT_ELIGIBLE' };
    }

    const latestRes = await this.pool.query(
      `SELECT created_at FROM admin_password_reset_tokens
       WHERE admin_id = $1
       ORDER BY created_at DESC LIMIT 1`,
      [adminRow.id]
    );
    const latestToken = latestRes.rows[0] as { created_at?: number } | undefined;
    if (latestToken && latestToken.created_at) {
      const elapsedSeconds = Math.floor((now - Number(latestToken.created_at)) / 1000);
      if (elapsedSeconds < cooldownSeconds) {
        return {
          created: false,
          cooldownSeconds: cooldownSeconds - elapsedSeconds,
          reason: `Aguarde ${cooldownSeconds - elapsedSeconds} segundo(s) antes de solicitar outro código.`,
        };
      }
    }

    const challengeId = `apr_${now}_${crypto.randomBytes(8).toString('hex')}`;
    const otpCode = crypto.randomInt(100000, 1000000).toString();
    const otpSalt = crypto.randomBytes(16).toString('hex');
    const otpHash = this.hashAdminOtp(otpSalt, otpCode);
    const expiresAt = now + ttlSeconds * 1000;

    await this.runInTransaction(async (client) => {
      await client.query(
        'UPDATE admin_password_reset_tokens SET consumed_at = $1 WHERE admin_id = $2 AND consumed_at IS NULL',
        [now, adminRow.id]
      );

      await client.query(
        `INSERT INTO admin_password_reset_tokens (
           id, admin_id, email_hash, otp_hash, otp_salt,
           attempts_count, max_attempts, created_at, expires_at, consumed_at, requested_ip
         ) VALUES ($1, $2, $3, $4, $5, 0, $6, $7, $8, NULL, $9)`,
        [
          challengeId,
          adminRow.id,
          emailHash,
          otpHash,
          otpSalt,
          maxAttempts,
          now,
          expiresAt,
          params.ipAddress || null,
        ]
      );
    });

    return {
      created: true,
      challengeId,
      otpCode,
      expiresInSeconds: ttlSeconds,
      cooldownSeconds,
      admin: {
        id: adminRow.id,
        email: adminRow.email,
        name: adminRow.name,
        role: adminRow.role as PlatformAdminRole,
      },
    };
  }

  public async revokeAdminPasswordResetChallenge(challengeId: string): Promise<void> {
    if (!challengeId) return;
    await this.pool.query('DELETE FROM admin_password_reset_tokens WHERE id = $1', [challengeId]);
  }

  public async confirmAdminPasswordResetWithOtp(
    params: ConfirmAdminPasswordResetParams
  ): Promise<ConfirmAdminPasswordResetResult> {
    const cleanEmail = (params.email || '').trim().toLowerCase();
    const cleanOtp = (params.otpCode || '').trim();
    const newPassword = params.newPassword || '';
    const now = Date.now();

    if (!cleanEmail || !cleanEmail.includes('@')) {
      return {
        success: false,
        errorCode: 'INVALID_INPUT',
        errorMessage: 'Informe um e-mail administrativo válido.',
      };
    }

    if (!/^\d{6}$/.test(cleanOtp)) {
      return {
        success: false,
        errorCode: 'INVALID_INPUT',
        errorMessage: 'Informe o código OTP de 6 dígitos enviado para o seu e-mail cadastrado.',
      };
    }

    const strength = PostgresOperationsStorage.validatePasswordStrength(newPassword);
    if (!strength.valid) {
      return {
        success: false,
        errorCode: 'WEAK_PASSWORD',
        errorMessage: strength.reason || 'A nova senha não atende aos requisitos mínimos de segurança.',
      };
    }

    const emailHash = this.hashAdminEmail(cleanEmail);
    const lockRes = await this.pool.query(
      'SELECT locked_until FROM admin_password_reset_lockouts WHERE email_hash = $1',
      [emailHash]
    );
    const lockRow = lockRes.rows[0] as { locked_until?: number } | undefined;

    if (lockRow && Number(lockRow.locked_until || 0) > now) {
      const retryAfterSeconds = Math.max(1, Math.ceil((Number(lockRow.locked_until) - now) / 1000));
      const remainingMinutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
      return {
        success: false,
        locked: true,
        retryAfterSeconds,
        errorCode: 'LOCKED',
        errorMessage: `Recuperação de senha temporariamente bloqueada por múltiplas tentativas inválidas. Tente novamente em ${remainingMinutes} minuto(s).`,
      };
    }

    const adminRes = await this.pool.query(
      'SELECT * FROM admin_users WHERE LOWER(email) = $1',
      [cleanEmail]
    );
    const adminRow = adminRes.rows[0];

    if (!adminRow || Number(adminRow.active) !== 1) {
      const lockState = await this.registerAdminResetLockoutFailure(emailHash, now);
      return {
        success: false,
        locked: lockState.locked,
        retryAfterSeconds: lockState.retryAfterSeconds || undefined,
        errorCode: lockState.locked ? 'LOCKED' : 'INVALID_OR_EXPIRED_OTP',
        errorMessage: lockState.locked
          ? 'Limite de tentativas excedido. Recuperação temporariamente bloqueada por 15 minutos.'
          : 'Código OTP inválido ou expirado.',
      };
    }

    const tokenRes = await this.pool.query(
      `SELECT * FROM admin_password_reset_tokens
       WHERE admin_id = $1 AND consumed_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [adminRow.id]
    );
    const tokenRow = tokenRes.rows[0];

    if (!tokenRow) {
      const lockState = await this.registerAdminResetLockoutFailure(emailHash, now);
      await this.recordAdminAuditLog({
        adminId: adminRow.id,
        adminName: adminRow.name,
        adminEmail: adminRow.email,
        targetType: 'admin_user',
        targetId: adminRow.id,
        action: lockState.locked ? 'admin_password_reset_locked' : 'admin_password_reset_failed',
        justification: lockState.locked
          ? 'Bloqueio temporário de 15 minutos após tentativas inválidas de recuperação de senha'
          : 'Tentativa de redefinição de senha sem código OTP ativo',
        ipAddress: params.ipAddress,
      });
      return {
        success: false,
        locked: lockState.locked,
        retryAfterSeconds: lockState.retryAfterSeconds || undefined,
        errorCode: lockState.locked ? 'LOCKED' : 'INVALID_OR_EXPIRED_OTP',
        errorMessage: lockState.locked
          ? 'Limite de tentativas excedido. Recuperação temporariamente bloqueada por 15 minutos.'
          : 'Código OTP inválido ou expirado. Solicite um novo código.',
      };
    }

    if (now > Number(tokenRow.expires_at)) {
      await this.pool.query(
        'UPDATE admin_password_reset_tokens SET consumed_at = $1 WHERE id = $2',
        [now, tokenRow.id]
      );
      const lockState = await this.registerAdminResetLockoutFailure(emailHash, now);
      await this.recordAdminAuditLog({
        adminId: adminRow.id,
        adminName: adminRow.name,
        adminEmail: adminRow.email,
        targetType: 'admin_user',
        targetId: adminRow.id,
        action: lockState.locked ? 'admin_password_reset_locked' : 'admin_password_reset_failed',
        justification: 'Tentativa de recuperação com código OTP expirado',
        ipAddress: params.ipAddress,
      });
      return {
        success: false,
        locked: lockState.locked,
        retryAfterSeconds: lockState.retryAfterSeconds || undefined,
        errorCode: lockState.locked ? 'LOCKED' : 'INVALID_OR_EXPIRED_OTP',
        errorMessage: 'Código OTP expirado. Solicite um novo código para continuar.',
      };
    }

    const maxAttempts = Number(tokenRow.max_attempts || 3);
    const currentAttempts = Number(tokenRow.attempts_count || 0);
    if (currentAttempts >= maxAttempts) {
      await this.pool.query(
        'UPDATE admin_password_reset_tokens SET consumed_at = $1 WHERE id = $2',
        [now, tokenRow.id]
      );
      const lockState = await this.registerAdminResetLockoutFailure(emailHash, now);
      return {
        success: false,
        locked: lockState.locked,
        retryAfterSeconds: lockState.retryAfterSeconds || undefined,
        remainingAttempts: 0,
        errorCode: lockState.locked ? 'LOCKED' : 'OTP_ATTEMPTS_EXCEEDED',
        errorMessage: 'Limite de tentativas deste código excedido. Solicite um novo código.',
      };
    }

    const computedHash = this.hashAdminOtp(String(tokenRow.otp_salt), cleanOtp);
    const expectedBuf = Buffer.from(String(tokenRow.otp_hash), 'utf-8');
    const actualBuf = Buffer.from(computedHash, 'utf-8');
    const otpMatches =
      expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);

    if (!otpMatches) {
      const nextAttempts = currentAttempts + 1;
      const exhausted = nextAttempts >= maxAttempts;
      await this.pool.query(
        'UPDATE admin_password_reset_tokens SET attempts_count = $1, consumed_at = $2 WHERE id = $3',
        [nextAttempts, exhausted ? now : null, tokenRow.id]
      );

      const lockState = await this.registerAdminResetLockoutFailure(emailHash, now);
      const remainingAttempts = Math.max(0, maxAttempts - nextAttempts);

      await this.recordAdminAuditLog({
        adminId: adminRow.id,
        adminName: adminRow.name,
        adminEmail: adminRow.email,
        targetType: 'admin_user',
        targetId: adminRow.id,
        action: lockState.locked ? 'admin_password_reset_locked' : 'admin_password_reset_failed',
        justification: lockState.locked
          ? 'Bloqueio temporário de 15 minutos após 5 tentativas inválidas de OTP na recuperação de senha'
          : `Código OTP incorreto na recuperação de senha (${nextAttempts}/${maxAttempts})`,
        ipAddress: params.ipAddress,
      });

      if (lockState.locked) {
        return {
          success: false,
          locked: true,
          retryAfterSeconds: lockState.retryAfterSeconds,
          remainingAttempts: 0,
          errorCode: 'LOCKED',
          errorMessage:
            'Limite de tentativas excedido. Recuperação temporariamente bloqueada por 15 minutos.',
        };
      }

      return {
        success: false,
        remainingAttempts,
        errorCode: exhausted ? 'OTP_ATTEMPTS_EXCEEDED' : 'INVALID_OR_EXPIRED_OTP',
        errorMessage: exhausted
          ? 'Código OTP invalidado após exceder o limite de tentativas. Solicite um novo código.'
          : `Código OTP incorreto. ${remainingAttempts} tentativa(s) restante(s) para este código.`,
      };
    }

    if (verifyPassword(newPassword, adminRow.password_hash)) {
      return {
        success: false,
        errorCode: 'SAME_AS_CURRENT',
        errorMessage: 'A nova senha deve ser diferente da senha atual.',
      };
    }

    const newPasswordHash = hashPassword(newPassword);
    const previousTokenVersion = Number(adminRow.token_version ?? 1);
    const newTokenVersion = previousTokenVersion + 1;
    const auditId = `audit_${now}_${crypto.randomBytes(4).toString('hex')}`;
    const prevSanitized = this.sanitizeAuditState({ tokenVersion: previousTokenVersion });
    const newSanitized = this.sanitizeAuditState({ tokenVersion: newTokenVersion });
    const maskedAdminEmail = maskEmail(adminRow.email) || 'a***@praiapay.local';

    await this.runInTransaction(async (client) => {
      await client.query(
        'UPDATE admin_password_reset_tokens SET consumed_at = $1 WHERE admin_id = $2 AND consumed_at IS NULL',
        [now, adminRow.id]
      );

      await client.query(
        `UPDATE admin_users
         SET password_hash = $1,
             token_version = $2,
             failed_login_attempts = 0,
             locked_until = 0,
             updated_at = $3
         WHERE id = $4`,
        [newPasswordHash, newTokenVersion, now, adminRow.id]
      );

      await client.query(
        'DELETE FROM admin_password_reset_lockouts WHERE email_hash = $1',
        [emailHash]
      );

      await client.query(
        `INSERT INTO admin_audit_log (
           id, admin_id, admin_name, admin_email, target_type, target_id,
           action, previous_state, new_state, justification, ip_address, user_agent, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          auditId,
          adminRow.id,
          adminRow.name,
          maskedAdminEmail,
          'admin_user',
          adminRow.id,
          'admin_password_reset_completed',
          prevSanitized,
          newSanitized,
          'Redefinição de senha administrativa concluída via código OTP de uso único (sessões anteriores revogadas)',
          params.ipAddress || null,
          null,
          now,
        ]
      );
    });

    return {
      success: true,
      admin: this.mapRowToAdmin({
        ...adminRow,
        token_version: newTokenVersion,
        failed_login_attempts: 0,
        locked_until: 0,
        updated_at: now,
      }),
    };
  }

  public async revokeAdminSessions(
    adminId: string,
    performedByAdminId?: string,
    justification?: string
  ): Promise<boolean> {
    if (!adminId) return false;
    const now = Date.now();
    const res = await this.pool.query(
      'UPDATE admin_users SET token_version = token_version + 1, updated_at = $1 WHERE id = $2',
      [now, adminId]
    );
    if ((res.rowCount ?? 0) > 0) {
      const target = await this.getAdminById(adminId);
      const perf = performedByAdminId ? await this.getAdminById(performedByAdminId) : target;
      await this.recordAdminAuditLog({
        adminId: performedByAdminId || adminId,
        adminName: perf?.name || 'Administrador',
        adminEmail: perf?.email || 'admin@praiapay.local',
        targetType: 'admin_user',
        targetId: adminId,
        action: 'revoke_admin_sessions',
        justification: justification || 'Revogação de todas as sessões ativas do administrador',
      });
      return true;
    }
    return false;
  }

  // ============================================================================
  // FECHAMENTO DIÁRIO CONSOLIDADO DO CAIXA (ETAPA 2.1)
  // ============================================================================

  private normalizeClosingDate(rawDate?: string): string {
    if (!rawDate || !rawDate.trim()) {
      return getBrazilDateStr();
    }
    let normalized = rawDate.trim();
    const brMatch = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(normalized);
    if (brMatch) {
      normalized = `${brMatch[3]}-${brMatch[2]}-${brMatch[1]}`;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
      throw new Error('Data de fechamento inválida. Utilize o formato YYYY-MM-DD ou DD/MM/YYYY.');
    }
    const probeMs = Date.parse(`${normalized}T12:00:00-03:00`);
    if (Number.isNaN(probeMs) || getBrazilDateStr(probeMs) !== normalized) {
      throw new Error('Data de fechamento inexistente no calendário.');
    }
    return normalized;
  }

  private formatDisplayDateFromIso(isoDate: string): string {
    const parts = isoDate.split('-');
    if (parts.length === 3) {
      return `${parts[2]}/${parts[1]}/${parts[0]}`;
    }
    return getBrazilDisplayDateStr();
  }

  private mapRowToDailyCashClosing(row: any): DailyCashClosingEntry {
    const closingDate = String(row.closing_date);
    return {
      id: String(row.id),
      kioskId: String(row.kiosk_id),
      closingDate,
      displayDate: this.formatDisplayDateFromIso(closingDate),
      periodStart: Number(row.period_start),
      periodEnd: Number(row.period_end),
      salesCount: Number(row.sales_count || 0),
      daySalesSubtotal: Number(row.day_sales_subtotal || 0),
      dayTipsCollected: Number(row.day_tips_collected || 0),
      totalPosReceived: Number(row.total_pos_received || 0),
      commissionPercentage: resolveKioskCommissionPercentage(row.commission_percentage),
      commissionDue: Number(row.commission_due || 0),
      status: 'fechado',
      closedByOperatorId: String(row.closed_by_operator_id),
      closedByOperatorName: String(row.closed_by_operator_name),
      closedByRole: String(row.closed_by_role),
      closedByDeviceId: row.closed_by_device_id ? String(row.closed_by_device_id) : undefined,
      notes: row.notes ? String(row.notes) : undefined,
      closedAt: Number(row.closed_at),
      createdAt: Number(row.created_at),
    };
  }

  private aggregateComandaClosings(
    rows: Array<{
      day_sales_subtotal: number | string;
      day_tips_collected: number | string;
      pos_amount_received?: number | string | null;
      closed_at: number | string;
    }>,
    configuredCommissionPercentage?: number | string | null
  ): {
    salesCount: number;
    daySalesSubtotal: number;
    dayTipsCollected: number;
    totalPosReceived: number;
    commissionPercentage: number;
    commissionDue: number;
  } {
    let salesCents = 0;
    let tipsCents = 0;
    let posCents = 0;

    for (const r of rows) {
      const sub = Number(r.day_sales_subtotal || 0);
      const tip = Number(r.day_tips_collected || 0);
      salesCents += toCents(sub);
      tipsCents += toCents(tip);
      const posVal =
        r.pos_amount_received !== null && r.pos_amount_received !== undefined
          ? Number(r.pos_amount_received)
          : addMoney(sub, tip);
      posCents += toCents(posVal);
    }

    const commissionPercentage = resolveKioskCommissionPercentage(configuredCommissionPercentage);
    const daySalesSubtotal = fromCents(salesCents);
    const dayTipsCollected = fromCents(tipsCents);
    const totalPosReceived = fromCents(posCents);
    // Comissão calculada estritamente sobre daySalesSubtotal, nunca incluindo dayTipsCollected
    const commissionDue = calculateCommission(daySalesSubtotal, commissionPercentage);

    return {
      salesCount: rows.length,
      daySalesSubtotal,
      dayTipsCollected,
      totalPosReceived,
      commissionPercentage,
      commissionDue,
    };
  }

  private async computeDailyClosingSummaryPg(
    queryable: pg.Pool | pg.PoolClient,
    kioskId: string,
    closingDate?: string
  ): Promise<DailyClosingSummaryData> {
    const targetDate = this.normalizeClosingDate(closingDate);
    const displayDate = this.formatDisplayDateFromIso(targetDate);

    const kioskPctRes = await queryable.query(
      'SELECT commission_percentage FROM kiosks WHERE id = $1',
      [kioskId]
    );
    const kioskCommissionPct = resolveKioskCommissionPercentage(
      kioskPctRes.rows[0]?.commission_percentage
    );

    const comandaRes = await queryable.query(
      `SELECT day_sales_subtotal, day_tips_collected, pos_amount_received, closed_at
       FROM daily_closings
       WHERE kiosk_id = $1 AND date = $2 AND COALESCE(payment_status, 'pago') = 'pago'
       ORDER BY closed_at ASC`,
      [kioskId, targetDate]
    );
    const comandaClosingRows = comandaRes.rows;

    let cashClosingRows: any[] = [];
    try {
      const cashRes = await queryable.query(
        `SELECT * FROM daily_cash_closings
         WHERE kiosk_id = $1 AND closing_date = $2
         ORDER BY period_end DESC, closed_at DESC`,
        [kioskId, targetDate]
      );
      cashClosingRows = cashRes.rows;
    } catch (err: any) {
      // Caso a migração 002 ainda não tenha sido aplicada em leitura inicial, mantém vazio
      if (err?.code !== '42P01') throw err;
    }

    const closingsForDate = cashClosingRows.map((r) => this.mapRowToDailyCashClosing(r));
    const latestClosing = closingsForDate.length > 0 ? closingsForDate[0] : null;

    const dayTotals = this.aggregateComandaClosings(comandaClosingRows, kioskCommissionPct);
    const pendingRows = latestClosing
      ? comandaClosingRows.filter((r) => Number(r.closed_at) > latestClosing.periodEnd)
      : comandaClosingRows;
    const pendingTotals = this.aggregateComandaClosings(pendingRows, kioskCommissionPct);

    const status: 'aberto' | 'fechado' =
      latestClosing !== null && pendingTotals.salesCount === 0 ? 'fechado' : 'aberto';

    return {
      kioskId,
      closingDate: targetDate,
      displayDate,
      commissionPercentage: kioskCommissionPct,
      daySalesCount: dayTotals.salesCount,
      daySalesSubtotal: dayTotals.daySalesSubtotal,
      dayTipsCollected: dayTotals.dayTipsCollected,
      dayTotalPosReceived: dayTotals.totalPosReceived,
      dayCommissionDue: dayTotals.commissionDue,
      pendingSalesCount: pendingTotals.salesCount,
      pendingSalesSubtotal: pendingTotals.daySalesSubtotal,
      pendingTipsCollected: pendingTotals.dayTipsCollected,
      pendingTotalPosReceived: pendingTotals.totalPosReceived,
      pendingCommissionDue: pendingTotals.commissionDue,
      status,
      latestClosing,
      closingsForDate,
    };
  }

  private toKioskDailyClosingRecord(summary: DailyClosingSummaryData): DailyClosingRecord {
    const latest = summary.latestClosing;
    return {
      id: latest?.id,
      kioskId: summary.kioskId,
      date: summary.closingDate,
      displayDate: summary.displayDate,
      salesCount: summary.daySalesCount,
      daySalesSubtotal: summary.daySalesSubtotal,
      dayTipsCollected: summary.dayTipsCollected,
      totalPosReceived: summary.dayTotalPosReceived,
      commissionPercentage: summary.commissionPercentage,
      commissionDue: summary.dayCommissionDue,
      status: summary.status,
      periodStart: latest?.periodStart,
      periodEnd: latest?.periodEnd,
      closedAt: latest?.closedAt,
      closedByOperatorId: latest?.closedByOperatorId,
      closedByOperatorName: latest?.closedByOperatorName,
      closedByRole: latest?.closedByRole,
      closedByDeviceId: latest?.closedByDeviceId,
      notes: latest?.notes,
      pendingSalesCount: summary.pendingSalesCount,
      pendingSalesSubtotal: summary.pendingSalesSubtotal,
      pendingTipsCollected: summary.pendingTipsCollected,
      pendingCommissionDue: summary.pendingCommissionDue,
      isAccessBlockedNextDay: false,
    };
  }

  public async getDailyClosingSummary(kioskId: string, closingDate?: string): Promise<DailyClosingSummaryData> {
    const cleanKioskId = (kioskId || '').trim();
    const kioskRes = await this.pool.query(
      'SELECT id FROM kiosks WHERE id = $1 AND deleted_at IS NULL',
      [cleanKioskId]
    );
    if (kioskRes.rows.length === 0) {
      throw new Error('Quiosque não encontrado.');
    }
    return this.computeDailyClosingSummaryPg(this.pool, cleanKioskId, closingDate);
  }

  public async getDailyCashClosings(
    kioskId: string,
    options?: { date?: string; limit?: number }
  ): Promise<DailyCashClosingEntry[]> {
    const cleanKioskId = (kioskId || '').trim();
    const kioskRes = await this.pool.query(
      'SELECT id FROM kiosks WHERE id = $1 AND deleted_at IS NULL',
      [cleanKioskId]
    );
    if (kioskRes.rows.length === 0) {
      throw new Error('Quiosque não encontrado.');
    }

    const limit = Math.min(Math.max(1, Number(options?.limit || 30)), 200);
    if (options?.date && options.date.trim()) {
      const targetDate = this.normalizeClosingDate(options.date);
      const res = await this.pool.query(
        `SELECT * FROM daily_cash_closings
         WHERE kiosk_id = $1 AND closing_date = $2
         ORDER BY closed_at DESC
         LIMIT $3`,
        [cleanKioskId, targetDate, limit]
      );
      return res.rows.map((r) => this.mapRowToDailyCashClosing(r));
    }

    const res = await this.pool.query(
      `SELECT * FROM daily_cash_closings
       WHERE kiosk_id = $1
       ORDER BY closing_date DESC, closed_at DESC
       LIMIT $2`,
      [cleanKioskId, limit]
    );
    return res.rows.map((r) => this.mapRowToDailyCashClosing(r));
  }

  public async recordDailyCashClosing(
    params: CreateDailyCashClosingParams
  ): Promise<{ closing: DailyCashClosingEntry; alreadyClosed: boolean }> {
    const cleanKioskId = (params.kioskId || '').trim();
    const targetDate = this.normalizeClosingDate(params.closingDate);
    const closedByOperatorId = (params.closedByOperatorId || '').trim();
    const closedByOperatorName = (params.closedByOperatorName || '').trim();
    const closedByRole = (params.closedByRole || '').trim();

    if (!cleanKioskId) {
      throw new Error('Quiosque é obrigatório para o fechamento diário.');
    }
    if (!closedByOperatorId || !closedByOperatorName) {
      throw new Error('Identificação do operador responsável é obrigatória para o fechamento diário.');
    }
    if (!['proprietario', 'gerente'].includes(closedByRole)) {
      throw new Error('Acesso negado: apenas proprietário ou gerente podem registrar fechamento diário.');
    }

    const trimmedNotes = params.notes ? String(params.notes).trim().slice(0, 500) : null;

    return this.runInTransaction(async (client) => {
      const kioskRes = await client.query(
        'SELECT id, commission_percentage FROM kiosks WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [cleanKioskId]
      );
      if (kioskRes.rows.length === 0) {
        throw new Error('Quiosque não encontrado.');
      }
      const kioskCommissionPct = resolveKioskCommissionPercentage(
        kioskRes.rows[0]?.commission_percentage
      );

      const prevRes = await client.query(
        `SELECT * FROM daily_cash_closings
         WHERE kiosk_id = $1 AND closing_date = $2
         ORDER BY period_end DESC, closed_at DESC
         LIMIT 1`,
        [cleanKioskId, targetDate]
      );

      const comandasRes = await client.query(
        `SELECT day_sales_subtotal, day_tips_collected, pos_amount_received, closed_at
         FROM daily_closings
         WHERE kiosk_id = $1 AND date = $2 AND COALESCE(payment_status, 'pago') = 'pago'
         ORDER BY closed_at ASC`,
        [cleanKioskId, targetDate]
      );

      const previousClosing = prevRes.rows[0] ? this.mapRowToDailyCashClosing(prevRes.rows[0]) : null;
      const allDayComandas = comandasRes.rows;
      const periodRows = previousClosing
        ? allDayComandas.filter((r) => Number(r.closed_at) > previousClosing.periodEnd)
        : allDayComandas;

      if (previousClosing && periodRows.length === 0) {
        return {
          closing: previousClosing,
          alreadyClosed: true,
        };
      }

      const now = Date.now();
      const dayStartMs = Date.parse(`${targetDate}T00:00:00-03:00`);
      const minRowClosedAt =
        periodRows.length > 0 ? Math.min(...periodRows.map((r) => Number(r.closed_at))) : dayStartMs;
      const maxRowClosedAt =
        periodRows.length > 0 ? Math.max(...periodRows.map((r) => Number(r.closed_at))) : now;

      const periodStart = previousClosing
        ? previousClosing.periodEnd + 1
        : Math.min(dayStartMs, minRowClosedAt);
      const periodEnd = Math.max(now, maxRowClosedAt);

      const totals = this.aggregateComandaClosings(periodRows, kioskCommissionPct);
      const closingId = `dcash_${targetDate.replace(/-/g, '')}_${now}_${crypto.randomBytes(3).toString('hex')}`;

      await client.query(
        `INSERT INTO daily_cash_closings (
          id, kiosk_id, closing_date, period_start, period_end,
          sales_count, day_sales_subtotal, day_tips_collected, total_pos_received,
          commission_percentage, commission_due, status,
          closed_by_operator_id, closed_by_operator_name, closed_by_role, closed_by_device_id,
          notes, closed_at, created_at
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8, $9,
          $10, $11, $12,
          $13, $14, $15, $16,
          $17, $18, $19
        )`,
        [
          closingId,
          cleanKioskId,
          targetDate,
          periodStart,
          periodEnd,
          totals.salesCount,
          totals.daySalesSubtotal.toFixed(2),
          totals.dayTipsCollected.toFixed(2),
          totals.totalPosReceived.toFixed(2),
          totals.commissionPercentage.toFixed(2),
          totals.commissionDue.toFixed(2),
          'fechado',
          closedByOperatorId,
          closedByOperatorName,
          closedByRole,
          params.closedByDeviceId || null,
          trimmedNotes,
          now,
          now,
        ]
      );

      await client.query(
        `INSERT INTO attendant_audit_log (
          id, kiosk_id, attendant_id, operator_id, action, device_id, details, timestamp
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          `audit_${now}_${crypto.randomBytes(3).toString('hex')}`,
          cleanKioskId,
          closedByOperatorId,
          closedByOperatorId,
          'daily_cash_closing_recorded',
          params.closedByDeviceId || null,
          sanitizeAuditValue({
            closingId,
            closingDate: targetDate,
            periodStart,
            periodEnd,
            salesCount: totals.salesCount,
            daySalesSubtotal: totals.daySalesSubtotal,
            dayTipsCollected: totals.dayTipsCollected,
            commissionPercentage: totals.commissionPercentage,
            commissionDue: totals.commissionDue,
            closedByOperatorName,
          }),
          now,
        ]
      );

      const savedRes = await client.query('SELECT * FROM daily_cash_closings WHERE id = $1', [closingId]);
      return {
        closing: this.mapRowToDailyCashClosing(savedRes.rows[0]),
        alreadyClosed: false,
      };
    });
  }

  public async getQrValidationContext(params: {
    kioskId: string;
    umbrellaId?: string;
    umbrellaNumber?: number;
  }): Promise<import('./IOperationsStorage.js').QrValidationLookupRecord | null> {
    const cleanKioskId = String(params.kioskId || '').trim();
    if (!cleanKioskId) return null;

    const kioskRes = await this.pool.query(
      'SELECT id, code, name, beach, city, state, region, status, total_umbrellas, deleted_at FROM kiosks WHERE id = $1',
      [cleanKioskId]
    );
    const kioskRow = kioskRes.rows[0];
    if (!kioskRow) {
      return null;
    }

    let umbrellaRow: any = null;
    if (params.umbrellaId) {
      const uRes = await this.pool.query(
        'SELECT umbrella_id, umbrella_number, qr_version, qr_active, status FROM umbrellas WHERE kiosk_id = $1 AND umbrella_id = $2',
        [cleanKioskId, params.umbrellaId.trim()]
      );
      umbrellaRow = uRes.rows[0] || null;
    } else if (typeof params.umbrellaNumber === 'number' && Number.isInteger(params.umbrellaNumber)) {
      const uRes = await this.pool.query(
        'SELECT umbrella_id, umbrella_number, qr_version, qr_active, status FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2',
        [cleanKioskId, params.umbrellaNumber]
      );
      umbrellaRow = uRes.rows[0] || null;
    }

    return {
      kioskExists: true,
      kioskDeleted: Boolean(kioskRow.deleted_at),
      kioskId: kioskRow.id,
      kioskCode: kioskRow.code || kioskRow.id,
      kioskName: kioskRow.name || '',
      kioskBeach: kioskRow.beach || '',
      kioskCity: kioskRow.city || '',
      kioskState: kioskRow.state || '',
      kioskRegion: kioskRow.region || '',
      kioskStatus: kioskRow.status || 'ativo',
      totalUmbrellas: Number(kioskRow.total_umbrellas || 0),
      umbrellaExists: Boolean(umbrellaRow),
      umbrellaId: umbrellaRow?.umbrella_id || undefined,
      umbrellaNumber: umbrellaRow ? Number(umbrellaRow.umbrella_number) : Number(params.umbrellaNumber || 0),
      qrVersion: umbrellaRow && umbrellaRow.qr_version !== undefined && umbrellaRow.qr_version !== null
        ? Number(umbrellaRow.qr_version)
        : 1,
      qrActive: umbrellaRow && umbrellaRow.qr_active !== undefined && umbrellaRow.qr_active !== null
        ? Number(umbrellaRow.qr_active) !== 0
        : false,
      umbrellaOccupancyStatus: umbrellaRow?.status || 'Livre',
    };
  }

  public async updateUmbrellaQrSecurity(params: {
    kioskId: string;
    umbrellaNumber: number;
    qrActive?: boolean;
    rotateVersion?: boolean;
  }): Promise<UmbrellaSession | null> {
    const cleanKioskId = String(params.kioskId || '').trim();
    const num = Number(params.umbrellaNumber);
    if (!cleanKioskId || !Number.isInteger(num) || num <= 0) return null;

    return this.runInTransaction(async (client) => {
      const res = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2 FOR UPDATE',
        [cleanKioskId, num]
      );
      const existing = res.rows[0];
      if (!existing) return null;

      const currentVersion = existing.qr_version !== undefined && existing.qr_version !== null ? Number(existing.qr_version) : 1;
      const currentActive = existing.qr_active !== undefined && existing.qr_active !== null ? Number(existing.qr_active) !== 0 : true;
      const nextVersion = params.rotateVersion ? currentVersion + 1 : currentVersion;
      const nextActive = params.qrActive !== undefined ? (params.qrActive ? 1 : 0) : (currentActive ? 1 : 0);
      const permanentId = existing.umbrella_id || `umb_${crypto.randomUUID()}`;
      const now = Date.now();

      await client.query(
        'UPDATE umbrellas SET umbrella_id = $1, qr_version = $2, qr_active = $3, updated_at = $4 WHERE kiosk_id = $5 AND umbrella_number = $6',
        [permanentId, nextVersion, nextActive, now, cleanKioskId, num]
      );

      const updated = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2',
        [cleanKioskId, num]
      );
      return updated.rows[0] ? this.mapRowToUmbrella(updated.rows[0]) : null;
    });
  }

  public async updateTotalUmbrellas(params: {
    kioskId: string;
    totalUmbrellas: number;
    performedByOperatorId?: string;
    performedByRole?: string;
  }): Promise<{
    kioskId: string;
    totalUmbrellas: number;
    umbrellas: UmbrellaSession[];
    createdCount: number;
  }> {
    const cleanKioskId = String(params.kioskId || '').trim();
    const nextTotal = Number(params.totalUmbrellas);
    if (!cleanKioskId || !Number.isInteger(nextTotal) || nextTotal < 1 || nextTotal > 200) {
      throw new Error('QUANTIDADE_GUARDA_SOIS_INVALIDA');
    }

    const createdCount = await this.runInTransaction(async (client) => {
      const kioskRes = await client.query(
        'SELECT id, total_umbrellas, deleted_at FROM kiosks WHERE id = $1 FOR UPDATE',
        [cleanKioskId]
      );
      const kioskRow = kioskRes.rows[0];
      if (!kioskRow || kioskRow.deleted_at) {
        throw new Error('QUIOSQUE_NAO_ENCONTRADO');
      }

      const prevTotal = Number(kioskRow.total_umbrellas || 0);
      const existingRes = await client.query(
        'SELECT umbrella_number, umbrella_id, status FROM umbrellas WHERE kiosk_id = $1 ORDER BY umbrella_number ASC FOR UPDATE',
        [cleanKioskId]
      );

      const existingByNum = new Map<number, { umbrellaId: string | null; status: string }>();
      let highestOccupiedAboveLimit = 0;

      for (const row of existingRes.rows) {
        const num = Number(row.umbrella_number);
        const status = String(row.status || 'Livre');
        existingByNum.set(num, {
          umbrellaId: row.umbrella_id ? String(row.umbrella_id) : null,
          status,
        });
        if (num > nextTotal && status !== 'Livre' && num > highestOccupiedAboveLimit) {
          highestOccupiedAboveLimit = num;
        }
      }

      if (highestOccupiedAboveLimit > 0) {
        throw new Error(`COMANDAS_ATIVAS_ACIMA_DO_LIMITE:${highestOccupiedAboveLimit}`);
      }

      const now = Date.now();
      let newlyCreated = 0;

      for (let num = 1; num <= nextTotal; num++) {
        const existing = existingByNum.get(num);
        if (existing) {
          if (!existing.umbrellaId || !existing.umbrellaId.trim()) {
            const permanentId = `umb_${crypto.randomUUID()}`;
            await client.query(
              'UPDATE umbrellas SET umbrella_id = $1, updated_at = $2 WHERE kiosk_id = $3 AND umbrella_number = $4 AND (umbrella_id IS NULL OR BTRIM(umbrella_id) = \'\')',
              [permanentId, now, cleanKioskId, num]
            );
          }
          continue;
        }

        const umbrellaId = `umb_${crypto.randomUUID()}`;
        const qrHash = crypto
          .createHash('sha256')
          .update(`${cleanKioskId}-${umbrellaId}-${num}-${now}`)
          .digest('hex')
          .slice(0, 16);

        const insertRes = await client.query(
          `INSERT INTO umbrellas (
            kiosk_id, umbrella_number, umbrella_id, qr_code_hash, qr_version, qr_active,
            status, location_enabled, people_count, limit_mode, spending_limit, updated_at
          ) VALUES ($1, $2, $3, $4, 1, 1, 'Livre', 1, 2, 'per_person', 150, $5)
          ON CONFLICT (kiosk_id, umbrella_number) DO NOTHING`,
          [cleanKioskId, num, umbrellaId, qrHash, now]
        );
        if ((insertRes.rowCount ?? 0) > 0) {
          newlyCreated++;
        }
      }

      await client.query(
        'UPDATE kiosks SET total_umbrellas = $1, updated_at = $2 WHERE id = $3',
        [nextTotal, now, cleanKioskId]
      );

      await this.recordAuditLogWithClient(client, {
        kioskId: cleanKioskId,
        action: 'update_total_umbrellas',
        performedById: params.performedByOperatorId,
        performedByRole: params.performedByRole,
        details: `Quantidade de guarda-sóis atualizada de ${prevTotal} para ${nextTotal} (novos registros criados: ${newlyCreated})`,
      });

      return newlyCreated;
    });

    const umbrellas = await this.getUmbrellas(cleanKioskId);
    return {
      kioskId: cleanKioskId,
      totalUmbrellas: nextTotal,
      umbrellas,
      createdCount,
    };
  }

  // ============================================================================
  // ADMINISTRAÇÃO, ONBOARDING, SUSPENSÃO E AUDITORIA ADMINISTRATIVA (PG)
  // ============================================================================

  private mapRowToOnboardingRequest(row: any): KioskOnboardingRequestRecord {
    const rawStatus = (row.status || 'em_analise') as OnboardingRequestStatus;
    const normalizedStatus: OnboardingRequestStatus = rawStatus === 'rejeitado' ? 'reprovado' : rawStatus;

    return {
      id: row.id,
      protocol: row.protocol || `PP-CAD-${String(row.id).slice(-8).toUpperCase()}`,
      origin: row.origin as OnboardingRequestOrigin,
      kioskName: row.kiosk_name,
      legalName: row.legal_name || undefined,
      documentType: row.document_type || undefined,
      documentNumber: row.document_number || undefined,
      beach: row.beach,
      cep: row.cep || undefined,
      street: row.street || undefined,
      number: row.number || undefined,
      neighborhood: row.neighborhood || undefined,
      complement: row.complement || undefined,
      referencePoint: row.reference_point || undefined,
      city: row.city,
      state: row.state,
      region: row.region,
      phone: row.phone,
      whatsapp: row.whatsapp || undefined,
      email: row.email,
      managerName: row.manager_name,
      requestedUmbrellas: Number(row.requested_umbrellas || 20),
      phoneVerified: Number(row.phone_verified) === 1,
      emailVerified: Number(row.email_verified) === 1,
      status: normalizedStatus,
      reviewerAdminId: row.reviewer_admin_id || null,
      reviewerNotes: row.reviewer_notes || null,
      rejectionReason: row.rejection_reason || null,
      internalNotes: row.internal_notes || null,
      documents: row.documents || null,
      approvedKioskId: row.approved_kiosk_id || null,
      reviewedAt: row.reviewed_at ? Number(row.reviewed_at) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private mapRowToAdminAudit(row: any): AdminAuditLogRecord {
    return {
      id: row.id,
      adminId: row.admin_id,
      adminName: row.admin_name,
      adminEmail: row.admin_email ? maskEmail(String(row.admin_email)) : 'a***@praiapay.local',
      targetType: row.target_type,
      targetId: row.target_id,
      action: row.action,
      previousState: sanitizeAuditValue(row.previous_state),
      newState: sanitizeAuditValue(row.new_state),
      justification: row.justification || null,
      ipAddress: row.ip_address || null,
      userAgent: null,
      createdAt: Number(row.created_at),
    };
  }

  public async setAdminActive(
    adminId: string,
    active: boolean,
    performedByAdminId?: string,
    justification?: string
  ): Promise<boolean> {
    if (!adminId) return false;
    const now = Date.now();
    const activeVal = active ? 1 : 0;
    const res = await this.pool.query(
      `UPDATE admin_users
       SET active = $1, token_version = token_version + 1, updated_at = $2
       WHERE id = $3`,
      [activeVal, now, adminId]
    );
    if ((res.rowCount ?? 0) > 0) {
      const perf = performedByAdminId ? await this.getAdminById(performedByAdminId) : null;
      await this.recordAdminAuditLog({
        adminId: performedByAdminId || 'system',
        adminName: perf?.name || 'Sistema',
        adminEmail: perf?.email || 'system@praiapay.local',
        targetType: 'admin_user',
        targetId: adminId,
        action: active ? 'activate_admin' : 'deactivate_admin',
        newState: { active },
        justification: justification || (active ? 'Ativação de conta administrativa' : 'Desativação de conta administrativa'),
      });
      return true;
    }
    return false;
  }

  public async createOnboardingRequest(params: CreateOnboardingRequestParams): Promise<KioskOnboardingRequestRecord> {
    const id = params.id || `onboard_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const origin: OnboardingRequestOrigin = params.origin || 'pre_cadastro';
    const now = Date.now();
    const randomSuffix = crypto.randomBytes(2).toString('hex').toUpperCase();
    const protocol = params.protocol || `PP-CAD-${String(now).slice(-6)}-${randomSuffix}`;
    const status: OnboardingRequestStatus = params.status || 'em_analise';
    const documentsJson = params.documents ? JSON.stringify(params.documents) : null;
    const internalNotesJson = params.internalNotes
      ? JSON.stringify([{ id: `note_${now}`, text: params.internalNotes, createdAt: now }])
      : null;

    await this.pool.query(
      `INSERT INTO kiosk_onboarding_requests (
        id, protocol, origin, kiosk_name, legal_name, document_type, document_number,
        beach, cep, street, number, neighborhood, complement, reference_point,
        city, state, region, phone, whatsapp, email, manager_name,
        requested_umbrellas, phone_verified, email_verified, status,
        documents, internal_notes, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11, $12, $13, $14,
        $15, $16, $17, $18, $19, $20, $21,
        $22, $23, $24, $25,
        $26, $27, $28, $29
      )`,
      [
        id,
        protocol,
        origin,
        params.kioskName.trim(),
        params.legalName?.trim() || null,
        params.documentType || null,
        params.documentNumber?.trim() || null,
        params.beach.trim(),
        params.cep?.trim() || null,
        params.street?.trim() || null,
        params.number?.trim() || null,
        params.neighborhood?.trim() || null,
        params.complement?.trim() || null,
        params.referencePoint?.trim() || null,
        params.city.trim(),
        params.state.trim(),
        params.region?.trim() || 'Nordeste',
        params.phone.trim(),
        params.whatsapp?.trim() || null,
        params.email.trim().toLowerCase(),
        params.managerName.trim(),
        params.requestedUmbrellas ?? 20,
        params.phoneVerified ? 1 : 0,
        params.emailVerified ? 1 : 0,
        status,
        documentsJson,
        internalNotesJson,
        now,
        now,
      ]
    );

    return {
      id,
      protocol,
      origin,
      kioskName: params.kioskName.trim(),
      legalName: params.legalName?.trim(),
      documentType: params.documentType,
      documentNumber: params.documentNumber?.trim(),
      beach: params.beach.trim(),
      cep: params.cep?.trim(),
      street: params.street?.trim(),
      number: params.number?.trim(),
      neighborhood: params.neighborhood?.trim(),
      complement: params.complement?.trim(),
      referencePoint: params.referencePoint?.trim(),
      city: params.city.trim(),
      state: params.state.trim(),
      region: params.region?.trim() || 'Nordeste',
      phone: params.phone.trim(),
      whatsapp: params.whatsapp?.trim(),
      email: params.email.trim().toLowerCase(),
      managerName: params.managerName.trim(),
      requestedUmbrellas: params.requestedUmbrellas ?? 20,
      phoneVerified: Boolean(params.phoneVerified),
      emailVerified: Boolean(params.emailVerified),
      status,
      reviewerAdminId: null,
      reviewerNotes: null,
      rejectionReason: null,
      internalNotes: internalNotesJson,
      documents: documentsJson,
      approvedKioskId: null,
      reviewedAt: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  public async getOnboardingRequests(filters?: { status?: OnboardingRequestStatus; query?: string }): Promise<KioskOnboardingRequestRecord[]> {
    let sql = 'SELECT * FROM kiosk_onboarding_requests WHERE 1=1';
    const params: any[] = [];
    let paramIdx = 1;

    if (filters?.status) {
      if (filters.status === 'reprovado' || filters.status === 'rejeitado') {
        sql += " AND (status = 'reprovado' OR status = 'rejeitado')";
      } else {
        sql += ` AND status = $${paramIdx++}`;
        params.push(filters.status);
      }
    }

    if (filters?.query && filters.query.trim()) {
      const q = `%${filters.query.trim().toLowerCase()}%`;
      const qParam = `$${paramIdx++}`;
      sql += ` AND (
        LOWER(kiosk_name) LIKE ${qParam} OR
        LOWER(manager_name) LIKE ${qParam} OR
        LOWER(email) LIKE ${qParam} OR
        LOWER(COALESCE(document_number, '')) LIKE ${qParam} OR
        LOWER(COALESCE(protocol, '')) LIKE ${qParam}
      )`;
      params.push(q);
    }

    sql += ' ORDER BY created_at DESC';
    const res = await this.pool.query(sql, params);
    return res.rows.map((r) => this.mapRowToOnboardingRequest(r));
  }

  public async getOnboardingRequestById(id: string): Promise<KioskOnboardingRequestRecord | null> {
    if (!id) return null;
    const res = await this.pool.query(
      'SELECT * FROM kiosk_onboarding_requests WHERE id = $1 OR protocol = $1',
      [id]
    );
    return res.rows[0] ? this.mapRowToOnboardingRequest(res.rows[0]) : null;
  }

  public async addOnboardingInternalNote(
    requestId: string,
    adminId: string,
    note: string
  ): Promise<KioskOnboardingRequestRecord> {
    const existing = await this.getOnboardingRequestById(requestId);
    if (!existing) {
      throw new Error(`Solicitação de onboarding "${requestId}" não encontrada.`);
    }

    const admin = await this.getAdminById(adminId);
    const now = Date.now();
    let currentNotes: any[] = [];
    try {
      if (existing.internalNotes) {
        currentNotes = JSON.parse(existing.internalNotes);
        if (!Array.isArray(currentNotes)) currentNotes = [];
      }
    } catch {
      currentNotes = [];
    }

    currentNotes.push({
      id: `note_${now}_${crypto.randomBytes(2).toString('hex')}`,
      adminId,
      adminName: admin?.name || 'Administrador',
      text: note.trim(),
      createdAt: now,
    });
    const serializedNotes = JSON.stringify(currentNotes);

    await this.runInTransaction(async (client) => {
      await client.query(
        'UPDATE kiosk_onboarding_requests SET internal_notes = $1, updated_at = $2 WHERE id = $3',
        [serializedNotes, now, existing.id]
      );

      await this.recordAdminAuditLogWithClient(client, {
        adminId,
        adminName: admin?.name || 'Administrador',
        adminEmail: admin?.email || 'admin@praiapay.local',
        targetType: 'onboarding_request',
        targetId: existing.id,
        action: 'add_internal_note',
        newState: { noteCount: currentNotes.length, latestNote: note.trim() },
        justification: 'Registro de observação interna da equipe administrativa',
      });
    });

    const updated = await this.getOnboardingRequestById(existing.id);
    return updated!;
  }

  public async requestOnboardingInfo(params: RequestOnboardingInfoParams): Promise<KioskOnboardingRequestRecord> {
    const { requestId, reviewerAdminId, notes, requestedItems } = params;
    const existing = await this.getOnboardingRequestById(requestId);
    if (!existing) {
      throw new Error(`Solicitação de onboarding "${requestId}" não encontrada.`);
    }

    if (existing.status === 'aprovado') {
      throw new Error('Não é possível solicitar documentos para um quiosque já aprovado.');
    }
    if (existing.status === 'reprovado' || existing.status === 'rejeitado') {
      throw new Error('Não é possível solicitar documentos para uma solicitação reprovada.');
    }

    const admin = await this.getAdminById(reviewerAdminId);
    const now = Date.now();
    const reviewerNotes = notes.trim();

    await this.runInTransaction(async (client) => {
      await client.query(
        `UPDATE kiosk_onboarding_requests
         SET status = 'pendente_documentos', reviewer_admin_id = $1, reviewer_notes = $2, reviewed_at = $3, updated_at = $4
         WHERE id = $5`,
        [reviewerAdminId, reviewerNotes, now, now, existing.id]
      );

      await this.recordAdminAuditLogWithClient(client, {
        adminId: reviewerAdminId,
        adminName: admin?.name || 'Administrador',
        adminEmail: admin?.email || 'admin@praiapay.local',
        targetType: 'onboarding_request',
        targetId: existing.id,
        action: 'request_onboarding_documents',
        previousState: { status: existing.status },
        newState: { status: 'pendente_documentos', notes: reviewerNotes, requestedItems },
        justification: reviewerNotes,
      });
    });

    const updated = await this.getOnboardingRequestById(existing.id);
    return updated!;
  }

  public async rejectOnboardingRequest(params: RejectOnboardingRequestParams): Promise<KioskOnboardingRequestRecord> {
    const { requestId, reviewerAdminId, rejectionReason, notes } = params;
    if (!rejectionReason || !rejectionReason.trim()) {
      throw new Error('Justificativa/motivo da reprovação é obrigatório.');
    }

    const existing = await this.getOnboardingRequestById(requestId);
    if (!existing) {
      throw new Error(`Solicitação de onboarding "${requestId}" não encontrada.`);
    }

    if (existing.status === 'aprovado') {
      throw new Error('Solicitação já aprovada não pode ser reprovada diretamente. Utilize a suspensão do quiosque.');
    }
    if (existing.status === 'reprovado' || existing.status === 'rejeitado') {
      throw new Error('Solicitação já se encontra reprovada.');
    }

    const admin = await this.getAdminById(reviewerAdminId);
    const now = Date.now();

    await this.runInTransaction(async (client) => {
      await client.query(
        `UPDATE kiosk_onboarding_requests
         SET status = 'reprovado', rejection_reason = $1, reviewer_notes = $2, reviewer_admin_id = $3, reviewed_at = $4, updated_at = $5
         WHERE id = $6`,
        [rejectionReason.trim(), notes?.trim() || null, reviewerAdminId, now, now, existing.id]
      );

      await this.recordAdminAuditLogWithClient(client, {
        adminId: reviewerAdminId,
        adminName: admin?.name || 'Administrador',
        adminEmail: admin?.email || 'admin@praiapay.local',
        targetType: 'onboarding_request',
        targetId: existing.id,
        action: 'reject_onboarding_request',
        previousState: { status: existing.status },
        newState: { status: 'reprovado', reason: rejectionReason.trim(), notes: notes?.trim() },
        justification: rejectionReason.trim(),
      });
    });

    const updated = await this.getOnboardingRequestById(existing.id);
    return updated!;
  }

  public async approveOnboardingRequest(params: ApproveOnboardingRequestParams): Promise<ApproveOnboardingResult> {
    const { requestId, reviewerAdminId, notes, managerPassword } = params;
    const existing = await this.getOnboardingRequestById(requestId);
    if (!existing) {
      throw new Error(`Solicitação de onboarding "${requestId}" não encontrada.`);
    }

    if (existing.status === 'aprovado') {
      throw new Error('Solicitação já aprovada anteriormente.');
    }
    if (existing.status === 'reprovado' || existing.status === 'rejeitado') {
      throw new Error('Solicitação reprovada não pode ser aprovada diretamente.');
    }

    const admin = await this.getAdminById(reviewerAdminId);
    const now = Date.now();

    const kioskId = `kiosk-${now}`;
    const cleanInitials = existing.kioskName
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9]/g, '')
      .slice(0, 4)
      .toUpperCase();
    const codeSuffix = crypto.randomInt(100, 1000);
    const kioskCode = `K-${cleanInitials || 'PRAIA'}${codeSuffix}`;
    const username = `gestor_${kioskCode.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()}`;
    const wasGenerated = !managerPassword;
    const effectivePassword = managerPassword || `Pr@ia#${crypto.randomBytes(8).toString('base64url')}!9`;
    const operatorPassHash = hashPassword(effectivePassword);
    const operatorId = `op_${now}_${crypto.randomBytes(3).toString('hex')}`;
    const initialManagerPinVal = crypto.randomInt(100000, 1000000).toString();
    const initialPinHash = hashPin(initialManagerPinVal);

    await this.runInTransaction(async (client) => {
      const fullAddress = existing.street
        ? `${existing.street}, ${existing.number || 'S/N'}${existing.neighborhood ? ` - ${existing.neighborhood}` : ''}`
        : existing.beach;

      await client.query(
        `INSERT INTO kiosks (
          id, code, name, legal_name, document_type, document_number,
          beach, address, cep, street, number, neighborhood, complement, reference_point,
          city, state, phone, whatsapp, email, region,
          total_umbrellas, occupied_umbrellas, active_orders_count, avg_wait_minutes,
          monthly_revenue, monthly_growth_percent, target_growth_percent,
          monetization_model, fixed_monthly_fee, commission_percentage,
          manager_name, rating, status,
          billing_frequency, billing_started_at, billing_status,
          monthly_billing_eligible_at, settlement_mode,
          created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11, $12, $13, $14,
          $15, $16, $17, $18, $19, $20,
          $21, 0, 0, 15,
          0, 0, 20,
          'percentage', 0, 2.0,
          $22, 5.0, 'ativo',
          'quinzenal', $23, 'regular',
          $24, 'fatura_manual',
          $25, $26
        )`,
        [
          kioskId,
          kioskCode,
          existing.kioskName,
          existing.legalName || null,
          existing.documentType || null,
          existing.documentNumber || null,
          existing.beach,
          fullAddress,
          existing.cep || null,
          existing.street || null,
          existing.number || null,
          existing.neighborhood || null,
          existing.complement || null,
          existing.referencePoint || null,
          existing.city,
          existing.state,
          existing.phone,
          existing.whatsapp || null,
          existing.email,
          existing.region || 'Nordeste',
          existing.requestedUmbrellas,
          existing.managerName,
          now,
          calculateMonthlyBillingEligibleAt(now),
          now,
          now,
        ]
      );

      for (let num = 1; num <= existing.requestedUmbrellas; num++) {
        const umbrellaId = `umb_${crypto.randomUUID()}`;
        const qrHash = crypto.createHash('sha256').update(`${kioskId}-${umbrellaId}-${num}-${now}`).digest('hex').slice(0, 16);
        await client.query(
          `INSERT INTO umbrellas (
            kiosk_id, umbrella_number, umbrella_id, qr_code_hash, qr_version, qr_active,
            status, location_enabled, people_count, limit_mode, spending_limit, updated_at
          ) VALUES ($1, $2, $3, $4, 1, 1, 'Livre', 1, 2, 'per_person', 150, $5)`,
          [kioskId, num, umbrellaId, qrHash, now]
        );
      }

      await client.query(
        `INSERT INTO operator_accounts (
          id, kiosk_id, username, password_hash, role, name,
          active, failed_login_attempts, locked_until,
          must_change_password, token_version, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, 'proprietario', $5, 1, 0, 0, 1, 1, $6, $7)`,
        [operatorId, kioskId, username, operatorPassHash, existing.managerName, now, now]
      );

      const attendantId = `att_${now}_${crypto.randomBytes(3).toString('hex')}`;
      await client.query(
        `INSERT INTO attendant_members (
          id, kiosk_id, name, role, status, failed_pin_attempts, locked_until, pin_hash, must_change_pin, created_at, updated_at
        ) VALUES ($1, $2, $3, 'gerente', 'ativo', 0, 0, $4, 1, $5, $6)`,
        [attendantId, kioskId, existing.managerName, initialPinHash, now, now]
      );

      await client.query(
        `UPDATE kiosk_onboarding_requests
         SET status = 'aprovado', approved_kiosk_id = $1, reviewer_admin_id = $2, reviewer_notes = $3, reviewed_at = $4, updated_at = $5
         WHERE id = $6`,
        [kioskId, reviewerAdminId, notes?.trim() || 'Cadastro aprovado e ativado', now, now, existing.id]
      );

      await this.recordAdminAuditLogWithClient(client, {
        adminId: reviewerAdminId,
        adminName: admin?.name || 'Administrador',
        adminEmail: admin?.email || 'admin@praiapay.local',
        targetType: 'onboarding_request',
        targetId: existing.id,
        action: 'approve_and_activate_kiosk',
        previousState: { status: existing.status },
        newState: {
          status: 'aprovado',
          approvedKioskId: kioskId,
          kioskCode,
          operatorUsername: username,
          totalUmbrellas: existing.requestedUmbrellas,
        },
        justification: notes?.trim() || 'Aprovação e ativação operacional do quiosque',
      });
    });

    const updatedRequest = await this.getOnboardingRequestById(existing.id);
    const createdKiosk = await this.getKiosk(kioskId);

    return {
      request: updatedRequest!,
      kiosk: createdKiosk!,
      managerOperator: {
        id: operatorId,
        kioskId,
        username,
        role: 'proprietario',
        name: existing.managerName,
        mustChangePassword: true,
        tokenVersion: 1,
      },
      generatedPassword: wasGenerated ? effectivePassword : undefined,
      initialManagerPin: initialManagerPinVal,
    };
  }

  public async checkPreRegisterRateLimit(ip: string): Promise<boolean> {
    const cleanIp = (ip || '127.0.0.1').trim();
    const now = Date.now();
    const windowMs = 60 * 60 * 1000; // 1 hora
    const cutoff = now - windowMs;

    return this.runInTransaction(async (client) => {
      await client.query('DELETE FROM pre_register_rate_limits WHERE requested_at < $1', [cutoff]);

      const countRes = await client.query(
        'SELECT COUNT(*) as count FROM pre_register_rate_limits WHERE ip = $1 AND requested_at >= $2',
        [cleanIp, cutoff]
      );
      const count = Number(countRes.rows[0]?.count || 0);

      if (count >= 5) {
        return true;
      }

      await client.query(
        'INSERT INTO pre_register_rate_limits (ip, requested_at) VALUES ($1, $2)',
        [cleanIp, now]
      );
      return false;
    });
  }

  public async suspendKiosk(params: SuspendKioskParams): Promise<KioskProfile> {
    const { kioskId, adminId, reason } = params;
    if (!reason || !reason.trim()) {
      throw new Error('Motivo da suspensão é obrigatório.');
    }

    const existingRes = await this.pool.query('SELECT * FROM kiosks WHERE id = $1 AND deleted_at IS NULL', [kioskId]);
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new Error(`Quiosque "${kioskId}" não encontrado.`);
    }

    if (existing.status === 'suspenso') {
      throw new Error('Quiosque já está suspenso.');
    }

    const admin = await this.getAdminById(adminId);
    const now = Date.now();

    await this.runInTransaction(async (client) => {
      await client.query(
        `UPDATE kiosks
         SET status = 'suspenso', suspension_reason = $1, suspended_at = $2, suspended_by_admin_id = $3, updated_at = $4
         WHERE id = $5`,
        [reason.trim(), now, adminId, now, kioskId]
      );

      await client.query(
        `UPDATE kiosk_onboarding_requests
         SET status = 'suspenso', updated_at = $1
         WHERE approved_kiosk_id = $2`,
        [now, kioskId]
      );

      await this.recordAdminAuditLogWithClient(client, {
        adminId,
        adminName: admin?.name || 'Administrador',
        adminEmail: admin?.email || 'admin@praiapay.local',
        targetType: 'kiosk',
        targetId: kioskId,
        action: 'suspend_kiosk',
        previousState: { status: existing.status || 'ativo' },
        newState: { status: 'suspenso', reason: reason.trim() },
        justification: reason.trim(),
      });
    });

    const updated = await this.getKiosk(kioskId);
    return updated!;
  }

  public async reactivateKiosk(params: ReactivateKioskParams): Promise<KioskProfile> {
    const { kioskId, adminId, justification } = params;
    const existingRes = await this.pool.query('SELECT * FROM kiosks WHERE id = $1 AND deleted_at IS NULL', [kioskId]);
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new Error(`Quiosque "${kioskId}" não encontrado.`);
    }

    const admin = await this.getAdminById(adminId);
    const now = Date.now();

    await this.runInTransaction(async (client) => {
      await client.query(
        `UPDATE kiosks
         SET status = 'ativo', suspension_reason = NULL, suspended_at = NULL, suspended_by_admin_id = NULL, updated_at = $1
         WHERE id = $2`,
        [now, kioskId]
      );

      await client.query(
        `UPDATE kiosk_onboarding_requests
         SET status = 'aprovado', updated_at = $1
         WHERE approved_kiosk_id = $2`,
        [now, kioskId]
      );

      await this.recordAdminAuditLogWithClient(client, {
        adminId,
        adminName: admin?.name || 'Administrador',
        adminEmail: admin?.email || 'admin@praiapay.local',
        targetType: 'kiosk',
        targetId: kioskId,
        action: 'reactivate_kiosk',
        previousState: { status: existing.status },
        newState: { status: 'ativo' },
        justification: justification || 'Reativação de quiosque operacional',
      });
    });

    const updated = await this.getKiosk(kioskId);
    return updated!;
  }

  public async recoverKioskAccess(params: {
    kioskId: string;
    adminId: string;
    username?: string;
    password?: string;
    name?: string;
    justification: string;
  }): Promise<{
    kiosk: { id: string; code: string; name: string; status: string };
    operator: OperatorRecord;
    generatedPassword?: string;
    revokedOwnerAccountsCount: number;
    revokedOwnerUsernames: string[];
  }> {
    const kioskId = (params.kioskId || '').trim();
    const adminId = (params.adminId || '').trim();
    const justification = (params.justification || '').trim();

    if (!kioskId) {
      throw new Error('Identificador do quiosque é obrigatório.');
    }
    if (justification.length < 3) {
      throw new Error('A justificativa administrativa é obrigatória (mínimo 3 caracteres).');
    }

    const customUsernameRaw = (params.username || '').trim();
    let requestedUsername: string | null = null;
    if (customUsernameRaw) {
      const normalized = customUsernameRaw.toLowerCase();
      if (!/^[a-z0-9._-]{3,50}$/.test(normalized)) {
        throw new Error(
          'O usuário deve ter entre 3 e 50 caracteres e conter apenas letras minúsculas, números, ponto, hífen ou sublinhado.'
        );
      }
      requestedUsername = normalized;
    }

    const customPassword = typeof params.password === 'string' && params.password.length > 0 ? params.password : null;
    const wasGenerated = customPassword === null;
    let effectivePassword: string;
    if (customPassword !== null) {
      const strength = PostgresOperationsStorage.validatePasswordStrength(customPassword);
      if (!strength.valid) {
        throw new Error(strength.reason || 'A senha informada não atende aos requisitos mínimos de segurança.');
      }
      effectivePassword = customPassword;
    } else {
      effectivePassword = `Pr@ia#9${crypto.randomBytes(9).toString('base64url')}aA!`;
    }

    const operatorPassHash = hashPassword(effectivePassword);
    const admin = await this.getAdminById(adminId);
    const now = Date.now();
    const operatorId = `op_${now}_${crypto.randomBytes(4).toString('hex')}`;

    let resultKiosk = { id: '', code: '', name: '', status: '' };
    let finalUsername = '';
    let ownerName = '';
    let revokedOwnerAccountsCount = 0;
    let revokedOwnerUsernames: string[] = [];

    await this.runInTransaction(async (client) => {
      const existingRes = await client.query(
        'SELECT id, code, name, status, manager_name FROM kiosks WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [kioskId]
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new Error(`Quiosque "${kioskId}" não encontrado.`);
      }

      if (requestedUsername) {
        const dupRes = await client.query(
          'SELECT 1 FROM operator_accounts WHERE LOWER(username) = $1 LIMIT 1',
          [requestedUsername]
        );
        if (dupRes.rows.length > 0) {
          throw new Error(`O usuário "${requestedUsername}" já está em uso. Escolha outro usuário.`);
        }
        finalUsername = requestedUsername;
      } else {
        const cleanCode =
          String(existing.code || 'kiosk')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-zA-Z0-9]/g, '')
            .toLowerCase()
            .slice(0, 24) || 'kiosk';
        let candidate = '';
        for (let attempt = 0; attempt < 10; attempt++) {
          const suffix = crypto.randomBytes(2).toString('hex');
          const tryUser = `gestor_${cleanCode}_${suffix}`;
          const existsRes = await client.query(
            'SELECT 1 FROM operator_accounts WHERE LOWER(username) = $1 LIMIT 1',
            [tryUser]
          );
          if (existsRes.rows.length === 0) {
            candidate = tryUser;
            break;
          }
        }
        if (!candidate) {
          throw new Error('Não foi possível gerar um nome de usuário único. Tente informar um usuário manualmente.');
        }
        finalUsername = candidate;
      }

      ownerName = (params.name || '').trim().slice(0, 120) || String(existing.manager_name || 'Proprietário');

      const previousOwnersRes = await client.query(
        "SELECT id, username, active FROM operator_accounts WHERE kiosk_id = $1 AND role = 'proprietario' FOR UPDATE",
        [kioskId]
      );
      const activeOwners = previousOwnersRes.rows.filter((o: any) => Number(o.active) === 1);
      revokedOwnerAccountsCount = activeOwners.length;
      revokedOwnerUsernames = activeOwners.map((o: any) => String(o.username));

      await client.query(
        "UPDATE operator_accounts SET active = 0, token_version = token_version + 1, updated_at = $1 WHERE kiosk_id = $2 AND role = 'proprietario'",
        [now, kioskId]
      );

      await client.query(
        `INSERT INTO operator_accounts (
          id, kiosk_id, username, password_hash, role, name,
          active, failed_login_attempts, locked_until,
          must_change_password, token_version, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, 'proprietario', $5, 1, 0, 0, 1, 1, $6, $7)`,
        [operatorId, kioskId, finalUsername, operatorPassHash, ownerName, now, now]
      );

      resultKiosk = {
        id: String(existing.id),
        code: String(existing.code || ''),
        name: String(existing.name || ''),
        status: String(existing.status || 'ativo'),
      };

      await this.recordAdminAuditLogWithClient(client, {
        adminId,
        adminName: admin?.name || 'Administrador',
        adminEmail: admin?.email || 'admin@praiapay.local',
        targetType: 'kiosk',
        targetId: kioskId,
        action: 'recover_kiosk_access',
        previousState: {
          revokedOwnerCount: revokedOwnerAccountsCount,
          revokedOwnerIds: activeOwners.map((o: any) => String(o.id)),
          revokedOwnerUsernames,
        },
        newState: {
          newOperatorId: operatorId,
          newOperatorUsername: finalUsername,
          role: 'proprietario',
          mustChangePassword: true,
          kioskStatusPreserved: resultKiosk.status,
        },
        justification: justification.slice(0, 500),
      });
    });

    return {
      kiosk: resultKiosk,
      operator: {
        id: operatorId,
        kioskId: resultKiosk.id,
        username: finalUsername,
        role: 'proprietario',
        name: ownerName,
        mustChangePassword: true,
        tokenVersion: 1,
      },
      generatedPassword: wasGenerated ? effectivePassword : undefined,
      revokedOwnerAccountsCount,
      revokedOwnerUsernames,
    };
  }

  public async getAdminAuditLogs(filters?: {
    adminId?: string;
    targetType?: string;
    targetId?: string;
    limit?: number;
  }): Promise<AdminAuditLogRecord[]> {
    let sql = 'SELECT * FROM admin_audit_log WHERE 1=1';
    const params: any[] = [];
    let paramIdx = 1;

    if (filters?.adminId) {
      sql += ` AND admin_id = $${paramIdx++}`;
      params.push(filters.adminId);
    }
    if (filters?.targetType) {
      sql += ` AND target_type = $${paramIdx++}`;
      params.push(filters.targetType);
    }
    if (filters?.targetId) {
      sql += ` AND target_id = $${paramIdx++}`;
      params.push(filters.targetId);
    }

    const limit = Math.min(Math.max(1, Number(filters?.limit || 100)), 500);
    sql += ` ORDER BY created_at DESC LIMIT $${paramIdx++}`;
    params.push(limit);

    const res = await this.pool.query(sql, params);
    return res.rows.map((r) => this.mapRowToAdminAudit(r));
  }

  // ==========================================================================
  // MOTOR DE COBRANÇA QUINZENAL (ETAPA B)
  // ==========================================================================

  private mapRowToBillingCycle(row: any): KioskBillingCycleRecord {
    return {
      id: String(row.id),
      kioskId: String(row.kiosk_id),
      cycleKey: String(row.cycle_key),
      billingFrequency: row.billing_frequency === 'mensal' ? 'mensal' : 'quinzenal',
      periodStartDate: String(row.period_start_date),
      periodEndDate: String(row.period_end_date),
      periodStartMs: Number(row.period_start_ms),
      periodEndMs: Number(row.period_end_ms),
      issuedDate: String(row.issued_date),
      issuedAt: Number(row.issued_at),
      dueDate: String(row.due_date),
      dueAt: Number(row.due_at),
      salesCount: Number(row.sales_count || 0),
      productsSubtotal: Number(row.products_subtotal || 0),
      tipsExcludedTotal: Number(row.tips_excluded_total || 0),
      cancelledExcludedCount: Number(row.cancelled_excluded_count || 0),
      cancelledExcludedTotal: Number(row.cancelled_excluded_total || 0),
      commissionPercentage: resolveKioskCommissionPercentage(row.commission_percentage),
      grossCommissionDue: Number(row.gross_commission_due || 0),
      alreadySplitAmount: Number(row.already_split_amount || 0),
      netCommissionDue: Number(row.net_commission_due || 0),
      paidAmount: Number(row.paid_amount || 0),
      remainingAmount: Number(row.remaining_amount || 0),
      status: String(row.status) as BillingCycleStatus,
      settlementMode:
        row.settlement_mode === 'split_automatico' ? 'split_automatico' : 'fatura_manual',
      paidAt: row.paid_at !== null && row.paid_at !== undefined ? Number(row.paid_at) : null,
      suspendedAt:
        row.suspended_at !== null && row.suspended_at !== undefined ? Number(row.suspended_at) : null,
      notes: row.notes !== null && row.notes !== undefined ? String(row.notes) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  public async getKioskBillingMetadata(kioskId: string): Promise<KioskBillingMetadata | null> {
    const cleanId = String(kioskId || '').trim();
    if (!cleanId) return null;
    const res = await this.pool.query(
      `SELECT id, commission_percentage, billing_frequency, billing_started_at, billing_status,
              monthly_billing_eligible_at, monthly_eligibility_reviewed_at, settlement_mode,
              status, deleted_at, created_at
       FROM kiosks
       WHERE id = $1`,
      [cleanId]
    );
    const row = res.rows[0];
    if (!row) return null;

    const billingStartedAt =
      row.billing_started_at !== null && row.billing_started_at !== undefined
        ? Number(row.billing_started_at)
        : Number(row.created_at || Date.now());
    const monthlyBillingEligibleAt =
      row.monthly_billing_eligible_at !== null && row.monthly_billing_eligible_at !== undefined
        ? Number(row.monthly_billing_eligible_at)
        : calculateMonthlyBillingEligibleAt(billingStartedAt);

    return {
      kioskId: String(row.id),
      commissionPercentage: resolveKioskCommissionPercentage(row.commission_percentage),
      billingFrequency: row.billing_frequency === 'mensal' ? 'mensal' : 'quinzenal',
      billingStartedAt,
      billingStatus: (row.billing_status || 'regular') as KioskBillingStatus,
      monthlyBillingEligibleAt,
      monthlyEligibilityReviewedAt:
        row.monthly_eligibility_reviewed_at !== null && row.monthly_eligibility_reviewed_at !== undefined
          ? Number(row.monthly_eligibility_reviewed_at)
          : null,
      settlementMode:
        row.settlement_mode === 'split_automatico' ? 'split_automatico' : 'fatura_manual',
      operationalStatus: String(row.status || 'ativo'),
      deletedAt: row.deleted_at !== null && row.deleted_at !== undefined ? Number(row.deleted_at) : null,
    };
  }

  public async listKioskIdsForBilling(options?: {
    periodStartDate?: string;
    periodEndDate?: string;
  }): Promise<string[]> {
    const start = options?.periodStartDate?.trim();
    const end = options?.periodEndDate?.trim();

    if (start && end) {
      const res = await this.pool.query(
        `SELECT id FROM kiosks WHERE deleted_at IS NULL
         UNION
         SELECT DISTINCT kiosk_id AS id FROM daily_closings WHERE date >= $1 AND date <= $2
         ORDER BY id ASC`,
        [start, end]
      );
      return res.rows.map((r) => String(r.id));
    }

    const res = await this.pool.query(
      'SELECT id FROM kiosks WHERE deleted_at IS NULL ORDER BY id ASC'
    );
    return res.rows.map((r) => String(r.id));
  }

  public async upsertBillingCycleAtomic(
    params: UpsertBillingCycleParams
  ): Promise<UpsertBillingCycleOutcome> {
    const cleanKioskId = String(params.kioskId || '').trim();
    const cleanCycleKey = String(params.cycleKey || '').trim();
    if (!cleanKioskId || !cleanCycleKey) {
      throw new Error('kioskId e cycleKey são obrigatórios para consolidar ciclo de cobrança.');
    }

    return this.runInTransaction(async (client) => {
      const kioskRes = await client.query(
        `SELECT id, commission_percentage, billing_frequency, billing_started_at, billing_status,
                monthly_billing_eligible_at, monthly_eligibility_reviewed_at, settlement_mode,
                status, deleted_at, created_at
         FROM kiosks
         WHERE id = $1
         FOR UPDATE`,
        [cleanKioskId]
      );
      const kioskRow = kioskRes.rows[0];
      if (!kioskRow) {
        throw new Error(`Quiosque "${cleanKioskId}" não encontrado para geração de ciclo.`);
      }

      const existingRes = await client.query(
        'SELECT * FROM kiosk_billing_cycles WHERE kiosk_id = $1 AND cycle_key = $2 FOR UPDATE',
        [cleanKioskId, cleanCycleKey]
      );
      const existingCycle = existingRes.rows[0] || null;

      if (!existingCycle) {
        const overlapRes = await client.query(
          `SELECT cycle_key, period_start_date, period_end_date
           FROM kiosk_billing_cycles
           WHERE kiosk_id = $1
             AND status != 'cancelado'
             AND period_start_date <= $2
             AND period_end_date >= $3
           LIMIT 1`,
          [cleanKioskId, params.periodEndDate, params.periodStartDate]
        );
        const overlapCycle = overlapRes.rows[0];
        if (overlapCycle) {
          throw new Error(
            `Conflito de período de cobrança: já existe ciclo (${overlapCycle.cycle_key}: ${overlapCycle.period_start_date} a ${overlapCycle.period_end_date}) sobrepondo ${params.periodStartDate} a ${params.periodEndDate}.`
          );
        }

        const linkedClosingRes = await client.query(
          `SELECT id, billing_cycle_id
           FROM daily_closings
           WHERE kiosk_id = $1
             AND date >= $2
             AND date <= $3
             AND billing_cycle_id IS NOT NULL
           LIMIT 1`,
          [cleanKioskId, params.periodStartDate, params.periodEndDate]
        );
        const linkedClosingConflict = linkedClosingRes.rows[0];
        if (linkedClosingConflict) {
          throw new Error(
            `Conflito de período de cobrança: existem fechamentos em ${params.periodStartDate}..${params.periodEndDate} já vinculados ao ciclo ${linkedClosingConflict.billing_cycle_id}.`
          );
        }
      }

      const kioskBillingFrequency: BillingFrequency =
        kioskRow.billing_frequency === 'mensal' ? 'mensal' : 'quinzenal';
      const cycleBillingFrequency: BillingFrequency = params.billingFrequency || 'quinzenal';
      const commissionPct = resolveKioskCommissionPercentage(kioskRow.commission_percentage);
      const settlementMode: BillingSettlementMode =
        kioskRow.settlement_mode === 'split_automatico' ? 'split_automatico' : 'fatura_manual';
      const billingStartedAt =
        kioskRow.billing_started_at !== null && kioskRow.billing_started_at !== undefined
          ? Number(kioskRow.billing_started_at)
          : Number(kioskRow.created_at || Date.now());
      const monthlyBillingEligibleAt =
        kioskRow.monthly_billing_eligible_at !== null && kioskRow.monthly_billing_eligible_at !== undefined
          ? Number(kioskRow.monthly_billing_eligible_at)
          : calculateMonthlyBillingEligibleAt(billingStartedAt);
      const nowMs = params.nowMs ?? Date.now();
      const asOfMs = params.asOfMs ?? Date.parse(`${params.asOfDate}T12:00:00.000-03:00`);
      const monthlyEvaluationEligible =
        kioskBillingFrequency === 'quinzenal' && asOfMs >= monthlyBillingEligibleAt;

      const closingRes = existingCycle
        ? await client.query(
            `SELECT id, date, day_sales_subtotal, day_tips_collected, payment_status,
                    settlement_mode, split_reference_id, billing_cycle_id, closed_at
             FROM daily_closings
             WHERE kiosk_id = $1
               AND ((date >= $2 AND date <= $3 AND billing_cycle_id IS NULL) OR billing_cycle_id = $4)
             ORDER BY closed_at ASC, id ASC`,
            [cleanKioskId, params.periodStartDate, params.periodEndDate, existingCycle.id]
          )
        : await client.query(
            `SELECT id, date, day_sales_subtotal, day_tips_collected, payment_status,
                    settlement_mode, split_reference_id, billing_cycle_id, closed_at
             FROM daily_closings
             WHERE kiosk_id = $1
               AND date >= $2
               AND date <= $3
               AND billing_cycle_id IS NULL
             ORDER BY closed_at ASC, id ASC`,
            [cleanKioskId, params.periodStartDate, params.periodEndDate]
          );

      let salesCount = 0;
      let productsSubtotalCents = 0;
      let tipsExcludedCents = 0;
      let cancelledExcludedCount = 0;
      let cancelledExcludedCents = 0;
      let splitEligibleSubtotalCents = 0;
      const closingIdsToLink: string[] = [];

      for (const r of closingRes.rows) {
        const paymentStatus = String(r.payment_status || 'pago').trim().toLowerCase();
        const subCents = Math.max(0, toCents(Number(r.day_sales_subtotal || 0)));
        const tipCents = Math.max(0, toCents(Number(r.day_tips_collected || 0)));

        if (paymentStatus === 'pago') {
          salesCount += 1;
          productsSubtotalCents += subCents;
          tipsExcludedCents += tipCents;
          if (r.settlement_mode === 'split_automatico' && r.split_reference_id) {
            splitEligibleSubtotalCents += subCents;
          }
        } else {
          cancelledExcludedCount += 1;
          cancelledExcludedCents += subCents;
        }

        if (!r.billing_cycle_id) {
          closingIdsToLink.push(String(r.id));
        }
      }

      const productsSubtotal = fromCents(productsSubtotalCents);
      const tipsExcludedTotal = fromCents(tipsExcludedCents);
      const cancelledExcludedTotal = fromCents(cancelledExcludedCents);
      const grossCommissionDue = calculateCommission(productsSubtotal, commissionPct);
      const grossCommissionCents = toCents(grossCommissionDue);
      const rawSplitCommissionCents =
        splitEligibleSubtotalCents > 0
          ? toCents(calculateCommission(fromCents(splitEligibleSubtotalCents), commissionPct))
          : 0;
      const alreadySplitCents = Math.min(grossCommissionCents, rawSplitCommissionCents);
      const alreadySplitAmount = fromCents(alreadySplitCents);
      const netCommissionCents = Math.max(0, grossCommissionCents - alreadySplitCents);
      const netCommissionDue = fromCents(netCommissionCents);

      let paidCents = 0;
      let latestPaymentAt: number | null = null;
      if (existingCycle) {
        const paymentRes = await client.query(
          `SELECT amount, paid_at
           FROM kiosk_billing_payments
           WHERE cycle_id = $1 AND status = 'confirmado'`,
          [existingCycle.id]
        );
        for (const p of paymentRes.rows) {
          paidCents += Math.max(0, toCents(Number(p.amount || 0)));
          const pTime = Number(p.paid_at || 0);
          if (pTime > 0 && (latestPaymentAt === null || pTime > latestPaymentAt)) {
            latestPaymentAt = pTime;
          }
        }
      }

      const paidAmount = fromCents(paidCents);
      const remainingCents = Math.max(0, netCommissionCents - paidCents);
      const remainingAmount = fromCents(remainingCents);

      const issuedAt = Date.parse(`${params.issuedDate}T00:00:00.000-03:00`);
      const dueAt = Date.parse(`${params.dueDate}T23:59:59.999-03:00`);

      const nextStatus = resolveBiweeklyCycleStatus({
        periodEndDate: params.periodEndDate,
        dueDate: params.dueDate,
        asOfDate: params.asOfDate,
        salesCount,
        netCommissionDue,
        paidAmount,
        existingStatus: existingCycle?.status || null,
      });

      const nextPaidAt =
        nextStatus === 'pago'
          ? latestPaymentAt ||
            (existingCycle?.paid_at !== null && existingCycle?.paid_at !== undefined
              ? Number(existingCycle.paid_at)
              : null) ||
            nowMs
          : null;

      const nextNotes =
        params.notes !== undefined
          ? params.notes
          : existingCycle?.notes !== undefined
            ? existingCycle.notes
            : null;

      let cycleId: string;
      let created = false;
      let updated = false;

      if (!existingCycle) {
        cycleId = `bcyc_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
        await client.query(
          `INSERT INTO kiosk_billing_cycles (
            id, kiosk_id, cycle_key, billing_frequency,
            period_start_date, period_end_date, period_start_ms, period_end_ms,
            issued_date, issued_at, due_date, due_at,
            sales_count, products_subtotal, tips_excluded_total,
            cancelled_excluded_count, cancelled_excluded_total,
            commission_percentage, gross_commission_due, already_split_amount,
            net_commission_due, paid_amount, remaining_amount,
            status, settlement_mode, paid_at, suspended_at, notes, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4,
            $5, $6, $7, $8,
            $9, $10, $11, $12,
            $13, $14, $15,
            $16, $17,
            $18, $19, $20,
            $21, $22, $23,
            $24, $25, $26, NULL, $27, $28, $29
          )`,
          [
            cycleId,
            cleanKioskId,
            cleanCycleKey,
            cycleBillingFrequency,
            params.periodStartDate,
            params.periodEndDate,
            params.periodStartMs,
            params.periodEndMs,
            params.issuedDate,
            issuedAt,
            params.dueDate,
            dueAt,
            salesCount,
            productsSubtotal.toFixed(2),
            tipsExcludedTotal.toFixed(2),
            cancelledExcludedCount,
            cancelledExcludedTotal.toFixed(2),
            commissionPct.toFixed(2),
            grossCommissionDue.toFixed(2),
            alreadySplitAmount.toFixed(2),
            netCommissionDue.toFixed(2),
            paidAmount.toFixed(2),
            remainingAmount.toFixed(2),
            nextStatus,
            settlementMode,
            nextPaidAt,
            nextNotes,
            nowMs,
            nowMs,
          ]
        );
        created = true;
      } else {
        cycleId = String(existingCycle.id);
        const hasDiff =
          Number(existingCycle.sales_count || 0) !== salesCount ||
          toCents(Number(existingCycle.products_subtotal || 0)) !== productsSubtotalCents ||
          toCents(Number(existingCycle.tips_excluded_total || 0)) !== tipsExcludedCents ||
          Number(existingCycle.cancelled_excluded_count || 0) !== cancelledExcludedCount ||
          toCents(Number(existingCycle.cancelled_excluded_total || 0)) !== cancelledExcludedCents ||
          Math.round(Number(existingCycle.commission_percentage || 0) * 100) !==
            Math.round(commissionPct * 100) ||
          toCents(Number(existingCycle.gross_commission_due || 0)) !== grossCommissionCents ||
          toCents(Number(existingCycle.already_split_amount || 0)) !== alreadySplitCents ||
          toCents(Number(existingCycle.net_commission_due || 0)) !== netCommissionCents ||
          toCents(Number(existingCycle.paid_amount || 0)) !== paidCents ||
          toCents(Number(existingCycle.remaining_amount || 0)) !== remainingCents ||
          String(existingCycle.status) !== nextStatus ||
          String(existingCycle.settlement_mode || 'fatura_manual') !== settlementMode ||
          Number(existingCycle.paid_at || 0) !== Number(nextPaidAt || 0) ||
          (existingCycle.notes ?? null) !== (nextNotes ?? null);

        if (hasDiff) {
          await client.query(
            `UPDATE kiosk_billing_cycles
             SET sales_count = $1,
                 products_subtotal = $2,
                 tips_excluded_total = $3,
                 cancelled_excluded_count = $4,
                 cancelled_excluded_total = $5,
                 commission_percentage = $6,
                 gross_commission_due = $7,
                 already_split_amount = $8,
                 net_commission_due = $9,
                 paid_amount = $10,
                 remaining_amount = $11,
                 status = $12,
                 settlement_mode = $13,
                 paid_at = $14,
                 notes = $15,
                 updated_at = $16
             WHERE id = $17`,
            [
              salesCount,
              productsSubtotal.toFixed(2),
              tipsExcludedTotal.toFixed(2),
              cancelledExcludedCount,
              cancelledExcludedTotal.toFixed(2),
              commissionPct.toFixed(2),
              grossCommissionDue.toFixed(2),
              alreadySplitAmount.toFixed(2),
              netCommissionDue.toFixed(2),
              paidAmount.toFixed(2),
              remainingAmount.toFixed(2),
              nextStatus,
              settlementMode,
              nextPaidAt,
              nextNotes,
              nowMs,
              cycleId,
            ]
          );
          updated = true;
        }
      }

      if (closingIdsToLink.length > 0) {
        await client.query(
          `UPDATE daily_closings
           SET billing_cycle_id = $1
           WHERE kiosk_id = $2 AND billing_cycle_id IS NULL AND id = ANY($3::text[])`,
          [cycleId, cleanKioskId, closingIdsToLink]
        );
        if (!created) updated = true;
      }

      const savedRes = await client.query('SELECT * FROM kiosk_billing_cycles WHERE id = $1', [
        cycleId,
      ]);

      return {
        cycle: this.mapRowToBillingCycle(savedRes.rows[0]),
        created,
        updated,
        linkedClosingIds: closingIdsToLink,
        kioskBillingFrequency,
        monthlyBillingEligibleAt,
        monthlyEvaluationEligible,
      };
    });
  }

  public async recalculateBillingCycleStatusesAtomic(params?: {
    kioskId?: string;
    cycleKey?: string;
    asOfDate?: string;
    asOfMs?: number;
    syncKioskBillingStatus?: boolean;
  }): Promise<RefreshBillingCycleStatusesOutcome> {
    const nowMs = params?.asOfMs ?? Date.now();
    const asOfDate = params?.asOfDate?.trim() || getBrazilDateStr(nowMs);

    return this.runInTransaction(async (client) => {
      let sql = "SELECT * FROM kiosk_billing_cycles WHERE status != 'cancelado'";
      const queryParams: any[] = [];
      let idx = 1;

      if (params?.kioskId) {
        sql += ` AND kiosk_id = $${idx++}`;
        queryParams.push(params.kioskId.trim());
      }
      if (params?.cycleKey) {
        sql += ` AND cycle_key = $${idx++}`;
        queryParams.push(params.cycleKey.trim());
      }
      sql += ' ORDER BY period_start_date ASC, id ASC FOR UPDATE';

      const cyclesRes = await client.query(sql, queryParams);
      let updatedCount = 0;
      const resultCycles: KioskBillingCycleRecord[] = [];

      for (const row of cyclesRes.rows) {
        const payRes = await client.query(
          "SELECT amount, paid_at FROM kiosk_billing_payments WHERE cycle_id = $1 AND status = 'confirmado'",
          [row.id]
        );

        let paidCents = 0;
        let latestPaymentAt: number | null = null;
        for (const p of payRes.rows) {
          paidCents += Math.max(0, toCents(Number(p.amount || 0)));
          const pTime = Number(p.paid_at || 0);
          if (pTime > 0 && (latestPaymentAt === null || pTime > latestPaymentAt)) {
            latestPaymentAt = pTime;
          }
        }

        const netCommissionDue = Number(row.net_commission_due || 0);
        const netCents = Math.max(0, toCents(netCommissionDue));
        const paidAmount = fromCents(paidCents);
        const remainingCents = Math.max(0, netCents - paidCents);
        const remainingAmount = fromCents(remainingCents);

        const baseNextStatus = resolveBiweeklyCycleStatus({
          periodEndDate: String(row.period_end_date),
          dueDate: String(row.due_date),
          asOfDate,
          salesCount: Number(row.sales_count || 0),
          netCommissionDue,
          paidAmount,
          existingStatus: row.status,
        });

        const nextStatus: BillingCycleStatus =
          row.status === 'inadimplente_suspenso' &&
          remainingCents > 0 &&
          isCycleEligibleForDelinquencySuspension({
            status: row.status,
            remainingAmount,
            dueDate: String(row.due_date),
            asOfDate,
          })
            ? 'inadimplente_suspenso'
            : baseNextStatus;

        const nextPaidAt =
          nextStatus === 'pago'
            ? latestPaymentAt ||
              (row.paid_at !== null && row.paid_at !== undefined ? Number(row.paid_at) : null) ||
              nowMs
            : null;

        const changed =
          String(row.status) !== nextStatus ||
          toCents(Number(row.paid_amount || 0)) !== paidCents ||
          toCents(Number(row.remaining_amount || 0)) !== remainingCents ||
          Number(row.paid_at || 0) !== Number(nextPaidAt || 0);

        if (changed) {
          const updRes = await client.query(
            `UPDATE kiosk_billing_cycles
             SET paid_amount = $1,
                 remaining_amount = $2,
                 status = $3,
                 paid_at = $4,
                 updated_at = $5
             WHERE id = $6
             RETURNING *`,
            [paidAmount.toFixed(2), remainingAmount.toFixed(2), nextStatus, nextPaidAt, nowMs, row.id]
          );
          updatedCount += 1;
          resultCycles.push(this.mapRowToBillingCycle(updRes.rows[0]));
        } else {
          resultCycles.push(this.mapRowToBillingCycle(row));
        }
      }

      if (params?.syncKioskBillingStatus) {
        const touchedKioskIds = new Set<string>();
        for (const c of resultCycles) {
          touchedKioskIds.add(c.kioskId);
        }

        for (const kId of touchedKioskIds) {
          const kRes = await client.query(
            'SELECT id, billing_status, status FROM kiosks WHERE id = $1',
            [kId]
          );
          const kioskRow = kRes.rows[0];
          if (!kioskRow || kioskRow.billing_status === 'suspenso_inadimplencia' || kioskRow.status === 'suspenso') {
            continue;
          }
          const allCyclesRes = await client.query(
            "SELECT * FROM kiosk_billing_cycles WHERE kiosk_id = $1 AND status != 'cancelado'",
            [kId]
          );
          const allKioskCycles = allCyclesRes.rows.map((r: any) => this.mapRowToBillingCycle(r));
          const rawAggregate = resolveKioskAggregateBillingStatus(allKioskCycles, asOfDate);
          const safePreSuspensionStatus: KioskBillingStatus =
            rawAggregate === 'suspenso_inadimplencia' ? 'em_atraso' : rawAggregate;
          if ((kioskRow.billing_status || 'regular') !== safePreSuspensionStatus) {
            await client.query(
              'UPDATE kiosks SET billing_status = $1 WHERE id = $2',
              [safePreSuspensionStatus, kId]
            );
          }
        }
      }

      return {
        evaluatedCount: cyclesRes.rows.length,
        updatedCount,
        cycles: resultCycles,
      };
    });
  }

  public async getBillingCycles(filters?: {
    kioskId?: string;
    cycleKey?: string;
    status?: BillingCycleStatus;
    limit?: number;
  }): Promise<KioskBillingCycleRecord[]> {
    let sql = 'SELECT * FROM kiosk_billing_cycles WHERE 1=1';
    const params: any[] = [];
    let idx = 1;

    if (filters?.kioskId) {
      sql += ` AND kiosk_id = $${idx++}`;
      params.push(filters.kioskId.trim());
    }
    if (filters?.cycleKey) {
      sql += ` AND cycle_key = $${idx++}`;
      params.push(filters.cycleKey.trim());
    }
    if (filters?.status) {
      sql += ` AND status = $${idx++}`;
      params.push(filters.status);
    }

    const limit = Math.min(Math.max(1, Number(filters?.limit || 100)), 500);
    sql += ` ORDER BY period_start_date DESC, created_at DESC LIMIT $${idx++}`;
    params.push(limit);

    const res = await this.pool.query(sql, params);
    return res.rows.map((r) => this.mapRowToBillingCycle(r));
  }

  public async getBillingCycleById(cycleId: string): Promise<KioskBillingCycleRecord | null> {
    const cleanId = String(cycleId || '').trim();
    if (!cleanId) return null;
    const res = await this.pool.query('SELECT * FROM kiosk_billing_cycles WHERE id = $1', [
      cleanId,
    ]);
    return res.rows[0] ? this.mapRowToBillingCycle(res.rows[0]) : null;
  }

  public async getBillingCycleByKioskAndKey(
    kioskId: string,
    cycleKey: string
  ): Promise<KioskBillingCycleRecord | null> {
    const cleanKiosk = String(kioskId || '').trim();
    const cleanKey = String(cycleKey || '').trim();
    if (!cleanKiosk || !cleanKey) return null;
    const res = await this.pool.query(
      'SELECT * FROM kiosk_billing_cycles WHERE kiosk_id = $1 AND cycle_key = $2',
      [cleanKiosk, cleanKey]
    );
    return res.rows[0] ? this.mapRowToBillingCycle(res.rows[0]) : null;
  }

  public async getBillingCycleClosings(cycleId: string): Promise<BillingCycleClosingItem[]> {
    const cleanId = String(cycleId || '').trim();
    if (!cleanId) return [];
    const res = await this.pool.query(
      `SELECT id, date, umbrella_number, day_sales_subtotal, day_tips_collected,
              commission_percentage, commission_due, payment_status, settlement_mode,
              split_reference_id, closed_at
       FROM daily_closings
       WHERE billing_cycle_id = $1
       ORDER BY closed_at ASC, id ASC`,
      [cleanId]
    );

    return res.rows.map((r) => ({
      id: String(r.id),
      date: String(r.date),
      umbrellaNumber:
        r.umbrella_number !== null && r.umbrella_number !== undefined
          ? Number(r.umbrella_number)
          : null,
      daySalesSubtotal: Number(r.day_sales_subtotal || 0),
      dayTipsCollected: Number(r.day_tips_collected || 0),
      commissionPercentage: resolveKioskCommissionPercentage(r.commission_percentage),
      commissionDue: Number(r.commission_due || 0),
      paymentStatus: (r.payment_status || 'pago') as DailyClosingPaymentStatus,
      settlementMode:
        r.settlement_mode === 'split_automatico' ? 'split_automatico' : 'fatura_manual',
      splitReferenceId: r.split_reference_id ? String(r.split_reference_id) : null,
      closedAt: Number(r.closed_at),
    }));
  }

  // ==========================================================================
  // SUSPENSÃO SELETIVA POR INADIMPLÊNCIA E REATIVAÇÃO AUTOMÁTICA (ETAPA C)
  // ==========================================================================

  private mapRowToBillingPayment(row: any): KioskBillingPaymentRecord {
    return {
      id: String(row.id),
      cycleId: String(row.cycle_id),
      kioskId: String(row.kiosk_id),
      idempotencyKey: String(row.idempotency_key),
      amount: Number(row.amount || 0),
      paymentMethod: (row.payment_method || 'pix') as BillingPaymentMethod,
      paymentReference: row.payment_reference ? String(row.payment_reference) : null,
      status: (row.status || 'confirmado') as BillingPaymentStatus,
      paidAt: Number(row.paid_at),
      recordedByAdminId: row.recorded_by_admin_id ? String(row.recorded_by_admin_id) : null,
      recordedByAdminName: row.recorded_by_admin_name ? String(row.recorded_by_admin_name) : null,
      notes: row.notes ? String(row.notes) : null,
      reversedAt:
        row.reversed_at !== null && row.reversed_at !== undefined ? Number(row.reversed_at) : null,
      reversalReason: row.reversal_reason ? String(row.reversal_reason) : null,
      createdAt: Number(row.created_at),
    };
  }

  private async getConfirmedPaymentTotalsPg(
    queryable: pg.Pool | pg.PoolClient,
    cycleId: string
  ): Promise<{ paidCents: number; latestPaymentAt: number | null }> {
    const payRes = await queryable.query(
      "SELECT amount, paid_at FROM kiosk_billing_payments WHERE cycle_id = $1 AND status = 'confirmado'",
      [cycleId]
    );
    let paidCents = 0;
    let latestPaymentAt: number | null = null;
    for (const p of payRes.rows) {
      paidCents += Math.max(0, toCents(Number(p.amount || 0)));
      const pTime = Number(p.paid_at || 0);
      if (pTime > 0 && (latestPaymentAt === null || pTime > latestPaymentAt)) {
        latestPaymentAt = pTime;
      }
    }
    return { paidCents, latestPaymentAt };
  }

  public async findDelinquentKiosksEligibleForSuspension(params?: {
    kioskId?: string;
    asOfDate?: string;
    asOfMs?: number;
    suspensionDays?: number;
  }): Promise<DelinquentKioskEligibility[]> {
    const nowMs = params?.asOfMs ?? Date.now();
    const asOfDate = params?.asOfDate?.trim() || getBrazilDateStr(nowMs);
    const suspensionDays = Math.max(
      1,
      Math.floor(params?.suspensionDays ?? DEFAULT_DELINQUENCY_SUSPENSION_DAYS)
    );

    let kioskSql =
      'SELECT id, code, name, status, billing_status FROM kiosks WHERE deleted_at IS NULL';
    const kioskParams: any[] = [];
    if (params?.kioskId) {
      kioskSql += ' AND id = $1';
      kioskParams.push(params.kioskId.trim());
    }
    kioskSql += ' ORDER BY name ASC, id ASC';

    const kioskRes = await this.pool.query(kioskSql, kioskParams);
    const results: DelinquentKioskEligibility[] = [];

    for (const kRow of kioskRes.rows) {
      const cycleRes = await this.pool.query(
        `SELECT * FROM kiosk_billing_cycles
         WHERE kiosk_id = $1 AND status != 'cancelado'
         ORDER BY due_date ASC, id ASC`,
        [kRow.id]
      );

      const eligibleCycles: DelinquentCycleSummary[] = [];
      let totalRemainingCents = 0;
      let maxDaysPastDue = 0;
      let oldestDueDate = '';

      for (const cRow of cycleRes.rows) {
        const { paidCents } = await this.getConfirmedPaymentTotalsPg(this.pool, String(cRow.id));
        const netCommissionDue = Number(cRow.net_commission_due || 0);
        const netCents = Math.max(0, toCents(netCommissionDue));
        const remainingCents = Math.max(0, netCents - paidCents);
        const remainingAmount = fromCents(remainingCents);
        const dueDate = String(cRow.due_date);

        if (
          !isCycleEligibleForDelinquencySuspension({
            status: String(cRow.status),
            remainingAmount,
            dueDate,
            asOfDate,
            suspensionDays,
          })
        ) {
          continue;
        }

        const daysPastDue = calculateDaysPastDue(dueDate, asOfDate);
        eligibleCycles.push({
          cycleId: String(cRow.id),
          cycleKey: String(cRow.cycle_key),
          dueDate,
          daysPastDue,
          netCommissionDue,
          paidAmount: fromCents(paidCents),
          remainingAmount,
          currentStatus: String(cRow.status) as BillingCycleStatus,
        });

        totalRemainingCents += remainingCents;
        if (daysPastDue > maxDaysPastDue) maxDaysPastDue = daysPastDue;
        if (!oldestDueDate || dueDate < oldestDueDate) oldestDueDate = dueDate;
      }

      if (eligibleCycles.length > 0) {
        results.push({
          kioskId: String(kRow.id),
          kioskCode: String(kRow.code),
          kioskName: String(kRow.name),
          currentOperationalStatus: String(kRow.status || 'ativo'),
          currentBillingStatus: (kRow.billing_status || 'regular') as KioskBillingStatus,
          alreadySuspendedForDelinquency:
            String(kRow.status || '') === 'suspenso' &&
            String(kRow.billing_status || '') === 'suspenso_inadimplencia',
          eligibleCycles,
          totalOverdueRemaining: fromCents(totalRemainingCents),
          maxDaysPastDue,
          oldestDueDate,
        });
      }
    }

    return results;
  }

  public async suspendKioskForDelinquencyAtomic(
    params: SuspendKioskDelinquencyParams
  ): Promise<SuspendKioskDelinquencyOutcome> {
    const cleanKioskId = String(params.kioskId || '').trim();
    if (!cleanKioskId) {
      throw new Error('kioskId é obrigatório para suspensão por inadimplência.');
    }

    const nowMs = params.asOfMs ?? Date.now();
    const asOfDate = params.asOfDate?.trim() || getBrazilDateStr(nowMs);
    const suspensionDays = Math.max(
      1,
      Math.floor(params.suspensionDays ?? DEFAULT_DELINQUENCY_SUSPENSION_DAYS)
    );

    return this.runInTransaction(async (client) => {
      // Bloqueio em ordem canônica: primeiro kiosks, depois kiosk_billing_cycles
      const kioskRes = await client.query(
        'SELECT * FROM kiosks WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [cleanKioskId]
      );
      const kioskRow = kioskRes.rows[0];
      if (!kioskRow) {
        throw new Error(`Quiosque "${cleanKioskId}" não encontrado.`);
      }

      const prevStatus = String(kioskRow.status || 'ativo');
      const prevBillingStatus = (kioskRow.billing_status || 'regular') as KioskBillingStatus;

      const cyclesRes = await client.query(
        `SELECT * FROM kiosk_billing_cycles
         WHERE kiosk_id = $1 AND status != 'cancelado'
         ORDER BY period_start_date ASC, id ASC
         FOR UPDATE`,
        [cleanKioskId]
      );

      const eligibleRows: any[] = [];
      const eligibleKeys: string[] = [];
      let totalRemainingCents = 0;
      let maxDaysPastDue = 0;

      for (const cRow of cyclesRes.rows) {
        const { paidCents } = await this.getConfirmedPaymentTotalsPg(client, String(cRow.id));
        const netCents = Math.max(0, toCents(Number(cRow.net_commission_due || 0)));
        const remainingCents = Math.max(0, netCents - paidCents);
        const remainingAmount = fromCents(remainingCents);
        const dueDate = String(cRow.due_date);

        if (
          isCycleEligibleForDelinquencySuspension({
            status: String(cRow.status),
            remainingAmount,
            dueDate,
            asOfDate,
            suspensionDays,
          })
        ) {
          eligibleRows.push(cRow);
          eligibleKeys.push(String(cRow.cycle_key));
          totalRemainingCents += remainingCents;
          const daysPastDue = calculateDaysPastDue(dueDate, asOfDate);
          if (daysPastDue > maxDaysPastDue) maxDaysPastDue = daysPastDue;
        }
      }

      if (eligibleRows.length === 0) {
        return {
          kioskId: cleanKioskId,
          suspended: false,
          alreadySuspended: false,
          skippedReason: 'NO_ELIGIBLE_OVERDUE_CYCLES',
          previousOperationalStatus: prevStatus,
          newOperationalStatus: prevStatus,
          previousBillingStatus: prevBillingStatus,
          newBillingStatus: prevBillingStatus,
          suspendedCycles: [],
          totalOverdueRemaining: 0,
          maxDaysPastDue: 0,
          suspensionReason: kioskRow.suspension_reason ? String(kioskRow.suspension_reason) : null,
        };
      }

      const alreadySuspendedForDelinquency =
        prevStatus === 'suspenso' && prevBillingStatus === 'suspenso_inadimplencia';

      let anyCycleTransitioned = false;
      const suspendedCycles: KioskBillingCycleRecord[] = [];
      for (const currentCycleRow of eligibleRows) {
        const cycleId = String(currentCycleRow.id);
        const { paidCents } = await this.getConfirmedPaymentTotalsPg(client, cycleId);
        const netCents = Math.max(0, toCents(Number(currentCycleRow.net_commission_due || 0)));
        const paidAmount = fromCents(paidCents);
        const remainingCents = Math.max(0, netCents - paidCents);
        const remainingAmount = fromCents(remainingCents);

        if (
          String(currentCycleRow.status) !== 'inadimplente_suspenso' ||
          toCents(Number(currentCycleRow.paid_amount || 0)) !== paidCents ||
          toCents(Number(currentCycleRow.remaining_amount || 0)) !== remainingCents
        ) {
          const updRes = await client.query(
            `UPDATE kiosk_billing_cycles
             SET paid_amount = $1,
                 remaining_amount = $2,
                 status = 'inadimplente_suspenso',
                 suspended_at = COALESCE(suspended_at, $3),
                 paid_at = NULL,
                 updated_at = $4
             WHERE id = $5
             RETURNING *`,
            [paidAmount.toFixed(2), remainingAmount.toFixed(2), nowMs, nowMs, cycleId]
          );
          if (String(currentCycleRow.status) !== 'inadimplente_suspenso') {
            anyCycleTransitioned = true;
          }
          suspendedCycles.push(this.mapRowToBillingCycle(updRes.rows[0]));
        } else {
          suspendedCycles.push(this.mapRowToBillingCycle(currentCycleRow));
        }
      }

      const totalOverdueRemaining = fromCents(totalRemainingCents);
      const reasonText =
        params.justification?.trim() ||
        `Suspensão operacional por inadimplência (${maxDaysPastDue} dias corridos após o vencimento; ciclos: ${eligibleKeys.join(', ')}; saldo vencido: R$ ${totalOverdueRemaining.toFixed(2)}).`;

      if (!alreadySuspendedForDelinquency) {
        if (prevStatus === 'ativo') {
          await client.query(
            `UPDATE kiosks
             SET status = 'suspenso',
                 billing_status = 'suspenso_inadimplencia',
                 suspension_reason = $1,
                 suspended_at = $2,
                 suspended_by_admin_id = NULL,
                 updated_at = $3
             WHERE id = $4`,
            [reasonText, nowMs, nowMs, cleanKioskId]
          );
        } else {
          await client.query(
            `UPDATE kiosks
             SET billing_status = 'suspenso_inadimplencia',
                 updated_at = $1
             WHERE id = $2`,
            [nowMs, cleanKioskId]
          );
        }

        const actorId = params.performedByAdminId?.trim() || 'system_billing_delinquency';
        const actorName = params.performedByAdminName?.trim() || 'Motor de Inadimplência PraiaPay';
        const actorEmail = params.performedByAdminEmail?.trim() || 'cobranca@praiapay.local';

        await this.recordAdminAuditLogWithClient(client, {
          adminId: actorId,
          adminName: actorName,
          adminEmail: actorEmail,
          targetType: 'kiosk',
          targetId: cleanKioskId,
          action: 'suspend_kiosk_delinquency',
          previousState: { status: prevStatus, billingStatus: prevBillingStatus },
          newState: {
            status: 'suspenso',
            billingStatus: 'suspenso_inadimplencia',
            cycles: eligibleKeys,
            totalOverdueRemaining,
            maxDaysPastDue,
          },
          justification: reasonText,
        });

        await this.recordAuditLogWithClient(client, {
          kioskId: cleanKioskId,
          attendantId: null,
          performedById: actorId,
          action: 'kiosk_suspended_delinquency',
          details: JSON.stringify({
            cycles: eligibleKeys,
            totalOverdueRemaining,
            maxDaysPastDue,
            asOfDate,
            reason: reasonText,
          }),
        });
      }

      const updatedKioskRes = await client.query(
        'SELECT status, billing_status, suspension_reason FROM kiosks WHERE id = $1',
        [cleanKioskId]
      );
      const updatedKiosk = updatedKioskRes.rows[0];

      return {
        kioskId: cleanKioskId,
        suspended: !alreadySuspendedForDelinquency || anyCycleTransitioned,
        alreadySuspended: alreadySuspendedForDelinquency,
        previousOperationalStatus: prevStatus,
        newOperationalStatus: String(updatedKiosk?.status || 'suspenso'),
        previousBillingStatus: prevBillingStatus,
        newBillingStatus: (updatedKiosk?.billing_status || 'suspenso_inadimplencia') as KioskBillingStatus,
        suspendedCycles,
        totalOverdueRemaining,
        maxDaysPastDue,
        suspensionReason: updatedKiosk?.suspension_reason ? String(updatedKiosk.suspension_reason) : reasonText,
      };
    });
  }

  private async evaluateKioskRegularizationInTxPg(
    client: pg.PoolClient,
    params: {
      kioskId: string;
      asOfDate: string;
      nowMs: number;
      suspensionDays: number;
      performedByAdminId?: string | null;
      performedByAdminName?: string | null;
      performedByAdminEmail?: string | null;
      justification?: string;
    }
  ): Promise<ReactivateKioskDelinquencyOutcome> {
    // Assume caller já bloqueou ou bloqueamos aqui na ordem canônica kiosks -> kiosk_billing_cycles
    const kioskRes = await client.query(
      'SELECT * FROM kiosks WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
      [params.kioskId]
    );
    const kioskRow = kioskRes.rows[0];
    if (!kioskRow) {
      throw new Error(`Quiosque "${params.kioskId}" não encontrado.`);
    }

    const prevStatus = String(kioskRow.status || 'ativo');
    const prevBillingStatus = (kioskRow.billing_status || 'regular') as KioskBillingStatus;
    const hasManualAdminHold = Boolean(kioskRow.suspended_by_admin_id);

    const cyclesRes = await client.query(
      `SELECT * FROM kiosk_billing_cycles
       WHERE kiosk_id = $1 AND status != 'cancelado'
       ORDER BY period_start_date ASC, id ASC
       FOR UPDATE`,
      [params.kioskId]
    );

    let remainingDelinquentCyclesCount = 0;
    const updatedCycles: KioskBillingCycleRecord[] = [];
    const aggregateInputs: Array<{
      status: string;
      remainingAmount: number;
      dueDate: string;
      issuedDate?: string;
    }> = [];

    for (const row of cyclesRes.rows) {
      const { paidCents, latestPaymentAt } = await this.getConfirmedPaymentTotalsPg(
        client,
        String(row.id)
      );
      const netCommissionDue = Number(row.net_commission_due || 0);
      const netCents = Math.max(0, toCents(netCommissionDue));
      const paidAmount = fromCents(paidCents);
      const remainingCents = Math.max(0, netCents - paidCents);
      const remainingAmount = fromCents(remainingCents);
      const dueDate = String(row.due_date);

      const stillDelinquent = isCycleEligibleForDelinquencySuspension({
        status: String(row.status),
        remainingAmount,
        dueDate,
        asOfDate: params.asOfDate,
        suspensionDays: params.suspensionDays,
      });

      if (stillDelinquent) {
        remainingDelinquentCyclesCount += 1;
      }

      const resolvedStatus = stillDelinquent
        ? ('inadimplente_suspenso' as BillingCycleStatus)
        : resolveBiweeklyCycleStatus({
            periodEndDate: String(row.period_end_date),
            dueDate,
            asOfDate: params.asOfDate,
            salesCount: Number(row.sales_count || 0),
            netCommissionDue,
            paidAmount,
            existingStatus: row.status,
          });

      const nextPaidAt =
        resolvedStatus === 'pago'
          ? latestPaymentAt ||
            (row.paid_at !== null && row.paid_at !== undefined ? Number(row.paid_at) : null) ||
            params.nowMs
          : null;

      const changed =
        String(row.status) !== resolvedStatus ||
        toCents(Number(row.paid_amount || 0)) !== paidCents ||
        toCents(Number(row.remaining_amount || 0)) !== remainingCents ||
        Number(row.paid_at || 0) !== Number(nextPaidAt || 0);

      if (changed) {
        const updRes = await client.query(
          `UPDATE kiosk_billing_cycles
           SET paid_amount = $1,
               remaining_amount = $2,
               status = $3,
               paid_at = $4,
               updated_at = $5
           WHERE id = $6
           RETURNING *`,
          [
            paidAmount.toFixed(2),
            remainingAmount.toFixed(2),
            resolvedStatus,
            nextPaidAt,
            params.nowMs,
            row.id,
          ]
        );
        updatedCycles.push(this.mapRowToBillingCycle(updRes.rows[0]));
      }

      aggregateInputs.push({
        status: resolvedStatus,
        remainingAmount,
        dueDate,
        issuedDate: String(row.issued_date),
      });
    }

    const nextBillingStatus = resolveKioskAggregateBillingStatus(
      aggregateInputs,
      params.asOfDate,
      params.suspensionDays
    );

    let reactivated = false;
    let newOperationalStatus = prevStatus;
    let reason = 'Nenhuma alteração necessária no status operacional do quiosque.';

    if (remainingDelinquentCyclesCount === 0) {
      if (prevStatus === 'suspenso' && prevBillingStatus === 'suspenso_inadimplencia' && !hasManualAdminHold) {
        await client.query(
          `UPDATE kiosks
           SET status = 'ativo',
               billing_status = $1,
               suspension_reason = NULL,
               suspended_at = NULL,
               suspended_by_admin_id = NULL,
               updated_at = $2
           WHERE id = $3`,
          [nextBillingStatus, params.nowMs, params.kioskId]
        );

        reactivated = true;
        newOperationalStatus = 'ativo';
        reason =
          params.justification?.trim() ||
          'Reativação automática após quitação e regularização dos valores vencidos.';

        const actorId = params.performedByAdminId?.trim() || 'system_billing_delinquency';
        const actorName = params.performedByAdminName?.trim() || 'Motor de Regularização PraiaPay';
        const actorEmail = params.performedByAdminEmail?.trim() || 'cobranca@praiapay.local';

        await this.recordAdminAuditLogWithClient(client, {
          adminId: actorId,
          adminName: actorName,
          adminEmail: actorEmail,
          targetType: 'kiosk',
          targetId: params.kioskId,
          action: 'reactivate_kiosk_delinquency_regularized',
          previousState: { status: prevStatus, billingStatus: prevBillingStatus },
          newState: { status: 'ativo', billingStatus: nextBillingStatus },
          justification: reason,
        });

        await this.recordAuditLogWithClient(client, {
          kioskId: params.kioskId,
          attendantId: null,
          performedById: actorId,
          action: 'kiosk_reactivated_payment_settled',
          details: JSON.stringify({
            previousBillingStatus: prevBillingStatus,
            newBillingStatus: nextBillingStatus,
            asOfDate: params.asOfDate,
            reason,
          }),
        });
      } else {
        if (prevBillingStatus !== nextBillingStatus) {
          await client.query('UPDATE kiosks SET billing_status = $1, updated_at = $2 WHERE id = $3', [
            nextBillingStatus,
            params.nowMs,
            params.kioskId,
          ]);
        }
        reason = hasManualAdminHold
          ? 'Débitos regularizados, porém quiosque mantém suspensão administrativa manual.'
          : 'Situação financeira regularizada.';
      }
    } else {
      if (prevBillingStatus !== nextBillingStatus) {
        await client.query('UPDATE kiosks SET billing_status = $1, updated_at = $2 WHERE id = $3', [
          nextBillingStatus,
          params.nowMs,
          params.kioskId,
        ]);
      }
      reason = `Ainda existem ${remainingDelinquentCyclesCount} ciclo(s) vencido(s) há ${params.suspensionDays}+ dias em aberto.`;
    }

    return {
      kioskId: params.kioskId,
      reactivated,
      previousOperationalStatus: prevStatus,
      newOperationalStatus,
      previousBillingStatus: prevBillingStatus,
      newBillingStatus: nextBillingStatus,
      remainingDelinquentCyclesCount,
      updatedCycles,
      reason,
    };
  }

  private async findDelinquentCyclesCountForKioskPg(
    queryable: pg.Pool | pg.PoolClient,
    kioskId: string,
    asOfDate: string,
    suspensionDays: number
  ): Promise<number> {
    const res = await queryable.query(
      "SELECT id, status, net_commission_due, due_date FROM kiosk_billing_cycles WHERE kiosk_id = $1 AND status != 'cancelado'",
      [kioskId]
    );
    let count = 0;
    for (const c of res.rows) {
      const { paidCents } = await this.getConfirmedPaymentTotalsPg(queryable, String(c.id));
      const remainingAmount = fromCents(
        Math.max(0, toCents(Number(c.net_commission_due || 0)) - paidCents)
      );
      if (
        isCycleEligibleForDelinquencySuspension({
          status: String(c.status),
          remainingAmount,
          dueDate: String(c.due_date),
          asOfDate,
          suspensionDays,
        })
      ) {
        count += 1;
      }
    }
    return count;
  }

  public async recordBillingPaymentAtomic(
    params: RecordBillingPaymentParams
  ): Promise<RecordBillingPaymentOutcome> {
    const cleanKioskId = String(params.kioskId || '').trim();
    const cleanCycleId = String(params.cycleId || '').trim();
    const cleanIdempotencyKey = String(params.idempotencyKey || '').trim();
    const amountCents = toCents(Number(params.amount));

    if (!cleanKioskId || !cleanCycleId || !cleanIdempotencyKey) {
      throw new Error('kioskId, cycleId e idempotencyKey são obrigatórios para registrar pagamento.');
    }
    if (amountCents <= 0) {
      throw new Error('Valor do pagamento deve ser maior que zero.');
    }

    const nowMs = params.asOfMs ?? Date.now();
    const paidAtMs = params.paidAt ?? nowMs;
    const asOfDate = params.asOfDate?.trim() || getBrazilDateStr(nowMs);
    const suspensionDays = Math.max(
      1,
      Math.floor(params.suspensionDays ?? DEFAULT_DELINQUENCY_SUSPENSION_DAYS)
    );
    const paymentMethod: BillingPaymentMethod = params.paymentMethod || 'pix';

    return this.runInTransaction(async (client) => {
      // Adquire lock na ordem canônica kiosks -> kiosk_billing_cycles antes de checar saldo/idempotência
      const kioskRes = await client.query(
        'SELECT * FROM kiosks WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [cleanKioskId]
      );
      const kioskRow = kioskRes.rows[0];

      const existingKeyRes = await client.query(
        'SELECT * FROM kiosk_billing_payments WHERE idempotency_key = $1',
        [cleanIdempotencyKey]
      );
      const existingByKey = existingKeyRes.rows[0];
      if (existingByKey) {
        if (
          String(existingByKey.cycle_id) !== cleanCycleId ||
          String(existingByKey.kiosk_id) !== cleanKioskId
        ) {
          throw new Error(
            'Chave de idempotência já utilizada para outro ciclo ou quiosque.'
          );
        }
        const cycleRes = await client.query('SELECT * FROM kiosk_billing_cycles WHERE id = $1', [
          cleanCycleId,
        ]);
        const regCheck = await this.findDelinquentCyclesCountForKioskPg(
          client,
          cleanKioskId,
          asOfDate,
          suspensionDays
        );
        return {
          payment: this.mapRowToBillingPayment(existingByKey),
          cycle: this.mapRowToBillingCycle(cycleRes.rows[0]),
          isDuplicate: true,
          reactivated: false,
          kioskStatus: String(kioskRow?.status || 'ativo'),
          billingStatus: (kioskRow?.billing_status || 'regular') as KioskBillingStatus,
          remainingDelinquentCyclesCount: regCheck,
        };
      }

      if (!kioskRow) {
        throw new Error(`Quiosque "${cleanKioskId}" não encontrado.`);
      }

      const cycleRes = await client.query(
        'SELECT * FROM kiosk_billing_cycles WHERE id = $1 AND kiosk_id = $2 FOR UPDATE',
        [cleanCycleId, cleanKioskId]
      );
      const cycleRow = cycleRes.rows[0];
      if (!cycleRow) {
        throw new Error('Demonstrativo de cobrança não encontrado para este quiosque.');
      }
      if (String(cycleRow.status) === 'cancelado') {
        throw new Error('Não é possível registrar pagamento para um ciclo cancelado.');
      }

      const { paidCents: currentPaidCents } = await this.getConfirmedPaymentTotalsPg(
        client,
        cleanCycleId
      );
      const netCents = Math.max(0, toCents(Number(cycleRow.net_commission_due || 0)));
      const currentRemainingCents = Math.max(0, netCents - currentPaidCents);

      if (currentRemainingCents === 0) {
        throw new Error('Este demonstrativo de cobrança já está integralmente quitado.');
      }
      if (amountCents > currentRemainingCents) {
        throw new Error(
          `Valor do pagamento (R$ ${fromCents(amountCents).toFixed(2)}) excede o saldo em aberto (R$ ${fromCents(currentRemainingCents).toFixed(2)}).`
        );
      }

      let validRecordedAdminId: string | null = null;
      let validRecordedAdminName: string | null = params.recordedByAdminName?.trim() || null;
      let resolvedRecordedAdminEmail: string | null = params.recordedByAdminEmail?.trim() || null;
      if (params.recordedByAdminId?.trim()) {
        const admRes = await client.query('SELECT id, name, email FROM admin_users WHERE id = $1', [
          params.recordedByAdminId.trim(),
        ]);
        const adm = admRes.rows[0];
        if (adm) {
          validRecordedAdminId = String(adm.id);
          if (!validRecordedAdminName && adm.name) {
            validRecordedAdminName = String(adm.name);
          }
          if (!resolvedRecordedAdminEmail && adm.email) {
            resolvedRecordedAdminEmail = String(adm.email);
          }
        }
      }

      const prevPaidAmount = fromCents(currentPaidCents);
      const prevRemainingAmount = fromCents(currentRemainingCents);
      const prevCycleStatus = String(cycleRow.status);
      const prevKioskStatus = String(kioskRow.status || 'ativo');
      const prevBillingStatus = String(kioskRow.billing_status || 'regular');

      const paymentId = `bpay_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
      const amountVal = fromCents(amountCents);
      const insertedPayRes = await client.query(
        `INSERT INTO kiosk_billing_payments (
          id, cycle_id, kiosk_id, idempotency_key, amount,
          payment_method, payment_reference, status, paid_at,
          recorded_by_admin_id, recorded_by_admin_name, notes,
          reversed_at, reversal_reason, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'confirmado', $8, $9, $10, $11, NULL, NULL, $12)
        RETURNING *`,
        [
          paymentId,
          cleanCycleId,
          cleanKioskId,
          cleanIdempotencyKey,
          amountVal.toFixed(2),
          paymentMethod,
          params.paymentReference?.trim() || null,
          paidAtMs,
          validRecordedAdminId,
          validRecordedAdminName,
          params.notes?.trim() || null,
          nowMs,
        ]
      );

      const regOutcome = await this.evaluateKioskRegularizationInTxPg(client, {
        kioskId: cleanKioskId,
        asOfDate,
        nowMs,
        suspensionDays,
        performedByAdminId: validRecordedAdminId || params.recordedByAdminId || null,
        performedByAdminName: validRecordedAdminName,
        performedByAdminEmail: resolvedRecordedAdminEmail,
        justification: `Reativação automática após confirmação do pagamento ${paymentId} no ciclo ${cycleRow.cycle_key}.`,
      });

      const updatedCycleRes = await client.query(
        'SELECT * FROM kiosk_billing_cycles WHERE id = $1',
        [cleanCycleId]
      );
      const updatedCycleRow = updatedCycleRes.rows[0];

      const auditActorId =
        validRecordedAdminId || params.recordedByAdminId?.trim() || 'system_billing_payment';
      const auditActorName = validRecordedAdminName || 'Sistema PraiaPay';
      const auditActorEmail = resolvedRecordedAdminEmail || 'cobranca@praiapay.local';
      const isFullCycleSettlement = Number(updatedCycleRow?.remaining_amount || 0) === 0;
      const paymentJustification = params.notes?.trim()
        ? `Pagamento ${isFullCycleSettlement ? 'integral' : 'parcial'} de R$ ${amountVal.toFixed(2)} registrado no ciclo ${cycleRow.cycle_key} (${paymentMethod}): ${params.notes.trim()}`
        : `Pagamento ${isFullCycleSettlement ? 'integral' : 'parcial'} de R$ ${amountVal.toFixed(2)} registrado no ciclo ${cycleRow.cycle_key} (${paymentMethod}).`;

      await this.recordAdminAuditLogWithClient(client, {
        adminId: auditActorId,
        adminName: auditActorName,
        adminEmail: auditActorEmail,
        targetType: 'kiosk',
        targetId: cleanKioskId,
        action: 'billing_payment_recorded',
        previousState: {
          cycleId: cleanCycleId,
          cycleKey: String(cycleRow.cycle_key),
          cycleStatus: prevCycleStatus,
          paidAmount: prevPaidAmount,
          remainingAmount: prevRemainingAmount,
          kioskStatus: prevKioskStatus,
          billingStatus: prevBillingStatus,
        },
        newState: {
          paymentId,
          cycleId: cleanCycleId,
          cycleKey: String(cycleRow.cycle_key),
          amount: amountVal,
          paymentMethod,
          paymentReference: params.paymentReference?.trim() || null,
          cycleStatus: String(updatedCycleRow?.status || prevCycleStatus),
          paidAmount: Number(updatedCycleRow?.paid_amount || 0),
          remainingAmount: Number(updatedCycleRow?.remaining_amount || 0),
          kioskStatus: regOutcome.newOperationalStatus,
          billingStatus: regOutcome.newBillingStatus,
          reactivated: regOutcome.reactivated,
        },
        justification: paymentJustification,
        ipAddress: params.ipAddress || undefined,
      });

      return {
        payment: this.mapRowToBillingPayment(insertedPayRes.rows[0]),
        cycle: this.mapRowToBillingCycle(updatedCycleRow),
        isDuplicate: false,
        reactivated: regOutcome.reactivated,
        kioskStatus: regOutcome.newOperationalStatus,
        billingStatus: regOutcome.newBillingStatus,
        remainingDelinquentCyclesCount: regOutcome.remainingDelinquentCyclesCount,
      };
    });
  }

  public async evaluateAndReactivateKioskIfRegularizedAtomic(
    params: EvaluateReactivateKioskParams
  ): Promise<ReactivateKioskDelinquencyOutcome> {
    const cleanKioskId = String(params.kioskId || '').trim();
    if (!cleanKioskId) {
      throw new Error('kioskId é obrigatório para avaliar reativação.');
    }

    const nowMs = params.asOfMs ?? Date.now();
    const asOfDate = params.asOfDate?.trim() || getBrazilDateStr(nowMs);
    const suspensionDays = Math.max(
      1,
      Math.floor(params.suspensionDays ?? DEFAULT_DELINQUENCY_SUSPENSION_DAYS)
    );

    return this.runInTransaction((client) =>
      this.evaluateKioskRegularizationInTxPg(client, {
        kioskId: cleanKioskId,
        asOfDate,
        nowMs,
        suspensionDays,
        performedByAdminId: params.performedByAdminId,
        performedByAdminName: params.performedByAdminName,
        performedByAdminEmail: params.performedByAdminEmail,
        justification: params.justification,
      })
    );
  }

  public async getBillingPayments(filters?: {
    kioskId?: string;
    cycleId?: string;
    status?: BillingPaymentStatus;
    limit?: number;
  }): Promise<KioskBillingPaymentRecord[]> {
    let sql = 'SELECT * FROM kiosk_billing_payments WHERE 1=1';
    const params: any[] = [];
    let idx = 1;

    if (filters?.kioskId) {
      sql += ` AND kiosk_id = $${idx++}`;
      params.push(filters.kioskId.trim());
    }
    if (filters?.cycleId) {
      sql += ` AND cycle_id = $${idx++}`;
      params.push(filters.cycleId.trim());
    }
    if (filters?.status) {
      sql += ` AND status = $${idx++}`;
      params.push(filters.status);
    }

    const limit = Math.min(Math.max(1, Number(filters?.limit || 100)), 500);
    sql += ` ORDER BY paid_at DESC, created_at DESC LIMIT $${idx++}`;
    params.push(limit);

    const res = await this.pool.query(sql, params);
    return res.rows.map((r) => this.mapRowToBillingPayment(r));
  }

  public async getKioskFinancialHistory(
    kioskId: string,
    options?: { startDate?: string; endDate?: string; limit?: number }
  ): Promise<KioskFinancialHistoryResult> {
    const cleanKioskId = String(kioskId || '').trim();
    const kioskRes = await this.pool.query(
      'SELECT id FROM kiosks WHERE id = $1 AND deleted_at IS NULL',
      [cleanKioskId]
    );
    if (kioskRes.rows.length === 0) {
      throw new Error('Quiosque não encontrado.');
    }

    const limit = Math.min(Math.max(1, Number(options?.limit || 200)), 1000);

    let salesSql = 'SELECT * FROM daily_closings WHERE kiosk_id = $1';
    const salesParams: any[] = [cleanKioskId];
    let idx = 2;
    if (options?.startDate) {
      salesSql += ` AND date >= $${idx++}`;
      salesParams.push(options.startDate.trim());
    }
    if (options?.endDate) {
      salesSql += ` AND date <= $${idx++}`;
      salesParams.push(options.endDate.trim());
    }
    salesSql += ` ORDER BY closed_at DESC, id DESC LIMIT $${idx++}`;
    salesParams.push(limit);

    const salesRes = await this.pool.query(salesSql, salesParams);
    const closingEntriesMap = await this.loadPaymentEntriesByClosingIds(
      salesRes.rows.map((r) => String(r.id))
    );
    const sales: KioskSalesHistoryItem[] = salesRes.rows.map((r) => {
      const paymentEntries =
        closingEntriesMap.get(String(r.id)) ?? this.parsePaymentBreakdownJson(r.payment_breakdown_json);
      return {
        id: String(r.id),
        kioskId: String(r.kiosk_id),
        date: String(r.date),
        umbrellaNumber:
          r.umbrella_number !== null && r.umbrella_number !== undefined
            ? Number(r.umbrella_number)
            : null,
        daySalesSubtotal: Number(r.day_sales_subtotal || 0),
        dayTipsCollected: Number(r.day_tips_collected || 0),
        posAmountReceived:
          r.pos_amount_received !== null && r.pos_amount_received !== undefined
            ? Number(r.pos_amount_received)
            : null,
        commissionPercentage: resolveKioskCommissionPercentage(r.commission_percentage),
        commissionDue: Number(r.commission_due || 0),
        paymentStatus: (r.payment_status || 'pago') as DailyClosingPaymentStatus,
        settlementMode:
          r.settlement_mode === 'split_automatico' ? 'split_automatico' : 'fatura_manual',
        splitReferenceId: r.split_reference_id ? String(r.split_reference_id) : null,
        billingCycleId: r.billing_cycle_id ? String(r.billing_cycle_id) : null,
        ...(r.payment_method ? { paymentMethod: String(r.payment_method) } : {}),
        ...(paymentEntries ? { paymentEntries } : {}),
        closedAt: Number(r.closed_at),
      };
    });

    const receiptsRes = await this.pool.query(
      `SELECT id, kiosk_id, umbrella_number, customer_name, subtotal, tip_included,
              tip_amount, total_amount, people_count, amount_per_person, payment_method,
              payment_breakdown_json, pos_amount_received, pos_difference, closed_by_attendant_name, finalized_at
       FROM closed_comanda_receipts
       WHERE kiosk_id = $1
       ORDER BY finalized_at DESC, id DESC
       LIMIT $2`,
      [cleanKioskId, limit]
    );
    const receiptEntriesMap = await this.loadPaymentEntriesByReceiptIds(
      receiptsRes.rows.map((r) => String(r.id))
    );

    const closedReceipts: KioskClosedReceiptHistoryItem[] = receiptsRes.rows.map((r) => {
      const paymentEntries =
        receiptEntriesMap.get(String(r.id)) ?? this.parsePaymentBreakdownJson(r.payment_breakdown_json);
      return {
        id: String(r.id),
        kioskId: String(r.kiosk_id),
        umbrellaNumber: Number(r.umbrella_number),
        customerName: String(r.customer_name || 'Cliente'),
        subtotal: Number(r.subtotal || 0),
        tipIncluded: Boolean(r.tip_included),
        tipAmount: Number(r.tip_amount || 0),
        totalAmount: Number(r.total_amount || 0),
        peopleCount: Number(r.people_count || 1),
        amountPerPerson: Number(r.amount_per_person || 0),
        paymentMethod: String(r.payment_method || 'card_100'),
        ...(paymentEntries ? { paymentEntries } : {}),
        posAmountReceived:
          r.pos_amount_received !== null && r.pos_amount_received !== undefined
            ? Number(r.pos_amount_received)
            : undefined,
        posDifference:
          r.pos_difference !== null && r.pos_difference !== undefined
            ? Number(r.pos_difference)
            : undefined,
        closedByAttendantName: r.closed_by_attendant_name
          ? String(r.closed_by_attendant_name)
          : undefined,
        finalizedAt: Number(r.finalized_at),
        status: 'cobrado_concluido',
      };
    });

    const dailyCashClosings = await this.getDailyCashClosings(cleanKioskId, { limit });

    return {
      kioskId: cleanKioskId,
      sales,
      closedReceipts,
      dailyCashClosings,
    };
  }

  public async listMonthlyBillingEligibleKiosks(params?: {
    asOfMs?: number;
    includeReviewed?: boolean;
    kioskId?: string;
  }): Promise<MonthlyEligibleKioskItem[]> {
    const asOfMs = params?.asOfMs ?? Date.now();
    const includeReviewed = params?.includeReviewed ?? true;
    const cleanKioskId = params?.kioskId?.trim();

    let sql = `
      SELECT id, code, name, status, billing_status, billing_frequency, commission_percentage,
             billing_started_at, monthly_billing_eligible_at, monthly_eligibility_reviewed_at,
             monthly_eligibility_reviewed_by_admin_id, created_at
      FROM kiosks
      WHERE deleted_at IS NULL
        AND billing_frequency = 'quinzenal'
    `;
    const queryParams: any[] = [];
    if (cleanKioskId) {
      sql += ' AND id = $1';
      queryParams.push(cleanKioskId);
    }
    sql += ' ORDER BY COALESCE(billing_started_at, created_at) ASC, id ASC';

    const res = await this.pool.query(sql, queryParams);
    const items: MonthlyEligibleKioskItem[] = [];

    for (const row of res.rows) {
      const billingStartedAt =
        row.billing_started_at !== null && row.billing_started_at !== undefined
          ? Number(row.billing_started_at)
          : Number(row.created_at || asOfMs);
      const monthlyBillingEligibleAt =
        row.monthly_billing_eligible_at !== null && row.monthly_billing_eligible_at !== undefined
          ? Number(row.monthly_billing_eligible_at)
          : calculateMonthlyBillingEligibleAt(billingStartedAt);

      if (asOfMs < monthlyBillingEligibleAt) {
        continue;
      }

      const reviewedAt =
        row.monthly_eligibility_reviewed_at !== null && row.monthly_eligibility_reviewed_at !== undefined
          ? Number(row.monthly_eligibility_reviewed_at)
          : null;

      if (!includeReviewed && reviewedAt !== null) {
        continue;
      }

      const cyclesRes = await this.pool.query(
        `SELECT status, remaining_amount
         FROM kiosk_billing_cycles
         WHERE kiosk_id = $1 AND status != 'cancelado'`,
        [String(row.id)]
      );

      let overdueOrDelinquentCyclesCount = 0;
      let openBalanceCents = 0;
      for (const c of cyclesRes.rows) {
        const remCents = Math.max(0, toCents(Number(c.remaining_amount || 0)));
        openBalanceCents += remCents;
        if (
          remCents > 0 &&
          (c.status === 'vencido' || c.status === 'inadimplente_suspenso')
        ) {
          overdueOrDelinquentCyclesCount += 1;
        }
      }

      const daysSinceBillingStart = Math.max(
        0,
        Math.floor((asOfMs - billingStartedAt) / (24 * 60 * 60 * 1000))
      );

      items.push({
        kioskId: String(row.id),
        code: String(row.code),
        name: String(row.name),
        operationalStatus: String(row.status || 'ativo'),
        billingStatus: (row.billing_status || 'regular') as KioskBillingStatus,
        billingFrequency: row.billing_frequency === 'mensal' ? 'mensal' : 'quinzenal',
        commissionPercentage: resolveKioskCommissionPercentage(row.commission_percentage),
        billingStartedAt,
        monthlyBillingEligibleAt,
        daysSinceBillingStart,
        monthlyEligibilityReviewedAt: reviewedAt,
        monthlyEligibilityReviewedByAdminId: row.monthly_eligibility_reviewed_by_admin_id
          ? String(row.monthly_eligibility_reviewed_by_admin_id)
          : null,
        alreadyReviewed: reviewedAt !== null,
        overdueOrDelinquentCyclesCount,
        openBalanceTotal: fromCents(openBalanceCents),
      });
    }

    return items;
  }

  public async reviewKioskMonthlyBillingEligibilityAtomic(
    params: ReviewMonthlyBillingEligibilityParams
  ): Promise<ReviewMonthlyBillingEligibilityOutcome> {
    const cleanKioskId = String(params.kioskId || '').trim();
    const cleanAdminId = String(params.performedByAdminId || '').trim();
    if (!cleanKioskId || !cleanAdminId) {
      throw new Error('kioskId e performedByAdminId são obrigatórios para revisar elegibilidade mensal.');
    }
    if (params.decision !== 'approve_monthly' && params.decision !== 'keep_biweekly') {
      throw new Error('Decisão inválida. Utilize "approve_monthly" ou "keep_biweekly".');
    }

    const nowMs = params.asOfMs ?? Date.now();

    return this.runInTransaction(async (client) => {
      const kioskRes = await client.query(
        `SELECT id, code, name, billing_frequency, billing_started_at,
                monthly_billing_eligible_at, monthly_eligibility_reviewed_at,
                monthly_eligibility_reviewed_by_admin_id, created_at
         FROM kiosks
         WHERE id = $1 AND deleted_at IS NULL
         FOR UPDATE`,
        [cleanKioskId]
      );
      const kioskRow = kioskRes.rows[0];
      if (!kioskRow) {
        throw new Error(`Quiosque "${cleanKioskId}" não encontrado.`);
      }

      const billingStartedAt =
        kioskRow.billing_started_at !== null && kioskRow.billing_started_at !== undefined
          ? Number(kioskRow.billing_started_at)
          : Number(kioskRow.created_at || nowMs);
      const monthlyBillingEligibleAt =
        kioskRow.monthly_billing_eligible_at !== null && kioskRow.monthly_billing_eligible_at !== undefined
          ? Number(kioskRow.monthly_billing_eligible_at)
          : calculateMonthlyBillingEligibleAt(billingStartedAt);

      if (nowMs < monthlyBillingEligibleAt) {
        throw new Error(
          `Quiosque "${cleanKioskId}" ainda não completou 90 dias de operação para elegibilidade à cobrança mensal.`
        );
      }

      const adminRes = await client.query(
        'SELECT id, name, email, role, active FROM admin_users WHERE id = $1',
        [cleanAdminId]
      );
      const adminRow = adminRes.rows[0];
      if (adminRow && (!adminRow.active || adminRow.role !== 'superadmin')) {
        throw new Error('Apenas superadministradores ativos podem revisar a periodicidade de cobrança.');
      }

      const actorName = adminRow?.name || params.performedByAdminName?.trim() || 'Superadmin';
      const actorEmail = adminRow?.email || params.performedByAdminEmail?.trim() || 'admin@praiapay.local';

      const previousBillingFrequency: BillingFrequency =
        kioskRow.billing_frequency === 'mensal' ? 'mensal' : 'quinzenal';
      const newBillingFrequency: BillingFrequency =
        params.decision === 'approve_monthly' ? 'mensal' : 'quinzenal';

      await client.query(
        `UPDATE kiosks
         SET billing_frequency = $1,
             monthly_eligibility_reviewed_at = $2,
             monthly_eligibility_reviewed_by_admin_id = $3,
             updated_at = $4
         WHERE id = $5`,
        [newBillingFrequency, nowMs, cleanAdminId, nowMs, cleanKioskId]
      );

      const effectiveNote =
        params.decision === 'approve_monthly'
          ? 'Cobrança mensal aprovada explicitamente pelo superadministrador; ciclos anteriores permanecem inalterados e a cobrança mensal passa a valer a partir do próximo mês sem ciclos quinzenais.'
          : 'Revisão registrada mantendo cobrança quinzenal; ciclos anteriores e histórico permanecem inalterados.';

      const justificationText = params.justification?.trim()
        ? `${effectiveNote} Motivo: ${params.justification.trim()}`
        : effectiveNote;

      const auditAction =
        params.decision === 'approve_monthly'
          ? 'kiosk_monthly_billing_approved'
          : 'kiosk_monthly_billing_kept_biweekly';

      await this.recordAdminAuditLogWithClient(client, {
        adminId: cleanAdminId,
        adminName: actorName,
        adminEmail: actorEmail,
        targetType: 'kiosk',
        targetId: cleanKioskId,
        action: auditAction,
        previousState: {
          billingFrequency: previousBillingFrequency,
          monthlyEligibilityReviewedAt:
            kioskRow.monthly_eligibility_reviewed_at !== null &&
            kioskRow.monthly_eligibility_reviewed_at !== undefined
              ? Number(kioskRow.monthly_eligibility_reviewed_at)
              : null,
        },
        newState: {
          decision: params.decision,
          billingFrequency: newBillingFrequency,
          monthlyEligibilityReviewedAt: nowMs,
          monthlyEligibilityReviewedByAdminId: cleanAdminId,
        },
        justification: justificationText,
        ipAddress: params.ipAddress ?? undefined,
      });

      return {
        kioskId: cleanKioskId,
        decision: params.decision,
        previousBillingFrequency,
        newBillingFrequency,
        billingStartedAt,
        monthlyBillingEligibleAt,
        monthlyEligibilityReviewedAt: nowMs,
        monthlyEligibilityReviewedByAdminId: cleanAdminId,
        effectiveNote,
      };
    });
  }

  public async runWithBillingSchedulerLock<T>(
    fn: () => Promise<T>
  ): Promise<{ acquired: boolean; result?: T }> {
    if (this.billingSchedulerLockActive) {
      return { acquired: false };
    }
    this.billingSchedulerLockActive = true;

    try {
      if (this.poolConfig) {
        const lockClient = new Client(this.poolConfig);
        lockClient.on('error', () => {});
        let lockAcquired = false;
        try {
          await lockClient.connect();
          const lockRes = await lockClient.query('SELECT pg_try_advisory_lock($1) AS acquired', [
            BILLING_SCHEDULER_LOCK_ID,
          ]);
          lockAcquired = Boolean(lockRes.rows[0]?.acquired);
          if (!lockAcquired) {
            return { acquired: false };
          }
          const result = await fn();
          return { acquired: true, result };
        } finally {
          if (lockAcquired) {
            await lockClient
              .query('SELECT pg_advisory_unlock($1)', [BILLING_SCHEDULER_LOCK_ID])
              .catch(() => {});
          }
          await lockClient.end().catch(() => {});
        }
      }

      // Pools externos sem poolConfig (ex.: PGlite single-session em testes):
      // garante try-lock SQL via pool.query sem reter pool.connect() durante fn()
      let lockAcquired = false;
      try {
        const lockRes = await this.pool.query('SELECT pg_try_advisory_lock($1) AS acquired', [
          BILLING_SCHEDULER_LOCK_ID,
        ]);
        lockAcquired = Boolean(lockRes.rows[0]?.acquired);
        if (!lockAcquired) {
          return { acquired: false };
        }
        const result = await fn();
        return { acquired: true, result };
      } finally {
        if (lockAcquired) {
          await this.pool
            .query('SELECT pg_advisory_unlock($1)', [BILLING_SCHEDULER_LOCK_ID])
            .catch(() => {});
        }
      }
    } finally {
      this.billingSchedulerLockActive = false;
    }
  }

  // ==========================================================================
  // AVISOS DE COBRANÇA E INADIMPLÊNCIA (PENDÊNCIA 3)
  // ==========================================================================

  private mapRowToBillingNotice(row: any): KioskBillingNoticeRecord {
    return {
      id: String(row.id),
      cycleId: String(row.cycle_id),
      kioskId: String(row.kiosk_id),
      noticeType: String(row.notice_type) as BillingNoticeType,
      channel: String(row.channel) as BillingNoticeChannel,
      deliveryStatus: String(row.delivery_status) as BillingNoticeDeliveryStatus,
      dedupKey: String(row.dedup_key),
      title: String(row.title),
      message: String(row.message),
      scheduledFor:
        row.scheduled_for !== null && row.scheduled_for !== undefined
          ? Number(row.scheduled_for)
          : null,
      sentAt:
        row.sent_at !== null && row.sent_at !== undefined ? Number(row.sent_at) : null,
      readAt:
        row.read_at !== null && row.read_at !== undefined ? Number(row.read_at) : null,
      createdAt: Number(row.created_at),
    };
  }

  public async upsertBillingNoticeIdempotentAtomic(
    params: UpsertBillingNoticeParams
  ): Promise<UpsertBillingNoticeOutcome> {
    const cleanCycleId = String(params.cycleId || '').trim();
    const cleanKioskId = String(params.kioskId || '').trim();
    const cleanDedupKey = String(params.dedupKey || '').trim();
    const cleanTitle = String(params.title || '').trim();
    const cleanMessage = String(params.message || '').trim();

    if (!cleanCycleId || !cleanKioskId || !cleanDedupKey || !cleanTitle || !cleanMessage) {
      throw new Error(
        'cycleId, kioskId, dedupKey, title e message são obrigatórios para registrar aviso de cobrança.'
      );
    }

    const nowMs = params.nowMs ?? Date.now();
    const scheduledFor = params.scheduledFor ?? nowMs;
    const sentAt = params.sentAt ?? null;
    const noticeId = `bnot_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;

    return this.runInTransaction(async (client) => {
      const insertRes = await client.query(
        `INSERT INTO kiosk_billing_notices (
          id, cycle_id, kiosk_id, notice_type, channel, delivery_status,
          dedup_key, title, message, scheduled_for, sent_at, read_at, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL, $12)
        ON CONFLICT (dedup_key) DO NOTHING
        RETURNING *`,
        [
          noticeId,
          cleanCycleId,
          cleanKioskId,
          params.noticeType,
          params.channel,
          params.deliveryStatus,
          cleanDedupKey,
          cleanTitle,
          cleanMessage,
          scheduledFor,
          sentAt,
          nowMs,
        ]
      );

      if (insertRes.rows.length > 0) {
        return {
          notice: this.mapRowToBillingNotice(insertRes.rows[0]),
          created: true,
          claimedForDispatch: Boolean(
            params.claimForDispatch && params.deliveryStatus === 'pendente'
          ),
        };
      }

      const existingRes = await client.query(
        'SELECT * FROM kiosk_billing_notices WHERE dedup_key = $1 FOR UPDATE',
        [cleanDedupKey]
      );
      const existingRow = existingRes.rows[0];
      if (!existingRow) {
        throw new Error(`Falha ao localizar aviso de cobrança deduplicado "${cleanDedupKey}".`);
      }

      const currentStatus = String(existingRow.delivery_status) as BillingNoticeDeliveryStatus;
      const shouldRetryFailed = Boolean(params.retryIfFailed && currentStatus === 'falhou');
      const shouldRetryUnconfigured = Boolean(
        params.retryIfUnconfigured && currentStatus === 'nao_configurado'
      );

      if (shouldRetryFailed || shouldRetryUnconfigured) {
        const updRes = await client.query(
          `UPDATE kiosk_billing_notices
           SET delivery_status = $1,
               title = $2,
               message = $3,
               scheduled_for = $4,
               sent_at = $5
           WHERE id = $6 AND delivery_status = $7
           RETURNING *`,
          [
            params.deliveryStatus,
            cleanTitle,
            cleanMessage,
            scheduledFor,
            sentAt,
            String(existingRow.id),
            currentStatus,
          ]
        );
        if (updRes.rows.length > 0) {
          return {
            notice: this.mapRowToBillingNotice(updRes.rows[0]),
            created: false,
            claimedForDispatch: Boolean(
              params.claimForDispatch && params.deliveryStatus === 'pendente'
            ),
          };
        }
      }

      return {
        notice: this.mapRowToBillingNotice(existingRow),
        created: false,
        claimedForDispatch: false,
      };
    });
  }

  public async updateBillingNoticeDeliveryStatusAtomic(
    params: UpdateBillingNoticeDeliveryParams
  ): Promise<KioskBillingNoticeRecord | null> {
    const cleanId = String(params.noticeId || '').trim();
    if (!cleanId) return null;

    const sentAtVal =
      params.deliveryStatus === 'enviado'
        ? params.sentAt ?? Date.now()
        : params.sentAt !== undefined
        ? params.sentAt
        : null;

    return this.runInTransaction(async (client) => {
      const updRes = await client.query(
        `UPDATE kiosk_billing_notices
         SET delivery_status = $1,
             sent_at = $2
         WHERE id = $3
         RETURNING *`,
        [params.deliveryStatus, sentAtVal, cleanId]
      );
      return updRes.rows[0] ? this.mapRowToBillingNotice(updRes.rows[0]) : null;
    });
  }

  public async listKioskBillingNotices(
    filters?: ListKioskBillingNoticesFilters
  ): Promise<KioskBillingNoticeRecord[]> {
    let sql = 'SELECT * FROM kiosk_billing_notices WHERE 1=1';
    const queryParams: any[] = [];
    let idx = 1;

    if (filters?.kioskId?.trim()) {
      sql += ` AND kiosk_id = $${idx++}`;
      queryParams.push(filters.kioskId.trim());
    }
    if (filters?.cycleId?.trim()) {
      sql += ` AND cycle_id = $${idx++}`;
      queryParams.push(filters.cycleId.trim());
    }
    if (filters?.noticeType) {
      sql += ` AND notice_type = $${idx++}`;
      queryParams.push(filters.noticeType);
    }
    if (filters?.channel) {
      sql += ` AND channel = $${idx++}`;
      queryParams.push(filters.channel);
    }
    if (filters?.deliveryStatus) {
      sql += ` AND delivery_status = $${idx++}`;
      queryParams.push(filters.deliveryStatus);
    }
    if (filters?.unreadOnly) {
      sql += ' AND read_at IS NULL';
    }

    const limit = Math.min(Math.max(1, Number(filters?.limit || 100)), 500);
    sql += ` ORDER BY created_at DESC, id DESC LIMIT $${idx++}`;
    queryParams.push(limit);

    const res = await this.pool.query(sql, queryParams);
    return res.rows.map((r) => this.mapRowToBillingNotice(r));
  }

  public async markBillingNoticeAsReadAtomic(params: {
    kioskId: string;
    noticeId: string;
    readAt?: number;
  }): Promise<MarkBillingNoticeReadOutcome> {
    const cleanKioskId = String(params.kioskId || '').trim();
    const cleanNoticeId = String(params.noticeId || '').trim();
    if (!cleanKioskId || !cleanNoticeId) {
      return { found: false, alreadyRead: false, notice: null };
    }

    const readAtMs = params.readAt ?? Date.now();
    return this.runInTransaction(async (client) => {
      const existingRes = await client.query(
        'SELECT * FROM kiosk_billing_notices WHERE id = $1 AND kiosk_id = $2 FOR UPDATE',
        [cleanNoticeId, cleanKioskId]
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        return { found: false, alreadyRead: false, notice: null };
      }

      if (existing.read_at !== null && existing.read_at !== undefined) {
        return {
          found: true,
          alreadyRead: true,
          notice: this.mapRowToBillingNotice(existing),
        };
      }

      const updRes = await client.query(
        `UPDATE kiosk_billing_notices
         SET read_at = COALESCE(read_at, $1)
         WHERE id = $2 AND kiosk_id = $3
         RETURNING *`,
        [readAtMs, cleanNoticeId, cleanKioskId]
      );

      return {
        found: true,
        alreadyRead: false,
        notice: updRes.rows[0] ? this.mapRowToBillingNotice(updRes.rows[0]) : null,
      };
    });
  }

  // ============================================================================
  // CHAMAR ATENDENTE (ATENDIMENTO NA AREIA)
  // ============================================================================

  private mapRowToAttendantCall(row: any): AttendantCallEntry {
    return {
      id: String(row.id),
      kioskId: String(row.kiosk_id),
      umbrellaNumber: Number(row.umbrella_number),
      activeSaleId: row.active_sale_id || null,
      customerName: String(row.customer_name || 'Cliente'),
      status: (row.status || 'pendente') as AttendantCallEntry['status'],
      createdAt: Number(row.created_at),
      acceptedByAttendantId: row.accepted_by_attendant_id || null,
      acceptedByName: row.accepted_by_name || null,
      acceptedAt: row.accepted_at !== null && row.accepted_at !== undefined ? Number(row.accepted_at) : null,
      closedByAttendantId: row.closed_by_attendant_id || null,
      closedByName: row.closed_by_name || null,
      closedAt: row.closed_at !== null && row.closed_at !== undefined ? Number(row.closed_at) : null,
    };
  }

  public async createAttendantCall(params: CreateAttendantCallParams): Promise<CreateAttendantCallResult> {
    const cleanKioskId = String(params.kioskId || '').trim();
    const umbrellaNumber = Number(params.umbrellaNumber);
    if (!cleanKioskId) {
      throw new Error('QUIOSQUE_NAO_ENCONTRADO');
    }
    if (!Number.isInteger(umbrellaNumber) || umbrellaNumber <= 0) {
      throw new Error('GUARDA_SOL_INVALIDO');
    }

    return this.runInTransaction(async (client) => {
      const kioskRes = await client.query(
        'SELECT id, status, deleted_at FROM kiosks WHERE id = $1',
        [cleanKioskId]
      );
      const kioskRow = kioskRes.rows[0];
      if (!kioskRow || kioskRow.deleted_at) {
        throw new Error('QUIOSQUE_NAO_ENCONTRADO');
      }
      if (String(kioskRow.status || 'ativo').toLowerCase() !== 'ativo') {
        throw new Error('QUIOSQUE_INATIVO');
      }

      const umbRes = await client.query(
        'SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2 FOR UPDATE',
        [cleanKioskId, umbrellaNumber]
      );
      const umbRow = umbRes.rows[0];
      if (!umbRow || umbRow.status === 'Livre') {
        throw new Error('COMANDA_NAO_ATIVA');
      }

      const rowPhoneHash = umbRow.phone_hash || this.computePhoneHash(umbRow.customer_phone);
      if (params.phoneHash && rowPhoneHash && params.phoneHash !== rowPhoneHash) {
        throw new Error('COMANDA_PERTENCE_OUTRO_CLIENTE');
      }

      const existingOpenRes = await client.query(
        `SELECT * FROM attendant_calls
         WHERE kiosk_id = $1 AND umbrella_number = $2 AND status IN ('pendente', 'aceito')
         ORDER BY created_at DESC
         FOR UPDATE`,
        [cleanKioskId, umbrellaNumber]
      );
      const currentSaleId = umbRow.active_sale_id || null;

      for (const existingOpen of existingOpenRes.rows) {
        if (
          !currentSaleId ||
          !existingOpen.active_sale_id ||
          existingOpen.active_sale_id === currentSaleId
        ) {
          return {
            call: this.mapRowToAttendantCall(existingOpen),
            alreadyPending: existingOpen.status === 'pendente',
            alreadyInProgress: existingOpen.status === 'aceito',
          };
        }
        await client.query(
          `UPDATE attendant_calls
           SET status = 'cancelado',
               cancelled_at = $1
           WHERE id = $2 AND status IN ('pendente', 'aceito')`,
          [Date.now(), existingOpen.id]
        );
      }

      const now = Date.now();
      const callId = `call_${crypto.randomUUID()}`;
      const customerName = String(umbRow.customer_name || '').trim() || 'Cliente';

      try {
        const insRes = await client.query(
          `INSERT INTO attendant_calls (
             id, kiosk_id, umbrella_number, active_sale_id, customer_name,
             phone_hash, status, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, 'pendente', $7)
           RETURNING *`,
          [
            callId,
            cleanKioskId,
            umbrellaNumber,
            currentSaleId,
            customerName,
            rowPhoneHash || params.phoneHash || null,
            now,
          ]
        );
        return {
          call: this.mapRowToAttendantCall(insRes.rows[0]),
          alreadyPending: false,
          alreadyInProgress: false,
        };
      } catch (err: any) {
        if (err?.code === '23505') {
          const fallbackRes = await client.query(
            `SELECT * FROM attendant_calls
             WHERE kiosk_id = $1 AND umbrella_number = $2 AND status IN ('pendente', 'aceito')
             ORDER BY created_at DESC
             LIMIT 1`,
            [cleanKioskId, umbrellaNumber]
          );
          if (fallbackRes.rows[0]) {
            return {
              call: this.mapRowToAttendantCall(fallbackRes.rows[0]),
              alreadyPending: fallbackRes.rows[0].status === 'pendente',
              alreadyInProgress: fallbackRes.rows[0].status === 'aceito',
            };
          }
        }
        throw err;
      }
    });
  }

  public async getPendingAttendantCalls(kioskId: string): Promise<AttendantCallEntry[]> {
    const cleanKioskId = String(kioskId || '').trim();
    if (!cleanKioskId) return [];

    const res = await this.pool.query(
      `SELECT c.*
       FROM attendant_calls c
       JOIN umbrellas u
         ON c.kiosk_id = u.kiosk_id AND c.umbrella_number = u.umbrella_number
       WHERE c.kiosk_id = $1
         AND c.status = 'pendente'
         AND u.status != 'Livre'
         AND (c.active_sale_id IS NULL OR u.active_sale_id IS NULL OR c.active_sale_id = u.active_sale_id)
       ORDER BY c.created_at ASC, c.id ASC`,
      [cleanKioskId]
    );
    return res.rows.map((r) => this.mapRowToAttendantCall(r));
  }

  public async getInProgressAttendantCalls(kioskId: string): Promise<AttendantCallEntry[]> {
    const cleanKioskId = String(kioskId || '').trim();
    if (!cleanKioskId) return [];

    const res = await this.pool.query(
      `SELECT c.*
       FROM attendant_calls c
       JOIN umbrellas u
         ON c.kiosk_id = u.kiosk_id AND c.umbrella_number = u.umbrella_number
       WHERE c.kiosk_id = $1
         AND c.status = 'aceito'
         AND u.status != 'Livre'
         AND (c.active_sale_id IS NULL OR u.active_sale_id IS NULL OR c.active_sale_id = u.active_sale_id)
       ORDER BY COALESCE(c.accepted_at, c.created_at) ASC, c.created_at ASC, c.id ASC`,
      [cleanKioskId]
    );
    return res.rows.map((r) => this.mapRowToAttendantCall(r));
  }

  public async getActiveComandaAttendantCall(params: {
    kioskId: string;
    umbrellaNumber: number;
    activeSaleId?: string | null;
    phoneHash?: string | null;
  }): Promise<AttendantCallEntry | null> {
    const cleanKioskId = String(params.kioskId || '').trim();
    const umbrellaNumber = Number(params.umbrellaNumber);
    if (!cleanKioskId || !Number.isInteger(umbrellaNumber) || umbrellaNumber <= 0) {
      return null;
    }

    const conditions = [
      'kiosk_id = $1',
      'umbrella_number = $2',
      "status IN ('pendente', 'aceito')",
    ];
    const values: any[] = [cleanKioskId, umbrellaNumber];
    let idx = 3;

    if (params.activeSaleId) {
      conditions.push(`active_sale_id = $${idx++}`);
      values.push(params.activeSaleId);
    }
    if (params.phoneHash) {
      conditions.push(`(phone_hash = $${idx++} OR phone_hash IS NULL)`);
      values.push(params.phoneHash);
    }

    const res = await this.pool.query(
      `SELECT * FROM attendant_calls
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT 1`,
      values
    );
    return res.rows[0] ? this.mapRowToAttendantCall(res.rows[0]) : null;
  }

  public async acceptAttendantCall(params: AcceptAttendantCallParams): Promise<AcceptAttendantCallResult> {
    const cleanKioskId = String(params.kioskId || '').trim();
    const cleanCallId = String(params.callId || '').trim();
    const cleanAttendantId = String(params.attendantId || '').trim() || 'atendente';
    const cleanAttendantName = String(params.attendantName || '').trim() || 'Atendente';

    if (!cleanKioskId || !cleanCallId) {
      return {
        success: false,
        statusCode: 404,
        reasonCode: 'CALL_NOT_FOUND',
        errorMessage: 'Chamado de atendente não encontrado.',
      };
    }

    return this.runInTransaction(async (client) => {
      // Serializa estritamente a fila FIFO de aceite por quiosque (sem bloquear leituras)
      await client.query('SELECT pg_advisory_xact_lock(72819403, hashtext($1))', [cleanKioskId]);

      const checkRes = await client.query(
        'SELECT * FROM attendant_calls WHERE id = $1 AND kiosk_id = $2 FOR UPDATE',
        [cleanCallId, cleanKioskId]
      );
      const existing = checkRes.rows[0];
      if (!existing) {
        return {
          success: false,
          statusCode: 404,
          reasonCode: 'CALL_NOT_FOUND',
          errorMessage: 'Chamado de atendente não encontrado para este quiosque.',
        };
      }

      if (existing.status === 'aceito') {
        return {
          success: false,
          statusCode: 409,
          reasonCode: 'CALL_ALREADY_ACCEPTED',
          errorMessage: `Este chamado já foi aceito por ${existing.accepted_by_name || 'outro atendente'}.`,
          call: this.mapRowToAttendantCall(existing),
        };
      }

      if (existing.status === 'encerrado') {
        return {
          success: false,
          statusCode: 409,
          reasonCode: 'CALL_CLOSED',
          errorMessage: 'Este chamado já foi encerrado.',
          call: this.mapRowToAttendantCall(existing),
        };
      }

      if (existing.status !== 'pendente') {
        return {
          success: false,
          statusCode: 409,
          reasonCode: 'CALL_CANCELLED',
          errorMessage: 'Este chamado não está mais pendente.',
          call: this.mapRowToAttendantCall(existing),
        };
      }

      // Garante ordem rigorosa FIFO: apenas o chamado pendente mais antigo do quiosque pode ser aceito
      const oldestRes = await client.query(
        `SELECT c.id, c.umbrella_number, c.customer_name, c.created_at
         FROM attendant_calls c
         JOIN umbrellas u
           ON c.kiosk_id = u.kiosk_id AND c.umbrella_number = u.umbrella_number
         WHERE c.kiosk_id = $1
           AND c.status = 'pendente'
           AND u.status != 'Livre'
           AND (c.active_sale_id IS NULL OR u.active_sale_id IS NULL OR c.active_sale_id = u.active_sale_id)
         ORDER BY c.created_at ASC, c.id ASC
         LIMIT 1`,
        [cleanKioskId]
      );
      const oldestPending = oldestRes.rows[0];
      if (oldestPending && oldestPending.id !== cleanCallId) {
        return {
          success: false,
          statusCode: 409,
          reasonCode: 'CALL_NOT_OLDEST_PENDING',
          errorMessage: `Atenda primeiro o chamado mais antigo da fila (Guarda-sol ${oldestPending.umbrella_number} — ${oldestPending.customer_name}).`,
          oldestPendingCallId: String(oldestPending.id),
          call: this.mapRowToAttendantCall(existing),
        };
      }

      const now = Date.now();
      const updRes = await client.query(
        `UPDATE attendant_calls
         SET status = 'aceito',
             accepted_by_attendant_id = $1,
             accepted_by_name = $2,
             accepted_at = $3
         WHERE id = $4 AND kiosk_id = $5 AND status = 'pendente'
         RETURNING *`,
        [cleanAttendantId, cleanAttendantName, now, cleanCallId, cleanKioskId]
      );

      if (updRes.rows.length === 0) {
        const latestRes = await client.query(
          'SELECT * FROM attendant_calls WHERE id = $1 AND kiosk_id = $2',
          [cleanCallId, cleanKioskId]
        );
        const latest = latestRes.rows[0];
        return {
          success: false,
          statusCode: 409,
          reasonCode:
            latest?.status === 'aceito'
              ? 'CALL_ALREADY_ACCEPTED'
              : latest?.status === 'encerrado'
                ? 'CALL_CLOSED'
                : 'CALL_CANCELLED',
          errorMessage:
            latest?.status === 'aceito'
              ? `Este chamado já foi aceito por ${latest?.accepted_by_name || 'outro atendente'}.`
              : 'Este chamado não está mais disponível para aceite.',
          call: latest ? this.mapRowToAttendantCall(latest) : undefined,
        };
      }

      return {
        success: true,
        statusCode: 200,
        call: this.mapRowToAttendantCall(updRes.rows[0]),
      };
    });
  }

  public async closeAttendantCall(params: CloseAttendantCallParams): Promise<CloseAttendantCallResult> {
    const cleanKioskId = String(params.kioskId || '').trim();
    const cleanCallId = String(params.callId || '').trim();
    const cleanAttendantId = String(params.closedByAttendantId || '').trim() || 'atendente';
    const cleanAttendantName = String(params.closedByName || '').trim() || 'Atendente';

    if (!cleanKioskId || !cleanCallId) {
      return {
        success: false,
        statusCode: 404,
        reasonCode: 'CALL_NOT_FOUND',
        errorMessage: 'Chamado de atendente não encontrado.',
      };
    }

    return this.runInTransaction(async (client) => {
      const checkRes = await client.query(
        'SELECT * FROM attendant_calls WHERE id = $1 AND kiosk_id = $2 FOR UPDATE',
        [cleanCallId, cleanKioskId]
      );
      const existing = checkRes.rows[0];
      if (!existing) {
        return {
          success: false,
          statusCode: 404,
          reasonCode: 'CALL_NOT_FOUND',
          errorMessage: 'Chamado de atendente não encontrado para este quiosque.',
        };
      }

      if (existing.status === 'encerrado') {
        return {
          success: false,
          statusCode: 409,
          reasonCode: 'CALL_ALREADY_CLOSED',
          errorMessage: 'Este chamado já foi encerrado.',
          call: this.mapRowToAttendantCall(existing),
        };
      }

      if (existing.status !== 'aceito') {
        return {
          success: false,
          statusCode: 409,
          reasonCode: 'CALL_NOT_ACCEPTED',
          errorMessage: 'Somente chamados em andamento podem ser encerrados.',
          call: this.mapRowToAttendantCall(existing),
        };
      }

      const ownerAttendantId = String(existing.accepted_by_attendant_id || '').trim();
      if (ownerAttendantId && ownerAttendantId !== cleanAttendantId && !params.allowManagerOverride) {
        return {
          success: false,
          statusCode: 403,
          reasonCode: 'CALL_FORBIDDEN_OTHER_ATTENDANT',
          errorMessage: `Este atendimento está vinculado a ${existing.accepted_by_name || 'outro atendente'} e não pode ser encerrado por outro atendente.`,
          call: this.mapRowToAttendantCall(existing),
        };
      }

      const now = Date.now();
      const updRes = await client.query(
        `UPDATE attendant_calls
         SET status = 'encerrado',
             closed_by_attendant_id = $1,
             closed_by_name = $2,
             closed_at = $3
         WHERE id = $4 AND kiosk_id = $5 AND status = 'aceito'
         RETURNING *`,
        [cleanAttendantId, cleanAttendantName, now, cleanCallId, cleanKioskId]
      );

      if (updRes.rows.length === 0) {
        const latestRes = await client.query(
          'SELECT * FROM attendant_calls WHERE id = $1 AND kiosk_id = $2',
          [cleanCallId, cleanKioskId]
        );
        const latest = latestRes.rows[0];
        return {
          success: false,
          statusCode: 409,
          reasonCode: latest?.status === 'encerrado' ? 'CALL_ALREADY_CLOSED' : 'CALL_NOT_ACCEPTED',
          errorMessage: 'Este chamado já foi encerrado ou alterado.',
          call: latest ? this.mapRowToAttendantCall(latest) : undefined,
        };
      }

      return {
        success: true,
        statusCode: 200,
        call: this.mapRowToAttendantCall(updRes.rows[0]),
      };
    });
  }

  // ============================================================================
  // BLOQUEIO E SUSPENSÃO GLOBAL DE CLIENTES (EXCLUSIVO SUPERADMIN)
  // ============================================================================

  private mapRowToCustomerRestriction(row: any): CustomerRestrictionRecord {
    return {
      id: String(row.id),
      identifierType: row.identifier_type as CustomerRestrictionIdentifierType,
      identifierHash: String(row.identifier_hash),
      identifierMasked: String(row.identifier_masked),
      customerName: row.customer_name || null,
      phoneHash: row.phone_hash || null,
      phoneMasked: row.phone_masked || null,
      cpfHash: row.cpf_hash || null,
      cpfMasked: row.cpf_masked || null,
      status: row.status as CustomerRestrictionStatus,
      reason: String(row.reason || ''),
      updatedByAdminId: String(row.updated_by_admin_id),
      updatedByAdminName: String(row.updated_by_admin_name),
      updatedByAdminEmail: String(row.updated_by_admin_email),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  public async checkCustomerRestriction(
    params: CheckCustomerRestrictionParams
  ): Promise<CheckCustomerRestrictionResult> {
    const phoneHashSet = new Set<string>();
    const cpfHashSet = new Set<string>();

    if (params.phone) {
      for (const h of getPhoneHashCandidates(params.phone)) phoneHashSet.add(h);
    }
    if (params.phoneHash && isValidSha256Hex(params.phoneHash)) {
      phoneHashSet.add(params.phoneHash.trim().toLowerCase());
    }
    if (Array.isArray(params.phoneHashes)) {
      for (const h of params.phoneHashes) {
        if (isValidSha256Hex(h)) phoneHashSet.add(h.trim().toLowerCase());
      }
    }

    if (params.cpf) {
      const digits = normalizeCpfDigits(params.cpf);
      if (digits.length === 11) cpfHashSet.add(hashIdentifier(digits));
    }
    if (params.cpfHash && isValidSha256Hex(params.cpfHash)) {
      cpfHashSet.add(params.cpfHash.trim().toLowerCase());
    }
    if (Array.isArray(params.cpfHashes)) {
      for (const h of params.cpfHashes) {
        if (isValidSha256Hex(h)) cpfHashSet.add(h.trim().toLowerCase());
      }
    }

    // Se há sessão de comanda ativa conhecida, inclui phone_hash/customer_cpf_hash da comanda
    if (params.kioskId && params.umbrellaNumber && Number.isInteger(Number(params.umbrellaNumber))) {
      const umbRes = await this.pool.query(
        `SELECT phone_hash, customer_phone, customer_cpf_hash
         FROM umbrellas
         WHERE kiosk_id = $1 AND umbrella_number = $2 AND status != 'Livre'
         LIMIT 1`,
        [params.kioskId, Number(params.umbrellaNumber)]
      );
      const umb = umbRes.rows[0];
      if (umb) {
        if (umb.phone_hash && isValidSha256Hex(umb.phone_hash)) {
          phoneHashSet.add(String(umb.phone_hash).trim().toLowerCase());
        }
        if (umb.customer_phone && !String(umb.customer_phone).includes('*')) {
          for (const h of getPhoneHashCandidates(String(umb.customer_phone))) phoneHashSet.add(h);
        }
        if (umb.customer_cpf_hash && isValidSha256Hex(umb.customer_cpf_hash)) {
          cpfHashSet.add(String(umb.customer_cpf_hash).trim().toLowerCase());
        }
      }
    }

    const phoneHashes = Array.from(phoneHashSet);
    const cpfHashes = Array.from(cpfHashSet);
    if (phoneHashes.length === 0 && cpfHashes.length === 0) {
      return { restricted: false };
    }

    // Verifica tanto identifier_hash direto quanto links cruzados phone_hash/cpf_hash
    const res = await this.pool.query(
      `SELECT status, identifier_type, updated_at
       FROM customer_restrictions
       WHERE status IN ('bloqueado', 'suspenso')
         AND (
           ($1::int > 0 AND (
             (identifier_type = 'phone' AND identifier_hash = ANY($2::text[]))
             OR phone_hash = ANY($2::text[])
           ))
           OR
           ($3::int > 0 AND (
             (identifier_type = 'cpf' AND identifier_hash = ANY($4::text[]))
             OR cpf_hash = ANY($4::text[])
           ))
         )
       ORDER BY CASE WHEN status = 'bloqueado' THEN 0 ELSE 1 END, updated_at DESC
       LIMIT 1`,
      [phoneHashes.length, phoneHashes, cpfHashes.length, cpfHashes]
    );

    const row = res.rows[0];
    if (!row) return { restricted: false };

    return {
      restricted: true,
      status: row.status as 'bloqueado' | 'suspenso',
      identifierType: row.identifier_type as CustomerRestrictionIdentifierType,
      updatedAt: Number(row.updated_at),
    };
  }

  public async searchCustomersForAdmin(query: string): Promise<CustomerSearchResultItem[]> {
    const raw = String(query || '').trim();
    const digits = raw.replace(/\D/g, '');
    if (!digits || digits.length < 10) {
      return [];
    }

    const phoneHashes = digits.length >= 10 && digits.length <= 13 ? getPhoneHashCandidates(digits) : [];
    const cpfHash = digits.length === 11 ? hashIdentifier(normalizeCpfDigits(digits)) : null;

    const resultsMap = new Map<string, CustomerSearchResultItem>();

    const ensureEntry = (key: string, partial: Partial<CustomerSearchResultItem>): CustomerSearchResultItem => {
      const existing = resultsMap.get(key);
      if (existing) {
        if (!existing.customerName && partial.customerName) existing.customerName = partial.customerName;
        if (!existing.phoneHash && partial.phoneHash) existing.phoneHash = partial.phoneHash;
        if (!existing.phoneMasked && partial.phoneMasked) existing.phoneMasked = partial.phoneMasked;
        if (!existing.cpfHash && partial.cpfHash) existing.cpfHash = partial.cpfHash;
        if (!existing.cpfMasked && partial.cpfMasked) existing.cpfMasked = partial.cpfMasked;
        if (partial.restrictionStatus && partial.restrictionStatus !== 'ativo') {
          if (
            existing.restrictionStatus === 'ativo' ||
            (existing.restrictionStatus === 'suspenso' && partial.restrictionStatus === 'bloqueado')
          ) {
            existing.restrictionStatus = partial.restrictionStatus;
            existing.restrictionReason = partial.restrictionReason ?? existing.restrictionReason;
            existing.restrictionUpdatedAt = partial.restrictionUpdatedAt ?? existing.restrictionUpdatedAt;
            existing.restrictionUpdatedByName = partial.restrictionUpdatedByName ?? existing.restrictionUpdatedByName;
          }
        }
        if (partial.lastActivityAt && (!existing.lastActivityAt || partial.lastActivityAt > existing.lastActivityAt)) {
          existing.lastActivityAt = partial.lastActivityAt;
          existing.lastKioskId = partial.lastKioskId ?? existing.lastKioskId;
          existing.lastKioskName = partial.lastKioskName ?? existing.lastKioskName;
        }
        if (partial.source && existing.source !== partial.source) {
          existing.source = 'misto';
        }
        return existing;
      }

      const created: CustomerSearchResultItem = {
        key,
        customerName: partial.customerName || null,
        phoneHash: partial.phoneHash || null,
        phoneMasked: partial.phoneMasked || null,
        cpfHash: partial.cpfHash || null,
        cpfMasked: partial.cpfMasked || null,
        restrictionStatus: partial.restrictionStatus || 'ativo',
        restrictionReason: partial.restrictionReason || null,
        restrictionUpdatedAt: partial.restrictionUpdatedAt || null,
        restrictionUpdatedByName: partial.restrictionUpdatedByName || null,
        activeComandasCount: partial.activeComandasCount || 0,
        closedReceiptsCount: partial.closedReceiptsCount || 0,
        lastKioskId: partial.lastKioskId || null,
        lastKioskName: partial.lastKioskName || null,
        lastActivityAt: partial.lastActivityAt || null,
        source: partial.source || 'historico',
      };
      resultsMap.set(key, created);
      return created;
    };

    // 1. Busca em customer_restrictions
    const restRes = await this.pool.query(
      `SELECT *
       FROM customer_restrictions
       WHERE (
         ($1::int > 0 AND ((identifier_type = 'phone' AND identifier_hash = ANY($2::text[])) OR phone_hash = ANY($2::text[])))
         OR ($3::text IS NOT NULL AND ((identifier_type = 'cpf' AND identifier_hash = $3) OR cpf_hash = $3))
       )
       ORDER BY updated_at DESC`,
      [phoneHashes.length, phoneHashes, cpfHash]
    );
    for (const row of restRes.rows) {
      const key =
        row.phone_hash
          ? `phone:${row.phone_hash}`
          : row.cpf_hash
          ? `cpf:${row.cpf_hash}`
          : `${row.identifier_type}:${row.identifier_hash}`;
      ensureEntry(key, {
        customerName: row.customer_name || null,
        phoneHash: row.phone_hash || (row.identifier_type === 'phone' ? row.identifier_hash : null),
        phoneMasked: row.phone_masked || (row.identifier_type === 'phone' ? row.identifier_masked : null),
        cpfHash: row.cpf_hash || (row.identifier_type === 'cpf' ? row.identifier_hash : null),
        cpfMasked: row.cpf_masked || (row.identifier_type === 'cpf' ? row.identifier_masked : null),
        restrictionStatus: row.status as CustomerRestrictionStatus,
        restrictionReason: row.reason || null,
        restrictionUpdatedAt: Number(row.updated_at),
        restrictionUpdatedByName: row.updated_by_admin_name || null,
        lastActivityAt: Number(row.updated_at),
        source: 'restricao',
      });
    }

    // 2. Busca em comandas ativas (umbrellas)
    const umbRes = await this.pool.query(
      `SELECT u.kiosk_id, k.name AS kiosk_name, u.customer_name, u.customer_phone, u.phone_hash, u.customer_cpf_hash, u.updated_at
       FROM umbrellas u
       LEFT JOIN kiosks k ON k.id = u.kiosk_id
       WHERE u.status != 'Livre'
         AND (
           ($1::int > 0 AND u.phone_hash = ANY($2::text[]))
           OR ($3::text IS NOT NULL AND u.customer_cpf_hash = $3)
           OR ($4::text != '' AND regexp_replace(COALESCE(u.customer_phone, ''), '[^0-9]', '', 'g') LIKE '%' || $4)
         )
       ORDER BY u.updated_at DESC
       LIMIT 50`,
      [phoneHashes.length, phoneHashes, cpfHash, normalizePhoneDigits(digits)]
    );
    for (const row of umbRes.rows) {
      const pHash =
        row.phone_hash ||
        (row.customer_phone && !String(row.customer_phone).includes('*')
          ? hashIdentifier(normalizePhoneDigits(String(row.customer_phone)))
          : null);
      const key = pHash ? `phone:${pHash}` : row.customer_cpf_hash ? `cpf:${row.customer_cpf_hash}` : `umb:${row.kiosk_id}:${row.updated_at}`;
      const entry = ensureEntry(key, {
        customerName: row.customer_name || null,
        phoneHash: pHash,
        phoneMasked: row.customer_phone ? maskPhoneLGPD(String(row.customer_phone)) : null,
        cpfHash: row.customer_cpf_hash || null,
        lastKioskId: row.kiosk_id || null,
        lastKioskName: row.kiosk_name || row.kiosk_id || null,
        lastActivityAt: Number(row.updated_at),
        source: 'comanda_ativa',
      });
      entry.activeComandasCount += 1;
    }

    // 3. Busca em histórico de recibos encerrados (closed_comanda_receipts)
    const recRes = await this.pool.query(
      `SELECT r.kiosk_id, k.name AS kiosk_name, r.customer_name, r.customer_phone, r.phone_hash, r.created_at
       FROM closed_comanda_receipts r
       LEFT JOIN kiosks k ON k.id = r.kiosk_id
       WHERE (
         ($1::int > 0 AND r.phone_hash = ANY($2::text[]))
         OR ($3::text != '' AND regexp_replace(COALESCE(r.customer_phone, ''), '[^0-9]', '', 'g') LIKE '%' || $3)
       )
       ORDER BY r.created_at DESC
       LIMIT 50`,
      [phoneHashes.length, phoneHashes, normalizePhoneDigits(digits)]
    );
    for (const row of recRes.rows) {
      const pHash =
        row.phone_hash ||
        (row.customer_phone && !String(row.customer_phone).includes('*')
          ? hashIdentifier(normalizePhoneDigits(String(row.customer_phone)))
          : null);
      if (!pHash) continue;
      const entry = ensureEntry(`phone:${pHash}`, {
        customerName: row.customer_name || null,
        phoneHash: pHash,
        phoneMasked: row.customer_phone ? maskPhoneLGPD(String(row.customer_phone)) : null,
        lastKioskId: row.kiosk_id || null,
        lastKioskName: row.kiosk_name || row.kiosk_id || null,
        lastActivityAt: Number(row.created_at),
        source: 'historico',
      });
      entry.closedReceiptsCount += 1;
    }

    // 4. Busca em encerramentos sem consumo (zero_consumption_closings)
    const zeroRes = await this.pool.query(
      `SELECT z.kiosk_id, k.name AS kiosk_name, z.customer_name, z.customer_phone, z.phone_hash, z.created_at
       FROM zero_consumption_closings z
       LEFT JOIN kiosks k ON k.id = z.kiosk_id
       WHERE (
         ($1::int > 0 AND z.phone_hash = ANY($2::text[]))
         OR ($3::text != '' AND regexp_replace(COALESCE(z.customer_phone, ''), '[^0-9]', '', 'g') LIKE '%' || $3)
       )
       ORDER BY z.created_at DESC
       LIMIT 50`,
      [phoneHashes.length, phoneHashes, normalizePhoneDigits(digits)]
    );
    for (const row of zeroRes.rows) {
      const pHash =
        row.phone_hash ||
        (row.customer_phone && !String(row.customer_phone).includes('*')
          ? hashIdentifier(normalizePhoneDigits(String(row.customer_phone)))
          : null);
      if (!pHash) continue;
      const entry = ensureEntry(`phone:${pHash}`, {
        customerName: row.customer_name || null,
        phoneHash: pHash,
        phoneMasked: row.customer_phone ? maskPhoneLGPD(String(row.customer_phone)) : null,
        lastKioskId: row.kiosk_id || null,
        lastKioskName: row.kiosk_name || row.kiosk_id || null,
        lastActivityAt: Number(row.created_at),
        source: 'historico',
      });
      entry.closedReceiptsCount += 1;
    }

    // Enriquecer status de restrição cruzada para qualquer telefone/CPF encontrado
    const allPhoneHashes = new Set<string>();
    const allCpfHashes = new Set<string>();
    for (const item of resultsMap.values()) {
      if (item.phoneHash) allPhoneHashes.add(item.phoneHash);
      if (item.cpfHash) allCpfHashes.add(item.cpfHash);
    }
    if (allPhoneHashes.size > 0 || allCpfHashes.size > 0) {
      const pArr = Array.from(allPhoneHashes);
      const cArr = Array.from(allCpfHashes);
      const rCheck = await this.pool.query(
        `SELECT * FROM customer_restrictions
         WHERE ($1::int > 0 AND ((identifier_type = 'phone' AND identifier_hash = ANY($2::text[])) OR phone_hash = ANY($2::text[])))
            OR ($3::int > 0 AND ((identifier_type = 'cpf' AND identifier_hash = ANY($4::text[])) OR cpf_hash = ANY($4::text[])))`,
        [pArr.length, pArr, cArr.length, cArr]
      );
      for (const r of rCheck.rows) {
        for (const item of resultsMap.values()) {
          const matchesPhone = item.phoneHash && (r.phone_hash === item.phoneHash || (r.identifier_type === 'phone' && r.identifier_hash === item.phoneHash));
          const matchesCpf = item.cpfHash && (r.cpf_hash === item.cpfHash || (r.identifier_type === 'cpf' && r.identifier_hash === item.cpfHash));
          if (matchesPhone || matchesCpf) {
            if (!item.cpfMasked && r.cpf_masked) item.cpfMasked = r.cpf_masked;
            if (!item.cpfHash && r.cpf_hash) item.cpfHash = r.cpf_hash;
            if (!item.phoneMasked && r.phone_masked) item.phoneMasked = r.phone_masked;
            if (!item.phoneHash && r.phone_hash) item.phoneHash = r.phone_hash;
            if (r.status !== 'ativo' && (item.restrictionStatus === 'ativo' || (item.restrictionStatus === 'suspenso' && r.status === 'bloqueado'))) {
              item.restrictionStatus = r.status as CustomerRestrictionStatus;
              item.restrictionReason = r.reason || null;
              item.restrictionUpdatedAt = Number(r.updated_at);
              item.restrictionUpdatedByName = r.updated_by_admin_name || null;
            }
          }
        }
      }
    }

    return Array.from(resultsMap.values()).sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
  }

  public async listCustomerRestrictions(
    filters?: ListCustomerRestrictionsFilters
  ): Promise<CustomerRestrictionRecord[]> {
    const conditions: string[] = [];
    const values: any[] = [];

    if (filters?.status && filters.status !== 'todos') {
      values.push(filters.status);
      conditions.push(`status = $${values.length}`);
    }

    if (filters?.query && filters.query.trim()) {
      const digits = filters.query.replace(/\D/g, '');
      if (digits.length >= 10) {
        const pHashes = getPhoneHashCandidates(digits);
        const cHash = digits.length === 11 ? hashIdentifier(normalizeCpfDigits(digits)) : null;
        values.push(pHashes);
        const pIdx = values.length;
        if (cHash) {
          values.push(cHash);
          const cIdx = values.length;
          conditions.push(
            `(identifier_hash = ANY($${pIdx}::text[]) OR phone_hash = ANY($${pIdx}::text[]) OR identifier_hash = $${cIdx} OR cpf_hash = $${cIdx})`
          );
        } else {
          conditions.push(`(identifier_hash = ANY($${pIdx}::text[]) OR phone_hash = ANY($${pIdx}::text[]))`);
        }
      } else {
        values.push(`%${filters.query.trim().toLowerCase()}%`);
        conditions.push(
          `(LOWER(COALESCE(customer_name, '')) LIKE $${values.length} OR LOWER(identifier_masked) LIKE $${values.length})`
        );
      }
    }

    const limit = Math.min(Math.max(Number(filters?.limit) || 100, 1), 200);
    values.push(limit);

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.pool.query(
      `SELECT * FROM customer_restrictions ${whereClause} ORDER BY updated_at DESC LIMIT $${values.length}`,
      values
    );

    return res.rows.map((r) => this.mapRowToCustomerRestriction(r));
  }

  public async applyCustomerRestrictionAtomic(
    params: ApplyCustomerRestrictionParams
  ): Promise<ApplyCustomerRestrictionResult> {
    const justification = String(params.justification || '').trim();
    if (justification.length < 5) {
      throw new Error('A justificativa é obrigatória (mínimo 5 caracteres).');
    }

    const targetStatus: CustomerRestrictionStatus =
      params.action === 'bloquear'
        ? 'bloqueado'
        : params.action === 'suspender'
        ? 'suspenso'
        : 'ativo';

    const actionAuditName =
      params.action === 'bloquear'
        ? 'customer_blocked'
        : params.action === 'suspender'
        ? 'customer_suspended'
        : params.action === 'desbloquear'
        ? 'customer_unblocked'
        : 'customer_reactivated';

    let resolvedPhoneHash: string | null = null;
    let resolvedPhoneMasked: string | null = params.phoneMasked ? maskPhoneLGPD(params.phoneMasked) : null;
    if (params.phone && String(params.phone).trim()) {
      if (!isValidPhoneDigits(params.phone)) {
        throw new Error('Telefone inválido. Informe DDD + número válido (10 ou 11 dígitos).');
      }
      const normPhone = normalizePhoneDigits(params.phone);
      resolvedPhoneHash = hashIdentifier(normPhone);
      resolvedPhoneMasked = maskPhoneLGPD(normPhone);
    } else if (params.phoneHash && isValidSha256Hex(params.phoneHash)) {
      resolvedPhoneHash = params.phoneHash.trim().toLowerCase();
      resolvedPhoneMasked = resolvedPhoneMasked || `Tel. #${resolvedPhoneHash.slice(0, 8)}`;
    }

    let resolvedCpfHash: string | null = null;
    let resolvedCpfMasked: string | null = params.cpfMasked ? maskCpfLGPD(params.cpfMasked) : null;
    if (params.cpf && String(params.cpf).trim()) {
      if (!isValidCpfDigits(params.cpf)) {
        throw new Error('CPF inválido. Verifique os 11 dígitos informados.');
      }
      const normCpf = normalizeCpfDigits(params.cpf);
      resolvedCpfHash = hashIdentifier(normCpf);
      resolvedCpfMasked = maskCpfLGPD(normCpf);
    } else if (params.cpfHash && isValidSha256Hex(params.cpfHash)) {
      resolvedCpfHash = params.cpfHash.trim().toLowerCase();
      resolvedCpfMasked = resolvedCpfMasked || `CPF #${resolvedCpfHash.slice(0, 8)}`;
    }

    const targets: Array<{
      identifierType: CustomerRestrictionIdentifierType;
      identifierHash: string;
      identifierMasked: string;
    }> = [];

    if (resolvedPhoneHash && resolvedPhoneMasked) {
      targets.push({
        identifierType: 'phone',
        identifierHash: resolvedPhoneHash,
        identifierMasked: resolvedPhoneMasked,
      });
    }
    if (resolvedCpfHash && resolvedCpfMasked) {
      targets.push({
        identifierType: 'cpf',
        identifierHash: resolvedCpfHash,
        identifierMasked: resolvedCpfMasked,
      });
    }

    if (targets.length === 0) {
      throw new Error('Informe ao menos um CPF ou telefone válido para aplicar a restrição.');
    }

    const cleanName = params.customerName ? String(params.customerName).trim().slice(0, 120) : null;
    const maskedAdminEmail = maskEmail(params.adminEmail) || 'a***@praiapay.local';
    const sanitizedReason = sanitizeAuditValue(justification);

    return this.runInTransaction(async (client) => {
      const now = Date.now();
      const updatedRecords: CustomerRestrictionRecord[] = [];
      const previousStates: ApplyCustomerRestrictionResult['previousStates'] = [];
      const newStates: ApplyCustomerRestrictionResult['newStates'] = [];

      for (const target of targets) {
        const existingRes = await client.query(
          `SELECT * FROM customer_restrictions
           WHERE identifier_type = $1 AND identifier_hash = $2
           FOR UPDATE`,
          [target.identifierType, target.identifierHash]
        );
        const existing = existingRes.rows[0];
        const prevStatus: CustomerRestrictionStatus = existing ? (existing.status as CustomerRestrictionStatus) : 'ativo';

        previousStates.push({
          identifierType: target.identifierType,
          identifierMasked: existing?.identifier_masked || target.identifierMasked,
          status: prevStatus,
        });

        const recordId = existing?.id || `crest_${now}_${crypto.randomBytes(4).toString('hex')}`;
        const upsertRes = await client.query(
          `INSERT INTO customer_restrictions (
             id, identifier_type, identifier_hash, identifier_masked, customer_name,
             phone_hash, phone_masked, cpf_hash, cpf_masked,
             status, reason, updated_by_admin_id, updated_by_admin_name, updated_by_admin_email,
             created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
           ON CONFLICT (identifier_type, identifier_hash) DO UPDATE SET
             identifier_masked = EXCLUDED.identifier_masked,
             customer_name = COALESCE(EXCLUDED.customer_name, customer_restrictions.customer_name),
             phone_hash = COALESCE(EXCLUDED.phone_hash, customer_restrictions.phone_hash),
             phone_masked = COALESCE(EXCLUDED.phone_masked, customer_restrictions.phone_masked),
             cpf_hash = COALESCE(EXCLUDED.cpf_hash, customer_restrictions.cpf_hash),
             cpf_masked = COALESCE(EXCLUDED.cpf_masked, customer_restrictions.cpf_masked),
             status = EXCLUDED.status,
             reason = EXCLUDED.reason,
             updated_by_admin_id = EXCLUDED.updated_by_admin_id,
             updated_by_admin_name = EXCLUDED.updated_by_admin_name,
             updated_by_admin_email = EXCLUDED.updated_by_admin_email,
             updated_at = EXCLUDED.updated_at
           RETURNING *`,
          [
            recordId,
            target.identifierType,
            target.identifierHash,
            target.identifierMasked,
            cleanName,
            resolvedPhoneHash,
            resolvedPhoneMasked,
            resolvedCpfHash,
            resolvedCpfMasked,
            targetStatus,
            sanitizedReason,
            params.adminId,
            params.adminName,
            maskedAdminEmail,
            now,
            now,
          ]
        );

        const mapped = this.mapRowToCustomerRestriction(upsertRes.rows[0]);
        updatedRecords.push(mapped);
        newStates.push({
          identifierType: target.identifierType,
          identifierMasked: mapped.identifierMasked,
          status: mapped.status,
        });
      }

      const primaryTarget = targets[0];
      const auditTargetId = `customer_${primaryTarget.identifierType}_${primaryTarget.identifierHash.slice(0, 12)}`;
      const audit = await this.recordAdminAuditLogWithClient(client, {
        adminId: params.adminId,
        adminName: params.adminName,
        adminEmail: params.adminEmail,
        targetType: 'customer',
        targetId: auditTargetId,
        action: actionAuditName,
        previousState: { states: previousStates },
        newState: {
          states: newStates,
          status: targetStatus,
          ...(cleanName ? { customerName: cleanName } : {}),
        },
        justification: sanitizedReason || undefined,
        ipAddress: params.ipAddress || undefined,
      });

      return {
        records: updatedRecords,
        status: targetStatus,
        action: params.action,
        previousStates,
        newStates,
        auditLogId: audit.id,
      };
    });
  }

  // ==========================================================================
  // MÓDULO FINANCEIRO COMPLETO (TAXAS, HISTÓRICO, RELATÓRIOS E STATUS)
  // ==========================================================================

  public async getKioskPaymentRates(kioskId: string): Promise<KioskPaymentModalityRates> {
    const res = await this.pool.query(
      `SELECT modality, fee_percentage, updated_at, updated_by_name
       FROM kiosk_payment_modality_rates
       WHERE kiosk_id = $1`,
      [kioskId]
    );
    const rates: KioskPaymentModalityRates = {
      credito: 0,
      debito: 0,
      pix: 0,
      dinheiro: 0,
      updatedAt: null,
      updatedByName: null,
    };
    let latestUpdatedAt = 0;
    for (const row of res.rows) {
      const mod = row.modality;
      if (!isValidPosPaymentModality(mod)) continue;
      const pct = Number(row.fee_percentage);
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
        rates[mod] = Math.round(pct * 100) / 100;
      }
      const uAt = Number(row.updated_at || 0);
      if (uAt >= latestUpdatedAt) {
        latestUpdatedAt = uAt;
        rates.updatedAt = uAt > 0 ? uAt : null;
        rates.updatedByName = row.updated_by_name ? String(row.updated_by_name) : null;
      }
    }
    return rates;
  }

  public async getKioskPaymentRateHistory(
    kioskId: string,
    limit: number = 50
  ): Promise<FinancialRateHistoryEntry[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit || 50)));
    const res = await this.pool.query(
      `SELECT id, kiosk_id, modality, previous_fee_percentage, new_fee_percentage,
              changed_by_operator_id, changed_by_name, created_at
       FROM financial_rate_change_history
       WHERE kiosk_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [kioskId, safeLimit]
    );
    return res.rows
      .filter((r) => isValidPosPaymentModality(r.modality))
      .map((r) => ({
        id: String(r.id),
        kioskId: String(r.kiosk_id),
        modality: r.modality as PosPaymentModality,
        previousFeePercentage: Number(r.previous_fee_percentage || 0),
        newFeePercentage: Number(r.new_fee_percentage || 0),
        changedByOperatorId: r.changed_by_operator_id ? String(r.changed_by_operator_id) : null,
        changedByName: r.changed_by_name ? String(r.changed_by_name) : null,
        createdAt: Number(r.created_at || 0),
      }));
  }

  public async updateKioskPaymentRates(params: {
    kioskId: string;
    rates: { credito: number; debito: number; pix: number; dinheiro: number };
    updatedByOperatorId?: string;
    updatedByName?: string;
    deviceId?: string;
    clientIp?: string;
  }): Promise<{ rates: KioskPaymentModalityRates; history: FinancialRateHistoryEntry[] }> {
    const validated: Record<PosPaymentModality, number> = {
      credito: 0,
      debito: 0,
      pix: 0,
      dinheiro: 0,
    };
    for (const mod of POS_PAYMENT_MODALITIES) {
      const check = validatePaymentFeePercentage((params.rates as any)?.[mod]);
      if (!check.valid || check.value === null) {
        throw new Error(`Taxa inválida para ${mod}: ${check.error || 'valor inválido.'}`);
      }
      validated[mod] = check.value;
    }

    const now = Date.now();
    await this.runInTransaction(async (client) => {
      const kioskCheck = await client.query('SELECT id FROM kiosks WHERE id = $1', [params.kioskId]);
      if (kioskCheck.rows.length === 0) {
        throw new Error('Quiosque não encontrado.');
      }

      const existingRes = await client.query(
        'SELECT modality, fee_percentage FROM kiosk_payment_modality_rates WHERE kiosk_id = $1 FOR UPDATE',
        [params.kioskId]
      );
      const prevMap = new Map<PosPaymentModality, number>();
      for (const r of existingRes.rows) {
        if (isValidPosPaymentModality(r.modality)) {
          prevMap.set(r.modality, Number(r.fee_percentage || 0));
        }
      }

      const changes: Array<{ modality: PosPaymentModality; from: number; to: number }> = [];
      for (const mod of POS_PAYMENT_MODALITIES) {
        const prev = prevMap.has(mod) ? prevMap.get(mod)! : 0;
        const next = validated[mod];
        await client.query(
          `INSERT INTO kiosk_payment_modality_rates (
            kiosk_id, modality, fee_percentage, updated_by_operator_id, updated_by_name, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7)
          ON CONFLICT (kiosk_id, modality)
          DO UPDATE SET
            fee_percentage = EXCLUDED.fee_percentage,
            updated_by_operator_id = EXCLUDED.updated_by_operator_id,
            updated_by_name = EXCLUDED.updated_by_name,
            updated_at = EXCLUDED.updated_at`,
          [
            params.kioskId,
            mod,
            next.toFixed(2),
            params.updatedByOperatorId || null,
            params.updatedByName || 'Proprietário',
            now,
            now,
          ]
        );

        if (!prevMap.has(mod) || Math.round(prev * 100) !== Math.round(next * 100)) {
          changes.push({ modality: mod, from: prev, to: next });
          await client.query(
            `INSERT INTO financial_rate_change_history (
              id, kiosk_id, modality, previous_fee_percentage, new_fee_percentage,
              changed_by_operator_id, changed_by_name, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              `frh_${now}_${mod}_${crypto.randomUUID().slice(0, 8)}`,
              params.kioskId,
              mod,
              prev.toFixed(2),
              next.toFixed(2),
              params.updatedByOperatorId || null,
              params.updatedByName || 'Proprietário',
              now,
            ]
          );
        }
      }

      if (changes.length > 0) {
        await this.recordAuditLogWithClient(client, {
          kioskId: params.kioskId,
          action: 'payment_modality_rates_updated',
          performedById: params.updatedByOperatorId || 'proprietario',
          performedByRole: 'proprietario',
          deviceId: params.deviceId,
          clientIp: params.clientIp,
          details: JSON.stringify({
            updatedByName: params.updatedByName || 'Proprietário',
            changes,
            rates: validated,
          }),
        });
      }
    });

    const [rates, history] = await Promise.all([
      this.getKioskPaymentRates(params.kioskId),
      this.getKioskPaymentRateHistory(params.kioskId, 50),
    ]);
    return { rates, history };
  }

  public async getKioskFinancialReport(params: {
    kioskId: string;
    periodPreset?: FinancialPeriodPreset | string | null;
    startDate?: string | null;
    endDate?: string | null;
    modality?: PosPaymentModality | null;
    status?: PaymentEntryStatus | null;
    search?: string | null;
    limit?: number;
  }): Promise<FinancialReportSummary> {
    const nowMs = Date.now();
    const range = resolveFinancialDateRange({
      preset: params.periodPreset,
      startDate: params.startDate,
      endDate: params.endDate,
      nowMs,
    });

    const kioskRes = await this.pool.query(
      'SELECT id, name, commission_percentage FROM kiosks WHERE id = $1',
      [params.kioskId]
    );
    if (kioskRes.rows.length === 0) {
      throw new Error('Quiosque não encontrado.');
    }
    const kioskName = String(kioskRes.rows[0].name || params.kioskId);
    const kioskCommissionPercentage = kioskRes.rows[0].commission_percentage;
    const rates = await this.getKioskPaymentRates(params.kioskId);

    const selectSql = `
      SELECT
        e.id, e.receipt_id, e.daily_closing_id, e.kiosk_id, e.umbrella_number,
        COALESCE(e.customer_name, r.customer_name) AS customer_name,
        e.payment_method, e.amount, e.amount_cents, e.entry_order,
        e.fee_percentage, e.fee_amount, e.fee_amount_cents,
        e.net_amount, e.net_amount_cents, e.payment_status, e.transaction_ref,
        e.status_updated_at, e.status_updated_by, e.status_reason, e.created_at,
        r.subtotal AS receipt_subtotal,
        r.tip_included AS receipt_tip_included,
        r.tip_amount AS receipt_tip_amount,
        r.total_amount AS receipt_total_amount,
        r.payment_method AS receipt_payment_method,
        r.closed_by_attendant_name
      FROM comanda_payment_entries e
      LEFT JOIN closed_comanda_receipts r ON r.id = e.receipt_id AND r.kiosk_id = e.kiosk_id
      WHERE e.kiosk_id = $1 AND e.created_at >= $2 AND e.created_at <= $3
      ORDER BY e.created_at DESC, e.entry_order ASC
    `;

    const [currentRes, prevRes] = await Promise.all([
      this.pool.query(selectSql, [params.kioskId, range.startMs, range.endMs]),
      this.pool.query(selectSql, [params.kioskId, range.previousStartMs, range.previousEndMs]),
    ]);

    return buildFinancialReportFromRows({
      kioskId: params.kioskId,
      kioskName,
      commissionPercentage: kioskCommissionPercentage,
      rates,
      periodPreset: range.preset,
      startDate: range.startDate,
      endDate: range.endDate,
      modalityFilter: params.modality || null,
      statusFilter: params.status || null,
      search: params.search || null,
      currentPeriodRows: currentRes.rows as RawFinancialPaymentRow[],
      previousPeriodRows: prevRes.rows as RawFinancialPaymentRow[],
      nowMs,
      limit: params.limit,
    });
  }

  public async getKioskFinancialTransactionById(
    kioskId: string,
    entryId: string
  ): Promise<FinancialTransactionEntry | null> {
    const res = await this.pool.query(
      `SELECT
        e.id, e.receipt_id, e.daily_closing_id, e.kiosk_id, e.umbrella_number,
        COALESCE(e.customer_name, r.customer_name) AS customer_name,
        e.payment_method, e.amount, e.amount_cents, e.entry_order,
        e.fee_percentage, e.fee_amount, e.fee_amount_cents,
        e.net_amount, e.net_amount_cents, e.payment_status, e.transaction_ref,
        e.status_updated_at, e.status_updated_by, e.status_reason, e.created_at,
        r.subtotal AS receipt_subtotal,
        r.tip_included AS receipt_tip_included,
        r.tip_amount AS receipt_tip_amount,
        r.total_amount AS receipt_total_amount,
        r.payment_method AS receipt_payment_method,
        r.closed_by_attendant_name
      FROM comanda_payment_entries e
      LEFT JOIN closed_comanda_receipts r ON r.id = e.receipt_id AND r.kiosk_id = e.kiosk_id
      WHERE e.kiosk_id = $1 AND e.id = $2
      LIMIT 1`,
      [kioskId, entryId]
    );
    if (res.rows.length === 0) return null;
    return normalizeRawFinancialRow(res.rows[0] as RawFinancialPaymentRow);
  }

  public async updateFinancialTransactionStatus(params: {
    kioskId: string;
    entryId: string;
    newStatus: PaymentEntryStatus;
    reason?: string | null;
    updatedByOperatorId?: string;
    updatedByName?: string;
    deviceId?: string;
    clientIp?: string;
  }): Promise<FinancialTransactionEntry> {
    if (!isValidPaymentEntryStatus(params.newStatus)) {
      throw new Error('Status de pagamento inválido.');
    }
    const cleanReason = String(params.reason || '').trim().slice(0, 300) || null;
    const now = Date.now();

    await this.runInTransaction(async (client) => {
      const existingRes = await client.query(
        'SELECT * FROM comanda_payment_entries WHERE kiosk_id = $1 AND id = $2 FOR UPDATE',
        [params.kioskId, params.entryId]
      );
      if (existingRes.rows.length === 0) {
        throw new Error('Registro de pagamento não encontrado neste quiosque.');
      }
      const row = existingRes.rows[0];
      const currentStatusRaw = String(row.payment_status || 'confirmado').trim();
      const currentStatus: PaymentEntryStatus = isValidPaymentEntryStatus(currentStatusRaw)
        ? currentStatusRaw
        : 'confirmado';

      if (currentStatus === params.newStatus) {
        return;
      }

      const allowed = ALLOWED_PAYMENT_STATUS_TRANSITIONS[currentStatus] || [];
      if (!allowed.includes(params.newStatus)) {
        throw new Error(
          `Transição de status não permitida: "${currentStatus}" → "${params.newStatus}".`
        );
      }

      await client.query(
        `UPDATE comanda_payment_entries
         SET payment_status = $1,
             status_updated_at = $2,
             status_updated_by = $3,
             status_reason = $4,
             updated_at = $2
         WHERE kiosk_id = $5 AND id = $6`,
        [
          params.newStatus,
          now,
          params.updatedByName || 'Proprietário',
          cleanReason,
          params.kioskId,
          params.entryId,
        ]
      );

      await this.recordAuditLogWithClient(client, {
        kioskId: params.kioskId,
        action: 'financial_payment_status_updated',
        performedById: params.updatedByOperatorId || 'proprietario',
        performedByRole: 'proprietario',
        deviceId: params.deviceId,
        clientIp: params.clientIp,
        details: JSON.stringify({
          entryId: params.entryId,
          receiptId: row.receipt_id,
          umbrellaNumber: row.umbrella_number,
          modality: row.payment_method,
          amount: Number(row.amount),
          previousStatus: currentStatus,
          newStatus: params.newStatus,
          reason: cleanReason,
          updatedByName: params.updatedByName || 'Proprietário',
        }),
      });
    });

    const updated = await this.getKioskFinancialTransactionById(params.kioskId, params.entryId);
    if (!updated) {
      throw new Error('Falha ao carregar registro financeiro atualizado.');
    }
    return updated;
  }

  // ============================================================================
  // SOLICITAÇÕES DOS QUIOSQUES (FALE CONOSCO & ALTERAÇÕES CADASTRAIS)
  // ============================================================================

  private mapSupportRequestEventRow(row: any): KioskSupportRequestEventRecord {
    let metadata: Record<string, unknown> | null = null;
    if (row.metadata_json) {
      try {
        metadata = JSON.parse(String(row.metadata_json));
      } catch {
        metadata = null;
      }
    }
    return {
      id: String(row.id),
      requestId: String(row.request_id),
      actorType: row.actor_type as KioskSupportActorType,
      actorId: String(row.actor_id),
      actorName: String(row.actor_name),
      eventType: row.event_type as KioskSupportRequestEventType,
      message: row.message !== null && row.message !== undefined ? String(row.message) : null,
      metadata,
      createdAt: Number(row.created_at),
    };
  }

  private mapSupportRequestRow(
    row: any,
    events: KioskSupportRequestEventRecord[]
  ): KioskSupportRequestRecord {
    let proposedChanges: KioskProfileProposedChanges | null = null;
    if (row.proposed_changes_json) {
      try {
        proposedChanges = sanitizeProposedKioskChanges(JSON.parse(String(row.proposed_changes_json)));
      } catch {
        proposedChanges = null;
      }
    }
    let previousSnapshot: KioskProfileProposedChanges | null = null;
    if (row.previous_snapshot_json) {
      try {
        previousSnapshot = JSON.parse(String(row.previous_snapshot_json));
      } catch {
        previousSnapshot = null;
      }
    }
    return {
      id: String(row.id),
      protocol: String(row.protocol),
      kioskId: String(row.kiosk_id),
      kioskName: String(row.kiosk_name),
      kioskCode: row.kiosk_code ? String(row.kiosk_code) : null,
      ownerOperatorId: String(row.owner_operator_id),
      ownerName: String(row.owner_name),
      requestType: (row.request_type === 'alteracao_cadastro' ? 'alteracao_cadastro' : 'geral') as KioskSupportRequestType,
      subject: String(row.subject),
      description: String(row.description),
      proposedChanges,
      previousSnapshot,
      status: row.status as KioskSupportRequestStatus,
      rejectionReason: row.rejection_reason ? String(row.rejection_reason) : null,
      adminUnread: Number(row.admin_unread) === 1,
      ownerUnread: Number(row.owner_unread) === 1,
      lastResponseText: row.last_response_text ? String(row.last_response_text) : null,
      lastResponseAt: row.last_response_at ? Number(row.last_response_at) : null,
      lastResponseByName: row.last_response_by_name ? String(row.last_response_by_name) : null,
      approvedByAdminId: row.approved_by_admin_id ? String(row.approved_by_admin_id) : null,
      approvedByAdminName: row.approved_by_admin_name ? String(row.approved_by_admin_name) : null,
      approvedAt: row.approved_at ? Number(row.approved_at) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      events,
    };
  }

  private async getSupportEventsForRequestIdsPg(
    queryable: pg.Pool | pg.PoolClient,
    requestIds: string[]
  ): Promise<Map<string, KioskSupportRequestEventRecord[]>> {
    const map = new Map<string, KioskSupportRequestEventRecord[]>();
    if (requestIds.length === 0) return map;
    const res = await queryable.query(
      `SELECT * FROM kiosk_support_request_events
       WHERE request_id = ANY($1::text[])
       ORDER BY created_at ASC, id ASC`,
      [requestIds]
    );
    for (const row of res.rows) {
      const ev = this.mapSupportRequestEventRow(row);
      const list = map.get(ev.requestId) || [];
      list.push(ev);
      map.set(ev.requestId, list);
    }
    return map;
  }

  private async appendSupportRequestEventPg(
    client: pg.PoolClient,
    params: {
      requestId: string;
      actorType: KioskSupportActorType;
      actorId: string;
      actorName: string;
      eventType: KioskSupportRequestEventType;
      message?: string | null;
      metadata?: Record<string, unknown> | null;
      createdAt: number;
    }
  ): Promise<void> {
    const eventId = `ksre_${params.createdAt}_${crypto.randomBytes(4).toString('hex')}`;
    await client.query(
      `INSERT INTO kiosk_support_request_events (
         id, request_id, actor_type, actor_id, actor_name, event_type, message, metadata_json, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        eventId,
        params.requestId,
        params.actorType,
        params.actorId,
        params.actorName,
        params.eventType,
        params.message ? String(params.message).trim().slice(0, 4000) : null,
        params.metadata ? JSON.stringify(params.metadata) : null,
        params.createdAt,
      ]
    );
  }

  public async createKioskSupportRequest(
    params: CreateKioskSupportRequestParams
  ): Promise<KioskSupportRequestRecord> {
    const cleanKioskId = String(params.kioskId || '').trim();
    const subject = String(params.subject || '').trim().slice(0, 160);
    const description = String(params.description || '').trim().slice(0, 4000);
    if (!cleanKioskId) {
      throw new Error('QUIOSQUE_NAO_ENCONTRADO');
    }
    if (subject.length < 3) {
      throw new Error('ASSUNTO_INVALIDO');
    }
    if (description.length < 10) {
      throw new Error('DESCRICAO_INVALIDA');
    }

    const requestType: KioskSupportRequestType =
      params.requestType === 'alteracao_cadastro' ? 'alteracao_cadastro' : 'geral';
    const sanitizedChanges =
      requestType === 'alteracao_cadastro'
        ? sanitizeProposedKioskChanges(params.proposedChanges)
        : null;

    if (requestType === 'alteracao_cadastro' && !sanitizedChanges) {
      throw new Error('ALTERACOES_PROPOSTAS_INVALIDAS');
    }

    const now = Date.now();
    const id = `ksr_${now}_${crypto.randomBytes(4).toString('hex')}`;
    const protocol = `PP-SOL-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    await this.runInTransaction(async (client) => {
      const kioskRes = await client.query(
        'SELECT id, name, code FROM kiosks WHERE id = $1 AND deleted_at IS NULL',
        [cleanKioskId]
      );
      const kioskRow = kioskRes.rows[0];
      if (!kioskRow) {
        throw new Error('QUIOSQUE_NAO_ENCONTRADO');
      }

      await client.query(
        `INSERT INTO kiosk_support_requests (
           id, protocol, kiosk_id, kiosk_name, kiosk_code, owner_operator_id, owner_name,
           request_type, subject, description, proposed_changes_json, previous_snapshot_json,
           status, rejection_reason, admin_unread, owner_unread,
           created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL, 'pendente', NULL, 1, 0, $12, $13)`,
        [
          id,
          protocol,
          String(kioskRow.id),
          String(kioskRow.name),
          kioskRow.code ? String(kioskRow.code) : null,
          String(params.ownerOperatorId),
          String(params.ownerName || 'Proprietário').slice(0, 128),
          requestType,
          subject,
          description,
          sanitizedChanges ? JSON.stringify(sanitizedChanges) : null,
          now,
          now,
        ]
      );

      await this.appendSupportRequestEventPg(client, {
        requestId: id,
        actorType: 'proprietario',
        actorId: String(params.ownerOperatorId),
        actorName: String(params.ownerName || 'Proprietário').slice(0, 128),
        eventType: 'criada',
        message: description,
        metadata: sanitizedChanges ? { requestedFields: Object.keys(sanitizedChanges) } : { requestType },
        createdAt: now,
      });

      await this.recordAuditLogWithClient(client, {
        kioskId: cleanKioskId,
        action: 'kiosk_support_request_created',
        performedById: params.ownerOperatorId,
        performedByRole: 'proprietario',
        clientIp: params.clientIp || undefined,
        details: JSON.stringify({
          requestId: id,
          protocol,
          requestType,
          subject,
          requestedFields: sanitizedChanges ? Object.keys(sanitizedChanges) : [],
        }),
      });
    });

    const created = await this.getKioskSupportRequestById(id);
    if (!created) {
      throw new Error('Falha ao carregar solicitação criada.');
    }
    return created;
  }

  public async listKioskSupportRequestsForKiosk(
    kioskId: string
  ): Promise<KioskSupportRequestRecord[]> {
    const cleanKioskId = String(kioskId || '').trim();
    if (!cleanKioskId) return [];
    const res = await this.pool.query(
      `SELECT * FROM kiosk_support_requests
       WHERE kiosk_id = $1
       ORDER BY created_at DESC`,
      [cleanKioskId]
    );
    const eventsMap = await this.getSupportEventsForRequestIdsPg(
      this.pool,
      res.rows.map((r) => String(r.id))
    );
    return res.rows.map((r) => this.mapSupportRequestRow(r, eventsMap.get(String(r.id)) || []));
  }

  public async listAllKioskSupportRequestsForAdmin(
    filters?: ListKioskSupportRequestsAdminFilters
  ): Promise<KioskSupportRequestRecord[]> {
    const conditions: string[] = [];
    const values: any[] = [];
    let idx = 1;

    if (filters?.status && filters.status !== 'todos') {
      conditions.push(`status = $${idx++}`);
      values.push(filters.status);
    }
    if (filters?.kioskId?.trim()) {
      conditions.push(`kiosk_id = $${idx++}`);
      values.push(filters.kioskId.trim());
    }
    if (filters?.unreadOnly) {
      conditions.push('admin_unread = 1');
    }
    if (filters?.query?.trim()) {
      const q = `%${filters.query.trim().toLowerCase()}%`;
      conditions.push(
        `(LOWER(subject) LIKE $${idx} OR LOWER(description) LIKE $${idx} OR LOWER(kiosk_name) LIKE $${idx} OR LOWER(owner_name) LIKE $${idx} OR LOWER(protocol) LIKE $${idx})`
      );
      values.push(q);
      idx += 1;
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(Number(filters?.limit) || 100, 1), 200);
    values.push(limit);

    const res = await this.pool.query(
      `SELECT * FROM kiosk_support_requests
       ${where}
       ORDER BY admin_unread DESC, created_at DESC
       LIMIT $${idx}`,
      values
    );
    const eventsMap = await this.getSupportEventsForRequestIdsPg(
      this.pool,
      res.rows.map((r) => String(r.id))
    );
    return res.rows.map((r) => this.mapSupportRequestRow(r, eventsMap.get(String(r.id)) || []));
  }

  public async getKioskSupportRequestById(
    requestId: string
  ): Promise<KioskSupportRequestRecord | null> {
    const cleanId = String(requestId || '').trim();
    if (!cleanId) return null;
    const res = await this.pool.query(
      'SELECT * FROM kiosk_support_requests WHERE id = $1',
      [cleanId]
    );
    const row = res.rows[0];
    if (!row) return null;
    const eventsMap = await this.getSupportEventsForRequestIdsPg(this.pool, [cleanId]);
    return this.mapSupportRequestRow(row, eventsMap.get(cleanId) || []);
  }

  public async getKioskSupportUnreadCountForAdmin(): Promise<number> {
    const res = await this.pool.query(
      'SELECT COUNT(*)::int AS cnt FROM kiosk_support_requests WHERE admin_unread = 1'
    );
    return Number(res.rows[0]?.cnt || 0);
  }

  public async markKioskSupportRequestInReview(
    params: KioskSupportAdminActionParams
  ): Promise<KioskSupportRequestRecord> {
    const now = Date.now();
    await this.runInTransaction(async (client) => {
      const res = await client.query(
        'SELECT * FROM kiosk_support_requests WHERE id = $1 FOR UPDATE',
        [params.requestId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('SOLICITACAO_NAO_ENCONTRADA');
      }
      const prevStatus = String(row.status);
      const kioskId = String(row.kiosk_id);
      const protocol = String(row.protocol);
      const nextStatus =
        prevStatus === 'concluida' || prevStatus === 'recusada' ? prevStatus : 'em_analise';

      await client.query(
        `UPDATE kiosk_support_requests
         SET status = $1, admin_unread = 0, updated_at = $2
         WHERE id = $3`,
        [nextStatus, now, params.requestId]
      );

      if (prevStatus !== nextStatus) {
        await this.appendSupportRequestEventPg(client, {
          requestId: params.requestId,
          actorType: 'superadmin',
          actorId: params.adminId,
          actorName: params.adminName,
          eventType: 'em_analise',
          message: 'Solicitação colocada em análise pela administração.',
          metadata: { previousStatus: prevStatus, newStatus: nextStatus },
          createdAt: now,
        });
      }

      await this.recordAdminAuditLogWithClient(client, {
        adminId: params.adminId,
        adminName: params.adminName,
        adminEmail: params.adminEmail,
        targetType: 'kiosk_support_request',
        targetId: params.requestId,
        action: 'kiosk_support_mark_in_review',
        previousState: { status: prevStatus, kioskId, protocol },
        newState: { status: nextStatus, adminUnread: false },
        justification: `Solicitação ${protocol} aberta/marcada em análise`,
        ipAddress: params.ipAddress || undefined,
      });
    });

    const updated = await this.getKioskSupportRequestById(params.requestId);
    if (!updated) throw new Error('SOLICITACAO_NAO_ENCONTRADA');
    return updated;
  }

  public async replyKioskSupportRequest(
    params: ReplyKioskSupportRequestParams
  ): Promise<KioskSupportRequestRecord> {
    const cleanMsg = String(params.message || '').trim().slice(0, 4000);
    if (cleanMsg.length < 3) {
      throw new Error('RESPOSTA_OBRIGATORIA');
    }

    const now = Date.now();
    await this.runInTransaction(async (client) => {
      const res = await client.query(
        'SELECT * FROM kiosk_support_requests WHERE id = $1 FOR UPDATE',
        [params.requestId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('SOLICITACAO_NAO_ENCONTRADA');
      }
      const prevStatus = String(row.status);
      const kioskId = String(row.kiosk_id);
      const protocol = String(row.protocol);
      let nextStatus: KioskSupportRequestStatus =
        params.markStatus === 'concluida' ? 'concluida' : 'respondida';
      if (prevStatus === 'recusada' && params.markStatus !== 'concluida') {
        nextStatus = 'recusada';
      }

      await client.query(
        `UPDATE kiosk_support_requests
         SET status = $1,
             admin_unread = 0,
             owner_unread = 1,
             last_response_text = $2,
             last_response_at = $3,
             last_response_by_name = $4,
             updated_at = $5
         WHERE id = $6`,
        [nextStatus, cleanMsg, now, params.adminName, now, params.requestId]
      );

      await this.appendSupportRequestEventPg(client, {
        requestId: params.requestId,
        actorType: 'superadmin',
        actorId: params.adminId,
        actorName: params.adminName,
        eventType: 'resposta',
        message: cleanMsg,
        metadata: { previousStatus: prevStatus, newStatus: nextStatus },
        createdAt: now,
      });

      if (nextStatus === 'concluida' && prevStatus !== 'concluida') {
        await this.appendSupportRequestEventPg(client, {
          requestId: params.requestId,
          actorType: 'superadmin',
          actorId: params.adminId,
          actorName: params.adminName,
          eventType: 'concluida',
          message: 'Solicitação encerrada como concluída após resposta.',
          metadata: { previousStatus: prevStatus, newStatus: 'concluida' },
          createdAt: now + 1,
        });
      }

      await this.recordAdminAuditLogWithClient(client, {
        adminId: params.adminId,
        adminName: params.adminName,
        adminEmail: params.adminEmail,
        targetType: 'kiosk_support_request',
        targetId: params.requestId,
        action: 'kiosk_support_reply',
        previousState: { status: prevStatus, kioskId, protocol },
        newState: { status: nextStatus, replyLength: cleanMsg.length },
        justification: cleanMsg.slice(0, 240),
        ipAddress: params.ipAddress || undefined,
      });
    });

    const updated = await this.getKioskSupportRequestById(params.requestId);
    if (!updated) throw new Error('SOLICITACAO_NAO_ENCONTRADA');
    return updated;
  }

  public async completeKioskSupportRequest(
    params: KioskSupportAdminActionParams & { note?: string }
  ): Promise<KioskSupportRequestRecord> {
    const now = Date.now();
    const note = params.note ? String(params.note).trim().slice(0, 2000) : '';

    await this.runInTransaction(async (client) => {
      const res = await client.query(
        'SELECT * FROM kiosk_support_requests WHERE id = $1 FOR UPDATE',
        [params.requestId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('SOLICITACAO_NAO_ENCONTRADA');
      }
      const prevStatus = String(row.status);
      const kioskId = String(row.kiosk_id);
      const protocol = String(row.protocol);

      await client.query(
        `UPDATE kiosk_support_requests
         SET status = 'concluida',
             admin_unread = 0,
             owner_unread = 1,
             updated_at = $1
         WHERE id = $2`,
        [now, params.requestId]
      );

      await this.appendSupportRequestEventPg(client, {
        requestId: params.requestId,
        actorType: 'superadmin',
        actorId: params.adminId,
        actorName: params.adminName,
        eventType: 'concluida',
        message: note || 'Solicitação marcada como concluída.',
        metadata: { previousStatus: prevStatus, newStatus: 'concluida' },
        createdAt: now,
      });

      await this.recordAdminAuditLogWithClient(client, {
        adminId: params.adminId,
        adminName: params.adminName,
        adminEmail: params.adminEmail,
        targetType: 'kiosk_support_request',
        targetId: params.requestId,
        action: 'kiosk_support_complete',
        previousState: { status: prevStatus, kioskId, protocol },
        newState: { status: 'concluida' },
        justification: note || `Solicitação ${protocol} concluída`,
        ipAddress: params.ipAddress || undefined,
      });
    });

    const updated = await this.getKioskSupportRequestById(params.requestId);
    if (!updated) throw new Error('SOLICITACAO_NAO_ENCONTRADA');
    return updated;
  }

  public async rejectKioskSupportRequest(
    params: KioskSupportAdminActionParams & { reason: string }
  ): Promise<KioskSupportRequestRecord> {
    const cleanReason = String(params.reason || '').trim().slice(0, 2000);
    if (cleanReason.length < 5) {
      throw new Error('MOTIVO_RECUSA_OBRIGATORIO');
    }

    const now = Date.now();
    await this.runInTransaction(async (client) => {
      const res = await client.query(
        'SELECT * FROM kiosk_support_requests WHERE id = $1 FOR UPDATE',
        [params.requestId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('SOLICITACAO_NAO_ENCONTRADA');
      }
      const prevStatus = String(row.status);
      const kioskId = String(row.kiosk_id);
      const protocol = String(row.protocol);

      await client.query(
        `UPDATE kiosk_support_requests
         SET status = 'recusada',
             rejection_reason = $1,
             admin_unread = 0,
             owner_unread = 1,
             last_response_text = $1,
             last_response_at = $2,
             last_response_by_name = $3,
             updated_at = $2
         WHERE id = $4`,
        [cleanReason, now, params.adminName, params.requestId]
      );

      await this.appendSupportRequestEventPg(client, {
        requestId: params.requestId,
        actorType: 'superadmin',
        actorId: params.adminId,
        actorName: params.adminName,
        eventType: 'recusada',
        message: cleanReason,
        metadata: { previousStatus: prevStatus, newStatus: 'recusada' },
        createdAt: now,
      });

      await this.recordAdminAuditLogWithClient(client, {
        adminId: params.adminId,
        adminName: params.adminName,
        adminEmail: params.adminEmail,
        targetType: 'kiosk_support_request',
        targetId: params.requestId,
        action: 'kiosk_support_reject',
        previousState: { status: prevStatus, kioskId, protocol },
        newState: { status: 'recusada', reason: cleanReason },
        justification: cleanReason,
        ipAddress: params.ipAddress || undefined,
      });
    });

    const updated = await this.getKioskSupportRequestById(params.requestId);
    if (!updated) throw new Error('SOLICITACAO_NAO_ENCONTRADA');
    return updated;
  }

  public async approveKioskProfileChangeRequest(
    params: KioskSupportAdminActionParams & { note?: string }
  ): Promise<{ request: KioskSupportRequestRecord; kiosk: KioskProfile }> {
    const reqRecord = await this.getKioskSupportRequestById(params.requestId);
    if (!reqRecord) {
      throw new Error('SOLICITACAO_NAO_ENCONTRADA');
    }
    if (reqRecord.requestType !== 'alteracao_cadastro' || !reqRecord.proposedChanges) {
      throw new Error('SOLICITACAO_NAO_E_ALTERACAO_CADASTRAL');
    }
    if (reqRecord.approvedAt) {
      throw new Error('SOLICITACAO_JA_APROVADA');
    }
    if (reqRecord.status === 'recusada' || reqRecord.status === 'concluida') {
      throw new Error('SOLICITACAO_ENCERRADA');
    }

    const currentKiosk = await this.getKiosk(reqRecord.kioskId);
    if (!currentKiosk) {
      throw new Error('QUIOSQUE_NAO_ENCONTRADO');
    }

    const previousSnapshot: KioskProfileProposedChanges = {};
    for (const field of ALLOWED_KIOSK_PROFILE_CHANGE_FIELDS) {
      const currentVal = (currentKiosk as any)[field];
      if (currentVal !== undefined && currentVal !== null) {
        previousSnapshot[field] = String(currentVal);
      }
    }

    const changes = reqRecord.proposedChanges;
    const mergedPayload = {
      kioskId: currentKiosk.id,
      name: changes.name ?? currentKiosk.name,
      legalName: changes.legalName ?? currentKiosk.legalName ?? currentKiosk.name,
      documentType: ((changes.documentType ?? currentKiosk.documentType) === 'CPF' ? 'CPF' : 'CNPJ') as 'CPF' | 'CNPJ',
      documentNumber: changes.documentNumber ?? currentKiosk.documentNumber ?? '',
      beach: changes.beach ?? currentKiosk.beach,
      cep: changes.cep ?? currentKiosk.cep,
      street: changes.street ?? currentKiosk.street,
      number: changes.number ?? currentKiosk.number,
      neighborhood: changes.neighborhood ?? currentKiosk.neighborhood,
      complement: changes.complement ?? currentKiosk.complement,
      referencePoint: changes.referencePoint ?? currentKiosk.referencePoint,
      address: changes.address ?? currentKiosk.address,
      city: changes.city ?? currentKiosk.city,
      state: changes.state ?? currentKiosk.state,
      phone: changes.phone ?? currentKiosk.phone ?? '',
      whatsapp: changes.whatsapp ?? currentKiosk.whatsapp,
      email: changes.email ?? currentKiosk.email ?? '',
      managerName: changes.managerName ?? currentKiosk.managerName ?? '',
      performedByOperatorId: `superadmin:${params.adminId}`,
      performedByRole: 'superadmin',
      clientIp: params.ipAddress || undefined,
    };

    const updatedKiosk = await this.updateKioskProfile(mergedPayload);
    const now = Date.now();
    const note = params.note ? String(params.note).trim().slice(0, 2000) : '';

    await this.runInTransaction(async (client) => {
      await client.query(
        `UPDATE kiosk_support_requests
         SET status = 'concluida',
             previous_snapshot_json = $1,
             approved_by_admin_id = $2,
             approved_by_admin_name = $3,
             approved_at = $4,
             admin_unread = 0,
             owner_unread = 1,
             last_response_text = $5,
             last_response_at = $4,
             last_response_by_name = $3,
             updated_at = $4
         WHERE id = $6`,
        [
          JSON.stringify(previousSnapshot),
          params.adminId,
          params.adminName,
          now,
          note || 'Alteração cadastral aprovada e aplicada ao quiosque.',
          params.requestId,
        ]
      );

      await this.appendSupportRequestEventPg(client, {
        requestId: params.requestId,
        actorType: 'superadmin',
        actorId: params.adminId,
        actorName: params.adminName,
        eventType: 'alteracao_aprovada',
        message: note || 'Alteração cadastral aprovada explicitamente pelo superadmin e aplicada.',
        metadata: {
          requestedByOperatorId: reqRecord.ownerOperatorId,
          requestedByName: reqRecord.ownerName,
          changedFields: Object.keys(changes),
          previousSnapshot,
          appliedChanges: changes,
        },
        createdAt: now,
      });

      await this.recordAdminAuditLogWithClient(client, {
        adminId: params.adminId,
        adminName: params.adminName,
        adminEmail: params.adminEmail,
        targetType: 'kiosk_support_request',
        targetId: params.requestId,
        action: 'kiosk_profile_change_approved',
        previousState: {
          kioskId: reqRecord.kioskId,
          protocol: reqRecord.protocol,
          requestedBy: reqRecord.ownerName,
          status: reqRecord.status,
          changedFields: Object.keys(changes),
        },
        newState: {
          status: 'concluida',
          approvedByAdminId: params.adminId,
          approvedByAdminName: params.adminName,
          approvedAt: now,
        },
        justification: note || `Aprovação explícita da solicitação cadastral ${reqRecord.protocol}`,
        ipAddress: params.ipAddress || undefined,
      });
    });

    const refreshed = await this.getKioskSupportRequestById(params.requestId);
    if (!refreshed) throw new Error('SOLICITACAO_NAO_ENCONTRADA');
    return { request: refreshed, kiosk: updatedKiosk };
  }

  public async close(): Promise<void> {
    if (this.isExternalPool) {
      return;
    }
    try {
      await this.pool.end();
    } catch {
      // ignore
    }
  }
}
