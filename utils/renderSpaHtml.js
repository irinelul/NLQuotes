import { publicTenant } from '../tenants/tenant-manager.js';
import { inlineJson } from './inlineJson.js';
import { renderHomeFallbackHtml } from './renderHomeFallback.js';
import { getSpaMetadata } from './spaMetadata.js';
import { escapeHtml, tenantPage } from './tenantPage.js';

function imageType(url) {
  const extension = url.split(/[?#]/)[0].split('.').pop().toLowerCase();
  return ({ svg: 'image/svg+xml', webp: 'image/webp', jpg: 'image/jpeg', jpeg: 'image/jpeg' })[extension] || 'image/png';
}

// Vite fills these slots for dev and static previews. Express replaces the
// complete slots per request, leaving Vite's hashed scripts and styles alone.
function fillSlot(html, name, content) {
  const start = `<!--tenant-${name}-->`;
  const end = `<!--/tenant-${name}-->`;
  const at = html.indexOf(start);
  const until = html.indexOf(end, at);
  if (at < 0 || until < 0) throw new Error(`Missing tenant ${name} slot. Rebuild the website.`);
  return html.slice(0, at + start.length) + '\n    ' + content + '\n    ' + html.slice(until);
}

export function renderSpaHtml(html, tenant, page = getSpaMetadata('/', new URLSearchParams(), tenant), links) {
  const { siteBaseUrl, siteName, creator, logoPath, favicon, ogImage } = tenantPage(tenant);
  const keywords = tenant.metadata?.keywords || `${creator}, quotes, search, videos`;
  const title = escapeHtml(page.title);
  const description = escapeHtml(page.description);
  const canonical = escapeHtml(page.canonical);
  const website = {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: siteName,
    url: siteBaseUrl + '/',
    potentialAction: {
      '@type': 'SearchAction',
      target: siteBaseUrl + '/?q={search_term_string}',
      'query-input': 'required name=search_term_string',
    },
    keywords: keywords.split(',').map(k => k.trim()).filter(Boolean),
  };
  const homeLinksPayload = page.isHome && links
    ? {
      latest: (links.latest || []).map((v) => ({ videoId: v.videoId, title: v.title || 'Untitled video' })),
      games: (links.games || []).map((g) => ({ slug: g.slug, name: g.name, count: g.count })),
    }
    : null;
  const homeLinksScript = homeLinksPayload
    ? `\n    <script>window.__HOME_LINKS__ = ${inlineJson(homeLinksPayload)};</script>`
    : '';
  const head = `<link rel="icon" href="${escapeHtml(favicon)}" type="${imageType(favicon)}" />
    <link rel="apple-touch-icon" href="${escapeHtml(favicon)}" />
    <link rel="preload" as="image" href="${escapeHtml(logoPath)}" fetchpriority="high" />
    <meta name="theme-color" content="${escapeHtml(tenant.branding.primaryColor || '#0b0b0f')}" />
    <meta name="robots" content="${page.robots}" />
    <link rel="canonical" href="${canonical}" />
    <title>${title}</title>
    <meta name="description" content="${description}" />
    <meta name="keywords" content="${escapeHtml(keywords)}" />
    <meta property="og:type" content="website" />
    <meta property="og:url" content="${canonical}" />
    <meta property="og:title" content="${title}" />
    <meta property="og:description" content="${description}" />
    <meta property="og:image" content="${escapeHtml(ogImage)}" />
    <meta property="og:image:type" content="${imageType(ogImage)}" />
    <meta property="og:image:alt" content="${escapeHtml(siteName)} Logo" />
    <meta property="og:site_name" content="${escapeHtml(siteName)}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:url" content="${canonical}" />
    <meta name="twitter:title" content="${title}" />
    <meta name="twitter:description" content="${description}" />
    <meta name="twitter:image" content="${escapeHtml(ogImage)}" />
    <script type="application/ld+json">${inlineJson(website)}</script>
    <script>window.__TENANT_CONFIG__ = ${inlineJson(publicTenant(tenant))};</script>${homeLinksScript}`;

  // Preload the logo in the head, but let React paint it with the search UI.
  const fallback = page.isHome
    ? `<noscript>${renderHomeFallbackHtml(tenant, siteBaseUrl, links)}</noscript>`
    : `<noscript><p>${escapeHtml(siteName)} lets you search ${escapeHtml(creator)} quotes and moments from videos. Enable JavaScript for full functionality.</p></noscript>`;
  return fillSlot(fillSlot(html, 'head', head), 'fallback', fallback);
}
