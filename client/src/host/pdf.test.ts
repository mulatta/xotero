import { afterEach, expect, test, vi } from "vitest";
import { manyPages } from "../../test/papers.ts";
import { koreanPdf, line, pdf, pdfOf, stream } from "../../test/pdf.ts";
import { textsOf, Unread } from "./pdf.ts";
import { Shipped } from "./shipped.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function read(...parts: BlobPart[]): Promise<string> {
  let text = "";
  for await (const piece of textsOf(new Blob(parts))) {
    text += piece;
  }
  return text;
}

test("each page gives its text", async () => {
  const two = "BT /F1 12 Tf 72 720 Td (River) Tj 0 -14 Td (delta) Tj ET";
  expect(await read(pdf([line("Coastal memory"), two, line("")]))).toBe(
    "Coastal memory\nRiver\ndelta\n\n",
  );
});

test("a long page gives its text in pieces, before all of it is read", async () => {
  const long = `BT /F1 12 Tf 72 720 Td ${"(River) Tj 0 -14 Td (delta) Tj 0 14 Td ".repeat(10_000)} ET`;
  const texts = textsOf(new Blob([pdf([long])]));
  const { value } = await texts.next();
  expect(value).toMatch(/^River\ndelta/);
  expect(String(value).length).toBeLessThan(10_000);
  await texts.return(undefined);
});

test("Korean text without a font in the file is read with a map of the client", async () => {
  const { readFile } = await import("node:fs/promises" as string);
  const fetched = vi.fn(async (address: string) => {
    const name = address.split("/").at(-1)?.split("?")[0];
    return new Response(await readFile(`node_modules/pdfjs-dist/cmaps/${name}`));
  });
  vi.stubGlobal("fetch", fetched);
  expect(await read(koreanPdf("하천"))).toBe("하천\n");
  expect(fetched).toHaveBeenCalled();
});

test("a script in a PDF does not run", async () => {
  const script = "globalThis.ran = true; app.alert(1)";
  const catalog = `/OpenAction << /S /JavaScript /JS (${script}) >> /AA << /WC << /S /JavaScript /JS (${script}) >> >>`;
  expect(await read(pdf([line("Quiet")], { catalog }))).toBe("Quiet\n");
  expect("ran" in globalThis).toBe(false);
});

test("nothing is fetched for a PDF that names an address", async () => {
  const fetched = vi.fn();
  vi.stubGlobal("fetch", fetched);
  const catalog = "/OpenAction << /S /URI /URI (https://example.org/) >>";
  const font = "<< /Type /Font /Subtype /TrueType /BaseFont /Unknown /Encoding /WinAnsiEncoding >>";
  expect(await read(pdf([line("Quiet")], { catalog, font }))).toBe("Quiet\n");
  expect(fetched).not.toHaveBeenCalled();
});

test("a file whose bytes cannot be read is not a PDF without text", async () => {
  const file = new Blob([pdf([line("River")])]);
  const lost = new DOMException("the file has gone", "NotReadableError");
  const unread = vi.spyOn(file, "slice").mockImplementation(() => {
    return { arrayBuffer: () => Promise.reject(lost) } as Blob;
  });
  await expect(textsOf(file).next()).rejects.toThrow(Unread);
  expect(unread).toHaveBeenCalled();
}, 5_000);

