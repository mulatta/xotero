export type Box = "short" | "long" | "lined";
export type Act = "cancel" | "save";

interface Pressed {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly nativeEvent: { readonly isComposing: boolean };
}

const onEnter: { readonly [B in Box]: readonly [plain: Act | null, shifted: Act | null] } = {
  short: ["save", "save"],
  long: ["save", null],
  lined: [null, "save"],
};

export function actOf(
  box: Box,
  { key, shiftKey, nativeEvent }: Pressed,
  isOpen: boolean,
): Act | null {
  if (nativeEvent.isComposing) {
    return null;
  }
  if (key === "Escape") {
    return isOpen ? "cancel" : null;
  }
  const [plain, shifted] = onEnter[box];
  return key !== "Enter" ? null : shiftKey ? shifted : plain;
}
