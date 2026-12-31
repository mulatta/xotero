import {
  type CommandId,
  type LibraryId,
  limits,
  type RecordId,
  type Sha256,
  type StoredFile,
} from "../api/generated.ts";
import type { Base, Drafted, Many } from "../core/command.ts";
import type { Look, Tx } from "../core/db.ts";
import {
  isHere,
  type Keeping,
  keepAdded,
  keeping,
  type StoredBytes,
  store,
  unpin,
  use,
} from "../core/file.ts";
import { type LocalLibrary, localLibrary, localRecord } from "../core/ids.ts";
import type { Answer, Question } from "../core/read.ts";
import type { DeviceMs } from "../core/time.ts";
import { choose, chosenFile, isChosen } from "../core/upload.ts";
import { type Bytes, isFull, isWhole, OtherBytes } from "./disk.ts";
import type { Exit } from "./leave.ts";
import type {
  Asks,
  Attached,
  Carry,
  Linked,
  Moved,
  Opened,
  Replies,
  Store,
  Which,
} from "./owner.ts";
import type { Room } from "./room.ts";
import { untilStill } from "./send.ts";
import type { Sessions } from "./session.ts";

export function localOf(look: Look, library: LibraryId): LocalLibrary {
  const local = localLibrary(look, library);
  if (local === undefined) {
    throw new Error(`the library ${library} is not on this device`);
  }
  return local;
}

interface Around {
  readonly isStored: boolean;
  readonly bytes: Bytes;
  readonly stop: AbortSignal;
  readonly room: Room;
  readonly sessions: Sessions;
  readonly exit: Exit;
  answerTo<Q extends Question>(question: Q): Answer<Q>;
  save(
    library: LibraryId,
    drafts: Many<Drafted>,
    filed: readonly RecordId[],
    tops: readonly RecordId[],
    also: (tx: Tx, local: LocalLibrary) => void,
  ): Moved;
}

type Unopened = Extract<Opened, { file: null }>["why"];

const CONFIRM = 10_000;
const unset = { version: null } as Base;

interface Copying {
  readonly ready: Promise<Replies["copy"] | undefined>;
  save: (() => Moved) | null;
}

