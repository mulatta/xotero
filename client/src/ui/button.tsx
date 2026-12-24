import type { ComponentProps } from "react";

export function Button({
  variant = "default",
  type = "button",
  className = "",
  ...rest
}: ComponentProps<"button"> & {
  variant?: "default" | "outline" | "ghost" | "destructive" | undefined;
}) {
  return <button type={type} className={`button button-${variant} ${className}`} {...rest} />;
}
