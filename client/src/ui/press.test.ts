import { expect, test } from "vitest";
import { live } from "../../test/situations.ts";
import { afterPress, calm, calmed, watchPresses } from "./press.ts";

class Part extends EventTarget {
  readonly name: string;
  constructor(name: string) {
    super();
    this.name = name;
  }
  closest(selector: string): Part | null {
    return selector.split(", ").includes(this.name) ? this : null;
  }
}

const turn = () => new Promise((done) => setTimeout(done));

function page() {
  const done: string[] = [];
  const parts = { button: new Part("button"), select: new Part("select") };
  for (const part of Object.values(parts)) {
    watchPresses(part);
  }
  const press = (part: Part, type: string, button = 0) =>
    part.dispatchEvent(Object.assign(new Event(type), { button }));
  const change = (name: string) => {
    const run = () => {
      done.push(name);
    };
    return () => afterPress(run);
  };
  return { ...parts, done, press, change };
}

test("a change of the page waits until the press on a button is over", async () => {
  const { button, done, press, change } = page();
  change("before")();
  press(button, "pointerdown");
  const [row, notice] = [change("row"), change("notice")];
  row();
  notice();
  row();
  await turn();
  expect(done).toEqual(["before"]);
  press(button, "pointerup");
  done.push("click");
  await turn();
  expect(done).toEqual(["before", "click", "row", "notice"]);
  change("after")();
  expect(done.at(-1)).toBe("after");
});

test.each(["pointercancel", "blur"])("a press that ends with %s holds nothing", async (type) => {
  const { button, done, press, change } = page();
  press(button, "pointerdown");
  change("row")();
  press(button, type);
  await turn();
  expect(done).toEqual(["row"]);
});

test("the end of one press does not end the next", async () => {
  const { button, done, press, change } = page();
  press(button, "pointerdown");
  change("row")();
  press(button, "pointerup");
  press(button, "pointerdown");
  await turn();
  expect(done).toEqual([]);
  press(button, "pointerup");
  await turn();
  expect(done).toEqual(["row"]);
});

test("a press that opens a menu of the browser holds nothing", () => {
  const { button, select, done, press, change } = page();
  press(select, "pointerdown");
  change("type")();
  press(button, "pointerdown", 2);
  change("row")();
  expect(done).toEqual(["type", "row"]);
});

test("a value stays as it was shown until the press is over", async () => {
  const { button, press } = page();
  const answer = live("before");
  const { get, subscribe } = calm(answer);
  expect(get()).toBe("before");
  const seen: (string | undefined)[] = [];
  const stop = subscribe(() => seen.push(get()));
  await turn();
  press(button, "pointerdown");
  answer.set("after");
  expect([get(), calm(answer).get()]).toEqual(["before", "after"]);
  expect(seen).toEqual(["before"]);
  press(button, "pointerup");
  await turn();
  expect(seen).toEqual(["before", "after"]);
  stop();
  answer.set("late");
  expect(seen).toHaveLength(2);
});

test("an answer of the client waits until the press on a button is over", async () => {
  const { button, done, press } = page();
  const client = calmed({
    edit: async (name: string) => name,
    link: (name: string) => Promise.reject(new Error(name)),
    ended: () => null,
  });
  const hear = (name: string) => done.push(name);
  press(button, "pointerdown");
  void client.edit("saved").then(hear);
  client.link("fault").catch(({ message }) => hear(message));
  expect(client.ended()).toBeNull();
  await turn();
  expect(done).toEqual([]);
  press(button, "pointerup");
  done.push("click");
  await turn();
  await turn();
  expect(done.toSorted()).toEqual(["click", "fault", "saved"]);
  expect(done[0]).toBe("click");
  expect(await client.edit("later")).toBe("later");
});
