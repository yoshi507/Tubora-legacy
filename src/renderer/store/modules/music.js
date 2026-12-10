// Tubora Music mode store module.
//
// Follows the existing module pattern (plain state/getters/actions/
// mutations, NOT namespaced — see history.js / playlists.js), so every
// name here is prefixed to avoid collisions in the root store.
//
// The <audio> element itself lives in components/MusicPlayer/MusicPlayer.vue
// (mounted once in App.vue so playback survives navigation). This module
// owns the *intent*: queue, current stream candidates, playing/paused,
// seek requests. The component watches state and drives the element, and
// reports element events (timeupdate/ended/error) back through actions.

import {
  SleepTimer,
  createQueue,
  currentTrack,
  cycleRepeat,
  enqueueTracks,
  loadMusicPrefs,
  normalizeTrack,
  parseVtt,
  pickLyricsSource,
  queueJumpTo,
  queueNext,
  queuePrevious,
  removeFromQueue,
  resolveTrackStream,
  saveMusicPrefs,
  setRepeat,
  setShuffle,
  upNext
} from '../../helpers/musicMode'
import {
  DownloadManager,
  createDownloadUrlResolver,
  totalDownloadSize
} from '../../helpers/downloads'

const prefs = loadMusicPrefs()

const state = {
  musicModeEnabled: prefs.modeEnabled,
  musicAudioOnly: prefs.audioOnly,
  musicVolume: prefs.volume,

  musicQueueState: createQueue([], { shuffle: prefs.shuffle, repeat: prefs.repeat }),
  musicIsPlaying: false,
  musicIsLoadingTrack: false,
  musicCurrentTime: 0,
  musicDuration: null,
  // { time, nonce } — nonce lets the player react to repeated seeks to the
  // same timestamp (e.g. restart).
  musicSeekRequest: null,

  musicStreamCandidates: [],
  musicStreamCandidateIndex: 0,
  musicStreamUrl: null,
  musicStreamIsAudioOnly: true,
  musicStreamSource: null,
  musicError: null,

  musicFullScreenOpen: false,
  musicLyrics: { status: 'idle', source: null, lines: [], text: null },
  musicSleepTimer: { endsAt: null, endOfTrack: false },

  musicDownloads: [],
  musicDownloadsReady: false,
  musicDownloadStorageName: null
}

const getters = {
  getMusicModeEnabled: (state) => state.musicModeEnabled,
  getMusicAudioOnly: (state) => state.musicAudioOnly,
  getMusicVolume: (state) => state.musicVolume,
  getMusicQueueState: (state) => state.musicQueueState,
  getMusicQueue: (state) => state.musicQueueState.queue,
  getMusicQueueIndex: (state) => state.musicQueueState.index,
  getMusicCurrentTrack: (state) => currentTrack(state.musicQueueState),
  getMusicUpNext: (state) => upNext(state.musicQueueState),
  getMusicShuffle: (state) => state.musicQueueState.shuffle,
  getMusicRepeat: (state) => state.musicQueueState.repeat,
  getMusicIsPlaying: (state) => state.musicIsPlaying,
  getMusicIsLoadingTrack: (state) => state.musicIsLoadingTrack,
  getMusicCurrentTime: (state) => state.musicCurrentTime,
  getMusicDuration: (state) => state.musicDuration,
  getMusicSeekRequest: (state) => state.musicSeekRequest,
  getMusicStreamUrl: (state) => state.musicStreamUrl,
  getMusicStreamIsAudioOnly: (state) => state.musicStreamIsAudioOnly,
  getMusicStreamSource: (state) => state.musicStreamSource,
  getMusicError: (state) => state.musicError,
  getMusicFullScreenOpen: (state) => state.musicFullScreenOpen,
  getMusicLyrics: (state) => state.musicLyrics,
  getMusicSleepTimer: (state) => state.musicSleepTimer,
  getMusicDownloads: (state) => state.musicDownloads,
  getMusicDownloadsReady: (state) => state.musicDownloadsReady,
  getMusicDownloadStorageName: (state) => state.musicDownloadStorageName,
  getMusicDownloadsTotalSize: (state) => totalDownloadSize(state.musicDownloads),
  getMusicDownloadForVideo: (state) => (videoId, kind = 'audio') => {
    return state.musicDownloads.find((record) => record._id === `${videoId}:${kind}`) ?? null
  },
  getMusicHasActiveTrack: (state) => currentTrack(state.musicQueueState) !== null
}

