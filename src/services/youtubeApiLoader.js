/**
 * Centralized YouTube API loader
 * Manages a single API loading instance to avoid race conditions
 */

const YT_API_SRC = 'https://www.youtube.com/iframe_api';

let loadingPromise = null;

export function ensureApiReady() {
  if (window.YT && window.YT.Player) {
    return Promise.resolve();
  }

  if (loadingPromise) {
    return loadingPromise;
  }

  loadingPromise = new Promise((resolve, reject) => {
    // Failure must REJECT (the old code called the queued resolve functions,
    // so callers proceeded into `new YT.Player` with no API) and must clear
    // loadingPromise so a retry re-injects the script below.
    const fail = (message) => {
      clearTimeout(timeout);
      loadingPromise = null;
      console.error(`[YouTubeAPI] ${message} — check CSP headers / Network tab`);
      reject(new Error(message));
    };

    // Detect the script never loading (CSP blocking, network failure)
    const timeout = setTimeout(() => {
      fail('YouTube API failed to load within 10s - likely CSP blocking');
    }, 10000);

    window.onYouTubeIframeAPIReady = () => {
      clearTimeout(timeout);
      resolve();
    };

    // (Re-)inject the script. A previous failed attempt leaves a dead tag
    // behind — remove it so a retry actually re-requests the script.
    document.querySelector(`script[src="${YT_API_SRC}"]`)?.remove();
    const tag = document.createElement('script');
    tag.src = YT_API_SRC;
    tag.async = true;
    tag.defer = true;
    tag.onerror = () => fail('Failed to load YouTube IFrame API script');
    (document.head || document.body).appendChild(tag);
  });

  return loadingPromise;
}

export function prefetchYouTubeApi() {
  ensureApiReady().catch(() => {});
}

// Global registry for players to manage multiple instances
const playerRegistry = [];
// Track players that are initializing (before onReady)
const initializingPlayers = new Set();
// Global lock to prevent multiple players from starting at once
let isStoppingPlayers = false;

export function registerPlayer(player) {
  playerRegistry.push(player);
  initializingPlayers.delete(player); // Remove from initializing once registered
  return player;
}

export function registerInitializingPlayer(player) {
  initializingPlayers.add(player);
}

export function unregisterInitializingPlayer(player) {
  initializingPlayers.delete(player);
}

export function unregisterPlayer(player) {
  if (!player) return;
  const index = playerRegistry.indexOf(player);
  if (index !== -1) {
    playerRegistry.splice(index, 1);
  }
}

// Clean up stale/destroyed players from registry
function cleanupRegistry() {
  const validPlayers = [];
  playerRegistry.forEach(player => {
    if (player && typeof player.getPlayerState === 'function') {
      try {
        // Try to get player state - if it works, player is still valid
        player.getPlayerState();
        validPlayers.push(player);
      } catch {
        // Player is destroyed/invalid, don't keep it
      }
    }
    // Players without the expected methods are dropped silently
  });

  playerRegistry.length = 0;
  playerRegistry.push(...validPlayers);
}

export function pauseOtherPlayers(currentPlayer) {
  // Prevent re-entrancy
  if (isStoppingPlayers) {
    return;
  }
  
  isStoppingPlayers = true;
  
  try {
    // Clean up stale players first
    cleanupRegistry();

    // Stop all registered players - be aggressive, don't check state
    playerRegistry.forEach(player => {
      if (player !== currentPlayer) {
        try {
          // Validate player is still functional
          if (!player || typeof player.getPlayerState !== 'function') {
            // Invalid player, remove from registry
            unregisterPlayer(player);
            return;
          }
          
          // Pause without calling stopVideo(): stopVideo() flushes YouTube's
          // buffered stream and forces a slow 3-5s re-fetch if the user clicks
          // back to another quote in this video.
          if (player.pauseVideo && typeof player.pauseVideo === 'function') {
            player.pauseVideo();
          }
        } catch {
          // Player is invalid, remove from registry
          unregisterPlayer(player);
        }
      }
    });
    
    // Pause/cancel other players that are still initializing (never destroy currentPlayer)
    initializingPlayers.forEach(player => {
      if (player === currentPlayer) return;
      try {
        if (player && typeof player.pauseVideo === 'function') {
          player.pauseVideo();
        }
      } catch {
        // Ignore — player not ready yet
      }
    });
  } finally {
    isStoppingPlayers = false;
  }
}