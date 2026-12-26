/* eslint-disable react-hooks/set-state-in-effect */
import { useState, useEffect, useRef } from 'react';
import { useParams, Link } from 'react-router-dom';
import { HighlightedQuoteText } from './HighlightedQuoteText';
import { YouTubePlayer } from './YoutubePlayer';
import { backdateTimestamp, formatDate, formatTimestamp } from '../services/dateHelpers';
import { describeApiError } from '../services/apiError';
import { prefetchYouTubeApi } from '../services/youtubeApiLoader';
import styles from './TopicPage.module.css';

export const TopicPage = () => {
  const { term } = useParams();
  const [quotes, setQuotes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [totalQuotes, setTotalQuotes] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [limit] = useState(10);
  const [activeTimestamp, setActiveTimestamp] = useState({ videoId: null, timestamp: null, nonce: 0 });

  // Track the previous topic term. A NEW topic clears results (first-load
  // skeleton, no stale cross-topic cards dimmed) while a same-topic page
  // change keeps the previous page mounted and dimmed.
  const prevTermRef = useRef(term);

  useEffect(() => {
    const fetchTopicQuotes = async () => {
      try {
        setLoading(true);
        setError(null);
        const response = await fetch(`/api/topic/${encodeURIComponent(term)}?page=${page}&limit=${limit}`);
        if (!response.ok) {
          // Carry the HTTP status (and any JSON body) so describeApiError can
          // say what actually happened (rate limit vs timeout vs server error).
          const err = new Error('Failed to fetch topic quotes');
          err.status = response.status;
          err.response = { status: response.status, data: await response.json().catch(() => null) };
          throw err;
        }
        const data = await response.json();
        setQuotes(data.data || []);
        setTotalQuotes(data.totalQuotes || 0);
        setTotalPages(data.totalPages || 1);
      } catch (err) {
        console.error('Error fetching topic quotes:', err);
        setError(describeApiError(err, 'load quotes for this topic'));
      } finally {
        setLoading(false);
      }
    };

    if (term) {
      // New topic: previous data belongs to a different query → clear so the
      // first-load skeleton shows (no stale cross-topic results dimmed).
      // Same-topic page change: keep the previous page mounted (dimmed on
      // render) instead of swapping to the skeleton (avoids CLS on paginate).
      if (term !== prevTermRef.current) {
        prevTermRef.current = term;
        setQuotes([]);
        // A new topic must restart at page 1 — otherwise landing on topic B
        // after paginating topic A fetches B's page N (often empty). The
        // setPage re-runs this effect, which then does the fetch.
        if (page !== 1) {
          setPage(1);
          return;
        }
      }
      fetchTopicQuotes();
    }
  }, [term, page, limit]);

  useEffect(() => {
    if (quotes.length > 0) prefetchYouTubeApi();
  }, [quotes.length]);

  const handleTimestampClick = (videoId, timestamp) => {
    setActiveTimestamp((prev) => ({ videoId, timestamp, nonce: (prev.nonce || 0) + 1 }));
  };

  const handlePageChange = (newPage) => {
    setPage(newPage);
    window.scrollTo(0, 0);
  };

  if (loading && quotes.length === 0) {
    return (
      <div className={styles.container}>
        <div className={styles.loadingSection} role="status" aria-live="polite">
          <div className={styles.spinner}></div>
          <p className={styles.loadingText}>Loading quotes about &quot;{term}&quot;...</p>
        </div>
        {/* Skeleton card list reserves the space the real list will fill, so
            the spinner→content swap does not shift the layout. Card count
            matches the page limit so it never under-reserves (grow-shift).
            Decorative. */}
        <div className={styles.quotesList} aria-hidden="true">
          {Array.from({ length: limit }).map((_, i) => (
            <div key={i} className={`${styles.videoCard} ${styles.skeletonCard}`}>
              <div className={styles.skeletonHeader}>
                <div className={`${styles.skeletonLine} ${styles.skeletonShimmer}`} />
                <div className={`${styles.skeletonLine} ${styles.skeletonShimmer}`} />
              </div>
              <div className={`${styles.skeletonPlayer} ${styles.skeletonShimmer}`} />
              <div className={styles.skeletonQuoteSection}>
                <div className={`${styles.skeletonLine} ${styles.skeletonShimmer}`} />
                <div className={`${styles.skeletonLine} ${styles.skeletonShimmer}`} />
                <div className={`${styles.skeletonLine} ${styles.skeletonShimmer}`} />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className={styles.container}>
        <div className={`${styles.loadingSection} ${styles.errorText}`}>
          <p>{error}</p>
          <button 
            onClick={() => window.location.reload()} 
            className={styles.retryButton}
          >
            Try Again
          </button>
        </div>
      </div>
    );
  }

  const decodedTerm = decodeURIComponent(term);

  return (
    <div className={styles.container}>
      {/* Header */}
      <div className={styles.headerSection}>
        <h1 className={styles.pageTitle}>
          Quotes about &quot;{decodedTerm}&quot;
        </h1>
        <p className={styles.pageDescription}>
          Discover memorable moments and quotes featuring &quot;{decodedTerm}&quot;. 
          Click on any timestamp to jump directly to that moment in the video.
        </p>
        <div className={styles.pageMetadata}>
          Found {totalQuotes} quotes across {totalPages} pages
        </div>
      </div>

      {/* Top Pagination */}
      {totalPages > 1 && (
        <div className={styles.paginationContainer}>
          <button
            onClick={() => handlePageChange(page - 1)}
            disabled={page === 1}
            className={styles.paginationButton}
          >
            Previous
          </button>
          
          <span className={styles.paginationText}>
            Page {page} of {totalPages}
          </span>
          
          <button
            onClick={() => handlePageChange(page + 1)}
            disabled={page === totalPages}
            className={styles.paginationButton}
          >
            Next
          </button>
        </div>
      )}

      {/* Quotes List. On pagination (loading with previous data) the previous
          page stays mounted and dims instead of swapping to the full skeleton
          — avoids the height collapse/CLS the skeleton caused mid-pagination.
          First load returns the skeleton above, so reaching here while loading
          always means "refetch with previous data". */}
      {quotes.length > 0 ? (
        <div
          className={loading ? `${styles.quotesList} ${styles.resultsStale}` : styles.quotesList}
          aria-busy={loading}
        >
          {loading && (
            <span role="status" aria-live="polite" className={styles.srOnly}>
              Loading more quotes about &quot;{decodeURIComponent(term)}&quot;...
            </span>
          )}
          {quotes.map((videoGroup) => (
            <div key={videoGroup.video_id} className={styles.videoCard}>
              {/* Video Header */}
              <div className={styles.videoHeader}>
                <h3 className={styles.videoTitle}>
                  {videoGroup.title}
                </h3>
                <div className={styles.videoMetadata}>
                  <span>Channel: {videoGroup.channel_source}</span>
                  <span>Uploaded: {formatDate(videoGroup.upload_date)}</span>
                </div>
              </div>

              {/* Video Player */}
              <div className={styles.playerContainer}>
                <YouTubePlayer
                  videoId={videoGroup.video_id}
                  timestamp={activeTimestamp.videoId === videoGroup.video_id ? activeTimestamp.timestamp : null}
                  playNonce={activeTimestamp.videoId === videoGroup.video_id ? activeTimestamp.nonce : 0}
                />
              </div>

              {/* Quotes List */}
              <div className={styles.quotesSection}>
                <h4 className={styles.quotesHeading}>
                  Quotes featuring &quot;{decodedTerm}&quot; ({videoGroup.quotes.length})
                </h4>
                <div className={styles.quoteItems}>
                  {videoGroup.quotes.map((quote) => (
                    <div key={`${videoGroup.video_id}-${quote.line_number}`} className={styles.quoteItem}>
                      {/* Timestamp Button */}
                      <button
                        onClick={() => handleTimestampClick(videoGroup.video_id, backdateTimestamp(quote.timestamp_start))}
                        className={styles.timestampButton}
                      >
                        {formatTimestamp(backdateTimestamp(quote.timestamp_start))}
                      </button>
                      
                      {/* Quote Text — fast-paths plain text and clean ts_headline <b> tags,
                          falling back to DOMPurify for any other markup. */}
                      <div className={styles.quoteText}>
                        <HighlightedQuoteText text={quote.text} as="p" />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className={styles.emptyState}>
          <p className={styles.emptyText}>
            No quotes found for &quot;{decodedTerm}&quot;. Try a different search term.
          </p>
        </div>
      )}

      {/* Pagination */}
      {totalPages > 1 && (
        <div className={styles.paginationContainer}>
          <button
            onClick={() => handlePageChange(page - 1)}
            disabled={page === 1}
            className={styles.paginationButton}
          >
            Previous
          </button>
          
          <span className={styles.paginationText}>
            Page {page} of {totalPages}
          </span>
          
          <button
            onClick={() => handlePageChange(page + 1)}
            disabled={page === totalPages}
            className={styles.paginationButton}
          >
            Next
          </button>
        </div>
      )}

      {/* Navigation Links */}
      <div className={styles.navigationLinks}>
        <Link
          to="/"
          className={styles.backToSearchButton}
        >
          <svg fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
          </svg>
          Back to Search
        </Link>
      </div>
    </div>
  );
};
