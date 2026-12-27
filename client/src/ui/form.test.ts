import { expect, test, vi } from "vitest";
import { Form } from "./form.ts";
import { heldTexts, saveTexts, textsOf } from "./typing.ts";

const opened = <V>(first: V, isTyped?: (value: V) => boolean) => {
  const client = {};
  const texts = textsOf(client, "a dialog");
  const form = texts.of("a field", () => new Form(first, isTyped));
  return { client, texts, form };
};

test("a text that only its button saves is counted until the user discards it", async () => {
  const { client, texts, form } = opened("");
  expect(texts.isOpen).toBe(false);
  form.change("Coasts");
  await saveTexts(client);
  expect(heldTexts(client).open).toBe(1);
  expect(form.value).toBe("Coasts");
  texts.cancel();
  expect(heldTexts(client).open).toBe(0);
  expect(form.value).toBe("");
});

test("a name that is the same as before is not typed", () => {
  const { texts, form } = opened("Coasts");
  form.change("Coast");
  expect(texts.isOpen).toBe(true);
  form.change("Coasts");
  expect(texts.isOpen).toBe(false);
});

test("two fields of one dialog are one text", () => {
  const { client, form } = opened({ url: "", words: "" }, ({ url, words }) => url + words !== "");
  const changed = vi.fn();
  form.subscribe(changed);
  form.change({ url: "https://", words: "" });
  form.change({ url: "https://", words: "A page" });
  expect(changed).toHaveBeenCalledTimes(2);
  expect(heldTexts(client).open).toBe(1);
});
