// ==========================================
// 1. CONFIGURATION
// ==========================================
const SUPABASE_URL = 'https://rdquiazrxmprmjsxlqom.supabase.co';
const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJkcXVpYXpyeG1wcm1qc3hscW9tIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzg2NDQ2OTMsImV4cCI6MjA5NDIyMDY5M30.kn8qVA7qmwJxap6m2scd4PgyXoaD3eKAZF8XBQ-W2ts';
const SPOTIFY_CLIENT_ID = '059c5b9b66164856b74f30bff474b505';
const REDIRECT_URI = (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost')
    ? (window.location.origin + window.location.pathname)
    : 'https://speckify-mobile.pages.dev/';

const supabaseClient = window.supabase
    ? window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY)
    : null;

// Global State
let localVaultCache = [];
let currentSearchArray = [];
let currentPage = 1;
const itemsPerPage = 100;
let latestData = { isLoggedIn: false, isPlaying: false };
let currentSpotifyTrackId = null;
let currentTrackTitle = "";
let currentTrackArtist = "";
let currentVaultId = null;
let editingStandaloneId = null;
let pendingSpotifyMeta = null;
let pendingDeleteId = null;
let activeTransitionLock = null; // PREVENTS UI JUMPING DURING API LAG
let knownBaseArtistKeys = new Set();

// Polling, Auth & Debounce Guards
let heartbeatInterval = null;
let followUpPollTimeout = null;
let inFlightRefresh = null;
let inFlightSongFetch = null;
let lastSongFetchAt = 0;
let isActionPending = false;
let isSkippingTrack = false;
let actionSeq = 0;
let playbackTimeouts = [];
let lastTrackKey = "";
let verifiedQueueState = null;

// Smooth Timer State
let totalDurationMs = 0;
let localProgressMs = 0;
let lastSyncTimestamp = Date.now();
let lastProgressTrackKey = "";
let lastProgressPercent = 0;
let wasInTransitionWindow = false;
let pendingSkipPreview = null;

const DEFAULT_ART_SVG = "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='100' height='100' viewBox='0 0 100 100'><rect width='100' height='100' fill='%231e222d'/><text x='50%' y='50%' dominant-baseline='middle' text-anchor='middle' fill='%238e99b0' font-size='10'>No Artwork</text></svg>";

// Single-artist names that legitimately contain commas
const PROTECTED_COMMA_ARTISTS = new Set([
    "tyler, the creator",
    "earth, wind & fire",
    "earth, wind and fire",
    "crosby, stills & nash",
    "crosby, stills, nash & young",
    "blood, sweat & tears",
    "emerson, lake & palmer",
    "peter, paul and mary",
    "peter, paul & mary",
    "10,000 maniacs"
]);

