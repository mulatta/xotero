interface Usage {
  readonly user: number;
  readonly system: number;
}

const { threadCpuUsage } = (await import("node:process" as string)) as {
  threadCpuUsage(since?: Usage): Usage;
};

export function cpuMillis(work: () => void): number {
  const began = threadCpuUsage();
  work();
  const { user, system } = threadCpuUsage(began);
  return (user + system) / 1000;
}
