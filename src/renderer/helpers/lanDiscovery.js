/**
 * LAN discovery for Tubora device sync.
 *
 * Platform reality (read this before assuming mDNS "just works"):
 *
 * - The renderer (Electron renderer, Capacitor WebView, plain browser) has
 *   NO UDP socket API, so it cannot send or listen for mDNS/Bonjour
 *   (5353/udp) or broadcast packets itself. There is no mDNS dependency in
 *   package.json and this module deliberately does not add one.
 * - Electron: true mDNS would have to live in the main process (e.g. a
 *   `bonjour-service`-style responder advertising `_tubora-sync._tcp`)
 *   and be exposed to the renderer over IPC/preload.
 * - Android (Capacitor WebView): true mDNS needs a native plugin using
 *   `NsdManager` (registerService/discoverServices) plus the
 *   `CHANGE_WIFI_MULTICAST_STATE` permission and a multicast lock.
 *   The WebView alone cannot do it.
 * - iOS: needs Bonjour via Network.framework / NSNetService plus the
 *   `NSBonjourServices` Info.plist entry and local-network permission.
 *
 * So this module implements everything the JS side *can* do today and
 * defines the bridge contract a native/main-process implementation must
 * fulfil:
 *
 *   window.tuboraNativeSync = {
 *     // -> Promise<Array<{ deviceId, name, address, port }>>
 *     discoverPeers(): Promise<...>,
 *     // Advertise this device; resolves to a stop() function.
 *     announcePeer(info: { deviceId, name, port }): Promise<() => void>,
 *     // Optional LAN signalling: deliver an SDP offer/answer payload to a
 *     // discovered peer and receive its reply, so paired devices can
 *     // reconnect without a fresh QR scan. Resolves to the reply payload.
 *     signalPeer(peer, payload): Promise<object>
 *   }
 *
 * Until that bridge exists, discovery falls back to, in order:
 *   1. Probing the last-known LAN addresses of already-paired devices.
 *   2. A manually entered IP address / host (typed or from the QR code the
 *      other device shows next to its own LAN addresses).
 *   3. The existing QR offer/answer pairing, which needs no discovery.
 *
 * Probing uses `fetch()` against a tiny HTTP endpoint the peer would serve
 * (`GET /tubora-sync/announce` -> `{ app: 'tubora', deviceId, name }`).
 * Note the honest limits of that too: a renderer cannot *listen* on a
 * port, so the announce endpoint also needs main-process/native help, and
 * fetching `http://192.168.x.x` from a secure context can be blocked as
 * mixed content on some platforms. Probes therefore fail soft: a failed
 * probe means "not reachable this way", never "device is gone".
 */

export const LAN_SYNC_SERVICE_TYPE = '_tubora-sync._tcp'
export const LAN_SYNC_DEFAULT_PORT = 47821
export const LAN_ANNOUNCE_PATH = '/tubora-sync/announce'

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Extract LAN (host) candidate addresses from an SDP blob. Used to show
 * "this device is reachable at …" next to the pairing QR so the other
 * device can be pointed at it manually, and to remember where a paired
 * device was last seen.
 *
 * @param {string} sdp
 * @returns {string[]} unique host candidate IPs/hostnames, LAN-looking first
 */
export function extractHostCandidates(sdp) {
  if (typeof sdp !== 'string') return []
  const found = []
  for (const line of sdp.split(/\r?\n/u)) {
    // a=candidate:<foundation> <component> <transport> <priority> <address> <port> typ host
    const match = /^a=candidate:\S+ \d+ (?:udp|tcp) \d+ (\S+) \d+ typ host\b/iu.exec(line.trim())
    if (match && !found.includes(match[1])) found.push(match[1])
  }
  // Prefer RFC1918 / link-local addresses over mDNS `.local` names and
  // anything else; `.local` names only resolve where mDNS already works.
  const rank = (address) => {
    if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(address)) return 0
    if (/^169\.254\./u.test(address)) return 1
    if (/\.local$/iu.test(address)) return 2
    return 3
  }
  return found.sort((a, b) => rank(a) - rank(b))
}

