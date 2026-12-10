<!-- eslint-disable @intlify/vue-i18n/no-raw-text -- TODO: extract Tubora Music strings to locales -->
<template>
  <div
    class="fullScreen"
    role="dialog"
    aria-modal="true"
    :aria-label="`Now playing: ${currentTrack.title}`"
    :style="{ '--music-tint': tintCss }"
  >
    <div class="fullScreenBackdrop" />
    <div class="fullScreenContent">
      <header class="fullScreenHeader">
        <button
          class="iconButton"
          aria-label="Close full-screen player"
          @click="close"
        >
          <FontAwesomeIcon :icon="['fas', 'chevron-down']" />
        </button>
        <span class="fullScreenHeaderTitle">Tubora Music</span>
        <button
          class="iconButton"
          :aria-label="showQueue ? 'Hide queue' : 'Show queue'"
          @click="showQueue = !showQueue"
        >
          <FontAwesomeIcon :icon="['fas', 'list']" />
        </button>
      </header>

      <div class="fullScreenMain">
        <section class="nowPlaying">
          <img
            class="artwork"
            :src="artworkUrl"
            alt=""
          >
          <h2 class="trackTitle">
            {{ currentTrack.title }}
          </h2>
          <p class="trackAuthor">
            {{ currentTrack.author }}
          </p>
          <p
            v-if="streamSource === 'offline'"
            class="streamNote"
          >
            Playing downloaded copy
          </p>
          <p
            v-else-if="!streamIsAudioOnly"
            class="streamNote"
          >
            Audio-only stream unavailable — playing the combined stream
          </p>
          <p
            v-if="error"
            class="streamError"
          >
            {{ error }}
          </p>

          <div class="seekRow">
            <span>{{ formatTrackTime(currentTime) }}</span>
            <input
              class="seekSlider"
              type="range"
              min="0"
              :max="duration || 0"
              step="1"
              :value="currentTime"
              aria-label="Seek"
              @change="seek"
            >
            <span>{{ formatTrackTime(duration) }}</span>
          </div>

          <div class="controls">
            <button
              class="iconButton toggleButton"
              :class="{ active: shuffle }"
              :aria-label="shuffle ? 'Shuffle on' : 'Shuffle off'"
              :aria-pressed="shuffle"
              @click="toggleShuffle"
            >
              <FontAwesomeIcon :icon="['fas', 'random']" />
            </button>
            <button
              class="iconButton controlButton"
              aria-label="Previous track"
              @click="previous"
            >
              <FontAwesomeIcon :icon="['fas', 'step-backward']" />
            </button>
            <button
              class="playButton"
              :aria-label="isPlaying ? 'Pause' : 'Play'"
              @click="togglePlayback"
            >
              <FontAwesomeIcon :icon="['fas', isLoadingTrack ? 'sync' : isPlaying ? 'pause' : 'play']" />
            </button>
            <button
              class="iconButton controlButton"
              aria-label="Next track"
              @click="next"
            >
              <FontAwesomeIcon :icon="['fas', 'step-forward']" />
            </button>
            <button
              class="iconButton toggleButton"
              :class="{ active: repeat !== 'off' }"
              :aria-label="`Repeat: ${repeat}`"
              @click="cycleRepeat"
            >
              <FontAwesomeIcon :icon="['fas', 'retweet']" />
              <span
                v-if="repeat === 'one'"
                class="repeatOneBadge"
              >1</span>
            </button>
          </div>

          <div class="optionsRow">
            <label class="optionToggle">
              <input
                type="checkbox"
                :checked="audioOnly"
                @change="setAudioOnly"
              >
              Audio only
            </label>
            <label class="optionSelect">
              <FontAwesomeIcon :icon="['fas', 'moon']" />
              <select
                :value="sleepTimerValue"
                aria-label="Sleep timer"
                @change="setSleepTimer"
              >
                <option value="">
                  Sleep timer off
                </option>
                <option value="5">
                  5 minutes
                </option>
                <option value="15">
                  15 minutes
                </option>
                <option value="30">
                  30 minutes
                </option>
                <option value="60">
                  1 hour
                </option>
                <option value="end-of-track">
                  End of track
                </option>
              </select>
              <span
                v-if="sleepRemainingText"
                class="sleepRemaining"
              >{{ sleepRemainingText }}</span>
            </label>
            <button
              class="optionButton"
              :disabled="download?.status === 'downloading' || download?.status === 'queued'"
              @click="downloadCurrent"
            >
              <FontAwesomeIcon :icon="['fas', download?.status === 'complete' && !download?.remoteOnly ? 'check' : 'download']" />
              {{ downloadLabel }}
            </button>
          </div>

          <div class="volumeRow">
            <FontAwesomeIcon :icon="['fas', 'volume-high']" />
            <input
              type="range"
              min="0"
              max="1"
              step="0.01"
              :value="volume"
              aria-label="Volume"
              @input="setVolume"
            >
          </div>
        </section>

        <section
          v-if="showQueue"
          class="queuePanel"
          aria-label="Queue"
        >
          <h3>Queue</h3>
          <ol class="queueList">
            <li
              v-for="(track, index) in queue"
              :key="track.videoId + '-' + index"
              class="queueItem"
              :class="{ current: index === queueIndex }"
            >
              <button
                class="queueItemMain"
                @click="jumpTo(index)"
              >
                <img
                  class="queueArtwork"
                  :src="track.thumbnail"
                  alt=""
                  loading="lazy"
                >
                <span class="queueMeta">
                  <span class="queueTitle">{{ track.title }}</span>
                  <span class="queueAuthor">{{ track.author }}</span>
                </span>
                <span class="queueDuration">{{ formatTrackTime(track.lengthSeconds) }}</span>
              </button>
              <button
                class="iconButton queueRemove"
                :aria-label="`Remove ${track.title} from queue`"
                @click="removeFromQueue(index)"
              >
                <FontAwesomeIcon :icon="['fas', 'times']" />
              </button>
            </li>
          </ol>
        </section>

        <section
          v-else
          class="lyricsPanel"
          aria-label="Lyrics"
        >
          <h3>Lyrics</h3>
          <p
            v-if="lyrics.status === 'loading'"
            class="lyricsNote"
          >
            Looking for lyrics…
          </p>
          <template v-else-if="lyrics.status === 'ready' && lyrics.lines.length > 0">
            <p class="lyricsNote">
              From this video's captions
            </p>
            <div
              ref="lyricsLines"
              class="lyricsLines"
            >
              <p
                v-for="(line, index) in lyrics.lines"
                :key="index"
                class="lyricsLine"
                :class="{ active: index === activeLyricIndex }"
                role="button"
                tabindex="0"
                @click="seekToLyric(line)"
                @keydown.enter="seekToLyric(line)"
              >
                {{ line.text }}
              </p>
            </div>
          </template>
          <template v-else-if="lyrics.status === 'ready' && lyrics.text">
            <p class="lyricsNote">
              From the video description
            </p>
            <pre class="lyricsText">{{ lyrics.text }}</pre>
          </template>
          <p
            v-else
            class="lyricsNote"
          >
            Lyrics aren't available for this track. Tubora shows lyrics from
            the video's captions or description when the uploader provides
            them — there's no separate lyrics database.
          </p>
        </section>
      </div>
    </div>
  </div>
