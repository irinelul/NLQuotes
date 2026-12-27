import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTheme } from '../hooks/useTheme';
import { TENANT as tenant, IS_NORTHERNLION } from '../config/tenant';
import quoteService from '../services/quotes';
import {
  buildDurationConversions,
  computeYapBarPercent,
  computeYapDeltaPercent,
  formatDurationShort,
  formatIsoDate,
  formatNumber,
} from '../services/statsHelpers';
import styles from './Stats.module.css';

// Public Metabase dashboard (view-only, aggregate data) embedded in the page.
// Hash params control Metabase's embed chrome: theme follows the site,
// refresh every 30 min.
//
// Sizing — three layers, most reliable wins:
// 1. CSS fallback: a viewport-based height, so the dashboard is usable (it
//    scrolls internally) even if no resize protocol ever connects.
// 2. iframe-resizer handshake (the real fix): Metabase bundles the
//    iframe-resizer *child*, which announces "[iFrameResizerChild]Ready" and
//    then streams its true content height ("[iFrameSizer]id:h:w:type") for
//    every layout change — but only after the parent (us) replies with an
//    init message. Without the reply it stays dormant forever.
// 3. Metabase's own { metabase: { frame: { height } } } message is a trap:
//    the embed body is 100% tall, so it just echoes the iframe's current
//    height back. Treated as grow-only, lowest priority.
const MB_FRAME_ID = 'mb-dashboard';
const MB_RESIZER_INIT = `[iFrameSizer]${MB_FRAME_ID}:8:false:false:32:true:true:null:lowestElement:null:null:0:false:child:scroll:true`;
const MB_TRUSTED_SIZE_TYPES = new Set(['mutationObserver', 'interval', 'size', 'resize', 'resizeObserver']);

const MetabaseDashboard = ({ url, theme, siteName }) => {
  const frameRef = useRef(null);

  useEffect(() => {
    if (!url) return;
    const metabaseOrigin = new URL(url).origin;
    let resizerActive = false;

    const applyHeight = (h) => {
      const height = Math.ceil(parseFloat(h));
      if (height > 0 && frameRef.current) {
        frameRef.current.style.height = `${height}px`;
        frameRef.current.classList.add(styles.dashboardContainerIframeLoaded);
      }
    };

    const sendResizerInit = () => {
      try {
        frameRef.current?.contentWindow?.postMessage(MB_RESIZER_INIT, metabaseOrigin);
      } catch {
        // iframe not ready — a later Ready/retry will cover it
      }
    };

    const onMessage = (e) => {
      if (e.origin !== metabaseOrigin) return;
      if (typeof e.data === 'string') {
        if (e.data === '[iFrameResizerChild]Ready') {
          sendResizerInit();
        } else if (e.data.startsWith('[iFrameSizer]')) {
          const [id, height, , type] = e.data.slice('[iFrameSizer]'.length).split(':');
          if (id === MB_FRAME_ID) {
            resizerActive = true;
            if (MB_TRUSTED_SIZE_TYPES.has(type)) applyHeight(height);
          }
        }
        return;
      }
      const height = e.data?.metabase?.frame?.height;
      if (!resizerActive && height > 0 && frameRef.current
          && height > frameRef.current.getBoundingClientRect().height + 20) {
        applyHeight(height);
      }
    };

    const retryTimers = [];
    const onFrameLoad = () => {
      [300, 1500, 4000].forEach((ms) => {
        retryTimers.push(setTimeout(() => { if (!resizerActive) sendResizerInit(); }, ms));
      });
    };
    const frame = frameRef.current;
    frame?.addEventListener('load', onFrameLoad);

    let lastWidth = window.innerWidth;
    let resizeTimer;
    const onResize = () => {
      if (window.innerWidth === lastWidth) return;
      lastWidth = window.innerWidth;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (!frameRef.current) return;
        if (resizerActive) {
          try {
            frameRef.current.contentWindow?.postMessage('[iFrameSizer]resize', metabaseOrigin);
          } catch {
            // ignore — next content mutation will re-report anyway
          }
        } else {
          frameRef.current.style.height = '';
        }
      }, 250);
    };

    window.addEventListener('message', onMessage);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('message', onMessage);
      window.removeEventListener('resize', onResize);
      frame?.removeEventListener('load', onFrameLoad);
      retryTimers.forEach(clearTimeout);
      clearTimeout(resizeTimer);
    };
  }, [url]);

  if (!url) return null;
  const hash = `#refresh=1800&bordered=false&titled=false${theme === 'dark' ? '&theme=night' : ''}`;
  return (
    <section className={styles.dashboardSection}>
      <div className={styles.dashboardHeader}>
        <h2 className={styles.sectionHeading}>Usage dashboard</h2>
        <span className={styles.sectionNote}>Anonymous, aggregate traffic from Metabase (refreshes every 30 min)</span>
      </div>
      <div className={styles.metabaseFrame}>
        <iframe
          ref={frameRef}
          key={`metabase-${theme}`}
          src={`${url}${hash}`}
          title={`${siteName} Usage Dashboard`}
          sandbox="allow-scripts allow-same-origin allow-popups"
          loading="eager"
          referrerPolicy="no-referrer"
          className={styles.dashboardContainerIframe}
        />
      </div>
    </section>
  );
};

