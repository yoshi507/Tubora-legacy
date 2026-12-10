import { session, WebContentsView } from 'electron'
import { readFile } from 'fs/promises'
import { join } from 'path'

// #region queue

/**
 * This is the internal Promise object which resolves when all the tasks of the queue are done.
 * It will change any time {@linkcode enqueueAsyncFunction} is called.
 */
let queueGuardian = Promise.resolve()

/**
 * Enqueues an asynchronous function to be executed after the previous ones in the queue have finished.
 * That way the promises/asynchronous functions are executed sequentially rather than in parallel.
 *
 * @template T
 * @param {T} func
 * @param {Parameters<T>} args
 * @returns {ReturnType<T>}
 */
function enqueueAsyncFunction(func, ...args) {
  queueGuardian = queueGuardian.then(() => {
    return func(...args)
      .then(result => ({ error: false, result }), result => ({ error: true, result }))
  })

  return queueGuardian.then(({ error, result }) => {
    if (error) return Promise.reject(result)
    else return Promise.resolve(result)
  })
}

// #endregion queue

let firstTime = true

const PO_TOKEN_TIMEOUT_MS = 30_000

/**
 * Race a promise against a timeout so a hung BotGuard page cannot stall
 * the serial PO-token queue (and therefore every video load) forever.
 * @template T
 * @param {Promise<T>} promise
 * @param {string} label
 * @returns {Promise<T>}
 */
function withPoTokenTimeout(promise, label) {
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`PO token generation timed out (${label}) after ${PO_TOKEN_TIMEOUT_MS}ms`)
      error.name = 'TimeoutError'
      reject(error)
    }, PO_TOKEN_TIMEOUT_MS)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Force a fresh PO-token session (clear cookies/storage/connections).
 * Block-recovery hook: call after a bot-check so the next token is not
 * minted from session state YouTube has already flagged. Queued behind
 * any in-flight generation. Coordinator/main wiring: invoke from the
 * GENERATE_PO_TOKEN IPC handler when the renderer reports a block, or
 * simply rely on generatePoToken's built-in retry, which does this.
 * @returns {Promise<void>}
 */
export function resetPoTokenSession() {
  if (firstTime) {
    return Promise.resolve()
  }
  return enqueueAsyncFunction(cleanupSession)
}

/**
 * Generates a content-bound poToken (proof of origin token) using `bgutils-js`.
 * The script to generate it is `src/botGuardScript.js`
 *
 * This is intentionally split out into it's own thing, with it's own in-memory session,
 * as the BotGuard stuff accesses the global `document` and `window` objects and also requires making some requests.
 * So we definitely don't want it running in the same places as the rest of the FreeTube code with the user data.
 * @param {string} videoId
 * @param {string} context
 * @param {string} initialAttestationData
 * @param {string} ytConfig
 * @param {string|undefined} proxyUrl
 * @returns {Promise<string>}
 */
export function generatePoToken(videoId, context, initialAttestationData, ytConfig, proxyUrl) {
  if (firstTime) {
    firstTime = false
    enqueueAsyncFunction(sharedInit)
  }

  // We use a promise queue instead of running the `internalGeneratePotoken` function directly
  // so that we can reuse the same session by clearing all data
  // associated with the session before triggering generating the next PO token.

  // Electron's session objects stick around for the entire lifetime of the Electron main process,
  // holding onto OS resources such as the OS DNS resolver, so if we created a new session for each PO token generation
  // the OS will eventually complain about the resources being exhausted (e.g. too many inotify instances on Linux)

  // References
  // - https://github.com/FreeTubeApp/FreeTube/issues/8640
  // - https://github.com/electron/electron/pull/46131
  // - https://github.com/electron/electron/commit/bac2f46ba981cc1763c0485cec44813c1d07fa18
  // One retry with a cleaned session: a stale/flagged BotGuard session is
  // a common cause of PO-token failure and of immediate bot-checks.
  const potokenPromise = enqueueAsyncFunction(async () => {
    try {
      return await internalGeneratePotoken(videoId, context, initialAttestationData, ytConfig, proxyUrl)
    } catch (firstError) {
      console.warn('PO token generation failed, retrying with a fresh session', firstError)
      await cleanupSession()
      return await internalGeneratePotoken(videoId, context, initialAttestationData, ytConfig, proxyUrl)
    }
  })

  // schedule the cleanup separately,
  // so that we can return the potoken without having to wait until the cleanup is done
  enqueueAsyncFunction(cleanupSession)

  return potokenPromise
}

/** @type {import('electron').Session} */
let theSession
/** @type {string} */
let cachedScript

