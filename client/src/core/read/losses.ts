import type { LibraryId } from "../../api/generated.ts";
import { localLibrary } from "../ids.ts";
import type { Query } from "../question.ts";
import { type Losses, losses } from "../session.ts";

interface LossesQuestion {
  readonly ask: "losses";
  readonly library: LibraryId;
}

export const query: Query<LossesQuestion, Losses> = {
  answer: (look, question) => {
    const library = localLibrary(look, question.library);
    return library === undefined ? { edits: [], files: [] } : losses(look, [], library);
  },
  concerns: ({ library }, { changes, state }) => state || changes.has(library),
};
