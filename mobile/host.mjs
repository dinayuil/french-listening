/**
 * Android host: the shared Node runtime behind the écoute Android WebView.
 *
 * The Android app starts this process as
 *
 *   node mobile/host.mjs <dataDirectory> <64 hex token> <64 hex key>
 *
 * and only ever talks to it over loopback (127.0.0.1:43973). The token
 * authenticates the single bootstrap navigation and every privileged JSON-RPC
 * call; the key is Android Keystore-wrapped material and only unlocks the
 * WebDAV password at rest. Neither value is written to the page, a log line,
 * an asset URL or browser storage.
 *
 * There is no local transcription or translation engine here. Saved
 * transcripts, local podcast downloads and WebDAV reuse the desktop modules
 * unchanged; the only translation helper imported is the pure
 * `translationParagraphs`, which groups French source text for manual Chinese
 * editing.
 *
 * Local layout and the WebDAV protocol are exactly the desktop library's:
 *   <dataDirectory>/transcripts/<sha256(id)>.json
 *   <dataDirectory>/transcripts/archive/<sha256(id)>/<digest>.json
 *   <dataDirectory>/webdav.json
 *   <dataDirectory>/episode-audio/...
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEpisodeAudioCache } from '../desktop/audio-cache.mjs';
import { createTranscriptLibrary } from '../desktop/library.mjs';
import { translationParagraphs } from '../desktop/translation.mjs';
import { createPodcastDownloads } from '../lib/downloads.mjs';
import { downloadPodcastAudio } from '../lib/podcasts.mjs';
import { createTranscriptAudio } from '../lib/transcript-audio.mjs';
import { ANDROID_ABIS, createUpdateService, normalizeAppInfo } from '../lib/updates.mjs';
import { createListeningServer } from '../server.mjs';

const HOST_ADDRESS = '127.0.0.1';
const HOST_PORT = 43973;
const SESSION_COOKIE = 'ecoute_android_session';
const TOKEN_HEADER = 'x-ecoute-android';
const CLIENT_HEADER = 'x-ecoute-android-client';
const MAX_RPC_BYTES = 16 * 1024 * 1024;
const HEX_64 = /^[0-9a-f]{64}$/;

const BRIDGE_SCRIPT = '<script src="/android/bridge.js" defer></script>';
const APP_SCRIPT = /<script\b[^>]*\bsrc\s*=\s*["'](?:\.\/)?app\.js["'][^>]*>\s*<\/script>/i;

const pageFile = fileURLToPath(new URL('../public/index.html', import.meta.url));
const bridgeFile = fileURLToPath(new URL('./bridge.js', import.meta.url));
const manifestFile = fileURLToPath(new URL('../package.json', import.meta.url));
const buildInfoFile = fileURLToPath(new URL('./build-info.json', import.meta.url));

/**
 * Read the staged app version and optional CI build number. The version comes
 * from the exact package.json shipped in the APK; `android/prepare.mjs` writes
 * `mobile/build-info.json` only when `ECOUTE_ANDROID_VERSION_CODE` is set.
 * A missing build-info file (local build) or unreadable metadata degrades to
 * an unknown build instead of failing startup.
 */
export async function loadAndroidAppInfo({
  manifestPath = manifestFile,
  buildInfoPath = buildInfoFile,
} = {}) {
  const readJson = async (path) => {
    try {
      return JSON.parse(await readFile(path, 'utf8'));
    } catch {
      return null;
    }
  };
  const [manifest, buildInfo] = await Promise.all([
    readJson(manifestPath),
    readJson(buildInfoPath),
  ]);
  return normalizeAppInfo({
    version: manifest && typeof manifest.version === 'string' ? manifest.version : null,
    build: buildInfo && typeof buildInfo === 'object' ? buildInfo.build : null,
  });
}

function readCookie(header, name) {
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return null;
}

function matchesHex(expected, value) {
  if (typeof value !== 'string' || !HEX_64.test(value)) return false;
  const candidate = Buffer.from(value, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function sendJson(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  response.end(body);
}

function readLimitedBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    request.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (tooLarge) {
        const error = new Error('请求内容过大。');
        error.status = 413;
        reject(error);
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    request.on('error', reject);
  });
}