export function openFiles(
  { db, isDone, kept }: Store,
  { isStored, bytes, stop, room, sessions, exit, answerTo, save }: Around,
) {
  const { noteFull, writing, withRoom, noteStrays, hold, letGo } = room;
  const { signed } = sessions;

  const storing = new Set<string>();
  const attached = async (id: string, ask: Asks["attach"]): Promise<Attached | undefined> => {
    const { library, attachment, base, file } = ask;
    if (db.look((look) => isChosen(look, id))) {
      return { saved: true };
    }
    if (file.size === 0) {
      return { saved: false, why: "empty" };
    }
    if (file.size > limits.fileBytes) {
      return { saved: false, why: "too large" };
    }
    storing.add(id);
    try {
      return await writing(async () => {
        const stored = await withRoom(file.size, () => bytes.put(file));
        if (exit.leaving !== null) {
          return { saved: false, why: exit.leaving };
        }
        if (exit.released) {
          return undefined;
        }
        const { name: filename, type: contentType } = file;
        kept(
          db.change((tx) =>
            choose(tx, {
              id,
              library: localOf(tx, library),
              attachment,
              base,
              file: stored,
              filename,
              contentType,
              kept: isStored && keeping(tx).added ? (Date.now() as DeviceMs) : null,
            }),
          ),
        );
        return { saved: true };
      });
    } catch (failure) {
      if (exit.released) {
        return undefined;
      }
      if (noteFull(failure)) {
        return { saved: false, why: "disk full" };
      }
      throw failure;
    } finally {
      storing.delete(id);
    }
  };
  const fileOf = (which: Which): StoredFile | null => {
    if ("upload" in which) {
      return db.look((look) => ({ is: chosenFile(look, which.upload) })).is;
    }
    const { library, attachment } = which;
    const answer = answerTo({ ask: "record", library, record: attachment });
    const attached = answer?.file.text === "here" ? answer.file.value : null;
    return answer?.device.waiting ?? attached;
  };
  const opened = async ({ which, pin }: Asks["file"]): Promise<Opened | undefined> => {
    const wanted = fileOf(which);
    if (wanted === null) {
      return { file: null, why: "no file" };
    }
    const { sha256, size, filename } = wanted;
    const stored = async () => (db.look((look) => isHere(look, sha256)) ? bytes.get(sha256) : null);
    try {
      return await writing(async () => {
        let file = await stored();
        if ("upload" in which) {
          return file === null
            ? { file, why: "no file" }
            : { file: new File([file], filename), sha256 };
        }
        if (file === null) {
          const why = await withRoom(size, () => download(which, sha256));
          if (why !== null) {
            return exit.released ? undefined : { file, why };
          }
          file = await bytes.get(sha256);
        }
        if (exit.released) {
          return undefined;
        }
        if (file === null) {
          return { file, why: "not reached" };
        }
        if (fileOf(which) === null) {
          noteStrays();
          return { file: null, why: "no file" };
        }
        const at = Date.now() as DeviceMs;
        kept(
          db.change((tx) => {
            const library = localOf(tx, which.library);
            const attachment = localRecord(tx, library, which.attachment);
            const file = { sha256, size } as StoredBytes;
            use(tx, { library, attachment, file, pinned: pin, at });
          }),
        );
        return { file: new File([file], filename), sha256 };
      });
    } catch (failure) {
      if (exit.released) {
        return undefined;
      }
      if (noteFull(failure)) {
        return { file: null, why: "disk full" };
      }
      throw failure;
    }
  };
  const unpinned = (ask: Asks["unpin"]) => {
    kept(
      db.change((tx) => {
        const library = localOf(tx, ask.library);
        unpin(tx, library, localRecord(tx, library, ask.attachment));
      }),
    );
    return null;
  };
  const keepingAdded = (ask: Asks["keep"]): Keeping =>
    kept(db.change((tx) => keepAdded(tx, ask))).value;
  const address = async (params: {
    library: LibraryId;
    attachment: RecordId;
  }): Promise<
    | { url: string }
    | { url: null; why: "denied" | "missing" | "no file" | "too old" | "not reached" }
  > => {
    const result = await signed("download", { params });
    if (result.ok) {
      return { url: result.answer.url };
    }
    const { status = 0, problem = null } = result.failure.kind === "refused" ? result.failure : {};
    const why =
      problem?.code === "denied"
        ? "denied"
        : problem?.code === "file_missing"
          ? "missing"
          : status === 404
            ? "no file"
            : status === 426
              ? "too old"
              : "not reached";
    return { url: null, why };
  };
  const linked = async ({
    library,
    attachment,
    sha256,
  }: Asks["link"]): Promise<Linked | undefined> => {
    const found = await address({ library, attachment });
    if (isDone()) {
      return undefined;
    }
    const isSame = found.url === null || new URL(found.url).pathname.endsWith(`/${sha256}`);
    return isSame ? found : { url: null, why: "replaced" };
  };
  const download = async (
    params: { library: LibraryId; attachment: RecordId },
    sha256: Sha256,
  ): Promise<Extract<Opened, { file: null }>["why"] | null> => {
    const found = await address(params);
    if (found.url === null) {
      return found.why;
    }
    const { signal, moved, end } = untilStill(stop);
    try {
      const { ok, body } = await fetch(found.url, {
        signal,
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
      });
      if (!ok || body === null) {
        return "not reached";
      }
      const watched = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
        transform: (piece, out) => {
          moved();
          out.enqueue(piece);
        },
      });
      await bytes.save(sha256, body.pipeThrough(watched));
      return null;
    } catch (failure) {
      if (isFull(failure)) {
        throw failure;
      }
      if (failure instanceof OtherBytes) {
        return "damaged";
      }
      if (!(failure instanceof TypeError || signal.aborted)) {
        console.error(failure);
      }
      return "not reached";
    } finally {
      end();
    }
  };

  const prepare = async (from: LibraryId, { source, file }: Carry): Promise<Unopened | null> => {
    const { sha256, size } = file;
    if (db.look((look) => isHere(look, sha256)) && (await isWhole(bytes, sha256))) {
      return null;
    }
    const why = await withRoom(size, () => download({ library: from, attachment: source }, sha256));
    if (why === null && !exit.released) {
      kept(db.change((tx) => store(tx, { sha256, size } as StoredBytes)));
    }
    return why;
  };
  const copies = new Map<CommandId, Copying>();
  const copied = (ask: Asks["copy"]): Promise<Replies["copy"] | undefined> => {
    const { library, from, drafts, files, tops } = ask;
    const [{ id }] = drafts;
    const known = copies.get(id);
    if (known !== undefined) {
      return known.ready;
    }
    if (!isStored && files.length > 0) {
      return Promise.resolve({ saved: false, why: "not stored" });
    }
    const ready = Promise.withResolvers<Replies["copy"] | undefined>();
    const copying: Copying = { ready: ready.promise, save: null };
    copies.set(id, copying);
    const held: Sha256[] = [];
    const uploads = (tx: Tx, local: LocalLibrary) => {
      const at = isStored && keeping(tx).added ? (Date.now() as DeviceMs) : null;
      for (const { upload, attachment, file } of files) {
        const { sha256, size, filename, content_type: contentType } = file;
        const stored = { sha256, size } as StoredBytes;
        choose(tx, {
          id: upload,
          library: local,
          attachment,
          base: unset,
          file: stored,
          filename,
          contentType,
          kept: at,
        });
      }
    };
    const run = async () => {
      for (const carry of files) {
        hold(carry.file.sha256);
        held.push(carry.file.sha256);
        const why = await prepare(from, carry);
        if (exit.leaving !== null) {
          return ready.resolve({ saved: false, why: exit.leaving });
        }
        if (exit.released) {
          return ready.resolve(undefined);
        }
        if (why !== null) {
          return ready.resolve({ saved: false, why, source: carry.source });
        }
      }
      const confirmed = Promise.withResolvers<void>();
      const end = () => confirmed.resolve();
      const timer = setTimeout(end, CONFIRM);
      stop.addEventListener("abort", end);
      copying.save = () => {
        copying.save = null;
        try {
          return save(
            library,
            drafts,
            files.map(({ attachment }) => attachment),
            tops,
            uploads,
          );
        } finally {
          end();
        }
      };
      ready.resolve("prepared");
      await confirmed.promise;
      clearTimeout(timer);
      stop.removeEventListener("abort", end);
    };
    void writing(run)
      .catch((failure) => {
        const carry = files[held.length - 1];
        if (exit.released) {
          ready.resolve(undefined);
        } else if (carry === undefined) {
          ready.reject(failure);
        } else {
          const why = noteFull(failure) ? "disk full" : "failed";
          if (why === "failed") {
            console.error(failure);
          }
          ready.resolve({ saved: false, why, source: carry.source });
        }
      })
      .finally(() => {
        copies.delete(id);
        letGo(held);
      });
    return ready.promise;
  };
  const confirmed = ({ commands: [first] }: Asks["confirm"]): Replies["confirm"] =>
    (first === undefined ? undefined : copies.get(first)?.save?.()) ?? "not prepared";

  return { storing, attached, opened, unpinned, keepingAdded, linked, copied, confirmed };
}