// Unified text normalizer: Fixes apostrophe search bug (' vs ’) and accents
const normalizeText = (str) => {
    return (str || "")
        .toLowerCase()
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "") // Removes accents (é -> e)
        .replace(/&|\+/g, "and")                          // Converts & and + to "and"
        .replace(/['’‘`´.,?!]/g, "")                      // Strips both straight & curly apostrophes + punctuation
        .replace(/\s+/g, " ")
        .trim();
};

// Canonical artist key for deduplicating case/apostrophe variants (e.g., Maddy O'Neal vs Maddy O'neal)
const normalizeArtistKey = (name) => {
    return (name || "")
        .toLowerCase()
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .replace(/[’‘`´]/g, "'")
        .replace(/\s+/g, " ")
        .trim();
};

function splitPrimaryArtistTokens(rawArtist) {
    const trimmed = (rawArtist || "").trim();
    if (!trimmed) return [];
    if (PROTECTED_COMMA_ARTISTS.has(normalizeArtistKey(trimmed))) {
        return [trimmed];
    }
    return trimmed
        .split(/\s*(?:,|;|\s+(?:feat\.?|ft\.?|featuring|with)\s+)\s*/i)
        .map(part => part.trim())
        .filter(Boolean);
}

function extractSongArtists(rawArtist, baseKeys = knownBaseArtistKeys) {
    const primaryParts = splitPrimaryArtistTokens(rawArtist);
    if (primaryParts.length === 0) return [];

    const hadMultiplePrimary = primaryParts.length > 1;
    const finalArtists = [];
    const seenKeys = new Set();

    primaryParts.forEach(part => {
        let subParts = [part];
        if (!PROTECTED_COMMA_ARTISTS.has(normalizeArtistKey(part)) && /\s+(?:&|and)\s+/i.test(part)) {
            const candidateParts = part.split(/\s+(?:&|and)\s+/i).map(p => p.trim()).filter(Boolean);
            // Split "A and B" / "A & B" if part of a comma list ("A, B and C") or if any side is a known artist
            if (candidateParts.length > 1 && (hadMultiplePrimary || candidateParts.some(p => baseKeys.has(normalizeArtistKey(p))))) {
                subParts = candidateParts;
            }
        }

        subParts.forEach(artistName => {
            const key = normalizeArtistKey(artistName);
            if (key && !seenKeys.has(key)) {
                seenKeys.add(key);
                finalArtists.push(artistName);
            }
        });
    });

    return finalArtists;
}

// ==========================================
// 2. SPOTIFY PKCE AUTHENTICATION & REFRESH
// ==========================================
const generateRandomString = (length) => {
    let text = '';
    const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < length; i++) text += possible.charAt(Math.floor(Math.random() * possible.length));
    return text;
};

const generateCodeChallenge = async (codeVerifier) => {
    const data = new TextEncoder().encode(codeVerifier);
    const digest = await window.crypto.subtle.digest('SHA-256', data);
    return btoa(String.fromCharCode.apply(null, [...new Uint8Array(digest)])).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

async function loginToSpotify() {
    const codeVerifier = generateRandomString(128);
    localStorage.setItem('spotify_code_verifier', codeVerifier);
    const codeChallenge = await generateCodeChallenge(codeVerifier);
    const scope = 'user-read-currently-playing user-read-playback-state user-modify-playback-state';

    const authUrl = new URL("https://accounts.spotify.com/authorize");

    const args = new URLSearchParams({
        response_type: 'code', client_id: SPOTIFY_CLIENT_ID, scope: scope,
        redirect_uri: REDIRECT_URI, code_challenge_method: 'S256', code_challenge: codeChallenge
    });
    window.location = authUrl + '?' + args;
}

async function exchangeToken(code) {
    const codeVerifier = localStorage.getItem('spotify_code_verifier');
    window.history.replaceState({}, document.title, window.location.pathname);

    if (!codeVerifier) {
        if (localStorage.getItem('spotify_access_token')) {
            await bootApp();
        } else {
            setAuthViewState(false);
        }
        return;
    }

    const body = new URLSearchParams({
        grant_type: 'authorization_code', code: code, redirect_uri: REDIRECT_URI,
        client_id: SPOTIFY_CLIENT_ID, code_verifier: codeVerifier
    });

    try {
        const response = await fetch('https://accounts.spotify.com/api/token', {
            method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body
        });

        if (response.ok) {
            const data = await response.json();
            localStorage.setItem('spotify_access_token', data.access_token);
            if (data.refresh_token) localStorage.setItem('spotify_refresh_token', data.refresh_token);
            localStorage.removeItem('spotify_code_verifier');
            await bootApp();
            return;
        }
    } catch (err) {
        console.error("Token exchange failed:", err);
    }

    if (localStorage.getItem('spotify_access_token')) {
        await bootApp();
    } else {
        setAuthViewState(false);
    }
}

function setAuthViewState(isLoggedIn) {
    latestData.isLoggedIn = isLoggedIn;
    document.getElementById('login-view').style.display = isLoggedIn ? 'none' : 'block';
    document.getElementById('dashboard-view').style.display = isLoggedIn ? 'block' : 'none';
    document.getElementById('explorer-view').style.display = 'block';
}

function startHeartbeat() {
    if (heartbeatInterval) clearInterval(heartbeatInterval);
    heartbeatInterval = setInterval(fetchCurrentSong, 10000);
}

function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    return fetch(url, { ...options, signal: controller.signal }).finally(() => {
        clearTimeout(timeoutId);
    });
}

// INVISIBLE REFRESH (Deduplicated to prevent PKCE refresh-token rotation races)
async function refreshSpotifyToken() {
    if (inFlightRefresh) return inFlightRefresh;

    inFlightRefresh = (async () => {
        const refreshToken = localStorage.getItem('spotify_refresh_token');
        if (!refreshToken) {
            setAuthViewState(false);
            return false;
        }

        const body = new URLSearchParams({
            grant_type: 'refresh_token', refresh_token: refreshToken, client_id: SPOTIFY_CLIENT_ID
        });

        try {
            const response = await fetchWithTimeout('https://accounts.spotify.com/api/token', {
                method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body
            }, 8000);
            if (response.ok) {
                const data = await response.json();
                localStorage.setItem('spotify_access_token', data.access_token);
                if (data.refresh_token) localStorage.setItem('spotify_refresh_token', data.refresh_token);
                return true;
            }

            // Only force manual login when Spotify explicitly rejects the refresh token
            if (response.status === 400 || response.status === 401) {
                console.warn("Spotify refresh token expired or revoked. Requiring login.");
                localStorage.removeItem('spotify_access_token');
                localStorage.removeItem('spotify_refresh_token');
                if (heartbeatInterval) {
                    clearInterval(heartbeatInterval);
                    heartbeatInterval = null;
                }
                setAuthViewState(false);
                return false;
            }
        } catch (e) {
            // Transient 5G / offline drop: preserve logged-in dashboard & offline vault state
            console.warn("Token refresh skipped (transient/offline):", e.message);
        }

        return false;
    })().finally(() => {
        inFlightRefresh = null;
    });

    return inFlightRefresh;
}

// ==========================================
// 3. DATABASE SYNC, FILTERS & VAULT LOGIC
// ==========================================
const escapeHtml = (text) => {
    return (text || "").toString().replace(/[&<"'>]/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[m]));
};

function loadVaultFromStorage() {
    const offlineData = localStorage.getItem('speckify_vault');
    if (!offlineData) return false;

    try {
        const parsed = JSON.parse(offlineData);
        if (Array.isArray(parsed)) {
            localVaultCache = parsed;
            const countEl = document.getElementById('song-count');
            if (countEl) countEl.textContent = localVaultCache.length;
            populateExplorerFilters();
            runLocalSearch();
            return true;
        }
    } catch (err) {
        console.warn("Corrupt speckify_vault in localStorage, clearing:", err.message);
        localStorage.removeItem('speckify_vault');
    }
    return false;
}

async function loadFullVault() {
    const countEl = document.getElementById('song-count');
    try {
        if (!supabaseClient) throw new Error("Supabase client unavailable");
        if (!localVaultCache.length && countEl) countEl.textContent = "Syncing...";
        let allData = [];
        let keepFetching = true;
        let from = 0;
        const pageSize = 1000;

        while (keepFetching) {
            const { data: pageData, error } = await supabaseClient
                .from('harmonic_vault')
                .select('*')
                .order('artist', { ascending: true })
                .order('id', { ascending: true })
                .range(from, from + pageSize - 1);
            if (error) throw error;
            if (pageData && pageData.length > 0) allData = allData.concat(pageData);
            if (!pageData || pageData.length < pageSize) keepFetching = false;
            else from += pageSize;
        }

        localVaultCache = allData;
        localStorage.setItem('speckify_vault', JSON.stringify(localVaultCache));
        if (countEl) countEl.textContent = localVaultCache.length;
        populateExplorerFilters();
        runLocalSearch();
    } catch (err) {
        if (!localVaultCache.length && !loadVaultFromStorage() && countEl) {
            countEl.innerHTML = `<button onclick="loadFullVault()" style="background:none; border:none; color:var(--warning); cursor:pointer; font-weight:bold;">Retry</button>`;
        }
    }
}

function populateExplorerFilters() {
    const artistSelect = document.getElementById('vault-filter-artist');
    const keySelect = document.getElementById('vault-filter-key');
    if (!artistSelect || !keySelect) return;

    const currentArtistKey = normalizeArtistKey(artistSelect.value);
    const currentKey = keySelect.value;

    // Pass 1: Build known individual artist keys from solo & comma/feat-separated entries
    const passOneKeys = new Set();
    localVaultCache.forEach(song => {
        splitPrimaryArtistTokens(song.artist).forEach(token => {
            const key = normalizeArtistKey(token);
            if (key) passOneKeys.add(key);
        });
    });
    knownBaseArtistKeys = passOneKeys;

    // Pass 2: Extract individual artists (including "CloZee and Maddy O'neal") & pick canonical display casing
    const artistVariants = new Map();
    const keys = new Set();

    localVaultCache.forEach(song => {
        extractSongArtists(song.artist, knownBaseArtistKeys).forEach(artistName => {
            const normKey = normalizeArtistKey(artistName);
            if (!artistVariants.has(normKey)) {
                artistVariants.set(normKey, new Map());
            }
            const counts = artistVariants.get(normKey);
            counts.set(artistName, (counts.get(artistName) || 0) + 1);
        });

        if (song.user_key && song.user_key.trim()) {
            keys.add(song.user_key.trim());
        }
    });

    const countUpper = (str) => (str.match(/[A-Z]/g) || []).length;
    const canonicalArtists = [];

    artistVariants.forEach((countsMap) => {
        let bestLabel = "";
        let bestCount = -1;
        let bestUpper = -1;

        countsMap.forEach((count, label) => {
            const upper = countUpper(label);
            if (count > bestCount || (count === bestCount && upper > bestUpper)) {
                bestLabel = label;
                bestCount = count;
                bestUpper = upper;
            }
        });

        if (bestLabel) canonicalArtists.push(bestLabel);
    });

    const sortedArtists = canonicalArtists.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    const sortedKeys = Array.from(keys).sort((a, b) => a.localeCompare(b));

    artistSelect.innerHTML = '<option value="">All Artists</option>' +
        sortedArtists.map(a => `<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`).join('');

    keySelect.innerHTML = '<option value="">All Keys</option>' +
        sortedKeys.map(k => `<option value="${escapeHtml(k)}">${escapeHtml(k)}</option>`).join('');

    const matchedArtist = currentArtistKey
        ? sortedArtists.find(a => normalizeArtistKey(a) === currentArtistKey)
        : "";
    artistSelect.value = matchedArtist || "";
    keySelect.value = sortedKeys.includes(currentKey) ? currentKey : "";
}

function matchLocal(spotifyId, rawTitle, artistArray) {
    if (!localVaultCache || localVaultCache.length === 0) return null;
    if (spotifyId) {
        let match = localVaultCache.find(row => row.spotify_id === spotifyId);
        if (match) return match;
    }
    if (!rawTitle) return null;

    let cleanSpTitle = normalizeText(rawTitle.replace(/\s*\(.*?\)\s*/g, '').replace(/\s-.*$/, '').trim());

    return localVaultCache.find(row => {
        const dbTitle = normalizeText(row.title);
        const dbArtist = normalizeText(row.artist);

        const paddedDbTitle = ` ${dbTitle} `;
        const paddedSpTitle = ` ${cleanSpTitle} `;

        const matchesTitle = (dbTitle === cleanSpTitle) ||
            (cleanSpTitle.length > 1 && paddedDbTitle.includes(paddedSpTitle)) ||
            (dbTitle.length > 1 && paddedSpTitle.includes(paddedDbTitle));

        const matchesArtist = artistArray && artistArray.length > 0 ? artistArray.some(a => {
            let cleanSpArtist = normalizeText(a.name).replace(/^the\s+/, '').trim();
            let strippedDbArtist = dbArtist.replace(/^the\s+/, '').trim();
            if (strippedDbArtist.includes(cleanSpArtist) || cleanSpArtist.includes(strippedDbArtist)) return true;
            const words = cleanSpArtist.split(/\s+/).filter(w => w.length > 2);
            return words.some(word => strippedDbArtist.includes(word));
        }) : true;
        return matchesTitle && matchesArtist;
    });
}

// ==========================================
// 4. LIVE SPOTIFY POLLING, QUEUE RECONCILIATION & UP NEXT
// ==========================================
function getTrackKey(spotifyId, title, artist) {
    if (spotifyId) return `id:${spotifyId}`;
    const normTitle = normalizeText(title);
    if (!normTitle) return "";
    return `meta:${normTitle}|${normalizeText(artist)}`;
}

function extractTrackInfo(item) {
    if (!item) return null;
    const artistsRaw = Array.isArray(item.artists) ? item.artists : [];
    const artist = artistsRaw.map(a => a.name).filter(Boolean).join(', ');
    const title = item.name || "";
    const spotifyId = item.id || null;
    const trackKey = getTrackKey(spotifyId, title, artist);
    if (!trackKey) return null;

    return {
        spotifyId,
        trackKey,
        title,
        artist,
        artistsRaw,
        albumArt: item.album?.images?.[0]?.url || "",
        durationMs: item.duration_ms || 0
    };
}

function reconcileQueueSnapshot({
    currentInfo,
    progressMs,
    remainingMs,
    queueData,
    prevVerifiedQueue,
    previousTrackKey,
    justChangedTrack
}) {
    if (!queueData) {
        if (prevVerifiedQueue && prevVerifiedQueue.forTrackKey === currentInfo.trackKey) {
            return {
                nextInfo: prevVerifiedQueue.nextInfo,
                verifiedQueue: prevVerifiedQueue,
                needsResync: false
            };
        }
        return {
            nextInfo: null,
            verifiedQueue: null,
            needsResync: true
        };
    }

    const qList = Array.isArray(queueData.queue) ? queueData.queue : [];
    const qCurrentInfo = extractTrackInfo(queueData.currently_playing);
    const q0 = extractTrackInfo(qList[0]);
    const q1 = extractTrackInfo(qList[1]);
    const q2 = extractTrackInfo(qList[2]);

    let chosenNext = q0;
    let chosenFollowingKey = q1 ? q1.trackKey : "";
    let needsResync = false;

    if (qCurrentInfo && qCurrentInfo.trackKey !== currentInfo.trackKey) {
        // /currently-playing and /queue straddled a track boundary
        if (q0 && q0.trackKey === currentInfo.trackKey) {
            // /queue is 1 track behind: q0 is already playing now, so q1 is the true Up Next
            chosenNext = q1;
            chosenFollowingKey = q2 ? q2.trackKey : "";
            needsResync = true;
        } else if (previousTrackKey && qCurrentInfo.trackKey === previousTrackKey) {
            // User jumped directly to a new track while /queue still reflects the old context
            chosenNext = q0;
            chosenFollowingKey = q1 ? q1.trackKey : "";
            needsResync = true;
        } else if (
            !justChangedTrack &&
            remainingMs <= 25000 &&
            (!prevVerifiedQueue || !prevVerifiedQueue.nextTrackKey || qCurrentInfo.trackKey === prevVerifiedQueue.nextTrackKey)
        ) {
            // /queue advanced 1 track ahead milliseconds before /currently-playing flipped
            chosenNext = qCurrentInfo;
            chosenFollowingKey = q0 ? q0.trackKey : "";
            needsResync = true;
        }
    } else if (q0 && q0.trackKey === currentInfo.trackKey && progressMs < 8000) {
        // Guard against Spotify briefly leaving the newly started song unpopped at queue[0]
        const isIntentionalDuplicate = Boolean(
            prevVerifiedQueue &&
            prevVerifiedQueue.forTrackKey !== currentInfo.trackKey &&
            prevVerifiedQueue.nextTrackKey === currentInfo.trackKey &&
            prevVerifiedQueue.followingTrackKey === currentInfo.trackKey
        );
        if (!isIntentionalDuplicate) {
            chosenNext = q1;
            chosenFollowingKey = q2 ? q2.trackKey : "";
            needsResync = true;
        }
    }

    // Guard against Spotify's gapless pre-buffer popping queue[0] ~10-15s before the current song finishes
    if (
        prevVerifiedQueue &&
        prevVerifiedQueue.forTrackKey === currentInfo.trackKey &&
        prevVerifiedQueue.nextInfo &&
        prevVerifiedQueue.nextTrackKey &&
        remainingMs <= 25000
    ) {
        const poppedToEmpty = !chosenNext && !prevVerifiedQueue.followingTrackKey;
        const poppedToFollowing = Boolean(
            chosenNext &&
            prevVerifiedQueue.followingTrackKey &&
            chosenNext.trackKey === prevVerifiedQueue.followingTrackKey &&
            chosenNext.trackKey !== prevVerifiedQueue.nextTrackKey
        );

        if (poppedToEmpty || poppedToFollowing) {
            return {
                nextInfo: prevVerifiedQueue.nextInfo,
                verifiedQueue: prevVerifiedQueue,
                needsResync: false
            };
        }
    }

    const verifiedQueue = {
        forTrackKey: currentInfo.trackKey,
        nextTrackKey: chosenNext ? chosenNext.trackKey : "",
        followingTrackKey: chosenFollowingKey,
        nextInfo: chosenNext || null
    };

    return {
        nextInfo: chosenNext || null,
        verifiedQueue,
        needsResync
    };
}

function scheduleFollowUpPoll(delayMs = 1100) {
    if (followUpPollTimeout) clearTimeout(followUpPollTimeout);
    followUpPollTimeout = setTimeout(() => {
        followUpPollTimeout = null;
        if (latestData.isLoggedIn && !isActionPending) {
            fetchCurrentSong();
        }
    }, delayMs);
}

function getInterpolatedProgressMs() {
    if (totalDurationMs <= 0) return 0;
    const elapsed = latestData.isPlaying ? Math.max(0, Date.now() - lastSyncTimestamp) : 0;
    return Math.min(localProgressMs + elapsed, totalDurationMs);
}

function updateProgressUI(forceInstant = false) {
    const bar = document.getElementById('progress-fill');
    const curEl = document.getElementById('prog-current');
    const totEl = document.getElementById('prog-total');
    if (!bar || !curEl || !totEl) return;

    if (isSkippingTrack) {
        bar.style.transition = 'none';
        bar.style.width = '0%';
        void bar.offsetWidth;
        bar.style.transition = '';
        curEl.innerText = "0:00";
        lastProgressPercent = 0;
        return;
    }

    let displayProgressMs = 0;
    let displayDurationMs = totalDurationMs;
    let progressTrackKey = getTrackKey(currentSpotifyTrackId, currentTrackTitle, currentTrackArtist);

    if (activeTransitionLock && activeTransitionLock.handoffStartedAt) {
        const handoffDuration = activeTransitionLock.nextDurationMs || 0;
        progressTrackKey = activeTransitionLock.nextTrackKey || "handoff";
        if (handoffDuration > 0) {
            const handoffElapsed = latestData.isPlaying
                ? Math.max(0, Date.now() - activeTransitionLock.handoffStartedAt)
                : 0;
            displayProgressMs = Math.min(handoffElapsed, handoffDuration);
            displayDurationMs = handoffDuration;
        } else {
            displayProgressMs = 0;
            displayDurationMs = 0;
        }
    } else if (totalDurationMs > 0) {
        displayProgressMs = getInterpolatedProgressMs();
        displayDurationMs = totalDurationMs;
    }

    const percent = displayDurationMs > 0
        ? Math.min(100, Math.max(0, (displayProgressMs / displayDurationMs) * 100))
        : 0;

    const shouldSnap = forceInstant ||
        (progressTrackKey !== lastProgressTrackKey) ||
        (percent < lastProgressPercent - 1.5);

    if (shouldSnap) {
        bar.style.transition = 'none';
        bar.style.width = `${percent}%`;
        void bar.offsetWidth;
        bar.style.transition = '';
    } else {
        bar.style.width = `${percent}%`;
    }

    lastProgressTrackKey = progressTrackKey;
    lastProgressPercent = percent;

    curEl.innerText = formatMs(displayProgressMs);
    totEl.innerText = formatMs(displayDurationMs);
}

function renderPausedIdleState() {
    activeTransitionLock = null;
    wasInTransitionWindow = false;
    latestData.isPlaying = false;

    if (!currentTrackTitle) {
        document.getElementById('song-title').innerText = "Playback Paused";
        document.getElementById('artist-name').innerText = "Start playing on Spotify";
        document.getElementById('guitar-key').innerText = "--";
        document.getElementById('chords-display').innerText = "--";
        document.getElementById('notes-display').innerText = "--";
        document.getElementById('spotify-est-key').innerText = "Spotify Est: --";
        document.getElementById('live-badge').innerText = "LIVE SYNC";
        const upNextPanel = document.getElementById('up-next-display');
        const warningEl = document.getElementById('vault-warning');
        const syncBtn = document.getElementById('sync-status-btn');
        const editBtn = document.getElementById('edit-vault-btn');
        if (upNextPanel) upNextPanel.style.display = 'none';
        if (warningEl) warningEl.style.display = 'none';
        if (syncBtn) syncBtn.style.display = 'none';
        if (editBtn) editBtn.style.display = 'none';
    } else {
        renderDashboardFromState();
    }

    const playIcon = document.getElementById('play-icon');
    if (playIcon) {
        playIcon.innerHTML = '<path d="M10.804 8 5 4.633v6.734L10.804 8zm.792-.696a.802.802 0 0 1 0 1.392l-6.363 3.692C4.713 12.69 4 12.345 4 11.692V4.308c0-.653.713-.998 1.233-.696l6.363 3.692z"/>';
    }
    updateProgressUI(false);
}

function renderDashboardFromState() {
    if (!latestData || !latestData.isLoggedIn || isSkippingTrack) return;
    if (!currentTrackTitle && !activeTransitionLock) return;
    pendingSkipPreview = null;

    const currentTrackKey = getTrackKey(currentSpotifyTrackId, currentTrackTitle, currentTrackArtist);
    const trackArtists = Array.isArray(latestData.artistsRaw) ? latestData.artistsRaw : [];
    const match = matchLocal(currentSpotifyTrackId, currentTrackTitle, trackArtists);
    currentVaultId = match ? match.id : null;
    latestData.vaultId = currentVaultId;
    latestData.matchFound = !!match;
    latestData.inherited = match ? match : null;

    const isExactMatch = match &&
        match.spotify_id === currentSpotifyTrackId &&
        match.title === currentTrackTitle &&
        match.artist === currentTrackArtist;

    const nextTrackStr = latestData.nextTrack || "End of Queue";
    const nextArtistStr = latestData.nextArtist || "";
    const nextArtistsRaw = Array.isArray(latestData.nextArtistsRaw) ? latestData.nextArtistsRaw : [];
    const hasValidNextTrack = Boolean(nextTrackStr && nextTrackStr !== "End of Queue");
    const nextMatch = hasValidNextTrack
        ? matchLocal(latestData.nextSpotifyId, nextTrackStr, nextArtistsRaw)
        : null;

    const realProgressMs = getInterpolatedProgressMs();
    const remainingMs = Math.max(0, totalDurationMs - realProgressMs);
    let isTransition = Boolean(
        currentTrackKey &&
        totalDurationMs > 20000 &&
        remainingMs <= 20000 &&
        latestData.isPlaying &&
        hasValidNextTrack
    );

    const incomingNextKey = hasValidNextTrack
        ? getTrackKey(latestData.nextSpotifyId, nextTrackStr, nextArtistStr)
        : "";

    // STICKY TRANSITION LOCK
    if (isTransition) {
        if (!activeTransitionLock || activeTransitionLock.trackKey !== currentTrackKey) {
            activeTransitionLock = {
                trackKey: currentTrackKey,
                spotifyId: currentSpotifyTrackId,
                nextSpotifyId: latestData.nextSpotifyId || null,
                nextTrackKey: incomingNextKey,
                nextArtistsRaw: nextArtistsRaw,
                followingTrackKey: latestData.followingTrackKey || "",
                nextTrackStr: nextTrackStr,
                nextArtistStr: nextArtistStr,
                nextAlbumArt: latestData.nextAlbumArt || "",
                nextDurationMs: latestData.nextDurationMs || 0,
                nextMatch: nextMatch,
                lockedAt: Date.now(),
                handoffStartedAt: remainingMs <= 0 ? Date.now() : null
            };
        } else {
            if (
                !activeTransitionLock.handoffStartedAt &&
                incomingNextKey &&
                incomingNextKey !== activeTransitionLock.nextTrackKey &&
                incomingNextKey !== activeTransitionLock.followingTrackKey
            ) {
                activeTransitionLock.nextSpotifyId = latestData.nextSpotifyId || null;
                activeTransitionLock.nextTrackKey = incomingNextKey;
                activeTransitionLock.nextArtistsRaw = nextArtistsRaw;
                activeTransitionLock.followingTrackKey = latestData.followingTrackKey || "";
                activeTransitionLock.nextTrackStr = nextTrackStr;
                activeTransitionLock.nextArtistStr = nextArtistStr;
                activeTransitionLock.nextAlbumArt = latestData.nextAlbumArt || "";
                activeTransitionLock.nextDurationMs = latestData.nextDurationMs || 0;
                activeTransitionLock.nextMatch = nextMatch;
            } else {
                activeTransitionLock.nextMatch = matchLocal(
                    activeTransitionLock.nextSpotifyId,
                    activeTransitionLock.nextTrackStr,
                    activeTransitionLock.nextArtistsRaw
                );
            }

            if (remainingMs <= 0 && !activeTransitionLock.handoffStartedAt) {
                activeTransitionLock.handoffStartedAt = Date.now();
            }
        }
    } else if (activeTransitionLock) {
        if (!currentTrackKey || currentTrackKey !== activeTransitionLock.trackKey) {
            activeTransitionLock = null;
        } else if (remainingMs > 20000) {
            // If handoffStartedAt was never reached (track never neared 0:00), any jump back >20s left is a manual seek/restart
            if (!activeTransitionLock.handoffStartedAt) {
                activeTransitionLock = null;
            } else {
                const handoffAge = Date.now() - activeTransitionLock.handoffStartedAt;
                const repeatedOrRestarted = latestData.isPlaying && (
                    activeTransitionLock.nextTrackKey === currentTrackKey ||
                    realProgressMs >= 800
                );
                const scrubbedWhilePaused = !latestData.isPlaying && realProgressMs >= 2000;
                const handoffExpired = handoffAge >= 4500;

                if (repeatedOrRestarted || scrubbedWhilePaused || handoffExpired) {
                    activeTransitionLock = null;
                } else {
                    isTransition = true;
                }
            }
        } else {
            const stoppedAfterEnd = !latestData.isPlaying &&
                activeTransitionLock.handoffStartedAt &&
                (Date.now() - activeTransitionLock.handoffStartedAt >= 4500);

            if (stoppedAfterEnd || !activeTransitionLock.nextTrackStr || activeTransitionLock.nextTrackStr === "End of Queue") {
                activeTransitionLock = null;
            } else {
                isTransition = true;
            }
        }
    }

    wasInTransitionWindow = isTransition;

    const safeNextTrackStr = activeTransitionLock ? activeTransitionLock.nextTrackStr : nextTrackStr;
    const safeNextArtistStr = activeTransitionLock ? activeTransitionLock.nextArtistStr : nextArtistStr;
    const safeNextMatch = activeTransitionLock ? activeTransitionLock.nextMatch : nextMatch;
    const safeNextAlbumArt = activeTransitionLock ? activeTransitionLock.nextAlbumArt : (latestData.nextAlbumArt || "");

    const upNextPanel = document.getElementById('up-next-display');
    const upNextTitleDisplay = upNextPanel ? upNextPanel.querySelector('.next-song-title') : null;
    const upNextKeyDisplay = document.getElementById('next-guitar-key');
    const warningEl = document.getElementById('vault-warning');
    const keyElement = document.getElementById('guitar-key');

    if (isTransition) {
        if (upNextPanel) upNextPanel.style.display = 'none';
        document.getElementById('song-title').innerText = "UP NEXT: " + safeNextTrackStr;
        document.getElementById('artist-name').innerText = safeNextArtistStr;
        keyElement.innerText = safeNextMatch ? safeNextMatch.user_key || "--" : "--";
        document.getElementById('chords-display').innerText = safeNextMatch ? safeNextMatch.chords || "--" : "--";
        document.getElementById('notes-display').innerText = safeNextMatch ? safeNextMatch.notes || "--" : "--";
        document.getElementById('spotify-est-key').innerText = `Spotify Est: ${safeNextMatch ? safeNextMatch.spotify_camelot || '--' : '--'}`;
        document.getElementById('live-badge').innerText = "PRE-LOADING NEXT";
        document.getElementById('track-art').src = safeNextAlbumArt || latestData.albumArt || DEFAULT_ART_SVG;

        if (warningEl) warningEl.style.display = 'none';
    } else {
        document.getElementById('song-title').innerText = currentTrackTitle;
        document.getElementById('artist-name').innerText = latestData.artist;
        keyElement.innerText = match ? match.user_key || "--" : "--";
        document.getElementById('chords-display').innerText = match ? match.chords || "--" : "--";
        document.getElementById('notes-display').innerText = match ? match.notes || "--" : "--";
        document.getElementById('live-badge').innerText = "LIVE SYNC";
        document.getElementById('track-art').src = latestData.albumArt || DEFAULT_ART_SVG;

        if (warningEl) {
            if (match && !isExactMatch) {
                warningEl.innerText = `⚠️ Vault Match: ${match.title} by ${match.artist}`;
                warningEl.style.display = '';
            } else {
                warningEl.style.display = 'none';
            }
        }

        if (upNextPanel) {
            upNextPanel.style.display = 'block';
            if (safeNextTrackStr && safeNextTrackStr !== "End of Queue") {
                if (upNextTitleDisplay) upNextTitleDisplay.innerText = `Up Next: ${safeNextTrackStr} by ${safeNextArtistStr}`;
                if (upNextKeyDisplay) upNextKeyDisplay.innerText = safeNextMatch ? `Key: ${safeNextMatch.user_key || "--"}` : "Key: --";
            } else {
                if (upNextTitleDisplay) upNextTitleDisplay.innerText = "End of Queue";
                if (upNextKeyDisplay) upNextKeyDisplay.innerText = "--";
            }
        }

        document.getElementById('spotify-est-key').innerText = `Spotify Est: ${match ? match.spotify_camelot || '--' : '--'}`;
    }

    updateProgressUI(false);

    const playIcon = document.getElementById('play-icon');
    if (latestData.isPlaying) {
        playIcon.innerHTML = '<path d="M5.5 3.5A1.5 1.5 0 0 1 7 5v6a1.5 1.5 0 0 1-3 0V5a1.5 1.5 0 0 1 1.5-1.5zm5 0A1.5 1.5 0 0 1 12 5v6a1.5 1.5 0 0 1-3 0V5a1.5 1.5 0 0 1 1.5-1.5z"/>';
    } else {
        playIcon.innerHTML = '<path d="M10.804 8 5 4.633v6.734L10.804 8zm.792-.696a.802.802 0 0 1 0 1.392l-6.363 3.692C4.713 12.69 4 12.345 4 11.692V4.308c0-.653.713-.998 1.233-.696l6.363 3.692z"/>';
    }

    const syncBtn = document.getElementById('sync-status-btn');
    const editBtn = document.getElementById('edit-vault-btn');

    if (isTransition || !currentTrackTitle) {
        if (syncBtn) syncBtn.style.display = "none";
        if (editBtn) editBtn.style.display = "none";
    } else if (!match) {
        if (syncBtn) {
            syncBtn.style.display = "";
            syncBtn.className = "sync-status-btn sync-status-red";
            syncBtn.style.backgroundColor = "";
            syncBtn.innerText = "ADD NEW";
            syncBtn.onclick = () => openStandaloneEditModal(null, true);
        }
        if (editBtn) editBtn.style.display = "none";
    } else {
        if (syncBtn) syncBtn.style.display = "";
        if (editBtn) {
            editBtn.style.display = "";
            editBtn.onclick = () => openStandaloneEditModal(match.id);
        }

        if (isExactMatch) {
            if (syncBtn) {
                syncBtn.className = "sync-status-btn sync-status-green";
                syncBtn.style.backgroundColor = "";
                syncBtn.innerText = "SYNCED";
                syncBtn.onclick = null;
            }
        } else if (match.spotify_id === currentSpotifyTrackId) {
            if (syncBtn) {
                syncBtn.className = "sync-status-btn sync-status-yellow";
                syncBtn.style.backgroundColor = "";
                syncBtn.innerText = "UPDATE TEXT";
                syncBtn.title = `DB: ${match.title} | Spotify: ${currentTrackTitle}`;
                syncBtn.onclick = () => openSyncModal(currentTrackTitle, currentTrackArtist);
            }
        } else if (!match.spotify_id || match.spotify_id.trim() === "") {
            if (syncBtn) {
                syncBtn.className = "sync-status-btn sync-status-yellow";
                syncBtn.style.backgroundColor = "";
                syncBtn.innerText = "LINK ID";
                syncBtn.title = `Fuzzy matched to: ${match.title}`;
                syncBtn.onclick = () => openSyncModal(currentTrackTitle, currentTrackArtist);
            }
        } else {
            if (syncBtn) {
                syncBtn.className = "sync-status-btn";
                syncBtn.style.backgroundColor = "#d97706";
                syncBtn.innerText = "ADD NEW VERSION";
                syncBtn.title = `Fuzzy matched to: ${match.title}`;
                syncBtn.onclick = () => openStandaloneEditModal(null, true, match);
            }
            if (editBtn) {
                editBtn.onclick = () => openStandaloneEditModal(null, true, match);
            }
        }
    }
}

function fetchCurrentSong() {
    if (!latestData.isLoggedIn || isActionPending) return Promise.resolve();
    if (inFlightSongFetch) return inFlightSongFetch;

    inFlightSongFetch = runFetchCurrentSong().finally(() => {
        inFlightSongFetch = null;
    });
    return inFlightSongFetch;
}

async function fetchPlayerAndQueue(token) {
    return Promise.allSettled([
        fetchWithTimeout('https://api.spotify.com/v1/me/player/currently-playing', {
            headers: { 'Authorization': `Bearer ${token}` }
        }, 8000),
        fetchWithTimeout('https://api.spotify.com/v1/me/player/queue', {
            headers: { 'Authorization': `Bearer ${token}` }
        }, 8000)
    ]);
}

async function runFetchCurrentSong() {
    const seqAtStart = actionSeq;
    lastSongFetchAt = Date.now();
    let token = localStorage.getItem('spotify_access_token');
    if (!token) return;

    try {
        let [playerOutcome, queueOutcome] = await fetchPlayerAndQueue(token);
        if (seqAtStart !== actionSeq || isActionPending) return;
        if (playerOutcome.status === 'rejected') throw playerOutcome.reason;

        let playerRes = playerOutcome.value;
        let queueRes = queueOutcome.status === 'fulfilled' ? queueOutcome.value : null;

        if (playerRes.status === 401) {
            const refreshed = await refreshSpotifyToken();
            if (seqAtStart !== actionSeq || isActionPending) return;
            if (refreshed) {
                token = localStorage.getItem('spotify_access_token');
                [playerOutcome, queueOutcome] = await fetchPlayerAndQueue(token);
                if (seqAtStart !== actionSeq || isActionPending) return;
                if (playerOutcome.status === 'rejected') throw playerOutcome.reason;
                playerRes = playerOutcome.value;
                queueRes = queueOutcome.status === 'fulfilled' ? queueOutcome.value : null;
            } else return;
        }

        if (playerRes.status === 429) {
            const retryAfter = Number(playerRes.headers.get('Retry-After')) || 60;
            console.warn(`Rate limited by Spotify. Sleeping ${retryAfter}s.`);
            if (heartbeatInterval) {
                clearInterval(heartbeatInterval);
                heartbeatInterval = null;
            }
            setTimeout(startHeartbeat, retryAfter * 1000);
            return;
        }

        // Ignore transient 5xx responses over cellular so live stage/mobile UI never wipes to paused
        if (playerRes.status >= 500) {
            console.warn(`Transient Spotify status ${playerRes.status}, preserving UI state.`);
            return;
        }

        // Only promote into early handoff if the locked track was within 5s of finishing AND Spotify hits an unload/204 boundary
        const prevRemainingMs = totalDurationMs > 0 ? Math.max(0, totalDurationMs - getInterpolatedProgressMs()) : Infinity;
        const nearFinishBoundary = Boolean(
            activeTransitionLock &&
            (activeTransitionLock.handoffStartedAt || (latestData.isPlaying && prevRemainingMs <= 5000))
        );
        const canHoldHandoff = () => {
            if (!nearFinishBoundary || !activeTransitionLock) return false;
            if (!activeTransitionLock.handoffStartedAt) {
                activeTransitionLock.handoffStartedAt = Date.now();
            }
            return (Date.now() - activeTransitionLock.handoffStartedAt) < 4500;
        };

        if (playerRes.status === 204 || playerRes.status >= 400) {
            if (playerRes.status === 204 && canHoldHandoff()) {
                // Absorb brief inter-track 204 gap while Spotify loads the incoming song
                updateProgressUI(false);
                scheduleFollowUpPoll(900);
                return;
            }
            renderPausedIdleState();
            return;
        }

        const data = await playerRes.json();
        if (seqAtStart !== actionSeq || isActionPending) return;

        if (!data || !data.item) {
            if (canHoldHandoff()) {
                updateProgressUI(false);
                scheduleFollowUpPoll(900);
                return;
            }
            renderPausedIdleState();
            return;
        }

        const track = data.item;
        const currentInfo = extractTrackInfo(track);
        if (!currentInfo) {
            renderPausedIdleState();
            return;
        }

        const rawProgressMs = data.progress_ms || 0;
        const rawDurationMs = track.duration_ms || 0;
        const rawIsPlaying = Boolean(data.is_playing);
        const previousTrackKey = lastTrackKey;
        const justChangedTrack = Boolean(previousTrackKey && currentInfo.trackKey !== previousTrackKey);

        // Absorb Spotify's ~300ms track-unload state (finishing track reporting 0:00 + paused before new ID arrives)
        if (
            activeTransitionLock &&
            currentInfo.trackKey === activeTransitionLock.trackKey &&
            !rawIsPlaying &&
            rawProgressMs < 2000 &&
            canHoldHandoff()
        ) {
            updateProgressUI(false);
            scheduleFollowUpPoll(900);
            return;
        }

        const inActiveHandoff = Boolean(
            activeTransitionLock &&
            activeTransitionLock.handoffStartedAt &&
            (Date.now() - activeTransitionLock.handoffStartedAt < 4500)
        );

        let queueData = null;
        if (queueRes && queueRes.ok) {
            try {
                queueData = await queueRes.json();
            } catch (e) {
                queueData = null;
            }
        }
        if (seqAtStart !== actionSeq || isActionPending) return;

        const remainingMs = Math.max(0, rawDurationMs - rawProgressMs);
        const reconciled = reconcileQueueSnapshot({
            currentInfo,
            progressMs: rawProgressMs,
            remainingMs,
            queueData,
            prevVerifiedQueue: verifiedQueueState,
            previousTrackKey,
            justChangedTrack
        });

        verifiedQueueState = reconciled.verifiedQueue;
        lastTrackKey = currentInfo.trackKey;

        currentSpotifyTrackId = currentInfo.spotifyId;
        currentTrackTitle = currentInfo.title;
        currentTrackArtist = currentInfo.artist;

        // Prevent backward progress bounce right at track boundary if Spotify hasn't flipped yet
        if (
            inActiveHandoff &&
            !justChangedTrack &&
            rawIsPlaying &&
            rawDurationMs > 0 &&
            rawProgressMs > rawDurationMs - 3000
        ) {
            localProgressMs = rawDurationMs;
        } else {
            localProgressMs = rawProgressMs;
        }

        totalDurationMs = rawDurationMs;
        lastSyncTimestamp = Date.now();

        const nextInfo = reconciled.nextInfo;
        latestData = {
            ...latestData,
            isPlaying: rawIsPlaying,
            title: currentTrackTitle,
            artist: currentTrackArtist,
            artistsRaw: currentInfo.artistsRaw,
            album: track.album?.name || "Unknown Album",
            albumArt: currentInfo.albumArt,
            spotifyUrl: track.external_urls?.spotify || "",
            spotifyId: currentSpotifyTrackId,
            nextTrack: nextInfo ? nextInfo.title : "End of Queue",
            nextArtist: nextInfo ? nextInfo.artist : "",
            nextArtistsRaw: nextInfo ? nextInfo.artistsRaw : [],
            nextSpotifyId: nextInfo ? nextInfo.spotifyId : null,
            nextAlbumArt: nextInfo ? nextInfo.albumArt : "",
            nextDurationMs: nextInfo ? nextInfo.durationMs : 0,
            followingTrackKey: reconciled.verifiedQueue?.followingTrackKey || ""
        };

        renderDashboardFromState();

        if (reconciled.needsResync) {
            scheduleFollowUpPoll(1200);
        }
    } catch (err) {
        console.warn("Spotify fetch error:", err.message || err);
    }
}

// ==========================================
// 5. PROGRESS BAR & TRANSITION CLOCK
// ==========================================
function formatMs(ms) {
    const totalSecs = Math.floor(ms / 1000);
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

setInterval(() => {
    if (totalDurationMs > 0 && !isActionPending) {
        const realProgressMs = getInterpolatedProgressMs();
        const remainingMs = totalDurationMs - realProgressMs;
        const hasValidNext = Boolean(latestData.nextTrack && latestData.nextTrack !== "End of Queue");
        const shouldEnterTransition = Boolean(
            latestData.isPlaying &&
            !isSkippingTrack &&
            totalDurationMs > 20000 &&
            remainingMs <= 20000 &&
            hasValidNext
        );

        // Engage the 20-second pre-load on the exact threshold tick without waiting for a 10s poll
        if (shouldEnterTransition && !wasInTransitionWindow) {
            renderDashboardFromState();
        }

        if (realProgressMs >= totalDurationMs && latestData.isPlaying) {
            if (activeTransitionLock && !activeTransitionLock.handoffStartedAt) {
                activeTransitionLock.handoffStartedAt = Date.now();
            }
            if (Date.now() - lastSongFetchAt > 950) {
                fetchCurrentSong();
            }
        } else if (
            activeTransitionLock &&
            activeTransitionLock.handoffStartedAt &&
            (Date.now() - lastSongFetchAt > 950)
        ) {
            fetchCurrentSong();
        }

        updateProgressUI(false);
    }
}, 250);

// ==========================================
// 6. PLAYBACK CONTROLS
// ==========================================
async function sendSpotifyCommand(url, method) {
    let token = localStorage.getItem('spotify_access_token');
    let res = await fetchWithTimeout(url, { method, headers: { 'Authorization': `Bearer ${token}` } }, 8000);
    if (res.status === 401) {
        const refreshed = await refreshSpotifyToken();
        if (refreshed) {
            token = localStorage.getItem('spotify_access_token');
            res = await fetchWithTimeout(url, { method, headers: { 'Authorization': `Bearer ${token}` } }, 8000);
        }
    }
    return res;
}

async function waitForActionDelay(ms) {
    return new Promise((resolve) => {
        const timerId = setTimeout(resolve, ms);
        playbackTimeouts.push(timerId);
    });
}

async function confirmSpotifyPlaybackChange(mySeq, action, prevTrackKey) {
    for (let attempt = 0; attempt < 5; attempt++) {
        await waitForActionDelay(450);
        if (mySeq !== actionSeq) return;

        try {
            let token = localStorage.getItem('spotify_access_token');
            if (!token) break;

            let res = await fetchWithTimeout('https://api.spotify.com/v1/me/player/currently-playing', {
                headers: { 'Authorization': `Bearer ${token}` }
            }, 6000);

            if (res.status === 401) {
                const refreshed = await refreshSpotifyToken();
                if (!refreshed || mySeq !== actionSeq) break;
                token = localStorage.getItem('spotify_access_token');
                res = await fetchWithTimeout('https://api.spotify.com/v1/me/player/currently-playing', {
                    headers: { 'Authorization': `Bearer ${token}` }
                }, 6000);
            }

            if (mySeq !== actionSeq) return;
            if (!res.ok || res.status === 204) continue;

            const data = await res.json();
            if (mySeq !== actionSeq) return;
            if (!data || !data.item) continue;

            if (action === 'restart') {
                if ((data.progress_ms || 0) < 5000) break;
            } else {
                const info = extractTrackInfo(data.item);
                if (info && info.trackKey !== prevTrackKey) break;
            }
        } catch (e) {
            // Retry on transient cellular hiccup
        }
    }

    if (mySeq === actionSeq) {
        isSkippingTrack = false;
        isActionPending = false;
        await fetchCurrentSong();
    }
}

function buildNextTrackPreview() {
    const lockHasNext = Boolean(
        activeTransitionLock &&
        activeTransitionLock.nextTrackStr &&
        activeTransitionLock.nextTrackStr !== "End of Queue"
    );
    const stateHasNext = Boolean(
        latestData &&
        latestData.nextTrack &&
        latestData.nextTrack !== "End of Queue"
    );

    if (!lockHasNext && !stateHasNext) return null;

    const nextSpotifyId = lockHasNext ? activeTransitionLock.nextSpotifyId : latestData.nextSpotifyId;
    const nextTrackStr = lockHasNext ? activeTransitionLock.nextTrackStr : latestData.nextTrack;
    const nextArtistStr = lockHasNext ? activeTransitionLock.nextArtistStr : latestData.nextArtist;
    const rawArtists = lockHasNext ? activeTransitionLock.nextArtistsRaw : latestData.nextArtistsRaw;
    const nextArtistsRaw = (Array.isArray(rawArtists) && rawArtists.length > 0)
        ? rawArtists
        : (nextArtistStr ? [{ name: nextArtistStr }] : []);
    const nextAlbumArt = lockHasNext ? activeTransitionLock.nextAlbumArt : latestData.nextAlbumArt;

    const previewMatch = (lockHasNext && activeTransitionLock.nextMatch)
        ? activeTransitionLock.nextMatch
        : matchLocal(nextSpotifyId, nextTrackStr, nextArtistsRaw);

    return {
        key: (previewMatch && previewMatch.user_key) ? previewMatch.user_key : "--",
        spotifyCamelot: (previewMatch && previewMatch.spotify_camelot) ? previewMatch.spotify_camelot : "--",
        chords: (previewMatch && previewMatch.chords) ? previewMatch.chords : "--",
        notes: (previewMatch && previewMatch.notes) ? previewMatch.notes : "--",
        art: nextAlbumArt || (latestData && latestData.albumArt) || DEFAULT_ART_SVG
    };
}

async function controlPlayback(action) {
    const mySeq = ++actionSeq;
    const prevTrackKey = getTrackKey(currentSpotifyTrackId, currentTrackTitle, currentTrackArtist);
    const skipPreview = action === 'next' ? (buildNextTrackPreview() || pendingSkipPreview) : null;
    pendingSkipPreview = skipPreview;

    isActionPending = true;
    playbackTimeouts.forEach(clearTimeout);
    playbackTimeouts = [];
    if (followUpPollTimeout) {
        clearTimeout(followUpPollTimeout);
        followUpPollTimeout = null;
    }

    let method = 'PUT';
    let url = `https://api.spotify.com/v1/me/player/${action}`;

    if (action === 'next' || action === 'previous') {
        method = 'POST';
    } else if (action === 'restart') {
        method = 'PUT';
        url = `https://api.spotify.com/v1/me/player/seek?position_ms=0`;
    }

    if (action === 'next' || action === 'previous' || action === 'restart') {
        localProgressMs = 0;
        lastSyncTimestamp = Date.now();
        activeTransitionLock = null;
        wasInTransitionWindow = false;

        if (action !== 'restart') {
            isSkippingTrack = true;
            verifiedQueueState = null;
            updateProgressUI(true);
            document.getElementById('song-title').innerText = "Changing track...";
            document.getElementById('artist-name').innerText = "Syncing with Spotify...";
            document.getElementById('live-badge').innerText = "SYNCING";
            document.getElementById('guitar-key').innerText = skipPreview ? skipPreview.key : "--";
            document.getElementById('chords-display').innerText = skipPreview ? skipPreview.chords : "--";
            document.getElementById('notes-display').innerText = skipPreview ? skipPreview.notes : "...";
            document.getElementById('spotify-est-key').innerText = `Spotify Est: ${skipPreview ? skipPreview.spotifyCamelot : '--'}`;
            if (skipPreview && skipPreview.art) {
                document.getElementById('track-art').src = skipPreview.art;
            }
            const upNextPanel = document.getElementById('up-next-display');
            const warningEl = document.getElementById('vault-warning');
            const syncBtn = document.getElementById('sync-status-btn');
            const editBtn = document.getElementById('edit-vault-btn');
            if (upNextPanel) upNextPanel.style.display = 'none';
            if (warningEl) warningEl.style.display = 'none';
            if (syncBtn) syncBtn.style.display = 'none';
            if (editBtn) editBtn.style.display = 'none';
        } else {
            isSkippingTrack = false;
            updateProgressUI(true);
            renderDashboardFromState();
        }
    }

    try {
        await sendSpotifyCommand(url, method);
        if (mySeq !== actionSeq) return;

        if (action === 'next' || action === 'previous' || action === 'restart') {
            await confirmSpotifyPlaybackChange(mySeq, action, prevTrackKey);
        } else {
            playbackTimeouts.push(setTimeout(() => {
                if (mySeq === actionSeq) {
                    isSkippingTrack = false;
                    isActionPending = false;
                    fetchCurrentSong();
                }
            }, 650));
        }
    } catch (err) {
        console.warn("Playback error:", err);
        if (mySeq === actionSeq) {
            isSkippingTrack = false;
            isActionPending = false;
            fetchCurrentSong();
        }
    }
}

async function togglePlayPause() {
    const mySeq = ++actionSeq;
    isActionPending = true;
    isSkippingTrack = false;
    playbackTimeouts.forEach(clearTimeout);
    playbackTimeouts = [];

    const action = latestData.isPlaying ? 'pause' : 'play';
    if (latestData.isPlaying) {
        localProgressMs = getInterpolatedProgressMs();
    }
    latestData.isPlaying = !latestData.isPlaying;
    lastSyncTimestamp = Date.now();

    const playIcon = document.getElementById('play-icon');
    if (playIcon) {
        if (latestData.isPlaying) {
            playIcon.innerHTML = '<path d="M5.5 3.5A1.5 1.5 0 0 1 7 5v6a1.5 1.5 0 0 1-3 0V5a1.5 1.5 0 0 1 1.5-1.5zm5 0A1.5 1.5 0 0 1 12 5v6a1.5 1.5 0 0 1-3 0V5a1.5 1.5 0 0 1 1.5-1.5z"/>';
        } else {
            playIcon.innerHTML = '<path d="M10.804 8 5 4.633v6.734L10.804 8zm.792-.696a.802.802 0 0 1 0 1.392l-6.363 3.692C4.713 12.69 4 12.345 4 11.692V4.308c0-.653.713-.998 1.233-.696l6.363 3.692z"/>';
        }
    }
    updateProgressUI(false);

    try {
        await sendSpotifyCommand(`https://api.spotify.com/v1/me/player/${action}`, 'PUT');
        if (mySeq !== actionSeq) return;

        playbackTimeouts.push(setTimeout(() => {
            if (mySeq === actionSeq) {
                isActionPending = false;
                fetchCurrentSong();
            }
        }, 650));
    } catch (err) {
        console.warn("Playback toggle error:", err);
        if (mySeq === actionSeq) isActionPending = false;
    }
}

// ==========================================
// 7. DATABASE MODALS, WRITING & DELETION
// ==========================================
function openStandaloneEditModal(vaultId, prefillFromSpotify = false, inheritedMatch = null) {
    editingStandaloneId = vaultId;
    pendingSpotifyMeta = (!vaultId && prefillFromSpotify && currentSpotifyTrackId)
        ? {
            spotifyId: currentSpotifyTrackId,
            album: latestData.album || undefined,
            spotifyUrl: latestData.spotifyUrl || undefined
        }
        : null;

    if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
    }

    document.getElementById('modal-title').innerText = vaultId ? "Edit Vault Entry" : "Add New Song";
    document.getElementById('edit-modal').style.display = 'flex';

    if (vaultId) {
        const song = localVaultCache.find(s => String(s.id) === String(vaultId));
        if (song) {
            document.getElementById('edit-title').value = song.title || "";
            document.getElementById('edit-artist').value = song.artist || "";
            document.getElementById('edit-key').value = song.user_key || "";
            document.getElementById('edit-spotify-camelot').value = song.spotify_camelot || "";
            document.getElementById('edit-chords').value = song.chords || "";
            document.getElementById('edit-notes').value = song.notes || "";
        }
    } else if (prefillFromSpotify) {
        document.getElementById('edit-title').value = currentTrackTitle || "";
        document.getElementById('edit-artist').value = currentTrackArtist || "";
        document.getElementById('edit-key').value = inheritedMatch ? (inheritedMatch.user_key || "") : "";
        document.getElementById('edit-spotify-camelot').value = inheritedMatch ? (inheritedMatch.spotify_camelot || "") : "";
        document.getElementById('edit-chords').value = inheritedMatch ? (inheritedMatch.chords || "") : "";
        document.getElementById('edit-notes').value = inheritedMatch ? (inheritedMatch.notes || "") : "";
    } else {
        document.getElementById('edit-title').value = "";
        document.getElementById('edit-artist').value = "";
        document.getElementById('edit-key').value = "";
        document.getElementById('edit-spotify-camelot').value = "";
        document.getElementById('edit-chords').value = "";
        document.getElementById('edit-notes').value = "";
    }
}

async function saveEdits() {
    if (!editingStandaloneId && document.getElementById('modal-title').innerText !== "Add New Song") return;

    const saveBtn = document.getElementById('save-edit-btn');
    saveBtn.innerText = "Saving...";
    saveBtn.disabled = true;

    const isNew = !editingStandaloneId;
    const songData = {
        title: document.getElementById('edit-title').value.trim() || 'Unknown Title',
        artist: document.getElementById('edit-artist').value.trim() || 'Unknown Artist',
        user_key: document.getElementById('edit-key').value.trim(),
        spotify_camelot: document.getElementById('edit-spotify-camelot').value.trim(),
        chords: document.getElementById('edit-chords').value.trim(),
        notes: document.getElementById('edit-notes').value.trim()
    };

    if (isNew) {
        songData.spotify_id = pendingSpotifyMeta?.spotifyId || null;
        if (pendingSpotifyMeta?.album !== undefined) songData.album = pendingSpotifyMeta.album;
        if (pendingSpotifyMeta?.spotifyUrl !== undefined) songData.spotify_url = pendingSpotifyMeta.spotifyUrl;
    }

    try {
        if (isNew) {
            const { data, error } = await supabaseClient.from('harmonic_vault').insert([songData]).select();
            if (error) throw error;
            if (data && data.length > 0) localVaultCache.push(data[0]);
        } else {
            const { error } = await supabaseClient.from('harmonic_vault').update(songData).eq('id', editingStandaloneId);
            if (error) throw error;
            const index = localVaultCache.findIndex(s => String(s.id) === String(editingStandaloneId));
            if (index !== -1) localVaultCache[index] = { ...localVaultCache[index], ...songData };
        }

        localStorage.setItem('speckify_vault', JSON.stringify(localVaultCache));

        const countEl = document.getElementById('song-count');
        if (countEl) countEl.textContent = localVaultCache.length;

        pendingSpotifyMeta = null;
        populateExplorerFilters();
        runLocalSearch();
        await fetchCurrentSong();
        document.getElementById('edit-modal').style.display = 'none';
    } catch (err) {
        console.error("Failed to save:", err);
    } finally {
        saveBtn.innerText = "Save Changes";
        saveBtn.disabled = false;
    }
}

function openDeleteModal(vaultId) {
    const song = localVaultCache.find(s => String(s.id) === String(vaultId));
    if (!song) return;

    pendingDeleteId = song.id;
    document.getElementById('delete-song-details').innerText = `${song.title || 'Unknown'} - ${song.artist || 'Unknown'}`;
    document.getElementById('delete-modal').style.display = 'flex';
}

function closeDeleteModal() {
    pendingDeleteId = null;
    document.getElementById('delete-modal').style.display = 'none';
}

async function confirmDeleteSong() {
    if (!pendingDeleteId) return;

    const delBtn = document.getElementById('confirm-delete-btn');
    delBtn.innerText = "Deleting...";
    delBtn.disabled = true;

    try {
        const { error } = await supabaseClient.from('harmonic_vault').delete().eq('id', pendingDeleteId);
        if (error) throw error;

        localVaultCache = localVaultCache.filter(s => String(s.id) !== String(pendingDeleteId));
        localStorage.setItem('speckify_vault', JSON.stringify(localVaultCache));

        const countEl = document.getElementById('song-count');
        if (countEl) countEl.textContent = localVaultCache.length;

        populateExplorerFilters();
        closeDeleteModal();
        runLocalSearch();
        fetchCurrentSong();
    } catch (err) {
        console.error("Failed to delete song:", err);
    } finally {
        delBtn.innerText = "Delete";
        delBtn.disabled = false;
    }
}

function openSyncModal(title, artist) {
    document.getElementById('sync-modal').style.display = 'flex';
    document.getElementById('modal-match-details').innerText = `${title} by ${artist}`;
}

function closeSyncModal() {
    document.getElementById('sync-modal').style.display = 'none';
}

async function confirmMetadataSync() {
    if (!latestData.vaultId || !latestData.spotifyId) return;
    const confirmBtn = document.getElementById('confirm-sync-btn');
    if (confirmBtn) {
        confirmBtn.innerText = "Syncing...";
        confirmBtn.disabled = true;
    }

    const updatePayload = {
        spotify_id: latestData.spotifyId,
        title: latestData.title,
        artist: latestData.artist,
        album: latestData.album,
        spotify_url: latestData.spotifyUrl
    };

    try {
        const { error } = await supabaseClient.from('harmonic_vault')
            .update(updatePayload)
            .eq('id', latestData.vaultId);

        if (error) throw error;

        const index = localVaultCache.findIndex(s => String(s.id) === String(latestData.vaultId));
        if (index !== -1) {
            localVaultCache[index] = { ...localVaultCache[index], ...updatePayload };
            localStorage.setItem('speckify_vault', JSON.stringify(localVaultCache));
        }

        populateExplorerFilters();
        runLocalSearch();
        closeSyncModal();
        await fetchCurrentSong();
    } catch (err) {
        console.error("Sync Failed", err);
    } finally {
        if (confirmBtn) {
            confirmBtn.innerText = "Confirm";
            confirmBtn.disabled = false;
        }
    }
}

async function executeDirectLink(vaultId, buttonElement) {
    if (!latestData || !latestData.spotifyId) {
        alert("No active Spotify track detected to link this to!");
        return;
    }
    const originalText = buttonElement.innerText;
    buttonElement.innerText = "LINKING...";
    buttonElement.style.background = "#e5a93b";
    buttonElement.disabled = true;

    const updatePayload = {
        spotify_id: latestData.spotifyId,
        title: latestData.title,
        artist: latestData.artist,
        album: latestData.album,
        spotify_url: latestData.spotifyUrl
    };

    try {
        const { error } = await supabaseClient.from('harmonic_vault')
            .update(updatePayload)
            .eq('id', vaultId);

        if (error) throw error;

        const index = localVaultCache.findIndex(s => String(s.id) === String(vaultId));
        if (index !== -1) {
            localVaultCache[index] = { ...localVaultCache[index], ...updatePayload };
            localStorage.setItem('speckify_vault', JSON.stringify(localVaultCache));
        }

        buttonElement.innerText = "LINKED!";
        buttonElement.style.background = "#2ea44f";
        buttonElement.disabled = true;
        populateExplorerFilters();
        runLocalSearch();
        await fetchCurrentSong();
    } catch (err) {
        buttonElement.innerText = "FAILED";
        buttonElement.style.background = "#cf222e";
        setTimeout(() => {
            buttonElement.innerText = originalText;
            buttonElement.style.background = "#1DB954";
            buttonElement.disabled = false;
        }, 2500);
    }
}

// ==========================================
// 8. EXPLORER SEARCH, FILTER & RENDER
// ==========================================
function runLocalSearch() {
    const searchInput = document.getElementById('vault-search');
    const rawSearchTerm = searchInput ? searchInput.value.trim() : "";

    const filterArtist = document.getElementById('vault-filter-artist')?.value || "";
    const filterKey = document.getElementById('vault-filter-key')?.value || "";
    const sortType = document.getElementById('vault-sort')?.value || "artist";

    if (!rawSearchTerm && !filterArtist && !filterKey) {
        document.getElementById('explorer-results').innerHTML = '';
        document.getElementById('pagination-controls').style.display = 'none';
        currentSearchArray = [];
        return;
    }

    const searchTokens = normalizeText(rawSearchTerm).split(/\s+/).filter(Boolean);
    const targetArtistKey = filterArtist ? normalizeArtistKey(filterArtist) : "";

    currentSearchArray = localVaultCache.filter(song => {
        if (targetArtistKey) {
            const songArtistKeys = extractSongArtists(song.artist, knownBaseArtistKeys).map(normalizeArtistKey);
            if (!songArtistKeys.includes(targetArtistKey)) return false;
        }
        if (filterKey && (song.user_key || "").trim() !== filterKey) return false;

        if (searchTokens.length > 0) {
            const combinedHaystack = [
                normalizeText(song.title),
                normalizeText(song.artist),
                normalizeText(song.user_key),
                normalizeText(song.chords),
                normalizeText(song.notes),
                (song.user_key || "").toLowerCase(),
                (song.chords || "").toLowerCase()
            ].join(" ");

            return searchTokens.every(token => combinedHaystack.includes(token));
        }

        return true;
    });

    currentSearchArray.sort((a, b) => {
        const valA = (a[sortType] || "").toLowerCase();
        const valB = (b[sortType] || "").toLowerCase();
        if (valA < valB) return -1;
        if (valA > valB) return 1;
        return 0;
    });

    currentPage = 1;
    renderPage();
}

function renderPage() {
    const container = document.getElementById('explorer-results');
    const paginationBox = document.getElementById('pagination-controls');
    container.innerHTML = "";

    if (currentSearchArray.length === 0) {
        container.innerHTML = '<p style="color: #888; text-align: center; margin: 10px 0; font-size: 13px;">No matches found.</p>';
        paginationBox.style.display = 'none';
        return;
    }

    paginationBox.style.display = 'flex';
    const pageItems = currentSearchArray.slice((currentPage - 1) * itemsPerPage, ((currentPage - 1) * itemsPerPage) + itemsPerPage);

    pageItems.forEach(song => {
        const div = document.createElement('div');
        div.className = "search-result-item";
        div.onclick = function () {
            document.querySelectorAll('.search-result-item').forEach(el => el.classList.remove('selected'));
            this.classList.add('selected');
        };

        div.innerHTML = `
            <div style="flex: 1; min-width: 0; padding-right: 8px;">
                <strong style="font-size: 15px;">${escapeHtml(song.title) || "Unknown"}</strong><br>
                <span style="font-size: 13px; color: #888;">${escapeHtml(song.artist) || "Unknown"}</span><br>
                <span style="font-size: 12px; color: var(--accent); font-weight: bold;">Key: ${escapeHtml(song.user_key) || "--"}</span>
            </div>
            <div style="display: flex; gap: 6px; align-items: center; flex-shrink: 0;">
                <button onclick="event.stopPropagation(); executeDirectLink('${song.id}', this)" class="link-action-btn" style="background: #1DB954; color: white; border: none; padding: 8px 10px; border-radius: 6px; font-weight: bold; font-size: 12px;">Link</button>
                <button onclick="event.stopPropagation(); openStandaloneEditModal('${song.id}')" class="edit-action-btn" style="background: #333; color: white; border: none; padding: 8px 10px; border-radius: 6px; font-size: 12px;">Edit</button>
                <button onclick="event.stopPropagation(); openDeleteModal('${song.id}')" class="delete-action-btn" style="background: var(--warning); color: white; border: none; padding: 8px 10px; border-radius: 6px; font-weight: bold; font-size: 12px;">Delete</button>
            </div>
        `;
        container.appendChild(div);
    });

    const totalPages = Math.ceil(currentSearchArray.length / itemsPerPage);
    document.getElementById('page-indicator').innerText = `Page ${currentPage} of ${totalPages}`;
    document.getElementById('prev-page-btn').disabled = (currentPage === 1);
    document.getElementById('prev-page-btn').style.opacity = (currentPage === 1) ? "0.3" : "1";
    document.getElementById('next-page-btn').disabled = (currentPage === totalPages) || (totalPages === 0);
    document.getElementById('next-page-btn').style.opacity = (currentPage === totalPages || totalPages === 0) ? "0.3" : "1";
}

function changePage(direction) {
    const totalPages = Math.ceil(currentSearchArray.length / itemsPerPage);
    currentPage += direction;
    if (currentPage < 1) currentPage = 1;
    if (currentPage > totalPages) currentPage = totalPages;
    renderPage();
    document.getElementById('explorer-results').scrollTop = 0;
}

// ==========================================
// 9. INITIALIZATION (BOOT) & WAKE-UP RECOVERY
// ==========================================
function handleAppWakeOrFocus() {
    if (!latestData.isLoggedIn || isActionPending) return;
    if (document.visibilityState && document.visibilityState !== 'visible') return;

    // Re-align the 10s heartbeat on wake and immediately re-sync (300ms dedups paired focus/visibility events)
    startHeartbeat();
    if (Date.now() - lastSongFetchAt > 300) {
        fetchCurrentSong();
    }
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
        handleAppWakeOrFocus();
    }
});
window.addEventListener('focus', handleAppWakeOrFocus);
window.addEventListener('pageshow', handleAppWakeOrFocus);
window.addEventListener('online', handleAppWakeOrFocus);

