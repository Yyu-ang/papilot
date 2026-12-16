# hayro-svg-wasm

Minimal Rust-to-WebAssembly wrapper around [`hayro-svg`](https://github.com/LaurenzV/hayro) (`Apache-2.0 OR MIT`) used by Papilot's review engine to export vector SVG review strips from PDF pages.

Normal development, builds, and tests use the prebuilt binary at `engine/src/render/hayro-svg.wasm` and do not require Rust.

## Rebuilding

Requires Rust with the `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`):

```sh
npm --prefix engine run build:svg-wasm
```
