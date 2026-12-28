import {
  addPage,
  everyKind,
  headsLast,
  lockedPaper,
  manyPages,
  Objects,
  show,
} from "../test/papers.ts";
import { line, pdf, pdfOf, stream } from "../test/pdf.ts";

export interface Large {
  readonly pages: number;
  readonly bytes: number;
  readonly isFlat?: boolean;
}

const BRANCH = 25;

const sentence = "The library keeps a copy of each paper and of what its readers wrote beside it.";

function large(
  { pages, bytes, isFlat = false }: Large = { pages: 1, bytes: 0 },
): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const places: number[] = [];
  let length = 0;
  const write = (part: Uint8Array) => {
    parts.push(part);
    length += part.length;
  };
  const object = (at: number, body: string) => {
    places[at - 1] = length;
    write(encoder.encode(`${at} 0 obj\n${body}\nendobj\n`));
  };
  write(encoder.encode("%PDF-1.7\n"));
  const kids = Array.from({ length: pages }, (_, at) => `${4 + 3 * at} 0 R`);
  const branches = isFlat ? 0 : Math.ceil(pages / BRANCH);
  const branch = (at: number) => 4 + 3 * pages + at;
  object(1, "<< /Type /Catalog /Pages 2 0 R >>");
  object(3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  for (let at = 0; at < branches; at += 1) {
    const own = kids.slice(at * BRANCH, (at + 1) * BRANCH);
    object(
      branch(at),
      `<< /Type /Pages /Parent 2 0 R /Count ${own.length} /Kids [${own.join(" ")}] >>`,
    );
  }
  const below = isFlat ? kids : Array.from({ length: branches }, (_, at) => `${branch(at)} 0 R`);
  object(2, `<< /Type /Pages /Count ${pages} /Kids [${below.join(" ")}] >>`);
  const fill = Math.max(0, Math.floor(bytes / pages) - 5_000);
  for (let page = 0; page < pages; page += 1) {
    const rows = Array.from(
      { length: 46 },
      (_, at) => `${show(`${page + 1}.${at + 1} ${sentence}`)} 0 -14 Td`,
    );
    const at = 4 + 3 * page;
    object(
      at,
      `<< /Type /Page /Parent ${isFlat ? 2 : branch(Math.floor(page / BRANCH))} 0 R
        /MediaBox [0 0 612 792] /Contents ${at + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
    );
    object(at + 1, stream(`BT /F1 10 Tf 60 720 Td ${rows.join("\n")} ET`));
    places[at + 1] = length;
    write(encoder.encode(`${at + 2} 0 obj\n<< /Length ${fill} >>\nstream\n`));
    const noise = new Uint8Array(fill);
    for (let from = 0; from < fill; from += 65_536) {
      crypto.getRandomValues(noise.subarray(from, Math.min(fill, from + 65_536)));
    }
    write(noise);
    write(encoder.encode("\nendstream\nendobj\n"));
  }
  const table = places.map((place) => `${String(place).padStart(10, "0")} 00000 n \n`).join("");
  const start = length;
  const size = places.length + 1;
  write(
    encoder.encode(
      `xref\n0 ${size}\n0000000000 65535 f \n${table}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`,
    ),
  );
  const whole = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

const script = "(window.ran ??= []).push('a script of the file'); app.alert(1)";

function hostile(): Uint8Array<ArrayBuffer> {
  const objects = new Objects();
  const js = `<< /S /JavaScript /JS (${script.replace(/[()\\]/g, "\\$&")}) >>`;
  const link = (y: number, action: string) =>
    objects.add(
      `<< /Type /Annot /Subtype /Link /Rect [72 ${y} 300 ${y + 20}] /Border [0 0 1] /A ${action} >>`,
    );
  const uri = (address: string) => `<< /S /URI /URI (${address.replace(/[()\\]/g, "\\$&")}) >>`;
  const annotations = [
    link(700, uri("javascript:(window.ran ??= []).push('a link')")),
    link(670, uri("data:text/html,<script>opener.ran = ['a data link']</script>")),
    link(640, js),
    link(610, "<< /S /Launch /F (/bin/sh) >>"),
    link(580, "<< /S /GoToR /F (https://foreign.example/other.pdf) /D [0 /Fit] >>"),
    link(550, uri("https://example.org/fine")),
    link(530, uri("ftp://foreign.example/file")),
    objects.add(
      `<< /Type /Annot /Subtype /Widget /FT /Tx /T (field) /Rect [72 500 300 520] /AA << /K ${js} /F ${js} >> >>`,
    ),
  ];
  const inside = objects.add(stream("MZ", "/Type /EmbeddedFile "));
  const spec = objects.add(`<< /Type /Filespec /F (run.exe) /EF << /F ${inside} 0 R >> >>`);
  const picture = objects.add(
    `<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8
      /F << /FS /URL /F (https://foreign.example/picture) >> /Length 0 >>
stream

endstream`,
  );
  const [wide, high] = [10_096, 10_000];
  const blue = "\x81\x00".repeat((wide / 8 / 128) * high + 1);
  const huge = objects.add(
    stream(
      `${blue}\x80`,
      `/Type /XObject /Subtype /Image /Width ${wide} /Height ${high} /ImageMask true
       /BitsPerComponent 1 /Filter /RunLengthDecode `,
    ),
  );
  const page = addPage(objects, {
    content: `${line("A hostile file")} q 50 0 0 50 400 700 cm /Im0 Do Q
      0 0 1 rg q 200 0 0 200 200 200 cm /Im1 Do Q`,
    images: `/Im0 ${picture} 0 R /Im1 ${huge} 0 R`,
    more: `/MediaBox [0 0 612 792] /Annots [${annotations.map((n) => `${n} 0 R`).join(" ")}] /AA << /O ${js} >>`,
  });
  return objects.close(
    [page],
    `/OpenAction ${js} /AA << /WC ${js} >> /AcroForm << /Fields [${annotations.at(-1)} 0 R] /XFA (<xdp:xdp/>) >>
     /Names << /EmbeddedFiles << /Names [(run.exe) ${spec} 0 R] >> /JavaScript << /Names [(a) ${js}] >> >> `,
  );
}

function masks(): Uint8Array<ArrayBuffer> {
  const turnedRound = "<< /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >>";
  const group = (content: string, more = "") =>
    stream(
      content,
      `/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Group << /S /Transparency /CS /DeviceRGB ${more} >>
       /Resources << /ExtGState << /Half << /ca 0.5 >> >> >> `,
    );
  return pdfOf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 2 /Kids [3 0 R 8 0 R] >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources <<
      /XObject << /Knockout 7 0 R >> /ExtGState <<
        /Light << /SMask << /Type /Mask /S /Luminosity /G 5 0 R >> >>
        /Clear << /SMask << /Type /Mask /S /Alpha /G 6 0 R /TR ${turnedRound} >> >>
        /Turned << /TR ${turnedRound} >> >> >> >>`,
    stream(`q /Light gs 0 0 1 rg 100 600 200 100 re f Q q /Clear gs 0 1 1 rg 100 400 200 100 re f Q
      q /Turned gs 0 1 0 rg 100 200 100 100 re f Q /Knockout Do`),
    group("1 1 1 rg 100 600 100 100 re f 0 0 0 rg 200 600 100 100 re f"),
    group("0 0 0 rg 100 400 100 100 re f"),
    group("/Half gs 1 0.5 0 rg 350 200 100 100 re f 400 250 100 100 re f", "/K true /I true"),
    "))))",
  ]);
}

function endless({ bytes }: Large = { pages: 3, bytes: 0 }): Uint8Array<ArrayBuffer> {
  const forms = 8;
  const form = (at: number) =>
    stream(
      at === forms ? "0 0 5 5 re f" : `${"/X Do ".repeat(10)}`,
      `/Type /XObject /Subtype /Form /BBox [0 0 612 792] ${
        at === forms ? "" : `/Resources << /XObject << /X ${10 + at} 0 R >> >> `
      }`,
    );
  const page = (contents: number, more = "") =>
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contents} 0 R
      /Resources << /Font << /F1 3 0 R >> ${more} >> >>`;
  return pdfOf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 3 /Kids [4 0 R 5 0 R 6 0 R] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    page(7),
    page(8, "/XObject << /X 10 0 R >>"),
    page(9),
    stream(line("The first page")),
    stream("/X Do"),
    stream(line("The last page")),
    ...Array.from({ length: forms }, (_, at) => form(at + 1)),
    stream("x".repeat(bytes)),
  ]);
}

function rows(): Uint8Array<ArrayBuffer> {
  const letters = Array.from({ length: 4_000 }, () => "(a) Tj 0 -0.18 Td").join("\n");
  return pdf([`BT /F1 0.2 Tf 10000 Tz 72 756 Td ${letters} ET`]);
}

function foldout(): Uint8Array<ArrayBuffer> {
  const objects = new Objects();
  const link = objects.add("");
  const report = Array.from({ length: 5 }, (_, at) =>
    addPage(objects, {
      content: `BT /F1 12 Tf 72 700 Td ${show(at === 0 ? "See the drawing" : `Page ${at + 1}`)} ET`,
      more: `/MediaBox [0 0 612 792]${at === 0 ? ` /Annots [${link} 0 R]` : ""}`,
    }),
  );
  const drawing = addPage(objects, {
    content: `BT /F1 12 Tf 72 700 Td ${show("A drawing of 17 by 11 inches")} ET`,
    more: "/MediaBox [0 0 1224 792]",
  });
  objects.set(
    link,
    `<< /Type /Annot /Subtype /Link /Rect [72 694 240 714] /Border [0 0 0]
      /Dest [${drawing} 0 R /XYZ 0 792 null] >>`,
  );
  return objects.close([...report, drawing]);
}

function handouts(): Uint8Array<ArrayBuffer> {
  const objects = new Objects();
  const slides = Array.from({ length: 12 }, (_, at) =>
    addPage(objects, {
      content: `BT /F1 40 Tf 72 260 Td ${show(`Slide ${at + 1}`)} ET`,
      more: "/MediaBox [0 0 960 540]",
    }),
  );
  const sheets = [1, 2].map((n) =>
    addPage(objects, {
      content: `BT /F1 12 Tf 72 780 Td ${show(`Handout ${n}`)} ET`,
      more: "/MediaBox [0 0 595 842]",
    }),
  );
  return objects.close([...slides, ...sheets]);
}

function agenda(): Uint8Array<ArrayBuffer> {
  const objects = new Objects();
  const letter = addPage(objects, {
    content: `BT /F1 12 Tf 72 700 Td ${show("The agenda")} ET`,
    more: "/MediaBox [0 0 612 792]",
  });
  const slides = [1, 2].map((n) =>
    addPage(objects, {
      content: `BT /F1 60 Tf 72 540 Td ${show(`Slide ${n}`)} ET`,
      more: "/MediaBox [0 0 1920 1080]",
    }),
  );
  return objects.close([letter, ...slides]);
}

const GIBIBYTE = 1_073_741_824;

async function swollen(): Promise<Uint8Array<ArrayBuffer>> {
  const piece = new Uint8Array(1_048_576);
  let left = GIBIBYTE / piece.length;
  const bytes = new ReadableStream({
    pull: (to) => {
      to.enqueue(piece);
      left -= 1;
      if (left === 0) {
        to.close();
      }
    },
  });
  const packed = await new Response(
    bytes.pipeThrough(new CompressionStream("deflate")),
  ).arrayBuffer();
  const picture = Array.from(new Uint8Array(packed), (byte) => String.fromCharCode(byte)).join("");
  return pdfOf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R
      /Resources << /XObject << /X 5 0 R >> >> >>`,
    stream("400 0 0 400 100 200 cm /X Do"),
    stream(
      picture,
      `/Type /XObject /Subtype /Image /Width 1000 /Height 1000 /BitsPerComponent 8
       /ColorSpace [/Indexed /DeviceRGB 0 <0000FF>] /Filter /FlateDecode `,
    ),
  ]);
}

export const papers = {
  kinds: everyKind,
  "another version": () => pdf([line("The second version of the file")]),
  large,
  hostile,
  endless,
  rows,
  review: headsLast,
  twice: () =>
    pdf(["one", "two", "three", "four"].map(line), {
      catalog: "/PageLabels << /Nums [0 << /S /D >> 2 << /S /D >>] >> ",
    }),
  slides: () =>
    pdf(
      Array.from({ length: 12 }, (_, at) => `BT /F1 40 Tf 72 260 Td ${show(`Slide ${at + 1}`)} ET`),
      { box: "0 0 960 540" },
    ),
  handouts,
  agenda,
  foldout,
  unnumbered: () =>
    pdf(["A cover", "An abstract", "one", "two"].map(line), {
      catalog: "/PageLabels << /Nums [0 << >> 2 << /S /D >>] >> ",
    }),
  lying: () => manyPages(1_000_000_000),
  locked: lockedPaper,
  masks,
  swollen,
};
