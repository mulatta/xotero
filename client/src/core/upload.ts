import type { Brand } from "../api/brand.ts";
import type { Calls, RecordId, Sha256, SignedForm } from "../api/generated.ts";
import type { Base } from "./command.ts";
import type { Look, Tx } from "./db.ts";
import type { LocalLibrary, LocalUpload } from "./ids.ts";
import { later } from "./later.ts";
import type { Ended } from "./log.ts";
import type { ReplyTo } from "./sync.ts";
import type { ServerMs } from "./time.ts";

export type StoredBytes = Brand<{ readonly sha256: Sha256; readonly size: number }, "StoredBytes">;

export interface Choice {
  readonly library: LocalLibrary;
  readonly attachment: RecordId;
  readonly base: Base;
  readonly file: StoredBytes;
  readonly filename: string;
  readonly contentType: string;
}

type UploadRoute = "askUpload" | "finishUpload" | "fileText";

export type UploadCall =
  | {
      [R in UploadRoute]: {
        readonly route: R;
        readonly upload: LocalUpload;
        readonly request: Calls[R]["request"];
      };
    }[UploadRoute]
  | {
      readonly route: "bucket";
      readonly upload: LocalUpload;
      readonly form: SignedForm;
      readonly sha256: Sha256;
    };

export type UploadReply = ReplyTo<UploadRoute> | { readonly kind: "posted" };

export const choose: (tx: Tx, choice: Choice) => void = later("upload.choose");

export const nextUpload: (look: Look, now: ServerMs) => UploadCall | null = () => null;

export const learnUpload: (tx: Tx, call: UploadCall, reply: UploadReply, now: ServerMs) => void =
  later("upload.learnUpload");

export const endedFile: (tx: Tx, ended: readonly Ended[], now: ServerMs) => void = () => {};
