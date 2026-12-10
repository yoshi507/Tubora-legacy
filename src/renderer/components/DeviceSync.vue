<template>
  <FtSettingsSection :title="t('Settings.Device Sync')">
    <p class="deviceSyncDescription">
      {{ t('Settings.Device Sync Description') }}
    </p>
    <p class="deviceSyncHint">
      {{ t('Settings.Device Sync Direct Hint') }}
    </p>

    <!--
      New strings below are plain English for now. Coordinator: add locale
      keys under Settings.* (DeviceSyncThisDevice, DeviceSyncPairedDevices,
      DeviceSyncCategories, DeviceSyncDiscovery, DeviceSyncLog, …) to
      static/locales/en-US.yaml + en-GB.yaml and swap the literals for t().
    -->
    <h3 class="deviceSyncHeading">
      {{ ts('Settings.DeviceSyncThisDevice', 'This device') }}
    </h3>
    <label
      class="deviceSyncLabel"
      for="tubora-device-name"
    >
      {{ ts('Settings.DeviceSyncDeviceNameLabel', 'Device name (shown on your other devices)') }}
    </label>
    <input
      id="tubora-device-name"
      v-model="config.deviceName"
      class="deviceSyncInput"
      type="text"
      maxlength="80"
      autocomplete="off"
      @change="saveConfig"
    >
    <p
      v-if="identity"
      class="deviceSyncHint"
    >
      {{ ts('Settings.DeviceSyncIdentityHint', 'Device ID') }} {{ identity.deviceId }}<span v-if="fingerprint">{{ ts('Settings.DeviceSyncFingerprint', ' · identity fingerprint') }} {{ fingerprint }}</span>{{ ts('Settings.DeviceSyncIdentityHint2', '. Pair once with a QR code; afterwards paired devices recognise each other by this identity and only need to meet again on your network.') }}
    </p>

    <h3 class="deviceSyncHeading">
      {{ ts('Settings.DeviceSyncPairedDevices', 'Paired devices') }}
    </h3>
    <p
      v-if="pairedDevices.length === 0"
      class="deviceSyncHint"
    >
      {{ ts('Settings.DeviceSyncNoPairedDevices', 'No paired devices yet. Create a pairing offer below, or pair with a code from another device.') }}
    </p>
    <ul
      v-else
      class="deviceSyncDeviceList"
    >
      <li
        v-for="device in pairedDevices"
        :key="device.deviceId"
        class="deviceSyncDevice"
        :class="{ deviceSyncDeviceRevoked: device.revokedAt }"
      >
        <div class="deviceSyncDeviceMain">
          <input
            class="deviceSyncDeviceName"
            type="text"
            maxlength="80"
            :value="device.name"
            :disabled="Boolean(device.revokedAt)"
            :aria-label="'Rename ' + device.name"
            @change="renameDevice(device, $event.target.value)"
          >
          <span class="deviceSyncHint">
            <template v-if="device.revokedAt">{{ ts('Settings.DeviceSyncRevoked', 'Revoked — pair again with a fresh QR code to re-add.') }}</template>
            <template v-else-if="device.lastSyncAt">{{ ts('Settings.DeviceSyncLastSynced', 'Last synced') }} {{ formatTime(device.lastSyncAt) }}</template>
            <template v-else>{{ ts('Settings.DeviceSyncPairedAt', 'Paired') }} {{ formatTime(device.pairedAt) }}{{ ts('Settings.DeviceSyncNotSyncedYet', ', not synced yet') }}</template>
            <template v-if="device.lastKnownAddress">{{ ts('Settings.DeviceSyncLastSeenAt', ' · last seen at') }} {{ device.lastKnownAddress }}</template>
          </span>
        </div>
        <FtButton
          v-if="!device.revokedAt"
          :label="ts('Settings.DeviceSyncRevoke', 'Revoke')"
          @click="revokeDevice(device)"
        />
      </li>
    </ul>

    <h3 class="deviceSyncHeading">
      {{ ts('Settings.DeviceSyncWhatSyncs', 'What syncs') }}
    </h3>
    <p class="deviceSyncHint">
      {{ ts('Settings.DeviceSyncCategoriesHint', 'A category only syncs when it is switched on on both devices. Settings categories are off until you opt in.') }}
    </p>
    <label
      v-for="category in categoryOptions"
      :key="category.key"
      class="deviceSyncCheckbox"
    >
      <input
        v-model="config.categories[category.key]"
        type="checkbox"
        @change="saveConfig"
      >
      <span>{{ ts(category.labelKey, category.label) }}</span>
    </label>

    <h3 class="deviceSyncHeading">
      {{ ts('Settings.DeviceSyncAutomaticSync', 'Automatic sync') }}
    </h3>
    <label class="deviceSyncCheckbox">
      <input
        v-model="config.autoSync"
        type="checkbox"
        @change="saveConfig"
      >
      <span>{{ ts('Settings.DeviceSyncAutoSyncLabel', 'Sync automatically while connected (interval, on reconnect, and when returning to the app)') }}</span>
    </label>
    <label
      class="deviceSyncLabel"
      for="tubora-sync-interval"
    >
      {{ ts('Settings.DeviceSyncIntervalLabel', 'Auto-sync interval (minutes)') }}
    </label>
    <input
      id="tubora-sync-interval"
      v-model.number="config.intervalMinutes"
      class="deviceSyncInput"
      type="number"
      min="1"
      max="1440"
      @change="saveConfig"
    >
    <p class="deviceSyncHint">
      {{ ts('Settings.DeviceSyncBackgroundHint', 'Automatic sync runs while Tubora is open. Syncing while the app is fully closed needs native background work (Android WorkManager / foreground service, desktop tray) that this build does not have yet.') }}
    </p>

    <h3 class="deviceSyncHeading">
      {{ ts('Settings.DeviceSyncFindDevices', 'Find devices on your network') }}
    </h3>
    <p class="deviceSyncHint">
      {{ discoverySupport.summary }}
    </p>
    <div class="deviceSyncActions">
      <FtButton
        :label="ts('Settings.DeviceSyncShowAddresses', 'Show this device\'s network addresses')"
        @click="showOwnAddresses"
      />
      <FtButton
        :label="ts('Settings.DeviceSyncSearchDevices', 'Search for paired devices')"
        :disabled="isDiscovering"
        @click="runDiscovery"
      />
    </div>
    <p
      v-if="ownAddresses.length"
      class="deviceSyncHint"
    >
      {{ ts('Settings.DeviceSyncOwnAddresses', 'This device:') }} {{ ownAddresses.join(', ') }}{{ ts('Settings.DeviceSyncOwnAddressesHint', ' — type one of these on the other device if it cannot find this one automatically.') }}
    </p>
    <label
      class="deviceSyncLabel"
      for="tubora-manual-address"
    >
      {{ ts('Settings.DeviceSyncManualAddressLabel', 'Other device\'s address (manual, e.g. 192.168.1.20)') }}
    </label>
    <input
      id="tubora-manual-address"
      v-model="manualAddress"
      class="deviceSyncInput"
      type="text"
      autocomplete="off"
      spellcheck="false"
      :placeholder="'192.168.1.20'"
    >
    <ul
      v-if="discoveredPeers.length"
      class="deviceSyncDeviceList"
    >
      <li
        v-for="peer in discoveredPeers"
        :key="peer.deviceId"
        class="deviceSyncDevice"
      >
        <div class="deviceSyncDeviceMain">
          <span>{{ peer.name }}</span>
          <span class="deviceSyncHint">
            {{ ts('Settings.DeviceSyncFoundVia', 'Found via') }} {{ peer.via }}<template v-if="peer.host"> {{ ts('Settings.DeviceSyncFoundAt', 'at') }} {{ peer.host }}</template><template v-if="isKnownPeer(peer)">{{ ts('Settings.DeviceSyncPairedTag', ' · paired') }}</template>
          </span>
        </div>
        <FtButton
          v-if="canSignalPeer"
          :label="ts('Settings.DeviceSyncConnectSync', 'Connect & sync')"
          :disabled="isBusy || hasPairing"
          @click="connectToDiscovered(peer)"
        />
      </li>
    </ul>
    <p
      v-else-if="discoveryRan"
      class="deviceSyncHint"
    >
      {{ ts('Settings.DeviceSyncNoDevicesFound', 'No devices answered. Check both devices are on the same network (router AP/client isolation can block this), or use the QR pairing below — that always works.') }}
    </p>

    <h3 class="deviceSyncHeading">
      {{ ts('Settings.DeviceSyncRelayHeading', 'Your own relay server (optional)') }}
    </h3>
    <p class="deviceSyncHint">
      {{ ts('Settings.DeviceSyncRelayHint', 'Sync is LAN-first and contacts no server by default. Only fill these in if you run your own STUN/TURN relay (for example coturn on a home server) and want sync to work away from home. Tubora provides no hosted relay.') }}
    </p>
    <label
      class="deviceSyncLabel"
      for="tubora-stun-url"
    >
      {{ ts('Settings.DeviceSyncStunLabel', 'STUN server URL (optional, your own server)') }}
    </label>
    <input
      id="tubora-stun-url"
      v-model="config.stunUrl"
      class="deviceSyncInput"
      type="text"
      :placeholder="'stun:relay.example.com:3478'"
      autocomplete="off"
      spellcheck="false"
      @change="saveConfig"
    >
    <label
      class="deviceSyncLabel"
      for="tubora-turn-url"
    >
      {{ t('Settings.TURN Server URL') }}
    </label>
    <input
      id="tubora-turn-url"
      v-model="config.turnUrl"
      class="deviceSyncInput"
      type="text"
      :placeholder="t('Settings.TURN Server Placeholder')"
      autocomplete="off"
      spellcheck="false"
      @change="saveConfig"
    >
    <label
      class="deviceSyncLabel"
      for="tubora-turn-username"
    >
      {{ t('Settings.TURN Username') }}
    </label>
    <input
      id="tubora-turn-username"
      v-model="config.turnUsername"
      class="deviceSyncInput"
      type="text"
      autocomplete="off"
      spellcheck="false"
      @change="saveConfig"
    >
    <label
      class="deviceSyncLabel"
      for="tubora-turn-credential"
    >
      {{ t('Settings.TURN Credential') }}
    </label>
    <input
      id="tubora-turn-credential"
      v-model="config.turnCredential"
      class="deviceSyncInput"
      type="password"
      autocomplete="new-password"
      @change="saveConfig"
    >
    <label class="deviceSyncCheckbox">
      <input
        v-model="config.relayOnly"
        type="checkbox"
        @change="saveConfig"
      >
      <span>{{ ts('Settings.DeviceSyncRelayOnlyLabel', 'Only connect through my relay (no direct connection attempts)') }}</span>
    </label>
    <p class="deviceSyncHint">
      {{ t('Settings.TURN Server Hint') }}
    </p>

    <h3 class="deviceSyncHeading">
      {{ ts('Settings.DeviceSyncPairHeading', 'Pair a device') }}
    </h3>
    <div class="deviceSyncActions">
      <FtButton
        :label="t('Settings.Create Pairing Offer')"
        :disabled="isBusy || hasPairing"
        @click="createPairing"
      />
      <FtButton
        :label="t('Settings.Pair with Code')"
        :disabled="isBusy || hasPairing"
        @click="joinPairing"
      />
      <FtButton
        v-if="isPairing && pairingRole === 'host'"
        :label="t('Settings.Accept Pairing Response')"
        :disabled="isBusy"
        @click="acceptPairing"
      />
      <FtButton
        v-if="isPaired"
        :label="t('Settings.Sync with Other Devices')"
        :disabled="isBusy"
        :icon="['fas', 'arrows-rotate']"
        @click="syncNow"
      />
      <FtButton
        v-if="hasPairing"
        :label="t('Settings.Disconnect Pairing')"
        @click="disconnect"
      />
      <FtButton
        v-if="reloadRequired"
        :label="t('Settings.Reload Tubora')"
        @click="reloadTubora"
      />
    </div>
    <template v-if="pairingCode">
      <label
        class="deviceSyncLabel"
        for="tubora-pairing-code"
      >
        {{ t('Settings.Your Pairing Code') }}
      </label>
      <textarea
        id="tubora-pairing-code"
        class="deviceSyncCode"
        :value="pairingCode"
        readonly
        rows="3"
        spellcheck="false"
        @focus="$event.target.select()"
      />
      <div class="deviceSyncActions">
        <FtButton
          :label="t('Settings.Share Pairing Code')"
          @click="sharePairingCode"
        />
      </div>
      <img
        v-if="pairingQrData"
        class="deviceSyncQr"
        :src="pairingQrData"
        :alt="t('Settings.Pairing QR Code Alt')"
      >
      <p class="deviceSyncHint">
        {{ t('Settings.Pairing Code Privacy Hint') }}
      </p>
    </template>
    <div
      v-if="canScanQr && !isPaired"
      class="deviceSyncActions"
    >
      <FtButton
        :label="isScanningQr ? t('Settings.Stop QR Scan') : t('Settings.Scan Pairing QR')"
        @click="scanPairingQr"
      />
    </div>
    <video
      v-if="canScanQr && !isPaired"
      ref="qrVideo"
      class="deviceSyncScanner"
      :class="{ deviceSyncScannerActive: isScanningQr }"
      playsinline
      muted
    />
    <label
      class="deviceSyncLabel"
      for="tubora-join-code"
    >
      {{ t('Settings.Peer Pairing Code') }}
    </label>
    <textarea
      id="tubora-join-code"
      v-model="pairingCodeInput"
      class="deviceSyncCode"
      rows="3"
      spellcheck="false"
      autocomplete="off"
    />
    <p
      class="deviceSyncStatus"
      role="status"
      aria-live="polite"
    >
      {{ status }}
    </p>
    <p class="deviceSyncHint">
      {{ t('Settings.Device Sync Auto Sync Hint') }}
    </p>
    <p class="deviceSyncHint">
      {{ t('Settings.Device Sync Transfer Details') }}
    </p>
    <p class="deviceSyncHint">
      {{ t('Settings.Device Sync Network Privacy') }}
    </p>

    <h3 class="deviceSyncHeading">
      {{ ts('Settings.DeviceSyncLogHeading', 'Sync log') }}
    </h3>
    <p
      v-if="syncLog.length === 0"
      class="deviceSyncHint"
    >
      {{ ts('Settings.DeviceSyncLogEmpty', 'No syncs yet. Completed and failed syncs will be listed here.') }}
    </p>
    <ul
      v-else
      class="deviceSyncLogList"
    >
      <li
        v-for="entry in recentSyncLog"
        :key="entry.id"
        class="deviceSyncLogEntry"
      >
        {{ describeSyncLogEntry(entry) }}
      </li>
    </ul>
    <div class="deviceSyncActions">
      <FtButton
        v-if="undoBackup"
        :label="ts('Settings.DeviceSyncUndo', 'Undo last sync') + ' (' + formatTime(undoBackup.savedAt) + ')'"
        :disabled="isBusy"
        @click="undoLastSync"
      />
      <FtButton
        v-if="syncLog.length"
        :label="ts('Settings.DeviceSyncClearLog', 'Clear sync log')"
        @click="clearLog"
      />
    </div>
    <p
      v-if="!undoBackup"
      class="deviceSyncHint"
    >
      {{ ts('Settings.DeviceSyncNoBackupHint', 'No undo backup is stored. One is saved automatically before each incoming sync when the library is small enough for local storage.') }}
    </p>
  </FtSettingsSection>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import qrcode from '../helpers/qrcode-generator.mjs'

