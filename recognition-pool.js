/** Single CPU WASM worker pool shared by the web app and embedding hosts. */
export function createRecognitionPool({ workerUrl, nativeWasm, model, codec, detector, options }) {
  const { workerPoolSize, collectTimings = false } = options;
  const slots = [], idle = [], queue = [];
  let error;

  function dispose(cause = new DOMException('Recognition cancelled', 'AbortError')) {
    if (error) return;
    error = cause;
    for (const slot of slots) {
      slot.worker.terminate();
      slot.rejectReady(cause);
      if (slot.task) slot.task.reject(cause);
    }
    for (const task of queue.splice(0)) {
      task.bitmap?.close();
      task.reject(cause);
    }
  }

  function spawnWorker() {
    return new Promise((resolve, reject) => {
      if (error) { reject(error); return; }
      const worker = new Worker(workerUrl);
      const slot = { worker, task: null, starting: true, rejectReady: reject };
      slots.push(slot);
      worker.onmessage = ({ data }) => {
        if (data.type === 'ready') {
          slot.starting = false;
          idle.push(slot);
          resolve();
          pump();
          return;
        }
        const task = slot.task;
        slot.task = null;
        if (data.type === 'error') {
          if (!task) {
            const err = new Error(data.message);
            reject(err);
            dispose(err);
            return;
          }
          task.reject(new Error(data.message));
        } else if (task) {
          if (task.timing && data.timing) Object.assign(task.timing, data.timing);
          task.resolve(task.includeLines ? data.lines : data.text);
        }
        idle.push(slot);
        pump();
      };
      worker.onerror = event => dispose(new Error(event.message || 'Recognition worker failed'));
      const modelCopy = new Uint8Array(model).slice();
      const wasmCopy = new Uint8Array(nativeWasm).slice();
      const detCopy = detector?.model ? new Uint8Array(detector.model).slice() : undefined;
      const orderCopy = detector?.order ? new Uint8Array(detector.order).slice() : undefined;
      const transfers = [
        modelCopy.buffer,
        wasmCopy.buffer,
        ...(detCopy ? [detCopy.buffer] : []),
        ...(orderCopy ? [orderCopy.buffer] : []),
      ];
      worker.postMessage({
        type: 'init',
        nativeWasm: wasmCopy,
        model: modelCopy,
        codec,
        timing: collectTimings,
        detector: {
          ...detector,
          ...(detCopy ? { model: detCopy } : {}),
          ...(orderCopy ? { order: orderCopy } : {}),
        },
      }, transfers);
    });
  }

  function pump() {
    if (error) return;
    while (idle.length && queue.length) {
      const task = queue.shift();
      const slot = idle.pop();
      slot.task = task;
      try {
        slot.worker.postMessage({ type: 'recognize', bitmap: task.bitmap }, [task.bitmap]);
      } catch (cause) {
        task.bitmap?.close();
        dispose(cause);
        return;
      }
    }
    const startingCount = slots.filter(slot => slot.starting).length;
    const needed = Math.min(workerPoolSize, slots.length + Math.max(0, queue.length - idle.length - startingCount));
    while (slots.length < needed) spawnWorker().catch(() => {});
  }

  const ready = workerPoolSize > 0 ? spawnWorker() : Promise.resolve();
  ready.catch(dispose);

  return {
    ready,
    dispose,
    get configuration() { return options; },
    get error() { return error; },
    async recognize({ bitmap, includeLines = false, timing }) {
      try {
        await ready;
        if (error) throw error;
      } catch (cause) {
        bitmap?.close();
        throw cause;
      }
      return new Promise((resolve, reject) => {
        queue.push({ bitmap, includeLines, timing, resolve, reject });
        pump();
      });
    },
  };
}
