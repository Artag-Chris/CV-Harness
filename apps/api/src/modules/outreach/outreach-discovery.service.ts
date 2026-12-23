import { Injectable } from '@nestjs/common';
import * as cheerio from 'cheerio';
import { JsonLogger } from '../../common/json-logger.service';
import { PrismaService } from '../../common/prisma.service';
import { TECH_DICTIONARY } from '../../common/tech-dictionary';
import { env } from '../../config/env';
import {
  SocialLinksMap,
  classifySocialUrl,
  mergeSocialLinks,
} from './outreach-socials';
import {
  extractEmailsFromText,
  pickBestCompanyEmail,
} from './outreach-emails';
import {
  DiscoveryTargetInput,
  EvidenceHook,
  OUTREACH_DEDUP_DAYS,
  OutreachLanguage,
  OutreachSegment,
  normalizeDomain,
} from './outreach.types';

export interface DiscoveredCompanyCandidate {
  domain: string;
  companyName: string;
  websiteUrl: string;
  countryRegion: string | null;
  language: OutreachLanguage;
  segment: OutreachSegment;
  detectedStack: string[];
  evidenceHooks: EvidenceHook[];
  socialLinks: SocialLinksMap;
  contactEmail: string | null;
  contactName: string | null;
  contactRole: string | null;
  sourceQuery: string | null;
}

export interface SkippedTarget {
  domain: string;
  reason: 'duplicate_within_90_days' | 'already_in_outreach' | 'invalid_domain';
  existingCompanyId?: string;
}

const SPANISH_HINT_WORDS = /\b(nosotros|servicios|ingenier[íi]a|software|inteligencia|artificial|soluciones|equipo|contacto|desarrollo)\b/i;

/**
 * Radar de descubrimiento de empresas del mercado oculto.
 * Soporta ingesta manual de dominios (con evidencia ya recopilada) y extracción
 * ligera opcional desde el HTML público de la web para detectar stack y hooks.
 */
