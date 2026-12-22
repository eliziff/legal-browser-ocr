export function isPackedBinary(bytes, magic = 'GRAVUR1\0') {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (arr.byteLength < 8) return false;
  const list = Array.isArray(magic) ? magic : [magic];
  return list.some(m => {
    for (let i = 0; i < 8; i++) if (arr[i] !== m.charCodeAt(i)) return false;
    return true;
  });
}

function decodeTokens(tokens, start, end, labels) {
  let prev = 0, text = '';
  for (let i = start; i < end; i++) {
    const id = tokens[i];
    if (id && id !== prev) text += labels[id] || '';
    prev = id;
  }
  return text;
}

async function createHandle(wasmBytes, modelBytes, loadFnName, sharedInstance = null) {
  const instance = sharedInstance || (await WebAssembly.instantiate(wasmBytes)).instance;
  const { memory, alloc, dealloc } = instance.exports;
  const loadFn = instance.exports[loadFnName];
  if (typeof loadFn !== 'function') throw new Error(`Missing Wasm export: ${loadFnName}`);
  const len = modelBytes.byteLength;
  const ptr = alloc(len);
  try {
    new Uint8Array(memory.buffer, ptr, len).set(
      modelBytes instanceof Uint8Array ? modelBytes : new Uint8Array(modelBytes),
    );
    const handle = loadFn(ptr, len);
    if (!handle) throw new Error(`Failed to load model via ${loadFnName}`);
    return { instance, handle };
  } finally {
    dealloc(ptr, len);
  }
}

/** Runs Gravure CPU line recognition and the unified page pipeline inside `gravure-native.wasm`. */
export class GravureNativeRuntime {
  constructor(instance, handle) {
    this.instance = instance;
    this.handle = handle;
    this.grayPtr = 0;
    this.grayCap = 0;
    this.idsPtr = 0;
    this.idsCap = 0;
    this.confPtr = 0;
    this.prepInPtr = 0;
    this.prepInCap = 0;
    this.pageBoxesPtr = 0;
    this.pageOffsetsPtr = 0;
    this.pageTokensPtr = 0;
    this.pageMaxBoxes = 0;
    this.pageMaxTokens = 0;
  }

  static async create(wasmBytes, modelBytes) {
    const { instance, handle } = await createHandle(wasmBytes, modelBytes, 'recognizer_load');
    return new GravureNativeRuntime(instance, handle);
  }

