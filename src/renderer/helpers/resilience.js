/**
 * Tubora resilience layer (workstream B).
 *
 * Pure, dependency-free request hardening shared by the local (Innertube),
 * Invidious and Piped routes:
 *  - timeouts + cancellation (AbortSignal aware)
 *  - in-flight request deduplication
 *  - exponential backoff with jitter (retryable errors only)
 *  - per-route circuit breaker
 *  - per-route health scoring (EWMA success/latency) for route ranking
 *  - IP-block / bot-check detection with honest, structured errors
 *  - a route ladder: local -> Invidious -> Piped, with every attempt recorded
 *  - Innertube client rotation plans per request type
 *  - global error handlers + a small local error-log ring buffer
 *
 * This module must stay import-free so `node --test tests/resilience.test.js`
 * can load it directly, and so it can be used from any renderer context.
 *
 * Settings (coordinator: add these keys to the settings store; every read
 * here is defensive and falls back to the defaults below when a key or its
 * getter does not exist yet):
 *  - `invidiousInstanceList`  string, JSON array or newline/comma separated
 *                             URLs. Default '' (use the built-in instance
 *                             list from the invidious store module).
 *  - `pipedInstanceList`      string, same format.
 *                             Default '' (use DEFAULT_PIPED_INSTANCES).
 *  - `proxyPerRoute`          string: 'all' | 'extraction' | 'media' | 'off'.
 *                             Default 'all' (today's behaviour: the existing
 *                             useProxy/proxyProtocol/proxyHostname/proxyPort
 *                             settings apply everywhere). 'extraction'
 *                             means only Innertube/Invidious/Piped metadata
 *                             requests go through the proxy, media streams
 *                             go direct. Applying this needs main-process /
 *                             session proxy wiring outside this workstream.
 *  - `resilienceTimeoutMs`    number, per-request timeout. Default 30000.
 *  - `resilienceMaxRetries`   number, retries for retryable errors. Default 2.
 * Existing keys already used: `backendPreference` ('local'|'invidious'),
 * `backendFallback` (boolean), `defaultInvidiousInstance` (string),
 * `useProxy`, `proxyProtocol`, `proxyHostname`, `proxyPort`, `proxyVideos`.
 */

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

/**
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? createAbortError())
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, Math.max(0, ms))
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason ?? createAbortError())
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

export function createAbortError(message = 'The operation was aborted') {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

export function createTimeoutError(timeoutMs) {
  const error = new Error(`Request timed out after ${timeoutMs}ms`)
  error.name = 'TimeoutError'
  error.code = 'timeout'
  error.timeoutMs = timeoutMs
  return error
}

/**
 * Combine several AbortSignals into one (AbortSignal.any where available).
 * @param {(AbortSignal|null|undefined)[]} signals
 * @returns {AbortSignal|undefined}
 */
export function combineSignals(signals) {
  const present = signals.filter(Boolean)
  if (present.length === 0) return undefined
  if (present.length === 1) return present[0]
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return AbortSignal.any(present)
  }
  const controller = new AbortController()
  for (const signal of present) {
    if (signal.aborted) {
      controller.abort(signal.reason)
      break
    }
    signal.addEventListener?.('abort', () => controller.abort(signal.reason), { once: true })
  }
  return controller.signal
}

/**
 * Race a promise (or a function receiving an AbortSignal) against a timeout
 * and an optional caller signal. The underlying work is signalled to stop;
 * if it ignores the signal we still stop waiting for it.
 * @template T
 * @param {Promise<T>|((signal: AbortSignal) => Promise<T>)} work
 * @param {number} timeoutMs 0/undefined disables the timeout
 * @param {AbortSignal} [signal]
 * @returns {Promise<T>}
 */
export function withTimeout(work, timeoutMs, signal) {
  const controller = new AbortController()
  const combined = combineSignals([signal, controller.signal])

  let timer = null
  const guards = []

  if (timeoutMs > 0) {
    guards.push(new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = createTimeoutError(timeoutMs)
        controller.abort(error)
        reject(error)
      }, timeoutMs)
    }))
  }
  if (signal) {
    guards.push(new Promise((_resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? createAbortError())
      } else {
        signal.addEventListener?.('abort', () => reject(signal.reason ?? createAbortError()), { once: true })
      }
    }))
  }

  const promise = typeof work === 'function'
    ? Promise.resolve().then(() => work(combined))
    : Promise.resolve(work)

  return Promise.race([promise, ...guards]).finally(() => {
    if (timer !== null) clearTimeout(timer)
  })
}

// ---------------------------------------------------------------------------
// Backoff / retry classification
// ---------------------------------------------------------------------------

