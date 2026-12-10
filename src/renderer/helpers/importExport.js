/**
 * Import/export helpers for Tubora library data.
 *
 * Pure functions only: no store, DOM, filesystem or network access, so every
 * parser/serialiser here is unit-testable with `node --test` and reusable
 * from DataSettings, a future backup screen, or a CLI. The caller owns
 * reading/writing files and merging results into the store/datastores.
 *
 * Canonical shapes (matching the existing FreeTube-derived records):
 *   subscription: { id, name, thumbnail }
 *   profile:      { _id, name, subscriptions: subscription[], ... }
 *   playlist:     { _id?, playlistName, description?, createdAt?,
 *                   videos: [{ videoId, title, author, authorId,
 *                              lengthSeconds, timeAdded, playlistItemId? }] }
 *   historyEntry: { videoId, title, author, authorId, lengthSeconds,
 *                   watchProgress, timeWatched, published, isLive, type,
 *                   description }
 *
 * Supported formats:
 *   - FreeTube/Tubora `.db` (newline-delimited JSON) for profiles/
 *     subscriptions, playlists and watch history. Also the pre-profile
 *     FreeTube subscription format and the old JSON-array playlist export.
 *   - NewPipe JSON for subscriptions and playlists.
 *   - YouTube / Google Takeout: subscriptions CSV, subscriptions JSON
 *     (YouTube Data API shape), subscriptions OPML, playlist CSVs from
 *     Takeout (`playlists/<name>.csv`) and watch-history JSON.
 *   - Tubora full backup: one JSON document with profiles, playlists,
 *     history and (optionally) settings.
 *
 * Parsers skip individual malformed entries instead of failing the whole
 * file, and throw a TypeError only when the input is not recognisable as
 * the claimed format at all.
 */

export const TUBORA_BACKUP_FORMAT = 'tubora-backup'
export const TUBORA_BACKUP_VERSION = 1

const CHANNEL_ID_PATTERN = /^UC[\w-]{22}$/u
const VIDEO_ID_PATTERN = /^[\w-]{11}$/u

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function asNumberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Extract a YouTube channel ID from a channel URL, feed URL or bare ID.
 * @param {unknown} value
 * @returns {string | null}
 */
export function extractChannelId(value) {
  if (typeof value !== 'string') { return null }
  const trimmed = value.trim()
  if (CHANNEL_ID_PATTERN.test(trimmed)) { return trimmed }
  const match = trimmed.match(/\/channel\/(UC[\w-]{22})/u) ??
    trimmed.match(/[?&]channel_id=(UC[\w-]{22})/u) ??
    trimmed.match(/\/feed\/channel\/(UC[\w-]{22})/u)
  return match ? match[1] : null
}

/**
 * Extract a YouTube video ID from a watch/shorts/embed/youtu.be URL or bare ID.
 * @param {unknown} value
 * @returns {string | null}
 */
export function extractVideoId(value) {
  if (typeof value !== 'string') { return null }
  const trimmed = value.trim()
  if (VIDEO_ID_PATTERN.test(trimmed)) { return trimmed }
  const match = trimmed.match(/[?&]v=([\w-]{11})/u) ??
    trimmed.match(/youtu\.be\/([\w-]{11})/u) ??
    trimmed.match(/\/(?:shorts|embed|live|v)\/([\w-]{11})/u)
  return match ? match[1] : null
}

function normaliseSubscription(raw) {
  if (!isRecord(raw)) { return null }
  const id = extractChannelId(raw.id ?? raw.channelId ?? raw.url)
  if (id === null) { return null }
  return {
    id,
    name: asString(raw.name ?? raw.channelName ?? raw.title),
    thumbnail: typeof (raw.thumbnail ?? raw.channelThumbnail) === 'string'
      ? (raw.thumbnail ?? raw.channelThumbnail)
      : null
  }
}

