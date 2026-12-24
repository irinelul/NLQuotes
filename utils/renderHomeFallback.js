// Shared homepage copy for non-JavaScript readers and /llms.txt.

import { archiveLabels, escapeHtml } from './tenantPage.js';

function siteFacts(tenant) {
  const siteName = tenant?.metadata?.siteName || tenant?.displayName || 'Quotes';
  const creator = tenant?.name || '';
  const description = tenant?.metadata?.description || 'Search through quotes and moments from videos.';
  const disclaimer = tenant?.texts?.disclaimer || '';
  return { siteName, creator, description, disclaimer, archive: archiveLabels(tenant) };
}

function howItWorks(creator) {
  const whose = creator ? `${creator} videos` : 'the videos';
  return `Type a word or phrase to find every moment it was said in ${whose}. `
    + 'Each result shows the quote, the video it comes from, and a timestamp link that opens the video at that moment.';
}

// Optional archive links come from the tenant’s cached video index.
export function renderHomeFallbackHtml(tenant, siteBaseUrl, { latest = [], games = [] } = {}) {
  const { siteName, creator, description, disclaimer, archive } = siteFacts(tenant);
  const heading = creator ? `${siteName} - search ${creator} quotes` : siteName;

  const latestHtml = latest.length ? `
  <h2>Latest ${creator ? `${escapeHtml(creator)} ` : ''}video transcripts</h2>
  <ul>${latest.map((v) => `
    <li><a href="${siteBaseUrl}/video/${encodeURIComponent(v.videoId)}">${escapeHtml(v.title || 'Untitled video')}</a></li>`).join('')}
  </ul>` : '';

  const gamesHtml = archive.enabled && games.length ? `
  <h2>Most covered ${escapeHtml(archive.plural)}</h2>
  <ul>${games.map((g) => `
    <li><a href="${siteBaseUrl}/videos/game/${encodeURIComponent(g.slug)}">${escapeHtml(g.name)}</a> (${Number(g.count).toLocaleString('en-US')} videos)</li>`).join('')}
  </ul>` : '';

  return `<main class="home-fallback">
  <h1>${escapeHtml(heading)}</h1>
  <p>${escapeHtml(description)}</p>
  <p>${escapeHtml(howItWorks(creator))}</p>
  <ul>
    <li><a href="${siteBaseUrl}/videos">All videos, newest first</a></li>
    ${archive.enabled ? `<li><a href="${siteBaseUrl}/videos/games">Videos by ${escapeHtml(archive.label)}</a></li>` : ''}
    <li><a href="${siteBaseUrl}/stats">Site statistics</a></li>
  </ul>${latestHtml}${gamesHtml}
  ${disclaimer ? `<p><small>${escapeHtml(disclaimer)}</small></p>` : ''}
</main>`;
}

// https://llmstxt.org — a plain-Markdown summary of the site for language models.
export function renderLlmsTxt(tenant, siteBaseUrl) {
  const { siteName, creator, description, disclaimer, archive } = siteFacts(tenant);
  const lines = [
    `# ${siteName}`,
    '',
    `> ${description}`,
    '',
    howItWorks(creator),
    '',
    `To search, open ${siteBaseUrl}/search?q=<words> in a browser. Results are rendered client-side.`,
    `Every video also has a server-rendered page at ${siteBaseUrl}/video/<youtube-video-id> with its transcript quotes and timestamps.`,
  ];
  if (disclaimer) lines.push('', disclaimer);
  lines.push(
    '',
    '## Pages',
    '',
    `- [Search](${siteBaseUrl}/): search every quote`,
    `- [Videos](${siteBaseUrl}/videos): all indexed videos, newest first, with links to each month`,
    ...(archive.enabled ? [`- [${archive.title}](${siteBaseUrl}/videos/games): videos grouped by ${archive.label}`] : []),
    `- [Stats](${siteBaseUrl}/stats): usage statistics`,
    `- [Sitemap](${siteBaseUrl}/sitemap.xml): every indexable URL`,
    '',
  );
  return lines.join('\n');
}
