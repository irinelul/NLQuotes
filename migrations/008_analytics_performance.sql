-- 008_analytics_performance.sql
-- Ready-to-run, zero-downtime PostgreSQL 17 tuning for `analytics_events`
-- (used by the Metabase dashboard on https://metabase.nlquotes.com).
--
-- Findings measured on `quotes` (2026-12-17):
--   1. `analytics_events` is 376 MB (182 MB table + 195 MB indexes, ~781k rows,
--      ~238k rows in the last 30 days), and `pg_stat_user_tables` reported
--      `last_analyze = NULL` / `last_autoanalyze = NULL` (`n_live_tup = 38k`
--      vs `781k` actual rows).
--   2. `/etc/postgresql/postgresql.conf` currently sets:
--        shared_buffers       = 128MB   (NOT 16GB)
--        effective_cache_size = 128MB   (NOT 48GB)
--        work_mem             = 4MB     (default, NOT 128MB)
--      Because `work_mem` is 4 MB, the 30-day `count(DISTINCT)` and `GROUP BY`
--      queries spill 4-8 MB temp sorts to the spinning RAID-10 HDDs on every
--      dashboard load. And because `shared_buffers` is 128 MB, `analytics_events`
--      alone does not fit inside PostgreSQL's buffer pool.
--   3. None of the existing `analytics_events` indexes cover the hot 30-day
--      Metabase dashboard queries, so every visitor/device/country/hour/SSR
--      chart reads ~31,769 shared buffers (~254 MB) from the heap.
--
-- How to run (must be run OUTSIDE a transaction block — do NOT pass `-1`):
--   docker exec -i uogo0g4ks4cskkc8okg80sok psql -U postgres -d quotes < migrations/008_analytics_performance.sql
--
-- Safe and idempotent to re-run. No PostgreSQL restart required for the
-- statements below. For `shared_buffers` (requires restart) and
-- `effective_cache_size`, see the commented section at the bottom.

-- 1. Covering index for 30-day visitor/device/country/event_type rollups.
--    Turns cards 41, 44, 46, 50, 54, and 56 into Index-Only Scans instead of
--    touching ~254 MB of heap pages.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_analytics_events_time_visitor_cover
  ON analytics_events (created_at DESC)
  INCLUDE (visitor_hash, device, country, event_type);

-- 2. Partial covering index for session-level queries (excludes the ~64% of
--    30-day rows that are `ssr_page_view` with `session_id IS NULL`).
--    Speeds up cards 57-65, 69, and 70.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_analytics_events_session_time_cover
  ON analytics_events (created_at DESC, session_id, event_type)
  INCLUDE (path, referrer_source, referrer_medium)
  WHERE session_id IS NOT NULL;

-- 3. Partial covering index for SSR page view queries (cards 74, 75, 76).
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_analytics_events_ssr_kind_time_cover
  ON analytics_events ((props->>'kind'), created_at DESC)
  INCLUDE (path, referrer_source)
  WHERE event_type = 'ssr_page_view';

-- 4. Partial covering index for 30-day search queries (cards 40, 42, 45, 48,
--    49, 51, 53, 67, 68, 70, 71).
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_analytics_events_search_time_cover
  ON analytics_events (created_at DESC)
  INCLUDE (search_term, result_quotes, response_time_ms, session_id, game)
  WHERE event_type = 'search';

-- 5. Refresh planner statistics and visibility map for Index-Only Scans.
VACUUM (ANALYZE) analytics_events;

-- 6. Stop 4-8 MB sorts from spilling to spinning HDDs (takes effect on new
--    connections; no restart required).
ALTER DATABASE quotes SET work_mem = '32MB';

-- 7. OPTIONAL (verify container RAM/shm limits first!):
--    The live instance currently runs with 128 MB shared_buffers and 128 MB
--    effective_cache_size in /etc/postgresql/postgresql.conf.
--    On the 64 GB host (adjust downward if the Postgres container has a lower
--    memory limit in Coolify):
--
--      ALTER SYSTEM SET effective_cache_size = '32GB';   -- reload only
--      ALTER SYSTEM SET shared_buffers = '8GB';          -- requires restart
--      SELECT pg_reload_conf();
