import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createFullBackup,
  detectImportFormat,
  extractChannelId,
  extractVideoId,
  mergePlaylists,
  mergeSubscriptions,
  parseFreeTubeHistory,
  parseFreeTubePlaylists,
  parseFreeTubeSubscriptions,
  parseFullBackup,
  parseNewPipePlaylists,
  parseNewPipeSubscriptions,
  parseOpmlSubscriptions,
  parseYouTubeSubscriptionsJson,
  parseYouTubeTakeoutHistory,
  parseYouTubeTakeoutPlaylistCsv,
  parseYouTubeTakeoutSubscriptionsCsv,
  serializeFreeTubePlaylists,
  serializeFreeTubeSubscriptions,
  serializeFullBackup,
  serializeNewPipePlaylists,
  serializeNewPipeSubscriptions,
  serializeOpmlSubscriptions,
  serializeYouTubeSubscriptionsCsv,
  serializeYouTubeSubscriptionsJson,
  serializeYouTubeTakeoutHistory
} from '../src/renderer/helpers/importExport.js'

const CHANNEL_A = 'UCaaaaaaaaaaaaaaaaaaaaaa'
const CHANNEL_B = 'UCbbbbbbbbbbbbbbbbbbbbbb'
const VIDEO_1 = 'dQw4w9WgXcQ'
const VIDEO_2 = 'aqz-KE-bpKQ'

const subscriptions = [
  { id: CHANNEL_A, name: 'Channel, "A"', thumbnail: 'https://example.com/a.jpg' },
  { id: CHANNEL_B, name: 'Channel B', thumbnail: null }
]

const playlists = [{
  _id: 'playlist-1',
  playlistName: 'Favourites',
  description: 'Best bits',
  createdAt: 1700000000000,
  videos: [
    {
      videoId: VIDEO_1, title: 'First', author: 'Channel A', authorId: CHANNEL_A,
      lengthSeconds: 213, timeAdded: 1700000001000, playlistItemId: 'item-1'
    },
    {
      videoId: VIDEO_2, title: 'Second', author: 'Channel B', authorId: CHANNEL_B,
      lengthSeconds: 596, timeAdded: 1700000002000
    }
  ]
}]

test('extracts channel and video ids from urls and bare ids', () => {
  assert.equal(extractChannelId(CHANNEL_A), CHANNEL_A)
  assert.equal(extractChannelId(`https://www.youtube.com/channel/${CHANNEL_A}`), CHANNEL_A)
  assert.equal(extractChannelId(`https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL_B}`), CHANNEL_B)
  assert.equal(extractChannelId('https://www.youtube.com/@somehandle'), null)
  assert.equal(extractVideoId(VIDEO_1), VIDEO_1)
  assert.equal(extractVideoId(`https://www.youtube.com/watch?v=${VIDEO_1}&t=42`), VIDEO_1)
  assert.equal(extractVideoId(`https://youtu.be/${VIDEO_2}`), VIDEO_2)
  assert.equal(extractVideoId(`https://www.youtube.com/shorts/${VIDEO_2}`), VIDEO_2)
  assert.equal(extractVideoId('not a url'), null)
})

test('round-trips FreeTube subscriptions .db including profiles', () => {
  const profiles = [
    { _id: 'main', name: 'Main', bgColor: '#000', subscriptions },
    { _id: 'second', name: 'Second', subscriptions: [subscriptions[1]] }
  ]
  const parsed = parseFreeTubeSubscriptions(serializeFreeTubeSubscriptions(profiles))
  assert.equal(parsed.length, 2)
  assert.deepEqual(parsed[0].subscriptions, subscriptions)
  assert.equal(parsed[0].bgColor, '#000')
  assert.deepEqual(parsed[1].subscriptions, [subscriptions[1]])
})

test('parses the old flat FreeTube subscriptions format', () => {
  const text = [
    JSON.stringify({ channelId: CHANNEL_A, channelName: 'A', channelThumbnail: null, _id: '1', profile: 'Default' }),
    JSON.stringify({ channelId: CHANNEL_B, channelName: 'B', channelThumbnail: null, _id: '2', profile: 'Music' }),
    JSON.stringify({ channelId: CHANNEL_A, channelName: 'A again', channelThumbnail: null, _id: '3', profile: 'Default' })
  ].join('\n') + '\n'
  const profiles = parseFreeTubeSubscriptions(text)
  assert.equal(profiles.length, 2)
  assert.equal(profiles[0].subscriptions.length, 1)
  assert.equal(profiles[1].name, 'Music')
})

