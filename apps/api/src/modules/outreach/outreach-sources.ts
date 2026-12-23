import { OutreachLanguage, OutreachSegment } from './outreach.types';

export interface DiscoverySourcePreset {
  id: string;
  label: string;
  scope: 'global' | 'local_colombia';
  url: string;
  defaultSegment: OutreachSegment;
  defaultLanguage: OutreachLanguage;
  description: string;
  sampleQueries: string[];
}

/**
 * Catálogo curado de fuentes para alimentar el Hidden Market Radar,
 * separando prospección global (YC, Clutch, HN, Product Hunt) y
 * prospección localizada en Colombia (local_colombia).
 */
export const DISCOVERY_SOURCE_PRESETS: DiscoverySourcePreset[] = [
  {
    id: 'yc_companies',
    label: 'Y Combinator Directory',
    scope: 'global',
    url: 'https://www.ycombinator.com/companies',
    defaultSegment: 'ai_startup',
    defaultLanguage: 'en',
    description:
      'Startups B2B e IA financiadas (cohortes recientes) que rara vez publican todo en LinkedIn.',
    sampleQueries: [
      'site:ycombinator.com/companies "AI" "B2B" "TypeScript"',
      'site:ycombinator.com/companies "agents" "PostgreSQL"',
    ],
  },
  {
    id: 'clutch_nearshore',
    label: 'Clutch Nearshore & AI Studios',
    scope: 'global',
    url: 'https://clutch.co/developers/artificial-intelligence',
    defaultSegment: 'nearshore_studio',
    defaultLanguage: 'en',
    description:
      'Agencias boutique y estudios nearshore de desarrollo de IA y backend con demanda de perfiles senior.',
    sampleQueries: [
      '"NestJS" "AI agents" agency OR studio',
      '"nearshore" "TypeScript" "LLM" engineering studio',
    ],
  },
  {
    id: 'hn_who_is_hiring',
    label: 'Hacker News — Who is Hiring',
    scope: 'global',
    url: 'https://news.ycombinator.com/submitted?id=whoishiring',
    defaultSegment: 'ai_startup',
    defaultLanguage: 'en',
    description:
      'Hilo mensual con contacto directo a Founders y CTOs sin filtro ATS.',
    sampleQueries: [
      'site:news.ycombinator.com "Who is hiring" "TypeScript" "AI"',
      'site:news.ycombinator.com "REMOTE" "LATAM" "NestJS" OR "PostgreSQL"',
    ],
  },
  {
    id: 'product_hunt_b2b',
    label: 'Product Hunt (B2B / AI)',
    scope: 'global',
    url: 'https://www.producthunt.com/topics/artificial-intelligence',
    defaultSegment: 'b2b_saas',
    defaultLanguage: 'en',
    description:
      'Productos SaaS recién lanzados que necesitan endurecer prototipos de IA para producción.',
    sampleQueries: [
      'site:producthunt.com "AI agent" "SaaS" "workflow"',
    ],
  },
  {
    id: 'github_orgs',
    label: 'GitHub Orgs (Stack Match)',
    scope: 'global',
    url: 'https://github.com/search?q=nestjs+pgvector&type=repositories',
    defaultSegment: 'industrial_ai',
    defaultLanguage: 'en',
    description:
      'Organizaciones con repos públicos usando NestJS, BullMQ, pgvector o pipelines de RAG.',
    sampleQueries: [
      'nestjs pgvector bullmq',
      'llm semantic-cache typescript',
    ],
  },
  // ─── Local Colombia ──────────────────────────────────────────────────────
  {
    id: 'colombia_ruta_n',
    label: 'Ruta N Medellín & Ecosistema Tech',
    scope: 'local_colombia',
    url: 'https://www.rutanmedellin.org/',
    defaultSegment: 'local_colombia',
    defaultLanguage: 'es',
    description:
      'Empresas de software, analítica e IA en Medellín y Antioquia con operaciones B2B.',
    sampleQueries: [
      '"Medellín" "inteligencia artificial" software B2B',
      '"Ruta N" startup OR empresa "TypeScript" OR "Node.js"',
    ],
  },
  {
    id: 'colombia_fintech',
    label: 'Colombia Fintech & SaaS B2B',
    scope: 'local_colombia',
    url: 'https://www.colombiafintech.co/',
    defaultSegment: 'local_colombia',
    defaultLanguage: 'es',
    description:
      'Fintechs y SaaS B2B en Bogotá, Medellín, Cali y Barranquilla con alto uso de APIs, webhooks e IA.',
    sampleQueries: [
      'site:colombiafintech.co startup OR empresa',
      '"Bogotá" "SaaS" "inteligencia artificial" OR "WhatsApp" API',
    ],
  },
  {
    id: 'colombia_apps_eje',
    label: 'Apps.co & Eje Cafetero / Pereira',
    scope: 'local_colombia',
    url: 'https://apps.co/',
    defaultSegment: 'local_colombia',
    defaultLanguage: 'es',
    description:
      'Estudios de software y empresas digitales en Pereira, Manizales, Armenia y resto del país.',
    sampleQueries: [
      '"Pereira" OR "Eje Cafetero" "desarrollo de software" "IA"',
      '"Colombia" "agentes de IA" OR "automatización" "WhatsApp"',
    ],
  },
  {
    id: 'colombia_getonboard',
    label: 'Get on Board / Torre (Señales Colombia)',
    scope: 'local_colombia',
    url: 'https://www.getonbrd.com/jobs/colombia',
    defaultSegment: 'local_colombia',
    defaultLanguage: 'es',
    description:
      'Empresas contratando en Colombia para detectar stack real y contactar directo al área técnica.',
    sampleQueries: [
      '"Colombia" "NestJS" OR "TypeScript" "PostgreSQL"',
      '"desarrollo software" "remoto Colombia" "LLM" OR "IA"',
    ],
  },
];
