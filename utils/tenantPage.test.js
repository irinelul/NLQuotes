import { readFileSync } from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import { configuredTenant, detectTenant, getAllTenants, getTenantById, getTenantDatabaseUrl, publicTenant, validateTenantAssets } from '../tenants/tenant-manager.js';
import { getSpaMetadata } from './spaMetadata.js';
import { renderSpaHtml } from './renderSpaHtml.js';
import { renderRobots, tenantPage } from './tenantPage.js';
import { renderVideoHtml } from './renderVideoHtml.js';
import { renderVideoMonthHtml, renderVideoGameHtml, renderVideoGamesHtml } from './renderVideoArchiveHtml.js';
import { renderVideosHubHtml } from './renderVideosHubHtml.js';
import { renderRemovedTopicHtml } from './renderGoneHtml.js';
import { renderTopicHtml } from './renderTopicHtml.js';
import { topicCacheDir } from './topicPages.js';

const template = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const tenants = getAllTenants();

test('all configured images exist with the same case on disk', () => {
  expect(() => validateTenantAssets(new URL('../public/', import.meta.url))).not.toThrow();
  expect(() => validateTenantAssets(new URL('../tenants/', import.meta.url))).toThrow('Missing public asset');
});

function embeddedConfig(html) {
  expect(html.match(/window\.__TENANT_CONFIG__ = /g)).toHaveLength(1);
  return JSON.parse(html.match(/window\.__TENANT_CONFIG__ = (.*);<\/script>/)[1]);
}

test.each(tenants)('$id resolves on shared ports and advertises the right sitemap', tenant => {
  for (const host of tenant.hostnames.filter(h => h !== 'localhost' && !h.startsWith('*.'))) {
    expect(detectTenant(host.toUpperCase() + ':3002')).toBe(tenant);
  }
  expect(renderRobots(tenant)).toContain(`https://${tenant.hostnames[0]}/sitemap.xml`);
});

