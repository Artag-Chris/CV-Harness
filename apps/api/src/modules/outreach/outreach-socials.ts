export type SocialPlatform =
  | 'linkedin'
  | 'instagram'
  | 'facebook'
  | 'x'
  | 'youtube'
  | 'tiktok'
  | 'github';

export type SocialLinksMap = Partial<Record<SocialPlatform, string>>;

const PLATFORM_MATCHERS: Array<{ platform: SocialPlatform; re: RegExp }> = [
  { platform: 'linkedin', re: /(^|\.)linkedin\.com$/i },
  { platform: 'instagram', re: /(^|\.)instagram\.com$/i },
  { platform: 'facebook', re: /(^|\.)facebook\.com$/i },
  { platform: 'x', re: /(^|\.)(x\.com|twitter\.com)$/i },
  { platform: 'youtube', re: /(^|\.)youtube\.com$/i },
  { platform: 'tiktok', re: /(^|\.)tiktok\.com$/i },
  { platform: 'github', re: /(^|\.)github\.com$/i },
];

const IGNORE_PATH_RE =
  /^\/?(share|sharer|intent|login|signup|home|watch|search|hashtag|privacy|terms|help|about|policies|dialog)\b/i;

export function classifySocialUrl(rawUrl: string): {
  platform: SocialPlatform;
  url: string;
} | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const matched = PLATFORM_MATCHERS.find((m) => m.re.test(host));
    if (!matched) return null;
    const pathname = parsed.pathname.replace(/\/+$/, '');
    if (!pathname || pathname === '/' || IGNORE_PATH_RE.test(pathname)) {
      return null;
    }
    // Para LinkedIn guardamos company/school/in; evitamos links de feed/jobs.
    if (
      matched.platform === 'linkedin' &&
      /^\/(jobs|feed|learning|pulse)\b/i.test(pathname)
    ) {
      return null;
    }
    return {
      platform: matched.platform,
      url: `${parsed.protocol}//${parsed.hostname}${pathname}`,
    };
  } catch {
    return null;
  }
}

export function mergeSocialLinks(
  ...maps: Array<SocialLinksMap | null | undefined>
): SocialLinksMap {
  const merged: SocialLinksMap = {};
  for (const map of maps) {
    if (!map || typeof map !== 'object') continue;
    for (const [key, value] of Object.entries(map)) {
      if (typeof value !== 'string' || !value.trim()) continue;
      const classified = classifySocialUrl(value);
      if (!classified) continue;
      if (!merged[classified.platform]) {
        merged[classified.platform] = classified.url;
      } else if (key === classified.platform && !merged[key]) {
        merged[key] = classified.url;
      }
    }
  }
  return merged;
}

export function toSocialsCsv(
  rows: Array<{
    companyName: string;
    domain: string;
    segment: string;
    countryRegion: string | null;
    language: string;
    fitScore: number;
    status: string;
    websiteUrl: string;
    socialLinks: SocialLinksMap;
  }>,
): string {
  const header = [
    'company_name',
    'domain',
    'segment',
    'country_region',
    'language',
    'fit_score',
    'status',
    'website_url',
    'linkedin',
    'instagram',
    'facebook',
    'x',
    'youtube',
    'tiktok',
    'github',
  ];
  const esc = (v: unknown) => {
    const str = String(v ?? '');
    return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };
  const lines = rows.map((r) =>
    [
      r.companyName,
      r.domain,
      r.segment,
      r.countryRegion ?? '',
      r.language,
      r.fitScore,
      r.status,
      r.websiteUrl,
      r.socialLinks.linkedin ?? '',
      r.socialLinks.instagram ?? '',
      r.socialLinks.facebook ?? '',
      r.socialLinks.x ?? '',
      r.socialLinks.youtube ?? '',
      r.socialLinks.tiktok ?? '',
      r.socialLinks.github ?? '',
    ]
      .map(esc)
      .join(','),
  );
  return [header.join(','), ...lines].join('\n');
}