function dedupeSubscriptions(subscriptions) {
  const byId = new Map()
  for (const sub of subscriptions) {
    if (sub !== null && !byId.has(sub.id)) { byId.set(sub.id, sub) }
  }
  return [...byId.values()]
}

function normalisePlaylistVideo(raw, fallbackTimeAdded = 0) {
  if (!isRecord(raw)) { return null }
  const videoId = extractVideoId(raw.videoId ?? raw.url ?? raw.titleUrl)
  if (videoId === null) { return null }
  const video = {
    videoId,
    title: asString(raw.title),
    author: asString(raw.author),
    authorId: asString(raw.authorId),
    lengthSeconds: asNumberOrNull(raw.lengthSeconds),
    timeAdded: asNumberOrNull(raw.timeAdded) ?? fallbackTimeAdded
  }
  if (typeof raw.playlistItemId === 'string') {
    video.playlistItemId = raw.playlistItemId
  }
  return video
}

function normalisePlaylist(raw, fallbackTimeAdded = 0) {
  if (!isRecord(raw)) { return null }
  const playlistName = asString(raw.playlistName ?? raw.name ?? raw.title).trim()
  if (playlistName === '' || !Array.isArray(raw.videos ?? raw.streams)) {
    return null
  }
  const rawVideos = raw.videos ?? raw.streams.map((url) => ({ url }))
  const playlist = {
    playlistName,
    description: asString(raw.description),
    videos: rawVideos
      .map((video) => normalisePlaylistVideo(video, fallbackTimeAdded))
      .filter((video) => video !== null)
  }
  if (typeof raw._id === 'string' && raw._id !== '') { playlist._id = raw._id }
  const createdAt = asNumberOrNull(raw.createdAt)
  if (createdAt !== null) { playlist.createdAt = createdAt }
  return playlist
}

function parseNdjson(text, formatName) {
  if (typeof text !== 'string') {
    throw new TypeError(`${formatName}: expected text input`)
  }
  const records = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') { continue }
    try {
      records.push(JSON.parse(trimmed))
    } catch {
      // Skip a corrupt line rather than losing the whole library.
    }
  }
  if (records.length === 0) {
    throw new TypeError(`${formatName}: no valid records found`)
  }
  return records
}

function parseJsonInput(input, formatName) {
  if (typeof input === 'string') {
    try {
      return JSON.parse(input)
    } catch {
      throw new TypeError(`${formatName}: input is not valid JSON`)
    }
  }
  if (isRecord(input) || Array.isArray(input)) { return input }
  throw new TypeError(`${formatName}: expected JSON text or a parsed object`)
}

/**
 * Minimal RFC 4180 CSV parser (quoted fields, escaped quotes, CRLF).
 * @param {string} text
 * @returns {string[][]} rows of fields, blank rows removed
 */
export function parseCsv(text) {
  if (typeof text !== 'string') { throw new TypeError('parseCsv: expected text input') }
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') { field += '"'; i++ } else { inQuotes = false }
      } else {
        field += char
      }
    } else if (char === '"') {
      inQuotes = true
    } else if (char === ',') {
      row.push(field); field = ''
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') { i++ }
      row.push(field); field = ''
      rows.push(row); row = []
    } else {
      field += char
    }
  }
  row.push(field)
  rows.push(row)
  return rows.filter((r) => r.some((cell) => cell.trim() !== ''))
}

