<!-- eslint-disable @intlify/vue-i18n/no-raw-text -- TODO: extract Tubora Music strings to locales -->
<template>
  <div class="musicHome">
    <header class="musicHeader">
      <div>
        <h1>
          <FontAwesomeIcon :icon="['fas', 'music']" />
          Tubora Music
        </h1>
        <p class="musicSubtitle">
          Audio-first listening from your history, subscriptions and playlists.
          Tap the Tubora logo to switch back.
        </p>
      </div>
      <div class="musicHeaderActions">
        <label class="audioOnlyToggle">
          <input
            type="checkbox"
            :checked="audioOnly"
            @change="setAudioOnly"
          >
          Audio only
        </label>
        <button
          class="headerButton"
          @click="exitMusicMode"
        >
          Exit music mode
        </button>
      </div>
    </header>

    <section
      v-if="mixes.length > 0"
      class="musicSection"
    >
      <h2>Mixes for you</h2>
      <div class="mixGrid">
        <article
          v-for="mix in mixes"
          :key="mix.id"
          class="mixCard"
        >
          <div class="mixArtwork">
            <img
              v-for="track in mix.tracks.slice(0, 4)"
              :key="track.videoId"
              :src="track.thumbnail"
              alt=""
              loading="lazy"
            >
          </div>
          <h3>{{ mix.title }}</h3>
          <p>{{ mix.subtitle }} · {{ mix.tracks.length }} tracks</p>
          <div class="mixActions">
            <button
              class="primaryButton"
              @click="playTracks(mix.tracks, 0)"
            >
              <FontAwesomeIcon :icon="['fas', 'play']" />
              Play
            </button>
            <button
              class="secondaryButton"
              @click="playTracks(mix.tracks, 0, true)"
            >
              <FontAwesomeIcon :icon="['fas', 'random']" />
              Shuffle
            </button>
          </div>
        </article>
      </div>
    </section>

    <section
      v-if="recentlyPlayed.length > 0"
      class="musicSection"
    >
      <div class="sectionHeader">
        <h2>Recently played</h2>
        <button
          class="secondaryButton"
          @click="playTracks(recentlyPlayed, 0)"
        >
          Play all
        </button>
      </div>
      <div class="trackGrid">
        <MusicTrackCard
          v-for="(track, index) in recentlyPlayed"
          :key="track.videoId"
          :track="track"
          :download="downloadFor(track)"
          :is-current="currentTrack?.videoId === track.videoId"
          :is-playing="isPlaying"
          @play="playTracks(recentlyPlayed, index)"
          @play-next="enqueue(track, true)"
          @enqueue="enqueue(track, false)"
          @download="download(track)"
        />
      </div>
    </section>

    <section
      v-if="fromSubscriptions.length > 0"
      class="musicSection"
    >
      <div class="sectionHeader">
        <h2>Music from your subscriptions</h2>
        <button
          class="secondaryButton"
          @click="playTracks(fromSubscriptions, 0)"
        >
          Play all
        </button>
      </div>
      <div class="trackGrid">
        <MusicTrackCard
          v-for="(track, index) in fromSubscriptions"
          :key="track.videoId"
          :track="track"
          :download="downloadFor(track)"
          :is-current="currentTrack?.videoId === track.videoId"
          :is-playing="isPlaying"
          @play="playTracks(fromSubscriptions, index)"
          @play-next="enqueue(track, true)"
          @enqueue="enqueue(track, false)"
          @download="download(track)"
        />
      </div>
    </section>

    <section
      v-for="mix in playlistMixes"
      :key="mix.id"
      class="musicSection"
    >
      <div class="sectionHeader">
        <h2>{{ mix.title }}</h2>
        <button
          class="secondaryButton"
          @click="playTracks(mix.tracks, 0)"
        >
          Play playlist
        </button>
      </div>
      <div class="trackGrid">
        <MusicTrackCard
          v-for="(track, index) in mix.tracks"
          :key="track.videoId"
          :track="track"
          :download="downloadFor(track)"
          :is-current="currentTrack?.videoId === track.videoId"
          :is-playing="isPlaying"
          @play="playTracks(mix.tracks, index)"
          @play-next="enqueue(track, true)"
          @enqueue="enqueue(track, false)"
          @download="download(track)"
        />
      </div>
    </section>

    <section class="musicSection downloadsSection">
      <div class="sectionHeader">
        <h2>
          <FontAwesomeIcon :icon="['fas', 'download']" />
          Downloads
        </h2>
        <span
          v-if="downloads.length > 0"
          class="downloadsMeta"
        >
          {{ downloads.length }} items · {{ formatBytes(downloadsTotalSize) }}
          <template v-if="downloadStorageName"> · stored in {{ storageLabel }}</template>
        </span>
      </div>

      <p
        v-if="downloads.length === 0"
        class="emptyNote"
      >
        Nothing downloaded yet. Use the download button on any track to save
        it for offline listening. Downloads use the audio-only format where
        available and stay on this device; only the list of what you've
        downloaded can sync between devices.
      </p>

      <template v-else>
        <div class="downloadsActions">
          <button
            v-if="downloadedTracks.length > 0"
            class="primaryButton"
            @click="playTracks(downloadedTracks, 0)"
          >
            <FontAwesomeIcon :icon="['fas', 'play']" />
            Play downloaded
          </button>
          <button
            class="secondaryButton"
            @click="clearCompleted"
          >
            Delete all downloaded files
          </button>
        </div>
        <ul class="downloadList">
          <li
            v-for="record in downloads"
            :key="record._id"
            class="downloadItem"
          >
            <img
              class="downloadArtwork"
              :src="record.thumbnail"
              alt=""
              loading="lazy"
            >
            <div class="downloadMeta">
              <span class="downloadTitle">{{ record.title }}</span>
              <span class="downloadSub">
                {{ record.author }} · {{ downloadStatusText(record) }}
                <template v-if="record.bytesDownloaded">
                  · {{ formatBytes(record.bytesDownloaded) }}<template v-if="record.totalBytes && record.status !== 'complete'"> of {{ formatBytes(record.totalBytes) }}</template>
                </template>
              </span>
              <span
                v-if="record.error"
                class="downloadError"
              >{{ record.error }}</span>
              <div
                v-if="record.status === 'downloading'"
                class="downloadProgress"
              >
                <div
                  class="downloadProgressFill"
                  :style="{ inlineSize: Math.round(record.progress * 100) + '%' }"
                />
              </div>
            </div>
            <div class="downloadItemActions">
              <button
                v-if="record.status === 'complete' && !record.remoteOnly"
                class="actionButton"
                title="Play"
                aria-label="Play downloaded track"
                @click="playTracks([record], 0)"
              >
                <FontAwesomeIcon :icon="['fas', 'play']" />
              </button>
              <button
                v-if="record.status === 'downloading' || record.status === 'queued'"
                class="actionButton"
                title="Pause download"
                aria-label="Pause download"
                @click="pauseDownload(record)"
              >
                <FontAwesomeIcon :icon="['fas', 'pause']" />
              </button>
              <button
                v-if="record.status === 'paused' || record.status === 'failed' || record.remoteOnly"
                class="actionButton"
                title="Download"
                aria-label="Download or resume"
                @click="resumeDownload(record)"
              >
                <FontAwesomeIcon :icon="['fas', 'download']" />
              </button>
              <button
                class="actionButton"
                title="Delete download"
                aria-label="Delete download"
                @click="removeDownload(record)"
              >
                <FontAwesomeIcon :icon="['fas', 'trash']" />
              </button>
            </div>
          </li>
        </ul>
      </template>
    </section>

    <section
      v-if="isEmpty"
      class="musicSection emptyState"
    >
      <FontAwesomeIcon
        class="emptyIcon"
        :icon="['fas', 'music']"
      />
      <h2>No music here yet</h2>
      <p>
        Tubora Music builds this page from your watch history, subscriptions
        and playlists — nothing is uploaded anywhere. Play some music in the
        normal player, subscribe to a music channel, or add tracks to a
        playlist, then come back. Tracks are recognised by things like
        "- Topic" channels and titles mentioning official audio or lyrics,
        so the odd non-music video may slip in (or a quiet live set may be
        missed).
      </p>
    </section>
  </div>
