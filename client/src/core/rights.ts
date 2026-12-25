import type { GroupId, LibraryId, LibraryKind, UserId } from "../api/generated.ts";

export type Role = "owner" | "admin" | "member";

export interface Rules {
  readonly libraryEditing: "members" | "admins";
  readonly fileEditing: "members" | "admins" | "none";
}

export type RulesOfFlags = Readonly<Record<LibraryId, Rules>>;

export interface Team extends Rules {
  readonly group: GroupId;
  readonly library: LibraryId;
  readonly owner: UserId;
  readonly version: number;
  readonly name: string;
  readonly description: string;
  readonly rulesOfFlags: Rules | null;
}

export interface Rights {
  readonly read: boolean;
  readonly readFiles: boolean;
  readonly records: boolean;
  readonly files: boolean;
  readonly settings: boolean;
  readonly members: boolean;
  readonly remove: boolean;
  readonly role: Role | null;
}

export interface Listed {
  readonly kind: LibraryKind;
  readonly state: "open" | "hidden" | "lost" | "halted";
  readonly write: boolean;
  readonly files: boolean;
  readonly writeFiles: boolean;
}

const nothing: Rights = {
  read: false,
  readFiles: false,
  records: false,
  files: false,
  settings: false,
  members: false,
  remove: false,
  role: null,
};

function fits(role: "admin" | "member", { write, writeFiles }: Listed, rules: Rules): boolean {
  const isManager = role === "admin";
  const records = isManager || rules.libraryEditing === "members";
  const files =
    records && (rules.fileEditing === "members" || (isManager && rules.fileEditing === "admins"));
  return write === records && writeFiles === files;
}

function roleUnder(rules: Rules, library: Listed): "admin" | "member" | null {
  const isAdmin = fits("admin", library, rules);
  if (isAdmin === fits("member", library, rules)) {
    return null;
  }
  return isAdmin ? "admin" : "member";
}

function roleOf(library: Listed, account: UserId | null, team: Team | null): Role | null {
  if (library.kind !== "group" || team === null || account === null) {
    return null;
  }
  if (team.owner === account) {
    return "owner";
  }
  const role = team.rulesOfFlags && roleUnder(team.rulesOfFlags, library);
  return role === roleUnder(team, library) ? role : null;
}

export function rightsOf(library: Listed, account: UserId | null, team: Team | null): Rights {
  if (library.state !== "open" && library.state !== "halted") {
    return nothing;
  }
  const role = roleOf(library, account, team);
  return {
    read: true,
    readFiles: library.files,
    records: library.write,
    files: library.write && library.writeFiles,
    settings: role === "owner" || role === "admin",
    members: role === "owner",
    remove: role === "owner",
    role,
  };
}
