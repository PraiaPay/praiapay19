-- ==============================================================================
-- PRAIAPAY — RUNBOOK DBA (ETAPA 1B DE 3): PREPARAÇÃO PARA MIGRATION 019
--            CLOUD SQL POSTGRESQL 18 (OPÇÃO A — MÍNIMO PRIVILÉGIO)
-- ==============================================================================
-- ATENÇÃO:
-- - NÃO está em `src/db/migrations/` (não é executado automaticamente pelo CLI).
-- - NÃO executar em produção sem autorização explícita e validação prévia em clone/staging.
-- - Executar conectado em `praiapay_production` como `postgres` (`cloudsqlsuperuser`,
--   membro de `pg_database_owner` com `CREATEROLE` e `has_database_privilege(..., 'CREATE') = true`).
--
-- PROTOCOLO DE PRIVILÉGIO TEMPORÁRIO PARA FKs (Cloud SQL PostgreSQL 18):
--   No Cloud SQL real, `public.kiosks` e `public.closed_comanda_receipts` pertencem a
--   `praiapay_app`, e `postgres` NÃO possui `REFERENCES` direto sobre nenhuma delas.
--   - `public.closed_comanda_receipts` NÃO exige nenhum privilégio para `postgres`:
--     ela é referenciada apenas na migration 019 (Seção 1.2) pelo migrador IAM enquanto
--     herda temporariamente `praiapay_app` (owner de ambas as tabelas).
--   - `public.kiosks(id)` é referenciada pelas FKs `ON DELETE RESTRICT` das duas tabelas
--     pré-criadas abaixo (`kiosk_payment_modality_rates` e `financial_rate_change_history`).
--   - Sequência exata e mínima (ZERO `SUPERUSER`, ZERO `CREATEROLE`, ZERO `ADMIN OPTION`,
--     ZERO `WITH GRANT OPTION`, ZERO `SELECT`/`INSERT`/`UPDATE`/`DELETE` em `kiosks`):
--       * ETAPA 1A (conectado como `praiapay_app`, owner de `public.kiosks`):
--           GRANT REFERENCES (id) ON TABLE public.kiosks TO postgres;
--       * ETAPA 1B (conectado como `postgres` — ESTE RUNBOOK):
--           Cria objetos, FKs, função canônica, triggers, transfere ownership de auditoria
--           para `praiapay_audit_owner` e concede temporários ao migrador IAM.
--       * ETAPA 1C (conectado como `praiapay_app`, IMEDIATAMENTE após o COMMIT da 1B,
--         ANTES mesmo de iniciar a Etapa 2):
--           REVOKE REFERENCES (id) ON TABLE public.kiosks FROM postgres;
--     (Duração do `REFERENCES (id)`: apenas a transação da Etapa 1B. Nem `postgres`, nem
--      `praiapay_audit_owner`, nem o migrador IAM retêm `REFERENCES` após a Etapa 1C.
--      Em reexecuções idempotentes após as tabelas já existirem, `REFERENCES (id)` NÃO é exigido.)
--
-- - Objetivo da Etapa 1B:
--   1. Criar `praiapay_audit_owner` (`NOLOGIN`) com `USAGE` em `public` (sem `CREATE` após COMMIT).
--   2. Pré-criar `public.kiosk_payment_modality_rates` com privilégios mínimos para `praiapay_app`.
--   3. Pré-criar `public.financial_rate_change_history`, a função canônica
--      `public.prevent_financial_rate_history_mutation()` e os 2 triggers de imutabilidade,
--      já pertencentes a `praiapay_audit_owner`, com revogação de `CREATE` DENTRO DA MESMA TRANSAÇÃO.
--   4. Conceder ao migrador IAM (`praiapay-migrator@gen-lang-client-0181329874.iam`) APENAS
--      privilégios TEMPORÁRIOS para a 1ª execução da 019 (revogados na Etapa 3):
--      - membership `INHERIT TRUE, SET FALSE` em `praiapay_app` (para alterar
--        `comanda_payment_entries` e ler/gravar `schema_migrations` sem transferir ownership);
--      - `CREATE` simples em `public` (SEM `WITH GRANT OPTION`), estritamente exigido pelo
--        PostgreSQL 18 (`aclchk.c`) para criar os 3 índices da Seção 1.7 em
--        `comanda_payment_entries` (incluindo `idx_comanda_payment_entries_kiosk_status_created`,
--        cuja coluna `payment_status` é criada apenas pela própria migration 019).
--      ZERO `CREATE WITH GRANT OPTION`, ZERO `CREATEROLE`/`CREATEDB`/`SUPERUSER`,
--      ZERO `ADMIN OPTION` em `praiapay_audit_owner`.
--      (Em reexecuções idempotentes após a 1ª aplicação, ZERO `CREATE` é necessário.)
--   5. NÃO altera privilégios globais de `PUBLIC` no schema `public`.
-- ==============================================================================

