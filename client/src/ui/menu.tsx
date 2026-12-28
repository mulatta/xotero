import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "./button.tsx";

export interface Choice {
  readonly key?: string;
  readonly label: string;
  readonly run: () => unknown;
  readonly mark?: ReactNode;
  readonly isDanger?: boolean;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

const MARGIN = 8;

export const isMenuKey = ({ key, shiftKey }: KeyboardEvent): boolean =>
  key === "ContextMenu" || (key === "F10" && shiftKey);

const isHeldEnter = ({ key, repeat }: KeyboardEvent): boolean => key === "Enter" && repeat;

export const belowOf = (element: Element): Point => {
  const { left, bottom } = element.getBoundingClientRect();
  return { x: left + 24, y: bottom };
};

const HOLD = 5_000;

export async function holdKeys(opener: EventTarget | null, running: unknown): Promise<void> {
  if (opener === null || !(running instanceof Promise)) {
    return;
  }
  const held = new AbortController();
  const free = () => held.abort();
  const drop = (event: Event) => {
    const key = "key" in event ? event.key : null;
    if (event.target === opener && (key === "Enter" || key === " ")) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  const first = { capture: true, signal: held.signal };
  opener.addEventListener("keydown", drop, first);
  opener.addEventListener("keyup", drop, first);
  opener.addEventListener("blur", free, first);
  const bound = setTimeout(free, HOLD);
  try {
    await running;
  } finally {
    clearTimeout(bound);
    free();
  }
}

export function Menu({
  label,
  choices,
  at,
  toggle,
  onClose,
}: {
  label: string;
  choices: readonly Choice[];
  at: Point;
  toggle?: RefObject<Element | null>;
  onClose: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const shown = menu.current;
    if (shown === null) {
      return;
    }
    opener.current = document.activeElement;
    shown.showPopover();
    const { width, height } = shown.getBoundingClientRect();
    shown.style.left = `${Math.max(MARGIN, Math.min(at.x, innerWidth - width - MARGIN))}px`;
    shown.style.top = `${Math.max(MARGIN, Math.min(at.y, innerHeight - height - MARGIN))}px`;
    shown.querySelector("button")?.focus();
  }, [at]);
  useLayoutEffect(() => {
    const shown = menu.current;
    return () => {
      if (shown?.contains(document.activeElement) && opener.current instanceof HTMLElement) {
        opener.current.focus({ preventScroll: true });
      }
    };
  }, []);
  useEffect(() => {
    const leave = ({ target }: Event) => {
      const isInside = [menu.current, toggle?.current].some((one) => one?.contains(target as Node));
      if (!isInside) {
        onClose();
      }
    };
    const scrolled = ({ target }: Event) => {
      if (!menu.current?.contains(target as Node)) {
        onClose();
      }
    };
    document.addEventListener("pointerdown", leave, true);
    document.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("pointerdown", leave, true);
      document.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", onClose);
    };
  }, [toggle, onClose]);
  const close = (run?: () => unknown) => {
    if (opener.current instanceof HTMLElement) {
      opener.current.focus();
    }
    onClose();
    void holdKeys(opener.current instanceof HTMLButtonElement ? opener.current : null, run?.());
  };
  const press = (event: KeyboardEvent) => {
    const all = [...(menu.current?.querySelectorAll("button") ?? [])];
    const now = all.indexOf(document.activeElement as HTMLButtonElement);
    const next: Record<string, number> = {
      ArrowDown: (now + 1) % all.length,
      ArrowUp: (now + all.length - 1) % all.length,
      Home: 0,
      End: all.length - 1,
    };
    const wanted = next[event.key];
    if (isHeldEnter(event)) {
      event.preventDefault();
    } else if (wanted !== undefined) {
      event.preventDefault();
      all[wanted]?.focus();
    } else if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      close();
    }
    event.stopPropagation();
  };
  return (
    <div
      ref={menu}
      popover="manual"
      role="menu"
      tabIndex={-1}
      aria-label={label}
      className="menu"
      onKeyDown={press}
      onContextMenu={(event) => event.preventDefault()}
    >
      {choices.map(({ key, label, run, mark, isDanger }) => (
        <button
          key={key ?? label}
          type="button"
          role="menuitem"
          tabIndex={-1}
          className={isDanger ? "menu-item menu-danger" : "menu-item"}
          onClick={() => close(run)}
        >
          {mark}
          {label}
        </button>
      ))}
    </div>
  );
}

export function MenuButton({
  label,
  name,
  choices,
  variant = "default",
  scope,
}: {
  label: string;
  name: string;
  choices: readonly Choice[];
  variant?: "default" | "outline" | "ghost";
  scope?: unknown;
}) {
  const [opened, setOpened] = useState<{ readonly at: Point; readonly scope: unknown } | null>(
    null,
  );
  if (opened !== null && opened.scope !== scope) {
    setOpened(null);
  }
  const at = opened?.at ?? null;
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Button
        ref={button}
        variant={variant}
        aria-label={name}
        aria-haspopup="menu"
        aria-expanded={at !== null}
        className="button-menu"
        onKeyDown={(event) => {
          if (isHeldEnter(event)) {
            event.preventDefault();
          }
        }}
        onClick={({ currentTarget }) => {
          const { left, bottom } = currentTarget.getBoundingClientRect();
          setOpened(at === null ? { at: { x: left, y: bottom + 4 }, scope } : null);
        }}
      >
        {label}
      </Button>
      {at !== null && (
        <Menu
          label={name}
          choices={choices}
          at={at}
          toggle={button}
          onClose={() => setOpened(null)}
        />
      )}
    </>
  );
}
