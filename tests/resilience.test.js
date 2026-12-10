import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CircuitBreaker,
  ErrorLogBuffer,
  RequestDeduper,
  RouteHealthRegistry,
  TuboraRouteError,
  backoffDelay,
  detectBlockSignal,
  getClientRotationPlan,
  installGlobalErrorHandlers,
  isDefinitiveError,
  isRetryableError,
  parseInstanceListSetting,
  rankInstances,
  readResilienceSettings,
  runResilient,
  runRouteLadder,
  toErrorSurfaceModel,
  withTimeout
} from '../src/renderer/helpers/resilience.js'
import {
  SCHEMA_VERSION,
  WriteQueue,
  createLibraryBackup,
  mergeLibraryBackup,
  migrateCollections,
  parseLibraryBackup,
  partitionValidRecords,
  validateRecord
} from '../src/datastores/integrity.js'
import {
  exportLibraryBackup,
  importLibraryBackup
} from '../src/datastores/backup.js'

// --- backoff ---------------------------------------------------------------

test('backoff grows exponentially, caps, and jitters within the ceiling', () => {
  assert.equal(backoffDelay(0, { baseMs: 500, jitter: false }), 500)
  assert.equal(backoffDelay(1, { baseMs: 500, jitter: false }), 1000)
  assert.equal(backoffDelay(3, { baseMs: 500, jitter: false }), 4000)
  assert.equal(backoffDelay(20, { baseMs: 500, maxMs: 30_000, jitter: false }), 30_000)
  for (let i = 0; i < 50; i++) {
    const delay = backoffDelay(2, { baseMs: 500 })
    assert.ok(delay >= 0 && delay <= 2000, `jittered delay ${delay} out of range`)
  }
  assert.equal(backoffDelay(2, { baseMs: 500, random: () => 0.5 }), 1000)
})

test('retry classification: transient yes, definitive/abort no', () => {
  assert.equal(isRetryableError(Object.assign(new Error('x'), { status: 503 })), true)
  assert.equal(isRetryableError(Object.assign(new Error('x'), { status: 429 })), true)
  assert.equal(isRetryableError(new Error('fetch failed')), true)
  assert.equal(isRetryableError(Object.assign(new Error('x'), { name: 'TimeoutError' })), true)
  assert.equal(isRetryableError(Object.assign(new Error('x'), { status: 404 })), false)
  assert.equal(isRetryableError(new Error('Private video')), false)
  assert.equal(isRetryableError(Object.assign(new Error('x'), { name: 'AbortError' })), false)
  assert.equal(isDefinitiveError(new Error('Sign in to confirm your age')), true)
  assert.equal(isDefinitiveError(new Error("Sign in to confirm you're not a bot")), false)
})

// --- block detection -------------------------------------------------------

test('detects bot-check, 403, 429 and login-required blocks', () => {
  assert.equal(detectBlockSignal(new Error("Sign in to confirm you're not a bot")).kind, 'bot-check')
  assert.equal(detectBlockSignal(new Error('Sign in to confirm you’re not a bot')).blocked, true)
  assert.equal(detectBlockSignal({ status: 403 }).kind, 'forbidden')
  assert.equal(detectBlockSignal({ status: 429 }).kind, 'rate-limit')
  assert.equal(detectBlockSignal(new Error('Too many requests')).kind, 'rate-limit')
  assert.equal(detectBlockSignal({
    playability_status: { status: 'LOGIN_REQUIRED', reason: 'Please sign in' }
  }).kind, 'login-required')
})

test('private/age-gated content is not a block', () => {
  assert.equal(detectBlockSignal({
    playability_status: { status: 'LOGIN_REQUIRED', reason: 'Private video' }
  }).blocked, false)
  assert.equal(detectBlockSignal({
    playability_status: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm your age' }
  }).blocked, false)
  assert.equal(detectBlockSignal(new Error('Video unavailable')).blocked, false)
  assert.equal(detectBlockSignal(null).blocked, false)
})

// --- circuit breaker -------------------------------------------------------

