-- ==============================================================================
-- PRAIAPAY — MIGRAÇÃO 019: MÓDULO FINANCEIRO COMPLETO E MODALIDADE DINHEIRO
-- ==============================================================================
-- Executada dentro de BEGIN/COMMIT com pg_advisory_lock por `src/db/migrator.ts`.
--
-- NOTA SOBRE BLOQUEIOS E TIPOS NUMÉRICOS:
-- - `CREATE INDEX CONCURRENTLY` NÃO é permitido dentro de transações BEGIN/COMMIT
--   no PostgreSQL (erro 25001). Por isso os índices usam `CREATE INDEX` sob guarda
--   estrita de catálogo (`pg_class` + validação estrutural completa se já existir).
-- - Novas constraints CHECK e FOREIGN KEY em tabelas pré-existentes são adicionadas
--   com `NOT VALID` e validadas com `VALIDATE CONSTRAINT` (SHARE UPDATE EXCLUSIVE).
-- - `amount_cents` (criada como `INTEGER` na migração 013, limite R$ 21.474.836,47)
--   é promovida para `BIGINT` (somente se ainda for `integer`) para alinhar com
--   `NUMERIC(12,2)` (limite R$ 9.999.999.999,99) sem risco de overflow de 32 bits.
--   ATENÇÃO: em produção, `ALTER COLUMN ... TYPE BIGINT` adquire `ACCESS EXCLUSIVE`
--   e reescreve a tabela uma única vez (pula automaticamente se já for `BIGINT`).
-- - Novas colunas `fee_amount_cents` e `net_amount_cents` já nascem como `BIGINT`.
-- - Todas as comparações monetárias em CHECK usam `::NUMERIC`, eliminando risco de
--   overflow em casts `::BIGINT` mesmo se valores fora de faixa forem tentados.
--
-- ESTRATÉGIA DE CREDENCIAIS DO JOB DE MIGRAÇÕES (SEM ALTERAR SECRETS/ROLES/GCP):
-- - A seção 0 bloqueia deliberadamente `current_user = 'praiapay_app'` e
--   `session_user = 'praiapay_app'`. Essa proteção NÃO deve ser removida.
-- - Em `src/db/runMigrations.ts`:
--   * Se o job usar `SQL_HOST` + `SQL_ADMIN_USER` + `SQL_ADMIN_PASSWORD`, o CLI
--     ativa `credentialScope = 'migration_admin'`, compatível com a seção 0.
--   * Se o job usar `DATABASE_URL`, `INSTANCE_CONNECTION_NAME` + `DB_USER` ou
--     `DB_HOST` + `DB_USER`, o CLI usa `credentialScope = 'standard'`; se essa
--     credencial for `praiapay_app`, a migração 019 será corretamente bloqueada.
-- - Estratégia recomendada para Cloud SQL PostgreSQL 18 (Opção A — sem `CREATE WITH GRANT OPTION`):
--   * ETAPA 1 (Preparação DBA como `postgres`/`cloudsqlsuperuser`, runbook separado:
--     `src/db/runbooks/019_dba_prepare_cloudsql_pg18.sql`):
--     - Cria `praiapay_audit_owner` (`NOLOGIN`) com `USAGE` em `public` (sem `CREATE` após COMMIT).
--     - Pré-cria `public.financial_rate_change_history` (com índice, PK, FK RESTRICT e CHECKs),
--       `public.prevent_financial_rate_history_mutation()` (corpo canônico) e os 2 triggers,
--       já pertencentes a `praiapay_audit_owner`, com `REVOKE ALL FROM PUBLIC`, `SELECT, INSERT`
--       para `praiapay_app` e `REVOKE EXECUTE` na função (tudo dentro de uma única transação).
--     - Pré-cria `public.kiosk_payment_modality_rates` (com `REVOKE ALL FROM PUBLIC` e
--       `SELECT, INSERT, UPDATE` para `praiapay_app`).
--     - Concede temporariamente ao migrador IAM APENAS:
--         GRANT praiapay_app TO "<migrador>" WITH INHERIT TRUE, SET FALSE;
--         GRANT CREATE ON SCHEMA public TO "<migrador>";  -- SEM WITH GRANT OPTION
--       (O `CREATE` simples é estritamente exigido na 1ª execução pelo PostgreSQL 18
--        para os 3 índices da Seção 1.7 em `comanda_payment_entries`, cuja coluna
--        `payment_status` é criada nesta migration. ZERO `CREATE WITH GRANT OPTION`,
--        ZERO `CREATEROLE`/`CREATEDB`/`SUPERUSER`, ZERO `ADMIN OPTION` necessário
--        quando os objetos de auditoria já estão canônicos, e SEM transferir ownership
--        de `schema_migrations` ou `comanda_payment_entries`. Em reexecuções
--        idempotentes após a 1ª aplicação, ZERO `CREATE` é necessário.)
--   * ETAPA 2 (Migration 019 via CLI IAM `praiapay-migrator@gen-lang-client-0181329874.iam`):
--     - Valida integralmente todas as colunas, PKs, FKs, CHECKs, índices, corpo da função,
--       triggers, ownership e ACLs (rejeitando com rollback qualquer divergência).
--     - Aplica alterações e backfill em `public.comanda_payment_entries` via `INHERIT` temporário.
--     - Mantém compatibilidade total com execução em 1 etapa quando o migrador possui
--       `CREATE WITH GRANT OPTION` / `SUPERUSER` (ambientes locais ou homologação).
--   * ETAPA 3 (Limpeza DBA pós-migration, runbook separado:
--     `src/db/runbooks/019_dba_cleanup_cloudsql_pg18.sql`):
--     - Revoga a membership temporária em `praiapay_app` (e `CREATE` se tiver sido concedido).
--   * Recomendação separada para `praiapay_app` (NÃO executado por esta migration):
--       ALTER ROLE praiapay_app NOCREATEROLE NOCREATEDB;
--     (Obrigatório em PostgreSQL <= 15; defesa em profundidade recomendada em PostgreSQL >= 16.)
--
-- GARANTIAS DE SEGURANÇA, INTEGRIDADE E IDEMPOTÊNCIA ESTRUTURAL:
-- 1. Todos os objetos são explicitamente qualificados no schema `public`.
-- 2. Valida existência obrigatória das tabelas-base (`kiosks`,
--    `closed_comanda_receipts`, `comanda_payment_entries`) e de TODAS as colunas-base
--    esperadas, com tipo, nulabilidade e precisão/escala (sem ignorar ausências).
-- 3. Valida TODAS as colunas (tipo, nulabilidade, tamanho varchar, precisão/escala
--    e ausência de colunas inesperadas), PKs (com índice de suporte), CHECKs e índices
--    de `kiosk_payment_modality_rates` e `financial_rate_change_history`.
-- 4. Para cada coluna que deve possuir FK, inspeciona TODAS as FKs existentes
--    (independentemente da tabela referenciada ou se são compostas), interrompendo
--    com erro explícito e rollback em caso de tabela/coluna incorreta, NOT VALID ou
--    conflito/duplicidade. Substitui `ON DELETE CASCADE` legado por `ON DELETE RESTRICT`.
-- 5. Verifica duplicidades em `(receipt_id, entry_order)` antes do índice único
--    (sem apagar ou alterar dados históricos silenciosamente).
-- 6. Amplia `public.comanda_payment_entries.payment_method` exclusivamente do domínio
--    legado `('credito','debito','pix')` para `('credito','debito','pix','dinheiro')`.
-- 7. Protege `public.financial_rate_change_history` com:
--    - Role dedicada `NOLOGIN` (`praiapay_audit_owner`) proprietária da tabela/função;
--    - Verificação explícita de `USAGE` e concessão temporária com revogação garantida
--      de `CREATE` em `public` (e de `INHERIT`/`SET` no migrador não-superusuário em
--      PG 16+ apenas quando possui `ADMIN OPTION`), sem privilégios residuais;
--    - Permissões mínimas para `praiapay_app` (`SELECT, INSERT` apenas) e zero
--      privilégios para `PUBLIC` (verificados via `aclexplode`);
--    - Bloqueio caso `praiapay_app` seja `SUPERUSER`, membro ou possua `ADMIN OPTION`
--      (direto ou indireto) sobre `praiapay_audit_owner`;
--    - Triggers `BEFORE UPDATE OR DELETE` e `BEFORE TRUNCATE` validados (`tgqual`,
--      `tgnargs`, `tgenabled`, `tgtype`, `tgfoid`) e corpo canônico da função verificado.
-- 8. Não altera comissão de 2% do PraiaPay sobre subtotal nem taxa opcional de 10%.
-- 9. Não altera `schema_migrations`, secrets, roles existentes ou registros históricos.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 0. GUARDA DE SEGURANÇA: PROÍBE EXECUÇÃO COM O USUÁRIO RESTRITO DA APLICAÇÃO
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  IF current_user = 'praiapay_app' OR session_user = 'praiapay_app' THEN
    RAISE EXCEPTION
      'Migração 019 não pode ser executada pelo usuário restrito da aplicação (praiapay_app; current_user=%, session_user=%). Use uma credencial administrativa/migradora dedicada (ex.: SQL_ADMIN_USER/SQL_ADMIN_PASSWORD ou DATABASE_URL do job de migrações).',
      current_user,
      session_user;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 1. VALIDAÇÃO DE TABELAS/COLUNAS-BASE, BIGINT, EXTENSÃO E INTEGRIDADE DE
--    `public.comanda_payment_entries`
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_missing_tables TEXT[];
  v_missing_cols TEXT[];
  v_col RECORD;
  v_def TEXT;
  v_norm TEXT;
  v_convalidated BOOLEAN;
  v_contype "char";
  v_fk RECORD;
  v_fk_restrict_count INT;
  v_fk_total_count INT;
  v_dup_count BIGINT;
  v_has_legacy_method BOOLEAN := false;
