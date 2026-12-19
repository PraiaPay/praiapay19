-- ==============================================================================
-- PRAIAPAY — MIGRAÇÃO 013: MODALIDADES DE PAGAMENTO PRESENCIAL NA MAQUININHA
-- ==============================================================================
-- Registra as modalidades efetivamente utilizadas na maquininha física do quiosque
-- (`credito`, `debito`, `pix`), incluindo pagamentos mistos na mesma comanda.
-- Preserva integralmente registros históricos legados (`card_100`) sem alterá-los.
-- 100% idempotente e não-destrutiva.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. TABELA `comanda_payment_entries` (LANÇAMENTOS POR MODALIDADE NO FECHAMENTO)
-- ------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS comanda_payment_entries (
  id VARCHAR(64) PRIMARY KEY,
  receipt_id VARCHAR(64) NOT NULL REFERENCES closed_comanda_receipts(id) ON DELETE CASCADE,
  daily_closing_id VARCHAR(64) REFERENCES daily_closings(id) ON DELETE SET NULL,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  umbrella_number INTEGER NOT NULL,
  payment_method VARCHAR(24) NOT NULL,
  amount NUMERIC(12, 2) NOT NULL,
  amount_cents INTEGER NOT NULL,
  entry_order INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  CONSTRAINT chk_comanda_payment_method CHECK (payment_method IN ('credito', 'debito', 'pix')),
  CONSTRAINT chk_comanda_payment_amount CHECK (amount > 0 AND amount_cents > 0),
  CONSTRAINT chk_comanda_payment_order CHECK (entry_order >= 0)
);

CREATE INDEX IF NOT EXISTS idx_comanda_payment_entries_receipt
  ON comanda_payment_entries (receipt_id, entry_order);

CREATE INDEX IF NOT EXISTS idx_comanda_payment_entries_closing
  ON comanda_payment_entries (daily_closing_id);

CREATE INDEX IF NOT EXISTS idx_comanda_payment_entries_kiosk_created
  ON comanda_payment_entries (kiosk_id, created_at DESC);

-- ------------------------------------------------------------------------------
-- 2. EXTENSÃO NÃO-DESTRUTIVA DE `closed_comanda_receipts` E `daily_closings`
-- ------------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'closed_comanda_receipts') THEN
    ALTER TABLE closed_comanda_receipts ADD COLUMN IF NOT EXISTS payment_breakdown_json TEXT;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'daily_closings') THEN
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS payment_method VARCHAR(32);
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS payment_breakdown_json TEXT;
  END IF;
END $$;
