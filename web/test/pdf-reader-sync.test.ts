// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { act } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReaderApi } from '../src/api/client.ts';
import { ApiError } from '../src/api/errors.ts';
import type { Book, Manifest, Progress, Session } from '../src/api/types.ts';
import type { SyncEngine, SyncStatus } from '../src/core/sync.ts';
import { loadPdf } from '../src/formats/pdf.ts';
import type { BookDoc, PdfDocument } from '../src/formats/types.ts';
import { OfflineStore } from '../src/store/offline.ts';
import { publicationScope } from '../src/store/publications.ts';
import { DEFAULT_APP_SETTINGS } from '../src/store/settings.ts';
import { ReaderScreen } from '../src/ui/reader-screen.tsx';
import { formatPdfLocator } from '../src/ui/pdf-locator.ts';
import { FakeTransport, MemoryBlobs, MemoryKv, makePlatform } from './helpers/env.ts';

vi.mock('../src/formats/pdf.ts', () => ({ loadPdf: vi.fn(), pdfRenderMode: () => 'document' }));

const book: Book = {
  id: 'pdf-one', title: '手册.pdf', author: '作者', publisher: '', language: 'zh', isbn: '',
  description: '', series: '', seriesIndex: null, tags: [], pubdate: '', format: 'pdf',
  coverUrl: null, fileSize: 100, pageCount: 8, source: '', manualFields: [], updatedAt: 1,
};
const nextBook: Book = { ...book, id: 'pdf-two', title: '另一本.pdf' };
const session: Session = {
  user: { id: 'pdf-user', username: 'reader', displayName: '读者', role: 'member', createdAt: 0 },
  accessToken: 'access', accessTokenExpiresAt: 9e15, refreshToken: 'refresh', refreshTokenExpiresAt: 9e15,
};

function pdfDocument(count = 8, render?: PdfDocument['renderPage']) {
  const renderPage = vi.fn<PdfDocument['renderPage']>().mockImplementation(render ?? (async (_, canvas) => {
    canvas.width = 612;
    canvas.height = 792;
  }));
  const dispose = vi.fn();
  const sections = Array.from({ length: count }, (_, index) => ({ id: `pdf:${index + 1}`, label: `第${index + 1}页`, depth: 0 }));
  const doc: BookDoc = {
    format: 'pdf', layout: 'fixed', render: 'document', direction: 'ltr', sections,
    toc: sections, styles: [], resources: new Map(), orderedByBook: true, pdf: { renderPage, dispose },
  };
  return { doc, renderPage, dispose };
}

