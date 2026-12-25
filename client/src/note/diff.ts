import { type Element, isBlock, type Node } from "./tree.ts";

export const MOST = 2_000;

export interface Sides {
  readonly mine: readonly Node[];
  readonly theirs: readonly Node[];
  readonly state: "equal" | "marked" | "unmarked";
  readonly hasMore: boolean;
}

const WORDS = /\s+|\S+/g;
const isWord = (piece: string) => !/^\s/.test(piece);

function keysOf(nodes: readonly Node[], form: string, keys: string[]): void {
  for (const node of nodes) {
    if (typeof node === "string") {
      for (const piece of node.match(WORDS) ?? []) {
        if (isWord(piece)) {
          keys.push(`${form} ${piece}`);
        }
      }
    } else if (node.tag === "img") {
      keys.push(`${form} <img ${node.attrs["data-attachment"]}>`);
    } else if (isBlock(node.tag) || node.tag === "br") {
      keys.push(`<${node.tag}>`);
      keysOf(node.children, node.tag, keys);
    } else {
      keysOf(node.children, `${form}<${node.tag} ${node.attrs["href"] ?? ""}>`, keys);
    }
  }
}

function only(
  mine: readonly string[],
  theirs: readonly string[],
): [Set<number>, Set<number>] | null {
  let head = 0;
  while (head < mine.length && head < theirs.length && mine[head] === theirs[head]) {
    head += 1;
  }
  let tail = 0;
  while (
    tail < mine.length - head &&
    tail < theirs.length - head &&
    mine[mine.length - 1 - tail] === theirs[theirs.length - 1 - tail]
  ) {
    tail += 1;
  }
  const a = mine.slice(head, mine.length - tail);
  const b = theirs.slice(head, theirs.length - tail);
  const most = Math.min(MOST, a.length + b.length);
  const width = 2 * most + 1;
  const trace: Int32Array[] = [];
  let reach = new Int32Array(width);
  let found = -1;
  search: for (let differences = 0; differences <= most; differences += 1) {
    const next = new Int32Array(reach);
    for (let diagonal = -differences; diagonal <= differences; diagonal += 2) {
      const at = diagonal + most;
      const down =
        diagonal === -differences ||
        (diagonal !== differences && (reach[at - 1] ?? 0) < (reach[at + 1] ?? 0));
      let x = down ? (reach[at + 1] ?? 0) : (reach[at - 1] ?? 0) + 1;
      let y = x - diagonal;
      while (x < a.length && y < b.length && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      next[at] = x;
      if (x >= a.length && y >= b.length) {
        trace.push(next);
        found = differences;
        break search;
      }
    }
    trace.push(next);
    reach = next;
  }
  if (found === -1) {
    return null;
  }
  const onlyMine = new Set<number>();
  const onlyTheirs = new Set<number>();
  let x = a.length;
  let y = b.length;
  for (let differences = found; differences > 0; differences -= 1) {
    const before = trace[differences - 1] as Int32Array;
    const diagonal = x - y;
    const at = diagonal + most;
    const down =
      diagonal === -differences ||
      (diagonal !== differences && (before[at - 1] ?? 0) < (before[at + 1] ?? 0));
    const fromDiagonal = down ? diagonal + 1 : diagonal - 1;
    const fromX = before[fromDiagonal + most] ?? 0;
    const fromY = fromX - fromDiagonal;
    if (down) {
      onlyTheirs.add(head + fromY);
    } else {
      onlyMine.add(head + fromX);
    }
    x = fromX;
    y = fromY;
  }
  return [onlyMine, onlyTheirs];
}

function marked(nodes: readonly Node[], differs: ReadonlySet<number>): Node[] {
  let word = 0;
  const mark = (text: string): Element => ({
    tag: "mark",
    attrs: { differs: "" },
    children: [text],
  });
  const inText = (text: string): Node[] => {
    const made: Node[] = [];
    let same = "";
    let other = "";
    let gap = "";
    for (const piece of text.match(WORDS) ?? []) {
      if (!isWord(piece)) {
        gap = piece;
        continue;
      }
      const isOther = differs.has(word);
      word += 1;
      if (isOther) {
        if (other === "") {
          same += gap;
        } else {
          other += gap;
        }
        other += piece;
      } else {
        if (other !== "") {
          if (same !== "") {
            made.push(same);
          }
          made.push(mark(other));
          same = "";
          other = "";
        }
        same += gap + piece;
      }
      gap = "";
    }
    if (other !== "") {
      if (same !== "") {
        made.push(same);
      }
      made.push(mark(other));
      same = "";
    }
    if (same + gap !== "") {
      made.push(same + gap);
    }
    return made;
  };
  const inNodes = (all: readonly Node[]): Node[] =>
    all.flatMap((node): Node[] => {
      if (typeof node === "string") {
        return inText(node);
      }
      const isCounted = node.tag === "img" || node.tag === "br" || isBlock(node.tag);
      const isOther = isCounted && differs.has(word);
      word += isCounted ? 1 : 0;
      const attrs = isOther ? { ...node.attrs, differs: "" } : node.attrs;
      return [{ ...node, attrs, children: inNodes(node.children) }];
    });
  return inNodes(nodes);
}

export function compared(mine: readonly Node[], theirs: readonly Node[]): Sides {
  const a: string[] = [];
  const b: string[] = [];
  keysOf(mine, "", a);
  keysOf(theirs, "", b);
  const found = only(a, b);
  if (found === null) {
    return { mine, theirs, state: "unmarked", hasMore: true };
  }
  const [onlyMine, onlyTheirs] = found;
  if (onlyMine.size + onlyTheirs.size === 0) {
    return { mine, theirs, state: "equal", hasMore: false };
  }
  return {
    mine: marked(mine, onlyMine),
    theirs: marked(theirs, onlyTheirs),
    state: "marked",
    hasMore: onlyMine.size > 0,
  };
}
