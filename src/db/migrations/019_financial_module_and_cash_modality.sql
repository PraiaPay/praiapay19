-- ==============================================================================
-- PRAIAPAY — MIGRAÇÃO 019: MÓDULO FINANCEIRO COMPLETO E MODALIDADE DINHEIRO
-- ==============================================================================
-- 1. Amplia as modalidades aceitas em `comanda_payment_entries` para incluir
--    `dinheiro`, mantendo intactos registros históricos de `credito`, `debito` e `pix`.
-- 2. Adiciona snapshot imutável da taxa aplicada, valor estimado de taxa, valor
--    líquido estimado, status de pagamento e referência da transação em
--    `comanda_payment_entries`.
-- 3. Cria tabela `kiosk_payment_modality_rates` (taxas editáveis por quiosque).
-- 4. Cria tabela `financial_rate_change_history` (auditoria imutável das taxas).
-- 5. Garante proteção contra duplicidade de lançamentos por comanda/recibo.
-- 100% idempotente e não-destrutiva. Compatível com PostgreSQL de produção.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. EXTENSÃO NÃO-DESTRUTIVA DE `comanda_payment_entries`
-- ------------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'comanda_payment_entries'
  ) THEN
    -- Atualiza constraint de modalidade para aceitar 'dinheiro' preservando linhas existentes
    IF EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'chk_comanda_payment_method'
        AND conrelid = 'comanda_payment_entries'::regclass
    ) THEN
      ALTER TABLE comanda_payment_entries DROP CONSTRAINT chk_comanda_payment_method;
    END IF;

    ALTER TABLE comanda_payment_entries
      ADD CONSTRAINT chk_comanda_payment_method
      CHECK (payment_method IN ('credito', 'debito', 'pix', 'dinheiro'));

    -- Colunas de snapshot imutável de taxa e status financeiro
    ALTER TABLE comanda_payment_entries
      ADD COLUMN IF NOT EXISTS fee_percentage NUMERIC(5, 2) NOT NULL DEFAULT 0;
    ALTER TABLE comanda_payment_entries
      ADD COLUMN IF NOT EXISTS fee_amount NUMERIC(12, 2) NOT NULL DEFAULT 0;
    ALTER TABLE comanda_payment_entries
      ADD COLUMN IF NOT EXISTS fee_amount_cents INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE comanda_payment_entries
      ADD COLUMN IF NOT EXISTS net_amount NUMERIC(12, 2) NOT NULL DEFAULT 0;
    ALTER TABLE comanda_payment_entries
      ADD COLUMN IF NOT EXISTS net_amount_cents INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE comanda_payment_entries
      ADD COLUMN IF NOT EXISTS payment_status VARCHAR(24) NOT NULL DEFAULT 'confirmado';
    ALTER TABLE comanda_payment_entries
      ADD COLUMN IF NOT EXISTS transaction_ref VARCHAR(120);
    ALTER TABLE comanda_payment_entries
      ADD COLUMN IF NOT EXISTS customer_name VARCHAR(200);
    ALTER TABLE comanda_payment_entries
      ADD COLUMN IF NOT EXISTS status_updated_at BIGINT;
    ALTER TABLE comanda_payment_entries
      ADD COLUMN IF NOT EXISTS status_updated_by VARCHAR(160);
    ALTER TABLE comanda_payment_entries
      ADD COLUMN IF NOT EXISTS status_reason TEXT;
    ALTER TABLE comanda_payment_entries
      ADD COLUMN IF NOT EXISTS updated_at BIGINT;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'chk_comanda_payment_fee_pct'
        AND conrelid = 'comanda_payment_entries'::regclass
    ) THEN
      ALTER TABLE comanda_payment_entries
        ADD CONSTRAINT chk_comanda_payment_fee_pct
        CHECK (fee_percentage >= 0 AND fee_percentage <= 100);
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'chk_comanda_payment_fee_nonneg'
        AND conrelid = 'comanda_payment_entries'::regclass
    ) THEN
      ALTER TABLE comanda_payment_entries
        ADD CONSTRAINT chk_comanda_payment_fee_nonneg
        CHECK (fee_amount >= 0 AND fee_amount_cents >= 0 AND net_amount >= 0 AND net_amount_cents >= 0);
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'chk_comanda_payment_status'
        AND conrelid = 'comanda_payment_entries'::regclass
    ) THEN
      ALTER TABLE comanda_payment_entries
        ADD CONSTRAINT chk_comanda_payment_status
        CHECK (payment_status IN ('confirmado', 'pendente', 'cancelado', 'estornado'));
    END IF;

    -- Backfill seguro para registros anteriores à migração 019 (preserva taxa 0% histórica sem inventar valores)
    UPDATE comanda_payment_entries
    SET net_amount = amount,
        net_amount_cents = amount_cents,
        transaction_ref = COALESCE(transaction_ref, id),
        updated_at = COALESCE(updated_at, created_at)
    WHERE fee_amount_cents = 0 AND net_amount_cents = 0 AND amount_cents > 0;
  END IF;
END $$;

-- Proteção contra duplicidade de lançamentos dentro do mesmo recibo
CREATE UNIQUE INDEX IF NOT EXISTS uq_comanda_payment_entries_receipt_order
  ON comanda_payment_entries (receipt_id, entry_order);

CREATE INDEX IF NOT EXISTS idx_comanda_payment_entries_kiosk_method_created
  ON comanda_payment_entries (kiosk_id, payment_method, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_comanda_payment_entries_kiosk_status_created
  ON comanda_payment_entries (kiosk_id, payment_status, created_at DESC);

-- ------------------------------------------------------------------------------
-- 2. TABELA `kiosk_payment_modality_rates` (TAXAS CONFIGURÁVEIS POR QUIOSQUE)
-- ------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS kiosk_payment_modality_rates (
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  modality VARCHAR(24) NOT NULL,
  fee_percentage NUMERIC(5, 2) NOT NULL DEFAULT 0,
  updated_by_operator_id VARCHAR(64),
  updated_by_name VARCHAR(160),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (kiosk_id, modality),
  CONSTRAINT chk_kiosk_payment_rate_modality
    CHECK (modality IN ('credito', 'debito', 'pix', 'dinheiro')),
  CONSTRAINT chk_kiosk_payment_rate_pct
    CHECK (fee_percentage >= 0 AND fee_percentage <= 100)
);

-- ------------------------------------------------------------------------------
-- 3. TABELA `financial_rate_change_history` (AUDITORIA IMUTÁVEL DE ALTERAÇÕES)
-- ------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS financial_rate_change_history (
  id VARCHAR(64) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  modality VARCHAR(24) NOT NULL,
  previous_fee_percentage NUMERIC(5, 2) NOT NULL,
  new_fee_percentage NUMERIC(5, 2) NOT NULL,
  changed_by_operator_id VARCHAR(64),
  changed_by_name VARCHAR(160),
  created_at BIGINT NOT NULL,
  CONSTRAINT chk_financial_rate_hist_modality
    CHECK (modality IN ('credito', 'debito', 'pix', 'dinheiro')),
  CONSTRAINT chk_financial_rate_hist_pct
    CHECK (
      previous_fee_percentage >= 0 AND previous_fee_percentage <= 100
      AND new_fee_percentage >= 0 AND new_fee_percentage <= 100
    )
);

CREATE INDEX IF NOT EXISTS idx_financial_rate_change_history_kiosk_created
  ON financial_rate_change_history (kiosk_id, created_at DESC);
