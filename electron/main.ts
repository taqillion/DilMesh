import { app, BrowserWindow, ipcMain, screen, Tray, Menu, nativeImage, dialog } from 'electron'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { setupStoreHandlers, store } from './store'
import { ObsServer } from './ObsServer'
import { LocalWhisperService } from './LocalWhisperService'
import { GcpSpeechService } from './GcpSpeechService'
import { GcpTranslationService } from './GcpTranslationService'
import { SileroVadService } from './SileroVadService'
import { SherpaOnnxSpeechService } from './SherpaOnnxSpeechService'
import { RivaSpeechService } from './RivaSpeechService'
import { DeepgramSpeechService } from './DeepgramSpeechService'
import { NllbTranslationService } from './NllbTranslationService'
import { DeepLTranslationService } from './DeepLTranslationService'
// import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { ModelService } from './ModelService'

// const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Timestamp main-process log lines (HH:MM:SS.mmm) so pipeline latency can be read off the log
for (const level of ['log', 'warn', 'error'] as const) {
  const original = console[level].bind(console)
  console[level] = (...args: any[]) => original(new Date().toISOString().slice(11, 23), ...args)
}

// The built directory structure
//
// ├─┬─┬ dist
// │ │ └── index.html
// │ │
// │ ├─┬ dist-electron
// │ │ ├── main.js
// │ │ └── preload.mjs
// │
process.env.APP_ROOT = path.join(__dirname, '..')

// 🚧 Use ['ENV_NAME'] avoid vite:define plugin - Vite@2.x
export const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL']
export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron')
export const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist')

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL ? path.join(process.env.APP_ROOT, 'public') : RENDERER_DIST

let mainWindow: BrowserWindow | null
const projectionWindows = new Map<string, BrowserWindow>()
let tray: Tray | null = null

// Centralized transcription services
let localWhisperService: LocalWhisperService | null = null
let gcpSpeechService: GcpSpeechService | null = null
let gcpTranslationService: GcpTranslationService | null = null
let sileroVad: SileroVadService | null = null
let sherpaOnnxService: SherpaOnnxSpeechService | null = null
let rivaSpeechService: RivaSpeechService | null = null
let deepgramSpeechService: DeepgramSpeechService | null = null
let nllbTranslationService: NllbTranslationService | null = null
let deeplTranslationService: DeepLTranslationService | null = null

// Per-window language layers
interface LanguageLayer {
  id: string
  language: string
  positionX: number
  positionY: number
  fontSize: number
  fontFamily: string
  textColor: string
  maxLines: number
  maxWidth: number   // px, 0 = unlimited (full screen width)
}

const windowLanguageLayers = new Map<string, LanguageLayer[]>() // windowId -> language layers

// Per-window shared style (background, shadow, alignment) — kept for OBS overlay config
const windowStyles = new Map<string, any>() // windowId -> WindowStyle

// OBS HTTP/WebSocket server (Browser Source output)
let obsServer: ObsServer | null = null

// Backgrounds directory: userData/backgrounds/{uuid}.{ext}
const backgroundsDir = path.join(app.getPath('userData'), 'backgrounds')
function ensureBackgroundsDir() {
  try {
    if (!fs.existsSync(backgroundsDir)) fs.mkdirSync(backgroundsDir, { recursive: true })
  } catch (e) {
    console.error('[Main] Failed to create backgrounds dir:', e)
  }
}


// Silero VAD (v5) works in 512-sample frames = 32 ms at 16 kHz; Settings expose times in ms
const VAD_FRAME_MS = 32

function vadConfigFromSettings(settings: any) {
  const frames = (ms: number) => Math.max(1, Math.round(ms / VAD_FRAME_MS))
  return {
    enabled: settings?.vadEnabled ?? true,
    positiveSpeechThreshold: settings?.vadThreshold ?? 0.5,
    negativeSpeechThreshold: settings?.vadNegativeThreshold ?? 0.35,
    // Audio kept from before speech is detected, so the first word isn't clipped
    preSpeechPadFrames: settings?.vadPreSpeechPad ?? frames(settings?.vadPreSpeechPadMs ?? 320),
    // Pause length that ends an utterance ("Min Silence")
    redemptionFrames: settings?.vadRedemptionFrames ?? frames(settings?.vadMinSilence ?? 256),
    minSpeechFrames: settings?.vadMinSpeechFrames ?? 3,
  }
}

// Send a transcript payload both to the Electron projection window (if open) and
// to any connected OBS Browser Source clients for that window/preset.
function sendTranscript(win: BrowserWindow | undefined, windowId: string, payload: any) {
  if (win && !win.isDestroyed()) win.webContents.send('transcript-update', payload)
  // Revisions and provisional text update already-shown captions — only the roll-up overlay applies them
  if (!payload.isRevision && !payload.isProvisional) obsServer?.broadcastTranscript(windowId, payload)
}

// Resolve the language layers for a target — from memory if a window is open,
// otherwise from the persisted preset (so OBS works without an open window).
function resolveLayersForTarget(windowId: string): LanguageLayer[] {
  const inMemory = windowLanguageLayers.get(windowId)
  if (inMemory) return inMemory
  try {
    const presets: any[] = (store.get('project-state') as any[]) || []
    const preset = presets.find(p => p.id === windowId)
    if (preset && Array.isArray(preset.languages)) return preset.languages
  } catch { /* ignore */ }
  return []
}

// Resolve the shared style for a target — from memory or the persisted preset.
function resolveStyleForTarget(windowId: string): any {
  const inMemory = windowStyles.get(windowId)
  if (inMemory) return inMemory
  try {
    const presets: any[] = (store.get('project-state') as any[]) || []
    const preset = presets.find(p => p.id === windowId)
    if (preset && preset.style) return preset.style
  } catch { /* ignore */ }
  return undefined
}

// Presets the user has toggled OFF — excluded from all broadcasting/translation so
// they don't burn STT/translation credits while unused.
const disabledPresets = new Set<string>()

