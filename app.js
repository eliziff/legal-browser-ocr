import { getDocument, GlobalWorkerOptions, PDFWorker } from 'pdfjs-dist/build/pdf.mjs';
import { createRecognitionPool } from './recognition-pool.js';
import { runtimeDefaults } from './worker-policy.js';
import { cleanModelText, cropToPdfTransform } from './text-layer.js';
import { createSearchablePdf } from './pdf-export.js';
import { ocrModels, ocrTier, DEFAULT_TIER, OCR_DPI } from './ocr-tiers.js';
import { drawScanPage } from './scan-pages.js';
import { createEmbeddedAssets } from './embedded-assets.js';

const embedded = globalThis.LEGAL_OCR_ASSETS;
const packageConfiguration = globalThis.LEGAL_OCR_PACKAGE;
const params = new URLSearchParams(location.search);
const defaultTier = packageConfiguration?.defaultTier || DEFAULT_TIER;
let tier = ocrTier(params.get('tier') || defaultTier);
if (packageConfiguration && !packageConfiguration.models.includes(tier.model)) {
  throw new Error('This tier is not included in this package.');
}
const defaults = runtimeDefaults();
const workerPoolSize = Math.max(1, Number(params.get('pool')) || defaults.workerPoolSize);
const collectTimings = params.get('timing') === '1';
const scanPages = defaults.scanPages && params.get('scanPages') !== '0';
const previewMode = params.get('preview') || 'none';
const showPreviews = previewMode === 'full';

const packaged = embedded && createEmbeddedAssets(embedded, globalThis.LEGAL_OCR_COMPRESSED_ASSETS);
addEventListener('pagehide', event => { if (!event.persisted) packaged?.dispose(); });
const assetUrl = (name, fallback, type = 'application/javascript') => embedded?.[name]
  ? packaged.url(name, type)
  : Promise.resolve(fallback);
const assetBytes = async (name, fallback) => embedded?.[name]
  ? packaged.bytes(name)
  : fetch(fallback).then(response => {
      if (!response.ok) throw new Error(`Asset load failed: ${fallback} (${response.status})`);
      return response.arrayBuffer();
    });
const resolveAbsoluteUrl = path => (typeof path === 'string' && !(path.startsWith('data:') || path.startsWith('blob:')) && typeof location !== 'undefined')
  ? new URL(path, location.href).href
  : path;

GlobalWorkerOptions.workerSrc = await assetUrl('pdfWorker', './dist/pdf.worker.min.mjs');

const $ = id => document.getElementById(id);
if (packageConfiguration) {
  for (const option of [...$('mode').options]) {
    if (!packageConfiguration.models.includes(ocrTier(option.value).model)) option.remove();
  }
}
const pageCanvas = $('page'), overlay = $('overlay'), status = $('status'), text = $('text');
$('terms').href = await assetUrl('packageNotice', './assets/manifest.json', 'application/json');
const context = pageCanvas.getContext('2d'), overlayContext = overlay.getContext('2d');

let pdf, imageBitmap, pdfWorker, pdfWorkerPort, crop, cropTemplate, dragStart;
let loadedFile = null, ocrPages = null, busy = false, modelReady = false;
let recognitionPool;

async function loadRecognizer() {
  modelReady = false;
  recognitionPool?.dispose();
  const pack = ocrModels[tier.model];
  const [codec, model, nativeWasm, workerUrl, detectorUrl, orderUrl] = await Promise.all([
    assetBytes(pack.codec, './' + pack.codec).then(bytes => JSON.parse(new TextDecoder().decode(bytes))),
    assetBytes(pack.model, './' + pack.model),
    assetBytes('nativeWasm', './dist/gravure-native.wasm').then(bytes => new Uint8Array(bytes)),
    assetUrl('recognitionWorker', './dist/recognition-worker.js'),
    assetUrl(tier.detector, './' + tier.detector, 'application/octet-stream').then(resolveAbsoluteUrl),
    tier.order ? assetUrl(tier.order, './' + tier.order, 'application/octet-stream').then(resolveAbsoluteUrl) : Promise.resolve(undefined),
  ]);
  recognitionPool = createRecognitionPool({
    workerUrl,
    nativeWasm,
    model: new Uint8Array(model),
    codec,
    detector: {
      longSide: tier.detectorSide,
      gutter: Boolean(tier.gutter),
      uncovered: Boolean(tier.uncovered),
      fastDownsample: Boolean(tier.fastDownsample),
      modelPath: detectorUrl,
      ...(orderUrl ? { orderPath: orderUrl } : {}),
    },
    options: { backend: 'wasm', workerPoolSize, pageConcurrency: workerPoolSize, collectTimings },
  });
  await recognitionPool.ready;
  modelReady = true;
  status.textContent = `Model ready (${tier.label}). ${loadedFile ? 'Ready to recognize.' : 'Select a PNG or PDF.'}`;
  $('all').disabled = busy || !loadedFile;
}

