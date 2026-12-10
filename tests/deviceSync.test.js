import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildIceServers,
  compareRecordVersions,
  createAutoSyncScheduler,
  createDeviceIdentity,
  createPairingCode,
  filterSnapshotByCategories,
  isSyncableSettingKey,
  isTrustedPairedDevice,
  loadDeviceSyncConfig,
  loadOrCreateDeviceIdentity,
  mergeHistoryRecord,
  mergePlaylistRecord,
  mergeProfileRecord,
  mergeSettingsRecords,
  mergeTombstones,
  normalizeDeviceSyncConfig,
  normalizeSyncCategories,
  parsePairingCode,
  renamePairedDevice,
  revokePairedDevice,
  saveDeviceSyncConfig,
  signDeviceChallenge,
  tombstoneBeatsRecord,
  upsertPairedDevice,
  validateSnapshot,
  verifyDeviceSignature
} from '../src/renderer/helpers/deviceSync.js'
import {
  describeDiscoverySupport,
  discoverPeers,
  extractHostCandidates,
  isLanHost,
  parseManualPeerAddress,
  probePeerEndpoint
} from '../src/renderer/helpers/lanDiscovery.js'
import {
  appendSyncLogEntry,
  describeSyncLogEntry,
  loadPreSyncBackup,
  loadSyncLog,
  savePreSyncBackup
} from '../src/renderer/helpers/syncLog.js'
import qrcode from '../src/renderer/helpers/qrcode-generator.mjs'

function fakeStorage() {
  const map = new Map()
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key)
  }
}

const secret = 'A'.repeat(43)
const description = {
  type: 'offer',
  sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'
}

test('encodes and parses a direct WebRTC offer code', async () => {
  const code = await createPairingCode('offer', secret, description)
  const parsed = await parsePairingCode(code, 'offer')
  assert.equal(parsed.kind, 'offer')
  assert.equal(parsed.secret, secret)
  assert.deepEqual(parsed.description, description)
})

test('encodes and parses a direct WebRTC answer code', async () => {
  const answer = { ...description, type: 'answer' }
  const code = await createPairingCode('answer', secret, answer)
  const parsed = await parsePairingCode(code, 'answer')
  assert.equal(parsed.kind, 'answer')
  assert.equal(parsed.secret, secret)
  assert.deepEqual(parsed.description, answer)
})

test('compresses larger ICE descriptions so they fit more easily in QR codes', async () => {
  const longDescription = {
    type: 'offer',
    sdp: 'v=0\r\n' + Array.from({ length: 60 }, (_, index) => {
      return 'a=candidate:1 1 UDP 2122260223 192.168.1.' +
        (index % 200 + 1) + ' ' + (5000 + index) + ' typ host'
    }).join('\r\n')
  }
  const code = await createPairingCode('offer', secret, longDescription)
  assert.match(code, /^tubora2\.offer\.[A-Za-z0-9_-]{43}\.z/u)
  const qr = qrcode(0, 'M')
  qr.addData(code)
  qr.make()
  assert.match(qr.createSvgTag(5, 4, 'Tubora direct pairing'), /<svg/u)
  const parsed = await parsePairingCode(code, 'offer')
  assert.deepEqual(parsed.description, longDescription)
})

test('rejects malformed, wrong-role and legacy relay pairing codes', async () => {
  await assert.rejects(parsePairingCode('not-a-pairing-code'), /valid Tubora device pairing/)
  await assert.rejects(parsePairingCode('tubora1.12345678901234567890.A'), /valid Tubora device pairing/)
  const offer = await createPairingCode('offer', secret, description)
  await assert.rejects(parsePairingCode(offer, 'answer'), /valid Tubora device pairing/)
})

test('rejects a damaged WebRTC description', async () => {
  const offer = await createPairingCode('offer', secret, description)
  const damaged = offer.slice(0, -3) + '!!!'
  await assert.rejects(parsePairingCode(damaged, 'offer'))
})

test('merges subscriptions from both devices and prefers the newer profile fields', () => {
  const local = {
    _id: 'main',
    name: 'Local name',
    subscriptions: [
      { id: 'channel-a', name: 'Local A' },
      { id: 'channel-shared', name: 'Local shared' }
    ]
  }
  const incoming = {
    _id: 'main',
    name: 'Incoming name',
    subscriptions: [
      { id: 'channel-shared', name: 'Incoming shared' },
      { id: 'channel-b', name: 'Incoming B' }
    ]
  }

  const merged = mergeProfileRecord(local, incoming, true)
  assert.equal(merged.name, 'Incoming name')
  assert.deepEqual(merged.subscriptions, [
    { id: 'channel-a', name: 'Local A' },
    { id: 'channel-shared', name: 'Incoming shared' },
    { id: 'channel-b', name: 'Incoming B' }
  ])
})

