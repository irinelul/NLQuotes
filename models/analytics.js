import crypto from 'crypto';
import { analyticsQuery } from './analyticsSchema.js';
import { getAnalyticsPoolForTenant, getPoolForTenant } from './postgres.js';
import { categorizeReferrer } from './referrer.js';
export { ensureAnalyticsSchema } from './analyticsSchema.js';

// In-house privacy-friendly analytics (see migrations/003_create_analytics_events.sql).
// Every write here is fire-and-forget: analytics must never slow down or break
// a user-facing request, so callers do NOT await and all errors are swallowed
// after a console.error.

const CLIENT_EVENT_TYPES = new Set([
    'page_view',
    'filter_change',
    'pagination',
    'quote_play',
    'quote_copy',
    'quote_link_copy',      // link to a moment (/video/:id?t=) copied from a search result
    'youtube_open',
    'tweet_share',
    'quote_flag',
    'flag_submit',
    'feedback_open',
    'feedback_submit',
    'theme_toggle',
    'external_link',
    'video_watch',          // props: { seconds, reason } — how long a clip actually played
    'video_thumbnail_play', // direct thumbnail click (no timestamp), invisible to quote_play
    'scroll_depth',         // props: { depth } — 25/50/75/100, once per search
    'session_start',        // front-end session beacon
    'session_end',          // props: { duration_ms } — final beacon before unload
    'video_page_open',      // search result title clicked through to /video/:id
]);

// ---- opt-out ----------------------------------------------------------------

// A request is trackable unless the user opted out on the privacy page
// (the frontend then sends X-NLQ-Opt-Out) or the browser broadcasts
// Do Not Track / Global Privacy Control.
function shouldTrack(req) {
    if (req.get('x-nlq-opt-out') === '1') return false;
    if (req.get('dnt') === '1') return false;
    if (req.get('sec-gpc') === '1') return false;
    return true;
}

// Preserve each site's original secret when databases merge. Cache both
// the database and tenant so independent workers never share a visitor ID.
let saltCache = new WeakMap();

export function clearSaltCache() {
    saltCache = new WeakMap();
}

export async function getVisitorSalt(pool, tenantId = 'default') {
    if (!saltCache.has(pool)) saltCache.set(pool, new Map());
    const salts = saltCache.get(pool);
    if (!salts.has(tenantId)) {
        const task = analyticsQuery(pool,
            `INSERT INTO analytics_salt_by_tenant (day, salt, tenant_id)
             VALUES ($1, COALESCE((SELECT salt FROM analytics_salt_by_tenant
                                   WHERE day = $2 AND tenant_id = $4), $3), $4)
             ON CONFLICT (tenant_id, day) DO UPDATE SET salt = analytics_salt_by_tenant.salt
             RETURNING salt`,
            ['1970-01-01', new Date().toISOString().slice(0, 10), crypto.randomBytes(32).toString('hex'), tenantId]
        ).then(result => result.rows[0].salt);
        salts.set(tenantId, task);
        task.catch(() => salts.delete(tenantId));
    }
    return salts.get(tenantId);
}

function clientIp(req) {
    // Cloudflare -> Coolify proxy -> express. Never stored, only hashed.
    return req.get('cf-connecting-ip')
        || (req.get('x-forwarded-for') || '').split(',')[0].trim()
        || (req.get('x-real-ip') || '').trim()
        || req.ip
        || '';
}

export async function visitorHash(req, pool, tenantId) {
    const salt = await getVisitorSalt(pool, tenantId);
    const ua = req.get('user-agent') || '';
    return crypto.createHash('sha256')
        .update(`${salt}|${clientIp(req)}|${ua}`)
        .digest('hex')
        .slice(0, 16);
}

// ---- user agent parsing (coarse on purpose — device class, not fingerprint) --

