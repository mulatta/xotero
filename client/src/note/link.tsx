import { useState } from "react";
import type { Form } from "../ui/form.ts";
import { texts } from "./texts.ts";

export interface Linking {
  readonly first: string;
  readonly href: string;
}

export function LinkField({
  id,
  linking,
  onApply,
  onLeave,
}: {
  id: string;
  linking: Form<Linking | null>;
  onApply?: (typed: string) => string | null;
  onLeave?: () => void;
}) {
  const [why, setWhy] = useState<string | null>(null);
  const now = linking.value;
  if (now === null) {
    return null;
  }
  const typed = now.href.trim();
  const apply = () => setWhy(onApply?.(typed) ?? null);
  return (
    <div className="note-link">
      <label htmlFor={id}>{texts.link.address}</label>
      <input
        id={id}
        value={now.href}
        inputMode="url"
        readOnly={onApply === undefined}
        aria-invalid={why !== null}
        aria-describedby={why === null ? undefined : `${id}-why`}
        onChange={({ target }) => {
          setWhy(null);
          linking.change({ ...now, href: target.value });
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) {
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            apply();
          } else if (event.key === "Escape") {
            event.stopPropagation();
            setWhy(null);
            linking.cancel();
            onLeave?.();
          }
        }}
      />
      {onApply !== undefined && (
        <button type="button" className="text-button" onClick={apply}>
          {typed === "" ? texts.link.remove : texts.link.apply}
        </button>
      )}
      {why !== null && (
        <p id={`${id}-why`} className="why" role="alert">
          {why}
        </p>
      )}
    </div>
  );
}
