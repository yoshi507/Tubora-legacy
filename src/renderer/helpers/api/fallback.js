import store from '../../store/index'
import {
  rankInstances,
  readResilienceSettings,
  routeHealth,
  runRouteLadder,
  settingsGetterFromStore
} from '../resilience'
import {
  getLocalChannel,
  getLocalPlaylist,
  getLocalSearchResults,
  getLocalVideoInfo
} from './local'
import {
  checkInvidiousInstanceHealth,
  getInvidiousSearchResults,
  invidiousGetChannelInfo,
  invidiousGetPlaylistInfo,
  invidiousGetVideoInformation,
  withInvidiousInstance
} from './invidious'
import {
  checkPipedInstanceHealth,
  pipedGetChannelInfo,
  pipedGetVideoInfo,
  pipedSearch
} from './piped'

/**
 * Automatic route failover (workstream B): local Innertube -> Invidious
 * instances (health-ranked, user-editable) -> Piped instances, for the
 * metadata/search surfaces where all three can answer.
 *
 * Every function returns `{ route, data, attempts }` where `route` is
 * 'local' | 'invidious' | 'piped' (plus `instance` for the latter two)
 * because the three backends return different shapes — views already
 * branch on backendPreference, so they branch on `route` the same way.
 * Total failure throws a TuboraRouteError listing every route tried,
 * suitable for FtErrorSurface. Definitive failures (private/removed/
 * age-gated) stop the ladder immediately.
 *
 * Respect for user settings: `backendPreference` picks the first route,
 * `backendFallback=false` means "only my preferred route" and the ladder
 * is reduced to that single route. New optional settings (see
 * resilience.js header): `invidiousInstanceList`, `pipedInstanceList`,
 * `proxyPerRoute`, `resilienceTimeoutMs`, `resilienceMaxRetries` — all
 * read defensively, so this works before the coordinator adds them.
 */

function getSettings() {
  try {
    return readResilienceSettings(settingsGetterFromStore(store))
  } catch {
    return readResilienceSettings(null)
  }
}

/**
 * Candidate Invidious instances: user list first, then the selected
 * instance, then the built-in list from the invidious store module.
 * Health-ranked, capped so a total outage doesn't try dozens of hosts.
 * @param {object} settings
 * @returns {string[]}
 */
export function getInvidiousCandidates(settings = getSettings()) {
  const candidates = []
  const push = (url) => {
    if (typeof url === 'string' && url !== '' && !candidates.includes(url.replace(/\/$/, ''))) {
      candidates.push(url.replace(/\/$/, ''))
    }
  }
  settings.invidiousInstances.forEach(push)
  try {
    push(store.getters.getCurrentInvidiousInstanceUrl)
    const builtIn = store.getters.getInvidiousInstancesList
    if (Array.isArray(builtIn)) builtIn.forEach(push)
  } catch {
    // Store not ready: user list / selected instance only.
  }
  return rankInstances(candidates, 'invidious').slice(0, 4)
}

/**
 * Build ladder routes for one operation.
 * @param {object} config
 * @param {() => Promise<any>} config.local
 * @param {() => Promise<any>} config.invidious run against the override instance
 * @param {() => Promise<any>} [config.piped]
 * @param {object} [config.settings]
 */
