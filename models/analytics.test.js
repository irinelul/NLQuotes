import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSaltCache, getVisitorSalt, visitorHash } from './analytics.js';

function makeReq({ ip = '203.0.113.10', ua = 'Mozilla/5.0 TestBrowser/1.0' } = {}) {
    const headers = new Map([
        ['cf-connecting-ip', ip],
        ['user-agent', ua],
    ]);
    return {
        ip,
        get: (name) => headers.get(name.toLowerCase()),
    };
}

function makePool(existingRows = new Map()) {
    const rows = new Map(existingRows);
    const sites = new Map();
    const query = vi.fn(async (_sql, [sentinelDay, today, fresh, tenantId]) => {
        if (!sites.has(tenantId)) sites.set(tenantId, sites.size ? new Map() : rows);
        const site = sites.get(tenantId);
        if (!site.has(sentinelDay)) site.set(sentinelDay, site.get(today) ?? fresh);
        return { rows: [{ salt: site.get(sentinelDay) }] };
    });
    return { query, rows };
}

describe('analytics persistent visitor salt', () => {
    beforeEach(() => {
        clearSaltCache();
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-17T12:00:00Z'));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('stores the salt under the 1970-01-01 sentinel and passes today UTC to avoid mid-day churn', async () => {
        const pool = makePool();
        const salt = await getVisitorSalt(pool, 'northernlion');

        expect(salt).toMatch(/^[0-9a-f]{64}$/);
        expect(pool.query).toHaveBeenCalledTimes(1);
        const [, params] = pool.query.mock.calls[0];
        expect(params[0]).toBe('1970-01-01');
        expect(params[1]).toBe('2026-12-17');
        expect(params[2]).toBe(salt);
    });

    it('reuses an existing salt from today on first run after deploy', async () => {
        const existingTodaySalt = 'a'.repeat(64);
        const pool = makePool([['2026-12-17', existingTodaySalt]]);

        const salt = await getVisitorSalt(pool, 'northernlion');
        expect(salt).toBe(existingTodaySalt);
        expect(pool.rows.get('1970-01-01')).toBe(existingTodaySalt);
    });

    it('returns the same salt and visitor hash across days and after cache clears', async () => {
        const pool = makePool();
        const req = makeReq();

        const day1Hash = await visitorHash(req, pool, 'northernlion');
        expect(day1Hash).toMatch(/^[0-9a-f]{16}$/);

        // Next day (cached)
        vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));
        const day2Hash = await visitorHash(req, pool, 'northernlion');
        expect(day2Hash).toBe(day1Hash);
        expect(pool.query).toHaveBeenCalledTimes(1);

        // Next month after a server restart (cache empty)
        clearSaltCache();
        vi.setSystemTime(new Date('2027-01-15T12:00:00Z'));
        const nextMonthHash = await visitorHash(req, pool, 'northernlion');
        expect(nextMonthHash).toBe(day1Hash);
        expect(pool.query).toHaveBeenCalledTimes(2);
    });

    it('isolates simultaneous visitors in one shared DB, including after a restart', async () => {
        const pool = makePool();
        const req = makeReq();
        const [a, b, repeat] = await Promise.all(['a', 'b', 'a'].map(id => visitorHash(req, pool, id)));
        expect(a).not.toBe(b);
        expect(a).toBe(repeat);
        expect(pool.query).toHaveBeenCalledTimes(2);
        clearSaltCache();
        vi.setSystemTime(new Date('2027-01-02T00:00:00Z'));
        expect(await visitorHash(req, pool, 'b')).toBe(b);
        expect(await visitorHash(req, pool, 'a')).toBe(a);
        expect(await visitorHash(req, makePool(), 'a')).not.toBe(a);
    });

    it('isolates cached salts per tenant and distinguishes different visitors', async () => {
        const nlPool = makePool([['1970-01-01', '1'.repeat(64)]]);
        const hivePool = makePool([['1970-01-01', '2'.repeat(64)]]);
        const reqA = makeReq({ ip: '203.0.113.10', ua: 'BrowserA/1' });
        const reqB = makeReq({ ip: '203.0.113.11', ua: 'BrowserA/1' });
        const reqC = makeReq({ ip: '203.0.113.10', ua: 'BrowserB/1' });

        const nlA = await visitorHash(reqA, nlPool, 'northernlion');
        const hiveA = await visitorHash(reqA, hivePool, 'hivemind');
        const nlB = await visitorHash(reqB, nlPool, 'northernlion');
        const nlC = await visitorHash(reqC, nlPool, 'northernlion');

        expect(new Set([nlA, hiveA, nlB, nlC]).size).toBe(4);
    });
});