async function sharedInit() {
  // setup session

  theSession = session.fromPartition('potoken', { cache: false })

  theSession.setPermissionCheckHandler(() => false)
  // eslint-disable-next-line n/no-callback-literal
  theSession.setPermissionRequestHandler((webContents, permission, callback) => callback(false))

  theSession.setUserAgent(session.defaultSession.getUserAgent())

  theSession.webRequest.onBeforeSendHeaders({
    urls: ['https://www.google.com/js/*', 'https://www.youtube.com/youtubei/*']
  }, ({ requestHeaders, url }, callback) => {
    if (url.startsWith('https://www.youtube.com/youtubei/')) {
      // make InnerTube requests work with the fetch function
      // InnerTube rejects requests if the referer isn't YouTube or empty
      requestHeaders.Referer = 'https://www.youtube.com/'
      requestHeaders.Origin = 'https://www.youtube.com'

      requestHeaders['Sec-Fetch-Site'] = 'same-origin'
      requestHeaders['Sec-Fetch-Mode'] = 'same-origin'
      requestHeaders['X-Youtube-Bootstrap-Logged-In'] = 'false'
    } else {
      requestHeaders['Sec-Fetch-Dest'] = 'script'
      requestHeaders['Sec-Fetch-Site'] = 'cross-site'
      requestHeaders['Accept-Language'] = '*'
    }

    // eslint-disable-next-line n/no-callback-literal
    callback({ requestHeaders })
  })

  theSession.webRequest.onHeadersReceived({ urls: ['https://*/*'] }, ({ responseHeaders }, callback) => {
    if (responseHeaders) {
      // eslint-disable-next-line n/no-callback-literal
      callback({
        responseHeaders: {
          ...responseHeaders,
          'Access-Control-Allow-Origin': ['*'],
          'Access-Control-Allow-Methods': ['GET, HEAD, POST, PUT, DELETE, CONNECT, OPTIONS, TRACE, PATCH']
        }
      })
    }
  })

  theSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'], types: ['cspReport', 'ping'] }, (details, callback) => {
    // eslint-disable-next-line n/no-callback-literal
    callback({ cancel: true })
  })

  // load script file

  const pathToScript = process.env.NODE_ENV === 'development'
    ? join(__dirname, '../../dist/botGuardScript.js')
    : join(__dirname, 'botGuardScript.js')

  const scriptContent = await readFile(pathToScript, 'utf-8')

  const scriptExportMatch = scriptContent.match(/export{(\w+) as default};/)

  cachedScript = scriptContent.replace(scriptExportMatch[0], `;${scriptExportMatch[1]}(FT_PARAMS)`)
}

/**
 * @param {string} videoId
 * @param {string} context
 * @param {string} initialAttestationData
 * @param {string} ytConfig
 * @param {string|undefined} proxyUrl
 * @returns {Promise<string>}
 */
async function internalGeneratePotoken(videoId, context, initialAttestationData, ytConfig, proxyUrl) {
  let webContentsView

  try {
    // Always set the proxy explicitly: previously a proxy configured for
    // one generation silently persisted into later direct generations.
    await theSession.setProxy({
      proxyRules: proxyUrl || 'direct://'
    })

    webContentsView = new WebContentsView({
      webPreferences: {
        backgroundThrottling: false,
        safeDialogs: true,
        sandbox: true,
        contextIsolation: true,
        v8CacheOptions: 'none',
        session: theSession,
        offscreen: true,
        disableBlinkFeatures: 'ElectronCSSCornerSmoothing'
      }
    })

    webContentsView.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

    webContentsView.webContents.setAudioMuted(true)
    webContentsView.setBounds({
      x: 0,
      y: 0,
      width: 1920,
      height: 1080
    })

    webContentsView.webContents.debugger.attach()

    await withPoTokenTimeout(
      webContentsView.webContents.loadURL('data:text/html,<!DOCTYPE html><html lang="en"><head><title></title></head><body></body></html>', {
        baseURLForDataURL: 'https://www.youtube.com/'
      }),
      'page load'
    )

    await webContentsView.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
      width: 1920,
      height: 1080,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: 1920,
      screenHeight: 1080,
      positionX: 0,
      positionY: 0,
      screenOrientation: {
        type: 'landscapePrimary',
        angle: 0
      }
    })

    const script = cachedScript.replace('FT_PARAMS', `"${videoId}",${context},${initialAttestationData},${ytConfig}`)

    return await withPoTokenTimeout(
      webContentsView.webContents.executeJavaScript(script),
      'botguard script'
    )
  } finally {
    if (webContentsView) {
      webContentsView.webContents.close({ waitForBeforeUnload: false })
    }
  }
}

async function cleanupSession() {
  if (!theSession) return
  await theSession.closeAllConnections()
  await theSession.clearData()
}
