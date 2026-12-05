-- Funil: histórico de etapas. Integração: id da empresa no HUB ACTION GERAL. Só acrescenta.
CREATE TABLE opportunity_stage_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  opportunity_id INTEGER NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  -- sem chave estrangeira de propósito: o histórico sobrevive à exclusão de uma etapa vazia
  from_stage_id INTEGER,
  to_stage_id INTEGER NOT NULL,
  from_stage_name TEXT,
  to_stage_name TEXT NOT NULL,
  changed_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  value_cents INTEGER NOT NULL DEFAULT 0,
  changed_at TEXT NOT NULL
);
CREATE INDEX idx_stage_history_company ON opportunity_stage_history(company_id, opportunity_id);

ALTER TABLE companies ADD COLUMN external_company_id TEXT;
CREATE UNIQUE INDEX idx_companies_external ON companies(external_company_id) WHERE external_company_id IS NOT NULL;