BEGIN;

-- 1. Verificação prévia obrigatória (interrompe se pré-condições de segurança falharem)
DO $$
BEGIN
  IF current_user = 'praiapay_app' OR session_user = 'praiapay_app' THEN
    RAISE EXCEPTION 'Runbook DBA não pode ser executado por praiapay_app.';
  END IF;

  IF NOT pg_catalog.pg_has_role(current_user, 'pg_database_owner', 'MEMBER') THEN
    RAISE EXCEPTION
      'Executor (%) não é membro de pg_database_owner no banco atual (%).',
      current_user, current_database();
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'praiapay_app') THEN
    RAISE EXCEPTION 'Role praiapay_app não encontrada.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'praiapay-migrator@gen-lang-client-0181329874.iam') THEN
    RAISE EXCEPTION 'Role IAM praiapay-migrator@gen-lang-client-0181329874.iam não encontrada.';
  END IF;

  IF pg_catalog.to_regclass('public.kiosks') IS NULL THEN
    RAISE EXCEPTION 'Tabela-base obrigatória public.kiosks não encontrada.';
  END IF;

  -- Somente exige REFERENCES (id) temporário se alguma das 2 tabelas com FK ainda não existir.
  IF (
    pg_catalog.to_regclass('public.kiosk_payment_modality_rates') IS NULL
    OR pg_catalog.to_regclass('public.financial_rate_change_history') IS NULL
  ) AND NOT pg_catalog.has_column_privilege(current_user, 'public.kiosks', 'id', 'REFERENCES') THEN
    RAISE EXCEPTION
      'Executor (%) não possui privilégio REFERENCES em public.kiosks(id). Execute a Etapa 1A como praiapay_app: GRANT REFERENCES (id) ON TABLE public.kiosks TO %I; execute este runbook e revogue IMEDIATAMENTE (Etapa 1C) como praiapay_app: REVOKE REFERENCES (id) ON TABLE public.kiosks FROM %I;',
      current_user, current_user, current_user;
  END IF;
END $$;

-- 2. Criação idempotente e validação da role proprietária NOLOGIN
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'praiapay_audit_owner') THEN
    CREATE ROLE praiapay_audit_owner
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = 'praiapay_audit_owner'
      AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'Violação de segurança: praiapay_audit_owner possui atributo privilegiado indevido.';
  END IF;

  IF pg_catalog.pg_has_role('praiapay_app', 'praiapay_audit_owner', 'MEMBER') THEN
    RAISE EXCEPTION 'Violação de segurança: praiapay_app não pode ser membro de praiapay_audit_owner.';
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO praiapay_audit_owner;

