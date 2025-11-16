import { showLoader, hideLoader, showAlert } from '../ui.js';
import { downloadFile } from '../utils/helpers.js';
import { state } from '../state.js';
import { PDFDocument } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist';

// ---------------------------------------------------------------
// Config – tweak for your needs
// ---------------------------------------------------------------
const CONFIG = {
  renderScale: 2.5, // 2.5 = good quality / speed, 4.166 ≈ 300 DPI
  chunkSize: 3, // pages rendered in one animation frame
  maxParallel: 2, // how many pages render at the same time
};

// ---------------------------------------------------------------
// Re-usable canvas (prevents GC pressure)
// ---------------------------------------------------------------
let canvas: HTMLCanvasElement | null = null;
let ctx: CanvasRenderingContext2D | null = null;

function getCanvas(width: number, height: number) {
  if (!canvas) {
    canvas = document.createElement('canvas');
    ctx = canvas.getContext('2d', { alpha: false })!;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
  }
  canvas.width = width;
  canvas.height = height;
  return { canvas, ctx: ctx! };
}

// ---------------------------------------------------------------
// Helper: original page size in PDF points
// ---------------------------------------------------------------
function originalSize(page: any) {
  const vp = page.getViewport({ scale: 1.0 });
  return { width: vp.width, height: vp.height };
}

// ---------------------------------------------------------------
// Core – render a single page → PNG Uint8Array + original size
// ---------------------------------------------------------------
async function renderPage(page: any, scale: number) {
  const viewport = page.getViewport({ scale });
  const { ctx } = getCanvas(viewport.width, viewport.height);

  await page.render({ canvasContext: ctx, viewport }).promise;

  const blob = await new Promise<Blob>(
    (res) => canvas!.toBlob((b) => res(b!), 'image/png', 1.0) // lossless
  );
  const arrayBuffer = await blob.arrayBuffer();

  return {
    pngBytes: new Uint8Array(arrayBuffer),
    originalSize: originalSize(page),
  };
}

// ---------------------------------------------------------------
// Main flattening routine (browser only)
// ---------------------------------------------------------------
export async function flattenAsImage(
  evt?: any,
  pdfBuffer?: ArrayBuffer,
  filename?: string
) {
  showLoader('Loading PDF for flattening as images…');
  try {
    const name =
      filename || state.files[0].name.replace(/\.[^.]+$/, '') + '_flat.pdf';
    const source = pdfBuffer || (await state.files[0].arrayBuffer());

    // ---- 1. Load source PDF ------------------------------------------------
    const pdf = await pdfjsLib.getDocument({ data: source }).promise;
    const total = pdf.numPages;

    // ---- 2. Pre-fetch all page objects ------------------------------------
    const pagePromises = Array.from({ length: total }, (_, i) =>
      pdf.getPage(i + 1)
    );
    const pages = await Promise.all(pagePromises);

    // ---- 3. Create destination PDF -----------------------------------------
    const pdfDoc = await PDFDocument.create();

    // ---- 4. Render in chunks (keeps UI responsive) -------------------------
    const results: Array<{
      pngBytes: Uint8Array;
      originalSize: { width: number; height: number };
    }> = [];

    for (let startIdx = 0; startIdx < total; startIdx += CONFIG.chunkSize) {
      const endIdx = Math.min(startIdx + CONFIG.chunkSize, total);
      const chunk = pages.slice(startIdx, endIdx);

      // render up to MAX_PARALLEL pages in parallel
      const chunkResults = await Promise.all(
        chunk.map((p) => renderPage(p, CONFIG.renderScale))
      );

      results.push(...chunkResults);

      // update UI
      const progress = Math.round(((startIdx + chunk.length) / total) * 100);
      showLoader(
        `Flattening… ${progress}% (${startIdx + chunk.length}/${total})`
      );

      // let the browser breathe
      await new Promise(requestAnimationFrame);
    }

    // ---- 5. Embed images into the new PDF ----------------------------------
    for (const { pngBytes, originalSize } of results) {
      const img = await pdfDoc.embedPng(pngBytes);
      const page = pdfDoc.addPage([originalSize.width, originalSize.height]);
      page.drawImage(img, {
        x: 0,
        y: 0,
        width: originalSize.width,
        height: originalSize.height,
      });
    }

    // ---- 6. Save & download -------------------------------------------------
    const pdfBytes = await pdfDoc.save({ useObjectStreams: true });
    downloadFile(
      new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }),
      name
    );
  } catch (err: any) {
    console.error(err);
    showAlert('Error', err?.message ?? 'Flattening failed');
  } finally {
    hideLoader();
  }
}