BEGIN
  -- 1.0 Verifica existência das tabelas-base obrigatórias (via pg_catalog, não filtrado por privilégio)
  SELECT ARRAY_AGG(req.tbl ORDER BY req.tbl)
    INTO v_missing_tables
  FROM unnest(ARRAY['kiosks', 'closed_comanda_receipts', 'comanda_payment_entries']) AS req(tbl)
  LEFT JOIN pg_catalog.pg_class c
    ON c.relnamespace = 'public'::regnamespace
   AND c.relname = req.tbl
   AND c.relkind IN ('r', 'p')
  WHERE c.oid IS NULL;

  IF v_missing_tables IS NOT NULL THEN
    RAISE EXCEPTION
      'Tabela(s) obrigatória(s) ausente(s) no schema public: %. Execute as migrações anteriores (001..018) antes da migração 019.',
      array_to_string(v_missing_tables, ', ');
  END IF;

  -- Verifica colunas de referência das tabelas pai (FKs)
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    WHERE a.attrelid = 'public.kiosks'::regclass
      AND a.attname = 'id'
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND t.typname IN ('varchar', 'text')
  ) THEN
    RAISE EXCEPTION 'Coluna obrigatória public.kiosks.id ausente ou com tipo incompatível (esperado varchar/text).';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    WHERE a.attrelid = 'public.closed_comanda_receipts'::regclass
      AND a.attname = 'id'
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND t.typname IN ('varchar', 'text')
  ) THEN
    RAISE EXCEPTION 'Coluna obrigatória public.closed_comanda_receipts.id ausente ou com tipo incompatível (esperado varchar/text).';
  END IF;

  -- Verifica que TODAS as colunas-base obrigatórias de `comanda_payment_entries` existem (sem ignorar ausências)
  SELECT ARRAY_AGG(req.col ORDER BY req.col)
    INTO v_missing_cols
  FROM unnest(ARRAY[
    'id',
    'receipt_id',
    'kiosk_id',
    'umbrella_number',
    'payment_method',
    'amount',
    'amount_cents',
    'entry_order',
    'created_at'
  ]) AS req(col)
  LEFT JOIN pg_catalog.pg_attribute a
    ON a.attrelid = 'public.comanda_payment_entries'::regclass
   AND a.attname = req.col
   AND a.attnum > 0
   AND NOT a.attisdropped
  WHERE a.attname IS NULL;

  IF v_missing_cols IS NOT NULL THEN
    RAISE EXCEPTION
      'Coluna(s)-base obrigatória(s) ausente(s) em public.comanda_payment_entries: %. Verifique a migração 013 antes de prosseguir.',
      array_to_string(v_missing_cols, ', ');
  END IF;

  -- Valida tipos e precisão/escala de TODAS as colunas-base obrigatórias
  FOR v_col IN
    SELECT a.attname::TEXT AS column_name,
           t.typname::TEXT AS type_name,
           a.attnotnull AS is_not_null,
           CASE WHEN t.typname = 'varchar' AND a.atttypmod >= 4
                THEN a.atttypmod - 4 ELSE NULL END AS varchar_len,
           CASE WHEN t.typname = 'numeric' AND a.atttypmod >= 4
                THEN ((a.atttypmod - 4) >> 16) & 65535 ELSE NULL END AS numeric_precision,
           CASE WHEN t.typname = 'numeric' AND a.atttypmod >= 4
                THEN (a.atttypmod - 4) & 65535 ELSE NULL END AS numeric_scale
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    WHERE a.attrelid = 'public.comanda_payment_entries'::regclass
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND a.attname IN ('id', 'receipt_id', 'kiosk_id', 'umbrella_number', 'payment_method', 'amount', 'amount_cents', 'entry_order', 'created_at')
  LOOP
    IF v_col.column_name IN ('id', 'receipt_id', 'kiosk_id', 'payment_method') THEN
      IF v_col.type_name NOT IN ('varchar', 'text') THEN
        RAISE EXCEPTION 'Tipo incompatível em public.comanda_payment_entries.%: esperado varchar/text, encontrado %.', v_col.column_name, v_col.type_name;
      END IF;
      IF NOT v_col.is_not_null THEN
        RAISE EXCEPTION 'Nulabilidade incompatível em public.comanda_payment_entries.%: esperado NOT NULL.', v_col.column_name;
      END IF;
      IF v_col.column_name = 'payment_method' AND v_col.varchar_len IS NOT NULL AND v_col.varchar_len < 8 THEN
        RAISE EXCEPTION 'Tamanho insuficiente em public.comanda_payment_entries.payment_method: % (mínimo 8 para "dinheiro").', v_col.varchar_len;
      END IF;
    ELSIF v_col.column_name IN ('umbrella_number', 'entry_order') THEN
      IF v_col.type_name NOT IN ('int4', 'int8') OR NOT v_col.is_not_null THEN
        RAISE EXCEPTION 'Definição incompatível em public.comanda_payment_entries.%: esperado integer/bigint NOT NULL, encontrado % (not_null=%).', v_col.column_name, v_col.type_name, v_col.is_not_null;
      END IF;
    ELSIF v_col.column_name = 'amount' THEN
      IF v_col.type_name <> 'numeric' OR NOT v_col.is_not_null THEN
        RAISE EXCEPTION 'Definição incompatível em public.comanda_payment_entries.amount: esperado numeric NOT NULL, encontrado % (not_null=%).', v_col.type_name, v_col.is_not_null;
      END IF;
      IF v_col.numeric_scale IS NOT NULL AND v_col.numeric_scale < 2 THEN
        RAISE EXCEPTION 'Escala insuficiente em public.comanda_payment_entries.amount: % (mínimo 2).', v_col.numeric_scale;
      END IF;
      IF v_col.numeric_precision IS NOT NULL AND v_col.numeric_precision < 12 THEN
        RAISE EXCEPTION 'Precisão insuficiente em public.comanda_payment_entries.amount: % (mínimo 12).', v_col.numeric_precision;
      END IF;
    ELSIF v_col.column_name = 'amount_cents' THEN
      IF v_col.type_name NOT IN ('int4', 'int8') OR NOT v_col.is_not_null THEN
        RAISE EXCEPTION 'Definição incompatível em public.comanda_payment_entries.amount_cents: esperado integer/bigint NOT NULL, encontrado % (not_null=%).', v_col.type_name, v_col.is_not_null;
      END IF;
    ELSIF v_col.column_name = 'created_at' THEN
      IF v_col.type_name <> 'int8' OR NOT v_col.is_not_null THEN
        RAISE EXCEPTION 'Definição incompatível em public.comanda_payment_entries.created_at: esperado bigint NOT NULL, encontrado % (not_null=%).', v_col.type_name, v_col.is_not_null;
      END IF;
    END IF;
  END LOOP;

  -- 1.1 Atualiza `chk_comanda_payment_method` exclusivamente do domínio legado 013 para incluir `dinheiro`;
  --     valida estritamente se já existir (sem aceitar valores extras ou estado NOT VALID silenciosamente)
  SELECT c.contype, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_contype, v_convalidated, v_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'chk_comanda_payment_method'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.comanda_payment_entries'::regclass;

  IF v_def IS NOT NULL THEN
    IF v_contype <> 'c' OR NOT v_convalidated THEN
      RAISE EXCEPTION
        'Constraint divergente public.comanda_payment_entries.chk_comanda_payment_method (contype=%, validated=%, def=%).',
        v_contype, v_convalidated, v_def;
    END IF;

    v_norm := regexp_replace(lower(v_def), '\s+', '', 'g');

    IF v_norm LIKE '%''credito''%'
       AND v_norm LIKE '%''debito''%'
       AND v_norm LIKE '%''pix''%'
       AND v_norm LIKE '%''dinheiro''%'
       AND v_norm ~ '^check\(\(\(payment_method\)::text=any\(\(array\[(''credito''|''debito''|''pix''|''dinheiro'')(::charactervarying|::text)?(,(''credito''|''debito''|''pix''|''dinheiro'')(::charactervarying|::text)?){3}\]\)::text\[\]\)\)\)$'
    THEN
      -- Já está no domínio canônico exato (4 modalidades) e validada
      NULL;
    ELSIF v_norm LIKE '%''credito''%'
       AND v_norm LIKE '%''debito''%'
       AND v_norm LIKE '%''pix''%'
       AND v_norm NOT LIKE '%''dinheiro''%'
       AND v_norm ~ '^check\(\(\(payment_method\)::text=any\(\(array\[(''credito''|''debito''|''pix'')(::charactervarying|::text)?(,(''credito''|''debito''|''pix'')(::charactervarying|::text)?){2}\]\)::text\[\]\)\)\)$'
    THEN
      v_has_legacy_method := true;
    ELSE
      RAISE EXCEPTION
        'Definição divergente em public.comanda_payment_entries.chk_comanda_payment_method: %. Esperado domínio legado (credito,debito,pix) ou canônico (credito,debito,pix,dinheiro).',
        v_def;
    END IF;
  END IF;

  IF v_def IS NULL OR v_has_legacy_method THEN
    IF v_has_legacy_method THEN
      ALTER TABLE public.comanda_payment_entries
        DROP CONSTRAINT chk_comanda_payment_method;
    END IF;

    ALTER TABLE public.comanda_payment_entries
      ADD CONSTRAINT chk_comanda_payment_method
      CHECK (payment_method IN ('credito', 'debito', 'pix', 'dinheiro')) NOT VALID;

    ALTER TABLE public.comanda_payment_entries
      VALIDATE CONSTRAINT chk_comanda_payment_method;
  END IF;

  -- 1.2 Validação completa das FKs de `comanda_payment_entries` (inspeciona TODAS as FKs
  --     que envolvam `kiosk_id` ou `receipt_id`, independentemente da tabela referenciada)
  -- 1.2.a `kiosk_id` -> `public.kiosks(id) ON DELETE RESTRICT`
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'fk_comanda_payment_entries_kiosk_restrict'
      AND c.connamespace = 'public'::regnamespace
      AND c.conrelid = 'public.comanda_payment_entries'::regclass
      AND c.contype <> 'f'
  ) THEN
    RAISE EXCEPTION 'Constraint divergente fk_comanda_payment_entries_kiosk_restrict já existe em public.comanda_payment_entries com tipo diferente de FOREIGN KEY.';
  END IF;

  v_fk_restrict_count := 0;
  FOR v_fk IN
    SELECT c.conname,
           c.confdeltype,
           c.convalidated,
           c.confrelid,
           (SELECT ARRAY_AGG(a.attname::TEXT ORDER BY u.ord)
              FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
              JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum) AS src_cols,
           rn.nspname AS ref_schema,
           rc.relname AS ref_table,
           (SELECT ARRAY_AGG(af.attname::TEXT ORDER BY u.ord)
              FROM unnest(c.confkey) WITH ORDINALITY AS u(attnum, ord)
              JOIN pg_catalog.pg_attribute af ON af.attrelid = c.confrelid AND af.attnum = u.attnum) AS ref_cols
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class rc ON rc.oid = c.confrelid
    JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
    WHERE c.contype = 'f'
      AND c.connamespace = 'public'::regnamespace
      AND c.conrelid = 'public.comanda_payment_entries'::regclass
      AND EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = c.conrelid
          AND a.attname = 'kiosk_id'
          AND a.attnum = ANY(c.conkey)
      )
  LOOP
    IF v_fk.src_cols IS DISTINCT FROM ARRAY['kiosk_id']
       OR v_fk.ref_schema IS DISTINCT FROM 'public'
       OR v_fk.ref_table IS DISTINCT FROM 'kiosks'
       OR v_fk.ref_cols IS DISTINCT FROM ARRAY['id']
    THEN
      RAISE EXCEPTION
        'FK conflitante/incorreta em public.comanda_payment_entries.%: (%) -> %.%(%). Esperado (kiosk_id) -> public.kiosks(id).',
        v_fk.conname,
        array_to_string(v_fk.src_cols, ', '),
        v_fk.ref_schema,
        v_fk.ref_table,
        array_to_string(v_fk.ref_cols, ', ');
    END IF;

    IF v_fk.confdeltype <> 'r' THEN
      EXECUTE format('ALTER TABLE public.comanda_payment_entries DROP CONSTRAINT %I', v_fk.conname);
    ELSIF NOT v_fk.convalidated THEN
      RAISE EXCEPTION 'FK existente public.comanda_payment_entries.% está NOT VALID.', v_fk.conname;
    ELSE
      v_fk_restrict_count := v_fk_restrict_count + 1;
    END IF;
  END LOOP;

  IF v_fk_restrict_count > 1 THEN
    RAISE EXCEPTION
      'Detectadas % FKs RESTRICT duplicadas/conflitantes em public.comanda_payment_entries.kiosk_id (esperado exatamente 1).',
      v_fk_restrict_count;
  END IF;

  IF v_fk_restrict_count = 0 THEN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conname = 'fk_comanda_payment_entries_kiosk_restrict'
        AND connamespace = 'public'::regnamespace
        AND conrelid = 'public.comanda_payment_entries'::regclass
    ) THEN
      RAISE EXCEPTION 'Constraint divergente fk_comanda_payment_entries_kiosk_restrict já existe em public.comanda_payment_entries.';
    END IF;
    ALTER TABLE public.comanda_payment_entries
      ADD CONSTRAINT fk_comanda_payment_entries_kiosk_restrict
      FOREIGN KEY (kiosk_id) REFERENCES public.kiosks(id) ON DELETE RESTRICT NOT VALID;
    ALTER TABLE public.comanda_payment_entries
      VALIDATE CONSTRAINT fk_comanda_payment_entries_kiosk_restrict;
  END IF;

  SELECT COUNT(*)::INT
    INTO v_fk_total_count
  FROM pg_catalog.pg_constraint c
  WHERE c.contype = 'f'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.comanda_payment_entries'::regclass
    AND EXISTS (
      SELECT 1
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = c.conrelid
        AND a.attname = 'kiosk_id'
        AND a.attnum = ANY(c.conkey)
    );

  IF v_fk_total_count <> 1 THEN
    RAISE EXCEPTION
      'Estado inválido de FKs em public.comanda_payment_entries.kiosk_id: encontrados % vínculos FK (esperado exatamente 1).',
      v_fk_total_count;
  END IF;

  -- 1.2.b `receipt_id` -> `public.closed_comanda_receipts(id) ON DELETE RESTRICT`
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'fk_comanda_payment_entries_receipt_restrict'
      AND c.connamespace = 'public'::regnamespace
      AND c.conrelid = 'public.comanda_payment_entries'::regclass
      AND c.contype <> 'f'
  ) THEN
    RAISE EXCEPTION 'Constraint divergente fk_comanda_payment_entries_receipt_restrict já existe em public.comanda_payment_entries com tipo diferente de FOREIGN KEY.';
  END IF;

  v_fk_restrict_count := 0;
  FOR v_fk IN
    SELECT c.conname,
           c.confdeltype,
           c.convalidated,
           c.confrelid,
           (SELECT ARRAY_AGG(a.attname::TEXT ORDER BY u.ord)
              FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
              JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum) AS src_cols,
           rn.nspname AS ref_schema,
           rc.relname AS ref_table,
           (SELECT ARRAY_AGG(af.attname::TEXT ORDER BY u.ord)
              FROM unnest(c.confkey) WITH ORDINALITY AS u(attnum, ord)
              JOIN pg_catalog.pg_attribute af ON af.attrelid = c.confrelid AND af.attnum = u.attnum) AS ref_cols
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class rc ON rc.oid = c.confrelid
    JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
    WHERE c.contype = 'f'
      AND c.connamespace = 'public'::regnamespace
      AND c.conrelid = 'public.comanda_payment_entries'::regclass
      AND EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = c.conrelid
          AND a.attname = 'receipt_id'
          AND a.attnum = ANY(c.conkey)
      )
  LOOP
    IF v_fk.src_cols IS DISTINCT FROM ARRAY['receipt_id']
       OR v_fk.ref_schema IS DISTINCT FROM 'public'
       OR v_fk.ref_table IS DISTINCT FROM 'closed_comanda_receipts'
       OR v_fk.ref_cols IS DISTINCT FROM ARRAY['id']
    THEN
      RAISE EXCEPTION
        'FK conflitante/incorreta em public.comanda_payment_entries.%: (%) -> %.%(%). Esperado (receipt_id) -> public.closed_comanda_receipts(id).',
        v_fk.conname,
        array_to_string(v_fk.src_cols, ', '),
        v_fk.ref_schema,
        v_fk.ref_table,
        array_to_string(v_fk.ref_cols, ', ');
    END IF;

    IF v_fk.confdeltype <> 'r' THEN
      EXECUTE format('ALTER TABLE public.comanda_payment_entries DROP CONSTRAINT %I', v_fk.conname);
    ELSIF NOT v_fk.convalidated THEN
      RAISE EXCEPTION 'FK existente public.comanda_payment_entries.% está NOT VALID.', v_fk.conname;
    ELSE
      v_fk_restrict_count := v_fk_restrict_count + 1;
    END IF;
  END LOOP;

  IF v_fk_restrict_count > 1 THEN
    RAISE EXCEPTION
      'Detectadas % FKs RESTRICT duplicadas/conflitantes em public.comanda_payment_entries.receipt_id (esperado exatamente 1).',
      v_fk_restrict_count;
  END IF;

  IF v_fk_restrict_count = 0 THEN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conname = 'fk_comanda_payment_entries_receipt_restrict'
        AND connamespace = 'public'::regnamespace
        AND conrelid = 'public.comanda_payment_entries'::regclass
    ) THEN
      RAISE EXCEPTION 'Constraint divergente fk_comanda_payment_entries_receipt_restrict já existe em public.comanda_payment_entries.';
    END IF;
    ALTER TABLE public.comanda_payment_entries
      ADD CONSTRAINT fk_comanda_payment_entries_receipt_restrict
      FOREIGN KEY (receipt_id) REFERENCES public.closed_comanda_receipts(id) ON DELETE RESTRICT NOT VALID;
    ALTER TABLE public.comanda_payment_entries
      VALIDATE CONSTRAINT fk_comanda_payment_entries_receipt_restrict;
  END IF;

  SELECT COUNT(*)::INT
    INTO v_fk_total_count
  FROM pg_catalog.pg_constraint c
  WHERE c.contype = 'f'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.comanda_payment_entries'::regclass
    AND EXISTS (
      SELECT 1
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = c.conrelid
        AND a.attname = 'receipt_id'
        AND a.attnum = ANY(c.conkey)
    );

  IF v_fk_total_count <> 1 THEN
    RAISE EXCEPTION
      'Estado inválido de FKs em public.comanda_payment_entries.receipt_id: encontrados % vínculos FK (esperado exatamente 1).',
      v_fk_total_count;
  END IF;

  -- 1.3 Adiciona colunas de snapshot financeiro somente se ausentes (evita lock ACCESS EXCLUSIVE em reexecução)
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.comanda_payment_entries'::regclass AND attname = 'fee_percentage' AND attnum > 0 AND NOT attisdropped) THEN
    ALTER TABLE public.comanda_payment_entries ADD COLUMN fee_percentage NUMERIC(5, 2) NOT NULL DEFAULT 0;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.comanda_payment_entries'::regclass AND attname = 'fee_amount' AND attnum > 0 AND NOT attisdropped) THEN
    ALTER TABLE public.comanda_payment_entries ADD COLUMN fee_amount NUMERIC(12, 2) NOT NULL DEFAULT 0;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.comanda_payment_entries'::regclass AND attname = 'fee_amount_cents' AND attnum > 0 AND NOT attisdropped) THEN
    ALTER TABLE public.comanda_payment_entries ADD COLUMN fee_amount_cents BIGINT NOT NULL DEFAULT 0;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.comanda_payment_entries'::regclass AND attname = 'net_amount' AND attnum > 0 AND NOT attisdropped) THEN
    ALTER TABLE public.comanda_payment_entries ADD COLUMN net_amount NUMERIC(12, 2) NOT NULL DEFAULT 0;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.comanda_payment_entries'::regclass AND attname = 'net_amount_cents' AND attnum > 0 AND NOT attisdropped) THEN
    ALTER TABLE public.comanda_payment_entries ADD COLUMN net_amount_cents BIGINT NOT NULL DEFAULT 0;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.comanda_payment_entries'::regclass AND attname = 'payment_status' AND attnum > 0 AND NOT attisdropped) THEN
    ALTER TABLE public.comanda_payment_entries ADD COLUMN payment_status VARCHAR(24) NOT NULL DEFAULT 'confirmado';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.comanda_payment_entries'::regclass AND attname = 'transaction_ref' AND attnum > 0 AND NOT attisdropped) THEN
    ALTER TABLE public.comanda_payment_entries ADD COLUMN transaction_ref VARCHAR(120);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.comanda_payment_entries'::regclass AND attname = 'customer_name' AND attnum > 0 AND NOT attisdropped) THEN
    ALTER TABLE public.comanda_payment_entries ADD COLUMN customer_name VARCHAR(200);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.comanda_payment_entries'::regclass AND attname = 'status_updated_at' AND attnum > 0 AND NOT attisdropped) THEN
    ALTER TABLE public.comanda_payment_entries ADD COLUMN status_updated_at BIGINT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.comanda_payment_entries'::regclass AND attname = 'status_updated_by' AND attnum > 0 AND NOT attisdropped) THEN
    ALTER TABLE public.comanda_payment_entries ADD COLUMN status_updated_by VARCHAR(160);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.comanda_payment_entries'::regclass AND attname = 'status_reason' AND attnum > 0 AND NOT attisdropped) THEN
    ALTER TABLE public.comanda_payment_entries ADD COLUMN status_reason TEXT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.comanda_payment_entries'::regclass AND attname = 'updated_at' AND attnum > 0 AND NOT attisdropped) THEN
    ALTER TABLE public.comanda_payment_entries ADD COLUMN updated_at BIGINT;
  END IF;

  -- Promove colunas de centavos `INTEGER` -> `BIGINT` somente se necessário (elimina teto R$ 21.474.836,47)
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    WHERE a.attrelid = 'public.comanda_payment_entries'::regclass
      AND a.attname = 'amount_cents' AND a.attnum > 0 AND NOT a.attisdropped
      AND t.typname = 'int4'
  ) THEN
    ALTER TABLE public.comanda_payment_entries
      ALTER COLUMN amount_cents TYPE BIGINT;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    WHERE a.attrelid = 'public.comanda_payment_entries'::regclass
      AND a.attname = 'fee_amount_cents' AND a.attnum > 0 AND NOT a.attisdropped
      AND t.typname = 'int4'
  ) THEN
    ALTER TABLE public.comanda_payment_entries
      ALTER COLUMN fee_amount_cents TYPE BIGINT;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    WHERE a.attrelid = 'public.comanda_payment_entries'::regclass
      AND a.attname = 'net_amount_cents' AND a.attnum > 0 AND NOT a.attisdropped
      AND t.typname = 'int4'
  ) THEN
    ALTER TABLE public.comanda_payment_entries
      ALTER COLUMN net_amount_cents TYPE BIGINT;
  END IF;

  -- Garante que TODAS as 12 colunas de snapshot existem e têm tipo/nulabilidade/precisão compatíveis
  SELECT ARRAY_AGG(req.col ORDER BY req.col)
    INTO v_missing_cols
  FROM unnest(ARRAY[
    'fee_percentage',
    'fee_amount',
    'fee_amount_cents',
    'net_amount',
    'net_amount_cents',
    'payment_status',
    'transaction_ref',
    'customer_name',
    'status_updated_at',
    'status_updated_by',
    'status_reason',
    'updated_at'
  ]) AS req(col)
  LEFT JOIN pg_catalog.pg_attribute a
    ON a.attrelid = 'public.comanda_payment_entries'::regclass
   AND a.attname = req.col
   AND a.attnum > 0
   AND NOT a.attisdropped
  WHERE a.attname IS NULL;

  IF v_missing_cols IS NOT NULL THEN
    RAISE EXCEPTION
      'Coluna(s) de snapshot ausente(s) em public.comanda_payment_entries após DDL: %.',
      array_to_string(v_missing_cols, ', ');
  END IF;

  FOR v_col IN
    SELECT a.attname::TEXT AS column_name,
           t.typname::TEXT AS type_name,
           a.attnotnull AS is_not_null,
           CASE WHEN t.typname = 'varchar' AND a.atttypmod >= 4
                THEN a.atttypmod - 4 ELSE NULL END AS varchar_len,
           CASE WHEN t.typname = 'numeric' AND a.atttypmod >= 4
                THEN ((a.atttypmod - 4) >> 16) & 65535 ELSE NULL END AS numeric_precision,
           CASE WHEN t.typname = 'numeric' AND a.atttypmod >= 4
                THEN (a.atttypmod - 4) & 65535 ELSE NULL END AS numeric_scale
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    WHERE a.attrelid = 'public.comanda_payment_entries'::regclass
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND a.attname IN (
        'fee_percentage', 'fee_amount', 'fee_amount_cents',
        'net_amount', 'net_amount_cents', 'payment_status',
        'transaction_ref', 'customer_name', 'status_updated_at',
        'status_updated_by', 'status_reason', 'updated_at'
      )
  LOOP
    IF v_col.column_name = 'fee_percentage' THEN
      IF v_col.type_name <> 'numeric' OR NOT v_col.is_not_null
         OR (v_col.numeric_precision IS NOT NULL AND v_col.numeric_precision < 5)
         OR (v_col.numeric_scale IS NOT NULL AND v_col.numeric_scale <> 2)
      THEN
        RAISE EXCEPTION 'Definição incompatível em public.comanda_payment_entries.fee_percentage: type=%, not_null=%, precision=%, scale=%.', v_col.type_name, v_col.is_not_null, v_col.numeric_precision, v_col.numeric_scale;
      END IF;
    ELSIF v_col.column_name IN ('fee_amount', 'net_amount') THEN
      IF v_col.type_name <> 'numeric' OR NOT v_col.is_not_null
         OR (v_col.numeric_precision IS NOT NULL AND v_col.numeric_precision < 12)
         OR (v_col.numeric_scale IS NOT NULL AND v_col.numeric_scale < 2)
      THEN
        RAISE EXCEPTION 'Definição incompatível em public.comanda_payment_entries.%: type=%, not_null=%, precision=%, scale=%.', v_col.column_name, v_col.type_name, v_col.is_not_null, v_col.numeric_precision, v_col.numeric_scale;
      END IF;
    ELSIF v_col.column_name IN ('fee_amount_cents', 'net_amount_cents') THEN
      IF v_col.type_name <> 'int8' OR NOT v_col.is_not_null THEN
        RAISE EXCEPTION 'Definição incompatível em public.comanda_payment_entries.%: esperado bigint NOT NULL, encontrado % (not_null=%).', v_col.column_name, v_col.type_name, v_col.is_not_null;
      END IF;
    ELSIF v_col.column_name = 'payment_status' THEN
      IF v_col.type_name NOT IN ('varchar', 'text') OR NOT v_col.is_not_null
         OR (v_col.varchar_len IS NOT NULL AND v_col.varchar_len < 10)
      THEN
        RAISE EXCEPTION 'Definição incompatível em public.comanda_payment_entries.payment_status: type=%, not_null=%, len=%.', v_col.type_name, v_col.is_not_null, v_col.varchar_len;
      END IF;
    ELSIF v_col.column_name IN ('transaction_ref', 'customer_name', 'status_updated_by', 'status_reason') THEN
      IF v_col.type_name NOT IN ('varchar', 'text') THEN
        RAISE EXCEPTION 'Tipo incompatível em public.comanda_payment_entries.%: esperado varchar/text, encontrado %.', v_col.column_name, v_col.type_name;
      END IF;
    ELSIF v_col.column_name IN ('status_updated_at', 'updated_at') THEN
      IF v_col.type_name <> 'int8' THEN
        RAISE EXCEPTION 'Tipo incompatível em public.comanda_payment_entries.%: esperado bigint, encontrado %.', v_col.column_name, v_col.type_name;
      END IF;
    END IF;
  END LOOP;

  -- 1.4 Backfill não-destrutivo exclusivo para registros anteriores à migração 019
  --     Preserva taxa histórica 0% sem inventar valores nem sobrescrever snapshots existentes.
  UPDATE public.comanda_payment_entries
     SET net_amount = amount,
         net_amount_cents = amount_cents,
         transaction_ref = COALESCE(transaction_ref, id),
         updated_at = COALESCE(updated_at, created_at)
   WHERE fee_percentage = 0
     AND fee_amount = 0
     AND fee_amount_cents = 0
     AND net_amount = 0
     AND net_amount_cents = 0
     AND amount_cents > 0;

  UPDATE public.comanda_payment_entries
     SET transaction_ref = COALESCE(transaction_ref, id),
         updated_at = COALESCE(updated_at, created_at)
   WHERE transaction_ref IS NULL OR updated_at IS NULL;

  -- 1.5 Constraints de domínio, limites contra overflow e integridade monetária
  --     (comparações em ::NUMERIC evitam overflow em casts ::BIGINT)
  -- 1.5.a Limites seguros (compatíveis com NUMERIC(12,2), BIGINT e Number.MAX_SAFE_INTEGER)
  SELECT c.contype, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_contype, v_convalidated, v_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'chk_comanda_payment_amount_bounds'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.comanda_payment_entries'::regclass;

  IF v_def IS NULL THEN
    ALTER TABLE public.comanda_payment_entries
      ADD CONSTRAINT chk_comanda_payment_amount_bounds
      CHECK (
        amount > 0
        AND amount <= 9999999999.99
        AND amount_cents > 0
        AND amount_cents::NUMERIC <= 999999999999
        AND fee_amount >= 0
        AND fee_amount <= 9999999999.99
        AND fee_amount_cents::NUMERIC <= 999999999999
        AND net_amount >= 0
        AND net_amount <= 9999999999.99
        AND net_amount_cents::NUMERIC <= 999999999999
      ) NOT VALID;
    ALTER TABLE public.comanda_payment_entries
      VALIDATE CONSTRAINT chk_comanda_payment_amount_bounds;
  ELSIF v_contype <> 'c' OR NOT v_convalidated
     OR regexp_replace(lower(v_def), '\s+', '', 'g') <>
        'check(((amount>(0)::numeric)and(amount<=9999999999.99)and(amount_cents>0)and((amount_cents)::numeric<=(''999999999999''::bigint)::numeric)and(fee_amount>=(0)::numeric)and(fee_amount<=9999999999.99)and((fee_amount_cents)::numeric<=(''999999999999''::bigint)::numeric)and(net_amount>=(0)::numeric)and(net_amount<=9999999999.99)and((net_amount_cents)::numeric<=(''999999999999''::bigint)::numeric)))'
  THEN
    RAISE EXCEPTION 'Constraint divergente public.comanda_payment_entries.chk_comanda_payment_amount_bounds (contype=%, validated=%, def=%).', v_contype, v_convalidated, v_def;
  END IF;

  -- 1.5.b Percentual de taxa [0..100]
  SELECT c.contype, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_contype, v_convalidated, v_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'chk_comanda_payment_fee_pct'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.comanda_payment_entries'::regclass;

  IF v_def IS NULL THEN
    ALTER TABLE public.comanda_payment_entries
      ADD CONSTRAINT chk_comanda_payment_fee_pct
      CHECK (fee_percentage >= 0 AND fee_percentage <= 100) NOT VALID;
    ALTER TABLE public.comanda_payment_entries
      VALIDATE CONSTRAINT chk_comanda_payment_fee_pct;
  ELSIF v_contype <> 'c' OR NOT v_convalidated
     OR regexp_replace(lower(v_def), '\s+', '', 'g') <>
        'check(((fee_percentage>=(0)::numeric)and(fee_percentage<=(100)::numeric)))'
  THEN
    RAISE EXCEPTION 'Constraint divergente public.comanda_payment_entries.chk_comanda_payment_fee_pct (contype=%, validated=%, def=%).', v_contype, v_convalidated, v_def;
  END IF;

  -- 1.5.c Não-negatividade e teto da taxa <= valor bruto
  SELECT c.contype, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_contype, v_convalidated, v_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'chk_comanda_payment_fee_nonneg'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.comanda_payment_entries'::regclass;

  IF v_def IS NULL THEN
    ALTER TABLE public.comanda_payment_entries
      ADD CONSTRAINT chk_comanda_payment_fee_nonneg
      CHECK (
        fee_amount >= 0
        AND fee_amount_cents >= 0
        AND fee_amount_cents <= amount_cents
        AND net_amount >= 0
        AND net_amount_cents >= 0
      ) NOT VALID;
    ALTER TABLE public.comanda_payment_entries
      VALIDATE CONSTRAINT chk_comanda_payment_fee_nonneg;
  ELSIF v_contype <> 'c' OR NOT v_convalidated
     OR regexp_replace(lower(v_def), '\s+', '', 'g') <>
        'check(((fee_amount>=(0)::numeric)and(fee_amount_cents>=0)and(fee_amount_cents<=amount_cents)and(net_amount>=(0)::numeric)and(net_amount_cents>=0)))'
  THEN
    RAISE EXCEPTION 'Constraint divergente public.comanda_payment_entries.chk_comanda_payment_fee_nonneg (contype=%, validated=%, def=%).', v_contype, v_convalidated, v_def;
  END IF;

  -- 1.5.d Coerência exata reais <-> centavos em NUMERIC (sem cast ::BIGINT propenso a overflow)
  SELECT c.contype, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_contype, v_convalidated, v_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'chk_comanda_payment_reais_cents_coherence'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.comanda_payment_entries'::regclass;

  IF v_def IS NULL THEN
    ALTER TABLE public.comanda_payment_entries
      ADD CONSTRAINT chk_comanda_payment_reais_cents_coherence
      CHECK (
        amount_cents::NUMERIC = ROUND(amount * 100.0, 0)
        AND fee_amount_cents::NUMERIC = ROUND(fee_amount * 100.0, 0)
        AND net_amount_cents::NUMERIC = ROUND(net_amount * 100.0, 0)
      ) NOT VALID;
    ALTER TABLE public.comanda_payment_entries
      VALIDATE CONSTRAINT chk_comanda_payment_reais_cents_coherence;
  ELSIF v_contype <> 'c' OR NOT v_convalidated
     OR regexp_replace(lower(v_def), '\s+', '', 'g') <>
        'check((((amount_cents)::numeric=round((amount*100.0),0))and((fee_amount_cents)::numeric=round((fee_amount*100.0),0))and((net_amount_cents)::numeric=round((net_amount*100.0),0))))'
  THEN
    RAISE EXCEPTION 'Constraint divergente public.comanda_payment_entries.chk_comanda_payment_reais_cents_coherence (contype=%, validated=%, def=%).', v_contype, v_convalidated, v_def;
  END IF;

  -- 1.5.e Saldo líquido = bruto - taxa em NUMERIC (sem overflow)
  SELECT c.contype, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_contype, v_convalidated, v_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'chk_comanda_payment_net_balance'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.comanda_payment_entries'::regclass;

  IF v_def IS NULL THEN
    ALTER TABLE public.comanda_payment_entries
      ADD CONSTRAINT chk_comanda_payment_net_balance
      CHECK (
        net_amount_cents::NUMERIC = amount_cents::NUMERIC - fee_amount_cents::NUMERIC
        AND net_amount = amount - fee_amount
      ) NOT VALID;
    ALTER TABLE public.comanda_payment_entries
      VALIDATE CONSTRAINT chk_comanda_payment_net_balance;
  ELSIF v_contype <> 'c' OR NOT v_convalidated
     OR regexp_replace(lower(v_def), '\s+', '', 'g') <>
        'check((((net_amount_cents)::numeric=((amount_cents)::numeric-(fee_amount_cents)::numeric))and(net_amount=(amount-fee_amount))))'
  THEN
    RAISE EXCEPTION 'Constraint divergente public.comanda_payment_entries.chk_comanda_payment_net_balance (contype=%, validated=%, def=%).', v_contype, v_convalidated, v_def;
  END IF;

  -- 1.5.f Arredondamento exato half-up em NUMERIC (idêntico a calculatePaymentModalityFee em basis points)
  SELECT c.contype, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_contype, v_convalidated, v_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'chk_comanda_payment_fee_rounding'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.comanda_payment_entries'::regclass;

  IF v_def IS NULL THEN
    ALTER TABLE public.comanda_payment_entries
      ADD CONSTRAINT chk_comanda_payment_fee_rounding
      CHECK (
        fee_amount_cents::NUMERIC = ROUND((amount_cents::NUMERIC * fee_percentage) / 100.0, 0)
      ) NOT VALID;
    ALTER TABLE public.comanda_payment_entries
      VALIDATE CONSTRAINT chk_comanda_payment_fee_rounding;
  ELSIF v_contype <> 'c' OR NOT v_convalidated
     OR regexp_replace(lower(v_def), '\s+', '', 'g') <>
        'check(((fee_amount_cents)::numeric=round((((amount_cents)::numeric*fee_percentage)/100.0),0)))'
  THEN
    RAISE EXCEPTION 'Constraint divergente public.comanda_payment_entries.chk_comanda_payment_fee_rounding (contype=%, validated=%, def=%).', v_contype, v_convalidated, v_def;
  END IF;

  -- 1.5.g Domínio de status de pagamento
  SELECT c.contype, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_contype, v_convalidated, v_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'chk_comanda_payment_status'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.comanda_payment_entries'::regclass;

  IF v_def IS NULL THEN
    ALTER TABLE public.comanda_payment_entries
      ADD CONSTRAINT chk_comanda_payment_status
      CHECK (payment_status IN ('confirmado', 'pendente', 'cancelado', 'estornado')) NOT VALID;
    ALTER TABLE public.comanda_payment_entries
      VALIDATE CONSTRAINT chk_comanda_payment_status;
  ELSIF v_contype <> 'c' OR NOT v_convalidated
     OR regexp_replace(lower(v_def), '\s+', '', 'g') !~
        '^check\(\(\(payment_status\)::text=any\(\(array\[(''confirmado''|''pendente''|''cancelado''|''estornado'')(::charactervarying|::text)?(,(''confirmado''|''pendente''|''cancelado''|''estornado'')(::charactervarying|::text)?){3}\]\)::text\[\]\)\)\)$'
     OR v_def NOT LIKE '%confirmado%'
     OR v_def NOT LIKE '%pendente%'
     OR v_def NOT LIKE '%cancelado%'
     OR v_def NOT LIKE '%estornado%'
  THEN
    RAISE EXCEPTION 'Constraint divergente public.comanda_payment_entries.chk_comanda_payment_status (contype=%, validated=%, def=%).', v_contype, v_convalidated, v_def;
  END IF;

  -- 1.6 Verifica duplicidades antes de criar o índice único (nunca apaga dados automaticamente)
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'uq_comanda_payment_entries_receipt_order'
      AND c.relkind = 'i'
  ) THEN
    SELECT COUNT(*)
      INTO v_dup_count
    FROM (
      SELECT receipt_id, entry_order
      FROM public.comanda_payment_entries
      GROUP BY receipt_id, entry_order
      HAVING COUNT(*) > 1
    ) dups;

    IF v_dup_count > 0 THEN
      RAISE EXCEPTION
        'Detectados % grupo(s) duplicado(s) em public.comanda_payment_entries (receipt_id, entry_order). Resolva manualmente antes de aplicar a migração 019.',
        v_dup_count;
    END IF;
  END IF;