</template>

<script setup>
import { FontAwesomeIcon } from '@fortawesome/vue-fontawesome'
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue'

import store from '../../store/index'
import {
  fallbackTintForTrack,
  formatTrackTime,
  tintFromPixels,
  tintToCss
} from '../../helpers/musicMode'

const showQueue = ref(false)
const tintCss = ref('hsl(210 65% 32%)')
const lyricsLines = useTemplateRef('lyricsLines')
const now = ref(Date.now())
let clockInterval = null

const currentTrack = computed(() => store.getters.getMusicCurrentTrack)
const queue = computed(() => store.getters.getMusicQueue)
const queueIndex = computed(() => store.getters.getMusicQueueIndex)
const isPlaying = computed(() => store.getters.getMusicIsPlaying)
const isLoadingTrack = computed(() => store.getters.getMusicIsLoadingTrack)
const currentTime = computed(() => store.getters.getMusicCurrentTime)
const duration = computed(() => store.getters.getMusicDuration)
const shuffle = computed(() => store.getters.getMusicShuffle)
const repeat = computed(() => store.getters.getMusicRepeat)
const audioOnly = computed(() => store.getters.getMusicAudioOnly)
const volume = computed(() => store.getters.getMusicVolume)
const lyrics = computed(() => store.getters.getMusicLyrics)
const sleepTimer = computed(() => store.getters.getMusicSleepTimer)
const streamIsAudioOnly = computed(() => store.getters.getMusicStreamIsAudioOnly)
const streamSource = computed(() => store.getters.getMusicStreamSource)
const error = computed(() => store.getters.getMusicError)
const download = computed(() => {
  return currentTrack.value
    ? store.getters.getMusicDownloadForVideo(currentTrack.value.videoId, 'audio')
    : null
})

