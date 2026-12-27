// Pure referrer categorization (no imports, no DB, no side effects).
// The host-extraction + classification rules here MUST stay in lock-step with
// the SQL backfill in scripts/migrations/backfill-004.js, so that live events
// and backfilled historical rows share the same referrer_source /
// referrer_medium taxonomy (case-insensitive host-includes matching).

const ORGANIC_HOSTS = [
    'google', 'bing.com', 'duckduckgo.com', 'yahoo', 'yandex',
    'ecosia.org', 'search.brave.com', 'startpage.com',
];

const SOCIAL_HOSTS = [
    'reddit.com', 'twitter.com', 'x.com', 'youtube.com', 'youtu.be',
    'discord.com', 'discord.gg', 'tiktok.com', 'facebook.com',
    'instagram.com', 'linkedin.com', 'twitch.tv',
];

function extractHost(urlOrHost) {
    return String(urlOrHost || '')
        .replace(/^https?:\/\//i, '')
        .split(/[/:?#]/, 1)[0]
        .toLowerCase();
}

// Build the list of internal domain suffixes for a tenant from its configured
// hostnames (plus its Metabase origin if configured). Defaults to nlquotes.com
// when no tenant is passed.
export function internalDomainsForTenant(tenant = null) {
    const domains = new Set();
    const hostnames = Array.isArray(tenant?.hostnames) && tenant.hostnames.length > 0
        ? tenant.hostnames
        : ['nlquotes.com'];

    for (const raw of hostnames) {
        const cleaned = String(raw || '')
            .toLowerCase()
            .replace(/^\*\./, '')
            .replace(/^www\./, '')
            .trim();
        if (cleaned && cleaned !== 'localhost') {
            domains.add(cleaned);
        }
    }

    if (tenant?.metabase?.publicDashboardUrl) {
        const mbHost = extractHost(tenant.metabase.publicDashboardUrl);
        if (mbHost) domains.add(mbHost);
    }

    if (domains.size === 0) domains.add('nlquotes.com');
    return [...domains];
}

// Returns { source, medium } where `source` is a lowercase taxonomy bucket
// ('direct' | 'internal' | 'organic' | 'social' | 'other') and `medium` is the
// lowercased referring host (truncated to 100 chars) or null for direct traffic.
export function categorizeReferrer(referrer, tenant = null) {
    if (referrer === null || referrer === undefined || referrer === '' || referrer === '/') {
        return { source: 'direct', medium: null };
    }

    // Extract the host: strip a leading http(s)://, then keep everything up to
    // the first '/', ':', '?' or '#', then lowercase. Mirrors HOST_EXPR in
    // scripts/migrations/backfill-004.js.
    const host = extractHost(referrer);

    if (!host) {
        return { source: 'direct', medium: null };
    }

    const internalDomains = internalDomainsForTenant(tenant);
    let source;
    if (internalDomains.some((d) => host === d || host.endsWith('.' + d))) {
        source = 'internal';
    } else if (ORGANIC_HOSTS.some((d) => host.includes(d))) {
        source = 'organic';
    } else if (SOCIAL_HOSTS.some((d) => host.includes(d))) {
        source = 'social';
    } else {
        source = 'other';
    }

    return { source, medium: host.slice(0, 100) };
}
