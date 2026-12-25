import { expect, test, vi } from "vitest";
import { commandId } from "../../test/rows.ts";
import type { Base } from "../core/command.ts";
import type { Stored } from "../ui/typing.ts";
import { Chain } from "./chain.ts";

const base = (n: number) => ({ version: commandId(n) }) as Base;
const unset = { version: null } as Base;

function sender() {
  const answers: ((stored: Stored) => void)[] = [];
  const send = vi.fn(
    (_value: boolean, _base: Base) => new Promise<Stored>((done) => answers.push(done)),
  );
  return { send, answers };
}

test("the same value is stored once until the screen shows it", async () => {
  const chain = new Chain<string, boolean>();
  const { send, answers } = sender();
  const first = chain.set("ice", true, unset, send);
  const second = chain.set("ice", true, unset, send);
  answers[0]?.({ base: base(1) });
  expect(await second).toEqual(await first);
  await chain.set("ice", true, unset, send);
  expect(send).toHaveBeenCalledTimes(1);
});

test("another value goes out on the version that the one before got", async () => {
  const chain = new Chain<string, boolean>();
  const { send, answers } = sender();
  void chain.set("ice", true, unset, send);
  void chain.set("ice", false, unset, send);
  void chain.set("snow", true, unset, send);
  expect(send.mock.calls).toEqual([
    [true, unset],
    [true, unset],
  ]);
  answers[0]?.({ base: base(1) });
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
  expect(send).toHaveBeenLastCalledWith(false, base(1));
});

test("a value that was not stored can be sent again", async () => {
  const chain = new Chain<string, boolean>();
  const { send, answers } = sender();
  const first = chain.set("ice", true, unset, send);
  answers[0]?.({ why: "full" });
  expect(await first).toEqual({ why: "full" });
  void chain.set("ice", true, unset, send);
  expect(send).toHaveBeenLastCalledWith(true, unset);
  expect(send).toHaveBeenCalledTimes(2);
});

test("a value can be sent again after the screen showed another version", async () => {
  const chain = new Chain<string, boolean>();
  const { send, answers } = sender();
  const first = chain.set("ice", true, unset, send);
  answers[0]?.({ base: base(1) });
  await first;
  chain.see(() => unset);
  void chain.set("ice", true, unset, send);
  expect(send).toHaveBeenCalledTimes(1);
  chain.see(() => base(1));
  void chain.set("ice", true, unset, send);
  expect(send).toHaveBeenCalledTimes(2);
});
