import { afterEach, expect, it, vi } from 'vitest';
import { getAllTenants, getTenantById } from '../../tenants/tenant-manager.js';
import { tenantCards } from './dashboard.js';
import { syncDashboard, targetForTenant } from './sync.js';

afterEach(() => vi.unstubAllEnvs());

it('scopes every Metabase query before any aggregation, including self-joins', () => {
  const names = new Set();
  for (const tenant of getAllTenants()) {
    const cards = tenantCards(tenant, 13);
    for (const { name, dataset_query: query } of cards) {
      expect(names.has(name)).toBe(false);
      names.add(name);
      expect(query.database).toBe(13);
      const sql = query.stages[0].native;
      expect(sql).toContain(`WHERE tenant_id = '${tenant.id}'`);
      expect(sql.match(/public\.analytics_events/g)).toHaveLength(1);
    }
    const visitors = cards.find(card => card.name.endsWith('Unique visitors'));
    expect(visitors.dataset_query.stages[0].native).toContain('count(DISTINCT visitor_hash)');
  }
  expect(() => tenantCards({ id: "x' OR true" }, 13)).toThrow('Invalid tenant');
});

it('creates one reporting connection and independent dashboards, then reuses them on reruns', async () => {
  vi.stubEnv('ANALYTICS_DB_MODE', 'shared');
  vi.stubEnv('METABASE_DATABASE_ID', undefined);
  vi.stubEnv('METABASE_POSTGRES_URL', 'postgres://reader:password@localhost/events');
  const dbs = [];
  const cards = [{ id: 1, name: 'Searches' }];
  const dashboards = [];
  let published = 0;
  async function api(method, path, body) {
    if (path === '/api/dataset') return { status: 'completed' };
    if (path.endsWith('/public_link')) {
      published++;
      return { uuid: 'public-id' };
    }
    const [, , model, id] = path.split('?')[0].split('/');
    const list = { card: cards, dashboard: dashboards, database: dbs }[model];
    if (method === 'GET') return id ? list[Number(id) - 1] : model === 'database' ? { data: list } : list;
    if (method === 'POST') {
      list.push({ ...body, id: list.length + 1 });
      return list.at(-1);
    }
    return Object.assign(list[Number(id) - 1], body);
  }

  for (const id of ['hivemind', 'vinesauce', 'hivemind']) {
    vi.stubEnv('METABASE_DATABASE_ID_' + id.toUpperCase(), undefined);
    vi.stubEnv('ANALYTICS_DB_MODE_' + id.toUpperCase(), undefined);
    const tenant = getTenantById(id);
    await syncDashboard(api, tenant, targetForTenant(tenant), id === 'vinesauce');
  }
  expect(dbs).toHaveLength(1);
  expect(dbs[0].details.user).toBe('reader');
  expect(published).toBe(1);
  expect(dashboards).toHaveLength(2);
  expect(cards).toHaveLength(1 + 2 * tenantCards({ id: 'test' }, 1).length);
  expect(cards[0]).toEqual({ id: 1, name: 'Searches' });
  for (const dash of dashboards) {
    const occupied = new Set();
    for (const tile of dash.dashcards) {
      if (tile.card_id) expect(cards[tile.card_id - 1].name.split(' ')[0]).toBe(dash.name.split(' ')[0]);
      for (let x = tile.col; x < tile.col + tile.size_x; x++) {
        for (let y = tile.row; y < tile.row + tile.size_y; y++) {
          const key = x + ',' + y;
          expect(occupied.has(key)).toBe(false);
          occupied.add(key);
        }
      }
    }
  }
});