async function bootApp() {
    setAuthViewState(true);
    await fetchCurrentSong();
    startHeartbeat();
}

document.addEventListener('DOMContentLoaded', async () => {
    document.getElementById('spotify-login-btn').addEventListener('click', loginToSpotify);

    injectWheelIcon('edit-key', 'standard');
    injectWheelIcon('edit-spotify-camelot', 'camelot');

    // Instant localStorage vault preload (<10ms offline/5G startup), then cloud sync in background
    loadVaultFromStorage();
    const vaultSyncPromise = loadFullVault();

    const urlParams = new URLSearchParams(window.location.search);
    const code = urlParams.get('code');

    if (code) {
        await exchangeToken(code);
    } else if (localStorage.getItem('spotify_access_token')) {
        await bootApp();
    } else {
        setAuthViewState(false);
    }

    await vaultSyncPromise;
    if (latestData.isLoggedIn) {
        if (currentTrackTitle) {
            renderDashboardFromState();
        } else {
            await fetchCurrentSong();
        }
    }
});

if ('serviceWorker' in navigator && window.location.protocol === 'https:') {
    navigator.serviceWorker.register('./sw.js').then(() => console.log('Service Worker Registered'));
}

async function forceVaultSync() {
    const syncBtn = document.getElementById('force-sync-btn');
    if (syncBtn) syncBtn.style.transform = 'rotate(180deg)';

    try {
        await loadFullVault();
        await fetchCurrentSong();
    } catch (err) {
        console.error("Force sync failed", err);
    } finally {
        if (syncBtn) setTimeout(() => { syncBtn.style.transform = ''; }, 300);
    }
}