const BOT_UA_RE = /bot|crawl|spider|slurp|preview|facebookexternalhit|meta-externalagent|headlesschrome|phantomjs|lighthouse|pagespeed|gtmetrix|pingdom|uptimerobot|datadog|statuscake|curl\/|wget\/|python-requests|python-httpx|python-urllib|aiohttp|go-http-client|java\/|okhttp|axios\/|node-fetch|undici|scrapy|libwww-perl|apache-httpclient/i;

export function parseUserAgent(ua = '') {
    // Check bots FIRST: mobile crawlers (Googlebot Smartphone, Bingbot Mobile,
    // Applebot Mobile) contain "Android ... Mobile" or "iPhone" alongside
    // their bot token and would otherwise be miscounted as unique mobile users.
    let device = 'desktop';
    if (BOT_UA_RE.test(ua)) device = 'bot';
    else if (/ipad|tablet/i.test(ua)) device = 'tablet';
    else if (/mobi|iphone|android.*mobile/i.test(ua)) device = 'mobile';

    let os = 'other';
    if (/windows/i.test(ua)) os = 'Windows';
    else if (/iphone|ipad|ios/i.test(ua)) os = 'iOS';
    else if (/mac os/i.test(ua)) os = 'macOS';
    else if (/android/i.test(ua)) os = 'Android';
    else if (/linux/i.test(ua)) os = 'Linux';

    let browser = 'other';
    if (/edg\//i.test(ua)) browser = 'Edge';
    else if (/opr\/|opera/i.test(ua)) browser = 'Opera';
    else if (/samsungbrowser/i.test(ua)) browser = 'Samsung Internet';
    else if (/firefox\//i.test(ua)) browser = 'Firefox';
    else if (/chrome\/|crios\//i.test(ua)) browser = 'Chrome';
    else if (/safari\//i.test(ua)) browser = 'Safari';

    return { device, os, browser };
}

// ---- insert ------------------------------------------------------------------

const trunc = (v, n) => (v === null || v === undefined || v === '' ? null : String(v).slice(0, n));
const toInt = (v) => {
    const n = parseInt(v);
    return Number.isFinite(n) ? n : null;
};

async function insertEvent(pool, tenant, fields) {
    await analyticsQuery(pool,
        `INSERT INTO analytics_events (
            tenant_id, source, event_type, visitor_hash,
            path, referrer, country, device, os, browser, language,
            screen_width, screen_height,
            search_term, search_mode, game, channel, year, sort_order, page,
            result_videos, result_quotes, response_time_ms,
            video_id, quote_timestamp, props,
            session_id, referrer_source, referrer_medium, session_duration_ms
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)`,
        [
            tenant?.id || 'default', fields.source, fields.event_type, fields.visitor_hash,
            trunc(fields.path, 500), trunc(fields.referrer, 500), trunc(fields.country, 2),
            trunc(fields.device, 20), trunc(fields.os, 50), trunc(fields.browser, 50), trunc(fields.language, 35),
            toInt(fields.screen_width), toInt(fields.screen_height),
            trunc(fields.search_term, 500), trunc(fields.search_mode, 20), trunc(fields.game, 255),
            trunc(fields.channel, 100), toInt(fields.year), trunc(fields.sort_order, 20), toInt(fields.page),
            toInt(fields.result_videos), toInt(fields.result_quotes), toInt(fields.response_time_ms),
            trunc(fields.video_id, 20), toInt(fields.quote_timestamp),
            fields.props ? JSON.stringify(fields.props) : null,
            trunc(fields.session_id, 36), trunc(fields.referrer_source, 20),
            trunc(fields.referrer_medium, 100), toInt(fields.session_duration_ms),
        ]
    );
}

function requestContext(req) {
    const { device, os, browser } = parseUserAgent(req.get('user-agent'));
    return {
        country: trunc(req.get('cf-ipcountry'), 2),
        device, os, browser,
        language: trunc((req.get('accept-language') || '').split(',')[0], 35),
    };
}

// The frontend sends its per-tab session id (see src/services/analytics.js) on
// API calls, so server-logged events join the same session as the client ones.
// Only a UUID is accepted; anything else is dropped rather than stored.
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function validSessionId(sid) {
    return typeof sid === 'string' && SESSION_ID_RE.test(sid) ? sid.toLowerCase() : null;
}

// Server-side logging (searches, random quotes, server-rendered page views).
// Fire-and-forget: do not await.
export function logServerEvent(req, event) {
    if (!shouldTrack(req)) return;
    const ctx = requestContext(req);
    if (ctx.device === 'bot') return;
    const tenant = req.tenant;
    let pool;
    try {
        pool = getAnalyticsPoolForTenant(tenant);
    } catch (error) {
        console.error('[Analytics] failed to get tenant analytics pool:', error.message);
        return;
    }
    // Server-side search events have no body.referrer, so derive the referrer
    // from the request's Referer header and categorize it for source dashboards.
    const referrer = req.get('referer') || null;
    const { source: referrer_source, medium: referrer_medium } = categorizeReferrer(referrer, tenant);
    visitorHash(req, pool, tenant?.id || 'default')
        .then((hash) => insertEvent(pool, tenant, {
            source: 'server',
            visitor_hash: hash,
            session_id: validSessionId(req.get('x-nlq-session')),
            ...ctx,
            referrer,
            referrer_source,
            referrer_medium,
            ...event,
        }))
        .catch((err) => console.error('[Analytics] failed to log server event:', err.message));
}

// Every distinct search term that would have minted a /topic/ page, for the
// removal sitemap. Deliberately unfiltered by recency: we want the whole back
// catalogue of URLs that leaked into Google's index, not the popular ones.
//
// Partial by construction — analytics_events only starts at 2026-07-07, and the
// older topic pages predate it. The Search Console prefix removal is what covers
// the rest.
export async function getRemovedTopicTerms(tenant, { limit = 45000 } = {}) {
    try {
        const pool = getAnalyticsPoolForTenant(tenant);
        const result = await analyticsQuery(pool,
            `SELECT DISTINCT lower(btrim(search_term)) AS term
             FROM analytics_events
             WHERE event_type = 'search'
               AND search_term IS NOT NULL
               AND btrim(search_term) <> ''
               AND tenant_id = $1
             LIMIT $2`,
            [tenant?.id || 'default', limit]
        );
        return result.rows.map((r) => r.term).filter(Boolean);
    } catch (err) {
        console.error('[Analytics] failed to load removed topic terms:', err.message);
        return [];
    }
}

// Lightweight 30-day community highlights for /stats: the single most-played
// video and the top repeated zero-result searches ("unanswered prayers").
// Decouples analytics_events (analytics pool, which may be a shared analytics
// DB) from videos metadata (the tenant's own quote pool), so highlights work in
// both per-tenant DB and shared-analytics-DB topologies.
// Returns null if analytics_events is absent or the query fails so the rest of
// /stats still renders cleanly.
export async function getCommunityHighlights(tenant) {
    try {
        const analyticsPool = getAnalyticsPoolForTenant(tenant);
        const tenantId = tenant?.id || 'default';

        const [usageRes, playedRes, unansweredRes] = await Promise.all([
            analyticsQuery(analyticsPool,
                `SELECT count(DISTINCT visitor_hash)::int AS visitors,
                        count(DISTINCT session_id)::int AS sessions,
                        count(*) FILTER (WHERE event_type = 'search')::int AS searches,
                        count(*) FILTER (WHERE event_type = 'quote_play')::int AS plays
                 FROM analytics_events
                 WHERE tenant_id = $1 AND created_at >= now() - interval '30 days'
                   AND device IS DISTINCT FROM 'bot'`,
                [tenantId]
            ),
            analyticsQuery(analyticsPool,
                `SELECT video_id,
                        count(*)::int AS plays
                 FROM analytics_events
                 WHERE event_type = 'quote_play'
                   AND tenant_id = $1
                   AND device IS DISTINCT FROM 'bot'
                   AND video_id IS NOT NULL
                   AND created_at >= now() - interval '30 days'
                 GROUP BY video_id
                 ORDER BY plays DESC, video_id ASC
                 LIMIT 5`,
                [tenantId]
            ),
            analyticsQuery(analyticsPool,
                `SELECT lower(btrim(search_term)) AS term,
                        count(*)::int AS searches
                 FROM analytics_events
                 WHERE event_type = 'search'
                   AND tenant_id = $1
                   AND device IS DISTINCT FROM 'bot'
                   AND result_quotes = 0
                   AND search_term IS NOT NULL
                   AND btrim(search_term) <> ''
                   AND created_at >= now() - interval '30 days'
                 GROUP BY 1
                 ORDER BY searches DESC, term ASC
                 LIMIT 5`,
                [tenantId]
            ),
        ]);

        let top = null;
        if (playedRes.rows.length > 0) {
            const candidateIds = playedRes.rows.map((r) => r.video_id);
            const videosRes = await getPoolForTenant(tenant).query(
                `SELECT video_id, title, channel_source, upload_date
                 FROM videos
                 WHERE video_id = ANY($1::varchar[])`,
                [candidateIds]
            );
            const byId = new Map(videosRes.rows.map((v) => [v.video_id, v]));
            for (const row of playedRes.rows) {
                const meta = byId.get(row.video_id);
                if (meta) {
                    top = { ...meta, plays: Number(row.plays) || 0 };
                    break;
                }
            }
        }

        const unansweredSearches = unansweredRes.rows.map((r) => ({
            term: r.term,
            searches: Number(r.searches) || 0,
        }));

        return {
            windowDays: 30,
            usage: usageRes.rows[0],
            mostPlayedVideo: top
                ? {
                    videoId: top.video_id,
                    title: top.title,
                    channel: top.channel_source,
                    plays: top.plays,
                }
                : null,
            unansweredSearches,
        };
    } catch (err) {
        console.error('[Analytics] failed to load community highlights:', err.message);
        return null;
    }
}

// Client events arriving via POST /api/ev.
export function logClientEvent(req, body) {
    if (!shouldTrack(req)) return { accepted: false, reason: 'opted-out' };
    if (!body || typeof body !== 'object') return { accepted: false, reason: 'bad-body' };
    if (!CLIENT_EVENT_TYPES.has(body.event_type)) return { accepted: false, reason: 'unknown-event' };
    const ctx = requestContext(req);
    if (ctx.device === 'bot') return { accepted: false, reason: 'bot' };

    // Only allow a small, flat props object.
    let props = null;
    if (body.props && typeof body.props === 'object' && !Array.isArray(body.props)) {
        props = {};
        for (const [k, v] of Object.entries(body.props).slice(0, 10)) {
            if (['string', 'number', 'boolean'].includes(typeof v)) {
                props[String(k).slice(0, 40)] = typeof v === 'string' ? v.slice(0, 255) : v;
            }
        }
    }

    const tenant = req.tenant;
    let pool;
    try {
        pool = getAnalyticsPoolForTenant(tenant);
    } catch (error) {
        console.error('[Analytics] failed to get tenant analytics pool:', error.message);
        return { accepted: false, reason: 'no-pool' };
    }
    const { source: referrer_source, medium: referrer_medium } = categorizeReferrer(body.referrer, tenant);
    visitorHash(req, pool, tenant?.id || 'default')
        .then((hash) => insertEvent(pool, tenant, {
            source: 'client',
            event_type: body.event_type,
            visitor_hash: hash,
            path: body.path,
            referrer: body.referrer,
            ...ctx,
            screen_width: body.screen_width,
            screen_height: body.screen_height,
            search_term: body.search_term,
            search_mode: body.search_mode,
            game: body.game,
            channel: body.channel,
            year: body.year,
            sort_order: body.sort_order,
            page: body.page,
            video_id: body.video_id,
            quote_timestamp: body.quote_timestamp,
            session_id: validSessionId(body.session_id),
            referrer_source,
            referrer_medium,
            session_duration_ms: body.session_duration_ms,
            props,
        }))
        .catch((err) => console.error('[Analytics] failed to log client event:', err.message));

    return { accepted: true };
}
