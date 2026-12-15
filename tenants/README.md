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

Set `DATABASE_URL` for Northernlion and each additional site's named database variable. In shared mode a missing named variable leaves that site's quote database unavailable. Analytics uses the site's quote pool too.

Vite writes a standalone home page and `robots.txt` for the build tenant, defaulting to Northernlion. Express fills the marked HTML sections with the requested site's metadata and public configuration before React loads. Keep those markers in the build. React uses the same configuration for the whole page lifetime. `/api/tenant` exposes the same public fields for diagnostics.

Express renders eligible topics on demand and caches them under `dist/.topics/<tenant-id>/`. The committed allowlist in `utils/topic-allowlist.json` controls which terms qualify. Other topic URLs return HTTP 410.
