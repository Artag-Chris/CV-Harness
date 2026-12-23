import { Inject, Injectable } from '@nestjs/common';
import { LLM_PROVIDER } from '../../config/tokens';
import { LlmProvider } from '../llm/llm-provider.port';
import { DiscoveredCompanyCandidate, filterVerifiableHooks } from './outreach-discovery.service';
import {
  CANDIDATE_PROFILE,
  CandidateCaseStudy,
  CandidateProfileConfig,
  EvidenceHook,
  HonestGap,
  MatchedStrength,
  OUTREACH_MIN_FIT_SCORE,
  ProfiledCompanyResult,
} from './outreach.types';

const PROFILER_SYSTEM_PROMPT = `You evaluate how well a candidate fits a target B2B/AI/nearshore company for honest-fit cold outreach.

Return ONLY valid JSON with this exact shape:
{
  "fit_score": 0,
  "matched_strengths": [{ "skill": "nestjs", "caseStudy": "Atiende", "evidenceUrl": "https://..." }],
  "honest_gaps": [{ "skill": "python", "note": "Not confirmed as primary production stack", "evidenceUrl": "https://..." }]
}

Rules:
- fit_score MUST be an integer between 0 and 100.
- ONLY cite skills from candidate.confirmed_production_stack in matched_strengths.
- Put any target technology NOT in candidate.confirmed_production_stack inside honest_gaps.
- NEVER invent URLs or facts not present in the supplied evidence_hooks.`;

const STACK_ALIASES: Record<string, string> = {
  'next.js': 'nextjs',
  'node.js': 'node',
  'nest.js': 'nestjs',
  postgres: 'postgresql',
  ts: 'typescript',
  js: 'javascript',
  'ai agent': 'ai agents',
  llms: 'llm',
  ci: 'ci/cd',
};

const SEGMENT_BONUS: Record<string, number> = {
  ai_startup: 14,
  nearshore_studio: 12,
  b2b_saas: 10,
  industrial_ai: 12,
  local_colombia: 12,
};

/**
 * Perfilador Honest-Fit: calcula fit_score (0-100), matched_strengths y
 * honest_gaps citando evidence_hooks reales de la empresa.
 */
@Injectable()
export class OutreachProfilerService {
  private readonly profile: CandidateProfileConfig = CANDIDATE_PROFILE;

  constructor(@Inject(LLM_PROVIDER) private readonly llm: LlmProvider) {}

  async profileCompany(
    candidate: DiscoveredCompanyCandidate,
    profileOverride?: CandidateProfileConfig,
  ): Promise<ProfiledCompanyResult> {
    const profile = profileOverride ?? this.profile;
    const evidenceHooks = filterVerifiableHooks(candidate.evidenceHooks);
    const ruleResult = this.evaluateDeterministic(candidate, evidenceHooks, profile);

    let llmRaw: Record<string, unknown> | null = null;
    try {
      llmRaw = await this.llm.json(
        PROFILER_SYSTEM_PROMPT,
        JSON.stringify(
          {
            company: {
              name: candidate.companyName,
              domain: candidate.domain,
              segment: candidate.segment,
              language: candidate.language,
              detected_stack: candidate.detectedStack,
              evidence_hooks: evidenceHooks,
            },
            candidate: {
              confirmed_production_stack: profile.confirmed_production_stack,
              case_studies: profile.case_studies.map((c) => ({
                name: c.name,
                stack: c.stack,
              })),
              timezone: profile.timezone,
            },
          },
          null,
          2,
        ),
        { stage: 'outreach-profiler', maxTokens: 800 },
      );
    } catch {
      return ruleResult;
    }

    if (!llmRaw) {
      return ruleResult;
    }

    const allowedUrls = new Set(evidenceHooks.map((h) => h.url));
    const confirmedSet = new Set(
      profile.confirmed_production_stack.map((s) => normalizeSkill(s)),
    );

    const llmScore =
      typeof llmRaw.fit_score === 'number' && Number.isFinite(llmRaw.fit_score)
        ? clampScore(llmRaw.fit_score)
        : null;

    if (llmScore === null) {
      return ruleResult;
    }

    const rawStrengths = Array.isArray(llmRaw.matched_strengths)
      ? llmRaw.matched_strengths
      : [];
    const validatedStrengths: MatchedStrength[] = [];
    for (const item of rawStrengths) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const skill = typeof rec.skill === 'string' ? normalizeSkill(rec.skill) : '';
      if (!skill || !confirmedSet.has(skill)) continue;
      const caseStudy =
        typeof rec.caseStudy === 'string' && rec.caseStudy.trim().length > 0
          ? rec.caseStudy.trim()
          : pickCaseStudyForSkill(skill, profile.case_studies).name;
      const evidenceUrl =
        typeof rec.evidenceUrl === 'string' && allowedUrls.has(rec.evidenceUrl)
          ? rec.evidenceUrl
          : evidenceHooks[0]?.url;
      validatedStrengths.push({
        skill,
        caseStudy,
        ...(evidenceUrl ? { evidenceUrl } : {}),
      });
    }

