import type { Calls, Page, Problem } from "../api/generated.ts";
import type { Committed, Db } from "./db.ts";
import type { LocalLibrary } from "./ids.ts";
import { later } from "./later.ts";
import type { Sending } from "./log.ts";
import type { DeviceMs, Moment, SteadyMs } from "./time.ts";
import type { UploadCall, UploadReply } from "./upload.ts";

export type Lane =
  | { readonly of: "commands" | "aside" | "changes" | "text"; readonly library: LocalLibrary }
  | { readonly of: "libraries" | "upload" };

type Asked = "commands" | "changes" | "noteText" | "libraries";

type Ask<R extends Asked> = {
  readonly route: R;
  readonly lane: Lane;
  readonly request: Calls[R]["request"];
};

export type Call = { [R in Asked]: Ask<R> }[Asked] | (UploadCall & { readonly lane: Lane });

export type ReplyTo<R extends keyof Calls> =
  | { readonly kind: "answer"; readonly answer: Calls[R]["answer"]; readonly date: string | null }
  | {
      readonly kind: "refused";
      readonly status: number;
      readonly problem: Problem | null;
      readonly retryAfter: number | null;
    }
  | { readonly kind: "unanswered" };

export type Exchange = { readonly sent: DeviceMs; readonly received: DeviceMs } & (
  | { [R in Asked]: { readonly to: R; readonly call: Ask<R>; readonly reply: ReplyTo<R> } }[Asked]
  | {
      readonly to: "upload";
      readonly call: UploadCall & { readonly lane: Lane };
      readonly reply: UploadReply;
    }
);

export interface Memory {
  readonly sending: Sending;
  readonly pages: readonly Page[];
  readonly misses: number;
  readonly until: SteadyMs;
}

export const fresh: Memory = {
  sending: { mode: "together", fails: 0 },
  pages: [],
  misses: 0,
  until: 0 as SteadyMs,
};

export type Step = { readonly call: Call } | { readonly wait: number | null };

export type Signal = "refresh" | "login" | "erase" | "too old" | "ask libraries";

export interface Learnt {
  readonly memory: Memory;
  readonly signal: Signal | null;
}

export const lanes: (db: Db) => Lane[] = later("sync.lanes");

export const next: (db: Db, lane: Lane, memory: Memory, now: Moment) => Committed<Step> =
  later("sync.next");

export const learn: (db: Db, exchange: Exchange, memory: Memory, now: Moment) => Committed<Learnt> =
  later("sync.learn");