// The set of broadcast targets: open Electron windows ∪ presets with OBS clients,
// minus any preset that's been disabled.
function broadcastTargetIds(): Set<string> {
  const ids = new Set<string>()
  for (const id of projectionWindows.keys()) {
    if (!disabledPresets.has(id)) ids.add(id)
  }
  for (const id of obsServer?.getSubscribedPresetIds() || []) {
    if (!disabledPresets.has(id)) ids.add(id)
  }
  return ids
}

// Helper to broadcast to all projection windows with per-layer translation support
async function broadcastToProjectionWindows(channel: string, data: any) {
  for (const windowId of broadcastTargetIds()) {
    const win = projectionWindows.get(windowId)
    if (win && win.isDestroyed()) continue

    const layers = resolveLayersForTarget(windowId)

    if (channel !== 'transcript-update') {
      // Non-transcript channels: send as-is (Electron window only)
      if (win && !win.isDestroyed()) win.webContents.send(channel, data)
      continue
    }

    // Resolve the translation provider once per sentence (shared by all layers)
    let translationProvider = 'GCP'
    try {
      const transSettings: any = store.get('transcription')
      if (transSettings?.translationProvider) translationProvider = transSettings.translationProvider
    } catch { /* default to GCP */ }

    // Translate ALL language layers CONCURRENTLY so a 12-language grid appears together
    // instead of filling in one-by-one. (Sequential awaits made the grid stagger
    // top-to-bottom whenever per-call latency was non-trivial — slow network / NLLB.)
    await Promise.all(layers.map(async (layer) => {
      const isTranslationLayer = layer.language !== 'live'

      // Live layers: only forward sentence-level text (interim handled by broadcastLiveCaption)
      if (!isTranslationLayer) {
        if (data.isSentence && !data.isRevision && !data.isProvisional) sendTranscript(win, windowId, { ...data, layerId: layer.id })
        return
      }

      // Translation layers: ONLY accept sentence-level events
      if (!data.isSentence || !data.text) return

      // Skip translation if source matches target
      const sourceLang = (data.detectedLanguage || '').split('-')[0]
      const targetLang = layer.language.split('-')[0]
      if (sourceLang && sourceLang === targetLang) {
        sendTranscript(win, windowId, { ...data, layerId: layer.id })
        return
      }

      try {
        let translatedText: string | null = null
        if (translationProvider === 'GCP' && gcpTranslationService && gcpTranslationService.isReady()) {
          translatedText = await gcpTranslationService.translate(data.text, layer.language, data.detectedLanguage)
        } else if (translationProvider === 'RIVA' && rivaSpeechService) {
          translatedText = await rivaSpeechService.translate(data.text, layer.language, data.detectedLanguage)
        } else if (translationProvider === 'NLLB' && nllbTranslationService) {
          // translate() self-heals (lazy re-load) and falls back to the original text on failure
          translatedText = await nllbTranslationService.translate(data.text, layer.language, data.detectedLanguage)
        } else if (translationProvider === 'DEEPL' && deeplTranslationService && deeplTranslationService.isReady()) {
          translatedText = await deeplTranslationService.translate(data.text, layer.language, data.detectedLanguage)
        } else {
          console.warn(`[Main] Translation service ${translationProvider} not ready for layer ${layer.id}`)
        }

        if (translatedText !== null && translatedText.trim().length > 0) {
          sendTranscript(win, windowId, { ...data, text: translatedText, layerId: layer.id })
        } else {
          // Translation failed or came back empty — fall back to the original text
          sendTranscript(win, windowId, { ...data, layerId: layer.id })
        }
      } catch (error) {
        console.error(`[${translationProvider}] Translation failed for layer ${layer.id}:`, error)
        sendTranscript(win, windowId, { ...data, layerId: layer.id })
      }
    }))
  }
}

// Broadcast interim (live) transcripts — only to layers in 'live' mode
function broadcastLiveCaption(data: any) {
  for (const windowId of broadcastTargetIds()) {
    const win = projectionWindows.get(windowId)
    if (win && win.isDestroyed()) continue

    const layers = resolveLayersForTarget(windowId)
    for (const layer of layers) {
      if (layer.language === 'live') {
        sendTranscript(win, windowId, { ...data, layerId: layer.id })
      }
    }
  }
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    icon: path.join(process.env.VITE_PUBLIC, 'tray-icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
    },
  })

  // Test active push message to Renderer-process.
  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow?.webContents.send('main-process-message', (new Date).toLocaleString())
  })

  if (VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(VITE_DEV_SERVER_URL)
  } else {
    mainWindow.loadFile(path.join(RENDERER_DIST, 'index.html'))
  }
}

// Overlay windows: frameless, transparent, always-on-top, click-through subtitle bar
const overlayWindowIds = new Set<string>()

function createProjectionWindow(id: string, title: string = 'Projection', overlay: boolean = false, displayId?: number) {
  const windowTitle = `${title} - DilMesh`
  const common = {
    title: windowTitle, // Set initial title
    transparent: true, // Transparent support
    hasShadow: false,
    icon: path.join(process.env.VITE_PUBLIC, 'tray-icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      // Subtitle windows are rarely focused (the overlay never is); throttled, they stop
      // producing frames and new captions' fade/scroll animations stall for seconds
      backgroundThrottling: false,
    }
  }

  let win: BrowserWindow
  if (overlay) {
    // Dock along the bottom of the target display's work area
    const display = screen.getAllDisplays().find(d => d.id === displayId)
      || screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const area = display.workArea
    const width = Math.round(area.width * 0.8)
    const height = 240
    win = new BrowserWindow({
      ...common,
      x: area.x + Math.round((area.width - width) / 2),
      y: area.y + area.height - height - 40,
      width,
      height,
      frame: false,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: false,
      resizable: false,
    })
    win.setAlwaysOnTop(true, 'screen-saver')
    win.setVisibleOnAllWorkspaces(true)
    win.setIgnoreMouseEvents(true)
    overlayWindowIds.add(id)
  } else {
    win = new BrowserWindow({
      ...common,
      width: 800,
      height: 200,
      // frame: false, // Frameless for subtitles
      titleBarStyle: 'hidden', // Hide title bar but keep traffic lights
      trafficLightPosition: { x: 10, y: 10 },
    })
  }

  projectionWindows.set(id, win)

  const query = `title=${encodeURIComponent(title)}${overlay ? '&overlay=1' : ''}`
  const url = VITE_DEV_SERVER_URL
    ? `${VITE_DEV_SERVER_URL}#/projection/${id}?${query}`
    : `file://${path.join(RENDERER_DIST, 'index.html')}#/projection/${id}?${query}`

  win.loadURL(url)

  win.webContents.on('context-menu', () => {
    Menu.buildFromTemplate([
      {
        label: 'Close Window',
        click: () => win.close()
      }
    ]).popup({ window: win })
  })

  win.on('closed', () => {
    // A replaced window's late 'closed' must not drop its successor's entries
    const current = projectionWindows.get(id)
    if (current && current !== win) return
    projectionWindows.delete(id)
    overlayWindowIds.delete(id)
    windowStyles.delete(id)
    obsServer?.notifyWindowClosed(id)
  })
}

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
    mainWindow = null
  }
})

