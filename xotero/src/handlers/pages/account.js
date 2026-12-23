"use strict";

const redirectUri = location.origin + "/v1/account";
const refreshKey = "xotero.account.refreshToken";
const signInKey = "xotero.account.signIn";
const notices = {
  start: "Sign in to see your sessions and API keys.",
  "signed-out": "You are signed out.",
  ended: "Your session has ended. Sign in again to continue.",
  refused: "The sign-in did not complete. Sign in again.",
  revoked: "You revoked the session of this page. You are signed out.",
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

let session = null;
let renewal = null;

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
  sessionRows.replaceChildren();
  keyRows.replaceChildren();
  for (const form of [createForm, passwordForm]) {
    form.reset();
  }
  dateField.hidden = true;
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
  const challenge = response.headers.get("WWW-Authenticate") ?? "";
  if (response.status !== 401 || !challenge.includes("invalid_token") || !(await renew(used))) {
    return response;
  }
  return send(path, authorized(init));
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

function cell(text) {
  const td = document.createElement("td");
  td.textContent = text;
  return td;
}

function revokeButton(label, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Revoke";
  button.setAttribute("aria-label", label);
  button.addEventListener("click", action);
  return button;
}

function sessionRow(entry) {
  const signed = when(entry.createdAt);
  const control = document.createElement("td");
  if (entry.current) {
    const mark = document.createElement("strong");
    mark.textContent = "This page";
    control.append(mark, " ");
  }
  const label = entry.current
    ? `Revoke the session of this page, signed in ${signed}`
    : `Revoke the session signed in ${signed}`;
  control.append(revokeButton(label, () => guarded(sessionsMessage, () => revokeSession(entry))));
  const row = document.createElement("tr");
  row.append(cell(signed), cell(when(entry.expiresAt)), cell(entry.remember ? "Yes" : "No"), control);
  return row;
}

async function loadSessions() {
  const response = await call("/v1/me/sessions");
  if (!session) {
    return;
  }
  if (!response.ok) {
    say(sessionsMessage, await reason(response, "xotero could not list the sessions."), true);
    return;
  }
  sessionRows.replaceChildren(
    ...(await response.json()).filter((entry) => !entry.copyOrder).map(sessionRow),
  );
}

async function revokeSession(entry) {
  const response = await call("/v1/me/sessions/" + encodeURIComponent(entry.id), {
    method: "DELETE",
  });
  if (!session) {
    return;
  }
  if (response.status !== 204 && response.status !== 404) {
    say(sessionsMessage, await reason(response, "xotero could not revoke the session."), true);
    return;
  }
  if (entry.current) {
    end("revoked");
    return;
  }
  say(sessionsMessage, `The session signed in ${when(entry.createdAt)} is revoked.`);
  await loadSessions();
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

function keyRow(key, known) {
  const control = document.createElement("td");
  if (key.revokedAt) {
    control.textContent = "Revoked " + when(key.revokedAt);
  } else if (key.expiresAt && Date.parse(key.expiresAt) <= Date.now()) {
    control.textContent = "Expired";
  } else {
    control.append(
      revokeButton(`Revoke the key ${key.name}`, () => guarded(keysMessage, () => revokeKey(key))),
    );
  }
  const row = document.createElement("tr");
  row.append(
    cell(key.name),
    cell(describe(key.libraries, known)),
    cell(when(key.createdAt)),
    cell(when(key.expiresAt)),
    control,
  );
  return row;
}

async function loadKeys() {
  const response = await call("/v1/me/keys");
  if (!session) {
    return;
  }
  if (!response.ok) {
    say(keysMessage, await reason(response, "xotero could not list the API keys."), true);
    return;
  }
  const keys = await response.json();
  const known = (await reachable()) ?? [];
  keyRows.replaceChildren(...keys.map((key) => keyRow(key, known)));
  noKeys.hidden = keys.length > 0;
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
  say(keysMessage, `The key ${key.name} is revoked.`);
  await loadKeys();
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
