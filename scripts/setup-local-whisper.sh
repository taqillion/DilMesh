#!/usr/bin/env bash
# Builds whisper.cpp (whisper-server, plus whisper-stream when SDL2 is available) into
# bin/whisper.cpp and downloads the Whisper model used by DilMesh's "Whisper (Offline)"
# speech-to-text provider.
#
#   macOS (Apple Silicon): Metal GPU acceleration (whisper.cpp default)
#   Linux + NVIDIA:        CUDA when nvcc is installed
#
# Usage: scripts/setup-local-whisper.sh [model]   (default model: large-v3-turbo-q5_0)
set -euo pipefail

cd "$(dirname "$0")/.."

WHISPER_REPO="https://github.com/ggml-org/whisper.cpp.git"
WHISPER_COMMIT="c331e9ca30b539cb5104150cabd654b6d6cd011c" # version DilMesh was tested with
MODEL="${1:-large-v3-turbo-q5_0}"
DIR="bin/whisper.cpp"

if [ ! -d "$DIR/.git" ]; then
    rm -rf "$DIR"
    git clone "$WHISPER_REPO" "$DIR"
fi
git -C "$DIR" fetch --depth 1 origin "$WHISPER_COMMIT"
git -C "$DIR" checkout --quiet "$WHISPER_COMMIT"

CMAKE_ARGS=(-DCMAKE_BUILD_TYPE=Release)
TARGETS=(whisper-server)

# whisper-stream (the fallback used when VAD is off) needs SDL2; utterance mode doesn't
if pkg-config --exists sdl2 2>/dev/null; then
    CMAKE_ARGS+=(-DWHISPER_SDL2=ON)
    TARGETS+=(whisper-stream)
else
    echo "SDL2 not found — building whisper-server only (install SDL2 for the whisper-stream fallback)"
fi

if [ "$(uname -s)" = "Linux" ] && command -v nvcc >/dev/null 2>&1; then
    CMAKE_ARGS+=(-DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=native)
    # CUDA 12.x rejects GCC newer than 13 as its host compiler
    GCC_MAJOR="$(gcc -dumpversion | cut -d. -f1)"
    if [ "$GCC_MAJOR" -gt 13 ] && command -v g++-13 >/dev/null 2>&1; then
        CMAKE_ARGS+=(-DCMAKE_CUDA_HOST_COMPILER="$(command -v g++-13)")
    fi
fi

cmake -S "$DIR" -B "$DIR/build" "${CMAKE_ARGS[@]}"
cmake --build "$DIR/build" --config Release -j --target "${TARGETS[@]}"

if [ ! -f "$DIR/models/ggml-$MODEL.bin" ]; then
    "$DIR/models/download-ggml-model.sh" "$MODEL"
fi

echo
echo "Done. In DilMesh: Settings → Speech-to-Text → Whisper, model \"$MODEL\"."
