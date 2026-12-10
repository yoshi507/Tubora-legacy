<!-- eslint-disable @intlify/vue-i18n/no-raw-text -- TODO: extract Tubora Music strings to locales -->
<template>
  <div class="musicPlayerRoot">
    <!--
      The single <audio> element for music mode. It lives here, mounted once
      in App.vue, so playback persists across route changes. The store owns
      intent (queue/stream/playing); this component drives the element.
    -->
    <!-- eslint-disable-next-line vuejs-accessibility/media-has-caption -- audio-only player; lyrics panel provides text -->
    <audio
      ref="audioElement"
      preload="auto"
      @timeupdate="handleTimeUpdate"
      @loadedmetadata="handleLoadedMetadata"
      @ended="handleEnded"
      @error="handleError"
      @play="handlePlayEvent"
      @pause="handlePauseEvent"
    />

    <div
      v-if="currentTrack && !fullScreenOpen"
      class="miniPlayer"
      role="region"
      aria-label="Music player"
    >
      <div
        class="miniProgress"
        role="slider"
        aria-label="Seek"
        :aria-valuenow="Math.round(progressPercent)"
        aria-valuemin="0"
        aria-valuemax="100"
        tabindex="0"
        @click="seekFromProgressBar"
        @keydown.left.prevent="seekBy(-10)"
        @keydown.right.prevent="seekBy(10)"
      >
        <div
          class="miniProgressFill"
          :style="{ inlineSize: progressPercent + '%' }"
        />
      </div>
      <button
        class="miniArtworkButton"
        :aria-label="`Open full-screen player for ${currentTrack.title}`"
        @click="openFullScreen"
      >
        <img
          class="miniArtwork"
          :src="currentTrack.thumbnail"
          alt=""
          loading="lazy"
        >
      </button>
      <button
        class="miniMeta"
        @click="openFullScreen"
      >
        <span class="miniTitle">{{ currentTrack.title }}</span>
        <span class="miniAuthor">
          {{ currentTrack.author }}
          <template v-if="streamSource === 'offline'"> · Downloaded</template>
          <template v-else-if="!streamIsAudioOnly"> · Video stream (audio-only unavailable)</template>
        </span>
        <span
          v-if="error"
          class="miniError"
        >{{ error }}</span>
      </button>
      <div class="miniControls">
        <button
          class="miniControlButton"
          aria-label="Previous track"
          @click="previous"
        >
          <FontAwesomeIcon :icon="['fas', 'step-backward']" />
        </button>
        <button
          class="miniControlButton miniPlayButton"
          :aria-label="isPlaying ? 'Pause' : 'Play'"
          @click="togglePlayback"
        >
          <FontAwesomeIcon :icon="['fas', isLoadingTrack ? 'sync' : isPlaying ? 'pause' : 'play']" />
        </button>
        <button
          class="miniControlButton"
          aria-label="Next track"
          @click="next"
        >
          <FontAwesomeIcon :icon="['fas', 'step-forward']" />
        </button>
        <button
          class="miniControlButton miniCloseButton"
          aria-label="Stop and clear queue"
          @click="close"
        >
          <FontAwesomeIcon :icon="['fas', 'times']" />
        </button>
      </div>
    </div>

    <MusicFullScreen v-if="fullScreenOpen && currentTrack" />
  </div>
</template>

<script setup>
import { FontAwesomeIcon } from '@fortawesome/vue-fontawesome'
import { computed, onBeforeUnmount, onMounted, useTemplateRef, watch } from 'vue'

import MusicFullScreen from './MusicFullScreen.vue'

import store from '../../store/index'
import {
  getNativeMusicBridge,
  notifyNativeBridge,
  setupMediaSession,
  updateMediaSession
} from '../../helpers/musicMode'

const audioElement = useTemplateRef('audioElement')

const currentTrack = computed(() => store.getters.getMusicCurrentTrack)
const isPlaying = computed(() => store.getters.getMusicIsPlaying)
const isLoadingTrack = computed(() => store.getters.getMusicIsLoadingTrack)
const streamUrl = computed(() => store.getters.getMusicStreamUrl)
const streamIsAudioOnly = computed(() => store.getters.getMusicStreamIsAudioOnly)
const streamSource = computed(() => store.getters.getMusicStreamSource)
const currentTime = computed(() => store.getters.getMusicCurrentTime)
const duration = computed(() => store.getters.getMusicDuration)
const volume = computed(() => store.getters.getMusicVolume)
const seekRequest = computed(() => store.getters.getMusicSeekRequest)
const fullScreenOpen = computed(() => store.getters.getMusicFullScreenOpen)
const error = computed(() => store.getters.getMusicError)

const progressPercent = computed(() => {
  if (!duration.value || duration.value <= 0) {
    return 0
  }
  return Math.min(100, (currentTime.value / duration.value) * 100)
})

let lastProgressReport = 0
let nativeCommandListener = null

