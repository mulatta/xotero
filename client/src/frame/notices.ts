import type { LibraryRow } from "../core/read/libraries.ts";
import type { StateAnswer } from "../core/read/state.ts";
import type { Work } from "../ui/format.ts";
import { texts } from "./texts.ts";

export type Action = keyof typeof texts.actions;

export interface Notice {
  readonly id: string;
  readonly tone: "plain" | "warning" | "danger";
  readonly title: string;
  readonly text: string;
  readonly action?: Action;
  readonly canHide?: boolean;
}

export type Stage = "none" | "looking" | "ready" | "taking" | "late";

export interface Situation {
  readonly state: StateAnswer;
  readonly isReplaced: boolean;
  readonly isKept: boolean;
  readonly hadTimeToPersist: boolean;
  readonly update: Stage;
}

export const waitingOf = ({ waiting, files }: StateAnswer): Work => ({ changes: waiting, files });
const isSome = ({ changes, files }: Work) => changes + files > 0;

const said = texts.notices;

type Rule = (situation: Situation) => Notice | null;

const rules: readonly Rule[] = [
  ({ isKept }) => (isKept ? { id: "kept", tone: "danger", ...said.kept, action: "reload" } : null),
  ({ isReplaced }) =>
    isReplaced ? { id: "replaced", tone: "danger", ...said.replaced, action: "reload" } : null,
  ({ state, isReplaced, update }) => {
    if (!state.tooOld || isReplaced || update === "taking" || update === "late") {
      return null;
    }
    const { title, text, online, looking } = said.tooOld;
    const about = { id: "too old", tone: "danger", title } as const;
    if (!state.stored) {
      return { ...about, text: online, action: "reload" };
    }
    return update === "ready"
      ? { ...about, text, action: "update" }
      : { ...about, text: `${text} ${looking}`, action: "look" };
  },
  ({ state: { diskFull } }) =>
    diskFull ? { id: "disk full", tone: "danger", ...said.diskFull } : null,
  ({ state, isKept }) => {
    if (state.session !== "ended" || isKept) {
      return null;
    }
    const waiting = waitingOf(state);
    const { title, waits, text, stays, lost } = said.ended;
    const about = { id: "ended", tone: "warning", action: "sign in" } as const;
    return isSome(waiting)
      ? { ...about, title: waits(waiting), text: state.stored ? stays : lost }
      : { ...about, title, text: state.stored ? text : "" };
  },
  ({ state: { stayed, session } }) =>
    stayed && session === "live" ? { id: "stayed", tone: "warning", ...said.stayed } : null,
  ({ state: { oldest } }) =>
    oldest?.soon
      ? {
          id: "expiring",
          tone: "warning",
          title: said.expiring.title(oldest.daysLeft),
          text: said.expiring.text,
        }
      : null,
  ({ state: { online, stored } }) =>
    online
      ? null
      : {
          id: "offline",
          tone: stored ? "plain" : "warning",
          title: said.offline.title,
          text: stored ? said.offline.text : said.offline.online,
        },
  ({ state: { clockWrong } }) =>
    clockWrong ? { id: "clock", tone: "warning", ...said.clock } : null,
  ({ isReplaced, update }) =>
    update === "taking" && !isReplaced ? { id: "taking", tone: "plain", ...said.taking } : null,
  ({ isReplaced, update }) =>
    update === "late" && !isReplaced
      ? { id: "late", tone: "warning", ...said.late, action: "reload" }
      : null,
  ({ state, isReplaced, update }) =>
    update === "ready" && !state.tooOld && !isReplaced
      ? {
          id: "update",
          tone: "plain",
          title: said.update.title,
          text: state.stored ? said.update.text : said.update.online,
          action: "update",
          canHide: true,
        }
      : null,
  ({ state: { stored }, isKept }) =>
    stored || isKept
      ? null
      : { id: "online only", tone: "plain", ...said.onlineOnly, canHide: true },
  ({ state: { stored, persistent }, hadTimeToPersist, isKept }) =>
    stored && !persistent && hadTimeToPersist && !isKept
      ? { id: "unprotected", tone: "plain", ...said.unprotected, canHide: true }
      : null,
];

export const noticesOf = (situation: Situation): Notice[] =>
  rules.map((rule) => rule(situation)).filter((notice) => notice !== null);

export const expectsList = (
  { tooOld, session }: StateAnswer,
  known: readonly LibraryRow[],
  onScreen: LibraryRow | undefined,
): boolean =>
  !tooOld &&
  session !== "ended" &&
  (onScreen === undefined ? known.length === 0 : onScreen.state !== "halted");

export const isWhole = (rows: readonly LibraryRow[]): boolean =>
  rows.length > 0 && rows.every(({ state, whole }) => state !== "open" || whole);

export interface Summary {
  readonly tone: "good" | "busy" | "stopped";
  readonly text: string;
}

export function summaryOf({ state, isReplaced, isKept }: Situation, isLoading: boolean): Summary {
  const { tooOld, diskFull, session, online } = state;
  const waiting = waitingOf(state);
  const waits = isSome(waiting) ? texts.sync.waiting(waiting) : null;
  const stop =
    isReplaced || isKept
      ? texts.sync.replaced
      : tooOld
        ? texts.sync.tooOld
        : diskFull
          ? texts.sync.full
          : session !== "live"
            ? texts.sync.ended
            : online
              ? null
              : texts.sync.offline;
  if (stop !== null) {
    return { tone: "stopped", text: waits === null ? stop : `${stop}. ${waits}` };
  }
  if (isLoading) {
    return {
      tone: "busy",
      text: waits === null ? texts.sync.loading : `${texts.sync.loading}. ${waits}`,
    };
  }
  return waits === null ? { tone: "good", text: texts.sync.done } : { tone: "busy", text: waits };
}
