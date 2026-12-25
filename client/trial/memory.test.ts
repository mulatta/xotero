import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, test } from "vitest";
import { below, fromPs, megabytesBelow, megabytesOf } from "./memory.ts";

const listing = `
    1     0   4096
  700     1  10240
  701   700 204800
  702   701   1024
  900     1 409600
 7000   700    512
`;

test("a listing of ps gives each process with its parent and its kilobytes", () => {
  expect(fromPs(listing)).toHaveLength(6);
  expect(fromPs(listing)[2]).toEqual({ pid: 701, parent: 700, kilobytes: 204_800 });
  expect(fromPs("  PID  PPID    RSS\n")).toEqual([]);
});

test("the processes below one are its children and theirs, and no other", () => {
  expect(below(fromPs(listing), 700).sort((a, b) => a - b)).toEqual([701, 702, 7000]);
  expect(below(fromPs(listing), 702)).toEqual([]);
});

test("the memory below a process is that of the processes below it", () => {
  expect(megabytesOf(fromPs(listing), 700)).toBeCloseTo(((204_800 + 1_024 + 512) * 1024) / 1e6);
  expect(megabytesOf(fromPs(listing), 900)).toBe(0);
});

test("the memory below this process holds a child that it started", async () => {
  const before = megabytesBelow(process.pid);
  const held = "const held = Buffer.alloc(64 * 1024 * 1024, 1); console.log(held.length);";
  const child = spawn(process.execPath, ["-e", `${held} setTimeout(() => {}, 60_000);`], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    await once(child.stdout, "data");
    expect(megabytesBelow(process.pid) - before).toBeGreaterThan(64);
  } finally {
    child.kill();
  }
});