const mutations = {
  setMusicModeEnabled(state, enabled) {
    state.musicModeEnabled = enabled
  },
  setMusicAudioOnly(state, audioOnly) {
    state.musicAudioOnly = audioOnly
  },
  setMusicVolume(state, volume) {
    state.musicVolume = volume
  },
  setMusicQueueState(state, queueState) {
    state.musicQueueState = queueState
  },
  setMusicIsPlaying(state, isPlaying) {
    state.musicIsPlaying = isPlaying
  },
  setMusicIsLoadingTrack(state, isLoading) {
    state.musicIsLoadingTrack = isLoading
  },
  setMusicCurrentTime(state, currentTime) {
    state.musicCurrentTime = currentTime
  },
  setMusicDuration(state, duration) {
    state.musicDuration = duration
  },
  setMusicSeekRequest(state, time) {
    state.musicSeekRequest = { time, nonce: (state.musicSeekRequest?.nonce ?? 0) + 1 }
  },
  setMusicStream(state, { candidates, candidateIndex }) {
    state.musicStreamCandidates = candidates
    state.musicStreamCandidateIndex = candidateIndex
    const candidate = candidates[candidateIndex] ?? null
    state.musicStreamUrl = candidate?.url ?? null
    state.musicStreamIsAudioOnly = candidate?.audioOnly ?? true
    state.musicStreamSource = candidate?.source ?? null
  },
  setMusicError(state, error) {
    state.musicError = error
  },
  setMusicFullScreenOpen(state, open) {
    state.musicFullScreenOpen = open
  },
  setMusicLyrics(state, lyrics) {
    state.musicLyrics = lyrics
  },
  setMusicSleepTimer(state, sleepTimer) {
    state.musicSleepTimer = sleepTimer
  },
  setMusicDownloads(state, downloads) {
    state.musicDownloads = downloads
  },
  setMusicDownloadsReady(state, ready) {
    state.musicDownloadsReady = ready
  },
  setMusicDownloadStorageName(state, name) {
    state.musicDownloadStorageName = name
  }
}

// Singletons that must not live in reactive state.
let downloadManager = null
let sleepTimer = null
let loadGeneration = 0

function backendOptions(rootGetters) {
  return {
    backendPreference: rootGetters.getBackendPreference ?? 'local',
    backendFallback: rootGetters.getBackendFallback ?? true,
    proxyVideos: rootGetters.getProxyVideos ?? false,
    invidiousInstanceUrl: rootGetters.getCurrentInvidiousInstanceUrl ?? ''
  }
}

function ensureDownloadManager({ commit, rootGetters }) {
  if (!downloadManager) {
    downloadManager = new DownloadManager({
      resolveUrl: createDownloadUrlResolver({
        getBackendOptions: () => backendOptions(rootGetters)
      }),
      onChange: (records) => commit('setMusicDownloads', records)
    })
    commit('setMusicDownloadStorageName', downloadManager.storage.name)
    downloadManager.ready.then(() => commit('setMusicDownloadsReady', true))
  }
  return downloadManager
}

function ensureSleepTimer({ commit, dispatch }) {
  if (!sleepTimer) {
    sleepTimer = new SleepTimer({
      onExpire: () => {
        commit('setMusicSleepTimer', { endsAt: null, endOfTrack: false })
        dispatch('setMusicPlaying', false)
      }
    })
  }
  return sleepTimer
}

