-- PRAIAPAY — Migração 002: Idempotência de Pedidos por Quiosque
-- Descrição: Substitui a restrição UNIQUE global de client_request_id por
-- restrição composta (kiosk_id, client_request_id), permitindo o reuso da chave
-- entre quiosques distintos sem colisão e garantindo idempotência estrita dentro do quiosque.

ALTER TABLE orders DROP CONSTRAINT IF EXISTS uq_orders_client_request_id;

DO $$
DECLARE
  v_dup_count INTEGER := 0;
  v_dup_sample TEXT := '';
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_orders_kiosk_client_req'
  ) THEN
    -- Pré-verificação de segurança: identifica duplicatas não nulas de (kiosk_id, client_request_id)
    SELECT COUNT(*), COALESCE(string_agg('kiosk=' || kiosk_id || ' req=' || client_request_id || ' (' || count_per_pair || 'x)', ', '), '')
    INTO v_dup_count, v_dup_sample
    FROM (
      SELECT kiosk_id, client_request_id, COUNT(*) AS count_per_pair
      FROM orders
      WHERE client_request_id IS NOT NULL
      GROUP BY kiosk_id, client_request_id
      HAVING COUNT(*) > 1
      LIMIT 5
    ) duplicates;

    IF v_dup_count > 0 THEN
      RAISE EXCEPTION '[MIGRAÇÃO 002 ABORTADA] Encontradas % combinação(ões) duplicada(s) de (kiosk_id, client_request_id) em orders: [%]. Inspeção e resolução manual obrigatórias antes de aplicar a restrição UNIQUE composta. Nenhuma alteração foi realizada.', v_dup_count, v_dup_sample;
    END IF;

    -- Criação da restrição composta após validação de integridade dos dados
    ALTER TABLE orders ADD CONSTRAINT uq_orders_kiosk_client_req UNIQUE (kiosk_id, client_request_id);
  END IF;
END $$;
