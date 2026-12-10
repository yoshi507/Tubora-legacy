<!-- eslint-disable @intlify/vue-i18n/no-raw-text -- TODO: extract Tubora Music strings to locales -->
<template>
  <article
    class="trackCard"
    :class="{ current: isCurrent }"
  >
    <button
      class="artworkButton"
      :aria-label="`Play ${track.title} by ${track.author}`"
      @click="$emit('play')"
    >
      <img
        class="artwork"
        :src="track.thumbnail"
        alt=""
        loading="lazy"
      >
      <span class="artworkOverlay">
        <FontAwesomeIcon :icon="['fas', isCurrent && isPlaying ? 'pause' : 'play']" />
      </span>
      <span
        v-if="track.lengthSeconds"
        class="durationBadge"
      >{{ formatTrackTime(track.lengthSeconds) }}</span>
    </button>
    <div class="trackMeta">
      <span
        class="trackTitle"
        :title="track.title"
      >{{ track.title }}</span>
      <span
        class="trackAuthor"
        :title="track.author"
      >{{ track.author }}</span>
    </div>
    <div class="trackActions">
      <button
        class="actionButton"
        title="Play next"
        aria-label="Play next"
        @click="$emit('play-next')"
      >
        <FontAwesomeIcon :icon="['fas', 'step-forward']" />
      </button>
      <button
        class="actionButton"
        title="Add to queue"
        aria-label="Add to queue"
        @click="$emit('enqueue')"
      >
        <FontAwesomeIcon :icon="['fas', 'list']" />
      </button>
      <button
        class="actionButton"
        :title="downloadTitle"
        :aria-label="downloadTitle"
        :disabled="download?.status === 'downloading' || download?.status === 'queued'"
        @click="$emit('download')"
      >
        <FontAwesomeIcon :icon="['fas', downloadIcon]" />
      </button>
    </div>
    <div
      v-if="download?.status === 'downloading'"
      class="downloadProgress"
    >
      <div
        class="downloadProgressFill"
        :style="{ inlineSize: Math.round(download.progress * 100) + '%' }"
      />
    </div>
  </article>
</template>

<script setup>
import { FontAwesomeIcon } from '@fortawesome/vue-fontawesome'
import { computed } from 'vue'

import { formatTrackTime } from '../../helpers/musicMode'

const props = defineProps({
  track: {
    type: Object,
    required: true
  },
  download: {
    type: Object,
    default: null
  },
  isCurrent: {
    type: Boolean,
    default: false
  },
  isPlaying: {
    type: Boolean,
    default: false
  }
})

defineEmits(['play', 'play-next', 'enqueue', 'download'])

const downloadIcon = computed(() => {
  if (props.download?.status === 'complete' && !props.download.remoteOnly) {
    return 'check'
  }
  if (props.download?.status === 'downloading' || props.download?.status === 'queued') {
    return 'sync'
  }
  return 'download'
})

const downloadTitle = computed(() => {
  const record = props.download
  if (!record) return 'Download for offline'
  switch (record.status) {
    case 'complete':
      return record.remoteOnly ? 'Downloaded on another device — download here' : 'Downloaded'
    case 'downloading':
      return `Downloading ${Math.round(record.progress * 100)}%`
    case 'queued':
      return 'Download queued'
    case 'paused':
      return 'Resume download'
    case 'failed':
      return 'Download failed — retry'
    default:
      return 'Download for offline'
  }
})
</script>

<style scoped>
.trackCard {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: 16px;
  background: color-mix(in srgb, var(--card-bg-color) 72%, transparent);
  border: 1px solid color-mix(in srgb, var(--primary-text-color) 10%, transparent);
  backdrop-filter: blur(14px) saturate(1.3);
}

.trackCard.current {
  border-color: var(--accent-color, #29abe1);
}

.artworkButton {
  position: relative;
  padding: 0;
  border: 0;
  background: none;
  cursor: pointer;
  border-radius: 12px;
  overflow: hidden;
}

.artwork {
  inline-size: 100%;
  aspect-ratio: 1;
  object-fit: cover;
  display: block;
  background: color-mix(in srgb, var(--primary-text-color) 8%, transparent);
}

.artworkOverlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 30px;
  color: #fff;
  background: rgb(0 0 0 / 38%);
  opacity: 0;
  transition: opacity 0.15s ease;
}

.artworkButton:hover .artworkOverlay,
.artworkButton:focus-visible .artworkOverlay,
.trackCard.current .artworkOverlay {
  opacity: 1;
}

.durationBadge {
  position: absolute;
  inset-block-end: 8px;
  inset-inline-end: 8px;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgb(0 0 0 / 65%);
  color: #fff;
  font-size: 0.78rem;
  font-variant-numeric: tabular-nums;
}

.trackMeta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-inline-size: 0;
}

.trackTitle {
  font-weight: 600;
  line-height: 1.3;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.trackAuthor {
  color: var(--secondary-text-color);
  font-size: 0.9em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.trackActions {
  display: flex;
  gap: 4px;
  margin-block-start: auto;
}

.actionButton {
  inline-size: 34px;
  block-size: 34px;
  border: 0;
  border-radius: 50%;
  background: none;
  color: var(--secondary-text-color);
  cursor: pointer;
  font-size: 14px;
}

.actionButton:hover:not(:disabled) {
  background: color-mix(in srgb, var(--primary-text-color) 10%, transparent);
  color: var(--primary-text-color);
}

.actionButton:disabled {
  opacity: 0.55;
  cursor: default;
}

.downloadProgress {
  block-size: 4px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--primary-text-color) 14%, transparent);
  overflow: hidden;
}

.downloadProgressFill {
  block-size: 100%;
  background: var(--accent-color, #29abe1);
  transition: inline-size 0.3s ease;
}
</style>
