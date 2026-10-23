/** Run only against the isolated four-book Reader fixture used by Legado tests. */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const base = process.env.READER_COMPAT_TEST_URL;
if (!base || !['127.0.0.1', 'localhost'].includes(new URL(base).hostname)) {
  throw new Error('Set READER_COMPAT_TEST_URL to an isolated local Reader fixture.');
}
const output = resolve(process.env.UI_REVIEW_DIR ?? 'artifacts/pdf-sync');
await mkdir(output, { recursive: true });
const credentials = { username: 'legadocompat', password: 'test-password-only' };
const instance = await (await fetch(`${base}/api/v1/instance`)).json();
if (instance.userCount === 0) {
  const register = await fetch(`${base}/api/v1/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials),
  });
  assert.ok(register.ok);
}
const login = await fetch(`${base}/api/v1/auth/login`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials),
});
assert.ok(login.ok);
const session = await login.json();
const headers = { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' };
const shelf = await (await fetch(`${base}/api/v1/books`, { headers })).json();
assert.equal(shelf.total, 4, 'never run this harness against a real library');
const book = shelf.items.find(item => item.format === 'pdf');
assert.ok(book);
const progressUrl = `${base}/api/v1/sync/progress/${encodeURIComponent(book.id)}`;
const locator = page => JSON.stringify({ chapter: 'document', spine: 0, block: page, ratio: 0, percent: page / 3 });
const readProgress = async () => (await (await fetch(progressUrl, { headers })).json()).progress;
const readPage = async () => JSON.parse((await readProgress()).locator).block;
const seedTime = Date.now();
const seed = await fetch(progressUrl, { method: 'PUT', headers, body: JSON.stringify({
  locator: locator(3), percentage: 1, chapterTitle: '第3页', device: 'Legado Android', updatedAt: seedTime,
}) });
assert.ok(seed.ok);

const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
});
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const canvas = number => page.locator(`canvas[data-pdf-page="${number}"]`);
const waitFor = async (condition, message, timeout = 20_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await condition()) return;
    await delay(200);
  }
  throw new Error(message);
};
const report = { fixture: base, bookId: book.id, checks: [] };
try {
  await page.goto(`${base}/#/shelf`);
  await page.locator('input[autocomplete="username"]').fill(credentials.username);
  await page.locator('input[type="password"]').fill(credentials.password);
  await page.locator('button[type="submit"]').click();
  await page.locator('.book-card').first().waitFor();
  await page.goto(`${base}/#/book/${encodeURIComponent(book.id)}`);
  await canvas(3).waitFor();
  assert.equal(await page.locator('.progress-scrubber').getAttribute('max'), '3');
  const ink = await canvas(3).evaluate(element => {
    const pixels = element.getContext('2d').getImageData(0, 0, element.width, element.height).data;
    let count = 0;
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index + 3] > 0 && pixels[index] < 150 && pixels[index + 1] < 150 && pixels[index + 2] < 150) count++;
    }
    return count;
  });
  assert.ok(ink > 50, 'PDF.js must draw actual text, not an empty white canvas');
  await delay(4500);
  assert.equal((await readProgress()).updatedAt, seedTime, 'restoring a page must not echo a new reading action');
  report.checks.push('Legado JSON page 3 restored with real PDF pixels and no echo');
  await page.screenshot({ path: `${output}/restored-page-3.png` });

  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await canvas(2).waitFor();
  await waitFor(async () => await readPage() === 2, 'web page 2 did not reach Reader');
  report.checks.push('browser page turn uploaded exact page 2');
  await writeFile(`${output}/web-page-2-ready.json`, JSON.stringify({ base, bookId: book.id, page: 2 }) + '\n');
  console.log('Browser page 2 saved; ready for Legado round trip.');

  if (process.env.READER_PDF_EXPECT_LEGADO === '1') {
    await waitFor(async () => await readPage() === 3, 'Legado did not write page 3', 180_000);
    report.checks.push('Legado JVM client read browser page 2 and wrote page 3');
  } else {
    const response = await fetch(progressUrl, { method: 'PUT', headers, body: JSON.stringify({
      locator: locator(3), percentage: 1, chapterTitle: '第3页', device: 'Legado Android', updatedAt: Date.now(),
    }) });
    assert.ok(response.ok);
  }
  const remoteTime = (await readProgress()).updatedAt;
  await canvas(3).waitFor({ timeout: 50_000 });
  await delay(4500);
  assert.equal((await readProgress()).updatedAt, remoteTime, 'remote follow must not loop back into a write');
  report.checks.push('already-open browser followed newer page 3 without echo');
  await page.screenshot({ path: `${output}/round-trip-page-3.png` });

  await context.setOffline(true);
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await canvas(2).waitFor();
  await delay(2000);
  await context.setOffline(false);
  await waitFor(async () => await readPage() === 2, 'offline page did not upload after reconnect');
  report.checks.push('offline page turn persisted and uploaded after reconnect');
  await page.reload();
  await canvas(2).waitFor();
  report.checks.push('reload restored the exact last page');
  await page.setViewportSize({ width: 390, height: 844 });
  await waitFor(async () => await canvas(2).evaluate(element => element.getBoundingClientRect().width <= 390),
    'mobile PDF canvas did not refit the viewport');
  await page.screenshot({ path: `${output}/mobile-page-2.png` });
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await canvas(1).waitFor();
  await waitFor(async () => await readPage() === 1, 'mobile first page did not sync');
  assert.ok(await page.getByRole('button', { name: '上一页', exact: true }).isDisabled());
  report.checks.push('mobile viewport refit preserved page 2; first-page navigation synced page 1');
  assert.deepEqual(errors, []);
  await writeFile(`${output}/browser-result.json`, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} catch (error) {
  await page.screenshot({ path: `${output}/failure.png` }).catch(() => undefined);
  await writeFile(`${output}/browser-failure.json`, JSON.stringify({
    error: String(error), browserErrors: errors, body: (await page.locator('body').innerText()).slice(0, 2000),
  }, null, 2));
  throw error;
} finally {
  await browser.close();
}