import FtButton from './FtButton/FtButton.vue'
import FtSettingsSection from './FtSettingsSection/FtSettingsSection.vue'

import {
  DBHistoryHandlers,
  DBPlaylistHandlers,
  DBProfileHandlers,
  DBSearchHistoryHandlers,
  DBSettingHandlers
} from '../../datastores/handlers/index'
import { NON_TRANSFERABLE_SETTINGS } from '../store/modules/settings'
import {
  createAutoSyncScheduler,
  deviceFingerprint,
  filterSnapshotByCategories,
  isSyncableSettingKey,
  loadDeviceSyncConfig,
  loadOrCreateDeviceIdentity,
  loadPairedDevices,
  mergeHistoryRecord,
  mergePlaylistRecord,
  mergeProfileRecord,
  mergeSettingsRecords,
  mergeTombstones,
  normalizeDeviceSyncConfig,
  renamePairedDevice,
  revokePairedDevice,
  saveDeviceSyncConfig,
  savePairedDevices,
  startDeviceTransfer,
  tombstoneBeatsRecord,
  upsertPairedDevice,
  validateSnapshot,
  SNAPSHOT_FORMAT,
  SNAPSHOT_VERSION
} from '../helpers/deviceSync'
import {
  describeDiscoverySupport,
  discoverPeers,
  getOwnLanAddresses
} from '../helpers/lanDiscovery'
import {
  appendSyncLogEntry,
  clearPreSyncBackup,
  clearSyncLog,
  describeSyncLogEntry,
  loadPreSyncBackup,
  loadSyncLog,
  savePreSyncBackup
} from '../helpers/syncLog'

