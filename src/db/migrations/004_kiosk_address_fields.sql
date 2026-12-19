-- PRAIAPAY — Migração 004: Adiciona campos detalhados de endereço para quiosques
-- Descrição: Suporte para consulta ViaCEP (cep, street, number, neighborhood, complement, reference_point)

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'kiosks') THEN
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS cep VARCHAR(16);
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS street VARCHAR(255);
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS number VARCHAR(32);
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS neighborhood VARCHAR(128);
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS complement VARCHAR(128);
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS reference_point VARCHAR(255);
  END IF;
END $$;
