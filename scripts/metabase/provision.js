import { analyticsTargets } from '../analytics-targets.js';
import { targetForTenant, syncDashboard } from './sync.js';

const dryRun = process.argv.includes('--dry-run');
const publish = process.argv.includes('--publish');
const base = process.env.METABASE_BASE_URL?.replace(/\/+$/, '');
const key = process.env.METABASE_API_KEY;

async function api(method, path, body) {
  const response = await fetch(base + path, {
    method,
    headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) throw new Error(`Metabase ${method} ${path} returned HTTP ${response.status}`);
  return response.json();
}

if (!dryRun && (!key || !base)) {
  throw new Error('Set METABASE_BASE_URL and METABASE_API_KEY or use --dry-run');
}
const targets = analyticsTargets({ 'dry-run': { type: 'boolean' }, publish: { type: 'boolean' } });
for (const tenant of targets) {
  try {
    const target = targetForTenant(tenant);
    if (dryRun) {
      console.log(target.dashboardName, 'would use database', target.database ?? target.connectionName,
        publish ? 'and enable public sharing' : '');
      continue;
    }
    const { database, dashboard, uuid } = await syncDashboard(api, tenant, target, publish);
    console.log(`[${tenant.id}] database ${database}, dashboard ${dashboard}`);
    if (uuid) console.log(`${target.envKey}=${base}/public/dashboard/${uuid}`);
  } catch (error) {
    console.error(`[${tenant.id}]`, error.message);
    process.exitCode = 1;
  }
}
