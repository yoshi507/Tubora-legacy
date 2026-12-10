/**
 * Local channel notifications: poll the subscription feed on an interval
 * and notify about videos not seen before. No push server, no account —
 * everything stays on-device, which fits Tubora's privacy model.
 *
 * This module is platform-agnostic: the caller injects `fetchFeed`
 * (e.g. the existing subscription RSS/local-API fetch), a `notify`
 * function (web Notification API on desktop, Capacitor
 * LocalNotifications on Android — adapters below), and persistence for
 * the seen-video set. Timers are injectable for tests.
 *
 * Opt-in setting keys (coordinator: add to store/modules/settings.js
 * defaults + a Settings toggle; notifications must stay OFF by default
 * and only start after the user enables them and grants permission):
 *   channelNotificationsEnabled          boolean, default false
 *   channelNotificationIntervalMinutes   number,  default 30 (min 5)
 *   channelNotificationChannelIds        string[] | null, default null
 *                                        (null = all subscribed channels)
 *   channelNotificationsSeenVideoIds     string[], persisted seen set
 *                                        (state, not a user-facing setting)
 *
 * UI wiring: see docs/OVERHAUL.md "Channel notifications".
 */

export const CHANNEL_NOTIFICATION_SETTING_KEYS = Object.freeze({
  enabled: 'channelNotificationsEnabled',
  intervalMinutes: 'channelNotificationIntervalMinutes',
  channelIds: 'channelNotificationChannelIds',
  seenVideoIds: 'channelNotificationsSeenVideoIds'
})

export const CHANNEL_NOTIFICATION_DEFAULTS = Object.freeze({
  [CHANNEL_NOTIFICATION_SETTING_KEYS.enabled]: false,
  [CHANNEL_NOTIFICATION_SETTING_KEYS.intervalMinutes]: 30,
  [CHANNEL_NOTIFICATION_SETTING_KEYS.channelIds]: null,
  [CHANNEL_NOTIFICATION_SETTING_KEYS.seenVideoIds]: []
})

export const MIN_POLL_INTERVAL_MINUTES = 5
const DEFAULT_MAX_SEEN = 2000

/**
 * Clamp a user-configured interval to something that won't hammer
 * YouTube/Invidious or get the IP rate-limited.
 * @param {unknown} minutes
 * @returns {number} interval in milliseconds
 */
export function pollIntervalMs(minutes) {
  const value = typeof minutes === 'number' && Number.isFinite(minutes)
    ? minutes
    : CHANNEL_NOTIFICATION_DEFAULTS[CHANNEL_NOTIFICATION_SETTING_KEYS.intervalMinutes]
  return Math.max(MIN_POLL_INTERVAL_MINUTES, value) * 60 * 1000
}

/**
 * Bounded set of already-seen video IDs, oldest evicted first so the
 * persisted list can't grow forever.
 * @param {string[]} [initial]
 * @param {number} [maxSize]
 */
export function createSeenStore(initial = [], maxSize = DEFAULT_MAX_SEEN) {
  const seen = new Set(
    (Array.isArray(initial) ? initial : []).filter((id) => typeof id === 'string')
  )
  const trim = () => {
    while (seen.size > maxSize) {
      seen.delete(seen.values().next().value)
    }
  }
  trim()
  return {
    has: (videoId) => seen.has(videoId),
    add: (videoId) => { if (typeof videoId === 'string') { seen.add(videoId); trim() } },
    addMany: (videoIds) => {
      for (const videoId of videoIds ?? []) {
        if (typeof videoId === 'string') { seen.add(videoId) }
      }
      trim()
    },
    /** @returns {string[]} persist this under the seenVideoIds setting key */
    toArray: () => [...seen],
    get size() { return seen.size }
  }
}

function videoTimestamp(video) {
  const published = video?.published
  if (typeof published === 'number' && Number.isFinite(published)) {
    // Feed code uses ms in some paths and seconds in others.
    return published < 1e12 ? published * 1000 : published
  }
  const parsed = Date.parse(video?.publishedText ?? video?.publishedAt ?? '')
  return Number.isNaN(parsed) ? 0 : parsed
}

