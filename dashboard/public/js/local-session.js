"use strict";
// Compatibility layer for the recovered research pages. Capability stays in memory.
(() => {
  const originalFetch = window.fetch.bind(window);
  let csrfPromise;
  window.fetch = async (input, init = {}) => {
    const url = new URL(
      input instanceof Request ? input.url : input,
      location.href,
    );
    const method = String(
      init.method || (input instanceof Request ? input.method : "GET"),
    ).toUpperCase();
    if (
      url.origin !== location.origin ||
      !url.pathname.startsWith("/api/") ||
      ["GET", "HEAD", "OPTIONS"].includes(method)
    )
      return originalFetch(input, init);
    csrfPromise ||= originalFetch("/api/decision/session", {
      cache: "no-store",
    }).then(async (response) => {
      const body = await response.json();
      if (!body.ok) {
        csrfPromise = null;
        throw new Error(
          body.error?.message || "请先打开工作台首页建立本机会话",
        );
      }
      return body.data.csrfToken;
    });
    const headers = new Headers(
      init.headers || (input instanceof Request ? input.headers : {}),
    );
    headers.set("X-CSRF-Token", await csrfPromise);
    if (!headers.has("Idempotency-Key"))
      headers.set("Idempotency-Key", crypto.randomUUID());
    return originalFetch(input, { ...init, headers });
  };
})();