END $$;

-- 1.7 Criação + validação estrutural estrita dos índices de `public.comanda_payment_entries`
DO $$
DECLARE
  v_idx RECORD;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'uq_comanda_payment_entries_receipt_order' AND c.relkind = 'i'
  ) THEN
    CREATE UNIQUE INDEX uq_comanda_payment_entries_receipt_order
      ON public.comanda_payment_entries (receipt_id, entry_order);
  END IF;

  SELECT i.indisunique, i.indisvalid, i.indisready, (i.indpred IS NULL) AS no_pred,
         am.amname, i.indrelid = 'public.comanda_payment_entries'::regclass AS right_tbl,
         (SELECT ARRAY_AGG(u.opt::int ORDER BY u.ord)
            FROM unnest(i.indoption::int2[]) WITH ORDINALITY AS u(opt, ord)) AS opts,
         (SELECT ARRAY_AGG(a.attname::TEXT ORDER BY u.ord)
            FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS u(attnum, ord)
            LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum) AS cols
    INTO v_idx
  FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_am am ON am.oid = c.relam
  WHERE n.nspname = 'public' AND c.relname = 'uq_comanda_payment_entries_receipt_order';

  IF v_idx IS NULL OR NOT v_idx.right_tbl OR NOT v_idx.indisunique OR NOT v_idx.indisvalid
     OR NOT v_idx.indisready OR NOT v_idx.no_pred OR v_idx.amname <> 'btree'
     OR v_idx.cols IS DISTINCT FROM ARRAY['receipt_id', 'entry_order']
     OR v_idx.opts IS DISTINCT FROM ARRAY[0, 0]
  THEN
    RAISE EXCEPTION 'Índice divergente public.uq_comanda_payment_entries_receipt_order (cols=%, unique=%, valid=%, opts=%).', v_idx.cols, v_idx.indisunique, v_idx.indisvalid, v_idx.opts;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'idx_comanda_payment_entries_kiosk_method_created' AND c.relkind = 'i'
  ) THEN
    CREATE INDEX idx_comanda_payment_entries_kiosk_method_created
      ON public.comanda_payment_entries (kiosk_id, payment_method, created_at DESC);
  END IF;

  SELECT i.indisunique, i.indisvalid, i.indisready, (i.indpred IS NULL) AS no_pred,
         am.amname, i.indrelid = 'public.comanda_payment_entries'::regclass AS right_tbl,
         (SELECT ARRAY_AGG(u.opt::int ORDER BY u.ord)
            FROM unnest(i.indoption::int2[]) WITH ORDINALITY AS u(opt, ord)) AS opts,
         (SELECT ARRAY_AGG(a.attname::TEXT ORDER BY u.ord)
            FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS u(attnum, ord)
            LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum) AS cols
    INTO v_idx
  FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_am am ON am.oid = c.relam
  WHERE n.nspname = 'public' AND c.relname = 'idx_comanda_payment_entries_kiosk_method_created';

  IF v_idx IS NULL OR NOT v_idx.right_tbl OR v_idx.indisunique OR NOT v_idx.indisvalid
     OR NOT v_idx.indisready OR NOT v_idx.no_pred OR v_idx.amname <> 'btree'
     OR v_idx.cols IS DISTINCT FROM ARRAY['kiosk_id', 'payment_method', 'created_at']
     OR v_idx.opts IS DISTINCT FROM ARRAY[0, 0, 3]
  THEN
    RAISE EXCEPTION 'Índice divergente public.idx_comanda_payment_entries_kiosk_method_created (cols=%, unique=%, valid=%, opts=%).', v_idx.cols, v_idx.indisunique, v_idx.indisvalid, v_idx.opts;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'idx_comanda_payment_entries_kiosk_status_created' AND c.relkind = 'i'
  ) THEN
    CREATE INDEX idx_comanda_payment_entries_kiosk_status_created
      ON public.comanda_payment_entries (kiosk_id, payment_status, created_at DESC);
  END IF;

  SELECT i.indisunique, i.indisvalid, i.indisready, (i.indpred IS NULL) AS no_pred,
         am.amname, i.indrelid = 'public.comanda_payment_entries'::regclass AS right_tbl,
         (SELECT ARRAY_AGG(u.opt::int ORDER BY u.ord)
            FROM unnest(i.indoption::int2[]) WITH ORDINALITY AS u(opt, ord)) AS opts,
         (SELECT ARRAY_AGG(a.attname::TEXT ORDER BY u.ord)
            FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS u(attnum, ord)
            LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum) AS cols
    INTO v_idx
  FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_am am ON am.oid = c.relam
  WHERE n.nspname = 'public' AND c.relname = 'idx_comanda_payment_entries_kiosk_status_created';

  IF v_idx IS NULL OR NOT v_idx.right_tbl OR v_idx.indisunique OR NOT v_idx.indisvalid
     OR NOT v_idx.indisready OR NOT v_idx.no_pred OR v_idx.amname <> 'btree'
     OR v_idx.cols IS DISTINCT FROM ARRAY['kiosk_id', 'payment_status', 'created_at']
     OR v_idx.opts IS DISTINCT FROM ARRAY[0, 0, 3]
  THEN
    RAISE EXCEPTION 'Índice divergente public.idx_comanda_payment_entries_kiosk_status_created (cols=%, unique=%, valid=%, opts=%).', v_idx.cols, v_idx.indisunique, v_idx.indisvalid, v_idx.opts;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 2. TABELA `public.kiosk_payment_modality_rates` (TAXAS POR QUIOSQUE)
