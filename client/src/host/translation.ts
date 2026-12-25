import type { Failure } from "../api/call.ts";
import type { Calls, TranslationRule } from "../api/generated.ts";
import type { Refused } from "./owner.ts";

export type Translation = "lookup" | "convert" | "export";

export type Trouble =
  | { readonly why: "busy"; readonly seconds: number }
  | { readonly why: "refused"; readonly rule: TranslationRule }
  | {
      readonly why:
        | "identifier"
        | "unreadable"
        | "too large"
        | "missing"
        | "slow"
        | "denied"
        | "no library"
        | "offline"
        | "not reached"
        | "signed out"
        | "too old"
        | "failed"
        | Refused;
    };

export type Translated<R extends Translation = Translation> =
  | { readonly answer: Calls[R]["answer"] }
  | { readonly answer: null; readonly trouble: Trouble };

export function troubleOf(failure: Failure): Trouble {
  if (failure.kind !== "refused") {
    return { why: "not reached" };
  }
  const { status, problem, retryAfter } = failure;
  if (problem?.code === "translation_refused") {
    return { why: "refused", rule: problem.rule };
  }
  if (problem?.code === "translation_missing") {
    return { why: "missing" };
  }
  if (problem?.code === "translation_busy" || (status === 503 && retryAfter !== null)) {
    return { why: "busy", seconds: retryAfter ?? 1 };
  }
  if (problem?.code === "identifier") {
    return { why: "identifier" };
  }
  if (problem?.code === "file_unreadable") {
    return { why: "unreadable" };
  }
  switch (status) {
    case 401:
      return { why: "signed out" };
    case 403:
      return { why: "denied" };
    case 404:
      return { why: "no library" };
    case 413:
      return { why: "too large" };
    case 426:
      return { why: "too old" };
    case 504:
      return { why: "slow" };
    default:
      return { why: "failed" };
  }
}
