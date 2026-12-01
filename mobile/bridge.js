/**
 * Android bridge, loaded before app.js on every authenticated page.
 *
 * The native bootstrap URL carries a one-time `androidSession` token. It lives
 * only in this closure: the query is removed with history.replaceState before
 * app.js runs, and nothing is written to window, local/session storage or any
 * asset URL. A later reload has no token, so the same API authenticates with
 * the HttpOnly SameSite=Strict session cookie set by the bootstrap response.
 *
 * The exposed surface is intentionally identical to the shared-library part of
 * the desktop preload. Local models, transcription and translation are not
 * available on Android.
 */
(() => {
  "use strict";

  if (window.ecouteAndroid && typeof window.ecouteAndroid === "object") return;

  const location = window.location;
  const parameters = new URLSearchParams(location.search);
  const rawToken = parameters.get("androidSession");
  const bootstrapToken = rawToken && /^[0-9a-f]{64}$/i.test(rawToken) ? rawToken : null;

  // Strip the bootstrap token before app.js starts, keeping any other query.
  if (rawToken !== null) {
    parameters.delete("androidSession");
    const query = parameters.toString();
    try {
      window.history.replaceState(
        window.history.state,
        "",
        location.pathname + (query ? `?${query}` : "") + location.hash,
      );
    } catch {
      // A read-only location still leaves the token confined to this closure.
    }
  }

  const endpoint = "/android/rpc";

  async function rpc(method, params) {
    const headers = {
      "Content-Type": "application/json",
      "X-Ecoute-Android-Client": "1",
    };
    if (bootstrapToken) headers["X-Ecoute-Android"] = bootstrapToken;
    let response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ method, params: params === undefined ? null : params }),
        credentials: "same-origin",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
    } catch {
      throw new Error("安卓客户端连接中断，请重新打开应用。");
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok || !payload || payload.ok !== true) {
      const message = payload && typeof payload.error === "string" && payload.error
        ? payload.error
        : `安卓客户端请求失败（HTTP ${response.status}）。`;
      throw new Error(message);
    }
    return payload.result;
  }

  const api = Object.freeze({
    getTranscript: (id) => rpc("getTranscript", id),
    getTranscriptAudio: (id, revision) => rpc("getTranscriptAudio", { id, revision }),
    saveTranscript: (record) => rpc("saveTranscript", record),
    updateTranscript: (record) => rpc("updateTranscript", record),
    getWebdavSettings: () => rpc("getWebdavSettings"),
    setWebdavSettings: (settings) => rpc("setWebdavSettings", settings),
    testWebdav: () => rpc("testWebdav"),
    syncWebdav: (activity) => rpc("syncWebdav", activity),
    translationParagraphs: (input) => rpc("translationParagraphs", input),
    listDownloadedPodcasts: () => rpc("listDownloadedPodcasts"),
    downloadPodcast: (episode) => rpc("downloadPodcast", episode),
    listCloudPodcasts: () => rpc("listCloudPodcasts"),
    uploadDownloadedPodcast: (id) => rpc("uploadDownloadedPodcast", id),
    downloadCloudPodcast: (id) => rpc("downloadCloudPodcast", id),
    deleteCloudPodcast: (id) => rpc("deleteCloudPodcast", id),
    deleteDownloadedPodcast: (id) => rpc("deleteDownloadedPodcast", id),
    getUpdateInfo: () => rpc("getUpdateInfo"),
    checkForUpdates: () => rpc("checkForUpdates"),
  });

  Object.defineProperty(window, "ecouteAndroid", {
    value: api,
    enumerable: false,
    configurable: false,
    writable: false,
  });
})();