-- ------------------------------------------------------------------------------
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
END $$;

-- Converte FK CASCADE prévia para RESTRICT e valida integralmente TODAS as colunas, PK (+ índice), FKs e CHECKs
DO $$
DECLARE
  v_missing_cols TEXT[];
  v_col RECORD;
  v_fk RECORD;
  v_fk_restrict_count INT;
  v_fk_total_count INT;
  v_pk RECORD;
  v_contype "char";
  v_convalidated BOOLEAN;
  v_def TEXT;
BEGIN
  -- Usa pg_catalog (não filtrado por privilégio) e valida TODAS as 7 colunas sem exceção
  SELECT ARRAY_AGG(req.col ORDER BY req.col)
    INTO v_missing_cols
  FROM unnest(ARRAY[
    'kiosk_id', 'modality', 'fee_percentage',
    'updated_by_operator_id', 'updated_by_name', 'created_at', 'updated_at'
  ]) AS req(col)
  LEFT JOIN pg_catalog.pg_attribute a
    ON a.attrelid = 'public.kiosk_payment_modality_rates'::regclass
   AND a.attname = req.col
   AND a.attnum > 0
   AND NOT a.attisdropped
  WHERE a.attname IS NULL;

  IF v_missing_cols IS NOT NULL THEN
    RAISE EXCEPTION 'Coluna(s) obrigatória(s) ausente(s) em public.kiosk_payment_modality_rates: %.', array_to_string(v_missing_cols, ', ');
  END IF;

  FOR v_col IN
    SELECT a.attname::TEXT AS column_name,
           t.typname::TEXT AS type_name,
           a.attnotnull AS is_not_null,
           CASE WHEN t.typname = 'varchar' AND a.atttypmod >= 4
                THEN a.atttypmod - 4 ELSE NULL END AS varchar_len,
           CASE WHEN t.typname = 'numeric' AND a.atttypmod >= 4
                THEN ((a.atttypmod - 4) >> 16) & 65535 ELSE NULL END AS numeric_precision,
           CASE WHEN t.typname = 'numeric' AND a.atttypmod >= 4
                THEN (a.atttypmod - 4) & 65535 ELSE NULL END AS numeric_scale
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    WHERE a.attrelid = 'public.kiosk_payment_modality_rates'::regclass
      AND a.attnum > 0
      AND NOT a.attisdropped
  LOOP
    IF v_col.column_name = 'kiosk_id' THEN
      IF v_col.type_name NOT IN ('varchar', 'text')
         OR NOT v_col.is_not_null
         OR (v_col.varchar_len IS NOT NULL AND v_col.varchar_len < 64)
      THEN
        RAISE EXCEPTION 'Definição incompatível em public.kiosk_payment_modality_rates.kiosk_id: type=%, not_null=%, len=%.', v_col.type_name, v_col.is_not_null, v_col.varchar_len;
      END IF;
    ELSIF v_col.column_name = 'modality' THEN
      IF v_col.type_name NOT IN ('varchar', 'text')
         OR NOT v_col.is_not_null
         OR (v_col.varchar_len IS NOT NULL AND v_col.varchar_len < 24)
      THEN
        RAISE EXCEPTION 'Definição incompatível em public.kiosk_payment_modality_rates.modality: type=%, not_null=%, len=%.', v_col.type_name, v_col.is_not_null, v_col.varchar_len;
      END IF;
    ELSIF v_col.column_name = 'fee_percentage' THEN
      IF v_col.type_name <> 'numeric'
         OR NOT v_col.is_not_null
         OR v_col.numeric_precision IS DISTINCT FROM 5
         OR v_col.numeric_scale IS DISTINCT FROM 2
      THEN
        RAISE EXCEPTION 'Definição incompatível em public.kiosk_payment_modality_rates.fee_percentage: type=%, not_null=%, precision=%, scale=% (esperado numeric(5,2) NOT NULL).', v_col.type_name, v_col.is_not_null, v_col.numeric_precision, v_col.numeric_scale;
      END IF;
    ELSIF v_col.column_name = 'updated_by_operator_id' THEN
      IF v_col.type_name NOT IN ('varchar', 'text')
         OR v_col.is_not_null
         OR (v_col.varchar_len IS NOT NULL AND v_col.varchar_len < 64)
      THEN
        RAISE EXCEPTION 'Definição incompatível em public.kiosk_payment_modality_rates.updated_by_operator_id: type=%, not_null=%, len=% (esperado varchar(>=64)/text NULL).', v_col.type_name, v_col.is_not_null, v_col.varchar_len;
      END IF;
    ELSIF v_col.column_name = 'updated_by_name' THEN
      IF v_col.type_name NOT IN ('varchar', 'text')
         OR v_col.is_not_null
         OR (v_col.varchar_len IS NOT NULL AND v_col.varchar_len < 160)
      THEN
        RAISE EXCEPTION 'Definição incompatível em public.kiosk_payment_modality_rates.updated_by_name: type=%, not_null=%, len=% (esperado varchar(>=160)/text NULL).', v_col.type_name, v_col.is_not_null, v_col.varchar_len;
      END IF;
    ELSIF v_col.column_name IN ('created_at', 'updated_at') THEN
      IF v_col.type_name <> 'int8' OR NOT v_col.is_not_null THEN
        RAISE EXCEPTION 'Definição incompatível em public.kiosk_payment_modality_rates.%: type=%, not_null=% (esperado bigint NOT NULL).', v_col.column_name, v_col.type_name, v_col.is_not_null;
      END IF;
    ELSE
      RAISE EXCEPTION 'Coluna inesperada encontrada em public.kiosk_payment_modality_rates: %.', v_col.column_name;
    END IF;
  END LOOP;

  -- Valida PRIMARY KEY e seu índice de suporte
  SELECT c.conname,
         c.convalidated,
         (SELECT ARRAY_AGG(a.attname::TEXT ORDER BY u.ord)
            FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
            JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum) AS pk_cols,
         i.indisunique,
         i.indisvalid,
         i.indisready
    INTO v_pk
  FROM pg_catalog.pg_constraint c
  LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.conindid
  WHERE c.contype = 'p'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.kiosk_payment_modality_rates'::regclass;

  IF v_pk IS NULL
     OR NOT v_pk.convalidated
     OR v_pk.pk_cols IS DISTINCT FROM ARRAY['kiosk_id', 'modality']
     OR NOT COALESCE(v_pk.indisunique, false)
     OR NOT COALESCE(v_pk.indisvalid, false)
     OR NOT COALESCE(v_pk.indisready, false)
  THEN
    RAISE EXCEPTION 'PRIMARY KEY divergente em public.kiosk_payment_modality_rates (cols=%, validated=%, idx_valid=%).', v_pk.pk_cols, v_pk.convalidated, v_pk.indisvalid;
  END IF;

  -- Valida TODAS as FKs que envolvam `kiosk_id` (independentemente da tabela referenciada)
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'fk_kiosk_payment_modality_rates_kiosk_restrict'
      AND c.connamespace = 'public'::regnamespace
      AND c.conrelid = 'public.kiosk_payment_modality_rates'::regclass
      AND c.contype <> 'f'
  ) THEN
    RAISE EXCEPTION 'Constraint divergente fk_kiosk_payment_modality_rates_kiosk_restrict já existe com tipo diferente de FOREIGN KEY.';
  END IF;

  v_fk_restrict_count := 0;
  FOR v_fk IN
    SELECT c.conname,
           c.confdeltype,
           c.convalidated,
           (SELECT ARRAY_AGG(a.attname::TEXT ORDER BY u.ord)
              FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
              JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum) AS src_cols,
           rn.nspname AS ref_schema,
           rc.relname AS ref_table,
           (SELECT ARRAY_AGG(af.attname::TEXT ORDER BY u.ord)
              FROM unnest(c.confkey) WITH ORDINALITY AS u(attnum, ord)
              JOIN pg_catalog.pg_attribute af ON af.attrelid = c.confrelid AND af.attnum = u.attnum) AS ref_cols
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class rc ON rc.oid = c.confrelid
    JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
    WHERE c.contype = 'f'
      AND c.connamespace = 'public'::regnamespace
      AND c.conrelid = 'public.kiosk_payment_modality_rates'::regclass
      AND EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = c.conrelid
          AND a.attname = 'kiosk_id'
          AND a.attnum = ANY(c.conkey)
      )
  LOOP
    IF v_fk.src_cols IS DISTINCT FROM ARRAY['kiosk_id']
       OR v_fk.ref_schema IS DISTINCT FROM 'public'
       OR v_fk.ref_table IS DISTINCT FROM 'kiosks'
       OR v_fk.ref_cols IS DISTINCT FROM ARRAY['id']
    THEN
      RAISE EXCEPTION
        'FK conflitante/incorreta em public.kiosk_payment_modality_rates.%: (%) -> %.%(%). Esperado (kiosk_id) -> public.kiosks(id).',
        v_fk.conname,
        array_to_string(v_fk.src_cols, ', '),
        v_fk.ref_schema,
        v_fk.ref_table,
        array_to_string(v_fk.ref_cols, ', ');
    END IF;

    IF v_fk.confdeltype <> 'r' THEN
      EXECUTE format('ALTER TABLE public.kiosk_payment_modality_rates DROP CONSTRAINT %I', v_fk.conname);
    ELSIF NOT v_fk.convalidated THEN
      RAISE EXCEPTION 'FK existente public.kiosk_payment_modality_rates.% está NOT VALID.', v_fk.conname;
    ELSE
      v_fk_restrict_count := v_fk_restrict_count + 1;
    END IF;
  END LOOP;

  IF v_fk_restrict_count > 1 THEN
    RAISE EXCEPTION
      'Detectadas % FKs RESTRICT duplicadas/conflitantes em public.kiosk_payment_modality_rates.kiosk_id (esperado exatamente 1).',
      v_fk_restrict_count;
  END IF;

  IF v_fk_restrict_count = 0 THEN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conname = 'fk_kiosk_payment_modality_rates_kiosk_restrict'
        AND connamespace = 'public'::regnamespace
        AND conrelid = 'public.kiosk_payment_modality_rates'::regclass
    ) THEN
      RAISE EXCEPTION 'Constraint divergente fk_kiosk_payment_modality_rates_kiosk_restrict já existe em public.kiosk_payment_modality_rates.';
    END IF;
    ALTER TABLE public.kiosk_payment_modality_rates
      ADD CONSTRAINT fk_kiosk_payment_modality_rates_kiosk_restrict
      FOREIGN KEY (kiosk_id) REFERENCES public.kiosks(id) ON DELETE RESTRICT NOT VALID;
    ALTER TABLE public.kiosk_payment_modality_rates
      VALIDATE CONSTRAINT fk_kiosk_payment_modality_rates_kiosk_restrict;
  END IF;

  SELECT COUNT(*)::INT
    INTO v_fk_total_count
  FROM pg_catalog.pg_constraint c
  WHERE c.contype = 'f'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.kiosk_payment_modality_rates'::regclass
    AND EXISTS (
      SELECT 1
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = c.conrelid
        AND a.attname = 'kiosk_id'
        AND a.attnum = ANY(c.conkey)
    );

  IF v_fk_total_count <> 1 THEN
    RAISE EXCEPTION
      'Estado inválido de FKs em public.kiosk_payment_modality_rates.kiosk_id: encontrados % vínculos FK (esperado exatamente 1).',
      v_fk_total_count;
  END IF;

  SELECT c.contype, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_contype, v_convalidated, v_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'chk_kiosk_payment_rate_modality'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.kiosk_payment_modality_rates'::regclass;

  IF v_def IS NULL THEN
    ALTER TABLE public.kiosk_payment_modality_rates
      ADD CONSTRAINT chk_kiosk_payment_rate_modality
      CHECK (modality IN ('credito', 'debito', 'pix', 'dinheiro')) NOT VALID;
    ALTER TABLE public.kiosk_payment_modality_rates
      VALIDATE CONSTRAINT chk_kiosk_payment_rate_modality;
  ELSIF v_contype <> 'c' OR NOT v_convalidated
     OR regexp_replace(lower(v_def), '\s+', '', 'g') !~
        '^check\(\(\(modality\)::text=any\(\(array\[(''credito''|''debito''|''pix''|''dinheiro'')(::charactervarying|::text)?(,(''credito''|''debito''|''pix''|''dinheiro'')(::charactervarying|::text)?){3}\]\)::text\[\]\)\)\)$'
     OR v_def NOT LIKE '%credito%' OR v_def NOT LIKE '%debito%' OR v_def NOT LIKE '%pix%' OR v_def NOT LIKE '%dinheiro%'
  THEN
    RAISE EXCEPTION 'Constraint divergente public.kiosk_payment_modality_rates.chk_kiosk_payment_rate_modality (contype=%, validated=%, def=%).', v_contype, v_convalidated, v_def;
  END IF;

  SELECT c.contype, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_contype, v_convalidated, v_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'chk_kiosk_payment_rate_pct'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.kiosk_payment_modality_rates'::regclass;

  IF v_def IS NULL THEN
    ALTER TABLE public.kiosk_payment_modality_rates
      ADD CONSTRAINT chk_kiosk_payment_rate_pct
      CHECK (fee_percentage >= 0 AND fee_percentage <= 100) NOT VALID;
    ALTER TABLE public.kiosk_payment_modality_rates
      VALIDATE CONSTRAINT chk_kiosk_payment_rate_pct;
  ELSIF v_contype <> 'c' OR NOT v_convalidated
     OR regexp_replace(lower(v_def), '\s+', '', 'g') <>
        'check(((fee_percentage>=(0)::numeric)and(fee_percentage<=(100)::numeric)))'
  THEN
    RAISE EXCEPTION 'Constraint divergente public.kiosk_payment_modality_rates.chk_kiosk_payment_rate_pct (contype=%, validated=%, def=%).', v_contype, v_convalidated, v_def;
  END IF;

  SELECT c.contype, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_contype, v_convalidated, v_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'chk_kiosk_payment_rate_timestamps'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.kiosk_payment_modality_rates'::regclass;

  IF v_def IS NULL THEN
    ALTER TABLE public.kiosk_payment_modality_rates
      ADD CONSTRAINT chk_kiosk_payment_rate_timestamps
      CHECK (created_at > 0 AND updated_at >= created_at) NOT VALID;
    ALTER TABLE public.kiosk_payment_modality_rates
      VALIDATE CONSTRAINT chk_kiosk_payment_rate_timestamps;
  ELSIF v_contype <> 'c' OR NOT v_convalidated
     OR regexp_replace(lower(v_def), '\s+', '', 'g') <>
        'check(((created_at>0)and(updated_at>=created_at)))'
  THEN
    RAISE EXCEPTION 'Constraint divergente public.kiosk_payment_modality_rates.chk_kiosk_payment_rate_timestamps (contype=%, validated=%, def=%).', v_contype, v_convalidated, v_def;
  END IF;
