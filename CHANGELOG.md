# Releases

## v0.3.0 — Gravure models, unified pure-Rust WASM pipeline, and simplified UI

- **Models (`assets/gravure/`):**
  - `Quality (1×)`: `model.gravure1` + `detector.grdet3` + `order_small.grord3` @ `1024`
  - `Balanced (~3.5×)` *(default)*: `model_64.gravure1` + `detector.grdet3` + `order_small.grord3` @ `768`
  - `Turbo (~8×)`: `model_64.gravure1` + `detector_fast.grdet2` + `order_small.grord3` @ `640`
  - `Extreme (~13×)`: `model_extreme.gravure1` + `detector_extreme.grdet2` + `xycut` @ `576`
- **Runtime:** Pure-Rust SIMD128 WebAssembly (`gravure-native.wasm`, 723 KB) running the unified `page_recognize_u8` pipeline inside CPU workers: downsampling, `GRDET3`/`GRDET2` detection, curve-aware `decode_v2`, dedup, gutter splitting, `GRORD3` reading order (or shared native `xycut`), uncovered-line recovery, proportional padding, curved/flat line cropping, resizing, and CTC decoding in a single WASM call per page.
- **UI:** Single compact toolbar with file picker, tier selector (`Quality (1×)` to `Extreme (~13×)`), crop clearing, recognition, and searchable PDF export.
- **Release assets:** `legal-browser-ocr.html` (10.3 MB), `legal-browser-ocr-runtime.tar.gz` (7.4 MB), `legal-ocr-models.tar.gz` (6.6 MB).
