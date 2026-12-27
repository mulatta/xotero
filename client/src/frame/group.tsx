import {
  type FormEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type {
  FileEditing,
  GroupId,
  LibraryEditing,
  LibraryId,
  Member,
  MemberRole,
  UserId,
} from "../api/generated.ts";
import type { Creation } from "../core/copy.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import type { StateAnswer } from "../core/read/state.ts";
import type { Team } from "../core/rights.ts";
import type { Client, GroupAsk, GroupDone } from "../host/tab.ts";
import { useKeptFocus } from "../library/focus.ts";
import { useIsOpen } from "../library/waiting.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, type Guard, useGuard } from "../ui/dialog.tsx";
import { useForm } from "../ui/form.ts";
import { useAnswer } from "../ui/live.ts";
import { textsOf } from "../ui/typing.ts";
import { MemberList, useMembers } from "./group-members.tsx";
import {
  changeOf,
  comparedWith,
  type Draft,
  isBehind,
  nameOf,
  personOf,
  type Setting,
  type Settings,
  saidOf,
  theirs,
  typedIn,
  userOf,
  wrongIn,
} from "./groups.ts";
import { texts } from "./texts.ts";

type Send = (ask: GroupAsk) => Promise<GroupDone | null>;

function useServer(client: Client, { online, session }: StateAnswer, first: string | null = null) {
  const said = texts.groups;
  const [told, setTold] = useState(first);
  const [isBusy, setIsBusy] = useState(false);
  const unreached = session !== "live" ? said.signedOut : online ? null : said.offline;
  const send: Send = async (ask) => {
    if (isBusy) {
      return null;
    }
    if (unreached !== null) {
      setTold(null);
      return null;
    }
    setIsBusy(true);
    setTold(said.working);
    const done = await client.group(ask);
    setIsBusy(false);
    setTold(saidOf(done, ask.do) ?? said.done);
    return done;
  };
  return { told, setTold, isBusy, unreached, send };
}

function Told({
  told,
  unreached,
  place,
}: {
  told: string | null;
  unreached: string | null;
  place?: RefObject<HTMLParagraphElement | null>;
}) {
  return (
    <p className="group-told" role="status" ref={place} tabIndex={-1}>
      {told ?? unreached}
    </p>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="group-part" aria-labelledby={id}>
      <h3 id={id}>{title}</h3>
      {children}
    </section>
  );
}

function Labelled({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="ask-field">
      <label htmlFor={id}>{label}</label>
      {children(id)}
    </div>
  );
}

function YourId({ client }: { client: Client }) {
  const account = useAnswer(client, { ask: "account" }) ?? "";
  return (
    <Labelled label={texts.groups.yourId}>
      {(id) => (
        <input
          id={id}
          className="group-id"
          readOnly
          value={account}
          onFocus={({ target }) => target.select()}
        />
      )}
    </Labelled>
  );
}

const newId = () => crypto.randomUUID() as string as GroupId;

export function NewGroup({
  client,
  state,
  rows,
  kept,
  onMade,
  onClose,
}: {
  client: Client;
  state: StateAnswer;
  rows: readonly LibraryRow[];
  kept: Creation | null;
  onMade: (library: LibraryId) => void;
  onClose: () => void;
}) {
  const said = texts.groups;
  const form = useId();
  const [id, setId] = useState(() => kept?.group ?? newId());
  const typed = textsOf(client, "new group");
  const written = useForm(typed, "name", kept?.name ?? "");
  const name = written.value;
  const [asked, setAsked] = useState(kept?.name ?? null);
  const first = kept === null ? null : said.create.again;
  const { told, setTold, isBusy, unreached, send } = useServer(client, state, first);
  const guard = useGuard(typed, isBusy, onClose);
  const made = rows.find(({ group, state }) => group === id && state !== "lost")?.library;
  const isOpen = useIsOpen();
  const enter = (library: LibraryId) => {
    written.cancel();
    if (isOpen.current) {
      onMade(library);
    }
  };
  useEffect(() => {
    if (made !== undefined && !isBusy) {
      if (written.value.trim() === asked) {
        enter(made);
      } else {
        setTold(said.why["made before"]);
        setId(newId());
      }
    }
  }, [made, isBusy]);
  const create = async (event: FormEvent) => {
    event.preventDefault();
    const wrong = wrongIn({ name });
    if (wrong !== null) {
      setTold(wrong);
      return;
    }
    if (!isBusy && unreached === null) {
      setAsked(name.trim());
    }
    const done = await send({ do: "create", group: id, name: name.trim() });
    if (done?.done && done.made !== null) {
      enter(done.made);
    } else if (done?.done === false && done.why === "made before") {
      setId(newId());
    }
  };
  return (
    <Dialog
      title={said.create.title}
      onClose={onClose}
      guard={guard}
      actions={
        <>
          <Button variant="outline" onClick={() => void guard.close()}>
            {said.cancel}
          </Button>
          <Button type="submit" form={form} aria-disabled={isBusy}>
            {said.create.confirm}
          </Button>
        </>
      }
    >
      <form id={form} className="ask" onSubmit={(event) => void create(event)}>
        <p>{said.create.about}</p>
        <Labelled label={said.name}>
          {(id) => (
            <input
              id={id}
              value={name}
              dir="auto"
              readOnly={isBusy}
              onChange={({ target }) => written.change(target.value)}
            />
          )}
        </Labelled>
        <p className="quiet">{said.create.join}</p>
        <YourId client={client} />
        <Told told={told} unreached={unreached} />
      </form>
    </Dialog>
  );
}

type Question =
  | { readonly what: "remove" | "hand over"; readonly person: Member }
  | { readonly what: "leave"; readonly user: UserId }
  | { readonly what: "delete" };

const placeOf = ({ library }: LibraryRow) => `group ${library}`;

interface Shown {
  client: Client;
  row: LibraryRow;
  state: StateAnswer;
  onClose: () => void;
}

export function GroupDialog(shown: Shown) {
  const { client, row, state, onClose } = shown;
  const said = texts.groups;
  const server = useServer(client, state);
  const guard = useGuard(textsOf(client, placeOf(row)), server.isBusy, onClose);
  return (
    <Dialog
      title={said.title(nameOf(row))}
      onClose={onClose}
      guard={guard}
      actions={
        <Button variant="outline" onClick={() => void guard.close()}>
          {said.close}
        </Button>
      }
    >
      {row.team === null ? (
        <p>{said.waiting}</p>
      ) : (
        <Details {...shown} team={row.team} server={server} guard={guard} />
      )}
    </Dialog>
  );
}

function Waiting({
  client,
  library,
  isStored,
}: {
  client: Client;
  library: LibraryId;
  isStored: boolean;
}) {
  const waiting = useAnswer(client, { ask: "losses", library });
  if (waiting === undefined) {
    return null;
  }
  const work = { changes: waiting.edits.length, files: waiting.files.length };
  const said = texts.groups;
  return (
    <p>{work.changes + work.files === 0 ? said.leaveClean : said.leaveWaiting(work, isStored)}</p>
  );
}

const mayHaveMoved = new Set<string>(["changed", "not reached", "unanswered"]);

const isRole = (role: string): role is MemberRole => role === "member" || role === "admin";

function RoleChoice({
  label,
  role,
  isLocked,
  onChoose,
}: {
  label: string;
  role: MemberRole;
  isLocked: boolean;
  onChoose: (role: MemberRole) => void;
}) {
  const { roles } = texts.sidebar;
  return (
    <Labelled label={label}>
      {(id) => (
        <select
          id={id}
          value={role}
          disabled={isLocked}
          onChange={({ target: { value } }) => isRole(value) && onChoose(value)}
        >
          <option value="member">{roles.member}</option>
          <option value="admin">{roles.admin}</option>
        </select>
      )}
    </Labelled>
  );
}

function Theirs({ now, setting }: { now: Settings; setting: Setting }) {
  const { [setting]: value } = now;
  const said = texts.groups;
  if (value === undefined) {
    return null;
  }
  const isRule = setting === "libraryEditing" || setting === "fileEditing";
  const words = isRule ? said.rules[value as FileEditing] : value;
  return (
    <p className="quiet">
      {said.theirs} <bdi>{words || said.empty}</bdi>
    </p>
  );
}

function Details({
  client,
  row,
  state,
  onClose,
  team,
  server: { told, setTold, isBusy, unreached, send },
  guard,
}: Shown & { team: Team; server: ReturnType<typeof useServer>; guard: Guard }) {
  const said = texts.groups;
  const { rights } = row;
  const account = useAnswer(client, { ask: "account" }) ?? null;
  const [role, setRole] = useState<MemberRole>("member");
  const [picked, setPicked] = useState<UserId | null>(null);
  const [newRole, setNewRole] = useState<MemberRole | null>(null);
  const [question, setQuestion] = useState<Question | null>(null);
  const [isSure, setIsSure] = useState(false);
  const isLocked = isBusy || question !== null;
  const isOpen = useIsOpen();
  const asker = useRef<HTMLElement | null>(null);
  const place = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLParagraphElement>(null);
  useKeptFocus(place, line);
  const members = useMembers(client, team, unreached === null);
  const { group, version } = team;
  const typed = textsOf(client, placeOf(row));
  const settings = useForm<Draft | null>(typed, "settings", null);
  const invited = useForm(typed, "person", "");
  const [draft, newcomer] = [settings.value, invited.value];
  useLayoutEffect(() => {
    if (!isBusy && isBehind(draft, team)) {
      settings.change(comparedWith(draft, team));
    }
  }, [settings, draft, team, isBusy]);
  const shown = { ...team, ...draft?.now };
  const now = theirs(draft);
  const write = (change: Settings) => settings.change(typedIn(settings.value, team, change));
  const person = members.list?.find(({ userID }) => userID === picked);
  const personRole = person !== undefined && isRole(person.role) ? person.role : null;
  const canLeave = rights.role === "admin" || rights.role === "member";
  const mayAsk: Record<Question["what"], boolean> = {
    remove: rights.members,
    "hand over": rights.members,
    leave: canLeave,
    delete: rights.remove,
  };
  if (question !== null && !mayAsk[question.what]) {
    setQuestion(null);
  }

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (isBusy) {
      return;
    }
    const change = draft && changeOf(draft);
    if (draft === null || change === null) {
      settings.cancel();
      setTold(said.same);
      return;
    }
    const wrong = wrongIn(change);
    if (wrong !== null) {
      setTold(wrong);
      return;
    }
    const done = await send({ do: "change", group, version: draft.version, change });
    if (done === null || settings.value !== draft) {
      return;
    }
    if (done.done) {
      settings.cancel();
    } else if (mayHaveMoved.has(done.why)) {
      settings.change({ ...draft, at: "sent" });
    }
  };
  const add = async (event: FormEvent) => {
    event.preventDefault();
    const user = userOf(newcomer);
    if (user === null) {
      setTold(said.wrong.user);
    } else if ((await send({ do: "member", group, version, user, role }))?.done) {
      invited.cancel();
    }
  };
  const changeRole = async (user: UserId) => {
    if (newRole === null || newRole === personRole) {
      setTold(said.same);
    } else {
      await send({ do: "member", group, version, user, role: newRole });
    }
  };
  const ask = (asked: Question, button: HTMLElement) => {
    asker.current = button;
    setIsSure(false);
    setTold(null);
    setQuestion(asked);
  };
  const askLast = async (asked: Question, button: HTMLElement) => {
    if (await guard.mayDiscard()) {
      ask(asked, button);
    }
  };
  const giveUp = () => {
    setQuestion(null);
    asker.current?.focus();
  };
  const confirm = async (asked: Question) => {
    if (asked.what === "delete" || asked.what === "leave") {
      const change =
        asked.what === "delete"
          ? ({ do: "delete", group, version } as const)
          : ({ do: "leave", group, version, user: asked.user } as const);
      if ((await send(change))?.done && isOpen.current) {
        onClose();
      }
    } else {
      await send({ do: asked.what, group, version, user: asked.person.userID });
      giveUp();
    }
  };
  const asks = (asked: Question): string => {
    switch (asked.what) {
      case "delete":
        return said.deleteAbout(nameOf(row));
      case "leave":
        return said.leaveAbout(nameOf(row));
      case "remove":
        return said.removeAsk(personOf(asked.person.displayName), asked.person.userID);
      case "hand over":
        return said.handOverAsk(personOf(asked.person.displayName), asked.person.userID);
    }
  };

  return (
    <div className="group" ref={place}>
      {rights.role !== null && (
        <dl className="group-about">
          <dt>{said.role}</dt>
          <dd>{texts.sidebar.roles[rights.role]}</dd>
        </dl>
      )}
      <YourId client={client} />
      <Part title={said.settings}>
        {rights.settings || draft !== null ? (
          <form className="ask" onSubmit={(event) => void save(event)}>
            {draft?.at === "compared" && <p className="told">{said.compared}</p>}
            <Labelled label={said.name}>
              {(id) => (
                <input
                  id={id}
                  value={shown.name}
                  dir="auto"
                  readOnly={isLocked || !rights.settings}
                  onChange={({ target }) => write({ name: target.value })}
                />
              )}
            </Labelled>
            <Theirs now={now} setting="name" />
            <Labelled label={said.description}>
              {(id) => (
                <textarea
                  id={id}
                  rows={2}
                  value={shown.description}
                  dir="auto"
                  readOnly={isLocked || !rights.settings}
                  onChange={({ target }) => write({ description: target.value })}
                />
              )}
            </Labelled>
            <Theirs now={now} setting="description" />
            <Labelled label={said.libraryEditing}>
              {(id) => (
                <select
                  id={id}
                  value={shown.libraryEditing}
                  disabled={isLocked || !rights.settings}
                  onChange={({ target }) =>
                    write({ libraryEditing: target.value as LibraryEditing })
                  }
                >
                  <option value="members">{said.rules.members}</option>
                  <option value="admins">{said.rules.admins}</option>
                </select>
              )}
            </Labelled>
            <Theirs now={now} setting="libraryEditing" />
            <Labelled label={said.fileEditing}>
              {(id) => (
                <select
                  id={id}
                  value={shown.fileEditing}
                  disabled={isLocked || !rights.settings}
                  onChange={({ target }) => write({ fileEditing: target.value as FileEditing })}
                >
                  <option value="members">{said.rules.members}</option>
                  <option value="admins">{said.rules.admins}</option>
                  <option value="none">{said.rules.none}</option>
                </select>
              )}
            </Labelled>
            <Theirs now={now} setting="fileEditing" />
            {rights.settings ? (
              <div className="group-actions">
                <Button type="submit" aria-disabled={isBusy}>
                  {said.save}
                </Button>
              </div>
            ) : (
              <p className="quiet">{said.notYours}</p>
            )}
          </form>
        ) : (
          <>
            <dl className="group-about">
              {team.description !== "" && (
                <>
                  <dt>{said.description}</dt>
                  <dd>
                    <bdi>{team.description}</bdi>
                  </dd>
                </>
              )}
              <dt>{said.libraryEditing}</dt>
              <dd>{said.rules[team.libraryEditing]}</dd>
              <dt>{said.fileEditing}</dt>
              <dd>{said.rules[team.fileEditing]}</dd>
            </dl>
            <p className="quiet">{said.notYours}</p>
          </>
        )}
      </Part>
      <Part title={said.members}>
        <MemberList
          members={members}
          account={account}
          picked={picked}
          onPick={
            rights.members
              ? (user) => {
                  setPicked(user);
                  setNewRole(null);
                }
              : null
          }
        />
        {!rights.members && <p className="quiet">{said.onlyOwner}</p>}
        {rights.members && personRole === null && <p className="quiet">{said.pick}</p>}
        {rights.members && person !== undefined && personRole !== null && (
          <>
            <RoleChoice
              label={said.roleOf(personOf(person.displayName))}
              role={newRole ?? personRole}
              isLocked={isLocked}
              onChoose={setNewRole}
            />
            <div className="group-actions">
              <Button aria-disabled={isBusy} onClick={() => void changeRole(person.userID)}>
                {said.setRole}
              </Button>
              <Button
                variant="outline"
                onClick={({ currentTarget }) => ask({ what: "remove", person }, currentTarget)}
              >
                {said.remove}
              </Button>
              <Button
                variant="outline"
                onClick={({ currentTarget }) => ask({ what: "hand over", person }, currentTarget)}
              >
                {said.handOver}
              </Button>
            </div>
          </>
        )}
      </Part>
      {(rights.members || newcomer !== "") && (
        <Part title={said.addTitle}>
          <form className="ask" onSubmit={(event) => void add(event)}>
            <p className="quiet">{said.addAbout}</p>
            <Labelled label={said.user}>
              {(id) => (
                <input
                  id={id}
                  className="group-id"
                  value={newcomer}
                  spellCheck={false}
                  autoComplete="off"
                  readOnly={isLocked || !rights.members}
                  onChange={({ target }) => invited.change(target.value)}
                />
              )}
            </Labelled>
            <RoleChoice
              label={said.memberRole}
              role={role}
              isLocked={isLocked || !rights.members}
              onChoose={setRole}
            />
            {rights.members && (
              <div className="group-actions">
                <Button type="submit" aria-disabled={isBusy}>
                  {said.add}
                </Button>
              </div>
            )}
          </form>
        </Part>
      )}
      <Part title={said.leave}>
        {canLeave ? (
          <div className="group-actions">
            <Button
              variant="outline"
              onClick={({ currentTarget }) =>
                account !== null && void askLast({ what: "leave", user: account }, currentTarget)
              }
            >
              {said.leave}
            </Button>
          </div>
        ) : (
          <p className="quiet">{said.ownerStays}</p>
        )}
      </Part>
      {rights.remove && (
        <Part title={said.delete}>
          <div className="group-actions">
            <Button
              variant="outline"
              onClick={({ currentTarget }) => void askLast({ what: "delete" }, currentTarget)}
            >
              {said.delete}
            </Button>
          </div>
        </Part>
      )}
      {question !== null && (
        <fieldset className="group-question">
          <legend>{asks(question)}</legend>
          {question.what === "leave" && (
            <Waiting client={client} library={row.library} isStored={state.stored} />
          )}
          {question.what === "delete" && (
            <label className="group-check">
              <input
                type="checkbox"
                checked={isSure}
                onChange={({ target }) => setIsSure(target.checked)}
              />
              {said.deleteCheck}
            </label>
          )}
          <div className="group-actions">
            <Button variant="outline" autoFocus onClick={giveUp}>
              {said.cancel}
            </Button>
            <Button
              variant={question.what === "hand over" ? "default" : "destructive"}
              disabled={question.what === "delete" && !isSure}
              aria-disabled={isBusy}
              onClick={() => void confirm(question)}
            >
              {question.what === "delete"
                ? said.deleteConfirm
                : question.what === "leave"
                  ? said.leaveConfirm
                  : said.confirm}
            </Button>
          </div>
        </fieldset>
      )}
      <Told told={told} unreached={unreached} place={line} />
    </div>
  );
}
