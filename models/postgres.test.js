import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import quoteModel, { getPoolForTenant } from './postgres.js';
import { applyV2DatabaseSuffix, configuredTenant, getTenantById } from '../tenants/tenant-manager.js';

describe('quoteModel v2 normalized videos + quotes queries', () => {
  let pool;
  let mockClient;
  let connectSpy;
  let poolQuerySpy;

  beforeEach(() => {
    quoteModel.clearSearchCache();
    pool = getPoolForTenant(null);
    mockClient = {
      query: vi.fn(),
      release: vi.fn(),
    };
    connectSpy = vi.spyOn(pool, 'connect').mockResolvedValue(mockClient);
    poolQuerySpy = vi.spyOn(pool, 'query');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('getGameList queries the normalized videos table instead of quotes', async () => {
    mockClient.query.mockResolvedValueOnce({
      rows: [{ game_name: 'Balatro' }, { game_name: 'Slay the Spire' }],
    });

    const games = await quoteModel.getGameList();

    expect(games).toEqual(['Balatro', 'Slay the Spire']);
    expect(mockClient.query).toHaveBeenCalledTimes(1);
    const [sql] = mockClient.query.mock.calls[0];
    expect(sql).toContain('SELECT DISTINCT game_name');
    expect(sql).toContain('FROM videos');
    expect(sql).not.toContain('FROM quotes');
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });

  it('getLatestUploadDate queries max(upload_date) from videos', async () => {
    poolQuerySpy.mockResolvedValueOnce({
      rows: [{ latest: '2026-10-17' }],
    });

    const latest = await quoteModel.getLatestUploadDate();

    expect(latest).toBe('2026-10-17');
    expect(poolQuerySpy).toHaveBeenCalledWith('SELECT max(upload_date) AS latest FROM videos');
  });

  it('listVideosForIndex queries videos directly using quote_count and upload_date', async () => {
    mockClient.query.mockResolvedValueOnce({
      rows: [
        {
          video_id: 'abc123def45',
          title: 'Episode 1',
          game_name: 'Balatro',
          upload_date: '2026-10-15',
          quote_count: '420',
        },
      ],
    });

    const rows = await quoteModel.listVideosForIndex({ minQuotes: 20, since: '2026-01-01', limit: 100 });

    expect(rows).toEqual([
      {
        videoId: 'abc123def45',
        title: 'Episode 1',
        gameName: 'Balatro',
        uploadDate: '2026-10-15',
        quoteCount: 420,
      },
    ]);
    const [sql, params] = mockClient.query.mock.calls[0];
    expect(sql).toContain('FROM videos v');
    expect(sql).toContain('WHERE v.quote_count >= $1');
    expect(sql).not.toContain('FROM quotes');
    expect(params).toEqual([20, '2026-01-01']);
  });

  it('getVideo joins videos and quotes and automatically falls back on 42703 column mismatch', async () => {
    const colError = new Error('column q.timestamp_start does not exist');
    colError.code = '42703';
    mockClient.query
      .mockRejectedValueOnce(colError)
      .mockResolvedValueOnce({
        rows: [
          {
            video_id: 'abc123def45',
            title: 'Test Video',
            channel_source: 'Northernlion',
            upload_date: '2026-10-15',
            game_name: 'Balatro',
            total_quotes: '2',
            quotes: [{ text: 'hello world', line_number: 1, timestamp_start: 12.5, timestamp_start_seconds: 12.5 }],
          },
        ],
      });

    const video = await quoteModel.getVideo('abc123def45');

    expect(video.total_quotes).toBe(2);
    expect(mockClient.query).toHaveBeenCalledTimes(2);
    const [retrySql] = mockClient.query.mock.calls[1];
    expect(retrySql).toContain('FROM videos v');
    expect(retrySql).toContain('JOIN quotes q ON q.video_id = v.video_id');
    expect(retrySql).toContain('q.start_s');
  });

  it('search uses fast videos-only page CTE when browsing by game without a searchTerm', async () => {
    mockClient.query.mockResolvedValueOnce({
      rows: [
        {
          video_id: 'abc123def45',
          title: 'Isaac Ep 1',
          upload_date: '2026-05-01',
          channel_source: 'Northernlion',
          total_videos: '10',
          total_quotes: '5000',
          quotes: [],
        },
      ],
    });

    const tenant = configuredTenant() || getTenantById('northernlion');
    const channel = tenant.channels.find(c => c.id !== 'all');
    const res = await quoteModel.search({
      searchTerm: '',
      gameName: 'The Binding of Isaac: Rebirth',
      selectedValue: channel.id,
      year: '2026',
      sortOrder: 'newest',
      page: 1,
      limit: 10,
    });

    expect(res.total).toBe(10);
    expect(res.totalQuotes).toBe(5000);
    const [sql, params] = mockClient.query.mock.calls[0];
    expect(sql).toContain('SUM(v.quote_count) OVER () AS total_quotes');
    expect(sql).toContain('FROM videos v');
    expect(sql).toContain('WHERE v.quote_count > 0 AND v.game_name = $1 AND v.channel_source = $2');
    expect(params).toEqual([
      'The Binding of Isaac: Rebirth',
      channel.dbValue || channel.name,
      '2026-01-01',
      '2027-01-01',
      100,
      0,
      10,
    ]);
  });

  it('search resolves tenant channel dbValue for vinesauce and hivemind and defers to_tsvector/DISTINCT ON to page_raw_hits in v2', async () => {
    const vinesauceTenant = getTenantById('vinesauce');
    const vinesaucePool = {
      connect: vi.fn().mockResolvedValue(mockClient),
    };
    connectSpy.mockRestore();
    mockClient.query.mockResolvedValueOnce({ rows: [] });

    // Temporarily set env var so tenant pool resolves
    process.env.DATABASE_URL_VINESAUCE = 'postgresql://localhost:5432/vinesauce_v2';
    const tenantPool = getPoolForTenant(vinesauceTenant);
    vi.spyOn(tenantPool, 'connect').mockResolvedValue(mockClient);

    await quoteModel.search({
      searchTerm: 'speen moment',
      gameName: 'all',
      selectedValue: 'VINESAUCEfull',
      year: '',
      sortOrder: 'default',
      page: 1,
      limit: 10,
      exactPhrase: true,
      tenant: vinesauceTenant,
    });

    const [sql, params] = mockClient.query.mock.calls[0];
    expect(sql).toContain("q.fts_doc @@ phraseto_tsquery('simple', $1)");
    expect(sql).toContain('v.channel_source = $2');
    expect(sql).toContain('LAG(q.line_number) OVER (PARTITION BY q.video_id ORDER BY q.line_number)');
    expect(sql).toContain('COUNT(*) FILTER (WHERE prev_line IS DISTINCT FROM line_number - 1)');
    expect(sql).toContain('q.start_s');
    expect(sql).toContain('DISTINCT ON (h.video_id, h.run)');
    expect(sql).toContain('ORDER BY h.video_id, h.run, h.in_line DESC, h.line_number');
    expect(sql).toContain("COALESCE(h.text || ' ' || nq.text, h.text)");
    // `to_tsvector` must NEVER run in the inner `ordered`/`video_counts`/`video_window` CTEs
    const beforePageHits = sql.slice(0, sql.indexOf('page_raw_hits AS'));
    expect(beforePageHits).not.toContain('to_tsvector');
    expect(beforePageHits).not.toContain('DISTINCT ON');
    // `page_raw_hits` should reuse materialized `ordered` matches via unique (video_id, line_number) instead of rescanning GIN
    const pageRawHitsCte = sql.slice(sql.indexOf('page_raw_hits AS'), sql.indexOf('page_hits AS'));
    expect(sql).toContain('ordered AS MATERIALIZED');
    expect(pageRawHitsCte).toContain('JOIN ordered o ON o.video_id = p.video_id');
    expect(pageRawHitsCte).not.toContain('q.fts_doc @@');
    expect(params).toEqual(['speen moment', 'vinesaucefull', 100, 0, 10]);
    expect(vinesaucePool).toBeDefined();
  });

  it('defers JOIN videos until after grouping by video_id when no video filters are active', async () => {
    const vinesauceTenant = getTenantById('vinesauce');
    connectSpy.mockRestore();
    mockClient.query.mockResolvedValueOnce({ rows: [] });

    process.env.DATABASE_URL_VINESAUCE = 'postgresql://localhost:5432/vinesauce_v2';
    const tenantPool = getPoolForTenant(vinesauceTenant);
    vi.spyOn(tenantPool, 'connect').mockResolvedValue(mockClient);

    await quoteModel.search({
      searchTerm: 'speen',
      gameName: 'all',
      selectedValue: 'all',
      year: '',
      sortOrder: 'default',
      page: 1,
      limit: 10,
      tenant: vinesauceTenant,
    });

    const [sql] = mockClient.query.mock.calls[0];
    const orderedCte = sql.slice(sql.indexOf('ordered AS'), sql.indexOf('video_counts AS'));
    expect(orderedCte).not.toContain('JOIN videos');
  });

  it('search recounts deduplicated v2 window hits via narrow LAG query without to_tsvector when offset > 0 returns empty', async () => {
    const vinesauceTenant = getTenantById('vinesauce');
    connectSpy.mockRestore();
    mockClient.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ total_videos: '3', total_quotes: '7' }] });

    process.env.DATABASE_URL_VINESAUCE = 'postgresql://localhost:5432/vinesauce_v2';
    const tenantPool = getPoolForTenant(vinesauceTenant);
    vi.spyOn(tenantPool, 'connect').mockResolvedValue(mockClient);

    const res = await quoteModel.search({
      searchTerm: 'cucumber motherfucker',
      gameName: 'all',
      selectedValue: 'all',
      year: '',
      sortOrder: 'newest',
      page: 5,
      limit: 10,
      exactPhrase: true,
      tenant: vinesauceTenant,
    });

    expect(res).toEqual({ data: [], total: 3, totalQuotes: 7, queryTime: null });
    expect(mockClient.query).toHaveBeenCalledTimes(2);
    const [countSql, countParams] = mockClient.query.mock.calls[1];
    expect(countSql).toContain('LAG(q.line_number)');
    expect(countSql).toContain('COUNT(*) FILTER (WHERE prev_line IS DISTINCT FROM line_number - 1)');
    expect(countSql).not.toContain('to_tsvector');
    expect(countSql).not.toContain('DISTINCT ON');
    expect(countParams).toEqual(['cucumber motherfucker']);
  });

  it('short-circuits punctuation-only search terms without touching Postgres', async () => {
    const res = await quoteModel.search({
      searchTerm: '--- ... !!!',
      gameName: 'all',
      selectedValue: 'all',
      year: '',
      sortOrder: 'default',
      page: 1,
      limit: 10,
    });

    expect(res).toEqual({ data: [], total: 0, totalQuotes: 0 });
    expect(mockClient.query).not.toHaveBeenCalled();
  });

  it('caches page 1 results and serves page 2 directly from cached lookahead window video_ids', async () => {
    const vinesauceTenant = getTenantById('vinesauce');
    connectSpy.mockRestore();
    process.env.DATABASE_URL_VINESAUCE = 'postgresql://localhost:5432/vinesauce_v2';
    const tenantPool = getPoolForTenant(vinesauceTenant);
    vi.spyOn(tenantPool, 'connect').mockResolvedValue(mockClient);

    mockClient.query
      // Page 1 full query returning lookahead window of 4 videos (2 pages of limit=2)
      .mockResolvedValueOnce({
        rows: [
          {
            video_id: 'vid00000001',
            title: 'Video 1',
            upload_date: '2026-10-15',
            channel_source: 'vinesaucefull',
            total_videos: '4',
            total_quotes: '9',
            window_video_ids: ['vid00000001', 'vid00000002', 'vid00000003', 'vid00000004'],
            quotes: [{ text: '<b>speen</b>', line_number: 1, timestamp_start: 10, in_line: true }],
          },
          {
            video_id: 'vid00000002',
            title: 'Video 2',
            upload_date: '2026-10-14',
            channel_source: 'vinesaucefull',
            total_videos: '4',
            total_quotes: '9',
            window_video_ids: null,
            quotes: [{ text: '<b>speen</b>', line_number: 2, timestamp_start: 20, in_line: true }],
          },
        ],
      })
      // Page 2 direct-by-video-id query (skips full corpus scan!)
      .mockResolvedValueOnce({
        rows: [
          {
            video_id: 'vid00000003',
            title: 'Video 3',
            upload_date: '2026-10-13',
            channel_source: 'vinesaucefull',
            quotes: [{ text: '<b>speen</b>', line_number: 5, timestamp_start: 30, in_line: true }],
          },
          {
            video_id: 'vid00000004',
            title: 'Video 4',
            upload_date: '2026-10-12',
            channel_source: 'vinesaucefull',
            quotes: [{ text: '<b>speen</b>', line_number: 6, timestamp_start: 40, in_line: true }],
          },
        ],
      });

    const p1 = await quoteModel.search({
      searchTerm: 'Speen',
      sortOrder: 'newest',
      page: 1,
      limit: 2,
      tenant: vinesauceTenant,
    });
    expect(p1.total).toBe(4);
    expect(p1.totalQuotes).toBe(9);
    expect(p1.data.map(v => v.video_id)).toEqual(['vid00000001', 'vid00000002']);
    expect(p1.data[0].window_video_ids).toBeUndefined();

    // Case-insensitive repeat of Page 1 hits in-memory page cache (0 extra DB queries)
    const p1Again = await quoteModel.search({
      searchTerm: '  speen ',
      sortOrder: 'newest',
      page: 1,
      limit: 2,
      tenant: vinesauceTenant,
    });
    expect(p1Again.data.map(v => v.video_id)).toEqual(['vid00000001', 'vid00000002']);
    expect(mockClient.query).toHaveBeenCalledTimes(1);

    // Page 2 hits lookahead window -> runs direct unnest($2::varchar[]) query
    const p2 = await quoteModel.search({
      searchTerm: 'speen',
      sortOrder: 'newest',
      page: 2,
      limit: 2,
      tenant: vinesauceTenant,
    });
    expect(p2.total).toBe(4);
    expect(p2.totalQuotes).toBe(9);
    expect(p2.data.map(v => v.video_id)).toEqual(['vid00000003', 'vid00000004']);
    expect(mockClient.query).toHaveBeenCalledTimes(2);
    const [directSql, directParams] = mockClient.query.mock.calls[1];
    expect(directSql).toContain('FROM unnest($2::varchar[]) WITH ORDINALITY');
    expect(directSql).not.toContain('video_counts');
    expect(directParams).toEqual(['speen', ['vid00000003', 'vid00000004']]);

    // Page 3 is past total (4) -> instant empty response with 0 DB queries!
    const p3 = await quoteModel.search({
      searchTerm: 'speen',
      sortOrder: 'newest',
      page: 3,
      limit: 2,
      tenant: vinesauceTenant,
    });
    expect(p3).toEqual({ data: [], total: 4, totalQuotes: 9, queryTime: null });
    expect(mockClient.query).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent identical cold searches into a single database query', async () => {
    let resolveQuery;
    mockClient.query.mockImplementationOnce(
      () => new Promise((resolve) => { resolveQuery = resolve; })
    );

    const req1 = quoteModel.search({ searchTerm: 'balatro', page: 1, limit: 10 });
    const req2 = quoteModel.search({ searchTerm: 'BALATRO', page: 1, limit: 10 });
    const req3 = quoteModel.search({ searchTerm: '  balatro  ', page: 1, limit: 10 });

    // Wait a microtask for pool.connect() to resolve
    await Promise.resolve();
    await Promise.resolve();
    expect(mockClient.query).toHaveBeenCalledTimes(1);

    resolveQuery({
      rows: [
        {
          video_id: 'abc123def45',
          title: 'Balatro Run',
          upload_date: '2026-09-01',
          channel_source: 'Northernlion',
          total_videos: '1',
          total_quotes: '3',
          window_video_ids: ['abc123def45'],
          quotes: [{ text: '<b>balatro</b>', line_number: 1, timestamp_start: 5 }],
        },
      ],
    });

    const results = await Promise.all([req1, req2, req3]);
    expect(results.every(r => r.total === 1 && r.totalQuotes === 3)).toBe(true);
    expect(mockClient.query).toHaveBeenCalledTimes(1);
  });

  it('applyV2DatabaseSuffix appends _v2 only when USE_V2_DB=true and not already _v2', () => {
    const prev = process.env.USE_V2_DB;
    try {
      delete process.env.USE_V2_DB;
      expect(applyV2DatabaseSuffix('postgresql://user:pass@host:5432/quotes')).toBe(
        'postgresql://user:pass@host:5432/quotes'
      );

      process.env.USE_V2_DB = 'true';
      expect(applyV2DatabaseSuffix('postgresql://user:pass@host:5432/quotes')).toBe(
        'postgresql://user:pass@host:5432/quotes_v2'
      );
      expect(applyV2DatabaseSuffix('postgresql://user:pass@host:5432/quotes_v2')).toBe(
        'postgresql://user:pass@host:5432/quotes_v2'
      );
    } finally {
      if (prev === undefined) delete process.env.USE_V2_DB;
      else process.env.USE_V2_DB = prev;
    }
  });

  it('getArchiveStats aggregates strictly from videos and normalizes dates and numbers', async () => {
    mockClient.query
      .mockResolvedValueOnce({
        rows: [{
          total_videos: '24077',
          total_quotes: '2382903',
          unique_games: '2097',
          total_duration_seconds: '73578300.4',
          oldest_upload: new Date(2010, 8, 22),
          latest_upload: '2026-12-16',
        }],
      })
      .mockResolvedValueOnce({
        rows: [
          { name: 'Northernlion', videos: '22771', quotes: '2028379', duration_seconds: '63703900' },
          { name: 'Librarian', videos: '1306', quotes: '354524', duration_seconds: '9874610' },
        ],
      })
      .mockResolvedValueOnce({
        rows: [{
          average_qpm: 1.944,
          median_qpm: 1.94,
          sample_size: 23800,
          yappiest: {
            video_id: 'sqDdRLGoJqo',
            title: 'Jack Lumber!',
            channel_source: 'Northernlion',
            upload_date: '2013-05-07',
            duration_seconds: 788,
            quote_count: 40,
            qpm: 3.0456,
          },
          quietest: {
            video_id: 'PvyRRFMg3oU',
            title: 'Bloodborne [Episode 29]',
            channel_source: 'Northernlion',
            upload_date: '2018-02-25',
            duration_seconds: 1830,
            quote_count: 22,
            qpm: 0.7213,
          },
        }],
      });

    const stats = await quoteModel.getArchiveStats();

    expect(mockClient.query).toHaveBeenCalledTimes(3);
    for (const [sql] of mockClient.query.mock.calls) {
      expect(sql).toContain('FROM videos');
      expect(sql).not.toContain('FROM quotes');
    }
    expect(stats).toMatchObject({
      totalVideos: 24077,
      totalQuotes: 2382903,
      uniqueGames: 2097,
      totalDurationSeconds: 73578300,
      oldestUpload: '2010-09-22',
      latestUpload: '2026-12-16',
      channels: [
        { name: 'Northernlion', videos: 22771, quotes: 2028379, durationSeconds: 63703900 },
        { name: 'Librarian', videos: 1306, quotes: 354524, durationSeconds: 9874610 },
      ],
      yapometer: {
        averageQuotesPerMinute: 1.94,
        medianQuotesPerMinute: 1.94,
        sampleSize: 23800,
        yappiest: { videoId: 'sqDdRLGoJqo', quotesPerMinute: 3.05, uploadDate: '2013-05-07' },
        quietest: { videoId: 'PvyRRFMg3oU', quotesPerMinute: 0.72, uploadDate: '2018-02-25' },
      },
    });
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });
});
