import { describe, it, expect, vi } from 'vitest';
import { SearchCache, buildQueryKey, buildPageKey } from './searchCache.js';

describe('SearchCache', () => {
  it('stores and retrieves page results with LRU eviction and TTL expiration', () => {
    const cache = new SearchCache({ ttlMs: 1000, maxPageEntries: 2, maxPageBytes: 100000 });
    const now = 10_000;

    cache.setPage('k1', { data: [{ video_id: 'a' }], total: 1, totalQuotes: 1 }, now);
    cache.setPage('k2', { data: [{ video_id: 'b' }], total: 1, totalQuotes: 1 }, now);

    // Touch k1 so k2 becomes least-recently-used
    expect(cache.getPage('k1', now + 100)).toEqual({ data: [{ video_id: 'a' }], total: 1, totalQuotes: 1 });

    // Adding k3 evicts k2
    cache.setPage('k3', { data: [{ video_id: 'c' }], total: 1, totalQuotes: 1 }, now + 200);
    expect(cache.getPage('k2', now + 200)).toBeNull();
    expect(cache.getPage('k1', now + 200)).not.toBeNull();
    expect(cache.getPage('k3', now + 200)).not.toBeNull();

    // TTL expiration
    expect(cache.getPage('k1', now + 1001)).toBeNull();
    expect(cache.getPage('k3', now + 1201)).toBeNull();
  });

  it('skips oversized single entries without evicting existing cache entries', () => {
    const cache = new SearchCache({ ttlMs: 1000, maxPageEntries: 10, maxPageBytes: 10000, maxSingleEntryBytes: 100 });
    const now = 10_000;

    cache.setPage('small', { data: [], total: 0, totalQuotes: 0 }, now);
    const huge = { data: [{ text: 'x'.repeat(500) }], total: 1, totalQuotes: 1 };

    expect(cache.setPage('huge', huge, now)).toBe(false);
    expect(cache.getPage('small', now)).not.toBeNull();
    expect(cache.getPage('huge', now)).toBeNull();
  });

  it('resolves cached pagination window slices and out-of-range offsets', () => {
    const cache = new SearchCache({ ttlMs: 1000 });
    const now = 10_000;
    const qKey = buildQueryKey({
      tenantId: 'northernlion',
      normalizedTerm: 'egg',
      exactPhrase: false,
      gameName: '',
      channelDbValue: '',
      yearInt: null,
      sortOrder: 'newest',
    });

    cache.setWindow(qKey, {
      offset: 0,
      videoIds: ['v1', 'v2', 'v3', 'v4', 'v5'],
      total: 12,
      totalQuotes: 40,
    }, now);

    // Slice inside window [0, 5)
    expect(cache.getWindowSlice(qKey, 2, 2, now)).toEqual({
      videoIds: ['v3', 'v4'],
      total: 12,
      totalQuotes: 40,
    });

    // Slice partially outside window [0, 5) returns null (needs DB query)
    expect(cache.getWindowSlice(qKey, 4, 2, now)).toBeNull();

    // Offset past total returns instant empty slice with exact totals
    expect(cache.getWindowSlice(qKey, 20, 10, now)).toEqual({
      videoIds: [],
      total: 12,
      totalQuotes: 40,
    });

    // Last partial page when total fits inside window
    cache.setWindow(qKey, {
      offset: 10,
      videoIds: ['v11', 'v12'],
      total: 12,
      totalQuotes: 40,
    }, now);
    expect(cache.getWindowSlice(qKey, 10, 10, now)).toEqual({
      videoIds: ['v11', 'v12'],
      total: 12,
      totalQuotes: 40,
    });
  });

  it('coalesces concurrent identical in-flight requests into one execution', async () => {
    const cache = new SearchCache({ ttlMs: 1000 });
    let resolveFn;
    const loader = vi.fn(() => new Promise((resolve) => { resolveFn = resolve; }));

    const p1 = cache.coalesce('same-key', loader);
    const p2 = cache.coalesce('same-key', loader);
    const p3 = cache.coalesce('same-key', loader);

    expect(loader).toHaveBeenCalledTimes(1);
    resolveFn({ total: 42 });

    await expect(Promise.all([p1, p2, p3])).resolves.toEqual([
      { total: 42 },
      { total: 42 },
      { total: 42 },
    ]);

    // After settling, a subsequent call invokes the loader again
    const loader2 = vi.fn().mockResolvedValue({ total: 99 });
    await expect(cache.coalesce('same-key', loader2)).resolves.toEqual({ total: 99 });
    expect(loader2).toHaveBeenCalledTimes(1);
  });

  it('builds distinct keys for tenant, sortOrder, filters, and page', () => {
    const q1 = buildQueryKey({ tenantId: 'northernlion', normalizedTerm: 'egg', exactPhrase: false, gameName: '', channelDbValue: '', yearInt: null, sortOrder: 'default' });
    const q2 = buildQueryKey({ tenantId: 'vinesauce', normalizedTerm: 'egg', exactPhrase: false, gameName: '', channelDbValue: '', yearInt: null, sortOrder: 'default' });
    const q3 = buildQueryKey({ tenantId: 'northernlion', normalizedTerm: 'egg', exactPhrase: true, gameName: '', channelDbValue: '', yearInt: null, sortOrder: 'default' });
    expect(q1).not.toBe(q2);
    expect(q1).not.toBe(q3);
    expect(buildPageKey(q1, 1, 10)).not.toBe(buildPageKey(q1, 2, 10));
  });
});
