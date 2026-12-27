import 'dotenv/config';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { getTenantById, getTenantDatabaseUrl, tenantEnvSuffix } from '../../tenants/tenant-manager.js';
import { inspectSource, copyHistory } from './copy-analytics.js';
import { migrateAnalytics } from '../../models/analyticsSchema.js';

const { values } = parseArgs({ options: {
  tenant: { type: 'string', default: 'northernlion' },
  'dry-run': { type: 'boolean' },
  initialize: { type: 'boolean' },
} });

async function run() {
  const tenant = getTenantById(values.tenant);
  const from = process.env['ANALYTICS_SOURCE_URL_' + tenantEnvSuffix(tenant)] || getTenantDatabaseUrl(tenant);
  const to = process.env.ANALYTICS_DATABASE_URL;
  if (!from) throw new Error('Missing source URL for ' + tenant.id);
  if (!values['dry-run'] && !to) throw new Error('Missing ANALYTICS_DATABASE_URL');
  if (from === to) throw new Error('Source and destination URLs match');

  const source = new pg.Client({ connectionString: from, connectionTimeoutMillis: 15000 });
  const target = to && new pg.Client({ connectionString: to, connectionTimeoutMillis: 15000 });
  try {
    await source.connect();
    const snapshot = await inspectSource(source, tenant.id);
    console.log(`[${tenant.id}] ${snapshot.count} source events, latest ${snapshot.latest || 'none'}`);
    if (!snapshot.events) throw new Error('Source has no analytics_events table');
    if (!target) return;
    await target.connect();
    const { rows: [schema] } = await target.query(`
      SELECT to_regclass('public.quotes') IS NOT NULL OR to_regclass('public.videos') IS NOT NULL AS archive,
             to_regclass('public.analytics_salt_by_tenant') IS NOT NULL AS initialized`);
    if (schema.archive) throw new Error('Destination is a quote database');
    if (values['dry-run']) {
      console.log('Destination reachable. Schema initialized:', schema.initialized);
      return;
    }
    if (values.initialize) await migrateAnalytics(target);
    if (!values.initialize && !schema.initialized) throw new Error('Initialize analytics schema first');
    const result = await copyHistory(source, target, tenant.id, {
      progress(n, total) {
        if (n % 50000 === 0 || n === total) console.log(`[${tenant.id}] ${n}/${total}`);
      },
    });
    console.log(`[${tenant.id}] verified ${result.count} events, inserted ${result.inserted}`);
  } finally {
    await Promise.all([source.end(), target?.end()]);
  }
}

run().catch(error => {
  // Avoid logging URLs, event payloads, and PostgreSQL parameter details.
  console.error('Import failed:', error.code || (error.constructor === Error ? error.message : error.name));
  process.exitCode = 1;
});
