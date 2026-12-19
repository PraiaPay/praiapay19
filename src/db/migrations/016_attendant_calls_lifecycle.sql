-- ==============================================================================
-- PRAIAPAY — MIGRAÇÃO 016: CICLO DE VIDA DE CHAMADOS (FILA FIFO E ENCERRAMENTO)
-- ==============================================================================
-- 1. Adiciona metadados de encerramento individual do chamado (closed_at,
--    closed_by_attendant_id, closed_by_name).
-- 2. Encerra apenas chamados históricos já superados no mesmo guarda-sol
--    (mantendo intacto o chamado mais recente em aberto) antes de criar o índice único.
-- 3. Substitui a restrição de unicidade apenas para 'pendente' por índice único
--    parcial cobrindo status IN ('pendente', 'aceito'), garantindo no máximo um
--    chamado em aberto/andamento por (kiosk_id, umbrella_number) até ser encerrado.
-- 4. Adiciona índice para consulta de atendimentos em andamento (status = 'aceito').

ALTER TABLE attendant_calls ADD COLUMN IF NOT EXISTS closed_at BIGINT;
ALTER TABLE attendant_calls ADD COLUMN IF NOT EXISTS closed_by_attendant_id VARCHAR(64);
ALTER TABLE attendant_calls ADD COLUMN IF NOT EXISTS closed_by_name VARCHAR(255);

DROP INDEX IF EXISTS uq_attendant_calls_pending_umbrella;

WITH ranked_open_calls AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY kiosk_id, umbrella_number
      ORDER BY
        CASE WHEN status = 'pendente' THEN 0 ELSE 1 END ASC,
        created_at DESC,
        id DESC
    ) AS rn
  FROM attendant_calls
  WHERE status IN ('pendente', 'aceito')
)
UPDATE attendant_calls c
SET
  status = 'encerrado',
  closed_at = COALESCE(c.closed_at, (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT),
  closed_by_name = COALESCE(c.closed_by_name, c.accepted_by_name, 'Migração 016')
FROM ranked_open_calls r
WHERE c.id = r.id
  AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS uq_attendant_calls_open_umbrella
  ON attendant_calls (kiosk_id, umbrella_number)
  WHERE status IN ('pendente', 'aceito');

CREATE INDEX IF NOT EXISTS idx_attendant_calls_kiosk_in_progress
  ON attendant_calls (kiosk_id, status, accepted_by_attendant_id, accepted_at ASC);
