import type { LibraryId, RecordId } from "../api/generated.ts";
import type { Client, Opened } from "../host/tab.ts";

export type Picture = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export const LARGEST = 32 * 1024 * 1024;

const starts = (bytes: Uint8Array, at: number, ...with_: number[]) =>
  with_.every((byte, index) => bytes[at + index] === byte);

export function pictureOf(bytes: Uint8Array): Picture | null {
  if (starts(bytes, 0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
    return "image/png";
  }
  if (starts(bytes, 0, 0xff, 0xd8, 0xff)) {
    return "image/jpeg";
  }
  if (starts(bytes, 0, 0x47, 0x49, 0x46, 0x38) && starts(bytes, 5, 0x61)) {
    return bytes[4] === 0x37 || bytes[4] === 0x39 ? "image/gif" : null;
  }
  if (starts(bytes, 0, 0x52, 0x49, 0x46, 0x46) && starts(bytes, 8, 0x57, 0x45, 0x42, 0x50)) {
    return "image/webp";
  }
  return null;
}

export function fromData(address: string): Uint8Array<ArrayBuffer> | null {
  const found = /^data:image\/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(address);
  if (found === null) {
    return null;
  }
  try {
    return Uint8Array.from(atob((found[1] ?? "").replace(/\s/g, "")), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

type Why = Extract<Opened, { file: null }>["why"] | "no picture" | "too large";

export type Shot =
  | { readonly state: "loading" }
  | { readonly state: "here"; readonly address: string }
  | { readonly state: "none"; readonly why: Why };

export interface Pictures {
  get(attachment: string): Shot;
  load(attachment: string): Promise<Shot>;
  put(attachment: string, file: Blob): Promise<Shot>;
  close(): void;
}

export async function readType(file: Blob): Promise<Picture | "unread" | null> {
  try {
    return pictureOf(new Uint8Array(await file.slice(0, 16).arrayBuffer()));
  } catch {
    return "unread";
  }
}

async function shotOf(file: Blob): Promise<Shot> {
  if (file.size > LARGEST) {
    return { state: "none", why: "too large" };
  }
  const type = pictureOf(new Uint8Array(await file.slice(0, 16).arrayBuffer()));
  return type === null
    ? { state: "none", why: "no picture" }
    : { state: "here", address: URL.createObjectURL(new Blob([file], { type })) };
}

export function pictures(client: Client, library: LibraryId, canRead: boolean): Pictures {
  const known = new Map<string, Shot>();
  const loading = new Map<string, Promise<Shot>>();
  let isClosed = false;
  const keep = (attachment: string, shot: Shot): Shot => {
    if (isClosed) {
      if (shot.state === "here") {
        URL.revokeObjectURL(shot.address);
      }
      return { state: "none", why: "no file" };
    }
    if (shot.state === "here") {
      known.set(attachment, shot);
    }
    return shot;
  };
  const once = (attachment: string, work: () => Promise<Shot>): Promise<Shot> => {
    const before = known.get(attachment) ?? loading.get(attachment);
    if (before !== undefined) {
      return Promise.resolve(before);
    }
    const made = work()
      .catch((failure): Shot => {
        console.error(failure);
        return { state: "none", why: "damaged" };
      })
      .then((shot) => {
        loading.delete(attachment);
        return keep(attachment, shot);
      });
    loading.set(attachment, made);
    return made;
  };
  return {
    get: (attachment) => known.get(attachment) ?? { state: "loading" },
    load: (attachment) =>
      once(attachment, async () => {
        if (!canRead) {
          return { state: "none", why: "denied" };
        }
        const opened = await client.file({ library, attachment: attachment as RecordId });
        return opened.file === null ? { state: "none", why: opened.why } : shotOf(opened.file);
      }),
    put: (attachment, file) => once(attachment, () => shotOf(file)),
    close: () => {
      isClosed = true;
      for (const shot of known.values()) {
        if (shot.state === "here") {
          URL.revokeObjectURL(shot.address);
        }
      }
      known.clear();
    },
  };
}
