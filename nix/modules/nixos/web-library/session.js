const host = JSON.parse(document.getElementById("xotero-host-config").textContent);
const api = new URL(host.apiOrigin);
const streamUrl = (api.protocol === "https:" ? "wss://" : "ws://") + api.host + "/xotero/web/stream";
const redirectUri = location.origin + "/";
const placeholderKey = "xotero-session";
const refreshKey = "xotero.refreshToken";
const signInKey = "xotero.signIn";
const noticeKey = "xotero.notice";
const notices = {
  "signed-out": "You are signed out.",
  ended: "Your session has ended. Sign in again to continue.",
  refused: "The sign-in did not complete. Sign in again.",
};
const send = window.fetch.bind(window);
const channel = new BroadcastChannel("xotero.session");
const status = document.getElementById("session-status");
const signInButton = document.getElementById("sign-in");
const signOutButton = document.getElementById("sign-out");
const signOutLink = "#sign-out";

let session = null;
let renewalTimer = 0;

function show(message) {
  status.textContent = message;
  status.hidden = false;
  signInButton.hidden = false;
}

function storedRefresh() {
  return sessionStorage.getItem(refreshKey) ?? localStorage.getItem(refreshKey);
}

function keep(answer) {
  session = { access: answer.accessToken, refresh: answer.refreshToken };
  (answer.remember ? localStorage : sessionStorage).setItem(refreshKey, answer.refreshToken);
  if (answer.remember) {
    sessionStorage.removeItem(refreshKey);
  }
  clearTimeout(renewalTimer);
  const access = answer.accessToken;
  const delay = Math.max(answer.accessTokenExpiresIn - 60, 10) * 1000;
  renewalTimer = setTimeout(() => renew(access), delay);
}

function end(kind, spent = session?.refresh) {
  clearTimeout(renewalTimer);
  session = null;
  sessionStorage.removeItem(refreshKey);
  if (spent && localStorage.getItem(refreshKey) === spent) {
    localStorage.removeItem(refreshKey);
  }
  sessionStorage.setItem(noticeKey, kind);
  location.replace(location.pathname + location.search);
}

channel.addEventListener("message", ({ data }) => {
  if (session?.refresh !== data.spent) {
    return;
  }
  if (data.next) {
    keep(data.next);
  } else {
    end("signed-out");
  }
});

function postJson(path, body) {
  return send(api.origin + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
  });
}

async function adopted(spent) {
  for (let waited = 0; waited < 5000 && session?.refresh === spent; waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return session !== null && session.refresh !== spent;
}

function renew(used) {
  return navigator.locks.request("xotero.renewal", async () => {
    if (session && session.access !== used) {
      return true;
    }
    const refresh = storedRefresh();
    if (!refresh) {
      end("ended");
      return false;
    }
    const response = await postJson("/xotero/auth/refresh", { refreshToken: refresh });
    if (response.ok) {
      const answer = await response.json();
      keep(answer);
      channel.postMessage({ spent: refresh, next: answer });
      return true;
    }
    if (response.status === 409 && session?.refresh === refresh && await adopted(refresh)) {
      return true;
    }
    end("ended", refresh);
    return false;
  });
}

function authorized(init) {
  const headers = new Headers(init?.headers);
  headers.delete("Zotero-API-Key");
  headers.set("Authorization", "Bearer " + session?.access);
  return { ...init, headers, credentials: "omit" };
}

async function apiFetch(url, init) {
  const used = session?.access;
  const response = await send(url, authorized(init));
  const challenge = response.headers.get("WWW-Authenticate") ?? "";
  if (response.status !== 401 || !challenge.includes("invalid_token") || !(await renew(used))) {
    return response;
  }
  return send(url, authorized(init));
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

const libraryLink = /^\/library\/(users|groups)\/([1-9][0-9]*)(\/.*)?$/;
const returnPath = () =>
  libraryLink.test(location.pathname) ? location.pathname + location.search : "/";

async function startSignIn() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  sessionStorage.setItem(signInKey, JSON.stringify({ verifier, state, returnPath: returnPath() }));
  sessionStorage.removeItem(noticeKey);
  const authorize = new URL("/xotero/auth/authorize", api);
  authorize.search = new URLSearchParams({
    response_type: "code",
    redirect_uri: redirectUri,
    code_challenge: base64url(new Uint8Array(digest)),
    code_challenge_method: "S256",
    state,
  });
  location.assign(authorize);
}

async function finishSignIn(params) {
  const pending = JSON.parse(sessionStorage.getItem(signInKey) ?? "null");
  sessionStorage.removeItem(signInKey);
  history.replaceState(null, "", pending?.returnPath ?? "/");
  const code = params.get("code");
  if (!pending || !code || params.get("state") !== pending.state) {
    show(notices.refused);
    return false;
  }
  const response = await send(api.origin + "/xotero/auth/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: pending.verifier,
      redirect_uri: redirectUri,
    }),
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
  });
  if (!response.ok) {
    show(notices.refused);
    return false;
  }
  keep(await response.json());
  sessionStorage.removeItem(noticeKey);
  return true;
}

signInButton.addEventListener("click", startSignIn);

function signOut() {
  return navigator.locks.request("xotero.renewal", async () => {
    const refresh = session?.refresh;
    if (refresh) {
      channel.postMessage({ spent: refresh, next: null });
      await postJson("/xotero/auth/logout", { refreshToken: refresh });
    }
    end("signed-out");
  });
}