/**
 * Parse a user-typed peer address: `192.168.1.20`, `192.168.1.20:47821`,
 * `my-laptop.local`, `[fe80::1]:47821`, optionally with an http:// prefix.
 * Returns null for anything that is not a plausible LAN peer address —
 * in particular public hostnames are rejected so manual entry cannot be
 * used to point sync at an arbitrary internet server.
 */
export function parseManualPeerAddress(input, defaultPort = LAN_SYNC_DEFAULT_PORT) {
  if (typeof input !== 'string') return null
  let value = input.trim()
  if (!value) return null
  value = value.replace(/^https?:\/\//iu, '').replace(/\/.*$/u, '')

  let host
  let port = defaultPort
  const bracketed = /^\[([0-9a-f:]+)\](?::(\d{1,5}))?$/iu.exec(value)
  if (bracketed) {
    host = bracketed[1]
    if (bracketed[2]) port = Number(bracketed[2])
  } else {
    const parts = value.split(':')
    if (parts.length > 2) return null
    host = parts[0]
    if (parts[1] !== undefined) {
      if (!/^\d{1,5}$/u.test(parts[1])) return null
      port = Number(parts[1])
    }
  }
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null
  if (!isLanHost(host)) return null
  return { host, port, address: host.includes(':') ? `[${host}]:${port}` : `${host}:${port}` }
}

/** True for RFC1918, loopback, link-local and `.local` hosts only. */
export function isLanHost(host) {
  if (typeof host !== 'string' || !host) return false
  const value = host.toLowerCase()
  if (value === 'localhost' || value.endsWith('.local')) return true
  if (value === '::1' || value.startsWith('fe80:') || value.startsWith('fc') || value.startsWith('fd')) {
    return /^[0-9a-f:]+$/u.test(value)
  }
  const octets = value.split('.')
  if (octets.length !== 4 || octets.some(part => !/^\d{1,3}$/u.test(part) || Number(part) > 255)) {
    return false
  }
  const [a, b] = octets.map(Number)
  return a === 10 || a === 127 || (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254)
}

/**
 * Probe one peer's announce endpoint. Never throws: unreachable, blocked
 * (mixed content/CORS) and non-Tubora answers all resolve to null.
 *
 * @param {{ host: string, port: number }} peer
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 * @returns {Promise<{ deviceId: string, name: string, host: string, port: number, via: 'manual-probe' } | null>}
 */
export async function probePeerEndpoint(peer, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  if (typeof fetchImpl !== 'function' || !peer?.host) return null
  const host = peer.host.includes(':') ? `[${peer.host}]` : peer.host
  const url = `http://${host}:${peer.port || LAN_SYNC_DEFAULT_PORT}${LAN_ANNOUNCE_PATH}`
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller
    ? setTimeout(() => controller.abort(), options.timeoutMs ?? 2500)
    : null
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      signal: controller?.signal,
      // A LAN announce endpoint is not a credentialed origin; keep it that way.
      credentials: 'omit',
      cache: 'no-store'
    })
    if (!response?.ok) return null
    const body = await response.json()
    if (!isPlainRecord(body) || body.app !== 'tubora' || typeof body.deviceId !== 'string') {
      return null
    }
    return {
      deviceId: body.deviceId,
      name: typeof body.name === 'string' ? body.name : 'Tubora device',
      host: peer.host,
      port: peer.port || LAN_SYNC_DEFAULT_PORT,
      via: 'manual-probe'
    }
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * What discovery can this runtime actually do? The UI uses this to be
 * honest instead of showing a spinner that can never find anything.
 *
 * @param {object} [env] injectable for tests; defaults to globalThis
 */
