-- PRAIAPAY — Migração 006: Troca Obrigatória da Senha Inicial do Operador e Versionamento de Sessão
-- Compatível com bancos PostgreSQL novos e pré-existentes (idempotente e não-destrutiva).
-- Contas existentes permanecem com must_change_password = 0 e token_version = 1.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'operator_accounts'
  ) THEN
    ALTER TABLE operator_accounts ADD COLUMN IF NOT EXISTS must_change_password INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE operator_accounts ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1;
  END IF;
END $$;
