import { Injectable } from '@nestjs/common';
import { JsonLogger } from '../../common/json-logger.service';
import { PrismaService } from '../../common/prisma.service';
import { TECH_DICTIONARY } from '../../common/tech-dictionary';
import { env } from '../../config/env';
import { OutreachService } from './outreach.service';
import {
  DiscoveryTargetInput,
  OutreachLanguage,
  OutreachSegment,
  normalizeDomain,
} from './outreach.types';

/**
 * Portales terceros, ATS y acortadores que NO representan el dominio real
 * de la empresa contratante. Se excluyen para no prospectar un intermediario.
 */
export const EXCLUDED_JOB_BOARDS = [
  'linkedin.com',
  'getonbrd.com',
  'torre.ai',
  'torre.co',
  'computrabajo.com',
  'computrabajo.com.co',
  'elempleo.com',
  'indeed.com',
  'glassdoor.com',
  'glassdoor.com.co',
  'lever.co',
  'greenhouse.io',
  'myworkdayjobs.com',
  'workday.com',
  'breezy.hr',
  'ashbyhq.com',
  'smartrecruiters.com',
  'jobvite.com',
  'wellfound.com',
  'angel.co',
  'remoteok.com',
  'weworkremotely.com',
  'himalayas.app',
  'flexjobs.com',
  'magneto365.com',
  'bumeran.com',
  'bumeran.com.co',
  'zonajobs.com',
  'occ.com.mx',
  'infojobs.net',
  'trabajosdiarios.com',
  'jooble.org',
  'ziprecruiter.com',
  'monster.com',
  'simplyhired.com',
  'workable.com',
  'recruitee.com',
  'teamtailor.com',
  'bamboohr.com',
  't.co',
  'bit.ly',
  'lnkd.in',
] as const;

const CONFIDENTIAL_COMPANY_RE =
  /^(confidencial|confidential|empresa importante|importante empresa|an[oó]nimo|anonymous|undisclosed|sin empresa|varias empresas|cliente confidencial|n\/a|none)$/i;

const COLOMBIA_LOCATION_RE =
  /\b(colombia|bogot[aá]|medell[ií]n|pereira|manizales|armenia|eje cafetero|cali|barranquilla|bucaramanga|cartagena|risaralda|antioquia|cundinamarca|valle del cauca)\b/i;

const AI_HINT_RE = /\b(ai|ia|llm|llms|agent|agente|agentes|rag|pgvector|openai|langchain|machine learning|inteligencia artificial)\b/i;

const SPANISH_HINT_RE = /\b(desarrollador|ingeniero|buscamos|experiencia|remoto|empresa|equipo|vacante|salario|colombia)\b/i;

export interface VacancySyncOptions {
  limit?: number;
  minMatchScore?: number;
}

export interface VacancySyncResult {
  scanned: number;
  selected: number;
  skippedReasons: {
    thirdPartyBoard: number;
    confidentialCompany: number;
    duplicateDomain: number;
  };
  processed: Array<{
    companyId: string;
    domain: string;
    fitScore: number;
    status: string;
    draftId: string | null;
    approvalStatus: string | null;
  }>;
  skipped: Array<{
    domain: string;
    reason: string;
    existingCompanyId?: string;
  }>;
}

/**
 * Puente interno Vacancy → Outreach:
 * Toma por lotes vacantes ya scrapeadas y calificadas que tengan URL directa
 * de la empresa (excluyendo portales terceros), para mantener el motor de
 * outreach alimentado sin intervención manual diaria.
 *
 * Nunca envía correos: todos los borradores nacen en `pending_review`.
 */
