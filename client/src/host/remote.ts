import type { Result } from "../api/call.ts";
import type { CreatedGroup, GroupId } from "../api/generated.ts";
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
  428: "invalid",
  507: "too large",
};

interface Around {
  readonly stop: AbortSignal;
  readonly sessions: Sessions;
  readonly sync: Sync;
  isOnline(): boolean;
}

export function openRemote({ isDone }: Store, { stop, sessions, sync, isOnline }: Around) {
  const { live, signed, stopTooOld } = sessions;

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
    const trouble = troubleOf(result.failure);
    if (trouble.why === "too old") {
      stopTooOld();
    }
    return { answer: null, trouble };
  };
  const sendGroup = (ask: GroupAsk): Promise<Result<CreatedGroup | null>> => {
    if (ask.do === "create") {
      const groupID = crypto.randomUUID() as string as GroupId;
      return signed("createGroup", { body: { groupID, name: ask.name } });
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
  const grouped = async (ask: GroupAsk): Promise<GroupDone | undefined> => {
    if (live() === null) {
      return { done: false, why: "signed out" };
    }
    const result = await sendGroup(ask);
    if (isDone()) {
      return undefined;
    }
    sync.askLibraries();
    sync.wake();
    const failure = result.ok ? null : result.failure;
    if (failure !== null && failure.kind !== "refused") {
      return { done: false, why: "not reached" };
    }
    const why = failure && (groupRefusals[failure.status] ?? "failed");
    if (why === "changed" || (why === null && ask.do !== "delete")) {
      await sync.newGroups();
    }
    return why === null
      ? { done: true, made: (result.ok && result.answer?.libraryID) || null }
      : { done: false, why };
  };

  return { searched, translated, grouped };
}