import './DeviceSync.css'

const { t, te } = useI18n()

// New sync strings ship with English fallbacks until the coordinator adds
// the Settings.DeviceSync* keys to static/locales/en-US.yaml + en-GB.yaml;
// once a key exists in the locale it is used automatically.
function ts(key, fallback) {
  // Keys are static literals (template + categoryOptions labelKey fields).
  // eslint-disable-next-line @intlify/vue-i18n/no-dynamic-keys
  return te(key) ? t(key) : fallback
}

const categoryOptions = [
  { key: 'subscriptions', labelKey: 'Settings.DeviceSyncCategorySubscriptions', label: 'Subscriptions and profiles' },
  { key: 'playlists', labelKey: 'Settings.DeviceSyncCategoryPlaylists', label: 'Playlists' },
  { key: 'history', labelKey: 'Settings.DeviceSyncCategoryHistory', label: 'Watch history and playback positions (including search history)' },
  { key: 'settings', labelKey: 'Settings.DeviceSyncCategorySettings', label: 'General settings (opt-in)' },
  { key: 'sponsorBlockDeArrow', labelKey: 'Settings.DeviceSyncCategorySponsorBlockDeArrow', label: 'SponsorBlock and DeArrow preferences (opt-in)' }
]

// Config + identity + paired registry persist in localStorage for now;
// see DEFAULT_DEVICE_SYNC_CONFIG in helpers/deviceSync.js for the exact
// settings-store keys the coordinator should add to own this state.
const config = ref(loadDeviceSyncConfig())
const identity = ref(null)
const fingerprint = ref('')
const pairedDevices = ref(loadPairedDevices())
const syncLog = ref(loadSyncLog())
const undoBackup = ref(loadPreSyncBackup())
const recentSyncLog = computed(() => [...syncLog.value].reverse().slice(0, 20))