END $$;

-- 2.1 Privilégios mínimos idempotentes para `public.kiosk_payment_modality_rates`
--     (O runtime `praiapay_app` executa SELECT, SELECT ... FOR UPDATE e INSERT ... ON CONFLICT DO UPDATE;
--      não precisa de DELETE, TRUNCATE, REFERENCES ou TRIGGER. Zero privilégios para PUBLIC.)
DO $$
DECLARE
  v_rates_oid OID := 'public.kiosk_payment_modality_rates'::regclass;
  v_rates_owner_oid OID;
  v_app_role_oid OID;
  v_public_has_privs BOOLEAN := false;
  v_app_privs_ok BOOLEAN := false;
BEGIN
  SELECT c.relowner
    INTO v_rates_owner_oid
  FROM pg_catalog.pg_class c
  WHERE c.oid = v_rates_oid;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
    WHERE c.oid = v_rates_oid
      AND acl.grantee = 0
  )
    INTO v_public_has_privs;

  IF v_public_has_privs THEN
    REVOKE ALL ON TABLE public.kiosk_payment_modality_rates FROM PUBLIC;
    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class c
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
      WHERE c.oid = v_rates_oid
        AND acl.grantee = 0
    )
      INTO v_public_has_privs;

    IF v_public_has_privs THEN
      RAISE EXCEPTION 'Falha na verificação final: PUBLIC ainda possui privilégios sobre public.kiosk_payment_modality_rates.';
    END IF;
  END IF;

  SELECT oid
    INTO v_app_role_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'praiapay_app';

  IF v_app_role_oid IS NOT NULL AND v_rates_owner_oid IS DISTINCT FROM v_app_role_oid THEN
    v_app_privs_ok := (
      pg_catalog.has_table_privilege('praiapay_app', v_rates_oid, 'SELECT')
      AND pg_catalog.has_table_privilege('praiapay_app', v_rates_oid, 'INSERT')
      AND pg_catalog.has_table_privilege('praiapay_app', v_rates_oid, 'UPDATE')
      AND NOT pg_catalog.has_table_privilege('praiapay_app', v_rates_oid, 'DELETE')
      AND NOT pg_catalog.has_table_privilege('praiapay_app', v_rates_oid, 'TRUNCATE')
      AND NOT pg_catalog.has_table_privilege('praiapay_app', v_rates_oid, 'REFERENCES')
      AND NOT pg_catalog.has_table_privilege('praiapay_app', v_rates_oid, 'TRIGGER')
    );

    IF NOT v_app_privs_ok THEN
      REVOKE ALL ON TABLE public.kiosk_payment_modality_rates FROM praiapay_app;
      GRANT SELECT, INSERT, UPDATE ON TABLE public.kiosk_payment_modality_rates TO praiapay_app;

      IF NOT pg_catalog.has_table_privilege('praiapay_app', v_rates_oid, 'SELECT')
         OR NOT pg_catalog.has_table_privilege('praiapay_app', v_rates_oid, 'INSERT')
         OR NOT pg_catalog.has_table_privilege('praiapay_app', v_rates_oid, 'UPDATE')
         OR pg_catalog.has_table_privilege('praiapay_app', v_rates_oid, 'DELETE')
         OR pg_catalog.has_table_privilege('praiapay_app', v_rates_oid, 'TRUNCATE')
         OR pg_catalog.has_table_privilege('praiapay_app', v_rates_oid, 'REFERENCES')
         OR pg_catalog.has_table_privilege('praiapay_app', v_rates_oid, 'TRIGGER')
      THEN
        RAISE EXCEPTION 'Falha na verificação final de privilégios mínimos de praiapay_app sobre public.kiosk_payment_modality_rates (esperado SELECT, INSERT, UPDATE apenas).';
      END IF;
    END IF;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 3. TABELA `public.financial_rate_change_history` (AUDITORIA IMUTÁVEL)
-- ------------------------------------------------------------------------------
DO $$
BEGIN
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
END $$;

