const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,24}/g;

const JUNK_LOCAL_RE =
  /^(noreply|no-reply|donotreply|do-not-reply|mailer-daemon|postmaster|sentry|abuse|privacy|legal|dmca|webmaster|root|admin@example)$/i;

const JUNK_DOMAIN_RE =
  /(example\.com|example\.org|sentry\.io|wixpress\.com|wordpress\.org|cloudflare\.com|google\.com|googleapis\.com|gstatic\.com|w3\.org|schema\.org|github\.com|yourdomain\.com|domain\.com|email\.com|test\.com|localhost)/i;

const ASSET_EXT_RE = /\.(png|jpg|jpeg|gif|svg|webp|ico|css|js|woff|woff2|ttf|pdf|zip)$/i;

const PRIORITY_HIGH_RE =
  /^(talento|talent|rrhh|rh|hr|humanresources|seleccion|reclutamiento|recruiting|careers|career|jobs|job|empleo|empleos|people|hiring|work)/i;

const PRIORITY_MED_RE =
  /^(cto|tech|engineering|dev|founder|founders|ceo|director|lider|leadership)/i;

const PRIORITY_LOW_RE =
  /^(hola|hello|hi|contacto|contact|info|team|equipo|comercial|ventas|sales|soporte|support)/i;

export function extractEmailsFromText(text: string): string[] {
  const matches = text.match(EMAIL_RE) ?? [];
  const seen = new Set<string>();
  const clean: string[] = [];

  for (const raw of matches) {
    const email = raw.trim().toLowerCase().replace(/[.,;:)>\]'"]+$/, '');
    if (email.length < 6 || email.length > 120) continue;
    if (ASSET_EXT_RE.test(email)) continue;

    const parts = email.split('@');
    if (parts.length !== 2) continue;
    const [local, domain] = parts;
    if (!local || !domain || !domain.includes('.')) continue;
    if (JUNK_LOCAL_RE.test(local) || JUNK_DOMAIN_RE.test(domain)) continue;
    if (seen.has(email)) continue;
    seen.add(email);
    clean.push(email);
  }
  return clean;
}

export function pickBestCompanyEmail(
  emails: string[],
  companyDomain: string,
): string | null {
  if (emails.length === 0) return null;
  const targetDomain = companyDomain.toLowerCase().replace(/^www\./, '');

  const scored = emails.map((email) => {
    const [local, domain] = email.split('@');
    let score = 0;

    if (domain === targetDomain || domain.endsWith(`.${targetDomain}`)) {
      score += 100;
    } else if (targetDomain.includes(domain.split('.')[0] ?? '')) {
      score += 20;
    }

    if (PRIORITY_HIGH_RE.test(local)) score += 50;
    else if (PRIORITY_MED_RE.test(local)) score += 35;
    else if (PRIORITY_LOW_RE.test(local)) score += 15;

    return { email, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.email ?? null;
}
