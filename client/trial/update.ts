import type { Plugin } from "vite";

const longEnoughToDieIn = (step: string) =>
  step.replace(
    "drop table edit;\n",
    `drop table edit;
create temp table slow as
  with recursive n(i) as (select 1 union all select i + 1 from n limit 3000000) select max(i) from n;
drop table temp.slow;
`,
  );

const updated = (step: string): readonly [file: RegExp, from: string, to: string][] => [
  [
    /core\/schema\.ts$/,
    "[kept + held + loaded]",
    `[kept + held + loaded, ${JSON.stringify(longEnoughToDieIn(step))}]`,
  ],
  [
    /core\/schema\.ts$/,
    'driver.exec("begin immediate");',
    'driver.exec("begin immediate"); new BroadcastChannel("migration").postMessage("begins");',
  ],
  [/api\/generated\.ts$/, "export const protocol = 1;", "export const protocol = 2;"],
];

export const update = (step: string) => (): Plugin[] => [
  {
    name: "the next version of the client",
    transform: (code, id) =>
      updated(step)
        .filter(([file]) => file.test(id))
        .reduce((text, [, from, to]) => {
          if (!text.includes(from)) {
            throw new Error(`${id} has no ${from}`);
          }
          return text.replace(from, () => to);
        }, code),
  },
];