-- Converte FK CASCADE prévia para RESTRICT e valida integralmente TODAS as colunas, PK (+ índice), FKs, CHECKs e índice
DO $$
DECLARE
  v_missing_cols TEXT[];
  v_col RECORD;
  v_fk RECORD;
  v_fk_restrict_count INT;
  v_fk_total_count INT;
  v_pk RECORD;
  v_contype "char";
  v_convalidated BOOLEAN;
  v_def TEXT;
  v_idx RECORD;
  v_table_already_audit_owned BOOLEAN := false;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE c.oid = 'public.financial_rate_change_history'::regclass
      AND r.rolname = 'praiapay_audit_owner'
  ) INTO v_table_already_audit_owned;

  -- Usa pg_catalog (não filtrado por privilégio) e valida TODAS as 8 colunas sem exceção
  SELECT ARRAY_AGG(req.col ORDER BY req.col)
    INTO v_missing_cols
  FROM unnest(ARRAY[
    'id', 'kiosk_id', 'modality',
    'previous_fee_percentage', 'new_fee_percentage',
    'changed_by_operator_id', 'changed_by_name', 'created_at'
  ]) AS req(col)
  LEFT JOIN pg_catalog.pg_attribute a
    ON a.attrelid = 'public.financial_rate_change_history'::regclass
   AND a.attname = req.col
   AND a.attnum > 0
   AND NOT a.attisdropped
  WHERE a.attname IS NULL;

  IF v_missing_cols IS NOT NULL THEN
    RAISE EXCEPTION 'Coluna(s) obrigatória(s) ausente(s) em public.financial_rate_change_history: %.', array_to_string(v_missing_cols, ', ');
  END IF;

  FOR v_col IN
    SELECT a.attname::TEXT AS column_name,
           t.typname::TEXT AS type_name,
           a.attnotnull AS is_not_null,
           CASE WHEN t.typname = 'varchar' AND a.atttypmod >= 4
                THEN a.atttypmod - 4 ELSE NULL END AS varchar_len,
           CASE WHEN t.typname = 'numeric' AND a.atttypmod >= 4
                THEN ((a.atttypmod - 4) >> 16) & 65535 ELSE NULL END AS numeric_precision,
           CASE WHEN t.typname = 'numeric' AND a.atttypmod >= 4
                THEN (a.atttypmod - 4) & 65535 ELSE NULL END AS numeric_scale
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    WHERE a.attrelid = 'public.financial_rate_change_history'::regclass
      AND a.attnum > 0
      AND NOT a.attisdropped
  LOOP
    IF v_col.column_name IN ('id', 'kiosk_id') THEN
      IF v_col.type_name NOT IN ('varchar', 'text')
         OR NOT v_col.is_not_null
         OR (v_col.varchar_len IS NOT NULL AND v_col.varchar_len < 64)
      THEN
        RAISE EXCEPTION 'Definição incompatível em public.financial_rate_change_history.%: type=%, not_null=%, len=%.', v_col.column_name, v_col.type_name, v_col.is_not_null, v_col.varchar_len;
      END IF;
    ELSIF v_col.column_name = 'modality' THEN
      IF v_col.type_name NOT IN ('varchar', 'text')
         OR NOT v_col.is_not_null
         OR (v_col.varchar_len IS NOT NULL AND v_col.varchar_len < 24)
      THEN
        RAISE EXCEPTION 'Definição incompatível em public.financial_rate_change_history.modality: type=%, not_null=%, len=%.', v_col.type_name, v_col.is_not_null, v_col.varchar_len;
      END IF;
    ELSIF v_col.column_name IN ('previous_fee_percentage', 'new_fee_percentage') THEN
      IF v_col.type_name <> 'numeric'
         OR NOT v_col.is_not_null
         OR v_col.numeric_precision IS DISTINCT FROM 5
         OR v_col.numeric_scale IS DISTINCT FROM 2
      THEN
        RAISE EXCEPTION 'Definição incompatível em public.financial_rate_change_history.%: type=%, not_null=%, precision=%, scale=% (esperado numeric(5,2) NOT NULL).', v_col.column_name, v_col.type_name, v_col.is_not_null, v_col.numeric_precision, v_col.numeric_scale;
      END IF;
    ELSIF v_col.column_name = 'changed_by_operator_id' THEN
      IF v_col.type_name NOT IN ('varchar', 'text')
         OR v_col.is_not_null
         OR (v_col.varchar_len IS NOT NULL AND v_col.varchar_len < 64)
      THEN
        RAISE EXCEPTION 'Definição incompatível em public.financial_rate_change_history.changed_by_operator_id: type=%, not_null=%, len=% (esperado varchar(>=64)/text NULL).', v_col.type_name, v_col.is_not_null, v_col.varchar_len;
      END IF;
    ELSIF v_col.column_name = 'changed_by_name' THEN
      IF v_col.type_name NOT IN ('varchar', 'text')
         OR v_col.is_not_null
         OR (v_col.varchar_len IS NOT NULL AND v_col.varchar_len < 160)
      THEN
        RAISE EXCEPTION 'Definição incompatível em public.financial_rate_change_history.changed_by_name: type=%, not_null=%, len=% (esperado varchar(>=160)/text NULL).', v_col.type_name, v_col.is_not_null, v_col.varchar_len;
      END IF;
    ELSIF v_col.column_name = 'created_at' THEN
      IF v_col.type_name <> 'int8' OR NOT v_col.is_not_null THEN
        RAISE EXCEPTION 'Definição incompatível em public.financial_rate_change_history.created_at: type=%, not_null=% (esperado bigint NOT NULL).', v_col.type_name, v_col.is_not_null;
      END IF;
    ELSE
      RAISE EXCEPTION 'Coluna inesperada encontrada em public.financial_rate_change_history: %.', v_col.column_name;
    END IF;
  END LOOP;

  -- Valida PRIMARY KEY e seu índice de suporte
  SELECT c.conname,
         c.convalidated,
         (SELECT ARRAY_AGG(a.attname::TEXT ORDER BY u.ord)
            FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
            JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum) AS pk_cols,
         i.indisunique,
         i.indisvalid,
         i.indisready
    INTO v_pk
  FROM pg_catalog.pg_constraint c
  LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.conindid
  WHERE c.contype = 'p'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.financial_rate_change_history'::regclass;

  IF v_pk IS NULL
     OR NOT v_pk.convalidated
     OR v_pk.pk_cols IS DISTINCT FROM ARRAY['id']
     OR NOT COALESCE(v_pk.indisunique, false)
     OR NOT COALESCE(v_pk.indisvalid, false)
     OR NOT COALESCE(v_pk.indisready, false)
  THEN
    RAISE EXCEPTION 'PRIMARY KEY divergente em public.financial_rate_change_history (cols=%, validated=%, idx_valid=%).', v_pk.pk_cols, v_pk.convalidated, v_pk.indisvalid;
  END IF;

  -- Valida TODAS as FKs que envolvam `kiosk_id` (independentemente da tabela referenciada)
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'fk_financial_rate_hist_kiosk_restrict'
      AND c.connamespace = 'public'::regnamespace
      AND c.conrelid = 'public.financial_rate_change_history'::regclass
      AND c.contype <> 'f'
  ) THEN
    RAISE EXCEPTION 'Constraint divergente fk_financial_rate_hist_kiosk_restrict já existe com tipo diferente de FOREIGN KEY.';
  END IF;

  v_fk_restrict_count := 0;
  FOR v_fk IN
    SELECT c.conname,
           c.confdeltype,
           c.convalidated,
           (SELECT ARRAY_AGG(a.attname::TEXT ORDER BY u.ord)
              FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
              JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum) AS src_cols,
           rn.nspname AS ref_schema,
           rc.relname AS ref_table,
           (SELECT ARRAY_AGG(af.attname::TEXT ORDER BY u.ord)
              FROM unnest(c.confkey) WITH ORDINALITY AS u(attnum, ord)
              JOIN pg_catalog.pg_attribute af ON af.attrelid = c.confrelid AND af.attnum = u.attnum) AS ref_cols
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class rc ON rc.oid = c.confrelid
    JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
    WHERE c.contype = 'f'
      AND c.connamespace = 'public'::regnamespace
      AND c.conrelid = 'public.financial_rate_change_history'::regclass
      AND EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = c.conrelid
          AND a.attname = 'kiosk_id'
          AND a.attnum = ANY(c.conkey)
      )
  LOOP
    IF v_fk.src_cols IS DISTINCT FROM ARRAY['kiosk_id']
       OR v_fk.ref_schema IS DISTINCT FROM 'public'
       OR v_fk.ref_table IS DISTINCT FROM 'kiosks'
       OR v_fk.ref_cols IS DISTINCT FROM ARRAY['id']
    THEN
      RAISE EXCEPTION
        'FK conflitante/incorreta em public.financial_rate_change_history.%: (%) -> %.%(%). Esperado (kiosk_id) -> public.kiosks(id).',
        v_fk.conname,
        array_to_string(v_fk.src_cols, ', '),
        v_fk.ref_schema,
        v_fk.ref_table,
        array_to_string(v_fk.ref_cols, ', ');
    END IF;

    IF v_fk.confdeltype <> 'r' THEN
      IF v_table_already_audit_owned THEN
        RAISE EXCEPTION 'FK divergente public.financial_rate_change_history.% não é ON DELETE RESTRICT.', v_fk.conname;
      END IF;
      EXECUTE format('ALTER TABLE public.financial_rate_change_history DROP CONSTRAINT %I', v_fk.conname);
    ELSIF NOT v_fk.convalidated THEN
      RAISE EXCEPTION 'FK existente public.financial_rate_change_history.% está NOT VALID.', v_fk.conname;
    ELSE
      v_fk_restrict_count := v_fk_restrict_count + 1;
    END IF;
  END LOOP;

  IF v_fk_restrict_count > 1 THEN
    RAISE EXCEPTION
      'Detectadas % FKs RESTRICT duplicadas/conflitantes em public.financial_rate_change_history.kiosk_id (esperado exatamente 1).',
      v_fk_restrict_count;
  END IF;

  IF v_fk_restrict_count = 0 THEN
    IF v_table_already_audit_owned THEN
      RAISE EXCEPTION 'FK obrigatória fk_financial_rate_hist_kiosk_restrict ausente em public.financial_rate_change_history (já pertencente a praiapay_audit_owner).';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conname = 'fk_financial_rate_hist_kiosk_restrict'
        AND connamespace = 'public'::regnamespace
        AND conrelid = 'public.financial_rate_change_history'::regclass
    ) THEN
      RAISE EXCEPTION 'Constraint divergente fk_financial_rate_hist_kiosk_restrict já existe em public.financial_rate_change_history.';
    END IF;
    ALTER TABLE public.financial_rate_change_history
      ADD CONSTRAINT fk_financial_rate_hist_kiosk_restrict
      FOREIGN KEY (kiosk_id) REFERENCES public.kiosks(id) ON DELETE RESTRICT NOT VALID;
    ALTER TABLE public.financial_rate_change_history
      VALIDATE CONSTRAINT fk_financial_rate_hist_kiosk_restrict;
  END IF;

  SELECT COUNT(*)::INT
    INTO v_fk_total_count
  FROM pg_catalog.pg_constraint c
  WHERE c.contype = 'f'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.financial_rate_change_history'::regclass
    AND EXISTS (
      SELECT 1
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = c.conrelid
        AND a.attname = 'kiosk_id'
        AND a.attnum = ANY(c.conkey)
    );

  IF v_fk_total_count <> 1 THEN
    RAISE EXCEPTION
      'Estado inválido de FKs em public.financial_rate_change_history.kiosk_id: encontrados % vínculos FK (esperado exatamente 1).',
      v_fk_total_count;
  END IF;

  SELECT c.contype, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_contype, v_convalidated, v_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'chk_financial_rate_hist_id_nonempty'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.financial_rate_change_history'::regclass;

  IF v_def IS NULL THEN
    ALTER TABLE public.financial_rate_change_history
      ADD CONSTRAINT chk_financial_rate_hist_id_nonempty
      CHECK (char_length(btrim(id)) > 0) NOT VALID;
    ALTER TABLE public.financial_rate_change_history
      VALIDATE CONSTRAINT chk_financial_rate_hist_id_nonempty;
  ELSIF v_contype <> 'c' OR NOT v_convalidated
     OR regexp_replace(lower(v_def), '\s+', '', 'g') !~ '^check\(\(char_length\(btrim\(\(id\)::text\)\)>0\)\)$'
  THEN
    RAISE EXCEPTION 'Constraint divergente public.financial_rate_change_history.chk_financial_rate_hist_id_nonempty (contype=%, validated=%, def=%).', v_contype, v_convalidated, v_def;
  END IF;

  SELECT c.contype, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_contype, v_convalidated, v_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'chk_financial_rate_hist_modality'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.financial_rate_change_history'::regclass;

  IF v_def IS NULL THEN
    ALTER TABLE public.financial_rate_change_history
      ADD CONSTRAINT chk_financial_rate_hist_modality
      CHECK (modality IN ('credito', 'debito', 'pix', 'dinheiro')) NOT VALID;
    ALTER TABLE public.financial_rate_change_history
      VALIDATE CONSTRAINT chk_financial_rate_hist_modality;
  ELSIF v_contype <> 'c' OR NOT v_convalidated
     OR regexp_replace(lower(v_def), '\s+', '', 'g') !~
        '^check\(\(\(modality\)::text=any\(\(array\[(''credito''|''debito''|''pix''|''dinheiro'')(::charactervarying|::text)?(,(''credito''|''debito''|''pix''|''dinheiro'')(::charactervarying|::text)?){3}\]\)::text\[\]\)\)\)$'
     OR v_def NOT LIKE '%credito%' OR v_def NOT LIKE '%debito%' OR v_def NOT LIKE '%pix%' OR v_def NOT LIKE '%dinheiro%'
  THEN
    RAISE EXCEPTION 'Constraint divergente public.financial_rate_change_history.chk_financial_rate_hist_modality (contype=%, validated=%, def=%).', v_contype, v_convalidated, v_def;
  END IF;

  SELECT c.contype, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_contype, v_convalidated, v_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'chk_financial_rate_hist_pct'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.financial_rate_change_history'::regclass;

  IF v_def IS NULL THEN
    ALTER TABLE public.financial_rate_change_history
      ADD CONSTRAINT chk_financial_rate_hist_pct
      CHECK (
        previous_fee_percentage >= 0 AND previous_fee_percentage <= 100
        AND new_fee_percentage >= 0 AND new_fee_percentage <= 100
      ) NOT VALID;
    ALTER TABLE public.financial_rate_change_history
      VALIDATE CONSTRAINT chk_financial_rate_hist_pct;
  ELSIF v_contype <> 'c' OR NOT v_convalidated
     OR regexp_replace(lower(v_def), '\s+', '', 'g') <>
        'check(((previous_fee_percentage>=(0)::numeric)and(previous_fee_percentage<=(100)::numeric)and(new_fee_percentage>=(0)::numeric)and(new_fee_percentage<=(100)::numeric)))'
  THEN
    RAISE EXCEPTION 'Constraint divergente public.financial_rate_change_history.chk_financial_rate_hist_pct (contype=%, validated=%, def=%).', v_contype, v_convalidated, v_def;
  END IF;

  SELECT c.contype, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_contype, v_convalidated, v_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'chk_financial_rate_hist_created_pos'
    AND c.connamespace = 'public'::regnamespace
    AND c.conrelid = 'public.financial_rate_change_history'::regclass;

  IF v_def IS NULL THEN
    ALTER TABLE public.financial_rate_change_history
      ADD CONSTRAINT chk_financial_rate_hist_created_pos
      CHECK (created_at > 0) NOT VALID;
    ALTER TABLE public.financial_rate_change_history
      VALIDATE CONSTRAINT chk_financial_rate_hist_created_pos;
  ELSIF v_contype <> 'c' OR NOT v_convalidated
     OR regexp_replace(lower(v_def), '\s+', '', 'g') <> 'check((created_at>0))'
  THEN
    RAISE EXCEPTION 'Constraint divergente public.financial_rate_change_history.chk_financial_rate_hist_created_pos (contype=%, validated=%, def=%).', v_contype, v_convalidated, v_def;
  END IF;

  -- Checagem de catálogo evita exigir ownership em reexecução idempotente por migrador não-superusuário
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'idx_financial_rate_change_history_kiosk_created'
      AND c.relkind = 'i'
  ) THEN
    CREATE INDEX idx_financial_rate_change_history_kiosk_created
      ON public.financial_rate_change_history (kiosk_id, created_at DESC);
  END IF;

  SELECT i.indisunique, i.indisvalid, i.indisready, (i.indpred IS NULL) AS no_pred,
         am.amname, i.indrelid = 'public.financial_rate_change_history'::regclass AS right_tbl,
         (SELECT ARRAY_AGG(u.opt::int ORDER BY u.ord)
            FROM unnest(i.indoption::int2[]) WITH ORDINALITY AS u(opt, ord)) AS opts,
         (SELECT ARRAY_AGG(a.attname::TEXT ORDER BY u.ord)
            FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS u(attnum, ord)
            LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum) AS cols
    INTO v_idx
  FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_am am ON am.oid = c.relam
  WHERE n.nspname = 'public' AND c.relname = 'idx_financial_rate_change_history_kiosk_created';

  IF v_idx IS NULL OR NOT v_idx.right_tbl OR v_idx.indisunique OR NOT v_idx.indisvalid
     OR NOT v_idx.indisready OR NOT v_idx.no_pred OR v_idx.amname <> 'btree'
     OR v_idx.cols IS DISTINCT FROM ARRAY['kiosk_id', 'created_at']
     OR v_idx.opts IS DISTINCT FROM ARRAY[0, 3]
  THEN
    RAISE EXCEPTION 'Índice divergente public.idx_financial_rate_change_history_kiosk_created (cols=%, unique=%, valid=%, opts=%).', v_idx.cols, v_idx.indisunique, v_idx.indisvalid, v_idx.opts;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 4. IMUTABILIDADE EM DUPLA CAMADA PARA `public.financial_rate_change_history`
