import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ocrModels, ocrTiers, DEFAULT_TIER } from './ocr-tiers.js';
import { runtimeAssetPaths } from './runtime-assets.js';
import { isPackedBinary } from './gravure-native.js';

const root = import.meta.dirname;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function loadPackedAsset(targetRel, magic) {
  const targetAbs = `${root}/${targetRel}`;
  assert.ok(existsSync(targetAbs), `Missing packed model asset: ${targetRel}`);
  const bytes = readFileSync(targetAbs);
  assert.ok(isPackedBinary(bytes, magic), `Expected ${Array.isArray(magic) ? magic.join('|') : magic} header in ${targetRel}`);
  return bytes;
}

export function packageAssets(variant = 'full', native = false) {
  assert.ok(['full', 'cpu', 'lite'].includes(variant), 'Select full, cpu or lite');
  const selectedModels = variant === 'full' ? ['standard', 'light', 'extreme'] : variant === 'lite' ? ['extreme'] : ['standard', 'light'];
  const selectedTiers = Object.entries(ocrTiers).filter(([, tier]) => selectedModels.includes(tier.model));
  const selectedDetectors = [...new Set(selectedTiers.map(([, tier]) => tier.detector))];
  const selectedOrders = [...new Set(selectedTiers.map(([, tier]) => tier.order).filter(Boolean))];

  const modelKeys = new Set(Object.values(ocrModels).flatMap(Object.values));
  const allDetectorKeys = new Set(['lineDetector', ...Object.values(ocrTiers).map(tier => tier.detector)]);
  const allOrderKeys = new Set(['lineOrder', ...Object.values(ocrTiers).map(tier => tier.order).filter(Boolean)]);
  const selectedKeys = new Set(selectedModels.flatMap(name => [ocrModels[name].model, ocrModels[name].codec]));
  const sources = { nativeWasm: 'gravure-native.wasm' };

  const packedBytesByTarget = new Map();
  for (const name of selectedModels) {
    packedBytesByTarget.set(ocrModels[name].model, loadPackedAsset(ocrModels[name].model, 'GRAVUR1\0'));
  }
  for (const detTarget of selectedDetectors) {
    packedBytesByTarget.set(detTarget, loadPackedAsset(detTarget, ['GRDET3\0\0', 'GRDET2\0\0']));
  }
  for (const orderTarget of selectedOrders) {
    packedBytesByTarget.set(orderTarget, loadPackedAsset(orderTarget, 'GRORD3\0\0'));
  }
  const defaultDetTarget = selectedDetectors[0];

  const files = [
    ...Object.entries(runtimeAssetPaths).filter(([key]) => !modelKeys.has(key) && !allDetectorKeys.has(key) && !allOrderKeys.has(key)),
    ...selectedDetectors.map(path => [path, path]),
    ...selectedOrders.map(path => [path, path]),
    ...[...selectedKeys].map(path => [path, path]),
  ].map(([key, target]) => [key, sources[key] ?? target, target]);

  const assets = files.map(([key, source, target]) => ({
    key,
    target,
    bytes: packedBytesByTarget.get(target) ?? readFileSync(`${root}/${source}`),
  }));

  const notices = JSON.parse(readFileSync(`${root}/assets/upstream-notices.json`, 'utf8'));
  notices.pako = {
    url: 'https://github.com/nodeca/pako/blob/1.0.11/LICENSE',
    text: readFileSync(`${root}/node_modules/pako/LICENSE`, 'utf8'),
  };

  const models = {};
  for (const name of selectedModels) {
    const recTarget = ocrModels[name].model;
    const codecTarget = ocrModels[name].codec;
    const recEntry = { path: recTarget, sha256: sha256(packedBytesByTarget.get(recTarget)) };
    const codecEntry = { path: codecTarget, sha256: sha256(readFileSync(`${root}/${codecTarget}`)) };
    models[name] = native
      ? { cpu: recEntry, gpu: recEntry, codec: codecEntry }
      : { model: recEntry, codec: codecEntry };
  }

  const tiers = Object.fromEntries(selectedTiers.map(([id, tier]) => [id, {
    label: tier.label,
    model: tier.model,
    detectorSide: tier.detectorSide,
    gutter: Boolean(tier.gutter),
    uncovered: Boolean(tier.uncovered),
    fastDownsample: Boolean(tier.fastDownsample),
    detector: { path: tier.detector, sha256: sha256(packedBytesByTarget.get(tier.detector)) },
    ...(tier.order ? { order: { path: tier.order, sha256: sha256(packedBytesByTarget.get(tier.order)) } } : {}),
  }]));

  const manifest = {
    version: JSON.parse(readFileSync(`${root}/package.json`, 'utf8')).version,
    recognizer: 'gravure',
    input_height: 32,
    variant,
    backends: ['wasm'],
    default_tier: variant === 'lite' ? 'extreme' : DEFAULT_TIER,
    tiers,
    models,
    detector: { path: defaultDetTarget, sha256: sha256(packedBytesByTarget.get(defaultDetTarget)) },
    modifications: 'Gravure recognizers (GRAVUR1), line detectors (GRDET3/GRDET2), and reading-order model (GRORD3) running on pure-Rust WASM SIMD128.',
    assets: Object.fromEntries(assets.map(asset => [asset.target, { bytes: asset.bytes.length, sha256: sha256(asset.bytes) }])),
    notices,
  };
  assets.push({ key: 'packageNotice', target: 'assets/manifest.json', bytes: Buffer.from(JSON.stringify(manifest, null, 2) + '\n') });
  return assets;
}
