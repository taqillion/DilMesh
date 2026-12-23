# Offline live subtitles (Whisper + NLLB)

Fully offline speech-to-text and translation: Whisper transcribes each spoken utterance
(segmented by Silero VAD), NLLB translates it, and the desktop overlay shows the result as
teleprompter-style captions with a dimmed live translation while you speak.

| | macOS (Apple Silicon) | Linux + NVIDIA |
|---|---|---|
| Whisper | Metal GPU | CUDA |
| NLLB translation | native, all CPU cores | CUDA (fp16) |

## 1. Prerequisites

**macOS**

```sh
xcode-select --install              # compilers
brew install node pnpm cmake        # Node 20+
brew install sdl2                   # optional: only for the whisper-stream fallback
```

**Linux (Ubuntu) + NVIDIA**

```sh
sudo apt install -y cmake libsdl2-dev nvidia-cuda-toolkit nvidia-cudnn
```

CUDA 12.x needs GCC 13 or older as its host compiler; the setup script picks `g++-13`
automatically when the default GCC is newer.

## 2. Install

```sh
git clone https://github.com/taqillion/DilMesh.git
cd DilMesh
git checkout offline-live-subtitles
pnpm install
scripts/setup-local-whisper.sh      # builds whisper.cpp + downloads the Whisper model (~550 MB)
pnpm dev
```

On macOS, allow microphone access when asked (System Settings → Privacy & Security →
Microphone).

## 3. Configure

Either copy the settings and presets from a configured machine:

| OS | Settings file |
|---|---|
| Linux | `~/.config/dilmesh/config.json` |
| macOS | `~/Library/Application Support/dilmesh/config.json` |

(then re-select the microphone, since device IDs differ per machine) — or set them up in the app:

- **Settings → Speech-to-Text**: provider **Whisper**, model **Large V3 Turbo Q5**,
  Recognition Languages **English**, microphone.
  - Voice Activity Detection: **on**, Min Silence **250 ms**, Pre-speech Padding **320 ms**.
- **Settings → Translation**: provider **NLLB**, download the model (~1 GB on macOS), beam search **1**.
- **Settings → Subtitle Display**: **Roll-up captions** and **Translate by phrase** on.
- **Dashboard → preset**: add the target language layer(s), tick **Desktop overlay**, and open it.

## Troubleshooting

- The log timestamps every line; `[Diag]` lines only appear when something is lagging
  (overlay frame gaps, mic audio gaps, main-process stalls).
- `[NLLB] Native engine unavailable — falling back to WASM` means translation runs on the slow
  single-threaded fallback — check the `[NLLB Worker STDERR]` lines above it.
- DilMesh draws its windows on the CPU so the overlay never waits behind Whisper/NLLB GPU work;
  set `DILMESH_GPU_RENDER=1` to switch back to GPU drawing.
