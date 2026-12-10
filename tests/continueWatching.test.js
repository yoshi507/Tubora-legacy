import assert from 'node:assert/strict'
import test from 'node:test'

import {
  addToQueue,
  buildContinueWatching,
  clearWatchProgress,
  createQueue,
  getResumePosition,
  isCompleted,
  isInProgress,
  markWatched,
  moveInQueue,
  nextInQueue,
  progressFraction,
  pruneCompletedFromQueue,
  queueDurationSeconds,
  queueFromPlaylist,
  remainingSeconds,
  removeFromQueue,
  sortQueue,
  upsertWatchPosition
} from '../src/renderer/helpers/continueWatching.js'
import {
  buildNotification,
  createChannelNotificationPoller,
  createSeenStore,
  diffNewVideos,
  notificationNumericId,
  pollIntervalMs
} from '../src/renderer/helpers/channelNotifications.js'

const NOW = 1700000000000

function historyEntry(overrides = {}) {
  return {
    videoId: 'video-a',
    title: 'A video',
    author: 'Channel',
    authorId: 'UCaaaaaaaaaaaaaaaaaaaaaa',
    lengthSeconds: 600,
    watchProgress: 120,
    timeWatched: NOW,
    isLive: false,
    type: 'video',
    ...overrides
  }
}

test('progressFraction and remainingSeconds handle unknown durations', () => {
  assert.equal(progressFraction(historyEntry()), 0.2)
  assert.equal(remainingSeconds(historyEntry()), 480)
  assert.equal(progressFraction(historyEntry({ lengthSeconds: null })), null)
  assert.equal(remainingSeconds(historyEntry({ lengthSeconds: 0 })), null)
  assert.equal(progressFraction(historyEntry({ watchProgress: 9999 })), 1)
})

test('isCompleted uses fraction, and remaining time only for long videos', () => {
  assert.equal(isCompleted(historyEntry({ watchProgress: 580 })), true) // 96.7%
  assert.equal(isCompleted(historyEntry({ watchProgress: 575 })), true) // 25s left of 600
  assert.equal(isCompleted(historyEntry({ watchProgress: 500 })), false)
  // 25s left of a 60s video is not "finished"
  assert.equal(isCompleted(historyEntry({ lengthSeconds: 60, watchProgress: 35 })), false)
  assert.equal(isCompleted(historyEntry({ lengthSeconds: null, watchProgress: 9999 })), false)
})

test('isInProgress excludes unstarted, finished and live entries', () => {
  assert.equal(isInProgress(historyEntry()), true)
  assert.equal(isInProgress(historyEntry({ watchProgress: 5 })), false)
  assert.equal(isInProgress(historyEntry({ watchProgress: 600 })), false)
  assert.equal(isInProgress(historyEntry({ isLive: true })), false)
})

test('getResumePosition rewinds a few seconds, 0 when not resumable', () => {
  assert.equal(getResumePosition(historyEntry()), 115)
  assert.equal(getResumePosition(historyEntry(), { resumeRewindSeconds: 0 }), 120)
  assert.equal(getResumePosition(historyEntry({ watchProgress: 12 })), 7)
  assert.equal(getResumePosition(historyEntry({ watchProgress: 600 })), 0)
  assert.equal(getResumePosition(historyEntry({ watchProgress: 0 })), 0)
})

test('buildContinueWatching filters, dedupes, sorts and annotates', () => {
  const history = [
    historyEntry({ videoId: 'old', timeWatched: NOW - 1000 }),
    historyEntry({ videoId: 'finished', watchProgress: 600, timeWatched: NOW }),
    historyEntry({ videoId: 'newest', timeWatched: NOW + 1000 }),
    historyEntry({ videoId: 'newest', watchProgress: 300, timeWatched: NOW - 5000 }),
    historyEntry({ videoId: 'unstarted', watchProgress: 0, timeWatched: NOW + 2000 })
  ]
  const row = buildContinueWatching(history, { now: NOW })
  assert.deepEqual(row.map((e) => e.videoId), ['newest', 'old'])
  assert.equal(row[0].resumePosition, 115)
  assert.equal(row[0].progressFraction, 0.2)
  assert.equal(row[0].remainingSeconds, 480)
  // Input not mutated
  assert.equal('resumePosition' in history[2], false)
})

