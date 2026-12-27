import type { Live } from "../host/tab.ts";

const PRESSED = "a, button, label, tr, [role=treeitem]";

const waiting = new Set<() => void>();
let isPressed = false;
let ending: ReturnType<typeof setTimeout> | undefined;

export function afterPress(change: () => void): void {
  if (isPressed) {
    waiting.add(change);
  } else {
    change();
  }
}

export function calm<T>({ get, subscribe }: Live<T>): Live<T> {
  let shown: { readonly value: T | undefined } | null = null;
  return {
    get: () => {
      if (shown === null || !isPressed) {
        shown = { value: get() };
      }
      return shown.value;
    },
    subscribe: (changed) => subscribe(() => afterPress(changed)),
  };
}

const released = () => new Promise<void>((done) => afterPress(done));

export function calmed<T extends object>(client: T): T {
  const held = ([name, act]: [string, (...asked: unknown[]) => unknown]) => [
    name,
    (...asked: unknown[]) => {
      const answer = act(...asked);
      return answer instanceof Promise ? answer.finally(released) : answer;
    },
  ];
  return Object.fromEntries(Object.entries(client).map(held)) as T;
}

export function endPress(): void {
  isPressed = false;
  const changes = [...waiting];
  waiting.clear();
  for (const change of changes) {
    change();
  }
}

export function watchPresses(page: EventTarget): void {
  page.addEventListener(
    "pointerdown",
    (event) => {
      clearTimeout(ending);
      const isMain = (event as PointerEvent).button === 0;
      if (isMain && (event.target as Element).closest(PRESSED) !== null) {
        isPressed = true;
      } else {
        endPress();
      }
    },
    true,
  );
  const release = () => {
    clearTimeout(ending);
    ending = setTimeout(endPress);
  };
  page.addEventListener("pointerup", release, true);
  page.addEventListener("pointercancel", release, true);
  page.addEventListener("blur", release);
}