test('circuit breaker opens on threshold, half-opens, closes on success', () => {
  const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 1000 })
  const now = 1_000_000
  assert.equal(breaker.canRequest(now), true)
  breaker.recordFailure(new Error('boom'), now)
  assert.equal(breaker.canRequest(now), true)
  breaker.recordFailure(new Error('boom'), now)
  assert.equal(breaker.canRequest(now), false)
  assert.equal(breaker.canRequest(now + 999), false)
  assert.equal(breaker.canRequest(now + 1000), true) // half-open probe
  breaker.beginRequest()
  assert.equal(breaker.canRequest(now + 1000), false) // only one probe
  breaker.recordSuccess()
  assert.equal(breaker.canRequest(now + 1000), true)
  assert.equal(breaker.consecutiveFailures, 0)
})

test('a block signal opens the breaker immediately with a longer cooldown', () => {
  const breaker = new CircuitBreaker({ failureThreshold: 99, cooldownMs: 1000, blockCooldownMs: 5000 })
  const now = 2_000_000
  breaker.recordFailure(Object.assign(new Error('blocked'), { status: 403 }), now)
  assert.equal(breaker.canRequest(now + 1000), false)
  assert.equal(breaker.canRequest(now + 5000), true)
})

// --- health scoring --------------------------------------------------------

test('health scoring rewards success, punishes blocks, ranks routes', () => {
  const health = new RouteHealthRegistry()
  const now = 3_000_000
  assert.equal(health.score('local', now), 50) // unknown = neutral

  health.recordSuccess('local', { latencyMs: 200, now })
  health.recordSuccess('local', { latencyMs: 200, now })
  assert.ok(health.score('local', now) > 50)

  health.recordFailure('invidious:https://a.example', Object.assign(new Error('no'), { status: 403 }), { now })
  assert.ok(health.score('invidious:https://a.example', now) <= 5) // cooling down
  assert.equal(health.isCoolingDown('invidious:https://a.example', now), true)
  assert.equal(health.isCoolingDown('invidious:https://a.example', now + 6 * 60_000), false)

  const ranked = health.rank(['invidious:https://a.example', 'local', 'piped:https://b.example'], now)
  assert.equal(ranked[0], 'local')
  assert.equal(ranked.at(-1), 'invidious:https://a.example')

  const instances = rankInstances(['https://a.example', 'https://b.example'], 'invidious', health)
  assert.equal(instances[0], 'https://b.example')
})

// --- timeout / dedupe / runResilient ---------------------------------------

test('withTimeout rejects slow work and honours caller abort', async () => {
  await assert.rejects(
    withTimeout(() => new Promise(resolve => setTimeout(resolve, 100)), 10),
    (error) => error.name === 'TimeoutError'
  )
  assert.equal(await withTimeout(async () => 42, 1000), 42)

  const controller = new AbortController()
  const pending = withTimeout(() => new Promise(() => {}), 0, controller.signal)
  controller.abort()
  await assert.rejects(pending, (error) => error.name === 'AbortError')
})

test('deduper shares one in-flight request per key', async () => {
  const deduper = new RequestDeduper()
  let calls = 0
  const work = async () => {
    calls++
    await new Promise(resolve => setTimeout(resolve, 10))
    return calls
  }
  const [a, b] = await Promise.all([deduper.run('k', work), deduper.run('k', work)])
  assert.equal(a, 1)
  assert.equal(b, 1)
  assert.equal(calls, 1)
  assert.equal(await deduper.run('k', work), 2) // settled entries clear
})

test('runResilient retries transient failures with backoff, not blocks', async () => {
  const health = new RouteHealthRegistry()
  let attempts = 0
  const result = await runResilient(
    { route: 'test:flaky', health, breaker: new CircuitBreaker(), retries: 2, backoff: { baseMs: 1, jitter: false } },
    async () => {
      attempts++
      if (attempts < 3) throw Object.assign(new Error('unavailable'), { status: 503 })
      return 'ok'
    }
  )
  assert.equal(result, 'ok')
  assert.equal(attempts, 3)

  let blockAttempts = 0
  await assert.rejects(
    runResilient(
      { route: 'test:blocked', health, breaker: new CircuitBreaker(), retries: 5, backoff: { baseMs: 1 } },
      async () => {
        blockAttempts++
        throw Object.assign(new Error("Sign in to confirm you're not a bot"), { status: 403 })
      }
    ),
    /not a bot/
  )
  assert.equal(blockAttempts, 1) // never hammer a block on the same route
  assert.ok(health.score('test:blocked') <= 5)
})

