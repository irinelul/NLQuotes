# Multi-Tenant Configuration

This application supports multiple tenants, each with their own branding, metadata, texts, and database connections.

## Adding a New Tenant

1. Create a new JSON file in the `tenants/` directory (e.g., `tenants/mytenant.json`)

2. Use the following structure:

```json
{
  "id": "mytenant",
  "name": "My Tenant",
  "displayName": "MyQuotes",
  "hostnames": ["myquotes.com", "www.myquotes.com"],
  
  "branding": {
    "logo": "/mytenant-logo.svg",
    "logoFallback": "/mytenant-logo.png",
    "favicon": "/mytenant-favicon.svg",
    "primaryColor": "#FF5733"
  },
  
  "metadata": {
    "title": "MyQuotes - Search Quotes",
    "description": "Search through thousands of quotes.",
    "keywords": "quotes, search, videos",
    "ogImage": "/mytenant-og.png",
    "siteName": "MyQuotes"
  },
  
  "texts": {
    "searchPlaceholder": "Search quotes...",
    "randomQuotesButton": "Random Quotes",
    "footerText": "Made with passion by a fan",
    "disclaimer": "This site is not affiliated with...",
    "totalQuotesLabel": "Total quotes found:",
    "noResultsMessage": "No quotes found.",
    "loadingMessage": "Loading..."
  },
  
  "channels": [
    { "id": "all", "name": "All Sources" },
    { "id": "channel1", "name": "Channel 1" },
    { "id": "channel2", "name": "Channel 2" }
  ],
  
  "database": {
    "envVar": "MYTENANT_DATABASE_URL",
    "description": "PostgreSQL database for quotes"
  }
}
```

3. Place local images under `public/`. Match the filename and case exactly. The build checks every tenant's logo, fallback, icon, and social image. The first hostname is the canonical domain. Put any wildcard aliases after it.
4. Configure the database variable named by `database.envVar`. Use `dbValue` on a channel when the stored value differs from its display name.
5. Run `npm run build` and restart Express. No client-side tenant registry is needed.

## Running one site

Set `TENANT_ID` in the environment used by both Vite and Express. For example, in PowerShell, with the database URL in `.env`, run

```powershell
$env:TENANT_ID = 'hivemind'
npm run dev
```

`npm run dev` runs the client and server together. The server uses `PORT`, then the pinned tenant's `port`, then `8080`. The Vite proxy follows the same settings unless `VITE_API_PORT` or `API_PORT` is set.

For production, run `npm run build` followed by `npm start`. Docker builds one shared template even when Coolify mounts `TENANT_ID` as a build secret. Set `TENANT_ID` at runtime to select the site. The image defaults to `northernlion`. Express ignores surrounding whitespace, matching quotes and letter case. Unknown IDs stop startup to avoid serving the wrong database.

A pinned deployment uses its configured database URL first and can use `DATABASE_URL` when the named variable is absent.

## Serving several domains from one build

Leave `TENANT_ID` unset or empty at runtime. Forward the original `Host` header and route HTML, `/robots.txt`, and API requests through Express. It checks exact domains before wildcard aliases. Localhost and unrecognized hosts use `northernlion`. Ports, query parameters, and client-supplied tenant headers do not select a site.

Set `DATABASE_URL` for Northernlion and each additional site's named database variable. In shared mode a missing named variable leaves that site's quote database unavailable. Analytics defaults to the same pool.

Vite writes a standalone home page and `robots.txt` for the build tenant, defaulting to Northernlion. Express fills the marked HTML sections with the requested site's metadata and public configuration before React loads. Keep those markers in the build. React uses the same configuration for the whole page lifetime. `/api/tenant` exposes the same public fields for diagnostics.

Express renders eligible topics on demand and caches them under `dist/.topics/<tenant-id>/`. The committed allowlist in `utils/topic-allowlist.json` controls which terms qualify. Other topic URLs return HTTP 410.

## Analytics and Metabase

Each site's `/stats` page shows the last 30 days of usage even without a Metabase link. The collector takes the tenant ID from Express. Changing analytics storage leaves quotes, video lookups and archive statistics in each site's quote database.

### Choose where events go

| Storage | Application settings | Existing Metabase connection |
| --- | --- | --- |
| Site's own quote database (default) | Keep the existing quote URL | `METABASE_DATABASE_ID_HIVEMIND` |
| Separate analytics database for one site | `ANALYTICS_DATABASE_URL_HIVEMIND` | `METABASE_DATABASE_ID_HIVEMIND` |
| Shared analytics database | `ANALYTICS_DATABASE_URL` | `METABASE_DATABASE_ID` |

