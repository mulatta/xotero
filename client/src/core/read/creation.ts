import { type Creation, creation } from "../copy.ts";
import { type Query, whenStateChanges } from "../question.ts";

export const query: Query<{ readonly ask: "creation" }, Creation | null> = {
  answer: creation,
  concerns: whenStateChanges,
};
