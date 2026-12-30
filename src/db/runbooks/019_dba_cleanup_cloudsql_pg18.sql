-- ==============================================================================
-- PRAIAPAY — RUNBOOK DBA (ETAPA 3 DE 3): LIMPEZA PÓS-MIGRATION 019
--            CLOUD SQL POSTGRESQL 18 (OPÇÃO A)
-- ==============================================================================
-- ATENÇÃO:
-- - Executar conectado em `praiapay_production` como `postgres` (`cloudsqlsuperuser`)
--   IMEDIATAMENTE após a conclusão (ou aborto) da migration 019.
-- - NÃO executar automaticamente; NÃO está em `src/db/migrations/`.
-- - NÃO altera privilégios globais de `PUBLIC` nem ownership de tabelas legadas.
-- ==============================================================================

-- 1. Revoga a membership temporária do migrador IAM e o CREATE simples temporário
--    em transação própria para que persistam mesmo se a validação da Etapa 1C falhar.
BEGIN;

REVOKE praiapay_app
  FROM "praiapay-migrator@gen-lang-client-0181329874.iam";

-- 2. Revoga o CREATE simples temporário concedido para os 3 índices da Seção 1.7
REVOKE CREATE ON SCHEMA public
  FROM "praiapay-migrator@gen-lang-client-0181329874.iam";

COMMIT;

-- 3. (Opcional — privilégio mínimo permanente para `--status` / no-op no CLI)
--    Requer execução pelo owner de `public.schema_migrations` (`praiapay_app`) ou
--    por DBA com acesso temporário de owner; mantido comentado para que este runbook
--    execute limpo sem WARNINGs como `postgres` (`cloudsqlsuperuser`).
-- GRANT SELECT ON public.schema_migrations
--   TO "praiapay-migrator@gen-lang-client-0181329874.iam";

-- 4. Validação fail-closed: garante ausência TOTAL de privilégios temporários residuais
--    (Executado após o COMMIT dos REVOKEs acima, para que a limpeza do migrador IAM
--     persista mesmo se a Etapa 1C tiver sido esquecida ou enviada em uma única query.)
DO $$
DECLARE
  v_iam_user CONSTANT TEXT := 'praiapay-migrator@gen-lang-client-0181329874.iam';
  v_audit_oid OID;
  v_me_oid OID;
  v_me_super BOOLEAN := false;
BEGIN
  IF pg_catalog.has_schema_privilege(v_iam_user, 'public', 'CREATE') THEN
    RAISE EXCEPTION 'Resíduo detectado: migrador IAM (%) ainda possui CREATE em public.', v_iam_user;
  END IF;

  IF pg_catalog.pg_has_role(v_iam_user, 'praiapay_app', 'MEMBER') THEN
    RAISE EXCEPTION 'Resíduo detectado: migrador IAM (%) ainda é membro de praiapay_app.', v_iam_user;
  END IF;

  IF pg_catalog.pg_has_role(v_iam_user, 'praiapay_audit_owner', 'MEMBER') THEN
    RAISE EXCEPTION 'Resíduo detectado: migrador IAM (%) ainda é membro de praiapay_audit_owner.', v_iam_user;
  END IF;

  SELECT oid INTO v_audit_oid FROM pg_catalog.pg_roles WHERE rolname = 'praiapay_audit_owner';
  SELECT oid, rolsuper INTO v_me_oid, v_me_super FROM pg_catalog.pg_roles WHERE rolname = current_user;

  IF v_audit_oid IS NOT NULL AND EXISTS (
    SELECT 1
    FROM pg_catalog.pg_namespace n
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) acl
    WHERE n.nspname = 'public'
      AND acl.grantee = v_audit_oid
      AND acl.privilege_type = 'CREATE'
  ) THEN
    RAISE EXCEPTION 'Resíduo detectado: praiapay_audit_owner ainda possui privilégio direto CREATE em public.';
  END IF;

  IF v_audit_oid IS NOT NULL AND EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members am
    WHERE am.roleid = v_audit_oid
      AND am.member = v_me_oid
      AND am.grantor = v_me_oid
  ) THEN
    RAISE EXCEPTION 'Resíduo detectado: executor (%) ainda possui autogrant residual em praiapay_audit_owner.', current_user;
  END IF;

  -- Verifica REFERENCES (tabela OU coluna, inclusive GRANT REFERENCES (id) da Etapa 1A)
  IF NOT COALESCE(v_me_super, false)
     AND pg_catalog.has_any_column_privilege(current_user, 'public.kiosks', 'REFERENCES')
  THEN
    RAISE EXCEPTION
      'Resíduo detectado (Etapa 1C pendente): executor (%) ainda possui REFERENCES em public.kiosks. Execute como praiapay_app: REVOKE REFERENCES (id) ON TABLE public.kiosks FROM %I; REVOKE REFERENCES ON TABLE public.kiosks FROM %I;',
      current_user, current_user, current_user;
  END IF;

  IF NOT COALESCE(v_me_super, false)
     AND pg_catalog.to_regclass('public.closed_comanda_receipts') IS NOT NULL
     AND pg_catalog.has_any_column_privilege(current_user, 'public.closed_comanda_receipts', 'REFERENCES')
  THEN
    RAISE EXCEPTION
      'Resíduo detectado: executor (%) ainda possui REFERENCES em public.closed_comanda_receipts. Execute como praiapay_app: REVOKE REFERENCES ON TABLE public.closed_comanda_receipts FROM %I;',
      current_user, current_user;
  END IF;

  IF pg_catalog.has_any_column_privilege('praiapay_audit_owner', 'public.kiosks', 'REFERENCES')
     OR (pg_catalog.to_regclass('public.closed_comanda_receipts') IS NOT NULL
         AND pg_catalog.has_any_column_privilege('praiapay_audit_owner', 'public.closed_comanda_receipts', 'REFERENCES'))
  THEN
    RAISE EXCEPTION 'Resíduo detectado: praiapay_audit_owner possui REFERENCES em public.kiosks ou public.closed_comanda_receipts.';
  END IF;

  IF pg_catalog.has_any_column_privilege(v_iam_user, 'public.kiosks', 'REFERENCES')
     OR (pg_catalog.to_regclass('public.closed_comanda_receipts') IS NOT NULL
         AND pg_catalog.has_any_column_privilege(v_iam_user, 'public.closed_comanda_receipts', 'REFERENCES'))
  THEN
    RAISE EXCEPTION 'Resíduo detectado: migrador IAM (%) possui REFERENCES em public.kiosks ou public.closed_comanda_receipts.', v_iam_user;
  END IF;
