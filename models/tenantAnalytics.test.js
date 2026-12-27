import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dashboardUrlForTenant, getAllTenants, getTenantById, publicTenant, tenantEnvSuffix } from '../tenants/tenant-manager.js';
import { getAnalyticsPoolForTenant, getPoolForTenant } from './postgres.js';
import { clearSaltCache, getCommunityHighlights, getRemovedTopicTerms, logClientEvent, logServerEvent } from './analytics.js';

const hive = getTenantById('hivemind');
const nl = getTenantById('northernlion');
const shared = 'postgresql://localhost/events';

beforeEach(() => {
    clearSaltCache();
    vi.stubEnv('TENANT_ID', '');
    vi.stubEnv('ANALYTICS_DB_MODE', 'auto');
    vi.stubEnv('ANALYTICS_DATABASE_URL', undefined);
    for (const tenant of getAllTenants()) {
        vi.stubEnv('ANALYTICS_DB_MODE_' + tenantEnvSuffix(tenant), undefined);
        vi.stubEnv('ANALYTICS_DATABASE_URL_' + tenantEnvSuffix(tenant), undefined);
        vi.stubEnv(tenant.database.envVar, 'postgresql://localhost/' + tenant.id);
    }
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

it('reuses quote pools, shares one analytics pool, and supports a separate database per site', () => {
    for (const tenant of getAllTenants()) {
        expect(getAnalyticsPoolForTenant(tenant)).toBe(getPoolForTenant(tenant));
    }
    vi.stubEnv('ANALYTICS_DATABASE_URL', shared);
    const pool = getAnalyticsPoolForTenant(nl);
    for (const tenant of getAllTenants()) {
        expect(getAnalyticsPoolForTenant(tenant)).toBe(pool);
        expect(getPoolForTenant(tenant)).not.toBe(pool);
    }
    vi.stubEnv('ANALYTICS_DB_MODE_HIVEMIND', 'own');
    expect(getAnalyticsPoolForTenant(hive)).toBe(getPoolForTenant(hive));
    vi.stubEnv('ANALYTICS_DATABASE_URL_HIVEMIND', 'postgresql://localhost/hive_events');
    vi.stubEnv('USE_V2_DB', 'true');
    expect(getAnalyticsPoolForTenant(hive).options.connectionString).toBe('postgresql://localhost/hive_events');
    expect(getAnalyticsPoolForTenant(nl)).toBe(pool);
});

it('does not silently write elsewhere if an explicit shared database is missing', () => {
    vi.stubEnv('ANALYTICS_DB_MODE', 'shared');
    expect(() => getAnalyticsPoolForTenant(hive)).toThrow('No analytics database');
});

it('exposes only the public link and suppresses legacy links when the data source changes', () => {
    vi.stubEnv('ANALYTICS_DATABASE_URL', shared);
    vi.stubEnv('METABASE_PUBLIC_DASHBOARD_URL_NORTHERNLION', undefined);
    expect(dashboardUrlForTenant(nl)).toBeUndefined();
    vi.stubEnv('METABASE_PUBLIC_DASHBOARD_URL_HIVEMIND', 'javascript:alert(1)');
    expect(dashboardUrlForTenant(hive)).toBeUndefined();
    const publicDashboardUrl = 'https://stats.test/public/dashboard/test';
    vi.stubEnv('METABASE_PUBLIC_DASHBOARD_URL_HIVEMIND', publicDashboardUrl);
    const config = publicTenant({ ...hive, analytics: { envVar: 'private' },
        metabase: { publicDashboardUrl: dashboardUrlForTenant(hive), databaseId: 99, dashboardId: 3 } });
    expect(config.metabase).toEqual({ publicDashboardUrl });
    expect(config).not.toHaveProperty('analytics');
});

it('scopes both event sources and every stats query, looking up titles in the quote DB', async () => {
    vi.stubEnv('ANALYTICS_DATABASE_URL', shared);
    const query = vi.spyOn(getAnalyticsPoolForTenant(hive), 'query').mockImplementation(async sql => {
        if (sql.includes('INSERT INTO analytics_salt')) return { rows: [{ salt: 'a' }] };
        if (sql.includes('AS visitors')) return { rows: [{ visitors: 1 }] };
        if (sql.includes('AS plays')) return { rows: [{ video_id: 'v', plays: 2 }] };
        return { rows: [] };
    });
    const videos = vi.spyOn(getPoolForTenant(hive), 'query').mockResolvedValue({
        rows: [{ video_id: 'v', title: 'Hive' }],
    });
    const req = { tenant: hive, ip: '192.0.2.1', get: () => undefined };
    logClientEvent(req, { event_type: 'quote_play', tenant_id: nl.id, video_id: 'v' });
    logServerEvent(req, { event_type: 'search' });
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(3));
    const writes = query.mock.calls.slice(1).map(([, values]) => values);
    expect(writes.map(values => values[0])).toEqual([hive.id, hive.id]);
    expect(new Set(writes.map(values => values[1]))).toEqual(new Set(['client', 'server']));
    expect(writes[0][3]).toBe(writes[1][3]);

    expect(await getCommunityHighlights(hive)).toMatchObject({
        usage: { visitors: 1 }, mostPlayedVideo: { title: 'Hive', plays: 2 },
    });
    expect(videos).toHaveBeenCalledWith(expect.stringContaining('FROM videos'), [['v']]);
    await getRemovedTopicTerms(hive);
    for (const [sql, params] of query.mock.calls.slice(3)) {
        expect(sql).toContain('tenant_id = $1');
        expect(params[0]).toBe(hive.id);
    }
});

it.each([['user-agent', 'Android Mobile Googlebot'], ['sec-gpc', '1'], ['dnt', '1'], ['x-nlq-opt-out', '1']])(
    'skips both event sources with %s=%s', (key, value) => {
        const query = vi.spyOn(getAnalyticsPoolForTenant(hive), 'query');
        const req = { tenant: hive, get: name => name === key ? value : undefined };
        expect(logClientEvent(req, { event_type: 'page_view' }).accepted).toBe(false);
        logServerEvent(req, { event_type: 'search' });
        expect(query).not.toHaveBeenCalled();
    }
);
