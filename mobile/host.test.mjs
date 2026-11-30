import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { ANDROID_ABIS } from '../lib/updates.mjs';
import { createAndroidHost, createAndroidSafeStorage, loadAndroidAppInfo } from './host.mjs';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function request(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (incoming) => {
      const chunks = [];
      incoming.on('data', chunk => chunks.push(chunk));
      incoming.on('end', () => resolve({
        status: incoming.statusCode,
        headers: incoming.headers,
        body: Buffer.concat(chunks),
      }));
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

function cookieFrom(response) {
  const header = response.headers['set-cookie'];
  const value = Array.isArray(header) ? header[0] : header;
  return value ? value.split(';')[0] : '';
}

async function startHost(t, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ecoute-android-'));
  const token = randomBytes(32).toString('hex');
  const key = randomBytes(32).toString('hex');
  const host = createAndroidHost({ dataDir, token, key, maxRpcBytes: 64 * 1024, ...options });
  await new Promise((resolve, reject) => {
    host.server.once('error', reject);
    host.server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await host.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { host, dataDir, token, key, port: host.server.address().port };
}

function postRpc(port, token, method, params, headers = {}) {
  const allHeaders = {
    'Content-Type': 'application/json',
    Origin: `http://127.0.0.1:${port}`,
    'X-Ecoute-Android-Client': '1',
    ...headers,
  };
  if (token) allHeaders['X-Ecoute-Android'] = token;
  return request(port, {
    method: 'POST',
    path: '/android/rpc',
    headers: allHeaders,
    body: JSON.stringify({ method, params }),
  });
}

async function rpcOk(port, token, method, params) {
  const response = await postRpc(port, token, method, params);
  const payload = JSON.parse(response.body.toString('utf8'));
  assert.equal(response.status, 200, `${method} HTTP status`);
  assert.equal(payload.ok, true, `${method} should succeed: ${payload.error ?? ''}`);
  return payload.result;
}

async function bootstrap(port, token) {
  const response = await request(port, { path: `/?androidSession=${token}` });
  return { response, cookie: cookieFrom(response) };
}

test('ready endpoint proves possession without revealing the token', async (t) => {
  const { token, port } = await startHost(t);
  const response = await request(port, { path: '/android/ready' });
  assert.equal(response.status, 200);
  assert.match(String(response.headers['content-type']), /^text\/plain/);
  assert.equal(response.body.toString('ascii'), sha256(token));
  assert.notEqual(response.body.toString('ascii'), token);

  const rejected = await request(port, { method: 'POST', path: '/android/ready' });
  assert.equal(rejected.status, 405);
});

test('bootstrap injects the bridge before app.js and scopes a cookie', async (t) => {
  const { token, key, port } = await startHost(t);
  const { response, cookie } = await bootstrap(port, token);
  assert.equal(response.status, 200);
  assert.match(String(response.headers['content-type']), /^text\/html/);
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.match(String(response.headers['content-security-policy']), /script-src 'self'/);
  assert.match(String(response.headers['content-security-policy']), /frame-ancestors 'none'/);
  assert.match(String(response.headers['content-security-policy']), /object-src 'none'/);

  const html = response.body.toString('utf8');
  const bridgeAt = html.indexOf('<script src="/android/bridge.js" defer></script>');
  const appAt = html.indexOf('<script src="./app.js" defer></script>');
  assert.ok(bridgeAt >= 0, 'bridge script tag is injected');
  assert.ok(appAt > bridgeAt, 'bridge runs before the app');
  assert.ok(!html.includes(token), 'page HTML never embeds the token');
  assert.ok(!html.includes(key), 'page HTML never embeds the key');

  const setCookie = String(response.headers['set-cookie']);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.ok(cookie.startsWith('ecoute_android_session='));
  assert.ok(!cookie.includes(token));

  const wrong = await request(port, { path: `/?androidSession=${'b'.repeat(64)}` });
  assert.equal(wrong.status, 403);

  const missing = await request(port, { path: '/' });
  assert.equal(missing.status, 403);

  const reloaded = await request(port, { path: '/', headers: { Cookie: cookie } });
  assert.equal(reloaded.status, 200);
  const reloadedHtml = reloaded.body.toString('utf8');
  assert.ok(reloadedHtml.includes('<script src="/android/bridge.js" defer></script>'),
    'an authenticated reload keeps the bridge');
  assert.ok(reloadedHtml.indexOf('/android/bridge.js') < reloadedHtml.indexOf('./app.js'));
  assert.ok(!reloadedHtml.includes(token), 'a reload never re-embeds the bootstrap token');

  const direct = await request(port, { path: '/index.html' });
  assert.equal(direct.status, 403);
  const directWithCookie = await request(port, { path: '/index.html', headers: { Cookie: cookie } });
  assert.equal(directWithCookie.status, 200);
  assert.ok(directWithCookie.body.toString('utf8').includes('/android/bridge.js'));
});

test('an authenticated reload authenticates RPC with the session cookie only', async (t) => {
  const { token, port } = await startHost(t);
  const { cookie } = await bootstrap(port, token);

  // No bootstrap token is available after the native query is stripped; the
  // HttpOnly cookie plus exact Origin/Host and the constant client header is
  // the reload contract.
  const cookieOnly = await postRpc(port, null, 'getTranscript', 'demo:reload', { Cookie: cookie });
  assert.equal(cookieOnly.status, 200);
  assert.deepEqual(JSON.parse(cookieOnly.body.toString('utf8')), { ok: true, result: null });

  const wrongOrigin = await postRpc(port, null, 'getTranscript', 'demo:reload', {
    Cookie: cookie,
    Origin: 'http://evil.example',
  });
  assert.equal(wrongOrigin.status, 403);

  const nullOrigin = await postRpc(port, null, 'getTranscript', 'demo:reload', {
    Cookie: cookie,
    Origin: 'null',
  });
  assert.equal(nullOrigin.status, 403);

  const crossSiteFetch = await postRpc(port, null, 'getTranscript', 'demo:reload', {
    Cookie: cookie,
    'Sec-Fetch-Site': 'cross-site',
  });
  assert.equal(crossSiteFetch.status, 403);

  const noClientHeader = await request(port, {
    method: 'POST',
    path: '/android/rpc',
    headers: {
      'Content-Type': 'application/json',
      Origin: `http://127.0.0.1:${port}`,
      Cookie: cookie,
    },
    body: JSON.stringify({ method: 'getTranscript', params: 'demo:reload' }),
  });
  assert.equal(noClientHeader.status, 403);

  // A cross-origin browser form/simple request cannot add the constant header
  // and must never reach the JSON handler.
  const browserSimple = await request(port, {
    method: 'POST',
    path: '/android/rpc',
    headers: {
      'Content-Type': 'text/plain;charset=UTF-8',
      Origin: 'http://evil.example',
      Cookie: cookie,
    },
    body: JSON.stringify({ method: 'getTranscript', params: 'demo:reload' }),
  });
  assert.equal(browserSimple.status, 403);
});

test('bridge script is public, deferred and contains no credential', async (t) => {
  const { token, key, port } = await startHost(t);
  const response = await request(port, { path: '/android/bridge.js' });
  assert.equal(response.status, 200);
  assert.match(String(response.headers['content-type']), /^text\/javascript/);
  assert.match(String(response.headers['cache-control']), /no-store/);
  const script = response.body.toString('utf8');
  assert.match(script, /window\.ecouteAndroid/);
  assert.match(script, /history\.replaceState/);
  assert.match(script, /listDownloadedPodcasts/);
  assert.match(script, /downloadPodcast/);
  assert.match(script, /getUpdateInfo/);
  assert.match(script, /checkForUpdates/);
  assert.ok(!script.includes(token));
  assert.ok(!script.includes(key));
  for (const engine of ['transcribe', 'downloadModel', 'translateTranscript', 'translationModels']) {
    assert.ok(!script.includes(engine), `bridge must not expose ${engine}`);
  }
});

test('bridge initializes on reload and strips only the session query', async () => {
  const source = await readFile(new URL('./bridge.js', import.meta.url), 'utf8');
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, ...options });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: 'ok' }) };
  };

  const reloadWindow = {
    location: { search: '', pathname: '/', hash: '#/today' },
    history: {
      state: { marker: 'same' },
      replaceState() {
        throw new Error('a reload has no bootstrap query to strip');
      },
    },
  };
  runInNewContext(source, { window: reloadWindow, URLSearchParams, fetch });
  assert.equal(typeof reloadWindow.ecouteAndroid, 'object');
  assert.equal(typeof reloadWindow.ecouteAndroid.listDownloadedPodcasts, 'function');

  const result = await reloadWindow.ecouteAndroid.getTranscript('demo:reload');
  assert.equal(result, 'ok');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/android/rpc');
  assert.equal(calls[0].credentials, 'same-origin');
  assert.equal(calls[0].headers['X-Ecoute-Android-Client'], '1');
  assert.equal(calls[0].headers['X-Ecoute-Android'], undefined);

  const token = 'c'.repeat(64);
  const bootstrapWindow = {
    location: { search: `?androidSession=${token}&x=1`, pathname: '/', hash: '#/today' },
    history: {
      state: { marker: 'bootstrap' },
      replaceState(state, _title, url) {
        this.replaced = { state, url };
      },
    },
  };
  runInNewContext(source, { window: bootstrapWindow, URLSearchParams, fetch });
  assert.deepEqual(bootstrapWindow.history.replaced, {
    state: { marker: 'bootstrap' },
    url: '/?x=1#/today',
  });
  await bootstrapWindow.ecouteAndroid.getWebdavSettings();
  assert.equal(calls.at(-1).headers['X-Ecoute-Android'], token);
});

