const encoder = new TextEncoder()
const decoder = new TextDecoder()
const CHUNK_SIZE = 24 * 1024
const MAX_TRANSFER_BYTES = 25 * 1024 * 1024
const MAX_CHUNKS = Math.ceil(MAX_TRANSFER_BYTES / CHUNK_SIZE)

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Merge two copies of a profile. Scalar fields are last-writer-wins
 * (decided by `incomingWins`, or by per-record `_sync` versions when
 * `options.localVersion`/`options.incomingVersion` are given);
 * subscriptions are unioned, minus any channel id in
 * `options.deletedSubscriptionIds` (deletion tombstones win over union).
 */
export function mergeProfileRecord(localProfile, incomingProfile, incomingWins, options = {}) {
  const wins = options.localVersion && options.incomingVersion
    ? compareRecordVersions(options.incomingVersion, options.localVersion) > 0
    : incomingWins
  const preferred = wins ? incomingProfile : localProfile
  const fallback = wins ? localProfile : incomingProfile
  const deleted = options.deletedSubscriptionIds || new Set()
  const subscriptions = new Map()

  for (const channel of Array.isArray(fallback.subscriptions) ? fallback.subscriptions : []) {
    if (isPlainRecord(channel) && typeof channel.id === 'string' && !deleted.has(channel.id)) {
      subscriptions.set(channel.id, channel)
    }
  }

  for (const channel of Array.isArray(preferred.subscriptions) ? preferred.subscriptions : []) {
    if (isPlainRecord(channel) && typeof channel.id === 'string' && !deleted.has(channel.id)) {
      subscriptions.set(channel.id, channel)
    }
  }

  return {
    ...fallback,
    ...preferred,
    subscriptions: [...subscriptions.values()]
  }
}

/**
 * Merge two copies of a playlist. Same conflict rules as profiles:
 * last-writer-wins for scalar fields/order, union for items, minus
 * `options.deletedVideoIds` / `options.deletedPlaylistItemIds` tombstones.
 */
export function mergePlaylistRecord(localPlaylist, incomingPlaylist, incomingWins, options = {}) {
  const wins = options.localVersion && options.incomingVersion
    ? compareRecordVersions(options.incomingVersion, options.localVersion) > 0
    : incomingWins
  const preferred = wins ? incomingPlaylist : localPlaylist
  const fallback = wins ? localPlaylist : incomingPlaylist
  const deletedVideos = options.deletedVideoIds || new Set()
  const deletedItems = options.deletedPlaylistItemIds || new Set()
  const isDeleted = video => deletedVideos.has(video.videoId) ||
    (typeof video.playlistItemId === 'string' && deletedItems.has(video.playlistItemId))
  const videos = []
  const videoIds = new Set()

  for (const video of Array.isArray(preferred.videos) ? preferred.videos : []) {
    if (!isPlainRecord(video) || typeof video.videoId !== 'string' || videoIds.has(video.videoId) || isDeleted(video)) {
      continue
    }
    videos.push(video)
    videoIds.add(video.videoId)
  }

  for (const video of Array.isArray(fallback.videos) ? fallback.videos : []) {
    if (!isPlainRecord(video) || typeof video.videoId !== 'string' || videoIds.has(video.videoId) || isDeleted(video)) {
      continue
    }
    videos.push(video)
    videoIds.add(video.videoId)
  }

  return {
    ...fallback,
    ...preferred,
    videos
  }
}

function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length))
}

function encodeBase64Url(bytes) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)

  return btoa(binary)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')
}

function decodeBase64Url(value) {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/')
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')
  const binary = atob(padded)
  return Uint8Array.from(binary, character => character.charCodeAt(0))
}

async function transformBytes(bytes, Transform, maxOutput = Number.POSITIVE_INFINITY) {
  const stream = new Transform('deflate')
  const writer = stream.writable.getWriter()
  const writePromise = (async () => {
    await writer.write(bytes)
    await writer.close()
  })()
  const reader = stream.readable.getReader()
  const chunks = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxOutput) {
      await reader.cancel()
      throw new Error('The pairing description expands beyond the allowed size.')
    }
    chunks.push(value)
  }
  await writePromise
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}

/**
 * Create a pairing code. `identity` (optional) embeds this device's
 * persistent public identity ({ deviceId, name, publicKeyJwk }) so the
 * other device can remember it after this first QR pairing and recognise
 * it on later reconnects without another scan. Codes without an identity
 * (older Tubora versions) still parse; they just pair ephemerally.
 */
export async function createPairingCode(kind, secret, description, identity) {
  const payloadObject = {
    type: kind,
    sdp: description.sdp
  }
  if (isPlainRecord(identity) && typeof identity.deviceId === 'string' &&
      isPlainRecord(identity.publicKeyJwk)) {
    payloadObject.identity = {
      deviceId: identity.deviceId,
      name: typeof identity.name === 'string' ? identity.name.slice(0, 80) : 'Tubora device',
      publicKeyJwk: identity.publicKeyJwk
    }
  }
  const raw = encoder.encode(JSON.stringify(payloadObject))
  let payload = raw
  let prefix = 'j'

  if (typeof CompressionStream === 'function') {
    try {
      const compressed = await transformBytes(raw, CompressionStream)
      if (compressed.length < raw.length) {
        payload = compressed
        prefix = 'z'
      }
    } catch {
      // Uncompressed pairing codes remain supported on older WebViews.
    }
  }

  return 'tubora2.' + kind + '.' + secret + '.' + prefix + encodeBase64Url(payload)
}

export async function parsePairingCode(code, expectedKind) {
  const parts = code.trim().split('.')
  if (parts.length !== 4 || parts[0] !== 'tubora2' ||
      !['offer', 'answer'].includes(parts[1]) ||
      (expectedKind && parts[1] !== expectedKind)) {
    throw new Error('That is not a valid Tubora device pairing QR or code.')
  }

  const [, kind, secret, encoded] = parts
  if (encoded.length > 100_000 || !/^[A-Za-z0-9_-]{43}$/u.test(secret) ||
      decodeBase64Url(secret).length !== 32 ||
      !/^[jz][A-Za-z0-9_-]+$/u.test(encoded)) {
    throw new Error('The pairing code is incomplete or invalid.')
  }

  let bytes = decodeBase64Url(encoded.slice(1))
  if (encoded[0] === 'z') {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('This Tubora version cannot read compressed pairing codes. Update Tubora on both devices.')
    }
    bytes = await transformBytes(bytes, DecompressionStream, 64 * 1024)
  }

  if (bytes.length > 64 * 1024) {
    throw new Error('The pairing description is too large.')
  }

  let description
  try {
    description = JSON.parse(decoder.decode(bytes))
  } catch {
    throw new Error('The pairing code contains invalid connection details.')
  }

  if (description.type !== kind || typeof description.sdp !== 'string' ||
      !description.sdp.startsWith('v=0')) {
    throw new Error('The pairing code contains an invalid WebRTC description.')
  }

  const identity = isPlainRecord(description.identity) &&
    typeof description.identity.deviceId === 'string' &&
    description.identity.deviceId.length <= 128 &&
    isPlainRecord(description.identity.publicKeyJwk)
    ? {
        deviceId: description.identity.deviceId,
        name: typeof description.identity.name === 'string'
          ? description.identity.name.slice(0, 80)
          : 'Tubora device',
        publicKeyJwk: description.identity.publicKeyJwk
      }
    : null

  return { kind, secret, description: { type: kind, sdp: description.sdp }, identity }
}