const artworkUrl = computed(() => {
  return currentTrack.value?.thumbnail?.replace('hqdefault', 'maxresdefault') ??
    currentTrack.value?.thumbnail
})

const downloadLabel = computed(() => {
  const record = download.value
  if (!record) return 'Download'
  switch (record.status) {
    case 'complete':
      return record.remoteOnly ? 'Download on this device' : 'Downloaded'
    case 'downloading':
      return `Downloading ${Math.round(record.progress * 100)}%`
    case 'queued':
      return 'Queued'
    case 'paused':
      return 'Resume download'
    case 'failed':
      return 'Retry download'
    default:
      return 'Download'
  }
})

const sleepTimerValue = computed(() => {
  if (sleepTimer.value.endOfTrack) return 'end-of-track'
  if (sleepTimer.value.endsAt) {
    // Show the originally chosen bucket while it counts down.
    const minutes = Math.ceil((sleepTimer.value.endsAt - now.value) / 60000)
    return String([5, 15, 30, 60].find((option) => minutes <= option) ?? 60)
  }
  return ''
})

const sleepRemainingText = computed(() => {
  if (sleepTimer.value.endOfTrack) return 'Stops at end of track'
  if (sleepTimer.value.endsAt) {
    const remaining = Math.max(0, sleepTimer.value.endsAt - now.value)
    return `Stops in ${formatTrackTime(remaining / 1000)}`
  }
  return ''
})

const activeLyricIndex = computed(() => {
  const lines = lyrics.value.lines
  let active = -1
  for (let i = 0; i < lines.length; i++) {
    if (currentTime.value >= lines[i].start) {
      active = i
    } else {
      break
    }
  }
  return active
})

watch(activeLyricIndex, (index) => {
  const container = lyricsLines.value
  const line = container?.children?.[index]
  line?.scrollIntoView({ block: 'center', behavior: 'smooth' })
})

// Artwork-derived tint: sample the thumbnail on a tiny canvas. If CORS
// blocks pixel reads, fall back to a deterministic per-track colour.
watch(currentTrack, (track) => {
  if (!track) return
  tintCss.value = fallbackTintForTrack(track)
  const image = new Image()
  image.crossOrigin = 'anonymous'
  image.onload = () => {
    try {
      const canvas = document.createElement('canvas')
      canvas.width = 24
      canvas.height = 24
      const context = canvas.getContext('2d')
      context.drawImage(image, 0, 0, 24, 24)
      const tint = tintFromPixels(context.getImageData(0, 0, 24, 24).data)
      if (tint && currentTrack.value?.videoId === track.videoId) {
        tintCss.value = tintToCss(tint)
      }
    } catch {
      // Tainted canvas / decode failure: keep the fallback tint.
    }
  }
  image.src = track.thumbnail
}, { immediate: true })

