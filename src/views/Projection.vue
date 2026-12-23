<template>
  <div class="fixed inset-0 w-screen h-screen -z-10 transition-colors duration-300 draggable-region"
       :style="{ backgroundColor: isOverlay ? 'transparent' : sharedStyle.backgroundColor }">
  </div>
  <!-- Optional background image layer (over the chroma color) -->
  <div v-if="backgroundImageUrl && !isOverlay"
       class="fixed inset-0 w-screen h-screen -z-10 transition-opacity duration-300 draggable-region"
       :style="{
         backgroundImage: `url('${backgroundImageUrl}')`,
         backgroundSize: 'cover',
         backgroundPosition: 'center',
         backgroundRepeat: 'no-repeat',
         opacity: backgroundOpacity
       }">
  </div>
  <!-- Render one positioned div per language layer (overlay: stacked along the bottom) -->
  <div :class="isOverlay ? 'overlay-stack' : 'contents'">
  <div 
    v-for="layer in layers" 
    v-show="!isOverlay || layerTexts[layer.id] || layerProvisional[layer.id]"
    :key="layer.id"
    :class="isOverlay ? 'overlay-layer' : 'fixed transition-all duration-300 draggable-region'" 
    :style="isOverlay ? overlayLayerStyle(layer) : layerPositionStyle(layer)"
  >
    <div class="text-center transition-all duration-300" :style="layerTextStyle(layer)"
         :ref="el => setCaptionEl(layer.id, el as HTMLElement | null)">
      <!-- Roll-up (teleprompter): the box shows the bottom rows; the wrapper slides up as
           text arrives. Keyed lines/segments, so only newly added words fade in. -->
      <div v-if="layerRoll[layer.id]?.length || layerProvisional[layer.id]" class="roll-scroll">
        <div v-for="(line, li) in layerRoll[layer.id] || []" :key="line.key" :data-roll-key="line.key">
          <template v-for="seg in line.segments" :key="seg.id">
            <span v-for="(word, i) in seg.words" :key="i" class="roll-word"
                  :style="{ animationDelay: `${i * seg.stepMs}ms` }">{{ word + ' ' }}</span>
          </template>
          <!-- Live provisional translation of what's being said right now (dimmed; replaced
               by the settled translation) — continues the current paragraph -->
          <span v-if="li === layerRoll[layer.id].length - 1 && layerProvisional[layer.id] && !provisionalOnNewLine(layer.id)"
                class="roll-provisional">{{ layerProvisional[layer.id] }}</span>
        </div>
        <div v-if="layerProvisional[layer.id] && provisionalOnNewLine(layer.id)" data-roll-key="provisional">
          <span class="roll-provisional">{{ layerProvisional[layer.id] }}</span>
        </div>
      </div>
      <template v-else>{{ layerTexts[layer.id] || '' }}</template>
    </div>
  </div>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, onMounted, onUnmounted, nextTick } from 'vue'
import { useRoute } from 'vue-router'

import { CSSProperties } from 'vue'

interface WindowStyle {
  backgroundColor: string
  textShadow: boolean
  justifyContent: string
  backgroundImage?: string     // filename stored under userData/backgrounds/
  backgroundOpacity?: number   // 0.0 - 1.0
}

interface LanguageLayer {
  id: string
  language: string
  positionX: number
  positionY: number
  fontSize: number
  fontFamily: string
  textColor: string
  maxLines: number
  maxWidth: number   // px, 0 = unlimited (100vw)
}

const route = useRoute()

// Desktop overlay mode: transparent background, text on a translucent pill
const isOverlay = route.query.overlay === '1'

// Shared style (background, shadow, alignment)
const sharedStyle = ref<WindowStyle>({
  backgroundColor: '#00FF00',
  textShadow: true,
  justifyContent: 'center'
})

// Resolved file:// URL for the optional background image
const backgroundImageUrl = ref<string | null>(null)
const backgroundOpacity = computed(() =>
  typeof sharedStyle.value.backgroundOpacity === 'number' ? sharedStyle.value.backgroundOpacity : 1
)

async function resolveBackgroundImage() {
  const file = sharedStyle.value.backgroundImage
  if (file) {
    try {
      backgroundImageUrl.value = await window.ipcRenderer.invoke('get-background-image-path', file)
    } catch {
      backgroundImageUrl.value = null
    }
  } else {
    backgroundImageUrl.value = null
  }
}

