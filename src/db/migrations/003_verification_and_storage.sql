-- PRAIAPAY — Migração 003: Tabelas de Verificação e Armazenamento em Nuvem
-- Descrição:
-- 1. Cria tabelas para persistência distribuída de verificação de telefone/e-mail (OTP, sessões verificadas e rate limit).
-- 2. Adiciona colunas em product_images para suportar Google Cloud Storage sem armazenar Base64 no banco em produção.

-- 1. Tabela de registros e hashes de OTP
CREATE TABLE IF NOT EXISTS verification_records (
  id VARCHAR(64) PRIMARY KEY,
  target_type VARCHAR(32) NOT NULL,
  target_id VARCHAR(128) NOT NULL,
  channel VARCHAR(32) NOT NULL,
  destination_hash VARCHAR(128) NOT NULL,
  destination_masked VARCHAR(64) NOT NULL,
  code_hash VARCHAR(128) NOT NULL,
  salt VARCHAR(64) NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  consumed SMALLINT NOT NULL DEFAULT 0,
  consumed_at BIGINT,
  attempts_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  resend_count INTEGER NOT NULL DEFAULT 0,
  last_sent_at BIGINT NOT NULL,
  cooldown_seconds INTEGER NOT NULL DEFAULT 60
);

CREATE INDEX IF NOT EXISTS idx_verif_target ON verification_records (target_type, target_id, channel);
CREATE INDEX IF NOT EXISTS idx_verif_expires ON verification_records (expires_at);

-- 2. Tabela de sessões ativas verificadas
CREATE TABLE IF NOT EXISTS verified_sessions (
  session_key VARCHAR(192) PRIMARY KEY,
  target_type VARCHAR(32) NOT NULL,
  target_id VARCHAR(128) NOT NULL,
  contact_type VARCHAR(16) NOT NULL,
  contact_hash VARCHAR(128) NOT NULL,
  contact_masked VARCHAR(64) NOT NULL,
  verified_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  server_signature VARCHAR(256) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_verified_sessions_target ON verified_sessions (target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_verified_sessions_expires ON verified_sessions (expires_at);

-- 3. Tabela de controle atômico de taxa de requisições (rate limiting)
CREATE TABLE IF NOT EXISTS verification_rate_limits (
  key VARCHAR(128) PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 1,
  first_request_at BIGINT NOT NULL
);

-- 4. Extensão de product_images para suportar referências ao Google Cloud Storage (GCS)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'product_images') THEN
    ALTER TABLE product_images ADD COLUMN IF NOT EXISTS storage_type VARCHAR(32) NOT NULL DEFAULT 'database';
    ALTER TABLE product_images ADD COLUMN IF NOT EXISTS storage_path TEXT;
    ALTER TABLE product_images ALTER COLUMN data DROP NOT NULL;
  END IF;
END $$;