test('merges playlist additions without duplicating videos', () => {
  const local = {
    _id: 'favorites',
    playlistName: 'Local title',
    videos: [{ videoId: 'video-a' }, { videoId: 'video-shared', title: 'Local copy' }]
  }
  const incoming = {
    _id: 'favorites',
    playlistName: 'Incoming title',
    videos: [{ videoId: 'video-shared', title: 'Incoming copy' }, { videoId: 'video-b' }]
  }

  const merged = mergePlaylistRecord(local, incoming, true)
  assert.equal(merged.playlistName, 'Incoming title')
  assert.deepEqual(merged.videos, [
    { videoId: 'video-shared', title: 'Incoming copy' },
    { videoId: 'video-b' },
    { videoId: 'video-a' }
  ])
})

test('renders a direct pairing payload as a QR code', async () => {
  const code = await createPairingCode('offer', secret, description)
  const qr = qrcode(0, 'M')
  qr.addData(code)
  qr.make()
  assert.ok(qr.getModuleCount() >= 21)
  assert.match(qr.createSvgTag(5, 4, 'Tubora direct pairing'), /<svg/u)
})

test('pairing code carries the persistent device identity, old codes still parse', async () => {
  const identity = await createDeviceIdentity('Oliver laptop')
  const code = await createPairingCode('offer', secret, description, identity)
  const parsed = await parsePairingCode(code, 'offer')
  assert.equal(parsed.identity.deviceId, identity.deviceId)
  assert.equal(parsed.identity.name, 'Oliver laptop')
  assert.deepEqual(parsed.identity.publicKeyJwk.x, identity.publicKeyJwk.x)

  const legacy = await parsePairingCode(
    await createPairingCode('offer', secret, description), 'offer')
  assert.equal(legacy.identity, null)
})

test('device identity persists across loads and signs verifiable challenges', async () => {
  const storage = fakeStorage()
  storage.setItem('tubora-device-id', 'legacy-device-id')
  const first = await loadOrCreateDeviceIdentity({ storage, name: 'Phone' })
  assert.equal(first.deviceId, 'legacy-device-id')
  const second = await loadOrCreateDeviceIdentity({ storage })
  assert.equal(second.deviceId, first.deviceId)
  assert.deepEqual(second.publicKeyJwk, first.publicKeyJwk)

  const signature = await signDeviceChallenge(first, 'tubora-hello:nonce:legacy-device-id')
  assert.equal(
    await verifyDeviceSignature(first.publicKeyJwk, 'tubora-hello:nonce:legacy-device-id', signature),
    true
  )
  assert.equal(
    await verifyDeviceSignature(first.publicKeyJwk, 'tubora-hello:other:legacy-device-id', signature),
    false
  )
  const impostor = await createDeviceIdentity('Impostor')
  assert.equal(
    await verifyDeviceSignature(impostor.publicKeyJwk, 'tubora-hello:nonce:legacy-device-id', signature),
    false
  )
})

test('paired device registry supports rename, revoke and re-pair', async () => {
  const identity = await createDeviceIdentity('Tablet')
  let devices = upsertPairedDevice([], {
    deviceId: identity.deviceId,
    name: 'Tablet',
    publicKeyJwk: identity.publicKeyJwk
  }, 1000)
  assert.equal(isTrustedPairedDevice(devices, identity.deviceId, identity.publicKeyJwk), true)

  devices = renamePairedDevice(devices, identity.deviceId, 'Kitchen tablet', 2000)
  // A reconnect reporting the original name must not undo the rename.
  devices = upsertPairedDevice(devices, {
    deviceId: identity.deviceId,
    name: 'Tablet',
    publicKeyJwk: identity.publicKeyJwk,
    lastSyncAt: 3000
  }, 3000)
  assert.equal(devices[0].name, 'Kitchen tablet')
  assert.equal(devices[0].lastSyncAt, 3000)
  assert.equal(devices[0].pairedAt, 1000)

  devices = revokePairedDevice(devices, identity.deviceId, 4000)
  assert.equal(isTrustedPairedDevice(devices, identity.deviceId, identity.publicKeyJwk), false)

  // Fresh QR re-pairing clears the revocation.
  devices = upsertPairedDevice(devices, {
    deviceId: identity.deviceId,
    name: 'Tablet',
    publicKeyJwk: identity.publicKeyJwk
  }, 5000)
  assert.equal(isTrustedPairedDevice(devices, identity.deviceId, identity.publicKeyJwk), true)

  // A different key for the same device id is never trusted.
  const other = await createDeviceIdentity('Other')
  assert.equal(isTrustedPairedDevice(devices, identity.deviceId, other.publicKeyJwk), false)
})

