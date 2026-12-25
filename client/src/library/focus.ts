import { type RefObject, useEffect } from "react";

export function useKeptFocus(place: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const kept = place.current;
    if (kept === null) {
      return;
    }
    let last: Node | null = null;
    const hear = ({ target }: FocusEvent) => {
      last = target as Node;
    };
    const watching = new MutationObserver(() => {
      const { activeElement, body } = document;
      if (last?.isConnected === false && (activeElement === null || activeElement === body)) {
        last = null;
        kept.focus({ preventScroll: true });
      }
    });
    kept.addEventListener("focusin", hear);
    watching.observe(kept, { childList: true, subtree: true });
    return () => {
      kept.removeEventListener("focusin", hear);
      watching.disconnect();
    };
  }, [place]);
}
