import 'dotenv/config';
import express from 'express';
import morgan from 'morgan';
import cors from 'cors';
import quoteModel, { CACHE_STATUS_SYMBOL } from './models/postgres.js';
import { logServerEvent, logClientEvent, getRemovedTopicTerms, getCommunityHighlights } from './models/analytics.js';
import axios from 'axios';
import crypto from 'crypto';
import fs from 'fs';
import querystring from 'node:querystring';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { rateLimit } from 'express-rate-limit';
import slowDown from 'express-slow-down';
import path from 'path';
import { fileURLToPath } from 'url';
import { configuredTenant, detectTenant, getTenantDatabaseUrl, publicTenant } from './tenants/tenant-manager.js';
import { renderTopicHtml } from './utils/renderTopicHtml.js';
import { renderRemovedTopicHtml } from './utils/renderGoneHtml.js';
import { renderVideoHtml } from './utils/renderVideoHtml.js';
import { renderVideosHubHtml } from './utils/renderVideosHubHtml.js';
import { isIndexableTopic, topicCacheDir, TOPIC_MIN_QUOTES } from './utils/topicPages.js';
import { isAllowlistedTopic, allowlistedTopics } from './utils/topicAllowlist.js';
import { normalizeTopicTerm, topicPath } from './utils/topicUrl.js';
import { buildUrlset, buildVideoUrlset, buildSitemapIndex, chunk } from './utils/sitemap.js';
import { renderLlmsTxt } from './utils/renderHomeFallback.js';
import { getSpaMetadata } from './utils/spaMetadata.js';
import { renderSpaHtml } from './utils/renderSpaHtml.js';
import { renderRobots, tenantPage } from './utils/tenantPage.js';
import { buildVideoIndex, relatedVideos, archiveLinksFor, monthPath, gamePath } from './utils/videoIndex.js';
import { renderVideoMonthHtml, renderVideoGameHtml, renderVideoGamesHtml } from './utils/renderVideoArchiveHtml.js';

const pinnedTenant = configuredTenant();
const defaultTenant = pinnedTenant || detectTenant('localhost');
if (!getTenantDatabaseUrl(defaultTenant)) {
  throw new Error(`Missing quote database for ${defaultTenant.id} (${defaultTenant.database.envVar})`);
}

const app = express();
app.set('trust proxy', 1); // We're behind Coolify's reverse proxy

// Express 5 re-parses req.query on every property access, so mutating the
// returned object downstream is a no-op. Flatten repeated params here in the
// parser itself (?search=a&search=b -> 'a') — the only place that sticks —
// so handlers never see arrays where they expect strings.
app.set('query parser', (str) => {
  const parsed = querystring.parse(str);
  for (const key of Object.keys(parsed)) {
    if (Array.isArray(parsed[key])) parsed[key] = parsed[key][0];
  }
  return parsed;
});
const PORT = Number(process.env.PORT || pinnedTenant?.port) || 8080;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distDir = path.resolve(__dirname, 'dist');

// A port is shared by all sites. Use the same selection for HTML and API calls.
app.use((req, res, next) => {
  req.tenant = pinnedTenant || detectTenant(req.get('host'));
  // Consolidate www.<primary> onto the canonical apex hostname so search
  // engines (especially Bing) don't split index/equity across both hosts.
  const primaryHost = req.tenant?.hostnames?.[0]?.toLowerCase();
  const reqHost = (req.get('host') || '').split(':')[0].toLowerCase();
  if (primaryHost && reqHost === `www.${primaryHost}` && !req.path.startsWith('/api')) {
    return res.redirect(301, `https://${primaryHost}${req.originalUrl}`);
  }
  next();
});

// ======= OPTIMIZED CONNECTION HANDLING =======
// Configure connection and security in a single middleware to prevent conflicts
app.use((req, res, next) => {
  // Set connection and security headers in one place
  res.set({
    // Connection optimization (matches server.keepAliveTimeout below)
    'Connection': 'keep-alive',
    'Keep-Alive': 'timeout=120',
    
    // Security headers
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'X-XSS-Protection': '1; mode=block',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'geolocation=(), microphone=(), camera=()'
  });
  
  // Only add HSTS in production environments
  if (process.env.NODE_ENV === 'production') {
    res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  
  // Cache headers: long cache for hashed assets, no cache for HTML
  if (req.path.startsWith('/assets/')) {
    // Hashed filenames in /assets/ can be cached aggressively (1 year)
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
  } else if (req.path === '/' || req.path.endsWith('.html')) {
    // Never REUSE index.html without revalidating — it references hashed
    // assets, and stale HTML after a redeploy causes MIME type errors.
    // no-cache already guarantees that. Deliberately not no-store: that also
    // forbids storing the response, which disables the back/forward cache for
    // the whole site, and revalidation is what keeps the HTML fresh anyway.
    res.set('Cache-Control', 'no-cache, must-revalidate');
  } else if (/\.(png|jpe?g|gif|svg|webp|ico)$/i.test(req.path)) {
    // Tenant branding/logo folders are unhashed public assets (not under
    // /assets/): cache briefly but always revalidate so a branding change
    // (e.g. a new logo upload) propagates within an hour. NOT immutable —
    // these files are not content-hashed, unlike /assets/*.
    res.set('Cache-Control', 'public, max-age=3600, must-revalidate');
  }
  
  next();
});

// ======= RATE LIMITING =======
// Mounted at '/api', so req.path inside the limiter is relative to the mount
// point ('/' here IS the search endpoint). No skip conditions: the old ones
// were written for global mounting and silently exempted the search endpoint
// (req.path === '/') — the heaviest endpoint ran with no limit at all.
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 300, // per IP per window
  standardHeaders: true,
  legacyHeaders: false,
  // Sent as the JSON body of 429 responses; the frontend shows its own
  // rate-limit message, this is for anyone hitting the API directly.
  message: {
    error: 'Too many requests',
    message: "You've hit the per-minute request limit. Wait a few seconds and try again."
  }
});

// Slow down bursts to the flag endpoint (feeds a Discord webhook).
const speedLimiter = slowDown({
  windowMs: 5 * 60 * 1000, // 5 minutes
  delayAfter: 50,
  delayMs: (hits) => Math.min(500, hits * 50) // Cap delay at 500ms
});

app.use('/api', apiLimiter);
app.use('/api/flag', speedLimiter);

