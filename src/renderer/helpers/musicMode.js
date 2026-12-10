// Tubora Music mode: pure queue / filtering / format-selection logic plus the
// (lazily imported) stream resolver. Everything except `resolveTrackStream`
// and the Media Session helpers is environment-free so it can be unit tested
// with plain `node --test` (see tests/music.test.js).
//
// Playback model: music mode deliberately does NOT reuse FtShakaVideoPlayer.
// That component is a full video UI bound to the Watch view's lifecycle
// (manifests, SponsorBlock, chapters, PiP...). Music mode is audio-first, so
// it plays a single audio-only format URL (the same formats the app already
// exposes via the local Innertube API / Invidious adaptiveFormats) through a
// persistent <audio> element owned by components/MusicPlayer. That is also
// what makes Media Session / lock-screen controls and (on Android, with the
// native plugin described at the bottom of this file) background audio
// possible at all.

export const MUSIC_PREFS_KEY = 'tubora-music-prefs-v1'

export const REPEAT_MODES = ['off', 'all', 'one']

export const DEFAULT_MUSIC_PREFS = {
  // Whether tapping the Tubora logo last left the app in music mode.
  // Persisted per device (localStorage), optionally syncable as a setting.
  modeEnabled: false,
  // Prefer a true audio-only stream over a muxed audio+video stream.
  audioOnly: true,
  shuffle: false,
  repeat: 'off',
  volume: 1,
  sleepTimerMinutes: null
}

/**
 * Normalise the many video shapes already in the app (history records,
 * playlist videos, subscription-cache videos, Invidious videos) into one
 * track shape used by music mode.
 * @param {object} video
 * @returns {{videoId: string, title: string, author: string, authorId: string|null,
 *   thumbnail: string, lengthSeconds: number|null, published: number|null,
 *   description: string|null, genre: string|null, isLive: boolean}|null}
 */
export function normalizeTrack(video) {
  if (!video || typeof video !== 'object') {
    return null
  }

  const videoId = video.videoId ?? video.id
  if (typeof videoId !== 'string' || videoId.length === 0) {
    return null
  }

  let thumbnail = null
  if (typeof video.thumbnail === 'string' && video.thumbnail.length > 0) {
    thumbnail = video.thumbnail
  } else if (Array.isArray(video.videoThumbnails) && video.videoThumbnails.length > 0) {
    // Invidious orders thumbnails largest first.
    thumbnail = video.videoThumbnails[0].url ?? null
  } else if (Array.isArray(video.thumbnails) && video.thumbnails.length > 0) {
    thumbnail = video.thumbnails[video.thumbnails.length - 1].url ?? null
  }

  return {
    videoId,
    title: typeof video.title === 'string' ? video.title : 'Unknown title',
    author: typeof video.author === 'string' ? video.author : 'Unknown artist',
    authorId: video.authorId ?? null,
    thumbnail: thumbnail ?? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    lengthSeconds: typeof video.lengthSeconds === 'number' ? video.lengthSeconds : null,
    published: typeof video.published === 'number' ? video.published : null,
    description: typeof video.description === 'string' ? video.description : null,
    genre: typeof video.genre === 'string' ? video.genre : null,
    isLive: video.isLive === true || video.liveNow === true
  }
}

