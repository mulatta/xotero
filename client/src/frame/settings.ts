export interface Settings {
  readonly api: string;
}

export function settingsFrom(given: unknown): Settings | null {
  const { api } = Object(given);
  const address = typeof api === "string" ? URL.parse(api) : null;
  return address !== null && /^https?:$/.test(address.protocol) ? { api: address.origin } : null;
}

export async function settings(): Promise<Settings | "missing" | "not reached"> {
  try {
    const answer = await fetch("/config.json", { cache: "no-store" });
    const given = answer.ok ? await answer.json().catch(() => null) : null;
    return settingsFrom(given) ?? "missing";
  } catch {
    return "not reached";
  }
}
