import { decodeClassIds } from './recognizer.js';

const INDRA_MAGIC = 'INDRA1\0\0';
const ALIGN_UNIFORM = 256;

const SHADER_WGSL = /* wgsl */ `
struct StemParams {
  batch: u32,
  timesteps: u32,
  channels: u32,
  _pad: u32,
};

struct DwParams {
  batch: u32,
  timesteps: u32,
  channels: u32,
  wOffset: u32,
};

struct LinearParams {
  rows: u32,
  inp: u32,
  outPad: u32,
  flags: u32, // 1=hardswish, 2=relu, 3=sigmoid, 4=add_to_dst
  wOffset: u32,
  bOffset: u32,
  _p0: u32,
  _p1: u32,
};

struct SeMeanParams {
  batch: u32,
  timesteps: u32,
  channels: u32,
  _pad: u32,
};

struct HeadParams {
  batch: u32,
  timesteps: u32,
  channels: u32,
  vocabSize: u32,
  outPad: u32,
  wOffset: u32,
  bOffset: u32,
  _pad: u32,
};

fn hardswish(x: f32) -> f32 {
  return x * clamp(x + 3.0, 0.0, 6.0) * (1.0 / 6.0);
}

// Stage 1: Fused 32x4 grayscale patch extraction + stem Linear + HardSwish.
@group(0) @binding(0) var<uniform> stemP: StemParams;
@group(0) @binding(1) var<storage, read> pixelsPacked: array<u32>;
@group(0) @binding(2) var<storage, read> lineWidths: array<u32>;
@group(0) @binding(3) var<storage, read> stemW: array<f32>;
@group(0) @binding(4) var<storage, read> stemB: array<f32>;
@group(0) @binding(5) var<storage, read_write> stemOut: array<f32>;

var<workgroup> patchCache: array<f32, 128>;

@compute @workgroup_size(64)
fn stem_main(
  @builtin(workgroup_id) wg: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let oc = wg.x * 64u + lid.x;
  let t = wg.y;
  let b = wg.z;
  let c = stemP.channels;
  let tMax = stemP.timesteps;
  let width = lineWidths[b];
  let colBase = t * 4u;

  for (var idx = lid.x; idx < 128u; idx += 64u) {
    let row = idx >> 2u;
    let dx = idx & 3u;
    let col = colBase + dx;
    var val = 0.0;
    if (col < width) {
      let word = pixelsPacked[(b * tMax + t) * 32u + row];
      let byteVal = (word >> (dx * 8u)) & 255u;
      val = 1.0 - f32(byteVal) * (1.0 / 255.0);
    }
    patchCache[idx] = val;
  }
  workgroupBarrier();

  if (oc >= c || t >= tMax || b >= stemP.batch) { return; }
  var acc = stemB[oc];
  for (var k = 0u; k < 128u; k += 1u) {
    acc += patchCache[k] * stemW[k * c + oc];
  }
  stemOut[(b * tMax + t) * c + oc] = hardswish(acc);
}

// Stage 2: Depthwise 1D Conv (k=9, pad=4).
@group(0) @binding(0) var<uniform> dwP: DwParams;
@group(0) @binding(1) var<storage, read> dwValidSteps: array<u32>;
@group(0) @binding(2) var<storage, read> dwW: array<f32>;
@group(0) @binding(3) var<storage, read> dwB: array<f32>;
@group(0) @binding(4) var<storage, read> dwSrc: array<f32>;
@group(0) @binding(5) var<storage, read_write> dwDst: array<f32>;

@compute @workgroup_size(64)
fn dw_k9_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let ch = gid.x;
  let t = gid.y;
  let b = gid.z;
  let c = dwP.channels;
  let tMax = dwP.timesteps;
  if (ch >= c || t >= tMax || b >= dwP.batch) { return; }

  let valid = dwValidSteps[b];
  if (t >= valid) {
    dwDst[(b * tMax + t) * c + ch] = 0.0;
    return;
  }
  var acc = dwB[dwP.wOffset / 9u + ch];
  let bOff = b * tMax * c;
  for (var k = 0u; k < 9u; k += 1u) {
    let st = i32(t) + i32(k) - 4;
    if (st >= 0 && u32(st) < valid) {
      acc += dwSrc[bOff + u32(st) * c + ch] * dwW[dwP.wOffset + k * c + ch];
    }
  }
  dwDst[bOff + t * c + ch] = acc;
}

// Stage 3: Tiled 16x16 Linear GEMM with fused HardSwish / ReLU / Sigmoid / Residual Add.
@group(0) @binding(0) var<uniform> linP: LinearParams;
@group(0) @binding(1) var<storage, read> linW: array<f32>;
@group(0) @binding(2) var<storage, read> linB: array<f32>;
@group(0) @binding(3) var<storage, read> linX: array<f32>;
@group(0) @binding(4) var<storage, read_write> linDst: array<f32>;

var<workgroup> tileA: array<f32, 256>;
var<workgroup> tileB: array<f32, 256>;

@compute @workgroup_size(16, 16)
fn linear_main(
  @builtin(workgroup_id) wg: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let col = wg.x * 16u + lid.x;
  let row = wg.y * 16u + lid.y;
  let inp = linP.inp;
  let outPad = linP.outPad;
  let rows = linP.rows;

  var acc = 0.0;
  for (var kt = 0u; kt < inp; kt += 16u) {
    let kA = kt + lid.x;
    tileA[lid.y * 16u + lid.x] = select(0.0, linX[row * inp + kA], row < rows && kA < inp);
    let kB = kt + lid.y;
    tileB[lid.y * 16u + lid.x] = select(0.0, linW[linP.wOffset + kB * outPad + col], kB < inp && col < outPad);
    workgroupBarrier();

    for (var k = 0u; k < 16u; k += 1u) {
      acc += tileA[lid.y * 16u + k] * tileB[k * 16u + lid.x];
    }
    workgroupBarrier();
  }

  if (row >= rows || col >= outPad) { return; }
  acc += linB[linP.bOffset + col];
  let idx = row * outPad + col;
  let flags = linP.flags;
  let act = flags & 3u;
  if (act == 1u) {
    acc = hardswish(acc);
  } else if (act == 2u) {
    acc = max(acc, 0.0);
  } else if (act == 3u) {
    acc = 1.0 / (1.0 + exp(-acc));
  }
  if ((flags & 4u) != 0u) {
    acc += linDst[idx];
  }
  linDst[idx] = acc;
}

// Stage 4a: HardSwish in-place on exp + per-line mean over valid timesteps.
@group(0) @binding(0) var<uniform> seP: SeMeanParams;
@group(0) @binding(1) var<storage, read> seValidSteps: array<u32>;
@group(0) @binding(2) var<storage, read_write> seExp: array<f32>;
@group(0) @binding(3) var<storage, read_write> seMean: array<f32>;

@compute @workgroup_size(64)
fn se_hswish_mean_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let ch = gid.x;
  let b = gid.y;
  let e = seP.channels;
  if (ch >= e || b >= seP.batch) { return; }
  let valid = seValidSteps[b];
  let bOff = b * seP.timesteps * e;
  var sum = 0.0;
  for (var t = 0u; t < valid; t += 1u) {
    let idx = bOff + t * e + ch;
    let y = hardswish(seExp[idx]);
    seExp[idx] = y;
    sum += y;
  }
  let invT = 1.0 / f32(max(valid, 1u));
  seMean[b * e + ch] = sum * invT;
}

// Stage 4b: Scale exp channels in-place by SE gate [B, E].
@group(0) @binding(0) var<uniform> scaleP: SeMeanParams;
@group(0) @binding(1) var<storage, read> gateIn: array<f32>;
@group(0) @binding(2) var<storage, read_write> expOut: array<f32>;

@compute @workgroup_size(64)
fn scale_exp_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let ch = gid.x;
  let t = gid.y;
  let b = gid.z;
  let e = scaleP.channels;
  let tMax = scaleP.timesteps;
  if (ch >= e || t >= tMax || b >= scaleP.batch) { return; }
  expOut[(b * tMax + t) * e + ch] *= gateIn[b * e + ch];
}

// Stage 5: Fused head matmul + per-timestep argmax -> u32 token IDs.
@group(0) @binding(0) var<uniform> headP: HeadParams;
@group(0) @binding(1) var<storage, read> headW: array<f32>;
@group(0) @binding(2) var<storage, read> headB: array<f32>;
@group(0) @binding(3) var<storage, read> headX: array<f32>;
@group(0) @binding(4) var<storage, read_write> headOutIds: array<u32>;

var<workgroup> headXCache: array<f32, 256>;
var<workgroup> redVal: array<f32, 64>;
var<workgroup> redIdx: array<u32, 64>;

@compute @workgroup_size(64)
fn head_argmax_main(
  @builtin(workgroup_id) wg: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let t = wg.x;
  let b = wg.y;
  let tid = lid.x;
  let c = headP.channels;
  let row = b * headP.timesteps + t;
  let xBase = row * c;

  for (var k = tid; k < c; k += 64u) {
    headXCache[k] = headX[xBase + k];
  }
  workgroupBarrier();

  var bestVal = -3.402823466e+38;
  var bestIdx = 0u;
  let outPad = headP.outPad;
  let vocab = headP.vocabSize;
  let wBase = headP.wOffset;
  let bBase = headP.bOffset;

  for (var v = tid; v < vocab; v += 64u) {
    var acc = headB[bBase + v];
    for (var k = 0u; k < c; k += 1u) {
      acc += headXCache[k] * headW[wBase + k * outPad + v];
    }
    if (acc > bestVal) {
      bestVal = acc;
      bestIdx = v;
    }
  }

  redVal[tid] = bestVal;
  redIdx[tid] = bestIdx;
  workgroupBarrier();

  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    if (tid < stride) {
      let otherVal = redVal[tid + stride];
      let otherIdx = redIdx[tid + stride];
      if (otherVal > redVal[tid] || (otherVal == redVal[tid] && otherIdx < redIdx[tid])) {
        redVal[tid] = otherVal;
        redIdx[tid] = otherIdx;
      }
    }
    workgroupBarrier();
  }

  if (tid == 0u) {
    headOutIds[row] = redIdx[0];
  }
}
`;