  #ensureGray(needed) {
    if (needed <= this.grayCap) return this.grayPtr;
    const { alloc, dealloc } = this.instance.exports;
    if (this.grayPtr) dealloc(this.grayPtr, this.grayCap);
    this.grayCap = Math.max(needed, 32 * 4096);
    this.grayPtr = alloc(this.grayCap);
    return this.grayPtr;
  }

  #ensureIds(needed) {
    if (needed <= this.idsCap) return this.idsPtr;
    const { alloc, dealloc } = this.instance.exports;
    if (this.idsPtr) dealloc(this.idsPtr, this.idsCap * 4);
    this.idsCap = Math.max(needed, 1024);
    this.idsPtr = alloc(this.idsCap * 4);
    return this.idsPtr;
  }

  #ensureConf() {
    if (this.confPtr) return this.confPtr;
    this.confPtr = this.instance.exports.alloc(4);
    return this.confPtr;
  }

  #ensurePrepIn(needed) {
    if (needed <= this.prepInCap) return this.prepInPtr;
    const { alloc, dealloc } = this.instance.exports;
    if (this.prepInPtr) dealloc(this.prepInPtr, this.prepInCap);
    this.prepInCap = Math.max(needed, 64 * 1024);
    this.prepInPtr = alloc(this.prepInCap);
    return this.prepInPtr;
  }

  /** Run highlight-stretch framing + triangle/bilinear `[32, dstW]` resize in WASM. */
  prepareGrayLine(rawGray, width, height) {
    return this.#prepareGrayWith('recognizer_prepare_gray_line_u8', rawGray, width, height);
  }

  /** Run zero-frame raw line crop + triangle/bilinear `[32, dstW]` resize in WASM. */
  prepareGrayLineRaw(rawGray, width, height) {
    return this.#prepareGrayWith('recognizer_prepare_gray_line_raw_u8', rawGray, width, height);
  }

  #prepareGrayWith(exportName, rawGray, width, height) {
    const { memory } = this.instance.exports;
    const fn = this.instance.exports[exportName];
    if (typeof fn !== 'function' || width <= 0 || height <= 0) return null;
    const inLen = width * height;
    const inPtr = this.#ensurePrepIn(inLen);
    const outCap = 32 * 4096;
    const outPtr = this.#ensureGray(outCap);
    new Uint8Array(memory.buffer, inPtr, inLen).set(rawGray.subarray(0, inLen));
    const dstW = fn(inPtr, width, 0, 0, width, height, outPtr, outCap);
    if (!dstW) return null;
    return {
      width: dstW,
      gray: new Uint8Array(memory.buffer, outPtr, dstW * 32).slice(),
    };
  }

  recognizeLine(gray, width, labels, timing, confidence = false) {
    const { memory, recognizer_recognize_u8, recognizer_recognize_u8_conf } = this.instance.exports;
    const pxLen = width * 32;
    const grayPtr = this.#ensureGray(pxLen);
    const maxSteps = Math.ceil(width / 4) + 8;
    const idsPtr = this.#ensureIds(maxSteps);
    const useConf = Boolean(confidence && typeof recognizer_recognize_u8_conf === 'function');
    const confPtr = useConf ? this.#ensureConf() : 0;
    let started = timing ? performance.now() : 0;
    new Uint8Array(memory.buffer, grayPtr, pxLen).set(gray.subarray(0, pxLen));
    const steps = useConf
      ? recognizer_recognize_u8_conf(this.handle, grayPtr, width, idsPtr, maxSteps, confPtr)
      : recognizer_recognize_u8(this.handle, grayPtr, width, idsPtr, maxSteps);
    if (timing) {
      timing.model_seconds = (timing.model_seconds || 0) + (performance.now() - started) / 1000;
      timing.recognition_lines = (timing.recognition_lines || 0) + 1;
      started = performance.now();
    }
    const ids = new Uint32Array(memory.buffer, idsPtr, steps);
    const result = { text: decodeTokens(ids, 0, steps, labels) };
    if (useConf) {
      result.confidence = new Float32Array(memory.buffer, confPtr, 1)[0];
    }
    if (timing) timing.decode_seconds = (timing.decode_seconds || 0) + (performance.now() - started) / 1000;
    return result;
  }

  /** Run the full page pipeline (downsample -> detect -> decode_v2 -> dedup -> gutter -> order -> uncovered -> crop -> CTC) in one WASM call. */
  recognizePageGray(detectorRuntime, grayU8, pageW, pageH, opts, labels, timing) {
    const { memory, alloc, page_recognize_u8 } = this.instance.exports;
    if (typeof page_recognize_u8 !== 'function' || !detectorRuntime?.handle) {
      throw new Error('Missing page_recognize_u8 export or detector handle');
    }
    const maxBoxes = 512;
    const maxTokens = 65536;
    const grayLen = pageW * pageH;
    const flags = (opts.gutter ? 1 : 0) | (opts.uncovered ? 2 : 0) | (opts.fastDownsample ? 4 : 0);
    const grayPtr = this.#ensurePrepIn(grayLen);
    if (!this.pageBoxesPtr) {
      this.pageBoxesPtr = alloc(maxBoxes * 4 * 4);
      this.pageOffsetsPtr = alloc((maxBoxes + 1) * 4);
      this.pageTokensPtr = alloc(maxTokens * 4);
      this.pageMaxBoxes = maxBoxes;
      this.pageMaxTokens = maxTokens;
    }
    const started = timing ? performance.now() : 0;
    new Uint8Array(memory.buffer, grayPtr, grayLen).set(grayU8.subarray(0, grayLen));
    const count = page_recognize_u8(
      this.handle,
      detectorRuntime.handle,
      detectorRuntime.orderHandle || 0,
      grayPtr,
      pageW,
      pageH,
      opts.longSide,
      flags,
      this.pageBoxesPtr,
      this.pageOffsetsPtr,
      this.pageTokensPtr,
      this.pageMaxBoxes,
      this.pageMaxTokens,
    );
    const boxesF32 = new Float32Array(memory.buffer, this.pageBoxesPtr, count * 4);
    const offsets = new Uint32Array(memory.buffer, this.pageOffsetsPtr, count + 1);
    const tokens = new Uint32Array(memory.buffer, this.pageTokensPtr, offsets[count] || 0);
    const lines = new Array(count);
    for (let i = 0; i < count; i++) {
      const text = decodeTokens(tokens, offsets[i], offsets[i + 1], labels);
      const x0 = boxesF32[i * 4], y0 = boxesF32[i * 4 + 1], x1 = boxesF32[i * 4 + 2], y1 = boxesF32[i * 4 + 3];
      lines[i] = { text, x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) };
    }
    if (timing) {
      timing.model_seconds = (timing.model_seconds || 0) + (performance.now() - started) / 1000;
      timing.recognition_lines = (timing.recognition_lines || 0) + count;
    }
    return lines;
  }

  dispose() {
    const { dealloc, recognizer_free } = this.instance.exports;
    if (this.grayPtr) dealloc(this.grayPtr, this.grayCap);
    if (this.idsPtr) dealloc(this.idsPtr, this.idsCap * 4);
    if (this.confPtr) dealloc(this.confPtr, 4);
    if (this.prepInPtr) dealloc(this.prepInPtr, this.prepInCap);
    if (this.pageBoxesPtr) dealloc(this.pageBoxesPtr, this.pageMaxBoxes * 4 * 4);
    if (this.pageOffsetsPtr) dealloc(this.pageOffsetsPtr, (this.pageMaxBoxes + 1) * 4);
    if (this.pageTokensPtr) dealloc(this.pageTokensPtr, this.pageMaxTokens * 4);
    if (this.handle) recognizer_free(this.handle);
    this.grayPtr = this.idsPtr = this.confPtr = this.prepInPtr = this.pageBoxesPtr = this.pageOffsetsPtr = this.pageTokensPtr = this.handle = 0;
  }
}

