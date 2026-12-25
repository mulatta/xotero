import { useEffect, useState } from "react";
import type { LibraryId, RecordId } from "../api/generated.ts";
import type { LibraryRow } from "../core/read.ts";
import { Alert } from "../ui/alert.tsx";
import { Button } from "../ui/button.tsx";
import { useLive } from "../ui/live.ts";
import { Content } from "./content.tsx";
import { Decide } from "./decide.tsx";
import { type Action, noticesOf, type Situation, summaryOf } from "./notices.ts";
import type { Frame, Place } from "./place.ts";
import { SignOut } from "./sign-out.tsx";
import { texts } from "./texts.ts";
import type { Updates } from "./update.ts";

const TIME_TO_PERSIST = 10_000;

const nameOf = ({ kind, library }: LibraryRow) =>
  kind === "personal" ? texts.sidebar.personal : texts.sidebar.group(library.slice(-6));

function stateOf({ state, shown, loading, write }: LibraryRow): string | null {
  const { halted, readOnly } = texts.sidebar;
  if (state === "halted") {
    return halted;
  }
  if (!shown && loading !== null) {
    const { cursor, goal } = loading;
    return texts.sidebar.loading(goal === null || goal === 0 ? null : Math.min(1, cursor / goal));
  }
  return write ? null : readOnly;
}

function useTime(ms: number): boolean {
  const [isOver, setIsOver] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setIsOver(true), ms);
    return () => clearTimeout(timer);
  }, [ms]);
  return isOver;
}

export function Library({
  place: { client, state: liveState, libraries: liveLibraries },
  frame,
  updates,
}: {
  place: Extract<Place, { at: "open" }>;
  frame: Frame;
  updates: Updates;
}) {
  const state = useLive(liveState);
  const all = useLive(liveLibraries) ?? [];
  const rows = all
    .filter(({ state }) => state === "open" || state === "halted")
    .sort((a, b) => Number(b.kind === "personal") - Number(a.kind === "personal"));
  const update = useLive(updates.stage) ?? "none";
  const hadTimeToPersist = useTime(TIME_TO_PERSIST);
  const [picked, setPicked] = useState<LibraryId | "decide" | null>(null);
  const [from, setFrom] = useState<RecordId | null | undefined>(undefined);
  const decide = (file?: RecordId | null) => {
    setFrom(file);
    setPicked("decide");
  };
  const [hidden, setHidden] = useState<readonly string[]>([]);
  const [side, setSide] = useState<Element | null>(null);
  const [isLeaving, setIsLeaving] = useState(false);
  const [signingIn, setSigningIn] = useState<"asking" | "not reached" | null>(null);
  const isTooOld = state?.tooOld === true && client.ended() === null;
  useEffect(() => {
    if (isTooOld) {
      void updates.look();
    }
  }, [isTooOld, updates]);
  if (state === undefined) {
    return null;
  }

  const situation: Situation = {
    state,
    update,
    hadTimeToPersist,
    isReplaced: client.ended() === "another build",
  };
  const act: Record<Action, () => unknown> = {
    "sign in": async () => {
      setSigningIn("asking");
      setSigningIn((await frame.signIn()) ? null : "not reached");
    },
    update: updates.take,
    reload: () => location.reload(),
    look: () => void updates.look(),
  };
  const isLoading = rows.some(({ loading }) => loading !== null);
  const summary = summaryOf(situation, isLoading);
  const row = rows.find(({ library }) => library === picked) ?? rows[0];
  const isDeciding = picked === "decide";
  const { sidebar, content, sync, notices, name } = texts;
  const heading = isDeciding ? sidebar.decide : row === undefined ? name : nameOf(row);

  return (
    <div className="frame">
      <aside className="sidebar">
        <p className="brand">{name}</p>
        <nav aria-label={sidebar.libraries}>
          <h2>{sidebar.libraries}</h2>
          <ul>
            {rows.map((each) => {
              const about = stateOf(each);
              return (
                <li key={each.library}>
                  <button
                    type="button"
                    className="entry-button"
                    aria-current={!isDeciding && each === row ? "page" : undefined}
                    onClick={() => setPicked(each.library)}
                  >
                    <span>{nameOf(each)}</span>
                    {about !== null && <span className="about">{about}</span>}
                  </button>
                  {!isDeciding && each === row && <div ref={setSide} />}
                </li>
              );
            })}
          </ul>
          {rows.length === 0 && <p className="quiet">{sidebar.empty}</p>}
          {(state.undecided > 0 || isDeciding) && (
            <button
              type="button"
              className="entry-button"
              aria-current={isDeciding ? "page" : undefined}
              onClick={() => decide()}
            >
              <span>{sidebar.decide}</span>
              <span className="badge">{state.undecided}</span>
            </button>
          )}
        </nav>
        <footer>
          <p className={`sync sync-${summary.tone}`} role="status" aria-label={sync.label}>
            {summary.text}
          </p>
          <div className="sidebar-actions">
            {state.stored && (
              <Button variant="ghost" onClick={frame.leaveAccount}>
                {sidebar.switch}
              </Button>
            )}
            <Button variant="ghost" onClick={() => setIsLeaving(true)}>
              {sidebar.signOut}
            </Button>
          </div>
        </footer>
      </aside>
      <main className="content">
        <h1>{heading}</h1>
        {noticesOf(situation)
          .filter(({ id }) => !hidden.includes(id))
          .map(({ id, tone, title, text, action, canHide }) => (
            <Alert
              key={id}
              tone={tone}
              title={title}
              actions={
                <>
                  {action !== undefined && (
                    <Button
                      key={action}
                      variant={tone === "plain" ? "outline" : "default"}
                      disabled={
                        (action === "look" && update === "looking") ||
                        (action === "sign in" && signingIn === "asking")
                      }
                      onClick={act[action]}
                    >
                      {texts.actions[action]}
                    </Button>
                  )}
                  {canHide && (
                    <Button
                      variant="ghost"
                      aria-label={`${notices.hide}: ${title}`}
                      onClick={() => setHidden([...hidden, id])}
                    >
                      {notices.hide}
                    </Button>
                  )}
                </>
              }
            >
              {text !== "" && <p>{text}</p>}
              {action === "sign in" && signingIn === "not reached" && (
                <p role="alert">{texts.news["not reached"]}</p>
              )}
            </Alert>
          ))}
        {isDeciding ? (
          <Decide client={client} rows={all} nameOf={nameOf} from={from} />
        ) : row === undefined ? (
          <p className="empty">{content.loading}</p>
        ) : (
          <Content
            client={client}
            row={row}
            side={side}
            onDecide={(file) => decide(file ?? null)}
          />
        )}
      </main>
      {isLeaving && (
        <SignOut client={client} isStored={state.stored} onClose={() => setIsLeaving(false)} />
      )}
    </div>
  );
}