test('runResilient fails fast when the breaker is open', async () => {
  const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 60_000 })
  breaker.recordFailure(new Error('boom'))
  await assert.rejects(
    runResilient({ route: 'test:open', health: new RouteHealthRegistry(), breaker }, async () => 'never'),
    (error) => error instanceof TuboraRouteError && error.circuitOpen === true
  )
})

// --- route ladder ----------------------------------------------------------

test('ladder falls through blocked routes and reports attempts', async () => {
  const health = new RouteHealthRegistry()
  const { route, data, attempts } = await runRouteLadder([
    {
      name: 'test-ladder:local',
      run: async () => { throw Object.assign(new Error("Sign in to confirm you're not a bot"), { status: 403 }) }
    },
    { name: 'test-ladder:invidious', run: async () => 'invidious-data' },
    { name: 'test-ladder:piped', run: async () => 'piped-data' }
  ], { health })
  assert.equal(route, 'test-ladder:invidious')
  assert.equal(data, 'invidious-data')
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0].blocked, true)
})

test('ladder total failure is a structured blocked error for the surface', async () => {
  const health = new RouteHealthRegistry()
  const error = await runRouteLadder([
    { name: 'test-ladder2:local', run: async () => { throw Object.assign(new Error('bot'), { status: 403 }) } },
    { name: 'test-ladder2:piped', run: async () => { throw Object.assign(new Error('slow down'), { status: 429 }) } }
  ], { health }).catch(e => e)

  assert.ok(error instanceof TuboraRouteError)
  assert.equal(error.blocked, true)
  assert.equal(error.routesTried.length, 2)
  assert.match(error.guidance, /proxy\/VPN/)

  const model = toErrorSurfaceModel(error)
  assert.equal(model.title, 'Blocked by YouTube')
  assert.equal(model.canRetry, true)
  assert.equal(model.routesTried.length, 2)
})

test('ladder stops early on definitive errors', async () => {
  let secondTried = false
  await assert.rejects(
    runRouteLadder([
      { name: 'test-ladder3:local', run: async () => { throw new Error('Private video') } },
      { name: 'test-ladder3:piped', run: async () => { secondTried = true; return 'x' } }
    ], { health: new RouteHealthRegistry() }),
    /Private video/
  )
  assert.equal(secondTried, false)
})

// --- client rotation / settings --------------------------------------------

test('client rotation plans are per request type with sane defaults', () => {
  assert.deepEqual(getClientRotationPlan('video').slice(0, 2), ['WEB', 'WEB_EMBEDDED'])
  assert.ok(getClientRotationPlan('search').includes('ANDROID'))
  assert.deepEqual(getClientRotationPlan('suggestions'), ['WEB'])
  assert.ok(getClientRotationPlan('nonsense').length > 1)
})

test('instance list parsing accepts JSON/lines, drops junk, dedupes', () => {
  assert.deepEqual(
    parseInstanceListSetting('["https://a.example/", "https://a.example", "not a url", "ftp://x.example"]'),
    ['https://a.example']
  )
  assert.deepEqual(
    parseInstanceListSetting('https://a.example\nhttps://b.example, https://a.example'),
    ['https://a.example', 'https://b.example']
  )
  assert.deepEqual(parseInstanceListSetting('', ['https://fallback.example']), ['https://fallback.example'])
  assert.deepEqual(parseInstanceListSetting(undefined), [])
})

test('resilience settings are defensive when keys do not exist yet', () => {
  const defaults = readResilienceSettings(null)
  assert.equal(defaults.timeoutMs, 30_000)
  assert.equal(defaults.backendFallback, true)
  assert.ok(defaults.pipedInstances.length > 0)

  const custom = readResilienceSettings({
    pipedInstanceList: 'https://piped.example',
    proxyPerRoute: 'extraction',
    resilienceTimeoutMs: 5000,
    resilienceMaxRetries: 99,
    backendPreference: 'invidious',
    backendFallback: false
  })
  assert.deepEqual(custom.pipedInstances, ['https://piped.example'])
  assert.equal(custom.proxyPerRoute, 'extraction')
  assert.equal(custom.timeoutMs, 5000)
  assert.equal(custom.maxRetries, 5) // clamped
  assert.equal(custom.backendPreference, 'invidious')
  assert.equal(custom.backendFallback, false)

  const throwing = readResilienceSettings(() => { throw new Error('no getter') })
  assert.equal(throwing.timeoutMs, 30_000)
})

