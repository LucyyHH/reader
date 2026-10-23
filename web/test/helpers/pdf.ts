/** Build a small, valid PDF without adding a binary fixture to the repository. */
export function makePdf(pageCount = 3, pageHeights: readonly number[] = []): Uint8Array {
  if (!Number.isInteger(pageCount) || pageCount < 1) throw new RangeError('pageCount');
  const objects = new Map<number, string>();
  const pageIds = Array.from({ length: pageCount }, (_, index) => 3 + index * 2);
  const fontId = 3 + pageCount * 2;
  objects.set(1, '<< /Type /Catalog /Pages 2 0 R >>');
  objects.set(2, `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>`);
  for (let index = 0; index < pageCount; index += 1) {
    const pageId = pageIds[index]!;
    const contentId = pageId + 1;
    const height = pageHeights[index] ?? 792;
    if (!Number.isFinite(height) || height <= 0) throw new RangeError('pageHeight');
    const stream = `BT /F1 18 Tf 72 ${height - 72} Td (Reader PDF page ${index + 1}) Tj ET`;
    objects.set(pageId, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 ${height}] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    objects.set(contentId, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  objects.set(fontId, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  const encoder = new TextEncoder();
  let source = '%PDF-1.4\n%fixture\n';
  const offsets = [0];
  for (let id = 1; id <= fontId; id += 1) {
    offsets[id] = encoder.encode(source).length;
    source += `${id} 0 obj\n${objects.get(id)}\nendobj\n`;
  }
  const xref = encoder.encode(source).length;
  source += `xref\n0 ${fontId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= fontId; id += 1) {
    source += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  source += `trailer\n<< /Size ${fontId + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return encoder.encode(source);
}
