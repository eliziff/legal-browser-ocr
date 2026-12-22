import { createRecognitionPool } from './recognition-pool.js';
import { ocrModels, ocrTier, DEFAULT_TIER } from './ocr-tiers.js';
import { runtimeDefaults } from './worker-policy.js';

const resolveAssetUrl = path => (typeof path === 'string' && !(path.startsWith('data:') || path.startsWith('blob:')) && typeof location !== 'undefined')
  ? new URL(path, location.href).href
  : path;

/** Headless embedding API. Hosts supply packaged bytes/URLs; recognition choices belong here. */
export function createBrowserOcr(assets, { maxPages } = {}) {
  let configuration, disposed = false, idleTimer, initializationTimer, failure, recognition, rejectDisposal;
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
    disposed = true;
    failure = error;
    clearTimeout(idleTimer);
    clearTimeout(initializationTimer);
    rejectDisposal(error);
    recognition?.dispose(error);
  }

  const ready = (async () => {
    const defaults = runtimeDefaults();
    const cap = maxPages > 0 ? Math.max(1, maxPages) : Infinity;
    const workerPoolSize = Math.min(defaults.workerPoolSize, cap);
    configuration = {
      tier: DEFAULT_TIER,
      ...defaults,
      workerPoolSize,
      pageConcurrency: Math.min(defaults.pageConcurrency, cap),
    };
    const tier = ocrTier(), pack = ocrModels[tier.model];
    const [nativeWasm, model, codec, workerUrl, detectorModel, detectorOrder] = await Promise.all([
      assets.bytes('nativeWasm'),
      assets.bytes(pack.model),
      assets.bytes(pack.codec),
      assets.url('recognitionWorker'),
      assets.url('lineDetector'),
      tier.order ? assets.url('lineOrder') : Promise.resolve(undefined),
    ]);
    if (disposed) throw failure;
    recognition = createRecognitionPool({
      workerUrl,
      nativeWasm,
      model,
      codec: JSON.parse(new TextDecoder().decode(codec)),
      detector: {
        longSide: tier.detectorSide,
        gutter: Boolean(tier.gutter),
        uncovered: Boolean(tier.uncovered),
        fastDownsample: Boolean(tier.fastDownsample),
        modelPath: resolveAssetUrl(detectorModel),
        ...(detectorOrder ? { orderPath: resolveAssetUrl(detectorOrder) } : {}),
      },
      options: configuration,
    });
    await recognition.ready;
    quiet();
  })();

  initializationTimer = setTimeout(() => dispose(new Error('The local OCR runtime did not initialize.')), 60_000);
  ready.then(() => clearTimeout(initializationTimer), error => { clearTimeout(initializationTimer); dispose(error); });

  async function wait(value, signal) {
    signal?.throwIfAborted();
    if (disposed) throw failure;
    let abort;
    try {
      return await Promise.race([value, ended, new Promise((_, reject) => {
        abort = () => reject(signal.reason ?? cancelled());
        signal?.addEventListener('abort', abort, { once: true });
      })]);
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  async function recognize(bitmap, signal) {
    await wait(ready, signal);
    clearTimeout(idleTimer);
    return recognition.recognize({ bitmap, includeLines: true });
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
