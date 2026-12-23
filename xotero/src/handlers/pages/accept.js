"use strict";

document.addEventListener("DOMContentLoaded", () => {
  const token = location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
  const form = document.getElementById("accept");
  const message = document.getElementById("message");
  if (!token) {
    document.getElementById("missing").hidden = false;
    return;
  }
  form.hidden = false;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const password = form.elements.password.value;
    if (password !== form.elements.confirmation.value) {
      message.textContent = "The two passwords are not the same.";
      return;
    }
    message.textContent = "";
    let response;
    try {
      response = await fetch("/v1/auth/accept", {
        method: "POST",
        headers: { "content-type": "application/json", "xotero-client": "1" },
        body: JSON.stringify({ token, password }),
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
    } catch {
      message.textContent = "xotero could not be reached. Try again.";
      return;
    }
    if (response.status === 204) {
      form.reset();
      form.hidden = true;
      document.getElementById("done").hidden = false;
      return;
    }
    let reason = "xotero could not set the password. Try again later.";
    try {
      const body = await response.json();
      if (typeof body.error === "string") {
        reason = body.error;
      }
    } catch {}
    message.textContent = reason;
  });
});