// ======= OPTIMIZED CORS =======
const corsOptions = {
  origin: '*',
  methods: ['GET', 'POST'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Cache-Control', 'If-None-Match', 'X-NLQ-Opt-Out', 'X-NLQ-Session'],
  maxAge: 86400 // 24 hours in seconds
};

app.use(cors(corsOptions));
app.use(express.json({ limit: '250kb' })); // Limit payload size

// ======= REDUCED LOGGING =======
// Only log essential information to reduce overhead
morgan.token('method-path', (req) => `${req.method} ${req.path}`);
morgan.token('response-info', (req, res) => `${res.statusCode} - ${res.getHeader('content-length') || 0}b`);
app.use(morgan(':method-path :response-info :response-time ms', {
  skip: (req) => req.path.startsWith('/assets/')
}));

// ======= DYNAMIC SITEMAP =======
// /sitemap.xml is a sitemap index; the actual URLs live in chunked children.
// See utils/sitemap.js for why there is no <priority> and why <lastmod> is
// omitted rather than invented.
const SITEMAP_CACHE_MS = 6 * 60 * 60 * 1000;

// Which videos get index,follow, a sitemap entry and a place in the /videos
// hub. Every other video page still renders for humans but is noindex.
//
// History: this started as a cautious rollout (uploads since 2026-05-01, ~317
// pages) to be widened "once Search Console showed impressions". It never
// could: those pages had almost no internal links, and 317 pages is too small
// a surface for long-tail transcript queries to find. Each page is the unique
// transcript of a real video, not a query page like the pruned /topic/ ones,
// so the default is now every video with at least VIDEO_MIN_QUOTES lines.
// VIDEO_INDEX_SINCE (YYYY-MM-DD) can still narrow it if ever needed.
const VIDEO_MIN_QUOTES = 20;   // 23,308 of 23,595 videos clear this
const VIDEO_INDEX_SINCE = process.env.VIDEO_INDEX_SINCE || null;
const VIDEO_INDEX_MAX = parseInt(process.env.VIDEO_INDEX_MAX || '50000', 10); // safety valve
const VIDEOS_PER_HUB_PAGE = 50;
const HOME_LATEST_VIDEOS = 12; // newest uploads linked from the home page fallback
const VIDEO_INDEX_REFRESH_MS = 6 * 60 * 60 * 1000;
// The full list aggregates the whole quotes table. It runs in the background,
// never on a request, so it gets far longer than the pool's 10s timeout —
// hitting that timeout is what once emptied the list and noindexed every page.
const VIDEO_INDEX_QUERY_TIMEOUT_MS = 180 * 1000;
// How long a request waits for the very first load before treating the batch
// as unknown (callers fail open / answer 503 in that state).
const VIDEO_INDEX_FIRST_WAIT_MS = 8000;

const videoIndexCache = new Map();   // tenantId -> { at, value }
const videoIndexLoading = new Map(); // tenantId -> in-flight load promise

function refreshVideoIndex(tenant) {
  const tenantId = tenant?.id || 'default';
  if (videoIndexLoading.has(tenantId)) return videoIndexLoading.get(tenantId);

  const load = quoteModel.listVideosForIndex(
    { minQuotes: VIDEO_MIN_QUOTES, since: VIDEO_INDEX_SINCE, limit: VIDEO_INDEX_MAX, timeoutMs: VIDEO_INDEX_QUERY_TIMEOUT_MS },
    tenant
  )
    .then((list) => {
      videoIndexCache.set(tenantId, { at: Date.now(), value: buildVideoIndex(list) });
      console.log(`[video-index] ${list.length} indexable videos loaded for ${tenantId}`);
    })
    // A failure is never cached: the last good list stays in place, and the
    // next request after the TTL tries again.
    .catch((e) => console.error(`[video-index] load failed for ${tenantId}:`, e.message))
    .finally(() => videoIndexLoading.delete(tenantId));

  videoIndexLoading.set(tenantId, load);
  return load;
}

// Returns { list, ids, position, byGame }, or null when the batch can't be
// determined yet. Callers must treat null as "unknown", never as "empty": this
// list gates the robots meta on every video page.
//
// Stale-while-revalidate: once a list exists it is always answered from memory
// and refreshed in the background, so no request ever waits on the query
// except the very first one after a start.
async function getIndexableVideos(tenant) {
  const tenantId = tenant?.id || 'default';
  const cached = videoIndexCache.get(tenantId);
  if (cached && Date.now() - cached.at < VIDEO_INDEX_REFRESH_MS) return cached.value;

  const load = refreshVideoIndex(tenant);
  if (cached) return cached.value;

  await Promise.race([load, new Promise((r) => setTimeout(r, VIDEO_INDEX_FIRST_WAIT_MS).unref())]);
  return videoIndexCache.get(tenantId)?.value ?? null;
}

// Newest upload in the corpus — an honest lastmod for the homepage and hub,
// since what changes about those pages is the underlying set of videos.
const corpusDateCache = new Map();
async function getCorpusLastModified(tenant) {
  const tenantId = tenant?.id || 'default';
  const cached = corpusDateCache.get(tenantId);
  if (cached && Date.now() - cached.at < SITEMAP_CACHE_MS) return cached.value;
  const value = await quoteModel.getLatestUploadDate(tenant);
  corpusDateCache.set(tenantId, { at: Date.now(), value });
  return value;
}

function sitemapBase(req) {
  return `https://${req.tenant.hostnames[0]}`;
}

function sendXml(res, xml) {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.send(xml);
}

// Sitemap index. Only lists children that actually have URLs, so an empty topic
// allowlist doesn't advertise an empty sitemap.
//
// /sitemap-removed.xml is deliberately NOT listed here: it exists to speed up
// de-indexing of the pruned topic pages, and listing 410s alongside live URLs
// would fill the Search Console sitemap report with errors. Submit it by hand,
// then delete it once the old pages have dropped out.
app.get('/sitemap.xml', async (req, res) => {
  const base = sitemapBase(req);
  const children = [];

  try {
    const corpusDate = await getCorpusLastModified(req.tenant);
    children.push({ loc: `${base}/sitemap-core.xml`, lastmod: corpusDate });

    if (allowlistedTopics().filter(isIndexableTopic).length > 0) {
      children.push({ loc: `${base}/sitemap-topics.xml` });
    }

    // If the batch is unknown, list no video chunks rather than guessing at a
    // count — the child sitemaps answer 503 in that state anyway.
    const batch = await getIndexableVideos(req.tenant);
    if (batch) {
      chunk(batch.list).forEach((_, i) => {
        children.push({ loc: `${base}/sitemap-videos-${i + 1}.xml`, lastmod: corpusDate });
      });
    }
  } catch (e) {
    console.error('Error building sitemap index:', e.message);
  }

  sendXml(res, buildSitemapIndex(children));
});

app.get('/sitemap-core.xml', async (req, res) => {
  const base = sitemapBase(req);
  let corpusDate = null;
  try {
    corpusDate = await getCorpusLastModified(req.tenant);
  } catch (e) {
    console.error('Error reading corpus date:', e.message);
  }

  // The month and game archives. Their lastmod is the newest upload they list,
  // which is exactly when the page last gained a row. Skipped (not emptied)
  // while the batch is unknown.
  const archives = [];
  try {
    const batch = await getIndexableVideos(req.tenant);
    if (batch) {
      if (batch.games.size) archives.push({ loc: `${base}/videos/games`, lastmod: corpusDate });
      for (const [ym, indices] of batch.months) {
        archives.push({ loc: `${base}${monthPath(ym)}`, lastmod: batch.list[indices[0]].uploadDate });
      }
      for (const game of batch.games.values()) {
        archives.push({ loc: `${base}${gamePath(game.slug)}`, lastmod: batch.list[game.indices[0]].uploadDate });
      }
    }
  } catch (e) {
    console.error('Error listing archive pages for sitemap:', e.message);
  }

  // /privacy and /changelog carry no lastmod — we genuinely don't track when
  // they last changed, and a made-up date is worse than none.
  sendXml(res, buildUrlset([
    { loc: `${base}/`, lastmod: corpusDate },
    { loc: `${base}/videos`, lastmod: corpusDate },
    { loc: `${base}/stats`, lastmod: corpusDate },
    { loc: `${base}/changelog` },
    { loc: `${base}/privacy` },
    ...archives,
  ]));
});

app.get('/sitemap-topics.xml', async (req, res) => {
  const base = sitemapBase(req);
  // No lastmod: a topic page's content changes when matching quotes are added,
  // which we would have to run a query per term to know.
  sendXml(res, buildUrlset(
    allowlistedTopics().filter(isIndexableTopic).map((term) => ({ loc: `${base}${topicPath(term)}` }))
  ));
});

// RegExp route rather than '/sitemap-videos-:n.xml' so the chunk number can't be
// confused with the file extension.
app.get(/^\/sitemap-videos-(\d+)\.xml$/, async (req, res) => {
  const base = sitemapBase(req);
  const index = parseInt(req.params[0], 10) - 1;

  try {
    const batch = await getIndexableVideos(req.tenant);
    // An empty urlset reads as "these pages are gone". A 503 reads as "ask me
    // again later", which is what we actually mean.
    if (!batch) return res.status(503).set('Retry-After', '600').type('xml').send('');

    const chunks = chunk(batch.list);
    if (index < 0 || index >= chunks.length) {
      return res.status(404).type('xml').send('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>\n');
    }
    // lastmod is the video's upload date: the transcript is fixed once ingested,
    // so this is the real "last changed" for the page. Include <video:video>
    // tags so Google Search Console discovers videos from the sitemap.
    const creator = req.tenant?.name || '';
    sendXml(res, buildVideoUrlset(chunks[index].map((v) => {
      const safeId = encodeURIComponent(v.videoId);
      const title = v.title || 'Untitled video';
      const lines = Number(v.quoteCount || 0).toLocaleString('en-US');
      const description = `Full searchable transcript of ${creator ? `${creator}'s ` : ''}"${title}"`
        + (v.gameName ? ` (${v.gameName})` : '')
        + ` — ${lines} timestamped quotes.`;
      return {
        loc: `${base}/video/${safeId}`,
        lastmod: v.uploadDate,
        video: {
          thumbnailLoc: `https://i.ytimg.com/vi/${safeId}/hqdefault.jpg`,
          title,
          description,
          playerLoc: `https://www.youtube.com/embed/${safeId}`,
          duration: v.durationSeconds,
          publicationDate: v.uploadDate,
        },
      };
    })));
  } catch (e) {
    console.error('Error building video sitemap:', e.message);
    sendXml(res, buildUrlset([]));
  }
});

// Best-effort list of the retired /topic/ URLs, to get them recrawled (and so
// dropped) faster than Google would revisit them on its own. Sourced from search
// analytics, which only goes back to 2026-07-07 — the older pages predate it, so
// this is a partial list. The Search Console prefix removal is the complete and
// immediate lever; this just accelerates the permanent 410-driven drop.
app.get('/sitemap-removed.xml', async (req, res) => {
  const base = sitemapBase(req);
  try {
    const terms = await getRemovedTopicTerms(req.tenant, { limit: 45000 });
    sendXml(res, buildUrlset(
      terms
        .filter((t) => !isAllowlistedTopic(t))
        .map((t) => ({ loc: `${base}${topicPath(t)}` }))
    ));
  } catch (e) {
    console.error('Error building removal sitemap:', e.message);
    sendXml(res, buildUrlset([]));
  }
});

// Plain-Markdown summary of the site for language models (llmstxt.org).
app.get('/llms.txt', (req, res) => {
  res
    .set('Cache-Control', 'public, max-age=86400')
    .type('text/plain; charset=utf-8')
    .send(renderLlmsTxt(req.tenant, sitemapBase(req)));
});

// ======= STREAMLINED STATIC FILE SERVING =======
app.get('/index.html', (req, res) => res.redirect(301, '/' + req.url.slice(req.path.length)));

app.get('/robots.txt', (req, res) => res.type('text').send(renderRobots(req.tenant)));

// Never serve the build tenant's HTML or cached topic pages as raw assets.
const staticExtensions = /\.(js|css|map|png|jpe?g|gif|svg|webp|woff2?|ttf|eot|ico|json)$/i;
const serveAsset = express.static(distDir, { index: false, redirect: false });
app.use((req, res, next) => {
  if (!staticExtensions.test(req.path)) return next();
  return serveAsset(req, res, next);
});

// ======= SECURITY FILTER =======
// Block suspicious requests without heavy processing
app.use((req, res, next) => {
  const userAgent = req.get('User-Agent') || '';
  const requestPath = req.path || '';
  
  // Video pages are exempt from the path patterns: a YouTube id is 11 chars of
  // [A-Za-z0-9_-], so some contain "wp-" by chance (/video/J0vgWp-vrrU,
  // /video/rTsStISwP-I) and were answering 403 to visitors and crawlers alike.
  // The /video/ route validates the id itself before touching the database.
  const isVideoPage = /^\/video\/[A-Za-z0-9_-]{11}\/?$/.test(requestPath);

  // Simplified pattern matching for better performance. The admin check is
  // anchored to the path START so legit content paths (e.g. a topic page for
  // "administrator") aren't 403'd by a substring match. Scanner names are
  // matched as whole words: bare /nmap/ also matches every "sitemap" fetcher,
  // and bare /zap/ matches unrelated agents.
  if (
    /\b(sqlmap|nikto|nmap|acunetix|burpsuite|zap)\b/i.test(userAgent) ||
    (!isVideoPage && /wp-|xmlrpc|\.php|\.asp/i.test(requestPath)) ||
    /^\/admin/i.test(requestPath)
  ) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  // (HTTP parameter pollution is handled by the custom query parser above —
  // mutating req.query here does nothing on Express 5.)

  next();
});

// In-memory set to prevent concurrent duplicate on-demand topic generation
const topicGenerating = new Set();

// Cache for game titles per tenant
const cachedGameLists = new Map();

// Load game titles into cache on startup (per tenant)
async function loadGameTitles(tenant) {
    try {
        const result = await quoteModel.getGameList(tenant);
        cachedGameLists.set(tenant.id, result);
        console.log(`Loaded ${result.length} game titles into cache for tenant ${tenant.id}`);
    } catch (error) {
        console.error(`Error loading game titles into cache for tenant ${tenant.id}:`, error);
        // Keep a previously loaded list if we have one; only seed [] when empty
        if (!cachedGameLists.has(tenant.id)) {
            cachedGameLists.set(tenant.id, []);
        }
    }
}

// Load game titles for default tenant immediately
if (defaultTenant.gameFilter?.enabled !== false) loadGameTitles(defaultTenant);

// Warm the indexable-video list in the background so the first sitemap or
// video-page request after a deploy doesn't wait on it.
refreshVideoIndex(defaultTenant);

app.get('/api/tenant', (req, res) => {
  res.set('Cache-Control', 'no-cache, must-revalidate').json(publicTenant(req.tenant));
});

app.get('/api/health', async (req, res) => {
  try {
    const tenant = req.tenant;
    const health = await quoteModel.checkHealth(tenant);
    res
      .status(health.healthy ? 200 : 503)
      .set({
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      .json(health);
  } catch (error) {
    res.status(503).set('Cache-Control', 'no-store').json({
      healthy: false,
      error: error.message,
    });
  }
});

const gzipAsync = promisify(zlib.gzip);
const GZIP_MIN_BYTES = 1024;
const GZIP_SYNC_THRESHOLD = 32 * 1024;

// Send JSON with fast level-4 gzip compression when the client accepts it.
// Small payloads (<32KB) compress synchronously (~0.15ms, avoiding threadpool
// hop); larger payloads (e.g., browse-by-game) compress asynchronously off the
// event loop.
async function sendJson(req, res, payload) {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  const acceptsGzip = /\bgzip\b/i.test(req.get('accept-encoding') || '');
  if (acceptsGzip && buf.length >= GZIP_MIN_BYTES) {
    const compressed = buf.length < GZIP_SYNC_THRESHOLD
      ? zlib.gzipSync(buf, { level: 4 })
      : await gzipAsync(buf, { level: 4 });
    res.set({
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Vary': 'Accept-Encoding',
      'Content-Length': String(compressed.length),
    });
    return res.end(compressed);
  }
  res.set({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buf.length),
  });
  return res.end(buf);
}

app.get('/api', async (req, res) => {
    const searchTerm = req.query.search || '';
    const selectedValue = req.query.channel || 'all';
    const year = req.query.year || '';
    const sortOrder = req.query.sort || 'default';
    const page = parseInt(req.query.page) || 1;
    const exactPhrase = req.query.strict === 'true';
    const isPrefetch = req.query.prefetch === '1';
    let gameName = req.query.game || 'all';

    if (req.query.gameName) {
        try {
            // Decode and basic sanitization
            const decodedGame = decodeURIComponent(req.query.gameName)
                .replace(/['";]/g, '') // Remove quotes and semicolons
                .replace(/\+/g, ' ')
                .trim();
            
            if (decodedGame && decodedGame !== 'all') {
                // For additional security, you could validate against your known game list
                gameName = decodedGame;
            }
        } catch (e) {
            console.error("Error decoding game name:", e);
            gameName = "all";
        }
    }
    
    try {
        const startTime = Date.now();
        const result = await quoteModel.search({
            searchTerm,
            gameName,
            selectedValue,
            year,
            sortOrder,
            page,
            exactPhrase,
            tenant: req.tenant
        });
        const totalTime = Date.now() - startTime;

        const trimmedSearch = searchTerm.trim();
        if (!isPrefetch && (trimmedSearch.length >= 3 || gameName !== 'all')) {
            const searchMode = trimmedSearch.length >= 3
                ? ((exactPhrase || /^".+"$/.test(trimmedSearch)) ? 'strict' : 'keyword')
                : 'browse';
            logServerEvent(req, {
                event_type: 'search',
                path: '/search',
                search_term: trimmedSearch.length >= 3 ? trimmedSearch.toLowerCase() : null,
                search_mode: searchMode,
                game: gameName !== 'all' ? gameName : null,
                channel: selectedValue !== 'all' ? selectedValue : null,
                year: year || null,
                sort_order: sortOrder !== 'default' ? sortOrder : null,
                page,
                result_videos: result.total,
                result_quotes: result.totalQuotes,
                response_time_ms: totalTime
            });
        }

        // Set security and timing headers (no CSP needed for API responses)
        res.set({
            'X-Response-Time': `${totalTime}ms`,
            'X-Cache': result[CACHE_STATUS_SYMBOL] || 'BYPASS',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
        });

        await sendJson(req, res, {
            data: result.data,
            total: result.total,
            totalQuotes: result.totalQuotes,
            queryTime: result.queryTime,
            totalTime: totalTime
        });
    } catch (error) {
        console.error(`[Search] Failed for ${req.tenant.id}:`, error.message);
        // A cancelled statement (statement_timeout) is worth distinguishing:
        // the user can fix it by narrowing the search, so tell them that.
        const timedOut = /timed out/i.test(error.message || '');
        res.status(timedOut ? 504 : 500).json({
            error: timedOut ? 'Search timed out' : 'Search failed',
            message: timedOut
                ? 'The search took too long and was cancelled — try a more specific phrase or add a filter.'
                : 'The server hit an unexpected error while searching. Please try again in a moment.'
        });
    }
});


// Quote flags and site feedback
app.post('/api/flag', async (req, res) => {
    try {
        // Validate and sanitize input
        const sanitizeInput = (input) => {
            if (!input) return "N/A";
            // Basic sanitization - remove potential script tags and other harmful content
            return input.toString()
                .replace(/<[^>]*>/g, '') // Remove HTML tags
                .replace(/['";`]/g, '') // Remove quotes and backticks
                .slice(0, 1000); // Limit length
        };
        
        // Extract and sanitize fields
        const quote = sanitizeInput(req.body.quote);
        const searchTerm = sanitizeInput(req.body.searchTerm);
        const parsedTs = req.body.timestamp !== undefined && req.body.timestamp !== null
            ? parseFloat(req.body.timestamp)
            : NaN;
        const timestamp = Number.isFinite(parsedTs) ? parsedTs : null;
        
        // Validate videoId format (YouTube IDs are 11 chars)
        const videoId = /^[a-zA-Z0-9_-]{11}$/.test(req.body.videoId) ?
                        req.body.videoId : "invalid";

        // line_number is stored as text/int in the DB; accept digits only
        const lineNumber = /^\d{1,10}$/.test(String(req.body.lineNumber ?? '')) ?
                           String(req.body.lineNumber) : null;
        
        const title = sanitizeInput(req.body.title);
        const channel = sanitizeInput(req.body.channel);
        const reason = sanitizeInput(req.body.reason);
        const email = req.body.email ? sanitizeInput(req.body.email) : null;
        
        // Check for spam or abuse patterns
        const hasSuspiciousContent = (input) => {
            const spamPatterns = [
                /\b(viagra|cialis|casino|porn|sex|xxx)\b/i,
                /\b(click here|free money|you won|lottery)\b/i,
                /(https?:\/\/|www\.)/i // Links are often spam
            ];
            
            return spamPatterns.some(pattern => pattern.test(input));
        };
        
        if (hasSuspiciousContent(reason) || hasSuspiciousContent(quote)) {
            return res.status(400).json({
                error: 'Potential spam detected',
                message: 'Your report was rejected by the spam filter — remove any links and try again.'
            });
        }
        
        // Create Discord webhook message
        const webhookMessage = {
            embeds: [{
                title: "🚩 Quote Flagged",
                color: 15158332, // Red color
                fields: [
                    {
                        name: "Search Term",
                        value: searchTerm,
                        inline: true
                    },
                    {
                        name: "Channel",
                        value: channel,
                        inline: true
                    },
                    {
                        name: "Video Title",
                        value: title,
                        inline: true
                    },
                    ...(videoId !== "invalid" ? [{
                        name: "Video ID",
                        value: `\`${videoId}\``,
                        inline: true
                    }] : []),
                    ...(videoId !== "invalid" && lineNumber ? [{
                        name: "Line",
                        value: `\`${lineNumber}\``,
                        inline: true
                    }] : []),
                    {
                        name: "Quote",
                        value: quote,
                        inline: false
                    },
                    {
                        name: "Timestamp",
                        value: timestamp !== null ? `[${timestamp}](https://www.youtube.com/watch?v=${videoId}&t=${Math.max(0, Math.floor(timestamp) - 1)})` : "N/A",
                        inline: true
                    },
                    {
                        name: "Feedback",
                        value: reason ? `\`\`\`${reason}\`\`\`` : "No feedback provided",
                        inline: false
                    },
                    // Copy-paste query to locate the flagged row; videoId and
                    // lineNumber are regex-validated above so interpolation is safe
                    ...(videoId !== "invalid" ? [{
                        name: "DB Query",
                        value: [
                            '```sql',
                            `SELECT * FROM quotes WHERE video_id = '${videoId}'${lineNumber ? ` AND line_number = '${lineNumber}'` : ''};`,
                            '```'
                        ].join('\n'),
                        inline: false
                    }] : []),
                    ...(email ? [{
                        name: "Email",
                        value: email,
                        inline: true
                    }] : [])
                ],
                timestamp: new Date().toISOString(),
                footer: {
                    text: "Quote Flagging System"
                }
            }]
        };

        // Send to Discord webhook
        const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
        if (!webhookUrl) {
            console.error('DISCORD_WEBHOOK_URL environment variable is not set');
            return res.status(500).json({
                error: 'Reporting not configured',
                message: 'Reporting is temporarily unavailable. Please try again later.'
            });
        }

        try {
            await axios.post(webhookUrl, webhookMessage);
        } catch (discordError) {
            // Log the detail server-side; don't leak webhook internals to clients.
            console.error('Error sending to Discord webhook:', discordError.message);
            return res.status(500).json({
                error: 'Failed to deliver report',
                message: 'Your report could not be delivered. Please try again in a moment.'
            });
        }
        
        // Set security headers
        res.set({
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store'
        });
        
        res.json({ success: true });
    } catch (error) {
        console.error('Error flagging quote:', error);
        res.status(500).json({
            error: 'Failed to flag quote',
            message: 'The server hit an unexpected error while sending your report. Please try again.'
        });
    }
});

app.get('/api/random', async (req, res) => {
    try {
        const startTime = Date.now();
        const result = await quoteModel.getRandom(req.tenant);
        const totalTime = Date.now() - startTime;
        logServerEvent(req, {
            event_type: 'random_quote',
            path: '/',
            result_quotes: Array.isArray(result) ? result.length : 0,
            response_time_ms: totalTime,
        });
        res.json({ quotes: result });
    } catch (error) {
        console.error('Error fetching random quotes:', error);
        res.status(500).json({
            error: 'Failed to fetch random quotes',
            message: 'The server could not pick random quotes right now. Please try again.'
        });
    }
});

app.get('/api/games', async (req, res) => {
    try {
        const tenant = req.tenant;
        let cachedGameList = cachedGameLists.get(tenant.id);

        // An empty list is a failed load (a healthy DB has games), so treat it
        // as a cache miss and retry — otherwise one bad query at startup would
        // serve an empty dropdown until the next restart.
        if (!cachedGameList || cachedGameList.length === 0) {
            await loadGameTitles(tenant);
            cachedGameList = cachedGameLists.get(tenant.id) || [];
        }

        // Only let clients cache a populated list; an empty one must be retried.
        // ETag hashes the content — a changed list of equal length must not 304.
        res.set(cachedGameList.length > 0
            ? {
                'Cache-Control': 'public, max-age=3600',
                'ETag': `"${crypto.createHash('sha1').update(JSON.stringify(cachedGameList)).digest('hex').slice(0, 16)}"`
              }
            : { 'Cache-Control': 'no-store' });

        res.json({ games: cachedGameList });
    } catch (error) {
        console.error('Error serving game titles:', error);
        res.status(500).json({
            error: 'Failed to fetch game titles',
            message: 'The server could not load the game list. The game filter may be empty — reload to retry.'
        });
    }
});

// Cached archive + community highlights for /stats. Stale-while-revalidate so
// only the first request after boot waits on Postgres; failures never overwrite
// a cached good snapshot.
const STATS_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const statsCache = new Map();
const statsLoading = new Map();

function refreshStatsCache(tenant) {
    const tenantId = tenant?.id || 'default';
    if (statsLoading.has(tenantId)) return statsLoading.get(tenantId);

    const load = (async () => {
        const [archive, community] = await Promise.all([
            quoteModel.getArchiveStats(tenant),
            getCommunityHighlights(tenant),
        ]);
        const payload = {
            ...archive,
            community,
            generatedAt: new Date().toISOString(),
        };
        const etag = `"${crypto.createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 16)}"`;
        const entry = { at: Date.now(), payload, etag };
        statsCache.set(tenantId, entry);
        return entry;
    })()
        .catch((err) => {
            console.error(`[stats] refresh failed for ${tenantId}:`, err.message);
            return null;
        })
        .finally(() => statsLoading.delete(tenantId));

    statsLoading.set(tenantId, load);
    return load;
}

app.get('/api/stats', async (req, res) => {
    try {
        const tenant = req.tenant;
        const tenantId = tenant?.id || 'default';
        let entry = statsCache.get(tenantId);

        if (entry && Date.now() - entry.at >= STATS_CACHE_TTL_MS) {
            // Serve the slightly stale snapshot immediately; refresh in background.
            refreshStatsCache(tenant);
        } else if (!entry) {
            entry = await refreshStatsCache(tenant);
        }

        if (!entry) {
            res.set('Cache-Control', 'no-store');
            return res.status(503).json({
                error: 'Failed to load archive statistics',
                message: 'The server could not load archive statistics right now. Please try again shortly.'
            });
        }

        res.set({
            'Cache-Control': 'public, max-age=1800, stale-while-revalidate=3600',
            'ETag': entry.etag,
        });
        return res.json(entry.payload);
    } catch (error) {
        console.error('Error serving stats:', error);
        res.set('Cache-Control', 'no-store');
        return res.status(500).json({
            error: 'Failed to load archive statistics',
            message: 'The server could not load archive statistics right now.'
        });
    }
});

// In-house analytics collector. Path is deliberately terse ("/api/ev") so
// generic ad-blocker filter rules (/track, /collect, /beacon, ...) don't match.
// Accepts sendBeacon/fetch JSON bodies; validation lives in models/analytics.js.
app.post('/api/ev', (req, res) => {
    try {
        logClientEvent(req, req.body); // fire-and-forget insert
        res.status(204).end();
    } catch (error) {
        console.error('Error accepting analytics event:', error);
        res.status(204).end(); // never surface analytics errors to the client
    }
});

// Topic quotes endpoint
app.get('/api/topic/:term', async (req, res) => {
  try {
    const { term } = req.params;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    
    if (!term || term.trim().length < 2) {
      return res.status(400).json({
        error: 'Invalid topic term',
        message: 'Topic terms must be at least 2 characters long.'
      });
    }
    
    const result = await quoteModel.search({
      searchTerm: term,
      gameName: 'all',
      selectedValue: 'all',
      year: '',
      sortOrder: 'default',
      page,
      limit,
      exactPhrase: false,
      tenant: req.tenant
    });
    
    const totalPages = Math.max(1, Math.ceil((result.total || 0) / limit));
    res.set('X-Cache', result[CACHE_STATUS_SYMBOL] || 'BYPASS');
    await sendJson(req, res, {
      data: result.data,
      total: result.total,
      totalPages,
      totalQuotes: result.totalQuotes,
      limit,
      page,
      searchTerm: term
    });
  } catch (error) {
    console.error('Error fetching topic quotes:', error);
    const timedOut = /timed out/i.test(error.message || '');
    res.status(timedOut ? 504 : 500).json({
      error: timedOut ? 'Topic lookup timed out' : 'Failed to fetch topic quotes',
      message: timedOut
        ? 'Loading this topic took too long and was cancelled. Please try again.'
        : 'The server hit an unexpected error while loading this topic. Please try again.'
    });
  }
});

// Strip trailing slash on /topic/ routes so /topic/cruise/ → /topic/cruise.
// Retired terms are left alone: the route below answers them 410 directly,
// and redirecting first would cost a crawler two requests to learn one fact.
app.use('/topic', (req, res, next) => {
  if (req.path !== '/' && req.path.endsWith('/')) {
    const raw = req.path.slice(1, -1);
    let term = null;
    try {
      term = normalizeTopicTerm(decodeURIComponent(raw));
    } catch {
      // Malformed escape: let the route (and Express) deal with it.
    }
    if (!isIndexableTopic(term)) return next();
    return res.redirect(301, '/topic/' + raw);
  }
  next();
});

// Serve pre-generated static topic pages if present; generate on demand otherwise.
//
// Two gates run before any of that, in order:
//   1. Non-canonical spellings 301 onto the normalized term, so case and
//      whitespace variants stop minting duplicate pages.
//   2. Anything not on the curated allowlist returns 410 Gone. This is the
//      prune: ~7,000 uncurated pages accumulated here because on-demand
//      generation let any visitor create a permanent indexable URL.
app.get('/topic/:term', async (req, res, next) => {
  const rawTerm = req.params.term;
  const term = normalizeTopicTerm(rawTerm);
  const site = tenantPage(req.tenant);

  // 410 rather than 404: it is the strongest "this is permanently gone" signal
  // and Google drops 410s from the index faster. The response body is still a
  // useful page for the humans arriving from stale search results.
  //
  // This runs BEFORE the spelling redirect below. It used to run after, so
  // /topic/Mushroom answered 301 -> /topic/mushroom -> 410: two crawls per dead
  // URL. Search Console's crawl stats showed 21% of all Googlebot requests
  // (9,080 in 90 days) were exactly that first hop, on top of the 63% spent
  // on the 410s themselves — crawl that the video pages were waiting for.
  //
  // Note for whoever revisits this: do NOT add these paths to robots.txt until
  // Search Console shows them dropped. Blocking crawl stops Google ever seeing
  // the 410, which freezes them in the index permanently.
  if (!isIndexableTopic(term)) {
    logServerEvent(req, { event_type: 'ssr_page_view', path: req.path, search_term: term, props: { kind: 'topic_gone' } });
    return res
      .status(410)
      .set('Cache-Control', 'public, max-age=86400')
      .type('html')
      .send(renderRemovedTopicHtml({ term, site }));
  }

  // One term, one URL — for the terms that still have a page.
  if (rawTerm !== term) {
    return res.redirect(301, topicPath(term));
  }

  const encoded = encodeURIComponent(term);
  const outDir = path.join(topicCacheDir(distDir, req.tenant), encoded);
  const staticPath = path.join(outDir, 'index.html');

  // These pages are plain HTML with no client JS, so a view is only visible
  // to analytics if it is logged here. Counted once the page is known to exist.
  const logTopicView = () => logServerEvent(req, {
    event_type: 'ssr_page_view', path: req.path, search_term: term, props: { kind: 'topic' },
  });

  // Serve existing file immediately
  try {
    if (fs.existsSync(staticPath)) {
      logTopicView();
      return res.sendFile('index.html', { root: outDir });
    }
  } catch (e) {
    console.error('Error checking static topic page:', e);
  }

  try {
    // If another request is already generating this page, wait briefly then re-check
    if (topicGenerating.has(staticPath)) {
      // Poll for up to 10s (100ms intervals) before falling through to SPA
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (fs.existsSync(staticPath)) {
          logTopicView();
          return res.sendFile('index.html', { root: outDir });
        }
        if (!topicGenerating.has(staticPath)) break;
      }
      // If still not ready, fall through to SPA
      return next();
    }

    topicGenerating.add(staticPath);
    try {
      const topicData = await quoteModel.search({
        searchTerm: term,
        gameName: 'all',
        selectedValue: 'all',
        year: '',
        sortOrder: 'newest',
        page: 1,
        limit: 10,
        exactPhrase: false,
        tenant: req.tenant,
      });

      if (!topicData?.totalQuotes || topicData.totalQuotes < TOPIC_MIN_QUOTES) {
        // Allowlisted but too thin to be worth indexing — treat it the same as
        // any other removed topic rather than serving a thin 200.
        return res
          .status(410)
          .set('Cache-Control', 'public, max-age=86400')
          .type('html')
          .send(renderRemovedTopicHtml({ term, site }));
      }

      const html = renderTopicHtml({
        term,
        totalQuotes: topicData.totalQuotes,
        videoGroups: topicData.data || [],
        site,
      });

      // Save to disk so subsequent requests are served as static files
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'index.html'), html, 'utf8');
      console.log(`[topic] Generated on demand: /topic/${encoded}`);

      logTopicView();
      res.send(html);
    } finally {
      topicGenerating.delete(staticPath);
    }
  } catch (e) {
    topicGenerating.delete(staticPath);
    console.error('Error generating on-demand topic page:', e);
    next();
  }
});

// ======= VIDEO ENTITY PAGES =======
// One page per real video: its metadata plus the full transcript, every line
// deep-linking to that moment on YouTube. These are entity pages rather than
// query pages — each video's transcript is disjoint from every other's, so
// unlike the old topic pages they can't cannibalise each other.
//
// Any video with enough lines renders for humans; only videos inside the current
// rollout batch are indexable.

async function renderVideosHub(req, res, next, page) {
  try {
    const batch = await getIndexableVideos(req.tenant);
    // Better a 503 than a hub advertising "0 most recent videos": the empty
    // page is the one thing Google should not cache, and Retry-After tells it
    // to come back rather than treating the emptiness as the new truth.
    if (!batch) return res.status(503).set('Retry-After', '600').type('html')
      .send('<!doctype html><meta charset="utf-8"><title>Temporarily unavailable</title>'
        + '<p>The video list is temporarily unavailable. Please try again shortly.</p>');

    const { list } = batch;
    const totalPages = Math.max(1, Math.ceil(list.length / VIDEOS_PER_HUB_PAGE));
    if (page > totalPages) return next();

    const start = (page - 1) * VIDEOS_PER_HUB_PAGE;
    const html = renderVideosHubHtml({
      videos: list.slice(start, start + VIDEOS_PER_HUB_PAGE),
      page,
      totalPages,
      totalVideos: list.length,
      site: tenantPage(req.tenant),
      months: [...batch.months].map(([ym, indices]) => ({ ym, count: indices.length })),
      gameCount: batch.games.size,
    });

    logServerEvent(req, { event_type: 'ssr_page_view', path: req.path, page, props: { kind: 'videos_hub' } });
    res.set('Cache-Control', 'public, max-age=3600').type('html').send(html);
  } catch (e) {
    console.error('Error rendering videos hub:', e);
    next();
  }
}

app.get('/videos', (req, res, next) => renderVideosHub(req, res, next, 1));

app.get('/videos/page/:n', (req, res, next) => {
  const raw = req.params.n;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1) return next();
  // Page 1 already lives at /videos; don't let a second URL serve it.
  if (n === 1) return res.redirect(301, '/videos');
  if (req.path !== '/videos/page/' + n) return res.redirect(301, '/videos/page/' + n);
  return renderVideosHub(req, res, next, n);
});

// ---- Archive pages: one per upload month, one per game ----
// The numbered hub above is one long chain, so most of the back catalogue sat
// dozens of clicks deep and stalled as "Discovered - currently not indexed".
// These put every video two clicks from /videos. Unknown months/games fall
// through to the 404 at the bottom.
function archiveUnavailable(res) {
  return res.status(503).set('Retry-After', '600').type('html')
    .send('<!doctype html><meta charset="utf-8"><title>Temporarily unavailable</title>'
      + '<p>The video list is temporarily unavailable. Please try again shortly.</p>');
}

function sendArchive(req, res, html, kind) {
  logServerEvent(req, { event_type: 'ssr_page_view', path: req.path, props: { kind } });
  res.set('Cache-Control', 'public, max-age=3600').type('html').send(html);
}

app.get('/videos/games', async (req, res, next) => {
  try {
    const batch = await getIndexableVideos(req.tenant);
    if (!batch) return archiveUnavailable(res);
    sendArchive(req, res, renderVideoGamesHtml({
      games: [...batch.games.values()].map((g) => ({ slug: g.slug, name: g.name, count: g.indices.length })),
      site: tenantPage(req.tenant),
    }), 'videos_games');
  } catch (e) {
    console.error('Error rendering games directory:', e);
    next();
  }
});

app.get('/videos/game/:slug', async (req, res, next) => {
  try {
    const batch = await getIndexableVideos(req.tenant);
    if (!batch) return archiveUnavailable(res);
    const game = batch.games.get(req.params.slug);
    if (!game) return next();
    sendArchive(req, res, renderVideoGameHtml({
      game,
      videos: game.indices.map((i) => batch.list[i]),
      site: tenantPage(req.tenant),
    }), 'videos_game');
  } catch (e) {
    console.error('Error rendering game archive:', e);
    next();
  }
});

app.get(/^\/videos\/(\d{4})\/(\d{2})$/, async (req, res, next) => {
  try {
    const batch = await getIndexableVideos(req.tenant);
    if (!batch) return archiveUnavailable(res);
    const ym = `${req.params[0]}-${req.params[1]}`;
    const indices = batch.months.get(ym);
    if (!indices) return next();
    const keys = [...batch.months.keys()]; // newest first
    const at = keys.indexOf(ym);
    sendArchive(req, res, renderVideoMonthHtml({
      ym,
      videos: indices.map((i) => batch.list[i]),
      newer: at > 0 ? keys[at - 1] : null,
      older: at < keys.length - 1 ? keys[at + 1] : null,
      site: tenantPage(req.tenant),
    }), 'videos_month');
  } catch (e) {
    console.error('Error rendering month archive:', e);
    next();
  }
});

app.get('/video/:videoId', async (req, res, next) => {
  const { videoId } = req.params;

  // YouTube ids are 11 chars of [A-Za-z0-9_-]. Reject anything else before it
  // reaches the database.
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return next();

  try {
    const video = await quoteModel.getVideo(videoId, req.tenant);

    if (!video) {
      return res
        .status(404)
        .type('html')
        .send(renderRemovedTopicHtml({
          term: '',
          site: tenantPage(req.tenant),
        }));
    }

    // Batch membership already implies the video cleared VIDEO_MIN_QUOTES.
    // Everything outside the batch still renders — it just isn't indexable yet.
    // If the batch is unknown, fail open: a page wrongly left indexable for a
    // few minutes costs nothing, while a wrongly emitted noindex gets the page
    // dropped from the index and takes weeks to win back.
    const batch = await getIndexableVideos(req.tenant);
    const indexable = batch ? batch.ids.has(video.video_id) : true;

    // ?t=<seconds> is a shared link to one line of the transcript. Anything
    // that isn't a plain number of seconds is ignored and the page renders
    // as usual.
    const sharedAt = typeof req.query.t === 'string' && /^\d{1,6}$/.test(req.query.t)
      ? parseInt(req.query.t, 10)
      : null;

    const html = renderVideoHtml({
      videoId: video.video_id,
      title: video.title,
      channel: video.channel_source,
      uploadDate: video.upload_date,
      gameName: video.game_name,
      totalQuotes: video.total_quotes,
      durationSeconds: video.duration_seconds,
      sharedAt,
      quotes: video.quotes || [],
      site: tenantPage(req.tenant),
      indexable,
      titleQualifier: batch?.titleQualifiers.get(video.video_id),
      related: relatedVideos(batch, video.video_id),
      archive: archiveLinksFor(batch, video.video_id),
    });

    logServerEvent(req, {
      event_type: 'ssr_page_view', path: req.path, video_id: video.video_id,
      // Set only for visits that arrive on a shared ?t= link, so the dashboard
      // can tell how many views sharing brings in.
      ...(sharedAt !== null ? { quote_timestamp: sharedAt } : {}),
      props: { kind: 'video', indexable },
    });
    res.set('Cache-Control', 'public, max-age=3600').type('html').send(html);
  } catch (e) {
    console.error('Error rendering video page:', e);
    return res.status(503).set('Retry-After', '600').type('html')
      .send('<!doctype html><meta charset="utf-8"><title>Temporarily unavailable</title>'
        + '<p>This video transcript is temporarily unavailable. Please try again shortly.</p>');
  }
});

// 404 handler for API routes (must come before SPA fallback)
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) {
    console.log(`[404] API route not found: ${req.method} ${req.path}`);
    return res.status(404).json({ error: 'API endpoint not found' });
  }
  next();
});