const pairingRole = ref('')
const pairingCode = ref('')
const pairingQrData = ref('')
const qrVideo = useTemplateRef('qrVideo')
const isScanningQr = ref(false)
const canScanQr = typeof window !== 'undefined' &&
  'BarcodeDetector' in window && Boolean(navigator.mediaDevices?.getUserMedia)
const pairingCodeInput = ref('')
const status = ref('')
const isBusy = ref(false)
const isPaired = ref(false)
const isPairing = ref(false)
const hasPairing = ref(false)
const reloadRequired = ref(false)

const discoverySupport = describeDiscoverySupport()
const canSignalPeer = typeof window !== 'undefined' &&
  typeof window.tuboraNativeSync?.signalPeer === 'function'
const ownAddresses = ref([])
const manualAddress = ref('')
const discoveredPeers = ref([])
const discoveryRan = ref(false)
const isDiscovering = ref(false)

watch(pairingCode, (value) => {
  if (!value) {
    pairingQrData.value = ''
    return
  }

  try {
    const qr = qrcode(0, 'M')
    qr.addData(value)
    qr.make()
    pairingQrData.value = 'data:image/svg+xml;charset=utf-8,' +
      encodeURIComponent(qr.createSvgTag(5, 4, 'Tubora pairing code'))
  } catch {
    pairingQrData.value = ''
    status.value = t('Settings.Pairing QR Too Large')
  }
})

const syncRuntime = window.__tuboraDeviceSync || (window.__tuboraDeviceSync = {
  activeTransfer: null,
  scheduler: null,
  statusHandler: null,
  isPairing: false,
  isPaired: false,
  pairingRole: '',
  pairingCode: '',
  peer: null
})
let activeTransfer = syncRuntime.activeTransfer
let localSnapshotVersion = null
isPaired.value = Boolean(syncRuntime.isPaired)
isPairing.value = Boolean(syncRuntime.isPairing)
hasPairing.value = Boolean(activeTransfer)
pairingRole.value = syncRuntime.pairingRole || ''
pairingCode.value = syncRuntime.pairingCode || ''
syncRuntime.statusHandler = handleSyncStatus

loadOrCreateDeviceIdentity({ name: config.value.deviceName || undefined })
  .then(async (loaded) => {
    identity.value = loaded
    if (!config.value.deviceName) config.value.deviceName = loaded.name
    fingerprint.value = await deviceFingerprint(loaded.publicKeyJwk)
  })
  .catch(error => { status.value = error.message })

function formatTime(epochMs) {
  return epochMs ? new Date(epochMs).toLocaleString() : ''
}

function saveConfig() {
  config.value = normalizeDeviceSyncConfig(config.value)
  saveDeviceSyncConfig(config.value)
  if (identity.value && config.value.deviceName &&
      config.value.deviceName !== identity.value.name) {
    loadOrCreateDeviceIdentity({ name: config.value.deviceName })
      .then(loaded => { identity.value = loaded })
      .catch(() => {})
  }
  if (isPaired.value) startAutoSync()
}

function persistPairedDevices(devices) {
  pairedDevices.value = devices
  savePairedDevices(devices)
}

function renameDevice(device, name) {
  if (!name?.trim()) return
  persistPairedDevices(renamePairedDevice(pairedDevices.value, device.deviceId, name.trim()))
}

function revokeDevice(device) {
  persistPairedDevices(revokePairedDevice(pairedDevices.value, device.deviceId))
  status.value = device.name + ' revoked. It can no longer sync with this device until you pair again with a fresh QR code.'
  if (syncRuntime.peer?.deviceId === device.deviceId) disconnect()
}

function handlePeerIdentified(peer) {
  syncRuntime.peer = peer
  persistPairedDevices(upsertPairedDevice(pairedDevices.value, {
    ...peer,
    lastKnownAddress: peer.lastKnownAddress ||
      pairedDevices.value.find(device => device.deviceId === peer.deviceId)?.lastKnownAddress
  }))
}

function handleSyncStatus(message) {
  status.value = message
  if (message.includes('Direct device connection established securely.')) {
    syncRuntime.isPaired = true
    syncRuntime.isPairing = false
    isPaired.value = true
    isPairing.value = false
    pairingCode.value = ''
    syncRuntime.pairingCode = ''
    startAutoSync()
  } else if (message.includes('A direct connection could not be established') ||
      message.includes('The device data channel closed') ||
      message.includes('Disconnecting.')) {
    syncRuntime.isPaired = false
    isPaired.value = false
    stopAutoSync()
  }
}

function stopAutoSync() {
  syncRuntime.scheduler?.stop()
  syncRuntime.scheduler = null
}

function startAutoSync() {
  stopAutoSync()
  if (!config.value.autoSync) return
  syncRuntime.scheduler = createAutoSyncScheduler({
    intervalMs: config.value.intervalMinutes * 60 * 1000,
    isConnected: () => Boolean(syncRuntime.activeTransfer),
    sync: async () => {
      await syncRuntime.activeTransfer?.syncNow()
    },
    onError: error => syncRuntime.statusHandler?.(error.message)
  })
  syncRuntime.scheduler.start()
}

