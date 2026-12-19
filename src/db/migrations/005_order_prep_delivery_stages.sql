-- PRAIAPAY — Migração 005: Etapas de preparo e entrega de pedidos
-- Descrição: Adiciona colunas accepted_at e ready_at na tabela orders para controle de etapas e auditoria

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'orders') THEN
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS accepted_at VARCHAR(64);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS ready_at VARCHAR(64);
  END IF;
END $$;