@Injectable()
export class OutreachDiscoveryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: JsonLogger,
  ) {}

  async discover(
    targets: DiscoveryTargetInput[],
    defaultSourceQuery?: string,
    now: Date = new Date(),
  ): Promise<{
    candidates: DiscoveredCompanyCandidate[];
    skipped: SkippedTarget[];
  }> {
    const candidates: DiscoveredCompanyCandidate[] = [];
    const skipped: SkippedTarget[] = [];
    const seenInBatch = new Set<string>();
    const cutoff = new Date(
      now.getTime() - OUTREACH_DEDUP_DAYS * 24 * 60 * 60 * 1000,
    );

    for (const target of targets) {
      const domain = normalizeDomain(target.domain);
      if (!domain || !domain.includes('.')) {
        skipped.push({ domain: target.domain, reason: 'invalid_domain' });
        continue;
      }

      if (seenInBatch.has(domain)) {
        skipped.push({ domain, reason: 'duplicate_within_90_days' });
        continue;
      }
      seenInBatch.add(domain);

      const existing = await this.prisma.outreachCompany.findUnique({
        where: { domain },
        select: {
          id: true,
          status: true,
          updatedAt: true,
          drafts: {
            select: { sentAt: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
        },
      });

      if (existing) {
        const lastActivity =
          existing.drafts[0]?.sentAt ??
          existing.drafts[0]?.createdAt ??
          existing.updatedAt;
        if (existing.status === 'in_outreach' || existing.status === 'replied') {
          skipped.push({
            domain,
            reason: 'already_in_outreach',
            existingCompanyId: existing.id,
          });
          continue;
        }
        if (lastActivity >= cutoff) {
          skipped.push({
            domain,
            reason: 'duplicate_within_90_days',
            existingCompanyId: existing.id,
          });
          continue;
        }
      }

      const websiteUrl =
        target.websiteUrl ?? `https://${domain}`;
      const fetched = target.fetchWebsite
        ? await this.fetchWebsiteSignals(websiteUrl)
        : null;

      const detectedStack = mergeUniqueStrings([
        ...(target.detectedStack ?? []),
        ...(fetched?.detectedStack ?? []),
      ]);

      const validHooks = filterVerifiableHooks([
        ...(target.evidenceHooks ?? []),
        ...(fetched?.evidenceHooks ?? []),
      ]);

      const socialLinks = mergeSocialLinks(
        target.socialLinks as SocialLinksMap | undefined,
        fetched?.socialLinks,
      );

      const companyName =
        target.companyName?.trim() ||
        fetched?.companyName ||
        domainToCompanyName(domain);

      const language: OutreachLanguage =
        target.language ?? fetched?.language ?? 'en';

      const contactEmail =
        target.contactEmail?.trim() ||
        fetched?.contactEmail ||
        null;

      candidates.push({
        domain,
        companyName,
        websiteUrl,
        countryRegion: target.countryRegion ?? null,
        language,
        segment: target.segment,
        detectedStack,
        evidenceHooks: validHooks,
        socialLinks,
        contactEmail,
        contactName: target.contactName ?? null,
        contactRole: target.contactRole ?? null,
        sourceQuery: target.sourceQuery ?? defaultSourceQuery ?? null,
      });
    }

    return { candidates, skipped };
  }

  /** Extrae señales públicas (título, meta description, stack, redes y email) sin fallar el lote. */
  async fetchWebsiteSignals(url: string): Promise<{
    companyName?: string;
    detectedStack: string[];
    evidenceHooks: EvidenceHook[];
    socialLinks: SocialLinksMap;
    contactEmail: string | null;
    language: OutreachLanguage;
  }> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'user-agent': 'CVHarness-OutreachRadar/1.0 (+https://www.artagdev.com.co)',
          accept: 'text/html,application/xhtml+xml',
        },
      }).finally(() => clearTimeout(timeout));

      if (!res.ok) {
        return {
          detectedStack: [],
          evidenceHooks: [],
          socialLinks: {},
          contactEmail: null,
          language: 'en',
        };
      }

      const html = await res.text();
      const signals = parseHtmlSignals(html, url);

      if (!signals.contactEmail) {
        const domain = normalizeDomain(url);
        const discoveredLinks = extractCandidateContactUrls(html, url);
        const subpageEmail = await this.probeContactSubpages(
          url,
          domain,
          discoveredLinks,
        );
        if (subpageEmail) {
          signals.contactEmail = subpageEmail;
        }
      }

      return signals;
    } catch (err) {
      this.logger.warn(
        {
          msg: 'no se pudo leer HTML público en discovery',
          url,
          error: err instanceof Error ? err.message : String(err),
        },
        OutreachDiscoveryService.name,
      );
      return {
        detectedStack: [],
        evidenceHooks: [],
        socialLinks: {},
        contactEmail: null,
        language: 'en',
      };
    }
  }

  /**
   * Busca y corrobora el correo corporativo de una empresa combinando:
   * 1) Home + enlaces internos de contacto / política de datos (Ley 1581 / habeas data)
   * 2) Fallback con Serper.dev (snippets + top páginas del propio dominio)
   */
  async findCompanyEmail(
    companyName: string,
    domain: string,
    websiteUrl: string,
    isColombia = true,
  ): Promise<{ email: string | null; source: 'website' | 'serper' | null }> {
    const signals = await this.fetchWebsiteSignals(websiteUrl);
    if (signals.contactEmail) {
      return { email: signals.contactEmail, source: 'website' };
    }

    if (env.SERPER_API_KEY.length === 0) {
      return { email: null, source: null };
    }

    const query = isColombia
      ? `"${companyName}" ("@${domain}" OR correo OR contacto OR "política de datos")`
      : `"${companyName}" ("@${domain}" OR email OR contact OR careers)`;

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
          num: 8,
        }),
      }).finally(() => clearTimeout(timeout));

      if (!res.ok) return { email: null, source: null };
      const data = (await res.json()) as {
        organic?: Array<{ link?: string; snippet?: string }>;
      };
      const organic = data.organic ?? [];
      const snippetEmails = extractEmailsFromText(
        organic.map((o) => o.snippet ?? '').join(' '),
      );
      const bestFromSnippet = pickBestCompanyEmail(snippetEmails, domain);
      if (bestFromSnippet) {
        return { email: bestFromSnippet, source: 'serper' };
      }

      // Si el snippet no mostró el email completo, revisa hasta 2 URLs del propio dominio devueltas por Serper.
      const domainUrls = organic
        .map((o) => o.link)
        .filter((link): link is string => {
          if (!link) return false;
          try {
            return normalizeDomain(new URL(link).hostname) === normalizeDomain(domain);
          } catch {
            return false;
          }
        })
        .slice(0, 2);

      for (const targetUrl of domainUrls) {
        try {
          const c = new AbortController();
          const t = setTimeout(() => c.abort(), 4000);
          const pageRes = await fetch(targetUrl, {
            signal: c.signal,
            headers: {
              'user-agent': 'CVHarness-OutreachRadar/1.0 (+https://www.artagdev.com.co)',
              accept: 'text/html',
            },
          }).finally(() => clearTimeout(t));
          if (!pageRes.ok) continue;
          const pageHtml = await pageRes.text();
          const found = extractEmailsFromHtml(pageHtml, domain);
          if (found) return { email: found, source: 'serper' };
        } catch {
          /* ignore */
        }
      }
    } catch (err) {
      this.logger.warn(
        {
          msg: 'falló búsqueda Serper de email',
          companyName,
          domain,
          err: err instanceof Error ? err.message : String(err),
        },
        OutreachDiscoveryService.name,
      );
    }

    return { email: null, source: null };
  }

  private async probeContactSubpages(
    baseUrl: string,
    companyDomain: string,
    discoveredUrls: string[] = [],
  ): Promise<string | null> {
    const defaultPaths = [
      '/contacto',
      '/contact',
      '/politica-de-privacidad',
      '/politica-de-datos',
      '/tratamiento-de-datos',
      '/habeas-data',
      '/aviso-legal',
      '/trabaja-con-nosotros',
      '/careers',
      '/nosotros',
      '/about',
    ];
    let origin: string;
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      return null;
    }

    const targets = [
      ...new Set([
        ...discoveredUrls,
        ...defaultPaths.map((p) => `${origin}${p}`),
      ]),
    ].slice(0, 10);

    for (const targetUrl of targets) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3000);
        const res = await fetch(targetUrl, {
          signal: controller.signal,
          headers: {
            'user-agent': 'CVHarness-OutreachRadar/1.0 (+https://www.artagdev.com.co)',
            accept: 'text/html',
          },
        }).finally(() => clearTimeout(timeout));
        if (!res.ok) continue;
        const html = await res.text();
        const found = extractEmailsFromHtml(html, companyDomain);
        if (found) return found;
      } catch {
        /* ignore subpage timeout/network errors */
      }
    }
    return null;
  }
}

