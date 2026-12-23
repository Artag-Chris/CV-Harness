-- Hidden Market Radar & Honest-Fit Cold Outreach (Stage 8)
-- Tablas desacopladas del pipeline existente de vacantes públicas.

CREATE TABLE IF NOT EXISTS outreach_companies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  domain TEXT NOT NULL UNIQUE,
  company_name TEXT NOT NULL,
  website_url TEXT NOT NULL,
  country_region TEXT,
  language TEXT NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'es')),
  segment TEXT NOT NULL, -- 'nearshore_studio', 'ai_startup', 'b2b_saas', 'industrial_ai'
  detected_stack JSONB NOT NULL DEFAULT '[]',
  evidence_hooks JSONB NOT NULL DEFAULT '[]', -- frases/hechos verificables con URL real de su web
  contact_email TEXT,
  contact_name TEXT,
  contact_role TEXT, -- 'Founder', 'CTO', 'Head of Engineering'
  fit_score INT NOT NULL CHECK (fit_score BETWEEN 0 AND 100),
  matched_strengths JSONB NOT NULL DEFAULT '[]',
  honest_gaps JSONB NOT NULL DEFAULT '[]',
  source_query TEXT,
  status TEXT NOT NULL DEFAULT 'discovered'
    CHECK (status IN ('discovered', 'qualified', 'disqualified', 'in_outreach', 'replied', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS outreach_drafts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES outreach_companies(id) ON DELETE CASCADE,
  sequence_step INT NOT NULL DEFAULT 1, -- 1 = inicial, 2 = follow-up suave
  language TEXT NOT NULL CHECK (language IN ('en', 'es')),
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  recommended_cv_variant TEXT,
  artag_case_study_url TEXT,
  approval_status TEXT NOT NULL DEFAULT 'pending_review'
    CHECK (approval_status IN ('pending_review', 'approved', 'rejected', 'sent')),
  approved_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  external_message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS outreach_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id UUID NOT NULL REFERENCES outreach_drafts(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL, -- 'sent', 'replied_positive', 'replied_later', 'no_fit', 'bounce'
  notes TEXT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outreach_companies_status_score
  ON outreach_companies(status, fit_score DESC);

CREATE INDEX IF NOT EXISTS idx_outreach_drafts_approval
  ON outreach_drafts(approval_status, created_at DESC);
