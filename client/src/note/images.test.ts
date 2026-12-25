import { expect, test, vi } from "vitest";
import type { LibraryId } from "../api/generated.ts";
import type { Client } from "../host/tab.ts";
import { fromData, LARGEST, pictureOf, pictures, readType } from "./images.ts";

const bytes = (...given: (number | string)[]) =>
  Uint8Array.from(
    given.flatMap((part) =>
      typeof part === "number" ? [part] : [...part].map((char) => char.charCodeAt(0)),
    ),
  );

test("a picture is known by its first bytes, whatever its name or type says", () => {
  expect(pictureOf(bytes(0x89, "PNG\r\n", 0x1a, "\n", 0, 0))).toBe("image/png");
  expect(pictureOf(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
  expect(pictureOf(bytes("GIF89a"))).toBe("image/gif");
  expect(pictureOf(bytes("GIF87a"))).toBe("image/gif");
  expect(pictureOf(bytes("RIFF", 0, 0, 0, 0, "WEBPVP8 "))).toBe("image/webp");
});

test.each([
  ["svg", bytes('<svg xmlns="http://www.w3.org/2000/svg" onload="x()"/>')],
  ["svg with a declaration", bytes('<?xml version="1.0"?><svg/>')],
  ["html", bytes("<!doctype html><script>x()</script>")],
  ["a pdf", bytes("%PDF-1.7")],
  ["a wave file", bytes("RIFF", 0, 0, 0, 0, "WAVEfmt ")],
  ["half a png", bytes(0x89, "PNG")],
  ["a gif of no version", bytes("GIF88a")],
  ["nothing", bytes()],
])("%s is no picture", (_, given) => {
  expect(pictureOf(given)).toBeNull();
});

test("the bytes of a pasted image come out of its address, and of nothing else", () => {
  expect(fromData("data:image/png;base64,iVBORw==")).toEqual(bytes(0x89, "PNG"));
  expect(fromData("data:image/png;base64,iVBO\n Rw==")).toEqual(bytes(0x89, "PNG"));
  for (const address of [
    "https://evil.example/a.png",
    "data:image/svg+xml;base64,PHN2Zy8+",
    "data:text/html;base64,PHN2Zy8+",
    "data:image/png,raw",
    "data:image/png;base64,***",
    "blob:https://example.org/1",
    "",
  ]) {
    expect(fromData(address)).toBeNull();
  }
});

const library = "01a28dc0-1f4b-7d63-9a27-3e5c8b1f6d04" as LibraryId;
const png = bytes(0x89, "PNG\r\n", 0x1a, "\n", 0, 0);

function device() {
  const asked: string[] = [];
  const file = async ({ attachment }: { attachment: string }) => {
    asked.push(attachment);
    return { file: new Blob([png]) };
  };
  return { asked, client: { file } as unknown as Client };
}

test("a picture above the largest size is not shown", async () => {
  const shown = pictures(device().client, library, true);
  const tooLarge = new Blob([png, new Uint8Array(LARGEST)]);
  expect(await shown.put("large", tooLarge)).toEqual({ state: "none", why: "too large" });
  expect((await shown.put("small", new Blob([png]))).state).toBe("here");
  shown.close();
});

test("a picture is read only with the right to files", async () => {
  const { asked, client } = device();
  expect(await pictures(client, library, false).load("one")).toEqual({
    state: "none",
    why: "denied",
  });
  expect(asked).toEqual([]);
  const shown = pictures(client, library, true);
  expect((await shown.load("one")).state).toBe("here");
  expect(asked).toEqual(["one"]);
  shown.close();
});

test("a file whose bytes cannot be read is named, and is no picture", async () => {
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  const lost = new DOMException("the file has gone", "NotReadableError");
  const file = new Blob([png]);
  vi.spyOn(file, "slice").mockImplementation(
    () => ({ arrayBuffer: () => Promise.reject(lost) }) as unknown as Blob,
  );
  expect(await readType(file)).toBe("unread");
  expect(await readType(new Blob([png]))).toBe("image/png");
  expect(await readType(new Blob(["text"]))).toBeNull();
  const shown = pictures(device().client, library, true);
  expect(await shown.put("gone", file)).toEqual({ state: "none", why: "damaged" });
  expect(said.mock.calls).toEqual([[lost]]);
  shown.close();
  said.mockRestore();
});
