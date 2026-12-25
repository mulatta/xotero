import type { Calls } from "../api/generated.ts";
import type { StateAnswer } from "../core/read.ts";
import { texts } from "../frame/texts.ts";
import type { Client, Translated, Translation, Trouble } from "../host/tab.ts";

export async function translate<R extends Translation>(
  client: Client,
  route: R,
  request: Calls[R]["request"],
): Promise<Translated<R>> {
  try {
    return await client.translate(route, request);
  } catch (failure) {
    console.error(failure);
    return { answer: null, trouble: { why: "failed" } };
  }
}

export function blockedBy(state: StateAnswer | undefined): Trouble | null {
  if (state?.tooOld) {
    return { why: "too old" };
  }
  if (state !== undefined && state.session !== "live") {
    return { why: "signed out" };
  }
  return state?.online === false ? { why: "offline" } : null;
}

export const stopsAll = ({ why }: Trouble): boolean =>
  why !== "identifier" && why !== "refused" && why !== "slow" && why !== "too large";

export function wordsOf(trouble: Trouble, route: Translation): string {
  const said = texts.trouble;
  switch (trouble.why) {
    case "busy":
      return said.busy(trouble.seconds);
    case "refused":
      return said.refused[route](trouble.rule);
    case "signed out":
      return route === "lookup" ? said.signedOutTyped : said.signedOut;
    case "another copy":
    case "another build":
    case "signing out":
    case "deleted by order":
      return said.over;
    default:
      return said[trouble.why];
  }
}
