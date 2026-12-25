import type {
  FileEditing,
  GroupId,
  LibraryEditing,
  LibraryId,
  LibraryKind,
  Role,
} from "../api/generated.ts";

export interface Rules {
  readonly libraryEditing: LibraryEditing;
  readonly fileEditing: FileEditing;
}

export interface Team extends Rules {
  readonly group: GroupId;
  readonly library: LibraryId;
  readonly version: number;
  readonly name: string;
  readonly description: string;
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
  readonly role: Role | null;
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

export function rightsOf(library: Listed): Rights {
  if (library.state !== "open" && library.state !== "halted") {
    return nothing;
  }
  const role = library.kind === "group" ? library.role : null;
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