--    (Role NOLOGIN proprietária + CREATE temporário com revogação segura +
--     Grants mínimos + Triggers/Função validados + Auditoria de atributos)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_server_version_num INT := COALESCE(pg_catalog.current_setting('server_version_num', true)::INT, 0);
  v_is_super BOOLEAN := false;
  v_can_create_role BOOLEAN := false;
  v_audit_role_oid OID;
  v_table_owner_oid OID;
  v_func_oid OID;
  v_func_owner_oid OID;
  v_func_meta RECORD;
  v_trg RECORD;
  v_had_set_priv BOOLEAN := false;
  v_had_inherit_priv BOOLEAN := false;
  v_had_self_grant BOOLEAN := false;
  v_granted_temp_membership BOOLEAN := false;
  v_granted_temp_create BOOLEAN := false;
  v_has_direct_create BOOLEAN := false;
  v_create_grantors TEXT;
  v_app_role_oid OID;
  v_app_is_super BOOLEAN := false;
  v_app_can_create_role BOOLEAN := false;
  v_app_can_create_db BOOLEAN := false;
  v_app_bypass_rls BOOLEAN := false;
  v_app_has_admin BOOLEAN := false;
  v_migrator_has_admin BOOLEAN := false;
  v_migrator_oid OID;
  v_public_has_public_privs BOOLEAN := false;
  v_fn_matches BOOLEAN := false;
  v_trg_imm_ok BOOLEAN := false;
  v_trg_trunc_ok BOOLEAN := false;
  v_app_audit_privs_ok BOOLEAN := true;
  v_audit_already_hardened BOOLEAN := false;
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
  v_fn_sql TEXT;
