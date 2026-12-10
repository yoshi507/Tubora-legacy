import assert from 'node:assert/strict'
import test from 'node:test'

import {
  SleepTimer,
  buildMusicHome,
  createQueue,
  currentTrack,
  cycleRepeat,
  enqueueTracks,
  extractLyricsFromDescription,
  fallbackTintForTrack,
  formatTrackTime,
  isLikelyMusic,
  loadMusicPrefs,
  normalizeTrack,
  parseVtt,
  pickLyricsSource,
  queueJumpTo,
  queueNext,
  queuePrevious,
  removeFromQueue,
  saveMusicPrefs,
  seededRandom,
  selectFormat,
  setShuffle,
  tintFromPixels,
  upNext
} from '../src/renderer/helpers/musicMode.js'

const track = (id, extra = {}) => ({
  videoId: id,
  title: `Song ${id}`,
  author: 'Artist - Topic',
  lengthSeconds: 200,
  ...extra
})

const tracks = (ids) => ids.map((id) => track(id))

test('normalizeTrack handles history, playlist and Invidious shapes', () => {
  assert.equal(normalizeTrack(null), null)
  assert.equal(normalizeTrack({ title: 'no id' }), null)

  const fromHistory = normalizeTrack({
    videoId: 'abc',
    title: 'Title',
    author: 'Channel',
    authorId: 'chan',
    lengthSeconds: 123
  })
  assert.equal(fromHistory.thumbnail, 'https://i.ytimg.com/vi/abc/hqdefault.jpg')
  assert.equal(fromHistory.lengthSeconds, 123)

  const fromInvidious = normalizeTrack({
    videoId: 'xyz',
    title: 'Title',
    author: 'Channel',
    videoThumbnails: [{ url: 'https://example.com/big.jpg' }, { url: 'https://example.com/small.jpg' }]
  })
  assert.equal(fromInvidious.thumbnail, 'https://example.com/big.jpg')
})

test('isLikelyMusic recognises topic channels, genre and title patterns', () => {
  assert.equal(isLikelyMusic(track('a')), true)
  assert.equal(isLikelyMusic({ title: 'Whatever', author: 'Someone', genre: 'Music' }), true)
  assert.equal(isLikelyMusic({ title: 'Song (Official Audio)', author: 'Someone' }), true)
  assert.equal(isLikelyMusic({ title: 'Song - Lyrics', author: 'Someone' }), true)
  assert.equal(isLikelyMusic({ title: 'How to fix a sink', author: 'DIY Channel' }), false)
  assert.equal(isLikelyMusic(null), false)
})

test('buildMusicHome builds mixes, recents, subscriptions and downloads', () => {
  const history = [
    track('h1'),
    { videoId: 'v1', title: 'Cooking tutorial', author: 'Chef' },
    track('h2'),
    track('h3')
  ]
  const home = buildMusicHome({
    history,
    playlists: [{
      _id: 'p1',
      playlistName: 'Faves',
      videos: tracks(['p1a', 'p1b', 'p1c'])
    }, {
      _id: 'p2',
      playlistName: 'Too small',
      videos: tracks(['only'])
    }],
    subscriptionVideos: tracks(['s1', 's2', 's3']),
    downloads: [
      { ...track('d1'), status: 'complete' },
      { ...track('d2'), status: 'downloading' }
    ],
    seed: 42
  })

  assert.deepEqual(home.recentlyPlayed.map((t) => t.videoId), ['h1', 'h2', 'h3'])
  assert.deepEqual(home.fromSubscriptions.map((t) => t.videoId), ['s1', 's2', 's3'])
  assert.equal(home.mixes[0].id, 'your-mix')
  assert.equal(home.playlistMixes.length, 1)
  assert.equal(home.playlistMixes[0].title, 'Faves')
  assert.deepEqual(home.downloaded.map((t) => t.videoId), ['d1'])
})

test('buildMusicHome falls back to plain history when nothing looks like music', () => {
  const home = buildMusicHome({
    history: [{ videoId: 'v1', title: 'News', author: 'News Channel' }],
    seed: 1
  })
  assert.deepEqual(home.recentlyPlayed.map((t) => t.videoId), ['v1'])
  assert.equal(home.mixes.length, 0)
})