Replace `HIVEMIND` with the uppercase canonical ID, e.g. `JREQUOTES`, `LTTQUOTES` or `NORTHERNLION`. Automatic selection uses the tenant's analytics URL first, then the shared URL, then the quote database. Only the quote URL follows `USE_V2_DB`.

Set `ANALYTICS_DB_MODE=shared` to require the shared URL or `own` to ignore it. A site can override that choice with `ANALYTICS_DB_MODE_HIVEMIND=own` or its JSON `analytics.mode`. A tenant can also name custom variables with `analytics.envVar` and `analytics.sharedEnvVar`. Missing required URLs disable collection for the affected site.

**For a shared deployment, use a fresh analytics database.** If reusing an existing one, revoke any public links to unfiltered queries against it before collecting another tenant's events. This includes the original NLQuotes dashboard if reusing the Northernlion quote database. Changing a URL alone leaves history in the old database. Copy history before switching the services.

### Initialize PostgreSQL

Run these commands with the same database settings as Express. Commands default to the pinned `TENANT_ID`, or all sites when unpinned. Use `--tenant hivemind` to target one site. Use `--all` only with the full set of site variables.

```sh
npm run analytics:migrate -- --dry-run
npm run analytics:migrate
```

The migration applies 003, 004 and 009 once per distinct URL. It creates tables in an existing PostgreSQL database. Run it as the database owner before deploying to a busy site because index creation can block writes. Express also attempts these migrations on missing tables or columns unless `ANALYTICS_AUTO_MIGRATE=false`. A restricted app role needs access to read and insert events and to read, insert and update the salt.

### Copy the existing Northernlion history

Use the original `DATABASE_URL` (or an explicit `ANALYTICS_SOURCE_URL_NORTHERNLION`) for the source and `ANALYTICS_DATABASE_URL` for the shared destination. Never point a quote URL at the analytics database. Run these commands from a machine that can reach both servers.

```sh
npm run analytics:import -- --dry-run
npm run analytics:import
```

The importer uses a read-only source snapshot and one destination transaction. It copies events with their original timestamps, visitor hashes, session IDs, JSON fields and salts. A unique index on the tenant and original event ID prevents duplicates. A conflicting existing row or salt rolls back the import. The original source tables stay intact. The optional `--initialize` flag applies the schema first when connecting as the destination owner.

Once the first import succeeds, set the shared URL and `ANALYTICS_DB_MODE=shared` in every service. Run the import again after all old writers stop to capture events committed during the switch. New live events have no legacy ID and remain separate. Only Northernlion has an existing analytics history. Other tenants can start empty.

### Connect Metabase

1. Set `METABASE_BASE_URL` to the public instance URL and `METABASE_API_KEY` in the provisioning job. Keep the key and database credentials out of tenant JSON and the browser.
2. Choose the matching Metabase database ID from the table. To register a new PostgreSQL connection instead, set `METABASE_POSTGRES_URL` (shared) or `METABASE_POSTGRES_URL_HIVEMIND` (own) to a read-only connection URL for that same database. Give it SELECT access to `public.analytics_events` only. Registration uses SSL unless the URL specifies `sslmode=disable`. The script reuses connections by name. To change one, update it in Metabase or select a different ID.
3. Preview the mapping offline, sync the dashboards, then review them in Metabase before enabling public links.

```sh
npm run analytics:metabase -- --dry-run
npm run analytics:metabase
npm run analytics:metabase -- --publish
```

4. Set the printed `METABASE_PUBLIC_DASHBOARD_URL_<ID>` variables on the corresponding services and restart Express. Check `/api/tenant` for the expected public link, `/api/stats` for `community.usage` and `/stats` for the embed. An empty URL disables the embed. The variable takes precedence over `metabase.publicDashboardUrl` in JSON. The original Northernlion link is suppressed when switching to a separate analytics URL.

The job manages cards and dashboards named `[NLQ/<id>] …`. Reruns update their SQL and layout. Each query filters by a fixed tenant ID before aggregation, even for an individual database. Keep custom tiles on a different dashboard. Only share the generated public links with site visitors. Access to the full shared database in Metabase allows querying other tenants' rows.

### Unique visitors

The 30-day count uses distinct visitor hashes across the whole window. The hash uses IP and user agent with a persistent site-specific salt. Each tenant has a separate row in `analytics_salt_by_tenant` under `1970-01-01`. The importer retains the original tenant's salt. New tenants get independent random salts. Session IDs expire after 30 minutes of inactivity and do not determine visitor counts. A changed browser or IP can count twice, and people with identical IP and user agent can count once. Historical hashes from daily rotation cannot be deduplicated retroactively.