test("a file whose bytes go while it is read has no text yet", async () => {
  const MIB = 1_048_576;
  const space = stream("x".repeat(3 * MIB));
  const file = new Blob([
    pdfOf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R
        /Resources << /Font << /F1 4 0 R >> >> >>`,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
      space,
      stream(line("River")),
      space,
    ]),
  ]);
  const slice = file.slice.bind(file);
  let isLost = false;
  vi.spyOn(file, "slice").mockImplementation((begin = 0, end = 0) => {
    if (begin === 0 || end === file.size) {
      return slice(begin, end);
    }
    isLost = true;
    const lost = () => Promise.reject(new DOMException("it has gone", "NotReadableError"));
    return { arrayBuffer: lost } as unknown as Blob;
  });
  const read = async () => {
    for await (const _ of textsOf(file)) {
    }
  };
  await expect(read()).rejects.toThrow(Unread);
  expect(isLost).toBe(true);
}, 10_000);

test("a file of the client that does not come is not taken for its content", async () => {
  vi.stubGlobal("fetch", async () => new Response("<h1>Not found</h1>", { status: 404 }));
  const asked = { kind: "cMapUrl", filename: "UniKS-UCS2-H.bcmap" };
  await expect(new Shipped().fetch(asked)).rejects.toThrow("404");
});

test("a page that is broken does not hide the others", async () => {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  const good = pdf([line("One"), line("Two"), line("Three")]);
  const text = new TextDecoder("latin1")
    .decode(good)
    .replace(/(?<=\n5 0 obj\n)<<[^>]*>/, (object) => ")".repeat(object.length));
  const rest = await read(Uint8Array.from(text, (letter) => letter.charCodeAt(0)));
  expect(rest).toBe("\nTwo\nThree\n");
  expect(warned.mock.calls).toEqual([["cannot read 1 of 3 pages"]]);
});

const page = (contents: string) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]
  /Contents ${contents} /Resources << /Font << /F1 3 0 R >> /XObject << /X 7 0 R >> >> >>`;
const before = (contents: string, objects: readonly string[]) =>
  pdfOf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    page(contents),
    page("6 0 R"),
    stream(line("Next")),
    ...objects,
  ]);

const flate = "/Filter /FlateDecode ";
async function packed(content: BlobPart[], more = flate): Promise<string> {
  const small = new Blob(content).stream().pipeThrough(new CompressionStream("deflate"));
  const bytes = new Uint8Array(await new Response(small).arrayBuffer());
  return stream(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""), more);
}

const spaces = (megabytes: number) => " ".repeat(megabytes * 1_048_576);
const near = `${line("Near")}\n`.repeat(100);
const spread = (megabytes: number) => [near, spaces(megabytes), line("Far")];

const letters = (text: string) => Array.from(text, (letter) => `\0${letter}`);
const runs = (megabytes: number) => {
  const run = new Uint8Array(new ArrayBuffer(16_384)).map((_, at) => (at % 2 === 0 ? 129 : 32));
  const all = Array.from({ length: megabytes }, () => run);
  return [...letters(near), ...all, ...letters(line("Far"))];
};

const form = `/Type /XObject /Subtype /Form /BBox [0 0 9 9] ${flate}`;
const forty = Array.from({ length: 40 }, (_, at) => at + 9);
test.each([
  ["in one stream", async (size: number) => before("7 0 R", [await packed(spread(size))])],
  [
    "in forty streams",
    async (size: number) => {
      const part = await packed([spaces(size / 40)]);
      const contents = `[7 0 R ${forty.map((at) => `${at} 0 R`).join(" ")} 8 0 R]`;
      const ends = [stream(near), stream(line("Far"))];
      return before(contents, [...ends, ...forty.map(() => part)]);
    },
  ],
  [
    "in a second filter",
    async (size: number) =>
      before("7 0 R", [await packed(runs(size), "/Filter [/FlateDecode /RunLengthDecode] ")]),
  ],
  [
    "in a form",
    async (size: number) => before("8 0 R", [await packed(spread(size), form), stream("/X Do")]),
  ],
])(
  "a page that unpacks too much %s ends there, and the next one is read",
  async (_, bytes) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await read(await bytes(20))).toMatch(/^(Near)+Far\nNext\n$/);
    expect(await read(await bytes(160))).toMatch(/^(Near)+\nNext\n$/);
  },
  60_000,
);

test("a large file gives its text", async () => {
  const gap = spaces(140);
  const bytes = pdfOf(
    [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [4 0 R] /Count 1 >>",
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
      page("5 0 R"),
      stream(line("Behind")),
    ],
    "",
    gap.length,
  );
  const header = "%PDF-1.7\n".length;
  expect(await read(bytes.slice(0, header), gap, bytes.slice(header))).toBe("Behind\n");
}, 60_000);

test("a page of a million dictionaries ends there, and the next one is read", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const many = (count: number) => [near, `[${"<<>>".repeat(count)}] TJ `, line("Far")];
  const bytes = async (count: number) => before("7 0 R", [await packed(many(count))]);
  expect(await read(await bytes(100_000))).toMatch(/^(Near)+Far\nNext\n$/);
  expect(await read(await bytes(1_000_000))).toMatch(/^(Near)+\nNext\n$/);
}, 60_000);

const locked = `/Encrypt << /Filter /Standard /V 1 /R 2 /P -4 /O <${"ab".repeat(32)}> /U <${"cd".repeat(32)}> >>
  /ID [<${"ef".repeat(16)}> <${"ef".repeat(16)}>] `;
test.each([
  ["a password", pdf([line("Secret")], { trailer: locked })],
  ["no PDF in it", new TextEncoder().encode("<html>") as Uint8Array<ArrayBuffer>],
  ["half of its bytes", pdf([line("Half")]).slice(0, 300)],
  ["no pages", pdfOf(["<< /Type /Catalog >>"])],
  ["a claim of too many pages", manyPages(100_001)],
])("a file with %s fails", async (_, bytes) => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(read(bytes)).rejects.toThrow();
});

test("a form that draws itself ends", async () => {
  const bytes = pdfOf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [4 0 R] /Count 1 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R
      /Resources << /Font << /F1 3 0 R >> /XObject << /X 6 0 R >> >> >>`,
    stream(`${line("Once")} /X Do`),
    stream(
      "/X Do",
      "/Type /XObject /Subtype /Form /BBox [0 0 9 9] /Resources << /XObject << /X 6 0 R >> >> ",
    ),
  ]);
  expect(await read(bytes)).toContain("Once");
});
