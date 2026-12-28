import { expect, test } from 'vitest';
import { buildVideoUrlset } from './sitemap.js';

test('buildVideoUrlset emits Google video sitemap extension tags', () => {
  const xml = buildVideoUrlset([
    {
      loc: 'https://nlquotes.com/video/J0vgWp-vrrU',
      lastmod: '2026-07-05',
      video: {
        thumbnailLoc: 'https://i.ytimg.com/vi/J0vgWp-vrrU/hqdefault.jpg',
        title: 'One & <Two>',
        description: 'Full transcript of "One & <Two>"',
        playerLoc: 'https://www.youtube.com/embed/J0vgWp-vrrU',
        duration: 2289.4,
        publicationDate: '2026-07-05',
      },
    },
  ]);

  expect(xml).toContain('xmlns:video="http://www.google.com/schemas/sitemap-video/1.1"');
  expect(xml).toContain('<video:thumbnail_loc>https://i.ytimg.com/vi/J0vgWp-vrrU/hqdefault.jpg</video:thumbnail_loc>');
  expect(xml).toContain('<video:title>One &amp; &lt;Two&gt;</video:title>');
  expect(xml).toContain('<video:player_loc>https://www.youtube.com/embed/J0vgWp-vrrU</video:player_loc>');
  expect(xml).toContain('<video:duration>2289</video:duration>');
  expect(xml).toContain('<video:publication_date>2026-07-05</video:publication_date>');
});

test('buildVideoUrlset omits invalid or out-of-spec durations', () => {
  const xml = buildVideoUrlset([
    {
      loc: 'https://nlquotes.com/video/abc12345678',
      video: {
        thumbnailLoc: 'https://i.ytimg.com/vi/abc12345678/hqdefault.jpg',
        title: 'Long VOD',
        description: 'Very long VOD',
        playerLoc: 'https://www.youtube.com/embed/abc12345678',
        duration: 40000,
      },
    },
  ]);

  expect(xml).not.toContain('<video:duration>');
});
