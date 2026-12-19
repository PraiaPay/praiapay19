/**
 * PRAIAPAY — Suíte de Concorrência Multi-Processo em PostgreSQL Real (Preview)
 *
 * Valida a integridade transacional, locks (`FOR UPDATE`, `pg_try_advisory_lock`),
 * constraints `UNIQUE`/`CHECK` e idempotência com múltiplos processos OS independentes
 * conectados ao PostgreSQL real de preview (cada worker com seu próprio `pg.Pool`).
 *
 * Modos de execução:
 * - Padrão (`ALLOW_PREVIEW_PG_CONCURRENCY_TESTS=true npx tsx tests/postgres_multiprocess_concurrency.test.ts`):
 *   Executa os 8 cenários concorrentes contra o PostgreSQL real de preview (exige autorização explícita).
 * - Somente offline/unitário (`npx tsx tests/postgres_multiprocess_concurrency.test.ts --unit-only`):
 *   Valida guards de ambiente, autorização, identidade de banco, whitelist de limpeza,
 *   comparador de snapshot identificado, falha fatal pré-READY e barreira IPC multi-processo SEM abrir conexão real com PostgreSQL.
 * - Worker interno (`--worker`): executado exclusivamente pelo orquestrador via `child_process.spawn`.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PostgresOperationsStorage } from '../src/server/storage/PostgresOperationsStorage.js';
import {
  inspectPostgresPoolConfig,
  resolvePostgresPoolConfig,
} from '../src/server/storage/postgresConfig.js';
import {
  generateBiweeklyCycleForKiosk,
  runBillingCyclesCatchupAndRefresh,
} from '../src/server/billingCycleEngineService.js';
import { getBrazilDateStr } from '../src/utils/brazilTime.js';
import type { KioskProfile, UmbrellaSession } from '../src/data/kiosksData.js';

const { Pool, Client } = pg;

export const EXPECTED_PREVIEW_SQL_HOST =
  '/app/cloudsql/gen-lang-client-0851285273:us-west2:ai-studio-257f5a0c';
export const FORBIDDEN_PRODUCTION_INSTANCE =
  'gen-lang-client-0181329874:us-east1:free-trial-first-project';
export const EXPECTED_PREVIEW_DATABASE = 'cloud_sql_development_database';
export const EXPECTED_PREVIEW_USER = 'ai_studio_app_user';
export const PROTECTED_PREVIEW_KIOSK_ID = 'kiosk-1795721460028';
export const PROTECTED_PREVIEW_KIOSK_NAME = 'TESTE 26/11';
export const ALLOW_PREVIEW_PG_CONCURRENCY_ENV = 'ALLOW_PREVIEW_PG_CONCURRENCY_TESTS';

const __filename = fileURLToPath(import.meta.url);

// ============================================================================
// GUARDS DE SEGURANÇA DO AMBIENTE E PREFIXO SINTÉTICO
// ============================================================================

export function buildSyntheticPrefix(runId: string): string {
  const clean = String(runId || '').trim();
  if (!/^[a-zA-Z0-9_]{6,48}$/.test(clean)) {
    throw new Error(`[MP_SAFETY_ABORT] runId inválido: "${clean}".`);
  }
  return `kiosk_mp_${clean}_`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isSyntheticKioskId(kioskId: string, runId: string): boolean {
  if (!kioskId || kioskId === PROTECTED_PREVIEW_KIOSK_ID) {
    return false;
  }
  const cleanRunId = String(runId || '').trim();
  if (!/^[a-zA-Z0-9_]{6,48}$/.test(cleanRunId)) {
    return false;
  }
  const pattern = new RegExp(`^kiosk_mp_${escapeRegExp(cleanRunId)}_[a-zA-Z0-9_-]{1,32}$`);
  return pattern.test(kioskId);
}

export function assertSyntheticKioskIds(kioskIds: string[], runId: string): string[] {
  if (!Array.isArray(kioskIds) || kioskIds.length === 0) {
    throw new Error('[MP_CLEANUP_ABORT] Lista de kioskIds sintéticos vazia.');
  }
  const unique = Array.from(new Set(kioskIds.map((id) => String(id || '').trim())));
  for (const id of unique) {
    if (!isSyntheticKioskId(id, runId)) {
      throw new Error(
        `[MP_CLEANUP_ABORT] ID "${id}" não pertence ao prefixo sintético exclusivo da execução (${buildSyntheticPrefix(runId)}). Operação abortada.`
      );
    }
  }
  return unique;
}

export function assertPreviewPostgresAuthorization(env: NodeJS.ProcessEnv = process.env): void {
  const raw = (env[ALLOW_PREVIEW_PG_CONCURRENCY_ENV] || '').trim();
  if (raw !== 'true') {
    throw new Error(
      `[MP_AUTH_ABORT] Execução contra o PostgreSQL real bloqueada (fail-closed). Defina ${ALLOW_PREVIEW_PG_CONCURRENCY_ENV}=true explicitamente para autorizar.`
    );
  }
}

export function assertPreviewPostgresEnvConfig(env: NodeJS.ProcessEnv = process.env): void {
  assertPreviewPostgresAuthorization(env);

  const nodeEnv = (env.NODE_ENV || '').trim();
  if (!nodeEnv || nodeEnv === 'production') {
    throw new Error(
      `[MP_SAFETY_ABORT] NODE_ENV inválido para teste de preview: "${nodeEnv || '(vazio)'}". Produção é estritamente proibida.`
    );
  }
  if (!['development', 'test'].includes(nodeEnv)) {
    throw new Error(
      `[MP_SAFETY_ABORT] NODE_ENV="${nodeEnv}" inesperado para ambiente de preview (esperado: development ou test).`
    );
  }

  if ((env.FORCE_STORAGE_ADAPTER || '').trim().toLowerCase() === 'sqlite') {
    throw new Error(
      '[MP_SAFETY_ABORT] FORCE_STORAGE_ADAPTER=sqlite impede conexão com o PostgreSQL de preview.'
    );
  }

  const forbiddenOverrideVars = [
    env.DATABASE_URL,
    env.DB_HOST,
    env.INSTANCE_CONNECTION_NAME,
  ].filter((v) => Boolean(v && v.trim()));
  if (forbiddenOverrideVars.length > 0) {
    throw new Error(
      '[MP_SAFETY_ABORT] Variáveis DATABASE_URL/DB_HOST/INSTANCE_CONNECTION_NAME não devem estar definidas ao mirar exclusivamente SQL_HOST do preview.'
    );
  }

  const sqlHost = (env.SQL_HOST || '').trim();
  const sqlDbName = (env.SQL_DB_NAME || '').trim();
  const sqlUser = (env.SQL_USER || '').trim();

  if (
    sqlHost.includes(FORBIDDEN_PRODUCTION_INSTANCE) ||
    sqlDbName.toLowerCase().includes('production')
  ) {
    throw new Error(
      '[MP_SAFETY_ABORT] Configuração aponta para instância ou banco de PRODUÇÃO. Abortado imediatamente.'
    );
  }

  if (sqlHost !== EXPECTED_PREVIEW_SQL_HOST) {
    throw new Error(
      `[MP_SAFETY_ABORT] SQL_HOST divergente. Esperado: "${EXPECTED_PREVIEW_SQL_HOST}", recebido: "${sqlHost || '(vazio)'}".`
    );
  }

  if (sqlDbName !== EXPECTED_PREVIEW_DATABASE) {
    throw new Error(
      `[MP_SAFETY_ABORT] SQL_DB_NAME divergente. Esperado: "${EXPECTED_PREVIEW_DATABASE}", recebido: "${sqlDbName || '(vazio)'}".`
    );
  }

  if (sqlUser !== EXPECTED_PREVIEW_USER) {
    throw new Error(
      `[MP_SAFETY_ABORT] SQL_USER divergente. Esperado: "${EXPECTED_PREVIEW_USER}", recebido: "${sqlUser || '(vazio)'}".`
    );
  }

  const inspected = inspectPostgresPoolConfig(undefined, env);
  if (inspected.source !== 'sql_host') {
    throw new Error(
      `[MP_SAFETY_ABORT] Origem da configuração PostgreSQL inesperada: "${inspected.source}".`
    );
  }
  if (
    inspected.poolConfig.host !== EXPECTED_PREVIEW_SQL_HOST ||
    inspected.poolConfig.database !== EXPECTED_PREVIEW_DATABASE ||
    inspected.poolConfig.user !== EXPECTED_PREVIEW_USER
  ) {
    throw new Error(
      '[MP_SAFETY_ABORT] PoolConfig resolvido não corresponde integralmente ao PostgreSQL de preview.'
    );
  }
}

export function assertPreviewPostgresIdentity(identity: {
  currentDatabase: string;
  currentUser: string;
}): void {
  if (identity.currentDatabase !== EXPECTED_PREVIEW_DATABASE) {
    throw new Error(
      `[MP_SAFETY_ABORT] current_database()="${identity.currentDatabase}" diverge de "${EXPECTED_PREVIEW_DATABASE}".`
    );
  }
  if (identity.currentUser !== EXPECTED_PREVIEW_USER) {
    throw new Error(
      `[MP_SAFETY_ABORT] current_user="${identity.currentUser}" diverge de "${EXPECTED_PREVIEW_USER}".`
    );
  }
}

async function verifyLivePreviewPostgresIdentity(pool: pg.Pool): Promise<void> {
  const res = await pool.query(
    'SELECT current_database() AS current_database, current_user AS current_user'
  );
  const row = res.rows[0];
  assertPreviewPostgresIdentity({
    currentDatabase: String(row?.current_database || ''),
    currentUser: String(row?.current_user || ''),
  });
}

async function verifyLivePreviewIdentityWithStandaloneClient(): Promise<void> {
  assertPreviewPostgresEnvConfig(process.env);
  const client = new Client(resolvePostgresPoolConfig(undefined, process.env));
  try {
    await client.connect();
    const res = await client.query(
      'SELECT current_database() AS current_database, current_user AS current_user'
    );
    const row = res.rows[0];
    assertPreviewPostgresIdentity({
      currentDatabase: String(row?.current_database || ''),
      currentUser: String(row?.current_user || ''),
    });
  } finally {
    await client.end().catch(() => {});
  }
}

// ============================================================================
// SNAPSHOT IDENTIFICADO E VERIFICAÇÃO DE ISOLAMENTO (REQUISITO #9)
// ============================================================================

export interface IdentifiedKioskSnapshot {
  id: string;
  code: string;
  name: string;
  status: string;
  billingStatus: string;
  totalUmbrellas: number;
  deletedAt: number | null;
}

export interface IdentifiedSimpleEntity {
  id: string;
  kioskId: string | null;
}

export interface BaselineSnapshot {
  capturedAt: number;
  kiosks: IdentifiedKioskSnapshot[];
  protectedKiosk: IdentifiedKioskSnapshot | null;
  protectedUmbrellaNumbers: number[];
  protectedOrderIds: string[];
  protectedMenuItemIds: string[];
  adminUsers: Array<{ id: string; email: string; role: string; active: number }>;
  dailyClosings: IdentifiedSimpleEntity[];
  dailyCashClosings: IdentifiedSimpleEntity[];
  closedComandaReceipts: IdentifiedSimpleEntity[];
  billingCycles: IdentifiedSimpleEntity[];
  billingPayments: IdentifiedSimpleEntity[];
  billingNotices: IdentifiedSimpleEntity[];
  adminAuditLogs: Array<{ id: string; targetType: string; targetId: string; action: string }>;
  attendantAuditLogs: Array<{ id: string; kioskId: string; action: string }>;
  syntheticLeaksCount: number;
}

export interface SnapshotComparisonReport {
  ok: boolean;
  failures: string[];
  externalConcurrentAdditions: string[];
}

export async function captureBaselineSnapshot(
  pool: pg.Pool,
  runId: string
): Promise<BaselineSnapshot> {
  const runPrefixPattern = `${buildSyntheticPrefix(runId)}%`;

  const [
    kiosksRes,
    protUmbRes,
    protOrdersRes,
    protMenuRes,
    adminsRes,
    dailyClosingsRes,
    dailyCashRes,
    receiptsRes,
    cyclesRes,
    paymentsRes,
    noticesRes,
    adminAuditRes,
    attAuditRes,
    leaksRes,
  ] = await Promise.all([
    pool.query(
      `SELECT id, code, name, status, billing_status, total_umbrellas, deleted_at
       FROM kiosks
       WHERE id NOT LIKE 'kiosk_mp_%'
       ORDER BY id ASC`
    ),
    pool.query(
      `SELECT umbrella_number FROM umbrellas WHERE kiosk_id = $1 ORDER BY umbrella_number ASC`,
      [PROTECTED_PREVIEW_KIOSK_ID]
    ),
    pool.query(
      `SELECT id FROM orders WHERE kiosk_id = $1 ORDER BY id ASC`,
      [PROTECTED_PREVIEW_KIOSK_ID]
    ),
    pool.query(
      `SELECT id FROM menu_items WHERE kiosk_id = $1 ORDER BY id ASC`,
      [PROTECTED_PREVIEW_KIOSK_ID]
    ),
    pool.query(`SELECT id, email, role, active FROM admin_users ORDER BY id ASC`),
    pool.query(
      `SELECT id, kiosk_id FROM daily_closings WHERE kiosk_id NOT LIKE 'kiosk_mp_%' ORDER BY id ASC`
    ),
    pool.query(
      `SELECT id, kiosk_id FROM daily_cash_closings WHERE kiosk_id NOT LIKE 'kiosk_mp_%' ORDER BY id ASC`
    ),
    pool.query(
      `SELECT id, kiosk_id FROM closed_comanda_receipts WHERE kiosk_id NOT LIKE 'kiosk_mp_%' ORDER BY id ASC`
    ),
    pool.query(
      `SELECT id, kiosk_id FROM kiosk_billing_cycles WHERE kiosk_id NOT LIKE 'kiosk_mp_%' ORDER BY id ASC`
    ),
    pool.query(
      `SELECT id, kiosk_id FROM kiosk_billing_payments WHERE kiosk_id NOT LIKE 'kiosk_mp_%' ORDER BY id ASC`
    ),
    pool.query(
      `SELECT id, kiosk_id FROM kiosk_billing_notices WHERE kiosk_id NOT LIKE 'kiosk_mp_%' ORDER BY id ASC`
    ),
    pool.query(
      `SELECT id, target_type, target_id, action
       FROM admin_audit_log
       WHERE NOT (target_type = 'kiosk' AND target_id LIKE 'kiosk_mp_%')
       ORDER BY id ASC`
    ),
    pool.query(
      `SELECT id, kiosk_id, action
       FROM attendant_audit_log
       WHERE kiosk_id NOT LIKE 'kiosk_mp_%'
       ORDER BY id ASC`
    ),
    pool.query(
      `SELECT (
         (SELECT COUNT(*) FROM kiosks WHERE id LIKE $1) +
         (SELECT COUNT(*) FROM umbrellas WHERE kiosk_id LIKE $1) +
         (SELECT COUNT(*) FROM orders WHERE kiosk_id LIKE $1) +
         (SELECT COUNT(*) FROM menu_items WHERE kiosk_id LIKE $1) +
         (SELECT COUNT(*) FROM daily_closings WHERE kiosk_id LIKE $1) +
         (SELECT COUNT(*) FROM daily_cash_closings WHERE kiosk_id LIKE $1) +
         (SELECT COUNT(*) FROM closed_comanda_receipts WHERE kiosk_id LIKE $1) +
         (SELECT COUNT(*) FROM comanda_payment_entries WHERE kiosk_id LIKE $1) +
         (SELECT COUNT(*) FROM kiosk_billing_cycles WHERE kiosk_id LIKE $1) +
         (SELECT COUNT(*) FROM kiosk_billing_payments WHERE kiosk_id LIKE $1) +
         (SELECT COUNT(*) FROM kiosk_billing_notices WHERE kiosk_id LIKE $1) +
         (SELECT COUNT(*) FROM attendant_audit_log WHERE kiosk_id LIKE $1) +
         (SELECT COUNT(*) FROM admin_audit_log WHERE target_type = 'kiosk' AND target_id LIKE $1)
       )::int AS leak_count`,
      [runPrefixPattern]
    ),
  ]);

  const kiosks: IdentifiedKioskSnapshot[] = kiosksRes.rows.map((r) => ({
    id: String(r.id),
    code: String(r.code),
    name: String(r.name),
    status: String(r.status || 'ativo'),
    billingStatus: String(r.billing_status || 'regular'),
    totalUmbrellas: Number(r.total_umbrellas || 0),
    deletedAt: r.deleted_at !== null && r.deleted_at !== undefined ? Number(r.deleted_at) : null,
  }));

  return {
    capturedAt: Date.now(),
    kiosks,
    protectedKiosk: kiosks.find((k) => k.id === PROTECTED_PREVIEW_KIOSK_ID) || null,
    protectedUmbrellaNumbers: protUmbRes.rows.map((r) => Number(r.umbrella_number)),
    protectedOrderIds: protOrdersRes.rows.map((r) => String(r.id)),
    protectedMenuItemIds: protMenuRes.rows.map((r) => String(r.id)),
    adminUsers: adminsRes.rows.map((r) => ({
      id: String(r.id),
      email: String(r.email),
      role: String(r.role),
      active: Number(r.active ?? 1),
    })),
    dailyClosings: dailyClosingsRes.rows.map((r) => ({
      id: String(r.id),
      kioskId: r.kiosk_id ? String(r.kiosk_id) : null,
    })),
    dailyCashClosings: dailyCashRes.rows.map((r) => ({
      id: String(r.id),
      kioskId: r.kiosk_id ? String(r.kiosk_id) : null,
    })),
    closedComandaReceipts: receiptsRes.rows.map((r) => ({
      id: String(r.id),
      kioskId: r.kiosk_id ? String(r.kiosk_id) : null,
    })),
    billingCycles: cyclesRes.rows.map((r) => ({
      id: String(r.id),
      kioskId: r.kiosk_id ? String(r.kiosk_id) : null,
    })),
    billingPayments: paymentsRes.rows.map((r) => ({
      id: String(r.id),
      kioskId: r.kiosk_id ? String(r.kiosk_id) : null,
    })),
    billingNotices: noticesRes.rows.map((r) => ({
      id: String(r.id),
      kioskId: r.kiosk_id ? String(r.kiosk_id) : null,
    })),
    adminAuditLogs: adminAuditRes.rows.map((r) => ({
      id: String(r.id),
      targetType: String(r.target_type),
      targetId: String(r.target_id),
      action: String(r.action),
    })),
    attendantAuditLogs: attAuditRes.rows.map((r) => ({
      id: String(r.id),
      kioskId: String(r.kiosk_id),
      action: String(r.action),
    })),
    syntheticLeaksCount: Number(leaksRes.rows[0]?.leak_count || 0),
  };
}

export function compareBaselineSnapshots(
  before: BaselineSnapshot,
  after: BaselineSnapshot,
  runId: string
): SnapshotComparisonReport {
  const failures: string[] = [];
  const externalConcurrentAdditions: string[] = [];
  const prefix = buildSyntheticPrefix(runId);

  if (after.syntheticLeaksCount > 0) {
    failures.push(
      `Foram encontrados ${after.syntheticLeaksCount} registros residuais com prefixo ${prefix} após a limpeza.`
    );
  }

  // Verifica integralidade do quiosque protegido TESTE 26/11
  if (before.protectedKiosk) {
    if (!after.protectedKiosk) {
      failures.push(
        `Quiosque protegido ${PROTECTED_PREVIEW_KIOSK_ID} (${PROTECTED_PREVIEW_KIOSK_NAME}) ausente após execução.`
      );
    } else {
      if (after.protectedKiosk.name !== before.protectedKiosk.name) {
        failures.push(
          `Nome do quiosque protegido alterado: "${before.protectedKiosk.name}" -> "${after.protectedKiosk.name}".`
        );
      }
      if (after.protectedKiosk.deletedAt !== before.protectedKiosk.deletedAt) {
        failures.push(`deleted_at do quiosque protegido alterado.`);
      }
      if (after.protectedKiosk.status !== before.protectedKiosk.status) {
        failures.push(
          `Status do quiosque protegido alterado: "${before.protectedKiosk.status}" -> "${after.protectedKiosk.status}".`
        );
      }
      if (after.protectedKiosk.billingStatus !== before.protectedKiosk.billingStatus) {
        failures.push(
          `billingStatus do quiosque protegido alterado: "${before.protectedKiosk.billingStatus}" -> "${after.protectedKiosk.billingStatus}".`
        );
      }
      if (after.protectedKiosk.totalUmbrellas !== before.protectedKiosk.totalUmbrellas) {
        failures.push(
          `totalUmbrellas do quiosque protegido alterado: ${before.protectedKiosk.totalUmbrellas} -> ${after.protectedKiosk.totalUmbrellas}.`
        );
      }
    }
  }

  // Nenhum guarda-sol/pedido/item pré-existente do TESTE 26/11 pode ter desaparecido
  const afterUmbrellas = new Set(after.protectedUmbrellaNumbers);
  for (const num of before.protectedUmbrellaNumbers) {
    if (!afterUmbrellas.has(num)) {
      failures.push(`Guarda-sol #${num} de ${PROTECTED_PREVIEW_KIOSK_ID} ausente após execução.`);
    }
  }

  const afterProtOrders = new Set(after.protectedOrderIds);
  for (const id of before.protectedOrderIds) {
    if (!afterProtOrders.has(id)) {
      failures.push(`Pedido pré-existente "${id}" de ${PROTECTED_PREVIEW_KIOSK_ID} foi removido.`);
    }
  }
  for (const id of after.protectedOrderIds) {
    if (!before.protectedOrderIds.includes(id)) {
      externalConcurrentAdditions.push(`Novo pedido externo em ${PROTECTED_PREVIEW_KIOSK_ID}: ${id}`);
    }
  }

  const afterProtMenu = new Set(after.protectedMenuItemIds);
  for (const id of before.protectedMenuItemIds) {
    if (!afterProtMenu.has(id)) {
      failures.push(`Item de cardápio "${id}" de ${PROTECTED_PREVIEW_KIOSK_ID} foi removido.`);
    }
  }

  // Todos os quiosques não-sintéticos pré-existentes devem continuar íntegros
  const afterKioskMap = new Map(after.kiosks.map((k) => [k.id, k]));
  for (const prev of before.kiosks) {
    const curr = afterKioskMap.get(prev.id);
    if (!curr) {
      failures.push(`Quiosque pré-existente "${prev.id}" (${prev.name}) foi removido.`);
    } else if (
      curr.status !== prev.status ||
      curr.billingStatus !== prev.billingStatus ||
      curr.deletedAt !== prev.deletedAt
    ) {
      failures.push(`Quiosque pré-existente "${prev.id}" sofreu mutação inesperada de status/exclusão.`);
    }
  }
  for (const curr of after.kiosks) {
    if (!before.kiosks.some((b) => b.id === curr.id)) {
      if (curr.id.startsWith('kiosk_mp_')) {
        failures.push(`Quiosque sintético residual encontrado: ${curr.id}`);
      } else {
        externalConcurrentAdditions.push(`Novo quiosque externo criado no preview: ${curr.id}`);
      }
    }
  }

  // Verifica preservação de admin_users pré-existentes
  const afterAdminMap = new Map(after.adminUsers.map((a) => [a.id, a]));
  for (const prev of before.adminUsers) {
    const curr = afterAdminMap.get(prev.id);
    if (!curr || curr.active !== prev.active || curr.role !== prev.role) {
      failures.push(`Administrador pré-existente "${prev.id}" foi removido ou alterado.`);
    }
  }

  // Comparação por IDs identificados em tabelas financeiras/auditoria (permite inserções legítimas de outros usuários)
  const checkPreservedIds = (
    label: string,
    beforeRows: Array<{ id: string }>,
    afterRows: Array<{ id: string }>
  ) => {
    const beforeSet = new Set(beforeRows.map((r) => r.id));
    const afterSet = new Set(afterRows.map((r) => r.id));
    for (const id of beforeSet) {
      if (!afterSet.has(id)) {
        failures.push(`Registro pré-existente "${id}" em ${label} foi removido.`);
      }
    }
    for (const id of afterSet) {
      if (!beforeSet.has(id)) {
        externalConcurrentAdditions.push(`Nova inserção concorrente externa em ${label}: ${id}`);
      }
    }
  };

  checkPreservedIds('daily_closings', before.dailyClosings, after.dailyClosings);
  checkPreservedIds('daily_cash_closings', before.dailyCashClosings, after.dailyCashClosings);
  checkPreservedIds('closed_comanda_receipts', before.closedComandaReceipts, after.closedComandaReceipts);
  checkPreservedIds('kiosk_billing_cycles', before.billingCycles, after.billingCycles);
  checkPreservedIds('kiosk_billing_payments', before.billingPayments, after.billingPayments);
  checkPreservedIds('kiosk_billing_notices', before.billingNotices, after.billingNotices);
  checkPreservedIds('admin_audit_log', before.adminAuditLogs, after.adminAuditLogs);
  checkPreservedIds('attendant_audit_log', before.attendantAuditLogs, after.attendantAuditLogs);

  return {
    ok: failures.length === 0,
    failures,
    externalConcurrentAdditions,
  };
}

// ============================================================================
// LIMPEZA TRANSACIONAL, DETERMINÍSTICA E RESTRITA AOS IDS DA EXECUÇÃO (#8, #10)
// ============================================================================

export async function cleanupRunData(
  pool: pg.Pool,
  kioskIds: string[],
  runId: string
): Promise<Record<string, number>> {
  if (!kioskIds || kioskIds.length === 0) {
    return {};
  }

  await verifyLivePreviewPostgresIdentity(pool);
  const validatedIds = assertSyntheticKioskIds(kioskIds, runId);

  const client = await pool.connect();
  const deletedCounts: Record<string, number> = {};
  try {
    await client.query('BEGIN');

    // Ordem estritamente reversa às FKs (ON DELETE RESTRICT primeiro)
    const steps: Array<{ table: string; sql: string }> = [
      {
        table: 'kiosk_billing_notices',
        sql: 'DELETE FROM kiosk_billing_notices WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'kiosk_billing_payments',
        sql: 'DELETE FROM kiosk_billing_payments WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'comanda_payment_entries',
        sql: 'DELETE FROM comanda_payment_entries WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'daily_closings',
        sql: 'DELETE FROM daily_closings WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'closed_comanda_receipts',
        sql: 'DELETE FROM closed_comanda_receipts WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'daily_cash_closings',
        sql: 'DELETE FROM daily_cash_closings WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'zero_consumption_closings',
        sql: 'DELETE FROM zero_consumption_closings WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'kiosk_billing_cycles',
        sql: 'DELETE FROM kiosk_billing_cycles WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'orders',
        sql: 'DELETE FROM orders WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'delivery_pin_attempts',
        sql: 'DELETE FROM delivery_pin_attempts WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'umbrella_assignment_history',
        sql: 'DELETE FROM umbrella_assignment_history WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'umbrella_assignments',
        sql: 'DELETE FROM umbrella_assignments WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'umbrellas',
        sql: 'DELETE FROM umbrellas WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'product_images',
        sql: 'DELETE FROM product_images WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'menu_items',
        sql: 'DELETE FROM menu_items WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'manager_auth_lockout',
        sql: 'DELETE FROM manager_auth_lockout WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'attendant_audit_log',
        sql: 'DELETE FROM attendant_audit_log WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'attendant_device_sessions',
        sql: 'DELETE FROM attendant_device_sessions WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'admin_action_tickets',
        sql: 'DELETE FROM admin_action_tickets WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'device_pairing_tickets',
        sql: 'DELETE FROM device_pairing_tickets WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'kiosk_authorized_devices',
        sql: 'DELETE FROM kiosk_authorized_devices WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'attendant_members',
        sql: 'DELETE FROM attendant_members WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'operator_accounts',
        sql: 'DELETE FROM operator_accounts WHERE kiosk_id = ANY($1::text[])',
      },
      {
        table: 'admin_audit_log',
        sql: "DELETE FROM admin_audit_log WHERE target_type = 'kiosk' AND target_id = ANY($1::text[])",
      },
      {
        table: 'kiosks',
        sql: 'DELETE FROM kiosks WHERE id = ANY($1::text[])',
      },
    ];

    for (const step of steps) {
      const res = await client.query(step.sql, [validatedIds]);
      deletedCounts[step.table] = res.rowCount ?? 0;
    }

    await client.query('COMMIT');
    return deletedCounts;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// CONTRATO IPC E TASKS DOS WORKERS INDEPENDENTES
// ============================================================================

type WorkerTask =
  | {
      kind: 'mock_barrier';
      workerId: string;
      delayMs?: number;
      simulatePreReadyFailure?: boolean;
    }
  | {
      kind: 'finalize_bill_closing';
      workerId: string;
      kioskId: string;
      umbrellaNumber: number;
      amount: number;
    }
  | {
      kind: 'accept_bill_closing';
      workerId: string;
      kioskId: string;
      umbrellaNumber: number;
    }
  | {
      kind: 'cancel_bill_closing';
      workerId: string;
      kioskId: string;
      umbrellaNumber: number;
      canceledByClient: boolean;
      performedByOperatorId?: string;
      performedByRole?: string;
    }
  | {
      kind: 'record_daily_cash_closing';
      workerId: string;
      kioskId: string;
      closingDate: string;
      closedByOperatorId: string;
      closedByOperatorName: string;
    }
  | {
      kind: 'record_billing_payment';
      workerId: string;
      kioskId: string;
      cycleId: string;
      idempotencyKey: string;
      amount: number;
      asOfDate: string;
      asOfMs: number;
    }
  | {
      kind: 'suspend_delinquency';
      workerId: string;
      kioskId: string;
      asOfDate: string;
      asOfMs: number;
      suspensionDays: number;
      runId: string;
    }
  | {
      kind: 'scheduler_lock_holder';
      workerId: string;
      kioskId: string;
      asOfDate: string;
      asOfMs: number;
    }
  | {
      kind: 'scheduler_lock_challenger';
      workerId: string;
      kioskId: string;
      asOfDate: string;
      asOfMs: number;
    }
  | {
      kind: 'upsert_billing_cycle';
      workerId: string;
      kioskId: string;
      cycleKey: string;
      asOfDate: string;
      asOfMs: number;
    }
  | {
      kind: 'upsert_billing_notice';
      workerId: string;
      cycleId: string;
      kioskId: string;
      dedupKey: string;
    }
  | {
      kind: 'open_comanda';
      workerId: string;
      kioskId: string;
      umbrellaNumber: number;
      customerName: string;
      customerPhone: string;
      registeredDeviceId: string;
    }
  | {
      kind: 'place_order';
      workerId: string;
      kioskId: string;
      umbrellaNumber: number;
      menuItemId: string;
      quantity: number;
      clientRequestId: string;
    };

interface WorkerResultPayload {
  workerId: string;
  pid: number;
  ok: boolean;
  value?: any;
  errorMessage?: string;
}

type ParentToWorkerMessage =
  | { type: 'INIT_TASK'; task: WorkerTask }
  | { type: 'GO' }
  | { type: 'RELEASE_LOCK' };

type WorkerToParentMessage =
  | { type: 'READY'; workerId: string; pid: number }
  | { type: 'LOCK_HELD'; workerId: string; pid: number }
  | { type: 'RESULT'; payload: WorkerResultPayload }
  | { type: 'FATAL'; workerId: string; pid: number; errorMessage: string };

async function runWorkerMode(options: { mockOnly?: boolean } = {}): Promise<void> {
  process.env.PRAIAPAY_DISABLE_BILLING_SCHEDULER = '1';
  const mockOnly = Boolean(options.mockOnly);

  if (!mockOnly) {
    assertPreviewPostgresAuthorization(process.env);
  }

  let storage: PostgresOperationsStorage | null = null;
  let releaseLockResolve: (() => void) | null = null;
  let goResolve: (() => void) | null = null;

  const waitForGo = () =>
    new Promise<void>((resolve) => {
      goResolve = resolve;
    });

  const waitForReleaseLock = () =>
    new Promise<void>((resolve) => {
      releaseLockResolve = resolve;
    });

  const sendMsgAsync = (msg: WorkerToParentMessage): Promise<void> =>
    new Promise((resolve) => {
      if (typeof process.send !== 'function') {
        resolve();
        return;
      }
      process.send(msg, undefined, undefined, () => resolve());
    });

  const sendMsg = (msg: WorkerToParentMessage) => {
    if (typeof process.send === 'function') {
      process.send(msg);
    }
  };

  const handleWorkerSignal = () => {
    Promise.resolve()
      .then(() => (storage ? storage.close().catch(() => {}) : undefined))
      .finally(() => {
        process.exit(1);
      });
  };
  process.once('SIGINT', handleWorkerSignal);
  process.once('SIGTERM', handleWorkerSignal);

  process.on('message', async (rawMsg: ParentToWorkerMessage) => {
    if (!rawMsg || typeof rawMsg !== 'object') return;

    if (rawMsg.type === 'GO') {
      if (goResolve) {
        const fn = goResolve;
        goResolve = null;
        fn();
      }
      return;
    }

    if (rawMsg.type === 'RELEASE_LOCK') {
      if (releaseLockResolve) {
        const fn = releaseLockResolve;
        releaseLockResolve = null;
        fn();
      }
      return;
    }

    if (rawMsg.type === 'INIT_TASK') {
      const task = rawMsg.task;
      let readySent = false;
      let exitCode = 0;
      try {
        if (mockOnly && task.kind !== 'mock_barrier') {
          throw new Error(`[MP_SAFETY_ABORT] Worker --mock-only não pode executar tarefa "${task.kind}".`);
        }
        if (task.kind === 'mock_barrier' && task.simulatePreReadyFailure) {
          throw new Error(`Falha simulada pré-READY no worker ${task.workerId}`);
        }
        if (task.kind !== 'mock_barrier') {
          assertPreviewPostgresAuthorization(process.env);
          await verifyLivePreviewIdentityWithStandaloneClient();
          storage = new PostgresOperationsStorage(resolvePostgresPoolConfig(undefined, process.env));
        }

        const goPromise = waitForGo();
        readySent = true;
        sendMsg({ type: 'READY', workerId: task.workerId, pid: process.pid });
        await goPromise;

        let value: any;
        switch (task.kind) {
          case 'mock_barrier': {
            if (task.delayMs) {
              await new Promise((r) => setTimeout(r, task.delayMs));
            }
            value = { workerId: task.workerId, pid: process.pid, barrierPassed: true };
            break;
          }
          case 'finalize_bill_closing': {
            value = await storage!.finalizeBillClosing({
              kioskId: task.kioskId,
              umbrellaNumber: task.umbrellaNumber,
              paymentEntries: [{ modality: 'pix', amount: task.amount }],
              posAmountReceived: task.amount,
              posDifference: 0,
              closedByAttendantId: task.workerId,
              closedByAttendantName: `Atendente ${task.workerId}`,
            });
            break;
          }
          case 'accept_bill_closing': {
            value = await storage!.acceptBillClosing({
              kioskId: task.kioskId,
              umbrellaNumber: task.umbrellaNumber,
              attendantId: task.workerId,
              attendantName: `Atendente ${task.workerId}`,
            });
            break;
          }
          case 'cancel_bill_closing': {
            value = await storage!.cancelBillClosing({
              kioskId: task.kioskId,
              umbrellaNumber: task.umbrellaNumber,
              canceledByClient: task.canceledByClient,
              performedByOperatorId: task.performedByOperatorId,
              performedByRole: task.performedByRole,
            });
            break;
          }
          case 'record_daily_cash_closing': {
            value = await storage!.recordDailyCashClosing({
              kioskId: task.kioskId,
              closingDate: task.closingDate,
              closedByOperatorId: task.closedByOperatorId,
              closedByOperatorName: task.closedByOperatorName,
              closedByRole: 'gerente',
              notes: `Fechamento concorrente ${task.workerId}`,
            });
            break;
          }
          case 'record_billing_payment': {
            value = await storage!.recordBillingPaymentAtomic({
              kioskId: task.kioskId,
              cycleId: task.cycleId,
              idempotencyKey: task.idempotencyKey,
              amount: task.amount,
              paymentMethod: 'pix',
              paymentReference: `PIX-${task.workerId}`,
              recordedByAdminName: `Admin ${task.workerId}`,
              asOfDate: task.asOfDate,
              asOfMs: task.asOfMs,
              suspensionDays: 15,
              notes: `Pagamento concorrente ${task.workerId}`,
            });
            break;
          }
          case 'suspend_delinquency': {
            value = await storage!.suspendKioskForDelinquencyAtomic({
              kioskId: task.kioskId,
              asOfDate: task.asOfDate,
              asOfMs: task.asOfMs,
              suspensionDays: task.suspensionDays,
              performedByAdminName: `Admin ${task.workerId}`,
              justification: `Teste concorrencia inadimplencia ${task.runId}`,
            });
            break;
          }
          case 'scheduler_lock_holder': {
            const releasePromise = waitForReleaseLock();
            value = await storage!.runWithBillingSchedulerLock!(async () => {
              sendMsg({ type: 'LOCK_HELD', workerId: task.workerId, pid: process.pid });
              await releasePromise;
              return runBillingCyclesCatchupAndRefresh(storage!, {
                kioskIds: [task.kioskId],
                asOfDate: task.asOfDate,
                asOfMs: task.asOfMs,
                lookbackMonths: 2,
                skipDistributedLock: true,
              });
            });
            break;
          }
          case 'scheduler_lock_challenger': {
            value = await storage!.runWithBillingSchedulerLock!(async () => {
              return runBillingCyclesCatchupAndRefresh(storage!, {
                kioskIds: [task.kioskId],
                asOfDate: task.asOfDate,
                asOfMs: task.asOfMs,
                lookbackMonths: 2,
                skipDistributedLock: true,
              });
            });
            break;
          }
          case 'upsert_billing_cycle': {
            value = await generateBiweeklyCycleForKiosk(storage!, {
              kioskId: task.kioskId,
              cycleKey: task.cycleKey,
              asOfDate: task.asOfDate,
              asOfMs: task.asOfMs,
            });
            break;
          }
          case 'upsert_billing_notice': {
            value = await storage!.upsertBillingNoticeIdempotentAtomic!({
              cycleId: task.cycleId,
              kioskId: task.kioskId,
              noticeType: 'emissao',
              channel: 'email',
              deliveryStatus: 'pendente',
              dedupKey: task.dedupKey,
              title: 'Demonstrativo emitido (MP)',
              message: 'Aviso sintético de teste multi-processo.',
              claimForDispatch: true,
            });
            break;
          }
          case 'open_comanda': {
            value = await storage!.openComandaAtomic({
              kioskId: task.kioskId,
              umbrellaNumber: task.umbrellaNumber,
              customerName: task.customerName,
              customerPhone: task.customerPhone,
              securityCode: '4321',
              peopleCount: 2,
              limitMode: 'total',
              spendingLimit: 500,
              customerPhoneProof: {
                verified: true,
                verificationId: `mp_verif_${task.workerId}`,
                verifiedAt: Date.now(),
              },
              registeredDeviceId: task.registeredDeviceId,
              registeredDeviceLabel: 'Celular MP',
              requireRegisteredContext: true,
            });
            break;
          }
          case 'place_order': {
            value = await storage!.placeOrder({
              kioskId: task.kioskId,
              umbrellaNumber: task.umbrellaNumber,
              menuItemId: task.menuItemId,
              quantity: task.quantity,
              orderedVia: 'Teclado',
              clientRequestId: task.clientRequestId,
            });
            break;
          }
        }

        await sendMsgAsync({
          type: 'RESULT',
          payload: {
            workerId: task.workerId,
            pid: process.pid,
            ok: true,
            value,
          },
        });
      } catch (err: any) {
        const errorMessage = String(err?.message || err);
        if (!readySent) {
          exitCode = 1;
          await sendMsgAsync({
            type: 'FATAL',
            workerId: task.workerId,
            pid: process.pid,
            errorMessage,
          });
        } else {
          await sendMsgAsync({
            type: 'RESULT',
            payload: {
              workerId: task.workerId,
              pid: process.pid,
              ok: false,
              errorMessage,
            },
          });
        }
      } finally {
        if (storage) {
          await storage.close().catch(() => {});
        }
        process.exit(exitCode);
      }
    }
  });
}

// ============================================================================
// COORDENADOR DE PROCESSOS FILHOS COM BARREIRA IPC
// ============================================================================

const activeChildren = new Set<ChildProcess>();

function isChildAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (!isChildAlive(child)) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onDone = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onDone);
      child.off('close', onDone);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off('exit', onDone);
      child.off('close', onDone);
      resolve(!isChildAlive(child));
    }, timeoutMs);

    child.once('exit', onDone);
    child.once('close', onDone);
  });
}

export async function terminateWorkersAndWait(
  workers: Iterable<ChildProcess>,
  options: { gracefulTimeoutMs?: number; forceKillTimeoutMs?: number } = {}
): Promise<void> {
  const gracefulTimeoutMs = options.gracefulTimeoutMs ?? 4000;
  const forceKillTimeoutMs = options.forceKillTimeoutMs ?? 3000;

  const targets = Array.from(workers).filter((c) => isChildAlive(c));
  if (targets.length === 0) {
    return;
  }

  for (const child of targets) {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore if already exited
    }
  }

  await Promise.all(targets.map((child) => waitForChildExit(child, gracefulTimeoutMs)));

  const survivors = targets.filter((child) => isChildAlive(child));
  if (survivors.length > 0) {
    for (const child of survivors) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore if already exited
      }
    }
    await Promise.all(survivors.map((child) => waitForChildExit(child, forceKillTimeoutMs)));
  }

  const stillAlive = targets.filter((child) => isChildAlive(child));
  if (stillAlive.length > 0) {
    throw new Error(
      `[MP_CLEANUP_ABORT] ${stillAlive.length} worker(s) permaneceram ativos após SIGTERM/SIGKILL. Limpeza abortada.`
    );
  }
}

function spawnWorkerProcess(options: { mockOnly?: boolean } = {}): ChildProcess {
  const workerArgs = ['--import', 'tsx', __filename, '--worker'];
  if (options.mockOnly) {
    workerArgs.push('--mock-only');
  }
  const child = spawn(process.execPath, workerArgs, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PRAIAPAY_DISABLE_BILLING_SCHEDULER: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  activeChildren.add(child);
  child.on('exit', () => {
    activeChildren.delete(child);
  });
  return child;
}

async function runBarrierTasks(
  tasks: WorkerTask[],
  timeoutMs = 30000
): Promise<WorkerResultPayload[]> {
  const allMockOnly = tasks.every((t) => t.kind === 'mock_barrier');
  if (!allMockOnly) {
    assertPreviewPostgresAuthorization(process.env);
  }

  const children: ChildProcess[] = [];
  const readyPids: number[] = [];
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const readyRejectors: Array<(err: Error) => void> = [];
  const resultRejectors: Array<(err: Error) => void> = [];
  let aborted = false;

  const abortAll = (err: Error) => {
    if (aborted) return;
    aborted = true;
    for (const t of timers) {
      clearTimeout(t);
    }
    for (const rej of readyRejectors) {
      rej(err);
    }
    for (const rej of resultRejectors) {
      rej(err);
    }
    for (const c of children) {
      if (isChildAlive(c)) {
        try {
          c.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }
  };

  try {
    const readyPromises: Promise<void>[] = [];
    const resultPromises: Promise<WorkerResultPayload>[] = [];

    for (const task of tasks) {
      const child = spawnWorkerProcess({ mockOnly: allMockOnly });
      children.push(child);

      let stderrBuf = '';
      child.stderr?.on('data', (chunk) => {
        stderrBuf += String(chunk);
      });

      let resolveReady!: () => void;
      readyPromises.push(
        new Promise<void>((res, rej) => {
          resolveReady = res;
          readyRejectors.push(rej);
        })
      );

      let resolveResult!: (payload: WorkerResultPayload) => void;
      resultPromises.push(
        new Promise<WorkerResultPayload>((res, rej) => {
          resolveResult = res;
          resultRejectors.push(rej);
        })
      );

      let gotReady = false;
      let finished = false;
      const timer = setTimeout(() => {
        if (!finished) {
          finished = true;
          abortAll(
            new Error(`Timeout (${timeoutMs}ms) no worker "${task.workerId}". stderr=${stderrBuf}`)
          );
        }
      }, timeoutMs);
      timers.push(timer);

      child.on('message', (msg: WorkerToParentMessage) => {
        if (!msg || typeof msg !== 'object' || aborted) return;
        if (msg.type === 'READY') {
          gotReady = true;
          readyPids.push(msg.pid);
          resolveReady();
        } else if (msg.type === 'RESULT') {
          if (!gotReady) {
            finished = true;
            abortAll(
              new Error(
                `[WORKER_PROTOCOL_ABORT] Worker "${task.workerId}" enviou RESULT antes de READY: ${msg.payload?.errorMessage || 'erro desconhecido'}`
              )
            );
            return;
          }
          finished = true;
          clearTimeout(timer);
          resolveResult(msg.payload);
        } else if (msg.type === 'FATAL') {
          finished = true;
          abortAll(new Error(`[WORKER_FATAL:${msg.workerId}] ${msg.errorMessage}`));
        }
      });

      child.on('exit', (code, signal) => {
        if (!finished && !aborted) {
          finished = true;
          abortAll(
            new Error(
              `Worker "${task.workerId}" encerrou inesperadamente (code=${code}, signal=${signal}). stderr=${stderrBuf}`
            )
          );
        }
      });

      child.send({ type: 'INIT_TASK', task } satisfies ParentToWorkerMessage);
    }

    const readyAllPromise = Promise.all(readyPromises);
    const resultAllPromise = Promise.all(resultPromises);
    readyAllPromise.catch(() => {});
    resultAllPromise.catch(() => {});

    await readyAllPromise;

    // Confirma múltiplos PIDs independentes antes de liberar a barreira
    const distinctPids = new Set(readyPids);
    assert.equal(
      distinctPids.size,
      tasks.length,
      `Cada worker deve rodar em um processo OS distinto (${distinctPids.size}/${tasks.length})`
    );

    // Libera todos simultaneamente
    for (const child of children) {
      child.send({ type: 'GO' } satisfies ParentToWorkerMessage);
    }

    return await resultAllPromise;
  } finally {
    for (const t of timers) {
      clearTimeout(t);
    }
    await terminateWorkersAndWait(children);
  }
}

async function runDistributedSchedulerLockRace(params: {
  kioskId: string;
  asOfDate: string;
  asOfMs: number;
  timeoutMs?: number;
}): Promise<{ holderResult: WorkerResultPayload; challengerResult: WorkerResultPayload }> {
  assertPreviewPostgresAuthorization(process.env);
  const timeoutMs = params.timeoutMs ?? 30000;
  const holder = spawnWorkerProcess();
  const challenger = spawnWorkerProcess();

  let holderStderr = '';
  let challengerStderr = '';
  holder.stderr?.on('data', (d) => {
    holderStderr += String(d);
  });
  challenger.stderr?.on('data', (d) => {
    challengerStderr += String(d);
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let holderReady!: () => void;
    let challengerReady!: () => void;
    let lockHeld!: () => void;
    let holderDone!: (r: WorkerResultPayload) => void;
    let challengerDone!: (r: WorkerResultPayload) => void;
    const rejectors: Array<(e: Error) => void> = [];
    let aborted = false;

    const failAll = (e: Error) => {
      if (aborted) return;
      aborted = true;
      if (timer) clearTimeout(timer);
      for (const r of rejectors) {
        r(e);
      }
      for (const c of [holder, challenger]) {
        if (isChildAlive(c)) {
          try {
            c.kill('SIGTERM');
          } catch {
            // ignore
          }
        }
      }
    };

    const pHolderReady = new Promise<void>((res, rej) => {
      holderReady = res;
      rejectors.push(rej);
    });
    const pChallengerReady = new Promise<void>((res, rej) => {
      challengerReady = res;
      rejectors.push(rej);
    });
    const pLockHeld = new Promise<void>((res, rej) => {
      lockHeld = res;
      rejectors.push(rej);
    });
    const pHolderDone = new Promise<WorkerResultPayload>((res, rej) => {
      holderDone = res;
      rejectors.push(rej);
    });
    const pChallengerDone = new Promise<WorkerResultPayload>((res, rej) => {
      challengerDone = res;
      rejectors.push(rej);
    });

    timer = setTimeout(() => {
      failAll(
        new Error(
          `Timeout lock race. holderStderr=${holderStderr} challengerStderr=${challengerStderr}`
        )
      );
    }, timeoutMs);

    let holderFinished = false;
    let challengerFinished = false;

    holder.on('message', (msg: WorkerToParentMessage) => {
      if (aborted) return;
      if (msg.type === 'READY') holderReady();
      else if (msg.type === 'LOCK_HELD') lockHeld();
      else if (msg.type === 'RESULT') {
        holderFinished = true;
        holderDone(msg.payload);
      } else if (msg.type === 'FATAL') {
        holderFinished = true;
        failAll(new Error(`[WORKER_FATAL:${msg.workerId}] ${msg.errorMessage}`));
      }
    });
    challenger.on('message', (msg: WorkerToParentMessage) => {
      if (aborted) return;
      if (msg.type === 'READY') challengerReady();
      else if (msg.type === 'RESULT') {
        challengerFinished = true;
        challengerDone(msg.payload);
      } else if (msg.type === 'FATAL') {
        challengerFinished = true;
        failAll(new Error(`[WORKER_FATAL:${msg.workerId}] ${msg.errorMessage}`));
      }
    });

    holder.on('exit', (code, signal) => {
      if (!holderFinished && !aborted) {
        failAll(new Error(`Holder exited early (code=${code}, signal=${signal}): ${holderStderr}`));
      }
    });
    challenger.on('exit', (code, signal) => {
      if (!challengerFinished && !aborted) {
        failAll(
          new Error(`Challenger exited early (code=${code}, signal=${signal}): ${challengerStderr}`)
        );
      }
    });

    holder.send({
      type: 'INIT_TASK',
      task: {
        kind: 'scheduler_lock_holder',
        workerId: 'sched_holder',
        kioskId: params.kioskId,
        asOfDate: params.asOfDate,
        asOfMs: params.asOfMs,
      },
    });
    challenger.send({
      type: 'INIT_TASK',
      task: {
        kind: 'scheduler_lock_challenger',
        workerId: 'sched_challenger',
        kioskId: params.kioskId,
        asOfDate: params.asOfDate,
        asOfMs: params.asOfMs,
      },
    });

    const pReadyAll = Promise.all([pHolderReady, pChallengerReady]);
    pReadyAll.catch(() => {});
    pLockHeld.catch(() => {});
    pHolderDone.catch(() => {});
    pChallengerDone.catch(() => {});

    await pReadyAll;
    assert.notEqual(holder.pid, challenger.pid, 'Workers do lock distribuído devem ter PIDs distintos');

    holder.send({ type: 'GO' });
    await pLockHeld;

    // Com o advisory lock retido no Processo A, Processo B tenta adquirir e deve receber acquired=false
    challenger.send({ type: 'GO' });
    const challengerResult = await pChallengerDone;

    // Libera o lock no Processo A para concluir o catch-up escopado ao quiosque sintético
    holder.send({ type: 'RELEASE_LOCK' });
    const holderResult = await pHolderDone;

    clearTimeout(timer);
    return { holderResult, challengerResult };
  } finally {
    if (timer) clearTimeout(timer);
    await terminateWorkersAndWait([holder, challenger]);
  }
}

// ============================================================================
// HELPERS DE FIXTURE SINTÉTICA (SOMENTE PREFIXO kiosk_mp_${runId}_)
// ============================================================================

function buildSyntheticKioskProfile(kioskId: string, totalUmbrellas = 5): KioskProfile {
  const umbrellas: UmbrellaSession[] = Array.from({ length: totalUmbrellas }, (_, idx) => {
    const num = idx + 1;
    return {
      umbrellaId: `umb_${kioskId}_${num}`,
      umbrellaNumber: num,
      qrCodeHash: `QR-${kioskId}-${num}`,
      qrVersion: 1,
      qrActive: true,
      status: 'Livre',
      customerName: '',
      customerPhone: '',
      securityCode: '',
      locationEnabled: false,
      coordinates: '',
      peopleCount: 2,
      limitMode: 'per_person',
      spendingLimit: 150,
      checkInTime: '',
    };
  });

  return {
    id: kioskId,
    code: kioskId.slice(-12).toUpperCase(),
    name: `Quiosque Sintético ${kioskId}`,
    legalName: `PraiaPay Teste ${kioskId} LTDA`,
    documentType: 'CNPJ',
    documentNumber: '00.000.000/0001-00',
    beach: 'Praia Sintética MP',
    city: 'Rio de Janeiro',
    state: 'RJ',
    phone: '(21) 99999-0000',
    email: `${kioskId}@sintetico.praiapay.local`,
    region: 'Sudeste',
    totalUmbrellas,
    occupiedUmbrellas: 0,
    activeOrdersCount: 0,
    avgWaitMinutes: 10,
    monthlyRevenue: 0,
    monthlyGrowthPercent: 0,
    targetGrowthPercent: 20,
    monetizationModel: 'percentage',
    fixedMonthlyFee: 0,
    commissionPercentage: 2.0,
    managerName: 'Gerente Sintético MP',
    rating: 5.0,
    status: 'ativo',
    attendants: [],
    menu: [],
    umbrellas,
    orders: [],
  };
}

async function createAndRegisterSyntheticKiosk(
  storage: PostgresOperationsStorage,
  createdKioskIds: Set<string>,
  runId: string,
  suffix: string,
  totalUmbrellas = 5
): Promise<string> {
  const kioskId = `${buildSyntheticPrefix(runId)}${suffix}`;
  assertSyntheticKioskIds([kioskId], runId);
  createdKioskIds.add(kioskId);
  await storage.createKiosk(buildSyntheticKioskProfile(kioskId, totalUmbrellas));
  return kioskId;
}

async function openAndDeliverSingleOrder(params: {
  storage: PostgresOperationsStorage;
  kioskId: string;
  umbrellaNumber: number;
  menuItemId: string;
  quantity: number;
  customerPhone: string;
  deviceId: string;
  clientRequestId: string;
}): Promise<void> {
  const { storage, kioskId, umbrellaNumber, menuItemId, quantity, customerPhone, deviceId, clientRequestId } =
    params;

  await storage.openComandaAtomic({
    kioskId,
    umbrellaNumber,
    customerName: `Cliente MP #${umbrellaNumber}`,
    customerPhone,
    securityCode: '1234',
    peopleCount: 2,
    limitMode: 'total',
    spendingLimit: 500,
    customerPhoneProof: {
      verified: true,
      verificationId: `proof_${clientRequestId}`,
      verifiedAt: Date.now(),
    },
    registeredDeviceId: deviceId,
    registeredDeviceLabel: 'Device MP',
    requireRegisteredContext: true,
  });

  const { order } = await storage.placeOrder({
    kioskId,
    umbrellaNumber,
    menuItemId,
    quantity,
    orderedVia: 'Teclado',
    clientRequestId,
  });

  await storage.updateOrderStatus({
    kioskId,
    orderId: order.id,
    newStatus: 'Pronto para entrega',
    performedByAttendantId: 'mp_att_setup',
    performedByAttendantName: 'Atendente Setup MP',
  });

  await storage.confirmOrderReceipt({
    kioskId,
    umbrellaNumber,
    orderId: order.id,
    pin: order.deliveryPin!,
  });
}

// ============================================================================
// ORQUESTRADOR DOS 8 CENÁRIOS CONTRA O POSTGRESQL DE PREVIEW
// ============================================================================

async function runMultiProcessConcurrencySuite(): Promise<void> {
  process.env.PRAIAPAY_DISABLE_BILLING_SCHEDULER = '1';
  assertPreviewPostgresAuthorization(process.env);
  assertPreviewPostgresEnvConfig(process.env);

  const runId = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const createdKioskIds = new Set<string>();
  const pool = new Pool(resolvePostgresPoolConfig(undefined, process.env));
  const storage = new PostgresOperationsStorage(resolvePostgresPoolConfig(undefined, process.env));

  let cleanupPromise: Promise<void> | null = null;
  const performSafeCleanup = (reason: string): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      await terminateWorkersAndWait(Array.from(activeChildren));

      const stillActiveWorkers = Array.from(activeChildren).filter((c) => isChildAlive(c));
      if (stillActiveWorkers.length > 0) {
        throw new Error(
          `[MP_CLEANUP_ABORT] Impossível executar DELETE com ${stillActiveWorkers.length} worker(s) ainda ativo(s).`
        );
      }

      const ids = Array.from(createdKioskIds);
      if (ids.length > 0) {
        console.log(`\n🧹 Limpando ${ids.length} quiosque(s) sintético(s) (${reason})...`);
        const counts = await cleanupRunData(pool, ids, runId);
        console.log(`✅ Limpeza transacional concluída (kiosks removidos: ${counts.kiosks ?? 0}).`);
      }
    })();
    return cleanupPromise;
  };

  const handleSignal = (sig: NodeJS.Signals) => {
    console.error(`\n⚠️ Sinal ${sig} recebido. Encerrando workers antes da limpeza segura (runId=${runId})...`);
    performSafeCleanup(`signal_${sig}`)
      .catch((err) => console.error('Erro na limpeza por sinal:', err))
      .finally(async () => {
        await storage.close().catch(() => {});
        await pool.end().catch(() => {});
        process.exit(1);
      });
  };

  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  console.log('==================================================================');
  console.log(`PRAIAPAY — TESTES DE CONCORRÊNCIA MULTI-PROCESSO (runId=${runId})`);
  console.log('==================================================================\n');

  try {
    // Gate obrigatório pré-escrita (#3)
    await verifyLivePreviewPostgresIdentity(pool);
    console.log(
      `✅ Guard validado: NODE_ENV=${process.env.NODE_ENV}, DB=${EXPECTED_PREVIEW_DATABASE}, USER=${EXPECTED_PREVIEW_USER}`
    );

    // Snapshot baseline identificado pré-execução (#9)
    const beforeSnapshot = await captureBaselineSnapshot(pool, runId);
    assert.ok(
      beforeSnapshot.protectedKiosk,
      `Quiosque protegido ${PROTECTED_PREVIEW_KIOSK_ID} (${PROTECTED_PREVIEW_KIOSK_NAME}) deve existir no baseline.`
    );
    assert.equal(
      beforeSnapshot.syntheticLeaksCount,
      0,
      'Não pode haver resíduos deste runId antes do início.'
    );
    console.log(
      `✅ Baseline identificado capturado (${beforeSnapshot.kiosks.length} quiosques pré-existentes, protegido=${beforeSnapshot.protectedKiosk.name}).\n`
    );

    const todayBr = getBrazilDateStr();

    // ------------------------------------------------------------------------
    // CENÁRIO 1: Finalização concorrente de comanda (finalizeBillClosing)
    // ------------------------------------------------------------------------
    {
      const k1 = await createAndRegisterSyntheticKiosk(storage, createdKioskIds, runId, 's1', 3);
      const item = await storage.addMenuItem(k1, {
        name: 'Água de Coco MP',
        category: 'Bebidas',
        description: 'Teste MP S1',
        price: 25,
        prepTimeMinutes: 5,
        inStock: true,
        stockQuantity: 20,
      });

      await openAndDeliverSingleOrder({
        storage,
        kioskId: k1,
        umbrellaNumber: 1,
        menuItemId: item.id,
        quantity: 2, // Subtotal = 50.00
        customerPhone: '(21) 99000-0001',
        deviceId: `dev_${runId}_s1`,
        clientRequestId: `req_${runId}_s1`,
      });

      await storage.requestBillClosing({
        kioskId: k1,
        umbrellaNumber: 1,
        peopleCount: 2,
        tipIncluded: true, // + 5.00 => Total = 55.00
        paymentMethod: 'card_100',
      });
      await storage.acceptBillClosing({
        kioskId: k1,
        umbrellaNumber: 1,
        attendantId: 'att_mp_s1',
        attendantName: 'Atendente MP S1',
      });

      const results = await runBarrierTasks([
        { kind: 'finalize_bill_closing', workerId: 's1_p1', kioskId: k1, umbrellaNumber: 1, amount: 55 },
        { kind: 'finalize_bill_closing', workerId: 's1_p2', kioskId: k1, umbrellaNumber: 1, amount: 55 },
      ]);

      assert.equal(results.every((r) => r.ok), true, 'Ambos os processos devem resolver sem falha');
      const alreadyFlags = results.map((r) => Boolean(r.value?.alreadyFinalized));
      assert.equal(alreadyFlags.filter((f) => f === false).length, 1, 'Exatamente 1 processo finaliza');
      assert.equal(alreadyFlags.filter((f) => f === true).length, 1, 'Exatamente 1 processo recebe alreadyFinalized=true');

      const closingsRes = await pool.query('SELECT * FROM daily_closings WHERE kiosk_id = $1', [k1]);
      const receiptsRes = await pool.query('SELECT * FROM closed_comanda_receipts WHERE kiosk_id = $1', [k1]);
      const entriesRes = await pool.query('SELECT * FROM comanda_payment_entries WHERE kiosk_id = $1', [k1]);
      const umbRes = await pool.query(
        'SELECT status, active_sale_id FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = 1',
        [k1]
      );

      assert.equal(closingsRes.rows.length, 1, 'Exatamente 1 daily_closing gravado');
      assert.equal(Number(closingsRes.rows[0].day_sales_subtotal), 50);
      assert.equal(Number(closingsRes.rows[0].day_tips_collected), 5);
      assert.equal(Number(closingsRes.rows[0].commission_due), 1);
      assert.equal(receiptsRes.rows.length, 1, 'Exatamente 1 closed_comanda_receipt gravado');
      assert.equal(entriesRes.rows.length, 1, 'Exatamente 1 comanda_payment_entry gravado');
      assert.equal(umbRes.rows[0].status, 'Livre');
      assert.equal(umbRes.rows[0].active_sale_id, null);
      console.log('✅ Cenário 1 PASSOU: finalizeBillClosing concorrente entre 2 processos sem duplicidade.');
    }

    // ------------------------------------------------------------------------
    // CENÁRIO 2: Corrida cancelBillClosing vs acceptBillClosing / finalizeBillClosing
    // ------------------------------------------------------------------------
    {
      const k2 = await createAndRegisterSyntheticKiosk(storage, createdKioskIds, runId, 's2', 4);
      const item = await storage.addMenuItem(k2, {
        name: 'Porção MP S2',
        category: 'Porções',
        description: 'Teste MP S2',
        price: 30,
        prepTimeMinutes: 5,
        inStock: true,
        stockQuantity: 20,
      });

      // 2A: acceptBillClosing vs cancelBillClosing (cliente) no guarda-sol #1
      await openAndDeliverSingleOrder({
        storage,
        kioskId: k2,
        umbrellaNumber: 1,
        menuItemId: item.id,
        quantity: 1,
        customerPhone: '(21) 99000-0002',
        deviceId: `dev_${runId}_s2_1`,
        clientRequestId: `req_${runId}_s2_1`,
      });
      await storage.requestBillClosing({
        kioskId: k2,
        umbrellaNumber: 1,
        peopleCount: 1,
        tipIncluded: false,
        paymentMethod: 'card_100',
      });

      const res2a = await runBarrierTasks([
        { kind: 'accept_bill_closing', workerId: 's2a_accept', kioskId: k2, umbrellaNumber: 1 },
        {
          kind: 'cancel_bill_closing',
          workerId: 's2a_cancel',
          kioskId: k2,
          umbrellaNumber: 1,
          canceledByClient: true,
        },
      ]);

      const acceptRes = res2a.find((r) => r.workerId === 's2a_accept')!;
      const cancelRes = res2a.find((r) => r.workerId === 's2a_cancel')!;
      assert.notEqual(
        acceptRes.ok,
        cancelRes.ok,
        'Em corrida accept vs cancel cliente, exatamente 1 vence e o outro falha atomicamente'
      );

      const umb2a = await storage.getUmbrella(k2, 1);
      if (acceptRes.ok) {
        assert.equal(umb2a?.billClosing?.status, 'aceito_em_deslocamento');
        assert.match(cancelRes.errorMessage || '', /após o aceite do quiosque/i);
      } else {
        assert.equal(umb2a?.billClosing ?? null, null);
        assert.match(acceptRes.errorMessage || '', /Não há solicitação de fechamento pendente/i);
      }

      // 2B: finalizeBillClosing vs cancelBillClosing (operador) no guarda-sol #2
      await openAndDeliverSingleOrder({
        storage,
        kioskId: k2,
        umbrellaNumber: 2,
        menuItemId: item.id,
        quantity: 1, // R$ 30.00
        customerPhone: '(21) 99000-0022',
        deviceId: `dev_${runId}_s2_2`,
        clientRequestId: `req_${runId}_s2_2`,
      });
      await storage.requestBillClosing({
        kioskId: k2,
        umbrellaNumber: 2,
        peopleCount: 1,
        tipIncluded: false,
        paymentMethod: 'card_100',
      });
      await storage.acceptBillClosing({
        kioskId: k2,
        umbrellaNumber: 2,
        attendantId: 'att_mp_s2',
        attendantName: 'Atendente MP S2',
      });

      const res2b = await runBarrierTasks([
        { kind: 'finalize_bill_closing', workerId: 's2b_finalize', kioskId: k2, umbrellaNumber: 2, amount: 30 },
        {
          kind: 'cancel_bill_closing',
          workerId: 's2b_cancel_op',
          kioskId: k2,
          umbrellaNumber: 2,
          canceledByClient: false,
          performedByOperatorId: 'op_mp_s2',
          performedByRole: 'gerente',
        },
      ]);

      const fin2b = res2b.find((r) => r.workerId === 's2b_finalize')!;
      const can2b = res2b.find((r) => r.workerId === 's2b_cancel_op')!;
      assert.equal(fin2b.ok, true, 'Finalize deve completar consistentemente');

      const closings2b = await pool.query(
        'SELECT * FROM daily_closings WHERE kiosk_id = $1 AND umbrella_number = 2',
        [k2]
      );
      const umb2b = await pool.query(
        'SELECT status, bill_closing FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = 2',
        [k2]
      );
      assert.equal(closings2b.rows.length, 1, 'Exatamente 1 daily_closing para guarda-sol #2');
      assert.equal(umb2b.rows[0].status, 'Livre', 'Guarda-sol #2 deve estar Livre ao final');
      if (!can2b.ok) {
        assert.match(can2b.errorMessage || '', /Não há comanda aberta/i);
      }
      console.log('✅ Cenário 2 PASSOU: Corridas cancelBillClosing vs accept/finalize mantêm invariantes no PostgreSQL.');
    }

    // ------------------------------------------------------------------------
    // CENÁRIO 3: Fechamento diário de caixa concorrente (recordDailyCashClosing)
    // ------------------------------------------------------------------------
    {
      const k3 = await createAndRegisterSyntheticKiosk(storage, createdKioskIds, runId, 's3', 3);
      const item = await storage.addMenuItem(k3, {
        name: 'Prato MP S3',
        category: 'Pratos',
        description: 'Teste MP S3',
        price: 40,
        prepTimeMinutes: 5,
        inStock: true,
        stockQuantity: 20,
      });

      // Duas comandas finalizadas: 40.00 + 40.00 = 80.00 (comissão 2% = 1.60)
      for (const umbNum of [1, 2]) {
        await openAndDeliverSingleOrder({
          storage,
          kioskId: k3,
          umbrellaNumber: umbNum,
          menuItemId: item.id,
          quantity: 1,
          customerPhone: `(21) 99000-003${umbNum}`,
          deviceId: `dev_${runId}_s3_${umbNum}`,
          clientRequestId: `req_${runId}_s3_${umbNum}`,
        });
        await storage.requestBillClosing({
          kioskId: k3,
          umbrellaNumber: umbNum,
          peopleCount: 1,
          tipIncluded: false,
          paymentMethod: 'card_100',
        });
        await storage.finalizeBillClosing({
          kioskId: k3,
          umbrellaNumber: umbNum,
          paymentEntries: [{ modality: 'debito', amount: 40 }],
          posAmountReceived: 40,
          posDifference: 0,
        });
      }

      const res3 = await runBarrierTasks([
        {
          kind: 'record_daily_cash_closing',
          workerId: 's3_p1',
          kioskId: k3,
          closingDate: todayBr,
          closedByOperatorId: 'op_mp_s3_1',
          closedByOperatorName: 'Gerente 1 MP',
        },
        {
          kind: 'record_daily_cash_closing',
          workerId: 's3_p2',
          kioskId: k3,
          closingDate: todayBr,
          closedByOperatorId: 'op_mp_s3_2',
          closedByOperatorName: 'Gerente 2 MP',
        },
      ]);

      assert.equal(res3.every((r) => r.ok), true);
      const alreadyFlags = res3.map((r) => Boolean(r.value?.alreadyClosed));
      assert.equal(alreadyFlags.filter((f) => f === false).length, 1, 'Exatamente 1 fechamento inédito');
      assert.equal(alreadyFlags.filter((f) => f === true).length, 1, 'Exatamente 1 retorno alreadyClosed=true');
      assert.equal(res3[0].value.closing.id, res3[1].value.closing.id, 'Mesmo closing.id retornado');

      const cashRes = await pool.query('SELECT * FROM daily_cash_closings WHERE kiosk_id = $1', [k3]);
      assert.equal(cashRes.rows.length, 1, 'Exatamente 1 registro em daily_cash_closings');
      assert.equal(Number(cashRes.rows[0].sales_count), 2);
      assert.equal(Number(cashRes.rows[0].day_sales_subtotal), 80);
      assert.equal(Number(cashRes.rows[0].commission_due), 1.6);
      console.log('✅ Cenário 3 PASSOU: recordDailyCashClosing concorrente sem duplicidade.');
    }

    // ------------------------------------------------------------------------
    // CENÁRIO 4: Pagamentos de cobrança concorrentes (replay, parciais e teto)
    // ------------------------------------------------------------------------
    {
      const k4 = await createAndRegisterSyntheticKiosk(storage, createdKioskIds, runId, 's4', 2);
      const nowMs = Date.UTC(2026, 10, 25, 15, 0, 0);
      const closingTs = Date.UTC(2026, 10, 10, 15, 0, 0);

      // Venda sintética de R$ 5.000,00 -> Comissão 2% = R$ 100,00 no ciclo 2026-11-Q1 (vencimento 2026-11-20)
      await pool.query(
        `INSERT INTO daily_closings (
          id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
          commission_percentage, commission_due, status, closed_at,
          payment_status, settlement_mode
        ) VALUES ($1, $2, '2026-11-10', 5000.00, 0.00, 2.00, 100.00, 'aberto', $3, 'pago', 'fatura_manual')`,
        [`close_${runId}_s4_1`, k4, closingTs]
      );

      const cycleOut = await generateBiweeklyCycleForKiosk(storage, {
        kioskId: k4,
        cycleKey: '2026-11-Q1',
        asOfDate: '2026-11-18',
        asOfMs: Date.UTC(2026, 10, 18, 15, 0, 0),
      });
      const cycleId = cycleOut.cycle.id;
      assert.equal(cycleOut.cycle.netCommissionDue, 100);

      // 4A: Replay idempotente simultâneo (mesma idempotencyKey, R$ 40,00)
      const replayKey = `idem_${runId}_4a`;
      const res4a = await runBarrierTasks([
        {
          kind: 'record_billing_payment',
          workerId: 's4a_p1',
          kioskId: k4,
          cycleId,
          idempotencyKey: replayKey,
          amount: 40,
          asOfDate: '2026-11-18',
          asOfMs: nowMs,
        },
        {
          kind: 'record_billing_payment',
          workerId: 's4a_p2',
          kioskId: k4,
          cycleId,
          idempotencyKey: replayKey,
          amount: 40,
          asOfDate: '2026-11-18',
          asOfMs: nowMs,
        },
      ]);
      assert.equal(res4a.every((r) => r.ok), true);
      const dupFlags = res4a.map((r) => Boolean(r.value?.isDuplicate));
      assert.equal(dupFlags.filter((d) => d === false).length, 1);
      assert.equal(dupFlags.filter((d) => d === true).length, 1);
      assert.equal(res4a[0].value.payment.id, res4a[1].value.payment.id);

      // 4B: Dois pagamentos parciais distintos simultâneos (R$ 35,00 + R$ 25,00 = saldo R$ 60,00)
      const res4b = await runBarrierTasks([
        {
          kind: 'record_billing_payment',
          workerId: 's4b_p1',
          kioskId: k4,
          cycleId,
          idempotencyKey: `idem_${runId}_4b_1`,
          amount: 35,
          asOfDate: '2026-11-18',
          asOfMs: nowMs,
        },
        {
          kind: 'record_billing_payment',
          workerId: 's4b_p2',
          kioskId: k4,
          cycleId,
          idempotencyKey: `idem_${runId}_4b_2`,
          amount: 25,
          asOfDate: '2026-11-18',
          asOfMs: nowMs,
        },
      ]);
      assert.equal(res4b.every((r) => r.ok && r.value.isDuplicate === false), true);

      const cycleAfter4b = await storage.getBillingCycleById(cycleId);
      assert.equal(cycleAfter4b?.paidAmount, 100);
      assert.equal(cycleAfter4b?.remainingAmount, 0);
      assert.equal(cycleAfter4b?.status, 'pago');

      // 4C: Dois pagamentos concorrentes disputando saldo restante de R$ 50,00 (cada um tentando R$ 50,00)
      const k4c = await createAndRegisterSyntheticKiosk(storage, createdKioskIds, runId, 's4c', 2);
      await pool.query(
        `INSERT INTO daily_closings (
          id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
          commission_percentage, commission_due, status, closed_at,
          payment_status, settlement_mode
        ) VALUES ($1, $2, '2026-11-10', 2500.00, 0.00, 2.00, 50.00, 'aberto', $3, 'pago', 'fatura_manual')`,
        [`close_${runId}_s4c_1`, k4c, closingTs]
      );
      const cycle4c = (
        await generateBiweeklyCycleForKiosk(storage, {
          kioskId: k4c,
          cycleKey: '2026-11-Q1',
          asOfDate: '2026-11-18',
          asOfMs: Date.UTC(2026, 10, 18, 15, 0, 0),
        })
      ).cycle;

      const res4c = await runBarrierTasks([
        {
          kind: 'record_billing_payment',
          workerId: 's4c_p1',
          kioskId: k4c,
          cycleId: cycle4c.id,
          idempotencyKey: `idem_${runId}_4c_1`,
          amount: 50,
          asOfDate: '2026-11-18',
          asOfMs: nowMs,
        },
        {
          kind: 'record_billing_payment',
          workerId: 's4c_p2',
          kioskId: k4c,
          cycleId: cycle4c.id,
          idempotencyKey: `idem_${runId}_4c_2`,
          amount: 50,
          asOfDate: '2026-11-18',
          asOfMs: nowMs,
        },
      ]);
      assert.equal(res4c.filter((r) => r.ok).length, 1, 'Somente 1 pagamento final deve ser aceito');
      assert.equal(res4c.filter((r) => !r.ok).length, 1, 'O segundo pagamento acima do saldo deve ser rejeitado');
      const finalCycle4c = await storage.getBillingCycleById(cycle4c.id);
      assert.equal(finalCycle4c?.paidAmount, 50);
      assert.equal(finalCycle4c?.remainingAmount, 0);
      console.log('✅ Cenário 4 PASSOU: Replay idempotente, parciais e teto de pagamento em PostgreSQL.');
    }

    // ------------------------------------------------------------------------
    // CENÁRIO 5: Corrida suspensão por inadimplência vs quitação integral
    // ------------------------------------------------------------------------
    {
      const k5 = await createAndRegisterSyntheticKiosk(storage, createdKioskIds, runId, 's5', 2);
      const saleTs = Date.UTC(2026, 9, 5, 15, 0, 0); // 2026-10-05
      await pool.query(
        `INSERT INTO daily_closings (
          id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
          commission_percentage, commission_due, status, closed_at,
          payment_status, settlement_mode
        ) VALUES ($1, $2, '2026-10-05', 2500.00, 0.00, 2.00, 50.00, 'aberto', $3, 'pago', 'fatura_manual')`,
        [`close_${runId}_s5_1`, k5, saleTs]
      );

      // Ciclo 2026-10-Q1 vence em 2026-10-21; avaliando em 2026-11-10 => 20 dias de atraso (>= 15 dias)
      const asOfDate5 = '2026-11-10';
      const asOfMs5 = Date.UTC(2026, 10, 10, 15, 0, 0);
      const cycle5 = (
        await generateBiweeklyCycleForKiosk(storage, {
          kioskId: k5,
          cycleKey: '2026-10-Q1',
          asOfDate: asOfDate5,
          asOfMs: asOfMs5,
        })
      ).cycle;
      assert.equal(cycle5.status, 'vencido');

      const res5 = await runBarrierTasks([
        {
          kind: 'suspend_delinquency',
          workerId: 's5_suspend',
          kioskId: k5,
          asOfDate: asOfDate5,
          asOfMs: asOfMs5,
          suspensionDays: 15,
          runId,
        },
        {
          kind: 'record_billing_payment',
          workerId: 's5_pay',
          kioskId: k5,
          cycleId: cycle5.id,
          idempotencyKey: `idem_${runId}_s5_pay`,
          amount: 50,
          asOfDate: asOfDate5,
          asOfMs: asOfMs5,
        },
      ]);

      assert.equal(res5.every((r) => r.ok), true, 'Ambos os workers devem concluir sem deadlock');

      const kiosk5After = await pool.query(
        'SELECT status, billing_status FROM kiosks WHERE id = $1',
        [k5]
      );
      const cycle5After = await storage.getBillingCycleById(cycle5.id);
      assert.equal(cycle5After?.status, 'pago');
      assert.equal(cycle5After?.remainingAmount, 0);
      assert.equal(
        kiosk5After.rows[0].status,
        'ativo',
        'Após quitação integral concorrente, o quiosque nunca pode permanecer suspenso'
      );
      assert.equal(kiosk5After.rows[0].billing_status, 'regular');
      console.log('✅ Cenário 5 PASSOU: Corrida suspensão por inadimplência vs quitação integral consistente.');
    }

    // ------------------------------------------------------------------------
    // CENÁRIO 6: Advisory lock distribuído do scheduler e geração simultânea
    // ------------------------------------------------------------------------
    {
      const k6 = await createAndRegisterSyntheticKiosk(storage, createdKioskIds, runId, 's6', 2);
      await pool.query(
        `INSERT INTO daily_closings (
          id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
          commission_percentage, commission_due, status, closed_at,
          payment_status, settlement_mode
        ) VALUES
        ($1, $2, '2026-10-05', 100.00, 0.00, 2.00, 2.00, 'aberto', $3, 'pago', 'fatura_manual'),
        ($4, $2, '2026-10-18', 150.00, 0.00, 2.00, 3.00, 'aberto', $5, 'pago', 'fatura_manual')`,
        [
          `close_${runId}_s6_q1`,
          k6,
          Date.UTC(2026, 9, 5, 15, 0, 0),
          `close_${runId}_s6_q2`,
          Date.UTC(2026, 9, 18, 15, 0, 0),
        ]
      );

      // 6A: Lock distribuído pg_try_advisory_lock entre 2 processos independentes
      const { holderResult, challengerResult } = await runDistributedSchedulerLockRace({
        kioskId: k6,
        asOfDate: '2026-10-20',
        asOfMs: Date.UTC(2026, 9, 20, 15, 0, 0),
      });
      assert.equal(holderResult.ok, true);
      assert.equal(challengerResult.ok, true);
      assert.equal(holderResult.value.acquired, true, 'Processo A deve adquirir o advisory lock');
      assert.equal(
        challengerResult.value.acquired,
        false,
        'Processo B deve receber acquired=false enquanto Processo A mantém o advisory lock'
      );

      // 6B: Upsert simultâneo do ciclo 2026-10-Q2 em 2 processos
      const res6b = await runBarrierTasks([
        {
          kind: 'upsert_billing_cycle',
          workerId: 's6b_p1',
          kioskId: k6,
          cycleKey: '2026-10-Q2',
          asOfDate: '2026-11-02',
          asOfMs: Date.UTC(2026, 10, 2, 15, 0, 0),
        },
        {
          kind: 'upsert_billing_cycle',
          workerId: 's6b_p2',
          kioskId: k6,
          cycleKey: '2026-10-Q2',
          asOfDate: '2026-11-02',
          asOfMs: Date.UTC(2026, 10, 2, 15, 0, 0),
        },
      ]);
      assert.equal(res6b.every((r) => r.ok), true);

      const cycles6 = await pool.query(
        'SELECT * FROM kiosk_billing_cycles WHERE kiosk_id = $1 ORDER BY cycle_key ASC',
        [k6]
      );
      assert.equal(cycles6.rows.length, 2, 'Exatamente 2 ciclos (2026-10-Q1 e 2026-10-Q2) sem duplicatas');
      const q2Row = cycles6.rows.find((r) => r.cycle_key === '2026-10-Q2');
      assert.ok(q2Row);
      assert.equal(Number(q2Row.products_subtotal), 150);
      assert.equal(Number(q2Row.net_commission_due), 3);
      console.log('✅ Cenário 6 PASSOU: Lock distribuído PostgreSQL e geração concorrente de ciclos.');

      // ----------------------------------------------------------------------
      // CENÁRIO 7: Avisos de cobrança idempotentes (upsertBillingNoticeIdempotentAtomic)
      // ----------------------------------------------------------------------
      const dedupKey = `notice_mp_${runId}_7`;
      const res7 = await runBarrierTasks([
        {
          kind: 'upsert_billing_notice',
          workerId: 's7_p1',
          cycleId: String(q2Row.id),
          kioskId: k6,
          dedupKey,
        },
        {
          kind: 'upsert_billing_notice',
          workerId: 's7_p2',
          cycleId: String(q2Row.id),
          kioskId: k6,
          dedupKey,
        },
      ]);
      assert.equal(res7.every((r) => r.ok), true);
      assert.equal(res7.filter((r) => r.value.created === true).length, 1);
      assert.equal(res7.filter((r) => r.value.claimedForDispatch === true).length, 1);
      assert.equal(res7.filter((r) => r.value.claimedForDispatch === false).length, 1);
      assert.equal(res7[0].value.notice.id, res7[1].value.notice.id);

      const noticesRes = await pool.query(
        'SELECT * FROM kiosk_billing_notices WHERE kiosk_id = $1 AND dedup_key = $2',
        [k6, dedupKey]
      );
      assert.equal(noticesRes.rows.length, 1);
      console.log('✅ Cenário 7 PASSOU: upsertBillingNoticeIdempotentAtomic com exatamente 1 claim.');
    }

    // ------------------------------------------------------------------------
    // CENÁRIO 8: Concorrência em abertura de comanda, pedido idempotente e estoque limitado
    // ------------------------------------------------------------------------
    {
      const k8 = await createAndRegisterSyntheticKiosk(storage, createdKioskIds, runId, 's8', 3);
      const itemUnlimited = await storage.addMenuItem(k8, {
        name: 'Cerveja MP S8',
        category: 'Bebidas',
        description: 'Estoque amplo',
        price: 15,
        prepTimeMinutes: 3,
        inStock: true,
        stockQuantity: 50,
      });
      const itemLimited = await storage.addMenuItem(k8, {
        name: 'Lagosta Exclusiva MP S8',
        category: 'Pratos',
        description: 'Apenas 1 unidade',
        price: 90,
        prepTimeMinutes: 15,
        inStock: true,
        stockQuantity: 1,
      });

      // 8A: openComandaAtomic concorrente no mesmo guarda-sol #1
      const res8a = await runBarrierTasks([
        {
          kind: 'open_comanda',
          workerId: 's8a_p1',
          kioskId: k8,
          umbrellaNumber: 1,
          customerName: 'Cliente A',
          customerPhone: '(21) 99000-0801',
          registeredDeviceId: `dev_${runId}_8a_1`,
        },
        {
          kind: 'open_comanda',
          workerId: 's8a_p2',
          kioskId: k8,
          umbrellaNumber: 1,
          customerName: 'Cliente B',
          customerPhone: '(21) 99000-0802',
          registeredDeviceId: `dev_${runId}_8a_2`,
        },
      ]);
      assert.equal(res8a.filter((r) => r.ok).length, 1, 'Somente 1 processo abre a comanda #1');
      assert.equal(res8a.filter((r) => !r.ok).length, 1);
      const failed8a = res8a.find((r) => !r.ok)!;
      assert.match(failed8a.errorMessage || '', /ESTE_GUARDA_SOL_JA_ESTA_OCUPADO/);

      // 8B: placeOrder idempotente com mesmo clientRequestId em 2 processos
      const sharedReqId = `req_${runId}_8b_dup`;
      const res8b = await runBarrierTasks([
        {
          kind: 'place_order',
          workerId: 's8b_p1',
          kioskId: k8,
          umbrellaNumber: 1,
          menuItemId: itemUnlimited.id,
          quantity: 2,
          clientRequestId: sharedReqId,
        },
        {
          kind: 'place_order',
          workerId: 's8b_p2',
          kioskId: k8,
          umbrellaNumber: 1,
          menuItemId: itemUnlimited.id,
          quantity: 2,
          clientRequestId: sharedReqId,
        },
      ]);
      assert.equal(res8b.every((r) => r.ok), true);
      assert.equal(res8b.filter((r) => r.value.isDuplicate === false).length, 1);
      assert.equal(res8b.filter((r) => r.value.isDuplicate === true).length, 1);
      assert.equal(res8b[0].value.order.id, res8b[1].value.order.id);

      const unlimitedAfter = await storage.getMenuItem(k8, itemUnlimited.id);
      assert.equal(unlimitedAfter?.stockQuantity, 48, 'Estoque debitado apenas 1 vez (50 -> 48)');

      // 8C: Estoque limitado (1 unidade) disputado por guarda-sóis #1 e #2 simultaneamente
      await storage.openComandaAtomic({
        kioskId: k8,
        umbrellaNumber: 2,
        customerName: 'Cliente #2 MP',
        customerPhone: '(21) 99000-0809',
        securityCode: '4321',
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 500,
        customerPhoneProof: {
          verified: true,
          verificationId: `verif_${runId}_8c`,
          verifiedAt: Date.now(),
        },
        registeredDeviceId: `dev_${runId}_8c_2`,
        requireRegisteredContext: true,
      });

      const res8c = await runBarrierTasks([
        {
          kind: 'place_order',
          workerId: 's8c_p1',
          kioskId: k8,
          umbrellaNumber: 1,
          menuItemId: itemLimited.id,
          quantity: 1,
          clientRequestId: `req_${runId}_8c_1`,
        },
        {
          kind: 'place_order',
          workerId: 's8c_p2',
          kioskId: k8,
          umbrellaNumber: 2,
          menuItemId: itemLimited.id,
          quantity: 1,
          clientRequestId: `req_${runId}_8c_2`,
        },
      ]);
      assert.equal(res8c.filter((r) => r.ok).length, 1, 'Somente 1 pedido pode consumir o último item em estoque');
      assert.equal(res8c.filter((r) => !r.ok).length, 1);

      const limitedAfter = await storage.getMenuItem(k8, itemLimited.id);
      assert.equal(limitedAfter?.stockQuantity, 0, 'Estoque nunca pode ficar negativo');
      assert.equal(limitedAfter?.inStock, false);

      const limitedOrdersRes = await pool.query(
        'SELECT id FROM orders WHERE kiosk_id = $1 AND menu_item_id = $2',
        [k8, itemLimited.id]
      );
      assert.equal(limitedOrdersRes.rows.length, 1, 'Exatamente 1 pedido gravado para o item de estoque unitário');
      console.log('✅ Cenário 8 PASSOU: openComandaAtomic, placeOrder idempotente e estoque limitado.');

      // Executa limpeza transacional antes da comparação de snapshot (#8, #9)
      await performSafeCleanup('suite_completed');

      const afterSnapshot = await captureBaselineSnapshot(pool, runId);
      const report = compareBaselineSnapshots(beforeSnapshot, afterSnapshot, runId);
      assert.equal(
        report.ok,
        true,
        `Falha de isolamento pós-execução:\n- ${report.failures.join('\n- ')}`
      );
      console.log(
        `✅ Snapshot pós-limpeza íntegro (0 resíduos, ${PROTECTED_PREVIEW_KIOSK_NAME} intacto, adições externas legítimas: ${report.externalConcurrentAdditions.length}).`
      );
    }

    console.log('\n🎉 TODOS OS 8 CENÁRIOS MULTI-PROCESSO CONCLUÍDOS COM SUCESSO!');
  } finally {
    await performSafeCleanup('finally_fallback').catch((err) => {
      console.error('❌ Erro durante limpeza no finally:', err);
      throw err;
    });
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);
    await storage.close().catch(() => {});
    await pool.end().catch(() => {});
  }
}

// ============================================================================
// MODO UNITÁRIO OFFLINE (--unit-only): NÃO ABRE CONEXÃO REAL COM POSTGRESQL
// ============================================================================

async function runOfflineUnitTests(): Promise<void> {
  console.log('=== INICIANDO VALIDAÇÃO UNITÁRIA OFFLINE (SEM CONEXÃO REAL AO POSTGRESQL) ===\n');

  const validPreviewEnv: NodeJS.ProcessEnv = {
    ALLOW_PREVIEW_PG_CONCURRENCY_TESTS: 'true',
    NODE_ENV: 'development',
    SQL_HOST: EXPECTED_PREVIEW_SQL_HOST,
    SQL_DB_NAME: EXPECTED_PREVIEW_DATABASE,
    SQL_USER: EXPECTED_PREVIEW_USER,
    SQL_PASSWORD: 'fake_offline_unit_value',
  };

  // 0. Guard de autorização explícita (fail-closed)
  assert.throws(() => assertPreviewPostgresAuthorization({}), /MP_AUTH_ABORT/);
  assert.throws(
    () => assertPreviewPostgresAuthorization({ ALLOW_PREVIEW_PG_CONCURRENCY_TESTS: 'false' }),
    /MP_AUTH_ABORT/
  );
  assert.throws(
    () => assertPreviewPostgresAuthorization({ ALLOW_PREVIEW_PG_CONCURRENCY_TESTS: '1' }),
    /MP_AUTH_ABORT/
  );
  assert.doesNotThrow(() =>
    assertPreviewPostgresAuthorization({ ALLOW_PREVIEW_PG_CONCURRENCY_TESTS: 'true' })
  );

  // Subprocessos sem ALLOW_PREVIEW_PG_CONCURRENCY_TESTS=true devem falhar fechados no modo padrão e no --worker
  const unauthEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'development',
    SQL_HOST: EXPECTED_PREVIEW_SQL_HOST,
    SQL_DB_NAME: EXPECTED_PREVIEW_DATABASE,
    SQL_USER: EXPECTED_PREVIEW_USER,
    SQL_PASSWORD: 'fake_offline_unit_value',
  };
  delete unauthEnv.ALLOW_PREVIEW_PG_CONCURRENCY_TESTS;

  for (const extraArgs of [[], ['--worker']]) {
    const res = await new Promise<{ code: number | null; output: string }>((resolve) => {
      const child = spawn(process.execPath, ['--import', 'tsx', __filename, ...extraArgs], {
        cwd: process.cwd(),
        env: unauthEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout?.on('data', (d) => (output += String(d)));
      child.stderr?.on('data', (d) => (output += String(d)));
      child.on('exit', (code) => resolve({ code, output }));
    });
    assert.notEqual(res.code, 0, `Execução sem autorização (${extraArgs.join(' ') || 'default'}) deve falhar`);
    assert.match(res.output, /MP_AUTH_ABORT/);
  }
  console.log('✅ 0. Autorização obrigatória ALLOW_PREVIEW_PG_CONCURRENCY_TESTS=true validada (fail-closed no padrão e --worker).');

  // 1. Guard de ambiente de preview
  assert.doesNotThrow(() => assertPreviewPostgresEnvConfig(validPreviewEnv));

  assert.throws(
    () =>
      assertPreviewPostgresEnvConfig({
        ...validPreviewEnv,
        ALLOW_PREVIEW_PG_CONCURRENCY_TESTS: undefined,
      }),
    /MP_AUTH_ABORT/
  );
  assert.throws(
    () => assertPreviewPostgresEnvConfig({ ...validPreviewEnv, NODE_ENV: 'production' }),
    /NODE_ENV inválido/
  );
  assert.throws(
    () =>
      assertPreviewPostgresEnvConfig({
        ...validPreviewEnv,
        SQL_HOST: `/cloudsql/${FORBIDDEN_PRODUCTION_INSTANCE}`,
      }),
    /PRODUÇÃO/
  );
  assert.throws(
    () =>
      assertPreviewPostgresEnvConfig({
        ...validPreviewEnv,
        SQL_DB_NAME: 'praiapay_production',
      }),
    /PRODUÇÃO/
  );
  assert.throws(
    () =>
      assertPreviewPostgresEnvConfig({
        ...validPreviewEnv,
        SQL_USER: 'other_user',
      }),
    /SQL_USER divergente/
  );
  assert.throws(
    () =>
      assertPreviewPostgresEnvConfig({
        ...validPreviewEnv,
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/other',
      }),
    /DATABASE_URL/
  );
  assert.throws(
    () =>
      assertPreviewPostgresEnvConfig({
        ...validPreviewEnv,
        FORCE_STORAGE_ADAPTER: 'sqlite',
      }),
    /FORCE_STORAGE_ADAPTER=sqlite/
  );
  console.log('✅ 1. Guard de variáveis de ambiente do preview validado.');

  // 2. Guard de current_database() e current_user
  assert.doesNotThrow(() =>
    assertPreviewPostgresIdentity({
      currentDatabase: EXPECTED_PREVIEW_DATABASE,
      currentUser: EXPECTED_PREVIEW_USER,
    })
  );
  assert.throws(
    () =>
      assertPreviewPostgresIdentity({
        currentDatabase: 'praiapay_production',
        currentUser: EXPECTED_PREVIEW_USER,
      }),
    /current_database/
  );
  assert.throws(
    () =>
      assertPreviewPostgresIdentity({
        currentDatabase: EXPECTED_PREVIEW_DATABASE,
        currentUser: 'postgres',
      }),
    /current_user/
  );
  console.log('✅ 2. Guard de identidade (current_database / current_user) validado.');

  // 3. Whitelist estrita de IDs sintéticos para limpeza (#8, #10)
  const sampleRunId = '1795721460028_a1b2c3';
  assert.deepEqual(
    assertSyntheticKioskIds([`kiosk_mp_${sampleRunId}_s1`, `kiosk_mp_${sampleRunId}_s2`], sampleRunId),
    [`kiosk_mp_${sampleRunId}_s1`, `kiosk_mp_${sampleRunId}_s2`]
  );
  assert.throws(
    () => assertSyntheticKioskIds([PROTECTED_PREVIEW_KIOSK_ID], sampleRunId),
    /MP_CLEANUP_ABORT/
  );
  assert.throws(
    () => assertSyntheticKioskIds([`kiosk_mp_999999_other_s1`], sampleRunId),
    /MP_CLEANUP_ABORT/
  );
  assert.throws(() => assertSyntheticKioskIds(['%'], sampleRunId), /MP_CLEANUP_ABORT/);
  assert.throws(() => assertSyntheticKioskIds([], sampleRunId), /MP_CLEANUP_ABORT/);
  console.log('✅ 3. Whitelist estrita de limpeza por runId validada (bloqueia TESTE 26/11 e outros runs).');

  // 4. Comparador de snapshot identificado (#9)
  const baseSnap: BaselineSnapshot = {
    capturedAt: 1000,
    kiosks: [
      {
        id: PROTECTED_PREVIEW_KIOSK_ID,
        code: 'TESTE2611',
        name: PROTECTED_PREVIEW_KIOSK_NAME,
        status: 'ativo',
        billingStatus: 'regular',
        totalUmbrellas: 45,
        deletedAt: null,
      },
    ],
    protectedKiosk: {
      id: PROTECTED_PREVIEW_KIOSK_ID,
      code: 'TESTE2611',
      name: PROTECTED_PREVIEW_KIOSK_NAME,
      status: 'ativo',
      billingStatus: 'regular',
      totalUmbrellas: 45,
      deletedAt: null,
    },
    protectedUmbrellaNumbers: [1, 2, 3],
    protectedOrderIds: ['ORD-1'],
    protectedMenuItemIds: ['ITEM-1'],
    adminUsers: [{ id: 'adm-1', email: 'a@b.c', role: 'superadmin', active: 1 }],
    dailyClosings: [{ id: 'dc-1', kioskId: PROTECTED_PREVIEW_KIOSK_ID }],
    dailyCashClosings: [],
    closedComandaReceipts: [],
    billingCycles: [],
    billingPayments: [],
    billingNotices: [],
    adminAuditLogs: [{ id: 'aud-1', targetType: 'kiosk', targetId: PROTECTED_PREVIEW_KIOSK_ID, action: 'init' }],
    attendantAuditLogs: [],
    syntheticLeaksCount: 0,
  };

  // Alteração legítima concorrente de outro usuário do preview deve PASSAR (desde que registros pré-existentes estejam intactos)
  const legitExternalInsertSnap: BaselineSnapshot = {
    ...baseSnap,
    capturedAt: 2000,
    protectedOrderIds: ['ORD-1', 'ORD-EXTERNAL-2'],
    dailyClosings: [
      { id: 'dc-1', kioskId: PROTECTED_PREVIEW_KIOSK_ID },
      { id: 'dc-external-2', kioskId: PROTECTED_PREVIEW_KIOSK_ID },
    ],
  };
  const okReport = compareBaselineSnapshots(baseSnap, legitExternalInsertSnap, sampleRunId);
  assert.equal(okReport.ok, true);
  assert.equal(okReport.externalConcurrentAdditions.length, 2);

  // Remoção ou mutação de registro pré-existente ou vazamento sintético deve FALHAR
  const leakedOrCorruptedSnap: BaselineSnapshot = {
    ...baseSnap,
    protectedKiosk: {
      ...baseSnap.protectedKiosk!,
      status: 'suspenso',
    },
    dailyClosings: [],
    syntheticLeaksCount: 1,
  };
  const failReport = compareBaselineSnapshots(baseSnap, leakedOrCorruptedSnap, sampleRunId);
  assert.equal(failReport.ok, false);
  assert.equal(failReport.failures.length >= 3, true);
  console.log('✅ 4. Comparador de snapshot identificado validado (tolera inserção externa legítima, reprova mutação/vazamento).');

  // 5. Protocolo de barreira IPC multi-processo real sem tocar PostgreSQL
  const ipcResults = await runBarrierTasks([
    { kind: 'mock_barrier', workerId: 'offline_w1', delayMs: 30 },
    { kind: 'mock_barrier', workerId: 'offline_w2', delayMs: 10 },
  ]);
  assert.equal(ipcResults.length, 2);
  assert.equal(ipcResults.every((r) => r.ok && r.value?.barrierPassed === true), true);
  assert.notEqual(ipcResults[0].pid, ipcResults[1].pid);
  console.log(
    `✅ 5. Barreira IPC multi-processo validada offline (PIDs independentes: ${ipcResults[0].pid} vs ${ipcResults[1].pid}).`
  );

  // 6. Falha pré-READY do worker deve emitir FATAL e rejeitar imediatamente sem aguardar timeout de 30s
  const startFatalMs = Date.now();
  await assert.rejects(
    () =>
      runBarrierTasks(
        [
          { kind: 'mock_barrier', workerId: 'fatal_w1', simulatePreReadyFailure: true },
          { kind: 'mock_barrier', workerId: 'healthy_w2', delayMs: 5000 },
        ],
        30000
      ),
    /WORKER_FATAL:fatal_w1.*Falha simulada pré-READY/
  );
  const elapsedFatalMs = Date.now() - startFatalMs;
  assert.equal(
    elapsedFatalMs < 8000,
    true,
    `Coordenador deve falhar rapidamente após FATAL pré-READY (levou ${elapsedFatalMs}ms)`
  );
  console.log(`✅ 6. Falha pré-READY propagada via FATAL e irmãos encerrados rapidamente (${elapsedFatalMs}ms < 30000ms).`);

  // 7. Encerramento ordenado de workers com SIGTERM e fallback SIGKILL antes de qualquer limpeza
  const stubbornChild = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
    { stdio: 'ignore' }
  );
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(isChildAlive(stubbornChild), true);
  await terminateWorkersAndWait([stubbornChild], {
    gracefulTimeoutMs: 250,
    forceKillTimeoutMs: 2000,
  });
  assert.equal(isChildAlive(stubbornChild), false);
  console.log('✅ 7. Encerramento seguro com espera de saída + fallback SIGKILL validado offline.');

  console.log('\n🎉 TODOS OS TESTES UNITÁRIOS OFFLINE PASSARAM (ZERO CONEXÕES POSTGRESQL REAIS)!');
}

// ============================================================================
// PONTO DE ENTRADA (SOMENTE EXECUÇÃO DIRETA; IMPORTAÇÃO NÃO DISPARA SUÍTE)
// ============================================================================

const invokedScriptPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isDirectEntry = invokedScriptPath.length > 0 && path.resolve(__filename) === invokedScriptPath;
const args = new Set(process.argv.slice(2));

if (isDirectEntry) {
  if (args.has('--worker')) {
    runWorkerMode({ mockOnly: args.has('--mock-only') }).catch((err) => {
      console.error('❌ Erro fatal no worker IPC:', err);
      process.exit(1);
    });
  } else if (args.has('--unit-only')) {
    runOfflineUnitTests().catch((err) => {
      console.error('❌ FALHA NO TESTE UNITÁRIO OFFLINE:', err);
      process.exit(1);
    });
  } else {
    try {
      assertPreviewPostgresAuthorization(process.env);
    } catch (err: any) {
      console.error('❌', err?.message || err);
      process.exit(1);
    }
    runMultiProcessConcurrencySuite().catch((err) => {
      console.error('❌ FALHA NA SUÍTE MULTI-PROCESSO POSTGRESQL:', err);
      process.exit(1);
    });
  }
}
