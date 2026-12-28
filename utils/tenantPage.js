import { detectTenant } from '../tenants/tenant-manager.js';

export function escapeHtml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function archiveLabels(tenant) {
  const label = tenant?.gameFilter?.label?.toLowerCase() || 'game';
  const plural = tenant?.gameFilter?.pluralLabel || (label === 'series' ? label : label + 's');
  return { label, plural, title: plural[0].toUpperCase() + plural.slice(1), enabled: tenant?.gameFilter?.enabled !== false };
}

export function tenantPage(tenant) {
  const siteBaseUrl = 'https://' + tenant.hostnames[0];
  const { logo, logoFallback, favicon } = tenant.branding;
  const channelUrls = {};
  for (const ch of tenant.channels || []) {
    if (!ch?.url) continue;
    if (ch.dbValue) channelUrls[ch.dbValue] = ch.url;
    if (ch.name) channelUrls[ch.name] = ch.url;
  }
  return {
    siteBaseUrl,
    siteName: tenant.metadata?.siteName || tenant.displayName,
    creator: tenant.name,
    archive: archiveLabels(tenant),
    logoPath: logo,
    logoFallbackPath: logoFallback,
    favicon,
    ogImage: new URL(tenant.metadata?.ogImage || logo, siteBaseUrl).href,
    channelUrls,
  };
}

// Standalone renderers also accept the original siteBaseUrl and branding
// options. Resolve missing values from that host for those callers.
export function resolveSite({ site, siteBaseUrl, creatorName, ...branding }) {
  if (site) return site;
  const defaults = tenantPage(detectTenant(new URL(siteBaseUrl).hostname));
  return { ...defaults, siteBaseUrl, creator: creatorName || defaults.creator, ...branding };
}

export function renderArchiveLink({ siteBaseUrl, archive }) {
  return archive.enabled
    ? `<a href="${siteBaseUrl}/videos/games">Browse by ${escapeHtml(archive.label)}</a>`
    : '';
}

export function renderSiteHeader({ siteBaseUrl, siteName, logoPath, logoFallbackPath }) {
  const name = escapeHtml(siteName);
  const logo = escapeHtml(new URL(logoPath, siteBaseUrl).href);
  const fallback = logoFallbackPath && logoFallbackPath !== logoPath
    ? ' data-fallback="' + escapeHtml(new URL(logoFallbackPath, siteBaseUrl).href)
      + `" onerror="this.removeAttribute('onerror');this.src=this.dataset.fallback"`
    : '';
  return `<header class="site-header">
    <a href="${siteBaseUrl}/">
      <img src="${logo}" alt="${name}" class="site-logo" width="28" height="32"${fallback} />
    </a>
    <a href="${siteBaseUrl}/" class="site-name">${name}</a>
  </header>`;
}

export function renderRobots(tenant) {
  return `User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: https://${tenant.hostnames[0]}/sitemap.xml\n`;
}
