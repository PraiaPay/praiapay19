-- ==============================================================================
-- PRAIAPAY — MIGRAÇÃO 012: CONTROLE DE COBRANÇA DA COMISSÃO DA PLATAFORMA (ETAPA A)
-- ==============================================================================
-- Estrutura idempotente e com integridade referencial para:
-- 1. Campos de controle de cobrança e elegibilidade mensal (90 dias) em `kiosks`.
-- 2. Tabela `kiosk_billing_cycles` (ciclos quinzenais 1–15 / 16–fim do mês e futuro mensal).
-- 3. Campos de controle de pagamento, vínculo ao ciclo e split futuro em `daily_closings`.
-- 4. Tabela `kiosk_billing_payments` (baixas/pagamentos auditáveis e idempotentes).
-- 5. Tabela `kiosk_billing_notices` (avisos de emissão, vencimento e atraso).
--
-- Regras comerciais refletidas no schema:
-- - Comissão configurável por quiosque (padrão 2.0%) somente sobre produtos efetivamente pagos.
-- - Exclui taxa de serviço de 10%, pedidos cancelados e vendas estornadas/canceladas.
-- - Cobrança quinzenal inicial; elegibilidade para avaliação mensal após 90 dias (sem mudança automática).
-- - Preparado para futura liquidação via split automático (`settlement_mode`, `split_reference_id`, `already_split_amount`).
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. EXTENSÕES DE CONTROLE DE COBRANÇA EM `kiosks`
-- ------------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'kiosks') THEN
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS billing_frequency VARCHAR(24) NOT NULL DEFAULT 'quinzenal';
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS billing_started_at BIGINT;
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS billing_status VARCHAR(32) NOT NULL DEFAULT 'regular';
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS monthly_billing_eligible_at BIGINT;
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS monthly_eligibility_reviewed_at BIGINT;
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS monthly_eligibility_reviewed_by_admin_id VARCHAR(64);
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS settlement_mode VARCHAR(32) NOT NULL DEFAULT 'fatura_manual';

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_kiosks_billing_frequency') THEN
      ALTER TABLE kiosks
        ADD CONSTRAINT chk_kiosks_billing_frequency
        CHECK (billing_frequency IN ('quinzenal', 'mensal'));
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_kiosks_billing_status') THEN
      ALTER TABLE kiosks
        ADD CONSTRAINT chk_kiosks_billing_status
        CHECK (billing_status IN ('regular', 'aviso_vencimento', 'em_atraso', 'suspenso_inadimplencia'));
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_kiosks_settlement_mode') THEN
      ALTER TABLE kiosks
        ADD CONSTRAINT chk_kiosks_settlement_mode
        CHECK (settlement_mode IN ('fatura_manual', 'split_automatico'));
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_kiosks_commission_pct') THEN
      ALTER TABLE kiosks
        ADD CONSTRAINT chk_kiosks_commission_pct
        CHECK (commission_percentage >= 0 AND commission_percentage <= 100);
    END IF;

    -- Backfill idempotente: define marco inicial (created_at) e data de elegibilidade para avaliação mensal (+90 dias),
    -- preservando `billing_frequency = 'quinzenal'` sem mudança automática.
    UPDATE kiosks
    SET billing_started_at = created_at
    WHERE billing_started_at IS NULL;

    UPDATE kiosks
    SET monthly_billing_eligible_at = COALESCE(billing_started_at, created_at) + 7776000000
    WHERE monthly_billing_eligible_at IS NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_kiosks_billing_status
  ON kiosks (billing_status, billing_frequency);

