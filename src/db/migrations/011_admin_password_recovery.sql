-- PRAIAPAY — Migração 011: Recuperação Segura de Senha Administrativa por OTP
-- Compatível com bancos PostgreSQL novos e pré-existentes (idempotente e não-destrutiva).

CREATE TABLE IF NOT EXISTS admin_password_reset_tokens (
  id TEXT PRIMARY KEY,
  admin_id TEXT NOT NULL,
  email_hash TEXT NOT NULL,
  otp_hash TEXT NOT NULL,
  otp_salt TEXT NOT NULL,
  attempts_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  consumed_at BIGINT,
  requested_ip TEXT
);

CREATE INDEX IF NOT EXISTS idx_admin_pwd_reset_admin
  ON admin_password_reset_tokens (admin_id, consumed_at, expires_at);

CREATE INDEX IF NOT EXISTS idx_admin_pwd_reset_email
  ON admin_password_reset_tokens (email_hash, created_at DESC);

CREATE TABLE IF NOT EXISTS admin_password_reset_lockouts (
  email_hash TEXT PRIMARY KEY,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0
);
