import { describe, expect, test } from "vitest";
import { clean } from "../note/tree.ts";
import { htmlOfQuote } from "./quote.ts";

describe("a quotation for a note", () => {
  test("is the text in a quote and its page below it", () => {
    expect(htmlOfQuote({ text: "Rivers run", comment: "", page: "iv" })).toBe(
      "<blockquote><p>Rivers run</p></blockquote><p>Page iv</p>",
    );
  });

  test("has the comment below the page", () => {
    expect(htmlOfQuote({ text: "Rivers run", comment: "Why?", page: "3" })).toBe(
      "<blockquote><p>Rivers run</p></blockquote><p>Page 3</p><p>Why?</p>",
    );
  });

  test("of a note on the page is its comment and the page", () => {
    expect(htmlOfQuote({ text: "", comment: "Look here", page: "3" })).toBe(
      "<p>Page 3</p><p>Look here</p>",
    );
  });

  test("leaves out a page that the annotation does not name", () => {
    expect(htmlOfQuote({ text: "Rivers", comment: "", page: "" })).toBe(
      "<blockquote><p>Rivers</p></blockquote>",
    );
  });

  test("keeps the lines of a comment", () => {
    expect(htmlOfQuote({ text: "", comment: "one\ntwo", page: "1" })).toBe(
      "<p>Page 1</p><p>one<br>two</p>",
    );
  });

  test("is text and never markup, whatever the file or the comment holds", () => {
    const html = htmlOfQuote({ text: "a <b>&</b>", comment: "<script>x</script>", page: "<i>" });
    expect(clean(html).nodes).toEqual([
      {
        tag: "blockquote",
        attrs: {},
        children: [{ tag: "p", attrs: {}, children: ["a <b>&</b>"] }],
      },
      { tag: "p", attrs: {}, children: ["Page <i>"] },
      { tag: "p", attrs: {}, children: ["<script>x</script>"] },
    ]);
  });
});
