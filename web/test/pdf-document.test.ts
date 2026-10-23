import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  numPages: 3,
  rejectLoad: undefined as Error | undefined,
  pendingRender: false,
  getDocument: vi.fn(),
  destroy: vi.fn(async () => undefined),
  getPage: vi.fn(),
  cleanup: vi.fn(),
  render: vi.fn(),
  cancel: vi.fn(),
  resolveRender: undefined as (() => void) | undefined,
  rejectRender: undefined as ((error: Error) => void) | undefined,
}));

vi.mock('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({ default: 'pdf.worker.js' }));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: fake.getDocument,
}));

import { loadPdf } from '../src/formats/pdf.ts';

beforeEach(() => {
  fake.numPages = 3;
  fake.rejectLoad = undefined;
  fake.pendingRender = false;
  fake.resolveRender = undefined;
  fake.rejectRender = undefined;
  for (const mock of [fake.getDocument, fake.destroy, fake.getPage, fake.cleanup, fake.render, fake.cancel]) {
    mock.mockClear();
  }
  fake.getDocument.mockImplementation((options: unknown) => {
    void options;
    const proxy = { numPages: fake.numPages, getPage: fake.getPage };
    return {
      promise: fake.rejectLoad ? Promise.reject(fake.rejectLoad) : Promise.resolve(proxy),
      destroy: fake.destroy,
    };
  });
  fake.getPage.mockResolvedValue({
    getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 200 * scale }),
    render: fake.render,
    cleanup: fake.cleanup,
  });
  fake.render.mockImplementation(() => {
    let promise: Promise<void>;
    if (fake.pendingRender) {
      promise = new Promise<void>((resolve, reject) => {
        fake.resolveRender = resolve;
        fake.rejectRender = reject;
      });
    } else {
      promise = Promise.resolve();
    }
    fake.cancel.mockImplementation(() => fake.rejectRender?.(new Error('cancelled')));
    return { promise, cancel: fake.cancel };
  });
});

describe('PDF document', () => {
  it('creates one lightweight section per real page without pre-rendering', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const doc = await loadPdf(bytes);
    expect(doc.sections.map((section) => section.id)).toEqual(['pdf:1', 'pdf:2', 'pdf:3']);
    expect(doc.toc.map((entry) => entry.label)).toEqual(['第1页', '第2页', '第3页']);
    expect(fake.getPage).not.toHaveBeenCalled();
    const input = fake.getDocument.mock.calls[0]![0] as {
      data: Uint8Array;
      cMapUrl: string;
      iccUrl: string;
      standardFontDataUrl: string;
      wasmUrl: string;
      isEvalSupported?: boolean;
    };
    expect(input.data).toEqual(bytes);
    expect(input.data).not.toBe(bytes);
    expect(input.cMapUrl).toMatch(/\/pdfjs\/cmaps\/$/);
    expect(input.iccUrl).toMatch(/\/pdfjs\/iccs\/$/);
    expect(input.standardFontDataUrl).toMatch(/\/pdfjs\/standard_fonts\/$/);
    expect(input.wasmUrl).toMatch(/\/pdfjs\/wasm\/$/);
    expect(input.isEvalSupported).toBeUndefined();
    doc.pdf?.dispose();
  });

  it('destroys the loading task when parsing fails', async () => {
    fake.rejectLoad = new Error('bad pdf');
    await expect(loadPdf(new Uint8Array([0]))).rejects.toThrow('bad pdf');
    expect(fake.destroy).toHaveBeenCalledOnce();
  });

  it('renders only the requested page using contain sizing and DPR', async () => {
    setDevicePixelRatio(2);
    const doc = await loadPdf(new Uint8Array([1]));
    const canvas = fakeCanvas();
    await doc.pdf!.renderPage(2, canvas, {
      width: 300,
      height: 300,
      fit: 'contain',
      signal: new AbortController().signal,
    });

    expect(fake.getPage).toHaveBeenCalledWith(2);
    expect(fake.render).toHaveBeenCalledWith(expect.objectContaining({
      viewport: { width: 150, height: 300 },
      transform: [2, 0, 0, 2, 0, 0],
    }));
    expect(canvas.width).toBe(300);
    expect(canvas.height).toBe(600);
    expect(canvas.style.width).toBe('150px');
    expect(fake.cleanup).toHaveBeenCalledOnce();
    doc.pdf!.dispose();
  });

  it('caps the backing bitmap for very large viewports', async () => {
    setDevicePixelRatio(4);
    const doc = await loadPdf(new Uint8Array([1]));
    const canvas = fakeCanvas();
    await doc.pdf!.renderPage(1, canvas, {
      width: 50_000,
      height: 100_000,
      fit: 'contain',
      signal: new AbortController().signal,
    });
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(16_777_216);
    expect(canvas.width).toBeLessThanOrEqual(8_192);
    expect(canvas.height).toBeLessThanOrEqual(8_192);
    doc.pdf!.dispose();
  });

  it('lets fit-width exceed the viewport height', async () => {
    setDevicePixelRatio(1);
    const doc = await loadPdf(new Uint8Array([1]));
    const canvas = fakeCanvas();
    await doc.pdf!.renderPage(1, canvas, {
      width: 300,
      height: 100,
      fit: 'width',
      signal: new AbortController().signal,
    });
    expect(fake.render).toHaveBeenCalledWith(expect.objectContaining({
      viewport: { width: 300, height: 600 },
    }));
    expect(canvas.style.height).toBe('600px');
    doc.pdf!.dispose();
  });

  it('cancels an active page render on abort and releases the page', async () => {
    fake.pendingRender = true;
    const doc = await loadPdf(new Uint8Array([1]));
    const controller = new AbortController();
    const rendering = doc.pdf!.renderPage(1, fakeCanvas(), {
      width: 100,
      height: 200,
      fit: 'width',
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(fake.render).toHaveBeenCalledOnce());
    controller.abort();
    await expect(rendering).rejects.toMatchObject({ name: 'AbortError' });
    expect(fake.cancel).toHaveBeenCalledOnce();
    expect(fake.cleanup).toHaveBeenCalledOnce();
    doc.pdf!.dispose();
  });

  it('cancels active rendering and destroys the worker when disposed', async () => {
    fake.pendingRender = true;
    const doc = await loadPdf(new Uint8Array([1]));
    const rendering = doc.pdf!.renderPage(1, fakeCanvas(), {
      width: 100,
      height: 200,
      fit: 'width',
      signal: new AbortController().signal,
    });
    await vi.waitFor(() => expect(fake.render).toHaveBeenCalledOnce());
    doc.pdf!.dispose();
    await expect(rendering).rejects.toThrow('cancelled');
    expect(fake.cancel).toHaveBeenCalledOnce();
    expect(fake.destroy).toHaveBeenCalledOnce();
  });
});

function fakeCanvas(): HTMLCanvasElement {
  return {
    width: 0,
    height: 0,
    style: {},
    getContext: vi.fn(() => ({})),
  } as unknown as HTMLCanvasElement;
}

function setDevicePixelRatio(value: number): void {
  Object.defineProperty(globalThis, 'devicePixelRatio', { configurable: true, value });
}
