import 'dotenv/config';
import { parseArgs } from 'node:util';
import { configuredTenant, getAllTenants, getTenantById } from '../tenants/tenant-manager.js';

// Reject misspellings before any writes, especially a mistyped --dry-run.
export function analyticsTargets(extraOptions = {}) {
  const { values } = parseArgs({
    options: { tenant: { type: 'string' }, all: { type: 'boolean' }, ...extraOptions },
  });
  if (values.tenant !== undefined) {
    if (values.all) throw new Error('Choose either --all or --tenant');
    return [getTenantById(values.tenant)];
  }
  const pinned = configuredTenant();
  return pinned && !values.all ? [pinned] : getAllTenants();
}
