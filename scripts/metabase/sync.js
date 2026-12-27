import { getTenantAnalyticsConfig, tenantEnvSuffix } from '../../tenants/tenant-manager.js';
import { dashboardTiles, datasetQuery, tenantCards } from './dashboard.js';

export function targetForTenant(tenant) {
  const { mode } = getTenantAnalyticsConfig(tenant);
  const suffix = tenantEnvSuffix(tenant);
  const key = mode === 'shared' ? 'METABASE_DATABASE_ID' : 'METABASE_DATABASE_ID_' + suffix;
  const readerKey = mode === 'shared' ? 'METABASE_POSTGRES_URL' : 'METABASE_POSTGRES_URL_' + suffix;
  const id = process.env['METABASE_DATABASE_ID_' + suffix] || process.env[key] || tenant.metabase?.databaseId;
  if (id && (!Number.isSafeInteger(Number(id)) || Number(id) <= 0)) throw new Error('Invalid ' + key);
  const reader = process.env[readerKey];
  if (!id && !reader) throw new Error(`Set ${key} or ${readerKey}`);
  return {
    database: id ? Number(id) : null,
    reader,
    connectionName: 'NLQuotes analytics / ' + (mode === 'shared' ? 'shared' : tenant.id),
    dashboardName: `[NLQ/${tenant.id}] Usage`,
    envKey: 'METABASE_PUBLIC_DASHBOARD_URL_' + suffix,
  };
}

function findUnique(items, name) {
  const matches = items.filter(item => item.name === name && !item.archived);
  if (matches.length > 1) throw new Error('Multiple Metabase objects named ' + name);
  return matches[0];
}

// Only send explicitly configured reporting credentials to Metabase.
// Never forward the application's writer URL or log a database API response.
async function resolveDatabase(api, target) {
  if (target.database) return target.database;
  const { data } = await api('GET', '/api/database');
  const existing = findUnique(data, target.connectionName);
  if (existing) return existing.id;

  const url = new URL(target.reader);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.username || url.pathname.length < 2) {
    throw new Error('Invalid Metabase PostgreSQL URL');
  }
  const database = await api('POST', '/api/database', {
    name: target.connectionName, engine: 'postgres',
    details: {
      host: url.hostname, port: Number(url.port || 5432),
      dbname: decodeURIComponent(url.pathname.slice(1)),
      user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
      ssl: url.searchParams.get('sslmode') !== 'disable',
    },
  });
  return database.id;
}

export async function syncDashboard(api, tenant, target, publish) {
  const database = await resolveDatabase(api, target);
  // Check access even for a brand new tenant with no events yet.
  const check = await api('POST', '/api/dataset', datasetQuery(database,
    'SELECT tenant_id, session_id, visitor_hash, referrer_source, device FROM public.analytics_events LIMIT 0'));
  if (check.status !== 'completed') throw new Error('Cannot read analytics_events. Check the connection and run analytics:migrate.');

  const dashboard = findUnique(await api('GET', '/api/dashboard'), target.dashboardName);
  const previous = dashboard ? await api('GET', '/api/dashboard/' + dashboard.id) : null;
  const allCards = await api('GET', '/api/card?f=all&archived=false');
  const planned = tenantCards(tenant, database).map(card => ({
    ...card, id: findUnique(allCards, card.name)?.id,
  }));
  // Never publish arbitrary tiles, or overwrite a manually managed dashboard.
  if (previous?.dashcards.some(tile => tile.card_id && !planned.some(c => c.id === tile.card_id))) {
    throw new Error('Unexpected cards on ' + target.dashboardName + '. Review before syncing.');
  }

  const saved = [];
  for (const { id, ...card } of planned) {
    const result = id
      ? await api('PUT', '/api/card/' + id, card)
      : await api('POST', '/api/card', card);
    saved.push({ ...card, id: result.id });
  }
  const dash = previous || await api('POST', '/api/dashboard', { name: target.dashboardName });
  const path = '/api/dashboard/' + dash.id;
  const dashcards = dashboardTiles(saved);
  // Reuse Metabase tile IDs across runs, including section headings.
  for (const tile of dashcards) {
    const old = previous?.dashcards.find(d => tile.card_id
      ? d.card_id === tile.card_id
      : !d.card_id && d.visualization_settings?.text === tile.visualization_settings.text);
    if (old) tile.id = old.id;
  }
  await api('PUT', path, { dashcards });
  const uuid = publish ? (await api('POST', path + '/public_link')).uuid : dash.public_uuid;
  if (publish && !uuid) throw new Error('Metabase did not return a public link');
  return { database, dashboard: dash.id, uuid };
}
