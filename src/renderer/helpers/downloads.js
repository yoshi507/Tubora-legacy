// Tubora downloads / offline playback.
//
// Scope and honesty:
// - Only formats the app already exposes for playback are downloaded (the
//   audio-only adaptive format, or a muxed legacy format for video). There
//   is no DRM circumvention: DRM-protected formats are rejected in
//   musicMode.selectFormat and again here, and no separate audio+video
//   streams are merged (Tubora ships no muxer/ffmpeg).
// - Download URLs expire (googlevideo URLs are signed and short-lived), so
//   a queued download resolves its URL at start time via the injected
//   `resolveUrl` callback instead of storing a URL in the record.
// - Storage abstraction mirrors the existing datastore handler split
//   (src/datastores/handlers/{electron,web}.js): one interface, platform
//   implementations chosen at runtime.
//     * IndexedDB (web + Electron renderer + Capacitor WebView): default,
//       works everywhere today with zero native/main-process changes.
//     * Capacitor Filesystem plugin, if present (mobile/ does not bundle
//       it yet): files under Directory.Data/tubora-downloads, metadata in
//       a JSON index file alongside them.
//     * Electron main-process fs, if a future `window.ftElectron.downloads`
//       bridge is added by the main-process owner: interface documented in
//       createElectronDownloadStorage. Until then Electron uses IndexedDB,
//       which is honest but means downloads live in the Chromium profile
//       rather than a user-visible folder.
// - The download *list* (metadata only, never media bytes) is syncable:
//   exportDownloadListForSync / mergeDownloadLists produce a small JSON
//   payload with per-record updatedAt + deletion tombstones, matching the
//   device-sync merge style in helpers/deviceSync.js. A track synced from
//   another device shows as "not downloaded on this device" until fetched.

import { normalizeTrack, selectFormat } from './musicMode.js'

export const DOWNLOAD_STATUSES = [
  'queued',
  'downloading',
  'paused',
  'complete',
  'failed',
  'cancelled'
]

// State machine. `complete` and `cancelled` are terminal (re-downloading a
// cancelled/complete item creates a fresh record via enqueue).
const TRANSITIONS = {
  queued: ['downloading', 'paused', 'cancelled', 'failed'],
  downloading: ['paused', 'complete', 'failed', 'cancelled'],
  paused: ['queued', 'cancelled'],
  failed: ['queued', 'cancelled'],
  complete: [],
  cancelled: []
}

export function canTransition(from, to) {
  return (TRANSITIONS[from] ?? []).includes(to)
}

/**
 * Pure transition: returns a new record, or throws on an illegal move so
 * bugs surface instead of silently corrupting the list.
 */
export function transitionDownload(record, to, patch = {}, now = Date.now()) {
  if (!canTransition(record.status, to)) {
    throw new Error(`Invalid download transition: ${record.status} -> ${to}`)
  }
  return {
    ...record,
    ...patch,
    status: to,
    updatedAt: now,
    ...(to === 'complete' ? { completedAt: now, progress: 1, error: null } : {}),
    ...(to === 'downloading' ? { error: null } : {})
  }
}

export function createDownloadRecord(track, { kind = 'audio', now = Date.now() } = {}) {
  const normalized = normalizeTrack(track)
  if (!normalized) {
    throw new Error('Cannot download: track has no videoId')
  }
  return {
    // One download per video+kind per device; re-enqueue replaces.
    _id: `${normalized.videoId}:${kind}`,
    videoId: normalized.videoId,
    kind,
    title: normalized.title,
    author: normalized.author,
    authorId: normalized.authorId,
    thumbnail: normalized.thumbnail,
    lengthSeconds: normalized.lengthSeconds,
    status: 'queued',
    progress: 0,
    bytesDownloaded: 0,
    totalBytes: null,
    mimeType: null,
    itag: null,
    audioOnly: kind === 'audio',
    // Where the bytes live, adapter-specific (IndexedDB key / file path).
    storageKey: null,
    error: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    // Set when the record arrived via sync but bytes are not on this device.
    remoteOnly: false
  }
}

export function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return 'Unknown size'
  }
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

export function totalDownloadSize(records) {
  return records
    .filter((record) => record.status === 'complete' || record.bytesDownloaded > 0)
    .reduce((sum, record) => sum + (record.bytesDownloaded || 0), 0)
}

