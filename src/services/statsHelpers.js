const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const HOURS_PER_YEAR = 8765.8125;
const HOURS_PER_WORK_YEAR = 40 * 52;
const HOURS_PER_LOTR_EXTENDED = 686 / 60; // 11h 26m
const HOURS_PER_YVR_TYO_ROUNDTRIP = 19.5;
const HOURS_PER_ISS_ORBIT = 93 / 60;

/**
 * Format a plain YYYY-MM-DD string as "Dec 16, 2026" without timezone drift.
 */
export function formatIsoDate(value) {
  if (!value || typeof value !== 'string') return '';
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return value;
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  const month = MONTHS[monthIdx];
  if (!month) return value;
  return `${month} ${day}, ${year}`;
}

/**
 * Format a duration in seconds as a compact label like "1h 04m" or "13m".
 */
export function formatDurationShort(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${String(minutes).padStart(2, '0')}m` : `${hours}h`;
  }
  if (minutes > 0) return `${minutes}m`;
  return `${secs}s`;
}

/**
 * Format a numeric value cleanly with locale separators and optional decimals.
 */
export function formatNumber(value, { decimals = 0 } = {}) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '0';
  return num.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/**
 * Turn total indexed footage (seconds) into four playful scale comparisons.
 */
export function buildDurationConversions(totalDurationSeconds, { isNorthernlion = false } = {}) {
  const totalHours = Math.max(0, Number(totalDurationSeconds) || 0) / 3600;
  if (totalHours <= 0) return [];

  const years = totalHours / HOURS_PER_YEAR;
  const workYears = totalHours / HOURS_PER_WORK_YEAR;
  const lotr = totalHours / HOURS_PER_LOTR_EXTENDED;

  const fourth = isNorthernlion
    ? {
        id: 'flights',
        value: formatNumber(totalHours / HOURS_PER_YVR_TYO_ROUNDTRIP),
        label: 'Vancouver ↔ Tokyo',
        detail: 'round-trip flights (~19.5 hrs each)',
      }
    : {
        id: 'orbits',
        value: formatNumber(totalHours / HOURS_PER_ISS_ORBIT),
        label: 'ISS orbits',
        detail: 'trips around Earth (~93 min each)',
      };

  return [
    {
      id: 'years',
      value: years >= 1 ? formatNumber(years, { decimals: 2 }) : formatNumber(totalHours / 24, { decimals: 1 }),
      label: years >= 1 ? 'nonstop years' : 'nonstop days',
      detail: 'watching 24/7 with zero sleep',
    },
    {
      id: 'work-years',
      value: formatNumber(workYears, { decimals: workYears >= 100 ? 0 : 1 }),
      label: 'work-years',
      detail: 'as a full-time 40 hr/wk job',
    },
    {
      id: 'lotr',
      value: formatNumber(lotr),
      label: 'LOTR trilogies',
      detail: 'extended editions back-to-back',
    },
    fourth,
  ];
}

/**
 * Signed percentage difference vs the corpus median quotes/min.
 */
export function computeYapDeltaPercent(qpm, medianQpm) {
  const value = Number(qpm);
  const median = Number(medianQpm);
  if (!Number.isFinite(value) || !Number.isFinite(median) || median <= 0) return null;
  return Math.round(((value - median) / median) * 100);
}

/**
 * Normalized meter bar width in [8, 100] so even the quietest video stays visible.
 */
export function computeYapBarPercent(qpm, maxQpm) {
  const value = Number(qpm);
  const max = Number(maxQpm);
  if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return 8;
  return Math.max(8, Math.min(100, Math.round((value / max) * 100)));
}
