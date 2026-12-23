# DilMesh — notes for Claude sessions

DilMesh is an Electron + Vue app for live speech-to-text and translated subtitles.
This fork (`taqillion/DilMesh`, branch `offline-live-subtitles`) adds a **fully offline,
low-latency pipeline** used to subtitle a live course: English speech → Arabic captions on a
desktop overlay that a viewer reads while the instructor talks.

Setup for a new machine (macOS Apple Silicon or Linux + NVIDIA): [docs/OFFLINE-SETUP.md](docs/OFFLINE-SETUP.md).

## The user's bar (what "good" means)

- Arabic visible **~1 s after the speaker stops**, and **something visible ~1 s after they start**
  (that's what the dimmed live provisional translation is for).
- Captions must stay **readable**: text already on screen must not jump sideways, rewrite
  itself while being read, or scroll away in bursts.
- The user times it by eye from their last word to **pixels on screen**, not by log lines.

## Pipeline (utterance mode — the one that works)

```
Dashboard renderer: getUserMedia → PCM16 chunks (4096 samples = 256 ms) ──ipc 'vad-audio-chunk'──▶
main: Silero VAD (SileroVadService) ── speech-start / speech-end(audio) ──▶ LocalWhisperService
  • while speaking: every 0.7 s re-transcribe the utterance so far via whisper-server (interim)
      → live English (Live layers)
      → commitStablePhrase(): words unchanged across two interims, cut at a natural break
        (. ! ? , ; : or before and/but/so/because/before…, ≥5 words; or after 8 settled words)
        → emitted as an early phrase
      → pendingText (not-yet-committed words) → main translateProvisional() → dimmed Arabic
  • on speech-end: transcribe VAD's full utterance audio once (prompt = previous sentence),
    strip words already sent as phrases → final
main sentence assembler (feedFinalText / flushPhrase / closeSentence)
  → emitSentence() per phrase/sentence → NLLB (NllbTranslationService → nllbWorker, CUDA fp16)
  → closeSentence(): whole-sentence "revision" of a phrase-split sentence (only if its first
    phrase is < 1.2 s old — the overlay applies revisions only within 1.5 s of display)
  → broadcastToProjectionWindows → overlay (Projection.vue) roll-up teleprompter
```

Measured on the dev box (RTX 2060 SUPER 8 GB, i7-6700K): VAD stop detection ~0.25–0.3 s,
whisper final ~0.3 s, NLLB fp16 0.1–0.3 s (up to ~0.6 s for long sentences), overlay paint ~0.
**≈1 s from last word to pixels.** The old whisper-stream path was 2–4 s and garbled sentences.

## Where things live

| File | What |
|---|---|
| `electron/LocalWhisperService.ts` | Whisper. **Server/utterance mode** (`startServer`, `interimTick`, `commitStablePhrase`, `stripCommitted`, `queueFinal`) used when VAD is on; **stream mode** (whisper-stream parsing, `dropOverlap`, `findPulseSource`) as fallback. `cleanText` filters stock hallucinations. |
| `electron/SileroVadService.ts` | Silero VAD (avr-vad). `limitVadOnnxThreads()`, `speech-end` carries the utterance audio, `updateConfig()` applies settings live. |
| `electron/main.ts` | Wiring, sentence assembler (`feedFinalText`, `flushPhrase`, `closeSentence`, `splitAtClause`, `translateProvisional`), `vadConfigFromSettings`, overlay window creation, diagnostics, `app.disableHardwareAcceleration()`. |
| `electron/NllbTranslationService.ts` + `electron/nllbWorker.ts` | NLLB. Native worker (`child_process.fork` + `ELECTRON_RUN_AS_NODE`) on CUDA fp16 / macOS CPU; WASM utilityProcess fallback. `pendingCount()` lets Whisper interims yield the GPU. |
| `src/views/Projection.vue` | Overlay + projection windows. Roll-up teleprompter (`rollIn`, `applyRevision`, `pruneRollLines`, FLIP `scrollFromAnchor`), provisional text, RTL, overlay layout (`overlayMaxLines`). |
| `src/views/Dashboard.vue` | Starts providers; for Whisper it also runs a mic capture that only feeds VAD (`startPcmAudioCapture('vad-audio-chunk')`). Desktop overlay toggle per preset. |
| `src/views/Settings.vue` | VAD sliders (Min Silence, Pre-speech Padding), roll-up / translate-by-phrase switches, keep-context switch. Save → `vad-apply-settings`. |
| `scripts/setup-local-whisper.sh` | Clones whisper.cpp at a pinned commit into `bin/whisper.cpp` (git-ignored) and builds it (Metal / CUDA). |

## Gotchas (each one cost real time — don't repeat)

### Dev loop / tooling
- **Every save under `electron/` restarts the running app** (vite-plugin-electron) — it killed a
  model download once. Ask before editing `electron/` while the user is mid-test; batch edits.
- **The watcher often misses `electron/` saves** (rapid successive saves; Edit-tool saves that
  replace the file). Verify: grep a *string literal* from your change in the newest
  `dist-electron/main-*.js` (it's minified — local function names are mangled). If missing, the
  user must fully restart `pnpm dev`. `src/` (renderer) changes hot-reload; reopen the overlay.
- `npx vue-tsc --noEmit` rewrites the tracked `tsconfig.node.tsbuildinfo` — `git checkout` it after.
- pnpm ≥ 11 ignores `pnpm.onlyBuiltDependencies` in package.json; build approvals live in
  `pnpm-workspace.yaml` (`allowBuilds`).
- `pkill -f <pattern>` / `pgrep -f` match the shell running the command itself and kill it.
  Use `pgrep -x <name>` or exclude `bash -c`.
- Wayland (GNOME) blocks external screenshots. To see what the overlay really rendered, start with
  `DILMESH_DEBUG_CAPTURE=<dir> pnpm dev` (saves `webContents.capturePage()` snapshots after each caption).
- Electron runs under XWayland here (`xwininfo` works for window geometry; window pixels don't).

### Latency debugging — measure, don't guess
- Main-process log lines are timestamped; the overlay reports `[Overlay] shown …` when a caption is
  painted; `[Diag]` lines appear only on problems (overlay frame gaps + long page tasks, mic audio
  gaps, main-process stalls). Read the timeline: `Speech ended` → `Whisper final` → `Translated in` → `shown`.
- **"Logs say 1 s, user sees 4 s"** was the overlay window not producing frames: Chromium **GPU
  drawing queued behind Whisper/NLLB CUDA work** → 1–2 s freezes, only in DilMesh's own windows
  (standalone Electron test windows never reproduced it, even under the same GPU load). Fix:
  `app.disableHardwareAcceleration()` by default (`DILMESH_GPU_RENDER=1` to undo). Also set
  `backgroundThrottling: false` on subtitle windows and the anti-backgrounding switches.
- Before that, my own UI choices added seconds: a reading-paced teleprompter scroll that parked new
  text below the view, and slow word fades. Keep scroll ≤ 0.6 s and fades ~0.2 s.

### Speech-to-text
- **VAD strips silence**, so any recognizer waiting for *trailing silence* never finalizes
  (Sherpa offline energy check, Sherpa online endpoint rules). Finalize on VAD `speech-end` instead.
- whisper-stream (sliding window) has no VAD in that mode: it hallucinates ("Okay.", "Thank you.",
  Chinese on noise), cuts words at fixed windows ("water towers" → "towers that the"), and repeats
  the `--keep` overlap. Its stdout: `\x1b[2K\r<text>` = interim rewrite, `\n` = commit. It records
  the mic itself via SDL (`-c` is an SDL index; DilMesh's browser deviceId is meaningless to it) —
  route with `SDL_AUDIODRIVER=pulseaudio PULSE_SOURCE=<source>` + `-c -1`.
- whisper-server prints its "listening" banner **block-buffered** on a pipe — poll the HTTP port.
- `--keep-context` / prompt with previous text reduces mishearing but can make Whisper re-emit the
  previous line on noise; dedupe against the last line for ~5 s.
- The Settings "Recognition Languages" list is what users set; the legacy `language` field is still
  "auto" in old configs — Whisper uses the first recognition language.
- VAD pre-speech padding default was 1 frame (32 ms) → first words clipped ("ask" → "and"). Now 320 ms.
  Silero v5 frames are 512 samples = 32 ms; settings are in ms and converted.
- avr-vad creates its ORT session with defaults (thread pool + spin-waiting) → ~55% of a core idle.
  Patched via the shared onnxruntime-node module instance before importing avr-vad.

### Translation (NLLB)
- `onnxruntime-node` **segfaults inside an Electron utilityProcess**; run it in
  `child_process.fork(..., { env: { ELECTRON_RUN_AS_NODE: '1' } })`. The WASM fallback is
  single-threaded and ~2–4 s/sentence.
- On CUDA, **q8 is slow** (int8 ops bounce to CPU — hundreds of Memcpy nodes): fp16 is 3–4× faster.
  CUDA EP needs cuDNN 9 (`libcudnn.so.9`). On macOS use native CPU + q8.
- GPU memory is tight on 8 GB: the NLLB worker holds ~3.3 GB, whisper-server ~0.9 GB.
- NLLB has no auto-detect: never pass `"auto"` as source language (maps to `eng_Latn`).
- Small-model domain errors are expected ("executions" → الإعدامات = death penalties). A course
  glossary was proposed but not built.
- Translating concurrently slows each job; don't send work the overlay will discard (revision age check).

### Sentence assembly
- Split only on punctuation followed by whitespace/end (`3.5`, `Node.js`, `2.0` stay intact).
- The "sentence finished" idle timer must not run while the speaker is talking (it expired
  mid-utterance and dropped revisions) — cleared on VAD speech-start, re-armed only when silent.
- Phrase cuts must include sentence ends, or the first phrase waits for 8+ words.

### Overlay / rendering (Projection.vue)
- Vue's template compiler drops a whitespace-only text node at the end of an element:
  `<span>{{ word }} </span>` loses the space (Arabic words then glue together). Use `{{ word + ' ' }}`.
- Centered text shifts sideways as words are appended; a `fit-content` pill re-centers as it grows.
  Use start-aligned text in a full-width pill.
- Content overflowing a padded box is clipped at the padding edge (a sliver of the previous row
  shows) — put background/padding on the outer element, clip in the inner one at exact row heights.
- Don't rewrite text the viewer is already reading (revisions only within 1.5 s); scroll in short
  glides; flow phrases into one paragraph so lines fill the width; trim only paragraphs above the view.
- RTL: `direction: rtl` + `unicode-bidi: plaintext` per layer language.

## Working with this user
- They test by speaking and timing by eye, and paste the log. Ask for the timestamped log + `[Diag]`
  lines rather than speculating; build instrumentation when the cause isn't proven.
- They prefer the "normal way" (built-in features) over inventing new mechanisms unless asked;
  propose bigger redesigns with a recommendation and let them choose.
- Confirm before outward-facing actions (GitHub, installs needing sudo — they run sudo themselves via `!`).

## Open items
- Mac mini M4 path (Metal Whisper, CPU NLLB, setup script on macOS) is untested.
- Course glossary for technical terms; optional larger NLLB (1.3B).
- OBS page (`electron/ObsServer.ts`) has its own display code: no RTL fix, roll-up, or provisional text.