</template>

<script setup>
import { FontAwesomeIcon } from '@fortawesome/vue-fontawesome'
import { computed, onMounted } from 'vue'
import { useRouter } from 'vue-router'

import MusicTrackCard from './MusicTrackCard.vue'

import store from '../../store/index'
import { buildMusicHome } from '../../helpers/musicMode'
import { formatBytes } from '../../helpers/downloads'

const router = useRouter()

const audioOnly = computed(() => store.getters.getMusicAudioOnly)
const currentTrack = computed(() => store.getters.getMusicCurrentTrack)
const isPlaying = computed(() => store.getters.getMusicIsPlaying)
const downloads = computed(() => store.getters.getMusicDownloads)
const downloadsTotalSize = computed(() => store.getters.getMusicDownloadsTotalSize)
const downloadStorageName = computed(() => store.getters.getMusicDownloadStorageName)

const storageLabel = computed(() => {
  switch (downloadStorageName.value) {
    case 'indexeddb':
      return 'app storage (IndexedDB)'
    case 'capacitor-filesystem':
      return 'device storage'
    case 'electron-fs':
      return 'your downloads folder'
    default:
      return downloadStorageName.value
  }
})

const subscriptionVideos = computed(() => {
  const videoCache = store.getters.getVideoCache ?? {}
  const videos = []
  for (const entry of Object.values(videoCache)) {
    if (Array.isArray(entry?.videos)) {
      videos.push(...entry.videos)
    }
  }
  videos.sort((a, b) => (b.published ?? 0) - (a.published ?? 0))
  return videos
})