async function waitForIceGathering(peer) {
  if (peer.iceGatheringState === 'complete') return
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup()
      reject(new Error('Network discovery took too long. Check your connection and try pairing again.'))
    }, 25_000)
    const cleanup = () => {
      clearTimeout(timeout)
      peer.removeEventListener('icegatheringstatechange', onStateChange)
    }
    const onStateChange = () => {
      if (peer.iceGatheringState === 'complete') {
        cleanup()
        resolve()
      }
    }
    peer.addEventListener('icegatheringstatechange', onStateChange)
    onStateChange()
  })
}

function waitForChannelBuffer(channel) {
  if (channel.readyState !== 'open') {
    return Promise.reject(new Error('The secure device connection is closed.'))
  }
  if (channel.bufferedAmount < 512 * 1024) return Promise.resolve()

  channel.bufferedAmountLowThreshold = 256 * 1024
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup()
      reject(new Error('The device connection stalled while sending library data.'))
    }, 15_000)
    const cleanup = () => {
      clearTimeout(timeout)
      channel.removeEventListener('bufferedamountlow', onLow)
      channel.removeEventListener('close', onClose)
    }
    const onLow = () => {
      cleanup()
      resolve()
    }
    const onClose = () => {
      cleanup()
      reject(new Error('The device connection closed while sending library data.'))
    }

    channel.addEventListener('bufferedamountlow', onLow)
    channel.addEventListener('close', onClose)
    if (channel.readyState !== 'open') {
      onClose()
    } else if (channel.bufferedAmount < 512 * 1024) {
      onLow()
    }
  })
}

/**
 * Establishes a peer-to-peer encrypted library transfer using an offline QR/code
 * offer and answer exchange. No signalling server is contacted.
 *
 * LAN-first: by default NO STUN/TURN server is contacted at all — host
 * candidates are enough on the same network and nothing about the sync
 * leaves the LAN. A user who runs their own relay can configure
 * `stunUrl`/`turnUrl` (+ username/credential); Tubora ships no hosted
 * relay and never falls back to a third-party one.
 *
 * Persistent identity: pass `identity` (from loadOrCreateDeviceIdentity)
 * and the pairing code carries the public key; once the data channel
 * opens, both sides exchange a signed hello so each can verify the other
 * still holds the paired private key. `onPeerIdentified(peer)` fires with
 * `{ deviceId, name, publicKeyJwk, verified, trusted }`. With
 * `requireTrustedPeer: true` (auto-reconnect sessions) an unknown or
 * revoked peer is disconnected before any library data moves; without it
 * (first QR pairing) an unknown peer is reported so the caller can save
 * it to the paired-device list. Peers on old Tubora versions send no
 * hello: after a short wait the transfer proceeds unverified unless
 * `requireTrustedPeer` is set.
 *
 * @param {{
 *   role: 'host' | 'guest',
 *   pairingCode?: string,
 *   identity?: object,
 *   pairedDevices?: Array<object>,
 *   requireTrustedPeer?: boolean,
 *   onPeerIdentified?: (peer: object) => void,
 *   stunUrl?: string,
 *   turnUrl?: string,
 *   turnUsername?: string,
 *   turnCredential?: string,
 *   relayOnly?: boolean,
 *   getSnapshot: () => Promise<object>,
 *   applySnapshot: (snapshot: object) => Promise<void>,
 *   onStatus?: (message: string) => void
 * }} options
 */
