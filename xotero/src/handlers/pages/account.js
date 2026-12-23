"use strict";

const redirectUri = location.origin + "/v1/account";
const refreshKey = "xotero.account.refreshToken";
const signInKey = "xotero.account.signIn";
const notices = {
  start: "Sign in to see your devices and API keys.",
  "signed-out": "You are signed out.",
  ended: "Your session has ended. Sign in again to continue.",
  refused: "The sign-in did not complete. Sign in again.",
  revoked: "You ended the session of this page. You are signed out.",
  password: "Your password is changed and every session has ended, this one too. " +
    "Sign in with the new password.",
};
const unreachable = "xotero could not be reached. Try again.";
const periods = {
  "30d": (at) => at.setDate(at.getDate() + 30),
  "3m": (at) => at.setMonth(at.getMonth() + 3),
  "6m": (at) => at.setMonth(at.getMonth() + 6),
  "1y": (at) => at.setFullYear(at.getFullYear() + 1),
};
const moment = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

const element = (id) => document.getElementById(id);
const notice = element("notice");
const signedOut = element("signed-out");
const signedIn = element("signed-in");
const signInButton = element("sign-in");
const sessionRows = element("sessions");
const sessionsMessage = element("sessions-message");
const keyRows = element("keys");
const noKeys = element("no-keys");
const keysMessage = element("keys-message");
const newKey = element("new-key");
const newKeyValue = element("new-key-value");
const createForm = element("create-key");
const dateField = element("key-date-field");
const passwordForm = element("change-password");
const passwordMessage = element("password-message");
const passwordChanged = element("password-changed");
const orderDialog = element("order");
const orderForm = element("order-form");
const orderGive = element("order-give");

let session = null;
let renewal = null;
let ordering = null;
const ended = new Map();

function say(target, text, error = false) {
  target.textContent = text;
  target.classList.toggle("error", error);
}

function when(text) {
  return text ? moment.format(new Date(text)) : "Never";
}

