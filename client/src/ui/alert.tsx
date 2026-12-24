import { type ReactNode, useId } from "react";

export function Alert({
  tone,
  title,
  children,
  actions,
}: {
  tone: "plain" | "warning" | "danger";
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  const id = useId();
  return (
    <section
      className={`alert alert-${tone}`}
      role={tone === "danger" ? "alert" : undefined}
      aria-labelledby={id}
    >
      <div className="alert-text">
        <h2 id={id}>{title}</h2>
        {children}
      </div>
      {actions && <div className="alert-actions">{actions}</div>}
    </section>
  );
}
