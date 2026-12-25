import {
  type AccessToken,
  type Calls,
  type Problem,
  problemCodes,
  protocol,
  protocolHeader,
  type RouteName,
  routes,
} from "./generated.ts";

export interface Server {
  readonly origin: string;
  readonly token: AccessToken | null;
}

export type Failure =
  | {
      kind: "refused";
      status: number;
      problem: Problem | null;
      message: string | null;
      retryAfter: number | null;
    }
  | { kind: "unreadable"; status: number }
  | { kind: "unanswered"; cause: unknown };

export type Result<Answer> =
  | { ok: true; answer: Answer; headers: Headers }
  | { ok: false; failure: Failure };

type Route = (typeof routes)[RouteName];

interface Parts {
  params?: Record<string, string>;
  query?: Record<string, string | number>;
  version?: number;
  body?: unknown;
}

const contentTypes = {
  json: "application/json",
  form: "application/x-www-form-urlencoded",
  text: "text/plain; charset=utf-8",
};

function address(origin: string, path: string, { params = {}, query = {} }: Parts): URL {
  const filled = path.replace(/\{(\w+)\}/g, (_, name: string) =>
    encodeURIComponent(String(params[name])),
  );
  const url = new URL(filled, origin);
  for (const [name, value] of Object.entries(query)) {
    url.searchParams.set(name, String(value));
  }
  return url;
}

function encoded(sends: NonNullable<Route["sends"]>, body: unknown): string {
  switch (sends) {
    case "json":
      return JSON.stringify(body);
    case "form":
      return new URLSearchParams(body as Record<string, string>).toString();
    case "text":
      return body as string;
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function answered(answers: Route["answers"], { status, headers }: Response, text: string): unknown {
  switch (answers) {
    case "json":
      return parsed(text);
    case "text":
      return headers.get("Content-Type")?.startsWith("text/plain") ? text : undefined;
    case null:
      return status === 204 ? null : undefined;
  }
}

function refusal({ status, headers }: Response, text: string): Failure {
  const body: { code?: unknown; error?: unknown } = Object(parsed(text));
  const wait = headers.get("Retry-After") ?? "";
  return {
    kind: "refused",
    status,
    problem: problemCodes.some((code) => code === body.code) ? (body as Problem) : null,
    message: typeof body.error === "string" ? body.error : null,
    retryAfter: /^\d+$/.test(wait) ? Number(wait) : null,
  };
}

export async function call<R extends RouteName>(
  server: Server,
  name: R,
  request: Calls[R]["request"],
  signal: AbortSignal | null = null,
): Promise<Result<Calls[R]["answer"]>> {
  const route: Route = routes[name];
  const parts: Parts = request;
  const headers = new Headers({ [protocolHeader]: String(protocol) });
  if (route.signed && server.token !== null) {
    headers.set("Authorization", `Bearer ${server.token}`);
  }
  if (parts.version !== undefined) {
    headers.set("If-Match", `"${parts.version}"`);
  }
  const init: RequestInit = {
    method: route.method,
    headers,
    signal,
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
  };
  if (route.sends !== null) {
    headers.set("Content-Type", contentTypes[route.sends]);
    init.body = encoded(route.sends, parts.body);
  }
  let response: Response;
  let text: string;
  try {
    response = await fetch(address(server.origin, route.path, parts), init);
    text = await response.text();
  } catch (cause) {
    return { ok: false, failure: { kind: "unanswered", cause } };
  }
  if (!response.ok) {
    return { ok: false, failure: refusal(response, text) };
  }
  const answer = answered(route.answers, response, text);
  if (answer === undefined) {
    return { ok: false, failure: { kind: "unreadable", status: response.status } };
  }
  return { ok: true, answer: answer as Calls[R]["answer"], headers: response.headers };
}
