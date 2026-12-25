export interface Shell {
  readonly build: string;
  readonly files: Readonly<Record<string, string>>;
}

export type Order = "take" | "take if nobody looks";

export type Word =
  | { readonly is: "who looks" }
  | { readonly is: "not installed"; readonly why: string }
  | { readonly is: "active"; readonly build: string; readonly isFirst: boolean };

export interface Looks {
  readonly visible: boolean;
}