// --- global error handlers ---------------------------------------------------

test('global error handlers report, dedupe, ignore noise, uninstall', () => {
  const listeners = new Map()
  const target = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type)
  }
  const reported = []
  const log = new ErrorLogBuffer(10)
  const uninstall = installGlobalErrorHandlers({
    target,
    log,
    onError: (error, kind) => reported.push([kind, error.message])
  })

  listeners.get('error')({ error: new Error('kaboom') })
  listeners.get('error')({ error: new Error('kaboom') }) // deduped
  listeners.get('error')({ error: new Error('ResizeObserver loop limit exceeded') })
  listeners.get('unhandledrejection')({ reason: new Error('async kaboom') })

  assert.deepEqual(reported, [['window-error', 'kaboom'], ['unhandled-rejection', 'async kaboom']])
  assert.match(log.toText(), /kaboom/)

  uninstall()
  assert.equal(listeners.size, 0)
})

// --- datastore integrity: quarantine -----------------------------------------

test('corrupt records are quarantined with reasons, valid ones pass', () => {
  assert.equal(validateRecord('profiles', { _id: 'main', subscriptions: [{ id: 'UC1' }] }).valid, true)
  assert.equal(validateRecord('profiles', { subscriptions: [] }).valid, false)
  assert.equal(validateRecord('playlists', { _id: 'favorites', videos: 'nope' }).valid, false)
  assert.equal(validateRecord('history', { videoId: 'abc', watchProgress: 'soon' }).valid, false)
  assert.equal(validateRecord('settings', { _id: 'theme' }).valid, false)
  assert.equal(validateRecord('settings', { _id: 'theme', value: 'dark' }).valid, true)

  const { valid, quarantined } = partitionValidRecords('profiles', [
    { _id: 'main', subscriptions: [] },
    null,
    { _id: 'broken', subscriptions: [{ name: 'no id' }] },
    'garbage'
  ])
  assert.equal(valid.length, 1)
  assert.equal(quarantined.length, 3)
  assert.ok(quarantined.every(entry => entry.reasons.length > 0))
})

test('schema migration stamps v0 data up to the current version', () => {
  const collections = { settings: [{ _id: 'theme', value: 'dark' }] }
  const result = migrateCollections(collections, 0)
  assert.equal(result.fromVersion, 0)
  assert.equal(result.toVersion, SCHEMA_VERSION)
  assert.equal(result.migrated, true)
  assert.deepEqual(result.collections, collections)

  const future = migrateCollections(collections, SCHEMA_VERSION + 5)
  assert.equal(future.migrated, false)
})

// --- datastore integrity: write queue ----------------------------------------

test('write queue serialises operations and survives failures', async () => {
  const queue = new WriteQueue()
  const order = []
  const slow = queue.enqueue(async () => {
    await new Promise(resolve => setTimeout(resolve, 20))
    order.push('slow')
  })
  const failing = queue.enqueue(async () => {
    order.push('failing')
    throw new Error('write failed')
  })
  const after = queue.enqueue(async () => {
    order.push('after')
    return 42
  })

  await slow
  await assert.rejects(failing, /write failed/)
  assert.equal(await after, 42)
  assert.deepEqual(order, ['slow', 'failing', 'after'])
  await queue.onIdle()
  assert.equal(queue.size, 0)
})

// --- backup / restore merge ----------------------------------------------------

const sampleCollections = () => ({
  settings: [
    { _id: 'theme', value: 'dark' },
    { _id: 'bounds', value: { width: 800 } },
    { _id: '__schemaVersion', value: 1 }
  ],
  profiles: [{
    _id: 'main',
    name: 'Main',
    subscriptions: [{ id: 'UCa', name: 'A' }]
  }],
  playlists: [{
    _id: 'favorites',
    playlistName: 'Favorites',
    videos: [{ videoId: 'v1', playlistItemId: 'p1' }]
  }],
  history: [{ videoId: 'v1', timeWatched: 100, watchProgress: 10 }],
  searchHistory: [{ _id: 'cats', lastUpdatedAt: 100 }],
  subscriptionCache: [{ _id: 'UCa', videos: [] }]
})

