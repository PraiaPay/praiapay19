-- ==============================================================================
-- PRAIAPAY — MIGRAÇÃO 015: CHAMAR ATENDENTE (ATENDIMENTO NA AREIA)
-- ==============================================================================
-- 1. Persiste chamados de presença iniciados pelo cliente na comanda ativa.
-- 2. Garante no banco no máximo UM chamado pendente por (kiosk_id, umbrella_number)
--    via índice único parcial, impedindo duplicação em cliques repetidos/concorrentes.
-- 3. Suporta aceite atômico no servidor e exibição do nome do atendente no cliente.

CREATE TABLE IF NOT EXISTS attendant_calls (
  id VARCHAR(64) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL,
  umbrella_number INTEGER NOT NULL,
  active_sale_id VARCHAR(128),
  customer_name VARCHAR(255) NOT NULL,
  phone_hash VARCHAR(128),
  status VARCHAR(32) NOT NULL DEFAULT 'pendente',
  created_at BIGINT NOT NULL,
  accepted_by_attendant_id VARCHAR(64),
  accepted_by_name VARCHAR(255),
  accepted_at BIGINT,
  cancelled_at BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_attendant_calls_pending_umbrella
  ON attendant_calls (kiosk_id, umbrella_number)
  WHERE status = 'pendente';

CREATE INDEX IF NOT EXISTS idx_attendant_calls_kiosk_status_created
  ON attendant_calls (kiosk_id, status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_attendant_calls_sale_created
  ON attendant_calls (kiosk_id, umbrella_number, active_sale_id, created_at DESC);
