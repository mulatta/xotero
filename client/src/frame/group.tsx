import { type FormEvent, type ReactNode, type RefObject, useId, useRef, useState } from "react";
import type { FileEditing, LibraryEditing, LibraryId, MemberRole } from "../api/generated.ts";
import type { LibraryRow, StateAnswer } from "../core/read.ts";
import type { Team } from "../core/rights.ts";
import type { Client, GroupAsk } from "../host/tab.ts";
import { useKeptFocus } from "../library/focus.ts";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { useAnswer } from "../ui/live.ts";
import { changeOf, type Draft, nameOf, saidOf, unsaved, userOf, wrongIn } from "./groups.ts";
import { texts } from "./texts.ts";

type Send = (ask: GroupAsk) => Promise<LibraryId | null | false>;

function useServer(client: Client, { online, session }: StateAnswer) {
  const said = texts.groups;
  const [told, setTold] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const unreached = session !== "live" ? said.signedOut : online ? null : said.offline;
  const send: Send = async (ask) => {
    if (isBusy) {
      return false;
    }
    if (unreached !== null) {
      setTold(null);
      return false;
    }
    setIsBusy(true);
    setTold(said.working);
    const done = await client.group(ask);
    setIsBusy(false);
    setTold(saidOf(done) ?? said.done);
    return done.done ? done.made : false;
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

export function NewGroup({
  client,
  state,
  onMade,
  onClose,
}: {
  client: Client;
  state: StateAnswer;
  onMade: (library: LibraryId) => void;
  onClose: () => void;
}) {
  const said = texts.groups;
  const form = useId();
  const [name, setName] = useState("");
  const { told, setTold, isBusy, unreached, send } = useServer(client, state);
  const create = async (event: FormEvent) => {
    event.preventDefault();
    const wrong = wrongIn({ name });
    if (wrong !== null) {
      setTold(wrong);
      return;
    }
    const made = await send({ do: "create", name: name.trim() });
    if (made !== false && made !== null) {
      onMade(made);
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

type Question = "remove" | "hand over" | "delete";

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

function Details({ client, row, state, onClose, team }: Shown & { team: Team }) {
  const said = texts.groups;
  const { rights } = row;
  const [draft, setDraft] = useState<Draft>({});
  const [person, setPerson] = useState("");
  const [role, setRole] = useState<MemberRole>("member");
  const [question, setQuestion] = useState<Question | null>(null);
  const [isSure, setIsSure] = useState(false);
  const asker = useRef<HTMLElement | null>(null);
  const place = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLParagraphElement>(null);
  useKeptFocus(place, line);
  const { told, setTold, isBusy, unreached, send } = useServer(client, state);
  const { group, version } = team;
  const shown = { ...team, ...draft };
  if (question !== null && !(question === "delete" ? rights.remove : rights.members)) {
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
    if ((await send({ do: "change", group, version, change })) !== false) {
      setDraft((now) => unsaved(now, draft));
    }
  };
  const named = () => {
    const user = userOf(person);
    if (user === null) {
      setTold(said.wrong.user);
    }
    return user;
  };
  const setMember = async (event: FormEvent) => {
    event.preventDefault();
    const user = named();
    if (user !== null && (await send({ do: "member", group, version, user, role })) !== false) {
      setPerson((now) => (now === person ? "" : now));
    }
  };
  const ask = (what: Question, button: HTMLElement) => {
    if (what === "delete" || named() !== null) {
      asker.current = button;
      setIsSure(false);
      setTold(null);
      setQuestion(what);
    }
  };
  const giveUp = () => {
    setQuestion(null);
    asker.current?.focus();
  };
  const confirm = async () => {
    const user = userOf(person);
    const asked = question;
    if (asked === "delete") {
      if ((await send({ do: "delete", group, version })) !== false) {
        onClose();
      }
    } else if (asked !== null && user !== null) {
      if ((await send({ do: asked, group, version, user })) !== false) {
        setPerson((now) => (now === person ? "" : now));
      }
      giveUp();
    }
  };
  const roleName = rights.role === null ? said.roleUnknown : texts.sidebar.roles[rights.role];

  return (
    <div className="group" ref={place}>
      <dl className="group-about">
        <dt>{said.role}</dt>
        <dd>{roleName}</dd>
      </dl>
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
        {rights.members ? (
          <form className="ask" onSubmit={(event) => void setMember(event)}>
            <p className="quiet">{said.noList}</p>
            <Labelled label={said.user}>
              {(id) => (
                <input
                  id={id}
                  className="group-id"
                  value={person}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={({ target }) => setPerson(target.value)}
                />
              )}
            </Labelled>
            <Labelled label={said.memberRole}>
              {(id) => (
                <select
                  id={id}
                  value={role}
                  onChange={({ target }) => setRole(target.value as MemberRole)}
                >
                  <option value="member">{texts.sidebar.roles.member}</option>
                  <option value="admin">{texts.sidebar.roles.admin}</option>
                </select>
              )}
            </Labelled>
            <div className="group-actions">
              <Button type="submit" aria-disabled={isBusy}>
                {said.set}
              </Button>
              <Button
                variant="outline"
                onClick={({ currentTarget }) => ask("remove", currentTarget)}
              >
                {said.remove}
              </Button>
              <Button
                variant="outline"
                onClick={({ currentTarget }) => ask("hand over", currentTarget)}
              >
                {said.handOver}
              </Button>
            </div>
            <p className="quiet">{said.ownerStays}</p>
          </form>
        ) : (
          <p className="quiet">{said.onlyOwner}</p>
        )}
      </Part>
      {rights.remove && (
        <Part title={said.delete}>
          <div className="group-actions">
            <Button variant="outline" onClick={({ currentTarget }) => ask("delete", currentTarget)}>
              {said.delete}
            </Button>
          </div>
        </Part>
      )}
      {question !== null && (
        <fieldset className="group-question">
          <legend>
            {question === "delete"
              ? said.deleteAbout(nameOf(row))
              : question === "remove"
                ? said.removeAsk(userOf(person) ?? "")
                : said.handOverAsk(userOf(person) ?? "")}
          </legend>
          {question === "delete" && (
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
              variant={question === "hand over" ? "default" : "destructive"}
              disabled={question === "delete" && !isSure}
              aria-disabled={isBusy}
              onClick={() => void confirm()}
            >
              {question === "delete" ? said.deleteConfirm : said.confirm}
            </Button>
          </div>
        </fieldset>
      )}
      <Told told={told} unreached={unreached} place={line} />
    </div>
  );
}