test('buildContinueWatching honours limit and maxAgeDays', () => {
  const history = Array.from({ length: 5 }, (_, i) =>
    historyEntry({ videoId: `v${i}`, timeWatched: NOW - i * 24 * 60 * 60 * 1000 }))
  assert.equal(buildContinueWatching(history, { now: NOW, limit: 2 }).length, 2)
  assert.equal(buildContinueWatching(history, { now: NOW, maxAgeDays: 2 }).length, 3)
})

test('upsertWatchPosition merges, clamps, re-sorts and does not mutate', () => {
  const history = [
    historyEntry({ videoId: 'a', timeWatched: NOW - 1000 }),
    historyEntry({ videoId: 'b', timeWatched: NOW - 2000 })
  ]
  const updated = upsertWatchPosition(history, { videoId: 'b', watchProgress: 9999 }, NOW)
  assert.deepEqual(updated.map((e) => e.videoId), ['b', 'a'])
  assert.equal(updated[0].watchProgress, 600) // clamped to duration
  assert.equal(updated[0].title, 'A video') // metadata preserved
  assert.equal(history[1].watchProgress, 120) // original untouched

  const added = upsertWatchPosition(history, {
    videoId: 'c', title: 'New', lengthSeconds: 60, watchProgress: 30
  }, NOW)
  assert.equal(added[0].videoId, 'c')
  assert.throws(() => upsertWatchPosition(history, {}), /videoId/)
})

test('markWatched and clearWatchProgress move entries in/out of the row', () => {
  const history = [historyEntry()]
  const watched = markWatched(history, 'video-a', NOW + 1)
  assert.equal(buildContinueWatching(watched, { now: NOW }).length, 0)
  const cleared = clearWatchProgress(history, 'video-a')
  assert.equal(cleared[0].watchProgress, 0)
  assert.equal(markWatched(history, 'missing').length, 1)
})

test('queue: create/add/remove/move/next with play-next semantics', () => {
  let queue = createQueue([
    { videoId: 'a', title: 'A', lengthSeconds: 60 },
    { videoId: 'b', title: 'B', lengthSeconds: 120 },
    { videoId: 'a', title: 'A duplicate', lengthSeconds: 60 }
  ], NOW)
  assert.deepEqual(queue.map((v) => v.videoId), ['a', 'b'])

  queue = addToQueue(queue, { videoId: 'c', title: 'C' }, { now: NOW })
  assert.deepEqual(queue.map((v) => v.videoId), ['a', 'b', 'c'])

  // Play next after 'a'; re-adding a queued video moves it
  queue = addToQueue(queue, { videoId: 'c', title: 'C' },
    { position: 'next', afterVideoId: 'a', now: NOW })
  assert.deepEqual(queue.map((v) => v.videoId), ['a', 'c', 'b'])

  queue = moveInQueue(queue, 'b', 0)
  assert.deepEqual(queue.map((v) => v.videoId), ['b', 'a', 'c'])
  queue = moveInQueue(queue, 'b', 99) // clamped to the end
  assert.deepEqual(queue.map((v) => v.videoId), ['a', 'c', 'b'])
  assert.deepEqual(moveInQueue(queue, 'missing', 0).map((v) => v.videoId), ['a', 'c', 'b'])

  assert.equal(nextInQueue(queue).videoId, 'a')
  assert.equal(nextInQueue(queue, 'a').videoId, 'c')
  assert.equal(nextInQueue(queue, 'b'), null)
  assert.equal(nextInQueue([], 'a'), null)

  queue = removeFromQueue(queue, 'c')
  assert.deepEqual(queue.map((v) => v.videoId), ['a', 'b'])
})

test('queue: from playlist, sorting, pruning completed, duration', () => {
  const queue = queueFromPlaylist({
    playlistName: 'Watch Later',
    videos: [
      { videoId: 'a', title: 'Zebra', lengthSeconds: 300, timeAdded: NOW },
      { videoId: 'b', title: 'Apple', lengthSeconds: 60, timeAdded: NOW + 1 }
    ]
  })
  assert.equal(queueDurationSeconds(queue), 360)
  assert.deepEqual(sortQueue(queue, 'titleAscending').map((v) => v.videoId), ['b', 'a'])
  assert.deepEqual(sortQueue(queue, 'durationShortest').map((v) => v.videoId), ['b', 'a'])
  assert.deepEqual(sortQueue(queue).map((v) => v.videoId), ['a', 'b']) // manual order kept

  const pruned = pruneCompletedFromQueue(queue, [
    historyEntry({ videoId: 'a', lengthSeconds: 300, watchProgress: 300 })
  ])
  assert.deepEqual(pruned.map((v) => v.videoId), ['b'])
})