/**
 * Exponential backoff with full jitter.
 * delay = random(0, min(maxMs, baseMs * 2^attempt)) when jitter is on.
 * @param {number} attempt 0-based retry attempt
 * @param {{baseMs?: number, maxMs?: number, jitter?: boolean, random?: () => number}} [options]
 * @returns {number} milliseconds to wait
 */
export function backoffDelay(attempt, { baseMs = 500, maxMs = 30_000, jitter = true, random = Math.random } = {}) {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt))
  if (!jitter) return ceiling
  return Math.floor(random() * ceiling)
}

const DEFINITIVE_PATTERNS = [
  /private video/i,
  /video unavailable/i,
  /this video is unavailable/i,
  /removed by the uploader/i,
  /account (?:has been )?terminated/i,
  /sign in to confirm your age/i,
  /age.restricted/i,
  /members.only/i,
  /join this channel/i,
  /not found/i,
  /does not exist/i,
  /no continuations/i
]

/**
 * Errors where trying another route/client cannot help (private, removed,
 * age-gated, genuinely missing). The ladder stops instead of hammering.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isDefinitiveError(error) {
  if (!error) return false
  if (error.definitive === true) return true
  const status = error.status ?? error.statusCode ?? error.response?.status
  if (status === 404 || status === 410) return true
  const text = errorText(error)
  // A bot-check is never "definitive" even though it mentions signing in.
  if (detectBlockSignal(error).blocked) return false
  return DEFINITIVE_PATTERNS.some(pattern => pattern.test(text))
}

/**
 * @param {unknown} error
 * @returns {boolean} whether retrying the same route could plausibly succeed
 */
export function isRetryableError(error) {
  if (!error) return false
  if (error.name === 'AbortError') return false
  if (isDefinitiveError(error)) return false
  if (error.retryable === true) return true
  if (error.retryable === false) return false
  if (error.name === 'TimeoutError' || error.code === 'timeout') return true

  const status = error.status ?? error.statusCode ?? error.response?.status
  if (typeof status === 'number') {
    return status === 408 || status === 425 || status === 429 || status >= 500
  }

  const text = errorText(error)
  return /network|fetch failed|failed to fetch|econnreset|econnrefused|etimedout|socket|dns|temporar|overloaded|try again/i.test(text)
}

function errorText(error) {
  if (typeof error === 'string') return error
  if (!error || typeof error !== 'object') return String(error ?? '')
  const parts = [error.message, error.reason, error.error, error.statusText]
  // youtubei.js playability shapes
  const playability = error.playability_status ?? error.playabilityStatus
  if (playability) {
    parts.push(
      playability.status,
      playability.reason,
      playability.error_screen?.reason?.text,
      playability.error_screen?.subreason?.text
    )
  }
  return parts.filter(part => typeof part === 'string').join(' ')
}

// ---------------------------------------------------------------------------
// Block detection
// ---------------------------------------------------------------------------

