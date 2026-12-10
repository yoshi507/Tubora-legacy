/**
 * Sync log + pre-sync backup ("undo") for Tubora device sync.
 *
 * Every completed or failed merge appends one entry so the user can see
 * what a sync actually did. Before an incoming snapshot is applied, the
 * current local library is stashed as a single rolling backup; the sync
 * log UI offers "Undo last sync", which restores that backup.
 *
 * Storage: localStorage today (same place the existing tombstone journal
 * lives). localStorage is small (~5 MB) and synchronous, so the backup is
 * size-capped and only the most recent one is kept. Coordinator note: if
 * a settings/datastore key is added for sync state, this module accepts
 * any `{ getItem, setItem, removeItem }` storage, so it can be pointed at
 * a datastore-backed adapter without changing callers. A large library
 * that exceeds the cap simply gets no undo backup — the log entry records
 * `backupSaved: false` so the UI can say so honestly instead of offering
 * an undo that does not exist.
 */

export const SYNC_LOG_STORAGE_KEY = 'tubora-device-sync-log-v1'
export const SYNC_BACKUP_STORAGE_KEY = 'tubora-device-sync-backup-v1'
export const MAX_SYNC_LOG_ENTRIES = 200
export const MAX_SYNC_BACKUP_BYTES = 2 * 1024 * 1024

function defaultStorage() {
  try {
    return globalThis.localStorage || null
  } catch {
    return null
  }
}

function readJson(storage, key, fallback) {
  try {
    const raw = storage?.getItem(key)
    if (!raw) return fallback
    const value = JSON.parse(raw)
    return value ?? fallback
  } catch {
    return fallback
  }
}

function writeJson(storage, key, value) {
  try {
    storage?.setItem(key, JSON.stringify(value))
    return true
  } catch {
    // Quota exceeded / storage unavailable: sync itself must not fail
    // because its log could not be written.
    return false
  }
}

/**
 * @typedef {object} SyncLogEntry
 * @property {string} id
 * @property {number} at epoch ms
 * @property {string} [peerDeviceId]
 * @property {string} [peerName]
 * @property {'sent'|'received'|'manual'|'auto'} direction
 * @property {string[]} categories categories that were enabled for the sync
 * @property {Record<string, number>} counts records applied per collection
 * @property {'ok'|'error'} result
 * @property {string} [error]
 * @property {boolean} backupSaved whether an undo backup exists for this entry
 */

export function loadSyncLog(storage = defaultStorage()) {
  const entries = readJson(storage, SYNC_LOG_STORAGE_KEY, [])
  return Array.isArray(entries)
    ? entries.filter(entry => entry && typeof entry === 'object' && Number.isFinite(entry.at))
    : []
}

/**
 * Append one entry (newest last), capped at MAX_SYNC_LOG_ENTRIES.
 * Returns the stored entry, or null if storage is unavailable.
 */
export function appendSyncLogEntry(entry, storage = defaultStorage()) {
  const stored = {
    id: entry.id || `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    at: Number.isFinite(entry.at) ? entry.at : Date.now(),
    peerDeviceId: entry.peerDeviceId || undefined,
    peerName: entry.peerName || undefined,
    direction: entry.direction || 'received',
    categories: Array.isArray(entry.categories) ? [...entry.categories] : [],
    counts: entry.counts && typeof entry.counts === 'object' ? { ...entry.counts } : {},
    result: entry.result === 'error' ? 'error' : 'ok',
    error: entry.error ? String(entry.error).slice(0, 500) : undefined,
    backupSaved: Boolean(entry.backupSaved)
  }
  const entries = [...loadSyncLog(storage), stored].slice(-MAX_SYNC_LOG_ENTRIES)
  return writeJson(storage, SYNC_LOG_STORAGE_KEY, entries) ? stored : null
}

export function clearSyncLog(storage = defaultStorage()) {
  try {
    storage?.removeItem(SYNC_LOG_STORAGE_KEY)
  } catch { /* storage unavailable */ }
}

/**
 * Stash the pre-sync local snapshot for undo. Only the latest backup is
 * kept. Returns true when saved; false when the snapshot is too large
 * for localStorage or storage is unavailable.
 */
export function savePreSyncBackup(snapshot, meta = {}, storage = defaultStorage()) {
  const backup = {
    savedAt: Date.now(),
    peerDeviceId: meta.peerDeviceId || undefined,
    peerName: meta.peerName || undefined,
    snapshot
  }
  let serialized
  try {
    serialized = JSON.stringify(backup)
  } catch {
    return false
  }
  if (serialized.length > MAX_SYNC_BACKUP_BYTES) return false
  try {
    storage?.setItem(SYNC_BACKUP_STORAGE_KEY, serialized)
    return Boolean(storage)
  } catch {
    return false
  }
}

export function loadPreSyncBackup(storage = defaultStorage()) {
  const backup = readJson(storage, SYNC_BACKUP_STORAGE_KEY, null)
  if (!backup || typeof backup !== 'object' || !backup.snapshot ||
      typeof backup.snapshot !== 'object') {
    return null
  }
  return backup
}

export function clearPreSyncBackup(storage = defaultStorage()) {
  try {
    storage?.removeItem(SYNC_BACKUP_STORAGE_KEY)
  } catch { /* storage unavailable */ }
}

/** Human-readable one-liner for a log entry, used by the sync log UI. */
export function describeSyncLogEntry(entry) {
  const when = new Date(entry.at).toLocaleString()
  const peer = entry.peerName || entry.peerDeviceId || 'paired device'
  if (entry.result === 'error') {
    return `${when} — sync with ${peer} failed: ${entry.error || 'unknown error'}`
  }
  const counts = Object.entries(entry.counts || {})
    .filter(([, count]) => count > 0)
    .map(([collection, count]) => `${count} ${collection}`)
    .join(', ')
  return `${when} — ${entry.direction} sync with ${peer}` +
    (counts ? ` (${counts})` : ' (no changes)') +
    (entry.backupSaved ? ' · undo available' : '')
}
