import { decodeIndra, xycut } from './experiments/ocr-speed/detector-post.js';
import { DetectorNativeRuntime } from './indra-native.js';

let workCanvas, workContext, workData;

function ensureCanvas(w, h) {
  if (!workCanvas) {
    workCanvas = new OffscreenCanvas(w, h);
    workContext = workCanvas.getContext('2d', { willReadFrequently: true });
  } else if (workCanvas.width !== w || workCanvas.height !== h) {
    workCanvas.width = w;
    workCanvas.height = h;
  }
  return workContext;
}

export async function createDetector(options, sharedInstance = null) {
  let config = options.config;
  if (!config) {
    const configResponse = await fetch(options.configPath);
    if (!configResponse.ok) throw new Error('Detector assets are missing. Open the detectors package.');
    config = (await configResponse.json())[options.backend];
  } else {
    config = { ...config };
  }
  if (options.limitType) config.limitType = options.limitType;
  let modelBytes = options.model;
  if (!modelBytes) {
    const modelResponse = await fetch(options.modelPath);
    if (!modelResponse.ok) throw new Error('Detector assets are missing. Open the detectors package.');
    modelBytes = await modelResponse.arrayBuffer();
  }
  if (options.backend === 'indra') {
    let wasmBytes = options.nativeWasm;
    if (!wasmBytes && options.nativeWasmPath && !sharedInstance) {
      const wasmResponse = await fetch(options.nativeWasmPath).catch(() => undefined);
      if (wasmResponse?.ok) wasmBytes = await wasmResponse.arrayBuffer();
    }
    if (sharedInstance || wasmBytes) {
      return { config, native: await DetectorNativeRuntime.create(wasmBytes, modelBytes, sharedInstance) };
    }
  }
  throw new Error(`Unsupported or missing native detector runtime for backend '${options.backend}'`);
}

export function prepareDetectorInput(source, width, height, backend, config) {
  let scale = backend === 'indra'
    ? config.longSide / Math.max(width, height)
    : config.limitType === 'max'
      ? Math.min(1, config.limitSide / Math.max(width, height))
      : Math.max(1, config.limitSide / Math.min(width, height));
  if (backend === 'paddle') scale = Math.min(scale, config.maxSide / Math.max(width, height));
  let resizedWidth = Math.max(1, Math.round(width * scale));
  let resizedHeight = Math.max(1, Math.round(height * scale));
  const inputWidth = backend === 'indra' ? Math.ceil(resizedWidth / 32) * 32 : Math.max(32, Math.round(resizedWidth / 32) * 32);
  const inputHeight = backend === 'indra' ? Math.ceil(resizedHeight / 32) * 32 : Math.max(32, Math.round(resizedHeight / 32) * 32);
  if (backend === 'paddle') { resizedWidth = inputWidth; resizedHeight = inputHeight; }
  const context = ensureCanvas(inputWidth, inputHeight);
  context.fillStyle = 'white';
  context.fillRect(0, 0, inputWidth, inputHeight);
  context.imageSmoothingQuality = backend === 'indra' ? 'high' : 'low';
  context.drawImage(source, 0, 0, width, height, 0, 0, resizedWidth, resizedHeight);
  const rgba = context.getImageData(0, 0, inputWidth, inputHeight).data;
  const plane = inputWidth * inputHeight;
  const channels = backend === 'indra' ? 1 : 3;
  const needed = plane * channels;
  const data = workData && workData.length >= needed ? workData.subarray(0, needed) : (workData = new Float32Array(needed));
  if (backend === 'indra') {
    data.fill(0);
    const inv255 = 1 / 255;
    for (let y = 0; y < resizedHeight; y++) {
      let index = y * inputWidth, offset = index * 4;
      for (let x = 0; x < resizedWidth; x++, index++, offset += 4) {
        data[index] = 1 - ((rgba[offset] * 77 + rgba[offset + 1] * 150 + rgba[offset + 2] * 29 + 128) >> 8) * inv255;
      }
    }
  } else {
    const mean = [.485, .456, .406], std = [.229, .224, .225];
    for (let c = 0; c < 3; c++) {
      for (let i = 0; i < plane; i++) data[c * plane + i] = (rgba[i * 4 + 2 - c] / 255 - mean[c]) / std[c];
    }
  }
  return { data, dims: [1, channels, inputHeight, inputWidth], scale, inputWidth, inputHeight };
}

export async function detectLines(loaded, source, width, height, options, timing) {
  const config = { ...loaded.config };
  const backend = options.backend || 'indra';
  if (options.longSide) config[backend === 'indra' ? 'longSide' : 'limitSide'] = options.longSide;
  const started = timing ? performance.now() : 0;
  const prepared = prepareDetectorInput(source, width, height, backend, config);
  const detectionStarted = timing ? performance.now() : 0;
  const h = prepared.dims[2] >> 1;
  const w = prepared.dims[3] >> 1;
  const data = loaded.native.detect(prepared.data, prepared.dims[2], prepared.dims[3]);
  const postStarted = timing ? performance.now() : 0;
  const boxes = decodeIndra(data, w, h);
  const sx = backend === 'indra' ? 1 / prepared.scale : width / w;
  const sy = backend === 'indra' ? 1 / prepared.scale : height / h;
  const lines = boxes
    .map(box => ({
      x0: Math.max(0, box.x0 * sx),
      y0: Math.max(0, box.y0 * sy),
      x1: Math.min(width, box.x1 * sx),
      y1: Math.min(height, box.y1 * sy),
    }))
    .filter(box => box.x1 > box.x0 && box.y1 > box.y0);
  const ordered = xycut(lines);
  if (timing) {
    timing.layout_prepare_seconds = (timing.layout_prepare_seconds || 0) + (detectionStarted - started) / 1000;
    timing.layout_model_seconds = (timing.layout_model_seconds || 0) + (postStarted - detectionStarted) / 1000;
    timing.layout_post_seconds = (timing.layout_post_seconds || 0) + (performance.now() - postStarted) / 1000;
    timing.layout_detect_seconds = (timing.layout_detect_seconds || 0) + (performance.now() - detectionStarted) / 1000;
  }
  return ordered;
}
