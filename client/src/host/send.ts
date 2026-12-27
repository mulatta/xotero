import { call, type Result, type Server } from "../api/call.ts";
import { type AccessToken, type Calls, limits } from "../api/generated.ts";
import type { Build } from "../core/aside.ts";
import type { Committed } from "../core/db.ts";
import type { Call, Exchange, Step } from "../core/sync.ts";
import type { Bytes } from "./disk.ts";
import { NotRead, textOf } from "./text.ts";

export const ANSWER = 300_000;

type Reply<To extends Exchange["to"]> = Extract<Exchange, { to: To }>["reply"];

export function untilStill(signal: AbortSignal) {
  const still = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const moved = () => {
    clearTimeout(timer);
    timer = setTimeout(() => still.abort(), ANSWER);
  };
  moved();
  return {
    signal: AbortSignal.any([signal, still.signal]),
    moved,
    end: () => clearTimeout(timer),
  };
}

async function post(
  { form, sha256 }: Extract<Call, { route: "bucket" }>,
  bytes: Bytes,
  stop: AbortSignal,
): Promise<Reply<"bucket">> {
  const file = await bytes.get(sha256);
  if (file === null) {
    return { kind: "no bytes" };
  }
  const body = new FormData();
  for (const [name, value] of Object.entries(form.fields)) {
    body.append(name, value);
  }
  body.append("file", file);
  const { signal, moved, end } = untilStill(stop);
  let isTooSlow = false;
  const request = new XMLHttpRequest();
  const last = setTimeout(() => {
    isTooSlow = true;
    request.abort();
  }, limits.uploadMillis);
  const status = await new Promise<number>((resolve) => {
    request.upload.onprogress = moved;
    request.onloadend = () => resolve(request.status);
    signal.addEventListener("abort", () => {
      request.abort();
      resolve(0);
    });
    request.open("POST", form.url);
    request.send(body);
  });
  end();
  clearTimeout(last);
  if (status === 0) {
    return { kind: isTooSlow ? "too slow" : "unanswered" };
  }
  return status < 300
    ? { kind: "posted" }
    : { kind: "refused", status, problem: null, retryAfter: null };
}

async function read(
  { sha256 }: Extract<Call, { route: "readText" }>,
  bytes: Bytes,
  signal: AbortSignal,
): Promise<Reply<"readText">> {
  const file = await bytes.get(sha256);
  try {
    return { kind: "read", text: file && (await textOf(file, signal)) };
  } catch (failure) {
    if (!signal.aborted) {
      console.warn(failure);
    }
    return { kind: failure instanceof NotRead ? "unread" : "not started" };
  }
}

function replyOf<A>(result: Result<A>) {
  if (result.ok) {
    return { kind: "answer", answer: result.answer, date: result.headers.get("Date") } as const;
  }
  if (result.failure.kind === "refused") {
    const { status, problem, retryAfter } = result.failure;
    return { kind: "refused", status, problem, retryAfter } as const;
  }
  return { kind: "unanswered" } as const;
}

export interface Line {
  readonly origin: string;
  readonly bytes: Bytes;
  readonly signal: AbortSignal;
  token(): AccessToken | null;
  build(): Build | null;
}

export function send(
  step: Committed<Step>,
  line: Line,
): Promise<Exchange> | { wait: number | null } {
  if ("wait" in step.value) {
    return step.value;
  }
  const { call: asked } = step.value;
  let from = performance.now();
  let build = line.build();
  const exchange = (reply: unknown) => {
    const received = Date.now();
    const sent = received - (performance.now() - from);
    return { to: asked.route, call: asked, reply, sent, received, build } as Exchange;
  };
  if (asked.route === "bucket") {
    return post(asked, line.bytes, line.signal).then(exchange);
  }
  if (asked.route === "readText") {
    return read(asked, line.bytes, line.signal).then(exchange);
  }
  const signal = AbortSignal.any([line.signal, AbortSignal.timeout(ANSWER)]);
  const ask = async (): Promise<Exchange> => {
    const token = line.token();
    from = performance.now();
    build = line.build();
    const server: Server = { origin: line.origin, token };
    const request = asked.request as Calls[typeof asked.route]["request"];
    const reply = replyOf(await call(server, asked.route, request, signal));
    const newer = line.token() !== null && line.token() !== token;
    if (reply.kind === "refused" && reply.status === 401 && reply.problem === null && newer) {
      return ask();
    }
    return exchange(reply);
  };
  return ask();
}
