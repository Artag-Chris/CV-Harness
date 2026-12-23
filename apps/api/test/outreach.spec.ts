import { BadRequestException, ConflictException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { OutreachComposerService } from '../src/modules/outreach/outreach-composer.service';
import {
  OutreachDiscoveryService,
  filterVerifiableHooks,
  parseHtmlSignals,
} from '../src/modules/outreach/outreach-discovery.service';
import { OutreachProfilerService } from '../src/modules/outreach/outreach-profiler.service';
import { OutreachService } from '../src/modules/outreach/outreach.service';
import {
  OutreachVacancyBridgeService,
  extractDirectCompanyDomain,
  extractSocialLinksFromSearchHtml,
  isLocalColombiaVacancy,
  isThirdPartyJobBoard,
  pickCompanyDomainFromSearchHtml,
  pickSignalsFromSerperResults,
} from '../src/modules/outreach/outreach-vacancy-bridge.service';
import { toSocialsCsv } from '../src/modules/outreach/outreach-socials';
import {
  extractEmailsFromText,
  pickBestCompanyEmail,
} from '../src/modules/outreach/outreach-emails';
import {
  CANDIDATE_PROFILE,
  OUTREACH_DAILY_SEND_LIMIT,
  OUTREACH_MAX_WORDS,
  countWords,
  normalizeDomain,
} from '../src/modules/outreach/outreach.types';

const noopLogger = {
  log: () => {},
  warn: () => {},
  error: () => {},
};

const mockLlm = (result: Record<string, unknown> | null = null) => ({
  name: 'mock',
  json: () => Promise.resolve(result),
});

describe('OutreachDiscoveryService', () => {
  it('normaliza dominios y filtra evidence hooks sin URL válida', () => {
    expect(normalizeDomain('https://www.Example.COM/careers?ref=1')).toBe('example.com');
    const valid = filterVerifiableHooks([
      { fact: 'Builds AI workflows', url: 'https://example.com/ai' },
      { fact: 'Invalid url hook', url: 'ftp://example.com/bad' },
      { fact: 'Builds AI workflows', url: 'https://example.com/ai' },
    ]);
    expect(valid).toHaveLength(1);
    expect(valid[0].url).toBe('https://example.com/ai');
  });

  it('extrae stack y señales desde HTML público', () => {
    const html = `
      <html lang="es">
        <head>
          <title>Taller IA | Ingeniería</title>
          <meta name="description" content="Construimos agentes de inteligencia artificial con NestJS, PostgreSQL y Redis." />
        </head>
        <body><h1>Soluciones en producción</h1><p>Usamos TypeScript, pgvector y BullMQ.</p></body>
      </html>`;
    const signals = parseHtmlSignals(html, 'https://talleria.co');
    expect(signals.language).toBe('es');
    expect(signals.companyName).toBe('Taller IA');
    expect(signals.detectedStack).toEqual(
      expect.arrayContaining(['nestjs', 'postgresql', 'redis', 'typescript', 'pgvector', 'bullmq']),
    );
    expect(signals.evidenceHooks[0]?.url).toBe('https://talleria.co');
  });

  it('aplica deduplicación estricta de 90 días', async () => {
    const recent = new Date('2026-12-01T00:00:00Z');
    const now = new Date('2026-12-23T00:00:00Z');
    const prisma = {
      outreachCompany: {
        findUnique: ({ where }: { where: { domain: string } }) => {
          if (where.domain === 'recent.io') {
            return Promise.resolve({
              id: 'c1',
              status: 'qualified',
              updatedAt: recent,
              drafts: [{ sentAt: null, createdAt: recent }],
            });
          }
          return Promise.resolve(null);
        },
      },
    };
    const service = new OutreachDiscoveryService(prisma as never, noopLogger as never);
    const res = await service.discover(
      [
        { domain: 'recent.io', segment: 'ai_startup' },
        { domain: 'fresh.io', segment: 'nearshore_studio' },
        { domain: 'fresh.io', segment: 'nearshore_studio' },
      ],
      'seed-q1',
      now,
    );
    expect(res.candidates.map((c) => c.domain)).toEqual(['fresh.io']);
    expect(res.skipped).toHaveLength(2);
    expect(res.skipped[0].reason).toBe('duplicate_within_90_days');
  });
});

describe('OutreachProfilerService', () => {
  it('calcula fit_score >= 70, matched_strengths y honest_gaps con citas reales', async () => {
    const profiler = new OutreachProfilerService(mockLlm(null) as never);
    const result = await profiler.profileCompany({
      domain: 'acme-ai.io',
      companyName: 'Acme AI',
      websiteUrl: 'https://acme-ai.io',
      countryRegion: 'US',
      language: 'en',
      segment: 'ai_startup',
      detectedStack: ['nestjs', 'typescript', 'postgresql', 'pgvector', 'python'],
      evidenceHooks: [
        { fact: 'Builds B2B AI agents for logistics teams', url: 'https://acme-ai.io/platform' },
      ],
      socialLinks: {},
      contactEmail: 'cto@acme-ai.io',
      contactName: 'Alex',
      contactRole: 'CTO',
      sourceQuery: 'ai startup',
    });

    expect(result.fitScore).toBeGreaterThanOrEqual(70);
    expect(result.fitScore).toBeLessThanOrEqual(100);
    expect(result.qualified).toBe(true);
    expect(result.status).toBe('qualified');
    expect(result.matchedStrengths.map((s) => s.skill)).toContain('nestjs');
    expect(result.honestGaps.map((g) => g.skill)).toEqual(['python']);
    expect(result.honestGaps[0].evidenceUrl).toBe('https://acme-ai.io/platform');
    expect(result.recommendedCaseStudies).toHaveLength(2);
    expect(result.source).toBe('rules');
  });

  it('ignora alucinaciones del LLM que citen skills fuera del perfil confirmado', async () => {
    const profiler = new OutreachProfilerService(
      mockLlm({
        fit_score: 82,
        matched_strengths: [
          { skill: 'kubernetes', caseStudy: 'Fake', evidenceUrl: 'https://fake.com' },
          { skill: 'nestjs', caseStudy: 'Atiende', evidenceUrl: 'https://acme.io/about' },
        ],
        honest_gaps: [
          { skill: 'elixir', note: 'Not primary stack', evidenceUrl: 'https://acme.io/about' },
        ],
      }) as never,
    );

    const result = await profiler.profileCompany({
      domain: 'acme.io',
      companyName: 'Acme',
      websiteUrl: 'https://acme.io',
      countryRegion: 'US',
      language: 'en',
      segment: 'b2b_saas',
      detectedStack: ['nestjs', 'elixir'],
      evidenceHooks: [{ fact: 'Uses Elixir and NestJS', url: 'https://acme.io/about' }],
      socialLinks: {},
      contactEmail: null,
      contactName: null,
      contactRole: null,
      sourceQuery: null,
    });

    expect(result.source).toBe('llm');
    expect(result.matchedStrengths.map((s) => s.skill)).toEqual(['nestjs']);
    expect(result.honestGaps.map((g) => g.skill)).toEqual(['elixir']);
  });

  it('hace fallback determinístico si el LLM lanza error (ej. HTTP 402 Insufficient Balance)', async () => {
    const failingLlm = {
      name: 'deepseek',
      json: () => Promise.reject(new Error('DeepSeek HTTP 402: Insufficient Balance')),
    };
    const profiler = new OutreachProfilerService(failingLlm as never);
    const result = await profiler.profileCompany({
      domain: 'rmsoft.com.co',
      companyName: 'RMSOFT',
      websiteUrl: 'https://www.rmsoft.com.co/',
      countryRegion: 'Pereira / Eje Cafetero, Colombia',
      language: 'es',
      segment: 'local_colombia',
      detectedStack: ['typescript', 'postgresql'],
      evidenceHooks: [{ fact: 'Desarrollo de software', url: 'https://www.rmsoft.com.co/' }],
      socialLinks: {},
      contactEmail: null,
      contactName: null,
      contactRole: null,
      sourceQuery: 'local_colombia',
    });

    expect(result.source).toBe('rules');
    expect(result.fitScore).toBeGreaterThanOrEqual(0);
  });
});

describe('OutreachComposerService', () => {
  it('genera borradores <140 palabras en EN y ES con UTM y honest gap', async () => {
    const profiler = new OutreachProfilerService(mockLlm(null) as never);
    const profiled = await profiler.profileCompany({
      domain: 'acme-ai.io',
      companyName: 'Acme AI',
      websiteUrl: 'https://acme-ai.io',
      countryRegion: 'US',
      language: 'en',
      segment: 'ai_startup',
      detectedStack: ['nestjs', 'typescript', 'postgresql', 'pgvector', 'fastapi'],
      evidenceHooks: [{ fact: 'Builds production AI workflows for ops', url: 'https://acme-ai.io' }],
      contactEmail: 'founder@acme-ai.io',
      contactName: 'Sam',
      contactRole: 'Founder',
      sourceQuery: null,
    });

    const composer = new OutreachComposerService(mockLlm(null) as never);
    const en = await composer.compose({
      companyName: 'Acme AI',
      contactName: 'Sam',
      language: 'en',
      profiled,
    });
    const es = await composer.compose({
      companyName: 'Acme AI',
      contactName: 'Sam',
      language: 'es',
      profiled,
    });

    expect(countWords(en.bodyText)).toBeLessThan(OUTREACH_MAX_WORDS);
    expect(en.bodyText).toContain(CANDIDATE_PROFILE.portfolio_url);
    expect(en.bodyText.toLowerCase()).toContain('fastapi');

    expect(countWords(es.bodyText)).toBeLessThan(OUTREACH_MAX_WORDS);
    expect(es.bodyText).toContain(CANDIDATE_PROFILE.portfolio_url);
    expect(es.bodyText.toLowerCase()).toContain('fastapi');
  });

  it('hace fallback a plantilla si el LLM supera 140 palabras', async () => {
    const longBody = `${'word '.repeat(150)} ${CANDIDATE_PROFILE.portfolio_url}`;
    const composer = new OutreachComposerService(
      mockLlm({ subject: 'Long', body_text: longBody }) as never,
    );
    const draft = await composer.compose({
      companyName: 'Acme',
      language: 'en',
      profiled: {
        fitScore: 80,
        matchedStrengths: [],
        honestGaps: [],
        evidenceHooks: [{ fact: 'Ships B2B SaaS', url: 'https://acme.io' }],
        recommendedCaseStudies: CANDIDATE_PROFILE.case_studies.slice(0, 2),
        recommendedCvVariant: 'ai_systems_backend',
        qualified: true,
        status: 'qualified',
        source: 'rules',
      },
    });
    expect(draft.source).toBe('template');
    expect(countWords(draft.bodyText)).toBeLessThan(OUTREACH_MAX_WORDS);
  });
});

describe('OutreachService human-in-the-loop gate', () => {
  function makePrisma(initialDraft: Record<string, unknown>, sentToday = 0) {
    const events: Record<string, unknown>[] = [];
    const companyUpdates: Record<string, unknown>[] = [];
    let draftState = { ...initialDraft };

    return {
      events,
      companyUpdates,
      getDraft: () => draftState,
      prisma: {
        outreachDraft: {
          findUnique: () => Promise.resolve({ ...draftState }),
          update: ({ data }: { data: Record<string, unknown> }) => {
            draftState = { ...draftState, ...data };
            return Promise.resolve({ ...draftState });
          },
          count: () => Promise.resolve(sentToday),
        },
        outreachEvent: {
          create: ({ data }: { data: Record<string, unknown> }) => {
            events.push(data);
            return Promise.resolve({ id: `ev-${events.length}`, ...data });
          },
        },
        outreachCompany: {
          update: ({ data }: { data: Record<string, unknown> }) => {
            companyUpdates.push(data);
            return Promise.resolve(data);
          },
        },
      },
    };
  }

  it('solo aprueba borradores en pending_review y bloquea mark-sent sin aprobar', async () => {
    const store = makePrisma({
      id: 'd1',
      companyId: 'c1',
      subject: 'Hello',
      bodyText: 'Short honest outreach body under limit.',
      approvalStatus: 'pending_review',
    });
    const service = new OutreachService(
      store.prisma as never,
      {} as never,
      {} as never,
      {} as never,
      noopLogger as never,
    );

    await expect(service.markDraftSent('d1')).rejects.toBeInstanceOf(ConflictException);

    const approved = await service.approveDraft('d1');
    expect(approved.approvalStatus).toBe('approved');
    await expect(service.approveDraft('d1')).rejects.toBeInstanceOf(ConflictException);

    const sent = await service.markDraftSent('d1', { externalMessageId: 'msg-123' });
    expect(sent.approvalStatus).toBe('sent');
    expect(store.events[0]?.eventType).toBe('sent');
    expect(store.companyUpdates[0]?.status).toBe('in_outreach');
  });

  it('respeta el límite diario seguro de envíos y registra respuestas', async () => {
    const store = makePrisma(
      {
        id: 'd2',
        companyId: 'c2',
        subject: 'Hello',
        bodyText: 'Short honest outreach body.',
        approvalStatus: 'approved',
      },
      OUTREACH_DAILY_SEND_LIMIT,
    );
    const service = new OutreachService(
      store.prisma as never,
      {} as never,
      {} as never,
      {} as never,
      noopLogger as never,
    );

    await expect(service.markDraftSent('d2')).rejects.toBeInstanceOf(BadRequestException);

    await service.recordEvent('d2', 'replied_positive', 'Wants intro call next week');
    expect(store.companyUpdates[0]?.status).toBe('replied');
  });
});

describe('OutreachVacancyBridgeService', () => {
  it('excluye portales terceros y detecta vacantes de Local Colombia', () => {
    expect(isThirdPartyJobBoard('co.linkedin.com')).toBe(true);
    expect(isThirdPartyJobBoard('jobs.lever.co')).toBe(true);
    expect(isThirdPartyJobBoard('acme-ai.com')).toBe(false);

    expect(extractDirectCompanyDomain('https://www.linkedin.com/jobs/view/123')).toBeNull();
    expect(extractDirectCompanyDomain('https://careers.rmsoft.com.co/dev')).toBe(
      'careers.rmsoft.com.co',
    );

    expect(isLocalColombiaVacancy('Pereira, Colombia')).toBe(true);
    expect(isLocalColombiaVacancy('Remote, US')).toBe(false);
    expect(
      isLocalColombiaVacancy(
        null,
        null,
        'https://www.elempleo.com/co/ofertas-trabajo/desarrollador-fullstack-junior-1886811470',
      ),
    ).toBe(true);
  });

  it('sincroniza por lotes saltando portales terceros, confidenciales y duplicados', async () => {
    let capturedTargets: Array<Record<string, unknown>> = [];
    const prisma = {
      vacancy: {
        findMany: () =>
          Promise.resolve([
            {
              id: 'v1',
              title: 'Senior Backend',
              company: 'Confidencial',
              url: 'https://empresa-x.com/job',
              location: 'Bogotá',
              descriptionRaw: 'NestJS',
              enrichment: null,
              matchScore: 90,
            },
            {
              id: 'v2',
              title: 'AI Engineer',
              company: 'Board Co',
              url: 'https://www.getonbrd.com/jobs/123',
              location: 'Remote',
              descriptionRaw: 'TypeScript',
              enrichment: null,
              matchScore: 88,
            },
            {
              id: 'v3',
              title: 'Full Stack NestJS',
              company: 'Existing Co',
              url: 'https://existing.com/jobs/1',
              location: 'Remote',
              descriptionRaw: 'NestJS',
              enrichment: null,
              matchScore: 85,
            },
            {
              id: 'v4',
              title: 'Ingeniero de IA NestJS',
              company: 'Acme CO',
              url: 'https://acme.com.co/careers/ai',
              location: 'Medellín, Colombia',
              descriptionRaw: 'Buscamos NestJS, PostgreSQL y Redis',
              enrichment: { summary: 'Agentes de IA en producción con NestJS', skills: ['nestjs'] },
              matchScore: 82,
            },
          ]),
      },
      outreachCompany: {
        findMany: () => Promise.resolve([{ domain: 'existing.com' }]),
      },
    };
    const outreach = {
      discoverAndPrepare: (targets: Array<Record<string, unknown>>) => {
        capturedTargets = targets;
        return Promise.resolve({
          processed: targets.map((t, i) => ({
            companyId: `c-${i}`,
            domain: String(t.domain),
            fitScore: 82,
            status: 'qualified',
            draftId: `d-${i}`,
            approvalStatus: 'pending_review',
          })),
          skipped: [],
        });
      },
    };

    const bridge = new OutreachVacancyBridgeService(
      prisma as never,
      outreach as never,
      noopLogger as never,
    );
    bridge.resolveCompanyDomain = () => Promise.resolve(null);
    const res = await bridge.syncBatch({ limit: 5, minMatchScore: 65 });

    expect(res.selected).toBe(1);
    expect(res.skippedReasons).toEqual({
      thirdPartyBoard: 1,
      unresolvedDomain: 1,
      confidentialCompany: 1,
      duplicateDomain: 1,
    });
    expect(capturedTargets[0]?.domain).toBe('acme.com.co');
    expect(capturedTargets[0]?.segment).toBe('local_colombia');
    expect(capturedTargets[0]?.language).toBe('es');
  });

  it('extrae el dominio real de la empresa desde resultados HTML de DuckDuckGo ignorando portales', () => {
    const html = `
      <div>
        <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://co.computrabajo.com/empresa-smart')}">Computrabajo</a>
        <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://www.instagram.com/smart_idiomas/')}">Instagram</a>
        <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://smart.edu.co/nosotros')}">Smart</a>
      </div>`;
    expect(pickCompanyDomainFromSearchHtml(html, 'Academia de Idioma Smart')).toBe('smart.edu.co');
  });

  it('captura redes sociales desde resultados DuckDuckGo y exporta CSV para social-harness', () => {
    const html = `
      <div>
        <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://www.instagram.com/smart_idiomas/')}">Instagram</a>
        <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://co.linkedin.com/company/smart-idiomas')}">LinkedIn</a>
        <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://www.linkedin.com/jobs/view/123')}">LinkedIn Jobs</a>
      </div>`;
    const socials = extractSocialLinksFromSearchHtml(html);
    expect(socials.instagram).toBe('https://www.instagram.com/smart_idiomas');
    expect(socials.linkedin).toBe('https://co.linkedin.com/company/smart-idiomas');

    const csv = toSocialsCsv([
      {
        companyName: 'Academia Smart',
        domain: 'smart.edu.co',
        segment: 'local_colombia',
        countryRegion: 'Bogotá, Colombia',
        language: 'es',
        fitScore: 77,
        status: 'qualified',
        websiteUrl: 'https://smart.edu.co',
        socialLinks: socials,
      },
    ]);
    expect(csv).toContain('company_name,domain,segment');
    expect(csv).toContain('https://www.instagram.com/smart_idiomas');
    expect(csv).toContain('https://co.linkedin.com/company/smart-idiomas');
  });

  it('resuelve dominio oficial y redes sociales desde JSON de Serper.dev', () => {
    const res = pickSignalsFromSerperResults(
      [
        { link: 'https://co.computrabajo.com/empresas/smart' },
        { link: 'https://smart.edu.co/contacto' },
        { link: 'https://www.instagram.com/smart_idiomas/' },
        { link: 'https://co.linkedin.com/company/academia-smart' },
      ],
      'Academia de Idioma Smart',
    );
    expect(res.domain).toBe('smart.edu.co');
    expect(res.socialLinks.instagram).toBe('https://www.instagram.com/smart_idiomas');
    expect(res.socialLinks.linkedin).toBe('https://co.linkedin.com/company/academia-smart');
  });

  it('extrae y prioriza correos corporativos filtrando basura', () => {
    const emails = extractEmailsFromText(
      'Escríbenos a noreply@ofima.com, contacto@ofima.com o talento@ofima.com. Logo en hero@2x.png y sentry@sentry.io',
    );
    expect(emails).toEqual(['contacto@ofima.com', 'talento@ofima.com']);
    expect(pickBestCompanyEmail(emails, 'ofima.com')).toBe('talento@ofima.com');
  });
});