test('round-trips NewPipe subscriptions and skips other services', () => {
  const parsed = parseNewPipeSubscriptions(serializeNewPipeSubscriptions(subscriptions))
  assert.deepEqual(parsed, subscriptions.map((s) => ({ ...s, thumbnail: null })))

  const mixed = JSON.stringify({
    app_version: '0.27.0',
    subscriptions: [
      { service_id: 0, url: `https://www.youtube.com/channel/${CHANNEL_A}`, name: 'A' },
      { service_id: 1, url: 'https://soundcloud.com/someone', name: 'Not YouTube' }
    ]
  })
  assert.deepEqual(parseNewPipeSubscriptions(mixed).map((s) => s.id), [CHANNEL_A])
  assert.throws(() => parseNewPipeSubscriptions('{"nope":true}'), /subscriptions/)
})

test('round-trips YouTube Takeout subscriptions CSV with quoted names', () => {
  const csv = serializeYouTubeSubscriptionsCsv(subscriptions)
  assert.match(csv, /^Channel ID,Channel URL,Channel title\n/)
  const parsed = parseYouTubeTakeoutSubscriptionsCsv(csv)
  assert.deepEqual(parsed, subscriptions.map((s) => ({ ...s, thumbnail: null })))
  assert.throws(() => parseYouTubeTakeoutSubscriptionsCsv('a,b,c\n1,2,3'), /Channel ID/)
})

test('round-trips YouTube subscriptions JSON and OPML', () => {
  const fromJson = parseYouTubeSubscriptionsJson(serializeYouTubeSubscriptionsJson(subscriptions))
  assert.deepEqual(fromJson.map((s) => s.id), [CHANNEL_A, CHANNEL_B])
  assert.equal(fromJson[0].name, 'Channel, "A"')

  const opml = serializeOpmlSubscriptions(subscriptions)
  const fromOpml = parseOpmlSubscriptions(opml)
  assert.deepEqual(fromOpml.map((s) => s.id), [CHANNEL_A, CHANNEL_B])
  assert.equal(fromOpml[0].name, 'Channel, "A"')
})

test('round-trips FreeTube playlists .db and old JSON-array export', () => {
  const parsed = parseFreeTubePlaylists(serializeFreeTubePlaylists(playlists))
  assert.deepEqual(parsed, playlists)
  const fromArray = parseFreeTubePlaylists(JSON.stringify(playlists))
  assert.deepEqual(fromArray, playlists)
})

test('round-trips NewPipe playlists (urls only)', () => {
  const parsed = parseNewPipePlaylists(serializeNewPipePlaylists(playlists))
  assert.equal(parsed[0].playlistName, 'Favourites')
  assert.deepEqual(parsed[0].videos.map((v) => v.videoId), [VIDEO_1, VIDEO_2])
  assert.equal(parsed[0].videos[0].title, '')
})

test('parses a Takeout playlist CSV with metadata rows', () => {
  const csv = [
    'Playlist ID,Playlist Title,Visibility',
    'PL123,Chill,Private',
    '',
    'Video ID,Playlist Video Creation Timestamp',
    `${VIDEO_1},2024-01-02T03:04:05+00:00`,
    `${VIDEO_2},2024-02-03T04:05:06+00:00`
  ].join('\n')
  const playlist = parseYouTubeTakeoutPlaylistCsv(csv, 'Chill')
  assert.equal(playlist.playlistName, 'Chill')
  assert.deepEqual(playlist.videos.map((v) => v.videoId), [VIDEO_1, VIDEO_2])
  assert.equal(playlist.videos[0].timeAdded, Date.parse('2024-01-02T03:04:05+00:00'))
})

test('parses FreeTube history and skips corrupt lines', () => {
  const entry = {
    videoId: VIDEO_1, title: 'First', author: 'A', authorId: CHANNEL_A,
    lengthSeconds: 213, watchProgress: 100, timeWatched: 1700000000000,
    published: 1690000000000, isLive: false, type: 'video', description: ''
  }
  const text = JSON.stringify(entry) + '\n{corrupt\n'
  const parsed = parseFreeTubeHistory(text)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].watchProgress, 100)
})