-- ------------------------------------------------------------------------------
-- 2. TABELA `kiosk_billing_cycles` (DEMONSTRATIVOS QUINZENAIS / MENSAIS)
-- ------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS kiosk_billing_cycles (
  id VARCHAR(64) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE RESTRICT,
  cycle_key VARCHAR(32) NOT NULL,
  billing_frequency VARCHAR(24) NOT NULL DEFAULT 'quinzenal',
  period_start_date VARCHAR(10) NOT NULL,
  period_end_date VARCHAR(10) NOT NULL,
  period_start_ms BIGINT NOT NULL,
  period_end_ms BIGINT NOT NULL,
  issued_date VARCHAR(10) NOT NULL,
  issued_at BIGINT NOT NULL,
  due_date VARCHAR(10) NOT NULL,
  due_at BIGINT NOT NULL,
  sales_count INTEGER NOT NULL DEFAULT 0,
  products_subtotal NUMERIC(12, 2) NOT NULL DEFAULT 0,
  tips_excluded_total NUMERIC(12, 2) NOT NULL DEFAULT 0,
  cancelled_excluded_count INTEGER NOT NULL DEFAULT 0,
  cancelled_excluded_total NUMERIC(12, 2) NOT NULL DEFAULT 0,
  commission_percentage NUMERIC(5, 2) NOT NULL DEFAULT 2.0,
  gross_commission_due NUMERIC(12, 2) NOT NULL DEFAULT 0,
  already_split_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  net_commission_due NUMERIC(12, 2) NOT NULL DEFAULT 0,
  paid_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  remaining_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'emitido',
  settlement_mode VARCHAR(32) NOT NULL DEFAULT 'fatura_manual',
  paid_at BIGINT,
  suspended_at BIGINT,
  notes TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  CONSTRAINT uq_billing_cycles_kiosk_key UNIQUE (kiosk_id, cycle_key),
  CONSTRAINT uq_billing_cycles_kiosk_period UNIQUE (kiosk_id, period_start_date, period_end_date),
  CONSTRAINT chk_billing_cycles_frequency CHECK (billing_frequency IN ('quinzenal', 'mensal')),
  CONSTRAINT chk_billing_cycles_status CHECK (status IN ('aberto', 'emitido', 'parcialmente_pago', 'pago', 'vencido', 'inadimplente_suspenso', 'sem_movimento', 'cancelado')),
  CONSTRAINT chk_billing_cycles_settlement CHECK (settlement_mode IN ('fatura_manual', 'split_automatico')),
  CONSTRAINT chk_billing_cycles_period_order CHECK (period_end_ms >= period_start_ms),
  CONSTRAINT chk_billing_cycles_due_order CHECK (due_at >= issued_at),
  CONSTRAINT chk_billing_cycles_commission_pct CHECK (commission_percentage >= 0 AND commission_percentage <= 100),
  CONSTRAINT chk_billing_cycles_non_negative CHECK (
    sales_count >= 0 AND
    products_subtotal >= 0 AND
    tips_excluded_total >= 0 AND
    cancelled_excluded_count >= 0 AND
    cancelled_excluded_total >= 0 AND
    gross_commission_due >= 0 AND
    already_split_amount >= 0 AND
    net_commission_due >= 0 AND
    paid_amount >= 0 AND
    remaining_amount >= 0
  )
);

CREATE INDEX IF NOT EXISTS idx_billing_cycles_kiosk_period
  ON kiosk_billing_cycles (kiosk_id, period_start_date DESC);

CREATE INDEX IF NOT EXISTS idx_billing_cycles_status_due
  ON kiosk_billing_cycles (status, due_date);

-- ------------------------------------------------------------------------------
-- 3. EXTENSÕES DE COBRANÇA E ESTORNO EM `daily_closings`
-- ------------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'daily_closings') THEN
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS payment_status VARCHAR(24) NOT NULL DEFAULT 'pago';
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS billing_cycle_id VARCHAR(64);
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS settlement_mode VARCHAR(32) NOT NULL DEFAULT 'fatura_manual';
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS split_reference_id VARCHAR(128);
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS refunded_at BIGINT;
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS refund_reason TEXT;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_daily_closings_payment_status') THEN
      ALTER TABLE daily_closings
        ADD CONSTRAINT chk_daily_closings_payment_status
        CHECK (payment_status IN ('pago', 'estornado', 'cancelado'));
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_daily_closings_settlement_mode') THEN
      ALTER TABLE daily_closings
        ADD CONSTRAINT chk_daily_closings_settlement_mode
        CHECK (settlement_mode IN ('fatura_manual', 'split_automatico'));
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_daily_closings_billing_cycle') THEN
      ALTER TABLE daily_closings
        ADD CONSTRAINT fk_daily_closings_billing_cycle
        FOREIGN KEY (billing_cycle_id) REFERENCES kiosk_billing_cycles(id) ON DELETE SET NULL;
    END IF;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_daily_closings_billing_cycle
  ON daily_closings (billing_cycle_id);

