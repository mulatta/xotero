import { createRoot } from "react-dom/client";
import { expect, test } from "vitest";
import { page } from "../../test/dom.ts";
import { live } from "../../test/situations.ts";
import type { LibraryId, RecordId } from "../api/generated.ts";
import type { Question } from "../core/read.ts";
import type { Client } from "../host/tab.ts";
import { only, type Selection } from "../ui/selection.ts";
import { orderOf, useChosen } from "./list.tsx";

const library = "01900000-0000-7000-8000-000000000001" as LibraryId;
const [gamma, oak, yew, zeta] = ["c", "d", "e", "f"].map(
  (n) => `01900000-0000-7000-8000-00000000000${n}` as RecordId,
) as [RecordId, RecordId, RecordId, RecordId];
const names = new Map([
  [gamma, "Gamma"],
  [oak, "Oak"],
  [yew, "Yew"],
  [zeta, "Zeta"],
]);
const turn = setTimeout;
const settle = async () => {
  for (let times = 0; times < 9; times += 1) {
    await new Promise((done) => turn(done));
  }
};

function Shown({
  client,
  selection,
  changed,
}: {
  client: Client;
  selection: Selection;
  changed: number;
}) {
  const { records, hidden } = useChosen(client, orderOf(library, "all"), selection, changed);
  const named = (all: ReadonlySet<RecordId> = new Set()) =>
    [...all]
      .map((record) => names.get(record))
      .sort()
      .join(" ");
  return <p>{`${named(records)}|${named(hidden)}`}</p>;
}

function shelf() {
  const { root } = page();
  const asked: ReturnType<typeof live<readonly RecordId[]>>[] = [];
  const client = {
    watch: (question: Question) => {
      const answer = live<readonly RecordId[]>();
      if (question.ask === "ids") {
        asked.push(answer);
      }
      return answer;
    },
  } as unknown as Client;
  const shown = createRoot(root as unknown as HTMLElement);
  let changed = 0;
  return {
    show: async (selection: Selection) => {
      changed += 1;
      shown.render(<Shown client={client} selection={selection} changed={changed} />);
      await settle();
    },
    listed: async (...records: RecordId[]) => {
      for (const answer of asked.splice(0)) {
        answer.set(records);
      }
      await settle();
    },
    says: () => root.textContent.split("|")[0],
    hides: () => root.textContent.split("|")[1],
  };
}

const picked = (records: readonly RecordId[], active: RecordId, index: number): Selection => ({
  records: new Set(records),
  active: { record: active, index },
  anchor: 0,
});

test("the entries of a selection stay those of the last answer until the owner answers again", async () => {
  const { show, listed, says } = shelf();
  const three = picked([gamma, yew, zeta], zeta, 2);
  await show(three);
  await listed(oak, yew, zeta);
  expect(says()).toBe("Yew Zeta");
  await show({ ...three, active: { record: zeta, index: 1 } });
  expect(says()).toBe("Yew Zeta");
  await listed(yew, zeta);
  expect(says()).toBe("Yew Zeta");

  await show(only({ record: oak, index: -1 }));
  expect(says()).toBe("Oak");
  await show(picked([oak, yew, zeta], zeta, 1));
  expect(says()).toBe("Oak");
  await listed(yew, zeta);
  expect(says()).toBe("Yew Zeta");
});

test("the entries of a selection know which picks the list does not show", async () => {
  const { show, listed, hides } = shelf();
  const two = picked([gamma, yew], yew, 1);
  await show(two);
  expect(hides()).toBe("");
  await listed(yew);
  expect(hides()).toBe("Gamma");
  await show({ ...two, records: new Set([gamma, yew, zeta]) });
  await listed(gamma, yew, zeta);
  expect(hides()).toBe("");
  await show(only({ record: oak, index: -1 }));
  expect(hides()).toBe("");
});
