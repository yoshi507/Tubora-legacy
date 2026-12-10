# Tubora overhaul — how the new pieces work

This document describes the overhaul workstreams: the liquid-glass UI and
its on/off switch, device sync with QR pairing and a user-configured
relay, music mode and downloads, the IP-block resilience ladder, the
extras (import/export, continue watching, channel notifications,
accessibility), how to test on desktop and Android, and the known
limitations. It is written for contributors; user-facing summaries live
in the README and CHANGELOG.

Stack note: Tubora stays JavaScript + Vue 3 + Electron (desktop) +
Capacitor (Android/iOS) on the FreeTube foundation. The extraction layer
(`youtubei.js`, PO tokens, Shaka) is the fragile, valuable part, and it
is a JavaScript ecosystem — a rewrite would have to reimplement it.

## Liquid glass and the glass switch

- Design tokens live in `src/renderer/themes.css` as `--tubora-glass-*`
  custom properties (surface, border, shadow, blur radius, opacity),
  driven by the existing Theme Settings transparency/blur controls.
- Glass is applied to the top bar, side/bottom navigation, cards,
  sheets, menus and toasts, with specular edge highlights and the
  electric-blue accent. Android gets a floating glass bottom nav with a
  pill indicator, safe-area padding and larger touch targets.
- **The switch:** Theme Settings has a glass on/off toggle. Turning it
  off (or enabling reduce-transparency / a low-end-device mode) sets the
  glass opacity to 1 and blur to 0, falling back to solid surfaces.
  This matters because `backdrop-filter` blur is the main jank risk on
  weaker Android devices; the fallback keeps the layout identical.
- Accessibility overrides layer on top via `src/renderer/a11y.css`
  (see below): `prefers-reduced-transparency`, `prefers-reduced-motion`,
  forced-colours mode, high-contrast and larger-text classes.

## Device sync: QR pairing + user-configured relay

- **Pairing:** two-step WebRTC offer/answer exchange via QR codes (scan
  device A's code on device B, then B's response code on A). No Tubora
  account, no signalling server, no cloud storage. Paired-device
  identities persist, so QR is only needed for first pairing and adding
  devices; paired devices can be renamed/revoked in Settings.
- **Transport:** direct WebRTC data channel, DTLS plus an AES-GCM layer
  keyed from the pairing secret. Library snapshots (profiles/
  subscriptions, playlists, watch history + playback positions, opt-in
  settings categories) merge with per-record timestamps and deletion
  tombstones, so deletes propagate instead of resurrecting.
- **Auto-sync:** every five minutes, on visibility return and on network
  reconnect, while the app process is alive. There is no OS-level
  background sync yet (see limitations).
- **Discovery/relay:** Google's public STUN is used only for network
  discovery. On networks that block direct peer connections (strict NAT,
  AP isolation), the user may configure **their own** TURN relay in
  Settings; Tubora ships no relay of its own and no library data ever
  goes to a Tubora-operated server. A user-configured relay only sees
  encrypted traffic. Manual QR re-pairing remains the fallback when
  discovery fails entirely.

## Music mode and downloads

- Tapping the Tubora wordmark/logo in the top bar toggles **Tubora
  Music**: an audio-first layout (home mixes/recently played, album-art
  cards, queue, persistent mini-player, full-screen player with
  artwork-derived glass tint, lyrics where available, sleep timer,
  shuffle/repeat). It reuses the same playlists/history — same library,
  different face, no data fork. The mode persists per device.
- Audio-only playback saves data/battery. Background audio and
  lock-screen/media-session controls on Android need the native plugin
  work noted in limitations; desktop gets keyboard media keys.
- **Downloads/offline** (where formats allow) pair with music mode:
  downloaded items get storage management (size, delete, location).
  Downloaded media files themselves do **not** sync between devices —
  at most a download list syncs, and the other device fetches its own
  copy. Respect the source's terms and your local law when downloading.

## IP-block resilience ladder

