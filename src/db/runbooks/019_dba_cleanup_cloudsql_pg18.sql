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

-- 1. Revoga a membership temporária do migrador IAM em `praiapay_app`
REVOKE praiapay_app
  FROM "praiapay-migrator@gen-lang-client-0181329874.iam";

-- 2. Revoga o CREATE simples temporário concedido para os 3 índices da Seção 1.7
REVOKE CREATE ON SCHEMA public
  FROM "praiapay-migrator@gen-lang-client-0181329874.iam";

-- 3. (Opcional — privilégio mínimo permanente para `--status` / no-op no CLI)
--    Requer execução pelo owner de `public.schema_migrations` (`praiapay_app`) ou
--    por DBA com acesso temporário de owner; mantido comentado para que este runbook
--    execute limpo sem WARNINGs como `postgres` (`cloudsqlsuperuser`).
-- GRANT SELECT ON public.schema_migrations
--   TO "praiapay-migrator@gen-lang-client-0181329874.iam";

-- 4. Queries de auditoria pós-limpeza (somente leitura)
SELECT tablename, tableowner
FROM pg_catalog.pg_tables
WHERE schemaname = 'public'
  AND tablename IN (
    'schema_migrations',
    'comanda_payment_entries',
    'kiosk_payment_modality_rates',
    'financial_rate_change_history'
  )
ORDER BY tablename;

SELECT
  has_schema_privilege('praiapay-migrator@gen-lang-client-0181329874.iam', 'public', 'CREATE') AS mig_create,
  pg_has_role('praiapay-migrator@gen-lang-client-0181329874.iam', 'praiapay_app', 'MEMBER') AS mig_in_app,
  pg_has_role('praiapay-migrator@gen-lang-client-0181329874.iam', 'praiapay_audit_owner', 'MEMBER') AS mig_in_audit,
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
