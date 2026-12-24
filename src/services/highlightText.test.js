import { describe, it, expect } from 'vitest';
import { parseHighlightedSegments } from './highlightText.js';

describe('parseHighlightedSegments', () => {
  it('fast-paths plain text without HTML tags', () => {
    expect(parseHighlightedSegments('just a plain quote')).toEqual([
      { text: 'just a plain quote', bold: false },
    ]);
  });

  it('parses balanced ts_headline <b> highlights into segments', () => {
    expect(parseHighlightedSegments('he is <b>bald</b> and <b>egg</b>!')).toEqual([
      { text: 'he is ', bold: false },
      { text: 'bald', bold: true },
      { text: ' and ', bold: false },
      { text: 'egg', bold: true },
      { text: '!', bold: false },
    ]);
  });

  it('allows harmless > characters outside tags', () => {
    expect(parseHighlightedSegments('5 > 3 and <b>egg</b>')).toEqual([
      { text: '5 > 3 and ', bold: false },
      { text: 'egg', bold: true },
    ]);
  });

  it('falls back to null (DOMPurify) on any unexpected tag or malformed markup', () => {
    expect(parseHighlightedSegments('<script>alert(1)</script>')).toBeNull();
    expect(parseHighlightedSegments('<b>unclosed')).toBeNull();
    expect(parseHighlightedSegments('</b>unopened')).toBeNull();
    expect(parseHighlightedSegments('<b>nested <b>bold</b></b>')).toBeNull();
    expect(parseHighlightedSegments('a < b and <b>egg</b>')).toBeNull();
  });
});
