import { type Fields, type ItemType, itemTypes } from "../api/generated.ts";

export type TextField = Exclude<keyof Fields["item"], "type" | "creators">;

const ordered = [
  "title",
  "publication",
  "institution",
  "publisher",
  "place",
  "edition",
  "series",
  "volume",
  "issue",
  "number",
  "pages",
  "date",
  "abstract",
  "DOI",
  "ISBN",
  "ISSN",
  "PMID",
  "url",
  "accessed",
  "language",
  "shortTitle",
  "citationKey",
  "archive",
  "callNumber",
  "rights",
  "extra",
] as const satisfies readonly TextField[];

const everywhere: readonly TextField[] = [
  "DOI",
  "abstract",
  "accessed",
  "citationKey",
  "date",
  "extra",
  "place",
  "rights",
  "shortTitle",
  "title",
  "url",
];
const shelf = ["archive", "callNumber"] as const;

const more: { readonly [T in ItemType]: readonly TextField[] } = {
  article: [
    ...(["ISSN", "PMID", "issue", "language", "pages", "publication"] as const),
    ...(["publisher", "series", "volume"] as const),
    ...shelf,
  ],
  book: ["ISBN", "ISSN", "edition", "language", "publisher", "series", "volume", ...shelf],
  chapter: [
    ...(["ISBN", "ISSN", "edition", "language", "pages", "publication"] as const),
    ...(["publisher", "series", "volume"] as const),
    ...shelf,
  ],
  conference: [
    ...(["ISBN", "ISSN", "issue", "language", "pages", "publication"] as const),
    ...(["publisher", "series", "volume"] as const),
    ...shelf,
  ],
  dataset: ["language", "number", "publisher", ...shelf],
  document: ["language", "publisher", ...shelf],
  manuscript: ["institution", "language", "number", ...shelf],
  patent: ["language", "number", "pages"],
  preprint: ["language", "number", "publisher", "series", ...shelf],
  presentation: ["language", "publication", "series"],
  report: ["ISBN", "ISSN", "institution", "language", "number", "pages", ...shelf],
  software: ["ISBN", "publisher", ...shelf],
  thesis: ["ISBN", "ISSN", "institution", "language", "series", ...shelf],
  webpage: ["language", "publication", "publisher"],
};

export const fieldsOf = Object.fromEntries(
  itemTypes.map((type) => {
    const shown = new Set([...everywhere, ...more[type]]);
    return [type, ordered.filter((field) => shown.has(field))];
  }),
) as unknown as { readonly [T in ItemType]: readonly TextField[] };

export function hiddenBy(
  from: ItemType,
  to: ItemType,
  valueOf: (field: TextField) => string | null,
): TextField[] {
  return fieldsOf[from].filter((field) => valueOf(field) && !fieldsOf[to].includes(field));
}