let ready = loadRecognizer();
ready.catch(error => { status.textContent = `Model failed to load: ${error.message}`; });
$('mode').disabled = true;
ready.then(() => setBusy(busy), () => setBusy(busy));
$('mode').value = params.get('tier') || defaultTier;
$('mode').onchange = async () => {
  if (busy) return;
  invalidateOcr();
  setBusy(true);
  tier = ocrTier($('mode').value);
  try {
    ready = loadRecognizer();
    await ready;
  } catch (error) {
    status.textContent = `Model failed to load: ${error.message}`;
  } finally {
    setBusy(false);
  }
};

window.legalOcrConfiguration = () => ({
  backend: 'wasm',
  tier: $('mode').value,
  model: tier.model,
  workerPoolSize,
  scanPages,
  detectorSide: tier.detectorSide,
  ...recognitionPool?.configuration,
});

function setBusy(value) {
  busy = value;
  for (const id of ['file', 'mode', 'clear']) $(id).disabled = value;
  $('all').disabled = value || !loadedFile || !modelReady;
  $('download').disabled = value || !ocrPages;
}

function invalidateOcr() {
  ocrPages = null;
  $('download').disabled = true;
}

function setCanvasSize(width, height) {
  pageCanvas.width = overlay.width = width;
  pageCanvas.height = overlay.height = height;
}

async function renderPage(number) {
  if (pdf) {
    const page = await pdf.getPage(number), viewport = page.getViewport({ scale: OCR_DPI / 72 });
    setCanvasSize(Math.round(viewport.width), Math.round(viewport.height));
    await page.render({ canvasContext: context, viewport }).promise;
  } else if (imageBitmap) {
    setCanvasSize(imageBitmap.width, imageBitmap.height);
    context.drawImage(imageBitmap, 0, 0);
  }
  crop = cropTemplate ? {
    x: cropTemplate.x * pageCanvas.width,
    y: cropTemplate.y * pageCanvas.height,
    w: cropTemplate.w * pageCanvas.width,
    h: cropTemplate.h * pageCanvas.height,
  } : null;
  drawCrop();
}

function point(event) {
  const box = overlay.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(overlay.width, (event.clientX - box.left) * overlay.width / box.width)),
    y: Math.max(0, Math.min(overlay.height, (event.clientY - box.top) * overlay.height / box.height)),
  };
}

function drawCrop() {
  overlayContext.clearRect(0, 0, overlay.width, overlay.height);
  if (!crop) return;
  overlayContext.fillStyle = 'rgb(180 35 24 / 18%)';
  overlayContext.strokeStyle = '#b42318';
  overlayContext.lineWidth = 3;
  overlayContext.fillRect(crop.x, crop.y, crop.w, crop.h);
  overlayContext.strokeRect(crop.x, crop.y, crop.w, crop.h);
}