async function getDeviceId() {
  if (!identity.value) {
    identity.value = await loadOrCreateDeviceIdentity({
      name: config.value.deviceName || undefined
    })
  }
  return identity.value.deviceId
}

async function buildLocalSnapshot() {
  const deviceId = await getDeviceId()
  localSnapshotVersion = {
    createdAt: new Date().toISOString(),
    deviceId
  }

  const [settings, profiles, playlists, history, searchHistory] = await Promise.all([
    DBSettingHandlers.find(),
    DBProfileHandlers.find(),
    DBPlaylistHandlers.find(),
    DBHistoryHandlers.find(),
    DBSearchHistoryHandlers.find()
  ])

  const tombstones = updateDeletionTombstones({ profiles, playlists, history, searchHistory })

  return {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_VERSION,
    ...localSnapshotVersion,
    deviceName: identity.value?.name,
    tombstones,
    settingsMeta: readSyncStorage('tubora-device-sync-settings-meta-v1', {}),
    settings: settings.filter((setting) => {
      return isPlainRecord(setting) &&
        typeof setting._id === 'string' &&
        !NON_TRANSFERABLE_SETTINGS.has(setting._id) &&
        isSyncableSettingKey(setting._id, config.value.categories)
    }),
    profiles,
    playlists,
    history,
    searchHistory
  }
}

async function getSnapshot() {
  // Sender-side category filter: disabled categories never leave the device.
  return filterSnapshotByCategories(await buildLocalSnapshot(), config.value.categories)
}

function readSyncStorage(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null')
    return value ?? fallback
  } catch {
    return fallback
  }
}

function updateDeletionTombstones(collections) {
  const baselineKey = 'tubora-device-sync-baseline-v1'
  const tombstoneKey = 'tubora-device-sync-tombstones-v1'
  const previous = readSyncStorage(baselineKey, null)
  const tombstones = readSyncStorage(tombstoneKey, [])
  const next = {
    profiles: collections.profiles.map(item => item._id).filter(Boolean),
    profileSubscriptions: collections.profiles.flatMap(profile =>
      (profile.subscriptions || []).map(channel => ({ parentId: profile._id, id: channel.id }))
    ),
    playlists: collections.playlists.map(item => item._id).filter(Boolean),
    history: collections.history.map(item => item.videoId).filter(Boolean),
    searchHistory: collections.searchHistory.map(item => item._id).filter(Boolean),
    playlistVideos: collections.playlists.flatMap(playlist =>
      (playlist.videos || []).map(video => ({
        parentId: playlist._id,
        itemId: video.playlistItemId || video.videoId,
        videoId: video.videoId,
        playlistItemId: video.playlistItemId
      }))
    )
  }
  const known = new Set(tombstones.map(item => item.key))
  const add = (collection, id, extra = {}) => {
    const key = collection + ':' + (extra.parentId ? extra.parentId + ':' : '') + id
    if (!known.has(key)) {
      tombstones.push({ key, collection, id, deletedAt: Date.now(), ...extra })
      known.add(key)
    }
  }

  if (previous) {
    for (const collection of ['profiles', 'playlists', 'history', 'searchHistory']) {
      const current = new Set(next[collection])
      for (const id of previous[collection] || []) {
        if (!current.has(id)) add(collection, id)
      }
    }
    const currentSubscriptions = new Set(next.profileSubscriptions.map(item => item.parentId + ':' + item.id))
    for (const item of previous.profileSubscriptions || []) {
      if (!currentSubscriptions.has(item.parentId + ':' + item.id)) {
        add('profileSubscriptions', item.id, { parentId: item.parentId })
      }
    }
    const currentVideos = new Set(next.playlistVideos.map(item => item.parentId + ':' + item.itemId))
    for (const item of previous.playlistVideos || []) {
      if (!currentVideos.has(item.parentId + ':' + item.itemId)) {
        add('playlistVideos', item.itemId, {
          parentId: item.parentId,
          videoId: item.videoId,
          playlistItemId: item.playlistItemId
        })
      }
    }
  }

  // Keep the journal bounded while retaining enough history for offline devices.
  const bounded = tombstones.slice(-50_000)
  localStorage.setItem(tombstoneKey, JSON.stringify(bounded))
  localStorage.setItem(baselineKey, JSON.stringify(next))
  return bounded
}

