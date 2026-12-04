-- Acesso por empresa: o administrador da empresa desativa o vínculo, nunca a conta global.
ALTER TABLE memberships ADD COLUMN disabled_at TEXT;
