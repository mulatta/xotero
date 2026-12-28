import type { Group, GroupId, LibraryId, LibraryKind, Role } from "../../api/generated.ts";
import type { Look } from "../db.ts";
import { bytes, type CopyId, keptJson, uuid } from "../ids.ts";
import { type Id, type Query } from "../question.ts";
import { type Rights, rightsOf, type Team } from "../rights.ts";
import type { Skew } from "../time.ts";

export interface LibraryRow {
  readonly library: LibraryId;
  readonly kind: LibraryKind;
  readonly group: GroupId | null;
  readonly state: "open" | "hidden" | "lost" | "halted";
  readonly team: Team | null;
  readonly rights: Rights;
  readonly skew: Skew;
  readonly shown: boolean;
  readonly whole: boolean;
  readonly current: boolean;
  readonly loading: { readonly cursor: number; readonly goal: number | null } | null;
}

function teams(look: Look): Team[] {
  const groups = keptJson<readonly Group[]>(look, "groups") ?? [];
  return groups.map((group) => ({
    group: group.groupID,
    library: group.libraryID,
    version: group.version,
    name: group.name,
    description: group.description,
    libraryEditing: group.libraryEditing,
    fileEditing: group.fileEditing,
  }));
}

interface RightsRow {
  readonly kind: LibraryKind;
  readonly state: LibraryRow["state"];
  readonly role: Role | null;
  readonly write: number;
  readonly files: number;
  readonly writeFiles: number;
}

const rightsColumns = `l.kind, l.state, l.role, l.can_write as write, l.can_read_files as files,
  l.can_write_files as writeFiles`;

const rightsOfRow = (row: RightsRow): Rights =>
  rightsOf({
    kind: row.kind,
    state: row.state,
    role: row.role,
    write: row.write === 1,
    files: row.files === 1,
    writeFiles: row.writeFiles === 1,
  });

export function rightsIn(look: Look, library: LibraryId): Rights | undefined {
  const row = look.one<RightsRow>(
    `select ${rightsColumns} from library l where l.uid = ?`,
    bytes(library),
  );
  return row && rightsOfRow(row);
}

function libraries(look: Look, isListed: boolean): LibraryRow[] {
  const known = teams(look);
  return look
    .all<
      RightsRow &
        Pick<LibraryRow, "skew"> & {
          uid: Id;
          team: Id | null;
          shown: CopyId | null;
          lacking: number;
          current: number;
          newest: CopyId | null;
          cursor: number;
          goal: number | null;
        }
    >(
      `select l.uid, l.team, l.skew, l.shown, ${rightsColumns}, c.id as newest, c.cursor, c.goal,
         c.id is l.shown and c.cursor >= l.head as current,
         exists(select 1 from cell t indexed by cell_missing
           where t.copy = l.shown and t.value is null and t.name = 'text') as lacking
       from library l left join copy c on c.id = (select max(id) from copy where library = l.id)
       order by l.id`,
    )
    .map((row) => {
      const library = uuid<LibraryId>(row.uid);
      const team = known.find((each) => each.library === library) ?? null;
      return {
        library,
        kind: row.kind,
        group: row.team && uuid<GroupId>(row.team),
        state: row.state,
        team,
        rights: rightsOfRow(row),
        skew: row.skew,
        shown: row.shown !== null,
        whole: row.shown !== null && row.lacking === 0,
        current: isListed && row.current === 1,
        loading:
          row.newest === row.shown || row.state === "lost"
            ? null
            : { cursor: row.cursor, goal: row.goal },
      };
    });
}

export const query: Query<{ readonly ask: "libraries" }, readonly LibraryRow[]> = {
  answer: (look, _question, _orders, { listed }) => libraries(look, listed !== null),
  concerns: (_, { changes, state }) => state || [...changes.values()].includes("all"),
};
