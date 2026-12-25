import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";

export interface Listed {
  readonly pid: number;
  readonly parent: number;
  readonly kilobytes: number;
}

export function fromPs(listing: string): Listed[] {
  return listing.split("\n").flatMap((line) => {
    const [pid, parent, kilobytes, ...rest] = line.trim().split(/\s+/).map(Number);
    const isRow = [pid, parent, kilobytes].every(Number.isInteger) && rest.length === 0;
    return isRow && pid !== undefined && parent !== undefined && kilobytes !== undefined
      ? [{ pid, parent, kilobytes }]
      : [];
  });
}

export function below(all: readonly Pick<Listed, "pid" | "parent">[], root: number): number[] {
  const children = all.filter(({ parent }) => parent === root).map(({ pid }) => pid);
  return children.flatMap((child) => [child, ...below(all, child)]);
}

const megabytes = (kilobytes: number) => (kilobytes * 1024) / 1e6;

export function megabytesOf(all: readonly Listed[], root: number): number {
  const pids = new Set(below(all, root));
  const held = all.filter(({ pid }) => pids.has(pid)).map(({ kilobytes }) => kilobytes);
  return megabytes(held.reduce((sum, one) => sum + one, 0));
}

function read(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function shareBelow(root: number): number {
  const all = readdirSync("/proc").flatMap((name) => {
    const stat = /^\d+$/.test(name) ? read(`/proc/${name}/stat`) : null;
    const parent = stat?.slice(stat.lastIndexOf(")") + 2).split(" ")[1];
    return parent === undefined ? [] : [{ pid: Number(name), parent: Number(parent) }];
  });
  const kilobytes = below(all, root).map((pid) => {
    const rollup = read(`/proc/${pid}/smaps_rollup`) ?? "";
    return Number(/^Pss:\s+(\d+)/m.exec(rollup)?.[1] ?? 0);
  });
  return megabytes(kilobytes.reduce((sum, one) => sum + one, 0));
}

export function megabytesBelow(root: number): number {
  if (existsSync("/proc/self/smaps_rollup")) {
    return shareBelow(root);
  }
  return megabytesOf(
    fromPs(execFileSync("ps", ["-axo", "pid=,ppid=,rss="], { encoding: "utf8" })),
    root,
  );
}
