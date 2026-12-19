-- ==============================================================================
-- PRAIAPAY — MIGRAÇÃO 009: PARIDADE COMPLETA DE TABELAS E COLUNAS OPERACIONAIS
-- ==============================================================================
-- Garante paridade integral entre SqliteOperationsStorage e PostgresOperationsStorage:
-- 1. Estende tabelas existentes (`kiosks`, `orders`, `daily_closings`, `umbrellas`) com
--    colunas de ciclo de vida, suspensão, autoria de pedidos, PIN de entrega e conciliação.
-- 2. Cria as 14 tabelas operacionais, administrativas e de auditoria ausentes das
--    migrações anteriores (`001`–`008`), com chaves estrangeiras e índices compostos.
-- 3. 100% idempotente e não-destrutiva para bancos novos ou pré-existentes.

-- ------------------------------------------------------------------------------
-- 1. EXTENSÃO DE TABELAS EXISTENTES
-- ------------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'kiosks') THEN
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS notification_target VARCHAR(32) NOT NULL DEFAULT 'todos';
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS status VARCHAR(32) NOT NULL DEFAULT 'ativo';
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS suspension_reason TEXT;
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS suspended_at BIGINT;
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS suspended_by_admin_id VARCHAR(64);
    ALTER TABLE kiosks ADD COLUMN IF NOT EXISTS deleted_at BIGINT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_kiosks_status_deleted ON kiosks (deleted_at, status);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'orders') THEN
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS responsible_attendant_id VARCHAR(64);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS responsible_attendant_name VARCHAR(128);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS placed_by_operator_id VARCHAR(64);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS placed_by_operator_name VARCHAR(128);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS origin_device_id VARCHAR(128);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS accepted_by_attendant_id VARCHAR(64);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS accepted_by_attendant_name VARCHAR(128);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS ready_by_attendant_id VARCHAR(64);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS ready_by_attendant_name VARCHAR(128);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_by_attendant_id VARCHAR(64);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_by_attendant_name VARCHAR(128);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_by_device_id VARCHAR(128);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_pin_hash TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_pin_code VARCHAR(16);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS failed_delivery_pin_attempts INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_pin_locked_until BIGINT NOT NULL DEFAULT 0;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS active_sale_id VARCHAR(128);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS updated_at BIGINT;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'daily_closings') THEN
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS closed_by_attendant_id VARCHAR(64);
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS closed_by_attendant_name VARCHAR(128);
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS closed_by_device_id VARCHAR(128);
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS umbrella_number INTEGER;
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS pos_amount_received NUMERIC(12, 2);
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS pos_difference NUMERIC(12, 2);
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS security_card_charged SMALLINT NOT NULL DEFAULT 0;
    ALTER TABLE daily_closings ADD COLUMN IF NOT EXISTS security_card_charge_reason TEXT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_umbrellas_registered_device
  ON umbrellas (registered_device_id)
  WHERE registered_device_id IS NOT NULL;

-- ------------------------------------------------------------------------------
-- 2. AS 14 TABELAS AUSENTES DAS MIGRAÇÕES ANTERIORES
-- ------------------------------------------------------------------------------