CREATE INDEX IF NOT EXISTS idx_daily_closings_kiosk_payment_closed
  ON daily_closings (kiosk_id, payment_status, closed_at);

-- ------------------------------------------------------------------------------
-- 4. TABELA `kiosk_billing_payments` (PAGAMENTOS / BAIXAS DA COMISSÃO)
-- ------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS kiosk_billing_payments (
  id VARCHAR(64) PRIMARY KEY,
  cycle_id VARCHAR(64) NOT NULL REFERENCES kiosk_billing_cycles(id) ON DELETE RESTRICT,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE RESTRICT,
  idempotency_key VARCHAR(128) NOT NULL UNIQUE,
  amount NUMERIC(12, 2) NOT NULL,
  payment_method VARCHAR(32) NOT NULL DEFAULT 'pix',
  payment_reference VARCHAR(128),
  status VARCHAR(24) NOT NULL DEFAULT 'confirmado',
  paid_at BIGINT NOT NULL,
  recorded_by_admin_id VARCHAR(64) REFERENCES admin_users(id) ON DELETE SET NULL,
  recorded_by_admin_name VARCHAR(128),
  notes TEXT,
  reversed_at BIGINT,
  reversal_reason TEXT,
  created_at BIGINT NOT NULL,
  CONSTRAINT chk_billing_payments_amount_positive CHECK (amount > 0),
  CONSTRAINT chk_billing_payments_method CHECK (payment_method IN ('pix', 'boleto', 'transferencia', 'split_automatico', 'ajuste_manual')),
  CONSTRAINT chk_billing_payments_status CHECK (status IN ('confirmado', 'estornado'))
);

CREATE INDEX IF NOT EXISTS idx_billing_payments_cycle
  ON kiosk_billing_payments (cycle_id, paid_at DESC);

CREATE INDEX IF NOT EXISTS idx_billing_payments_kiosk
  ON kiosk_billing_payments (kiosk_id, paid_at DESC);

-- ------------------------------------------------------------------------------
-- 5. TABELA `kiosk_billing_notices` (AVISOS DE COBRANÇA E ATRASO)
-- ------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS kiosk_billing_notices (
  id VARCHAR(64) PRIMARY KEY,
  cycle_id VARCHAR(64) NOT NULL REFERENCES kiosk_billing_cycles(id) ON DELETE CASCADE,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE RESTRICT,
  notice_type VARCHAR(32) NOT NULL,
  channel VARCHAR(24) NOT NULL DEFAULT 'in_app',
  delivery_status VARCHAR(24) NOT NULL DEFAULT 'pendente',
  dedup_key VARCHAR(160) NOT NULL UNIQUE,
  title VARCHAR(160) NOT NULL,
  message TEXT NOT NULL,
  scheduled_for BIGINT,
  sent_at BIGINT,
  read_at BIGINT,
  created_at BIGINT NOT NULL,
  CONSTRAINT chk_billing_notices_type CHECK (notice_type IN ('emissao', 'lembrete_vencimento', 'atraso_d1', 'atraso_d7', 'atraso_d12', 'suspensao_inadimplencia', 'regularizacao')),
  CONSTRAINT chk_billing_notices_channel CHECK (channel IN ('in_app', 'email')),
  CONSTRAINT chk_billing_notices_delivery CHECK (delivery_status IN ('pendente', 'enviado', 'falhou', 'nao_configurado'))
);

CREATE INDEX IF NOT EXISTS idx_billing_notices_kiosk
  ON kiosk_billing_notices (kiosk_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_billing_notices_cycle
  ON kiosk_billing_notices (cycle_id, notice_type);
