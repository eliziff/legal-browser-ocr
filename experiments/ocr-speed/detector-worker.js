import { createDetector, detectLines } from '../../detector-runner.js';

let ready;

self.onmessage = async ({ data: { id, bitmap, pixels, width, height, modelOptions, profile } }) => {
  let source;
  try {
    ready ||= createDetector(modelOptions);
    const loaded = await ready;
    if (!bitmap) {
      source = new OffscreenCanvas(width, height);
      source.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
    }
    const timing = profile ? {} : undefined;
    const lines = await detectLines(loaded, bitmap || source, width, height, modelOptions, timing);
    self.postMessage({ id, lines, ...(timing && { timing }) });
  } catch (error) {
    self.postMessage({ id, error: error.message });
  } finally {
    bitmap?.close();
    if (source) source.width = source.height = 1;
  }
};
