// Bounded in-memory LRU cache + pagination window cache + single-flight
// request deduplication for quote searches.
//
// Two-tier design:
//   1. Page result cache: stores exact paginated search responses (default
//      5-minute TTL, bounded by both entry count and approximate byte size).
//      Repeated identical searches (shared links, Back button, trending memes)
//      answer in <1ms without touching PostgreSQL.
//   2. Pagination window cache: stores the ordered video_id list + exact totals
//      for a multi-page lookahead window (e.g., 10 pages / 100 video IDs) that
//      piggybacks on Page 1 for ~0.1ms extra SQL work. Pages 2..10 then fetch
//      ONLY their 10 video_ids directly by PK/index (~3-10ms instead of
//      re-scanning the full 13.8M-row quotes table).
//   3. Single-flight coalescing: concurrent identical cold requests share one
//      in-flight database query instead of stamping the connection pool.

const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_MAX_PAGE_ENTRIES = 500;
const DEFAULT_MAX_PAGE_BYTES = 24 * 1024 * 1024; // 24 MB
const DEFAULT_MAX_SINGLE_ENTRY_BYTES = 512 * 1024; // 512 KB cap per page entry
const DEFAULT_MAX_WINDOW_ENTRIES = 2000;

function readIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function estimateBytes(value) {
  if (!value) return 0;
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return 0;
  }
}

export class SearchCache {
  constructor(options = {}) {
    this.ttlMs = options.ttlMs ?? readIntEnv('SEARCH_CACHE_TTL_MS', DEFAULT_TTL_MS);
    this.maxPageEntries = options.maxPageEntries ?? readIntEnv('SEARCH_CACHE_MAX_ENTRIES', DEFAULT_MAX_PAGE_ENTRIES);
    this.maxPageBytes = options.maxPageBytes ?? readIntEnv('SEARCH_CACHE_MAX_BYTES', DEFAULT_MAX_PAGE_BYTES);
    this.maxSingleEntryBytes = options.maxSingleEntryBytes ?? DEFAULT_MAX_SINGLE_ENTRY_BYTES;
    this.maxWindowEntries = options.maxWindowEntries ?? readIntEnv('SEARCH_WINDOW_CACHE_MAX_ENTRIES', DEFAULT_MAX_WINDOW_ENTRIES);

    // Map preserves insertion order; we delete+reinsert on access for O(1) LRU.
    this.pageCache = new Map();   // pageKey -> { value, bytes, expiresAt }
    this.pageBytes = 0;
    this.windowCache = new Map(); // queryKey -> { total, totalQuotes, windows: Map<offset, string[]>, expiresAt }
    this.inFlight = new Map();    // pageKey -> Promise
  }

  get enabled() {
    return this.ttlMs > 0 && this.maxPageEntries > 0;
  }

  getPage(pageKey, now = Date.now()) {
    if (!this.enabled) return null;
    const entry = this.pageCache.get(pageKey);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.pageCache.delete(pageKey);
      this.pageBytes -= entry.bytes;
      return null;
    }
    // Refresh LRU recency
    this.pageCache.delete(pageKey);
    this.pageCache.set(pageKey, entry);
    return entry.value;
  }

  setPage(pageKey, value, now = Date.now()) {
    if (!this.enabled) return false;
    const bytes = estimateBytes(value);
    if (bytes <= 0 || bytes > this.maxSingleEntryBytes) return false;

    const existing = this.pageCache.get(pageKey);
    if (existing) {
      this.pageCache.delete(pageKey);
      this.pageBytes -= existing.bytes;
    }

    const entry = { value, bytes, expiresAt: now + this.ttlMs };
    this.pageCache.set(pageKey, entry);
    this.pageBytes += bytes;

    while (
      this.pageCache.size > this.maxPageEntries ||
      this.pageBytes > this.maxPageBytes
    ) {
      const oldestKey = this.pageCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.pageCache.get(oldestKey);
      this.pageCache.delete(oldestKey);
      this.pageBytes -= oldest.bytes;
    }
    return true;
  }

  // Record a contiguous slice of ordered video_ids starting at `offset`,
  // along with the exact query-wide totals.
  setWindow(queryKey, { offset, videoIds, total, totalQuotes }, now = Date.now()) {
    if (this.ttlMs <= 0 || this.maxWindowEntries <= 0) return;
    if (!Array.isArray(videoIds)) return;

    let entry = this.windowCache.get(queryKey);
    if (entry && entry.expiresAt > now) {
      this.windowCache.delete(queryKey);
      entry.total = total;
      entry.totalQuotes = totalQuotes;
      entry.expiresAt = now + this.ttlMs;
    } else {
      entry = {
        total,
        totalQuotes,
        windows: new Map(),
        expiresAt: now + this.ttlMs,
      };
    }

    // Keep at most 8 window slices per query key (e.g., 800 video IDs max)
    if (entry.windows.size >= 8 && !entry.windows.has(offset)) {
      const oldestOffset = entry.windows.keys().next().value;
      entry.windows.delete(oldestOffset);
    }
    entry.windows.set(offset, videoIds);
    this.windowCache.set(queryKey, entry);

    while (this.windowCache.size > this.maxWindowEntries) {
      const oldestKey = this.windowCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.windowCache.delete(oldestKey);
    }
  }

  // Look up whether the requested [offset, offset + limit) slice is fully
  // covered by a cached window (or known to be past the end of results).
  getWindowSlice(queryKey, offset, limit, now = Date.now()) {
    if (this.ttlMs <= 0 || this.maxWindowEntries <= 0) return null;
    const entry = this.windowCache.get(queryKey);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.windowCache.delete(queryKey);
      return null;
    }

    // Refresh LRU recency
    this.windowCache.delete(queryKey);
    this.windowCache.set(queryKey, entry);

    // Request is past the last matching video — instant empty result with exact totals.
    if (offset >= entry.total) {
      return {
        videoIds: [],
        total: entry.total,
        totalQuotes: entry.totalQuotes,
      };
    }

    const expectedCount = Math.min(limit, entry.total - offset);
    for (const [winOffset, winIds] of entry.windows) {
      if (offset >= winOffset && offset + expectedCount <= winOffset + winIds.length) {
        const start = offset - winOffset;
        return {
          videoIds: winIds.slice(start, start + expectedCount),
          total: entry.total,
          totalQuotes: entry.totalQuotes,
        };
      }
    }

    return null;
  }

  // Deduplicate concurrent identical requests so only one hits PostgreSQL.
  coalesce(key, fn) {
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    let raw;
    try {
      raw = Promise.resolve(fn());
    } catch (err) {
      return Promise.reject(err);
    }

    const promise = raw.finally(() => {
      if (this.inFlight.get(key) === promise) {
        this.inFlight.delete(key);
      }
    });

    this.inFlight.set(key, promise);
    return promise;
  }

  clear() {
    this.pageCache.clear();
    this.pageBytes = 0;
    this.windowCache.clear();
    this.inFlight.clear();
  }
}

export function buildQueryKey({ tenantId, normalizedTerm, exactPhrase, gameName, channelDbValue, yearInt, sortOrder }) {
  return JSON.stringify([
    tenantId || 'default',
    normalizedTerm || '',
    Boolean(exactPhrase),
    gameName || '',
    channelDbValue || '',
    yearInt ?? '',
    sortOrder || 'default',
  ]);
}

export function buildPageKey(queryKey, page, limit) {
  return `${queryKey}|p=${page}|l=${limit}`;
}
