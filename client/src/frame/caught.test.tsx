import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Caught } from "./caught.tsx";

const shownAfter = (state: Caught["state"]) => {
  const page = new Caught({ children: <p>The library</p> });
  page.state = state;
  return renderToStaticMarkup(page.render());
};

test("a page that breaks says so and leads to a new start", () => {
  expect(shownAfter({ why: null })).toBe("<p>The library</p>");
  const broken = shownAfter(Caught.getDerivedStateFromError(new TypeError("x is not a function")));
  expect(broken).not.toContain("The library");
  expect(broken).toContain("This page stopped");
  expect(broken).toContain("TypeError: x is not a function");
  expect(broken).toMatch(/<button[^>]*>Reload<\/button>/);
});
