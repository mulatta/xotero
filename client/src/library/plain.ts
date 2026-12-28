const LONGEST = 500;
const turning = /[؜‎‏‪-‮⁦-⁩]/g;

export const plain = (text: string, longest = LONGEST): string =>
  text.slice(0, longest).replace(turning, "").replace(/\s+/g, " ").trim();

export const whole = (text: string): string => plain(text, text.length);

export const spaced = (text: string, longest = text.length): string =>
  text
    .slice(0, longest)
    .replace(turning, "")
    .replace(/\s/g, " ")
    .replace(/^ +| +$| {2,}/g, (run) => "\u00a0".repeat(run.length));

export function addressOf(text: string): URL | null {
  const address = URL.parse(text.trim());
  return address !== null && /^https?:$/.test(address.protocol) ? address : null;
}

export function download(file: File, name: string): void {
  const bytes = new Blob([file], { type: "application/octet-stream" });
  const address = URL.createObjectURL(bytes);
  const link = document.createElement("a");
  link.href = address;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(address), 60_000);
}
