import { type ReactNode, type Ref, useLayoutEffect, useRef } from "react";
import { Icon, type IconName } from "./icons.tsx";
import { texts } from "./texts.ts";

export function Tool({
  icon,
  label,
  isOn,
  ...rest
}: {
  icon: IconName;
  label: string;
  isOn?: boolean;
  disabled?: boolean;
  ref?: Ref<HTMLButtonElement>;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="tool"
      aria-label={label}
      aria-pressed={isOn}
      title={label}
      {...rest}
    >
      <Icon name={icon} />
    </button>
  );
}

export const Close = (rest: { ref?: Ref<HTMLButtonElement>; onClick: () => void }) => (
  <Tool icon="back" label={texts.close} {...rest} />
);

export function BeforePages({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const close = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => close.current?.focus(), []);
  return (
    <>
      <header className="reader-bar">
        <Close ref={close} onClick={onClose} />
        <h1>{title}</h1>
      </header>
      <div className="reader-state">{children}</div>
    </>
  );
}
