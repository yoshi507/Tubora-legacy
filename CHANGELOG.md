# Changelog

All notable changes to Tubora are documented here. The format is based
on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to the versioning inherited from FreeTube.

## [Unreleased]

### Added

- Liquid-glass UI across desktop and Android (top bar, navigation,
  cards, sheets, menus) with a glass on/off switch, adjustable
  transparency/blur, and a solid-surface fallback for reduced
  transparency and low-end devices.
- Device sync completion: persistent QR pairing, paired-device
  management, library merge with deletion tombstones, automatic sync
  while the app is running, and support for a user-configured TURN
  relay (Tubora operates no relay or cloud storage).
- Music mode: tap the Tubora wordmark to switch to an audio-first
  layout with queue, mini-player, shuffle/repeat, sleep timer and
  audio-only playback, plus downloads/offline with storage management.
- IP-block resilience ladder: session/PO-token recovery, Innertube
  client rotation, health-checked Invidious/Piped fallback, per-route
  user proxy, backoff, and an error surface that says which routes
  were tried.
- Import/export everything: pure, tested parsers/serialisers for
  FreeTube `.db`, NewPipe JSON and YouTube/Takeout (subscriptions CSV/
  JSON/OPML, playlist CSVs, watch-history JSON), plus a single-file
  Tubora full backup (profiles, playlists, history, optional settings).
- Continue watching (resume positions, progress, finished-video
  handling) and watch-later/up-next queue logic helpers.
- Local channel notifications: opt-in interval polling of the
  subscription feed with seen-video dedupe; web Notification API on
  desktop, Capacitor local notifications on Android. No push server.
- Accessibility layer: visible keyboard focus over glass, high-contrast
  and larger-text modes, reduced motion/transparency (OS media queries
  and in-app toggles), forced-colours support, larger touch targets.
- Tests and CI gating: `pnpm test` (`node --test "tests/*.test.js"`) covering
  device sync, import/export, continue watching, queue and channel
  notifications; CI runs the suite as a gate before lint/pack and
  before mobile builds.
- Documentation: `docs/OVERHAUL.md` covering the glass switch, sync
  pairing and user-configured relay, music mode and downloads, the
  IP-block ladder, desktop/Android testing, and known limitations.

### Changed

- README restructured around the overhaul, with development and testing
  instructions including the unit-test suite.
