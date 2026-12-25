import type { StoredFile } from "../api/generated.ts";
import type { RecordAnswer } from "../core/read/record.ts";

export function fileOf(answer: RecordAnswer | null | undefined): StoredFile | null {
  const attached = answer?.file.text === "here" ? answer.file.value : null;
  return answer?.device.waiting ?? attached;
}