const BOT_PATTERNS = [
  /sign in to confirm you[’']re not a bot/i,
  /confirm you[’']re not a bot/i,
  /not a bot/i,
  /unusual traffic/i,
  /automated queries/i,
  /captcha/i,
  /botguard/i,
  /ip (?:address )?(?:has been )?blocked/i,
  /temporarily blocked/i
]

/**
 * Detect IP-block / bot-check signals in errors, strings, HTTP-ish objects
 * ({status}), Invidious/Piped JSON errors and youtubei.js playability
 * objects ({playability_status: {status, reason, ...}} or the status object
 * itself). Private/age-gated videos are explicitly NOT blocks.
 *
 * @param {unknown} input
 * @returns {{blocked: boolean, kind: 'bot-check'|'rate-limit'|'forbidden'|'login-required'|null, status: number|null, reason: string}}
 */
export function detectBlockSignal(input) {
  const none = { blocked: false, kind: null, status: null, reason: '' }
  if (input == null) return none

  const status = typeof input === 'object'
    ? (input.status ?? input.statusCode ?? input.response?.status ?? null)
    : null
  const numericStatus = typeof status === 'number' ? status : null
  const text = errorText(input)

  if (BOT_PATTERNS.some(pattern => pattern.test(text))) {
    return { blocked: true, kind: 'bot-check', status: numericStatus, reason: text || 'Bot check' }
  }
  if (numericStatus === 429 || /too many requests|rate.?limit/i.test(text)) {
    return { blocked: true, kind: 'rate-limit', status: numericStatus ?? 429, reason: text || 'Rate limited (HTTP 429)' }
  }
  if (numericStatus === 403) {
    // A bare 403 from an extraction route is almost always a block; a 403
    // with a definitive reason (private/age) is not.
    if (/private|age|members/i.test(text)) return { ...none, status: 403, reason: text }
    return { blocked: true, kind: 'forbidden', status: 403, reason: text || 'Forbidden (HTTP 403)' }
  }

  const playability = typeof input === 'object'
    ? (input.playability_status ?? input.playabilityStatus ?? (input.status === 'LOGIN_REQUIRED' || input.status === 'UNPLAYABLE' ? input : null))
    : null
  if (playability?.status === 'LOGIN_REQUIRED') {
    const reason = playability.reason ?? playability.error_screen?.reason?.text ?? ''
    if (/private|age/i.test(reason)) return { ...none, reason }
    if (/sign in|log in/i.test(reason)) {
      return { blocked: true, kind: 'login-required', status: numericStatus, reason }
    }
  }

  return { ...none, status: numericStatus, reason: text }
}

// ---------------------------------------------------------------------------
// Structured route errors (consumed by FtErrorSurface)
// ---------------------------------------------------------------------------

export const BLOCK_GUIDANCE =
  'YouTube is blocking requests from this network (bot check / IP block). ' +
  'Waiting a while, switching network, or routing extraction through a ' +
  'proxy/VPN you control are the things that actually help. Tubora will ' +
  'stop retrying aggressively so the block does not get worse.'

export const NETWORK_GUIDANCE =
  'The request could not be completed. Check your connection, then retry, ' +
  'or try a different route (Invidious/Piped instance).'

/**
 * Honest, structured failure: which routes were tried, why each failed,
 * whether it looks like a block, and what the user can actually do.
 */
export class TuboraRouteError extends Error {
  /**
   * @param {string} message
   * @param {{code?: string, route?: string|null, routesTried?: object[], blocked?: boolean, kind?: string|null, reason?: string, guidance?: string, retryable?: boolean, definitive?: boolean, cause?: unknown}} [options]
   */
  constructor(message, options = {}) {
    super(message)
    this.name = 'TuboraRouteError'
    this.code = options.code ?? (options.blocked ? 'blocked' : 'route-failed')
    this.route = options.route ?? null
    this.routesTried = options.routesTried ?? []
    this.blocked = options.blocked ?? false
    this.kind = options.kind ?? null
    this.reason = options.reason ?? message
    this.guidance = options.guidance ?? (this.blocked ? BLOCK_GUIDANCE : NETWORK_GUIDANCE)
    this.retryable = options.retryable ?? !options.definitive
    this.definitive = options.definitive ?? false
    if (options.cause !== undefined) this.cause = options.cause
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      route: this.route,
      routesTried: this.routesTried,
      blocked: this.blocked,
      kind: this.kind,
      reason: this.reason,
      guidance: this.guidance,
      retryable: this.retryable
    }
  }
}

/**
 * Wrap any failure into a TuboraRouteError, preserving block signals.
 * @param {unknown} error
 * @param {{route?: string, routesTried?: object[]}} [context]
 * @returns {TuboraRouteError}
 */
export function toRouteError(error, { route = null, routesTried = [] } = {}) {
  if (error instanceof TuboraRouteError) {
    if (routesTried.length > 0 && error.routesTried.length === 0) {
      error.routesTried = routesTried
    }
    return error
  }
  const block = detectBlockSignal(error)
  const message = errorText(error) || 'Request failed'
  return new TuboraRouteError(
    block.blocked ? `Blocked (${block.kind}): ${block.reason || message}` : message,
    {
      route,
      routesTried,
      blocked: block.blocked,
      kind: block.kind,
      reason: block.reason || message,
      definitive: isDefinitiveError(error),
      retryable: isRetryableError(error) || block.blocked,
      cause: error
    }
  )
}

/**
 * Normalise anything thrown into the model FtErrorSurface renders.
 * @param {unknown} error
 * @returns {{title: string, message: string, guidance: string, blocked: boolean, kind: string|null, code: string, routesTried: object[], canRetry: boolean, canFallback: boolean}}
 */
export function toErrorSurfaceModel(error) {
  const routeError = toRouteError(error)
  return {
    title: routeError.blocked
      ? 'Blocked by YouTube'
      : routeError.definitive
        ? 'This content is unavailable'
        : 'Something went wrong',
    message: routeError.message,
    guidance: routeError.guidance,
    blocked: routeError.blocked,
    kind: routeError.kind,
    code: routeError.code,
    routesTried: routeError.routesTried,
    canRetry: !routeError.definitive,
    canFallback: !routeError.definitive
  }
}

// ---------------------------------------------------------------------------
// Route health scoring
// ---------------------------------------------------------------------------

/**
 * EWMA health per route ("local", "invidious:<origin>", "piped:<origin>").
 * Score is 0..100; unknown routes start neutral (50) so they get tried.
 */
export class RouteHealthRegistry {
  constructor({ alpha = 0.3 } = {}) {
    this.alpha = alpha
    /** @type {Map<string, object>} */
    this.routes = new Map()
  }

  _entry(route) {
    let entry = this.routes.get(route)
    if (!entry) {
      entry = {
        route,
        score: 50,
        successes: 0,
        failures: 0,
        blockedCount: 0,
        latencyMs: null,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastError: null,
        cooldownUntil: 0
      }
      this.routes.set(route, entry)
    }
    return entry
  }

  recordSuccess(route, { latencyMs = null, now = Date.now() } = {}) {
    const entry = this._entry(route)
    entry.successes++
    entry.lastSuccessAt = now
    entry.lastError = null
    entry.cooldownUntil = 0
    // Move score towards 100; fast responses get a small extra nudge.
    entry.score += (100 - entry.score) * this.alpha
    if (typeof latencyMs === 'number' && Number.isFinite(latencyMs)) {
      entry.latencyMs = entry.latencyMs === null
        ? latencyMs
        : entry.latencyMs + (latencyMs - entry.latencyMs) * this.alpha
      if (latencyMs < 1000) entry.score = Math.min(100, entry.score + 2)
      if (latencyMs > 10_000) entry.score = Math.max(0, entry.score - 5)
    }
    entry.score = clampScore(entry.score)
    return entry
  }

  recordFailure(route, error, { now = Date.now(), blocked = null, cooldownMs = null } = {}) {
    const entry = this._entry(route)
    const isBlocked = blocked ?? detectBlockSignal(error).blocked
    entry.failures++
    entry.lastFailureAt = now
    entry.lastError = errorText(error) || 'Unknown error'
    // Blocks hurt more than ordinary failures: the route is unusable for a
    // while, not just flaky.
    entry.score += (0 - entry.score) * (isBlocked ? Math.min(1, this.alpha * 2) : this.alpha)
    if (isBlocked) {
      entry.blockedCount++
      entry.cooldownUntil = now + (cooldownMs ?? 5 * 60_000)
    } else if (cooldownMs) {
      entry.cooldownUntil = now + cooldownMs
    }
    entry.score = clampScore(entry.score)
    return entry
  }

  /** @returns {number} 0..100, neutral 50 for unknown routes */
  score(route, now = Date.now()) {
    const entry = this.routes.get(route)
    if (!entry) return 50
    if (entry.cooldownUntil > now) return Math.min(entry.score, 5)
    return entry.score
  }

  isCoolingDown(route, now = Date.now()) {
    const entry = this.routes.get(route)
    return !!entry && entry.cooldownUntil > now
  }

  /**
   * Best-first copy of `routes` (strings, or objects with a `name`/`route`).
   * Stable for equal scores so the caller's preferred order wins ties.
   */
  rank(routes, now = Date.now()) {
    return routes
      .map((route, index) => ({
        route,
        index,
        score: this.score(typeof route === 'string' ? route : (route.name ?? route.route), now)
      }))
      .sort((a, b) => (b.score - a.score) || (a.index - b.index))
      .map(({ route }) => route)
  }

  snapshot(now = Date.now()) {
    return [...this.routes.values()].map(entry => ({
      ...entry,
      effectiveScore: this.score(entry.route, now),
      coolingDown: entry.cooldownUntil > now
    }))
  }

  reset(route) {
    if (route) this.routes.delete(route)
    else this.routes.clear()
  }
}

function clampScore(score) {
  return Math.max(0, Math.min(100, Math.round(score * 10) / 10))
}

/** Shared registry used by the API modules. */
export const routeHealth = new RouteHealthRegistry()

// ---------------------------------------------------------------------------
// Circuit breaker
// ---------------------------------------------------------------------------

/**
 * Per-route breaker: opens after `failureThreshold` consecutive failures,
 * stays open for `cooldownMs`, then allows one half-open probe. Block
 * signals open it immediately (hammering a block makes it worse).
 */
export class CircuitBreaker {
  constructor({ failureThreshold = 3, cooldownMs = 60_000, blockCooldownMs = 5 * 60_000 } = {}) {
    this.failureThreshold = failureThreshold
    this.cooldownMs = cooldownMs
    this.blockCooldownMs = blockCooldownMs
    this.consecutiveFailures = 0
    this.state = 'closed' // 'closed' | 'open' | 'half-open'
    this.openUntil = 0
    this.probeInFlight = false
  }

  canRequest(now = Date.now()) {
    if (this.state === 'closed') return true
    if (this.state === 'open') {
      if (now < this.openUntil) return false
      this.state = 'half-open'
      this.probeInFlight = false
    }
    // half-open: a single probe at a time
    return !this.probeInFlight
  }

  /** Call when a request is actually started (claims the half-open probe). */
  beginRequest() {
    if (this.state === 'half-open') this.probeInFlight = true
  }

  recordSuccess() {
    this.consecutiveFailures = 0
    this.state = 'closed'
    this.openUntil = 0
    this.probeInFlight = false
  }

  recordFailure(error, now = Date.now()) {
    this.probeInFlight = false
    this.consecutiveFailures++
    const blocked = detectBlockSignal(error).blocked
    if (blocked || this.state === 'half-open' || this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'open'
      this.openUntil = now + (blocked ? this.blockCooldownMs : this.cooldownMs)
    }
  }

  reset() {
    this.consecutiveFailures = 0
    this.state = 'closed'
    this.openUntil = 0
    this.probeInFlight = false
  }
}

const breakers = new Map()

/** @returns {CircuitBreaker} the shared breaker for a route */
export function getCircuitBreaker(route, options) {
  let breaker = breakers.get(route)
  if (!breaker) {
    breaker = new CircuitBreaker(options)
    breakers.set(route, breaker)
  }
  return breaker
}

export function resetCircuitBreakers() {
  breakers.clear()
}

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

/** Shares one in-flight promise per key; the entry clears when it settles. */
export class RequestDeduper {
  constructor() {
    this.inFlight = new Map()
  }

  /**
   * @template T
   * @param {string} key
   * @param {() => Promise<T>} factory
   * @returns {Promise<T>}
   */
  run(key, factory) {
    const existing = this.inFlight.get(key)
    if (existing) return existing
    const promise = Promise.resolve()
      .then(factory)
      .finally(() => {
        if (this.inFlight.get(key) === promise) this.inFlight.delete(key)
      })
    this.inFlight.set(key, promise)
    return promise
  }

  get size() {
    return this.inFlight.size
  }

  clear() {
    this.inFlight.clear()
  }
}

export const requestDeduper = new RequestDeduper()

// ---------------------------------------------------------------------------
// runResilient: timeout + dedupe + breaker + health + backoff retries
// ---------------------------------------------------------------------------

/**
 * Run one route's request with hardening.
 *
 * Retries only retryable errors (network/timeout/429/5xx), with exponential
 * backoff + jitter, honouring Retry-After-ish `retryAfterMs` on the error.
 * Block signals are NOT retried on the same route — the ladder moves on.
 *
 * @template T
 * @param {object} options
 * @param {string} options.route route name for health/breaker, e.g. 'local'
 * @param {string} [options.dedupeKey] share identical in-flight requests
 * @param {number} [options.timeoutMs]
 * @param {number} [options.retries]
 * @param {AbortSignal} [options.signal]
 * @param {RouteHealthRegistry} [options.health]
 * @param {CircuitBreaker|false} [options.breaker] false disables
 * @param {RequestDeduper} [options.deduper]
 * @param {(error: unknown, attempt: number) => boolean} [options.shouldRetry]
 * @param {(info: {attempt: number, delayMs: number, error: unknown}) => void} [options.onRetry]
 * @param {{baseMs?: number, maxMs?: number, jitter?: boolean, random?: () => number}} [options.backoff]
 * @param {(attempt: number, signal: AbortSignal|undefined) => Promise<T>} work
 * @returns {Promise<T>}
 */
export function runResilient(options, work) {
  const {
    route = 'unknown',
    dedupeKey = null,
    timeoutMs = 30_000,
    retries = 2,
    signal = undefined,
    health = routeHealth,
    deduper = requestDeduper,
    shouldRetry = null,
    onRetry = null,
    backoff = {}
  } = options ?? {}
  const breaker = options?.breaker === false ? null : (options?.breaker ?? getCircuitBreaker(route))

  const execute = async () => {
    if (breaker && !breaker.canRequest()) {
      const error = new TuboraRouteError(
        `Route "${route}" is temporarily paused after repeated failures or a block.`,
        { route, code: 'circuit-open', blocked: health?.isCoolingDown(route) ?? false, retryable: true }
      )
      error.circuitOpen = true
      throw error
    }
    breaker?.beginRequest()

    let lastError
    for (let attempt = 0; attempt <= retries; attempt++) {
      const startedAt = Date.now()
      try {
        const result = await withTimeout((attemptSignal) => work(attempt, attemptSignal), timeoutMs, signal)
        health?.recordSuccess(route, { latencyMs: Date.now() - startedAt })
        breaker?.recordSuccess()
        return result
      } catch (error) {
        lastError = error
        if (error?.name === 'AbortError' && signal?.aborted) {
          // Caller cancelled (e.g. navigation): not a route failure.
          breaker?.recordSuccess()
          throw error
        }
        const blocked = detectBlockSignal(error).blocked
        const mayRetry = attempt < retries &&
          !blocked &&
          (shouldRetry ? shouldRetry(error, attempt) : isRetryableError(error))
        if (!mayRetry) {
          if (isDefinitiveError(error)) {
            // Private/removed/missing content proves the route itself works;
            // don't punish its health or trip its breaker for it.
            health?.recordSuccess(route, { latencyMs: Date.now() - startedAt })
            breaker?.recordSuccess()
          } else {
            health?.recordFailure(route, error, { blocked })
            breaker?.recordFailure(error)
          }
          throw error
        }
        const delayMs = typeof error?.retryAfterMs === 'number'
          ? Math.min(error.retryAfterMs, 60_000)
          : backoffDelay(attempt, backoff)
        onRetry?.({ attempt, delayMs, error })
        await sleep(delayMs, signal)
      }
    }
    throw lastError
  }

  return dedupeKey ? deduper.run(dedupeKey, execute) : execute()
}

// ---------------------------------------------------------------------------
// Route ladder
// ---------------------------------------------------------------------------

/**
 * Try routes in order (health-ranked when `rankByHealth` is set), skipping
 * routes whose breaker is open unless every route is skipped. Stops early
 * on definitive errors. On total failure throws a TuboraRouteError listing
 * every route tried and why it failed.
 *
 * @template T
 * @param {{name: string, run: (signal: AbortSignal|undefined) => Promise<T>}[]} routes
 * @param {{signal?: AbortSignal, health?: RouteHealthRegistry, rankByHealth?: boolean, onRouteFailure?: (attempt: object) => void}} [options]
 * @returns {Promise<{route: string, data: T, attempts: object[]}>}
 */
export async function runRouteLadder(routes, { signal = undefined, health = routeHealth, rankByHealth = false, onRouteFailure = null } = {}) {
  const ordered = rankByHealth && health ? health.rank(routes) : [...routes]
  const attempts = []
  let lastError = null
  let anyBlocked = false

  const tryRoute = async ({ name, run }) => {
    const startedAt = Date.now()
    try {
      const data = await run(signal)
      attempts.push({ route: name, ok: true, latencyMs: Date.now() - startedAt })
      return { route: name, data, attempts }
    } catch (error) {
      const block = detectBlockSignal(error)
      anyBlocked = anyBlocked || block.blocked || error?.blocked === true
      const attempt = {
        route: name,
        ok: false,
        latencyMs: Date.now() - startedAt,
        blocked: block.blocked || error?.blocked === true,
        kind: block.kind ?? error?.kind ?? null,
        reason: block.reason || errorText(error) || 'Unknown error',
        circuitOpen: error?.circuitOpen === true
      }
      attempts.push(attempt)
      onRouteFailure?.(attempt)
      lastError = error
      if (isDefinitiveError(error) || (error?.name === 'AbortError' && signal?.aborted)) {
        throw toRouteError(error, { route: name, routesTried: attempts })
      }
      return null
    }
  }

  // First pass: routes whose breaker allows a request.
  const skipped = []
  for (const route of ordered) {
    if (signal?.aborted) throw signal.reason ?? createAbortError()
    if (!getCircuitBreaker(route.name).canRequest()) {
      skipped.push(route)
      continue
    }
    const result = await tryRoute(route)
    if (result) return result
  }

  // Everything was breaker-skipped and nothing was actually attempted:
  // try the healthiest skipped route once rather than failing blind.
  if (attempts.length === 0 && skipped.length > 0) {
    const result = await tryRoute(skipped[0])
    if (result) return result
  } else {
    for (const route of skipped) {
      attempts.push({
        route: route.name,
        ok: false,
        blocked: health?.isCoolingDown(route.name) ?? false,
        kind: null,
        reason: 'Skipped: route is cooling down after failures or a block',
        circuitOpen: true
      })
    }
  }

  const finalError = toRouteError(lastError ?? new Error('No route available'), { routesTried: attempts })
  finalError.routesTried = attempts
  finalError.blocked = finalError.blocked || anyBlocked
  if (finalError.blocked) {
    finalError.code = 'blocked'
    finalError.guidance = BLOCK_GUIDANCE
    if (!/blocked/i.test(finalError.message)) {
      finalError.message = `Blocked on every route tried. ${finalError.message}`
    }
  }
  throw finalError
}

// ---------------------------------------------------------------------------
// Innertube client rotation
// ---------------------------------------------------------------------------

/**
 * Client rotation plans per request type. Names match youtubei.js
 * `ClientType` keys; local.js maps them defensively (unknown names are
 * skipped, so a youtubei.js rename degrades to the default client).
 * Blocks are often client-specific, so a blocked WEB request may succeed
 * as ANDROID/IOS/TVHTML5. WEB_EMBEDDED is only used where it is known to
 * return usable data (video info), mirroring the existing age-gate path.
 */
export const CLIENT_ROTATION_PLANS = Object.freeze({
  video: Object.freeze(['WEB', 'WEB_EMBEDDED', 'ANDROID', 'IOS', 'TVHTML5']),
  search: Object.freeze(['WEB', 'ANDROID', 'IOS']),
  channel: Object.freeze(['WEB', 'ANDROID', 'TVHTML5']),
  playlist: Object.freeze(['WEB', 'ANDROID', 'IOS']),
  comments: Object.freeze(['WEB', 'ANDROID']),
  trending: Object.freeze(['WEB', 'TVHTML5', 'ANDROID']),
  suggestions: Object.freeze(['WEB']),
  default: Object.freeze(['WEB', 'ANDROID', 'IOS'])
})

/**
 * @param {string} requestType
 * @returns {string[]} client names to try, best first
 */
export function getClientRotationPlan(requestType) {
  return [...(CLIENT_ROTATION_PLANS[requestType] ?? CLIENT_ROTATION_PLANS.default)]
}

// ---------------------------------------------------------------------------
// Instance lists (Invidious / Piped)
// ---------------------------------------------------------------------------

/**
 * Well-known public Piped API instances. Health scoring skips dead ones;
 * users can override with the `pipedInstanceList` setting.
 */
export const DEFAULT_PIPED_INSTANCES = Object.freeze([
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.leptons.xyz'
])

/**
 * Parse a user-editable instance list setting: JSON array, or
 * newline/comma/space separated URLs. Invalid entries are dropped,
 * duplicates removed, trailing slashes stripped. Only http(s) allowed.
 * @param {unknown} value
 * @param {string[]} [fallback]
 * @returns {string[]}
 */
export function parseInstanceListSetting(value, fallback = []) {
  let entries = []
  if (Array.isArray(value)) {
    entries = value
  } else if (typeof value === 'string' && value.trim() !== '') {
    const trimmed = value.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) entries = parsed
      } catch {
        entries = []
      }
    }
    if (entries.length === 0) {
      entries = trimmed.split(/[\s,;]+/)
    }
  }

  const seen = new Set()
  const result = []
  for (const entry of entries) {
    if (typeof entry !== 'string') continue
    let url
    try {
      url = new URL(entry.trim())
    } catch {
      continue
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue
    const normalised = url.toString().replace(/\/$/, '')
    if (!seen.has(normalised)) {
      seen.add(normalised)
      result.push(normalised)
    }
  }
  return result.length > 0 ? result : [...fallback]
}