export function describeDiscoverySupport(env = globalThis) {
  const nativeBridge = env?.tuboraNativeSync
  const hasNativeBridge = isPlainRecord(nativeBridge) &&
    typeof nativeBridge.discoverPeers === 'function'
  const isCapacitor = Boolean(env?.Capacitor?.isNativePlatform?.())
  return {
    nativeMdns: hasNativeBridge,
    manualIp: true,
    qrPairing: true,
    platform: hasNativeBridge
      ? 'native-bridge'
      : isCapacitor
        ? 'capacitor-webview'
        : 'renderer',
    summary: hasNativeBridge
      ? 'Native LAN discovery (mDNS) is available on this device.'
      : isCapacitor
        ? 'This app build has no native mDNS plugin yet, so paired devices are found by last-known address, manual IP, or QR code.'
        : 'The desktop renderer cannot listen for mDNS by itself, so paired devices are found by last-known address, manual IP, or QR code.'
  }
}

/**
 * Run every discovery strategy that is available and merge the results.
 * Strategies run concurrently and fail soft.
 *
 * @param {{
 *   knownPeers?: Array<{ deviceId: string, name?: string, lastKnownAddress?: string }>,
 *   manualAddresses?: string[],
 *   nativeBridge?: object,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number
 * }} options
 * @returns {Promise<Array<{ deviceId: string, name: string, host?: string, port?: number, via: string }>>}
 */
export async function discoverPeers(options = {}) {
  const bridge = options.nativeBridge ?? globalThis.tuboraNativeSync
  const jobs = []

  if (isPlainRecord(bridge) && typeof bridge.discoverPeers === 'function') {
    jobs.push(Promise.resolve()
      .then(() => bridge.discoverPeers())
      .then(peers => (Array.isArray(peers) ? peers : [])
        .filter(peer => isPlainRecord(peer) && typeof peer.deviceId === 'string')
        .map(peer => ({
          deviceId: peer.deviceId,
          name: typeof peer.name === 'string' ? peer.name : 'Tubora device',
          host: typeof peer.address === 'string' ? peer.address : peer.host,
          port: Number.isInteger(peer.port) ? peer.port : LAN_SYNC_DEFAULT_PORT,
          via: 'mdns'
        })))
      .catch(() => []))
  }

  const probeTargets = new Map()
  for (const peer of options.knownPeers || []) {
    const parsed = peer?.lastKnownAddress
      ? parseManualPeerAddress(peer.lastKnownAddress)
      : null
    if (parsed) probeTargets.set(parsed.address, parsed)
  }
  for (const address of options.manualAddresses || []) {
    const parsed = parseManualPeerAddress(address)
    if (parsed) probeTargets.set(parsed.address, parsed)
  }
  for (const target of probeTargets.values()) {
    jobs.push(probePeerEndpoint(target, options).then(peer => (peer ? [peer] : [])))
  }

  const results = (await Promise.all(jobs)).flat()
  const byDevice = new Map()
  for (const peer of results) {
    // Prefer the mDNS result when the same device answers both ways.
    const existing = byDevice.get(peer.deviceId)
    if (!existing || (existing.via !== 'mdns' && peer.via === 'mdns')) {
      byDevice.set(peer.deviceId, peer)
    }
  }
  return [...byDevice.values()]
}

/**
 * This device's own LAN addresses, gathered from a throwaway
 * RTCPeerConnection's host candidates. This is the one "discovery" trick
 * a renderer *can* do unaided; the addresses are shown next to the
 * pairing QR for manual entry on the other device. Note some browsers
 * mask host candidates behind mDNS `.local` names (privacy), in which
 * case this returns those names and manual IP entry may not work —
 * the QR flow still does.
 */
export async function getOwnLanAddresses(options = {}) {
  const PeerConnection = options.RTCPeerConnection || globalThis.RTCPeerConnection
  if (typeof PeerConnection !== 'function') return []
  const peer = new PeerConnection({ iceServers: [] })
  try {
    peer.createDataChannel('tubora-lan-probe')
    await peer.setLocalDescription(await peer.createOffer())
    await new Promise((resolve) => {
      if (peer.iceGatheringState === 'complete') return resolve()
      const timer = setTimeout(resolve, options.timeoutMs ?? 3000)
      peer.addEventListener('icegatheringstatechange', () => {
        if (peer.iceGatheringState === 'complete') {
          clearTimeout(timer)
          resolve()
        }
      })
    })
    return extractHostCandidates(peer.localDescription?.sdp || '')
  } catch {
    return []
  } finally {
    peer.close()
  }
}
