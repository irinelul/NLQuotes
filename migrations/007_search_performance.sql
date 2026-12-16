-- 007_search_performance.sql
-- Ready-to-run, zero-downtime PostgreSQL 17 tuning for the rewritten search
-- pipeline in models/postgres.js.
--
-- Hardware profile verified on `hetz` (`uogo0g4ks4cskkc8okg80sok`):
--   * CPU:     Intel Xeon E3-1275 v6 (4 cores / 8 threads @ 3.8-4.2 GHz)
--   * RAM:     64 GB (62.6 GiB usable; shared_buffers=16GB, effective_cache_size=48GB,
--              work_mem=128MB, maintenance_work_mem=1GB — already well sized)
--   * Storage: 4x 16TB Toshiba MG08ACA16TE 7200rpm SATA HDDs in RAID-10 (`md2`,
--              4 independent read spindles)
--   * Cache:   quotes=99.95%, vinesauce=99.96%, hivemind=99.93%, quotes_v2=94.85%
--              (chat_audit=30GB @ 45% hit ratio shares the same Postgres instance,
--              so HDD-safe defaults stay intact for chat_audit!)
--
-- How to run (must be run OUTSIDE a transaction block — do NOT pass `-1`):
--   for db in quotes quotes_v2 vinesauce vinesauce_v2 hivemind hivemind_v2; do
--     docker exec -i uogo0g4ks4cskkc8okg80sok psql -U postgres -d "$db" < migrations/007_search_performance.sql
--   done
--
-- Note: `quotes` (v1) already has UNIQUE `idx_video_line(video_id, line_number)`
-- and `quotes_v2` already has UNIQUE `idx_quotes_video_line(video_id, line_number)`,
-- so this migration deliberately does NOT create a duplicate (video_id, line_number) index.
-- Safe and idempotent to re-run. No PostgreSQL restart required.

-- 1. Covering partial indexes on `videos` for filter + sort browse/search paths.
--    Turns game-only and channel-filtered queries into Index-Only Scans with no sort.
--    (`videos` is ~24k rows / ~3 MB total, so these indexes are tiny and stay hot in RAM.)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_videos_game_date_cover
  ON videos (game_name, upload_date DESC, video_id)
  INCLUDE (title, channel_source, quote_count)
  WHERE quote_count > 0 AND game_name IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_videos_channel_date_cover
  ON videos (channel_source, upload_date DESC, video_id)
  INCLUDE (title, quote_count)
  WHERE quote_count > 0;

-- 2. Disable GIN `fastupdate` and flush the pending list on `quotes.fts_doc`.
--    `quotes_v2.idx_quotes_fts` was configured with `fastupdate=on` and a 16 MB
--    `gin_pending_list_limit`, forcing EVERY search to linearly scan ~6.4 MB
--    (797 pages) of pending entries. Disabling `fastupdate` removes that overhead
--    and prevents recurring tail-latency spikes on both v1 and v2 databases.
DO $$
DECLARE
  idx_name text;
BEGIN
  FOR idx_name IN
    SELECT i.relname
    FROM pg_index ix
    JOIN pg_class t  ON t.oid = ix.indrelid
    JOIN pg_class i  ON i.oid = ix.indexrelid
    JOIN pg_am am    ON am.oid = ix.relam
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey)
    WHERE t.relname = 'quotes'
      AND am.amname = 'gin'
      AND a.attname = 'fts_doc'
  LOOP
    EXECUTE format('ALTER INDEX %I SET (fastupdate = off)', idx_name);
    PERFORM gin_clean_pending_list(idx_name::regclass);
    RAISE NOTICE 'Disabled fastupdate and cleaned pending list on GIN index: %', idx_name;
  END LOOP;
END $$;

-- 3. Raise planner statistics target on `quotes.fts_doc` from 100 -> 1000.
--    Default 100 tracks only the top 100 lexemes (mostly stop words in 'simple'
--    config), causing the planner to misestimate common corpus words (e.g. "egg",
--    "bald", "isaac", "chat") when combined with game/year/channel filters.
ALTER TABLE quotes ALTER COLUMN fts_doc SET STATISTICS 1000;
ANALYZE quotes;
ANALYZE videos;

-- 4. Instance-wide settings (zero-restart; safe for ALL databases including 30 GB chat_audit):
--    * `jit = off`: FTS CTE + WindowAgg queries exceed `jit_above_cost = 100000`,
--      spending 150-400ms on LLVM compilation per query with ~0ms speedup.
--    * `effective_io_concurrency = 4`: Matches the 4 physical SATA HDD spindles
--      in RAID-10 (`md2`) so OS readahead saturates all 4 heads on cold Bitmap Heap
--      Scans without causing HDD seek storms (never set 200 on spinning disks!).
ALTER SYSTEM SET jit = off;
ALTER SYSTEM SET effective_io_concurrency = 4;
SELECT pg_reload_conf();

-- 5. Per-database `random_page_cost` for the RAM-resident quote databases only:
--    All quote DBs sit at 95%-99.96% cache hit ratio inside `shared_buffers = 16GB`.
--    Lowering `random_page_cost` from 4 -> 1.5 (and 2.0 for jrequotes @ 54% hit ratio)
--    stops the planner from choosing redundant GIN rescans over `idx_quotes_video_line`
--    / `idx_video_line`, while keeping `random_page_cost = 4` intact for the 30 GB
--    HDD-bound `chat_audit` database.
DO $$
DECLARE
  db text;
BEGIN
  FOREACH db IN ARRAY ARRAY[
    'quotes', 'quotes_v2',
    'vinesauce', 'vinesauce_v2',
    'hivemind', 'hivemind_v2',
    'lttquotes'
  ] LOOP
    IF EXISTS (SELECT 1 FROM pg_database WHERE datname = db) THEN
      EXECUTE format('ALTER DATABASE %I SET random_page_cost = 1.5', db);
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_database WHERE datname = 'jrequotes') THEN
    EXECUTE 'ALTER DATABASE jrequotes SET random_page_cost = 2.0';
  END IF;
END $$;

-- 6. Optional offline/online physical clustering (run from shell on hetz if desired):
--    In v2, every match hits 3 consecutive lines (`line-1, line, line+1`).
--    Clustering `quotes` by `(video_id, line_number)` puts all 3 lines of each
--    window on the SAME 8 KB heap page (~3x fewer page reads on cold HDD misses):
--
--      pg_repack --dbname=quotes_v2 --table=public.quotes --order-by="video_id, line_number" --no-superuser-check
