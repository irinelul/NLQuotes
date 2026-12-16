-- 007_search_performance.sql
-- Zero-downtime PostgreSQL index and planner tuning for the rewritten search
-- pipeline in models/postgres.js.
--
-- IMPORTANT:
--   * Run each statement outside a transaction block (`CREATE INDEX CONCURRENTLY`
--     cannot execute inside BEGIN/COMMIT).
--   * Run as a database owner / superuser role (admin), NOT the restricted app role.
--   * Safe and idempotent to re-run.

-- 1. Composite B-tree index on quotes (video_id, line_number)
--    Accelerates:
--      - v2 `page_raw_hits` (fetching matching quotes for only the <=10 videos on page)
--      - Page 2..10 direct-by-video-id fast path (`unnest($2::varchar[])`)
--      - v2 cross-line `pq` / `nq` point lookups (`line_number - 1` / `line_number + 1`)
--      - `/video/:id` transcript loading (`ORDER BY line_number`)
--      - Browse-by-game quote aggregation
--    Skip if an identical (video_id, line_number) index already exists under another name.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quotes_video_line
  ON quotes (video_id, line_number);

-- 2. Covering partial indexes on `videos` for filter + sort browse/search paths.
--    Turns game-only and channel-filtered queries into Index-Only Scans with no sort.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_videos_game_date
  ON videos (game_name, upload_date DESC, video_id)
  INCLUDE (title, channel_source, quote_count)
  WHERE quote_count > 0 AND game_name IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_videos_channel_date_cover
  ON videos (channel_source, upload_date DESC, video_id)
  INCLUDE (title, quote_count)
  WHERE quote_count > 0;

-- 3. Disable GIN `fastupdate` and flush the pending list on `quotes.fts_doc`.
--    With default `fastupdate = on`, every FTS query linearly scans up to 4MB
--    of pending GIN entries. On a read-heavy transcript corpus ingested in
--    batches, turning `fastupdate = off` removes recurring tail-latency spikes.
DO $$
DECLARE
  idx_name text;
BEGIN
  FOR idx_name IN
    SELECT i.relname
    FROM pg_index ix
    JOIN pg_class t  ON t.oid = ix.indrelid
    JOIN pg_class i  ON i.oid = ix.indexrelid
    JOIN pg_am am    ON am.oid = i.relam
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

-- 4. Raise planner statistics target on `quotes.fts_doc` from 100 -> 1000.
--    Default 100 tracks only the top 100 words (mostly stop words in 'simple'
--    config), causing the planner to drastically underestimate common corpus
--    words (e.g. "egg", "bald", "isaac", "chat") and pick the wrong join order
--    when combined with selective game/year/channel filters.
ALTER TABLE quotes ALTER COLUMN fts_doc SET STATISTICS 1000;
ANALYZE quotes;
ANALYZE videos;

-- 5. Instance / database planner & I/O tuning (tuned for 64 GB RAM / NVMe SSD / PG 17):
--    Your 64 GB instance already has great memory sizing (`shared_buffers = 16GB`,
--    `effective_cache_size = 48GB`, `work_mem = 128MB`, `maintenance_work_mem = 1GB`),
--    so the entire quotes + quotes_v2 corpus fits hot in RAM. The remaining three
--    defaults actively hurt FTS query plans and tail latency:
--
--    a) `jit = off`:
--       FTS CTE + WindowAgg queries exceed `jit_above_cost = 100000`,
--       triggering 150-400ms of LLVM compilation on EVERY search with ~0ms gain.
--
--    b) `random_page_cost = 1.1`:
--       Default `4` assumes spinning HDDs and tricks the planner into avoiding
--       B-tree index scans (`idx_quotes_video_line` / `idx_video_line`) in favor
--       of redundant GIN rescans even when the entire DB sits in shared_buffers.
--
--    c) `effective_io_concurrency = 200`:
--       Default `1` disables OS readahead (`posix_fadvise`) on cold-cache GIN
--       Bitmap Heap Scans (2-4x faster cold scans on NVMe SSDs).
--
-- Apply instance-wide (no restart required; takes effect on `pg_reload_conf()`):
--   ALTER SYSTEM SET jit = off;
--   ALTER SYSTEM SET random_page_cost = 1.1;
--   ALTER SYSTEM SET effective_io_concurrency = 200;
--   SELECT pg_reload_conf();
--
-- Or per-database:
--   ALTER DATABASE quotes    SET jit = off;
--   ALTER DATABASE quotes    SET random_page_cost = 1.1;
--   ALTER DATABASE quotes    SET effective_io_concurrency = 200;
--   ALTER DATABASE quotes_v2 SET jit = off;
--   ALTER DATABASE quotes_v2 SET random_page_cost = 1.1;
--   ALTER DATABASE quotes_v2 SET effective_io_concurrency = 200;
--
-- 6. Optional physical clustering (online, near-zero locking with pg_repack):
--    In v2, every match hits 3 consecutive lines (`line-1, line, line+1`).
--    Clustering `quotes` by `(video_id, line_number)` places all 3 lines of a
--    window on the SAME 8KB heap page (~3x fewer heap page reads per query):
--
--      pg_repack --dbname=<PROD_DB> --table=public.quotes --order-by="video_id, line_number" --no-superuser-check
