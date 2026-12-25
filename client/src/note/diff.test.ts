import { describe, expect, test } from "vitest";
import { cpuMillis } from "../../test/cpu.ts";
import { compared, MOST } from "./diff.ts";
import { clean, htmlOf } from "./tree.ts";

const A = "01a28dc0-1f4b-7d63-9a27-3e5c8b1f6d04";
const B = "01a28dc0-1f4b-7d63-9a27-3e5c8b1f6d05";

function sides(mine: string, theirs: string) {
  const made = compared(clean(mine).nodes, clean(theirs).nodes);
  return { mine: htmlOf(made.mine), theirs: htmlOf(made.theirs), state: made.state };
}

describe("two texts beside each other", () => {
  test("that are equal have no mark", () => {
    const text = "<p>one <b>two</b> three</p>";
    expect(sides(text, text)).toEqual({ mine: text, theirs: text, state: "equal" });
  });

  test("mark the words that only one has", () => {
    expect(sides("<p>one two three four</p>", "<p>one 2 three</p>")).toEqual({
      mine: '<p>one <mark differs="">two</mark> three <mark differs="">four</mark></p>',
      theirs: '<p>one <mark differs="">2</mark> three</p>',
      state: "marked",
    });
  });

  test("say whether the first has something that the second lacks", () => {
    const hasMore = (mine: string, theirs: string) =>
      compared(clean(mine).nodes, clean(theirs).nodes).hasMore;
    expect(hasMore("<p>one two</p>", "<p>one two</p>")).toBe(false);
    expect(hasMore("<p>one two</p>", "<p>one and two and three</p>")).toBe(false);
    expect(hasMore("<p>one two</p>", "<p>one</p>")).toBe(true);
    expect(hasMore("<p>one two</p>", "<p>two one</p>")).toBe(true);
    const long = Array.from({ length: MOST + 1 }, (_, n) => `w${n}`).join(" ");
    expect(hasMore("<p>one</p>", `<p>${long}</p>`)).toBe(true);
  });

  test("mark neighbours as one run", () => {
    expect(sides("<p>a b c d</p>", "<p>a d</p>").mine).toBe(
      '<p>a <mark differs="">b c</mark> d</p>',
    );
  });

  test("mark a word whose form changed", () => {
    expect(sides("<p>one <b>two</b></p>", "<p>one two</p>")).toEqual({
      mine: '<p>one <b><mark differs="">two</mark></b></p>',
      theirs: '<p>one <mark differs="">two</mark></p>',
      state: "marked",
    });
  });

  test("mark a word whose link changed", () => {
    const made = sides(
      '<p><a href="https://example.org/1">go</a></p>',
      '<p><a href="https://example.org/2">go</a></p>',
    );
    expect(made.mine).toBe('<p><a href="https://example.org/1"><mark differs="">go</mark></a></p>');
  });

  test("mark a paragraph that only one has", () => {
    expect(sides("<p>one</p><p>two words</p>", "<p>one</p>")).toEqual({
      mine: '<p>one</p><p differs=""><mark differs="">two words</mark></p>',
      theirs: "<p>one</p>",
      state: "marked",
    });
  });

  test("mark an image that only one has", () => {
    const made = sides(
      `<p><img data-attachment="${A}"></p>`,
      `<p><img data-attachment="${B}"></p>`,
    );
    expect(made.mine).toBe(`<p><img data-attachment="${A}" differs=""></p>`);
    expect(made.theirs).toBe(`<p><img data-attachment="${B}" differs=""></p>`);
  });

  test("say so when only the blocks differ", () => {
    expect(sides("<p>one</p><p>two</p>", "<p>one two</p>")).toEqual({
      mine: '<p>one</p><p differs="">two</p>',
      theirs: "<p>one two</p>",
      state: "marked",
    });
    expect(sides("<h1>one</h1>", "<p>one</p>")).toEqual({
      mine: '<h1 differs=""><mark differs="">one</mark></h1>',
      theirs: '<p differs=""><mark differs="">one</mark></p>',
      state: "marked",
    });
    expect(sides("<p>one<br>two</p>", "<p>one two</p>").state).toBe("marked");
  });

  test("have no marks when they differ in more words than the limit", () => {
    const mine = `<p>${Array.from({ length: MOST + 10 }, (_, at) => `m${at}`).join(" ")}</p>`;
    const theirs = `<p>${Array.from({ length: MOST + 10 }, (_, at) => `t${at}`).join(" ")}</p>`;
    expect(sides(mine, theirs)).toEqual({ mine, theirs, state: "unmarked" });
  });

  test("of the longest note are compared in a short time when few words differ", () => {
    const words = Array.from({ length: 300_000 }, (_, at) => `w${at % 977}`);
    const mine = `<p>${words.join(" ")}</p>`;
    const theirs = `<p>${words.with(150_000, "changed").join(" ")}</p>`;
    const millis = cpuMillis(() => expect(sides(mine, theirs).state).toBe("marked"));
    expect(millis).toBeLessThan(5_000);
  });
});