test('downloaded podcasts are listed and requested through the shared service', async (t) => {
  const listed = [
    { id: 'feed:one', title: 'Premier épisode' },
    { id: 'feed:two', title: 'Deuxième épisode' },
  ];
  const requested = [];
  let closed = false;
  const downloads = {
    async list() {
      return listed;
    },
    async download(episode) {
      requested.push(episode);
      return { id: episode.id, status: 'ready' };
    },
    async close() {
      closed = true;
    },
  };
  const { token, port, host } = await startHost(t, { downloads });

  const list = await rpcOk(port, token, 'listDownloadedPodcasts');
  assert.deepEqual(list, listed);

  const downloaded = await rpcOk(port, token, 'downloadPodcast', {
    id: 'feed:one',
    title: 'Premier épisode',
    audioUrl: 'https://example.test/one.mp3',
  });
  assert.deepEqual(downloaded, { id: 'feed:one', status: 'ready' });
  assert.equal(requested.length, 1);
  assert.equal(requested[0].audioUrl, 'https://example.test/one.mp3');

  await host.close();
  assert.equal(closed, true);
});

test('version and update checks use the injected fetch, not the real network', async (t) => {
  const abi = ANDROID_ABIS[process.arch];
  const asset = `Ecoute-0.2.0-Android${abi ? `-${abi}` : ''}.apk`;
  const payload = {
    tag_name: 'v0.2.0-build.3',
    draft: false,
    prerelease: false,
    assets: [
      { name: 'Ecoute-0.2.0-Android.apk', state: 'uploaded', size: 4096 },
      ...Object.values(ANDROID_ABIS).map(name => ({ name: `Ecoute-0.2.0-Android-${name}.apk`, state: 'uploaded', size: 4096 })),
    ],
  };
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, json: async () => payload };
  };
  const { token, port } = await startHost(t, {
    appInfo: { version: '0.2.0', build: 2 },
    fetchImpl,
  });

  assert.deepEqual(await rpcOk(port, token, 'getUpdateInfo'), { version: '0.2.0', build: 2 });

  const result = await rpcOk(port, token, 'checkForUpdates');
  assert.deepEqual(result.current, { version: '0.2.0', build: 2 });
  assert.equal(result.updateAvailable, true);
  assert.equal(result.latest.version, '0.2.0');
  assert.equal(result.latest.build, 3);
  assert.equal(result.latest.tag, 'v0.2.0-build.3');
  assert.equal(result.latest.releaseUrl,
    'https://github.com/dinayuil/french-listening/releases/tag/v0.2.0-build.3');
  assert.equal(result.latest.downloadUrl,
    `https://github.com/dinayuil/french-listening/releases/download/v0.2.0-build.3/${asset}`);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url,
    'https://api.github.com/repos/dinayuil/french-listening/releases/latest');
  assert.equal(calls[0].options.credentials, 'omit');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.headers.Authorization, undefined);
});

