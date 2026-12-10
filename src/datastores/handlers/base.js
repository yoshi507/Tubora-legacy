import * as db from '../index'
import {
  SCHEMA_VERSION,
  SCHEMA_VERSION_SETTING_ID,
  WriteQueue,
  migrateCollections,
  partitionValidRecords
} from '../integrity.js'
import { createLibraryBackupHandlers } from '../backup.js'

// ---------------------------------------------------------------------------
// Integrity (workstream B): serial write queues per datastore so mutations
// from different views cannot interleave (e.g. overwrite = remove + insert
// racing an upsert), corrupt-record quarantine on reads instead of crashes,
// and a schema-version stamp with migration hooks (see ../integrity.js).
// ---------------------------------------------------------------------------

const writeQueues = {
  settings: new WriteQueue(),
  history: new WriteQueue(),
  profiles: new WriteQueue(),
  playlists: new WriteQueue(),
  searchHistory: new WriteQueue(),
  subscriptionCache: new WriteQueue()
}

/** Quarantined corrupt records, kept inspectable instead of crashing. */
const quarantineStore = new Map()

function recordQuarantine(collection, records) {
  const { valid, quarantined } = partitionValidRecords(collection, records)
  for (const entry of quarantined) {
    const key = `${collection}:${entry.record?._id ?? entry.record?.videoId ?? JSON.stringify(entry.record)?.slice(0, 80)}`
    if (!quarantineStore.has(key)) {
      quarantineStore.set(key, entry)
      console.warn(`[datastores] Quarantined corrupt ${collection} record:`, entry.reasons.join('; '), entry.record)
    }
  }
  return valid
}

function getQuarantinedRecords() {
  return [...quarantineStore.values()]
}

function clearQuarantinedRecords() {
  quarantineStore.clear()
}

class Settings {
  static async find() {
    const currentLocale = await db.settings.findOneAsync({ _id: 'currentLocale' })

    // In FreeTube 0.21.3 and earlier the locales 'en-GB', 'es-AR' and 'nb-NO' had underscores instead of a hyphens
    // This is a one time migration for users that are using one of those locales
    if (currentLocale?.value.includes('_')) {
      await this.upsert('currentLocale', currentLocale.value.replace('_', '-'))
    }

    // In FreeTube 0.22.0 and earlier the external player arguments were displayed in a text box,
    // with the user manually entering `;` to separate the different arguments.
    // This is a one time migration that converts the old string to a JSON array
    const externalPlayerCustomArgs = await db.settings.findOneAsync({ _id: 'externalPlayerCustomArgs' })

    if (externalPlayerCustomArgs && !externalPlayerCustomArgs.value.startsWith('[')) {
      let newValue = '[]'

      if (externalPlayerCustomArgs.value.length > 0) {
        newValue = JSON.stringify(externalPlayerCustomArgs.value.split(';'))
      }

      await this.upsert('externalPlayerCustomArgs', newValue)
    }

    // In FreeTube 0.23.0, the "Enable Theatre Mode by Default" setting was incoporated as an option
    // of the "Default Viewing Mode" setting. This is a one time migration to preserve users'
    // Theater Mode preference through this change.
    const defaultTheatreMode = await db.settings.findOneAsync({ _id: 'defaultTheatreMode' })

    if (defaultTheatreMode) {
      if (defaultTheatreMode.value) {
        await this.upsert('defaultViewingMode', 'theatre')
      }

      await writeQueues.settings.enqueue(() => db.settings.removeAsync({ _id: 'defaultTheatreMode' }))
    }

    const saveWatchedProgress = await db.settings.findOneAsync({ _id: 'saveWatchedProgress' })
    const watchedProgressSavingMode = await db.settings.findOneAsync({ _id: 'watchedProgressSavingMode' })
    if (saveWatchedProgress && !watchedProgressSavingMode) {
      if (!saveWatchedProgress.value) {
        await this.upsert('watchedProgressSavingMode', 'never')
      }

      await writeQueues.settings.enqueue(() => db.settings.removeAsync({ _id: 'saveWatchedProgress' }))
    }

    // In FreeTube 0.24.0, the "Screenshot Mode" setting only had two options that were represented as a toggle named "Ask path"
    // This is a one time migration to preserve users' Screenshot prompt preference through this change.
    const screenshotAskPath = await db.settings.findOneAsync({ _id: 'screenshotAskPath' })

    if (screenshotAskPath) {
      await this.upsert('screenshotMode', screenshotAskPath.value ? 'prompt_folder' : 'default_folder')
      await writeQueues.settings.enqueue(() => db.settings.removeAsync({ _id: 'screenshotAskPath' }))
    }

    const records = await db.settings.findAsync({ _id: { $nin: ['bounds', SCHEMA_VERSION_SETTING_ID] } })
    return recordQuarantine('settings', records)
  }