function send(path, init = {}) {
  const headers = new Headers(init.headers);
  headers.set("Xotero-Client", "1");
  return fetch(path, {
    credentials: "omit",
    ...init,
    headers,
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
}

function postJson(path, body) {
  return send(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function forgetNewKey() {
  newKeyValue.value = "";
  newKey.hidden = true;
}

function end(kind) {
  clearTimeout(session?.timer);
  session = null;
  sessionStorage.removeItem(refreshKey);
  forgetNewKey();
  orderDialog.close();
  ended.clear();
  sessionRows.replaceChildren();
  keyRows.replaceChildren();
  for (const form of [createForm, passwordForm]) {
    form.reset();
  }
  dateField.hidden = true;
  passwordChanged.hidden = true;
  signedIn.hidden = true;
  signedOut.hidden = false;
  say(notice, notices[kind]);
  if (kind !== "start") {
    signInButton.focus();
  }
}

function keep(answer) {
  clearTimeout(session?.timer);
  sessionStorage.setItem(refreshKey, answer.refreshToken);
  const access = answer.accessToken;
  const delay = Math.max(answer.accessTokenExpiresIn - 60, 10) * 1000;
  session = {
    access,
    refresh: answer.refreshToken,
    timer: setTimeout(() => renew(access).catch(() => {}), delay),
  };
}

async function refresh() {
  const token = sessionStorage.getItem(refreshKey);
  if (!token) {
    end("ended");
    return false;
  }
  const response = await postJson("/v1/auth/refresh", { refreshToken: token });
  if (!response.ok) {
    end("ended");
    return false;
  }
  keep(await response.json());
  return true;
}

function renew(used) {
  if (session?.access !== used) {
    return Promise.resolve(session !== null);
  }
  renewal ??= refresh().finally(() => {
    renewal = null;
  });
  return renewal;
}

function authorized(init) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", "Bearer " + session?.access);
  return { ...init, headers };
}

async function call(path, init = {}) {
  const used = session?.access;
  const response = await send(path, authorized(init));
  if (response.status !== 401 || !(await renew(used))) {
    return response;
  }
  const repeated = await send(path, authorized(init));
  if (repeated.status === 401) {
    end("ended");
  }
  return repeated;
}

async function reason(response, fallback) {
  try {
    const body = await response.json();
    if (typeof body.error === "string") {
      return body.error;
    }
  } catch {}
  return fallback;
}

async function guarded(target, action) {
  try {
    await action();
  } catch {
    if (session) {
      say(target, unreachable, true);
    }
  }
}

function make(tag, properties = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

function facts(pairs) {
  const rows = pairs.map(([name, value]) =>
    make("div", {}, make("dt", {}, name), make("dd", {}, value)));
  return make("dl", {}, ...rows);
}

function action(label, about, run, className = "") {
  const button = make("button", { type: "button", className }, label);
  button.setAttribute("aria-label", `${label}: ${about}`);
  button.addEventListener("click", run);
  return button;
}

function focusEntry(id, message) {
  (element("entry-" + id) ?? message).focus();
}

function deviceName(entry) {
  return entry.device ?? "Unknown device";
}

const states = {
  ended: "The session is ended. A copy can still be on the device. " +
    "You can order it deleted until you leave this page or sign in again on any device.",
  pending: "The session is ended. The order to delete the copy waits until the device connects. " +
    "Reload this page to see whether it has.",
  delivered: "The session is ended. The device has received the order to delete its copy.",
};

function sessionEntry(entry) {
  const about = `${deviceName(entry)}, signed in ${when(entry.createdAt)}`;
  const state = entry.copyOrder ?? (ended.has(entry.id) ? "ended" : "live");
  const name = make("h3", {}, deviceName(entry));
  if (entry.current) {
    name.append(" ", make("span", { className: "mark" }, "This page"));
  }
  const shown = [
    ["Signed in", when(entry.createdAt)],
    ["Last used", when(entry.lastUsedAt)],
  ];
  const actions = make("div", { className: "actions" });
  const act = (run) => () => guarded(sessionsMessage, () => run(entry));
  if (state === "live") {
    shown.push(
      ["Session ends", when(entry.expiresAt)],
      ["Copy on the device", entry.remember ? "Possible" : "None"],
    );
    actions.append(action("End session", about, act(endSession)));
  }
  if (state === "ended" || (state === "live" && entry.remember && !entry.current)) {
    actions.append(action("Delete copy\u2026", about, () => askOrder(entry), "danger"));
  }
  if (state === "pending") {
    actions.append(action("Withdraw the order", about, act(withdrawOrder)));
  }
  const item = make("li", { id: "entry-" + entry.id, tabIndex: -1 }, name, facts(shown));
  if (states[state]) {
    item.append(make("p", {}, states[state]));
  }
  if (actions.hasChildNodes()) {
    item.append(actions);
  }
  return item;
}

async function loadSessions() {
  const response = await call("/v1/me/sessions");
  if (!session) {
    return false;
  }
  if (!response.ok) {
    say(sessionsMessage, await reason(response, "xotero could not list the sessions."), true);
    return false;
  }
  const listed = await response.json();
  for (const entry of listed) {
    ended.delete(entry.id);
  }
  const entries = [...listed, ...ended.values()].sort((one, other) =>
    other.current - one.current || Date.parse(other.lastUsedAt) - Date.parse(one.lastUsedAt));
  sessionRows.replaceChildren(...entries.map(sessionEntry));
  return true;
}

async function settled(response, entry, done, failed, accepted = [204]) {
  if (!session) {
    return;
  }
  const succeeded = accepted.includes(response.status);
  const gone = !succeeded && response.status === 404;
  const text = succeeded ? done
    : gone ? "xotero no longer has this session, so nothing was changed."
    : await reason(response, failed);
  if (gone) {
    ended.delete(entry.id);
  }
  if (await loadSessions()) {
    say(sessionsMessage, text, !succeeded);
    focusEntry(entry.id, sessionsMessage);
  }
}

const sessionPath = (entry) => "/v1/me/sessions/" + encodeURIComponent(entry.id);

async function endSession(entry) {
  const response = await call(sessionPath(entry), { method: "DELETE" });
  if (response.status === 204 && entry.current) {
    end("revoked");
    return;
  }
  if (response.status === 204 && entry.remember) {
    ended.set(entry.id, entry);
  }
  await settled(response, entry, `The session of ${deviceName(entry)} is ended.`,
    "xotero could not end the session.");
}

function askOrder(entry) {
  ordering = entry;
  orderForm.reset();
  orderGive.disabled = true;
  element("order-heading").textContent = `Delete the copy on ${deviceName(entry)}?`;
  element("order-device").textContent =
    `This device signed in on ${when(entry.createdAt)} and was last used on ${when(entry.lastUsedAt)}.`;
  orderDialog.showModal();
}

async function giveOrder(entry) {
  const response = await call(sessionPath(entry) + "?copy=delete", { method: "DELETE" });
  await settled(response, entry, `The order to delete the copy on ${deviceName(entry)} is given.`,
    "xotero could not give the order.");
}

async function withdrawOrder(entry) {
  const response = await call(sessionPath(entry) + "/copy-order", { method: "DELETE" });
  const withdrawn = [204, 404];
  if (withdrawn.includes(response.status)) {
    ended.set(entry.id, { ...entry, copyOrder: undefined });
  }
  await settled(response, entry, `The order for ${deviceName(entry)} is withdrawn. The copy stays.`,
    "xotero could not withdraw the order.", withdrawn);
}

async function reachable() {
  const response = await call("/v1/libraries");
  return response.ok ? (await response.json()).libraries : null;
}

function describe(scopes, known) {
  const lines = scopes.map((scope) => {
    const found = known.find((entry) => entry.id === scope.library);
    const name = found?.kind === "personal" ? "Personal library" : `Group library ${scope.library}`;
    const extra = [scope.write && "write", scope.files && "files"];
    return [`${name}: read`, ...extra.filter(Boolean)].join(", ");
  });
  return lines.length ? lines.join(". ") : "No access";
}

function keyEntry(key, known) {
  const shown = [
    ["Access", describe(key.libraries, known)],
    ["Created", when(key.createdAt)],
    ["Last used", when(key.lastUsedAt)],
  ];
  const expired = key.expiresAt && Date.parse(key.expiresAt) <= Date.now();
  shown.push(key.revokedAt ? ["Revoked", when(key.revokedAt)]
    : [expired ? "Expired" : "Expires", when(key.expiresAt)]);
  const item = make("li", { id: "entry-" + key.id, tabIndex: -1 },
    make("h3", {}, key.name), facts(shown));
  if (!key.revokedAt && !expired) {
    const revoke = () => guarded(keysMessage, () => revokeKey(key));
    item.append(make("div", { className: "actions" }, action("Revoke", key.name, revoke)));
  }
  return item;
}

async function loadKeys() {
  const response = await call("/v1/me/keys");
  if (!session) {
    return false;
  }
  if (!response.ok) {
    say(keysMessage, await reason(response, "xotero could not list the API keys."), true);
    return false;
  }
  const keys = await response.json();
  const known = (await reachable()) ?? [];
  keyRows.replaceChildren(...keys.map((key) => keyEntry(key, known)));
  noKeys.hidden = keys.length > 0;
  return true;
}

async function revokeKey(key) {
  const response = await call("/v1/me/keys/" + encodeURIComponent(key.id), {
    method: "DELETE",
  });
  if (!session) {
    return;
  }
  if (response.status !== 204) {
    say(keysMessage, await reason(response, "xotero could not revoke the key."), true);
    return;
  }
  if (await loadKeys()) {
    say(keysMessage, `The key ${key.name} is revoked.`);
    focusEntry(key.id, keysMessage);
  }
}

function expiry(choice, date) {
  if (choice === "7d") {
    return undefined;
  }
  if (choice === "never") {
    return null;
  }
  if (choice === "date") {
    const end = new Date(date + "T23:59:59");
    return Number.isNaN(end.getTime()) || end <= new Date() ? false : end.toISOString();
  }
  const at = new Date();
  periods[choice](at);
  return at.toISOString();
}

async function createKey() {
  const fields = createForm.elements;
  const library = fields.library.value;
  const groups = fields.groups.value;
  const expiresAt = expiry(fields.expiry.value, fields.date.value);
  if (expiresAt === false) {
    say(keysMessage, "Choose an expiry date after today.", true);
    return;
  }
  const known = await reachable();
  if (!session) {
    return;
  }
  if (!known) {
    say(keysMessage, "xotero could not list your libraries.", true);
    return;
  }
  const chosen = { personal: library, group: groups };
  const body = {
    name: fields.name.value,
    libraries: known
      .filter((entry) => chosen[entry.kind] !== "none")
      .map((entry) => ({
        library: entry.id,
        write: chosen[entry.kind] === "write",
        files: fields.files.checked,
      })),
  };
  if (expiresAt !== undefined) {
    body.expiresAt = expiresAt;
  }
  const response = await call("/v1/me/keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!session) {
    return;
  }
  if (response.status !== 201) {
    say(keysMessage, await reason(response, "xotero did not create the key."), true);
    return;
  }
  const created = await response.json();
  createForm.reset();
  dateField.hidden = true;
  newKeyValue.value = created.token;
  newKey.hidden = false;
  newKeyValue.focus();
  newKeyValue.select();
  say(keysMessage, `The key ${created.name} is created.`);
  await loadKeys();
}

async function loadPassword() {
  const response = await call("/v1/me/password");
  if (!session || !response.ok) {
    return;
  }
  const { changedAt } = await response.json();
  passwordChanged.textContent = `You last changed your password on ${when(changedAt)}.`;
  passwordChanged.hidden = false;
}

async function changePassword() {
  const fields = passwordForm.elements;
  if (fields.replacement.value !== fields.repeat.value) {
    say(passwordMessage, "The two new passwords are not the same.", true);
    return;
  }
  const response = await call("/v1/me/password", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      currentPassword: fields.current.value,
      newPassword: fields.replacement.value,
    }),
  });
  if (!session) {
    return;
  }
  if (response.status !== 204) {
    say(passwordMessage, await reason(response, "xotero did not change the password."), true);
    if (response.status === 403) {
      fields.current.focus();
      fields.current.select();
    }
    return;
  }
  end("password");
}

async function signOut() {
  const refresh = session?.refresh;
  try {
    if (refresh) {
      await postJson("/v1/auth/logout", { refreshToken: refresh });
    }
  } finally {
    end("signed-out");
  }
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function startSignIn() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  sessionStorage.setItem(signInKey, JSON.stringify({ verifier, state }));
  const authorize = new URL("/v1/auth/authorize", location.origin);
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
  history.replaceState(null, "", location.pathname);
  const code = params.get("code");
  if (!pending || !code || params.get("state") !== pending.state) {
    end("refused");
    return false;
  }
  const response = await send("/v1/auth/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: pending.verifier,
      redirect_uri: redirectUri,
    }),
  });
  if (!response.ok) {
    end("refused");
    return false;
  }
  keep(await response.json());
  return true;
}

