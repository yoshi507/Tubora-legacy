/**
 * Datastore integrity helpers (workstream B): schema versioning/migrations,
 * corrupt-record quarantine, a serial write queue, and library
 * backup/restore (export/import JSON) merge logic.
 *
 * Pure and dependency-free so `node --test tests/resilience.test.js` can
 * exercise the merge/quarantine logic without NeDB, Electron or a browser.
 * The NeDB-facing wiring lives in handlers/base.js; the handler-agnostic
 * export/import orchestration lives in backup.js.
 */

export const SCHEMA_VERSION = 1
export const SCHEMA_VERSION_SETTING_ID = '__schemaVersion'
export const BACKUP_FORMAT = 'tubora-library-backup'
export const BACKUP_VERSION = 1

export const COLLECTIONS = Object.freeze([
  'settings',
  'profiles',
  'playlists',
  'history',
  'searchHistory',
  'subscriptionCache'
])

/** Settings records that must never travel in a backup. */
export const NON_BACKUP_SETTING_IDS = Object.freeze(['bounds', SCHEMA_VERSION_SETTING_ID])

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Identity key per collection, used for merge/dedupe.
 * @param {string} collection
 * @param {object} record
 * @returns {string|null}
 */
export function recordKey(collection, record) {
  if (!isPlainRecord(record)) return null
  if (collection === 'history') {
    return typeof record.videoId === 'string' && record.videoId !== '' ? record.videoId : null
  }
  return typeof record._id === 'string' && record._id !== '' ? record._id : null
}

/**
 * Validate one record. Deliberately permissive about legacy/optional
 * fields: only structural breakage that would crash the UI or corrupt a
 * merge is quarantined.
 * @param {string} collection
 * @param {unknown} record
 * @returns {{valid: boolean, reasons: string[]}}
 */
export function validateRecord(collection, record) {
  const reasons = []
  if (!isPlainRecord(record)) {
    return { valid: false, reasons: ['record is not an object'] }
  }
  if (recordKey(collection, record) === null) {
    reasons.push(collection === 'history' ? 'missing videoId' : 'missing _id')
  }

  switch (collection) {
    case 'settings':
      if (!('value' in record)) reasons.push('setting has no value')
      break
    case 'profiles':
      if (record.subscriptions !== undefined && !Array.isArray(record.subscriptions)) {
        reasons.push('subscriptions is not an array')
      }
      if (Array.isArray(record.subscriptions) &&
        record.subscriptions.some(channel => !isPlainRecord(channel) || typeof channel.id !== 'string')) {
        reasons.push('subscriptions contains malformed channel entries')
      }
      break
    case 'playlists':
      if (record.videos !== undefined && !Array.isArray(record.videos)) {
        reasons.push('videos is not an array')
      }
      if (Array.isArray(record.videos) &&
        record.videos.some(video => !isPlainRecord(video) || typeof video.videoId !== 'string')) {
        reasons.push('videos contains malformed entries')
      }
      break
    case 'history':
      if (record.watchProgress !== undefined &&
        (typeof record.watchProgress !== 'number' || !Number.isFinite(record.watchProgress))) {
        reasons.push('watchProgress is not a finite number')
      }
      break
    case 'subscriptionCache':
      for (const field of ['videos', 'liveStreams', 'shorts', 'communityPosts']) {
        if (record[field] !== undefined && !Array.isArray(record[field])) {
          reasons.push(`${field} is not an array`)
        }
      }
      break
    default:
      break
  }

  return { valid: reasons.length === 0, reasons }
}

/**
 * Split records into usable ones and quarantined ones (with reasons).
 * Quarantined records are excluded from results instead of crashing the
 * app; callers keep them inspectable (see handlers/base.js).
 * @param {string} collection
 * @param {unknown} records
 * @returns {{valid: object[], quarantined: {collection: string, record: unknown, reasons: string[], quarantinedAt: string}[]}}
 */
export function partitionValidRecords(collection, records) {
  const valid = []
  const quarantined = []
  if (!Array.isArray(records)) {
    return { valid, quarantined }
  }
  for (const record of records) {
    const { valid: isValid, reasons } = validateRecord(collection, record)
    if (isValid) {
      valid.push(record)
    } else {
      quarantined.push({
        collection,
        record,
        reasons,
        quarantinedAt: new Date().toISOString()
      })
    }
  }
  return { valid, quarantined }
}