  static upsert(_id, value) {
    return writeQueues.settings.enqueue(() => db.settings.updateAsync({ _id }, { _id, value }, { upsert: true }))
  }

  // ******************** //
  // Unique Electron main process handlers
  static _findAppReadyRelatedSettings() {
    return db.settings.findAsync({
      _id: {
        $in: [
          'disableSmoothScrolling',
          'useProxy',
          'proxyProtocol',
          'proxyHostname',
          'proxyPort',
          'backendFallback',
          'backendPreference',
          'hideToTrayOnMinimize'
        ]
      }
    })
  }

  static _findOne(_id) {
    return db.settings.findOneAsync({ _id })
  }

  static _findSidenavSettings() {
    return {
      hideTrendingVideos: db.settings.findOneAsync({ _id: 'hideTrendingVideos' }),
      hidePopularVideos: db.settings.findOneAsync({ _id: 'hidePopularVideos' }),
      hidePlaylists: db.settings.findOneAsync({ _id: 'hidePlaylists' }),
    }
  }

  static _updateBounds(value) {
    return writeQueues.settings.enqueue(() => db.settings.updateAsync({ _id: 'bounds' }, { _id: 'bounds', value }, { upsert: true }))
  }
  // ******************** //
}

class History {
  static async find() {
    return recordQuarantine('history', await db.history.findAsync({}).sort({ timeWatched: -1 }))
  }

  static upsert(record) {
    return writeQueues.history.enqueue(() => db.history.updateAsync({ videoId: record.videoId }, record, { upsert: true }))
  }

  static overwrite(records) {
    // Remove + insert as one queued unit so no other write can interleave.
    return writeQueues.history.enqueue(async () => {
      await db.history.removeAsync({}, { multi: true })
      if (records.length > 0) {
        await db.history.insertAsync(records)
      }
    })
  }

  static updateWatchProgress(videoId, watchProgress) {
    return writeQueues.history.enqueue(() => db.history.updateAsync({ videoId }, { $set: { watchProgress } }, { upsert: true }))
  }

  static updateLastViewedPlaylist(videoId, lastViewedPlaylistId, lastViewedPlaylistType, lastViewedPlaylistItemId) {
    return writeQueues.history.enqueue(() => db.history.updateAsync({ videoId }, { $set: { lastViewedPlaylistId, lastViewedPlaylistType, lastViewedPlaylistItemId } }, { upsert: true }))
  }

  static unsetLastViewedPlaylistForVideos(videoIds, lastViewedPlaylistId) {
    return writeQueues.history.enqueue(() => db.history.updateAsync(
      {
        videoId: { $in: videoIds },
        lastViewedPlaylistId: lastViewedPlaylistId
      },
      { $unset: { lastViewedPlaylistId: '', lastViewedPlaylistType: '', lastViewedPlaylistItemId: '' } },
      { multi: true }
    ))
  }

  static unsetLastViewedPlaylists(lastViewedPlaylistIds) {
    return writeQueues.history.enqueue(() => db.history.updateAsync(
      {
        lastViewedPlaylistId: { $in: lastViewedPlaylistIds }
      },
      { $unset: { lastViewedPlaylistId: '', lastViewedPlaylistType: '', lastViewedPlaylistItemId: '' } },
      { multi: true }
    ))
  }

  static delete(videoId) {
    return writeQueues.history.enqueue(() => db.history.removeAsync({ videoId }))
  }