class BinReader {
  constructor(bytes) {
    this.bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
    this.pos = 0;
  }
  expectMagic(magic) {
    for (let i = 0; i < 8; i++) {
      if (this.bytes[this.pos + i] !== magic.charCodeAt(i)) throw new Error(`Expected ${magic} packed model`);
    }
    this.pos += 8;
  }
  u8() { return this.bytes[this.pos++]; }
  u32() { const v = this.view.getUint32(this.pos, true); this.pos += 4; return v; }
  f32s(n) {
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++, this.pos += 4) out[i] = this.view.getFloat32(this.pos, true);
    return out;
  }
  i8s(n) {
    const out = new Int8Array(this.bytes.buffer, this.bytes.byteOffset + this.pos, n);
    this.pos += n;
    return out;
  }
  skipU32s(n) { this.pos += n * 4; }
}

/** Reads a pre-packed Linear layer and converts tiles to coalesced [inp, outPad] Float32Array. */
function readPackedLinear(r) {
  const hasQ8 = r.u8() !== 0;
  const outPad = r.u32();
  const inp = r.u32();
  const b = r.f32s(outPad);
  const w = new Float32Array(inp * outPad);
  const tiles16 = Math.floor(outPad / 16);
  const hasTail8 = (outPad & 8) !== 0;

  if (hasQ8) {
    const k4Count = Math.floor(inp / 4);
    const wq = r.i8s(outPad * inp);
    const scaleW = r.f32s(outPad);
    r.skipU32s(outPad); // w_sum_scaled
    for (let tile = 0; tile < tiles16; tile++) {
      const base = tile * k4Count * 64;
      for (let half = 0; half < 2; half++) {
        for (let lane = 0; lane < 8; lane++) {
          const oc = tile * 16 + half * 8 + lane;
          const s = scaleW[oc];
          for (let k = 0; k < inp; k++) {
            const k4 = k >> 2, r4 = k & 3;
            w[k * outPad + oc] = wq[base + k4 * 64 + half * 32 + lane * 4 + r4] * s;
          }
        }
      }
    }
    if (hasTail8) {
      const base = tiles16 * k4Count * 64;
      for (let lane = 0; lane < 8; lane++) {
        const oc = tiles16 * 16 + lane;
        const s = scaleW[oc];
        for (let k = 0; k < inp; k++) {
          const k4 = k >> 2, r4 = k & 3;
          w[k * outPad + oc] = wq[base + k4 * 32 + lane * 4 + r4] * s;
        }
      }
    }
  } else {
    const packed = r.f32s(outPad * inp);
    for (let tile = 0; tile < tiles16; tile++) {
      const base = tile * inp * 16;
      for (let k = 0; k < inp; k++) {
        for (let lane = 0; lane < 16; lane++) {
          w[k * outPad + tile * 16 + lane] = packed[base + k * 16 + lane];
        }
      }
    }
    if (hasTail8) {
      const base = tiles16 * inp * 16;
      for (let k = 0; k < inp; k++) {
        for (let lane = 0; lane < 8; lane++) {
          w[k * outPad + tiles16 * 16 + lane] = packed[base + k * 8 + lane];
        }
      }
    }
  }
  return { outPad, inp, b, w };
}