function playElement() {
  const audio = audioElement.value
  if (!audio || !streamUrl.value) {
    return
  }
  // Autoplay policies: play() rejects if there was no user gesture yet
  // (e.g. restored session). Surface that as paused, not as an error.
  audio.play().catch(() => {
    store.dispatch('setMusicPlaying', false)
  })
}

watch(streamUrl, (url) => {
  const audio = audioElement.value
  if (!audio) {
    return
  }
  if (!url) {
    audio.removeAttribute('src')
    audio.load()
    return
  }
  if (audio.src !== url) {
    // A URL change with a non-zero position means a fallback candidate or
    // an audio-only toggle mid-track: restore position once metadata loads.
    // (A genuinely new track resets currentTime to 0 in the store first.)
    const resumeAt = currentTime.value
    if (resumeAt > 2) {
      const applyResume = () => {
        audio.currentTime = resumeAt
        audio.removeEventListener('loadedmetadata', applyResume)
      }
      audio.addEventListener('loadedmetadata', applyResume)
    }
    audio.src = url
    audio.load()
  }
  if (isPlaying.value) {
    playElement()
  }
})

watch(isPlaying, (playing) => {
  const audio = audioElement.value
  if (!audio) {
    return
  }
  if (playing) {
    playElement()
  } else {
    audio.pause()
  }
  updateMediaSession(currentTrack.value, {
    playing,
    currentTime: audio.currentTime,
    duration: audio.duration
  })
  notifyNativeBridge(currentTrack.value, {
    playing,
    currentTime: audio.currentTime,
    duration: Number.isFinite(audio.duration) ? audio.duration : null
  })
})

watch(seekRequest, (request) => {
  const audio = audioElement.value
  if (!audio || !request) {
    return
  }
  if (Number.isFinite(audio.duration) || audio.readyState > 0) {
    audio.currentTime = request.time
  } else {
    // Metadata not loaded yet: apply once it is.
    const applySeek = () => {
      audio.currentTime = request.time
      audio.removeEventListener('loadedmetadata', applySeek)
    }
    audio.addEventListener('loadedmetadata', applySeek)
  }
})

watch(volume, (value) => {
  if (audioElement.value) {
    audioElement.value.volume = value
  }
})

watch(currentTrack, (track) => {
  updateMediaSession(track, { playing: isPlaying.value })
  // Reserve page-bottom space so the fixed mini-player never covers content.
  document.documentElement.style.setProperty(
    '--music-mini-player-height',
    track ? '92px' : '0px'
  )
}, { immediate: true })

function handleTimeUpdate() {
  const audio = audioElement.value
  if (!audio) {
    return
  }
  const now = Date.now()
  if (now - lastProgressReport < 500) {
    return
  }
  lastProgressReport = now
  store.dispatch('musicPlaybackProgress', {
    currentTime: audio.currentTime,
    duration: audio.duration
  })
  updateMediaSession(currentTrack.value, {
    playing: isPlaying.value,
    currentTime: audio.currentTime,
    duration: audio.duration
  })
}

function handleLoadedMetadata() {
  const audio = audioElement.value
  if (audio) {
    audio.volume = volume.value
    store.dispatch('musicPlaybackProgress', {
      currentTime: audio.currentTime,
      duration: audio.duration
    })
    if (isPlaying.value) {
      playElement()
    }
  }
}

function handleEnded() {
  store.dispatch('musicTrackEnded')
}

function handleError() {
  const audio = audioElement.value
  // Ignore errors from clearing the src (queue cleared / track removed).
  if (!audio || !streamUrl.value || !audio.src) {
    return
  }
  store.dispatch('musicStreamError')
}

function handlePlayEvent() {
  if (!isPlaying.value) {
    store.dispatch('setMusicPlaying', true)
  }
}

function handlePauseEvent() {
  // 'pause' also fires at end-of-track before 'ended'; only sync when the
  // element genuinely paused mid-track (e.g. OS media controls).
  const audio = audioElement.value
  if (isPlaying.value && audio && !audio.ended) {
    store.dispatch('setMusicPlaying', false)
  }
}

function togglePlayback() {
  store.dispatch('toggleMusicPlayback')
}

function next() {
  store.dispatch('musicNext')
}

function previous() {
  store.dispatch('musicPrevious')
}

function close() {
  store.dispatch('clearMusicQueue')
}

function openFullScreen() {
  store.dispatch('setMusicFullScreenOpen', true)
}

function seekBy(deltaSeconds) {
  store.dispatch('musicSeekBy', deltaSeconds)
}

function seekFromProgressBar(event) {
  if (!duration.value) {
    return
  }
  const rect = event.currentTarget.getBoundingClientRect()
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
  store.dispatch('seekMusic', ratio * duration.value)
}

