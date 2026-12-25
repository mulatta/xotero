import type { Saved } from "../host/tab.ts";
import { shared } from "./texts.ts";
import type { Stored } from "./typing.ts";

type Fates = Extract<Saved, { saved: true }>["fates"];

export function whyNot(answer: Saved): string | null {
  const { unsaved } = shared;
  if (answer.saved) {
    return null;
  }
  switch (answer.why) {
    case "broken":
      return answer.rule === "limit" || answer.rule === "field"
        ? unsaved[answer.rule]
        : unsaved.value;
    case "disk full":
      return unsaved["disk full"];
    default:
      return unsaved.over;
  }
}

export async function heard(
  saving: Promise<Saved>,
  say: (answer: Saved) => string | null = whyNot,
): Promise<{ readonly why: string | null; readonly fates: Fates }> {
  let answer: Saved;
  try {
    answer = await saving;
  } catch (failure) {
    console.error(failure);
    return { why: shared.unsaved.failed, fates: [] };
  }
  return { why: say(answer), fates: answer.saved ? answer.fates : [] };
}

export async function stored(...saving: Parameters<typeof heard>): Promise<Stored> {
  const { why, fates } = await heard(...saving);
  if (why !== null) {
    return { why };
  }
  const last = fates.slice(-1);
  const [fate] = last;
  return fate?.fate === "saved" ? { base: fate.base } : { away: last.map(({ id }) => id) };
}
