import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecognitionPool } from './recognition-pool.js';
import { createBrowserOcr } from './browser-runtime.js';

test('worker initialization failure rejects callers and releases every worker', async t => {
  const workers = stubWorkers(t);
  const pool = createPool();
  const bitmap = image();
  const reading = pool.recognize({ bitmap });
  workers[0].onmessage({ data: { type: 'error', message: 'Invented model load failure' } });
  await assert.rejects(reading, /Invented model load failure/);
  assert.equal(bitmap.closed, true);
  assert.ok(workers.every(worker => worker.stopped));
});

test('cancellation rejects active and queued pages and closes queued images', async t => {
  const workers = stubWorkers(t);
  const pool = createPool();
  workers[0].onmessage({ data: { type: 'ready' } });
  await pool.ready;
  const first = pool.recognize({ bitmap: image() });
  const queued = image(), second = pool.recognize({ bitmap: queued });
  await Promise.resolve();
  pool.dispose();
  await assert.rejects(first, { name: 'AbortError' });
  await assert.rejects(second, { name: 'AbortError' });
  assert.equal(queued.closed, true);
  assert.ok(workers.every(worker => worker.stopped));
  const later = image();
  await assert.rejects(pool.recognize({ bitmap: later }), { name: 'AbortError' });
  assert.equal(later.closed, true);
});

test('a crashed worker rejects all outstanding pages', async t => {
  const workers = stubWorkers(t);
  const pool = createPool();
  workers[0].onmessage({ data: { type: 'ready' } });
  await pool.ready;
  const first = pool.recognize({ bitmap: image() });
  await Promise.resolve();
  workers[0].onerror({ message: 'Invented worker crash' });
  await assert.rejects(first, /Invented worker crash/);
  assert.ok(workers.every(worker => worker.stopped));
});

test('pool returns text or positioned lines depending on includeLines', async t => {
  const workers = stubWorkers(t);
  const pool = createPool();
  workers[0].onmessage({ data: { type: 'ready' } });
  await pool.ready;
  const textJob = pool.recognize({ bitmap: image() });
  await Promise.resolve();
  workers[0].onmessage({ data: { type: 'result', text: 'Juniper inventory', lines: [{ text: 'Juniper inventory', x: 1, y: 2, width: 100, height: 14 }] } });
  assert.equal(await textJob, 'Juniper inventory');
  const linesJob = pool.recognize({ bitmap: image(), includeLines: true });
  await Promise.resolve();
  workers[0].onmessage({ data: { type: 'result', text: 'Maple balance', lines: [{ text: 'Maple balance', x: 3, y: 4, width: 90, height: 14 }] } });
  assert.deepEqual(await linesJob, [{ text: 'Maple balance', x: 3, y: 4, width: 90, height: 14 }]);
  pool.dispose();
});

test('disposing an embedding runtime interrupts preparation even while assets are pending', async () => {
  const pending = () => new Promise(() => {});
  const runtime = createBrowserOcr({ bytes: pending, url: pending });
  const preparing = runtime.prepare();
  runtime.dispose();
  await assert.rejects(preparing, { name: 'AbortError' });
  const bitmap = image();
  await assert.rejects(runtime.recognizePage(bitmap), { name: 'AbortError' });
  assert.equal(bitmap.closed, true);
});

function createPool() {
  return createRecognitionPool({
    workerUrl: '/invented-worker.js',
    nativeWasm: new Uint8Array([1]),
    model: new Uint8Array([1]),
    codec: {},
    detector: { longSide: 768, modelPath: '/invented-detector.grdet3' },
    options: { backend: 'wasm', workerPoolSize: 1, pageConcurrency: 1 },
  });
}

function image() { return { closed: false, close() { this.closed = true; } }; }

function stubWorkers(t) {
  const previous = globalThis.Worker, workers = [];
  globalThis.Worker = class {
    constructor() { workers.push(this); }
    postMessage() {}
    terminate() { this.stopped = true; }
  };
  t.after(() => { globalThis.Worker = previous; });
  return workers;
}