function parseIndraBin(bytes) {
  const r = new BinReader(bytes);
  r.expectMagic(INDRA_MAGIC);
  const channels = r.u32();
  const vocabSize = r.u32();
  const stem = readPackedLinear(r);
  const nBlocks = r.u32();
  const blocks = [];
  let maxExpand = channels;
  for (let i = 0; i < nBlocks; i++) {
    const expandChannels = r.u32();
    const seChannels = r.u32();
    maxExpand = Math.max(maxExpand, expandChannels);
    const dwW = r.f32s(channels * 9);
    const dwB = r.f32s(channels);
    const expand = readPackedLinear(r);
    const fc1 = readPackedLinear(r);
    const fc2 = readPackedLinear(r);
    const project = readPackedLinear(r);
    blocks.push({ expandChannels, seChannels, dwW, dwB, expand, fc1, fc2, project });
  }
  const head = readPackedLinear(r);
  return { channels, vocabSize, stem, blocks, head, maxExpand };
}

/** Runs Indra 1D-CNN CTC line recognition purely in WebGPU WGSL directly from packed `INDRA1` weights. */
export class IndraWebGpuRuntime {
  constructor(device, model, assets) {
    Object.assign(this, { device, model, ...assets });
    this.disposed = false;
    this.capBatch = 0;
    this.capSteps = 0;
  }

