/// <reference types="vite/client" />
const shipped = import.meta.glob<string>(
  [
    "../../node_modules/pdfjs-dist/cmaps/*.bcmap",
    "../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}",
    "../../node_modules/pdfjs-dist/wasm/{jbig2,openjpeg}.wasm",
  ],
  // The security policy of the page refuses to fetch a file that Vite put into the code as a data URL.
  { query: "?url&no-inline", import: "default", eager: true },
);

const folders: Readonly<Record<string, string>> = {
  cMapUrl: "cmaps",
  standardFontDataUrl: "standard_fonts",
  wasmUrl: "wasm",
};

export class Shipped {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const name = `${folders[kind]}/${filename}`;
    const address = shipped[`../../node_modules/pdfjs-dist/${name}`];
    if (address === undefined) {
      throw new Error(`the client has no ${name}`);
    }
    const answer = await fetch(address);
    if (!answer.ok) {
      throw new Error(`${name} answered ${answer.status}`);
    }
    return new Uint8Array(await answer.arrayBuffer());
  }
}