const actions = {
  /**
   * Call once from App.vue after settings/history/playlists are grabbed.
   * Restores persisted mode/prefs and loads the download list.
   */
  async initMusic(context) {
    const restored = loadMusicPrefs()
    context.commit('setMusicModeEnabled', restored.modeEnabled)
    context.commit('setMusicAudioOnly', restored.audioOnly)
    context.commit('setMusicVolume', restored.volume)
    context.commit('setMusicQueueState', createQueue([], {
      shuffle: restored.shuffle,
      repeat: restored.repeat
    }))
    ensureSleepTimer(context)
    await ensureDownloadManager(context).ready
    return restored
  },

  /**
   * Toggle music mode. Returns the new state; the caller (TopNav logo
   * handler) is responsible for routing to /music or back to the landing
   * page, since the store should not own the router.
   */
  toggleMusicMode({ state, commit }) {
    const enabled = !state.musicModeEnabled
    commit('setMusicModeEnabled', enabled)
    saveMusicPrefs({ modeEnabled: enabled })
    return enabled
  },

  setMusicMode({ commit }, enabled) {
    commit('setMusicModeEnabled', enabled)
    saveMusicPrefs({ modeEnabled: enabled })
    return enabled
  },

  async playMusicQueue(context, { tracks, startIndex = 0, shuffle } = {}) {
    const { state, commit, dispatch } = context
    const queueState = createQueue(tracks, {
      startIndex,
      shuffle: shuffle ?? state.musicQueueState.shuffle,
      repeat: state.musicQueueState.repeat
    })
    if (queueState.queue.length === 0) {
      return null
    }
    commit('setMusicQueueState', queueState)
    saveMusicPrefs({ shuffle: queueState.shuffle })
    await dispatch('loadMusicCurrentTrack')
    return currentTrack(queueState)
  },

  async playMusicTrack(context, track) {
    return context.dispatch('playMusicQueue', { tracks: [track], startIndex: 0 })
  },

  enqueueMusicTracks({ state, commit }, { tracks, playNext = false }) {
    const wasEmpty = state.musicQueueState.queue.length === 0
    commit('setMusicQueueState', enqueueTracks(state.musicQueueState, tracks, { playNext }))
    return wasEmpty
  },

  async loadMusicCurrentTrack(context, { startTime = 0 } = {}) {
    const { state, commit, dispatch, rootGetters } = context
    const track = currentTrack(state.musicQueueState)
    if (!track) {
      commit('setMusicStream', { candidates: [], candidateIndex: 0 })
      commit('setMusicIsPlaying', false)
      return null
    }

    const generation = ++loadGeneration
    commit('setMusicIsLoadingTrack', true)
    commit('setMusicError', null)
    commit('setMusicCurrentTime', startTime)
    commit('setMusicDuration', track.lengthSeconds)
    commit('setMusicLyrics', { status: 'loading', source: null, lines: [], text: null })

    try {
      const manager = ensureDownloadManager(context)
      const offlineUrl = await manager.getOfflinePlaybackUrl(track.videoId, 'audio')
      const resolved = await resolveTrackStream(track, {
        ...backendOptions(rootGetters),
        audioOnly: state.musicAudioOnly,
        offlineUrl
      })
      if (generation !== loadGeneration) {
        return null // A newer track superseded this load.
      }

      // Refresh queue metadata with what the backend actually returned.
      const queue = state.musicQueueState.queue.map((entry, index) => {
        return index === state.musicQueueState.index
          ? { ...entry, title: resolved.title, author: resolved.author, thumbnail: resolved.thumbnail, lengthSeconds: resolved.lengthSeconds ?? entry.lengthSeconds, description: resolved.description }
          : entry
      })
      commit('setMusicQueueState', { ...state.musicQueueState, queue })
      commit('setMusicDuration', resolved.lengthSeconds ?? track.lengthSeconds)
      commit('setMusicStream', { candidates: resolved.candidates, candidateIndex: 0 })
      commit('setMusicIsPlaying', true)
      if (startTime > 0) {
        commit('setMusicSeekRequest', startTime)
      }

      dispatch('loadMusicLyrics', {
        captions: resolved.captions,
        description: resolved.description,
        generation
      })

      // Same history record shape Watch writes, so music listening shows
      // up in History / Recently Played like any other playback.
      if (rootGetters.getRememberHistory) {
        dispatch('updateHistory', {
          videoId: track.videoId,
          title: resolved.title,
          author: resolved.author,
          authorId: track.authorId,
          published: track.published,
          description: resolved.description,
          viewCount: null,
          lengthSeconds: resolved.lengthSeconds ?? track.lengthSeconds,
          watchProgress: 0,
          timeWatched: Date.now(),
          isLive: false,
          type: 'video'
        }, { root: true })
      }

      return track
    } catch (error) {
      if (generation !== loadGeneration) {
        return null
      }
      console.error('Tubora Music: failed to load track', error)
      commit('setMusicError', error?.message ?? 'Could not play this track.')
      commit('setMusicIsPlaying', false)
      commit('setMusicLyrics', { status: 'unavailable', source: null, lines: [], text: null })
      return null
    } finally {
      if (generation === loadGeneration) {
        commit('setMusicIsLoadingTrack', false)
      }
    }
  },

  async loadMusicLyrics({ commit }, { captions, description, generation }) {
    const picked = pickLyricsSource({ captions, description })
    if (picked.source === 'description') {
      commit('setMusicLyrics', { status: 'ready', source: 'description', lines: [], text: picked.text })
      return
    }
    if (picked.source !== 'captions') {
      commit('setMusicLyrics', { status: 'unavailable', source: null, lines: [], text: null })
      return
    }
    try {
      const response = await fetch(picked.caption.url)
      if (!response.ok) {
        throw new Error(`Caption fetch failed (HTTP ${response.status})`)
      }
      const lines = parseVtt(await response.text())
      if (generation !== loadGeneration) {
        return
      }
      commit('setMusicLyrics', lines.length > 0
        ? { status: 'ready', source: 'captions', lines, text: null }
        : { status: 'unavailable', source: null, lines: [], text: null })
    } catch (error) {
      console.warn('Tubora Music: lyrics unavailable', error)
      if (generation === loadGeneration) {
        // Description fallback is still better than nothing.
        const fallback = pickLyricsSource({ captions: [], description })
        commit('setMusicLyrics', fallback.source === 'description'
          ? { status: 'ready', source: 'description', lines: [], text: fallback.text }
          : { status: 'unavailable', source: null, lines: [], text: null })
      }
    }
  },

  setMusicPlaying({ commit, getters }, playing) {
    if (playing && !getters.getMusicCurrentTrack) {
      return
    }
    commit('setMusicIsPlaying', playing)
  },

  toggleMusicPlayback({ state, dispatch }) {
    dispatch('setMusicPlaying', !state.musicIsPlaying)
  },

  /** Called by the player component when the <audio> element ends. */
  async musicTrackEnded(context) {
    const timer = ensureSleepTimer(context)
    if (timer.handleTrackEnded()) {
      context.commit('setMusicSleepTimer', { endsAt: null, endOfTrack: false })
      context.commit('setMusicIsPlaying', false)
      return
    }
    await context.dispatch('musicNext', { auto: true })
  },

  async musicNext(context, { auto = false } = {}) {
    const { state, commit, dispatch } = context
    const result = queueNext(state.musicQueueState, { auto })
    if (result.action === 'restart') {
      commit('setMusicSeekRequest', 0)
      commit('setMusicIsPlaying', true)
      return result.track
    }
    if (result.action === 'stop') {
      commit('setMusicIsPlaying', false)
      return null
    }
    commit('setMusicQueueState', result.state)
    await dispatch('loadMusicCurrentTrack')
    return result.track
  },

  async musicPrevious(context) {
    const { state, commit, dispatch } = context
    const result = queuePrevious(state.musicQueueState, { currentTime: state.musicCurrentTime })
    if (result.action === 'restart') {
      commit('setMusicSeekRequest', 0)
      commit('setMusicIsPlaying', true)
      return result.track
    }
    if (result.action === 'stop') {
      return null
    }
    commit('setMusicQueueState', result.state)
    await dispatch('loadMusicCurrentTrack')
    return result.track
  },

  async jumpToMusicQueueIndex(context, queueIndex) {
    const result = queueJumpTo(context.state.musicQueueState, queueIndex)
    if (result.action !== 'play') {
      return null
    }
    context.commit('setMusicQueueState', result.state)
    await context.dispatch('loadMusicCurrentTrack')
    return result.track
  },

  removeMusicQueueIndex({ state, commit, dispatch }, queueIndex) {
    const wasCurrent = queueIndex === state.musicQueueState.index
    const nextState = removeFromQueue(state.musicQueueState, queueIndex)
    commit('setMusicQueueState', nextState)
    if (nextState.queue.length === 0) {
      loadGeneration++
      commit('setMusicStream', { candidates: [], candidateIndex: 0 })
      commit('setMusicIsPlaying', false)
      commit('setMusicFullScreenOpen', false)
    } else if (wasCurrent) {
      dispatch('loadMusicCurrentTrack')
    }
  },

  clearMusicQueue({ commit }) {
    loadGeneration++
    commit('setMusicQueueState', createQueue([], {}))
    commit('setMusicStream', { candidates: [], candidateIndex: 0 })
    commit('setMusicIsPlaying', false)
    commit('setMusicFullScreenOpen', false)
    commit('setMusicError', null)
  },

  toggleMusicShuffle({ state, commit }) {
    const nextState = setShuffle(state.musicQueueState, !state.musicQueueState.shuffle)
    commit('setMusicQueueState', nextState)
    saveMusicPrefs({ shuffle: nextState.shuffle })
  },

  cycleMusicRepeat({ state, commit }) {
    const nextState = cycleRepeat(state.musicQueueState)
    commit('setMusicQueueState', nextState)
    saveMusicPrefs({ repeat: nextState.repeat })
  },

  setMusicRepeatMode({ state, commit }, repeat) {
    const nextState = setRepeat(state.musicQueueState, repeat)
    commit('setMusicQueueState', nextState)
    saveMusicPrefs({ repeat: nextState.repeat })
  },

  /**
   * Audio-only toggle. Re-resolves the current track so the change takes
   * effect immediately, preserving playback position.
   */
  async setMusicAudioOnly(context, audioOnly) {
    const { state, commit, dispatch } = context
    commit('setMusicAudioOnly', audioOnly)
    saveMusicPrefs({ audioOnly })
    if (currentTrack(state.musicQueueState) && state.musicStreamSource !== 'offline') {
      const wasPlaying = state.musicIsPlaying
      const position = state.musicCurrentTime
      await dispatch('loadMusicCurrentTrack', { startTime: position })
      commit('setMusicIsPlaying', wasPlaying)
    }
  },

  setMusicVolume({ commit }, volume) {
    const clamped = Math.min(1, Math.max(0, volume))
    commit('setMusicVolume', clamped)
    saveMusicPrefs({ volume: clamped })
  },

  seekMusic({ commit }, time) {
    commit('setMusicSeekRequest', Math.max(0, time))
    commit('setMusicCurrentTime', Math.max(0, time))
  },

  musicSeekBy({ state, dispatch }, deltaSeconds) {
    dispatch('seekMusic', state.musicCurrentTime + deltaSeconds)
  },

  /** Reported by the player component (throttled there). */
  musicPlaybackProgress({ commit }, { currentTime, duration }) {
    commit('setMusicCurrentTime', currentTime)
    if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
      commit('setMusicDuration', duration)
    }
  },

  /**
   * The <audio> element errored on the current candidate (expired URL,
   * 403, unsupported codec...). Try the next candidate; only surface an
   * error when every candidate has failed.
   */
  musicStreamError({ state, commit }) {
    const nextIndex = state.musicStreamCandidateIndex + 1
    if (nextIndex < state.musicStreamCandidates.length) {
      commit('setMusicStream', { candidates: state.musicStreamCandidates, candidateIndex: nextIndex })
      commit('setMusicSeekRequest', state.musicCurrentTime)
      return true
    }
    commit('setMusicError', 'This track could not be played. The stream may have expired or been blocked; try again or skip to the next track.')
    commit('setMusicIsPlaying', false)
    return false
  },

  setMusicFullScreenOpen({ commit }, open) {
    commit('setMusicFullScreenOpen', open)
  },

  /**
   * @param {object} context
   * @param {number|'end-of-track'|null} minutes null cancels
   */
  setMusicSleepTimer(context, minutes) {
    const timer = ensureSleepTimer(context)
    if (minutes === null) {
      timer.cancel()
      context.commit('setMusicSleepTimer', { endsAt: null, endOfTrack: false })
      saveMusicPrefs({ sleepTimerMinutes: null })
      return
    }
    timer.start(minutes)
    context.commit('setMusicSleepTimer', {
      endsAt: timer.endsAt,
      endOfTrack: timer.endOfTrack
    })
    saveMusicPrefs({ sleepTimerMinutes: typeof minutes === 'number' ? minutes : null })
  },

  // Downloads ---------------------------------------------------------------

  async downloadMusicTrack(context, { track, kind = 'audio' } = {}) {
    const manager = ensureDownloadManager(context)
    const normalized = normalizeTrack(track)
    if (!normalized) {
      throw new Error('Cannot download: track has no videoId')
    }
    return manager.enqueue(normalized, { kind })
  },

  async pauseMusicDownload(context, id) {
    return ensureDownloadManager(context).pause(id)
  },

  async resumeMusicDownload(context, id) {
    return ensureDownloadManager(context).resume(id)
  },

  async cancelMusicDownload(context, id) {
    return ensureDownloadManager(context).cancel(id)
  },

  async removeMusicDownload(context, id) {
    return ensureDownloadManager(context).remove(id)
  },

  async clearCompletedMusicDownloads(context) {
    return ensureDownloadManager(context).clearCompleted()
  },

  /** Metadata-only payload for device sync (never media bytes). */
  exportMusicDownloadsForSync(context) {
    return ensureDownloadManager(context).exportForSync()
  },

  async importMusicDownloadsFromSync(context, payload) {
    return ensureDownloadManager(context).importFromSync(payload)
  }
}

export default {
  state,
  getters,
  actions,
  mutations
}