overlay.addEventListener('pointerdown', e => {
  if (busy || !loadedFile) return;
  invalidateOcr();
  dragStart = point(e);
  crop = null;
  overlay.setPointerCapture(e.pointerId);
});
overlay.addEventListener('pointermove', e => {
  if (busy || !dragStart) return;
  const p = point(e);
  crop = { x: Math.min(p.x, dragStart.x), y: Math.min(p.y, dragStart.y), w: Math.abs(p.x - dragStart.x), h: Math.abs(p.y - dragStart.y) };
  drawCrop();
});
overlay.addEventListener('pointerup', () => {
  if (busy || !dragStart) return;
  dragStart = null;
  if (crop && (crop.w < 8 || crop.h < 8)) crop = null;
  cropTemplate = crop ? { x: crop.x / overlay.width, y: crop.y / overlay.height, w: crop.w / overlay.width, h: crop.h / overlay.height } : null;
  drawCrop();
  status.textContent = crop ? 'Crop selected for every page.' : 'Crop cleared.';
});
$('clear').onclick = () => {
  if (busy) return;
  invalidateOcr();
  crop = cropTemplate = null;
  drawCrop();
};

$('file').onchange = async () => {
  const file = $('file').files[0];
  if (!file || busy) return;
  setBusy(true);
  invalidateOcr();
  loadedFile = null;
  crop = cropTemplate = dragStart = null;
  $('document').textContent = '';
  text.textContent = '';
  setCanvasSize(1, 1);
  status.textContent = 'Loading page…';
  try {
    if (pdf) await pdf.destroy();
    pdf = null;
    imageBitmap?.close();
    imageBitmap = null;
    pdfWorker?.destroy();
    pdfWorkerPort?.terminate();
    pdfWorker = pdfWorkerPort = undefined;
    await ready;
    if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
      if (embedded?.pdfWorker) {
        pdfWorkerPort = new Worker(GlobalWorkerOptions.workerSrc, { type: 'module' });
        pdfWorker = new PDFWorker({ port: pdfWorkerPort });
      }
      pdf = await getDocument({ data: await file.arrayBuffer(), ...(pdfWorker && { worker: pdfWorker }) }).promise;
    } else {
      imageBitmap = await createImageBitmap(file);
    }
    await renderPage(1);
    loadedFile = file;
    text.textContent = 'Drag a crop or recognize the document.';
    status.textContent = 'Page 1 ready.';
  } catch (error) {
    status.textContent = `Could not load file: ${error.message}`;
  } finally {
    setBusy(false);
  }
};

function cropDocumentCanvas(canvas) {
  if (!cropTemplate) return { canvas, area: null };
  const selected = document.createElement('canvas');
  const area = { x: cropTemplate.x * canvas.width, y: cropTemplate.y * canvas.height, w: cropTemplate.w * canvas.width, h: cropTemplate.h * canvas.height };
  selected.width = Math.max(1, Math.round(area.w));
  selected.height = Math.max(1, Math.round(area.h));
  selected.getContext('2d').drawImage(canvas, area.x, area.y, area.w, area.h, 0, 0, selected.width, selected.height);
  return { canvas: selected, area };
}

async function documentCanvas(number, timing) {
  const canvas = document.createElement('canvas');
  let transform = [1, 0, 0, -1, 0, pageCanvas.height];
  if (pdf) {
    const page = await pdf.getPage(number), viewport = page.getViewport({ scale: OCR_DPI / 72 });
    transform = viewport.transform;
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    if (number === 1) canvas.getContext('2d').drawImage(pageCanvas, 0, 0);
    else {
      const scanned = scanPages && await drawScanPage(page, viewport, canvas);
      if (timing) timing.scan_image_fast_path = Number(scanned);
      if (!scanned) await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    }
  } else {
    canvas.width = pageCanvas.width;
    canvas.height = pageCanvas.height;
    canvas.getContext('2d').drawImage(pageCanvas, 0, 0);
  }
  const selected = cropDocumentCanvas(canvas);
  if (selected.canvas !== canvas) canvas.width = canvas.height = 1;
  return { canvas: selected.canvas, transform: cropToPdfTransform(transform, selected.area, selected.canvas.width, selected.canvas.height) };
}

async function recognizeCanvas(canvas, timing) {
  await ready;
  const started = performance.now();
  const bitmap = await createImageBitmap(canvas);
  const lines = await recognitionPool.recognize({ bitmap, includeLines: true, timing });
  if (timing) timing.inference_seconds = (performance.now() - started) / 1000;
  return { text: cleanModelText(lines.map(line => line.text).join('\n')), lines };
}

