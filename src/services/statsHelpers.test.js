import { describe, it, expect } from 'vitest';
import {
  buildDurationConversions,
  computeYapBarPercent,
  computeYapDeltaPercent,
  formatDurationShort,
  formatIsoDate,
  formatNumber,
} from './statsHelpers.js';

describe('statsHelpers', () => {
  it('formats YYYY-MM-DD dates without timezone shift', () => {
    expect(formatIsoDate('2026-12-16')).toBe('Dec 16, 2026');
    expect(formatIsoDate('2010-09-22T00:00:00Z')).toBe('Sep 22, 2010');
    expect(formatIsoDate(null)).toBe('');
    expect(formatIsoDate('not-a-date')).toBe('not-a-date');
  });

  it('formats short durations cleanly', () => {
    expect(formatDurationShort(0)).toBe('0s');
    expect(formatDurationShort(45)).toBe('45s');
    expect(formatDurationShort(788)).toBe('13m');
    expect(formatDurationShort(3600)).toBe('1h');
    expect(formatDurationShort(3872)).toBe('1h 04m');
  });

  it('formats numbers with separators and decimals', () => {
    expect(formatNumber(24077)).toBe('24,077');
    expect(formatNumber(1.944, { decimals: 2 })).toBe('1.94');
    expect(formatNumber(Number.NaN)).toBe('0');
  });

  it('builds playful duration conversions for NL and generic tenants', () => {
    const nl = buildDurationConversions(73578300, { isNorthernlion: true });
    expect(nl).toHaveLength(4);
    expect(nl[0]).toMatchObject({ id: 'years', value: '2.33', label: 'nonstop years' });
    expect(nl[3]).toMatchObject({ id: 'flights', label: 'Vancouver ↔ Tokyo' });

    const generic = buildDurationConversions(73578300, { isNorthernlion: false });
    expect(generic[3]).toMatchObject({ id: 'orbits', label: 'ISS orbits' });

    // Under 1 year switches the first card to nonstop days.
    const short = buildDurationConversions(3600 * 240);
    expect(short[0]).toMatchObject({ value: '10.0', label: 'nonstop days' });

    expect(buildDurationConversions(0)).toEqual([]);
  });

  it('computes yap delta and bar width safely', () => {
    expect(computeYapDeltaPercent(3.05, 1.94)).toBe(57);
    expect(computeYapDeltaPercent(0.72, 1.94)).toBe(-63);
    expect(computeYapDeltaPercent(1.5, 0)).toBeNull();

    expect(computeYapBarPercent(3.05, 3.05)).toBe(100);
    expect(computeYapBarPercent(0.01, 10)).toBe(8);
    expect(computeYapBarPercent(1, 0)).toBe(8);
  });
});