function clearSearch() {
    const searchInput = document.getElementById('vault-search');
    const artistFilter = document.getElementById('vault-filter-artist');
    const keyFilter = document.getElementById('vault-filter-key');

    if (searchInput) searchInput.value = '';
    if (artistFilter) artistFilter.value = '';
    if (keyFilter) keyFilter.value = '';

    runLocalSearch();
    if (searchInput) searchInput.focus();
}

// ==========================================
// 10. INTERACTIVE KEY WHEEL SELECTOR
// ==========================================
const camelotWheelData = [
    { num: 1, min: "1A", minKey: "G#m", minHex: "#6df2d9", maj: "1B", majKey: "B", majHex: "#49eccc" },
    { num: 2, min: "2A", minKey: "D#m", minHex: "#8df1ac", maj: "2B", majKey: "F#", majHex: "#5eec87" },
    { num: 3, min: "3A", minKey: "Bbm", minHex: "#b7f492", maj: "3B", majKey: "Db", majHex: "#94f059" },
    { num: 4, min: "4A", minKey: "Fm", minHex: "#e6d8a5", maj: "4B", majKey: "Ab", majHex: "#ddc876" },
    { num: 5, min: "5A", minKey: "Cm", minHex: "#fabfa3", maj: "5B", majKey: "Eb", majHex: "#f9a081" },
    { num: 6, min: "6A", minKey: "Gm", minHex: "#faadb8", maj: "6B", majKey: "Bb", majHex: "#f98792" },
    { num: 7, min: "7A", minKey: "Dm", minHex: "#faadce", maj: "7B", majKey: "F", majHex: "#f880b2" },
    { num: 8, min: "8A", minKey: "Am", minHex: "#ecade6", maj: "8B", majKey: "C", majHex: "#e784d7" },
    { num: 9, min: "9A", minKey: "Em", minHex: "#dab6f9", maj: "9B", majKey: "G", majHex: "#c694fd" },
    { num: 10, min: "10A", minKey: "Bm", minHex: "#bfcffe", maj: "10B", majKey: "D", majHex: "#a1b8fe" },
    { num: 11, min: "11A", minKey: "F#m", minHex: "#92e4f9", maj: "11B", majKey: "A", majHex: "#67daf8" },
    { num: 12, min: "12A", minKey: "C#m", minHex: "#6cf0f2", maj: "12B", majKey: "E", majHex: "#47eceb" }
];