signOutButton.addEventListener("click", signOut);

document.addEventListener("click", (event) => {
  if (event.target instanceof Element && event.target.closest(`a[href="${signOutLink}"]`)) {
    event.preventDefault();
    signOut();
  }
});

function libraryFetch(url, method, init, versions) {
  const library = url.pathname.match(/^\/(users|groups)\/[1-9][0-9]*(?=\/)/)?.[0];
  if (!library) {
    return apiFetch(url.href, init);
  }
  const resource = url.pathname.slice(library.length);
  if (method === "DELETE" && resource === "/items" && url.searchParams.has("itemKey")) {
    const headers = new Headers(init?.headers);
    const version = versions.get(library);
    if (version && !headers.has("If-Unmodified-Since-Version")) {
      headers.set("If-Unmodified-Since-Version", version);
    }
    init = { ...init, headers };
  }
  const response = apiFetch(url.href, init);
  if (method === "GET" && resource !== "/items/trash") {
    return response;
  }
  return response.then((answer) => {
    const version = answer.headers.get("Last-Modified-Version");
    const previous = versions.get(library);
    if (answer.ok && version !== null && /^\d+$/.test(version) &&
        (previous === undefined || BigInt(version) > BigInt(previous))) {
      versions.set(library, version);
    }
    return answer;
  });
}

function installFetch() {
  const versions = new Map();
  window.fetch = (input, init) => {
    if (typeof input !== "string") {
      return send(input, init);
    }
    const url = new URL(input, location.href);
    const method = init?.method?.toUpperCase() ?? "GET";
    if (method === "GET" && url.origin === "https://api.zotero.org" && url.pathname === "/items/new") {
      return apiFetch(api.origin + url.pathname + url.search, init);
    }
    return url.origin === api.origin ? libraryFetch(url, method, init, versions) : send(input, init);
  };
  const sendFrame = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    if (this.url === streamUrl && typeof data === "string" && data.includes(placeholderKey)) {
      const message = JSON.parse(data);
      for (const subscription of message.subscriptions ?? []) {
        if (subscription.apiKey === placeholderKey) {
          subscription.apiKey = session?.access;
        }
      }
      data = JSON.stringify(message);
    }
    return sendFrame.call(this, data);
  };
}

function clientPath(resource) {
  if (resource === "/tags") {
    const tag = new URLSearchParams(location.search).get("tag");
    if (!tag) return "/library";
    const name = encodeURIComponent(tag).replaceAll(".", "%2E");
    return "/tags/" + encodeURIComponent(name);
  }
  return resource.replace(/\/annotations\/([A-Z0-9]{8})$/, "/reader/annotationID/$1");
}

function loadLibrary({ userID, username, displayName }) {
  const link = libraryLink.exec(location.pathname);
  if (link) {
    const [, kind, id, resource = ""] = link;
    if (kind === "users" && id !== String(userID)) {
      signOutButton.hidden = false;
      document.getElementById("zotero-web-library").textContent =
        "Sign in with the account that owns this library.";
      return;
    }
    const root = kind === "users" ? "/" + host.settings.userSlug : "/groups/" + id + "/library";
    history.replaceState(null, "", root + clientPath(resource || "/library"));
  }
  installFetch();
  const groups = sessionStorage.getItem("includeUserGroups");
  const streaming = host.streaming && sessionStorage.getItem("disableStreaming") !== "true";
  document.getElementById("zotero-web-library-config").textContent = JSON.stringify({
    ...host.settings,
    apiKey: placeholderKey,
    apiConfig: { apiAuthorityPart: api.host, apiScheme: api.protocol.slice(0, -1) },
    streamingApiUrl: streaming ? streamUrl : "",
    userId: String(userID),
    libraries: {
      includeMyLibrary: false,
      includeUserGroups: groups === null ? host.includeUserGroups : groups === "true",
      include: [{
        key: "u" + userID,
        name: "My Library",
        slug: host.settings.userSlug,
        isMyLibrary: true,
        isExternal: false,
        isPublic: false,
        isReadOnly: false,
        isFileUploadAllowed: true,
      }],
    },
  });
  const name = displayName || username;
  const account = { label: "Account", href: api.origin + "/xotero/account" };
  const leave = { label: "Sign out", href: signOutLink };
  document.getElementById("zotero-web-library-menu-config").textContent = JSON.stringify({
    desktop: [{ label: name, truncate: true, dropdown: true, entries: [account, leave] }],
    mobile: [{ label: name, href: account.href }, leave],
  });
  const bundle = document.createElement("script");
  bundle.src = "/static/web-library/zotero-web-library.js";
  document.body.append(bundle);
}

async function boot() {
  const params = new URLSearchParams(location.search);
  if (params.has("code") || params.has("state")) {
    if (!(await finishSignIn(params))) return;
  } else if (sessionStorage.getItem(noticeKey)) {
    show(notices[sessionStorage.getItem(noticeKey)] ?? notices.ended);
    return;
  } else if (!storedRefresh()) {
    await startSignIn();
    return;
  } else if (!(await renew(undefined))) {
    return;
  }
  const current = await apiFetch(api.origin + "/keys/current", { cache: "no-store" });
  if (!current.ok) {
    throw new Error(`${current.status} for /keys/current`);
  }
  loadLibrary(await current.json());
}

await boot();