function progress(page: number, updatedAt: number, target = book): Progress {
  return { bookId: target.id, locator: formatPdfLocator(page, 8), percentage: page / 8,
    chapterTitle: `第${page}页`, device: 'Legado Android', updatedAt };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

beforeAll(() => {
  window.scrollTo = () => {};
  vi.stubGlobal('Blob', NodeBlob);
  globalThis.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  URL.createObjectURL ??= () => 'blob:pdf-test';
  URL.revokeObjectURL ??= () => undefined;
});

beforeEach(() => {
  vi.mocked(loadPdf).mockReset().mockImplementation(async () => pdfDocument().doc);
});

const screens = new Set<ReaderScreen>();
afterEach(async () => {
  await act(async () => {
    for (const screen of screens) screen.dispose();
    screens.clear();
    await Promise.resolve();
  });
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function setup(kv = new MemoryKv(), blobs = new MemoryBlobs()) {
  const transport = new FakeTransport();
  const platform = makePlatform(transport, kv, blobs);
  const api = new ReaderApi(platform, {
    async load() { return session; }, async save() {}, async clear() {},
  });
  api.setBaseUrl('http://pdf.test');
  await api.restore();
  const offline = new OfflineStore(kv);
  await offline.setScope(publicationScope(api.baseUrl, session.user.id));
  let status: SyncStatus = { state: 'idle', pending: false, message: '', lastSyncAt: null };
  const listeners = new Set<(status: SyncStatus) => void>();
  const schedule = vi.fn();
  const sync = {
    status: () => status,
    onStatus(listener: (value: SyncStatus) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    schedule,
  } as unknown as SyncEngine;
  const remote = new Map<string, Progress | null>();
  transport.respondWith(request => {
    const path = new URL(request.url, 'http://pdf.test').pathname;
    const id = decodeURIComponent(path.split('/').at(-1) ?? '');
    if (path.endsWith('/manifest')) {
      const current = path.includes(nextBook.id) ? nextBook : book;
      const manifest: Manifest = { book: current, contentUrl: '', coverUrl: null, files: [] };
      return { status: 200, headers: {}, json: manifest };
    }
    if (path.endsWith('/content')) return { status: 200, headers: {}, bytes: new TextEncoder().encode('%PDF-test') };
    if (path.includes('/sync/progress/')) return { status: 200, headers: {}, json: { progress: remote.get(id) ?? null } };
    return { status: 200, headers: {}, json: {} };
  });
  let screen!: ReaderScreen;
  await act(async () => {
    screen = new ReaderScreen({ api, offline, sync, platform, settings: DEFAULT_APP_SETTINGS,
      onBack() {}, onSettingsChange() {}, onSignedOut: vi.fn() });
    screens.add(screen);
    document.body.append(screen.element);
  });
  const writes = vi.spyOn(offline, 'setProgress');
  return {
    screen, api, offline, transport, platform, remote, writes, schedule,
    async open(target = book) { await act(async () => { await screen.open(target); }); },
    async pull(value: Progress) {
      await offline.applyPulled({ progress: [value], notes: [], serverTime: value.updatedAt });
    },
    async idle() {
      await act(async () => {
        status = { ...status, state: 'idle' };
        for (const listener of listeners) listener(status);
        await Promise.resolve();
      });
    },
    async flush() { await act(async () => { await screen.flushProgress(); }); },
  };
}

function renderedPage(screen: ReaderScreen): number | null {
  const canvas = screen.element.querySelector('book-content')?.shadowRoot?.querySelector('canvas');
  return canvas?.dataset['pdfPage'] ? Number(canvas.dataset['pdfPage']) : null;
}

async function clickNext(screen: ReaderScreen): Promise<void> {
  const button = [...screen.element.querySelectorAll('button')].find(candidate => candidate.textContent?.trim() === '下一页');
  expect(button).toBeDefined();
  expect(button?.disabled).toBe(false);
  await act(async () => { button!.click(); await Promise.resolve(); });
}

async function scrub(screen: ReaderScreen, page: number): Promise<void> {
  const slider = screen.element.querySelector<HTMLInputElement>('input.progress-scrubber');
  expect(slider).not.toBeNull();
  expect(slider?.disabled).toBe(false);
  await act(async () => {
    slider!.value = String(page);
    slider!.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
}

describe('PDF pages shared with Legado', () => {
  it('restores an exact Legado page without dirtying progress or echoing it to sync', async () => {
    const env = await setup();
    env.remote.set(book.id, progress(3, 20));
    await env.open();
    expect(renderedPage(env.screen)).toBe(3);
    expect(env.screen.element.querySelector<HTMLInputElement>('input.progress-scrubber')?.value).toBe('3');
    await env.flush();
    expect(env.writes).not.toHaveBeenCalled();
    expect(env.offline.current.dirtyProgress).toEqual([]);
    expect(env.schedule).not.toHaveBeenCalled();
  });

  it('caches an exact Legado restore without dirtying it and immediately reopens that page offline', async () => {
    const kv = new MemoryKv(); const blobs = new MemoryBlobs();
    const first = await setup(kv, blobs);
    first.remote.set(book.id, progress(3, 20));
    await first.open();
    expect(first.offline.progressFor(book.id)).toMatchObject({ locator: formatPdfLocator(3, 8), updatedAt: 20 });
    expect(first.offline.current.dirtyProgress).toEqual([]);
    expect(first.writes).not.toHaveBeenCalled();
    await act(async () => { first.screen.dispose(); screens.delete(first.screen); });

    const offline = await setup(kv, blobs);
    offline.platform.setOnline(false);
    offline.transport.failWith(new ApiError('offline', 'network unavailable'));
    await offline.open(); await offline.flush();
    expect(renderedPage(offline.screen)).toBe(3);
    expect(offline.offline.progressFor(book.id)).toMatchObject({ locator: formatPdfLocator(3, 8), updatedAt: 20 });
    expect(offline.offline.current.dirtyProgress).toEqual([]);
    expect(offline.writes).not.toHaveBeenCalled();
    expect(offline.schedule).not.toHaveBeenCalled();
    expect(offline.transport.requests.some(request => request.url.endsWith('/content'))).toBe(false);
  });

  it('keeps a newer local exact page when the remote device is stale', async () => {
    const env = await setup();
    await env.pull(progress(6, 30));
    env.remote.set(book.id, progress(2, 20));
    await env.open(); await env.flush();
    expect(renderedPage(env.screen)).toBe(6);
    expect(env.offline.progressFor(book.id)?.locator).toBe(formatPdfLocator(6, 8));
    expect(env.writes).not.toHaveBeenCalled();
    expect(env.schedule).not.toHaveBeenCalled();
  });

  it('preserves a known exact page when a newer old browser locator only identifies the document', async () => {
    const env = await setup();
    await env.pull(progress(5, 20));
    env.remote.set(book.id, { ...progress(1, 30), locator: 'r1:0.0000:pdf', percentage: 0 });
    await env.open(); await env.flush();
    expect(renderedPage(env.screen)).toBe(5);
    expect(env.writes).not.toHaveBeenCalled();
    expect(env.offline.current.dirtyProgress).toEqual([]);
    expect(env.schedule).not.toHaveBeenCalled();
  });

  it.each(['r1:0.0000:document', '{"chapter":"document","block":9}', '{"chapter":"document","block":0}', '{broken'])('opens a safe first page without publishing the fallback for %s', async locator => {
    const env = await setup();
    env.remote.set(book.id, { ...progress(1, 30), locator });
    await env.open(); await env.flush();
    expect(renderedPage(env.screen)).toBe(1);
    expect(env.writes).not.toHaveBeenCalled();
    expect(env.offline.current.dirtyProgress).toEqual([]);
    expect(env.schedule).not.toHaveBeenCalled();
  });

  it('records a page turn at the action time and flushes one-based JSON with page/count progress', async () => {
    const env = await setup(); await env.open();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    await clickNext(env.screen);
    expect(renderedPage(env.screen)).toBe(2);
    now.mockReturnValue(5000);
    await env.flush();
    const saved = env.offline.progressFor(book.id);
    expect(saved).toMatchObject({ bookId: book.id, chapterTitle: '第2页', percentage: 0.25, updatedAt: 1000 });
    expect(JSON.parse(saved!.locator)).toEqual({ chapter: 'document', spine: 0, block: 2, ratio: 0, percent: 0.25 });
    expect(env.schedule).toHaveBeenCalledOnce();
  });

  it('increments timestamps for later page actions in the same millisecond', async () => {
    const env = await setup(); await env.open();
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    await clickNext(env.screen); await env.flush();
    const first = env.offline.progressFor(book.id)!;
    await clickNext(env.screen); await env.flush();
    const second = env.offline.progressFor(book.id)!;
    expect(first.updatedAt).toBe(1000);
    expect(second.updatedAt).toBeGreaterThan(first.updatedAt);
    expect(JSON.parse(second.locator).block).toBe(3);
  });

  it('scrubs to a real PDF page and stores that exact page on flush', async () => {
    const env = await setup(); await env.open();
    expect(env.screen.element.querySelector<HTMLInputElement>('input.progress-scrubber')?.max).toBe('8');
    await scrub(env.screen, 7); await env.flush();
    expect(renderedPage(env.screen)).toBe(7);
    expect(env.offline.progressFor(book.id)).toMatchObject({ locator: formatPdfLocator(7, 8), percentage: 7 / 8, chapterTitle: '第7页' });
  });

  it('applies a newer exact page pulled while open without echoing a local write', async () => {
    const env = await setup();
    env.remote.set(book.id, progress(2, 20));
    await env.open();
    await env.pull(progress(6, 100)); await env.idle();
    await vi.waitFor(() => expect(renderedPage(env.screen)).toBe(6));
    await env.flush();
    expect(env.writes).not.toHaveBeenCalled();
    expect(env.offline.current.dirtyProgress).toEqual([]);
    expect(env.schedule).not.toHaveBeenCalled();
  });

  it('retains and caches the current exact page at the newer document-only timestamp before offline reopening', async () => {
    const kv = new MemoryKv(); const blobs = new MemoryBlobs();
    const first = await setup(kv, blobs);
    first.remote.set(book.id, progress(5, 20));
    await first.open();
    await first.pull({ ...progress(1, 30), locator: 'r1:0.0000:pdf', percentage: 0 });
    await first.idle();
    await vi.waitFor(() => expect(first.offline.progressFor(book.id)).toMatchObject({ locator: formatPdfLocator(5, 8), updatedAt: 30 }));
    expect(renderedPage(first.screen)).toBe(5);
    expect(first.offline.current.dirtyProgress).toEqual([]);
    expect(first.writes).not.toHaveBeenCalled();
    expect(first.schedule).not.toHaveBeenCalled();
    await act(async () => { first.screen.dispose(); screens.delete(first.screen); });

    const offline = await setup(kv, blobs);
    offline.platform.setOnline(false);
    offline.transport.failWith(new ApiError('offline', 'network unavailable'));
    await offline.open(); await offline.flush();
    expect(renderedPage(offline.screen)).toBe(5);
    expect(offline.offline.progressFor(book.id)).toMatchObject({ locator: formatPdfLocator(5, 8), updatedAt: 30 });
    expect(offline.offline.current.dirtyProgress).toEqual([]);
    expect(offline.writes).not.toHaveBeenCalled();
    expect(offline.schedule).not.toHaveBeenCalled();
  });

  it('keeps a pending local page when an idle pull lands before its debounce flush', async () => {
    const env = await setup();
    env.remote.set(book.id, progress(2, 20));
    await env.open();
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    await clickNext(env.screen);
    await env.pull(progress(7, 900)); await env.idle();
    expect(renderedPage(env.screen)).toBe(3);
    await env.flush();
    expect(env.offline.progressFor(book.id)).toMatchObject({ locator: formatPdfLocator(3, 8), updatedAt: 1000 });
  });

  it('does not render or save a remote result that arrives after disposal', async () => {
    const env = await setup();
    const remote = deferred<Progress | null>();
    const get = vi.spyOn(env.api, 'getProgress').mockReturnValue(remote.promise);
    const doc = pdfDocument(); vi.mocked(loadPdf).mockResolvedValue(doc.doc);
    let opening!: Promise<void>;
    await act(async () => {
      opening = env.screen.open(book);
      await vi.waitFor(() => expect(get).toHaveBeenCalled());
    });
    await act(async () => { env.screen.dispose(); screens.delete(env.screen); });
    remote.resolve(progress(7, 30));
    await act(async () => { await opening; });
    expect(env.screen.element.isConnected).toBe(false);
    expect(doc.renderPage).not.toHaveBeenCalled();
    expect(env.writes).not.toHaveBeenCalled();
    expect(env.schedule).not.toHaveBeenCalled();
  });

  it('keeps the new book when the old book remote lookup completes late', async () => {
    const env = await setup();
    const remote = deferred<Progress | null>();
    const get = vi.spyOn(env.api, 'getProgress').mockImplementation(id => id === book.id ? remote.promise : Promise.resolve(null));
    let opening!: Promise<void>;
    await act(async () => {
      opening = env.screen.open(book);
      await vi.waitFor(() => expect(get).toHaveBeenCalledWith(book.id, expect.anything()));
    });
    await env.open(nextBook);
    expect(renderedPage(env.screen)).toBe(1);
    remote.resolve(progress(7, 30)); await act(async () => { await opening; });
    expect(env.screen.element.textContent).toContain(nextBook.title);
    expect(renderedPage(env.screen)).toBe(1);
    await env.flush();
    expect(env.writes).not.toHaveBeenCalled();
  });

  it('retires an old PDF render before the next book is opened', async () => {
    const env = await setup();
    const finished = deferred<void>();
    const old = pdfDocument(8, async (_, canvas) => { await finished.promise; canvas.width = 612; canvas.height = 792; });
    const next = pdfDocument();
    vi.mocked(loadPdf).mockResolvedValueOnce(old.doc).mockResolvedValueOnce(next.doc);
    env.remote.set(book.id, progress(3, 20));
    let opening!: Promise<void>;
    await act(async () => {
      opening = env.screen.open(book);
      await vi.waitFor(() => expect(old.renderPage).toHaveBeenCalled());
    });
    const oldSignal = old.renderPage.mock.calls[0]![2].signal;
    await env.open(nextBook);
    expect(oldSignal.aborted).toBe(true);
    expect(old.dispose).toHaveBeenCalledOnce();
    finished.resolve(); await act(async () => { await opening; });
    expect(env.screen.element.textContent).toContain(nextBook.title);
    expect(renderedPage(env.screen)).toBe(1);
    await env.flush();
    expect(env.writes).not.toHaveBeenCalled();
  });

  it('reopens a cached PDF offline on its last locally saved page', async () => {
    const kv = new MemoryKv(); const blobs = new MemoryBlobs();
    const first = await setup(kv, blobs); await first.open();
    await scrub(first.screen, 7); await first.flush();
    await act(async () => { first.screen.dispose(); screens.delete(first.screen); });
    const offline = await setup(kv, blobs);
    offline.platform.setOnline(false);
    offline.transport.failWith(new ApiError('offline', 'network unavailable'));
    await offline.open(); await offline.flush();
    expect(renderedPage(offline.screen)).toBe(7);
    expect(offline.writes).not.toHaveBeenCalled();
    expect(offline.transport.requests.some(request => request.url.endsWith('/content'))).toBe(false);
    expect(offline.schedule).not.toHaveBeenCalled();
  });
});