test('an unknown local build reports null and does not nag on the same version', async (t) => {
  const payload = {
    tag_name: 'v0.2.0-build.3',
    draft: false,
    prerelease: false,
    assets: [
      { name: 'Ecoute-0.2.0-Android.apk', state: 'uploaded', size: 4096 },
    ],
  };
  const { token, port } = await startHost(t, {
    appInfo: { version: '0.2.0', build: null },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => payload }),
  });

  assert.deepEqual(await rpcOk(port, token, 'getUpdateInfo'), { version: '0.2.0', build: null });
  const result = await rpcOk(port, token, 'checkForUpdates');
  assert.deepEqual(result.current, { version: '0.2.0', build: null });
  assert.equal(result.updateAvailable, false);
  assert.equal(result.latest.build, 3);
});

test('loadAndroidAppInfo reads the staged manifest and optional build-info', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ecoute-android-info-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manifestPath = join(directory, 'package.json');
  const buildInfoPath = join(directory, 'build-info.json');
  await writeFile(manifestPath, JSON.stringify({ version: '0.2.0' }));

  assert.deepEqual(await loadAndroidAppInfo({ manifestPath, buildInfoPath }),
    { version: '0.2.0', build: null });

  await writeFile(buildInfoPath, JSON.stringify({ build: 42 }));
  assert.deepEqual(await loadAndroidAppInfo({ manifestPath, buildInfoPath }),
    { version: '0.2.0', build: 42 });

  await writeFile(buildInfoPath, JSON.stringify({ build: '43' }));
  assert.deepEqual(await loadAndroidAppInfo({ manifestPath, buildInfoPath }),
    { version: '0.2.0', build: 43 });

  await writeFile(buildInfoPath, JSON.stringify({ build: 0 }));
  assert.deepEqual(await loadAndroidAppInfo({ manifestPath, buildInfoPath }),
    { version: '0.2.0', build: null });

  await writeFile(buildInfoPath, '{not json');
  assert.deepEqual(await loadAndroidAppInfo({ manifestPath, buildInfoPath }),
    { version: '0.2.0', build: null });

  await rm(manifestPath);
  assert.deepEqual(await loadAndroidAppInfo({ manifestPath, buildInfoPath }),
    { version: null, build: null });
});