// ---------------------------------------------------------------------------
// Schema versioning / migrations
// ---------------------------------------------------------------------------

/**
 * Migration hooks keyed by the version they migrate FROM.
 * Each receives `{ collections }` (plain record arrays) and returns the
 * migrated collections. v0 is "no version stamp" (all pre-existing data).
 * Add future migrations here; never edit a shipped one.
 */
export const MIGRATIONS = Object.freeze({
  // 0 -> 1: introduce the schema stamp itself; records are unchanged.
  0: ({ collections }) => collections
})

/**
 * Run migrations from `fromVersion` up to SCHEMA_VERSION over plain
 * collection arrays. Unknown/future versions are left untouched.
 * @param {Record<string, object[]>} collections
 * @param {number} fromVersion
 * @returns {{collections: Record<string, object[]>, fromVersion: number, toVersion: number, migrated: boolean}}
 */
export function migrateCollections(collections, fromVersion) {
  let version = Number.isInteger(fromVersion) && fromVersion >= 0 ? fromVersion : 0
  let current = collections ?? {}
  const startVersion = version
  while (version < SCHEMA_VERSION) {
    const migrate = MIGRATIONS[version]
    if (typeof migrate !== 'function') break
    current = migrate({ collections: current, fromVersion: version }) ?? current
    version++
  }
  return {
    collections: current,
    fromVersion: startVersion,
    toVersion: version,
    migrated: version !== startVersion
  }
}

// ---------------------------------------------------------------------------
// Write queue
// ---------------------------------------------------------------------------

/**
 * Serial FIFO queue for datastore writes. NeDB operations from multiple
 * views can interleave (e.g. overwrite = remove + insert racing an upsert);
 * funnelling mutations for one datastore through a queue makes each
 * handler call atomic with respect to the others. A failed write rejects
 * its own caller but never poisons the queue.
 */
export class WriteQueue {
  constructor() {
    this.tail = Promise.resolve()
    this.pending = 0
  }

  /**
   * @template T
   * @param {() => Promise<T>} operation
   * @returns {Promise<T>}
   */
  enqueue(operation) {
    this.pending++
    const run = this.tail.then(operation, operation)
    // Keep the chain alive regardless of this operation's outcome.
    this.tail = run.then(
      () => { this.pending-- },
      () => { this.pending-- }
    )
    return run
  }

  /** Resolves when everything queued so far has finished. */
  onIdle() {
    return this.tail
  }

  get size() {
    return this.pending
  }
}

// ---------------------------------------------------------------------------
// Library backup / restore
// ---------------------------------------------------------------------------

function cleanCollections(collections, { includeSubscriptionCache = false } = {}) {
  const cleaned = {}
  const quarantined = []
  for (const collection of COLLECTIONS) {
    if (collection === 'subscriptionCache' && !includeSubscriptionCache) {
      cleaned[collection] = []
      continue
    }
    let records = Array.isArray(collections?.[collection]) ? collections[collection] : []
    if (collection === 'settings') {
      records = records.filter(record => !NON_BACKUP_SETTING_IDS.includes(record?._id))
    }
    const partitioned = partitionValidRecords(collection, records)
    cleaned[collection] = partitioned.valid
    quarantined.push(...partitioned.quarantined)
  }
  return { collections: cleaned, quarantined }
}

/**
 * Build a backup object from plain collection arrays. Corrupt records are
 * excluded and counted, never silently exported.
 * @param {Record<string, object[]>} collections
 * @param {{now?: Date, appVersion?: string, includeSubscriptionCache?: boolean}} [options]
 */
export function createLibraryBackup(collections, { now = new Date(), appVersion = undefined, includeSubscriptionCache = false } = {}) {
  const { collections: cleaned, quarantined } = cleanCollections(collections, { includeSubscriptionCache })
  // Deep-copy so later mutations of live records cannot rewrite the backup.
  const snapshot = JSON.parse(JSON.stringify(cleaned))
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    schemaVersion: SCHEMA_VERSION,
    exportedAt: now.toISOString(),
    appVersion,
    collections: snapshot,
    quarantinedCount: quarantined.length
  }
}