function buildRoutes({ local, invidious, piped, settings = getSettings() }) {
  const invidiousRoutes = getInvidiousCandidates(settings).map(instance => ({
    name: `invidious:${instance}`,
    run: async () => ({
      route: 'invidious',
      instance,
      data: await withInvidiousInstance(instance, invidious)
    })
  }))
  // If no instance is known yet, still offer the selected-instance route;
  // invidiousAPICall will fail honestly and the ladder moves on.
  if (invidiousRoutes.length === 0) {
    invidiousRoutes.push({
      name: 'invidious:current',
      run: async () => ({ route: 'invidious', instance: null, data: await invidious() })
    })
  }

  const localRoute = {
    name: 'local',
    run: async () => ({ route: 'local', instance: null, data: await local() })
  }
  const pipedRoute = piped
    ? {
        name: 'piped',
        run: async () => {
          const result = await piped()
          return { route: 'piped', instance: result.instance, data: result.data }
        }
      }
    : null

  if (!settings.backendFallback) {
    return settings.backendPreference === 'invidious' ? [invidiousRoutes[0]] : [localRoute]
  }

  const ordered = settings.backendPreference === 'invidious'
    ? [...invidiousRoutes, localRoute]
    : [localRoute, ...invidiousRoutes]
  if (pipedRoute) ordered.push(pipedRoute)
  return ordered
}

async function runLadder(config, options = {}) {
  const routes = buildRoutes(config)
  const { data, attempts } = await runRouteLadder(routes, { signal: options.signal })
  return { ...data, attempts }
}

/**
 * Search with failover. Local/Invidious return their native parsed search
 * shapes; Piped returns raw Piped search JSON.
 */
export function searchWithFallback(query, filters, safetyMode, { page = 1, signal = undefined } = {}) {
  return runLadder({
    local: () => getLocalSearchResults(query, filters, safetyMode),
    invidious: () => getInvidiousSearchResults(query, page, filters),
    piped: () => pipedSearch(query, { signal })
  }, { signal })
}

/**
 * Video metadata/info with failover. Local returns the full
 * {info, poToken, clientInfo, ...} object; Invidious/Piped return their
 * metadata shapes (playback via those routes is the view's existing
 * Invidious path; Piped is metadata-grade).
 */
export function getVideoInfoWithFallback(videoId, { signal = undefined } = {}) {
  return runLadder({
    local: () => getLocalVideoInfo(videoId),
    invidious: () => invidiousGetVideoInformation(videoId),
    piped: () => pipedGetVideoInfo(videoId, { signal })
  }, { signal })
}

/** Channel info with failover. */
export function getChannelInfoWithFallback(channelId, { signal = undefined } = {}) {
  return runLadder({
    local: () => getLocalChannel(channelId),
    invidious: () => invidiousGetChannelInfo(channelId),
    piped: () => pipedGetChannelInfo(channelId, { signal })
  }, { signal })
}

/** Playlist info with failover (Piped has no direct equivalent here). */
export function getPlaylistInfoWithFallback(playlistId, { signal = undefined } = {}) {
  return runLadder({
    local: () => getLocalPlaylist(playlistId),
    invidious: () => invidiousGetPlaylistInfo(playlistId)
  }, { signal })
}

/**
 * Probe candidate instances and return the healthiest reachable one per
 * backend. Probes run in parallel with short timeouts and update route
 * health; use sparingly (e.g. when opening backend settings), not per
 * request — the ladder already learns from real traffic.
 * @returns {Promise<{invidious: string|null, piped: string|null, health: object[]}>}
 */
export async function probeInstanceHealth() {
  const settings = getSettings()
  const invidiousCandidates = getInvidiousCandidates(settings)
  const pipedCandidates = rankInstances(settings.pipedInstances, 'piped').slice(0, 4)

  const [invidiousResults, pipedResults] = await Promise.all([
    Promise.all(invidiousCandidates.map(async instance => ({
      instance,
      ok: await checkInvidiousInstanceHealth(instance)
    }))),
    Promise.all(pipedCandidates.map(async instance => ({
      instance,
      ok: await checkPipedInstanceHealth(instance)
    })))
  ])

  return {
    invidious: invidiousResults.find(result => result.ok)?.instance ?? null,
    piped: pipedResults.find(result => result.ok)?.instance ?? null,
    health: routeHealth.snapshot()
  }
}

/** Current per-route health, for settings/diagnostics UI. */
export function getRouteHealthSnapshot() {
  return routeHealth.snapshot()
}