When YouTube blocks or rate-limits an IP ("sign in to confirm you're not
a bot", 403/429), Tubora works through a ladder, in order, and shows
which route is in use instead of spinning silently:

1. **Session hygiene:** fresh Innertube session + PO-token regeneration,
   correct client context, self rate-limiting, aggressive caching of
   thumbnails/metadata/feeds. Hammering makes blocks worse.
2. **Client diversity:** rotate Innertube client types (WEB, ANDROID,
   IOS, TVHTML5, WEB_EMBEDDED) per request type where `youtubei.js`
   supports it; blocks are often client-specific.
3. **Route fallback:** local API → health-checked Invidious instances
   (user-editable list) → Piped for metadata/search, with per-route
   health scoring so dead instances are skipped, plus timeouts,
   cancellation, dedupe and exponential backoff with jitter.
4. **User proxy:** the external-proxy setting is surfaced on Android
   too, with per-route options (extraction via proxy, media direct).
   For a hard IP block, a VPN/proxy the user controls is the real fix.
5. **Honesty:** if every route fails, the error surface says so, lists
   what was tried, and suggests waiting or switching network/proxy
   rather than retrying aggressively.

No DRM circumvention, no account automation, no fake engagement — this
is a local client being a good citizen and failing gracefully.

## Extras

### Import/export everything

`src/renderer/helpers/importExport.js` is a pure, tested module (no
store/DOM/filesystem access) covering:

- **FreeTube/Tubora `.db`** (NDJSON): profiles/subscriptions (including
  the old flat format), playlists (including the old JSON-array export),
  watch history.
- **NewPipe JSON:** subscriptions (non-YouTube services skipped) and
  playlists.
- **YouTube/Takeout:** subscriptions CSV, subscriptions JSON
  (Data API shape), subscriptions OPML, per-playlist Takeout CSVs,
  watch-history JSON (ads/removed videos skipped, "Watched" prefix
  stripped).
- **Tubora full backup:** one JSON file with profiles, playlists,
  history and optionally settings (`createFullBackup` /
  `parseFullBackup`). Settings may contain proxy credentials — the UI
  must warn before including them.
- `detectImportFormat(filename, content)` sniffs a file so the UI can
  route it; `mergeSubscriptions` / `mergePlaylists` merge without
  duplicating (playlists match by `_id`, then name; duplicate-video
  playlists keep duplicates via `playlistItemId`/`timeAdded`).

Takeout/NewPipe playlist imports only contain video IDs, so titles and
authors come back blank for the caller to backfill from the API.

### Continue watching + watch-later queue

`src/renderer/helpers/continueWatching.js` is pure logic over the
existing history/playlist record shapes:

- `buildContinueWatching(history)` — in-progress videos (≥10s watched,
  <95% and not within the last 30s of a long video, not live), most
  recent first, deduped, annotated with `resumePosition` (5s rewind),
  `progressFraction` and `remainingSeconds` for the progress bar.
- `upsertWatchPosition` / `markWatched` / `clearWatchProgress` — record
  positions; finishing a video drops it from the row. Positions already
  sync via device sync, so the row is consistent across devices.
- Queue: `createQueue`, `addToQueue` (`position: 'next'` = "Play next",
  default append = watch later; re-adding moves instead of duplicating),
  `removeFromQueue`, `moveInQueue` (drag reorder), `nextInQueue`,
  `sortQueue`, `pruneCompletedFromQueue`, `queueFromPlaylist` (backs the
  built-in Watch Later playlist or a transient up-next queue).

### Channel notifications (local)

`src/renderer/helpers/channelNotifications.js` polls the subscription
feed on an interval and notifies about unseen videos. No push server.

- Opt-in only, off by default. Setting keys: `channelNotificationsEnabled`
  (false), `channelNotificationIntervalMinutes` (30, floored at 5),
  `channelNotificationChannelIds` (null = all channels),
  `channelNotificationsSeenVideoIds` (persisted seen set, capped).
- The first poll after enabling **seeds** the seen set silently — no
  notification flood for videos already in the feed.
- `createNotifier` picks Capacitor LocalNotifications when the plugin is
  provided (Android/iOS) and the web Notification API otherwise
  (desktop). Permission denial resolves `false`, never throws.
- Polling only runs while the app is alive; there is no background
  wake-up yet (see limitations).

### Accessibility

`src/renderer/a11y.css` is an additive layer loaded after `themes.css`:

- Strong `:focus-visible` outlines with a contrasting halo over glass.
- `prefers-reduced-motion` and `prefers-reduced-transparency` honoured
  automatically; `.tubora-reduce-motion` / `.tubora-reduce-transparency`
  classes give the same effect from an in-app setting.
- `.tubora-high-contrast`: opaque surfaces, full-strength secondary
  text, underlined links. `.tubora-larger-text`: 112.5% base size.
- Forced-colours (Windows High Contrast) support, 44px touch-target
  utility, screen-reader-only text and skip-link styles.
- Suggested setting keys (all boolean, default false): `largerText`,
  `highContrast`, `reduceMotion`, `reduceTransparency`, toggled as
  classes on `<html>`.

## Wiring checklist (coordinator)

The extras helpers are deliberately decoupled; these integration points
remain for whoever owns App.vue/store/settings/views:

1. `a11y.css`: add `<style src="./a11y.css" />` after the `themes.css`
   style tag in `App.vue`; add the four a11y setting keys + toggles and
   bind the classes on `<html>`.
2. Import/export: point DataSettings' file handlers at
   `detectImportFormat` + the parsers/serialisers (replacing the inline
   copies), add "Export/Import full backup" buttons, and backfill blank
   titles/authors for Takeout/NewPipe playlist imports.
3. Continue watching: render a home/subscriptions row from
   `buildContinueWatching(getHistoryCacheSorted)`, seek to
   `resumePosition` on click, and feed player position updates through
   `upsertWatchPosition` (or the existing `updateWatchProgress` action,
   keeping thresholds from this module). Wire "Play next"/"Watch later"
   menu items to the queue helpers; persist the watch-later queue as the
   Watch Later playlist's videos.
4. Notifications: add the four setting keys to
   `store/modules/settings.js` defaults, a Settings toggle + interval
   picker, start/stop the poller from App.vue with the subscription
   feed fetcher, persist `onSeenChanged`, and add
   `@capacitor/local-notifications` to `mobile/package.json` for
   Android. Request notification permission only when enabling.

## Testing

```sh
pnpm install
pnpm test            # node --test "tests/*.test.js" (device sync, import/export,
                     # continue watching, channel notifications)
pnpm run lint        # eslint + stylelint
pnpm run dev         # desktop (Electron) dev build
pnpm run dev:web     # web renderer only, for quick UI checks
```

CI: `.github/workflows/linter.yml` runs a fast `test` job
(`node --test "tests/*.test.js"`, no install) that gates the lint + webpack pack
job; `.github/workflows/mobile-build.yml` runs the same tests before
building Android/iOS.

### Desktop

1. `pnpm run dev`, check glass on/off in Theme Settings, keyboard focus
   visibility (Tab through the UI), reduced-motion/transparency via OS
   settings or the in-app toggles.
2. Data Settings: export subscriptions/playlists/history in each format
   and re-import; import a Takeout `subscriptions.csv` and a NewPipe
   export; round-trip a full backup.
3. Watch part of a video, go home: it appears in Continue Watching with
   a progress bar and resumes ~5s before where you left off. Finish it:
   it leaves the row.
4. Pair with a second device via QR, confirm library merge and that
   playback positions/continue-watching match.

### Android

1. Build via CI (`mobile-build.yml` artifacts) or locally:
   `pnpm run pack:web`, then in `mobile/`: `npm install`,
   `npx cap sync android`, open/build with Gradle/Android Studio.
   The release APK is currently debug-signed (see limitations) —
   sideload it; it is not Play Store ready.
2. Check the floating glass bottom nav, safe areas, touch targets,
   label truncation, and glass performance; toggle glass off and
   confirm the solid fallback.
3. Enable channel notifications, grant permission, confirm no flood on
   first poll and a local notification for a genuinely new upload.
4. Pair with desktop via QR on the same Wi-Fi; test again with a
   user-configured TURN relay on a restrictive network.
5. Music mode: toggle via the wordmark, queue/mini-player behaviour,
   audio-only playback, downloads and storage management.

## Known limitations

- **No OS-level background sync or notifications:** sync and channel
  polling pause when the app is closed/suspended. Android foreground
  service / WorkManager and desktop tray sync are future work.
- **No TURN relay is provided:** off-LAN/restrictive-network sync needs
  a relay the user configures themselves; LAN discovery varies by
  router (AP isolation breaks it — manual QR fallback stays).
- **Mobile playback is a WebView**, not a native engine: background
  audio and lock-screen controls need native plugin work and
  battery-optimisation handling; picture-in-picture/casting are later.
- **Android release is debug-signed** and not store-ready; Play Store
  distribution would also raise policy questions for a YouTube client —
  sideload/F-Droid-style distribution is the realistic route. Desktop
  packaging QA (Windows/macOS icons, signing) is incomplete.
- **Extractor breakage is a when, not if:** YouTube changes break
  `youtubei.js`/PO-token flows; staying close to FreeTube upstream and
  fixture tests are the mitigation. A hard IP block cannot be fully
  beaten locally — the ladder buys resilience, not immunity.
- **Glass blur cost:** `backdrop-filter` can tank low-end Android
  devices; the glass switch / low-end fallback is the answer, and
  real-device testing beyond a Galaxy S23+-class phone is still needed.
- **Import gaps:** Takeout/NewPipe playlists carry only video IDs
  (titles/authors need API backfill); channel handles (`@name`) without
  IDs can't be imported; downloaded media files don't sync.
