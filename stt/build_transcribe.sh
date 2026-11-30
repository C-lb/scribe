#!/usr/bin/env bash
# Builds transcribe.cpp (https://github.com/handy-computer/transcribe.cpp) as a
# shared library with Metal. The PyPI bindings ship no compiled library, so
# Scribe loads this one through TRANSCRIBE_LIBRARY.
#
# Pinned to tag v0.5.2 (newest at build time, 2026-11-29).
# Output: stt/vendor/transcribe.cpp/build/src/libtranscribe.dylib
#   (ggml dylibs sit in build/ggml/src; rpath finds them, do not move either)
set -euo pipefail

PIN=af4ea6d44ebf23ab6b70b6d698b8bb50d2ec3982
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$HERE/vendor/transcribe.cpp"
BUILD="$SRC/build"
LIB="$BUILD/src/libtranscribe.dylib"

command -v cmake >/dev/null || { echo "cmake missing: run 'uv tool install cmake'" >&2; exit 1; }
command -v xcrun >/dev/null || { echo "xcrun missing: run 'xcode-select --install'" >&2; exit 1; }

if [ ! -d "$SRC/.git" ]; then
  mkdir -p "$HERE/vendor"
  git clone https://github.com/handy-computer/transcribe.cpp "$SRC"
fi
git -C "$SRC" fetch --tags --quiet
git -C "$SRC" checkout --quiet "$PIN"

# SHARED=ON builds libtranscribe + ggml as dylibs; METAL=ON the GPU backend.
# Tests and the example CLI are skipped to keep the build short on 8 GB.
cmake -S "$SRC" -B "$BUILD" \
  -DCMAKE_BUILD_TYPE=Release \
  -DTRANSCRIBE_BUILD_SHARED=ON \
  -DTRANSCRIBE_METAL=ON \
  -DTRANSCRIBE_BUILD_TESTS=OFF \
  -DTRANSCRIBE_BUILD_EXAMPLES=OFF
cmake --build "$BUILD" --config Release -j 4

[ -f "$LIB" ] || { echo "build finished but $LIB is missing" >&2; exit 1; }
echo "$LIB"