const formatDelta = (delta) => {
  if (delta == null) return '';
  if (delta > 0) return `+${delta}%`;
  return `${delta}%`.replace('-', '−');
};

const Stats = () => {
  const { theme } = useTheme();
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const metabaseUrl = tenant?.metabase?.publicDashboardUrl || null;
  const siteName = tenant.metadata?.siteName || tenant.displayName;
  const logoSrc = tenant.branding?.logo || tenant.branding?.logoFallback || null;

  useEffect(() => {
    const controller = new AbortController();
    quoteService.getStats({ signal: controller.signal })
      .then((data) => {
        setStats(data);
        setError(null);
      })
      .catch((err) => {
        if (err.name === 'CanceledError' || err.code === 'ERR_CANCELED') return;
        setError(err.message || 'Could not load archive statistics.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  const totalHours = stats ? stats.totalDurationSeconds / 3600 : 0;
  const conversions = stats
    ? buildDurationConversions(stats.totalDurationSeconds, { isNorthernlion: IS_NORTHERNLION })
    : [];
  const hasLibrarian = IS_NORTHERNLION && stats?.channels?.some((c) => c.name === 'Librarian');
  const yap = stats?.yapometer;
  const maxYap = Math.max(
    Number(yap?.yappiest?.quotesPerMinute) || 0,
    Number(yap?.medianQuotesPerMinute) || 0,
    Number(yap?.quietest?.quotesPerMinute) || 0,
  );
  const lowPos = yap?.quietest ? computeYapBarPercent(yap.quietest.quotesPerMinute, maxYap) : 0;
  const medPos = yap?.medianQuotesPerMinute ? computeYapBarPercent(yap.medianQuotesPerMinute, maxYap) : 50;
  const highPos = yap?.yappiest ? computeYapBarPercent(yap.yappiest.quotesPerMinute, maxYap) : 100;
  const community = stats?.community;

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <Link to="/" className={styles.brandLink} aria-label={`${siteName} home`}>
            {logoSrc && <img src={logoSrc} alt="" className={styles.brandLogo} />}
            <span className={styles.brandName}>{siteName}</span>
          </Link>
          <span className={styles.crumbSep} aria-hidden="true">/</span>
          <h1 className={styles.pageTitle}>Stats</h1>
          {stats?.latestUpload && (
            <span className={styles.dateRange}>
              {formatIsoDate(stats.oldestUpload)} – {formatIsoDate(stats.latestUpload)}
            </span>
          )}
        </div>
        <Link to="/" className={styles.backLink}>← Back to search</Link>
      </header>

      {loading && (
        <p className={styles.statusText}>Loading archive stats…</p>
      )}

      {!loading && error && (
        <p className={styles.errorText}>{error}</p>
      )}

      {!loading && stats && (
        <>
          <section className={styles.totalsBand} aria-label="Archive totals">
            <dl className={styles.totalsRow}>
              <div className={styles.totalItem}>
                <dt>Videos</dt>
                <dd>{formatNumber(stats.totalVideos)}</dd>
              </div>
              <div className={styles.totalItem}>
                <dt>Quotes</dt>
                <dd>{formatNumber(stats.totalQuotes)}</dd>
              </div>
              <div className={styles.totalItem}>
                <dt>Hours</dt>
                <dd>{formatNumber(totalHours)}</dd>
              </div>
              <div className={styles.totalItem}>
                <dt>Games</dt>
                <dd>{formatNumber(stats.uniqueGames)}</dd>
              </div>
            </dl>

            {stats.channels?.length > 1 && (
              <p className={styles.channelLine}>
                {stats.channels.map((ch, idx) => (
                  <span key={ch.name}>
                    {idx > 0 && <span className={styles.dot}> · </span>}
                    <strong>{ch.name}</strong> {formatNumber(ch.videos)}
                    {ch.durationSeconds > 0 && ` (${formatNumber(ch.durationSeconds / 3600)} hrs)`}
                    {hasLibrarian && ch.name === 'Librarian' && '*'}
                  </span>
                ))}
                {hasLibrarian && (
                  <span className={styles.inlineFootnote}>
                    {' '}— *includes some older NLSS VODs hosted on other channels
                  </span>
                )}
              </p>
            )}
          </section>

          {conversions.length > 0 && (
            <section className={styles.band}>
              <div className={styles.bandLabelCol}>
                <h2 className={styles.sectionHeading}>That&apos;s roughly</h2>
              </div>
              <dl className={styles.equivGrid}>
                {conversions.map((item) => (
                  <div key={item.id} className={styles.equivItem}>
                    <dd className={styles.equivValue}>{item.value}</dd>
                    <dt className={styles.equivLabel}>
                      {item.label}
                      <span className={styles.equivDetail}>{item.detail}</span>
                    </dt>
                  </div>
                ))}
              </dl>
            </section>
          )}

          {yap && (yap.yappiest || yap.quietest) && (
            <section className={styles.band}>
              <div className={styles.bandLabelCol}>
                <h2 className={styles.sectionHeading}>Yap-o-Meter</h2>
                <p className={styles.bandHint}>
                  Quotes per minute on 10+ min videos (outlier transcription batches excluded).
                </p>
              </div>
              <div className={styles.yapContent}>
                <div className={styles.spectrum} aria-hidden="true">
                  <div className={styles.spectrumTrack} />
                  <div
                    className={styles.spectrumSpan}
                    style={{ left: `${lowPos}%`, width: `${Math.max(2, highPos - lowPos)}%` }}
                  />
                  <span className={`${styles.tick} ${styles.tickLow}`} style={{ left: `${lowPos}%` }} />
                  <span className={`${styles.tick} ${styles.tickMed}`} style={{ left: `${medPos}%` }} />
                  <span className={`${styles.tick} ${styles.tickHigh}`} style={{ left: `${highPos}%` }} />
                </div>

                <div className={styles.spectrumLabels}>
                  {yap.quietest && (
                    <span className={styles.spectrumLabel} style={{ left: `${lowPos}%` }}>
                      {formatNumber(yap.quietest.quotesPerMinute, { decimals: 2 })}/min
                    </span>
                  )}
                  <span className={`${styles.spectrumLabel} ${styles.medianLabel}`} style={{ left: `${medPos}%` }}>
                    median {formatNumber(yap.medianQuotesPerMinute, { decimals: 2 })}/min
                  </span>
                  {yap.yappiest && (
                    <span className={styles.spectrumLabelEnd}>
                      {formatNumber(yap.yappiest.quotesPerMinute, { decimals: 2 })}/min
                    </span>
                  )}
                </div>

                <div className={styles.yapPair}>
                  {yap.quietest && (
                    <div className={styles.yapEntry}>
                      <div className={styles.yapEntryHead}>
                        <span className={styles.yapRole}>Most locked-in</span>
                        <span className={styles.yapStat}>
                          {formatDelta(computeYapDeltaPercent(yap.quietest.quotesPerMinute, yap.medianQuotesPerMinute))}
                        </span>
                      </div>
                      <a href={`/video/${encodeURIComponent(yap.quietest.videoId)}`} className={styles.videoLink}>
                        {yap.quietest.title}
                      </a>
                      <span className={styles.videoMeta}>
                        {formatIsoDate(yap.quietest.uploadDate)} · {formatDurationShort(yap.quietest.durationSeconds)} · {formatNumber(yap.quietest.quoteCount)} quotes
                      </span>
                    </div>
                  )}

                  {yap.yappiest && (
                    <div className={styles.yapEntry}>
                      <div className={styles.yapEntryHead}>
                        <span className={styles.yapRole}>Yappiest</span>
                        <span className={`${styles.yapStat} ${styles.yapStatHigh}`}>
                          {formatDelta(computeYapDeltaPercent(yap.yappiest.quotesPerMinute, yap.medianQuotesPerMinute))}
                        </span>
                      </div>
                      <a href={`/video/${encodeURIComponent(yap.yappiest.videoId)}`} className={styles.videoLink}>
                        {yap.yappiest.title}
                      </a>
                      <span className={styles.videoMeta}>
                        {formatIsoDate(yap.yappiest.uploadDate)} · {formatDurationShort(yap.yappiest.durationSeconds)} · {formatNumber(yap.yappiest.quoteCount)} quotes
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </section>
          )}

          {!metabaseUrl && community?.usage && (
            <section className={styles.totalsBand} aria-label="Site usage">
              <div className={styles.dashboardHeader}>
                <h2 className={styles.sectionHeading}>Site usage over the last {community.windowDays} days</h2>
                <span className={styles.sectionNote}>Visitors are estimated from IP and browser combinations.</span>
              </div>
              <dl className={styles.totalsRow}>
                {Object.entries({ visitors: 'Unique visitors', sessions: 'Sessions', searches: 'Searches', plays: 'Quote plays' })
                  .map(([key, label]) => (
                    <div className={styles.totalItem} key={key}>
                      <dt>{label}</dt>
                      <dd>{formatNumber(community.usage[key])}</dd>
                    </div>
                  ))}
              </dl>
            </section>
          )}

          {community && (community.mostPlayedVideo || community.unansweredSearches?.length > 0) && (
            <section className={styles.band}>
              <div className={styles.bandLabelCol}>
                <h2 className={styles.sectionHeading}>Last {community.windowDays} days</h2>
              </div>
              <div className={styles.communityPair}>
                {community.mostPlayedVideo && (
                  <div className={styles.communityCol}>
                    <h3 className={styles.subHeading}>Most-played video</h3>
                    <a
                      href={`/video/${encodeURIComponent(community.mostPlayedVideo.videoId)}`}
                      className={styles.videoLink}
                    >
                      {community.mostPlayedVideo.title}
                    </a>
                    <span className={styles.videoMeta}>
                      {formatNumber(community.mostPlayedVideo.plays)} plays
                      {community.mostPlayedVideo.channel ? ` · ${community.mostPlayedVideo.channel}` : ''}
                    </span>
                  </div>
                )}

                {community.unansweredSearches?.length > 0 && (
                  <div className={styles.communityCol}>
                    <h3 className={styles.subHeading}>Searched, zero results</h3>
                    <ul className={styles.missList}>
                      {community.unansweredSearches.map((item) => (
                        <li key={item.term} className={styles.missRow}>
                          <Link to={`/?q=${encodeURIComponent(item.term)}`} className={styles.missLink}>
                            {item.term}
                          </Link>
                          <span className={styles.missCount}>{formatNumber(item.searches)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </section>
          )}
        </>
      )}

      {metabaseUrl && (
        <MetabaseDashboard url={metabaseUrl} theme={theme} siteName={siteName} />
      )}
    </div>
  );
};

export default Stats;
