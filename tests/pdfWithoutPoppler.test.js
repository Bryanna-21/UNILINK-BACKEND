const test = require("node:test");
const assert = require("node:assert");
const { renderDocumentBuffer } = require("../src/utils/documentRenderer");

// A two-page PDF with one line of text on each page.
function twoPagePdf() {
  const page = (content) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 5 0 R >> >> /Contents ${content} 0 R >>`;
  const stream = (text) => { const s = `BT /F1 28 Tf 30 200 Td (${text}) Tj ET`; return `<< /Length ${s.length} >>\nstream\n${s}\nendstream`; };
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>", page(6), page(7), "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", stream("Page one"), stream("Page two")];
  return Buffer.from(`%PDF-1.4\n${objects.map((o, i) => `${i + 1} 0 obj\n${o}\nendobj\n`).join("")}trailer\n<< /Root 1 0 R >>\n%%EOF`);
}

test("PDF pages are drawn even when poppler is not installed", async () => {
  const oldPath = process.env.PATH;
  process.env.PATH = "";
  try {
    const result = await renderDocumentBuffer(twoPagePdf(), "application/pdf", "a.pdf");
    assert.equal(result.pageCount, 2);
    assert.ok(result.pages.every((p) => p.buffer.length > 500));
    if (process.env.DUMP) require("fs").writeFileSync(process.env.DUMP, result.pages[1].buffer);
  } finally {
    process.env.PATH = oldPath;
  }
});
