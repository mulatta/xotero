import type { UserId } from "../../api/generated.ts";
import type { Look } from "../db.ts";
import { uuid } from "../ids.ts";
import { type Id, type Query, whenStateChanges } from "../question.ts";

function account(look: Look): UserId | null {
  const row = look.one<{ value: Id }>("select value from meta where key = 'account'");
  return row === undefined ? null : uuid(row.value);
}

export const query: Query<{ readonly ask: "account" }, UserId | null> = {
  answer: account,
  concerns: whenStateChanges,
};
