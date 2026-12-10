import store from '../../store/index'
import {
  detectBlockSignal,
  rankInstances,
  readResilienceSettings,
  routeHealth,
  runResilient,
  settingsGetterFromStore,
  toRouteError
} from '../resilience'

/**
 * Piped route (workstream B): metadata/search fallback when the local
 * Innertube route is blocked and Invidious is unavailable. Instances are
 * health-ranked, requests are timeout/dedupe/backoff hardened via
 * resilience.js, and every failure is a structured TuboraRouteError.
 *
 * Instance list comes from the `pipedInstanceList` setting when present
 * (JSON array or newline/comma separated), else DEFAULT_PIPED_INSTANCES.
 * Responses are returned close to raw Piped JSON plus `route`/`instance`
 * markers: Piped shapes differ from local/Invidious shapes, so callers
 * must branch on `route` (the fallback ladder in fallback.js does this).
 */

function getInstances(explicitInstances) {
  if (Array.isArray(explicitInstances) && explicitInstances.length > 0) {
    return explicitInstances
  }
  try {
    return readResilienceSettings(settingsGetterFromStore(store)).pipedInstances
  } catch {
    return readResilienceSettings(null).pipedInstances
  }
}

/**
 * One Piped API call against one instance.
 * @param {string} instance
 * @param {string} path e.g. '/search?q=...&filter=all'
 * @param {{signal?: AbortSignal, timeoutMs?: number, fetchFn?: typeof fetch}} [options]
 */
async function pipedAPICall(instance, path, { signal = undefined, timeoutMs = 15_000, fetchFn = fetch } = {}) {
  const route = `piped:${instance}`
  return runResilient(
    {
      route,
      dedupeKey: `piped:${instance}${path}`,
      timeoutMs,
      retries: 1,
      signal
    },
    async (_attempt, attemptSignal) => {
      const response = await fetchFn(`${instance}${path}`, { signal: attemptSignal })
      let json = null
      try {
        json = await response.json()
      } catch {
        // Non-JSON body: fall through to the status-based error below.
      }
      if (!response.ok || json?.error) {
        const error = new Error(json?.error ?? json?.message ?? `Piped request failed (HTTP ${response.status})`)
        error.status = response.status
        const retryAfter = response.headers?.get?.('retry-after')
        if (retryAfter && !Number.isNaN(Number(retryAfter))) {
          error.retryAfterMs = Number(retryAfter) * 1000
        }
        throw error
      }
      return json
    }
  )
}

/**
 * Try instances healthiest-first until one answers. Blocked/dead instances
 * are recorded in route health and skipped next time.
 * @param {string} path
 * @param {{instances?: string[], signal?: AbortSignal, timeoutMs?: number, fetchFn?: typeof fetch}} [options]
 * @returns {Promise<{route: 'piped', instance: string, data: any, attempts: object[]}>}
 */
export async function pipedRequest(path, options = {}) {
  const instances = rankInstances(getInstances(options.instances), 'piped')
  const attempts = []
  let lastError = null

  for (const instance of instances) {
    try {
      const data = await pipedAPICall(instance, path, options)
      attempts.push({ route: `piped:${instance}`, ok: true })
      return { route: 'piped', instance, data, attempts }
    } catch (error) {
      if (error?.name === 'AbortError' && options.signal?.aborted) throw error
      const block = detectBlockSignal(error)
      attempts.push({
        route: `piped:${instance}`,
        ok: false,
        blocked: block.blocked,
        kind: block.kind,
        reason: block.reason || error?.message || 'Unknown error'
      })
      lastError = error
    }
  }

  throw toRouteError(lastError ?? new Error('No Piped instance available'), {
    route: 'piped',
    routesTried: attempts
  })
}

/**
 * @param {string} query
 * @param {{filter?: string, instances?: string[], signal?: AbortSignal}} [options]
 * filter: 'all' | 'videos' | 'channels' | 'playlists' | 'music_songs' | ...
 */
export async function pipedSearch(query, { filter = 'all', ...options } = {}) {
  const params = new URLSearchParams({ q: query, filter })
  return pipedRequest(`/search?${params.toString()}`, options)
}

/**
 * Video metadata + streams. Metadata use is the supported fallback;
 * stream URLs are Piped-proxied and may not suit the Shaka/SABR player.
 * @param {string} videoId
 * @param {object} [options]
 */
export async function pipedGetVideoInfo(videoId, options = {}) {
  return pipedRequest(`/streams/${encodeURIComponent(videoId)}`, options)
}

/**
 * @param {string} channelId
 * @param {object} [options]
 */
export async function pipedGetChannelInfo(channelId, options = {}) {
  return pipedRequest(`/channel/${encodeURIComponent(channelId)}`, options)
}

/**
 * @param {string} query
 * @param {object} [options]
 * @returns {Promise<string[]>}
 */
export async function pipedGetSearchSuggestions(query, options = {}) {
  const { data } = await pipedRequest(`/suggestions?query=${encodeURIComponent(query)}`, options)
  return Array.isArray(data) ? data.filter(entry => typeof entry === 'string') : []
}

/**
 * Lightweight health probe used before committing to an instance.
 * Records the result in route health either way.
 * @param {string} instance
 * @param {{timeoutMs?: number, fetchFn?: typeof fetch}} [options]
 * @returns {Promise<boolean>}
 */
export async function checkPipedInstanceHealth(instance, { timeoutMs = 5000, fetchFn = fetch } = {}) {
  const startedAt = Date.now()
  try {
    await pipedAPICall(instance, '/trending?region=US', { timeoutMs, fetchFn })
    routeHealth.recordSuccess(`piped:${instance}`, { latencyMs: Date.now() - startedAt })
    return true
  } catch (error) {
    routeHealth.recordFailure(`piped:${instance}`, error)
    return false
  }
}