onMounted(async () => {
  // Media Session = lock-screen / OS overlay / desktop media keys where
  // the platform supports it. Android background audio additionally needs
  // the native plugin documented in helpers/musicMode.js.
  setupMediaSession({
    onPlay: () => store.dispatch('setMusicPlaying', true),
    onPause: () => store.dispatch('setMusicPlaying', false),
    onNext: () => store.dispatch('musicNext'),
    onPrevious: () => store.dispatch('musicPrevious'),
    onSeek: (seekTime, offset) => {
      if (typeof seekTime === 'number') {
        store.dispatch('seekMusic', seekTime)
      } else if (typeof offset === 'number') {
        store.dispatch('musicSeekBy', offset)
      }
    }
  })

  const bridge = getNativeMusicBridge()
  if (bridge?.addListener) {
    try {
      nativeCommandListener = await bridge.addListener('remoteCommand', ({ command, seekTime }) => {
        switch (command) {
          case 'play':
            store.dispatch('setMusicPlaying', true)
            break
          case 'pause':
            store.dispatch('setMusicPlaying', false)
            break
          case 'next':
            store.dispatch('musicNext')
            break
          case 'previous':
            store.dispatch('musicPrevious')
            break
          case 'seek':
            if (typeof seekTime === 'number') {
              store.dispatch('seekMusic', seekTime)
            }
            break
        }
      })
    } catch (bridgeError) {
      console.warn('TuboraMusic native bridge listener failed', bridgeError)
    }
  }
})

onBeforeUnmount(() => {
  nativeCommandListener?.remove?.()
  document.documentElement.style.setProperty('--music-mini-player-height', '0px')
  updateMediaSession(null, { playing: false })
  notifyNativeBridge(null, { playing: false })
})
</script>

<style>
/* Unscoped on purpose: reserve scroll space for the fixed mini-player.
   The variable is set by MusicPlayer.vue when a track is active. */
.routerView {
  padding-block-end: var(--music-mini-player-height, 0px);
}
</style>

<style scoped>
.miniPlayer {
  position: fixed;
  inset-inline: 12px;
  inset-block-end: calc(12px + env(safe-area-inset-bottom));
  z-index: 1200;
  display: flex;
  align-items: center;
  gap: 12px;
  max-inline-size: 760px;
  margin-inline: auto;
  padding: 10px 14px;
  border-radius: 18px;
  color: var(--primary-text-color);
  background: color-mix(in srgb, var(--card-bg-color) 78%, transparent);
  border: 1px solid color-mix(in srgb, var(--primary-text-color) 14%, transparent);
  box-shadow: 0 12px 40px rgb(0 0 0 / 35%);
  backdrop-filter: blur(18px) saturate(1.4);
}

@media only screen and (width <= 680px) {
  .miniPlayer {
    /* Sit above the floating glass bottom nav pill. */
    inset-block-end: calc(
      var(--safe-bottom, 0px) + var(--glass-nav-height, 64px) +
      var(--glass-bar-offset, 10px) * 2 + env(safe-area-inset-bottom)
    );
  }
}

.miniProgress {
  position: absolute;
  inset-block-start: 0;
  inset-inline: 14px;
  block-size: 12px;
  cursor: pointer;
}

.miniProgress::before {
  content: '';
  position: absolute;
  inset-block-start: 0;
  inset-inline: 0;
  block-size: 3px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--primary-text-color) 18%, transparent);
}

.miniProgressFill {
  position: absolute;
  inset-block-start: 0;
  inset-inline-start: 0;
  block-size: 3px;
  border-radius: 3px;
  background: var(--accent-color, #29abe1);
  transition: inline-size 0.4s linear;
}

.miniArtworkButton {
  flex: none;
  padding: 0;
  border: 0;
  background: none;
  cursor: pointer;
}

.miniArtwork {
  inline-size: 52px;
  block-size: 52px;
  border-radius: 10px;
  object-fit: cover;
  display: block;
}

.miniMeta {
  flex: 1 1 auto;
  min-inline-size: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  text-align: start;
  cursor: pointer;
}

.miniTitle {
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-inline-size: 100%;
}

.miniAuthor {
  font-size: 0.85em;
  color: var(--secondary-text-color);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-inline-size: 100%;
}

.miniError {
  font-size: 0.8em;
  color: var(--destructive-color, #f44336);
}

.miniControls {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
}

.miniControlButton {
  inline-size: 40px;
  block-size: 40px;
  border: 0;
  border-radius: 50%;
  background: none;
  color: inherit;
  font-size: 16px;
  cursor: pointer;
}

.miniControlButton:hover {
  background: color-mix(in srgb, var(--primary-text-color) 10%, transparent);
}

.miniPlayButton {
  inline-size: 48px;
  block-size: 48px;
  font-size: 20px;
  background: var(--accent-color, #29abe1);
  color: #fff;
}

.miniPlayButton:hover {
  background: var(--accent-color, #29abe1);
  filter: brightness(1.1);
}

@media only screen and (width <= 480px) {
  .miniCloseButton {
    display: none;
  }
}
</style>
