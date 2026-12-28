import {
  type DragEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { LibraryId, RecordId } from "../api/generated.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import type { Target } from "../library/copying.ts";
import { useKeptFocus } from "../library/focus.ts";
import { type Here, home, placeOf, remember } from "../ui/address.ts";
import { DRAGGED } from "../library/dragged.ts";
import type { Copier } from "../library/view.tsx";
import { Alert } from "../ui/alert.tsx";
import { Button } from "../ui/button.tsx";
import { useAnswer, useLive } from "../ui/live.ts";
import { afterPress } from "../ui/press.ts";
import { watchTexts } from "../ui/typing.ts";
import { Content } from "./content.tsx";
import { Decide } from "./decide.tsx";
import { closes, Device, hidden as noDevice, opens, told } from "./device.tsx";
import { GroupDialog, NewGroup } from "./group.tsx";
import { aboutOf, type Gone, goneOf, nameOf, targetsOf } from "./groups.ts";
import {
  type Action,
  expectsList,
  isUnprotected,
  isWhole,
  noticesOf,
  type Situation,
  summaryOf,
} from "./notices.ts";
import type { Frame, Place } from "./place.ts";
import { SignOut } from "./sign-out.tsx";
import { texts } from "./texts.ts";
import { storeAfterList, type Updates } from "./update.ts";

const TIME_TO_PERSIST = 10_000;

const none: readonly LibraryRow[] = [];

function useGone(rows: readonly LibraryRow[]): [readonly Gone[], (gone: Gone) => void] {
  const last = useRef(rows);
  const [gone, setGone] = useState<readonly Gone[]>([]);
  useEffect(() => {
    const before = last.current;
    last.current = rows;
    setGone((now) => goneOf(now, before, rows));
  }, [rows]);
  return [gone, (hidden) => setGone((now) => now.filter((each) => each !== hidden))];
}

function useTime(ms: number): boolean {
  const [isOver, setIsOver] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => afterPress(() => setIsOver(true)), ms);
    return () => clearTimeout(timer);
  }, [ms]);
  return isOver;
}

