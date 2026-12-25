export const count = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

export interface Work {
  readonly changes: number;
  readonly files: number;
}

export const work = ({ changes, files }: Work) =>
  [changes > 0 && count(changes, "change"), files > 0 && count(files, "file")]
    .filter((part) => part !== false)
    .join(" and ");
export const verb = ({ changes, files }: Work, one: string, many: string) =>
  changes + files === 1 ? one : many;

export function sizeOf(bytes: number): string {
  const units = ["B", "kB", "MB", "GB"];
  const power = Math.min(units.length - 1, Math.floor(Math.log10(Math.max(1, bytes)) / 3));
  const size = bytes / 1000 ** power;
  return `${size.toLocaleString("en", { maximumFractionDigits: power === 0 || size >= 100 ? 0 : 1 })} ${units[power]}`;
}

const two = (part: number) => String(part).padStart(2, "0");

export function dayOf(at: string | number): string {
  const day = new Date(at);
  return Number.isNaN(day.getTime())
    ? ""
    : [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(two).join("-");
}

export function whenOf(at: number): string {
  const [day, time] = [dayOf(at), new Date(at)];
  return day && `${day} ${two(time.getHours())}:${two(time.getMinutes())}`;
}
