import type { LibraryId } from "../../api/generated.ts";
import { type Query, shownCopy, whenLibraryChanges } from "../question.ts";
import { type CollectionRow, collections } from "../scope.ts";

interface CollectionsQuestion {
  readonly ask: "collections";
  readonly library: LibraryId;
}

export const query: Query<CollectionsQuestion, readonly CollectionRow[]> = {
  answer: (look, question) => {
    const at = shownCopy(look, question.library);
    return at === undefined ? [] : collections(look, at);
  },
  concerns: whenLibraryChanges,
};
