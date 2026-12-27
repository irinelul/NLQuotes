import pg from 'pg';
import { analyticsTargets } from '../analytics-targets.js';
import { getTenantAnalyticsConfig } from '../../tenants/tenant-manager.js';
import { migrateAnalytics } from '../../models/analyticsSchema.js';

const migrated = new Set();
const dryRun = process.argv.includes('--dry-run');
for (const tenant of analyticsTargets({ 'dry-run': { type: 'boolean' } })) {
  const { mode, url, envVar } = getTenantAnalyticsConfig(tenant);
  const label = `[${tenant.id}] ${mode} (${envVar})`;
  if (!url) {
    console.error(label, 'missing URL');
    process.exitCode = 1;
    continue;
  }
  if (migrated.has(url)) {
    console.log(label, 'same database, skipped');
    continue;
  }
  if (dryRun) {
    console.log(label, 'would migrate');
    migrated.add(url);
    continue;
  }
  const pool = new pg.Pool({
    connectionString: url,
    ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 15000,
  });
  try {
    await migrateAnalytics(pool);
    migrated.add(url);
    console.log(label, 'ready');
  } catch (error) {
    console.error(label, 'migration failed', error.code || error.name);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
