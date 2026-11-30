import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = import.meta.dirname;
const ocrSrc = path.resolve(root, '../legal-pdf-parser/legal-pdf-ocr/src');
const out = path.resolve(root, 'indra-native.wasm');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'indra-wasm-'));

try {
  const libRs = path.join(tmp, 'lib.rs');
  const posix = value => value.replace(/\\/g, '/');
  writeFileSync(libRs, [
    '#![allow(dead_code, unused_imports)]',
    `#[path = "${posix(path.join(ocrSrc, 'indra_native.rs'))}"]`,
    'pub mod indra_native;',
    `#[path = "${posix(path.join(ocrSrc, 'detector_native.rs'))}"]`,
    'pub mod detector_native;',
    'pub use indra_native::wasm_abi::{alloc, dealloc, indra_free, indra_load, indra_pack, indra_recognize_u8};',
    'pub use detector_native::wasm_abi::{detector_free, detector_load, detector_pack, detector_run};',
  ].join('\n'));
  execFileSync('rustc', [
    '--edition', '2021',
    '--target', 'wasm32-unknown-unknown',
    '--crate-type', 'cdylib',
    '-C', 'opt-level=3',
    '-C', 'lto=fat',
    '-C', 'codegen-units=1',
    '-C', 'panic=abort',
    '-C', 'target-feature=+simd128,+relaxed-simd',
    libRs,
    '-o', out,
  ], { stdio: 'inherit' });
  console.log(`Built ${out} (${statSync(out).size} bytes)`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
