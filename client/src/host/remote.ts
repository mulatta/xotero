import type { Result } from "../api/call.ts";
import type { CreatedGroup } from "../api/generated.ts";
import { endCreation, holdCreation } from "../core/copy.ts";
import type { Tx } from "../core/db.ts";
import type { Asks, Found, GroupAsk, GroupDone, Store } from "./owner.ts";
import { ANSWER } from "./send.ts";
import type { Sessions } from "./session.ts";
import type { Sync } from "./sync.ts";
import { type Translated, troubleOf } from "./translation.ts";

const groupRefusals: Partial<Record<number, Extract<GroupDone, { done: false }>["why"]>> = {
  400: "invalid",
  401: "signed out",
  403: "denied",
  404: "unknown",
  409: "conflict",
  412: "changed",
  413: "invalid",
  426: "too old",
  428: "invalid",
  507: "too large",
};

interface Around {
  readonly stop: AbortSignal;
  readonly sessions: Sessions;
  readonly sync: Sync;
  complain(failure: unknown): void;
  isOnline(): boolean;
}

export function openRemote(
  { db, isDone, tell }: Store,
  { stop, sessions, sync, complain, isOnline }: Around,
) {
  const { live, signed } = sessions;

  const searched = async ({ library, words }: Asks["search"]): Promise<Found | undefined> => {
    if (live() === null) {
      return { attachments: null, why: "signed out" };
    }
    const result = await signed("search", { params: { library }, query: { q: words } });
    if (isDone()) {
      return undefined;
    }
    if (result.ok) {
      return result.answer;
    }
    const status = result.failure.kind === "refused" ? result.failure.status : 0;
    const why =
      status === 401
        ? "signed out"
        : status === 426
          ? "too old"
          : status >= 500
            ? "slow"
            : status === 0
              ? "not reached"
              : "denied";
    return { attachments: null, why };
  };
  const translated = async ({
    route,
    request,
  }: Asks["translate"]): Promise<Translated | undefined> => {
    if (live() === null) {
      return { answer: null, trouble: { why: "signed out" } };
    }
    if (!isOnline()) {
      return { answer: null, trouble: { why: "offline" } };
    }
    const result = await signed(route, request, () =>
      AbortSignal.any([stop, AbortSignal.timeout(ANSWER)]),
    );
    if (isDone()) {
      return undefined;
    }
    if (result.ok) {
      return { answer: result.answer };
    }
    return { answer: null, trouble: troubleOf(result.failure) };
  };
  const sendGroup = (ask: GroupAsk): Promise<Result<CreatedGroup | null>> => {
    if (ask.do === "create") {
      return signed("createGroup", { body: { groupID: ask.group, name: ask.name } });
    }
    const { group: id, version } = ask;
    switch (ask.do) {
      case "change":
        return signed("changeGroup", { params: { id }, version, body: ask.change });
      case "member": {
        const params = { id, userId: ask.user };
        return signed("setMember", { params, version, body: { role: ask.role } });
      }
      case "remove":
      case "leave":
        return signed("removeMember", { params: { id, userId: ask.user }, version });
      case "hand over":
        return signed("handOver", {
          params: { id },
          version,
          body: { ownerUserID: ask.user },
        });
      case "delete":
        return signed("deleteGroup", { params: { id }, version });
    }
  };
  const note = (work: (tx: Tx) => void) => {
    try {
      tell(db.change(work).notice);
    } catch (failure) {
      complain(failure);
    }
  };
  const grouped = async (ask: GroupAsk): Promise<GroupDone | undefined> => {
    if (live() === null) {
      return { done: false, why: "signed out" };
    }
    if (ask.do === "create") {
      const { group, name } = ask;
      note((tx) => holdCreation(tx, { group, name }));
    }
    const result = await sendGroup(ask);
    if (isDone()) {
      return undefined;
    }
    sync.askLibraries();
    sync.wake();
    const failure = result.ok ? null : result.failure;
    const isUsed = failure?.kind === "refused" && failure.status === 409;
    if (ask.do === "create" && (result.ok || isUsed)) {
      note((tx) => endCreation(tx, ask.group));
    }
    if (ask.do === "create" && isUsed) {
      return { done: false, why: "made before" };
    }
    if (failure !== null && failure.kind !== "refused") {
      return { done: false, why: "not reached" };
    }
    const why = failure && (groupRefusals[failure.status] ?? "failed");
    if (why === "changed" || (why === null && ask.do !== "delete" && ask.do !== "leave")) {
      await sync.newGroups();
    }
    return why === null
      ? { done: true, made: (result.ok && result.answer?.libraryID) || null }
      : { done: false, why };
  };

  const members = async ({ group: id }: Asks["members"]) => {
    if (live() === null) {
      return null;
    }
    const result = await signed("members", { params: { id } });
    if (isDone()) {
      return undefined;
    }
    return result.ok ? result.answer : null;
  };

  return { searched, translated, grouped, members };
}