/**
 * Which feed videos are new? Filters out seen videos, duplicates within
 * the feed, live/upcoming placeholders, and (optionally) channels the
 * user didn't opt into or videos older than `sinceMs`.
 * Returned oldest-first so notifications arrive in publish order.
 * @param {object[]} feedVideos subscription-feed video objects
 *   ({ videoId, title, author, authorId, published, ... })
 * @param {{ has: (id: string) => boolean }} seen
 * @param {{ channelIds?: string[] | null, sinceMs?: number }} [options]
 * @returns {object[]}
 */
export function diffNewVideos(feedVideos, seen, options = {}) {
  const allowed = Array.isArray(options.channelIds)
    ? new Set(options.channelIds)
    : null
  const inFeed = new Set()
  return (Array.isArray(feedVideos) ? feedVideos : [])
    .filter((video) => {
      if (video === null || typeof video !== 'object') { return false }
      if (typeof video.videoId !== 'string' || video.videoId === '') { return false }
      if (video.liveNow === true || video.isUpcoming === true) { return false }
      if (allowed !== null && !allowed.has(video.authorId)) { return false }
      if (seen.has(video.videoId) || inFeed.has(video.videoId)) { return false }
      if (typeof options.sinceMs === 'number' &&
          videoTimestamp(video) > 0 && videoTimestamp(video) < options.sinceMs) {
        return false
      }
      inFeed.add(video.videoId)
      return true
    })
    .toSorted((a, b) => videoTimestamp(a) - videoTimestamp(b))
}

/**
 * Build the platform-neutral notification payload for one video.
 * @param {object} video
 * @returns {{ id: string, title: string, body: string, tag: string,
 *             data: { videoId: string, channelId: string, url: string } }}
 */
export function buildNotification(video) {
  const author = typeof video?.author === 'string' && video.author !== ''
    ? video.author
    : 'A channel you follow'
  return {
    id: video.videoId,
    title: `${author} uploaded a new video`,
    body: typeof video?.title === 'string' ? video.title : '',
    tag: `tubora-channel-${video.videoId}`,
    data: {
      videoId: video.videoId,
      channelId: typeof video?.authorId === 'string' ? video.authorId : '',
      url: `/watch/${video.videoId}`
    }
  }
}

/**
 * Stable 31-bit integer ID for Capacitor LocalNotifications, which
 * requires numeric IDs.
 * @param {string} videoId
 * @returns {number}
 */
export function notificationNumericId(videoId) {
  let hash = 0
  const text = String(videoId ?? '')
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0
  }
  return Math.abs(hash) % 2147483647 || 1
}

/**
 * Notify via the web Notification API (Electron/desktop + web build).
 * Resolves false instead of throwing when permission is missing/denied.
 * @param {object} notification from buildNotification
 * @param {Function} [NotificationCtor] injectable for tests
 * @returns {Promise<boolean>} whether a notification was shown
 */
export async function notifyViaWebNotification(notification, NotificationCtor) {
  const Ctor = NotificationCtor ??
    (typeof Notification !== 'undefined' ? Notification : null)
  if (Ctor === null) { return false }
  if (Ctor.permission === 'default' && typeof Ctor.requestPermission === 'function') {
    await Ctor.requestPermission()
  }
  if (Ctor.permission !== 'granted') { return false }
  // eslint-disable-next-line no-new -- showing the notification is the effect
  new Ctor(notification.title, {
    body: notification.body,
    tag: notification.tag,
    data: notification.data
  })
  return true
}

/**
 * Notify via Capacitor LocalNotifications (Android/iOS shell).
 * The plugin is injected so this helper has no hard Capacitor dependency;
 * pass `LocalNotifications` from '@capacitor/local-notifications' (needs
 * adding to mobile/package.json by the coordinator).
 * @param {object} notification from buildNotification
 * @param {object} localNotifications plugin with requestPermissions/schedule
 * @returns {Promise<boolean>}
 */
export async function notifyViaCapacitor(notification, localNotifications) {
  if (!localNotifications || typeof localNotifications.schedule !== 'function') {
    return false
  }
  if (typeof localNotifications.requestPermissions === 'function') {
    const permission = await localNotifications.requestPermissions()
    if (permission?.display !== 'granted') { return false }
  }
  await localNotifications.schedule({
    notifications: [{
      id: notificationNumericId(notification.id),
      title: notification.title,
      body: notification.body,
      extra: notification.data
    }]
  })
  return true
}

