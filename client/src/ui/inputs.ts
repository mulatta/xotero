const INPUTS = ["pointerdown", "keydown", "click", "drop"];
const ALONE = new Set(["Shift", "Control", "Alt", "Meta"]);

let latest = 0;

export function untilInput(): () => boolean {
  const since = latest;
  return () => since === latest;
}

export function watchInputs(page: EventTarget): void {
  const count = (event: Event) => {
    if (!ALONE.has((event as KeyboardEvent).key)) {
      latest += 1;
    }
  };
  for (const kind of INPUTS) {
    page.addEventListener(kind, count, true);
  }
}