test('RPC rejects wrong token, origin, host, method and oversize bodies', async (t) => {
  const { token, port } = await startHost(t);
  const { cookie } = await bootstrap(port, token);

  const noToken = await postRpc(port, null, 'getWebdavSettings');
  assert.equal(noToken.status, 403);

  const wrongToken = await postRpc(port, 'b'.repeat(64), 'getWebdavSettings');
  assert.equal(wrongToken.status, 403);

  const missingOrigin = await postRpc(port, token, 'getWebdavSettings', undefined, { Origin: '' });
  assert.equal(missingOrigin.status, 403);

  const wrongOrigin = await postRpc(port, token, 'getWebdavSettings', undefined, { Origin: 'http://evil.example' });
  assert.equal(wrongOrigin.status, 403);

  const wrongHost = await postRpc(port, token, 'getWebdavSettings', undefined, { Host: `localhost:${port}` });
  assert.equal(wrongHost.status, 403);

  const crossSite = await postRpc(port, token, 'getWebdavSettings', undefined, { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(crossSite.status, 403);

  const wrongMethod = await request(port, {
    method: 'GET',
    path: '/android/rpc',
    headers: { Origin: `http://127.0.0.1:${port}`, 'X-Ecoute-Android': token },
  });
  assert.equal(wrongMethod.status, 405);

  const wrongType = await postRpc(port, token, 'getWebdavSettings', undefined, { 'Content-Type': 'text/plain' });
  assert.equal(wrongType.status, 415);

  // Prove the cookie-only contract authenticates before the body limit runs.
  const smallCookieRequest = await postRpc(port, null, 'getWebdavSettings', undefined, { Cookie: cookie });
  assert.equal(smallCookieRequest.status, 200);

  const anonymousOversized = await request(port, {
    method: 'POST',
    path: '/android/rpc',
    headers: {
      'Content-Type': 'application/json',
      Origin: `http://127.0.0.1:${port}`,
      'X-Ecoute-Android-Client': '1',
    },
    body: 'x'.repeat(64 * 1024 + 1),
  });
  assert.equal(anonymousOversized.status, 403);

  const oversized = await request(port, {
    method: 'POST',
    path: '/android/rpc',
    headers: {
      'Content-Type': 'application/json',
      Origin: `http://127.0.0.1:${port}`,
      'X-Ecoute-Android-Client': '1',
      Cookie: cookie,
    },
    body: 'x'.repeat(64 * 1024 + 1),
  });
  assert.equal(oversized.status, 413);
});

test('RPC exposes only the shared library surface, never a local engine', async (t) => {
  const { token, port } = await startHost(t);
  const desktopOnly = [
    'models', 'downloadModel', 'transcribe', 'cancelTranscription',
    'translationModels', 'downloadTranslationModel', 'translateTranscript',
    'cancelTranslation', 'discardAudioSnapshot',
  ];
  for (const method of desktopOnly) {
    const response = await postRpc(port, token, method);
    assert.equal(response.status, 400, `${method} must not be routed`);
    const payload = JSON.parse(response.body.toString('utf8'));
    assert.equal(payload.ok, false);
  }

  const unknown = await postRpc(port, token, '__proto__');
  assert.equal(unknown.status, 400);
});

test('transcripts and bilingual translations persist through the RPC', async (t) => {
  const { token, port, dataDir } = await startHost(t);
  const id = 'demo:android-bilingual';

  assert.equal(await rpcOk(port, token, 'getTranscript', id), null);

  const saved = await rpcOk(port, token, 'saveTranscript', {
    id,
    title: 'Une nouvelle vie',
    source: 'https://example.test/ep.mp3',
    text: 'Bonjour le monde.',
  });
  assert.match(saved.revision, /^[0-9a-f]{64}$/);
  assert.equal(saved.text, 'Bonjour le monde.');

  const fetched = await rpcOk(port, token, 'getTranscript', id);
  assert.equal(fetched.text, 'Bonjour le monde.');
  assert.equal(fetched.revision, saved.revision);

  const updated = await rpcOk(port, token, 'updateTranscript', {
    id,
    revision: saved.revision,
    translation: {
      blocks: [{ start: 0, end: 2, text: '你好，世界。' }],
      needsReview: false,
    },
  });
  assert.match(updated.revision, /^[0-9a-f]{64}$/);
  assert.notEqual(updated.revision, saved.revision);
  assert.equal(updated.text, 'Bonjour le monde.');
  assert.equal(updated.translation.blocks[0].text, '你好，世界。');

  const reread = await rpcOk(port, token, 'getTranscript', id);
  assert.equal(reread.translation.blocks[0].start, 0);
  assert.equal(reread.translation.blocks[0].text, '你好，世界。');

  const stale = await postRpc(port, token, 'updateTranscript', {
    id,
    revision: saved.revision,
    text: 'Salut.',
  });
  const stalePayload = JSON.parse(stale.body.toString('utf8'));
  assert.equal(stale.status, 200);
  assert.equal(stalePayload.ok, false);
  assert.match(stalePayload.error, /版本|重新/);

  const stored = await readFile(join(dataDir, 'transcripts', `${sha256(id)}.json`), 'utf8');
  assert.match(stored, /"translation"/);
  assert.match(stored, /你好，世界。/);
});

test('translationParagraphs groups source text without loading a model', async (t) => {
  const { token, port } = await startHost(t);
  const blocks = await rpcOk(port, token, 'translationParagraphs', {
    cues: [
      { start: 0, end: 4, text: 'Le samedi matin, Camille entraîne son frère dans une petite librairie de quartier.' },
      { start: 4, end: 9, text: 'Sur une table, des livres d’occasion attendent de nouveaux lecteurs.' },
    ],
    paragraphs: [],
  });
  assert.ok(Array.isArray(blocks));
  assert.ok(blocks.length >= 1);
  assert.ok(blocks.every(block => typeof block.text === 'string' && typeof block.start === 'number'));

  const textBlocks = await rpcOk(port, token, 'translationParagraphs', {
    cues: [],
    paragraphs: ['Bonjour.', 'Merci beaucoup.'],
  });
  assert.equal(textBlocks.length, 2);
  assert.equal(textBlocks[0].start, null);
  assert.equal(textBlocks[1].text, 'Merci beaucoup.');
});

test('WebDAV settings encrypt the password and reuse the library protocol', async (t) => {
  const { token, port, dataDir } = await startHost(t);
  const seen = [];
  const dav = createServer((request, response) => {
    seen.push(request.headers.authorization);
    response.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    response.end('<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"></D:multistatus>');
  });
  await new Promise((resolve, reject) => {
    dav.once('error', reject);
    dav.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    dav.closeAllConnections?.();
    await new Promise(resolve => dav.close(resolve));
  });

  const davUrl = `http://127.0.0.1:${dav.address().port}/root/`;
  const settings = await rpcOk(port, token, 'setWebdavSettings', {
    url: davUrl,
    username: 'alice',
    password: 'dav-secret-value',
    enabled: true,
  });
  assert.deepEqual(settings, { url: davUrl, username: 'alice', hasPassword: true, enabled: true });

  const stored = await readFile(join(dataDir, 'webdav.json'), 'utf8');
  assert.ok(!stored.includes('dav-secret-value'), 'password never lands in plaintext');

  const fetched = await rpcOk(port, token, 'getWebdavSettings');
  assert.equal(fetched.hasPassword, true);
  assert.equal(fetched.url, davUrl);

  const kept = await rpcOk(port, token, 'setWebdavSettings', { enabled: false });
  assert.equal(kept.hasPassword, true);

  const connected = await rpcOk(port, token, 'testWebdav');
  assert.deepEqual(connected, { connected: true });
  assert.equal(
    seen.at(-1),
    `Basic ${Buffer.from('alice:dav-secret-value').toString('base64')}`,
  );

  const cleared = await rpcOk(port, token, 'setWebdavSettings', { password: null });
  assert.equal(cleared.hasPassword, false);
});

test('safeStorage uses a fresh GCM IV and rejects a wrong key', () => {
  const key = randomBytes(32);
  const storage = createAndroidSafeStorage(key);
  const first = storage.encryptString('one secret');
  const second = storage.encryptString('one secret');
  assert.ok(Buffer.isBuffer(first));
  assert.ok(!first.equals(second), 'every encryption uses a fresh IV');
  assert.equal(storage.decryptString(first), 'one secret');
  assert.equal(storage.decryptString(second), 'one secret');

  const wrongKey = createAndroidSafeStorage(randomBytes(32));
  assert.throws(() => wrongKey.decryptString(first));
  assert.throws(() => storage.decryptString(Buffer.alloc(8)));
});

test('podcast routes require the bootstrap cookie; static media keeps Range', async (t) => {
  const { token, port } = await startHost(t);
  const { cookie } = await bootstrap(port, token);

  const anonymousFeed = await request(port, { path: '/api/feed?url=' });
  assert.equal(anonymousFeed.status, 403);

  const feed = await request(port, { path: '/api/feed?url=', headers: { Cookie: cookie } });
  assert.equal(feed.status, 400);
  assert.match(JSON.parse(feed.body.toString('utf8')).error, /RSS|地址|url/i);

  const crossOrigin = await request(port, {
    path: '/api/feed?url=',
    headers: { Cookie: cookie, Origin: 'http://evil.example' },
  });
  assert.equal(crossOrigin.status, 403);

  const crossSite = await request(port, {
    path: '/api/feed?url=',
    headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);

  const transcript = await request(port, { path: '/api/transcript?url=', headers: { Cookie: cookie } });
  assert.equal(transcript.status, 400);

  const asset = await request(port, { path: '/app.js' });
  assert.equal(asset.status, 200);
  assert.match(String(asset.headers['content-type']), /^text\/javascript/);

  const audioPath = `/desktop-audio/${'a'.repeat(32)}`;
  const anonymousAudio = await request(port, { path: audioPath });
  assert.equal(anonymousAudio.status, 403);
  const unknownAudio = await request(port, { path: audioPath, headers: { Cookie: cookie } });
  assert.equal(unknownAudio.status, 404);

  const range = await request(port, {
    path: '/demo-fr.mp3',
    headers: { Range: 'bytes=0-99' },
  });
  assert.equal(range.status, 206);
  assert.equal(range.body.length, 100);
  assert.match(String(range.headers['content-range']), /^bytes 0-99\/\d+$/);
  assert.equal(range.headers['accept-ranges'], 'bytes');
});

test('importing the host stays inert', async () => {
  const hostUrl = new URL('./host.mjs', import.meta.url).href;
  const child = spawn(process.execPath, [
    '--input-type=module',
    '-e',
    `await import(${JSON.stringify(hostUrl)}); console.log('IMPORTED_OK');`,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const code = await new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', resolveExit);
  });
  assert.equal(code, 0, stderr);
  assert.match(stdout, /IMPORTED_OK/);
  assert.doesNotMatch(stdout + stderr, /listening on/);
});

test('a symlinked entry path still starts the native host', async (t) => {
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const tempRoot = await mkdtemp(join(tmpdir(), 'ecoute-android-link-'));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const linkPath = join(tempRoot, 'repo');
  try {
    await symlink(repoRoot, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`symlinks are unavailable here: ${error.code ?? 'unknown'}`);
    return;
  }

  const portFree = await new Promise((resolveProbe) => {
    const probe = createServer();
    probe.once('error', () => resolveProbe(false));
    probe.listen(43973, '127.0.0.1', () => probe.close(() => resolveProbe(true)));
  });
  if (!portFree) {
    t.skip('the fixed loopback port is already in use');
    return;
  }

  const dataDir = join(tempRoot, 'data');
  const token = randomBytes(32).toString('hex');
  const key = randomBytes(32).toString('hex');
  // The launcher path is the symlink, while Node's module URL resolves the
  // real path. This is Android's /data/user/0 versus /data/data mismatch.
  const child = spawn(process.execPath, [
    join(linkPath, 'mobile', 'host.mjs'),
    dataDir,
    token,
    key,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const exited = new Promise(resolveExit => child.once('exit', resolveExit));
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
  });

  await new Promise((resolveReady, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`host did not become ready; output: ${output}`)),
      20000,
    );
    const check = () => {
      if (!output.includes('listening on')) return;
      clearTimeout(timer);
      resolveReady();
    };
    child.stdout.on('data', check);
    child.stderr.on('data', check);
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`host exited ${code} before listening; output: ${output}`));
    });
  });

  const ready = await request(43973, { path: '/android/ready' });
  assert.equal(ready.status, 200);
  assert.equal(ready.body.toString('ascii'), sha256(token));
});