// Routes that were removed but are still sitting in Google's index. Without this
// they fall through to the SPA fallback and answer 200 with an empty shell —
// a soft 404, which Google keeps around far longer than an explicit 410.
const RETIRED_PATHS = new Set(['/nldle']);

app.use((req, res, next) => {
  const normalizedPath = req.path.replace(/\/+$/, '') || '/';
  if (!RETIRED_PATHS.has(normalizedPath)) return next();

  return res
    .status(410)
    .set('Cache-Control', 'public, max-age=86400')
    .type('html')
    .send(renderRemovedTopicHtml({
      term: '',
      site: tenantPage(req.tenant),
    }));
});

// Production assets are immutable for the life of the server. Keep the
// unmodified Vite template in memory, never another request's rendered page.
let productionTemplate;
async function getSpaTemplate() {
  if (productionTemplate) return productionTemplate;
  const html = await fs.promises.readFile(path.join(distDir, 'index.html'), 'utf8');
  if (process.env.NODE_ENV === 'production') productionTemplate = html;
  return html;
}

// SPA fallback for React Router with CSP header
// This must be LAST so it doesn't catch API routes
app.use(async (req, res) => {
  // Don't serve index.html for missing static assets (prevents MIME type errors)
  if (staticExtensions.test(req.path)) {
    return res.status(404).end();
  }
  const tenant = req.tenant;
  const metadata = getSpaMetadata(req.path, new URLSearchParams(req.query), tenant);
  res.status(metadata.status);
  // The topic handler falls back to the app while a curated page is unavailable.
  if (metadata.status === 503) res.set('Retry-After', '600');

  const tenantDomain = sitemapBase(req);
  const frameOrigins = new Set([
    'https://www.youtube.com',
    'https://youtube.com',
    'https://www.youtube-nocookie.com',
    'https://youtube-nocookie.com',
  ]);
  if (tenant?.metabase?.publicDashboardUrl) {
    frameOrigins.add(new URL(tenant.metabase.publicDashboardUrl).origin);
  }

  // CSP with explicit YouTube + tenant Metabase domains (wildcards might not work in Coolify)
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://www.youtube.com https://youtube.com https://www.youtube-nocookie.com https://youtube-nocookie.com https://www.googlevideo.com https://googlevideo.com https://www.googleapis.com https://apis.google.com; " +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "img-src 'self' " + tenantDomain + " https://www.youtube.com https://youtube.com https://www.youtube-nocookie.com https://youtube-nocookie.com https://i.ytimg.com https://img.youtube.com https://www.googlevideo.com https://googlevideo.com data: blob:; " +
    `frame-src 'self' ${[...frameOrigins].join(' ')}; ` +
    "connect-src 'self' https://www.youtube.com https://youtube.com https://www.youtube-nocookie.com https://youtube-nocookie.com https://www.googlevideo.com https://googlevideo.com; " +
    "media-src 'self' https://www.youtube.com https://youtube.com https://www.youtube-nocookie.com https://youtube-nocookie.com https://www.googlevideo.com https://googlevideo.com; " +
    "object-src 'none'"
  );

  res.set('Cache-Control', 'no-cache, must-revalidate');
  try {
    // Include cached links for no-JS readers without waiting on the index.
    const batch = metadata.isHome && videoIndexCache.get(tenant.id)?.value;
    const links = batch ? { latest: batch.list.slice(0, HOME_LATEST_VIDEOS), games: batch.topGames } : undefined;
    res.send(renderSpaHtml(await getSpaTemplate(), tenant, metadata, links));
  } catch (error) {
    console.error('Error rendering tenant HTML:', error);
    res.status(503).set('Retry-After', '60').send('Website temporarily unavailable.');
  }
});