let activeKeyInputId = null;
let activeKeyMode = 'standard';

function injectWheelIcon(inputId, mode) {
    const inputEl = document.getElementById(inputId);
    if (!inputEl || inputEl.parentElement.classList.contains('wheel-wrapper')) return;

    const wrapper = document.createElement('div');
    wrapper.className = 'wheel-wrapper';
    wrapper.style.cssText = 'position: relative; display: inline-block; width: 100%;';

    inputEl.parentNode.insertBefore(wrapper, inputEl);
    wrapper.appendChild(inputEl);
    inputEl.style.paddingRight = '35px';

    const iconBtn = document.createElement('button');
    iconBtn.type = "button";
    iconBtn.innerHTML = `
        <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor">
            <circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="2" fill="none" stroke-dasharray="4 2"/>
            <circle cx="12" cy="12" r="5" stroke="currentColor" stroke-width="2" fill="none"/>
        </svg>`;
    iconBtn.style.cssText = `
        position: absolute; right: 5px; top: 50%; transform: translateY(-50%);
        background: none; border: none; color: var(--accent, #1DB954); cursor: pointer;
        padding: 5px; display: flex; align-items: center; justify-content: center;
        -webkit-tap-highlight-color: transparent;
    `;

    iconBtn.onclick = (e) => {
        e.preventDefault();
        openKeyWheelModal(inputId, mode);
    };

    wrapper.appendChild(iconBtn);
}

