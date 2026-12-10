import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DownloadManager,
  canTransition,
  createDownloadRecord,
  createMemoryDownloadStorage,
  exportDownloadListForSync,
  formatBytes,
  mergeDownloadLists,
  totalDownloadSize,
  transitionDownload
} from '../src/renderer/helpers/downloads.js'

const track = (id) => ({
  videoId: id,
  title: `Song ${id}`,
  author: 'Artist - Topic',
  lengthSeconds: 200
})

function fakeResponse(chunks, { status = 200, contentLength = null } = {}) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => {
        if (name.toLowerCase() === 'content-length') {
          return String(contentLength ?? total)
        }
        return null
      }
    },
    body: {
      getReader() {
        let index = 0
        return {
          async read() {
            if (index >= chunks.length) {
              return { done: true, value: undefined }
            }
            return { done: false, value: chunks[index++] }
          }
        }
      }
    },
    async arrayBuffer() {
      const merged = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.length
      }
      return merged.buffer
    }
  }
}

const bytes = (text) => new TextEncoder().encode(text)

function makeManager({ fetchFn, storage = createMemoryDownloadStorage(), onChange } = {}) {
  return new DownloadManager({
    storage,
    fetchFn,
    onChange,
    resolveUrl: async (record, kind) => ({
      url: `https://example.com/${record.videoId}`,
      mimeType: kind === 'audio' ? 'audio/mp4' : 'video/mp4',
      itag: 140,
      audioOnly: kind === 'audio',
      totalBytes: null
    })
  })
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('download state machine allows only legal transitions', () => {
  const record = createDownloadRecord(track('a'), { now: 1000 })
  assert.equal(record.status, 'queued')
  assert.equal(record._id, 'a:audio')

  assert.equal(canTransition('queued', 'downloading'), true)
  assert.equal(canTransition('queued', 'complete'), false)
  assert.equal(canTransition('complete', 'queued'), false)
  assert.equal(canTransition('paused', 'queued'), true)
  assert.equal(canTransition('failed', 'queued'), true)
  assert.equal(canTransition('cancelled', 'queued'), false)

  const downloading = transitionDownload(record, 'downloading', {}, 2000)
  assert.equal(downloading.updatedAt, 2000)
  const complete = transitionDownload(downloading, 'complete', { bytesDownloaded: 10 }, 3000)
  assert.equal(complete.progress, 1)
  assert.equal(complete.completedAt, 3000)

  assert.throws(() => transitionDownload(record, 'complete'), /Invalid download transition/)
  assert.throws(() => transitionDownload(complete, 'downloading'), /Invalid download transition/)
})

test('manager downloads, reports progress and serves offline playback', async () => {
  const progressSeen = []
  const manager = makeManager({
    fetchFn: async () => fakeResponse([bytes('hello '), bytes('world')]),
    onChange: (records) => {
      const record = records.find((entry) => entry._id === 'a:audio')
      if (record) progressSeen.push(record.status)
    }
  })
  await manager.ready

  const record = await manager.enqueue(track('a'))
  assert.equal(record.status, 'queued')
  await waitFor(() => manager.get('a')?.status === 'complete')

  const complete = manager.get('a')
  assert.equal(complete.bytesDownloaded, 11)
  assert.equal(complete.progress, 1)
  assert.equal(complete.mimeType, 'audio/mp4')
  assert.equal(manager.isDownloaded('a'), true)
  assert.ok(progressSeen.includes('downloading'))

  const url = await manager.getOfflinePlaybackUrl('a')
  assert.ok(url)
  assert.equal(await manager.getOfflinePlaybackUrl('missing'), null)

  // Re-enqueueing a completed download is a no-op.
  const again = await manager.enqueue(track('a'))
  assert.equal(again.status, 'complete')
})

test('manager queues sequentially and handles failure + retry', async () => {
  let failFirst = true
  const order = []
  const manager = makeManager({
    fetchFn: async (url) => {
      order.push(url)
      if (url.endsWith('/a') && failFirst) {
        failFirst = false
        return fakeResponse([], { status: 403 })
      }
      return fakeResponse([bytes('data')])
    }
  })
  await manager.ready
  await manager.enqueue(track('a'))
  await manager.enqueue(track('b'))

  await waitFor(() => manager.get('b')?.status === 'complete')
  assert.equal(manager.get('a').status, 'failed')
  assert.match(manager.get('a').error, /403/)
  assert.deepEqual(order, ['https://example.com/a', 'https://example.com/b'])

  await manager.resume('a:audio')
  await waitFor(() => manager.get('a')?.status === 'complete')
  assert.equal(manager.get('a').error, null)
})

test('pause keeps partial bytes and resume uses a Range request', async () => {
  const rangeHeaders = []
  let releaseSecondChunk
  const secondChunkGate = new Promise((resolve) => {
    releaseSecondChunk = resolve
  })
  let call = 0
  const manager = makeManager({
    fetchFn: async (url, options) => {
      call++
      rangeHeaders.push(options.headers?.Range ?? null)
      if (call === 1) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => '11' },
          body: {
            getReader() {
              let step = 0
              return {
                async read() {
                  step++
                  if (step === 1) {
                    return { done: false, value: bytes('hello ') }
                  }
                  await secondChunkGate
                  const error = new Error('aborted')
                  error.name = 'AbortError'
                  throw error
                }
              }
            }
          }
        }
      }
      return fakeResponse([bytes('world')], { status: 206, contentLength: 5 })
    }
  })
  await manager.ready
  await manager.enqueue(track('a'))
  await waitFor(() => manager.get('a')?.bytesDownloaded === 6)

  await manager.pause('a:audio')
  releaseSecondChunk()
  await waitFor(() => manager.get('a')?.status === 'paused')
  // Give the aborted run a tick to stash partials.
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(manager.get('a').bytesDownloaded, 6)

  await manager.resume('a:audio')
  await waitFor(() => manager.get('a')?.status === 'complete')
  assert.deepEqual(rangeHeaders, [null, 'bytes=6-'])
  assert.equal(manager.get('a').bytesDownloaded, 11)
})

