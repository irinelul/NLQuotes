/* eslint-disable react-hooks/set-state-in-effect */
import { useState, useEffect, useRef, lazy, Suspense } from 'react';
import query from './services/quotes';
import { track } from './services/analytics';
import { describeApiError } from './services/apiError';
import { useNavigate, Routes, Route, useSearchParams, useLocation } from 'react-router-dom';
import ScrollToTop from './components/ScrollToTop';
import { useTenantMetadata } from './hooks/useTenant';
import { useFetchGames } from './hooks/useFetchGames';
import SearchPage from './components/SearchPage';

// Everything except the search page is split out of the initial bundle: these
// four routes are never on the path to first paint, but their code was being
// downloaded and parsed before anyone could search. SearchPage stays eagerly
// imported — it IS the landing page, and lazy-loading it would only add a
// round trip in front of the content people came for.
const Changelog = lazy(() => import('./components/Changelog'));
const Privacy = lazy(() => import('./components/Privacy'));
const Stats = lazy(() => import('./components/Stats'));
const TopicPage = lazy(() =>
    import('./components/TopicPage').then((m) => ({ default: m.TopicPage }))
);

// In-house pageview tracking (route changes)
function usePageviewTracking() {
    const location = useLocation();
    useEffect(() => {
        track('page_view');
    }, [location.pathname]);
}

