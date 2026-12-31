/**
 * PRAIAPAY — Testes de Endurecimento da Migração 019 (PostgreSQL Real via PGlite)
 *
 * Valida estritamente no motor PostgreSQL (NUNCA SQLite):
 *  1. Backfill não-destrutivo de registros pré-019 (`credito`, `debito`, `pix`).
 *  2. Idempotência em reexecução completa da migração 019.
 *  3. Role dedicada `NOLOGIN` (`praiapay_audit_owner`) + permissões mínimas para `praiapay_app`
 *     (INSERT/SELECT liberados; UPDATE/DELETE/TRUNCATE bloqueados por privilégio e trigger).
 *  4. Manutenção administrativa controlada exclusiva da role proprietária/superuser.
 *  5. Conversão segura de FKs `ON DELETE CASCADE` -> `ON DELETE RESTRICT` e preservação
 *     do histórico financeiro contra exclusão física (mantendo soft-delete funcional).
 *  6. Constraints estritas de coerência entre reais e centavos, saldo bruto-taxa=líquido
 *     e arredondamento exato half-up.
 *  7. Paridade matemática 100% entre `calculatePaymentModalityFee` (TS BigInt) e PostgreSQL
 *     inclusive em casos de borda IEEE-754 (ex.: R$ 1,25 @ 2,80% = 4 centavos).
 *  8. Bloqueio seguro (sem apagar dados) caso existam duplicidades em `(receipt_id, entry_order)`.
 *  9. Pagamentos em dinheiro, pagamentos mistos, isolamento entre quiosques,
 *     comissão de 2% sobre subtotal e taxa opcional de 10% preservados.
 * 10. Integridade de `assertSchemaReady()` / `checkSchemaReady()`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { checkSchemaReady, runPendingMigrations } from '../src/db/migrator.js';
import { PostgresOperationsStorage } from '../src/server/storage/PostgresOperationsStorage.js';
import { calculatePaymentModalityFee } from '../src/server/utils/financialMath.js';

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'src/db/migrations');
const MIGRATION_019_PATH = path.join(MIGRATIONS_DIR, '019_financial_module_and_cash_modality.sql');

function createMigrationsSubsetUpTo(maxPrefix: string): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'praiapay-mig-subset-'));
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    if (file.localeCompare(maxPrefix) <= 0) {
      fs.copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(tempDir, file));
    }
  }
  return tempDir;
}

async function seedBaseKioskAndReceipt(
  pool: any,
  kioskId: string,
  receiptId: string,
  subtotal: number,
  tipAmount: number
) {
  const now = Date.now();
  const total = subtotal + tipAmount;
  await pool.query(
    `INSERT INTO public.kiosks (id, code, name, beach, city, state, phone, region, total_umbrellas, commission_percentage, manager_name, created_at, updated_at)
     VALUES ($1, $2, $3, 'Ipanema', 'Rio de Janeiro', 'RJ', '21999990000', 'Sudeste', 10, 2.0, 'Gerente Teste', $4, $4)`,
    [kioskId, `C_${kioskId.slice(-6)}`, `Quiosque ${kioskId}`, now]
  );
  await pool.query(
    `INSERT INTO public.closed_comanda_receipts (
       id, kiosk_id, umbrella_number, customer_name, people_count,
       subtotal, tip_included, tip_amount, total_amount, amount_per_person,
       payment_method, finalized_at, items_json, created_at
     ) VALUES ($1, $2, 1, 'Cliente Teste', 2, $3, $4, $5, $6, $7, 'misto', $8, '[]', $8)`,
    [receiptId, kioskId, subtotal, tipAmount > 0 ? 1 : 0, tipAmount, total, total / 2, now]
  );
}

async function runTests() {
  console.log('================================================================================');
  console.log('🛡️  TESTES DE ENDURECIMENTO — MIGRAÇÃO 019 (POSTGRESQL REAL / PGLITE)');
  console.log('================================================================================');

  const migration019Sql = fs.readFileSync(MIGRATION_019_PATH, 'utf-8');
  const subset018Dir = createMigrationsSubsetUpTo('018_customer_global_restrictions.sql');

  // --------------------------------------------------------------------------
  // BLOCO 1: Upgrade real de 001..018 -> 019 com backfill, roles e imutabilidade
  // --------------------------------------------------------------------------
  const pg1 = await createIsolatedTempPostgresPool();
  try {
    const verRes = await pg1.pool.query('SELECT version() AS ver');
    console.log(`  ℹ Motor de teste: ${verRes.rows[0].ver}`);
    const preRes = await runPendingMigrations(pg1.pool, subset018Dir);
    assert.ok(!preRes.applied.includes('019_financial_module_and_cash_modality'));

    // checkSchemaReady deve retornar false enquanto 019 não foi aplicada
    const readyBefore = await checkSchemaReady(pg1.pool, MIGRATIONS_DIR);
    assert.equal(readyBefore, false, 'checkSchemaReady deve retornar false antes da migração 019');

    // Simula ambiente de produção onde a role restrita `praiapay_app` já existe antes da 019
    await pg1.pool.query(`CREATE ROLE praiapay_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE`);
    await pg1.pool.query(`GRANT USAGE ON SCHEMA public TO praiapay_app`);

    // Insere dados pré-019 válidos (crédito, débito e pix)
    await seedBaseKioskAndReceipt(pg1.pool, 'kiosk_mig_a', 'rec_mig_pre_1', 100, 10);
    const now = Date.now();
    await pg1.pool.query(
      `INSERT INTO public.comanda_payment_entries (
         id, receipt_id, kiosk_id, umbrella_number, payment_method, amount, amount_cents, entry_order, created_at
       ) VALUES
         ('cpe_pre_1', 'rec_mig_pre_1', 'kiosk_mig_a', 1, 'credito', 50.00, 5000, 0, $1),
         ('cpe_pre_2', 'rec_mig_pre_1', 'kiosk_mig_a', 1, 'debito',  35.00, 3500, 1, $1),
         ('cpe_pre_3', 'rec_mig_pre_1', 'kiosk_mig_a', 1, 'pix',     25.00, 2500, 2, $1)`,
      [now]
    );

    // Concede privilégios amplos de aplicação nas tabelas operacionais (antes da 019)
    await pg1.pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO praiapay_app`);

    // Aplica a migração 019 via migrador oficial (BEGIN/COMMIT + pg_advisory_lock)
    const migRes = await runPendingMigrations(pg1.pool, MIGRATIONS_DIR);
    assert.deepEqual(migRes.applied, [
      '019_financial_module_and_cash_modality',
      '020_kiosk_support_requests',
      '021_kiosk_support_requests_grants',
    ]);

    // checkSchemaReady deve agora retornar true
    const readyAfter = await checkSchemaReady(pg1.pool, MIGRATIONS_DIR);
    assert.equal(readyAfter, true, 'checkSchemaReady deve retornar true após a migração 019');

    // [1] Backfill pré-019 preservado sem inventar taxas
    const backfilled = await pg1.pool.query(
      `SELECT id, payment_method, amount::text, amount_cents, fee_percentage::text,
              fee_amount::text, fee_amount_cents, net_amount::text, net_amount_cents,
              payment_status, transaction_ref, updated_at
       FROM public.comanda_payment_entries
       WHERE receipt_id = 'rec_mig_pre_1'
       ORDER BY entry_order ASC`
    );
    assert.equal(backfilled.rows.length, 3);
    for (const row of backfilled.rows) {
      assert.equal(row.fee_percentage, '0.00');
      assert.equal(row.fee_amount, '0.00');
      assert.equal(Number(row.fee_amount_cents), 0);
      assert.equal(row.net_amount, row.amount);
      assert.equal(Number(row.net_amount_cents), Number(row.amount_cents));
      assert.equal(row.payment_status, 'confirmado');
      assert.equal(row.transaction_ref, row.id);
      assert.ok(Number(row.updated_at) > 0);
    }
    console.log('  ✓ [1,8] Upgrade 018->019, checkSchemaReady e backfill não-destrutivo validados');

    // [2] Reexecução idempotente integral do SQL da migração 019
    const rerunMigrator = await runPendingMigrations(pg1.pool, MIGRATIONS_DIR);
    assert.equal(rerunMigrator.applied.length, 0);
    await pg1.pool.query('BEGIN');
    await pg1.pool.query(migration019Sql);
    await pg1.pool.query('COMMIT');
    console.log('  ✓ [2] Reexecução integral idempotente da migração 019 validada');

    // [3] Verifica role NOLOGIN `praiapay_audit_owner`, ownership e privilégios mínimos
    const roleCheck = await pg1.pool.query(
      `SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolreplication
       FROM pg_catalog.pg_roles WHERE rolname = 'praiapay_audit_owner'`
    );
    assert.equal(roleCheck.rows.length, 1);
    assert.equal(roleCheck.rows[0].rolcanlogin, false);
    assert.equal(roleCheck.rows[0].rolsuper, false);
    assert.equal(roleCheck.rows[0].rolcreatedb, false);
    assert.equal(roleCheck.rows[0].rolcreaterole, false);
    assert.equal(roleCheck.rows[0].rolinherit, false);
    assert.equal(roleCheck.rows[0].rolreplication, false);

    const ownerCheck = await pg1.pool.query(
      `SELECT pg_catalog.pg_get_userbyid(relowner) AS owner
       FROM pg_catalog.pg_class
       WHERE oid = 'public.financial_rate_change_history'::regclass`
    );
    assert.equal(ownerCheck.rows[0].owner, 'praiapay_audit_owner');

    const memberCheck = await pg1.pool.query(
      `SELECT pg_catalog.pg_has_role('praiapay_app', 'praiapay_audit_owner', 'MEMBER') AS is_member`
    );
    assert.equal(memberCheck.rows[0].is_member, false);

    // Testa como usuário restrito `praiapay_app`
    await pg1.pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.kiosks, public.kiosk_payment_modality_rates, public.comanda_payment_entries, public.closed_comanda_receipts TO praiapay_app`);
    await pg1.pool.query('SET ROLE praiapay_app');
    try {
      // INSERT permitido
      await pg1.pool.query(
        `INSERT INTO public.financial_rate_change_history (
           id, kiosk_id, modality, previous_fee_percentage, new_fee_percentage,
           changed_by_operator_id, changed_by_name, created_at
         ) VALUES ('hist_app_1', 'kiosk_mig_a', 'credito', 0.00, 3.50, 'op_owner', 'Dono A', $1)`,
        [now]
      );
      // SELECT permitido
      const selRes = await pg1.pool.query(
        `SELECT * FROM public.financial_rate_change_history WHERE id = 'hist_app_1'`
      );
      assert.equal(selRes.rows.length, 1);

      // UPDATE bloqueado (42501)
      await assert.rejects(
        () =>
          pg1.pool.query(
            `UPDATE public.financial_rate_change_history SET new_fee_percentage = 9.99 WHERE id = 'hist_app_1'`
          ),
        (err: any) => err?.code === '42501'
      );

      // DELETE bloqueado (42501)
      await assert.rejects(
        () =>
          pg1.pool.query(`DELETE FROM public.financial_rate_change_history WHERE id = 'hist_app_1'`),
        (err: any) => err?.code === '42501'
      );

      // TRUNCATE bloqueado (42501)
      await assert.rejects(
        () => pg1.pool.query(`TRUNCATE TABLE public.financial_rate_change_history`),
        (err: any) => err?.code === '42501'
      );

      // Mesmo tentando setar o GUC de manutenção como praiapay_app, continua bloqueado (42501)
      await assert.rejects(async () => {
        await pg1.pool.query('BEGIN');
        try {
          await pg1.pool.query(`SET LOCAL praiapay.allow_audit_maintenance = 'on'`);
          await pg1.pool.query(`DELETE FROM public.financial_rate_change_history WHERE id = 'hist_app_1'`);
          await pg1.pool.query('COMMIT');
        } catch (e) {
          await pg1.pool.query('ROLLBACK');
          throw e;
        }
      }, (err: any) => err?.code === '42501');

      // DISABLE TRIGGER bloqueado (não é proprietário)
      await assert.rejects(
        () =>
          pg1.pool.query(
            `ALTER TABLE public.financial_rate_change_history DISABLE TRIGGER trg_financial_rate_history_immutable`
          ),
        (err: any) => err?.code === '42501'
      );
    } finally {
      await pg1.pool.query('RESET ROLE');
    }

    // Defesa em profundidade: mesmo se alguém conceder UPDATE/DELETE a praiapay_app, o trigger ainda bloqueia (55000)!
    await pg1.pool.query(`GRANT UPDATE, DELETE ON public.financial_rate_change_history TO praiapay_app`);
    await pg1.pool.query('SET ROLE praiapay_app');
    try {
      await assert.rejects(async () => {
        await pg1.pool.query('BEGIN');
        try {
          await pg1.pool.query(`SET LOCAL praiapay.allow_audit_maintenance = 'on'`);
          await pg1.pool.query(`UPDATE public.financial_rate_change_history SET new_fee_percentage = 8.88 WHERE id = 'hist_app_1'`);
          await pg1.pool.query('COMMIT');
        } catch (e) {
          await pg1.pool.query('ROLLBACK');
          throw e;
        }
      }, (err: any) => err?.code === '55000');
    } finally {
      await pg1.pool.query('RESET ROLE');
      await pg1.pool.query(`REVOKE UPDATE, DELETE ON public.financial_rate_change_history FROM praiapay_app`);
    }

    // Superusuário SEM flag de manutenção controlada -> bloqueado pelo trigger (55000)
    await assert.rejects(
      () => pg1.pool.query(`UPDATE public.financial_rate_change_history SET new_fee_percentage = 5.00 WHERE id = 'hist_app_1'`),
      (err: any) => err?.code === '55000'
    );
    await assert.rejects(
      () => pg1.pool.query(`DELETE FROM public.financial_rate_change_history WHERE id = 'hist_app_1'`),
      (err: any) => err?.code === '55000'
    );
    await assert.rejects(
      () => pg1.pool.query(`TRUNCATE TABLE public.financial_rate_change_history`),
      (err: any) => err?.code === '55000'
    );

    // Superusuário COM flag de manutenção controlada -> permitido (e depois restaurado)
    await pg1.pool.query('BEGIN');
    await pg1.pool.query(`SET LOCAL praiapay.allow_audit_maintenance = 'on'`);
    await pg1.pool.query(`UPDATE public.financial_rate_change_history SET changed_by_name = 'Correcao DBA' WHERE id = 'hist_app_1'`);
    await pg1.pool.query(`UPDATE public.financial_rate_change_history SET changed_by_name = 'Dono A' WHERE id = 'hist_app_1'`);
    await pg1.pool.query('COMMIT');
    console.log('  ✓ [3] Imutabilidade em dupla camada (role NOLOGIN + grants + trigger) validada');

    // [4] Exclusão física de quiosque/recibo bloqueada (ON DELETE RESTRICT) + soft-delete preservado
    const fkCheck = await pg1.pool.query(
      `SELECT c.relname AS table_name, con.conname, con.confdeltype
       FROM pg_catalog.pg_constraint con
       JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
       WHERE con.contype = 'f'
         AND con.connamespace = 'public'::regnamespace
         AND c.relname IN ('comanda_payment_entries', 'kiosk_payment_modality_rates', 'financial_rate_change_history')
         AND con.confrelid IN ('public.kiosks'::regclass, 'public.closed_comanda_receipts'::regclass)`
    );
    assert.ok(fkCheck.rows.length >= 4);
    for (const fk of fkCheck.rows) {
      assert.equal(fk.confdeltype, 'r', `FK ${fk.table_name}.${fk.conname} deve ser ON DELETE RESTRICT ('r')`);
    }

    await assert.rejects(
      () => pg1.pool.query(`DELETE FROM public.kiosks WHERE id = 'kiosk_mig_a'`),
      (err: any) => err?.code === '23001'
    );
    await assert.rejects(
      () => pg1.pool.query(`DELETE FROM public.closed_comanda_receipts WHERE id = 'rec_mig_pre_1'`),
      (err: any) => err?.code === '23001'
    );

    // Soft-delete compatível com política do PraiaPay preserva integralmente o histórico
    await pg1.pool.query(`UPDATE public.kiosks SET deleted_at = $1 WHERE id = 'kiosk_mig_a'`, [now]);
    const histAfterSoft = await pg1.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM public.financial_rate_change_history WHERE kiosk_id = 'kiosk_mig_a'`
    );
    assert.equal(histAfterSoft.rows[0].cnt, 1);
    await pg1.pool.query(`UPDATE public.kiosks SET deleted_at = NULL WHERE id = 'kiosk_mig_a'`);
    console.log('  ✓ [4] ON DELETE RESTRICT e preservação do histórico (soft-delete OK) validados');

    // [5,6] Coerência reais vs centavos, saldo bruto-taxa=líquido e arredondamento exato IEEE-754
    await seedBaseKioskAndReceipt(pg1.pool, 'kiosk_mig_math', 'rec_mig_math_1', 200, 0);
    const edgeCases = [
      { grossCents: 125, pct: 2.8, expectedFeeCents: 4 },
      { grossCents: 200, pct: 7.25, expectedFeeCents: 15 },
      { grossCents: 250, pct: 1.4, expectedFeeCents: 4 },
      { grossCents: 250, pct: 5.8, expectedFeeCents: 15 },
      { grossCents: 250, pct: 8.2, expectedFeeCents: 21 },
      { grossCents: 11000, pct: 3.49, expectedFeeCents: 384 },
    ];
    for (let i = 0; i < edgeCases.length; i++) {
      const ec = edgeCases[i];
      const calc = calculatePaymentModalityFee(ec.grossCents, ec.pct);
      assert.equal(calc.feeCents, ec.expectedFeeCents, `TS BigInt deve calcular ${ec.expectedFeeCents} para ${ec.grossCents} @ ${ec.pct}%`);
      await pg1.pool.query(
        `INSERT INTO public.comanda_payment_entries (
           id, receipt_id, kiosk_id, umbrella_number, payment_method,
           amount, amount_cents, entry_order,
           fee_percentage, fee_amount, fee_amount_cents,
           net_amount, net_amount_cents, payment_status, transaction_ref, updated_at, created_at
         ) VALUES ($1, 'rec_mig_math_1', 'kiosk_mig_math', 1, 'dinheiro', $2, $3, $4, $5, $6, $7, $8, $9, 'confirmado', $1, $10, $10)`,
        [
          `cpe_edge_${i}`,
          (ec.grossCents / 100).toFixed(2),
          ec.grossCents,
          i,
          calc.feePercentage.toFixed(2),
          calc.feeAmount.toFixed(2),
          calc.feeCents,
          calc.netAmount.toFixed(2),
          calc.netCents,
          now,
        ]
      );
    }

    // Rejeições de coerência monetária
    await assert.rejects(() =>
      pg1.pool.query(
        `INSERT INTO public.comanda_payment_entries (
           id, receipt_id, kiosk_id, umbrella_number, payment_method,
           amount, amount_cents, entry_order,
           fee_percentage, fee_amount, fee_amount_cents, net_amount, net_amount_cents,
           payment_status, created_at
         ) VALUES ('bad_rc', 'rec_mig_math_1', 'kiosk_mig_math', 1, 'pix', 100.00, 9999, 50, 0.00, 0.00, 0, 100.00, 9999, 'confirmado', $1)`,
        [now]
      )
    );
    await assert.rejects(() =>
      pg1.pool.query(
        `INSERT INTO public.comanda_payment_entries (
           id, receipt_id, kiosk_id, umbrella_number, payment_method,
           amount, amount_cents, entry_order,
           fee_percentage, fee_amount, fee_amount_cents, net_amount, net_amount_cents,
           payment_status, created_at
         ) VALUES ('bad_bal', 'rec_mig_math_1', 'kiosk_mig_math', 1, 'pix', 100.00, 10000, 51, 3.00, 3.00, 300, 98.00, 9800, 'confirmado', $1)`,
        [now]
      )
    );
    await assert.rejects(() =>
      pg1.pool.query(
        `INSERT INTO public.comanda_payment_entries (
           id, receipt_id, kiosk_id, umbrella_number, payment_method,
           amount, amount_cents, entry_order,
           fee_percentage, fee_amount, fee_amount_cents, net_amount, net_amount_cents,
           payment_status, created_at
         ) VALUES ('bad_round', 'rec_mig_math_1', 'kiosk_mig_math', 1, 'credito', 1.25, 125, 52, 2.80, 0.03, 3, 1.22, 122, 'confirmado', $1)`,
        [now]
      )
    );
    console.log('  ✓ [5,6] Coerência reais/centavos, saldo líquido e arredondamento exato TS==PG validados');

    // [7,9,10] Teste ponta-a-ponta via PostgresOperationsStorage (dinheiro, misto, isolamento, 2% e 10%)
    const storage = new PostgresOperationsStorage(pg1.pool as any);
    await storage.assertSchemaReady();
    const k1 = 'kiosk_mig_e2e_1';
    const k2 = 'kiosk_mig_e2e_2';
    await pg1.pool.query(
      `INSERT INTO public.kiosks (id, code, name, beach, city, state, phone, region, total_umbrellas, commission_percentage, manager_name, created_at, updated_at)
       VALUES
         ($1, 'KM1', 'Quiosque E2E 1', 'Ipanema', 'Rio', 'RJ', '21999990001', 'Sudeste', 10, 2.0, 'Dono E2E 1', $3, $3),
         ($2, 'KM2', 'Quiosque E2E 2', 'Leblon',  'Rio', 'RJ', '21999990002', 'Sudeste', 10, 2.0, 'Dono E2E 2', $3, $3)`,
      [k1, k2, now]
    );
    await storage.updateKioskPaymentRates({
      kioskId: k1,
      rates: { credito: 3.49, debito: 1.8, pix: 0.5, dinheiro: 0 },
      updatedByOperatorId: 'op_1',
      updatedByName: 'Dono E2E 1',
    });
    const item1 = await storage.addMenuItem(k1, {
      name: 'Combo Praia',
      category: 'Pratos',
      description: 'Completo',
      price: 100,
      prepTimeMinutes: 10,
      inStock: true,
      stockQuantity: 20,
    });
    await storage.openComandaAtomic({
      kioskId: k1,
      umbrellaNumber: 1,
      customerName: 'Maria',
      customerPhone: '21988887777',
      securityCode: '1234',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 500,
      customerPhoneProof: { verified: true },
      registeredDeviceId: 'dev_e2e_1',
    });
    const { order } = await storage.placeOrder({
      kioskId: k1,
      umbrellaNumber: 1,
      menuItemId: item1.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });
    await storage.updateOrderStatus({ kioskId: k1, orderId: order.id, newStatus: 'Pronto para entrega' });
    await storage.confirmOrderReceipt({ kioskId: k1, umbrellaNumber: 1, orderId: order.id, pin: order.deliveryPin || '1234' });
    await storage.requestBillClosing({
      kioskId: k1,
      umbrellaNumber: 1,
      peopleCount: 2,
      tipIncluded: true, // 10% -> R$ 10,00 -> Total R$ 110,00
      paymentMethod: 'card_100',
    });
    await storage.acceptBillClosing({ kioskId: k1, umbrellaNumber: 1, attendantId: 'att_1', attendantName: 'Carlos' });
    await storage.finalizeBillClosing({
      kioskId: k1,
      umbrellaNumber: 1,
      paymentEntries: [
        { modality: 'dinheiro', amount: 40 },
        { modality: 'pix', amount: 30 },
        { modality: 'credito', amount: 40 },
      ],
      posAmountReceived: 110,
    });

    const rep1 = await storage.getKioskFinancialReport({ kioskId: k1, periodPreset: 'este_mes' });
    const rep2 = await storage.getKioskFinancialReport({ kioskId: k2, periodPreset: 'este_mes' });
    assert.equal(rep1.totals.transactionsCount, 3);
    assert.equal(rep1.totals.grossRevenue, 110);
    // Pix R$ 30 @ 0.50% = R$ 0.15 | Crédito R$ 40 @ 3.49% = R$ 1.40 (1.396 -> half-up 1.40) | Dinheiro R$ 40 @ 0% = R$ 0.00
    assert.equal(rep1.totals.estimatedFees, 1.55);
    assert.equal(rep1.totals.estimatedNetRevenue, 108.45);
    // Comissão PraiaPay: 2% exclusivamente sobre subtotal de produtos R$ 100 (NÃO inclui R$ 10 gorjeta e NÃO duplica misto!)
    assert.equal(rep1.totals.platformCommissionBaseSubtotal, 100);
    assert.equal(rep1.totals.platformCommissionAmount, 2);
    // Isolamento estrito entre quiosques
    assert.equal(rep2.totals.transactionsCount, 0);
    assert.equal(rep2.totals.grossRevenue, 0);
    assert.equal(rep2.totals.platformCommissionAmount, 0);
    console.log('  ✓ [7,9,10] Dinheiro, misto, isolamento, comissão 2% e taxa opcional 10% validados no PostgreSQL');
  } finally {
    await pg1.cleanup();
  }

  // --------------------------------------------------------------------------
  // BLOCO 2: Upgrade de rascunho anterior da 019 com ON DELETE CASCADE -> RESTRICT
  // --------------------------------------------------------------------------
  const pg2 = await createIsolatedTempPostgresPool();
  try {
    await runPendingMigrations(pg2.pool, subset018Dir);
    await pg2.pool.query(`
      CREATE TABLE public.kiosk_payment_modality_rates (
        kiosk_id VARCHAR(64) NOT NULL REFERENCES public.kiosks(id) ON DELETE CASCADE,
        modality VARCHAR(24) NOT NULL,
        fee_percentage NUMERIC(5, 2) NOT NULL DEFAULT 0,
        updated_by_operator_id VARCHAR(64),
        updated_by_name VARCHAR(160),
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (kiosk_id, modality)
      );
      CREATE TABLE public.financial_rate_change_history (
        id VARCHAR(64) PRIMARY KEY,
        kiosk_id VARCHAR(64) NOT NULL REFERENCES public.kiosks(id) ON DELETE CASCADE,
        modality VARCHAR(24) NOT NULL,
        previous_fee_percentage NUMERIC(5, 2) NOT NULL,
        new_fee_percentage NUMERIC(5, 2) NOT NULL,
        changed_by_operator_id VARCHAR(64),
        changed_by_name VARCHAR(160),
        created_at BIGINT NOT NULL
      );
    `);

    await runPendingMigrations(pg2.pool, MIGRATIONS_DIR);

    const upgradedFks = await pg2.pool.query(
      `SELECT c.relname AS table_name, con.confdeltype
       FROM pg_catalog.pg_constraint con
       JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
       WHERE con.contype = 'f'
         AND con.connamespace = 'public'::regnamespace
         AND c.relname IN ('kiosk_payment_modality_rates', 'financial_rate_change_history', 'comanda_payment_entries')
         AND con.confrelid IN ('public.kiosks'::regclass, 'public.closed_comanda_receipts'::regclass)`
    );
    assert.ok(upgradedFks.rows.length >= 4);
    for (const fk of upgradedFks.rows) {
      assert.equal(fk.confdeltype, 'r', `${fk.table_name} deve ter sido convertido de CASCADE para RESTRICT`);
    }
    console.log('  ✓ [4b] Conversão segura de rascunho prévio com ON DELETE CASCADE -> RESTRICT validada');
  } finally {
    await pg2.cleanup();
  }

  // --------------------------------------------------------------------------
  // BLOCO 3: Bloqueio seguro de duplicidade em (receipt_id, entry_order) sem apagar dados
  // --------------------------------------------------------------------------
  const pg3 = await createIsolatedTempPostgresPool();
  try {
    await runPendingMigrations(pg3.pool, subset018Dir);
    await seedBaseKioskAndReceipt(pg3.pool, 'kiosk_dup', 'rec_dup', 100, 0);
    const now = Date.now();
    await pg3.pool.query(
      `INSERT INTO public.comanda_payment_entries (
         id, receipt_id, kiosk_id, umbrella_number, payment_method, amount, amount_cents, entry_order, created_at
       ) VALUES
         ('dup_1', 'rec_dup', 'kiosk_dup', 1, 'pix', 50.00, 5000, 0, $1),
         ('dup_2', 'rec_dup', 'kiosk_dup', 1, 'pix', 50.00, 5000, 0, $1)`,
      [now]
    );

    await assert.rejects(
      () => runPendingMigrations(pg3.pool, MIGRATIONS_DIR),
      /duplicado/i
    );
    // Verifica que nenhuma linha duplicada foi apagada e 019 NÃO foi registrada
    const dupRows = await pg3.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM public.comanda_payment_entries WHERE receipt_id = 'rec_dup'`
    );
    assert.equal(dupRows.rows[0].cnt, 2);
    const mig019 = await pg3.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM public.schema_migrations WHERE version = '019_financial_module_and_cash_modality'`
    );
    assert.equal(mig019.rows[0].cnt, 0);
    console.log('  ✓ [11] Bloqueio limpo de duplicidade com rollback e zero perda de dados validado');
  } finally {
    await pg3.cleanup();
  }

  // --------------------------------------------------------------------------
  // BLOCO 4: Simulação de privilégios reais de produção (migrador não-superusuário
  //          estilo cloudsqlsuperuser + praiapay_app com CREATEROLE e CREATEDB)
  //          NOTA: Executado em PGlite (PostgreSQL 18.6 WASM), NÃO em Cloud SQL real.
  // --------------------------------------------------------------------------
  const pg4 = await createIsolatedTempPostgresPool();
  try {
    const verRes = await pg4.pool.query(
      `SELECT current_setting('server_version') AS sv,
              current_setting('server_version_num')::int AS svn,
              current_setting('createrole_self_grant') AS crsg`
    );
    const { sv, svn, crsg } = verRes.rows[0];
    console.log(`  ℹ [BLOCO 4] Motor: PGlite (PostgreSQL ${sv} / svn=${svn}, createrole_self_grant='${crsg}') — NÃO é Cloud SQL gerenciado`);

    // Cria migrador NÃO-superusuário com CREATEROLE + CREATEDB + BYPASSRLS + WITH GRANT OPTION em `public`
    await pg4.pool.query(`
      CREATE ROLE cloudsql_mig LOGIN NOSUPERUSER CREATEDB CREATEROLE BYPASSRLS;
      CREATE ROLE praiapay_app LOGIN NOSUPERUSER CREATEDB CREATEROLE;
      GRANT CREATE, USAGE ON SCHEMA public TO cloudsql_mig WITH GRANT OPTION;
      GRANT USAGE ON SCHEMA public TO praiapay_app;
    `);

    // Aplica 001..018 como o migrador não-superusuário real
    await pg4.pool.query('SET SESSION AUTHORIZATION cloudsql_mig');
    await runPendingMigrations(pg4.pool, subset018Dir);

    // Concede acesso operacional amplo nas tabelas pré-019 a praiapay_app
    await pg4.pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO praiapay_app`);

    // Aplica a migração 019 como migrador NÃO-superusuário (deve usar CREATE temporário e revogar!)
    const migRes4 = await runPendingMigrations(pg4.pool, MIGRATIONS_DIR);
    assert.deepEqual(migRes4.applied, [
      '019_financial_module_and_cash_modality',
      '020_kiosk_support_requests',
      '021_kiosk_support_requests_grants',
    ]);

    // Verifica que AMBOS os objetos (tabela e função) pertencem a `praiapay_audit_owner`
    const owners4 = await pg4.pool.query(
      `SELECT
         (SELECT pg_catalog.pg_get_userbyid(c.relowner)
            FROM pg_catalog.pg_class c
           WHERE c.oid = 'public.financial_rate_change_history'::regclass) AS table_owner,
         (SELECT pg_catalog.pg_get_userbyid(p.proowner)
            FROM pg_catalog.pg_proc p
            JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public'
             AND p.proname = 'prevent_financial_rate_history_mutation'
             AND p.pronargs = 0) AS func_owner`
    );
    assert.equal(owners4.rows[0].table_owner, 'praiapay_audit_owner');
    assert.equal(owners4.rows[0].func_owner, 'praiapay_audit_owner');

    // Verifica que NÃO restou privilégio CREATE (nem efetivo nem direto) em `public` para praiapay_audit_owner
    const auditSchemaPrivs = await pg4.pool.query(
      `SELECT
         pg_catalog.has_schema_privilege('praiapay_audit_owner', 'public', 'USAGE') AS has_usage,
         pg_catalog.has_schema_privilege('praiapay_audit_owner', 'public', 'CREATE') AS has_create,
         EXISTS (
           SELECT 1
           FROM pg_catalog.pg_namespace n
           CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) acl
           WHERE n.nspname = 'public'
             AND acl.grantee = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'praiapay_audit_owner')
             AND acl.privilege_type = 'CREATE'
         ) AS has_direct_create`
    );
    assert.equal(auditSchemaPrivs.rows[0].has_usage, true);
    assert.equal(auditSchemaPrivs.rows[0].has_create, false);
    assert.equal(auditSchemaPrivs.rows[0].has_direct_create, false);

    // Verifica que o migrador não-superusuário NÃO ficou com INHERIT/SET residual
    const migPrivs = await pg4.pool.query(
      `SELECT
         pg_catalog.pg_has_role('cloudsql_mig', 'praiapay_audit_owner', 'USAGE') AS has_usage,
         pg_catalog.pg_has_role('cloudsql_mig', 'praiapay_audit_owner', 'SET') AS can_set`
    );
    assert.equal(migPrivs.rows[0].has_usage, false);
    assert.equal(migPrivs.rows[0].can_set, false);

    // Verifica reexecução idempotente integral pelo migrador NÃO-superusuário
    await pg4.pool.query('BEGIN');
    await pg4.pool.query(migration019Sql);
    await pg4.pool.query('COMMIT');

    // Garante que reexecução idempotente também não deixou CREATE/INHERIT/SET residuais
    const migPrivsAfterRerun = await pg4.pool.query(
      `SELECT
         pg_catalog.has_schema_privilege('praiapay_audit_owner', 'public', 'CREATE') AS has_create,
         pg_catalog.pg_has_role('cloudsql_mig', 'praiapay_audit_owner', 'USAGE') AS has_usage,
         pg_catalog.pg_has_role('cloudsql_mig', 'praiapay_audit_owner', 'SET') AS can_set`
    );
    assert.equal(migPrivsAfterRerun.rows[0].has_create, false);
    assert.equal(migPrivsAfterRerun.rows[0].has_usage, false);
    assert.equal(migPrivsAfterRerun.rows[0].can_set, false);

    // Insere quiosque base para testes com sessão real de praiapay_app
    const now4 = Date.now();
    await pg4.pool.query(
      `INSERT INTO public.kiosks (id, code, name, beach, city, state, phone, region, total_umbrellas, commission_percentage, manager_name, created_at, updated_at)
       VALUES ('kiosk_cs_1', 'KCS1', 'Quiosque CloudSQL Sim', 'Ipanema', 'Rio', 'RJ', '21999990099', 'Sudeste', 10, 2.0, 'Dono Sim', $1, $1)`,
      [now4]
    );

    // Manutenção administrativa controlada por migrador NÃO-superusuário (precisa conceder SET temporário!)
    await pg4.pool.query('BEGIN');
    await pg4.pool.query(`GRANT praiapay_audit_owner TO cloudsql_mig WITH INHERIT FALSE, SET TRUE`);
    await pg4.pool.query(`SET LOCAL ROLE praiapay_audit_owner`);
    await pg4.pool.query(`SET LOCAL praiapay.allow_audit_maintenance = 'on'`);
    await pg4.pool.query(
      `INSERT INTO public.financial_rate_change_history (
         id, kiosk_id, modality, previous_fee_percentage, new_fee_percentage,
         changed_by_operator_id, changed_by_name, created_at
       ) VALUES ('hist_cs_admin', 'kiosk_cs_1', 'credito', 0.00, 2.50, 'op_cs', 'Dono CS', $1)`,
      [now4]
    );
    await pg4.pool.query(
      `UPDATE public.financial_rate_change_history SET changed_by_name = 'Ajuste Controlado' WHERE id = 'hist_cs_admin'`
    );
    await pg4.pool.query('COMMIT');
    await pg4.pool.query(`REVOKE SET OPTION FOR praiapay_audit_owner FROM cloudsql_mig`);
    console.log('  ✓ [12] Migrador não-superusuário (estilo cloudsqlsuperuser): CREATE temporário + revogação segura + ownership + idempotência + manutenção controlada validados (PGlite)');

    // Agora testa como sessão REAL `praiapay_app` com CREATEROLE + CREATEDB (SET SESSION AUTHORIZATION)
    await pg4.pool.query('SET SESSION AUTHORIZATION postgres');
    await pg4.pool.query('SET SESSION AUTHORIZATION praiapay_app');
    try {
      // Confirma identidade e atributos reais de produção
      const appAttrs = await pg4.pool.query(
        `SELECT current_user AS cur, session_user AS ses, rolsuper, rolcreaterole, rolcreatedb
           FROM pg_catalog.pg_roles WHERE rolname = current_user`
      );
      assert.equal(appAttrs.rows[0].cur, 'praiapay_app');
      assert.equal(appAttrs.rows[0].ses, 'praiapay_app');
      assert.equal(appAttrs.rows[0].rolsuper, false);
      assert.equal(appAttrs.rows[0].rolcreaterole, true);
      assert.equal(appAttrs.rows[0].rolcreatedb, true);

      // INSERT e SELECT continuam funcionando normalmente
      await pg4.pool.query(
        `INSERT INTO public.financial_rate_change_history (
           id, kiosk_id, modality, previous_fee_percentage, new_fee_percentage,
           changed_by_operator_id, changed_by_name, created_at
         ) VALUES ('hist_cs_app', 'kiosk_cs_1', 'dinheiro', 0.00, 0.00, 'op_app', 'App', $1)`,
        [now4]
      );
      const selApp = await pg4.pool.query(
        `SELECT id FROM public.financial_rate_change_history WHERE id = 'hist_cs_app'`
      );
      assert.equal(selApp.rows.length, 1);

      // UPDATE, DELETE, TRUNCATE e DISABLE TRIGGER bloqueados (42501)
      for (const stmt of [
        `UPDATE public.financial_rate_change_history SET new_fee_percentage = 9.00 WHERE id = 'hist_cs_app'`,
        `DELETE FROM public.financial_rate_change_history WHERE id = 'hist_cs_app'`,
        `TRUNCATE TABLE public.financial_rate_change_history`,
        `ALTER TABLE public.financial_rate_change_history DISABLE TRIGGER trg_financial_rate_history_immutable`,
      ]) {
        await assert.rejects(() => pg4.pool.query(stmt), (err: any) => err?.code === '42501');
      }

      // Tentativa de executar a migration 019 como praiapay_app é bloqueada pela seção 0
      await assert.rejects(() => pg4.pool.query(migration019Sql), /não pode ser executada pelo usuário restrito/i);

      // Tentativas de comprometer `praiapay_audit_owner` via CREATEROLE em PG >= 16 (devem ser bloqueadas: 42501)
      for (const stmt of [
        `ALTER ROLE praiapay_audit_owner LOGIN`,
        `ALTER ROLE praiapay_audit_owner PASSWORD 'hacked_pw'`,
        `GRANT praiapay_audit_owner TO praiapay_app`,
        `SET ROLE praiapay_audit_owner`,
        `DROP ROLE praiapay_audit_owner`,
      ]) {
        await assert.rejects(
          () => pg4.pool.query(stmt),
          (err: any) => err?.code === '42501',
          `Esperado 42501 em PG ${sv} para: ${stmt}`
        );
      }

      // Evidência empírica de menor privilégio: praiapay_app AINDA consegue criar roles arbitrárias por ter CREATEROLE
      await pg4.pool.query(`CREATE ROLE praiapay_temp_probe_role NOLOGIN`);
      await pg4.pool.query(`DROP ROLE praiapay_temp_probe_role`);
    } finally {
      await pg4.pool.query('SET SESSION AUTHORIZATION postgres');
    }

    // Defesa em profundidade: mesmo se alguém habilitar LOGIN em praiapay_audit_owner (cenário PG <= 15)
    // e autenticar diretamente nela, o trigger ainda bloqueia UPDATE/DELETE/TRUNCATE (55000) sem DISABLE TRIGGER
    await pg4.pool.query(`ALTER ROLE praiapay_audit_owner LOGIN`);
    await pg4.pool.query('SET SESSION AUTHORIZATION praiapay_audit_owner');
    try {
      const loginWho = await pg4.pool.query(`SELECT current_user AS cur, session_user AS ses`);
      assert.equal(loginWho.rows[0].cur, 'praiapay_audit_owner');
      assert.equal(loginWho.rows[0].ses, 'praiapay_audit_owner');
      await assert.rejects(async () => {
        await pg4.pool.query('BEGIN');
        try {
          await pg4.pool.query(`SET LOCAL praiapay.allow_audit_maintenance = 'on'`);
          await pg4.pool.query(
            `UPDATE public.financial_rate_change_history SET changed_by_name = 'Bypass Login' WHERE id = 'hist_cs_app'`
          );
          await pg4.pool.query('COMMIT');
        } catch (e) {
          await pg4.pool.query('ROLLBACK');
          throw e;
        }
      }, (err: any) => err?.code === '55000');
    } finally {
      await pg4.pool.query('SET SESSION AUTHORIZATION postgres');
      await pg4.pool.query(`ALTER ROLE praiapay_audit_owner NOLOGIN`);
    }

    // Guarda recursiva: se praiapay_app receber ADMIN OPTION indireto (via role intermediária), a migração 019 bloqueia
    await pg4.pool.query(`CREATE ROLE fake_cloudsql_admin NOLOGIN`);
    await pg4.pool.query(`GRANT praiapay_audit_owner TO fake_cloudsql_admin WITH ADMIN OPTION`);
    await pg4.pool.query(`GRANT fake_cloudsql_admin TO praiapay_app`);
    await assert.rejects(
      () => pg4.pool.query(migration019Sql),
      /ADMIN OPTION|membro/i
    );
    await pg4.pool.query(`REVOKE fake_cloudsql_admin FROM praiapay_app`);
    await pg4.pool.query(`REVOKE praiapay_audit_owner FROM fake_cloudsql_admin`);
    await pg4.pool.query(`DROP ROLE fake_cloudsql_admin`);
    console.log('  ✓ [13] praiapay_app com CREATEROLE+CREATEDB (SET SESSION AUTHORIZATION), bloqueio PG 18.6, guarda NOLOGIN e guarda ADMIN OPTION indireto validados (PGlite)');
  } finally {
    await pg4.cleanup();
  }

  // --------------------------------------------------------------------------
  // BLOCO 5: Migrador não-superusuário SEM WITH GRANT OPTION em `public` falha
  //          explicitamente (não deixa passar WARNING silencioso do PostgreSQL)
  // --------------------------------------------------------------------------
  const pg5 = await createIsolatedTempPostgresPool();
  try {
    await pg5.pool.query(`
      CREATE ROLE limited_mig LOGIN NOSUPERUSER CREATEDB CREATEROLE;
      GRANT CREATE, USAGE ON SCHEMA public TO limited_mig;
    `);
    await pg5.pool.query('SET SESSION AUTHORIZATION limited_mig');
    await runPendingMigrations(pg5.pool, subset018Dir);
    await assert.rejects(
      () => runPendingMigrations(pg5.pool, MIGRATIONS_DIR),
      /WITH GRANT OPTION|Não foi possível conceder CREATE temporário/i
    );
    const mig019Count = await pg5.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM public.schema_migrations WHERE version = '019_financial_module_and_cash_modality'`
    );
    assert.equal(mig019Count.rows[0].cnt, 0);
    await pg5.pool.query('SET SESSION AUTHORIZATION postgres');
    console.log('  ✓ [14] Migrador sem WITH GRANT OPTION em public é barrado com erro claro e rollback limpo (PGlite)');
  } finally {
    await pg5.cleanup();
  }

  // --------------------------------------------------------------------------
  // BLOCO 6: Idempotência estrutural estrita, colunas-base ausentes e limites BIGINT
  // --------------------------------------------------------------------------
  const pg6 = await createIsolatedTempPostgresPool();
  try {
    await runPendingMigrations(pg6.pool, subset018Dir);

    // [15] Coluna-base obrigatória ausente -> erro explícito (sem ignorar no loop)
    await pg6.pool.query(`ALTER TABLE public.comanda_payment_entries DROP COLUMN entry_order`);
    await assert.rejects(
      () => runPendingMigrations(pg6.pool, MIGRATIONS_DIR),
      /Coluna\(s\)-base obrigatória\(s\) ausente\(s\).*entry_order/i
    );
    await pg6.pool.query(`ALTER TABLE public.comanda_payment_entries ADD COLUMN entry_order INTEGER NOT NULL DEFAULT 0`);
    console.log('  ✓ [15] Coluna-base obrigatória ausente (entry_order) bloqueada com erro explícito (PGlite)');

    // [16] Constraint divergente pré-existente -> erro explícito e rollback
    await pg6.pool.query(
      `ALTER TABLE public.comanda_payment_entries ADD COLUMN fee_percentage NUMERIC(5,2) NOT NULL DEFAULT 0`
    );
    await pg6.pool.query(
      `ALTER TABLE public.comanda_payment_entries ADD CONSTRAINT chk_comanda_payment_fee_pct CHECK (fee_percentage >= 0 AND fee_percentage <= 200)`
    );
    await assert.rejects(
      () => runPendingMigrations(pg6.pool, MIGRATIONS_DIR),
      /Constraint divergente.*chk_comanda_payment_fee_pct/i
    );
    await pg6.pool.query(`ALTER TABLE public.comanda_payment_entries DROP CONSTRAINT chk_comanda_payment_fee_pct`);
    // Também rejeita constraint NOT VALID
    await pg6.pool.query(
      `ALTER TABLE public.comanda_payment_entries ADD CONSTRAINT chk_comanda_payment_fee_pct CHECK (fee_percentage >= 0 AND fee_percentage <= 100) NOT VALID`
    );
    await assert.rejects(
      () => runPendingMigrations(pg6.pool, MIGRATIONS_DIR),
      /Constraint divergente.*chk_comanda_payment_fee_pct/i
    );
    await pg6.pool.query(`ALTER TABLE public.comanda_payment_entries DROP CONSTRAINT chk_comanda_payment_fee_pct`);
    await pg6.pool.query(`ALTER TABLE public.comanda_payment_entries DROP COLUMN fee_percentage`);

    // [17] Índice divergente pré-existente (não-único no lugar do único) -> erro explícito e rollback
    await pg6.pool.query(
      `CREATE INDEX uq_comanda_payment_entries_receipt_order ON public.comanda_payment_entries (receipt_id, entry_order)`
    );
    await assert.rejects(
      () => runPendingMigrations(pg6.pool, MIGRATIONS_DIR),
      /Índice divergente.*uq_comanda_payment_entries_receipt_order/i
    );
    await pg6.pool.query(`DROP INDEX public.uq_comanda_payment_entries_receipt_order`);
    console.log('  ✓ [16,17] Divergências em constraint (definição/NOT VALID) e índice (unique/cols) bloqueadas com rollback (PGlite)');

    // [20] Simula rascunho prévio com fee_amount_cents / net_amount_cents INTEGER -> promovidos para BIGINT
    await pg6.pool.query(`
      ALTER TABLE public.comanda_payment_entries
        ADD COLUMN fee_amount_cents INTEGER NOT NULL DEFAULT 0,
        ADD COLUMN net_amount_cents INTEGER NOT NULL DEFAULT 0;
    `);
    await runPendingMigrations(pg6.pool, MIGRATIONS_DIR);

    const centCols = await pg6.pool.query(
      `SELECT column_name, data_type
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'comanda_payment_entries'
          AND column_name IN ('amount_cents', 'fee_amount_cents', 'net_amount_cents')
        ORDER BY column_name`
    );
    assert.deepEqual(centCols.rows, [
      { column_name: 'amount_cents', data_type: 'bigint' },
      { column_name: 'fee_amount_cents', data_type: 'bigint' },
      { column_name: 'net_amount_cents', data_type: 'bigint' },
    ]);

    // [19] Valor ACIMA do limite de 32-bit INTEGER (R$ 25.000.000,00 = 2.500.000.000 centavos) sem overflow!
    await seedBaseKioskAndReceipt(pg6.pool, 'kiosk_big', 'rec_big_1', 25000000, 0);
    const nowBig = Date.now();
    await pg6.pool.query(
      `INSERT INTO public.comanda_payment_entries (
         id, receipt_id, kiosk_id, umbrella_number, payment_method,
         amount, amount_cents, entry_order,
         fee_percentage, fee_amount, fee_amount_cents,
         net_amount, net_amount_cents, payment_status, transaction_ref, updated_at, created_at
       ) VALUES (
         'cpe_big_1', 'rec_big_1', 'kiosk_big', 1, 'pix',
         25000000.00, 2500000000, 0,
         2.50, 625000.00, 62500000,
         24375000.00, 2437500000, 'confirmado', 'cpe_big_1', $1, $1
       )`,
      [nowBig]
    );
    const bigRow = await pg6.pool.query(
      `SELECT amount_cents::text, fee_amount_cents::text, net_amount_cents::text
         FROM public.comanda_payment_entries WHERE id = 'cpe_big_1'`
    );
    assert.equal(bigRow.rows[0].amount_cents, '2500000000');
    assert.equal(bigRow.rows[0].fee_amount_cents, '62500000');
    assert.equal(bigRow.rows[0].net_amount_cents, '2437500000');

    // [18] Trigger desabilitado -> reexecução falha explicitamente
    await pg6.pool.query(
      `ALTER TABLE public.financial_rate_change_history DISABLE TRIGGER trg_financial_rate_history_immutable`
    );
    await assert.rejects(
      () => pg6.pool.query(migration019Sql),
      /Trigger divergente.*trg_financial_rate_history_immutable/i
    );
    await pg6.pool.query(
      `ALTER TABLE public.financial_rate_change_history ENABLE TRIGGER trg_financial_rate_history_immutable`
    );
    console.log('  ✓ [18,19,20] Trigger desabilitado barrado, promoção INTEGER->BIGINT e valor R$ 25M sem overflow validados (PGlite)');
  } finally {
    await pg6.cleanup();
  }

  // --------------------------------------------------------------------------
  // BLOCO 7: Validação completa de FKs (tabela incorreta, coluna incorreta,
  //          FK composta, duplicada/conflitante, NOT VALID e FK ausente)
  // --------------------------------------------------------------------------
  const pg7 = await createIsolatedTempPostgresPool();
  try {
    await runPendingMigrations(pg7.pool, subset018Dir);
    await pg7.pool.query(`
      CREATE TABLE public.fake_kiosks (id VARCHAR(64) PRIMARY KEY);
      CREATE UNIQUE INDEX uq_kiosks_code_test ON public.kiosks (code);
    `);

    // [21] FK em comanda_payment_entries.kiosk_id apontando para tabela INCORRETA -> erro explícito e rollback
    await pg7.pool.query(`
      ALTER TABLE public.comanda_payment_entries
        ADD CONSTRAINT fk_wrong_kiosk_tbl FOREIGN KEY (kiosk_id) REFERENCES public.fake_kiosks(id) ON DELETE RESTRICT;
    `);
    await assert.rejects(
      () => runPendingMigrations(pg7.pool, MIGRATIONS_DIR),
      /FK conflitante\/incorreta.*fk_wrong_kiosk_tbl.*fake_kiosks/i
    );
    await pg7.pool.query(`ALTER TABLE public.comanda_payment_entries DROP CONSTRAINT fk_wrong_kiosk_tbl`);

    // [22] FK apontando para coluna INCORRETA (kiosks.code) -> erro explícito e rollback
    await pg7.pool.query(`
      ALTER TABLE public.comanda_payment_entries
        ADD CONSTRAINT fk_wrong_kiosk_col FOREIGN KEY (kiosk_id) REFERENCES public.kiosks(code) ON DELETE RESTRICT;
    `);
    await assert.rejects(
      () => runPendingMigrations(pg7.pool, MIGRATIONS_DIR),
      /FK conflitante\/incorreta.*fk_wrong_kiosk_col/i
    );
    await pg7.pool.query(`ALTER TABLE public.comanda_payment_entries DROP CONSTRAINT fk_wrong_kiosk_col`);

    // [23] Duas FKs RESTRICT duplicadas na mesma coluna -> erro explícito e rollback
    await pg7.pool.query(`
      ALTER TABLE public.comanda_payment_entries
        ADD CONSTRAINT fk_dup_kiosk_1 FOREIGN KEY (kiosk_id) REFERENCES public.kiosks(id) ON DELETE RESTRICT,
        ADD CONSTRAINT fk_dup_kiosk_2 FOREIGN KEY (kiosk_id) REFERENCES public.kiosks(id) ON DELETE RESTRICT;
    `);
    await assert.rejects(
      () => runPendingMigrations(pg7.pool, MIGRATIONS_DIR),
      /FKs RESTRICT duplicadas\/conflitantes/i
    );
    await pg7.pool.query(`
      ALTER TABLE public.comanda_payment_entries
        DROP CONSTRAINT fk_dup_kiosk_1,
        DROP CONSTRAINT fk_dup_kiosk_2;
    `);

    // [24] FK NOT VALID -> erro explícito e rollback
    await pg7.pool.query(`
      ALTER TABLE public.comanda_payment_entries
        ADD CONSTRAINT fk_kiosk_not_valid FOREIGN KEY (kiosk_id) REFERENCES public.kiosks(id) ON DELETE RESTRICT NOT VALID;
    `);
    await assert.rejects(
      () => runPendingMigrations(pg7.pool, MIGRATIONS_DIR),
      /NOT VALID/i
    );
    await pg7.pool.query(`ALTER TABLE public.comanda_payment_entries DROP CONSTRAINT fk_kiosk_not_valid`);

    // [25] FK ausente em tabela parcialmente existente (kiosk_payment_modality_rates) -> criada automaticamente e validada
    await pg7.pool.query(`
      CREATE TABLE public.kiosk_payment_modality_rates (
        kiosk_id VARCHAR(64) NOT NULL,
        modality VARCHAR(24) NOT NULL,
        fee_percentage NUMERIC(5, 2) NOT NULL DEFAULT 0,
        updated_by_operator_id VARCHAR(64),
        updated_by_name VARCHAR(160),
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (kiosk_id, modality)
      );
    `);
    // FK incorreta em kiosk_payment_modality_rates.kiosk_id -> deve bloquear
    await pg7.pool.query(`
      ALTER TABLE public.kiosk_payment_modality_rates
        ADD CONSTRAINT fk_rates_wrong_tbl FOREIGN KEY (kiosk_id) REFERENCES public.fake_kiosks(id) ON DELETE RESTRICT;
    `);
    await assert.rejects(
      () => runPendingMigrations(pg7.pool, MIGRATIONS_DIR),
      /FK conflitante\/incorreta.*fk_rates_wrong_tbl.*fake_kiosks/i
    );
    await pg7.pool.query(`ALTER TABLE public.kiosk_payment_modality_rates DROP CONSTRAINT fk_rates_wrong_tbl`);

    // Sem a FK incorreta, a migração cria a FK RESTRICT ausente e conclui com sucesso
    await runPendingMigrations(pg7.pool, MIGRATIONS_DIR);
    const fkFinal = await pg7.pool.query(
      `SELECT COUNT(*)::int AS cnt
         FROM pg_catalog.pg_constraint c
        WHERE c.contype = 'f'
          AND c.connamespace = 'public'::regnamespace
          AND c.conrelid = 'public.kiosk_payment_modality_rates'::regclass
          AND c.confrelid = 'public.kiosks'::regclass
          AND c.confdeltype = 'r'
          AND c.convalidated = true`
    );
    assert.equal(fkFinal.rows[0].cnt, 1);

    // Verifica que nenhuma migração incorreta deixou resíduo
    const migOk = await pg7.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM public.schema_migrations WHERE version = '019_financial_module_and_cash_modality'`
    );
    assert.equal(migOk.rows[0].cnt, 1);
    console.log('  ✓ [21..25] FKs incorretas (tabela/coluna), duplicadas, NOT VALID e ausentes validadas (PGlite)');
  } finally {
    await pg7.cleanup();
  }

  // --------------------------------------------------------------------------
  // BLOCO 8: Validação exata de todas as colunas (varchar len, numeric(5,2),
  //          nulabilidade, coluna extra), trigger WHEN e função adulterada
  // --------------------------------------------------------------------------
  const pg8 = await createIsolatedTempPostgresPool();
  try {
    await runPendingMigrations(pg8.pool, subset018Dir);

    // [26] kiosk_payment_modality_rates com divergências de tamanho varchar, nulabilidade, precision e coluna extra
    const badRatesCases = [
      {
        label: 'modality varchar(10)',
        ddl: `CREATE TABLE public.kiosk_payment_modality_rates (
          kiosk_id VARCHAR(64) NOT NULL, modality VARCHAR(10) NOT NULL,
          fee_percentage NUMERIC(5,2) NOT NULL DEFAULT 0, updated_by_operator_id VARCHAR(64),
          updated_by_name VARCHAR(160), created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
          PRIMARY KEY (kiosk_id, modality))`,
        re: /kiosk_payment_modality_rates\.modality/i,
      },
      {
        label: 'updated_by_operator_id NOT NULL',
        ddl: `CREATE TABLE public.kiosk_payment_modality_rates (
          kiosk_id VARCHAR(64) NOT NULL, modality VARCHAR(24) NOT NULL,
          fee_percentage NUMERIC(5,2) NOT NULL DEFAULT 0, updated_by_operator_id VARCHAR(64) NOT NULL,
          updated_by_name VARCHAR(160), created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
          PRIMARY KEY (kiosk_id, modality))`,
        re: /kiosk_payment_modality_rates\.updated_by_operator_id/i,
      },
      {
        label: 'updated_by_name varchar(50)',
        ddl: `CREATE TABLE public.kiosk_payment_modality_rates (
          kiosk_id VARCHAR(64) NOT NULL, modality VARCHAR(24) NOT NULL,
          fee_percentage NUMERIC(5,2) NOT NULL DEFAULT 0, updated_by_operator_id VARCHAR(64),
          updated_by_name VARCHAR(50), created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
          PRIMARY KEY (kiosk_id, modality))`,
        re: /kiosk_payment_modality_rates\.updated_by_name/i,
      },
      {
        label: 'fee_percentage numeric(6,2)',
        ddl: `CREATE TABLE public.kiosk_payment_modality_rates (
          kiosk_id VARCHAR(64) NOT NULL, modality VARCHAR(24) NOT NULL,
          fee_percentage NUMERIC(6,2) NOT NULL DEFAULT 0, updated_by_operator_id VARCHAR(64),
          updated_by_name VARCHAR(160), created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
          PRIMARY KEY (kiosk_id, modality))`,
        re: /kiosk_payment_modality_rates\.fee_percentage/i,
      },
      {
        label: 'coluna inesperada',
        ddl: `CREATE TABLE public.kiosk_payment_modality_rates (
          kiosk_id VARCHAR(64) NOT NULL, modality VARCHAR(24) NOT NULL,
          fee_percentage NUMERIC(5,2) NOT NULL DEFAULT 0, updated_by_operator_id VARCHAR(64),
          updated_by_name VARCHAR(160), created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
          extra_col TEXT,
          PRIMARY KEY (kiosk_id, modality))`,
        re: /Coluna inesperada.*extra_col/i,
      },
    ];
    for (const c of badRatesCases) {
      await pg8.pool.query(c.ddl);
      await assert.rejects(() => runPendingMigrations(pg8.pool, MIGRATIONS_DIR), c.re, `Falhou caso: ${c.label}`);
      await pg8.pool.query(`DROP TABLE public.kiosk_payment_modality_rates`);
    }

    // [27] financial_rate_change_history com divergências de varchar len, nulabilidade, precision e coluna extra
    const badHistCases = [
      {
        label: 'changed_by_name varchar(20)',
        ddl: `CREATE TABLE public.financial_rate_change_history (
          id VARCHAR(64) PRIMARY KEY, kiosk_id VARCHAR(64) NOT NULL, modality VARCHAR(24) NOT NULL,
          previous_fee_percentage NUMERIC(5,2) NOT NULL, new_fee_percentage NUMERIC(5,2) NOT NULL,
          changed_by_operator_id VARCHAR(64), changed_by_name VARCHAR(20), created_at BIGINT NOT NULL)`,
        re: /financial_rate_change_history\.changed_by_name/i,
      },
      {
        label: 'changed_by_operator_id NOT NULL',
        ddl: `CREATE TABLE public.financial_rate_change_history (
          id VARCHAR(64) PRIMARY KEY, kiosk_id VARCHAR(64) NOT NULL, modality VARCHAR(24) NOT NULL,
          previous_fee_percentage NUMERIC(5,2) NOT NULL, new_fee_percentage NUMERIC(5,2) NOT NULL,
          changed_by_operator_id VARCHAR(64) NOT NULL, changed_by_name VARCHAR(160), created_at BIGINT NOT NULL)`,
        re: /financial_rate_change_history\.changed_by_operator_id/i,
      },
      {
        label: 'new_fee_percentage numeric(10,2)',
        ddl: `CREATE TABLE public.financial_rate_change_history (
          id VARCHAR(64) PRIMARY KEY, kiosk_id VARCHAR(64) NOT NULL, modality VARCHAR(24) NOT NULL,
          previous_fee_percentage NUMERIC(5,2) NOT NULL, new_fee_percentage NUMERIC(10,2) NOT NULL,
          changed_by_operator_id VARCHAR(64), changed_by_name VARCHAR(160), created_at BIGINT NOT NULL)`,
        re: /financial_rate_change_history\.new_fee_percentage/i,
      },
      {
        label: 'coluna inesperada',
        ddl: `CREATE TABLE public.financial_rate_change_history (
          id VARCHAR(64) PRIMARY KEY, kiosk_id VARCHAR(64) NOT NULL, modality VARCHAR(24) NOT NULL,
          previous_fee_percentage NUMERIC(5,2) NOT NULL, new_fee_percentage NUMERIC(5,2) NOT NULL,
          changed_by_operator_id VARCHAR(64), changed_by_name VARCHAR(160), created_at BIGINT NOT NULL,
          bypass_flag BOOLEAN)`,
        re: /Coluna inesperada.*bypass_flag/i,
      },
    ];
    for (const c of badHistCases) {
      await pg8.pool.query(c.ddl);
      await assert.rejects(() => runPendingMigrations(pg8.pool, MIGRATIONS_DIR), c.re, `Falhou caso: ${c.label}`);
      await pg8.pool.query(`DROP TABLE public.financial_rate_change_history`);
    }

    // [28] Trigger com cláusula WHEN (false) (tgqual IS NOT NULL) -> bloqueado explicitamente
    await runPendingMigrations(pg8.pool, MIGRATIONS_DIR);
    await pg8.pool.query(`DROP TRIGGER trg_financial_rate_history_immutable ON public.financial_rate_change_history`);
    await pg8.pool.query(`
      CREATE TRIGGER trg_financial_rate_history_immutable
        BEFORE UPDATE OR DELETE ON public.financial_rate_change_history
        FOR EACH ROW
        WHEN (false)
        EXECUTE FUNCTION public.prevent_financial_rate_history_mutation();
    `);
    await assert.rejects(
      () => pg8.pool.query(migration019Sql),
      /Trigger divergente.*trg_financial_rate_history_immutable.*has_when=t/i
    );
    console.log('  ✓ [26..28] Divergências de varchar/numeric/nulabilidade/coluna extra e trigger WHEN (false) barrados (PGlite)');
  } finally {
    await pg8.cleanup();
  }

  // --------------------------------------------------------------------------
  // BLOCO 9: Segunda execução não-superusuária SEM WITH GRANT OPTION em `public`,
  //          falha limpa de segundo migrador sem ADMIN OPTION, e PUBLIC sem privilégios
  // --------------------------------------------------------------------------
  const pg9 = await createIsolatedTempPostgresPool();
  try {
    await pg9.pool.query(`
      CREATE ROLE mig_a LOGIN NOSUPERUSER CREATEDB CREATEROLE;
      CREATE ROLE mig_b LOGIN NOSUPERUSER CREATEDB CREATEROLE;
      CREATE ROLE praiapay_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
      GRANT CREATE, USAGE ON SCHEMA public TO mig_a WITH GRANT OPTION;
      GRANT USAGE ON SCHEMA public TO mig_b;
      GRANT USAGE ON SCHEMA public TO praiapay_app;
    `);

    // Primeira execução como mig_a (não-superusuário)
    await pg9.pool.query('SET SESSION AUTHORIZATION mig_a');
    await runPendingMigrations(pg9.pool, subset018Dir);
    await pg9.pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO praiapay_app`);
    await runPendingMigrations(pg9.pool, MIGRATIONS_DIR);

    // Revoga WITH GRANT OPTION (e até CREATE) de mig_a em `public` antes da SEGUNDA execução!
    await pg9.pool.query('SET SESSION AUTHORIZATION postgres');
    await pg9.pool.query(`REVOKE CREATE ON SCHEMA public FROM mig_a`);
    await pg9.pool.query(`REVOKE GRANT OPTION FOR USAGE ON SCHEMA public FROM mig_a`);

    // Verifica que PUBLIC não possui privilégios na tabela nem na função de auditoria
    const pubPrivs = await pg9.pool.query(
      `SELECT
         EXISTS (
           SELECT 1 FROM pg_catalog.pg_class c
           CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
           WHERE c.oid = 'public.financial_rate_change_history'::regclass AND acl.grantee = 0
         ) AS tbl_pub,
         EXISTS (
           SELECT 1 FROM pg_catalog.pg_proc p
           CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
           WHERE p.proname = 'prevent_financial_rate_history_mutation' AND acl.grantee = 0
         ) AS fn_pub`
    );
    assert.equal(pubPrivs.rows[0].tbl_pub, false);
    assert.equal(pubPrivs.rows[0].fn_pub, false);

    // Segunda execução como mig_a (agora SEM CREATE e SEM WITH GRANT OPTION em public, mantendo apenas ADMIN OPTION em praiapay_audit_owner)
    await pg9.pool.query('SET SESSION AUTHORIZATION mig_a');
    await pg9.pool.query('BEGIN');
    await pg9.pool.query(migration019Sql);
    await pg9.pool.query('COMMIT');

    // Confirma zero privilégios residuais após segunda execução
    const postRerun = await pg9.pool.query(
      `SELECT
         pg_catalog.has_schema_privilege('praiapay_audit_owner', 'public', 'USAGE') AS audit_usage,
         pg_catalog.has_schema_privilege('praiapay_audit_owner', 'public', 'CREATE') AS audit_create,
         pg_catalog.pg_has_role('mig_a', 'praiapay_audit_owner', 'USAGE') AS mig_inherit,
         pg_catalog.pg_has_role('mig_a', 'praiapay_audit_owner', 'SET') AS mig_set`
    );
    assert.equal(postRerun.rows[0].audit_usage, true);
    assert.equal(postRerun.rows[0].audit_create, false);
    assert.equal(postRerun.rows[0].mig_inherit, false);
    assert.equal(postRerun.rows[0].mig_set, false);

    // [29] Outro migrador não-superusuário (mig_b) com acesso às tabelas comuns, mas SEM ADMIN OPTION sobre praiapay_audit_owner
    await pg9.pool.query('SET SESSION AUTHORIZATION postgres');
    await pg9.pool.query(`
      ALTER TABLE public.comanda_payment_entries OWNER TO mig_b;
      ALTER TABLE public.kiosk_payment_modality_rates OWNER TO mig_b;
      GRANT USAGE ON SCHEMA public TO mig_b;
    `);
    await pg9.pool.query('SET SESSION AUTHORIZATION mig_b');
    // Estado 100% canônico: mig_b sem ADMIN OPTION e sem CREATE valida com sucesso (Opção A)
    await pg9.pool.query(migration019Sql);

    // Violação de privilégio: com DELETE indevido para praiapay_app, mig_b sem ADMIN OPTION DEVE falhar
    await pg9.pool.query('SET SESSION AUTHORIZATION postgres');
    await pg9.pool.query(`GRANT DELETE ON TABLE public.financial_rate_change_history TO praiapay_app`);
    await pg9.pool.query('SET SESSION AUTHORIZATION mig_b');
    await assert.rejects(
      () => pg9.pool.query(migration019Sql),
      /não possui ADMIN OPTION sobre praiapay_audit_owner/i
    );
    await pg9.pool.query('SET SESSION AUTHORIZATION postgres');
    await pg9.pool.query(`REVOKE DELETE ON TABLE public.financial_rate_change_history FROM praiapay_app`);

    // Verifica que mig_b também falha com erro explícito se praiapay_audit_owner não tivesse USAGE e faltasse WITH GRANT OPTION
    await pg9.pool.query('SET SESSION AUTHORIZATION postgres');
    await pg9.pool.query(`REVOKE USAGE ON SCHEMA public FROM PUBLIC`);
    await pg9.pool.query(`REVOKE USAGE ON SCHEMA public FROM praiapay_audit_owner`);
    await pg9.pool.query('SET SESSION AUTHORIZATION mig_b');
    await assert.rejects(
      () => pg9.pool.query(migration019Sql),
      /Não foi possível conceder USAGE no schema public/i
    );
    await pg9.pool.query('SET SESSION AUTHORIZATION postgres');
    await pg9.pool.query(`GRANT USAGE ON SCHEMA public TO PUBLIC`);
    console.log('  ✓ [29] 2ª execução não-superusuária sem WITH GRANT OPTION/CREATE, zero privilégios residuais, PUBLIC zerado e fail-closed sem ADMIN OPTION/USAGE validados (PGlite)');
  } finally {
    await pg9.cleanup();
    fs.rmSync(subset018Dir, { recursive: true, force: true });
  }

  // =========================================================================
  // BLOCO 10: Opção A — Runbook DBA (pré-criação) + migrador sem CREATE/WITH GRANT OPTION/ADMIN OPTION
  // =========================================================================
  const subsetOptADir = fs.mkdtempSync(path.join(os.tmpdir(), 'praiapay-mig019-opta-'));
  const pg10 = await createIsolatedTempPostgresPool();
  try {
    const migFiles = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    for (const f of migFiles) {
      if (f !== '019_financial_module_and_cash_modality.sql') {
        fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(subsetOptADir, f));
      }
    }
    await runPendingMigrations(pg10.pool, subsetOptADir);

    const runbookPrepareSql = fs.readFileSync(
      path.resolve(process.cwd(), 'src/db/runbooks/019_dba_prepare_cloudsql_pg18.sql'),
      'utf-8'
    );
    const runbookCleanupSql = fs.readFileSync(
      path.resolve(process.cwd(), 'src/db/runbooks/019_dba_cleanup_cloudsql_pg18.sql'),
      'utf-8'
    );

    const iamUser = 'praiapay-migrator@gen-lang-client-0181329874.iam';
    const currentDbRes10 = await pg10.pool.query(`SELECT current_database() AS db`);
    const dbName10 = String(currentDbRes10.rows[0].db);
    await pg10.pool.query(`
      CREATE ROLE cloudsqlsuperuser NOLOGIN NOSUPERUSER CREATEDB CREATEROLE;
      CREATE ROLE cs_postgres LOGIN NOSUPERUSER CREATEDB CREATEROLE IN ROLE cloudsqlsuperuser;
      CREATE ROLE praiapay_app LOGIN NOSUPERUSER CREATEDB CREATEROLE;
      CREATE ROLE "${iamUser}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
      GRANT USAGE ON SCHEMA public TO praiapay_app;
      GRANT USAGE ON SCHEMA public TO "${iamUser}";
      GRANT CREATE ON SCHEMA public TO cloudsqlsuperuser;
      ALTER DATABASE "${dbName10}" OWNER TO cloudsqlsuperuser;
      ALTER TABLE public.schema_migrations OWNER TO praiapay_app;
      ALTER TABLE public.comanda_payment_entries OWNER TO praiapay_app;
      ALTER TABLE public.kiosks OWNER TO praiapay_app;
      ALTER TABLE public.closed_comanda_receipts OWNER TO praiapay_app;
      GRANT praiapay_app TO cs_postgres WITH ADMIN OPTION, INHERIT FALSE, SET FALSE;
    `);

    // [30] Pré-criação DBA sem REFERENCES falha explicitamente; Etapa 1A/1B/1C + 1ª execução com CREATE simples + 2ª execução com ZERO CREATE
    await pg10.pool.query(`SET SESSION AUTHORIZATION cs_postgres`);
    await assert.rejects(
      () => pg10.pool.query(runbookPrepareSql),
      /REFERENCES em public\.kiosks\(id\)/i
    );
    await pg10.pool.query('ROLLBACK');
    await pg10.pool.query('SET SESSION AUTHORIZATION praiapay_app');
    await pg10.pool.query(`GRANT REFERENCES (id) ON TABLE public.kiosks TO cs_postgres`);
    await pg10.pool.query(`SET SESSION AUTHORIZATION cs_postgres`);
    await pg10.pool.query(runbookPrepareSql);
    await pg10.pool.query('SET SESSION AUTHORIZATION praiapay_app');
    await pg10.pool.query(`REVOKE REFERENCES (id) ON TABLE public.kiosks FROM cs_postgres`);
    await pg10.pool.query('SET SESSION AUTHORIZATION postgres');
    await pg10.pool.query(`REVOKE CREATE ON SCHEMA public FROM "${iamUser}"`);
    await pg10.pool.query(`SET SESSION AUTHORIZATION "${iamUser}"`);
    await assert.rejects(
      () => pg10.pool.query(migration019Sql),
      /permission denied for schema public/i
    );
    await pg10.pool.query('SET SESSION AUTHORIZATION postgres');
    await pg10.pool.query(`GRANT CREATE ON SCHEMA public TO "${iamUser}"`);
    await pg10.pool.query(`SET SESSION AUTHORIZATION "${iamUser}"`);
    await pg10.pool.query(migration019Sql);
    await pg10.pool.query('SET SESSION AUTHORIZATION postgres');
    // Reexecução idempotente com ZERO CREATE
    await pg10.pool.query(`REVOKE CREATE ON SCHEMA public FROM "${iamUser}"`);
    await pg10.pool.query(`SET SESSION AUTHORIZATION "${iamUser}"`);
    await pg10.pool.query(migration019Sql);
    await pg10.pool.query('SET SESSION AUTHORIZATION postgres');
    console.log('  ✓ [30] Opção A: fail-fast sem REFERENCES (id), Etapa 1A/1B/1C, CREATE simples na 1ª execução e ZERO CREATE na 2ª (PGlite)');

    // [31] Fail-closed: trigger desabilitado OU CREATE direto em praiapay_audit_owner bloqueia migrador sem ADMIN OPTION
    await pg10.pool.query(`ALTER TABLE public.financial_rate_change_history DISABLE TRIGGER trg_financial_rate_history_no_truncate`);
    await pg10.pool.query(`SET SESSION AUTHORIZATION "${iamUser}"`);
    await assert.rejects(
      () => pg10.pool.query(migration019Sql),
      /não possui ADMIN OPTION sobre praiapay_audit_owner/i
    );
    await pg10.pool.query('SET SESSION AUTHORIZATION postgres');
    await pg10.pool.query(`ALTER TABLE public.financial_rate_change_history ENABLE TRIGGER trg_financial_rate_history_no_truncate`);

    await pg10.pool.query(`GRANT CREATE ON SCHEMA public TO praiapay_audit_owner`);
    await pg10.pool.query(`SET SESSION AUTHORIZATION "${iamUser}"`);
    await assert.rejects(
      () => pg10.pool.query(migration019Sql),
      /não possui ADMIN OPTION sobre praiapay_audit_owner/i
    );
    await pg10.pool.query('SET SESSION AUTHORIZATION postgres');
    await pg10.pool.query(`REVOKE CREATE ON SCHEMA public FROM praiapay_audit_owner`);
    console.log('  ✓ [31] Opção A fail-closed: trigger desabilitado ou CREATE direto em praiapay_audit_owner bloqueia execução sem ADMIN OPTION (PGlite)');

    // [32] Reexecução idempotente dos runbooks DBA sem REFERENCES (id) + limpeza completa com validação zero resíduos
    await pg10.pool.query(`SET SESSION AUTHORIZATION cs_postgres`);
    await pg10.pool.query(runbookPrepareSql);
    await pg10.pool.query(runbookCleanupSql);
    await pg10.pool.query('SET SESSION AUTHORIZATION postgres');
    const cleanRes = await pg10.pool.query(`
      SELECT
        has_schema_privilege('${iamUser}', 'public', 'CREATE') AS mig_create,
        pg_has_role('${iamUser}', 'praiapay_app', 'MEMBER') AS mig_in_app,
        pg_has_role('${iamUser}', 'praiapay_audit_owner', 'MEMBER') AS mig_in_audit,
        has_schema_privilege('praiapay_audit_owner', 'public', 'CREATE') AS audit_create,
        has_any_column_privilege('cs_postgres', 'public.kiosks', 'REFERENCES') AS cs_kiosks_ref,
        has_any_column_privilege('cs_postgres', 'public.closed_comanda_receipts', 'REFERENCES') AS cs_receipts_ref
    `);
    assert.deepEqual(cleanRes.rows[0], {
      mig_create: false,
      mig_in_app: false,
      mig_in_audit: false,
      audit_create: false,
      cs_kiosks_ref: false,
      cs_receipts_ref: false,
    });
    console.log('  ✓ [32] Opção A: runbooks DBA são idempotentes sem REFERENCES (id) e deixam zero privilégios residuais (PGlite)');
  } finally {
    await pg10.cleanup();
    fs.rmSync(subsetOptADir, { recursive: true, force: true });
  }

  console.log('\n🎉 TODOS OS 32 CENÁRIOS PASSARAM NO POSTGRESQL REAL (PGlite 18.6 WASM).');
  console.log('⚠  ATENÇÃO: Estes testes foram executados em PGlite 18.6, NÃO em Cloud SQL/PostgreSQL gerenciado.');
  console.log('⚠  Antes de aprovar em produção, valide no Cloud SQL (mesma versão principal) e avalie remover CREATEROLE/CREATEDB de praiapay_app.');
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes de endurecimento da migração 019:', err);
  process.exit(1);
});

