import type { Looks, Order, Shell, Word } from "./words.ts";

declare const self: ServiceWorkerGlobalScope;
declare const __SHELL__: Shell;

const { build, files } = __SHELL__;
const SETTINGS = "/config.json";
const LASTING = "xotero:lasting";
const POLICY = "Content-Security-Policy";
const PATIENCE = 10_000;
const LONGEST = 60_000;
const nameOf = (which: string) => `xotero:build:${which}`;

let isFirst = false;
let isSilent = false;

const pages = () => self.clients.matchAll({ type: "window", includeUncontrolled: true });
const tell = (page: Client, word: Word, ports: MessagePort[] = []) => page.postMessage(word, ports);

async function fetched(path: string, more: RequestInit): Promise<Response> {
  const answer = await fetch(path, { credentials: "omit", ...more });
  if (!answer.ok) {
    throw new Error(`${path} answered ${answer.status}`);
  }
  return answer;
}

async function learnSettings(): Promise<void> {
  const signal = AbortSignal.timeout(PATIENCE);
  const answer = await fetched(SETTINGS, { cache: "no-store", signal });
  await answer.clone().json();
  if (!answer.headers.has(POLICY)) {
    throw new Error(`${SETTINGS} came without a ${POLICY}`);
  }
  await (await caches.open(LASTING)).put(SETTINGS, answer);
}

async function store(): Promise<void> {
  const cache = await caches.open(nameOf(build));
  const each = Object.entries(files).map(async ([path, integrity]) => {
    const known = await caches.match(path, path === "/" ? { cacheName: nameOf(build) } : {});
    await cache.put(path, known ?? (await fetched(path, { integrity, cache: "no-cache" })));
  });
  const all = await Promise.allSettled([learnSettings(), ...each]);
  const failure = all.find(({ status }) => status === "rejected");
  if (failure !== undefined) {
    throw (failure as PromiseRejectedResult).reason;
  }
}

async function whoLooks(): Promise<Looks[]> {
  const asked = (await pages()).map((page) => {
    const { port1, port2 } = new MessageChannel();
    const { promise, resolve } = Promise.withResolvers<Looks | null>();
    port1.onmessage = ({ data }: MessageEvent<Looks>) => resolve(data);
    setTimeout(() => resolve(null), PATIENCE);
    tell(page, { is: "who looks" }, [port2]);
    return promise;
  });
  return (await Promise.all(asked)).filter((looks) => looks !== null);
}

async function install(): Promise<void> {
  isFirst = self.registration.active === null;
  try {
    await store();
  } catch (failure) {
    for (const page of isFirst ? await pages() : []) {
      tell(page, { is: "not installed", why: String(failure) });
    }
    throw failure;
  }
  if (isFirst || (await pages()).length === 0) {
    return;
  }
  isSilent = (await whoLooks()).length === 0;
  if (isSilent) {
    await self.skipWaiting();
  }
}

async function activate(): Promise<void> {
  const lasting = await caches.open(LASTING);
  const before = await (await lasting.match("/build"))?.text();
  const kept = [LASTING, nameOf(build), nameOf(before ?? build)];
  const { installing, waiting } = self.registration;
  const names = installing || waiting ? [] : await caches.keys();
  await Promise.all(
    names.filter((name) => !kept.includes(name)).map((name) => caches.delete(name)),
  );
  await lasting.put("/build", new Response(build)).catch(() => {});
  await self.clients.claim();
  for (const page of await self.clients.matchAll({ type: "window" })) {
    if (isSilent) {
      void page.navigate(page.url).catch(console.warn);
    } else {
      tell(page, { is: "active", build, isFirst });
    }
  }
}

async function obey(order: Order): Promise<void> {
  if (order === "take" || !(await whoLooks()).some(({ visible }) => visible)) {
    await self.skipWaiting();
  }
}

// The address of the API can change without a new build, so the policy comes from the last answer of the server.
async function guarded(answer: Response): Promise<Response> {
  const settings = await caches.match(SETTINGS, { cacheName: LASTING });
  const headers = new Headers(answer.headers);
  headers.set(POLICY, settings?.headers.get(POLICY) ?? "default-src 'none'");
  return new Response(answer.body, { status: answer.status, headers });
}

async function begun(request: Request): Promise<Response> {
  const late = new AbortController();
  const limit = setTimeout(() => late.abort(), LONGEST);
  try {
    return await fetch(request, { signal: late.signal });
  } finally {
    clearTimeout(limit);
  }
}

async function served(request: Request, path: string): Promise<Response> {
  const cacheName = path === "/" ? nameOf(build) : path === SETTINGS ? LASTING : undefined;
  const known = await caches.match(path, cacheName === undefined ? {} : { cacheName });
  return known === undefined ? begun(request) : guarded(known);
}

self.addEventListener("install", (event) => event.waitUntil(install()));
self.addEventListener("activate", (event) => event.waitUntil(activate()));
self.addEventListener("message", (event) => event.waitUntil(obey(event.data)));
self.addEventListener("fetch", (event) => {
  const { request } = event;
  const { origin, pathname } = new URL(request.url);
  const isOwn =
    origin === location.origin &&
    request.method === "GET" &&
    (request.mode === "navigate"
      ? pathname === "/"
      : pathname === SETTINGS || pathname.startsWith("/assets/"));
  if (!isOwn) {
    return;
  }
  event.respondWith(served(request, pathname));
  if (request.mode === "navigate") {
    event.waitUntil(learnSettings().catch(console.warn));
  }
});
