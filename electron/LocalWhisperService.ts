import { spawn, execFileSync, ChildProcess } from 'child_process'
import path from 'path'
import { EventEmitter } from 'events'
import fs from 'fs'
import net from 'net'

const SAMPLE_RATE = 16000

export class LocalWhisperService extends EventEmitter {
    private process: ChildProcess | null = null
    private isRunning = false
    private modelPath: string
    private binaryPath: string

    // Silero VAD gate (fed from a parallel capture of the same mic): whisper-stream's
    // sliding window has no VAD and invents words ("Okay.", "I don't know.") from silence
    private vadGate = false
    private speaking = false
    private lastSpeechEndAt = 0
    private endPending = false
    private windowMs = 2000

    // Utterance (server) mode: Silero VAD segments the mic audio and each utterance is
    // transcribed whole by whisper-server (model resident on the GPU) — full context
    // instead of whisper-stream's fixed windows, which cut words and lose meaning
    private mode: 'stream' | 'server' = 'stream'
    private serverBinaryPath: string
    private server: ChildProcess | null = null
    private serverUrl = ''
    private serverReady = false
    private language = 'auto'
    private keepContext = true
    private contextPrompt = ''              // previous utterance text, fed as Whisper's prompt
    private utteranceChunks: Int16Array[] = []
    private utteranceSamples = 0
    private utteranceId = 0                 // bumps on each utterance boundary; stale interims are dropped
    private forcedSplit = false             // a long utterance was already partly finalized
    private interimTimer: ReturnType<typeof setInterval> | null = null
    private interimInFlight = false
    private finalChain: Promise<void> = Promise.resolve() // keeps finals in order
    // Early phrases: during long utterances, words that two consecutive interims agree on
    // are committed at natural breaks, so translation starts before the speaker pauses
    private committed: string[] = []        // normalized words of this utterance already sent
    private prevInterim: string[] = []      // previous interim, normalized (stability check)
    private static readonly PHRASE_MIN_WORDS = 5
    private static readonly PHRASE_MAX_WORDS = 8    // no natural break by now: cut anyway
    private static readonly PHRASE_CONJUNCTIONS = new Set([
        'and', 'but', 'so', 'because', 'which', 'while', 'then', 'or', 'although', 'when',
        'where', 'if', 'since', 'unless', 'before', 'after', 'until',
    ])
    /** Set by main: true while translation is busy — interim passes then skip so the
     *  shared GPU serves the translation first (finals are never skipped) */
    shouldYield: () => boolean = () => false
    private static readonly INTERIM_MS = 700
    private static readonly MIN_INTERIM_SAMPLES = SAMPLE_RATE * 0.6
    private static readonly MIN_FINAL_SAMPLES = SAMPLE_RATE * 0.3
    private static readonly MAX_UTTERANCE_SAMPLES = SAMPLE_RATE * 25 // Whisper's window is 30 s

    constructor() {
        super()
        // TODO: Handle production path
        const rootDir = process.env.APP_ROOT || process.cwd()
        this.binaryPath = path.join(rootDir, 'bin', 'whisper.cpp', 'build', 'bin', 'whisper-stream')
        this.serverBinaryPath = path.join(rootDir, 'bin', 'whisper.cpp', 'build', 'bin', 'whisper-server')
        // Using SMALL model for better accuracy (User request)
        this.modelPath = path.join(rootDir, 'bin', 'whisper.cpp', 'models', 'ggml-small.bin')
    }

