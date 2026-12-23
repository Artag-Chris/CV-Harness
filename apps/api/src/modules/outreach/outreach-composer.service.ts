import { Inject, Injectable } from '@nestjs/common';
import { LLM_PROVIDER } from '../../config/tokens';
import { LlmProvider } from '../llm/llm-provider.port';
import {
  CANDIDATE_PROFILE,
  CandidateProfileConfig,
  ComposedDraftResult,
  EvidenceHook,
  HonestGap,
  OUTREACH_MAX_WORDS,
  OutreachLanguage,
  ProfiledCompanyResult,
  countWords,
} from './outreach.types';

const COMPOSER_SYSTEM_PROMPT = `You write concise, honest-fit cold outreach emails for a Senior Full-Stack & AI Systems Engineer.

Return ONLY valid JSON:
{
  "subject": "short subject line",
  "body_text": "email body under 140 words"
}

Strict rules:
- HARD LIMIT: body_text MUST be strictly under 140 words (aim for 95-125 words).
- Write in the exact requested language (en or es).
- Mention 1 concrete fact ONLY from evidence_hooks. Never invent facts, metrics, or claims.
- Highlight 2 relevant case studies from the provided candidate profile.
- Include at most 1 short honest-gap line ONLY if honest_gaps is non-empty.
- Include the exact portfolio URL with UTM parameters.
- No hype, no spammy words, no exclamation spam.`;

export interface ComposeDraftInput {
  companyName: string;
  contactName?: string | null;
  language: OutreachLanguage;
  profiled: ProfiledCompanyResult;
  sequenceStep?: 1 | 2;
  profileOverride?: CandidateProfileConfig;
}

/**
 * Redactor de correos en frío Honest-Fit (<140 palabras en EN o ES).
 * Nunca envía correos: solo produce borradores para la cola human-in-the-loop.
 */
@Injectable()
export class OutreachComposerService {
  private readonly profile: CandidateProfileConfig = CANDIDATE_PROFILE;

  constructor(@Inject(LLM_PROVIDER) private readonly llm: LlmProvider) {}

  async compose(input: ComposeDraftInput): Promise<ComposedDraftResult> {
    const profile = input.profileOverride ?? this.profile;
    const sequenceStep: 1 | 2 = input.sequenceStep === 2 ? 2 : 1;
    const fallback = this.composeTemplate(input, profile, sequenceStep);

    let llmRaw: Record<string, unknown> | null = null;
    try {
      llmRaw = await this.llm.json(
        COMPOSER_SYSTEM_PROMPT,
        JSON.stringify(
          {
            language: input.language,
            sequence_step: sequenceStep,
            company_name: input.companyName,
            contact_name: input.contactName ?? null,
            evidence_hooks: input.profiled.evidenceHooks.slice(0, 2),
            case_studies: input.profiled.recommendedCaseStudies.slice(0, 2).map((c) => ({
              name: c.name,
              summary: input.language === 'es' ? c.summary_es : c.summary_en,
            })),
            honest_gaps: input.profiled.honestGaps.slice(0, 2),
            portfolio_url: profile.portfolio_url,
            linkedin_url: profile.linkedin_url,
            candidate_name: profile.candidate_name,
          },
          null,
          2,
        ),
        { stage: 'outreach-composer', maxTokens: 450 },
      );
    } catch {
      return fallback;
    }

    if (
      llmRaw &&
      typeof llmRaw.subject === 'string' &&
      typeof llmRaw.body_text === 'string'
    ) {
      const subject = llmRaw.subject.trim();
      const bodyText = llmRaw.body_text.trim();
      const wordCount = countWords(bodyText);
      if (
        subject.length > 0 &&
        bodyText.length > 0 &&
        wordCount < OUTREACH_MAX_WORDS &&
        bodyText.includes(profile.portfolio_url)
      ) {
        return {
          subject,
          bodyText,
          language: input.language,
          wordCount,
          recommendedCvVariant: input.profiled.recommendedCvVariant,
          artagCaseStudyUrl: profile.portfolio_url,
          sequenceStep,
          source: 'llm',
        };
      }
    }

    return fallback;
  }

  private composeTemplate(
    input: ComposeDraftInput,
    profile: CandidateProfileConfig,
    sequenceStep: 1 | 2,
  ): ComposedDraftResult {
    const recipient =
      input.contactName?.trim() ||
      (input.language === 'es'
        ? `equipo de ${input.companyName}`
        : `${input.companyName} team`);

    const primaryHook = selectBestEvidenceHook(input.profiled.evidenceHooks);
    const [case1, case2] = input.profiled.recommendedCaseStudies;
    const primaryGap = input.profiled.honestGaps[0];

    const subject =
      sequenceStep === 2
        ? input.language === 'es'
          ? `Re: Senior Full-Stack & AI Systems Engineer — ${input.companyName}`
          : `Re: Senior Full-Stack & AI Systems Engineer — ${input.companyName}`
        : `Senior Full-Stack & AI Systems Engineer — ${input.companyName}`;

    const rawBody =
      sequenceStep === 2
        ? buildFollowUpBody(input.language, recipient, input.companyName, profile)
        : buildInitialBody(
            input.language,
            recipient,
            input.companyName,
            primaryHook,
            case1?.summary_en,
            case1?.summary_es,
            case2?.summary_en,
            case2?.summary_es,
            primaryGap,
            profile,
          );

    const bodyText = enforceWordLimit(rawBody, OUTREACH_MAX_WORDS - 1);

    return {
      subject,
      bodyText,
      language: input.language,
      wordCount: countWords(bodyText),
      recommendedCvVariant: input.profiled.recommendedCvVariant,
      artagCaseStudyUrl: profile.portfolio_url,
      sequenceStep,
      source: 'template',
    };
  }
}