const CONTACT_LINK_HINT_RE =
  /(contact|contacto|privacidad|privacy|datos|habeas|legal|nosotros|about|career|trabaja|talento|empleo)/i;

export function extractCandidateContactUrls(
  html: string,
  baseUrl: string,
): string[] {
  const $ = cheerio.load(html);
  let origin: string;
  let baseDomain: string;
  try {
    const parsed = new URL(baseUrl);
    origin = parsed.origin;
    baseDomain = normalizeDomain(parsed.hostname);
  } catch {
    return [];
  }

  const found: string[] = [];
  $('a[href]').each((_, el) => {
    const href = ($(el).attr('href') ?? '').trim();
    const text = $(el).text().trim();
    if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) {
      return;
    }
    if (!CONTACT_LINK_HINT_RE.test(href) && !CONTACT_LINK_HINT_RE.test(text)) {
      return;
    }
    try {
      const resolved = new URL(href, origin);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
      if (normalizeDomain(resolved.hostname) !== baseDomain) return;
      const clean = `${resolved.origin}${resolved.pathname}`;
      if (!found.includes(clean)) found.push(clean);
    } catch {
      /* ignore invalid href */
    }
  });
  return found.slice(0, 6);
}

export function extractEmailsFromHtml(
  html: string,
  companyDomain: string,
): string | null {
  const $ = cheerio.load(html);
  const collected: string[] = [];

  $('a[href^="mailto:"]').each((_, el) => {
    const href = $(el).attr('href') ?? '';
    const rawEmail = href.replace(/^mailto:/i, '').split('?')[0];
    if (rawEmail) collected.push(...extractEmailsFromText(rawEmail));
  });

  $('script, style, noscript').remove();
  const text = $('body').text();
  collected.push(...extractEmailsFromText(text));

  return pickBestCompanyEmail([...new Set(collected)], companyDomain);
}

