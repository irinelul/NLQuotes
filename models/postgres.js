import 'dotenv/config';
import pg from 'pg';
import { configuredTenant, getTenantAnalyticsDatabaseUrl, getTenantById, getTenantDatabaseUrl } from '../tenants/tenant-manager.js';
import { normalizeSearchTerm } from '../utils/searchTerm.js';
import { toDateOnly } from '../utils/dateOnly.js';
import { SearchCache, buildQueryKey, buildPageKey } from '../utils/searchCache.js';
const { Pool } = pg;

export const CACHE_STATUS_SYMBOL = Symbol.for('nlquotes.searchCacheStatus');
const searchCache = new SearchCache();
const SEARCH_WINDOW_PAGES = 10;
const SEARCH_WINDOW_MAX_VIDEOS = 200;
const HAS_ALNUM_RE = /[\p{L}\p{N}]/u;

function attachCacheStatus(payload, status) {
  Object.defineProperty(payload, CACHE_STATUS_SYMBOL, {
    value: status,
    enumerable: false,
    configurable: true,
  });
  return payload;
}

// Reuse a single pg.Pool for each distinct connection, including when
// analytics and quotes use the same URL.
const pools = new Map();
// Tracks whether a pool's `quotes` table uses the v2 columns (`start_s`/`end_s`, integer `line_number`)
// vs the v1 columns (`timestamp_start`/`timestamp_start_seconds`, varchar `line_number`).
// Both v1 and v2 databases have the normalized `videos` table.
const poolQuotesSchema = new WeakMap();