    const rawGaps = Array.isArray(llmRaw.honest_gaps) ? llmRaw.honest_gaps : [];
    const validatedGaps: HonestGap[] = [];
    for (const item of rawGaps) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const skill = typeof rec.skill === 'string' ? normalizeSkill(rec.skill) : '';
      if (!skill || confirmedSet.has(skill)) continue;
      const note =
        typeof rec.note === 'string' && rec.note.trim().length > 0
          ? rec.note.trim()
          : buildGapNote(skill, candidate.language);
      const evidenceUrl =
        typeof rec.evidenceUrl === 'string' && allowedUrls.has(rec.evidenceUrl)
          ? rec.evidenceUrl
          : evidenceHooks[0]?.url;
      validatedGaps.push({
        skill,
        note,
        ...(evidenceUrl ? { evidenceUrl } : {}),
      });
    }

    const matchedStrengths =
      validatedStrengths.length > 0
        ? validatedStrengths
        : ruleResult.matchedStrengths;
    const honestGaps =
      validatedGaps.length > 0 ? validatedGaps : ruleResult.honestGaps;
    const recommendedCaseStudies = selectTopCaseStudies(
      candidate.detectedStack,
      profile.case_studies,
    );

    return {
      fitScore: llmScore,
      matchedStrengths,
      honestGaps,
      evidenceHooks,
      recommendedCaseStudies,
      recommendedCvVariant:
        recommendedCaseStudies[0]?.cv_variant ?? 'ai_systems_backend',
      qualified: llmScore >= OUTREACH_MIN_FIT_SCORE,
      status: llmScore >= OUTREACH_MIN_FIT_SCORE ? 'qualified' : 'disqualified',
      source: 'llm',
    };
  }

  evaluateDeterministic(
    candidate: DiscoveredCompanyCandidate,
    evidenceHooks: EvidenceHook[],
    profile: CandidateProfileConfig = this.profile,
  ): ProfiledCompanyResult {
    const confirmedSet = new Set(
      profile.confirmed_production_stack.map((s) => normalizeSkill(s)),
    );
    const normalizedStack = [
      ...new Set(candidate.detectedStack.map((s) => normalizeSkill(s)).filter(Boolean)),
    ];
    const primaryEvidenceUrl = evidenceHooks[0]?.url;

    const matchedStrengths: MatchedStrength[] = [];
    const honestGaps: HonestGap[] = [];

    for (const skill of normalizedStack) {
      if (confirmedSet.has(skill)) {
        matchedStrengths.push({
          skill,
          caseStudy: pickCaseStudyForSkill(skill, profile.case_studies).name,
          ...(primaryEvidenceUrl ? { evidenceUrl: primaryEvidenceUrl } : {}),
        });
      } else {
        honestGaps.push({
          skill,
          note: buildGapNote(skill, candidate.language),
          ...(primaryEvidenceUrl ? { evidenceUrl: primaryEvidenceUrl } : {}),
        });
      }
    }

    const segmentBonus = SEGMENT_BONUS[candidate.segment] ?? 8;
    const matchCount = matchedStrengths.length;
    const gapCount = honestGaps.length;

    let rawScore = 35 + segmentBonus;
    if (matchCount > 0) {
      const ratio = matchCount / Math.max(normalizedStack.length, 1);
      rawScore += Math.min(34, matchCount * 9) + Math.round(ratio * 15);
    }
    if (evidenceHooks.length > 0) {
      rawScore += Math.min(10, evidenceHooks.length * 5);
    }
    if (candidate.contactEmail) {
      rawScore += 4;
    }
    rawScore -= Math.min(25, gapCount * 8);

    const fitScore = clampScore(rawScore);
    const recommendedCaseStudies = selectTopCaseStudies(
      normalizedStack,
      profile.case_studies,
    );

    return {
      fitScore,
      matchedStrengths,
      honestGaps,
      evidenceHooks,
      recommendedCaseStudies,
      recommendedCvVariant:
        recommendedCaseStudies[0]?.cv_variant ?? 'ai_systems_backend',
      qualified: fitScore >= OUTREACH_MIN_FIT_SCORE,
      status: fitScore >= OUTREACH_MIN_FIT_SCORE ? 'qualified' : 'disqualified',
      source: 'rules',
    };
  }
}

function normalizeSkill(skill: string): string {
  const clean = skill.trim().toLowerCase();
  return STACK_ALIASES[clean] ?? clean;
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function buildGapNote(skill: string, language: 'en' | 'es'): string {
  return language === 'es'
    ? `${skill} no es mi stack principal confirmado en producción frente a TypeScript/NestJS.`
    : `${skill} is not my primary confirmed production stack compared to TypeScript/NestJS.`;
}

function pickCaseStudyForSkill(
  skill: string,
  caseStudies: CandidateCaseStudy[],
): CandidateCaseStudy {
  const match = caseStudies.find((c) =>
    c.stack.map((s) => normalizeSkill(s)).includes(skill),
  );
  return match ?? caseStudies[0];
}

function selectTopCaseStudies(
  detectedStack: string[],
  caseStudies: CandidateCaseStudy[],
): CandidateCaseStudy[] {
  const target = new Set(detectedStack.map((s) => normalizeSkill(s)));
  const scored = caseStudies.map((cs, idx) => {
    const overlap = cs.stack.filter((s) => target.has(normalizeSkill(s))).length;
    return { cs, overlap, idx };
  });
  scored.sort((a, b) => b.overlap - a.overlap || a.idx - b.idx);
  return scored.slice(0, 2).map((s) => s.cs);
}
