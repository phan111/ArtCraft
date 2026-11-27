#!/usr/bin/env bash
# Build FilmCraft's web app from an upstream tag with patches/filmcraft/*.patch applied, and put
# the result into patches/filmcraft/. Needs Rust (rustup), ~10 GB of disk and some time.
#   tools/build-filmcraft-patched.sh 0.20.1
set -euo pipefail
VER="${1:?version, e.g. 0.20.1}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${WORK:-$ROOT/.cache/filmcraft-src}"
OUT="$ROOT/patches/filmcraft"
rm -rf "$WORK"
git clone --depth 1 --branch "v$VER" https://github.com/storytold/filmcraft "$WORK"
cd "$WORK"
for p in "$OUT"/*.patch; do git apply "$p"; done
BINDGEN="$(sed -n 's/^const WASM_BINDGEN: &str = "\(.*\)";$/\1/p' xtask/src/main.rs)"
rustup target add wasm32-unknown-unknown
wasm-bindgen --version 2>/dev/null | grep -q "$BINDGEN" || cargo install wasm-bindgen-cli --version "$BINDGEN" --locked
cargo build --target wasm32-unknown-unknown -p filmcraft-web --profile release
rm -rf "$OUT/files" && mkdir -p "$OUT/files"
wasm-bindgen --target web --no-typescript --out-dir "$OUT/files" target/wasm32-unknown-unknown/release/filmcraft_web.wasm
if command -v wasm-opt >/dev/null; then
  wasm-opt -O2 --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals \
    "$OUT/files/filmcraft_web_bg.wasm" -o "$OUT/files/filmcraft_web_bg.wasm"
fi
echo "$VER" > "$OUT/VERSION"
echo "$VER+h264fix" > "$OUT/LABEL"
sha256sum "$OUT/files/filmcraft_web_bg.wasm" "$OUT/files/filmcraft_web.js" | sha256sum | cut -c1-16 > "$OUT/BUILD"
echo "done: $(cat "$OUT/LABEL") build $(cat "$OUT/BUILD")"