export function formatTrackTime(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    return '0:00'
  }
  const total = Math.floor(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const paddedSecs = String(secs).padStart(2, '0')
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${paddedSecs}`
    : `${minutes}:${paddedSecs}`
}

export function normalizeTracks(videos) {
  if (!Array.isArray(videos)) {
    return []
  }
  const seen = new Set()
  const tracks = []
  for (const video of videos) {
    const track = normalizeTrack(video)
    if (track && !track.isLive && !seen.has(track.videoId)) {
      seen.add(track.videoId)
      tracks.push(track)
    }
  }
  return tracks
}

const MUSIC_TITLE_PATTERNS = [
  /\bofficial (audio|music video|video|lyric video)\b/i,
  /\b(lyrics?|lyric video)\b/i,
  /\b(full album|album|ep|single|soundtrack|ost)\b/i,
  /\b(remix|cover|acoustic|instrumental|karaoke|sped up|slowed)\b/i,
  /\b(live session|live at|live performance|unplugged)\b/i,
  /\b(ft\.|feat\.|featuring)\b/i,
  /\(audio\)|\[audio\]/i
]

/**
 * Heuristic only: Tubora has no authoritative "is music" flag for most
 * videos. Topic channels ("Artist - Topic") and an explicit Music genre
 * are strong signals; title patterns are weak ones. Used to *filter* home
 * rows, never to hide anything from the user permanently.
 * @param {object} track normalised track (or any video-shaped object)
 * @returns {boolean}
 */
export function isLikelyMusic(track) {
  if (!track) {
    return false
  }
  if (typeof track.author === 'string' && / - Topic$/i.test(track.author.trim())) {
    return true
  }
  if (typeof track.genre === 'string' && /^music$/i.test(track.genre.trim())) {
    return true
  }
  if (Array.isArray(track.musicTracks) && track.musicTracks.length > 0) {
    return true
  }
  const title = typeof track.title === 'string' ? track.title : ''
  return MUSIC_TITLE_PATTERNS.some((pattern) => pattern.test(title))
}

/**
 * Deterministic PRNG (mulberry32) so mixes are stable within a day and
 * unit tests are reproducible. Not for anything security related.
 * @param {number} seed
 * @returns {() => number} random in [0, 1)
 */
export function seededRandom(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function shuffled(array, random = Math.random) {
  const result = [...array]
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[result[i], result[j]] = [result[j], result[i]]
  }
  return result
}

/**
 * Build the audio-first home rows from data the app already has. No network
 * calls: history, playlists and the subscription cache are already loaded
 * by App.vue at startup.
 * @param {object} input
 * @param {object[]} [input.history] history records, newest first
 * @param {object[]} [input.playlists] user playlists ({_id, playlistName, videos})
 * @param {object[]} [input.subscriptionVideos] flattened subscription-cache videos
 * @param {object[]} [input.downloads] completed download records (metadata)
 * @param {number} [input.seed] mix seed; defaults to the current day
 * @returns {{recentlyPlayed: object[], mixes: object[], fromSubscriptions: object[],
 *   playlistMixes: object[], downloaded: object[]}}
 */
export function buildMusicHome({ history = [], playlists = [], subscriptionVideos = [], downloads = [], seed } = {}) {
  const historyTracks = normalizeTracks(history)
  const recentlyPlayed = historyTracks.filter(isLikelyMusic).slice(0, 24)
  // If the heuristic finds nothing (e.g. a history full of live sets with
  // plain titles), fall back to plain recent history rather than an
  // empty home screen.
  const recentFallback = recentlyPlayed.length > 0 ? recentlyPlayed : historyTracks.slice(0, 24)

  const subTracks = normalizeTracks(subscriptionVideos)
  const fromSubscriptions = subTracks.filter(isLikelyMusic).slice(0, 24)

  const daySeed = seed ?? Math.floor(Date.now() / 86400000)
  const mixPool = normalizeTracks([...recentFallback, ...fromSubscriptions])
  const mixes = []
  if (mixPool.length >= 3) {
    mixes.push({
      id: 'your-mix',
      title: 'Your Mix',
      subtitle: 'From your history and subscriptions',
      tracks: shuffled(mixPool, seededRandom(daySeed)).slice(0, 30)
    })
  }
  if (recentFallback.length >= 3) {
    mixes.push({
      id: 'recent-mix',
      title: 'Recently Played Mix',
      subtitle: 'Pick up where you left off',
      tracks: shuffled(recentFallback, seededRandom(daySeed + 1)).slice(0, 30)
    })
  }
  if (fromSubscriptions.length >= 3) {
    mixes.push({
      id: 'subscription-mix',
      title: 'New From Subscriptions',
      subtitle: 'Music from channels you follow',
      tracks: fromSubscriptions.slice(0, 30)
    })
  }

  const playlistMixes = []
  for (const playlist of playlists) {
    const tracks = normalizeTracks(playlist.videos).filter(isLikelyMusic)
    if (tracks.length >= 3) {
      playlistMixes.push({
        id: `playlist-${playlist._id}`,
        playlistId: playlist._id,
        title: playlist.playlistName,
        subtitle: `${tracks.length} tracks`,
        tracks
      })
    }
  }

  const downloaded = normalizeTracks(
    downloads.filter((download) => download.status === 'complete')
  )

  return {
    recentlyPlayed: recentFallback,
    mixes,
    fromSubscriptions,
    playlistMixes,
    downloaded
  }
}

// ---------------------------------------------------------------------------
// Queue
//
// State shape: { queue, index, order, shuffle, repeat }
// - `queue` is the user-visible list order.
// - `order` is the play order as indices into `queue`. Without shuffle it
//   is [0..n-1]; with shuffle the current track is first and the rest are
//   randomised. Keeping both means toggling shuffle off restores the
//   original order and the queue UI never jumps around.
// - `index` is the current position *in queue* (not in order).
// All functions are pure: they return a new state.
// ---------------------------------------------------------------------------

export function createQueue(tracks, { startIndex = 0, shuffle = false, repeat = 'off', random = Math.random } = {}) {
  const queue = normalizeTracks(tracks)
  const index = queue.length === 0 ? -1 : Math.min(Math.max(startIndex, 0), queue.length - 1)
  const state = {
    queue,
    index,
    order: queue.map((_, i) => i),
    shuffle: false,
    repeat: REPEAT_MODES.includes(repeat) ? repeat : 'off'
  }
  return shuffle && queue.length > 1 ? setShuffle(state, true, random) : state
}

export function currentTrack(state) {
  return state && state.index >= 0 ? state.queue[state.index] ?? null : null
}

function orderPosition(state) {
  return state.order.indexOf(state.index)
}

export function setShuffle(state, enabled, random = Math.random) {
  if (!state || state.queue.length === 0) {
    return { ...state, shuffle: enabled }
  }
  if (!enabled) {
    return {
      ...state,
      shuffle: false,
      order: state.queue.map((_, i) => i)
    }
  }
  const rest = state.queue.map((_, i) => i).filter((i) => i !== state.index)
  return {
    ...state,
    shuffle: true,
    order: [state.index, ...shuffled(rest, random)]
  }
}

export function setRepeat(state, repeat) {
  return { ...state, repeat: REPEAT_MODES.includes(repeat) ? repeat : 'off' }
}

export function cycleRepeat(state) {
  const next = REPEAT_MODES[(REPEAT_MODES.indexOf(state.repeat) + 1) % REPEAT_MODES.length]
  return setRepeat(state, next)
}

/**
 * Advance the queue.
 * @param {object} state
 * @param {object} [options]
 * @param {boolean} [options.auto] true when the track ended by itself
 *   (repeat-one restarts; repeat-off stops at the end). A manual "next"
 *   tap always moves, including past a repeat-one track.
 * @returns {{state: object, action: 'play'|'restart'|'stop', track: object|null}}
 */
export function queueNext(state, { auto = false } = {}) {
  const track = currentTrack(state)
  if (!track) {
    return { state, action: 'stop', track: null }
  }
  if (auto && state.repeat === 'one') {
    return { state, action: 'restart', track }
  }
  const position = orderPosition(state)
  if (position < state.order.length - 1) {
    const nextState = { ...state, index: state.order[position + 1] }
    return { state: nextState, action: 'play', track: currentTrack(nextState) }
  }
  if (state.repeat === 'all' && state.queue.length > 0) {
    const nextState = { ...state, index: state.order[0] }
    // Single-track queue with repeat-all is a restart, not a re-resolve.
    return { state: nextState, action: state.queue.length === 1 ? 'restart' : 'play', track: currentTrack(nextState) }
  }
  return { state, action: 'stop', track: null }
}

/**
 * Go back. Like every music app: if the track has been playing for more
 * than a few seconds, "previous" restarts it instead.
 */
export function queuePrevious(state, { currentTime = 0 } = {}) {
  const track = currentTrack(state)
  if (!track) {
    return { state, action: 'stop', track: null }
  }
  if (currentTime > 3) {
    return { state, action: 'restart', track }
  }
  const position = orderPosition(state)
  if (position > 0) {
    const nextState = { ...state, index: state.order[position - 1] }
    return { state: nextState, action: 'play', track: currentTrack(nextState) }
  }
  if (state.repeat === 'all' && state.queue.length > 1) {
    const nextState = { ...state, index: state.order[state.order.length - 1] }
    return { state: nextState, action: 'play', track: currentTrack(nextState) }
  }
  return { state, action: 'restart', track }
}

export function queueJumpTo(state, queueIndex) {
  if (queueIndex < 0 || queueIndex >= state.queue.length) {
    return { state, action: 'stop', track: null }
  }
  const nextState = { ...state, index: queueIndex }
  return { state: nextState, action: 'play', track: currentTrack(nextState) }
}

export function enqueueTracks(state, tracks, { playNext = false } = {}) {
  const additions = normalizeTracks(tracks)
  if (additions.length === 0) {
    return state
  }
  if (state.queue.length === 0) {
    return createQueue(additions, { shuffle: state.shuffle, repeat: state.repeat })
  }
  const queue = [...state.queue, ...additions]
  const additionIndices = additions.map((_, i) => state.queue.length + i)
  let order
  if (playNext) {
    const position = orderPosition(state)
    order = [
      ...state.order.slice(0, position + 1),
      ...additionIndices,
      ...state.order.slice(position + 1)
    ]
  } else {
    order = [...state.order, ...additionIndices]
  }
  return { ...state, queue, order }
}

export function removeFromQueue(state, queueIndex) {
  if (queueIndex < 0 || queueIndex >= state.queue.length) {
    return state
  }
  const queue = state.queue.filter((_, i) => i !== queueIndex)
  const order = state.order
    .filter((i) => i !== queueIndex)
    .map((i) => (i > queueIndex ? i - 1 : i))
  let index = state.index
  if (queueIndex < state.index) {
    index -= 1
  } else if (queueIndex === state.index) {
    // Point at whatever now sits in the removed slot (clamped). The caller
    // decides whether to start playing it.
    index = Math.min(queueIndex, queue.length - 1)
  }
  return { ...state, queue, order, index }
}

/** Tracks that will play after the current one, in play order. */
export function upNext(state, limit = 50) {
  const position = orderPosition(state)
  if (position === -1) {
    return []
  }
  return state.order
    .slice(position + 1, position + 1 + limit)
    .map((i) => ({ queueIndex: i, track: state.queue[i] }))
}

// ---------------------------------------------------------------------------
// Sleep timer
// ---------------------------------------------------------------------------

/**
 * Sleep timer with injectable clock/scheduler for tests.
 * Modes: a number of minutes, or 'end-of-track' (checked via
 * `handleTrackEnded()` from the player's ended handler).
 */
export class SleepTimer {
  constructor({ onExpire, now = () => Date.now(), setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout } = {}) {
    this.onExpire = onExpire ?? (() => {})
    this.now = now
    this.setTimeoutFn = setTimeoutFn
    this.clearTimeoutFn = clearTimeoutFn
    this.endsAt = null
    this.endOfTrack = false
    this.handle = null
  }

  start(minutes) {
    this.cancel()
    if (minutes === 'end-of-track') {
      this.endOfTrack = true
      return
    }
    if (typeof minutes !== 'number' || !(minutes > 0)) {
      return
    }
    this.endsAt = this.now() + minutes * 60000
    this.handle = this.setTimeoutFn(() => {
      this.endsAt = null
      this.handle = null
      this.onExpire()
    }, minutes * 60000)
  }

  cancel() {
    if (this.handle !== null) {
      this.clearTimeoutFn(this.handle)
      this.handle = null
    }
    this.endsAt = null
    this.endOfTrack = false
  }

  get active() {
    return this.endsAt !== null || this.endOfTrack
  }

  remainingMs() {
    return this.endsAt === null ? null : Math.max(0, this.endsAt - this.now())
  }

  /** @returns {boolean} true if playback should stop now */
  handleTrackEnded() {
    if (this.endOfTrack) {
      this.endOfTrack = false
      return true
    }
    return false
  }
}

// ---------------------------------------------------------------------------
// Format selection
//
// Accepts both format shapes the app already exposes:
// - local (youtubei.js Misc.Format): mime_type, has_audio, has_video,
//   bitrate, audio_quality, itag, content_length, url / signature_cipher /
//   cipher, freeTubeUrl (deciphered, legacy formats only), drm_*
// - Invidious adaptiveFormats / formatStreams: type, audioQuality, bitrate,
//   itag, clen, url, container, encoding
// DRM-protected formats are always excluded: music mode never circumvents
// DRM, it only picks among formats the app already surfaces for playback.
// ---------------------------------------------------------------------------

export function normalizeFormat(format) {
  if (!format || typeof format !== 'object') {
    return null
  }
  const mimeType = format.mime_type ?? format.mimeType ?? format.type ?? ''
  const hasAudio = format.has_audio ?? mimeType.startsWith('audio/') ?? Boolean(format.audioQuality ?? format.audio_quality)
  const hasVideo = format.has_video ?? mimeType.startsWith('video/')
  const bitrate = Number(format.bitrate) || 0
  return {
    raw: format,
    itag: format.itag ?? null,
    mimeType,
    hasAudio: Boolean(hasAudio),
    hasVideo: Boolean(hasVideo),
    audioOnly: Boolean(hasAudio) && !hasVideo,
    bitrate,
    contentLength: Number(format.content_length ?? format.clen) || null,
    url: format.freeTubeUrl ?? format.url ?? null,
    needsDecipher: !format.freeTubeUrl && !format.url && Boolean(format.signature_cipher ?? format.cipher),
    isDrm: Boolean(format.drm_families ?? format.drm_track_type),
    container: format.container ?? (mimeType.includes('mp4') ? 'mp4' : mimeType.includes('webm') ? 'webm' : null)
  }
}

function codecRank(mimeType) {
  // AAC in MP4 plays in every <audio> implementation Tubora ships on
  // (Electron, Android WebView, iOS WKWebView). Opus/WebM is fine on
  // Chromium but not iOS, so it ranks second.
  if (mimeType.startsWith('audio/mp4')) return 0
  if (mimeType.startsWith('audio/webm')) return 1
  if (mimeType.startsWith('audio/')) return 2
  return 3
}

/**
 * Pick the best format for a purpose.
 * @param {object[]} formats raw local or Invidious formats
 * @param {object} [options]
 * @param {'audio'|'video'} [options.kind] 'audio' prefers a true audio-only
 *   stream and only falls back to a muxed stream when `allowMuxedFallback`
 *   is set; 'video' only considers muxed streams (Tubora has no muxer, so
 *   separate audio+video downloads cannot be combined).
 * @param {number} [options.maxBitrate] soft cap for audio (default 192k:
 *   above that is inaudible for most sources and wastes data/storage)
 * @param {boolean} [options.allowMuxedFallback]
 * @returns {object|null} normalised format (see normalizeFormat)
 */
export function selectFormat(formats, { kind = 'audio', maxBitrate = 192000, allowMuxedFallback = true } = {}) {
  const candidates = (formats ?? [])
    .map(normalizeFormat)
    .filter((format) => format && !format.isDrm && (format.url || format.needsDecipher))

  if (kind === 'video') {
    const muxed = candidates.filter((format) => format.hasAudio && format.hasVideo)
    muxed.sort((a, b) => b.bitrate - a.bitrate)
    return muxed[0] ?? null
  }

  const audioOnly = candidates.filter((format) => format.audioOnly)
  if (audioOnly.length > 0) {
    audioOnly.sort((a, b) => {
      const rankDiff = codecRank(a.mimeType) - codecRank(b.mimeType)
      if (rankDiff !== 0) return rankDiff
      // Highest bitrate at or under the cap; if all are over, the lowest.
      const aOver = a.bitrate > maxBitrate
      const bOver = b.bitrate > maxBitrate
      if (aOver !== bOver) return aOver ? 1 : -1
      return aOver ? a.bitrate - b.bitrate : b.bitrate - a.bitrate
    })
    return audioOnly[0]
  }

  if (!allowMuxedFallback) {
    return null
  }
  const muxed = candidates.filter((format) => format.hasAudio && format.hasVideo)
  muxed.sort((a, b) => a.bitrate - b.bitrate)
  return muxed[0] ?? null
}

// ---------------------------------------------------------------------------
// Lyrics
//
// Honest scope: there is no lyrics database here. We surface, in order:
// 1. a caption track (manual preferred over auto-generated) parsed as
//    timed lines — for music videos with lyric captions this *is* lyrics;
// 2. a "Lyrics" section in the video description, if present.
// Otherwise the panel says lyrics aren't available for this track.
// ---------------------------------------------------------------------------

export function parseVtt(vttText) {
  if (typeof vttText !== 'string') {
    return []
  }
  const lines = []
  const blocks = vttText.replaceAll('\r\n', '\n').split(/\n\n+/)
  for (const block of blocks) {
    const blockLines = block.split('\n').filter((line) => line.trim().length > 0)
    const timingIndex = blockLines.findIndex((line) => line.includes('-->'))
    if (timingIndex === -1) {
      continue
    }
    const [startText, endText] = blockLines[timingIndex].split('-->').map((part) => part.trim().split(' ')[0])
    const text = blockLines
      .slice(timingIndex + 1)
      .join('\n')
      .replaceAll(/<[^>]+>/g, '')
      .trim()
    if (text.length === 0) {
      continue
    }
    const entry = { start: vttTimeToSeconds(startText), end: vttTimeToSeconds(endText), text }
    // Auto-captions repeat the previous line as they roll; drop exact dupes.
    if (lines.length === 0 || lines[lines.length - 1].text !== text) {
      lines.push(entry)
    }
  }
  return lines
}

function vttTimeToSeconds(text) {
  const parts = String(text).split(':').map(Number)
  if (parts.some(Number.isNaN)) {
    return 0
  }
  return parts.reduce((total, part) => total * 60 + part, 0)
}

export function extractLyricsFromDescription(description) {
  if (typeof description !== 'string' || description.length === 0) {
    return null
  }
  const lines = description.split('\n')
  const headingIndex = lines.findIndex((line) => /^\s*(lyrics?|song lyrics)\s*:?\s*$/i.test(line))
  if (headingIndex === -1) {
    return null
  }
  const collected = []
  for (const line of lines.slice(headingIndex + 1)) {
    // Stop at the next section heading / link block.
    if (/^\s*(https?:\/\/|follow|subscribe|credits?|produced by|written by)\b/i.test(line) && collected.length > 0) {
      break
    }
    collected.push(line)
  }
  const text = collected.join('\n').trim()
  return text.length >= 40 ? text : null
}

/**
 * @param {object} input
 * @param {{label?: string, language?: string, url: string, id?: string}[]} [input.captions]
 * @param {string|null} [input.description]
 * @param {string} [input.preferredLanguage]
 * @returns {{source: 'captions'|'description'|null, caption: object|null, text: string|null}}
 */
export function pickLyricsSource({ captions = [], description = null, preferredLanguage = 'en' } = {}) {
  const usable = captions.filter((caption) => caption && typeof caption.url === 'string')
  if (usable.length > 0) {
    const isAuto = (caption) => typeof caption.id === 'string' && caption.id.startsWith('a.')
    const sorted = [...usable].sort((a, b) => {
      const autoDiff = Number(isAuto(a)) - Number(isAuto(b))
      if (autoDiff !== 0) return autoDiff
      const aLang = a.language === preferredLanguage ? 0 : 1
      const bLang = b.language === preferredLanguage ? 0 : 1
      return aLang - bLang
    })
    return { source: 'captions', caption: sorted[0], text: null }
  }
  const text = extractLyricsFromDescription(description)
  if (text) {
    return { source: 'description', caption: null, text }
  }
  return { source: null, caption: null, text: null }
}

// ---------------------------------------------------------------------------
// Artwork tint
// ---------------------------------------------------------------------------

/**
 * Average colour of artwork pixels, biased toward saturated pixels so the
 * full-screen tint looks like the artwork rather than grey. Pure: the
 * component feeds it canvas ImageData.
 * @param {Uint8ClampedArray|number[]} data RGBA pixels
 * @returns {{r: number, g: number, b: number}|null}
 */
export function tintFromPixels(data) {
  if (!data || data.length < 4) {
    return null
  }
  let r = 0
  let g = 0
  let b = 0
  let weight = 0
  const step = Math.max(1, Math.floor(data.length / 4 / 1024)) * 4
  for (let i = 0; i + 2 < data.length; i += step) {
    const saturation = Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2])
    const w = 1 + saturation / 32
    r += data[i] * w
    g += data[i + 1] * w
    b += data[i + 2] * w
    weight += w
  }
  if (weight === 0) {
    return null
  }
  return { r: Math.round(r / weight), g: Math.round(g / weight), b: Math.round(b / weight) }
}

/** Deterministic fallback tint when artwork pixels can't be read (CORS). */
export function fallbackTintForTrack(track) {
  const key = track?.videoId ?? track?.title ?? 'tubora'
  let hash = 0
  for (let i = 0; i < key.length; i++) {
    hash = (Math.imul(hash, 31) + key.charCodeAt(i)) >>> 0
  }
  const hue = hash % 360
  return `hsl(${hue} 65% 32%)`
}

export function tintToCss(tint, alpha = 1) {
  if (!tint) {
    return null
  }
  return `rgb(${tint.r} ${tint.g} ${tint.b} / ${alpha})`
}

// ---------------------------------------------------------------------------
// Mode persistence
// ---------------------------------------------------------------------------

function defaultStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function loadMusicPrefs(storage = defaultStorage()) {
  if (!storage) {
    return { ...DEFAULT_MUSIC_PREFS }
  }
  try {
    const parsed = JSON.parse(storage.getItem(MUSIC_PREFS_KEY) || 'null')
    if (!parsed || typeof parsed !== 'object') {
      return { ...DEFAULT_MUSIC_PREFS }
    }
    return {
      ...DEFAULT_MUSIC_PREFS,
      ...parsed,
      repeat: REPEAT_MODES.includes(parsed.repeat) ? parsed.repeat : DEFAULT_MUSIC_PREFS.repeat,
      volume: typeof parsed.volume === 'number' ? Math.min(1, Math.max(0, parsed.volume)) : 1
    }
  } catch {
    return { ...DEFAULT_MUSIC_PREFS }
  }
}

export function saveMusicPrefs(prefs, storage = defaultStorage()) {
  if (!storage) {
    return
  }
  try {
    const current = loadMusicPrefs(storage)
    storage.setItem(MUSIC_PREFS_KEY, JSON.stringify({ ...current, ...prefs }))
  } catch {
    // Storage full / private mode: mode persistence is best-effort.
  }
}

// ---------------------------------------------------------------------------
// Stream resolution (browser/Electron only; lazily imported so the pure
// logic above stays testable in Node)
// ---------------------------------------------------------------------------

/**
 * Resolve playable stream candidates for a track, best first. The player
 * tries each candidate in order and advances on an <audio> error, because
 * a deciphered adaptive URL can still 403 (e.g. missing PO token) while a
 * muxed legacy URL or the Invidious route works.
 *
 * Candidate: { url, mimeType, audioOnly, source: 'offline'|'local'|'invidious',
 *              itag, bitrate }
 *
 * Also returns metadata the full-screen player needs (description, captions,
 * duration) so we don't fetch video info twice.
 *
 * @param {object} track normalised track
 * @param {object} [options]
 * @param {'local'|'invidious'} [options.backendPreference]
 * @param {boolean} [options.backendFallback]
 * @param {boolean} [options.audioOnly] when false, muxed is acceptable first
 * @param {string|null} [options.offlineUrl] downloaded copy, if any
 * @param {boolean} [options.proxyVideos]
 * @param {string} [options.invidiousInstanceUrl]
 * @returns {Promise<{candidates: object[], description: string|null,
 *   captions: object[], lengthSeconds: number|null, title: string,
 *   author: string, thumbnail: string}>}
 */
export async function resolveTrackStream(track, { backendPreference = 'local', backendFallback = true, audioOnly = true, offlineUrl = null, proxyVideos = false, invidiousInstanceUrl = '' } = {}) {
  const candidates = []
  if (offlineUrl) {
    candidates.push({ url: offlineUrl, mimeType: null, audioOnly: true, source: 'offline', itag: null, bitrate: null })
  }

  const meta = {
    description: track.description ?? null,
    captions: [],
    lengthSeconds: track.lengthSeconds ?? null,
    title: track.title,
    author: track.author,
    thumbnail: track.thumbnail
  }

  const order = backendPreference === 'invidious'
    ? ['invidious', ...(backendFallback ? ['local'] : [])]
    : ['local', ...(backendFallback ? ['invidious'] : [])]

  let lastError = null
  for (const backend of order) {
    try {
      const resolved = backend === 'local'
        ? await resolveLocal(track)
        : await resolveInvidious(track, { proxyVideos, invidiousInstanceUrl })
      candidates.push(...resolved.candidates)
      Object.assign(meta, resolved.meta)
      if (candidates.some((candidate) => candidate.source !== 'offline')) {
        break
      }
    } catch (error) {
      lastError = error
    }
  }

  if (candidates.length === 0) {
    throw lastError ?? new Error('No playable audio format was available for this track.')
  }

  // Audio-only candidates first when requested, offline always first.
  candidates.sort((a, b) => {
    if (a.source === 'offline') return -1
    if (b.source === 'offline') return 1
    if (audioOnly && a.audioOnly !== b.audioOnly) return a.audioOnly ? -1 : 1
    return 0
  })

  return { candidates, ...meta }
}

async function resolveLocal(track) {
  const { getLocalVideoInfo } = await import('./api/local.js')
  const { info } = await getLocalVideoInfo(track.videoId)

  const playability = info.playability_status?.status
  const adaptiveFormats = info.streaming_data?.adaptive_formats ?? []
  const isDrmProtected = adaptiveFormats.some((format) => format.drm_families || format.drm_track_type)
  if (isDrmProtected) {
    throw new Error('This track is DRM protected and cannot be played in Tubora Music.')
  }
  if (playability && playability !== 'OK' && !info.streaming_data) {
    throw new Error(info.playability_status?.reason || 'This track is unavailable.')
  }
  if (!info.streaming_data) {
    throw new Error('No streaming data was returned for this track.')
  }

  const candidates = []
  const bestAudio = selectFormat(adaptiveFormats, { kind: 'audio', allowMuxedFallback: false })
  if (bestAudio) {
    const url = await decipherLocalFormat(bestAudio)
    if (url) {
      candidates.push({
        url,
        mimeType: bestAudio.mimeType,
        audioOnly: true,
        source: 'local',
        itag: bestAudio.itag,
        bitrate: bestAudio.bitrate
      })
    }
  }

  // Legacy muxed formats are already deciphered by getLocalVideoInfo
  // (freeTubeUrl). They cost more data, so they are the fallback, and the
  // UI is honest about that via `audioOnly: false`.
  const legacy = selectFormat(info.streaming_data.formats ?? [], { kind: 'audio' })
  if (legacy?.url) {
    candidates.push({
      url: legacy.url,
      mimeType: legacy.mimeType,
      audioOnly: false,
      source: 'local',
      itag: legacy.itag,
      bitrate: legacy.bitrate
    })
  }

  if (candidates.length === 0) {
    throw new Error('No playable audio format was available for this track.')
  }

  const captions = (info.captions?.caption_tracks ?? []).map((caption) => {
    const url = new URL(caption.base_url)
    url.searchParams.set('fmt', 'vtt')
    return {
      id: caption.vss_id,
      url: url.toString(),
      label: caption.name?.text ?? caption.language_code,
      language: caption.language_code
    }
  })

  return {
    candidates,
    meta: {
      description: info.basic_info?.short_description ?? track.description ?? null,
      captions,
      lengthSeconds: info.basic_info?.duration ?? track.lengthSeconds ?? null,
      title: info.basic_info?.title ?? track.title,
      author: info.basic_info?.author ?? track.author,
      thumbnail: info.basic_info?.thumbnail?.[0]?.url ?? track.thumbnail
    }
  }
}

let cachedPlayerPromise = null

async function decipherLocalFormat(normalizedFormat) {
  if (normalizedFormat.url) {
    return normalizedFormat.url
  }
  if (!normalizedFormat.needsDecipher) {
    return null
  }
  // getLocalVideoInfo only deciphers legacy formats; adaptive formats need
  // a Player instance. Importing api/local.js above has already installed
  // Platform.shim.eval, so deciphering works the same way Watch's legacy
  // formats do. The player is cached for the session.
  if (!cachedPlayerPromise) {
    cachedPlayerPromise = (async () => {
      const { Player, UniversalCache } = await import('youtubei.js')
      let cache = new UniversalCache(false)
      if (typeof process !== 'undefined' && process.env?.IS_ELECTRON) {
        const { PlayerCache } = await import('./api/PlayerCache.js')
        cache = new PlayerCache()
      }
      return Player.create(cache, (input, init) => fetch(input, init))
    })()
  }
  const player = await cachedPlayerPromise
  return normalizedFormat.raw.decipher(player)
}

async function resolveInvidious(track, { proxyVideos = false, invidiousInstanceUrl = '' } = {}) {
  const { invidiousGetVideoInformation, getProxyUrl } = await import('./api/invidious.js')
  const result = await invidiousGetVideoInformation(track.videoId)
  // getProxyUrl always rewrites to the instance; only use it when the
  // existing "proxy videos" setting is on, like the DASH manifest code.
  const maybeProxy = (url) => {
    if (!proxyVideos) {
      return url
    }
    try {
      return getProxyUrl(url)
    } catch {
      return url
    }
  }

  const candidates = []
  const bestAudio = selectFormat(result.adaptiveFormats ?? [], { kind: 'audio', allowMuxedFallback: false })
  if (bestAudio?.url) {
    candidates.push({
      url: maybeProxy(bestAudio.url),
      mimeType: bestAudio.mimeType,
      audioOnly: true,
      source: 'invidious',
      itag: bestAudio.itag,
      bitrate: bestAudio.bitrate
    })
  }
  const legacy = selectFormat(result.formatStreams ?? [], { kind: 'audio' })
  if (legacy?.url) {
    candidates.push({
      url: maybeProxy(legacy.url),
      mimeType: legacy.mimeType,
      audioOnly: false,
      source: 'invidious',
      itag: legacy.itag,
      bitrate: legacy.bitrate
    })
  }
  if (candidates.length === 0) {
    throw new Error('No playable audio format was available for this track.')
  }

  // Invidious caption URLs are instance-relative (Watch prefixes them with
  // the current instance URL the same way).
  const captions = (result.captions ?? []).map((caption) => ({
    id: caption.language_code,
    url: caption.url.startsWith('http') ? caption.url : invidiousInstanceUrl + caption.url,
    label: caption.label,
    language: caption.language_code
  }))

  return {
    candidates,
    meta: {
      description: result.description ?? track.description ?? null,
      captions,
      lengthSeconds: result.lengthSeconds ?? track.lengthSeconds ?? null,
      title: result.title ?? track.title,
      author: result.author ?? track.author,
      thumbnail: result.videoThumbnails?.[0]?.url ?? track.thumbnail
    }
  }
}

// ---------------------------------------------------------------------------
// Media Session (lock screen / OS media controls / desktop media keys)
//
// In Electron and Chromium this is what makes hardware media keys and the
// OS media overlay work; on Android WebView it may surface in the
// notification shade depending on the WebView version, but reliable
// background audio + lock-screen controls on Android need the native
// plugin described below — the web layer alone cannot keep a WebView
// process alive with the screen off.
// ---------------------------------------------------------------------------

export function setupMediaSession({ onPlay, onPause, onNext, onPrevious, onSeek } = {}) {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
    return false
  }
  const handlers = {
    play: onPlay,
    pause: onPause,
    nexttrack: onNext,
    previoustrack: onPrevious,
    seekto: onSeek ? (details) => onSeek(details.seekTime) : null,
    seekbackward: onSeek ? (details) => onSeek(null, -(details.seekOffset ?? 10)) : null,
    seekforward: onSeek ? (details) => onSeek(null, details.seekOffset ?? 10) : null
  }
  for (const [action, handler] of Object.entries(handlers)) {
    try {
      navigator.mediaSession.setActionHandler(action, handler ?? null)
    } catch {
      // Some actions aren't supported everywhere; ignore individually.
    }
  }
  return true
}

export function updateMediaSession(track, { playing = false, currentTime = null, duration = null, playbackRate = 1 } = {}) {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
    return
  }
  if (track && typeof MediaMetadata !== 'undefined') {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.author,
      album: 'Tubora Music',
      artwork: track.thumbnail
        ? [
            { src: track.thumbnail, sizes: '480x360', type: 'image/jpeg' },
            { src: track.thumbnail.replace('hqdefault', 'maxresdefault'), sizes: '1280x720', type: 'image/jpeg' }
          ]
        : []
    })
  }
  navigator.mediaSession.playbackState = track ? (playing ? 'playing' : 'paused') : 'none'
  if (currentTime !== null && duration && Number.isFinite(duration) && duration > 0) {
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate,
        position: Math.min(Math.max(currentTime, 0), duration)
      })
    } catch {
      // Position state is best-effort.
    }
  }
}

// ---------------------------------------------------------------------------
// Android background audio: native plugin interface (NOT implemented here)
//
// Honest status: with only the web layer, Android will eventually suspend
// the Capacitor WebView when the screen is off / app is backgrounded, so
// audio will stop. Fixing that needs a native Capacitor plugin in mobile/
// (owned by whoever does the Android shell work) that:
//   - runs a foreground Service with a MediaSession (androidx.media3
//     MediaSessionService is the modern route) and a media notification;
//   - either plays the audio natively (ExoPlayer) or keeps the WebView
//     alive while the <audio> element plays (simpler, worse battery);
//   - forwards notification / lock-screen / Bluetooth commands back to JS;
//   - declares FOREGROUND_SERVICE + FOREGROUND_SERVICE_MEDIA_PLAYBACK
//     permissions and handles Android 14+ foreground-service rules and
//     battery-optimisation exemption prompts.
// The web layer talks to it through this interface if present; everything
// degrades gracefully when it is absent (desktop/web are unaffected).
//
// Expected plugin shape (window.Capacitor.Plugins.TuboraMusic):
//   start({ title, artist, artworkUrl }): Promise<void>
//   updatePlaybackState({ playing, currentTime, duration }): Promise<void>
//   stop(): Promise<void>
//   addListener('remoteCommand', ({ command, seekTime }) => {}):
//     Promise<{ remove: () => void }>
//     command: 'play' | 'pause' | 'next' | 'previous' | 'seek'
// ---------------------------------------------------------------------------

export function getNativeMusicBridge() {
  if (typeof window === 'undefined') {
    return null
  }
  return window.Capacitor?.Plugins?.TuboraMusic ?? null
}

export async function notifyNativeBridge(track, { playing = false, currentTime = 0, duration = null } = {}) {
  const bridge = getNativeMusicBridge()
  if (!bridge) {
    return false
  }
  try {
    if (!track) {
      await bridge.stop()
    } else if (playing) {
      await bridge.start({ title: track.title, artist: track.author, artworkUrl: track.thumbnail })
      await bridge.updatePlaybackState({ playing, currentTime, duration })
    } else {
      await bridge.updatePlaybackState({ playing, currentTime, duration })
    }
    return true
  } catch (error) {
    console.warn('TuboraMusic native bridge failed', error)
    return false
  }
}
