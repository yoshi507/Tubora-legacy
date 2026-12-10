/**
 * Continue-watching and watch-later queue logic.
 *
 * Pure functions over the existing history-record shape
 * ({ videoId, title, author, authorId, lengthSeconds, watchProgress,
 *    timeWatched, ... }) and playlist-video shape
 * ({ videoId, title, author, authorId, lengthSeconds, timeAdded, ... }).
 * No store/DOM access: views feed in `getHistoryCacheSorted` / playlist
 * videos and render what comes back; playback code feeds position updates
 * into `upsertWatchPosition` and persists the result via the history store.
 *
 * UI wiring (coordinator): see docs/OVERHAUL.md "Continue watching".
 */

export const CONTINUE_WATCHING_DEFAULTS = Object.freeze({
  // Below this many seconds watched, a video hasn't really been started.
  minProgressSeconds: 10,
  // At/above this fraction watched (or this many seconds from the end),
  // a video counts as finished and leaves the row.
  completedFraction: 0.95,
  completedRemainingSeconds: 30,
  // Rewind slightly on resume so the viewer regains context.
  resumeRewindSeconds: 5,
  limit: 20
})

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * Fraction watched in [0, 1], or null when the duration is unknown
 * (live streams, Takeout-imported history).
 * @param {object} entry history record
 * @returns {number | null}
 */
export function progressFraction(entry) {
  const length = finiteOr(entry?.lengthSeconds, 0)
  if (length <= 0) { return null }
  const progress = Math.min(Math.max(finiteOr(entry?.watchProgress, 0), 0), length)
  return progress / length
}

/**
 * Seconds left to watch, or null when the duration is unknown.
 * @param {object} entry
 * @returns {number | null}
 */
export function remainingSeconds(entry) {
  const length = finiteOr(entry?.lengthSeconds, 0)
  if (length <= 0) { return null }
  return Math.max(0, length - finiteOr(entry?.watchProgress, 0))
}

/**
 * Has the viewer effectively finished this video?
 * Unknown-duration entries are never "completed" by position alone.
 * @param {object} entry
 * @param {object} [options] overrides for CONTINUE_WATCHING_DEFAULTS
 * @returns {boolean}
 */
export function isCompleted(entry, options = {}) {
  const completedFraction = options.completedFraction ?? CONTINUE_WATCHING_DEFAULTS.completedFraction
  const completedRemaining = options.completedRemainingSeconds ?? CONTINUE_WATCHING_DEFAULTS.completedRemainingSeconds
  const fraction = progressFraction(entry)
  if (fraction === null) { return false }
  if (fraction >= completedFraction) { return true }
  // "30 seconds from the end" only counts for videos long enough that
  // 30s isn't most of the video.
  const length = finiteOr(entry.lengthSeconds, 0)
  return length > completedRemaining * 4 && remainingSeconds(entry) <= completedRemaining
}

/**
 * Has the viewer started (but not finished) this video?
 * @param {object} entry
 * @param {object} [options]
 * @returns {boolean}
 */
export function isInProgress(entry, options = {}) {
  const minProgress = options.minProgressSeconds ?? CONTINUE_WATCHING_DEFAULTS.minProgressSeconds
  if (entry === null || typeof entry !== 'object') { return false }
  if (entry.isLive === true) { return false }
  if (finiteOr(entry.watchProgress, 0) < minProgress) { return false }
  return !isCompleted(entry, options)
}

/**
 * Where playback should resume, in seconds. 0 means "start from the
 * beginning" (not started, or already finished).
 * @param {object} entry
 * @param {object} [options] `resumeRewindSeconds` overrides the rewind
 * @returns {number}
 */
export function getResumePosition(entry, options = {}) {
  if (!isInProgress(entry, options)) { return 0 }
  const rewind = options.resumeRewindSeconds ?? CONTINUE_WATCHING_DEFAULTS.resumeRewindSeconds
  return Math.max(0, finiteOr(entry.watchProgress, 0) - Math.max(0, rewind))
}

/**
 * Build the continue-watching row: in-progress videos, most recently
 * watched first, deduped by video, annotated for rendering. Input records
 * are not mutated; each result is a shallow copy plus
 * { resumePosition, progressFraction, remainingSeconds }.
 * @param {object[]} history history records in any order
 * @param {object} [options] CONTINUE_WATCHING_DEFAULTS overrides plus
 *   `maxAgeDays` (drop entries not watched within this many days) and
 *   `now` (ms epoch, injectable for tests)
 * @returns {object[]}
 */