/**
 * Parse + validate a backup (JSON string or object). Throws a descriptive
 * Error for anything that is not a Tubora library backup; corrupt records
 * inside an otherwise valid backup are quarantined, not fatal.
 * @param {string|object} input
 * @returns {{backup: object, quarantined: object[]}}
 */
export function parseLibraryBackup(input) {
  let parsed = input
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input)
    } catch {
      throw new Error('Backup file is not valid JSON')
    }
  }
  if (!isPlainRecord(parsed) || parsed.format !== BACKUP_FORMAT) {
    throw new Error('File is not a Tubora library backup')
  }
  if (typeof parsed.version === 'number' && parsed.version > BACKUP_VERSION) {
    throw new Error(`Backup version ${parsed.version} is newer than this Tubora understands (${BACKUP_VERSION})`)
  }
  if (!isPlainRecord(parsed.collections)) {
    throw new Error('Backup has no collections')
  }
  const { collections, quarantined } = cleanCollections(parsed.collections, { includeSubscriptionCache: true })
  return {
    backup: { ...parsed, collections },
    quarantined
  }
}

function recordTimestamp(record) {
  const candidates = [record?.lastUpdatedAt, record?.timeWatched, record?.updatedAt]
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
    if (typeof candidate === 'string') {
      const parsed = Date.parse(candidate)
      if (!Number.isNaN(parsed)) return parsed
    }
  }
  return null
}

function mergeCollection(collection, current, incoming) {
  const byKey = new Map()
  for (const record of current) {
    const key = recordKey(collection, record)
    if (key !== null) byKey.set(key, record)
  }
  for (const record of incoming) {
    const key = recordKey(collection, record)
    if (key === null) continue
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, record)
      continue
    }
    // Profiles: union subscriptions so restoring never unsubscribes.
    if (collection === 'profiles') {
      const subscriptions = new Map()
      for (const channel of [...(existing.subscriptions ?? []), ...(record.subscriptions ?? [])]) {
        if (isPlainRecord(channel) && typeof channel.id === 'string') {
          subscriptions.set(channel.id, channel)
        }
      }
      byKey.set(key, { ...existing, ...record, subscriptions: [...subscriptions.values()] })
      continue
    }
    // Playlists: union videos by playlistItemId/videoId, incoming metadata wins.
    if (collection === 'playlists') {
      const videos = new Map()
      for (const video of [...(existing.videos ?? []), ...(record.videos ?? [])]) {
        if (isPlainRecord(video) && typeof video.videoId === 'string') {
          videos.set(video.playlistItemId ?? video.videoId, video)
        }
      }
      byKey.set(key, { ...existing, ...record, videos: [...videos.values()] })
      continue
    }
    // Everything else: newer timestamp wins; ties/no timestamps -> incoming
    // (an explicit restore should win over what's on disk).
    const existingTime = recordTimestamp(existing)
    const incomingTime = recordTimestamp(record)
    if (existingTime !== null && incomingTime !== null && existingTime > incomingTime) {
      continue
    }
    byKey.set(key, record)
  }
  return [...byKey.values()]
}

/**
 * Merge an incoming backup into current collections (or replace outright).
 * Pure: inputs are not mutated. Corrupt records on either side are
 * quarantined and reported.
 * @param {Record<string, object[]>} current
 * @param {Record<string, object[]>} incoming backup collections
 * @param {{mode?: 'merge'|'replace', includeSubscriptionCache?: boolean}} [options]
 * @returns {{collections: Record<string, object[]>, quarantined: object[]}}
 */
export function mergeLibraryBackup(current, incoming, { mode = 'merge', includeSubscriptionCache = false } = {}) {
  const cleanedCurrent = cleanCollections(current, { includeSubscriptionCache: true })
  const cleanedIncoming = cleanCollections(incoming, { includeSubscriptionCache: true })
  const collections = {}

  for (const collection of COLLECTIONS) {
    if (collection === 'subscriptionCache' && !includeSubscriptionCache) {
      collections[collection] = cleanedCurrent.collections[collection]
      continue
    }
    collections[collection] = mode === 'replace'
      ? cleanedIncoming.collections[collection]
      : mergeCollection(
          collection,
          cleanedCurrent.collections[collection],
          cleanedIncoming.collections[collection]
        )
  }

  return {
    collections,
    quarantined: [...cleanedCurrent.quarantined, ...cleanedIncoming.quarantined]
  }
}
