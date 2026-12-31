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

CREATE TABLE IF NOT EXISTS public.kiosk_support_requests (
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

CREATE TABLE IF NOT EXISTS public.kiosk_support_request_events (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL
    REFERENCES public.kiosk_support_requests(id) ON DELETE CASCADE,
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
  ON public.kiosk_support_requests (kiosk_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kiosk_support_req_status_unread
  ON public.kiosk_support_requests (status, admin_unread, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kiosk_support_req_updated_at
  ON public.kiosk_support_requests (updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_kiosk_support_req_events_req
  ON public.kiosk_support_request_events (request_id, created_at ASC);

-- 5. Hardening de privilégios mínimos para o role de runtime `praiapay_app`
--    (Cloud SQL PostgreSQL 18: quando a migração é executada por um role migrador/admin
--    distinto de `praiapay_app`, o runtime não herda acesso automaticamente).
DO $$
DECLARE
  v_req_oid OID;
  v_evt_oid OID;
  v_req_owner_oid OID;
  v_evt_owner_oid OID;
  v_app_role_oid OID;
  v_public_has_privs BOOLEAN;
  v_req_privs_ok BOOLEAN;
  v_evt_privs_ok BOOLEAN;
BEGIN
  v_req_oid := pg_catalog.to_regclass('public.kiosk_support_requests');
  v_evt_oid := pg_catalog.to_regclass('public.kiosk_support_request_events');

  IF v_req_oid IS NULL OR v_evt_oid IS NULL THEN
    RAISE EXCEPTION 'Migração 020 incompleta: tabelas de solicitações dos quiosques ausentes.';
  END IF;

  SELECT relowner INTO v_req_owner_oid FROM pg_catalog.pg_class WHERE oid = v_req_oid;
  SELECT relowner INTO v_evt_owner_oid FROM pg_catalog.pg_class WHERE oid = v_evt_oid;

  -- Remove quaisquer privilégios concedidos a PUBLIC em kiosk_support_requests
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
    WHERE c.oid = v_req_oid AND acl.grantee = 0
  ) INTO v_public_has_privs;

  IF v_public_has_privs THEN
    REVOKE ALL ON TABLE public.kiosk_support_requests FROM PUBLIC;
  END IF;

  -- Remove quaisquer privilégios concedidos a PUBLIC em kiosk_support_request_events
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
    WHERE c.oid = v_evt_oid AND acl.grantee = 0
  ) INTO v_public_has_privs;

  IF v_public_has_privs THEN
    REVOKE ALL ON TABLE public.kiosk_support_request_events FROM PUBLIC;
  END IF;

  SELECT oid INTO v_app_role_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'praiapay_app';

  IF v_app_role_oid IS NULL THEN
    RETURN;
  END IF;

  IF v_req_owner_oid IS DISTINCT FROM v_app_role_oid THEN
    v_req_privs_ok := (
      pg_catalog.has_table_privilege('praiapay_app', v_req_oid, 'SELECT')
      AND pg_catalog.has_table_privilege('praiapay_app', v_req_oid, 'INSERT')
      AND pg_catalog.has_table_privilege('praiapay_app', v_req_oid, 'UPDATE')
      AND NOT pg_catalog.has_table_privilege('praiapay_app', v_req_oid, 'DELETE')
      AND NOT pg_catalog.has_table_privilege('praiapay_app', v_req_oid, 'TRUNCATE')
      AND NOT pg_catalog.has_table_privilege('praiapay_app', v_req_oid, 'REFERENCES')
      AND NOT pg_catalog.has_table_privilege('praiapay_app', v_req_oid, 'TRIGGER')
    );

    IF NOT v_req_privs_ok THEN
      REVOKE ALL ON TABLE public.kiosk_support_requests FROM praiapay_app;
      GRANT SELECT, INSERT, UPDATE ON TABLE public.kiosk_support_requests TO praiapay_app;

      IF NOT pg_catalog.has_table_privilege('praiapay_app', v_req_oid, 'SELECT')
         OR NOT pg_catalog.has_table_privilege('praiapay_app', v_req_oid, 'INSERT')
         OR NOT pg_catalog.has_table_privilege('praiapay_app', v_req_oid, 'UPDATE')
         OR pg_catalog.has_table_privilege('praiapay_app', v_req_oid, 'DELETE')
         OR pg_catalog.has_table_privilege('praiapay_app', v_req_oid, 'TRUNCATE')
         OR pg_catalog.has_table_privilege('praiapay_app', v_req_oid, 'REFERENCES')
         OR pg_catalog.has_table_privilege('praiapay_app', v_req_oid, 'TRIGGER')
      THEN
        RAISE EXCEPTION 'Falha ao validar privilégios mínimos de praiapay_app em public.kiosk_support_requests (esperado: SELECT, INSERT, UPDATE apenas).';
      END IF;
    END IF;
  END IF;

  IF v_evt_owner_oid IS DISTINCT FROM v_app_role_oid THEN
    v_evt_privs_ok := (
      pg_catalog.has_table_privilege('praiapay_app', v_evt_oid, 'SELECT')
      AND pg_catalog.has_table_privilege('praiapay_app', v_evt_oid, 'INSERT')
      AND NOT pg_catalog.has_table_privilege('praiapay_app', v_evt_oid, 'UPDATE')
      AND NOT pg_catalog.has_table_privilege('praiapay_app', v_evt_oid, 'DELETE')
      AND NOT pg_catalog.has_table_privilege('praiapay_app', v_evt_oid, 'TRUNCATE')
      AND NOT pg_catalog.has_table_privilege('praiapay_app', v_evt_oid, 'REFERENCES')
      AND NOT pg_catalog.has_table_privilege('praiapay_app', v_evt_oid, 'TRIGGER')
    );

    IF NOT v_evt_privs_ok THEN
      REVOKE ALL ON TABLE public.kiosk_support_request_events FROM praiapay_app;
      GRANT SELECT, INSERT ON TABLE public.kiosk_support_request_events TO praiapay_app;

      IF NOT pg_catalog.has_table_privilege('praiapay_app', v_evt_oid, 'SELECT')
         OR NOT pg_catalog.has_table_privilege('praiapay_app', v_evt_oid, 'INSERT')
         OR pg_catalog.has_table_privilege('praiapay_app', v_evt_oid, 'UPDATE')
         OR pg_catalog.has_table_privilege('praiapay_app', v_evt_oid, 'DELETE')
         OR pg_catalog.has_table_privilege('praiapay_app', v_evt_oid, 'TRUNCATE')
         OR pg_catalog.has_table_privilege('praiapay_app', v_evt_oid, 'REFERENCES')
         OR pg_catalog.has_table_privilege('praiapay_app', v_evt_oid, 'TRIGGER')
      THEN
        RAISE EXCEPTION 'Falha ao validar privilégios mínimos de praiapay_app em public.kiosk_support_request_events (esperado: SELECT, INSERT apenas — append-only).';
      END IF;
    END IF;
  END IF;
END $$;