export async function startDeviceTransfer(options) {
  const role = options.role
  if (!['host', 'guest'].includes(role)) {
    throw new Error('Choose whether this device is creating or joining a pairing.')
  }

  const parsedOffer = role === 'guest'
    ? await parsePairingCode(options.pairingCode || '', 'offer')
    : null
  const secret = role === 'host'
    ? encodeBase64Url(randomBytes(32))
    : parsedOffer.secret
  const key = await crypto.subtle.importKey(
    'raw',
    decodeBase64Url(secret),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  )

  const iceServers = buildIceServers(options)

  const peer = new RTCPeerConnection({
    iceServers,
    ...(options.relayOnly && iceServers.length > 0
      ? { iceTransportPolicy: 'relay' }
      : {})
  })
  let channel
  let sendingSnapshot = false
  let sendQueue = Promise.resolve()
  let currentTransfer = null
  let snapshotQueuedOrSending = false
  const transfers = new Map()
  const pendingAcks = new Map()
  const status = (message) => options.onStatus?.(message)

  // --- Persistent-identity handshake (see options doc above) ---
  const identity = isPlainRecord(options.identity) ? options.identity : null
  const pairedDevices = Array.isArray(options.pairedDevices) ? options.pairedDevices : []
  // Identity the peer claimed in its QR pairing code, if any. The hello
  // signature must match this key (or an already-paired key) to be trusted.
  let claimedPeerIdentity = role === 'guest' ? parsedOffer.identity : null
  let peerInfo = null
  let handshakeDone = !identity
  let handshakeTimer = null
  const ownNonce = encodeBase64Url(randomBytes(18))

  function finishHandshake(peer) {
    if (handshakeDone) return
    handshakeDone = true
    if (handshakeTimer) clearTimeout(handshakeTimer)
    peerInfo = peer
    if (peer) options.onPeerIdentified?.(peer)
    if (channel?.readyState === 'open') {
      queueSnapshot(channel).catch(error => status(error.message))
    }
  }

  function rejectPeer(message) {
    status(message)
    if (handshakeTimer) clearTimeout(handshakeTimer)
    channel?.close()
    peer.close()
  }

  async function handleHello(message) {
    if (!identity) return
    if (typeof message.deviceId !== 'string' || !isPlainRecord(message.publicKeyJwk) ||
        typeof message.nonce !== 'string') {
      if (options.requireTrustedPeer) rejectPeer('The other device did not identify itself. Disconnecting.')
      return
    }
    const claimed = {
      deviceId: message.deviceId,
      name: typeof message.name === 'string' ? message.name.slice(0, 80) : 'Tubora device',
      publicKeyJwk: message.publicKeyJwk
    }
    // The key in the hello must be the key from the QR code or the key we
    // already have paired for this device id — otherwise a different
    // device is answering than the one that was paired.
    const expectedKey = claimedPeerIdentity?.deviceId === claimed.deviceId
      ? claimedPeerIdentity.publicKeyJwk
      : pairedDevices.find(device => device.deviceId === claimed.deviceId)?.publicKeyJwk
    if (expectedKey && !publicKeysEqual(expectedKey, claimed.publicKeyJwk)) {
      rejectPeer('The other device presented a different identity key than the one paired. Disconnecting.')
      return
    }
    const trusted = isTrustedPairedDevice(pairedDevices, claimed.deviceId, claimed.publicKeyJwk)
    const revoked = pairedDevices.some(device =>
      device.deviceId === claimed.deviceId && device.revokedAt)
    if (revoked || (options.requireTrustedPeer && !trusted &&
        claimedPeerIdentity?.deviceId !== claimed.deviceId)) {
      rejectPeer(revoked
        ? 'That device was revoked on this device. Pair again with a fresh QR code to re-add it.'
        : 'That device is not paired with this device. Pair with a QR code first.')
      return
    }
    peerInfo = { ...claimed, trusted, verified: false }
    // Prove we hold our private key by signing the peer's nonce.
    try {
      const signature = await signDeviceChallenge(identity, 'tubora-hello:' + message.nonce + ':' + identity.deviceId)
      channel?.send(JSON.stringify({ type: 'hello-ack', deviceId: identity.deviceId, signature }))
    } catch {
      // Signing failure leaves the peer to time out / reject us.
    }
  }

  async function handleHelloAck(message) {
    if (!identity || handshakeDone) return
    if (!peerInfo || message.deviceId !== peerInfo.deviceId ||
        typeof message.signature !== 'string') {
      if (options.requireTrustedPeer) rejectPeer('The other device failed identity verification. Disconnecting.')
      return
    }
    const verified = await verifyDeviceSignature(
      peerInfo.publicKeyJwk,
      'tubora-hello:' + ownNonce + ':' + peerInfo.deviceId,
      message.signature
    )
    if (!verified) {
      rejectPeer('The other device could not prove its paired identity. Disconnecting.')
      return
    }
    status('Paired device identity verified: ' + peerInfo.name + '.')
    finishHandshake({ ...peerInfo, verified: true })
  }

  async function sendSnapshot(dataChannel) {
    if (sendingSnapshot) throw new Error('A device library transfer is already in progress.')
    if (dataChannel?.readyState !== 'open') throw new Error('The secure device connection is not ready.')

    sendingSnapshot = true
    try {
      const snapshot = await options.getSnapshot()
      const bytes = encoder.encode(JSON.stringify(snapshot))
      if (bytes.byteLength > MAX_TRANSFER_BYTES) {
        throw new Error('This library is too large for one device transfer (25 MB limit).')
      }

      const count = Math.max(1, Math.ceil(bytes.byteLength / CHUNK_SIZE))
      if (count > MAX_CHUNKS) throw new Error('The device transfer contains too much data.')
      const transferId = encodeBase64Url(randomBytes(9))
      let resolveCompletion
      let rejectCompletion
      const completion = new Promise((resolve, reject) => {
        resolveCompletion = resolve
        rejectCompletion = reject
      })
      const completionTimer = setTimeout(() => {
        pendingAcks.delete(transferId)
        rejectCompletion(new Error('The other device did not confirm the library merge in time.'))
      }, 120_000)
      pendingAcks.set(transferId, {
        resolve: () => {
          clearTimeout(completionTimer)
          resolveCompletion()
        },
        reject: error => {
          clearTimeout(completionTimer)
          rejectCompletion(error)
        }
      })
      status('Encrypting and sending this device library…')

      try {
        for (let index = 0; index < count; index += 1) {
          if (dataChannel.readyState !== 'open') throw new Error('The device connection closed during transfer.')
          const part = bytes.slice(index * CHUNK_SIZE, Math.min((index + 1) * CHUNK_SIZE, bytes.byteLength))
          const iv = randomBytes(12)
          const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, part)
          await waitForChannelBuffer(dataChannel)
          dataChannel.send(JSON.stringify({
            type: 'chunk',
            transferId,
            index,
            count,
            iv: encodeBase64Url(iv),
            data: encodeBase64Url(new Uint8Array(encrypted))
          }))
        }
        status('Encrypted library sent. Waiting for the other device to finish merging…')
        await completion
      } catch (error) {
        const pending = pendingAcks.get(transferId)
        if (pending) {
          clearTimeout(completionTimer)
          pendingAcks.delete(transferId)
        }
        throw error
      }
    } finally {
      sendingSnapshot = false
    }
  }

  async function receiveChunk(message) {
    if (options.requireTrustedPeer && identity && !handshakeDone) {
      throw new Error('Library data arrived before the paired device identity was verified.')
    }
    if (typeof message.transferId !== 'string' ||
        !Number.isInteger(message.index) ||
        !Number.isInteger(message.count) ||
        message.count < 1 || message.count > MAX_CHUNKS ||
        message.index < 0 || message.index >= message.count) {
      throw new Error('The other device sent an invalid transfer chunk.')
    }
    if (typeof message.iv !== 'string' || message.iv.length !== 16 ||
        typeof message.data !== 'string' ||
        message.data.length > Math.ceil(((CHUNK_SIZE + 16) * 4) / 3)) {
      throw new Error('The other device sent an oversized or malformed transfer chunk.')
    }

    let transfer = transfers.get(message.transferId)
    if (!transfer) {
      if (transfers.size > 0) throw new Error('A second library transfer arrived before the first one finished.')
      transfer = { count: message.count, chunks: new Map() }
      transfers.set(message.transferId, transfer)
    }
    if (transfer.count !== message.count || transfer.chunks.has(message.index)) return

    const iv = decodeBase64Url(message.iv)
    const encrypted = decodeBase64Url(message.data)
    if (iv.byteLength !== 12 || encrypted.byteLength < 16 ||
        encrypted.byteLength > CHUNK_SIZE + 16 ||
        (message.index < message.count - 1 && encrypted.byteLength !== CHUNK_SIZE + 16)) {
      throw new Error('The other device sent a transfer chunk with an invalid size.')
    }

    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, encrypted)
    transfer.chunks.set(message.index, new Uint8Array(decrypted))
    status('Receiving encrypted library (' + transfer.chunks.size + '/' + transfer.count + ')…')
    if (transfer.chunks.size !== transfer.count) return

    let totalBytes = 0
    const ordered = []
    for (let index = 0; index < transfer.count; index += 1) {
      const chunk = transfer.chunks.get(index)
      if (!chunk) return
      totalBytes += chunk.byteLength
      if (totalBytes > MAX_TRANSFER_BYTES) throw new Error('The incoming library exceeds the 25 MB transfer limit.')
      ordered.push(chunk)
    }

    const combined = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of ordered) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    const snapshot = JSON.parse(decoder.decode(combined))
    await options.applySnapshot(snapshot)
    transfers.delete(message.transferId)
    if (channel?.readyState === 'open') {
      channel.send(JSON.stringify({ type: 'complete', transferId: message.transferId }))
    }
    status('Library merged successfully. Reload Tubora to see all imported changes.')
  }

  function queueSnapshot(dataChannel) {
    if (snapshotQueuedOrSending) return currentTransfer
    snapshotQueuedOrSending = true
    const queuedTransfer = sendQueue.then(() => sendSnapshot(dataChannel))
    currentTransfer = queuedTransfer
    sendQueue = queuedTransfer.catch(() => {}).finally(() => {
      snapshotQueuedOrSending = false
      currentTransfer = null
    })
    return queuedTransfer
  }

  function configureDataChannel(dataChannel) {
    channel = dataChannel
    channel.onopen = () => {
      status('Direct device connection established securely. Syncing libraries…')
      if (identity) {
        channel.send(JSON.stringify({
          type: 'hello',
          deviceId: identity.deviceId,
          name: identity.name,
          publicKeyJwk: identity.publicKeyJwk,
          nonce: ownNonce
        }))
        // Old Tubora versions never answer the hello. Proceed unverified
        // for a QR pairing (the QR secret already authenticated the
        // session); refuse for trusted-only reconnects.
        handshakeTimer = setTimeout(() => {
          if (options.requireTrustedPeer) {
            rejectPeer('The other device did not verify its paired identity in time. Disconnecting.')
          } else {
            status('The other device did not send a persistent identity (older Tubora?). Syncing this once without remembering it.')
            finishHandshake(peerInfo)
          }
        }, 8000)
      } else {
        queueSnapshot(channel).catch(error => status(error.message))
      }
    }
    channel.onmessage = (event) => {
      if (typeof event.data !== 'string' || event.data.length > 48 * 1024) {
        status('Received an oversized or invalid device transfer message.')
        return
      }
      try {
        const message = JSON.parse(event.data)
        if (message.type === 'hello') {
          handleHello(message).catch(error => status(error.message))
        } else if (message.type === 'hello-ack') {
          handleHelloAck(message).catch(error => status(error.message))
        } else if (message.type === 'chunk') {
          receiveChunk(message).catch(error => {
            if (typeof message.transferId === 'string') transfers.delete(message.transferId)
            if (typeof message.transferId === 'string' && channel?.readyState === 'open') {
              channel.send(JSON.stringify({
                type: 'transfer-error',
                transferId: message.transferId,
                error: error instanceof Error ? error.message.slice(0, 500) : 'The incoming library transfer failed.'
              }))
            }
            status(error.message)
          })
        } else if (message.type === 'sync-request') {
          queueSnapshot(channel).catch(error => status(error.message))
        } else if (message.type === 'complete' && typeof message.transferId === 'string') {
          const pending = pendingAcks.get(message.transferId)
          if (pending) {
            pendingAcks.delete(message.transferId)
            pending.resolve()
          }
          status('The other device finished importing its library.')
        } else if (message.type === 'transfer-error' && typeof message.transferId === 'string') {
          const pending = pendingAcks.get(message.transferId)
          if (pending) {
            pendingAcks.delete(message.transferId)
            pending.reject(new Error(typeof message.error === 'string'
              ? message.error
              : 'The other device could not merge the library.'))
          }
          status(typeof message.error === 'string' ? message.error : 'The other device could not merge the library.')
        }
      } catch {
        status('Received an invalid device transfer message.')
      }
    }
    channel.onerror = () => status('The encrypted device channel reported an error.')
    channel.onclose = () => {
      for (const [transferId, pending] of pendingAcks) {
        pending.reject(new Error('The device connection closed before the library merge was confirmed.'))
        pendingAcks.delete(transferId)
      }
      status('The device data channel closed.')
    }
  }

  peer.onconnectionstatechange = () => {
    if (peer.connectionState === 'connected') {
      status('Peer network path established. Opening the secure device channel…')
    } else if (peer.connectionState === 'failed') {
      status('A direct connection could not be established. This network may require optional TURN configuration.')
    } else if (peer.connectionState === 'disconnected') {
      status('Device connection interrupted.')
    }
  }

  try {
    if (role === 'host') {
      configureDataChannel(peer.createDataChannel('tubora-library-sync', { ordered: true }))
      const offer = await peer.createOffer()
      await peer.setLocalDescription(offer)
      status('Preparing direct connection QR code…')
      await waitForIceGathering(peer)
    } else {
      peer.ondatachannel = event => configureDataChannel(event.channel)
      await peer.setRemoteDescription(new RTCSessionDescription(parsedOffer.description))
      const answer = await peer.createAnswer()
      await peer.setLocalDescription(answer)
      status('Preparing response QR code…')
      await waitForIceGathering(peer)
    }
  } catch (error) {
    peer.close()
    throw error
  }

  const description = peer.localDescription
  const pairingCode = await createPairingCode(
    role === 'host' ? 'offer' : 'answer',
    secret,
    description,
    identity || undefined
  )

  return {
    pairingCode,
    acceptPairingCode: async (code) => {
      if (role !== 'host') throw new Error('Only the device that created the offer can accept the response code.')
      if (peer.signalingState !== 'have-local-offer') {
        throw new Error('This pairing offer is no longer waiting for a response.')
      }
      const parsedAnswer = await parsePairingCode(code, 'answer')
      if (parsedAnswer.secret !== secret) {
        throw new Error('That response belongs to a different Tubora pairing. Scan the response from the device you started with.')
      }
      claimedPeerIdentity = parsedAnswer.identity
      await peer.setRemoteDescription(new RTCSessionDescription(parsedAnswer.description))
      status('Response accepted. Connecting the two devices directly…')
    },
    syncNow() {
      if (channel?.readyState !== 'open') {
        return Promise.reject(new Error('The secure device connection is not ready yet.'))
      }
      channel.send(JSON.stringify({ type: 'sync-request' }))
      status('Manual sync started. Sending your library and requesting the other device’s latest changes…')
      return queueSnapshot(channel)
    },
    disconnect() {
      if (handshakeTimer) clearTimeout(handshakeTimer)
      channel?.close()
      peer.close()
      status('Device pairing disconnected.')
    },
    /** Identity of the connected peer once verified, else null. */
    getPeer() {
      return peerInfo
    }
  }
}