/**
 * Pick the right notifier for the platform: Capacitor plugin if provided,
 * otherwise the web Notification API.
 * @param {{ capacitorPlugin?: object, notificationCtor?: Function }} [options]
 * @returns {(notification: object) => Promise<boolean>}
 */
export function createNotifier(options = {}) {
  if (options.capacitorPlugin) {
    return (notification) => notifyViaCapacitor(notification, options.capacitorPlugin)
  }
  return (notification) => notifyViaWebNotification(notification, options.notificationCtor)
}

/**
 * Create the polling loop.
 *
 * First-poll behaviour: with `seedOnFirstPoll` (default true) and an empty
 * seen set, the first successful poll only records what's already in the
 * feed — enabling notifications must not fire one per existing video.
 *
 * @param {object} deps
 * @param {() => Promise<object[]>} deps.fetchFeed resolves to feed videos
 * @param {(notification: object) => Promise<boolean> | boolean} deps.notify
 * @param {ReturnType<typeof createSeenStore>} [deps.seen]
 * @param {number} [deps.intervalMinutes]
 * @param {string[] | null} [deps.channelIds] restrict to these channels
 * @param {() => boolean} [deps.isEnabled] checked before every poll
 * @param {(seenIds: string[]) => void} [deps.onSeenChanged] persist hook
 * @param {(error: unknown) => void} [deps.onError]
 * @param {boolean} [deps.seedOnFirstPoll]
 * @param {Function} [deps.setIntervalFn] injectable timers for tests
 * @param {Function} [deps.clearIntervalFn]
 * @returns {{ start: () => void, stop: () => void,
 *             pollNow: () => Promise<object[]>, isRunning: () => boolean,
 *             seen: object }}
 */
export function createChannelNotificationPoller(deps) {
  if (typeof deps?.fetchFeed !== 'function' || typeof deps?.notify !== 'function') {
    throw new TypeError('createChannelNotificationPoller: fetchFeed and notify are required')
  }
  const seen = deps.seen ?? createSeenStore()
  const setIntervalFn = deps.setIntervalFn ?? setInterval
  const clearIntervalFn = deps.clearIntervalFn ?? clearInterval
  const seedOnFirstPoll = deps.seedOnFirstPoll !== false
  let timer = null
  let polling = false
  let hasPolled = seen.size > 0

  async function pollNow() {
    if (polling) { return [] }
    if (typeof deps.isEnabled === 'function' && !deps.isEnabled()) { return [] }
    polling = true
    try {
      const feed = await deps.fetchFeed()
      const fresh = diffNewVideos(feed, seen, { channelIds: deps.channelIds ?? null })
      const shouldNotify = hasPolled || !seedOnFirstPoll
      const notified = []
      for (const video of fresh) {
        // Mark seen before notifying so a throwing notifier can't cause
        // the same video to re-notify on every poll.
        seen.add(video.videoId)
        if (shouldNotify) {
          await deps.notify(buildNotification(video))
          notified.push(video)
        }
      }
      hasPolled = true
      if (fresh.length > 0 && typeof deps.onSeenChanged === 'function') {
        deps.onSeenChanged(seen.toArray())
      }
      return notified
    } catch (error) {
      if (typeof deps.onError === 'function') { deps.onError(error) }
      return []
    } finally {
      polling = false
    }
  }

  return {
    seen,
    pollNow,
    isRunning: () => timer !== null,
    start() {
      if (timer !== null) { return }
      // Poll once soon after start, then on the interval. The interval
      // alone would leave a long silent gap after enabling the feature.
      pollNow()
      timer = setIntervalFn(() => { pollNow() }, pollIntervalMs(deps.intervalMinutes))
      // Don't keep a Node/Electron process alive just for polling.
      if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') {
        timer.unref()
      }
    },
    stop() {
      if (timer !== null) {
        clearIntervalFn(timer)
        timer = null
      }
    }
  }
}
