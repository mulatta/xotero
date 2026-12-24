const BUILDS = "xotero:builds";
const MOST = 20;

type Met = readonly (readonly [build: string, at: number])[];

export function firstMet(build: string, now: number): number {
  const met: Met = JSON.parse(localStorage.getItem(BUILDS) ?? "[]");
  const known = met.find(([name]) => name === build);
  if (known !== undefined) {
    return known[1];
  }
  const at = Math.max(now, 1 + Math.max(0, ...met.map(([, before]) => before)));
  localStorage.setItem(BUILDS, JSON.stringify([...met, [build, at]].slice(-MOST)));
  return at;
}