-- 2.1. Extratos Imutáveis de Comandas Encerradas e Pagas (Somente Leitura)
CREATE TABLE IF NOT EXISTS closed_comanda_receipts (
  id VARCHAR(64) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  umbrella_number INTEGER NOT NULL,
  customer_name VARCHAR(128),
  customer_phone VARCHAR(32),
  phone_hash VARCHAR(128),
  registered_device_id VARCHAR(128),
  comanda_token VARCHAR(255),
  subtotal NUMERIC(12, 2) NOT NULL,
  tip_included SMALLINT NOT NULL DEFAULT 1,
  tip_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  total_amount NUMERIC(12, 2) NOT NULL,
  people_count INTEGER NOT NULL DEFAULT 1,
  amount_per_person NUMERIC(12, 2) NOT NULL,
  payment_method VARCHAR(32) NOT NULL,
  pos_amount_received NUMERIC(12, 2),
  pos_difference NUMERIC(12, 2),
  closed_by_attendant_id VARCHAR(64),
  closed_by_attendant_name VARCHAR(128),
  closed_by_device_id VARCHAR(128),
  finalized_at BIGINT NOT NULL,
  items_json TEXT NOT NULL,
  bill_closing_json TEXT,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_closed_receipts_umbrella
  ON closed_comanda_receipts (kiosk_id, umbrella_number, finalized_at DESC);
CREATE INDEX IF NOT EXISTS idx_closed_receipts_phone
  ON closed_comanda_receipts (kiosk_id, phone_hash);
CREATE INDEX IF NOT EXISTS idx_closed_receipts_token
  ON closed_comanda_receipts (comanda_token);

-- 2.2. Registros Históricos de Comandas Encerradas Sem Consumo
CREATE TABLE IF NOT EXISTS zero_consumption_closings (
  id VARCHAR(64) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  umbrella_number INTEGER NOT NULL,
  active_sale_id VARCHAR(128),
  customer_name VARCHAR(128),
  customer_phone VARCHAR(32),
  phone_hash VARCHAR(128),
  registered_device_id VARCHAR(128),
  opened_at BIGINT NOT NULL,
  closed_at BIGINT NOT NULL,
  confirmed_by_attendant_id VARCHAR(64) NOT NULL,
  confirmed_by_attendant_name VARCHAR(128) NOT NULL,
  confirmed_by_device_id VARCHAR(128),
  closure_reason TEXT NOT NULL DEFAULT 'Encerrada sem consumo',
  total_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.0,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_zero_closings_kiosk
  ON zero_consumption_closings (kiosk_id, umbrella_number, closed_at DESC);
CREATE INDEX IF NOT EXISTS idx_zero_closings_phone
  ON zero_consumption_closings (kiosk_id, phone_hash);

-- 2.3. Membros Atendentes e Gestores do Quiosque
CREATE TABLE IF NOT EXISTS attendant_members (
  id VARCHAR(64) NOT NULL,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  name VARCHAR(128) NOT NULL,
  pin_hash VARCHAR(255) NOT NULL,
  role VARCHAR(32) NOT NULL DEFAULT 'atendente',
  status VARCHAR(32) NOT NULL DEFAULT 'ativo',
  failed_pin_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until BIGINT NOT NULL DEFAULT 0,
  must_change_pin SMALLINT NOT NULL DEFAULT 0,
  current_device_id VARCHAR(128),
  last_login_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (kiosk_id, id)
);

CREATE INDEX IF NOT EXISTS idx_attendants_kiosk ON attendant_members (kiosk_id);

-- 2.4. Sessões de Dispositivos de Atendentes (Celulares Compartilhados)
CREATE TABLE IF NOT EXISTS attendant_device_sessions (
  session_id VARCHAR(128) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL,
  attendant_id VARCHAR(64) NOT NULL,
  device_id VARCHAR(128) NOT NULL,
  created_at BIGINT NOT NULL,
  last_active_at BIGINT NOT NULL,
  revoked SMALLINT NOT NULL DEFAULT 0,
  revoked_at BIGINT,
  CONSTRAINT fk_device_session_attendant
    FOREIGN KEY (kiosk_id, attendant_id) REFERENCES attendant_members(kiosk_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_device_sessions_device
  ON attendant_device_sessions (kiosk_id, device_id);
CREATE INDEX IF NOT EXISTS idx_device_sessions_attendant
  ON attendant_device_sessions (kiosk_id, attendant_id);

-- 2.5. Controle de Throttling de PIN por Dispositivo/IP
CREATE TABLE IF NOT EXISTS device_pin_throttling (
  composite_key VARCHAR(255) PRIMARY KEY,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until BIGINT NOT NULL DEFAULT 0,
  last_attempt_at BIGINT NOT NULL
);

-- 2.6. Controle Persistente de Bloqueio de PIN do Gerente (5 minutos)
CREATE TABLE IF NOT EXISTS manager_auth_lockout (
  kiosk_id VARCHAR(64) PRIMARY KEY REFERENCES kiosks(id) ON DELETE CASCADE,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until BIGINT NOT NULL DEFAULT 0,
  last_attempt_at BIGINT NOT NULL DEFAULT 0
);

-- 2.7. Atribuições Oficiais de Guarda-Sóis por Atendente
CREATE TABLE IF NOT EXISTS umbrella_assignments (
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  umbrella_number INTEGER NOT NULL,
  attendant_id VARCHAR(64),
  assigned_device_id VARCHAR(128),
  assigned_by_operator_id VARCHAR(64),
  assigned_at BIGINT,
  transfer_status VARCHAR(32) NOT NULL DEFAULT 'nenhum',
  pending_target_attendant_id VARCHAR(64),
  pending_requested_by VARCHAR(128),
  pending_requested_at BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (kiosk_id, umbrella_number)
);

CREATE INDEX IF NOT EXISTS idx_umbrella_assignments_attendant
  ON umbrella_assignments (kiosk_id, attendant_id);

-- 2.8. Histórico Imutável (Append-Only) de Atribuições e Transferências de Guarda-Sóis
CREATE TABLE IF NOT EXISTS umbrella_assignment_history (
  id VARCHAR(64) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  umbrella_number INTEGER NOT NULL,
  previous_attendant_id VARCHAR(64),
  previous_attendant_name VARCHAR(128),
  new_attendant_id VARCHAR(64),
  new_attendant_name VARCHAR(128),
  requested_by VARCHAR(128) NOT NULL,
  confirmed_by VARCHAR(128),
  action_type VARCHAR(64) NOT NULL,
  justification TEXT,
  timestamp BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_umbrella_history
  ON umbrella_assignment_history (kiosk_id, umbrella_number, timestamp DESC);

-- 2.9. Auditoria Imutável de Eventos Operacionais de Atendentes
CREATE TABLE IF NOT EXISTS attendant_audit_log (
  id VARCHAR(64) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  attendant_id VARCHAR(64),
  operator_id VARCHAR(64),
  action VARCHAR(128) NOT NULL,
  device_id VARCHAR(128),
  ip_address VARCHAR(64),
  details TEXT,
  timestamp BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attendant_audit
  ON attendant_audit_log (kiosk_id, timestamp DESC);

-- 2.10. Dispositivos Celulares Autorizados do Quiosque
CREATE TABLE IF NOT EXISTS kiosk_authorized_devices (
  id VARCHAR(64) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  device_id VARCHAR(128) NOT NULL,
  device_label VARCHAR(128) NOT NULL,
  attendant_id VARCHAR(64),
  attendant_name VARCHAR(128) NOT NULL,
  is_manager_device BOOLEAN NOT NULL DEFAULT false,
  status VARCHAR(32) NOT NULL DEFAULT 'ativo',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  last_used_at BIGINT,
  created_by_operator_id VARCHAR(64) NOT NULL,
  CONSTRAINT uq_kiosk_authorized_device UNIQUE (kiosk_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_kiosk_devices_kiosk
  ON kiosk_authorized_devices (kiosk_id, status);
CREATE INDEX IF NOT EXISTS idx_kiosk_devices_device
  ON kiosk_authorized_devices (device_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_kiosk_manager_device
  ON kiosk_authorized_devices (kiosk_id)
  WHERE is_manager_device = true AND status = 'ativo';

-- 2.11. Tickets Temporários de Pareamento de Dispositivos (Uso Único)
CREATE TABLE IF NOT EXISTS device_pairing_tickets (
  ticket_code VARCHAR(64) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  attendant_id VARCHAR(64),
  attendant_name VARCHAR(128),
  is_manager_device BOOLEAN NOT NULL DEFAULT false,
  device_label VARCHAR(128),
  expires_at BIGINT NOT NULL,
  used_at BIGINT,
  used_by_device_id VARCHAR(128),
  created_at BIGINT NOT NULL,
  created_by_operator_id VARCHAR(64) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pairing_tickets_kiosk
  ON device_pairing_tickets (kiosk_id, expires_at);

-- 2.12. Tickets Temporários de Ação Administrativa (Sem tráfego repetido de PIN)
CREATE TABLE IF NOT EXISTS admin_action_tickets (
  ticket_id VARCHAR(128) PRIMARY KEY,
  kiosk_id VARCHAR(64) NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  operator_id VARCHAR(64) NOT NULL,
  action VARCHAR(64) NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at BIGINT,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_tickets_kiosk
  ON admin_action_tickets (kiosk_id, action, expires_at);

-- 2.13. Solicitações de Cadastro e Onboarding de Quiosques
CREATE TABLE IF NOT EXISTS kiosk_onboarding_requests (
  id VARCHAR(64) PRIMARY KEY,
  protocol VARCHAR(64),
  origin VARCHAR(32) NOT NULL DEFAULT 'pre_cadastro',
  kiosk_name VARCHAR(128) NOT NULL,
  legal_name VARCHAR(255),
  document_type VARCHAR(16),
  document_number VARCHAR(32),
  beach VARCHAR(128) NOT NULL,
  cep VARCHAR(16),
  street VARCHAR(255),
  number VARCHAR(32),
  neighborhood VARCHAR(128),
  complement VARCHAR(128),
  reference_point VARCHAR(255),
  city VARCHAR(64) NOT NULL,
  state VARCHAR(16) NOT NULL,
  region VARCHAR(64) NOT NULL,
  phone VARCHAR(32) NOT NULL,
  whatsapp VARCHAR(32),
  email VARCHAR(128) NOT NULL,
  manager_name VARCHAR(128) NOT NULL,
  requested_umbrellas INTEGER NOT NULL DEFAULT 20,
  phone_verified SMALLINT NOT NULL DEFAULT 0,
  email_verified SMALLINT NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'em_analise',
  reviewer_admin_id VARCHAR(64),
  reviewer_notes TEXT,
  rejection_reason TEXT,
  internal_notes TEXT,
  documents TEXT,
  approved_kiosk_id VARCHAR(64),
  reviewed_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_onboarding_status
  ON kiosk_onboarding_requests (status);
CREATE INDEX IF NOT EXISTS idx_onboarding_email
  ON kiosk_onboarding_requests (email);
CREATE INDEX IF NOT EXISTS idx_onboarding_document
  ON kiosk_onboarding_requests (document_number);
CREATE INDEX IF NOT EXISTS idx_onboarding_protocol
  ON kiosk_onboarding_requests (protocol);

-- 2.14. Rate Limiting Persistente de Pré-Cadastro por IP
CREATE TABLE IF NOT EXISTS pre_register_rate_limits (
  ip VARCHAR(128) NOT NULL,
  requested_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_prereg_rate_ip
  ON pre_register_rate_limits (ip, requested_at);
