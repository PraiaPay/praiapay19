-- ==============================================================================
-- PRAIAPAY — MIGRAÇÃO 018: BLOQUEIO E SUSPENSÃO GLOBAL DE CLIENTES (LGPD)
-- ==============================================================================
-- 1. Adiciona coluna opcional `customer_cpf_hash` (SHA-256) em `umbrellas` para
--    identificação global por CPF sem armazenar CPF em texto claro.
-- 2. Cria tabela `customer_restrictions` com unicidade por (identifier_type, identifier_hash)
--    para impedir duplicidade de restrições mesmo sob operações concorrentes.
-- 3. Migração 100% idempotente e não-destrutiva para comandas, pedidos e histórico.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'umbrellas'
  ) THEN
    ALTER TABLE umbrellas ADD COLUMN IF NOT EXISTS customer_cpf_hash VARCHAR(128);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_umbrellas_customer_cpf_hash
  ON umbrellas (customer_cpf_hash)
  WHERE customer_cpf_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS customer_restrictions (
  id TEXT PRIMARY KEY,
  identifier_type TEXT NOT NULL CHECK (identifier_type IN ('phone', 'cpf')),
  identifier_hash VARCHAR(128) NOT NULL,
  identifier_masked TEXT NOT NULL,
  customer_name TEXT,
  phone_hash VARCHAR(128),
  phone_masked TEXT,
  cpf_hash VARCHAR(128),
  cpf_masked TEXT,
  status TEXT NOT NULL CHECK (status IN ('ativo', 'bloqueado', 'suspenso')),
  reason TEXT NOT NULL,
  updated_by_admin_id TEXT NOT NULL,
  updated_by_admin_name TEXT NOT NULL,
  updated_by_admin_email TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  CONSTRAINT uq_customer_restrictions_identifier UNIQUE (identifier_type, identifier_hash)
);

CREATE INDEX IF NOT EXISTS idx_customer_restrictions_lookup
  ON customer_restrictions (status, identifier_type, identifier_hash);

CREATE INDEX IF NOT EXISTS idx_customer_restrictions_phone_hash
  ON customer_restrictions (phone_hash)
  WHERE phone_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_customer_restrictions_cpf_hash
  ON customer_restrictions (cpf_hash)
  WHERE cpf_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_customer_restrictions_updated_at
  ON customer_restrictions (updated_at DESC);
