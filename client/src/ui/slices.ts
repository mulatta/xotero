export const SLICE = 200;

export function slicesOf<T>(all: readonly T[], weigh: (one: T) => number = () => 1): T[][] {
  const slices: T[][] = [];
  let room = 0;
  for (const one of all) {
    if (weigh(one) > room) {
      slices.push([]);
      room = SLICE;
    }
    slices.at(-1)?.push(one);
    room -= weigh(one);
  }
  return slices;
}