test('queue next/previous without shuffle or repeat', () => {
  let state = createQueue(tracks(['a', 'b', 'c']))
  assert.equal(currentTrack(state).videoId, 'a')

  let result = queueNext(state)
  assert.equal(result.action, 'play')
  assert.equal(result.track.videoId, 'b')
  state = result.state

  result = queueNext(state, { auto: true })
  assert.equal(result.track.videoId, 'c')
  state = result.state

  // End of queue, repeat off: auto-advance stops, manual next also stops.
  assert.equal(queueNext(state, { auto: true }).action, 'stop')
  assert.equal(queueNext(state).action, 'stop')

  result = queuePrevious(state)
  assert.equal(result.track.videoId, 'b')
})

test('queue previous restarts the track after a few seconds', () => {
  const state = createQueue(tracks(['a', 'b']), { startIndex: 1 })
  const result = queuePrevious(state, { currentTime: 30 })
  assert.equal(result.action, 'restart')
  assert.equal(result.track.videoId, 'b')
  // At the very start with repeat off, previous restarts instead of stopping.
  const start = createQueue(tracks(['a', 'b']))
  assert.equal(queuePrevious(start, { currentTime: 0 }).action, 'restart')
})

test('repeat one restarts on auto-advance but manual next moves', () => {
  const state = createQueue(tracks(['a', 'b']), { repeat: 'one' })
  assert.equal(queueNext(state, { auto: true }).action, 'restart')
  const manual = queueNext(state)
  assert.equal(manual.action, 'play')
  assert.equal(manual.track.videoId, 'b')
})

test('repeat all wraps around in both directions', () => {
  let state = createQueue(tracks(['a', 'b']), { startIndex: 1, repeat: 'all' })
  let result = queueNext(state, { auto: true })
  assert.equal(result.track.videoId, 'a')
  state = result.state
  result = queuePrevious(state, { currentTime: 0 })
  assert.equal(result.track.videoId, 'b')

  // Single track + repeat all = restart, not a stream re-resolve.
  const single = createQueue(tracks(['a']), { repeat: 'all' })
  assert.equal(queueNext(single, { auto: true }).action, 'restart')
})

test('cycleRepeat goes off -> all -> one -> off', () => {
  let state = createQueue(tracks(['a']))
  state = cycleRepeat(state)
  assert.equal(state.repeat, 'all')
  state = cycleRepeat(state)
  assert.equal(state.repeat, 'one')
  state = cycleRepeat(state)
  assert.equal(state.repeat, 'off')
})

test('shuffle keeps current track first and visits every track once', () => {
  const random = seededRandom(7)
  let state = createQueue(tracks(['a', 'b', 'c', 'd', 'e']), { startIndex: 2, shuffle: true, random })
  assert.equal(currentTrack(state).videoId, 'c')
  assert.equal(state.order[0], 2)
  assert.deepEqual([...state.order].sort(), [0, 1, 2, 3, 4])

  const visited = [currentTrack(state).videoId]
  for (let i = 0; i < 4; i++) {
    const result = queueNext(state, { auto: true })
    assert.equal(result.action, 'play')
    state = result.state
    visited.push(result.track.videoId)
  }
  assert.deepEqual([...visited].sort(), ['a', 'b', 'c', 'd', 'e'])
  assert.equal(queueNext(state, { auto: true }).action, 'stop')

  // Toggling shuffle off restores the original order around the current track.
  const unshuffled = setShuffle(state, false)
  assert.deepEqual(unshuffled.order, [0, 1, 2, 3, 4])
  assert.equal(currentTrack(unshuffled).videoId, currentTrack(state).videoId)
})

test('enqueue, play-next, jump, remove and upNext', () => {
  let state = createQueue(tracks(['a', 'b']))
  state = enqueueTracks(state, tracks(['c']))
  assert.deepEqual(state.queue.map((t) => t.videoId), ['a', 'b', 'c'])

  state = enqueueTracks(state, tracks(['x']), { playNext: true })
  assert.deepEqual(upNext(state).map((entry) => entry.track.videoId), ['x', 'b', 'c'])

  const jumped = queueJumpTo(state, 1)
  assert.equal(jumped.track.videoId, 'b')
  assert.equal(queueJumpTo(state, 99).action, 'stop')

  // Removing a track before the current one shifts the index.
  const afterRemove = removeFromQueue(jumped.state, 0)
  assert.equal(currentTrack(afterRemove).videoId, 'b')
  assert.deepEqual(afterRemove.queue.map((t) => t.videoId), ['b', 'c', 'x'])

  // Removing the current track points at its replacement.
  const removedCurrent = removeFromQueue(afterRemove, 0)
  assert.equal(currentTrack(removedCurrent).videoId, 'c')

  // Enqueue into an empty queue starts it.
  const fromEmpty = enqueueTracks(createQueue([]), tracks(['z']))
  assert.equal(currentTrack(fromEmpty).videoId, 'z')
})

