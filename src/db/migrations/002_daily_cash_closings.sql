-- PraiaPay — Etapa 2.1: Persistência Consolidada do Fechamento Diário do Caixa
-- Preserva integralmente a tabela daily_closings (lançamentos por comanda) e cria daily_cash_closings.

CREATE TABLE IF NOT EXISTS daily_cash_closings (
  id VARCHAR(64) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  closing_date VARCHAR(16) NOT NULL,
  period_start BIGINT NOT NULL,
  period_end BIGINT NOT NULL,
  sales_count INTEGER NOT NULL DEFAULT 0,
  day_sales_subtotal NUMERIC(12, 2) NOT NULL DEFAULT 0,
  day_tips_collected NUMERIC(12, 2) NOT NULL DEFAULT 0,
  total_pos_received NUMERIC(12, 2) NOT NULL DEFAULT 0,
  commission_percentage NUMERIC(5, 2) NOT NULL DEFAULT 2.0,
  commission_due NUMERIC(12, 2) NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'fechado',
  closed_by_operator_id VARCHAR(64) NOT NULL,
  closed_by_operator_name VARCHAR(128) NOT NULL,
  closed_by_role VARCHAR(32) NOT NULL,
  closed_by_device_id VARCHAR(128),
  notes TEXT,
  closed_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_daily_cash_closings_kiosk_date
  ON daily_cash_closings (kiosk_id, closing_date, closed_at DESC);