test('parses Takeout watch history, stripping prefix and skipping ads', () => {
  const takeout = [
    {
      header: 'YouTube', title: 'Watched First video',
      titleUrl: `https://www.youtube.com/watch?v=${VIDEO_1}`,
      subtitles: [{ name: 'Channel A', url: `https://www.youtube.com/channel/${CHANNEL_A}` }],
      time: '2024-05-01T10:00:00.000Z', products: ['YouTube']
    },
    {
      header: 'YouTube', title: 'Watched Second video',
      titleUrl: `https://www.youtube.com/watch?v=${VIDEO_2}`,
      subtitles: [{ name: 'Channel B', url: `https://www.youtube.com/channel/${CHANNEL_B}` }],
      time: '2024-06-01T10:00:00.000Z', products: ['YouTube']
    },
    {
      header: 'YouTube', title: 'Watched An advert',
      titleUrl: `https://www.youtube.com/watch?v=${VIDEO_1}`,
      details: [{ name: 'From Google Ads' }],
      time: '2024-07-01T10:00:00.000Z', products: ['YouTube']
    }
  ]
  const parsed = parseYouTubeTakeoutHistory(JSON.stringify(takeout))
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].videoId, VIDEO_2) // newest first
  assert.equal(parsed[1].title, 'First video')
  assert.equal(parsed[1].authorId, CHANNEL_A)

  const roundTripped = parseYouTubeTakeoutHistory(serializeYouTubeTakeoutHistory(parsed))
  assert.deepEqual(roundTripped.map((e) => e.videoId), [VIDEO_2, VIDEO_1])
})

test('round-trips a Tubora full backup and rejects foreign files', () => {
  const backup = createFullBackup({
    profiles: [{ _id: 'main', name: 'Main', subscriptions }],
    playlists,
    history: [{
      videoId: VIDEO_1, title: 'First', author: 'A', authorId: CHANNEL_A,
      lengthSeconds: 213, watchProgress: 100, timeWatched: 1700000000000,
      published: 1, isLive: false, type: 'video', description: ''
    }],
    exportedAt: 1700000000000
  })
  const parsed = parseFullBackup(serializeFullBackup(backup))
  assert.equal(parsed.exportedAt, 1700000000000)
  assert.deepEqual(parsed.profiles[0].subscriptions, subscriptions)
  assert.deepEqual(parsed.playlists, playlists)
  assert.equal(parsed.history[0].watchProgress, 100)
  assert.equal('settings' in parsed, false)
  assert.throws(() => parseFullBackup('{"format":"something-else"}'), /Tubora backup/)
})

test('mergeSubscriptions dedupes with existing winning', () => {
  const merged = mergeSubscriptions(subscriptions, [
    { id: CHANNEL_A, name: 'Renamed', thumbnail: null },
    { id: 'UCcccccccccccccccccccccc', name: 'Channel C', thumbnail: null }
  ])
  assert.equal(merged.length, 3)
  assert.equal(merged[0].name, 'Channel, "A"')
})

test('mergePlaylists merges by name without duplicating videos', () => {
  const incoming = [{
    playlistName: 'Favourites',
    videos: [
      { videoId: VIDEO_1, title: 'First', lengthSeconds: 213, timeAdded: 5 },
      { videoId: 'e-ORhEE9VVg', title: 'Third', lengthSeconds: 100, timeAdded: 6 }
    ]
  }, {
    playlistName: 'Brand new',
    videos: [{ videoId: VIDEO_2, title: 'Second', lengthSeconds: 596, timeAdded: 7 }]
  }]
  const merged = mergePlaylists(playlists, incoming)
  assert.equal(merged.length, 2)
  assert.deepEqual(
    merged[0].videos.map((v) => v.videoId),
    [VIDEO_1, VIDEO_2, 'e-ORhEE9VVg']
  )
  // Inputs untouched
  assert.equal(playlists[0].videos.length, 2)
})

test('detectImportFormat routes files to the right parser', () => {
  assert.deepEqual(
    detectImportFormat('subs.csv', 'Channel ID,Channel URL,Channel title\n'),
    { kind: 'subscriptions', format: 'youtube-takeout-csv' }
  )
  assert.deepEqual(
    detectImportFormat('Chill.csv', 'Video ID,Playlist Video Creation Timestamp\n'),
    { kind: 'playlists', format: 'youtube-takeout-playlist-csv' }
  )
  assert.equal(detectImportFormat('newpipe.json', '{"subscriptions":[]}').format, 'newpipe-json')
  assert.equal(detectImportFormat('subs.opml', serializeOpmlSubscriptions(subscriptions)).kind, 'subscriptions')
  assert.equal(
    detectImportFormat('freetube-playlists.db', serializeFreeTubePlaylists(playlists)).kind,
    'playlists'
  )
  assert.equal(
    detectImportFormat('tubora-backup.json', serializeFullBackup(createFullBackup({}))).kind,
    'backup'
  )
  assert.equal(detectImportFormat('mystery.bin', 'hello').kind, 'unknown')
})
