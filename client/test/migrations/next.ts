import { steps } from "../../src/core/schema.ts";

const sql = steps.join("");
const all = (part: RegExp) => [...sql.matchAll(part)].map(([found]) => found).join("\n");

const version = "  version blob check(length(version) = 16),\n";
const edit = all(/^create table edit\([^]*?\n\) strict;$/gm)
  .replace("'behind')", "'behind', 'locked')")
  .replace(version, `${version}  device text,\n`);
const aroundEdit = all(
  /^create (unique index|index|trigger) \w+[^;]*? on edit\b[^]*?;$(\n {2}begin.*)?/gm,
);
const loaded = sql.slice(sql.indexOf("create table copy("));

export const nextEdits = `
create temp table kept as select * from edit;
drop table edit;
${edit}
insert into edit select *, null from temp.kept;
drop table temp.kept;
${aroundEdit}
`;

export const next = `${nextEdits}
update library set shown = null;
${[...loaded.matchAll(/^create (?:virtual )?table (\w+)/gm)].map(([, name]) => `drop table ${name};`).join("\n")}
${loaded}`;