test('sync categories default library on, settings opt-in, and filter snapshots', () => {
  assert.deepEqual(normalizeSyncCategories(null), {
    subscriptions: true,
    playlists: true,
    history: true,
    settings: false,
    sponsorBlockDeArrow: false
  })
  assert.equal(isSyncableSettingKey('theme', {}), false)
  assert.equal(isSyncableSettingKey('theme', { settings: true }), true)
  assert.equal(isSyncableSettingKey('useSponsorBlock', { settings: true }), false)
  assert.equal(isSyncableSettingKey('useSponsorBlock', { sponsorBlockDeArrow: true }), true)
  assert.equal(isSyncableSettingKey('useDeArrowTitles', { sponsorBlockDeArrow: true }), true)
  // Secrets and sync config never sync, whatever is enabled.
  assert.equal(isSyncableSettingKey('settingsPassword', { settings: true }), false)
  assert.equal(isSyncableSettingKey('deviceSyncTurnCredential', { settings: true }), false)

  const snapshot = {
    profiles: [{ _id: 'main' }],
    playlists: [{ _id: 'favorites' }],
    history: [{ videoId: 'v1' }],
    searchHistory: [{ _id: 'cats' }],
    settings: [
      { _id: 'theme', value: 'dark' },
      { _id: 'useSponsorBlock', value: true }
    ],
    tombstones: [
      { key: 'history:v2', collection: 'history', id: 'v2', deletedAt: 1 },
      { key: 'playlists:p1', collection: 'playlists', id: 'p1', deletedAt: 1 }
    ]
  }
  const filtered = filterSnapshotByCategories(snapshot, { playlists: false })
  assert.deepEqual(filtered.playlists, [])
  assert.equal(filtered.profiles.length, 1)
  assert.deepEqual(filtered.settings, [])
  assert.deepEqual(filtered.tombstones.map(item => item.collection), ['history'])
})

test('per-record versions resolve last-writer-wins with device-id tiebreak', () => {
  assert.ok(compareRecordVersions(
    { updatedAt: 200, deviceId: 'a' }, { updatedAt: 100, deviceId: 'z' }) > 0)
  assert.ok(compareRecordVersions(
    { updatedAt: 100, deviceId: 'b' }, { updatedAt: 100, deviceId: 'a' }) > 0)
  assert.equal(compareRecordVersions(
    { updatedAt: 100, deviceId: 'a' }, { updatedAt: 100, deviceId: 'a' }), 0)

  const local = { videoId: 'v1', watchProgress: 10, timeWatched: 1000 }
  const incoming = { videoId: 'v1', watchProgress: 55, timeWatched: 2000 }
  assert.equal(mergeHistoryRecord(local, incoming).watchProgress, 55)
  assert.equal(mergeHistoryRecord(incoming, local).watchProgress, 55)
})

test('settings merge is per-key last-writer-wins and respects categories', () => {
  const { settings, changedKeys } = mergeSettingsRecords(
    [{ _id: 'theme', value: 'light' }, { _id: 'region', value: 'GB' }],
    [{ _id: 'theme', value: 'dark' }, { _id: 'region', value: 'US' },
      { _id: 'useSponsorBlock', value: true }],
    {
      categories: { settings: true },
      localMeta: { theme: { updatedAt: 500, deviceId: 'a' } },
      incomingMeta: { theme: { updatedAt: 100, deviceId: 'b' } },
      incomingUpdatedAt: 1000,
      incomingDeviceId: 'b',
      localUpdatedAt: 0,
      localDeviceId: 'a'
    }
  )
  const byId = Object.fromEntries(settings.map(setting => [setting._id, setting.value]))
  assert.equal(byId.theme, 'light') // newer local meta wins
  assert.equal(byId.region, 'US') // snapshot-level fallback wins
  assert.equal(byId.useSponsorBlock, undefined) // category off
  assert.deepEqual(changedKeys, ['region'])
})

