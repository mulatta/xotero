import type { LibraryRow } from "../core/read/libraries.ts";
import { texts } from "./texts.ts";

export function whyNot({ rights, team }: Pick<LibraryRow, "rights" | "team">): string | null {
  const said = texts.rights;
  if (!rights.records) {
    return team?.libraryEditing === "admins" ? said.recordsAdmins : said.records;
  }
  if (!rights.files) {
    return team?.fileEditing === "none"
      ? said.filesOff
      : team?.fileEditing === "admins"
        ? said.filesAdmins
        : said.files;
  }
  return null;
}
