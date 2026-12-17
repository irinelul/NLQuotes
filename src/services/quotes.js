import axios from 'axios'
import { analyticsHeaders } from './analytics'
import { describeApiError } from './apiError'

const CLIENT_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes
const CLIENT_CACHE_MAX_ENTRIES = 40;

const searchCache = new Map(); // key -> { data, expiresAt }
const inFlightPrefetches = new Map(); // key -> Promise

const buildClientCacheKey = (params = {}) => JSON.stringify([
    (params.search || '').trim().toLowerCase().replace(/\s+/g, ' '),
    Number(params.page) || 1,
    params.channel || 'all',
    params.year || '',
    params.sort || 'default',
    params.game || 'all',
]);

const getCached = (params) => {
    const key = buildClientCacheKey(params);
    const entry = searchCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
        searchCache.delete(key);
        return null;
    }
    // Refresh LRU order
    searchCache.delete(key);
    searchCache.set(key, entry);
    return entry.data;
};

const setCached = (params, data) => {
    const key = buildClientCacheKey(params);
    if (searchCache.has(key)) searchCache.delete(key);
    searchCache.set(key, { data, expiresAt: Date.now() + CLIENT_CACHE_TTL_MS });
    while (searchCache.size > CLIENT_CACHE_MAX_ENTRIES) {
        const oldest = searchCache.keys().next().value;
        if (oldest === undefined) break;
        searchCache.delete(oldest);
    }
};

// Shared request config; analytics opt-out header merged per call so
// server-side logging respects the privacy-page opt-out.
const requestConfig = ({ noCache = false } = {}) => ({
    timeout: 15000,
    headers: {
        'Accept': 'application/json',
        ...(noCache ? { 'Cache-Control': 'no-cache' } : {}),
        ...analyticsHeaders()
    }
});

const getAll = async (params, { signal } = {}) => {
    const cached = getCached(params);
    if (cached) return cached;

    const key = buildClientCacheKey(params);
    const pendingPrefetch = inFlightPrefetches.get(key);
    if (pendingPrefetch) {
        return pendingPrefetch;
    }

    const { data } = await axios.get('/api', {
        ...requestConfig(),
        params,
        signal,
    });
    setCached(params, data);
    return data;
};

const prefetch = (params) => {
    const key = buildClientCacheKey(params);
    if (getCached(params) || inFlightPrefetches.has(key)) return;

    const promise = axios.get('/api', {
        ...requestConfig(),
        params: { ...params, prefetch: '1' },
    })
        .then(({ data }) => {
            setCached(params, data);
            return data;
        })
        .catch(() => null)
        .finally(() => {
            if (inFlightPrefetches.get(key) === promise) {
                inFlightPrefetches.delete(key);
            }
        });

    inFlightPrefetches.set(key, promise);
};

const flagQuote = async (quoteData) => {
    try {
        const response = await axios.post('/api/flag', quoteData, requestConfig({ noCache: true }));
        return response.data;
    } catch (error) {
        console.error('Error flagging quote:', error);
        // Callers (the flag/feedback modals) display error.message directly.
        throw new Error(describeApiError(error, 'send your report'));
    }
};

const getRandomQuotes = async () => {
    try {
        const response = await axios.get('/api/random', requestConfig({ noCache: true }));
        if (!response.data || !response.data.quotes) {
            throw new Error('Invalid response format from random quotes endpoint');
        }
        return response.data;
    } catch (error) {
        console.error('Error fetching random quotes:', error);
        throw new Error(describeApiError(error, 'fetch random quotes'));
    }
};

const getStats = async ({ signal } = {}) => {
    try {
        const response = await axios.get('/api/stats', {
            ...requestConfig(),
            signal,
        });
        return response.data;
    } catch (error) {
        if (error.name === 'CanceledError' || error.code === 'ERR_CANCELED') {
            throw error;
        }
        console.error('Error fetching stats:', error);
        throw new Error(describeApiError(error, 'load archive statistics'));
    }
};

export default {
    getAll,
    getCached,
    prefetch,
    flagQuote,
    getRandomQuotes,
    getStats,
}
