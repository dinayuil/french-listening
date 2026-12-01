(() => {
  "use strict";

  /* ------------------------------------------------------------------
     Constants and seed data
     ------------------------------------------------------------------ */

  const STORAGE = {
    subscriptions: "ecoute.subscriptions.v1",
    videos: "ecoute.videos.v1",
    captions: "ecoute.captions.v1",
    checkins: "ecoute.checkins.v1",
    preferences: "ecoute.preferences.v1",
    listeningHistory: "ecoute.listeningHistory.v1",
    lastPlayback: "ecoute.last-playback.v1",
    desktopModel: "ecoute.desktop.model.v1",
    desktopTranslationModel: "ecoute.desktop.translation-model.v1",
    webdavActivity: "ecoute.webdav.activity.v1",
    updateLastCheck: "ecoute.update.last-check.v1",
    updateSeenTag: "ecoute.update.seen-tag.v1",
  };

  const SUPPORTED_TRANSLATION_MODELS = new Set(["hymt-7b", "hymt-1.8b"]);

  const DEFAULT_SUBSCRIPTIONS = [
    {
      id: "sub-le-crayon",
      name: "Le Crayon",
      url: "https://feeds.acast.com/public/shows/6929ae46a443330de9a91585",
    },
    {
      id: "sub-hugo",
      name: "HugoDécrypte - Actus et interviews",
      url: "https://feeds.acast.com/public/shows/95497e34-ecc2-596a-b910-bb3342918621",
    },
  ];

  const READ_INTERVAL_MS = 3500;
  const FEED_TIMEOUT_MS = 30000;
  const FEED_SLOW_MS = 9000;
  const TRANSCRIPT_TIMEOUT_MS = 25000;
  const TRANSCRIPT_SLOW_MS = 9000;
  const VIDEO_SLOW_MS = 6500;
  const UPDATE_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
  const UPDATE_CHECK_START_DELAY_MS = 4000;
  const UPDATE_CHECK_RETRY_GAP_MS = 60000;
  const YT_API_TIMEOUT_MS = 15000;
  const YOUTUBE_ORIGIN = "https://www.youtube.com";
  const EPISODE_BATCH = 20;
  const RATES = [0.75, 1, 1.25, 1.5];
  const MAX_CAPTION_BYTES = 4 * 1024 * 1024;
  const LISTENING_HISTORY_LIMIT = 2000;
  const LISTENING_HISTORY_MIN_SECONDS = 1;
  const LISTENING_HISTORY_WRITE_MS = 5000;
  const LISTENING_HISTORY_MAX_STEP_SECONDS = 2.5;
  const HISTORY_URL_MAX_LENGTH = 8192;
  const HISTORY_TRANSCRIPT_LIMIT = 12;
  const HISTORY_EPISODE_ID_MAX = 300;
  const HISTORY_PRACTICE_KEY_MAX = 16384;
  const HISTORY_REVISION_LIMIT = 8640000000000000;
  const HISTORY_SYNC_INTERVAL_MS = 60000;
  const HISTORY_SYNC_FIRST_MS = 1200;
  const WEBDAV_STARTUP_SYNC_MS = 600;
  const ROUTES = ["today", "history", "downloads", "subscriptions", "checkin"];
  const PLATFORM = Object.freeze({
    web: "web",
    desktop: "desktop",
    android: "android",
  });

  const demo = Object.freeze({
    kind: "audio",
    key: "demo:une-nouvelle-vie-pour-les-livres",
    id: "demo",
    isDemo: true,
    title: "Une nouvelle vie pour les livres",
    source: "Atelier d’écoute",
    description:
      "一段约五十三秒的法语示范，配有同步字幕。卡米耶和弟弟走进街角的二手书店，让旧书重新遇见读者。",
    cover: "/demo-cover.webp",
    audioUrl: "/demo-fr.mp3",
    link: null,
    durationSeconds: 53,
    publishedAt: null,
    transcripts: [{ url: "/demo-fr.vtt", type: "vtt", language: "fr" }],
  });

  const state = {
    view: null,
    platform: PLATFORM.web,
    subscriptions: [],
    feeds: new Map(),
    videos: [],
    captions: {},
    checkins: new Set(),
    preferences: {
      rate: 1,
      captionsVisible: true,
      followTranscript: true,
    },
    active: demo,
    activeOrigin: "demo",
    recommendation: null,
    transcriptRecords: new Map(),
    activeFeedId: null,
    episodeLimits: new Map(),
    calendarCursor: startOfMonth(new Date()),
    editingSubscriptionId: null,
    captionTarget: null,
    listeningHistory: [],
    storageOk: true,
    storageWarningShown: false,
    pendingPracticeFocus: false,
    downloads: {
      available: false,
      loaded: false,
      loading: false,
      error: "",
      items: [],
      byId: new Map(),
      request: null,
      busy: new Set(),
      deleting: new Set(),
      uploading: new Set(),
      version: 0,
      activationToken: 0,
      tab: "local",
      cloud: {
        available: false,
        loaded: false,
        loading: false,
        configured: false,
        error: "",
        items: [],
        byId: new Map(),
        request: null,
        loadToken: 0,
        version: 0,
        stale: false,
        busy: new Set(),
        deleting: new Set(),
      },
    },
    youtube: {
      token: 0,
      player: null,
      mode: "idle",
      pollTimer: null,
      slowTimer: null,
      readyTimer: null,
      fallbackFrame: null,
      fallbackTime: 0,
      fallbackPlaying: false,
      practiceKey: null,
      frame: null,
    },
    desktop: {
      available: false,
      taskProgressOff: null,
      models: [],
      modelsStatus: "idle",
      modelsError: "",
      modelsRequest: null,
      selectedModelId: "",
      downloadingModelId: "",
      downloadError: "",
      lookups: new Map(),
      lookupTokens: new Map(),
      audioLookups: new Map(),
      saved: new Map(),
      drafts: new Map(),
      ignoredSaved: new Set(),
      cancelPromise: null,
      generation: {
        token: 0,
        status: "idle",
        practiceKey: "",
        desktopId: "",
        requestId: "",
        progress: null,
        error: "",
        startedAt: 0,
        chooseFile: false,
      },
      preview: null,
      bilingualModes: new Map(),
      editorToken: 0,
      editor: null,
      translation: {
        models: [],
        modelsStatus: "idle",
        modelsError: "",
        modelsRequest: null,
        selectedModelId: "",
        downloadingModelId: "",
        downloadError: "",
        jobToken: 0,
        requestId: "",
        progress: null,
        status: "idle",
        error: "",
      },
      activity: {
        loaded: false,
        checkins: new Map(),
        subscriptions: new Map(),
      },
      webdav: {
        loaded: false,
        loading: false,
        loadPromise: null,
        settings: null,
        error: "",
        status: "",
        busy: "",
        pendingAutoSync: false,
        historySyncTimer: null,
        historyLastSyncedAt: 0,
        initialSyncScheduled: false,
        lastSync: null,
      },
      updates: {
        supported: false,
        info: null,
        infoStatus: "idle",
        latest: null,
        updateAvailable: false,
        status: "idle",
        error: "",
        lastCheckAt: 0,
        lastAttemptAt: 0,
        retryOnReconnect: false,
        seenTag: "",
        timer: null,
        requestToken: 0,
      },
    },
  };

  let dom = {};
  let audio = null;
  let toastTimer = null;
  let confirmResolver = null;
  let ytApiPromise = null;
  let lastActiveCueIndex = -1;

  const audioState = {
    key: null,
    status: "",
    statusKind: "",
    slowTimer: null,
    loadingSlow: false,
  };

  const listeningSession = {
    practice: null,
    key: "",
    playing: false,
    evidence: 0,
    lastSaveEvidence: 0,
    lastTime: 0,
    duration: null,
    recordedAt: 0,
    pendingSeek: false,
  };

  let pendingListeningResume = null;
  // Set when a source swap happens mid-playback, so the resume seek and the
  // play call both land on the new source instead of restarting the episode.
  let resumePlaybackAfterAudioSwap = "";
  let lastPlayback = null;
  let lastPlaybackSavedAt = 0;
  let systemMediaKey = "";
  let systemMediaUpdatedAt = 0;

  /* ------------------------------------------------------------------
     Small utilities
     ------------------------------------------------------------------ */

  function $(selector, root = document) {
    return root.querySelector(selector);
  }

  function $all(selector, root = document) {
    return Array.from(root.querySelectorAll(selector));
  }

  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (value === undefined || value === null || value === false) continue;
        if (key === "class") {
          node.className = value;
        } else if (key === "text") {
          node.textContent = value;
        } else if (key === "dataset") {
          for (const [dataKey, dataValue] of Object.entries(value)) {
            if (dataValue !== undefined && dataValue !== null && dataValue !== false) {
              node.dataset[dataKey] = String(dataValue);
            }
          }
        } else if (key.startsWith("on") && typeof value === "function") {
          node.addEventListener(key.slice(2).toLowerCase(), value);
        } else if (value === true) {
          node.setAttribute(key, "");
        } else {
          node.setAttribute(key, String(value));
        }
      }
    }
    const append = (child) => {
      if (child === null || child === undefined || child === false) return;
      if (Array.isArray(child)) {
        child.forEach(append);
      } else if (child instanceof Node) {
        node.appendChild(child);
      } else {
        node.appendChild(document.createTextNode(String(child)));
      }
    };
    children.forEach(append);
    return node;
  }

  function icon(name, className = "") {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", `icon${className ? ` ${className}` : ""}`);
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", `#i-${name}`);
    svg.appendChild(use);
    return svg;
  }

  function clear(node) {
    if (node) node.replaceChildren();
  }

  function escapeSelectorValue(value) {
    if (window.CSS && typeof window.CSS.escape === "function") {
      return window.CSS.escape(String(value));
    }
    return String(value).replace(/["\\]/g, "\\$&");
  }

  function localDateKey(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function startOfMonth(date) {
    return new Date(date.getFullYear(), date.getMonth(), 1);
  }

  function addMonths(date, amount) {
    return new Date(date.getFullYear(), date.getMonth() + amount, 1);
  }

  function isSameMonth(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth();
  }

  function dayOrdinal(date = new Date()) {
    return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000);
  }

  function parseDate(value) {
    if (value === null || value === undefined || value === "") return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function formatLongDate(date = new Date()) {
    try {
      return new Intl.DateTimeFormat("zh-CN", {
        year: "numeric",
        month: "long",
        day: "numeric",
        weekday: "long",
      })
        .format(date)
        .replace(/(日)(星期|周)/, "$1 · $2");
    } catch {
      return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
    }
  }

  function formatShortDate(value, options = {}) {
    const date = value instanceof Date ? value : parseDate(value);
    if (!date) return "";
    const includeYear = options.includeYear === true || date.getFullYear() !== new Date().getFullYear();
    try {
      return new Intl.DateTimeFormat("zh-CN", {
        ...(includeYear ? { year: "numeric" } : {}),
        month: "long",
        day: "numeric",
      }).format(date);
    } catch {
      return includeYear
        ? `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
        : `${date.getMonth() + 1}月${date.getDate()}日`;
    }
  }

  function formatWeekday(value) {
    const date = value instanceof Date ? value : parseDate(value);
    if (!date) return "";
    try {
      return new Intl.DateTimeFormat("zh-CN", { weekday: "short" }).format(date);
    } catch {
      return "";
    }
  }

  function formatMonth(date) {
    try {
      return new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long" }).format(date);
    } catch {
      return `${date.getFullYear()}年${date.getMonth() + 1}月`;
    }
  }

  function formatTime(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0) return "--:--";
    const total = Math.floor(numeric);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (hours > 0) {
      return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
    }
    return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }

  function formatDuration(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    return formatTime(Math.ceil(numeric));
  }

  function formatBytes(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return "";
    const units = ["B", "KB", "MB", "GB"];
    let size = numeric;
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) {
      size /= 1024;
      unit += 1;
    }
    const digits = size >= 100 || unit === 0 ? 0 : size >= 10 ? 1 : 2;
    return `${size.toFixed(digits)} ${units[unit]}`;
  }

  function truncateText(value, limit = 42) {
    const text = String(value || "").trim();
    if (!text || text.length <= limit) return text;
    return `${text.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
  }

  function wellFormedText(value) {
    const text = String(value ?? "");
    if (typeof text.toWellFormed === "function") return text.toWellFormed();
    return text
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, "\uFFFD")
      .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
  }

  function clipText(value, limit) {
    const text = wellFormedText(value);
    if (text.length <= limit) return text;
    let end = limit;
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    return text.slice(0, Math.max(0, end));
  }

  function asHttpUrl(value, options = {}) {
    if (typeof value !== "string") return null;
    let raw = value.trim();
    if (!raw) return null;
    if (raw.startsWith("//")) raw = `https:${raw}`;
    try {
      const url = new URL(raw, window.location.origin);
      if (url.protocol !== "http:" && url.protocol !== "https:") return null;
      if (options.image && url.protocol === "http:") url.protocol = "https:";
      return url.href;
    } catch {
      return null;
    }
  }

  function shareableHttpUrl(value, options = {}) {
    if (typeof value !== "string") return null;
    const raw = value.trim();
    if (!/^https?:\/\//i.test(raw)) return null;
    let url;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.username = "";
    url.password = "";
    url.hash = "";
    if (options.image && url.protocol === "http:") url.protocol = "https:";
    if (url.href.length > HISTORY_URL_MAX_LENGTH) return null;
    return url.href;
  }

  function asResourceUrl(value) {
    if (typeof value !== "string") return null;
    const raw = value.trim();
    if (!raw) return null;
    if (raw.startsWith("/") && !raw.startsWith("//")) return raw;
    return asHttpUrl(raw);
  }

  function hostOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  }

  function normalizeFeedUrl(value) {
    let raw = typeof value === "string" ? value.trim() : "";
    if (!raw) throw new Error("empty");
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new Error("invalid");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("invalid");
    if (!url.hostname) throw new Error("invalid");
    return url.href;
  }

  function parseYouTubeUrl(value) {
    let raw = typeof value === "string" ? value.trim() : "";
    if (!raw) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
    let url;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");
    let id = "";
    if (host === "youtu.be") {
      id = url.pathname.split("/").filter(Boolean)[0] || "";
    } else if (
      host === "youtube.com" ||
      host === "youtube-nocookie.com" ||
      host === "music.youtube.com"
    ) {
      if (url.pathname === "/watch") {
        id = url.searchParams.get("v") || "";
      } else {
        const parts = url.pathname.split("/").filter(Boolean);
        if (["shorts", "embed", "live", "v"].includes(parts[0])) id = parts[1] || "";
      }
    }
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
    return {
      id,
      url: `https://www.youtube.com/watch?v=${id}`,
      thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    };
  }

  function cleanText(value) {
    if (typeof value !== "string") return "";
    const doc = new DOMParser().parseFromString(value, "text/html");
    return (doc.body.textContent || "")
      .replace(/\u00a0/g, " ")
      .replace(/\u200b/g, "")
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function initialOf(value) {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) return "é";
    const first = Array.from(text)[0];
    return /[a-zà-ÿ]/i.test(first) ? first.toUpperCase() : first;
  }

  function ninthOr(value, fallback) {
    const text = cleanText(value);
    return text || fallback;
  }

  function uid(prefix = "item") {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return `${prefix}-${window.crypto.randomUUID()}`;
    }
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function prefersReducedMotion() {
    return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function displayNameOfSubscription(subscription) {
    return (
      (subscription && typeof subscription.name === "string" && subscription.name.trim()) ||
      hostOf(subscription && subscription.url) ||
      "播客订阅"
    );
  }

  function displayNameOfFeed(subscription, feed) {
    return (
      (subscription && typeof subscription.name === "string" && subscription.name.trim()) ||
      (feed && typeof feed.title === "string" && feed.title.trim()) ||
      hostOf(subscription && subscription.url) ||
      "播客订阅"
    );
  }

  function sourceTitleOfPractice(practice) {
    return practice && typeof practice.source === "string" && practice.source.trim()
      ? practice.source
      : "独立节目";
  }

  function artworkForPractice(practice) {
    if (!practice) return null;
    if (practice.isDemo) return "/demo-cover.webp";
    if (practice.kind === "video" && practice.videoId) {
      return `https://i.ytimg.com/vi/${practice.videoId}/hqdefault.jpg`;
    }
    return asHttpUrl(practice.cover, { image: true });
  }

  function formatErrorForUser(kind, error) {
    if (error && error.name === "AbortError") {
      return kind === "feed"
        ? "读取超时了，请稍后再试。"
        : "读取超时了，请稍后再试。";
    }
    if (error && (error.message === "network" || error instanceof TypeError)) {
      return "暂时连接不到服务，请检查网络后重试。";
    }
    if (kind === "feed") return "这个订阅暂时无法读取，请稍后重试。";
    if (kind === "transcript") return "这条字幕暂时无法读取，请稍后重试。";
    return "暂时无法完成这个操作，请稍后重试。";
  }

  function decodeEntities(value) {
    if (!value) return "";
    try {
      const doc = new DOMParser().parseFromString(
        String(value).replace(/</g, "&lt;"),
        "text/html",
      );
      return doc.documentElement.textContent || "";
    } catch {
      return String(value);
    }
  }

  function captionPlainText(value) {
    return decodeEntities(
      String(value || "")
        .replace(/\u200b/g, "")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<[^>]*>/g, "")
        .replace(/\{\\[^}]+\}/g, "")
        .replace(/\{\\[^}]*$/g, "")
        .replace(/\u00a0/g, " ")
        .replace(/\r\n?/g, "\n"),
    )
      .split("\n")
      .map((line) => line.trim())
      .filter((line, index, lines) => line || (index > 0 && lines[index - 1]))
      .join("\n")
      .trim();
  }

  function createImageOrFallback(url, options = {}) {
    const {
      className = "",
      fallbackClass = "",
      initial = "é",
      loading = "lazy",
      alt = "",
    } = options;
    const wrap = h("div", { class: className });
    const fallback = h("span", {
      class: fallbackClass,
      "aria-hidden": "true",
      text: initial,
    });
    wrap.appendChild(fallback);
    if (url) {
      const img = h("img", {
        src: url,
        alt,
        loading,
        decoding: "async",
      });
      img.addEventListener("error", () => {
        img.remove();
      });
      wrap.appendChild(img);
    }
    return wrap;
  }

  /* ------------------------------------------------------------------
     Persistence
     ------------------------------------------------------------------ */

  function readJson(key, fallback) {
    try {
      const raw = window.localStorage.getItem(key);
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (error) {
      state.storageOk = false;
      warnStorageOnce();
      console.warn("écoute: local storage unavailable", error);
      return false;
    }
  }

  function warnStorageOnce() {
    if (state.storageWarningShown) return;
    state.storageWarningShown = true;
    window.setTimeout(() => {
      showToast("浏览器本地存储不可用，本次改动可能无法保留。", { tone: "error" });
    }, 300);
  }

  function seedSubscriptions() {
    return DEFAULT_SUBSCRIPTIONS.map((entry) => ({
      ...entry,
      addedAt: new Date().toISOString(),
    }));
  }

  function sanitizeSubscription(raw) {
    if (!raw || typeof raw !== "object") return null;
    let url;
    try {
      url = normalizeFeedUrl(raw.url);
    } catch {
      return null;
    }
    const name =
      typeof raw.name === "string" ? raw.name.trim().slice(0, 120) : "";
    return {
      id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim().slice(0, 120) : uid("sub"),
      name,
      url,
      addedAt:
        typeof raw.addedAt === "string" && parseDate(raw.addedAt)
          ? raw.addedAt
          : new Date().toISOString(),
    };
  }

  function sanitizeVideo(raw) {
    if (!raw || typeof raw !== "object") return null;
    const youtube = parseYouTubeUrl(raw.url || raw.videoId || "");
    if (!youtube) return null;
    return {
      id:
        typeof raw.id === "string" && raw.id.trim()
          ? raw.id.trim().slice(0, 120)
          : `video-${youtube.id}`,
      videoId: youtube.id,
      url: youtube.url,
      title:
        typeof raw.title === "string" ? raw.title.trim().slice(0, 160) : "",
      addedAt:
        typeof raw.addedAt === "string" && parseDate(raw.addedAt)
          ? raw.addedAt
          : new Date().toISOString(),
    };
  }

  function sanitizeImportedCaption(raw) {
    if (!raw || typeof raw !== "object") return null;
    const cues = Array.isArray(raw.cues)
      ? raw.cues
          .map((cue) => {
            if (!cue || typeof cue !== "object") return null;
            const start = Number(cue.start);
            const end = Number(cue.end);
            const text = typeof cue.text === "string" ? captionPlainText(cue.text) : "";
            if (!Number.isFinite(start) || !Number.isFinite(end) || !text) return null;
            return {
              start: Math.max(0, start),
              end: Math.max(start, end),
              text: text.slice(0, 8000),
            };
          })
          .filter(Boolean)
          .slice(0, 12000)
      : [];
    const paragraphs = Array.isArray(raw.paragraphs)
      ? raw.paragraphs
          .filter((item) => typeof item === "string")
          .map((item) => captionPlainText(item).slice(0, 20000))
          .filter(Boolean)
          .slice(0, 400)
      : [];
    if (!cues.length && !paragraphs.length) return null;
    const format = ["vtt", "srt", "text"].includes(raw.format) ? raw.format : cues.length ? "vtt" : "text";
    return {
      format,
      cues,
      paragraphs,
      name:
        typeof raw.name === "string" && raw.name.trim()
          ? raw.name.trim().slice(0, 160)
          : "导入的字幕",
      importedAt:
        typeof raw.importedAt === "string" && parseDate(raw.importedAt)
          ? raw.importedAt
          : new Date().toISOString(),
    };
  }

  function initStorage() {
    const storedSubscriptions = readJson(STORAGE.subscriptions, null);
    let subscriptions;
    if (Array.isArray(storedSubscriptions)) {
      subscriptions = storedSubscriptions.map(sanitizeSubscription).filter(Boolean);
      if (!subscriptions.length && storedSubscriptions.length > 0) {
        subscriptions = seedSubscriptions();
      }
      const seen = new Set();
      subscriptions = subscriptions.filter((subscription) => {
        if (seen.has(subscription.url)) return false;
        seen.add(subscription.url);
        return true;
      });
    } else {
      subscriptions = seedSubscriptions();
    }
    state.subscriptions = subscriptions;
    if (storedSubscriptions === null) {
      writeJson(STORAGE.subscriptions, state.subscriptions);
    }

    const storedVideos = readJson(STORAGE.videos, []);
    state.videos = Array.isArray(storedVideos) ? storedVideos.map(sanitizeVideo).filter(Boolean) : [];
    const seenVideos = new Set();
    state.videos = state.videos.filter((video) => {
      if (seenVideos.has(video.videoId)) return false;
      seenVideos.add(video.videoId);
      return true;
    });

    const storedCaptions = readJson(STORAGE.captions, {});
    if (storedCaptions && typeof storedCaptions === "object" && !Array.isArray(storedCaptions)) {
      for (const [key, value] of Object.entries(storedCaptions)) {
        const caption = sanitizeImportedCaption(value);
        if (caption && typeof key === "string" && key) state.captions[key] = caption;
      }
    }

    const storedCheckins = readJson(STORAGE.checkins, []);
    if (Array.isArray(storedCheckins)) {
      for (const key of storedCheckins) {
        if (typeof key === "string" && /^\d{4}-\d{2}-\d{2}$/.test(key) && parseDate(`${key}T12:00:00`)) {
          state.checkins.add(key);
        }
      }
    }

    const storedPreferences = readJson(STORAGE.preferences, {});
    if (storedPreferences && typeof storedPreferences === "object") {
      const rate = Number(storedPreferences.rate);
      if (RATES.includes(rate)) state.preferences.rate = rate;
      if (typeof storedPreferences.captionsVisible === "boolean") {
        state.preferences.captionsVisible = storedPreferences.captionsVisible;
      }
      if (typeof storedPreferences.followTranscript === "boolean") {
        state.preferences.followTranscript = storedPreferences.followTranscript;
      }
    }

    loadListeningHistory();

    for (const subscription of state.subscriptions) {
      state.feeds.set(subscription.id, {
        status: "loading",
        data: null,
        error: "",
        slow: false,
        controller: null,
        requestToken: 0,
        slowTimer: null,
        timeoutTimer: null,
        loadedAt: null,
      });
    }
  }

  function saveSubscriptions() {
    return writeJson(STORAGE.subscriptions, state.subscriptions);
  }

  function saveVideos() {
    return writeJson(STORAGE.videos, state.videos);
  }

  function saveCaptions() {
    return writeJson(STORAGE.captions, state.captions);
  }

  function saveCheckins() {
    const sorted = Array.from(state.checkins).sort().reverse();
    return writeJson(STORAGE.checkins, sorted);
  }

  function savePreferences() {
    return writeJson(STORAGE.preferences, state.preferences);
  }

  /* ------------------------------------------------------------------
     Listening history: RSS podcast playback snapshots
     ------------------------------------------------------------------ */

  function listeningHistoryKey(feedUrl, episodeId) {
    const canonical = canonicalActivityFeedUrl(feedUrl);
    const id = typeof episodeId === "string" ? episodeId.trim() : "";
    if (!canonical || !id) return "";
    return JSON.stringify(["rss", canonical, id]);
  }

  function isPodcastPractice(practice) {
    return Boolean(
      practice &&
        practice.kind === "audio" &&
        !practice.isDemo &&
        typeof practice.episodeId === "string" &&
        practice.episodeId.trim() &&
        listeningHistoryKey(practice.feedUrl, practice.episodeId) &&
        remoteEpisodeAudioUrl(practice.audioUrl),
    );
  }

  function historyEntryFromPractice(practice, position, duration) {
    if (!isPodcastPractice(practice)) return null;
    const feedUrl = canonicalActivityFeedUrl(practice.feedUrl);
    const episodeId = clipText(practice.episodeId.trim(), HISTORY_EPISODE_ID_MAX);
    const key = listeningHistoryKey(feedUrl, episodeId);
    if (!key) return null;
    const transcripts = Array.isArray(practice.transcripts)
      ? practice.transcripts.map(normalizeTranscriptCandidate).filter(Boolean).slice(0, HISTORY_TRANSCRIPT_LIMIT)
      : [];
    const published = parseDate(practice.publishedAt);
    const total = Number(duration || practice.durationSeconds);
    const lastPosition = Number.isFinite(Number(position)) ? Math.max(0, Number(position)) : 0;
    return {
      key,
      practiceKey: practice.key,
      feedId: typeof practice.feedId === "string" ? practice.feedId : "",
      feedUrl,
      episodeId,
      title: clipText(ninthOr(practice.title, "未命名节目"), 300),
      source: clipText(ninthOr(practice.source, hostOf(feedUrl) || "播客"), 160),
      description: clipText(cleanText(practice.description), 600),
      cover: asHttpUrl(practice.cover, { image: true }),
      audioUrl: remoteEpisodeAudioUrl(practice.audioUrl),
      link: asHttpUrl(practice.link),
      durationSeconds: Number.isFinite(total) && total > 0 ? total : null,
      publishedAt: published ? published.toISOString() : null,
      transcripts,
      lastPlayedAt: new Date().toISOString(),
      lastPosition:
        Number.isFinite(total) && total > 0
          ? Math.min(lastPosition, total)
          : lastPosition,
      updatedAt: 0,
      pendingSync: true,
    };
  }

  function sanitizeListeningHistoryEntry(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const feedUrl = canonicalActivityFeedUrl(raw.feedUrl);
    const episodeId =
      typeof raw.episodeId === "string"
        ? clipText(raw.episodeId.trim(), HISTORY_EPISODE_ID_MAX)
        : "";
    const key = listeningHistoryKey(feedUrl, episodeId);
    const audioUrl = asHttpUrl(raw.audioUrl);
    const lastPlayed = parseDate(raw.lastPlayedAt);
    if (!key || !audioUrl || !lastPlayed) return null;
    const duration = Number(raw.durationSeconds);
    const position = Number(raw.lastPosition);
    const published = parseDate(raw.publishedAt);
    const rawUpdatedAt = Number(raw.updatedAt);
    const hasRevision = Number.isSafeInteger(rawUpdatedAt) && rawUpdatedAt >= 0;
    const feedId = typeof raw.feedId === "string" ? raw.feedId.trim().slice(0, 120) : "";
    const fallbackPracticeKey = `history:${key}`;
    const rawPracticeKey =
      typeof raw.practiceKey === "string" && raw.practiceKey.trim()
        ? raw.practiceKey.trim()
        : feedId
          ? episodePracticeKey(feedId, episodeId)
          : fallbackPracticeKey;
    const practiceKey = clipText(rawPracticeKey, HISTORY_PRACTICE_KEY_MAX);
    return {
      key,
      practiceKey,
      feedId,
      feedUrl,
      episodeId,
      title: clipText(ninthOr(raw.title, "未命名节目"), 300),
      source: clipText(ninthOr(raw.source, hostOf(feedUrl) || "播客"), 160),
      description: clipText(cleanText(raw.description), 600),
      cover: asHttpUrl(raw.cover, { image: true }),
      audioUrl,
      link: asHttpUrl(raw.link),
      durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : null,
      publishedAt: published ? published.toISOString() : null,
      transcripts: Array.isArray(raw.transcripts)
        ? raw.transcripts
            .map(normalizeTranscriptCandidate)
            .filter(Boolean)
            .slice(0, HISTORY_TRANSCRIPT_LIMIT)
        : [],
      lastPlayedAt: lastPlayed.toISOString(),
      lastPosition:
        Number.isFinite(position) && position > 0
          ? duration > 0
            ? Math.min(position, duration)
            : position
          : 0,
      updatedAt: hasRevision
        ? Math.min(rawUpdatedAt, HISTORY_REVISION_LIMIT)
        : Math.max(0, lastPlayed.getTime()),
      pendingSync: raw.pendingSync === true || !hasRevision,
    };
  }

  function sortListeningHistory() {
    state.listeningHistory.sort((a, b) => {
      const aTime = Date.parse(a.lastPlayedAt) || 0;
      const bTime = Date.parse(b.lastPlayedAt) || 0;
      if (aTime !== bTime) return bTime - aTime;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    if (state.listeningHistory.length > LISTENING_HISTORY_LIMIT) {
      state.listeningHistory.length = LISTENING_HISTORY_LIMIT;
    }
  }

  function loadListeningHistory() {
    const stored = readJson(STORAGE.listeningHistory, []);
    state.listeningHistory = [];
    if (!Array.isArray(stored)) return;
    const seen = new Map();
    let migrated = false;
    for (const raw of stored) {
      const entry = sanitizeListeningHistoryEntry(raw);
      if (!entry) continue;
      if (!Number.isSafeInteger(raw.updatedAt) || raw.updatedAt < 0) migrated = true;
      const current = seen.get(entry.key);
      if (!current || Date.parse(entry.lastPlayedAt) > Date.parse(current.lastPlayedAt)) {
        seen.set(entry.key, entry);
      }
    }
    state.listeningHistory = Array.from(seen.values());
    sortListeningHistory();
    if (migrated) saveListeningHistory();
  }

  function saveListeningHistory() {
    sortListeningHistory();
    return writeJson(STORAGE.listeningHistory, state.listeningHistory);
  }

  function rememberPlayback(practice, position, starting = false, flush = false) {
    if (!practice || (!starting && lastPlayback?.key !== practice.key)) return;
    const now = Date.now();
    if (!starting && !flush && now - lastPlaybackSavedAt < LISTENING_HISTORY_WRITE_MS) return;
    const seconds = Number.isFinite(position) ? Math.max(0, position) : 0;
    if (!starting && seconds === lastPlayback.position) return;
    const podcast = historyEntryFromPractice(practice, seconds, getPracticeDuration(practice));
    const download = !podcast && !practice.isDemo && practice.kind === "audio"
      ? downloadedRowFor(practice)
      : null;
    if (!podcast && !download && !practice.isDemo && practice.kind !== "video") return;
    lastPlayback = {
      key: practice.key,
      kind: practice.kind,
      playedAt: now,
      position: seconds,
      ...(podcast ? { podcast } : {}),
      ...(download ? { download } : {}),
      ...(practice.kind === "video" ? { videoId: practice.videoId } : {}),
    };
    lastPlaybackSavedAt = now;
    writeJson(STORAGE.lastPlayback, lastPlayback);
  }

  function restoreLastPlayback() {
    const latest = state.listeningHistory[0];
    const saved = lastPlayback;
    let practice;
    let position;
    if (Number.isFinite(saved?.playedAt) && (!latest || saved.playedAt >= Date.parse(latest.lastPlayedAt))) {
      if (saved.key === demo.key) practice = demo;
      else if (saved.kind === "video") {
        const video = state.videos.find((item) => item.videoId === saved.videoId);
        if (video) practice = practiceFromVideo(video);
      } else {
        const entry = sanitizeListeningHistoryEntry(saved.podcast);
        const download = sanitizeDownloadedPodcast(saved.download);
        if (entry) practice = practiceFromHistoryEntry(entry);
        else if (download && downloadsApi()) practice = practiceFromDownloadedRow(download).practice;
      }
      position = Number.isFinite(saved.position) ? Math.max(0, saved.position) : 0;
    }
    if (!practice && latest) {
      practice = practiceFromHistoryEntry(latest);
      position = latest.lastPosition;
    }
    if (!practice) return false;
    state.active = practice;
    state.activeOrigin = "history";
    pendingListeningResume = position > 0 ? { key: practice.key, position } : null;
    return true;
  }

  function flushPlaybackProgress() {
    if (audioMatchesActive() && systemMediaKey === state.active.key) {
      rememberPlayback(state.active, audio.currentTime, false, true);
    } else if (activeIsVideo() && state.youtube.mode === "api") {
      rememberPlayback(state.active, getCurrentVideoTime(), false, true);
    }
    flushListeningHistory();
  }

  function historyRevision(value) {
    const numeric = Number(value);
    if (!Number.isSafeInteger(numeric) || numeric < 0) return 0;
    return Math.min(numeric, HISTORY_REVISION_LIMIT);
  }

  function nextHistoryRevision(current) {
    const currentRevision = current ? historyRevision(current.updatedAt) : 0;
    const now = Math.min(Date.now(), HISTORY_REVISION_LIMIT);
    if (now > currentRevision) return now;
    return currentRevision >= HISTORY_REVISION_LIMIT
      ? HISTORY_REVISION_LIMIT
      : currentRevision + 1;
  }

  function recordListeningHistory(practice, position, duration) {
    const entry = historyEntryFromPractice(practice, position, duration);
    if (!entry) return false;
    const previous = state.listeningHistory.find((item) => item.key === entry.key);
    const updatedAt = nextHistoryRevision(previous || null);
    const merged = {
      ...(previous || {}),
      ...entry,
      updatedAt,
      pendingSync: true,
    };
    state.listeningHistory = [
      merged,
      ...state.listeningHistory.filter((item) => item.key !== entry.key),
    ];
    const saved = saveListeningHistory();
    if (saved) queueListeningHistorySync();
    return saved;
  }

  function resetListeningSession(practice) {
    const podcast = isPodcastPractice(practice);
    listeningSession.practice = podcast ? practice : null;
    listeningSession.key = podcast ? practice.key : "";
    listeningSession.playing = false;
    listeningSession.evidence = 0;
    listeningSession.lastSaveEvidence = 0;
    listeningSession.lastTime = 0;
    listeningSession.duration = podcast ? practice.durationSeconds || null : null;
    listeningSession.recordedAt = 0;
    listeningSession.pendingSeek = false;
  }

  function listeningSessionFor(practice) {
    if (!isPodcastPractice(practice)) return null;
    if (listeningSession.key !== practice.key) resetListeningSession(practice);
    return listeningSession;
  }

  function flushListeningHistory() {
    const session = listeningSession;
    if (!session.practice || !isPodcastPractice(session.practice)) return;
    if (session.evidence <= session.lastSaveEvidence + 0.05) return;
    if (!session.recordedAt && session.evidence < LISTENING_HISTORY_MIN_SECONDS) return;
    const position = Number.isFinite(session.lastTime) ? Math.max(0, session.lastTime) : 0;
    if (recordListeningHistory(session.practice, position, session.duration)) {
      session.recordedAt = Date.now();
      session.lastSaveEvidence = session.evidence;
      flushHistoryWebdavSync();
    }
  }

  function noteListeningProgress() {
    if (!audio) return;
    const practice = state.active;
    if (!audioMatchesActive() || !isPodcastPractice(practice)) return;
    const session = listeningSessionFor(practice);
    if (!session) return;
    const current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    session.duration = getPracticeDuration(practice);
    if (!session.playing) {
      session.lastTime = current;
      session.pendingSeek = false;
      return;
    }
    const delta = current - session.lastTime;
    const seeked =
      session.pendingSeek || (typeof audio.seeking === "boolean" && audio.seeking);
    session.pendingSeek = false;
    session.lastTime = current;
    if (!Number.isFinite(delta) || delta <= 0 || delta > LISTENING_HISTORY_MAX_STEP_SECONDS || seeked) {
      return;
    }
    session.evidence += delta;
    if (session.evidence < LISTENING_HISTORY_MIN_SECONDS) return;
    const now = Date.now();
    if (!session.recordedAt || now - session.recordedAt >= LISTENING_HISTORY_WRITE_MS) {
      if (recordListeningHistory(practice, current, session.duration)) {
        session.recordedAt = now;
        session.lastSaveEvidence = session.evidence;
      }
    }
  }

  /* ------------------------------------------------------------------
     Listening history WebDAV transport
     ------------------------------------------------------------------ */

  function shareableTranscripts(raw) {
    const list = [];
    for (const candidate of Array.isArray(raw) ? raw : []) {
      if (!candidate || typeof candidate !== "object") continue;
      const url = shareableHttpUrl(candidate.url);
      if (!url) continue;
      const type = ["vtt", "srt", "text"].includes(
        typeof candidate.type === "string" ? candidate.type.toLowerCase() : "",
      )
        ? candidate.type.toLowerCase()
        : "text";
      const language =
        typeof candidate.language === "string"
          ? clipText(candidate.language.trim(), 24)
          : "";
      list.push({ url, type, language });
      if (list.length >= HISTORY_TRANSCRIPT_LIMIT) break;
    }
    return list;
  }

  function syncedHistoryValue(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rawFeedUrl =
      typeof raw.feedUrl === "string" ? raw.feedUrl.trim() : "";
    if (!/^https?:\/\//i.test(rawFeedUrl)) return null;
    const feedUrl = canonicalActivityFeedUrl(rawFeedUrl);
    if (!feedUrl || feedUrl.length > HISTORY_URL_MAX_LENGTH) return null;
    const episodeId =
      typeof raw.episodeId === "string"
        ? clipText(raw.episodeId.trim(), HISTORY_EPISODE_ID_MAX)
        : "";
    if (!episodeId) return null;
    const audioUrl = shareableHttpUrl(raw.audioUrl);
    if (!audioUrl) return null;
    const lastPlayed = parseDate(raw.lastPlayedAt);
    if (!lastPlayed) return null;
    const duration = Number(raw.durationSeconds);
    const position = Number(raw.lastPosition);
    const published = parseDate(raw.publishedAt);
    const total = Number.isFinite(duration) && duration > 0 ? duration : null;
    const lastPosition =
      Number.isFinite(position) && position > 0
        ? total
          ? Math.min(position, total)
          : position
        : 0;
    return {
      feedUrl,
      episodeId,
      title: clipText(ninthOr(raw.title, "未命名节目"), 300),
      source: clipText(ninthOr(raw.source, hostOf(feedUrl) || "播客"), 160),
      description: clipText(cleanText(raw.description), 600),
      cover: shareableHttpUrl(raw.cover),
      audioUrl,
      link: shareableHttpUrl(raw.link),
      durationSeconds: total,
      publishedAt: published ? published.toISOString() : null,
      transcripts: shareableTranscripts(raw.transcripts),
      lastPlayedAt: lastPlayed.toISOString(),
      lastPosition,
    };
  }

  function portableListeningHistoryValue(entry) {
    const value = syncedHistoryValue(entry);
    if (!value) return null;
    const key = listeningHistoryKey(value.feedUrl, value.episodeId);
    if (!key || key !== entry.key) return null;
    return value;
  }

  function buildListeningHistoryActivity() {
    const list = [];
    for (const entry of state.listeningHistory) {
      try {
        const value = portableListeningHistoryValue(entry);
        if (!value) continue;
        list.push({
          key: entry.key,
          updatedAt: historyRevision(
            Number.isSafeInteger(entry.updatedAt)
              ? entry.updatedAt
              : Date.parse(entry.lastPlayedAt) || 0,
          ),
          value,
        });
      } catch (error) {
        console.warn("écoute: skip history entry for WebDAV", error);
      }
    }
    list.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return list;
  }

  function sanitizeSyncedListeningHistoryEntry(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const value = syncedHistoryValue(raw.value);
    if (!value) return null;
    const key = listeningHistoryKey(value.feedUrl, value.episodeId);
    if (!key) return null;
    if (typeof raw.key === "string" && raw.key !== key) return null;
    const updatedAt = Number(raw.updatedAt);
    if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) return null;
    return { key, updatedAt: Math.min(updatedAt, HISTORY_REVISION_LIMIT), value };
  }

  function historyLocalEntryFromSynced(remote, existing) {
    const value = remote.value;
    let subscription = null;
    if (existing && existing.feedId) {
      subscription = state.subscriptions.find((item) => item.id === existing.feedId) || null;
    }
    if (!subscription) {
      subscription =
        state.subscriptions.find(
          (item) => canonicalActivityFeedUrl(item.url) === value.feedUrl,
        ) || null;
    }
    const feedId = existing?.feedId || subscription?.id || "";
    const practiceKey =
      existing?.practiceKey ||
      (subscription
        ? episodePracticeKey(subscription.id, value.episodeId)
        : `history:${remote.key}`);
    return sanitizeListeningHistoryEntry({
      ...value,
      feedId,
      practiceKey,
      updatedAt: remote.updatedAt,
      pendingSync: false,
    });
  }

  function historyPayloadJson(value) {
    return JSON.stringify(value);
  }

  function compareHistoryPayloadValues(a, b) {
    const left = historyPayloadJson(a);
    const right = historyPayloadJson(b);
    if (left === right) return 0;
    return left < right ? -1 : 1;
  }

  function applyListeningHistorySyncResult(rawEntries, sentEntries) {
    // No history in the response means the remote category was unavailable;
    // keep local pending flags so a later online/startup/manual sync retries.
    if (!Array.isArray(rawEntries)) return false;
    const sent = new Map();
    for (const entry of Array.isArray(sentEntries) ? sentEntries : []) {
      if (entry && typeof entry.key === "string") sent.set(entry.key, entry);
    }
    const remoteMap = new Map();
    for (const raw of rawEntries) {
      const entry = sanitizeSyncedListeningHistoryEntry(raw);
      if (!entry) continue;
      const current = remoteMap.get(entry.key);
      if (
        !current ||
        entry.updatedAt > current.updatedAt ||
        (entry.updatedAt === current.updatedAt &&
          compareHistoryPayloadValues(entry.value, current.value) > 0)
      ) {
        remoteMap.set(entry.key, entry);
      }
    }
    const previous = state.listeningHistory.slice();
    const map = new Map(state.listeningHistory.map((entry) => [entry.key, entry]));
    let changed = false;
    let pendingChanged = false;

    for (const remoteEntry of remoteMap.values()) {
      const current = map.get(remoteEntry.key) || null;
      const sentEntry = sent.get(remoteEntry.key) || null;
      if (!current) {
        const candidate = historyLocalEntryFromSynced(remoteEntry, null);
        if (candidate) {
          map.set(candidate.key, candidate);
          changed = true;
        }
        continue;
      }

      const changedInFlight =
        !sentEntry || current.updatedAt !== sentEntry.updatedAt;
      if (changedInFlight) {
        if (remoteEntry.updatedAt >= current.updatedAt) {
          const bumped = nextHistoryRevision({ updatedAt: remoteEntry.updatedAt });
          if (bumped !== current.updatedAt || current.pendingSync !== true) {
            map.set(current.key, {
              ...current,
              updatedAt: bumped,
              pendingSync: true,
            });
            changed = true;
          }
        } else if (current.pendingSync !== true) {
          map.set(current.key, { ...current, pendingSync: true });
          pendingChanged = true;
        }
        continue;
      }

      const candidate = historyLocalEntryFromSynced(remoteEntry, current);
      if (!candidate) continue;
      const mergedCandidate = {
        ...candidate,
        feedId: current.feedId,
        practiceKey: current.practiceKey || candidate.practiceKey,
        link: candidate.link || current.link || null,
        cover: candidate.cover || current.cover || null,
      };

      if (remoteEntry.updatedAt > current.updatedAt) {
        map.set(current.key, mergedCandidate);
        changed = true;
        continue;
      }

      if (remoteEntry.updatedAt === current.updatedAt) {
        const localValue = portableListeningHistoryValue(current);
        if (historyPayloadJson(remoteEntry.value) === historyPayloadJson(localValue)) {
          if (current.pendingSync) {
            map.set(current.key, { ...current, pendingSync: false });
            pendingChanged = true;
          }
        } else {
          // The backend resolved the equal-revision tie and returned its
          // winner; accept it and preserve local-only fields.
          map.set(current.key, mergedCandidate);
          changed = true;
        }
        continue;
      }

      // The response is older than the local revision, so it did not confirm
      // this upload. Keep the local entry pending for the next sync.
      if (current.pendingSync !== true) {
        map.set(current.key, { ...current, pendingSync: true });
        pendingChanged = true;
      }
    }

    if (!changed && !pendingChanged) return false;
    state.listeningHistory = Array.from(map.values());
    sortListeningHistory();
    if (!saveListeningHistory()) {
      state.listeningHistory = previous;
      return false;
    }
    if (changed) refreshHistoryAfterSync();
    return true;
  }

  function historyHasPendingSync() {
    return state.listeningHistory.some((entry) => entry.pendingSync === true);
  }

  function refreshHistoryAfterSync() {
    if (state.activeOrigin === "initial" && !lastPlayback && restoreLastPlayback()) {
      void ensurePracticeLocalAudio(state.active);
      if (state.view === "today") renderView({ preserveScroll: true });
    }
    if (state.view !== "history") return;
    const filter = $("[data-history-filter]");
    const filterValue = filter ? filter.value : "";
    const filterFocused = Boolean(filter && document.activeElement === filter);
    const row = document.activeElement?.closest?.("[data-history-key]");
    const focusedKey = row ? row.dataset.historyKey || "" : "";
    renderView({ preserveScroll: true });
    const nextFilter = $("[data-history-filter]");
    if (nextFilter) {
      nextFilter.value = filterValue;
      if (filterValue) filterListeningHistory(filterValue);
      if (filterFocused) focusWithoutScroll(nextFilter);
    }
    if (focusedKey) {
      const nextRow = $(
        `[data-history-key="${escapeSelectorValue(focusedKey)}"]`,
      );
      const nextButton = nextRow?.querySelector('[data-action="use-history"]');
      if (nextButton) focusWithoutScroll(nextButton);
    }
  }

  /* ------------------------------------------------------------------
     API access and feed normalization
     ------------------------------------------------------------------ */

  async function fetchJson(url, options = {}) {
    let response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        signal: options.signal,
      });
    } catch (error) {
      if (error && error.name === "AbortError") throw error;
      const networkError = new Error("network");
      networkError.cause = error;
      throw networkError;
    }

    const raw = await response.text();
    let data = null;
    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch {
        data = null;
      }
    }

    if (!response.ok) {
      const error = new Error(
        data && typeof data.error === "string" && data.error
          ? data.error.slice(0, 400)
          : `http-${response.status}`,
      );
      error.status = response.status;
      throw error;
    }
    if (!data || typeof data !== "object") {
      throw new Error("invalid-response");
    }
    if (typeof data.error === "string" && data.error.trim()) {
      throw new Error(data.error.trim().slice(0, 400));
    }
    return data;
  }

  function normalizeTranscriptCandidate(raw) {
    if (!raw || typeof raw !== "object") return null;
    const url = asResourceUrl(raw.url);
    if (!url) return null;
    const rawType = typeof raw.type === "string" ? raw.type.toLowerCase() : "";
    let type = "text";
    if (rawType.includes("vtt") || rawType.includes("webvtt")) type = "vtt";
    else if (rawType.includes("srt") || rawType.includes("subrip")) type = "srt";
    else if (/\.vtt(?:[?#]|$)/i.test(url)) type = "vtt";
    else if (/\.srt(?:[?#]|$)/i.test(url)) type = "srt";
    return {
      url,
      type,
      language:
        typeof raw.language === "string" ? raw.language.trim().slice(0, 24) : "",
    };
  }

  function normalizeEpisode(raw, index) {
    if (!raw || typeof raw !== "object") return null;
    const title = ninthOr(raw.title, "未命名节目");
    const idSource =
      (typeof raw.id === "string" && raw.id) ||
      (typeof raw.audioUrl === "string" && raw.audioUrl) ||
      (typeof raw.link === "string" && raw.link) ||
      `${title}-${index}`;
    const audioUrl = asHttpUrl(raw.audioUrl);
    const link = asHttpUrl(raw.link);
    const published = parseDate(raw.publishedAt);
    const duration = Number(raw.durationSeconds);
    const transcripts = Array.isArray(raw.transcripts)
      ? raw.transcripts.map(normalizeTranscriptCandidate).filter(Boolean)
      : [];
    return {
      id: String(idSource).slice(0, 300),
      title,
      description: cleanText(raw.description),
      image: asHttpUrl(raw.image, { image: true }),
      publishedAt: published ? published.toISOString() : null,
      durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : null,
      audioUrl,
      link,
      transcripts,
    };
  }

  function normalizeFeed(raw, subscription) {
    if (!raw || typeof raw !== "object") throw new Error("invalid-feed");
    const episodes = Array.isArray(raw.episodes)
      ? raw.episodes.map(normalizeEpisode).filter(Boolean)
      : [];
    return {
      title: ninthOr(raw.title, subscription.name || hostOf(subscription.url) || "播客订阅"),
      description: cleanText(raw.description),
      image:
        asHttpUrl(raw.image, { image: true }) ||
        episodes.find((episode) => episode.image)?.image ||
        null,
      url: asHttpUrl(raw.url) || subscription.url,
      episodes,
    };
  }

  function feedRecordFor(subscriptionId) {
    if (!state.feeds.has(subscriptionId)) {
      state.feeds.set(subscriptionId, {
        status: "idle",
        data: null,
        error: "",
        slow: false,
        controller: null,
        requestToken: 0,
        slowTimer: null,
        timeoutTimer: null,
        loadedAt: null,
      });
    }
    return state.feeds.get(subscriptionId);
  }

  function clearFeedTimers(record) {
    if (record.slowTimer) {
      window.clearTimeout(record.slowTimer);
      record.slowTimer = null;
    }
    if (record.timeoutTimer) {
      window.clearTimeout(record.timeoutTimer);
      record.timeoutTimer = null;
    }
  }

  function loadFeed(subscription, options = {}) {
    const record = feedRecordFor(subscription.id);
    const isInitial = options.initial === true;
    if (record.controller) {
      try {
        record.controller.abort();
      } catch {
        /* noop */
      }
    }
    clearFeedTimers(record);

    record.requestToken += 1;
    const token = record.requestToken;
    record.status = "loading";
    record.error = "";
    record.slow = false;
    record.loadedAt = null;
    record.controller = new AbortController();
    const controller = record.controller;
    let timedOut = false;

    if (!isInitial) {
      refreshAfterFeedListChange();
    }

    record.slowTimer = window.setTimeout(() => {
      if (record.requestToken !== token) return;
      record.slow = true;
      updateFeedSlowLabels(subscription.id);
    }, FEED_SLOW_MS);

    record.timeoutTimer = window.setTimeout(() => {
      if (record.requestToken !== token) return;
      timedOut = true;
      try {
        controller.abort();
      } catch {
        /* noop */
      }
    }, FEED_TIMEOUT_MS);

    fetchJson(`/api/feed?url=${encodeURIComponent(subscription.url)}`, {
      signal: controller.signal,
    })
      .then((payload) => {
        if (record.requestToken !== token) return;
        const feed = normalizeFeed(payload, subscription);
        record.status = "ready";
        record.data = feed;
        record.error = "";
        record.slow = false;
        record.loadedAt = new Date().toISOString();
      })
      .catch((error) => {
        if (record.requestToken !== token) return;
        if (error && error.name === "AbortError" && !timedOut) return;
        record.status = "error";
        record.data = null;
        record.error = timedOut
          ? "读取超时了，请稍后再试。"
          : formatErrorForUser("feed", error);
        record.slow = false;
        console.warn("écoute: feed failed", subscription.url, error);
      })
      .finally(() => {
        if (record.requestToken !== token) return;
        clearFeedTimers(record);
        record.controller = null;
        recomputeRecommendation();
        if (state.view === "today") refreshDailyPickSlot();
        if (state.view === "subscriptions") refreshAfterFeedListChange();
      });
  }

  function loadAllFeeds() {
    for (const subscription of state.subscriptions) {
      loadFeed(subscription, { initial: true });
    }
    refreshDailyPickSlot();
  }

  function retryFeed(subscriptionId) {
    const subscription = state.subscriptions.find((item) => item.id === subscriptionId);
    if (!subscription) return;
    loadFeed(subscription);
  }

  function abortFeed(subscriptionId) {
    const record = state.feeds.get(subscriptionId);
    if (!record) return;
    record.requestToken += 1;
    if (record.controller) {
      try {
        record.controller.abort();
      } catch {
        /* noop */
      }
      record.controller = null;
    }
    clearFeedTimers(record);
  }

  function updateFeedSlowLabels(subscriptionId) {
    for (const node of $all("[data-feed-loading-note]")) {
      if (node.dataset.feedLoadingNote === subscriptionId) {
        node.textContent = "网络较慢，仍在读取…";
      }
    }
    const pickLoading = $("[data-pick-loading-note]");
    if (pickLoading) {
      const anySlow = state.subscriptions.some((subscription) => {
        const record = state.feeds.get(subscription.id);
        return record && record.status === "loading" && record.slow;
      });
      if (anySlow) pickLoading.textContent = "网络较慢，仍在准备今日推荐…";
    }
  }

  /* ------------------------------------------------------------------
     Recommendation
     ------------------------------------------------------------------ */

  function episodePracticeKey(subscriptionId, episodeId) {
    return `feed:${subscriptionId}:${episodeId}`;
  }

  function practiceFromEpisode(subscription, feed, episode) {
    const source = feed.title || displayNameOfSubscription(subscription);
    return {
      kind: "audio",
      key: episodePracticeKey(subscription.id, episode.id),
      id: episode.id,
      episodeId: episode.id,
      feedId: subscription.id,
      feedUrl: feed.url || subscription.url,
      isDemo: false,
      title: episode.title,
      source,
      description: episode.description,
      cover: episode.image || feed.image,
      audioUrl: episode.audioUrl,
      link: episode.link,
      durationSeconds: episode.durationSeconds,
      publishedAt: episode.publishedAt,
      transcripts: episode.transcripts,
    };
  }

  function practiceFromHistoryEntry(entry) {
    if (!entry) return null;
    return {
      kind: "audio",
      key: entry.practiceKey || episodePracticeKey(entry.feedId || "history", entry.episodeId),
      id: entry.episodeId,
      episodeId: entry.episodeId,
      feedId: entry.feedId || "",
      feedUrl: entry.feedUrl,
      isDemo: false,
      title: entry.title,
      source: entry.source,
      description: entry.description,
      cover: entry.cover,
      audioUrl: entry.audioUrl,
      link: entry.link,
      durationSeconds: entry.durationSeconds,
      publishedAt: entry.publishedAt,
      transcripts: Array.isArray(entry.transcripts)
        ? entry.transcripts.map((item) => ({ ...item }))
        : [],
    };
  }

  function practiceFromVideo(video) {
    return {
      kind: "video",
      key: `video:${video.videoId}`,
      id: video.id,
      videoId: video.videoId,
      title: video.title || "YouTube 视频",
      source: "YouTube",
      description: "官方 YouTube 视频。导入字幕后，可以点击句子跳回对应时间，练习精听。",
      cover: `https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`,
      audioUrl: null,
      link: parseYouTubeUrl(video.url)?.url || video.url,
      durationSeconds: null,
      publishedAt: null,
      transcripts: [],
    };
  }

  function sortedEpisodesFor(subscriptionId) {
    const record = state.feeds.get(subscriptionId);
    const feed = record && record.status === "ready" ? record.data : null;
    if (!feed) return [];
    return [...feed.episodes].sort((a, b) => {
      const aDate = parseDate(a.publishedAt)?.getTime() || 0;
      const bDate = parseDate(b.publishedAt)?.getTime() || 0;
      return bDate - aDate;
    });
  }

  function feedsAllSettled() {
    return state.subscriptions.every((subscription) => {
      const record = state.feeds.get(subscription.id);
      return !record || record.status === "ready" || record.status === "error";
    });
  }

  function recomputeRecommendation() {
    // Keep the daily pick stable until every feed has settled, so the
    // recommendation cannot be decided by whichever request finished first.
    if (!feedsAllSettled()) {
      if (
        state.recommendation &&
        !state.subscriptions.some(
          (subscription) => subscription.id === state.recommendation.subscription.id,
        )
      ) {
        state.recommendation = null;
      }
      return;
    }

    const candidates = [];
    const seen = new Set();
    for (const subscription of state.subscriptions) {
      const record = state.feeds.get(subscription.id);
      if (!record || record.status !== "ready" || !record.data) continue;
      const recent = sortedEpisodesFor(subscription.id)
        .filter((episode) => episode.audioUrl)
        .slice(0, 5);
      for (const episode of recent) {
        const practice = practiceFromEpisode(subscription, record.data, episode);
        if (seen.has(practice.key) || !practice.audioUrl) continue;
        seen.add(practice.key);
        candidates.push({
          subscription,
          feed: record.data,
          episode,
          practice,
          timestamp: parseDate(episode.publishedAt)?.getTime() || 0,
        });
      }
    }

    if (!candidates.length) {
      state.recommendation = null;
      return;
    }

    candidates.sort((a, b) => b.timestamp - a.timestamp);
    const pool = candidates.slice(0, 12);
    const index = Math.abs(dayOrdinal(new Date())) % pool.length;
    state.recommendation = pool[index];
  }

  function recommendationIsLoading() {
    return state.subscriptions.some((subscription) => {
      const record = state.feeds.get(subscription.id);
      return record && record.status === "loading";
    });
  }

  /* ------------------------------------------------------------------
     Check-ins
     ------------------------------------------------------------------ */

  function calculateCurrentStreak(checkins = state.checkins) {
    const cursor = new Date();
    cursor.setHours(12, 0, 0, 0);
    if (!checkins.has(localDateKey(cursor))) {
      cursor.setDate(cursor.getDate() - 1);
    }
    let count = 0;
    while (checkins.has(localDateKey(cursor))) {
      count += 1;
      cursor.setDate(cursor.getDate() - 1);
      if (count > 10000) break;
    }
    return count;
  }

  function monthCheckinCount(viewedMonth = new Date()) {
    const prefix = `${viewedMonth.getFullYear()}-${String(viewedMonth.getMonth() + 1).padStart(2, "0")}-`;
    return Array.from(state.checkins).filter((key) => key.startsWith(prefix)).length;
  }

  function checkinStats(cursorMonth = state.calendarCursor) {
    return {
      currentStreak: calculateCurrentStreak(),
      monthCount: monthCheckinCount(cursorMonth),
      totalCount: state.checkins.size,
      todayKey: localDateKey(),
      checkedToday: state.checkins.has(localDateKey()),
    };
  }

  function toggleTodayCheckin(shouldCheck) {
    const today = localDateKey();
    const exists = state.checkins.has(today);
    if (typeof shouldCheck === "boolean" && shouldCheck === exists) return;
    if (exists) state.checkins.delete(today);
    else state.checkins.add(today);
    const saved = saveCheckins();
    if (!saved) {
      if (exists) state.checkins.add(today);
      else state.checkins.delete(today);
      return;
    }
    if (!captureCheckinActivity(today, !exists)) {
      if (exists) state.checkins.add(today);
      else state.checkins.delete(today);
      saveCheckins();
      showToast("打卡没有保存，请稍后再试。", { tone: "error" });
      return;
    }
    showToast(exists ? "已撤销今天的打卡。" : "今天已打卡，练习留住了。");
    updateAllStreakLabels();
    if (state.view === "checkin") {
      const focusSelector = exists
        ? '[data-action="checkin-today"]'
        : '[data-action="undo-checkin"]';
      renderView({ preserveScroll: true, focusSelector });
    } else {
      refreshTodayCheckinCard();
    }
  }

  function updateAllStreakLabels() {
    const streak = String(calculateCurrentStreak());
    for (const node of $all("[data-streak-count]")) node.textContent = streak;
  }

  /* ------------------------------------------------------------------
     Caption parsing
     ------------------------------------------------------------------ */

  function parseCaptionTimestamp(value) {
    const raw = String(value || "")
      .trim()
      .replace(",", ".");
    const parts = raw.split(":");
    if (parts.length < 2) return null;
    const seconds = Number(parts.pop());
    const minutes = Number(parts.pop());
    const hours = parts.length ? Number(parts.pop()) : 0;
    if (![seconds, minutes, hours].every((part) => Number.isFinite(part))) return null;
    return hours * 3600 + minutes * 60 + seconds;
  }

  const TIMESTAMP_PATTERN =
    /^\s*((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3})/;

  function parseTimedCaptions(rawText) {
    const normalized = String(rawText || "")
      .replace(/^\uFEFF/, "")
      .replace(/\r\n?/g, "\n");
    const lines = normalized.split("\n");
    const cues = [];
    let current = null;

    const flush = () => {
      if (!current) return;
      const text = captionPlainText(current.lines.join("\n"));
      if (text && Number.isFinite(current.start) && Number.isFinite(current.end)) {
        cues.push({
          start: Math.max(0, current.start),
          end: Math.max(current.start, current.end),
          text,
        });
      }
      current = null;
    };

    for (const line of lines) {
      const match = line.match(TIMESTAMP_PATTERN);
      if (match) {
        flush();
        const start = parseCaptionTimestamp(match[1]);
        const end = parseCaptionTimestamp(match[2]);
        if (start === null || end === null) continue;
        current = { start, end, lines: [] };
        continue;
      }
      if (!current) continue;
      if (!line.trim()) {
        if (current.lines.some((entry) => entry.trim())) flush();
        continue;
      }
      if (/^(WEBVTT|NOTE|STYLE|REGION)\b/i.test(line.trim()) && !current.lines.length) {
        continue;
      }
      current.lines.push(line);
    }
    flush();

    const deduped = [];
    const seen = new Set();
    for (const cue of cues.sort((a, b) => a.start - b.start)) {
      const signature = `${cue.start.toFixed(3)}|${cue.end.toFixed(3)}|${cue.text}`;
      if (seen.has(signature)) continue;
      seen.add(signature);
      deduped.push(cue);
      if (deduped.length >= 12000) break;
    }
    return deduped;
  }

  function parseCaptionText(rawText, typeHint = "") {
    const text = String(rawText || "")
      .replace(/^\uFEFF/, "")
      .trim();
    if (!text) throw new Error("empty-captions");
    const hint = String(typeHint || "").toLowerCase();
    const looksLikeCues = /-->/.test(text) || /^WEBVTT\b/i.test(text);
    if (looksLikeCues) {
      const cues = parseTimedCaptions(text);
      if (!cues.length) throw new Error("unreadable-captions");
      let format = "vtt";
      if (hint.includes("srt") || hint.includes("subrip")) format = "srt";
      else if (/^\s*WEBVTT\b/i.test(text)) format = "vtt";
      else if (/\d{2}:\d{2}:\d{2},\d{3}\s*-->/.test(text)) format = "srt";
      return { format, cues, paragraphs: [] };
    }

    if (hint.includes("vtt") || hint.includes("srt")) {
      throw new Error("unreadable-captions");
    }

    const withoutTimestampLines = text
      .split("\n")
      .filter((line) => !TIMESTAMP_PATTERN.test(line) && !/^\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}$/.test(line.trim()))
      .join("\n");
    const cleaned = captionPlainText(withoutTimestampLines);
    const paragraphs = cleaned
      .split(/\n{2,}/)
      .map((paragraph) => paragraph.trim())
      .filter(Boolean)
      .slice(0, 400);
    if (!paragraphs.length) throw new Error("unreadable-captions");
    return { format: "text", cues: [], paragraphs };
  }

  function parseDesktopTranscriptText(rawText) {
    const text = String(rawText || "");
    return parseCaptionText(text, /-->|^\s*WEBVTT\b/i.test(text) ? "vtt" : "");
  }

  function typeHintFromUrl(url) {
    if (typeof url !== "string") return "";
    if (/\.vtt(?:[?#]|$)/i.test(url)) return "vtt";
    if (/\.srt(?:[?#]|$)/i.test(url)) return "srt";
    if (/\.txt(?:[?#]|$)/i.test(url)) return "text";
    return "";
  }

  /* ------------------------------------------------------------------
     Client bridge: local models on desktop, shared library on Android
     ------------------------------------------------------------------ */

  function hasAndroidBridge() {
    return Boolean(window.ecouteAndroid && typeof window.ecouteAndroid === "object");
  }

  function androidApi() {
    const api = window.ecouteAndroid;
    return api && typeof api === "object" ? api : null;
  }

  function hasDesktopBridge() {
    return Boolean(window.ecouteDesktop && typeof window.ecouteDesktop === "object");
  }

  function desktopApi() {
    const api = window.ecouteDesktop;
    if (!api || typeof api !== "object") return null;
    const required = [
      "models",
      "downloadModel",
      "transcribe",
      "getTranscript",
      "saveTranscript",
      "getWebdavSettings",
      "setWebdavSettings",
      "testWebdav",
      "syncWebdav",
    ];
    if (required.some((name) => typeof api[name] !== "function")) return null;
    return api;
  }

  function isAndroidClient() {
    return state.platform === PLATFORM.android;
  }

  function platformFromBridge() {
    if (hasAndroidBridge()) return PLATFORM.android;
    if (desktopApi()) return PLATFORM.desktop;
    return PLATFORM.web;
  }

  // Shared transcript library and WebDAV surface. Android has no local
  // models, but it uses the same record shape as the desktop library.
  function clientApi() {
    return hasAndroidBridge() ? androidApi() : desktopApi();
  }

  function clientTranscriptApi() {
    const api = clientApi();
    if (!api) return null;
    const required = ["getTranscript", "saveTranscript"];
    return required.every((name) => typeof api[name] === "function") ? api : null;
  }

  function clientEditingApi() {
    const api = clientApi();
    return api && typeof api.updateTranscript === "function" ? api : null;
  }

  function clientWebdavApi() {
    const api = clientApi();
    if (!api) return null;
    const required = [
      "getWebdavSettings",
      "setWebdavSettings",
      "testWebdav",
      "syncWebdav",
    ];
    return required.every((name) => typeof api[name] === "function") ? api : null;
  }

  function clientTranslationParagraphApi() {
    const api = clientApi();
    return api && typeof api.translationParagraphs === "function" ? api : null;
  }

  function desktopIdForPractice(practice) {
    if (!practice) return "";
    if (practice.isDemo) return "demo:une-nouvelle-vie-pour-les-livres";
    if (practice.kind === "video") {
      return practice.videoId ? `video:${practice.videoId}` : "";
    }
    let feedUrl = typeof practice.feedUrl === "string" ? practice.feedUrl.trim() : "";
    if (!feedUrl && practice.feedId) {
      const subscription = state.subscriptions.find((item) => item.id === practice.feedId);
      if (subscription) feedUrl = subscription.url;
    }
    if (!feedUrl || !practice.episodeId) return "";
    return JSON.stringify(["rss", feedUrl, String(practice.episodeId)]);
  }

  /* ------------------------------------------------------------------
     Downloaded podcast audio
     ------------------------------------------------------------------ */

  function nativeDownloadsBridge() {
    const api = hasAndroidBridge()
      ? androidApi()
      : hasDesktopBridge()
        ? window.ecouteDesktop
        : null;
    return api && typeof api === "object" ? api : null;
  }

  function downloadsApi() {
    const api = nativeDownloadsBridge();
    return api &&
      typeof api.listDownloadedPodcasts === "function" &&
      typeof api.downloadPodcast === "function"
      ? api
      : null;
  }

  function cloudDownloadsApi() {
    const api = nativeDownloadsBridge();
    return api && typeof api.listCloudPodcasts === "function" ? api : null;
  }

  function sanitizeAudioProfile(value) {
    return value === "opus-24-mono" || value === "opus-32-stereo" ? value : "";
  }

  function audioProfileLabel(value) {
    const profile = sanitizeAudioProfile(value);
    if (profile === "opus-24-mono") return "Opus 24 kbps · 单声道";
    if (profile === "opus-32-stereo") return "Opus 32 kbps · 双声道";
    return "";
  }

  // A saved WebDAV account change invalidates the cloud inventory: an old row
  // must never offer a destructive action against a different account.
  function invalidateCloudPodcasts() {
    const cloud = state.downloads.cloud;
    cloud.loadToken += 1;
    cloud.version += 1;
    cloud.loading = false;
    cloud.request = null;
    cloud.loaded = false;
    cloud.configured = false;
    cloud.error = "";
    cloud.stale = true;
    cloud.items = [];
    cloud.byId = new Map();
  }

  // Local audio is served by the native shell through a same-origin Range
  // route. Never treat an external URL or a data/blob URL as a local file.
  function localAudioSourceUrl(value) {
    if (typeof value !== "string") return "";
    const raw = value.trim();
    if (!raw) return "";
    try {
      const url = new URL(raw, window.location.href);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";
      if (url.origin !== window.location.origin) return "";
      url.hash = "";
      return `${url.pathname}${url.search}`;
    } catch {
      return "";
    }
  }

  // Transcript-linked audio is either the desktop exact-audio snapshot route
  // or another same-origin Range route provided by a native client.
  function transcriptAudioSourceUrl(value) {
    return trustedDesktopAudioUrl(value) || localAudioSourceUrl(value);
  }

  // Only the public RSS audio URL may be stored in history or sent to WebDAV.
  function remoteEpisodeAudioUrl(value) {
    const url = asHttpUrl(value);
    if (!url) return null;
    try {
      if (new URL(url).origin === window.location.origin) return null;
    } catch {
      return null;
    }
    return url;
  }

  function downloadFeedUrlForPractice(practice) {
    if (!practice) return "";
    let feedUrl = typeof practice.feedUrl === "string" ? practice.feedUrl.trim() : "";
    if (!feedUrl && practice.feedId) {
      const subscription = state.subscriptions.find((item) => item.id === practice.feedId);
      if (subscription) feedUrl = subscription.url;
    }
    return canonicalActivityFeedUrl(feedUrl) || feedUrl;
  }

  function parseDownloadId(value) {
    if (typeof value !== "string" || value.length > 8192) return null;
    let parsed;
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
    if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[0] !== "rss") return null;
    if (typeof parsed[1] !== "string" || typeof parsed[2] !== "string") return null;
    const feedUrl = canonicalActivityFeedUrl(parsed[1]);
    const episodeId = parsed[2].trim().slice(0, HISTORY_EPISODE_ID_MAX);
    if (!feedUrl || !episodeId) return null;
    return { feedUrl, episodeId };
  }

  function downloadIdCandidatesForPractice(practice) {
    if (!practice || practice.kind !== "audio" || practice.isDemo) return [];
    const ids = [];
    if (typeof practice.downloadId === "string" && practice.downloadId) {
      ids.push(practice.downloadId);
    }
    const direct = desktopIdForPractice(practice);
    if (direct) ids.push(direct);
    const feedUrl = downloadFeedUrlForPractice(practice);
    if (feedUrl && practice.episodeId) {
      ids.push(JSON.stringify(["rss", feedUrl, String(practice.episodeId)]));
    }
    return [...new Set(ids)];
  }

  function downloadedRowFor(practice) {
    const downloads = state.downloads;
    for (const id of downloadIdCandidatesForPractice(practice)) {
      const row = downloads.byId.get(id);
      if (row) return row;
    }
    return null;
  }

  function practiceLocalAudioUrl(practice) {
    if (!practice || practice.kind !== "audio") return "";
    const direct = localAudioSourceUrl(practice.localAudioUrl);
    if (direct) return direct;
    const row = downloadedRowFor(practice);
    return row ? localAudioSourceUrl(row.localAudioUrl) : "";
  }

  function sanitizeDownloadedPodcast(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const idValue =
      typeof raw.id === "string"
        ? raw.id.trim().slice(0, 8192)
        : "";
    const parsedId = parseDownloadId(idValue);
    const feedUrl =
      canonicalActivityFeedUrl(raw.feedUrl) || parsedId?.feedUrl || "";
    const episodeId =
      typeof raw.episodeId === "string"
        ? raw.episodeId.trim().slice(0, HISTORY_EPISODE_ID_MAX)
        : parsedId?.episodeId || "";
    const canonicalId =
      feedUrl && episodeId ? JSON.stringify(["rss", feedUrl, episodeId]) : "";
    const id = idValue || canonicalId;
    const localAudioUrl = localAudioSourceUrl(raw.localAudioUrl);
    if (!id || !localAudioUrl) return null;

    const duration = Number(raw.durationSeconds);
    const published = parseDate(raw.publishedAt);
    const downloaded = parseDate(raw.downloadedAt);
    const size = Number(raw.size);
    const transcripts = Array.isArray(raw.transcripts)
      ? raw.transcripts
          .map(normalizeTranscriptCandidate)
          .filter(Boolean)
          .slice(0, HISTORY_TRANSCRIPT_LIMIT)
      : [];
    const title = clipText(ninthOr(raw.title, "未命名节目"), 300);
    return {
      id,
      canonicalId,
      feedUrl,
      episodeId,
      title,
      source: clipText(
        ninthOr(raw.source, feedUrl ? hostOf(feedUrl) : "播客"),
        160,
      ),
      description: clipText(cleanText(raw.description), 600),
      cover: asHttpUrl(raw.cover, { image: true }),
      audioUrl: remoteEpisodeAudioUrl(raw.audioUrl),
      link: asHttpUrl(raw.link),
      durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : null,
      publishedAt: published ? published.toISOString() : null,
      transcripts,
      localAudioUrl,
      audioProfile: sanitizeAudioProfile(raw.audioProfile),
      downloadedAt: downloaded ? downloaded.toISOString() : null,
      size: Number.isFinite(size) && size > 0 ? size : 0,
    };
  }

  function setDownloadedPodcasts(raw) {
    const downloads = state.downloads;
    const rows = (Array.isArray(raw) ? raw : [])
      .map(sanitizeDownloadedPodcast)
      .filter(Boolean);
    const deduped = new Map();
    for (const row of rows) {
      const key = row.id;
      if (!deduped.has(key)) deduped.set(key, row);
    }
    const items = [...deduped.values()].sort((a, b) => {
      const left = parseDate(a.downloadedAt)?.getTime() || 0;
      const right = parseDate(b.downloadedAt)?.getTime() || 0;
      if (left !== right) return right - left;
      return a.title > b.title ? 1 : a.title < b.title ? -1 : 0;
    });
    const byId = new Map();
    for (const row of items) {
      byId.set(row.id, row);
      if (row.canonicalId && !byId.has(row.canonicalId)) {
        byId.set(row.canonicalId, row);
      }
    }
    downloads.items = items;
    downloads.byId = byId;
    downloads.loaded = true;
    downloads.error = "";
  }

  function addDownloadedPodcast(raw) {
    const row = sanitizeDownloadedPodcast(raw);
    if (!row) return null;
    const downloads = state.downloads;
    const items = downloads.items.filter((item) => item.id !== row.id);
    items.push(row);
    setDownloadedPodcasts(items);
    return row;
  }

  function removeDownloadedPodcastFromState(row) {
    if (!row) return;
    const downloads = state.downloads;
    setDownloadedPodcasts(downloads.items.filter((item) => item.id !== row.id));
  }

  function sanitizeCloudPodcast(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const id = typeof raw.id === "string" ? raw.id.trim().slice(0, 8192) : "";
    const parsed = parseDownloadId(id);
    if (!parsed) return null;
    const canonicalId = JSON.stringify(["rss", parsed.feedUrl, parsed.episodeId]);
    const savedAt = parseDate(raw.savedAt);
    const size = Number(raw.size);
    return {
      id,
      canonicalId,
      feedUrl: parsed.feedUrl,
      episodeId: parsed.episodeId,
      title: clipText(ninthOr(raw.title, "未命名节目"), 300),
      source: clipText(ninthOr(raw.source, hostOf(parsed.feedUrl) || "播客"), 160),
      savedAt: savedAt ? savedAt.toISOString() : null,
      size: Number.isFinite(size) && size > 0 ? size : 0,
      audioProfile: sanitizeAudioProfile(raw.audioProfile),
      localAvailable: raw.localAvailable === true,
      availableToDownload: raw.availableToDownload !== false,
    };
  }

  function setCloudPodcasts(raw) {
    const cloud = state.downloads.cloud;
    const response = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const deduped = new Map();
    for (const row of (Array.isArray(response.episodes) ? response.episodes : [])
      .map(sanitizeCloudPodcast)
      .filter(Boolean)) {
      if (!deduped.has(row.id)) deduped.set(row.id, row);
    }
    const items = [...deduped.values()].sort((a, b) => {
      const left = parseDate(a.savedAt)?.getTime() || 0;
      const right = parseDate(b.savedAt)?.getTime() || 0;
      if (left !== right) return right - left;
      return a.title > b.title ? 1 : a.title < b.title ? -1 : 0;
    });
    const byId = new Map();
    for (const row of items) {
      byId.set(row.id, row);
      if (row.canonicalId && !byId.has(row.canonicalId)) {
        byId.set(row.canonicalId, row);
      }
    }
    cloud.items = items;
    cloud.byId = byId;
    cloud.configured = response.configured === true;
    cloud.loaded = true;
    cloud.error = "";
    cloud.stale = false;
  }

  function removeCloudPodcastFromState(row) {
    if (!row) return;
    const cloud = state.downloads.cloud;
    const items = cloud.items.filter((item) => item.id !== row.id);
    const byId = new Map();
    for (const item of items) {
      byId.set(item.id, item);
      if (item.canonicalId && !byId.has(item.canonicalId)) {
        byId.set(item.canonicalId, item);
      }
    }
    cloud.items = items;
    cloud.byId = byId;
  }

  function cloudPodcastForLocal(row) {
    if (!row) return null;
    const cloud = state.downloads.cloud;
    if (!cloud.loaded) return null;
    return (
      cloud.byId.get(row.id) ||
      (row.canonicalId ? cloud.byId.get(row.canonicalId) : null) ||
      null
    );
  }

  function localPodcastForCloud(row) {
    if (!row) return null;
    const downloads = state.downloads;
    return (
      downloads.byId.get(row.id) ||
      (row.canonicalId ? downloads.byId.get(row.canonicalId) : null) ||
      null
    );
  }

  function cloudPodcastLocalAvailable(row) {
    return Boolean(row && (row.localAvailable || localPodcastForCloud(row)));
  }

  function loadCloudPodcasts(options = {}) {
    const api = cloudDownloadsApi();
    const cloud = state.downloads.cloud;
    if (!api) {
      cloud.available = false;
      return Promise.resolve();
    }
    cloud.available = true;
    if (cloud.loading) return cloud.request || Promise.resolve();
    if (cloud.loaded && options.force !== true && !cloud.stale) return Promise.resolve();
    if (cloud.error && options.force !== true) return Promise.resolve();

    const token = (cloud.loadToken += 1);
    const version = cloud.version;
    cloud.loading = true;
    cloud.error = "";
    const request = (async () => {
      try {
        const raw = await api.listCloudPodcasts();
        if (token !== cloud.loadToken) return;
        if (version !== cloud.version) {
          cloud.stale = true;
          return;
        }
        setCloudPodcasts(raw);
      } catch (error) {
        if (token !== cloud.loadToken) return;
        if (version !== cloud.version) {
          cloud.stale = true;
          return;
        }
        cloud.error = desktopErrorText(error, "读取云端音频失败，请稍后再试。");
        console.warn("écoute: cloud podcasts failed", error);
        if (options.quiet !== true && state.view === "downloads") {
          showToast(cloud.error, { tone: "error", duration: 6000 });
        }
      } finally {
        if (token === cloud.loadToken) {
          cloud.loading = false;
          cloud.request = null;
          if (state.view === "downloads") renderView({ preserveScroll: true });
          if (
            !cloud.loaded &&
            !cloud.error &&
            state.view === "downloads" &&
            state.downloads.tab === "cloud"
          ) {
            void loadCloudPodcasts({ quiet: true });
          }
        }
      }
    })();
    cloud.request = request;
    return request;
  }

  /* ------------------------------------------------------------------
     Desktop activity ledger: check-ins and RSS subscriptions
     ------------------------------------------------------------------ */

  function canonicalActivityFeedUrl(value) {
    let url;
    try {
      url = new URL(normalizeFeedUrl(value));
    } catch {
      return "";
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    url.username = "";
    url.password = "";
    url.hash = "";
    return url.href;
  }

  function isValidActivityCheckinKey(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return (
      Number.isFinite(date.getTime()) &&
      date.toISOString().slice(0, 10) === value
    );
  }

  function activitySubscriptionValue(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (typeof raw.name !== "string" || raw.name.length > 120) return null;
    if (typeof raw.addedAt !== "string") return null;
    const addedAt = parseDate(raw.addedAt);
    if (!addedAt) return null;
    return {
      name: raw.name.replace(/[\u0000-\u001f\u007f]/g, " ").trim(),
      addedAt: addedAt.toISOString(),
    };
  }

  function sanitizeActivityCheckinEntry(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const key = typeof raw.key === "string" ? raw.key.trim() : "";
    if (!isValidActivityCheckinKey(key)) return null;
    if (!Number.isSafeInteger(raw.updatedAt) || raw.updatedAt < 0) return null;
    if (raw.value !== null && raw.value !== true) return null;
    return { key, updatedAt: raw.updatedAt, value: raw.value };
  }

  function sanitizeActivitySubscriptionEntry(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const key = canonicalActivityFeedUrl(raw.key);
    if (!key) return null;
    if (!Number.isSafeInteger(raw.updatedAt) || raw.updatedAt < 0) return null;
    if (raw.value === null) return { key, updatedAt: raw.updatedAt, value: null };
    const value = activitySubscriptionValue(raw.value);
    if (!value) return null;
    return { key, updatedAt: raw.updatedAt, value };
  }

  function compareActivityEntries(a, b) {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? -1 : 1;
    const aTombstone = a.value === null;
    const bTombstone = b.value === null;
    if (aTombstone !== bTombstone) return aTombstone ? 1 : -1;
    const aValue = JSON.stringify(a.value);
    const bValue = JSON.stringify(b.value);
    if (aValue === bValue) return 0;
    return aValue < bValue ? -1 : 1;
  }

  function mergeActivityEntry(map, entry) {
    const current = map.get(entry.key);
    if (current && compareActivityEntries(entry, current) <= 0) return false;
    map.set(entry.key, entry);
    return true;
  }

  function activityEntriesArray(map) {
    return Array.from(map.values())
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((entry) => ({
        key: entry.key,
        updatedAt: entry.updatedAt,
        value: entry.value,
      }));
  }

  function buildWebdavActivity() {
    const activity = state.desktop.activity;
    return {
      checkins: activityEntriesArray(activity.checkins),
      subscriptions: activityEntriesArray(activity.subscriptions),
      listeningHistory: buildListeningHistoryActivity(),
    };
  }

  function persistDesktopActivity() {
    const activity = state.desktop.activity;
    return writeJson(STORAGE.webdavActivity, {
      checkins: activityEntriesArray(activity.checkins),
      subscriptions: activityEntriesArray(activity.subscriptions),
    });
  }

  function nextActivityTimestamp(current) {
    const now = Date.now();
    if (!current || now > current.updatedAt) return now;
    return current.updatedAt >= Number.MAX_SAFE_INTEGER
      ? current.updatedAt
      : current.updatedAt + 1;
  }

  function setActivityEntry(map, key, value) {
    if (!key) return false;
    const current = map.get(key);
    if (current && JSON.stringify(current.value) === JSON.stringify(value)) return false;
    map.set(key, { key, updatedAt: nextActivityTimestamp(current), value });
    return true;
  }

  function ensureDesktopActivity() {
    const desktop = state.desktop;
    if (!desktop.available) return false;
    if (!desktop.activity.loaded) loadDesktopActivity();
    return desktop.activity.loaded;
  }

  function commitDesktopActivity() {
    const saved = persistDesktopActivity();
    if (saved) requestWebdavAutoSync();
    return saved;
  }

  function captureActivityMutation(mutate) {
    if (!ensureDesktopActivity()) return true;
    const activity = state.desktop.activity;
    const previousCheckins = new Map(activity.checkins);
    const previousSubscriptions = new Map(activity.subscriptions);
    if (!mutate()) return true;
    if (commitDesktopActivity()) return true;
    activity.checkins = previousCheckins;
    activity.subscriptions = previousSubscriptions;
    return false;
  }

  function captureCheckinActivity(key, checked) {
    return captureActivityMutation(() =>
      setActivityEntry(state.desktop.activity.checkins, key, checked ? true : null),
    );
  }

  function subscriptionActivityValue(subscription) {
    const addedAt = parseDate(subscription && subscription.addedAt);
    return {
      name:
        subscription && typeof subscription.name === "string"
          ? subscription.name
              .replace(/[\u0000-\u001f\u007f]/g, " ")
              .trim()
              .slice(0, 120)
          : "",
      addedAt: addedAt ? addedAt.toISOString() : new Date().toISOString(),
    };
  }

  function captureSubscriptionActivity(previousUrl, next) {
    return captureActivityMutation(() => {
      const activity = state.desktop.activity.subscriptions;
      const previousKey = canonicalActivityFeedUrl(previousUrl);
      const nextKey = next ? canonicalActivityFeedUrl(next.url) : "";
      let changed = false;
      if (previousKey && previousKey !== nextKey) {
        changed = setActivityEntry(activity, previousKey, null) || changed;
      }
      if (nextKey) {
        changed =
          setActivityEntry(activity, nextKey, subscriptionActivityValue(next)) || changed;
      }
      return changed;
    });
  }

  function sanitizeActivityPayload(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const checkins = [];
    const subscriptions = [];
    for (const entry of Array.isArray(raw.checkins) ? raw.checkins : []) {
      const clean = sanitizeActivityCheckinEntry(entry);
      if (clean) checkins.push(clean);
    }
    for (const entry of Array.isArray(raw.subscriptions) ? raw.subscriptions : []) {
      const clean = sanitizeActivitySubscriptionEntry(entry);
      if (clean) subscriptions.push(clean);
    }
    return { checkins, subscriptions };
  }

  function mergeActivitySnapshot(raw) {
    const payload = sanitizeActivityPayload(raw);
    if (!payload) return false;
    let changed = false;
    for (const entry of payload.checkins) {
      changed = mergeActivityEntry(state.desktop.activity.checkins, entry) || changed;
    }
    for (const entry of payload.subscriptions) {
      changed = mergeActivityEntry(state.desktop.activity.subscriptions, entry) || changed;
    }
    return changed;
  }

  function activityPayloadLookup(payload) {
    const lookup = { checkins: new Map(), subscriptions: new Map() };
    if (!payload || typeof payload !== "object") return lookup;
    for (const entry of Array.isArray(payload.checkins) ? payload.checkins : []) {
      lookup.checkins.set(entry.key, entry);
    }
    for (const entry of Array.isArray(payload.subscriptions) ? payload.subscriptions : []) {
      lookup.subscriptions.set(entry.key, entry);
    }
    return lookup;
  }

  function activityLocalChangesSince(sentPayload) {
    const sent = activityPayloadLookup(sentPayload);
    const changes = [];
    for (const kind of ["checkins", "subscriptions"]) {
      const currentMap = state.desktop.activity[kind];
      const sentMap = sent[kind];
      const keys = new Set([...currentMap.keys(), ...sentMap.keys()]);
      for (const key of keys) {
        const current = currentMap.get(key) || null;
        const before = sentMap.get(key) || null;
        if (JSON.stringify(current) !== JSON.stringify(before)) {
          changes.push({
            kind,
            key,
            entry: current ? { key: current.key, updatedAt: current.updatedAt, value: current.value } : null,
          });
        }
      }
    }
    return changes;
  }

  function projectCheckinsFromActivity() {
    const next = new Set();
    for (const entry of state.desktop.activity.checkins.values()) {
      if (entry.value === true) next.add(entry.key);
    }
    let changed = state.checkins.size !== next.size;
    if (!changed) {
      for (const key of next) {
        if (!state.checkins.has(key)) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      state.checkins.clear();
      for (const key of next) state.checkins.add(key);
    }
    return changed;
  }

  function projectSubscriptionsFromActivity(options = {}) {
    const activity = state.desktop.activity.subscriptions;
    const activeByUrl = new Map();
    for (const entry of activity.values()) {
      if (entry.value !== null) activeByUrl.set(entry.key, entry.value);
    }

    const next = [];
    const seen = new Set();
    const removed = [];
    let changed = false;

    for (const subscription of state.subscriptions) {
      const key = canonicalActivityFeedUrl(subscription.url);
      if (key && activity.has(key) && !activeByUrl.has(key)) {
        removed.push(subscription);
        changed = true;
        continue;
      }
      if (!key || !activeByUrl.has(key)) {
        // Keep local entries the ledger cannot represent, such as a URL that
        // cannot be normalized, instead of dropping user data.
        next.push(subscription);
        continue;
      }
      if (seen.has(key)) {
        removed.push(subscription);
        changed = true;
        continue;
      }
      seen.add(key);
      const value = activeByUrl.get(key);
      if (subscription.name !== value.name || subscription.addedAt !== value.addedAt) {
        next.push({ ...subscription, name: value.name, addedAt: value.addedAt });
        changed = true;
      } else {
        next.push(subscription);
      }
    }

    const additions = [];
    for (const [key, value] of activeByUrl) {
      if (seen.has(key)) continue;
      additions.push({
        id: uid("sub"),
        name: value.name,
        url: key,
        addedAt: value.addedAt,
      });
      changed = true;
    }
    additions.sort((a, b) => {
      const aDate = parseDate(a.addedAt)?.getTime() || 0;
      const bDate = parseDate(b.addedAt)?.getTime() || 0;
      return bDate - aDate;
    });

    if (!changed) return false;

    state.subscriptions = [...additions, ...next];
    for (const subscription of removed) {
      abortFeed(subscription.id);
      state.feeds.delete(subscription.id);
      state.episodeLimits.delete(subscription.id);
      if (state.activeFeedId === subscription.id) state.activeFeedId = null;
    }
    for (const subscription of additions) {
      feedRecordFor(subscription.id);
      if (options.loadFeeds === true) loadFeed(subscription, { initial: true });
    }
    return true;
  }

  function projectDesktopActivity(options = {}) {
    const checkinsChanged = projectCheckinsFromActivity();
    const subscriptionsChanged = projectSubscriptionsFromActivity({
      loadFeeds: options.loadFeeds === true,
    });
    if (checkinsChanged) saveCheckins();
    if (subscriptionsChanged) saveSubscriptions();

    if (options.refresh === true) {
      if (checkinsChanged) {
        updateAllStreakLabels();
        if (state.view === "checkin") {
          renderView({ preserveScroll: true });
        } else if (state.view === "today") {
          refreshTodayCheckinCard();
        }
      }
      if (subscriptionsChanged) {
        recomputeRecommendation();
        if (state.view === "subscriptions") {
          renderView({ preserveScroll: true });
        } else if (state.view === "today") {
          refreshDailyPickSlot();
        }
      }
    }
  }

  function backfillActivityFromLegacy() {
    const activity = state.desktop.activity;
    let changed = false;

    for (const key of state.checkins) {
      if (!isValidActivityCheckinKey(key) || activity.checkins.has(key)) continue;
      activity.checkins.set(key, { key, updatedAt: 0, value: true });
      changed = true;
    }

    for (const subscription of state.subscriptions) {
      const key = canonicalActivityFeedUrl(subscription.url);
      if (!key || activity.subscriptions.has(key)) continue;
      activity.subscriptions.set(key, {
        key,
        updatedAt: 0,
        value: subscriptionActivityValue(subscription),
      });
      changed = true;
    }

    return changed;
  }

  function hasStoredActivityLedger(raw) {
    return Boolean(
      raw &&
        typeof raw === "object" &&
        !Array.isArray(raw) &&
        Array.isArray(raw.checkins) &&
        Array.isArray(raw.subscriptions),
    );
  }

  function loadDesktopActivity() {
    const desktop = state.desktop;
    const activity = desktop.activity;
    if (!desktop.available || activity.loaded) return;
    activity.loaded = true;
    const stored = readJson(STORAGE.webdavActivity, null);
    let changed;
    if (hasStoredActivityLedger(stored)) {
      // A persisted ledger is authoritative, even when it only holds
      // zero-timestamp entries from an interrupted migration.
      changed = mergeActivitySnapshot(stored);
    } else {
      changed = backfillActivityFromLegacy();
    }
    projectDesktopActivity({ loadFeeds: false, refresh: false });
    if (changed) persistDesktopActivity();
  }

  function applyActivitySyncResult(rawActivity, sentActivity) {
    const remote = sanitizeActivityPayload(rawActivity);
    if (!remote) return false;
    const previousCheckins = new Map(state.desktop.activity.checkins);
    const previousSubscriptions = new Map(state.desktop.activity.subscriptions);
    const localChanges = sentActivity ? activityLocalChangesSince(sentActivity) : [];
    let changed = false;
    for (const entry of remote.checkins) {
      changed = mergeActivityEntry(state.desktop.activity.checkins, entry) || changed;
    }
    for (const entry of remote.subscriptions) {
      changed = mergeActivityEntry(state.desktop.activity.subscriptions, entry) || changed;
    }

    // A local edit that happened while the request was running wins over the
    // returned snapshot; bump it above any conflicting remote timestamp so the
    // pending auto sync publishes it later.
    const remoteLookup = activityPayloadLookup(remote);
    for (const change of localChanges) {
      const map = state.desktop.activity[change.kind];
      if (!change.entry) {
        if (map.delete(change.key)) changed = true;
        continue;
      }
      if (JSON.stringify(map.get(change.key)) !== JSON.stringify(change.entry)) {
        map.set(change.key, change.entry);
        changed = true;
      }
      const remoteEntry = remoteLookup[change.kind].get(change.key) || null;
      if (remoteEntry && remoteEntry.updatedAt >= change.entry.updatedAt) {
        change.entry.updatedAt =
          remoteEntry.updatedAt >= Number.MAX_SAFE_INTEGER
            ? remoteEntry.updatedAt
            : remoteEntry.updatedAt + 1;
        changed = true;
      }
    }

    if (!changed) return false;
    if (!persistDesktopActivity()) {
      state.desktop.activity.checkins = previousCheckins;
      state.desktop.activity.subscriptions = previousSubscriptions;
      return false;
    }
    projectDesktopActivity({ loadFeeds: true, refresh: true });
    return true;
  }

  const TRUSTED_DESKTOP_AUDIO_URL = /^\/desktop-audio\/[a-f0-9]{32}$/;

  function trustedDesktopAudioUrl(value) {
    if (typeof value !== "string") return null;
    const raw = value.trim();
    return TRUSTED_DESKTOP_AUDIO_URL.test(raw) ? raw : null;
  }

  function discardDesktopAudioSnapshot(audioUrl) {
    const snapshot = trustedDesktopAudioUrl(audioUrl);
    const api = window.ecouteDesktop;
    if (!snapshot || !api || typeof api.discardAudioSnapshot !== "function") return;
    try {
      Promise.resolve(api.discardAudioSnapshot(snapshot)).catch((error) => {
        console.warn("écoute: discard audio snapshot failed", error);
      });
    } catch (error) {
      console.warn("écoute: discard audio snapshot failed", error);
    }
  }

  function sanitizeDesktopModel(raw) {
    if (!raw || typeof raw !== "object") return null;
    const id = typeof raw.id === "string" ? raw.id.trim().slice(0, 200) : "";
    if (!id) return null;
    const size = Number(raw.sizeBytes);
    return {
      id,
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 160) : id,
      description:
        typeof raw.description === "string" ? raw.description.trim().slice(0, 500) : "",
      sizeBytes: Number.isFinite(size) && size > 0 ? size : 0,
      installed: raw.installed === true,
    };
  }

  function selectedDesktopModel() {
    const desktop = state.desktop;
    return desktop.models.find((model) => model.id === desktop.selectedModelId) || null;
  }

  function desktopErrorText(error, fallback = "") {
    const resolvedFallback =
      fallback ||
      (isAndroidClient()
        ? "Android 功能暂时不可用，请稍后再试。"
        : "桌面功能暂时不可用，请稍后再试。");
    let message =
      error && typeof error.message === "string"
        ? error.message
        : typeof error === "string"
          ? error
          : "";
    message = message
      .replace(/^Error invoking remote method '[^']*':\s*/i, "")
      .replace(/^Error invoking remote method "[^"]*":\s*/i, "")
      .replace(/^(?:Error:\s*)+/i, "")
      .trim();
    if (!message) return resolvedFallback;
    return message.length > 280 ? `${message.slice(0, 277).trimEnd()}…` : message;
  }

  function desktopCanUpdateTranscript() {
    return Boolean(clientEditingApi());
  }

  function sanitizeTranslationBlock(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const text = typeof raw.text === "string" ? raw.text.trim().slice(0, 20000) : "";
    const startValue = raw.start === null || raw.start === undefined ? NaN : Number(raw.start);
    const endValue = raw.end === null || raw.end === undefined ? NaN : Number(raw.end);
    const timed =
      Number.isFinite(startValue) &&
      Number.isFinite(endValue) &&
      startValue >= 0 &&
      endValue >= startValue;
    if (!text && timed) return null;
    return {
      start: timed ? startValue : null,
      end: timed ? endValue : null,
      text,
    };
  }

  function sanitizeDesktopTranslation(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const source = Array.isArray(raw) ? raw : Array.isArray(raw.blocks) ? raw.blocks : [];
    const blocks = source
      .map(sanitizeTranslationBlock)
      .filter(Boolean)
      .slice(0, 4000);
    if (!blocks.some((block) => block.text)) return null;
    return {
      blocks,
      needsReview: raw.needsReview === true,
    };
  }

  function sanitizeTranslationSourceBlock(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const text = typeof raw.text === "string" ? raw.text.trim() : "";
    const startValue = raw.start === null || raw.start === undefined ? NaN : Number(raw.start);
    const endValue = raw.end === null || raw.end === undefined ? NaN : Number(raw.end);
    const timed =
      Number.isFinite(startValue) &&
      Number.isFinite(endValue) &&
      startValue >= 0 &&
      endValue >= startValue;
    if (!timed && !text) return null;
    return {
      start: timed ? startValue : null,
      end: timed ? endValue : null,
      text,
    };
  }

  function sanitizeTranslationModel(raw) {
    if (!raw || typeof raw !== "object") return null;
    const id = typeof raw.id === "string" ? raw.id.trim().slice(0, 80) : "";
    if (!SUPPORTED_TRANSLATION_MODELS.has(id)) return null;
    const size = Number(raw.sizeBytes);
    return {
      id,
      name:
        typeof raw.name === "string" && raw.name.trim()
          ? raw.name.trim().slice(0, 160)
          : id === "hymt-7b"
            ? "Hy-MT2-7B"
            : "Hy-MT2-1.8B",
      sizeBytes: Number.isFinite(size) && size > 0 ? size : 0,
      installed: raw.installed === true,
    };
  }

  function formatModelSize(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return "";
    if (numeric >= 1e9) return `${(numeric / 1e9).toFixed(2)} GB`;
    if (numeric >= 1e6) return `${(numeric / 1e6).toFixed(0)} MB`;
    return formatBytes(numeric);
  }

  function selectedTranslationModel() {
    const translation = state.desktop.translation;
    return translation.models.find((model) => model.id === translation.selectedModelId) || null;
  }

  function cancelDesktopTranscription() {
    const api = window.ecouteDesktop;
    if (!api || typeof api.cancelTranscription !== "function") {
      return Promise.resolve(false);
    }
    try {
      return Promise.resolve(api.cancelTranscription())
        .then((accepted) => accepted === true)
        .catch((error) => {
          console.warn("écoute: desktop transcription cancel failed", error);
          return false;
        });
    } catch (error) {
      console.warn("écoute: desktop transcription cancel failed", error);
      return Promise.resolve(false);
    }
  }

  function setDesktopModels(rawModels) {
    const desktop = state.desktop;
    const list = Array.isArray(rawModels)
      ? rawModels.map(sanitizeDesktopModel).filter(Boolean).slice(0, 60)
      : [];
    desktop.models = list;
    const stored = readJson(STORAGE.desktopModel, "");
    const preferred = desktop.selectedModelId || (typeof stored === "string" ? stored : "");
    const chosen =
      list.find((model) => model.id === preferred) ||
      list.find((model) => model.installed) ||
      list[0] ||
      null;
    desktop.selectedModelId = chosen ? chosen.id : "";
    if (chosen) writeJson(STORAGE.desktopModel, chosen.id);
  }

  function loadDesktopModels() {
    const api = desktopApi();
    const desktop = state.desktop;
    if (!api) return Promise.resolve();
    if (desktop.modelsRequest) return desktop.modelsRequest;
    desktop.modelsStatus = "loading";
    desktop.modelsError = "";
    refreshDesktopSurfaces({ settings: true });

    const request = Promise.resolve()
      .then(() => api.models())
      .then((rawModels) => {
        if (!Array.isArray(rawModels)) throw new Error("模型列表格式不正确。");
        setDesktopModels(rawModels);
        desktop.modelsStatus = "ready";
        desktop.modelsError = "";
      })
      .catch((error) => {
        desktop.modelsStatus = "error";
        desktop.modelsError = desktopErrorText(error, "无法读取本机模型。");
        console.warn("écoute: desktop models failed", error);
      })
      .finally(() => {
        desktop.modelsRequest = null;
        refreshDesktopSurfaces({ settings: true });
      });

    desktop.modelsRequest = request;
    return request;
  }

  function selectDesktopModel(modelId) {
    const desktop = state.desktop;
    if (!desktop.models.some((model) => model.id === modelId)) return;
    if (desktop.selectedModelId === modelId) return;
    desktop.selectedModelId = modelId;
    desktop.downloadError = "";
    writeJson(STORAGE.desktopModel, modelId);
    refreshDesktopSurfaces();
    syncModelSelectionInSettings(dom.desktopModelList, modelId);
  }

  function syncModelSelectionInSettings(list, selectedId) {
    if (!list) return;
    const selected = selectedId || "";
    for (const item of $all("[data-model-id]", list)) {
      const isSelected = item.dataset.modelId === selected;
      item.classList.toggle("is-selected", isSelected);
      const radio = $("input[type='radio']", item);
      if (radio) radio.checked = isSelected;
    }
  }

  async function downloadDesktopModel(modelId) {
    const api = desktopApi();
    const desktop = state.desktop;
    const model = desktop.models.find((item) => item.id === modelId);
    if (!api || !model || desktop.downloadingModelId) return;
    desktop.downloadingModelId = modelId;
    desktop.downloadError = "";
    refreshDesktopSurfaces({ settings: true });

    try {
      const raw = await api.downloadModel(modelId);
      const updated = sanitizeDesktopModel(raw);
      if (updated) {
        const index = desktop.models.findIndex((item) => item.id === modelId);
        if (index >= 0) desktop.models[index] = { ...desktop.models[index], ...updated };
        else desktop.models.push(updated);
      } else {
        const refreshed = await api.models();
        setDesktopModels(refreshed);
      }
      desktop.selectedModelId = modelId;
      writeJson(STORAGE.desktopModel, modelId);
      desktop.modelsStatus = "ready";
      showToast(`模型「${model.name}」已下载，可以生成字幕了。`, { duration: 4600 });
    } catch (error) {
      desktop.downloadError = desktopErrorText(error, "模型下载没有完成，请稍后再试。");
      showToast(desktop.downloadError, { tone: "error", duration: 6000 });
      console.warn("écoute: desktop model download failed", error);
    } finally {
      desktop.downloadingModelId = "";
      refreshDesktopSurfaces({ settings: true });
    }
  }

  function setTranslationModels(rawModels) {
    const translation = state.desktop.translation;
    const list = Array.isArray(rawModels)
      ? rawModels.map(sanitizeTranslationModel).filter(Boolean).slice(0, 12)
      : [];
    translation.models = list;
    const stored = readJson(STORAGE.desktopTranslationModel, "");
    const preferred = translation.selectedModelId || (typeof stored === "string" ? stored : "");
    const installed = list.filter((model) => model.installed);
    let chosen = list.find((model) => model.id === preferred) || null;
    if (!chosen) {
      if (installed.length === 1) {
        chosen = installed[0];
      } else {
        chosen =
          list.find((model) => model.id === "hymt-7b") ||
          list.find((model) => model.id === "hymt-1.8b") ||
          list[0] ||
          null;
      }
    }
    translation.selectedModelId = chosen ? chosen.id : "";
    if (chosen) writeJson(STORAGE.desktopTranslationModel, chosen.id);
  }

  function translationModelsFromResponse(raw) {
    if (Array.isArray(raw)) return raw;
    if (raw && Array.isArray(raw.models)) return raw.models;
    if (raw && typeof raw === "object" && typeof raw.id === "string") return [raw];
    return [];
  }

  function loadTranslationModels(options = {}) {
    const api = desktopApi();
    const translation = state.desktop.translation;
    if (!api || typeof api.translationModels !== "function") {
      translation.modelsStatus = "error";
      translation.modelsError = "当前桌面版本还不支持中文翻译模型。";
      refreshTranslationModelSurfaces();
      return Promise.resolve();
    }
    if (translation.modelsRequest && options.force !== true) {
      return translation.modelsRequest;
    }
    translation.modelsStatus = "loading";
    translation.modelsError = "";
    refreshTranslationModelSurfaces();

    const request = Promise.resolve()
      .then(() => api.translationModels())
      .then((rawModels) => {
        setTranslationModels(translationModelsFromResponse(rawModels));
        translation.modelsStatus = "ready";
        translation.modelsError = "";
      })
      .catch((error) => {
        translation.modelsStatus = "error";
        translation.modelsError = desktopErrorText(error, "无法读取翻译模型。");
        console.warn("écoute: translation models failed", error);
      })
      .finally(() => {
        translation.modelsRequest = null;
        refreshTranslationModelSurfaces();
      });

    translation.modelsRequest = request;
    return request;
  }

  function selectTranslationModel(modelId) {
    const translation = state.desktop.translation;
    const model = translation.models.find((item) => item.id === modelId);
    if (!model || !SUPPORTED_TRANSLATION_MODELS.has(model.id)) return;
    if (translation.selectedModelId === model.id) return;
    translation.selectedModelId = model.id;
    translation.downloadError = "";
    writeJson(STORAGE.desktopTranslationModel, model.id);
    syncModelSelectionInSettings(dom.desktopTranslationModelList, model.id);
    refreshEditorModelTools();
  }

  async function downloadTranslationModel(modelId) {
    const api = desktopApi();
    const translation = state.desktop.translation;
    const model = translation.models.find((item) => item.id === modelId);
    if (
      !api ||
      typeof api.downloadTranslationModel !== "function" ||
      !model ||
      translation.downloadingModelId
    ) {
      return;
    }
    translation.downloadingModelId = model.id;
    translation.downloadError = "";
    refreshTranslationModelSurfaces();
    try {
      const raw = await api.downloadTranslationModel(model.id);
      const returned = translationModelsFromResponse(raw)
        .map(sanitizeTranslationModel)
        .filter(Boolean);
      if (returned.length) setTranslationModels(returned);
      if (typeof api.translationModels === "function") {
        try {
          const refreshed = await api.translationModels();
          setTranslationModels(translationModelsFromResponse(refreshed));
        } catch (error) {
          console.warn("écoute: translation model refresh failed", error);
        }
      }
      if (!translation.models.some((item) => item.id === model.id && item.installed)) {
        const index = translation.models.findIndex((item) => item.id === model.id);
        if (index >= 0) translation.models[index] = { ...translation.models[index], installed: true };
        else translation.models.push({ ...model, installed: true });
      }
      translation.selectedModelId = model.id;
      translation.modelsStatus = "ready";
      translation.modelsError = "";
      writeJson(STORAGE.desktopTranslationModel, model.id);
      showToast(`翻译模型「${model.name}」已下载，可以生成中文了。`, { duration: 5000 });
    } catch (error) {
      translation.downloadError = desktopErrorText(error, "翻译模型下载没有完成，请稍后再试。");
      showToast(translation.downloadError, { tone: "error", duration: 6500 });
      console.warn("écoute: translation model download failed", error);
    } finally {
      translation.downloadingModelId = "";
      refreshTranslationModelSurfaces();
    }
  }

  function translationModelNote(model) {
    if (model.id === "hymt-7b") return "质量更好，占用内存较多；内存充足时可以选择它。";
    return "占用内存较少，配置较低的电脑运行更轻松。";
  }

  /* ------------------------------------------------------------------
     Desktop task progress
     ------------------------------------------------------------------ */

  const TASK_PROGRESS_STAGES = {
    transcription: {
      starting: "准备转录",
      download: "下载模型",
      runtime: "下载转录组件",
      prepare: "准备音频",
      decode: "解码音频",
      transcribe: "识别语音",
      format: "整理字幕",
    },
    translation: {
      starting: "准备翻译",
      download: "准备模型",
      runtime: "下载翻译组件",
      prepare: "准备文本",
      decode: "读取字幕",
      transcribe: "翻译中文",
      translate: "翻译中文",
    },
  };

  const TASK_PROGRESS_PHASES = new Set([
    "download",
    "runtime",
    "prepare",
    "decode",
    "transcribe",
    "format",
    "starting",
    "translate",
  ]);

  function normalizeTaskProgress(raw) {
    if (!raw || typeof raw !== "object") return null;
    const task = raw.task === "translation" ? "translation" : raw.task === "transcription" ? "transcription" : "";
    const requestId = typeof raw.requestId === "string" ? raw.requestId.trim().slice(0, 200) : "";
    if (!task || !requestId) return null;
    const phase =
      typeof raw.phase === "string" && TASK_PROGRESS_PHASES.has(raw.phase)
        ? raw.phase
        : "";
    const completed = Number(raw.completed);
    const total = Number(raw.total);
    return {
      task,
      requestId,
      phase,
      completed: Number.isFinite(completed) && completed >= 0 ? completed : null,
      total: Number.isFinite(total) && total > 0 ? total : null,
    };
  }

  function taskProgressInfo(task, progress) {
    const phases = TASK_PROGRESS_STAGES[task] || {};
    const phase = progress && progress.phase ? progress.phase : "starting";
    const stage = phases[phase] || (task === "translation" ? "翻译中文" : "转录中");
    const completed = progress ? progress.completed : null;
    const total = progress ? progress.total : null;
    const determinate =
      Number.isFinite(completed) &&
      Number.isFinite(total) &&
      total > 0 &&
      completed >= 0 &&
      completed <= total;
    const percent = determinate ? clamp(Math.round((completed / total) * 100), 0, 100) : 0;
    const downloadingBytes = phase === "runtime" || (task === "transcription" && phase === "download");
    let detail = "进行中…";
    if (determinate) {
      if (downloadingBytes) {
        detail = `${formatBytes(completed) || "0 B"} / ${formatBytes(total) || "…"}`;
      } else if (task === "translation") {
        detail = `${Math.round(completed)} / ${Math.round(total)} 段`;
      } else {
        detail = `${percent}%`;
      }
    } else if (downloadingBytes && Number.isFinite(completed) && completed > 0) {
      detail = formatBytes(completed) || "进行中…";
    }
    return { stage, detail, determinate, percent };
  }

  function buildTaskProgress(task, progress, label) {
    const info = taskProgressInfo(task, progress);
    return h(
      "div",
      {
        class: `task-progress${info.determinate ? "" : " is-indeterminate"}`,
        "data-task-progress": task,
        role: "group",
        "aria-label": label,
      },
      h(
        "div",
        { class: "task-progress__head" },
        h("span", {
          class: "task-progress__stage",
          "data-task-stage": true,
          role: "status",
          "aria-live": "polite",
          "aria-atomic": "true",
          text: info.stage,
        }),
        h("span", {
          class: "task-progress__detail",
          "data-task-detail": true,
          text: info.detail,
        }),
      ),
      h(
        "div",
        {
          class: "task-progress__track",
          role: "progressbar",
          "aria-label": label,
          "aria-valuemin": "0",
          "aria-valuemax": "100",
          "aria-valuenow": info.determinate ? String(info.percent) : undefined,
          "aria-valuetext": info.determinate ? info.detail : info.stage,
        },
        h("span", {
          class: "task-progress__fill",
          "data-task-fill": true,
          style: `width:${info.percent}%`,
        }),
      ),
    );
  }

  function updateTaskProgressDom(task, progress) {
    const info = taskProgressInfo(task, progress);
    for (const root of $all(`[data-task-progress="${task}"]`)) {
      root.classList.toggle("is-indeterminate", !info.determinate);
      const stage = $("[data-task-stage]", root);
      if (stage && stage.textContent !== info.stage) stage.textContent = info.stage;
      const detail = $("[data-task-detail]", root);
      if (detail && detail.textContent !== info.detail) detail.textContent = info.detail;
      const bar = $(".task-progress__track", root);
      if (bar) {
        if (info.determinate) {
          bar.setAttribute("aria-valuenow", String(info.percent));
          bar.setAttribute("aria-valuetext", info.detail);
        } else {
          bar.removeAttribute("aria-valuenow");
          bar.setAttribute("aria-valuetext", info.stage);
        }
      }
      const fill = $("[data-task-fill]", root);
      if (fill) fill.style.width = `${info.percent}%`;
    }
  }

  function handleDesktopTaskProgress(raw) {
    const progress = normalizeTaskProgress(raw);
    if (!progress) return;
    if (progress.task === "transcription") {
      const generation = state.desktop.generation;
      if (
        generation.status !== "running" ||
        !generation.requestId ||
        progress.requestId !== generation.requestId
      ) {
        return;
      }
      generation.progress = progress;
      updateTaskProgressDom("transcription", progress);
      return;
    }
    const translation = state.desktop.translation;
    const editor = state.desktop.editor;
    if (
      !editor ||
      !editor.translating ||
      translation.status !== "loading" ||
      !translation.requestId ||
      progress.requestId !== translation.requestId
    ) {
      return;
    }
    translation.progress = progress;
    updateTaskProgressDom("translation", progress);
  }

  function setupDesktopTaskProgress(api) {
    const desktop = state.desktop;
    if (!api || typeof api.onTaskProgress !== "function" || desktop.taskProgressOff) return;
    try {
      const off = api.onTaskProgress((payload) => handleDesktopTaskProgress(payload));
      if (typeof off === "function") desktop.taskProgressOff = off;
    } catch (error) {
      console.warn("écoute: task progress listener failed", error);
    }
  }

  function sanitizeSavedDesktopTranscript(raw, fallback = {}) {
    if (!raw || typeof raw !== "object") return null;
    const text =
      typeof raw.text === "string" && raw.text.trim()
        ? raw.text
        : typeof fallback.text === "string" && fallback.text.trim()
          ? fallback.text
          : "";
    if (!text) return null;
    const id =
      typeof raw.id === "string" && raw.id.trim()
        ? raw.id.trim()
        : typeof fallback.id === "string"
          ? fallback.id
          : "";
    if (!id) return null;
    const fallbackTranslation =
      fallback && fallback.translation
        ? sanitizeDesktopTranslation(fallback.translation)
        : null;
    const translation =
      raw.translation === undefined
        ? fallbackTranslation
        : sanitizeDesktopTranslation(raw.translation);
    const revision =
      typeof raw.revision === "string" && raw.revision.trim()
        ? raw.revision.trim().slice(0, 200)
        : typeof fallback.revision === "string"
          ? fallback.revision.trim().slice(0, 200)
          : "";
    return {
      id,
      revision,
      title:
        typeof raw.title === "string" && raw.title.trim()
          ? raw.title.trim().slice(0, 200)
          : typeof fallback.title === "string" && fallback.title.trim()
            ? fallback.title.trim().slice(0, 200)
            : isAndroidClient()
              ? "已保存字幕"
              : "本机生成字幕",
      source:
        typeof raw.source === "string"
          ? raw.source.trim().slice(0, 200)
          : typeof fallback.source === "string"
            ? fallback.source.trim().slice(0, 200)
            : "",
      audioUrl:
        transcriptAudioSourceUrl(raw.audioUrl) ||
        transcriptAudioSourceUrl(fallback.audioUrl),
      text,
      translation,
      savedAt:
        typeof raw.savedAt === "string" && parseDate(raw.savedAt)
          ? raw.savedAt
          : typeof fallback.createdAt === "string" && parseDate(fallback.createdAt)
            ? fallback.createdAt
            : new Date().toISOString(),
    };
  }

  function applyDesktopSavedTranscript(practice, saved) {
    if (!practice || !practice.key || !saved || !saved.text) return false;
    if (state.captions[practice.key]) return false;
    let parsed;
    try {
      parsed = parseDesktopTranscriptText(saved.text);
    } catch (error) {
      console.warn("écoute: saved desktop transcript unreadable", error);
      return false;
    }
    if (!parsed.cues.length && !parsed.paragraphs.length) return false;

    const record = transcriptRecordFor(practice);
    const sameDesktopRecord =
      record.desktopId === saved.id && record.desktopRevision === (saved.revision || "");
    cancelTranscriptRecordLoad(record);
    record.status = "ready";
    record.source = "desktop";
    record.sourceLabel = isAndroidClient() ? "已保存字幕" : "本机生成字幕";
    record.format = parsed.format;
    record.cues = parsed.cues;
    record.paragraphs = parsed.paragraphs;
    record.name = saved.title || (isAndroidClient() ? "已保存字幕" : "本机生成字幕");
    record.importedAt = saved.savedAt || null;
    record.desktopId = saved.id;
    record.desktopSavedAt = saved.savedAt || null;
    record.desktopRevision = saved.revision || "";
    record.translation = saved.translation || null;
    const deleting = isPodcastDeleting(saved.id);
    const savedAudioUrl = deleting ? "" : transcriptAudioSourceUrl(saved.audioUrl);
    if (deleting) {
      record.audioUrl = "";
      record.audioPaired = false;
    } else if (savedAudioUrl) {
      // 同一条已配对音频回写时保留标签，界面不会来回跳。
      const stillPaired = record.audioPaired === true && savedAudioUrl === record.audioUrl;
      record.audioUrl = savedAudioUrl;
      record.audioPaired = stillPaired;
    } else if (!sameDesktopRecord) {
      // 换了一条字幕：旧的音源不再适用，等配对音频重新查一次。
      record.audioUrl = "";
      record.audioPaired = false;
    }
    record.transcriptUrl = null;
    record.language = parsed.cues.length ? "fr" : "";
    record.error = "";
    record.slow = false;
    state.desktop.saved.set(saved.id, deleting ? { ...saved, audioUrl: "" } : saved);
    syncAudioForActivePractice();
    if (!deleting) void ensurePairedAudioForTranscript(practice);
    return true;
  }

  /* ------------------------------------------------------------------
     Subtitle-paired audio (optional)
     The confirmed text arrives on its own; the paired audio is fetched
     separately so a missing pair never delays or blocks the transcript.
     ------------------------------------------------------------------ */

  function transcriptPairAudioApi() {
    const api = clientTranscriptApi();
    return api && typeof api.getTranscriptAudio === "function" ? api : null;
  }

  function pairedAudioRecordFor(practice) {
    if (!practice || practice.kind !== "audio" || practice.isDemo) return null;
    if (!practice.key || state.captions[practice.key]) return null;
    const record = state.transcriptRecords.get(practice.key);
    if (!record || record.status !== "ready" || record.source !== "desktop") return null;
    if (!record.desktopId || desktopIdForPractice(practice) !== record.desktopId) return null;
    if (!record.desktopRevision) return null;
    return record;
  }

  function applyPairedTranscriptAudio(record, practice, audioUrl, revision) {
    if (!record || !practice || record.desktopRevision !== revision) return false;
    if (isPodcastDeleting(record.desktopId)) return false;
    if (state.transcriptRecords.get(practice.key) !== record) return false;
    const isActive = Boolean(state.active && state.active.key === practice.key);
    if (isActive && state.captions[practice.key]) return false;
    record.audioUrl = audioUrl;
    record.audioPaired = true;
    if (!isActive) return true;
    swapAudioSourceKeepingPosition(practice);
    if (state.view === "today") refreshTranscriptPanel();
    return true;
  }

  function ensurePairedAudioForTranscript(practice, options = {}) {
    const api = transcriptPairAudioApi();
    if (!api) return Promise.resolve(false);
    if (!state.active || !practice || state.active.key !== practice.key) {
      return Promise.resolve(false);
    }
    const record = pairedAudioRecordFor(practice);
    if (!record) return Promise.resolve(false);
    if (isPodcastDeleting(record.desktopId)) return Promise.resolve(false);
    // 已经有本机可用的音源就保持不动，避免播放被意外重置。
    if (transcriptAudioSourceUrl(record.audioUrl)) return Promise.resolve(true);
    const id = record.desktopId;
    const revision = record.desktopRevision;
    const known = state.desktop.audioLookups.get(id);
    if (known && known.revision === revision) {
      if (known.status === "loading") return known.promise;
      if (known.status === "missing" && options.force !== true) return Promise.resolve(false);
    }

    const entry = { revision, status: "loading", promise: null };
    state.desktop.audioLookups.set(id, entry);
    entry.promise = (async () => {
      try {
        const result = await api.getTranscriptAudio(id, revision);
        if (state.desktop.audioLookups.get(id) !== entry) return false;
        if (isPodcastDeleting(id)) {
          entry.status = "missing";
          return false;
        }
        const audioUrl = transcriptAudioSourceUrl(result && result.audioUrl);
        if (!audioUrl) {
          entry.status = "missing";
          return false;
        }
        const applied = applyPairedTranscriptAudio(record, practice, audioUrl, revision);
        entry.status = applied ? "ready" : "missing";
        return applied;
      } catch (error) {
        if (state.desktop.audioLookups.get(id) !== entry) return false;
        entry.status = "missing";
        console.warn("écoute: paired transcript audio lookup failed", error);
        return false;
      }
    })();
    return entry.promise;
  }

  function ensureDesktopSavedTranscript(practice, options = {}) {
    const api = clientTranscriptApi();
    const desktop = state.desktop;
    if (!api || !practice) return Promise.resolve(false);
    const id = desktopIdForPractice(practice);
    if (!id) return Promise.resolve(false);
    if (state.captions[practice.key]) return Promise.resolve(false);
    if (desktop.ignoredSaved.has(id)) return Promise.resolve(false);

    const force = options.force === true;
    if (!force) {
      const existing = desktop.lookups.get(id);
      if (existing) return existing.promise;
      const record = state.transcriptRecords.get(practice.key);
      if (record && record.source === "desktop" && record.desktopId === id) {
        if (!record.audioUrl) void ensurePairedAudioForTranscript(practice);
        return Promise.resolve(true);
      }
      const cached = desktop.saved.get(id);
      if (cached) {
        const current = state.active;
        if (
          current &&
          current.key === practice.key &&
          desktopIdForPractice(current) === id &&
          !state.captions[practice.key]
        ) {
          applyDesktopSavedTranscript(current, cached);
          refreshTranscriptPanel();
        }
        return Promise.resolve(true);
      }
    }

    const token = (desktop.lookupTokens.get(id) || 0) + 1;
    desktop.lookupTokens.set(id, token);
    const promise = (async () => {
      try {
        const raw = await api.getTranscript(id);
        if (desktop.lookupTokens.get(id) !== token) return false;
        if (!raw) return false;
        const saved = sanitizeSavedDesktopTranscript(raw);
        if (!saved) return false;
        const safeSaved = isPodcastDeleting(id) ? { ...saved, audioUrl: "" } : saved;
        desktop.saved.set(id, safeSaved);
        if (desktop.ignoredSaved.has(id)) return false;
        const current = state.active;
        if (
          current &&
          current.key === practice.key &&
          desktopIdForPractice(current) === id &&
          !state.captions[practice.key]
        ) {
          const applied = applyDesktopSavedTranscript(current, safeSaved);
          if (applied && state.view === "today") refreshTranscriptPanel();
        }
        return true;
      } catch (error) {
        if (desktop.lookupTokens.get(id) !== token) return false;
        console.warn("écoute: desktop transcript lookup failed", error);
        return false;
      }
    })();

    desktop.lookups.set(id, { token, status: "loading", promise });
    promise.finally(() => {
      if (desktop.lookupTokens.get(id) === token) {
        desktop.lookups.set(id, { token, status: "settled", promise });
      }
    });
    return promise;
  }

  function desktopDraftFor(practice) {
    const id = desktopIdForPractice(practice);
    if (!id) return null;
    return state.desktop.drafts.get(id) || null;
  }

  async function generateDesktopTranscript(practice) {
    const api = desktopApi();
    const desktop = state.desktop;
    if (!api || !practice) return;
    if (desktop.cancelPromise) await desktop.cancelPromise;
    if (desktop.generation.status === "running") return;

    const id = desktopIdForPractice(practice);
    if (!id) {
      showToast("这条内容缺少稳定的字幕标识，暂时无法生成。", { tone: "error" });
      return;
    }

    let model = selectedDesktopModel();
    if (!model && desktop.modelsStatus !== "loading" && !desktop.models.length) {
      await loadDesktopModels();
      model = selectedDesktopModel();
    }
    if (!model) {
      showToast("还没有可用的转录模型，请在客户端设置中下载一个。", { tone: "error" });
      openDesktopSettings({ section: "transcription" });
      return;
    }
    const params = { modelId: model.id };
    if (practice.isDemo) {
      params.demo = true;
    } else if (practice.kind === "video") {
      params.chooseFile = true;
    } else if (practice.audioUrl) {
      params.audioUrl = practice.audioUrl;
      params.transcriptId = id;
    } else {
      params.chooseFile = true;
    }
    const requestId = uid("transcription");
    params.requestId = requestId;

    desktop.generation.token += 1;
    const token = desktop.generation.token;
    desktop.generation = {
      token,
      status: "running",
      practiceKey: practice.key,
      desktopId: id,
      requestId,
      progress: { phase: "starting", completed: null, total: null },
      error: "",
      startedAt: Date.now(),
      chooseFile: Boolean(params.chooseFile),
    };
    desktop.ignoredSaved.delete(id);
    refreshDesktopSurfaces();
    showToast(
      params.chooseFile
        ? "请选择与当前节目同源的音频或视频版本；字幕时间轴会按该文件计算。"
        : !model.installed
          ? "下载所选模型和所需组件后，将在本机生成字幕。"
          : "已开始本机转写，结果会先预览，不会自动保存。",
      { duration: 5200 },
    );

    let pendingAudioUrl = null;
    try {
      const result = await api.transcribe(params);
      if (desktop.generation.token !== token) {
        if (result) discardDesktopAudioSnapshot(result.audioUrl);
        return;
      }
      if (!result) {
        desktop.generation.status = "idle";
        desktop.generation.requestId = "";
        desktop.generation.progress = null;
        desktop.generation.error = "";
        refreshDesktopSurfaces();
        showToast("没有选择文件，本次没有生成字幕。");
        return;
      }
      if (!model.installed) void loadDesktopModels();
      pendingAudioUrl = trustedDesktopAudioUrl(result.audioUrl);
      if (typeof result.text !== "string" || !result.text.trim()) {
        throw new Error("转录没有返回字幕内容。");
      }
      const parsed = parseCaptionText(result.text, result.type || "vtt");
      if (!parsed.cues.length && !parsed.paragraphs.length) {
        throw new Error("生成的字幕没有可识别的时间轴。");
      }
      const draft = {
        id,
        practiceKey: practice.key,
        title: practice.title || "未命名节目",
        source: practice.source || (practice.kind === "video" ? "YouTube" : "本机转录"),
        text: result.text,
        cues: parsed.cues,
        paragraphs: parsed.paragraphs,
        createdAt: new Date().toISOString(),
        modelName: model.name,
        chooseFile: Boolean(params.chooseFile),
        practiceKind: practice.kind,
        audioUrl: pendingAudioUrl,
      };
      desktop.drafts.set(id, draft);
      pendingAudioUrl = null;
      desktop.generation.status = "idle";
      desktop.generation.requestId = "";
      desktop.generation.progress = null;
      desktop.generation.error = "";
      refreshDesktopSurfaces();

      const current = state.active;
      const stillCurrent =
        current && current.key === practice.key && desktopIdForPractice(current) === id;
      if (stillCurrent && !document.querySelector("dialog[open]")) {
        openDesktopPreview(draft);
      } else if (stillCurrent) {
        showToast("字幕已生成，可在字幕面板中预览并确认保存。", { duration: 5200 });
      } else {
        showToast(
          `「${truncateText(practice.title, 22)}」的字幕已生成，回到该节目即可预览保存。`,
          { duration: 6500 },
        );
      }
    } catch (error) {
      if (desktop.generation.token !== token) {
        discardDesktopAudioSnapshot(pendingAudioUrl);
        return;
      }
      discardDesktopAudioSnapshot(pendingAudioUrl);
      desktop.generation.status = "error";
      desktop.generation.requestId = "";
      desktop.generation.progress = null;
      desktop.generation.error = desktopErrorText(error, "本机转写没有完成，请稍后再试。");
      refreshDesktopSurfaces();
      showToast(desktop.generation.error, { tone: "error", duration: 6500 });
      console.warn("écoute: desktop transcription failed", error);
    }
  }

  function cancelDesktopGeneration() {
    const desktop = state.desktop;
    if (desktop.generation.status !== "running") return;
    desktop.generation.token += 1;
    desktop.generation.status = "idle";
    desktop.generation.requestId = "";
    desktop.generation.progress = null;
    desktop.generation.error = "";
    const cancellation = cancelDesktopTranscription();
    desktop.cancelPromise = cancellation;
    refreshDesktopSurfaces();
    showToast("已取消本次生成，结果不会保存。");
    cancellation.finally(() => {
      if (desktop.cancelPromise === cancellation) {
        desktop.cancelPromise = null;
        refreshDesktopBar();
      }
    });
  }

  function openDesktopPreview(draft) {
    const desktop = state.desktop;
    const active = state.active;
    if (!draft || !active) return;
    if (active.key !== draft.practiceKey || desktopIdForPractice(active) !== draft.id) {
      showToast("这条生成结果与当前节目不一致，请回到原节目再预览。", { tone: "error" });
      return;
    }

    desktop.preview = { draft, saved: false };
    dom.previewTitle.textContent = draft.title;
    dom.previewMeta.textContent = [
      draft.source,
      draft.modelName ? `模型：${draft.modelName}` : "",
      draft.cues.length ? `${draft.cues.length} 句` : "纯文本",
      trustedDesktopAudioUrl(draft.audioUrl) ? "本机音频已匹配" : "",
      "尚未保存",
    ]
      .filter(Boolean)
      .join(" · ");
    const chooseFileNote =
      draft.chooseFile || draft.practiceKind === "video"
        ? "时间轴按你选择的媒体文件计算。视频预览会跳转到当前视频的对应时间，请确认所选文件与当前视频同源。"
        : "点击任意一句可跳转到当前播放的对应时间。";
    dom.previewNote.textContent = `${chooseFileNote} 取消不会保存，也不会同步到 WebDAV。`;
    dom.previewError.hidden = true;
    dom.previewError.textContent = "";
    dom.previewStatus.hidden = true;
    dom.previewStatus.replaceChildren();
    dom.previewSave.disabled = false;
    dom.previewSave.textContent = "确认保存";

    const list = h("div", { class: "transcript-list desktop-preview-list" });
    if (draft.cues.length) {
      list.append(
        ...draft.cues.map((cue, index) =>
          h(
            "button",
            {
              class: "cue cue--preview",
              type: "button",
              "data-preview-time": String(cue.start),
              title: `试听 ${formatTime(cue.start)}`,
            },
            h("span", { class: "cue__time", text: formatTime(cue.start) }),
            h("span", { class: "cue__text", lang: "fr", text: cue.text }),
            h("span", { class: "cue__index", text: String(index + 1).padStart(2, "0") }),
          ),
        ),
      );
    } else {
      list.append(
        h(
          "div",
          { class: "transcript-copy" },
          h("span", { class: "transcript-tag" }, icon("file"), "纯文本 · 无时间轴"),
          draft.paragraphs.map((paragraph) =>
            h("p", { lang: /[a-zà-ÿ]/i.test(paragraph) ? "fr" : undefined, text: paragraph }),
          ),
        ),
      );
    }
    dom.previewList.replaceChildren(list);
    openModal(dom.desktopPreviewDialog);
    syncAudioForActivePractice();
    focusWithoutScroll(dom.previewTitle);
  }

  function seekDesktopPreviewCue(seconds) {
    const preview = state.desktop.preview;
    if (!preview) return;
    const active = state.active;
    if (
      !active ||
      active.key !== preview.draft.practiceKey ||
      desktopIdForPractice(active) !== preview.draft.id
    ) {
      showToast("当前节目已经切换，已停止试听跳转。", { tone: "error" });
      return;
    }
    seekToMediaTime(Math.max(0, Number(seconds) || 0), true);
  }

  async function saveDesktopPreview() {
    const api = desktopApi();
    const desktop = state.desktop;
    const preview = desktop.preview;
    if (!api || !preview) return;
    const draft = preview.draft;
    if (preview.saving) return;
    preview.saving = true;

    setButtonBusy(dom.previewSave, true, "正在保存…");
    dom.previewError.hidden = true;
    dom.previewError.textContent = "";
    setDialogStatus(dom.previewStatus, "正在保存确认的字幕…");

    try {
      const payload = {
        id: draft.id,
        title: draft.title,
        source: draft.source,
        text: draft.text,
        audioUrl: draft.audioUrl || null,
      };
      const raw = await api.saveTranscript(payload);
      const saved = sanitizeSavedDesktopTranscript(raw, draft);
      if (!saved) throw new Error("保存后没有收到可用的字幕记录。");
      desktop.saved.set(saved.id, saved);
      desktop.drafts.delete(draft.id);
      desktop.lookups.delete(saved.id);
      desktop.lookupTokens.delete(saved.id);
      desktop.ignoredSaved.delete(saved.id);
      desktop.generation.status = "idle";
      desktop.generation.error = "";
      preview.saved = true;

      const active = state.active;
      let applied = false;
      if (
        active &&
        active.key === draft.practiceKey &&
        desktopIdForPractice(active) === saved.id &&
        !state.captions[active.key]
      ) {
        applied = applyDesktopSavedTranscript(active, saved);
      }

      preview.saving = false;
      closeModal(dom.desktopPreviewDialog);
      desktop.preview = null;
      syncAudioForActivePractice();
      if (state.view === "today" && active && active.key === draft.practiceKey && applied) {
        refreshTranscriptPanel();
      } else {
        refreshDesktopSurfaces();
      }
      showToast("字幕已确认保存。若已开启 WebDAV，会在后台同步；可在客户端设置中查看。", {
        duration: 5200,
      });
      void requestWebdavAutoSync();
    } catch (error) {
      const message = desktopErrorText(error, "字幕没有保存成功，请稍后再试。");
      dom.previewError.textContent = message;
      dom.previewError.hidden = false;
      setDialogStatus(dom.previewStatus, "");
      console.warn("écoute: desktop transcript save failed", error);
    } finally {
      preview.saving = false;
      setButtonBusy(dom.previewSave, false);
    }
  }

  /* ------------------------------------------------------------------
     Saved desktop transcript: bilingual reading and correction
     ------------------------------------------------------------------ */

  function cloneTranslationBlocks(blocks) {
    return (Array.isArray(blocks) ? blocks : []).map((block) => ({
      start: block.start === null || block.start === undefined ? null : Number(block.start),
      end: block.end === null || block.end === undefined ? null : Number(block.end),
      text: typeof block.text === "string" ? block.text : "",
    }));
  }

  function cloneDesktopTranslation(translation) {
    if (!translation || !Array.isArray(translation.blocks) || !translation.blocks.length) {
      return null;
    }
    return {
      blocks: cloneTranslationBlocks(translation.blocks),
      needsReview: translation.needsReview === true,
    };
  }

  function desktopBilingualMode(record) {
    if (!record || !record.translation || !record.translation.blocks.length) return "french";
    const id = record.desktopId || "";
    return state.desktop.bilingualModes.get(id) === "french" ? "french" : "bilingual";
  }

  function setDesktopTranscriptView(view) {
    const record = state.transcriptRecords.get(state.active.key);
    if (!record || record.status !== "ready" || record.source !== "desktop") return;
    if (view === "bilingual" && !record.translation) {
      void openTranscriptEditor({ focus: "translation" });
      return;
    }
    const id = record.desktopId || desktopIdForPractice(state.active);
    if (!id) return;
    state.desktop.bilingualModes.set(id, view === "french" ? "french" : "bilingual");
    refreshTranscriptPanel();
  }

  function formatVttTimestamp(value) {
    const numeric = Number(value);
    const milliseconds = Math.max(0, Math.round((Number.isFinite(numeric) ? numeric : 0) * 1000));
    const hours = Math.floor(milliseconds / 3600000);
    const minutes = Math.floor((milliseconds % 3600000) / 60000);
    const seconds = Math.floor((milliseconds % 60000) / 1000);
    const millis = milliseconds % 1000;
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
  }

  function cleanEditorCueText(value) {
    return String(value || "")
      .replace(/\r\n?/g, "\n")
      .replace(/-->/g, "→")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{2,}/g, "\n")
      .trim();
  }

  function serializeEditorCues(cues) {
    const blocks = cues
      .map((cue) => {
        const text = cleanEditorCueText(cue.text);
        if (!text) return "";
        return `${formatVttTimestamp(cue.start)} --> ${formatVttTimestamp(cue.end)}\n${text}`;
      })
      .filter(Boolean);
    return blocks.length ? `WEBVTT\n\n${blocks.join("\n\n")}\n` : "";
  }

  function serializeEditorText(editor) {
    if (!editor) return "";
    if (editor.cues.length) return serializeEditorCues(editor.cues);
    return editor.paragraphs
      .map((paragraph) => String(paragraph || "").trim())
      .filter(Boolean)
      .join("\n\n");
  }

  function editorFrenchSignature(editor) {
    if (!editor) return "";
    return JSON.stringify({
      cues: editor.cues.map((cue) => [
        Math.round(Number(cue.start) * 1000),
        Math.round(Number(cue.end) * 1000),
        String(cue.text || "").trim(),
      ]),
      paragraphs: editor.paragraphs.map((paragraph) => String(paragraph || "").trim()),
    });
  }

  function translationSignature(translation) {
    if (!translation || !Array.isArray(translation.blocks) || !translation.blocks.length) {
      return "";
    }
    return JSON.stringify({
      needsReview: translation.needsReview === true,
      blocks: translation.blocks.map((block) => [
        block.start === null || block.start === undefined
          ? null
          : Math.round(Number(block.start) * 1000),
        block.end === null || block.end === undefined ? null : Math.round(Number(block.end) * 1000),
        String(block.text || "").trim(),
      ]),
    });
  }

  function translationBlockRangeLabel(block) {
    if (!block || block.start === null || block.end === null) return "无时间轴";
    return `${formatTime(block.start)}–${formatTime(block.end)}`;
  }

  function groupCuesByTranslationBlocks(cues, blocks) {
    const groups = [];
    if (!Array.isArray(blocks) || !blocks.length) return groups;
    if (!Array.isArray(cues) || !cues.length) {
      return blocks.map((block, blockIndex) => ({
        block,
        blockIndex,
        cueItems: [],
        sharedItems: [],
        sourceItems: [],
      }));
    }
    let cursor = 0;
    const epsilon = 0.001;
    for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
      const block = blocks[blockIndex];
      if (block.start === null || block.end === null) {
        groups.push({
          block,
          blockIndex,
          cueItems: [],
          sharedItems: [],
          sourceItems: [],
        });
        continue;
      }
      if (cursor < cues.length && cues[cursor].start < block.start - 0.02) {
        const orphanItems = [];
        while (cursor < cues.length && cues[cursor].start < block.start - 0.02) {
          orphanItems.push({ cue: cues[cursor], index: cursor });
          cursor += 1;
        }
        if (orphanItems.length) {
          groups.push({
            block: null,
            blockIndex: -1,
            cueItems: orphanItems,
            sharedItems: [],
            sourceItems: orphanItems,
          });
        }
      }
      // Two Chinese segments can share one French cue when the cue contains
      // more than one speaker turn. Show that cue as read-only context under
      // each segment, while the first occurrence keeps the real .cue button
      // so the cue list still has exactly one indexed button per cue.
      const sharedItems = [];
      for (let index = 0; index < cursor; index += 1) {
        const cue = cues[index];
        if (cue.start < block.end - epsilon && cue.end > block.start + 0.02) {
          sharedItems.push({ cue, index });
        }
      }
      const cueItems = [];
      while (cursor < cues.length && cues[cursor].start < block.end - epsilon) {
        cueItems.push({ cue: cues[cursor], index: cursor });
        cursor += 1;
      }
      const sourceByIndex = new Map();
      for (const item of [...sharedItems, ...cueItems]) sourceByIndex.set(item.index, item);
      groups.push({
        block,
        blockIndex,
        cueItems,
        sharedItems,
        sourceItems: [...sourceByIndex.values()].sort((a, b) => a.index - b.index),
      });
    }
    if (cursor < cues.length) {
      const orphanItems = [];
      while (cursor < cues.length) {
        orphanItems.push({ cue: cues[cursor], index: cursor });
        cursor += 1;
      }
      groups.push({
        block: null,
        blockIndex: -1,
        cueItems: orphanItems,
        sharedItems: [],
        sourceItems: orphanItems,
      });
    }
    return groups;
  }

  async function requestTranslationSourceBlocks(editor) {
    const api = clientTranslationParagraphApi();
    if (!api) {
      throw new Error(
        isAndroidClient()
          ? "当前 Android 版本还不能按段落拆分手动中文，请更新应用后再试。"
          : "当前桌面版本还不能按段落拆分手动中文。请更新桌面应用后再试。",
      );
    }
    const cues = editor.cues.map((cue) => ({
      start: cue.start,
      end: cue.end,
      text: String(cue.text || "").trim(),
    }));
    const paragraphs = editor.paragraphs.map((paragraph) => String(paragraph || "").trim());
    const raw = await api.translationParagraphs({ cues, paragraphs });
    const list = Array.isArray(raw)
      ? raw
      : raw && Array.isArray(raw.blocks)
        ? raw.blocks
        : raw && Array.isArray(raw.paragraphs)
          ? raw.paragraphs
          : [];
    const blocks = list.map(sanitizeTranslationSourceBlock).filter(Boolean).slice(0, 4000);
    if (!blocks.length) throw new Error("没有找到可填写中文的法语段落。");
    return blocks;
  }

  function firstEmptyFrenchField(editor) {
    if (!editor) return null;
    for (let index = 0; index < editor.cues.length; index += 1) {
      if (!String(editor.cues[index].text || "").trim()) {
        return { kind: "cue", index };
      }
    }
    for (let index = 0; index < editor.paragraphs.length; index += 1) {
      if (!String(editor.paragraphs[index] || "").trim()) {
        return { kind: "paragraph", index };
      }
    }
    return null;
  }

  function translationFilledCount(translation) {
    if (!translation || !Array.isArray(translation.blocks)) return 0;
    return translation.blocks.filter((block) => String(block.text || "").trim()).length;
  }

  function editorReviewAffordance(editor) {
    if (!editor || !editor.translation) {
      return { show: false, badge: "未添加", isReview: false };
    }
    const blocks = editor.translation.blocks;
    const filled = translationFilledCount(editor.translation);
    const currentSignature = editorFrenchSignature(editor);
    const reviewedForCurrent = Boolean(
      editor.translationFreshSignature &&
        editor.translationFreshSignature === currentSignature,
    );
    const show = Boolean(
      editor.translation.needsReview === true ||
        (currentSignature !== editor.originalFrenchSignature && !reviewedForCurrent),
    );
    return {
      show,
      badge: editor.translation.needsReview
        ? "待复核"
        : filled === 0
          ? "待填写"
          : filled < blocks.length
            ? `已填 ${filled}/${blocks.length}`
            : "已保存",
      isReview: editor.translation.needsReview === true,
    };
  }

  function matchingSourceBlock(block, source) {
    const blockTimed = block.start !== null && block.end !== null;
    const sourceTimed = source.start !== null && source.end !== null;
    if (blockTimed !== sourceTimed) return false;
    if (!blockTimed) return false;
    return (
      Math.round(block.start * 1000) === Math.round(source.start * 1000) &&
      Math.round(block.end * 1000) === Math.round(source.end * 1000)
    );
  }

  function mergeTranslationSourceRanges(editor, sourceBlocks) {
    const persisted = editor.translation ? editor.translation.blocks.map((block) => ({ ...block })) : [];
    const used = new Set();
    const merged = [];
    const untimedSources = sourceBlocks.every((block) => block.start === null);

    if (untimedSources) {
      if (persisted.length === sourceBlocks.length) {
        sourceBlocks.forEach((source, index) => {
          merged.push({ start: null, end: null, text: persisted[index].text || "" });
        });
        return merged;
      }
      // Untimed paragraphs carry no timestamp to match on. Keep the saved
      // order and add blank ranges after it; never guess that an empty field
      // belongs to a particular paragraph.
      persisted.forEach((block) => merged.push(block));
      for (let index = persisted.length; index < sourceBlocks.length; index += 1) {
        merged.push({ start: null, end: null, text: "" });
      }
      return merged;
    }

    sourceBlocks.forEach((source) => {
      const matchIndex = persisted.findIndex(
        (block, index) => !used.has(index) && matchingSourceBlock(block, source),
      );
      if (matchIndex >= 0) {
        used.add(matchIndex);
        merged.push({
          start: source.start,
          end: source.end,
          text: persisted[matchIndex].text || "",
        });
      } else {
        merged.push({ start: source.start, end: source.end, text: "" });
      }
    });
    persisted.forEach((block, index) => {
      if (!used.has(index)) merged.push(block);
    });
    return merged;
  }

  async function fillEditorSourceRanges(editor) {
    if (!editor || editor.translation) return;
    const sourceBlocks = await requestTranslationSourceBlocks(editor);
    if (!state.desktop.editor || state.desktop.editor !== editor) return;
    syncEditorFromDom();
    const signature = editorFrenchSignature(editor);
    editor.translation = {
      blocks: sourceBlocks.map((block) => ({
        start: block.start === undefined ? null : block.start,
        end: block.end === undefined ? null : block.end,
        text: "",
      })),
      needsReview: false,
    };
    editor.translationFreshSignature = signature;
    editor.sourceRangesLoaded = true;
  }

  async function loadEditorSourceRanges(editor) {
    if (
      !editor ||
      editor.loading ||
      editor.translating ||
      editor.saving ||
      !editor.translation ||
      editor.sourceRangesLoaded ||
      editor.sourceRangesLoading
    ) {
      return;
    }
    editor.sourceRangesLoading = true;
    editor.translationRangesError = "";
    try {
      const sourceBlocks = await requestTranslationSourceBlocks(editor);
      if (!state.desktop.editor || state.desktop.editor !== editor) return;
      if (editor.translating || editor.saving) {
        editor.sourceRangesLoading = false;
        return;
      }
      syncEditorFromDom();
      editor.sourceRangesLoaded = true;
      editor.sourceRangesLoading = false;
      editor.translation = {
        blocks: mergeTranslationSourceRanges(editor, sourceBlocks),
        needsReview: editor.translation.needsReview === true,
      };
      renderEditor();
    } catch (error) {
      if (!state.desktop.editor || state.desktop.editor !== editor) return;
      editor.sourceRangesLoading = false;
      editor.translationRangesError = desktopErrorText(
        error,
        "暂时无法读取空白段落，但已保存的中文仍然可以修改。",
      );
      renderEditor();
    }
  }


  function editorFieldNode(kind, index) {
    if (!dom.desktopEditorBody) return null;
    const selector =
      kind === "translation"
        ? `[data-editor-field="translation"][data-index="${escapeSelectorValue(index)}"]`
        : `[data-editor-field="${kind}"][data-index="${escapeSelectorValue(index)}"]`;
    return $(selector, dom.desktopEditorBody);
  }

  function focusEditorField(kind, index) {
    const node = editorFieldNode(kind, index);
    if (!node) return;
    try {
      node.scrollIntoView({
        block: "center",
        behavior: prefersReducedMotion() ? "auto" : "smooth",
      });
    } catch {
      /* noop */
    }
    try {
      node.focus({ preventScroll: true });
    } catch {
      node.focus();
    }
  }

  function clearEditorError() {
    if (!dom.desktopEditorError) return;
    dom.desktopEditorError.hidden = true;
    dom.desktopEditorError.textContent = "";
    for (const node of $all("[aria-invalid='true']", dom.desktopEditorBody)) {
      node.removeAttribute("aria-invalid");
    }
  }

  function showEditorError(message, fieldKind = "", fieldIndex = -1) {
    if (!dom.desktopEditorError) return;
    dom.desktopEditorError.textContent = message;
    dom.desktopEditorError.hidden = false;
    if (fieldKind) {
      const field = editorFieldNode(fieldKind, fieldIndex);
      if (field) {
        field.setAttribute("aria-invalid", "true");
        focusEditorField(fieldKind, fieldIndex);
      }
    }
  }

  function isStaleRevisionError(error) {
    if (!error) return false;
    if (error.conflict === true || error.stale === true) return true;
    const text = [error.code, error.type, error.name, error.message]
      .filter((value) => value !== undefined && value !== null)
      .join(" ");
    return /revision|digest|conflict|stale|precondition|412|409|版本|冲突|已更新|同步更新|重新保存|请重新打开后再修改|覆盖/i.test(
      text,
    );
  }

  function buildEditorFrenchSection(editor) {
    const section = h(
      "section",
      { class: "editor-section", id: "desktop-editor-french-section" },
      h(
        "div",
        { class: "editor-section__head" },
        h("h3", { text: "法语字幕" }),
        h("span", {
          class: "editor-section__count",
          text: editor.cues.length ? `${editor.cues.length} 句` : `${editor.paragraphs.length} 段`,
        }),
      ),
      h("p", {
        class: "editor-hint",
        text: "直接修改文字即可，时间轴不会改变。点时间可以跳到音频或视频的对应位置。",
      }),
    );

    if (editor.cues.length) {
      const list = h("div", { class: "editor-cue-list" });
      editor.cues.forEach((cue, index) => {
        list.appendChild(
          h(
            "div",
            { class: "editor-cue" },
            h(
              "button",
              {
                class: "editor-time",
                type: "button",
                "data-editor-seek": String(cue.start),
                title: `跳到 ${formatTime(cue.start)}`,
              },
              formatTime(cue.start),
            ),
            h(
              "textarea",
              {
                class: "editor-textarea",
                rows: "2",
                lang: "fr",
                spellcheck: "false",
                "data-editor-field": "cue",
                "data-index": String(index),
                "aria-label": `第 ${index + 1} 句法语`,
              },
              cue.text,
            ),
          ),
        );
      });
      section.appendChild(list);
    } else {
      const list = h("div", { class: "editor-cue-list" });
      editor.paragraphs.forEach((paragraph, index) => {
        list.appendChild(
          h(
            "div",
            { class: "editor-cue editor-cue--paragraph" },
            h("span", {
              class: "editor-time editor-time--static",
              text: String(index + 1).padStart(2, "0"),
            }),
            h(
              "textarea",
              {
                class: "editor-textarea",
                rows: "3",
                lang: "fr",
                spellcheck: "false",
                "data-editor-field": "paragraph",
                "data-index": String(index),
                "aria-label": `第 ${index + 1} 段法语`,
              },
              paragraph,
            ),
          ),
        );
      });
      section.appendChild(list);
    }
    return section;
  }

  function buildEditorTranslationTools(editor) {
    if (isAndroidClient()) {
      const controls = h("div", { class: "editor-model" });
      controls.appendChild(
        h(
          "div",
          { class: "editor-model__head" },
          h("span", { class: "editor-model__label", text: "中文译文" }),
          editor.translation
            ? h("span", { class: "editor-model__ready" }, icon("check"), "已有译文")
            : null,
        ),
      );
      controls.appendChild(
        h("p", {
          class: "editor-model__status",
          text: editor.translation
            ? "可以逐段修改中文；Android 版不会在本机生成新的译文。"
            : "Android 版不含翻译模型，可以手动填写中文，或使用从电脑同步的译文。",
        }),
      );
      if (!editor.translation) {
        controls.appendChild(
          h(
            "div",
            { class: "editor-model__actions" },
            h(
              "button",
              {
                class: "button button--primary button--small",
                type: "button",
                "data-editor-action": "manual",
                disabled: editor.translating || editor.saving || editor.manualBusy,
              },
              icon("plus"),
              editor.manualBusy ? "正在拆分段落…" : "手动填写中文",
            ),
          ),
        );
      }
      return controls;
    }

    const translation = state.desktop.translation;
    const model = selectedTranslationModel();
    const downloadingSelected = Boolean(
      model && translation.downloadingModelId === model.id,
    );
    const controls = h("div", { class: "editor-model" });

    controls.appendChild(
      h(
        "div",
        { class: "editor-model__head" },
        h("span", { class: "editor-model__label", text: "翻译模型" }),
        model && model.installed
          ? h("span", { class: "editor-model__ready" }, icon("check"), "已下载")
          : model
            ? h("span", {
                class: "editor-model__pending",
                text: downloadingSelected ? "正在下载…" : "需要下载",
              })
            : null,
      ),
    );

    if (translation.modelsStatus === "loading" && !translation.models.length) {
      controls.appendChild(
        h(
          "p",
          { class: "editor-model__status", role: "status" },
          h("span", { class: "spinner spinner--small", "aria-hidden": "true" }),
          "正在读取翻译模型…",
        ),
      );
    } else if (translation.modelsStatus === "error" && !translation.models.length) {
      controls.appendChild(
        h("p", {
          class: "editor-model__status",
          text: "暂时无法读取翻译模型，可以在客户端设置中重试。",
        }),
      );
    } else if (!translation.models.length) {
      controls.appendChild(
        h("p", {
          class: "editor-model__status",
          text: "当前桌面版本没有可用的翻译模型。仍然可以手动填写中文。",
        }),
      );
    } else if (model) {
      controls.appendChild(
        h(
          "p",
          { class: "editor-model__current" },
          h("strong", { class: "editor-model__current-name", text: model.name }),
        ),
      );
      if (!model.installed) {
        controls.appendChild(
          h("p", {
            class: "editor-model__hint",
            text: "在客户端设置中下载后即可生成中文。",
          }),
        );
      }
    } else {
      controls.appendChild(
        h("p", { class: "editor-model__current", text: "未选择翻译模型。" }),
      );
      controls.appendChild(
        h("p", {
          class: "editor-model__hint",
          text: "在客户端设置中选择模型后才能生成；也可以先手动填写。",
        }),
      );
    }

    const canGenerate = Boolean(
      model &&
        model.installed &&
        !translation.downloadingModelId &&
        !editor.translating &&
        !editor.saving &&
        !editor.manualBusy,
    );
    controls.appendChild(
      h(
        "div",
        { class: "editor-model__actions" },
        h(
          "button",
          {
            class: "button button--primary button--small",
            type: "button",
            "data-editor-action": "generate",
            disabled: !canGenerate,
            title: !model
              ? "先在客户端设置中选择一个翻译模型"
              : !model.installed
                ? "先在客户端设置中下载选中的翻译模型"
                : translation.downloadingModelId
                  ? "正在下载翻译模型，完成后才能生成"
                  : editor.translation
                    ? "再次生成会替换当前中文草稿，保存后才生效"
                    : "在本机生成中文草稿，生成后仍需保存",
          },
          icon("translate"),
          "生成中文",
        ),
        !editor.translation
          ? h(
              "button",
              {
                class: "button button--small",
                type: "button",
                "data-editor-action": "manual",
                disabled: editor.translating || editor.saving || editor.manualBusy,
              },
              icon("plus"),
              editor.manualBusy ? "正在拆分段落…" : "手动填写中文",
            )
          : null,
      ),
    );
    return controls;
  }

  function buildEditorTranslationSection(editor) {
    const translationBlocks = editor.translation ? editor.translation.blocks : [];
    const filledCount = translationFilledCount(editor.translation);
    const review = editorReviewAffordance(editor);
    const translationBadge = review.badge;
    const section = h(
      "section",
      {
        class: "editor-section editor-section--translation",
        id: "desktop-editor-translation-section",
      },
      h(
        "div",
        { class: "editor-section__head" },
        h("h3", { text: "中文译文" }),
        h(
          "div",
          { class: "editor-section__aside" },
          isAndroidClient()
            ? null
            : h(
                "button",
                {
                  class: "text-button editor-model-settings-link",
                  type: "button",
                  "data-editor-action": "open-model-settings",
                  "aria-haspopup": "dialog",
                  title: "在客户端设置中选择或下载翻译模型",
                },
                "客户端设置",
              ),
          editor.translation
            ? h(
                "button",
                {
                  class: "text-button editor-review-clear",
                  type: "button",
                  "data-editor-action": "mark-reviewed",
                  hidden: !review.show,
                  title: "确认已对照当前法语检查过译文；点保存修改后才会写入",
                },
                "标为已复核",
              )
            : null,
          h("span", {
            class: `editor-translation-badge${review.isReview ? " is-review" : ""}`,
            text: translationBadge,
          }),
        ),
      ),
      h("p", {
        class: "editor-hint",
        text: isAndroidClient()
          ? "中文按意思完整的法语段落对应。空白段落不会保存，可以先填一部分；检查后点「保存修改」才写入本机。"
          : "中文按意思完整的法语段落对应。生成只会产生草稿；空白段落不会保存，可以先填一部分。检查后点「保存修改」才写入本机。",
      }),
      buildEditorTranslationTools(editor),
    );

    if (editor.translating) {
      section.appendChild(
        h(
          "div",
          { class: "editor-generation" },
          h("span", { class: "spinner spinner--small", "aria-hidden": "true" }),
          h("span", { text: "正在生成中文草稿，已保存的译文不会改动。" }),
          h(
            "button",
            {
              class: "text-button",
              type: "button",
              "data-editor-action": "cancel-translation",
            },
            "取消翻译",
          ),
          buildTaskProgress("translation", state.desktop.translation.progress, "中文翻译进度"),
        ),
      );
    } else if (editor.manualBusy) {
      section.appendChild(
        h(
          "div",
          { class: "editor-generation", role: "status", "aria-live": "polite" },
          h("span", { class: "spinner spinner--small", "aria-hidden": "true" }),
          h("span", { text: "正在按语义段落拆分法语字幕…" }),
        ),
      );
    }

    if (editor.translationError) {
      section.appendChild(
        h("p", { class: "editor-inline-error", role: "alert" }, editor.translationError),
      );
    }
    if (editor.translationRangesError) {
      section.appendChild(
        h(
          "p",
          { class: "editor-inline-note", role: "status" },
          editor.translationRangesError,
          h(
            "button",
            {
              class: "text-button",
              type: "button",
              "data-editor-action": "load-ranges",
            },
            "重试补全空白段落",
          ),
        ),
      );
    }
    if (editor.sourceRangesLoading) {
      section.appendChild(
        h(
          "p",
          { class: "editor-inline-note", role: "status" },
          h("span", { class: "spinner spinner--small", "aria-hidden": "true" }),
          "正在补全可填写的法语段落…",
        ),
      );
    }

    if (editor.translation) {
      if (editor.translation.needsReview) {
        section.appendChild(
          h(
            "div",
            { class: "editor-review-banner", role: "status" },
            icon("alert"),
            h("p", {
              text: isAndroidClient()
                ? "法语字幕改过，旧中文仍然保留，但可能已经对不上。请对照当前法语手动核对后再保存。"
                : "法语字幕改过，旧中文仍然保留，但可能已经对不上。重新生成并保存后才会更新译文。",
            }),
          ),
        );
      }
      if (filledCount < translationBlocks.length) {
        section.appendChild(
          h("p", {
            class: "editor-blank-note",
            text: "空白的中文段落会保持未保存状态，不会阻止保存法语修改。",
          }),
        );
      }
      const groups = groupCuesByTranslationBlocks(editor.cues, editor.translation.blocks);
      const list = h("div", { class: "editor-translation-list" });
      for (const group of groups) {
        if (!group.block) {
          if (!group.cueItems.length) continue;
          list.appendChild(
            h(
              "div",
              { class: "editor-translation-orphan" },
              h("span", { text: "这些法语句子还没有对应的中文段落" }),
            ),
          );
          continue;
        }
        const sourceItems = group.sourceItems || group.cueItems || [];
        const sourceText = sourceItems.length
          ? sourceItems.map((item) => item.cue.text).join(" ")
          : editor.paragraphs.length === editor.translation.blocks.length
            ? String(editor.paragraphs[group.blockIndex] || "")
            : "";
        const timed = group.block.start !== null && group.block.end !== null;
        const empty = !String(group.block.text || "").trim();
        list.appendChild(
          h(
            "div",
            {
              class: `editor-block${
                editor.translation.needsReview ? " is-review" : ""
              }${timed ? "" : " is-untimed"}${empty ? " is-empty" : ""}`,
            },
            h(
              "div",
              { class: "editor-block__head" },
              timed
                ? h(
                    "button",
                    {
                      class: "editor-block__range",
                      type: "button",
                      "data-editor-seek": String(group.block.start),
                      title: `跳到 ${formatTime(group.block.start)}`,
                    },
                    formatTime(group.block.start),
                    h("span", { text: "–" }),
                    formatTime(group.block.end),
                  )
                : h("span", { class: "editor-block__range", text: "无时间轴" }),
              h("span", {
                class: "editor-block__count",
                text: sourceItems.length
                  ? `对应 ${sourceItems.length} 句法语`
                  : timed
                    ? "没有匹配到法语句子"
                    : `第 ${group.blockIndex + 1} 段`,
              }),
            ),
            sourceText
              ? h("p", {
                  class: "editor-block__source",
                  lang: "fr",
                  title: sourceText,
                  text: truncateText(sourceText, 180),
                })
              : null,
            h(
              "textarea",
              {
                class: "editor-textarea editor-textarea--zh",
                rows: "2",
                lang: "zh-CN",
                spellcheck: "false",
                "data-editor-field": "translation",
                "data-index": String(group.blockIndex),
                "aria-label": `第 ${group.blockIndex + 1} 段中文译文`,
              },
              group.block.text,
            ),
          ),
        );
      }
      section.appendChild(list);
    } else {
      section.appendChild(
        h(
          "div",
          { class: "editor-empty" },
          h("p", { text: "还没有中文译文。" }),
          h("p", {
            text: isAndroidClient()
              ? "Android 版不含翻译模型。可以点「手动填写中文」按段落自己写，或使用从电脑同步的译文。空白段落不会被保存。"
              : "可以点「生成中文」在本机生成草稿，也可以点「手动填写中文」按段落自己写。两种方式都不需要一次填完，空白段落不会被保存。",
          }),
        ),
      );
    }
    return section;
  }

  function buildEditorBody(editor) {
    const fragment = document.createDocumentFragment();
    fragment.appendChild(buildEditorFrenchSection(editor));
    fragment.appendChild(buildEditorTranslationSection(editor));
    return fragment;
  }

  function renderEditor() {
    const editor = state.desktop.editor;
    if (!editor || !dom.desktopEditorBody) return;
    if (!Array.isArray(editor.cues)) editor.cues = [];
    if (!Array.isArray(editor.paragraphs)) editor.paragraphs = [];
    if (editor.loading) {
      dom.desktopEditorMeta.textContent =
        !isAndroidClient() && state.desktop.translation.modelsStatus === "loading"
          ? "正在读取已保存的字幕和翻译模型…"
          : "正在读取最新保存的字幕…";
      dom.desktopEditorBody.replaceChildren(
        h(
          "div",
          { class: "desktop-editor-loading", role: "status", "aria-live": "polite" },
          h("span", { class: "spinner", "aria-hidden": "true" }),
          h("p", { text: "正在读取这条已保存的字幕…" }),
        ),
      );
      dom.desktopEditorSave.disabled = true;
      dom.desktopEditorSave.textContent = "保存修改";
      dom.desktopEditorError.hidden = true;
      dom.desktopEditorConflict.hidden = true;
      setDialogStatus(dom.desktopEditorStatus, "正在读取最新版本…");
      return;
    }

    const count = editor.cues.length
      ? `${editor.cues.length} 句`
      : `${editor.paragraphs.length} 段`;
    dom.desktopEditorMeta.textContent = [
      editor.title,
      count,
      editor.savedAt ? `保存于 ${formatShortDate(editor.savedAt)}` : "",
      "时间轴原样保留",
    ]
      .filter(Boolean)
      .join(" · ");
    dom.desktopEditorBody.replaceChildren(buildEditorBody(editor));
    dom.desktopEditorBody.setAttribute(
      "aria-busy",
      editor.translating || editor.manualBusy ? "true" : "false",
    );

    dom.desktopEditorError.hidden = editor.conflict || !editor.error;
    dom.desktopEditorError.textContent = editor.conflict ? "" : editor.error || "";
    dom.desktopEditorConflict.hidden = !editor.conflict;
    if (editor.conflict) {
      dom.desktopEditorConflictText.textContent =
        editor.conflictMessage ||
        "这条字幕已经在别处更新，本次修改没有保存。请重新载入最新版本后再改。";
      dom.desktopEditorReload.disabled = Boolean(editor.reloading);
      dom.desktopEditorReload.textContent = editor.reloading
        ? "正在重新载入…"
        : "重新载入最新版本（放弃本次修改）";
    }

    const saveDisabled =
      editor.loading ||
      editor.saving ||
      editor.translating ||
      editor.manualBusy ||
      editor.conflict ||
      !editor.revision;
    dom.desktopEditorSave.disabled = saveDisabled;
    dom.desktopEditorSave.textContent = editor.saving ? "正在保存…" : "保存修改";
    dom.desktopEditorSave.title = !editor.revision
      ? "还没有读到这条字幕的版本标识，无法安全保存"
      : editor.conflict
        ? "请先重新载入最新版本"
        : "";

    setDialogStatus(
      dom.desktopEditorStatus,
      editor.saving ? "正在保存修改，完成后会同步…" : "",
    );

    if (editor.focus === "translation" && !editor.focusApplied) {
      editor.focusApplied = true;
      window.requestAnimationFrame(() => {
        const target = document.getElementById("desktop-editor-translation-section");
        if (!target) return;
        try {
          target.scrollIntoView({
            block: "start",
            behavior: prefersReducedMotion() ? "auto" : "smooth",
          });
        } catch {
          /* noop */
        }
        const first = editorFieldNode("translation", 0);
        if (first) focusWithoutScroll(first);
        else {
          const generate = $('[data-editor-action="generate"]', dom.desktopEditorBody);
          if (generate) focusWithoutScroll(generate);
          else {
            const manual = $('[data-editor-action="manual"]', dom.desktopEditorBody);
            if (manual) focusWithoutScroll(manual);
          }
        }
      });
    }
  }

  function refreshTranslationModelSurfaces() {
    if (!isAndroidClient() && dom.desktopSettingsDialog && dom.desktopSettingsDialog.open) {
      renderTranslationModelList();
    }
    refreshEditorModelTools();
  }

  function refreshEditorModelTools() {
    const editor = state.desktop.editor;
    if (!editor || editor.loading || !dom.desktopEditorBody) return;
    const current = $(".editor-model", dom.desktopEditorBody);
    if (!current) return;
    const focused = document.activeElement;
    const focusAction =
      focused && current.contains(focused) ? focused.dataset.editorAction || "" : "";
    const next = buildEditorTranslationTools(editor);
    current.replaceWith(next);
    if (focusAction) {
      const target = $(`[data-editor-action="${focusAction}"]`, next);
      if (target) focusWithoutScroll(target);
    }
  }

  function refreshTranslationEditor() {
    if (!state.desktop.editor || !dom.desktopEditorDialog || !dom.desktopEditorDialog.open) {
      return;
    }
    syncEditorFromDom();
    renderEditor();
  }

  function syncEditorFromDom() {
    const editor = state.desktop.editor;
    if (!editor || editor.loading || !dom.desktopEditorBody) return;
    for (const field of $all("[data-editor-field]", dom.desktopEditorBody)) {
      const kind = field.dataset.editorField;
      const index = Number(field.dataset.index);
      if (!Number.isInteger(index) || index < 0) continue;
      if (kind === "cue" && editor.cues[index]) {
        editor.cues[index].text = field.value;
      } else if (kind === "paragraph" && editor.paragraphs[index] !== undefined) {
        editor.paragraphs[index] = field.value;
      } else if (kind === "translation" && editor.translation && editor.translation.blocks[index]) {
        editor.translation.blocks[index].text = field.value;
      }
    }
  }

  function createEditorStateFromSaved(saved, options = {}) {
    const parsed = parseDesktopTranscriptText(saved.text);
    if (!parsed.cues.length && !parsed.paragraphs.length) {
      throw new Error("保存的字幕没有可编辑的文本。");
    }
    const translation = cloneDesktopTranslation(saved.translation);
    const editor = {
      token: options.token || 0,
      loading: false,
      id: saved.id,
      practiceKey: options.practiceKey || state.active.key,
      title: saved.title || (isAndroidClient() ? "已保存字幕" : "本机生成字幕"),
      source: saved.source || "",
      savedAt: saved.savedAt || null,
      revision: saved.revision || "",
      audioUrl: transcriptAudioSourceUrl(saved.audioUrl) || null,
      format: parsed.format,
      cues: parsed.cues.map((cue) => ({ start: cue.start, end: cue.end, text: cue.text })),
      paragraphs: parsed.paragraphs.slice(),
      originalText: saved.text,
      translation,
      originalTranslation: cloneDesktopTranslation(translation),
      translationFreshSignature: "",
      translationError: "",
      translationRangesError: "",
      sourceRangesLoaded: false,
      sourceRangesLoading: false,
      error: "",
      conflict: false,
      conflictMessage: "",
      saving: false,
      translating: false,
      manualBusy: false,
      reloading: false,
      dirty: false,
      focus: options.focus || "",
      focusApplied: false,
    };
    editor.originalFrenchSignature = editorFrenchSignature(editor);
    return editor;
  }

  async function fetchLatestDesktopSaved(id, fallback = {}) {
    const api = clientTranscriptApi();
    if (!api) throw new Error("客户端功能暂时不可用。");
    const raw = await api.getTranscript(id);
    if (!raw) throw new Error("找不到这条已保存的字幕。");
    const saved = sanitizeSavedDesktopTranscript(raw, fallback);
    if (!saved) throw new Error("已保存的字幕内容不完整。");
    return saved;
  }

  async function openTranscriptEditor(options = {}) {
    const practice = state.active;
    const record = transcriptRecordFor(practice);
    const id = desktopIdForPractice(practice);
    if (!desktopCanUpdateTranscript()) {
      showToast("当前客户端版本还不支持修改已保存的字幕，请更新应用。", {
        tone: "error",
        duration: 6000,
      });
      return;
    }
    if (
      !record ||
      record.status !== "ready" ||
      record.source !== "desktop" ||
      record.desktopId !== id ||
      state.captions[practice.key]
    ) {
      showToast(
        isAndroidClient()
          ? "只有已保存的字幕才能在这里修改。"
          : "只有本机已经确认保存的字幕才能在这里修改。",
        { tone: "error" },
      );
      return;
    }

    const token = (state.desktop.editorToken += 1);
    const cached = state.desktop.saved.get(id) || null;
    state.desktop.editor = {
      token,
      loading: true,
      id,
      practiceKey: practice.key,
      title: record.name || practice.title || (isAndroidClient() ? "已保存字幕" : "本机生成字幕"),
      focus: options.focus || "",
    };
    dom.desktopEditorError.hidden = true;
    dom.desktopEditorError.textContent = "";
    dom.desktopEditorConflict.hidden = true;
    dom.desktopEditorBody.replaceChildren();
    openModal(dom.desktopEditorDialog);
    renderEditor();
    focusWithoutScroll(dom.desktopEditorTitle);

    try {
      const saved = await fetchLatestDesktopSaved(id, {
        id,
        title: record.name,
        source: record.sourceLabel,
        audioUrl: cached ? cached.audioUrl : record.audioUrl,
        revision: (cached && cached.revision) || record.desktopRevision || "",
      });
      if (!state.desktop.editor || state.desktop.editor.token !== token) return;
      state.desktop.saved.set(saved.id, saved);
      state.desktop.editor = createEditorStateFromSaved(saved, {
        token,
        focus: options.focus || "",
        practiceKey: practice.key,
      });
      renderEditor();
      if (state.desktop.editor.translation) {
        void loadEditorSourceRanges(state.desktop.editor);
      }
      const translation = state.desktop.translation;
      if (
        !isAndroidClient() &&
        (translation.modelsStatus === "idle" ||
          (translation.modelsStatus === "error" && !translation.models.length))
      ) {
        void loadTranslationModels();
      }
    } catch (error) {
      if (!state.desktop.editor || state.desktop.editor.token !== token) return;
      state.desktop.editor.loading = false;
      state.desktop.editor.revision = "";
      state.desktop.editor.cues = [];
      state.desktop.editor.paragraphs = [];
      state.desktop.editor.translation = null;
      state.desktop.editor.originalTranslation = null;
      state.desktop.editor.saving = false;
      state.desktop.editor.translating = false;
      state.desktop.editor.manualBusy = false;
      state.desktop.editor.reloading = false;
      state.desktop.editor.dirty = false;
      state.desktop.editor.error = desktopErrorText(error, "读取已保存的字幕失败。");
      renderEditor();
      showToast(state.desktop.editor.error, { tone: "error", duration: 6500 });
      console.warn("écoute: open transcript editor failed", error);
    }
  }

  function cancelTranslationJob(options = {}) {
    const translation = state.desktop.translation;
    const editor = state.desktop.editor;
    const wasRunning = editor ? editor.translating : false;
    translation.jobToken += 1;
    translation.status = "idle";
    translation.requestId = "";
    translation.progress = null;
    translation.error = "";
    const api = desktopApi();
    if (api && typeof api.cancelTranslation === "function") {
      try {
        Promise.resolve(api.cancelTranslation()).catch((error) => {
          console.warn("écoute: cancel translation failed", error);
        });
      } catch (error) {
        console.warn("écoute: cancel translation failed", error);
      }
    }
    if (editor) {
      editor.translating = false;
      editor.translationError = "";
    }
    if (!options.quiet && wasRunning) {
      showToast("已取消翻译，已保存的中文没有改动。");
    }
    if (!options.quiet) refreshTranslationEditor();
  }

  async function generateChineseDraft() {
    if (isAndroidClient()) {
      showEditorError("Android 版不包含本机翻译模型。可以手动填写中文，或使用从电脑同步的译文。");
      return;
    }
    const api = desktopApi();
    const editor = state.desktop.editor;
    if (
      !api ||
      typeof api.translateTranscript !== "function" ||
      !editor ||
      editor.loading ||
      editor.saving ||
      editor.translating ||
      editor.manualBusy
    ) {
      return;
    }
    syncEditorFromDom();
    const empty = firstEmptyFrenchField(editor);
    if (empty) {
      const label = empty.kind === "cue" ? "句" : "段";
      showEditorError(
        `第 ${empty.index + 1} ${label}法语还是空的，请先补上原文。`,
        empty.kind,
        empty.index,
      );
      return;
    }
    const model = selectedTranslationModel();
    if (!model) {
      showEditorError("还没有可用的翻译模型。可以手动填写中文，或先在客户端设置中选择。");
      return;
    }
    if (!model.installed) {
      showEditorError(`翻译模型「${model.name}」还没有下载，请先在客户端设置中下载。`);
      return;
    }

    const translation = state.desktop.translation;
    const sourceSignature = editorFrenchSignature(editor);
    const cues = editor.cues.map((cue) => ({
      start: cue.start,
      end: cue.end,
      text: String(cue.text || "").trim(),
    }));
    const paragraphs = editor.paragraphs.map((paragraph) => String(paragraph || "").trim());
    const token = (translation.jobToken += 1);
    const requestId = uid("translation");
    translation.status = "loading";
    translation.requestId = requestId;
    translation.progress = { phase: "starting", completed: null, total: null };
    translation.error = "";
    editor.translating = true;
    editor.translationError = "";
    clearEditorError();
    renderEditor();

    try {
      const raw = await api.translateTranscript({
        modelId: model.id,
        cues,
        paragraphs,
        requestId,
      });
      if (
        translation.jobToken !== token ||
        !state.desktop.editor ||
        state.desktop.editor !== editor
      ) {
        return;
      }
      syncEditorFromDom();
      const clean = sanitizeDesktopTranslation(
        raw && Array.isArray(raw.blocks)
          ? raw
          : Array.isArray(raw)
            ? { blocks: raw, needsReview: false }
            : null,
      );
      if (!clean) throw new Error("没有生成可用的中文译文，请稍后再试。");
      editor.translation = clean;
      editor.translationFreshSignature = sourceSignature;
      editor.translationError = "";
      editor.translating = false;
      editor.dirty = true;
      translation.status = "idle";
      translation.requestId = "";
      translation.progress = null;
      translation.error = "";
      renderEditor();
      window.requestAnimationFrame(() => {
        const first = editorFieldNode("translation", 0);
        if (first) focusWithoutScroll(first);
      });
      showToast("中文草稿已生成，检查后点「保存修改」才会保存。", { duration: 5600 });
    } catch (error) {
      if (translation.jobToken !== token) return;
      if (!state.desktop.editor || state.desktop.editor !== editor) return;
      editor.translating = false;
      translation.status = "error";
      translation.requestId = "";
      translation.progress = null;
      translation.error = desktopErrorText(error, "中文翻译没有完成，请稍后再试。");
      editor.translationError = translation.error;
      syncEditorFromDom();
      renderEditor();
      showToast(editor.translationError, { tone: "error", duration: 6500 });
      console.warn("écoute: translate transcript failed", error);
    }
  }

  async function addManualChineseBlocks() {
    const editor = state.desktop.editor;
    if (!editor || editor.loading || editor.saving || editor.translating || editor.manualBusy) {
      return;
    }
    if (editor.translation) return;
    syncEditorFromDom();
    const empty = firstEmptyFrenchField(editor);
    if (empty) {
      const label = empty.kind === "cue" ? "句" : "段";
      showEditorError(
        `第 ${empty.index + 1} ${label}法语还是空的，请先补上原文。`,
        empty.kind,
        empty.index,
      );
      return;
    }
    editor.manualBusy = true;
    clearEditorError();
    renderEditor();
    try {
      await fillEditorSourceRanges(editor);
      if (!state.desktop.editor || state.desktop.editor !== editor) return;
      if (!editor.translation) throw new Error("没有可用来填写中文的段落。");
      editor.translationError = "";
      editor.manualBusy = false;
      editor.dirty = true;
      renderEditor();
      window.requestAnimationFrame(() => {
        const first = editorFieldNode("translation", 0);
        if (first) focusWithoutScroll(first);
      });
      showToast("已按法语段落添加中文空行，填写后点「保存修改」。", { duration: 5200 });
    } catch (error) {
      if (!state.desktop.editor || state.desktop.editor !== editor) return;
      editor.manualBusy = false;
      const message = desktopErrorText(error, "没有添加中文段落。");
      editor.translationError = message;
      syncEditorFromDom();
      renderEditor();
      showToast(message, { tone: "error", duration: 6000 });
    }
  }

  async function saveTranscriptEdits() {
    const api = clientEditingApi();
    const editor = state.desktop.editor;
    if (
      !api ||
      !editor ||
      editor.loading ||
      editor.saving ||
      editor.translating ||
      editor.manualBusy
    ) {
      return;
    }
    syncEditorFromDom();
    clearEditorError();
    if (editor.conflict) return;

    const emptyFrench = firstEmptyFrenchField(editor);
    if (emptyFrench) {
      const label = emptyFrench.kind === "cue" ? "句" : "段";
      showEditorError(
        `第 ${emptyFrench.index + 1} ${label}法语不能为空。`,
        emptyFrench.kind,
        emptyFrench.index,
      );
      return;
    }
    if (!editor.revision) {
      showEditorError("还没有读到这条字幕的版本标识，无法安全保存。请关闭后重新打开。");
      return;
    }
    const serialized = serializeEditorText(editor);
    if (!serialized.trim()) {
      showEditorError("字幕内容为空，不能保存。");
      return;
    }

    const currentFrenchSignature = editorFrenchSignature(editor);
    const frenchChanged = currentFrenchSignature !== editor.originalFrenchSignature;
    const untimedTranscript = editor.cues.length === 0;
    const hasAnyTranslationText = Boolean(
      editor.translation &&
        editor.translation.blocks.some((block) => String(block.text || "").trim()),
    );
    let filledTranslationBlocks = editor.translation
      ? editor.translation.blocks
          .map((block) => ({
            start: block.start,
            end: block.end,
            text: String(block.text || "").trim(),
          }))
          .filter((block) => block.text)
      : [];
    if (untimedTranscript && hasAnyTranslationText && editor.translation) {
      filledTranslationBlocks = editor.translation.blocks.map((block) => ({
        start: null,
        end: null,
        text: String(block.text || "").trim(),
      }));
    }
    let translationForSave = null;
    if (filledTranslationBlocks.length) {
      translationForSave = {
        blocks: filledTranslationBlocks,
        needsReview: editor.translation.needsReview === true,
      };
    } else if (editor.originalTranslation && editor.originalTranslation.blocks.length) {
      // Empty drafts never replace a saved translation with nothing.
      translationForSave = cloneDesktopTranslation(editor.originalTranslation);
    }
    const generatedFromCurrentFrench = Boolean(
      editor.translationFreshSignature &&
        editor.translationFreshSignature === currentFrenchSignature,
    );
    if (translationForSave && frenchChanged && !generatedFromCurrentFrench) {
      translationForSave.needsReview = true;
    }
    const translationChanged =
      translationSignature(translationForSave) !== translationSignature(editor.originalTranslation);
    if (!frenchChanged && !translationChanged) {
      showToast(
        editor.translation && translationFilledCount(editor.translation) < editor.translation.blocks.length
          ? "没有填写完整的中文段落可保存；空白的段落会保持未保存。"
          : "没有需要保存的修改。",
      );
      return;
    }

    const payload = { id: editor.id, revision: editor.revision };
    if (frenchChanged) payload.text = serialized;
    if (translationChanged) payload.translation = translationForSave;

    editor.saving = true;
    editor.error = "";
    dom.desktopEditorError.hidden = true;
    dom.desktopEditorSave.disabled = true;
    dom.desktopEditorSave.textContent = "正在保存…";
    setDialogStatus(dom.desktopEditorStatus, "正在保存修改…");
    dom.desktopEditorBody.setAttribute("aria-busy", "true");

    try {
      const raw = await api.updateTranscript(payload);
      if (raw && (raw.conflict === true || raw.stale === true || raw.code === "stale-revision")) {
        const conflictError = new Error(
          typeof raw.message === "string" ? raw.message : "这条字幕的版本已经更新。",
        );
        conflictError.conflict = true;
        throw conflictError;
      }
      if (!raw) throw new Error("保存后没有收到字幕记录。");
      let saved = sanitizeSavedDesktopTranscript(raw, {
        id: editor.id,
        title: editor.title,
        source: editor.source,
        text: frenchChanged ? serialized : editor.originalText,
        revision: editor.revision,
        audioUrl: editor.audioUrl,
        createdAt: editor.savedAt,
        translation: translationForSave,
      });
      if (!saved) throw new Error("保存后没有收到可用的字幕记录。");
      if (!saved.revision) {
        try {
          saved = await fetchLatestDesktopSaved(editor.id, {
            id: editor.id,
            title: saved.title,
            source: saved.source,
            audioUrl: saved.audioUrl,
            text: saved.text,
            translation: saved.translation,
          });
        } catch (error) {
          console.warn("écoute: refresh saved revision failed", error);
        }
      }

      state.desktop.saved.set(saved.id, saved);
      const active = state.active;
      const applied = Boolean(
        active &&
          active.key === editor.practiceKey &&
          desktopIdForPractice(active) === saved.id &&
          !state.captions[active.key] &&
          applyDesktopSavedTranscript(active, saved),
      );
      state.desktop.bilingualModes.delete(saved.id);
      if (saved.translation) state.desktop.bilingualModes.set(saved.id, "bilingual");
      state.desktop.editorToken += 1;
      state.desktop.editor = null;
      closeModal(dom.desktopEditorDialog);
      refreshDesktopSurfaces();
      if (state.view === "today" && applied) refreshTranscriptPanel();
      const needsReview = Boolean(saved.translation && saved.translation.needsReview);
      showToast(
        needsReview
          ? "字幕修改已保存。中文译文待复核，可点「双语对照」查看。"
          : "字幕修改已保存。若已开启 WebDAV，会在后台同步。",
        { duration: 5400 },
      );
      void requestWebdavAutoSync();
    } catch (error) {
      if (!state.desktop.editor || state.desktop.editor !== editor) return;
      editor.saving = false;
      dom.desktopEditorBody.setAttribute("aria-busy", "false");
      if (isStaleRevisionError(error)) {
        editor.conflict = true;
        editor.error = "";
        editor.conflictMessage = `这条字幕已经在别处更新，为避免覆盖其他修改，本次没有保存。${desktopErrorText(
          error,
          "",
        )}`.trim();
      } else {
        editor.error = desktopErrorText(error, "修改没有保存成功，请稍后再试。");
      }
      setDialogStatus(dom.desktopEditorStatus, "");
      renderEditor();
      showToast(editor.conflict ? editor.conflictMessage : editor.error, {
        tone: "error",
        duration: 7000,
      });
      console.warn("écoute: saved transcript update failed", error);
    }
  }

  async function reloadEditorFromConflict() {
    const editor = state.desktop.editor;
    if (!editor || editor.loading || editor.saving || editor.reloading) return;
    const cached = state.desktop.saved.get(editor.id) || null;
    editor.loading = true;
    editor.reloading = true;
    editor.error = "";
    renderEditor();
    const token = (state.desktop.editorToken += 1);
    try {
      const saved = await fetchLatestDesktopSaved(editor.id, {
        id: editor.id,
        title: editor.title,
        source: editor.source,
        audioUrl: (cached && cached.audioUrl) || editor.audioUrl,
      });
      if (!state.desktop.editor || state.desktop.editor !== editor) return;
      state.desktop.saved.set(saved.id, saved);
      const practice = state.active;
      if (
        practice &&
        practice.key === editor.practiceKey &&
        desktopIdForPractice(practice) === saved.id &&
        !state.captions[practice.key]
      ) {
        applyDesktopSavedTranscript(practice, saved);
      }
      state.desktop.editor = createEditorStateFromSaved(saved, {
        token,
        focus: "translation",
        practiceKey: editor.practiceKey,
      });
      renderEditor();
      if (state.desktop.editor.translation) {
        void loadEditorSourceRanges(state.desktop.editor);
      }
      if (state.view === "today") refreshTranscriptPanel();
      showToast("已重新载入最新保存的字幕，未保存的修改已丢弃。", { duration: 5200 });
    } catch (error) {
      if (!state.desktop.editor || state.desktop.editor !== editor) return;
      editor.loading = false;
      editor.reloading = false;
      editor.conflict = true;
      editor.conflictMessage = desktopErrorText(error, "重新载入最新版本失败。");
      renderEditor();
      showToast(editor.conflictMessage, { tone: "error", duration: 6500 });
    }
  }

  function handleEditorDialogClose() {
    const editor = state.desktop.editor;
    state.desktop.editorToken += 1;
    state.desktop.editor = null;
    cancelTranslationJob({ quiet: true });
    if (dom.desktopEditorBody) {
      dom.desktopEditorBody.replaceChildren();
      dom.desktopEditorBody.removeAttribute("aria-busy");
    }
    if (dom.desktopEditorMeta) dom.desktopEditorMeta.textContent = "";
    if (dom.desktopEditorError) {
      dom.desktopEditorError.hidden = true;
      dom.desktopEditorError.textContent = "";
    }
    if (dom.desktopEditorConflict) dom.desktopEditorConflict.hidden = true;
    if (dom.desktopEditorStatus) dom.desktopEditorStatus.hidden = true;
    if (dom.desktopEditorSave) {
      dom.desktopEditorSave.disabled = false;
      dom.desktopEditorSave.textContent = "保存修改";
      dom.desktopEditorSave.title = "";
    }
    if (editor && editor.dirty) {
      showToast("已关闭编辑，未保存的修改已丢弃。", { duration: 4200 });
    }
  }

  function seekEditorTime(seconds) {
    const editor = state.desktop.editor;
    if (!editor) return;
    if (!state.active || state.active.key !== editor.practiceKey) {
      showToast("当前节目已经切换，已停止跳转。", { tone: "error" });
      return;
    }
    seekToMediaTime(Math.max(0, Number(seconds) || 0), true);
  }

  function handleEditorInput(event) {
    const target = event.target;
    if (!target || !target.matches("[data-editor-field]")) return;
    const editor = state.desktop.editor;
    if (!editor || editor.loading || editor.saving) return;
    const kind = target.dataset.editorField;
    const index = Number(target.dataset.index);
    if (!Number.isInteger(index) || index < 0) return;
    if (kind === "cue" && editor.cues[index]) {
      editor.cues[index].text = target.value;
    } else if (kind === "paragraph" && editor.paragraphs[index] !== undefined) {
      editor.paragraphs[index] = target.value;
    } else if (kind === "translation" && editor.translation && editor.translation.blocks[index]) {
      editor.translation.blocks[index].text = target.value;
    } else {
      return;
    }
    target.removeAttribute("aria-invalid");
    editor.dirty = true;
    if (dom.desktopEditorError && !dom.desktopEditorError.hidden && !editor.conflict) {
      dom.desktopEditorError.hidden = true;
      dom.desktopEditorError.textContent = "";
    }
    updateEditorReviewControls();
  }

  function updateEditorReviewControls() {
    const editor = state.desktop.editor;
    if (!editor || !editor.translation || !dom.desktopEditorBody) return;
    const review = editorReviewAffordance(editor);
    const badge = $(".editor-translation-badge", dom.desktopEditorBody);
    if (badge) {
      badge.textContent = review.badge;
      badge.classList.toggle("is-review", review.isReview);
    }
    const button = $('[data-editor-action="mark-reviewed"]', dom.desktopEditorBody);
    if (button) button.hidden = !review.show;
  }

  function handleEditorClick(event) {
    const seek = event.target.closest("[data-editor-seek]");
    if (seek && dom.desktopEditorBody && dom.desktopEditorBody.contains(seek)) {
      event.preventDefault();
      seekEditorTime(seek.dataset.editorSeek);
      return;
    }
    const trigger = event.target.closest("[data-editor-action]");
    if (!trigger || !dom.desktopEditorBody.contains(trigger) || trigger.disabled) return;
    const action = trigger.dataset.editorAction;
    if (!action) return;
    event.preventDefault();
    switch (action) {
      case "generate":
        void generateChineseDraft();
        break;
      case "manual":
        void addManualChineseBlocks();
        break;
      case "cancel-translation":
        cancelTranslationJob();
        break;
      case "mark-reviewed": {
        const editor = state.desktop.editor;
        if (!editor || !editor.translation) break;
        editor.translation.needsReview = false;
        editor.translationFreshSignature = editorFrenchSignature(editor);
        editor.dirty = true;
        clearEditorError();
        renderEditor();
        showToast("已标记为已复核；点「保存修改」才会保存。");
        window.requestAnimationFrame(() => {
          if (dom.desktopEditorSave && !dom.desktopEditorSave.disabled) {
            focusWithoutScroll(dom.desktopEditorSave);
          }
        });
        break;
      }
      case "open-model-settings":
        openDesktopSettings({ section: "translation" });
        break;
      case "load-ranges":
        void loadEditorSourceRanges(state.desktop.editor);
        break;
      default:
        break;
    }
  }

  function useOfficialTranscriptForActive() {
    const practice = state.active;
    if (!practice) return;
    const record = transcriptRecordFor(practice);
    const id = desktopIdForPractice(practice);
    if (id) state.desktop.ignoredSaved.add(id);
    cancelTranscriptRecordLoad(record);
    record.status = "idle";
    record.source = null;
    record.sourceLabel = "";
    record.cues = [];
    record.paragraphs = [];
    record.desktopId = null;
    record.desktopSavedAt = null;
    record.desktopRevision = "";
    record.translation = null;
    record.audioUrl = null;
    record.audioPaired = false;
    record.error = "";
    if (!practice.transcripts || !practice.transcripts.length) {
      record.status = "empty";
      syncAudioForActivePractice();
      refreshTranscriptPanel();
      showToast("这条节目没有官方字幕。");
      return;
    }
    ensureTranscript(practice);
    syncAudioForActivePractice();
    refreshTranscriptPanel();
    showToast(
      isAndroidClient()
        ? "已改用节目原字幕。已保存的字幕仍然保留。"
        : "已改用节目原字幕。本机生成的字幕仍然保留。",
    );
  }

  const AUDIO_SYNC_PROFILES = Object.freeze(["off", "opus-24-mono", "opus-32-stereo"]);

  // 旧版本客户端没有这个字段，一律按「不上传音频」处理。
  function normalizeAudioSyncProfile(value) {
    return typeof value === "string" && AUDIO_SYNC_PROFILES.includes(value) ? value : "off";
  }

  function sanitizeWebdavSettings(raw) {
    if (!raw || typeof raw !== "object") return null;
    return {
      url: typeof raw.url === "string" ? raw.url.trim().slice(0, 1000) : "",
      username: typeof raw.username === "string" ? raw.username.trim().slice(0, 200) : "",
      hasPassword: raw.hasPassword === true,
      enabled: raw.enabled === true,
      audioSyncProfile: normalizeAudioSyncProfile(raw.audioSyncProfile),
    };
  }

  function populateAudioSyncProfile(profile) {
    if (!dom.webdavAudioList) return;
    const value = normalizeAudioSyncProfile(profile);
    for (const input of dom.webdavAudioList.querySelectorAll("[data-webdav-audio-radio]")) {
      const selected = input.value === value;
      input.checked = selected;
      const item = input.closest("[data-webdav-audio-item]");
      if (item) item.classList.toggle("is-selected", selected);
    }
  }

  function readAudioSyncProfile() {
    if (!dom.webdavAudioList) return "off";
    const checked = dom.webdavAudioList.querySelector("[data-webdav-audio-radio]:checked");
    return normalizeAudioSyncProfile(checked ? checked.value : "");
  }

  function populateWebdavForm(settings) {
    if (!dom.webdavUrl || !dom.webdavUsername || !dom.webdavPassword || !dom.webdavEnabled) {
      return;
    }
    dom.webdavUrl.value = settings && settings.url ? settings.url : "";
    dom.webdavUsername.value = settings && settings.username ? settings.username : "";
    dom.webdavPassword.value = "";
    dom.webdavPassword.placeholder =
      settings && settings.hasPassword ? "已保存密码，留空保持不变" : "WebDAV 密码";
    dom.webdavEnabled.checked = Boolean(settings && settings.enabled);
    populateAudioSyncProfile(settings && settings.audioSyncProfile);
  }

  function webdavStatusLine() {
    const webdav = state.desktop.webdav;
    if (webdav.error) return `WebDAV：${truncateText(webdav.error, 68)}`;
    if (webdav.lastSync) {
      const counts = `字幕：上传 ${webdav.lastSync.uploaded} 条 · 下载 ${webdav.lastSync.downloaded} 条 · 冲突 ${webdav.lastSync.conflicts} 条（含收听历史）`;
      const audio = webdav.lastSync.audioWarning ? " · 音频未传完" : "";
      return `最近同步：${counts}${audio}（${formatShortDate(webdav.lastSync.at)}）`;
    }
    return webdav.status || "同步确认的字幕、打卡记录、RSS 订阅和收听历史。";
  }

  function setWebdavFeedback(message, tone = "") {
    const node = dom.webdavFeedback;
    if (!node) return;
    node.textContent = message || "";
    node.hidden = !message;
    node.classList.toggle("is-error", tone === "error");
    node.classList.toggle("is-success", tone === "success");
    node.classList.toggle("is-warning", tone === "warning");
  }

  function refreshWebdavControls() {
    const webdav = state.desktop.webdav;
    const busy = Boolean(webdav.busy);
    for (const button of [dom.webdavSave, dom.webdavTest, dom.webdavSync]) {
      if (button) button.disabled = busy || webdav.loading;
    }
    if (dom.webdavAudioList) {
      for (const input of dom.webdavAudioList.querySelectorAll("[data-webdav-audio-radio]")) {
        input.disabled = busy || webdav.loading;
      }
    }
    const summary = dom.webdavSummary;
    if (summary) summary.textContent = webdavStatusLine();
    if (isAndroidClient()) renderDesktopSidebarStatus();
  }

  function loadDesktopWebdavSettings(options = {}) {
    const api = clientWebdavApi();
    const webdav = state.desktop.webdav;
    if (!api) return Promise.resolve();
    if (webdav.loading) return webdav.loadPromise || Promise.resolve();
    if (webdav.loaded && options.force !== true) return Promise.resolve();
    webdav.loading = true;
    webdav.error = "";
    refreshWebdavControls();

    const request = (async () => {
      try {
        const raw = await api.getWebdavSettings();
        const settings = sanitizeWebdavSettings(raw) || {
          url: "",
          username: "",
          hasPassword: false,
          enabled: false,
        };
        webdav.settings = settings;
        webdav.loaded = true;
        populateWebdavForm(settings);
        setWebdavFeedback("", "");
      } catch (error) {
        webdav.error = desktopErrorText(error, "读取 WebDAV 设置失败。");
        setWebdavFeedback(webdav.error, "error");
        console.warn("écoute: WebDAV settings failed", error);
      } finally {
        webdav.loading = false;
        webdav.loadPromise = null;
        refreshWebdavControls();
        if (webdav.loaded && webdav.settings && webdav.settings.enabled) {
          scheduleStartupWebdavSync();
        }
      }
    })();

    webdav.loadPromise = request;
    return request;
  }

  function readWebdavForm() {
    return {
      url: dom.webdavUrl ? dom.webdavUrl.value.trim() : "",
      username: dom.webdavUsername ? dom.webdavUsername.value.trim() : "",
      password: dom.webdavPassword ? dom.webdavPassword.value : "",
      enabled: Boolean(dom.webdavEnabled && dom.webdavEnabled.checked),
      audioSyncProfile: readAudioSyncProfile(),
    };
  }

  function validateWebdavForm(values, options = {}) {
    if (!values.url) {
      return values.enabled || options.requireUrl ? "请填写 WebDAV 地址。" : "";
    }
    let url;
    try {
      url = new URL(values.url);
    } catch {
      return "请输入完整的 HTTP 或 HTTPS 地址。";
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return "WebDAV 地址需要以 http:// 或 https:// 开头。";
    }
    return "";
  }

  async function saveWebdavSettings(options = {}) {
    const api = clientWebdavApi();
    const webdav = state.desktop.webdav;
    if (!api) return false;
    const values = readWebdavForm();
    const validation = validateWebdavForm(values);
    if (validation) {
      setWebdavFeedback(validation, "error");
      focusFormField(dom.webdavUrl);
      return false;
    }

    webdav.busy = "save";
    refreshWebdavControls();
    setWebdavFeedback("正在保存 WebDAV 设置…");
    const previousAccount = webdav.settings
      ? `${webdav.settings.url || ""}\n${webdav.settings.username || ""}`
      : "";
    const payload = {
      url: values.url,
      username: values.username,
      enabled: values.enabled,
    };
    if (values.password) payload.password = values.password;
    // 音频压缩方式是 Windows 端的能力，安卓和浏览器不写这个字段，保持旧接口。
    if (!isAndroidClient() && dom.webdavAudioList) {
      payload.audioSyncProfile = values.audioSyncProfile;
    }

    try {
      const raw = await api.setWebdavSettings(payload);
      const settings = sanitizeWebdavSettings(raw) || {
        url: values.url,
        username: values.username,
        hasPassword: Boolean(values.password) || Boolean(webdav.settings?.hasPassword),
        enabled: values.enabled,
        audioSyncProfile: values.audioSyncProfile,
      };
      webdav.settings = settings;
      webdav.loaded = true;
      webdav.error = "";
      webdav.status = "WebDAV 设置已保存。";
      populateWebdavForm(settings);
      const nextAccount = `${settings.url || ""}\n${settings.username || ""}`;
      if (previousAccount !== nextAccount) {
        invalidateCloudPodcasts();
        if (state.view === "downloads") {
          if (state.downloads.tab === "cloud") {
            void loadCloudPodcasts({ force: true, quiet: true });
          }
          renderView({ preserveScroll: true });
        }
      }
      if (!settings.enabled) {
        webdav.initialSyncScheduled = false;
        clearHistorySyncTimer();
      } else if (!options.deferDrain) {
        scheduleStartupWebdavSync();
      }
      if (!options.quiet) setWebdavFeedback("WebDAV 设置已保存。", "success");
      return true;
    } catch (error) {
      webdav.error = desktopErrorText(error, "WebDAV 设置没有保存成功。");
      setWebdavFeedback(webdav.error, "error");
      console.warn("écoute: WebDAV save failed", error);
      return false;
    } finally {
      webdav.busy = "";
      refreshWebdavControls();
      if (!options.deferDrain) drainPendingWebdavSync();
    }
  }

  async function testWebdavConnection() {
    const api = clientWebdavApi();
    const webdav = state.desktop.webdav;
    if (!api) return;
    const validation = validateWebdavForm(readWebdavForm(), { requireUrl: true });
    if (validation) {
      setWebdavFeedback(validation, "error");
      focusFormField(dom.webdavUrl);
      return;
    }
    const saved = await saveWebdavSettings({ quiet: true, deferDrain: true });
    if (!saved) return;

    webdav.busy = "test";
    refreshWebdavControls();
    setWebdavFeedback("正在连接 WebDAV…");
    try {
      const result = await api.testWebdav();
      if (!result || result.connected !== true) throw new Error("未能连接 WebDAV。");
      webdav.status = "WebDAV 连接成功。";
      setWebdavFeedback("WebDAV 连接成功。", "success");
    } catch (error) {
      webdav.error = desktopErrorText(error, "WebDAV 连接失败，请检查地址与账号。");
      setWebdavFeedback(webdav.error, "error");
      console.warn("écoute: WebDAV test failed", error);
    } finally {
      webdav.busy = "";
      refreshWebdavControls();
      drainPendingWebdavSync();
    }
  }

  async function syncWebdavTranscripts() {
    const api = clientWebdavApi();
    const webdav = state.desktop.webdav;
    if (!api) return;
    const validation = validateWebdavForm(readWebdavForm(), { requireUrl: true });
    if (validation) {
      setWebdavFeedback(validation, "error");
      focusFormField(dom.webdavUrl);
      return;
    }
    const saved = await saveWebdavSettings({ quiet: true, deferDrain: true });
    if (!saved) return;

    ensureDesktopActivity();
    webdav.pendingAutoSync = false;
    clearHistorySyncTimer();
    webdav.busy = "sync";
    refreshWebdavControls();
    setWebdavFeedback("正在同步字幕、打卡、订阅和收听历史…");
    try {
      const sentActivity = buildWebdavActivity();
      const result = await api.syncWebdav(sentActivity);
      const { conflicts, audioWarning } = applyWebdavSyncResult(result, "同步完成", sentActivity);
      setWebdavFeedback(
        `${webdav.status} 当前播放没有切换。`,
        conflicts || audioWarning ? "warning" : "success",
      );
      const active = state.active;
      if (active && !state.captions[active.key] && !desktopDraftFor(active)) {
        void ensureDesktopSavedTranscript(active, { force: true }).then(() => {
          // 手动同步也是一次重试：之前没取到的配对音频再问一次。
          void ensurePairedAudioForTranscript(active, { force: true });
        });
      } else if (active) {
        void ensurePairedAudioForTranscript(active, { force: true });
      }
      refreshDesktopSurfaces();
    } catch (error) {
      webdav.error = desktopErrorText(error, "同步没有完成，请检查 WebDAV 设置。");
      setWebdavFeedback(webdav.error, "error");
      console.warn("écoute: WebDAV sync failed", error);
    } finally {
      webdav.busy = "";
      refreshWebdavControls();
      drainPendingWebdavSync();
    }
  }

  function applyWebdavSyncResult(result, prefix = "同步完成", sentActivity = null) {
    const webdav = state.desktop.webdav;
    const uploaded = Math.max(0, Number(result && result.uploaded) || 0);
    const downloaded = Math.max(0, Number(result && result.downloaded) || 0);
    const conflicts = Math.max(0, Number(result && result.conflicts) || 0);
    // 音频上传和字幕、收听历史是分开的：音频失败不该让整次同步看起来失败。
    const audioWarning = updateScalar(
      result && typeof result.audioSyncWarning === "string" ? result.audioSyncWarning : "",
      120,
    );
    applyActivitySyncResult(result && result.activity, sentActivity);
    applyListeningHistorySyncResult(
      result && result.activity ? result.activity.listeningHistory : undefined,
      sentActivity ? sentActivity.listeningHistory : undefined,
    );
    webdav.historyLastSyncedAt = Date.now();
    if (!historyHasPendingSync() && webdav.historySyncTimer) {
      window.clearTimeout(webdav.historySyncTimer);
      webdav.historySyncTimer = null;
    }
    webdav.lastSync = {
      at: new Date().toISOString(),
      uploaded,
      downloaded,
      conflicts,
      audioWarning,
    };
    webdav.status = `${prefix}：字幕 上传 ${uploaded} 条，下载 ${downloaded} 条，冲突 ${conflicts} 条；收听历史已一起同步。${
      audioWarning ? `音频没有全部上传：${audioWarning}` : ""
    }`;
    webdav.error = "";
    return { uploaded, downloaded, conflicts, audioWarning };
  }

  function clearHistorySyncTimer() {
    const webdav = state.desktop.webdav;
    if (!webdav.historySyncTimer) return;
    window.clearTimeout(webdav.historySyncTimer);
    webdav.historySyncTimer = null;
  }

  function queueListeningHistorySync() {
    const desktop = state.desktop;
    if (!desktop.available) return;
    const webdav = desktop.webdav;
    if (!webdav.settings || !webdav.settings.enabled) return;
    if (!historyHasPendingSync()) return;
    if (webdav.historySyncTimer) return;
    const delay = webdav.historyLastSyncedAt
      ? Math.max(
          1000,
          HISTORY_SYNC_INTERVAL_MS - (Date.now() - webdav.historyLastSyncedAt),
        )
      : HISTORY_SYNC_FIRST_MS;
    webdav.historySyncTimer = window.setTimeout(() => {
      webdav.historySyncTimer = null;
      if (historyHasPendingSync()) void requestWebdavAutoSync();
    }, delay);
  }

  function flushHistoryWebdavSync() {
    const desktop = state.desktop;
    if (!desktop.available) return;
    const webdav = desktop.webdav;
    if (!webdav.settings || !webdav.settings.enabled) return;
    if (!webdav.historySyncTimer) return;
    clearHistorySyncTimer();
    void requestWebdavAutoSync();
  }

  function scheduleStartupWebdavSync() {
    const desktop = state.desktop;
    if (!desktop.available) return;
    const webdav = desktop.webdav;
    if (!webdav.settings || !webdav.settings.enabled) return;
    if (webdav.initialSyncScheduled) return;
    webdav.initialSyncScheduled = true;
    window.setTimeout(() => {
      if (!desktop.available) return;
      if (!webdav.settings || !webdav.settings.enabled) return;
      void requestWebdavAutoSync();
    }, WEBDAV_STARTUP_SYNC_MS);
  }

  async function requestWebdavAutoSync() {
    const api = clientWebdavApi();
    const webdav = state.desktop.webdav;
    if (!api) return;
    if (webdav.busy) {
      webdav.pendingAutoSync = true;
      refreshWebdavControls();
      return;
    }
    await performBackgroundWebdavSync();
  }

  async function performBackgroundWebdavSync() {
    const api = clientWebdavApi();
    const webdav = state.desktop.webdav;
    if (!api) return;
    if (!webdav.loaded) await loadDesktopWebdavSettings();
    if (webdav.busy) {
      webdav.pendingAutoSync = true;
      refreshWebdavControls();
      return;
    }
    if (!webdav.settings || !webdav.settings.enabled) {
      webdav.pendingAutoSync = false;
      refreshWebdavControls();
      return;
    }

    ensureDesktopActivity();
    webdav.pendingAutoSync = false;
    clearHistorySyncTimer();
    webdav.busy = "background-sync";
    webdav.status = "正在后台同步最新记录…";
    refreshWebdavControls();
    try {
      const sentActivity = buildWebdavActivity();
      const result = await api.syncWebdav(sentActivity);
      const counts = applyWebdavSyncResult(result, "已自动同步", sentActivity);
      setWebdavFeedback(
        `${webdav.status}${counts.conflicts ? " 有冲突时可在下次手动同步复查。" : ""}`,
        counts.conflicts || counts.audioWarning ? "warning" : "success",
      );
      if (counts.downloaded > 0) {
        // 别的设备可能刚上传了配对音频，顺手再确认一次。
        void ensurePairedAudioForTranscript(state.active);
      }
      refreshDesktopSurfaces();
    } catch (error) {
      webdav.error = desktopErrorText(error, "WebDAV 同步没有完成。");
      webdav.status = "";
      setWebdavFeedback(webdav.error, "error");
      showToast("记录已保存在本机，但 WebDAV 同步失败；可在客户端设置中立即重试。", {
        tone: "error",
        duration: 6800,
      });
      console.warn("écoute: background WebDAV sync failed", error);
      refreshDesktopSurfaces();
    } finally {
      webdav.busy = "";
      refreshWebdavControls();
      drainPendingWebdavSync();
    }
  }

  function drainPendingWebdavSync() {
    const webdav = state.desktop.webdav;
    if (!webdav.pendingAutoSync || webdav.busy) return;
    void performBackgroundWebdavSync();
  }

  function renderDesktopSidebarStatus() {
    const node = document.querySelector("[data-desktop-sidebar]");
    const headerSettings = document.querySelector("[data-desktop-header-settings]");
    const desktop = state.desktop;
    if (!node) return;
    node.hidden = !desktop.available;
    if (headerSettings) headerSettings.hidden = !desktop.available;
    if (!desktop.available) return;

    const note = document.querySelector("[data-sidebar-note]");
    if (note) {
      note.replaceChildren(
        "订阅、打卡、收听历史和保存的字幕保存在本机；开启 WebDAV 后可同步到其他设备。",
      );
    }

    if (isAndroidClient()) {
      const statusNode = node.querySelector("[data-desktop-sidebar-status]");
      const modelNode = node.querySelector("[data-desktop-sidebar-model]");
      const webdav = desktop.webdav;
      let status = "字幕与记录保存在本机";
      let tone = "ready";
      if (webdav.busy) {
        status = "正在同步…";
        tone = "loading";
      } else if (!webdav.loaded) {
        status = "正在读取同步设置…";
        tone = "loading";
      } else if (webdav.error) {
        status = "WebDAV 同步不可用";
        tone = "error";
      } else if (webdav.settings && webdav.settings.enabled) {
        status = "WebDAV 同步已开启";
      }
      if (statusNode) statusNode.textContent = status;
      if (modelNode) modelNode.textContent = "Android 版";
      node.dataset.tone = tone;
      return;
    }

    const statusNode = node.querySelector("[data-desktop-sidebar-status]");
    const model = selectedDesktopModel();
    let status = "本机模型可用";
    let tone = "ready";
    if (desktop.modelsStatus === "loading" && !desktop.models.length) {
      status = "正在读取模型…";
      tone = "loading";
    } else if (desktop.modelsStatus === "error" && !desktop.models.length) {
      status = "本机转录不可用";
      tone = "error";
    } else if (!model) {
      status = "未找到转录模型";
      tone = "error";
    } else if (!model.installed) {
      status = `${truncateText(model.name, 18)} 待下载`;
      tone = "warning";
    } else {
      status = `${truncateText(model.name, 18)} 已就绪`;
      tone = "ready";
    }
    if (statusNode) statusNode.textContent = status;
    node.dataset.tone = tone;
    const modelNode = node.querySelector("[data-desktop-sidebar-model]");
    if (modelNode) {
      modelNode.textContent = model && model.installed ? "本机转录" : "桌面版";
    }
  }

  function desktopTranscriptStatus(practice, model) {
    const desktop = state.desktop;
    const generation = desktop.generation;
    if (isAndroidClient()) return "Android 版不包含本机转录，字幕可以从电脑同步。";
    if (desktop.modelsStatus === "loading" && !desktop.models.length) {
      return "正在读取本机模型…";
    }
    if (desktop.modelsStatus === "error" && !desktop.models.length) {
      return desktop.modelsError || "本机转录暂时不可用。";
    }
    if (generation.status === "running" && generation.practiceKey === practice.key) {
      return "正在本机转写，可能需要几分钟；结果先预览，不会自动保存。";
    }
    if (desktop.downloadingModelId) {
      const downloading = desktop.models.find((item) => item.id === desktop.downloadingModelId);
      return `正在下载模型${downloading ? `「${downloading.name}」` : ""}，完成后即可生成字幕。`;
    }
    if (generation.status === "error" && generation.practiceKey === practice.key) {
      return `生成失败：${generation.error}`;
    }
    if (!model) return "还没有可用的转录模型，请在客户端设置中选择。";
    const id = desktopIdForPractice(practice);
    const draft = id ? desktop.drafts.get(id) : null;
    if (draft) return "有一条生成结果待确认，确认后才会保存。";
    if (!model.installed) {
      const size = formatModelSize(model.sizeBytes);
      return `首次生成会下载「${model.name}」${size ? `（${size}）` : ""}与转录组件。`;
    }
    const record = state.transcriptRecords.get(practice.key);
    if (record && record.status === "ready" && record.source === "desktop" && record.desktopId === id) {
      const savedAt = record.desktopSavedAt
        ? ` · 保存于 ${formatShortDate(record.desktopSavedAt)}`
        : "";
      const audioNote =
        practice.kind === "audio" && !practice.isDemo
          ? trustedDesktopAudioUrl(record.audioUrl)
            ? " · 本机音频已匹配"
            : " · 音频版本未核对"
          : "";
      return `正在使用本机生成字幕${savedAt}${audioNote}。`;
    }
    if (id && desktop.saved.has(id) && state.captions[practice.key]) {
      return "本机有已保存的字幕，但导入字幕优先显示。";
    }
    if (practice.kind === "video") {
      return "生成时需要选择一个与当前视频同源的音频或视频版本；时间轴会按该文件计算。";
    }
    return "可在本机生成带时间轴的字幕；预览确认后才保存。";
  }

  function buildDesktopTranscriptBar(practice) {
    const desktop = state.desktop;
    if (!desktop.available || isAndroidClient() || !practice) return null;
    const model = selectedDesktopModel();
    const id = desktopIdForPractice(practice);
    const draft = id ? desktop.drafts.get(id) : null;
    const running =
      desktop.generation.status === "running" && desktop.generation.practiceKey === practice.key;
    const record = state.transcriptRecords.get(practice.key);
    const usingSaved =
      record && record.status === "ready" && record.source === "desktop" && record.desktopId === id;
    const status = desktopTranscriptStatus(practice, model);
    const statusTone =
      desktop.modelsStatus === "error" && !desktop.models.length
        ? "error"
        : desktop.generation.status === "error" && desktop.generation.practiceKey === practice.key
          ? "error"
          : running
            ? "busy"
            : model && model.installed
              ? "ready"
              : "warning";

    const controls = h("div", { class: "desktop-strip__controls" });

    controls.appendChild(
      h(
        "button",
        {
          class: `desktop-model-chip${model && !model.installed ? " is-warning" : ""}`,
          type: "button",
          "data-desktop-action": "open-settings",
          "data-section": "transcription",
          "aria-haspopup": "dialog",
          title: model
            ? `当前转录模型：${model.name}${model.installed ? "（已下载）" : "（需要下载）"}；点此打开客户端设置`
            : "打开客户端设置，选择转录模型",
        },
        icon("captions"),
        h("span", {
          class: "desktop-model-chip__name",
          text: model ? model.name : "转录模型",
        }),
        h("span", {
          class: "desktop-model-chip__state",
          text: model
            ? model.installed
              ? "已下载"
              : "需要下载"
            : desktop.modelsStatus === "loading"
              ? "读取中"
              : "去设置",
        }),
      ),
    );

    if (draft && !running) {
      controls.appendChild(
        h(
          "button",
          {
            class: "button button--primary button--small",
            type: "button",
            "data-desktop-action": "preview-draft",
          },
          icon("captions"),
          "预览并保存",
        ),
      );
    } else if (running) {
      controls.appendChild(
        h(
          "button",
          {
            class: "button button--ghost button--small",
            type: "button",
            "data-desktop-action": "cancel-generation",
          },
          icon("close"),
          "取消生成",
        ),
      );
    } else {
      controls.appendChild(
        h(
          "button",
          {
            class: "button button--primary button--small desktop-generate",
            type: "button",
            "data-desktop-action": "generate",
            disabled: !model || Boolean(desktop.downloadingModelId),
            title:
              !model
                ? "请先在客户端设置中选择一个转录模型"
                : practice.kind === "video"
                  ? "选择与当前视频同源的音频或视频版本生成字幕"
                  : "在本机生成带时间轴的字幕",
          },
          icon(model && model.installed ? "captions" : "download"),
          practice.kind === "video" ? "选择文件生成" : model && !model.installed ? "下载并生成字幕" : "生成字幕",
        ),
      );
    }

    if (usingSaved && practice.transcripts && practice.transcripts.length) {
      controls.appendChild(
        h(
          "button",
          {
            class: "tool-pill",
            type: "button",
            "data-desktop-action": "use-official",
            title: "暂时改用节目提供的字幕；本机保存的字幕仍会保留",
          },
          icon("refresh"),
          "用节目字幕",
        ),
      );
    }

    return h(
      "div",
      {
        class: `desktop-strip${statusTone === "error" ? " is-error" : ""}`,
        "data-desktop-strip": true,
        dataset: { tone: statusTone },
      },
      h(
        "div",
        { class: "desktop-strip__main" },
        h(
          "span",
          { class: "desktop-strip__badge" },
          h("span", { class: "desktop-strip__dot", "aria-hidden": "true" }),
          h("span", { text: model && model.installed ? "本机转录" : "桌面转录" }),
        ),
        h("p", {
          class: "desktop-strip__status",
          role: "status",
          "aria-live": "polite",
          text: status,
        }),
        running
          ? buildTaskProgress("transcription", desktop.generation.progress, "本机转录进度")
          : null,
      ),
      controls,
    );
  }

  function refreshDesktopBar() {
    if (state.view !== "today") return;
    const old = $(".desktop-strip");
    if (!old) return;
    const activeElement = document.activeElement;
    const hadFocus = old.contains(activeElement);
    const focusAction = hadFocus ? activeElement.dataset.desktopAction || "" : "";
    const focusSection = hadFocus ? activeElement.dataset.section || "" : "";
    const next = buildDesktopTranscriptBar(state.active);
    if (!next) {
      old.remove();
      return;
    }
    old.replaceWith(next);
    if (hadFocus) {
      const selector =
        focusAction === "open-settings" && focusSection
          ? `[data-desktop-action="open-settings"][data-section="${focusSection}"]`
          : focusAction
            ? `[data-desktop-action="${focusAction}"]`
            : "button";
      const target = next.querySelector(selector) || next.querySelector("button");
      if (target) focusWithoutScroll(target);
    }
  }

  function modelPickerSummary(models, status) {
    if (status === "loading" && !models.length) return "正在读取…";
    if (status === "error" && !models.length) return "读取失败";
    if (!models.length) return "暂无模型";
    const installed = models.filter((model) => model.installed).length;
    return `${models.length} 个模型 · ${installed} 个已下载`;
  }

  function renderModelPicker(options) {
    const {
      list,
      summary,
      models,
      status,
      error,
      selectedId,
      downloadingId,
      loadingText,
      emptyText,
      retryAction,
      downloadAction,
      radioName,
      radioAttribute,
      describeModel,
    } = options;
    if (!list) return;
    if (summary) summary.textContent = modelPickerSummary(models, status);

    if (status === "loading" && !models.length) {
      list.replaceChildren(
        h(
          "div",
          { class: "desktop-model-empty", role: "status" },
          h("span", { class: "spinner spinner--small", "aria-hidden": "true" }),
          h("span", { text: loadingText }),
        ),
      );
      return;
    }

    if (status === "error" && !models.length) {
      list.replaceChildren(
        h(
          "div",
          { class: "desktop-model-empty is-error", role: "alert" },
          h("p", { text: error || "无法读取模型列表。" }),
          h(
            "button",
            {
              class: "button button--small",
              type: "button",
              "data-desktop-action": retryAction,
            },
            icon("refresh"),
            "重试",
          ),
        ),
      );
      return;
    }

    if (!models.length) {
      list.replaceChildren(
        h(
          "div",
          { class: "desktop-model-empty" },
          h("p", { text: emptyText }),
          h(
            "button",
            {
              class: "button button--small",
              type: "button",
              "data-desktop-action": retryAction,
            },
            icon("refresh"),
            "重新读取",
          ),
        ),
      );
      return;
    }

    const items = models.map((model) => {
      const downloading = downloadingId === model.id;
      const selected = model.id === selectedId;
      const details = describeModel(model);
      const action = model.installed
        ? h("span", { class: "desktop-model-ready" }, icon("check"), "已下载")
        : h(
            "button",
            {
              class: "button button--small",
              type: "button",
              "data-desktop-action": downloadAction,
              "data-id": model.id,
              disabled: downloading || Boolean(downloadingId),
            },
            icon("download"),
            downloading ? "正在下载…" : "下载",
          );
      const radioProps = {
        class: "desktop-model-radio",
        type: "radio",
        name: radioName,
        value: model.id,
        checked: selected || undefined,
      };
      radioProps[radioAttribute] = true;

      return h(
        "div",
        {
          class: `desktop-model-item${selected ? " is-selected" : ""}`,
          "data-model-id": model.id,
        },
        h(
          "label",
          { class: "desktop-model-choice" },
          h("input", radioProps),
          h(
            "span",
            { class: "desktop-model-body" },
            h(
              "span",
              { class: "desktop-model-name" },
              model.name,
              model.installed
                ? h("span", { class: "desktop-model-tag", text: "本机" })
                : null,
            ),
            details.description
              ? h("span", { class: "desktop-model-desc", text: details.description })
              : null,
            h("span", { class: "desktop-model-meta", text: details.meta }),
          ),
        ),
        h("div", { class: "desktop-model-action" }, action),
      );
    });

    if (error) {
      items.push(h("p", { class: "desktop-model-error", role: "alert", text: error }));
    }
    list.replaceChildren(...items);
  }

  function renderDesktopModelList() {
    const desktop = state.desktop;
    renderModelPicker({
      list: dom.desktopModelList,
      summary: dom.desktopModelSummary,
      models: desktop.models,
      status: desktop.modelsStatus,
      error: desktop.downloadError || desktop.modelsError,
      selectedId: desktop.selectedModelId,
      downloadingId: desktop.downloadingModelId,
      loadingText: "正在读取本机模型…",
      emptyText: "没有找到可用的转录模型。",
      retryAction: "retry-models",
      downloadAction: "download-model",
      radioName: "desktop-model",
      radioAttribute: "data-desktop-model-radio",
      describeModel(model) {
        return {
          description: model.description,
          meta: [
            model.sizeBytes ? formatBytes(model.sizeBytes) : "",
            model.installed ? "无需再下载" : "首次使用需要下载",
          ]
            .filter(Boolean)
            .join(" · "),
        };
      },
    });
  }

  function renderTranslationModelList() {
    const translation = state.desktop.translation;
    renderModelPicker({
      list: dom.desktopTranslationModelList,
      summary: dom.desktopTranslationModelSummary,
      models: translation.models,
      status: translation.modelsStatus,
      error: translation.downloadError || translation.modelsError,
      selectedId: translation.selectedModelId,
      downloadingId: translation.downloadingModelId,
      loadingText: "正在读取翻译模型…",
      emptyText: "没有可用的翻译模型。仍然可以手动填写中文。",
      retryAction: "retry-translation-models",
      downloadAction: "download-translation-model",
      radioName: "desktop-translation-model",
      radioAttribute: "data-translation-model-radio",
      describeModel(model) {
        return {
          description: translationModelNote(model),
          meta: [
            model.sizeBytes ? formatModelSize(model.sizeBytes) : "",
            model.installed ? "无需再下载" : "首次使用需要下载",
          ]
            .filter(Boolean)
            .join(" · "),
        };
      },
    });
  }

  let desktopSettingsReturnFocus = null;

  function focusDesktopSettingsSection(section) {
    if (!section) return;
    const targets = {
      transcription: dom.desktopModelList,
      translation: dom.desktopTranslationModelList,
      webdav: dom.webdavUrl,
    };
    const target = targets[section];
    if (!target) return;
    const heading = target.closest(".desktop-settings__section")?.querySelector("h3");
    window.requestAnimationFrame(() => {
      const focusTarget = heading || target;
      try {
        focusTarget.scrollIntoView({
          block: "start",
          behavior: prefersReducedMotion() ? "auto" : "smooth",
        });
      } catch {
        /* noop */
      }
      if (heading && !heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
      focusWithoutScroll(focusTarget);
    });
  }

  function openDesktopSettings(options = {}) {
    const desktop = state.desktop;
    if (!desktop.available) {
      showToast(
        isAndroidClient()
          ? "设置只在 Android 客户端内可用。"
          : "本机转录只在桌面版可用。",
        { tone: "error" },
      );
      return;
    }
    const section = typeof options.section === "string" ? options.section : "";
    const alreadyOpen = Boolean(dom.desktopSettingsDialog && dom.desktopSettingsDialog.open);
    if (!alreadyOpen) desktopSettingsReturnFocus = document.activeElement;
    refreshWebdavControls();
    populateWebdavForm(desktop.webdav.settings || { url: "", username: "", hasPassword: false, enabled: false });
    if (desktop.webdav.error) setWebdavFeedback(desktop.webdav.error, "error");
    else setWebdavFeedback("", "");
    openModal(dom.desktopSettingsDialog);
    refreshUpdatesPanel();
    if (!isAndroidClient()) {
      renderDesktopModelList();
      renderTranslationModelList();
      if (desktop.modelsStatus === "idle" || (desktop.modelsStatus === "error" && !desktop.models.length)) {
        void loadDesktopModels();
      }
      if (
        desktop.translation.modelsStatus === "idle" ||
        (desktop.translation.modelsStatus === "error" && !desktop.translation.models.length)
      ) {
        void loadTranslationModels();
      }
    }
    if (!desktop.webdav.loaded) void loadDesktopWebdavSettings();
    const targetSection = isAndroidClient() ? "webdav" : section;
    if (targetSection) focusDesktopSettingsSection(targetSection);
  }

  function refreshDesktopSettingsModels() {
    if (isAndroidClient()) return;
    if (!dom.desktopSettingsDialog || !dom.desktopSettingsDialog.open) return;
    renderDesktopModelList();
    renderTranslationModelList();
  }

  function refreshDesktopSurfaces(options = {}) {
    renderDesktopSidebarStatus();
    refreshDesktopBar();
    if (options.settings) refreshDesktopSettingsModels();
    if (options.webdav) refreshWebdavControls();
  }

  function configurePlatformChrome() {
    document.documentElement.dataset.platform = state.platform;
    // 音频压缩只在 Windows 上传时才有意义，安卓和浏览器不显示这个选项。
    if (dom.webdavAudioField) dom.webdavAudioField.hidden = state.platform !== PLATFORM.desktop;
    if (!isAndroidClient()) return;

    const settingsDialog = dom.desktopSettingsDialog;
    const settingsEyebrow = settingsDialog?.querySelector(".dialog__head .eyebrow");
    if (settingsEyebrow) settingsEyebrow.textContent = "Android · 同步";
    const settingsIntro = settingsDialog?.querySelector(".dialog__intro");
    if (settingsIntro) {
      settingsIntro.textContent =
        "在这里配置 WebDAV 同步。Android 版不包含本机转录与翻译模型；在电脑上生成的确认字幕和中文译文可以通过 WebDAV 同步到这里。";
    }
    const nativeSections = settingsDialog?.querySelectorAll(
      '[data-desktop-settings-section="transcription"], [data-desktop-settings-section="translation"]',
    ) || [];
    for (const section of nativeSections) section.hidden = true;
    if (dom.webdavPasswordNote) {
      dom.webdavPasswordNote.textContent =
        "密码由 Android 应用保存，这里不会显示已保存的密码；留空表示保持现有密码不变。";
    }

    const editorDialog = dom.desktopEditorDialog;
    const editorEyebrow = editorDialog?.querySelector(".dialog__head .eyebrow");
    if (editorEyebrow) editorEyebrow.textContent = "已保存字幕 · 修改";
    const editorIntro = editorDialog?.querySelector(".dialog__intro");
    if (editorIntro) {
      editorIntro.textContent =
        "逐句校对法语字幕，或补充和修改中文译文。中文可以从电脑同步，也可以在这里手动填写。时间轴会原样保留，不需要手动填写字幕格式；点「保存修改」才会写入本机。";
    }
  }

  function initDesktop() {
    state.platform = platformFromBridge();
    const api = clientApi();
    state.desktop.available = Boolean(api);
    configurePlatformChrome();
    if (!api) return;
    setupDesktopTaskProgress(api);
    loadDesktopActivity();
    initClientUpdates();
    renderDesktopSidebarStatus();
    if (!isAndroidClient()) void loadDesktopModels();
    void loadDesktopWebdavSettings();
  }

  /* ------------------------------------------------------------------
     Client updates (GitHub Releases)
     ------------------------------------------------------------------ */

  function clientUpdateApi() {
    const api = clientApi();
    return api && typeof api.checkForUpdates === "function" ? api : null;
  }

  function updateScalar(value, limit = 80) {
    let text = "";
    if (typeof value === "string") text = value;
    else if (typeof value === "number" && Number.isFinite(value)) text = String(value);
    if (!text) return "";
    text = wellFormedText(text).replace(/\s+/g, " ").trim();
    return text ? clipText(text, limit) : "";
  }

  function updateExternalUrl(value) {
    const url = shareableHttpUrl(value);
    return url && url.startsWith("https://") ? url : null;
  }

  function updateSettingsInfo(raw) {
    if (!raw || typeof raw !== "object") return null;
    const version = updateScalar(raw.version, 40);
    const build = updateScalar(raw.build, 60);
    return version || build ? { version, build } : null;
  }

  function updateReleaseInfo(raw) {
    if (!raw || typeof raw !== "object") return null;
    const version = updateScalar(raw.version, 40);
    const tag = updateScalar(raw.tag, 80);
    if (!version && !tag) return null;
    const releaseUrl = updateExternalUrl(raw.releaseUrl);
    const downloadUrl = updateExternalUrl(raw.downloadUrl);
    // A release without an HTTPS page is not useful to show; the native side
    // already reports those as latest: null.
    if (!releaseUrl && !downloadUrl) return null;
    return {
      version,
      build: updateScalar(raw.build, 60),
      tag,
      releaseUrl,
      downloadUrl,
    };
  }

  // `latest: null` means the native check could not produce usable release
  // metadata (offline, rate limit, bad asset). It is not an up-to-date answer.
  function parseUpdateResult(raw) {
    if (!raw || typeof raw !== "object") return null;
    const latest = updateReleaseInfo(raw.latest);
    if (!latest) return null;
    return {
      current: updateSettingsInfo(raw.current),
      latest,
      updateAvailable: raw.updateAvailable === true,
    };
  }

  function updateReleaseIdentity(release) {
    if (!release) return "";
    return release.tag || [release.version, release.build].filter(Boolean).join("-");
  }

  function updateDisplayVersion(release) {
    if (!release) return "";
    if (release.version) return /^\d/.test(release.version) ? `v${release.version}` : release.version;
    return release.tag || "";
  }

  function updateReleaseLabel(release) {
    if (!release) return "";
    const version = updateDisplayVersion(release);
    const build = release.build ? `构建 ${release.build}` : "";
    if (version && build) return `${version}（${build}）`;
    return version || build;
  }

  function updateVersionLine(info) {
    if (info) {
      const parts = [];
      const version = updateDisplayVersion(info);
      if (version) parts.push(version);
      if (info.build) parts.push(`构建 ${info.build}`);
      if (parts.length) {
        return parts[0].startsWith("构建 ") ? `当前${parts[0]}` : `当前 ${parts.join(" · ")}`;
      }
      return "当前版本未知";
    }
    return state.desktop.updates.infoStatus === "loading" ||
      state.desktop.updates.infoStatus === "idle"
      ? "正在读取当前版本…"
      : "当前版本未知";
  }

  function updateCheckedAtLabel(timestamp) {
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return "";
    try {
      return new Intl.DateTimeFormat("zh-CN", {
        month: "long",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }).format(date);
    } catch {
      return formatShortDate(date);
    }
  }

  function updateStatusMessage() {
    const updates = state.desktop.updates;
    const knownLatest = updates.updateAvailable ? updates.latest : null;
    switch (updates.status) {
      case "checking":
        return "正在向 GitHub Releases 检查新版本…";
      case "error":
        return knownLatest
          ? "这次没有检查成功，仍可下载上次发现的新版本。"
          : updates.error || "暂时无法检查更新，请稍后重试。";
      case "current":
        return "已是最新版本。";
      case "available": {
        const label = updateReleaseLabel(knownLatest);
        return label
          ? `发现新版本 ${label}。下载后按系统提示安装。`
          : "发现新版本。下载后按系统提示安装。";
      }
      default: {
        if (updates.lastCheckAt) {
          const at = updateCheckedAtLabel(updates.lastCheckAt);
          if (at) return `上次检查：${at}。`;
        }
        return "从 GitHub Releases 检查新版本。";
      }
    }
  }

  function renderUpdates() {
    const updates = state.desktop.updates;
    const section = dom.updateSection;
    if (!section) return;
    const visible = Boolean(state.desktop.available && updates.supported);
    section.hidden = !visible;
    if (!visible) return;

    const checking = updates.status === "checking";
    section.setAttribute("aria-busy", checking ? "true" : "false");
    section.dataset.updateState = updates.status;
    if (dom.updateCard) dom.updateCard.dataset.updateState = updates.status;
    if (dom.updateVersion) dom.updateVersion.textContent = updateVersionLine(updates.info);

    if (dom.updateStatus) {
      dom.updateStatus.replaceChildren(
        ...(checking ? [h("span", { class: "update-card__spinner", "aria-hidden": "true" })] : []),
        h("span", { text: updateStatusMessage() }),
      );
    }

    const knownLatest = updates.updateAvailable ? updates.latest : null;
    if (dom.updateCheck) {
      dom.updateCheck.disabled = checking;
      dom.updateCheck.setAttribute("aria-busy", checking ? "true" : "false");
      dom.updateCheck.textContent = checking
        ? "正在检查…"
        : updates.status === "error"
          ? "重试检查"
          : "检查更新";
    }

    const downloadUrl = knownLatest ? knownLatest.downloadUrl : "";
    const releaseUrl = knownLatest ? knownLatest.releaseUrl : "";
    const primaryUrl = downloadUrl || releaseUrl;
    if (dom.updateDownload) {
      dom.updateDownload.hidden = !primaryUrl;
      if (primaryUrl) {
        dom.updateDownload.href = primaryUrl;
        dom.updateDownload.title = downloadUrl
          ? "在浏览器中下载新版安装包"
          : "在浏览器中打开新版发布页";
        if (dom.updateDownloadLabel) {
          dom.updateDownloadLabel.textContent = downloadUrl ? "下载新版" : "打开发布页";
        }
      } else {
        dom.updateDownload.removeAttribute("href");
      }
    }
    if (dom.updateRelease) {
      const showNotesLink = Boolean(downloadUrl && releaseUrl);
      dom.updateRelease.hidden = !showNotesLink;
      if (showNotesLink) dom.updateRelease.href = releaseUrl;
      else dom.updateRelease.removeAttribute("href");
    }
  }

  function readUpdateLastCheck() {
    const stored = readJson(STORAGE.updateLastCheck, null);
    const date = typeof stored === "string" ? parseDate(stored) : null;
    if (!date) return 0;
    const time = date.getTime();
    return time > 0 && time <= Date.now() ? time : 0;
  }

  function updateCheckDue() {
    const updates = state.desktop.updates;
    if (!updates.lastCheckAt) return true;
    return Date.now() - updates.lastCheckAt >= UPDATE_CHECK_INTERVAL_MS;
  }

  function updateRetryGapRemaining() {
    const updates = state.desktop.updates;
    if (!updates.lastAttemptAt) return 0;
    return Math.max(0, UPDATE_CHECK_RETRY_GAP_MS - (Date.now() - updates.lastAttemptAt));
  }

  function setupUpdateLinkTargets() {
    const opensNewWindow = state.platform === PLATFORM.desktop;
    for (const anchor of [dom.updateDownload, dom.updateRelease]) {
      if (!anchor) continue;
      if (opensNewWindow) {
        anchor.setAttribute("target", "_blank");
        anchor.setAttribute("rel", "noopener noreferrer");
      } else {
        // Android's WebViewClient opens main-frame http(s) links externally;
        // a plain same-target anchor is what reaches shouldOverrideUrlLoading.
        anchor.removeAttribute("target");
        anchor.setAttribute("rel", "noreferrer");
      }
    }
  }

  function scheduleAutoUpdateCheck(delay = UPDATE_CHECK_START_DELAY_MS, options = {}) {
    const updates = state.desktop.updates;
    if (!updates.supported || updates.timer || updates.status === "checking") return;
    const force = options.force === true || updates.retryOnReconnect === true;
    if (!force && !updateCheckDue()) return;
    const wait = Math.max(0, Number(delay) || 0);
    // A reconnect/foreground trigger that lands inside the failed-check gap is
    // still useful. Wait out the rest of the gap instead of dropping it.
    const gap = updateRetryGapRemaining();
    updates.timer = window.setTimeout(() => {
      updates.timer = null;
      void checkClientUpdates({ automatic: true, force });
    }, gap > 0 ? Math.max(wait, gap) : wait);
  }

  async function loadUpdateInfo() {
    const api = clientUpdateApi();
    const updates = state.desktop.updates;
    if (!api || typeof api.getUpdateInfo !== "function") {
      if (!updates.info) updates.infoStatus = "error";
      renderUpdates();
      return;
    }
    if (updates.infoStatus === "loading") return;
    updates.infoStatus = "loading";
    try {
      const info = updateSettingsInfo(await api.getUpdateInfo());
      if (info) updates.info = info;
      updates.infoStatus = updates.info ? "ready" : "error";
    } catch (error) {
      updates.infoStatus = updates.info ? "ready" : "error";
      console.warn("écoute: update info failed", error);
    }
    renderUpdates();
  }

  function applyUpdateResult(result) {
    const updates = state.desktop.updates;
    const now = Date.now();
    if (result.current) updates.info = result.current;
    if (updates.info) updates.infoStatus = "ready";
    updates.latest = result.latest;
    updates.updateAvailable = result.updateAvailable === true;
    updates.status = updates.updateAvailable ? "available" : "current";
    updates.error = "";
    updates.retryOnReconnect = false;
    updates.lastAttemptAt = now;
    // Only a usable release answer starts the 12 hour cooldown; a failed or
    // rate-limited check must stay retryable.
    updates.lastCheckAt = now;
    writeJson(STORAGE.updateLastCheck, new Date(now).toISOString());

    if (updates.updateAvailable) {
      const identity = updateReleaseIdentity(result.latest);
      if (identity && updates.seenTag !== identity) {
        const settingsOpen = Boolean(dom.desktopSettingsDialog && dom.desktopSettingsDialog.open);
        updates.seenTag = identity;
        writeJson(STORAGE.updateSeenTag, identity);
        if (!settingsOpen) {
          showToast(
            `发现新版本 ${updateReleaseLabel(result.latest) || identity}，可在「客户端设置」中下载。`,
            { duration: 6500 },
          );
        }
      }
    }
    renderUpdates();
  }

  async function checkClientUpdates(options = {}) {
    const api = clientUpdateApi();
    const updates = state.desktop.updates;
    const manual = options.manual === true;
    if (!api || !updates.supported || updates.status === "checking") return false;
    if (manual && updates.timer) {
      window.clearTimeout(updates.timer);
      updates.timer = null;
    }

    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    if (offline) {
      if (!manual) {
        // Remember that this automatic check could not run, so the next online
        // event can retry it even inside the 12 hour cooldown.
        updates.retryOnReconnect = true;
        return false;
      }
      updates.status = "error";
      updates.error = "当前没有网络连接，联网后再试一次。";
      renderUpdates();
      return false;
    }

    if (!manual) {
      if (!options.force && !updateCheckDue()) return false;
      const now = Date.now();
      if (updates.lastAttemptAt && now - updates.lastAttemptAt < UPDATE_CHECK_RETRY_GAP_MS) {
        scheduleAutoUpdateCheck(updateRetryGapRemaining(), { force: options.force === true });
        return false;
      }
    }

    updates.requestToken += 1;
    const token = updates.requestToken;
    updates.status = "checking";
    updates.error = "";
    updates.lastAttemptAt = Date.now();
    renderUpdates();

    try {
      const parsed = parseUpdateResult(await api.checkForUpdates());
      if (token !== updates.requestToken) return false;
      if (!parsed) {
        updates.status = "error";
        updates.error = "暂时无法获取新版本信息，请稍后重试。";
        renderUpdates();
        return false;
      }
      applyUpdateResult(parsed);
      return true;
    } catch (error) {
      if (token !== updates.requestToken) return false;
      updates.status = "error";
      updates.error = "暂时无法检查更新，请稍后重试。";
      console.warn("écoute: update check failed", error);
      renderUpdates();
      return false;
    }
  }

  function initClientUpdates() {
    const updates = state.desktop.updates;
    updates.supported = Boolean(state.desktop.available && clientUpdateApi());
    setupUpdateLinkTargets();
    if (!updates.supported) {
      renderUpdates();
      return;
    }
    updates.lastCheckAt = readUpdateLastCheck();
    const storedSeen = readJson(STORAGE.updateSeenTag, "");
    updates.seenTag = typeof storedSeen === "string" ? updateScalar(storedSeen, 120) : "";
    renderUpdates();
    void loadUpdateInfo();
    // A restart has the cooldown but not the previously found release, so make
    // one non-blocking startup check instead of hiding a known update behind
    // the cooldown. Online/foreground checks still respect the 12 hours.
    scheduleAutoUpdateCheck(UPDATE_CHECK_START_DELAY_MS, { force: true });
  }

  function refreshUpdatesPanel() {
    const updates = state.desktop.updates;
    if (!updates.supported) return;
    renderUpdates();
    if (!updates.info && updates.infoStatus !== "loading") void loadUpdateInfo();
    if (updateCheckDue()) scheduleAutoUpdateCheck(300);
  }

  /* ------------------------------------------------------------------
     Transcript loading
     ------------------------------------------------------------------ */

  function transcriptRecordFor(practice) {
    if (!state.transcriptRecords.has(practice.key)) {
      state.transcriptRecords.set(practice.key, {
        status: "idle",
        source: null,
        sourceLabel: "",
        format: null,
        cues: [],
        paragraphs: [],
        name: "",
        importedAt: null,
        error: "",
        slow: false,
        loadToken: 0,
        controller: null,
        slowTimer: null,
        timeoutTimer: null,
        transcriptUrl: null,
        language: "",
        audioUrl: null,
        translation: null,
        desktopRevision: "",
      });
    }
    return state.transcriptRecords.get(practice.key);
  }

  function applyImportedCaptionToRecord(record, caption) {
    record.status = "ready";
    record.source = "imported";
    record.sourceLabel = "导入字幕";
    record.format = caption.format;
    record.cues = caption.cues;
    record.paragraphs = caption.paragraphs;
    record.name = caption.name;
    record.importedAt = caption.importedAt;
    record.error = "";
    record.slow = false;
    record.transcriptUrl = null;
    record.audioUrl = null;
    record.audioPaired = false;
    record.translation = null;
    record.desktopRevision = "";
    syncAudioForActivePractice();
  }

  function ensureTranscript(practice) {
    const record = transcriptRecordFor(practice);
    const imported = state.captions[practice.key];
    if (imported) {
      applyImportedCaptionToRecord(record, imported);
      return record;
    }
    if (record.source === "imported") {
      record.status = "idle";
      record.cues = [];
      record.paragraphs = [];
      record.source = null;
      record.importedAt = null;
    }
    if (record.status !== "idle") return record;
    if (!practice.transcripts || !practice.transcripts.length) {
      record.status = "empty";
      return record;
    }
    startTranscriptLoad(practice, record, practice.transcripts[0], { force: false });
    return record;
  }

  function clearTranscriptTimers(record) {
    if (record.slowTimer) {
      window.clearTimeout(record.slowTimer);
      record.slowTimer = null;
    }
    if (record.timeoutTimer) {
      window.clearTimeout(record.timeoutTimer);
      record.timeoutTimer = null;
    }
  }

  function cancelTranscriptRecordLoad(record) {
    if (!record) return;
    if (record.controller) {
      try {
        record.controller.abort();
      } catch {
        /* noop */
      }
    }
    clearTranscriptTimers(record);
    record.loadToken += 1;
    record.controller = null;
    record.slow = false;
  }

  function startTranscriptLoad(practice, record, candidate, options = {}) {
    if (!candidate || !candidate.url) {
      record.status = "empty";
      return;
    }
    if (record.controller) {
      try {
        record.controller.abort();
      } catch {
        /* noop */
      }
    }
    clearTranscriptTimers(record);
    record.loadToken += 1;
    const token = record.loadToken;
    record.status = "loading";
    record.source = practice.isDemo ? "demo" : "remote";
    record.sourceLabel = practice.isDemo ? "示范字幕" : "节目字幕";
    record.format = candidate.type || "vtt";
    record.cues = [];
    record.paragraphs = [];
    record.error = "";
    record.slow = false;
    record.name = "";
    record.importedAt = null;
    record.transcriptUrl = candidate.url;
    record.language = candidate.language || "";
    record.audioUrl = null;
    record.audioPaired = false;
    record.translation = null;
    record.desktopRevision = "";
    record.controller = new AbortController();
    const controller = record.controller;
    let timedOut = false;

    record.slowTimer = window.setTimeout(() => {
      if (record.loadToken !== token) return;
      record.slow = true;
      updateTranscriptSlowLabel(practice);
    }, TRANSCRIPT_SLOW_MS);

    record.timeoutTimer = window.setTimeout(() => {
      if (record.loadToken !== token) return;
      timedOut = true;
      try {
        controller.abort();
      } catch {
        /* noop */
      }
    }, TRANSCRIPT_TIMEOUT_MS);

    const direct = practice.isDemo || String(candidate.url).startsWith("/");
    const endpoint = direct
      ? candidate.url
      : `/api/transcript?url=${encodeURIComponent(candidate.url)}`;

    const request = direct
      ? fetch(endpoint, { cache: "no-cache", signal: controller.signal }).then(async (response) => {
          if (!response.ok) throw new Error(`http-${response.status}`);
          const text = await response.text();
          if (!text || !text.trim()) throw new Error("empty-captions");
          return { text, type: candidate.type };
        })
      : fetchJson(endpoint, { signal: controller.signal }).then((payload) => {
          if (typeof payload.text !== "string" || !payload.text.trim()) {
            throw new Error("empty-captions");
          }
          return {
            text: payload.text,
            type: payload.type || candidate.type,
          };
        });

    request
      .then((payload) => {
        if (record.loadToken !== token) return;
        const parsed = parseCaptionText(payload.text, payload.type || candidate.type);
        record.status = "ready";
        record.source = practice.isDemo ? "demo" : "remote";
        record.sourceLabel = practice.isDemo ? "示范字幕" : "节目字幕";
        record.format = parsed.format;
        record.cues = parsed.cues;
        record.paragraphs = parsed.paragraphs;
        record.error = "";
        record.slow = false;
        record.controller = null;
        clearTranscriptTimers(record);
        refreshTranscriptViewIfActive(practice);
      })
      .catch((error) => {
        if (record.loadToken !== token) return;
        if (error && error.name === "AbortError" && !timedOut) return;
        record.status = "error";
        record.error = timedOut
          ? "字幕读取超时了，请稍后再试。"
          : /unreadable|empty-captions/.test(String(error && error.message))
            ? "这份字幕没有可识别的文本或时间轴。"
            : formatErrorForUser("transcript", error);
        record.slow = false;
        record.controller = null;
        clearTranscriptTimers(record);
        console.warn("écoute: transcript failed", candidate.url, error);
        refreshTranscriptViewIfActive(practice);
      });
  }

  function retryTranscriptForActive() {
    const practice = state.active;
    if (!practice) return;
    const record = transcriptRecordFor(practice);
    if (record.controller) {
      try {
        record.controller.abort();
      } catch {
        /* noop */
      }
    }
    clearTranscriptTimers(record);
    record.loadToken += 1;
    record.status = "idle";
    record.error = "";
    record.source = null;
    record.cues = [];
    record.paragraphs = [];
    record.audioUrl = null;
    record.audioPaired = false;
    record.translation = null;
    record.desktopRevision = "";
    const imported = state.captions[practice.key];
    if (imported) {
      applyImportedCaptionToRecord(record, imported);
    } else {
      ensureTranscript(practice);
    }
    syncAudioForActivePractice();
    refreshTranscriptPanel();
  }

  function updateTranscriptSlowLabel(practice) {
    if (!practice || state.active.key !== practice.key || state.view !== "today") return;
    const note = $("[data-transcript-loading-note]");
    if (note) note.textContent = "网络较慢，仍在读取字幕…";
  }

  function refreshTranscriptViewIfActive(practice) {
    if (state.view !== "today" || !practice || state.active.key !== practice.key) return;
    syncAudioForActivePractice();
    refreshTranscriptPanel();
  }

  /* ------------------------------------------------------------------
     Route / view shell
     ------------------------------------------------------------------ */

  function routeFromHash() {
    const raw = window.location.hash.replace(/^#\/?/, "").trim();
    return ROUTES.includes(raw) ? raw : "today";
  }

  function updateNavigation() {
    for (const link of $all("[data-nav]")) {
      if (link.dataset.nav === state.view) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    const titles = {
      today: "正在练习 · écoute.",
      history: "收听历史 · écoute.",
      downloads: "已下载节目 · écoute.",
      subscriptions: "订阅节目 · écoute.",
      checkin: "打卡 · écoute.",
    };
    document.title = titles[state.view] || "écoute. · 法语听力日课";
  }

  function cleanupVideoPlayer() {
    const yt = state.youtube;
    yt.token += 1;
    yt.mode = "idle";
    yt.practiceKey = null;
    yt.frame = null;
    yt.fallbackFrame = null;
    yt.fallbackTime = 0;
    yt.fallbackPlaying = false;
    yt.pendingSeek = null;
    if (yt.pollTimer) {
      window.clearInterval(yt.pollTimer);
      yt.pollTimer = null;
    }
    if (yt.slowTimer) {
      window.clearTimeout(yt.slowTimer);
      yt.slowTimer = null;
    }
    if (yt.readyTimer) {
      window.clearTimeout(yt.readyTimer);
      yt.readyTimer = null;
    }
    if (yt.player) {
      try {
        yt.player.destroy();
      } catch {
        /* noop */
      }
      yt.player = null;
    }
  }

  function renderView(options = {}) {
    const preserveScroll = options.preserveScroll !== false;
    const previousScroll = window.scrollY;
    cleanupVideoPlayer();
    if (state.active.kind === "video") pauseAudio();
    updateNavigation();
    updateAllStreakLabels();

    const fragment = document.createDocumentFragment();
    if (state.view === "today") {
      fragment.appendChild(buildTodayView());
    } else if (state.view === "history") {
      fragment.appendChild(buildHistoryView());
    } else if (state.view === "downloads") {
      if (
        state.downloads.available &&
        !state.downloads.loaded &&
        !state.downloads.loading &&
        !state.downloads.error
      ) {
        void loadDownloads({ quiet: true });
      }
      if (state.downloads.available) {
        const downloads = state.downloads;
        const cloud = downloads.cloud;
        const needsCloud =
          cloud.available &&
          !cloud.loading &&
          !cloud.loaded &&
          !cloud.error &&
          (downloads.tab === "cloud" || downloads.items.length > 0);
        if (needsCloud) void loadCloudPodcasts({ quiet: true });
      }
      fragment.appendChild(buildDownloadsView());
    } else if (state.view === "subscriptions") {
      fragment.appendChild(buildSubscriptionsView());
    } else {
      fragment.appendChild(buildCheckinView());
    }

    dom.view.replaceChildren(fragment);
    if (preserveScroll) {
      window.scrollTo({ top: previousScroll, left: 0, behavior: "auto" });
    }

    if (state.view === "today") {
      syncAudioForActivePractice();
      applyPendingListeningResume();
      syncAudioUI();
      if (state.active.kind === "video") initVideoPlayer();
      updateActiveCueForCurrentTime(currentMediaTime());
      if (state.desktop.available) void ensureDesktopSavedTranscript(state.active);
    }

    updateMiniPlayer();

    if (options.focusSelector) {
      window.requestAnimationFrame(() => {
        const target = $(options.focusSelector);
        if (target) focusWithoutScroll(target);
      });
    }
  }

  function focusWithoutScroll(node) {
    if (!node || typeof node.focus !== "function") return;
    try {
      node.focus({ preventScroll: true });
    } catch {
      node.focus();
    }
  }

  function handleRouteChange(options = {}) {
    const next = routeFromHash();
    const changed = next !== state.view;
    state.view = next;
    if (changed && next === "downloads" && state.downloads.available) {
      void reloadDownloadsFromBackend();
    }
    renderView({ preserveScroll: !changed });
    updateNavigation();

    if (changed) {
      window.scrollTo({ top: 0, left: 0, behavior: "auto" });
      if (state.pendingPracticeFocus) {
        state.pendingPracticeFocus = false;
        window.requestAnimationFrame(() => {
          const practice = $(".practice-hero") || $(".practice-title");
          if (practice) {
            practice.scrollIntoView({
              block: "start",
              behavior: prefersReducedMotion() ? "auto" : "smooth",
            });
          }
          const title = $(".practice-title");
          if (title) focusWithoutScroll(title);
        });
      } else {
        window.requestAnimationFrame(() => {
          const heading = $(".page-head h1");
          if (heading) focusWithoutScroll(heading);
        });
      }
    }
  }

  function activatePractice(practice, origin = "library") {
    if (!practice) return;
    const same = state.active && state.active.key === practice.key;
    if (!same) {
      flushPlaybackProgress();
      clearSystemMedia();
      resetListeningSession(practice);
    }
    if (
      pendingListeningResume &&
      ((origin !== "history" && origin !== "downloads") ||
        pendingListeningResume.key !== practice.key)
    ) {
      pendingListeningResume = null;
    }
    state.active = practice;
    state.activeOrigin = origin;
    lastActiveCueIndex = -1;
    if (!same) void ensurePracticeLocalAudio(practice);

    if (state.view !== "today") {
      state.pendingPracticeFocus = true;
      if (window.location.hash === "#/today") {
        handleRouteChange();
      } else {
        window.location.hash = "#/today";
      }
    } else if (same) {
      const title = $(".practice-title");
      if (title) focusWithoutScroll(title);
    } else {
      renderView({ preserveScroll: true });
      window.requestAnimationFrame(() => {
        const practiceEl = $(".practice-hero");
        if (practiceEl) {
          practiceEl.scrollIntoView({
            block: "start",
            behavior: prefersReducedMotion() ? "auto" : "smooth",
          });
        }
        const title = $(".practice-title");
        if (title) focusWithoutScroll(title);
      });
    }
  }

  /* ------------------------------------------------------------------
     Audio player
     ------------------------------------------------------------------ */

  function activeIsAudio() {
    return Boolean(state.active && state.active.kind === "audio");
  }

  function audioMatchesActive() {
    return Boolean(
      audio &&
        activeIsAudio() &&
        audio.dataset.practiceKey === state.active.key,
    );
  }

  function pauseAudio() {
    resumePlaybackAfterAudioSwap = "";
    if (audio && !audio.paused) {
      try {
        audio.pause();
      } catch {
        /* noop */
      }
    }
  }

  function activeAudioSourceUrl(practice = state.active) {
    if (!practice || practice.kind !== "audio") return "";
    const preview = state.desktop.preview;
    if (
      preview &&
      preview.draft &&
      preview.draft.practiceKey === practice.key &&
      desktopIdForPractice(practice) === preview.draft.id
    ) {
      const previewAudio = trustedDesktopAudioUrl(preview.draft.audioUrl);
      if (previewAudio) return previewAudio;
    }
    const record = state.transcriptRecords.get(practice.key);
    if (
      record &&
      record.status === "ready" &&
      record.source === "desktop" &&
      !state.captions[practice.key]
    ) {
      // 已核对的同步音频优先于普通 RSS 下载，避免又播回带广告的原始音频。
      const savedAudio = transcriptAudioSourceUrl(record.audioUrl);
      if (savedAudio) return savedAudio;
    }
    const localAudio = practiceLocalAudioUrl(practice);
    if (localAudio) return localAudio;
    return typeof practice.audioUrl === "string" ? practice.audioUrl : "";
  }

  function syncAudioForActivePractice() {
    if (!audio) return;
    if (!activeIsAudio()) {
      pauseAudio();
      clearSystemMedia();
      return;
    }
    const practice = state.active;
    const practiceChanged = audio.dataset.practiceKey !== practice.key;
    if (practiceChanged) {
      flushListeningHistory();
      clearSystemMedia();
      resetListeningSession(practice);
      pauseAudio();
      resumePlaybackAfterAudioSwap = "";
      clearAudioSlowTimer();
      audio.dataset.practiceKey = practice.key;
      audioState.key = practice.key;
      audioState.status = "";
      audioState.statusKind = "";
    }
    try {
      audio.playbackRate = state.preferences.rate;
      audio.defaultPlaybackRate = state.preferences.rate;
    } catch {
      /* noop */
    }

    const sourceUrl = activeAudioSourceUrl(practice);
    const currentSource = audio.getAttribute("src") || "";
    if (sourceUrl === currentSource) {
      if (practiceChanged && !sourceUrl) {
        setAudioStatus("这条节目没有可播放的音频。", "error");
      }
      return;
    }

    if (!practiceChanged && audio.paused && audio.currentTime > 0 && !pendingListeningResume) {
      pendingListeningResume = { key: practice.key, position: audio.currentTime };
    }
    flushPlaybackProgress();
    clearSystemMedia();
    resetListeningSession(practice);
    pauseAudio();
    clearAudioSlowTimer();
    if (!sourceUrl) {
      audio.removeAttribute("src");
      try {
        audio.load();
      } catch {
        /* noop */
      }
      setAudioStatus("这条节目没有可播放的音频。", "error");
      return;
    }

    audio.src = sourceUrl;
    setAudioStatus("正在载入音频…");
    try {
      audio.load();
    } catch {
      setAudioStatus("音频加载失败，请稍后重试。", "error");
    }
  }

  // 播放中直接换音源会让节目从头开始，所以沿用已有的续播管线：先记住位置，
  // 等新音源的元数据到了再跳回去；之前在播放的话接着播。
  function swapAudioSourceKeepingPosition(practice) {
    if (!audio || !audioMatchesActive()) {
      syncAudioForActivePractice();
      return;
    }
    const nextSource = activeAudioSourceUrl(practice);
    const currentSource = audio.getAttribute("src") || "";
    if (!nextSource || nextSource === currentSource) {
      syncAudioForActivePractice();
      return;
    }
    const position = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const wasPlaying = !audio.paused && !audio.ended;
    if (position > 0.25) pendingListeningResume = { key: practice.key, position };
    syncAudioForActivePractice();
    if (wasPlaying) resumePlaybackAfterAudioSwap = practice.key;
  }

  function clearAudioSlowTimer() {
    if (audioState.slowTimer) {
      window.clearTimeout(audioState.slowTimer);
      audioState.slowTimer = null;
    }
    audioState.loadingSlow = false;
  }

  function setAudioStatus(text, kind = "") {
    audioState.status = text || "";
    audioState.statusKind = kind || "";
    const statusNode = $(".js-player-status");
    if (statusNode) {
      statusNode.textContent = audioState.status;
      statusNode.classList.toggle("is-error", kind === "error");
      statusNode.classList.toggle("is-slow", kind === "slow");
    }
  }

  function describeAudioError() {
    const code = audio && audio.error ? audio.error.code : 0;
    if (code === 1) return "播放已取消。";
    if (code === 2) return "网络中断，音频没有加载成功。请检查网络后重试。";
    if (code === 3) return "这个音频格式暂时无法播放。";
    if (code === 4) return "音频地址不可用，可能已从节目源移除。";
    return "音频暂时无法播放，请稍后重试。";
  }

  function getPracticeDuration(practice = state.active) {
    if (!practice) return null;
    if (practice.kind === "audio" && audioMatchesActive() && Number.isFinite(audio.duration) && audio.duration > 0) {
      return audio.duration;
    }
    if (Number.isFinite(practice.durationSeconds) && practice.durationSeconds > 0) {
      return practice.durationSeconds;
    }
    return null;
  }

  function updatePlayIcon(button, playing, labelOverride) {
    if (!button) return;
    const use = button.querySelector("use");
    if (use) use.setAttribute("href", playing ? "#i-pause" : "#i-play");
    button.setAttribute("aria-label", labelOverride || (playing ? "暂停" : "播放"));
    button.dataset.playing = playing ? "true" : "false";
  }

  function updateAudioPlayButtons() {
    const playing = Boolean(audioMatchesActive() && !audio.paused && !audio.ended);
    for (const button of $all('[data-action="toggle-play"]')) {
      updatePlayIcon(button, playing);
    }
    updatePlayIcon(dom.miniToggle, playing);
  }

  function updateSpeedButtonStates() {
    for (const button of $all('[data-action="set-speed"]')) {
      const rate = Number(button.dataset.rate);
      button.setAttribute("aria-pressed", rate === Number(state.preferences.rate) ? "true" : "false");
    }
  }

  function updateCaptionLabels() {
    const visible = state.preferences.captionsVisible;
    for (const label of $all(".js-caption-state")) {
      label.textContent = visible ? "字幕已开" : "字幕已关";
    }
    for (const button of $all('[data-action="toggle-captions"]')) {
      button.setAttribute("aria-pressed", visible ? "true" : "false");
    }
  }

  function updateFollowButtons() {
    for (const button of $all('[data-action="toggle-follow"]')) {
      button.setAttribute("aria-pressed", state.preferences.followTranscript ? "true" : "false");
    }
  }

  function syncAudioUI() {
    if (!audio) return;
    const deck = $(".player-deck");
    if (deck && activeIsAudio() && audioMatchesActive()) {
      const playing = !audio.paused && !audio.ended;
      deck.classList.toggle("is-playing", playing);
      updatePlayIcon($('[data-action="toggle-play"]', deck), playing);
      const duration = getPracticeDuration();
      const current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      const range = $("[data-player-progress]", deck);
      if (range) {
        const percent = duration ? clamp((current / duration) * 100, 0, 100) : 0;
        range.value = String(Math.round(percent * 10));
        range.style.setProperty("--progress", `${percent}%`);
        range.setAttribute(
          "aria-valuetext",
          `${formatTime(current)} / ${formatTime(duration)}`,
        );
        range.disabled = !duration;
      }
      const currentNode = $("[data-player-current]", deck);
      if (currentNode) currentNode.textContent = formatTime(current);
      const durationNode = $("[data-player-duration]", deck);
      if (durationNode) durationNode.textContent = duration ? formatTime(Math.ceil(duration)) : "--:--";
      for (const node of $all("[data-duration-label]")) {
        if (duration) node.textContent = formatTime(Math.ceil(duration));
      }
      const statusNode = $(".js-player-status", deck);
      if (statusNode) {
        statusNode.textContent = audioState.status;
        statusNode.classList.toggle("is-error", audioState.statusKind === "error");
        statusNode.classList.toggle("is-slow", audioState.statusKind === "slow");
      }
      updateSpeedButtonStates();
      updateCaptionLabels();
      updateFollowButtons();
    }
    updateAudioPlayButtons();
    updateMiniPlayer();
  }

  function audioTimeUpdate() {
    if (!audioMatchesActive()) {
      updateMiniPlayer();
      return;
    }
    noteListeningProgress();
    const current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const duration = getPracticeDuration();
    const deck = $(".player-deck");
    if (deck) {
      const range = $("[data-player-progress]", deck);
      if (range) {
        const percent = duration ? clamp((current / duration) * 100, 0, 100) : 0;
        range.value = String(Math.round(percent * 10));
        range.style.setProperty("--progress", `${percent}%`);
        range.setAttribute(
          "aria-valuetext",
          `${formatTime(current)} / ${formatTime(duration)}`,
        );
        range.disabled = !duration;
      }
      const currentNode = $("[data-player-current]", deck);
      if (currentNode) currentNode.textContent = formatTime(current);
      const durationNode = $("[data-player-duration]", deck);
      if (durationNode) durationNode.textContent = duration ? formatTime(Math.ceil(duration)) : "--:--";
    }
    updateActiveCueForCurrentTime(current);
    updateMiniPlayer();
    updateAudioPlayButtons();
  }

  function audioLoadedMetadata() {
    if (!audioMatchesActive()) return;
    clearAudioSlowTimer();
    applyPendingListeningResume();
    if (resumePlaybackAfterAudioSwap === state.active.key) {
      resumePlaybackAfterAudioSwap = "";
      if (audio.paused) playAudio();
    }
    if (audioState.statusKind !== "error" && !audio.paused) {
      setAudioStatus("");
    } else if (audioState.statusKind !== "error") {
      setAudioStatus("准备就绪。");
    }
    syncAudioUI();
    updateActiveCueForCurrentTime(audio.currentTime);
  }

  function applyPendingListeningResume() {
    if (!pendingListeningResume || !audioMatchesActive()) return;
    if (pendingListeningResume.key !== state.active.key || audio.readyState === 0) return;
    const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null;
    const target = clamp(
      Number(pendingListeningResume.position) || 0,
      0,
      duration ? Math.max(0, duration - 1) : Number.MAX_SAFE_INTEGER,
    );
    pendingListeningResume = null;
    if (target <= 0) return;
    try {
      audio.currentTime = target;
    } catch {
      return;
    }
    audioTimeUpdate();
  }

  function playAudio() {
    if (!audio || !activeIsAudio()) return;
    if (!audioMatchesActive()) syncAudioForActivePractice();
    if (!audio.getAttribute("src")) {
      // The local file may have just been deleted. Only an explicit play may
      // fall back to the remote source.
      syncAudioForActivePractice();
      if (!audio.getAttribute("src")) {
        setAudioStatus("这条节目没有可播放的音频。", "error");
        return;
      }
    }
    if (audio.error) {
      try {
        audio.load();
      } catch {
        /* noop */
      }
    }
    try {
      audio.playbackRate = state.preferences.rate;
    } catch {
      /* noop */
    }
    const result = audio.play();
    if (result && typeof result.catch === "function") {
      result.catch((error) => {
        console.warn("écoute: audio play failed", error);
        if (error && error.name === "AbortError") return;
        setAudioStatus(
          error && error.name === "NotAllowedError"
            ? "浏览器需要你再次点击播放。"
            : "音频暂时无法播放，请稍后重试。",
          "error",
        );
        updateAudioPlayButtons();
      });
    }
  }

  function toggleAudioPlayback() {
    if (!audioMatchesActive()) {
      syncAudioForActivePractice();
      if (activeIsAudio() && audio.hasAttribute("src")) {
        playAudio();
      }
      return;
    }
    if (audio.paused || audio.ended) playAudio();
    else audio.pause();
  }

  function seekAudioTo(seconds, shouldPlay = false) {
    if (!audio) return;
    const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null;
    const target = clamp(Number(seconds) || 0, 0, duration || Number.MAX_SAFE_INTEGER);
    try {
      audio.currentTime = target;
    } catch {
      /* noop */
    }
    updateActiveCueForCurrentTime(target);
    if (shouldPlay) playAudio();
    audioTimeUpdate();
  }

  function skipAudioBy(seconds) {
    if (!audioMatchesActive()) return;
    const next = (audio.currentTime || 0) + seconds;
    seekAudioTo(next, !audio.paused);
  }

  function handleSystemMediaAction(action, seconds) {
    if (!audioMatchesActive() || state.active.key !== systemMediaKey) return;
    switch (action) {
      case "play":
        playAudio();
        break;
      case "pause":
        pauseAudio();
        break;
      case "seek":
        if (Number.isFinite(seconds)) seekAudioTo(seconds);
        break;
      case "seek-forward":
        skipAudioBy(seconds || 10);
        break;
      case "seek-backward":
        skipAudioBy(-(seconds || 10));
        break;
    }
  }

  function desktopMediaSession() {
    return state.platform === PLATFORM.desktop ? navigator.mediaSession : null;
  }

  function sendAndroidMediaState(snapshot) {
    window.ecouteAndroidNative?.updateMediaSession?.(JSON.stringify(snapshot));
  }

  function clearSystemMedia() {
    if (!systemMediaKey) return;
    systemMediaKey = "";
    sendAndroidMediaState({ playbackState: "none" });
    const session = desktopMediaSession();
    if (session) {
      session.playbackState = "none";
      session.metadata = null;
      session.setPositionState?.();
    }
  }

  function refreshSystemMedia(force = false) {
    if (!audioMatchesActive() || state.active.key !== systemMediaKey || audio.ended) return;
    const now = performance.now();
    if (!force && (audio.paused || now - systemMediaUpdatedAt < 1000)) return;
    systemMediaUpdatedAt = now;
    const duration = getPracticeDuration() || 0;
    const position = clamp(audio.currentTime, 0, duration || Number.MAX_SAFE_INTEGER);
    const playbackRate = audio.playbackRate;
    const playbackState = audio.paused ? "paused" : "playing";
    sendAndroidMediaState({
      title: state.active.title,
      artist: sourceTitleOfPractice(state.active),
      duration, position, playbackRate, playbackState,
    });
    const session = desktopMediaSession();
    if (session) {
      session.playbackState = playbackState;
      if (duration > 0) session.setPositionState?.({ duration, position, playbackRate });
    }
  }

  function startSystemMedia() {
    if (systemMediaKey !== state.active.key) {
      systemMediaKey = state.active.key;
      const session = desktopMediaSession();
      if (session && typeof MediaMetadata === "function") {
        const art = artworkForPractice(state.active);
        session.metadata = new MediaMetadata({
          title: state.active.title,
          artist: sourceTitleOfPractice(state.active),
          ...(art ? { artwork: [{ src: art }] } : {}),
        });
      }
    }
    refreshSystemMedia(true);
  }

  function setupSystemMediaActions() {
    const session = desktopMediaSession();
    if (session) {
      const actions = {
        play: () => handleSystemMediaAction("play"),
        pause: () => handleSystemMediaAction("pause"),
        seekto: ({ seekTime }) => handleSystemMediaAction("seek", seekTime),
        seekbackward: ({ seekOffset }) => handleSystemMediaAction("seek-backward", seekOffset),
        seekforward: ({ seekOffset }) => handleSystemMediaAction("seek-forward", seekOffset),
      };
      for (const [action, handler] of Object.entries(actions)) {
        try { session.setActionHandler(action, handler); } catch { /* Optional platform action. */ }
      }
    }
    if (isAndroidClient()) {
      window.addEventListener("ecoute:media-action", ({ detail }) => {
        if (detail) handleSystemMediaAction(detail.action, detail.seekTime);
      });
    }
  }

  function setPlaybackRate(rate) {
    const numeric = Number(rate);
    if (!RATES.includes(numeric)) return;
    state.preferences.rate = numeric;
    savePreferences();
    if (audio) {
      try {
        audio.playbackRate = numeric;
      } catch {
        /* noop */
      }
    }
    if (activeIsVideo()) {
      applyVideoPlaybackRate(numeric);
    }
    updateSpeedButtonStates();
    if (state.active.kind === "video" || state.view === "today") {
      refreshVideoStatusForRate();
    }
  }

  function seekFromRange(value) {
    if (!audioMatchesActive()) return;
    const duration = getPracticeDuration();
    if (!duration) return;
    const percent = clamp(Number(value) || 0, 0, 1000) / 1000;
    seekAudioTo(duration * percent, false);
  }

  function replayCue() {
    const record = state.transcriptRecords.get(state.active.key);
    if (!record || !record.cues || !record.cues.length) {
      if (activeIsAudio()) {
        seekAudioTo(Math.max(0, (audio.currentTime || 0) - 5), true);
      } else {
        seekVideoTo(Math.max(0, getCurrentVideoTime() - 5), true);
      }
      return;
    }
    let index = findCueIndex(record.cues, currentMediaTime());
    if (index < 0) {
      for (let i = record.cues.length - 1; i >= 0; i -= 1) {
        if (record.cues[i].start <= currentMediaTime() + 0.25) {
          index = i;
          break;
        }
      }
    }
    if (activeIsVideo() && state.youtube.mode === "fallback" && index < 0) {
      if (lastActiveCueIndex >= 0 && record.cues[lastActiveCueIndex]) {
        index = lastActiveCueIndex;
      } else {
        setVideoStatus("基础播放器读不到播放时间，请先点击一句字幕跳转。", "slow");
        return;
      }
    }
    const target = index >= 0 ? record.cues[index].start : Math.max(0, currentMediaTime() - 5);
    seekToMediaTime(target, true);
  }

  function updateMiniPlayer() {
    if (!dom.mini || !audio) return;
    const eligible =
      state.view !== "today" &&
      state.active &&
      state.active.kind === "audio" &&
      audio.dataset.practiceKey === state.active.key &&
      (audio.currentTime > 0 || !audio.paused);
    if (!eligible) {
      dom.mini.hidden = true;
      return;
    }
    dom.mini.hidden = false;
    const practice = state.active;
    dom.miniTitle.textContent = practice.title;
    const playing = !audio.paused && !audio.ended;
    updatePlayIcon(dom.miniToggle, playing);
    const duration = getPracticeDuration();
    const percent = duration ? clamp((audio.currentTime / duration) * 100, 0, 100) : 0;
    dom.miniProgress.style.width = `${percent}%`;
    const art = artworkForPractice(practice);
    if (art) {
      if (dom.miniCover.getAttribute("src") !== art) dom.miniCover.src = art;
      dom.miniCover.hidden = false;
      if (dom.miniFallback) dom.miniFallback.style.display = "none";
    } else {
      dom.miniCover.removeAttribute("src");
      dom.miniCover.hidden = true;
      if (dom.miniFallback) dom.miniFallback.style.display = "grid";
    }
  }

  function setupAudioEvents() {
    if (!audio) return;
    audio.addEventListener("loadstart", () => {
      if (!audioMatchesActive()) return;
      resetListeningSession(state.active);
      if (audioState.statusKind !== "error") setAudioStatus("正在载入音频…");
    });
    audio.addEventListener("loadedmetadata", audioLoadedMetadata);
    audio.addEventListener("durationchange", () => {
      if (audioMatchesActive()) {
        syncAudioUI();
        refreshSystemMedia(true);
      }
    });
    audio.addEventListener("canplay", () => {
      if (!audioMatchesActive()) return;
      clearAudioSlowTimer();
      if (audioState.statusKind !== "error" && audioState.loadingSlow) {
        setAudioStatus(audio.paused ? "准备就绪。" : "");
      }
      updateAudioPlayButtons();
    });
    audio.addEventListener("play", () => {
      if (!audioMatchesActive()) return;
      const session = listeningSessionFor(state.active);
      if (session) {
        session.playing = true;
        session.lastTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
        session.duration = getPracticeDuration(state.active);
      }
      clearAudioSlowTimer();
      setAudioStatus("");
      const deck = $(".player-deck");
      if (deck) deck.classList.add("is-playing");
      updateAudioPlayButtons();
      updateMiniPlayer();
    });
    audio.addEventListener("playing", () => {
      if (!audioMatchesActive()) return;
      if (systemMediaKey !== state.active.key || lastPlayback?.key !== state.active.key) {
        rememberPlayback(state.active, audio.currentTime, true);
        if (state.active.isDemo && state.view === "today") {
          for (const label of $all(".practice-hero .cover-badge, .practice-info .kicker")) {
            label.textContent = practiceKickerLabel(state.active);
          }
        }
      } else {
        rememberPlayback(state.active, audio.currentTime, false, true);
      }
      startSystemMedia();
      const session = listeningSessionFor(state.active);
      if (session && !session.playing) {
        session.playing = true;
        session.lastTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      }
      clearAudioSlowTimer();
      setAudioStatus("");
      updateActiveCueForCurrentTime(audio.currentTime);
    });
    audio.addEventListener("pause", () => {
      if (!audioMatchesActive()) return;
      if (listeningSession.key === audio.dataset.practiceKey) {
        listeningSession.playing = false;
      }
      flushPlaybackProgress();
      refreshSystemMedia(true);
      const deck = $(".player-deck");
      if (deck) deck.classList.remove("is-playing");
      if (!audio.ended && audioState.statusKind !== "error") {
        setAudioStatus(audio.currentTime > 0 ? "已暂停。" : "准备就绪。");
      }
      updateAudioPlayButtons();
      updateMiniPlayer();
    });
    audio.addEventListener("waiting", () => {
      if (!audioMatchesActive()) return;
      setAudioStatus("正在缓冲…", "slow");
      clearAudioSlowTimer();
      audioState.slowTimer = window.setTimeout(() => {
        if (!audioMatchesActive()) return;
        if (audio.readyState < 3) {
          audioState.loadingSlow = true;
          setAudioStatus("网络较慢，仍在缓冲…", "slow");
        }
      }, 7000);
    });
    audio.addEventListener("stalled", () => {
      if (!audioMatchesActive()) return;
      setAudioStatus("网络较慢，仍在缓冲…", "slow");
    });
    audio.addEventListener("ended", () => {
      if (!audioMatchesActive()) return;
      if (listeningSession.key === audio.dataset.practiceKey) {
        listeningSession.playing = false;
        listeningSession.lastTime = Number.isFinite(audio.currentTime)
          ? audio.currentTime
          : listeningSession.lastTime;
      }
      flushPlaybackProgress();
      clearSystemMedia();
      setAudioStatus("播放结束。");
      updateActiveCueForCurrentTime(-1);
      updateAudioPlayButtons();
      updateMiniPlayer();
    });
    audio.addEventListener("error", () => {
      if (!audioMatchesActive()) return;
      resumePlaybackAfterAudioSwap = "";
      clearSystemMedia();
      clearAudioSlowTimer();
      setAudioStatus(describeAudioError(), "error");
      updateAudioPlayButtons();
    });
    audio.addEventListener("timeupdate", () => {
      audioTimeUpdate();
      if (audioMatchesActive() && systemMediaKey === state.active.key && !audio.paused) {
        rememberPlayback(state.active, audio.currentTime);
        refreshSystemMedia();
      }
    });
    audio.addEventListener("seeked", () => {
      if (audioMatchesActive() && systemMediaKey === state.active.key) {
        rememberPlayback(state.active, audio.currentTime, false, true);
        refreshSystemMedia(true);
      }
    });
    audio.addEventListener("seeking", () => {
      const session = listeningSessionFor(state.active);
      if (session && audioMatchesActive()) {
        session.pendingSeek = true;
        session.lastTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
        updateActiveCueForCurrentTime(audio.currentTime);
        audioTimeUpdate();
      }
    });
    audio.addEventListener("ratechange", () => {
      if (audioMatchesActive()) {
        updateSpeedButtonStates();
        refreshSystemMedia(true);
      }
    });
  }

  function activeIsVideo() {
    return Boolean(state.active && state.active.kind === "video");
  }

  function currentMediaTime() {
    if (!state.active) return 0;
    if (state.active.kind === "video") return getCurrentVideoTime();
    if (audioMatchesActive()) return Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    return 0;
  }

  /* ------------------------------------------------------------------
     YouTube video
     ------------------------------------------------------------------ */

  function buildVideoOverlay(practice, options = {}) {
    const externalUrl = asHttpUrl(practice.link);
    const showSpinner = options.spinner !== false;
    const showExternal = options.external !== false;
    return h(
      "div",
      { class: "video-overlay", "data-video-overlay": true },
      h(
        "div",
        { class: "video-overlay__inner" },
        showSpinner
          ? h("div", { class: "spinner", "data-video-spinner": true, "aria-hidden": "true" })
          : null,
        h("p", {
          class: "video-overlay__title",
          "data-video-overlay-title": true,
          text: options.title || "正在连接 YouTube 官方播放器…",
        }),
        h("p", {
          class: "video-overlay__text",
          "data-video-overlay-text": true,
          text: options.text || "首次载入可能需要几秒。你也可以直接打开 YouTube 观看。",
        }),
        externalUrl
          ? h(
              "a",
              {
                class: "button button--cream button--small",
                href: externalUrl,
                target: "_blank",
                rel: "noopener noreferrer",
                "data-video-external": true,
                hidden: !showExternal,
              },
              "在 YouTube 打开",
              icon("external"),
            )
          : null,
      ),
    );
  }

  function setVideoOverlay(options = {}) {
    const overlay = $("[data-video-overlay]");
    if (!overlay) return;
    overlay.hidden = false;
    const spinner = $("[data-video-spinner]", overlay);
    if (spinner) spinner.hidden = options.spinner === false;
    const title = $("[data-video-overlay-title]", overlay);
    if (title) title.textContent = options.title || "";
    const text = $("[data-video-overlay-text]", overlay);
    if (text) text.textContent = options.text || "";
    const external = $("[data-video-external]", overlay);
    if (external) external.hidden = options.external === false;
  }

  function hideVideoOverlay() {
    const overlay = $("[data-video-overlay]");
    if (overlay) overlay.hidden = true;
  }

  function setVideoStatus(text, kind = "") {
    const node = $("[data-video-status]");
    if (!node) return;
    node.textContent = text || "";
    node.classList.toggle("is-error", kind === "error");
    node.classList.toggle("is-slow", kind === "slow");
  }

  function setVideoSpeedAvailability(disabled, reason = "") {
    const buttons = $all('.video-toolbar [data-action="set-speed"]');
    for (const button of buttons) {
      button.disabled = Boolean(disabled);
      if (disabled) button.title = reason || "当前播放器不支持调整速度";
      else button.removeAttribute("title");
    }
  }

  function ensureYouTubeApi() {
    if (hasDesktopBridge()) {
      return Promise.reject(new Error("youtube-api-disabled-on-desktop"));
    }
    if (window.YT && typeof window.YT.Player === "function") {
      return Promise.resolve(window.YT);
    }
    if (ytApiPromise) return ytApiPromise;

    ytApiPromise = new Promise((resolve, reject) => {
      let settled = false;
      let poll = null;
      let timeout = null;

      const cleanup = () => {
        if (poll) {
          window.clearInterval(poll);
          poll = null;
        }
        if (timeout) {
          window.clearTimeout(timeout);
          timeout = null;
        }
      };

      const finish = () => {
        if (settled) return;
        if (!(window.YT && typeof window.YT.Player === "function")) return;
        settled = true;
        cleanup();
        resolve(window.YT);
      };

      const fail = () => {
        if (settled) return;
        settled = true;
        cleanup();
        ytApiPromise = null;
        reject(new Error("youtube-api-unavailable"));
      };

      window.onYouTubeIframeAPIReady = () => {
        window.setTimeout(finish, 0);
      };

      let script = document.getElementById("youtube-iframe-api");
      if (!script) {
        script = document.createElement("script");
        script.id = "youtube-iframe-api";
        script.src = "https://www.youtube.com/iframe_api";
        script.async = true;
        script.addEventListener("error", fail);
        document.head.appendChild(script);
      }

      poll = window.setInterval(finish, 250);
      timeout = window.setTimeout(fail, YT_API_TIMEOUT_MS);
      finish();
    });

    return ytApiPromise;
  }

  function clearVideoSessionTimers() {
    const yt = state.youtube;
    if (yt.pollTimer) {
      window.clearInterval(yt.pollTimer);
      yt.pollTimer = null;
    }
    if (yt.slowTimer) {
      window.clearTimeout(yt.slowTimer);
      yt.slowTimer = null;
    }
    if (yt.readyTimer) {
      window.clearTimeout(yt.readyTimer);
      yt.readyTimer = null;
    }
  }

  function initVideoPlayer() {
    if (!activeIsVideo() || state.view !== "today") return;
    const practice = state.active;
    const resume = lastPlayback?.key === practice.key && Number.isFinite(lastPlayback.position)
      ? Math.max(0, Math.floor(lastPlayback.position))
      : 0;
    const stage = $("[data-video-stage]");
    if (!stage) return;

    cleanupVideoPlayer();
    const yt = state.youtube;
    const token = yt.token + 1;
    yt.token = token;
    yt.mode = "loading";
    yt.practiceKey = practice.key;
    yt.frame = $("[data-video-frame]", stage);
    yt.pendingSeek = null;

    if (!practice.videoId) {
      setVideoStatus("这个视频链接无效。", "error");
      setVideoOverlay({
        title: "视频链接无效",
        text: "请重新添加一个有效的 YouTube 链接。",
        spinner: false,
        external: Boolean(practice.link),
      });
      return;
    }

    if (hasDesktopBridge()) {
      fallbackVideoEmbed(practice, token);
      return;
    }

    setVideoSpeedAvailability(true, "播放器载入后再选择速度");
    setVideoStatus("正在连接 YouTube 官方播放器…");
    setVideoOverlay({
      title: "正在连接 YouTube 官方播放器…",
      text: "首次载入可能需要几秒。如果一直无法载入，可以直接打开 YouTube 观看。",
      spinner: true,
      external: true,
    });

    yt.slowTimer = window.setTimeout(() => {
      if (yt.token !== token || yt.mode !== "loading") return;
      setVideoStatus("YouTube 加载较慢，请稍候…", "slow");
      setVideoOverlay({
        title: "YouTube 加载较慢…",
        text: "仍可继续等待，或者直接打开 YouTube 观看。",
        spinner: true,
        external: true,
      });
    }, VIDEO_SLOW_MS);

    yt.readyTimer = window.setTimeout(() => {
      if (yt.token !== token || yt.mode !== "loading") return;
      fallbackVideoEmbed(practice, token, "YouTube 播放器响应超时");
    }, YT_API_TIMEOUT_MS + 5000);

    ensureYouTubeApi()
      .then((YT) => {
        if (yt.token !== token || state.view !== "today" || state.active.key !== practice.key) return;
        const mount = $("[data-video-mount]");
        if (!mount) return;
        const origin = /^https?:$/.test(window.location.protocol) ? window.location.origin : undefined;
        try {
          const player = new YT.Player(mount, {
            videoId: practice.videoId,
            playerVars: {
              rel: 0,
              playsinline: 1,
              ...(resume ? { start: resume } : {}),
              ...(origin ? { origin } : {}),
            },
            events: {
              onReady: (event) => {
                if (yt.token !== token) return;
                yt.player = event.target;
                yt.mode = "api";
                clearVideoSessionTimers();
                hideVideoOverlay();
                setVideoStatus("");
                setVideoSpeedAvailability(false);
                try {
                  const iframe = event.target.getIframe ? event.target.getIframe() : null;
                  if (iframe) iframe.setAttribute("title", `${practice.title} — YouTube`);
                } catch {
                  /* noop */
                }
                try {
                  event.target.setPlaybackRate(state.preferences.rate);
                } catch {
                  /* noop */
                }
                startVideoPolling(token);
                if (Number.isFinite(yt.pendingSeek)) {
                  const target = yt.pendingSeek;
                  yt.pendingSeek = null;
                  try {
                    event.target.seekTo(target, true);
                    event.target.playVideo();
                  } catch {
                    /* noop */
                  }
                  updateActiveCueForCurrentTime(target);
                }
              },
              onStateChange: (event) => {
                if (yt.token !== token) return;
                handleYouTubeState(event.data);
              },
              onError: (event) => {
                if (yt.token !== token) return;
                handleYouTubeError(event.data);
              },
            },
          });
          yt.player = player;
        } catch (error) {
          console.warn("écoute: YouTube player could not be created", error);
          fallbackVideoEmbed(practice, token, "官方播放器无法启动");
        }
      })
      .catch((error) => {
        if (yt.token !== token) return;
        console.warn("écoute: YouTube API failed", error);
        fallbackVideoEmbed(practice, token, "YouTube 播放器没有响应");
      });
  }

  function startVideoPolling(token) {
    const yt = state.youtube;
    if (yt.pollTimer) window.clearInterval(yt.pollTimer);
    yt.pollTimer = window.setInterval(() => {
      if (yt.token !== token || yt.mode !== "api" || state.view !== "today") return;
      const frame = $("[data-video-frame]");
      if (!frame || !$("[data-video-stage]")) return;
      const time = getCurrentVideoTime();
      rememberPlayback(state.active, time);
      updateActiveCueForCurrentTime(time);
    }, 320);
  }

  function getCurrentVideoTime() {
    if (!activeIsVideo()) return 0;
    const yt = state.youtube;
    if (yt.mode !== "api" || !yt.player) return 0;
    try {
      const value = yt.player.getCurrentTime();
      return Number.isFinite(value) ? value : 0;
    } catch {
      return 0;
    }
  }

  function handleYouTubeState(playerState) {
    if (playerState === 1) {
      rememberPlayback(state.active, getCurrentVideoTime(), true);
      hideVideoOverlay();
      setVideoStatus("");
    } else if (playerState === 2) {
      rememberPlayback(state.active, getCurrentVideoTime(), false, true);
      setVideoStatus("已暂停。");
      updateActiveCueForCurrentTime(getCurrentVideoTime());
    } else if (playerState === 3) {
      setVideoStatus("视频缓冲中…", "slow");
    } else if (playerState === 0) {
      rememberPlayback(state.active, getCurrentVideoTime(), false, true);
      setVideoStatus("播放结束。");
      updateActiveCueForCurrentTime(-1);
    } else if (playerState === 5) {
      setVideoStatus("准备就绪。");
    }
  }

  function handleYouTubeError(code) {
    const yt = state.youtube;
    if (yt.pollTimer) {
      window.clearInterval(yt.pollTimer);
      yt.pollTimer = null;
    }
    yt.mode = "error";
    clearVideoSessionTimers();
    let message = "播放器返回了未知错误。";
    if (code === 2) message = "这个 YouTube 链接无效。";
    else if (code === 5) message = "浏览器不支持 HTML5 视频播放。";
    else if (code === 100) message = "视频不存在、已设为私密，或已被删除。";
    else if (code === 101 || code === 150) {
      message = "作者或版权方不允许在站外播放。请打开 YouTube 观看。";
    }
    setVideoStatus(message, "error");
    setVideoSpeedAvailability(true, "播放器不可用");
    setVideoOverlay({
      title: "这个视频无法在页面内播放",
      text: message,
      spinner: false,
      external: true,
    });
  }

  function buildYouTubeEmbedUrl(videoId, options = {}) {
    const params = new URLSearchParams({
      rel: "0",
      playsinline: "1",
      modestbranding: "1",
      enablejsapi: "1",
      origin: window.location.origin,
    });
    if (Number.isFinite(options.start) && options.start > 0) {
      params.set("start", String(Math.max(0, Math.floor(options.start))));
    }
    if (options.autoplay) params.set("autoplay", "1");
    return `${YOUTUBE_ORIGIN}/embed/${encodeURIComponent(videoId)}?${params.toString()}`;
  }

  function handleEmbeddedVideoMessage(event) {
    const yt = state.youtube;
    if (yt.mode !== "fallback" || event.origin !== YOUTUBE_ORIGIN ||
        event.source !== yt.fallbackFrame?.contentWindow || !activeIsVideo()) return;
    let message;
    try {
      message = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    if (!["initialDelivery", "infoDelivery", "onStateChange"].includes(message.event)) return;
    const info = message.info;
    if (message.event === "initialDelivery" || message.event === "infoDelivery") {
      if (yt.pollTimer) window.clearInterval(yt.pollTimer);
      yt.pollTimer = null;
      if (Number.isFinite(info?.currentTime)) yt.fallbackTime = info.currentTime;
    }
    const playerState = message.event === "onStateChange" ? info : info?.playerState;
    if (playerState === 1 && !yt.fallbackPlaying) {
      yt.fallbackPlaying = true;
      rememberPlayback(state.active, yt.fallbackTime, true);
    } else if (playerState === 0 || playerState === 2) {
      yt.fallbackPlaying = false;
      rememberPlayback(state.active, yt.fallbackTime, false, true);
    } else if (yt.fallbackPlaying) {
      rememberPlayback(state.active, yt.fallbackTime);
    }
  }

  function fallbackVideoEmbed(practice, token, reason = "") {
    const yt = state.youtube;
    if (yt.token !== token) return;
    const isDesktop = hasDesktopBridge();
    yt.mode = "fallback";
    clearVideoSessionTimers();
    const stage = $("[data-video-stage]");
    const frame = $("[data-video-frame]", stage || document);
    if (!stage || !frame) return;

    if (yt.player) {
      try {
        yt.player.destroy();
      } catch {
        /* noop */
      }
      yt.player = null;
    }

    const iframe = h("iframe", {
      src: buildYouTubeEmbedUrl(practice.videoId, {
        start: lastPlayback?.key === practice.key ? lastPlayback.position : 0,
      }),
      title: `${practice.title} — YouTube`,
      allow: "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share",
      allowfullscreen: true,
      referrerpolicy: "strict-origin-when-cross-origin",
    });
    const overlay = buildVideoOverlay(practice, {
      title: isDesktop
        ? "正在载入 YouTube 视频…"
        : reason
          ? `${reason}，正在切换到基础播放器…`
          : "正在载入基础播放器…",
      text: isDesktop
        ? "点击字幕时，视频会从该时间点重新载入；字幕时间轴以当前视频或同源音频版本为准。"
        : "基础播放器无法同步时间；点击字幕时，视频会从该时间点重新载入。",
      spinner: true,
      external: true,
    });
    frame.replaceChildren(iframe, overlay);
    yt.fallbackFrame = iframe;
    yt.frame = frame;

    iframe.addEventListener("load", () => {
      if (yt.token !== token) return;
      if (yt.pollTimer) window.clearInterval(yt.pollTimer);
      let attempts = 0;
      const subscribe = (message) => iframe.contentWindow?.postMessage(JSON.stringify({
        ...message, id: `ecoute-video-${token}`, channel: "widget",
      }), YOUTUBE_ORIGIN);
      const listen = () => {
        subscribe({ event: "listening" });
        subscribe({ event: "command", func: "addEventListener", args: ["onStateChange"] });
        if (++attempts >= 20) {
          window.clearInterval(yt.pollTimer);
          yt.pollTimer = null;
        }
      };
      listen();
      yt.pollTimer = window.setInterval(listen, 500);
      hideVideoOverlay();
      setVideoStatus(
        isDesktop
          ? "桌面版：点击字幕会从对应时间重新载入视频。"
          : "基础播放器模式：点击字幕会从对应时间重新载入视频。",
      );
    });

    setVideoStatus(
      isDesktop
        ? "正在载入 YouTube 视频…"
        : "YouTube 播放器未就绪，正在使用基础嵌入模式…",
      "slow",
    );
    setVideoSpeedAvailability(true, "基础播放器不支持站点内调速，可在 YouTube 播放器中调整");
    updateActiveCueForCurrentTime(0);
  }

  function seekVideoTo(seconds, shouldPlay = true) {
    if (!activeIsVideo()) return;
    const yt = state.youtube;
    const practice = state.active;
    const target = Math.max(0, Number(seconds) || 0);
    if (yt.mode === "api" && yt.player) {
      try {
        if (typeof yt.player.seekTo === "function") yt.player.seekTo(target, true);
        if (shouldPlay && typeof yt.player.playVideo === "function") yt.player.playVideo();
        updateActiveCueForCurrentTime(target);
      } catch {
        setVideoStatus("视频跳转失败，请稍后重试。", "error");
      }
      return;
    }
    if (yt.mode === "fallback" && yt.fallbackFrame && yt.fallbackFrame.isConnected) {
      yt.fallbackTime = target;
      yt.fallbackPlaying = false;
      yt.fallbackFrame.src = buildYouTubeEmbedUrl(practice.videoId, {
        start: target,
        autoplay: shouldPlay,
      });
      setVideoStatus(`正在从 ${formatTime(target)} 重新载入视频…`, "slow");
      updateActiveCueForCurrentTime(target);
      return;
    }
    if (yt.mode === "loading") {
      yt.pendingSeek = target;
      setVideoStatus(`播放器就绪后会跳到 ${formatTime(target)}。`);
      updateActiveCueForCurrentTime(target);
      return;
    }
    setVideoStatus("播放器当前不可用，无法跳转。你可以打开 YouTube 观看。", "error");
  }

  function applyVideoPlaybackRate(rate) {
    const yt = state.youtube;
    if (yt.mode !== "api" || !yt.player) return;
    try {
      yt.player.setPlaybackRate(rate);
    } catch {
      setVideoStatus("当前播放器暂时无法调整速度。", "slow");
    }
  }

  function refreshVideoStatusForRate() {
    if (!activeIsVideo()) return;
    const yt = state.youtube;
    setVideoSpeedAvailability(
      yt.mode === "fallback" || yt.mode === "error" || yt.mode === "loading",
      yt.mode === "fallback"
        ? "基础播放器不支持站点内调速，可在 YouTube 播放器中调整"
        : undefined,
    );
  }

  function seekToMediaTime(seconds, shouldPlay = true) {
    if (!state.active) return;
    if (state.active.kind === "audio") {
      seekAudioTo(seconds, shouldPlay);
    } else {
      seekVideoTo(seconds, shouldPlay);
    }
  }

  function findCueIndex(cues, time) {
    if (!Array.isArray(cues) || !cues.length || !Number.isFinite(time) || time < 0) return -1;
    let low = 0;
    let high = cues.length - 1;
    let answer = -1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (cues[middle].start <= time) {
        answer = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    if (answer < 0) return -1;
    const cue = cues[answer];
    if (time < cue.end + 0.02) return answer;
    return -1;
  }

  function scrollCueIntoView(cueElement) {
    if (!cueElement || !state.preferences.followTranscript) return;
    if (!state.preferences.captionsVisible) return;
    const list = cueElement.closest(".transcript-list");
    if (!list || list.closest("[hidden]")) return;
    const listRect = list.getBoundingClientRect();
    const cueRect = cueElement.getBoundingClientRect();
    if (cueRect.top < listRect.top + 12 || cueRect.bottom > listRect.bottom - 12) {
      const nextTop =
        list.scrollTop + (cueRect.top - listRect.top) - list.clientHeight * 0.32;
      list.scrollTo({
        top: Math.max(0, nextTop),
        behavior: prefersReducedMotion() ? "auto" : "smooth",
      });
    }
  }

  function updateActiveCueForCurrentTime(time) {
    if (!state.active) return;
    const record = state.transcriptRecords.get(state.active.key);
    const cues = record && record.status === "ready" ? record.cues : [];
    const list = $(".transcript-list");
    const cueNodes = list ? $all(".cue[data-action='seek-cue']", list) : [];
    const index = findCueIndex(cues, Number(time));
    const activeNode =
      index >= 0
        ? cueNodes.find((node) => Number(node.dataset.index) === index) || null
        : null;
    const currentlyMarked = cueNodes.find((node) => node.classList.contains("is-active"));
    if (
      index === lastActiveCueIndex &&
      ((!activeNode && !currentlyMarked) ||
        (activeNode && currentlyMarked === activeNode))
    ) {
      return;
    }

    for (const node of cueNodes) {
      node.classList.remove("is-active");
      node.removeAttribute("aria-current");
    }
    if (activeNode) {
      activeNode.classList.add("is-active");
      activeNode.setAttribute("aria-current", "true");
      scrollCueIntoView(activeNode);
    }
    lastActiveCueIndex = index;
  }

  function seekToCueIndex(index) {
    const record = state.transcriptRecords.get(state.active.key);
    if (!record || record.status !== "ready" || !record.cues[index]) return;
    const cue = record.cues[index];
    updateActiveCueForCurrentTime(cue.start);
    seekToMediaTime(cue.start, true);
  }

  function toggleCaptionsVisibility(originElement) {
    state.preferences.captionsVisible = !state.preferences.captionsVisible;
    savePreferences();
    const panel = $(".transcript-panel");
    const grid = $(".study-grid");
    if (panel) panel.hidden = !state.preferences.captionsVisible;
    if (grid) grid.classList.toggle("is-captions-hidden", !state.preferences.captionsVisible);
    updateCaptionLabels();
    if (state.preferences.captionsVisible) {
      updateActiveCueForCurrentTime(currentMediaTime());
      const activeCue = $(".cue.is-active");
      if (activeCue) scrollCueIntoView(activeCue);
    }
    if (originElement && originElement.closest(".transcript-panel") && !state.preferences.captionsVisible) {
      const playerToggle = $('.player-deck [data-action="toggle-captions"]') ||
        $('.video-toolbar [data-action="toggle-captions"]') ||
        $('.practice-guidance [data-action="toggle-captions"]');
      if (playerToggle) focusWithoutScroll(playerToggle);
    }
  }

  function toggleFollowTranscript() {
    state.preferences.followTranscript = !state.preferences.followTranscript;
    savePreferences();
    updateFollowButtons();
    if (state.preferences.followTranscript) {
      const activeCue = $(".cue.is-active");
      if (activeCue) scrollCueIntoView(activeCue);
    }
  }

  /* ------------------------------------------------------------------
     Shared render pieces
     ------------------------------------------------------------------ */

  function buildPageHead({ eyebrow, title, subtitle, side = null }) {
    return h(
      "header",
      { class: "page-head" },
      h(
        "div",
        { class: "page-head__main" },
        h("p", { class: "eyebrow", text: eyebrow }),
        h("h1", { tabindex: "-1", text: title }),
        subtitle ? h("p", { class: "page-sub", text: subtitle }) : null,
      ),
      side ? h("div", { class: "page-head__side" }, side) : null,
    );
  }

  function buildStreakPill() {
    return h(
      "a",
      { class: "streak-pill", href: "#/checkin", "aria-label": "查看打卡日历" },
      icon("calendar"),
      h("span", { text: "连续" }),
      h("strong", {
        dataset: { streakCount: true },
        text: String(calculateCurrentStreak()),
      }),
      h("span", { text: "天" }),
    );
  }

  function buildSpeedGroup() {
    return h(
      "div",
      { class: "speed-group", role: "group", "aria-label": "播放速度" },
      RATES.map((rate) =>
        h(
          "button",
          {
            class: "speed-button",
            type: "button",
            "data-action": "set-speed",
            "data-rate": String(rate),
            "aria-pressed": Number(state.preferences.rate) === rate ? "true" : "false",
            "aria-label": `${rate} 倍速`,
            title: `${rate} 倍速`,
            text: `${rate}×`,
          },
        ),
      ),
    );
  }

  function buildCover(practice, label) {
    const cover = h("div", { class: "practice-cover" });
    cover.appendChild(
      h("div", {
        class: "cover-fallback",
        "aria-hidden": "true",
        dataset: { initial: initialOf(sourceTitleOfPractice(practice)) },
      }),
    );
    const url = artworkForPractice(practice);
    if (url) {
      const img = h("img", {
        src: url,
        alt: "",
        decoding: "async",
        loading: "eager",
      });
      img.addEventListener("error", () => img.remove());
      cover.appendChild(img);
    }
    const duration = formatDuration(getPracticeDuration(practice));
    cover.appendChild(
      h(
        "div",
        { class: "cover-topline" },
        h("span", { class: "cover-badge", text: label }),
      ),
    );
    cover.appendChild(
      h(
        "div",
        { class: "cover-bottomline" },
        h("span", { class: "cover-caption", text: sourceTitleOfPractice(practice) }),
        h("span", {
          class: "cover-duration",
          "data-duration-label": true,
          text: duration || "--:--",
        }),
      ),
    );
    return cover;
  }

  function practiceKickerLabel(practice) {
    if (state.activeOrigin === "history" && state.active.key === practice.key) return "上次播放";
    if (practice.isDemo) {
      if (lastPlayback?.key === practice.key) return "上次播放";
      return lastPlayback || state.listeningHistory.length ? "示范音频" : "示范练习";
    }
    if (practice.kind === "video") return "视频精听";
    if (
      state.recommendation &&
      state.recommendation.practice &&
      state.recommendation.practice.key === practice.key
    ) {
      return "今日推荐";
    }
    return "订阅节目";
  }

  function buildPracticeInfo(practice) {
    const typeLabel = practice.isDemo
      ? "示范音频"
      : practice.kind === "video"
        ? "官方视频"
        : "音频节目";
    const kicker = practiceKickerLabel(practice);
    const duration = formatDuration(getPracticeDuration(practice));
    const published = parseDate(practice.publishedAt);
    const source = sourceTitleOfPractice(practice);
    const longTitle = practice.title && Array.from(practice.title).length > 44;

    const meta = h("div", { class: "practice-meta" });
    if (duration) {
      meta.appendChild(
        h(
          "span",
          { class: "meta-item" },
          icon("clock"),
          h("span", {
            "data-duration-label": true,
            text: duration,
          }),
        ),
      );
    }
    if (published) {
      meta.appendChild(
        h(
          "span",
          { class: "meta-item" },
          icon("calendar"),
          h("span", { text: formatShortDate(published) }),
        ),
      );
    }
    if (practice.transcripts && practice.transcripts.length) {
      meta.appendChild(
        h(
          "span",
          { class: "meta-item" },
          icon("captions"),
          h("span", { text: "节目提供字幕" }),
        ),
      );
    }
    if (practice.kind === "video") {
      meta.appendChild(
        h(
          "span",
          { class: "meta-item" },
          icon("video"),
          h("span", { text: "YouTube 官方播放器" }),
        ),
      );
    }

    const actions = h("div", { class: "practice-actions" });
    const downloadAction = buildDownloadAudioAction(practice, {
      active: true,
      className: "text-button",
    });
    if (downloadAction) actions.appendChild(downloadAction);
    const externalLink = asHttpUrl(practice.link);
    if (externalLink) {
      actions.appendChild(
        h(
          "a",
          {
            class: "text-button",
            href: externalLink,
            target: "_blank",
            rel: "noopener noreferrer",
          },
          practice.kind === "video" ? "在 YouTube 打开" : "打开原始页面",
          icon("external"),
        ),
      );
    }

    return h(
      "div",
      { class: "practice-info" },
      h(
        "div",
        { class: "kicker-row" },
        h("span", { class: "kicker", text: kicker }),
        h("span", { class: "kicker-sep", "aria-hidden": "true" }),
        h("span", { class: "kicker-note", text: typeLabel }),
      ),
      h("h2", {
        class: `practice-title${longTitle || practice.kind === "video" ? " practice-title--small" : ""}`,
        id: "practice-title",
        tabindex: "-1",
        lang: practice.kind === "video" ? undefined : "fr",
        text: practice.title,
      }),
      h(
        "div",
        { class: "source-line" },
        h("strong", { text: source }),
        h("span", { class: "source-dot", "aria-hidden": "true" }),
        h("span", { text: practice.isDemo ? "约 53 秒" : typeLabel }),
      ),
      practice.description
        ? h("p", { class: "practice-description", text: practice.description })
        : null,
      meta.childNodes.length ? meta : null,
      actions.childNodes.length ? actions : null,
    );
  }

  function buildPracticeHero(practice) {
    if (practice.kind === "video") {
      return h(
        "section",
        { class: "practice-hero practice-hero--video", "aria-labelledby": "practice-title" },
        buildVideoStage(practice),
        buildPracticeInfo(practice),
      );
    }
    return h(
      "section",
      { class: "practice-hero", "aria-labelledby": "practice-title" },
      buildCover(practice, practiceKickerLabel(practice)),
      buildPracticeInfo(practice),
    );
  }

  function buildAudioPlayer(practice) {
    const duration = formatDuration(getPracticeDuration(practice));
    const hasAudio = Boolean(activeAudioSourceUrl(practice));
    const initialStatus = hasAudio ? "正在载入音频…" : "这条节目没有可播放的音频。";
    return h(
      "section",
      { class: "player-deck", "aria-label": "音频播放器" },
      h(
        "div",
        { class: "player-top" },
        h(
          "div",
          { class: "player-label" },
          h("span", { text: "法语音频" }),
        ),
        h(
          "div",
          { class: "transport" },
          h(
            "button",
            {
              class: "transport-button",
              type: "button",
              "data-action": "skip-back",
              "aria-label": "后退 10 秒",
              title: "后退 10 秒",
            },
            icon("rewind"),
            h("span", { class: "transport__num", "aria-hidden": "true", text: "10" }),
          ),
          h(
            "button",
            {
              class: "play-main transport-button",
              type: "button",
              "data-action": "toggle-play",
              "aria-label": "播放",
              title: "播放 / 暂停",
            },
            icon("play"),
          ),
          h(
            "button",
            {
              class: "transport-button",
              type: "button",
              "data-action": "skip-forward",
              "aria-label": "前进 10 秒",
              title: "前进 10 秒",
            },
            icon("forward"),
            h("span", { class: "transport__num", "aria-hidden": "true", text: "10" }),
          ),
        ),
        h(
          "div",
          { class: "speed-group-wrap" },
          h("span", { class: "speed-label", text: "速度" }),
          buildSpeedGroup(),
        ),
      ),
      h(
        "div",
        { class: "progress-row" },
        h("span", {
          class: "timecode",
          "data-player-current": true,
          text: "00:00",
        }),
        h(
          "div",
          { class: "progress-control" },
          h("input", {
            class: "progress-range",
            type: "range",
            min: "0",
            max: "1000",
            step: "1",
            value: "0",
            "data-player-progress": true,
            "aria-label": "播放进度",
            "aria-valuetext": `00:00 / ${duration || "--:--"}`,
            disabled: !hasAudio,
          }),
        ),
        h("span", {
          class: "timecode timecode--right",
          "data-player-duration": true,
          text: duration || "--:--",
        }),
      ),
      h(
        "div",
        { class: "player-sub" },
        h(
          "button",
          {
            class: "deck-tool",
            type: "button",
            "data-action": "toggle-captions",
            "aria-pressed": state.preferences.captionsVisible ? "true" : "false",
          },
          icon("captions"),
          h("span", {
            class: "js-caption-state",
            text: state.preferences.captionsVisible ? "字幕已开" : "字幕已关",
          }),
        ),
        h(
          "button",
          {
            class: "deck-tool",
            type: "button",
            "data-action": "replay-cue",
          },
          icon("repeat"),
          "重听本句",
        ),
        h(
          "button",
          {
            class: "deck-tool",
            type: "button",
            "data-action": "open-captions",
          },
          icon("file"),
          "导入字幕",
        ),
        h("span", {
          class: `player-status js-player-status${hasAudio ? "" : " is-error"}`,
          role: "status",
          "aria-live": "polite",
          text: initialStatus,
        }),
      ),
    );
  }

  function buildVideoStage(practice) {
    return h(
      "div",
      { class: "video-stage", "data-video-stage": true, "aria-label": "视频播放器" },
      h(
        "div",
        { class: "video-frame", "data-video-frame": true },
        h("div", { class: "video-mount", "data-video-mount": true }),
        buildVideoOverlay(practice, {
          title: "正在连接 YouTube 官方播放器…",
          text: "首次载入可能需要几秒。如果一直无法载入，可以直接打开 YouTube 观看。",
          spinner: true,
          external: true,
        }),
      ),
      h(
        "div",
        { class: "video-toolbar" },
        h(
          "button",
          { class: "deck-tool", type: "button", "data-action": "replay-cue" },
          icon("repeat"),
          "重听本句",
        ),
        h(
          "button",
          {
            class: "deck-tool",
            type: "button",
            "data-action": "toggle-captions",
            "aria-pressed": state.preferences.captionsVisible ? "true" : "false",
          },
          icon("captions"),
          h("span", {
            class: "js-caption-state",
            text: state.preferences.captionsVisible ? "字幕已开" : "字幕已关",
          }),
        ),
        buildSpeedGroup(),
      ),
      h("div", {
        class: "video-status",
        "data-video-status": true,
        role: "status",
        "aria-live": "polite",
        text: "正在连接 YouTube 官方播放器…",
      }),
    );
  }

  function buildImportedNote(record) {
    return h(
      "div",
      { class: "imported-note" },
      h(
        "span",
        { class: "imported-note__label" },
        icon("file"),
        h("span", { text: `已导入：${record.name || "字幕文件"}` }),
      ),
      h(
        "button",
        {
          class: "text-button text-button--danger",
          type: "button",
          "data-action": "remove-imported-captions",
        },
        "移除导入字幕",
      ),
    );
  }

  function desktopAudioIsUnverified(record, practice) {
    return Boolean(
      record &&
        record.status === "ready" &&
        record.source === "desktop" &&
        practice &&
        practice.kind === "audio" &&
        !practice.isDemo &&
        !transcriptAudioSourceUrl(record.audioUrl),
    );
  }

  function buildBilingualCueButton(item) {
    return h(
      "button",
      {
        class: "cue cue--bilingual",
        type: "button",
        "data-action": "seek-cue",
        "data-index": String(item.index),
        title: `跳转到 ${formatTime(item.cue.start)}`,
      },
      h("span", { class: "cue__time", text: formatTime(item.cue.start) }),
      h("span", { class: "cue__text", lang: "fr", text: item.cue.text }),
    );
  }

  function buildBilingualSharedCue(item) {
    return h(
      "button",
      {
        class: "bilingual-cue-shared",
        type: "button",
        "data-action": "seek-cue",
        "data-index": String(item.index),
        title: `这句法语同时对应相邻的中文段落 · 跳到 ${formatTime(item.cue.start)}`,
      },
      h("span", {
        class: "bilingual-cue-shared__time",
        text: formatTime(item.cue.start),
      }),
      h("span", {
        class: "bilingual-cue-shared__text",
        lang: "fr",
        text: item.cue.text,
      }),
    );
  }

  function buildBilingualTranscript(record) {
    const groups = groupCuesByTranslationBlocks(record.cues, record.translation.blocks);
    const list = h("div", {
      class: "transcript-list bilingual-list",
      "data-bilingual-list": true,
    });
    for (const group of groups) {
      if (!group.block) {
        if (!group.cueItems.length) continue;
        list.appendChild(
          h(
            "article",
            { class: "bilingual-block bilingual-block--orphan" },
            h("p", {
              class: "bilingual-block__orphan-label",
              text: "这些法语句子还没有对应的中文段落",
            }),
            h(
              "div",
              { class: "bilingual-block__fr" },
              group.cueItems.map(buildBilingualCueButton),
            ),
          ),
        );
        continue;
      }
      const timed = group.block.start !== null && group.block.end !== null;
      const frenchNodes = [
        ...(group.sharedItems || []).map(buildBilingualSharedCue),
        ...(group.cueItems || []).map(buildBilingualCueButton),
      ];
      const sourceText = String(group.block.text || "").trim();
      const frenchColumn = frenchNodes.length
        ? h("div", { class: "bilingual-block__fr" }, frenchNodes)
        : null;
      const chineseColumn = sourceText
        ? timed
          ? h(
              "button",
              {
                class: "bilingual-block__zh",
                type: "button",
                "data-action": "seek-time",
                "data-time": String(group.block.start),
                title: `跳到 ${formatTime(group.block.start)}`,
              },
              h("span", {
                class: "bilingual-block__range",
                text: translationBlockRangeLabel(group.block),
              }),
              h("span", {
                class: "bilingual-block__text",
                lang: "zh-CN",
                text: group.block.text,
              }),
            )
          : h(
              "div",
              { class: "bilingual-block__zh is-static" },
              h("span", {
                class: "bilingual-block__range",
                text: "无时间轴",
              }),
              h("span", {
                class: "bilingual-block__text",
                lang: "zh-CN",
                text: group.block.text,
              }),
            )
        : null;

      let blockNode;
      if (frenchColumn && chineseColumn) {
        blockNode = h(
          "article",
          {
            class: `bilingual-block${timed ? "" : " is-untimed"}`,
            "data-translation-index": String(group.blockIndex),
          },
          frenchColumn,
          chineseColumn,
        );
      } else if (frenchColumn) {
        blockNode = h(
          "article",
          {
            class: `bilingual-block is-french-only${timed ? "" : " is-untimed"}`,
            "data-translation-index": String(group.blockIndex),
          },
          h("p", {
            class: "bilingual-block__orphan-label",
            text: "这段还没有中文译文",
          }),
          frenchColumn,
        );
      } else if (chineseColumn) {
        blockNode = h(
          "article",
          {
            class: `bilingual-block is-chinese-only${timed ? "" : " is-untimed"}`,
            "data-translation-index": String(group.blockIndex),
          },
          chineseColumn,
        );
      } else {
        continue;
      }
      list.appendChild(blockNode);
    }
    return list;
  }

  function buildUntimedBilingualTranscript(record) {
    const list = h("div", {
      class: "transcript-list bilingual-list bilingual-list--untimed",
      "data-bilingual-list": true,
    });
    const blocks = record.translation.blocks;
    const complete = record.paragraphs.length === blocks.length;
    if (!complete) {
      list.appendChild(
        h("p", {
          class: "bilingual-block__mismatch-note",
          text: "法语段落与中文段落数量不同：下面分别保留原文和已有译文，不猜测它们的一一对应。",
        }),
      );
      blocks.forEach((block) => {
        const text = String(block.text || "").trim();
        if (!text) return;
        list.appendChild(
          h(
            "article",
            { class: "bilingual-block is-untimed is-chinese-only" },
            h(
              "div",
              { class: "bilingual-block__zh is-static" },
              h("span", { class: "bilingual-block__range", text: "无时间轴" }),
              h("span", { class: "bilingual-block__text", lang: "zh-CN", text }),
            ),
          ),
        );
      });
      record.paragraphs.forEach((paragraph) => {
        list.appendChild(
          h(
            "article",
            { class: "bilingual-block is-untimed is-french-only" },
            h("p", { class: "bilingual-block__orphan-label", text: "法语原文" }),
            h("p", { class: "bilingual-block__paragraph", lang: "fr", text: paragraph }),
          ),
        );
      });
      return list;
    }
    blocks.forEach((block, index) => {
      const french = record.paragraphs[index];
      const text = String(block.text || "").trim();
      if (!text && !french) return;
      if (!text) {
        list.appendChild(
          h(
            "article",
            { class: "bilingual-block is-untimed is-french-only" },
            h("p", { class: "bilingual-block__orphan-label", text: "这段还没有中文译文" }),
            h("p", { class: "bilingual-block__paragraph", lang: "fr", text: french }),
          ),
        );
        return;
      }
      const chinese = h(
        "div",
        { class: "bilingual-block__zh is-static" },
        h("span", { class: "bilingual-block__range", text: "无时间轴" }),
        h("span", { class: "bilingual-block__text", lang: "zh-CN", text }),
      );
      if (!french) {
        list.appendChild(
          h(
            "article",
            { class: "bilingual-block is-untimed is-chinese-only" },
            chinese,
          ),
        );
        return;
      }
      list.appendChild(
        h(
          "article",
          { class: "bilingual-block is-untimed" },
          h("p", { class: "bilingual-block__paragraph", lang: "fr", text: french }),
          chinese,
        ),
      );
    });
    return list;
  }

  function buildBilingualReviewNotice(record) {
    if (!record.translation || !record.translation.needsReview) return null;
    return h(
      "div",
      {
        class: "bilingual-review",
        role: "status",
        "data-bilingual-review": true,
      },
      icon("alert"),
      h("p", { text: "法语字幕改过，中文译文仍然保留，但可能已经对不上。" }),
      h(
        "button",
        {
          class: "text-button",
          type: "button",
          "data-desktop-action": "open-translation",
        },
        isAndroidClient() ? "手动核对中文" : "重新生成中文",
      ),
    );
  }

  function buildDesktopTranscriptNote(record, practice) {
    const matchedAudio = transcriptAudioSourceUrl(record.audioUrl);
    const unverifiedAudio = desktopAudioIsUnverified(record, practice);
    const translation =
      record.translation && record.translation.blocks.length ? record.translation : null;
    const mode = desktopBilingualMode(record);
    const filledTranslation = translation ? translationFilledCount(translation) : 0;
    const translationTag = translation
      ? translation.needsReview
        ? "中文待复核"
        : filledTranslation === translation.blocks.length
          ? `中文 · ${filledTranslation} 段`
          : `中文 · ${filledTranslation}/${translation.blocks.length} 段`
      : "中文未添加";
    return h(
      "div",
      { class: "imported-note imported-note--desktop imported-note--saved" },
      h(
        "span",
        { class: "imported-note__label" },
        icon(isAndroidClient() ? "cloud" : "monitor"),
        h("span", {
          text: `${isAndroidClient() ? "已保存字幕" : "本机生成"}${record.desktopSavedAt ? ` · 保存于 ${formatShortDate(record.desktopSavedAt)}` : ""}`,
        }),
      ),
      h(
        "div",
        { class: "imported-note__actions desktop-saved-actions" },
        h("span", {
          class: `desktop-note-tag desktop-note-tag--translation${
            translation && translation.needsReview ? " is-review" : ""
          }`,
          text: translationTag,
        }),
        h("span", {
          class: "desktop-note-tag",
          text: matchedAudio
            ? record.audioPaired
              ? "同步音频已匹配"
              : isAndroidClient()
                ? "音频已匹配"
                : "本机音频已匹配"
            : unverifiedAudio
              ? "音频未核对"
              : "已保存",
        }),
        translation
          ? h(
              "div",
              {
                class: "desktop-view-toggle",
                role: "group",
                "aria-label": "字幕显示方式",
              },
              h(
                "button",
                {
                  class: "desktop-view-toggle__button",
                  type: "button",
                  "data-desktop-action": "set-transcript-view",
                  "data-view": "bilingual",
                  "aria-pressed": mode === "bilingual" ? "true" : "false",
                },
                "双语对照",
              ),
              h(
                "button",
                {
                  class: "desktop-view-toggle__button",
                  type: "button",
                  "data-desktop-action": "set-transcript-view",
                  "data-view": "french",
                  "aria-pressed": mode === "french" ? "true" : "false",
                },
                "法语原文",
              ),
            )
          : h(
              "button",
              {
                class: "button button--small desktop-saved-action",
                type: "button",
                "data-desktop-action": "open-translation",
                title: "添加中文译文",
              },
              icon("translate"),
              "双语对照",
            ),
        h(
          "button",
          {
            class: "button button--small desktop-edit-button",
            type: "button",
            "data-desktop-action": "edit-transcript",
          },
          icon("edit"),
          "编辑字幕",
        ),
        practice.transcripts && practice.transcripts.length
          ? h(
              "button",
              {
                class: "text-button",
                type: "button",
                "data-desktop-action": "use-official",
              },
              "改用节目字幕",
            )
          : null,
      ),
      unverifiedAudio
        ? h("p", {
            class: "desktop-audio-note",
            text: isAndroidClient()
              ? "当前音频版本未核对，广告可能导致时间不准。可以稍后在电脑上重新生成并同步。"
              : "当前音频版本未核对，广告可能导致时间不准。可在这台电脑重新生成。",
          })
        : null,
    );
  }

  function transcriptStatusText(record, practice) {
    if (!record) return "尚未载入字幕";
    if (record.status === "loading") {
      return record.slow ? "网络较慢，仍在读取字幕…" : "正在读取字幕…";
    }
    if (record.status === "error") return "字幕读取失败";
    if (record.status === "empty") {
      return practice.kind === "video" ? "还没有导入字幕" : "这条节目没有提供字幕";
    }
    if (record.status === "ready") {
      if (record.source === "imported") {
        return `已导入 · ${record.name || "字幕文件"}`;
      }
      const count = record.cues && record.cues.length
        ? `${record.cues.length} 句`
        : "纯文本";
      const lang = record.language && /^fr/i.test(record.language) ? "法语 · " : "";
      if (record.source === "desktop") {
        const bilingual = record.translation
          ? record.translation.needsReview
            ? " · 中文待复核"
            : " · 双语"
          : "";
        return `${isAndroidClient() ? "已保存字幕" : "本机生成"} · ${lang}${count}${bilingual} · ${(record.format || "text").toUpperCase()}`;
      }
      return `${lang}${count} · ${(record.format || "text").toUpperCase()}`;
    }
    return "尚未载入字幕";
  }

  function buildTranscriptState({ practice, record }) {
    if (!record) return null;

    if (record.status === "loading" || record.status === "idle") {
      return h(
        "div",
        { class: "transcript-skeleton", role: "status", "aria-live": "polite" },
        h("div", { class: "skeleton-line" }),
        h("div", { class: "skeleton-line skeleton-line--short" }),
        h("div", { class: "skeleton-line" }),
        h("div", { class: "skeleton-line skeleton-line--tiny" }),
        h(
          "div",
          { class: "transcript-loading-note" },
          h("span", { class: "spinner spinner--small", "aria-hidden": "true" }),
          h("span", {
            "data-transcript-loading-note": true,
            text: record.slow ? "网络较慢，仍在读取字幕…" : "正在读取字幕…",
          }),
        ),
      );
    }

    if (record.status === "error") {
      return h(
        "div",
        { class: "transcript-state", role: "alert" },
        h("span", { class: "transcript-state__icon" }, icon("alert")),
        h("h4", { text: "字幕暂时没有载入" }),
        h("p", { text: record.error || "稍后重试，或导入你自己的字幕文件。" }),
        h(
          "div",
          { class: "transcript-state__actions" },
          h(
            "button",
            {
              class: "button button--small",
              type: "button",
              "data-action": "retry-transcript",
            },
            icon("refresh"),
            "重试",
          ),
          h(
            "button",
            {
              class: "text-button",
              type: "button",
              "data-action": "open-captions",
            },
            "导入字幕",
          ),
          asHttpUrl(practice.link)
            ? h(
                "a",
                {
                  class: "text-button",
                  href: asHttpUrl(practice.link),
                  target: "_blank",
                  rel: "noopener noreferrer",
                },
                "打开原始页面",
                icon("external"),
              )
            : null,
        ),
      );
    }

    if (
      record.status === "empty" ||
      (record.status === "ready" && !record.cues.length && !record.paragraphs.length)
    ) {
      const isVideo = practice.kind === "video";
      return h(
        "div",
        { class: "transcript-state" },
        h("span", { class: "transcript-state__icon" }, icon("captions")),
        h("h4", {
          text: isVideo ? "这条视频还没有可用字幕。" : "这条节目没有提供字幕。",
        }),
        h("p", {
          text: isVideo
            ? "YouTube 的字幕受登录与版权限制，不能直接读取。导入你保存的 .vtt / .srt 文件后，就能逐句回放。"
            : "可以导入本地的 .vtt、.srt 或 .txt 文件，配合音频逐句精听。",
        }),
        h(
          "div",
          { class: "transcript-state__actions" },
          h(
            "button",
            {
              class: "button button--primary button--small",
              type: "button",
              "data-action": "open-captions",
            },
            icon("plus"),
            "导入字幕",
          ),
          asHttpUrl(practice.link)
            ? h(
                "a",
                {
                  class: "text-button",
                  href: asHttpUrl(practice.link),
                  target: "_blank",
                  rel: "noopener noreferrer",
                },
                practice.kind === "video" ? "打开 YouTube" : "打开原始页面",
                icon("external"),
              )
            : null,
        ),
      );
    }

    if (record.status === "ready" && record.cues.length) {
      if (
        record.source === "desktop" &&
        record.translation &&
        desktopBilingualMode(record) === "bilingual"
      ) {
        return h(
          "div",
          { class: "bilingual-transcript" },
          buildBilingualReviewNotice(record),
          buildBilingualTranscript(record),
        );
      }
      return h(
        "div",
        { class: "transcript-list" },
        record.cues.map((cue, index) =>
          h(
            "button",
            {
              class: "cue",
              type: "button",
              "data-action": "seek-cue",
              "data-index": String(index),
              title: `跳转到 ${formatTime(cue.start)}`,
            },
            h("span", { class: "cue__time", text: formatTime(cue.start) }),
            h("span", { class: "cue__text", lang: "fr", text: cue.text }),
          ),
        ),
      );
    }

    if (record.status === "ready") {
      if (
        record.source === "desktop" &&
        record.translation &&
        desktopBilingualMode(record) === "bilingual"
      ) {
        return h(
          "div",
          { class: "bilingual-transcript" },
          buildBilingualReviewNotice(record),
          buildUntimedBilingualTranscript(record),
        );
      }
      return h(
        "div",
        { class: "transcript-copy" },
        h("span", { class: "transcript-tag" }, icon("file"), "纯文本 · 无时间轴"),
        record.paragraphs.map((paragraph) =>
          h("p", { lang: /[a-zà-ÿ]/i.test(paragraph) ? "fr" : undefined, text: paragraph }),
        ),
      );
    }

    return null;
  }

  function buildTranscriptPanel(practice) {
    const record = state.transcriptRecords.get(practice.key);
    const visible = state.preferences.captionsVisible;
    const status = transcriptStatusText(record, practice);
    const canFollow = record && record.status === "ready" && record.cues.length > 1;
    return h(
      "section",
      {
        class: "transcript-panel",
        "aria-labelledby": "transcript-title",
        hidden: !visible,
      },
      h(
        "div",
        { class: "panel-head" },
        h(
          "div",
          { class: "panel-head__main" },
          h("p", {
            class: "panel-kicker",
            text:
              record &&
              record.source === "desktop" &&
              record.translation &&
              desktopBilingualMode(record) === "bilingual"
                ? "双语对照"
                : "原文对照",
          }),
          h("h3", { class: "panel-title", id: "transcript-title", text: "字幕与逐句" }),
          h("p", {
            class: "panel-status",
            "data-transcript-status": true,
            text: status,
          }),
        ),
        h(
          "div",
          { class: "panel-actions" },
          canFollow
            ? h(
                "button",
                {
                  class: "tool-pill follow-toggle",
                  type: "button",
                  "data-action": "toggle-follow",
                  "aria-pressed": state.preferences.followTranscript ? "true" : "false",
                  title: "播放时自动滚动到当前句子",
                },
                "跟随",
              )
            : null,
          h(
            "button",
            {
              class: "tool-pill",
              type: "button",
              "data-action": "open-captions",
            },
            icon("plus"),
            "导入字幕",
          ),
          h(
            "button",
            {
              class: "tool-pill",
              type: "button",
              "data-action": "toggle-captions",
              title: "隐藏字幕",
            },
            icon("captions"),
            "隐藏",
          ),
        ),
      ),
      buildDesktopTranscriptBar(practice),
      record && record.status === "ready" && record.source === "imported"
        ? buildImportedNote(record)
        : null,
      record && record.status === "ready" && record.source === "desktop"
        ? buildDesktopTranscriptNote(record, practice)
        : null,
      buildTranscriptState({ practice, record }),
    );
  }

  function buildMethodPanel() {
    const steps = [
      {
        title: "盲听一遍",
        text: "先不看字幕，抓住大意，也留意还没听出来的词。",
      },
      {
        title: "对照字幕",
        text: "打开字幕，点击任一句跳回那里，反复听清连读和语调。",
      },
      {
        title: "跟读并打卡",
        text: "降到 0.75× 跟读，再回到这里留下今天的记录。",
      },
    ];
    return h(
      "section",
      { class: "method-panel", "aria-labelledby": "method-title" },
      h(
        "div",
        { class: "method-panel__head" },
        h("h3", { id: "method-title", text: "练习建议" }),
        h("span", { class: "method-panel__label", text: "三步" }),
      ),
      h(
        "ol",
        { class: "method-list" },
        steps.map((step, index) =>
          h(
            "li",
            { class: "method-step" },
            h("span", {
              class: "method-step__num",
              text: String(index + 1).padStart(2, "0"),
            }),
            h(
              "div",
              {},
              h("h4", { text: step.title }),
              h("p", { text: step.text }),
            ),
          ),
        ),
      ),
    );
  }

  function buildMiniCheckin() {
    const checked = state.checkins.has(localDateKey());
    const streak = calculateCurrentStreak();
    return h(
      "section",
      {
        class: `mini-checkin js-mini-checkin${checked ? " is-done" : ""}`,
        "aria-labelledby": "mini-checkin-label",
      },
      h("p", {
        class: "mini-checkin__label",
        id: "mini-checkin-label",
        text: "连续练习",
      }),
      h(
        "div",
        { class: "mini-checkin__row" },
        h(
          "p",
          {},
          h("span", {
            class: "mini-checkin__number",
            "data-streak-count": true,
            text: String(streak),
          }),
          h("span", { class: "mini-checkin__unit", text: "天" }),
        ),
      ),
      h("p", {
        class: "mini-checkin__status",
        text: checked
          ? "今天已经打卡，明天再继续。"
          : "完成一次练习后，就在这里留下今天的记录。",
      }),
      h(
        "div",
        { class: "mini-checkin__actions" },
        checked
          ? [
              h(
                "button",
                {
                  class: "button button--cream button--small",
                  type: "button",
                  disabled: true,
                },
                icon("check"),
                "今日已打卡",
              ),
              h(
                "button",
                {
                  class: "text-button",
                  type: "button",
                  "data-action": "undo-checkin",
                },
                "撤销",
              ),
            ]
          : h(
              "button",
              {
                class: "button button--cream button--small",
                type: "button",
                "data-action": "checkin-today",
              },
              "标记今天",
            ),
        h("a", { class: "mini-checkin__link", href: "#/checkin" }, "打卡日历"),
      ),
      h("p", {
        class: "mini-checkin__note",
        text: state.desktop.available
          ? "记录保存在本机，开启 WebDAV 后会同步。"
          : "记录保存在当前浏览器。",
      }),
    );
  }

  function transcriptIsBilingual(practice) {
    const record = practice ? state.transcriptRecords.get(practice.key) : null;
    return Boolean(
      record &&
        record.status === "ready" &&
        record.source === "desktop" &&
        record.translation &&
        record.translation.blocks.length &&
        desktopBilingualMode(record) === "bilingual",
    );
  }

  function buildStudyArea(practice) {
    const grid = h("div", {
      class: `study-grid${state.preferences.captionsVisible ? "" : " is-captions-hidden"}${
        transcriptIsBilingual(practice) ? " has-bilingual" : ""
      }`,
    });
    grid.appendChild(buildTranscriptPanel(practice));
    grid.appendChild(
      h(
        "aside",
        { class: "practice-guide" },
        buildMethodPanel(),
        buildMiniCheckin(),
      ),
    );
    return grid;
  }

  function refreshTodayCheckinCard() {
    const old = $(".js-mini-checkin");
    if (!old) return;
    const activeElement = document.activeElement;
    const hadFocus = old.contains(activeElement);
    const focusAction = hadFocus ? activeElement.dataset.action : "";
    const next = buildMiniCheckin();
    old.replaceWith(next);
    if (hadFocus) {
      const target =
        (focusAction && next.querySelector(`[data-action="${focusAction}"]`)) ||
        next.querySelector("button:not(:disabled), a");
      if (target) focusWithoutScroll(target);
    }
    updateAllStreakLabels();
    updateCaptionLabels();
  }

  function refreshTranscriptPanel() {
    if (state.view !== "today") return;
    const old = $(".transcript-panel");
    if (!old) return;
    const activeElement = document.activeElement;
    const hadFocus = old.contains(activeElement);
    const focusAction = hadFocus ? activeElement.dataset.action : "";
    const focusIndex = hadFocus ? activeElement.dataset.index : "";
    const focusDesktopAction = hadFocus ? activeElement.dataset.desktopAction || "" : "";
    const focusView = hadFocus ? activeElement.dataset.view || "" : "";
    const next = buildTranscriptPanel(state.active);
    old.replaceWith(next);
    const grid = $(".study-grid");
    if (grid) grid.classList.toggle("has-bilingual", transcriptIsBilingual(state.active));
    lastActiveCueIndex = -1;
    updateActiveCueForCurrentTime(currentMediaTime());
    if (hadFocus) {
      let target = null;
      if (focusAction === "seek-cue" && focusIndex !== "") {
        target = next.querySelector(
          `[data-action="seek-cue"][data-index="${escapeSelectorValue(focusIndex)}"]`,
        );
      }
      if (!target && focusDesktopAction === "set-transcript-view" && focusView) {
        target = next.querySelector(
          `[data-desktop-action="set-transcript-view"][data-view="${escapeSelectorValue(focusView)}"]`,
        );
      }
      if (!target && focusDesktopAction) {
        target = next.querySelector(
          `[data-desktop-action="${escapeSelectorValue(focusDesktopAction)}"]`,
        );
      }
      if (!target && focusAction) {
        target = next.querySelector(`[data-action="${focusAction}"]`);
      }
      if (!target) target = next.querySelector("button, a");
      if (target) focusWithoutScroll(target);
    }
  }

  function buildDailyPickContent() {
    const recommendation = state.recommendation;
    const activeKey = state.active ? state.active.key : "";
    if (recommendation && recommendation.practice.key !== activeKey) {
      const practice = recommendation.practice;
      const url = artworkForPractice(practice);
      const thumb = h("span", {
        class: "daily-pick__thumb",
        "aria-hidden": "true",
        dataset: { initial: initialOf(practice.source) },
      });
      if (url) {
        const img = h("img", { src: url, alt: "", loading: "lazy", decoding: "async" });
        img.addEventListener("error", () => img.remove());
        thumb.appendChild(img);
      }
      const meta = [];
      if (parseDate(practice.publishedAt)) meta.push(formatShortDate(practice.publishedAt));
      const duration = formatDuration(practice.durationSeconds);
      if (duration) meta.push(duration);
      return h(
        "button",
        {
          class: "daily-pick",
          type: "button",
          "data-action": "use-recommendation",
        },
        h(
          "span",
          { class: "daily-pick__label" },
          "今日推荐",
          h("small", { text: "每天一条" }),
        ),
        thumb,
        h(
          "span",
          { class: "daily-pick__body" },
          h("span", { class: "daily-pick__mobile-label", text: "今日推荐" }),
          h("span", { class: "daily-pick__source", text: practice.source }),
          h("span", { class: "daily-pick__title", text: practice.title }),
          meta.length
            ? h("span", { class: "daily-pick__meta", text: meta.join(" · ") })
            : null,
        ),
        h("span", { class: "daily-pick__cta" }, "开始精听", icon("arrow-right")),
      );
    }

    if (!recommendation && recommendationIsLoading()) {
      return h(
        "div",
        {
          class: "daily-pick daily-pick--loading",
          role: "status",
          "aria-busy": "true",
        },
        h(
          "span",
          { class: "daily-pick__label" },
          "今日推荐",
          h("small", { text: "请稍候" }),
        ),
        h("span", { class: "daily-pick__thumb", "aria-hidden": "true" }),
        h(
          "span",
          { class: "daily-pick__body" },
          h("span", {
            class: "daily-pick__source",
            "data-pick-loading-note": true,
            text: "正在从订阅里准备今天的一条…",
          }),
          h("span", {
            class: "daily-pick__title",
            text: "正在读取订阅",
          }),
          h("span", { class: "skeleton-line skeleton-line--short" }),
        ),
        h("span", { class: "spinner spinner--small", "aria-hidden": "true" }),
      );
    }
    return null;
  }

  function buildDailyPickSlot() {
    const slot = h("div", { class: "daily-pick-slot js-daily-pick-slot" });
    const content = buildDailyPickContent();
    if (content) slot.appendChild(content);
    return slot;
  }

  function refreshDailyPickSlot() {
    const slot = $(".js-daily-pick-slot");
    if (!slot || state.view !== "today") return;
    const content = buildDailyPickContent();
    if (content) slot.replaceChildren(content);
    else slot.replaceChildren();
  }

  function buildTodayView() {
    ensureTranscript(state.active);
    const head = buildPageHead({
      eyebrow: `精听 · ${formatLongDate()}`,
      title: "正在练习",
      subtitle:
        "当前打开的节目、字幕和精听工具都在这里。可以从订阅节目或收听历史继续换一条。",
      side: buildStreakPill(),
    });
    head.classList.add("page-head--today");
    const fragment = document.createDocumentFragment();
    const showResumeFirst = state.activeOrigin === "history";
    const dailyPick = buildDailyPickSlot();
    fragment.append(head);
    if (!showResumeFirst) fragment.append(dailyPick);
    fragment.append(buildPracticeHero(state.active));
    if (state.active.kind === "audio") {
      fragment.append(buildAudioPlayer(state.active));
    }
    fragment.append(buildStudyArea(state.active));
    if (showResumeFirst) fragment.append(dailyPick);
    return fragment;
  }

  /* ------------------------------------------------------------------
     Listening history view
     ------------------------------------------------------------------ */

  function historyPlayedLabel(entry) {
    const parts = [];
    if (entry.lastPlayedAt) parts.push(`最近收听 ${formatShortDate(entry.lastPlayedAt)}`);
    if (entry.lastPosition > 1) parts.push(`上次听到 ${formatTime(entry.lastPosition)}`);
    return parts.join(" · ");
  }

  function buildHistoryRow(entry) {
    const practice = practiceFromHistoryEntry(entry);
    const active = Boolean(practice && state.active.key === practice.key);
    const cover = h("div", { class: "history-cover", "aria-hidden": "true" });
    cover.appendChild(
      h("span", {
        class: "history-cover__fallback",
        text: initialOf(entry.source || entry.title),
      }),
    );
    const coverUrl = practice ? artworkForPractice(practice) : "";
    if (coverUrl) {
      const img = h("img", {
        src: coverUrl,
        alt: "",
        loading: "lazy",
        decoding: "async",
      });
      img.addEventListener("error", () => img.remove());
      cover.appendChild(img);
    }

    const meta = [];
    if (entry.source) meta.push(entry.source);
    const played = historyPlayedLabel(entry);
    if (played) meta.push(played);
    if (entry.durationSeconds) meta.push(formatDuration(entry.durationSeconds));
    if (entry.transcripts && entry.transcripts.length) meta.push("节目提供字幕");

    const actions = h(
      "div",
      { class: "history-row__actions" },
      h(
        "button",
        {
          class: "button button--small button--primary",
          type: "button",
          "data-action": "use-history",
          "data-history-key": entry.key,
          title: active
            ? "回到正在练习的节目，不会自动播放"
            : "重新打开这条节目，不会自动播放",
        },
        active ? icon("arrow-right") : icon("play"),
        active ? "返回练习" : "继续精听",
      ),
      entry.link
        ? h(
            "a",
            {
              class: "text-button",
              href: entry.link,
              target: "_blank",
              rel: "noopener noreferrer",
            },
            "原始页面",
            icon("external"),
          )
        : null,
    );

    return h(
      "article",
      {
        class: `history-row${active ? " is-active" : ""}`,
        "data-history-key": entry.key,
        "data-history-search": [entry.title, entry.source, formatShortDate(entry.lastPlayedAt)]
          .filter(Boolean)
          .join(" ")
          .toLowerCase(),
      },
      cover,
      h(
        "div",
        { class: "history-row__body" },
        h("p", { class: "history-row__meta", text: meta.join(" · ") }),
        h("h2", { class: "history-row__title", lang: "fr", text: entry.title }),
        entry.description
          ? h("p", {
              class: "history-row__desc",
              text: truncateText(entry.description, 150),
            })
          : null,
        actions,
      ),
    );
  }

  function buildHistoryView() {
    const entries = state.listeningHistory;
    const head = buildPageHead({
      eyebrow: "本机收听记录",
      title: "收听历史",
      subtitle: "按最近收听时间排列。可按节目名或单集标题查找。",
      side: entries.length
        ? h("span", { class: "history-count", text: `${entries.length} 条` })
        : null,
    });
    const fragment = document.createDocumentFragment();
    fragment.append(head);

    if (!entries.length) {
      fragment.append(
        h(
          "div",
          { class: "empty-state empty-state--compact" },
          h("span", { class: "empty-state__icon" }, icon("clock")),
          h("h3", { text: "还没有收听记录" }),
          h("p", {
            text: "真正播放过一段播客后，这里会记住那一条；只打开或拖动进度不会留下记录。",
          }),
          h(
            "div",
            { class: "empty-state__actions" },
            h(
              "a",
              { class: "button button--small", href: "#/subscriptions" },
              icon("rss"),
              "浏览订阅节目",
            ),
          ),
        ),
      );
    } else {
      fragment.append(
        h(
          "label",
          { class: "history-filter" },
          h("span", { class: "history-filter__label", text: "筛选" }),
          h("input", {
            class: "history-filter__input",
            type: "search",
            placeholder: "按节目名或单集标题查找",
            autocomplete: "off",
            spellcheck: "false",
            "data-history-filter": true,
          }),
        ),
      );
      const list = h("div", { class: "history-list", "data-history-list": true });
      entries.forEach((entry) => {
        list.appendChild(buildHistoryRow(entry));
      });
      fragment.append(list);
      fragment.append(
        h("p", {
          class: "history-filter-empty",
          "data-history-empty": true,
          role: "status",
          hidden: true,
          text: "没有匹配的收听记录。",
        }),
      );
      fragment.append(
        h("p", {
          class: "history-note",
          text: state.desktop.available
            ? "开启 WebDAV 后，收听历史会和打卡、订阅一起同步；即使节目已从订阅里消失，也能从这里重新打开。"
            : "即使节目已从订阅里消失，也能从这里重新打开。",
        }),
      );
    }
    return fragment;
  }


  /* ------------------------------------------------------------------
     Downloads view
     ------------------------------------------------------------------ */

  function historyEntryForDownload(row) {
    if (!row) return null;
    const keys = new Set(
      [row.id, row.canonicalId, listeningHistoryKey(row.feedUrl, row.episodeId)].filter(Boolean),
    );
    return (
      state.listeningHistory.find((entry) => keys.has(entry.key)) ||
      state.listeningHistory.find(
        (entry) =>
          row.feedUrl &&
          row.episodeId &&
          entry.feedUrl === row.feedUrl &&
          entry.episodeId === row.episodeId,
      ) ||
      null
    );
  }

  function practiceFromDownloadedRow(row) {
    const history = historyEntryForDownload(row);
    const subscription = row.feedUrl
      ? state.subscriptions.find(
          (item) => canonicalActivityFeedUrl(item.url) === row.feedUrl,
        )
      : null;
    let practice = null;
    if (subscription) {
      const record = state.feeds.get(subscription.id);
      const episode =
        record && record.status === "ready"
          ? record.data.episodes.find((item) => String(item.id) === row.episodeId)
          : null;
      if (episode) practice = practiceFromEpisode(subscription, record.data, episode);
    }
    if (!practice && history) practice = practiceFromHistoryEntry(history);
    if (!practice) {
      practice = {
        kind: "audio",
        key: row.id,
        id: row.episodeId || row.id,
        episodeId: row.episodeId || "",
        feedId: subscription ? subscription.id : "",
        feedUrl: row.feedUrl || "",
        isDemo: false,
        title: row.title,
        source: row.source,
        description: row.description,
        cover: row.cover,
        audioUrl: row.audioUrl,
        link: row.link,
        durationSeconds: row.durationSeconds,
        publishedAt: row.publishedAt,
        transcripts: row.transcripts.map((item) => ({ ...item })),
      };
    }
    return {
      practice: {
        ...practice,
        downloadId: row.id,
        localAudioUrl: row.localAudioUrl,
      },
      history,
    };
  }

  function loadDownloads(options = {}) {
    const api = downloadsApi();
    const downloads = state.downloads;
    if (!api) {
      downloads.available = false;
      return Promise.resolve();
    }
    downloads.available = true;
    if (downloads.loading) return downloads.request || Promise.resolve();
    if (downloads.loaded && options.force !== true) return Promise.resolve();
    if (downloads.error && options.force !== true) return Promise.resolve();

    downloads.loading = true;
    downloads.error = "";
    const version = downloads.version;
    const request = (async () => {
      try {
        const raw = await api.listDownloadedPodcasts();
        if (version !== downloads.version) return;
        setDownloadedPodcasts(raw);
      } catch (error) {
        if (version !== downloads.version) return;
        downloads.error = desktopErrorText(error, "读取已下载节目失败，请稍后再试。");
        console.warn("écoute: downloaded podcasts failed", error);
        if (options.quiet !== true && state.view === "downloads") {
          showToast(downloads.error, { tone: "error", duration: 6000 });
        }
      } finally {
        downloads.loading = false;
        downloads.request = null;
        refreshDownloadButtons();
        if (state.view === "downloads") renderView({ preserveScroll: true });
      }
    })();
    downloads.request = request;
    return request;
  }

  async function reloadDownloadsFromBackend() {
    const downloads = state.downloads;
    downloads.version += 1;
    if (downloads.loading && downloads.request) {
      await downloads.request;
    }
    await loadDownloads({ force: true, quiet: true });
  }

  function isDownloadBusy(set, row) {
    return Boolean(
      row && (set.has(row.id) || (row.canonicalId && set.has(row.canonicalId))),
    );
  }

  function isPodcastDeleting(id) {
    if (typeof id !== "string" || !id) return false;
    const deleting = state.downloads.deleting;
    if (deleting.has(id)) return true;
    const parsed = parseDownloadId(id);
    return parsed
      ? deleting.has(JSON.stringify(["rss", parsed.feedUrl, parsed.episodeId]))
      : false;
  }

  function downloadFormatChip(iconName, text, tone = "") {
    return h(
      "span",
      { class: `download-format${tone ? ` download-format--${tone}` : ""}` },
      icon(iconName),
      h("span", { text }),
    );
  }

  function buildLocalDownloadFormats(row, cloudRow) {
    const profile = audioProfileLabel(row.audioProfile);
    const formats = [
      profile
        ? downloadFormatChip("sliders", `本机已转换 · ${profile}`, "converted")
        : downloadFormatChip("monitor", "本机原始音频", "local"),
    ];
    if (cloudRow) {
      const cloudProfile = audioProfileLabel(cloudRow.audioProfile);
      formats.push(
        downloadFormatChip(
          "cloud",
          cloudProfile ? `云端转换版 · ${cloudProfile}` : "云端已有转换音频",
          "cloud",
        ),
      );
    } else if (state.downloads.cloud.loaded && state.downloads.cloud.configured) {
      formats.push(downloadFormatChip("cloud", "云端未同步", "muted"));
    }
    return formats;
  }

  function buildCloudDownloadFormats(row) {
    const profile = audioProfileLabel(row.audioProfile);
    const formats = [
      downloadFormatChip(
        "cloud",
        profile ? `云端转换音频 · ${profile}` : "云端转换音频",
        "converted",
      ),
    ];
    if (cloudPodcastLocalAvailable(row)) {
      formats.push(downloadFormatChip("download", "本机已有音频", "local"));
    }
    return formats;
  }

  function buildDownloadRow(row) {
    const { practice, history } = practiceFromDownloadedRow(row);
    const activeRow = downloadedRowFor(state.active);
    const active = activeRow ? activeRow.id === row.id : practice.key === state.active.key;
    const deleting = isDownloadBusy(state.downloads.deleting, row);
    const uploading = isDownloadBusy(state.downloads.uploading, row);
    const api = downloadsApi();
    const canDelete = Boolean(api && typeof api.deleteDownloadedPodcast === "function");
    const canUpload = Boolean(api && typeof api.uploadDownloadedPodcast === "function");
    const cloudRow = cloudPodcastForLocal(row);
    const cover = h("div", { class: "history-cover", "aria-hidden": "true" });
    cover.appendChild(
      h("span", {
        class: "history-cover__fallback",
        text: initialOf(row.source || row.title),
      }),
    );
    const coverUrl = row.cover || artworkForPractice(practice);
    if (coverUrl) {
      const img = h("img", {
        src: coverUrl,
        alt: "",
        loading: "lazy",
        decoding: "async",
      });
      img.addEventListener("error", () => img.remove());
      cover.appendChild(img);
    }

    const meta = [
      row.source,
      row.downloadedAt ? `下载于 ${formatShortDate(row.downloadedAt)}` : "",
      row.size ? formatBytes(row.size) : "",
      row.durationSeconds ? formatDuration(row.durationSeconds) : "",
      history ? historyPlayedLabel(history) : "",
    ].filter(Boolean);

    const actions = h(
      "div",
      { class: "history-row__actions" },
      h(
        "button",
        {
          class: "button button--small button--primary",
          type: "button",
          "data-action": "use-downloaded",
          "data-download-row-id": row.id,
          disabled: deleting,
          title: active
            ? "回到正在练习的节目，不会自动播放"
            : "打开本机下载的音频，不会自动播放",
        },
        active ? icon("arrow-right") : icon("play"),
        active ? "返回练习" : "继续精听",
      ),
      canUpload
        ? h(
            "button",
            {
              class: "text-button",
              type: "button",
              "data-action": "upload-downloaded",
              "data-download-row-id": row.id,
              disabled: uploading || deleting,
              title: uploading
                ? "正在同步到云端…"
                : "把这集音频和已保存字幕同步到 WebDAV",
            },
            icon("cloud"),
            uploading ? "正在同步…" : "同步到云端",
          )
        : null,
      row.link
        ? h(
            "a",
            {
              class: "text-button",
              href: row.link,
              target: "_blank",
              rel: "noopener noreferrer",
            },
            "原始页面",
            icon("external"),
          )
        : null,
      canDelete
        ? h(
            "button",
            {
              class: "text-button text-button--danger",
              type: "button",
              "data-action": "delete-downloaded",
              "data-download-row-id": row.id,
              disabled: deleting || uploading,
              title: "删除本机音频；已保存字幕和收听历史会保留",
            },
            icon("trash"),
            deleting ? "正在删除…" : "删除本机音频",
          )
        : null,
    );

    return h(
      "article",
      {
        class: `history-row download-row${active ? " is-active" : ""}${deleting || uploading ? " is-busy" : ""}`,
        "data-download-row": row.id,
        "aria-busy": deleting || uploading ? "true" : null,
      },
      cover,
      h(
        "div",
        { class: "history-row__body" },
        h("p", { class: "history-row__meta", text: meta.join(" · ") }),
        h("h2", { class: "history-row__title", lang: "fr", text: row.title }),
        h("div", { class: "download-formats" }, buildLocalDownloadFormats(row, cloudRow)),
        row.description
          ? h("p", {
              class: "history-row__desc",
              text: truncateText(row.description, 150),
            })
          : null,
        actions,
      ),
    );
  }

  function buildCloudDownloadRow(row) {
    const cloud = state.downloads.cloud;
    const deleting = cloud.deleting.has(row.id);
    const downloading = cloud.busy.has(row.id);
    const busy = deleting || downloading;
    const api = cloudDownloadsApi();
    const canDownload = Boolean(api && typeof api.downloadCloudPodcast === "function");
    const canDelete = Boolean(api && typeof api.deleteCloudPodcast === "function");
    const meta = [
      row.source,
      row.savedAt ? `保存于 ${formatShortDate(row.savedAt)}` : "",
      row.size ? formatBytes(row.size) : "",
    ].filter(Boolean);

    const actions = h("div", { class: "history-row__actions" });
    if (row.availableToDownload && canDownload) {
      actions.appendChild(
        h(
          "button",
          {
            class: "button button--small button--primary",
            type: "button",
            "data-action": "download-cloud",
            "data-cloud-id": row.id,
            disabled: busy,
            title: "下载这段云端音频到本机，之后离线也能收听",
          },
          icon("download"),
          downloading ? "正在下载…" : "下载到本机",
        ),
      );
    }
    if (canDelete) {
      actions.appendChild(
        h(
          "button",
          {
            class: "text-button text-button--danger",
            type: "button",
            "data-action": "delete-cloud",
            "data-cloud-id": row.id,
            disabled: busy,
            title: "删除 WebDAV 上的同步音频；字幕和收听历史会保留，不会自动重新上传",
          },
          icon("trash"),
          deleting ? "正在删除…" : "删除云端音频",
        ),
      );
    }

    return h(
      "article",
      {
        class: `history-row download-row cloud-row${deleting ? " is-busy" : ""}`,
        "data-cloud-row": row.id,
        "aria-busy": busy ? "true" : null,
      },
      h(
        "div",
        { class: "history-cover cloud-cover", "aria-hidden": "true" },
        icon("cloud"),
      ),
      h(
        "div",
        { class: "history-row__body" },
        h("p", { class: "history-row__meta", text: meta.join(" · ") }),
        h("h2", { class: "history-row__title", lang: "fr", text: row.title }),
        h("div", { class: "download-formats" }, buildCloudDownloadFormats(row)),
        row.availableToDownload
          ? null
          : h("p", { class: "download-row__hint", text: "同步对应字幕后可下载" }),
        actions.childNodes.length ? actions : null,
      ),
    );
  }

  function buildDownloadTab(tab, iconName, label, count, current) {
    return h(
      "button",
      {
        class: "download-tab",
        type: "button",
        "data-action": "downloads-tab",
        "data-tab": tab,
        "aria-pressed": current === tab ? "true" : "false",
      },
      icon(iconName),
      h("span", { text: label }),
      Number.isFinite(count)
        ? h("span", { class: "download-tab__count", text: String(count) })
        : null,
    );
  }

  function buildDownloadsTabs(current) {
    const downloads = state.downloads;
    const cloud = downloads.cloud;
    const localCount = downloads.loaded ? downloads.items.length : NaN;
    const cloudCount = cloud.loaded ? cloud.items.length : NaN;
    return h(
      "div",
      { class: "download-tabs", role: "group", "aria-label": "音频来源" },
      buildDownloadTab("local", "download", "本机", localCount, current),
      buildDownloadTab("cloud", "cloud", "云端音频", cloudCount, current),
    );
  }

  function buildLocalDownloadsPanel() {
    const downloads = state.downloads;
    const fragment = document.createDocumentFragment();

    if (downloads.loading && !downloads.items.length) {
      fragment.append(
        h(
          "div",
          { class: "download-state", role: "status", "aria-live": "polite" },
          h("span", { class: "spinner", "aria-hidden": "true" }),
          h("p", { text: "正在读取已下载的节目…" }),
        ),
      );
      return fragment;
    }

    if (downloads.error && !downloads.items.length) {
      fragment.append(
        h(
          "div",
          { class: "empty-state empty-state--compact" },
          h("span", { class: "empty-state__icon" }, icon("alert")),
          h("h3", { text: "已下载节目暂时读不到" }),
          h("p", { text: downloads.error }),
          h(
            "div",
            { class: "empty-state__actions" },
            h(
              "button",
              {
                class: "button button--small",
                type: "button",
                "data-action": "retry-downloads",
              },
              icon("refresh"),
              "重试",
            ),
            h(
              "a",
              { class: "button button--small", href: "#/subscriptions" },
              icon("rss"),
              "浏览订阅节目",
            ),
          ),
        ),
      );
      return fragment;
    }

    if (!downloads.items.length) {
      fragment.append(
        h(
          "div",
          { class: "empty-state empty-state--compact" },
          h("span", { class: "empty-state__icon" }, icon("download")),
          h("h3", { text: "还没有下载的节目" }),
          h("p", {
            text: "在节目单集或当前正在练习的节目处点「下载音频」，下载后即使离线也能从这里打开。",
          }),
          h(
            "div",
            { class: "empty-state__actions" },
            h(
              "a",
              { class: "button button--small", href: "#/subscriptions" },
              icon("rss"),
              "浏览订阅节目",
            ),
          ),
        ),
      );
      return fragment;
    }

    if (downloads.error) {
      fragment.append(
        h(
          "p",
          { class: "download-inline-error", role: "alert" },
          downloads.error,
          h(
            "button",
            {
              class: "text-button",
              type: "button",
              "data-action": "retry-downloads",
            },
            "重试",
          ),
        ),
      );
    } else if (downloads.loading) {
      fragment.append(
        h("p", {
          class: "history-note",
          role: "status",
          text: "正在刷新已下载的节目…",
        }),
      );
    }

    const list = h("div", { class: "history-list download-list" });
    downloads.items.forEach((row) => list.appendChild(buildDownloadRow(row)));
    fragment.append(list);
    fragment.append(
      h("p", {
        class: "history-note",
        text: "本机音频删除后，已保存字幕和收听历史仍会保留；已转换为 Opus 的音频会标注音质。点「同步到云端」可单独上传或恢复云端音频。",
      }),
    );
    return fragment;
  }

  function buildCloudDownloadsPanel() {
    const cloud = state.downloads.cloud;
    const fragment = document.createDocumentFragment();

    if (!cloud.available) {
      fragment.append(
        h(
          "div",
          { class: "empty-state empty-state--compact" },
          h("span", { class: "empty-state__icon" }, icon("cloud")),
          h("h3", { text: "当前客户端没有云端音频功能" }),
          h("p", {
            text: "更新客户端后，可以在这里查看 WebDAV 上已同步的音频。",
          }),
        ),
      );
      return fragment;
    }

    if (cloud.loading && !cloud.items.length) {
      fragment.append(
        h(
          "div",
          { class: "download-state", role: "status", "aria-live": "polite" },
          h("span", { class: "spinner", "aria-hidden": "true" }),
          h("p", { text: "正在读取云端音频…" }),
        ),
      );
      return fragment;
    }

    if (cloud.error && !cloud.items.length) {
      fragment.append(
        h(
          "div",
          { class: "empty-state empty-state--compact" },
          h("span", { class: "empty-state__icon" }, icon("alert")),
          h("h3", { text: "云端音频暂时读不到" }),
          h("p", { text: cloud.error }),
          h(
            "div",
            { class: "empty-state__actions" },
            h(
              "button",
              {
                class: "button button--small",
                type: "button",
                "data-action": "retry-cloud",
              },
              icon("refresh"),
              "重试",
            ),
          ),
        ),
      );
      return fragment;
    }

    if (!cloud.configured && !cloud.items.length) {
      fragment.append(
        h(
          "div",
          { class: "empty-state empty-state--compact" },
          h("span", { class: "empty-state__icon" }, icon("cloud")),
          h("h3", { text: "云端音频还没有设置" }),
          h("p", {
            text: "在客户端设置中填写 WebDAV 地址后，Windows 上传的同步音频会出现在这里。",
          }),
          state.desktop.available
            ? h(
                "div",
                { class: "empty-state__actions" },
                h(
                  "button",
                  {
                    class: "button button--small",
                    type: "button",
                    "data-desktop-action": "open-settings",
                    "data-section": "webdav",
                  },
                  icon("sliders"),
                  "打开同步设置",
                ),
              )
            : null,
        ),
      );
      return fragment;
    }

    if (!cloud.items.length) {
      fragment.append(
        h(
          "div",
          { class: "empty-state empty-state--compact" },
          h("span", { class: "empty-state__icon" }, icon("cloud")),
          h("h3", { text: "云端还没有音频" }),
          h("p", {
            text: "在 Windows 上生成字幕后，会把配对音频压缩成 Opus 并同步到这里。删除后不会自动重新上传，需要时可从「本机」手动同步。",
          }),
        ),
      );
      return fragment;
    }

    if (cloud.error) {
      fragment.append(
        h(
          "p",
          { class: "download-inline-error", role: "alert" },
          cloud.error,
          h(
            "button",
            {
              class: "text-button",
              type: "button",
              "data-action": "retry-cloud",
            },
            "重试",
          ),
        ),
      );
    } else if (cloud.loading) {
      fragment.append(
        h("p", {
          class: "history-note",
          role: "status",
          text: "正在刷新云端音频…",
        }),
      );
    }

    const list = h("div", { class: "history-list download-list" });
    cloud.items.forEach((row) => list.appendChild(buildCloudDownloadRow(row)));
    fragment.append(list);
    fragment.append(
      h("p", {
        class: "history-note",
        text: "云端音频通过 WebDAV 同步。删除只会移除同步音频，已保存字幕和收听历史仍会保留，也不会自动重新上传；需要时可从「本机」手动同步。",
      }),
    );
    return fragment;
  }

  function buildDownloadsView() {
    const downloads = state.downloads;
    const cloud = downloads.cloud;
    const tab = downloads.tab === "cloud" ? "cloud" : "local";
    const head = buildPageHead({
      eyebrow:
        tab === "cloud" ? "WebDAV · 云端音频" : "离线收听 · 本机音频",
      title: "已下载节目",
      subtitle: !downloads.available
        ? "下载功能只在 Android 或 Windows 客户端内可用。"
        : tab === "cloud"
          ? "WebDAV 上的同步音频。删除后不会自动重新上传，可在「本机」手动同步恢复；已保存字幕和收听历史会保留。"
          : "音频保存在本机，打开后可以直接继续精听；已转换为 Opus 的音频会标注音质。",
      side:
        tab === "cloud"
          ? cloud.loaded && cloud.items.length
            ? h("span", { class: "history-count", text: `${cloud.items.length} 条` })
            : null
          : downloads.loaded && downloads.items.length
            ? h("span", { class: "history-count", text: `${downloads.items.length} 条` })
            : null,
    });
    const fragment = document.createDocumentFragment();
    fragment.append(head);

    if (!downloads.available) {
      fragment.append(
        h(
          "div",
          { class: "empty-state empty-state--compact" },
          h("span", { class: "empty-state__icon" }, icon("download")),
          h("h3", { text: "当前环境没有下载功能" }),
          h("p", {
            text: "音频下载和离线收听由客户端提供；在浏览器里仍然可以正常在线收听和导入字幕。",
          }),
          h(
            "div",
            { class: "empty-state__actions" },
            h(
              "a",
              { class: "button button--small", href: "#/subscriptions" },
              icon("rss"),
              "浏览订阅节目",
            ),
          ),
        ),
      );
      return fragment;
    }

    fragment.append(buildDownloadsTabs(tab));
    fragment.append(tab === "cloud" ? buildCloudDownloadsPanel() : buildLocalDownloadsPanel());
    return fragment;
  }

  function downloadPayloadForPractice(practice) {
    if (!practice || practice.kind !== "audio" || practice.isDemo) return null;
    const feedUrl = downloadFeedUrlForPractice(practice);
    const episodeId =
      typeof practice.episodeId === "string" ? practice.episodeId.trim() : "";
    const audioUrl = remoteEpisodeAudioUrl(practice.audioUrl);
    if (!feedUrl || !episodeId || !audioUrl) return null;
    const duration = Number(practice.durationSeconds);
    const published = parseDate(practice.publishedAt);
    const transcripts = Array.isArray(practice.transcripts)
      ? practice.transcripts
          .map(normalizeTranscriptCandidate)
          .filter(Boolean)
          .slice(0, HISTORY_TRANSCRIPT_LIMIT)
          .map((item) => ({ url: item.url, type: item.type, language: item.language }))
      : [];
    return {
      feedUrl,
      episodeId,
      title: clipText(ninthOr(practice.title, "未命名节目"), 300),
      source: clipText(
        ninthOr(practice.source, hostOf(feedUrl) || "播客"),
        160,
      ),
      description: clipText(cleanText(practice.description), 600),
      cover: asHttpUrl(practice.cover, { image: true }),
      audioUrl,
      link: asHttpUrl(practice.link),
      durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : null,
      publishedAt: published ? published.toISOString() : null,
      transcripts,
    };
  }

  function downloadButtonState(practice) {
    const ids = downloadIdCandidatesForPractice(practice);
    return {
      row: downloadedRowFor(practice),
      busy: ids.some((id) => state.downloads.busy.has(id)),
      id: ids[0] || "",
    };
  }

  function buildDownloadAudioAction(practice, options = {}) {
    if (!state.downloads.available || !downloadPayloadForPractice(practice)) return null;
    const current = downloadButtonState(practice);
    const button = h(
      "button",
      {
        class: options.className || "text-button",
        type: "button",
        "data-action": "download-audio",
        title: current.row
          ? "音频已保存在本机，可在「已下载」中打开"
          : current.busy
            ? "正在下载音频…"
            : "下载音频，保存在本机以便离线收听",
        disabled: Boolean(current.row) || current.busy,
      },
      icon(current.row ? "check" : "download"),
      h("span", {
        "data-download-label": true,
        text: current.row ? "已下载" : current.busy ? "下载中…" : "下载音频",
      }),
    );
    if (options.active) button.dataset.downloadActive = "true";
    if (options.feedId) button.dataset.downloadFeedId = options.feedId;
    if (options.episodeId) button.dataset.downloadEpisodeId = options.episodeId;
    if (current.id) button.dataset.downloadId = current.id;
    button.classList.toggle("is-downloaded", Boolean(current.row));
    return button;
  }

  function practiceForDownloadTrigger(trigger) {
    if (!trigger) return null;
    if (trigger.dataset.downloadActive === "true") return state.active;
    const feedId = trigger.dataset.downloadFeedId || "";
    const episodeId = trigger.dataset.downloadEpisodeId || "";
    if (!feedId || !episodeId) return null;
    const subscription = state.subscriptions.find((item) => item.id === feedId);
    const record = state.feeds.get(feedId);
    if (!subscription || !record || record.status !== "ready") return null;
    const episode = record.data.episodes.find(
      (item) => String(item.id) === episodeId,
    );
    return episode ? practiceFromEpisode(subscription, record.data, episode) : null;
  }

  function refreshDownloadButtons() {
    for (const button of $all('[data-action="download-audio"]')) {
      const practice = practiceForDownloadTrigger(button);
      if (!practice) continue;
      const current = downloadButtonState(practice);
      const label = $("[data-download-label]", button);
      if (label) {
        label.textContent = current.row
          ? "已下载"
          : current.busy
            ? "下载中…"
            : "下载音频";
      }
      button.disabled = Boolean(current.row) || current.busy;
      button.classList.toggle("is-downloaded", Boolean(current.row));
      button.title = current.row
        ? "音频已保存在本机，可在「已下载」中打开"
        : current.busy
          ? "正在下载音频…"
          : "下载音频，保存在本机以便离线收听";
      const use = $("use", button);
      if (use) use.setAttribute("href", current.row ? "#i-check" : "#i-download");
      if (current.id) button.dataset.downloadId = current.id;
    }
  }

  async function startDownloadAudio(practice) {
    const api = downloadsApi();
    const payload = downloadPayloadForPractice(practice);
    if (!api || !payload) {
      showToast("这条节目缺少可下载的音频信息。", { tone: "error" });
      return;
    }
    const canonicalId =
      payload.feedUrl && payload.episodeId
        ? JSON.stringify(["rss", payload.feedUrl, payload.episodeId])
        : "";
    const busyIds = new Set(
      [...downloadIdCandidatesForPractice(practice), canonicalId].filter(Boolean),
    );
    if ([...busyIds].some((id) => state.downloads.busy.has(id))) return;
    for (const id of busyIds) state.downloads.busy.add(id);
    state.downloads.version += 1;
    refreshDownloadButtons();
    showToast("正在下载音频…", { duration: 2400 });

    try {
      const result = await api.downloadPodcast(payload);
      const merged = {
        ...payload,
        ...(result && typeof result === "object" && !Array.isArray(result) ? result : {}),
      };
      // The bridge's local capability belongs in localAudioUrl, never in the
      // original audioUrl field, which stays the public RSS URL.
      merged.audioUrl = payload.audioUrl;
      if (!merged.id) merged.id = canonicalId || [...busyIds][0] || "";
      state.downloads.version += 1;
      let row = addDownloadedPodcast(merged);
      if (!row) {
        await reloadDownloadsFromBackend();
        row =
          [...busyIds].map((id) => state.downloads.byId.get(id)).find(Boolean) || null;
      }
      if (!row) throw new Error("下载完成，但没有返回可播放的本地音频。");
      const cloudRow = cloudPodcastForLocal(row);
      if (cloudRow) cloudRow.localAvailable = true;
      showToast("音频已下载，可在「已下载」中收听。");
    } catch (error) {
      const message = desktopErrorText(error, "音频没有下载完成，请稍后再试。");
      showToast(message, { tone: "error", duration: 6000 });
      console.warn("écoute: podcast download failed", error);
    } finally {
      for (const id of busyIds) state.downloads.busy.delete(id);
      refreshDownloadButtons();
      if (state.view === "downloads") renderView({ preserveScroll: true });
    }
  }

  function switchDownloadsTab(value) {
    const tab = value === "cloud" ? "cloud" : "local";
    if (state.downloads.tab === tab) return;
    state.downloads.tab = tab;
    if (tab === "cloud") {
      const cloud = state.downloads.cloud;
      if (
        cloud.available &&
        !cloud.loading &&
        (!cloud.loaded || cloud.stale || cloud.error)
      ) {
        void loadCloudPodcasts({
          quiet: true,
          force: cloud.stale || Boolean(cloud.error),
        });
      }
    } else if (state.downloads.available) {
      // A cloud download can add a local row while this tab is hidden.
      void reloadDownloadsFromBackend();
    }
    renderView({
      preserveScroll: true,
      focusSelector: `[data-action="downloads-tab"][data-tab="${tab}"]`,
    });
  }

  function detachPlaybackForDownload(row) {
    if (!row || !state.active || state.active.kind !== "audio") return false;
    const rowIds = new Set([row.id, row.canonicalId].filter(Boolean));
    const activeIds = downloadIdCandidatesForPractice(state.active);
    const rowLocal = localAudioSourceUrl(row.localAudioUrl);
    const activeLocal = localAudioSourceUrl(state.active.localAudioUrl);
    if (
      !activeIds.some((id) => rowIds.has(id)) &&
      !(rowLocal && activeLocal && rowLocal === activeLocal)
    ) {
      return false;
    }

    // Release the file before the native delete call: Windows refuses to remove
    // a file that the audio element still holds open.
    flushPlaybackProgress();
    pauseAudio();
    clearSystemMedia();
    resumePlaybackAfterAudioSwap = "";
    pendingListeningResume = null;
    if (audio) {
      audio.removeAttribute("src");
      try {
        audio.load();
      } catch {
        /* noop */
      }
    }
    audioState.status = "";
    audioState.statusKind = "";
    const statusNode = $(".js-player-status");
    if (statusNode) {
      statusNode.textContent = "";
      statusNode.classList.remove("is-error", "is-slow");
    }
    state.active.localAudioUrl = "";
    delete state.active.downloadId;

    // In-flight paired-audio and saved-transcript lookups can resolve after the
    // file is gone; invalidate them and keep the subtitle text only.
    const desktopId = desktopIdForPractice(state.active);
    if (desktopId) {
      state.desktop.audioLookups.delete(desktopId);
      state.desktop.lookups.delete(desktopId);
      state.desktop.lookupTokens.set(
        desktopId,
        (state.desktop.lookupTokens.get(desktopId) || 0) + 1,
      );
      const saved = state.desktop.saved.get(desktopId);
      if (saved && saved.audioUrl) {
        state.desktop.saved.set(desktopId, { ...saved, audioUrl: "" });
      }
    }
    const record = state.transcriptRecords.get(state.active.key);
    if (record) {
      const sameEpisode = Boolean(desktopId && record.desktopId === desktopId);
      const sameFile =
        Boolean(rowLocal) && localAudioSourceUrl(record.audioUrl) === rowLocal;
      if (sameEpisode || sameFile) {
        record.audioUrl = null;
        record.audioPaired = false;
      }
    }
    return true;
  }

  async function removeDownloadedPodcast(rowId) {
    const downloads = state.downloads;
    const row =
      downloads.byId.get(rowId) ||
      downloads.items.find((item) => item.id === rowId);
    if (
      !row ||
      isDownloadBusy(downloads.deleting, row) ||
      isDownloadBusy(downloads.uploading, row)
    ) {
      return;
    }
    const api = downloadsApi();
    if (!api || typeof api.deleteDownloadedPodcast !== "function") {
      showToast("当前客户端不能删除本机音频。", { tone: "error" });
      return;
    }
    const title = row.title || "这条节目";
    const confirmed = await askConfirm({
      title: "删除本机音频？",
      message: `「${title}」的本机音频会删除，之后可以重新下载。已保存字幕、收听历史和云端同步音频都会保留。`,
      confirmLabel: "删除本机音频",
    });
    if (!confirmed) return;

    const current =
      downloads.byId.get(row.id) ||
      downloads.items.find((item) => item.id === row.id);
    if (!current) {
      showToast("这条节目已经不在本机列表里。");
      return;
    }
    if (
      isDownloadBusy(downloads.deleting, current) ||
      isDownloadBusy(downloads.uploading, current)
    ) {
      return;
    }

    const busyIds = [current.id, current.canonicalId].filter(Boolean);
    for (const id of busyIds) downloads.deleting.add(id);
    downloads.version += 1;
    state.downloads.cloud.version += 1;
    state.downloads.cloud.stale = true;
    // Detaching before the native call also keeps the active player from
    // immediately falling back to the network source.
    detachPlaybackForDownload(current);
    if (state.view === "downloads") renderView({ preserveScroll: true });

    try {
      const removed = await api.deleteDownloadedPodcast(current.id);
      if (!removed) {
        showToast("没有删除本机音频，可能已经不存在；列表已刷新。", {
          tone: "error",
          duration: 6000,
        });
        await reloadDownloadsFromBackend();
        return;
      }
      const cloudRow = cloudPodcastForLocal(current);
      if (cloudRow) cloudRow.localAvailable = false;
      downloads.version += 1;
      removeDownloadedPodcastFromState(current);
      refreshDownloadButtons();
      showToast("本机音频已删除，已保存字幕和收听历史都还保留。");
    } catch (error) {
      showToast(desktopErrorText(error, "本机音频没有删除成功，请稍后再试。"), {
        tone: "error",
        duration: 6000,
      });
      console.warn("écoute: delete downloaded podcast failed", error);
    } finally {
      for (const id of busyIds) downloads.deleting.delete(id);
      if (state.view === "downloads") renderView({ preserveScroll: true });
    }
  }

  async function reloadCloudAfterUpload() {
    const cloud = state.downloads.cloud;
    cloud.version += 1;
    cloud.stale = true;
    // A listing that started before the upload must finish first; otherwise
    // the forced read would only reuse that older request.
    if (cloud.loading && cloud.request) await cloud.request;
    await loadCloudPodcasts({ force: true, quiet: true });
  }

  async function uploadDownloadedPodcastToCloud(rowId) {
    const downloads = state.downloads;
    const row =
      downloads.byId.get(rowId) ||
      downloads.items.find((item) => item.id === rowId);
    if (
      !row ||
      isDownloadBusy(downloads.uploading, row) ||
      isDownloadBusy(downloads.deleting, row)
    ) {
      return;
    }
    const api = downloadsApi();
    if (!api || typeof api.uploadDownloadedPodcast !== "function") {
      showToast("当前客户端不能同步音频到云端。", { tone: "error" });
      return;
    }

    const busyIds = [row.id, row.canonicalId].filter(Boolean);
    for (const id of busyIds) downloads.uploading.add(id);
    // Invalidate any cloud listing that began before this upload. The row is
    // local, but its manual upload can add a cloud entry or restore a deleted
    // one, so the inventory is refreshed once the upload finishes.
    state.downloads.cloud.version += 1;
    state.downloads.cloud.stale = true;
    if (state.view === "downloads") renderView({ preserveScroll: true });
    showToast("正在同步到云端…", { duration: 2400 });

    try {
      const result = await api.uploadDownloadedPodcast(row.id);
      const label = audioProfileLabel(result && result.audioProfile);
      // The audio is still on this device; mark the cloud copy before the
      // refreshed inventory replaces the list.
      const cloudRow = cloudPodcastForLocal(row);
      if (cloudRow) cloudRow.localAvailable = true;
      await reloadCloudAfterUpload();
      if (result && result.uploaded === false) {
        showToast("云端已有这集音频，无需重复上传。");
      } else {
        showToast(
          label
            ? `已同步到云端（${label}）。`
            : "已同步到云端，可在「云端音频」中查看。",
        );
      }
    } catch (error) {
      showToast(desktopErrorText(error, "音频没有同步到云端，请稍后再试。"), {
        tone: "error",
        duration: 6000,
      });
      console.warn("écoute: upload downloaded podcast failed", error);
    } finally {
      for (const id of busyIds) downloads.uploading.delete(id);
      if (state.view === "downloads") renderView({ preserveScroll: true });
    }
  }

  async function removeCloudPodcast(cloudId) {
    const cloud = state.downloads.cloud;
    const row = cloud.byId.get(cloudId) || cloud.items.find((item) => item.id === cloudId);
    if (!row || cloud.deleting.has(row.id) || cloud.busy.has(row.id)) return;
    const api = cloudDownloadsApi();
    if (!api || typeof api.deleteCloudPodcast !== "function") {
      showToast("当前客户端不能删除云端音频。", { tone: "error" });
      return;
    }
    const title = row.title || "这条节目";
    const confirmed = await askConfirm({
      title: "删除云端音频？",
      message: `「${title}」的同步音频会从 WebDAV 删除；本机下载、已保存字幕和收听历史都会保留。删除后不会自动重新上传，需要时可在「本机」点「同步到云端」恢复。`,
      confirmLabel: "删除云端音频",
    });
    if (!confirmed) return;

    const current =
      cloud.byId.get(row.id) || cloud.items.find((item) => item.id === row.id);
    if (!current) {
      showToast("这条云端音频已经不在列表里。");
      return;
    }
    if (cloud.deleting.has(current.id) || cloud.busy.has(current.id)) return;

    cloud.deleting.add(current.id);
    cloud.version += 1;
    cloud.stale = true;
    if (state.view === "downloads") renderView({ preserveScroll: true });

    try {
      const removed = await api.deleteCloudPodcast(current.id);
      if (!removed) {
        showToast("没有删除云端音频，可能已经不存在；正在重新读取列表。", {
          tone: "error",
          duration: 6000,
        });
        await loadCloudPodcasts({ force: true, quiet: true });
        return;
      }
      cloud.version += 1;
      removeCloudPodcastFromState(current);
      showToast("云端音频已删除，字幕和收听历史仍保留，也不会自动重新上传。");
    } catch (error) {
      showToast(desktopErrorText(error, "云端音频没有删除成功，请稍后再试。"), {
        tone: "error",
        duration: 6000,
      });
      console.warn("écoute: delete cloud podcast failed", error);
    } finally {
      cloud.deleting.delete(current.id);
      if (state.view === "downloads") renderView({ preserveScroll: true });
    }
  }

  async function downloadCloudPodcastToLocal(cloudId) {
    const cloud = state.downloads.cloud;
    const row = cloud.byId.get(cloudId) || cloud.items.find((item) => item.id === cloudId);
    if (!row || cloud.busy.has(row.id) || cloud.deleting.has(row.id)) return;
    if (!row.availableToDownload) {
      showToast("同步对应字幕后可下载。", { tone: "error" });
      return;
    }
    const api = cloudDownloadsApi();
    if (!api || typeof api.downloadCloudPodcast !== "function") {
      showToast("当前客户端不能下载云端音频。", { tone: "error" });
      return;
    }

    cloud.busy.add(row.id);
    if (state.view === "downloads") renderView({ preserveScroll: true });
    try {
      const downloaded = await api.downloadCloudPodcast(row.id);
      if (!downloaded) {
        showToast("云端音频没有下载完成，可能已在云端删除。", {
          tone: "error",
          duration: 6000,
        });
        return;
      }
      const current = cloud.byId.get(row.id);
      if (current) current.localAvailable = true;
      await reloadDownloadsFromBackend();
      showToast("云端音频已下载到本机，可在「本机」中打开。");
    } catch (error) {
      showToast(desktopErrorText(error, "云端音频没有下载完成，请稍后再试。"), {
        tone: "error",
        duration: 6000,
      });
      console.warn("écoute: download cloud podcast failed", error);
    } finally {
      cloud.busy.delete(row.id);
      if (state.view === "downloads") renderView({ preserveScroll: true });
    }
  }

  function initDownloads() {
    state.downloads.available = Boolean(downloadsApi());
    state.downloads.cloud.available = Boolean(cloudDownloadsApi());
    for (const link of $all("[data-downloads-nav]")) {
      link.hidden = !state.downloads.available;
    }
    const mobileNav = $(".mobile-nav");
    if (mobileNav) mobileNav.classList.toggle("has-downloads", state.downloads.available);
    // Reaching the downloads view always performs a fresh local read there, so
    // the startup read (often before paired audio exists) is not reused.
    if (state.downloads.available && state.view !== "downloads") {
      void loadDownloads({ quiet: true });
    }
  }

  async function ensurePracticeLocalAudio(practice) {
    if (!practice || practice.kind !== "audio" || !state.downloads.available) return;
    const token = (state.downloads.activationToken += 1);
    if (!state.downloads.loaded && !state.downloads.loading) {
      await loadDownloads({ quiet: true });
    } else if (state.downloads.request) {
      await state.downloads.request;
    } else {
      await Promise.resolve();
    }
    if (token !== state.downloads.activationToken) return;
    if (!state.active || state.active.key !== practice.key) return;
    const row = downloadedRowFor(practice);
    if (!row) return;
    const record = state.transcriptRecords.get(practice.key);
    if (
      record &&
      record.status === "ready" &&
      record.source === "desktop" &&
      !state.captions[practice.key] &&
      transcriptAudioSourceUrl(record.audioUrl)
    ) {
      return;
    }
    if (!practice.localAudioUrl) practice.localAudioUrl = row.localAudioUrl;
    syncAudioForActivePractice();
  }


  function buildFeedArt(url, name) {
    const wrap = h("div", { class: "feed-art-wrap" });
    wrap.appendChild(
      h("span", {
        class: "feed-art-fallback",
        "aria-hidden": "true",
        text: initialOf(name),
      }),
    );
    if (url) {
      const img = h("img", {
        class: "feed-art",
        src: url,
        alt: "",
        loading: "lazy",
        decoding: "async",
      });
      img.addEventListener("error", () => img.remove());
      wrap.appendChild(img);
    }
    return wrap;
  }

  function buildFeedRow(subscription, index) {
    const record = feedRecordFor(subscription.id);
    const name = displayNameOfSubscription(subscription);
    const row = h("article", {
      class: `feed-row${record.status === "error" ? " is-error" : ""}`,
      dataset: { subId: subscription.id },
    });
    row.appendChild(
      h("span", {
        class: "feed-index",
        "aria-hidden": "true",
        text: String(index + 1).padStart(2, "0"),
      }),
    );

    if (record.status === "loading" || record.status === "idle") {
      row.appendChild(
        h(
          "div",
          { class: "feed-open", "aria-busy": "true" },
          h("div", { class: "feed-art-wrap is-skeleton", "aria-hidden": "true" }),
          h(
            "div",
            { class: "feed-info" },
            h("h3", { class: "feed-name", text: name }),
            h(
              "div",
              { class: "skeleton-text", "aria-hidden": "true" },
              h("span", { class: "skeleton-line", style: "width: 88%" }),
              h("span", { class: "skeleton-line skeleton-line--short", style: "width: 66%" }),
            ),
            h(
              "div",
              { class: "feed-meta" },
              h("span", { class: "feed-meta__url", text: hostOf(subscription.url) }),
            ),
            h(
              "p",
              { class: "feed-slow", role: "status" },
              h("span", { class: "spinner spinner--small", "aria-hidden": "true" }),
              h("span", {
                "data-feed-loading-note": subscription.id,
                text: record.slow ? "网络较慢，仍在读取…" : "正在读取订阅…",
              }),
            ),
          ),
        ),
      );
    } else if (record.status === "error") {
      row.appendChild(
        h(
          "div",
          { class: "feed-open", role: "group" },
          buildFeedArt(null, name),
          h(
            "div",
            { class: "feed-info" },
            h("h3", { class: "feed-name", text: name }),
            h(
              "div",
              { class: "feed-error", role: "alert" },
              h("span", {
                class: "feed-error__message",
                text: record.error || "订阅读取失败。",
              }),
            ),
            h(
              "div",
              { class: "feed-meta" },
              h("span", {
                class: "feed-meta__url",
                title: subscription.url,
                text: hostOf(subscription.url),
              }),
            ),
          ),
        ),
      );
    } else {
      const feed = record.data;
      const displayName = displayNameOfFeed(subscription, feed);
      const latest = feed.episodes.reduce((current, episode) => {
        const date = parseDate(episode.publishedAt);
        return date && (!current || date > current) ? date : current;
      }, null);
      row.appendChild(
        h(
          "button",
          {
            class: "feed-open",
            type: "button",
            "data-action": "open-feed",
            "data-id": subscription.id,
            "aria-label": `查看 ${displayName} 的节目`,
          },
          buildFeedArt(feed.image, displayName),
          h(
            "div",
            { class: "feed-info" },
            h("h3", { class: "feed-name", text: displayName }),
            feed.description
              ? h("p", { class: "feed-desc", text: feed.description })
              : h("p", { class: "feed-desc muted", text: "暂无简介。" }),
            h(
              "div",
              { class: "feed-meta" },
              h("span", { text: `${feed.episodes.length} 条节目` }),
              latest ? h("span", { text: `更新至 ${formatShortDate(latest)}` }) : null,
              h("span", {
                class: "feed-meta__url",
                title: subscription.url,
                text: hostOf(subscription.url),
              }),
            ),
          ),
        ),
      );
    }

    const actions = h("div", { class: "feed-actions" });
    if (record.status === "error") {
      actions.appendChild(
        h(
          "button",
          {
            class: "button button--small",
            type: "button",
            "data-action": "retry-feed",
            "data-id": subscription.id,
          },
          icon("refresh"),
          "重试",
        ),
      );
    }
    actions.append(
      h(
        "button",
        {
          class: "icon-button",
          type: "button",
          "data-action": "edit-subscription",
          "data-id": subscription.id,
          "aria-label": `编辑订阅 ${name}`,
          title: "编辑订阅",
        },
        icon("edit"),
      ),
      h(
        "button",
        {
          class: "icon-button",
          type: "button",
          "data-action": "remove-subscription",
          "data-id": subscription.id,
          "aria-label": `移除订阅 ${name}`,
          title: "移除订阅",
        },
        icon("trash"),
      ),
    );
    row.appendChild(actions);
    return row;
  }

  function buildEmptySubscriptions() {
    return h(
      "div",
      { class: "empty-state" },
      h("span", { class: "empty-state__icon" }, icon("rss")),
      h("h3", { text: "还没有订阅" }),
      h("p", {
        text: "添加一个公开的 RSS 播客地址，就能在这里读到节目；粘贴 YouTube 链接也可以做视频精听。",
      }),
      h(
        "div",
        { class: "empty-state__actions" },
        h(
          "button",
          {
            class: "button button--primary",
            type: "button",
            "data-action": "open-add-subscription",
          },
          icon("plus"),
          "添加订阅",
        ),
        h(
          "button",
          {
            class: "button button--ghost",
            type: "button",
            "data-action": "add-video",
          },
          icon("video"),
          "添加视频",
        ),
      ),
    );
  }

  function buildVideoCard(video, index) {
    const practice = practiceFromVideo(video);
    const caption = state.captions[practice.key];
    const isActive = state.active.key === practice.key;
    const card = h("article", { class: `video-card${isActive ? " is-active" : ""}` });
    const thumb = h("div", { class: "video-thumb" });
    const img = h("img", {
      src: `https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`,
      alt: "",
      loading: "lazy",
      decoding: "async",
    });
    img.addEventListener("error", () => img.remove());
    thumb.append(
      h("span", {
        class: "video-thumb__fallback",
        "aria-hidden": "true",
        text: "YT",
      }),
      img,
      h("span", { class: "video-thumb__badge" }, icon("video"), "YouTube"),
      h("span", { class: "video-thumb__play", "aria-hidden": "true" }, icon("play")),
    );
    card.appendChild(thumb);
    card.appendChild(
      h(
        "div",
        { class: "video-card__body" },
        h("h3", { class: "video-title", text: video.title || "YouTube 视频" }),
        h(
          "div",
          { class: "video-meta" },
          h("span", { text: "官方播放器" }),
          h("span", {
            class: `pill${caption ? " pill--success" : ""}`,
            text: caption ? "已导入字幕" : "未导入字幕",
          }),
          isActive ? h("span", { class: "pill pill--accent", text: "正在练习" }) : null,
        ),
        h(
          "div",
          { class: "video-actions" },
          h(
            "button",
            {
              class: "button button--small",
              type: "button",
              "data-action": "use-video",
              "data-index": String(index),
            },
            icon("headphones"),
            "精听",
          ),
          h(
            "button",
            {
              class: "text-button",
              type: "button",
              "data-action": "open-video-captions",
              "data-index": String(index),
            },
            caption ? "更换字幕" : "导入字幕",
          ),
          h(
            "div",
            { class: "video-actions__icons" },
            h(
              "a",
              {
                class: "icon-button",
                href: practice.link,
                target: "_blank",
                rel: "noopener noreferrer",
                "aria-label": "在 YouTube 打开这个视频",
                title: "在 YouTube 打开",
              },
              icon("external"),
            ),
            h(
              "button",
              {
                class: "icon-button",
                type: "button",
                "data-action": "remove-video",
                "data-index": String(index),
                "aria-label": `移除视频 ${video.title || "YouTube 视频"}`,
                title: "移除视频",
              },
              icon("trash"),
            ),
          ),
        ),
      ),
    );
    return card;
  }

  function buildVideoSection() {
    return h(
      "section",
      { class: "library-section", "aria-labelledby": "video-library-title" },
      h(
        "div",
        { class: "section-head" },
        h(
          "div",
          { class: "section-head__main" },
          h("h2", { id: "video-library-title", text: "视频精听" }),
          h("span", {
            class: "section-head__count",
            text: `${state.videos.length} 个`,
          }),
        ),
        h(
          "div",
          { class: "section-head__actions" },
          h(
            "button",
            {
              class: "button button--ghost button--small",
              type: "button",
              "data-action": "add-video",
            },
            icon("plus"),
            "添加视频",
          ),
        ),
      ),
      h("p", {
        class: "section-intro",
        text: "粘贴 YouTube 链接，使用官方嵌入播放器。字幕不会从 YouTube 自动抓取；导入你自己的 .vtt、.srt 字幕后，就能逐句回放。",
      }),
      state.videos.length
        ? h(
            "div",
            { class: "video-grid" },
            state.videos.map((video, index) => buildVideoCard(video, index)),
          )
        : h(
            "div",
            { class: "empty-state empty-state--compact" },
            h("span", { class: "empty-state__icon" }, icon("video")),
            h("h3", { text: "还没有添加视频" }),
            h("p", { text: "粘贴一个 YouTube 链接，开始视频精听。" }),
            h(
              "div",
              { class: "empty-state__actions" },
              h(
                "button",
                {
                  class: "button button--small",
                  type: "button",
                  "data-action": "add-video",
                },
                icon("plus"),
                "添加视频",
              ),
            ),
          ),
    );
  }

  function buildEpisodeRow(subscription, episode, index) {
    const record = state.feeds.get(subscription.id);
    const practice = practiceFromEpisode(subscription, record.data, episode);
    const isActive = state.active.key === practice.key;
    const actions = h("div", { class: "episode-actions" });
    if (episode.audioUrl) {
      actions.appendChild(
        h(
          "button",
          {
            class: `button button--small${isActive ? "" : " button--primary"}`,
            type: "button",
            "data-action": "use-episode",
            "data-index": String(index),
            disabled: isActive,
          },
          isActive ? icon("check") : icon("play"),
          isActive ? "正在练习" : "精听",
        ),
      );
    } else {
      actions.appendChild(
        h(
          "button",
          {
            class: "button button--small",
            type: "button",
            disabled: true,
            title: "这条节目没有提供音频",
          },
          "无音频",
        ),
      );
    }
    if (episode.link) {
      actions.appendChild(
        h(
          "a",
          {
            class: "text-button",
            href: episode.link,
            target: "_blank",
            rel: "noopener noreferrer",
          },
          "原始页面",
          icon("external"),
        ),
      );
    }
    const downloadAction = buildDownloadAudioAction(practice, {
      className: "button button--small",
      feedId: subscription.id,
      episodeId: episode.id,
    });
    if (downloadAction) actions.appendChild(downloadAction);
    const meta = h("div", { class: "episode-meta" });
    const published = parseDate(episode.publishedAt);
    if (published) meta.appendChild(h("span", { text: formatShortDate(published) }));
    if (episode.durationSeconds) {
      meta.appendChild(h("span", { text: formatDuration(episode.durationSeconds) }));
    }
    if (episode.transcripts.length) {
      meta.appendChild(
        h("span", { class: "pill pill--success" }, icon("captions"), "节目提供字幕"),
      );
    }
    return h(
      "article",
      { class: `episode-row${isActive ? " is-active" : ""}` },
      h("span", {
        class: "episode-number",
        "aria-hidden": "true",
        text: String(index + 1).padStart(2, "0"),
      }),
      h(
        "div",
        { class: "episode-body" },
        h("h3", { class: "episode-title", lang: "fr", text: episode.title }),
        meta.childNodes.length ? meta : null,
        episode.description
          ? h("p", { class: "episode-desc", text: episode.description })
          : null,
      ),
      actions,
    );
  }

  function buildFeedDetail(subscription, record) {
    const wrapper = h("div", { class: "feed-detail" });
    wrapper.appendChild(
      h(
        "button",
        { class: "back-link", type: "button", "data-action": "back-feeds" },
        icon("arrow-left"),
        "全部订阅",
      ),
    );

    if (record.status === "error") {
      wrapper.appendChild(
        h(
          "div",
          { class: "detail-head" },
          buildFeedArt(null, displayNameOfSubscription(subscription)),
          h(
            "div",
            {},
            h("h2", { class: "detail-title", text: displayNameOfSubscription(subscription) }),
            h("div", {
              class: "feed-error",
              role: "alert",
              text: record.error || "这个订阅暂时无法读取。",
            }),
            h(
              "div",
              { class: "feed-meta" },
              h("span", {
                class: "feed-meta__url",
                title: subscription.url,
                text: subscription.url,
              }),
            ),
            h(
              "div",
              { class: "detail-actions" },
              h(
                "button",
                {
                  class: "button button--small",
                  type: "button",
                  "data-action": "retry-feed",
                  "data-id": subscription.id,
                },
                icon("refresh"),
                "重试",
              ),
              h(
                "button",
                {
                  class: "icon-button",
                  type: "button",
                  "data-action": "edit-subscription",
                  "data-id": subscription.id,
                  "aria-label": "编辑订阅",
                  title: "编辑订阅",
                },
                icon("edit"),
              ),
              h(
                "button",
                {
                  class: "icon-button",
                  type: "button",
                  "data-action": "remove-subscription",
                  "data-id": subscription.id,
                  "aria-label": "移除订阅",
                  title: "移除订阅",
                },
                icon("trash"),
              ),
            ),
          ),
        ),
      );
      return wrapper;
    }

    if (record.status === "loading" || record.status === "idle") {
      wrapper.appendChild(
        h(
          "div",
          { class: "detail-head", "aria-busy": "true" },
          h("div", { class: "detail-art-wrap is-skeleton", "aria-hidden": "true" }),
          h(
            "div",
            {},
            h("h2", {
              class: "detail-title",
              text: displayNameOfSubscription(subscription),
            }),
            h(
              "div",
              { class: "skeleton-text", "aria-hidden": "true" },
              h("span", { class: "skeleton-line", style: "width: 75%" }),
              h("span", { class: "skeleton-line skeleton-line--short", style: "width: 50%" }),
              h("span", { class: "skeleton-line", style: "width: 86%" }),
            ),
            h(
              "p",
              { class: "feed-slow", role: "status" },
              h("span", { class: "spinner spinner--small", "aria-hidden": "true" }),
              h("span", {
                "data-feed-loading-note": subscription.id,
                text: record.slow ? "网络较慢，仍在读取节目…" : "正在读取节目…",
              }),
            ),
          ),
        ),
      );
      return wrapper;
    }

    const feed = record.data;
    const episodes = sortedEpisodesFor(subscription.id);
    const latest = episodes.reduce((current, episode) => {
      const date = parseDate(episode.publishedAt);
      return date && (!current || date > current) ? date : current;
    }, null);
    wrapper.appendChild(
      h(
        "div",
        { class: "detail-head" },
        buildFeedArt(feed.image, feed.title),
        h(
          "div",
          {},
          h("h2", { class: "detail-title", text: feed.title }),
          h(
            "div",
            { class: "detail-meta" },
            h("span", { text: `${episodes.length} 条节目` }),
            latest ? h("span", { text: `更新至 ${formatShortDate(latest)}` }) : null,
            h("span", {
              class: "feed-meta__url",
              title: subscription.url,
              text: hostOf(subscription.url),
            }),
          ),
          feed.description
            ? h("p", { class: "detail-desc", text: feed.description })
            : null,
          h(
            "div",
            { class: "detail-actions" },
            h(
              "button",
              {
                class: "button button--small",
                type: "button",
                "data-action": "refresh-feed",
                "data-id": subscription.id,
              },
              icon("refresh"),
              "刷新",
            ),
            h(
              "button",
              {
                class: "icon-button",
                type: "button",
                "data-action": "edit-subscription",
                "data-id": subscription.id,
                "aria-label": "编辑订阅",
                title: "编辑订阅",
              },
              icon("edit"),
            ),
            h(
              "button",
              {
                class: "icon-button",
                type: "button",
                "data-action": "remove-subscription",
                "data-id": subscription.id,
                "aria-label": "移除订阅",
                title: "移除订阅",
              },
              icon("trash"),
            ),
          ),
        ),
      ),
    );

    wrapper.appendChild(
      h(
        "section",
        { class: "episode-section", "aria-labelledby": "episode-list-title" },
        h(
          "div",
          { class: "section-head" },
          h(
            "div",
            { class: "section-head__main" },
            h("h2", { id: "episode-list-title", tabindex: "-1", text: "节目" }),
            h("span", { class: "section-head__count", text: `${episodes.length} 条` }),
          ),
        ),
        episodes.length
          ? (() => {
              const limit = state.episodeLimits.get(subscription.id) || EPISODE_BATCH;
              const visible = episodes.slice(0, limit);
              const list = h(
                "div",
                { class: "episode-list" },
                visible.map((episode, index) => buildEpisodeRow(subscription, episode, index)),
              );
              if (episodes.length > visible.length) {
                list.appendChild(
                  h(
                    "button",
                    {
                      class: "show-more",
                      type: "button",
                      "data-action": "show-more-episodes",
                    },
                    `显示更多节目（剩余 ${episodes.length - visible.length} 条）`,
                  ),
                );
              }
              return list;
            })()
          : h(
              "div",
              { class: "empty-state empty-state--compact" },
              h("span", { class: "empty-state__icon" }, icon("headphones")),
              h("h3", { text: "这个订阅暂时没有节目" }),
              h("p", { text: "RSS 地址已经读取成功，但列表里还没有可播放的单集。" }),
            ),
      ),
    );
    return wrapper;
  }

  function buildSubscriptionsView() {
    if (state.activeFeedId) {
      const subscription = state.subscriptions.find((item) => item.id === state.activeFeedId);
      if (!subscription) {
        state.activeFeedId = null;
      } else {
        const record = feedRecordFor(subscription.id);
        return h(
          "div",
          {},
          buildPageHead({
            eyebrow: "节目库 · RSS 与视频",
            title: "订阅节目",
            subtitle:
              "添加任意公开的 RSS 播客，或粘贴 YouTube 视频。节目和视频都可以在这里开始精听。",
            side: h(
              "button",
              {
                class: "button button--primary js-add-subscription",
                type: "button",
                "data-action": "open-add-subscription",
              },
              icon("plus"),
              "添加订阅",
            ),
          }),
          buildFeedDetail(subscription, record),
        );
      }
    }

    const feedSection = h(
      "section",
      { class: "library-section", "aria-labelledby": "feed-library-title" },
      h(
        "div",
        { class: "section-head" },
        h(
          "div",
          { class: "section-head__main" },
          h("h2", { id: "feed-library-title", text: "我的订阅" }),
          h("span", {
            class: "section-head__count",
            text: `${state.subscriptions.length} 个 RSS`,
          }),
        ),
      ),
      h("p", {
        class: "section-intro",
        text: "默认订阅也可以编辑或移除。点开一个节目，查看最新单集并开始精听。",
      }),
      state.subscriptions.length
        ? h(
            "div",
            { class: "feed-list" },
            state.subscriptions.map((subscription, index) =>
              buildFeedRow(subscription, index),
            ),
          )
        : buildEmptySubscriptions(),
    );

    return h(
      "div",
      {},
      buildPageHead({
        eyebrow: "节目库 · RSS 与视频",
        title: "订阅节目",
        subtitle:
          "添加任意公开的 RSS 播客，或粘贴 YouTube 视频。节目和视频都可以在这里开始精听。",
        side: h(
          "button",
          {
            class: "button button--primary js-add-subscription",
            type: "button",
            "data-action": "open-add-subscription",
          },
          icon("plus"),
          "添加订阅",
        ),
      }),
      feedSection,
      buildVideoSection(),
      h(
        "p",
        { class: "library-foot" },
        icon("rss"),
        h("span", {
          text: state.desktop.available
            ? "订阅和确认保存的字幕会同步到 WebDAV；视频与导入的字幕只保存在本机。节目和音频由各出版方提供。"
            : "订阅、视频与导入的字幕保存在当前浏览器。节目和音频由各出版方提供。",
        }),
      ),
    );
  }

  /* ------------------------------------------------------------------
     Check-in view
     ------------------------------------------------------------------ */

  function buildCalendar() {
    const cursor = state.calendarCursor;
    const year = cursor.getFullYear();
    const month = cursor.getMonth();
    const today = new Date();
    const todayKey = localDateKey(today);
    const first = new Date(year, month, 1);
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const mondayOffset = (first.getDay() + 6) % 7;
    const totalCells = Math.ceil((mondayOffset + daysInMonth) / 7) * 7;
    const currentMonth = isSameMonth(cursor, today);
    const weekdayLabels = ["一", "二", "三", "四", "五", "六", "日"];
    const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const rows = [];

    for (let index = 0; index < totalCells; index += 7) {
      const cells = [];
      for (let dayOffset = 0; dayOffset < 7; dayOffset += 1) {
        const cellIndex = index + dayOffset;
        const dayNumber = cellIndex - mondayOffset + 1;
        if (dayNumber < 1 || dayNumber > daysInMonth) {
          cells.push(h("td", { "aria-hidden": "true" }));
          continue;
        }
        const date = new Date(year, month, dayNumber);
        const key = localDateKey(date);
        const checked = state.checkins.has(key);
        const isToday = key === todayKey;
        const isFuture = date > todayMidnight;
        cells.push(
          h(
            "td",
            {
              "aria-label": `${month + 1}月${dayNumber}日${checked ? "，已打卡" : ""}${isToday ? "，今天" : ""}`,
            },
            h("span", {
              class: `cal-day${checked ? " is-checked" : ""}${isToday ? " is-today" : ""}${isFuture ? " is-future" : ""}`,
              "aria-hidden": "true",
              text: String(dayNumber),
            }),
            checked ? h("span", { class: "sr-only", text: "已打卡" }) : null,
          ),
        );
      }
      rows.push(h("tr", {}, cells));
    }

    return h(
      "section",
      { class: "calendar-card", "aria-labelledby": "calendar-title" },
      h(
        "div",
        { class: "calendar-head" },
        h("h2", { id: "calendar-title", tabindex: "-1", text: formatMonth(cursor) }),
        h(
          "div",
          { class: "calendar-nav" },
          h(
            "button",
            {
              class: "icon-button js-calendar-prev",
              type: "button",
              "data-action": "calendar-prev",
              "aria-label": "上一个月",
              title: "上一个月",
            },
            icon("chevron-left"),
          ),
          h(
            "button",
            {
              class: "icon-button js-calendar-next",
              type: "button",
              "data-action": "calendar-next",
              "aria-label": "下一个月",
              title: "下一个月",
              disabled: currentMonth,
            },
            icon("chevron-right"),
          ),
        ),
      ),
      h(
        "table",
        { class: "calendar" },
        h("caption", { class: "sr-only", text: `${formatMonth(cursor)}打卡日历` }),
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            weekdayLabels.map((label) => h("th", { scope: "col", text: label })),
          ),
        ),
        h("tbody", {}, rows),
      ),
      h(
        "div",
        { class: "calendar-legend" },
        h("span", {}, h("span", { class: "legend-dot", "aria-hidden": "true" }), "已打卡"),
        h("span", {}, h("span", { class: "legend-ring", "aria-hidden": "true" }), "今天"),
        h(
          "span",
          { class: "muted" },
          `${formatMonth(cursor)}已打卡 ${monthCheckinCount(cursor)} 天`,
        ),
      ),
    );
  }

  function buildRecentCheckins() {
    const recent = Array.from(state.checkins).sort().reverse().slice(0, 7);
    return h(
      "section",
      { class: "recent-card", "aria-labelledby": "recent-title" },
      h("h2", { id: "recent-title", text: "最近打卡" }),
      recent.length
        ? h(
            "ul",
            { class: "recent-list" },
            recent.map((key) => {
              const date = new Date(`${key}T12:00:00`);
              return h(
                "li",
                {},
                h("time", {
                  datetime: key,
                  text: formatShortDate(date),
                }),
                h("span", { text: formatWeekday(date) }),
              );
            }),
          )
        : h("p", {
            class: "recent-empty",
            text: "还没有打卡记录。完成一次练习后，从这里回看。",
          }),
      h("p", {
        class: "recent-note",
        text: state.desktop.available
          ? "只记录日期；开启 WebDAV 后会与其他设备同步。清除本机数据会一并清除记录。"
          : "只记录日期，不会上传。清除当前浏览器的数据会一并清除记录。",
      }),
    );
  }

  function buildCheckinView() {
    const now = new Date();
    const cursor = state.calendarCursor;
    if (
      cursor.getFullYear() > now.getFullYear() ||
      (cursor.getFullYear() === now.getFullYear() && cursor.getMonth() > now.getMonth())
    ) {
      state.calendarCursor = startOfMonth(now);
    }
    const checkedToday = state.checkins.has(localDateKey());
    const streak = calculateCurrentStreak();
    const monthCount = monthCheckinCount(now);
    const totalCount = state.checkins.size;

    return h(
      "div",
      {},
      buildPageHead({
        eyebrow: "本地日历 · 每日记录",
        title: "打卡",
        subtitle: state.desktop.available
          ? "每次完成练习，就在日历上留下一个标记。这里只记录日期，开启 WebDAV 后会与其他设备同步。"
          : "每次完成练习，就在日历上留下一个标记。这里只保存日期，记录留在当前浏览器。",
      }),
      h(
        "section",
        { class: "checkin-overview", "aria-label": "打卡概览" },
        h(
          "div",
          { class: "streak-card" },
          h("p", { class: "streak-card__label", text: "当前连续" }),
          h(
            "div",
            { class: "streak-value" },
            h("strong", {
              "data-streak-count": true,
              text: String(streak),
            }),
            h("span", { text: "天" }),
          ),
          h(
            "div",
            { class: "streak-card__status" },
            h("span", {
              class: `pill${checkedToday ? " pill--success" : ""}`,
              text: checkedToday ? "今天已打卡" : "今天还没有打卡",
            }),
            h("span", {
              text: checkedToday
                ? "练习已经留在日历上。"
                : "哪怕只听一遍，也算今天的练习。",
            }),
          ),
          h(
            "div",
            { class: "streak-card__actions" },
            checkedToday
              ? h(
                  "button",
                  {
                    class: "button button--cream button--small",
                    type: "button",
                    disabled: true,
                  },
                  icon("check"),
                  "今日已打卡",
                )
              : h(
                  "button",
                  {
                    class: "button button--cream button--small",
                    type: "button",
                    "data-action": "checkin-today",
                  },
                  "标记今天已练习",
                ),
            checkedToday
              ? h(
                  "button",
                  {
                    class: "text-button",
                    type: "button",
                    "data-action": "undo-checkin",
                  },
                  "撤销今天的打卡",
                )
              : h("a", { class: "text-button", href: "#/today" }, "去正在练习"),
          ),
        ),
        h(
          "div",
          { class: "checkin-side" },
          h(
            "div",
            {},
            h("p", { class: "checkin-side__label", text: "练习记录" }),
            h(
              "div",
              { class: "stat-row" },
              h(
                "div",
                { class: "stat" },
                h("strong", { text: String(monthCount) }),
                h("span", { text: "本月打卡（天）" }),
              ),
              h(
                "div",
                { class: "stat" },
                h("strong", { text: String(totalCount) }),
                h("span", { text: "累计打卡（天）" }),
              ),
            ),
          ),
          h(
            "p",
            {
              class: "checkin-side__note",
              text: state.desktop.available
                ? "打卡日期会随 WebDAV 同步到其他设备；播放进度仍只留在本机。"
                : "记录只保存在当前浏览器，不会同步到其他设备。",
            },
          ),
        ),
      ),
      h("div", { class: "checkin-grid" }, buildCalendar(), buildRecentCheckins()),
    );
  }

  /* ------------------------------------------------------------------
     Dialogs and forms
     ------------------------------------------------------------------ */

  let captionRequestToken = 0;

  function syncDialogBodyState() {
    const anyOpen = Boolean(document.querySelector("dialog[open]"));
    document.body.classList.toggle("is-dialog-open", anyOpen);
  }

  function openModal(dialog) {
    if (!dialog || dialog.open) return;
    dialog.showModal();
    document.body.classList.add("is-dialog-open");
  }

  function closeModal(dialog) {
    if (!dialog || !dialog.open) return;
    if (
      dialog === dom.desktopPreviewDialog &&
      state.desktop.preview &&
      state.desktop.preview.saving
    ) {
      return;
    }
    if (
      dialog === dom.desktopEditorDialog &&
      state.desktop.editor &&
      (state.desktop.editor.saving || state.desktop.editor.manualBusy)
    ) {
      return;
    }
    dialog.close();
  }

  function focusFormField(field) {
    if (!field) return;
    window.requestAnimationFrame(() => {
      try {
        field.focus({ preventScroll: true });
      } catch {
        field.focus();
      }
    });
  }

  function clearFormError(errorNode, fields = []) {
    if (errorNode) {
      errorNode.hidden = true;
      errorNode.textContent = "";
    }
    for (const field of fields) field.removeAttribute("aria-invalid");
  }

  function showFormError(errorNode, message, field = null) {
    if (!errorNode) return;
    errorNode.textContent = message;
    errorNode.hidden = false;
    if (field) {
      field.setAttribute("aria-invalid", "true");
      focusFormField(field);
    }
  }

  function setButtonBusy(button, busy, busyLabel) {
    if (!button) return;
    if (busy) {
      if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent;
      button.disabled = true;
      button.textContent = busyLabel || "请稍候…";
    } else {
      button.disabled = false;
      if (button.dataset.idleLabel) {
        button.textContent = button.dataset.idleLabel;
        delete button.dataset.idleLabel;
      }
    }
  }

  function setDialogStatus(node, message) {
    if (!node) return;
    if (!message) {
      node.hidden = true;
      node.replaceChildren();
      return;
    }
    node.hidden = false;
    node.replaceChildren(
      h("span", { class: "spinner spinner--small", "aria-hidden": "true" }),
      h("span", { text: message }),
    );
  }

  function openSubscriptionDialog(subscriptionId = null) {
    const subscription = subscriptionId
      ? state.subscriptions.find((item) => item.id === subscriptionId)
      : null;
    if (subscriptionId && !subscription) return;
    state.editingSubscriptionId = subscription ? subscription.id : null;
    dom.subscriptionForm.reset();
    dom.subscriptionName.value = subscription ? subscription.name || "" : "";
    dom.subscriptionUrl.value = subscription ? subscription.url : "";
    clearFormError(dom.subscriptionError, [dom.subscriptionName, dom.subscriptionUrl]);
    dom.subscriptionDialogTitle.textContent = subscription ? "编辑订阅" : "添加订阅";
    dom.subscriptionSubmit.textContent = subscription ? "保存修改" : "添加订阅";
    dom.subscriptionDialogIntro.textContent = subscription
      ? "修改显示名称或 RSS 地址。更换地址后会重新读取节目。"
      : "填入播客的公开订阅地址。你可以随时编辑或移除它。";
    openModal(dom.subscriptionDialog);
    focusFormField(subscription ? dom.subscriptionName : dom.subscriptionUrl);
  }

  function handleSubscriptionSubmit(event) {
    event.preventDefault();
    const editingId = state.editingSubscriptionId;
    const editing = editingId
      ? state.subscriptions.find((subscription) => subscription.id === editingId)
      : null;
    clearFormError(dom.subscriptionError, [dom.subscriptionName, dom.subscriptionUrl]);

    const name = dom.subscriptionName.value.trim().slice(0, 120);
    let url;
    try {
      url = normalizeFeedUrl(dom.subscriptionUrl.value);
    } catch {
      showFormError(
        dom.subscriptionError,
        dom.subscriptionUrl.value.trim()
          ? "请输入完整的 HTTP 或 HTTPS 地址。"
          : "请填写 RSS 地址。",
        dom.subscriptionUrl,
      );
      return;
    }

    const duplicate = state.subscriptions.some(
      (subscription) => subscription.id !== editingId && subscription.url === url,
    );
    if (duplicate) {
      showFormError(dom.subscriptionError, "这个 RSS 地址已经订阅过了。", dom.subscriptionUrl);
      return;
    }

    if (editing) {
      const originalName = editing.name;
      const originalUrl = editing.url;
      const originalAddedAt = editing.addedAt;
      const urlChanged = originalUrl !== url;
      if (canonicalActivityFeedUrl(originalUrl) !== canonicalActivityFeedUrl(url)) {
        editing.addedAt = new Date().toISOString();
      }
      editing.name = name;
      editing.url = url;
      if (!saveSubscriptions()) {
        editing.name = originalName;
        editing.url = originalUrl;
        editing.addedAt = originalAddedAt;
        showFormError(dom.subscriptionError, "浏览器本地存储不可用，订阅没有保存。");
        return;
      }
      if (!captureSubscriptionActivity(originalUrl, editing)) {
        editing.name = originalName;
        editing.url = originalUrl;
        editing.addedAt = originalAddedAt;
        saveSubscriptions();
        showFormError(dom.subscriptionError, "同步记录没有保存，请稍后再试。");
        return;
      }
      closeModal(dom.subscriptionDialog);
      if (urlChanged) {
        abortFeed(editing.id);
        state.feeds.set(editing.id, {
          status: "loading",
          data: null,
          error: "",
          slow: false,
          controller: null,
          requestToken: 0,
          slowTimer: null,
          timeoutTimer: null,
          loadedAt: null,
        });
      }
      recomputeRecommendation();
      if (state.view === "subscriptions") {
        renderView({ preserveScroll: true, focusSelector: ".js-add-subscription" });
      }
      if (urlChanged) {
        loadFeed(editing);
      } else {
        refreshDailyPickSlot();
      }
      showToast("订阅已更新。");
      return;
    }

    const subscription = {
      id: uid("sub"),
      name,
      url,
      addedAt: new Date().toISOString(),
    };
    state.subscriptions.unshift(subscription);
    if (!saveSubscriptions()) {
      state.subscriptions.shift();
      showFormError(dom.subscriptionError, "浏览器本地存储不可用，订阅没有保存。");
      return;
    }
    if (!captureSubscriptionActivity("", subscription)) {
      state.subscriptions = state.subscriptions.filter((item) => item.id !== subscription.id);
      saveSubscriptions();
      showFormError(dom.subscriptionError, "同步记录没有保存，请稍后再试。");
      return;
    }
    state.feeds.set(subscription.id, {
      status: "loading",
      data: null,
      error: "",
      slow: false,
      controller: null,
      requestToken: 0,
      slowTimer: null,
      timeoutTimer: null,
      loadedAt: null,
    });
    closeModal(dom.subscriptionDialog);
    if (state.view === "subscriptions") {
      renderView({ preserveScroll: true, focusSelector: ".js-add-subscription" });
    }
    showToast("订阅已添加，正在读取节目…");
    loadFeed(subscription);
  }

  function openVideoDialog() {
    dom.videoForm.reset();
    clearFormError(dom.videoError, [dom.videoUrl, dom.videoTitle, dom.videoCaptions]);
    openModal(dom.videoDialog);
    focusFormField(dom.videoUrl);
  }

  async function readCaptionFile(file) {
    if (!file) return null;
    if (file.size > MAX_CAPTION_BYTES) {
      throw new Error("file-too-large");
    }
    const text = await file.text();
    const parsed = parseCaptionText(text, typeHintFromUrl(file.name));
    if (!parsed.cues.length && !parsed.paragraphs.length) {
      throw new Error("empty-captions");
    }
    return {
      format: parsed.format,
      cues: parsed.cues,
      paragraphs: parsed.paragraphs,
      name: file.name || "字幕文件",
    };
  }

  async function handleVideoSubmit(event) {
    event.preventDefault();
    clearFormError(dom.videoError, [dom.videoUrl, dom.videoTitle, dom.videoCaptions]);
    const youtube = parseYouTubeUrl(dom.videoUrl.value);
    if (!youtube) {
      showFormError(dom.videoError, "请输入有效的 YouTube 视频链接。", dom.videoUrl);
      return;
    }
    if (state.videos.some((video) => video.videoId === youtube.id)) {
      showFormError(dom.videoError, "这个视频已经添加过了。", dom.videoUrl);
      return;
    }

    const file = dom.videoCaptions.files[0];
    const title = dom.videoTitle.value.trim().slice(0, 160);
    setButtonBusy(dom.videoSubmit, true, file ? "正在读取字幕…" : "正在添加…");

    try {
      let caption = null;
      if (file) {
        caption = await readCaptionFile(file);
      }
      const video = {
        id: `video-${youtube.id}`,
        videoId: youtube.id,
        url: youtube.url,
        title,
        addedAt: new Date().toISOString(),
      };
      const key = `video:${youtube.id}`;
      const previousCaption = state.captions[key];
      state.videos.unshift(video);
      let captionSaved = true;
      if (caption) {
        state.captions[key] = {
          ...caption,
          importedAt: new Date().toISOString(),
        };
        captionSaved = saveCaptions();
      }
      const videoSaved = saveVideos();
      if (!videoSaved || !captionSaved) {
        state.videos = state.videos.filter((entry) => entry.id !== video.id);
        if (caption) {
          if (previousCaption) state.captions[key] = previousCaption;
          else delete state.captions[key];
          saveCaptions();
          saveVideos();
        }
        showFormError(
          dom.videoError,
          "浏览器本地存储不可用，视频没有保存。",
        );
        return;
      }
      closeModal(dom.videoDialog);
      if (state.view === "subscriptions") {
        renderView({ preserveScroll: true, focusSelector: '[data-action="add-video"]' });
      }
      showToast(caption ? "视频已添加，字幕也保存好了。" : "视频已添加。");
    } catch (error) {
      let message = "字幕文件读取失败，请换一个文件后重试。";
      if (error && error.message === "file-too-large") {
        message = "字幕文件太大了，请使用 4 MB 以内的文件。";
      } else if (error && /empty-captions|unreadable/.test(String(error.message))) {
        message = "没有识别到字幕内容，请确认文件格式。";
      }
      showFormError(dom.videoError, message);
    } finally {
      setButtonBusy(dom.videoSubmit, false);
    }
  }

  function normalizeCaptionUrl(value) {
    let raw = typeof value === "string" ? value.trim() : "";
    if (!raw) return null;
    if (raw.startsWith("/") && !raw.startsWith("//")) {
      return new URL(raw, window.location.href).href;
    }
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
    try {
      const url = new URL(raw);
      if (url.protocol !== "http:" && url.protocol !== "https:") return null;
      return url.href;
    } catch {
      return null;
    }
  }

  async function fetchTextUrl(url) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: "text/vtt,text/plain,application/x-subrip,*/*" },
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`http-${response.status}`);
      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      const text = await response.text();
      if (contentType.includes("text/html") || /^\s*<!doctype html/i.test(text)) {
        throw new Error("not-captions");
      }
      if (!text.trim()) throw new Error("empty-captions");
      return { text, type: typeHintFromUrl(url) };
    } finally {
      window.clearTimeout(timer);
    }
  }

  async function fetchUserCaption(url) {
    const localOrigin = new URL(url).origin === window.location.origin;
    if (localOrigin) return fetchTextUrl(url);

    let lastError = null;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 20000);
    try {
      const payload = await fetchJson(`/api/transcript?url=${encodeURIComponent(url)}`, {
        signal: controller.signal,
      });
      if (typeof payload.text !== "string" || !payload.text.trim()) {
        throw new Error("empty-captions");
      }
      return { text: payload.text, type: payload.type || typeHintFromUrl(url) };
    } catch (error) {
      lastError = error;
    } finally {
      window.clearTimeout(timer);
    }

    try {
      return await fetchTextUrl(url);
    } catch (error) {
      throw lastError || error;
    }
  }

  function openCaptionDialog(practice) {
    if (!practice || !practice.key) return;
    state.captionTarget = practice;
    captionRequestToken += 1;
    dom.captionsForm.reset();
    clearFormError(dom.captionsError, [dom.captionsFile, dom.captionsUrl]);
    setDialogStatus(dom.captionsStatus, "");
    dom.captionsContext.textContent = `为「${practice.title}」导入字幕。文件与地址二选一即可。`;
    const existing = state.captions[practice.key];
    dom.captionsExisting.hidden = !existing;
    dom.captionsExisting.textContent = existing
      ? "这条内容已经有一份导入字幕。保存新字幕后会替换原来的文件。"
      : "";
    dom.captionsSubmit.textContent = "保存字幕";
    openModal(dom.captionsDialog);
    focusFormField(dom.captionsFile);
  }

  async function handleCaptionsSubmit(event) {
    event.preventDefault();
    const practice = state.captionTarget;
    if (!practice) {
      closeModal(dom.captionsDialog);
      return;
    }
    const token = captionRequestToken;
    clearFormError(dom.captionsError, [dom.captionsFile, dom.captionsUrl]);
    const file = dom.captionsFile.files[0];
    const rawUrl = dom.captionsUrl.value.trim();

    if (!file && !rawUrl) {
      showFormError(dom.captionsError, "请选择一个字幕文件，或填写字幕地址。");
      return;
    }

    setButtonBusy(dom.captionsSubmit, true, "正在读取字幕…");
    setDialogStatus(dom.captionsStatus, "正在读取字幕…");

    try {
      let parsed;
      let name;
      if (file) {
        if (file.size > MAX_CAPTION_BYTES) throw new Error("file-too-large");
        const text = await file.text();
        parsed = parseCaptionText(text, typeHintFromUrl(file.name));
        name = file.name || "字幕文件";
      } else {
        const url = normalizeCaptionUrl(rawUrl);
        if (!url) throw new Error("invalid-url");
        const payload = await fetchUserCaption(url);
        if (token !== captionRequestToken || !dom.captionsDialog.open) return;
        parsed = parseCaptionText(payload.text, payload.type);
        name = file && file.name ? file.name : hostOf(url) || "字幕地址";
      }
      if (token !== captionRequestToken || !dom.captionsDialog.open) return;
      if (!parsed.cues.length && !parsed.paragraphs.length) {
        throw new Error("empty-captions");
      }

      const previous = state.captions[practice.key];
      const imported = {
        format: parsed.format,
        cues: parsed.cues,
        paragraphs: parsed.paragraphs,
        name,
        importedAt: new Date().toISOString(),
      };
      state.captions[practice.key] = imported;
      if (!saveCaptions()) {
        if (previous) state.captions[practice.key] = previous;
        else delete state.captions[practice.key];
        throw new Error("storage");
      }
      state.transcriptRecords.delete(practice.key);
      if (state.active.key === practice.key) {
        const record = transcriptRecordFor(practice);
        applyImportedCaptionToRecord(record, imported);
      }
      closeModal(dom.captionsDialog);
      if (state.view === "today" && state.active.key === practice.key) {
        refreshTranscriptPanel();
      } else if (state.view === "subscriptions") {
        renderView({ preserveScroll: true });
      }
      showToast("字幕已导入。");
    } catch (error) {
      let message = "字幕没有读取成功，请稍后重试。";
      if (error && error.message === "file-too-large") {
        message = "字幕文件太大了，请使用 4 MB 以内的文件。";
      } else if (error && error.message === "invalid-url") {
        message = "请输入完整的 HTTP 或 HTTPS 地址。";
      } else if (error && error.message === "storage") {
        message = "浏览器没有足够的空间保存这份字幕。请尝试更短的字幕文件。";
      } else if (error && /empty-captions|unreadable/.test(String(error.message))) {
        message = "没有识别到字幕内容。请确认这是 .vtt、.srt 或 .txt 字幕。";
      } else if (
        error &&
        (error.name === "AbortError" || error.message === "network" || error instanceof TypeError)
      ) {
        message = "字幕地址暂时无法读取，请检查网络、地址，或改用本地文件。";
      }
      showFormError(dom.captionsError, message);
      setDialogStatus(dom.captionsStatus, "");
    } finally {
      setButtonBusy(dom.captionsSubmit, false);
      if (dom.captionsDialog.open) {
        setDialogStatus(dom.captionsStatus, "");
      }
    }
  }

  function askConfirm({ title, message, confirmLabel = "确认移除" }) {
    return new Promise((resolve) => {
      if (confirmResolver) {
        confirmResolver(false);
        confirmResolver = null;
      }
      confirmResolver = resolve;
      dom.confirmTitle.textContent = title;
      dom.confirmMessage.textContent = message;
      dom.confirmSubmit.textContent = confirmLabel;
      openModal(dom.confirmDialog);
      window.requestAnimationFrame(() => {
        const cancel = dom.confirmDialog.querySelector("[data-close-dialog]");
        if (cancel) focusWithoutScroll(cancel);
      });
    });
  }

  async function removeSubscription(subscriptionId) {
    const subscription = state.subscriptions.find((item) => item.id === subscriptionId);
    if (!subscription) return;
    const name = displayNameOfSubscription(subscription);
    const syncNote = state.desktop.available
      ? "若已开启 WebDAV，退订也会同步到其他设备。"
      : "";
    const confirmed = await askConfirm({
      title: "移除这个订阅？",
      message: `「${name}」会从订阅列表移除；已经导入的字幕和打卡记录不会受影响。${syncNote}`,
      confirmLabel: "移除订阅",
    });
    if (!confirmed) return;

    const previousSubscriptions = [...state.subscriptions];
    const previousFeed = state.feeds.get(subscriptionId);
    const previousActiveFeedId = state.activeFeedId;
    state.subscriptions = state.subscriptions.filter((item) => item.id !== subscriptionId);
    if (state.activeFeedId === subscriptionId) state.activeFeedId = null;
    if (!saveSubscriptions()) {
      state.subscriptions = previousSubscriptions;
      if (previousFeed) state.feeds.set(subscriptionId, previousFeed);
      state.activeFeedId = previousActiveFeedId;
      showToast("订阅没有移除，请稍后再试。", { tone: "error" });
      return;
    }
    if (!captureSubscriptionActivity(subscription.url, null)) {
      state.subscriptions = previousSubscriptions;
      if (previousFeed) state.feeds.set(subscriptionId, previousFeed);
      state.activeFeedId = previousActiveFeedId;
      saveSubscriptions();
      showToast("订阅没有移除，请稍后再试。", { tone: "error" });
      return;
    }
    abortFeed(subscription.id);
    state.feeds.delete(subscriptionId);
    state.episodeLimits.delete(subscriptionId);
    recomputeRecommendation();
    if (state.view === "subscriptions") {
      renderView({ preserveScroll: true, focusSelector: ".js-add-subscription" });
    }
    showToast("订阅已移除。");
  }

  async function removeVideo(videoIndex) {
    const video = state.videos[videoIndex];
    if (!video) return;
    const practice = practiceFromVideo(video);
    const confirmed = await askConfirm({
      title: "移除这个视频？",
      message: `「${video.title || "YouTube 视频"}」会从当前浏览器移除。已导入的字幕会保留，重新添加同一视频时可以继续使用。`,
      confirmLabel: "移除视频",
    });
    if (!confirmed) return;
    const previousVideos = [...state.videos];
    state.videos = state.videos.filter((item) => item.id !== video.id);
    if (!saveVideos()) {
      state.videos = previousVideos;
      showToast("视频没有移除，请稍后再试。", { tone: "error" });
      return;
    }
    if (state.active.key === practice.key && !restoreLastPlayback()) {
      state.active = demo;
      state.activeOrigin = "demo";
    }
    if (state.view === "subscriptions") {
      renderView({ preserveScroll: true, focusSelector: '[data-action="add-video"]' });
    }
    showToast("视频已移除。");
  }

  function removeImportedCaptions() {
    const practice = state.active;
    if (!practice || !state.captions[practice.key]) return;
    const previous = state.captions[practice.key];
    delete state.captions[practice.key];
    if (!saveCaptions()) {
      state.captions[practice.key] = previous;
      showToast("没有移除字幕，请稍后再试。", { tone: "error" });
      return;
    }
    state.transcriptRecords.delete(practice.key);
    state.desktop.ignoredSaved.delete(desktopIdForPractice(practice));
    ensureTranscript(practice);
    syncAudioForActivePractice();
    if (state.desktop.available) void ensureDesktopSavedTranscript(practice, { force: true });
    refreshTranscriptPanel();
    showToast("已移除导入的字幕。");
  }

  function handleDesktopActionClick(event) {
    const trigger = event.target.closest("[data-desktop-action]");
    if (!trigger || trigger.disabled || trigger.getAttribute("aria-disabled") === "true") return;
    const action = trigger.dataset.desktopAction;
    if (!action) return;
    event.preventDefault();
    switch (action) {
      case "open-settings":
        openDesktopSettings({ section: trigger.dataset.section || "" });
        break;
      case "retry-models":
        void loadDesktopModels();
        break;
      case "check-updates":
        void checkClientUpdates({ manual: true });
        break;
      case "download-model":
        void downloadDesktopModel(trigger.dataset.id);
        break;
      case "retry-translation-models":
        void loadTranslationModels({ force: true });
        break;
      case "download-translation-model":
        void downloadTranslationModel(trigger.dataset.id);
        break;
      case "generate":
        void generateDesktopTranscript(state.active);
        break;
      case "cancel-generation":
        cancelDesktopGeneration();
        break;
      case "preview-draft": {
        const draft = desktopDraftFor(state.active);
        if (draft) openDesktopPreview(draft);
        break;
      }
      case "use-official":
        useOfficialTranscriptForActive();
        break;
      case "set-transcript-view":
        setDesktopTranscriptView(trigger.dataset.view);
        break;
      case "open-translation":
        void openTranscriptEditor({ focus: "translation" });
        break;
      case "edit-transcript":
        void openTranscriptEditor({ focus: trigger.dataset.focus || "" });
        break;
      default:
        break;
    }
  }

  function handleDesktopChange(event) {
    const target = event.target;
    if (!target) return;
    if (target.matches("[data-desktop-model-radio]")) {
      selectDesktopModel(target.value);
      return;
    }
    if (target.matches("[data-webdav-audio-radio]")) {
      populateAudioSyncProfile(target.value);
      return;
    }
    if (target.matches("[data-translation-model-radio]")) {
      selectTranslationModel(target.value);
    }
  }

  function bindDialogInfrastructure() {
    const dialogs = $all("dialog");
    for (const dialog of dialogs) {
      dialog.addEventListener("close", () => {
        syncDialogBodyState();
      });
      dialog.addEventListener("click", (event) => {
        if (event.target === dialog) closeModal(dialog);
      });
    }

    document.addEventListener("click", (event) => {
      const closeButton = event.target.closest("[data-close-dialog]");
      if (!closeButton) return;
      const dialog = document.getElementById(closeButton.dataset.closeDialog);
      if (dialog) closeModal(dialog);
    });

    dom.subscriptionForm.addEventListener("submit", handleSubscriptionSubmit);
    dom.videoForm.addEventListener("submit", handleVideoSubmit);
    dom.captionsForm.addEventListener("submit", handleCaptionsSubmit);

    dom.subscriptionDialog.addEventListener("close", () => {
      state.editingSubscriptionId = null;
    });

    dom.captionsDialog.addEventListener("close", () => {
      captionRequestToken += 1;
      state.captionTarget = null;
      setDialogStatus(dom.captionsStatus, "");
    });

    dom.confirmSubmit.addEventListener("click", () => {
      const resolve = confirmResolver;
      confirmResolver = null;
      closeModal(dom.confirmDialog);
      if (resolve) resolve(true);
    });

    dom.confirmDialog.addEventListener("close", () => {
      if (confirmResolver) {
        const resolve = confirmResolver;
        confirmResolver = null;
        resolve(false);
      }
    });

    dom.captionsDialog.addEventListener("cancel", () => {
      captionRequestToken += 1;
    });

    if (dom.desktopSettingsDialog) {
      dom.desktopSettingsDialog.addEventListener("close", () => {
        const target = desktopSettingsReturnFocus;
        desktopSettingsReturnFocus = null;
        const visible = (node) =>
          Boolean(
            node &&
              node.isConnected &&
              !node.closest("[hidden]") &&
              node.getClientRects().length > 0,
          );
        if (target && target !== document.body && visible(target)) {
          focusWithoutScroll(target);
          return;
        }
        if (dom.desktopEditorDialog && dom.desktopEditorDialog.open) {
          focusWithoutScroll(dom.desktopEditorTitle);
          return;
        }
        const next = $all('[data-desktop-action="open-settings"]').find(visible);
        if (next) focusWithoutScroll(next);
      });
      dom.webdavSave?.addEventListener("click", () => {
        void saveWebdavSettings();
      });
      dom.webdavTest?.addEventListener("click", () => {
        void testWebdavConnection();
      });
      dom.webdavSync?.addEventListener("click", () => {
        void syncWebdavTranscripts();
      });
      for (const field of [dom.webdavUrl, dom.webdavUsername, dom.webdavPassword]) {
        field?.addEventListener("keydown", (event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          void saveWebdavSettings();
        });
      }
    }

    if (dom.desktopPreviewDialog) {
      dom.previewSave?.addEventListener("click", () => {
        void saveDesktopPreview();
      });
      dom.previewList?.addEventListener("click", (event) => {
        const cue = event.target.closest("[data-preview-time]");
        if (!cue) return;
        seekDesktopPreviewCue(cue.dataset.previewTime);
      });
      dom.desktopPreviewDialog.addEventListener("cancel", (event) => {
        if (state.desktop.preview && state.desktop.preview.saving) event.preventDefault();
      });
      dom.desktopPreviewDialog.addEventListener("close", () => {
        const preview = state.desktop.preview;
        if (preview && preview.saving) return;
        state.desktop.preview = null;
        let discardedAudio = null;
        if (preview && !preview.saved) {
          pauseAudio();
          state.desktop.drafts.delete(preview.draft.id);
          discardedAudio = preview.draft.audioUrl;
          refreshDesktopSurfaces();
          showToast("已取消，生成的字幕没有保存。");
        }
        if (preview) {
          syncAudioForActivePractice();
          if (discardedAudio) discardDesktopAudioSnapshot(discardedAudio);
        }
      });
    }

    if (dom.desktopEditorDialog) {
      dom.desktopEditorBody?.addEventListener("click", handleEditorClick);
      dom.desktopEditorBody?.addEventListener("input", handleEditorInput);
      dom.desktopEditorSave?.addEventListener("click", () => {
        void saveTranscriptEdits();
      });
      dom.desktopEditorReload?.addEventListener("click", () => {
        void reloadEditorFromConflict();
      });
      dom.desktopEditorDialog.addEventListener("cancel", (event) => {
        if (state.desktop.editor && state.desktop.editor.saving) event.preventDefault();
      });
      dom.desktopEditorDialog.addEventListener("close", handleEditorDialogClose);
    }
  }

  /* ------------------------------------------------------------------
     Toast and view events
     ------------------------------------------------------------------ */

  function showToast(message, options = {}) {
    if (!dom.toast) return;
    const duration = Number.isFinite(options.duration) ? options.duration : 3600;
    dom.toast.textContent = message;
    dom.toast.classList.toggle("is-error", options.tone === "error");
    dom.toast.hidden = false;
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      dom.toast.hidden = true;
    }, duration);
  }

  function refreshAfterFeedListChange() {
    if (state.view !== "subscriptions") return;
    renderView({ preserveScroll: true });
  }

  function handleViewInput(event) {
    if (event.target.matches('[data-player-progress]')) {
      seekFromRange(event.target.value);
      return;
    }
    if (event.target.matches("[data-history-filter]")) {
      filterListeningHistory(event.target.value);
    }
  }

  function filterListeningHistory(value) {
    const query = String(value || "").trim().toLowerCase();
    let visible = 0;
    for (const row of $all("[data-history-search]")) {
      const show = !query || row.dataset.historySearch.includes(query);
      row.hidden = !show;
      if (show) visible += 1;
    }
    const empty = $("[data-history-empty]");
    if (empty) empty.hidden = visible > 0;
  }

  function handleCalendarMove(direction) {
    if (!Number.isInteger(direction) || direction === 0) return;
    const now = new Date();
    let next = addMonths(state.calendarCursor, direction);
    if (next > startOfMonth(now)) next = startOfMonth(now);
    if (isSameMonth(next, state.calendarCursor)) return;
    state.calendarCursor = next;
    renderView({ preserveScroll: true, focusSelector: ".calendar-head h2" });
  }

  function showMoreEpisodesForActiveFeed() {
    const subscription = state.subscriptions.find((item) => item.id === state.activeFeedId);
    if (!subscription) return;
    const current = state.episodeLimits.get(subscription.id) || EPISODE_BATCH;
    state.episodeLimits.set(subscription.id, current + EPISODE_BATCH);
    renderView({ preserveScroll: true });
    window.requestAnimationFrame(() => {
      const more = $(".show-more");
      if (more) {
        focusWithoutScroll(more);
        return;
      }
      const heading = $("#episode-list-title");
      if (heading) {
        heading.tabIndex = -1;
        focusWithoutScroll(heading);
      }
    });
  }

  function handleViewClick(event) {
    const trigger = event.target.closest("[data-action]");
    if (!trigger || !dom.view.contains(trigger)) return;
    if (trigger.disabled || trigger.getAttribute("aria-disabled") === "true") return;
    const action = trigger.dataset.action;
    if (!action) return;
    event.preventDefault();

    switch (action) {
      case "open-add-subscription":
        openSubscriptionDialog();
        break;
      case "edit-subscription": {
        const subscription = state.subscriptions.find(
          (item) => item.id === trigger.dataset.id,
        );
        if (subscription) openSubscriptionDialog(subscription.id);
        break;
      }
      case "remove-subscription":
        void removeSubscription(trigger.dataset.id);
        break;
      case "retry-feed":
        retryFeed(trigger.dataset.id);
        break;
      case "refresh-feed":
        retryFeed(trigger.dataset.id);
        break;
      case "open-feed":
        state.activeFeedId = trigger.dataset.id;
        renderView({ preserveScroll: false });
        window.scrollTo({ top: 0, left: 0, behavior: "auto" });
        window.requestAnimationFrame(() => {
          const heading = $(".feed-detail .detail-title") || $(".page-head h1");
          if (heading) {
            if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
            focusWithoutScroll(heading);
          }
        });
        break;
      case "back-feeds":
        state.activeFeedId = null;
        renderView({ preserveScroll: false });
        window.scrollTo({ top: 0, left: 0, behavior: "auto" });
        window.requestAnimationFrame(() => {
          const heading = $(".page-head h1");
          if (heading) focusWithoutScroll(heading);
        });
        break;
      case "show-more-episodes":
        showMoreEpisodesForActiveFeed();
        break;
      case "use-episode": {
        const subscription = state.subscriptions.find(
          (item) => item.id === state.activeFeedId,
        );
        if (!subscription) break;
        const episodes = sortedEpisodesFor(subscription.id);
        const episode = episodes[Number(trigger.dataset.index)];
        const record = state.feeds.get(subscription.id);
        if (!episode || !record || record.status !== "ready") break;
        const practice = practiceFromEpisode(subscription, record.data, episode);
        activatePractice(practice, "library");
        showToast("已载入正在练习的节目。");
        break;
      }
      case "use-history": {
        const key = trigger.dataset.historyKey || "";
        const entry = state.listeningHistory.find((item) => item.key === key);
        if (!entry) break;
        const practice = practiceFromHistoryEntry(entry);
        if (!practice) break;
        const sameActive = state.active && state.active.key === practice.key;
        pendingListeningResume =
          !sameActive && entry.lastPosition > 1
            ? { key: practice.key, position: entry.lastPosition }
            : null;
        activatePractice(practice, "history");
        showToast(
          sameActive
            ? "已回到正在练习的节目。"
            : "已载入收听历史中的节目。",
        );
        break;
      }
      case "use-downloaded": {
        const rowId = trigger.dataset.downloadRowId || "";
        const row =
          state.downloads.byId.get(rowId) ||
          state.downloads.items.find((item) => item.id === rowId);
        if (!row) break;
        const { practice, history } = practiceFromDownloadedRow(row);
        const sameActive = state.active && state.active.key === practice.key;
        pendingListeningResume =
          !sameActive && history && history.lastPosition > 1
            ? { key: practice.key, position: history.lastPosition }
            : null;
        activatePractice(practice, "downloads");
        showToast(
          sameActive
            ? "已回到正在练习的节目。"
            : "已打开下载的节目，播放时使用本机音频。",
        );
        break;
      }
      case "delete-downloaded": {
        const rowId = trigger.dataset.downloadRowId || "";
        if (rowId) void removeDownloadedPodcast(rowId);
        break;
      }
      case "upload-downloaded": {
        const rowId = trigger.dataset.downloadRowId || "";
        if (rowId) void uploadDownloadedPodcastToCloud(rowId);
        break;
      }
      case "downloads-tab":
        switchDownloadsTab(trigger.dataset.tab || "local");
        break;
      case "download-cloud": {
        const cloudId = trigger.dataset.cloudId || "";
        if (cloudId) void downloadCloudPodcastToLocal(cloudId);
        break;
      }
      case "delete-cloud": {
        const cloudId = trigger.dataset.cloudId || "";
        if (cloudId) void removeCloudPodcast(cloudId);
        break;
      }
      case "retry-cloud":
        void loadCloudPodcasts({ force: true });
        renderView({ preserveScroll: true });
        break;
      case "download-audio": {
        const practice = practiceForDownloadTrigger(trigger);
        if (practice) void startDownloadAudio(practice);
        break;
      }
      case "retry-downloads":
        void loadDownloads({ force: true });
        renderView({ preserveScroll: true });
        break;
      case "use-video": {
        const video = state.videos[Number(trigger.dataset.index)];
        if (!video) break;
        activatePractice(practiceFromVideo(video), "library");
        showToast("已载入视频精听。");
        break;
      }
      case "add-video":
        openVideoDialog();
        break;
      case "open-video-captions": {
        const video = state.videos[Number(trigger.dataset.index)];
        if (video) openCaptionDialog(practiceFromVideo(video));
        break;
      }
      case "remove-video":
        void removeVideo(Number(trigger.dataset.index));
        break;
      case "use-recommendation":
        if (state.recommendation) {
          activatePractice(state.recommendation.practice, "recommendation");
          showToast("已载入今日推荐。");
        }
        break;
      case "open-captions":
        openCaptionDialog(state.active);
        break;
      case "remove-imported-captions":
        removeImportedCaptions();
        break;
      case "retry-transcript":
        retryTranscriptForActive();
        break;
      case "toggle-captions":
        toggleCaptionsVisibility(trigger);
        break;
      case "toggle-follow":
        toggleFollowTranscript();
        break;
      case "seek-cue":
        seekToCueIndex(Number(trigger.dataset.index));
        break;
      case "seek-time":
        seekToMediaTime(Math.max(0, Number(trigger.dataset.time) || 0), true);
        break;
      case "toggle-play":
        toggleAudioPlayback();
        break;
      case "skip-back":
        skipAudioBy(-10);
        break;
      case "skip-forward":
        skipAudioBy(10);
        break;
      case "replay-cue":
        replayCue();
        break;
      case "set-speed":
        setPlaybackRate(Number(trigger.dataset.rate));
        break;
      case "checkin-today":
        toggleTodayCheckin(true);
        break;
      case "undo-checkin":
        toggleTodayCheckin(false);
        break;
      case "calendar-prev":
        handleCalendarMove(-1);
        break;
      case "calendar-next":
        handleCalendarMove(1);
        break;
      default:
        break;
    }
  }

  /* ------------------------------------------------------------------
     DOM cache, listeners and boot
     ------------------------------------------------------------------ */

  function cacheDom() {
    dom = {
      view: document.getElementById("view"),
      main: document.getElementById("main"),
      audio: document.getElementById("audio"),
      toast: document.getElementById("toast"),
      mini: document.getElementById("mini-player"),
      miniCover: document.getElementById("mini-cover"),
      miniFallback: $(".mini-player__fallback"),
      miniTitle: document.getElementById("mini-title"),
      miniProgress: document.getElementById("mini-progress"),
      miniToggle: document.getElementById("mini-toggle"),
      subscriptionDialog: document.getElementById("subscription-dialog"),
      subscriptionForm: document.getElementById("subscription-form"),
      subscriptionDialogTitle: document.getElementById("subscription-dialog-title"),
      subscriptionDialogIntro: document.getElementById("subscription-dialog-intro"),
      subscriptionName: document.getElementById("subscription-name"),
      subscriptionUrl: document.getElementById("subscription-url"),
      subscriptionError: document.getElementById("subscription-error"),
      subscriptionSubmit: document.getElementById("subscription-submit"),
      videoDialog: document.getElementById("video-dialog"),
      videoForm: document.getElementById("video-form"),
      videoUrl: document.getElementById("video-url"),
      videoTitle: document.getElementById("video-title"),
      videoCaptions: document.getElementById("video-captions"),
      videoError: document.getElementById("video-error"),
      videoSubmit: document.getElementById("video-submit"),
      captionsDialog: document.getElementById("captions-dialog"),
      captionsForm: document.getElementById("captions-form"),
      captionsContext: document.getElementById("captions-context"),
      captionsFile: document.getElementById("captions-file"),
      captionsUrl: document.getElementById("captions-url"),
      captionsExisting: document.getElementById("captions-existing"),
      captionsError: document.getElementById("captions-error"),
      captionsStatus: document.getElementById("captions-status"),
      captionsSubmit: document.getElementById("captions-submit"),
      confirmDialog: document.getElementById("confirm-dialog"),
      confirmTitle: document.getElementById("confirm-title"),
      confirmMessage: document.getElementById("confirm-message"),
      confirmSubmit: document.getElementById("confirm-submit"),
      desktopSettingsDialog: document.getElementById("desktop-settings-dialog"),
      desktopSettingsForm: document.getElementById("desktop-settings-form"),
      updateSection: document.getElementById("desktop-update-section"),
      updateCard: document.getElementById("desktop-update-card"),
      updateVersion: document.getElementById("desktop-update-version"),
      updateStatus: document.getElementById("desktop-update-status"),
      updateCheck: document.getElementById("desktop-update-check"),
      updateDownload: document.getElementById("desktop-update-download"),
      updateDownloadLabel: document.querySelector(
        "#desktop-update-download [data-update-download-label]",
      ),
      updateRelease: document.getElementById("desktop-update-release"),
      desktopModelList: document.getElementById("desktop-model-list"),
      desktopModelSummary: document.getElementById("desktop-model-summary"),
      desktopTranslationModelList: document.getElementById("desktop-translation-model-list"),
      desktopTranslationModelSummary: document.getElementById("desktop-translation-model-summary"),
      webdavUrl: document.getElementById("desktop-webdav-url"),
      webdavUsername: document.getElementById("desktop-webdav-username"),
      webdavPassword: document.getElementById("desktop-webdav-password"),
      webdavEnabled: document.getElementById("desktop-webdav-enabled"),
      webdavSave: document.getElementById("desktop-webdav-save"),
      webdavTest: document.getElementById("desktop-webdav-test"),
      webdavSync: document.getElementById("desktop-webdav-sync"),
      webdavFeedback: document.getElementById("desktop-webdav-feedback"),
      webdavSummary: document.getElementById("desktop-webdav-summary"),
      webdavPasswordNote: document.getElementById("desktop-webdav-password-note"),
      webdavAudioField: document.getElementById("desktop-webdav-audio-field"),
      webdavAudioList: document.getElementById("desktop-webdav-audio-list"),
      desktopPreviewDialog: document.getElementById("desktop-preview-dialog"),
      previewTitle: document.getElementById("desktop-preview-title"),
      previewMeta: document.getElementById("desktop-preview-meta"),
      previewNote: document.getElementById("desktop-preview-note"),
      previewList: document.getElementById("desktop-preview-list"),
      previewError: document.getElementById("desktop-preview-error"),
      previewStatus: document.getElementById("desktop-preview-status"),
      previewSave: document.getElementById("desktop-preview-save"),
      desktopEditorDialog: document.getElementById("desktop-transcript-editor-dialog"),
      desktopEditorTitle: document.getElementById("desktop-editor-title"),
      desktopEditorMeta: document.getElementById("desktop-editor-meta"),
      desktopEditorBody: document.getElementById("desktop-editor-body"),
      desktopEditorError: document.getElementById("desktop-editor-error"),
      desktopEditorConflict: document.getElementById("desktop-editor-conflict"),
      desktopEditorConflictText: document.getElementById("desktop-editor-conflict-text"),
      desktopEditorStatus: document.getElementById("desktop-editor-status"),
      desktopEditorSave: document.getElementById("desktop-editor-save"),
      desktopEditorReload: document.getElementById("desktop-editor-reload"),
    };
    audio = dom.audio;
  }

  function bindAppEvents() {
    window.addEventListener("hashchange", () => handleRouteChange());
    dom.view.addEventListener("click", handleViewClick);
    dom.view.addEventListener("input", handleViewInput);
    document.addEventListener("click", handleDesktopActionClick);
    document.addEventListener("change", handleDesktopChange);

    dom.miniToggle.addEventListener("click", () => {
      if (!audioMatchesActive()) return;
      toggleAudioPlayback();
    });

    window.addEventListener("pagehide", () => {
      flushPlaybackProgress();
      clearSystemMedia();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        flushPlaybackProgress();
        return;
      }
      scheduleAutoUpdateCheck(1200);
    });
    window.addEventListener("online", () => {
      scheduleAutoUpdateCheck(800);
      if (!state.desktop.available) return;
      const webdav = state.desktop.webdav;
      if (!webdav.settings || !webdav.settings.enabled) return;
      clearHistorySyncTimer();
      void requestWebdavAutoSync();
    });
    window.addEventListener("message", handleEmbeddedVideoMessage);

    bindDialogInfrastructure();
  }

  function initApp() {
    cacheDom();
    initStorage();
    state.active = demo;
    state.activeOrigin = "initial";
    lastPlayback = readJson(STORAGE.lastPlayback, null);
    restoreLastPlayback();
    setupAudioEvents();
    bindAppEvents();
    initDesktop();
    setupSystemMediaActions();

    const rawRoute = window.location.hash.replace(/^#\/?/, "").trim();
    if (!ROUTES.includes(rawRoute)) {
      window.history.replaceState(null, "", "#/today");
    }
    state.view = ROUTES.includes(rawRoute) ? rawRoute : "today";
    if (state.view === "checkin") {
      state.calendarCursor = startOfMonth(new Date());
    }
    initDownloads();
    if (state.view === "downloads") void reloadDownloadsFromBackend();
    if (state.active !== demo) void ensurePracticeLocalAudio(state.active);

    updateNavigation();
    updateAllStreakLabels();
    renderView({ preserveScroll: false });
    window.scrollTo({ top: 0, left: 0, behavior: "auto" });
    loadAllFeeds();

    if (!state.storageOk) {
      showToast("当前浏览器不能保存本地记录，刷新后更改可能丢失。", {
        tone: "error",
        duration: 6000,
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initApp, { once: true });
  } else {
    initApp();
  }
})();