/**
 * @param {string[]} instances
 * @param {string} routePrefix e.g. 'invidious' or 'piped'
 * @param {RouteHealthRegistry} [health]
 * @returns {string[]} instances, healthiest first (stable for ties)
 */
export function rankInstances(instances, routePrefix, health = routeHealth) {
  return health
    .rank(instances.map(instance => ({ name: `${routePrefix}:${instance}`, instance })))
    .map(({ instance }) => instance)
}

/**
 * Read resilience settings defensively. `get` may be a Vuex-style getter
 * function `(key) => value`, a plain object, or null/undefined; missing
 * keys simply yield defaults so this works before the coordinator adds
 * the new settings to the store.
 * @param {((key: string) => unknown)|object|null|undefined} get
 */
export function readResilienceSettings(get) {
  const read = (key) => {
    try {
      if (typeof get === 'function') return get(key)
      if (get && typeof get === 'object') return get[key]
    } catch {
      return undefined
    }
    return undefined
  }
  const timeoutMs = Number(read('resilienceTimeoutMs'))
  const maxRetries = Number(read('resilienceMaxRetries'))
  const proxyPerRoute = read('proxyPerRoute')
  return {
    invidiousInstances: parseInstanceListSetting(read('invidiousInstanceList')),
    pipedInstances: parseInstanceListSetting(read('pipedInstanceList'), DEFAULT_PIPED_INSTANCES),
    proxyPerRoute: ['all', 'extraction', 'media', 'off'].includes(proxyPerRoute) ? proxyPerRoute : 'all',
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs >= 1000 ? timeoutMs : 30_000,
    maxRetries: Number.isFinite(maxRetries) && maxRetries >= 0 ? Math.min(5, Math.floor(maxRetries)) : 2,
    backendFallback: read('backendFallback') !== false,
    backendPreference: read('backendPreference') === 'invidious' ? 'invidious' : 'local'
  }
}

