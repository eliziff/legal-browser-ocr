# Legal Browser OCR

Local PNG and PDF OCR in the browser using Gravure models on a pure-Rust SIMD128 WebAssembly runtime (`gravure-native.wasm`) running the full native-parity page pipeline (`GRDET3`/`GRDET2`, curve-aware `decode_v2`, `GRORD3` reading order / `xycut`, gutter splitting, uncovered-line recovery, and curved/flat line cropping) with PDF.js searchable PDF export. Files stay on your device.

Use the [hosted app](https://eliziff.github.io/legal-browser-ocr/) or download offline single-file builds from [Releases](https://github.com/eliziff/legal-browser-ocr/releases). Companion to [Legal PDF Parser](https://github.com/eliziff/legal-pdf-parser).

## Speed & accuracy

Measured in headless Chrome on an AMD Ryzen 5 2600X (12 threads, pure-Wasm CPU; warm pass medians for Legal Browser OCR, single warm pass after warmup for Tesseract.js). CER is whitespace-normalized edit distance divided by total reference characters; lower is better.

### Legal documents (253 pages)

Court filings, factums, appellate decisions, human-transcribed scanned legal pages, and international legal documents (646,218 reference characters):

| Configuration | Pages/s | 253 pages | Overall CER | Scanned Legal CER (55p) | Factums CER (30p) |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Quality** | **4.86** | 52.09 s | **6.15%** | **1.47%** | 2.91% |
| **Balanced** *(default)* | **17.80** | 14.21 s | **6.33%** | **1.80%** | **2.88%** |
| **Turbo** | **37.99** | 6.66 s | **6.48%** | **1.89%** | 3.01% |
| **Extreme** | **61.41** | 4.12 s | **6.95%** | **3.50%** | 4.26% |
| Tesseract.js 7.0.0 Fast CPU (11 workers) | 3.88 | 65.25 s | 12.34% | 8.17% | 3.18% |
| Tesseract.js 7.0.0 Fast CPU (6 workers) | 2.94 | 85.91 s | 12.34% | 8.17% | 3.18% |

### Hard mixed documents (500 pages)

Full stress corpus: 100 pages each of small-print books/periodicals, manuals/ephemera, scanned documents, photos with text, and archival press (1,203,227 reference characters):

| Configuration | Pages/s | 500 pages | Overall CER | Books CER | Scanned Docs CER |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Quality** | **4.83** | 103.44 s | **27.1%** | 14.5% | **22.5%** |
| **Balanced** *(default)* | **18.13** | 27.58 s | **33.4%** | 16.1% | **25.6%** |
| **Turbo** | **39.25** | 12.74 s | **40.1%** | 16.0% | 28.0% |
| **Extreme** | **67.84** | 7.37 s | **36.8%** | **11.0%** | 27.6% |
| Tesseract.js 7.0.0 Fast CPU (11 workers) | 2.85 | 175.14 s | 65.2% | 54.2% | 46.9% |

## Tiers

Four tiers are shown in the toolbar:

| Tier | Recognizer | Detector | Reading Order | Resolution |
| --- | --- | --- | --- | ---: |
| `Quality (1×)` | `model.gravure1` | `detector.grdet3` | `order_small.grord3` | 1024 px |
| `Balanced (~3.5×)` *(default)* | `model_64.gravure1` | `detector.grdet3` | `order_small.grord3` | 768 px |
| `Turbo (~8×)` | `model_64.gravure1` | `detector_fast.grdet2` | `order_small.grord3` | 640 px |
| `Extreme (~13×)` | `model_extreme.gravure1` | `detector_extreme.grdet2` | `xycut` | 576 px |

## Packages & build

Releases include:

- `legal-browser-ocr.html` (10.3 MB) — offline single-file app
- `legal-browser-ocr-runtime.tar.gz` (7.4 MB) — self-hosting web runtime bundle
- `legal-ocr-models.tar.gz` (6.6 MB) — shared Gravure model weights and manifest

Embedding hosts can import `createBrowserOcr(assets)` from `browser-runtime.js`.

```sh
npm ci && npm test && npm run build && npm run bundle
```

Compact standalone builds: `node build-single-html.mjs cpu` or `node build-single-html.mjs lite` after `npm run build`.

## License

Application code is [MIT](LICENSE).
