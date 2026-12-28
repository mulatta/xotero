import type { CommandId, LibraryId } from "../../api/generated.ts";
import type { Look } from "../db.ts";
import { type Keeping, keeping } from "../file.ts";
import { uuid } from "../ids.ts";
import { continued } from "../log.ts";
import { type Around, type Id, type Query, whenStateChanges } from "../question.ts";
import type { Session } from "../session.ts";
import { daysLeft, type DeviceMs, type Skew, serverTime } from "../time.ts";
import { ofFile, open, undecided } from "../undecided.ts";
import { everyUpload, keptUpload } from "../upload.ts";

export interface StateAnswer {
  readonly stored: boolean;
  readonly persistent: boolean;
  readonly online: boolean;
  readonly tooOld: boolean;
  readonly diskFull: boolean;
  readonly stayed: boolean;
  readonly listed: DeviceMs | null;
  readonly session: Session["state"] | "deleted";
  readonly clockWrong: boolean;
  readonly waiting: number;
  readonly undecided: number;
  readonly files: number;
  readonly saved: boolean;
  readonly keeping: Keeping;
  readonly oldest: {
    readonly edit: CommandId;
    readonly daysLeft: number;
    readonly soon: boolean;
  } | null;
  readonly halted: readonly LibraryId[];
}

const warnDays = 14;

function state(look: Look, { now, ...around }: Around): StateAnswer {
  const counted = look.one<{ waiting: number; undecided: number; early: number }>(
    `select count(*) filter (where not ${undecided} and not ${ofFile}) as waiting,
       count(*) filter (where ${undecided} and not ${ofFile} and not ${continued}) as undecided,
       count(*) filter (where not ${undecided} and d.due is not null) as early
     from ${open}`,
  ) ?? { waiting: 0, undecided: 0, early: 0 };
  const uploads = look.one<{ files: number; stopped: number }>(
    `select count(*) filter (where not ${keptUpload} and u.state <> 'text') as files,
       count(*) filter (where ${keptUpload}) as stopped
     from ${everyUpload} where u.state <> 'over'`,
  ) ?? { files: 0, stopped: 0 };
  const oldest = look
    .all<{ id: Id; skew: Skew }>(
      `select d.id, l.skew from ${open}
       where d.state in ('waiting', 'aside') and l.state <> 'lost' order by d.time - l.skew limit 1`,
    )
    .map(({ id, skew }) => {
      const edit = uuid<CommandId>(id);
      const left = daysLeft(edit, serverTime(now, skew));
      return { edit, daysLeft: left, soon: left <= warnDays };
    })[0];
  const session = look.one<{ state: Session["state"] }>(
    "select value ->> 'state' as state from meta where key = 'session'",
  );
  const { waiting, early } = counted;
  const lacking = counted.undecided + uploads.stopped;
  return {
    ...around,
    session: session?.state ?? "none",
    clockWrong: early > 0,
    waiting,
    undecided: lacking,
    files: uploads.files,
    saved: around.stored || waiting + lacking + uploads.files === 0,
    keeping: keeping(look),
    oldest: oldest ?? null,
    halted: look
      .all<{ uid: Id }>("select uid from library where state = 'halted'")
      .map(({ uid }) => uuid(uid)),
  };
}

export const query: Query<{ readonly ask: "state" }, StateAnswer> = {
  answer: (look, _question, _orders, around) => state(look, around),
  concerns: whenStateChanges,
};
