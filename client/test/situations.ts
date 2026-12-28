import type { StateAnswer } from "../src/core/read/state.ts";

export const stateWith = (more: Partial<StateAnswer>): StateAnswer => ({
  stored: true,
  persistent: true,
  online: true,
  tooOld: false,
  diskFull: false,
  stayed: false,
  listed: null,
  session: "live",
  clockWrong: false,
  waiting: 0,
  undecided: 0,
  files: 0,
  saved: true,
  keeping: { added: true, changes: 0 },
  oldest: null,
  halted: [],
  ...more,
});

export function live<T>(first?: T) {
  let answer = first;
  const changed = new Set<() => void>();
  return {
    get: () => answer,
    set: (next: T) => {
      answer = next;
      for (const each of changed) {
        each();
      }
    },
    subscribe: (each: () => void) => {
      changed.add(each);
      if (answer !== undefined) {
        queueMicrotask(each);
      }
      return () => {
        changed.delete(each);
      };
    },
  };
}