test('sleep timer expires, cancels and handles end-of-track', () => {
  let now = 1000000
  const scheduled = []
  const fakeSetTimeout = (fn, ms) => {
    const handle = { fn, ms, cleared: false }
    scheduled.push(handle)
    return handle
  }
  const fakeClearTimeout = (handle) => {
    handle.cleared = true
  }
  let expired = 0
  const timer = new SleepTimer({
    onExpire: () => expired++,
    now: () => now,
    setTimeoutFn: fakeSetTimeout,
    clearTimeoutFn: fakeClearTimeout
  })

  timer.start(15)
  assert.equal(timer.active, true)
  assert.equal(timer.remainingMs(), 15 * 60000)
  now += 5 * 60000
  assert.equal(timer.remainingMs(), 10 * 60000)
  scheduled[0].fn()
  assert.equal(expired, 1)
  assert.equal(timer.active, false)

  timer.start(30)
  timer.cancel()
  assert.equal(timer.active, false)
  assert.equal(scheduled[1].cleared, true)
  assert.equal(timer.remainingMs(), null)

  timer.start('end-of-track')
  assert.equal(timer.active, true)
  assert.equal(timer.handleTrackEnded(), true)
  assert.equal(timer.active, false)
  assert.equal(timer.handleTrackEnded(), false)

  timer.start(0)
  assert.equal(timer.active, false)
})

test('selectFormat prefers audio-only AAC under the bitrate cap', () => {
  const formats = [
    // Local (youtubei.js) shape
    { itag: 251, mime_type: 'audio/webm; codecs="opus"', has_audio: true, has_video: false, bitrate: 160000, url: 'https://example.com/opus' },
    { itag: 140, mime_type: 'audio/mp4; codecs="mp4a.40.2"', has_audio: true, has_video: false, bitrate: 128000, url: 'https://example.com/aac128' },
    { itag: 141, mime_type: 'audio/mp4; codecs="mp4a.40.2"', has_audio: true, has_video: false, bitrate: 256000, url: 'https://example.com/aac256' },
    { itag: 18, mime_type: 'video/mp4', has_audio: true, has_video: true, bitrate: 500000, freeTubeUrl: 'https://example.com/muxed' }
  ]
  const picked = selectFormat(formats)
  assert.equal(picked.itag, 140)
  assert.equal(picked.audioOnly, true)

  // Higher cap picks the 256k AAC.
  assert.equal(selectFormat(formats, { maxBitrate: 320000 }).itag, 141)

  // Video kind only considers muxed formats.
  assert.equal(selectFormat(formats, { kind: 'video' }).itag, 18)
})

test('selectFormat handles Invidious shape, cipher formats and DRM', () => {
  const invidious = [
    { itag: '251', type: 'audio/webm; codecs="opus"', audioQuality: 'AUDIO_QUALITY_MEDIUM', bitrate: '160000', url: 'https://example.com/opus', clen: '1000' },
    { itag: '140', type: 'audio/mp4; codecs="mp4a.40.2"', audioQuality: 'AUDIO_QUALITY_MEDIUM', bitrate: '128000', url: 'https://example.com/aac', clen: '900' }
  ]
  assert.equal(selectFormat(invidious).itag, '140')

  // Cipher-only local format is selectable (deciphered later).
  const cipherOnly = [{
    itag: 140,
    mime_type: 'audio/mp4',
    has_audio: true,
    has_video: false,
    bitrate: 128000,
    signature_cipher: 's=abc&url=https://example.com'
  }]
  const picked = selectFormat(cipherOnly)
  assert.equal(picked.needsDecipher, true)
  assert.equal(picked.url, null)

  // DRM formats are never selected, even as the only option.
  const drm = [{
    itag: 140,
    mime_type: 'audio/mp4',
    has_audio: true,
    has_video: false,
    bitrate: 128000,
    url: 'https://example.com/drm',
    drm_families: ['WIDEVINE']
  }]
  assert.equal(selectFormat(drm), null)

  // Muxed fallback can be disabled.
  const muxedOnly = [{
    itag: 18,
    mime_type: 'video/mp4',
    has_audio: true,
    has_video: true,
    bitrate: 500000,
    url: 'https://example.com/muxed'
  }]
  assert.equal(selectFormat(muxedOnly).audioOnly, false)
  assert.equal(selectFormat(muxedOnly, { allowMuxedFallback: false }), null)
})

