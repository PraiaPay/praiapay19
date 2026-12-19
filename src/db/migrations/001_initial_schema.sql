-- PRAIAPAY — Migração 001: Esquema Inicial Oficial
-- Descrição: Criação das tabelas de quiosques, produtos, guarda-sóis, pedidos,
-- fechamentos diários, tentativas de PIN e operadores com restrições e índices.

-- 1. Tabela de Controle de Migrações
CREATE TABLE IF NOT EXISTS schema_migrations (
  version VARCHAR(64) PRIMARY KEY,
  applied_at BIGINT NOT NULL,
  description TEXT
);

-- 2. Tabela de Quiosques
CREATE TABLE IF NOT EXISTS kiosks (
  id VARCHAR(64) PRIMARY KEY,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(128) NOT NULL,
  legal_name VARCHAR(255),
  document_type VARCHAR(16),
  document_number VARCHAR(32),
  beach VARCHAR(128) NOT NULL,
  address TEXT,
  city VARCHAR(64) NOT NULL,
  state VARCHAR(16) NOT NULL,
  phone VARCHAR(32) NOT NULL,
  whatsapp VARCHAR(32),
  email VARCHAR(128),
  region VARCHAR(64) NOT NULL,
  total_umbrellas INTEGER NOT NULL,
  occupied_umbrellas INTEGER NOT NULL DEFAULT 0,
  active_orders_count INTEGER NOT NULL DEFAULT 0,
  avg_wait_minutes INTEGER NOT NULL DEFAULT 15,
  monthly_revenue NUMERIC(12, 2) NOT NULL DEFAULT 0,
  monthly_growth_percent NUMERIC(5, 2) NOT NULL DEFAULT 0,
  target_growth_percent NUMERIC(5, 2) NOT NULL DEFAULT 20,
  monetization_model VARCHAR(32) NOT NULL DEFAULT 'percentage',
  fixed_monthly_fee NUMERIC(12, 2) NOT NULL DEFAULT 0,
  commission_percentage NUMERIC(5, 2) NOT NULL DEFAULT 2.0,
  manager_name VARCHAR(128) NOT NULL,
  rating NUMERIC(3, 2) NOT NULL DEFAULT 5.0,
  raw_attendants JSONB,
  raw_rewards JSONB,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

-- 3. Tabela de Cardápios e Produtos
CREATE TABLE IF NOT EXISTS menu_items (
  id VARCHAR(64) NOT NULL,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  name VARCHAR(128) NOT NULL,
  category VARCHAR(64) NOT NULL,
  description TEXT NOT NULL,
  price NUMERIC(12, 2) NOT NULL,
  prep_time_minutes INTEGER NOT NULL,
  in_stock SMALLINT NOT NULL DEFAULT 1,
  stock_quantity INTEGER DEFAULT 99,
  image_url TEXT,
  serving_info TEXT,
  voice_keywords JSONB,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (kiosk_id, id)
);

CREATE INDEX IF NOT EXISTS idx_menu_items_kiosk ON menu_items (kiosk_id, category);

-- 4. Tabela de Guarda-sóis e Comandas
CREATE TABLE IF NOT EXISTS umbrellas (
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  umbrella_number INTEGER NOT NULL,
  qr_code_hash VARCHAR(128) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'Livre',
  customer_name VARCHAR(128),
  customer_phone VARCHAR(32),
  security_code VARCHAR(16),
  registered_device_id VARCHAR(128),
  registered_device_label VARCHAR(128),
  card_brand VARCHAR(32) DEFAULT 'Mastercard',
  card_last4 VARCHAR(8) DEFAULT '',
  card_token TEXT,
  card_token_verified SMALLINT DEFAULT 0,
  location_enabled SMALLINT DEFAULT 0,
  coordinates VARCHAR(128),
  people_count INTEGER DEFAULT 2,
  limit_mode VARCHAR(32) DEFAULT 'per_person',
  spending_limit NUMERIC(12, 2) DEFAULT 150,
  check_in_time VARCHAR(32),
  customer_phone_verified SMALLINT DEFAULT 0,
  customer_phone_proof JSONB,
  customer_email VARCHAR(128),
  customer_email_verified SMALLINT DEFAULT 0,
  customer_email_proof JSONB,
  bill_closing JSONB,
  active_sale_id VARCHAR(128),
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (kiosk_id, umbrella_number)
);

CREATE INDEX IF NOT EXISTS idx_umbrellas_status ON umbrellas (kiosk_id, status);

-- 5. Tabela de Pedidos com Restrição de Idempotência
CREATE TABLE IF NOT EXISTS orders (
  id VARCHAR(64) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  umbrella_number INTEGER NOT NULL,
  menu_item_id VARCHAR(64) NOT NULL,
  name VARCHAR(128) NOT NULL,
  unit_price NUMERIC(12, 2) NOT NULL,
  quantity INTEGER NOT NULL,
  notes TEXT,
  ordered_by VARCHAR(128) NOT NULL,
  ordered_via VARCHAR(32) NOT NULL,
  status VARCHAR(64) NOT NULL DEFAULT 'Aguardando Aceite',
  estimated_minutes INTEGER NOT NULL,
  timestamp VARCHAR(32) NOT NULL,
  created_at BIGINT NOT NULL,
  delivered_at VARCHAR(32),
  verified_security_code VARCHAR(32),
  denied_reason TEXT,
  denied_at VARCHAR(32),
  client_request_id VARCHAR(128),
  CONSTRAINT uq_orders_kiosk_client_req UNIQUE (kiosk_id, client_request_id)
);

CREATE INDEX IF NOT EXISTS idx_orders_kiosk ON orders (kiosk_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_umbrella ON orders (kiosk_id, umbrella_number);

-- 6. Tabela de Fechamentos Diários Consolidados
CREATE TABLE IF NOT EXISTS daily_closings (
  id VARCHAR(64) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  date VARCHAR(16) NOT NULL,
  day_sales_subtotal NUMERIC(12, 2) NOT NULL,
  day_tips_collected NUMERIC(12, 2) NOT NULL,
  commission_percentage NUMERIC(5, 2) NOT NULL,
  commission_due NUMERIC(12, 2) NOT NULL,
  status VARCHAR(32) NOT NULL,
  closed_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_closings_kiosk_date ON daily_closings (kiosk_id, date);

-- 7. Tabela de Imagens de Produtos
CREATE TABLE IF NOT EXISTS product_images (
  id VARCHAR(64) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  mime_type VARCHAR(64) NOT NULL,
  data TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_product_images_kiosk ON product_images (kiosk_id);

-- 8. Tabela de Controle de Tentativas de PIN de Entrega
CREATE TABLE IF NOT EXISTS delivery_pin_attempts (
  kiosk_id VARCHAR(64) NOT NULL,
  umbrella_number INTEGER NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (kiosk_id, umbrella_number)
);

-- 9. Tabela de Contas de Operadores de Quiosque
CREATE TABLE IF NOT EXISTS operator_accounts (
  id VARCHAR(64) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  username VARCHAR(64) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role VARCHAR(32) NOT NULL,
  name VARCHAR(128) NOT NULL,
  active SMALLINT NOT NULL DEFAULT 1,
  failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until BIGINT NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  CONSTRAINT uq_operator_username UNIQUE (username)
);

CREATE INDEX IF NOT EXISTS idx_operators_username ON operator_accounts (LOWER(username));
CREATE INDEX IF NOT EXISTS idx_operators_kiosk ON operator_accounts (kiosk_id);