// ---------------------------------------------------------------------------
// Sync payload (metadata only)
// ---------------------------------------------------------------------------

const SYNC_FIELDS = [
  '_id', 'videoId', 'kind', 'title', 'author', 'authorId', 'thumbnail',
  'lengthSeconds', 'mimeType', 'itag', 'audioOnly', 'totalBytes',
  'createdAt', 'updatedAt', 'completedAt'
]

export function exportDownloadListForSync(records, tombstones = []) {
  return {
    type: 'tubora-download-list',
    version: 1,
    downloads: records
      .filter((record) => record.status === 'complete')
      .map((record) => {
        const entry = {}
        for (const field of SYNC_FIELDS) {
          entry[field] = record[field] ?? null
        }
        return entry
      }),
    tombstones: tombstones.map((tombstone) => ({
      _id: tombstone._id,
      deletedAt: tombstone.deletedAt
    }))
  }
}

/**
 * Merge a synced list into local records. Last-writer-wins per record by
 * updatedAt; tombstones delete unless the local record is newer. Records
 * that only exist remotely come back with `remoteOnly: true` and status
 * 'queued'-equivalent display state handled by the UI (bytes are NOT
 * synced). Local in-progress downloads are never clobbered.
 * @returns {{records: object[], tombstones: object[]}}
 */
export function mergeDownloadLists(localRecords, localTombstones, incoming) {
  const tombstoneById = new Map()
  for (const tombstone of [...localTombstones, ...(incoming?.tombstones ?? [])]) {
    const existing = tombstoneById.get(tombstone._id)
    if (!existing || tombstone.deletedAt > existing.deletedAt) {
      tombstoneById.set(tombstone._id, tombstone)
    }
  }

  const byId = new Map(localRecords.map((record) => [record._id, record]))
  for (const remote of incoming?.downloads ?? []) {
    const local = byId.get(remote._id)
    if (!local) {
      byId.set(remote._id, {
        ...createDownloadRecord(remote, { kind: remote.kind, now: remote.createdAt ?? Date.now() }),
        ...remote,
        status: 'complete',
        progress: 0,
        bytesDownloaded: 0,
        storageKey: null,
        remoteOnly: true
      })
    } else if (local.status === 'complete' && (remote.updatedAt ?? 0) > (local.updatedAt ?? 0)) {
      byId.set(remote._id, { ...local, ...remote, storageKey: local.storageKey, remoteOnly: local.remoteOnly })
    }
  }

  const records = []
  for (const record of byId.values()) {
    const tombstone = tombstoneById.get(record._id)
    if (tombstone && tombstone.deletedAt >= (record.updatedAt ?? 0) && record.status !== 'downloading') {
      continue
    }
    records.push(record)
  }

  return { records, tombstones: [...tombstoneById.values()] }
}

// ---------------------------------------------------------------------------
// Storage adapters
//
// Interface (all async):
//   listRecords(): Promise<record[]>
//   putRecord(record): Promise<void>
//   deleteRecord(id): Promise<void>
//   putBlob(key, blob): Promise<void>
//   getBlob(key): Promise<Blob|null>
//   deleteBlob(key): Promise<void>
//   getPlaybackUrl(record): Promise<string|null>  // object URL / file URI
// ---------------------------------------------------------------------------

export function createMemoryDownloadStorage() {
  const records = new Map()
  const blobs = new Map()
  return {
    name: 'memory',
    async listRecords() {
      return [...records.values()].map((record) => ({ ...record }))
    },
    async putRecord(record) {
      records.set(record._id, { ...record })
    },
    async deleteRecord(id) {
      records.delete(id)
    },
    async putBlob(key, blob) {
      blobs.set(key, blob)
    },
    async getBlob(key) {
      return blobs.get(key) ?? null
    },
    async deleteBlob(key) {
      blobs.delete(key)
    },
    async getPlaybackUrl(record) {
      const blob = record.storageKey ? blobs.get(record.storageKey) : null
      if (!blob) {
        return null
      }
      return typeof URL !== 'undefined' && URL.createObjectURL
        ? URL.createObjectURL(blob)
        : `memory://${record.storageKey}`
    }
  }
}

const IDB_NAME = 'tubora-downloads'
const IDB_VERSION = 1

