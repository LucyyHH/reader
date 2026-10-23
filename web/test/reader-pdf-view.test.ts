// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookDoc, PdfDocument, PdfRenderOptions } from '../src/formats/types.ts';
import { formatPdfLocator } from '../src/ui/pdf-locator.ts';
import { ReaderView, type Position } from '../src/ui/reader-view.ts';

interface PendingRender {
  page: number;
  canvas: HTMLCanvasElement;
  options: PdfRenderOptions;
  resolve(): void;
  reject(error: Error): void;
}

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  constructor(private readonly callback: ResizeObserverCallback) {
    MockResizeObserver.instances.push(this);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  fire(): void { this.callback([], this as unknown as ResizeObserver); }
}

beforeAll(() => {
  Object.defineProperty(globalThis, 'ResizeObserver', { value: MockResizeObserver, configurable: true });
});

beforeEach(() => {
  MockResizeObserver.instances = [];
});

afterEach(() => {
  document.body.replaceChildren();
});

function pdfDoc(pageCount: number, pending: PendingRender[]): BookDoc {
  const pdf: PdfDocument = {
    renderPage: vi.fn((page, canvas, options) => new Promise<void>((resolve, reject) => {
      // Deliberately ignore AbortSignal here. ReaderView must still reject a
      // late renderer result, because not every renderer can stop immediately.
      pending.push({
        page,
        canvas,
        options,
        resolve() {
          canvas.dataset['paintedPage'] = String(page);
          resolve();
        },
        reject,
      });
    })),
    dispose: vi.fn(),
  };
  return {
    format: 'pdf',
    layout: 'fixed',
    render: 'document',
    direction: 'ltr',
    sections: Array.from({ length: pageCount }, (_, index) => ({
      id: `pdf:${index + 1}`,
      label: `第${index + 1}页`,
      depth: 0,
      render: 'document',
    })),
    toc: [],
    styles: [],
    resources: new Map(),
    pdf,
    orderedByBook: true,
  };
}

function setup(pageCount = 8): {
  view: ReaderView;
  pending: PendingRender[];
  positions: Position[];
  errors: unknown[];
  doc: BookDoc;
} {
  const pending: PendingRender[] = [];
  const positions: Position[] = [];
  const errors: unknown[] = [];
  const container = document.createElement('div');
  document.body.append(container);
  const doc = pdfDoc(pageCount, pending);
  const view = new ReaderView({
    container,
    doc,
    onPositionChange: position => positions.push(position),
    onRenderError: error => errors.push(error),
  });
  Object.defineProperties(view.elementHost, {
    clientWidth: { value: 360, configurable: true },
    clientHeight: { value: 640, configurable: true },
  });
  return { view, pending, positions, errors, doc };
}

function canvas(view: ReaderView): HTMLCanvasElement | null {
  return view.elementHost.shadowRoot?.querySelector<HTMLCanvasElement>('canvas[data-pdf-page]') ?? null;
}

async function finish(render: PendingRender, promise: Promise<unknown>): Promise<void> {
  render.resolve();
  await promise;
}