test('backup creation excludes bounds/schema/cache and corrupt records', () => {
  const collections = sampleCollections()
  collections.profiles.push({ subscriptions: 'broken' })
  const backup = createLibraryBackup(collections, { appVersion: '0.26.1' })

  assert.equal(backup.format, 'tubora-library-backup')
  assert.deepEqual(backup.collections.settings, [{ _id: 'theme', value: 'dark' }])
  assert.equal(backup.collections.profiles.length, 1)
  assert.equal(backup.collections.subscriptionCache.length, 0)
  assert.equal(backup.quarantinedCount, 1)

  const { backup: parsed, quarantined } = parseLibraryBackup(JSON.stringify(backup))
  assert.equal(parsed.collections.playlists.length, 1)
  assert.equal(quarantined.length, 0)

  assert.throws(() => parseLibraryBackup('not json'), /not valid JSON/)
  assert.throws(() => parseLibraryBackup('{"format":"other"}'), /not a Tubora library backup/)
  assert.throws(
    () => parseLibraryBackup({ format: 'tubora-library-backup', version: 999, collections: {} }),
    /newer than this Tubora/
  )
})

test('merge restore unions subscriptions/videos and keeps newer history', () => {
  const current = sampleCollections()
  const incoming = sampleCollections()
  incoming.profiles[0].subscriptions = [{ id: 'UCb', name: 'B' }]
  incoming.playlists[0].videos = [{ videoId: 'v2', playlistItemId: 'p2' }]
  incoming.history = [{ videoId: 'v1', timeWatched: 50, watchProgress: 99 }] // older
  incoming.settings = [{ _id: 'theme', value: 'light' }]

  const { collections } = mergeLibraryBackup(current, incoming, { mode: 'merge' })
  assert.deepEqual(
    collections.profiles[0].subscriptions.map(channel => channel.id).sort(),
    ['UCa', 'UCb']
  )
  assert.deepEqual(
    collections.playlists[0].videos.map(video => video.videoId).sort(),
    ['v1', 'v2']
  )
  assert.equal(collections.history[0].watchProgress, 10) // newer current wins
  assert.equal(collections.settings.find(s => s._id === 'theme').value, 'light')
})

test('replace restore matches the backup exactly', () => {
  const current = sampleCollections()
  const incoming = sampleCollections()
  incoming.profiles = [{ _id: 'other', name: 'Other', subscriptions: [] }]
  const { collections } = mergeLibraryBackup(current, incoming, { mode: 'replace' })
  assert.deepEqual(collections.profiles.map(p => p._id), ['other'])
})

test('export/import round-trips through handler-shaped fakes', async () => {
  const state = sampleCollections()
  const handlers = {
    settings: {
      find: async () => state.settings,
      upsert: async (_id, value) => {
        const existing = state.settings.find(s => s._id === _id)
        if (existing) existing.value = value
        else state.settings.push({ _id, value })
      }
    },
    profiles: {
      find: async () => state.profiles,
      upsert: async (profile) => {
        state.profiles = [...state.profiles.filter(p => p._id !== profile._id), profile]
      },
      delete: async (id) => { state.profiles = state.profiles.filter(p => p._id !== id) }
    },
    playlists: {
      find: async () => state.playlists,
      upsert: async (playlist) => {
        state.playlists = [...state.playlists.filter(p => p._id !== playlist._id), playlist]
      },
      deleteAll: async () => { state.playlists = [] }
    },
    history: {
      find: async () => state.history,
      overwrite: async (records) => { state.history = records }
    },
    searchHistory: {
      find: async () => state.searchHistory,
      overwrite: async (records) => { state.searchHistory = records }
    },
    subscriptionCache: {
      find: async () => state.subscriptionCache,
      deleteAll: async () => { state.subscriptionCache = [] }
    }
  }

  const backup = await exportLibraryBackup(handlers, { appVersion: 'test' })
  state.profiles[0].subscriptions = [] // simulate losing subscriptions
  const summary = await importLibraryBackup(handlers, JSON.stringify(backup), { mode: 'merge' })

  assert.equal(summary.counts.profiles, 1)
  assert.deepEqual(state.profiles[0].subscriptions.map(c => c.id), ['UCa'])
  assert.equal(state.settings.find(s => s._id === 'bounds').value.width, 800) // untouched
})
