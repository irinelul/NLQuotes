import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const byId = new Map();
const byHost = new Map();
// Existing Coolify services use the site name as TENANT_ID. Keep one
// canonical ID for database pools, caches, analytics and the public API.
const deploymentAliases = new Map([
  ['nlquotes', 'northernlion'],
  ['hivequotes', 'hivemind'],
]);

for (const file of fs.readdirSync(__dirname).filter(name => name.endsWith('.json'))) {
  const tenant = JSON.parse(fs.readFileSync(path.join(__dirname, file), 'utf8'));
  const { id, hostnames, branding } = tenant;
  if (typeof id !== 'string' || id.length > 50 || !/^[a-z0-9_-]+$/.test(id) || byId.has(id) || !tenant.name || !tenant.displayName ||
      !Array.isArray(hostnames) || !hostnames.length || !branding?.logo ||
      !hostnames.every(host => typeof host === 'string' && /^(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(host)) ||
      hostnames[0].startsWith('*.')) {
    throw new Error('Invalid or duplicate tenant configuration in ' + file);
  }
  branding.logoFallback ||= branding.logo;
  branding.favicon ||= branding.logo;
  byId.set(id, tenant);
  for (const hostname of hostnames) {
    const host = hostname.toLowerCase();
    // Local development is shared. Only TENANT_ID selects a non-default site there.
    if (host === 'localhost') continue;
    if (byHost.has(host)) throw new Error('Duplicate tenant hostname: ' + host);
    byHost.set(host, tenant);
  }
}

export function getTenantById(id) {
  const tenant = byId.get(id);
  if (!tenant) throw new Error('Unknown TENANT_ID. Expected one of: ' + [...byId.keys()].join(', '));
  return tenant;
}

// Secret mounts can preserve quotes and trailing line endings from env files.
// Resolve the same ID for the HTML, API, and dedicated database fallback.
export function configuredTenant() {
  const raw = (process.env.TENANT_ID || '').trim();
  const id = raw.replace(/^(['"])(.*)\1$/s, '$2').trim().toLowerCase();
  if (!id) return null;
  return getTenantById(deploymentAliases.get(id) ?? id);
}

export function detectTenant(hostname) {
  const host = (hostname || '').toLowerCase().split(':')[0].replace(/\.$/, '');
  if (byHost.has(host)) return byHost.get(host);
  // Try the most specific wildcard first, always on a domain boundary.
  for (let dot = host.indexOf('.'); dot !== -1; dot = host.indexOf('.', dot + 1)) {
    const match = byHost.get('*' + host.slice(dot));
    if (match) return match;
  }
  return getTenantById('northernlion');
}

export function getAllTenants() {
  return [...byId.values()];
}

// Check the exact filename even on case-insensitive development machines.
// One build can serve all configured hosts, so validate all local assets.
export function validateTenantAssets(publicDir) {
  const paths = new Set(fs.readdirSync(publicDir, { recursive: true })
    .map(file => '/' + file.split(path.sep).join('/')));
  for (const tenant of byId.values()) {
    const { logo, logoFallback, favicon } = tenant.branding;
    for (const asset of [logo, logoFallback, favicon, tenant.metadata?.ogImage]) {
      if (!asset || /^https:\/\//i.test(asset)) continue;
      if (!paths.has(asset.split(/[?#]/)[0])) {
        throw new Error(`Missing public asset for ${tenant.id}: ${asset}`);
      }
    }
  }
}

// Only this allowlist crosses the server/browser boundary.
// Strip internal Metabase provisioning IDs (databaseId, dashboardId, etc.) so
// only publicDashboardUrl is exposed in window.__TENANT_CONFIG__.
export function publicTenant(tenant) {
  const { id, name, displayName, locale, features, hostnames, branding, metadata, texts, channels, metabase, gameFilter } = tenant;
  const publicMetabase = metabase?.publicDashboardUrl
    ? { publicDashboardUrl: metabase.publicDashboardUrl }
    : undefined;
  return {
    id,
    name,
    displayName,
    locale,
    features,
    hostnames,
    branding,
    metadata,
    texts,
    channels,
    ...(publicMetabase ? { metabase: publicMetabase } : {}),
    gameFilter,
  };
}

// Optionally rewrite database name to *_v2 when USE_V2_DB=true
export function applyV2DatabaseSuffix(dbUrl) {
  if (!dbUrl || process.env.USE_V2_DB !== 'true') return dbUrl;
  try {
    const parsed = new URL(dbUrl);
    if (parsed.pathname && parsed.pathname !== '/' && !parsed.pathname.endsWith('_v2')) {
      parsed.pathname = `${parsed.pathname}_v2`;
      return parsed.toString();
    }
  } catch {
    return dbUrl.replace(/\/([^/?#]+)(\?.*)?$/, (match, dbName, query = '') =>
      dbName.endsWith('_v2') ? match : `/${dbName}_v2${query}`
    );
  }
  return dbUrl;
}

// Get database connection string for tenant
export function getTenantDatabaseUrl(tenant) {
  const envVar = tenant?.database?.envVar || 'DATABASE_URL';
  // A dedicated deployment can use DATABASE_URL for its one selected site.
  // On a shared server never substitute another site's quote database.
  const fallback = tenant && configuredTenant()?.id === tenant.id ? process.env.DATABASE_URL : undefined;
  return applyV2DatabaseSuffix(process.env[envVar] || fallback);
}

export function tenantEnvSuffix(tenant) {
  return tenant.id.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

// Default to the quote DB. An explicit shared mode must never silently
// send events to the quote DB if a deployment secret is missing.
export function getTenantAnalyticsConfig(tenant) {
  const options = tenant.analytics || {};
  const mode = (process.env['ANALYTICS_DB_MODE_' + tenantEnvSuffix(tenant)] ||
    options.mode || tenant.metabase?.dbMode || process.env.ANALYTICS_DB_MODE || 'auto').trim().toLowerCase();
  if (!['auto', 'own', 'shared'].includes(mode)) throw new Error('Invalid analytics mode for ' + tenant.id);

  const own = options.envVar || 'ANALYTICS_DATABASE_URL_' + tenantEnvSuffix(tenant);
  const shared = options.sharedEnvVar || 'ANALYTICS_DATABASE_URL';
  if (mode === 'shared' || (mode === 'auto' && !options.envVar && !process.env[own] && process.env[shared])) {
    return { mode: 'shared', envVar: shared, url: process.env[shared], isDedicatedAnalyticsDb: true };
  }
  if (process.env[own] || options.envVar) {
    return { mode: 'own', envVar: own, url: process.env[own], isDedicatedAnalyticsDb: true };
  }
  const envVar = tenant.database?.envVar || 'DATABASE_URL';
  return {
    mode: 'own',
    envVar: !process.env[envVar] && configuredTenant()?.id === tenant.id ? 'DATABASE_URL' : envVar,
    url: getTenantDatabaseUrl(tenant),
    isDedicatedAnalyticsDb: false,
  };
}

export function getTenantAnalyticsDatabaseUrl(tenant) {
  return getTenantAnalyticsConfig(tenant).url;
}

export function dashboardUrlForTenant(tenant) {
  const key = 'METABASE_PUBLIC_DASHBOARD_URL_' + tenantEnvSuffix(tenant);
  const config = getTenantAnalyticsConfig(tenant);
  // A legacy dashboard on the quote DB cannot follow a change of data source.
  const value = process.env[key] ?? (config.isDedicatedAnalyticsDb && tenant.metabase?.quoteDbOnly
    ? undefined : tenant.metabase?.publicDashboardUrl);
  if (!value || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
  url.hash = '';
  return url.href;
}

// Resolve once at startup for CSP, referrer classification, HTML and /api/tenant.
const dashboardOwners = new Map();
for (const tenant of byId.values()) {
  const publicDashboardUrl = dashboardUrlForTenant(tenant);
  if (publicDashboardUrl) {
    // Public URL filters are mutable and cannot separate tenants.
    const url = new URL(publicDashboardUrl);
    const key = url.origin + url.pathname.replace(/\/+$/, '');
    const existing = dashboardOwners.get(key);
    if (existing) throw new Error(`Dashboard shared between ${existing} and ${tenant.id}`);
    dashboardOwners.set(key, tenant.id);
  }
  if (publicDashboardUrl || tenant.metabase) {
    tenant.metabase = { ...tenant.metabase, publicDashboardUrl };
  }
}
