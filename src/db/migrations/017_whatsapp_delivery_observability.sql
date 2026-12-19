-- ==============================================================================
-- PRAIAPAY — MIGRAÇÃO 017: OBSERVABILIDADE DE ENTREGA WHATSAPP (WAMID + WEBHOOK)
-- ==============================================================================
-- 1. Persiste em verification_records o identificador externo (wamid), provedor
--    e estado de entrega distinto do aceite da API (accepted_by_provider vs
--    sent/delivered/read/failed).
-- 2. Cria tabela idempotente whatsapp_webhook_status_events para deduplicar
--    eventos de status enviados pela Meta e impedir inconsistências por reenvio.

ALTER TABLE verification_records ADD COLUMN IF NOT EXISTS external_message_id VARCHAR(255);
ALTER TABLE verification_records ADD COLUMN IF NOT EXISTS provider_name VARCHAR(64);
ALTER TABLE verification_records ADD COLUMN IF NOT EXISTS delivery_status VARCHAR(32);
ALTER TABLE verification_records ADD COLUMN IF NOT EXISTS delivery_status_updated_at BIGINT;
ALTER TABLE verification_records ADD COLUMN IF NOT EXISTS delivery_error_code VARCHAR(64);
ALTER TABLE verification_records ADD COLUMN IF NOT EXISTS delivery_error_message TEXT;

CREATE INDEX IF NOT EXISTS idx_verif_external_message_id
  ON verification_records (external_message_id)
  WHERE external_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS whatsapp_webhook_status_events (
  event_key VARCHAR(128) PRIMARY KEY,
  external_message_id VARCHAR(255) NOT NULL,
  verification_record_id VARCHAR(64),
  status VARCHAR(32) NOT NULL,
  status_timestamp BIGINT NOT NULL,
  error_code VARCHAR(64),
  error_title TEXT,
  received_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wpp_webhook_events_wamid
  ON whatsapp_webhook_status_events (external_message_id, received_at DESC);
