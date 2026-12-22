import { ocrModels, ocrTiers, ocrTier } from './ocr-tiers.js';

const detectorPaths = [...new Set(Object.values(ocrTiers).map(tier => tier.detector))];
const orderPaths = [...new Set(Object.values(ocrTiers).map(tier => tier.order).filter(Boolean))];
const modelPaths = [...new Set(Object.values(ocrModels).flatMap(pack => Object.values(pack)))];

/** Canonical packaged paths, shared by the app's release and embedding hosts. */
export const runtimeAssetPaths = Object.freeze({
  nativeWasm: 'dist/gravure-native.wasm',
  pdfWorker: 'dist/pdf.worker.min.mjs',
  recognitionWorker: 'dist/recognition-worker.js',
  lineDetector: ocrTier().detector,
  ...(ocrTier().order ? { lineOrder: ocrTier().order } : {}),
  ...Object.fromEntries(detectorPaths.map(path => [path, path])),
  ...Object.fromEntries(orderPaths.map(path => [path, path])),
  ...Object.fromEntries(modelPaths.map(path => [path, path])),
});

/** Assets required by the embedding API's default recognition path. */
export const embeddingAssetPaths = Object.freeze(Object.fromEntries([
  'nativeWasm',
  'recognitionWorker',
  'lineDetector',
  ...(ocrTier().order ? ['lineOrder'] : []),
  ...Object.values(ocrModels[ocrTier().model]),
].map(name => [name, runtimeAssetPaths[name]])));
