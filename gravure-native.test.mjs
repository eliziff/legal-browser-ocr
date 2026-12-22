import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DetectorNativeRuntime, GravureNativeRuntime, isPackedBinary } from './gravure-native.js';

const root = import.meta.dirname;

test('gravure-native.wasm exports the unified pure-Rust ABI and preprocesses grayscale lines', async () => {
  const wasmBytes = readFileSync(resolve(root, 'gravure-native.wasm'));
  const module = await WebAssembly.compile(wasmBytes);
  const exports = new Set(WebAssembly.Module.exports(module).map(entry => entry.name));
  for (const name of [
    'memory',
    'alloc',
    'dealloc',
    'recognizer_load',
    'recognizer_free',
    'recognizer_recognize_u8',
    'recognizer_recognize_u8_conf',
    'recognizer_prepare_gray_line_u8',
    'recognizer_prepare_gray_line_raw_u8',
    'detector_load',
    'detector_free',
    'detector_run',
    'detector_detect_ordered',
    'order_load',
    'order_free',
    'page_recognize_u8',
  ]) {
    assert.ok(exports.has(name), `missing WASM export: ${name}`);
  }
  const instance = await WebAssembly.instantiate(module);
  const runtime = new GravureNativeRuntime(instance, 0);
  const width = 120, height = 28;
  const raw = new Uint8Array(width * height).fill(255);
  for (let x = 10; x < 110; x++) {
    if (Math.floor(x / 4) % 2 === 0) {
      for (let y = 6; y < 22; y++) raw[y * width + x] = 20;
    }
  }
  const prepared = runtime.prepareGrayLine(raw, width, height);
  assert.ok(prepared);
  assert.ok(prepared.width >= 8);
  assert.equal(prepared.gray.length, prepared.width * 32);
});

test('gravure-native.wasm runs end-to-end recognizePageGray with local gravure weights', async t => {
  const modelPath = resolve(root, 'assets/gravure/model_64.gravure1');
  const codecPath = resolve(root, 'assets/gravure/codec.json');
  const detPath = resolve(root, 'assets/gravure/detector.grdet3');
  const orderPath = resolve(root, 'assets/gravure/order_small.grord3');
  if (![modelPath, codecPath, detPath, orderPath].every(existsSync)) {
    t.skip('local gravure weights not present');
    return;
  }

  const wasmBytes = readFileSync(resolve(root, 'gravure-native.wasm'));
  const modelBytes = readFileSync(modelPath);
  const detBytes = readFileSync(detPath);
  const orderBytes = readFileSync(orderPath);
  assert.ok(isPackedBinary(modelBytes, 'GRAVUR1\0'));
  assert.ok(isPackedBinary(detBytes, ['GRDET3\0\0', 'GRDET2\0\0']));
  assert.ok(isPackedBinary(orderBytes, 'GRORD3\0\0'));

  const codec = JSON.parse(readFileSync(codecPath, 'utf8'));
  const labels = Object.fromEntries(
    Object.entries(codec).flatMap(([character, ids]) => ids.map(id => [id, character])),
  );

  const rec = await GravureNativeRuntime.create(wasmBytes, modelBytes);
  const det = await DetectorNativeRuntime.create(wasmBytes, detBytes, rec.instance, orderBytes);
  try {
    const pageW = 600, pageH = 800;
    const blank = new Uint8Array(pageW * pageH).fill(255);
    const blankLines = rec.recognizePageGray(
      det,
      blank,
      pageW,
      pageH,
      { longSide: 768, gutter: false, uncovered: true, fastDownsample: false },
      labels,
    );
    assert.ok(Array.isArray(blankLines));
    assert.equal(blankLines.length, 0);

    const { createCanvas } = await import('@napi-rs/canvas');
    const w = 1224, h = 1584;
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#000000';
    ctx.font = '24px Times New Roman, serif';
    const expected = [
      'SUPREME COURT OF CANADA',
      '1. The appellant seeks leave to appeal from the judgment below.',
      '2. For the reasons delivered today, the appeal is dismissed with costs.',
      'Dated at Ottawa this 22nd day of December, 2026.',
    ];
    expected.forEach((line, i) => ctx.fillText(line, 120, 200 + i * 52));
    const rgba = ctx.getImageData(0, 0, w, h).data;
    const grayPage = new Uint8Array(w * h);
    for (let i = 0, p = 0; i < grayPage.length; i++, p += 4) {
      grayPage[i] = (77 * rgba[p] + 150 * rgba[p + 1] + 29 * rgba[p + 2] + 128) >> 8;
    }
    const pageLines = rec.recognizePageGray(
      det,
      grayPage,
      w,
      h,
      { longSide: 768, gutter: false, uncovered: true, fastDownsample: false },
      labels,
    );
    assert.deepEqual(pageLines.map(l => l.text), expected);
  } finally {
    det.dispose();
    rec.dispose();
  }
});