test('cancel and remove clean up bytes and leave a tombstone', async () => {
  const storage = createMemoryDownloadStorage()
  const manager = makeManager({
    storage,
    fetchFn: async () => fakeResponse([bytes('data')])
  })
  await manager.ready

  await manager.enqueue(track('a'))
  await waitFor(() => manager.get('a')?.status === 'complete')
  assert.ok(await storage.getBlob('a-audio'))

  await manager.remove('a:audio')
  assert.equal(manager.get('a'), null)
  assert.equal(await storage.getBlob('a-audio'), null)
  assert.equal(manager.exportForSync().tombstones.length, 1)

  // Cancelling a queued item never starts it.
  const queued = await manager.enqueue(track('b'))
  await manager.cancel(queued._id)
  assert.equal(manager.get('b').status, 'cancelled')
})

test('interrupted downloads reload as paused, completed stay complete', async () => {
  const storage = createMemoryDownloadStorage()
  const interrupted = {
    ...createDownloadRecord(track('a')),
    status: 'downloading',
    bytesDownloaded: 50
  }
  const done = {
    ...createDownloadRecord(track('b')),
    status: 'complete',
    bytesDownloaded: 100,
    storageKey: 'b-audio'
  }
  await storage.putRecord(interrupted)
  await storage.putRecord(done)

  const manager = makeManager({ storage, fetchFn: async () => fakeResponse([bytes('x')]) })
  await manager.ready
  assert.equal(manager.get('a').status, 'paused')
  assert.equal(manager.get('b').status, 'complete')
})

test('sync export is metadata-only and merge honours tombstones + remoteOnly', () => {
  const localComplete = {
    ...createDownloadRecord(track('a'), { now: 1000 }),
    status: 'complete',
    bytesDownloaded: 1234,
    totalBytes: 1234,
    storageKey: 'a-audio',
    updatedAt: 2000,
    completedAt: 2000
  }
  const payload = exportDownloadListForSync([localComplete], [])
  assert.equal(payload.downloads.length, 1)
  assert.equal(payload.downloads[0].videoId, 'a')
  // No bytes / storage details leak into the sync payload.
  assert.equal('storageKey' in payload.downloads[0], false)
  assert.equal('bytesDownloaded' in payload.downloads[0], false)

  // A remote-only record merges in as complete-but-not-on-this-device.
  const remotePayload = exportDownloadListForSync([{
    ...createDownloadRecord(track('b'), { now: 1000 }),
    status: 'complete',
    updatedAt: 2000,
    completedAt: 2000
  }], [])
  const merged = mergeDownloadLists([localComplete], [], remotePayload)
  const remote = merged.records.find((record) => record.videoId === 'b')
  assert.equal(remote.remoteOnly, true)
  assert.equal(remote.bytesDownloaded, 0)
  const local = merged.records.find((record) => record.videoId === 'a')
  assert.equal(local.remoteOnly, false)
  assert.equal(local.storageKey, 'a-audio')

  // A newer tombstone deletes; an older one does not.
  const deleted = mergeDownloadLists([localComplete], [], {
    downloads: [],
    tombstones: [{ _id: 'a:audio', deletedAt: 3000 }]
  })
  assert.equal(deleted.records.length, 0)
  const kept = mergeDownloadLists([localComplete], [], {
    downloads: [],
    tombstones: [{ _id: 'a:audio', deletedAt: 1500 }]
  })
  assert.equal(kept.records.length, 1)
})

test('manager importFromSync adds remote-only records without bytes', async () => {
  const manager = makeManager({ fetchFn: async () => fakeResponse([bytes('data')]) })
  await manager.ready
  await manager.importFromSync({
    type: 'tubora-download-list',
    version: 1,
    downloads: [{
      _id: 'z:audio',
      videoId: 'z',
      kind: 'audio',
      title: 'Song z',
      author: 'Artist - Topic',
      createdAt: 1000,
      updatedAt: 2000,
      completedAt: 2000
    }],
    tombstones: []
  })
  const record = manager.get('z')
  assert.equal(record.remoteOnly, true)
  assert.equal(manager.isDownloaded('z'), false)
  assert.equal(await manager.getOfflinePlaybackUrl('z'), null)

  // Downloading it locally clears remoteOnly.
  await manager.enqueue(track('z'))
  await waitFor(() => manager.get('z')?.status === 'complete' && !manager.get('z')?.remoteOnly)
  assert.equal(manager.isDownloaded('z'), true)
})

test('formatBytes and totalDownloadSize', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB')
  assert.equal(formatBytes(null), 'Unknown size')

  assert.equal(totalDownloadSize([
    { status: 'complete', bytesDownloaded: 100 },
    { status: 'downloading', bytesDownloaded: 50 },
    { status: 'queued', bytesDownloaded: 0 },
    { status: 'complete', bytesDownloaded: 0 }
  ]), 150)
})