-- 3. Pré-criação de `public.kiosk_payment_modality_rates` (runtime: SELECT, INSERT, UPDATE apenas)
DO $$
BEGIN
  IF pg_catalog.to_regclass('public.kiosk_payment_modality_rates') IS NULL THEN
    CREATE TABLE public.kiosk_payment_modality_rates (
      kiosk_id VARCHAR(64) NOT NULL,
      modality VARCHAR(24) NOT NULL,
      fee_percentage NUMERIC(5, 2) NOT NULL DEFAULT 0,
      updated_by_operator_id VARCHAR(64),
      updated_by_name VARCHAR(160),
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      PRIMARY KEY (kiosk_id, modality),
      CONSTRAINT fk_kiosk_payment_modality_rates_kiosk_restrict
        FOREIGN KEY (kiosk_id) REFERENCES public.kiosks(id) ON DELETE RESTRICT,
      CONSTRAINT chk_kiosk_payment_rate_modality
        CHECK (modality IN ('credito', 'debito', 'pix', 'dinheiro')),
      CONSTRAINT chk_kiosk_payment_rate_pct
        CHECK (fee_percentage >= 0 AND fee_percentage <= 100),
      CONSTRAINT chk_kiosk_payment_rate_timestamps
        CHECK (created_at > 0 AND updated_at >= created_at)
    );
  END IF;

  REVOKE ALL ON TABLE public.kiosk_payment_modality_rates FROM PUBLIC;
  REVOKE ALL ON TABLE public.kiosk_payment_modality_rates FROM praiapay_app;
  GRANT SELECT, INSERT, UPDATE ON TABLE public.kiosk_payment_modality_rates TO praiapay_app;
END $$;

-- 4. Pré-criação de `public.financial_rate_change_history`, função canônica e triggers
--    (concede CREATE temporário a praiapay_audit_owner e revoga NA MESMA TRANSAÇÃO)
DO $$
DECLARE
  v_had_set BOOLEAN := false;
  v_had_inherit BOOLEAN := false;
  v_had_self_grant BOOLEAN := false;
  v_granted_temp_membership BOOLEAN := false;
  v_granted_temp_create BOOLEAN := false;
  v_audit_oid OID;
  v_me_oid OID;
  v_fn_body TEXT := $body$
DECLARE
  v_allow_maintenance TEXT;
  v_is_authorized_admin BOOLEAN;
BEGIN
  v_allow_maintenance := pg_catalog.current_setting('praiapay.allow_audit_maintenance', true);

  SELECT (
    current_user <> 'praiapay_app'
    AND session_user <> 'praiapay_app'
    AND COALESCE(ra.rolcanlogin, false) = false
    AND (
      (COALESCE(rc.rolsuper, false) AND COALESCE(rs.rolsuper, false))
      OR (
        pg_catalog.pg_has_role(current_user, 'praiapay_audit_owner', 'USAGE')
        AND pg_catalog.pg_has_role(session_user, 'praiapay_audit_owner', 'MEMBER')
      )
    )
  )
    INTO v_is_authorized_admin
  FROM pg_catalog.pg_roles rc
  JOIN pg_catalog.pg_roles rs
    ON rs.rolname = session_user
  JOIN pg_catalog.pg_roles ra
    ON ra.rolname = 'praiapay_audit_owner'
  WHERE rc.rolname = current_user;

  IF COALESCE(v_allow_maintenance, '') = 'on' AND COALESCE(v_is_authorized_admin, false) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION
    'Operação % bloqueada: public.financial_rate_change_history é um registro de auditoria financeira imutável. Alterações administrativas exigem manutenção controlada pela role proprietária NOLOGIN.',
    TG_OP
    USING ERRCODE = '55000';
