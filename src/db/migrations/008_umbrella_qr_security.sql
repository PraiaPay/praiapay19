-- ==============================================================================
-- PRAIAPAY — MIGRAÇÃO 008: IDENTIFICADOR PERMANENTE E SEGURANÇA DE QR CODES
-- ==============================================================================
-- Garante que cada guarda-sol possua:
--   1. umbrella_id exclusivo e permanente (imutável entre sessões/comandas)
--   2. qr_version para versionamento e rotação segura de QR Codes
--   3. qr_active para ativação/desativação imediata de QR Codes

ALTER TABLE umbrellas ADD COLUMN IF NOT EXISTS umbrella_id VARCHAR(64);
ALTER TABLE umbrellas ADD COLUMN IF NOT EXISTS qr_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE umbrellas ADD COLUMN IF NOT EXISTS qr_active SMALLINT NOT NULL DEFAULT 1;

UPDATE umbrellas
SET umbrella_id = 'umb_' || md5(
  kiosk_id || ':' || umbrella_number::text || ':' || COALESCE(qr_code_hash, '') || ':' || clock_timestamp()::text || ':' || random()::text
)
WHERE umbrella_id IS NULL OR BTRIM(umbrella_id) = '';

ALTER TABLE umbrellas ALTER COLUMN umbrella_id SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_umbrellas_umbrella_id ON umbrellas (umbrella_id);
CREATE INDEX IF NOT EXISTS idx_umbrellas_kiosk_qr_active ON umbrellas (kiosk_id, qr_active);
