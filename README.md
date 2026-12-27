<p align="center">
  <img src="public/nlquotes/nlquotes.svg" width="80" alt="NLQuotes logo">
</p>

<h1 align="center">NLQuotes</h1>

<p align="center">
  Find a line you remember and jump to the moment it was said on YouTube.
</p>

<p align="center">
  <a href="https://nlquotes.com/">Search quotes</a> ·
  <a href="https://nlquotes.com/videos">Browse transcripts</a> ·
  <a href="#local-development">Run locally</a> ·
  <a href="tenants/README.md">Configure a tenant</a>
</p>

## Find a quote

Try [`egg pog`](https://nlquotes.com/search?q=egg%20pog) to find both words in any order, or [`"egg pog"`](https://nlquotes.com/search?q=%22egg%20pog%22) to search for the phrase. Narrow the results by channel, year, or game. Select a timestamp to play the clip, or open the video title to read the full transcript.

If you remember the video better than the quote, browse [by game](https://nlquotes.com/videos/games) or [by upload month](https://nlquotes.com/videos). Transcripts are machine-generated. Use the flag beside a quote to report a transcription error.

## Local development

Use **Node.js 24** and npm. From the repository root, install the locked dependencies, including the build tools.

```sh
npm ci --include=dev
```

**Working on the UI without a database?** Run `npm run dev:client` and open the URL Vite prints. You can check the layout, branding, and client-side routes. Search, game lists, and server-rendered transcripts need the backend.

### Run the full site

Create a `.env` file in the repository root. Replace the example connection string with one for a populated PostgreSQL database.

```dotenv
TENANT_ID=northernlion
PORT=8080
DATABASE_URL=postgresql://user:password@localhost:5432/quotes
```

```sh
npm run dev
```

Open the Vite URL for the React app. Vite forwards `/api` requests to Express. With the settings above, check [the selected tenant](http://localhost:8080/api/tenant) and [database connectivity](http://localhost:8080/api/health) directly on Express.

### Database requirements

This repository serves existing transcripts. It includes neither a transcript dump nor the ingestion pipeline. **Running the migrations alone won’t give you a searchable database.**

- [`videos`](migrations/006_v2_normalized_schema.sql) stores one row per video, including its channel, upload date, game, and quote count.
- `quotes` stores transcript lines joined by `video_id`. [The search queries](models/postgres.js) use `text`, `line_number`, and a PostgreSQL `fts_doc` search vector. They support both the original `timestamp_start`, `timestamp_start_seconds`, and `timestamp_end_seconds` columns and the newer `start_s` and `end_s` layout.
- In-house analytics defaults to the site's quote database. [Configure shared or dedicated analytics and Metabase](tenants/README.md#analytics-and-metabase) for the Stats page.

## Sites and tenants

A tenant is a site with its own domain, branding, channel filters, and quote database. All six sites share the same React bundle. Express selects the site and embeds its public settings in the HTML before React starts.

| Site | `TENANT_ID` | Database variable |
| --- | --- | --- |
| [NLQuotes](tenants/northernlion.json) | `northernlion` | `DATABASE_URL` |
| [Ceva Mărunt Quotes](tenants/cevamarunt.json) | `cevamarunt` | `DATABASE_URL_CEVAMARUNT` |
| [HiveQuotes](tenants/hivemind.json) | `hivemind` | `DATABASE_URL_HIVEMIND` |
| [JREQuotes](tenants/jrequotes.json) | `jrequotes` | `DATABASE_URL_JRE` |
| [LTTQuotes](tenants/lttquotes.json) | `lttquotes` | `DATABASE_URL_LTT` |
| [Vinesauce](tenants/vinesauce.json) | `vinesauce` | `DATABASE_URL_VINESAUCE` |

**One site per deployment** — Set `TENANT_ID` to the site’s ID. Express checks its named database variable first and falls back to `DATABASE_URL`.

Existing deployments can keep `TENANT_ID=nlquotes` or `TENANT_ID=hivequotes`. The API returns the canonical IDs `northernlion` and `hivemind` respectively.

**Several domains on one server** — Set `TENANT_ID` to an empty string at runtime and preserve the original `Host` header at the reverse proxy. Set `DATABASE_URL` for Northernlion and a separate named URL for every other site you serve. Unknown hosts resolve to Northernlion.

See the [tenant guide](tenants/README.md) to add a site, change assets, or configure ports.

## Build and deploy

```sh
npm run lint
npm test -- --run
npm run build
npm start
```

Lint and unit tests run without a live database. The build validates every tenant’s local images and writes the site to `dist/`. Use `npm start` to check the full site, including `/videos`, `/video/<youtube-id>`, and `/sitemap.xml`. `npm run preview` serves only the static build.

### Docker and Coolify

1. Build from the repository root using the [Dockerfile](Dockerfile). The image defaults to `TENANT_ID=northernlion` and `PORT=8080`.
2. Set the tenant and database variables at runtime. Match the service’s internal port to `PORT`. The image starts Express directly.
3. On each domain, check `/api/tenant` for the expected `id` and `/api/health` for `"healthy": true`. Run a search and open a transcript to verify the data belongs to that site.

For quote reports and feedback, set `DISCORD_WEBHOOK_URL` at runtime. The Stats page shows 30-day usage totals until a public dashboard is configured. See the [analytics deployment guide](tenants/README.md#analytics-and-metabase).