app.on('before-quit', () => {
  obsServer?.stop()
})

function createTray() {
  const iconPath = path.join(process.env.VITE_PUBLIC, 'tray-icon.png')
  const icon = nativeImage.createFromPath(iconPath)
  // Resize if needed, standard tray icons are small (16x16 or 22x22)
  tray = new Tray(icon.resize({ width: 22, height: 22 }))

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show Dashboard',
      click: () => {
        if (mainWindow) {
          mainWindow.show()
          mainWindow.focus()
        } else {
          createMainWindow()
        }
      }
    },
    { type: 'separator' },
    {
      label: 'Quit DilMesh',
      click: () => {
        app.quit()
      }
    }
  ])

  tray.setToolTip('DilMesh')
  tray.setContextMenu(contextMenu)

  tray.on('click', () => {
    if (mainWindow) {
      if (mainWindow.isVisible()) {
        mainWindow.hide()
      } else {
        mainWindow.show()
        mainWindow.focus()
      }
    }
  })
}

app.setName('DilMesh')

// Draw DilMesh's windows on the CPU: with Whisper/NLLB running CUDA on the same GPU, GPU
// drawing queued behind that work and froze the subtitle overlay for 1–2 s at a time.
// The UI is light enough for software rendering; Whisper/NLLB keep using CUDA.
// DILMESH_GPU_RENDER=1 restores GPU drawing.
if (!process.env.DILMESH_GPU_RENDER) {
  app.disableHardwareAcceleration()
}

// Keep unfocused/covered subtitle windows rendering at full rate (see backgroundThrottling)
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-background-timer-throttling')

app.on('activate', () => {
  // On OS X it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  if (BrowserWindow.getAllWindows().length === 0) {
    createMainWindow()
  }
})