export function buildContinueWatching(history, options = {}) {
  const limit = options.limit ?? CONTINUE_WATCHING_DEFAULTS.limit
  const now = options.now ?? Date.now()
  const maxAgeMs = typeof options.maxAgeDays === 'number'
    ? options.maxAgeDays * 24 * 60 * 60 * 1000
    : null
  const seen = new Set()
  return (Array.isArray(history) ? history : [])
    .filter((entry) => entry !== null && typeof entry === 'object' &&
      typeof entry.videoId === 'string')
    .toSorted((a, b) => finiteOr(b.timeWatched, 0) - finiteOr(a.timeWatched, 0))
    .filter((entry) => {
      if (seen.has(entry.videoId)) { return false }
      seen.add(entry.videoId)
      if (maxAgeMs !== null && now - finiteOr(entry.timeWatched, 0) > maxAgeMs) {
        return false
      }
      return isInProgress(entry, options)
    })
    .slice(0, Math.max(0, limit))
    .map((entry) => ({
      ...entry,
      resumePosition: getResumePosition(entry, options),
      progressFraction: progressFraction(entry),
      remainingSeconds: remainingSeconds(entry)
    }))
}

/**
 * Record a playback position into a history list, returning a new list
 * sorted most-recent-first. Existing metadata is kept; fields present on
 * `update` (title, author, lengthSeconds, ...) overwrite it. A position at
 * or past the end is clamped to the duration, which makes the entry
 * completed and drops it from continue-watching.
 * @param {object[]} history
 * @param {object} update must include videoId and watchProgress
 * @param {number} [now] ms epoch for timeWatched if update omits it
 * @returns {object[]}
 */
export function upsertWatchPosition(history, update, now = Date.now()) {
  if (update === null || typeof update !== 'object' ||
      typeof update.videoId !== 'string') {
    throw new TypeError('upsertWatchPosition: update.videoId is required')
  }
  const list = Array.isArray(history) ? history : []
  const existing = list.find((entry) => entry?.videoId === update.videoId)
  const length = finiteOr(update.lengthSeconds ?? existing?.lengthSeconds, 0)
  let watchProgress = Math.max(0, finiteOr(update.watchProgress, 0))
  if (length > 0) { watchProgress = Math.min(watchProgress, length) }
  const merged = {
    ...existing,
    ...update,
    watchProgress,
    timeWatched: finiteOr(update.timeWatched, now)
  }
  return [merged, ...list.filter((entry) => entry?.videoId !== update.videoId)]
    .toSorted((a, b) => finiteOr(b.timeWatched, 0) - finiteOr(a.timeWatched, 0))
}

/**
 * Mark a video fully watched (position = duration, or 1 when the duration
 * is unknown, matching Takeout-import convention) so it leaves the row.
 * @param {object[]} history
 * @param {string} videoId
 * @param {number} [now]
 * @returns {object[]} new history list; unchanged copy if not found
 */
export function markWatched(history, videoId, now = Date.now()) {
  const list = Array.isArray(history) ? history : []
  const existing = list.find((entry) => entry?.videoId === videoId)
  if (existing === undefined) { return [...list] }
  const length = finiteOr(existing.lengthSeconds, 0)
  return upsertWatchPosition(list, {
    videoId,
    watchProgress: length > 0 ? length : 1
  }, now)
}

/**
 * Forget the saved position for a video (it stays in history).
 * @param {object[]} history
 * @param {string} videoId
 * @returns {object[]} new history list
 */
export function clearWatchProgress(history, videoId) {
  return (Array.isArray(history) ? history : []).map((entry) =>
    entry?.videoId === videoId ? { ...entry, watchProgress: 0 } : entry
  )
}

// ---------------------------------------------------------------------------
// Watch-later queue
//
// A queue is an ordered array of playlist-video-shaped items. It can back
// the built-in "Watch Later" playlist (persist the returned array as that
// playlist's videos) or a transient up-next queue. All operations are pure
// and return new arrays; duplicates by videoId are not allowed in a queue.
// ---------------------------------------------------------------------------

function normaliseQueueItem(video, now) {
  if (video === null || typeof video !== 'object' ||
      typeof video.videoId !== 'string' || video.videoId === '') {
    throw new TypeError('queue item requires a videoId')
  }
  return {
    videoId: video.videoId,
    title: typeof video.title === 'string' ? video.title : '',
    author: typeof video.author === 'string' ? video.author : '',
    authorId: typeof video.authorId === 'string' ? video.authorId : '',
    lengthSeconds: typeof video.lengthSeconds === 'number' ? video.lengthSeconds : null,
    timeAdded: finiteOr(video.timeAdded, now),
    ...(typeof video.playlistItemId === 'string'
      ? { playlistItemId: video.playlistItemId }
      : {})
  }
}

/**
 * Create a queue from playlist videos (or any video-shaped items),
 * deduped by videoId, order preserved.
 * @param {object[]} [videos]
 * @param {number} [now]
 * @returns {object[]}
 */
export function createQueue(videos = [], now = Date.now()) {
  const seen = new Set()
  const queue = []
  for (const video of Array.isArray(videos) ? videos : []) {
    const item = normaliseQueueItem(video, now)
    if (seen.has(item.videoId)) { continue }
    seen.add(item.videoId)
    queue.push(item)
  }
  return queue
}