export function createIndexedDbDownloadStorage(indexedDBImpl) {
  const idb = indexedDBImpl ?? (typeof indexedDB !== 'undefined' ? indexedDB : null)
  if (!idb) {
    return null
  }

  let dbPromise = null
  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const request = idb.open(IDB_NAME, IDB_VERSION)
        request.onupgradeneeded = () => {
          const db = request.result
          if (!db.objectStoreNames.contains('records')) {
            db.createObjectStore('records', { keyPath: '_id' })
          }
          if (!db.objectStoreNames.contains('blobs')) {
            db.createObjectStore('blobs')
          }
        }
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    }
    return dbPromise
  }

  async function transact(storeName, mode, run) {
    const db = await openDb()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, mode)
      const store = transaction.objectStore(storeName)
      const request = run(store)
      transaction.oncomplete = () => resolve(request?.result)
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  }

  return {
    name: 'indexeddb',
    async listRecords() {
      return (await transact('records', 'readonly', (store) => store.getAll())) ?? []
    },
    async putRecord(record) {
      await transact('records', 'readwrite', (store) => store.put(record))
    },
    async deleteRecord(id) {
      await transact('records', 'readwrite', (store) => store.delete(id))
    },
    async putBlob(key, blob) {
      await transact('blobs', 'readwrite', (store) => store.put(blob, key))
    },
    async getBlob(key) {
      return (await transact('blobs', 'readonly', (store) => store.get(key))) ?? null
    },
    async deleteBlob(key) {
      await transact('blobs', 'readwrite', (store) => store.delete(key))
    },
    async getPlaybackUrl(record) {
      if (!record.storageKey) {
        return null
      }
      const blob = await this.getBlob(record.storageKey)
      return blob ? URL.createObjectURL(blob) : null
    }
  }
}

/**
 * Capacitor Filesystem adapter. Only used when the plugin is actually
 * present in the shell (mobile/package.json does not bundle
 * @capacitor/filesystem yet — adding it is a one-line dependency change
 * for the mobile owner; this adapter then lights up automatically).
 * Blobs are stored base64 via the plugin API, which is memory-heavy for
 * large video files: fine for audio, another reason video downloads are
 * muxed-legacy-only and should prefer the native bridge long-term.
 */
export function createCapacitorDownloadStorage(filesystemPlugin) {
  const fs = filesystemPlugin ??
    (typeof window !== 'undefined' ? window.Capacitor?.Plugins?.Filesystem : null)
  if (!fs) {
    return null
  }
  const directory = 'DATA'
  const basePath = 'tubora-downloads'
  const indexPath = `${basePath}/index.json`

  async function readIndex() {
    try {
      const { data } = await fs.readFile({ path: indexPath, directory, encoding: 'utf8' })
      return JSON.parse(typeof data === 'string' ? data : await data.text())
    } catch {
      return []
    }
  }

  async function writeIndex(records) {
    await fs.writeFile({
      path: indexPath,
      directory,
      encoding: 'utf8',
      recursive: true,
      data: JSON.stringify(records)
    })
  }

  async function blobToBase64(blob) {
    const buffer = new Uint8Array(await blob.arrayBuffer())
    let binary = ''
    const chunkSize = 0x8000
    for (let i = 0; i < buffer.length; i += chunkSize) {
      binary += String.fromCharCode(...buffer.subarray(i, i + chunkSize))
    }
    return btoa(binary)
  }

  return {
    name: 'capacitor-filesystem',
    async listRecords() {
      return readIndex()
    },
    async putRecord(record) {
      const records = await readIndex()
      const index = records.findIndex((entry) => entry._id === record._id)
      if (index === -1) {
        records.push(record)
      } else {
        records[index] = record
      }
      await writeIndex(records)
    },
    async deleteRecord(id) {
      await writeIndex((await readIndex()).filter((entry) => entry._id !== id))
    },
    async putBlob(key, blob) {
      await fs.writeFile({
        path: `${basePath}/${key}`,
        directory,
        recursive: true,
        data: await blobToBase64(blob)
      })
    },
    async getBlob(key) {
      try {
        const { data } = await fs.readFile({ path: `${basePath}/${key}`, directory })
        const binary = atob(typeof data === 'string' ? data : await data.text())
        const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
        return new Blob([bytes])
      } catch {
        return null
      }
    },
    async deleteBlob(key) {
      try {
        await fs.deleteFile({ path: `${basePath}/${key}`, directory })
      } catch {
        // Already gone.
      }
    },
    async getPlaybackUrl(record) {
      if (!record.storageKey) {
        return null
      }
      try {
        const { uri } = await fs.getUri({ path: `${basePath}/${record.storageKey}`, directory })
        // Capacitor.convertFileSrc makes the file loadable in the WebView.
        return window.Capacitor?.convertFileSrc ? window.Capacitor.convertFileSrc(uri) : uri
      } catch {
        return null
      }
    }
  }
}