test('tombstones union, keep newest, and lose to re-added records', () => {
  const merged = mergeTombstones(
    [{ key: 'history:v1', collection: 'history', id: 'v1', deletedAt: 100 }],
    [
      { key: 'history:v1', collection: 'history', id: 'v1', deletedAt: 300 },
      { key: 'history:v2', collection: 'history', id: 'v2', deletedAt: 200 },
      { key: 'bad', collection: 'history' }
    ]
  )
  assert.deepEqual(merged.map(item => [item.id, item.deletedAt]), [['v2', 200], ['v1', 300]])

  const tombstone = { key: 'history:v1', collection: 'history', id: 'v1', deletedAt: 300 }
  assert.equal(tombstoneBeatsRecord(tombstone, { _sync: { updatedAt: 200, deviceId: 'a' } }), true)
  // Re-watched after the deletion: record survives.
  assert.equal(tombstoneBeatsRecord(tombstone, { _sync: { updatedAt: 400, deviceId: 'a' } }), false)
})

test('profile and playlist union respects deletion tombstones', () => {
  const profile = mergeProfileRecord(
    { _id: 'main', subscriptions: [{ id: 'a' }, { id: 'gone' }] },
    { _id: 'main', subscriptions: [{ id: 'b' }, { id: 'gone' }] },
    true,
    { deletedSubscriptionIds: new Set(['gone']) }
  )
  assert.deepEqual(profile.subscriptions.map(channel => channel.id), ['a', 'b'])

  const playlist = mergePlaylistRecord(
    { _id: 'p', videos: [{ videoId: 'v1' }, { videoId: 'v2', playlistItemId: 'item-2' }] },
    { _id: 'p', videos: [{ videoId: 'v2', playlistItemId: 'item-2' }, { videoId: 'v3' }] },
    true,
    { deletedPlaylistItemIds: new Set(['item-2']) }
  )
  assert.deepEqual(playlist.videos.map(video => video.videoId), ['v3', 'v1'])
})

test('snapshot validation accepts v1 and v2, rejects junk', () => {
  const base = {
    format: 'tubora-device-library',
    deviceId: 'device-a',
    createdAt: new Date(1000).toISOString()
  }
  assert.deepEqual(validateSnapshot({ ...base, version: 1 }).profiles, [])
  assert.equal(validateSnapshot({ ...base, version: 2, profiles: [] }).version, 2)
  assert.throws(() => validateSnapshot({ ...base, version: 3 }), /unsupported/)
  assert.throws(() => validateSnapshot({ ...base, version: 2, history: 'nope' }), /invalid history/)
})

test('ICE servers are LAN-only by default, user relay is opt-in and validated', () => {
  assert.deepEqual(buildIceServers({}), [])
  assert.deepEqual(buildIceServers({ stunUrl: 'stun:relay.example.com:3478' }),
    [{ urls: 'stun:relay.example.com:3478' }])
  assert.deepEqual(buildIceServers({
    turnUrl: 'turn:relay.example.com:3478',
    turnUsername: 'oliver',
    turnCredential: 'secret'
  }), [{ urls: 'turn:relay.example.com:3478', username: 'oliver', credential: 'secret' }])
  assert.throws(() => buildIceServers({ turnUrl: 'turn:relay.example.com:3478' }), /TURN/)
  assert.throws(() => buildIceServers({ stunUrl: 'https://example.com' }), /STUN/)
})

test('device sync config normalizes, clamps and round-trips', () => {
  const storage = fakeStorage()
  const config = normalizeDeviceSyncConfig({
    intervalMinutes: 99999,
    categories: { settings: true, bogus: true },
    turnUrl: 'turn:relay.example.com:3478'
  })
  assert.equal(config.intervalMinutes, 1440)
  assert.equal(config.categories.settings, true)
  assert.equal(config.categories.subscriptions, true)
  saveDeviceSyncConfig(config, storage)
  assert.deepEqual(loadDeviceSyncConfig(storage), config)
  assert.equal(loadDeviceSyncConfig(fakeStorage()).autoSync, true)
})