  static deleteAll() {
    return writeQueues.history.enqueue(() => db.history.removeAsync({}, { multi: true }))
  }
}

class Profiles {
  static create(profile) {
    return writeQueues.profiles.enqueue(() => db.profiles.insertAsync(profile))
  }

  static async find() {
    return recordQuarantine('profiles', await db.profiles.findAsync({}))
  }

  static upsert(profile) {
    return writeQueues.profiles.enqueue(() => db.profiles.updateAsync({ _id: profile._id }, profile, { upsert: true }))
  }

  static addChannelToProfiles(channel, profileIds) {
    if (profileIds.length === 1) {
      return writeQueues.profiles.enqueue(() => db.profiles.updateAsync(
        { _id: profileIds[0] },
        { $push: { subscriptions: channel } }
      ))
    } else {
      return writeQueues.profiles.enqueue(() => db.profiles.updateAsync(
        { _id: { $in: profileIds } },
        { $push: { subscriptions: channel } },
        { multi: true }
      ))
    }
  }

  static removeChannelFromProfiles(channelId, profileIds) {
    if (profileIds.length === 1) {
      return writeQueues.profiles.enqueue(() => db.profiles.updateAsync(
        { _id: profileIds[0] },
        { $pull: { subscriptions: { id: channelId } } }
      ))
    } else {
      return writeQueues.profiles.enqueue(() => db.profiles.updateAsync(
        { _id: { $in: profileIds } },
        { $pull: { subscriptions: { id: channelId } } },
        { multi: true }
      ))
    }
  }

  static delete(id) {
    return writeQueues.profiles.enqueue(() => db.profiles.removeAsync({ _id: id }))
  }
}

class Playlists {
  static create(playlists) {
    return writeQueues.playlists.enqueue(() => db.playlists.insertAsync(playlists))
  }

  static async find() {
    return recordQuarantine('playlists', await db.playlists.findAsync({}))
  }

  static upsert(playlist) {
    return writeQueues.playlists.enqueue(() => db.playlists.updateAsync({ _id: playlist._id }, { $set: playlist }, { upsert: true }))
  }

  static upsertVideoByPlaylistId(_id, lastUpdatedAt, videoData) {
    return writeQueues.playlists.enqueue(() => db.playlists.updateAsync(
      { _id },
      {
        $push: { videos: videoData },
        $set: { lastUpdatedAt }
      },
      { upsert: true }
    ))
  }

  static upsertVideosByPlaylistId(_id, lastUpdatedAt, videos) {
    return writeQueues.playlists.enqueue(() => db.playlists.updateAsync(
      { _id },
      {
        $push: { videos: { $each: videos } },
        $set: { lastUpdatedAt }
      },
      { upsert: true }
    ))
  }

  static delete(_id) {
    return writeQueues.playlists.enqueue(() => db.playlists.removeAsync({ _id, protected: { $ne: true } }))
  }

  static deleteVideoIdByPlaylistId(_id, lastUpdatedAt, videoId, playlistItemId) {
    if (playlistItemId != null) {
      return writeQueues.playlists.enqueue(() => db.playlists.updateAsync(
        { _id },
        {
          $pull: { videos: { playlistItemId } },
          $set: { lastUpdatedAt }
        },
        { upsert: true }
      ))
    } else if (videoId != null) {
      return writeQueues.playlists.enqueue(() => db.playlists.updateAsync(
        { _id },
        {
          $pull: { videos: { videoId } },
          $set: { lastUpdatedAt }
        },
        { upsert: true }
      ))
    } else {
      throw new Error(`Both videoId & playlistItemId are absent, _id: ${_id}`)
    }
  }

  static deleteVideoIdsByPlaylistId(_id, lastUpdatedAt, playlistItemIds) {
    return writeQueues.playlists.enqueue(() => db.playlists.updateAsync(
      { _id },
      {
        $pull: { videos: { playlistItemId: { $in: playlistItemIds } } },
        $set: { lastUpdatedAt }
      },
      { upsert: true }
    ))
  }

  static deleteAllVideosByPlaylistId(_id) {
    return writeQueues.playlists.enqueue(() => db.playlists.updateAsync(
      { _id },
      { $set: { videos: [] } },
      { upsert: true }
    ))
  }

