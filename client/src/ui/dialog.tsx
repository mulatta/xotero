import { type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { cover } from "./address.ts";
import { Button } from "./button.tsx";
import { shared } from "./texts.ts";
import type { Texts } from "./typing.ts";

export interface Guard {
  readonly isAsking: boolean;
  readonly isBusy: boolean;
  holds(): boolean;
  mayDiscard(): Promise<boolean>;
  answer(isDiscarded: boolean): void;
  close(): Promise<void>;
}

export function useGuard(
  texts: Pick<Texts, "isOpen" | "cancel">,
  isBusy: boolean,
  onClose: () => void,
): Guard {
  const [question, setQuestion] = useState<{
    readonly from: Element | null;
    readonly answer: (isDiscarded: boolean) => void;
  } | null>(null);
  const mayDiscard = async () =>
    !texts.isOpen ||
    new Promise<boolean>((answer) => setQuestion({ from: document.activeElement, answer }));
  return {
    isAsking: question !== null,
    isBusy,
    holds: () => texts.isOpen,
    mayDiscard,
    answer: (isDiscarded) => {
      setQuestion(null);
      if (isDiscarded) {
        texts.cancel();
      } else if (question?.from instanceof HTMLElement) {
        const { from } = question;
        setTimeout(() => from.focus());
      }
      question?.answer(isDiscarded);
    },
    close: async () => {
      if (await mayDiscard()) {
        onClose();
      }
    },
  };
}

function Discard({ guard }: { guard: Guard }) {
  const said = shared.typed;
  const id = useId();
  return (
    <div className="dialog-discard" role="alertdialog" aria-labelledby={id}>
      <p id={id}>
        {said.ask} {guard.isBusy && said.asked}
      </p>
      <div className="dialog-actions">
        <Button autoFocus onClick={() => guard.answer(false)}>
          {said.back}
        </Button>
        <Button variant="destructive" onClick={() => guard.answer(true)}>
          {said.discard}
        </Button>
      </div>
    </div>
  );
}

export function Dialog({
  title,
  children,
  actions,
  onClose,
  guard,
}: {
  title: string;
  children: ReactNode;
  actions: ReactNode;
  onClose: () => void;
  guard?: Guard;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const inside = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const before = document.activeElement;
    const shown = dialog.current;
    shown?.showModal();
    const uncover = cover(() => {
      if (!shown?.open) {
        return false;
      }
      if (shown.dispatchEvent(new Event("cancel", { cancelable: true }))) {
        shown.close();
      }
      return true;
    });
    return () => {
      uncover();
      dialog.current?.close();
      if (before instanceof HTMLElement) {
        before.focus();
      }
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      className="dialog"
      aria-labelledby={id}
      onCancel={(event) => {
        if (guard !== undefined) {
          event.preventDefault();
          if (guard.isAsking) {
            guard.answer(false);
          } else {
            void guard.close();
          }
        }
      }}
      onFocus={({ target }) => {
        inside.current = target;
      }}
      onClose={() => {
        if (guard?.holds()) {
          const last = inside.current;
          dialog.current?.showModal();
          last?.focus();
        } else {
          onClose();
        }
      }}
    >
      <div inert={guard?.isAsking}>
        <h2 id={id}>{title}</h2>
        {children}
        <div className="dialog-actions">{actions}</div>
      </div>
      {guard?.isAsking && <Discard guard={guard} />}
    </dialog>
  );
}