const home = computed(() => buildMusicHome({
  history: store.getters.getHistoryCacheSorted ?? [],
  playlists: store.getters.getAllPlaylists ?? [],
  subscriptionVideos: subscriptionVideos.value,
  downloads: downloads.value
}))

const recentlyPlayed = computed(() => home.value.recentlyPlayed)
const mixes = computed(() => home.value.mixes)
const fromSubscriptions = computed(() => home.value.fromSubscriptions)
const playlistMixes = computed(() => home.value.playlistMixes)
const downloadedTracks = computed(() => home.value.downloaded)

const isEmpty = computed(() => {
  return recentlyPlayed.value.length === 0 &&
    fromSubscriptions.value.length === 0 &&
    playlistMixes.value.length === 0
})

function downloadFor(track) {
  return store.getters.getMusicDownloadForVideo(track.videoId, 'audio')
}

function playTracks(tracks, startIndex = 0, shuffle = false) {
  store.dispatch('setMusicMode', true)
  store.dispatch('playMusicQueue', { tracks, startIndex, shuffle })
}

async function enqueue(track, playNext) {
  const wasEmpty = await store.dispatch('enqueueMusicTracks', { tracks: [track], playNext })
  if (wasEmpty) {
    store.dispatch('loadMusicCurrentTrack')
  }
}

function download(track) {
  const record = downloadFor(track)
  if (record && ['paused', 'failed'].includes(record.status)) {
    store.dispatch('resumeMusicDownload', record._id)
  } else if (!record || record.remoteOnly || record.status === 'cancelled') {
    store.dispatch('downloadMusicTrack', { track, kind: 'audio' })
  }
}

function downloadStatusText(record) {
  if (record.remoteOnly) {
    return 'Downloaded on another device — not on this one yet'
  }
  switch (record.status) {
    case 'complete':
      return record.audioOnly ? 'Downloaded (audio only)' : 'Downloaded (combined stream)'
    case 'downloading':
      return `Downloading ${Math.round(record.progress * 100)}%`
    case 'queued':
      return 'Queued'
    case 'paused':
      return 'Paused'
    case 'failed':
      return 'Failed'
    case 'cancelled':
      return 'Cancelled'
    default:
      return record.status
  }
}

function pauseDownload(record) {
  store.dispatch('pauseMusicDownload', record._id)
}

function resumeDownload(record) {
  if (record.remoteOnly) {
    store.dispatch('downloadMusicTrack', { track: record, kind: record.kind })
  } else {
    store.dispatch('resumeMusicDownload', record._id)
  }
}

function removeDownload(record) {
  store.dispatch('removeMusicDownload', record._id)
}

function clearCompleted() {
  store.dispatch('clearCompletedMusicDownloads')
}

function setAudioOnly(event) {
  store.dispatch('setMusicAudioOnly', event.target.checked)
}

function exitMusicMode() {
  store.dispatch('setMusicMode', false)
  const landingPage = store.getters.getLandingPage
  router.push(landingPage ? `/${landingPage}` : '/subscriptions')
}

onMounted(() => {
  // Landing on /music directly (deep link, restored session) counts as
  // being in music mode.
  store.dispatch('setMusicMode', true)
})
</script>

<style scoped>
.musicHome {
  inline-size: 100%;
  max-inline-size: 1280px;
  margin-inline: auto;
  padding: 8px 6px 40px;
  color: var(--primary-text-color);
}

.musicHeader {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-block-end: 10px;
}

.musicHeader h1 {
  margin: 0;
  font-size: 2rem;
  display: flex;
  align-items: center;
  gap: 12px;
}

