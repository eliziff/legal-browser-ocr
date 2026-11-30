import { createLayoutPool, createRecognitionPool } from './recognition-pool.js';
import { lineRegions } from './layout-order.js';
import { positionedLines } from './text-layer.js';
import { ocrModels, ocrTier, DEFAULT_TIER } from './ocr-tiers.js';
import { runtimeDefaults, processingBackend } from './worker-policy.js';

/** Headless embedding API. Hosts supply packaged bytes/URLs; recognition choices belong here. */
export function createBrowserOcr(assets, { maxPages } = {}) {
  let configuration, disposed = false, idleTimer, initializationTimer, failure, recognition, layout, rejectDisposal;
  const jobs = new Set();
  const ended = new Promise((_, reject) => { rejectDisposal = reject; });
  ended.catch(() => {});
  const cancelled = () => new DOMException('Recognition cancelled', 'AbortError');
  const quiet = () => {
    clearTimeout(idleTimer);
    if (!disposed && !jobs.size) idleTimer = setTimeout(() => dispose(), 30_000);
  };
  function dispose(error = cancelled()) {
    if (disposed) return;
    disposed = true; failure = error;
    clearTimeout(idleTimer); clearTimeout(initializationTimer);
    rejectDisposal(error); layout?.dispose(error); recognition?.dispose(error);
  }
  const ready = (async () => {
    const backend = await processingBackend();
    const defaults = runtimeDefaults(backend);
    const cap = maxPages > 0 ? Math.max(1, maxPages) : Infinity;
    const workerPoolSize = Math.min(defaults.workerPoolSize, cap);
    const layoutWorkerCount = Math.min(defaults.layoutWorkerCount, cap);
    configuration = { backend, tier: DEFAULT_TIER, ...defaults, workerPoolSize, layoutWorkerCount,
      pageConcurrency: Math.min(defaults.pageConcurrency, cap) };
    const tier = ocrTier(), pack = ocrModels[tier.model];
    const cpu = { mjs: 'ortMjs', wasm: 'ortWasm' }, gpu = { mjs: 'gpuMjs', wasm: 'gpuWasm' };
    const loadRuntime = async paths => ({ mjs: await assets.url(paths.mjs), wasm: await assets.url(paths.wasm) });
    const [indraWasm, indraWasmUrl] = await Promise.all([
      assets.bytes('indraNativeWasm').catch(() => undefined),
      backend === 'webgpu' ? assets.url('indraNativeWasm').catch(() => undefined) : Promise.resolve(undefined),
    ]);
    const nativeGpu = backend === 'webgpu' && Boolean(indraWasm);
    const [model, codec, workerUrl, detectorWorkerUrl, detectorModel, detectorConfig, runtime, gpuLayoutRuntime, preparationUrl] = await Promise.all([
      assets.bytes(backend === 'webgpu' && !nativeGpu ? pack.gpu : pack.cpu), assets.bytes(pack.codec),
      assets.url('recognitionWorker'),
      backend === 'webgpu' ? assets.url('detectorWorker') : Promise.resolve(undefined),
      assets.url('indraDetector'), assets.url('detectorConfig'),
      backend === 'webgpu' && !nativeGpu ? loadRuntime(gpu) : Promise.resolve(null),
      configuration.layoutBackend === 'webgpu' ? loadRuntime(gpu) : Promise.resolve(null),
      configuration.prepareWorker ? assets.url('preparationWorker') : undefined,
    ]);
    const cpuRuntime = runtime || (indraWasm ? {} : await loadRuntime(cpu));
    const layoutRuntime = gpuLayoutRuntime || (indraWasm ? {} : cpuRuntime);
    if (disposed) throw failure;
    const detector = {
      backend: 'indra',
      executionProvider: configuration.layoutBackend,
      longSide: tier.detectorSide,
      modelPath: detectorModel,
      configPath: detectorConfig,
      runtimeMjs: layoutRuntime.mjs,
      runtimeWasm: layoutRuntime.wasm,
      sessionOptions: configuration.sessionOptions,
    };
    if (backend === 'webgpu') {
      layout = createLayoutPool({
        workerPath: detectorWorkerUrl,
        modelOptions: { ...detector, ...(indraWasm ? { nativeWasm: indraWasm } : indraWasmUrl ? { nativeWasmPath: indraWasmUrl } : {}) },
      }, configuration.layoutWorkerCount);
    }
    const settings = { workerUrl, preparationUrl, runtime: cpuRuntime, model, indraWasm, detector,
      codec: JSON.parse(new TextDecoder().decode(codec)), options: { ...configuration, recognizer: 'indra' } };
    recognition = createRecognitionPool({ ...settings, ...(backend === 'webgpu' && { fallback: async () => {
      layout?.dispose(new Error('GPU OCR fell back to CPU'));
      layout = undefined;
      const cpuModel = nativeGpu ? model : await assets.bytes(pack.cpu);
      const fallbackDefaults = runtimeDefaults('wasm');
      configuration = { backend: 'wasm', tier: DEFAULT_TIER, ...fallbackDefaults,
        workerPoolSize: Math.min(fallbackDefaults.workerPoolSize, cap),
        layoutWorkerCount: Math.min(fallbackDefaults.layoutWorkerCount, cap),
        pageConcurrency: Math.min(fallbackDefaults.pageConcurrency, cap) };
      const fallbackRuntime = indraWasm ? {} : await loadRuntime(cpu);
      return { ...settings, runtime: fallbackRuntime, model: cpuModel, indraWasm, preparationUrl: undefined,
        options: { ...configuration, recognizer: 'indra' } };
    } }) });
    await recognition.ready; quiet();
  })();
  initializationTimer = setTimeout(() => dispose(new Error('The local OCR runtime did not initialize.')), 60_000);
  ready.then(() => clearTimeout(initializationTimer), error => { clearTimeout(initializationTimer); dispose(error); });

  async function wait(value, signal) {
    signal?.throwIfAborted();
    if (disposed) throw failure;
    let abort;
    try {
      return await Promise.race([value, ended, new Promise((_, reject) => {
        abort = () => reject(signal.reason ?? cancelled()); signal?.addEventListener('abort', abort, { once: true });
      })]);
    } finally { signal?.removeEventListener('abort', abort); }
  }
  async function recognize(bitmap, signal) {
    await wait(ready, signal); clearTimeout(idleTimer);
    let boxes;
    if (layout) {
      try { boxes = await layout.findLines(bitmap); }
      catch (error) { if (layout) throw error; }
    }
    if (!boxes) return recognition.recognize({ bitmap, includeLines: true });
    const lines = lineRegions(boxes, bitmap.width, bitmap.height);
    if (!lines.length) return [];
    const texts = await recognition.recognize({ bitmap, lines, includeLines: true });
    return positionedLines(lines, texts);
  }
  return {
    get disposed() { return disposed; },
    get configuration() { return configuration; },
    async prepare(signal) { await wait(ready, signal); return configuration; },
    recognizePage(bitmap, signal) {
      if (disposed || signal?.aborted) { bitmap.close(); return Promise.reject(signal?.reason ?? failure); }
      clearTimeout(idleTimer);
      const reading = recognize(bitmap, signal).finally(() => { bitmap.close(); jobs.delete(reading); quiet(); });
      jobs.add(reading);
      return wait(reading, signal);
    },
    dispose,
  };
}
