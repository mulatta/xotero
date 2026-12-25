import {
  type FormEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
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
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { useAnswer } from "../ui/live.ts";
import { MemberList, useMembers } from "./group-members.tsx";
import {
  changeOf,
  type Draft,
  nameOf,
  personOf,
  saidOf,
  unsaved,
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

const closeIt = ({ currentTarget }: { currentTarget: Element }) =>
  currentTarget.closest("dialog")?.close();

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
  const [name, setName] = useState(kept?.name ?? "");
  const first = kept === null ? null : said.create.again;
  const { told, setTold, isBusy, unreached, send } = useServer(client, state, first);
  const made = rows.find(({ group, state }) => group === id && state !== "lost")?.library;
  useEffect(() => {
    if (made !== undefined && !isBusy) {
      onMade(made);
    }
  }, [made, isBusy, onMade]);
  const create = async (event: FormEvent) => {
    event.preventDefault();
    const wrong = wrongIn({ name });
    if (wrong !== null) {
      setTold(wrong);
      return;
    }
    const done = await send({ do: "create", group: id, name: name.trim() });
    if (done?.done && done.made !== null) {
      onMade(done.made);
    } else if (done?.done === false && done.why === "made before") {
      setId(newId());
    }
  };
  return (
    <Dialog
      title={said.create.title}
      onClose={onClose}
      actions={
        <>
          <Button variant="outline" onClick={closeIt}>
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
              onChange={({ target }) => setName(target.value)}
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

interface Shown {
  client: Client;
  row: LibraryRow;
  state: StateAnswer;
  onClose: () => void;
}

export function GroupDialog(shown: Shown) {
  const { row, onClose } = shown;
  const said = texts.groups;
  return (
    <Dialog
      title={said.title(nameOf(row))}
      onClose={onClose}
      actions={
        <Button variant="outline" onClick={closeIt}>
          {said.close}
        </Button>
      }
    >
      {row.team === null ? <p>{said.waiting}</p> : <Details {...shown} team={row.team} />}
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

const isRole = (role: string): role is MemberRole => role === "member" || role === "admin";

function RoleChoice({
  label,
  role,
  onChoose,
}: {
  label: string;
  role: MemberRole;
  onChoose: (role: MemberRole) => void;
}) {
  const { roles } = texts.sidebar;
  return (
    <Labelled label={label}>
      {(id) => (
        <select
          id={id}
          value={role}
          onChange={({ target: { value } }) => isRole(value) && onChoose(value)}
        >
          <option value="member">{roles.member}</option>
          <option value="admin">{roles.admin}</option>
        </select>
      )}
    </Labelled>
  );
}

function Details({ client, row, state, onClose, team }: Shown & { team: Team }) {
  const said = texts.groups;
  const { rights } = row;
  const account = useAnswer(client, { ask: "account" }) ?? null;
  const [draft, setDraft] = useState<Draft>({});
  const [newcomer, setNewcomer] = useState("");
  const [role, setRole] = useState<MemberRole>("member");
  const [picked, setPicked] = useState<UserId | null>(null);
  const [newRole, setNewRole] = useState<MemberRole | null>(null);
  const [question, setQuestion] = useState<Question | null>(null);
  const [isSure, setIsSure] = useState(false);
  const asker = useRef<HTMLElement | null>(null);
  const place = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLParagraphElement>(null);
  useKeptFocus(place, line);
  const { told, setTold, isBusy, unreached, send } = useServer(client, state);
  const members = useMembers(client, team, unreached === null);
  const { group, version } = team;
  const shown = { ...team, ...draft };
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
    const change = changeOf(team, draft);
    const wrong = wrongIn(draft);
    if (wrong !== null || change === null) {
      setTold(wrong ?? said.same);
      return;
    }
    if ((await send({ do: "change", group, version, change }))?.done) {
      setDraft((now) => unsaved(now, draft));
    }
  };
  const add = async (event: FormEvent) => {
    event.preventDefault();
    const user = userOf(newcomer);
    if (user === null) {
      setTold(said.wrong.user);
    } else if ((await send({ do: "member", group, version, user, role }))?.done) {
      setNewcomer((now) => (now === newcomer ? "" : now));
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
      if ((await send(change))?.done) {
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
        {rights.settings ? (
          <form className="ask" onSubmit={(event) => void save(event)}>
            <Labelled label={said.name}>
              {(id) => (
                <input
                  id={id}
                  value={shown.name}
                  dir="auto"
                  onChange={({ target }) => setDraft({ ...draft, name: target.value })}
                />
              )}
            </Labelled>
            <Labelled label={said.description}>
              {(id) => (
                <textarea
                  id={id}
                  rows={2}
                  value={shown.description}
                  dir="auto"
                  onChange={({ target }) => setDraft({ ...draft, description: target.value })}
                />
              )}
            </Labelled>
            <Labelled label={said.libraryEditing}>
              {(id) => (
                <select
                  id={id}
                  value={shown.libraryEditing}
                  onChange={({ target }) =>
                    setDraft({ ...draft, libraryEditing: target.value as LibraryEditing })
                  }
                >
                  <option value="members">{said.rules.members}</option>
                  <option value="admins">{said.rules.admins}</option>
                </select>
              )}
            </Labelled>
            <Labelled label={said.fileEditing}>
              {(id) => (
                <select
                  id={id}
                  value={shown.fileEditing}
                  onChange={({ target }) =>
                    setDraft({ ...draft, fileEditing: target.value as FileEditing })
                  }
                >
                  <option value="members">{said.rules.members}</option>
                  <option value="admins">{said.rules.admins}</option>
                  <option value="none">{said.rules.none}</option>
                </select>
              )}
            </Labelled>
            <div className="group-actions">
              <Button type="submit" aria-disabled={isBusy}>
                {said.save}
              </Button>
            </div>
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
      {rights.members && (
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
                  onChange={({ target }) => setNewcomer(target.value)}
                />
              )}
            </Labelled>
            <RoleChoice label={said.memberRole} role={role} onChoose={setRole} />
            <div className="group-actions">
              <Button type="submit" aria-disabled={isBusy}>
                {said.add}
              </Button>
            </div>
          </form>
        </Part>
      )}
      <Part title={said.leave}>
        {canLeave ? (
          <div className="group-actions">
            <Button
              variant="outline"
              onClick={({ currentTarget }) =>
                account !== null && ask({ what: "leave", user: account }, currentTarget)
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
              onClick={({ currentTarget }) => ask({ what: "delete" }, currentTarget)}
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
