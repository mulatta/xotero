import { expect, test } from "vitest";
import { Early } from "../note/early.tsx";
import { clean } from "../note/tree.ts";
import { heldTexts, saveTexts, Texts, textsOf } from "../ui/typing.ts";
import { partsOf } from "./note-text.tsx";

test("what an edit removes is named in words, each kind once", () => {
  const { removed } = clean(
    '<p class="a" id="b">c<!--d--><?e?></p><x-y>f</x-y><x-y>g</x-y><constructor>h</constructor><p>if i<j',
  );
  expect(partsOf(removed)).toBe(
    "the attribute class, the attribute id, comments (2), the element x-y (2), the element constructor, the text after a tag that does not end",
  );
  expect(partsOf(new Map(), new Map())).toBeNull();
});

test("a text that is typed before the editor is here counts as a text that is not saved", async () => {
  const client = {};
  const early = textsOf(client, "home").of("note early", () => new Early());
  const counted = async () => {
    await saveTexts(client);
    return heldTexts(client);
  };
  expect(await counted()).toEqual({ open: 0, mark: 0 });
  early.put({ text: "typed early" });
  expect(await counted()).toEqual({ open: 1, mark: 1 });
  early.put({ text: "typed early, and more" });
  expect(await counted()).toEqual({ open: 1, mark: 2 });
  expect(early.take().text).toBe("typed early, and more");
  expect((await counted()).open).toBe(0);
});

test("a text that is typed before the editor is here counts until its write has ended", async () => {
  const client = {};
  const early = textsOf(client, "home").of("note early", () => new Early());
  const send = () => {
    const { promise, resolve } = Promise.withResolvers<string | null>();
    const sent: string[] = [];
    const sending = early.send((text) => {
      sent.push(text);
      return promise;
    });
    const end = async (why: string | null) => {
      resolve(why);
      await sending;
    };
    return { sent, end };
  };
  early.put({ text: "first" });
  const accepted = heldTexts(client);
  const first = send();
  expect(first.sent).toEqual(["first"]);
  expect(early.text).toBe("");
  expect(heldTexts(client)).toEqual(accepted);

  early.put({ text: "second" });
  const second = send();
  await second.end(null);
  expect(heldTexts(client).open).toBe(1);
  early.put({ text: ", third" });
  await first.end("It is too long.");
  expect(early.text).toBe("first, third");
  const third = send();
  await third.end(null);
  expect(heldTexts(client).open).toBe(0);
});

test("a paragraph that was not saved keeps its reason until the editor takes it or it is saved", async () => {
  const texts = new Texts();
  const early = texts.of("note early", () => new Early());
  const why = () => [...texts.refused().values()].map((refused) => refused.why);
  early.put({ text: "Too long" });
  await early.send(async () => "It is too long.");
  expect(why()).toEqual(["It is too long."]);
  early.put({ text: "Too long, and more" });
  expect(why()).toEqual(["It is too long."]);
  await early.send(async () => null);
  expect(why()).toEqual([]);
  early.put({ text: "Too long" });
  await early.send(async () => "It is too long.");
  early.take();
  expect(why()).toEqual([]);
  early.put({ text: "Too long" });
  await early.send(async () => "It is too long.");
  early.put({ text: "" });
  early.put({ text: "A" });
  expect(why()).toEqual([]);
});