const App = () => {
    useTenantMetadata();
    usePageviewTracking();
    const [quotes, setQuotes] = useState([]);
    const [error, setError] = useState(null);
    const [totalPages, setTotalPages] = useState(0);
    const [totalQuotes, setTotalQuotes] = useState(0);
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const [feedbackModalOpen, setFeedbackModalOpen] = useState(false);
    
    const games = useFetchGames();

    // Extract URL params at the top of the component
    const searchTerm = searchParams.get('q') || '';
    const page = Number(searchParams.get('page')) || 1;
    const channel = searchParams.get('channel') || 'all';
    const year = searchParams.get('year') || '';
    const sort = searchParams.get('sort') || 'default';
    const game = searchParams.get('game') || 'all';

    // A direct search link should start in its loading state, without first
    // painting the homepage tips while the fetch effect waits to run.
    const hasGameFilter = game !== 'all' && game.trim().length > 2;
    const shouldFetch = searchTerm.trim().length > 2 || (!searchTerm.trim() && hasGameFilter);
    const [loading, setLoading] = useState(shouldFetch);
    const [hasSearched, setHasSearched] = useState(shouldFetch);

    // Track the previous search term. The URL-param effect uses this to tell a
    // NEW query (different term → clear stale results, show the first-load
    // skeleton) from a same-query refinement (page/channel/year/sort/game
    // change → keep previous results mounted and dimmed during refetch).
    const prevSearchTermRef = useRef(searchTerm);

    // Monotonic id for in-flight fetches: responses that resolve out of order
    // (fast page-3 reply overtaking a slow page-2 reply) must not overwrite
    // the results of the request the user actually made last.
    const fetchSeqRef = useRef(0);

    // Add local state for search input
    const [searchInput, setSearchInput] = useState(searchTerm);

    // Sync searchInput with searchTerm from URL
    useEffect(() => {
        setSearchInput(searchTerm);
    }, [searchTerm]);

    // Add local state for year input
    const [yearInput, setYearInput] = useState(year);

    // Sync yearInput with year from URL
    useEffect(() => {
        setYearInput(year);
    }, [year]);


    // Effect to handle URL parameter changes (supports both FTS search and game-only browsing)
    useEffect(() => {
        const controller = new AbortController();

        async function fetchQuotes(params) {
            const seq = ++fetchSeqRef.current;
            try {
                const response = await query.getAll(params, { signal: controller.signal });
                if (seq !== fetchSeqRef.current) return; // stale response — a newer request is in flight
                setQuotes(response.data || []);
                setTotalPages(Math.ceil((response.total || 0) / 10));
                setTotalQuotes(response.totalQuotes || 0);
            } catch (error) {
                if (seq !== fetchSeqRef.current) return;
                if (error?.code === 'ERR_CANCELED' || error?.name === 'CanceledError' || error?.name === 'AbortError') {
                    return;
                }
                console.error('Error fetching quotes:', error);
                setError(describeApiError(error, 'search'));
                setQuotes([]);
                setTotalPages(0);
                setTotalQuotes(0);
            } finally {
                if (seq === fetchSeqRef.current) setLoading(false);
            }
        }

        if (shouldFetch) {
            const params = { search: searchTerm, page, channel, year, sort, game };
            const cached = query.getCached(params);
            if (cached) {
                // Instant paint for cached/prefetched pages with zero loading flicker
                fetchSeqRef.current++;
                prevSearchTermRef.current = searchTerm;
                setError(null);
                setHasSearched(true);
                setQuotes(cached.data || []);
                setTotalPages(Math.ceil((cached.total || 0) / 10));
                setTotalQuotes(cached.totalQuotes || 0);
                setLoading(false);
                return () => controller.abort();
            }

            // Clear previous results ONLY when the search TERM changes. A new
            // term means any currently-mounted results belong to a different
            // query, so dimming them would show the wrong videos/total (a
            // semantic bug). Same-term changes (page/filter/sort) keep results
            // mounted and dimmed — the "keep previous data" pattern that
            // avoids a CLS height swap mid-fetch.
            if (searchTerm !== prevSearchTermRef.current) {
                setQuotes([]);
            }
            prevSearchTermRef.current = searchTerm;
            setLoading(true);
            setError(null);
            setHasSearched(true);
            fetchQuotes(params);
        } else if (!searchTerm && !hasGameFilter) {
            setQuotes([]);
            setTotalPages(0);
            setTotalQuotes(0);
            setHasSearched(false);
        }

        return () => controller.abort();
    }, [searchTerm, page, channel, year, sort, game, hasGameFilter, shouldFetch]);

    // One event per filter interaction; the resulting search (with the full
    // parameter set and result counts) is logged server-side.
    const trackFilterChange = (filter, value) => {
        track('filter_change', {
            search_term: searchTerm ? searchTerm.toLowerCase() : null,
            props: { filter, value: String(value) }
        });
    };

    const handleChannelChange = (channelId) => {
        trackFilterChange('channel', channelId);
        navigate(buildSearchUrl({ channel: channelId, page: 1 }));
    };

    const handleYearChange = (e) => {
        const value = e.target.value;
        setYearInput(value);
        if (value.length === 4 && /^\d{4}$/.test(value)) {
            trackFilterChange('year', value);
            navigate(buildSearchUrl({ year: value, page: 1 }));
        } else if (value.trim() === '' && year) {
            trackFilterChange('year', 'all');
            navigate(buildSearchUrl({ year: '', page: 1 }));
        }
    };

    const handleSortChange = (e) => {
        const value = e.target.value;
        trackFilterChange('sort', value);
        navigate(buildSearchUrl({ sort: value, page: 1 }));
    };

    // Searches are not tracked from here: /api logs every query server-side
    // (term, filters, page and result counts) once it knows the outcome, which
    // a client-side event fired before navigating never does.
    const handleSearch = (e) => {
        e.preventDefault();
        if (searchInput.trim().length > 2 || (searchInput.trim().length === 0 && game !== 'all')) {
            navigate(buildSearchUrl({ q: searchInput.trim(), page: 1 }));
        } else {
            setError('Please enter at least 3 characters to search');
            setTimeout(() => setError(null), 3000);
        }
    };

    const handlePageChange = (newPage) => {
        track('pagination', {
            page: newPage,
            search_term: searchTerm ? searchTerm.toLowerCase() : null
        });
        // Paging only changes the query string, so <ScrollToTop> (keyed on
        // pathname) never fires — without this, clicking the bottom "Next"
        // leaves you at the bottom of the next page's results.
        window.scrollTo(0, 0);
        navigate(buildSearchUrl({ page: newPage }));
    };

    const handlePrefetchPage = (targetPage) => {
        if (!shouldFetch || targetPage < 1 || targetPage > totalPages) return;
        query.prefetch({ search: searchTerm, page: targetPage, channel, year, sort, game });
    };
    const handleGameChange = (e) => {
        const value = e.target.value;
        trackFilterChange('game', value);
        navigate(buildSearchUrl({ game: value, page: 1 }));
    };

    const handleGameReset = () => {
        trackFilterChange('game', 'all');
        navigate(buildSearchUrl({ game: 'all', page: 1 }));
    };

    // Helper to build URL with all current params and overrides
    function buildSearchUrl(overrides) {
        const params = {
            q: searchTerm,
            page,
            channel,
            year,
            sort,
            game,
            ...overrides
        };
        // Remove empty/default values
        const query = Object.entries(params)
            .filter(([, v]) => v && v !== 'all' && v !== 'default' && v !== 1 && v !== '1')
            .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
            .join('&');
        return `/search?${query}`;
    }

    const handleRandomQuotes = async () => {
        const seq = ++fetchSeqRef.current; // supersedes any in-flight search fetch (and vice versa)
        setLoading(true);
        setError(null);
        setHasSearched(true);
        // Random Quotes is a fresh, unrelated action — not a refinement of the
        // current search — so clear previous results and show the first-load
        // skeleton rather than dimming unrelated stale results.
        setQuotes([]);
        // Random results belong to no search term, so invalidate the term
        // tracker: any later search/page change must be treated as "new" and
        // clear (otherwise random cards would dim as if they were the query).
        prevSearchTermRef.current = null;
        try {
            const response = await query.getRandomQuotes();
            if (seq !== fetchSeqRef.current) return;

            if (!response || !response.quotes) {
                throw new Error('Invalid response format from server');
            }

            setQuotes(response.quotes);
            setTotalPages(1);
            setTotalQuotes(response.quotes.length);
        } catch (error) {
            if (seq !== fetchSeqRef.current) return;
            console.error('Error fetching random quotes:', error);
            setError(error.message || 'Unable to fetch random quotes. Please try again later.');
            setQuotes([]);
            setTotalPages(0);
            setTotalQuotes(0);
        } finally {
            if (seq === fetchSeqRef.current) setLoading(false);
        }
    };

    const handleResetSearch = () => {
        // Ignore an outstanding search or random request after returning home.
        fetchSeqRef.current++;
        setLoading(false);
        setError(null);
        setQuotes([]);
        setSearchInput('');
        setYearInput('');
        setHasSearched(false);
        navigate('/', { replace: true });
    };

    const numberFormatter = new Intl.NumberFormat('en-US');

    // Success/error is shown inline by the modal, which closes itself; a
    // rethrow here is what flips it to the error state.
    const handleFeedbackSubmit = async (feedback, email) => {
        try {
            await query.flagQuote({
                quote: "Website Feedback",
                searchTerm: "Feedback",
                timestamp: "0",
                videoId: "feedback",
                title: "Website Feedback",
                channel: "User Feedback",
                reason: feedback,
                email: email || undefined
            });
            track('feedback_submit');
        } catch (error) {
            console.error('Error submitting feedback:', error);
            throw error;
        }
    };

    const searchPageElement = <SearchPage
        searchInput={searchInput}
        setSearchInput={setSearchInput}
        yearInput={yearInput}
        handleSearch={handleSearch}
        handleResetSearch={handleResetSearch}
        handleRandomQuotes={handleRandomQuotes}
        handleChannelChange={handleChannelChange}
        handleYearChange={handleYearChange}
        handleSortChange={handleSortChange}
        handleGameChange={handleGameChange}
        handleGameReset={handleGameReset}
        loading={loading}
        error={error}
        channel={channel}
        sort={sort}
        game={game}
        games={games}
        page={page}
        totalPages={totalPages}
        totalQuotes={totalQuotes}
        hasSearched={hasSearched}
        quotes={quotes}
        searchTerm={searchTerm}
        numberFormatter={numberFormatter}
        feedbackModalOpen={feedbackModalOpen}
        setFeedbackModalOpen={setFeedbackModalOpen}
        handleFeedbackSubmit={handleFeedbackSubmit}
        handlePageChange={handlePageChange}
        handlePrefetchPage={handlePrefetchPage}
    />;

    return (
        <>
        <ScrollToTop />
        {/* Only the lazy routes suspend; the search page renders straight
            through, so the null fallback is never shown on the landing path
            and cannot introduce a layout shift there. */}
        <Suspense fallback={null}>
            <Routes>
                <Route path="/" element={searchPageElement} />
                <Route path="/search" element={searchPageElement} />
                <Route path="/privacy" element={<Privacy />} />
                <Route path="/changelog" element={<Changelog />} />
                <Route path="/stats" element={<Stats />} />
                <Route path="/topic/:term" element={<TopicPage />} />
                {/* The server answers unknown routes with a 404 status. */}
                <Route path="*" element={
                    <main style={{ textAlign: 'center', padding: '80px 20px' }}>
                        <h1>Page not found</h1>
                        <p><a href="/">Search the quotes</a> or <a href="/videos">browse the videos</a>.</p>
                    </main>
                } />
            </Routes>
        </Suspense>
        </>
    );
};

export default App;