END;
$body$;
BEGIN
  SELECT oid INTO v_audit_oid FROM pg_catalog.pg_roles WHERE rolname = 'praiapay_audit_owner';
  SELECT oid INTO v_me_oid FROM pg_catalog.pg_roles WHERE rolname = current_user;

  IF pg_catalog.to_regclass('public.financial_rate_change_history') IS NULL THEN
    CREATE TABLE public.financial_rate_change_history (
      id VARCHAR(64) PRIMARY KEY,
      kiosk_id VARCHAR(64) NOT NULL,
      modality VARCHAR(24) NOT NULL,
      previous_fee_percentage NUMERIC(5, 2) NOT NULL,
      new_fee_percentage NUMERIC(5, 2) NOT NULL,
      changed_by_operator_id VARCHAR(64),
      changed_by_name VARCHAR(160),
      created_at BIGINT NOT NULL,
      CONSTRAINT fk_financial_rate_hist_kiosk_restrict
        FOREIGN KEY (kiosk_id) REFERENCES public.kiosks(id) ON DELETE RESTRICT,
      CONSTRAINT chk_financial_rate_hist_id_nonempty
        CHECK (char_length(btrim(id)) > 0),
      CONSTRAINT chk_financial_rate_hist_modality
        CHECK (modality IN ('credito', 'debito', 'pix', 'dinheiro')),
      CONSTRAINT chk_financial_rate_hist_pct
        CHECK (
          previous_fee_percentage >= 0 AND previous_fee_percentage <= 100
          AND new_fee_percentage >= 0 AND new_fee_percentage <= 100
        ),
      CONSTRAINT chk_financial_rate_hist_created_pos
        CHECK (created_at > 0)
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'idx_financial_rate_change_history_kiosk_created'
      AND c.relkind = 'i'
  ) THEN
    CREATE INDEX idx_financial_rate_change_history_kiosk_created
      ON public.financial_rate_change_history (kiosk_id, created_at DESC);
  END IF;

  v_had_set := pg_catalog.pg_has_role(current_user, 'praiapay_audit_owner', 'SET');
  v_had_inherit := pg_catalog.pg_has_role(current_user, 'praiapay_audit_owner', 'USAGE');

  IF NOT v_had_set OR NOT v_had_inherit THEN
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_auth_members am
      WHERE am.roleid = v_audit_oid
        AND am.member = v_me_oid
        AND am.grantor = v_me_oid
    ) INTO v_had_self_grant;

    EXECUTE format('GRANT praiapay_audit_owner TO %I WITH INHERIT TRUE, SET TRUE', current_user);
    v_granted_temp_membership := true;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'prevent_financial_rate_history_mutation'
      AND p.pronargs = 0
  ) THEN
    EXECUTE format(
      'CREATE FUNCTION public.prevent_financial_rate_history_mutation() RETURNS TRIGGER LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public AS %L',
      v_fn_body
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgname = 'trg_financial_rate_history_immutable'
      AND t.tgrelid = 'public.financial_rate_change_history'::regclass
      AND NOT t.tgisinternal
  ) THEN
    CREATE TRIGGER trg_financial_rate_history_immutable
      BEFORE UPDATE OR DELETE ON public.financial_rate_change_history
      FOR EACH ROW
      EXECUTE FUNCTION public.prevent_financial_rate_history_mutation();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgname = 'trg_financial_rate_history_no_truncate'
      AND t.tgrelid = 'public.financial_rate_change_history'::regclass
      AND NOT t.tgisinternal
  ) THEN
    CREATE TRIGGER trg_financial_rate_history_no_truncate
      BEFORE TRUNCATE ON public.financial_rate_change_history
      FOR EACH STATEMENT
      EXECUTE FUNCTION public.prevent_financial_rate_history_mutation();
  END IF;

  -- Permissões mínimas em tabela e função de auditoria
  REVOKE ALL ON TABLE public.financial_rate_change_history FROM PUBLIC;
  REVOKE ALL ON FUNCTION public.prevent_financial_rate_history_mutation() FROM PUBLIC;
  REVOKE ALL ON TABLE public.financial_rate_change_history FROM praiapay_app;
  GRANT SELECT, INSERT ON TABLE public.financial_rate_change_history TO praiapay_app;
  REVOKE EXECUTE ON FUNCTION public.prevent_financial_rate_history_mutation() FROM praiapay_app;

  -- Transfere ownership com CREATE temporário e revoga imediatamente antes do COMMIT
  IF (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = 'public.financial_rate_change_history'::regclass) IS DISTINCT FROM v_audit_oid
     OR (SELECT p.proowner FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'prevent_financial_rate_history_mutation' AND p.pronargs = 0) IS DISTINCT FROM v_audit_oid
  THEN
    IF NOT pg_catalog.has_schema_privilege('praiapay_audit_owner', 'public', 'CREATE') THEN
      GRANT CREATE ON SCHEMA public TO praiapay_audit_owner;
      v_granted_temp_create := true;
    END IF;

    ALTER TABLE public.financial_rate_change_history OWNER TO praiapay_audit_owner;
    ALTER FUNCTION public.prevent_financial_rate_history_mutation() OWNER TO praiapay_audit_owner;

    IF v_granted_temp_create THEN
      REVOKE CREATE ON SCHEMA public FROM praiapay_audit_owner;
      v_granted_temp_create := false;
    END IF;
  END IF;

  -- Garante que ZERO CREATE direto permanece em praiapay_audit_owner
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_namespace n
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) acl
    WHERE n.nspname = 'public'
      AND acl.grantee = v_audit_oid
      AND acl.privilege_type = 'CREATE'
  ) THEN
    RAISE EXCEPTION 'Falha de segurança: praiapay_audit_owner ainda possui privilégio direto CREATE em public.';
  END IF;

  -- Garante que praiapay_audit_owner não possui REFERENCES em tabelas operacionais
  IF pg_catalog.has_any_column_privilege('praiapay_audit_owner', 'public.kiosks', 'REFERENCES')
     OR (pg_catalog.to_regclass('public.closed_comanda_receipts') IS NOT NULL
         AND pg_catalog.has_any_column_privilege('praiapay_audit_owner', 'public.closed_comanda_receipts', 'REFERENCES'))
  THEN
    RAISE EXCEPTION 'Falha de segurança: praiapay_audit_owner não deve possuir privilégio REFERENCES em public.kiosks ou public.closed_comanda_receipts.';
  END IF;

  -- Revoga INHERIT/SET temporários do DBA sem deixar autogrant residual
  IF v_granted_temp_membership THEN
    IF NOT v_had_inherit AND NOT v_had_set AND NOT v_had_self_grant THEN
      EXECUTE format('REVOKE praiapay_audit_owner FROM %I', current_user);
    ELSE
      IF NOT v_had_inherit THEN
        EXECUTE format('REVOKE INHERIT OPTION FOR praiapay_audit_owner FROM %I', current_user);
      END IF;
      IF NOT v_had_set THEN
        EXECUTE format('REVOKE SET OPTION FOR praiapay_audit_owner FROM %I', current_user);
      END IF;
    END IF;
  END IF;