window.legalOcrRecognizePage = async () => {
  const started = performance.now(), timing = {};
  const { canvas } = cropDocumentCanvas(pageCanvas);
  try {
    const result = await recognizeCanvas(canvas, timing);
    return { seconds: (performance.now() - started) / 1000, ...timing, text: result.text };
  } finally {
    if (canvas !== pageCanvas) canvas.width = canvas.height = 1;
  }
};

$('all').onclick = async () => {
  if (busy || !loadedFile) return;
  setBusy(true);
  invalidateOcr();
  const target = $('document');
  target.textContent = '';
  text.textContent = 'Waiting…';
  const count = pdf?.numPages || 1, started = performance.now(), results = new Array(count);
  const timings = collectTimings ? new Array(count) : null;
  const entries = [{ pre: text }, ...Array.from({ length: Math.max(0, count - 1) }, (_, index) => {
    const pair = document.createElement('article');
    pair.className = 'pair';
    const img = showPreviews ? document.createElement('img') : null;
    if (img) img.alt = `Page ${index + 2}`;
    else pair.style.gridTemplateColumns = '1fr';
    const copy = document.createElement('div');
    copy.className = 'text';
    const pre = document.createElement('pre');
    pre.textContent = 'Waiting…';
    copy.append(pre);
    if (img) pair.append(img);
    pair.append(copy);
    target.append(pair);
    return { img, pre };
  })];
  let next = 1, done = 0, failed = 0;
  const runner = async () => {
    while (next <= count) {
      const number = next++, entry = entries[number - 1], timing = collectTimings ? {} : undefined, pageStarted = performance.now();
      let canvas;
      try {
        const page = await documentCanvas(number, timing);
        canvas = page.canvas;
        if (timing) timing.render_seconds = (performance.now() - pageStarted) / 1000;
        if (entry.img) entry.img.src = canvas.toDataURL('image/jpeg', 0.72);
        entry.pre.textContent = 'Recognizing…';
        const result = await recognizeCanvas(canvas, timing);
        entry.pre.textContent = result.text;
        results[number - 1] = { lines: result.lines, transform: page.transform };
        if (timing) {
          timing.page_wall_seconds = (performance.now() - pageStarted) / 1000;
          timings[number - 1] = timing;
        }
      } catch (error) {
        failed++;
        entry.pre.textContent = `OCR failed: ${error.message}`;
      } finally {
        if (canvas) canvas.width = canvas.height = 1;
      }
      done++;
      status.textContent = `Processed ${done} of ${count} pages · ${((performance.now() - started) / 1000).toFixed(1)} seconds`;
      await new Promise(requestAnimationFrame);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(count, workerPoolSize) }, runner));
    if (timings) {
      window.legalOcrLastDocumentTimings = timings;
      window.legalOcrLastDocumentLines = results.map(page => page?.lines || []);
    }
    if (failed) {
      status.textContent = recognitionPool?.error?.message || `OCR failed on ${failed} of ${count} pages. Retry recognition before downloading a PDF.`;
    } else {
      ocrPages = results;
      status.textContent = `Done · ${count} pages in ${((performance.now() - started) / 1000).toFixed(2)} seconds. Searchable PDF ready to download.`;
    }
  } catch (error) {
    status.textContent = `OCR failed: ${error.message}`;
  } finally {
    setBusy(false);
  }
};

$('download').onclick = async () => {
  if (busy || !loadedFile || !ocrPages) return;
  setBusy(true);
  status.textContent = 'Adding the text layer to the original pages…';
  try {
    const bytes = await loadedFile.arrayBuffer();
    const output = await createSearchablePdf({ ...(pdf ? { pdfBytes: bytes } : { pngBytes: bytes }), pages: ocrPages });
    const url = URL.createObjectURL(new Blob([output], { type: 'application/pdf' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = loadedFile.name.replace(/\.[^.]+$/, '') + '-searchable.pdf';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    status.textContent = 'Searchable PDF downloaded. Original page appearance preserved.';
  } catch (error) {
    status.textContent = `PDF export failed: ${error.message}`;
  } finally {
    setBusy(false);
  }
};