function close() {
  store.dispatch('setMusicFullScreenOpen', false)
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

function toggleShuffle() {
  store.dispatch('toggleMusicShuffle')
}

function cycleRepeat() {
  store.dispatch('cycleMusicRepeat')
}

function seek(event) {
  store.dispatch('seekMusic', Number(event.target.value))
}

function seekToLyric(line) {
  store.dispatch('seekMusic', line.start)
}

function setAudioOnly(event) {
  store.dispatch('setMusicAudioOnly', event.target.checked)
}

function setVolume(event) {
  store.dispatch('setMusicVolume', Number(event.target.value))
}

function setSleepTimer(event) {
  const value = event.target.value
  if (value === '') {
    store.dispatch('setMusicSleepTimer', null)
  } else if (value === 'end-of-track') {
    store.dispatch('setMusicSleepTimer', 'end-of-track')
  } else {
    store.dispatch('setMusicSleepTimer', Number(value))
  }
}

function downloadCurrent() {
  const record = download.value
  if (record && ['paused', 'failed'].includes(record.status)) {
    store.dispatch('resumeMusicDownload', record._id)
  } else if (!record || record.remoteOnly || record.status === 'cancelled') {
    store.dispatch('downloadMusicTrack', { track: currentTrack.value, kind: 'audio' })
  }
}

function jumpTo(index) {
  store.dispatch('jumpToMusicQueueIndex', index)
}

function removeFromQueue(index) {
  store.dispatch('removeMusicQueueIndex', index)
}

function handleKeydown(event) {
  if (event.key === 'Escape') {
    close()
  }
}

onMounted(() => {
  document.addEventListener('keydown', handleKeydown)
  clockInterval = setInterval(() => {
    now.value = Date.now()
  }, 1000)
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', handleKeydown)
  clearInterval(clockInterval)
})
</script>

<style scoped>
.fullScreen {
  position: fixed;
  inset: 0;
  z-index: 1300;
  color: #fff;
  overflow-y: auto;
}

.fullScreenBackdrop {
  position: fixed;
  inset: 0;
  background:
    radial-gradient(120% 90% at 50% 0%, var(--music-tint) 0%, transparent 70%),
    linear-gradient(180deg, color-mix(in srgb, var(--music-tint) 55%, #000) 0%, #0b0e14 78%);
  transition: background 0.6s ease;
}

.fullScreenContent {
  position: relative;
  max-inline-size: 1100px;
  margin-inline: auto;
  padding: calc(14px + env(safe-area-inset-top)) 20px calc(28px + env(safe-area-inset-bottom));
}

.fullScreenHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.fullScreenHeaderTitle {
  font-weight: 600;
  letter-spacing: 0.04em;
  opacity: 0.85;
}

.fullScreenMain {
  display: grid;
  grid-template-columns: minmax(300px, 480px) 1fr;
  gap: 36px;
  margin-block-start: 18px;
  align-items: start;
}

@media only screen and (width <= 820px) {
  .fullScreenMain {
    grid-template-columns: 1fr;
  }
}

.nowPlaying {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
}

.artwork {
  inline-size: min(78vw, 420px);
  aspect-ratio: 1;
  object-fit: cover;
  border-radius: 20px;
  box-shadow: 0 24px 70px rgb(0 0 0 / 55%);
  background: rgb(255 255 255 / 8%);
}

.trackTitle {
  margin-block: 22px 4px;
  font-size: 1.45rem;
  line-height: 1.25;
}

.trackAuthor {
  margin: 0;
  opacity: 0.8;
  font-size: 1.05rem;
}

.streamNote {
  margin-block: 8px 0;
  font-size: 0.85rem;
  opacity: 0.7;
}

.streamError {
  margin-block: 8px 0;
  font-size: 0.9rem;
  color: #ff8a80;
}

.seekRow {
  inline-size: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  margin-block-start: 20px;
  font-variant-numeric: tabular-nums;
  font-size: 0.85rem;
}

.seekSlider {
  flex: 1;
  accent-color: #fff;
}

.controls {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-block-start: 12px;
}

.iconButton {
  position: relative;
  inline-size: 44px;
  block-size: 44px;
  border: 0;
  border-radius: 50%;
  background: rgb(255 255 255 / 10%);
  color: #fff;
  font-size: 17px;
  cursor: pointer;
  backdrop-filter: blur(10px);
}

.iconButton:hover {
  background: rgb(255 255 255 / 18%);
}

.controlButton {
  inline-size: 54px;
  block-size: 54px;
  font-size: 20px;
}

.playButton {
  inline-size: 72px;
  block-size: 72px;
  border: 0;
  border-radius: 50%;
  background: #fff;
  color: #111;
  font-size: 26px;
  cursor: pointer;
  box-shadow: 0 10px 30px rgb(0 0 0 / 40%);
}

.toggleButton {
  opacity: 0.65;
}

.toggleButton.active {
  opacity: 1;
  color: var(--accent-color, #29abe1);
  background: rgb(255 255 255 / 20%);
}

.repeatOneBadge {
  position: absolute;
  inset-block-start: 4px;
  inset-inline-end: 6px;
  font-size: 10px;
  font-weight: 700;
}

.optionsRow {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 14px;
  margin-block-start: 22px;
  font-size: 0.92rem;
}

.optionToggle,
.optionSelect {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  cursor: pointer;
}

.optionSelect select {
  background: rgb(255 255 255 / 12%);
  color: #fff;
  border: 1px solid rgb(255 255 255 / 25%);
  border-radius: 8px;
  padding: 5px 7px;
}

.optionSelect option {
  color: #111;
}

.sleepRemaining {
  opacity: 0.75;
  font-size: 0.85em;
}

.optionButton {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  border: 1px solid rgb(255 255 255 / 25%);
  border-radius: 999px;
  background: rgb(255 255 255 / 10%);
  color: #fff;
  padding: 7px 14px;
  cursor: pointer;
}

.optionButton:disabled {
  opacity: 0.6;
  cursor: default;
}

.volumeRow {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-block-start: 18px;
  inline-size: min(320px, 80%);
}

.volumeRow input {
  flex: 1;
  accent-color: #fff;
}

.queuePanel,
.lyricsPanel {
  background: rgb(255 255 255 / 8%);
  border: 1px solid rgb(255 255 255 / 14%);
  border-radius: 18px;
  padding: 18px 20px;
  backdrop-filter: blur(16px) saturate(1.3);
  max-block-size: calc(100dvb - 150px);
  overflow-y: auto;
}

.queuePanel h3,
.lyricsPanel h3 {
  margin-block-start: 0;
}

.queueList {
  list-style: none;
  margin: 0;
  padding: 0;
}

.queueItem {
  display: flex;
  align-items: center;
  gap: 6px;
  border-radius: 12px;
  padding: 6px;
}

.queueItem.current {
  background: rgb(255 255 255 / 14%);
}

.queueItemMain {
  flex: 1;
  min-inline-size: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  border: 0;
  background: none;
  color: inherit;
  text-align: start;
  cursor: pointer;
  padding: 0;
}

.queueArtwork {
  inline-size: 46px;
  block-size: 46px;
  border-radius: 8px;
  object-fit: cover;
  flex: none;
}

.queueMeta {
  flex: 1;
  min-inline-size: 0;
  display: flex;
  flex-direction: column;
}

.queueTitle,
.queueAuthor {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.queueAuthor {
  opacity: 0.75;
  font-size: 0.88em;
}

.queueDuration {
  opacity: 0.75;
  font-variant-numeric: tabular-nums;
  font-size: 0.88em;
}

.queueRemove {
  inline-size: 34px;
  block-size: 34px;
  font-size: 13px;
  flex: none;
}

.lyricsNote {
  opacity: 0.75;
  font-size: 0.9rem;
  line-height: 1.5;
}

.lyricsLines {
  max-block-size: calc(100dvb - 260px);
  overflow-y: auto;
  padding-inline-end: 6px;
}

.lyricsLine {
  margin: 0;
  padding-block: 5px;
  font-size: 1.12rem;
  line-height: 1.45;
  opacity: 0.55;
  cursor: pointer;
  white-space: pre-line;
}

.lyricsLine.active {
  opacity: 1;
  font-weight: 700;
}

.lyricsText {
  font: inherit;
  white-space: pre-wrap;
  line-height: 1.6;
}
</style>