test('lyrics: VTT parsing, description extraction, source picking', () => {
  const vtt = [
    'WEBVTT',
    '',
    '00:00:01.000 --> 00:00:03.500',
    'First <c>line</c>',
    '',
    '00:00:03.500 --> 00:00:05.000',
    'First line',
    '',
    '00:00:05.000 --> 00:00:07.000',
    'Second line',
    ''
  ].join('\n')
  const lines = parseVtt(vtt)
  assert.deepEqual(lines, [
    { start: 1, end: 3.5, text: 'First line' },
    { start: 5, end: 7, text: 'Second line' }
  ])
  assert.deepEqual(parseVtt('not a vtt'), [])
  assert.deepEqual(parseVtt(null), [])

  const description = [
    'Official audio.',
    '',
    'Lyrics:',
    'Line one of the song',
    'Line two of the song',
    'Line three of the song',
    '',
    'Follow us: https://example.com'
  ].join('\n')
  const extracted = extractLyricsFromDescription(description)
  assert.match(extracted, /Line one/)
  assert.doesNotMatch(extracted, /Follow us/)
  assert.equal(extractLyricsFromDescription('No lyrics here'), null)

  // Manual captions beat auto captions; captions beat description.
  const picked = pickLyricsSource({
    captions: [
      { id: 'a.en', language: 'en', url: 'https://example.com/auto.vtt' },
      { id: 'en', language: 'en', url: 'https://example.com/manual.vtt' }
    ],
    description
  })
  assert.equal(picked.source, 'captions')
  assert.equal(picked.caption.url, 'https://example.com/manual.vtt')

  assert.equal(pickLyricsSource({ captions: [], description }).source, 'description')
  assert.equal(pickLyricsSource({ captions: [], description: 'nothing' }).source, null)
})

test('artwork tint and fallback tint', () => {
  // Solid red pixels.
  const red = new Uint8ClampedArray(24 * 24 * 4)
  for (let i = 0; i < red.length; i += 4) {
    red[i] = 255
    red[i + 3] = 255
  }
  assert.deepEqual(tintFromPixels(red), { r: 255, g: 0, b: 0 })
  assert.equal(tintFromPixels(new Uint8ClampedArray(0)), null)

  const tintA = fallbackTintForTrack(track('abc'))
  assert.equal(tintA, fallbackTintForTrack(track('abc')))
  assert.match(tintA, /^hsl\(\d+ 65% 32%\)$/)
})

test('music prefs persist mode, audio-only, shuffle, repeat and volume', () => {
  const backing = new Map()
  const storage = {
    getItem: (key) => backing.get(key) ?? null,
    setItem: (key, value) => backing.set(key, value)
  }

  assert.equal(loadMusicPrefs(storage).modeEnabled, false)
  saveMusicPrefs({ modeEnabled: true, audioOnly: false, shuffle: true, repeat: 'all', volume: 0.5 }, storage)
  const loaded = loadMusicPrefs(storage)
  assert.equal(loaded.modeEnabled, true)
  assert.equal(loaded.audioOnly, false)
  assert.equal(loaded.shuffle, true)
  assert.equal(loaded.repeat, 'all')
  assert.equal(loaded.volume, 0.5)

  // Corrupt / out-of-range values fall back safely.
  backing.set('tubora-music-prefs-v1', JSON.stringify({ repeat: 'bogus', volume: 7 }))
  const sanitised = loadMusicPrefs(storage)
  assert.equal(sanitised.repeat, 'off')
  assert.equal(sanitised.volume, 1)

  backing.set('tubora-music-prefs-v1', '{not json')
  assert.equal(loadMusicPrefs(storage).modeEnabled, false)
})

test('formatTrackTime', () => {
  assert.equal(formatTrackTime(0), '0:00')
  assert.equal(formatTrackTime(65), '1:05')
  assert.equal(formatTrackTime(3661), '1:01:01')
  assert.equal(formatTrackTime(null), '0:00')
  assert.equal(formatTrackTime(-5), '0:00')
})
