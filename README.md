# Tubora

**A privacy-focused YouTube client, built on the open-source FreeTube project.**

Tubora is an independent community fork of [FreeTube](https://github.com/FreeTubeApp/FreeTube). It aims to keep the privacy-respecting playback and library features that make FreeTube useful while developing a distinctive interface and new cross-device capabilities.

## Project status

Tubora is an active fork and rebrand. It retains the upstream FreeTube playback and library foundation while introducing its own visual identity and cross-platform build targets.

### Inherited features

- Privacy-focused YouTube playback
- Local subscriptions, profiles, playlists and watch history
- SponsorBlock and DeArrow
- Built-in and Invidious extractor options
- Configurable external proxy support
- Themes, keyboard shortcuts, picture-in-picture and more

### Tubora work in progress

- Tubora branding, application identity and deep-link scheme
- Liquid-glass styling across the top navigation, side navigation and cards
- Electric-blue default accent, with existing colour customisation retained
- Adjustable glass transparency and blur in Theme Settings
- Responsive mobile layout and Capacitor Android/iOS build scaffolding
- Encrypted peer-to-peer device pairing through an offline offer/answer QR exchange, library merge, deletion tombstones, and automatic sync every five minutes while the app is running
- Fork-specific desktop build and release workflows

### Still to implement before a full release

- OS-level background sync while the app is closed or suspended, and optional TURN fallback for restrictive networks
- A fully native mobile playback engine and background audio integrations
- More resilient proxy and YouTube IP-block recovery, with clear failure reporting
- Replacement Windows and macOS binary application icons
- Successful full desktop packaging and platform QA; Android debug and iOS simulator builds already pass in CI, but store signing and native integrations remain

The mobile target currently packages the responsive web renderer in native application shells. It is not yet a feature-complete native mobile client. Device pairing uses an offline two-step WebRTC offer/answer exchange: scan the first device's QR code on the second, then scan the response QR on the first. No Tubora account, signalling relay, cloud database or library storage is involved. Once paired, encrypted library snapshots travel over the direct WebRTC data channel; Settings offers manual two-way sync and automatic sync every five minutes or when the app becomes visible or the network returns while the app process remains alive. The Settings panel may be closed after pairing. Deletion tombstones cover profiles, subscriptions, playlists, playlist items, watch history and search history. Google's public STUN service is used only for network discovery; users may optionally configure a TURN provider for networks that block direct connections. Sync pauses when the operating system suspends or terminates the app.

## The overhaul

Tubora is being overhauled on the existing JavaScript/Vue/Electron + Capacitor stack (the FreeTube extraction layer is the valuable, fragile part, and it is a JavaScript ecosystem). The full write-up — design, wiring, testing and known limitations — is in [docs/OVERHAUL.md](./docs/OVERHAUL.md); notable changes are tracked in [CHANGELOG.md](./CHANGELOG.md).

- **Liquid glass everywhere, with a switch.** Glass top bar, navigation, cards, sheets and menus on desktop and Android, driven by Theme Settings transparency/blur. Turn glass off (or enable reduce-transparency / low-end mode) for solid surfaces with identical layout — `backdrop-filter` blur is the main jank risk on weaker Android devices.
- **Local sync with QR pairing.** Pair devices once by scanning QR codes; library snapshots then sync automatically over an encrypted direct WebRTC channel — no account, no cloud, no Tubora server. On restrictive networks you may configure **your own** TURN relay; Tubora operates none, and a relay only ever sees encrypted traffic.
- **Music mode + downloads.** Tap the Tubora wordmark to switch to an audio-first layout (queue, mini-player, shuffle/repeat, sleep timer, audio-only playback) over the same library, with downloads/offline and storage management where formats allow.
- **IP-block resilience ladder.** Session/PO-token recovery, Innertube client rotation, health-checked Invidious/Piped fallback, per-route user proxy, backoff, and an error surface that says which routes were tried instead of spinning silently. A hard IP block still needs a network/proxy change — the ladder buys resilience, not immunity.
- **Extras.** Import/export everything (FreeTube `.db`, NewPipe, YouTube Takeout, single-file Tubora backup), continue watching with synced resume positions, watch-later/up-next queue, opt-in local channel notifications (no push server), and an accessibility pass: visible focus over glass, high contrast, larger text, reduced motion/transparency.

Known limitations include no OS-level background sync/notifications yet, WebView (not native) mobile playback, and a debug-signed Android release — see [docs/OVERHAUL.md](./docs/OVERHAUL.md#known-limitations).

## Development

Tubora inherits FreeTube's Electron and Vue-based application architecture.

Requirements and setup:

- Git
- Node.js (use the version specified by the upstream project)
- pnpm

```sh
git clone https://github.com/yoshi507/Tubora.git
cd Tubora
pnpm install
pnpm run dev
```

Run the unit tests (device sync, import/export, continue watching, queue, channel notifications) and lint checks with:

```sh
pnpm test
pnpm run lint
```

See [docs/OVERHAUL.md](./docs/OVERHAUL.md#testing) for desktop and Android testing steps.

## Upstream project and acknowledgements

Tubora is based on [FreeTube](https://github.com/FreeTubeApp/FreeTube) by the FreeTube contributors. The upstream project and its contributors retain their original copyright and attribution. Tubora is an independent fork and is not an official FreeTube release.

## Licence

Tubora is distributed under **GNU Affero General Public License version 3 only (AGPL-3.0-only)**, in accordance with the upstream project. See [LICENSE](./LICENSE) for the full licence text.

Changes and redistributed versions must comply with the AGPL and preserve applicable copyright and licence notices.
