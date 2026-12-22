import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = import.meta.dirname;
const ocrSrc = path.resolve(root, '../legal-pdf-parser/legal-pdf-ocr/src');
const out = path.resolve(root, 'gravure-native.wasm');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'gravure-wasm-'));

try {
  const libRs = path.join(tmp, 'lib.rs');
  const posix = value => value.replace(/\\/g, '/');
  writeFileSync(libRs, [
    '#![allow(dead_code, unused_imports)]',
    'pub mod pipeline {',
    '  #[derive(Clone, Copy, Debug)]',
    '  pub struct LineBox { pub left: usize, pub top: usize, pub right: usize, pub bottom: usize, pub recovered: bool, pub curve: Option<crate::preproc::LineCurve> }',
    '  impl LineBox { pub fn width(self) -> usize { self.right.saturating_sub(self.left) } pub fn height(self) -> usize { self.bottom.saturating_sub(self.top) } }',
    '}',
    `#[path = "${posix(path.join(ocrSrc, 'preproc.rs'))}"]`,
    'pub mod preproc;',
    `#[path = "${posix(path.join(ocrSrc, 'simd_kernel.rs'))}"]`,
    'pub mod simd_kernel;',
    `#[path = "${posix(path.join(ocrSrc, 'recognizer_native.rs'))}"]`,
    'pub mod recognizer_native;',
    `#[path = "${posix(path.join(ocrSrc, 'layout_order.rs'))}"]`,
    'pub mod layout_order;',
    `#[path = "${posix(path.join(ocrSrc, 'gutter.rs'))}"]`,
    'pub mod gutter;',
    `#[path = "${posix(path.join(ocrSrc, 'uncovered.rs'))}"]`,
    'pub mod uncovered;',
    `#[path = "${posix(path.join(ocrSrc, 'detector_native.rs'))}"]`,
    'pub mod detector_native;',
    'pub use recognizer_native::wasm_abi::{alloc, dealloc, recognizer_free, recognizer_load, recognizer_prepare_gray_line_raw_u8, recognizer_prepare_gray_line_u8, recognizer_recognize_u8, recognizer_recognize_u8_conf};',
    'pub use detector_native::wasm_abi::{detector_detect_ordered, detector_free, detector_load, detector_run, order_free, order_load, page_recognize_u8};',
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