  static deleteMultiple(ids) {
    return writeQueues.playlists.enqueue(() => db.playlists.removeAsync({ _id: { $in: ids }, protected: { $ne: true } }))
  }

  static deleteAll() {
    return writeQueues.playlists.enqueue(() => db.playlists.removeAsync({}, { multi: true }))
  }
}

class SearchHistory {
  static async find() {
    return recordQuarantine('searchHistory', await db.searchHistory.findAsync({}).sort({ lastUpdatedAt: -1 }))
  }

  static upsert(searchHistoryEntry) {
    return writeQueues.searchHistory.enqueue(() => db.searchHistory.updateAsync({ _id: searchHistoryEntry._id }, searchHistoryEntry, { upsert: true }))
  }

  static overwrite(records) {
    return writeQueues.searchHistory.enqueue(async () => {
      await db.searchHistory.removeAsync({}, { multi: true })
      if (records.length > 0) {
        await db.searchHistory.insertAsync(records)
      }
    })
  }

  static delete(_id) {
    return writeQueues.searchHistory.enqueue(() => db.searchHistory.removeAsync({ _id: _id }))
  }

  static deleteAll() {
    return writeQueues.searchHistory.enqueue(() => db.searchHistory.removeAsync({}, { multi: true }))
  }
}

class SubscriptionCache {
  static async find() {
    return recordQuarantine('subscriptionCache', await db.subscriptionCache.findAsync({}))
  }

  static updateVideosByChannelId(channelId, entries, timestamp) {
    return writeQueues.subscriptionCache.enqueue(() => db.subscriptionCache.updateAsync(
      { _id: channelId },
      { $set: { videos: entries, videosTimestamp: timestamp } },
      { upsert: true }
    ))
  }

  static updateLiveStreamsByChannelId(channelId, entries, timestamp) {
    return writeQueues.subscriptionCache.enqueue(() => db.subscriptionCache.updateAsync(
      { _id: channelId },
      { $set: { liveStreams: entries, liveStreamsTimestamp: timestamp } },
      { upsert: true }
    ))
  }

  static updateShortsByChannelId(channelId, entries, timestamp) {
    return writeQueues.subscriptionCache.enqueue(() => db.subscriptionCache.updateAsync(
      { _id: channelId },
      { $set: { shorts: entries, shortsTimestamp: timestamp } },
      { upsert: true }
    ))
  }

  static updateShortsWithChannelPageShortsByChannelId(channelId, entries) {
    // Read-modify-write as one queued unit.
    return writeQueues.subscriptionCache.enqueue(() => this._updateShortsWithChannelPageShortsByChannelId(channelId, entries))
  }

  static async _updateShortsWithChannelPageShortsByChannelId(channelId, entries) {
    const doc = await db.subscriptionCache.findOneAsync({ _id: channelId }, { shorts: 1 })

    if (!Array.isArray(doc?.shorts)) {
      return
    }

    let hasUpdates = false

    doc.shorts.forEach(cachedVideo => {
      const channelVideo = entries.find(short => cachedVideo.videoId === short.videoId)
      if (!channelVideo) { return }

      hasUpdates = true

      // authorId probably never changes, so we don't need to update that
      cachedVideo.title = channelVideo.title
      cachedVideo.author = channelVideo.author

      // as the channel shorts page only has compact view counts for numbers above 1000 e.g. 12k
      // and the RSS feeds include an exact value, we only want to overwrite it when the number is larger than the cached value
      // 12345 vs 12000 => 12345
      // 12345 vs 15000 => 15000
      if (channelVideo.viewCount > cachedVideo.viewCount) {
        cachedVideo.viewCount = channelVideo.viewCount
      }
    })

    if (hasUpdates) {
      await db.subscriptionCache.updateAsync(
        { _id: channelId },
        { $set: { shorts: doc.shorts } }
      )
    }
  }

  static updateCommunityPostsByChannelId(channelId, entries, timestamp) {
    return writeQueues.subscriptionCache.enqueue(() => db.subscriptionCache.updateAsync(
      { _id: channelId },
      { $set: { communityPosts: entries, communityPostsTimestamp: timestamp } },
      { upsert: true }
    ))
  }

