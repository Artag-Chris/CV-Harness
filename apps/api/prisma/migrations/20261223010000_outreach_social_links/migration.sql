-- Guarda las redes sociales detectadas de cada empresa en outreach_companies
-- para exportarlas hacia social-harness.

ALTER TABLE outreach_companies
  ADD COLUMN IF NOT EXISTS social_links JSONB NOT NULL DEFAULT '{}';