/**
 * Electron adapter, active only if the main process exposes a downloads
 * bridge. Expected bridge (to be implemented by the main-process owner in
 * src/main + src/preload, mirroring the existing DB handlers):
 *   window.ftElectron.downloads = {
 *     listRecords(), putRecord(record), deleteRecord(id),
 *     writeFile(key, arrayBuffer), readFile(key) -> ArrayBuffer|null,
 *     deleteFile(key), fileUrl(key) -> string (file:// or custom protocol)
 *   }
 * Until that exists this returns null and Electron falls back to
 * IndexedDB in the renderer.
 */
export function createElectronDownloadStorage(bridge) {
  const downloads = bridge ??
    (typeof window !== 'undefined' ? window.ftElectron?.downloads : null)
  if (!downloads) {
    return null
  }
  return {
    name: 'electron-fs',
    listRecords: () => downloads.listRecords(),
    putRecord: (record) => downloads.putRecord(record),
    deleteRecord: (id) => downloads.deleteRecord(id),
    async putBlob(key, blob) {
      await downloads.writeFile(key, await blob.arrayBuffer())
    },
    async getBlob(key) {
      const buffer = await downloads.readFile(key)
      return buffer ? new Blob([buffer]) : null
    },
    deleteBlob: (key) => downloads.deleteFile(key),
    async getPlaybackUrl(record) {
      return record.storageKey ? downloads.fileUrl(record.storageKey) : null
    }
  }
}

export function createDefaultDownloadStorage() {
  return createElectronDownloadStorage() ??
    createCapacitorDownloadStorage() ??
    createIndexedDbDownloadStorage() ??
    createMemoryDownloadStorage()
}

// ---------------------------------------------------------------------------
// Download manager
// ---------------------------------------------------------------------------

/**
 * Queue + progress + storage management.
 *
 * @param {object} options
 * @param {object} [options.storage] adapter (see above); defaults per platform
 * @param {(track: object, kind: string) => Promise<{url: string, mimeType: string|null,
 *   itag: any, audioOnly: boolean, totalBytes: number|null}>} options.resolveUrl
 *   Resolves a fresh stream URL at download start (URLs expire).
 * @param {typeof fetch} [options.fetchFn]
 * @param {number} [options.concurrency] parallel downloads (default 1:
 *   googlevideo throttles parallel range requests from one IP)
 * @param {(records: object[]) => void} [options.onChange]
 */
export class DownloadManager {
  constructor({ storage, resolveUrl, fetchFn, concurrency = 1, onChange } = {}) {
    this.storage = storage ?? createDefaultDownloadStorage()
    this.resolveUrl = resolveUrl
    this.fetchFn = fetchFn ?? ((...args) => fetch(...args))
    this.concurrency = Math.max(1, concurrency)
    this.onChange = onChange ?? (() => {})
    this.records = new Map()
    this.tombstones = []
    this.active = new Map() // id -> AbortController
    this.partials = new Map() // id -> Uint8Array[] kept for resume
    this.ready = this.load()
  }

  async load() {
    const stored = await this.storage.listRecords()
    for (const record of stored) {
      // A download that was mid-flight when the app closed is resumable,
      // not lost: park it as paused (partial bytes may still be in storage).
      this.records.set(record._id, record.status === 'downloading'
        ? { ...record, status: 'paused' }
        : record)
    }
    this.emit()
    return this.list()
  }

  list() {
    return [...this.records.values()].sort((a, b) => b.createdAt - a.createdAt)
  }

  get(videoId, kind = 'audio') {
    return this.records.get(`${videoId}:${kind}`) ?? null
  }

  emit() {
    this.onChange(this.list())
  }

  async persist(record) {
    this.records.set(record._id, record)
    await this.storage.putRecord(record)
    this.emit()
    return record
  }

