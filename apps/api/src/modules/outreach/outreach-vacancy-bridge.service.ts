import { Injectable } from '@nestjs/common';
import * as cheerio from 'cheerio';
import { JsonLogger } from '../../common/json-logger.service';
import { PrismaService } from '../../common/prisma.service';
import { TECH_DICTIONARY } from '../../common/tech-dictionary';
import { env } from '../../config/env';
import {
  SocialLinksMap,
  classifySocialUrl,
} from './outreach-socials';
import {
  extractEmailsFromText,
  pickBestCompanyEmail,
} from './outreach-emails';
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

const SPANISH_HINT_RE =
  /\b(desarrollador|ingeniero|buscamos|experiencia|remoto|empresa|equipo|vacante|salario|colombia)\b/i;

const COLOMBIA_PORTAL_URL_RE =
  /(elempleo\.com\/co|co\.computrabajo\.com|computrabajo\.com\.co|bumeran\.com\.co|glassdoor\.com\.co|magneto365\.com|\.com\.co|\.edu\.co|\.gov\.co)/i;

const BOILERPLATE_HOOK_RE =
  /^(descripci[oó]n de la oferta|a convenir|contrato a t[eé]rmino|salario|requisitos clave)/i;

export interface VacancySyncOptions {
  limit?: number;
  minMatchScore?: number;
}

const EXCLUDED_NOISE_DOMAINS = [
  'facebook.com',
  'instagram.com',
  'youtube.com',
  'tiktok.com',
  'twitter.com',
  'x.com',
  'wikipedia.org',
  'crunchbase.com',
  'duckduckgo.com',
  'google.com',
  'bing.com',
  'yahoo.com',
  'pinterest.com',
  'reddit.com',
  'medium.com',
  'play.google.com',
  'apps.apple.com',
] as const;

export interface VacancySyncResult {
  scanned: number;
  selected: number;
  skippedReasons: {
    thirdPartyBoard: number;
    unresolvedDomain: number;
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
      unresolvedDomain: 0,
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
    const seenCompanies = new Set<string>();

    for (const row of rows) {
      if (targets.length >= limit) break;

      const companyName = row.company?.trim() ?? '';
      if (!companyName || CONFIDENTIAL_COMPANY_RE.test(companyName)) {
        skippedReasons.confidentialCompany += 1;
        continue;
      }

      const companyKey = companyName.toLowerCase();
      if (seenCompanies.has(companyKey)) {
        skippedReasons.duplicateDomain += 1;
        continue;
      }
      seenCompanies.add(companyKey);

      const isColombia = isLocalColombiaVacancy(
        row.location,
        row.descriptionRaw,
        row.url,
      );
      let domain = extractDirectCompanyDomain(row.url);
      let socialLinks: SocialLinksMap = {};
      let contactEmail: string | null = null;

      if (!domain) {
        skippedReasons.thirdPartyBoard += 1;
        const resolved = await this.resolveCompanySignals(companyName, isColombia);
        domain = resolved.domain;
        socialLinks = resolved.socialLinks;
        contactEmail = resolved.contactEmail;
        if (!domain) {
          skippedReasons.unresolvedDomain += 1;
          continue;
        }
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

      const rawFact =
        summary.length >= 20 && !BOILERPLATE_HOOK_RE.test(summary)
          ? summary.slice(0, 220)
          : `Búsqueda activa: ${row.title}`;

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
            fact: rawFact,
            url: row.url,
            sourceType: 'vacancy_bridge',
          },
        ],
        socialLinks,
        ...(contactEmail ? { contactEmail } : {}),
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

  /**
   * Cuando la vacante viene de un portal tercero (Computrabajo, LinkedIn, etc.),
   * intenta encontrar el dominio oficial de la empresa usando búsqueda web HTML
   * sin APIs pagas (DuckDuckGo HTML).
   */
  async resolveCompanyDomain(
    companyName: string,
    isColombia: boolean,
  ): Promise<string | null> {
    const signals = await this.resolveCompanySignals(companyName, isColombia);
    return signals.domain;
  }

  /**
   * Cuando la vacante viene de un portal tercero (Computrabajo, LinkedIn, etc.),
   * busca el dominio oficial y las redes sociales públicas de la empresa.
   * Usa Serper.dev (Google Search JSON API) si SERPER_API_KEY está configurada.
   */
  async resolveCompanySignals(
    companyName: string,
    isColombia: boolean,
  ): Promise<{
    domain: string | null;
    socialLinks: SocialLinksMap;
    contactEmail: string | null;
  }> {
    const query = isColombia
      ? `${companyName} Colombia sitio oficial`
      : `${companyName} official website`;

    if (env.SERPER_API_KEY.length > 0) {
      const fromSerper = await this.searchViaSerper(query, companyName, isColombia);
      if (fromSerper.domain || Object.keys(fromSerper.socialLinks).length > 0) {
        return fromSerper;
      }
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'user-agent':
            'Mozilla/5.0 (compatible; CVHarness-OutreachRadar/1.0; +https://www.artagdev.com.co)',
          accept: 'text/html',
        },
      }).finally(() => clearTimeout(timeout));