const BOILERPLATE_RE =
  /^(descripci[oó]n de la oferta|a convenir|contrato a t[eé]rmino|salario|requisitos clave)/i;

function selectBestEvidenceHook(
  hooks: EvidenceHook[],
): EvidenceHook | undefined {
  if (hooks.length === 0) return undefined;
  const websiteHook = hooks.find(
    (h) =>
      (h.sourceType === 'meta_description' || h.sourceType === 'h1') &&
      !BOILERPLATE_RE.test(h.fact.trim()),
  );
  if (websiteHook) return websiteHook;
  const cleanHook = hooks.find((h) => !BOILERPLATE_RE.test(h.fact.trim()));
  return cleanHook ?? hooks[0];
}

function buildInitialBody(
  language: OutreachLanguage,
  recipient: string,
  companyName: string,
  hook: EvidenceHook | undefined,
  case1En: string | undefined,
  case1Es: string | undefined,
  case2En: string | undefined,
  case2Es: string | undefined,
  gap: HonestGap | undefined,
  profile: CandidateProfileConfig,
): string {
  if (language === 'es') {
    const hookSentence = hook
      ? `Me llamó la atención lo que hacen en ${companyName}: ${trimSnippet(hook.fact, 16)}.`
      : `Estuve revisando el trabajo técnico de ${companyName}.`;
    const gapLine = gap
      ? `\nPara ser transparente: ${gap.skill} no es mi stack principal en producción; mi fuerte es TypeScript/NestJS.`
      : '';
    return [
      `Hola ${recipient},`,
      '',
      `${hookSentence} Soy ${profile.candidate_name}, ingeniero Full-Stack & AI en Colombia (zona horaria LATAM), especializado en llevar sistemas con IA a producción.`,
      '',
      'Dos casos concretos que podrían sumarles:',
      case1Es ? `- ${case1Es}` : '',
      case2Es ? `- ${case2Es}` : '',
      gapLine,
      '',
      `Notas técnicas y casos: ${profile.portfolio_url}`,
      'Si tienen un reto cercano en backend o IA, feliz de conversar 15 min.',
      '',
      `Un saludo,\n${profile.candidate_name}\n${profile.linkedin_url}`,
    ]
      .filter((line, idx, arr) => line !== '' || arr[idx - 1] !== '')
      .join('\n')
      .trim();
  }

  const hookSentence = hook
    ? `I came across ${companyName}'s work on ${trimSnippet(hook.fact, 16)}.`
    : `Been following ${companyName}'s engineering work.`;
  const gapLine = gap
    ? `\nQuick note on fit: ${gap.skill} isn't my primary production stack compared to TypeScript/NestJS.`
    : '';
  return [
    `Hi ${recipient},`,
    '',
    `${hookSentence} I'm ${profile.candidate_name}, a Full-Stack & AI Engineer based in Colombia (LATAM time zones), focused on shipping reliable AI systems to production.`,
    '',
    'Two relevant builds:',
    case1En ? `- ${case1En}` : '',
    case2En ? `- ${case2En}` : '',
    gapLine,
    '',
    `Architecture notes: ${profile.portfolio_url}`,
    'Open to a quick 15-min chat if you have senior/lead needs coming up.',
    '',
    `Best,\n${profile.candidate_name}\n${profile.linkedin_url}`,
  ]
    .filter((line, idx, arr) => line !== '' || arr[idx - 1] !== '')
    .join('\n')
    .trim();
}

function buildFollowUpBody(
  language: OutreachLanguage,
  recipient: string,
  companyName: string,
  profile: CandidateProfileConfig,
): string {
  if (language === 'es') {
    return [
      `Hola ${recipient},`,
      '',
      `Retomo brevemente mi correo anterior sobre apoyar a ${companyName} en sistemas full-stack e IA en producción (TypeScript/NestJS, PostgreSQL/pgvector, BullMQ/Redis).`,
      '',
      `Si no es buen momento, sin problema — no volveré a escribir. Notas técnicas: ${profile.portfolio_url}`,
      '',
      `Saludos,\n${profile.candidate_name}\n${profile.linkedin_url}`,
    ].join('\n');
  }
  return [
    `Hi ${recipient},`,
    '',
    `Quick follow-up on my note about helping ${companyName} ship full-stack and AI systems to production (TypeScript/NestJS, PostgreSQL/pgvector, BullMQ/Redis).`,
    '',
    `If timing isn't right, no worries — this is my only follow-up. Notes: ${profile.portfolio_url}`,
    '',
    `Best,\n${profile.candidate_name}\n${profile.linkedin_url}`,
  ].join('\n');
}

function trimSnippet(text: string, maxWords: number): string {
  const words = text.replace(/\s+/g, ' ').trim().split(' ');
  if (words.length <= maxWords) return words.join(' ').replace(/\.$/, '');
  return `${words.slice(0, maxWords).join(' ').replace(/[.,;:]+$/, '')}...`;
}

function enforceWordLimit(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/);
  if (words.length <= maxWords) return text;
  return words.slice(0, maxWords).join(' ');
}