  async enqueue(track, { kind = 'audio' } = {}) {
    await this.ready
    const existing = this.get(track.videoId ?? track.id, kind)
    if (existing && existing.status === 'complete' && !existing.remoteOnly) {
      return existing
    }
    if (existing && ['queued', 'downloading'].includes(existing.status)) {
      return existing
    }
    const record = createDownloadRecord(track, { kind })
    if (existing?.remoteOnly) {
      record.createdAt = existing.createdAt
    }
    await this.persist(record)
    this.pump()
    return record
  }

  pump() {
    const downloading = [...this.records.values()].filter((r) => r.status === 'downloading').length
    let slots = this.concurrency - downloading
    for (const record of this.list().reverse()) {
      if (slots <= 0) break
      if (record.status === 'queued') {
        slots--
        // Fire and forget; errors land on the record itself.
        this.runDownload(record._id).catch((error) => console.error(error))
      }
    }
  }

  async runDownload(id) {
    let record = this.records.get(id)
    if (!record || record.status !== 'queued') {
      return
    }
    const controller = new AbortController()
    this.active.set(id, controller)
    record = await this.persist(transitionDownload(record, 'downloading'))
    let chunks = []

    try {
      if (!this.resolveUrl) {
        throw new Error('No download URL resolver configured')
      }
      const resolved = await this.resolveUrl(record, record.kind)
      if (resolved.isDrm) {
        throw new Error('This track is DRM protected and cannot be downloaded.')
      }

      const existingChunks = this.partials.get(id) ?? []
      const existingBytes = existingChunks.reduce((sum, chunk) => sum + chunk.length, 0)
      const headers = existingBytes > 0 ? { Range: `bytes=${existingBytes}-` } : {}
      const response = await this.fetchFn(resolved.url, { headers, signal: controller.signal })
      if (!response.ok && response.status !== 206) {
        throw new Error(`Download failed (HTTP ${response.status})`)
      }
      // Server ignored the Range header: start over rather than corrupt.
      const resumed = existingBytes > 0 && response.status === 206
      chunks = resumed ? [...existingChunks] : []
      let received = resumed ? existingBytes : 0
      const contentLength = Number(response.headers?.get?.('content-length')) || null
      const totalBytes = resolved.totalBytes ?? (contentLength ? received + contentLength : null)

      record = await this.persist({
        ...this.records.get(id),
        mimeType: resolved.mimeType ?? record.mimeType,
        itag: resolved.itag ?? record.itag,
        audioOnly: resolved.audioOnly ?? record.audioOnly,
        totalBytes,
        bytesDownloaded: received,
        progress: totalBytes ? received / totalBytes : 0,
        updatedAt: Date.now()
      })

      const reader = response.body?.getReader?.()
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          chunks.push(value)
          received += value.length
          const current = this.records.get(id)
          if (!current || current.status !== 'downloading') {
            // Paused/cancelled mid-read: keep partials for resume.
            this.partials.set(id, chunks)
            return
          }
          const updated = {
            ...current,
            bytesDownloaded: received,
            progress: totalBytes ? Math.min(1, received / totalBytes) : 0,
            updatedAt: Date.now()
          }
          this.records.set(id, updated)
          this.emit()
        }
      } else {
        const buffer = new Uint8Array(await response.arrayBuffer())
        chunks.push(buffer)
        received += buffer.length
      }

