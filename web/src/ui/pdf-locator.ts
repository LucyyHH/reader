/** The PDF page locator shared with Legado. Pages are one-based. */
interface PdfLocator {
  chapter: 'document';
  spine: 0;
  block: number;
  ratio: 0;
  percent: number;
}

const MAX_PAGE = 2_147_483_647;

function isPage(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_PAGE;
}

/** Restores an exact page only; a document's percentage cannot identify its page. */
export function parsePdfPage(locator: string, pageCount: number): number | null {
  if (!isPage(pageCount)) return null;
  try {
    const parsed: unknown = JSON.parse(locator);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const value = parsed as Partial<PdfLocator>;
    return value.chapter === 'document' && isPage(value.block) && value.block <= pageCount ? value.block : null;
  } catch {
    return null;
  }
}

/** Writes the same fields and page/count percentage as Legado's PDF adapter. */
export function formatPdfLocator(page: number, total: number): string {
  if (!isPage(page) || !isPage(total) || page > total) throw new RangeError('Invalid PDF page');
  return JSON.stringify({ chapter: 'document', spine: 0, block: page, ratio: 0, percent: page / total } satisfies PdfLocator);
}

/** Older browser builds could report only that the PDF document was opened. */
export function isPdfDocumentLocator(value: string): boolean {
  const match = /^r1:([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?):(pdf|document)$/.exec(value);
  return match !== null && Number.isFinite(Number(match[1]));
}
