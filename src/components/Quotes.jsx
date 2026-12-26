/* eslint-disable react-hooks/set-state-in-effect */
import React, { useState, useEffect } from 'react';
import { TENANT } from '../config/tenant';
import { pauseOtherPlayers, prefetchYouTubeApi } from '../services/youtubeApiLoader';
import { HighlightedQuoteText } from './HighlightedQuoteText';
import { YouTubePlayer } from './YoutubePlayer';
import { FlagModal } from './Modals/FlagModal';
import { backdateTimestamp, formatDate, formatTimestamp } from '../services/dateHelpers';
import query from '../services/quotes';
import { track } from '../services/analytics';
import styles from './Quotes.module.css';

// When browsing by game (no search term), a single video can carry 500-2,000
// quotes. Render the first chunk immediately and progressively expand on scroll
// so large pages mount without blocking the main thread.
const INITIAL_VISIBLE_QUOTES = 60;
const VISIBLE_QUOTES_STEP = 100;

// The video title links to that video's own transcript page (/video/:id,
// server-rendered, so a plain <a> rather than a router Link). These links are
// how people and crawlers get from a search to the transcript pages.
const VideoPageLink = ({ videoId, title }) => {
    const text = title || 'N/A';
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId || '')) return text;
    return (
        <a
            href={`/video/${videoId}`}
            className={styles.videoPageLink}
            title="Full transcript of this video"
            onClick={() => track('video_page_open', { video_id: videoId })}
        >
            {text}
        </a>
    );
};

