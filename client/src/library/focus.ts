import { type RefObject, useEffect } from "react";

const holders = new WeakMap<Event, Element>();

export function useKeptFocus(
  place: RefObject<HTMLElement | null>,
  target: RefObject<HTMLElement | null> = place,
): void {
  useEffect(() => {
    const kept = place.current;
    if (kept === null) {
      return;
    }
    let last: Node | null = null;
    let holder: Element = kept;
    const hear = (event: FocusEvent) => {
      last = event.target as Node;
      holder = holders.get(event) ?? kept;
      holders.set(event, holder);
    };
    const watching = new MutationObserver(() => {
      if (holder !== kept && holder.isConnected) {
        return;
      }
      const { activeElement, body } = document;
      if (last?.isConnected === false && (activeElement === null || activeElement === body)) {
        last = null;
        target.current?.focus({ preventScroll: true });
      }
    });
    kept.addEventListener("focusin", hear);
    watching.observe(kept, { childList: true, subtree: true });
    return () => {
      kept.removeEventListener("focusin", hear);
      watching.disconnect();
    };
  }, [place, target]);
}