/**
 * The Android Keystore only wraps the long-lived key; this synchronous adapter
 * gives the shared library the same safeStorage surface Electron provides.
 * AES-256-GCM with a fresh random 96-bit IV per value, tag prepended to the
 * ciphertext (iv | authTag | ciphertext), base64 applied by the library.
 */
export function createAndroidSafeStorage(key) {
  return {
    isEncryptionAvailable: () => true,
    encryptString(value) {
      if (typeof value !== 'string') throw new TypeError('safeStorage.encryptString expects a string.');
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
    },
    decryptString(value) {
      const data = Buffer.from(value);
      if (data.length < 28) throw new Error('The protected credential is malformed.');
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

function injectBridge(html) {
  if (APP_SCRIPT.test(html)) return html.replace(APP_SCRIPT, match => `${BRIDGE_SCRIPT}\n  ${match}`);
  // A future page may rename the script tag; defer keeps document order, so
  // the bridge still runs first when placed before the closing head tag.
  if (html.includes('</head>')) return html.replace('</head>', `  ${BRIDGE_SCRIPT}\n</head>`);
  throw new Error('The main page has no place for the Android bridge script.');
}

/**
 * Build the authenticated Android server without binding it, so tests can use
 * an ephemeral port and the native launcher can use the fixed loopback port.
 *
 * @param {{dataDir: string, token: string, key: string, pageFile?: string,
 *          bridgeFile?: string, maxRpcBytes?: number, downloads?: object}} options
 */
export function createAndroidHost({
  dataDir,
  token,
  key,
  pageFile: pageOverride,
  bridgeFile: bridgeOverride,
  maxRpcBytes = MAX_RPC_BYTES,
  downloads: downloadsOverride = null,
  appInfo: appInfoOverride = null,
  fetchImpl = undefined,
  updateTimeoutMs = undefined,
} = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new TypeError('dataDir must be a non-empty string.');
  }
  if (typeof token !== 'string' || !HEX_64.test(token)) {
    throw new TypeError('token must be 64 hexadecimal characters.');
  }
  if (typeof key !== 'string' || !HEX_64.test(key)) {
    throw new TypeError('key must be 64 hexadecimal characters.');
  }
  if (!Number.isSafeInteger(maxRpcBytes) || maxRpcBytes < 1024) {
    throw new TypeError('maxRpcBytes must be a safe integer of at least 1024.');
  }

  const tokenBytes = Buffer.from(token, 'hex');
  const readyDigest = createHash('sha256').update(token, 'ascii').digest('hex');
  // A per-process random cookie value proves the page bootstrap happened. It
  // is HttpOnly and never handed to the bridge.
  const sessionBytes = randomBytes(32);
  const sessionValue = sessionBytes.toString('hex');
  const pagePath = pageOverride ?? pageFile;
  const bridgePath = bridgeOverride ?? bridgeFile;

  const safeStorage = createAndroidSafeStorage(Buffer.from(key, 'hex'));
  const library = createTranscriptLibrary({ dataDir, safeStorage });
  const episodeAudio = createEpisodeAudioCache({ dataDir, downloadAudio: downloadPodcastAudio });
  const transcriptAudio = createTranscriptAudio({ dataDir, library, episodeAudio });
  const downloadsService = downloadsOverride
    ?? createPodcastDownloads({ dataDir, episodeAudio, library, pairedAudio: transcriptAudio.describeLocalAudio });

  const appInfo = normalizeAppInfo(appInfoOverride ?? {});
  const updateFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  const updateService = typeof updateFetch === 'function'
    ? createUpdateService({
      current: appInfo,
      platform: 'android',
      abi: ANDROID_ABIS[process.arch] ?? null,
      fetchImpl: updateFetch,
      timeoutMs: updateTimeoutMs,
    })
    : {
      getInfo: () => ({ ...appInfo }),
      check: async () => ({ current: { ...appInfo }, latest: null, updateAvailable: false }),
    };

  const methods = new Map([
    ['getTranscript', async id => transcriptAudio.withLocalAudio(await library.getTranscript(id))],
    ['getTranscriptAudio', transcriptAudio.getAudio],
    ['saveTranscript', record => library.saveTranscript(record)],
    ['updateTranscript', async record => transcriptAudio.withLocalAudio(await library.updateTranscript(record, {
      beforeWrite: transcriptAudio.inherit,
    }))],
    ['getWebdavSettings', () => library.getWebdavSettings()],
    ['setWebdavSettings', settings => library.setWebdavSettings(settings)],
    ['testWebdav', () => library.testWebdav()],
    ['syncWebdav', transcriptAudio.syncWebdav],
    // Pure grouping for the manual Chinese editor; no model is loaded.
    ['translationParagraphs', input => translationParagraphs(input)],
    ['listDownloadedPodcasts', () => downloadsService.list()],
    ['downloadPodcast', episode => downloadsService.download(episode)],
    ['listCloudPodcasts', transcriptAudio.listCloudPodcasts],
    ['uploadDownloadedPodcast', transcriptAudio.uploadDownloadedPodcast],
    ['downloadCloudPodcast', transcriptAudio.downloadCloudPodcast],
    ['deleteCloudPodcast', transcriptAudio.deleteCloudPodcast],
    ['deleteDownloadedPodcast', id => transcriptAudio.deleteDownloadedPodcast(id, downloadsService)],
    // Version/build metadata comes from the staged package.json plus the
    // optional build-info.json written by android/prepare.mjs.
    ['getUpdateInfo', () => updateService.getInfo()],
    ['checkForUpdates', () => updateService.check()],
  ]);

  function localHost(request) {
    return `${HOST_ADDRESS}:${request.socket.localPort}`;
  }

  function sameOriginPageRequest(request) {
    if (request.headers.host !== localHost(request)) return false;
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== `http://${localHost(request)}`) return false;
    const site = request.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') return false;
    return true;
  }

  async function serveAppPage(request, response, url, { bootstrapAllowed }) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    if (!sameOriginPageRequest(request)) {
      response.writeHead(403).end();
      return;
    }
    const bootstrap = bootstrapAllowed ? url.searchParams.get('androidSession') : null;
    const bootstrapOk = bootstrap !== null && matchesHex(tokenBytes, bootstrap);
    const cookieOk = matchesHex(sessionBytes, readCookie(request.headers.cookie, SESSION_COOKIE));
    if (!bootstrapOk && !cookieOk) {
      response.writeHead(403).end();
      return;
    }

    let html = await readFile(pagePath, 'utf8');
    // Every authenticated HTML response gets the bridge: the native bootstrap
    // supplies the one-time query token, and a later reload relies on the
    // HttpOnly session cookie instead, so Android capabilities survive it.
    html = injectBridge(html);
    const body = Buffer.from(html, 'utf8');
    const headers = {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    };
    if (bootstrapOk) {
      headers['Set-Cookie'] =
        `${SESSION_COOKIE}=${sessionValue}; Path=/; HttpOnly; SameSite=Strict`;
    }
    response.writeHead(200, headers);
    if (request.method === 'HEAD') {
      response.end();
      return;
    }
    response.end(body);
  }

  async function serveBridge(request, response) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    const body = await readFile(bridgePath);
    response.writeHead(200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    });
    if (request.method === 'HEAD') {
      response.end();
      return;
    }
    response.end(body);
  }

  async function serveRpc(request, response) {
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    const host = localHost(request);
    // Origin is mandatory for a POST, so an exact match rejects every other
    // page, port, scheme and DNS-rebound name.
    if (request.headers.host !== host || request.headers.origin !== `http://${host}`) {
      response.writeHead(403).end();
      return;
    }
    // The constant client header forces a CORS preflight for any cross-origin
    // attempt; no other Android app can read or forge this WebView's HttpOnly
    // cookie either. Auth is the bootstrap token or that session cookie, so a
    // reloaded page works after the one-time query token is gone.
    if (request.headers[CLIENT_HEADER] !== '1') {
      response.writeHead(403).end();
      return;
    }
    const tokenOk = matchesHex(tokenBytes, request.headers[TOKEN_HEADER]);
    const cookieOk = matchesHex(sessionBytes, readCookie(request.headers.cookie, SESSION_COOKIE));
    if (!tokenOk && !cookieOk) {
      response.writeHead(403).end();
      return;
    }
    const site = request.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') {
      response.writeHead(403).end();
      return;
    }
    if (!/^application\/json(?:\s*;|$)/i.test(String(request.headers['content-type'] ?? ''))) {
      response.writeHead(415).end();
      return;
    }

    let body;
    try {
      body = await readLimitedBody(request, maxRpcBytes);
    } catch (error) {
      if (error?.status === 413) {
        sendJson(response, 413, { ok: false, error: error.message });
        return;
      }
      throw error;
    }

    let payload;
    try {
      payload = JSON.parse(body.toString('utf8'));
    } catch {
      sendJson(response, 400, { ok: false, error: '请求格式不正确。' });
      return;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        typeof payload.method !== 'string') {
      sendJson(response, 400, { ok: false, error: '请求格式不正确。' });
      return;
    }
    const action = methods.get(payload.method);
    if (!action) {
      // Local models, transcription and translation engines are deliberately
      // absent from Android; an unknown method is a client error, never a
      // hidden route into the desktop engine.
      sendJson(response, 400, { ok: false, error: '安卓客户端不支持此功能。' });
      return;
    }

    try {
      const result = await action(payload.params);
      sendJson(response, 200, { ok: true, result });
    } catch (error) {
      const message = error instanceof Error && error.message
        ? error.message
        : '安卓客户端请求失败。';
      sendJson(response, 200, { ok: false, error: message });
    }
  }

  async function handle(request, response, url) {
    if (url.pathname === '/android/ready') {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET' }).end();
        return true;
      }
      const body = Buffer.from(readyDigest, 'ascii');
      response.writeHead(200, {
        'Content-Type': 'text/plain; charset=us-ascii',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      response.end(body);
      return true;
    }
    if (url.pathname === '/android/bridge.js') {
      await serveBridge(request, response);
      return true;
    }
    if (url.pathname === '/android/rpc') {
      await serveRpc(request, response);
      return true;
    }
    if (url.pathname === '/android' || url.pathname.startsWith('/android/')) {
      response.writeHead(404).end();
      return true;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      await serveAppPage(request, response, url, { bootstrapAllowed: url.pathname === '/' });
      return true;
    }
    return false;
  }

  function allow(request, url) {
    if (request.headers.host !== localHost(request)) return false;
    // Podcast feed/subtitle proxying and locally downloaded audio are
    // same-origin only. The scoped HttpOnly cookie is set by the bootstrap
    // page, so another local caller cannot read it and a cross-site page
    // cannot send it.
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/desktop-audio/')) {
      if (!sameOriginPageRequest(request)) return false;
      if (!matchesHex(sessionBytes, readCookie(request.headers.cookie, SESSION_COOKIE))) return false;
    }
    return true;
  }

  const server = createListeningServer({
    android: { handle, allow },
    resolveDesktopAudio: pathname => episodeAudio.resolveRequest(pathname),
  });

  async function close() {
    transcriptAudio.close();
    await new Promise((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    await episodeAudio.close();
    if (typeof downloadsService.close === 'function') await downloadsService.close();
  }

  return { server, library, safeStorage, episodeAudio, readyDigest, pagePath, bridgePath, close };
}

async function main(argv) {
  const [dataDir, token, key] = argv;
  await mkdir(dataDir, { recursive: true });
  const appInfo = await loadAndroidAppInfo();
  const host = createAndroidHost({ dataDir, token, key, appInfo });
  host.server.on('error', (error) => {
    console.error(`écoute Android host failed: ${error?.code ?? 'unknown error'}`);
    process.exitCode = 1;
    process.exit(1);
  });
  host.server.listen(HOST_PORT, HOST_ADDRESS, () => {
    console.log(`écoute Android host listening on http://${HOST_ADDRESS}:${HOST_PORT}`);
  });
  const shutdown = () => {
    host.close().catch(() => undefined).finally(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

/**
 * Node's ESM entry point is the module the runtime started, not the path the
 * native launcher passed. Android exposes one data partition under both
 * /data/user/0 and /data/data, so a raw argv comparison can silently skip
 * startup. Node 24.20 reports this directly; Node 22 falls back to comparing
 * resolved real paths.
 */
function runningAsEntryPoint() {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  if (typeof process.argv[1] !== 'string' || !process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (runningAsEntryPoint()) {
  main(process.argv.slice(2)).catch((error) => {
    // Never echo the token or key; only the failure class is useful to native.
    console.error(`écoute Android host could not start: ${error?.message ?? 'invalid arguments'}`);
    process.exit(1);
  });
}