END $$;

-- 5. Queries de auditoria pós-limpeza (somente leitura)
SELECT tablename, tableowner
FROM pg_catalog.pg_tables
WHERE schemaname = 'public'
  AND tablename IN (
    'schema_migrations',
    'comanda_payment_entries',
    'kiosks',
    'closed_comanda_receipts',
    'kiosk_payment_modality_rates',
    'financial_rate_change_history'
  )
ORDER BY tablename;

SELECT
  has_schema_privilege('praiapay-migrator@gen-lang-client-0181329874.iam', 'public', 'CREATE') AS mig_create,
  pg_has_role('praiapay-migrator@gen-lang-client-0181329874.iam', 'praiapay_app', 'MEMBER') AS mig_in_app,
  pg_has_role('praiapay-migrator@gen-lang-client-0181329874.iam', 'praiapay_audit_owner', 'MEMBER') AS mig_in_audit,
  has_any_column_privilege(current_user, 'public.kiosks', 'REFERENCES') AS dba_kiosks_ref,
  has_any_column_privilege(current_user, 'public.closed_comanda_receipts', 'REFERENCES') AS dba_receipts_ref,
  has_any_column_privilege('praiapay_audit_owner', 'public.kiosks', 'REFERENCES') AS audit_kiosks_ref,
  has_any_column_privilege('praiapay-migrator@gen-lang-client-0181329874.iam', 'public.kiosks', 'REFERENCES') AS mig_kiosks_ref,
  has_schema_privilege('praiapay_audit_owner', 'public', 'CREATE') AS audit_create,
  has_schema_privilege('praiapay_audit_owner', 'public', 'USAGE') AS audit_usage,
  has_table_privilege('praiapay_app', 'public.kiosk_payment_modality_rates', 'SELECT') AS app_rates_sel,
  has_table_privilege('praiapay_app', 'public.kiosk_payment_modality_rates', 'INSERT') AS app_rates_ins,
  has_table_privilege('praiapay_app', 'public.kiosk_payment_modality_rates', 'UPDATE') AS app_rates_upd,
  has_table_privilege('praiapay_app', 'public.kiosk_payment_modality_rates', 'DELETE') AS app_rates_del,
  has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'SELECT') AS app_hist_sel,
  has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'INSERT') AS app_hist_ins,
  has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'UPDATE') AS app_hist_upd,
  has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'DELETE') AS app_hist_del,
  has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'TRUNCATE') AS app_hist_trunc;

SELECT r.rolname AS role, m.rolname AS member, g.rolname AS grantor,
       am.admin_option, am.inherit_option, am.set_option
FROM pg_catalog.pg_auth_members am
JOIN pg_catalog.pg_roles r ON r.oid = am.roleid
JOIN pg_catalog.pg_roles m ON m.oid = am.member
JOIN pg_catalog.pg_roles g ON g.oid = am.grantor
WHERE r.rolname = 'praiapay_audit_owner'
ORDER BY m.rolname, g.rolname;
