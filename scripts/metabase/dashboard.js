import * as search from './search-cards.js';
import * as journey from './journey-cards.js';

const totals = [
  ['Unique visitors', 'count(DISTINCT visitor_hash)'],
  ['Sessions', 'count(DISTINCT session_id)'],
  ['Searches', "count(*) FILTER (WHERE event_type = 'search')"],
  ['Quote plays', "count(*) FILTER (WHERE event_type = 'quote_play')"],
];

const cards = [
  ...totals.map(([name, expression]) => ({
    name, display: 'scalar',
    description: name === 'Unique visitors'
      ? 'Distinct IP and browser combinations across the entire 30-day window.'
      : name + ' over the last 30 days.',
    sql: `SELECT ${expression} AS v FROM analytics_events WHERE created_at >= now() - interval '30 days';`,
  })),
  ...search.CARDS, ...journey.CARDS,
];

const sections = [
  {
    heading: '## Last 30 days', height: 4,
    layout: totals.map(([name], i) => ({ name, row: 1, col: 6 * i, size_x: 6, size_y: 3 })),
  },
  ...search.SECTIONS, ...journey.SECTIONS,
];

export function datasetQuery(database, sql) {
  return {
    'lib/type': 'mbql/query', database,
    stages: [{ 'lib/type': 'mbql.stage/native', native: sql }],
  };
}

export function tenantCards(tenant, database) {
  // Scope every reference, including subqueries and self-joins, before
  // aggregation. Public iframe parameters cannot override this predicate.
  if (!/^[a-z0-9_-]+$/.test(tenant.id)) throw new Error('Invalid tenant id');
  const scope = `WITH analytics_events AS NOT MATERIALIZED (
    SELECT * FROM public.analytics_events
    WHERE tenant_id = '${tenant.id}' AND device IS DISTINCT FROM 'bot'
  )\n`;
  return cards.map(card => ({
    name: `[NLQ/${tenant.id}] ${card.name}`,
    description: card.description,
    display: card.display,
    visualization_settings: card.display === 'bar'
      ? { 'graph.dimensions': [card.dim], 'graph.metrics': [card.metric] } : {},
    dataset_query: datasetQuery(database, scope + card.sql),
  }));
}

export function dashboardTiles(saved) {
  const tiles = [];
  let row = 0;
  let id = -1;
  for (const section of sections) {
    tiles.push({
      id: id--, card_id: null, row, col: 0, size_x: 24, size_y: 1, parameter_mappings: [],
      visualization_settings: {
        virtual_card: { name: null, display: 'text', visualization_settings: {}, dataset_query: {}, archived: false },
        text: section.heading,
      },
    });
    for (const slot of section.layout) {
      const index = cards.findIndex(c => c.name === slot.name);
      const card = saved[index];
      tiles.push({
        id: id--, card_id: card.id, row: row + slot.row, col: slot.col,
        size_x: slot.size_x, size_y: slot.size_y, parameter_mappings: [],
        visualization_settings: { ...card.visualization_settings, 'card.title': slot.name },
      });
    }
    row += section.height;
  }
  return tiles;
}