function closeKeyWheelModal() {
    const modal = document.getElementById('key-wheel-modal');
    if (modal) modal.style.display = 'none';
    document.body.style.overflow = '';
}

function openKeyWheelModal(inputId, mode) {
    activeKeyInputId = inputId;
    activeKeyMode = mode;

    if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
    }

    let modal = document.getElementById('key-wheel-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'key-wheel-modal';
        modal.style.cssText = `
            position: fixed; top: 0; left: 0; width: 100vw; height: 100vh;
            background: rgba(0,0,0,0.85); z-index: 10000;
            display: flex; flex-direction: column; align-items: center; justify-content: center;
            touch-action: manipulation;
        `;

        const wheelContainer = document.createElement('div');
        wheelContainer.id = 'key-wheel-container';

        const closeBtn = document.createElement('button');
        closeBtn.innerText = "Close";
        closeBtn.style.cssText = `
            margin-top: 25px; padding: 12px 30px; background: #333; color: white;
            border: none; border-radius: 6px; cursor: pointer; font-size: 1em; font-weight: bold;
            -webkit-tap-highlight-color: transparent;
        `;
        closeBtn.onclick = closeKeyWheelModal;

        modal.appendChild(wheelContainer);
        modal.appendChild(closeBtn);
        document.body.appendChild(modal);

        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeKeyWheelModal();
        });
    }

    const wheelContainer = document.getElementById('key-wheel-container');
    const scale = Math.min(1, (window.innerWidth * 0.88) / 400);
    wheelContainer.style.cssText = `
        position: relative; width: 400px; height: 400px;
        background: #121212; border-radius: 50%; box-shadow: 0 10px 30px rgba(0,0,0,0.5);
        transform: scale(${scale}); transform-origin: center center;
    `;

    document.body.style.overflow = 'hidden';
    renderWheelWedges();
    modal.style.display = 'flex';
}

