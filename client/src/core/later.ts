export function later(name: string): (...given: unknown[]) => never {
  return () => {
    throw new Error(`${name} is not built`);
  };
}
