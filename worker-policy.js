export function recognitionWorkers(parallelism) {
  const available = Math.max(1, Math.floor(Number(parallelism) || 1));
  return available > 2 ? available - 1 : 1;
}

/** Shared production defaults for the browser app and embedding hosts. */
export function runtimeDefaults(parallelism = globalThis.navigator?.hardwareConcurrency || 2) {
  const workerPoolSize = recognitionWorkers(parallelism);
  return {
    backend: 'wasm',
    workerPoolSize,
    pageConcurrency: workerPoolSize,
    scanPages: true,
  };
}