test('auto-sync scheduler triggers on interval, online and visible', async () => {
  const listeners = { document: new Map(), window: new Map() }
  const fakeTarget = store => ({
    hidden: false,
    addEventListener: (name, fn) => store.set(name, fn),
    removeEventListener: name => store.delete(name)
  })
  let intervalCallback = null
  const reasons = []
  const scheduler = createAutoSyncScheduler({
    intervalMs: 60_000,
    sync: async reason => { reasons.push(reason) },
    isConnected: () => true,
    document: fakeTarget(listeners.document),
    window: fakeTarget(listeners.window),
    setInterval: callback => { intervalCallback = callback; return 1 },
    clearInterval: () => {}
  })
  scheduler.start()
  const tick = () => new Promise(resolve => setImmediate(resolve))
  intervalCallback()
  await tick()
  listeners.window.get('online')()
  await tick()
  listeners.document.get('visibilitychange')()
  await tick()
  assert.deepEqual(reasons, ['interval', 'online', 'visible'])
  scheduler.stop()
  assert.equal(listeners.window.size, 0)
  assert.equal(scheduler.isRunning, false)
})

test('LAN discovery parses manual addresses and rejects public hosts', () => {
  assert.deepEqual(parseManualPeerAddress('192.168.1.20'),
    { host: '192.168.1.20', port: 47821, address: '192.168.1.20:47821' })
  assert.equal(parseManualPeerAddress('http://10.0.0.5:9000/').port, 9000)
  assert.equal(parseManualPeerAddress('my-laptop.local').host, 'my-laptop.local')
  assert.equal(parseManualPeerAddress('8.8.8.8'), null)
  assert.equal(parseManualPeerAddress('example.com'), null)
  assert.equal(parseManualPeerAddress('192.168.1.20:notaport'), null)
  assert.equal(isLanHost('172.16.0.9'), true)
  assert.equal(isLanHost('172.32.0.9'), false)
})

test('host candidates are extracted from SDP, LAN addresses first', () => {
  const sdp = [
    'v=0',
    'a=candidate:1 1 udp 2122260223 abc123.local 5000 typ host',
    'a=candidate:2 1 udp 2122260223 192.168.1.20 5001 typ host',
    'a=candidate:3 1 udp 1686052607 203.0.113.7 5002 typ srflx',
    'a=candidate:4 1 udp 2122260223 192.168.1.20 5003 typ host'
  ].join('\r\n')
  assert.deepEqual(extractHostCandidates(sdp), ['192.168.1.20', 'abc123.local'])
})

test('peer probing and discovery fail soft and merge strategies', async () => {
  const fetchImpl = async url => {
    if (url.includes('192.168.1.20')) {
      return { ok: true, json: async () => ({ app: 'tubora', deviceId: 'phone', name: 'Phone' }) }
    }
    throw new Error('unreachable')
  }
  assert.equal((await probePeerEndpoint({ host: '192.168.1.20', port: 47821 }, { fetchImpl })).deviceId, 'phone')
  assert.equal(await probePeerEndpoint({ host: '192.168.1.99', port: 47821 }, { fetchImpl }), null)

  const peers = await discoverPeers({
    manualAddresses: ['192.168.1.20', '192.168.1.99', '8.8.8.8'],
    nativeBridge: {
      discoverPeers: async () => [{ deviceId: 'phone', name: 'Phone', address: '192.168.1.20', port: 47821 }]
    },
    fetchImpl
  })
  assert.equal(peers.length, 1)
  assert.equal(peers[0].via, 'mdns') // native result preferred over probe

  assert.equal(describeDiscoverySupport({}).nativeMdns, false)
  assert.match(describeDiscoverySupport({}).summary, /manual IP/)
  assert.equal(describeDiscoverySupport({
    tuboraNativeSync: { discoverPeers: async () => [] }
  }).nativeMdns, true)
})

test('sync log caps entries and backup round-trips for undo', () => {
  const storage = fakeStorage()
  for (let index = 0; index < 205; index++) {
    appendSyncLogEntry({ at: index, direction: 'received', result: 'ok', counts: { history: 1 } }, storage)
  }
  const log = loadSyncLog(storage)
  assert.equal(log.length, 200)
  assert.equal(log[0].at, 5)
  assert.match(describeSyncLogEntry({ ...log[0], peerName: 'Phone', backupSaved: true }), /undo available/)

  const snapshot = { format: 'tubora-device-library', version: 2, profiles: [] }
  assert.equal(savePreSyncBackup(snapshot, { peerName: 'Phone' }, storage), true)
  assert.deepEqual(loadPreSyncBackup(storage).snapshot, snapshot)
  // Oversized libraries get no backup rather than a truncated one.
  const huge = { blob: 'x'.repeat(3 * 1024 * 1024) }
  assert.equal(savePreSyncBackup(huge, {}, storage), false)
})
