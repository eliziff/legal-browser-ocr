import { cleanModelText } from './text-layer.js';
import { DetectorNativeRuntime, GravureNativeRuntime } from './gravure-native.js';

let labels, recRuntime, detRuntime, detectorOptions;
let grayCanvas, grayContext, grayBuf;
let collectTiming = false;

function bitmapToGray(bitmap) {
  const w = bitmap.width, h = bitmap.height;
  if (!grayCanvas) {
    grayCanvas = new OffscreenCanvas(w, h);
    grayContext = grayCanvas.getContext('2d', { willReadFrequently: true });
  } else if (grayCanvas.width !== w || grayCanvas.height !== h) {
    grayCanvas.width = w;
    grayCanvas.height = h;
  }
  grayContext.drawImage(bitmap, 0, 0);
  const rgba = grayContext.getImageData(0, 0, w, h).data;
  const n = w * h;
  if (!grayBuf || grayBuf.length < n) grayBuf = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    grayBuf[i] = (77 * rgba[p] + 150 * rgba[p + 1] + 29 * rgba[p + 2] + 128) >> 8;
  }
  return grayBuf.subarray(0, n);
}

async function fetchBytes(url, label) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${label} missing: ${url} (${response.status})`);
  return response.arrayBuffer();
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'init') {
      labels = Object.fromEntries(Object.entries(data.codec).flatMap(([character, ids]) => ids.map(id => [id, character])));
      recRuntime = await GravureNativeRuntime.create(data.nativeWasm, data.model);
      detectorOptions = data.detector;
      const [detBytes, orderBytes] = await Promise.all([
        detectorOptions.model ?? fetchBytes(detectorOptions.modelPath, 'Detector model'),
        detectorOptions.order ?? (detectorOptions.orderPath ? fetchBytes(detectorOptions.orderPath, 'Reading-order model') : null),
      ]);
      detRuntime = await DetectorNativeRuntime.create(data.nativeWasm, detBytes, recRuntime.instance, orderBytes);
      collectTiming = Boolean(data.timing);
      self.postMessage({ type: 'ready' });
      return;
    }
    const timing = collectTiming ? { model_seconds: 0, recognition_lines: 0 } : undefined;
    const gray = bitmapToGray(data.bitmap);
    const lines = recRuntime.recognizePageGray(detRuntime, gray, data.bitmap.width, data.bitmap.height, detectorOptions, labels, timing);
    const text = cleanModelText(lines.map(line => line.text).join('\n'));
    self.postMessage({ type: 'result', text, lines, timing });
  } catch (error) {
    self.postMessage({ type: 'error', message: error.message, stack: error.stack });
  } finally {
    data.bitmap?.close();
  }
};