// ---------------------------------------------------------------------------
// Persistent identity, paired devices, sync categories, conflict handling,
// user-configured relay, and the auto-sync scheduler.
//
// Storage note for the coordinator: everything below persists through a
// `{ getItem, setItem, removeItem }` adapter defaulting to localStorage,
// matching the existing tombstone journal. The exact settings-store keys
// that should eventually own this state are documented in
// DEFAULT_DEVICE_SYNC_CONFIG; until they exist, localStorage is the
// fallback and no other module needs to change.
// ---------------------------------------------------------------------------

export const DEVICE_IDENTITY_STORAGE_KEY = 'tubora-device-identity-v1'
export const PAIRED_DEVICES_STORAGE_KEY = 'tubora-paired-devices-v1'
export const DEVICE_SYNC_CONFIG_STORAGE_KEY = 'tubora-device-sync-config-v1'
export const LEGACY_DEVICE_ID_STORAGE_KEY = 'tubora-device-id'

function defaultStorage() {
  try {
    return globalThis.localStorage || null
  } catch {
    return null
  }
}

function readStorageJson(storage, key, fallback) {
  try {
    const raw = storage?.getItem(key)
    if (!raw) return fallback
    return JSON.parse(raw) ?? fallback
  } catch {
    return fallback
  }
}