/** Runs the Gravure FPN line-box detector (with optional GRORD3 reading-order model) inside `gravure-native.wasm`. */
export class DetectorNativeRuntime {
  constructor(instance, handle, orderHandle = 0) {
    this.instance = instance;
    this.handle = handle;
    this.orderHandle = orderHandle;
    this.inPtr = 0;
    this.inCap = 0;
    this.outPtr = 0;
    this.outCap = 0;
    this.boxesPtr = 0;
    this.boxesCap = 0;
  }

  static async create(wasmBytes, modelBytes, sharedInstance = null, orderBytes = null) {
    const { instance, handle } = await createHandle(wasmBytes, modelBytes, 'detector_load', sharedInstance);
    let orderHandle = 0;
    if (orderBytes && typeof instance.exports.order_load === 'function') {
      const { memory, alloc, dealloc, order_load } = instance.exports;
      const src = orderBytes instanceof Uint8Array ? orderBytes : new Uint8Array(orderBytes);
      const ptr = alloc(src.byteLength);
      try {
        new Uint8Array(memory.buffer, ptr, src.byteLength).set(src);
        orderHandle = order_load(ptr, src.byteLength);
      } finally {
        dealloc(ptr, src.byteLength);
      }
      if (!orderHandle) throw new Error('Failed to load reading-order model via order_load');
    }
    return new DetectorNativeRuntime(instance, handle, orderHandle);
  }

  #ensureIn(neededFloats) {
    if (neededFloats <= this.inCap) return this.inPtr;
    const { alloc, dealloc } = this.instance.exports;
    if (this.inPtr) dealloc(this.inPtr, this.inCap * 4);
    this.inCap = Math.max(neededFloats, 896 * 640);
    this.inPtr = alloc(this.inCap * 4);
    return this.inPtr;
  }

  #ensureOut(neededFloats) {
    if (neededFloats <= this.outCap) return this.outPtr;
    const { alloc, dealloc } = this.instance.exports;
    if (this.outPtr) dealloc(this.outPtr, this.outCap * 4);
    this.outCap = Math.max(neededFloats, 4 * 448 * 320);
    this.outPtr = alloc(this.outCap * 4);
    return this.outPtr;
  }

  #ensureBoxes(maxBoxes) {
    const neededFloats = maxBoxes * 4;
    if (neededFloats <= this.boxesCap) return this.boxesPtr;
    const { alloc, dealloc } = this.instance.exports;
    if (this.boxesPtr) dealloc(this.boxesPtr, this.boxesCap * 4);
    this.boxesCap = neededFloats;
    this.boxesPtr = alloc(this.boxesCap * 4);
    return this.boxesPtr;
  }

  detect(inputF32, height, width) {
    const inLen = height * width;
    const outLen = 4 * (height >> 1) * (width >> 1);
    const inPtr = this.#ensureIn(inLen);
    const outPtr = this.#ensureOut(outLen);
    const { memory, detector_run } = this.instance.exports;
    new Float32Array(memory.buffer, inPtr, inLen).set(inputF32.subarray(0, inLen));
    const written = detector_run(this.handle, inPtr, height, width, outPtr);
    if (!written) throw new Error(`detector_run failed for ${width}x${height}`);
    return new Float32Array(memory.buffer, outPtr, written);
  }

  detectOrdered(inputF32, height, width, scale, pageW, pageH) {
    const maxBoxes = 512;
    const inLen = height * width;
    const inPtr = this.#ensureIn(inLen);
    const boxesPtr = this.#ensureBoxes(maxBoxes);
    const { memory, detector_detect_ordered } = this.instance.exports;
    new Float32Array(memory.buffer, inPtr, inLen).set(inputF32.subarray(0, inLen));
    const count = detector_detect_ordered(
      this.handle,
      this.orderHandle,
      inPtr,
      height,
      width,
      scale,
      pageW,
      pageH,
      boxesPtr,
      maxBoxes,
    );
    const raw = new Float32Array(memory.buffer, boxesPtr, count * 4);
    const boxes = new Array(count);
    for (let i = 0; i < count; i++) {
      boxes[i] = {
        x0: raw[i * 4],
        y0: raw[i * 4 + 1],
        x1: raw[i * 4 + 2],
        y1: raw[i * 4 + 3],
      };
    }
    return boxes;
  }

  dispose() {
    const { dealloc, detector_free, order_free } = this.instance.exports;
    if (this.inPtr) dealloc(this.inPtr, this.inCap * 4);
    if (this.outPtr) dealloc(this.outPtr, this.outCap * 4);
    if (this.boxesPtr) dealloc(this.boxesPtr, this.boxesCap * 4);
    if (this.orderHandle && typeof order_free === 'function') order_free(this.orderHandle);
    if (this.handle) detector_free(this.handle);
    this.inPtr = this.outPtr = this.boxesPtr = this.orderHandle = this.handle = 0;
  }
}
