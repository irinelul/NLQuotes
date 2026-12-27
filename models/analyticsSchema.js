import { readFileSync } from 'node:fs';

const migrations = [
  '003_create_analytics_events.sql',
  '004_session_journey.sql',
  '009_tenant_analytics.sql',
].map(file => readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));

// Serialize first use across processes pointing at the same PostgreSQL DB.
// pg executes a single multi-statement query in one implicit transaction.
export async function migrateAnalytics(pool) {
  await pool.query(["SELECT pg_advisory_xact_lock(hashtext('nlquotes.analytics'))", ...migrations].join(';\n'));
}

const pending = new WeakMap();

export async function ensureAnalyticsSchema(pool) {
  if (!pool || process.env.ANALYTICS_AUTO_MIGRATE === 'false') return false;
  if (!pending.has(pool)) {
    const task = migrateAnalytics(pool).then(() => true).catch(err => {
      pending.delete(pool);
      console.error('[Analytics] run npm run analytics:migrate as DB owner:', err.message);
      return false;
    });
    pending.set(pool, task);
  }
  return pending.get(pool);
}

export async function analyticsQuery(pool, sql, params) {
  try {
    return await pool.query(sql, params);
  } catch (err) {
    if (['42P01', '42703'].includes(err.code) && await ensureAnalyticsSchema(pool)) {
      return pool.query(sql, params);
    }
    throw err;
  }
}