async function showAccount() {
  say(notice, "");
  signedOut.hidden = true;
  signedIn.hidden = false;
  await Promise.all([
    guarded(sessionsMessage, loadSessions),
    guarded(keysMessage, loadKeys),
    guarded(passwordMessage, loadPassword),
  ]);
}

async function boot() {
  const params = new URLSearchParams(location.search);
  if (params.has("code") || params.has("state")) {
    if (!(await finishSignIn(params))) {
      return;
    }
  } else if (!sessionStorage.getItem(refreshKey)) {
    end("start");
    return;
  } else if (!(await renew(undefined))) {
    return;
  }
  await showAccount();
}

signInButton.addEventListener("click", () => {
  startSignIn().catch(() => say(notice, unreachable, true));
});
element("sign-out").addEventListener("click", () => {
  signOut().catch(() => {});
});
element("order-sure").addEventListener("change", (event) => {
  orderGive.disabled = !event.target.checked;
});
element("order-cancel").addEventListener("click", () => orderDialog.close());
orderForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const entry = ordering;
  orderDialog.close();
  guarded(sessionsMessage, () => giveOrder(entry));
});
element("new-key-done").addEventListener("click", forgetNewKey);
element("key-expiry").addEventListener("change", (event) => {
  dateField.hidden = event.target.value !== "date";
  createForm.elements.date.required = !dateField.hidden;
});
createForm.addEventListener("submit", (event) => {
  event.preventDefault();
  guarded(keysMessage, createKey);
});
passwordForm.addEventListener("submit", (event) => {
  event.preventDefault();
  guarded(passwordMessage, changePassword);
});

boot().catch(() => {
  signedOut.hidden = false;
  say(notice, unreachable, true);
});
