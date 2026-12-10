/**
 * Library backup/restore orchestration (workstream B).
 *
 * Works against the handler interface shared by handlers/base.js (web +
 * Electron main) and handlers/electron.js (renderer via IPC), so export /
 * import behave identically everywhere without new IPC actions:
 *   settings.find/upsert, profiles.find/upsert/delete,
 *   playlists.find/upsert/deleteAll, history.find/overwrite,
 *   searchHistory.find/overwrite, subscriptionCache.find/deleteAll.
 *
 * Pure merge/quarantine logic lives in integrity.js.
 */

import {
  createLibraryBackup,
  mergeLibraryBackup,
  parseLibraryBackup
} from './integrity.js'

/**
 * @param {object} handlers {settings, profiles, playlists, history, searchHistory, subscriptionCache}
 * @param {{appVersion?: string, includeSubscriptionCache?: boolean}} [options]
 * @returns {Promise<object>} backup object (JSON-serialisable)
 */
export async function exportLibraryBackup(handlers, { appVersion = undefined, includeSubscriptionCache = false } = {}) {
  const [settings, profiles, playlists, history, searchHistory, subscriptionCache] = await Promise.all([
    handlers.settings.find(),
    handlers.profiles.find(),
    handlers.playlists.find(),
    handlers.history.find(),
    handlers.searchHistory.find(),
    includeSubscriptionCache ? handlers.subscriptionCache.find() : Promise.resolve([])
  ])

  return createLibraryBackup(
    { settings, profiles, playlists, history, searchHistory, subscriptionCache },
    { appVersion, includeSubscriptionCache }
  )
}

/**
 * @param {object} handlers
 * @param {{appVersion?: string, includeSubscriptionCache?: boolean}} [options]
 * @returns {Promise<string>} pretty-printed backup JSON, ready to save
 */
export async function exportLibraryBackupJSON(handlers, options) {
  return JSON.stringify(await exportLibraryBackup(handlers, options), null, 2)
}

/**
 * Import a backup. `merge` (default) unions subscriptions/playlist videos
 * and keeps the newer record elsewhere, so restoring can never silently
 * unsubscribe or drop videos. `replace` makes the library match the backup
 * (settings are upserted either way: there is no settings-delete handler,
 * so settings absent from the backup keep their current values).
 *
 * @param {object} handlers
 * @param {string|object} input backup JSON string or parsed object
 * @param {{mode?: 'merge'|'replace', includeSubscriptionCache?: boolean}} [options]
 * @returns {Promise<{mode: string, counts: Record<string, number>, quarantined: object[]}>}
 */
export async function importLibraryBackup(handlers, input, { mode = 'merge', includeSubscriptionCache = false } = {}) {
  const { backup, quarantined: parseQuarantined } = parseLibraryBackup(input)

  const [settings, profiles, playlists, history, searchHistory, subscriptionCache] = await Promise.all([
    handlers.settings.find(),
    handlers.profiles.find(),
    handlers.playlists.find(),
    handlers.history.find(),
    handlers.searchHistory.find(),
    handlers.subscriptionCache.find()
  ])

  const merged = mergeLibraryBackup(
    { settings, profiles, playlists, history, searchHistory, subscriptionCache },
    backup.collections,
    { mode, includeSubscriptionCache }
  )
  const { collections } = merged

  // Settings: upsert (no delete handler exists; bounds/schema records are
  // already excluded by integrity.js).
  for (const setting of collections.settings) {
    await handlers.settings.upsert(setting._id, setting.value)
  }

  if (mode === 'replace') {
    const incomingProfileIds = new Set(collections.profiles.map(profile => profile._id))
    for (const profile of profiles) {
      if (!incomingProfileIds.has(profile._id)) {
        await handlers.profiles.delete(profile._id)
      }
    }
    await handlers.playlists.deleteAll()
  }
  for (const profile of collections.profiles) {
    await handlers.profiles.upsert(profile)
  }
  for (const playlist of collections.playlists) {
    await handlers.playlists.upsert(playlist)
  }

  await handlers.history.overwrite(collections.history)
  await handlers.searchHistory.overwrite(collections.searchHistory)

  if (includeSubscriptionCache) {
    await handlers.subscriptionCache.deleteAll()
    for (const entry of collections.subscriptionCache) {
      if (Array.isArray(entry.videos)) {
        await handlers.subscriptionCache.updateVideosByChannelId(entry._id, entry.videos, entry.videosTimestamp ?? Date.now())
      }
      if (Array.isArray(entry.liveStreams)) {
        await handlers.subscriptionCache.updateLiveStreamsByChannelId(entry._id, entry.liveStreams, entry.liveStreamsTimestamp ?? Date.now())
      }
      if (Array.isArray(entry.shorts)) {
        await handlers.subscriptionCache.updateShortsByChannelId(entry._id, entry.shorts, entry.shortsTimestamp ?? Date.now())
      }
      if (Array.isArray(entry.communityPosts)) {
        await handlers.subscriptionCache.updateCommunityPostsByChannelId(entry._id, entry.communityPosts, entry.communityPostsTimestamp ?? Date.now())
      }
    }
  }

  return {
    mode,
    counts: Object.fromEntries(
      Object.entries(collections).map(([collection, records]) => [collection, records.length])
    ),
    quarantined: [...parseQuarantined, ...merged.quarantined]
  }
}

/**
 * Bind export/import to a concrete handler set.
 * @param {object} handlers
 */
export function createLibraryBackupHandlers(handlers) {
  return {
    exportBackup: (options) => exportLibraryBackup(handlers, options),
    exportBackupJSON: (options) => exportLibraryBackupJSON(handlers, options),
    importBackup: (input, options) => importLibraryBackup(handlers, input, options)
  }
}
