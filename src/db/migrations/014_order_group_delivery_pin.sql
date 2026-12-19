-- ==============================================================================
-- PRAIAPAY — MIGRAÇÃO 014: PADRONIZAÇÃO DE PIN DE ENTREGA POR PEDIDO (ORDER GROUP)
-- ==============================================================================
-- 1. Adiciona `order_group_id` na tabela `orders` para vincular todos os itens de
--    um mesmo pedido ao mesmo identificador e ao mesmo PIN de entrega.
-- 2. Backfill idempotente para pedidos pré-existentes (`order_group_id = id`).
-- 3. Adiciona `last_delivery_pin_hash` em `umbrellas` para garantir que cada novo
--    pedido na sessão receba um PIN diferente do pedido anterior (limpo no encerramento).

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'orders') THEN
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_group_id VARCHAR(64);
  END IF;
END $$;

UPDATE orders
SET order_group_id = id
WHERE order_group_id IS NULL OR order_group_id = '';

CREATE INDEX IF NOT EXISTS idx_orders_kiosk_group
  ON orders (kiosk_id, order_group_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'umbrellas') THEN
    ALTER TABLE umbrellas ADD COLUMN IF NOT EXISTS last_delivery_pin_hash VARCHAR(255);
  END IF;
END $$;