export const Quotes = ({ quotes = [], searchTerm, totalQuotes = 0, loading = false }) => {
  const [flagging, setFlagging] = useState({});
  const [modalState, setModalState] = useState({
      isOpen: false,
      quote: null,
      videoId: null,
      title: null,
      channel: null,
      timestamp: null,
      lineNumber: null
  });
  const [activeTimestamp, setActiveTimestamp] = useState({ videoId: null, timestamp: null, nonce: 0 });
  const [isMobileView, setIsMobileView] = useState(window.innerWidth <= 768);
  const [visibleCounts, setVisibleCounts] = useState({});

  const getVisibleQuotes = (videoId, list) => {
    if (!Array.isArray(list) || list.length <= INITIAL_VISIBLE_QUOTES) return list || [];
    const limit = visibleCounts[videoId] || INITIAL_VISIBLE_QUOTES;
    return limit >= list.length ? list : list.slice(0, limit);
  };

  const revealMoreQuotes = (videoId, total) => {
    setVisibleCounts((prev) => {
      const current = prev[videoId] || INITIAL_VISIBLE_QUOTES;
      if (current >= total) return prev;
      return { ...prev, [videoId]: Math.min(total, current + VISIBLE_QUOTES_STEP) };
    });
  };

  const handleScrollerScroll = (e, videoId, total) => {
    const el = e.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 160) {
      revealMoreQuotes(videoId, total);
    }
  };

  useEffect(() => {
    setVisibleCounts({});
    if (quotes && quotes.length > 0) {
      // Pre-warm the tiny YouTube IFrame API stub so the first quote click plays immediately
      prefetchYouTubeApi();
    }
  }, [quotes]);

  // Reset active timestamp when quotes change (new search) to prevent old videos from playing
  useEffect(() => {
    // Only reset if we have new quotes and the active timestamp doesn't match any current quote
    if (quotes && quotes.length > 0) {
      const currentVideoIds = new Set(quotes.map(q => q.video_id || (q.quotes && q.quotes[0]?.video_id)).filter(Boolean));
      // If active timestamp is for a video not in current results, reset it
      if (activeTimestamp.videoId && !currentVideoIds.has(activeTimestamp.videoId)) {
        pauseOtherPlayers(null);
        setActiveTimestamp({ videoId: null, timestamp: null, nonce: 0 });
      }
    } else if (quotes && quotes.length === 0 && activeTimestamp.videoId) {
      // If quotes are cleared, reset active timestamp
      pauseOtherPlayers(null);
      setActiveTimestamp({ videoId: null, timestamp: null, nonce: 0 });
    }
  }, [quotes, searchTerm, activeTimestamp.videoId]); // Reset when quotes or searchTerm changes

  // Effect to handle responsive layout
  useEffect(() => {
      const handleResize = () => {
          setIsMobileView(window.innerWidth <= 768);
      };

      window.addEventListener('resize', handleResize);
      return () => window.removeEventListener('resize', handleResize);
  }, []);

  const trackQuoteEvent = (eventType, videoId, seconds, props) => {
      track(eventType, {
          video_id: videoId,
          quote_timestamp: Number.isFinite(Number(seconds)) ? Math.floor(Number(seconds)) : null,
          search_term: searchTerm ? searchTerm.toLowerCase() : null,
          ...(props ? { props } : {})
      });
  };

  // Engagement timing/depth per result set: when results render, remember the
  // moment so the first play can report time-to-first-play, and re-arm the
  // scroll-depth thresholds (each fires once per search).
  const resultsShownAtRef = React.useRef(null);
  const firstPlayFiredRef = React.useRef(false);
  const scrollDepthsFiredRef = React.useRef(new Set());

  useEffect(() => {
      if (quotes && quotes.length > 0) {
          resultsShownAtRef.current = Date.now();
          firstPlayFiredRef.current = false;
          scrollDepthsFiredRef.current = new Set();
      }
  }, [quotes]);

  useEffect(() => {
      if (!quotes || quotes.length === 0) return;
      const onScroll = () => {
          const doc = document.documentElement;
          const scrollable = doc.scrollHeight - window.innerHeight;
          if (scrollable <= 0) return;
          const pct = (window.scrollY / scrollable) * 100;
          for (const depth of [25, 50, 75, 100]) {
              if (pct >= depth && !scrollDepthsFiredRef.current.has(depth)) {
                  scrollDepthsFiredRef.current.add(depth);
                  track('scroll_depth', {
                      search_term: searchTerm ? searchTerm.toLowerCase() : null,
                      props: { depth }
                  });
              }
          }
      };
      window.addEventListener('scroll', onScroll, { passive: true });
      return () => window.removeEventListener('scroll', onScroll);
  }, [quotes, searchTerm]);

  const handleTimestampClick = React.useCallback((videoId, timestamp) => {
      let playProps;
      if (!firstPlayFiredRef.current && resultsShownAtRef.current) {
          firstPlayFiredRef.current = true;
          playProps = { seconds_to_first_play: Math.round((Date.now() - resultsShownAtRef.current) / 1000) };
      }
      track('quote_play', {
          video_id: videoId,
          quote_timestamp: Number.isFinite(Number(timestamp)) ? Math.floor(Number(timestamp)) : null,
          search_term: searchTerm ? searchTerm.toLowerCase() : null,
          ...(playProps ? { props: playProps } : {}),
      });
      // Increment nonce so re-clicking the same timestamp replays it; YouTubePlayer
      // pauses other players without stopping/destroying the active one.
      setActiveTimestamp((prev) => ({ videoId, timestamp, nonce: (prev.nonce || 0) + 1 }));
  }, [searchTerm]);

  // Copies a link that opens this quote on its video's own page:
  // /video/<id>?t=<seconds>. That page shows the quote, plays from it, and
  // gives chat apps and social sites a preview card with the quote in it, so
  // it is the link worth pasting somewhere. The seconds are the line's real
  // start (not the backdated play position) so the page finds the same line.
  const copyMomentLink = (e, videoId, quote) => {
      const button = e.currentTarget;
      const seconds = Math.max(0, Math.floor(Number(quote.timestamp_start) || 0));
      const url = `${window.location.origin}/video/${videoId}?t=${seconds}`;
      trackQuoteEvent('quote_link_copy', videoId, seconds);
      navigator.clipboard.writeText(url).then(() => {
          const originalText = button.innerHTML;
          button.innerHTML = '✓';
          button.classList.add(styles.copied);
          setTimeout(() => {
              button.innerHTML = originalText;
              button.classList.remove(styles.copied);
          }, 1000);
      }).catch(() => {
          window.prompt('Copy this link', url);
      });
  };

  const handleFlagClick = (quote, videoId, title, channel, timestamp, lineNumber) => {
      const cleanQuote = typeof quote === 'string' ? quote.replace(/<[^>]*>/g, '') : quote;
      trackQuoteEvent('quote_flag', videoId, timestamp);
      setModalState({
          isOpen: true,
          quote: cleanQuote,
          videoId,
          title,
          channel,
          timestamp,
          lineNumber
      });
  };

  // Success/error is shown inline by the modal, which closes itself; a
  // rethrow here is what flips it to the error state.
  const handleFlagSubmit = async (reason) => {
      const flagKey = `${modalState.videoId}-${modalState.timestamp}`;
      try {
          setFlagging(prev => ({ ...prev, [flagKey]: true }));
          await query.flagQuote({
              quote: modalState.quote,
              searchTerm,
              timestamp: modalState.timestamp,
              videoId: modalState.videoId,
              title: modalState.title,
              channel: modalState.channel,
              lineNumber: modalState.lineNumber,
              reason
          });
          trackQuoteEvent('flag_submit', modalState.videoId, modalState.timestamp);
      } catch (error) {
          console.error('Error flagging quote:', error);
          throw error;
      } finally {
          setFlagging(prev => ({ ...prev, [flagKey]: false }));
      }
  };

  // Desktop layout
  const renderDesktopLayout = () => {

    return (
      <table className={styles.quotesTable}>
          <thead>
              <tr>
                  <th>Video</th>
                  <th>Quotes with Timestamps</th>
              </tr>
          </thead>
          <tbody>
              {quotes.map((quoteGroup, index) => {
                  const groupTitle = quoteGroup.title || quoteGroup.quotes?.[0]?.title;
                  const groupChannel = quoteGroup.channel_source || quoteGroup.quotes?.[0]?.channel_source || 'N/A';
                  const groupUploadDate = quoteGroup.upload_date || quoteGroup.quotes?.[0]?.upload_date;
                  return (
                  <React.Fragment key={quoteGroup.video_id || `quote-group-${index}`}>
                      <tr className={styles.videoRow}>
                      <td className={styles.videoCell}>
                          <div className={styles.videoInfoContainer}>
                              <div className={styles.videoInfoTitle}>
                                  <VideoPageLink videoId={quoteGroup.video_id} title={groupTitle} />
                              </div>
                              <YouTubePlayer
                                  videoId={quoteGroup.video_id}
                                  timestamp={activeTimestamp.videoId === quoteGroup.video_id ? activeTimestamp.timestamp : null}
                                  playNonce={activeTimestamp.videoId === quoteGroup.video_id ? activeTimestamp.nonce : 0}
                              />
                              <div>
                                  {groupChannel} - {groupUploadDate
                                      ? formatDate(groupUploadDate)
                                      : 'N/A'}
                              </div>
                          </div>
                      </td>
                      <td className={styles.quotesCell}>
                          {(() => {
                              const allQuotes = quoteGroup.quotes || [];
                              const shownQuotes = getVisibleQuotes(quoteGroup.video_id, allQuotes);
                              const remaining = allQuotes.length - shownQuotes.length;
                              return (
                          <div
                              className={`${styles.quotesScroller} ${allQuotes.length > 2 ? styles.scrollable : ''}`}
                              onScroll={remaining > 0 ? (e) => handleScrollerScroll(e, quoteGroup.video_id, allQuotes.length) : undefined}
                          >
                              {shownQuotes.map((quote, qIdx) => (
                                  <div className={`${styles.quoteItem} ${qIdx === shownQuotes.length - 1 && remaining === 0 ? styles.quoteItemLast : ''}`} key={quote.line_number ?? qIdx}>
                                      <button
                                          onClick={() => handleTimestampClick(quoteGroup.video_id, backdateTimestamp(quote.timestamp_start))}
                                          className={styles.quoteItemButton}
                                      >
                                          <HighlightedQuoteText text={quote.text} className={styles.quoteText} />
                                          <span className={styles.quoteTimestamp}>
                                              ({formatTimestamp(backdateTimestamp(quote.timestamp_start))})
                                          </span>
                                      </button>

                                      <div className={styles.actionButtons}>
                                          <button
                                              onClick={(e) => {
                                                  const button = e.currentTarget;
                                                  trackQuoteEvent('quote_copy', quoteGroup.video_id, backdateTimestamp(quote.timestamp_start));
                                                  const textToCopy = quote.text.replace(/<[^>]*>/g, '');
                                                  navigator.clipboard.writeText(textToCopy).then(() => {
                                                      const originalText = button.innerHTML;
                                                      button.innerHTML = '✓';
                                                      button.classList.add(styles.copied);
                                                      setTimeout(() => {
                                                          button.innerHTML = originalText;
                                                          button.classList.remove(styles.copied);
                                                      }, 1000);
                                                  }).catch(() => {});
                                              }}
                                              className={styles.actionButton}
                                              title="Copy quote to clipboard" aria-label="Copy quote to clipboard"
                                          >
                                              📋
                                          </button>

                                          <button
                                              onClick={(e) => copyMomentLink(e, quoteGroup.video_id, quote)}
                                              className={styles.actionButton}
                                              title="Copy a link to this moment" aria-label="Copy a link to this moment"
                                          >
                                              🔗
                                          </button>

                                          <button
                                              onClick={() => {
                                                  trackQuoteEvent('youtube_open', quoteGroup.video_id, backdateTimestamp(quote.timestamp_start));
                                                  window.open(`https://www.youtube.com/watch?v=${quoteGroup.video_id}&t=${Math.floor(backdateTimestamp(quote.timestamp_start))}`, '_blank');
                                              }}
                                              className={styles.actionButton}
                                              title="Open quote in YouTube" aria-label="Open quote in YouTube"
                                          >
                                              ↗
                                          </button>

                                          <button
                                              onClick={() => {
                                                  trackQuoteEvent('tweet_share', quoteGroup.video_id, backdateTimestamp(quote.timestamp_start));
                                                  const videoUrl = `https://youtu.be/${quoteGroup.video_id}?t=${Math.floor(backdateTimestamp(quote.timestamp_start))}`;
                                                  const pageUrl = window.location.href;
                                                  const cleanSearchTerm = (searchTerm || '').replace(/"/g, '').trim();
                                                  const tweetText = !cleanSearchTerm
                                                      ? `Check out this quote: ${videoUrl}\n\nFound on: ${pageUrl}`
                                                      : totalQuotes === 1
                                                          ? `The only quote mentioning "${cleanSearchTerm}": ${videoUrl}\n\nFound on: ${pageUrl}`
                                                          : `Just one of ${totalQuotes} quotes mentioning "${cleanSearchTerm}": ${videoUrl}\n\nSee them all here! ${pageUrl}`;
                                                  window.open(`https://twitter.com/intent/tweet?text=${encodeURIComponent(tweetText)}`, '_blank');
                                              }}
                                              className={styles.actionButton}
                                              title="Share quote on X" aria-label="Share quote on X"
                                          >
                                              𝕏
                                          </button>

                                          <button
                                              onClick={() => handleFlagClick(
                                                  quote.text,
                                                  quoteGroup.video_id,
                                                  groupTitle,
                                                  groupChannel,
                                                  quote.timestamp_start,
                                                  quote.line_number
                                              )}
                                              disabled={flagging[`${quoteGroup.video_id}-${quote.timestamp_start}`]}
                                              className={`${styles.actionButton} ${styles.flagButton}`}
                                              title="Flag quote as invalid" aria-label="Flag quote as invalid"
                                          >
                                              {flagging[`${quoteGroup.video_id}-${quote.timestamp_start}`] ? '⏳' : '🚩'}
                                          </button>
                                      </div>
                                  </div>
                              ))}
                              {remaining > 0 && (
                                  <div className={`${styles.quoteItem} ${styles.quoteItemLast}`}>
                                      <button
                                          type="button"
                                          onClick={() => revealMoreQuotes(quoteGroup.video_id, allQuotes.length)}
                                          className={styles.quoteItemButton}
                                      >
                                          Show more quotes ({remaining} remaining)
                                      </button>
                                  </div>
                              )}
                          </div>
                              );
                          })()}
                      </td>
                  </tr>
                  </React.Fragment>
                  );
              })}
          </tbody>
      </table>
    );
  };

  // Mobile layout
  const renderMobileLayout = () => {

    return (
      <div className={styles.mobileQuotesContainer}>
          {quotes.map((quoteGroup, index) => {
              const groupTitle = quoteGroup.title || quoteGroup.quotes?.[0]?.title;
              const groupChannel = quoteGroup.channel_source || quoteGroup.quotes?.[0]?.channel_source || 'N/A';
              const groupUploadDate = quoteGroup.upload_date || quoteGroup.quotes?.[0]?.upload_date;
              return (
              <React.Fragment key={quoteGroup.video_id || `quote-group-${index}`}>
                  <div className={styles.mobileQuoteGroup}>
                  <div className={styles.mobileVideoTitle}>
                      <VideoPageLink videoId={quoteGroup.video_id} title={groupTitle} />
                  </div>

                  <div className={styles.mobileVideoContainer}>
                      <YouTubePlayer
                          videoId={quoteGroup.video_id}
                          timestamp={activeTimestamp.videoId === quoteGroup.video_id ? activeTimestamp.timestamp : null}
                          playNonce={activeTimestamp.videoId === quoteGroup.video_id ? activeTimestamp.nonce : 0}
                      />
                  </div>

                  <div className={styles.mobileVideoInfo}>
                      {groupChannel} - {groupUploadDate
                          ? formatDate(groupUploadDate)
                          : 'N/A'}
                  </div>

                  {(() => {
                      const allQuotes = quoteGroup.quotes || [];
                      const shownQuotes = getVisibleQuotes(quoteGroup.video_id, allQuotes);
                      const remaining = allQuotes.length - shownQuotes.length;
                      return (
                  <div className={styles.mobileQuotesList}>
                      {shownQuotes.map((quote, qIdx) => (
                          <div className={`${styles.mobileQuoteItem} ${qIdx === shownQuotes.length - 1 && remaining === 0 ? styles.mobileQuoteItemLast : ''}`} key={quote.line_number ?? qIdx}>
                              <button
                                  onClick={() => handleTimestampClick(quoteGroup.video_id, backdateTimestamp(quote.timestamp_start))}
                                  className={styles.mobileQuoteButton}
                              >
                                  <HighlightedQuoteText text={quote.text} className={styles.quoteText} />
                                  <span className={styles.quoteTimestamp}>
                                      ({formatTimestamp(backdateTimestamp(quote.timestamp_start))})
                                  </span>
                              </button>

                              <div className={styles.mobileActionButtons}>
                                  <button
                                      onClick={(e) => {
                                          const button = e.currentTarget;
                                          trackQuoteEvent('quote_copy', quoteGroup.video_id, backdateTimestamp(quote.timestamp_start));
                                          const textToCopy = quote.text.replace(/<[^>]*>/g, '');
                                          navigator.clipboard.writeText(textToCopy).then(() => {
                                              const originalText = button.innerHTML;
                                              button.innerHTML = '✓';
                                              button.classList.add(styles.copied);
                                              setTimeout(() => {
                                                  button.innerHTML = originalText;
                                                  button.classList.remove(styles.copied);
                                              }, 1000);
                                          }).catch(() => {});
                                      }}
                                      className={styles.mobileActionButton}
                                      title="Copy quote to clipboard" aria-label="Copy quote to clipboard"
                                  >
                                      📋
                                  </button>

                                  <button
                                      onClick={(e) => copyMomentLink(e, quoteGroup.video_id, quote)}
                                      className={styles.mobileActionButton}
                                      title="Copy a link to this moment" aria-label="Copy a link to this moment"
                                  >
                                      🔗
                                  </button>

                                  <button
                                      onClick={() => {
                                          trackQuoteEvent('youtube_open', quoteGroup.video_id, backdateTimestamp(quote.timestamp_start));
                                          window.open(`https://www.youtube.com/watch?v=${quoteGroup.video_id}&t=${Math.floor(backdateTimestamp(quote.timestamp_start))}`, '_blank');
                                      }}
                                      className={styles.mobileActionButton}
                                      title="Open quote in YouTube" aria-label="Open quote in YouTube"
                                  >
                                      ↗
                                  </button>

                                  <button
                                      onClick={() => {
                                          trackQuoteEvent('tweet_share', quoteGroup.video_id, backdateTimestamp(quote.timestamp_start));
                                          const videoUrl = `https://youtu.be/${quoteGroup.video_id}?t=${Math.floor(backdateTimestamp(quote.timestamp_start))}`;
                                          const pageUrl = window.location.href;
                                          const cleanSearchTerm = (searchTerm || '').replace(/"/g, '').trim();
                                          const tweetText = !cleanSearchTerm
                                              ? `Check out this quote: ${videoUrl}\n\nFound on: ${pageUrl}`
                                              : totalQuotes === 1
                                                  ? `The only quote mentioning "${cleanSearchTerm}": ${videoUrl}\n\nFound on: ${pageUrl}`
                                                  : `Just one of ${totalQuotes} quotes mentioning "${cleanSearchTerm}": ${videoUrl}\n\nSee them all here! ${pageUrl}`;
                                          window.open(`https://twitter.com/intent/tweet?text=${encodeURIComponent(tweetText)}`, '_blank');
                                      }}
                                      className={styles.mobileActionButton}
                                      title="Share quote on X" aria-label="Share quote on X"
                                  >
                                      𝕏
                                  </button>

                                  <button
                                      onClick={() => handleFlagClick(
                                          quote.text,
                                          quoteGroup.video_id,
                                          groupTitle,
                                          groupChannel,
                                          quote.timestamp_start,
                                          quote.line_number
                                      )}
                                      disabled={flagging[`${quoteGroup.video_id}-${quote.timestamp_start}`]}
                                      className={`${styles.mobileActionButton} ${styles.flagButton}`}
                                      title="Flag quote as invalid" aria-label="Flag quote as invalid"
                                  >
                                      {flagging[`${quoteGroup.video_id}-${quote.timestamp_start}`] ? '⏳' : '🚩'}
                                  </button>
                              </div>
                          </div>
                      ))}
                      {remaining > 0 && (
                          <div className={`${styles.mobileQuoteItem} ${styles.mobileQuoteItemLast}`}>
                              <button
                                  type="button"
                                  onClick={() => revealMoreQuotes(quoteGroup.video_id, allQuotes.length)}
                                  className={styles.mobileQuoteButton}
                              >
                                  Show more quotes ({remaining} remaining)
                              </button>
                          </div>
                      )}
                  </div>
                      );
                  })()}
              </div>
              </React.Fragment>
              );
          })}
      </div>
    );
  };

  return (
      <div>
          {quotes.length > 0 ? (
              <>
                  {isMobileView ? renderMobileLayout() : renderDesktopLayout()}
              </>
          ) : loading ? null : (
              <div className={styles.noQuotes}>
                  {TENANT.texts?.noResultsMessage || 'No quotes found'}
              </div>
          )}
          <FlagModal
              isOpen={modalState.isOpen}
              onClose={() => setModalState(prev => ({ ...prev, isOpen: false }))}
              onSubmit={handleFlagSubmit}
              quote={modalState.quote}
          />
      </div>
  );
};