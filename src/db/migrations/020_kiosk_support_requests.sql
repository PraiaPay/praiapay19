-- ==============================================================================
-- PRAIAPAY — MIGRAÇÃO 020: SOLICITAÇÕES DOS QUIOSQUES (FALE CONOSCO E ALTERAÇÕES)
-- ==============================================================================
-- 1. Cria tabela `kiosk_support_requests` para registrar solicitações do "Fale Conosco"
--    e pedidos de alteração cadastral enviados pelo proprietário do quiosque.
-- 2. Cria tabela `kiosk_support_request_events` com histórico append-only de status,
--    respostas administrativas e aprovações explícitas do superadmin.
-- 3. Não cria FK direta para `public.kiosks` para manter compatibilidade segura no
--    Cloud SQL PostgreSQL 18 sem exigir privilégios extras de REFERENCES sobre tabelas
--    pertencentes a outro role. A integridade de `kiosk_id` é validada transacionalmente
--    no backend.
-- 4. Migração 100% idempotente e não-destrutiva.
--    IMPORTANTE: NÃO executada automaticamente em produção por este commit.

CREATE TABLE IF NOT EXISTS kiosk_support_requests (
  id TEXT PRIMARY KEY,
  protocol TEXT NOT NULL UNIQUE,
  kiosk_id TEXT NOT NULL,
  kiosk_name TEXT NOT NULL,
  kiosk_code TEXT,
  owner_operator_id TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  request_type TEXT NOT NULL DEFAULT 'geral'
    CHECK (request_type IN ('geral', 'alteracao_cadastro')),
  subject TEXT NOT NULL,
  description TEXT NOT NULL,
  proposed_changes_json TEXT,
  previous_snapshot_json TEXT,
  status TEXT NOT NULL DEFAULT 'pendente'
    CHECK (status IN ('pendente', 'em_analise', 'respondida', 'concluida', 'recusada')),
  rejection_reason TEXT,
  admin_unread INTEGER NOT NULL DEFAULT 1,
  owner_unread INTEGER NOT NULL DEFAULT 0,
  last_response_text TEXT,
  last_response_at BIGINT,
  last_response_by_name TEXT,
  approved_by_admin_id TEXT,
  approved_by_admin_name TEXT,
  approved_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS kiosk_support_request_events (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL
    REFERENCES kiosk_support_requests(id) ON DELETE CASCADE,
  actor_type TEXT NOT NULL
    CHECK (actor_type IN ('proprietario', 'superadmin')),
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  event_type TEXT NOT NULL
    CHECK (event_type IN ('criada', 'em_analise', 'resposta', 'concluida', 'recusada', 'alteracao_aprovada')),
  message TEXT,
  metadata_json TEXT,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_kiosk_support_req_kiosk_created
  ON kiosk_support_requests (kiosk_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kiosk_support_req_status_unread
  ON kiosk_support_requests (status, admin_unread, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kiosk_support_req_updated_at
  ON kiosk_support_requests (updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_kiosk_support_req_events_req
  ON kiosk_support_request_events (request_id, created_at ASC);
