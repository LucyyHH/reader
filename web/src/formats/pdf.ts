import workerSrc from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { BookDoc, PdfDocument, PdfRenderOptions, RenderMode } from './types.ts';

const MAX_CANVAS_PIXELS = 16_777_216;
const MAX_CANVAS_DIMENSION = 8_192;

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
type PdfProxy = Awaited<ReturnType<PdfJs['getDocument']>['promise']>;
type PdfPage = Awaited<ReturnType<PdfProxy['getPage']>>;
type RenderTask = ReturnType<PdfPage['render']>;

/** Parse a PDF once and expose its real pages to the fixed-layout reader. */
export async function loadPdf(bytes: Uint8Array = new Uint8Array()): Promise<BookDoc> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // Vitest/SSR uses PDF.js' in-process worker. The browser build receives the
  // Vite-managed worker asset URL instead of trying to import a root-relative
  // `/node_modules/...` URL in Node.
  if (import.meta.env.MODE !== 'test') pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;

  const assets = new URL('../pdfjs/', import.meta.url).href;
  const loadingTask = pdfjs.getDocument({
    // PDF.js may transfer this buffer to its worker. Keep the caller's cached
    // bytes intact so reopening the same offline book remains possible.
    data: bytes.slice(),
    cMapUrl: `${assets}cmaps/`,
    cMapPacked: true,
    iccUrl: `${assets}iccs/`,
    standardFontDataUrl: `${assets}standard_fonts/`,
    wasmUrl: `${assets}wasm/`,
  });

  let proxy: PdfProxy;
  try {
    proxy = await loadingTask.promise;
  } catch (error) {
    await loadingTask.destroy().catch(() => undefined);
    throw error;
  }

  const activeRenders = new Set<RenderTask>();
  let disposed = false;
  const pdf: PdfDocument = {
    async renderPage(pageNumber, canvas, options) {
      if (disposed) throw new Error('PDF 文档已关闭');
      if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > proxy.numPages) {
        throw new RangeError(`PDF 页码超出范围: ${pageNumber}`);
      }
      throwIfAborted(options.signal);

      const page = await proxy.getPage(pageNumber);
      try {
        if (disposed) throw new Error('PDF 文档已关闭');
        throwIfAborted(options.signal);
        await renderPage(page, canvas, options, activeRenders);
      } finally {
        page.cleanup();
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const render of activeRenders) render.cancel();
      activeRenders.clear();
      void loadingTask.destroy().catch(() => undefined);
    },
  };

  const sections = Array.from({ length: proxy.numPages }, (_, index) => {
    const page = index + 1;
    return {
      id: `pdf:${page}`,
      label: `第${page}页`,
      html: '',
      depth: 0,
      render: pdfRenderMode(),
    } as const;
  });

  return {
    format: 'pdf',
    layout: 'fixed',
    render: pdfRenderMode(),
    direction: 'ltr',
    sections,
    toc: sections.map(({ id, label, depth }) => ({ id, label, depth })),
    styles: [],
    resources: new Map(),
    pdf,
    orderedByBook: true,
  };
}

async function renderPage(
  page: PdfPage,
  canvas: HTMLCanvasElement,
  options: PdfRenderOptions,
  activeRenders: Set<RenderTask>,
): Promise<void> {
  const width = positiveSize(options.width, 'width');
  const height = positiveSize(options.height, 'height');
  const natural = page.getViewport({ scale: 1 });
  const cssScale = options.fit === 'width'
    ? width / natural.width
    : Math.min(width / natural.width, height / natural.height);
  const viewport = page.getViewport({ scale: cssScale });
  const requestedPixelRatio = Math.max(1, globalThis.devicePixelRatio || 1);
  const pixelRatio = limitedPixelRatio(viewport.width, viewport.height, requestedPixelRatio);
  const pixelWidth = Math.max(1, Math.floor(viewport.width * pixelRatio));
  const pixelHeight = Math.max(1, Math.floor(viewport.height * pixelRatio));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('浏览器无法创建 PDF 画布');

  canvas.width = pixelWidth;
  canvas.height = pixelHeight;
  canvas.style.width = `${viewport.width}px`;
  canvas.style.height = `${viewport.height}px`;

  const task = page.render({
    canvas,
    canvasContext: context,
    viewport,
    transform: pixelRatio === 1 ? undefined : [pixelRatio, 0, 0, pixelRatio, 0, 0],
  });
  activeRenders.add(task);
  const cancel = () => task.cancel();
  options.signal.addEventListener('abort', cancel, { once: true });
  try {
    await task.promise;
    throwIfAborted(options.signal);
  } catch (error) {
    if (options.signal.aborted) throw abortError(options.signal);
    throw error;
  } finally {
    options.signal.removeEventListener('abort', cancel);
    activeRenders.delete(task);
  }
}

function positiveSize(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`PDF ${name} 必须大于 0`);
  return value;
}

function limitedPixelRatio(width: number, height: number, requested: number): number {
  const byPixels = Math.sqrt(MAX_CANVAS_PIXELS / (width * height));
  const byDimension = Math.min(MAX_CANVAS_DIMENSION / width, MAX_CANVAS_DIMENSION / height);
  return Math.min(requested, byPixels, byDimension);
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal);
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('PDF 页面渲染已取消', 'AbortError');
}

/** Render mode for a PDF page. */
export function pdfRenderMode(): RenderMode {
  return 'document';
}
