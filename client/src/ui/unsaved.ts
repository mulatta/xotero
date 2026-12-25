import type { Saved } from "../host/tab.ts";
import { shared } from "./texts.ts";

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