app.whenReady().then(() => {
  if (process.platform === 'darwin') {
    app.dock.setIcon(path.join(process.env.VITE_PUBLIC, 'tray-icon.png'))
  }

  setupStoreHandlers()
  ensureBackgroundsDir()

  // Restore disabled-preset state from the persisted project so unused presets stay off
  try {
    const presets: any[] = (store.get('project-state') as any[]) || []
    for (const p of presets) {
      if (p && p.enabled === false) disabledPresets.add(p.id)
    }
  } catch { /* ignore */ }

  createTray()
  createMainWindow()

  // ── OBS Browser Source server (HTTP + WebSocket) ──────────────────────────
  let obsPort = 3456
  try {
    const obsSettings: any = store.get('obs')
    if (obsSettings && typeof obsSettings.port === 'number' && obsSettings.port > 0) {
      obsPort = obsSettings.port
    }
  } catch { /* default */ }

  obsServer = new ObsServer({
    port: obsPort,
    backgroundsDir,
    // Provide current config for a freshly-connected OBS client
    getConfig: (windowId: string) => {
      let cps = 17
      let queueMaxDepth = 0
      try {
        const s: any = store.get('transcription')
        if (typeof s?.subtitleCPS === 'number') cps = s.subtitleCPS
        if (typeof s?.subtitleQueueMaxDepth === 'number') queueMaxDepth = s.subtitleQueueMaxDepth
      } catch { /* defaults */ }

      // OBS can be used without opening the Electron projection window, so these
      // helpers fall back to the persisted preset when nothing is in memory.
      return {
        style: resolveStyleForTarget(windowId),
        layers: resolveLayersForTarget(windowId),
        cps,
        queueMaxDepth
      }
    }
  })
  obsServer.start().then((actualPort) => {
    console.log(`[Main] OBS server listening on http://localhost:${actualPort}`)
  }).catch((e) => {
    console.error('[Main] Failed to start OBS server:', e)
  })

  // Initialize centralized transcription services (only once)
  if (!localWhisperService) {
    localWhisperService = new LocalWhisperService()
    // Whisper's live re-transcriptions and NLLB share the GPU — let translations go first
    localWhisperService.shouldYield = () => (nllbTranslationService?.pendingCount() ?? 0) > 0

    // Setup broadcast listeners for LocalWhisper
    localWhisperService.on('transcript', (result) => {
      handleTranscriptResult(result, 'LOCAL')
      // Early phrase from a long utterance: show it now (revised with the full sentence later)
      if (result.phrase && activeSTTProvider === 'LOCAL') flushPhrase('LOCAL')
    })

    // Speaker stopped: send the unfinished tail now instead of waiting out the idle timer
    localWhisperService.on('silence', () => {
      if (activeSTTProvider === 'LOCAL') flushSentenceRemainder('LOCAL')
    })

    // Utterance mode: a pause ends an utterance — show what's pending as a phrase now;
    // the sentence is revised whole once it finishes (or after the idle timeout)
    localWhisperService.on('utterance-end', () => {
      if (activeSTTProvider === 'LOCAL') flushPhrase('LOCAL')
    })

    localWhisperService.on('error', (error) => {
      console.error('[Main] LocalWhisper error:', error)
    })
  }

  // ── Active STT provider ──────────────────────────────────────────────────
  // Only ONE provider receives audio at a time. User selects in Settings.
  let activeSTTProvider: string = 'GCP'
  try {
    const settings: any = store.get('transcription')
    activeSTTProvider = settings?.sttProvider || 'GCP'
  } catch { /* default to GCP */ }

  ipcMain.handle('set-active-stt-provider', async (_, provider: string) => {
    console.log(`[Main] Switching STT provider: ${activeSTTProvider} → ${provider}`)
    activeSTTProvider = provider
    resetSentenceBuffer()
    return true
  })

  // ── Shared sentence-assembly pipeline ─────────────────────────────────────
  // Providers that emit incremental finalized text (GCP / Sherpa / Riva / Whisper)
  // feed into a buffer here: their finals are accumulated, split into complete
  // sentences by the configured punctuation, and flushed as N-sentence blocks
  // (subtitleMaxSentences) — so continuous speech never piles up 4-5+ lines.
  // Deepgram is excluded: it already assembles N-sentence blocks in-service using
  // its own native endpointing (best quality), so its finals pass straight through.
  let sentenceSeq = 0

  // Sentence-boundary regex (one-or-more of the configured punctuation chars)
  // A boundary is punctuation followed by whitespace or the end of the text, so "3.5",
  // "Node.js" and "1,000" stay intact
  function buildSentenceSplitRegex(chars: string[]): RegExp {
    if (!chars || chars.length === 0) return /[.!?…]+(?=\s|$)/g
    const escaped = chars.map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('')
    return new RegExp(`[${escaped}]+(?=\\s|$)`, 'g')
  }

  let splitChars: string[] = ['.', '!', '?', '…']
  try {
    const s: any = store.get('transcription')
    if (Array.isArray(s?.sentenceSplitChars) && s.sentenceSplitChars.length > 0) {
      splitChars = s.sentenceSplitChars
    }
  } catch { /* defaults */ }
  let sentenceSplitRe = buildSentenceSplitRegex(splitChars)

  // Diagnostics: main-process stalls and overlay frame rate
  let lagCheckAt = Date.now()
  setInterval(() => {
    const lag = Date.now() - lagCheckAt - 100
    if (lag > 200) console.log(`[Diag] main process stalled ${lag} ms`)
    lagCheckAt = Date.now()
  }, 100)
  ipcMain.on('overlay-fps', (_, { fps, maxGap }: { fps: number, maxGap: number }) => {
    if (fps < 30 || maxGap > 200) console.log(`[Diag] overlay rendering ${fps} fps, worst frame gap ${maxGap} ms`)
  })

  // Overlay reports when a caption actually reaches the screen (end-to-end latency)
  ipcMain.on('caption-shown', (event, { seq, revision, text }: { seq: number, revision: boolean, text: string }) => {
    console.log(`[Overlay] shown ${revision ? 'revision' : 'caption'} [seq=${seq}]: "${String(text).substring(0, 40)}"`)

    // Debug: DILMESH_DEBUG_CAPTURE=<dir> saves what the overlay actually rendered at
    // several moments after each caption, to compare against the log timestamps
    const captureDir = process.env.DILMESH_DEBUG_CAPTURE
    if (captureDir) {
      fs.mkdirSync(captureDir, { recursive: true })
      for (const afterMs of [0, 250, 500, 1000, 2000, 4000]) {
        setTimeout(async () => {
          if (event.sender.isDestroyed()) return
          const image = await event.sender.capturePage()
          const at = new Date().toISOString().slice(11, 23).replace(/:/g, '-')
          fs.writeFileSync(path.join(captureDir, `${at}_seq${seq}_+${afterMs}ms.png`), image.toPNG())
        }, afterMs)
      }
    }
  })

  // Settings → Save: apply VAD sensitivity / min silence / pre-speech padding live
  ipcMain.handle('vad-apply-settings', async () => {
    const config = vadConfigFromSettings(store.get('transcription'))
    await sileroVad?.updateConfig(config)
    console.log(`[VAD] Settings applied: threshold ${config.positiveSpeechThreshold}, pre-speech pad ${config.preSpeechPadFrames} frames, min silence ${config.redemptionFrames} frames`)
  })

  ipcMain.on('update-sentence-split-chars', (_, chars: string[]) => {
    splitChars = chars
    sentenceSplitRe = buildSentenceSplitRegex(chars)
    console.log(`[Main] Sentence split chars updated: ${chars.join(' ')}`)
  })

  // Split text into complete sentences + a trailing incomplete remainder
  function splitIntoSentences(text: string): { sentences: string[]; remainder: string } {
    const sentences: string[] = []
    let start = 0
    sentenceSplitRe.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = sentenceSplitRe.exec(text)) !== null) {
      const end = m.index + m[0].length
      const s = text.slice(start, end).trim()
      if (s) sentences.push(s)
      start = end
    }
    const remainder = text.slice(start).trim()
    return { sentences, remainder }
  }

  // Phrase-level flushing: break a long unfinished sentence at a natural boundary so
  // translation starts before the full stop (setting: subtitleClauseChunks, default on)
  const CLAUSE_MIN_WORDS = 6    // never send a phrase shorter than this
  const CLAUSE_MAX_WORDS = 16   // past this, break at the last boundary we can find
  const CLAUSE_CONJUNCTIONS = new Set([
    'and', 'but', 'so', 'because', 'which', 'while', 'then', 'or', 'although', 'when', 'where', 'if', 'since', 'unless',
  ])

  function clauseChunksEnabled(): boolean {
    try {
      const s: any = store.get('transcription')
      if (typeof s?.subtitleClauseChunks === 'boolean') return s.subtitleClauseChunks
    } catch { /* default */ }
    return true
  }

  // Returns [phrase, rest] split at the latest boundary that leaves a phrase of at least
  // CLAUSE_MIN_WORDS, or null if the text should keep waiting for more words.
  function splitAtClause(text: string): [string, string] | null {
    const words = text.split(/\s+/).filter(Boolean)
    if (words.length < CLAUSE_MIN_WORDS + 2) return null // leave room so the rest isn't a stub
    let cut = -1 // phrase = words[0..cut)
    for (let i = CLAUSE_MIN_WORDS; i < words.length - 1; i++) {
      if (/[,;:]$/.test(words[i - 1])) cut = i                        // after "...word,"
      else if (CLAUSE_CONJUNCTIONS.has(words[i].toLowerCase())) cut = i // before "and ..."
    }
    if (cut === -1) {
      if (words.length < CLAUSE_MAX_WORDS) return null
      cut = words.length - 2 // run-on with no boundary: send all but the trailing words
    }
    return [words.slice(0, cut).join(' '), words.slice(cut).join(' ')]
  }

  function getMaxSentences(): number {
    try {
      const s: any = store.get('transcription')
      if (typeof s?.subtitleMaxSentences === 'number') return s.subtitleMaxSentences
    } catch { /* default */ }
    return 1
  }

  // Live provisional translation: the words being spoken right now (not yet settled into a
  // phrase) are translated on every interim so the overlay shows Arabic ~1 s after speech
  // starts. One in flight at a time; newer text replaces any queued update.
  let provisionalBusy = false
  let provisionalNext: { text: string, lang: string, provider: string } | null = null

  function translateProvisional(text: string, lang: string, provider: string) {
    if (provisionalBusy) { provisionalNext = { text, lang, provider }; return }
    provisionalBusy = true
    void broadcastToProjectionWindows('transcript-update', {
      provider, text, isFinal: false, isSentence: true, isProvisional: true,
      detectedLanguage: lang, afterSeq: sentenceSeq,
    }).finally(() => {
      provisionalBusy = false
      const next = provisionalNext
      provisionalNext = null
      if (next) translateProvisional(next.text, next.lang, next.provider)
    })
  }

  function emitSentence(text: string, lang: string, provider: string): number {
    const seq = ++sentenceSeq
    console.log(`[Main] Sentence flush [seq=${seq}] (${provider}/${lang}): "${text.substring(0, 60)}"`)
    void broadcastToProjectionWindows('transcript-update', {
      provider, text, isFinal: true, isSentence: true, detectedLanguage: lang, seq
    })
    return seq
  }

  // Phrases already sent for the sentence in progress (Translate by phrase). Once the
  // sentence ends, it's re-sent whole as a revision so translation layers can swap the
  // phrase-by-phrase translations for one coherent sentence.
  let phraseParts: { text: string, seq: number, at: number }[] = []
  // Overlays only apply a revision within ~1.5 s of its first phrase appearing; past this
  // age it would be discarded, and translating it only delays the sentence's last caption
  const REVISION_MAX_AGE_MS = 1200

  function closeSentence(lang: string, provider: string, tail?: { text: string, seq: number }) {
    const parts = tail ? [...phraseParts, { ...tail, at: Date.now() }] : phraseParts
    phraseParts = []
    if (parts.length < 2) return
    if (Date.now() - parts[0].at > REVISION_MAX_AGE_MS) return
    const text = parts.map(p => p.text).join(' ')
    const seq = ++sentenceSeq
    console.log(`[Main] Sentence revision [seq=${seq}] replaces ${parts.map(p => p.seq).join(',')}: "${text.substring(0, 60)}"`)
    void broadcastToProjectionWindows('transcript-update', {
      provider, text, isFinal: true, isSentence: true, detectedLanguage: lang, seq,
      isRevision: true, replacesSeqs: parts.map(p => p.seq),
    })
  }

  // Unified buffer for non-Deepgram providers
  let finalBuffer = ''
  let finalBufferLang = ''
  let sentenceIdleTimer: ReturnType<typeof setTimeout> | null = null
  const SENTENCE_IDLE_FLUSH_MS = 1200   // flush the tail if no new final arrives (a pause)
  // Local Whisper commits a window every ~2 s mid-sentence, so wait past its cadence
  // before treating an unpunctuated tail as finished (punctuated sentences still flush at once)
  const LOCAL_WHISPER_IDLE_FLUSH_MS = 3000

  function flushSentenceRemainder(provider: string) {
    if (sentenceIdleTimer) { clearTimeout(sentenceIdleTimer); sentenceIdleTimer = null }
    const rem = finalBuffer.trim()
    const tail = rem ? { text: rem, seq: emitSentence(rem, finalBufferLang, provider) } : undefined
    closeSentence(finalBufferLang, provider, tail)
    finalBuffer = ''
  }

  // Send the unfinished sentence so far as a phrase (kept for the sentence revision) and
  // close the sentence only if nothing follows within the idle timeout
  function flushPhrase(provider: string) {
    const rem = finalBuffer.trim()
    finalBuffer = ''
    if (rem) phraseParts.push({ text: rem, seq: emitSentence(rem, finalBufferLang, provider), at: Date.now() })
    if (sentenceIdleTimer) clearTimeout(sentenceIdleTimer)
    sentenceIdleTimer = null
    // Already talking again (next utterance began before this one's text arrived) —
    // the next utterance end re-arms the timer
    if (provider === 'LOCAL' && localWhisperService?.isSpeechActive()) return
    if (phraseParts.length > 0) {
      const idleMs = provider === 'LOCAL' ? LOCAL_WHISPER_IDLE_FLUSH_MS : SENTENCE_IDLE_FLUSH_MS
      sentenceIdleTimer = setTimeout(() => flushSentenceRemainder(provider), idleMs)
    }
  }

  function feedFinalText(text: string, lang: string, provider: string) {
    finalBufferLang = lang
    finalBuffer = finalBuffer ? `${finalBuffer} ${text}` : text

    const maxSentences = Math.max(1, getMaxSentences())
    const { sentences, remainder } = splitIntoSentences(finalBuffer)

    // Flush every complete sentence immediately (grouped up to maxSentences) — never
    // wait for more; a finished sentence reaches the screen right away.
    while (sentences.length > 0) {
      const block = sentences.splice(0, maxSentences).join(' ')
      const seq = emitSentence(block, lang, provider)
      // The first block finishes any phrase-split sentence (no-op otherwise)
      closeSentence(lang, provider, { text: block, seq })
    }

    finalBuffer = remainder

    // Long unfinished sentence → send its completed phrases now
    if (clauseChunksEnabled()) {
      let split: [string, string] | null
      while ((split = splitAtClause(finalBuffer))) {
        phraseParts.push({ text: split[0], seq: emitSentence(split[0], lang, provider), at: Date.now() })
        finalBuffer = split[1]
      }
    }

    if (sentenceIdleTimer) clearTimeout(sentenceIdleTimer)
    if (finalBuffer.trim()) {
      const idleMs = provider === 'LOCAL' ? LOCAL_WHISPER_IDLE_FLUSH_MS : SENTENCE_IDLE_FLUSH_MS
      sentenceIdleTimer = setTimeout(() => flushSentenceRemainder(provider), idleMs)
    }
  }

  function resetSentenceBuffer() {
    if (sentenceIdleTimer) { clearTimeout(sentenceIdleTimer); sentenceIdleTimer = null }
    finalBuffer = ''
    finalBufferLang = ''
    phraseParts = []
  }

  function handleTranscriptResult(result: any, provider: string) {
    const lang = result.detectedLanguage || result.language || ''

    // Interim → live captions only (no sentence assembly from non-final text)
    if (!result.isFinal) {
      broadcastLiveCaption({ ...result, provider, isSentence: false })
      if (result.pendingText) translateProvisional(result.pendingText, lang, provider)
      return
    }

    const text = (result.text || '').trim()
    if (!text) return

    if (provider === 'DEEPGRAM') {
      // Deepgram already emits N-sentence blocks assembled in-service — pass through
      const seq = ++sentenceSeq
      console.log(`[Main] Deepgram block [seq=${seq}]: "${text.substring(0, 60)}"`)
      void broadcastToProjectionWindows('transcript-update', {
        ...result, provider, text, isSentence: true, seq
      })
      return
    }

    // All other providers: accumulate finals and flush N-sentence blocks
    feedFinalText(text, lang, provider)
  }

  // ── Initialize Silero VAD ─────────────────────────────────────────────────
  if (!sileroVad) {
    sileroVad = new SileroVadService()
    try {
      sileroVad.initialize(vadConfigFromSettings(store.get('transcription')))
    } catch (error) {
      console.log('[Main] VAD initialization deferred, will passthrough audio')
    }

    // ── Single audio router: VAD → active provider ──────────────────────────
    // This is the ONLY audio-for-stt listener. It routes to whichever provider
    // is currently selected, avoiding the duplicate-to-all-providers bug.
    sileroVad.on('audio-for-stt', (audioChunk: Buffer) => {
      switch (activeSTTProvider) {
        case 'GCP':
          if (gcpSpeechService) gcpSpeechService.writeAudio(audioChunk)
          break
        case 'SHERPA_ONNX':
          if (sherpaOnnxService) sherpaOnnxService.writeAudio(audioChunk)
          break
        case 'RIVA':
          if (rivaSpeechService) rivaSpeechService.writeAudio(audioChunk)
          break
        case 'DEEPGRAM':
          if (deepgramSpeechService) deepgramSpeechService.writeAudio(audioChunk)
          break
        case 'LOCAL':
          // Utterance mode buffers speech for whisper-server (no-op in whisper-stream mode)
          localWhisperService?.writeAudio(audioChunk)
          break
      }
    })

    // Sherpa never sees trailing silence (VAD drops it) — end the utterance on VAD speech end
    sileroVad.on('speech-end', (audio?: Float32Array) => {
      if (activeSTTProvider === 'SHERPA_ONNX') sherpaOnnxService?.flushUtterance()
      if (activeSTTProvider === 'LOCAL') localWhisperService?.onSpeechEnd(audio)
    })
    sileroVad.on('speech-start', () => {
      if (activeSTTProvider === 'LOCAL') {
        localWhisperService?.onSpeechStart()
        // The idle timeout means "the speaker paused"; it mustn't expire mid-utterance
        // (that would close the sentence and skip its revision). Re-armed at utterance end.
        if (sentenceIdleTimer) { clearTimeout(sentenceIdleTimer); sentenceIdleTimer = null }
      }
    })

    // Local Whisper captures the mic itself; the renderer mirrors it here for VAD only
    let lastChunkAt = 0
    ipcMain.on('vad-audio-chunk', (_, audioData: ArrayBuffer) => {
      // Diagnostics: chunks are 4096 samples (256 ms) — a long gap means the capturing
      // window (Dashboard) is being throttled and the VAD is running behind real time
      const now = Date.now()
      if (lastChunkAt && now - lastChunkAt > 600) console.log(`[Diag] mic audio gap ${now - lastChunkAt} ms`)
      lastChunkAt = now
      sileroVad?.processAudio(Buffer.from(audioData))
    })
  }

  // ── Initialize GCP STT ────────────────────────────────────────────────────
  if (!gcpSpeechService) {
    gcpSpeechService = new GcpSpeechService()

    // Wire VAD as audio preprocessor for GCP
    if (sileroVad) {
      gcpSpeechService.audioPreprocessor = (chunk: Buffer) => {
        sileroVad!.processAudio(chunk)
      }
    }

    gcpSpeechService.on('transcript', (result) => {
      handleTranscriptResult(result, 'GCP')
    })
  }

  if (!gcpTranslationService) {
    gcpTranslationService = new GcpTranslationService()
    try {
      const settings: any = store.get('transcription')
      if (settings?.gcpKeyJson) {
        gcpTranslationService.initialize(settings.gcpKeyJson)
      }
    } catch (error) {
      console.log('No translation credentials found, translation will be disabled')
    }
  }

  if (!deeplTranslationService) {
    deeplTranslationService = new DeepLTranslationService()
    try {
      const settings: any = store.get('transcription')
      if (settings?.deeplApiKey) {
        deeplTranslationService.initialize(settings.deeplApiKey, settings.deeplApiUrl)
      }
    } catch {
      console.log('No DeepL key found, DeepL translation disabled')
    }
  }

  // ── Initialize Sherpa-ONNX STT ──────────────────────────────────────────
  if (!sherpaOnnxService) {
    sherpaOnnxService = new SherpaOnnxSpeechService()

    if (sileroVad) {
      sherpaOnnxService.audioPreprocessor = (chunk: Buffer) => {
        sileroVad!.processAudio(chunk)
      }
    }

    sherpaOnnxService.on('transcript', (result: any) => {
      handleTranscriptResult(result, 'SHERPA_ONNX')
    })

    sherpaOnnxService.on('error', (error) => {
      console.error('[Main] Sherpa-ONNX error:', error)
    })
  }

  // ── Initialize Riva STT + NMT ───────────────────────────────────────────
  if (!rivaSpeechService) {
    rivaSpeechService = new RivaSpeechService()

    if (sileroVad) {
      rivaSpeechService.audioPreprocessor = (chunk: Buffer) => {
        sileroVad!.processAudio(chunk)
      }
    }

    rivaSpeechService.on('transcript', (result: any) => {
      handleTranscriptResult(result, 'RIVA')
    })

    rivaSpeechService.on('error', (error) => {
      console.error('[Main] Riva error:', error)
    })
  }

  // ── Initialize Deepgram STT ─────────────────────────────────────────────
  if (!deepgramSpeechService) {
    deepgramSpeechService = new DeepgramSpeechService()

    if (sileroVad) {
      deepgramSpeechService.audioPreprocessor = (chunk: Buffer) => {
        sileroVad!.processAudio(chunk)
      }
    }

    deepgramSpeechService.on('transcript', (result: any) => {
      handleTranscriptResult(result, 'DEEPGRAM')
    })

    deepgramSpeechService.on('error', (error) => {
      console.error('[Main] Deepgram error:', error)
    })
  }

  // ── Initialize NLLB Translation ──────────────────────────────────────────
  if (!nllbTranslationService) {
    nllbTranslationService = new NllbTranslationService()

    // Initialize NLLB on demand via IPC
    ipcMain.handle('initialize-nllb', async (_, allowDownload: boolean = true) => {
      return nllbTranslationService?.initialize(allowDownload)
    })

    ipcMain.handle('nllb-translate', async (_, text: string, targetLang: string, sourceLang?: string) => {
      if (!nllbTranslationService?.isReady()) {
        throw new Error('NLLB model not loaded')
      }
      return nllbTranslationService.translate(text, targetLang, sourceLang)
    })
  }

  ipcMain.handle('create-projection-window', (_, args: any) => {
    // Handle both old (string ID) and new (object) formats for backward compatibility
    const id = typeof args === 'string' ? args : args.id
    const title = typeof args === 'object' ? args.title : undefined
    const overlay = typeof args === 'object' && !!args.overlay
    const displayId = typeof args === 'object' ? args.displayId : undefined

    if (projectionWindows.has(id)) {
      const existing = projectionWindows.get(id)
      if (existing && !existing.isDestroyed()) {
        if (overlayWindowIds.has(id) === overlay) {
          if (title) existing.setTitle(`${title} - DilMesh`)
          existing.show()
          if (!overlay) existing.focus()
          return
        }
        // Window mode changed (overlay ↔ windowed) — recreate it
        existing.close()
      }
    }
    createProjectionWindow(id, title, overlay, displayId)
  })

  ipcMain.handle('get-active-windows', () => {
    return Array.from(projectionWindows.keys())
  })

  ipcMain.handle('close-projection-window', (_, id) => {
    const win = projectionWindows.get(id)
    if (win) {
      win.close()
      projectionWindows.delete(id)
    }
  })

  ipcMain.handle('update-projection-settings', (_, { id, ...settings }: { id: string, [key: string]: any }) => {
    const win = projectionWindows.get(id)
    if (win && !win.isDestroyed()) {
      if (settings.title) {
        win.setTitle(`${settings.title} - DilMesh`)
      }
      win.webContents.send('settings-updated', settings)
    }
    // Keep style/layers cached for OBS overlay config, and push to OBS clients
    if (settings.style) windowStyles.set(id, settings.style)
    if (settings.languages) windowLanguageLayers.set(id, settings.languages)
    obsServer?.broadcastConfig(id, {
      style: windowStyles.get(id),
      layers: windowLanguageLayers.get(id) || [],
      title: settings.title
    })
  })

  ipcMain.handle('bring-to-front', (_, { id }) => {
    const win = projectionWindows.get(id)
    if (win && !win.isDestroyed()) {
      win.show()
      win.focus()
      win.moveTop()
    }
  })

  // ── Background image handlers ─────────────────────────────────────────────
  ipcMain.handle('select-background-image', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Select Background Image',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] }]
    })
    if (result.canceled || result.filePaths.length === 0) return null

    ensureBackgroundsDir()
    const srcPath = result.filePaths[0]
    const ext = path.extname(srcPath).toLowerCase() || '.png'
    const filename = `${crypto.randomUUID()}${ext}`
    const destPath = path.join(backgroundsDir, filename)
    try {
      await fs.promises.copyFile(srcPath, destPath)
      return filename
    } catch (e) {
      console.error('[Main] Failed to copy background image:', e)
      return null
    }
  })

  // Return an HTTP URL (served by the OBS server) for a stored background filename.
  // Using http rather than file:// so it loads in the Dashboard preview and the
  // projection window regardless of their origin / webSecurity (dev vs packaged).
  ipcMain.handle('get-background-image-path', (_, filename: string) => {
    if (!filename) return null
    const full = path.join(backgroundsDir, filename)
    if (!fs.existsSync(full)) return null
    const port = obsServer?.getPort() ?? 3456
    return `http://localhost:${port}/backgrounds/${encodeURIComponent(filename)}`
  })

  // Push a preset's current style/layers to connected OBS clients, even when no
  // Electron projection window is open (Dashboard calls this on every edit).
  ipcMain.handle('push-obs-config', (_, { id, style, languages }: { id: string, style?: any, languages?: any[] }) => {
    obsServer?.broadcastConfig(id, { style, layers: languages || [] })
  })

  // Enable/disable a preset. Disabled presets are excluded from all broadcasting and
  // translation so they don't consume STT/translation credits while unused.
  ipcMain.handle('set-preset-enabled', (_, { id, enabled }: { id: string, enabled: boolean }) => {
    if (enabled) disabledPresets.delete(id)
    else disabledPresets.add(id)
    console.log(`[Main] Preset ${id} ${enabled ? 'enabled' : 'disabled'}`)
  })

  // ── Preset export / import ────────────────────────────────────────────────
  ipcMain.handle('export-presets', async (_, presets: any) => {
    const result = await dialog.showSaveDialog({
      title: 'Export Presets',
      defaultPath: 'dilmesh-presets.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (result.canceled || !result.filePath) return { ok: false }
    try {
      await fs.promises.writeFile(result.filePath, JSON.stringify(presets, null, 2), 'utf-8')
      return { ok: true, path: result.filePath }
    } catch (e: any) {
      return { ok: false, error: e?.message || 'Write failed' }
    }
  })

  ipcMain.handle('import-presets', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Import Presets',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (result.canceled || result.filePaths.length === 0) return { ok: false }
    try {
      const raw = await fs.promises.readFile(result.filePaths[0], 'utf-8')
      const data = JSON.parse(raw)
      const presets = Array.isArray(data) ? data : (data?.presets || [])
      return { ok: true, presets }
    } catch (e: any) {
      return { ok: false, error: e?.message || 'Invalid JSON file' }
    }
  })

  // ── OBS overlay URL ───────────────────────────────────────────────────────
  ipcMain.handle('get-obs-url', (_, { presetId }: { presetId: string }) => {
    const port = obsServer?.getPort() ?? 3456
    return `http://localhost:${port}/obs/${presetId}`
  })

  // Get the active OBS server port (for Settings display)
  ipcMain.handle('get-obs-port', () => obsServer?.getPort() ?? 3456)

  // Change the OBS server port (persists to store + restarts server)
  ipcMain.handle('set-obs-port', async (_, port: number) => {
    if (!port || port < 1 || port > 65535) return { ok: false, error: 'Invalid port' }
    try {
      store.set('obs', { ...(store.get('obs') as any || {}), port })
    } catch { /* ignore */ }
    if (obsServer) {
      const actual = await obsServer.restart(port)
      return { ok: true, port: actual }
    }
    return { ok: false, error: 'Server not running' }
  })

  ipcMain.handle('get-displays', () => {
    return screen.getAllDisplays().map(d => ({
      id: d.id,
      label: d.label,
      bounds: d.bounds
    }))
  })

  ipcMain.handle('move-to-display', (_, { windowId, displayId }) => {
    const win = projectionWindows.get(windowId)
    const display = screen.getAllDisplays().find(d => d.id === displayId)

    if (win && display) {
      const { x, y, width, height } = display.bounds
      win.setBounds({ x, y, width, height })
      win.setSimpleFullScreen(true) // or win.setFullScreen(true)
    }
  })


  ipcMain.handle('show-context-menu', (_, { id }) => {
    const win = projectionWindows.get(id)
    if (!win) return

    import('electron').then(({ Menu }) => {
      const contextMenu = Menu.buildFromTemplate([
        {
          label: 'Close Window',
          click: () => {
            win.close()
            projectionWindows.delete(id)
            windowLanguageLayers.delete(id) // Clean up language layers
          }
        }
      ])
      contextMenu.popup({ window: win })
    })
  })

  // Handler to set window language layers (multi-language)
  ipcMain.handle('set-window-languages', (_, { windowId, languages }) => {
    windowLanguageLayers.set(windowId, languages)
    console.log(`Window ${windowId} languages set: ${languages.map((l: LanguageLayer) => l.language).join(', ')}`)
    // Notify the window itself so Projection.vue can update its layers
    const win = projectionWindows.get(windowId)
    if (win && !win.isDestroyed()) {
      win.webContents.send('languages-updated', { languages })
    }
    // Push to OBS overlay clients
    obsServer?.broadcastConfig(windowId, {
      style: windowStyles.get(windowId),
      layers: languages
    })
  })

  // Handler to get window language layers
  ipcMain.handle('get-window-languages', (_, { windowId }) => {
    return windowLanguageLayers.get(windowId) || []
  })

  // Legacy handler for backward compatibility
  ipcMain.handle('set-window-language', (_, { windowId, language }) => {
    // Convert single language to a single-layer array
    const layer: LanguageLayer = {
      id: 'legacy-' + windowId,
      language: language,
      positionX: 50,
      positionY: 50,
      fontSize: 48,
      fontFamily: 'Arial',
      textColor: '#FFFFFF',
      maxLines: 4,
      maxWidth: 0
    }
    windowLanguageLayers.set(windowId, [layer])
    console.log(`Window ${windowId} language set (legacy): ${language}`)
    const win = projectionWindows.get(windowId)
    if (win && !win.isDestroyed()) {
      win.webContents.send('languages-updated', { languages: [layer] })
    }
  })

  // Legacy handler
  ipcMain.handle('get-window-language', (_, { windowId }) => {
    const layers = windowLanguageLayers.get(windowId) || []
    return layers.length > 0 ? layers[0].language : 'live'
  })

  // Handler to update GCP credentials dynamically
  ipcMain.handle('update-gcp-credentials', (_, keyJson) => {
    if (gcpTranslationService) {
      console.log('Updating GCP credentials for Translation Service...')
      return gcpTranslationService.initialize(keyJson)
    }
    return false
  })

  // Handler to update DeepL API key dynamically
  ipcMain.handle('update-deepl-key', (_, { apiKey, apiUrl }: { apiKey: string, apiUrl?: string }) => {
    if (!deeplTranslationService) deeplTranslationService = new DeepLTranslationService()
    console.log('Updating DeepL API key for Translation Service...')
    return deeplTranslationService.initialize(apiKey, apiUrl)
  })



  new ModelService() // Initialize handlers

  ipcMain.handle('start-local-transcription', async (_, { deviceId, deviceLabel, language, model }) => {
    const id = parseInt(deviceId, 10) || 0
    const settings = store.get('transcription')
    if (localWhisperService) {
      localWhisperService.setVadGate(!!sileroVad?.isActive())
      localWhisperService.start(id, language || 'auto', model || 'small', settings, deviceLabel)
    }
  })

  ipcMain.handle('stop-local-transcription', async () => {
    if (localWhisperService) {
      localWhisperService.stop()
    }
  })

})