@Injectable()
export class OutreachVacancyBridgeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outreach: OutreachService,
    private readonly logger: JsonLogger,
  ) {}

  async syncBatch(options: VacancySyncOptions = {}): Promise<VacancySyncResult> {
    const limit = Math.max(
      1,
      Math.min(25, options.limit ?? env.OUTREACH_VACANCY_SYNC_BATCH),
    );
    const minMatchScore = Math.max(
      0,
      Math.min(100, options.minMatchScore ?? env.OUTREACH_VACANCY_SYNC_MIN_SCORE),
    );

    const rows = await this.prisma.vacancy.findMany({
      where: {
        duplicateOfId: null,
        company: { not: null },
        status: { in: ['NORMALIZED', 'MATCHED', 'RESUME_READY'] },
        matchScore: { gte: minMatchScore },
      },
      select: {
        id: true,
        title: true,
        company: true,
        url: true,
        location: true,
        descriptionRaw: true,
        enrichment: true,
        matchScore: true,
      },
      orderBy: [{ matchScore: 'desc' }, { createdAt: 'desc' }],
      take: limit * 8,
    });

    const skippedReasons = {
      thirdPartyBoard: 0,
      confidentialCompany: 0,
      duplicateDomain: 0,
    };

    const existingDomains = new Set<string>(
      (
        await this.prisma.outreachCompany.findMany({
          select: { domain: true },
        })
      ).map((c) => c.domain),
    );

    const targets: DiscoveryTargetInput[] = [];
    const seenDomains = new Set<string>();

    for (const row of rows) {
      if (targets.length >= limit) break;

      const companyName = row.company?.trim() ?? '';
      if (!companyName || CONFIDENTIAL_COMPANY_RE.test(companyName)) {
        skippedReasons.confidentialCompany += 1;
        continue;
      }

      const domain = extractDirectCompanyDomain(row.url);
      if (!domain) {
        skippedReasons.thirdPartyBoard += 1;
        continue;
      }

      if (existingDomains.has(domain) || seenDomains.has(domain)) {
        skippedReasons.duplicateDomain += 1;
        continue;
      }
      seenDomains.add(domain);

      const enrichment = (row.enrichment ?? {}) as Record<string, unknown>;
      const enrichmentSkills = Array.isArray(enrichment.skills)
        ? enrichment.skills.filter((s): s is string => typeof s === 'string')
        : [];
      const summary =
        typeof enrichment.summary === 'string' ? enrichment.summary.trim() : '';

      const detectedStack = extractVacancyStack(
        enrichmentSkills,
        `${row.title} ${row.descriptionRaw}`,
      );

      const isColombia = isLocalColombiaVacancy(row.location, row.descriptionRaw);
      const language: OutreachLanguage = isColombia
        ? 'es'
        : SPANISH_HINT_RE.test(`${row.title} ${row.descriptionRaw}`)
          ? 'es'
          : 'en';
      const segment: OutreachSegment = isColombia
        ? 'local_colombia'
        : AI_HINT_RE.test(`${row.title} ${summary} ${detectedStack.join(' ')}`)
          ? 'ai_startup'
          : 'b2b_saas';

      const fact =
        summary.length >= 20
          ? summary.slice(0, 220)
          : `Hiring for ${row.title}`;

      targets.push({
        domain,
        companyName,
        websiteUrl: `https://${domain}`,
        countryRegion: row.location ?? (isColombia ? 'Colombia' : undefined),
        language,
        segment,
        detectedStack,
        evidenceHooks: [
          {
            fact,
            url: row.url,
            sourceType: 'vacancy_bridge',
          },
        ],
        sourceQuery: 'vacancy_bridge',
        fetchWebsite: true,
      });
    }

    if (targets.length === 0) {
      this.logger.log(
        {
          msg: 'outreach vacancy bridge sin candidatos nuevos en este lote',
          scanned: rows.length,
          skippedReasons,
        },
        OutreachVacancyBridgeService.name,
      );
      return {
        scanned: rows.length,
        selected: 0,
        skippedReasons,
        processed: [],
        skipped: [],
      };
    }

    const result = await this.outreach.discoverAndPrepare(
      targets,
      'vacancy_bridge',
    );

    this.logger.log(
      {
        msg: 'outreach vacancy bridge lote procesado',
        scanned: rows.length,
        selected: targets.length,
        processed: result.processed.length,
        qualified: result.processed.filter((p) => p.draftId !== null).length,
        skippedReasons,
      },
      OutreachVacancyBridgeService.name,
    );

    return {
      scanned: rows.length,
      selected: targets.length,
      skippedReasons,
      processed: result.processed,
      skipped: result.skipped,
    };
  }
}

export function isThirdPartyJobBoard(domain: string): boolean {
  const normalized = domain.toLowerCase().replace(/^www\./, '');
  return EXCLUDED_JOB_BOARDS.some(
    (board) => normalized === board || normalized.endsWith(`.${board}`),
  );
}

export function extractDirectCompanyDomain(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const domain = normalizeDomain(parsed.hostname);
    if (!domain || !domain.includes('.')) return null;
    if (isThirdPartyJobBoard(domain)) return null;
    return domain;
  } catch {
    return null;
  }
}

export function isLocalColombiaVacancy(
  location: string | null | undefined,
  description?: string | null,
): boolean {
  return COLOMBIA_LOCATION_RE.test(`${location ?? ''} ${(description ?? '').slice(0, 600)}`);
}

function extractVacancyStack(
  enrichmentSkills: string[],
  text: string,
): string[] {
  const lowered = text.toLowerCase();
  const fromDict = TECH_DICTIONARY.filter((tech) => {
    const escaped = tech.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i');
    return re.test(lowered);
  });
  return [...new Set([...enrichmentSkills.map((s) => s.toLowerCase().trim()), ...fromDict])].filter(
    Boolean,
  );
}