export function parseHtmlSignals(
  html: string,
  sourceUrl: string,
): {
  companyName?: string;
  detectedStack: string[];
  evidenceHooks: EvidenceHook[];
  socialLinks: SocialLinksMap;
  contactEmail: string | null;
  language: OutreachLanguage;
} {
  const $ = cheerio.load(html);
  const title = $('title').first().text().trim();
  const metaDesc = (
    $('meta[name="description"]').attr('content') ??
    $('meta[property="og:description"]').attr('content') ??
    ''
  ).trim();
  const h1 = $('h1').first().text().trim();
  const langAttr = ($('html').attr('lang') ?? '').toLowerCase();

  // Extraer links a redes sociales antes de limpiar el DOM.
  const socialLinks: SocialLinksMap = {};
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    const classified = classifySocialUrl(href);
    if (classified && !socialLinks[classified.platform]) {
      socialLinks[classified.platform] = classified.url;
    }
  });

  const companyDomain = normalizeDomain(sourceUrl);
  const contactEmail = extractEmailsFromHtml(html, companyDomain);

  $('script, style, noscript').remove();
  const bodyText = $('body').text().replace(/\s+/g, ' ').trim();
  const lowered = `${title} ${metaDesc} ${h1} ${bodyText}`.toLowerCase();

  const detectedStack = TECH_DICTIONARY.filter((tech) => {
    const escaped = tech.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i');
    return re.test(lowered);
  });

  const evidenceHooks: EvidenceHook[] = [];
  if (metaDesc.length >= 20) {
    evidenceHooks.push({
      fact: metaDesc.slice(0, 220),
      url: sourceUrl,
      sourceType: 'meta_description',
    });
  } else if (h1.length >= 10) {
    evidenceHooks.push({
      fact: h1.slice(0, 180),
      url: sourceUrl,
      sourceType: 'h1',
    });
  }

  const language: OutreachLanguage = langAttr.startsWith('es')
    ? 'es'
    : SPANISH_HINT_WORDS.test(`${title} ${metaDesc} ${h1}`)
      ? 'es'
      : 'en';

  const companyName = title
    ? title.split(/[|\-–—]/)[0].trim().slice(0, 80)
    : undefined;

  return {
    companyName: companyName || undefined,
    detectedStack: [...new Set(detectedStack)],
    evidenceHooks: filterVerifiableHooks(evidenceHooks),
    socialLinks,
    contactEmail,
    language,
  };
}

export function filterVerifiableHooks(hooks: EvidenceHook[]): EvidenceHook[] {
  const seen = new Set<string>();
  const result: EvidenceHook[] = [];
  for (const hook of hooks) {
    const fact = hook.fact?.trim();
    const url = hook.url?.trim();
    if (!fact || !url) continue;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    } catch {
      continue;
    }
    const key = `${fact.toLowerCase()}|${url.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      fact,
      url,
      ...(hook.sourceType ? { sourceType: hook.sourceType } : {}),
    });
  }
  return result;
}

function mergeUniqueStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const clean = item.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    result.push(clean);
  }
  return result;
}

function domainToCompanyName(domain: string): string {
  const label = domain.split('.')[0] ?? domain;
  return label
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}
