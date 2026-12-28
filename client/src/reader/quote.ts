import { texts } from "./texts.ts";

export interface Quotation {
  readonly text: string;
  readonly comment: string;
  readonly page: string;
}

const inText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const paragraph = (text: string) => `<p>${text.split("\n").map(inText).join("<br>")}</p>`;

export function htmlOfQuote({ text, comment, page }: Quotation): string {
  return [
    text === "" ? "" : `<blockquote>${paragraph(text)}</blockquote>`,
    page === "" ? "" : paragraph(texts.page(page)),
    comment === "" ? "" : paragraph(comment),
  ]
    .join("")
    .toWellFormed();
}