// Language layers with their individual settings
const layers = ref<LanguageLayer[]>([])

// Reactive text content per layer (layerId → text)
const layerTexts = reactive<Record<string, string>>({})

// Roll-up rendering: lines of word segments (each phrase = one segment)
interface RollSegment { id: number, seq: number, words: string[], stepMs: number, at: number }
interface RollLine { key: number, text: string, since: number, segments: RollSegment[] }
const layerRoll = reactive<Record<string, RollLine[]>>({})
// Dimmed live translation of the not-yet-settled words (roll-up only)
const layerProvisional = reactive<Record<string, string>>({})

// Teleprompter flow: phrases join the current paragraph (wrapping to the full width);
// a new paragraph starts after a sentence ends or once one grows long, so trimming old
// paragraphs above the view never re-wraps the visible text
const ROLL_PARAGRAPH_CHARS = 240
const SENTENCE_END = /[.!?؟…。]["'»”)]*$/

function provisionalOnNewLine(layerId: string): boolean {
  const lines = layerRoll[layerId]
  const last = lines?.[lines.length - 1]
  return !last || SENTENCE_END.test(last.text) || last.text.length >= ROLL_PARAGRAPH_CHARS
}
let rollIdSeq = 0

// ── Teleprompter scrolling (FLIP) ──────────────────────────────────────────
// Before an update, note where the current last line sits on screen; after the DOM
// updates, shift the text back by however far that line moved and animate it to rest.
// Lines removed above the visible rows don't move that anchor, so they leave silently.
// Scrolling is a short glide — the newest text must be on screen almost at once (a slow,
// reading-paced scroll held new captions below the view for seconds). Speed scales with
// distance: about one row per SCROLL_ROW_MS, within SCROLL_MIN_MS..SCROLL_MAX_MS.
const SCROLL_ROW_MS = 350
const SCROLL_MIN_MS = 250
const SCROLL_MAX_MS = 600
const captionEls: Record<string, HTMLElement> = {}
function setCaptionEl(layerId: string, el: HTMLElement | null) {
  if (el) captionEls[layerId] = el
  else delete captionEls[layerId]
}

function captureScrollAnchor(layerId: string): { key: string, top: number } | null {
  const lines = captionEls[layerId]?.querySelectorAll<HTMLElement>('[data-roll-key]')
  const last = lines?.[lines.length - 1]
  return last ? { key: last.dataset.rollKey!, top: last.getBoundingClientRect().top } : null
}

function scrollFromAnchor(layerId: string, anchor: { key: string, top: number } | null) {
  if (!anchor) return
  void nextTick(() => {
    const box = captionEls[layerId]
    const scroller = box?.querySelector<HTMLElement>('.roll-scroll')
    const line = box?.querySelector<HTMLElement>(`[data-roll-key="${anchor.key}"]`)
    if (!scroller || !line) return // anchor line replaced (revision) — no reference point
    const delta = anchor.top - line.getBoundingClientRect().top
    if (Math.abs(delta) < 1) return
    const rowPx = parseFloat(getComputedStyle(box!).lineHeight) || 50
    const ms = Math.min(SCROLL_MAX_MS, Math.max(SCROLL_MIN_MS, (Math.abs(delta) / rowPx) * SCROLL_ROW_MS))
    scroller.style.transition = 'none'
    scroller.style.transform = `translateY(${delta}px)`
    void scroller.offsetHeight // commit the start position before animating
    scroller.style.transition = `transform ${Math.round(ms)}ms ease-out`
    scroller.style.transform = 'translateY(0)'
  })
}
// Words of a new phrase fade in one after another (≤ ROLL_REVEAL_MS for the whole phrase)
const ROLL_WORD_STEP_MS = 20
const ROLL_REVEAL_MS = 200

defineProps<{ id: string }>()

const layerPositionStyle = (layer: LanguageLayer): CSSProperties => ({
  left: `${layer.positionX}%`,
  top: `${layer.positionY}%`,
  transform: 'translate(-50%, -50%)',
  width: layer.maxWidth > 0 ? `${layer.maxWidth}px` : '100vw',
  maxWidth: layer.maxWidth > 0 ? `${layer.maxWidth}px` : '100vw',
  padding: layer.maxWidth > 0 ? '0 8px' : '0 2vw',
  boxSizing: 'border-box',
  zIndex: 1000
})

// Overlay bar: layers stack bottom-up instead of being centered on positionY, so a caption
// grows upward and is capped to the rows that fit — the oldest row drops off cleanly
// instead of being sliced at the window's top edge
// The layer box is the translucent pill; the caption inside clips at exact row boundaries
const overlayLayerStyle = (layer: LanguageLayer): CSSProperties => ({
  width: layer.maxWidth > 0 ? `${layer.maxWidth}px` : '100%',
  maxWidth: '100%',
  boxSizing: 'border-box',
  padding: '0.25em 0.6em',
  borderRadius: '0.4em',
  backgroundColor: 'rgba(0,0,0,0.6)',
  fontSize: `${layer.fontSize}px`, // em units above follow the caption size
})

function overlayMaxLines(layer: LanguageLayer): number {
  const lineHeight = layer.fontSize * 1.2
  const pillPadding = layer.fontSize * 0.5             // 0.25em top + bottom
  const perLayer = (window.innerHeight - 16) / Math.max(1, layers.value.length) - 6
  const fit = Math.max(1, Math.floor((perLayer - pillPadding) / lineHeight))
  return layer.maxLines > 0 ? Math.min(layer.maxLines, fit) : fit
}

// Right-to-left scripts (Arabic, Hebrew, Persian, Urdu, …) — base code before any region
const RTL_LANGS = new Set(['ar', 'he', 'fa', 'ur', 'ps', 'yi', 'ckb', 'sd', 'ug', 'dv'])
const isRtl = (language: string) => RTL_LANGS.has(language.split('-')[0].toLowerCase())

// @ts-ignore
const layerTextStyle = (layer: LanguageLayer): CSSProperties => ({
  color: layer.textColor,
  // RTL layers read right-to-left; 'plaintext' re-resolves each line on its own, so a
  // line that falls back to untranslated English still renders left-to-right
  direction: isRtl(layer.language) ? 'rtl' : 'ltr',
  unicodeBidi: 'plaintext',
  fontSize: `${layer.fontSize}px`,
  fontFamily: layer.fontFamily,
  textShadow: sharedStyle.value.textShadow ? '2px 2px 4px rgba(0,0,0,0.8)' : 'none',
  lineHeight: '1.2',
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'flex-end',
  maxHeight: isOverlay
    ? `${layer.fontSize * 1.2 * overlayMaxLines(layer)}px`
    : layer.maxLines > 0 ? `${layer.fontSize * 1.2 * layer.maxLines}px` : 'unset',
  overflow: 'hidden',
  overflowWrap: 'break-word',
  wordBreak: 'break-word',
  whiteSpace: 'pre-wrap',
  // Overlay: fill the full-width pill — a fit-content box would re-center (and shift the
  // text) as it grows
  ...(isOverlay ? { width: '100%' } : {})
} as CSSProperties)


onMounted(async () => {
  // Diagnostics: report this window's real frame rate every 5 s (main logs it when poor),
  // plus long main-thread tasks — tells page-side stalls from compositor/GPU-side ones
  {
    let frames = 0, maxGap = 0, last = performance.now(), windowStart = last
    let longTasks: number[] = []
    try {
      new PerformanceObserver(list => {
        for (const e of list.getEntries()) longTasks.push(Math.round(e.duration))
      }).observe({ type: 'longtask', buffered: false })
    } catch { /* unsupported */ }
    const tick = (t: number) => {
      frames++
      maxGap = Math.max(maxGap, t - last)
      last = t
      if (t - windowStart >= 5000) {
        const tasks = longTasks.length ? ` | page long tasks: ${longTasks.join(', ')} ms` : ' | no long page tasks'
        window.ipcRenderer.send('overlay-fps', { fps: `${Math.round(frames * 1000 / (t - windowStart))}${tasks}`, maxGap: Math.round(maxGap) })
        frames = 0; maxGap = 0; windowStart = t; longTasks = []
      }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }
  if (isOverlay) {
    // The global stylesheet paints :root dark — clear it so the desktop shows through
    document.documentElement.style.background = 'transparent'
    document.body.style.background = 'transparent'
  }

  if (route.query.title) {
    document.title = `${route.query.title} - DilMesh`
  }

  // ── CPS Queue Player — per-layer queues ──────────────────────────────────
  let cps = 17
  const MIN_DISPLAY_MS = 1500
  // No upper display cap: a block is bounded to N sentences, and CPS controls reading
  // speed — capping would make multi-sentence blocks vanish before they're read.
  const INACTIVITY_CLEAR_MS = 10_000
  // After a sentence's CPS hold ends with an empty queue, keep it this long then blank
  const POST_QUEUE_CLEAR_MS = 1000
  // Roll-up mode keeps the last lines up through normal speaking pauses
  const ROLLUP_CLEAR_MS = 6000
  const ROLL_KEEP_LINES = 8     // lines kept in the page; the caption box shows the bottom rows
  const REVISION_WINDOW_MS = 1500 // a sentence revision may replace phrases only this soon after they appeared
  const ROLL_MIN_MS = 2500      // shortest time the caption stays up after the last update

  let queueMaxDepth = 0
  // Roll-up (TV-caption style): translation layers keep the previous line above the new one
  let rollUp = true
  try {
    const s = await window.ipcRenderer.invoke('get-settings', 'transcription')
    if (s && typeof s.subtitleQueueMaxDepth === 'number') {
      queueMaxDepth = s.subtitleQueueMaxDepth
    }
    if (s && typeof s.subtitleCPS === 'number') {
      cps = s.subtitleCPS
    }
    if (s && typeof s.subtitleRollUp === 'boolean') {
      rollUp = s.subtitleRollUp
    }
  } catch { /* settings not available yet, fall back to defaults */ }

  // Per-layer queue state
  interface LayerQueueState {
    sentenceQueue: { text: string, seq: number }[]
    displayTimer: ReturnType<typeof setTimeout> | null
    inactivityTimer: ReturnType<typeof setTimeout> | null
    isDisplaying: boolean
    isTranslationMode: boolean
    rollLines: RollLine[]   // roll-up: visible lines, oldest first
    pruneTimer: ReturnType<typeof setTimeout> | null
    revisedSeqs: Set<number>   // phrase seqs already superseded by a sentence revision
    lastCommittedSeq: number   // newest settled caption shown — older provisionals are stale
    provisionalTimer: ReturnType<typeof setTimeout> | null
  }

  const layerQueues = new Map<string, LayerQueueState>()

  function getOrCreateQueue(layerId: string, isTranslation: boolean): LayerQueueState {
    if (!layerQueues.has(layerId)) {
      layerQueues.set(layerId, {
        sentenceQueue: [],
        displayTimer: null,
        inactivityTimer: null,
        isDisplaying: false,
        isTranslationMode: isTranslation,
        rollLines: [],
        pruneTimer: null,
        revisedSeqs: new Set(),
        lastCommittedSeq: 0,
        provisionalTimer: null
      })
    }
    return layerQueues.get(layerId)!
  }

  // Initialize queues from current layers
  function initLayerQueues() {
    for (const layer of layers.value) {
      const isTranslation = layer.language !== 'live'
      getOrCreateQueue(layer.id, isTranslation)
      if (!isTranslation) {
        layerTexts[layer.id] = 'Waiting for subtitles...'
      } else {
        layerTexts[layer.id] = ''
      }
    }
  }

  // Query this window's language layers on mount
  try {
    const windowId = route.params.id as string
    if (windowId) {
      const windowLayers = await window.ipcRenderer.invoke('get-window-languages', { windowId })
      if (Array.isArray(windowLayers) && windowLayers.length > 0) {
        layers.value = windowLayers
        initLayerQueues()
        console.log(`[Projection] Initialized with ${windowLayers.length} language layers`)
      }
    }
  } catch { /* fallback */ }

  function calcHoldMs(text: string): number {
    return Math.max((text.length / cps) * 1000, MIN_DISPLAY_MS)
  }

  function resetInactivityTimer(layerId: string) {
    const q = layerQueues.get(layerId)
    if (!q) return
    if (q.inactivityTimer) clearTimeout(q.inactivityTimer)
    q.inactivityTimer = setTimeout(() => {
      layerTexts[layerId] = ''
      q.isDisplaying = false
    }, INACTIVITY_CLEAR_MS)
  }

  function showNextFromQueue(layerId: string) {
    const q = layerQueues.get(layerId)
    if (!q) return
    if (q.sentenceQueue.length === 0) {
      // CPS hold finished and nothing is queued: hold the current text briefly,
      // then blank it. A new sentence arriving within this window cancels the clear
      // (the transcript handler clears inactivityTimer before enqueuing).
      q.isDisplaying = false
      if (q.inactivityTimer) clearTimeout(q.inactivityTimer)
      q.inactivityTimer = setTimeout(() => { layerTexts[layerId] = '' }, POST_QUEUE_CLEAR_MS)
      return
    }
    const entry = q.sentenceQueue.shift()!
    layerTexts[layerId] = entry.text
    const holdMs = calcHoldMs(entry.text)
    console.log(`[Projection] Layer ${layerId} showing [seq=${entry.seq}] for ${holdMs}ms: "${entry.text.substring(0, 40)}..."`)
    q.displayTimer = setTimeout(() => showNextFromQueue(layerId), holdMs)
  }

  // ── Roll-up captions ──────────────────────────────────────────────────────
  function lineReadMs(text: string): number {
    return Math.max((text.length / cps) * 1000, ROLL_MIN_MS)
  }

  function rollIn(layerId: string, q: LayerQueueState, text: string, seq: number) {
    const now = Date.now()
    // Settled translation arrives: it supersedes the provisional one for these words
    q.lastCommittedSeq = Math.max(q.lastCommittedSeq, seq)
    layerProvisional[layerId] = ''
    if (q.provisionalTimer) { clearTimeout(q.provisionalTimer); q.provisionalTimer = null }
    const words = text.split(/\s+/).filter(Boolean)
    const segment: RollSegment = {
      id: ++rollIdSeq,
      seq,
      words,
      stepMs: Math.min(ROLL_WORD_STEP_MS, ROLL_REVEAL_MS / Math.max(1, words.length)),
      at: now,
    }
    const last = q.rollLines[q.rollLines.length - 1]
    if (last && !SENTENCE_END.test(last.text) && last.text.length < ROLL_PARAGRAPH_CHARS) {
      // Continue the paragraph — text flows on in place instead of starting a new line
      last.text = `${last.text} ${text}`
      last.since = now
      last.segments.push(segment)
    } else {
      q.rollLines.push({ key: ++rollIdSeq, text, since: now, segments: [segment] })
    }
    pruneRollLines(layerId, q)
  }

  // Swap a sentence's phrase-by-phrase translations for its whole-sentence translation,
  // at the position of its first phrase. Phrases that haven't arrived yet are dropped later.
  // Returns false when skipped (the viewer has likely started reading the phrases)
  function applyRevision(layerId: string, q: LayerQueueState, text: string, seq: number, replaces: number[]): boolean {
    const replaced = new Set(replaces)
    // Never rewrite text the viewer has likely started reading — keep the phrases instead
    const now = Date.now()
    const onScreen = q.rollLines.flatMap(l => l.segments).filter(seg => replaced.has(seg.seq))
    if (onScreen.some(seg => now - seg.at > REVISION_WINDOW_MS)) return false
    for (const s of replaces) q.revisedSeqs.add(s)
    if (q.revisedSeqs.size > 500) q.revisedSeqs = new Set(replaces) // bound memory

    const revised: RollSegment = { id: ++rollIdSeq, seq, words: text.split(/\s+/).filter(Boolean), stepMs: 0, at: now }
    let placed = false
    for (const line of q.rollLines) {
      const kept: RollSegment[] = []
      for (const seg of line.segments) {
        if (!replaced.has(seg.seq)) kept.push(seg)
        else if (!placed) { kept.push(revised); placed = true; line.since = Date.now() }
      }
      line.segments = kept
      line.text = kept.map(s => s.words.join(' ')).join(' ')
    }
    q.rollLines = q.rollLines.filter(l => l.segments.length > 0)

    if (!placed) rollIn(layerId, q, text, seq) // none of its phrases on screen yet
    else pruneRollLines(layerId, q)
    return true
  }

  // Keep the most recent lines (older ones have scrolled out of view above the caption
  // box) and clear the caption after a pause.
  function pruneRollLines(layerId: string, q: LayerQueueState) {
    if (q.pruneTimer) { clearTimeout(q.pruneTimer); q.pruneTimer = null }
    while (q.rollLines.length > ROLL_KEEP_LINES) q.rollLines.shift()

    const newest = q.rollLines[q.rollLines.length - 1]
    layerRoll[layerId] = q.rollLines.map(l => ({ ...l, segments: [...l.segments] }))
    if (!newest) {
      layerTexts[layerId] = ''
      return
    }
    // Plain-text mirror (drives the overlay pill's visibility)
    layerTexts[layerId] = q.rollLines.map(l => l.text).join('\n')

    const clearAt = newest.since + Math.max(lineReadMs(newest.text), ROLLUP_CLEAR_MS)
    q.pruneTimer = setTimeout(() => {
      q.pruneTimer = null
      q.rollLines = [] // pause → clear the caption
      pruneRollLines(layerId, q)
    }, Math.max(0, clearAt - Date.now()))
  }

  function insertOrdered(queue: { text: string, seq: number }[], text: string, seq: number) {
    const entry = { text, seq }
    if (queue.length === 0 || seq > queue[queue.length - 1].seq) {
      queue.push(entry)
    } else {
      let lo = 0, hi = queue.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (queue[mid].seq < seq) lo = mid + 1
        else hi = mid
      }
      queue.splice(lo, 0, entry)
    }
  }

  // Listen for transcript updates with layerId targeting
  window.ipcRenderer.on('transcript-update', (_event, result: any) => {
    const targetLayerId = result.layerId

    if (targetLayerId) {
      // Targeted to a specific layer
      const q = layerQueues.get(targetLayerId)
      if (!q) return

      if (!q.isTranslationMode) {
        // Live (source) layer: queue finalized sentences with CPS pacing — Deepgram
        // has no interim, so finals are all we get. Show interim as a live preview
        // only while the queue isn't actively pacing something.
        if (result.isSentence) {
          if (q.inactivityTimer) { clearTimeout(q.inactivityTimer); q.inactivityTimer = null }
          if (queueMaxDepth > 0 && q.sentenceQueue.length >= queueMaxDepth) {
            q.sentenceQueue.shift()
          }
          insertOrdered(q.sentenceQueue, result.text, result.seq ?? Date.now())
          if (!q.isDisplaying) {
            q.isDisplaying = true
            showNextFromQueue(targetLayerId)
          }
        } else if (!q.isDisplaying) {
          layerTexts[targetLayerId] = result.text
          resetInactivityTimer(targetLayerId)
        }
        return
      }

      // Translation mode for this layer
      if (!result.isSentence) return

      if (q.inactivityTimer) { clearTimeout(q.inactivityTimer); q.inactivityTimer = null }

      if (rollUp) {
        // Roll-up shows each translation the moment it arrives; lines stay readable via
        // the per-line minimum display time instead of the CPS queue
        const anchor = captureScrollAnchor(targetLayerId)
        if (result.isProvisional) {
          // Stale if a settled caption newer than its source already arrived
          if ((result.afterSeq ?? 0) < q.lastCommittedSeq) return
          layerProvisional[targetLayerId] = result.text
          if (q.pruneTimer) { clearTimeout(q.pruneTimer); q.pruneTimer = null } // still talking
          if (q.provisionalTimer) clearTimeout(q.provisionalTimer)
          q.provisionalTimer = setTimeout(() => {
            q.provisionalTimer = null
            layerProvisional[targetLayerId] = ''
            pruneRollLines(targetLayerId, q)
          }, ROLLUP_CLEAR_MS)
          scrollFromAnchor(targetLayerId, anchor)
          return
        }
        let shown = false
        if (result.isRevision) {
          shown = applyRevision(targetLayerId, q, result.text, result.seq, result.replacesSeqs || [])
        } else if (!q.revisedSeqs.has(result.seq)) {
          rollIn(targetLayerId, q, result.text, result.seq)
          shown = true
        }
        scrollFromAnchor(targetLayerId, anchor)
        // Report what reached the screen, for the latency timeline in the main log
        if (shown) {
          void nextTick(() => requestAnimationFrame(() => {
            window.ipcRenderer.send('caption-shown', { seq: result.seq, revision: !!result.isRevision, text: result.text })
          }))
        }
        return
      }
      if (result.isRevision) return // only roll-up captions can swap text in place

      if (queueMaxDepth > 0 && q.sentenceQueue.length >= queueMaxDepth) {
        q.sentenceQueue.shift()
      }

      insertOrdered(q.sentenceQueue, result.text, result.seq ?? Date.now())

      if (!q.isDisplaying) {
        q.isDisplaying = true
        showNextFromQueue(targetLayerId)
      }
    } else {
      // Legacy: no layerId — send to all layers based on their mode
      for (const [layerId, q] of layerQueues.entries()) {
        if (!q.isTranslationMode) {
          if (!result.isSentence) {
            layerTexts[layerId] = result.text
            resetInactivityTimer(layerId)
          }
        }
      }
    }
  })

  // Listen for language layers update from main process
  window.ipcRenderer.on('languages-updated', (_event, { languages }: { languages: LanguageLayer[] }) => {
    // Clear old queues
    for (const [, q] of layerQueues) {
      if (q.displayTimer) clearTimeout(q.displayTimer)
      if (q.inactivityTimer) clearTimeout(q.inactivityTimer)
      if (q.pruneTimer) clearTimeout(q.pruneTimer)
    }
    layerQueues.clear()

    // Clear old texts
    for (const key of Object.keys(layerTexts)) {
      delete layerTexts[key]
    }
    for (const key of Object.keys(layerRoll)) {
      delete layerRoll[key]
    }

    layers.value = languages
    initLayerQueues()
  })

  // Listen for style updates
  window.ipcRenderer.on('settings-updated', async (_event, settings: any) => {
    if (settings.style) {
      sharedStyle.value = settings.style
      resolveBackgroundImage()
    }
    if (settings.languages) {
      // Update layers with new settings from dashboard
      layers.value = settings.languages

      // Re-initialize queues for new layers
      const existingQueueIds = new Set(layerQueues.keys())
      for (const layer of layers.value) {
        if (!existingQueueIds.has(layer.id)) {
          const isTranslation = layer.language !== 'live'
          getOrCreateQueue(layer.id, isTranslation)
          layerTexts[layer.id] = isTranslation ? '' : 'Waiting for subtitles...'
        } else {
          // Update mode if language changed
          const q = layerQueues.get(layer.id)!
          const isTranslation = layer.language !== 'live'
          if (q.isTranslationMode !== isTranslation) {
            q.sentenceQueue.length = 0
            if (q.displayTimer) { clearTimeout(q.displayTimer); q.displayTimer = null }
            q.isDisplaying = false
            q.isTranslationMode = isTranslation
            layerTexts[layer.id] = ''
          }
        }
      }

      // Clean up removed layers
      for (const oldId of existingQueueIds) {
        if (!layers.value.find(l => l.id === oldId)) {
          const q = layerQueues.get(oldId)
          if (q) {
            if (q.displayTimer) clearTimeout(q.displayTimer)
            if (q.inactivityTimer) clearTimeout(q.inactivityTimer)
            if (q.pruneTimer) clearTimeout(q.pruneTimer)
          }
          layerQueues.delete(oldId)
          delete layerTexts[oldId]
          delete layerRoll[oldId]
        }
      }
    }
    if (settings.title) {
      document.title = `${settings.title} - DilMesh`
    }
    if (typeof settings.subtitleQueueMaxDepth === 'number') {
      queueMaxDepth = settings.subtitleQueueMaxDepth
    }
    if (typeof settings.subtitleCPS === 'number') {
      cps = settings.subtitleCPS
    }
  })
})

onUnmounted(() => {
  window.ipcRenderer.removeAllListeners('transcript-update')
  window.ipcRenderer.removeAllListeners('settings-updated')
  window.ipcRenderer.removeAllListeners('languages-updated')
})
</script>


<style>
/* Overlay bar: caption layers stacked along the bottom edge, growing upward */
.overlay-stack {
  position: fixed;
  inset: 0;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  align-items: center;
  gap: 6px;
  padding: 0 2vw 10px;
  box-sizing: border-box;
  pointer-events: none;
}
.overlay-layer {
  display: flex;
  justify-content: center;
}

/* Teleprompter wrapper: moved by scrollFromAnchor() as new text pushes the caption up.
   Start-aligned (right for RTL) so words already shown never shift sideways as the
   bottom row fills — centered rows re-center on every new word. */
.roll-scroll {
  will-change: transform;
  text-align: start;
}

/* Live provisional translation: dimmed until the settled translation replaces it */
.roll-provisional {
  opacity: 0.6;
}

/* Roll-up captions: each newly added word fades in (staggered via animation-delay) */
.roll-word {
  animation: roll-word-in 200ms ease-out both;
}
@keyframes roll-word-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

/* Reset default styles for this window to let user control everything */
html, body {
  background: transparent;
  margin: 0;
  padding: 0;
  width: 100vw;
  height: 100vh;
  overflow: hidden;
}
.draggable-region {
  -webkit-app-region: drag;
}
</style>