      const blob = new Blob(chunks, { type: resolved.mimeType ?? 'application/octet-stream' })
      const storageKey = `${record.videoId}-${record.kind}`
      await this.storage.putBlob(storageKey, blob)
      this.partials.delete(id)
      record = await this.persist(transitionDownload(this.records.get(id), 'complete', {
        storageKey,
        bytesDownloaded: blob.size,
        totalBytes: blob.size,
        remoteOnly: false
      }))
    } catch (error) {
      const current = this.records.get(id)
      if (error?.name === 'AbortError') {
        // Pause/cancel already transitioned the record. Keep the partial
        // bytes so resume can continue with a Range request.
        if (current?.status === 'paused' && chunks.length > 0) {
          this.partials.set(id, chunks)
          await this.persist({
            ...current,
            bytesDownloaded: chunks.reduce((sum, chunk) => sum + chunk.length, 0),
            updatedAt: Date.now()
          })
        }
      } else if (current && current.status === 'downloading') {
        await this.persist(transitionDownload(current, 'failed', {
          error: error?.message ?? String(error)
        }))
      }
    } finally {
      this.active.delete(id)
      this.pump()
    }
  }

  async pause(id) {
    const record = this.records.get(id)
    if (!record) return null
    if (record.status === 'queued') {
      return this.persist(transitionDownload(record, 'paused'))
    }
    if (record.status === 'downloading') {
      const updated = await this.persist(transitionDownload(record, 'paused'))
      this.active.get(id)?.abort()
      return updated
    }
    return record
  }

  async resume(id) {
    const record = this.records.get(id)
    if (!record || !['paused', 'failed'].includes(record.status)) {
      return record ?? null
    }
    const updated = await this.persist(transitionDownload(record, 'queued', { error: null }))
    this.pump()
    return updated
  }

  async cancel(id) {
    const record = this.records.get(id)
    if (!record || ['complete', 'cancelled'].includes(record.status)) {
      return record ?? null
    }
    const updated = await this.persist(transitionDownload(record, 'cancelled', { progress: 0 }))
    this.active.get(id)?.abort()
    this.partials.delete(id)
    return updated
  }

  /** Delete bytes + record, leaving a sync tombstone. */
  async remove(id) {
    const record = this.records.get(id)
    if (!record) return
    this.active.get(id)?.abort()
    if (record.storageKey) {
      await this.storage.deleteBlob(record.storageKey)
    }
    this.partials.delete(id)
    this.records.delete(id)
    await this.storage.deleteRecord(id)
    this.tombstones.push({ _id: id, deletedAt: Date.now() })
    this.emit()
    this.pump()
  }

  async clearCompleted() {
    for (const record of this.list()) {
      if (record.status === 'complete') {
        await this.remove(record._id)
      }
    }
  }

  /** Offline playback hook for music mode. */
  async getOfflinePlaybackUrl(videoId, kind = 'audio') {
    await this.ready
    const record = this.get(videoId, kind)
    if (!record || record.status !== 'complete' || record.remoteOnly) {
      return null
    }
    return this.storage.getPlaybackUrl(record)
  }

  isDownloaded(videoId, kind = 'audio') {
    const record = this.get(videoId, kind)
    return Boolean(record && record.status === 'complete' && !record.remoteOnly)
  }

  exportForSync() {
    return exportDownloadListForSync(this.list(), this.tombstones)
  }

  async importFromSync(payload) {
    await this.ready
    const { records, tombstones } = mergeDownloadLists(this.list(), this.tombstones, payload)
    const keepIds = new Set(records.map((record) => record._id))
    for (const record of this.list()) {
      if (!keepIds.has(record._id)) {
        if (record.storageKey) {
          await this.storage.deleteBlob(record.storageKey)
        }
        await this.storage.deleteRecord(record._id)
      }
    }
    this.records = new Map(records.map((record) => [record._id, record]))
    this.tombstones = tombstones
    for (const record of records) {
      await this.storage.putRecord(record)
    }
    this.emit()
    return this.list()
  }
}

/**
 * Build the `resolveUrl` callback the manager needs, reusing the same
 * stream resolution as playback. Downloads prefer the true audio-only
 * format; video downloads use the muxed legacy format (the only combined
 * format the app exposes).
 */
export function createDownloadUrlResolver({ getBackendOptions } = {}) {
  return async (record, kind) => {
    const { resolveTrackStream } = await import('./musicMode.js')
    const backendOptions = getBackendOptions ? getBackendOptions() : {}
    const { candidates } = await resolveTrackStream(record, {
      ...backendOptions,
      audioOnly: kind === 'audio'
    })
    const candidate = kind === 'audio'
      ? candidates.find((entry) => entry.audioOnly) ?? candidates[0]
      : candidates.find((entry) => !entry.audioOnly) ?? null
    if (!candidate) {
      throw new Error(kind === 'video'
        ? 'No combined audio+video format is available to download for this video.'
        : 'No downloadable audio format is available for this track.')
    }
    return {
      url: candidate.url,
      mimeType: candidate.mimeType,
      itag: candidate.itag,
      audioOnly: candidate.audioOnly,
      totalBytes: null
    }
  }
}

// Re-exported for callers that only import downloads.js.
export { selectFormat }