END $$;

-- 5. Privilégios TEMPORÁRIOS mínimos para o migrador IAM durante a janela da 1ª execução da 019:
--    (ZERO `CREATE WITH GRANT OPTION`, ZERO `CREATEROLE`/`CREATEDB`/`SUPERUSER`,
--     ZERO `ADMIN OPTION` necessário em `praiapay_audit_owner`, ZERO transferência de ownership.
--     Revogados imediatamente após a migration por `019_dba_cleanup_cloudsql_pg18.sql`.)
--    NOTA TÉCNICA (PostgreSQL 18, `aclchk.c`): `CREATE` simples em `public` (SEM grant option)
--    é estritamente exigido na 1ª execução porque `CREATE [UNIQUE] INDEX` e `ADD CONSTRAINT UNIQUE`
--    checam `ACL_CREATE` no schema `public`, e a Seção 1.7 cria `idx_comanda_payment_entries_kiosk_status_created`
--    sobre a coluna `payment_status` adicionada pela própria migration 019.
--    Em reexecuções idempotentes (índices já existentes), ZERO `CREATE` é necessário.
GRANT praiapay_app
  TO "praiapay-migrator@gen-lang-client-0181329874.iam"
  WITH INHERIT TRUE, SET FALSE;

GRANT CREATE ON SCHEMA public
  TO "praiapay-migrator@gen-lang-client-0181329874.iam";

COMMIT;
