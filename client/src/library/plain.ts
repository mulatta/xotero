const LONGEST = 500;
const turning = /[؜‎‏‪-‮⁦-⁩]/g;

export const plain = (text: string, longest = LONGEST): string =>
  text.slice(0, longest).replace(turning, "").replace(/\s+/g, " ").trim();

export function addressOf(text: string): URL | null {
  const address = URL.parse(text.trim());
  return address !== null && /^https?:$/.test(address.protocol) ? address : null;
}

export function dayOf(at: string): string {
  const day = new Date(at);
  const parts = [day.getFullYear(), day.getMonth() + 1, day.getDate()];
  return Number.isNaN(day.getTime())
    ? ""
    : parts.map((part) => String(part).padStart(2, "0")).join("-");
}

export function sizeOf(bytes: number): string {
  const units = ["B", "kB", "MB", "GB"];
  const power = Math.min(units.length - 1, Math.floor(Math.log10(Math.max(1, bytes)) / 3));
  const size = bytes / 1000 ** power;
  return `${size.toLocaleString("en", { maximumFractionDigits: power === 0 || size >= 100 ? 0 : 1 })} ${units[power]}`;
}

export function textOfHtml(html: string): string {
  const entities: Record<string, string> = { lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };
  return html
    .replace(/<\/(?:p|div|li|h\d|tr)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]*(?:>|$)/g, "")
    .replace(/&(lt|gt|quot|#39|nbsp);/g, (_, name: string) => entities[name] ?? "")
    .replaceAll("&amp;", "&")
    .trim();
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
