import { describe, expect, it } from 'vitest';
import type { BookDoc } from '../src/formats/types.ts';
import { parseLocator } from '../src/ui/locator.ts';
import { formatPdfLocator, isPdfDocumentLocator, parsePdfPage } from '../src/ui/pdf-locator.ts';

function pdf(pageCount: number): BookDoc {
  return {
    format: 'pdf', layout: 'fixed', render: 'document', direction: 'ltr',
    sections: Array.from({ length: pageCount }, (_, index) => ({ id: `pdf:${index + 1}`, label: `第${index + 1}页`, depth: 0 })),
    toc: [], styles: [], resources: new Map(), orderedByBook: true,
  };
}

describe('PDF page locators', () => {
  it('writes the exact JSON contract understood by Legado', () => {
    const value = formatPdfLocator(3, 10);
    expect(JSON.parse(value)).toEqual({ chapter: 'document', spine: 0, block: 3, ratio: 0, percent: 0.3 });
    expect(parsePdfPage(value, 10)).toBe(3);
    expect(parseLocator(value, pdf(10))).toEqual({ sectionId: 'pdf:3', offset: 0, percentage: 0.3 });
  });

  it.each([1, 10])('restores the boundary page %s', page => {
    expect(parsePdfPage(formatPdfLocator(page, 10), 10)).toBe(page);
    expect(parseLocator(formatPdfLocator(page, 10), pdf(10))?.percentage).toBe(page / 10);
  });

  it('uses the explicit page even when the stored percentage disagrees', () => {
    const value = '{"chapter":"document","spine":0,"block":3,"ratio":0,"percent":0.9}';
    expect(parsePdfPage(value, 10)).toBe(3);
    expect(parseLocator(value, pdf(10))?.percentage).toBe(0.3);
    expect(parsePdfPage('{"chapter":"document","percent":0.9}', 10)).toBeNull();
  });

  it.each([
    '', 'not json', '{', 'null', '[]', '3', '3garbage',
    '{"chapter":"other","block":3}', '{"block":3}',
    '{"chapter":"document","block":0}', '{"chapter":"document","block":-1}',
    '{"chapter":"document","block":1.5}', '{"chapter":"document","block":11}',
    '{"chapter":"document","block":"3"}', '{"chapter":"document","block":true}',
    '{"chapter":"document","block":1e309}', '{"chapter":"document","block":NaN}',
    '{"chapter":"document","block":2147483648}',
  ])('rejects an invalid or out-of-range page: %s', value => {
    expect(parsePdfPage(value, 10)).toBeNull();
    expect(parseLocator(value, pdf(10))).toBeNull();
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])('refuses an invalid page count %s', count => {
    expect(parsePdfPage('{"chapter":"document","block":1}', count)).toBeNull();
    expect(() => formatPdfLocator(1, count)).toThrow(RangeError);
  });

  it.each([0, -1, 1.5, 11, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])('refuses to write an invalid page %s', page => {
    expect(() => formatPdfLocator(page, 10)).toThrow(RangeError);
  });

  it.each(['r1:0.0000:pdf', 'r1:1.0000:document', 'r1:0.42:pdf'])('recognises an old document-only locator without guessing a page: %s', value => {
    expect(isPdfDocumentLocator(value)).toBe(true);
    expect(parsePdfPage(value, 10)).toBeNull();
    expect(parseLocator(value, pdf(10))).toEqual({ sectionId: 'pdf:1', offset: 0, percentage: 0.1 });
  });

  it.each(['r1:NaN:pdf', 'r1:Infinity:document', 'r1:0.2junk:pdf', 'r1::pdf', 'r1:0.2:pdf:3', 'r2:0.0:pdf', 'pdf', 'document'])('does not call an unrelated or malformed locator document-level: %s', value => {
    expect(isPdfDocumentLocator(value)).toBe(false);
  });

  it('does not interpret PDF JSON as an EPUB position or restore a PDF with no pages', () => {
    const doc = pdf(10);
    expect(parseLocator(formatPdfLocator(3, 10), { ...doc, format: 'epub' })).toBeNull();
    expect(parseLocator('r1:0.0000:pdf', pdf(0))).toBeNull();
    expect(parseLocator(formatPdfLocator(3, 10), pdf(0))).toBeNull();
  });
});