  static async create(packedBytes, onDeviceLost) {
    const model = parseIndraBin(packedBytes);
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('No WebGPU adapter available');
    const device = await adapter.requestDevice();
    device.lost.then(info => onDeviceLost?.(`GPU device lost: ${info.message || info.reason}`));

    const makeBuf = (usage, dataOrBytes) => {
      const isArr = ArrayBuffer.isView(dataOrBytes);
      const size = Math.max(16, Math.ceil((isArr ? dataOrBytes.byteLength : dataOrBytes) / 4) * 4);
      const buf = device.createBuffer({ size, usage, mappedAtCreation: isArr });
      if (isArr) {
        new Uint8Array(buf.getMappedRange()).set(new Uint8Array(dataOrBytes.buffer, dataOrBytes.byteOffset, dataOrBytes.byteLength));
        buf.unmap();
      }
      return buf;
    };

    const S = GPUBufferUsage.STORAGE;
    const U = GPUBufferUsage.UNIFORM;
    const CD = GPUBufferUsage.COPY_DST;

    // Concatenate all block Linear matrices into two single weight & bias storage buffers.
    const linList = [];
    for (const block of model.blocks) {
      linList.push(block.expand, block.fc1, block.fc2, block.project);
    }
    linList.push(model.head);

    let totalW = 0, totalB = 0;
    for (const l of linList) { l.wOffset = totalW; l.bOffset = totalB; totalW += l.w.length; totalB += l.b.length; }
    const allW = new Float32Array(totalW), allB = new Float32Array(totalB);
    for (const l of linList) { allW.set(l.w, l.wOffset); allB.set(l.b, l.bOffset); }

    const totalDwW = model.blocks.length * model.channels * 9;
    const totalDwB = model.blocks.length * model.channels;
    const allDwW = new Float32Array(totalDwW), allDwB = new Float32Array(totalDwB);
    model.blocks.forEach((blk, idx) => {
      blk.dwWOffset = idx * model.channels * 9;
      blk.dwBOffset = idx * model.channels;
      allDwW.set(blk.dwW, blk.dwWOffset);
      allDwB.set(blk.dwB, blk.dwBOffset);
    });

    const stemWBuf = makeBuf(S | CD, model.stem.w);
    const stemBBuf = makeBuf(S | CD, model.stem.b);
    const linWBuf = makeBuf(S | CD, allW);
    const linBBuf = makeBuf(S | CD, allB);
    const dwWBuf = makeBuf(S | CD, allDwW);
    const dwBBuf = makeBuf(S | CD, allDwB);

    // Uniform parameter ring (1 stem + per block (dw + 4 linears + 2 se) + 1 head) * 256 bytes.
    const slotsCount = 2 + model.blocks.length * 7;
    const paramBytes = slotsCount * ALIGN_UNIFORM;
    const paramBuf = makeBuf(U | CD, paramBytes);
    const paramStaging = new ArrayBuffer(paramBytes);
    const paramU32 = new Uint32Array(paramStaging);

    const module = device.createShaderModule({ code: SHADER_WGSL });
    const makePipe = (entry, layouts) => {
      const bgl = device.createBindGroupLayout({ entries: layouts });
      const pipeline = device.createComputePipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
        compute: { module, entryPoint: entry },
      });
      return { bgl, pipeline };
    };

    const uDyn = { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true } };
    const uStat = { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } };
    const ro = (binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } });
    const rw = (binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } });

    const pipes = {
      stem: makePipe('stem_main', [uStat, ro(1), ro(2), ro(3), ro(4), rw(5)]),
      dw: makePipe('dw_k9_main', [uDyn, ro(1), ro(2), ro(3), ro(4), rw(5)]),
      linear: makePipe('linear_main', [uDyn, ro(1), ro(2), ro(3), rw(4)]),
      seMean: makePipe('se_hswish_mean_main', [uDyn, ro(1), rw(2), rw(3)]),
      scaleExp: makePipe('scale_exp_main', [uDyn, ro(1), rw(2)]),
      headArgmax: makePipe('head_argmax_main', [uStat, ro(1), ro(2), ro(3), rw(4)]),
    };

    return new IndraWebGpuRuntime(device, model, {
      stemWBuf, stemBBuf, linWBuf, linBBuf, dwWBuf, dwBBuf, paramBuf, paramStaging, paramU32, pipes,
      dynamicBufs: [],
    });
  }

  #ensureCapacity(batch, steps) {
    if (batch <= this.capBatch && steps <= this.capSteps) return;
    for (const b of this.dynamicBufs) b.destroy();
    this.capBatch = Math.max(batch, this.capBatch, 16);
    this.capSteps = Math.max(steps, this.capSteps, 128);
    const B = this.capBatch, T = this.capSteps;
    const { channels: C, maxExpand: E } = this.model;
    const S = GPUBufferUsage.STORAGE, CD = GPUBufferUsage.COPY_DST, CS = GPUBufferUsage.COPY_SRC;
    const CR = GPUBufferUsage.MAP_READ;
    const mk = (bytes, usage) => {
      const b = this.device.createBuffer({ size: Math.max(16, bytes), usage });
      this.dynamicBufs.push(b);
      return b;
    };

    this.pixelsBuf = mk(B * T * 32 * 4, S | CD);
    this.widthsBuf = mk(B * 4, S | CD);
    this.validStepsBuf = mk(B * 4, S | CD);
    this.bufA = mk(B * T * C * 4, S);
    this.bufB = mk(B * T * C * 4, S);
    this.bufExp = mk(B * T * E * 4, S);
    this.seBufA = mk(B * E * 4, S);
    this.seBufB = mk(B * E * 4, S);
    this.outIdsBuf = mk(B * T * 4, S | CS);
    this.readbackBuf = mk(B * T * 4, CD | CR);

    const bg = (layout, entries) => this.device.createBindGroup({ layout, entries });
    const P = this.pipes, pU = { buffer: this.paramBuf, size: ALIGN_UNIFORM };
    const { stemWBuf, stemBBuf, linWBuf, linBBuf, dwWBuf, dwBBuf } = this;

    // Pre-build static/dynamic BindGroups cleanly once per capacity resize.
    this.bgs = {
      stem: bg(P.stem.bgl, [
        { binding: 0, resource: { buffer: this.paramBuf, offset: 0, size: 16 } },
        { binding: 1, resource: { buffer: this.pixelsBuf } },
        { binding: 2, resource: { buffer: this.widthsBuf } },
        { binding: 3, resource: { buffer: stemWBuf } },
        { binding: 4, resource: { buffer: stemBBuf } },
        { binding: 5, resource: { buffer: this.bufA } },
      ]),
      dw: bg(P.dw.bgl, [
        { binding: 0, resource: pU },
        { binding: 1, resource: { buffer: this.validStepsBuf } },
        { binding: 2, resource: { buffer: dwWBuf } },
        { binding: 3, resource: { buffer: dwBBuf } },
        { binding: 4, resource: { buffer: this.bufA } },
        { binding: 5, resource: { buffer: this.bufB } },
      ]),
      expand: bg(P.linear.bgl, [
        { binding: 0, resource: pU }, { binding: 1, resource: { buffer: linWBuf } }, { binding: 2, resource: { buffer: linBBuf } },
        { binding: 3, resource: { buffer: this.bufB } }, { binding: 4, resource: { buffer: this.bufExp } },
      ]),
      fc1: bg(P.linear.bgl, [
        { binding: 0, resource: pU }, { binding: 1, resource: { buffer: linWBuf } }, { binding: 2, resource: { buffer: linBBuf } },
        { binding: 3, resource: { buffer: this.seBufA } }, { binding: 4, resource: { buffer: this.seBufB } },
      ]),
      fc2: bg(P.linear.bgl, [
        { binding: 0, resource: pU }, { binding: 1, resource: { buffer: linWBuf } }, { binding: 2, resource: { buffer: linBBuf } },
        { binding: 3, resource: { buffer: this.seBufB } }, { binding: 4, resource: { buffer: this.seBufA } },
      ]),
      project: bg(P.linear.bgl, [
        { binding: 0, resource: pU }, { binding: 1, resource: { buffer: linWBuf } }, { binding: 2, resource: { buffer: linBBuf } },
        { binding: 3, resource: { buffer: this.bufExp } }, { binding: 4, resource: { buffer: this.bufA } },
      ]),
      // Fixed uniform slots: 0 = stem, 1 = headArgmax. Per-block uniforms use dynamic offsets.
      seMean: bg(P.seMean.bgl, [
        { binding: 0, resource: pU },
        { binding: 1, resource: { buffer: this.validStepsBuf } },
        { binding: 2, resource: { buffer: this.bufExp } },
        { binding: 3, resource: { buffer: this.seBufA } },
      ]),
      scaleExp: bg(P.scaleExp.bgl, [
        { binding: 0, resource: pU },
        { binding: 1, resource: { buffer: this.seBufA } },
        { binding: 2, resource: { buffer: this.bufExp } },
      ]),
      headArgmax: bg(P.headArgmax.bgl, [
        { binding: 0, resource: { buffer: this.paramBuf, offset: ALIGN_UNIFORM, size: 32 } },
        { binding: 1, resource: { buffer: linWBuf } },
        { binding: 2, resource: { buffer: linBBuf } },
        { binding: 3, resource: { buffer: this.bufA } },
        { binding: 4, resource: { buffer: this.outIdsBuf } },
      ]),
    };
  }

  async recognizeBatch(items, labels, timing) {
    if (!items.length) return [];
    const started = timing ? performance.now() : 0;
    const B = items.length;
    const widths = new Uint32Array(B);
    const validSteps = new Uint32Array(B);
    let T = 1;
    for (let i = 0; i < B; i++) {
      widths[i] = items[i].width;
      const steps = Math.ceil(items[i].width / 4);
      validSteps[i] = steps;
      if (steps > T) T = steps;
    }
    this.#ensureCapacity(B, T);

    // Pack [B, T, 32] uint32 words cleanly from row-major [32, width] u8 grayscale lines.
    const packedWords = new Uint32Array(B * T * 32);
    packedWords.fill(0xFFFFFFFF);
    const packedBytes = new Uint8Array(packedWords.buffer);
    for (let b = 0; b < B; b++) {
      const { gray, width } = items[b];
      const fullSteps = width >> 2;
      const bWordOff = b * T * 32;
      for (let t = 0; t < fullSteps; t++) {
        const col0 = t * 4;
        const dstWordBase = (bWordOff + t * 32) * 4;
        for (let r = 0; r < 32; r++) {
          const srcOff = r * width + col0;
          const dstOff = dstWordBase + r * 4;
          packedBytes[dstOff] = gray[srcOff];
          packedBytes[dstOff + 1] = gray[srcOff + 1];
          packedBytes[dstOff + 2] = gray[srcOff + 2];
          packedBytes[dstOff + 3] = gray[srcOff + 3];
        }
      }
      if (fullSteps < validSteps[b]) {
        const t = fullSteps, col0 = t * 4, rem = width - col0;
        const dstWordBase = (bWordOff + t * 32) * 4;
        for (let r = 0; r < 32; r++) {
          const srcOff = r * width + col0;
          const dstOff = dstWordBase + r * 4;
          for (let dx = 0; dx < rem; dx++) packedBytes[dstOff + dx] = gray[srcOff + dx];
        }
      }
    }

    const { device, model, paramU32, pipes, bgs } = this;
    const C = model.channels, rows = B * T;
    const writeSlot = (slot, v0, v1, v2, v3, v4 = 0, v5 = 0) => {
      const base = (slot * ALIGN_UNIFORM) >> 2;
      paramU32[base] = v0; paramU32[base + 1] = v1; paramU32[base + 2] = v2;
      paramU32[base + 3] = v3; paramU32[base + 4] = v4; paramU32[base + 5] = v5;
    };

    // Fixed uniform slots: 0=stem, 1=headArgmax. Dynamic block slots start at 2.
    writeSlot(0, B, T, C, 0);
    writeSlot(1, B, T, C, model.vocabSize, model.head.outPad, model.head.wOffset);
    paramU32[((ALIGN_UNIFORM) >> 2) + 6] = model.head.bOffset;

    let slot = 2;
    const blockOffsets = model.blocks.map(blk => {
      const dwSlot = slot++;
      writeSlot(dwSlot, B, T, C, blk.dwWOffset);
      const expSlot = slot++;
      writeSlot(expSlot, rows, blk.expand.inp, blk.expand.outPad, 0, blk.expand.wOffset, blk.expand.bOffset);
      const seSlot = slot++;
      writeSlot(seSlot, B, T, blk.expandChannels, 0);
      const fc1Slot = slot++;
      writeSlot(fc1Slot, B, blk.fc1.inp, blk.fc1.outPad, 2, blk.fc1.wOffset, blk.fc1.bOffset);
      const fc2Slot = slot++;
      writeSlot(fc2Slot, B, blk.fc2.inp, blk.fc2.outPad, 3, blk.fc2.wOffset, blk.fc2.bOffset);
      const projSlot = slot++;
      writeSlot(projSlot, rows, blk.project.inp, blk.project.outPad, 4, blk.project.wOffset, blk.project.bOffset);
      return { blk, dwSlot, expSlot, seSlot, fc1Slot, fc2Slot, projSlot };
    });

    device.queue.writeBuffer(this.pixelsBuf, 0, packedWords);
    device.queue.writeBuffer(this.widthsBuf, 0, widths);
    device.queue.writeBuffer(this.validStepsBuf, 0, validSteps);
    device.queue.writeBuffer(this.paramBuf, 0, this.paramStaging, 0, slot * ALIGN_UNIFORM);

    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();

    pass.setPipeline(pipes.stem.pipeline);
    pass.setBindGroup(0, bgs.stem);
    pass.dispatchWorkgroups(Math.ceil(C / 64), T, B);

    for (const { blk, dwSlot, expSlot, seSlot, fc1Slot, fc2Slot, projSlot } of blockOffsets) {
      const E = blk.expandChannels;
      pass.setPipeline(pipes.dw.pipeline);
      pass.setBindGroup(0, bgs.dw, [dwSlot * ALIGN_UNIFORM]);
      pass.dispatchWorkgroups(Math.ceil(C / 64), T, B);

      pass.setPipeline(pipes.linear.pipeline);
      pass.setBindGroup(0, bgs.expand, [expSlot * ALIGN_UNIFORM]);
      pass.dispatchWorkgroups(Math.ceil(blk.expand.outPad / 16), Math.ceil(rows / 16));

      pass.setPipeline(pipes.seMean.pipeline);
      pass.setBindGroup(0, bgs.seMean, [seSlot * ALIGN_UNIFORM]);
      pass.dispatchWorkgroups(Math.ceil(E / 64), B);

      pass.setPipeline(pipes.linear.pipeline);
      pass.setBindGroup(0, bgs.fc1, [fc1Slot * ALIGN_UNIFORM]);
      pass.dispatchWorkgroups(Math.ceil(blk.fc1.outPad / 16), Math.ceil(B / 16));

      pass.setBindGroup(0, bgs.fc2, [fc2Slot * ALIGN_UNIFORM]);
      pass.dispatchWorkgroups(Math.ceil(blk.fc2.outPad / 16), Math.ceil(B / 16));

      pass.setPipeline(pipes.scaleExp.pipeline);
      pass.setBindGroup(0, bgs.scaleExp, [seSlot * ALIGN_UNIFORM]);
      pass.dispatchWorkgroups(Math.ceil(E / 64), T, B);

      pass.setPipeline(pipes.linear.pipeline);
      pass.setBindGroup(0, bgs.project, [projSlot * ALIGN_UNIFORM]);
      pass.dispatchWorkgroups(Math.ceil(blk.project.outPad / 16), Math.ceil(rows / 16));
    }

    pass.setPipeline(pipes.headArgmax.pipeline);
    pass.setBindGroup(0, bgs.headArgmax);
    pass.dispatchWorkgroups(T, B);
    pass.end();

    const readBytes = rows * 4;
    enc.copyBufferToBuffer(this.outIdsBuf, 0, this.readbackBuf, 0, readBytes);
    device.queue.submit([enc.finish()]);

    await this.readbackBuf.mapAsync(GPUMapMode.READ, 0, readBytes);
    const ids = new Uint32Array(this.readbackBuf.getMappedRange(0, readBytes)).slice();
    this.readbackBuf.unmap();

    if (timing) {
      timing.model_seconds = (timing.model_seconds || 0) + (performance.now() - started) / 1000;
      timing.recognition_lines = (timing.recognition_lines || 0) + B;
    }
    const results = new Array(B);
    for (let b = 0; b < B; b++) {
      results[b] = decodeClassIds({ dims: [1, T], data: ids }, b, validSteps[b], labels);
    }
    return results;
  }

  async recognizePrepared(lines, labels, { batchSize = 16, timing } = {}) {
    if (!lines.length) return [];
    const indexed = lines.map((line, index) => ({ ...line, index })).sort((a, b) => a.width - b.width);
    const results = new Array(lines.length);
    for (let off = 0; off < indexed.length; off += batchSize) {
      const batch = indexed.slice(off, off + batchSize);
      const batchRes = await this.recognizeBatch(batch, labels, timing);
      for (let i = 0; i < batch.length; i++) results[batch[i].index] = batchRes[i];
    }
    return results;
  }

  async recognizeLine(gray, width, labels, timing) {
    const [res] = await this.recognizeBatch([{ gray, width }], labels, timing);
    return res;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const b of this.dynamicBufs) b.destroy();
    for (const b of [this.stemWBuf, this.stemBBuf, this.linWBuf, this.linBBuf, this.dwWBuf, this.dwBBuf, this.paramBuf]) b.destroy();
    this.device.destroy();
  }
}
