---
description: Locked-in workspace guardrails, PWA offline rules, and desktop-parity contracts for Speckify-Mobile (Cloudflare Pages PWA).
---

# Speckify-Mobile — Locked-In Workspace Rules (`GEMINI.md`)

**Speckify-Mobile** (`v1.1.4`) is the standalone, zero-backend **Cloudflare Pages PWA** companion to the desktop **Speckify** stage rig (`C:\Users\penin\Desktop\Speckify`). It runs directly in mobile browsers / installed home-screen PWAs (Pixel phone, Samsung tablet) over 5G or completely offline using direct **Spotify PKCE**, direct **Supabase (`@supabase/supabase-js@2`)**, a network-first **Service Worker (`sw.js`)**, and **`localStorage` (`speckify_vault`)**.

For full project history, live festival A/V rig context, and the 24-column `harmonic_vault` Supabase schema, see `C:\Users\penin\Desktop\Speckify\docs\SPECKIFY_REFERENCE.md`.

---

## 1. Non-Negotiable Guardrails

1. **Decoupled Static PWA Only:** Keep `Speckify-Mobile` 100% static HTML/CSS/JS with zero Node.js, Electron, Express, or bundler build steps so GitHub → Cloudflare Pages deploys directly from repository root without touching or risking the desktop stage rig.
2. **Spotify PKCE & Dual Redirect URI Workflow Are Final:** Do **not** question, flag, or alter `SPOTIFY_CLIENT_ID`, the Supabase anon client config, or the dual `REDIRECT_URI` setup in `js/app.js` (`window.location.origin + window.location.pathname` on `127.0.0.1`/`localhost` so VS Code **"Go Live"** local testing connects directly to Spotify before committing, and `'https://speckify-mobile.pages.dev/'` in production on Cloudflare Pages). Never block local Live Server Spotify login with warnings.
3. **Protect PKCE Refresh-Token Rotation (`inFlightRefresh`):** Spotify PKCE rotates refresh tokens on every refresh exchange. `refreshSpotifyToken()` **must** stay deduplicated via `inFlightRefresh` so concurrent `401` responses never send the same refresh token twice, and transient 5G/offline errors must **never** clear tokens or kick the user out to `#login-view` (only explicit `400`/`401` rejections from `accounts.spotify.com/api/token` log out).
4. **Maintain Separation of Concerns (SoC):** Keep `index.html`, `css/styles.css`, `js/app.js`, `sw.js`, and `manifest.json` cleanly separated. Never combine HTML/CSS/JS into a single monolithic file.
5. **Service Worker Offline Discipline (`sw.js`):**
   - Pre-cache the static app shell (`/`, `/index.html`, `/css/styles.css`, `/js/app.js`, `/manifest.json`, `/icon-192.png`, `/icon-512.png`, and `https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2`).
   - Serve app-shell assets **Network-First with Offline Cache Fallback** so Cloudflare Pages updates take effect immediately online while booting offline with zero signal.
   - **Never** cache live `spotify.com` or `supabase.co` API calls or external album art images. **Always ask the user** how to increment `CACHE_NAME` (`patch`, `minor`, `major`, or keep current) before bumping versions, keeping it aligned with Desktop `package.json` (currently `1.1.4`).
6. **Instant `localStorage` Boot & Offline Vault Access:** Always call `loadVaultFromStorage()` synchronously on `DOMContentLoaded` before awaiting `loadFullVault()`, and always keep `#explorer-view` visible even when logged out of Spotify.
7. **Mobile Touch UX Safeguards:** Keep `font-size: 16px` on `.vault-search-input` and `.modal-input` (prevents mobile browser auto-zoom on focus), **never** auto-focus inputs when opening `#edit-modal` (keeps the mobile virtual keyboard closed so the Interactive Key Wheel is unobstructed), preserve `#sync-modal` confirmation for `LINK ID` / `UPDATE TEXT` fat-finger protection, and keep viewport scaling on `#key-wheel-container`.

---

## 2. Locked-In Feature Parity with Desktop (`v1.1.4`)

- **Two Distinct "Add New" Flows (Do Not Conflate):**
  - **Top Dashboard `ADD NEW` (`#sync-status-btn` → `openStandaloneEditModal(null, true)`):** Immediately opens `#edit-modal` pre-filled with the *currently playing Spotify track's* `title` and `artist` (without auto-opening the mobile keyboard) and locks `pendingSpotifyMeta` (`spotifyId`, `album`, `spotifyUrl`) so harmonic info can be selected via the Key Wheel and saved directly in one step. (`ADD NEW VERSION` passes `match` as `inheritedMatch`.)
  - **Vault Explorer `+ Add New` (`openStandaloneEditModal(null)`):** Immediately opens a **100% blank modal** (`pendingSpotifyMeta = null`, without auto-opening the mobile keyboard) for manual song entry with **`spotify_id: null`**—never prefill from Spotify and never attach `currentSpotifyTrackId`.
- **Vault Explorer Multi-Artist Filter (`populateExplorerFilters` & `runLocalSearch`):**
  - Uses the exact same two-pass collaboration splitter (`PROTECTED_COMMA_ARTISTS`, `,`/`;`/`feat.`/`ft.`/`with`, and vault-aware `&`/`and`) and case/apostrophe canonical deduplicator (`CloZee`/`Clozee`, `Maddy O'Neal`/`Maddy O'neal`) as Desktop.

---

## 3. Authoritative Workspace Map

```text
Speckify-Mobile/
├── GEMINI.md         # Auto-loaded Antigravity rules & guardrails (this file)
├── .gitignore        # Excludes OS/editor clutter and optional local dev files
├── index.html        # Mobile PWA shell (Login card, Now Playing card, Vault Explorer, Modals)
├── manifest.json     # Web App Manifest (standalone display, theme colors, 192/512 icons)
├── sw.js             # Service Worker (app-shell pre-cache, network-first offline fallback)
├── icon-192.png      # PWA home-screen & favicon asset (192x192)
├── icon-512.png      # PWA splash & store asset (512x512)
├── icon.svg          # Vector source emblem
├── css/
│   └── styles.css    # Mobile-optimized dark theme (16px inputs, touch targets, row actions)
└── js/
    └── app.js        # Spotify PKCE, Supabase sync, localStorage cache, matchLocal, filters, Key Wheel
```