function renderWheelWedges() {
    const container = document.getElementById('key-wheel-container');
    container.innerHTML = "";

    const centerX = 200;
    const centerY = 200;
    const majorRadius = 140;
    const minorRadius = 80;

    const currentInputVal = (document.getElementById(activeKeyInputId)?.value || "").trim().toLowerCase();
    const rotationOffset = activeKeyMode === 'standard' ? 120 : 0;

    camelotWheelData.forEach(item => {
        const angleDeg = (item.num * 30) - 90 + rotationOffset;
        const angleRad = angleDeg * (Math.PI / 180);

        const isTopWedge = activeKeyMode === 'camelot' ? item.num === 12 : item.num === 8;

        // Major Outer Ring
        const majX = centerX + majorRadius * Math.cos(angleRad) - 25;
        const majY = centerY + majorRadius * Math.sin(angleRad) - 25;
        const majLabel = activeKeyMode === 'camelot' ? item.maj : item.majKey;
        const isMajSelected = currentInputVal === majLabel.toLowerCase();

        container.appendChild(
            createWedgeBtn(majX, majY, majLabel, item.majHex, isTopWedge, false, isMajSelected)
        );

        // Minor Inner Ring
        const minX = centerX + minorRadius * Math.cos(angleRad) - 20;
        const minY = centerY + minorRadius * Math.sin(angleRad) - 20;
        const minLabel = activeKeyMode === 'camelot' ? item.min : item.minKey;
        const isMinSelected = currentInputVal === minLabel.toLowerCase();

        container.appendChild(
            createWedgeBtn(minX, minY, minLabel, item.minHex, isTopWedge, true, isMinSelected)
        );
    });

    // Center Display
    const centerText = document.createElement('div');
    centerText.innerText = activeKeyMode === 'camelot' ? "Spotify\nCamelot" : "Standard\nKeys";
    centerText.style.cssText = `
        position: absolute; top: 160px; left: 160px; width: 80px; height: 80px;
        display: flex; align-items: center; justify-content: center;
        text-align: center; color: #fff; font-size: 0.85em; font-weight: bold; pointer-events: none;
    `;
    container.appendChild(centerText);
}