function writeStorageJson(storage, key, value) {
  try {
    storage?.setItem(key, JSON.stringify(value))
    return Boolean(storage)
  } catch {
    return false
  }
}

// --- Device identity -------------------------------------------------------
// One ECDSA P-256 keypair per install, generated on first use and kept
// across sessions. The QR code is only needed for the first pairing (or
// adding a device); afterwards the paired public key + signed hello is
// the trust anchor. Honest caveat: the private key is stored as a JWK in
// localStorage, i.e. the same trust level as the library data itself —
// anyone with the unlocked device profile can extract it. A future native
// build should move it to OS keystore/secure storage (coordinator task);
// the shape here ({ deviceId, name, publicKeyJwk, privateKeyJwk }) is the
// contract such a store would return.

export async function createDeviceIdentity(name = 'Tubora device', existingDeviceId) {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  )
  const [publicKeyJwk, privateKeyJwk] = await Promise.all([
    crypto.subtle.exportKey('jwk', keyPair.publicKey),
    crypto.subtle.exportKey('jwk', keyPair.privateKey)
  ])
  return {
    deviceId: existingDeviceId || encodeBase64Url(randomBytes(16)),
    name: String(name || 'Tubora device').slice(0, 80),
    publicKeyJwk,
    privateKeyJwk,
    createdAt: Date.now()
  }
}

export function loadDeviceIdentity(storage = defaultStorage()) {
  const identity = readStorageJson(storage, DEVICE_IDENTITY_STORAGE_KEY, null)
  if (!isPlainRecord(identity) || typeof identity.deviceId !== 'string' ||
      !isPlainRecord(identity.publicKeyJwk) || !isPlainRecord(identity.privateKeyJwk)) {
    return null
  }
  return identity
}

export function saveDeviceIdentity(identity, storage = defaultStorage()) {
  return writeStorageJson(storage, DEVICE_IDENTITY_STORAGE_KEY, identity)
}

/**
 * Load the persistent identity, creating (and storing) one on first use.
 * Reuses the legacy `tubora-device-id` when present so existing tombstone
 * tie-breaking keeps a stable device id.
 */
export async function loadOrCreateDeviceIdentity(options = {}) {
  const storage = options.storage ?? defaultStorage()
  const existing = loadDeviceIdentity(storage)
  if (existing) {
    if (options.name && options.name !== existing.name) {
      existing.name = String(options.name).slice(0, 80)
      saveDeviceIdentity(existing, storage)
    }
    return existing
  }
  let legacyId = null
  try {
    legacyId = storage?.getItem(LEGACY_DEVICE_ID_STORAGE_KEY) || null
  } catch { /* storage unavailable */ }
  const identity = await createDeviceIdentity(options.name, legacyId || undefined)
  saveDeviceIdentity(identity, storage)
  try {
    storage?.setItem(LEGACY_DEVICE_ID_STORAGE_KEY, identity.deviceId)
  } catch { /* storage unavailable */ }
  return identity
}

export function publicKeysEqual(a, b) {
  return isPlainRecord(a) && isPlainRecord(b) &&
    a.kty === b.kty && a.crv === b.crv && a.x === b.x && a.y === b.y
}

/** Short human-checkable fingerprint of a public key, e.g. for the UI. */
export async function deviceFingerprint(publicKeyJwk) {
  const material = encoder.encode(
    [publicKeyJwk?.kty, publicKeyJwk?.crv, publicKeyJwk?.x, publicKeyJwk?.y].join('.')
  )
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', material))
  return [...digest.slice(0, 8)]
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('')
    .replaceAll(/(.{4})(?=.)/gu, '$1 ')
    .toUpperCase()
}

export async function signDeviceChallenge(identity, challenge) {
  const key = await crypto.subtle.importKey(
    'jwk',
    identity.privateKeyJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  )
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    encoder.encode(challenge)
  )
  return encodeBase64Url(new Uint8Array(signature))
}

export async function verifyDeviceSignature(publicKeyJwk, challenge, signature) {
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      publicKeyJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    )
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      decodeBase64Url(signature),
      encoder.encode(challenge)
    )
  } catch {
    return false
  }
}

// --- Paired-device registry ------------------------------------------------
// Record: { deviceId, name, publicKeyJwk, pairedAt, lastSeenAt,
//           lastSyncAt, lastKnownAddress, revokedAt }
// Revoking keeps a tombstone record (revokedAt set) so the device cannot
// silently re-trust itself on reconnect; re-adding needs a fresh QR
// pairing, which clears revokedAt via upsertPairedDevice.

export function loadPairedDevices(storage = defaultStorage()) {
  const devices = readStorageJson(storage, PAIRED_DEVICES_STORAGE_KEY, [])
  return Array.isArray(devices)
    ? devices.filter(device => isPlainRecord(device) && typeof device.deviceId === 'string')
    : []
}

export function savePairedDevices(devices, storage = defaultStorage()) {
  return writeStorageJson(storage, PAIRED_DEVICES_STORAGE_KEY, devices)
}

