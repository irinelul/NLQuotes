// Copy from a snapshot on a dedicated, read-only source connection. Keep
// bigint IDs, microsecond timestamps and JSON numbers out of JS conversions.
const columns = [
  'created_at', 'tenant_id', 'source', 'event_type', 'visitor_hash',
  'path', 'referrer', 'country', 'device', 'os', 'browser', 'language',
  'screen_width', 'screen_height', 'search_term', 'search_mode', 'game',
  'channel', 'year', 'sort_order', 'page', 'result_videos', 'result_quotes',
  'response_time_ms', 'video_id', 'quote_timestamp', 'props', 'session_id',
  'referrer_source', 'referrer_medium', 'session_duration_ms',
];

export async function inspectSource(source, tenantId) {
  const { rows: [schema] } = await source.query(`
    SELECT to_regclass('public.analytics_events') IS NOT NULL AS events,
           to_regclass('public.analytics_salt') IS NOT NULL AS salts,
           to_regclass('public.analytics_salt_by_tenant') IS NOT NULL AS scoped`);
  if (!schema.events) return { ...schema, count: 0 };
  const { rows } = await source.query(`
    SELECT tenant_id, count(*)::int AS count, max(created_at)::text AS latest
    FROM public.analytics_events GROUP BY tenant_id`);
  const summary = rows.find(row => row.tenant_id === tenantId);
  if (!summary && rows.length) throw new Error('Source has events for other tenant IDs only');
  if (rows.length > 1 && !schema.scoped) throw new Error('Cannot attribute an unscoped salt on a multi-site source');
  return { ...schema, count: summary?.count || 0, latest: summary?.latest };
}

async function copySalts(source, target, tenantId, schema) {
  if (!schema.scoped && !schema.salts) {
    if (schema.count) throw new Error('Source has events but no salt table');
    return;
  }
  const { rows: [salts] } = await source.query(`
    SELECT json_agg(s)::text AS data FROM (
      SELECT day, salt FROM public.${schema.scoped ? 'analytics_salt_by_tenant WHERE tenant_id = $1' : 'analytics_salt'}
    ) s`, schema.scoped ? [tenantId] : []);
  if (!salts.data) return;
  // A no-op conflict update only matches identical salts, so a conflicting
  // secret aborts the transaction instead of changing any live visitor IDs.
  const result = await target.query(`
    INSERT INTO public.analytics_salt_by_tenant AS existing (tenant_id, day, salt)
    SELECT $1, day, salt FROM json_to_recordset($2::json) AS s(day date, salt text)
    ON CONFLICT (tenant_id, day) DO UPDATE SET salt = existing.salt
    WHERE existing.salt = excluded.salt`, [tenantId, salts.data]);
  if (result.rowCount !== JSON.parse(salts.data).length) throw new Error('Conflicting destination salt');
}

export async function copyHistory(source, target, tenantId, { batchSize = 2500, progress = () => {} } = {}) {
  await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const schema = await inspectSource(source, tenantId);
    if (!schema.events) return { count: 0, inserted: 0, noTable: true };
    await target.query('BEGIN');
    try {
      await target.query("SELECT pg_advisory_xact_lock(hashtext('nlquotes.copy.' || $1))", [tenantId]);
      await copySalts(source, target, tenantId, schema);
      let cursor = '0';
      let copied = 0;
      let inserted = 0;
      while (copied < schema.count) {
        const { rows: [batch] } = await source.query(`
          SELECT json_agg(e)::text AS data, max(id)::text AS last_id, count(*)::int AS n
          FROM (SELECT * FROM public.analytics_events
                WHERE tenant_id = $1 AND id > $2 ORDER BY id LIMIT $3) e`,
        [tenantId, cursor, batchSize]);
        if (!batch.n) throw new Error('Unexpected end of source events');
        const result = await target.query(`
          INSERT INTO public.analytics_events (legacy_id, ${columns.join(', ')})
          SELECT id, ${columns.join(', ')}
          FROM json_populate_recordset(NULL::public.analytics_events, $1::json) e
          WHERE e.tenant_id = $2
          ON CONFLICT (tenant_id, legacy_id) WHERE legacy_id IS NOT NULL DO NOTHING`,
        [batch.data, tenantId]);
        // Compare previously imported rows too. Do not silently drop events
        // if a different source database reuses the same IDs on a later run.
        if (result.rowCount < batch.n) {
          const { rows: [check] } = await target.query(`
            SELECT count(*)::int AS matched
            FROM json_populate_recordset(NULL::public.analytics_events, $1::json) e
            JOIN public.analytics_events d ON d.tenant_id = $2 AND d.legacy_id = e.id
            WHERE (to_jsonb(d) - 'legacy_id' - 'id') = (to_jsonb(e) - 'legacy_id' - 'id')`,
          [batch.data, tenantId]);
          if (check.matched !== batch.n) throw new Error('Conflicting destination events');
        }
        cursor = batch.last_id;
        copied += batch.n;
        inserted += result.rowCount;
        progress(copied, schema.count);
      }
      // Positive IDs identify the live source. Negative IDs are reserved
      // for independently verified events recovered from a forked snapshot.
      const { rows: [verified] } = await target.query(`
        SELECT count(*)::int AS n FROM public.analytics_events
        WHERE tenant_id = $1 AND legacy_id > 0`, [tenantId]);
      if (verified.n !== schema.count) throw new Error('Source and imported counts differ');
      await target.query('COMMIT');
      return { count: copied, inserted };
    } catch (error) {
      await target.query('ROLLBACK');
      throw error;
    }
  } finally {
    await source.query('ROLLBACK');
  }
}
