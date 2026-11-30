import { cleanModelText, positionedLines } from './text-layer.js';
import { LineRecognizer, recognizerProfile } from './recognizer.js';
import { IndraNativeRuntime, isPackedBinary, packIndraModel } from './indra-native.js';
import { IndraWebGpuRuntime } from './indra-webgpu.js';
import { lineRegions } from './layout-order.js';
import { createDetector, detectLines } from './detector-runner.js';

let labels, batchSize, bucketSize, sortedBatches;
let lineRecognizer, detector, detectorOptions;
let collectTiming = false;
self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'init') {
      labels = Object.fromEntries(Object.entries(data.codec).flatMap(([character, ids]) => ids.map(id => [id, character])));
      batchSize = data.batchSize; bucketSize = data.bucketSize; sortedBatches = data.sortedBatches;
      const provider = data.backend || 'wasm';
      let nativeInstance = null;
      if (provider === 'webgpu' && (isPackedBinary(data.model) || data.indraWasm)) {
        const packedModel = isPackedBinary(data.model) ? data.model : await packIndraModel(data.indraWasm, data.model);
        const gpuRuntime = await IndraWebGpuRuntime.create(packedModel, message => self.postMessage({ type: 'fatal', message }));
        lineRecognizer = new LineRecognizer(null, null, recognizerProfile(data.recognizer || 'indra'), labels, gpuRuntime);
      } else if (data.indraWasm) {
        const nativeRuntime = await IndraNativeRuntime.create(data.indraWasm, data.model);
        nativeInstance = nativeRuntime.instance;
        lineRecognizer = new LineRecognizer(null, null, recognizerProfile(data.recognizer || 'indra'), labels, nativeRuntime);
      } else {
        throw new Error('Missing native OCR runtime asset (indraWasm)');
      }
      if (data.detector) {
        detectorOptions = data.detector;
        detector = await createDetector({ ...detectorOptions, ...(data.indraWasm ? { nativeWasm: data.indraWasm } : {}) }, nativeInstance);
      }
      collectTiming = data.timing;
      self.postMessage({ type: 'ready' }); return;
    }
    const timing = collectTiming ? { crop_pack_seconds: 0, model_seconds: 0, decode_seconds: 0 } : undefined;
    const pagesInput = [];
    for (const page of data.pages) {
      if (!detector || page.lines || page.prepared) { pagesInput.push(page); continue; }
      const boxes = await detectLines(detector, page.bitmap, page.bitmap.width, page.bitmap.height, detectorOptions, timing);
      pagesInput.push({ ...page, lines: lineRegions(boxes, page.bitmap.width, page.bitmap.height), detectLines: true });
    }
    const prepared = pagesInput.flatMap(page => page.prepared || lineRecognizer.preparePage(page.bitmap, page.lines, data.scale, timing));
    const lines = (await lineRecognizer.recognizePrepared(prepared, { batchSize, bucketSize, sortedBatches, timing })).map(result => result.text);
    let offset = 0;
    const pages = pagesInput.map(page => {
      const selected = lines.slice(offset, offset += page.lines.length);
      return {
        text: cleanModelText(selected.join('\n')),
        lines: page.detectLines ? positionedLines(page.lines, selected) : selected,
      };
    });
    self.postMessage({ type: 'result', pages, timing });
  } catch (error) { self.postMessage({ type: 'error', message: error.message, stack: error.stack }); }
  finally { for (const page of data.pages || []) page.bitmap?.close(); }
};