/** @param {object} playlist @returns {object[]} queue from a playlist record */
export function queueFromPlaylist(playlist, now = Date.now()) {
  return createQueue(playlist?.videos ?? [], now)
}

/**
 * Add a video to the queue. `position: 'next'` puts it right after
 * `afterVideoId` (or at the front when omitted) — the "Play next" action;
 * default appends ("Watch later"). Adding an already-queued video moves
 * it instead of duplicating it.
 * @param {object[]} queue
 * @param {object} video
 * @param {{ position?: 'end' | 'next', afterVideoId?: string, now?: number }} [options]
 * @returns {object[]} new queue
 */
export function addToQueue(queue, video, options = {}) {
  const now = options.now ?? Date.now()
  const item = normaliseQueueItem(video, now)
  const rest = (Array.isArray(queue) ? queue : [])
    .filter((queued) => queued.videoId !== item.videoId)
  if (options.position !== 'next') { return [...rest, item] }
  const afterIndex = options.afterVideoId === undefined
    ? -1
    : rest.findIndex((queued) => queued.videoId === options.afterVideoId)
  const insertAt = afterIndex + 1
  return [...rest.slice(0, insertAt), item, ...rest.slice(insertAt)]
}

/**
 * @param {object[]} queue
 * @param {string} videoId
 * @returns {object[]} new queue without that video
 */
export function removeFromQueue(queue, videoId) {
  return (Array.isArray(queue) ? queue : [])
    .filter((queued) => queued.videoId !== videoId)
}

/**
 * Move a queued video to a new index (drag-to-reorder). Out-of-range
 * targets are clamped; unknown videos leave the queue unchanged.
 * @param {object[]} queue
 * @param {string} videoId
 * @param {number} toIndex
 * @returns {object[]} new queue
 */
export function moveInQueue(queue, videoId, toIndex) {
  const list = Array.isArray(queue) ? [...queue] : []
  const fromIndex = list.findIndex((queued) => queued.videoId === videoId)
  if (fromIndex === -1) { return list }
  const [item] = list.splice(fromIndex, 1)
  const clamped = Math.min(Math.max(0, Math.trunc(toIndex) || 0), list.length)
  list.splice(clamped, 0, item)
  return list
}

/**
 * The video to play after `currentVideoId`, or the head of the queue when
 * nothing is playing / the current video isn't queued. Null when the queue
 * is exhausted.
 * @param {object[]} queue
 * @param {string} [currentVideoId]
 * @returns {object | null}
 */
export function nextInQueue(queue, currentVideoId) {
  const list = Array.isArray(queue) ? queue : []
  if (list.length === 0) { return null }
  if (currentVideoId === undefined) { return list[0] }
  const index = list.findIndex((queued) => queued.videoId === currentVideoId)
  if (index === -1) { return list[0] }
  return list[index + 1] ?? null
}

/**
 * Sort a queue copy. 'manual' (default) keeps the user's order.
 * @param {object[]} queue
 * @param {'manual' | 'dateAddedOldest' | 'dateAddedNewest' |
 *         'titleAscending' | 'durationShortest'} [order]
 * @returns {object[]} new queue
 */
export function sortQueue(queue, order = 'manual') {
  const list = Array.isArray(queue) ? [...queue] : []
  switch (order) {
    case 'dateAddedOldest':
      return list.sort((a, b) => finiteOr(a.timeAdded, 0) - finiteOr(b.timeAdded, 0))
    case 'dateAddedNewest':
      return list.sort((a, b) => finiteOr(b.timeAdded, 0) - finiteOr(a.timeAdded, 0))
    case 'titleAscending':
      return list.sort((a, b) => a.title.localeCompare(b.title))
    case 'durationShortest':
      return list.sort((a, b) =>
        finiteOr(a.lengthSeconds, Infinity) - finiteOr(b.lengthSeconds, Infinity))
    default:
      return list
  }
}

/**
 * Drop queue items the viewer has already finished (per history), e.g.
 * after syncing positions from another device.
 * @param {object[]} queue
 * @param {object[]} history
 * @param {object} [options] completion thresholds
 * @returns {object[]} new queue
 */
export function pruneCompletedFromQueue(queue, history, options = {}) {
  const completed = new Set(
    (Array.isArray(history) ? history : [])
      .filter((entry) => isCompleted(entry, options))
      .map((entry) => entry.videoId)
  )
  return (Array.isArray(queue) ? queue : [])
    .filter((queued) => !completed.has(queued.videoId))
}

/** @param {object[]} queue @returns {number} total known duration, seconds */
export function queueDurationSeconds(queue) {
  return (Array.isArray(queue) ? queue : [])
    .reduce((total, queued) => total + Math.max(0, finiteOr(queued.lengthSeconds, 0)), 0)
}