  static deleteMultipleChannels(channelIds) {
    return writeQueues.subscriptionCache.enqueue(() => db.subscriptionCache.removeAsync({ _id: { $in: channelIds } }, { multi: true }))
  }

  static deleteAll() {
    return writeQueues.subscriptionCache.enqueue(() => db.subscriptionCache.removeAsync({}, { multi: true }))
  }
}

async function loadDatastores() {
  const results = await Promise.allSettled([
    db.settings.loadDatabaseAsync(),
    db.history.loadDatabaseAsync(),
    db.profiles.loadDatabaseAsync(),
    db.playlists.loadDatabaseAsync(),
    db.searchHistory.loadDatabaseAsync(),
    db.subscriptionCache.loadDatabaseAsync(),
  ])

  // Schema stamp/migrations must never block startup.
  try {
    await ensureSchemaVersion()
  } catch (error) {
    console.error('[datastores] Schema version check failed', error)
  }

  return results
}

/**
 * Read the schema stamp, run any pending migrations (integrity.js) and
 * stamp the current version. A missing stamp means pre-versioning data
 * (v0). Migration write-back only happens when a migration actually
 * returns new collections; the v0 -> v1 migration is stamp-only.
 */
async function ensureSchemaVersion() {
  const stamp = await db.settings.findOneAsync({ _id: SCHEMA_VERSION_SETTING_ID })
  const fromVersion = Number.isInteger(stamp?.value) ? stamp.value : 0
  if (fromVersion >= SCHEMA_VERSION) {
    return { fromVersion, toVersion: fromVersion, migrated: false }
  }

  const collections = {
    settings: await db.settings.findAsync({ _id: { $nin: ['bounds', SCHEMA_VERSION_SETTING_ID] } }),
    profiles: await db.profiles.findAsync({}),
    playlists: await db.playlists.findAsync({}),
    history: await db.history.findAsync({}),
    searchHistory: await db.searchHistory.findAsync({}),
    subscriptionCache: await db.subscriptionCache.findAsync({})
  }

  const result = migrateCollections(collections, fromVersion)

  if (result.collections !== collections) {
    const stores = {
      settings: db.settings,
      profiles: db.profiles,
      playlists: db.playlists,
      history: db.history,
      searchHistory: db.searchHistory,
      subscriptionCache: db.subscriptionCache
    }
    for (const [collection, records] of Object.entries(result.collections)) {
      if (!Array.isArray(records) || records === collections[collection]) continue
      await writeQueues[collection].enqueue(async () => {
        if (collection === 'settings') {
          // Preserve window bounds + the stamp itself.
          await db.settings.removeAsync({ _id: { $nin: ['bounds', SCHEMA_VERSION_SETTING_ID] } }, { multi: true })
        } else {
          await stores[collection].removeAsync({}, { multi: true })
        }
        if (records.length > 0) {
          await stores[collection].insertAsync(records)
        }
      })
    }
  }

  await Settings.upsert(SCHEMA_VERSION_SETTING_ID, result.toVersion)
  return result
}

function compactAllDatastores() {
  return Promise.allSettled([
    db.settings.compactDatafileAsync(),
    db.history.compactDatafileAsync(),
    db.profiles.compactDatafileAsync(),
    db.playlists.compactDatafileAsync(),
    db.searchHistory.compactDatafileAsync(),
    db.subscriptionCache.compactDatafileAsync(),
  ])
}

const libraryBackup = createLibraryBackupHandlers({
  settings: Settings,
  history: History,
  profiles: Profiles,
  playlists: Playlists,
  searchHistory: SearchHistory,
  subscriptionCache: SubscriptionCache
})

export {
  Settings as settings,
  History as history,
  Profiles as profiles,
  Playlists as playlists,
  SearchHistory as searchHistory,
  SubscriptionCache as subscriptionCache,

  loadDatastores,
  compactAllDatastores,
  ensureSchemaVersion,
  getQuarantinedRecords,
  clearQuarantinedRecords,
  writeQueues,
  libraryBackup,
}
