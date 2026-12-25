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
