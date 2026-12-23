import { z } from 'zod';
import rawCandidateProfile from './candidate_profile.json';

export const OUTREACH_MIN_FIT_SCORE = 70;
export const OUTREACH_MAX_WORDS = 140;
export const OUTREACH_DEDUP_DAYS = 90;
export const OUTREACH_DAILY_SEND_LIMIT = 8;
export const OUTREACH_FOLLOWUP_MIN_BUSINESS_DAYS = 5;

export const OUTREACH_SEGMENTS = [
  'nearshore_studio',
  'ai_startup',
  'b2b_saas',
  'industrial_ai',
  'local_colombia',
] as const;

export const OUTREACH_LANGUAGES = ['en', 'es'] as const;

export const OUTREACH_COMPANY_STATUSES = [
  'discovered',
  'qualified',
  'disqualified',
  'in_outreach',
  'replied',
  'archived',
] as const;

export const OUTREACH_APPROVAL_STATUSES = [
  'pending_review',
  'approved',
  'rejected',
  'sent',
] as const;

export const OUTREACH_EVENT_TYPES = [
  'sent',
  'replied_positive',
  'replied_later',
  'no_fit',
  'bounce',
] as const;

export type OutreachSegment = (typeof OUTREACH_SEGMENTS)[number];
export type OutreachLanguage = (typeof OUTREACH_LANGUAGES)[number];
export type OutreachCompanyStatus = (typeof OUTREACH_COMPANY_STATUSES)[number];
export type OutreachApprovalStatus = (typeof OUTREACH_APPROVAL_STATUSES)[number];
export type OutreachEventType = (typeof OUTREACH_EVENT_TYPES)[number];

export interface CandidateCaseStudy {
  id: string;
  name: string;
  cv_variant: string;
  url: string;
  stack: string[];
  summary_en: string;
  summary_es: string;
}

export interface CandidateProfileConfig {
  candidate_name: string;
  handle: string;
  location: string;
  timezone: string;
  target_rate_usd: number;
  portfolio_url: string;
  linkedin_url: string;
  confirmed_production_stack: string[];
  case_studies: CandidateCaseStudy[];
}

export const CANDIDATE_PROFILE: CandidateProfileConfig =
  rawCandidateProfile as CandidateProfileConfig;

export const EvidenceHookSchema = z.object({
  fact: z.string().min(3),
  url: z.string().url(),
  sourceType: z.string().optional(),
});

export type EvidenceHook = z.infer<typeof EvidenceHookSchema>;

export interface MatchedStrength {
  skill: string;
  caseStudy: string;
  evidenceUrl?: string;
}

export interface HonestGap {
  skill: string;
  note: string;
  evidenceUrl?: string;
}

export interface ProfiledCompanyResult {
  fitScore: number;
  matchedStrengths: MatchedStrength[];
  honestGaps: HonestGap[];
  evidenceHooks: EvidenceHook[];
  recommendedCaseStudies: CandidateCaseStudy[];
  recommendedCvVariant: string;
  qualified: boolean;
  status: 'qualified' | 'disqualified';
  source: 'llm' | 'rules';
}

export interface ComposedDraftResult {
  subject: string;
  bodyText: string;
  language: OutreachLanguage;
  wordCount: number;
  recommendedCvVariant: string;
  artagCaseStudyUrl: string;
  sequenceStep: 1 | 2;
  source: 'llm' | 'template';
}

export const DiscoveryTargetSchema = z.object({
  domain: z.string().min(3),
  companyName: z.string().min(1).optional(),
  websiteUrl: z.string().url().optional(),
  countryRegion: z.string().optional(),
  language: z.enum(OUTREACH_LANGUAGES).optional(),
  segment: z.enum(OUTREACH_SEGMENTS).default('ai_startup'),
  detectedStack: z.array(z.string().min(1)).optional(),
  evidenceHooks: z.array(EvidenceHookSchema).optional(),
  socialLinks: z.record(z.string(), z.string()).optional(),
  contactEmail: z.string().email().optional(),
  contactName: z.string().min(1).optional(),
  contactRole: z.string().min(1).optional(),
  sourceQuery: z.string().optional(),
  /** Si es true, intenta descargar el HTML de la web para detectar stack y hooks. */
  fetchWebsite: z.boolean().optional(),
});

export type DiscoveryTargetInput = z.infer<typeof DiscoveryTargetSchema>;

export const DiscoverRequestSchema = z.object({
  targets: z.array(DiscoveryTargetSchema).min(1).max(50),
  sourceQuery: z.string().optional(),
});

export const ApproveDraftSchema = z.object({
  subject: z.string().min(3).max(200).optional(),
  bodyText: z.string().min(10).optional(),
});

export const RejectDraftSchema = z.object({
  notes: z.string().max(1000).optional(),
});

export const MarkSentSchema = z.object({
  externalMessageId: z.string().max(255).optional(),
  notes: z.string().max(1000).optional(),
});

export const RecordEventSchema = z.object({
  eventType: z.enum(OUTREACH_EVENT_TYPES),
  notes: z.string().max(1000).optional(),
});

export function countWords(text: string): number {
  return text
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0).length;
}

export function normalizeDomain(input: string): string {
  const raw = input.trim().toLowerCase();
  const withProtocol = /^https?:\/\//.test(raw) ? raw : `https://${raw}`;
  try {
    const parsed = new URL(withProtocol);
    return parsed.hostname.replace(/^www\./, '');
  } catch {
    return raw
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .split('/')[0]
      .split('?')[0]
      .trim();
  }
}

export function addBusinessDays(date: Date, businessDays: number): Date {
  const result = new Date(date.getTime());
  let remaining = businessDays;
  while (remaining > 0) {
    result.setUTCDate(result.getUTCDate() + 1);
    const day = result.getUTCDay();
    if (day !== 0 && day !== 6) {
      remaining -= 1;
    }
  }
  return result;
}
