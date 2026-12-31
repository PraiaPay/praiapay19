/**
 * PRAIAPAY — Armazenamento Persistente de Operações (SQLite)
 * 
 * Gerencia persistência oficial de:
 * 1. Quiosques e Cardápios Oficiais
 * 2. Comandas de Guarda-Sóis (Sessões e Fechamentos)
 * 3. Fila de Pedidos com Preços Calculados no Servidor
 * 4. Controle Atômico de Estoque e Prevenção de Duplicidade (Idempotência)
 * 
 * Totalmente isolado do banco de verificação de contatos (praiapay_verification.sqlite),
 * garantindo integridade e zero risco de apagar dados de verificação.
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  KioskProfile,
  MenuItem,
  OrderItemEntry,
  UmbrellaSession,
  BillClosingRequest,
  DailyClosingRecord,
  ClosedReceiptItem,
  ClosedComandaReceipt,
  ZeroConsumptionClosingRecord,
  PosPaymentEntry,
  AttendantCallEntry,
  INITIAL_KIOSKS,
  DEFAULT_ATTENDANTS,
} from '../../data/kiosksData';
import { getBrazilTimeStr, getBrazilDateStr, getBrazilDisplayDateStr } from '../../utils/brazilTime';
import { PAIRING_CODE_PREFIX, PAIRING_CODE_SUFFIX_LENGTH, normalizePairingCode } from '../../utils/pairingCode';
import {
  ALLOWED_KIOSK_PROFILE_CHANGE_FIELDS,
  sanitizeProposedKioskChanges,
} from '../../utils/kioskSupportRequests';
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
  OnboardingRequestStatus,
  OnboardingRequestOrigin,
  KioskOnboardingRequestRecord,
  CreateOnboardingRequestParams,
  AdminAuditLogRecord,
  CreateAdminAuditLogParams,
  RequestOnboardingInfoParams,
  RejectOnboardingRequestParams,
  ApproveOnboardingRequestParams,
  ApproveOnboardingResult,
  SuspendKioskParams,
  ReactivateKioskParams,
  UpdateKioskProfileParams,
  ChangeAttendantPinParams,
  DailyCashClosingEntry,
  DailyClosingSummaryData,
  CreateDailyCashClosingParams,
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
  CheckCustomerRestrictionParams,
  CheckCustomerRestrictionResult,
  ListCustomerRestrictionsFilters,
  ApplyCustomerRestrictionParams,
  ApplyCustomerRestrictionResult,
} from './IOperationsStorage.js';
import { hydrateKioskAttendants } from './kioskAttendantHydration.js';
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
import {
  toCents,
  fromCents,
  calculateSubtotal,
  calculateServiceFee,
  calculateCommission,
  addMoney,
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
  MONTHLY_BILLING_EVALUATION_MS,
  DEFAULT_DELINQUENCY_SUSPENSION_DAYS,
  calculateDaysPastDue,
  isCycleEligibleForDelinquencySuspension,
  resolveKioskAggregateBillingStatus,
  PosUnderpaymentError,
  PosPaymentValidationError,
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
import type {
  PosPaymentModality,
  PaymentEntryStatus,
  FinancialPeriodPreset,
  KioskPaymentModalityRates,
  FinancialRateHistoryEntry,
  FinancialReportSummary,
  FinancialTransactionEntry,
} from '../../data/kiosksData.js';

import {
  hashPassword,
  verifyPassword,
  hashPin,
  verifyPin,
  validatePasswordStrength,
} from './cryptoUtils.js';
import {
  assertTestDbIsolation,
  OFFICIAL_OPERATIONS_DB_PATH,
  resolveSqliteDbPath,
  SqlitePathSource,
} from './dbPaths.js';
import { maskEmail, maskPhone, sanitizeAuditValue } from '../utils/sensitiveRedaction.js';
import { validateDocument, formatCPF, formatCNPJ } from '../../utils/documentValidator.js';
import { formatCEP, formatFullAddress } from '../../utils/cepService.js';

export type { PublicKioskProfile };
export { hashPassword, verifyPassword, hashPin, verifyPin };

export interface SqliteStartupDiagnostics {
  adapter: 'sqlite';
  dbPath: string;
  source: SqlitePathSource;
  existedBeforeOpen: boolean;
  isOpen: boolean;
  journalMode: string;
  tableCount: number;
}

const REQUIRED_CORE_TABLES = [
  'kiosks',
  'menu_items',
  'umbrellas',
  'orders',
  'daily_closings',
  'daily_cash_closings',
  'operator_accounts',
  'admin_users',
  'admin_audit_log',
] as const;

export class SqliteOperationsStorage implements IOperationsStorage {
  private db: DatabaseSync;
  private readonly dbPath: string;
  private readonly resolvedSource: SqlitePathSource;
  private readonly existedBeforeOpen: boolean;
  private journalMode = 'unknown';
  private isClosed = false;

  constructor(customPath?: string) {
    const resolved = resolveSqliteDbPath({
      customPath,
      envVarName: 'OPERATIONS_DB_PATH',
      defaultPath: OFFICIAL_OPERATIONS_DB_PATH,
    });
    assertTestDbIsolation({
      resolvedPath: resolved.dbPath,
      officialPath: OFFICIAL_OPERATIONS_DB_PATH,
      envVarName: 'OPERATIONS_DB_PATH',
    });
    this.dbPath = resolved.dbPath;
    this.resolvedSource = resolved.source;

    if (this.dbPath !== ':memory:') {
      if (fs.existsSync(this.dbPath) && fs.statSync(this.dbPath).isDirectory()) {
        throw new Error(
          `[SQLITE_INVALID_PATH] O caminho configurado aponta para um diretório e não para um arquivo SQLite: "${this.dbPath}".`
        );
      }

      this.existedBeforeOpen = fs.existsSync(this.dbPath);

      if (process.env.SQLITE_REQUIRE_EXISTING === 'true' && !this.existedBeforeOpen) {
        throw new Error(
          `[SQLITE_MISSING_DB] Banco SQLite obrigatório não encontrado em "${this.dbPath}" (SQLITE_REQUIRE_EXISTING=true).`
        );
      }

      const dir = path.dirname(this.dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      } else {
        try {
          fs.chmodSync(dir, 0o700);
        } catch {
          // ignora se chmod não for suportado no ambiente
        }
      }
    } else {
      this.existedBeforeOpen = false;
    }

    try {
      this.db = new DatabaseSync(this.dbPath);
    } catch (err: any) {
      throw new Error(
        `[SQLITE_OPEN_ERROR] Falha ao abrir o banco SQLite em "${this.dbPath}": ${err?.message || err}`
      );
    }

    if (this.dbPath !== ':memory:') {
      try {
        fs.chmodSync(this.dbPath, 0o600);
      } catch {
        // ignora se chmod não for suportado
      }
    }

    this.initializeSchema();
    // Requisito 3: Desativa a recriação automática de dados de demonstração na inicialização normal do sistema.
    // O isolamento para testes automatizados permite que suites de teste forneçam ou invoquem explicitamente
    // o seed quando necessário (ex: process.env.ENABLE_TEST_SEED === 'true' ou chamada explícita nos testes).
    if (process.env.ENABLE_TEST_SEED === 'true') {
      this.seedInitialKiosksIfEmpty(INITIAL_KIOSKS);
      this.seedDefaultAttendantsIfEmpty();
    }
  }

  private initializeSchema(): void {
    if (this.dbPath !== ':memory:') {
      try {
        const walRow = this.db.prepare('PRAGMA journal_mode = WAL;').get() as
          | { journal_mode?: string }
          | undefined;
        this.journalMode = String(walRow?.journal_mode || 'wal').toLowerCase();
        this.db.exec('PRAGMA synchronous = NORMAL;');
        this.db.exec('PRAGMA busy_timeout = 10000;');
      } catch (err: any) {
        throw new Error(
          `[SQLITE_WAL_ERROR] Falha ao configurar modo WAL em "${this.dbPath}": ${err?.message || err}`
        );
      }
    } else {
      this.journalMode = 'memory';
    }

    // Garante integridade referencial para todas as FKs declaradas (incluindo cobrança da plataforma)
    this.db.exec('PRAGMA foreign_keys = ON;');

    // Tabela de quiosques
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kiosks (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        legal_name TEXT,
        document_type TEXT,
        document_number TEXT,
        beach TEXT NOT NULL,
        address TEXT,
        cep TEXT,
        street TEXT,
        number TEXT,
        neighborhood TEXT,
        complement TEXT,
        reference_point TEXT,
        city TEXT NOT NULL,
        state TEXT NOT NULL,
        phone TEXT NOT NULL,
        whatsapp TEXT,
        email TEXT,
        region TEXT NOT NULL,
        total_umbrellas INTEGER NOT NULL,
        occupied_umbrellas INTEGER NOT NULL DEFAULT 0,
        active_orders_count INTEGER NOT NULL DEFAULT 0,
        avg_wait_minutes INTEGER NOT NULL DEFAULT 15,
        monthly_revenue REAL NOT NULL DEFAULT 0,
        monthly_growth_percent REAL NOT NULL DEFAULT 0,
        target_growth_percent REAL NOT NULL DEFAULT 20,
        monetization_model TEXT NOT NULL DEFAULT 'percentage',
        fixed_monthly_fee REAL NOT NULL DEFAULT 0,
        commission_percentage REAL NOT NULL DEFAULT 2.0,
        manager_name TEXT NOT NULL,
        rating REAL NOT NULL DEFAULT 5.0,
        raw_attendants TEXT,
        raw_rewards TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    // Migrações dinâmicas de colunas de endereço para tabelas existentes
    try { this.db.exec(`ALTER TABLE kiosks ADD COLUMN cep TEXT;`); } catch {}
    try { this.db.exec(`ALTER TABLE kiosks ADD COLUMN street TEXT;`); } catch {}
    try { this.db.exec(`ALTER TABLE kiosks ADD COLUMN number TEXT;`); } catch {}
    try { this.db.exec(`ALTER TABLE kiosks ADD COLUMN neighborhood TEXT;`); } catch {}
    try { this.db.exec(`ALTER TABLE kiosks ADD COLUMN complement TEXT;`); } catch {}
    try { this.db.exec(`ALTER TABLE kiosks ADD COLUMN reference_point TEXT;`); } catch {}

    // Tabela de itens de cardápio oficiais (fonte da verdade de preços e estoque)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS menu_items (
        id TEXT NOT NULL,
        kiosk_id TEXT NOT NULL,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        description TEXT NOT NULL,
        price REAL NOT NULL,
        prep_time_minutes INTEGER NOT NULL,
        in_stock INTEGER NOT NULL DEFAULT 1,
        stock_quantity INTEGER DEFAULT 99,
        image_url TEXT,
        serving_info TEXT,
        voice_keywords TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (kiosk_id, id)
      );
      CREATE INDEX IF NOT EXISTS idx_menu_kiosk ON menu_items (kiosk_id);
    `);

    // Tabela de guarda-sóis e comandas ativas
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS umbrellas (
        kiosk_id TEXT NOT NULL,
        umbrella_number INTEGER NOT NULL,
        umbrella_id TEXT,
        qr_code_hash TEXT NOT NULL,
        qr_version INTEGER NOT NULL DEFAULT 1,
        qr_active INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'Livre',
        customer_name TEXT,
        customer_phone TEXT,
        phone_hash TEXT,
        security_code TEXT,
        registered_device_id TEXT,
        registered_device_label TEXT,
        card_brand TEXT,
        card_last4 TEXT,
        card_token TEXT,
        card_token_verified INTEGER DEFAULT 0,
        location_enabled INTEGER DEFAULT 1,
        coordinates TEXT,
        people_count INTEGER DEFAULT 2,
        limit_mode TEXT DEFAULT 'per_person',
        spending_limit REAL DEFAULT 150,
        check_in_time TEXT,
        customer_phone_verified INTEGER DEFAULT 0,
        customer_phone_proof TEXT,
        customer_email TEXT,
        customer_email_verified INTEGER DEFAULT 0,
        customer_email_proof TEXT,
        bill_closing TEXT,
        active_sale_id TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (kiosk_id, umbrella_number)
      );
      CREATE INDEX IF NOT EXISTS idx_umbrella_status ON umbrellas (kiosk_id, status);
    `);

    // Migração idempotente de identificador permanente, versão/status de QR Code e phone_hash
    try {
      const umbCols = (this.db.prepare('PRAGMA table_info(umbrellas)').all() as any[]).map((c) => c.name);
      if (!umbCols.includes('umbrella_id')) {
        this.db.exec('ALTER TABLE umbrellas ADD COLUMN umbrella_id TEXT;');
      }
      if (!umbCols.includes('qr_version')) {
        this.db.exec('ALTER TABLE umbrellas ADD COLUMN qr_version INTEGER NOT NULL DEFAULT 1;');
      }
      if (!umbCols.includes('qr_active')) {
        this.db.exec('ALTER TABLE umbrellas ADD COLUMN qr_active INTEGER NOT NULL DEFAULT 1;');
      }
      if (!umbCols.includes('phone_hash')) {
        this.db.exec('ALTER TABLE umbrellas ADD COLUMN phone_hash TEXT;');
      }

      const missingIdRows = this.db
        .prepare("SELECT kiosk_id, umbrella_number FROM umbrellas WHERE umbrella_id IS NULL OR TRIM(umbrella_id) = ''")
        .all() as Array<{ kiosk_id: string; umbrella_number: number }>;
      if (missingIdRows.length > 0) {
        const backfillStmt = this.db.prepare(
          'UPDATE umbrellas SET umbrella_id = ? WHERE kiosk_id = ? AND umbrella_number = ?'
        );
        for (const r of missingIdRows) {
          backfillStmt.run(this.generatePermanentUmbrellaId(), r.kiosk_id, r.umbrella_number);
        }
      }

      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_umbrellas_umbrella_id ON umbrellas (umbrella_id);');
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_umbrellas_kiosk_qr_active ON umbrellas (kiosk_id, qr_active);');
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_umbrellas_kiosk_phone_hash ON umbrellas (kiosk_id, phone_hash);');
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_umbrellas_phone_hash ON umbrellas (phone_hash);');
    } catch {}

    // Tabela de pedidos oficiais (fila de produção na cozinha e areia)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        order_group_id TEXT,
        kiosk_id TEXT NOT NULL,
        umbrella_number INTEGER NOT NULL,
        menu_item_id TEXT NOT NULL,
        name TEXT NOT NULL,
        unit_price REAL NOT NULL,
        quantity INTEGER NOT NULL,
        notes TEXT,
        ordered_by TEXT NOT NULL,
        ordered_via TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Aguardando Aceite',
        estimated_minutes INTEGER NOT NULL,
        timestamp TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        accepted_at TEXT,
        ready_at TEXT,
        delivered_at TEXT,
        verified_security_code TEXT,
        denied_reason TEXT,
        denied_at TEXT,
        client_request_id TEXT,
        delivery_pin_hash TEXT,
        delivery_pin_code TEXT,
        failed_delivery_pin_attempts INTEGER DEFAULT 0,
        delivery_pin_locked_until INTEGER DEFAULT 0,
        phone_hash TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_orders_kiosk ON orders (kiosk_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_orders_umbrella ON orders (kiosk_id, umbrella_number);
      CREATE INDEX IF NOT EXISTS idx_orders_client_req ON orders (client_request_id);
    `);

    try { this.db.exec("ALTER TABLE umbrellas ADD COLUMN last_delivery_pin_hash TEXT;"); } catch {}
    try { this.db.exec("ALTER TABLE orders ADD COLUMN order_group_id TEXT;"); } catch {}
    try { this.db.exec("ALTER TABLE orders ADD COLUMN delivery_pin_hash TEXT;"); } catch {}
    try { this.db.exec("ALTER TABLE orders ADD COLUMN delivery_pin_code TEXT;"); } catch {}
    try { this.db.exec("ALTER TABLE orders ADD COLUMN failed_delivery_pin_attempts INTEGER DEFAULT 0;"); } catch {}
    try { this.db.exec("ALTER TABLE orders ADD COLUMN delivery_pin_locked_until INTEGER DEFAULT 0;"); } catch {}
    try { this.db.exec("ALTER TABLE orders ADD COLUMN active_sale_id TEXT;"); } catch {}
    try { this.db.exec("ALTER TABLE orders ADD COLUMN phone_hash TEXT;"); } catch {}
    try { this.db.exec("UPDATE orders SET order_group_id = id WHERE order_group_id IS NULL OR TRIM(order_group_id) = '';"); } catch {}
    try { this.db.exec("CREATE INDEX IF NOT EXISTS idx_orders_kiosk_group ON orders (kiosk_id, order_group_id);"); } catch {}
    try {
      this.db.exec(`
        UPDATE orders 
        SET status = 'Arquivado',
            delivery_pin_code = NULL,
            delivery_pin_hash = NULL,
            failed_delivery_pin_attempts = 0,
            delivery_pin_locked_until = 0
        WHERE status != 'Arquivado' 
          AND umbrella_number IN (SELECT umbrella_number FROM umbrellas WHERE status = 'Livre')
          AND EXISTS (
            SELECT 1 FROM closed_comanda_receipts r 
            WHERE r.kiosk_id = orders.kiosk_id 
              AND r.umbrella_number = orders.umbrella_number 
              AND r.created_at >= orders.created_at
          );
      `);
    } catch {}

    // Tabela de fechamentos diários consolidados
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS daily_closings (
        id TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL,
        date TEXT NOT NULL,
        day_sales_subtotal REAL NOT NULL,
        day_tips_collected REAL NOT NULL,
        commission_percentage REAL NOT NULL,
        commission_due REAL NOT NULL,
        status TEXT NOT NULL,
        closed_at INTEGER NOT NULL,
        closed_by_attendant_id TEXT,
        closed_by_attendant_name TEXT,
        closed_by_device_id TEXT,
        umbrella_number INTEGER,
        pos_amount_received REAL,
        pos_difference REAL,
        security_card_charged INTEGER DEFAULT 0,
        security_card_charge_reason TEXT
      );
    `);

    // Tabela de fechamentos diários consolidados do caixa (Etapa 2.1)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS daily_cash_closings (
        id TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL,
        closing_date TEXT NOT NULL,
        period_start INTEGER NOT NULL,
        period_end INTEGER NOT NULL,
        sales_count INTEGER NOT NULL DEFAULT 0,
        day_sales_subtotal REAL NOT NULL DEFAULT 0,
        day_tips_collected REAL NOT NULL DEFAULT 0,
        total_pos_received REAL NOT NULL DEFAULT 0,
        commission_percentage REAL NOT NULL DEFAULT 2.0,
        commission_due REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'fechado',
        closed_by_operator_id TEXT NOT NULL,
        closed_by_operator_name TEXT NOT NULL,
        closed_by_role TEXT NOT NULL,
        closed_by_device_id TEXT,
        notes TEXT,
        closed_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_daily_cash_closings_kiosk_date
        ON daily_cash_closings (kiosk_id, closing_date, closed_at DESC);
    `);

    // Tabela de imagens persistentes de produtos (armazenamento independente de localStorage e tempdir)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS product_images (
        id TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        data TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_product_images_kiosk ON product_images (kiosk_id);
    `);

    // Tabela atômica de controle de tentativas e bloqueio de PIN de entrega
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS delivery_pin_attempts (
        kiosk_id TEXT NOT NULL,
        umbrella_number INTEGER NOT NULL,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (kiosk_id, umbrella_number)
      );
    `);

    // Tabela imutável de extratos de comandas encerradas e pagas (acesso exclusivo do cliente proprietário em modo somente leitura)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS closed_comanda_receipts (
        id TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL,
        umbrella_number INTEGER NOT NULL,
        customer_name TEXT,
        customer_phone TEXT,
        phone_hash TEXT,
        registered_device_id TEXT,
        comanda_token TEXT,
        subtotal REAL NOT NULL,
        tip_included INTEGER NOT NULL DEFAULT 1,
        tip_amount REAL NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL,
        people_count INTEGER NOT NULL DEFAULT 1,
        amount_per_person REAL NOT NULL,
        payment_method TEXT NOT NULL,
        pos_amount_received REAL,
        pos_difference REAL,
        closed_by_attendant_id TEXT,
        closed_by_attendant_name TEXT,
        closed_by_device_id TEXT,
        finalized_at INTEGER NOT NULL,
        items_json TEXT NOT NULL,
        bill_closing_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_closed_receipts_umbrella ON closed_comanda_receipts (kiosk_id, umbrella_number, finalized_at);
      CREATE INDEX IF NOT EXISTS idx_closed_receipts_phone ON closed_comanda_receipts (kiosk_id, phone_hash);
      CREATE INDEX IF NOT EXISTS idx_closed_receipts_token ON closed_comanda_receipts (comanda_token);
    `);

    // Tabela de registros históricos de comandas encerradas sem consumo
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS zero_consumption_closings (
        id TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL,
        umbrella_number INTEGER NOT NULL,
        active_sale_id TEXT,
        customer_name TEXT,
        customer_phone TEXT,
        phone_hash TEXT,
        registered_device_id TEXT,
        opened_at INTEGER NOT NULL,
        closed_at INTEGER NOT NULL,
        confirmed_by_attendant_id TEXT NOT NULL,
        confirmed_by_attendant_name TEXT NOT NULL,
        confirmed_by_device_id TEXT,
        closure_reason TEXT NOT NULL DEFAULT 'Encerrada sem consumo',
        total_amount REAL NOT NULL DEFAULT 0.0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_zero_closings_kiosk ON zero_consumption_closings (kiosk_id, umbrella_number, closed_at);
      CREATE INDEX IF NOT EXISTS idx_zero_closings_phone ON zero_consumption_closings (kiosk_id, phone_hash);
    `);

    // Tabela de contas de operadores (autenticação com hash scrypt e bloqueio de tentativas)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS operator_accounts (
        id TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        name TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        failed_login_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER NOT NULL DEFAULT 0,
        must_change_password INTEGER NOT NULL DEFAULT 0,
        token_version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_operator_username ON operator_accounts (username);
      CREATE INDEX IF NOT EXISTS idx_operator_kiosk ON operator_accounts (kiosk_id);
    `);

    // Limpeza de produtos de demonstração fictícios pré-definidos (preserva produtos reais adicionados)
    this.db.exec(`
      DELETE FROM menu_items 
      WHERE id IN (
        'item-moqueca-camarao', 'item-polvo-grelhado', 'item-isca-peixe', 
        'item-queijo-coalho', 'item-caipirinha-caju', 'item-agua-coco-balde', 
        'item-acai-tigela', 'item-cocada-cremosa', 'item-pastel-siri'
      );
    `);

    // Revogação e desativação forçada de credenciais de demonstração anteriores (comprometidas)
    this.db.exec(`
      UPDATE operator_accounts 
      SET active = 0, updated_at = ${Date.now()}
      WHERE LOWER(username) IN ('gestor_cumbuco', 'gestor_carneiros');
    `);

    // 1. Tabela de Membros Atendentes do Quiosque
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS attendant_members (
        id TEXT NOT NULL,
        kiosk_id TEXT NOT NULL,
        name TEXT NOT NULL,
        pin_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'atendente',
        status TEXT NOT NULL DEFAULT 'ativo',
        failed_pin_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER NOT NULL DEFAULT 0,
        must_change_pin INTEGER NOT NULL DEFAULT 0,
        current_device_id TEXT,
        last_login_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (kiosk_id, id)
      );
      CREATE INDEX IF NOT EXISTS idx_attendants_kiosk ON attendant_members (kiosk_id);
    `);

    // 2. Tabela de Sessões de Dispositivos (Controle Estrito de Celulares Compartilhados)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS attendant_device_sessions (
        session_id TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL,
        attendant_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_device_sessions_device ON attendant_device_sessions (kiosk_id, device_id);
      CREATE INDEX IF NOT EXISTS idx_device_sessions_attendant ON attendant_device_sessions (attendant_id);
    `);

    // 3. Tabela de Rate Limiting e Throttling de PIN por Dispositivo / IP
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS device_pin_throttling (
        composite_key TEXT PRIMARY KEY,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER NOT NULL DEFAULT 0,
        last_attempt_at INTEGER NOT NULL
      );
    `);

    // 3.1. Tabela de Bloqueio Persistido de Operações Administrativas por PIN do Gerente (5 minutos)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS manager_auth_lockout (
        kiosk_id TEXT PRIMARY KEY,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER NOT NULL DEFAULT 0,
        last_attempt_at INTEGER NOT NULL DEFAULT 0
      );
    `);

    // 4. Tabela de Atribuição Oficial de Guarda-Sóis (attendant_id NULL = Desatribuído)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS umbrella_assignments (
        kiosk_id TEXT NOT NULL,
        umbrella_number INTEGER NOT NULL,
        attendant_id TEXT,
        assigned_device_id TEXT,
        assigned_by_operator_id TEXT,
        assigned_at INTEGER,
        transfer_status TEXT NOT NULL DEFAULT 'nenhum',
        pending_target_attendant_id TEXT,
        pending_requested_by TEXT,
        pending_requested_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (kiosk_id, umbrella_number)
      );
      CREATE INDEX IF NOT EXISTS idx_umbrella_assignments_attendant ON umbrella_assignments (kiosk_id, attendant_id);
    `);

    // 5. Histórico Completo e Imutável (Append-Only) de Atribuições e Transferências
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS umbrella_assignment_history (
        id TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL,
        umbrella_number INTEGER NOT NULL,
        previous_attendant_id TEXT,
        previous_attendant_name TEXT,
        new_attendant_id TEXT,
        new_attendant_name TEXT,
        requested_by TEXT NOT NULL,
        confirmed_by TEXT,
        action_type TEXT NOT NULL,
        justification TEXT,
        timestamp INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_umbrella_history ON umbrella_assignment_history (kiosk_id, umbrella_number, timestamp DESC);
    `);

    // 6. Auditoria Geral e Imutável (Append-Only) de Eventos Operacionais de Atendentes
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS attendant_audit_log (
        id TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL,
        attendant_id TEXT,
        operator_id TEXT,
        action TEXT NOT NULL,
        device_id TEXT,
        ip_address TEXT,
        details TEXT,
        timestamp INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_attendant_audit ON attendant_audit_log (kiosk_id, timestamp DESC);
    `);

    // 7. Tabela de Dispositivos Celulares Autorizados do Quiosque
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kiosk_authorized_devices (
        id TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_label TEXT NOT NULL,
        attendant_id TEXT,
        attendant_name TEXT NOT NULL,
        is_manager_device INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'ativo',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_used_at INTEGER,
        created_by_operator_id TEXT NOT NULL,
        UNIQUE (kiosk_id, device_id)
      );
      CREATE INDEX IF NOT EXISTS idx_kiosk_devices_kiosk ON kiosk_authorized_devices (kiosk_id, status);
      CREATE INDEX IF NOT EXISTS idx_kiosk_devices_device ON kiosk_authorized_devices (device_id);
      -- Índice único parcial garantindo no máximo UM aparelho principal ativo por quiosque
      CREATE UNIQUE INDEX IF NOT EXISTS uq_kiosk_manager_device 
        ON kiosk_authorized_devices (kiosk_id) 
        WHERE is_manager_device = 1 AND status = 'ativo';
    `);

    // 8. Tabela de Tickets Temporários de Pareamento de Dispositivo (Uso Único)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS device_pairing_tickets (
        ticket_code TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL,
        attendant_id TEXT,
        attendant_name TEXT,
        is_manager_device INTEGER NOT NULL DEFAULT 0,
        device_label TEXT,
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        used_by_device_id TEXT,
        created_at INTEGER NOT NULL,
        created_by_operator_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pairing_tickets_kiosk ON device_pairing_tickets (kiosk_id, expires_at);
    `);

    // 9. Tabela de Tickets de Ação Administrativa Temporária (Sem tráfego repetido de PIN)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS admin_action_tickets (
        ticket_id TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL,
        operator_id TEXT NOT NULL,
        action TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_admin_tickets_kiosk ON admin_action_tickets (kiosk_id, action, expires_at);
    `);

    // 10. Tabela de Chamados de Atendente ("Chamar atendente")
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS attendant_calls (
        id TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL,
        umbrella_number INTEGER NOT NULL,
        active_sale_id TEXT,
        customer_name TEXT NOT NULL,
        phone_hash TEXT,
        status TEXT NOT NULL DEFAULT 'pendente',
        created_at INTEGER NOT NULL,
        accepted_by_attendant_id TEXT,
        accepted_by_name TEXT,
        accepted_at INTEGER,
        closed_by_attendant_id TEXT,
        closed_by_name TEXT,
        closed_at INTEGER,
        cancelled_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_attendant_calls_kiosk_status_created
        ON attendant_calls (kiosk_id, status, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_attendant_calls_sale_created
        ON attendant_calls (kiosk_id, umbrella_number, active_sale_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_attendant_calls_kiosk_in_progress
        ON attendant_calls (kiosk_id, status, accepted_by_attendant_id, accepted_at ASC);
    `);

    // Migração dinâmica para bancos SQLite já inicializados antes da etapa 016
    try {
      const callCols = this.db.prepare("PRAGMA table_info(attendant_calls)").all() as Array<{ name: string }>;
      const callColSet = new Set(callCols.map((col) => col.name));
      if (!callColSet.has('closed_by_attendant_id')) {
        this.db.exec('ALTER TABLE attendant_calls ADD COLUMN closed_by_attendant_id TEXT;');
      }
      if (!callColSet.has('closed_by_name')) {
        this.db.exec('ALTER TABLE attendant_calls ADD COLUMN closed_by_name TEXT;');
      }
      if (!callColSet.has('closed_at')) {
        this.db.exec('ALTER TABLE attendant_calls ADD COLUMN closed_at INTEGER;');
      }
      this.db.exec(`
        DROP INDEX IF EXISTS uq_attendant_calls_pending_umbrella;
        UPDATE attendant_calls
        SET
          status = 'encerrado',
          closed_at = COALESCE(closed_at, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
          closed_by_name = COALESCE(closed_by_name, accepted_by_name, 'Migração 016')
        WHERE id IN (
          SELECT id FROM (
            SELECT
              id,
              ROW_NUMBER() OVER (
                PARTITION BY kiosk_id, umbrella_number
                ORDER BY
                  CASE WHEN status = 'pendente' THEN 0 ELSE 1 END ASC,
                  created_at DESC,
                  id DESC
              ) AS rn
            FROM attendant_calls
            WHERE status IN ('pendente', 'aceito')
          ) ranked
          WHERE ranked.rn > 1
        );
        CREATE UNIQUE INDEX IF NOT EXISTS uq_attendant_calls_open_umbrella
          ON attendant_calls (kiosk_id, umbrella_number)
          WHERE status IN ('pendente', 'aceito');
      `);
    } catch {
      // ignora em caso de execução concorrente
    }

    // Migração Dinâmica e Não-Destrutiva da Tabela kiosks (Coluna notification_target)
    try {
      const kioskCols = this.db.prepare("PRAGMA table_info(kiosks)").all() as Array<{ name: string }>;
      const kioskColSet = new Set(kioskCols.map((col) => col.name));
      if (!kioskColSet.has('notification_target')) {
        this.db.exec("ALTER TABLE kiosks ADD COLUMN notification_target TEXT NOT NULL DEFAULT 'todos';");
      }
    } catch {
      // Ignora erro se coluna já existir
    }

    // Migração Dinâmica e Não-Destrutiva da Tabela daily_closings (Auditoria estruturada de fechamentos)
    try {
      const closingCols = this.db.prepare("PRAGMA table_info(daily_closings)").all() as Array<{ name: string }>;
      const closingColSet = new Set(closingCols.map((col) => col.name));
      if (!closingColSet.has('closed_by_attendant_id')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN closed_by_attendant_id TEXT;");
      }
      if (!closingColSet.has('closed_by_attendant_name')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN closed_by_attendant_name TEXT;");
      }
      if (!closingColSet.has('closed_by_device_id')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN closed_by_device_id TEXT;");
      }
      if (!closingColSet.has('umbrella_number')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN umbrella_number INTEGER;");
      }
      if (!closingColSet.has('pos_amount_received')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN pos_amount_received REAL;");
      }
      if (!closingColSet.has('pos_difference')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN pos_difference REAL;");
      }
      if (!closingColSet.has('security_card_charged')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN security_card_charged INTEGER DEFAULT 0;");
      }
      if (!closingColSet.has('security_card_charge_reason')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN security_card_charge_reason TEXT;");
      }
    } catch {
      // Ignora se colunas já existirem
    }

    // Migração Dinâmica e Não-Destrutiva da Tabela orders (Novas colunas de autoria e responsabilidade)
    try {
      const tableInfo = this.db.prepare("PRAGMA table_info(orders)").all() as Array<{ name: string }>;
      const columnNames = new Set(tableInfo.map((col) => col.name));

      if (!columnNames.has('responsible_attendant_id')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN responsible_attendant_id TEXT;");
      }
      if (!columnNames.has('responsible_attendant_name')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN responsible_attendant_name TEXT;");
      }
      if (!columnNames.has('placed_by_operator_id')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN placed_by_operator_id TEXT;");
      }
      if (!columnNames.has('placed_by_operator_name')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN placed_by_operator_name TEXT;");
      }
      if (!columnNames.has('origin_device_id')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN origin_device_id TEXT;");
      }
      if (!columnNames.has('accepted_at')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN accepted_at TEXT;");
      }
      if (!columnNames.has('ready_at')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN ready_at TEXT;");
      }
      if (!columnNames.has('accepted_by_attendant_id')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN accepted_by_attendant_id TEXT;");
      }
      if (!columnNames.has('accepted_by_attendant_name')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN accepted_by_attendant_name TEXT;");
      }
      if (!columnNames.has('ready_by_attendant_id')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN ready_by_attendant_id TEXT;");
      }
      if (!columnNames.has('ready_by_attendant_name')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN ready_by_attendant_name TEXT;");
      }
      if (!columnNames.has('delivered_by_attendant_id')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN delivered_by_attendant_id TEXT;");
      }
      if (!columnNames.has('delivered_by_attendant_name')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN delivered_by_attendant_name TEXT;");
      }
      if (!columnNames.has('delivered_by_device_id')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN delivered_by_device_id TEXT;");
      }
      if (!columnNames.has('delivery_pin_hash')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN delivery_pin_hash TEXT;");
      }
      if (!columnNames.has('delivery_pin_code')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN delivery_pin_code TEXT;");
      }
      if (!columnNames.has('failed_delivery_pin_attempts')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN failed_delivery_pin_attempts INTEGER DEFAULT 0;");
      }
      if (!columnNames.has('delivery_pin_locked_until')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN delivery_pin_locked_until INTEGER DEFAULT 0;");
      }
      if (!columnNames.has('phone_hash')) {
        this.db.exec("ALTER TABLE orders ADD COLUMN phone_hash TEXT;");
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_orders_kiosk_phone_hash ON orders (kiosk_id, phone_hash);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_orders_phone_hash ON orders (phone_hash);");
    } catch {
      // Ignora erro se colunas já existirem
    }

    // Backfill idempotente de phone_hash e saneamento retroativo de dados residuais (Etapa 3.4.1)
    try {
      const occupiedMissingHash = this.db
        .prepare("SELECT kiosk_id, umbrella_number, customer_phone FROM umbrellas WHERE status != 'Livre' AND (phone_hash IS NULL OR TRIM(phone_hash) = '') AND customer_phone IS NOT NULL")
        .all() as Array<{ kiosk_id: string; umbrella_number: number; customer_phone: string }>;
      if (occupiedMissingHash.length > 0) {
        const updateHashStmt = this.db.prepare(
          'UPDATE umbrellas SET phone_hash = ? WHERE kiosk_id = ? AND umbrella_number = ?'
        );
        for (const r of occupiedMissingHash) {
          const hash = this.computePhoneHash(r.customer_phone);
          if (hash) {
            updateHashStmt.run(hash, r.kiosk_id, r.umbrella_number);
          }
        }
      }

      // Backfill orders.phone_hash para pedidos ativos de guarda-sóis ocupados
      this.db.exec(`
        UPDATE orders
        SET phone_hash = (
          SELECT u.phone_hash FROM umbrellas u
          WHERE u.kiosk_id = orders.kiosk_id
            AND u.umbrella_number = orders.umbrella_number
            AND u.status != 'Livre'
        )
        WHERE status != 'Arquivado'
          AND (phone_hash IS NULL OR TRIM(phone_hash) = '')
          AND EXISTS (
            SELECT 1 FROM umbrellas u
            WHERE u.kiosk_id = orders.kiosk_id
              AND u.umbrella_number = orders.umbrella_number
              AND u.status != 'Livre'
              AND u.phone_hash IS NOT NULL
          );
      `);

      // Backfill orders.phone_hash via zero_consumption_closings (active_sale_id)
      this.db.exec(`
        UPDATE orders
        SET phone_hash = (
          SELECT z.phone_hash FROM zero_consumption_closings z
          WHERE z.kiosk_id = orders.kiosk_id
            AND z.active_sale_id = orders.active_sale_id
            AND z.phone_hash IS NOT NULL
          LIMIT 1
        )
        WHERE (phone_hash IS NULL OR TRIM(phone_hash) = '')
          AND active_sale_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM zero_consumption_closings z
            WHERE z.kiosk_id = orders.kiosk_id
              AND z.active_sale_id = orders.active_sale_id
              AND z.phone_hash IS NOT NULL
          );
      `);

      // Sanea resíduos pessoais em guarda-sóis já liberados ('Livre')
      this.db.exec(`
        UPDATE umbrellas
        SET customer_name = NULL,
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
            check_in_time = NULL,
            customer_phone_verified = 0,
            customer_phone_proof = NULL,
            customer_email = NULL,
            customer_email_verified = 0,
            customer_email_proof = NULL,
            bill_closing = NULL,
            active_sale_id = NULL
        WHERE status = 'Livre'
          AND (
            customer_name IS NOT NULL OR
            customer_phone IS NOT NULL OR
            phone_hash IS NOT NULL OR
            security_code IS NOT NULL OR
            registered_device_id IS NOT NULL OR
            registered_device_label IS NOT NULL OR
            card_brand IS NOT NULL OR
            (card_last4 IS NOT NULL AND card_last4 != '') OR
            card_token IS NOT NULL OR
            COALESCE(card_token_verified, 0) != 0 OR
            COALESCE(location_enabled, 0) != 0 OR
            coordinates IS NOT NULL OR
            check_in_time IS NOT NULL OR
            COALESCE(customer_phone_verified, 0) != 0 OR
            customer_phone_proof IS NOT NULL OR
            customer_email IS NOT NULL OR
            COALESCE(customer_email_verified, 0) != 0 OR
            customer_email_proof IS NOT NULL OR
            bill_closing IS NOT NULL OR
            active_sale_id IS NOT NULL
          );
      `);

      // Remove PINs de entrega de pedidos já encerrados/entregues/negados (preserva pedidos ativos)
      this.db.exec(`
        UPDATE orders
        SET delivery_pin_code = NULL,
            delivery_pin_hash = NULL,
            failed_delivery_pin_attempts = 0,
            delivery_pin_locked_until = 0
        WHERE status IN ('Arquivado', 'Entregue no Guarda-Sol', 'Negado · Produto Acabou')
          AND (
            delivery_pin_code IS NOT NULL OR
            delivery_pin_hash IS NOT NULL OR
            COALESCE(failed_delivery_pin_attempts, 0) != 0 OR
            COALESCE(delivery_pin_locked_until, 0) != 0
          );
      `);

      // Remove registros órfãos de tentativas de PIN para guarda-sóis já liberados
      this.db.exec(`
        DELETE FROM delivery_pin_attempts
        WHERE EXISTS (
          SELECT 1 FROM umbrellas u
          WHERE u.kiosk_id = delivery_pin_attempts.kiosk_id
            AND u.umbrella_number = delivery_pin_attempts.umbrella_number
            AND u.status = 'Livre'
        );
      `);
    } catch {
      // Ignora em tabelas recém-criadas sem registros
    }

    // 10. Tabela de Administradores da Plataforma (PraiaPay Admin)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS admin_users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        failed_login_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER NOT NULL DEFAULT 0,
        token_version INTEGER NOT NULL DEFAULT 1,
        last_login_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_email ON admin_users (email);
    `);

    // 10.1. Tabelas de Recuperação Segura de Senha Administrativa por OTP (uso único e lockout)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS admin_password_reset_tokens (
        id TEXT PRIMARY KEY,
        admin_id TEXT NOT NULL,
        email_hash TEXT NOT NULL,
        otp_hash TEXT NOT NULL,
        otp_salt TEXT NOT NULL,
        attempts_count INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        requested_ip TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_admin_pwd_reset_admin
        ON admin_password_reset_tokens (admin_id, consumed_at, expires_at);
      CREATE INDEX IF NOT EXISTS idx_admin_pwd_reset_email
        ON admin_password_reset_tokens (email_hash, created_at DESC);

      CREATE TABLE IF NOT EXISTS admin_password_reset_lockouts (
        email_hash TEXT PRIMARY KEY,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
    `);

    // 11. Tabela de Solicitações de Cadastro de Quiosques (Onboarding)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kiosk_onboarding_requests (
        id TEXT PRIMARY KEY,
        protocol TEXT,
        origin TEXT NOT NULL DEFAULT 'pre_cadastro',
        kiosk_name TEXT NOT NULL,
        legal_name TEXT,
        document_type TEXT,
        document_number TEXT,
        beach TEXT NOT NULL,
        cep TEXT,
        street TEXT,
        number TEXT,
        neighborhood TEXT,
        complement TEXT,
        reference_point TEXT,
        city TEXT NOT NULL,
        state TEXT NOT NULL,
        region TEXT NOT NULL,
        phone TEXT NOT NULL,
        whatsapp TEXT,
        email TEXT NOT NULL,
        manager_name TEXT NOT NULL,
        requested_umbrellas INTEGER NOT NULL DEFAULT 20,
        phone_verified INTEGER NOT NULL DEFAULT 0,
        email_verified INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'em_analise',
        reviewer_admin_id TEXT,
        reviewer_notes TEXT,
        rejection_reason TEXT,
        internal_notes TEXT,
        documents TEXT,
        approved_kiosk_id TEXT,
        reviewed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_onboarding_status ON kiosk_onboarding_requests (status);
      CREATE INDEX IF NOT EXISTS idx_onboarding_email ON kiosk_onboarding_requests (email);
      CREATE INDEX IF NOT EXISTS idx_onboarding_document ON kiosk_onboarding_requests (document_number);
    `);

    // Migração dinâmica não-destrutiva de novas colunas
    try { this.db.exec("ALTER TABLE kiosk_onboarding_requests ADD COLUMN protocol TEXT;"); } catch {}
    try { this.db.exec("ALTER TABLE kiosk_onboarding_requests ADD COLUMN internal_notes TEXT;"); } catch {}
    try { this.db.exec("ALTER TABLE kiosk_onboarding_requests ADD COLUMN documents TEXT;"); } catch {}
    try { this.db.exec("ALTER TABLE attendant_members ADD COLUMN must_change_pin INTEGER NOT NULL DEFAULT 0;"); } catch {}
    try { this.db.exec("CREATE INDEX IF NOT EXISTS idx_onboarding_protocol ON kiosk_onboarding_requests (protocol);"); } catch {}

    // 12. Tabela de Auditoria Administrativa da Plataforma
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS admin_audit_log (
        id TEXT PRIMARY KEY,
        admin_id TEXT NOT NULL,
        admin_name TEXT NOT NULL,
        admin_email TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        action TEXT NOT NULL,
        previous_state TEXT,
        new_state TEXT,
        justification TEXT,
        ip_address TEXT,
        user_agent TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_admin_audit_admin ON admin_audit_log (admin_id);
      CREATE INDEX IF NOT EXISTS idx_admin_audit_target ON admin_audit_log (target_type, target_id);
      CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_log (created_at);
    `);

    // 13. Tabela Persistente de Controle de Taxa de Pré-Cadastro (Rate Limiting por IP)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pre_register_rate_limits (
        ip TEXT NOT NULL,
        requested_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_prereg_rate_ip ON pre_register_rate_limits (ip, requested_at);
    `);

    // 14. Tabela de Bloqueio e Suspensão Global de Clientes (LGPD / Exclusivo Superadmin)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS customer_restrictions (
        id TEXT PRIMARY KEY,
        identifier_type TEXT NOT NULL CHECK (identifier_type IN ('phone', 'cpf')),
        identifier_hash TEXT NOT NULL,
        identifier_masked TEXT NOT NULL,
        customer_name TEXT,
        phone_hash TEXT,
        phone_masked TEXT,
        cpf_hash TEXT,
        cpf_masked TEXT,
        status TEXT NOT NULL CHECK (status IN ('ativo', 'bloqueado', 'suspenso')),
        reason TEXT NOT NULL,
        updated_by_admin_id TEXT NOT NULL,
        updated_by_admin_name TEXT NOT NULL,
        updated_by_admin_email TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (identifier_type, identifier_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_customer_restrictions_lookup ON customer_restrictions (status, identifier_type, identifier_hash);
      CREATE INDEX IF NOT EXISTS idx_customer_restrictions_phone_hash ON customer_restrictions (phone_hash);
      CREATE INDEX IF NOT EXISTS idx_customer_restrictions_cpf_hash ON customer_restrictions (cpf_hash);
      CREATE INDEX IF NOT EXISTS idx_customer_restrictions_updated_at ON customer_restrictions (updated_at);
    `);

    // 15. Tabela de Solicitações dos Quiosques (Fale Conosco e Alterações Cadastrais com Aprovação)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kiosk_support_requests (
        id TEXT PRIMARY KEY,
        protocol TEXT NOT NULL UNIQUE,
        kiosk_id TEXT NOT NULL,
        kiosk_name TEXT NOT NULL,
        kiosk_code TEXT,
        owner_operator_id TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        request_type TEXT NOT NULL DEFAULT 'geral'
          CHECK (request_type IN ('geral', 'alteracao_cadastro')),
        subject TEXT NOT NULL,
        description TEXT NOT NULL,
        proposed_changes_json TEXT,
        previous_snapshot_json TEXT,
        status TEXT NOT NULL DEFAULT 'pendente'
          CHECK (status IN ('pendente', 'em_analise', 'respondida', 'concluida', 'recusada')),
        rejection_reason TEXT,
        admin_unread INTEGER NOT NULL DEFAULT 1,
        owner_unread INTEGER NOT NULL DEFAULT 0,
        last_response_text TEXT,
        last_response_at INTEGER,
        last_response_by_name TEXT,
        approved_by_admin_id TEXT,
        approved_by_admin_name TEXT,
        approved_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kiosk_support_request_events (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL REFERENCES kiosk_support_requests(id) ON DELETE CASCADE,
        actor_type TEXT NOT NULL CHECK (actor_type IN ('proprietario', 'superadmin')),
        actor_id TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type IN ('criada', 'em_analise', 'resposta', 'concluida', 'recusada', 'alteracao_aprovada')),
        message TEXT,
        metadata_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_kiosk_support_req_kiosk_created ON kiosk_support_requests (kiosk_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_kiosk_support_req_status_unread ON kiosk_support_requests (status, admin_unread, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_kiosk_support_req_updated_at ON kiosk_support_requests (updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_kiosk_support_req_events_req ON kiosk_support_request_events (request_id, created_at ASC);
    `);

    try {
      const umbCols = this.db.prepare("PRAGMA table_info(umbrellas)").all() as Array<{ name: string }>;
      const umbColSet = new Set(umbCols.map((c) => c.name));
      if (!umbColSet.has('customer_cpf_hash')) {
        this.db.exec('ALTER TABLE umbrellas ADD COLUMN customer_cpf_hash TEXT;');
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_umbrellas_customer_cpf_hash ON umbrellas (customer_cpf_hash);');
    } catch {
      // ignora se já existir
    }

    // Migração de colunas de controle de suspensão na tabela kiosks
    try {
      const kioskCols = this.db.prepare("PRAGMA table_info(kiosks)").all() as Array<{ name: string }>;
      const kioskColSet = new Set(kioskCols.map((col) => col.name));
      if (!kioskColSet.has('status')) {
        this.db.exec("ALTER TABLE kiosks ADD COLUMN status TEXT NOT NULL DEFAULT 'ativo';");
      }
      if (!kioskColSet.has('suspension_reason')) {
        this.db.exec("ALTER TABLE kiosks ADD COLUMN suspension_reason TEXT;");
      }
      if (!kioskColSet.has('suspended_at')) {
        this.db.exec("ALTER TABLE kiosks ADD COLUMN suspended_at INTEGER;");
      }
      if (!kioskColSet.has('suspended_by_admin_id')) {
        this.db.exec("ALTER TABLE kiosks ADD COLUMN suspended_by_admin_id TEXT;");
      }
      if (!kioskColSet.has('deleted_at')) {
        this.db.exec("ALTER TABLE kiosks ADD COLUMN deleted_at INTEGER;");
      }
      if (!kioskColSet.has('billing_frequency')) {
        this.db.exec("ALTER TABLE kiosks ADD COLUMN billing_frequency TEXT NOT NULL DEFAULT 'quinzenal' CHECK (billing_frequency IN ('quinzenal', 'mensal'));");
      }
      if (!kioskColSet.has('billing_started_at')) {
        this.db.exec("ALTER TABLE kiosks ADD COLUMN billing_started_at INTEGER;");
      }
      if (!kioskColSet.has('billing_status')) {
        this.db.exec("ALTER TABLE kiosks ADD COLUMN billing_status TEXT NOT NULL DEFAULT 'regular' CHECK (billing_status IN ('regular', 'aviso_vencimento', 'em_atraso', 'suspenso_inadimplencia'));");
      }
      if (!kioskColSet.has('monthly_billing_eligible_at')) {
        this.db.exec("ALTER TABLE kiosks ADD COLUMN monthly_billing_eligible_at INTEGER;");
      }
      if (!kioskColSet.has('monthly_eligibility_reviewed_at')) {
        this.db.exec("ALTER TABLE kiosks ADD COLUMN monthly_eligibility_reviewed_at INTEGER;");
      }
      if (!kioskColSet.has('monthly_eligibility_reviewed_by_admin_id')) {
        this.db.exec("ALTER TABLE kiosks ADD COLUMN monthly_eligibility_reviewed_by_admin_id TEXT;");
      }
      if (!kioskColSet.has('settlement_mode')) {
        this.db.exec("ALTER TABLE kiosks ADD COLUMN settlement_mode TEXT NOT NULL DEFAULT 'fatura_manual' CHECK (settlement_mode IN ('fatura_manual', 'split_automatico'));");
      }

      // Backfill idempotente do marco de cobrança e elegibilidade mensal (+90 dias, sem mudança automática de frequência)
      this.db.exec(`
        UPDATE kiosks
        SET billing_started_at = created_at
        WHERE billing_started_at IS NULL;
      `);
      this.db.exec(`
        UPDATE kiosks
        SET monthly_billing_eligible_at = COALESCE(billing_started_at, created_at) + ${MONTHLY_BILLING_EVALUATION_MS}
        WHERE monthly_billing_eligible_at IS NULL;
      `);
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_kiosks_billing_status
          ON kiosks (billing_status, billing_frequency);
      `);
    } catch {
      // Ignora erro se colunas já existirem
    }

    // 14. Controle de Cobrança da Comissão da Plataforma (Etapa A — Ciclos, Pagamentos e Avisos)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kiosk_billing_cycles (
        id TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL REFERENCES kiosks(id) ON DELETE RESTRICT,
        cycle_key TEXT NOT NULL,
        billing_frequency TEXT NOT NULL DEFAULT 'quinzenal' CHECK (billing_frequency IN ('quinzenal', 'mensal')),
        period_start_date TEXT NOT NULL,
        period_end_date TEXT NOT NULL,
        period_start_ms INTEGER NOT NULL,
        period_end_ms INTEGER NOT NULL,
        issued_date TEXT NOT NULL,
        issued_at INTEGER NOT NULL,
        due_date TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        sales_count INTEGER NOT NULL DEFAULT 0 CHECK (sales_count >= 0),
        products_subtotal REAL NOT NULL DEFAULT 0 CHECK (products_subtotal >= 0),
        tips_excluded_total REAL NOT NULL DEFAULT 0 CHECK (tips_excluded_total >= 0),
        cancelled_excluded_count INTEGER NOT NULL DEFAULT 0 CHECK (cancelled_excluded_count >= 0),
        cancelled_excluded_total REAL NOT NULL DEFAULT 0 CHECK (cancelled_excluded_total >= 0),
        commission_percentage REAL NOT NULL DEFAULT 2.0 CHECK (commission_percentage >= 0 AND commission_percentage <= 100),
        gross_commission_due REAL NOT NULL DEFAULT 0 CHECK (gross_commission_due >= 0),
        already_split_amount REAL NOT NULL DEFAULT 0 CHECK (already_split_amount >= 0),
        net_commission_due REAL NOT NULL DEFAULT 0 CHECK (net_commission_due >= 0),
        paid_amount REAL NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
        remaining_amount REAL NOT NULL DEFAULT 0 CHECK (remaining_amount >= 0),
        status TEXT NOT NULL DEFAULT 'emitido' CHECK (status IN ('aberto', 'emitido', 'parcialmente_pago', 'pago', 'vencido', 'inadimplente_suspenso', 'sem_movimento', 'cancelado')),
        settlement_mode TEXT NOT NULL DEFAULT 'fatura_manual' CHECK (settlement_mode IN ('fatura_manual', 'split_automatico')),
        paid_at INTEGER,
        suspended_at INTEGER,
        notes TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (kiosk_id, cycle_key),
        UNIQUE (kiosk_id, period_start_date, period_end_date),
        CHECK (period_end_ms >= period_start_ms),
        CHECK (due_at >= issued_at)
      );
      CREATE INDEX IF NOT EXISTS idx_billing_cycles_kiosk_period
        ON kiosk_billing_cycles (kiosk_id, period_start_date DESC);
      CREATE INDEX IF NOT EXISTS idx_billing_cycles_status_due
        ON kiosk_billing_cycles (status, due_date);

      CREATE TABLE IF NOT EXISTS kiosk_billing_payments (
        id TEXT PRIMARY KEY,
        cycle_id TEXT NOT NULL REFERENCES kiosk_billing_cycles(id) ON DELETE RESTRICT,
        kiosk_id TEXT NOT NULL REFERENCES kiosks(id) ON DELETE RESTRICT,
        idempotency_key TEXT NOT NULL UNIQUE,
        amount REAL NOT NULL CHECK (amount > 0),
        payment_method TEXT NOT NULL DEFAULT 'pix' CHECK (payment_method IN ('pix', 'boleto', 'transferencia', 'split_automatico', 'ajuste_manual')),
        payment_reference TEXT,
        status TEXT NOT NULL DEFAULT 'confirmado' CHECK (status IN ('confirmado', 'estornado')),
        paid_at INTEGER NOT NULL,
        recorded_by_admin_id TEXT REFERENCES admin_users(id) ON DELETE SET NULL,
        recorded_by_admin_name TEXT,
        notes TEXT,
        reversed_at INTEGER,
        reversal_reason TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_billing_payments_cycle
        ON kiosk_billing_payments (cycle_id, paid_at DESC);
      CREATE INDEX IF NOT EXISTS idx_billing_payments_kiosk
        ON kiosk_billing_payments (kiosk_id, paid_at DESC);

      CREATE TABLE IF NOT EXISTS kiosk_billing_notices (
        id TEXT PRIMARY KEY,
        cycle_id TEXT NOT NULL REFERENCES kiosk_billing_cycles(id) ON DELETE CASCADE,
        kiosk_id TEXT NOT NULL REFERENCES kiosks(id) ON DELETE RESTRICT,
        notice_type TEXT NOT NULL CHECK (notice_type IN ('emissao', 'lembrete_vencimento', 'atraso_d1', 'atraso_d7', 'atraso_d12', 'suspensao_inadimplencia', 'regularizacao')),
        channel TEXT NOT NULL DEFAULT 'in_app' CHECK (channel IN ('in_app', 'email')),
        delivery_status TEXT NOT NULL DEFAULT 'pendente' CHECK (delivery_status IN ('pendente', 'enviado', 'falhou', 'nao_configurado')),
        dedup_key TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        scheduled_for INTEGER,
        sent_at INTEGER,
        read_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_billing_notices_kiosk
        ON kiosk_billing_notices (kiosk_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_billing_notices_cycle
        ON kiosk_billing_notices (cycle_id, notice_type);
    `);

    // Extensões idempotentes de cobrança, vínculo de ciclo e split futuro em daily_closings
    try {
      const closingBillingCols = this.db.prepare("PRAGMA table_info(daily_closings)").all() as Array<{ name: string }>;
      const closingBillingColSet = new Set(closingBillingCols.map((c) => c.name));
      if (!closingBillingColSet.has('payment_status')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'pago' CHECK (payment_status IN ('pago', 'estornado', 'cancelado'));");
      }
      if (!closingBillingColSet.has('billing_cycle_id')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN billing_cycle_id TEXT REFERENCES kiosk_billing_cycles(id) ON DELETE SET NULL;");
      }
      if (!closingBillingColSet.has('settlement_mode')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN settlement_mode TEXT NOT NULL DEFAULT 'fatura_manual' CHECK (settlement_mode IN ('fatura_manual', 'split_automatico'));");
      }
      if (!closingBillingColSet.has('split_reference_id')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN split_reference_id TEXT;");
      }
      if (!closingBillingColSet.has('refunded_at')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN refunded_at INTEGER;");
      }
      if (!closingBillingColSet.has('refund_reason')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN refund_reason TEXT;");
      }
      if (!closingBillingColSet.has('payment_method')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN payment_method TEXT;");
      }
      if (!closingBillingColSet.has('payment_breakdown_json')) {
        this.db.exec("ALTER TABLE daily_closings ADD COLUMN payment_breakdown_json TEXT;");
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_daily_closings_billing_cycle
          ON daily_closings (billing_cycle_id);
        CREATE INDEX IF NOT EXISTS idx_daily_closings_kiosk_payment_closed
          ON daily_closings (kiosk_id, payment_status, closed_at);
      `);
    } catch {
      // Ignora erro se colunas já existirem
    }

    // 15. Modalidades de pagamento na maquininha física (crédito, débito, Pix e pagamentos mistos)
    try {
      const receiptCols = this.db.prepare("PRAGMA table_info(closed_comanda_receipts)").all() as Array<{ name: string }>;
      const receiptColSet = new Set(receiptCols.map((c) => c.name));
      if (!receiptColSet.has('payment_breakdown_json')) {
        this.db.exec("ALTER TABLE closed_comanda_receipts ADD COLUMN payment_breakdown_json TEXT;");
      }
    } catch {
      // Ignora erro se coluna já existir
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS comanda_payment_entries (
        id TEXT PRIMARY KEY,
        receipt_id TEXT NOT NULL REFERENCES closed_comanda_receipts(id) ON DELETE CASCADE,
        daily_closing_id TEXT REFERENCES daily_closings(id) ON DELETE SET NULL,
        kiosk_id TEXT NOT NULL,
        umbrella_number INTEGER NOT NULL,
        payment_method TEXT NOT NULL CHECK (payment_method IN ('credito', 'debito', 'pix', 'dinheiro')),
        amount REAL NOT NULL CHECK (amount > 0),
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        entry_order INTEGER NOT NULL DEFAULT 0,
        fee_percentage REAL NOT NULL DEFAULT 0 CHECK (fee_percentage >= 0 AND fee_percentage <= 100),
        fee_amount REAL NOT NULL DEFAULT 0 CHECK (fee_amount >= 0),
        fee_amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (fee_amount_cents >= 0),
        net_amount REAL NOT NULL DEFAULT 0 CHECK (net_amount >= 0),
        net_amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (net_amount_cents >= 0),
        payment_status TEXT NOT NULL DEFAULT 'confirmado' CHECK (payment_status IN ('confirmado', 'pendente', 'cancelado', 'estornado')),
        transaction_ref TEXT,
        customer_name TEXT,
        status_updated_at INTEGER,
        status_updated_by TEXT,
        status_reason TEXT,
        updated_at INTEGER,
        created_at INTEGER NOT NULL
      );
    `);

    // Migração incremental idempotente: se tabela antiga não aceitava 'dinheiro' ou não tinha colunas de snapshot
    try {
      const tableMeta = this.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'comanda_payment_entries'")
        .get() as { sql?: string } | undefined;
      const ddl = String(tableMeta?.sql || '');
      const existingCols = this.db
        .prepare('PRAGMA table_info(comanda_payment_entries)')
        .all() as Array<{ name: string }>;
      const colSet = new Set(existingCols.map((c) => c.name));

      if (ddl && !ddl.includes("'dinheiro'")) {
        this.db.exec('PRAGMA foreign_keys = OFF;');
        this.db.exec('BEGIN TRANSACTION;');
        try {
          this.db.exec(`
            CREATE TABLE comanda_payment_entries_v2 (
              id TEXT PRIMARY KEY,
              receipt_id TEXT NOT NULL REFERENCES closed_comanda_receipts(id) ON DELETE CASCADE,
              daily_closing_id TEXT REFERENCES daily_closings(id) ON DELETE SET NULL,
              kiosk_id TEXT NOT NULL,
              umbrella_number INTEGER NOT NULL,
              payment_method TEXT NOT NULL CHECK (payment_method IN ('credito', 'debito', 'pix', 'dinheiro')),
              amount REAL NOT NULL CHECK (amount > 0),
              amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
              entry_order INTEGER NOT NULL DEFAULT 0,
              fee_percentage REAL NOT NULL DEFAULT 0 CHECK (fee_percentage >= 0 AND fee_percentage <= 100),
              fee_amount REAL NOT NULL DEFAULT 0 CHECK (fee_amount >= 0),
              fee_amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (fee_amount_cents >= 0),
              net_amount REAL NOT NULL DEFAULT 0 CHECK (net_amount >= 0),
              net_amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (net_amount_cents >= 0),
              payment_status TEXT NOT NULL DEFAULT 'confirmado' CHECK (payment_status IN ('confirmado', 'pendente', 'cancelado', 'estornado')),
              transaction_ref TEXT,
              customer_name TEXT,
              status_updated_at INTEGER,
              status_updated_by TEXT,
              status_reason TEXT,
              updated_at INTEGER,
              created_at INTEGER NOT NULL
            );
            INSERT INTO comanda_payment_entries_v2 (
              id, receipt_id, daily_closing_id, kiosk_id, umbrella_number,
              payment_method, amount, amount_cents, entry_order,
              fee_percentage, fee_amount, fee_amount_cents,
              net_amount, net_amount_cents, payment_status,
              transaction_ref, updated_at, created_at
            )
            SELECT
              id, receipt_id, daily_closing_id, kiosk_id, umbrella_number,
              payment_method, amount, amount_cents, entry_order,
              0, 0, 0,
              amount, amount_cents, 'confirmado',
              id, created_at, created_at
            FROM comanda_payment_entries;
            DROP TABLE comanda_payment_entries;
            ALTER TABLE comanda_payment_entries_v2 RENAME TO comanda_payment_entries;
          `);
          this.db.exec('COMMIT;');
        } catch (migErr) {
          this.db.exec('ROLLBACK;');
          throw migErr;
        } finally {
          this.db.exec('PRAGMA foreign_keys = ON;');
        }
      } else {
        const missingCols: Array<[string, string]> = [
          ['fee_percentage', 'REAL NOT NULL DEFAULT 0'],
          ['fee_amount', 'REAL NOT NULL DEFAULT 0'],
          ['fee_amount_cents', 'INTEGER NOT NULL DEFAULT 0'],
          ['net_amount', 'REAL NOT NULL DEFAULT 0'],
          ['net_amount_cents', 'INTEGER NOT NULL DEFAULT 0'],
          ['payment_status', "TEXT NOT NULL DEFAULT 'confirmado'"],
          ['transaction_ref', 'TEXT'],
          ['customer_name', 'TEXT'],
          ['status_updated_at', 'INTEGER'],
          ['status_updated_by', 'TEXT'],
          ['status_reason', 'TEXT'],
          ['updated_at', 'INTEGER'],
        ];
        for (const [name, def] of missingCols) {
          if (!colSet.has(name)) {
            this.db.exec(`ALTER TABLE comanda_payment_entries ADD COLUMN ${name} ${def};`);
          }
        }
      }

      this.db.exec(`
        UPDATE comanda_payment_entries
        SET net_amount = amount,
            net_amount_cents = amount_cents,
            transaction_ref = COALESCE(transaction_ref, id),
            updated_at = COALESCE(updated_at, created_at)
        WHERE fee_amount_cents = 0 AND net_amount_cents = 0 AND amount_cents > 0;
      `);
    } catch (err) {
      console.error('[SQLITE MIGRATION] Aviso ao atualizar comanda_payment_entries:', err);
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_comanda_payment_entries_receipt
        ON comanda_payment_entries (receipt_id, entry_order);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_comanda_payment_entries_receipt_order
        ON comanda_payment_entries (receipt_id, entry_order);
      CREATE INDEX IF NOT EXISTS idx_comanda_payment_entries_closing
        ON comanda_payment_entries (daily_closing_id);
      CREATE INDEX IF NOT EXISTS idx_comanda_payment_entries_kiosk_created
        ON comanda_payment_entries (kiosk_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_comanda_payment_entries_kiosk_method_created
        ON comanda_payment_entries (kiosk_id, payment_method, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_comanda_payment_entries_kiosk_status_created
        ON comanda_payment_entries (kiosk_id, payment_status, created_at DESC);

      CREATE TABLE IF NOT EXISTS kiosk_payment_modality_rates (
        kiosk_id TEXT NOT NULL,
        modality TEXT NOT NULL CHECK (modality IN ('credito', 'debito', 'pix', 'dinheiro')),
        fee_percentage REAL NOT NULL DEFAULT 0 CHECK (fee_percentage >= 0 AND fee_percentage <= 100),
        updated_by_operator_id TEXT,
        updated_by_name TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (kiosk_id, modality)
      );

      CREATE TABLE IF NOT EXISTS financial_rate_change_history (
        id TEXT PRIMARY KEY,
        kiosk_id TEXT NOT NULL,
        modality TEXT NOT NULL CHECK (modality IN ('credito', 'debito', 'pix', 'dinheiro')),
        previous_fee_percentage REAL NOT NULL CHECK (previous_fee_percentage >= 0 AND previous_fee_percentage <= 100),
        new_fee_percentage REAL NOT NULL CHECK (new_fee_percentage >= 0 AND new_fee_percentage <= 100),
        changed_by_operator_id TEXT,
        changed_by_name TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_financial_rate_change_history_kiosk_created
        ON financial_rate_change_history (kiosk_id, created_at DESC);
    `);

    // Migração incremental e idempotente de troca obrigatória de senha e versionamento de sessão em operator_accounts
    try {
      const opCols = this.db.prepare("PRAGMA table_info(operator_accounts)").all() as Array<{ name: string }>;
      const opColSet = new Set(opCols.map((col) => col.name));
      if (!opColSet.has('must_change_password')) {
        this.db.exec("ALTER TABLE operator_accounts ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;");
      }
      if (!opColSet.has('token_version')) {
        this.db.exec("ALTER TABLE operator_accounts ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1;");
      }
    } catch {
      // Ignora erro se colunas já existirem
    }

    // Inicialização normal não semeia atendentes de demonstração
    if (process.env.ENABLE_TEST_SEED === 'true') {
      this.seedDefaultAttendantsIfEmpty();
    }
  }

  /**
   * Executa uma função em transação atômica do SQLite
   */
  private runInTransaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = action();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  /**
   * Inicializa dados de quiosques de forma idempotente (INSERT OR IGNORE)
   */
  public seedInitialKiosksIfEmpty(initialKiosks: KioskProfile[]): void {
    const checkStmt = this.db.prepare('SELECT COUNT(*) as count FROM kiosks');
    const row = checkStmt.get() as { count: number } | undefined;
    if (row && Number(row.count) > 0) {
      return; // Já inicializado
    }

    const now = Date.now();
    this.runInTransaction(() => {
      for (const k of initialKiosks) {
        // Insere quiosque
        const insertKiosk = this.db.prepare(`
          INSERT OR IGNORE INTO kiosks (
            id, code, name, legal_name, document_type, document_number,
            beach, address, cep, street, number, neighborhood, complement, reference_point,
            city, state, phone, whatsapp, email, region,
            total_umbrellas, occupied_umbrellas, active_orders_count,
            avg_wait_minutes, monthly_revenue, monthly_growth_percent,
            target_growth_percent, monetization_model, fixed_monthly_fee,
            commission_percentage, manager_name, rating, raw_attendants,
            raw_rewards, billing_frequency, billing_started_at, billing_status,
            monthly_billing_eligible_at, settlement_mode, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'quinzenal', ?, 'regular', ?, 'fatura_manual', ?, ?)
        `);
        insertKiosk.run(
          k.id,
          k.code,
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
          now
        );

        // Insere itens do cardápio oficial (apenas se fornecidos explicitamente)
        if (k.menu && k.menu.length > 0) {
          for (const item of k.menu) {
            const insertItem = this.db.prepare(`
              INSERT OR IGNORE INTO menu_items (
                id, kiosk_id, name, category, description, price,
                prep_time_minutes, in_stock, stock_quantity, image_url,
                serving_info, voice_keywords, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            insertItem.run(
              item.id,
              k.id,
              item.name,
              item.category,
              item.description,
              item.price,
              item.prepTimeMinutes,
              item.inStock ? 1 : 0,
              item.stockQuantity !== undefined ? item.stockQuantity : 99,
              item.imageUrl || null,
              item.servingInfo || null,
              JSON.stringify(item.voiceKeywords || []),
              now,
              now
            );
          }
        }

        // Insere guarda-sóis iniciais
        for (const u of k.umbrellas) {
          const isOccupied = u.status && u.status !== 'Livre';
          const uPhoneHash = isOccupied ? this.computePhoneHash(u.customerPhone) : null;
          const insertUmbrella = this.db.prepare(`
            INSERT OR IGNORE INTO umbrellas (
              kiosk_id, umbrella_number, umbrella_id, qr_code_hash, qr_version, qr_active,
              status, customer_name, customer_phone, phone_hash, security_code, registered_device_id, registered_device_label,
              card_brand, card_last4, card_token, card_token_verified, location_enabled,
              coordinates, people_count, limit_mode, spending_limit, check_in_time,
              customer_phone_verified, customer_phone_proof, customer_email,
              customer_email_verified, customer_email_proof, bill_closing, active_sale_id,
              updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          insertUmbrella.run(
            k.id,
            u.umbrellaNumber,
            u.umbrellaId || this.generatePermanentUmbrellaId(),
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
            now
          );
        }

        // Insere pedidos iniciais se houver
        if (k.orders && k.orders.length > 0) {
          for (const ord of k.orders) {
            const insertOrder = this.db.prepare(`
              INSERT OR IGNORE INTO orders (
                id, kiosk_id, umbrella_number, menu_item_id, name,
                unit_price, quantity, notes, ordered_by, ordered_via,
                status, estimated_minutes, timestamp, created_at,
                delivered_at, verified_security_code, denied_reason,
                denied_at, client_request_id
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            insertOrder.run(
              ord.id,
              k.id,
              ord.umbrellaNumber || 14,
              ord.menuItemId,
              ord.name,
              ord.unitPrice,
              ord.quantity,
              ord.notes || '',
              ord.orderedBy,
              ord.orderedVia,
              ord.status,
              ord.estimatedMinutes,
              ord.timestamp,
              now,
              ord.deliveredAt || null,
              ord.verifiedSecurityCode || null,
              ord.deniedReason || null,
              ord.deniedAt || null,
              null
            );
          }
        }
      }
    });
  }

  /**
   * Política estrita de credenciais:
   * NENHUMA conta com usuário e senha fixos ou conhecidos é semeada automaticamente.
   * O cadastro do primeiro proprietário é realizado exclusivamente via CLI administrativo
   * ('npm run provision:operator' ou script direto no container).
   */
  public seedInitialOperatorsIfEmpty(): void {
    // Proibido criar credenciais fixas automaticamente
    return;
  }

  /**
   * Inicializa equipe padrão de atendentes para quiosques existentes se não houver atendentes cadastrados
   */
  public seedDefaultAttendantsIfEmpty(): void {
    try {
      const kiosksStmt = this.db.prepare('SELECT id FROM kiosks');
      const kiosks = kiosksStmt.all() as Array<{ id: string }>;
      if (!kiosks || kiosks.length === 0) return;

      const now = Date.now();
      const defaultPinHash = hashPin('1234');

      for (const kiosk of kiosks) {
        const countStmt = this.db.prepare('SELECT COUNT(*) as count FROM attendant_members WHERE kiosk_id = ?');
        const countRow = countStmt.get(kiosk.id) as { count: number } | undefined;
        if (!countRow || Number(countRow.count) === 0) {
          const insertAttendant = this.db.prepare(`
            INSERT OR IGNORE INTO attendant_members (
              id, kiosk_id, name, pin_hash, role, status,
              failed_pin_attempts, locked_until, current_device_id,
              last_login_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, 'ativo', 0, 0, NULL, NULL, ?, ?)
          `);

          const insertAssign = this.db.prepare(`
            INSERT OR IGNORE INTO umbrella_assignments (
              kiosk_id, umbrella_number, attendant_id, assigned_device_id,
              assigned_by_operator_id, assigned_at, transfer_status,
              pending_target_attendant_id, pending_requested_by, pending_requested_at,
              updated_at
            ) VALUES (?, ?, ?, NULL, 'system', ?, 'nenhum', NULL, NULL, NULL, ?)
          `);

          const insertHistory = this.db.prepare(`
            INSERT INTO umbrella_assignment_history (
              id, kiosk_id, umbrella_number, previous_attendant_id,
              previous_attendant_name, new_attendant_id, new_attendant_name,
              requested_by, confirmed_by, action_type, justification, timestamp
            ) VALUES (?, ?, ?, NULL, NULL, ?, ?, 'system', 'system', 'atribuicao_inicial', 'Atribuição inicial de configuração', ?)
          `);

          for (const att of DEFAULT_ATTENDANTS) {
            const role = att.role === 'Supervisor de Areia' ? 'supervisor' : 'atendente';
            insertAttendant.run(att.id, kiosk.id, att.name, defaultPinHash, role, now, now);

            if (att.assignedUmbrella) {
              insertAssign.run(kiosk.id, att.assignedUmbrella, att.id, now, now);
              insertHistory.run(
                `hist_${now}_${att.assignedUmbrella}`,
                kiosk.id,
                att.assignedUmbrella,
                att.id,
                att.name,
                now
              );
            }
          }

          // Se for quiosque da barra, vincula guarda-sol 14 ao Tiago Silva (att-1)
          if (kiosk.id === 'kiosk-barra') {
            insertAssign.run(kiosk.id, 14, 'att-1', now, now);
            insertHistory.run(
              `hist_${now}_14`,
              kiosk.id,
              14,
              'att-1',
              'Tiago Silva',
              now
            );
          }
        }
      }
    } catch {
      // Ignora falhas se banco ainda não inicializou completamente
    }
  }

  /**
   * Validador de política de senhas fortes para operadores
   */
  public static validatePasswordStrength(password: string): { valid: boolean; reason?: string } {
    return validatePasswordStrength(password);
  }

  /**
   * Confere se a conta do operador está ativa e não foi revogada
   */
  public async isOperatorActive(operatorId: string): Promise<boolean> {
    if (!operatorId) return false;
    const stmt = this.db.prepare('SELECT active FROM operator_accounts WHERE id = ?');
    const row = stmt.get(operatorId) as { active: number } | undefined;
    if (row && Number(row.active) === 1) return true;

    try {
      const attStmt = this.db.prepare('SELECT status FROM attendant_members WHERE id = ?');
      const attRow = attStmt.get(operatorId) as { status: string } | undefined;
      return Boolean(attRow && attRow.status === 'ativo');
    } catch {
      return false;
    }
  }

  /**
   * Revoga a sessão de um operador desativando sua conta no banco de dados
   */
  public async revokeOperatorSession(operatorId: string): Promise<boolean> {
    if (!operatorId) return false;
    const stmt = this.db.prepare('UPDATE operator_accounts SET active = 0, updated_at = ? WHERE id = ?');
    const res = stmt.run(Date.now(), operatorId);
    return res.changes > 0;
  }

  /**
   * Cadastra conta de operador com hash scrypt e sal criptográfico individual
   */
  public async createOperatorAccount(params: CreateOperatorParams): Promise<OperatorRecord> {
    const { kioskId, username, password, role, name } = params;
    const cleanUser = (username || '').trim().toLowerCase();
    if (!cleanUser || cleanUser.length < 3) {
      throw new Error('Nome de usuário deve ter pelo menos 3 caracteres.');
    }

    const strength = SqliteOperationsStorage.validatePasswordStrength(password);
    if (!strength.valid) {
      throw new Error(strength.reason || 'Senha não atende aos requisitos de segurança.');
    }

    const kioskCheck = this.db.prepare('SELECT id FROM kiosks WHERE id = ?');
    if (!kioskCheck.get(kioskId.trim())) {
      throw new Error(`Quiosque "${kioskId}" não encontrado.`);
    }

    const userCheck = this.db.prepare('SELECT id FROM operator_accounts WHERE LOWER(username) = ?');
    if (userCheck.get(cleanUser)) {
      throw new Error(`O usuário "${cleanUser}" já está cadastrado no sistema.`);
    }

    const id = params.id || `op_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const passwordHash = hashPassword(password);
    const mustChange = params.mustChangePassword ? 1 : 0;
    const now = Date.now();

    const stmt = this.db.prepare(`
      INSERT INTO operator_accounts (
        id, kiosk_id, username, password_hash, role, name,
        active, failed_login_attempts, locked_until,
        must_change_password, token_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0, ?, 1, ?, ?)
    `);

    stmt.run(id, kioskId.trim(), cleanUser, passwordHash, role, name.trim(), mustChange, now, now);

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

  /**
   * Autentica operador com conferência de hash scrypt e limitação atômica de tentativas
   */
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

    const stmt = this.db.prepare('SELECT * FROM operator_accounts WHERE LOWER(username) = ? AND active = 1');
    const row = stmt.get(cleanUser) as any;
    const now = Date.now();

    // Se o usuário não existir, executa scrypt de tempo constante para prevenir enumeração de usuários
    if (!row) {
      verifyPassword(cleanPass, '00000000000000000000000000000000:00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000');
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

      const updateStmt = this.db.prepare(`
        UPDATE operator_accounts 
        SET failed_login_attempts = ?, locked_until = ?, updated_at = ?
        WHERE id = ?
      `);
      updateStmt.run(newFailed, lockUntil, now, row.id);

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
    const kioskCheckStmt = this.db.prepare('SELECT status FROM kiosks WHERE id = ?');
    const kioskCheckRow = kioskCheckStmt.get(row.kiosk_id) as { status?: string } | undefined;
    let financialReadOnlyMode = false;
    let suspensionType: 'delinquency' | 'admin' | undefined;
    let kioskBillingStatus: KioskBillingStatus | undefined;
    let suspensionReason: string | undefined;

    if (kioskCheckRow && kioskCheckRow.status === 'suspenso') {
      const canAccessDelinquencyFinance = row.role === 'proprietario' || row.role === 'gerente';
      if (canAccessDelinquencyFinance) {
        const billingRow = this.db
          .prepare('SELECT billing_status, suspension_reason FROM kiosks WHERE id = ?')
          .get(row.kiosk_id) as { billing_status?: string; suspension_reason?: string | null } | undefined;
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
    const resetStmt = this.db.prepare(`
      UPDATE operator_accounts 
      SET failed_login_attempts = 0, locked_until = 0, updated_at = ?
      WHERE id = ?
    `);
    resetStmt.run(now, row.id);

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

  /**
   * Consulta o estado de segurança atual de uma conta de operador (ativa, versão de token e flag de troca de senha)
   */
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
    const stmt = this.db.prepare(
      'SELECT id, kiosk_id, role, name, active, must_change_password, token_version FROM operator_accounts WHERE id = ?'
    );
    const row = stmt.get(operatorId) as any;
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

  /**
   * Verifica se o quiosque possui proprietário ativo com troca obrigatória de senha inicial pendente
   */
  public async hasPendingOwnerPasswordChange(kioskId: string): Promise<boolean> {
    if (!kioskId) return false;
    const stmt = this.db.prepare(
      "SELECT 1 FROM operator_accounts WHERE kiosk_id = ? AND role = 'proprietario' AND active = 1 AND must_change_password = 1 LIMIT 1"
    );
    const row = stmt.get(kioskId.trim());
    return Boolean(row);
  }

  /**
   * Troca segura de senha do operador com verificação de senha atual, bloqueio contra força bruta,
   * validação de política de senha forte, rejeição de reutilização, novo sal scrypt e incremento de token_version.
   */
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

    const stmt = this.db.prepare('SELECT * FROM operator_accounts WHERE id = ?');
    const row = stmt.get(operatorId) as any;
    const now = Date.now();

    if (!row || Number(row.active) !== 1) {
      return { success: false, errorMessage: 'Conta de operador não encontrada ou desativada.' };
    }

    if (row.kiosk_id !== kioskId.trim()) {
      return { success: false, errorMessage: 'Acesso negado: operador não pertence a este quiosque.' };
    }

    // Verifica bloqueio temporário por tentativas repetidas
    if (row.locked_until && Number(row.locked_until) > now) {
      const remainingMinutes = Math.max(1, Math.ceil((Number(row.locked_until) - now) / 60000));
      return {
        success: false,
        locked: true,
        errorMessage: `Conta bloqueada temporariamente devido a múltiplas tentativas incorretas. Tente novamente em ${remainingMinutes} minuto(s).`,
      };
    }

    // Confere a senha atual com comparação em tempo constante
    const isCurrentValid = verifyPassword(currentPassword, row.password_hash);
    if (!isCurrentValid) {
      const baseAttempts =
        row.locked_until && Number(row.locked_until) > 0 && Number(row.locked_until) <= now
          ? 0
          : Number(row.failed_login_attempts || 0);
      const newFailed = baseAttempts + 1;
      const isLocked = newFailed >= 5;
      const lockUntil = isLocked ? now + 15 * 60 * 1000 : 0;

      this.db
        .prepare('UPDATE operator_accounts SET failed_login_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?')
        .run(newFailed, lockUntil, now, row.id);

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

    // Impede reutilização da mesma senha anterior
    if (currentPassword === newPassword || verifyPassword(newPassword, row.password_hash)) {
      return {
        success: false,
        errorMessage: 'A nova senha deve ser diferente da senha atual.',
      };
    }

    // Exige política de senha forte
    const strength = SqliteOperationsStorage.validatePasswordStrength(newPassword);
    if (!strength.valid) {
      return {
        success: false,
        errorMessage: strength.reason || 'A nova senha não atende aos requisitos mínimos de segurança.',
      };
    }

    const newPasswordHash = hashPassword(newPassword);
    const wasMandatory = Number(row.must_change_password || 0) === 1;
    const newTokenVersion = Number(row.token_version ?? 1) + 1;

    this.runInTransaction(() => {
      this.db
        .prepare(
          `UPDATE operator_accounts
           SET password_hash = ?,
               must_change_password = 0,
               token_version = ?,
               failed_login_attempts = 0,
               locked_until = 0,
               updated_at = ?
           WHERE id = ?`
        )
        .run(newPasswordHash, newTokenVersion, now, row.id);
    });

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

  /**
   * Obtém lista pública de quiosques (DTO sanitizado sem pedidos, telefones ou métricas financeiras privadas)
   * Restrição: Exibe exclusivamente quiosques operacionais ativos (ignora suspensos ou não-aprovados)
   */
  async getPublicKiosks(): Promise<PublicKioskProfile[]> {
    const stmt = this.db.prepare(
      "SELECT * FROM kiosks WHERE (status IS NULL OR status = 'ativo') AND deleted_at IS NULL ORDER BY name ASC"
    );
    const rows = stmt.all() as any[];
    const result: PublicKioskProfile[] = [];

    for (const row of rows) {
      const menu = await this.getMenu(row.id);
      const umbrellaCountStmt = this.db.prepare(
        "SELECT COUNT(*) as occupied FROM umbrellas WHERE kiosk_id = ? AND status != 'Livre'"
      );
      const occupiedRow = umbrellaCountStmt.get(row.id) as { occupied: number } | undefined;
      const occupiedUmbrellas = occupiedRow ? Number(occupiedRow.occupied) : 0;

      const orderCountStmt = this.db.prepare(
        "SELECT COUNT(*) as active FROM orders WHERE kiosk_id = ? AND status IN ('Aguardando Aceite', 'Aceite · Preparando')"
      );
      const activeRow = orderCountStmt.get(row.id) as { active: number } | undefined;
      const activeOrdersCount = activeRow ? Number(activeRow.active) : 0;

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

  /**
   * Obtém detalhes públicos de um quiosque específico (sem pedidos de outros clientes ou dados financeiros)
   * Restrição: Bloqueia acesso se o quiosque estiver suspenso ou excluído
   */
  async getPublicKiosk(kioskId: string): Promise<PublicKioskProfile | null> {
    const stmt = this.db.prepare('SELECT * FROM kiosks WHERE id = ?');
    const row = stmt.get(kioskId) as any;
    if (!row) return null;
    if (row.deleted_at) return null;
    if (row.status && row.status !== 'ativo') return null;

    const menu = await this.getMenu(kioskId);
    const umbrellaCountStmt = this.db.prepare(
      "SELECT COUNT(*) as occupied FROM umbrellas WHERE kiosk_id = ? AND status != 'Livre'"
    );
    const occupiedRow = umbrellaCountStmt.get(kioskId) as { occupied: number } | undefined;
    const occupiedUmbrellas = occupiedRow ? Number(occupiedRow.occupied) : 0;

    const orderCountStmt = this.db.prepare(
      "SELECT COUNT(*) as active FROM orders WHERE kiosk_id = ? AND status IN ('Aguardando Aceite', 'Aceite · Preparando')"
    );
    const activeRow = orderCountStmt.get(kioskId) as { active: number } | undefined;
    const activeOrdersCount = activeRow ? Number(activeRow.active) : 0;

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

  /**
   * Abertura atômica de comanda:
   * 1. Verifica se o guarda-sol está livre ou se pertence à mesma sessão autorizada
   * 2. Rejeita tomada de comanda se já estiver ocupada
   * 3. Arquiva pedidos passados somente para novas comandas em guarda-sol livre
   * 4. Executa em transação atômica serializada
   */
  async openComandaAtomic(params: OpenComandaParams): Promise<UmbrellaSession> {
    const result = await this.openOrResumeComandaAtomic(params);
    return result.umbrella;
  }

  async openOrResumeComandaAtomic(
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

    return this.runInTransaction(() => {
      // Bloqueio de Operação: se o quiosque estiver suspenso
      const kioskRow = this.db
        .prepare('SELECT id, status, deleted_at, total_umbrellas FROM kiosks WHERE id = ?')
        .get(kioskId) as any;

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

      const checkStmt = this.db.prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?');
      const existing = checkStmt.get(kioskId, umbrellaNumber) as any;

      if (requireRegisteredContext) {
        const maxUmbrellas = Number(kioskRow.total_umbrellas || 0);
        if (!existing && (maxUmbrellas <= 0 || umbrellaNumber > maxUmbrellas)) {
          throw new Error('GUARDA_SOL_NAO_CADASTRADO');
        }
      }

      const existingFinalized = Boolean(existing && this.isBillClosingFinalized(existing.bill_closing));
      const isFreshComanda = !existing || existing.status === 'Livre' || existingFinalized;
      const phoneHash = this.computePhoneHash(customerPhone);

      // Retomada legítima da própria comanda ativa no mesmo guarda-sol
      if (existing && existing.status !== 'Livre' && !existingFinalized) {
        if (allowSamePhoneResumption && this.doesRowMatchPhoneHash(existing, phoneHash)) {
          const now = Date.now();
          const newDeviceId = registeredDeviceId ? String(registeredDeviceId) : null;
          const newDeviceLabel = registeredDeviceLabel ? String(registeredDeviceLabel) : null;
          const serializedProof = customerPhoneProof ? JSON.stringify(customerPhoneProof) : null;

          this.db
            .prepare(
              `UPDATE umbrellas
               SET registered_device_id = COALESCE(?, registered_device_id),
                   registered_device_label = CASE WHEN ? IS NOT NULL THEN COALESCE(?, registered_device_label) ELSE registered_device_label END,
                   phone_hash = COALESCE(NULLIF(phone_hash, ''), ?),
                   customer_phone_verified = 1,
                   customer_phone_proof = COALESCE(?, customer_phone_proof),
                   updated_at = ?
               WHERE kiosk_id = ? AND umbrella_number = ?`
            )
            .run(newDeviceId, newDeviceId, newDeviceLabel, phoneHash, serializedProof, now, kioskId, umbrellaNumber);

          const resumedRow = this.db
            .prepare(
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
               WHERE u.kiosk_id = ? AND u.umbrella_number = ?`
            )
            .get(kioskId, umbrellaNumber) as any;

          return {
            umbrella: this.mapRowToUmbrella(resumedRow, false),
            resumed: true,
          };
        }

        if (!isContinuationAuthorized) {
          throw new Error('ESTE_GUARDA_SOL_JA_ESTA_OCUPADO');
        }
      }

      if (requireRegisteredContext && !isContinuationAuthorized && phoneHash) {
        const activeRows = this.db
          .prepare(
            `SELECT umbrella_number, bill_closing, phone_hash, customer_phone
             FROM umbrellas
             WHERE kiosk_id = ? AND status != 'Livre'
               AND (LOWER(COALESCE(phone_hash, '')) = ? OR TRIM(COALESCE(phone_hash, '')) = '')`
          )
          .all(kioskId, phoneHash) as Array<{
          umbrella_number: number;
          bill_closing?: string | null;
          phone_hash?: string | null;
          customer_phone?: string | null;
        }>;
        for (const r of activeRows) {
          let isFinalized = false;
          if (r.bill_closing) {
            try {
              const parsed = JSON.parse(r.bill_closing);
              isFinalized = parsed?.status === 'cobrado_concluido';
            } catch {
              isFinalized = false;
            }
          }
          if (
            this.doesRowMatchPhoneHash(r, phoneHash) &&
            Number(r.umbrella_number) !== Number(umbrellaNumber) &&
            !isFinalized
          ) {
            const lockErr: any = new Error('COMANDA_ATIVA_EXISTENTE');
            lockErr.currentUmbrellaNumber = Number(r.umbrella_number);
            throw lockErr;
          }
        }
      }

      // 2. Se for uma nova comanda em guarda-sol livre (ou com fechamento já concluído), arquiva pedidos antigos, invalida PINs antigos e limpa tentativas de PIN
      if (isFreshComanda) {
        const archiveStmt = this.db.prepare(`
          UPDATE orders 
          SET status = 'Arquivado',
              delivery_pin_code = NULL,
              delivery_pin_hash = NULL,
              failed_delivery_pin_attempts = 0,
              delivery_pin_locked_until = 0
          WHERE kiosk_id = ? AND umbrella_number = ? AND status != 'Arquivado'
        `);
        archiveStmt.run(kioskId, umbrellaNumber);

        const clearPinStmt = this.db.prepare(`
          DELETE FROM delivery_pin_attempts 
          WHERE kiosk_id = ? AND umbrella_number = ?
        `);
        clearPinStmt.run(kioskId, umbrellaNumber);

        this.db.prepare(`
          UPDATE attendant_calls
          SET status = 'cancelado',
              cancelled_at = ?
          WHERE kiosk_id = ? AND umbrella_number = ? AND status IN ('pendente', 'aceito')
        `).run(Date.now(), kioskId, umbrellaNumber);

        if (existingFinalized) {
          this.db
            .prepare('UPDATE umbrellas SET last_delivery_pin_hash = NULL WHERE kiosk_id = ? AND umbrella_number = ?')
            .run(kioskId, umbrellaNumber);
        }
      }

      const umbrellaId = existing?.umbrella_id || this.generatePermanentUmbrellaId();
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

      // 3. Salva a nova comanda no banco preservando umbrella_id permanente
      const now = Date.now();
      const insertOrUpdate = this.db.prepare(`
        INSERT INTO umbrellas (
          kiosk_id, umbrella_number, umbrella_id, qr_code_hash, qr_version, qr_active,
          status, customer_name, customer_phone, phone_hash, customer_cpf_hash, security_code, registered_device_id, registered_device_label,
          card_brand, card_last4, card_token, card_token_verified, location_enabled,
          coordinates, people_count, limit_mode, spending_limit, check_in_time,
          customer_phone_verified, customer_phone_proof, customer_email,
          customer_email_verified, customer_email_proof, bill_closing, active_sale_id,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET
          umbrella_id = COALESCE(umbrellas.umbrella_id, excluded.umbrella_id),
          qr_code_hash = excluded.qr_code_hash,
          status = excluded.status,
          customer_name = excluded.customer_name,
          customer_phone = excluded.customer_phone,
          phone_hash = excluded.phone_hash,
          customer_cpf_hash = excluded.customer_cpf_hash,
          security_code = excluded.security_code,
          registered_device_id = excluded.registered_device_id,
          registered_device_label = excluded.registered_device_label,
          card_brand = excluded.card_brand,
          card_last4 = excluded.card_last4,
          card_token = excluded.card_token,
          card_token_verified = excluded.card_token_verified,
          location_enabled = excluded.location_enabled,
          coordinates = excluded.coordinates,
          people_count = excluded.people_count,
          limit_mode = excluded.limit_mode,
          spending_limit = excluded.spending_limit,
          check_in_time = excluded.check_in_time,
          customer_phone_verified = excluded.customer_phone_verified,
          customer_phone_proof = excluded.customer_phone_proof,
          customer_email = excluded.customer_email,
          customer_email_verified = excluded.customer_email_verified,
          customer_email_proof = excluded.customer_email_proof,
          bill_closing = excluded.bill_closing,
          active_sale_id = excluded.active_sale_id,
          last_delivery_pin_hash = CASE WHEN umbrellas.status = 'Livre' THEN NULL ELSE umbrellas.last_delivery_pin_hash END,
          updated_at = excluded.updated_at
      `);

      insertOrUpdate.run(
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
        newSession.limitMode || 'unlimited',
        newSession.spendingLimit || 0,
        newSession.checkInTime,
        1,
        customerPhoneProof ? JSON.stringify(customerPhoneProof) : null,
        newSession.customerEmail || null,
        newSession.customerEmailVerified ? 1 : 0,
        customerEmailProof ? JSON.stringify(customerEmailProof) : null,
        null,
        newSession.activeSaleId || null,
        now
      );

      return { umbrella: newSession, resumed: false };
    });
  }

  /**
   * Cadastra manualmente um novo quiosque no banco de dados operacional
   */
  async createKiosk(k: KioskProfile): Promise<KioskProfile> {
    const now = Date.now();
    return this.runInTransaction(() => {
      const insertKiosk = this.db.prepare(`
        INSERT INTO kiosks (
          id, code, name, legal_name, document_type, document_number,
          beach, address, cep, street, number, neighborhood, complement, reference_point,
          city, state, phone, whatsapp, email, region,
          total_umbrellas, occupied_umbrellas, active_orders_count,
          avg_wait_minutes, monthly_revenue, monthly_growth_percent,
          target_growth_percent, monetization_model, fixed_monthly_fee,
          commission_percentage, manager_name, rating, raw_attendants,
          raw_rewards, billing_frequency, billing_started_at, billing_status,
          monthly_billing_eligible_at, settlement_mode, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'quinzenal', ?, 'regular', ?, 'fatura_manual', ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          code = excluded.code,
          name = excluded.name,
          legal_name = excluded.legal_name,
          document_type = excluded.document_type,
          document_number = excluded.document_number,
          beach = excluded.beach,
          address = excluded.address,
          cep = excluded.cep,
          street = excluded.street,
          number = excluded.number,
          neighborhood = excluded.neighborhood,
          complement = excluded.complement,
          reference_point = excluded.reference_point,
          city = excluded.city,
          state = excluded.state,
          phone = excluded.phone,
          whatsapp = excluded.whatsapp,
          email = excluded.email,
          region = excluded.region,
          total_umbrellas = excluded.total_umbrellas,
          occupied_umbrellas = excluded.occupied_umbrellas,
          active_orders_count = excluded.active_orders_count,
          avg_wait_minutes = excluded.avg_wait_minutes,
          monthly_revenue = excluded.monthly_revenue,
          monthly_growth_percent = excluded.monthly_growth_percent,
          target_growth_percent = excluded.target_growth_percent,
          monetization_model = excluded.monetization_model,
          fixed_monthly_fee = excluded.fixed_monthly_fee,
          commission_percentage = excluded.commission_percentage,
          manager_name = excluded.manager_name,
          rating = excluded.rating,
          raw_attendants = excluded.raw_attendants,
          raw_rewards = excluded.raw_rewards,
          updated_at = excluded.updated_at
      `);
      insertKiosk.run(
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
        now,
        calculateMonthlyBillingEligibleAt(now),
        now,
        now
      );

      if (k.umbrellas && k.umbrellas.length > 0) {
        for (const u of k.umbrellas) {
          const isOccupied = u.status && u.status !== 'Livre';
          const uPhoneHash = isOccupied ? this.computePhoneHash(u.customerPhone) : null;
          const insertUmbrella = this.db.prepare(`
            INSERT INTO umbrellas (
              kiosk_id, umbrella_number, umbrella_id, qr_code_hash, qr_version, qr_active,
              status, customer_name, customer_phone, phone_hash, security_code, registered_device_id, registered_device_label,
              card_brand, card_last4, card_token, card_token_verified, location_enabled,
              coordinates, people_count, limit_mode, spending_limit, check_in_time,
              customer_phone_verified, customer_phone_proof, customer_email,
              customer_email_verified, customer_email_proof, bill_closing, active_sale_id,
              updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET
              umbrella_id = COALESCE(umbrellas.umbrella_id, excluded.umbrella_id),
              qr_code_hash = excluded.qr_code_hash,
              status = excluded.status,
              customer_name = excluded.customer_name,
              customer_phone = CASE
                WHEN excluded.status = 'Livre' THEN NULL
                WHEN excluded.customer_phone LIKE '%*%' THEN COALESCE(umbrellas.customer_phone, excluded.customer_phone)
                ELSE excluded.customer_phone
              END,
              phone_hash = CASE
                WHEN excluded.status = 'Livre' THEN NULL
                ELSE COALESCE(excluded.phone_hash, umbrellas.phone_hash)
              END,
              security_code = excluded.security_code,
              registered_device_id = excluded.registered_device_id,
              registered_device_label = excluded.registered_device_label,
              card_brand = excluded.card_brand,
              card_last4 = excluded.card_last4,
              card_token = excluded.card_token,
              card_token_verified = excluded.card_token_verified,
              location_enabled = excluded.location_enabled,
              coordinates = excluded.coordinates,
              people_count = excluded.people_count,
              limit_mode = excluded.limit_mode,
              spending_limit = excluded.spending_limit,
              check_in_time = excluded.check_in_time,
              customer_phone_verified = excluded.customer_phone_verified,
              customer_phone_proof = excluded.customer_phone_proof,
              customer_email = excluded.customer_email,
              customer_email_verified = excluded.customer_email_verified,
              customer_email_proof = excluded.customer_email_proof,
              bill_closing = excluded.bill_closing,
              active_sale_id = excluded.active_sale_id,
              updated_at = excluded.updated_at
          `);
          insertUmbrella.run(
            k.id,
            u.umbrellaNumber,
            u.umbrellaId || this.generatePermanentUmbrellaId(),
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
            now
          );
        }
      }

      // Cadastra obrigatoriamente o responsável/gerente com hash seguro do PIN em attendant_members
      const cleanPin = String(k.managerPin || (k as any).pin || '').trim();
      if (/^\d{4,6}$/.test(cleanPin)) {
        const mgrPinHash = hashPin(cleanPin);
        const mgrId = `att_${k.id}_mgr`;
        const mgrName = (k.managerName || 'Responsável').trim();
        const mgrRole = k.userRole === 'gerente' ? 'gerente' : 'proprietario';
        const insertMgr = this.db.prepare(`
          INSERT INTO attendant_members (
            id, kiosk_id, name, pin_hash, role, status,
            failed_pin_attempts, locked_until, current_device_id,
            last_login_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'ativo', 0, 0, NULL, NULL, ?, ?)
          ON CONFLICT(kiosk_id, id) DO UPDATE SET
            name = excluded.name,
            pin_hash = excluded.pin_hash,
            role = excluded.role,
            status = 'ativo',
            updated_at = excluded.updated_at
        `);
        insertMgr.run(mgrId, k.id, mgrName, mgrPinHash, mgrRole, now, now);
      }

      return k;
    });
  }

  /**
   * Obtém lista de quiosques cadastrados com status atualizado (exclui quiosques marcados como excluídos)
   */
  async getKiosks(): Promise<KioskProfile[]> {
    const stmt = this.db.prepare('SELECT * FROM kiosks WHERE deleted_at IS NULL ORDER BY name ASC');
    const rows = stmt.all() as any[];
    const result: KioskProfile[] = [];

    for (const row of rows) {
      const menu = await this.getMenu(row.id);
      const umbrellas = await this.getUmbrellas(row.id);
      const orders = await this.getOrders(row.id);
      const attendantMembers = await this.getAttendants(row.id);

      result.push({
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
        status: row.status !== undefined && row.status !== null ? String(row.status) : undefined,
        billingStatus: (row.billing_status || 'regular') as KioskBillingStatus,
        suspensionReason: row.suspension_reason ? String(row.suspension_reason) : undefined,
        suspendedAt: row.suspended_at !== null && row.suspended_at !== undefined ? Number(row.suspended_at) : undefined,
        suspendedByAdminId: row.suspended_by_admin_id ? String(row.suspended_by_admin_id) : undefined,
        createdAt: row.created_at !== undefined && row.created_at !== null ? Number(row.created_at) : undefined,
        attendants: hydrateKioskAttendants({
          attendantMembers,
          rawAttendants: row.raw_attendants,
          umbrellas,
        }),
        partnerRewards: row.raw_rewards ? JSON.parse(row.raw_rewards) : undefined,
        menu,
        umbrellas,
        orders,
        dailyClosing: this.toKioskDailyClosingRecord(this.computeDailyClosingSummarySync(row.id)),
      });
    }

    return result;
  }

  /**
   * Obtém detalhes de um quiosque específico (ignora excluídos)
   */
  async getKiosk(kioskId: string): Promise<KioskProfile | null> {
    const stmt = this.db.prepare('SELECT * FROM kiosks WHERE id = ? AND deleted_at IS NULL');
    const row = stmt.get(kioskId) as any;
    if (!row) return null;

    const menu = await this.getMenu(kioskId);
    const umbrellas = await this.getUmbrellas(kioskId);
    const orders = await this.getOrders(kioskId);
    const attendantMembers = await this.getAttendants(kioskId);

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
      status: row.status !== undefined && row.status !== null ? String(row.status) : undefined,
      billingStatus: (row.billing_status || 'regular') as KioskBillingStatus,
      suspensionReason: row.suspension_reason ? String(row.suspension_reason) : undefined,
      suspendedAt: row.suspended_at !== null && row.suspended_at !== undefined ? Number(row.suspended_at) : undefined,
      suspendedByAdminId: row.suspended_by_admin_id ? String(row.suspended_by_admin_id) : undefined,
      createdAt: row.created_at !== undefined && row.created_at !== null ? Number(row.created_at) : undefined,
      attendants: hydrateKioskAttendants({
        attendantMembers,
        rawAttendants: row.raw_attendants,
        umbrellas,
      }),
      partnerRewards: row.raw_rewards ? JSON.parse(row.raw_rewards) : undefined,
      menu,
      umbrellas,
      orders,
      dailyClosing: this.toKioskDailyClosingRecord(this.computeDailyClosingSummarySync(kioskId)),
    };
  }

  /**
   * Executa exclusão lógica de um quiosque (registra timestamp deleted_at sem exclusão física)
   */
  async softDeleteKiosk(kioskId: string): Promise<boolean> {
    const now = Date.now();
    return this.runInTransaction(() => {
      const updateStmt = this.db.prepare(
        'UPDATE kiosks SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL'
      );
      const res = updateStmt.run(now, now, kioskId);
      return res.changes > 0;
    });
  }

  async updateKioskProfile(params: UpdateKioskProfileParams): Promise<KioskProfile> {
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

    this.runInTransaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM kiosks WHERE id = ? AND deleted_at IS NULL')
        .get(cleanKioskId) as any;
      if (!existing) {
        throw new Error('QUIOSQUE_NAO_ENCONTRADO');
      }

      const now = Date.now();
      this.db
        .prepare(
          `UPDATE kiosks
           SET name = ?,
               legal_name = ?,
               document_type = ?,
               document_number = ?,
               beach = ?,
               address = ?,
               cep = ?,
               street = ?,
               number = ?,
               neighborhood = ?,
               complement = ?,
               reference_point = ?,
               city = ?,
               state = ?,
               phone = ?,
               whatsapp = ?,
               email = ?,
               manager_name = ?,
               updated_at = ?
           WHERE id = ? AND deleted_at IS NULL`
        )
        .run(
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
          cleanKioskId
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

      void this.recordAuditLog({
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

  /**
   * Obtém o cardápio oficial do quiosque
   */
  async getMenu(kioskId: string): Promise<MenuItem[]> {
    const stmt = this.db.prepare('SELECT * FROM menu_items WHERE kiosk_id = ? ORDER BY category ASC, name ASC');
    const rows = stmt.all(kioskId) as any[];

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      category: r.category as any,
      description: r.description,
      price: Number(r.price),
      prepTimeMinutes: Number(r.prep_time_minutes),
      inStock: Boolean(r.in_stock),
      stockQuantity: r.stock_quantity !== null ? Number(r.stock_quantity) : undefined,
      imageUrl: r.image_url || '',
      servingInfo: r.serving_info || '',
      voiceKeywords: r.voice_keywords ? JSON.parse(r.voice_keywords) : [],
    }));
  }

  /**
   * Atualiza disponibilidade e quantidade de estoque de um item de menu
   */
  async updateMenuItemStock(
    kioskId: string,
    itemId: string,
    inStock: boolean,
    stockQuantity?: number
  ): Promise<void> {
    const now = Date.now();
    if (stockQuantity !== undefined) {
      const stmt = this.db.prepare(`
        UPDATE menu_items 
        SET in_stock = ?, stock_quantity = ?, updated_at = ?
        WHERE id = ? AND kiosk_id = ?
      `);
      stmt.run(inStock ? 1 : 0, stockQuantity, now, itemId, kioskId);
    } else {
      const stmt = this.db.prepare(`
        UPDATE menu_items 
        SET in_stock = ?, updated_at = ?
        WHERE id = ? AND kiosk_id = ?
      `);
      stmt.run(inStock ? 1 : 0, now, itemId, kioskId);
    }
  }

  /**
   * Obtém um item específico do cardápio de um quiosque
   */
  async getMenuItem(kioskId: string, itemId: string): Promise<MenuItem | null> {
    const stmt = this.db.prepare('SELECT * FROM menu_items WHERE kiosk_id = ? AND id = ?');
    const r = stmt.get(kioskId, itemId) as any;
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
      voiceKeywords: r.voice_keywords ? JSON.parse(r.voice_keywords) : [],
    };
  }

  /**
   * Cadastra manualmente um novo produto no cardápio oficial do quiosque
   */
  async addMenuItem(
    kioskId: string,
    item: {
      id?: string;
      name: string;
      category: string;
      description?: string;
      price: number;
      prepTimeMinutes?: number;
      inStock?: boolean;
      stockQuantity?: number | null;
      imageUrl?: string;
      servingInfo?: string;
      voiceKeywords?: string[];
    }
  ): Promise<MenuItem> {
    const kioskCheck = this.db.prepare('SELECT id FROM kiosks WHERE id = ?');
    if (!kioskCheck.get(kioskId)) {
      throw new Error(`Quiosque "${kioskId}" não encontrado.`);
    }

    const cleanName = (item.name || '').trim();
    if (!cleanName) {
      throw new Error('O nome do produto é obrigatório.');
    }

    const cleanCategory = (item.category || '').trim();
    if (!cleanCategory) {
      throw new Error('A categoria do produto é obrigatória.');
    }

    const numPrice = Number(item.price);
    if (isNaN(numPrice) || numPrice <= 0) {
      throw new Error('O preço de venda deve ser um valor numérico positivo em Reais (R$).');
    }

    const now = Date.now();
    const itemId = item.id && item.id.trim() ? item.id.trim() : `prod_${now}_${Math.random().toString(36).slice(2, 7)}`;
    const prepTime = typeof item.prepTimeMinutes === 'number' && item.prepTimeMinutes >= 0 ? Math.floor(item.prepTimeMinutes) : 10;
    const inStock = item.inStock !== false ? 1 : 0;
    const stockQty = typeof item.stockQuantity === 'number' && !isNaN(item.stockQuantity) ? Math.max(0, Math.floor(item.stockQuantity)) : null;

    const stmt = this.db.prepare(`
      INSERT INTO menu_items (
        id, kiosk_id, name, category, description, price,
        prep_time_minutes, in_stock, stock_quantity, image_url,
        serving_info, voice_keywords, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      itemId,
      kioskId,
      cleanName,
      cleanCategory,
      (item.description || '').trim(),
      numPrice,
      prepTime,
      inStock,
      stockQty,
      item.imageUrl || null,
      (item.servingInfo || '').trim() || null,
      JSON.stringify(item.voiceKeywords || []),
      now,
      now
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

  /**
   * Edita um produto existente com validação de isolamento por quiosque
   */
  async updateMenuItem(
    kioskId: string,
    itemId: string,
    updates: Partial<MenuItem>
  ): Promise<MenuItem> {
    const existing = await this.getMenuItem(kioskId, itemId);
    if (!existing) {
      throw new Error(`Produto "${itemId}" não encontrado no cardápio do quiosque "${kioskId}".`);
    }

    const updatedName = updates.name !== undefined ? updates.name.trim() : existing.name;
    if (!updatedName) {
      throw new Error('O nome do produto não pode ficar em branco.');
    }

    const updatedCategory = updates.category !== undefined ? updates.category.trim() : existing.category;
    if (!updatedCategory) {
      throw new Error('A categoria do produto não pode ficar em branco.');
    }

    let updatedPrice = existing.price;
    if (updates.price !== undefined) {
      const p = Number(updates.price);
      if (isNaN(p) || p <= 0) {
        throw new Error('O preço de venda deve ser maior que zero.');
      }
      updatedPrice = p;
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
    const stmt = this.db.prepare(`
      UPDATE menu_items 
      SET name = ?, category = ?, description = ?, price = ?,
          prep_time_minutes = ?, in_stock = ?, stock_quantity = ?,
          image_url = ?, serving_info = ?, voice_keywords = ?, updated_at = ?
      WHERE id = ? AND kiosk_id = ?
    `);

    stmt.run(
      updatedName,
      updatedCategory,
      updatedDescription,
      updatedPrice,
      updatedPrepTime,
      updatedInStock,
      updatedStockQty,
      updatedImageUrl || null,
      updatedServingInfo || null,
      JSON.stringify(updatedVoiceKeywords || []),
      now,
      itemId,
      kioskId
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

  /**
   * Exclui um produto do cardápio do quiosque com isolamento estrito
   * (Pedidos históricos permanecem intactos pois mantêm cópia de nome e unit_price no momento do pedido)
   */
  async deleteMenuItem(kioskId: string, itemId: string): Promise<boolean> {
    const existing = await this.getMenuItem(kioskId, itemId);
    if (!existing) {
      return false;
    }

    const stmt = this.db.prepare('DELETE FROM menu_items WHERE id = ? AND kiosk_id = ?');
    const res = stmt.run(itemId, kioskId);
    return res.changes > 0;
  }

  /**
   * Salva imagem do produto no banco SQLite persistente
   */
  async saveProductImage(
    kioskId: string,
    mimeType: string,
    base64Data: string,
    sizeBytes: number
  ): Promise<{ id: string; url: string }> {
    const kioskCheck = this.db.prepare('SELECT id FROM kiosks WHERE id = ?');
    if (!kioskCheck.get(kioskId)) {
      throw new Error(`Quiosque "${kioskId}" não encontrado.`);
    }

    const imageId = `img_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const now = Date.now();

    const stmt = this.db.prepare(`
      INSERT INTO product_images (id, kiosk_id, mime_type, data, size_bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    stmt.run(imageId, kioskId, mimeType, base64Data, sizeBytes, now);
    return {
      id: imageId,
      url: `/api/kiosks/${kioskId}/images/${imageId}`,
    };
  }

  /**
   * Obtém a imagem do produto do banco SQLite
   */
  async getProductImage(kioskId: string, imageId: string): Promise<{ mimeType: string; data: string } | null> {
    const stmt = this.db.prepare('SELECT mime_type, data FROM product_images WHERE id = ? AND kiosk_id = ?');
    const row = stmt.get(imageId, kioskId) as { mime_type: string; data: string } | undefined;
    if (!row) return null;
    return {
      mimeType: row.mime_type,
      data: row.data,
    };
  }

  /**
   * Obtém sessões de guarda-sol de um quiosque enriquecidas com atribuição oficial
   */
  async getUmbrellas(kioskId: string): Promise<UmbrellaSession[]> {
    const stmt = this.db.prepare(`
      SELECT 
        u.*,
        a.attendant_id,
        a.assigned_device_id,
        a.transfer_status,
        a.pending_target_attendant_id,
        a.pending_requested_at,
        m.name as attendant_name,
        target_m.name as pending_target_attendant_name
      FROM umbrellas u
      INNER JOIN kiosks k
        ON u.kiosk_id = k.id
      LEFT JOIN umbrella_assignments a 
        ON u.kiosk_id = a.kiosk_id AND u.umbrella_number = a.umbrella_number
      LEFT JOIN attendant_members m 
        ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
      LEFT JOIN attendant_members target_m 
        ON a.kiosk_id = target_m.kiosk_id AND a.pending_target_attendant_id = target_m.id
      WHERE u.kiosk_id = ?
        AND (k.total_umbrellas IS NULL OR k.total_umbrellas <= 0 OR u.umbrella_number <= k.total_umbrellas OR u.status != 'Livre')
      ORDER BY u.umbrella_number ASC
    `);
    const rows = stmt.all(kioskId) as any[];

    return rows.map((r) => this.mapRowToUmbrella(r));
  }

  /**
   * Obtém um guarda-sol específico enriquecido com atribuição oficial
   */
  async getUmbrella(kioskId: string, umbrellaNumber: number): Promise<UmbrellaSession | null> {
    const stmt = this.db.prepare(`
      SELECT 
        u.*,
        a.attendant_id,
        a.assigned_device_id,
        a.transfer_status,
        a.pending_target_attendant_id,
        a.pending_requested_at,
        m.name as attendant_name,
        target_m.name as pending_target_attendant_name
      FROM umbrellas u
      LEFT JOIN umbrella_assignments a 
        ON u.kiosk_id = a.kiosk_id AND u.umbrella_number = a.umbrella_number
      LEFT JOIN attendant_members m 
        ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
      LEFT JOIN attendant_members target_m 
        ON a.kiosk_id = target_m.kiosk_id AND a.pending_target_attendant_id = target_m.id
      WHERE u.kiosk_id = ? AND u.umbrella_number = ?
    `);
    const row = stmt.get(kioskId, umbrellaNumber) as any;
    if (!row) return null;
    return this.mapRowToUmbrella(row);
  }

  /**
   * Obtém a comanda ativa associada a um dispositivo específico
   */
  async getActiveComandaByDevice(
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
        m.name as attendant_name,
        target_m.name as pending_target_attendant_name
      FROM umbrellas u
      LEFT JOIN umbrella_assignments a 
        ON u.kiosk_id = a.kiosk_id AND u.umbrella_number = a.umbrella_number
      LEFT JOIN attendant_members m 
        ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
      LEFT JOIN attendant_members target_m 
        ON a.kiosk_id = target_m.kiosk_id AND a.pending_target_attendant_id = target_m.id
      WHERE u.registered_device_id = ? AND u.status != 'Livre'
    `;
    const params: any[] = [deviceId];
    if (kioskId) {
      sql += ' AND u.kiosk_id = ?';
      params.push(kioskId);
    }
    sql += ' ORDER BY u.updated_at DESC LIMIT 1';

    const stmt = this.db.prepare(sql);
    const row = stmt.get(...params) as any;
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

  async getUmbrellaPhoneHash(kioskId: string, umbrellaNumber: number): Promise<string | null> {
    const row = this.db
      .prepare('SELECT phone_hash, customer_phone FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?')
      .get(kioskId, umbrellaNumber) as { phone_hash?: string | null; customer_phone?: string | null } | undefined;
    if (!row) return null;
    if (row.phone_hash) return String(row.phone_hash).trim().toLowerCase();
    return this.computePhoneHash(row.customer_phone) || this.computePhoneHashLegacy55(row.customer_phone);
  }

  async getOwnerComandaPinIfHasOrder(params: {
    kioskId: string;
    umbrellaNumber: number;
    phoneHash: string;
    activeSaleId?: string | null;
  }): Promise<string | null> {
    const { kioskId, umbrellaNumber, phoneHash, activeSaleId } = params;
    if (!kioskId || !umbrellaNumber || !phoneHash) return null;

    const row = this.db
      .prepare(
        `SELECT status, security_code, phone_hash, customer_phone, active_sale_id, bill_closing
         FROM umbrellas
         WHERE kiosk_id = ? AND umbrella_number = ?`
      )
      .get(kioskId, umbrellaNumber) as {
      status?: string;
      security_code?: string | null;
      phone_hash?: string | null;
      customer_phone?: string | null;
      active_sale_id?: string | null;
      bill_closing?: string | null;
    } | undefined;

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
    const hasOrderRow = effectiveSaleId
      ? this.db
          .prepare(
            `SELECT 1 AS found
             FROM orders
             WHERE kiosk_id = ?
               AND umbrella_number = ?
               AND active_sale_id = ?
               AND status != 'Arquivado'
               AND status != 'Negado · Produto Acabou'
             LIMIT 1`
          )
          .get(kioskId, umbrellaNumber, effectiveSaleId)
      : this.db
          .prepare(
            `SELECT 1 AS found
             FROM orders
             WHERE kiosk_id = ?
               AND umbrella_number = ?
               AND phone_hash = ?
               AND status != 'Arquivado'
               AND status != 'Negado · Produto Acabou'
             LIMIT 1`
          )
          .get(kioskId, umbrellaNumber, phoneHash);

    return hasOrderRow ? rawPin : null;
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

  async findActiveUmbrellaByPhoneHash(
    kioskId: string,
    phoneHash: string,
    preferredUmbrellaNumber?: number
  ): Promise<{ umbrellaNumber: number; activeSaleId?: string | null; status: string } | null> {
    const normalizedHash = phoneHash ? String(phoneHash).trim().toLowerCase() : '';
    if (!kioskId || !normalizedHash) return null;
    const rows = this.db
      .prepare(
        `SELECT umbrella_number, active_sale_id, status, bill_closing, phone_hash, customer_phone
         FROM umbrellas
         WHERE kiosk_id = ? AND status != 'Livre'
           AND (LOWER(COALESCE(phone_hash, '')) = ? OR TRIM(COALESCE(phone_hash, '')) = '')
         ORDER BY updated_at DESC`
      )
      .all(kioskId, normalizedHash) as Array<{
      umbrella_number: number;
      active_sale_id?: string | null;
      status: string;
      bill_closing?: string | null;
      phone_hash?: string | null;
      customer_phone?: string | null;
    }>;

    const activeMatches: Array<{ umbrellaNumber: number; activeSaleId?: string | null; status: string }> = [];
    for (const row of rows) {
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

  async resolveActiveComandaForSession(params: {
    kioskId: string;
    umbrellaNumber: number;
    phoneHash: string;
    activeSaleId?: string | null;
  }): Promise<{ umbrella: UmbrellaSession; umbrellaNumber: number; wasTransferred: boolean } | null> {
    const { kioskId, umbrellaNumber, phoneHash, activeSaleId } = params;
    if (!kioskId || !phoneHash) return null;

    const currentRow = this.db
      .prepare(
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
         WHERE u.kiosk_id = ? AND u.umbrella_number = ?`
      )
      .get(kioskId, umbrellaNumber) as any;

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

    // Fail-closed: só resolve transferência para outro guarda-sol se activeSaleId estiver presente no token assinado
    if (!activeSaleId) return null;

    const movedRow = this.db
      .prepare(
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
         WHERE u.kiosk_id = ? AND u.active_sale_id = ? AND LOWER(COALESCE(u.phone_hash, '')) = ? AND u.status != 'Livre'
         LIMIT 1`
      )
      .get(kioskId, activeSaleId, String(phoneHash).trim().toLowerCase()) as any;

    if (!movedRow) return null;

    const resolvedNumber = Number(movedRow.umbrella_number);
    return {
      umbrella: this.mapRowToUmbrella(movedRow, false),
      umbrellaNumber: resolvedNumber,
      wasTransferred: resolvedNumber !== Number(umbrellaNumber),
    };
  }

  async transferUmbrellaAtomic(params: {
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

    return this.runInTransaction(() => {
      const kioskRow = this.db
        .prepare('SELECT id, status, deleted_at, total_umbrellas FROM kiosks WHERE id = ?')
        .get(kioskId) as any;
      if (!kioskRow || kioskRow.deleted_at) {
        throw new Error('QUIOSQUE_NAO_ENCONTRADO');
      }
      if (String(kioskRow.status || 'ativo').toLowerCase() !== 'ativo') {
        throw new Error('QUIOSQUE_INATIVO');
      }

      const sourceRow = this.db
        .prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?')
        .get(kioskId, fromUmbrellaNumber) as any;
      if (!sourceRow || sourceRow.status === 'Livre') {
        throw new Error('ORIGEM_SEM_COMANDA_ATIVA');
      }
      if (this.isBillClosingFinalized(sourceRow.bill_closing)) {
        throw new Error('COMANDA_ORIGEM_ENCERRADA');
      }

      const destRow = this.db
        .prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?')
        .get(kioskId, toUmbrellaNumber) as any;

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

      const destOpenOrders = this.db
        .prepare(
          `SELECT 1 AS found FROM orders
           WHERE kiosk_id = ? AND umbrella_number = ? AND status != 'Arquivado'
           LIMIT 1`
        )
        .get(kioskId, toUmbrellaNumber);
      if (destOpenOrders) {
        throw new Error('DESTINO_OCUPADO');
      }

      const now = Date.now();
      const destUmbrellaId = destRow?.umbrella_id || this.generatePermanentUmbrellaId();
      const destQrCodeHash = destRow?.qr_code_hash || `QR-${kioskId}-${toUmbrellaNumber}`;
      const destQrVersion = destRow?.qr_version ? Number(destRow.qr_version) : 1;
      const destQrActive =
        destRow?.qr_active !== undefined && destRow?.qr_active !== null
          ? Number(destRow.qr_active) !== 0
          : true;

      // Move integralmente os campos de sessão para o destino preservando a identidade física/QR do destino
      this.db
        .prepare(
          `INSERT INTO umbrellas (
             kiosk_id, umbrella_number, umbrella_id, qr_code_hash, qr_version, qr_active,
             status, customer_name, customer_phone, phone_hash, security_code,
             registered_device_id, registered_device_label, card_brand, card_last4,
             card_token, card_token_verified, location_enabled, coordinates,
             people_count, limit_mode, spending_limit, check_in_time,
             customer_phone_verified, customer_phone_proof, customer_email,
             customer_email_verified, customer_email_proof, bill_closing,
             active_sale_id, last_delivery_pin_hash, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET
             status = excluded.status,
             customer_name = excluded.customer_name,
             customer_phone = excluded.customer_phone,
             phone_hash = excluded.phone_hash,
             security_code = excluded.security_code,
             registered_device_id = excluded.registered_device_id,
             registered_device_label = excluded.registered_device_label,
             card_brand = excluded.card_brand,
             card_last4 = excluded.card_last4,
             card_token = excluded.card_token,
             card_token_verified = excluded.card_token_verified,
             location_enabled = excluded.location_enabled,
             coordinates = excluded.coordinates,
             people_count = excluded.people_count,
             limit_mode = excluded.limit_mode,
             spending_limit = excluded.spending_limit,
             check_in_time = excluded.check_in_time,
             customer_phone_verified = excluded.customer_phone_verified,
             customer_phone_proof = excluded.customer_phone_proof,
             customer_email = excluded.customer_email,
             customer_email_verified = excluded.customer_email_verified,
             customer_email_proof = excluded.customer_email_proof,
             bill_closing = excluded.bill_closing,
             active_sale_id = excluded.active_sale_id,
             last_delivery_pin_hash = excluded.last_delivery_pin_hash,
             updated_at = excluded.updated_at`
        )
        .run(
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
          sourceRow.customer_phone_proof ?? null,
          sourceRow.customer_email ?? null,
          sourceRow.customer_email_verified ? 1 : 0,
          sourceRow.customer_email_proof ?? null,
          sourceRow.bill_closing ?? null,
          sourceRow.active_sale_id ?? null,
          sourceRow.last_delivery_pin_hash ?? null,
          now
        );

      // Libera fisicamente a origem preservando umbrella_id, qr_code_hash, qr_version e qr_active
      this.db
        .prepare(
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
               updated_at = ?
           WHERE kiosk_id = ? AND umbrella_number = ?`
        )
        .run(now, kioskId, fromUmbrellaNumber);

      // Transfere pedidos da sessão preservando integralmente valores, itens, status, PINs e autoria
      const activeSaleId = sourceRow.active_sale_id ? String(sourceRow.active_sale_id) : null;
      const ordersToMove = activeSaleId
        ? (this.db
            .prepare(
              `SELECT id, ordered_by FROM orders
               WHERE kiosk_id = ? AND umbrella_number = ? AND status != 'Arquivado'
                 AND (active_sale_id = ? OR active_sale_id IS NULL)`
            )
            .all(kioskId, fromUmbrellaNumber, activeSaleId) as Array<{ id: string; ordered_by: string }>)
        : (this.db
            .prepare(
              `SELECT id, ordered_by FROM orders
               WHERE kiosk_id = ? AND umbrella_number = ? AND status != 'Arquivado'`
            )
            .all(kioskId, fromUmbrellaNumber) as Array<{ id: string; ordered_by: string }>);

      const tagRegex = new RegExp(`(^|\\s)#${fromUmbrellaNumber}(?=\\b|$)`);
      const moveOrderStmt = this.db.prepare(
        `UPDATE orders SET umbrella_number = ?, ordered_by = ? WHERE id = ? AND kiosk_id = ?`
      );
      for (const ord of ordersToMove) {
        const currentOrderedBy = String(ord.ordered_by || '');
        const updatedOrderedBy = tagRegex.test(currentOrderedBy)
          ? currentOrderedBy.replace(tagRegex, `$1#${toUmbrellaNumber}`)
          : currentOrderedBy;
        moveOrderStmt.run(toUmbrellaNumber, updatedOrderedBy, ord.id, kioskId);
      }

      // Move chamados pendentes/aceitos da sessão
      if (activeSaleId) {
        this.db
          .prepare(
            `UPDATE attendant_calls
             SET umbrella_number = ?
             WHERE kiosk_id = ? AND umbrella_number = ? AND status IN ('pendente', 'aceito')
               AND (active_sale_id = ? OR active_sale_id IS NULL)`
          )
          .run(toUmbrellaNumber, kioskId, fromUmbrellaNumber, activeSaleId);
      } else {
        this.db
          .prepare(
            `UPDATE attendant_calls
             SET umbrella_number = ?
             WHERE kiosk_id = ? AND umbrella_number = ? AND status IN ('pendente', 'aceito')`
          )
          .run(toUmbrellaNumber, kioskId, fromUmbrellaNumber);
      }

      // Preserva controle de tentativas/bloqueio de PIN de entrega
      const srcAttempt = this.db
        .prepare('SELECT failed_attempts, locked_until FROM delivery_pin_attempts WHERE kiosk_id = ? AND umbrella_number = ?')
        .get(kioskId, fromUmbrellaNumber) as { failed_attempts: number; locked_until: number } | undefined;
      this.db
        .prepare('DELETE FROM delivery_pin_attempts WHERE kiosk_id = ? AND umbrella_number = ?')
        .run(kioskId, toUmbrellaNumber);
      if (srcAttempt) {
        this.db
          .prepare(
            `INSERT INTO delivery_pin_attempts (kiosk_id, umbrella_number, failed_attempts, locked_until, updated_at)
             VALUES (?, ?, ?, ?, ?)`
          )
          .run(kioskId, toUmbrellaNumber, srcAttempt.failed_attempts, srcAttempt.locked_until, now);
        this.db
          .prepare('DELETE FROM delivery_pin_attempts WHERE kiosk_id = ? AND umbrella_number = ?')
          .run(kioskId, fromUmbrellaNumber);
      }

      // Mantém atribuição de atendente se o destino ainda não tiver atendente atribuído
      const srcAssign = this.db
        .prepare('SELECT * FROM umbrella_assignments WHERE kiosk_id = ? AND umbrella_number = ?')
        .get(kioskId, fromUmbrellaNumber) as any;
      if (srcAssign && srcAssign.attendant_id) {
        const destAssign = this.db
          .prepare('SELECT * FROM umbrella_assignments WHERE kiosk_id = ? AND umbrella_number = ?')
          .get(kioskId, toUmbrellaNumber) as any;
        if (!destAssign || !destAssign.attendant_id) {
          this.db
            .prepare(
              `INSERT INTO umbrella_assignments (
                 kiosk_id, umbrella_number, attendant_id, assigned_device_id,
                 assigned_by_operator_id, assigned_at, transfer_status, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, 'nenhum', ?)
               ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET
                 attendant_id = excluded.attendant_id,
                 assigned_device_id = excluded.assigned_device_id,
                 assigned_by_operator_id = excluded.assigned_by_operator_id,
                 assigned_at = excluded.assigned_at,
                 transfer_status = 'nenhum',
                 pending_target_attendant_id = NULL,
                 pending_requested_by = NULL,
                 pending_requested_at = NULL,
                 updated_at = excluded.updated_at`
            )
            .run(
              kioskId,
              toUmbrellaNumber,
              srcAssign.attendant_id,
              srcAssign.assigned_device_id ?? null,
              srcAssign.assigned_by_operator_id ?? performedByOperatorId,
              srcAssign.assigned_at ?? now,
              now
            );
        }
      }

      // Auditoria sanitizada (sem telefone bruto nem PINs)
      const auditDetails = sanitizeAuditValue(
        JSON.stringify({
          fromUmbrellaNumber,
          toUmbrellaNumber,
          activeSaleId,
          customerName: sourceRow.customer_name || '',
          operatorId: performedByOperatorId,
          operatorName: performedByName || performedByOperatorId,
          operatorRole: performedByRole,
          ordersTransferred: ordersToMove.length,
          transferredAt: now,
          reason: cleanReason,
        })
      );
      this.db
        .prepare(
          `INSERT INTO attendant_audit_log (
             id, kiosk_id, attendant_id, operator_id, action,
             device_id, ip_address, details, timestamp
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          `audit_${now}_${crypto.randomBytes(4).toString('hex')}`,
          kioskId,
          attendantId || null,
          performedByOperatorId,
          'comanda_umbrella_transferred',
          deviceId || null,
          clientIp || null,
          auditDetails,
          now
        );

      const updatedSourceRow = this.db
        .prepare(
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
           WHERE u.kiosk_id = ? AND u.umbrella_number = ?`
        )
        .get(kioskId, fromUmbrellaNumber) as any;

      const updatedTargetRow = this.db
        .prepare(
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
           WHERE u.kiosk_id = ? AND u.umbrella_number = ?`
        )
        .get(kioskId, toUmbrellaNumber) as any;

      return {
        sourceUmbrella: this.mapRowToUmbrella(updatedSourceRow, false),
        targetUmbrella: this.mapRowToUmbrella(updatedTargetRow, false),
        fromUmbrellaNumber,
        toUmbrellaNumber,
        activeSaleId,
        ordersTransferred: ordersToMove.length,
        transferredAt: now,
        reason: cleanReason,
      };
    });
  }

  private generatePermanentUmbrellaId(): string {
    return `umb_${crypto.randomUUID()}`;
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
      securityCode: includeSensitive ? (r.security_code || '') : '', // Nunca vaza o PIN em consultas gerais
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
      billClosing: r.bill_closing ? JSON.parse(r.bill_closing) : undefined,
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

  /**
   * Atualiza ou abre a sessão da comanda do guarda-sol preservando umbrella_id permanente
   */
  async saveUmbrella(kioskId: string, umbrella: UmbrellaSession): Promise<void> {
    const now = Date.now();
    const isFree = umbrella.status === 'Livre';
    const phoneHash = isFree ? null : this.computePhoneHash(umbrella.customerPhone);
    const stmt = this.db.prepare(`
      INSERT INTO umbrellas (
        kiosk_id, umbrella_number, umbrella_id, qr_code_hash, qr_version, qr_active,
        status, customer_name, customer_phone, phone_hash, security_code, registered_device_id, registered_device_label,
        card_brand, card_last4, card_token, card_token_verified, location_enabled,
        coordinates, people_count, limit_mode, spending_limit, check_in_time,
        customer_phone_verified, customer_phone_proof, customer_email,
        customer_email_verified, customer_email_proof, bill_closing, active_sale_id,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET
        umbrella_id = COALESCE(umbrellas.umbrella_id, excluded.umbrella_id),
        qr_code_hash = excluded.qr_code_hash,
        status = excluded.status,
        customer_name = excluded.customer_name,
        customer_phone = CASE
          WHEN excluded.status = 'Livre' THEN NULL
          WHEN excluded.customer_phone LIKE '%*%' THEN COALESCE(umbrellas.customer_phone, excluded.customer_phone)
          ELSE excluded.customer_phone
        END,
        phone_hash = CASE
          WHEN excluded.status = 'Livre' THEN NULL
          ELSE COALESCE(excluded.phone_hash, umbrellas.phone_hash)
        END,
        security_code = excluded.security_code,
        registered_device_id = excluded.registered_device_id,
        registered_device_label = excluded.registered_device_label,
        card_brand = excluded.card_brand,
        card_last4 = excluded.card_last4,
        card_token = excluded.card_token,
        card_token_verified = excluded.card_token_verified,
        location_enabled = excluded.location_enabled,
        coordinates = excluded.coordinates,
        people_count = excluded.people_count,
        limit_mode = excluded.limit_mode,
        spending_limit = excluded.spending_limit,
        check_in_time = excluded.check_in_time,
        customer_phone_verified = excluded.customer_phone_verified,
        customer_phone_proof = excluded.customer_phone_proof,
        customer_email = excluded.customer_email,
        customer_email_verified = excluded.customer_email_verified,
        customer_email_proof = excluded.customer_email_proof,
        bill_closing = excluded.bill_closing,
        active_sale_id = excluded.active_sale_id,
        updated_at = excluded.updated_at
    `);

    stmt.run(
      kioskId,
      umbrella.umbrellaNumber,
      umbrella.umbrellaId || this.generatePermanentUmbrellaId(),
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
      now
    );

    if (isFree || umbrella.securityCode) {
      const clearPinStmt = this.db.prepare('DELETE FROM delivery_pin_attempts WHERE kiosk_id = ? AND umbrella_number = ?');
      clearPinStmt.run(kioskId, umbrella.umbrellaNumber);
    }
  }

  /**
   * Obtém a lista de pedidos do quiosque (opcionalmente filtrado por timestamp)
   */
  async getOrders(kioskId: string, sinceCreatedAt?: number, isClientSession = false, clientUmbrellaNumber?: number): Promise<OrderItemEntry[]> {
    let stmt;
    let rows: any[];

    if (isClientSession && clientUmbrellaNumber !== undefined) {
      if (sinceCreatedAt !== undefined && sinceCreatedAt > 0) {
        stmt = this.db.prepare("SELECT * FROM orders WHERE kiosk_id = ? AND umbrella_number = ? AND status != 'Arquivado' AND created_at > ? ORDER BY created_at DESC");
        rows = stmt.all(kioskId, clientUmbrellaNumber, sinceCreatedAt) as any[];
      } else {
        stmt = this.db.prepare("SELECT * FROM orders WHERE kiosk_id = ? AND umbrella_number = ? AND status != 'Arquivado' ORDER BY created_at DESC");
        rows = stmt.all(kioskId, clientUmbrellaNumber) as any[];
      }
    } else {
      if (sinceCreatedAt !== undefined && sinceCreatedAt > 0) {
        stmt = this.db.prepare("SELECT * FROM orders WHERE kiosk_id = ? AND status != 'Arquivado' AND created_at > ? ORDER BY created_at DESC");
        rows = stmt.all(kioskId, sinceCreatedAt) as any[];
      } else {
        stmt = this.db.prepare("SELECT * FROM orders WHERE kiosk_id = ? AND status != 'Arquivado' ORDER BY created_at DESC");
        rows = stmt.all(kioskId) as any[];
      }
    }

    return rows.map((r) => this.mapRowToOrder(r, isClientSession, clientUmbrellaNumber));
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

  async getOrdersByOrderGroup(
    kioskId: string,
    orderGroupId: string,
    isClientSession = false,
    clientUmbrellaNumber?: number
  ): Promise<OrderItemEntry[]> {
    const rows = (
      isClientSession && clientUmbrellaNumber !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM orders
               WHERE kiosk_id = ? AND umbrella_number = ? AND COALESCE(order_group_id, id) = ? AND status != 'Arquivado'
               ORDER BY created_at ASC, id ASC`
            )
            .all(kioskId, clientUmbrellaNumber, orderGroupId)
        : this.db
            .prepare(
              `SELECT * FROM orders
               WHERE kiosk_id = ? AND COALESCE(order_group_id, id) = ? AND status != 'Arquivado'
               ORDER BY created_at ASC, id ASC`
            )
            .all(kioskId, orderGroupId)
    ) as any[];

    return rows.map((r) => this.mapRowToOrder(r, isClientSession, clientUmbrellaNumber));
  }

  private generateUniqueOrderId(): string {
    let orderId = `ORD-${crypto.randomInt(100, 1000)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const checkExisting = this.db.prepare('SELECT id FROM orders WHERE id = ?');
    while (checkExisting.get(orderId)) {
      orderId = `ORD-${crypto.randomInt(100, 1000)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    }
    return orderId;
  }

  private generateUniqueOrderGroupId(): string {
    let groupId = `PED-${crypto.randomInt(100, 1000)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const checkExisting = this.db.prepare('SELECT id FROM orders WHERE id = ? OR order_group_id = ? LIMIT 1');
    while (checkExisting.get(groupId, groupId)) {
      groupId = `PED-${crypto.randomInt(100, 1000)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    }
    return groupId;
  }

  private generateDistinctOrderDeliveryPin(
    kioskId: string,
    umbrellaNumber: number,
    lastDeliveryPinHash?: string | null
  ): { rawDeliveryPin: string; deliveryPinHash: string } {
    const activePinRows = this.db
      .prepare(
        `SELECT DISTINCT delivery_pin_code
         FROM orders
         WHERE kiosk_id = ? AND umbrella_number = ? AND status != 'Arquivado' AND delivery_pin_code IS NOT NULL`
      )
      .all(kioskId, umbrellaNumber) as Array<{ delivery_pin_code: string }>;

    const activePinsSet = new Set(activePinRows.map((r) => String(r.delivery_pin_code)));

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

  /**
   * Criação Segura e Atômica de Pedido com Preço Calculado no Servidor, Autoria e Idempotência
   */
  async placeOrder(params: PlaceOrderParams): Promise<{ order: OrderItemEntry; isDuplicate: boolean }> {
    const { kioskId, umbrellaNumber, menuItemId, quantity, notes, orderedVia, clientRequestId } = params;

    if (quantity <= 0) {
      throw new Error('Quantidade do item deve ser no mínimo 1.');
    }

    return this.runInTransaction(() => {
      // 1. Idempotência: confere se esta mesma requisição já foi gravada
      if (clientRequestId) {
        const findReqStmt = this.db.prepare('SELECT * FROM orders WHERE client_request_id = ?');
        const existingOrder = findReqStmt.get(clientRequestId) as any;
        if (existingOrder) {
          const isClientSession = !params.placedByOperatorId;
          const clientUmbrella = isClientSession ? Number(existingOrder.umbrella_number) : undefined;
          return {
            order: this.mapRowToOrder(existingOrder, isClientSession, clientUmbrella),
            isDuplicate: true,
          };
        }
      }

      // 1.5 Bloqueio operacional caso o quiosque esteja suspenso ou excluído
      const kioskRow = this.db
        .prepare('SELECT id, status, billing_status, deleted_at FROM kiosks WHERE id = ?')
        .get(kioskId) as { id: string; status?: string; billing_status?: string; deleted_at?: number | null } | undefined;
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

      // 2. Valida comanda do guarda-sol
      const umbrellaStmt = this.db.prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?');
      const umbrellaRow = umbrellaStmt.get(kioskId, umbrellaNumber) as any;
      if (!umbrellaRow || umbrellaRow.status === 'Livre') {
        throw new Error('Esta comanda já foi encerrada e paga ou não está aberta. Não é permitido realizar novos pedidos.');
      }

      if (umbrellaRow.bill_closing) {
        let parsedClosing: any = null;
        try {
          parsedClosing = JSON.parse(umbrellaRow.bill_closing);
        } catch {
          parsedClosing = null;
        }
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

      // 3. Consulta o item no CARDÁPIO OFICIAL (preço e estoque)
      const itemStmt = this.db.prepare('SELECT * FROM menu_items WHERE id = ? AND kiosk_id = ?');
      const itemRow = itemStmt.get(menuItemId, kioskId) as any;
      if (!itemRow) {
        throw new Error('Item não encontrado no cardápio oficial deste quiosque.');
      }

      if (itemRow.in_stock === 0) {
        throw new Error(`O produto "${itemRow.name}" está esgotado no estoque do quiosque.`);
      }

      const availableStock = itemRow.stock_quantity !== null ? Number(itemRow.stock_quantity) : 99;
      if (availableStock < quantity) {
        throw new Error(`Estoque insuficiente para "${itemRow.name}". Disponível: ${availableStock}.`);
      }

      // 4. Reserva / Debita estoque atomicamente
      const newStock = Math.max(0, availableStock - quantity);
      const updateStock = this.db.prepare(`
        UPDATE menu_items 
        SET stock_quantity = ?, in_stock = ?, updated_at = ?
        WHERE id = ? AND kiosk_id = ?
      `);
      const now = Date.now();
      updateStock.run(newStock, newStock === 0 ? 0 : 1, now, menuItemId, kioskId);

      // 4.5. Consulta atendente oficialmente responsável pelo guarda-sol
      let respAttendantId: string | null = null;
      let respAttendantName: string | null = null;
      const assignStmt = this.db.prepare(`
        SELECT a.attendant_id, m.name as attendant_name
        FROM umbrella_assignments a
        LEFT JOIN attendant_members m ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
        WHERE a.kiosk_id = ? AND a.umbrella_number = ?
      `);
      const assignRow = assignStmt.get(kioskId, umbrellaNumber) as any;
      if (assignRow && assignRow.attendant_id) {
        respAttendantId = assignRow.attendant_id;
        respAttendantName = assignRow.attendant_name || null;
      }

      // 5. Gera ID oficial do pedido no servidor garantindo unicidade e PIN distinto do pedido anterior
      const orderId = this.generateUniqueOrderId();
      const orderGroupId = orderId;
      const timeStr = getBrazilTimeStr();
      const officialPrice = Number(itemRow.price); // PREÇO 100% OFICIAL DO SERVIDOR!

      const { rawDeliveryPin, deliveryPinHash } = this.generateDistinctOrderDeliveryPin(
        kioskId,
        umbrellaNumber,
        umbrellaRow.last_delivery_pin_hash
      );

      const activeSaleId: string | null = umbrellaRow.active_sale_id || null;
      const orderPhoneHash: string | null = umbrellaRow.phone_hash || this.computePhoneHash(umbrellaRow.customer_phone);

      const insertOrder = this.db.prepare(`
        INSERT INTO orders (
          id, order_group_id, kiosk_id, umbrella_number, menu_item_id, name,
          unit_price, quantity, notes, ordered_by, ordered_via,
          status, estimated_minutes, timestamp, created_at,
          client_request_id,
          responsible_attendant_id, responsible_attendant_name,
          placed_by_operator_id, placed_by_operator_name, origin_device_id,
          delivery_pin_hash, delivery_pin_code,
          failed_delivery_pin_attempts, delivery_pin_locked_until,
          active_sale_id, phone_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
      `);

      const orderNotes = (notes || '').trim().substring(0, 200);

      insertOrder.run(
        orderId,
        orderGroupId,
        kioskId,
        umbrellaNumber,
        menuItemId,
        itemRow.name,
        officialPrice,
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
        orderPhoneHash
      );

      this.db
        .prepare('UPDATE umbrellas SET last_delivery_pin_hash = ? WHERE kiosk_id = ? AND umbrella_number = ?')
        .run(deliveryPinHash, kioskId, umbrellaNumber);

      // 6. Atualiza contador do quiosque
      const incKiosk = this.db.prepare(`
        UPDATE kiosks 
        SET active_orders_count = active_orders_count + 1, updated_at = ?
        WHERE id = ?
      `);
      incKiosk.run(now, kioskId);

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
  }

  /**
   * Criação Atômica de Pedido com Múltiplos Produtos compartilhando 1 único orderGroupId e 1 único PIN de entrega
   */
  async placeOrderBatch(params: PlaceOrderBatchParams): Promise<PlaceOrderBatchResult> {
    const { kioskId, umbrellaNumber, items, orderedVia, clientRequestId } = params;

    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('Selecione pelo menos um produto antes de enviar o pedido.');
    }
    for (const item of items) {
      if (!item.menuItemId || Number(item.quantity) <= 0) {
        throw new Error('Quantidade do item deve ser no mínimo 1.');
      }
    }

    return this.runInTransaction(() => {
      const isClientSession = !params.placedByOperatorId;

      // 1. Idempotência por lote
      const primaryReqId = clientRequestId ? `${clientRequestId}__0` : undefined;
      if (primaryReqId) {
        const existingFirst = this.db
          .prepare('SELECT * FROM orders WHERE kiosk_id = ? AND client_request_id = ?')
          .get(kioskId, primaryReqId) as any;
        if (existingFirst) {
          const groupId = existingFirst.order_group_id || existingFirst.id;
          const groupRows = this.db
            .prepare('SELECT * FROM orders WHERE kiosk_id = ? AND COALESCE(order_group_id, id) = ? ORDER BY created_at ASC, id ASC')
            .all(kioskId, groupId) as any[];
          const clientUmbrella = isClientSession ? Number(existingFirst.umbrella_number) : undefined;
          const mapped = groupRows.map((r) => this.mapRowToOrder(r, isClientSession, clientUmbrella));
          return {
            orderGroupId: groupId,
            orders: mapped,
            deliveryPin: mapped.find((o) => o.deliveryPin)?.deliveryPin,
            isDuplicate: true,
          };
        }
      }

      // 1.5 Bloqueio operacional caso o quiosque esteja suspenso ou excluído
      const kioskRow = this.db
        .prepare('SELECT id, status, billing_status, deleted_at FROM kiosks WHERE id = ?')
        .get(kioskId) as { id: string; status?: string; billing_status?: string; deleted_at?: number | null } | undefined;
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

      // 2. Valida comanda do guarda-sol
      const umbrellaRow = this.db
        .prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?')
        .get(kioskId, umbrellaNumber) as any;
      if (!umbrellaRow || umbrellaRow.status === 'Livre') {
        throw new Error('Esta comanda já foi encerrada e paga ou não está aberta. Não é permitido realizar novos pedidos.');
      }

      if (umbrellaRow.bill_closing) {
        let parsedClosing: any = null;
        try {
          parsedClosing = JSON.parse(umbrellaRow.bill_closing);
        } catch {
          parsedClosing = null;
        }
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

      // 3. Consulta atendente responsável
      let respAttendantId: string | null = null;
      let respAttendantName: string | null = null;
      const assignRow = this.db
        .prepare(
          `SELECT a.attendant_id, m.name as attendant_name
           FROM umbrella_assignments a
           LEFT JOIN attendant_members m ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
           WHERE a.kiosk_id = ? AND a.umbrella_number = ?`
        )
        .get(kioskId, umbrellaNumber) as any;
      if (assignRow && assignRow.attendant_id) {
        respAttendantId = assignRow.attendant_id;
        respAttendantName = assignRow.attendant_name || null;
      }

      // 4. Gera 1 único ID de pedido (orderGroupId) e 1 único PIN de entrega distinto do pedido anterior
      const orderGroupId = this.generateUniqueOrderGroupId();
      const { rawDeliveryPin, deliveryPinHash } = this.generateDistinctOrderDeliveryPin(
        kioskId,
        umbrellaNumber,
        umbrellaRow.last_delivery_pin_hash
      );

      const now = Date.now();
      const timeStr = getBrazilTimeStr(now);
      const activeSaleId: string | null = umbrellaRow.active_sale_id || null;
      const orderPhoneHash: string | null = umbrellaRow.phone_hash || this.computePhoneHash(umbrellaRow.customer_phone);

      const itemStmt = this.db.prepare('SELECT * FROM menu_items WHERE id = ? AND kiosk_id = ?');
      const updateStockStmt = this.db.prepare(`
        UPDATE menu_items 
        SET stock_quantity = ?, in_stock = ?, updated_at = ?
        WHERE id = ? AND kiosk_id = ?
      `);
      const insertOrderStmt = this.db.prepare(`
        INSERT INTO orders (
          id, order_group_id, kiosk_id, umbrella_number, menu_item_id, name,
          unit_price, quantity, notes, ordered_by, ordered_via,
          status, estimated_minutes, timestamp, created_at,
          client_request_id,
          responsible_attendant_id, responsible_attendant_name,
          placed_by_operator_id, placed_by_operator_name, origin_device_id,
          delivery_pin_hash, delivery_pin_code,
          failed_delivery_pin_attempts, delivery_pin_locked_until,
          active_sale_id, phone_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
      `);

      const createdOrders: OrderItemEntry[] = [];

      for (let idx = 0; idx < items.length; idx++) {
        const entry = items[idx];
        const qty = Number(entry.quantity);
        const itemRow = itemStmt.get(entry.menuItemId, kioskId) as any;
        if (!itemRow) {
          throw new Error('Item não encontrado no cardápio oficial deste quiosque.');
        }
        if (itemRow.in_stock === 0) {
          throw new Error(`O produto "${itemRow.name}" está esgotado no estoque do quiosque.`);
        }
        const availableStock = itemRow.stock_quantity !== null ? Number(itemRow.stock_quantity) : 99;
        if (availableStock < qty) {
          throw new Error(`Estoque insuficiente para "${itemRow.name}". Disponível: ${availableStock}.`);
        }

        const newStock = Math.max(0, availableStock - qty);
        updateStockStmt.run(newStock, newStock === 0 ? 0 : 1, now, entry.menuItemId, kioskId);

        const orderId = this.generateUniqueOrderId();
        const officialPrice = Number(itemRow.price);
        const orderNotes = (entry.notes || '').trim().substring(0, 200);
        const itemClientReqId = entry.clientRequestId
          ? String(entry.clientRequestId).trim()
          : clientRequestId
          ? `${clientRequestId}__${idx}`
          : null;

        insertOrderStmt.run(
          orderId,
          orderGroupId,
          kioskId,
          umbrellaNumber,
          entry.menuItemId,
          itemRow.name,
          officialPrice,
          qty,
          orderNotes,
          `Guarda-Sol #${umbrellaNumber}`,
          orderedVia,
          'Aguardando Aceite',
          Number(itemRow.prep_time_minutes),
          timeStr,
          now + idx, // preserva ordem determinística de criação dos itens dentro do mesmo pedido
          itemClientReqId,
          respAttendantId,
          respAttendantName,
          params.placedByOperatorId || null,
          params.placedByOperatorName || null,
          params.originDeviceId || null,
          deliveryPinHash,
          rawDeliveryPin,
          activeSaleId,
          orderPhoneHash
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

      this.db
        .prepare('UPDATE umbrellas SET last_delivery_pin_hash = ? WHERE kiosk_id = ? AND umbrella_number = ?')
        .run(deliveryPinHash, kioskId, umbrellaNumber);

      this.db
        .prepare('UPDATE kiosks SET active_orders_count = active_orders_count + ?, updated_at = ? WHERE id = ?')
        .run(items.length, now, kioskId);

      return {
        orderGroupId,
        orders: createdOrders,
        deliveryPin: isClientSession ? rawDeliveryPin : undefined,
        isDuplicate: false,
      };
    });
  }

  /**
   * Atualização de status de pedido (Aceite pela Cozinha, Pronto para Entrega ou Negação)
   * Bloqueia estritamente alteração direta para 'Entregue no Guarda-Sol'
   */
  async updateOrderStatus(params: UpdateOrderStatusParams): Promise<OrderItemEntry> {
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

    return this.runInTransaction(() => {
      const getStmt = this.db.prepare('SELECT * FROM orders WHERE id = ? AND kiosk_id = ?');
      const orderRow = getStmt.get(orderId, kioskId) as any;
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
          this.db
            .prepare(
              `UPDATE orders
               SET status = ?, accepted_at = ?, accepted_by_attendant_id = ?, accepted_by_attendant_name = ?
               WHERE kiosk_id = ? AND COALESCE(order_group_id, id) = ? AND status = 'Aguardando Aceite'`
            )
            .run(newStatus, timeStr, performedByAttendantId || null, performedByAttendantName || null, kioskId, groupId);
        } else {
          this.db
            .prepare(
              `UPDATE orders 
               SET status = ?, accepted_at = ?, accepted_by_attendant_id = ?, accepted_by_attendant_name = ?
               WHERE id = ? AND kiosk_id = ?`
            )
            .run(newStatus, timeStr, performedByAttendantId || null, performedByAttendantName || null, orderId, kioskId);
        }

        this.recordAuditLog({
          kioskId,
          attendantId: performedByAttendantId || null,
          deviceId: performedByDeviceId || undefined,
          action: 'order_accepted',
          performedById: performedByAttendantId || 'atendente',
          details: JSON.stringify({ orderId, orderGroupId: groupId, umbrellaNumber: orderRow.umbrella_number, itemName: orderRow.name }),
        });
      } else if (newStatus === 'Pronto para entrega' || newStatus === 'Pronto para Entrega') {
        if (applyToGroup) {
          this.db
            .prepare(
              `UPDATE orders
               SET status = 'Pronto para entrega',
                   accepted_at = COALESCE(accepted_at, ?),
                   ready_at = ?,
                   ready_by_attendant_id = ?,
                   ready_by_attendant_name = ?
               WHERE kiosk_id = ? AND COALESCE(order_group_id, id) = ? AND status IN ('Aguardando Aceite', 'Aceite · Preparando')`
            )
            .run(timeStr, timeStr, performedByAttendantId || null, performedByAttendantName || null, kioskId, groupId);
        } else {
          this.db
            .prepare(
              `UPDATE orders 
               SET status = 'Pronto para entrega', ready_at = ?, ready_by_attendant_id = ?, ready_by_attendant_name = ?
               WHERE id = ? AND kiosk_id = ?`
            )
            .run(timeStr, performedByAttendantId || null, performedByAttendantName || null, orderId, kioskId);
        }

        this.recordAuditLog({
          kioskId,
          attendantId: performedByAttendantId || null,
          deviceId: performedByDeviceId || undefined,
          action: 'order_ready',
          performedById: performedByAttendantId || 'atendente',
          details: JSON.stringify({ orderId, orderGroupId: groupId, umbrellaNumber: orderRow.umbrella_number, itemName: orderRow.name }),
        });
      } else if (newStatus === 'Negado · Produto Acabou' && orderRow.status !== 'Negado · Produto Acabou') {
        const updateStmt = this.db.prepare(`
          UPDATE orders 
          SET status = ?,
              denied_reason = ?,
              denied_at = ?,
              delivery_pin_code = NULL,
              delivery_pin_hash = NULL,
              failed_delivery_pin_attempts = 0,
              delivery_pin_locked_until = 0
          WHERE id = ? AND kiosk_id = ?
        `);
        updateStmt.run(newStatus, deniedReason || 'Produto esgotado na cozinha', timeStr, orderId, kioskId);
      } else {
        const updateStmt = this.db.prepare(`
          UPDATE orders 
          SET status = ?
          WHERE id = ? AND kiosk_id = ?
        `);
        updateStmt.run(newStatus, orderId, kioskId);
      }

      const updatedRow = getStmt.get(orderId, kioskId) as any;
      return this.mapRowToOrder(updatedRow);
    });
  }

  /**
   * TENTATIVA DE ENTREGA PELO ATENDENTE BLOQUEADA:
   * A confirmação de entrega de pedidos é realizada exclusivamente pelo próprio cliente via aplicativo.
   */
  async deliverOrder(params: DeliverOrderParams): Promise<OrderItemEntry> {
    throw new Error('Acesso negado: a confirmação de entrega de pedidos é realizada exclusivamente pelo próprio cliente via aplicativo.');
  }

  /**
   * Confirmação Segura de Recebimento de Pedido via PIN de 4 dígitos (unificado por pedido / order_group_id)
   */
  async confirmOrderReceipt(params: {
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

    const orderStmt = this.db.prepare('SELECT * FROM orders WHERE id = ? AND kiosk_id = ?');
    let orderRow = orderStmt.get(orderId, kioskId) as any;
    if (!orderRow) {
      orderRow = this.db
        .prepare("SELECT * FROM orders WHERE order_group_id = ? AND kiosk_id = ? AND status != 'Arquivado' ORDER BY created_at ASC LIMIT 1")
        .get(orderId, kioskId) as any;
    }

    if (!orderRow) {
      throw new Error('Pedido não encontrado neste quiosque.');
    }

    const groupId = orderRow.order_group_id || orderRow.id;
    const groupRows = this.db
      .prepare("SELECT * FROM orders WHERE kiosk_id = ? AND COALESCE(order_group_id, id) = ? AND status != 'Arquivado' ORDER BY created_at ASC, id ASC")
      .all(kioskId, groupId) as any[];

    if (targetUmbrella !== undefined && Number(orderRow.umbrella_number) !== targetUmbrella) {
      throw new Error('Acesso negado: este pedido pertence a outro guarda-sol/comanda.');
    }

    const nonDeniedRows = groupRows.filter((r) => r.status !== 'Negado · Produto Acabou');
    if (nonDeniedRows.length === 0) {
      throw new Error('Não é possível confirmar o recebimento de um pedido cancelado.');
    }

    if (orderRow.status === 'Negado · Produto Acabou' && nonDeniedRows.every((r) => r.status === 'Entregue no Guarda-Sol')) {
      throw new Error('Não é possível confirmar o recebimento de um pedido cancelado.');
    }

    if (nonDeniedRows.every((r) => r.status === 'Entregue no Guarda-Sol')) {
      throw new Error('Este pedido já foi entregue e finalizado.');
    }

    const allReady = nonDeniedRows.every(
      (r) => r.status === 'Pronto para entrega' || r.status === 'Pronto para Entrega'
    );
    if (!allReady) {
      throw new Error('O pedido ainda não está pronto para entrega.');
    }

    const now = Date.now();
    const lockedUntil = groupRows.reduce(
      (maxLock, r) => Math.max(maxLock, Number(r.delivery_pin_locked_until || 0)),
      0
    );
    if (lockedUntil > now) {
      const remainingSecs = Math.ceil((lockedUntil - now) / 1000);
      throw new Error(`Bloqueio temporário: Tentativas de PIN bloqueadas temporariamente por 5 minutos (${remainingSecs}s restantes).`);
    }

    const pinRefRow =
      nonDeniedRows.find((r) => r.id === orderRow.id && (r.delivery_pin_code || r.delivery_pin_hash)) ||
      nonDeniedRows.find((r) => r.delivery_pin_code || r.delivery_pin_hash) ||
      orderRow;

    const isMatch =
      (pinRefRow.delivery_pin_code && pinRefRow.delivery_pin_code === cleanPin) ||
      (pinRefRow.delivery_pin_hash && verifyPin(cleanPin, pinRefRow.delivery_pin_hash));

    if (!isMatch) {
      const currentFailed = groupRows.reduce(
        (maxFail, r) => Math.max(maxFail, Number(r.failed_delivery_pin_attempts || 0)),
        0
      );
      const baseFailed = lockedUntil > 0 && lockedUntil <= now ? 0 : currentFailed;
      const failed = baseFailed + 1;
      const lockDuration = failed >= 3 ? now + 5 * 60 * 1000 : 0;

      this.db
        .prepare(
          `UPDATE orders 
           SET failed_delivery_pin_attempts = ?, delivery_pin_locked_until = ?
           WHERE kiosk_id = ? AND COALESCE(order_group_id, id) = ?`
        )
        .run(failed, lockDuration, kioskId, groupId);

      if (failed >= 3) {
        throw new Error('PIN incorreto. Limite de 3 tentativas excedido. Confirmação bloqueada temporariamente por 5 minutos.');
      }
      throw new Error(`PIN incorreto. Restam ${3 - failed} tentativa(s) antes do bloqueio por 5 minutos.`);
    }

    return this.runInTransaction(() => {
      const timeStr = getBrazilTimeStr();

      const updateResult = this.db
        .prepare(
          `UPDATE orders 
           SET status = 'Entregue no Guarda-Sol',
               delivered_at = ?,
               verified_security_code = '••••',
               delivery_pin_hash = NULL,
               delivery_pin_code = NULL,
               failed_delivery_pin_attempts = 0,
               delivery_pin_locked_until = 0
           WHERE kiosk_id = ?
             AND COALESCE(order_group_id, id) = ?
             AND status IN ('Pronto para entrega', 'Pronto para Entrega')`
        )
        .run(timeStr, kioskId, groupId);

      if (updateResult.changes === 0) {
        throw new Error('Este pedido já foi entregue e finalizado.');
      }

      const auditAttendant = confirmedByAttendantId || `client_gs_${targetUmbrella}`;
      const itemIdsStr = nonDeniedRows.map((r) => `#${r.id}`).join(', ');
      const auditDetails = isAttendant
        ? (confirmedByAttendantName
            ? `Atendente ${confirmedByAttendantName} (#${confirmedByAttendantId}) confirmou entrega do pedido #${groupId} (itens: ${itemIdsStr}) no Guarda-Sol #${orderRow.umbrella_number} com PIN informado pelo cliente`
            : `Atendente #${confirmedByAttendantId} confirmou entrega do pedido #${groupId} (itens: ${itemIdsStr}) no Guarda-Sol #${orderRow.umbrella_number} com PIN informado pelo cliente`)
        : `Cliente do Guarda-Sol #${targetUmbrella} confirmou o recebimento do pedido #${groupId} (itens: ${itemIdsStr}) via PIN`;

      this.recordAuditLog({
        kioskId,
        attendantId: auditAttendant,
        action: isAttendant ? 'order_delivery_confirmed_by_attendant' : 'order_receipt_confirmed_by_client',
        performedById: auditAttendant,
        details: auditDetails,
      });

      const updatedRow = orderStmt.get(pinRefRow.id, kioskId) as any;
      // Para atendentes, isClientSession = false garante que deliveryPin NUNCA é devolvido
      return this.mapRowToOrder(updatedRow, !isAttendant, isAttendant ? undefined : targetUmbrella);
    });
  }



  private assertNoOpenOrdersForComanda(
    kioskId: string,
    umbrellaNumber: number,
    activeSaleId?: string | null
  ): void {
    const stmt = this.db.prepare(`
      SELECT id, status, active_sale_id
      FROM orders
      WHERE kiosk_id = ? AND umbrella_number = ? AND status != 'Arquivado'
    `);
    const rows = stmt.all(kioskId, umbrellaNumber) as Array<{
      id: string;
      status: string;
      active_sale_id?: string | null;
    }>;

    const scopedOpenOrders = rows.filter((row) => {
      if (activeSaleId && row.active_sale_id && String(row.active_sale_id) !== String(activeSaleId)) {
        return false;
      }
      return isOpenOrderStatus(row.status);
    });

    if (scopedOpenOrders.length > 0) {
      throw new OpenOrdersExistError(scopedOpenOrders.length);
    }
  }

  /**
   * Solicitação de encerramento de comanda pelo cliente
   */
  async requestBillClosing(params: {
    kioskId: string;
    umbrellaNumber: number;
    peopleCount: number;
    tipIncluded: boolean;
    paymentMethod: 'card_100' | 'hybrid' | 'cash_attempt';
    cashPct?: number;
    origin?: 'cliente' | string;
    requestedByRole?: 'cliente' | string;
    requestedById?: string;
    expectedActiveSaleId?: string | null;
    expectedPhoneHash?: string | null;
    deviceId?: string;
    clientIp?: string;
  }): Promise<UmbrellaSession> {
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
      void this.recordAuditLog({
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

    return this.runInTransaction(() => {
      const umbrellaStmt = this.db.prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?');
      const umbrellaRow = umbrellaStmt.get(kioskId, umbrellaNumber) as any;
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
          existingClosing = JSON.parse(umbrellaRow.bill_closing);
        } catch {
          throw new ClosingLockedError('aceito_em_deslocamento', 'Estado de fechamento inválido ou bloqueado. Solicite apoio ao atendente.');
        }
        if (existingClosing && isBillClosingLockedStatus(existingClosing.status)) {
          throw new ClosingLockedError(existingClosing.status);
        }
      }

      this.assertNoOpenOrdersForComanda(kioskId, umbrellaNumber, umbrellaRow.active_sale_id);

      // Calcula subtotal oficial a partir dos pedidos entregues e em preparo da comanda ativa (exclui negados e encerrados)
      const ordersStmt = this.db.prepare(`
        SELECT unit_price, quantity 
        FROM orders 
        WHERE kiosk_id = ? AND umbrella_number = ? 
          AND status IN ('Aguardando Aceite', 'Aceite · Preparando', 'Pronto para entrega', 'Pronto para Entrega', 'Entregue no Guarda-Sol')
      `);
      const orders = ordersStmt.all(kioskId, umbrellaNumber) as { unit_price: number; quantity: number }[];
      const subtotal = calculateSubtotal(orders.map((o) => ({
        unitPrice: Number(o.unit_price),
        quantity: Number(o.quantity),
      })));
      const tipAmount = calculateServiceFee(subtotal, tipIncluded);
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

      const updateStmt = this.db.prepare(`
        UPDATE umbrellas 
        SET bill_closing = ?, updated_at = ?
        WHERE kiosk_id = ? AND umbrella_number = ?
      `);
      updateStmt.run(JSON.stringify(billClosing), now, kioskId, umbrellaNumber);

      void this.recordAuditLog({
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

      const updatedRow = umbrellaStmt.get(kioskId, umbrellaNumber) as any;
      return this.mapRowToUmbrella(updatedRow);
    });
  }

  /**
   * Aceite do fechamento pelo quiosque com despacho do atendente na areia
   */
  async acceptBillClosing(params: {
    kioskId: string;
    umbrellaNumber: number;
    attendantId: string;
    attendantName?: string;
    performedByRole?: string;
    deviceId?: string;
    clientIp?: string;
    closingRequestId?: string;
  }): Promise<UmbrellaSession> {
    const { kioskId, umbrellaNumber, attendantId, attendantName, performedByRole, deviceId, clientIp, closingRequestId } = params;

    try {
      return this.runInTransaction(() => {
      const umbrellaStmt = this.db.prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?');
      const umbrellaRow = umbrellaStmt.get(kioskId, umbrellaNumber) as any;
      if (!umbrellaRow || umbrellaRow.status === 'Livre') {
        throw new Error('Não há comanda aberta para este guarda-sol.');
      }

      if (!umbrellaRow.bill_closing) {
        throw new ClientClosingRequestRequiredError('missing_request');
      }

      let rawClosingObj: any = {};
      try {
        rawClosingObj = JSON.parse(umbrellaRow.bill_closing);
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

      this.assertNoOpenOrdersForComanda(kioskId, umbrellaNumber, umbrellaRow.active_sale_id);

      // Busca o nome do atendente se não fornecido
      let resolvedName = attendantName;
      if (!resolvedName && attendantId) {
        const attStmt = this.db.prepare('SELECT name FROM attendant_members WHERE kiosk_id = ? AND id = ?');
        const attRow = attStmt.get(kioskId, attendantId) as any;
        if (attRow?.name) {
          resolvedName = attRow.name;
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
      const updateStmt = this.db.prepare(`
        UPDATE umbrellas 
        SET bill_closing = ?, updated_at = ?
        WHERE kiosk_id = ? AND umbrella_number = ?
      `);
      updateStmt.run(JSON.stringify(updatedBillClosing), now, kioskId, umbrellaNumber);

      void this.recordAuditLog({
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

      const updatedRow = umbrellaStmt.get(kioskId, umbrellaNumber) as any;
      return this.mapRowToUmbrella(updatedRow);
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

  /**
   * Cancelamento da solicitação de fechamento de conta pelo cliente ou operador
   */
  async cancelBillClosing(params: CancelBillClosingParams): Promise<UmbrellaSession> {
    const { kioskId, umbrellaNumber } = params;

    return this.runInTransaction(() => {
      const umbrellaStmt = this.db.prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?');
      const umbrellaRow = umbrellaStmt.get(kioskId, umbrellaNumber) as any;
      if (!umbrellaRow || umbrellaRow.status === 'Livre') {
        throw new Error('Não há comanda aberta para este guarda-sol.');
      }

      if (!umbrellaRow.bill_closing) {
        return this.mapRowToUmbrella(umbrellaRow);
      }

      let billClosingObj: any = {};
      try {
        billClosingObj = JSON.parse(umbrellaRow.bill_closing);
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
      const updateStmt = this.db.prepare(`
        UPDATE umbrellas 
        SET bill_closing = NULL, updated_at = ?
        WHERE kiosk_id = ? AND umbrella_number = ?
      `);
      updateStmt.run(now, kioskId, umbrellaNumber);

      const resolvedRole = params.performedByRole || (params.canceledByClient !== false ? 'cliente' : 'operador');
      void this.recordAuditLog({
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

      const updatedRow = umbrellaStmt.get(kioskId, umbrellaNumber) as any;
      return this.mapRowToUmbrella(updatedRow);
    });
  }

  /**
   * Finalização da comanda com conciliação da maquininha e liberação atômica (Idempotente)
   * Exige solicitação prévia e válida originada pelo cliente e registra a autoria real da sessão
   */
  async finalizeBillClosing(params: FinalizeBillClosingParams): Promise<{ umbrella: UmbrellaSession; alreadyFinalized: boolean }> {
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
      return this.runInTransaction(() => {
      const umbrellaStmt = this.db.prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?');
      const umbrellaRow = umbrellaStmt.get(kioskId, umbrellaNumber) as any;
      if (!umbrellaRow) {
        throw new Error('Guarda-sol não encontrado.');
      }

      // Se já estiver livre, operação foi concluída anteriormente (Idempotência garantida)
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

      this.assertNoOpenOrdersForComanda(kioskId, umbrellaNumber, umbrellaRow.active_sale_id);

      // Revalida pedidos ativos e recalcula subtotal oficial no momento exato da finalização
      // Exclui estritamente pedidos negados, cancelados, estornados ou arquivados e mantém os 10% fora da base comissionável
      const ordersStmt = this.db.prepare(`
        SELECT * FROM orders 
        WHERE kiosk_id = ? AND umbrella_number = ? AND status != 'Arquivado'
        ORDER BY created_at ASC
      `);
      const rawOrders = ordersStmt.all(kioskId, umbrellaNumber) as any[];
      const billableOrders = rawOrders.filter((o) => isBillableOrderStatus(o.status));

      const subtotal = calculateSubtotal(
        billableOrders.map((o) => ({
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
      const kioskBillingRow = this.db
        .prepare('SELECT commission_percentage, settlement_mode FROM kiosks WHERE id = ?')
        .get(kioskId) as { commission_percentage?: number; settlement_mode?: string } | undefined;
      const commissionPct = resolveKioskCommissionPercentage(kioskBillingRow?.commission_percentage);
      const settlementMode =
        kioskBillingRow?.settlement_mode === 'split_automatico' ? 'split_automatico' : 'fatura_manual';

      // Atualiza vendas diárias no quiosque (Subtotal SEM a taxa de serviço, comissão configurável via calculateCommission)
      const now = Date.now();
      const todayStr = getBrazilDateStr(now);
      const commissionDue = calculateCommission(subtotal, commissionPct);
      const paymentStatus = subtotal > 0 ? 'pago' : 'cancelado';

      const recordClosing = this.db.prepare(`
        INSERT INTO daily_closings (
          id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
          commission_percentage, commission_due, status, closed_at,
          closed_by_attendant_id, closed_by_attendant_name, closed_by_device_id,
          umbrella_number, pos_amount_received, pos_difference,
          security_card_charged, security_card_charge_reason,
          payment_status, billing_cycle_id, settlement_mode,
          payment_method, payment_breakdown_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
      `);
      const closingId = `close_${now}_${umbrellaNumber}`;
      recordClosing.run(
        closingId,
        kioskId,
        todayStr,
        subtotal,
        tipAmount,
        commissionPct,
        commissionDue,
        'aberto',
        now,
        closedByAttendantId || null,
        closedByAttendantName || null,
        closedByDeviceId || null,
        umbrellaNumber,
        confirmedPosAmountReceived,
        confirmedPosDifference,
        0,
        null,
        paymentStatus,
        settlementMode,
        summaryPaymentMethod,
        paymentBreakdownJson
      );

      this.recordAuditLog({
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
      const items: ClosedReceiptItem[] = rawOrders.map((o) => ({
        id: o.id,
        name: o.name,
        quantity: o.quantity,
        unitPrice: o.unit_price,
        totalPrice: o.total_price || (o.unit_price * o.quantity),
        status: o.status,
        orderedVia: o.ordered_via,
        timestamp: o.timestamp,
        notes: o.notes || undefined,
      }));

      const phoneHash = umbrellaRow.phone_hash || this.computePhoneHash(umbrellaRow.customer_phone);
      const receiptId = `rec_${now}_gs${umbrellaNumber}`;
      const peopleCount = Math.max(1, Number(existingBill.peopleCount || umbrellaRow.people_count || 1));
      const amountPerPerson = divideMoney(totalAmount, peopleCount);
      const tipIncluded = tipIncludedBool ? 1 : 0;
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

      const recordReceipt = this.db.prepare(`
        INSERT INTO closed_comanda_receipts (
          id, kiosk_id, umbrella_number, customer_name, customer_phone, phone_hash,
          registered_device_id, comanda_token, subtotal, tip_included, tip_amount,
          total_amount, people_count, amount_per_person, payment_method,
          payment_breakdown_json, pos_amount_received, pos_difference, closed_by_attendant_id,
          closed_by_attendant_name, closed_by_device_id, finalized_at,
          items_json, bill_closing_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      recordReceipt.run(
        receiptId,
        kioskId,
        umbrellaNumber,
        umbrellaRow.customer_name || 'Cliente',
        umbrellaRow.customer_phone || null,
        phoneHash,
        umbrellaRow.registered_device_id || null,
        null,
        subtotal,
        tipIncluded,
        tipAmount,
        totalAmount,
        peopleCount,
        amountPerPerson,
        summaryPaymentMethod,
        paymentBreakdownJson,
        confirmedPosAmountReceived,
        confirmedPosDifference,
        closedByAttendantId || null,
        closedByAttendantName || null,
        closedByDeviceId || null,
        now,
        JSON.stringify(items),
        validatedBillClosingJson,
        now
      );

      if (validatedPayment.entries.length > 0) {
        const rateRows = this.db
          .prepare('SELECT modality, fee_percentage FROM kiosk_payment_modality_rates WHERE kiosk_id = ?')
          .all(kioskId) as Array<{ modality: string; fee_percentage: number }>;
        const snapshotRates: Record<PosPaymentModality, number> = {
          ...DEFAULT_PAYMENT_MODALITY_RATES,
        };
        for (const r of rateRows) {
          if (isValidPosPaymentModality(r.modality)) {
            const parsed = Number(r.fee_percentage);
            if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 100) {
              snapshotRates[r.modality] = Math.round(parsed * 100) / 100;
            }
          }
        }

        const insertEntryStmt = this.db.prepare(`
          INSERT INTO comanda_payment_entries (
            id, receipt_id, daily_closing_id, kiosk_id, umbrella_number,
            payment_method, amount, amount_cents, entry_order,
            fee_percentage, fee_amount, fee_amount_cents, net_amount, net_amount_cents,
            payment_status, transaction_ref, customer_name, updated_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmado', ?, ?, ?, ?)
        `);
        validatedPayment.entries.forEach((entry, idx) => {
          const feeCalc = calculatePaymentModalityFee(entry.amountCents, snapshotRates[entry.modality] ?? 0);
          const entryId = `cpe_${now}_${umbrellaNumber}_${idx}_${crypto.randomUUID().slice(0, 8)}`;
          insertEntryStmt.run(
            entryId,
            receiptId,
            closingId,
            kioskId,
            umbrellaNumber,
            entry.modality,
            entry.amount,
            entry.amountCents,
            idx,
            feeCalc.feePercentage,
            feeCalc.feeAmount,
            feeCalc.feeCents,
            feeCalc.netAmount,
            feeCalc.netCents,
            entryId,
            umbrellaRow.customer_name || 'Cliente',
            now,
            now
          );
        });
      }

      // Reseta o guarda-sol para Livre e limpa integralmente dados pessoais, sessão e provas (LGPD)
      const resetStmt = this.db.prepare(`
        UPDATE umbrellas 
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
            updated_at = ?
        WHERE kiosk_id = ? AND umbrella_number = ?
      `);
      resetStmt.run(now, kioskId, umbrellaNumber);

      // Arquiva pedidos da comanda encerrada e invalida PINs de entrega residuais (preserva histórico e pedidos ativos de outras comandas)
      const archiveOrdersStmt = this.db.prepare(`
        UPDATE orders 
        SET status = 'Arquivado',
            delivery_pin_code = NULL,
            delivery_pin_hash = NULL,
            failed_delivery_pin_attempts = 0,
            delivery_pin_locked_until = 0
        WHERE kiosk_id = ? AND umbrella_number = ? AND status != 'Arquivado'
      `);
      archiveOrdersStmt.run(kioskId, umbrellaNumber);

      const clearPinStmt = this.db.prepare(`
        DELETE FROM delivery_pin_attempts 
        WHERE kiosk_id = ? AND umbrella_number = ?
      `);
      clearPinStmt.run(kioskId, umbrellaNumber);

      this.db.prepare(`
        UPDATE attendant_calls
        SET status = 'cancelado',
            cancelled_at = ?
        WHERE kiosk_id = ? AND umbrella_number = ? AND status IN ('pendente', 'aceito')
      `).run(now, kioskId, umbrellaNumber);

      const freedRow = umbrellaStmt.get(kioskId, umbrellaNumber) as any;
      return { umbrella: this.mapRowToUmbrella(freedRow), alreadyFinalized: false };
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

  /**
   * Liberação manual do guarda-sol por operador com verificações estritas
   * - Bloqueia se houver pedidos pendentes em preparo/aceite
   * - Bloqueia se houver consumo entregue não pago ou fechamento em andamento
   * - Altera status para Livre e limpa a sessão do cliente
   * - Preserva integralmente o histórico de pedidos na tabela orders
   * - Permite rechamada idempotente se o guarda-sol já estiver Livre
   */
  async releaseUmbrella(params: { kioskId: string; umbrellaNumber: number }): Promise<UmbrellaSession> {
    const { kioskId, umbrellaNumber } = params;

    return this.runInTransaction(() => {
      // 1. Identificar se o guarda-sol existe
      const umbrellaStmt = this.db.prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?');
      const umbrellaRow = umbrellaStmt.get(kioskId, umbrellaNumber) as any;
      if (!umbrellaRow) {
        throw new Error('Guarda-sol não encontrado.');
      }

      // 2. Se já estiver Livre, retorna o estado de forma idempotente (evita erro em cliques repetidos)
      if (umbrellaRow.status === 'Livre') {
        return this.mapRowToUmbrella(umbrellaRow);
      }

      // 3. Verificar pedidos pendentes em preparo ou aguardando aceite
      const pendingOrdersStmt = this.db.prepare(`
        SELECT COUNT(*) as count FROM orders
        WHERE kiosk_id = ? AND umbrella_number = ?
          AND status IN ('Aguardando Aceite', 'Aceite · Preparando', 'Pronto para entrega', 'Pronto para Entrega')
      `);
      const pendingRes = pendingOrdersStmt.get(kioskId, umbrellaNumber) as any;
      if (pendingRes && Number(pendingRes.count) > 0) {
        throw new Error('Não é possível liberar o guarda-sol: existem pedidos pendentes em preparo ou aguardando aceite.');
      }

      // 4. Verificar se há consumo entregue não pago ou solicitação de fechamento em andamento
      const deliveredOrdersStmt = this.db.prepare(`
        SELECT COUNT(*) as count FROM orders
        WHERE kiosk_id = ? AND umbrella_number = ?
          AND status = 'Entregue no Guarda-Sol'
      `);
      const deliveredRes = deliveredOrdersStmt.get(kioskId, umbrellaNumber) as any;
      const hasDeliveredConsumption = deliveredRes && Number(deliveredRes.count) > 0;

      let billClosingObj: any = null;
      if (umbrellaRow.bill_closing) {
        try {
          billClosingObj = JSON.parse(umbrellaRow.bill_closing);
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
      const resetStmt = this.db.prepare(`
        UPDATE umbrellas 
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
            updated_at = ?
        WHERE kiosk_id = ? AND umbrella_number = ?
      `);
      resetStmt.run(now, kioskId, umbrellaNumber);

      // Arquiva pedidos ao liberar o guarda-sol e limpa PINs de entrega residuais
      const archiveOrdersStmt = this.db.prepare(`
        UPDATE orders 
        SET status = 'Arquivado',
            delivery_pin_code = NULL,
            delivery_pin_hash = NULL,
            failed_delivery_pin_attempts = 0,
            delivery_pin_locked_until = 0
        WHERE kiosk_id = ? AND umbrella_number = ? AND status != 'Arquivado'
      `);
      archiveOrdersStmt.run(kioskId, umbrellaNumber);

      const clearPinStmt = this.db.prepare(`
        DELETE FROM delivery_pin_attempts 
        WHERE kiosk_id = ? AND umbrella_number = ?
      `);
      clearPinStmt.run(kioskId, umbrellaNumber);

      this.db.prepare(`
        UPDATE attendant_calls
        SET status = 'cancelado',
            cancelled_at = ?
        WHERE kiosk_id = ? AND umbrella_number = ? AND status IN ('pendente', 'aceito')
      `).run(now, kioskId, umbrellaNumber);

      const freedRow = umbrellaStmt.get(kioskId, umbrellaNumber) as any;
      return this.mapRowToUmbrella(freedRow);
    });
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
      day_sales_subtotal: number;
      day_tips_collected: number;
      pos_amount_received: number | null;
      closed_at: number;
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

  private computeDailyClosingSummarySync(kioskId: string, closingDate?: string): DailyClosingSummaryData {
    const targetDate = this.normalizeClosingDate(closingDate);
    const displayDate = this.formatDisplayDateFromIso(targetDate);

    const kioskRow = this.db
      .prepare('SELECT commission_percentage FROM kiosks WHERE id = ?')
      .get(kioskId) as { commission_percentage?: number } | undefined;
    const kioskCommissionPct = resolveKioskCommissionPercentage(kioskRow?.commission_percentage);

    const comandaClosingRows = this.db
      .prepare(
        `SELECT day_sales_subtotal, day_tips_collected, pos_amount_received, closed_at
         FROM daily_closings
         WHERE kiosk_id = ? AND date = ? AND COALESCE(payment_status, 'pago') = 'pago'
         ORDER BY closed_at ASC`
      )
      .all(kioskId, targetDate) as Array<{
      day_sales_subtotal: number;
      day_tips_collected: number;
      pos_amount_received: number | null;
      closed_at: number;
    }>;

    const cashClosingRows = this.db
      .prepare(
        `SELECT * FROM daily_cash_closings
         WHERE kiosk_id = ? AND closing_date = ?
         ORDER BY period_end DESC, closed_at DESC`
      )
      .all(kioskId, targetDate) as any[];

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

  async getDailyClosingSummary(kioskId: string, closingDate?: string): Promise<DailyClosingSummaryData> {
    const cleanKioskId = (kioskId || '').trim();
    const kiosk = this.db
      .prepare('SELECT id FROM kiosks WHERE id = ? AND deleted_at IS NULL')
      .get(cleanKioskId) as { id: string } | undefined;
    if (!kiosk) {
      throw new Error('Quiosque não encontrado.');
    }
    return this.computeDailyClosingSummarySync(cleanKioskId, closingDate);
  }

  async getDailyCashClosings(
    kioskId: string,
    options?: { date?: string; limit?: number }
  ): Promise<DailyCashClosingEntry[]> {
    const cleanKioskId = (kioskId || '').trim();
    const kiosk = this.db
      .prepare('SELECT id FROM kiosks WHERE id = ? AND deleted_at IS NULL')
      .get(cleanKioskId) as { id: string } | undefined;
    if (!kiosk) {
      throw new Error('Quiosque não encontrado.');
    }

    const limit = Math.min(Math.max(1, Number(options?.limit || 30)), 200);
    let rows: any[];
    if (options?.date && options.date.trim()) {
      const targetDate = this.normalizeClosingDate(options.date);
      rows = this.db
        .prepare(
          `SELECT * FROM daily_cash_closings
           WHERE kiosk_id = ? AND closing_date = ?
           ORDER BY closed_at DESC
           LIMIT ?`
        )
        .all(cleanKioskId, targetDate, limit) as any[];
    } else {
      rows = this.db
        .prepare(
          `SELECT * FROM daily_cash_closings
           WHERE kiosk_id = ?
           ORDER BY closing_date DESC, closed_at DESC
           LIMIT ?`
        )
        .all(cleanKioskId, limit) as any[];
    }

    return rows.map((r) => this.mapRowToDailyCashClosing(r));
  }

  async recordDailyCashClosing(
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

    return this.runInTransaction(() => {
      const kiosk = this.db
        .prepare('SELECT id, commission_percentage FROM kiosks WHERE id = ? AND deleted_at IS NULL')
        .get(cleanKioskId) as { id: string; commission_percentage?: number } | undefined;
      if (!kiosk) {
        throw new Error('Quiosque não encontrado.');
      }
      const kioskCommissionPct = resolveKioskCommissionPercentage(kiosk.commission_percentage);

      const previousRow = this.db
        .prepare(
          `SELECT * FROM daily_cash_closings
           WHERE kiosk_id = ? AND closing_date = ?
           ORDER BY period_end DESC, closed_at DESC
           LIMIT 1`
        )
        .get(cleanKioskId, targetDate) as any;

      const allDayComandas = this.db
        .prepare(
          `SELECT day_sales_subtotal, day_tips_collected, pos_amount_received, closed_at
           FROM daily_closings
           WHERE kiosk_id = ? AND date = ? AND COALESCE(payment_status, 'pago') = 'pago'
           ORDER BY closed_at ASC`
        )
        .all(cleanKioskId, targetDate) as Array<{
        day_sales_subtotal: number;
        day_tips_collected: number;
        pos_amount_received: number | null;
        closed_at: number;
      }>;

      const previousClosing = previousRow ? this.mapRowToDailyCashClosing(previousRow) : null;
      const periodRows = previousClosing
        ? allDayComandas.filter((r) => Number(r.closed_at) > previousClosing.periodEnd)
        : allDayComandas;

      // Idempotência: se o dia já foi fechado e não houve novas vendas após o último período encerrado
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

      this.db
        .prepare(
          `INSERT INTO daily_cash_closings (
            id, kiosk_id, closing_date, period_start, period_end,
            sales_count, day_sales_subtotal, day_tips_collected, total_pos_received,
            commission_percentage, commission_due, status,
            closed_by_operator_id, closed_by_operator_name, closed_by_role, closed_by_device_id,
            notes, closed_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          closingId,
          cleanKioskId,
          targetDate,
          periodStart,
          periodEnd,
          totals.salesCount,
          totals.daySalesSubtotal,
          totals.dayTipsCollected,
          totals.totalPosReceived,
          totals.commissionPercentage,
          totals.commissionDue,
          'fechado',
          closedByOperatorId,
          closedByOperatorName,
          closedByRole,
          params.closedByDeviceId || null,
          trimmedNotes,
          now,
          now
        );

      this.recordAuditLog({
        kioskId: cleanKioskId,
        attendantId: closedByOperatorId,
        deviceId: params.closedByDeviceId || undefined,
        action: 'daily_cash_closing_recorded',
        performedById: closedByOperatorId,
        performedByRole: closedByRole,
        details: JSON.stringify({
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
      });

      const savedRow = this.db
        .prepare('SELECT * FROM daily_cash_closings WHERE id = ?')
        .get(closingId) as any;

      return {
        closing: this.mapRowToDailyCashClosing(savedRow),
        alreadyClosed: false,
      };
    });
  }

  /**
   * Solicitação de encerramento de comanda sem consumo pelo cliente
   * Valida obrigatoriamente se não existem pedidos válidos antes de aceitar
   */
  async requestZeroConsumptionClosing(params: RequestZeroConsumptionClosingParams): Promise<UmbrellaSession> {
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
      void this.recordAuditLog({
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

    return this.runInTransaction(() => {
      const umbrellaStmt = this.db.prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?');
      const umbrellaRow = umbrellaStmt.get(kioskId, umbrellaNumber) as any;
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

      // Validação de titularidade se aparelho foi enviado
      if (registeredDeviceId && umbrellaRow.registered_device_id && umbrellaRow.registered_device_id !== registeredDeviceId) {
        throw new Error('Acesso negado: a comanda pertence a outro aparelho/cliente.');
      }

      // Validação mandatória: verificar se existem pedidos válidos associados à sessão
      const validOrdersStmt = this.db.prepare(`
        SELECT COUNT(*) as count FROM orders
        WHERE kiosk_id = ? AND umbrella_number = ?
          AND status IN ('Aguardando Aceite', 'Aceite · Preparando', 'Pronto para entrega', 'Pronto para Entrega', 'Entregue no Guarda-Sol')
          AND status != 'Arquivado'
      `);
      const validOrdersRes = validOrdersStmt.get(kioskId, umbrellaNumber) as any;
      if (validOrdersRes && Number(validOrdersRes.count) > 0) {
        throw new Error('Não é possível encerrar sem consumo: existem pedidos ou consumo registrados nesta comanda. Solicite o fechamento normal da conta.');
      }

      // Se já houver solicitação de fechamento aceita/encerrada, bloqueia definitivamente (fora do catch para nunca engolir o erro)
      if (umbrellaRow.bill_closing) {
        let existing: any = null;
        try {
          existing = JSON.parse(umbrellaRow.bill_closing);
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

      const updateStmt = this.db.prepare(`
        UPDATE umbrellas 
        SET bill_closing = ?, updated_at = ?
        WHERE kiosk_id = ? AND umbrella_number = ?
      `);
      updateStmt.run(JSON.stringify(billClosing), now, kioskId, umbrellaNumber);

      this.recordAuditLog({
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

      const updatedRow = umbrellaStmt.get(kioskId, umbrellaNumber) as any;
      return this.mapRowToUmbrella(updatedRow);
    });
  }

  /**
   * Confirmação do encerramento sem consumo por atendente autorizado no quiosque
   * - Exige solicitação prévia e válida originada pelo cliente
   * - Finaliza a sessão e libera o guarda-sol (status = 'Livre')
   * - Total: R$ 0,00 (sem cobrança, sem maquininha, sem taxa 10%, sem comissão de 2%)
   * - Registra em zero_consumption_closings com todos os metadados exigidos
   * - Arquiva pedidos negados/cancelados residuais da sessão
   */
  async confirmZeroConsumptionClosing(params: ConfirmZeroConsumptionClosingParams): Promise<{ umbrella: UmbrellaSession; closingRecord: ZeroConsumptionClosingRecord }> {
    const { kioskId, umbrellaNumber, attendantId, attendantName, performedByRole, deviceId, clientIp, closingRequestId } = params;

    try {
      return this.runInTransaction(() => {
      const umbrellaStmt = this.db.prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?');
      const umbrellaRow = umbrellaStmt.get(kioskId, umbrellaNumber) as any;
      if (!umbrellaRow) {
        throw new Error('Guarda-sol não encontrado.');
      }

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

      // Validação concorrente e atômica: conferir se nenhum pedido válido foi feito entre a solicitação e a confirmação
      const validOrdersStmt = this.db.prepare(`
        SELECT COUNT(*) as count FROM orders
        WHERE kiosk_id = ? AND umbrella_number = ?
          AND status IN ('Aguardando Aceite', 'Aceite · Preparando', 'Pronto para entrega', 'Pronto para Entrega', 'Entregue no Guarda-Sol')
          AND status != 'Arquivado'
      `);
      const validOrdersRes = validOrdersStmt.get(kioskId, umbrellaNumber) as any;
      if (validOrdersRes && Number(validOrdersRes.count) > 0) {
        throw new Error('Não é possível confirmar encerramento sem consumo: foram registrados pedidos nesta comanda. Prossiga com o fechamento normal com pagamento.');
      }

      // Resolver nome do atendente
      let resolvedAttendantName = attendantName;
      if (!resolvedAttendantName && attendantId) {
        const attStmt = this.db.prepare('SELECT name FROM attendant_members WHERE kiosk_id = ? AND id = ?');
        const attRow = attStmt.get(kioskId, attendantId) as any;
        if (attRow?.name) {
          resolvedAttendantName = attRow.name;
        }
      }

      const now = Date.now();
      const phoneHash = umbrellaRow.phone_hash || this.computePhoneHash(umbrellaRow.customer_phone);
      const closingId = `zclose_${now}_${umbrellaNumber}`;
      const openedAt = umbrellaRow.created_at || now;

      const recordStmt = this.db.prepare(`
        INSERT INTO zero_consumption_closings (
          id, kiosk_id, umbrella_number, active_sale_id, customer_name,
          customer_phone, phone_hash, registered_device_id, opened_at,
          closed_at, confirmed_by_attendant_id, confirmed_by_attendant_name,
          confirmed_by_device_id, closure_reason, total_amount, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      recordStmt.run(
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
        resolvedAttendantName || 'Atendente',
        deviceId || null,
        'Encerrada sem consumo',
        0.0,
        now
      );

      this.recordAuditLog({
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
          confirmedByAttendantName: resolvedAttendantName || 'Atendente',
          reason: 'Encerrada sem consumo',
          totalAmount: 0,
        }),
      });

      // Libera o guarda-sol para Livre e limpa integralmente dados pessoais, sessão e provas (LGPD)
      const resetStmt = this.db.prepare(`
        UPDATE umbrellas 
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
            updated_at = ?
        WHERE kiosk_id = ? AND umbrella_number = ?
      `);
      resetStmt.run(now, kioskId, umbrellaNumber);

      // Arquiva pedidos cancelados/negados que restaram da sessão e invalida PINs residuais
      const archiveOrdersStmt = this.db.prepare(`
        UPDATE orders 
        SET status = 'Arquivado',
            delivery_pin_code = NULL,
            delivery_pin_hash = NULL,
            failed_delivery_pin_attempts = 0,
            delivery_pin_locked_until = 0
        WHERE kiosk_id = ? AND umbrella_number = ? AND status != 'Arquivado'
      `);
      archiveOrdersStmt.run(kioskId, umbrellaNumber);

      const clearPinStmt = this.db.prepare(`
        DELETE FROM delivery_pin_attempts 
        WHERE kiosk_id = ? AND umbrella_number = ?
      `);
      clearPinStmt.run(kioskId, umbrellaNumber);

      this.db.prepare(`
        UPDATE attendant_calls
        SET status = 'cancelado',
            cancelled_at = ?
        WHERE kiosk_id = ? AND umbrella_number = ? AND status IN ('pendente', 'aceito')
      `).run(now, kioskId, umbrellaNumber);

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
        confirmedByAttendantName: resolvedAttendantName || 'Atendente',
        confirmedByDeviceId: deviceId || null,
        closureReason: 'Encerrada sem consumo',
        totalAmount: 0.0,
        createdAt: now,
      };

      const freedRow = umbrellaStmt.get(kioskId, umbrellaNumber) as any;
      return { umbrella: this.mapRowToUmbrella(freedRow), closingRecord };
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

  /**
   * Consulta histórico de encerramento sem consumo
   */
  async getZeroConsumptionClosing(params: {
    kioskId: string;
    umbrellaNumber?: number;
    phoneHash?: string;
  }): Promise<ZeroConsumptionClosingRecord | null> {
    const { kioskId, umbrellaNumber, phoneHash } = params;

    let row: any = null;
    if (phoneHash) {
      if (umbrellaNumber) {
        const stmt = this.db.prepare(`
          SELECT * FROM zero_consumption_closings 
          WHERE kiosk_id = ? AND umbrella_number = ? AND phone_hash = ?
          ORDER BY closed_at DESC LIMIT 1
        `);
        row = stmt.get(kioskId, umbrellaNumber, phoneHash);
      } else {
        const stmt = this.db.prepare(`
          SELECT * FROM zero_consumption_closings 
          WHERE kiosk_id = ? AND phone_hash = ?
          ORDER BY closed_at DESC LIMIT 1
        `);
        row = stmt.get(kioskId, phoneHash);
      }
    } else if (umbrellaNumber) {
      const stmt = this.db.prepare(`
        SELECT * FROM zero_consumption_closings 
        WHERE kiosk_id = ? AND umbrella_number = ?
        ORDER BY closed_at DESC LIMIT 1
      `);
      row = stmt.get(kioskId, umbrellaNumber);
    }

    if (!row) return null;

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

  /**
   * Limpa pedidos de sessões passadas de um guarda-sol ao iniciar um novo check-in
   */
  async archivePastOrders(kioskId: string, umbrellaNumber: number): Promise<void> {
    this.runInTransaction(() => {
      this.db.prepare('DELETE FROM orders WHERE kiosk_id = ? AND umbrella_number = ?').run(kioskId, umbrellaNumber);
      this.db.prepare('DELETE FROM delivery_pin_attempts WHERE kiosk_id = ? AND umbrella_number = ?').run(kioskId, umbrellaNumber);
    });
  }

  /**
   * Consulta o extrato da conta encerrada mais recente (somente leitura para o cliente proprietário)
   * Exige autenticação e isolamento estrito: só retorna se o chamador comprovar titularidade via phoneHash, comandaToken ou deviceId
   */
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

  private loadPaymentEntriesByReceiptIds(receiptIds: string[]): Map<string, PosPaymentEntry[]> {
    const map = new Map<string, PosPaymentEntry[]>();
    if (!receiptIds.length) return map;
    const placeholders = receiptIds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT receipt_id, payment_method, amount
         FROM comanda_payment_entries
         WHERE receipt_id IN (${placeholders})
         ORDER BY entry_order ASC, created_at ASC`
      )
      .all(...receiptIds) as Array<{ receipt_id: string; payment_method: string; amount: number }>;
    for (const r of rows) {
      if (!isValidPosPaymentModality(r.payment_method)) continue;
      const list = map.get(String(r.receipt_id)) || [];
      list.push({ modality: r.payment_method, amount: Number(r.amount) });
      map.set(String(r.receipt_id), list);
    }
    return map;
  }

  private loadPaymentEntriesByClosingIds(closingIds: string[]): Map<string, PosPaymentEntry[]> {
    const map = new Map<string, PosPaymentEntry[]>();
    if (!closingIds.length) return map;
    const placeholders = closingIds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT daily_closing_id, payment_method, amount
         FROM comanda_payment_entries
         WHERE daily_closing_id IN (${placeholders})
         ORDER BY entry_order ASC, created_at ASC`
      )
      .all(...closingIds) as Array<{ daily_closing_id: string; payment_method: string; amount: number }>;
    for (const r of rows) {
      if (!r.daily_closing_id || !isValidPosPaymentModality(r.payment_method)) continue;
      const list = map.get(String(r.daily_closing_id)) || [];
      list.push({ modality: r.payment_method, amount: Number(r.amount) });
      map.set(String(r.daily_closing_id), list);
    }
    return map;
  }

  async getLatestClosedReceipt(params: {
    kioskId: string;
    umbrellaNumber?: number;
    phoneHash?: string;
    deviceId?: string;
    comandaToken?: string;
  }): Promise<ClosedComandaReceipt | null> {
    const { kioskId, umbrellaNumber, phoneHash, deviceId, comandaToken } = params;

    let row: any = null;
    if (phoneHash) {
      if (umbrellaNumber) {
        const stmt = this.db.prepare(`
          SELECT * FROM closed_comanda_receipts 
          WHERE kiosk_id = ? AND umbrella_number = ? AND phone_hash = ?
          ORDER BY finalized_at DESC LIMIT 1
        `);
        row = stmt.get(kioskId, umbrellaNumber, phoneHash);
      } else {
        const stmt = this.db.prepare(`
          SELECT * FROM closed_comanda_receipts 
          WHERE kiosk_id = ? AND phone_hash = ?
          ORDER BY finalized_at DESC LIMIT 1
        `);
        row = stmt.get(kioskId, phoneHash);
      }
    } else if (comandaToken) {
      const stmt = this.db.prepare(`
        SELECT * FROM closed_comanda_receipts 
        WHERE kiosk_id = ? AND comanda_token = ?
        ORDER BY finalized_at DESC LIMIT 1
      `);
      row = stmt.get(kioskId, comandaToken);
    } else if (deviceId && umbrellaNumber) {
      const stmt = this.db.prepare(`
        SELECT * FROM closed_comanda_receipts 
        WHERE kiosk_id = ? AND umbrella_number = ? AND registered_device_id = ?
        ORDER BY finalized_at DESC LIMIT 1
      `);
      row = stmt.get(kioskId, umbrellaNumber, deviceId);
    }

    if (!row) return null;

    let items: ClosedReceiptItem[] = [];
    try {
      items = JSON.parse(row.items_json);
    } catch {
      items = [];
    }

    const entriesMap = this.loadPaymentEntriesByReceiptIds([String(row.id)]);
    const paymentEntries = entriesMap.get(String(row.id)) ?? this.parsePaymentBreakdownJson(row.payment_breakdown_json);

    return {
      id: row.id,
      kioskId: row.kiosk_id,
      umbrellaNumber: row.umbrella_number,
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
      paymentMethod: row.payment_method || 'card_100',
      ...(paymentEntries ? { paymentEntries } : {}),
      posAmountReceived: row.pos_amount_received !== null ? Number(row.pos_amount_received) : undefined,
      posDifference: row.pos_difference !== null ? Number(row.pos_difference) : undefined,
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

  async saveClosedReceipt(receipt: Omit<ClosedComandaReceipt, 'createdAt'>): Promise<ClosedComandaReceipt> {
    const now = Date.now();
    const validEntries = Array.isArray(receipt.paymentEntries)
      ? receipt.paymentEntries.filter(
          (e) => e && isValidPosPaymentModality(e.modality) && typeof e.amount === 'number' && Number.isFinite(e.amount) && e.amount > 0
        )
      : [];
    const breakdownJson = validEntries.length > 0 ? JSON.stringify(validEntries) : null;

    const insert = this.db.prepare(`
      INSERT INTO closed_comanda_receipts (
        id, kiosk_id, umbrella_number, customer_name, customer_phone, phone_hash,
        registered_device_id, comanda_token, subtotal, tip_included, tip_amount,
        total_amount, people_count, amount_per_person, payment_method,
        payment_breakdown_json, pos_amount_received, pos_difference, closed_by_attendant_id,
        closed_by_attendant_name, closed_by_device_id, finalized_at,
        items_json, bill_closing_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run(
      receipt.id,
      receipt.kioskId,
      receipt.umbrellaNumber,
      receipt.customerName,
      receipt.customerPhone || null,
      receipt.phoneHash || null,
      receipt.registeredDeviceId || null,
      receipt.comandaToken || null,
      receipt.subtotal,
      receipt.tipIncluded ? 1 : 0,
      receipt.tipAmount,
      receipt.totalAmount,
      receipt.peopleCount,
      receipt.amountPerPerson,
      receipt.paymentMethod,
      breakdownJson,
      receipt.posAmountReceived ?? null,
      receipt.posDifference ?? null,
      receipt.closedByAttendantId || null,
      receipt.closedByAttendantName || null,
      null,
      receipt.finalizedAt,
      JSON.stringify(receipt.items),
      null,
      now
    );

    if (validEntries.length > 0) {
      const insertEntry = this.db.prepare(`
        INSERT INTO comanda_payment_entries (
          id, receipt_id, daily_closing_id, kiosk_id, umbrella_number,
          payment_method, amount, amount_cents, entry_order, created_at
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
      `);
      validEntries.forEach((entry, idx) => {
        insertEntry.run(
          `cpe_${now}_${receipt.umbrellaNumber}_${idx}_${crypto.randomUUID().slice(0, 8)}`,
          receipt.id,
          receipt.kioskId,
          receipt.umbrellaNumber,
          entry.modality,
          entry.amount,
          toCents(entry.amount),
          idx,
          now
        );
      });
    }

    return { ...receipt, ...(validEntries.length > 0 ? { paymentEntries: validEntries } : {}), createdAt: now };
  }


  // =========================================================================
  // GESTÃO DE ATENDENTES, SESSÕES POR DISPOSITIVO, ATRIBUIÇÕES E AUDITORIA
  // =========================================================================

  async recordAuditLog(params: {
    kioskId: string;
    attendantId?: string | null;
    action: string;
    performedById?: string;
    performedByRole?: string;
    deviceId?: string;
    clientIp?: string;
    details?: string;
  }): Promise<void> {
    try {
      const id = `audit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const now = Date.now();
      const stmt = this.db.prepare(`
        INSERT INTO attendant_audit_log (
          id, kiosk_id, attendant_id, operator_id, action,
          device_id, ip_address, details, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const sanitizedDetails = sanitizeAuditValue(params.details);
      stmt.run(
        id,
        params.kioskId,
        params.attendantId || null,
        params.performedById || null,
        params.action,
        params.deviceId || null,
        params.clientIp || null,
        sanitizedDetails,
        now
      );
    } catch {
      // Falhas em auditoria não interrompem o processo primário, mas devem ser evitadas
    }
  }

  async getAuditLogs(kioskId: string, limit = 100): Promise<any[]> {
    const stmt = this.db.prepare(`
      SELECT * FROM attendant_audit_log
      WHERE kiosk_id = ?
      ORDER BY timestamp DESC
      LIMIT ?
    `);
    return stmt.all(kioskId, limit);
  }

  async getAttendants(kioskId: string): Promise<AttendantMemberRecord[]> {
    const stmt = this.db.prepare(`
      SELECT id, kiosk_id, name, role, status, current_device_id,
             failed_pin_attempts, locked_until, must_change_pin, created_at, updated_at
      FROM attendant_members
      WHERE kiosk_id = ?
      ORDER BY name ASC
    `);
    const rows = stmt.all(kioskId) as any[];
    return rows.map((r) => ({
      id: r.id,
      kioskId: r.kiosk_id,
      name: r.name,
      role: r.role as any,
      status: r.status as any,
      currentDeviceId: r.current_device_id || undefined,
      failedPinAttempts: Number(r.failed_pin_attempts),
      lockedUntil: Number(r.locked_until),
      mustChangePin: Number(r.must_change_pin) === 1,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  async getAttendant(kioskId: string, attendantId: string): Promise<AttendantMemberRecord | null> {
    const stmt = this.db.prepare(`
      SELECT id, kiosk_id, name, role, status, current_device_id,
             failed_pin_attempts, locked_until, must_change_pin, created_at, updated_at
      FROM attendant_members
      WHERE kiosk_id = ? AND id = ?
    `);
    const r = stmt.get(kioskId, attendantId) as any;
    if (!r) return null;
    return {
      id: r.id,
      kioskId: r.kiosk_id,
      name: r.name,
      role: r.role as any,
      status: r.status as any,
      currentDeviceId: r.current_device_id || undefined,
      failedPinAttempts: Number(r.failed_pin_attempts),
      lockedUntil: Number(r.locked_until),
      mustChangePin: Number(r.must_change_pin) === 1,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  async createAttendant(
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
    const pinHash = hashPin(cleanPin);
    const now = Date.now();

    return this.runInTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO attendant_members (
          id, kiosk_id, name, pin_hash, role, status,
          failed_pin_attempts, locked_until, current_device_id,
          last_login_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'ativo', 0, 0, NULL, NULL, ?, ?)
      `);
      stmt.run(id, kioskId, cleanName, pinHash, params.role, now, now);

      this.recordAuditLog({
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
    });
  }

  async updateAttendantStatus(
    kioskId: string,
    attendantId: string,
    newStatus: 'ativo' | 'pausado' | 'desativado',
    performedByOperatorId: string,
    justification?: string
  ): Promise<AttendantMemberRecord> {
    return this.runInTransaction(() => {
      const getStmt = this.db.prepare('SELECT * FROM attendant_members WHERE kiosk_id = ? AND id = ?');
      const att = getStmt.get(kioskId, attendantId) as any;
      if (!att) {
        throw new Error('Atendente não encontrado.');
      }

      const now = Date.now();

      if (newStatus === 'desativado') {
        // Busca guarda-sóis atualmente sob titularidade deste atendente
        const findUmbrellas = this.db.prepare(
          'SELECT umbrella_number FROM umbrella_assignments WHERE kiosk_id = ? AND attendant_id = ?'
        );
        const assignedRows = findUmbrellas.all(kioskId, attendantId) as Array<{ umbrella_number: number }>;

        for (const row of assignedRows) {
          // Desatribuição atômica: attendant_id torna-se NULL (desatribuído oficial)
          const clearAssign = this.db.prepare(`
            UPDATE umbrella_assignments 
            SET attendant_id = NULL, assigned_device_id = NULL, transfer_status = 'nenhum',
                pending_target_attendant_id = NULL, pending_requested_by = NULL,
                pending_requested_at = NULL, updated_at = ?
            WHERE kiosk_id = ? AND umbrella_number = ?
          `);
          clearAssign.run(now, kioskId, row.umbrella_number);

          // Registra no histórico imutável
          const histId = `hist_${now}_${row.umbrella_number}`;
          const insertHist = this.db.prepare(`
            INSERT INTO umbrella_assignment_history (
              id, kiosk_id, umbrella_number, previous_attendant_id,
              previous_attendant_name, new_attendant_id, new_attendant_name,
              requested_by, confirmed_by, action_type, justification, timestamp
            ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, 'desatribuicao_por_desativacao', ?, ?)
          `);
          insertHist.run(
            histId,
            kioskId,
            row.umbrella_number,
            att.id,
            att.name,
            performedByOperatorId,
            performedByOperatorId,
            justification || 'Desatribuição automática por desativação do colaborador',
            now
          );
        }

        // Revoga sessões ativas do colaborador em todos os dispositivos
        const revokeSessions = this.db.prepare(`
          UPDATE attendant_device_sessions 
          SET revoked = 1, revoked_at = ?
          WHERE kiosk_id = ? AND attendant_id = ? AND revoked = 0
        `);
        revokeSessions.run(now, kioskId, attendantId);
      }

      const updateStmt = this.db.prepare(`
        UPDATE attendant_members
        SET status = ?, updated_at = ?
        WHERE kiosk_id = ? AND id = ?
      `);
      updateStmt.run(newStatus, now, kioskId, attendantId);

      this.recordAuditLog({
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

  async resetAttendantPin(
    kioskId: string,
    attendantId: string,
    newPin: string,
    performedByOperatorId: string
  ): Promise<boolean> {
    const cleanPin = (newPin || '').trim();
    if (!/^\d{4,6}$/.test(cleanPin)) {
      throw new Error('O novo PIN deve conter entre 4 e 6 dígitos numéricos.');
    }

    const pinHash = hashPin(cleanPin);
    const now = Date.now();

    return this.runInTransaction(() => {
      const stmt = this.db.prepare(`
        UPDATE attendant_members
        SET pin_hash = ?, failed_pin_attempts = 0, locked_until = 0, updated_at = ?
        WHERE kiosk_id = ? AND id = ?
      `);
      const res = stmt.run(pinHash, now, kioskId, attendantId);
      if (res.changes === 0) return false;

      // Revoga sessões ativas do colaborador
      const revokeStmt = this.db.prepare(`
        UPDATE attendant_device_sessions
        SET revoked = 1, revoked_at = ?
        WHERE kiosk_id = ? AND attendant_id = ? AND revoked = 0
      `);
      revokeStmt.run(now, kioskId, attendantId);

      this.recordAuditLog({
        kioskId,
        attendantId,
        action: 'pin_reset',
        performedById: performedByOperatorId,
        details: 'PIN redefinido pelo gestor/supervisor com revogação de sessões',
      });

      return true;
    });
  }

  async unlockAttendantAccount(
    kioskId: string,
    attendantId: string,
    performedByOperatorId: string
  ): Promise<boolean> {
    const now = Date.now();
    const stmt = this.db.prepare(`
      UPDATE attendant_members
      SET failed_pin_attempts = 0, locked_until = 0, updated_at = ?
      WHERE kiosk_id = ? AND id = ?
    `);
    const res = stmt.run(now, kioskId, attendantId);
    if (res.changes === 0) return false;

    await this.recordAuditLog({
      kioskId,
      attendantId,
      action: 'account_unlocked',
      performedById: performedByOperatorId,
      details: 'Conta desbloqueada manualmente pelo gestor',
    });

    return true;
  }

  async updateAttendant(
    kioskId: string,
    attendantId: string,
    updates: UpdateAttendantParams,
    performedByOperatorId: string
  ): Promise<AttendantMemberRecord> {
    return this.runInTransaction(() => {
      const getStmt = this.db.prepare('SELECT * FROM attendant_members WHERE kiosk_id = ? AND id = ?');
      const att = getStmt.get(kioskId, attendantId) as any;
      if (!att) {
        throw new Error('Colaborador não encontrado.');
      }

      const now = Date.now();
      const updatedName = updates.name !== undefined ? updates.name.trim() : att.name;
      const updatedRole = updates.role !== undefined ? updates.role : att.role;
      const updatedStatus = updates.status !== undefined ? updates.status : att.status;

      let pinHash = att.pin_hash;
      if (updates.pin && updates.pin.trim()) {
        const cleanPin = updates.pin.trim();
        if (!/^\d{4,6}$/.test(cleanPin)) {
          throw new Error('O PIN deve conter entre 4 e 6 dígitos numéricos.');
        }
        pinHash = hashPin(cleanPin);
      }

      const updateStmt = this.db.prepare(`
        UPDATE attendant_members
        SET name = ?, role = ?, status = ?, pin_hash = ?, updated_at = ?
        WHERE kiosk_id = ? AND id = ?
      `);
      updateStmt.run(updatedName, updatedRole, updatedStatus, pinHash, now, kioskId, attendantId);

      this.recordAuditLog({
        kioskId,
        attendantId,
        action: 'attendant_updated',
        performedById: performedByOperatorId,
        details: JSON.stringify({
          previous: { name: att.name, role: att.role, status: att.status },
          updated: { name: updatedName, role: updatedRole, status: updatedStatus },
        }),
      });

      return {
        id: att.id,
        kioskId: att.kiosk_id,
        name: updatedName,
        role: updatedRole,
        status: updatedStatus,
        failedPinAttempts: Number(att.failed_pin_attempts || 0),
        lockedUntil: Number(att.locked_until || 0),
        createdAt: Number(att.created_at),
        updatedAt: now,
      };
    });
  }

  async deleteAttendant(
    kioskId: string,
    attendantId: string,
    performedByOperatorId: string
  ): Promise<boolean> {
    return this.runInTransaction(() => {
      const getStmt = this.db.prepare('SELECT * FROM attendant_members WHERE kiosk_id = ? AND id = ?');
      const att = getStmt.get(kioskId, attendantId) as any;
      if (!att) {
        throw new Error('Colaborador não encontrado.');
      }

      const now = Date.now();

      // 1. Desatribui quaisquer guarda-sóis sob este atendente
      this.db.prepare(`
        UPDATE umbrella_assignments
        SET attendant_id = NULL, assigned_device_id = NULL, transfer_status = 'nenhum',
            pending_target_attendant_id = NULL, pending_requested_by = NULL,
            pending_requested_at = NULL, updated_at = ?
        WHERE kiosk_id = ? AND attendant_id = ?
      `).run(now, kioskId, attendantId);

      // 2. Revoga sessões ativas do colaborador
      this.db.prepare(`
        UPDATE attendant_device_sessions
        SET revoked = 1, revoked_at = ?
        WHERE kiosk_id = ? AND attendant_id = ? AND revoked = 0
      `).run(now, kioskId, attendantId);

      // 3. Remove registro de attendant_members
      const delStmt = this.db.prepare('DELETE FROM attendant_members WHERE kiosk_id = ? AND id = ?');
      const res = delStmt.run(kioskId, attendantId);

      this.recordAuditLog({
        kioskId,
        attendantId,
        action: 'attendant_deleted',
        performedById: performedByOperatorId,
        details: `Colaborador "${att.name}" (${att.role}) excluído com autorização do gerente`,
      });

      return res.changes > 0;
    });
  }

  async validateManagerPinAction(kioskId: string, pin: string): Promise<ManagerAuthValidationResult> {
    const cleanKioskId = kioskId.trim();
    const cleanPin = String(pin || '').trim();
    const now = Date.now();

    // 1. Verifica se o quiosque existe
    const kioskRow = this.db.prepare('SELECT id, name FROM kiosks WHERE id = ?').get(cleanKioskId) as any;
    if (!kioskRow) {
      return { success: false, errorMessage: `Quiosque "${cleanKioskId}" não encontrado.` };
    }

    // 2. Consulta estado de bloqueio persistido
    const lockoutStmt = this.db.prepare('SELECT * FROM manager_auth_lockout WHERE kiosk_id = ?');
    const lockout = lockoutStmt.get(cleanKioskId) as any;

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
      // Se já passaram os 5 minutos do bloqueio, reinicia o contador
      if (lockedUntil > 0 && lockedUntil <= now) {
        this.db.prepare(`
          UPDATE manager_auth_lockout 
          SET failed_attempts = 0, locked_until = 0, last_attempt_at = ?
          WHERE kiosk_id = ?
        `).run(now, cleanKioskId);
      }
    }

    if (!cleanPin) {
      return { success: false, errorMessage: 'PIN do gerente é obrigatório para confirmar esta operação.' };
    }

    // 3. Busca gerentes ou proprietários legítimos com status ativo
    const mgrsStmt = this.db.prepare(`
      SELECT * FROM attendant_members 
      WHERE kiosk_id = ? AND role IN ('proprietario', 'gerente') AND status = 'ativo'
    `);
    const managers = mgrsStmt.all(cleanKioskId) as any[];

    if (!managers || managers.length === 0) {
      return {
        success: false,
        errorMessage: 'Nenhum gerente ou proprietário ativo configurado para este quiosque.',
      };
    }

    // 4. Compara o PIN com o hash permanente armazenado usando scrypt (verifyPin)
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

      // Sucesso: ZERA a sequência de tentativas incorretas
      this.db.prepare(`
        INSERT INTO manager_auth_lockout (kiosk_id, failed_attempts, locked_until, last_attempt_at)
        VALUES (?, 0, 0, ?)
        ON CONFLICT(kiosk_id) DO UPDATE SET
          failed_attempts = 0,
          locked_until = 0,
          last_attempt_at = excluded.last_attempt_at
      `).run(cleanKioskId, now);

      await this.recordAuditLog({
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

    // PIN incorreto: incrementa contador de falhas
    // Recarrega lockout para pegar valor atualizado se tiver sido resetado
    const freshLockout = lockoutStmt.get(cleanKioskId) as any;
    const currentFailed = freshLockout ? Number(freshLockout.failed_attempts || 0) : 0;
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
      lockUntil = now + 5 * 60 * 1000; // 5 minutos = 300 segundos
      remainingSeconds = 300;
      errorMessage = 'PIN incorreto. Limite de tentativas excedido. Acesso bloqueado por 5 minutos.';
    }

    this.db.prepare(`
      INSERT INTO manager_auth_lockout (kiosk_id, failed_attempts, locked_until, last_attempt_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(kiosk_id) DO UPDATE SET
        failed_attempts = excluded.failed_attempts,
        locked_until = excluded.locked_until,
        last_attempt_at = excluded.last_attempt_at
    `).run(cleanKioskId, newFailed, lockUntil, now);

    await this.recordAuditLog({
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
  }

  async getManagerLockoutStatus(kioskId: string): Promise<{ locked: boolean; isLocked: boolean; lockedRemainingSeconds: number; failedAttempts: number }> {
    const cleanKioskId = kioskId.trim();
    const now = Date.now();
    const row = this.db.prepare('SELECT * FROM manager_auth_lockout WHERE kiosk_id = ?').get(cleanKioskId) as any;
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

    // Se já expirou o tempo de bloqueio
    if (lockedUntil > 0 && lockedUntil <= now) {
      this.db.prepare('UPDATE manager_auth_lockout SET failed_attempts = 0, locked_until = 0 WHERE kiosk_id = ?').run(cleanKioskId);
      return { locked: false, isLocked: false, lockedRemainingSeconds: 0, failedAttempts: 0 };
    }

    return {
      locked: false,
      isLocked: false,
      lockedRemainingSeconds: 0,
      failedAttempts: Number(row.failed_attempts || 0),
    };
  }

  async changeAttendantPin(params: ChangeAttendantPinParams): Promise<{ success: boolean; errorMessage?: string; locked?: boolean }> {
    const { kioskId, attendantId, currentPin, newPin, requestingAttendantId } = params;
    const cleanKioskId = (kioskId || '').trim();
    const cleanAttendantId = (attendantId || '').trim();
    const cleanCurrentPin = String(currentPin || '').trim();
    const cleanNewPin = String(newPin || '').trim();
    const now = Date.now();

    if (!cleanKioskId || !cleanAttendantId || !cleanCurrentPin || !cleanNewPin) {
      return { success: false, errorMessage: 'Parâmetros obrigatórios ausentes para alteração de PIN.' };
    }

    if (!requestingAttendantId || requestingAttendantId.trim() !== cleanAttendantId) {
      return { success: false, errorMessage: 'Acesso negado: não é permitido alterar o PIN de outro atendente.' };
    }

    const stmt = this.db.prepare('SELECT * FROM attendant_members WHERE kiosk_id = ? AND id = ?');
    const attendant = stmt.get(cleanKioskId, cleanAttendantId) as any;
    if (!attendant) {
      return { success: false, errorMessage: 'Atendente não encontrado para este quiosque.' };
    }

    // 1. Checa se o atendente está em período de bloqueio temporário ativo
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

    // 2. Valida o PIN atual do atendente
    const isPinValid = attendant.pin_hash && verifyPin(cleanCurrentPin, attendant.pin_hash);
    if (!isPinValid) {
      const currentFailed =
        lockedUntil > 0 && lockedUntil <= now
          ? 0
          : Number(attendant.failed_pin_attempts || 0);
      const newFailed = currentFailed + 1;
      const isLockedNow = newFailed >= 3;
      const newLockUntil = isLockedNow ? now + 5 * 60 * 1000 : 0; // 5 minutos de bloqueio

      this.db.prepare(`
        UPDATE attendant_members 
        SET failed_pin_attempts = ?, locked_until = ?, updated_at = ?
        WHERE kiosk_id = ? AND id = ?
      `).run(newFailed, newLockUntil, now, cleanKioskId, cleanAttendantId);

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

    // 3. Valida formato e obrigatoriedade de PIN distinto
    if (!/^\d{4,6}$/.test(cleanNewPin)) {
      return { success: false, errorMessage: 'O novo PIN deve conter entre 4 e 6 dígitos numéricos.' };
    }

    if (cleanCurrentPin === cleanNewPin) {
      return { success: false, errorMessage: 'O novo PIN não pode ser idêntico ao PIN atual/inicial.' };
    }

    // 4. Atualização segura no banco: zera contadores de falhas e redefine must_change_pin = 0
    const newPinHash = hashPin(cleanNewPin);
    this.db.prepare(`
      UPDATE attendant_members 
      SET pin_hash = ?, must_change_pin = 0, failed_pin_attempts = 0, locked_until = 0, updated_at = ?
      WHERE kiosk_id = ? AND id = ?
    `).run(newPinHash, now, cleanKioskId, cleanAttendantId);

    await this.recordAuditLog({
      kioskId: cleanKioskId,
      attendantId: cleanAttendantId,
      action: 'attendant_pin_changed',
      performedById: cleanAttendantId,
      performedByRole: attendant.role,
      details: 'PIN do atendente alterado com sucesso com confirmação de segurança',
    });

    return { success: true };
  }

  async checkPreRegisterRateLimit(ip: string): Promise<boolean> {
    const cleanIp = (ip || '127.0.0.1').trim();
    const now = Date.now();
    const windowMs = 60 * 60 * 1000; // 1 hora
    const cutoff = now - windowMs;

    return this.runInTransaction(() => {
      // 1. Limpeza estrita de registros de solicitações antigas (> 1 hora)
      this.db.prepare('DELETE FROM pre_register_rate_limits WHERE requested_at < ?').run(cutoff);

      // 2. Consulta quantidade de solicitações do IP na última hora
      const countStmt = this.db.prepare(`
        SELECT COUNT(*) as count FROM pre_register_rate_limits
        WHERE ip = ? AND requested_at >= ?
      `);
      const row = countStmt.get(cleanIp, cutoff) as { count: number } | undefined;
      const count = Number(row?.count || 0);

      // 3. Se atingiu o limite de 5 requisições por hora -> bloqueia (retorna true)
      if (count >= 5) {
        return true;
      }

      // 4. Caso contrário, registra a solicitação no SQLite e permite (retorna false)
      this.db.prepare('INSERT INTO pre_register_rate_limits (ip, requested_at) VALUES (?, ?)').run(cleanIp, now);
      return false;
    });
  }

  async authenticateAttendantPin(params: {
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

    // 1. Rate Limiting por Dispositivo/IP (Defesa em Profundidade contra Força Bruta)
    const throttleStmt = this.db.prepare('SELECT * FROM device_pin_throttling WHERE composite_key = ?');
    const throttleRow = throttleStmt.get(compositeKey) as any;
    if (throttleRow && Number(throttleRow.locked_until) > now) {
      return {
        success: false,
        locked: true,
        reason: 'Dispositivo bloqueado temporariamente por tentativas repetidas. Aguarde 15 minutos.',
      };
    }

    // 2. Busca Atendente
    const attStmt = this.db.prepare('SELECT * FROM attendant_members WHERE kiosk_id = ? AND id = ?');
    const att = attStmt.get(params.kioskId, params.attendantId) as any;

    // Evento com atendente não encontrado (registrado em auditoria conforme exigência técnica)
    if (!att) {
      const throttleExpired =
        throttleRow && Number(throttleRow.locked_until || 0) > 0 && Number(throttleRow.locked_until || 0) <= now;
      const curFailed = throttleRow && !throttleExpired ? Number(throttleRow.failed_attempts) + 1 : 1;
      const lockUntil = curFailed >= 10 ? now + 15 * 60 * 1000 : 0;
      const upsertThrottle = this.db.prepare(`
        INSERT INTO device_pin_throttling (composite_key, failed_attempts, locked_until, last_attempt_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(composite_key) DO UPDATE SET
          failed_attempts = excluded.failed_attempts,
          locked_until = excluded.locked_until,
          last_attempt_at = excluded.last_attempt_at
      `);
      upsertThrottle.run(compositeKey, curFailed, lockUntil, now);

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

    // 3. Verifica Status Operacional do atendente e do quiosque
    if (att.status !== 'ativo') {
      await this.recordAuditLog({
        kioskId: params.kioskId,
        attendantId: att.id,
        action: 'pin_login_rejected_inactive',
        deviceId: params.deviceId,
        clientIp: params.clientIp,
        details: `Tentativa de login de atendente com status "${att.status}"`,
      });
      return {
        success: false,
        reason: `Atendente com status "${att.status}". Acesso restrito ao atendimento.`,
      };
    }

    const kioskPinRow = this.db
      .prepare('SELECT status, billing_status FROM kiosks WHERE id = ?')
      .get(params.kioskId) as { status?: string; billing_status?: string } | undefined;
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

    // 4. Verifica Bloqueio de Conta por Tentativas Consecutivas
    if (Number(att.locked_until) > now) {
      return {
        success: false,
        locked: true,
        reason: 'Conta bloqueada temporariamente após 5 tentativas incorretas. Solicite o desbloqueio ao gestor.',
      };
    }

    // 5. Verificação Criptográfica do PIN com scrypt e timingSafeEqual
    const pinMatch = verifyPin(params.pin, att.pin_hash);

    if (!pinMatch) {
      const attExpired =
        Number(att.locked_until || 0) > 0 && Number(att.locked_until || 0) <= now;
      const baseAttempts = attExpired ? 0 : Number(att.failed_pin_attempts || 0);
      const newAttempts = baseAttempts + 1;
      const isLockedNow = newAttempts >= 5;
      const lockUntil = isLockedNow ? now + 15 * 60 * 1000 : 0;

      const updateAtt = this.db.prepare(`
        UPDATE attendant_members
        SET failed_pin_attempts = ?, locked_until = ?, updated_at = ?
        WHERE kiosk_id = ? AND id = ?
      `);
      updateAtt.run(newAttempts, lockUntil, now, params.kioskId, att.id);

      // Throttling de dispositivo
      const throttleExpired =
        throttleRow && Number(throttleRow.locked_until || 0) > 0 && Number(throttleRow.locked_until || 0) <= now;
      const curFailed = throttleRow && !throttleExpired ? Number(throttleRow.failed_attempts) + 1 : 1;
      const devLockUntil = curFailed >= 10 ? now + 15 * 60 * 1000 : 0;
      const upsertThrottle = this.db.prepare(`
        INSERT INTO device_pin_throttling (composite_key, failed_attempts, locked_until, last_attempt_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(composite_key) DO UPDATE SET
          failed_attempts = excluded.failed_attempts,
          locked_until = excluded.locked_until,
          last_attempt_at = excluded.last_attempt_at
      `);
      upsertThrottle.run(compositeKey, curFailed, devLockUntil, now);

      await this.recordAuditLog({
        kioskId: params.kioskId,
        attendantId: att.id,
        action: isLockedNow ? 'account_locked_pin_attempts' : 'pin_login_failed',
        deviceId: params.deviceId,
        clientIp: params.clientIp,
        details: `Tentativa com PIN inválido (${newAttempts}/5)`,
      });

      return {
        success: false,
        locked: isLockedNow,
        reason: isLockedNow
          ? 'Conta bloqueada após 5 tentativas de PIN incorretas. Procure o gestor.'
          : 'PIN incorreto.',
      };
    }

    // 6. Sucesso na Autenticação
    return this.runInTransaction(() => {
      // Zera tentativas da conta
      const resetStmt = this.db.prepare(`
        UPDATE attendant_members
        SET failed_pin_attempts = 0, locked_until = 0, current_device_id = ?,
            last_login_at = ?, updated_at = ?
        WHERE kiosk_id = ? AND id = ?
      `);
      resetStmt.run(params.deviceId, now, now, params.kioskId, att.id);

      // Limpa rate limiter do dispositivo
      const clearThrottle = this.db.prepare('DELETE FROM device_pin_throttling WHERE composite_key = ?');
      clearThrottle.run(compositeKey);

      // REVOGAÇÃO REAL EM APARELHOS COMPARTILHADOS:
      // Ao autenticar um novo atendente neste dispositivo físico, revoga imediatamente
      // qualquer sessão ativa anterior deste aparelho no backend.
      const revokePriorStmt = this.db.prepare(`
        UPDATE attendant_device_sessions
        SET revoked = 1, revoked_at = ?
        WHERE kiosk_id = ? AND device_id = ? AND revoked = 0
      `);
      revokePriorStmt.run(now, params.kioskId, params.deviceId);

      // Emite nova sessão oficial vinculada ao dispositivo
      const sessionId = `sess_${Date.now()}_${crypto.randomBytes(16).toString('hex')}`;
      const insertSession = this.db.prepare(`
        INSERT INTO attendant_device_sessions (
          session_id, kiosk_id, attendant_id, device_id,
          created_at, last_active_at, revoked, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL)
      `);
      insertSession.run(sessionId, params.kioskId, att.id, params.deviceId, now, now);

      this.recordAuditLog({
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

  async authenticateKioskPin(params: {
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

    const throttleRow = this.db
      .prepare('SELECT * FROM device_pin_throttling WHERE composite_key = ?')
      .get(compositeKey) as any;

    if (throttleRow && Number(throttleRow.locked_until) > now) {
      return {
        success: false,
        locked: true,
        reason: 'Dispositivo bloqueado temporariamente por tentativas repetidas. Aguarde 15 minutos.',
      };
    }

    const attendants = this.db
      .prepare('SELECT * FROM attendant_members WHERE kiosk_id = ? ORDER BY created_at ASC')
      .all(params.kioskId) as any[];

    if (!attendants || attendants.length === 0) {
      return {
        success: false,
        reason: 'Nenhum operador ou atendente cadastrado para este quiosque.',
      };
    }

    let activeMatch: any = null;
    let inactiveMatch: any = null;

    for (const att of attendants) {
      if (verifyPin(params.pin, att.pin_hash)) {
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

      this.db.prepare(`
        INSERT INTO device_pin_throttling (composite_key, failed_attempts, locked_until, last_attempt_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(composite_key) DO UPDATE SET
          failed_attempts = excluded.failed_attempts,
          locked_until = excluded.locked_until,
          last_attempt_at = excluded.last_attempt_at
      `).run(compositeKey, curFailed, devLockUntil, now);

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

    const kioskPinRow = this.db
      .prepare('SELECT status, billing_status FROM kiosks WHERE id = ?')
      .get(params.kioskId) as { status?: string; billing_status?: string } | undefined;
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

    return this.runInTransaction(() => {
      this.db.prepare(`
        UPDATE attendant_members
        SET failed_pin_attempts = 0, locked_until = 0, current_device_id = ?,
            last_login_at = ?, updated_at = ?
        WHERE kiosk_id = ? AND id = ?
      `).run(params.deviceId, now, now, params.kioskId, activeMatch.id);

      this.db.prepare('DELETE FROM device_pin_throttling WHERE composite_key = ?').run(compositeKey);

      this.db.prepare(`
        UPDATE attendant_device_sessions
        SET revoked = 1, revoked_at = ?
        WHERE kiosk_id = ? AND device_id = ? AND revoked = 0
      `).run(now, params.kioskId, params.deviceId);

      const sessionId = `sess_${Date.now()}_${crypto.randomBytes(16).toString('hex')}`;
      this.db.prepare(`
        INSERT INTO attendant_device_sessions (
          session_id, kiosk_id, attendant_id, device_id,
          created_at, last_active_at, revoked, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL)
      `).run(sessionId, params.kioskId, activeMatch.id, params.deviceId, now, now);

      this.recordAuditLog({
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

  async isDeviceSessionActive(sessionId: string): Promise<boolean> {
    if (!sessionId) return false;
    const stmt = this.db.prepare(`
      SELECT s.revoked, m.status
      FROM attendant_device_sessions s
      JOIN attendant_members m ON s.kiosk_id = m.kiosk_id AND s.attendant_id = m.id
      WHERE s.session_id = ?
    `);
    const row = stmt.get(sessionId) as { revoked: number; status: string } | undefined;
    if (!row) return false;
    return Number(row.revoked) === 0 && row.status === 'ativo';
  }

  async revokeDeviceSession(sessionId: string, performedByOperatorId?: string): Promise<boolean> {
    if (!sessionId) return false;
    const now = Date.now();
    const stmt = this.db.prepare(`
      UPDATE attendant_device_sessions
      SET revoked = 1, revoked_at = ?
      WHERE session_id = ? AND revoked = 0
    `);
    const res = stmt.run(now, sessionId);
    if (res.changes > 0) {
      const getStmt = this.db.prepare('SELECT kiosk_id, attendant_id, device_id FROM attendant_device_sessions WHERE session_id = ?');
      const sess = getStmt.get(sessionId) as any;
      if (sess) {
        await this.recordAuditLog({
          kioskId: sess.kiosk_id,
          attendantId: sess.attendant_id,
          action: 'session_revoked',
          performedById: performedByOperatorId || sess.attendant_id,
          deviceId: sess.device_id,
          details: 'Sessão encerrada / logout executado',
        });
      }
      return true;
    }
    return false;
  }

  async getUmbrellaAssignments(kioskId: string): Promise<Record<number, UmbrellaAssignmentRecord>> {
    const stmt = this.db.prepare(`
      SELECT 
        a.*,
        m.name as attendant_name,
        target_m.name as pending_target_attendant_name
      FROM umbrella_assignments a
      LEFT JOIN attendant_members m 
        ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
      LEFT JOIN attendant_members target_m 
        ON a.kiosk_id = target_m.kiosk_id AND a.pending_target_attendant_id = target_m.id
      WHERE a.kiosk_id = ?
    `);
    const rows = stmt.all(kioskId) as any[];
    const result: Record<number, UmbrellaAssignmentRecord> = {};
    for (const r of rows) {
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

  async assignUmbrellaAtomic(params: {
    kioskId: string;
    umbrellaNumber: number;
    newAttendantId: string | null;
    performedByOperatorId: string;
    performedByName: string;
    justification?: string;
  }): Promise<void> {
    return this.runInTransaction(() => {
      const now = Date.now();
      const currentStmt = this.db.prepare(`
        SELECT a.attendant_id, m.name as attendant_name
        FROM umbrella_assignments a
        LEFT JOIN attendant_members m ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
        WHERE a.kiosk_id = ? AND a.umbrella_number = ?
      `);
      const current = currentStmt.get(params.kioskId, params.umbrellaNumber) as any;
      const prevId = current ? current.attendant_id : null;
      const prevName = current ? current.attendant_name : null;

      let newAttName: string | null = null;
      if (params.newAttendantId) {
        const attStmt = this.db.prepare('SELECT name, status FROM attendant_members WHERE kiosk_id = ? AND id = ?');
        const attRow = attStmt.get(params.kioskId, params.newAttendantId) as any;
        if (!attRow) throw new Error('Atendente não encontrado.');
        if (attRow.status !== 'ativo') throw new Error('Não é possível atribuir a um atendente inativo ou pausado.');
        newAttName = attRow.name;
      }

      const upsertStmt = this.db.prepare(`
        INSERT INTO umbrella_assignments (
          kiosk_id, umbrella_number, attendant_id, assigned_device_id,
          assigned_by_operator_id, assigned_at, transfer_status,
          pending_target_attendant_id, pending_requested_by, pending_requested_at,
          updated_at
        ) VALUES (?, ?, ?, NULL, ?, ?, 'nenhum', NULL, NULL, NULL, ?)
        ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET
          attendant_id = excluded.attendant_id,
          assigned_by_operator_id = excluded.assigned_by_operator_id,
          assigned_at = excluded.assigned_at,
          transfer_status = 'nenhum',
          pending_target_attendant_id = NULL,
          pending_requested_by = NULL,
          pending_requested_at = NULL,
          updated_at = excluded.updated_at
      `);
      upsertStmt.run(params.kioskId, params.umbrellaNumber, params.newAttendantId, params.performedByOperatorId, now, now);

      const histId = `hist_${now}_${params.umbrellaNumber}`;
      const insertHist = this.db.prepare(`
        INSERT INTO umbrella_assignment_history (
          id, kiosk_id, umbrella_number, previous_attendant_id,
          previous_attendant_name, new_attendant_id, new_attendant_name,
          requested_by, confirmed_by, action_type, justification, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insertHist.run(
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
        now
      );

      this.recordAuditLog({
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

  async requestUmbrellaTransferAtomic(params: {
    kioskId: string;
    umbrellaNumber: number;
    targetAttendantId: string;
    requestedByOperatorId: string;
    requestedByName: string;
  }): Promise<void> {
    return this.runInTransaction(() => {
      const currentStmt = this.db.prepare(`
        SELECT a.attendant_id, m.name as attendant_name
        FROM umbrella_assignments a
        LEFT JOIN attendant_members m ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
        WHERE a.kiosk_id = ? AND a.umbrella_number = ?
      `);
      const current = currentStmt.get(params.kioskId, params.umbrellaNumber) as any;
      if (!current || !current.attendant_id) {
        throw new Error('Este guarda-sol não possui atendente responsável para transferir.');
      }

      if (current.attendant_id === params.targetAttendantId) {
        throw new Error('O guarda-sol já está atribuído a este atendente.');
      }

      const targetStmt = this.db.prepare('SELECT name, status FROM attendant_members WHERE kiosk_id = ? AND id = ?');
      const target = targetStmt.get(params.kioskId, params.targetAttendantId) as any;
      if (!target || target.status !== 'ativo') {
        throw new Error('Atendente destinatário inválido ou inativo.');
      }

      const now = Date.now();
      const updateStmt = this.db.prepare(`
        UPDATE umbrella_assignments
        SET transfer_status = 'solicitado',
            pending_target_attendant_id = ?,
            pending_requested_by = ?,
            pending_requested_at = ?,
            updated_at = ?
        WHERE kiosk_id = ? AND umbrella_number = ?
      `);
      updateStmt.run(params.targetAttendantId, params.requestedByOperatorId, now, now, params.kioskId, params.umbrellaNumber);

      const histId = `hist_${now}_${params.umbrellaNumber}`;
      const insertHist = this.db.prepare(`
        INSERT INTO umbrella_assignment_history (
          id, kiosk_id, umbrella_number, previous_attendant_id,
          previous_attendant_name, new_attendant_id, new_attendant_name,
          requested_by, confirmed_by, action_type, justification, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'transferencia_solicitada', NULL, ?)
      `);
      insertHist.run(
        histId,
        params.kioskId,
        params.umbrellaNumber,
        current.attendant_id,
        current.attendant_name,
        params.targetAttendantId,
        target.name,
        params.requestedByName,
        now
      );

      this.recordAuditLog({
        kioskId: params.kioskId,
        attendantId: params.targetAttendantId,
        action: 'umbrella_transfer_requested',
        performedById: params.requestedByOperatorId,
        details: JSON.stringify({
          umbrellaNumber: params.umbrellaNumber,
          fromAttendantId: current.attendant_id,
          toAttendantId: params.targetAttendantId,
        }),
      });
    });
  }

  async confirmUmbrellaTransferAtomic(params: {
    kioskId: string;
    umbrellaNumber: number;
    accepted: boolean;
    confirmedByOperatorId: string;
    confirmedByName: string;
  }): Promise<void> {
    return this.runInTransaction(() => {
      const currentStmt = this.db.prepare(`
        SELECT a.*, m.name as current_name, t.name as target_name
        FROM umbrella_assignments a
        LEFT JOIN attendant_members m ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
        LEFT JOIN attendant_members t ON a.kiosk_id = t.kiosk_id AND a.pending_target_attendant_id = t.id
        WHERE a.kiosk_id = ? AND a.umbrella_number = ?
      `);
      const row = currentStmt.get(params.kioskId, params.umbrellaNumber) as any;
      if (!row || row.transfer_status !== 'solicitado' || !row.pending_target_attendant_id) {
        throw new Error('Não há transferência pendente para este guarda-sol.');
      }

      const now = Date.now();
      const histId = `hist_${now}_${params.umbrellaNumber}`;
      const insertHist = this.db.prepare(`
        INSERT INTO umbrella_assignment_history (
          id, kiosk_id, umbrella_number, previous_attendant_id,
          previous_attendant_name, new_attendant_id, new_attendant_name,
          requested_by, confirmed_by, action_type, justification, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      if (params.accepted) {
        // Confirmação: passa a responsabilidade para o atendente alvo
        const updateStmt = this.db.prepare(`
          UPDATE umbrella_assignments
          SET attendant_id = pending_target_attendant_id,
              assigned_at = ?,
              transfer_status = 'nenhum',
              pending_target_attendant_id = NULL,
              pending_requested_by = NULL,
              pending_requested_at = NULL,
              updated_at = ?
          WHERE kiosk_id = ? AND umbrella_number = ?
        `);
        updateStmt.run(now, now, params.kioskId, params.umbrellaNumber);

        insertHist.run(
          histId,
          params.kioskId,
          params.umbrellaNumber,
          row.attendant_id,
          row.current_name,
          row.pending_target_attendant_id,
          row.target_name,
          row.pending_requested_by || 'Operador',
          params.confirmedByName,
          'transferencia_confirmada',
          'Transferência aceita pelo atendente destinatário',
          now
        );

        this.recordAuditLog({
          kioskId: params.kioskId,
          attendantId: row.pending_target_attendant_id,
          action: 'umbrella_transfer_confirmed',
          performedById: params.confirmedByOperatorId,
          details: JSON.stringify({ umbrellaNumber: params.umbrellaNumber, accepted: true }),
        });
      } else {
        // Recusa: cancela a solicitação mantendo o atendente atual
        const cancelStmt = this.db.prepare(`
          UPDATE umbrella_assignments
          SET transfer_status = 'nenhum',
              pending_target_attendant_id = NULL,
              pending_requested_by = NULL,
              pending_requested_at = NULL,
              updated_at = ?
          WHERE kiosk_id = ? AND umbrella_number = ?
        `);
        cancelStmt.run(now, params.kioskId, params.umbrellaNumber);

        insertHist.run(
          histId,
          params.kioskId,
          params.umbrellaNumber,
          row.attendant_id,
          row.current_name,
          row.pending_target_attendant_id,
          row.target_name,
          row.pending_requested_by || 'Operador',
          params.confirmedByName,
          'transferencia_recusada',
          'Transferência recusada pelo atendente destinatário',
          now
        );

        this.recordAuditLog({
          kioskId: params.kioskId,
          attendantId: row.pending_target_attendant_id,
          action: 'umbrella_transfer_rejected',
          performedById: params.confirmedByOperatorId,
          details: JSON.stringify({ umbrellaNumber: params.umbrellaNumber, accepted: false }),
        });
      }
    });
  }

  async directUmbrellaTransferAtomic(params: {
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

    return this.runInTransaction(() => {
      const currentStmt = this.db.prepare(`
        SELECT a.attendant_id, m.name as current_name
        FROM umbrella_assignments a
        LEFT JOIN attendant_members m ON a.kiosk_id = m.kiosk_id AND a.attendant_id = m.id
        WHERE a.kiosk_id = ? AND a.umbrella_number = ?
      `);
      const current = currentStmt.get(params.kioskId, params.umbrellaNumber) as any;

      const targetStmt = this.db.prepare('SELECT name, status FROM attendant_members WHERE kiosk_id = ? AND id = ?');
      const target = targetStmt.get(params.kioskId, params.newAttendantId) as any;
      if (!target || target.status !== 'ativo') {
        throw new Error('Atendente destinatário inválido ou inativo.');
      }

      const now = Date.now();
      const upsertStmt = this.db.prepare(`
        INSERT INTO umbrella_assignments (
          kiosk_id, umbrella_number, attendant_id, assigned_device_id,
          assigned_by_operator_id, assigned_at, transfer_status,
          pending_target_attendant_id, pending_requested_by, pending_requested_at,
          updated_at
        ) VALUES (?, ?, ?, NULL, ?, ?, 'nenhum', NULL, NULL, NULL, ?)
        ON CONFLICT(kiosk_id, umbrella_number) DO UPDATE SET
          attendant_id = excluded.attendant_id,
          assigned_by_operator_id = excluded.assigned_by_operator_id,
          assigned_at = excluded.assigned_at,
          transfer_status = 'nenhum',
          pending_target_attendant_id = NULL,
          pending_requested_by = NULL,
          pending_requested_at = NULL,
          updated_at = excluded.updated_at
      `);
      upsertStmt.run(params.kioskId, params.umbrellaNumber, params.newAttendantId, params.performedByOperatorId, now, now);

      const histId = `hist_${now}_${params.umbrellaNumber}`;
      const insertHist = this.db.prepare(`
        INSERT INTO umbrella_assignment_history (
          id, kiosk_id, umbrella_number, previous_attendant_id,
          previous_attendant_name, new_attendant_id, new_attendant_name,
          requested_by, confirmed_by, action_type, justification, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'transferencia_direta_gerencial', ?, ?)
      `);
      insertHist.run(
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
        now
      );

      this.recordAuditLog({
        kioskId: params.kioskId,
        attendantId: params.newAttendantId,
        action: 'umbrella_direct_transfer',
        performedById: params.performedByOperatorId,
        details: JSON.stringify({
          umbrellaNumber: params.umbrellaNumber,
          previousAttendantId: current ? current.attendant_id : null,
          newAttendantId: params.newAttendantId,
          justification: cleanJust,
        }),
      });
    });
  }

  async getUmbrellaAssignmentHistory(kioskId: string, umbrellaNumber?: number): Promise<any[]> {
    if (umbrellaNumber !== undefined && umbrellaNumber > 0) {
      const stmt = this.db.prepare(`
        SELECT * FROM umbrella_assignment_history
        WHERE kiosk_id = ? AND umbrella_number = ?
        ORDER BY timestamp DESC
      `);
      return stmt.all(kioskId, umbrellaNumber);
    }
    const stmt = this.db.prepare(`
      SELECT * FROM umbrella_assignment_history
      WHERE kiosk_id = ?
      ORDER BY timestamp DESC
      LIMIT 200
    `);
    return stmt.all(kioskId);
  }

  private mapRowToAuthorizedDevice(row: any): AuthorizedDeviceRecord {
    return {
      id: row.id,
      kioskId: row.kiosk_id,
      deviceId: row.device_id,
      deviceLabel: row.device_label,
      attendantId: row.attendant_id || null,
      attendantName: row.attendant_name,
      isManagerDevice: Boolean(row.is_manager_device === 1 || row.is_manager_device === true),
      status: row.status as 'ativo' | 'desativado',
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      lastUsedAt: row.last_used_at ? Number(row.last_used_at) : null,
      createdByOperatorId: row.created_by_operator_id,
    };
  }

  // --- GESTÃO DE DISPOSITIVOS AUTORIZADOS E APARELHO PRINCIPAL ---

  async getAuthorizedDevices(kioskId: string): Promise<AuthorizedDeviceRecord[]> {
    const stmt = this.db.prepare(`
      SELECT * FROM kiosk_authorized_devices
      WHERE kiosk_id = ?
      ORDER BY is_manager_device DESC, created_at ASC
    `);
    const rows = stmt.all(kioskId) as any[];
    return rows.map((r) => this.mapRowToAuthorizedDevice(r));
  }

  async getAuthorizedDevice(kioskId: string, deviceId: string): Promise<AuthorizedDeviceRecord | null> {
    const stmt = this.db.prepare(`
      SELECT * FROM kiosk_authorized_devices
      WHERE kiosk_id = ? AND device_id = ?
    `);
    const row = stmt.get(kioskId, deviceId) as any;
    return row ? this.mapRowToAuthorizedDevice(row) : null;
  }

  async isDeviceAuthorized(kioskId: string, deviceId: string): Promise<boolean> {
    const stmt = this.db.prepare(`
      SELECT status FROM kiosk_authorized_devices
      WHERE kiosk_id = ? AND device_id = ?
    `);
    const row = stmt.get(kioskId, deviceId) as { status: string } | undefined;
    if (!row || row.status !== 'ativo') return false;

    try {
      this.db.prepare(`
        UPDATE kiosk_authorized_devices
        SET last_used_at = ?
        WHERE kiosk_id = ? AND device_id = ?
      `).run(Date.now(), kioskId, deviceId);
    } catch {
      // ignore
    }

    return true;
  }

  async registerAuthorizedDeviceAtomic(params: RegisterDeviceParams): Promise<AuthorizedDeviceRecord> {
    const cleanDeviceId = String(params.deviceId || '').trim();
    const cleanLabel = String(params.deviceLabel || '').trim();
    const cleanAttendantName = String(params.attendantName || '').trim();

    if (!cleanDeviceId) {
      throw new Error('Identificador exclusivo do dispositivo (deviceId) é obrigatório.');
    }
    if (!cleanLabel) {
      throw new Error('Identificação amigável do aparelho é obrigatória.');
    }
    if (!cleanAttendantName) {
      throw new Error('Nome do atendente ou identificação do titular é obrigatório.');
    }

    return this.runInTransaction(() => {
      const now = Date.now();
      const isManager = Boolean(params.isManagerDevice);

      // Se for definido como aparelho principal, remove o status de aparelho principal anterior deste quiosque
      if (isManager) {
        this.db.prepare(`
          UPDATE kiosk_authorized_devices
          SET is_manager_device = 0, updated_at = ?
          WHERE kiosk_id = ? AND is_manager_device = 1
        `).run(now, params.kioskId);
      }

      // Verifica se o dispositivo já existe para este quiosque
      const existing = this.db.prepare(`
        SELECT id FROM kiosk_authorized_devices
        WHERE kiosk_id = ? AND device_id = ?
      `).get(params.kioskId, cleanDeviceId) as { id: string } | undefined;

      const recordId = existing?.id || `dev_${now}_${crypto.randomBytes(4).toString('hex')}`;

      this.db.prepare(`
        INSERT INTO kiosk_authorized_devices (
          id, kiosk_id, device_id, device_label, attendant_id, attendant_name,
          is_manager_device, status, created_at, updated_at, last_used_at,
          created_by_operator_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ativo', ?, ?, ?, ?)
        ON CONFLICT(kiosk_id, device_id) DO UPDATE SET
          device_label = excluded.device_label,
          attendant_id = excluded.attendant_id,
          attendant_name = excluded.attendant_name,
          is_manager_device = excluded.is_manager_device,
          status = 'ativo',
          updated_at = excluded.updated_at,
          last_used_at = excluded.last_used_at
      `).run(
        recordId,
        params.kioskId,
        cleanDeviceId,
        cleanLabel,
        params.attendantId || null,
        cleanAttendantName,
        isManager ? 1 : 0,
        now,
        now,
        now,
        params.createdByOperatorId
      );

      this.recordAuditLog({
        kioskId: params.kioskId,
        attendantId: params.attendantId || null,
        deviceId: cleanDeviceId,
        action: 'kiosk_device_registered',
        performedById: params.createdByOperatorId,
        details: JSON.stringify({
          deviceId: cleanDeviceId,
          deviceLabel: cleanLabel,
          attendantName: cleanAttendantName,
          isManagerDevice: isManager,
        }),
      });

      const row = this.db.prepare(`
        SELECT * FROM kiosk_authorized_devices WHERE kiosk_id = ? AND device_id = ?
      `).get(params.kioskId, cleanDeviceId);

      return this.mapRowToAuthorizedDevice(row);
    });
  }

  async setManagerDeviceAtomic(kioskId: string, deviceId: string, performedByOperatorId: string): Promise<AuthorizedDeviceRecord> {
    return this.runInTransaction(() => {
      const dev = this.db.prepare(`
        SELECT * FROM kiosk_authorized_devices WHERE kiosk_id = ? AND device_id = ?
      `).get(kioskId, deviceId) as any;

      if (!dev) {
        throw new Error('Aparelho não encontrado para este quiosque.');
      }
      if (dev.status !== 'ativo') {
        throw new Error('Apenas aparelhos ativos podem ser definidos como aparelho principal.');
      }

      const now = Date.now();

      // 1. Desmarca qualquer outro aparelho principal ativo deste quiosque (garante unicidade transacional)
      this.db.prepare(`
        UPDATE kiosk_authorized_devices
        SET is_manager_device = 0, updated_at = ?
        WHERE kiosk_id = ? AND is_manager_device = 1
      `).run(now, kioskId);

      // 2. Define o aparelho alvo como principal
      this.db.prepare(`
        UPDATE kiosk_authorized_devices
        SET is_manager_device = 1, updated_at = ?
        WHERE kiosk_id = ? AND device_id = ?
      `).run(now, kioskId, deviceId);

      this.recordAuditLog({
        kioskId,
        attendantId: dev.attendant_id || null,
        deviceId,
        action: 'kiosk_manager_device_transferred',
        performedById: performedByOperatorId,
        details: JSON.stringify({
          newManagerDeviceId: deviceId,
          deviceLabel: dev.device_label,
          attendantName: dev.attendant_name,
        }),
      });

      const updated = this.db.prepare(`
        SELECT * FROM kiosk_authorized_devices WHERE kiosk_id = ? AND device_id = ?
      `).get(kioskId, deviceId);

      return this.mapRowToAuthorizedDevice(updated);
    });
  }

  async updateDeviceStatusAtomic(
    kioskId: string,
    deviceId: string,
    newStatus: 'ativo' | 'desativado',
    performedByOperatorId: string
  ): Promise<AuthorizedDeviceRecord> {
    return this.runInTransaction(() => {
      const dev = this.db.prepare(`
        SELECT * FROM kiosk_authorized_devices WHERE kiosk_id = ? AND device_id = ?
      `).get(kioskId, deviceId) as any;

      if (!dev) {
        throw new Error('Aparelho não encontrado.');
      }

      const now = Date.now();

      this.db.prepare(`
        UPDATE kiosk_authorized_devices
        SET status = ?, updated_at = ?
        WHERE kiosk_id = ? AND device_id = ?
      `).run(newStatus, now, kioskId, deviceId);

      // Se desativado, revoga sessões ativas do aparelho
      if (newStatus === 'desativado') {
        this.db.prepare(`
          UPDATE attendant_device_sessions
          SET revoked = 1, revoked_at = ?
          WHERE kiosk_id = ? AND device_id = ? AND revoked = 0
        `).run(now, kioskId, deviceId);
      }

      this.recordAuditLog({
        kioskId,
        attendantId: dev.attendant_id || null,
        deviceId,
        action: 'kiosk_device_status_updated',
        performedById: performedByOperatorId,
        details: JSON.stringify({
          deviceId,
          oldStatus: dev.status,
          newStatus,
          isManagerDevice: dev.is_manager_device === 1,
        }),
      });

      const updated = this.db.prepare(`
        SELECT * FROM kiosk_authorized_devices WHERE kiosk_id = ? AND device_id = ?
      `).get(kioskId, deviceId);

      return this.mapRowToAuthorizedDevice(updated);
    });
  }

  async removeAuthorizedDeviceAtomic(kioskId: string, deviceId: string, performedByOperatorId: string): Promise<boolean> {
    return this.runInTransaction(() => {
      const dev = this.db.prepare(`
        SELECT * FROM kiosk_authorized_devices WHERE kiosk_id = ? AND device_id = ?
      `).get(kioskId, deviceId) as any;

      if (!dev) return false;

      const now = Date.now();

      // Revoga sessões
      this.db.prepare(`
        UPDATE attendant_device_sessions
        SET revoked = 1, revoked_at = ?
        WHERE kiosk_id = ? AND device_id = ? AND revoked = 0
      `).run(now, kioskId, deviceId);

      // Remove o aparelho
      this.db.prepare(`
        DELETE FROM kiosk_authorized_devices
        WHERE kiosk_id = ? AND device_id = ?
      `).run(kioskId, deviceId);

      this.recordAuditLog({
        kioskId,
        attendantId: dev.attendant_id || null,
        deviceId,
        action: 'kiosk_device_removed',
        performedById: performedByOperatorId,
        details: JSON.stringify({
          deviceId,
          deviceLabel: dev.device_label,
          attendantName: dev.attendant_name,
          wasManagerDevice: dev.is_manager_device === 1,
        }),
      });

      return true;
    });
  }

  // --- PAREAMENTO SEGURO E TEMPORÁRIO (USO ÚNICO) ---

  async createPairingTicketAtomic(params: {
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

    this.db.prepare(`
      INSERT INTO device_pairing_tickets (
        ticket_code, kiosk_id, attendant_id, attendant_name,
        is_manager_device, device_label, expires_at, used_at,
        used_by_device_id, created_at, created_by_operator_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
    `).run(
      ticketCode,
      params.kioskId,
      params.attendantId || null,
      params.attendantName || null,
      params.isManagerDevice ? 1 : 0,
      params.deviceLabel || null,
      expiresAt,
      now,
      params.createdByOperatorId
    );

    this.recordAuditLog({
      kioskId: params.kioskId,
      attendantId: params.attendantId || null,
      action: 'pairing_ticket_created',
      performedById: params.createdByOperatorId,
      details: JSON.stringify({
        isManagerDevice: Boolean(params.isManagerDevice),
        attendantName: params.attendantName,
        expiresAt,
      }),
    });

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

  private checkSlidingWindowRateLimit(key: string, maxRequests: number, windowMs: number, now: number): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
    return this.runInTransaction(() => {
      const row = this.db
        .prepare('SELECT failed_attempts, last_attempt_at FROM device_pin_throttling WHERE composite_key = ?')
        .get(key) as { failed_attempts?: number; last_attempt_at?: number } | undefined;

      if (!row || now - Number(row.last_attempt_at || 0) > windowMs) {
        this.db.prepare(`
          INSERT INTO device_pin_throttling (composite_key, failed_attempts, locked_until, last_attempt_at)
          VALUES (?, 1, 0, ?)
          ON CONFLICT(composite_key) DO UPDATE SET
            failed_attempts = 1,
            locked_until = 0,
            last_attempt_at = excluded.last_attempt_at
        `).run(key, now);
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
      this.db.prepare('UPDATE device_pin_throttling SET failed_attempts = ? WHERE composite_key = ?').run(newCount, key);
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
    const result = this.checkSlidingWindowRateLimit(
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

  async redeemPairingTicketAtomic(params: {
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

    const rlKiosk = this.checkSlidingWindowRateLimit(rlKioskKey, 15, 60 * 1000, now);
    if (!rlKiosk.allowed) {
      return {
        success: false,
        rateLimited: true,
        retryAfterSeconds: rlKiosk.retryAfterSeconds,
        reason: `Muitas requisições de pareamento. Aguarde ${rlKiosk.retryAfterSeconds}s e tente novamente.`,
      };
    }

    const rlIp = this.checkSlidingWindowRateLimit(rlIpKey, 30, 60 * 1000, now);
    if (!rlIp.allowed) {
      return {
        success: false,
        rateLimited: true,
        retryAfterSeconds: rlIp.retryAfterSeconds,
        reason: `Limite de requisições excedido para este endereço. Aguarde ${rlIp.retryAfterSeconds}s.`,
      };
    }

    for (const k of [failIpKey, failDevKey]) {
      const lockRow = this.db
        .prepare('SELECT locked_until FROM device_pin_throttling WHERE composite_key = ?')
        .get(k) as { locked_until?: number } | undefined;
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

    const recordPairingFailure = (failureReason: string) => {
      let lockedNow = false;
      for (const k of [failIpKey, failDevKey]) {
        const row = this.db
          .prepare('SELECT failed_attempts, locked_until FROM device_pin_throttling WHERE composite_key = ?')
          .get(k) as { failed_attempts?: number; locked_until?: number } | undefined;
        const baseAttempts =
          row && Number(row.locked_until || 0) > 0 && Number(row.locked_until || 0) <= now
            ? 0
            : Number(row?.failed_attempts || 0);
        const nextAttempts = baseAttempts + 1;
        const shouldLock = nextAttempts >= 5;
        if (shouldLock) lockedNow = true;
        const lockUntil = shouldLock ? now + 15 * 60 * 1000 : 0;

        this.db.prepare(`
          INSERT INTO device_pin_throttling (composite_key, failed_attempts, locked_until, last_attempt_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(composite_key) DO UPDATE SET
            failed_attempts = excluded.failed_attempts,
            locked_until = excluded.locked_until,
            last_attempt_at = excluded.last_attempt_at
        `).run(k, nextAttempts, lockUntil, now);
      }

      this.recordAuditLog({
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

    return this.runInTransaction(() => {
      const ticket = this.db.prepare(`
        SELECT * FROM device_pairing_tickets
        WHERE kiosk_id = ? AND ticket_code = ?
      `).get(params.kioskId, cleanCode) as any;

      if (!ticket) {
        return recordPairingFailure('Código de pareamento inválido ou não encontrado para este quiosque.');
      }

      if (ticket.used_at) {
        return recordPairingFailure('Este código de pareamento já foi utilizado.');
      }
      if (now > ticket.expires_at) {
        return recordPairingFailure('Código de pareamento expirado. Solicite um novo código ao responsável.');
      }

      // Limpa contadores de falhas após validação bem-sucedida
      this.db.prepare('DELETE FROM device_pin_throttling WHERE composite_key IN (?, ?)').run(failIpKey, failDevKey);

      // Marca o ticket como utilizado (Uso único garantido)
      this.db.prepare(`
        UPDATE device_pairing_tickets
        SET used_at = ?, used_by_device_id = ?
        WHERE ticket_code = ?
      `).run(now, cleanDeviceId, cleanCode);

      const isManager = Boolean(ticket.is_manager_device === 1);
      const label = (params.deviceLabel || ticket.device_label || 'Celular Atendente').trim();
      const attendantName = (ticket.attendant_name || 'Atendente').trim();

      // Se for aparelho principal, garante unicidade removendo principal anterior
      if (isManager) {
        this.db.prepare(`
          UPDATE kiosk_authorized_devices
          SET is_manager_device = 0, updated_at = ?
          WHERE kiosk_id = ? AND is_manager_device = 1
        `).run(now, params.kioskId);
      }

      const existingDev = this.db.prepare(`
        SELECT id FROM kiosk_authorized_devices
        WHERE kiosk_id = ? AND device_id = ?
      `).get(params.kioskId, cleanDeviceId) as { id: string } | undefined;

      const recordId = existingDev?.id || `dev_${now}_${crypto.randomBytes(4).toString('hex')}`;

      this.db.prepare(`
        INSERT INTO kiosk_authorized_devices (
          id, kiosk_id, device_id, device_label, attendant_id, attendant_name,
          is_manager_device, status, created_at, updated_at, last_used_at,
          created_by_operator_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ativo', ?, ?, ?, ?)
        ON CONFLICT(kiosk_id, device_id) DO UPDATE SET
          device_label = excluded.device_label,
          attendant_id = excluded.attendant_id,
          attendant_name = excluded.attendant_name,
          is_manager_device = excluded.is_manager_device,
          status = 'ativo',
          updated_at = excluded.updated_at,
          last_used_at = excluded.last_used_at
      `).run(
        recordId,
        params.kioskId,
        cleanDeviceId,
        label,
        ticket.attendant_id || null,
        attendantName,
        isManager ? 1 : 0,
        now,
        now,
        now,
        ticket.created_by_operator_id
      );

      this.recordAuditLog({
        kioskId: params.kioskId,
        attendantId: ticket.attendant_id || null,
        deviceId: cleanDeviceId,
        clientIp: cleanIp,
        action: 'device_paired_via_ticket',
        performedById: ticket.created_by_operator_id,
        details: JSON.stringify({
          deviceId: cleanDeviceId,
          deviceLabel: label,
          isManagerDevice: isManager,
        }),
      });

      const row = this.db.prepare(`
        SELECT * FROM kiosk_authorized_devices WHERE kiosk_id = ? AND device_id = ?
      `).get(params.kioskId, cleanDeviceId);

      return {
        success: true,
        device: this.mapRowToAuthorizedDevice(row),
      };
    });
  }

  // --- AUTORIZAÇÃO ADMINISTRATIVA TEMPORÁRIA (AÇÃO DE CURTA DURAÇÃO SEM TRÁFEGO DE PIN) ---

  async createAdminActionTicket(params: {
    kioskId: string;
    operatorId: string;
    action: 'manage_devices' | 'transfer_manager' | 'update_notifications';
    ttlMinutes?: number;
  }): Promise<AdminActionTicketRecord> {
    const ttlMs = (params.ttlMinutes && params.ttlMinutes > 0 ? params.ttlMinutes : 5) * 60 * 1000;
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const ticketId = `act_${crypto.randomBytes(20).toString('hex')}`;

    this.db.prepare(`
      INSERT INTO admin_action_tickets (
        ticket_id, kiosk_id, operator_id, action, expires_at, used_at, created_at
      ) VALUES (?, ?, ?, ?, ?, NULL, ?)
    `).run(
      ticketId,
      params.kioskId,
      params.operatorId,
      params.action,
      expiresAt,
      now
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

  async validateAndConsumeAdminActionTicket(
    ticketId: string,
    kioskId: string,
    expectedAction: 'manage_devices' | 'transfer_manager' | 'update_notifications'
  ): Promise<boolean> {
    const cleanId = String(ticketId || '').trim();
    if (!cleanId) return false;

    return this.runInTransaction(() => {
      const ticket = this.db.prepare(`
        SELECT * FROM admin_action_tickets
        WHERE ticket_id = ? AND kiosk_id = ? AND action = ?
      `).get(cleanId, kioskId, expectedAction) as any;

      if (!ticket) return false;
      const now = Date.now();
      if (ticket.used_at) return false;
      if (now > ticket.expires_at) return false;

      // Consome o ticket (Uso único garantido)
      this.db.prepare(`
        UPDATE admin_action_tickets
        SET used_at = ?
        WHERE ticket_id = ?
      `).run(now, cleanId);

      return true;
    });
  }

  // --- CONFIGURAÇÃO DE DESTINO DE NOTIFICAÇÕES ---

  async getNotificationConfig(kioskId: string): Promise<{ notificationTarget: 'todos' | 'responsavel_apenas'; managerDeviceId: string | null }> {
    const kioskRow = this.db.prepare(`
      SELECT notification_target FROM kiosks WHERE id = ?
    `).get(kioskId) as { notification_target?: string } | undefined;

    const notificationTarget = (kioskRow?.notification_target === 'responsavel_apenas') ? 'responsavel_apenas' : 'todos';

    const managerRow = this.db.prepare(`
      SELECT device_id FROM kiosk_authorized_devices
      WHERE kiosk_id = ? AND is_manager_device = 1 AND status = 'ativo'
      LIMIT 1
    `).get(kioskId) as { device_id: string } | undefined;

    return {
      notificationTarget,
      managerDeviceId: managerRow ? managerRow.device_id : null,
    };
  }

  async updateNotificationConfig(
    kioskId: string,
    notificationTarget: 'todos' | 'responsavel_apenas',
    performedByOperatorId: string
  ): Promise<{ notificationTarget: 'todos' | 'responsavel_apenas' }> {
    const validTarget: 'todos' | 'responsavel_apenas' = notificationTarget === 'responsavel_apenas' ? 'responsavel_apenas' : 'todos';
    const now = Date.now();

    this.runInTransaction(() => {
      this.db.prepare(`
        UPDATE kiosks
        SET notification_target = ?, updated_at = ?
        WHERE id = ?
      `).run(validTarget, now, kioskId);

      this.recordAuditLog({
        kioskId,
        action: 'notification_target_updated',
        performedById: performedByOperatorId,
        details: JSON.stringify({ notificationTarget: validTarget }),
      });
    });

    return { notificationTarget: validTarget };
  }

  // ============================================================================
  // ADMINISTRAÇÃO DA PLATAFORMA — PASSO 1: MODELAGEM, AUTH E ONBOARDING
  // ============================================================================

  private mapRowToAdmin(row: any): AdminUserRecord {
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role as PlatformAdminRole,
      active: Number(row.active) === 1,
      failedLoginAttempts: Number(row.failed_login_attempts || 0),
      lockedUntil: Number(row.locked_until || 0),
      tokenVersion: Number(row.token_version || 1),
      lastLoginAt: row.last_login_at ? Number(row.last_login_at) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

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

  private sanitizeAuditState(state: any): string | null {
    return sanitizeAuditValue(state);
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

    const strength = SqliteOperationsStorage.validatePasswordStrength(password);
    if (!strength.valid) {
      throw new Error(strength.reason || 'Senha não atende aos requisitos de segurança.');
    }

    const check = this.db.prepare('SELECT id FROM admin_users WHERE LOWER(email) = ?');
    if (check.get(email)) {
      throw new Error(`O e-mail "${email}" já está cadastrado para outro administrador.`);
    }

    const id = params.id || `admin_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const passwordHash = hashPassword(password);
    const now = Date.now();

    const stmt = this.db.prepare(`
      INSERT INTO admin_users (
        id, email, name, password_hash, role, active,
        failed_login_attempts, locked_until, token_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, 0, 0, 1, ?, ?)
    `);

    stmt.run(id, email, name, passwordHash, role, now, now);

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

    const stmt = this.db.prepare('SELECT * FROM admin_users WHERE LOWER(email) = ?');
    const row = stmt.get(cleanEmail) as any;
    const now = Date.now();

    // Constant-time scrypt em caso de inexistência para prevenir enumeração de admins
    if (!row) {
      verifyPassword(
        cleanPass,
        '00000000000000000000000000000000:00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000'
      );
      return { success: false, reason: 'Credenciais inválidas.' };
    }

    // Conta desativada
    if (Number(row.active) !== 1) {
      return { success: false, reason: 'Conta administrativa desativada.' };
    }

    // Bloqueio temporário (lockout de 15 minutos após 5 tentativas incorretas)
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

      const updateStmt = this.db.prepare(`
        UPDATE admin_users 
        SET failed_login_attempts = ?, locked_until = ?, updated_at = ?
        WHERE id = ?
      `);
      updateStmt.run(newFailed, lockUntil, now, row.id);

      if (isLocked) {
        return {
          success: false,
          reason: 'Limite de 5 tentativas excedido. A conta administrativa foi bloqueada temporariamente por 15 minutos.',
          locked: true,
        };
      }
      return { success: false, reason: 'Credenciais inválidas.' };
    }

    // Sucesso: zera tentativas de falha e atualiza last_login_at
    const resetStmt = this.db.prepare(`
      UPDATE admin_users 
      SET failed_login_attempts = 0, locked_until = 0, last_login_at = ?, updated_at = ?
      WHERE id = ?
    `);
    resetStmt.run(now, now, row.id);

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

  public async getAdminById(adminId: string): Promise<AdminUserRecord | null> {
    if (!adminId) return null;
    const stmt = this.db.prepare('SELECT * FROM admin_users WHERE id = ?');
    const row = stmt.get(adminId);
    return row ? this.mapRowToAdmin(row) : null;
  }

  public async getAdminByEmail(email: string): Promise<AdminUserRecord | null> {
    if (!email) return null;
    const stmt = this.db.prepare('SELECT * FROM admin_users WHERE LOWER(email) = ?');
    const row = stmt.get(email.trim().toLowerCase());
    return row ? this.mapRowToAdmin(row) : null;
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

    const row = this.db.prepare('SELECT * FROM admin_users WHERE id = ?').get(adminId) as any;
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

      this.db
        .prepare(
          `UPDATE admin_users
           SET failed_login_attempts = ?, locked_until = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(newFailed, lockUntil, now, row.id);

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

    const strength = SqliteOperationsStorage.validatePasswordStrength(newPassword);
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

    this.runInTransaction(() => {
      this.db
        .prepare(
          `UPDATE admin_users
           SET password_hash = ?,
               token_version = ?,
               failed_login_attempts = 0,
               locked_until = 0,
               updated_at = ?
           WHERE id = ?`
        )
        .run(newPasswordHash, newTokenVersion, now, row.id);

      const maskedAdminEmail = maskEmail(row.email) || 'a***@praiapay.local';
      this.db
        .prepare(
          `INSERT INTO admin_audit_log (
             id, admin_id, admin_name, admin_email, target_type, target_id,
             action, previous_state, new_state, justification, ip_address, user_agent, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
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
          now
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

  private registerAdminResetLockoutFailure(emailHash: string, now: number): {
    failedAttempts: number;
    locked: boolean;
    lockedUntil: number;
    retryAfterSeconds: number;
  } {
    const existing = this.db
      .prepare('SELECT failed_attempts, locked_until FROM admin_password_reset_lockouts WHERE email_hash = ?')
      .get(emailHash) as { failed_attempts?: number; locked_until?: number } | undefined;

    const prevLockedUntil = Number(existing?.locked_until || 0);
    const baseAttempts =
      prevLockedUntil > 0 && prevLockedUntil <= now
        ? 0
        : Number(existing?.failed_attempts || 0);
    const failedAttempts = baseAttempts + 1;
    const locked = failedAttempts >= 5;
    const lockedUntil = locked ? now + 15 * 60 * 1000 : 0;

    this.db
      .prepare(
        `INSERT INTO admin_password_reset_lockouts (email_hash, failed_attempts, locked_until, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(email_hash) DO UPDATE SET
           failed_attempts = excluded.failed_attempts,
           locked_until = excluded.locked_until,
           updated_at = excluded.updated_at`
      )
      .run(emailHash, failedAttempts, lockedUntil, now);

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

    const lockRow = this.db
      .prepare('SELECT locked_until FROM admin_password_reset_lockouts WHERE email_hash = ?')
      .get(emailHash) as { locked_until?: number } | undefined;
    if (lockRow && Number(lockRow.locked_until || 0) > now) {
      const retryAfterSeconds = Math.max(1, Math.ceil((Number(lockRow.locked_until) - now) / 1000));
      return {
        created: false,
        locked: true,
        retryAfterSeconds,
        reason: 'Recuperação temporariamente bloqueada devido a múltiplas tentativas inválidas.',
      };
    }

    const adminRow = this.db
      .prepare('SELECT id, email, name, role, active FROM admin_users WHERE LOWER(email) = ?')
      .get(cleanEmail) as any;

    if (!adminRow || Number(adminRow.active) !== 1) {
      return { created: false, reason: 'NOT_ELIGIBLE' };
    }

    const latestToken = this.db
      .prepare(
        `SELECT created_at FROM admin_password_reset_tokens
         WHERE admin_id = ?
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(adminRow.id) as { created_at?: number } | undefined;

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

    this.runInTransaction(() => {
      this.db
        .prepare(
          'UPDATE admin_password_reset_tokens SET consumed_at = ? WHERE admin_id = ? AND consumed_at IS NULL'
        )
        .run(now, adminRow.id);

      this.db
        .prepare(
          `INSERT INTO admin_password_reset_tokens (
             id, admin_id, email_hash, otp_hash, otp_salt,
             attempts_count, max_attempts, created_at, expires_at, consumed_at, requested_ip
           ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, NULL, ?)`
        )
        .run(
          challengeId,
          adminRow.id,
          emailHash,
          otpHash,
          otpSalt,
          maxAttempts,
          now,
          expiresAt,
          params.ipAddress || null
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
    this.db.prepare('DELETE FROM admin_password_reset_tokens WHERE id = ?').run(challengeId);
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

    const strength = SqliteOperationsStorage.validatePasswordStrength(newPassword);
    if (!strength.valid) {
      return {
        success: false,
        errorCode: 'WEAK_PASSWORD',
        errorMessage: strength.reason || 'A nova senha não atende aos requisitos mínimos de segurança.',
      };
    }

    const emailHash = this.hashAdminEmail(cleanEmail);
    const lockRow = this.db
      .prepare('SELECT locked_until FROM admin_password_reset_lockouts WHERE email_hash = ?')
      .get(emailHash) as { locked_until?: number } | undefined;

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

    const adminRow = this.db
      .prepare('SELECT * FROM admin_users WHERE LOWER(email) = ?')
      .get(cleanEmail) as any;

    if (!adminRow || Number(adminRow.active) !== 1) {
      const lockState = this.registerAdminResetLockoutFailure(emailHash, now);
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

    const tokenRow = this.db
      .prepare(
        `SELECT * FROM admin_password_reset_tokens
         WHERE admin_id = ? AND consumed_at IS NULL
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(adminRow.id) as any;

    if (!tokenRow) {
      const lockState = this.registerAdminResetLockoutFailure(emailHash, now);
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
      this.db
        .prepare('UPDATE admin_password_reset_tokens SET consumed_at = ? WHERE id = ?')
        .run(now, tokenRow.id);
      const lockState = this.registerAdminResetLockoutFailure(emailHash, now);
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
      this.db
        .prepare('UPDATE admin_password_reset_tokens SET consumed_at = ? WHERE id = ?')
        .run(now, tokenRow.id);
      const lockState = this.registerAdminResetLockoutFailure(emailHash, now);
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
      this.db
        .prepare(
          'UPDATE admin_password_reset_tokens SET attempts_count = ?, consumed_at = ? WHERE id = ?'
        )
        .run(nextAttempts, exhausted ? now : null, tokenRow.id);

      const lockState = this.registerAdminResetLockoutFailure(emailHash, now);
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

    this.runInTransaction(() => {
      this.db
        .prepare(
          'UPDATE admin_password_reset_tokens SET consumed_at = ? WHERE admin_id = ? AND consumed_at IS NULL'
        )
        .run(now, adminRow.id);

      this.db
        .prepare(
          `UPDATE admin_users
           SET password_hash = ?,
               token_version = ?,
               failed_login_attempts = 0,
               locked_until = 0,
               updated_at = ?
           WHERE id = ?`
        )
        .run(newPasswordHash, newTokenVersion, now, adminRow.id);

      this.db
        .prepare('DELETE FROM admin_password_reset_lockouts WHERE email_hash = ?')
        .run(emailHash);

      this.db
        .prepare(
          `INSERT INTO admin_audit_log (
             id, admin_id, admin_name, admin_email, target_type, target_id,
             action, previous_state, new_state, justification, ip_address, user_agent, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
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
          now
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
    const stmt = this.db.prepare(`
      UPDATE admin_users 
      SET token_version = token_version + 1, updated_at = ?
      WHERE id = ?
    `);
    const res = stmt.run(now, adminId);
    if (res.changes > 0) {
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

  public async setAdminActive(
    adminId: string,
    active: boolean,
    performedByAdminId?: string,
    justification?: string
  ): Promise<boolean> {
    if (!adminId) return false;
    const now = Date.now();
    const activeVal = active ? 1 : 0;
    const stmt = this.db.prepare(`
      UPDATE admin_users 
      SET active = ?, token_version = token_version + 1, updated_at = ?
      WHERE id = ?
    `);
    const res = stmt.run(activeVal, now, adminId);
    if (res.changes > 0) {
      const target = await this.getAdminById(adminId);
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
    const origin = params.origin || 'pre_cadastro';
    const now = Date.now();
    const randomSuffix = crypto.randomBytes(2).toString('hex').toUpperCase();
    const protocol = params.protocol || `PP-CAD-${String(now).slice(-6)}-${randomSuffix}`;
    const status: OnboardingRequestStatus = params.status || 'em_analise';
    const documentsJson = params.documents ? JSON.stringify(params.documents) : null;
    const internalNotesJson = params.internalNotes
      ? JSON.stringify([{ id: `note_${now}`, text: params.internalNotes, createdAt: now }])
      : null;

    const stmt = this.db.prepare(`
      INSERT INTO kiosk_onboarding_requests (
        id, protocol, origin, kiosk_name, legal_name, document_type, document_number,
        beach, cep, street, number, neighborhood, complement, reference_point,
        city, state, region, phone, whatsapp, email, manager_name,
        requested_umbrellas, phone_verified, email_verified, status,
        documents, internal_notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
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
      now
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
    let query = 'SELECT * FROM kiosk_onboarding_requests WHERE 1=1';
    const params: any[] = [];

    if (filters?.status) {
      if (filters.status === 'reprovado' || filters.status === 'rejeitado') {
        query += " AND (status = 'reprovado' OR status = 'rejeitado')";
      } else {
        query += ' AND status = ?';
        params.push(filters.status);
      }
    }

    if (filters?.query && filters.query.trim()) {
      const q = `%${filters.query.trim().toLowerCase()}%`;
      query += ` AND (
        LOWER(kiosk_name) LIKE ? OR 
        LOWER(manager_name) LIKE ? OR 
        LOWER(email) LIKE ? OR 
        LOWER(document_number) LIKE ? OR
        LOWER(protocol) LIKE ?
      )`;
      params.push(q, q, q, q, q);
    }

    query += ' ORDER BY created_at DESC';
    const stmt = this.db.prepare(query);
    const rows = stmt.all(...params) as any[];
    return rows.map((r) => this.mapRowToOnboardingRequest(r));
  }

  public async getOnboardingRequestById(id: string): Promise<KioskOnboardingRequestRecord | null> {
    if (!id) return null;
    const stmt = this.db.prepare('SELECT * FROM kiosk_onboarding_requests WHERE id = ? OR protocol = ?');
    const row = stmt.get(id, id);
    return row ? this.mapRowToOnboardingRequest(row) : null;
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

    const newNoteEntry = {
      id: `note_${now}_${crypto.randomBytes(2).toString('hex')}`,
      adminId,
      adminName: admin?.name || 'Administrador',
      text: note.trim(),
      createdAt: now,
    };
    currentNotes.push(newNoteEntry);
    const serializedNotes = JSON.stringify(currentNotes);

    const stmt = this.db.prepare(`
      UPDATE kiosk_onboarding_requests 
      SET internal_notes = ?, updated_at = ?
      WHERE id = ?
    `);
    stmt.run(serializedNotes, now, existing.id);

    await this.recordAdminAuditLog({
      adminId,
      adminName: admin?.name || 'Administrador',
      adminEmail: admin?.email || 'admin@praiapay.local',
      targetType: 'onboarding_request',
      targetId: existing.id,
      action: 'add_internal_note',
      newState: { noteCount: currentNotes.length, latestNote: note.trim() },
      justification: 'Registro de observação interna da equipe administrativa',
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

    const stmt = this.db.prepare(`
      UPDATE kiosk_onboarding_requests 
      SET status = 'pendente_documentos', reviewer_admin_id = ?, reviewer_notes = ?, reviewed_at = ?, updated_at = ?
      WHERE id = ?
    `);
    stmt.run(reviewerAdminId, reviewerNotes, now, now, existing.id);

    await this.recordAdminAuditLog({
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

    const stmt = this.db.prepare(`
      UPDATE kiosk_onboarding_requests 
      SET status = 'reprovado', rejection_reason = ?, reviewer_notes = ?, reviewer_admin_id = ?, reviewed_at = ?, updated_at = ?
      WHERE id = ?
    `);
    stmt.run(rejectionReason.trim(), notes?.trim() || null, reviewerAdminId, now, now, existing.id);

    await this.recordAdminAuditLog({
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
    const codeSuffix = Math.floor(100 + Math.random() * 900);
    const kioskCode = `K-${cleanInitials || 'PRAIA'}${codeSuffix}`;
    const username = `gestor_${kioskCode.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()}`;
    const wasGenerated = !managerPassword;
    const effectivePassword = managerPassword || `Pr@ia#${crypto.randomBytes(8).toString('base64url')}!9`;
    const operatorPassHash = hashPassword(effectivePassword);
    const operatorId = `op_${now}_${crypto.randomBytes(3).toString('hex')}`;
    let initialManagerPinVal = '';

    this.runInTransaction(() => {
      // 2. Cria registro operacional na tabela kiosks
      const fullAddress = existing.street
        ? `${existing.street}, ${existing.number || 'S/N'}${existing.neighborhood ? ` - ${existing.neighborhood}` : ''}`
        : existing.beach;

      const insertKioskStmt = this.db.prepare(`
        INSERT INTO kiosks (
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
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, 0, 0, 15,
          0, 0, 20,
          'percentage', 0, 2.0,
          ?, 5.0, 'ativo',
          'quinzenal', ?, 'regular',
          ?, 'fatura_manual',
          ?, ?
        )
      `);

      insertKioskStmt.run(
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
        now
      );

      // 3. Inicializa guarda-sóis livres com identificador exclusivo permanente
      const insertUmbrellaStmt = this.db.prepare(`
        INSERT INTO umbrellas (
          kiosk_id, umbrella_number, umbrella_id, qr_code_hash, qr_version, qr_active,
          status, location_enabled, people_count, limit_mode, spending_limit, updated_at
        ) VALUES (?, ?, ?, ?, 1, 1, 'Livre', 1, 2, 'per_person', 150, ?)
      `);

      for (let num = 1; num <= existing.requestedUmbrellas; num++) {
        const umbrellaId = this.generatePermanentUmbrellaId();
        const qrHash = crypto.createHash('sha256').update(`${kioskId}-${umbrellaId}-${num}-${now}`).digest('hex').slice(0, 16);
        insertUmbrellaStmt.run(kioskId, num, umbrellaId, qrHash, now);
      }

      // 4. Cria conta de operador para o responsável oficial
      const insertOperatorStmt = this.db.prepare(`
        INSERT INTO operator_accounts (
          id, kiosk_id, username, password_hash, role, name,
          active, failed_login_attempts, locked_until,
          must_change_password, token_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'proprietario', ?, 1, 0, 0, 1, 1, ?, ?)
      `);
      insertOperatorStmt.run(operatorId, kioskId, username, operatorPassHash, existing.managerName, now, now);

      // 5. Cria membro atendente gestor oficial com PIN inicial aleatório de 6 dígitos e flag de troca obrigatória (must_change_pin = 1)
      const attendantId = `att_${now}_${crypto.randomBytes(3).toString('hex')}`;
      initialManagerPinVal = crypto.randomInt(100000, 1000000).toString();
      const initialPinHash = hashPin(initialManagerPinVal);
      const insertAttendantStmt = this.db.prepare(`
        INSERT INTO attendant_members (
          id, kiosk_id, name, role, status, failed_pin_attempts, locked_until, pin_hash, must_change_pin, created_at, updated_at
        ) VALUES (?, ?, ?, 'gerente', 'ativo', 0, 0, ?, 1, ?, ?)
      `);
      insertAttendantStmt.run(attendantId, kioskId, existing.managerName, initialPinHash, now, now);

      // 6. Atualiza o registro de onboarding para 'aprovado' vinculado ao novo quiosque
      const updateOnboardingStmt = this.db.prepare(`
        UPDATE kiosk_onboarding_requests 
        SET status = 'aprovado', approved_kiosk_id = ?, reviewer_admin_id = ?, reviewer_notes = ?, reviewed_at = ?, updated_at = ?
        WHERE id = ?
      `);
      updateOnboardingStmt.run(kioskId, reviewerAdminId, notes?.trim() || 'Cadastro aprovado e ativado', now, now, existing.id);

      // 7. Registra auditoria da aprovação e ativação (nunca grava o PIN em texto plano nos logs)
      this.recordAdminAuditLog({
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

  public async suspendKiosk(params: SuspendKioskParams): Promise<KioskProfile> {
    const { kioskId, adminId, reason } = params;
    if (!reason || !reason.trim()) {
      throw new Error('Motivo da suspensão é obrigatório.');
    }

    const kioskStmt = this.db.prepare('SELECT * FROM kiosks WHERE id = ?');
    const existing = kioskStmt.get(kioskId) as any;
    if (!existing) {
      throw new Error(`Quiosque "${kioskId}" não encontrado.`);
    }

    if (existing.status === 'suspenso') {
      throw new Error('Quiosque já está suspenso.');
    }

    const admin = await this.getAdminById(adminId);
    const now = Date.now();

    this.runInTransaction(() => {
      // 1. Atualiza status na tabela kiosks
      this.db.prepare(`
        UPDATE kiosks 
        SET status = 'suspenso', suspension_reason = ?, suspended_at = ?, suspended_by_admin_id = ?, updated_at = ?
        WHERE id = ?
      `).run(reason.trim(), now, adminId, now, kioskId);

      // 2. Atualiza solicitação de onboarding vinculada se houver
      this.db.prepare(`
        UPDATE kiosk_onboarding_requests 
        SET status = 'suspenso', updated_at = ?
        WHERE approved_kiosk_id = ?
      `).run(now, kioskId);

      // 3. Auditoria administrativa
      this.recordAdminAuditLog({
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
    const kioskStmt = this.db.prepare('SELECT * FROM kiosks WHERE id = ?');
    const existing = kioskStmt.get(kioskId) as any;
    if (!existing) {
      throw new Error(`Quiosque "${kioskId}" não encontrado.`);
    }

    const admin = await this.getAdminById(adminId);
    const now = Date.now();

    this.runInTransaction(() => {
      // 1. Reativa o quiosque
      this.db.prepare(`
        UPDATE kiosks 
        SET status = 'ativo', suspension_reason = NULL, suspended_at = NULL, suspended_by_admin_id = NULL, updated_at = ?
        WHERE id = ?
      `).run(now, kioskId);

      // 2. Reativa solicitação de onboarding se houver
      this.db.prepare(`
        UPDATE kiosk_onboarding_requests 
        SET status = 'aprovado', updated_at = ?
        WHERE approved_kiosk_id = ?
      `).run(now, kioskId);

      // 3. Auditoria
      this.recordAdminAuditLog({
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
      const strength = SqliteOperationsStorage.validatePasswordStrength(customPassword);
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

    this.runInTransaction(() => {
      const existing = this.db
        .prepare('SELECT id, code, name, status, manager_name FROM kiosks WHERE id = ? AND deleted_at IS NULL')
        .get(kioskId) as any;
      if (!existing) {
        throw new Error(`Quiosque "${kioskId}" não encontrado.`);
      }

      if (requestedUsername) {
        const dup = this.db
          .prepare('SELECT 1 FROM operator_accounts WHERE LOWER(username) = ? LIMIT 1')
          .get(requestedUsername);
        if (dup) {
          throw new Error(`O usuário "${requestedUsername}" já está em uso. Escolha outro usuário.`);
        }
        finalUsername = requestedUsername;
      } else {
        const cleanCode = String(existing.code || 'kiosk')
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-zA-Z0-9]/g, '')
          .toLowerCase()
          .slice(0, 24) || 'kiosk';
        let candidate = '';
        for (let attempt = 0; attempt < 10; attempt++) {
          const suffix = crypto.randomBytes(2).toString('hex');
          const tryUser = `gestor_${cleanCode}_${suffix}`;
          const exists = this.db
            .prepare('SELECT 1 FROM operator_accounts WHERE LOWER(username) = ? LIMIT 1')
            .get(tryUser);
          if (!exists) {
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

      const previousOwners = this.db
        .prepare("SELECT id, username, active FROM operator_accounts WHERE kiosk_id = ? AND role = 'proprietario'")
        .all(kioskId) as Array<{ id: string; username: string; active: number }>;

      const activeOwners = previousOwners.filter((o) => Number(o.active) === 1);
      revokedOwnerAccountsCount = activeOwners.length;
      revokedOwnerUsernames = activeOwners.map((o) => o.username);

      // Revoga todas as contas anteriores de proprietário e invalida sessões ativas (token_version)
      this.db
        .prepare(
          "UPDATE operator_accounts SET active = 0, token_version = token_version + 1, updated_at = ? WHERE kiosk_id = ? AND role = 'proprietario'"
        )
        .run(now, kioskId);

      // Insere a nova conta de proprietário com troca obrigatória de senha no primeiro login
      this.db
        .prepare(
          `INSERT INTO operator_accounts (
            id, kiosk_id, username, password_hash, role, name,
            active, failed_login_attempts, locked_until,
            must_change_password, token_version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'proprietario', ?, 1, 0, 0, 1, 1, ?, ?)`
        )
        .run(operatorId, kioskId, finalUsername, operatorPassHash, ownerName, now, now);

      resultKiosk = {
        id: String(existing.id),
        code: String(existing.code || ''),
        name: String(existing.name || ''),
        status: String(existing.status || 'ativo'),
      };

      // Auditoria administrativa sanitizada (nunca registra senha ou hash)
      this.recordAdminAuditLog({
        adminId,
        adminName: admin?.name || 'Administrador',
        adminEmail: admin?.email || 'admin@praiapay.local',
        targetType: 'kiosk',
        targetId: kioskId,
        action: 'recover_kiosk_access',
        previousState: {
          revokedOwnerCount: revokedOwnerAccountsCount,
          revokedOwnerIds: activeOwners.map((o) => o.id),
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

  public async recordAdminAuditLog(params: CreateAdminAuditLogParams): Promise<AdminAuditLogRecord> {
    const id = `audit_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = Date.now();
    const prevSanitized = this.sanitizeAuditState(params.previousState);
    const newSanitized = this.sanitizeAuditState(params.newState);
    const maskedAdminEmail = maskEmail(params.adminEmail) || 'a***@praiapay.local';
    const sanitizedJustification = params.justification ? sanitizeAuditValue(params.justification) : null;

    const stmt = this.db.prepare(`
      INSERT INTO admin_audit_log (
        id, admin_id, admin_name, admin_email, target_type, target_id,
        action, previous_state, new_state, justification, ip_address, user_agent, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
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
      now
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

  public async getAdminAuditLogs(filters?: {
    adminId?: string;
    targetType?: string;
    targetId?: string;
    limit?: number;
  }): Promise<AdminAuditLogRecord[]> {
    let query = 'SELECT * FROM admin_audit_log WHERE 1=1';
    const params: any[] = [];

    if (filters?.adminId) {
      query += ' AND admin_id = ?';
      params.push(filters.adminId);
    }
    if (filters?.targetType) {
      query += ' AND target_type = ?';
      params.push(filters.targetType);
    }
    if (filters?.targetId) {
      query += ' AND target_id = ?';
      params.push(filters.targetId);
    }

    query += ' ORDER BY created_at DESC';
    query += ` LIMIT ${Math.min(filters?.limit || 100, 500)}`;

    const stmt = this.db.prepare(query);
    const rows = stmt.all(...params) as any[];
    return rows.map((r) => this.mapRowToAdminAudit(r));
  }

  public getDbPath(): string {
    return this.dbPath;
  }

  public getStartupDiagnostics(): SqliteStartupDiagnostics {
    const tables = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;

    return {
      adapter: 'sqlite',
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
      throw new Error(`[SQLITE_CLOSED] O banco SQLite em "${this.dbPath}" já foi encerrado.`);
    }

    try {
      const quickCheck = this.db.prepare('PRAGMA quick_check(1)').get() as
        | { quick_check?: string }
        | undefined;
      if (quickCheck?.quick_check !== 'ok') {
        throw new Error(
          `Falha na verificação rápida de integridade (PRAGMA quick_check) em "${this.dbPath}".`
        );
      }

      const tableRows = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>;
      const existingTables = new Set(tableRows.map((r) => r.name));
      const missingCore = REQUIRED_CORE_TABLES.filter((t) => !existingTables.has(t));

      if (missingCore.length > 0) {
        throw new Error(
          `Esquema SQLite incompleto em "${this.dbPath}". Tabelas obrigatórias ausentes: ${missingCore.join(', ')}.`
        );
      }
    } catch (err: any) {
      throw new Error(
        `[SQLITE_SCHEMA_ERROR] Falha ao validar banco SQLite "${this.dbPath}": ${err?.message || err}`
      );
    }
  }

  /**
   * Consulta somente-leitura do contexto de quiosque + guarda-sol para validação segura de QR Code.
   * Nunca cria quiosques ou guarda-sóis automaticamente e não expõe dados pessoais.
   */
  async getQrValidationContext(params: {
    kioskId: string;
    umbrellaId?: string;
    umbrellaNumber?: number;
  }): Promise<import('./IOperationsStorage.js').QrValidationLookupRecord | null> {
    const cleanKioskId = String(params.kioskId || '').trim();
    if (!cleanKioskId) return null;

    const kioskRow = this.db
      .prepare(
        'SELECT id, code, name, beach, city, state, region, status, total_umbrellas, deleted_at FROM kiosks WHERE id = ?'
      )
      .get(cleanKioskId) as any;

    if (!kioskRow) {
      return null;
    }

    let umbrellaRow: any = null;
    if (params.umbrellaId) {
      umbrellaRow = this.db
        .prepare(
          'SELECT umbrella_id, umbrella_number, qr_version, qr_active, status FROM umbrellas WHERE kiosk_id = ? AND umbrella_id = ?'
        )
        .get(cleanKioskId, params.umbrellaId.trim());
    } else if (typeof params.umbrellaNumber === 'number' && Number.isInteger(params.umbrellaNumber)) {
      umbrellaRow = this.db
        .prepare(
          'SELECT umbrella_id, umbrella_number, qr_version, qr_active, status FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?'
        )
        .get(cleanKioskId, params.umbrellaNumber);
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

  /**
   * Atualiza status ativo ou rotaciona versão do QR Code preservando umbrella_id permanente.
   */
  async updateUmbrellaQrSecurity(params: {
    kioskId: string;
    umbrellaNumber: number;
    qrActive?: boolean;
    rotateVersion?: boolean;
  }): Promise<UmbrellaSession | null> {
    const cleanKioskId = String(params.kioskId || '').trim();
    const num = Number(params.umbrellaNumber);
    if (!cleanKioskId || !Number.isInteger(num) || num <= 0) return null;

    return this.runInTransaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?')
        .get(cleanKioskId, num) as any;
      if (!existing) return null;

      const currentVersion = existing.qr_version !== undefined && existing.qr_version !== null ? Number(existing.qr_version) : 1;
      const currentActive = existing.qr_active !== undefined && existing.qr_active !== null ? Number(existing.qr_active) !== 0 : true;
      const nextVersion = params.rotateVersion ? currentVersion + 1 : currentVersion;
      const nextActive = params.qrActive !== undefined ? (params.qrActive ? 1 : 0) : (currentActive ? 1 : 0);
      const permanentId = existing.umbrella_id || this.generatePermanentUmbrellaId();
      const now = Date.now();

      this.db
        .prepare(
          'UPDATE umbrellas SET umbrella_id = ?, qr_version = ?, qr_active = ?, updated_at = ? WHERE kiosk_id = ? AND umbrella_number = ?'
        )
        .run(permanentId, nextVersion, nextActive, now, cleanKioskId, num);

      const updated = this.db
        .prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?')
        .get(cleanKioskId, num) as any;
      return updated ? this.mapRowToUmbrella(updated) : null;
    });
  }

  /**
   * Atualiza com segurança a quantidade de guarda-sóis de um quiosque:
   * - Cria novos registros apenas para numerações inéditas (1..totalUmbrellas), com umbrella_id e QR v1 ativos.
   * - Preserva integralmente umbrella_id, qr_version, qr_active e qr_code_hash dos guarda-sóis já existentes.
   * - Bloqueia redução abaixo do maior guarda-sol com comanda ativa.
   */
  async updateTotalUmbrellas(params: {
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

    const createdCount = this.runInTransaction(() => {
      const kioskRow = this.db
        .prepare('SELECT id, total_umbrellas, deleted_at FROM kiosks WHERE id = ?')
        .get(cleanKioskId) as any;
      if (!kioskRow || kioskRow.deleted_at) {
        throw new Error('QUIOSQUE_NAO_ENCONTRADO');
      }

      const prevTotal = Number(kioskRow.total_umbrellas || 0);
      const existingRows = this.db
        .prepare('SELECT umbrella_number, umbrella_id, status FROM umbrellas WHERE kiosk_id = ? ORDER BY umbrella_number ASC')
        .all(cleanKioskId) as any[];

      const existingByNum = new Map<number, { umbrellaId: string | null; status: string }>();
      let highestOccupiedAboveLimit = 0;

      for (const row of existingRows) {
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

      const backfillIdStmt = this.db.prepare(
        "UPDATE umbrellas SET umbrella_id = ?, updated_at = ? WHERE kiosk_id = ? AND umbrella_number = ? AND (umbrella_id IS NULL OR TRIM(umbrella_id) = '')"
      );
      const insertStmt = this.db.prepare(`
        INSERT INTO umbrellas (
          kiosk_id, umbrella_number, umbrella_id, qr_code_hash, qr_version, qr_active,
          status, location_enabled, people_count, limit_mode, spending_limit, updated_at
        ) VALUES (?, ?, ?, ?, 1, 1, 'Livre', 1, 2, 'per_person', 150, ?)
        ON CONFLICT(kiosk_id, umbrella_number) DO NOTHING
      `);

      for (let num = 1; num <= nextTotal; num++) {
        const existing = existingByNum.get(num);
        if (existing) {
          if (!existing.umbrellaId || !existing.umbrellaId.trim()) {
            backfillIdStmt.run(this.generatePermanentUmbrellaId(), now, cleanKioskId, num);
          }
          continue;
        }

        const umbrellaId = this.generatePermanentUmbrellaId();
        const qrHash = crypto
          .createHash('sha256')
          .update(`${cleanKioskId}-${umbrellaId}-${num}-${now}`)
          .digest('hex')
          .slice(0, 16);

        const info = insertStmt.run(cleanKioskId, num, umbrellaId, qrHash, now);
        if (info.changes > 0) {
          newlyCreated++;
        }
      }

      this.db
        .prepare('UPDATE kiosks SET total_umbrellas = ?, updated_at = ? WHERE id = ?')
        .run(nextTotal, now, cleanKioskId);

      void this.recordAuditLog({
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

  async getKioskBillingMetadata(kioskId: string): Promise<KioskBillingMetadata | null> {
    const cleanId = String(kioskId || '').trim();
    if (!cleanId) return null;
    const row = this.db
      .prepare(
        `SELECT id, commission_percentage, billing_frequency, billing_started_at, billing_status,
                monthly_billing_eligible_at, monthly_eligibility_reviewed_at, settlement_mode,
                status, deleted_at, created_at
         FROM kiosks
         WHERE id = ?`
      )
      .get(cleanId) as any;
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

  async listKioskIdsForBilling(options?: {
    periodStartDate?: string;
    periodEndDate?: string;
  }): Promise<string[]> {
    const start = options?.periodStartDate?.trim();
    const end = options?.periodEndDate?.trim();

    if (start && end) {
      const rows = this.db
        .prepare(
          `SELECT id FROM kiosks WHERE deleted_at IS NULL
           UNION
           SELECT DISTINCT kiosk_id AS id FROM daily_closings WHERE date >= ? AND date <= ?
           ORDER BY id ASC`
        )
        .all(start, end) as Array<{ id: string }>;
      return rows.map((r) => String(r.id));
    }

    const rows = this.db
      .prepare('SELECT id FROM kiosks WHERE deleted_at IS NULL ORDER BY id ASC')
      .all() as Array<{ id: string }>;
    return rows.map((r) => String(r.id));
  }

  async upsertBillingCycleAtomic(params: UpsertBillingCycleParams): Promise<UpsertBillingCycleOutcome> {
    const cleanKioskId = String(params.kioskId || '').trim();
    const cleanCycleKey = String(params.cycleKey || '').trim();
    if (!cleanKioskId || !cleanCycleKey) {
      throw new Error('kioskId e cycleKey são obrigatórios para consolidar ciclo de cobrança.');
    }

    return this.runInTransaction(() => {
      const kioskRow = this.db
        .prepare(
          `SELECT id, commission_percentage, billing_frequency, billing_started_at, billing_status,
                  monthly_billing_eligible_at, monthly_eligibility_reviewed_at, settlement_mode,
                  status, deleted_at, created_at
           FROM kiosks
           WHERE id = ?`
        )
        .get(cleanKioskId) as any;

      if (!kioskRow) {
        throw new Error(`Quiosque "${cleanKioskId}" não encontrado para geração de ciclo.`);
      }

      const existingCycle = this.db
        .prepare('SELECT * FROM kiosk_billing_cycles WHERE kiosk_id = ? AND cycle_key = ?')
        .get(cleanKioskId, cleanCycleKey) as any;

      if (!existingCycle) {
        const overlapCycle = this.db
          .prepare(
            `SELECT cycle_key, period_start_date, period_end_date
             FROM kiosk_billing_cycles
             WHERE kiosk_id = ?
               AND status != 'cancelado'
               AND period_start_date <= ?
               AND period_end_date >= ?
             LIMIT 1`
          )
          .get(cleanKioskId, params.periodEndDate, params.periodStartDate) as any;

        if (overlapCycle) {
          throw new Error(
            `Conflito de período de cobrança: já existe ciclo (${overlapCycle.cycle_key}: ${overlapCycle.period_start_date} a ${overlapCycle.period_end_date}) sobrepondo ${params.periodStartDate} a ${params.periodEndDate}.`
          );
        }

        const linkedClosingConflict = this.db
          .prepare(
            `SELECT id, billing_cycle_id
             FROM daily_closings
             WHERE kiosk_id = ?
               AND date >= ?
               AND date <= ?
               AND billing_cycle_id IS NOT NULL
             LIMIT 1`
          )
          .get(cleanKioskId, params.periodStartDate, params.periodEndDate) as any;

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

      const closingRows = (existingCycle
        ? this.db
            .prepare(
              `SELECT id, date, day_sales_subtotal, day_tips_collected, payment_status,
                      settlement_mode, split_reference_id, billing_cycle_id, closed_at
               FROM daily_closings
               WHERE kiosk_id = ?
                 AND ((date >= ? AND date <= ? AND billing_cycle_id IS NULL) OR billing_cycle_id = ?)
               ORDER BY closed_at ASC, id ASC`
            )
            .all(cleanKioskId, params.periodStartDate, params.periodEndDate, existingCycle.id)
        : this.db
            .prepare(
              `SELECT id, date, day_sales_subtotal, day_tips_collected, payment_status,
                      settlement_mode, split_reference_id, billing_cycle_id, closed_at
               FROM daily_closings
               WHERE kiosk_id = ?
                 AND date >= ?
                 AND date <= ?
                 AND billing_cycle_id IS NULL
               ORDER BY closed_at ASC, id ASC`
            )
            .all(cleanKioskId, params.periodStartDate, params.periodEndDate)) as any[];

      let salesCount = 0;
      let productsSubtotalCents = 0;
      let tipsExcludedCents = 0;
      let cancelledExcludedCount = 0;
      let cancelledExcludedCents = 0;
      let splitEligibleSubtotalCents = 0;
      const closingIdsToLink: string[] = [];

      for (const r of closingRows) {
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
        const paymentRows = this.db
          .prepare(
            `SELECT amount, paid_at
             FROM kiosk_billing_payments
             WHERE cycle_id = ? AND status = 'confirmado'`
          )
          .all(existingCycle.id) as Array<{ amount: number; paid_at: number }>;
        for (const p of paymentRows) {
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
        this.db
          .prepare(
            `INSERT INTO kiosk_billing_cycles (
              id, kiosk_id, cycle_key, billing_frequency,
              period_start_date, period_end_date, period_start_ms, period_end_ms,
              issued_date, issued_at, due_date, due_at,
              sales_count, products_subtotal, tips_excluded_total,
              cancelled_excluded_count, cancelled_excluded_total,
              commission_percentage, gross_commission_due, already_split_amount,
              net_commission_due, paid_amount, remaining_amount,
              status, settlement_mode, paid_at, suspended_at, notes, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
          )
          .run(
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
            productsSubtotal,
            tipsExcludedTotal,
            cancelledExcludedCount,
            cancelledExcludedCents === 0 ? 0 : cancelledExcludedTotal,
            commissionPct,
            grossCommissionDue,
            alreadySplitAmount,
            netCommissionDue,
            paidAmount,
            remainingAmount,
            nextStatus,
            settlementMode,
            nextPaidAt,
            nextNotes,
            nowMs,
            nowMs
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
          this.db
            .prepare(
              `UPDATE kiosk_billing_cycles
               SET sales_count = ?,
                   products_subtotal = ?,
                   tips_excluded_total = ?,
                   cancelled_excluded_count = ?,
                   cancelled_excluded_total = ?,
                   commission_percentage = ?,
                   gross_commission_due = ?,
                   already_split_amount = ?,
                   net_commission_due = ?,
                   paid_amount = ?,
                   remaining_amount = ?,
                   status = ?,
                   settlement_mode = ?,
                   paid_at = ?,
                   notes = ?,
                   updated_at = ?
               WHERE id = ?`
            )
            .run(
              salesCount,
              productsSubtotal,
              tipsExcludedTotal,
              cancelledExcludedCount,
              cancelledExcludedTotal,
              commissionPct,
              grossCommissionDue,
              alreadySplitAmount,
              netCommissionDue,
              paidAmount,
              remainingAmount,
              nextStatus,
              settlementMode,
              nextPaidAt,
              nextNotes,
              nowMs,
              cycleId
            );
          updated = true;
        }
      }

      if (closingIdsToLink.length > 0) {
        const placeholders = closingIdsToLink.map(() => '?').join(', ');
        this.db
          .prepare(
            `UPDATE daily_closings
             SET billing_cycle_id = ?
             WHERE kiosk_id = ? AND billing_cycle_id IS NULL AND id IN (${placeholders})`
          )
          .run(cycleId, cleanKioskId, ...closingIdsToLink);
        if (!created) updated = true;
      }

      const savedRow = this.db
        .prepare('SELECT * FROM kiosk_billing_cycles WHERE id = ?')
        .get(cycleId) as any;

      return {
        cycle: this.mapRowToBillingCycle(savedRow),
        created,
        updated,
        linkedClosingIds: closingIdsToLink,
        kioskBillingFrequency,
        monthlyBillingEligibleAt,
        monthlyEvaluationEligible,
      };
    });
  }

  async recalculateBillingCycleStatusesAtomic(params?: {
    kioskId?: string;
    cycleKey?: string;
    asOfDate?: string;
    asOfMs?: number;
    syncKioskBillingStatus?: boolean;
  }): Promise<RefreshBillingCycleStatusesOutcome> {
    const nowMs = params?.asOfMs ?? Date.now();
    const asOfDate = params?.asOfDate?.trim() || getBrazilDateStr(nowMs);

    return this.runInTransaction(() => {
      let sql = "SELECT * FROM kiosk_billing_cycles WHERE status != 'cancelado'";
      const queryParams: any[] = [];

      if (params?.kioskId) {
        sql += ' AND kiosk_id = ?';
        queryParams.push(params.kioskId.trim());
      }
      if (params?.cycleKey) {
        sql += ' AND cycle_key = ?';
        queryParams.push(params.cycleKey.trim());
      }
      sql += ' ORDER BY period_start_date ASC, id ASC';

      const rows = this.db.prepare(sql).all(...queryParams) as any[];
      let updatedCount = 0;
      const resultCycles: KioskBillingCycleRecord[] = [];

      for (const row of rows) {
        const paymentRows = this.db
          .prepare(
            "SELECT amount, paid_at FROM kiosk_billing_payments WHERE cycle_id = ? AND status = 'confirmado'"
          )
          .all(row.id) as Array<{ amount: number; paid_at: number }>;

        let paidCents = 0;
        let latestPaymentAt: number | null = null;
        for (const p of paymentRows) {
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
          this.db
            .prepare(
              `UPDATE kiosk_billing_cycles
               SET paid_amount = ?,
                   remaining_amount = ?,
                   status = ?,
                   paid_at = ?,
                   updated_at = ?
               WHERE id = ?`
            )
            .run(paidAmount, remainingAmount, nextStatus, nextPaidAt, nowMs, row.id);
          updatedCount += 1;
          const refreshed = this.db
            .prepare('SELECT * FROM kiosk_billing_cycles WHERE id = ?')
            .get(row.id) as any;
          resultCycles.push(this.mapRowToBillingCycle(refreshed));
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
          const kioskRow = this.db
            .prepare('SELECT id, billing_status, status FROM kiosks WHERE id = ?')
            .get(kId) as { id: string; billing_status: string | null; status: string } | undefined;
          if (!kioskRow || kioskRow.billing_status === 'suspenso_inadimplencia' || kioskRow.status === 'suspenso') {
            continue;
          }
          const allKioskCycles = (
            this.db
              .prepare("SELECT * FROM kiosk_billing_cycles WHERE kiosk_id = ? AND status != 'cancelado'")
              .all(kId) as any[]
          ).map((r) => this.mapRowToBillingCycle(r));
          const rawAggregate = resolveKioskAggregateBillingStatus(allKioskCycles, asOfDate);
          const safePreSuspensionStatus: KioskBillingStatus =
            rawAggregate === 'suspenso_inadimplencia' ? 'em_atraso' : rawAggregate;
          if ((kioskRow.billing_status || 'regular') !== safePreSuspensionStatus) {
            this.db
              .prepare('UPDATE kiosks SET billing_status = ? WHERE id = ?')
              .run(safePreSuspensionStatus, kId);
          }
        }
      }

      return {
        evaluatedCount: rows.length,
        updatedCount,
        cycles: resultCycles,
      };
    });
  }

  async getBillingCycles(filters?: {
    kioskId?: string;
    cycleKey?: string;
    status?: BillingCycleStatus;
    limit?: number;
  }): Promise<KioskBillingCycleRecord[]> {
    let sql = 'SELECT * FROM kiosk_billing_cycles WHERE 1=1';
    const params: any[] = [];

    if (filters?.kioskId) {
      sql += ' AND kiosk_id = ?';
      params.push(filters.kioskId.trim());
    }
    if (filters?.cycleKey) {
      sql += ' AND cycle_key = ?';
      params.push(filters.cycleKey.trim());
    }
    if (filters?.status) {
      sql += ' AND status = ?';
      params.push(filters.status);
    }

    const limit = Math.min(Math.max(1, Number(filters?.limit || 100)), 500);
    sql += ' ORDER BY period_start_date DESC, created_at DESC LIMIT ?';
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as any[];
    return rows.map((r) => this.mapRowToBillingCycle(r));
  }

  async getBillingCycleById(cycleId: string): Promise<KioskBillingCycleRecord | null> {
    const cleanId = String(cycleId || '').trim();
    if (!cleanId) return null;
    const row = this.db
      .prepare('SELECT * FROM kiosk_billing_cycles WHERE id = ?')
      .get(cleanId) as any;
    return row ? this.mapRowToBillingCycle(row) : null;
  }

  async getBillingCycleByKioskAndKey(
    kioskId: string,
    cycleKey: string
  ): Promise<KioskBillingCycleRecord | null> {
    const cleanKiosk = String(kioskId || '').trim();
    const cleanKey = String(cycleKey || '').trim();
    if (!cleanKiosk || !cleanKey) return null;
    const row = this.db
      .prepare('SELECT * FROM kiosk_billing_cycles WHERE kiosk_id = ? AND cycle_key = ?')
      .get(cleanKiosk, cleanKey) as any;
    return row ? this.mapRowToBillingCycle(row) : null;
  }

  async getBillingCycleClosings(cycleId: string): Promise<BillingCycleClosingItem[]> {
    const cleanId = String(cycleId || '').trim();
    if (!cleanId) return [];
    const rows = this.db
      .prepare(
        `SELECT id, date, umbrella_number, day_sales_subtotal, day_tips_collected,
                commission_percentage, commission_due, payment_status, settlement_mode,
                split_reference_id, closed_at
         FROM daily_closings
         WHERE billing_cycle_id = ?
         ORDER BY closed_at ASC, id ASC`
      )
      .all(cleanId) as any[];

    return rows.map((r) => ({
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

  private getConfirmedPaymentTotalsSync(cycleId: string): {
    paidCents: number;
    latestPaymentAt: number | null;
  } {
    const paymentRows = this.db
      .prepare(
        "SELECT amount, paid_at FROM kiosk_billing_payments WHERE cycle_id = ? AND status = 'confirmado'"
      )
      .all(cycleId) as Array<{ amount: number; paid_at: number }>;

    let paidCents = 0;
    let latestPaymentAt: number | null = null;
    for (const p of paymentRows) {
      paidCents += Math.max(0, toCents(Number(p.amount || 0)));
      const pTime = Number(p.paid_at || 0);
      if (pTime > 0 && (latestPaymentAt === null || pTime > latestPaymentAt)) {
        latestPaymentAt = pTime;
      }
    }
    return { paidCents, latestPaymentAt };
  }

  async findDelinquentKiosksEligibleForSuspension(params?: {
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
      kioskSql += ' AND id = ?';
      kioskParams.push(params.kioskId.trim());
    }
    kioskSql += ' ORDER BY name ASC, id ASC';

    const kioskRows = this.db.prepare(kioskSql).all(...kioskParams) as any[];
    const results: DelinquentKioskEligibility[] = [];

    for (const kRow of kioskRows) {
      const cycleRows = this.db
        .prepare(
          `SELECT * FROM kiosk_billing_cycles
           WHERE kiosk_id = ? AND status != 'cancelado'
           ORDER BY due_date ASC, id ASC`
        )
        .all(kRow.id) as any[];

      const eligibleCycles: DelinquentCycleSummary[] = [];
      let totalRemainingCents = 0;
      let maxDaysPastDue = 0;
      let oldestDueDate = '';

      for (const cRow of cycleRows) {
        const { paidCents } = this.getConfirmedPaymentTotalsSync(String(cRow.id));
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

  async suspendKioskForDelinquencyAtomic(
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

    return this.runInTransaction(() => {
      const kioskRow = this.db
        .prepare('SELECT * FROM kiosks WHERE id = ? AND deleted_at IS NULL')
        .get(cleanKioskId) as any;
      if (!kioskRow) {
        throw new Error(`Quiosque "${cleanKioskId}" não encontrado.`);
      }

      const prevStatus = String(kioskRow.status || 'ativo');
      const prevBillingStatus = (kioskRow.billing_status || 'regular') as KioskBillingStatus;

      const cycleRows = this.db
        .prepare(
          `SELECT * FROM kiosk_billing_cycles
           WHERE kiosk_id = ? AND status != 'cancelado'
           ORDER BY due_date ASC, id ASC`
        )
        .all(cleanKioskId) as any[];

      const eligibleIds: string[] = [];
      const eligibleKeys: string[] = [];
      let totalRemainingCents = 0;
      let maxDaysPastDue = 0;

      for (const cRow of cycleRows) {
        const { paidCents } = this.getConfirmedPaymentTotalsSync(String(cRow.id));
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
          eligibleIds.push(String(cRow.id));
          eligibleKeys.push(String(cRow.cycle_key));
          totalRemainingCents += remainingCents;
          const daysPastDue = calculateDaysPastDue(dueDate, asOfDate);
          if (daysPastDue > maxDaysPastDue) maxDaysPastDue = daysPastDue;
        }
      }

      if (eligibleIds.length === 0) {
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
      for (const cycleId of eligibleIds) {
        const currentCycleRow = this.db
          .prepare('SELECT * FROM kiosk_billing_cycles WHERE id = ?')
          .get(cycleId) as any;
        const { paidCents } = this.getConfirmedPaymentTotalsSync(cycleId);
        const netCents = Math.max(0, toCents(Number(currentCycleRow.net_commission_due || 0)));
        const paidAmount = fromCents(paidCents);
        const remainingAmount = fromCents(Math.max(0, netCents - paidCents));

        if (
          String(currentCycleRow.status) !== 'inadimplente_suspenso' ||
          toCents(Number(currentCycleRow.paid_amount || 0)) !== paidCents ||
          toCents(Number(currentCycleRow.remaining_amount || 0)) !== Math.max(0, netCents - paidCents)
        ) {
          this.db
            .prepare(
              `UPDATE kiosk_billing_cycles
               SET paid_amount = ?,
                   remaining_amount = ?,
                   status = 'inadimplente_suspenso',
                   suspended_at = COALESCE(suspended_at, ?),
                   paid_at = NULL,
                   updated_at = ?
               WHERE id = ?`
            )
            .run(paidAmount, remainingAmount, nowMs, nowMs, cycleId);
          if (String(currentCycleRow.status) !== 'inadimplente_suspenso') {
            anyCycleTransitioned = true;
          }
        }
        const refreshed = this.db
          .prepare('SELECT * FROM kiosk_billing_cycles WHERE id = ?')
          .get(cycleId) as any;
        suspendedCycles.push(this.mapRowToBillingCycle(refreshed));
      }

      const totalOverdueRemaining = fromCents(totalRemainingCents);
      const reasonText =
        params.justification?.trim() ||
        `Suspensão operacional por inadimplência (${maxDaysPastDue} dias corridos após o vencimento; ciclos: ${eligibleKeys.join(', ')}; saldo vencido: R$ ${totalOverdueRemaining.toFixed(2)}).`;

      if (!alreadySuspendedForDelinquency) {
        if (prevStatus === 'ativo') {
          // Mantém suspended_by_admin_id = NULL na suspensão por inadimplência para distinguir de bloqueio administrativo manual
          this.db
            .prepare(
              `UPDATE kiosks
               SET status = 'suspenso',
                   billing_status = 'suspenso_inadimplencia',
                   suspension_reason = ?,
                   suspended_at = ?,
                   suspended_by_admin_id = NULL,
                   updated_at = ?
               WHERE id = ?`
            )
            .run(reasonText, nowMs, nowMs, cleanKioskId);
        } else {
          // Quiosque já estava suspenso manualmente por admin: apenas sinaliza billing_status preservando suspended_by_admin_id
          this.db
            .prepare(
              `UPDATE kiosks
               SET billing_status = 'suspenso_inadimplencia',
                   updated_at = ?
               WHERE id = ?`
            )
            .run(nowMs, cleanKioskId);
        }

        const actorId = params.performedByAdminId?.trim() || 'system_billing_delinquency';
        const actorName = params.performedByAdminName?.trim() || 'Motor de Inadimplência PraiaPay';
        const actorEmail = params.performedByAdminEmail?.trim() || 'cobranca@praiapay.local';

        const adminAuditId = `audit_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        this.db
          .prepare(
            `INSERT INTO admin_audit_log (
              id, admin_id, admin_name, admin_email, target_type, target_id,
              action, previous_state, new_state, justification, ip_address, user_agent, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            adminAuditId,
            actorId,
            actorName,
            maskEmail(actorEmail) || 'cobranca@praiapay.local',
            'kiosk',
            cleanKioskId,
            'suspend_kiosk_delinquency',
            this.sanitizeAuditState({ status: prevStatus, billingStatus: prevBillingStatus }),
            this.sanitizeAuditState({
              status: 'suspenso',
              billingStatus: 'suspenso_inadimplencia',
              cycles: eligibleKeys,
              totalOverdueRemaining,
              maxDaysPastDue,
            }),
            sanitizeAuditValue(reasonText),
            null,
            null,
            nowMs
          );

        const opAuditId = `audit_op_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        this.db
          .prepare(
            `INSERT INTO attendant_audit_log (
              id, kiosk_id, attendant_id, operator_id, action, device_id, ip_address, details, timestamp
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            opAuditId,
            cleanKioskId,
            null,
            actorId,
            'kiosk_suspended_delinquency',
            null,
            null,
            sanitizeAuditValue(
              JSON.stringify({
                cycles: eligibleKeys,
                totalOverdueRemaining,
                maxDaysPastDue,
                asOfDate,
                reason: reasonText,
              })
            ),
            nowMs
          );
      }

      const updatedKiosk = this.db
        .prepare('SELECT status, billing_status, suspension_reason FROM kiosks WHERE id = ?')
        .get(cleanKioskId) as any;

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

  private evaluateKioskRegularizationInTxSync(params: {
    kioskId: string;
    asOfDate: string;
    nowMs: number;
    suspensionDays: number;
    performedByAdminId?: string | null;
    performedByAdminName?: string | null;
    performedByAdminEmail?: string | null;
    justification?: string;
  }): ReactivateKioskDelinquencyOutcome {
    const kioskRow = this.db
      .prepare('SELECT * FROM kiosks WHERE id = ? AND deleted_at IS NULL')
      .get(params.kioskId) as any;
    if (!kioskRow) {
      throw new Error(`Quiosque "${params.kioskId}" não encontrado.`);
    }

    const prevStatus = String(kioskRow.status || 'ativo');
    const prevBillingStatus = (kioskRow.billing_status || 'regular') as KioskBillingStatus;
    const hasManualAdminHold = Boolean(kioskRow.suspended_by_admin_id);

    const cycleRows = this.db
      .prepare(
        `SELECT * FROM kiosk_billing_cycles
         WHERE kiosk_id = ? AND status != 'cancelado'
         ORDER BY period_start_date ASC, id ASC`
      )
      .all(params.kioskId) as any[];

    let remainingDelinquentCyclesCount = 0;
    const updatedCycles: KioskBillingCycleRecord[] = [];
    const aggregateInputs: Array<{
      status: string;
      remainingAmount: number;
      dueDate: string;
      issuedDate?: string;
    }> = [];

    for (const row of cycleRows) {
      const { paidCents, latestPaymentAt } = this.getConfirmedPaymentTotalsSync(String(row.id));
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
        this.db
          .prepare(
            `UPDATE kiosk_billing_cycles
             SET paid_amount = ?,
                 remaining_amount = ?,
                 status = ?,
                 paid_at = ?,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(paidAmount, remainingAmount, resolvedStatus, nextPaidAt, params.nowMs, row.id);
        const refreshed = this.db
          .prepare('SELECT * FROM kiosk_billing_cycles WHERE id = ?')
          .get(row.id) as any;
        updatedCycles.push(this.mapRowToBillingCycle(refreshed));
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
        this.db
          .prepare(
            `UPDATE kiosks
             SET status = 'ativo',
                 billing_status = ?,
                 suspension_reason = NULL,
                 suspended_at = NULL,
                 suspended_by_admin_id = NULL,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(nextBillingStatus, params.nowMs, params.kioskId);

        reactivated = true;
        newOperationalStatus = 'ativo';
        reason =
          params.justification?.trim() ||
          'Reativação automática após quitação e regularização dos valores vencidos.';

        const actorId = params.performedByAdminId?.trim() || 'system_billing_delinquency';
        const actorName = params.performedByAdminName?.trim() || 'Motor de Regularização PraiaPay';
        const actorEmail = params.performedByAdminEmail?.trim() || 'cobranca@praiapay.local';

        const adminAuditId = `audit_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        this.db
          .prepare(
            `INSERT INTO admin_audit_log (
              id, admin_id, admin_name, admin_email, target_type, target_id,
              action, previous_state, new_state, justification, ip_address, user_agent, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            adminAuditId,
            actorId,
            actorName,
            maskEmail(actorEmail) || 'cobranca@praiapay.local',
            'kiosk',
            params.kioskId,
            'reactivate_kiosk_delinquency_regularized',
            this.sanitizeAuditState({ status: prevStatus, billingStatus: prevBillingStatus }),
            this.sanitizeAuditState({ status: 'ativo', billingStatus: nextBillingStatus }),
            sanitizeAuditValue(reason),
            null,
            null,
            params.nowMs
          );

        const opAuditId = `audit_op_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        this.db
          .prepare(
            `INSERT INTO attendant_audit_log (
              id, kiosk_id, attendant_id, operator_id, action, device_id, ip_address, details, timestamp
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            opAuditId,
            params.kioskId,
            null,
            actorId,
            'kiosk_reactivated_payment_settled',
            null,
            null,
            sanitizeAuditValue(
              JSON.stringify({
                previousBillingStatus: prevBillingStatus,
                newBillingStatus: nextBillingStatus,
                asOfDate: params.asOfDate,
                reason,
              })
            ),
            params.nowMs
          );
      } else {
        if (prevBillingStatus !== nextBillingStatus) {
          this.db
            .prepare('UPDATE kiosks SET billing_status = ?, updated_at = ? WHERE id = ?')
            .run(nextBillingStatus, params.nowMs, params.kioskId);
        }
        reason = hasManualAdminHold
          ? 'Débitos regularizados, porém quiosque mantém suspensão administrativa manual.'
          : 'Situação financeira regularizada.';
      }
    } else {
      if (prevBillingStatus !== nextBillingStatus) {
        this.db
          .prepare('UPDATE kiosks SET billing_status = ?, updated_at = ? WHERE id = ?')
          .run(nextBillingStatus, params.nowMs, params.kioskId);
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

  async recordBillingPaymentAtomic(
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

    return this.runInTransaction(() => {
      const existingByKey = this.db
        .prepare('SELECT * FROM kiosk_billing_payments WHERE idempotency_key = ?')
        .get(cleanIdempotencyKey) as any;

      if (existingByKey) {
        if (
          String(existingByKey.cycle_id) !== cleanCycleId ||
          String(existingByKey.kiosk_id) !== cleanKioskId
        ) {
          throw new Error(
            'Chave de idempotência já utilizada para outro ciclo ou quiosque.'
          );
        }
        const cycleRow = this.db
          .prepare('SELECT * FROM kiosk_billing_cycles WHERE id = ?')
          .get(cleanCycleId) as any;
        const kioskRow = this.db
          .prepare('SELECT status, billing_status FROM kiosks WHERE id = ?')
          .get(cleanKioskId) as any;
        const regCheck = this.findDelinquentCyclesCountForKioskSync(
          cleanKioskId,
          asOfDate,
          suspensionDays
        );
        return {
          payment: this.mapRowToBillingPayment(existingByKey),
          cycle: this.mapRowToBillingCycle(cycleRow),
          isDuplicate: true,
          reactivated: false,
          kioskStatus: String(kioskRow?.status || 'ativo'),
          billingStatus: (kioskRow?.billing_status || 'regular') as KioskBillingStatus,
          remainingDelinquentCyclesCount: regCheck,
        };
      }

      const kioskRow = this.db
        .prepare('SELECT * FROM kiosks WHERE id = ? AND deleted_at IS NULL')
        .get(cleanKioskId) as any;
      if (!kioskRow) {
        throw new Error(`Quiosque "${cleanKioskId}" não encontrado.`);
      }

      const cycleRow = this.db
        .prepare('SELECT * FROM kiosk_billing_cycles WHERE id = ? AND kiosk_id = ?')
        .get(cleanCycleId, cleanKioskId) as any;
      if (!cycleRow) {
        throw new Error('Demonstrativo de cobrança não encontrado para este quiosque.');
      }
      if (String(cycleRow.status) === 'cancelado') {
        throw new Error('Não é possível registrar pagamento para um ciclo cancelado.');
      }

      const { paidCents: currentPaidCents } = this.getConfirmedPaymentTotalsSync(cleanCycleId);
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
        const adm = this.db
          .prepare('SELECT id, name, email FROM admin_users WHERE id = ?')
          .get(params.recordedByAdminId.trim()) as
          | { id: string; name?: string; email?: string }
          | undefined;
        if (adm) {
          validRecordedAdminId = adm.id;
          if (!validRecordedAdminName && adm.name) {
            validRecordedAdminName = adm.name;
          }
          if (!resolvedRecordedAdminEmail && adm.email) {
            resolvedRecordedAdminEmail = adm.email;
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
      this.db
        .prepare(
          `INSERT INTO kiosk_billing_payments (
            id, cycle_id, kiosk_id, idempotency_key, amount,
            payment_method, payment_reference, status, paid_at,
            recorded_by_admin_id, recorded_by_admin_name, notes,
            reversed_at, reversal_reason, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'confirmado', ?, ?, ?, ?, NULL, NULL, ?)`
        )
        .run(
          paymentId,
          cleanCycleId,
          cleanKioskId,
          cleanIdempotencyKey,
          amountVal,
          paymentMethod,
          params.paymentReference?.trim() || null,
          paidAtMs,
          validRecordedAdminId,
          validRecordedAdminName,
          params.notes?.trim() || null,
          nowMs
        );

      const regOutcome = this.evaluateKioskRegularizationInTxSync({
        kioskId: cleanKioskId,
        asOfDate,
        nowMs,
        suspensionDays,
        performedByAdminId: validRecordedAdminId || params.recordedByAdminId || null,
        performedByAdminName: validRecordedAdminName,
        performedByAdminEmail: resolvedRecordedAdminEmail,
        justification: `Reativação automática após confirmação do pagamento ${paymentId} no ciclo ${cycleRow.cycle_key}.`,
      });

      const savedPaymentRow = this.db
        .prepare('SELECT * FROM kiosk_billing_payments WHERE id = ?')
        .get(paymentId) as any;
      const updatedCycleRow = this.db
        .prepare('SELECT * FROM kiosk_billing_cycles WHERE id = ?')
        .get(cleanCycleId) as any;

      const auditActorId =
        validRecordedAdminId || params.recordedByAdminId?.trim() || 'system_billing_payment';
      const auditActorName = validRecordedAdminName || 'Sistema PraiaPay';
      const auditActorEmail = resolvedRecordedAdminEmail || 'cobranca@praiapay.local';
      const isFullCycleSettlement = Number(updatedCycleRow?.remaining_amount || 0) === 0;
      const paymentJustification = params.notes?.trim()
        ? `Pagamento ${isFullCycleSettlement ? 'integral' : 'parcial'} de R$ ${amountVal.toFixed(2)} registrado no ciclo ${cycleRow.cycle_key} (${paymentMethod}): ${params.notes.trim()}`
        : `Pagamento ${isFullCycleSettlement ? 'integral' : 'parcial'} de R$ ${amountVal.toFixed(2)} registrado no ciclo ${cycleRow.cycle_key} (${paymentMethod}).`;

      const paymentAuditId = `audit_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
      this.db
        .prepare(
          `INSERT INTO admin_audit_log (
            id, admin_id, admin_name, admin_email, target_type, target_id,
            action, previous_state, new_state, justification, ip_address, user_agent, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          paymentAuditId,
          auditActorId,
          auditActorName,
          maskEmail(auditActorEmail) || 'cobranca@praiapay.local',
          'kiosk',
          cleanKioskId,
          'billing_payment_recorded',
          this.sanitizeAuditState({
            cycleId: cleanCycleId,
            cycleKey: String(cycleRow.cycle_key),
            cycleStatus: prevCycleStatus,
            paidAmount: prevPaidAmount,
            remainingAmount: prevRemainingAmount,
            kioskStatus: prevKioskStatus,
            billingStatus: prevBillingStatus,
          }),
          this.sanitizeAuditState({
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
          }),
          sanitizeAuditValue(paymentJustification),
          params.ipAddress || null,
          null,
          nowMs
        );

      return {
        payment: this.mapRowToBillingPayment(savedPaymentRow),
        cycle: this.mapRowToBillingCycle(updatedCycleRow),
        isDuplicate: false,
        reactivated: regOutcome.reactivated,
        kioskStatus: regOutcome.newOperationalStatus,
        billingStatus: regOutcome.newBillingStatus,
        remainingDelinquentCyclesCount: regOutcome.remainingDelinquentCyclesCount,
      };
    });
  }

  private findDelinquentCyclesCountForKioskSync(
    kioskId: string,
    asOfDate: string,
    suspensionDays: number
  ): number {
    const cycleRows = this.db
      .prepare("SELECT id, status, net_commission_due, due_date FROM kiosk_billing_cycles WHERE kiosk_id = ? AND status != 'cancelado'")
      .all(kioskId) as any[];
    let count = 0;
    for (const c of cycleRows) {
      const { paidCents } = this.getConfirmedPaymentTotalsSync(String(c.id));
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

  async evaluateAndReactivateKioskIfRegularizedAtomic(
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

    return this.runInTransaction(() =>
      this.evaluateKioskRegularizationInTxSync({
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

  async getBillingPayments(filters?: {
    kioskId?: string;
    cycleId?: string;
    status?: BillingPaymentStatus;
    limit?: number;
  }): Promise<KioskBillingPaymentRecord[]> {
    let sql = 'SELECT * FROM kiosk_billing_payments WHERE 1=1';
    const params: any[] = [];

    if (filters?.kioskId) {
      sql += ' AND kiosk_id = ?';
      params.push(filters.kioskId.trim());
    }
    if (filters?.cycleId) {
      sql += ' AND cycle_id = ?';
      params.push(filters.cycleId.trim());
    }
    if (filters?.status) {
      sql += ' AND status = ?';
      params.push(filters.status);
    }

    const limit = Math.min(Math.max(1, Number(filters?.limit || 100)), 500);
    sql += ' ORDER BY paid_at DESC, created_at DESC LIMIT ?';
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as any[];
    return rows.map((r) => this.mapRowToBillingPayment(r));
  }

  async getKioskFinancialHistory(
    kioskId: string,
    options?: { startDate?: string; endDate?: string; limit?: number }
  ): Promise<KioskFinancialHistoryResult> {
    const cleanKioskId = String(kioskId || '').trim();
    const kiosk = this.db
      .prepare('SELECT id FROM kiosks WHERE id = ? AND deleted_at IS NULL')
      .get(cleanKioskId) as { id: string } | undefined;
    if (!kiosk) {
      throw new Error('Quiosque não encontrado.');
    }

    const limit = Math.min(Math.max(1, Number(options?.limit || 200)), 1000);

    let salesSql = 'SELECT * FROM daily_closings WHERE kiosk_id = ?';
    const salesParams: any[] = [cleanKioskId];
    if (options?.startDate) {
      salesSql += ' AND date >= ?';
      salesParams.push(options.startDate.trim());
    }
    if (options?.endDate) {
      salesSql += ' AND date <= ?';
      salesParams.push(options.endDate.trim());
    }
    salesSql += ' ORDER BY closed_at DESC, id DESC LIMIT ?';
    salesParams.push(limit);

    const salesRows = this.db.prepare(salesSql).all(...salesParams) as any[];
    const closingEntriesMap = this.loadPaymentEntriesByClosingIds(salesRows.map((r) => String(r.id)));
    const sales: KioskSalesHistoryItem[] = salesRows.map((r) => {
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

    const receiptsRows = this.db
      .prepare(
        `SELECT id, kiosk_id, umbrella_number, customer_name, subtotal, tip_included,
                tip_amount, total_amount, people_count, amount_per_person, payment_method,
                payment_breakdown_json, pos_amount_received, pos_difference, closed_by_attendant_name, finalized_at
         FROM closed_comanda_receipts
         WHERE kiosk_id = ?
         ORDER BY finalized_at DESC, id DESC
         LIMIT ?`
      )
      .all(cleanKioskId, limit) as any[];
    const receiptEntriesMap = this.loadPaymentEntriesByReceiptIds(receiptsRows.map((r) => String(r.id)));

    const closedReceipts: KioskClosedReceiptHistoryItem[] = receiptsRows.map((r) => {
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

  async listMonthlyBillingEligibleKiosks(params?: {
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
      sql += ' AND id = ?';
      queryParams.push(cleanKioskId);
    }
    sql += ' ORDER BY COALESCE(billing_started_at, created_at) ASC, id ASC';

    const rows = this.db.prepare(sql).all(...queryParams) as any[];
    const items: MonthlyEligibleKioskItem[] = [];

    for (const row of rows) {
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

      const cycleStats = this.db
        .prepare(
          `SELECT status, remaining_amount
           FROM kiosk_billing_cycles
           WHERE kiosk_id = ? AND status != 'cancelado'`
        )
        .all(String(row.id)) as Array<{ status: string; remaining_amount: number }>;

      let overdueOrDelinquentCyclesCount = 0;
      let openBalanceCents = 0;
      for (const c of cycleStats) {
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

  async reviewKioskMonthlyBillingEligibilityAtomic(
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

    return this.runInTransaction(() => {
      const kioskRow = this.db
        .prepare(
          `SELECT id, code, name, billing_frequency, billing_started_at,
                  monthly_billing_eligible_at, monthly_eligibility_reviewed_at,
                  monthly_eligibility_reviewed_by_admin_id, created_at
           FROM kiosks
           WHERE id = ? AND deleted_at IS NULL`
        )
        .get(cleanKioskId) as any;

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

      const adminRow = this.db
        .prepare('SELECT id, name, email, role, active FROM admin_users WHERE id = ?')
        .get(cleanAdminId) as
        | { id: string; name: string; email: string; role: string; active: number }
        | undefined;

      if (adminRow && (!adminRow.active || adminRow.role !== 'superadmin')) {
        throw new Error('Apenas superadministradores ativos podem revisar a periodicidade de cobrança.');
      }

      const actorName = adminRow?.name || params.performedByAdminName?.trim() || 'Superadmin';
      const actorEmail = adminRow?.email || params.performedByAdminEmail?.trim() || 'admin@praiapay.local';

      const previousBillingFrequency: BillingFrequency =
        kioskRow.billing_frequency === 'mensal' ? 'mensal' : 'quinzenal';
      const newBillingFrequency: BillingFrequency =
        params.decision === 'approve_monthly' ? 'mensal' : 'quinzenal';

      this.db
        .prepare(
          `UPDATE kiosks
           SET billing_frequency = ?,
               monthly_eligibility_reviewed_at = ?,
               monthly_eligibility_reviewed_by_admin_id = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(newBillingFrequency, nowMs, cleanAdminId, nowMs, cleanKioskId);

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

      const auditId = `audit_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
      this.db
        .prepare(
          `INSERT INTO admin_audit_log (
            id, admin_id, admin_name, admin_email, target_type, target_id,
            action, previous_state, new_state, justification, ip_address, user_agent, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          auditId,
          cleanAdminId,
          actorName,
          maskEmail(actorEmail) || 'a***@praiapay.local',
          'kiosk',
          cleanKioskId,
          auditAction,
          this.sanitizeAuditState({
            billingFrequency: previousBillingFrequency,
            monthlyEligibilityReviewedAt:
              kioskRow.monthly_eligibility_reviewed_at !== null &&
              kioskRow.monthly_eligibility_reviewed_at !== undefined
                ? Number(kioskRow.monthly_eligibility_reviewed_at)
                : null,
          }),
          this.sanitizeAuditState({
            decision: params.decision,
            billingFrequency: newBillingFrequency,
            monthlyEligibilityReviewedAt: nowMs,
            monthlyEligibilityReviewedByAdminId: cleanAdminId,
          }),
          sanitizeAuditValue(justificationText),
          params.ipAddress || null,
          null,
          nowMs
        );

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

  async runWithBillingSchedulerLock<T>(
    fn: () => Promise<T>
  ): Promise<{ acquired: boolean; result?: T }> {
    const result = await fn();
    return { acquired: true, result };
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

  async upsertBillingNoticeIdempotentAtomic(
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

    return this.runInTransaction(() => {
      const insertRes = this.db
        .prepare(
          `INSERT INTO kiosk_billing_notices (
            id, cycle_id, kiosk_id, notice_type, channel, delivery_status,
            dedup_key, title, message, scheduled_for, sent_at, read_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
          ON CONFLICT(dedup_key) DO NOTHING`
        )
        .run(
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
          nowMs
        );

      if (insertRes.changes > 0) {
        const createdRow = this.db
          .prepare('SELECT * FROM kiosk_billing_notices WHERE id = ?')
          .get(noticeId) as any;
        return {
          notice: this.mapRowToBillingNotice(createdRow),
          created: true,
          claimedForDispatch: Boolean(
            params.claimForDispatch && params.deliveryStatus === 'pendente'
          ),
        };
      }

      const existingRow = this.db
        .prepare('SELECT * FROM kiosk_billing_notices WHERE dedup_key = ?')
        .get(cleanDedupKey) as any;

      if (!existingRow) {
        throw new Error(`Falha ao localizar aviso de cobrança deduplicado "${cleanDedupKey}".`);
      }

      const currentStatus = String(existingRow.delivery_status) as BillingNoticeDeliveryStatus;
      const shouldRetryFailed = Boolean(params.retryIfFailed && currentStatus === 'falhou');
      const shouldRetryUnconfigured = Boolean(
        params.retryIfUnconfigured && currentStatus === 'nao_configurado'
      );

      if (shouldRetryFailed || shouldRetryUnconfigured) {
        const updRes = this.db
          .prepare(
            `UPDATE kiosk_billing_notices
             SET delivery_status = ?,
                 title = ?,
                 message = ?,
                 scheduled_for = ?,
                 sent_at = ?
             WHERE id = ? AND delivery_status = ?`
          )
          .run(
            params.deliveryStatus,
            cleanTitle,
            cleanMessage,
            scheduledFor,
            sentAt,
            String(existingRow.id),
            currentStatus
          );

        if (updRes.changes > 0) {
          const updatedRow = this.db
            .prepare('SELECT * FROM kiosk_billing_notices WHERE id = ?')
            .get(String(existingRow.id)) as any;
          return {
            notice: this.mapRowToBillingNotice(updatedRow),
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

  async updateBillingNoticeDeliveryStatusAtomic(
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

    return this.runInTransaction(() => {
      const updRes = this.db
        .prepare(
          `UPDATE kiosk_billing_notices
           SET delivery_status = ?,
               sent_at = ?
           WHERE id = ?`
        )
        .run(params.deliveryStatus, sentAtVal, cleanId);

      if (updRes.changes === 0) return null;
      const row = this.db
        .prepare('SELECT * FROM kiosk_billing_notices WHERE id = ?')
        .get(cleanId) as any;
      return row ? this.mapRowToBillingNotice(row) : null;
    });
  }

  async listKioskBillingNotices(
    filters?: ListKioskBillingNoticesFilters
  ): Promise<KioskBillingNoticeRecord[]> {
    let sql = 'SELECT * FROM kiosk_billing_notices WHERE 1=1';
    const queryParams: any[] = [];

    if (filters?.kioskId?.trim()) {
      sql += ' AND kiosk_id = ?';
      queryParams.push(filters.kioskId.trim());
    }
    if (filters?.cycleId?.trim()) {
      sql += ' AND cycle_id = ?';
      queryParams.push(filters.cycleId.trim());
    }
    if (filters?.noticeType) {
      sql += ' AND notice_type = ?';
      queryParams.push(filters.noticeType);
    }
    if (filters?.channel) {
      sql += ' AND channel = ?';
      queryParams.push(filters.channel);
    }
    if (filters?.deliveryStatus) {
      sql += ' AND delivery_status = ?';
      queryParams.push(filters.deliveryStatus);
    }
    if (filters?.unreadOnly) {
      sql += ' AND read_at IS NULL';
    }

    const limit = Math.min(Math.max(1, Number(filters?.limit || 100)), 500);
    sql += ' ORDER BY created_at DESC, id DESC LIMIT ?';
    queryParams.push(limit);

    const rows = this.db.prepare(sql).all(...queryParams) as any[];
    return rows.map((r) => this.mapRowToBillingNotice(r));
  }

  async markBillingNoticeAsReadAtomic(params: {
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
    return this.runInTransaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM kiosk_billing_notices WHERE id = ? AND kiosk_id = ?')
        .get(cleanNoticeId, cleanKioskId) as any;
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

      this.db
        .prepare(
          `UPDATE kiosk_billing_notices
           SET read_at = COALESCE(read_at, ?)
           WHERE id = ? AND kiosk_id = ?`
        )
        .run(readAtMs, cleanNoticeId, cleanKioskId);

      const updated = this.db
        .prepare('SELECT * FROM kiosk_billing_notices WHERE id = ? AND kiosk_id = ?')
        .get(cleanNoticeId, cleanKioskId) as any;

      return {
        found: true,
        alreadyRead: false,
        notice: updated ? this.mapRowToBillingNotice(updated) : null,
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

  async createAttendantCall(params: CreateAttendantCallParams): Promise<CreateAttendantCallResult> {
    const cleanKioskId = String(params.kioskId || '').trim();
    const umbrellaNumber = Number(params.umbrellaNumber);
    if (!cleanKioskId) {
      throw new Error('QUIOSQUE_NAO_ENCONTRADO');
    }
    if (!Number.isInteger(umbrellaNumber) || umbrellaNumber <= 0) {
      throw new Error('GUARDA_SOL_INVALIDO');
    }

    return this.runInTransaction(() => {
      const kioskRow = this.db
        .prepare('SELECT id, status, deleted_at FROM kiosks WHERE id = ?')
        .get(cleanKioskId) as any;
      if (!kioskRow || kioskRow.deleted_at) {
        throw new Error('QUIOSQUE_NAO_ENCONTRADO');
      }
      if (String(kioskRow.status || 'ativo').toLowerCase() !== 'ativo') {
        throw new Error('QUIOSQUE_INATIVO');
      }

      const umbRow = this.db
        .prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?')
        .get(cleanKioskId, umbrellaNumber) as any;
      if (!umbRow || umbRow.status === 'Livre') {
        throw new Error('COMANDA_NAO_ATIVA');
      }

      const rowPhoneHash = umbRow.phone_hash || this.computePhoneHash(umbRow.customer_phone);
      if (params.phoneHash && rowPhoneHash && params.phoneHash !== rowPhoneHash) {
        throw new Error('COMANDA_PERTENCE_OUTRO_CLIENTE');
      }

      const existingOpenRows = this.db
        .prepare(
          `SELECT * FROM attendant_calls
           WHERE kiosk_id = ? AND umbrella_number = ? AND status IN ('pendente', 'aceito')
           ORDER BY created_at DESC`
        )
        .all(cleanKioskId, umbrellaNumber) as any[];

      const currentSaleId = umbRow.active_sale_id || null;
      for (const existingOpen of existingOpenRows) {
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
        this.db
          .prepare(
            `UPDATE attendant_calls
             SET status = 'cancelado',
                 cancelled_at = ?
             WHERE id = ? AND status IN ('pendente', 'aceito')`
          )
          .run(Date.now(), existingOpen.id);
      }

      const now = Date.now();
      const callId = `call_${crypto.randomUUID()}`;
      const customerName = String(umbRow.customer_name || '').trim() || 'Cliente';

      try {
        this.db
          .prepare(
            `INSERT INTO attendant_calls (
               id, kiosk_id, umbrella_number, active_sale_id, customer_name,
               phone_hash, status, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, 'pendente', ?)`
          )
          .run(
            callId,
            cleanKioskId,
            umbrellaNumber,
            currentSaleId,
            customerName,
            rowPhoneHash || params.phoneHash || null,
            now
          );

        const inserted = this.db
          .prepare('SELECT * FROM attendant_calls WHERE id = ?')
          .get(callId) as any;
        return {
          call: this.mapRowToAttendantCall(inserted),
          alreadyPending: false,
          alreadyInProgress: false,
        };
      } catch (err: any) {
        const msg = String(err?.message || '');
        if (msg.includes('UNIQUE') || err?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
          const fallback = this.db
            .prepare(
              `SELECT * FROM attendant_calls
               WHERE kiosk_id = ? AND umbrella_number = ? AND status IN ('pendente', 'aceito')
               ORDER BY created_at DESC
               LIMIT 1`
            )
            .get(cleanKioskId, umbrellaNumber) as any;
          if (fallback) {
            return {
              call: this.mapRowToAttendantCall(fallback),
              alreadyPending: fallback.status === 'pendente',
              alreadyInProgress: fallback.status === 'aceito',
            };
          }
        }
        throw err;
      }
    });
  }

  async getPendingAttendantCalls(kioskId: string): Promise<AttendantCallEntry[]> {
    const cleanKioskId = String(kioskId || '').trim();
    if (!cleanKioskId) return [];

    const rows = this.db
      .prepare(
        `SELECT c.*
         FROM attendant_calls c
         JOIN umbrellas u
           ON c.kiosk_id = u.kiosk_id AND c.umbrella_number = u.umbrella_number
         WHERE c.kiosk_id = ?
           AND c.status = 'pendente'
           AND u.status != 'Livre'
           AND (c.active_sale_id IS NULL OR u.active_sale_id IS NULL OR c.active_sale_id = u.active_sale_id)
         ORDER BY c.created_at ASC, c.id ASC`
      )
      .all(cleanKioskId) as any[];
    return rows.map((r) => this.mapRowToAttendantCall(r));
  }

  async getInProgressAttendantCalls(kioskId: string): Promise<AttendantCallEntry[]> {
    const cleanKioskId = String(kioskId || '').trim();
    if (!cleanKioskId) return [];

    const rows = this.db
      .prepare(
        `SELECT c.*
         FROM attendant_calls c
         JOIN umbrellas u
           ON c.kiosk_id = u.kiosk_id AND c.umbrella_number = u.umbrella_number
         WHERE c.kiosk_id = ?
           AND c.status = 'aceito'
           AND u.status != 'Livre'
           AND (c.active_sale_id IS NULL OR u.active_sale_id IS NULL OR c.active_sale_id = u.active_sale_id)
         ORDER BY COALESCE(c.accepted_at, c.created_at) ASC, c.created_at ASC, c.id ASC`
      )
      .all(cleanKioskId) as any[];
    return rows.map((r) => this.mapRowToAttendantCall(r));
  }

  async getActiveComandaAttendantCall(params: {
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
      'kiosk_id = ?',
      'umbrella_number = ?',
      "status IN ('pendente', 'aceito')",
    ];
    const values: any[] = [cleanKioskId, umbrellaNumber];

    if (params.activeSaleId) {
      conditions.push('active_sale_id = ?');
      values.push(params.activeSaleId);
    }
    if (params.phoneHash) {
      conditions.push('(phone_hash = ? OR phone_hash IS NULL)');
      values.push(params.phoneHash);
    }

    const row = this.db
      .prepare(
        `SELECT * FROM attendant_calls
         WHERE ${conditions.join(' AND ')}
         ORDER BY created_at DESC
         LIMIT 1`
      )
      .get(...values) as any;

    return row ? this.mapRowToAttendantCall(row) : null;
  }

  async acceptAttendantCall(params: AcceptAttendantCallParams): Promise<AcceptAttendantCallResult> {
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

    return this.runInTransaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM attendant_calls WHERE id = ? AND kiosk_id = ?')
        .get(cleanCallId, cleanKioskId) as any;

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

      const oldestPending = this.db
        .prepare(
          `SELECT c.id, c.umbrella_number, c.customer_name, c.created_at
           FROM attendant_calls c
           JOIN umbrellas u
             ON c.kiosk_id = u.kiosk_id AND c.umbrella_number = u.umbrella_number
           WHERE c.kiosk_id = ?
             AND c.status = 'pendente'
             AND u.status != 'Livre'
             AND (c.active_sale_id IS NULL OR u.active_sale_id IS NULL OR c.active_sale_id = u.active_sale_id)
           ORDER BY c.created_at ASC, c.id ASC
           LIMIT 1`
        )
        .get(cleanKioskId) as any;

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
      const res = this.db
        .prepare(
          `UPDATE attendant_calls
           SET status = 'aceito',
               accepted_by_attendant_id = ?,
               accepted_by_name = ?,
               accepted_at = ?
           WHERE id = ? AND kiosk_id = ? AND status = 'pendente'`
        )
        .run(cleanAttendantId, cleanAttendantName, now, cleanCallId, cleanKioskId);

      const latest = this.db
        .prepare('SELECT * FROM attendant_calls WHERE id = ? AND kiosk_id = ?')
        .get(cleanCallId, cleanKioskId) as any;

      if (res.changes !== 1 || !latest || latest.status !== 'aceito') {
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
        call: this.mapRowToAttendantCall(latest),
      };
    });
  }

  async closeAttendantCall(params: CloseAttendantCallParams): Promise<CloseAttendantCallResult> {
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

    return this.runInTransaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM attendant_calls WHERE id = ? AND kiosk_id = ?')
        .get(cleanCallId, cleanKioskId) as any;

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
      const res = this.db
        .prepare(
          `UPDATE attendant_calls
           SET status = 'encerrado',
               closed_by_attendant_id = ?,
               closed_by_name = ?,
               closed_at = ?
           WHERE id = ? AND kiosk_id = ? AND status = 'aceito'`
        )
        .run(cleanAttendantId, cleanAttendantName, now, cleanCallId, cleanKioskId);

      const latest = this.db
        .prepare('SELECT * FROM attendant_calls WHERE id = ? AND kiosk_id = ?')
        .get(cleanCallId, cleanKioskId) as any;

      if (res.changes !== 1 || !latest || latest.status !== 'encerrado') {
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
        call: this.mapRowToAttendantCall(latest),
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

    if (params.kioskId && params.umbrellaNumber && Number.isInteger(Number(params.umbrellaNumber))) {
      const umb = this.db
        .prepare(
          `SELECT phone_hash, customer_phone, customer_cpf_hash
           FROM umbrellas
           WHERE kiosk_id = ? AND umbrella_number = ? AND status != 'Livre'
           LIMIT 1`
        )
        .get(params.kioskId, Number(params.umbrellaNumber)) as any;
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

    const clauses: string[] = [];
    const args: any[] = [];
    if (phoneHashes.length > 0) {
      const ph = phoneHashes.map(() => '?').join(', ');
      clauses.push(`(identifier_type = 'phone' AND identifier_hash IN (${ph})) OR phone_hash IN (${ph})`);
      args.push(...phoneHashes, ...phoneHashes);
    }
    if (cpfHashes.length > 0) {
      const ch = cpfHashes.map(() => '?').join(', ');
      clauses.push(`(identifier_type = 'cpf' AND identifier_hash IN (${ch})) OR cpf_hash IN (${ch})`);
      args.push(...cpfHashes, ...cpfHashes);
    }

    const row = this.db
      .prepare(
        `SELECT status, identifier_type, updated_at
         FROM customer_restrictions
         WHERE status IN ('bloqueado', 'suspenso')
           AND (${clauses.join(' OR ')})
         ORDER BY CASE WHEN status = 'bloqueado' THEN 0 ELSE 1 END, updated_at DESC
         LIMIT 1`
      )
      .get(...args) as any;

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
    const normPhone = normalizePhoneDigits(digits);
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

    // 1. Restrições existentes
    const restClauses: string[] = [];
    const restArgs: any[] = [];
    if (phoneHashes.length > 0) {
      const ph = phoneHashes.map(() => '?').join(', ');
      restClauses.push(`(identifier_type = 'phone' AND identifier_hash IN (${ph})) OR phone_hash IN (${ph})`);
      restArgs.push(...phoneHashes, ...phoneHashes);
    }
    if (cpfHash) {
      restClauses.push(`(identifier_type = 'cpf' AND identifier_hash = ?) OR cpf_hash = ?`);
      restArgs.push(cpfHash, cpfHash);
    }
    if (restClauses.length > 0) {
      const restRows = this.db
        .prepare(`SELECT * FROM customer_restrictions WHERE ${restClauses.join(' OR ')} ORDER BY updated_at DESC`)
        .all(...restArgs) as any[];
      for (const row of restRows) {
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
    }

    // 2. Comandas ativas (umbrellas)
    const activeRows = this.db
      .prepare(
        `SELECT u.kiosk_id, k.name AS kiosk_name, u.customer_name, u.customer_phone, u.phone_hash, u.customer_cpf_hash, u.updated_at
         FROM umbrellas u
         LEFT JOIN kiosks k ON k.id = u.kiosk_id
         WHERE u.status != 'Livre'
         ORDER BY u.updated_at DESC
         LIMIT 500`
      )
      .all() as any[];
    for (const row of activeRows) {
      const rowPhoneDigits = row.customer_phone ? normalizePhoneDigits(String(row.customer_phone)) : '';
      const rowPhoneHash =
        row.phone_hash
          ? String(row.phone_hash).toLowerCase()
          : row.customer_phone && !String(row.customer_phone).includes('*')
          ? hashIdentifier(rowPhoneDigits)
          : null;
      const matchesPhone = Boolean(
        (rowPhoneHash && phoneHashes.includes(rowPhoneHash)) ||
          (normPhone.length >= 10 && rowPhoneDigits === normPhone)
      );
      const matchesCpf = Boolean(cpfHash && row.customer_cpf_hash && String(row.customer_cpf_hash).toLowerCase() === cpfHash);
      if (!matchesPhone && !matchesCpf) continue;
      const key = rowPhoneHash ? `phone:${rowPhoneHash}` : `cpf:${row.customer_cpf_hash}`;
      const entry = ensureEntry(key, {
        customerName: row.customer_name || null,
        phoneHash: rowPhoneHash,
        phoneMasked: row.customer_phone ? maskPhoneLGPD(String(row.customer_phone)) : null,
        cpfHash: row.customer_cpf_hash || null,
        lastKioskId: row.kiosk_id || null,
        lastKioskName: row.kiosk_name || row.kiosk_id || null,
        lastActivityAt: Number(row.updated_at),
        source: 'comanda_ativa',
      });
      entry.activeComandasCount += 1;
    }

    // 3. Recibos encerrados
    const recRows = this.db
      .prepare(
        `SELECT r.kiosk_id, k.name AS kiosk_name, r.customer_name, r.customer_phone, r.phone_hash, r.created_at
         FROM closed_comanda_receipts r
         LEFT JOIN kiosks k ON k.id = r.kiosk_id
         ORDER BY r.created_at DESC
         LIMIT 500`
      )
      .all() as any[];
    for (const row of recRows) {
      const rowPhoneDigits = row.customer_phone ? normalizePhoneDigits(String(row.customer_phone)) : '';
      const rowPhoneHash =
        row.phone_hash
          ? String(row.phone_hash).toLowerCase()
          : row.customer_phone && !String(row.customer_phone).includes('*')
          ? hashIdentifier(rowPhoneDigits)
          : null;
      const matchesPhone = Boolean(
        (rowPhoneHash && phoneHashes.includes(rowPhoneHash)) ||
          (normPhone.length >= 10 && rowPhoneDigits === normPhone)
      );
      if (!matchesPhone || !rowPhoneHash) continue;
      const entry = ensureEntry(`phone:${rowPhoneHash}`, {
        customerName: row.customer_name || null,
        phoneHash: rowPhoneHash,
        phoneMasked: row.customer_phone ? maskPhoneLGPD(String(row.customer_phone)) : null,
        lastKioskId: row.kiosk_id || null,
        lastKioskName: row.kiosk_name || row.kiosk_id || null,
        lastActivityAt: Number(row.created_at),
        source: 'historico',
      });
      entry.closedReceiptsCount += 1;
    }

    // 4. Encerramentos sem consumo
    const zeroRows = this.db
      .prepare(
        `SELECT z.kiosk_id, k.name AS kiosk_name, z.customer_name, z.customer_phone, z.phone_hash, z.created_at
         FROM zero_consumption_closings z
         LEFT JOIN kiosks k ON k.id = z.kiosk_id
         ORDER BY z.created_at DESC
         LIMIT 500`
      )
      .all() as any[];
    for (const row of zeroRows) {
      const rowPhoneDigits = row.customer_phone ? normalizePhoneDigits(String(row.customer_phone)) : '';
      const rowPhoneHash =
        row.phone_hash
          ? String(row.phone_hash).toLowerCase()
          : row.customer_phone && !String(row.customer_phone).includes('*')
          ? hashIdentifier(rowPhoneDigits)
          : null;
      const matchesPhone = Boolean(
        (rowPhoneHash && phoneHashes.includes(rowPhoneHash)) ||
          (normPhone.length >= 10 && rowPhoneDigits === normPhone)
      );
      if (!matchesPhone || !rowPhoneHash) continue;
      const entry = ensureEntry(`phone:${rowPhoneHash}`, {
        customerName: row.customer_name || null,
        phoneHash: rowPhoneHash,
        phoneMasked: row.customer_phone ? maskPhoneLGPD(String(row.customer_phone)) : null,
        lastKioskId: row.kiosk_id || null,
        lastKioskName: row.kiosk_name || row.kiosk_id || null,
        lastActivityAt: Number(row.created_at),
        source: 'historico',
      });
      entry.closedReceiptsCount += 1;
    }

    return Array.from(resultsMap.values()).sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
  }

  public async listCustomerRestrictions(
    filters?: ListCustomerRestrictionsFilters
  ): Promise<CustomerRestrictionRecord[]> {
    const conditions: string[] = [];
    const args: any[] = [];

    if (filters?.status && filters.status !== 'todos') {
      conditions.push('status = ?');
      args.push(filters.status);
    }

    if (filters?.query && filters.query.trim()) {
      const digits = filters.query.replace(/\D/g, '');
      if (digits.length >= 10) {
        const pHashes = getPhoneHashCandidates(digits);
        const cHash = digits.length === 11 ? hashIdentifier(normalizeCpfDigits(digits)) : null;
        const ph = pHashes.map(() => '?').join(', ');
        if (cHash) {
          conditions.push(`(identifier_hash IN (${ph}) OR phone_hash IN (${ph}) OR identifier_hash = ? OR cpf_hash = ?)`);
          args.push(...pHashes, ...pHashes, cHash, cHash);
        } else {
          conditions.push(`(identifier_hash IN (${ph}) OR phone_hash IN (${ph}))`);
          args.push(...pHashes, ...pHashes);
        }
      } else {
        conditions.push(`(LOWER(COALESCE(customer_name, '')) LIKE ? OR LOWER(identifier_masked) LIKE ?)`);
        const likeVal = `%${filters.query.trim().toLowerCase()}%`;
        args.push(likeVal, likeVal);
      }
    }

    const limit = Math.min(Math.max(Number(filters?.limit) || 100, 1), 200);
    args.push(limit);

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM customer_restrictions ${whereClause} ORDER BY updated_at DESC LIMIT ?`)
      .all(...args) as any[];

    return rows.map((r) => this.mapRowToCustomerRestriction(r));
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

    return this.runInTransaction(() => {
      const now = Date.now();
      const updatedRecords: CustomerRestrictionRecord[] = [];
      const previousStates: ApplyCustomerRestrictionResult['previousStates'] = [];
      const newStates: ApplyCustomerRestrictionResult['newStates'] = [];

      for (const target of targets) {
        const existing = this.db
          .prepare(`SELECT * FROM customer_restrictions WHERE identifier_type = ? AND identifier_hash = ?`)
          .get(target.identifierType, target.identifierHash) as any;

        const prevStatus: CustomerRestrictionStatus = existing ? (existing.status as CustomerRestrictionStatus) : 'ativo';
        previousStates.push({
          identifierType: target.identifierType,
          identifierMasked: existing?.identifier_masked || target.identifierMasked,
          status: prevStatus,
        });

        const recordId = existing?.id || `crest_${now}_${crypto.randomBytes(4).toString('hex')}`;
        this.db
          .prepare(
            `INSERT INTO customer_restrictions (
               id, identifier_type, identifier_hash, identifier_masked, customer_name,
               phone_hash, phone_masked, cpf_hash, cpf_masked,
               status, reason, updated_by_admin_id, updated_by_admin_name, updated_by_admin_email,
               created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (identifier_type, identifier_hash) DO UPDATE SET
               identifier_masked = excluded.identifier_masked,
               customer_name = COALESCE(excluded.customer_name, customer_restrictions.customer_name),
               phone_hash = COALESCE(excluded.phone_hash, customer_restrictions.phone_hash),
               phone_masked = COALESCE(excluded.phone_masked, customer_restrictions.phone_masked),
               cpf_hash = COALESCE(excluded.cpf_hash, customer_restrictions.cpf_hash),
               cpf_masked = COALESCE(excluded.cpf_masked, customer_restrictions.cpf_masked),
               status = excluded.status,
               reason = excluded.reason,
               updated_by_admin_id = excluded.updated_by_admin_id,
               updated_by_admin_name = excluded.updated_by_admin_name,
               updated_by_admin_email = excluded.updated_by_admin_email,
               updated_at = excluded.updated_at`
          )
          .run(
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
            now
          );

        const saved = this.db
          .prepare(`SELECT * FROM customer_restrictions WHERE identifier_type = ? AND identifier_hash = ?`)
          .get(target.identifierType, target.identifierHash) as any;
        const mapped = this.mapRowToCustomerRestriction(saved);
        updatedRecords.push(mapped);
        newStates.push({
          identifierType: target.identifierType,
          identifierMasked: mapped.identifierMasked,
          status: mapped.status,
        });
      }

      const primaryTarget = targets[0];
      const auditTargetId = `customer_${primaryTarget.identifierType}_${primaryTarget.identifierHash.slice(0, 12)}`;
      const auditId = `audit_${now}_${crypto.randomBytes(4).toString('hex')}`;
      const prevSanitized = this.sanitizeAuditState({ states: previousStates });
      const newSanitized = this.sanitizeAuditState({
        states: newStates,
        status: targetStatus,
        ...(cleanName ? { customerName: cleanName } : {}),
      });

      this.db
        .prepare(
          `INSERT INTO admin_audit_log (
             id, admin_id, admin_name, admin_email, target_type, target_id,
             action, previous_state, new_state, justification, ip_address, user_agent, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          auditId,
          params.adminId,
          params.adminName,
          maskedAdminEmail,
          'customer',
          auditTargetId,
          actionAuditName,
          prevSanitized,
          newSanitized,
          sanitizedReason,
          params.ipAddress || null,
          null,
          now
        );

      return {
        records: updatedRecords,
        status: targetStatus,
        action: params.action,
        previousStates,
        newStates,
        auditLogId: auditId,
      };
    });
  }

  // ==========================================================================
  // MÓDULO FINANCEIRO COMPLETO (TAXAS, HISTÓRICO, RELATÓRIOS E STATUS)
  // ==========================================================================

  async getKioskPaymentRates(kioskId: string): Promise<KioskPaymentModalityRates> {
    const rows = this.db
      .prepare(
        `SELECT modality, fee_percentage, updated_at, updated_by_name
         FROM kiosk_payment_modality_rates
         WHERE kiosk_id = ?`
      )
      .all(kioskId) as Array<{
      modality: string;
      fee_percentage: number;
      updated_at: number;
      updated_by_name: string | null;
    }>;
    const rates: KioskPaymentModalityRates = {
      credito: 0,
      debito: 0,
      pix: 0,
      dinheiro: 0,
      updatedAt: null,
      updatedByName: null,
    };
    let latestUpdatedAt = 0;
    for (const row of rows) {
      if (!isValidPosPaymentModality(row.modality)) continue;
      const pct = Number(row.fee_percentage);
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
        rates[row.modality] = Math.round(pct * 100) / 100;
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

  async getKioskPaymentRateHistory(
    kioskId: string,
    limit: number = 50
  ): Promise<FinancialRateHistoryEntry[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit || 50)));
    const rows = this.db
      .prepare(
        `SELECT id, kiosk_id, modality, previous_fee_percentage, new_fee_percentage,
                changed_by_operator_id, changed_by_name, created_at
         FROM financial_rate_change_history
         WHERE kiosk_id = ?
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(kioskId, safeLimit) as Array<any>;
    return rows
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

  async updateKioskPaymentRates(params: {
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

    const kioskExists = this.db.prepare('SELECT id FROM kiosks WHERE id = ?').get(params.kioskId);
    if (!kioskExists) {
      throw new Error('Quiosque não encontrado.');
    }

    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const existingRows = this.db
        .prepare('SELECT modality, fee_percentage FROM kiosk_payment_modality_rates WHERE kiosk_id = ?')
        .all(params.kioskId) as Array<{ modality: string; fee_percentage: number }>;
      const prevMap = new Map<PosPaymentModality, number>();
      for (const r of existingRows) {
        if (isValidPosPaymentModality(r.modality)) {
          prevMap.set(r.modality, Number(r.fee_percentage || 0));
        }
      }

      const upsertStmt = this.db.prepare(`
        INSERT INTO kiosk_payment_modality_rates (
          kiosk_id, modality, fee_percentage, updated_by_operator_id, updated_by_name, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (kiosk_id, modality) DO UPDATE SET
          fee_percentage = excluded.fee_percentage,
          updated_by_operator_id = excluded.updated_by_operator_id,
          updated_by_name = excluded.updated_by_name,
          updated_at = excluded.updated_at
      `);
      const histStmt = this.db.prepare(`
        INSERT INTO financial_rate_change_history (
          id, kiosk_id, modality, previous_fee_percentage, new_fee_percentage,
          changed_by_operator_id, changed_by_name, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const changes: Array<{ modality: PosPaymentModality; from: number; to: number }> = [];
      for (const mod of POS_PAYMENT_MODALITIES) {
        const prev = prevMap.has(mod) ? prevMap.get(mod)! : 0;
        const next = validated[mod];
        upsertStmt.run(
          params.kioskId,
          mod,
          next,
          params.updatedByOperatorId || null,
          params.updatedByName || 'Proprietário',
          now,
          now
        );
        if (!prevMap.has(mod) || Math.round(prev * 100) !== Math.round(next * 100)) {
          changes.push({ modality: mod, from: prev, to: next });
          histStmt.run(
            `frh_${now}_${mod}_${crypto.randomUUID().slice(0, 8)}`,
            params.kioskId,
            mod,
            prev,
            next,
            params.updatedByOperatorId || null,
            params.updatedByName || 'Proprietário',
            now
          );
        }
      }

      if (changes.length > 0) {
        this.recordAuditLog({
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

      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }

    const [rates, history] = await Promise.all([
      this.getKioskPaymentRates(params.kioskId),
      this.getKioskPaymentRateHistory(params.kioskId, 50),
    ]);
    return { rates, history };
  }

  async getKioskFinancialReport(params: {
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

    const kioskRow = this.db
      .prepare('SELECT id, name, commission_percentage FROM kiosks WHERE id = ?')
      .get(params.kioskId) as { id: string; name: string; commission_percentage?: number } | undefined;
    if (!kioskRow) {
      throw new Error('Quiosque não encontrado.');
    }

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
      WHERE e.kiosk_id = ? AND e.created_at >= ? AND e.created_at <= ?
      ORDER BY e.created_at DESC, e.entry_order ASC
    `;

    const currentRows = this.db
      .prepare(selectSql)
      .all(params.kioskId, range.startMs, range.endMs) as unknown as RawFinancialPaymentRow[];
    const prevRows = this.db
      .prepare(selectSql)
      .all(params.kioskId, range.previousStartMs, range.previousEndMs) as unknown as RawFinancialPaymentRow[];

    return buildFinancialReportFromRows({
      kioskId: params.kioskId,
      kioskName: String(kioskRow.name || params.kioskId),
      commissionPercentage: kioskRow.commission_percentage,
      rates,
      periodPreset: range.preset,
      startDate: range.startDate,
      endDate: range.endDate,
      modalityFilter: params.modality || null,
      statusFilter: params.status || null,
      search: params.search || null,
      currentPeriodRows: currentRows,
      previousPeriodRows: prevRows,
      nowMs,
      limit: params.limit,
    });
  }

  async getKioskFinancialTransactionById(
    kioskId: string,
    entryId: string
  ): Promise<FinancialTransactionEntry | null> {
    const row = this.db
      .prepare(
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
        WHERE e.kiosk_id = ? AND e.id = ?
        LIMIT 1`
      )
      .get(kioskId, entryId) as RawFinancialPaymentRow | undefined;
    if (!row) return null;
    return normalizeRawFinancialRow(row);
  }

  async updateFinancialTransactionStatus(params: {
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

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.db
        .prepare('SELECT * FROM comanda_payment_entries WHERE kiosk_id = ? AND id = ?')
        .get(params.kioskId, params.entryId) as any;
      if (!row) {
        throw new Error('Registro de pagamento não encontrado neste quiosque.');
      }
      const currentStatusRaw = String(row.payment_status || 'confirmado').trim();
      const currentStatus: PaymentEntryStatus = isValidPaymentEntryStatus(currentStatusRaw)
        ? currentStatusRaw
        : 'confirmado';

      if (currentStatus !== params.newStatus) {
        const allowed = ALLOWED_PAYMENT_STATUS_TRANSITIONS[currentStatus] || [];
        if (!allowed.includes(params.newStatus)) {
          throw new Error(
            `Transição de status não permitida: "${currentStatus}" → "${params.newStatus}".`
          );
        }

        this.db
          .prepare(
            `UPDATE comanda_payment_entries
             SET payment_status = ?,
                 status_updated_at = ?,
                 status_updated_by = ?,
                 status_reason = ?,
                 updated_at = ?
             WHERE kiosk_id = ? AND id = ?`
          )
          .run(
            params.newStatus,
            now,
            params.updatedByName || 'Proprietário',
            cleanReason,
            now,
            params.kioskId,
            params.entryId
          );

        this.recordAuditLog({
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
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }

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

  private getSupportEventsForRequestIds(requestIds: string[]): Map<string, KioskSupportRequestEventRecord[]> {
    const map = new Map<string, KioskSupportRequestEventRecord[]>();
    if (requestIds.length === 0) return map;
    const placeholders = requestIds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT * FROM kiosk_support_request_events
         WHERE request_id IN (${placeholders})
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(...requestIds) as any[];
    for (const row of rows) {
      const ev = this.mapSupportRequestEventRow(row);
      const list = map.get(ev.requestId) || [];
      list.push(ev);
      map.set(ev.requestId, list);
    }
    return map;
  }

  private appendSupportRequestEventSqlite(params: {
    requestId: string;
    actorType: KioskSupportActorType;
    actorId: string;
    actorName: string;
    eventType: KioskSupportRequestEventType;
    message?: string | null;
    metadata?: Record<string, unknown> | null;
    createdAt: number;
  }): void {
    const eventId = `ksre_${params.createdAt}_${crypto.randomBytes(4).toString('hex')}`;
    this.db
      .prepare(
        `INSERT INTO kiosk_support_request_events (
           id, request_id, actor_type, actor_id, actor_name, event_type, message, metadata_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        eventId,
        params.requestId,
        params.actorType,
        params.actorId,
        params.actorName,
        params.eventType,
        params.message ? String(params.message).trim().slice(0, 4000) : null,
        params.metadata ? JSON.stringify(params.metadata) : null,
        params.createdAt
      );
  }

  async createKioskSupportRequest(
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

    this.runInTransaction(() => {
      const kioskRow = this.db
        .prepare('SELECT id, name, code FROM kiosks WHERE id = ? AND deleted_at IS NULL')
        .get(cleanKioskId) as any;
      if (!kioskRow) {
        throw new Error('QUIOSQUE_NAO_ENCONTRADO');
      }

      this.db
        .prepare(
          `INSERT INTO kiosk_support_requests (
             id, protocol, kiosk_id, kiosk_name, kiosk_code, owner_operator_id, owner_name,
             request_type, subject, description, proposed_changes_json, previous_snapshot_json,
             status, rejection_reason, admin_unread, owner_unread,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pendente', NULL, 1, 0, ?, ?)`
        )
        .run(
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
          now
        );

      this.appendSupportRequestEventSqlite({
        requestId: id,
        actorType: 'proprietario',
        actorId: String(params.ownerOperatorId),
        actorName: String(params.ownerName || 'Proprietário').slice(0, 128),
        eventType: 'criada',
        message: description,
        metadata: sanitizedChanges ? { requestedFields: Object.keys(sanitizedChanges) } : { requestType },
        createdAt: now,
      });
    });

    void this.recordAuditLog({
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

    const created = await this.getKioskSupportRequestById(id);
    if (!created) {
      throw new Error('Falha ao carregar solicitação criada.');
    }
    return created;
  }

  async listKioskSupportRequestsForKiosk(kioskId: string): Promise<KioskSupportRequestRecord[]> {
    const cleanKioskId = String(kioskId || '').trim();
    if (!cleanKioskId) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM kiosk_support_requests
         WHERE kiosk_id = ?
         ORDER BY created_at DESC`
      )
      .all(cleanKioskId) as any[];
    const eventsMap = this.getSupportEventsForRequestIds(rows.map((r) => String(r.id)));
    return rows.map((r) => this.mapSupportRequestRow(r, eventsMap.get(String(r.id)) || []));
  }

  async listAllKioskSupportRequestsForAdmin(
    filters?: ListKioskSupportRequestsAdminFilters
  ): Promise<KioskSupportRequestRecord[]> {
    const conditions: string[] = [];
    const values: any[] = [];

    if (filters?.status && filters.status !== 'todos') {
      conditions.push('status = ?');
      values.push(filters.status);
    }
    if (filters?.kioskId?.trim()) {
      conditions.push('kiosk_id = ?');
      values.push(filters.kioskId.trim());
    }
    if (filters?.unreadOnly) {
      conditions.push('admin_unread = 1');
    }
    if (filters?.query?.trim()) {
      const q = `%${filters.query.trim().toLowerCase()}%`;
      conditions.push(
        '(LOWER(subject) LIKE ? OR LOWER(description) LIKE ? OR LOWER(kiosk_name) LIKE ? OR LOWER(owner_name) LIKE ? OR LOWER(protocol) LIKE ?)'
      );
      values.push(q, q, q, q, q);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(Number(filters?.limit) || 100, 1), 200);
    const rows = this.db
      .prepare(
        `SELECT * FROM kiosk_support_requests
         ${where}
         ORDER BY admin_unread DESC, created_at DESC
         LIMIT ?`
      )
      .all(...values, limit) as any[];
    const eventsMap = this.getSupportEventsForRequestIds(rows.map((r) => String(r.id)));
    return rows.map((r) => this.mapSupportRequestRow(r, eventsMap.get(String(r.id)) || []));
  }

  async getKioskSupportRequestById(requestId: string): Promise<KioskSupportRequestRecord | null> {
    const cleanId = String(requestId || '').trim();
    if (!cleanId) return null;
    const row = this.db
      .prepare('SELECT * FROM kiosk_support_requests WHERE id = ?')
      .get(cleanId) as any;
    if (!row) return null;
    const eventsMap = this.getSupportEventsForRequestIds([cleanId]);
    return this.mapSupportRequestRow(row, eventsMap.get(cleanId) || []);
  }

  async getKioskSupportUnreadCountForAdmin(): Promise<number> {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM kiosk_support_requests WHERE admin_unread = 1')
      .get() as { cnt?: number } | undefined;
    return Number(row?.cnt || 0);
  }

  async markKioskSupportRequestInReview(
    params: KioskSupportAdminActionParams
  ): Promise<KioskSupportRequestRecord> {
    const now = Date.now();
    let prevStatus = '';
    let kioskId = '';
    let protocol = '';

    this.runInTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM kiosk_support_requests WHERE id = ?')
        .get(params.requestId) as any;
      if (!row) {
        throw new Error('SOLICITACAO_NAO_ENCONTRADA');
      }
      prevStatus = String(row.status);
      kioskId = String(row.kiosk_id);
      protocol = String(row.protocol);

      const nextStatus =
        prevStatus === 'concluida' || prevStatus === 'recusada' ? prevStatus : 'em_analise';

      this.db
        .prepare(
          `UPDATE kiosk_support_requests
           SET status = ?, admin_unread = 0, updated_at = ?
           WHERE id = ?`
        )
        .run(nextStatus, now, params.requestId);

      if (prevStatus !== nextStatus) {
        this.appendSupportRequestEventSqlite({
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
    });

    await this.recordAdminAuditLog({
      adminId: params.adminId,
      adminName: params.adminName,
      adminEmail: params.adminEmail,
      targetType: 'kiosk_support_request',
      targetId: params.requestId,
      action: 'kiosk_support_mark_in_review',
      previousState: { status: prevStatus, kioskId, protocol },
      newState: { status: prevStatus === 'concluida' || prevStatus === 'recusada' ? prevStatus : 'em_analise', adminUnread: false },
      justification: `Solicitação ${protocol} aberta/marcada em análise`,
      ipAddress: params.ipAddress || undefined,
    });

    const updated = await this.getKioskSupportRequestById(params.requestId);
    if (!updated) throw new Error('SOLICITACAO_NAO_ENCONTRADA');
    return updated;
  }

  async replyKioskSupportRequest(
    params: ReplyKioskSupportRequestParams
  ): Promise<KioskSupportRequestRecord> {
    const cleanMsg = String(params.message || '').trim().slice(0, 4000);
    if (cleanMsg.length < 3) {
      throw new Error('RESPOSTA_OBRIGATORIA');
    }

    const now = Date.now();
    let prevStatus = '';
    let nextStatus: KioskSupportRequestStatus = params.markStatus === 'concluida' ? 'concluida' : 'respondida';
    let kioskId = '';
    let protocol = '';

    this.runInTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM kiosk_support_requests WHERE id = ?')
        .get(params.requestId) as any;
      if (!row) {
        throw new Error('SOLICITACAO_NAO_ENCONTRADA');
      }
      prevStatus = String(row.status);
      kioskId = String(row.kiosk_id);
      protocol = String(row.protocol);

      if (prevStatus === 'recusada' && params.markStatus !== 'concluida') {
        nextStatus = 'recusada';
      }

      this.db
        .prepare(
          `UPDATE kiosk_support_requests
           SET status = ?,
               admin_unread = 0,
               owner_unread = 1,
               last_response_text = ?,
               last_response_at = ?,
               last_response_by_name = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(nextStatus, cleanMsg, now, params.adminName, now, params.requestId);

      this.appendSupportRequestEventSqlite({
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
        this.appendSupportRequestEventSqlite({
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
    });

    await this.recordAdminAuditLog({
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

    const updated = await this.getKioskSupportRequestById(params.requestId);
    if (!updated) throw new Error('SOLICITACAO_NAO_ENCONTRADA');
    return updated;
  }

  async completeKioskSupportRequest(
    params: KioskSupportAdminActionParams & { note?: string }
  ): Promise<KioskSupportRequestRecord> {
    const now = Date.now();
    const note = params.note ? String(params.note).trim().slice(0, 2000) : '';
    let prevStatus = '';
    let kioskId = '';
    let protocol = '';

    this.runInTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM kiosk_support_requests WHERE id = ?')
        .get(params.requestId) as any;
      if (!row) {
        throw new Error('SOLICITACAO_NAO_ENCONTRADA');
      }
      prevStatus = String(row.status);
      kioskId = String(row.kiosk_id);
      protocol = String(row.protocol);

      this.db
        .prepare(
          `UPDATE kiosk_support_requests
           SET status = 'concluida',
               admin_unread = 0,
               owner_unread = 1,
               updated_at = ?
           WHERE id = ?`
        )
        .run(now, params.requestId);

      this.appendSupportRequestEventSqlite({
        requestId: params.requestId,
        actorType: 'superadmin',
        actorId: params.adminId,
        actorName: params.adminName,
        eventType: 'concluida',
        message: note || 'Solicitação marcada como concluída.',
        metadata: { previousStatus: prevStatus, newStatus: 'concluida' },
        createdAt: now,
      });
    });

    await this.recordAdminAuditLog({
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

    const updated = await this.getKioskSupportRequestById(params.requestId);
    if (!updated) throw new Error('SOLICITACAO_NAO_ENCONTRADA');
    return updated;
  }

  async rejectKioskSupportRequest(
    params: KioskSupportAdminActionParams & { reason: string }
  ): Promise<KioskSupportRequestRecord> {
    const cleanReason = String(params.reason || '').trim().slice(0, 2000);
    if (cleanReason.length < 5) {
      throw new Error('MOTIVO_RECUSA_OBRIGATORIO');
    }

    const now = Date.now();
    let prevStatus = '';
    let kioskId = '';
    let protocol = '';

    this.runInTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM kiosk_support_requests WHERE id = ?')
        .get(params.requestId) as any;
      if (!row) {
        throw new Error('SOLICITACAO_NAO_ENCONTRADA');
      }
      prevStatus = String(row.status);
      kioskId = String(row.kiosk_id);
      protocol = String(row.protocol);

      this.db
        .prepare(
          `UPDATE kiosk_support_requests
           SET status = 'recusada',
               rejection_reason = ?,
               admin_unread = 0,
               owner_unread = 1,
               last_response_text = ?,
               last_response_at = ?,
               last_response_by_name = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(cleanReason, cleanReason, now, params.adminName, now, params.requestId);

      this.appendSupportRequestEventSqlite({
        requestId: params.requestId,
        actorType: 'superadmin',
        actorId: params.adminId,
        actorName: params.adminName,
        eventType: 'recusada',
        message: cleanReason,
        metadata: { previousStatus: prevStatus, newStatus: 'recusada' },
        createdAt: now,
      });
    });

    await this.recordAdminAuditLog({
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

    const updated = await this.getKioskSupportRequestById(params.requestId);
    if (!updated) throw new Error('SOLICITACAO_NAO_ENCONTRADA');
    return updated;
  }

  async approveKioskProfileChangeRequest(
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

    this.runInTransaction(() => {
      this.db
        .prepare(
          `UPDATE kiosk_support_requests
           SET status = 'concluida',
               previous_snapshot_json = ?,
               approved_by_admin_id = ?,
               approved_by_admin_name = ?,
               approved_at = ?,
               admin_unread = 0,
               owner_unread = 1,
               last_response_text = ?,
               last_response_at = ?,
               last_response_by_name = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          JSON.stringify(previousSnapshot),
          params.adminId,
          params.adminName,
          now,
          note || 'Alteração cadastral aprovada e aplicada ao quiosque.',
          now,
          params.adminName,
          now,
          params.requestId
        );

      this.appendSupportRequestEventSqlite({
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
    });

    await this.recordAdminAuditLog({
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

    const refreshed = await this.getKioskSupportRequestById(params.requestId);
    if (!refreshed) throw new Error('SOLICITACAO_NAO_ENCONTRADA');
    return { request: refreshed, kiosk: updatedKiosk };
  }

  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    try {
      if (this.dbPath !== ':memory:') {
        try {
          this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
          // ignora erro de checkpoint caso haja lock externo, mas ainda fecha a conexão
        }
      }
      this.db.close();
    } catch {
      // ignore
    }
  }
}

let defaultSqliteInstance: SqliteOperationsStorage | null = null;

export function getSqliteOperationsStorage(): SqliteOperationsStorage {
  if (!defaultSqliteInstance) {
    defaultSqliteInstance = new SqliteOperationsStorage();
  }
  return defaultSqliteInstance;
}

export function resetSqliteOperationsStorageSingleton(): void {
  defaultSqliteInstance = null;
}

// Export lazy compatível com testes existentes sem disparar abertura antecipada do arquivo no import
export const sqliteOperationsStorage: SqliteOperationsStorage = new Proxy(
  {} as SqliteOperationsStorage,
  {
    get(_target, prop) {
      const instance = getSqliteOperationsStorage();
      const value = Reflect.get(instance, prop, instance);
      return typeof value === 'function' ? value.bind(instance) : value;
    },
    getPrototypeOf() {
      return SqliteOperationsStorage.prototype;
    },
  }
);