function createWedgeBtn(x, y, label, color, isTop, isInner = false, isSelected = false) {
    const btn = document.createElement('button');
    const size = isInner ? 40 : 50;

    btn.innerText = label;

    const borderStyle = isSelected ? '3px solid #ffffff' : '2px solid #222';
    const shadowStyle = isSelected
        ? '0 0 15px rgba(255, 255, 255, 0.9), 0 4px 10px rgba(0,0,0,0.5)'
        : '0 4px 6px rgba(0,0,0,0.3)';
    const initialTransform = isSelected ? 'scale(1.18)' : 'scale(1)';
    const zIndex = isSelected ? '10' : '1';

    btn.style.cssText = `
        position: absolute; left: ${x}px; top: ${y}px;
        width: ${size}px; height: ${size}px;
        border-radius: 50%; border: ${borderStyle};
        background: ${color}; color: #000;
        font-weight: bold; font-size: ${isInner ? '0.7em' : '0.9em'};
        cursor: pointer; box-shadow: ${shadowStyle};
        transform: ${initialTransform}; z-index: ${zIndex};
        transition: transform 0.15s ease, box-shadow 0.15s ease;
        -webkit-tap-highlight-color: transparent;
    `;

    btn.onclick = () => {
        const input = document.getElementById(activeKeyInputId);
        if (input) {
            input.value = label;
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        closeKeyWheelModal();
    };

    return btn;
}