// Global error handler — must be last, after all routes
// _next: Express needs arity 4 to treat this as an error handler
app.use((err, req, res, _next) => {
    // A malformed request (bad percent-encoding such as /topic/%E0%A4%A, an
    // oversized body…) is the client's error. Express tags these with a 4xx
    // status; answering 500 instead told crawlers the server was failing,
    // which is the one signal that makes Google slow its crawl of the site.
    const clientStatus = err.status || err.statusCode;
    if (clientStatus >= 400 && clientStatus < 500) {
        return res.status(clientStatus).json({ error: 'Bad request' });
    }

    console.error('Unhandled application error:', err.stack);

    res.status(500).json({
        error: 'Internal server error',
        message: process.env.NODE_ENV === 'production'
            ? 'The server hit an unexpected error. Please try again in a moment.'
            : err.message
    });
});

// Create server with optimized settings
const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT} (${pinnedTenant?.id || 'hostname routing'})`);
});

// Add error handling for server startup
server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
        console.error(`Port ${PORT} is already in use. Please try a different port or kill the process using this port.`);
    } else {
        console.error('Server error:', error);
    }
    process.exit(1);
});

// Configure server timeouts
server.keepAliveTimeout = 120000; // 120 seconds - longer than browsers typically use
server.headersTimeout = 125000; // 125 seconds - slightly longer than keepAliveTimeout
server.timeout = 300000; // 5 minutes for long-running requests

// Handle graceful shutdown. server.close() waits for open keep-alive sockets
// (up to keepAliveTimeout/server.timeout), so every handler arms an unref'd
// force-exit timer — otherwise a crashed process can hang half-alive instead
// of exiting and being restarted by Coolify.
process.on('SIGTERM', () => {
  console.log('SIGTERM signal received: closing HTTP server');
  server.close(() => {
    console.log('HTTP server closed');
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 10000).unref();
});

// Handle uncaught exceptions
process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  server.close(() => {
    process.exit(1);
  });
  setTimeout(() => process.exit(1), 5000).unref();
});

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  server.close(() => {
    process.exit(1);
  });
  setTimeout(() => process.exit(1), 5000).unref();
});