// ---------------------------------------------------------------------------
// Channel notifications (kept here: both are "extras" helpers)
// ---------------------------------------------------------------------------

test('pollIntervalMs enforces a floor', () => {
  assert.equal(pollIntervalMs(30), 30 * 60 * 1000)
  assert.equal(pollIntervalMs(1), 5 * 60 * 1000)
  assert.equal(pollIntervalMs(undefined), 30 * 60 * 1000)
})

test('seen store evicts oldest beyond its cap', () => {
  const seen = createSeenStore(['a', 'b'], 3)
  seen.addMany(['c', 'd'])
  assert.deepEqual(seen.toArray(), ['b', 'c', 'd'])
  assert.equal(seen.has('a'), false)
})

test('diffNewVideos filters seen/live/other channels, oldest first', () => {
  const seen = createSeenStore(['seen-1'])
  const feed = [
    { videoId: 'new-2', authorId: 'UCa', published: NOW },
    { videoId: 'seen-1', authorId: 'UCa', published: NOW },
    { videoId: 'new-1', authorId: 'UCa', published: NOW - 1000 },
    { videoId: 'live-1', authorId: 'UCa', published: NOW, liveNow: true },
    { videoId: 'other', authorId: 'UCb', published: NOW },
    { videoId: 'new-1', authorId: 'UCa', published: NOW - 1000 }
  ]
  assert.deepEqual(
    diffNewVideos(feed, seen, { channelIds: ['UCa'] }).map((v) => v.videoId),
    ['new-1', 'new-2']
  )
})

test('buildNotification and numeric id are stable', () => {
  const notification = buildNotification({
    videoId: 'abc123', title: 'Hello', author: 'Channel', authorId: 'UCa'
  })
  assert.equal(notification.title, 'Channel uploaded a new video')
  assert.equal(notification.body, 'Hello')
  assert.equal(notification.data.url, '/watch/abc123')
  assert.equal(notificationNumericId('abc123'), notificationNumericId('abc123'))
  assert.ok(notificationNumericId('abc123') > 0)
})

test('poller seeds silently on first poll, then notifies about new videos', async () => {
  let feed = [{ videoId: 'v1', title: 'One', author: 'A', authorId: 'UCa', published: NOW }]
  const notified = []
  const persisted = []
  const poller = createChannelNotificationPoller({
    fetchFeed: async () => feed,
    notify: async (notification) => { notified.push(notification.id); return true },
    onSeenChanged: (ids) => persisted.push(ids)
  })

  assert.deepEqual(await poller.pollNow(), []) // seeding, no flood
  assert.deepEqual(notified, [])

  feed = [
    { videoId: 'v2', title: 'Two', author: 'A', authorId: 'UCa', published: NOW + 1 },
    ...feed
  ]
  const fresh = await poller.pollNow()
  assert.deepEqual(fresh.map((v) => v.videoId), ['v2'])
  assert.deepEqual(notified, ['v2'])
  assert.deepEqual(persisted.at(-1), ['v1', 'v2'])

  // Same feed again: nothing new, no duplicate notification
  assert.deepEqual(await poller.pollNow(), [])
  assert.deepEqual(notified, ['v2'])
})

test('poller respects isEnabled, start/stop and fetch errors', async () => {
  let enabled = false
  let intervalCallback = null
  const errors = []
  const poller = createChannelNotificationPoller({
    fetchFeed: async () => { throw new Error('network down') },
    notify: async () => true,
    isEnabled: () => enabled,
    onError: (error) => errors.push(error.message),
    setIntervalFn: (callback) => { intervalCallback = callback; return 42 },
    clearIntervalFn: () => { intervalCallback = null }
  })
  assert.deepEqual(await poller.pollNow(), [])
  assert.deepEqual(errors, []) // disabled: feed never fetched

  enabled = true
  poller.start()
  assert.equal(poller.isRunning(), true)
  await new Promise((resolve) => { setImmediate(resolve) })
  assert.deepEqual(errors, ['network down'])
  poller.stop()
  assert.equal(poller.isRunning(), false)
  assert.equal(intervalCallback, null)
})