async function applyDeletionTombstones(incomingTombstones, localRecords) {
  if (!Array.isArray(incomingTombstones)) return
  const key = 'tubora-device-sync-tombstones-v1'
  const local = readSyncStorage(key, [])
  const tombstones = mergeTombstones(local, incomingTombstones)
  localStorage.setItem(key, JSON.stringify(tombstones))

  // A deletion only removes a local record when it is at least as new as
  // that record's last update; re-adding after a deletion resurrects it.
  const localByCollection = {
    profiles: new Map((localRecords.profiles || []).map(item => [item._id, item])),
    playlists: new Map((localRecords.playlists || []).map(item => [item._id, item])),
    history: new Map((localRecords.history || []).map(item => [item.videoId, item])),
    searchHistory: new Map((localRecords.searchHistory || []).map(item => [item._id, item]))
  }
  const beats = (collection, id) => {
    const record = localByCollection[collection]?.get(id)
    return !record || tombstoneBeatsRecord(
      incomingTombstones.find(item => item.collection === collection && item.id === id),
      record,
      { updatedAt: Date.parse(localSnapshotVersion?.createdAt || '') || 0 }
    )
  }

  for (const item of incomingTombstones) {
    if (!isPlainRecord(item)) continue
    if (item.collection === 'profiles' && typeof item.id === 'string' && beats('profiles', item.id)) {
      await DBProfileHandlers.delete(item.id)
    } else if (item.collection === 'profileSubscriptions' &&
        typeof item.id === 'string' && typeof item.parentId === 'string') {
      await DBProfileHandlers.removeChannelFromProfiles(item.id, [item.parentId])
    } else if (item.collection === 'playlists' && typeof item.id === 'string' && beats('playlists', item.id)) {
      await DBPlaylistHandlers.delete(item.id)
    } else if (item.collection === 'history' && typeof item.id === 'string' && beats('history', item.id)) {
      await DBHistoryHandlers.delete(item.id)
    } else if (item.collection === 'searchHistory' && typeof item.id === 'string' && beats('searchHistory', item.id)) {
      await DBSearchHistoryHandlers.delete(item.id)
    } else if (item.collection === 'playlistVideos' &&
        typeof item.parentId === 'string' &&
        (typeof item.videoId === 'string' || typeof item.playlistItemId === 'string')) {
      await DBPlaylistHandlers.deleteVideoIdByPlaylistId(
        item.parentId,
        item.deletedAt,
        item.videoId,
        item.playlistItemId
      )
    }
  }
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function applySnapshot(rawSnapshot) {
  const peer = syncRuntime.peer
  try {
    // Receiver-side category filter: a peer cannot push categories this
    // device has switched off, whatever it sends.
    const snapshot = filterSnapshotByCategories(
      validateSnapshot(rawSnapshot),
      config.value.categories
    )
    const incomingTime = Date.parse(snapshot.createdAt)
    const localTime = Date.parse(localSnapshotVersion?.createdAt || '') || 0
    const fallback = {
      incomingUpdatedAt: incomingTime,
      incomingDeviceId: snapshot.deviceId,
      localUpdatedAt: localTime,
      localDeviceId: localSnapshotVersion?.deviceId || identity.value?.deviceId || ''
    }
    const incomingWins = incomingTime > localTime ||
      (incomingTime === localTime && snapshot.deviceId > fallback.localDeviceId)

    const [localSettings, localProfiles, localPlaylists, localHistory, localSearchHistory] = await Promise.all([
      DBSettingHandlers.find(),
      DBProfileHandlers.find(),
      DBPlaylistHandlers.find(),
      DBHistoryHandlers.find(),
      DBSearchHistoryHandlers.find()
    ])

    // Undo hook: stash the pre-merge library before changing anything.
    const backupSaved = savePreSyncBackup(await buildLocalSnapshot(), {
      peerDeviceId: snapshot.deviceId,
      peerName: snapshot.deviceName
    })
    undoBackup.value = loadPreSyncBackup()

    await applyDeletionTombstones(snapshot.tombstones || [], {
      profiles: localProfiles,
      playlists: localPlaylists,
      history: localHistory,
      searchHistory: localSearchHistory
    })
    const tombstones = readSyncStorage('tubora-device-sync-tombstones-v1', [])
    const tombstoneFor = (collection, id, parentId) => tombstones.find(item =>
      item.collection === collection && item.id === id &&
      (!parentId || item.parentId === parentId))
    const counts = { settings: 0, profiles: 0, playlists: 0, history: 0, searchHistory: 0 }

    const { settings: mergedSettings, settingsMeta, changedKeys } = mergeSettingsRecords(
      localSettings.filter(setting => !NON_TRANSFERABLE_SETTINGS.has(setting._id)),
      snapshot.settings.filter(setting => !NON_TRANSFERABLE_SETTINGS.has(setting._id)),
      {
        categories: config.value.categories,
        localMeta: readSyncStorage('tubora-device-sync-settings-meta-v1', {}),
        incomingMeta: snapshot.settingsMeta,
        ...fallback
      }
    )
    for (const setting of mergedSettings) {
      if (changedKeys.includes(setting._id)) {
        await DBSettingHandlers.upsert(setting._id, setting.value)
        counts.settings += 1
      }
    }
    localStorage.setItem('tubora-device-sync-settings-meta-v1', JSON.stringify(settingsMeta))

    for (const profile of snapshot.profiles) {
      if (!isPlainRecord(profile) || typeof profile._id !== 'string') continue
      if (tombstoneBeatsRecord(tombstoneFor('profiles', profile._id), profile, { updatedAt: incomingTime })) continue
      const deletedSubscriptionIds = new Set(tombstones
        .filter(item => item.collection === 'profileSubscriptions' && item.parentId === profile._id)
        .map(item => item.id))
      const localProfile = localProfiles.find(({ _id }) => _id === profile._id)
      const merged = localProfile
        ? mergeProfileRecord(localProfile, profile, incomingWins, { deletedSubscriptionIds })
        : { ...profile, subscriptions: (profile.subscriptions || []).filter(channel => !deletedSubscriptionIds.has(channel.id)) }
      await DBProfileHandlers.upsert(merged)
      counts.profiles += 1
    }

    for (const playlist of snapshot.playlists) {
      if (!isPlainRecord(playlist) || typeof playlist._id !== 'string') continue
      if (tombstoneBeatsRecord(tombstoneFor('playlists', playlist._id), playlist, { updatedAt: incomingTime })) continue
      const playlistTombstones = tombstones.filter(item =>
        item.collection === 'playlistVideos' && item.parentId === playlist._id)
      const deletedVideoIds = new Set(playlistTombstones.map(item => item.videoId).filter(Boolean))
      const deletedPlaylistItemIds = new Set(playlistTombstones.map(item => item.playlistItemId).filter(Boolean))
      const localPlaylist = localPlaylists.find(({ _id }) => _id === playlist._id)
      const merged = localPlaylist
        ? mergePlaylistRecord(localPlaylist, playlist, incomingWins, { deletedVideoIds, deletedPlaylistItemIds })
        : playlist
      await DBPlaylistHandlers.upsert(merged)
      counts.playlists += 1
    }

    const localHistoryById = new Map(localHistory.map(item => [item.videoId, item]))
    for (const video of snapshot.history) {
      if (!isPlainRecord(video) || typeof video.videoId !== 'string') continue
      if (tombstoneBeatsRecord(tombstoneFor('history', video.videoId), video, { updatedAt: incomingTime })) continue
      await DBHistoryHandlers.upsert(
        mergeHistoryRecord(localHistoryById.get(video.videoId), video, fallback)
      )
      counts.history += 1
    }

    const existingSearchHistory = new Set(localSearchHistory.map(({ _id }) => _id))
    for (const entry of snapshot.searchHistory) {
      if (!isPlainRecord(entry) || typeof entry._id !== 'string') continue
      if (tombstoneBeatsRecord(tombstoneFor('searchHistory', entry._id), entry, { updatedAt: incomingTime })) continue
      if (incomingWins || !existingSearchHistory.has(entry._id)) {
        await DBSearchHistoryHandlers.upsert(entry)
        counts.searchHistory += 1
      }
    }

    if (peer?.deviceId) {
      persistPairedDevices(upsertPairedDevice(pairedDevices.value, {
        ...peer,
        lastSyncAt: Date.now()
      }))
    }
    appendSyncLogEntry({
      peerDeviceId: snapshot.deviceId,
      peerName: snapshot.deviceName || peer?.name,
      direction: 'received',
      categories: Object.keys(config.value.categories).filter(key => config.value.categories[key]),
      counts,
      result: 'ok',
      backupSaved
    })
    syncLog.value = loadSyncLog()
    reloadRequired.value = true
  } catch (error) {
    appendSyncLogEntry({
      peerDeviceId: peer?.deviceId,
      peerName: peer?.name,
      direction: 'received',
      categories: Object.keys(config.value.categories).filter(key => config.value.categories[key]),
      result: 'error',
      error: error instanceof Error ? error.message : String(error),
      backupSaved: Boolean(undoBackup.value)
    })
    syncLog.value = loadSyncLog()
    throw error
  }
}

/**
 * Undo the last incoming sync by restoring the pre-sync backup: records
 * added by the sync are removed, records it changed/deleted come back.
 * Settings restore only covers keys present in the backup snapshot.
 */
async function undoLastSync() {
  const backup = loadPreSyncBackup()
  if (!backup || isBusy.value) return
  isBusy.value = true
  try {
    const snapshot = validateSnapshot(backup.snapshot)
    const [profiles, playlists, history, searchHistory] = await Promise.all([
      DBProfileHandlers.find(),
      DBPlaylistHandlers.find(),
      DBHistoryHandlers.find(),
      DBSearchHistoryHandlers.find()
    ])
    const restoreCollection = async (local, saved, idOf, upsert, remove) => {
      const savedIds = new Set(saved.map(idOf))
      for (const record of local) {
        if (!savedIds.has(idOf(record))) await remove(idOf(record))
      }
      for (const record of saved) await upsert(record)
    }
    await restoreCollection(profiles, snapshot.profiles, item => item._id,
      item => DBProfileHandlers.upsert(item), id => DBProfileHandlers.delete(id))
    await restoreCollection(playlists, snapshot.playlists, item => item._id,
      item => DBPlaylistHandlers.upsert(item), id => DBPlaylistHandlers.delete(id))
    await restoreCollection(history, snapshot.history, item => item.videoId,
      item => DBHistoryHandlers.upsert(item), id => DBHistoryHandlers.delete(id))
    await restoreCollection(searchHistory, snapshot.searchHistory, item => item._id,
      item => DBSearchHistoryHandlers.upsert(item), id => DBSearchHistoryHandlers.delete(id))
    for (const setting of snapshot.settings) {
      if (isPlainRecord(setting) && typeof setting._id === 'string' &&
          !NON_TRANSFERABLE_SETTINGS.has(setting._id)) {
        await DBSettingHandlers.upsert(setting._id, setting.value)
      }
    }
    clearPreSyncBackup()
    undoBackup.value = null
    appendSyncLogEntry({
      peerDeviceId: backup.peerDeviceId,
      peerName: backup.peerName,
      direction: 'manual',
      categories: [],
      counts: {},
      result: 'ok',
      backupSaved: false
    })
    syncLog.value = loadSyncLog()
    reloadRequired.value = true
    status.value = 'Last sync undone from backup. Reload Tubora to see the restored library.'
  } catch (error) {
    status.value = error instanceof Error ? error.message : String(error)
  } finally {
    isBusy.value = false
  }
}

function clearLog() {
  clearSyncLog()
  syncLog.value = []
}

async function showOwnAddresses() {
  ownAddresses.value = await getOwnLanAddresses()
  if (ownAddresses.value.length === 0) {
    status.value = 'No LAN address could be detected on this device. QR pairing still works.'
  }
}

function isKnownPeer(peer) {
  return pairedDevices.value.some(device =>
    device.deviceId === peer.deviceId && !device.revokedAt)
}

async function runDiscovery() {
  isDiscovering.value = true
  try {
    discoveredPeers.value = await discoverPeers({
      knownPeers: pairedDevices.value.filter(device => !device.revokedAt),
      manualAddresses: manualAddress.value.trim() ? [manualAddress.value.trim()] : []
    })
    discoveryRan.value = true
    for (const peer of discoveredPeers.value) {
      if (peer.host && isKnownPeer(peer)) {
        persistPairedDevices(upsertPairedDevice(pairedDevices.value, {
          deviceId: peer.deviceId,
          name: peer.name,
          lastKnownAddress: peer.host + (peer.port ? ':' + peer.port : '')
        }))
      }
    }
  } finally {
    isDiscovering.value = false
  }
}

/**
 * Reconnect to a discovered paired device without a QR scan. This needs
 * the native/main-process signalling bridge (window.tuboraNativeSync
 * .signalPeer, see helpers/lanDiscovery.js) to carry the SDP offer/answer
 * over the LAN; the signed identity hello then proves it is the paired
 * device. Without the bridge, QR pairing remains the way in.
 */
async function connectToDiscovered(peer) {
  if (!canSignalPeer || isBusy.value || hasPairing.value) return
  await startTransfer('host', { requireTrustedPeer: true })
  if (!activeTransfer) return
  try {
    status.value = 'Contacting ' + peer.name + ' on your network…'
    const reply = await window.tuboraNativeSync.signalPeer(peer, {
      type: 'tubora-sync-offer',
      pairingCode: activeTransfer.pairingCode
    })
    if (typeof reply?.pairingCode !== 'string') {
      throw new Error(peer.name + ' did not answer the sync request.')
    }
    await activeTransfer.acceptPairingCode(reply.pairingCode)
    status.value = t('Settings.DirectConnectionStarting')
  } catch (error) {
    status.value = error instanceof Error ? error.message : String(error)
    disconnect()
  }
}

async function startTransfer(role, transferOptions = {}) {
  if (isBusy.value || isPaired.value || isPairing.value) return
  isBusy.value = true
  status.value = role === 'host'
    ? t('Settings.Creating Direct Offer')
    : t('Settings.Creating Direct Answer')

  try {
    await getDeviceId()
    syncRuntime.statusHandler = handleSyncStatus
    activeTransfer = await startDeviceTransfer({
      role,
      stunUrl: config.value.stunUrl.trim(),
      turnUrl: config.value.turnUrl.trim(),
      turnUsername: config.value.turnUsername.trim(),
      turnCredential: config.value.turnCredential,
      relayOnly: config.value.relayOnly,
      identity: identity.value,
      pairedDevices: pairedDevices.value,
      requireTrustedPeer: Boolean(transferOptions.requireTrustedPeer),
      onPeerIdentified: handlePeerIdentified,
      pairingCode: role === 'guest' ? pairingCodeInput.value : undefined,
      getSnapshot,
      applySnapshot,
      onStatus: message => syncRuntime.statusHandler?.(message)
    })

    syncRuntime.activeTransfer = activeTransfer
    hasPairing.value = true
    syncRuntime.isPairing = true
    syncRuntime.isPaired = false
    syncRuntime.pairingRole = role
    isPairing.value = true
    pairingRole.value = role
    pairingCode.value = activeTransfer.pairingCode || ''
    syncRuntime.pairingCode = pairingCode.value
    pairingCodeInput.value = ''
    status.value = role === 'host'
      ? t('Settings.Share Offer QR')
      : t('Settings.Share Answer QR')
  } catch (error) {
    status.value = error instanceof Error ? error.message : String(error)
    activeTransfer?.disconnect()
    activeTransfer = null
    hasPairing.value = false
    syncRuntime.activeTransfer = null
    syncRuntime.isPairing = false
    syncRuntime.pairingRole = ''
    syncRuntime.pairingCode = ''
    isPairing.value = false
  } finally {
    isBusy.value = false
  }
}

let qrStream = null
let qrFrame = null

function stopQrScan() {
  isScanningQr.value = false
  qrStream?.getTracks().forEach(track => track.stop())
  qrStream = null
  if (qrFrame !== null) {
    cancelAnimationFrame(qrFrame)
    qrFrame = null
  }
  if (qrVideo.value) qrVideo.value.srcObject = null
}

async function scanPairingQr() {
  if (isScanningQr.value) {
    stopQrScan()
    return
  }

  try {
    qrStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false
    })
    qrVideo.value.srcObject = qrStream
    await qrVideo.value.play()
    const detector = new window.BarcodeDetector({ formats: ['qr_code'] })
    isScanningQr.value = true
    status.value = t('Settings.Scanning Pairing QR')

    const scanFrame = async () => {
      if (!isScanningQr.value) return
      try {
        const codes = await detector.detect(qrVideo.value)
        const pairing = codes.find(code => {
          return typeof code.rawValue === 'string' && code.rawValue.startsWith('tubora2.')
        })
        if (pairing) {
          stopQrScan()
          if (isPairing.value && pairingRole.value === 'host') {
            pairingCodeInput.value = pairing.rawValue
            await acceptPairing()
          } else {
            pairingCodeInput.value = pairing.rawValue
            status.value = t('Settings.Pairing QR Scanned')
          }
          return
        }
      } catch (error) {
        status.value = error instanceof Error ? error.message : String(error)
        stopQrScan()
        return
      }
      qrFrame = requestAnimationFrame(scanFrame)
    }

    scanFrame()
  } catch (error) {
    status.value = error instanceof Error ? error.message : String(error)
    stopQrScan()
  }
}