function isV2QuotesConnectionString(connectionString = '') {
  return (
    process.env.USE_V2_DB === 'true' ||
    process.env.DB_SCHEMA_VERSION === '2' ||
    /\/[^/?#]+_v2(?:[?#]|$)/i.test(String(connectionString))
  );
}

function getQuotesSchemaForPool(pool) {
  const isV2 = poolQuotesSchema.get(pool) ?? false;
  return isV2
    ? {
        isV2: true,
        tsStartCol: 'q.start_s',
        tsStartSecsCol: 'q.start_s',
        tsEndSecsCol: 'q.end_s',
        tsStartRawCol: 'start_s',
        lineOrderExpr: 'q.line_number',
      }
    : {
        isV2: false,
        tsStartCol: 'q.timestamp_start',
        tsStartSecsCol: 'q.timestamp_start_seconds',
        tsEndSecsCol: 'q.timestamp_end_seconds',
        tsStartRawCol: 'timestamp_start',
        lineOrderExpr: 'q.line_number::int',
      };
}

function flipQuotesSchemaForPool(pool) {
  const current = poolQuotesSchema.get(pool) ?? false;
  poolQuotesSchema.set(pool, !current);
  return getQuotesSchemaForPool(pool);
}

function poolForUrl(url, tenantId) {
  if (!pools.has(url)) {
    pools.set(url, createPool(url));
    console.log(`Created database pool for tenant: ${tenantId}`);
  }
  return pools.get(url);
}

function getPoolForTenant(tenant) {
  tenant ||= defaultTenant;
  const url = getTenantDatabaseUrl(tenant);
  if (!url) throw new Error(`No database URL configured for tenant ${tenant.id}`);
  return poolForUrl(url, tenant.id);
}

function getAnalyticsPoolForTenant(tenant) {
  tenant ||= defaultTenant;
  const url = getTenantAnalyticsDatabaseUrl(tenant);
  if (!url) throw new Error(`No analytics database URL configured for tenant ${tenant.id}`);
  return poolForUrl(url, tenant.id);
}

function createPool(connectionString) {
  const pool = new Pool({
    connectionString,
    ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
    max: 15,
    min: 2,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    // Server-side cancellation of slow queries. The previous Promise.race
    // timeouts abandoned the query but left it running on the connection,
    // so the next request checking out that pooled connection queued
    // behind the still-running statement.
    statement_timeout: 10000,
    allowExitOnIdle: false,
    keepAlive: true,
    keepAliveInitialDelayMillis: 5000
  });

  poolQuotesSchema.set(pool, isV2QuotesConnectionString(connectionString));

  // Better connection error handling
  pool.on('error', (err) => {
    console.error('PostgreSQL Error:', err.message);
  });

  return pool;
}

const defaultTenant = configuredTenant() || getTenantById('northernlion');
export { getPoolForTenant, getAnalyticsPoolForTenant };

// Warm up the default connection pool (skip during unit test runs)
if (process.env.NODE_ENV !== 'test' && !process.env.VITEST && getTenantDatabaseUrl(defaultTenant)) {
  (async () => {
    try {
      const pool = getPoolForTenant(null);
      const client = await pool.connect();
      try {
        const schemaRes = await client.query(`
          SELECT
            EXISTS (
              SELECT 1 FROM information_schema.tables
              WHERE table_schema = 'public' AND table_name = 'videos'
            ) AS has_videos,
            EXISTS (
              SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'quotes' AND column_name = 'start_s'
            ) AS has_start_s
        `);
        const { has_videos: hasVideos, has_start_s: hasStartS } = schemaRes.rows[0] || {};
        poolQuotesSchema.set(pool, Boolean(hasStartS));

        if (hasVideos) {
          // Summing quote_count from the normalized videos table reads ~24k rows
          // instead of scanning all 13.8M rows of quotes on every server boot.
          const countRes = await client.query(
            'SELECT COALESCE(SUM(quote_count), 0) AS quote_count, COUNT(*) AS video_count FROM videos'
          );
          const { quote_count: quoteCount, video_count: videoCount } = countRes.rows[0] || {};
          console.log(
            `Database connected successfully with ${quoteCount} quotes across ${videoCount} videos (schema: ${hasStartS ? 'v2' : 'v1+videos'})`
          );
        }
      } finally {
        client.release();
      }
    } catch (err) {
      console.error('Initial PostgreSQL connection failed:', err.message);
    }
  })();
}

// Health check function to verify database connectivity
const checkDatabaseHealth = async (tenant = null) => {
  let client;
  try {
    const pool = getPoolForTenant(tenant);
    client = await pool.connect();
    const startTime = Date.now();
    const result = await client.query('SELECT 1 as healthcheck, NOW() as server_time');
    const endTime = Date.now();
    const responseTime = endTime - startTime;

    return {
      healthy: true,
      responseTime: `${responseTime}ms`,
      serverTime: result.rows[0].server_time,
      poolInfo: {
        totalConnections: pool.totalCount,
        idleConnections: pool.idleCount,
        waitingCount: pool.waitingCount || 0
      }
    };
  } catch (err) {
    console.error('Database health check failed:', err.message);
    return {
      healthy: false,
      error: err.message,
      errorCode: err.code
    };
  } finally {
    if (client) {
      client.release();
    }
  }
};

// Quote model functions
const quoteModel = {
  // Database health check exposed to API
  checkHealth: checkDatabaseHealth,

  // Exposed for unit tests / maintenance
  clearSearchCache() {
    searchCache.clear();
  },

  // Get list of unique games from the normalized videos table
  async getGameList(tenant = null) {
    try {
      const pool = getPoolForTenant(tenant);
      const client = await pool.connect();
      try {
        // Query the normalized `videos` table (~23.6k rows, 130 buffers, ~14ms)
        // instead of walking the 13.8M-row `quotes` table (which required 8,295
        // buffers with a recursive loose index scan or 407,286 buffers without it,
        // and does not have `game_name` in the v2 schema).
        const result = await client.query(`
          SELECT DISTINCT game_name
          FROM videos
          WHERE game_name IS NOT NULL
          ORDER BY game_name ASC
        `);
        return result.rows.map(row => row.game_name);
      } finally {
        client.release();
      }
    } catch (error) {
      console.error('Error fetching game list:', error);
      return [];
    }
  },

  // Search quotes with pagination using PostgreSQL FTS and the normalized videos + quotes schema
  async search({ searchTerm, gameName, selectedValue, year, sortOrder, page = 1, limit = 10, exactPhrase = false, tenant = null }) {
    // Validate and sanitize inputs
    // Ensure page and limit are positive integers
    page = Math.max(1, parseInt(page) || 1);
    limit = Math.min(50, Math.max(1, parseInt(limit) || 10)); // Cap at 50 items

    searchTerm = normalizeSearchTerm(searchTerm);
    // Validate search term length
    if (searchTerm && searchTerm.trim().length < 3) {
      return { data: [], total: 0, totalQuotes: 0 };
    }

    const trimmedTerm = searchTerm ? searchTerm.trim() : '';
    const hasTerm = trimmedTerm.length > 2;
    const cleanGameName = gameName && gameName !== 'all'
      ? gameName.replace(/['";]/g, '').trim()
      : '';
    const hasGameFilter = cleanGameName.length > 2;

    // Nothing to search or browse by — answer without touching the database.
    // (An unfiltered query would otherwise GROUP BY the entire quotes table.)
    if (!hasTerm && !hasGameFilter) {
      return { data: [], total: 0, totalQuotes: 0 };
    }

    // PostgreSQL's 'simple' FTS config only indexes Unicode letters/digits.
    // Punctuation-only inputs like "---" or "..." always yield an empty tsquery
    // and zero rows; short-circuit before touching a DB connection.
    if (hasTerm && !HAS_ALNUM_RE.test(trimmedTerm)) {
      return { data: [], total: 0, totalQuotes: 0 };
    }

    const offset = (page - 1) * limit;
    const windowLimit = Math.min(SEARCH_WINDOW_MAX_VIDEOS, limit * SEARCH_WINDOW_PAGES);
    const params = [];
    let paramIndex = 1;
    const tenantId = tenant?.id || 'default';

    // When exactPhrase (Strict mode) is requested and the term is not already
    // using quoted websearch syntax, use phraseto_tsquery so multi-word queries
    // match adjacent phrases (`'word1' <-> 'word2'`) rather than boolean AND.
    const usePhraseQuery = Boolean(exactPhrase && !trimmedTerm.includes('"'));
    const tsQueryFn = usePhraseQuery ? 'phraseto_tsquery' : 'websearch_to_tsquery';
    const rawFtsCfg = (tenant?.database?.ftsConfig || 'simple').trim();
    const ftsConfig = /^[a-z0-9_.]+$/i.test(rawFtsCfg) ? rawFtsCfg : 'simple';

    // --- Search Term Conditions (on quotes q) ---
    let ftsCondition = '';
    if (hasTerm) {
      ftsCondition = `q.fts_doc @@ ${tsQueryFn}('${ftsConfig}', $${paramIndex})`;
      params.push(trimmedTerm);
      paramIndex += 1;
    }

    // --- Filter Conditions (on normalized videos v, leveraging B-tree indexes) ---
    const videoWhereClauses = [];
    if (hasGameFilter) {
      videoWhereClauses.push(`v.game_name = $${paramIndex}`);
      params.push(cleanGameName);
      paramIndex++;
    }

    let channelDbValue = '';
    if (selectedValue && selectedValue !== 'all') {
      // Resolve the channel id to the exact stored channel_source value from
      // tenant config (`dbValue` or `name`). Exact equality is index-friendly
      // on `idx_videos_channel_date`.
      const channels = (tenant || defaultTenant).channels || [];
      const lowerSelectedValue = selectedValue.toLowerCase();
      const channelMatch = channels.find(ch => ch.id !== 'all' && ch.id.toLowerCase() === lowerSelectedValue);
      if (channelMatch) {
        channelDbValue = channelMatch.dbValue || channelMatch.name;
        videoWhereClauses.push(`v.channel_source = $${paramIndex}`);
        params.push(channelDbValue);
        paramIndex++;
      } else {
        console.warn(`[Search] Channel "${selectedValue}" not in valid channels list for tenant ${tenant?.id || 'default'}`);
      }
    }

    let yearInt = null;
    if (year && year.toString().trim() !== '') {
      // Validate year is a 4-digit number between reasonable bounds
      try {
        const parsedYear = parseInt(year);
        if (!isNaN(parsedYear)) {
          yearInt = parsedYear;
          // Range condition instead of EXTRACT(YEAR ...) so idx_videos_upload_date stays usable.
          videoWhereClauses.push(`v.upload_date >= $${paramIndex} AND v.upload_date < $${paramIndex + 1}`);
          params.push(`${yearInt}-01-01`, `${yearInt + 1}-01-01`);
          paramIndex += 2;
        } else {
          console.error("Invalid year parameter:", year);
        }
      } catch {
        console.error("Invalid year parameter:", year);
        return { data: [], total: 0, totalQuotes: 0 };
      }
    }

    const hasVideoFilter = videoWhereClauses.length > 0;
    const videoWhereSql = videoWhereClauses.join(' AND ');
    const whereSql = [ftsCondition, ...videoWhereClauses].filter(Boolean).join(' AND ');

    // --- Sorting ---
    // Always order deterministically on videos: LIMIT/OFFSET without a stable ORDER BY
    // lets pages repeat or skip videos between requests.
    const normalizedSort = sortOrder === 'newest' || sortOrder === 'oldest' ? sortOrder : 'default';
    let innerOrder = 'v.video_id';
    let windowOrder = 'w.video_id';
    let outerOrder = 'p.video_id';
    if (normalizedSort === 'newest' || normalizedSort === 'oldest') {
      const dir = normalizedSort === 'newest' ? 'DESC' : 'ASC';
      innerOrder = `v.upload_date ${dir}, v.video_id`;
      windowOrder = `w.upload_date ${dir}, w.video_id`;
      outerOrder = `p.upload_date ${dir}, p.video_id`;
    }

    // --- Two-tier LRU cache + single-flight coalescing ---
    const normalizedTerm = hasTerm ? trimmedTerm.toLowerCase().replace(/\s+/g, ' ') : '';
    const queryKey = buildQueryKey({
      tenantId,
      normalizedTerm,
      exactPhrase: usePhraseQuery,
      gameName: hasGameFilter ? cleanGameName : '',
      channelDbValue,
      yearInt,
      sortOrder: normalizedSort,
    });
    const pageKey = buildPageKey(queryKey, page, limit);

    const cachedPage = searchCache.getPage(pageKey);
    if (cachedPage) {
      return attachCacheStatus({ ...cachedPage }, 'HIT');
    }

    const windowLimitParamIdx = paramIndex;
    const offsetParamIdx = paramIndex + 1;
    const limitParamIdx = paramIndex + 2;
    params.push(windowLimit, offset, limit);

    const tsQueryExpr = `${tsQueryFn}('${ftsConfig}', $1)`;
    const v2HeadlineTarget = `CASE
          WHEN h.in_line THEN h.text
          WHEN to_tsvector('${ftsConfig}', COALESCE(h.text || ' ' || nq.text, h.text)) @@ ${tsQueryExpr}
            THEN COALESCE(h.text || ' ' || nq.text, h.text)
          ELSE CONCAT_WS(' ', pq.text, h.text, nq.text)
        END`;

    const buildDirectPageQuery = (schema) => {
      const textExpr = hasTerm
        ? `ts_headline('${ftsConfig}', q.text, ${tsQueryExpr}, 'MaxWords=5, MinWords=5, HighlightAll=TRUE')`
        : `q.text`;

      if (hasTerm && schema.isV2) {
        return `
          WITH page AS MATERIALIZED (
            SELECT u.video_id, u.ord, v.title, v.upload_date, v.channel_source
            FROM unnest($2::varchar[]) WITH ORDINALITY AS u(video_id, ord)
            JOIN videos v ON v.video_id = u.video_id
          ),
          page_raw_hits AS (
            SELECT p.video_id,
                   q.line_number,
                   q.text,
                   ${schema.tsStartCol} AS timestamp_start,
                   (to_tsvector('${ftsConfig}', q.text) @@ ${tsQueryExpr}) AS in_line,
                   q.line_number - ROW_NUMBER() OVER (PARTITION BY p.video_id ORDER BY q.line_number) AS run
            FROM page p
            JOIN quotes q ON q.video_id = p.video_id
            WHERE q.fts_doc @@ ${tsQueryExpr}
          ),
          page_hits AS (
            SELECT DISTINCT ON (h.video_id, h.run)
                   h.video_id,
                   h.line_number,
                   h.text,
                   h.timestamp_start,
                   h.in_line
            FROM page_raw_hits h
            ORDER BY h.video_id, h.run, h.in_line DESC, h.line_number
          )
          SELECT p.video_id, p.title, p.upload_date, p.channel_source,
                 json_agg(json_build_object(
                   'text', ts_headline('${ftsConfig}', ${v2HeadlineTarget}, ${tsQueryExpr}, 'MaxWords=5, MinWords=5, HighlightAll=TRUE'),
                   'line_number', h.line_number,
                   'timestamp_start', h.timestamp_start,
                   'in_line', h.in_line
                 ) ORDER BY h.line_number) AS quotes
          FROM page p
          JOIN page_hits h ON h.video_id = p.video_id
          LEFT JOIN quotes pq ON pq.video_id = (CASE WHEN NOT h.in_line THEN h.video_id END) AND pq.line_number = h.line_number - 1
          LEFT JOIN quotes nq ON nq.video_id = (CASE WHEN NOT h.in_line THEN h.video_id END) AND nq.line_number = h.line_number + 1
          GROUP BY p.ord, p.video_id, p.title, p.upload_date, p.channel_source
          ORDER BY p.ord`;
      }

      if (hasTerm) {
        return `
          WITH page AS MATERIALIZED (
            SELECT u.video_id, u.ord, v.title, v.upload_date, v.channel_source
            FROM unnest($2::varchar[]) WITH ORDINALITY AS u(video_id, ord)
            JOIN videos v ON v.video_id = u.video_id
          )
          SELECT p.video_id, p.title, p.upload_date, p.channel_source,
                 json_agg(json_build_object(
                   'text', ${textExpr},
                   'line_number', q.line_number,
                   'timestamp_start', ${schema.tsStartCol}
                 ) ORDER BY ${schema.lineOrderExpr}) AS quotes
          FROM page p
          JOIN quotes q ON q.video_id = p.video_id
          WHERE q.fts_doc @@ ${tsQueryExpr}
          GROUP BY p.ord, p.video_id, p.title, p.upload_date, p.channel_source
          ORDER BY p.ord`;
      }

      return `
        WITH page AS MATERIALIZED (
          SELECT u.video_id, u.ord, v.title, v.upload_date, v.channel_source
          FROM unnest($1::varchar[]) WITH ORDINALITY AS u(video_id, ord)
          JOIN videos v ON v.video_id = u.video_id
        )
        SELECT p.video_id, p.title, p.upload_date, p.channel_source,
               json_agg(json_build_object(
                 'text', q.text,
                 'line_number', q.line_number,
                 'timestamp_start', ${schema.tsStartCol}
               ) ORDER BY ${schema.lineOrderExpr}) AS quotes
        FROM page p
        JOIN quotes q ON q.video_id = p.video_id
        GROUP BY p.ord, p.video_id, p.title, p.upload_date, p.channel_source
        ORDER BY p.ord`;
    };

    const buildSearchQuery = (schema) => {
      const textExpr = hasTerm
        ? `ts_headline('${ftsConfig}', q.text, ${tsQueryExpr}, 'MaxWords=5, MinWords=5, HighlightAll=TRUE')`
        : `q.text`;

      if (hasTerm && schema.isV2) {
        // v2 FTS search path: `fts_doc` covers a 3-line sliding window so
        // cross-line phrases match. Counting runs per video via `LAG` needs
        // only `(video_id, line_number)` — deferring `q.text`, `to_tsvector`,
        // `DISTINCT ON`, and `ts_headline` strictly to the <= `limit` videos on
        // the current page instead of every matching row in the 13.8M-row table.
        // When no video filters are active, joining `videos` is also deferred
        // until after grouping by `video_id`.
        return `
          WITH ordered AS (
            SELECT q.video_id,
                   q.line_number,
                   LAG(q.line_number) OVER (PARTITION BY q.video_id ORDER BY q.line_number) AS prev_line
            FROM quotes q
            ${hasVideoFilter ? 'JOIN videos v ON v.video_id = q.video_id' : ''}
            WHERE ${whereSql}
          ),
          video_counts AS MATERIALIZED (
            SELECT video_id,
                   COUNT(*) FILTER (WHERE prev_line IS DISTINCT FROM line_number - 1) AS quote_count
            FROM ordered
            GROUP BY video_id
          ),
          video_window AS MATERIALIZED (
            SELECT v.video_id,
                   v.upload_date,
                   COUNT(*) OVER () AS total_videos,
                   SUM(vc.quote_count) OVER () AS total_quotes
            FROM video_counts vc
            JOIN videos v ON v.video_id = vc.video_id
            ORDER BY ${innerOrder}
            LIMIT $${windowLimitParamIdx} OFFSET $${offsetParamIdx}
          ),
          page AS MATERIALIZED (
            SELECT w.video_id,
                   v.title,
                   v.upload_date,
                   v.channel_source,
                   w.total_videos,
                   w.total_quotes
            FROM video_window w
            JOIN videos v ON v.video_id = w.video_id
            ORDER BY ${windowOrder}
            LIMIT $${limitParamIdx}
          ),
          page_raw_hits AS (
            SELECT p.video_id,
                   q.line_number,
                   q.text,
                   ${schema.tsStartCol} AS timestamp_start,
                   (to_tsvector('${ftsConfig}', q.text) @@ ${tsQueryExpr}) AS in_line,
                   q.line_number - ROW_NUMBER() OVER (PARTITION BY p.video_id ORDER BY q.line_number) AS run
            FROM page p
            JOIN quotes q ON q.video_id = p.video_id
            WHERE q.fts_doc @@ ${tsQueryExpr}
          ),
          page_hits AS (
            SELECT DISTINCT ON (h.video_id, h.run)
                   h.video_id,
                   h.line_number,
                   h.text,
                   h.timestamp_start,
                   h.in_line
            FROM page_raw_hits h
            ORDER BY h.video_id, h.run, h.in_line DESC, h.line_number
          )
          SELECT p.video_id, p.title, p.upload_date, p.channel_source,
                 p.total_videos, p.total_quotes,
                 CASE WHEN ROW_NUMBER() OVER (ORDER BY ${outerOrder}) = 1
                   THEN ARRAY(SELECT w.video_id FROM video_window w ORDER BY ${windowOrder})
                 END AS window_video_ids,
                 json_agg(json_build_object(
                   'text', ts_headline('${ftsConfig}', ${v2HeadlineTarget}, ${tsQueryExpr}, 'MaxWords=5, MinWords=5, HighlightAll=TRUE'),
                   'line_number', h.line_number,
                   'timestamp_start', h.timestamp_start,
                   'in_line', h.in_line
                 ) ORDER BY h.line_number) AS quotes
          FROM page p
          JOIN page_hits h ON h.video_id = p.video_id
          LEFT JOIN quotes pq ON pq.video_id = (CASE WHEN NOT h.in_line THEN h.video_id END) AND pq.line_number = h.line_number - 1
          LEFT JOIN quotes nq ON nq.video_id = (CASE WHEN NOT h.in_line THEN h.video_id END) AND nq.line_number = h.line_number + 1
          GROUP BY p.video_id, p.title, p.upload_date, p.channel_source, p.total_videos, p.total_quotes
          ORDER BY ${outerOrder}`;
      }

      if (hasTerm) {
        // v1 FTS search path: group by narrow `q.video_id` first (deferring
        // `videos` join when unfiltered), select a multi-page lookahead window,
        // and fetch quote text only for the <= `limit` videos on this page.
        return `
          WITH video_counts AS MATERIALIZED (
            SELECT q.video_id, COUNT(*) AS quote_count
            FROM quotes q
            ${hasVideoFilter ? 'JOIN videos v ON v.video_id = q.video_id' : ''}
            WHERE ${whereSql}
            GROUP BY q.video_id
          ),
          video_window AS MATERIALIZED (
            SELECT v.video_id,
                   v.upload_date,
                   COUNT(*) OVER () AS total_videos,
                   SUM(vc.quote_count) OVER () AS total_quotes
            FROM video_counts vc
            JOIN videos v ON v.video_id = vc.video_id
            ORDER BY ${innerOrder}
            LIMIT $${windowLimitParamIdx} OFFSET $${offsetParamIdx}
          ),
          page AS MATERIALIZED (
            SELECT w.video_id,
                   v.title,
                   v.upload_date,
                   v.channel_source,
                   w.total_videos,
                   w.total_quotes
            FROM video_window w
            JOIN videos v ON v.video_id = w.video_id
            ORDER BY ${windowOrder}
            LIMIT $${limitParamIdx}
          )
          SELECT p.video_id, p.title, p.upload_date, p.channel_source,
                 p.total_videos, p.total_quotes,
                 CASE WHEN ROW_NUMBER() OVER (ORDER BY ${outerOrder}) = 1
                   THEN ARRAY(SELECT w.video_id FROM video_window w ORDER BY ${windowOrder})
                 END AS window_video_ids,
                 json_agg(json_build_object(
                   'text', ${textExpr},
                   'line_number', q.line_number,
                   'timestamp_start', ${schema.tsStartCol}
                 ) ORDER BY ${schema.lineOrderExpr}) AS quotes
          FROM page p
          JOIN quotes q ON q.video_id = p.video_id
          WHERE q.fts_doc @@ ${tsQueryExpr}
          GROUP BY p.video_id, p.title, p.upload_date, p.channel_source, p.total_videos, p.total_quotes
          ORDER BY ${outerOrder}`;
      }

      // Filter-only / game-only browse path: scan only the small `videos` table
      // in `video_window` (using precomputed `v.quote_count` for `total_quotes`),
      // then join `quotes` only for the <= `limit` videos on the requested page.
      return `
        WITH video_window AS MATERIALIZED (
          SELECT v.video_id,
                 v.title,
                 v.upload_date,
                 v.channel_source,
                 COUNT(*) OVER () AS total_videos,
                 SUM(v.quote_count) OVER () AS total_quotes
          FROM videos v
          WHERE v.quote_count > 0 AND ${videoWhereSql}
          ORDER BY ${innerOrder}
          LIMIT $${windowLimitParamIdx} OFFSET $${offsetParamIdx}
        ),
        page AS MATERIALIZED (
          SELECT w.video_id,
                 w.title,
                 w.upload_date,
                 w.channel_source,
                 w.total_videos,
                 w.total_quotes
          FROM video_window w
          ORDER BY ${windowOrder}
          LIMIT $${limitParamIdx}
        )
        SELECT p.video_id, p.title, p.upload_date, p.channel_source,
               p.total_videos, p.total_quotes,
               CASE WHEN ROW_NUMBER() OVER (ORDER BY ${outerOrder}) = 1
                 THEN ARRAY(SELECT w.video_id FROM video_window w ORDER BY ${windowOrder})
               END AS window_video_ids,
               json_agg(json_build_object(
                 'text', q.text,
                 'line_number', q.line_number,
                 'timestamp_start', ${schema.tsStartCol}
               ) ORDER BY ${schema.lineOrderExpr}) AS quotes
        FROM page p
        JOIN quotes q ON q.video_id = p.video_id
        GROUP BY p.video_id, p.title, p.upload_date, p.channel_source, p.total_videos, p.total_quotes
        ORDER BY ${outerOrder}`;
    };

    return searchCache.coalesce(pageKey, async () => {
      // Re-check page cache inside coalesced flight in case an earlier flight just populated it
      const freshCachedPage = searchCache.getPage(pageKey);
      if (freshCachedPage) {
        return attachCacheStatus({ ...freshCachedPage }, 'HIT');
      }

      // Fast path for pagination (e.g., Pages 2..10): if the ordered video_ids
      // and totals for this slice are already in the window cache, skip the full
      // corpus scan/sort/count and fetch only these <= `limit` videos directly.
      const windowSlice = searchCache.getWindowSlice(queryKey, offset, limit);
      if (windowSlice && windowSlice.videoIds.length === 0) {
        const emptyResponse = {
          data: [],
          total: windowSlice.total,
          totalQuotes: windowSlice.totalQuotes,
          queryTime: null
        };
        searchCache.setPage(pageKey, emptyResponse);
        return attachCacheStatus({ ...emptyResponse }, 'WINDOW-HIT');
      }

      try {
        const pool = getPoolForTenant(tenant);
        const client = await pool.connect();

        try {
          let schema = getQuotesSchemaForPool(pool);

          if (windowSlice) {
            const directParams = hasTerm
              ? [trimmedTerm, windowSlice.videoIds]
              : [windowSlice.videoIds];
            let result;
            try {
              result = await client.query(buildDirectPageQuery(schema), directParams);
            } catch (err) {
              if (err.code === '42703') {
                schema = flipQuotesSchemaForPool(pool);
                result = await client.query(buildDirectPageQuery(schema), directParams);
              } else {
                throw err;
              }
            }
            const response = {
              data: result.rows,
              total: windowSlice.total,
              totalQuotes: windowSlice.totalQuotes,
              queryTime: null
            };
            searchCache.setPage(pageKey, response);
            return attachCacheStatus({ ...response }, 'WINDOW-HIT');
          }

          let result;
          try {
            result = await client.query(buildSearchQuery(schema), params);
          } catch (err) {
            if (err.code === '42703') {
              schema = flipQuotesSchemaForPool(pool);
              result = await client.query(buildSearchQuery(schema), params);
            } else {
              throw err;
            }
          }

          let totalVideos = 0;
          let totalQuotes = 0;
          if (result.rows.length > 0) {
            totalVideos = parseInt(result.rows[0].total_videos, 10) || 0;
            totalQuotes = parseInt(result.rows[0].total_quotes, 10) || 0;
            const windowVideoIds = result.rows[0].window_video_ids;
            if (Array.isArray(windowVideoIds) && windowVideoIds.length > 0) {
              searchCache.setWindow(queryKey, {
                offset,
                videoIds: windowVideoIds,
                total: totalVideos,
                totalQuotes,
              });
            }
          } else if (offset > 0) {
            // A page past the last result has no rows to carry the window
            // totals — recount with the narrow run-count query (no to_tsvector).
            const countQuery = hasTerm
              ? schema.isV2
                ? `WITH ordered AS (
                     SELECT q.video_id,
                            q.line_number,
                            LAG(q.line_number) OVER (PARTITION BY q.video_id ORDER BY q.line_number) AS prev_line
                     FROM quotes q
                     ${hasVideoFilter ? 'JOIN videos v ON v.video_id = q.video_id' : ''}
                     WHERE ${whereSql}
                   ),
                   video_counts AS (
                     SELECT video_id,
                            COUNT(*) FILTER (WHERE prev_line IS DISTINCT FROM line_number - 1) AS quote_count
                     FROM ordered
                     GROUP BY video_id
                   )
                   SELECT COUNT(*) AS total_videos, COALESCE(SUM(vc.quote_count), 0) AS total_quotes
                   FROM video_counts vc
                   ${hasVideoFilter ? '' : 'JOIN videos v ON v.video_id = vc.video_id'}`
                : `SELECT COUNT(*) AS total_videos, COALESCE(SUM(vc.quote_count), 0) AS total_quotes
                   FROM (SELECT q.video_id, COUNT(*) AS quote_count
                         FROM quotes q
                         ${hasVideoFilter ? 'JOIN videos v ON v.video_id = q.video_id' : ''}
                         WHERE ${whereSql}
                         GROUP BY q.video_id) AS vc
                   ${hasVideoFilter ? '' : 'JOIN videos v ON v.video_id = vc.video_id'}`
              : `SELECT COUNT(*) AS total_videos, COALESCE(SUM(v.quote_count), 0) AS total_quotes
                 FROM videos v
                 WHERE v.quote_count > 0 AND ${videoWhereSql}`;
            const countResult = await client.query(
              countQuery,
              params.slice(0, params.length - 3)
            );
            totalVideos = parseInt(countResult.rows[0]?.total_videos || 0, 10);
            totalQuotes = parseInt(countResult.rows[0]?.total_quotes || 0, 10);
          } else {
            // Zero results at offset 0: cache empty window so subsequent pages / repeats skip DB
            searchCache.setWindow(queryKey, {
              offset: 0,
              videoIds: [],
              total: 0,
              totalQuotes: 0,
            });
          }

          // Keep the response shape unchanged: totals and lookahead window IDs
          // travel on the combined query but don't belong in the per-video payload.
          const data = result.rows.map(
            ({ total_videos: _tv, total_quotes: _tq, window_video_ids: _wids, ...video }) => video
          );

          const response = {
            data,
            total: totalVideos,
            totalQuotes: totalQuotes,
            queryTime: null
          };
          searchCache.setPage(pageKey, response);
          return attachCacheStatus({ ...response }, 'MISS');
        } finally {
          // Always release the client back to the pool
          client.release();
        }
      } catch (error) {
        console.error(`[Search] Database Query Error for tenant ${tenantId}:`, error);
        // Provide a meaningful error without exposing details
        // 57014 = statement cancelled by statement_timeout
        if (error.code === '57014' || error.message.includes('timeout')) {
          throw new Error('Database query timed out. Please try again or with a more specific search.');
        } else if (error.message.includes('permission denied') || error.code === '42501') {
          console.error(`[Search] PERMISSION ERROR: Database user may not have required permissions for tenant ${tenantId}`);
          throw new Error('Database permission error. Please check database user permissions.');
        } else {
          throw new Error(`Database error occurred: ${error.message}`);
        }
      }
    });
  },

  async getRandom(tenant = null) {
    // SYSTEM sampling reads only the randomly-chosen blocks, so ORDER BY
    // random() over the (small) sample stays cheap while drawing from the
    // whole table. Joining `videos` after sampling 10 rows performs only 10
    // primary-key lookups on `videos_pkey`.
    const sampled = (pct, schema) => `
        SELECT q.video_id, v.title, v.upload_date, v.channel_source,
               q.text, q.line_number, ${schema.tsStartCol} AS timestamp_start
        FROM (
          SELECT video_id, text, line_number, ${schema.tsStartRawCol}
          FROM quotes
          TABLESAMPLE SYSTEM (${pct})
          ORDER BY random()
          LIMIT 10
        ) q
        JOIN videos v ON v.video_id = q.video_id;`;

    const fullRandom = (schema) => `
        SELECT q.video_id, v.title, v.upload_date, v.channel_source,
               q.text, q.line_number, ${schema.tsStartCol} AS timestamp_start
        FROM (
          SELECT video_id, text, line_number, ${schema.tsStartRawCol}
          FROM quotes
          ORDER BY random()
          LIMIT 10
        ) q
        JOIN videos v ON v.video_id = q.video_id;`;

    let client;
    try {
      const pool = getPoolForTenant(tenant);
      client = await pool.connect();
      let schema = getQuotesSchemaForPool(pool);
      let result;
      try {
        result = await client.query(sampled(0.02, schema));
      } catch (err) {
        if (err.code === '42703') {
          schema = flipQuotesSchemaForPool(pool);
          result = await client.query(sampled(0.02, schema));
        } else {
          throw err;
        }
      }
      if (result.rows.length < 10) {
        result = await client.query(sampled(1, schema));
      }
      if (result.rows.length < 10) {
        result = await client.query(fullRandom(schema));
      }

      if (!result.rows || result.rows.length === 0) {
        console.warn('No random quotes found in the database');
        return [];
      }

      // Transform the result to match the expected format
      return result.rows.map(row => ({
        video_id: row.video_id,
        title: row.title,
        upload_date: row.upload_date,
        channel_source: row.channel_source,
        quotes: [{
          text: row.text,
          line_number: row.line_number,
          timestamp_start: row.timestamp_start,
          title: row.title,
          upload_date: row.upload_date,
          channel_source: row.channel_source
        }]
      }));
    } catch (error) {
      console.error("Error fetching random quotes:", error);
      throw new Error(`Failed to fetch random quotes: ${error.message}`);
    } finally {
      if (client) client.release();
    }
  },

  // Newest upload in the corpus. Used as an honest <lastmod> for the pages whose
  // content is "the current set of videos" (homepage, /videos hub).
  async getLatestUploadDate(tenant = null) {
    try {
      const pool = getPoolForTenant(tenant);
      const result = await pool.query('SELECT max(upload_date) AS latest FROM videos');
      return result.rows[0]?.latest || null;
    } catch (error) {
      console.error('Error fetching latest upload date:', error);
      return null;
    }
  },

  // Aggregate corpus stats for /stats, computed strictly from the normalized
  // `videos` table (~24k rows, ~15-20ms) so it never touches the multi-million
  // row `quotes` table. Works identically across all tenants and v1/v2 schemas.
  async getArchiveStats(tenant = null) {
    let client;
    try {
      const pool = getPoolForTenant(tenant);
      client = await pool.connect();

      const overviewRes = await client.query(`
        SELECT
          count(*)::int AS total_videos,
          coalesce(sum(quote_count), 0)::bigint AS total_quotes,
          count(DISTINCT btrim(game_name)) FILTER (
            WHERE game_name IS NOT NULL AND btrim(game_name) <> ''
          )::int AS unique_games,
          coalesce(sum(duration_seconds), 0)::double precision AS total_duration_seconds,
          min(upload_date) AS oldest_upload,
          max(upload_date) AS latest_upload
        FROM videos
      `);

      const channelsRes = await client.query(`
        SELECT
          channel_source AS name,
          count(*)::int AS videos,
          coalesce(sum(quote_count), 0)::bigint AS quotes,
          coalesce(sum(duration_seconds), 0)::double precision AS duration_seconds
        FROM videos
        GROUP BY channel_source
        ORDER BY videos DESC, channel_source ASC
      `);

      // Yap-o-Meter: quotes per minute on videos >= 10 min with >= 20 quotes.
      // Bounding extremes to [0.25x, 2.0x] of the corpus median automatically
      // excludes isolated batches transcribed with a different chunking density
      // (e.g. Parakeet segments mixed into a Whisper corpus) while adapting to
      // whichever transcription model dominates the database.
      const yapRes = await client.query(`
        WITH eligible AS (
          SELECT
            video_id,
            title,
            channel_source,
            upload_date,
            duration_seconds::double precision AS duration_seconds,
            quote_count::int AS quote_count,
            (quote_count::double precision / (duration_seconds::double precision / 60.0)) AS qpm
          FROM videos
          WHERE duration_seconds >= 600
            AND quote_count >= 20
        ),
        bounds AS (
          SELECT
            percentile_cont(0.5) WITHIN GROUP (ORDER BY qpm) AS median_qpm,
            sum(quote_count)::double precision / nullif(sum(duration_seconds) / 60.0, 0) AS average_qpm,
            count(*)::int AS sample_size
          FROM eligible
        ),
        yappiest AS (
          SELECT e.video_id, e.title, e.channel_source, e.upload_date,
                 e.duration_seconds, e.quote_count, e.qpm
          FROM eligible e, bounds b
          WHERE b.median_qpm IS NOT NULL
            AND e.qpm <= b.median_qpm * 2.0
          ORDER BY e.qpm DESC, e.quote_count DESC
          LIMIT 1
        ),
        quietest AS (
          SELECT e.video_id, e.title, e.channel_source, e.upload_date,
                 e.duration_seconds, e.quote_count, e.qpm
          FROM eligible e, bounds b
          WHERE b.median_qpm IS NOT NULL
            AND e.qpm >= b.median_qpm * 0.25
          ORDER BY e.qpm ASC, e.duration_seconds DESC
          LIMIT 1
        )
        SELECT
          b.average_qpm,
          b.median_qpm,
          b.sample_size,
          (SELECT row_to_json(y) FROM yappiest y) AS yappiest,
          (SELECT row_to_json(q) FROM quietest q) AS quietest
        FROM bounds b
      `);

      const ov = overviewRes.rows[0] || {};
      const yap = yapRes.rows[0] || {};
      const formatVideo = (row) => {
        if (!row) return null;
        return {
          videoId: row.video_id,
          title: row.title,
          channel: row.channel_source,
          uploadDate: toDateOnly(row.upload_date),
          durationSeconds: Math.round(Number(row.duration_seconds) || 0),
          quoteCount: Number(row.quote_count) || 0,
          quotesPerMinute: Math.round((Number(row.qpm) || 0) * 100) / 100,
        };
      };

      return {
        totalVideos: Number(ov.total_videos) || 0,
        totalQuotes: Number(ov.total_quotes) || 0,
        uniqueGames: Number(ov.unique_games) || 0,
        totalDurationSeconds: Math.round(Number(ov.total_duration_seconds) || 0),
        oldestUpload: toDateOnly(ov.oldest_upload),
        latestUpload: toDateOnly(ov.latest_upload),
        channels: channelsRes.rows.map((r) => ({
          name: r.name,
          videos: Number(r.videos) || 0,
          quotes: Number(r.quotes) || 0,
          durationSeconds: Math.round(Number(r.duration_seconds) || 0),
        })),
        yapometer: {
          averageQuotesPerMinute: yap.average_qpm != null
            ? Math.round(Number(yap.average_qpm) * 100) / 100
            : null,
          medianQuotesPerMinute: yap.median_qpm != null
            ? Math.round(Number(yap.median_qpm) * 100) / 100
            : null,
          sampleSize: Number(yap.sample_size) || 0,
          yappiest: formatVideo(yap.yappiest),
          quietest: formatVideo(yap.quietest),
        },
      };
    } catch (error) {
      console.error('Error fetching archive stats:', error);
      throw new Error(`Failed to fetch archive stats: ${error.message}`);
    } finally {
      if (client) client.release();
    }
  },

  // One video and every quote in it, for the server-rendered /video/:id page.
  // Reads video metadata from the normalized `videos` primary key and aggregates
  // quote lines from `quotes` in line_number order.
  async getVideo(videoId, tenant = null) {
    if (!videoId || typeof videoId !== 'string') return null;

    const buildVideoQuery = (schema) => `
      SELECT v.video_id,
             v.title,
             v.channel_source,
             v.upload_date,
             v.game_name,
             count(q.id) AS total_quotes,
             COALESCE(max(v.duration_seconds), max(${schema.tsEndSecsCol})) AS duration_seconds,
             json_agg(json_build_object(
               'text', q.text,
               'line_number', q.line_number,
               'timestamp_start', ${schema.tsStartCol},
               'timestamp_start_seconds', ${schema.tsStartSecsCol}
             ) ORDER BY ${schema.lineOrderExpr}) AS quotes
      FROM videos v
      JOIN quotes q ON q.video_id = v.video_id
      WHERE v.video_id = $1
      GROUP BY v.video_id, v.title, v.channel_source, v.upload_date, v.game_name`;

    let client;
    try {
      const pool = getPoolForTenant(tenant);
      client = await pool.connect();
      let schema = getQuotesSchemaForPool(pool);
      let result;
      try {
        result = await client.query(buildVideoQuery(schema), [videoId]);
      } catch (err) {
        if (err.code === '42703') {
          schema = flipQuotesSchemaForPool(pool);
          result = await client.query(buildVideoQuery(schema), [videoId]);
        } else {
          throw err;
        }
      }

      if (!result.rows.length) return null;
      const row = result.rows[0];
      return { ...row, total_quotes: parseInt(row.total_quotes, 10) };
    } catch (error) {
      console.error('Error fetching video:', error);
      throw new Error(`Failed to fetch video: ${error.message}`);
    } finally {
      if (client) client.release();
    }
  },

  // Video ids eligible for their own page, newest first.
  //
  // Queries the normalized `videos` table directly using `v.quote_count` and
  // `idx_videos_upload_date` (`videos(upload_date DESC, video_id)`). Instead of
  // aggregating 13.8M rows (407,286 buffers / ~3.2 GB) of `quotes`, this scans
  // `videos` (~23.6k rows, 18–550 buffers) in ~15–56ms.
  async listVideosForIndex({ minQuotes = 20, since = null, limit = 0, timeoutMs = 0 } = {}, tenant = null) {
    let client;
    let inTxn = false;
    try {
      const pool = getPoolForTenant(tenant);
      client = await pool.connect();
      if (timeoutMs > 0) {
        // SET LOCAL only lasts until COMMIT/ROLLBACK, so the pooled connection
        // goes back with its normal timeout.
        await client.query('BEGIN');
        inTxn = true;
        await client.query(`SET LOCAL statement_timeout = ${parseInt(timeoutMs, 10)}`);
      }
      const result = await client.query(
        `SELECT v.video_id,
                v.title,
                v.game_name,
                v.upload_date,
                v.quote_count,
                v.duration_seconds
         FROM videos v
         WHERE v.quote_count >= $1
           AND ($2::date IS NULL OR v.upload_date >= $2::date)
         ORDER BY v.upload_date DESC, v.video_id
         ${limit > 0 ? 'LIMIT ' + parseInt(limit, 10) : ''}`,
        [minQuotes, since]
      );
      if (inTxn) {
        await client.query('COMMIT');
        inTxn = false;
      }
      return result.rows.map((r) => ({
        videoId: r.video_id,
        title: r.title,
        gameName: r.game_name,
        uploadDate: r.upload_date,
        quoteCount: parseInt(r.quote_count, 10),
        durationSeconds: r.duration_seconds != null ? Math.round(Number(r.duration_seconds)) : null,
      }));
    } catch (error) {
      // Deliberately NOT swallowed into an empty array. This list decides which
      // video pages are indexable, so "the query failed" and "there are no
      // videos" must never look the same to the caller: returning [] once put
      // noindex on every video page for six hours.
      console.error('Error listing videos for index:', error);
      if (inTxn) await client.query('ROLLBACK').catch(() => {});
      throw new Error(`Database error occurred: ${error.message}`);
    } finally {
      if (client) client.release();
    }
  }
};

export default quoteModel;
