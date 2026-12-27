// Keep entry/exit path charts focused on real app routes (exclude 404/spam probes).
const KNOWN_PATH = (col = 'path') => `(${col} = '/' OR ${col} ~ '^/(search|stats|privacy|changelog|video|videos|topic)(/|$)')`;

export const CARDS = [
  {
    name: 'Where visitors come from',
    display: 'bar',
    description: 'Distinct sessions per referrer source over the last 30 days.',
    dim: 'Source', metric: 'Sessions',
    sql: `SELECT referrer_source AS "Source", count(DISTINCT session_id) AS "Sessions" FROM analytics_events WHERE event_type='session_start' AND created_at >= now()-interval '30 days' AND referrer_source IS NOT NULL GROUP BY 1 ORDER BY 2 DESC;`,
  },
  {
    name: 'Top referrer domains',
    display: 'bar',
    description: 'Top referring domains (excluding direct/internal) by distinct sessions, last 30 days.',
    dim: 'Domain', metric: 'Sessions',
    sql: `SELECT referrer_medium AS "Domain", count(DISTINCT session_id) AS "Sessions" FROM analytics_events WHERE event_type='session_start' AND created_at >= now()-interval '30 days' AND referrer_source NOT IN ('direct','internal') AND referrer_medium IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 15;`,
  },
  {
    name: 'Top entry pages',
    display: 'bar',
    description: 'Most common session-start pages over the last 30 days (known app routes only).',
    dim: 'Entry page', metric: 'Sessions',
    sql: `SELECT path AS "Entry page", count(*) AS "Sessions" FROM analytics_events WHERE event_type='session_start' AND ${KNOWN_PATH('path')} AND created_at >= now()-interval '30 days' GROUP BY 1 ORDER BY 2 DESC LIMIT 15;`,
  },
  {
    name: 'Top exit pages',
    display: 'bar',
    description: 'Most common session-end pages over the last 30 days (known app routes only).',
    dim: 'Exit page', metric: 'Sessions',
    sql: `SELECT path AS "Exit page", count(*) AS "Sessions" FROM analytics_events WHERE event_type='session_end' AND ${KNOWN_PATH('path')} AND created_at >= now()-interval '30 days' GROUP BY 1 ORDER BY 2 DESC LIMIT 15;`,
  },
  {
    name: 'Avg session (min)',
    display: 'scalar',
    description: 'Average session duration in minutes (sessions with >=2 events), last 30 days.',
    sql: `SELECT round((avg(dur) / 60.0)::numeric, 1) AS v FROM (SELECT session_id, EXTRACT(EPOCH FROM (max(created_at)-min(created_at))) AS dur FROM analytics_events WHERE created_at >= now()-interval '30 days' AND session_id IS NOT NULL GROUP BY 1 HAVING count(*)>=2) s;`,
  },
  {
    name: 'Events per session',
    display: 'scalar',
    description: 'Average number of events per session over the last 30 days.',
    sql: `SELECT round(avg(cnt)) AS v FROM (SELECT session_id, count(*) AS cnt FROM analytics_events WHERE created_at >= now()-interval '30 days' AND session_id IS NOT NULL GROUP BY 1) s;`,
  },
  {
    name: 'Entry to exit paths',
    display: 'table',
    description: 'Most frequent entry-page -> exit-page paths over the last 30 days (known app routes only).',
    sql: `SELECT e.path AS "Entry", x.path AS "Exit", count(*) AS "Sessions" FROM analytics_events e JOIN analytics_events x ON x.session_id=e.session_id AND x.tenant_id=e.tenant_id AND x.event_type='session_end' AND x.created_at >= now()-interval '30 days' WHERE e.event_type='session_start' AND ${KNOWN_PATH('e.path')} AND ${KNOWN_PATH('x.path')} AND e.created_at >= now()-interval '30 days' GROUP BY 1,2 ORDER BY 3 DESC, 1, 2 LIMIT 15;`,
  },
  {
    name: 'Bounce rate %',
    display: 'scalar',
    description: 'Share of single-event sessions over the last 30 days (%).',
    sql: `SELECT round(100.0*sum(CASE WHEN cnt=1 THEN 1 ELSE 0 END)/count(*),1) AS v FROM (SELECT session_id, count(*) AS cnt FROM analytics_events WHERE created_at >= now()-interval '30 days' AND session_id IS NOT NULL GROUP BY 1) s;`,
  },
  {
    name: 'Exit-beacon coverage %',
    display: 'scalar',
    description: 'Data-quality: share of sessions with a session_end beacon (last 30 days, %).',
    sql: `SELECT round(100.0*count(DISTINCT CASE WHEN event_type='session_end' THEN session_id END)/nullif(count(DISTINCT CASE WHEN event_type='session_start' THEN session_id END),0),1) AS v FROM analytics_events WHERE event_type IN ('session_start','session_end') AND created_at >= now()-interval '30 days' AND session_id IS NOT NULL;`,
  },
];

// Top entry/exit pages, Entry to exit paths, Events per session, and
// Exit-beacon coverage % remain saved as cards in Metabase for internal use,
// but were intentionally removed from the public dashboard to cut noise.
const HEADING_TEXT = '## 🌍 Who, when & where';
const LAYOUT = [
  { name: 'Avg session (min)', row: 1, col: 0, size_x: 6, size_y: 3 },
  { name: 'Bounce rate %', row: 1, col: 6, size_x: 6, size_y: 3 },
  { name: 'Where visitors come from', row: 4, col: 0, size_x: 12, size_y: 6 },
  { name: 'Top referrer domains', row: 4, col: 12, size_x: 12, size_y: 6 },
];

export const SECTIONS = [{ heading: HEADING_TEXT, layout: LAYOUT, height: 10 }];
