# Local fixes to the app releases

`scripts/fetch-apps.sh` downloads each app's official web release. When `patches/<app>/VERSION`
equals the version in `apps.txt`, it then copies `patches/<app>/files/` over that release, puts
`patches/<app>/BUILD` into the page's `const build = "…"` (the `?v=` cache key of the glue and
wasm) and reports the version as `patches/<app>/LABEL` (which also gives the offline cache a new
name). A patch for another version is skipped with a note, so bumping `apps.txt` never mixes files.

## filmcraft: H.264 (MP4) export in the browser

FilmCraft 0.19.0 and 0.20.1 fail every H.264 export in the web build with
`encode: invalid configuration: cannot build the 1-thread pool: operation not supported on this
platform`: the encoder builds a rayon thread pool and treats failure as an error, which is always
the case in a browser (wasm32 without threads). The decoders already fall back to the calling
thread (`.build().ok()`); `h264-export-wasm.patch` makes the encoder do the same.

`files/` holds `filmcraft_web.js`, `filmcraft_web_bg.wasm` and `snippets/` built from the
upstream tag with that patch (`tools/build-filmcraft-patched.sh <version>`).

When a new FilmCraft version is wanted: check whether upstream fixed it (export H.264 in the web
app); if not, rebuild with the script and update `VERSION`, `LABEL` and `BUILD`.
