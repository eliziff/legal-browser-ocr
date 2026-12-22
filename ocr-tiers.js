export const DEFAULT_TIER = 'balanced';
export const OCR_DPI = 144;

export const ocrTiers = Object.freeze({
  quality: {
    label: 'Quality',
    model: 'standard',
    detector: 'assets/gravure/detector.grdet3',
    order: 'assets/gravure/order_small.grord3',
    detectorSide: 1024,
    gutter: false,
    uncovered: true,
    fastDownsample: false,
  },
  balanced: {
    label: 'Balanced',
    model: 'light',
    detector: 'assets/gravure/detector.grdet3',
    order: 'assets/gravure/order_small.grord3',
    detectorSide: 768,
    gutter: false,
    uncovered: true,
    fastDownsample: false,
  },
  turbo: {
    label: 'Turbo',
    model: 'light',
    detector: 'assets/gravure/detector_fast.grdet2',
    order: 'assets/gravure/order_small.grord3',
    detectorSide: 640,
    gutter: true,
    uncovered: false,
    fastDownsample: true,
  },
  extreme: {
    label: 'Extreme',
    model: 'extreme',
    detector: 'assets/gravure/detector_extreme.grdet2',
    detectorSide: 576,
    gutter: true,
    uncovered: false,
    fastDownsample: true,
  },
});

export const ocrModels = Object.freeze({
  standard: {
    model: 'assets/gravure/model.gravure1',
    codec: 'assets/gravure/codec.json',
  },
  light: {
    model: 'assets/gravure/model_64.gravure1',
    codec: 'assets/gravure/codec.json',
  },
  extreme: {
    model: 'assets/gravure/model_extreme.gravure1',
    codec: 'assets/gravure/codec.json',
  },
});

export function ocrTier(id = DEFAULT_TIER) {
  if (!Object.hasOwn(ocrTiers, id)) throw new Error(`Unknown OCR tier: ${id}`);
  return ocrTiers[id];
}