test.each(tenants)('$id replaces all build-time branding and preserves the asset tags', tenant => {
  const builtFor = tenants.find(other => other !== tenant);
  const bundle = '<script type="module" crossorigin src="/assets/app-hash.js"></script>';
  const built = renderSpaHtml(template.replace('<script type="module" src="/src/main.jsx"></script>', bundle), builtFor);
  const page = getSpaMetadata('/stats', new URLSearchParams(), tenant);
  const html = renderSpaHtml(built, tenant, page);
  const site = tenantPage(tenant);
  const config = embeddedConfig(html);

  expect(config).toEqual(JSON.parse(JSON.stringify(publicTenant(tenant))));
  expect(config).not.toHaveProperty('database');
  expect(config).not.toHaveProperty('port');
  expect(html).toContain(bundle);
  expect(html.indexOf('window.__TENANT_CONFIG__')).toBeLessThan(html.indexOf(bundle));
  expect(html).not.toContain(builtFor.branding.logo);
  expect(html).not.toContain(builtFor.metadata.title);
  expect(html).toContain(`<title>${page.title}</title>`);
  expect(html).toContain(`rel="canonical" href="${site.siteBaseUrl}/stats"`);
  expect(html).toContain(`rel="icon" href="${config.branding.favicon}"`);
  expect(html).toContain(`rel="apple-touch-icon" href="${config.branding.favicon}"`);
  expect(html.match(/rel="preload" as="image"/g)).toHaveLength(1);
  expect(html).toContain(`as="image" href="${config.branding.logo}"`);
  expect(html).toContain(`property="og:image" content="${site.ogImage}"`);
  expect(html).toContain(`name="twitter:image" content="${site.ogImage}"`);
  expect(html).toContain(`<noscript><p>${site.siteName} lets you search`);
  const schema = JSON.parse(html.match(/application\/ld\+json">(.+)<\/script>/)[1]);
  expect(schema).toMatchObject({ name: site.siteName, url: site.siteBaseUrl + '/' });
});

test.each(tenants)('$id preloads the logo without painting a partial homepage and keeps no-JS links', tenant => {
  const built = renderSpaHtml(template, tenants.find(t => t !== tenant));
  const html = renderSpaHtml(built, tenant);
  const fallback = html.match(/<noscript>([\s\S]*?)<\/noscript>/)[1];
  expect(fallback).toContain(`<h1>${tenant.displayName} - search ${tenant.name} quotes</h1>`);
  expect(fallback).toContain(`href="https://${tenant.hostnames[0]}/videos"`);

  const body = html.split('<body>')[1].split('</body>')[0]
    .replace(/<noscript>[\s\S]*?<\/noscript>/g, '');
  expect(html).toContain(`rel="preload" as="image" href="${tenant.branding.logo}"`);
  expect(body).not.toContain('<img ');
  expect(body).not.toContain('<a ');
  expect(body.replace(/<[^>]+>/g, '').trim()).toBe('');
});

test.each(tenants)('$id is consistent across topics, videos and archive pages', tenant => {
  const site = tenantPage(tenant);
  const pages = [
    renderTopicHtml({ site, term: 'example', totalQuotes: 20, videoGroups: [] }),
    renderVideoHtml({ site, videoId: 'abcdefghijk', title: 'Example', quotes: [] }),
    renderVideosHubHtml({ site, videos: [], page: 1, totalPages: 1, totalVideos: 0 }),
    renderVideoMonthHtml({ site, ym: '2026-01', videos: [] }),
    renderVideoGamesHtml({ site, games: [] }),
    renderVideoGameHtml({ site, game: { name: 'Example', slug: 'example' }, videos: [] }),
  ];
  for (const html of pages) {
    expect(html).toContain(`src="${site.siteBaseUrl}${site.logoPath}"`);
    expect(html).toContain(`rel="icon" href="${site.favicon}"`);
    expect(html).toContain(`class="site-name">${site.siteName}</a>`);
    expect(html).not.toContain('undefined');
    if (tenant.id !== 'northernlion') expect(html).not.toMatch(/NLQuotes|Northernlion|\/nlquotes\//);
  }
  if (tenant.gameFilter?.enabled === false) {
    expect(pages[2]).not.toContain('Browse by game');
    expect(pages[2]).not.toContain('/videos/games');
  } else {
    expect(pages[2]).toContain('Browse by ' + tenant.gameFilter.label.toLowerCase());
  }
  expect(pages[0]).toContain(site.ogImage);
  expect(pages[1]).toContain(`"name":"${site.siteName}","item":"${site.siteBaseUrl}/"`);
  expect(renderRemovedTopicHtml({ site, term: 'example' })).toContain(`Page removed — ${site.siteName}`);
});

test('missing build slots fail closed and tenant strings cannot create HTML or scripts', () => {
  const tenant = structuredClone(tenants[0]);
  tenant.metadata.title = '"A & B" </title><script>unexpected()</script> $&';
  tenant.metadata.siteName = '</script><img src=x>';
  const html = renderSpaHtml(template, tenant);
  expect(html).toContain('&quot;A &amp; B&quot; &lt;/title&gt;');
  expect(html).not.toContain('<script>unexpected');
  expect(html).not.toContain('<img src=x>');
  expect(embeddedConfig(html).metadata).toEqual(tenant.metadata);
  expect(() => renderSpaHtml('<head></head>', tenant)).toThrow('Missing tenant');
});

test('shared hosts resolve predictably and topic caches are isolated', () => {
  expect(detectTenant('localhost:3002').id).toBe('northernlion');
  expect(detectTenant('unknown.invalid').id).toBe('northernlion');
  expect(() => getTenantById('misspelled')).toThrow('Unknown TENANT_ID');
  expect(new Set(tenants.map(t => topicCacheDir('dist', t))).size).toBe(tenants.length);
});

afterEach(() => vi.unstubAllEnvs());

test.each(tenants)('$id resolves quoted and padded deployment values consistently', tenant => {
  for (const value of [tenant.id, ` "${tenant.id.toUpperCase()}"\r\n`, `'${tenant.id}'`]) {
    vi.stubEnv('TENANT_ID', value);
    expect(configuredTenant()).toBe(tenant);
  }
});

test.each([
  ['nlquotes', 'northernlion'],
  [' "NLQuotes"\r\n', 'northernlion'],
  ['hivequotes', 'hivemind'],
])('deployment alias %s selects the canonical %s site and database', (alias, id) => {
  const tenant = getTenantById(id);
  vi.stubEnv('TENANT_ID', alias);
  vi.stubEnv('USE_V2_DB', 'false');
  vi.stubEnv('DATABASE_URL', 'postgres://localhost/nl');
  vi.stubEnv('DATABASE_URL_HIVEMIND', 'postgres://localhost/hive');
  expect(configuredTenant()).toBe(tenant);
  expect(getTenantDatabaseUrl(configuredTenant())).toBe(process.env[tenant.database.envVar]);
  expect(embeddedConfig(renderSpaHtml(template, configuredTenant())).id).toBe(id);
});

test('empty configuration keeps hostname routing and unknown IDs stay private', () => {
  vi.stubEnv('TENANT_ID', '  ""\n');
  expect(configuredTenant()).toBeNull();
  vi.stubEnv('TENANT_ID', 'invalid-secret-value');
  expect(configuredTenant).toThrow('Unknown TENANT_ID');
  expect(configuredTenant).not.toThrow(/invalid-secret-value/);
});

test('only a dedicated deployment can use DATABASE_URL in place of its missing named database', () => {
  const tenant = getTenantById('hivemind');
  vi.stubEnv('DATABASE_URL', 'postgres://localhost/default');
  vi.stubEnv('USE_V2_DB', 'false');
  vi.stubEnv(tenant.database.envVar, undefined);
  vi.stubEnv('TENANT_ID', undefined);
  expect(getTenantDatabaseUrl(tenant)).toBeUndefined();
  vi.stubEnv('TENANT_ID', ' "HiveMind"\n');
  expect(getTenantDatabaseUrl(tenant)).toBe('postgres://localhost/default');
  vi.stubEnv('DATABASE_URL_JRE', undefined);
  expect(getTenantDatabaseUrl(getTenantById('jrequotes'))).toBeUndefined();
  vi.stubEnv(tenant.database.envVar, 'postgres://localhost/hive');
  expect(getTenantDatabaseUrl(tenant)).toBe('postgres://localhost/hive');
});