async function sharePairingCode() {
  if (!pairingCode.value) return

  try {
    if (navigator.share) {
      await navigator.share({
        title: 'Tubora device pairing',
        text: pairingCode.value
      })
    } else if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(pairingCode.value)
      status.value = t('Settings.Pairing Code Copied')
    } else {
      status.value = t('Settings.Pairing Code Share Unavailable')
    }
  } catch (error) {
    if (error?.name !== 'AbortError') {
      status.value = error instanceof Error ? error.message : String(error)
    }
  }
}

function createPairing() {
  startTransfer('host')
}

function joinPairing() {
  startTransfer('guest')
}

async function syncNow() {
  if (!activeTransfer || isBusy.value) return

  isBusy.value = true
  try {
    await activeTransfer.syncNow()
  } catch (error) {
    status.value = error instanceof Error ? error.message : String(error)
  } finally {
    isBusy.value = false
  }
}

async function acceptPairing() {
  if (!activeTransfer || pairingRole.value !== 'host' || isBusy.value) return
  isBusy.value = true
  try {
    await activeTransfer.acceptPairingCode(pairingCodeInput.value)
    pairingCodeInput.value = ''
    pairingCode.value = ''
    syncRuntime.pairingCode = ''
    status.value = t('Settings.DirectConnectionStarting')
  } catch (error) {
    status.value = error instanceof Error ? error.message : String(error)
  } finally {
    isBusy.value = false
  }
}

function disconnect() {
  stopAutoSync()
  activeTransfer?.disconnect()
  activeTransfer = null
  syncRuntime.activeTransfer = null
  syncRuntime.peer = null
  hasPairing.value = false
  syncRuntime.isPaired = false
  syncRuntime.isPairing = false
  syncRuntime.pairingRole = ''
  syncRuntime.pairingCode = ''
  isPaired.value = false
  isPairing.value = false
  pairingRole.value = ''
  pairingCode.value = ''
  pairingCodeInput.value = ''
}

function reloadTubora() {
  window.location.reload()
}

onBeforeUnmount(() => {
  // The WebRTC peer and scheduler intentionally outlive this settings
  // panel. They are closed only by the explicit Disconnect action or
  // window shutdown.
  stopQrScan()
})

window.addEventListener('beforeunload', () => {
  stopAutoSync()
  syncRuntime.activeTransfer?.disconnect()
  syncRuntime.activeTransfer = null
}, { once: true })
</script>