// ---------------------------------------------------------------------------
// Global error boundary helpers
// ---------------------------------------------------------------------------

/** Small ring buffer of recent errors, for "export logs" in bug reports. */
export class ErrorLogBuffer {
  constructor(limit = 100) {
    this.limit = limit
    this.entries = []
  }

  add(entry) {
    this.entries.push({
      at: new Date().toISOString(),
      kind: entry?.kind ?? 'error',
      message: String(entry?.message ?? entry ?? 'Unknown error'),
      stack: typeof entry?.stack === 'string' ? entry.stack : undefined,
      route: entry?.route ?? undefined,
      code: entry?.code ?? undefined
    })
    if (this.entries.length > this.limit) {
      this.entries.splice(0, this.entries.length - this.limit)
    }
    return this.entries[this.entries.length - 1]
  }

  toText() {
    return this.entries
      .map(entry => `[${entry.at}] (${entry.kind}) ${entry.message}${entry.stack ? `\n${entry.stack}` : ''}`)
      .join('\n\n')
  }

  clear() {
    this.entries = []
  }
}

export const globalErrorLog = new ErrorLogBuffer(100)

const IGNORED_GLOBAL_ERRORS = [/ResizeObserver loop/i, /Non-Error promise rejection captured/i]

/**
 * Install window-level error handlers feeding an error surface.
 * Coordinator wiring (App.vue, not owned by this workstream):
 *
 *   import FtErrorSurface from './components/FtErrorSurface/FtErrorSurface.vue'
 *   import { installGlobalErrorHandlers, globalErrorLog } from './helpers/resilience'
 *   // in setup(): const globalError = ref(null)
 *   // onMounted(() => installGlobalErrorHandlers({ onError: (e) => { globalError.value = e } }))
 *   // template: <FtErrorSurface v-if="globalError" :error="globalError"
 *   //   @retry="reload" @dismiss="globalError = null" @export-logs="download(globalErrorLog.toText())" />
 *   // Also set app.config.errorHandler in main.js to the same sink.
 *
 * @param {{target?: object, onError?: (error: unknown, kind: string) => void, log?: ErrorLogBuffer, dedupeWindowMs?: number}} [options]
 * @returns {() => void} uninstall function
 */
