<template>
  <div
    class="errorSurface"
    :class="{ fullscreen, blocked: model.blocked }"
    role="alert"
  >
    <div class="errorCard">
      <h2 class="errorTitle">
        {{ title || model.title }}
      </h2>
      <p class="errorMessage">
        {{ message || model.message }}
      </p>
      <p
        v-if="model.guidance"
        class="errorGuidance"
      >
        {{ model.guidance }}
      </p>

      <details
        v-if="showRoutes && model.routesTried.length > 0"
        class="routesTried"
      >
        <summary>{{ routesLabel }}</summary>
        <ul>
          <li
            v-for="(attempt, index) in model.routesTried"
            :key="index"
          >
            <span class="routeName">{{ attempt.route }}</span>
            <span>{{ attempt.ok ? okSuffix : ` — ${attempt.reason}` }}</span>
          </li>
        </ul>
      </details>

      <div class="errorActions">
        <FtButton
          v-if="showRetry && model.canRetry"
          :label="retryLabel"
          @click="emit('retry')"
        />
        <FtButton
          v-if="showFallback && model.canFallback"
          :label="fallbackLabel"
          text-color="var(--primary-text-color)"
          background-color="var(--secondary-card-bg-color)"
          @click="emit('fallback')"
        />
        <FtButton
          v-if="showExportLogs"
          :label="exportLogsLabel"
          text-color="var(--primary-text-color)"
          background-color="var(--secondary-card-bg-color)"
          @click="emit('export-logs')"
        />
        <FtButton
          v-if="showResetSettings"
          :label="resetSettingsLabel"
          text-color="var(--destructive-text-color)"
          background-color="var(--destructive-color)"
          @click="emit('reset-settings')"
        />
        <FtButton
          v-if="showDismiss"
          :label="dismissLabel"
          text-color="var(--primary-text-color)"
          background-color="var(--secondary-card-bg-color)"
          @click="emit('dismiss')"
        />
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import FtButton from '../FtButton/FtButton.vue'
import { toErrorSurfaceModel } from '../../helpers/resilience'

/**
 * Central error surface (workstream B): shows what failed, which routes
 * were tried and why, honest blocked-state guidance, and retry/fallback
 * actions. Feed it any thrown error — TuboraRouteError from the
 * resilience ladder renders richest, plain Errors still work.
 *
 * Coordinator wiring:
 *  - Views: replace silent spinners / bare error text with
 *    <FtErrorSurface :error="error" @retry="load" @fallback="loadViaFallback" />
 *  - App.vue global boundary: installGlobalErrorHandlers() from
 *    helpers/resilience.js feeding a ref, rendered with `fullscreen`,
 *    `show-export-logs`, `show-reset-settings`, @retry="reload",
 *    @export-logs="download(globalErrorLog.toText())".
 *  - i18n keys to add (English fallbacks render until then):
 *    'Error Surface.Routes tried', 'Error Surface.Retry',
 *    'Error Surface.Try another route', 'Error Surface.Export logs',
 *    'Error Surface.Reset settings', 'Error Surface.Dismiss'
 */
const props = defineProps({
  error: {
    type: [Object, String, Error],
    default: null
  },
  title: {
    type: String,
    default: ''
  },
  message: {
    type: String,
    default: ''
  },
  fullscreen: {
    type: Boolean,
    default: false
  },
  showRoutes: {
    type: Boolean,
    default: true
  },
  showRetry: {
    type: Boolean,
    default: true
  },
  showFallback: {
    type: Boolean,
    default: false
  },
  showExportLogs: {
    type: Boolean,
    default: false
  },
  showResetSettings: {
    type: Boolean,
    default: false
  },
  showDismiss: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits(['retry', 'fallback', 'dismiss', 'export-logs', 'reset-settings'])

const { t } = useI18n()

function label(key, fallback) {
  // eslint-disable-next-line @intlify/vue-i18n/no-dynamic-keys
  const translated = t(key)
  return translated === key ? fallback : translated
}

const model = computed(() => toErrorSurfaceModel(props.error ?? new Error('Unknown error')))
const okSuffix = computed(() => label('Error Surface.Route OK', ' — OK'))
const routesLabel = computed(() => label('Error Surface.Routes tried', 'Routes tried'))
const retryLabel = computed(() => label('Error Surface.Retry', 'Retry'))
const fallbackLabel = computed(() => label('Error Surface.Try another route', 'Try another route'))
const exportLogsLabel = computed(() => label('Error Surface.Export logs', 'Export logs'))
const resetSettingsLabel = computed(() => label('Error Surface.Reset settings', 'Reset settings'))
const dismissLabel = computed(() => label('Error Surface.Dismiss', 'Dismiss'))
</script>

<style scoped src="./FtErrorSurface.css" />