export function upsertPairedDevice(devices, peer, now = Date.now()) {
  const list = Array.isArray(devices) ? [...devices] : []
  const index = list.findIndex(device => device.deviceId === peer.deviceId)
  const previous = index >= 0 ? list[index] : null
  const record = {
    deviceId: peer.deviceId,
    // A user-chosen rename survives re-pairing/reconnects.
    name: previous?.renamedAt
      ? previous.name
      : (typeof peer.name === 'string' && peer.name ? peer.name.slice(0, 80) : previous?.name || 'Tubora device'),
    renamedAt: previous?.renamedAt,
    publicKeyJwk: peer.publicKeyJwk || previous?.publicKeyJwk,
    pairedAt: previous?.pairedAt || now,
    lastSeenAt: now,
    lastSyncAt: peer.lastSyncAt ?? previous?.lastSyncAt,
    lastKnownAddress: peer.lastKnownAddress ?? previous?.lastKnownAddress,
    revokedAt: undefined
  }
  if (index >= 0) list[index] = record
  else list.push(record)
  return list
}

export function renamePairedDevice(devices, deviceId, name, now = Date.now()) {
  return (Array.isArray(devices) ? devices : []).map(device =>
    device.deviceId === deviceId
      ? { ...device, name: String(name || device.name).slice(0, 80), renamedAt: now }
      : device
  )
}

export function revokePairedDevice(devices, deviceId, now = Date.now()) {
  return (Array.isArray(devices) ? devices : []).map(device =>
    device.deviceId === deviceId ? { ...device, revokedAt: now } : device
  )
}

export function isTrustedPairedDevice(devices, deviceId, publicKeyJwk) {
  const device = (Array.isArray(devices) ? devices : [])
    .find(candidate => candidate.deviceId === deviceId)
  return Boolean(device && !device.revokedAt &&
    (!publicKeyJwk || publicKeysEqual(device.publicKeyJwk, publicKeyJwk)))
}

// --- Sync categories -------------------------------------------------------
// Opt-in per category. Library categories default on; settings-ish
// categories default OFF and must be explicitly enabled on each device.
// A category only syncs when BOTH sides have it enabled: the sender
// filters its snapshot, and the receiver drops categories it has off.

export const SYNC_CATEGORIES = [
  'subscriptions', // profiles + their subscriptions
  'playlists',
  'history', // watch history + playback positions + search history
  'settings', // general settings (opt-in)
  'sponsorBlockDeArrow' // SponsorBlock / DeArrow prefs (opt-in)
]

export const DEFAULT_SYNC_CATEGORIES = {
  subscriptions: true,
  playlists: true,
  history: true,
  settings: false,
  sponsorBlockDeArrow: false
}

export function normalizeSyncCategories(value) {
  const categories = { ...DEFAULT_SYNC_CATEGORIES }
  if (isPlainRecord(value)) {
    for (const category of SYNC_CATEGORIES) {
      if (typeof value[category] === 'boolean') categories[category] = value[category]
    }
  }
  return categories
}

export const SPONSORBLOCK_DEARROW_SETTING_KEYS = new Set([
  'useSponsorBlock',
  'sponsorBlockUrl',
  'sponsorBlockShowSkippedToast',
  'sponsorBlockSponsor',
  'sponsorBlockSelfPromo',
  'sponsorBlockInteraction',
  'sponsorBlockIntro',
  'sponsorBlockOutro',
  'sponsorBlockRecap',
  'sponsorBlockMusicOffTopic',
  'sponsorBlockFiller',
  'sponsorBlockExcludedChannels',
  'sponsorBlockShowExcludedChannels',
  'useDeArrowTitles',
  'useDeArrowThumbnails',
  'deArrowThumbnailGeneratorUrl'
])

// Never synced, whatever the categories say: secrets, device-local paths
// and bounds, and the sync configuration itself (a peer must not be able
// to enable categories or point this device at its relay).
export const NEVER_SYNC_SETTING_KEYS = new Set([
  'settingsPassword',
  'bounds',
  'proxyPassword',
  'deviceSyncCategories',
  'deviceSyncAutoSync',
  'deviceSyncIntervalMinutes',
  'deviceSyncDeviceName',
  'deviceSyncStunUrl',
  'deviceSyncTurnUrl',
  'deviceSyncTurnUsername',
  'deviceSyncTurnCredential',
  'deviceSyncRelayOnly',
  'pairedDevices'
])

export function isSyncableSettingKey(key, categories) {
  if (typeof key !== 'string' || NEVER_SYNC_SETTING_KEYS.has(key)) return false
  const normalized = normalizeSyncCategories(categories)
  if (SPONSORBLOCK_DEARROW_SETTING_KEYS.has(key)) return normalized.sponsorBlockDeArrow
  return normalized.settings
}

/**
 * Return a copy of a snapshot containing only the enabled categories.
 * Disabled collections become empty arrays (shape stays stable for old
 * receivers) and the enabled set is recorded in `snapshot.categories`.
 */
export function filterSnapshotByCategories(snapshot, categories) {
  const normalized = normalizeSyncCategories(categories)
  const filtered = { ...snapshot, categories: normalized }
  if (!normalized.subscriptions) filtered.profiles = []
  if (!normalized.playlists) filtered.playlists = []
  if (!normalized.history) {
    filtered.history = []
    filtered.searchHistory = []
  }
  filtered.settings = (Array.isArray(snapshot.settings) ? snapshot.settings : [])
    .filter(setting => isPlainRecord(setting) && isSyncableSettingKey(setting._id, normalized))
  if (isPlainRecord(snapshot.settingsMeta)) {
    filtered.settingsMeta = Object.fromEntries(
      Object.entries(snapshot.settingsMeta)
        .filter(([key]) => isSyncableSettingKey(key, normalized))
    )
  }
  // Tombstones for disabled categories must not delete local data either.
  const tombstoneCategory = {
    profiles: 'subscriptions',
    profileSubscriptions: 'subscriptions',
    playlists: 'playlists',
    playlistVideos: 'playlists',
    history: 'history',
    searchHistory: 'history'
  }
  filtered.tombstones = (Array.isArray(snapshot.tombstones) ? snapshot.tombstones : [])
    .filter(tombstone => {
      const category = tombstoneCategory[tombstone?.collection]
      return !category || normalized[category]
    })
  return filtered
}

// --- Conflict handling -----------------------------------------------------
// Per-record version: { updatedAt: epochMs, deviceId }. Records may carry
// it as `_sync`; older records fall back to the snapshot-level timestamp
// and sending device. Last-writer-wins per record; deviceId breaks ties
// deterministically so both sides converge on the same winner.

export function recordVersion(record, fallback = {}) {
  const sync = isPlainRecord(record?._sync) ? record._sync : {}
  return {
    updatedAt: Number.isFinite(sync.updatedAt)
      ? sync.updatedAt
      : (Number.isFinite(fallback.updatedAt) ? fallback.updatedAt : 0),
    deviceId: typeof sync.deviceId === 'string'
      ? sync.deviceId
      : (typeof fallback.deviceId === 'string' ? fallback.deviceId : '')
  }
}

