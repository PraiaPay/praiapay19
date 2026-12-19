-- ==============================================================================
-- PRAIAPAY — MIGRAÇÃO 010: SANEAMENTO DE DADOS RESIDUAIS E IDENTIFICAÇÃO POR PHONE_HASH (LGPD)
-- ==============================================================================
-- Etapa 3.4.1:
-- 1. Adiciona coluna `phone_hash` nas tabelas `umbrellas` e `orders` para
--    identificação segura do titular sem dependência exclusiva de telefone em claro.
-- 2. Cria índices compostos e individuais para buscas eficientes por titular (`phone_hash`).
-- 3. Executa backfill idempotente de `phone_hash` em registros existentes e sanea
--    dados pessoais residuais em guarda-sóis já liberados ('Livre') e PINs de pedidos já encerrados.
-- 4. 100% idempotente e não-destrutiva para dados financeiros e pedidos ativos.

-- ------------------------------------------------------------------------------
-- 1. NOVAS COLUNAS (`phone_hash`) EM `umbrellas` E `orders`
-- ------------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'umbrellas') THEN
    ALTER TABLE umbrellas ADD COLUMN IF NOT EXISTS phone_hash VARCHAR(128);
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'orders') THEN
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS phone_hash VARCHAR(128);
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 2. ÍNDICES PARA IDENTIFICAÇÃO SEGURA DO TITULAR
-- ------------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_umbrellas_kiosk_phone_hash ON umbrellas (kiosk_id, phone_hash);
CREATE INDEX IF NOT EXISTS idx_umbrellas_phone_hash ON umbrellas (phone_hash);

CREATE INDEX IF NOT EXISTS idx_orders_kiosk_phone_hash ON orders (kiosk_id, phone_hash);
CREATE INDEX IF NOT EXISTS idx_orders_phone_hash ON orders (phone_hash);

-- ------------------------------------------------------------------------------
-- 3. BACKFILL IDEMPOTENTE DE `phone_hash` SEM PERDA DE DADOS
-- ------------------------------------------------------------------------------

-- Popula `phone_hash` em guarda-sóis atualmente ocupados que possuam telefone válido
UPDATE umbrellas
SET phone_hash = encode(sha256(convert_to(regexp_replace(customer_phone, '[^0-9]', '', 'g'), 'UTF8')), 'hex')
WHERE status != 'Livre'
  AND (phone_hash IS NULL OR phone_hash = '')
  AND customer_phone IS NOT NULL
  AND regexp_replace(customer_phone, '[^0-9]', '', 'g') != '';

-- Popula `orders.phone_hash` para pedidos não arquivados de guarda-sóis atualmente ocupados
UPDATE orders o
SET phone_hash = u.phone_hash
FROM umbrellas u
WHERE o.kiosk_id = u.kiosk_id
  AND o.umbrella_number = u.umbrella_number
  AND o.status != 'Arquivado'
  AND (o.phone_hash IS NULL OR o.phone_hash = '')
  AND u.status != 'Livre'
  AND u.phone_hash IS NOT NULL;

-- Popula `orders.phone_hash` para pedidos já encerrados sem consumo vinculados por active_sale_id
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'zero_consumption_closings') THEN
    UPDATE orders o
    SET phone_hash = z.phone_hash
    FROM zero_consumption_closings z
    WHERE (o.phone_hash IS NULL OR o.phone_hash = '')
      AND o.active_sale_id IS NOT NULL
      AND z.active_sale_id = o.active_sale_id
      AND z.kiosk_id = o.kiosk_id
      AND z.phone_hash IS NOT NULL;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 4. SANEAMENTO RETROATIVO DE RESÍDUOS EM SESSÕES JÁ LIBERADAS E PEDIDOS ENCERRADOS
-- ------------------------------------------------------------------------------

-- Limpa dados pessoais residuais em guarda-sóis já marcados como 'Livre'
UPDATE umbrellas
SET customer_name = NULL,
    customer_phone = NULL,
    phone_hash = NULL,
    security_code = NULL,
    registered_device_id = NULL,
    registered_device_label = NULL,
    card_brand = NULL,
    card_last4 = '',
    card_token = NULL,
    card_token_verified = 0,
    location_enabled = 0,
    coordinates = NULL,
    check_in_time = NULL,
    customer_phone_verified = 0,
    customer_phone_proof = NULL,
    customer_email = NULL,
    customer_email_verified = 0,
    customer_email_proof = NULL,
    bill_closing = NULL,
    active_sale_id = NULL
WHERE status = 'Livre'
  AND (
    customer_name IS NOT NULL OR
    customer_phone IS NOT NULL OR
    phone_hash IS NOT NULL OR
    security_code IS NOT NULL OR
    registered_device_id IS NOT NULL OR
    registered_device_label IS NOT NULL OR
    card_brand IS NOT NULL OR
    (card_last4 IS NOT NULL AND card_last4 != '') OR
    card_token IS NOT NULL OR
    COALESCE(card_token_verified, 0) != 0 OR
    COALESCE(location_enabled, 0) != 0 OR
    coordinates IS NOT NULL OR
    check_in_time IS NOT NULL OR
    COALESCE(customer_phone_verified, 0) != 0 OR
    customer_phone_proof IS NOT NULL OR
    customer_email IS NOT NULL OR
    COALESCE(customer_email_verified, 0) != 0 OR
    customer_email_proof IS NOT NULL OR
    bill_closing IS NOT NULL OR
    active_sale_id IS NOT NULL
  );

-- Remove PINs de entrega em texto claro de pedidos já encerrados/entregues/negados (preserva pedidos ativos)
UPDATE orders
SET delivery_pin_code = NULL,
    delivery_pin_hash = NULL,
    failed_delivery_pin_attempts = 0,
    delivery_pin_locked_until = 0
WHERE status IN ('Arquivado', 'Entregue no Guarda-Sol', 'Negado · Produto Acabou')
  AND (
    delivery_pin_code IS NOT NULL OR
    delivery_pin_hash IS NOT NULL OR
    COALESCE(failed_delivery_pin_attempts, 0) != 0 OR
    COALESCE(delivery_pin_locked_until, 0) != 0
  );

-- Remove registros órfãos de tentativas de PIN para guarda-sóis já liberados
DELETE FROM delivery_pin_attempts d
USING umbrellas u
WHERE d.kiosk_id = u.kiosk_id
  AND d.umbrella_number = u.umbrella_number
  AND u.status = 'Livre';