describe('ReaderView PDF pages', () => {
  it('draws only the requested real page and reports first/last page locators', async () => {
    const { view, pending, positions } = setup(8);
    const first = view.open(0);
    expect(view.isPdfRendering).toBe(true);
    expect(pending.map(render => render.page)).toEqual([1]);
    expect(pending[0]!.options).toMatchObject({ width: 360, height: 640, fit: 'contain' });
    await finish(pending[0]!, first);
    expect(view.isPdfRendering).toBe(false);

    expect(canvas(view)?.dataset['pdfPage']).toBe('1');
    expect(canvas(view)?.dataset['paintedPage']).toBe('1');
    expect(canvas(view)?.getAttribute('aria-label')).toBe('第1页');
    expect(view.position()).toMatchObject({
      pageInChapter: 1,
      chapterPages: 8,
      percentage: 1 / 8,
      locator: formatPdfLocator(1, 8),
    });

    const last = view.open(7);
    await finish(pending[1]!, last);
    expect(canvas(view)?.dataset['pdfPage']).toBe('8');
    expect(view.position()).toMatchObject({
      pageInChapter: 8,
      chapterPages: 8,
      percentage: 1,
      locator: formatPdfLocator(8, 8),
    });
    expect(positions.map(position => position.locator)).toEqual([
      formatPdfLocator(1, 8),
      formatPdfLocator(8, 8),
    ]);
  });

  it('renders into the flow content width after subtracting phone page margins', async () => {
    const { view, pending } = setup(8);
    Object.defineProperty(view.elementHost, 'clientWidth', { value: 390, configurable: true });
    // Before the first page is painted the flow may contain only its padding.
    // That non-zero outer width is not a usable 0px content box, so measurement
    // must continue to the host and still subtract the flow margins there.
    Object.defineProperty(view.elementHost.flow, 'clientWidth', { value: 48, configurable: true });
    view.elementHost.flow.style.paddingLeft = '24px';
    view.elementHost.flow.style.paddingRight = '24px';

    const opening = view.open(0);
    expect(pending[0]!.options.width).toBe(342);
    await finish(pending[0]!, opening);
  });

  it('renders into the flow content height after subtracting block padding', async () => {
    const { view, pending } = setup(8);
    Object.defineProperty(view.elementHost, 'clientHeight', { value: 700, configurable: true });
    Object.defineProperty(view.elementHost.flow, 'clientHeight', { value: 48, configurable: true });
    view.elementHost.flow.style.paddingTop = '24px';
    view.elementHost.flow.style.paddingBottom = '24px';

    const opening = view.open(0);
    expect(pending[0]!.options.height).toBe(652);
    await finish(pending[0]!, opening);
  });

  it('restores Legado JSON and seeks by the PDF-wide page number', async () => {
    const { view, pending, positions } = setup(8);
    const restored = view.openLocator(formatPdfLocator(3, 8));
    await finish(pending[0]!, restored);
    expect(await restored).toBe(true);
    expect(view.currentSectionIndex()).toBe(2);
    expect(canvas(view)?.dataset['pdfPage']).toBe('3');

    const sought = view.seekPageInChapter(5);
    await finish(pending[1]!, sought);
    expect(view.currentSectionIndex()).toBe(5);
    expect(canvas(view)?.dataset['pdfPage']).toBe('6');
    expect(positions.at(-1)?.locator).toBe(formatPdfLocator(6, 8));
  });

  it('keeps page 4 when late page 3 and page 8 renders finish afterwards', async () => {
    const { view, pending, positions } = setup(8);
    const page3 = view.open(2);
    const page8 = view.open(7);
    const page4 = view.open(3);
    expect(pending.map(render => render.page)).toEqual([3, 8, 4]);

    await finish(pending[2]!, page4);
    expect(canvas(view)?.dataset['paintedPage']).toBe('4');
    await finish(pending[1]!, page8);
    await finish(pending[0]!, page3);

    expect(canvas(view)?.dataset['paintedPage']).toBe('4');
    expect(view.currentSectionIndex()).toBe(3);
    expect(positions.map(position => position.locator)).toEqual([formatPdfLocator(4, 8)]);
  });

  it('continues rapid next and previous turns from the latest requested page', async () => {
    const { view, pending, positions } = setup(8);
    const opened = view.open(3);
    await finish(pending[0]!, opened);

    const next5 = view.next();
    const next6 = view.next();
    expect(pending.slice(1).map(render => render.page)).toEqual([5, 6]);
    await finish(pending[2]!, next6);
    await finish(pending[1]!, next5);
    expect(view.currentSectionIndex()).toBe(5);
    expect(canvas(view)?.dataset['pdfPage']).toBe('6');

    const previous5 = view.previous();
    const previous4 = view.previous();
    expect(pending.slice(3).map(render => render.page)).toEqual([5, 4]);
    await finish(pending[4]!, previous4);
    await finish(pending[3]!, previous5);
    expect(view.currentSectionIndex()).toBe(3);
    expect(canvas(view)?.dataset['pdfPage']).toBe('4');
    expect(positions.map(position => position.locator)).toEqual([
      formatPdfLocator(4, 8),
      formatPdfLocator(6, 8),
      formatPdfLocator(4, 8),
    ]);
  });

  it('does not let an older failed turn roll back a newer requested target', async () => {
    const { view, pending } = setup(8);
    const opened = view.open(0);
    await finish(pending[0]!, opened);

    const page2 = view.next();
    const page3 = view.next();
    pending[1]!.reject(new Error('late page 2 failure'));
    await page2;
    const page4 = view.next();
    expect(pending.map(render => render.page)).toEqual([1, 2, 3, 4]);

    await finish(pending[3]!, page4);
    await finish(pending[2]!, page3);
    expect(view.currentSectionIndex()).toBe(3);
    expect(canvas(view)?.dataset['pdfPage']).toBe('4');
  });

  it('keeps the last successful page and progress when drawing the next page fails', async () => {
    const { view, pending, positions, errors } = setup(8);
    const opened = view.open(1);
    await finish(pending[0]!, opened);
    const failed = view.open(5);
    const error = new Error('page damaged');
    pending[1]!.reject(error);
    await expect(failed).rejects.toThrow('page damaged');

    expect(view.isPdfRendering).toBe(false);
    expect(canvas(view)?.dataset['pdfPage']).toBe('2');
    expect(view.currentSectionIndex()).toBe(1);
    expect(positions.map(position => position.locator)).toEqual([formatPdfLocator(2, 8)]);
    expect(errors).toEqual([error]);
  });

  it('does not publish or replace a page after the view is disposed', async () => {
    const { view, pending, positions, doc } = setup(8);
    const opening = view.open(4);
    expect(view.isPdfRendering).toBe(true);
    view.dispose();
    expect(view.isPdfRendering).toBe(false);
    await finish(pending[0]!, opening);

    expect(positions).toEqual([]);
    expect(canvas(view)).toBeNull();
    expect(doc.pdf?.dispose).not.toHaveBeenCalled();
  });

  it('redraws the same page for fit and resize without another position event', async () => {
    const { view, pending, positions } = setup(8);
    const opened = view.open(2);
    await finish(pending[0]!, opened);
    expect(positions).toHaveLength(1);

    view.applySettings({ fit: 'width' });
    expect(pending[1]!.page).toBe(3);
    expect(pending[1]!.options.fit).toBe('width');
    pending[1]!.resolve();
    await Promise.resolve();
    expect(positions).toHaveLength(1);

    MockResizeObserver.instances.at(-1)?.fire();
    expect(pending[2]!.page).toBe(3);
    pending[2]!.resolve();
    await Promise.resolve();
    expect(canvas(view)?.dataset['pdfPage']).toBe('3');
    expect(positions).toHaveLength(1);
  });

  it('defers resize redraw until an in-flight page turn has committed', async () => {
    const { view, pending, positions } = setup(8);
    const first = view.open(0);
    await finish(pending[0]!, first);

    const turning = view.open(4);
    MockResizeObserver.instances.at(-1)?.fire();
    expect(pending).toHaveLength(2);
    expect(pending[1]!.options.signal.aborted).toBe(false);
    await finish(pending[1]!, turning);

    // The deferred redraw uses the page just reached, not the old committed page.
    expect(pending[2]!.page).toBe(5);
    expect(positions.map(position => position.locator)).toEqual([
      formatPdfLocator(1, 8),
      formatPdfLocator(5, 8),
    ]);
    pending[2]!.resolve();
    await Promise.resolve();
    expect(positions).toHaveLength(2);
    expect(canvas(view)?.dataset['pdfPage']).toBe('5');
  });
});
