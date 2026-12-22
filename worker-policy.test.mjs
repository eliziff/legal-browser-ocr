import test from 'node:test';
import assert from 'node:assert/strict';
import { recognitionWorkers, runtimeDefaults } from './worker-policy.js';

test('recognition workers follow the browser CPU budget and reserve the UI', () => {
  assert.deepEqual([1, 2, 4, 8, 16].map(recognitionWorkers), [1, 1, 3, 7, 15]);
});

test('app and embedding defaults share the unified CPU WASM configuration', () => {
  for (const parallelism of [1, 2, 4, 8, 16]) {
    const defaults = runtimeDefaults(parallelism);
    assert.equal(defaults.backend, 'wasm');
    assert.equal(defaults.workerPoolSize, recognitionWorkers(parallelism));
    assert.equal(defaults.pageConcurrency, defaults.workerPoolSize);
    assert.equal(defaults.scanPages, true);
    assert.ok(defaults.workerPoolSize < parallelism || parallelism === 1);
  }
});