BEGIN
  v_fn_sql := format(
    'CREATE OR REPLACE FUNCTION public.prevent_financial_rate_history_mutation() RETURNS TRIGGER LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public AS %L',
    v_fn_body
  );

  -- 4.1 Criação idempotente da role NOLOGIN proprietária da auditoria financeira
  SELECT r.oid, COALESCE(r.rolsuper, false), COALESCE(r.rolcreaterole, false)
    INTO v_migrator_oid, v_is_super, v_can_create_role
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = current_user;

  SELECT oid INTO v_audit_role_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'praiapay_audit_owner';

  IF v_audit_role_oid IS NULL THEN
    IF NOT v_is_super AND NOT v_can_create_role THEN
      RAISE EXCEPTION
        'O usuário migrador (%) não possui permissão CREATEROLE/SUPERUSER para criar a role NOLOGIN praiapay_audit_owner.',
        current_user;
    END IF;
    CREATE ROLE praiapay_audit_owner
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;
    SELECT oid INTO v_audit_role_oid
    FROM pg_catalog.pg_roles
    WHERE rolname = 'praiapay_audit_owner';
  END IF;

  -- Garante que a role proprietária permaneça NOLOGIN e sem privilégios administrativos
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles
    WHERE oid = v_audit_role_oid
      AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION
      'Violação de segurança detectada: praiapay_audit_owner não pode possuir LOGIN, SUPERUSER, CREATEDB, CREATEROLE ou BYPASSRLS.';
  END IF;

  -- Garante explicitamente USAGE no schema public (não emite WARNING se já concedido; falha se faltar WITH GRANT OPTION)
  IF NOT pg_catalog.has_schema_privilege('praiapay_audit_owner', 'public', 'USAGE') THEN
    GRANT USAGE ON SCHEMA public TO praiapay_audit_owner;
    IF NOT pg_catalog.has_schema_privilege('praiapay_audit_owner', 'public', 'USAGE') THEN
      RAISE EXCEPTION
        'Não foi possível conceder USAGE no schema public para praiapay_audit_owner. O migrador (%) precisa ser owner de public, possuir WITH GRANT OPTION em USAGE ON SCHEMA public, ou ser SUPERUSER.',
        current_user;
    END IF;
  END IF;

  -- 4.2 Valida que `praiapay_app` NÃO possui vínculo nem caminho de ADMIN OPTION sobre `praiapay_audit_owner`
  SELECT r.oid,
         COALESCE(r.rolsuper, false),
         COALESCE(r.rolcreaterole, false),
         COALESCE(r.rolcreatedb, false),
         COALESCE(r.rolbypassrls, false)
    INTO v_app_role_oid, v_app_is_super, v_app_can_create_role, v_app_can_create_db, v_app_bypass_rls
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = 'praiapay_app';

  IF v_app_role_oid IS NOT NULL THEN
    IF v_app_is_super THEN
      RAISE EXCEPTION
        'Violação de segurança detectada: a role praiapay_app possui SUPERUSER e anula a imutabilidade da auditoria.';
    END IF;

    IF pg_catalog.pg_has_role('praiapay_app', 'praiapay_audit_owner', 'MEMBER') THEN
      RAISE EXCEPTION
        'Violação de segurança detectada: a role praiapay_app NÃO pode ser membro (direto ou indireto) de praiapay_audit_owner.';
    END IF;

    WITH RECURSIVE app_roles AS (
      SELECT r.oid AS role_oid
      FROM pg_catalog.pg_roles r
      WHERE r.oid = v_app_role_oid
      UNION
      SELECT am.roleid
      FROM pg_catalog.pg_auth_members am
      JOIN app_roles ar ON ar.role_oid = am.member
    )
    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_auth_members am
      JOIN app_roles ar ON ar.role_oid = am.member
      WHERE am.roleid = v_audit_role_oid
        AND am.admin_option = true
    )
      INTO v_app_has_admin;

    IF v_app_has_admin THEN
      RAISE EXCEPTION
        'Violação de segurança detectada: a role praiapay_app possui ADMIN OPTION (direto ou indireto) sobre praiapay_audit_owner.';
    END IF;

    IF v_app_can_create_role THEN
      IF v_server_version_num < 160000 THEN
        RAISE WARNING
          'RISCO CRÍTICO DE SEGURANÇA (PostgreSQL % < 16): praiapay_app possui CREATEROLE. Nesta versão, CREATEROLE permite executar ALTER ROLE praiapay_audit_owner LOGIN/PASSWORD e contornar a proteção da auditoria. Remova CREATEROLE como pré-requisito operacional separado autorizado: ALTER ROLE praiapay_app NOCREATEROLE;',
          pg_catalog.current_setting('server_version', true);
      ELSE
        RAISE WARNING
          'AVISO DE PRIVILÉGIO EXCESSIVO (PostgreSQL % >= 16): praiapay_app possui CREATEROLE. Embora não possa alterar praiapay_audit_owner criada por outra role (sem ADMIN OPTION), recomenda-se remover CREATEROLE como pré-requisito operacional separado autorizado: ALTER ROLE praiapay_app NOCREATEROLE;',
          pg_catalog.current_setting('server_version', true);
      END IF;
    END IF;

    IF v_app_can_create_db THEN
      RAISE WARNING
        'AVISO DE PRIVILÉGIO EXCESSIVO: praiapay_app possui CREATEDB. Recomenda-se remover como pré-requisito operacional separado autorizado: ALTER ROLE praiapay_app NOCREATEDB;';
    END IF;

    IF v_app_bypass_rls THEN
      RAISE WARNING
        'AVISO DE PRIVILÉGIO EXCESSIVO: praiapay_app possui BYPASSRLS. Recomenda-se revisar em operação separada autorizada.';
    END IF;
  END IF;

  -- 4.3 Concessão temporária de INHERIT/SET ao migrador não-superusuário (PG 16+)
  --     e de CREATE no schema public à role proprietária apenas quando necessário, com revogação garantida.
  SELECT c.relowner INTO v_table_owner_oid
  FROM pg_catalog.pg_class c
  WHERE c.oid = 'public.financial_rate_change_history'::regclass;

  SELECT p.oid, p.proowner
    INTO v_func_oid, v_func_owner_oid
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'prevent_financial_rate_history_mutation'
    AND p.pronargs = 0;

  -- Verifica antecipadamente via pg_catalog se os objetos de auditoria JÁ foram pré-criados
  -- e endurecidos pelo DBA (Opção A). Quando 100% canônicos, dispensa ADMIN OPTION,
  -- INHERIT/SET temporários, CREATE e WITH GRANT OPTION no migrador IAM.
  IF v_func_oid IS NOT NULL
     AND v_table_owner_oid = v_audit_role_oid
     AND v_func_owner_oid = v_audit_role_oid
  THEN
    SELECT p.oid, p.proowner, p.prorettype, p.proretset, p.pronargs, p.provolatile,
           l.lanname, p.prosecdef, p.proconfig, p.prosrc
      INTO v_func_meta
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    WHERE p.oid = v_func_oid;

    v_fn_matches := (
      v_func_meta.prorettype = 'trigger'::regtype
      AND NOT v_func_meta.proretset
      AND v_func_meta.pronargs = 0
      AND v_func_meta.lanname = 'plpgsql'
      AND NOT v_func_meta.prosecdef
      AND v_func_meta.provolatile = 'v'
      AND COALESCE(v_func_meta.proconfig, ARRAY[]::TEXT[]) @> ARRAY['search_path=pg_catalog, public']
      AND regexp_replace(v_func_meta.prosrc, '\s+', '', 'g') = regexp_replace(v_fn_body, '\s+', '', 'g')
    );

    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_trigger t
      WHERE t.tgname = 'trg_financial_rate_history_immutable'
        AND t.tgrelid = 'public.financial_rate_change_history'::regclass
        AND NOT t.tgisinternal
        AND t.tgtype = 27
        AND t.tgenabled = 'O'
        AND t.tgfoid = v_func_oid
        AND t.tgqual IS NULL
        AND t.tgnargs = 0
        AND NOT t.tgdeferrable
        AND NOT t.tginitdeferred
        AND t.tgconstraint = 0
    ) INTO v_trg_imm_ok;

    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_trigger t
      WHERE t.tgname = 'trg_financial_rate_history_no_truncate'
        AND t.tgrelid = 'public.financial_rate_change_history'::regclass
        AND NOT t.tgisinternal
        AND t.tgtype = 34
        AND t.tgenabled = 'O'
        AND t.tgfoid = v_func_oid
        AND t.tgqual IS NULL
        AND t.tgnargs = 0
        AND NOT t.tgdeferrable
        AND NOT t.tginitdeferred
        AND t.tgconstraint = 0
    ) INTO v_trg_trunc_ok;

    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class c
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
      WHERE c.oid = 'public.financial_rate_change_history'::regclass
        AND acl.grantee = 0
    ) OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc p
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
      WHERE p.oid = v_func_oid
        AND acl.grantee = 0
    ) INTO v_public_has_public_privs;

    IF v_app_role_oid IS NOT NULL THEN
      v_app_audit_privs_ok := (
        pg_catalog.has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'SELECT')
        AND pg_catalog.has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'INSERT')
        AND NOT pg_catalog.has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'UPDATE')
        AND NOT pg_catalog.has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'DELETE')
        AND NOT pg_catalog.has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'TRUNCATE')
        AND NOT pg_catalog.has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'REFERENCES')
        AND NOT pg_catalog.has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'TRIGGER')
        AND NOT pg_catalog.has_function_privilege('praiapay_app', v_func_oid, 'EXECUTE')
      );
    ELSE
      v_app_audit_privs_ok := true;
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_namespace n
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) acl
      WHERE n.nspname = 'public'
        AND acl.grantee = v_audit_role_oid
        AND acl.privilege_type = 'CREATE'
    ) INTO v_has_direct_create;

    v_audit_already_hardened := (
      v_fn_matches
      AND v_trg_imm_ok
      AND v_trg_trunc_ok
      AND NOT v_public_has_public_privs
      AND v_app_audit_privs_ok
      AND NOT v_has_direct_create
      AND pg_catalog.has_schema_privilege('praiapay_audit_owner', 'public', 'USAGE')
    );
  END IF;

  IF NOT v_audit_already_hardened AND NOT v_is_super THEN
    v_had_set_priv := pg_catalog.pg_has_role(current_user, 'praiapay_audit_owner', 'SET');
    v_had_inherit_priv := pg_catalog.pg_has_role(current_user, 'praiapay_audit_owner', 'USAGE');

    IF NOT v_had_set_priv OR NOT v_had_inherit_priv THEN
      WITH RECURSIVE mig_roles AS (
        SELECT r.oid AS role_oid
        FROM pg_catalog.pg_roles r
        WHERE r.oid = v_migrator_oid
        UNION
        SELECT am.roleid
        FROM pg_catalog.pg_auth_members am
        JOIN mig_roles mr ON mr.role_oid = am.member
      )
      SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_auth_members am
        JOIN mig_roles mr ON mr.role_oid = am.member
        WHERE am.roleid = v_audit_role_oid
          AND am.admin_option = true
      )
        INTO v_migrator_has_admin;

      IF NOT v_migrator_has_admin THEN
        RAISE EXCEPTION
          'O usuário migrador (%) não possui ADMIN OPTION sobre praiapay_audit_owner nem SUPERUSER para administrar a função, triggers e permissões de public.financial_rate_change_history.',
          current_user;
      END IF;

      SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_auth_members am
        WHERE am.roleid = v_audit_role_oid
          AND am.member = v_migrator_oid
          AND am.grantor = v_migrator_oid
      )
        INTO v_had_self_grant;

      IF v_server_version_num >= 160000 THEN
        EXECUTE format(
          'GRANT praiapay_audit_owner TO %I WITH INHERIT TRUE, SET TRUE',
          current_user
        );
      ELSE
        EXECUTE format('GRANT praiapay_audit_owner TO %I', current_user);
      END IF;
      v_granted_temp_membership := true;

      IF NOT pg_catalog.pg_has_role(current_user, 'praiapay_audit_owner', 'SET')
         OR NOT pg_catalog.pg_has_role(current_user, 'praiapay_audit_owner', 'USAGE')
      THEN
        RAISE EXCEPTION
          'Não foi possível conceder permissões temporárias INHERIT/SET sobre praiapay_audit_owner para o migrador (%). Execute a migração com uma role que tenha ADMIN OPTION ou SUPERUSER.',
          current_user;
      END IF;
    END IF;
  END IF;

  IF NOT v_audit_already_hardened THEN
  BEGIN
    -- Se a função já existe, verifica primeiro se já corresponde integralmente à definição canônica.
    -- Isso evita exigir privilégio CREATE em `public` (exigido pelo PostgreSQL mesmo em CREATE OR REPLACE)
    -- durante reexecuções idempotentes por migrador não-superusuário.
    IF v_func_oid IS NOT NULL THEN
      SELECT p.oid, p.proowner, p.prorettype, p.proretset, p.pronargs, p.provolatile,
             l.lanname, p.prosecdef, p.proconfig, p.prosrc
        INTO v_func_meta
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_catalog.pg_language l ON l.oid = p.prolang
      WHERE p.oid = v_func_oid;

      v_fn_matches := (
        v_func_meta.prorettype = 'trigger'::regtype
        AND NOT v_func_meta.proretset
        AND v_func_meta.pronargs = 0
        AND v_func_meta.lanname = 'plpgsql'
        AND NOT v_func_meta.prosecdef
        AND v_func_meta.provolatile = 'v'
        AND COALESCE(v_func_meta.proconfig, ARRAY[]::TEXT[]) @> ARRAY['search_path=pg_catalog, public']
        AND regexp_replace(v_func_meta.prosrc, '\s+', '', 'g') = regexp_replace(v_fn_body, '\s+', '', 'g')
      );

      IF NOT v_fn_matches AND v_func_owner_oid = v_audit_role_oid THEN
        RAISE EXCEPTION 'Definição divergente detectada na função public.prevent_financial_rate_history_mutation() já pertencente a praiapay_audit_owner.';
      END IF;
    END IF;

    IF NOT v_fn_matches THEN
      IF NOT v_is_super AND NOT pg_catalog.has_schema_privilege(current_user, 'public', 'CREATE') THEN
        RAISE EXCEPTION
          'O usuário migrador (%) não possui privilégio CREATE no schema public para criar/atualizar public.prevent_financial_rate_history_mutation().',
          current_user;
      END IF;

      -- Cria/atualiza a função de trigger (com INHERIT temporário se já existir)
      EXECUTE v_fn_sql;
    END IF;

    SELECT p.oid, p.proowner, p.prorettype, p.proretset, p.pronargs, p.provolatile,
           l.lanname, p.prosecdef, p.proconfig, p.prosrc
      INTO v_func_meta
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    WHERE n.nspname = 'public'
      AND p.proname = 'prevent_financial_rate_history_mutation'
      AND p.pronargs = 0;

    v_func_oid := v_func_meta.oid;
    v_func_owner_oid := v_func_meta.proowner;

    IF v_func_meta.prorettype <> 'trigger'::regtype
       OR v_func_meta.proretset
       OR v_func_meta.pronargs <> 0
       OR v_func_meta.lanname <> 'plpgsql'
       OR v_func_meta.prosecdef
       OR v_func_meta.provolatile <> 'v'
       OR NOT (COALESCE(v_func_meta.proconfig, ARRAY[]::TEXT[]) @> ARRAY['search_path=pg_catalog, public'])
       OR regexp_replace(v_func_meta.prosrc, '\s+', '', 'g') IS DISTINCT FROM regexp_replace(v_fn_body, '\s+', '', 'g')
    THEN
      RAISE EXCEPTION 'Definição divergente da função public.prevent_financial_rate_history_mutation().';
    END IF;

    -- Cria triggers de imutabilidade e valida estado/tipo/função/habilitação/condição WHEN se já existirem
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_trigger t
      WHERE t.tgname = 'trg_financial_rate_history_immutable'
        AND t.tgrelid = 'public.financial_rate_change_history'::regclass
        AND NOT t.tgisinternal
    ) THEN
      CREATE TRIGGER trg_financial_rate_history_immutable
        BEFORE UPDATE OR DELETE ON public.financial_rate_change_history
        FOR EACH ROW
        EXECUTE FUNCTION public.prevent_financial_rate_history_mutation();
    END IF;

    SELECT t.tgtype, t.tgenabled, t.tgfoid, t.tgqual, t.tgnargs, t.tgdeferrable, t.tginitdeferred, t.tgconstraint
      INTO v_trg
    FROM pg_catalog.pg_trigger t
    WHERE t.tgname = 'trg_financial_rate_history_immutable'
      AND t.tgrelid = 'public.financial_rate_change_history'::regclass
      AND NOT t.tgisinternal;

    -- Bitmask PostgreSQL: ROW(1) | BEFORE(2) | DELETE(8) | UPDATE(16) = 27
    IF v_trg IS NULL
       OR v_trg.tgtype <> 27
       OR v_trg.tgenabled <> 'O'
       OR v_trg.tgfoid <> v_func_oid
       OR v_trg.tgqual IS NOT NULL
       OR v_trg.tgnargs <> 0
       OR v_trg.tgdeferrable
       OR v_trg.tginitdeferred
       OR v_trg.tgconstraint <> 0
    THEN
      RAISE EXCEPTION
        'Trigger divergente trg_financial_rate_history_immutable em public.financial_rate_change_history (tgtype=%, enabled=%, func_match=%, has_when=%).',
        v_trg.tgtype, v_trg.tgenabled, (v_trg.tgfoid = v_func_oid), (v_trg.tgqual IS NOT NULL);
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_trigger t
      WHERE t.tgname = 'trg_financial_rate_history_no_truncate'
        AND t.tgrelid = 'public.financial_rate_change_history'::regclass
        AND NOT t.tgisinternal
    ) THEN
      CREATE TRIGGER trg_financial_rate_history_no_truncate
        BEFORE TRUNCATE ON public.financial_rate_change_history
        FOR EACH STATEMENT
        EXECUTE FUNCTION public.prevent_financial_rate_history_mutation();
    END IF;

    SELECT t.tgtype, t.tgenabled, t.tgfoid, t.tgqual, t.tgnargs, t.tgdeferrable, t.tginitdeferred, t.tgconstraint
      INTO v_trg
    FROM pg_catalog.pg_trigger t
    WHERE t.tgname = 'trg_financial_rate_history_no_truncate'
      AND t.tgrelid = 'public.financial_rate_change_history'::regclass
      AND NOT t.tgisinternal;

    -- Bitmask PostgreSQL: BEFORE(2) | TRUNCATE(32) = 34
    IF v_trg IS NULL
       OR v_trg.tgtype <> 34
       OR v_trg.tgenabled <> 'O'
       OR v_trg.tgfoid <> v_func_oid
       OR v_trg.tgqual IS NOT NULL
       OR v_trg.tgnargs <> 0
       OR v_trg.tgdeferrable
       OR v_trg.tginitdeferred
       OR v_trg.tgconstraint <> 0
    THEN
      RAISE EXCEPTION
        'Trigger divergente trg_financial_rate_history_no_truncate em public.financial_rate_change_history (tgtype=%, enabled=%, func_match=%, has_when=%).',
        v_trg.tgtype, v_trg.tgenabled, (v_trg.tgfoid = v_func_oid), (v_trg.tgqual IS NOT NULL);
    END IF;

    -- 4.4 Estratégia de permissões mínimas ANTES da revogação de membership temporária
    REVOKE ALL ON TABLE public.financial_rate_change_history FROM PUBLIC;
    REVOKE ALL ON FUNCTION public.prevent_financial_rate_history_mutation() FROM PUBLIC;

    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class c
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
      WHERE c.oid = 'public.financial_rate_change_history'::regclass
        AND acl.grantee = 0
    ) OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc p
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
      WHERE p.oid = v_func_oid
        AND acl.grantee = 0
    )
      INTO v_public_has_public_privs;

    IF v_public_has_public_privs THEN
      RAISE EXCEPTION 'Falha na verificação final: PUBLIC ainda possui privilégios sobre tabela ou função de auditoria.';
    END IF;

    IF v_app_role_oid IS NOT NULL THEN
      REVOKE ALL ON TABLE public.financial_rate_change_history FROM praiapay_app;
      GRANT SELECT, INSERT ON TABLE public.financial_rate_change_history TO praiapay_app;
      REVOKE EXECUTE ON FUNCTION public.prevent_financial_rate_history_mutation() FROM praiapay_app;

      IF NOT pg_catalog.has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'SELECT')
         OR NOT pg_catalog.has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'INSERT')
         OR pg_catalog.has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'UPDATE')
         OR pg_catalog.has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'DELETE')
         OR pg_catalog.has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'TRUNCATE')
         OR pg_catalog.has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'REFERENCES')
         OR pg_catalog.has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'TRIGGER')
         OR pg_catalog.has_function_privilege('praiapay_app', v_func_oid, 'EXECUTE')
      THEN
        RAISE EXCEPTION 'Falha na verificação final de privilégios mínimos de praiapay_app sobre public.financial_rate_change_history.';
      END IF;
    END IF;

    -- 4.5 Transfere propriedade da tabela e da função para `praiapay_audit_owner`
    --     (PostgreSQL exige CREATE em `public` no novo owner quando o executor não é SUPERUSER)
    IF v_table_owner_oid IS DISTINCT FROM v_audit_role_oid
       OR v_func_owner_oid IS DISTINCT FROM v_audit_role_oid
    THEN
      IF NOT v_is_super AND NOT pg_catalog.has_schema_privilege('praiapay_audit_owner', 'public', 'CREATE') THEN
        GRANT CREATE ON SCHEMA public TO praiapay_audit_owner;
        v_granted_temp_create := true;

        -- O PostgreSQL apenas emite WARNING quando o migrador não possui ownership nem WITH GRANT OPTION em `public`
        IF NOT pg_catalog.has_schema_privilege('praiapay_audit_owner', 'public', 'CREATE') THEN
          RAISE EXCEPTION
            'Não foi possível conceder CREATE temporário no schema public para praiapay_audit_owner. O migrador (%) precisa ser owner de public, possuir WITH GRANT OPTION em CREATE ON SCHEMA public, ser SUPERUSER, ou os objetos de auditoria devem ser pré-criados pelo DBA (Opção A: src/db/runbooks/019_dba_prepare_cloudsql_pg18.sql).',
            current_user;
        END IF;
      END IF;

      IF v_table_owner_oid IS DISTINCT FROM v_audit_role_oid THEN
        ALTER TABLE public.financial_rate_change_history OWNER TO praiapay_audit_owner;
      END IF;

      IF v_func_owner_oid IS DISTINCT FROM v_audit_role_oid THEN
        ALTER FUNCTION public.prevent_financial_rate_history_mutation() OWNER TO praiapay_audit_owner;
      END IF;
    END IF;

    -- Verifica ownership final de tabela e função
    SELECT c.relowner INTO v_table_owner_oid
    FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.financial_rate_change_history'::regclass;

    SELECT p.proowner INTO v_func_owner_oid
    FROM pg_catalog.pg_proc p
    WHERE p.oid = v_func_oid;

    IF v_table_owner_oid IS DISTINCT FROM v_audit_role_oid
       OR v_func_owner_oid IS DISTINCT FROM v_audit_role_oid
    THEN
      RAISE EXCEPTION 'Falha ao confirmar ownership de praiapay_audit_owner sobre tabela/função de auditoria.';
    END IF;

    -- Remove privilégio CREATE temporário ou qualquer GRANT CREATE direto residual em `public`
    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_namespace n
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) acl
      WHERE n.nspname = 'public'
        AND acl.grantee = v_audit_role_oid
        AND acl.privilege_type = 'CREATE'
    )
      INTO v_has_direct_create;

    IF v_granted_temp_create OR v_has_direct_create THEN
      REVOKE CREATE ON SCHEMA public FROM praiapay_audit_owner;
      v_granted_temp_create := false;
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_namespace n
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) acl
      WHERE n.nspname = 'public'
        AND acl.grantee = v_audit_role_oid
        AND acl.privilege_type = 'CREATE'
    )
      INTO v_has_direct_create;

    IF v_has_direct_create THEN
      SELECT string_agg(DISTINCT COALESCE(gr.rolname, acl.grantor::TEXT), ', ' ORDER BY COALESCE(gr.rolname, acl.grantor::TEXT))
        INTO v_create_grantors
      FROM pg_catalog.pg_namespace n
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) acl
      LEFT JOIN pg_catalog.pg_roles gr ON gr.oid = acl.grantor
      WHERE n.nspname = 'public'
        AND acl.grantee = v_audit_role_oid
        AND acl.privilege_type = 'CREATE';

      RAISE EXCEPTION
        'Falha ao revogar privilégio direto CREATE no schema public de praiapay_audit_owner (grantor=%). Se foi concedido por outra role (ex.: postgres), revogue manualmente com aquela role antes de reexecutar.',
        COALESCE(v_create_grantors, 'desconhecido');
    END IF;

    -- Revoga membership/opções temporárias do migrador não-superusuário sem deixar linhas residuais em pg_auth_members
    IF v_granted_temp_membership THEN
      IF v_server_version_num >= 160000 THEN
        IF NOT v_had_inherit_priv AND NOT v_had_set_priv AND NOT v_had_self_grant THEN
          EXECUTE format('REVOKE praiapay_audit_owner FROM %I', current_user);
        ELSE
          IF NOT v_had_inherit_priv THEN
            EXECUTE format('REVOKE INHERIT OPTION FOR praiapay_audit_owner FROM %I', current_user);
          END IF;
          IF NOT v_had_set_priv THEN
            EXECUTE format('REVOKE SET OPTION FOR praiapay_audit_owner FROM %I', current_user);
          END IF;
        END IF;
      ELSE
        EXECUTE format('REVOKE praiapay_audit_owner FROM %I', current_user);
      END IF;
      v_granted_temp_membership := false;

      -- Confirma explicitamente que INHERIT/SET retornaram exatamente ao estado anterior
      IF pg_catalog.pg_has_role(current_user, 'praiapay_audit_owner', 'USAGE') IS DISTINCT FROM v_had_inherit_priv
         OR pg_catalog.pg_has_role(current_user, 'praiapay_audit_owner', 'SET') IS DISTINCT FROM v_had_set_priv
      THEN
        RAISE EXCEPTION
          'Falha ao restaurar privilégios temporários INHERIT/SET de % sobre praiapay_audit_owner (esperado inherit=%, set=%).',
          current_user, v_had_inherit_priv, v_had_set_priv;
      END IF;

      IF v_server_version_num >= 160000
         AND NOT v_had_inherit_priv
         AND NOT v_had_set_priv
         AND NOT v_had_self_grant
         AND EXISTS (
           SELECT 1
           FROM pg_catalog.pg_auth_members am
           WHERE am.roleid = v_audit_role_oid
             AND am.member = v_migrator_oid
             AND am.grantor = v_migrator_oid
         )
      THEN
        RAISE EXCEPTION
          'Falha ao remover vínculo temporário residual (grantor=%) de % em praiapay_audit_owner.',
          current_user, current_user;
      END IF;
    END IF;
  EXCEPTION
    WHEN OTHERS THEN
      -- Defesa extra caso o script seja executado fora de transação explícita
      IF v_granted_temp_create THEN
        BEGIN
          REVOKE CREATE ON SCHEMA public FROM praiapay_audit_owner;
        EXCEPTION WHEN OTHERS THEN NULL;
        END;
      END IF;
      IF v_granted_temp_membership THEN
        BEGIN
          IF v_server_version_num >= 160000 THEN
            IF NOT v_had_inherit_priv AND NOT v_had_set_priv AND NOT v_had_self_grant THEN
              EXECUTE format('REVOKE praiapay_audit_owner FROM %I', current_user);
            ELSE
              IF NOT v_had_inherit_priv THEN
                EXECUTE format('REVOKE INHERIT OPTION FOR praiapay_audit_owner FROM %I', current_user);
              END IF;
              IF NOT v_had_set_priv THEN
                EXECUTE format('REVOKE SET OPTION FOR praiapay_audit_owner FROM %I', current_user);
              END IF;
            END IF;
          ELSE
            EXECUTE format('REVOKE praiapay_audit_owner FROM %I', current_user);
          END IF;
        EXCEPTION WHEN OTHERS THEN NULL;
        END;
      END IF;
      RAISE;
  END;
  END IF;

  -- Verifica explicitamente que USAGE permanece ativo (sem CREATE direto)
  IF NOT pg_catalog.has_schema_privilege('praiapay_audit_owner', 'public', 'USAGE') THEN
    RAISE EXCEPTION 'Falha na verificação final: praiapay_audit_owner perdeu privilégio USAGE no schema public.';
  END IF;
END $$;