/** >0 when `a` wins over `b`, <0 when `b` wins, 0 when identical. */
export function compareRecordVersions(a, b) {
  const left = recordVersion({ _sync: a })
  const right = recordVersion({ _sync: b })
  if (left.updatedAt !== right.updatedAt) return left.updatedAt > right.updatedAt ? 1 : -1
  if (left.deviceId === right.deviceId) return 0
  return left.deviceId > right.deviceId ? 1 : -1
}

export function stampRecordVersion(record, deviceId, now = Date.now()) {
  return { ...record, _sync: { updatedAt: now, deviceId } }
}

/**
 * Merge two history records for the same video (watch position included).
 * Last-writer-wins by version, falling back to `timeWatched`; the winner's
 * `watchProgress` is kept, except a finished video (>=95% on the loser
 * with an older timestamp) does not resurrect an old position — the
 * newer record always decides the position.
 */
export function mergeHistoryRecord(localRecord, incomingRecord, fallback = {}) {
  if (!localRecord) return incomingRecord
  if (!incomingRecord) return localRecord
  const localVersion = recordVersion(localRecord, {
    updatedAt: Number.isFinite(localRecord.timeWatched) ? localRecord.timeWatched : fallback.localUpdatedAt,
    deviceId: fallback.localDeviceId
  })
  const incomingVersion = recordVersion(incomingRecord, {
    updatedAt: Number.isFinite(incomingRecord.timeWatched) ? incomingRecord.timeWatched : fallback.incomingUpdatedAt,
    deviceId: fallback.incomingDeviceId
  })
  const winner = compareRecordVersions(incomingVersion, localVersion) > 0
    ? incomingRecord
    : localRecord
  const loser = winner === incomingRecord ? localRecord : incomingRecord
  return { ...loser, ...winner }
}

/**
 * Merge settings arrays ([{ _id, value }]) per key with last-writer-wins
 * using optional meta maps ({ [key]: { updatedAt, deviceId } }). Keys the
 * categories forbid are dropped from the incoming side. Returns the
 * merged array, merged meta, and which keys actually changed locally.
 */
export function mergeSettingsRecords(localSettings, incomingSettings, options = {}) {
  const localMeta = isPlainRecord(options.localMeta) ? options.localMeta : {}
  const incomingMeta = isPlainRecord(options.incomingMeta) ? options.incomingMeta : {}
  const merged = new Map()
  const meta = {}
  for (const setting of Array.isArray(localSettings) ? localSettings : []) {
    if (isPlainRecord(setting) && typeof setting._id === 'string') {
      merged.set(setting._id, setting)
      if (localMeta[setting._id]) meta[setting._id] = localMeta[setting._id]
    }
  }
  const changedKeys = []
  for (const setting of Array.isArray(incomingSettings) ? incomingSettings : []) {
    if (!isPlainRecord(setting) || typeof setting._id !== 'string') continue
    if (options.categories && !isSyncableSettingKey(setting._id, options.categories)) continue
    if (NEVER_SYNC_SETTING_KEYS.has(setting._id)) continue
    const local = merged.get(setting._id)
    const incomingVersion = recordVersion(null, {
      updatedAt: incomingMeta[setting._id]?.updatedAt ?? options.incomingUpdatedAt,
      deviceId: incomingMeta[setting._id]?.deviceId ?? options.incomingDeviceId
    })
    const localVersion = recordVersion(null, {
      updatedAt: localMeta[setting._id]?.updatedAt ?? options.localUpdatedAt,
      deviceId: localMeta[setting._id]?.deviceId ?? options.localDeviceId
    })
    if (!local || compareRecordVersions(incomingVersion, localVersion) > 0) {
      if (!local || JSON.stringify(local.value) !== JSON.stringify(setting.value)) {
        changedKeys.push(setting._id)
      }
      merged.set(setting._id, setting)
      meta[setting._id] = incomingVersion
    }
  }
  return { settings: [...merged.values()], settingsMeta: meta, changedKeys }
}

/** Union two tombstone journals, keeping the newest deletion per key. */
export function mergeTombstones(localTombstones, incomingTombstones, maxEntries = 50_000) {
  const merged = new Map()
  for (const tombstone of [...(localTombstones || []), ...(incomingTombstones || [])]) {
    if (!isPlainRecord(tombstone) || typeof tombstone.key !== 'string' ||
        typeof tombstone.collection !== 'string' || !Number.isFinite(tombstone.deletedAt)) {
      continue
    }
    const existing = merged.get(tombstone.key)
    if (!existing || tombstone.deletedAt > existing.deletedAt) {
      merged.set(tombstone.key, tombstone)
    }
  }
  return [...merged.values()]
    .sort((a, b) => a.deletedAt - b.deletedAt)
    .slice(-maxEntries)
}

/**
 * A tombstone deletes a record only when the deletion is at least as new
 * as the record's last update — re-adding something after deleting it on
 * another device resurrects it instead of being silently re-deleted.
 */
export function tombstoneBeatsRecord(tombstone, record, fallback = {}) {
  if (!tombstone || !Number.isFinite(tombstone.deletedAt)) return false
  return tombstone.deletedAt >= recordVersion(record, fallback).updatedAt
}

// --- Snapshot shape ----------------------------------------------------------

export const SNAPSHOT_FORMAT = 'tubora-device-library'
export const SNAPSHOT_VERSION = 2

/**
 * Validate an incoming snapshot (v1 from older Tubora, v2 current).
 * Returns the snapshot with missing collections defaulted, or throws
 * with a user-facing message.
 */
export function validateSnapshot(snapshot) {
  if (!isPlainRecord(snapshot) || snapshot.format !== SNAPSHOT_FORMAT ||
      ![1, SNAPSHOT_VERSION].includes(snapshot.version)) {
    throw new Error('The paired device sent an unsupported library format.')
  }
  if (typeof snapshot.deviceId !== 'string' ||
      !Number.isFinite(Date.parse(snapshot.createdAt))) {
    throw new Error('The paired device sent invalid sync metadata.')
  }
  const normalized = { ...snapshot }
  for (const collection of ['settings', 'profiles', 'playlists', 'history', 'searchHistory']) {
    if (normalized[collection] === undefined) normalized[collection] = []
    if (!Array.isArray(normalized[collection]) || normalized[collection].length > 100_000) {
      throw new Error('The paired device sent invalid ' + collection + ' data.')
    }
  }
  if (!Array.isArray(normalized.tombstones)) normalized.tombstones = []
  return normalized
}

// --- User-configured relay (STUN/TURN) --------------------------------------
// LAN-first, no hosted service: with no configuration there are no ICE
// servers at all. Anything here is a server the user set up themselves.