    start(deviceId: number, language: string = 'auto', model: string = 'small', settings?: any, deviceLabel: string = '') {
        if (this.isRunning) return

        // Resolve model path dynamically
        const rootDir = process.env.APP_ROOT || process.cwd()
        this.modelPath = path.join(rootDir, 'bin', 'whisper.cpp', 'models', `ggml-${model}.bin`)

        console.log('Starting Local Whisper Service...')
        console.log('Binary:', this.binaryPath)
        console.log('Model:', this.modelPath)
        console.log('Language:', language)

        if (!fs.existsSync(this.modelPath)) {
            this.emit('error', `Model not found at ${this.modelPath}`)
            return
        }

        // Utterance mode needs VAD (it defines the utterances) and the server binary
        if (this.vadGate && fs.existsSync(this.serverBinaryPath)) {
            this.isRunning = true
            void this.startServer(language, settings)
            return
        }
        this.mode = 'stream'

        if (!fs.existsSync(this.binaryPath)) {
            console.error('Binary not found:', this.binaryPath)
            return
        }

        // Use settings or defaults
        const step = settings?.step || 1000
        const length = settings?.length || 5000
        this.windowMs = length
        this.speaking = false
        this.lastSpeechEndAt = 0
        this.endPending = false
        const keep = settings?.keep || 400
        const beamSize = settings?.beamSize || 5
        const vth = settings?.vth || 0.7

        // whisper-stream captures via SDL; route it to the mic selected in DilMesh by
        // making that PulseAudio/PipeWire source its default (env only, system default untouched)
        const pulseSource = LocalWhisperService.findPulseSource(deviceLabel)
        const env = pulseSource
            ? { ...process.env, SDL_AUDIODRIVER: 'pulseaudio', PULSE_SOURCE: pulseSource }
            : process.env
        console.log('Capture:', pulseSource ? `${deviceLabel} (${pulseSource})` : `SDL device ${deviceId}`)

        // Arguments for whisper-stream (Optimized for stability)
        const args = [
            '-m', this.modelPath,
            '-c', pulseSource ? '-1' : deviceId.toString(), // -1 = default device
            '-t', '4',                    // Threads
            '--step', step.toString(),
            '--length', length.toString(),
            '--keep', keep.toString(),
            '--beam-size', beamSize.toString(),
            '--no-fallback',              // Disable temperature fallback (deterministic)
            '-vth', vth.toString(),
            '-l', language                // Language
        ]

        // Prompt each window with the previous text — fewer misheard words (setting, default on)
        if (settings?.whisperKeepContext !== false) args.push('--keep-context')

        this.process = spawn(this.binaryPath, args, { env })
        this.isRunning = true

        // whisper-stream (sliding-window mode) re-prints the current window every step
        // as "\x1b[2K\r<text>" (interim) and ends the line with "\n" every few steps,
        // committing it (final). Track the latest window text until its newline arrives.
        let current = ''
        // Last committed line, kept through short silences: Whisper (esp. with
        // --keep-context) can re-emit it on a noise right after the speaker stops
        let lastFinal = ''
        let lastFinalAt = 0
        const REPEAT_MEMORY_MS = 5000
        this.process.stdout?.on('data', (data) => {
            // Strip ANSI escape codes (Fixes [2K issues)
            // eslint-disable-next-line no-control-regex
            const raw = data.toString().replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')

            const pieces = raw.split('\n')
            pieces.forEach((piece: string, i: number) => {
                const segment = piece.split('\r').pop() ?? ''
                if (segment.trim()) current = segment
                const isFinal = i < pieces.length - 1 // a newline followed this piece

                let text = this.cleanText(current)
                if (text && !this.speechInWindow()) text = '' // window holds no detected speech
                if (isFinal && text) {
                    // Consecutive windows overlap by --keep ms — drop the repeated head
                    const prev = Date.now() - lastFinalAt <= REPEAT_MEMORY_MS ? lastFinal : ''
                    const fresh = LocalWhisperService.dropOverlap(prev, text)
                    lastFinal = text
                    lastFinalAt = Date.now()
                    text = fresh
                }
                if (isFinal && !text) {
                    // A committed window with no new words (blank, noise, or only the
                    // overlap) means the speaker stopped — signal end of utterance
                    this.emit('silence')
                }
                if (text) {
                    if (isFinal) console.log('Whisper final:', text)
                    this.emit('transcript', { text, isFinal, language, provider: 'LOCAL' })
                }
                if (isFinal && text && this.endPending) {
                    // First commit after VAD speech-end carries the utterance's tail — end it now
                    this.endPending = false
                    this.emit('silence')
                }
                if (isFinal) current = ''
            })
        })

        this.process.stderr?.on('data', (data) => {
            console.error('Whisper stderr:', data.toString())
        })

        this.process.on('close', (code) => {
            console.log(`Whisper process exited with code ${code}`)
            this.isRunning = false
            this.process = null
            this.emit('stop')
        })
    }

    // Map a browser audio-input label to its PulseAudio source name (Chromium labels
    // inputs with the source description). Null when pactl is unavailable or no match.
    private static findPulseSource(label: string): string | null {
        if (!label) return null
        try {
            const sources = JSON.parse(execFileSync('pactl', ['-f', 'json', 'list', 'sources'], { encoding: 'utf8' }))
            const match = sources.find((s: any) => s.description === label && !s.name.endsWith('.monitor'))
            return match?.name ?? null
        } catch {
            return null
        }
    }

