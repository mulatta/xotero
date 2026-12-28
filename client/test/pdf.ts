const latin = (text: string) => Uint8Array.from(text, (letter) => letter.charCodeAt(0) & 255);

export function pdfOf(objects: readonly string[], trailer = "", gap = 0): Uint8Array<ArrayBuffer> {
  let text = "%PDF-1.7\n";
  const places = objects.map((object, at) => {
    const place = text.length + gap;
    text += `${at + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(place).padStart(10, "0")} 00000 n \n`;
  });
  const size = objects.length + 1;
  const table = `xref\n0 ${size}\n0000000000 65535 f \n${places.join("")}`;
  return latin(
    `${text}${table}trailer\n<< /Size ${size} /Root 1 0 R ${trailer}>>\nstartxref\n${text.length + gap}\n%%EOF\n`,
  );
}

export const stream = (content: string, more = "") =>
  `<< /Length ${content.length} ${more}>>\nstream\n${content}\nendstream`;

export const line = (text: string) =>
  `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET`;

const helvetica = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";

interface More {
  readonly font?: string;
  readonly catalog?: string;
  readonly trailer?: string;
  readonly padding?: number;
  readonly box?: string;
}

export function pdf(
  contents: readonly string[],
  { font = helvetica, catalog = "", trailer = "", padding = 0, box = "0 0 612 792" }: More = {},
): Uint8Array<ArrayBuffer> {
  const first = 5;
  const kids = contents.map((_, at) => `${first + 2 * at} 0 R`).join(" ");
  return pdfOf(
    [
      `<< /Type /Catalog /Pages 2 0 R ${catalog}>>`,
      `<< /Type /Pages /Kids [${kids}] /Count ${contents.length} >>`,
      font,
      stream("x".repeat(padding)),
      ...contents.flatMap((content, at) => [
        `<< /Type /Page /Parent 2 0 R /MediaBox [${box}] /Contents ${first + 2 * at + 1} 0 R
          /Resources << /Font << /F1 3 0 R >> >> >>`,
        stream(content),
      ]),
    ],
    trailer,
  );
}

// Batang is not in the file, so a reader needs the character map UniKS-UCS2-H.
export function koreanPdf(text: string): Uint8Array<ArrayBuffer> {
  const font = `<< /Type /Font /Subtype /Type0 /BaseFont /Batang /Encoding /UniKS-UCS2-H
    /DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Batang
      /CIDSystemInfo << /Registry (Adobe) /Ordering (Korea1) /Supplement 1 >>
      /FontDescriptor << /Type /FontDescriptor /FontName /Batang /Flags 6 >> >>] >>`;
  const letters = Array.from(text, (letter) => letter.charCodeAt(0).toString(16)).join("");
  return pdf([`BT /F1 12 Tf 72 720 Td <${letters}> Tj ET`], { font });
}