export function Library({
  place: { client, state: liveState, libraries: liveLibraries },
  frame,
  here,
  updates,
}: {
  place: Extract<Place, { at: "open" }>;
  frame: Frame;
  here: Here;
  updates: Updates;
}) {
  const state = useLive(liveState);
  const listed = useLive(liveLibraries);
  const all = listed ?? none;
  const rows = all
    .filter(({ state }) => state === "open" || state === "halted")
    .sort((a, b) => Number(b.kind === "personal") - Number(a.kind === "personal"));
  const update = useLive(updates.stage) ?? "none";
  const hadTimeToPersist = useTime(TIME_TO_PERSIST);
  const hasFiles = useLive(updates.hasFiles);
  const isReady = hasFiles && listed && isWhole(listed);
  const [wasReady, setWasReady] = useState(false);
  useEffect(() => setWasReady((before) => before || isReady === true), [isReady]);
  const { address, arrival, since } = useSyncExternalStore(here.subscribe, here.get, here.get);
  const isDeciding = address.at === "decide";
  const wanted = address.at === "library" ? address.library : null;
  const first = rows.find(({ kind }) => kind === "personal") ?? rows[0];
  const row = wanted === null ? first : rows.find(({ library }) => library === wanted);
  const known = all.find(({ library }) => library === wanted);
  const isListedSince = (state?.listed ?? 0) >= since;
  const isGone = known !== undefined && row === undefined && isListedSince;
  const isUnknown = known === undefined && all.length > 0 && isListedSince;
  const checked = useRef(0);
  const onScreen = useRef<LibraryId | null>(null);
  useEffect(() => {
    if (row !== undefined) {
      checked.current = arrival;
      onScreen.current = row.library;
      if (address.at === "library") {
        remember(row.library, address);
      }
    } else if (wanted !== null && (isGone || (isUnknown && checked.current !== arrival))) {
      checked.current = arrival;
      here.fix(home(null), onScreen.current === wanted ? undefined : "library");
    }
  }, [address, arrival, row, wanted, isGone, isUnknown, here]);
  const lost = useSyncExternalStore(here.lost.subscribe, here.lost.get, here.lost.get) ?? null;
  const [isListed, setIsListed] = useState(false);
  const onListed = useCallback(() => setIsListed(true), []);
  const isStored = state?.stored === true;
  const isOver = isListed || (state !== undefined && !expectsList(state, all, row));
  useEffect(
    () => (isStored ? storeAfterList(updates, isOver, client.ended) : undefined),
    [isStored, isOver, updates, client],
  );
  const [from, setFrom] = useState<RecordId | null | undefined>(undefined);
  const decide = (file?: RecordId | null) => {
    setFrom(file);
    here.go({ at: "decide" });
  };
  const copier = useRef<Copier | null>(null);
  const [dropOn, setDropOn] = useState<LibraryId | null>(null);
  const [hidden, setHidden] = useState<readonly string[]>([]);
  const [side, setSide] = useState<Element | null>(null);
  const [isLeaving, setIsLeaving] = useState(false);
  const [device, setDevice] = useState(noDevice);
  const [group, setGroup] = useState<LibraryId | "new" | null>(null);
  const [gone, forget] = useGone(all);
  const creation = useAnswer(client, { ask: "creation" }) ?? null;
  const whole = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  useKeptFocus(whole, title);
  const [signingIn, setSigningIn] = useState<"asking" | "not reached" | "refused" | null>(null);
  const risk = useId();
  useEffect(() => watchTexts(client, window), [client]);
  const isTooOld = state?.tooOld === true && client.ended() === null;
  useEffect(() => {
    if (isTooOld) {
      void updates.look();
    }
  }, [isTooOld, updates]);
  if (state === undefined) {
    return null;
  }

  const over = client.ended();
  const isReplaced = over === "another build";
  const isKept = over !== null && !isReplaced && state.session === "ended";
  const situation: Situation = {
    state,
    update,
    hadTimeToPersist,
    isReplaced,
    isKept,
  };
  const act: Record<Action, () => unknown> = {
    "sign in": async () => {
      setSigningIn("asking");
      const went = await frame.signIn();
      setSigningIn(went === "refused" ? went : went ? null : "not reached");
    },
    update: updates.take,
    reload: () => location.reload(),
    look: () => void updates.look(state.stored),
  };
  const mayLoseCopy = isUnprotected(situation);
  const isLoading = rows.some(({ loading }) => loading !== null);
  const summary = summaryOf(situation, isLoading);
  const lostId = `lost ${arrival}`;
  const { sidebar, content, sync, notices, name, groups } = texts;
  const managed = rows.find(({ library, kind }) => library === group && kind === "group");
  const heading = isDeciding ? sidebar.decide : row === undefined ? name : nameOf(row);
  const targets: Target[] = isDeciding ? [] : targetsOf(rows, row);

  return (
    <div className="frame" ref={whole}>
      <aside className="sidebar">
        <div className="places">
          <p className="brand">{name}</p>
          <nav aria-label={sidebar.libraries}>
            <h2>{sidebar.libraries}</h2>
            <ul>
              {rows.map((each) => {
                const about = aboutOf(each, isDeciding ? [] : rows, row);
                const isTarget = targets.some(({ library }) => library === each.library);
                const takes = (event: DragEvent) =>
                  isTarget && event.dataTransfer.types.includes(DRAGGED);
                return (
                  <li key={each.library}>
                    <button
                      type="button"
                      className={dropOn === each.library ? "entry-button drop-now" : "entry-button"}
                      aria-current={!isDeciding && each === row ? "page" : undefined}
                      onClick={() =>
                        here.go({
                          ...placeOf(each.library),
                          library: each.kind === "personal" ? null : each.library,
                        })
                      }
                      onDragOver={(event) => {
                        if (takes(event)) {
                          event.preventDefault();
                          event.dataTransfer.dropEffect = "copy";
                          setDropOn(each.library);
                        }
                      }}
                      onDragLeave={() => setDropOn(null)}
                      onDrop={(event) => {
                        setDropOn(null);
                        if (takes(event)) {
                          event.preventDefault();
                          copier.current?.(each.library, event.dataTransfer.getData(DRAGGED));
                        }
                      }}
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
            {rows.length > 0 && (
              <Button variant="ghost" className="new-group" onClick={() => setGroup("new")}>
                {sidebar.newGroup}
              </Button>
            )}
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
        </div>
        <footer>
          <p className={`sync sync-${summary.tone}`} role="status" aria-label={sync.label}>
            {summary.text}
          </p>
          {state.stored && isReady === false && !wasReady && (
            <p className="not-offline">{sync.notOffline}</p>
          )}
          <div className="sidebar-actions">
            {state.stored && (
              <>
                <Button
                  variant="ghost"
                  aria-describedby={mayLoseCopy ? risk : undefined}
                  onClick={() => setDevice(opens)}
                >
                  {sidebar.device}
                  {mayLoseCopy && (
                    <span
                      className="badge device-mark"
                      aria-hidden="true"
                      title={notices.unprotected.title}
                    >
                      !
                    </span>
                  )}
                </Button>
                {mayLoseCopy && (
                  <span id={risk} hidden>
                    {notices.unprotected.title}
                  </span>
                )}
                <Button variant="ghost" onClick={frame.leaveAccount}>
                  {sidebar.switch}
                </Button>
              </>
            )}
            {!isKept && (
              <Button variant="ghost" onClick={() => setIsLeaving(true)}>
                {sidebar.signOut}
              </Button>
            )}
          </div>
        </footer>
      </aside>
      <main className="content">
        <div className="heading">
          <h1 ref={title} tabIndex={-1}>
            <bdi>{heading}</bdi>
          </h1>
          {!isDeciding && row?.kind === "group" && (
            <Button
              variant="outline"
              aria-label={groups.openLabel(nameOf(row))}
              onClick={() => setGroup(row.library)}
            >
              {groups.open}
            </Button>
          )}
        </div>
        {gone.map((lost) => (
          <Alert
            key={lost.library}
            tone="warning"
            title={groups.gone(lost.name)}
            actions={
              <Button
                variant="ghost"
                aria-label={`${notices.hide}: ${groups.gone(lost.name)}`}
                onClick={() => forget(lost)}
              >
                {notices.hide}
              </Button>
            }
          >
            <p>{groups.goneText}</p>
          </Alert>
        ))}
        {lost !== null && !hidden.includes(lostId) && (
          <Alert
            tone="plain"
            title={texts.lost.title}
            actions={
              <Button
                variant="ghost"
                aria-label={`${notices.hide}: ${texts.lost.title}`}
                onClick={() => setHidden([...hidden, lostId])}
              >
                {notices.hide}
              </Button>
            }
          >
            <p>{texts.lost[lost]}</p>
          </Alert>
        )}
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
              {action === "sign in" && signingIn !== null && signingIn !== "asking" && (
                <p role="alert">{texts.news[signingIn]}</p>
              )}
            </Alert>
          ))}
        {isDeciding ? (
          <Decide client={client} rows={all} nameOf={nameOf} from={from} />
        ) : row === undefined || address.at !== "library" ? (
          <p className="empty">{content.loading}</p>
        ) : (
          <Content
            client={client}
            row={row}
            here={here}
            address={address}
            arrival={arrival}
            side={side}
            targets={targets}
            copier={copier}
            onDecide={(file) => decide(file ?? null)}
            onListed={onListed}
          />
        )}
      </main>
      {isLeaving && (
        <SignOut
          client={client}
          hasCopy={frame.hasCopy}
          isStored={state.stored}
          onClose={() => setIsLeaving(false)}
        />
      )}
      {device.isShown && (
        <Device
          key={device.opening}
          client={client}
          saved={state.keeping}
          isUnprotected={mayLoseCopy}
          isFailed={device.isFailed}
          onTold={(isFailed, isOpen) => setDevice((now) => told(now, isFailed, isOpen))}
          onClose={() => setDevice((now) => closes(now, device.opening))}
        />
      )}
      {group === "new" && (
        <NewGroup
          client={client}
          state={state}
          rows={all}
          kept={creation}
          onMade={(made) => {
            here.go(home(made));
            setGroup(null);
          }}
          onClose={() => setGroup(null)}
        />
      )}
      {managed !== undefined && (
        <GroupDialog
          key={managed.library}
          client={client}
          row={managed}
          state={state}
          onClose={() => setGroup(null)}
        />
      )}
    </div>
  );
}