      if (!res.ok) return { domain: null, socialLinks: {}, contactEmail: null };
      const html = await res.text();
      return {
        domain: pickCompanyDomainFromSearchHtml(html, companyName),
        socialLinks: extractSocialLinksFromSearchHtml(html),
        contactEmail: null,
      };
    } catch (err) {
      this.logger.warn(
        {
          msg: 'no se pudo resolver dominio de empresa desde portal tercero',
          companyName,
          err: err instanceof Error ? err.message : String(err),
        },
        OutreachVacancyBridgeService.name,
      );
      return { domain: null, socialLinks: {}, contactEmail: null };
    }
  }

  private async searchViaSerper(
    query: string,
    companyName: string,
    isColombia: boolean,
  ): Promise<{
    domain: string | null;
    socialLinks: SocialLinksMap;
    contactEmail: string | null;
  }> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      const res = await fetch('https://google.serper.dev/search', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'X-API-KEY': env.SERPER_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          q: query,
          gl: isColombia ? 'co' : 'us',
          hl: isColombia ? 'es' : 'en',
          num: 10,
        }),
      }).finally(() => clearTimeout(timeout));

      if (!res.ok) {
        this.logger.warn(
          { msg: 'Serper search respondió error HTTP', status: res.status, companyName },
          OutreachVacancyBridgeService.name,
        );
        return { domain: null, socialLinks: {}, contactEmail: null };
      }

      const data = (await res.json()) as {
        organic?: Array<{ link?: string; title?: string; snippet?: string }>;
      };
      return pickSignalsFromSerperResults(data.organic ?? [], companyName);
    } catch (err) {
      this.logger.warn(
        {
          msg: 'falló llamada a Serper.dev',
          companyName,
          err: err instanceof Error ? err.message : String(err),
        },
        OutreachVacancyBridgeService.name,
      );
      return { domain: null, socialLinks: {}, contactEmail: null };
    }
  }
}

export function pickSignalsFromSerperResults(
  organic: Array<{ link?: string; title?: string; snippet?: string }>,
  companyName: string,
): {
  domain: string | null;
  socialLinks: SocialLinksMap;
  contactEmail: string | null;
} {
  const candidates: string[] = [];
  const socialLinks: SocialLinksMap = {};
  const snippets: string[] = [];

  for (const item of organic) {
    if (item.snippet) snippets.push(item.snippet);
    const link = item.link?.trim();
    if (!link) continue;

    const classified = classifySocialUrl(link);
    if (classified && !socialLinks[classified.platform]) {
      socialLinks[classified.platform] = classified.url;
    }

    try {
      const parsed = new URL(link);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      const domain = normalizeDomain(parsed.hostname);
      if (!domain || !domain.includes('.')) continue;
      if (isThirdPartyJobBoard(domain) || isNoiseDomain(domain)) continue;
      if (!candidates.includes(domain)) candidates.push(domain);
    } catch {
      /* ignore invalid link */
    }
  }

  const domain = pickBestDomain(candidates, companyName);
  const emails = extractEmailsFromText(snippets.join(' '));
  const contactEmail = domain ? pickBestCompanyEmail(emails, domain) : null;

  return {
    domain,
    socialLinks,
    contactEmail,
  };
}

export function extractSocialLinksFromSearchHtml(html: string): SocialLinksMap {
  const $ = cheerio.load(html);
  const socialLinks: SocialLinksMap = {};
  $('a.result__a').each((_, el) => {
    const rawHref = $(el).attr('href') ?? '';
    const resolved = unwrapDuckDuckGoUrl(rawHref);
    if (!resolved) return;
    const classified = classifySocialUrl(resolved);
    if (classified && !socialLinks[classified.platform]) {
      socialLinks[classified.platform] = classified.url;
    }
  });
  return socialLinks;
}

export function pickCompanyDomainFromSearchHtml(
  html: string,
  companyName: string,
): string | null {
  const $ = cheerio.load(html);
  const candidates: string[] = [];

  $('a.result__a').each((_, el) => {
    const rawHref = $(el).attr('href') ?? '';
    const resolved = unwrapDuckDuckGoUrl(rawHref);
    if (!resolved) return;
    try {
      const parsed = new URL(resolved);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      const domain = normalizeDomain(parsed.hostname);
      if (!domain || !domain.includes('.')) return;
      if (isThirdPartyJobBoard(domain) || isNoiseDomain(domain)) return;
      if (!candidates.includes(domain)) candidates.push(domain);
    } catch {
      /* ignore invalid url */
    }
  });

  return pickBestDomain(candidates, companyName);
}

function pickBestDomain(candidates: string[], companyName: string): string | null {
  if (candidates.length === 0) return null;

  const keywords = companyName
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(
      (w) =>
        w.length >= 4 &&
        !['academia', 'grupo', 'empresa', 'company', 'soluciones', 'servicios', 'tecnologia', 'technology', 'software', 'digital', 'latam', 'colombia', 'sas', 'ltda', 'corp', 'inc'].includes(w),
    );

  if (keywords.length > 0) {
    const matched = candidates.find((d) => keywords.some((kw) => d.includes(kw)));
    if (matched) return matched;
  }

  return candidates[0];
}

function unwrapDuckDuckGoUrl(href: string): string | null {
  if (!href) return null;
  if (href.startsWith('http://') || href.startsWith('https://')) return href;
  try {
    const full = href.startsWith('//') ? `https:${href}` : `https://duckduckgo.com${href}`;
    const parsed = new URL(full);
    const uddg = parsed.searchParams.get('uddg');
    return uddg ? decodeURIComponent(uddg) : null;
  } catch {
    return null;
  }
}

function isNoiseDomain(domain: string): boolean {
  const normalized = domain.toLowerCase().replace(/^www\./, '');
  return EXCLUDED_NOISE_DOMAINS.some(
    (noise) => normalized === noise || normalized.endsWith(`.${noise}`),
  );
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
  url?: string | null,
): boolean {
  if (url && COLOMBIA_PORTAL_URL_RE.test(url)) return true;
  return COLOMBIA_LOCATION_RE.test(
    `${location ?? ''} ${(description ?? '').slice(0, 600)}`,
  );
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