    setVadGate(enabled: boolean) {
        this.vadGate = enabled
        console.log(`[LocalWhisper] VAD gate ${enabled ? 'on' : 'off (VAD disabled/unavailable)'}`)
    }

    onSpeechStart() {
        this.speaking = true
        this.endPending = false
        if (this.mode === 'server') {
            this.utteranceChunks = []
            this.utteranceSamples = 0
            this.forcedSplit = false
            this.utteranceId++
            this.committed = []
            this.prevInterim = []
        }
    }

    isSpeechActive(): boolean {
        return this.speaking
    }

    /** `audio`: VAD's full utterance (16 kHz float, includes pre-speech padding) */
    onSpeechEnd(audio?: Float32Array) {
        this.speaking = false
        this.lastSpeechEndAt = Date.now()
        this.endPending = true
        if (this.mode === 'server') {
            const pcm = audio && !this.forcedSplit ? LocalWhisperService.floatToInt16(audio) : this.takeUtterance()
            this.utteranceChunks = []
            this.utteranceSamples = 0
            this.utteranceId++ // any interim still in flight is now stale
            this.queueFinal(pcm, true, this.takeCommitted())
        }
    }

    /** Utterance mode: VAD-passed mic audio (16 kHz PCM16) while speech is active */
    writeAudio(chunk: Buffer) {
        if (this.mode !== 'server' || !this.speaking) return
        const samples = new Int16Array(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength))
        this.utteranceChunks.push(samples)
        this.utteranceSamples += samples.length
        if (this.utteranceSamples >= LocalWhisperService.MAX_UTTERANCE_SAMPLES) {
            // Very long run without a pause: finalize what we have and keep listening
            this.forcedSplit = true
            this.utteranceId++
            this.queueFinal(this.takeUtterance(), false, this.takeCommitted())
        }
    }

    private async startServer(language: string, settings?: any) {
        this.mode = 'server'
        this.language = language
        this.keepContext = settings?.whisperKeepContext !== false
        this.contextPrompt = ''
        this.serverReady = false

        const port = await LocalWhisperService.freePort()
        this.serverUrl = `http://127.0.0.1:${port}/inference`
        console.log(`[LocalWhisper] Utterance mode — starting whisper-server on port ${port}`)

        const server = spawn(this.serverBinaryPath, [
            '-m', this.modelPath,
            '-l', language,
            '-t', '4',
            '--host', '127.0.0.1',
            '--port', String(port),
        ])
        this.server = server
        server.stderr?.on('data', (data) => {
            const out = data.toString()
            if (/error|fail/i.test(out)) console.error('[whisper-server]', out.trim())
        })
        server.on('close', (code) => {
            console.log(`[LocalWhisper] whisper-server exited with code ${code}`)
            if (this.server === server) {
                this.server = null
                this.serverReady = false
                this.isRunning = false
                this.stopInterimTimer()
                this.emit('stop')
            }
        })

        this.interimTimer = setInterval(() => void this.interimTick(), LocalWhisperService.INTERIM_MS)

        // Its "listening" banner is block-buffered on a pipe, so poll the HTTP port instead
        const base = `http://127.0.0.1:${port}/`
        for (let i = 0; i < 300 && this.server === server; i++) { // up to ~60 s (model load)
            try {
                const res = await fetch(base)
                if (res.ok || res.status < 500) {
                    this.serverReady = true
                    console.log('[LocalWhisper] whisper-server ready')
                    return
                }
            } catch { /* not listening yet */ }
            await new Promise(r => setTimeout(r, 200))
        }
    }

    // Live text: re-transcribe the utterance so far (skipped while a request is running)
    private async interimTick() {
        if (!this.serverReady || !this.speaking || this.interimInFlight || this.shouldYield()) return
        if (this.utteranceSamples < LocalWhisperService.MIN_INTERIM_SAMPLES) return
        const id = this.utteranceId
        this.interimInFlight = true
        try {
            const text = await this.transcribe(this.concatUtterance())
            if (text && id === this.utteranceId && this.speaking) {
                this.commitStablePhrase(text)
                // Words not yet sent as phrases — main translates them provisionally
                const pendingText = LocalWhisperService.stripCommitted(text, this.committed)
                this.emit('transcript', { text, pendingText, isFinal: false, language: this.language, provider: 'LOCAL' })
            }
        } finally {
            this.interimInFlight = false
        }
    }

    // Send the settled part of a long utterance at its latest natural break (comma or
    // conjunction, ≥ PHRASE_MIN_WORDS) — only words unchanged since the previous interim
    private commitStablePhrase(text: string) {
        const words = text.split(/\s+/).filter(Boolean)
        const norm = words.map(LocalWhisperService.normWord)
        const prev = this.prevInterim
        this.prevInterim = norm

        // Whisper rewrote words we already sent → wait for the final instead
        const start = this.committed.length
        for (let i = 0; i < start; i++) if (norm[i] !== this.committed[i]) return

        let stable = 0
        while (stable < norm.length && stable < prev.length && norm[stable] === prev[stable]) stable++

        let cut = -1
        for (let i = start + LocalWhisperService.PHRASE_MIN_WORDS; i < stable; i++) {
            // After a sentence end or clause punctuation, or before a conjunction
            if (/[.!?…,;:]["'”)]*$/.test(words[i - 1]) || LocalWhisperService.PHRASE_CONJUNCTIONS.has(norm[i])) cut = i
        }
        if (cut === -1 && stable - start >= LocalWhisperService.PHRASE_MAX_WORDS) cut = stable - 2
        if (cut <= start) return

        const phrase = words.slice(start, cut).join(' ')
        this.committed.push(...norm.slice(start, cut))
        console.log('Whisper phrase:', phrase)
        this.emit('transcript', { text: phrase, isFinal: true, phrase: true, language: this.language, provider: 'LOCAL' })
    }

    private takeCommitted(): string[] {
        const committed = this.committed
        this.committed = []
        this.prevInterim = []
        return committed
    }

    // Drop the words already sent as early phrases from the utterance's final text. The final
    // re-transcribes the whole utterance, so locate the committed tail near its expected spot.
    private static stripCommitted(text: string, committed: string[]): string {
        if (committed.length === 0) return text
        const words = text.split(/\s+/).filter(Boolean)
        const norm = words.map(LocalWhisperService.normWord)
        let k = committed.length
        if (norm.slice(0, k).join(' ') !== committed.join(' ')) {
            const tail = committed.slice(-2).join(' ')
            let found = -1
            for (let j = Math.max(2, k - 4); j <= Math.min(norm.length, k + 4); j++) {
                if (norm.slice(j - 2, j).join(' ') === tail) { found = j; break }
            }
            k = found === -1 ? Math.min(k, norm.length) : found
        }
        return words.slice(k).join(' ')
    }

    private static normWord(w: string): string {
        return w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '')
    }

    private queueFinal(pcm: Int16Array, utteranceEnded: boolean, committed: string[] = []) {
        this.finalChain = this.finalChain.then(async () => {
            if (pcm.length >= LocalWhisperService.MIN_FINAL_SAMPLES) {
                const full = await this.transcribe(pcm)
                if (full && this.keepContext) this.contextPrompt = full
                const text = LocalWhisperService.stripCommitted(full, committed)
                if (text) {
                    console.log('Whisper final:', text)
                    this.emit('transcript', { text, isFinal: true, language: this.language, provider: 'LOCAL' })
                }
            }
            if (utteranceEnded) this.emit('utterance-end')
        }).catch(err => console.error('[LocalWhisper] Final transcription failed:', err))
    }

    private async transcribe(pcm: Int16Array): Promise<string> {
        if (!this.serverReady || pcm.length === 0) return ''
        const form = new FormData()
        form.append('file', new Blob([new Uint8Array(LocalWhisperService.toWav(pcm))], { type: 'audio/wav' }), 'utterance.wav')
        form.append('response_format', 'json')
        form.append('temperature', '0.0')
        form.append('no_timestamps', 'true')
        if (this.language && this.language !== 'auto') form.append('language', this.language)
        if (this.contextPrompt) form.append('prompt', this.contextPrompt.slice(-300))
        try {
            const res = await fetch(this.serverUrl, { method: 'POST', body: form })
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            const json: any = await res.json()
            return this.cleanText(String(json?.text ?? '').replace(/\s+/g, ' '))
        } catch (err) {
            console.error('[LocalWhisper] whisper-server request failed:', err)
            return ''
        }
    }

    private concatUtterance(): Int16Array {
        const out = new Int16Array(this.utteranceSamples)
        let offset = 0
        for (const c of this.utteranceChunks) { out.set(c, offset); offset += c.length }
        return out
    }

    private takeUtterance(): Int16Array {
        const pcm = this.concatUtterance()
        this.utteranceChunks = []
        this.utteranceSamples = 0
        return pcm
    }

    private stopInterimTimer() {
        if (this.interimTimer) { clearInterval(this.interimTimer); this.interimTimer = null }
    }

    private static floatToInt16(audio: Float32Array): Int16Array {
        const out = new Int16Array(audio.length)
        for (let i = 0; i < audio.length; i++) {
            const s = Math.max(-1, Math.min(1, audio[i]))
            out[i] = s < 0 ? s * 0x8000 : s * 0x7fff
        }
        return out
    }

    // 16 kHz mono PCM16 WAV
    private static toWav(pcm: Int16Array): Buffer {
        const header = Buffer.alloc(44)
        const dataBytes = pcm.length * 2
        header.write('RIFF', 0)
        header.writeUInt32LE(36 + dataBytes, 4)
        header.write('WAVE', 8)
        header.write('fmt ', 12)
        header.writeUInt32LE(16, 16)          // fmt chunk size
        header.writeUInt16LE(1, 20)           // PCM
        header.writeUInt16LE(1, 22)           // mono
        header.writeUInt32LE(SAMPLE_RATE, 24)
        header.writeUInt32LE(SAMPLE_RATE * 2, 28) // byte rate
        header.writeUInt16LE(2, 32)           // block align
        header.writeUInt16LE(16, 34)          // bits per sample
        header.write('data', 36)
        header.writeUInt32LE(dataBytes, 40)
        return Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, dataBytes)])
    }

    private static freePort(): Promise<number> {
        return new Promise((resolve, reject) => {
            const srv = net.createServer()
            srv.once('error', reject)
            srv.listen(0, '127.0.0.1', () => {
                const { port } = srv.address() as net.AddressInfo
                srv.close(() => resolve(port))
            })
        })
    }

    // Whisper's output trails the audio by up to one window, so text is accepted while
    // speaking and for a window's length (plus processing) after VAD's speech end
    private speechInWindow(): boolean {
        if (!this.vadGate || this.speaking) return true
        return Date.now() - this.lastSpeechEndAt <= this.windowMs + 500
    }

    // Remove the words at the start of `next` that repeat the end of `prev`
    // ("...class is going" + "is going to be AI" → "to be AI"), including a clipped
    // word re-heard from the overlap ("...the workplace." + "place." → "").
    static dropOverlap(prev: string, next: string): string {
        const norm = LocalWhisperService.normWord
        const prevWords = prev.split(/\s+/).filter(Boolean).map(norm)
        const nextWords = next.split(/\s+/).filter(Boolean)
        const nextNorm = nextWords.map(norm)

        for (let k = Math.min(8, prevWords.length, nextWords.length); k >= 1; k--) {
            const tail = prevWords.slice(-k).join(' ')
            if (tail && tail === nextNorm.slice(0, k).join(' ')) return nextWords.slice(k).join(' ')
        }
        const lastPrev = prevWords[prevWords.length - 1] || ''
        if (nextNorm[0] && nextNorm[0].length >= 3 && lastPrev.endsWith(nextNorm[0])) {
            return nextWords.slice(1).join(' ')
        }
        return next
    }

    // Whisper's stock outputs for silence/noise (no VAD in sliding-window mode)
    private static readonly HALLUCINATIONS = new Set([
        'thank you', 'thank you very much', 'thanks for watching', 'thank you for watching', 'you', 'bye',
    ])

    private cleanText(text: string): string {
        const cleaned = text
            // Filter out non-speech patterns (e.g., [BLANK_AUDIO], (keyboard clicking))
            .replace(/\[.*?\]/g, '')
            .replace(/\(.*?\)/g, '')
            .trim()
        const bare = cleaned.toLowerCase().replace(/[.!?,…\s]+$/g, '')
        return LocalWhisperService.HALLUCINATIONS.has(bare) ? '' : cleaned
    }

    stop() {
        if (this.process) {
            this.process.kill()
            this.process = null
            this.isRunning = false
        }
        if (this.server) {
            const server = this.server
            this.server = null
            this.serverReady = false
            server.kill()
        }
        this.stopInterimTimer()
        this.utteranceChunks = []
        this.utteranceSamples = 0
        this.speaking = false
        this.isRunning = false
    }
}
