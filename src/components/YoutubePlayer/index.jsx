/* eslint-disable react-hooks/set-state-in-effect -- This component syncs React
   state with the imperative YouTube IFrame API. */
import React, { useState, useEffect } from 'react';
import {
    ensureApiReady,
    registerPlayer,
    unregisterPlayer,
    pauseOtherPlayers,
    registerInitializingPlayer,
    unregisterInitializingPlayer,
} from '../../services/youtubeApiLoader';
import { track } from '../../services/analytics';
import styles from './YoutubePlayer.module.css';

// Unique per-player DOM container id; impure, so only called from effects/handlers
const newContainerId = () => `yt-player-${Math.random().toString(36).slice(2, 11)}`;

export const YouTubePlayer = ({ videoId, timestamp, playNonce = 0 }) => {
    const [isPlaying, setIsPlaying] = useState(false);
    const [error, setError] = useState(null);
    const iframeRef = React.useRef(null);
    const playerRef = React.useRef(null);
    const initializingRef = React.useRef(null);
    const isMountedRef = React.useRef(true);
    const containerRef = React.useRef(null);
    const iframeContainerIdRef = React.useRef(null);
    // Initial timestamp for the first iframe mount (kept in a ref so subsequent
    // quote clicks seek in-place instead of destroying & recreating the iframe).
    const initialTimestampRef = React.useRef(timestamp);
    // Nonce that triggered the initial mount so we only apply pendingSeekRef in
    // onReady if the user clicked a *newer* quote while the iframe was still booting.
    const initialNonceRef = React.useRef(playNonce);
    // Latest timestamp clicked while the iframe is still booting (applied in onReady).
    const pendingSeekRef = React.useRef(null);
    // Tracks whether this player should actively play when onReady fires.
    const shouldPlayOnReadyRef = React.useRef(false);

    // Watch-time accounting: accumulate wall-clock seconds while the player is
    // in the PLAYING state, and beacon one video_watch event when the viewing
    // session ends (video ends, player unmounts, or the tab is hidden).
    const watchStartRef = React.useRef(null);
    const watchedSecondsRef = React.useRef(0);
    const watchVideoIdRef = React.useRef(null);

    const flushWatchTime = React.useCallback((reason) => {
        if (watchStartRef.current) {
            watchedSecondsRef.current += (Date.now() - watchStartRef.current) / 1000;
            watchStartRef.current = null;
        }
        const seconds = Math.round(watchedSecondsRef.current);
        watchedSecondsRef.current = 0;
        if (seconds >= 3 && watchVideoIdRef.current) {
            track('video_watch', {
                video_id: watchVideoIdRef.current,
                props: { seconds, reason },
            });
        }
        watchVideoIdRef.current = null;
    }, []);

    useEffect(() => {
        const onPageHide = () => flushWatchTime('pagehide');
        window.addEventListener('pagehide', onPageHide);
        return () => window.removeEventListener('pagehide', onPageHide);
    }, [flushWatchTime]);

    // Resize player on viewport / orientation changes
    useEffect(() => {
        if (!isPlaying) return undefined;
        const updatePlayerSize = () => {
            if (playerRef.current && containerRef.current) {
                const width = containerRef.current.offsetWidth || containerRef.current.clientWidth;
                const height = containerRef.current.offsetHeight || containerRef.current.clientHeight;
                if (typeof playerRef.current.setSize === 'function' && width > 0 && height > 0) {
                    try {
                        playerRef.current.setSize(width, height);
                    } catch {
                        // Ignore resize errors on tearing-down players
                    }
                }
            }
        };

        window.addEventListener('resize', updatePlayerSize);
        let orientationTimeout;
        const handleOrientationChange = () => {
            if (orientationTimeout) clearTimeout(orientationTimeout);
            orientationTimeout = setTimeout(updatePlayerSize, 200);
        };
        window.addEventListener('orientationchange', handleOrientationChange);

        return () => {
            window.removeEventListener('resize', updatePlayerSize);
            window.removeEventListener('orientationchange', handleOrientationChange);
            if (orientationTimeout) clearTimeout(orientationTimeout);
        };
    }, [isPlaying]);

    // Mount the YouTube iframe ONCE per (isPlaying, videoId). Subsequent quote
    // clicks on this video seek in-place via player.seekTo() without remounting!
    useEffect(() => {
        if (!isPlaying || !containerRef.current) {
            return undefined;
        }

        let cancelled = false;
        const container = containerRef.current;

        // Clear any leftover children from a previous videoId before creating fresh host div
        iframeContainerIdRef.current = newContainerId();
        const iframeContainer = document.createElement('div');
        iframeContainer.id = iframeContainerIdRef.current;
        iframeContainer.className = styles.iframeContainer;
        container.innerHTML = '';
        container.appendChild(iframeContainer);
        iframeRef.current = iframeContainer;

        ensureApiReady()
            .then(() => {
                if (cancelled || !isMountedRef.current || !containerRef.current) {
                    return;
                }

                const width = container.offsetWidth || container.clientWidth || 616;
                const height = container.offsetHeight || container.clientHeight || 346;

                let origin = window.location.origin;
                if (!origin || origin === 'null' || origin.includes('undefined')) {
                    origin = `${window.location.protocol}//${window.location.hostname}${window.location.port ? ':' + window.location.port : ''}`;
                }

                const startSec = Math.max(0, Math.floor(Number(initialTimestampRef.current) || 0));
                const playerVars = {
                    autoplay: 1,
                    start: startSec,
                    enablejsapi: 1,
                    rel: 0,
                    modestbranding: 1,
                };
                if (origin && origin.startsWith('http')) {
                    playerVars.origin = origin;
                }

                const playerInstance = new window.YT.Player(iframeContainer, {
                    width,
                    height,
                    videoId,
                    playerVars,
                    events: {
                        onReady: (event) => {
                            if (cancelled || !isMountedRef.current) {
                                try {
                                    event.target.destroy();
                                } catch {
                                    // Ignore
                                }
                                unregisterInitializingPlayer(event.target);
                                return;
                            }
                            initializingRef.current = null;
                            playerRef.current = event.target;
                            registerPlayer(event.target);
                            unregisterInitializingPlayer(event.target);

                            if (!shouldPlayOnReadyRef.current) {
                                // User switched to another video while this iframe was booting
                                try {
                                    event.target.pauseVideo();
                                } catch {
                                    // Ignore
                                }
                                return;
                            }

                            pauseOtherPlayers(event.target);
                            if (pendingSeekRef.current !== null) {
                                const seekSec = Math.max(0, Number(pendingSeekRef.current) || 0);
                                pendingSeekRef.current = null;
                                try {
                                    event.target.seekTo(seekSec, true);
                                } catch {
                                    // Ignore
                                }
                            }
                            try {
                                event.target.playVideo();
                            } catch {
                                // Ignore
                            }
                        },
                        onStateChange: (event) => {
                            if (cancelled || !isMountedRef.current) return;
                            if (event.data === window.YT.PlayerState.PLAYING) {
                                pauseOtherPlayers(event.target);
                                if (watchVideoIdRef.current && watchVideoIdRef.current !== videoId) {
                                    flushWatchTime('switched');
                                }
                                watchVideoIdRef.current = videoId;
                                if (!watchStartRef.current) watchStartRef.current = Date.now();
                            } else if (event.data === window.YT.PlayerState.PAUSED) {
                                if (watchStartRef.current) {
                                    watchedSecondsRef.current += (Date.now() - watchStartRef.current) / 1000;
                                    watchStartRef.current = null;
                                }
                            } else if (event.data === window.YT.PlayerState.ENDED) {
                                flushWatchTime('ended');
                            }
                        },
                        onError: () => {
                            if (cancelled || !isMountedRef.current) return;
                            setError('Failed to load video');
                            setIsPlaying(false);
                        },
                    },
                });

                initializingRef.current = playerInstance;
                registerInitializingPlayer(playerInstance);
            })
            .catch((err) => {
                if (cancelled || !isMountedRef.current) return;
                console.error('[YouTubePlayer] Error initializing YouTube player:', err);
                let errorMsg = 'Failed to initialize video player';
                if (err.message && err.message.includes('CSP')) {
                    errorMsg = 'Video player blocked by security policy. Please check CSP headers.';
                } else if (!window.YT || !window.YT.Player) {
                    errorMsg = 'YouTube API failed to load. Check browser console for details.';
                } else {
                    errorMsg = `Failed to initialize: ${err.message || 'Unknown error'}`;
                }
                setError(errorMsg);
                setIsPlaying(false);
            });

        return () => {
            cancelled = true;
            flushWatchTime('switched');
            const toDestroy = playerRef.current || initializingRef.current;
            playerRef.current = null;
            initializingRef.current = null;
            if (toDestroy) {
                unregisterPlayer(toDestroy);
                unregisterInitializingPlayer(toDestroy);
                try {
                    if (typeof toDestroy.pauseVideo === 'function') toDestroy.pauseVideo();
                    if (typeof toDestroy.destroy === 'function') toDestroy.destroy();
                } catch {
                    // Ignore cleanup errors
                }
            }
        };
    }, [isPlaying, videoId, flushWatchTime]);

    // React to quote clicks: mount on first click, instant seekTo() on subsequent clicks,
    // and pause (without destroying the iframe!) when another video becomes active.
    useEffect(() => {
        if (!isMountedRef.current) return;

        if (timestamp !== null && timestamp !== undefined) {
            shouldPlayOnReadyRef.current = true;
            if (!isPlaying) {
                initialTimestampRef.current = timestamp;
                initialNonceRef.current = playNonce;
                pendingSeekRef.current = null;
                pauseOtherPlayers(null);
                setError(null);
                setIsPlaying(true);
                return;
            }

            if (playerRef.current && typeof playerRef.current.seekTo === 'function') {
                pauseOtherPlayers(playerRef.current);
                try {
                    playerRef.current.seekTo(Math.max(0, Number(timestamp) || 0), true);
                    if (typeof playerRef.current.playVideo === 'function') {
                        playerRef.current.playVideo();
                    }
                } catch (err) {
                    console.error('[YouTubePlayer] seekTo failed, remounting:', err);
                    initialTimestampRef.current = timestamp;
                    initialNonceRef.current = playNonce;
                    setIsPlaying(false);
                    setTimeout(() => {
                        if (isMountedRef.current) setIsPlaying(true);
                    }, 50);
                }
            } else if (playNonce !== initialNonceRef.current) {
                // Iframe is still initializing and user clicked a newer quote — apply in onReady
                pendingSeekRef.current = timestamp;
            }
        } else if (isPlaying) {
            // Another video became active: pause cleanly without destroying the iframe
            // so switching back to this video later is instant!
            shouldPlayOnReadyRef.current = false;
            if (playerRef.current && typeof playerRef.current.pauseVideo === 'function') {
                try {
                    playerRef.current.pauseVideo();
                } catch {
                    // Ignore
                }
            }
        }
    }, [timestamp, playNonce, videoId, isPlaying]);

    useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
            flushWatchTime('closed');
        };
    }, [flushWatchTime]);

    const handlePlayClick = () => {
        track('video_thumbnail_play', { video_id: videoId });
        shouldPlayOnReadyRef.current = true;
        initialTimestampRef.current = timestamp ?? 0;
        pendingSeekRef.current = null;
        pauseOtherPlayers(null);
        setError(null);
        setIsPlaying(true);
    };

    if (error) {
        return (
            <div className={styles.errorDisplay}>
                <div>{error}</div>
                <button
                    className={styles.retryButton}
                    onClick={() => {
                        setError(null);
                        handlePlayClick();
                    }}
                >
                    Retry
                </button>
            </div>
        );
    }

    if (!isPlaying) {
        return (
            <div className={styles.thumbnailContainer}>
                <img
                    src={`https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`}
                    alt="Video thumbnail"
                    loading="lazy"
                    onError={(e) => {
                        e.target.src = `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`;
                    }}
                />
                <button
                    className={styles.thumbnailOverlay}
                    onClick={handlePlayClick}
                    aria-label="Play video"
                >
                    <div>
                        <div />
                    </div>
                </button>
            </div>
        );
    }

    return (
        <div
            className={styles.videoContainer}
            data-video-id={videoId}
            ref={containerRef}
        />
    );
};