export function normalizeTurnConfig(config = {}) {
  const turnUrl = typeof config.turnUrl === 'string' ? config.turnUrl.trim() : ''
  const turnUsername = typeof config.turnUsername === 'string' ? config.turnUsername.trim() : ''
  const turnCredential = typeof config.turnCredential === 'string' ? config.turnCredential : ''
  const stunUrl = typeof config.stunUrl === 'string' ? config.stunUrl.trim() : ''
  if (stunUrl && !/^stuns?:[^\s]+$/u.test(stunUrl)) {
    throw new Error('Enter a valid STUN URL (stun:host:port), or leave it empty for LAN-only sync.')
  }
  if (turnUrl || turnUsername || turnCredential) {
    if (!/^turns?:[^\s]+$/u.test(turnUrl) || !turnUsername || !turnCredential) {
      throw new Error('Enter a valid TURN URL, username and credential for your own relay server, or leave all TURN fields empty.')
    }
  }
  return {
    stunUrl,
    turnUrl,
    turnUsername,
    turnCredential,
    relayOnly: Boolean(config.relayOnly)
  }
}

export function buildIceServers(config = {}) {
  const normalized = normalizeTurnConfig(config)
  const iceServers = []
  if (normalized.stunUrl) iceServers.push({ urls: normalized.stunUrl })
  if (normalized.turnUrl) {
    iceServers.push({
      urls: normalized.turnUrl,
      username: normalized.turnUsername,
      credential: normalized.turnCredential
    })
  }
  return iceServers
}

// --- Device-sync config ------------------------------------------------------
// Coordinator: add these keys to the settings store defaults
// (src/renderer/store/modules/settings.js) and to NON_TRANSFERABLE_SETTINGS
// where marked *, then have DeviceSync.vue read/write the store instead of
// localStorage. Until then the component uses this localStorage fallback
// with exactly these defaults:
//   deviceSyncDeviceName: ''            (falls back to identity name)
//   deviceSyncCategories: DEFAULT_SYNC_CATEGORIES (object, opt-in per category)
//   deviceSyncAutoSync: true
//   deviceSyncIntervalMinutes: 5        (clamped 1..1440)
//   deviceSyncStunUrl: '' *             (user's own server only)
//   deviceSyncTurnUrl: '' *
//   deviceSyncTurnUsername: '' *
//   deviceSyncTurnCredential: '' *      (secret; never synced/exported)
//   deviceSyncRelayOnly: false *
//   pairedDevices: [] *                 (registry above; or keep in localStorage)

export const DEFAULT_DEVICE_SYNC_CONFIG = {
  deviceName: '',
  categories: { ...DEFAULT_SYNC_CATEGORIES },
  autoSync: true,
  intervalMinutes: 5,
  stunUrl: '',
  turnUrl: '',
  turnUsername: '',
  turnCredential: '',
  relayOnly: false
}

export function normalizeDeviceSyncConfig(value) {
  const config = { ...DEFAULT_DEVICE_SYNC_CONFIG, categories: { ...DEFAULT_SYNC_CATEGORIES } }
  if (!isPlainRecord(value)) return config
  if (typeof value.deviceName === 'string') config.deviceName = value.deviceName.slice(0, 80)
  config.categories = normalizeSyncCategories(value.categories)
  if (typeof value.autoSync === 'boolean') config.autoSync = value.autoSync
  if (Number.isFinite(value.intervalMinutes)) {
    config.intervalMinutes = Math.min(1440, Math.max(1, Math.round(value.intervalMinutes)))
  }
  for (const key of ['stunUrl', 'turnUrl', 'turnUsername', 'turnCredential']) {
    if (typeof value[key] === 'string') config[key] = value[key]
  }
  if (typeof value.relayOnly === 'boolean') config.relayOnly = value.relayOnly
  return config
}

export function loadDeviceSyncConfig(storage = defaultStorage()) {
  return normalizeDeviceSyncConfig(readStorageJson(storage, DEVICE_SYNC_CONFIG_STORAGE_KEY, null))
}

export function saveDeviceSyncConfig(config, storage = defaultStorage()) {
  return writeStorageJson(storage, DEVICE_SYNC_CONFIG_STORAGE_KEY, normalizeDeviceSyncConfig(config))
}

// --- Auto-sync scheduler -----------------------------------------------------
// JS-side background sync: periodic interval + on-reconnect (`online`) +
// on-return-to-foreground (`visibilitychange`/`focus`/`pageshow`).
// Honest limits: this only runs while the app process is alive. True
// background sync needs native work outside this module — Android
// WorkManager periodic work (min ~15 min, deferrable, needs a foreground
// service for a WebRTC session of any length) or a Capacitor plugin that
// wakes the WebView; Electron tray sync needs the main process to keep a
// hidden window alive. The scheduler's `triggerNow()` is the hook such a
// native wake-up would call.

export function createAutoSyncScheduler(options = {}) {
  const intervalMs = Math.max(30_000, options.intervalMs ?? 5 * 60 * 1000)
  const sync = options.sync
  const isConnected = options.isConnected || (() => true)
  const doc = options.document ?? globalThis.document
  const win = options.window ?? globalThis.window
  const setIntervalImpl = options.setInterval || globalThis.setInterval
  const clearIntervalImpl = options.clearInterval || globalThis.clearInterval
  let timer = null
  let running = false
  let inFlight = false

  async function triggerNow(reason = 'manual') {
    if (inFlight || typeof sync !== 'function' || !isConnected()) return false
    if (doc?.hidden && reason === 'interval') return false
    inFlight = true
    try {
      await sync(reason)
      return true
    } catch (error) {
      options.onError?.(error, reason)
      return false
    } finally {
      inFlight = false
    }
  }

  const onVisibility = () => { if (!doc?.hidden) triggerNow('visible') }
  const onOnline = () => triggerNow('online')
  const onFocus = () => triggerNow('focus')

  return {
    start() {
      if (running) return
      running = true
      timer = setIntervalImpl(() => triggerNow('interval'), intervalMs)
      doc?.addEventListener?.('visibilitychange', onVisibility)
      win?.addEventListener?.('online', onOnline)
      win?.addEventListener?.('focus', onFocus)
      win?.addEventListener?.('pageshow', onFocus)
    },
    stop() {
      running = false
      if (timer !== null) clearIntervalImpl(timer)
      timer = null
      doc?.removeEventListener?.('visibilitychange', onVisibility)
      win?.removeEventListener?.('online', onOnline)
      win?.removeEventListener?.('focus', onFocus)
      win?.removeEventListener?.('pageshow', onFocus)
    },
    triggerNow,
    get isRunning() { return running }
  }
}