function escapeCsvField(value) {
  const text = String(value ?? '')
  return /[",\n\r]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

function escapeXml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function unescapeXml(value) {
  return String(value ?? '')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

// ---------------------------------------------------------------------------
// FreeTube / Tubora .db (NDJSON)
// ---------------------------------------------------------------------------

/**
 * Parse a FreeTube/Tubora subscriptions `.db` export into profiles.
 * Handles both the current profile format and the old flat format where
 * each line was one channel with a `profile` name.
 * @param {string} text
 * @returns {object[]} profiles with deduped subscriptions
 */
export function parseFreeTubeSubscriptions(text) {
  const records = parseNdjson(text, 'FreeTube subscriptions')
  const first = records[0]
  if (isRecord(first) && first.channelId && first.profile) {
    const profilesByName = new Map()
    for (const record of records) {
      if (!isRecord(record)) { continue }
      const name = asString(record.profile, 'Default')
      if (!profilesByName.has(name)) {
        profilesByName.set(name, { _id: name, name, subscriptions: [] })
      }
      const sub = normaliseSubscription(record)
      if (sub !== null) { profilesByName.get(name).subscriptions.push(sub) }
    }
    const profiles = [...profilesByName.values()]
    for (const profile of profiles) {
      profile.subscriptions = dedupeSubscriptions(profile.subscriptions)
    }
    return profiles
  }
  const profiles = []
  for (const record of records) {
    if (!isRecord(record) || !Array.isArray(record.subscriptions)) { continue }
    const { subscriptions, ...rest } = record
    profiles.push({
      ...rest,
      _id: asString(record._id, 'main'),
      name: asString(record.name),
      subscriptions: dedupeSubscriptions(
        subscriptions.map(normaliseSubscription).filter((s) => s !== null)
      )
    })
  }
  if (profiles.length === 0) {
    throw new TypeError('FreeTube subscriptions: no profiles found')
  }
  return profiles
}

/** @param {object[]} profiles @returns {string} NDJSON with trailing newline */
export function serializeFreeTubeSubscriptions(profiles) {
  return profiles.map((profile) => JSON.stringify(profile)).join('\n') + '\n'
}

/**
 * Parse a FreeTube/Tubora playlists `.db` export (NDJSON), or the old
 * JSON-array export used up to FreeTube 0.19.1.
 * @param {string} text
 * @returns {object[]} playlists
 */
export function parseFreeTubePlaylists(text) {
  if (typeof text !== 'string') {
    throw new TypeError('FreeTube playlists: expected text input')
  }
  const trimmed = text.trim()
  const records = trimmed.startsWith('[')
    ? parseJsonInput(trimmed, 'FreeTube playlists')
    : parseNdjson(text, 'FreeTube playlists')
  if (!Array.isArray(records)) {
    throw new TypeError('FreeTube playlists: expected a list of playlists')
  }
  const playlists = records
    .map((record) => normalisePlaylist(record))
    .filter((playlist) => playlist !== null)
  if (playlists.length === 0) {
    throw new TypeError('FreeTube playlists: no valid playlists found')
  }
  return playlists
}

/** @param {object[]} playlists @returns {string} NDJSON with trailing newline */
export function serializeFreeTubePlaylists(playlists) {
  return playlists.map((playlist) => JSON.stringify(playlist)).join('\n') + '\n'
}

const HISTORY_KEYS = [
  'videoId', 'title', 'author', 'authorId', 'lengthSeconds', 'watchProgress',
  'timeWatched', 'published', 'isLive', 'type', 'description', 'viewCount',
  'lastViewedPlaylistId', 'lastViewedPlaylistItemId', 'lastViewedPlaylistType'
]

function normaliseHistoryEntry(raw) {
  if (!isRecord(raw)) { return null }
  const videoId = extractVideoId(raw.videoId)
  if (videoId === null || typeof raw.title !== 'string') { return null }
  const entry = {}
  for (const key of HISTORY_KEYS) {
    if (raw[key] !== undefined) { entry[key] = raw[key] }
  }
  entry.videoId = videoId
  entry.description = asString(raw.description)
  entry.watchProgress = asNumberOrNull(raw.watchProgress) ?? 0
  entry.timeWatched = asNumberOrNull(raw.timeWatched) ?? 0
  entry.type = asString(raw.type, 'video')
  entry.isLive = raw.isLive === true
  return entry
}

/** @param {string} text @returns {object[]} history entries, newest first */
export function parseFreeTubeHistory(text) {
  const entries = parseNdjson(text, 'FreeTube watch history')
    .map(normaliseHistoryEntry)
    .filter((entry) => entry !== null)
  if (entries.length === 0) {
    throw new TypeError('FreeTube watch history: no valid entries found')
  }
  return entries.sort((a, b) => b.timeWatched - a.timeWatched)
}

/** @param {object[]} history @returns {string} NDJSON with trailing newline */
export function serializeFreeTubeHistory(history) {
  return history.map((entry) => JSON.stringify(entry)).join('\n') + '\n'
}

// ---------------------------------------------------------------------------
// NewPipe JSON
// ---------------------------------------------------------------------------

/**
 * Parse a NewPipe subscriptions export. Non-YouTube services are skipped.
 * @param {string | object} input
 * @returns {{ id: string, name: string, thumbnail: null }[]}
 */
export function parseNewPipeSubscriptions(input) {
  const data = parseJsonInput(input, 'NewPipe subscriptions')
  if (!isRecord(data) || !Array.isArray(data.subscriptions)) {
    throw new TypeError('NewPipe subscriptions: missing "subscriptions" array')
  }
  return dedupeSubscriptions(
    data.subscriptions
      .filter((sub) => isRecord(sub) && (sub.service_id === 0 || sub.service_id === undefined))
      .map(normaliseSubscription)
      .filter((sub) => sub !== null)
  )
}

/** @param {object[]} subscriptions @returns {string} NewPipe JSON text */
export function serializeNewPipeSubscriptions(subscriptions) {
  return JSON.stringify({
    app_version: '0.27.0',
    app_version_int: 1000,
    subscriptions: dedupeSubscriptions(
      subscriptions.map(normaliseSubscription).filter((s) => s !== null)
    ).map((sub) => ({
      service_id: 0,
      url: `https://www.youtube.com/channel/${sub.id}`,
      name: sub.name
    }))
  })
}

/**
 * Parse a NewPipe playlists export (`{ playlists: [{ name, streams }] }`,
 * where streams are watch URLs). Titles/authors are unknown in this format
 * and left blank for the caller to backfill.
 * @param {string | object} input
 * @returns {object[]} playlists
 */
export function parseNewPipePlaylists(input) {
  const data = parseJsonInput(input, 'NewPipe playlists')
  if (!isRecord(data) || !Array.isArray(data.playlists)) {
    throw new TypeError('NewPipe playlists: missing "playlists" array')
  }
  return data.playlists
    .map((playlist) => normalisePlaylist(playlist))
    .filter((playlist) => playlist !== null)
}

/** @param {object[]} playlists @returns {string} NewPipe JSON text */
export function serializeNewPipePlaylists(playlists) {
  return JSON.stringify({
    app_version: '0.27.0',
    app_version_int: 1000,
    playlists: playlists.map((playlist) => ({
      name: playlist.playlistName,
      streams: playlist.videos.map(
        (video) => `https://www.youtube.com/watch?v=${video.videoId}`
      )
    }))
  })
}

// ---------------------------------------------------------------------------
// YouTube / Google Takeout
// ---------------------------------------------------------------------------

/**
 * Parse a Takeout subscriptions CSV (`Channel ID,Channel URL,Channel title`).
 * @param {string} text
 * @returns {object[]} subscriptions
 */
export function parseYouTubeTakeoutSubscriptionsCsv(text) {
  const rows = parseCsv(text)
  if (rows.length === 0 || !/channel id/iu.test(rows[0][0] ?? '')) {
    throw new TypeError('YouTube subscriptions CSV: missing "Channel ID" header')
  }
  return dedupeSubscriptions(rows.slice(1).map((row) => normaliseSubscription({
    id: row[0],
    url: row[1],
    name: row[2] ?? ''
  })).filter((sub) => sub !== null))
}

/** @param {object[]} subscriptions @returns {string} Takeout-style CSV */
export function serializeYouTubeSubscriptionsCsv(subscriptions) {
  const lines = ['Channel ID,Channel URL,Channel title']
  for (const sub of dedupeSubscriptions(
    subscriptions.map(normaliseSubscription).filter((s) => s !== null)
  )) {
    lines.push([
      sub.id,
      `https://www.youtube.com/channel/${sub.id}`,
      escapeCsvField(sub.name)
    ].join(','))
  }
  return lines.join('\n') + '\n'
}

/**
 * Parse a YouTube Data API subscriptions JSON list (the shape FreeTube's
 * "Export YouTube (.json)" writes and older Takeout exports used).
 * @param {string | object[]} input
 * @returns {object[]} subscriptions
 */
export function parseYouTubeSubscriptionsJson(input) {
  const data = parseJsonInput(input, 'YouTube subscriptions JSON')
  const items = Array.isArray(data) ? data : data.items
  if (!Array.isArray(items)) {
    throw new TypeError('YouTube subscriptions JSON: expected an array of subscriptions')
  }
  return dedupeSubscriptions(items.map((item) => {
    const snippet = isRecord(item) ? item.snippet : null
    if (!isRecord(snippet)) { return null }
    return normaliseSubscription({
      id: snippet.resourceId?.channelId ?? snippet.channelId,
      name: snippet.title,
      thumbnail: snippet.thumbnails?.default?.url ?? null
    })
  }).filter((sub) => sub !== null))
}

/** @param {object[]} subscriptions @returns {string} YouTube API-style JSON */
export function serializeYouTubeSubscriptionsJson(subscriptions) {
  return JSON.stringify(dedupeSubscriptions(
    subscriptions.map(normaliseSubscription).filter((s) => s !== null)
  ).map((sub) => ({
    kind: 'youtube#subscription',
    snippet: {
      title: sub.name,
      resourceId: { kind: 'youtube#channel', channelId: sub.id },
      thumbnails: { default: { url: sub.thumbnail } }
    }
  })))
}

/**
 * Parse an OPML subscriptions file (YouTube or Invidious feed URLs).
 * Regex-based so it works without DOMParser (tests, workers).
 * @param {string} text
 * @returns {object[]} subscriptions
 */
export function parseOpmlSubscriptions(text) {
  if (typeof text !== 'string' || !text.includes('<opml')) {
    throw new TypeError('OPML subscriptions: not an OPML document')
  }
  const subscriptions = []
  for (const match of text.matchAll(/<outline\b[^>]*>/gu)) {
    const tag = match[0]
    const attr = (name) => {
      const found = tag.match(new RegExp(`${name}="([^"]*)"`, 'u'))
      return found ? unescapeXml(found[1]) : null
    }
    const id = extractChannelId(attr('xmlUrl') ?? '')
    if (id === null) { continue }
    subscriptions.push({ id, name: attr('title') ?? attr('text') ?? '', thumbnail: null })
  }
  return dedupeSubscriptions(subscriptions)
}

/** @param {object[]} subscriptions @returns {string} OPML document */
export function serializeOpmlSubscriptions(subscriptions) {
  const outlines = dedupeSubscriptions(
    subscriptions.map(normaliseSubscription).filter((s) => s !== null)
  ).map((sub) => {
    const name = escapeXml(sub.name)
    return `<outline text="${name}" title="${name}" type="rss" ` +
      `xmlUrl="https://www.youtube.com/feeds/videos.xml?channel_id=${sub.id}"/>`
  }).join('')
  return '<opml version="1.1"><body>' +
    `<outline text="YouTube Subscriptions" title="YouTube Subscriptions">${outlines}</outline>` +
    '</body></opml>'
}

/**
 * Parse one Takeout playlist CSV (`playlists/<name>.csv`). Takeout puts a
 * few metadata rows before the `Video ID,...` header; both layouts work.
 * Only video IDs (and added timestamps) exist in this format, so titles
 * are blank for the caller to backfill.
 * @param {string} text
 * @param {string} playlistName usually derived from the filename by the caller
 * @returns {object} playlist
 */
export function parseYouTubeTakeoutPlaylistCsv(text, playlistName) {
  const rows = parseCsv(text)
  const headerIndex = rows.findIndex(
    (row) => row.some((cell) => /video id/iu.test(cell))
  )
  if (headerIndex === -1) {
    throw new TypeError('YouTube playlist CSV: missing "Video ID" header')
  }
  const header = rows[headerIndex].map((cell) => cell.trim().toLowerCase())
  const videoIdColumn = header.findIndex((cell) => cell.includes('video id'))
  const timestampColumn = header.findIndex((cell) => cell.includes('timestamp'))
  const videos = []
  for (const row of rows.slice(headerIndex + 1)) {
    const videoId = extractVideoId(row[videoIdColumn] ?? '')
    if (videoId === null) { continue }
    const added = timestampColumn === -1
      ? 0
      : Date.parse(row[timestampColumn] ?? '') || 0
    videos.push({
      videoId,
      title: '',
      author: '',
      authorId: '',
      lengthSeconds: null,
      timeAdded: added
    })
  }
  return {
    playlistName: asString(playlistName, 'Imported playlist').trim() || 'Imported playlist',
    description: '',
    videos
  }
}

/**
 * Parse a Takeout watch-history JSON. Ads and removed videos are skipped;
 * the localised "Watched " title prefix is stripped via common-prefix
 * detection, mirroring the existing DataSettings behaviour.
 * @param {string | object[]} input
 * @returns {object[]} history entries, newest first, deduped by video
 */
export function parseYouTubeTakeoutHistory(input) {
  const data = parseJsonInput(input, 'YouTube watch history')
  if (!Array.isArray(data)) {
    throw new TypeError('YouTube watch history: expected a JSON array')
  }
  const items = data.filter((item) =>
    isRecord(item) &&
    Array.isArray(item.products) && item.products.includes('YouTube') &&
    typeof item.titleUrl === 'string' && item.titleUrl.includes('watch?v=') &&
    item.details == null
  )
  let prefix = items.length > 0 ? asString(items[0].title) : ''
  for (const item of items) {
    const title = asString(item.title)
    while (prefix !== '' && !title.startsWith(prefix)) {
      prefix = prefix.slice(0, -1)
    }
  }
  const byVideoId = new Map()
  for (const item of items) {
    const videoId = extractVideoId(item.titleUrl)
    if (videoId === null) { continue }
    const timeWatched = Date.parse(item.time ?? '') || 0
    const subtitle = Array.isArray(item.subtitles) ? item.subtitles[0] : null
    const entry = {
      videoId,
      title: asString(item.title).slice(prefix.length),
      author: asString(subtitle?.name),
      authorId: extractChannelId(subtitle?.url ?? '') ?? '',
      lengthSeconds: null,
      watchProgress: 1,
      timeWatched,
      published: timeWatched || 1,
      isLive: false,
      type: 'video',
      description: ''
    }
    const existing = byVideoId.get(videoId)
    if (existing === undefined || entry.timeWatched > existing.timeWatched) {
      byVideoId.set(videoId, entry)
    }
  }
  return [...byVideoId.values()].sort((a, b) => b.timeWatched - a.timeWatched)
}

/** @param {object[]} history @returns {string} Takeout-style JSON */
export function serializeYouTubeTakeoutHistory(history) {
  return JSON.stringify(history.map((entry) => ({
    header: 'YouTube',
    title: `Watched ${entry.title}`,
    titleUrl: `https://www.youtube.com/watch?v=${entry.videoId}`,
    subtitles: [{
      name: entry.author ?? '',
      url: `https://www.youtube.com/channel/${entry.authorId ?? ''}`
    }],
    time: new Date(entry.timeWatched || 0).toISOString(),
    products: ['YouTube'],
    activityControls: ['YouTube watch history']
  })))
}

// ---------------------------------------------------------------------------
// Tubora full backup + merging + format detection
// ---------------------------------------------------------------------------

/**
 * Build a single-file backup of everything. Settings are included only if
 * the caller passes them (they may contain proxy credentials — warn first).
 * @param {{ profiles?: object[], playlists?: object[], history?: object[],
 *           settings?: object, exportedAt?: number }} data
 * @returns {object} backup document (JSON-serialisable)
 */
export function createFullBackup({ profiles = [], playlists = [], history = [], settings, exportedAt = Date.now() } = {}) {
  const backup = {
    format: TUBORA_BACKUP_FORMAT,
    version: TUBORA_BACKUP_VERSION,
    exportedAt,
    profiles,
    playlists,
    history
  }
  if (settings !== undefined) { backup.settings = settings }
  return backup
}

/** @param {object} backup @returns {string} pretty JSON text */
export function serializeFullBackup(backup) {
  return JSON.stringify(backup, null, 2) + '\n'
}

/**
 * Parse and validate a Tubora full backup, normalising every record.
 * @param {string | object} input
 * @returns {{ exportedAt: number, profiles: object[], playlists: object[],
 *             history: object[], settings?: object }}
 */
export function parseFullBackup(input) {
  const data = parseJsonInput(input, 'Tubora backup')
  if (!isRecord(data) || data.format !== TUBORA_BACKUP_FORMAT) {
    throw new TypeError('Tubora backup: not a Tubora backup file')
  }
  if (typeof data.version === 'number' && data.version > TUBORA_BACKUP_VERSION) {
    throw new TypeError(`Tubora backup: version ${data.version} is newer than this app understands`)
  }
  const profiles = (Array.isArray(data.profiles) ? data.profiles : [])
    .filter((profile) => isRecord(profile) && Array.isArray(profile.subscriptions))
    .map((profile) => ({
      ...profile,
      _id: asString(profile._id, 'main'),
      name: asString(profile.name),
      subscriptions: dedupeSubscriptions(
        profile.subscriptions.map(normaliseSubscription).filter((s) => s !== null)
      )
    }))
  const result = {
    exportedAt: asNumberOrNull(data.exportedAt) ?? 0,
    profiles,
    playlists: (Array.isArray(data.playlists) ? data.playlists : [])
      .map((playlist) => normalisePlaylist(playlist))
      .filter((playlist) => playlist !== null),
    history: (Array.isArray(data.history) ? data.history : [])
      .map(normaliseHistoryEntry)
      .filter((entry) => entry !== null)
  }
  if (isRecord(data.settings)) { result.settings = data.settings }
  return result
}

/**
 * Merge imported subscriptions into existing ones (existing wins on name/
 * thumbnail, order preserved, imports appended). Pure: inputs untouched.
 * @param {object[]} existing @param {object[]} incoming
 * @returns {object[]}
 */
export function mergeSubscriptions(existing, incoming) {
  return dedupeSubscriptions([
    ...existing.map(normaliseSubscription).filter((s) => s !== null),
    ...incoming.map(normaliseSubscription).filter((s) => s !== null)
  ])
}

/**
 * Merge imported playlists into existing ones. A playlist matches by `_id`
 * first, then by name; matched playlists gain only videos they don't
 * already have (by videoId, unless either side intentionally contains
 * duplicate videoIds, in which case playlistItemId/timeAdded decides).
 * Pure: inputs untouched.
 * @param {object[]} existing @param {object[]} incoming
 * @returns {object[]} new playlist list
 */
export function mergePlaylists(existing, incoming) {
  const result = existing.map((playlist) => ({
    ...playlist,
    videos: [...(playlist.videos ?? [])]
  }))
  for (const rawIncoming of incoming) {
    const incomingPlaylist = normalisePlaylist(rawIncoming)
    if (incomingPlaylist === null) { continue }
    const match = result.find((playlist) =>
      (incomingPlaylist._id !== undefined && playlist._id === incomingPlaylist._id) ||
      playlist.playlistName === incomingPlaylist.playlistName
    )
    if (match === undefined) {
      result.push(incomingPlaylist)
      continue
    }
    const hasDuplicates = (videos) =>
      new Set(videos.map((v) => v.videoId)).size !== videos.length
    const allowDuplicates = hasDuplicates(match.videos) || hasDuplicates(incomingPlaylist.videos)
    for (const video of incomingPlaylist.videos) {
      const exists = allowDuplicates
        ? match.videos.some((v) => v.videoId === video.videoId &&
            (video.playlistItemId !== undefined
              ? v.playlistItemId === video.playlistItemId
              : v.timeAdded === video.timeAdded))
        : match.videos.some((v) => v.videoId === video.videoId)
      if (!exists) { match.videos.push(video) }
    }
  }
  return result
}

/**
 * Sniff an import file so the UI can route it to the right parser.
 * @param {string} filename
 * @param {string} content
 * @returns {{ kind: 'subscriptions' | 'playlists' | 'history' | 'backup' | 'unknown',
 *             format: string }}
 */
export function detectImportFormat(filename, content) {
  const name = asString(filename).toLowerCase()
  const text = asString(content)
  const trimmed = text.trimStart()
  if (trimmed.includes(`"${TUBORA_BACKUP_FORMAT}"`)) {
    return { kind: 'backup', format: 'tubora-backup' }
  }
  if (name.endsWith('.opml') || trimmed.startsWith('<opml') || trimmed.startsWith('<?xml')) {
    return { kind: 'subscriptions', format: 'opml' }
  }
  if (name.endsWith('.csv')) {
    if (/channel id/iu.test(text.slice(0, 200))) {
      return { kind: 'subscriptions', format: 'youtube-takeout-csv' }
    }
    if (/video id/iu.test(text.slice(0, 2000))) {
      return { kind: 'playlists', format: 'youtube-takeout-playlist-csv' }
    }
    return { kind: 'unknown', format: 'csv' }
  }
  if (name.endsWith('.db') || (!trimmed.startsWith('[') && !trimmed.startsWith('{'))) {
    // NDJSON: decide by the keys of the first record.
    const firstLine = trimmed.split('\n')[0] ?? ''
    try {
      const first = JSON.parse(firstLine)
      if (isRecord(first) && Array.isArray(first.videos)) {
        return { kind: 'playlists', format: 'freetube-db' }
      }
      if (isRecord(first) && typeof first.videoId === 'string' && 'watchProgress' in first) {
        return { kind: 'history', format: 'freetube-db' }
      }
      if (isRecord(first) && (Array.isArray(first.subscriptions) || first.channelId)) {
        return { kind: 'subscriptions', format: 'freetube-db' }
      }
    } catch { /* fall through */ }
    return { kind: 'unknown', format: 'ndjson' }
  }
  try {
    const data = JSON.parse(trimmed)
    if (isRecord(data) && Array.isArray(data.subscriptions)) {
      return { kind: 'subscriptions', format: 'newpipe-json' }
    }
    if (isRecord(data) && Array.isArray(data.playlists)) {
      return { kind: 'playlists', format: 'newpipe-json' }
    }
    if (Array.isArray(data) && data.length > 0) {
      if (isRecord(data[0]) && isRecord(data[0].snippet)) {
        return { kind: 'subscriptions', format: 'youtube-json' }
      }
      if (isRecord(data[0]) && typeof data[0].titleUrl === 'string') {
        return { kind: 'history', format: 'youtube-takeout-json' }
      }
      if (isRecord(data[0]) && Array.isArray(data[0].videos)) {
        return { kind: 'playlists', format: 'freetube-json' }
      }
    }
  } catch { /* fall through */ }
  return { kind: 'unknown', format: 'unknown' }
}