.musicSubtitle {
  margin-block: 6px 0;
  color: var(--secondary-text-color);
  max-inline-size: 560px;
  line-height: 1.5;
}

.musicHeaderActions {
  display: flex;
  align-items: center;
  gap: 16px;
}

.audioOnlyToggle {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  cursor: pointer;
}

.headerButton,
.secondaryButton {
  border: 1px solid color-mix(in srgb, var(--primary-text-color) 22%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, var(--card-bg-color) 70%, transparent);
  color: var(--primary-text-color);
  padding: 8px 16px;
  cursor: pointer;
  backdrop-filter: blur(12px);
}

.primaryButton {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  border: 0;
  border-radius: 999px;
  background: var(--accent-color, #29abe1);
  color: #fff;
  padding: 9px 18px;
  font-weight: 600;
  cursor: pointer;
}

.musicSection {
  margin-block-start: 34px;
}

.musicSection h2 {
  margin-block: 0 16px;
  font-size: 1.35rem;
}

.sectionHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}

.sectionHeader h2 {
  margin-block-end: 16px;
}

.mixGrid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
  gap: 16px;
}

.mixCard {
  padding: 16px;
  border-radius: 18px;
  background: color-mix(in srgb, var(--card-bg-color) 72%, transparent);
  border: 1px solid color-mix(in srgb, var(--primary-text-color) 10%, transparent);
  backdrop-filter: blur(14px) saturate(1.3);
}

.mixArtwork {
  display: grid;
  grid-template-columns: 1fr 1fr;
  border-radius: 12px;
  overflow: hidden;
  aspect-ratio: 1;
  background: color-mix(in srgb, var(--primary-text-color) 8%, transparent);
}

.mixArtwork img {
  inline-size: 100%;
  block-size: 100%;
  object-fit: cover;
  display: block;
}

.mixCard h3 {
  margin-block: 14px 4px;
}

.mixCard p {
  margin: 0;
  color: var(--secondary-text-color);
  font-size: 0.92em;
}

.mixActions {
  display: flex;
  gap: 10px;
  margin-block-start: 14px;
}

.trackGrid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(168px, 1fr));
  gap: 16px;
}

@media only screen and (width <= 560px) {
  .trackGrid {
    grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
    gap: 10px;
  }
}

.downloadsMeta {
  color: var(--secondary-text-color);
  font-size: 0.92em;
}

.emptyNote {
  color: var(--secondary-text-color);
  line-height: 1.55;
  max-inline-size: 640px;
}

.downloadsActions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-block-end: 16px;
}

.downloadList {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.downloadItem {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 10px 14px;
  border-radius: 14px;
  background: color-mix(in srgb, var(--card-bg-color) 72%, transparent);
  border: 1px solid color-mix(in srgb, var(--primary-text-color) 10%, transparent);
}

.downloadArtwork {
  inline-size: 52px;
  block-size: 52px;
  border-radius: 10px;
  object-fit: cover;
  flex: none;
}

.downloadMeta {
  flex: 1;
  min-inline-size: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.downloadTitle {
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.downloadSub {
  color: var(--secondary-text-color);
  font-size: 0.9em;
}

.downloadError {
  color: var(--destructive-color, #f44336);
  font-size: 0.88em;
}

.downloadProgress {
  block-size: 5px;
  border-radius: 5px;
  background: color-mix(in srgb, var(--primary-text-color) 14%, transparent);
  overflow: hidden;
  margin-block-start: 6px;
}

.downloadProgressFill {
  block-size: 100%;
  background: var(--accent-color, #29abe1);
  transition: inline-size 0.3s ease;
}

.downloadItemActions {
  display: flex;
  gap: 2px;
  flex: none;
}

.actionButton {
  inline-size: 38px;
  block-size: 38px;
  border: 0;
  border-radius: 50%;
  background: none;
  color: var(--secondary-text-color);
  cursor: pointer;
  font-size: 15px;
}

.actionButton:hover {
  background: color-mix(in srgb, var(--primary-text-color) 10%, transparent);
  color: var(--primary-text-color);
}

.emptyState {
  text-align: center;
  padding: 48px 20px;
  border-radius: 18px;
  background: color-mix(in srgb, var(--card-bg-color) 72%, transparent);
  border: 1px solid color-mix(in srgb, var(--primary-text-color) 10%, transparent);
}

.emptyIcon {
  font-size: 44px;
  color: var(--accent-color, #29abe1);
}

.emptyState p {
  color: var(--secondary-text-color);
  line-height: 1.6;
  max-inline-size: 560px;
  margin-inline: auto;
}
</style>