export function installGlobalErrorHandlers({ target, onError, log = globalErrorLog, dedupeWindowMs = 2000 } = {}) {
  const host = target ?? (typeof window !== 'undefined' ? window : null)
  if (!host || typeof host.addEventListener !== 'function') {
    return () => {}
  }

  let lastMessage = null
  let lastAt = 0
  const report = (error, kind) => {
    const message = errorText(error) || String(error ?? 'Unknown error')
    if (IGNORED_GLOBAL_ERRORS.some(pattern => pattern.test(message))) return
    const now = Date.now()
    if (message === lastMessage && now - lastAt < dedupeWindowMs) return
    lastMessage = message
    lastAt = now
    try {
      log?.add({ kind, message, stack: error?.stack, route: error?.route, code: error?.code })
    } catch { /* logging must never throw */ }
    try {
      onError?.(error, kind)
    } catch { /* the error handler must never throw */ }
  }

  const onWindowError = (event) => report(event?.error ?? event?.message ?? event, 'window-error')
  const onUnhandledRejection = (event) => report(event?.reason ?? event, 'unhandled-rejection')

  host.addEventListener('error', onWindowError)
  host.addEventListener('unhandledrejection', onUnhandledRejection)

  return () => {
    host.removeEventListener?.('error', onWindowError)
    host.removeEventListener?.('unhandledrejection', onUnhandledRejection)
  }
}

/**
 * Adapt a Vuex-like store to the `(key) => value` getter
 * readResilienceSettings expects. Tries the auto-generated `get<Key>`
 * getter first, then raw settings state; both may be absent for new keys.
 * @param {object} store
 * @returns {(key: string) => unknown}
 */
export function settingsGetterFromStore(store) {
  return (key) => {
    const getterId = 'get' + key.charAt(0).toUpperCase() + key.slice(1)
    const fromGetter = store?.getters?.[getterId]
    if (fromGetter !== undefined) return fromGetter
    return store?.state?.settings?.[key]
  }
}
