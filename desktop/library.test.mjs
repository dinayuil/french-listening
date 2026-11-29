import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createTranscriptLibrary } from './library.mjs';

const SECRET = 'correct horse battery staple';
const BASIC = `Basic ${Buffer.from(`alice:${SECRET}`).toString('base64')}`;

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function record({ id, title = 'Episode', source = 'https://example.test/ep.mp3', text, savedAt }) {
  const payload = { v: 1, id, title, source, text, savedAt };
  return { ...payload, digest: sha256(JSON.stringify(payload)) };
}

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString(value) {
      return Buffer.from(`protected:${value}`, 'utf8');
    },
    decryptString(value) {
      const text = Buffer.from(value).toString('utf8');
      if (!text.startsWith('protected:')) throw new Error('bad ciphertext');
      return text.slice('protected:'.length);
    },
  };
}

function escapeXml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function davXml(entries) {
  const responses = entries.map(entry => {
    const resource = entry.collection
      ? '<D:resourcetype><D:collection/></D:resourcetype>'
      : `<D:resourcetype/><D:getcontentlength>${entry.size ?? 0}</D:getcontentlength>`;
    return '<D:response>' +
      `<D:href>${escapeXml(entry.href)}</D:href>` +
      `<D:propstat><D:prop>${resource}</D:prop>` +
      '<D:status>HTTP/1.1 200 OK</D:status></D:propstat>' +
      '</D:response>';
  }).join('');
  return '<?xml version="1.0" encoding="utf-8"?>' +
    `<D:multistatus xmlns:D="DAV:">${responses}</D:multistatus>`;
}

async function readRequest(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function startFakeDav({ requireAuth = false } = {}) {
  const files = new Map();
  const collections = new Set(['/dav/']);
  const faults = { PUT: 0, MKCOL: 0, PROPFIND: 0 };
  const requests = [];
  const mkcols = [];
  let puts = 0;
  let unauthorized = 0;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fake.local');
    const path = url.pathname;
    requests.push(`${request.method} ${path}`);
    const body = await readRequest(request);

    if (requireAuth && request.headers.authorization !== BASIC) {
      unauthorized += 1;
      response.writeHead(401).end();
      return;
    }

    if (faults[request.method] > 0) {
      faults[request.method] -= 1;
      response.writeHead(500).end('injected failure');
      return;
    }

    if (request.method === 'PROPFIND') {
      if (!collections.has(path)) {
        response.writeHead(404).end();
        return;
      }
      const depth = request.headers.depth;
      const entries = [{ href: path, collection: true }];
      if (depth === '1') {
        for (const collection of collections) {
          if (collection === path) continue;
          if (collection.startsWith(path) && !collection.slice(path.length).slice(0, -1).includes('/')) {
            entries.push({ href: collection, collection: true });
          }
        }
        for (const [file, contents] of files) {
          if (file.startsWith(path) && !file.slice(path.length).includes('/')) {
            entries.push({ href: file, collection: false, size: contents.length });
          }
        }
      }
      response.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' }).end(davXml(entries));
      return;
    }

    if (request.method === 'MKCOL') {
      mkcols.push(path);
      if (collections.has(path) || files.has(path)) {
        response.writeHead(405).end();
        return;
      }
      const parent = path.slice(0, path.lastIndexOf('/', path.length - 2) + 1);
      if (!collections.has(parent)) {
        response.writeHead(409).end();
        return;
      }
      collections.add(path);
      response.writeHead(201).end();
      return;
    }

    if (request.method === 'PUT') {
      if (request.headers['if-none-match'] === '*' && files.has(path)) {
        response.writeHead(412).end();
        return;
      }
      files.set(path, body);
      puts += 1;
      response.writeHead(201).end();
      return;
    }

    if (request.method === 'GET') {
      const contents = files.get(path);
      if (!contents) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': contents.length,
      }).end(contents);
      return;
    }

    response.writeHead(405).end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    url: `${origin}/dav/`,
    files,
    collections,
    faults,
    requests,
    mkcols,
    get puts() { return puts; },
    get unauthorized() { return unauthorized; },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ecoute-library-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function settings(client, server, enabled = true) {
  return client.setWebdavSettings({
    url: server.url,
    username: 'alice',
    password: SECRET,
    enabled,
  });
}

async function listFiles(directory) {
  const result = [];
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return result;
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await listFiles(path));
    else result.push(path);
  }
  return result;
}

test('confirmed records persist locally and settings never expose the password', async t => {
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });

  assert.deepEqual(Object.keys(client).sort(), [
    'getTranscript', 'getWebdavSettings', 'saveTranscript',
    'setWebdavSettings', 'syncTranscripts', 'testWebdav', 'updateTranscript',
  ]);
  assert.equal('saveDraft' in client, false);
  assert.equal(await client.getTranscript('missing'), null);
  // Nothing is persisted until an explicit confirmed save.
  assert.deepEqual(await readdir(dataDir), []);

  const saved = await client.saveTranscript({
    id: 'https://example.test/episode/1',
    title: 'Premier épisode',
    source: 'https://example.test/episode/1.mp3',
    text: 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nBonjour',
  });
  assert.deepEqual(await client.getTranscript(saved.id), saved);
  assert.deepEqual(Object.keys(saved).sort(), ['id', 'revision', 'savedAt', 'source', 'text', 'title']);
  assert.equal(saved.revision, record(saved).digest);
  assert.equal('translation' in saved, false, 'a French-only record keeps the v1 shape');
  assert.equal(
    JSON.parse(await readFile(join(dataDir, 'transcripts', `${sha256(saved.id)}.json`), 'utf8')).v,
    1,
  );

  assert.deepEqual(await client.getWebdavSettings(), {
    url: '', username: '', hasPassword: false, enabled: false,
  });

  const configured = await client.setWebdavSettings({
    url: 'https://dav.example.com/remote',
    username: 'alice',
    password: SECRET,
    enabled: true,
  });
  assert.deepEqual(configured, {
    url: 'https://dav.example.com/remote/',
    username: 'alice',
    hasPassword: true,
    enabled: true,
  });
  assert.equal('password' in configured, false);

  const rawSettings = await readFile(join(dataDir, 'webdav.json'), 'utf8');
  assert.equal(rawSettings.includes(SECRET), false);

  // Omitted password keeps the old one for the same server and user.
  assert.equal((await client.setWebdavSettings({
    url: 'https://dav.example.com/remote/', username: 'alice', enabled: true,
  })).hasPassword, true);

  // Explicit blank/null clears it.
  assert.equal((await client.setWebdavSettings({
    url: 'https://dav.example.com/remote/', username: 'alice', password: '', enabled: true,
  })).hasPassword, false);
  await client.setWebdavSettings({ password: SECRET });
  assert.equal((await client.setWebdavSettings({ password: null })).hasPassword, false);

  // Changing URL or username never reuses the old password.
  await client.setWebdavSettings({ password: SECRET });
  assert.equal((await client.setWebdavSettings({
    username: 'bob',
  })).hasPassword, false);
  await client.setWebdavSettings({ password: SECRET });
  assert.equal((await client.setWebdavSettings({
    url: 'https://dav.example.com/other/',
  })).hasPassword, false);

  const httpUrl = 'http://dav.example.com:8080/remote/';
  assert.equal((await client.setWebdavSettings({ url: httpUrl })).url, httpUrl);
  assert.equal((await client.getWebdavSettings()).url, httpUrl);
  assert.equal((await client.setWebdavSettings({
    url: 'http://127.0.0.1:8080/dav/', username: 'alice', enabled: false,
  })).url, 'http://127.0.0.1:8080/dav/');

  const noOsProtection = createTranscriptLibrary({
    dataDir,
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString() { throw new Error('unavailable'); },
      decryptString() { throw new Error('unavailable'); },
    },
  });
  await assert.rejects(
    noOsProtection.setWebdavSettings({ password: 'x' }),
    /credential protection is unavailable/,
  );
});

test('two clients pull each other and a repeated sync uploads nothing', async t => {
  const server = await startFakeDav({ requireAuth: true });
  t.after(() => server.close());
  const dirA = await temporaryDirectory(t);
  const dirB = await temporaryDirectory(t);
  const clientA = createTranscriptLibrary({ dataDir: dirA, safeStorage: fakeSafeStorage() });
  const clientB = createTranscriptLibrary({ dataDir: dirB, safeStorage: fakeSafeStorage() });
  await settings(clientA, server);
  await settings(clientB, server);

  assert.deepEqual(await clientA.testWebdav(), { connected: true });
  assert.deepEqual(await clientB.testWebdav(), { connected: true });

  await clientA.saveTranscript({ id: 'ep-1', title: 'One', source: 'rss', text: 'alpha' });
  await clientB.saveTranscript({ id: 'ep-2', title: 'Two', source: 'rss', text: 'beta' });

  assert.deepEqual(await clientA.syncTranscripts(), { uploaded: 1, downloaded: 0, conflicts: 0 });
  assert.deepEqual(await clientB.syncTranscripts(), { uploaded: 1, downloaded: 1, conflicts: 0 });
  assert.equal((await clientB.getTranscript('ep-1')).text, 'alpha');

  assert.deepEqual(await clientA.syncTranscripts(), { uploaded: 0, downloaded: 1, conflicts: 0 });
  assert.equal((await clientA.getTranscript('ep-2')).text, 'beta');
  assert.equal(server.files.size, 2);
  assert.equal(server.unauthorized, 0);

  const puts = server.puts;
  assert.deepEqual(await clientA.syncTranscripts(), { uploaded: 0, downloaded: 0, conflicts: 0 });
  assert.equal(server.puts, puts);

  // A transcript-only sync creates only the folders it uses and never probes
  // the retired ecoute-transcripts-v1 layout.
  assert.equal(server.collections.has('/dav/french-listening/'), true);
  assert.equal(server.collections.has('/dav/french-listening/transcripts/'), true);
  assert.equal(server.collections.has('/dav/french-listening/checkins/'), false);
  assert.equal(server.collections.has('/dav/french-listening/subscriptions/'), false);
  assert.equal(server.requests.some(line => line.includes('ecoute-transcripts-v1')), false);
});

test('conflicting revisions are preserved and the later timestamp wins', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dirA = await temporaryDirectory(t);
  const dirB = await temporaryDirectory(t);
  const clientA = createTranscriptLibrary({ dataDir: dirA, safeStorage: fakeSafeStorage() });
  const clientB = createTranscriptLibrary({ dataDir: dirB, safeStorage: fakeSafeStorage() });
  await settings(clientA, server);
  await settings(clientB, server);

  const first = await clientA.saveTranscript({ id: 'ep-shared', title: 'Shared', source: 'rss', text: 'alpha' });
  await clientA.syncTranscripts();
  await new Promise(resolve => setTimeout(resolve, 10));
  const second = await clientB.saveTranscript({ id: 'ep-shared', title: 'Shared', source: 'rss', text: 'beta' });

  assert.deepEqual(await clientB.syncTranscripts(), { uploaded: 1, downloaded: 1, conflicts: 1 });
  assert.equal((await clientB.getTranscript('ep-shared')).text, 'beta');
  // A's revision was already in the remote set, so A only downloads the newer
  // revision; the divergence itself was observed and preserved by B.
  assert.deepEqual(await clientA.syncTranscripts(), { uploaded: 0, downloaded: 1, conflicts: 0 });
  assert.equal((await clientA.getTranscript('ep-shared')).text, 'beta');
  assert.equal(server.files.size, 2);

  const firstDigest = record(first).digest;
  for (const directory of [dirA, dirB]) {
    const archive = await listFiles(join(directory, 'transcripts', 'archive'));
    assert.equal(archive.some(file => file.endsWith(`${firstDigest}.json`)), true);
  }
  assert.ok(second.savedAt > first.savedAt);
});

test('equal timestamps use the digest as a deterministic tie-break', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const savedAt = '2026-01-02T03:04:05.000Z';
  const one = record({ id: 'tie', text: 'one', savedAt });
  const two = record({ id: 'tie', text: 'two', savedAt });
  const expected = one.digest > two.digest ? one : two;
  server.files.set(`/dav/french-listening/transcripts/${one.digest}.json`, Buffer.from(JSON.stringify(one)));
  server.files.set(`/dav/french-listening/transcripts/${two.digest}.json`, Buffer.from(JSON.stringify(two)));

  for (const label of ['a', 'b']) {
    const dataDir = await temporaryDirectory(t);
    const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
    await settings(client, server);
    assert.deepEqual(await client.syncTranscripts(), { uploaded: 0, downloaded: 2, conflicts: 0 });
    assert.equal((await client.getTranscript('tie')).text, expected.text, label);
  }
});

test('an explicit sync is allowed while the enabled preference is off', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await client.setWebdavSettings({
    url: server.url, username: 'alice', password: SECRET, enabled: false,
  });
  await client.saveTranscript({ id: 'manual', title: 'Manual', source: 'rss', text: 'click' });

  assert.equal((await client.getWebdavSettings()).enabled, false);
  assert.deepEqual(await client.syncTranscripts(), { uploaded: 1, downloaded: 0, conflicts: 0 });
});

test('a failed upload leaves local data intact and retry succeeds', async t => {
  const server = await startFakeDav({ requireAuth: true });
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);
  await client.saveTranscript({ id: 'retry', title: 'Retry', source: 'rss', text: 'safe' });

  server.faults.PUT = 1;
  await assert.rejects(client.syncTranscripts(), error => {
    assert.match(error.message, /HTTP 500/);
    assert.equal(error.message.includes(SECRET), false);
    return true;
  });
  assert.equal((await client.getTranscript('retry')).text, 'safe');
  assert.equal(server.files.size, 0);

  assert.deepEqual(await client.syncTranscripts(), { uploaded: 1, downloaded: 0, conflicts: 0 });
  assert.equal(server.files.size, 1);
});

test('a missing remote folder is created and MKCOL failure retries', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await client.setWebdavSettings({ url: server.url, username: 'alice', enabled: true });
  await client.saveTranscript({ id: 'folder', title: 'Folder', source: 'rss', text: 'text' });

  server.faults.MKCOL = 1;
  await assert.rejects(client.syncTranscripts(), /MKCOL failed/);
  assert.deepEqual(await client.syncTranscripts(), { uploaded: 1, downloaded: 0, conflicts: 0 });
  assert.equal(server.collections.has('/dav/french-listening/transcripts/'), true);
});

test('malicious remote records are ignored or stored behind hashed local names', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);
  const folder = '/dav/french-listening/transcripts/';

  server.files.set(`${folder}not-a-digest.json`, Buffer.from('{}'));
  const digestMismatch = record({ id: 'bad', text: 'bad', savedAt: '2026-01-01T00:00:00.000Z' });
  const tampered = { ...digestMismatch, text: 'changed after digest' };
  server.files.set(`${folder}${digestMismatch.digest}.json`, Buffer.from(JSON.stringify(tampered)));

  const overlong = record({
    id: 'too-long', title: 'x'.repeat(5000), text: 'ok', savedAt: '2026-01-01T00:00:00.000Z',
  });
  server.files.set(`${folder}${overlong.digest}.json`, Buffer.from(JSON.stringify(overlong)));

  const traversal = record({
    id: '../../outside',
    text: 'contained',
    savedAt: '2026-01-01T00:00:00.000Z',
  });
  server.files.set(`${folder}${traversal.digest}.json`, Buffer.from(JSON.stringify(traversal)));

  server.files.set(`${folder}${'f'.repeat(64)}.json`, Buffer.alloc(9 * 1024 * 1024, 0x20));

  assert.deepEqual(await client.syncTranscripts(), { uploaded: 0, downloaded: 1, conflicts: 0 });
  assert.equal((await client.getTranscript('../../outside')).text, 'contained');

  const transcriptFiles = await listFiles(join(dataDir, 'transcripts'));
  assert.equal(transcriptFiles.every(file => file.startsWith(join(dataDir, 'transcripts'))), true);
  const stored = JSON.parse(await readFile(
    join(dataDir, 'transcripts', `${sha256('../../outside')}.json`),
    'utf8',
  ));
  assert.equal(stored.digest, traversal.digest);
  await assert.rejects(readFile(join(dataDir, 'outside')));
});

test('cross-origin redirects are refused before credentials can be forwarded', async t => {
  let targetRequests = 0;
  const target = createServer((request, response) => {
    targetRequests += 1;
    response.writeHead(200).end();
  });
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  const targetUrl = `http://127.0.0.1:${target.address().port}/dav/`;

  const source = createServer((request, response) => {
    response.writeHead(302, { Location: targetUrl }).end();
  });
  await new Promise(resolve => source.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => source.close(resolve));
    await new Promise(resolve => target.close(resolve));
  });

  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await client.setWebdavSettings({
    url: `http://127.0.0.1:${source.address().port}/dav/`,
    username: 'alice',
    password: SECRET,
  });
  await assert.rejects(client.testWebdav(), /cross-origin/);
  assert.equal(targetRequests, 0);
});

const FEED_URL = 'https://example.test/feed';
const FEED_ADDED_AT = '2026-01-01T00:00:00.000Z';

function checkinRecord(key, updatedAt, value = true) {
  return { key, updatedAt, value };
}

function subscriptionRecord(updatedAt, value) {
  return { key: FEED_URL, updatedAt, value };
}

function feedValue(name) {
  return { name, addedAt: FEED_ADDED_AT };
}

function batchFiles(server, category) {
  const prefix = `/dav/french-listening/${category}/`;
  return [...server.files.keys()].filter(file => file.startsWith(prefix));
}

test('check-ins and subscriptions merge by key, keep tombstones and never resurrect', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dirA = await temporaryDirectory(t);
  const dirB = await temporaryDirectory(t);
  const dirC = await temporaryDirectory(t);
  const clientA = createTranscriptLibrary({ dataDir: dirA, safeStorage: fakeSafeStorage() });
  const clientB = createTranscriptLibrary({ dataDir: dirB, safeStorage: fakeSafeStorage() });
  const clientC = createTranscriptLibrary({ dataDir: dirC, safeStorage: fakeSafeStorage() });
  for (const client of [clientA, clientB, clientC]) await settings(client, server);

  await clientA.saveTranscript({ id: 'ep-a', title: 'A', source: 'rss', text: 'alpha' });
  const first = await clientA.syncTranscripts({
    checkins: [checkinRecord('2026-01-01', 1000)],
    subscriptions: [subscriptionRecord(1000, feedValue('Feed'))],
  });
  assert.deepEqual({ uploaded: first.uploaded, downloaded: first.downloaded, conflicts: first.conflicts },
    { uploaded: 1, downloaded: 0, conflicts: 0 });
  assert.deepEqual(first.activity, {
    checkins: [{ key: '2026-01-01', updatedAt: 1000, value: true }],
    subscriptions: [{ key: FEED_URL, updatedAt: 1000, value: feedValue('Feed') }],
  });
  // The existing local transcript uploads to the new folder, not the old one.
  assert.equal(
    [...server.files.keys()].some(file => file.startsWith('/dav/french-listening/transcripts/')),
    true,
  );
  assert.equal(server.requests.some(line => line.includes('ecoute-transcripts-v1')), false);

  // The application collection is created first, then each applicable
  // subcollection, in order.
  assert.deepEqual(server.mkcols, [
    '/dav/french-listening/',
    '/dav/french-listening/transcripts/',
    '/dav/french-listening/checkins/',
    '/dav/french-listening/subscriptions/',
  ]);
  assert.equal(server.collections.has('/dav/french-listening/'), true);
  assert.equal(server.requests.some(line => line.includes('/dav/ecoute/')), false);

  // A second device brings its own distinct check-in and pulls the first.
  const second = await clientB.syncTranscripts({
    checkins: [checkinRecord('2026-01-02', 1100)],
    subscriptions: [],
  });
  assert.deepEqual(second.activity.checkins, [
    { key: '2026-01-01', updatedAt: 1000, value: true },
    { key: '2026-01-02', updatedAt: 1100, value: true },
  ]);
  assert.deepEqual(second.activity.subscriptions,
    [{ key: FEED_URL, updatedAt: 1000, value: feedValue('Feed') }]);
  assert.equal(second.downloaded, 1);

  // Edit, then remove: tombstones are canonical merged records.
  await clientB.syncTranscripts({
    checkins: [], subscriptions: [subscriptionRecord(2000, feedValue('Renamed'))],
  });
  const removed = await clientB.syncTranscripts({
    checkins: [], subscriptions: [subscriptionRecord(3000, null)],
  });
  assert.deepEqual(removed.activity.subscriptions,
    [{ key: FEED_URL, updatedAt: 3000, value: null }]);
  assert.equal(batchFiles(server, 'subscriptions').length, 3);
  assert.equal(batchFiles(server, 'checkins').length, 2);

  // An older offline copy cannot resurrect the removed subscription, and it
  // does not write a redundant batch.
  const stale = await clientA.syncTranscripts({
    checkins: [checkinRecord('2026-01-01', 1000)],
    subscriptions: [subscriptionRecord(1000, feedValue('Feed'))],
  });
  assert.deepEqual(stale.activity.subscriptions,
    [{ key: FEED_URL, updatedAt: 3000, value: null }]);
  assert.deepEqual(stale.activity.checkins, [
    { key: '2026-01-01', updatedAt: 1000, value: true },
    { key: '2026-01-02', updatedAt: 1100, value: true },
  ]);
  assert.equal(batchFiles(server, 'subscriptions').length, 3);
  assert.equal(batchFiles(server, 'checkins').length, 2);

  // Removing one check-in does not disturb the other.
  const checkinRemoved = await clientB.syncTranscripts({
    checkins: [checkinRecord('2026-01-01', 1000), checkinRecord('2026-01-02', 4000, null)],
    subscriptions: [],
  });
  assert.deepEqual(checkinRemoved.activity.checkins, [
    { key: '2026-01-01', updatedAt: 1000, value: true },
    { key: '2026-01-02', updatedAt: 4000, value: null },
  ]);

  // A fresh device sees the tombstones, and keys that never existed stay absent.
  const fresh = await clientC.syncTranscripts({ checkins: [], subscriptions: [] });
  assert.deepEqual(fresh.activity, {
    checkins: [
      { key: '2026-01-01', updatedAt: 1000, value: true },
      { key: '2026-01-02', updatedAt: 4000, value: null },
    ],
    subscriptions: [{ key: FEED_URL, updatedAt: 3000, value: null }],
  });
  assert.equal(fresh.uploaded, 0);
  assert.equal(batchFiles(server, 'subscriptions').length, 3);
  assert.equal(batchFiles(server, 'checkins').length, 3);

  // The retired ecoute-transcripts-v1 layout was never requested.
  assert.equal(server.requests.some(line => line.includes('ecoute-transcripts-v1')), false);
});

test('equal updatedAt picks the tombstone, then the canonical value order', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dirA = await temporaryDirectory(t);
  const dirB = await temporaryDirectory(t);
  const dirC = await temporaryDirectory(t);
  const clientA = createTranscriptLibrary({ dataDir: dirA, safeStorage: fakeSafeStorage() });
  const clientB = createTranscriptLibrary({ dataDir: dirB, safeStorage: fakeSafeStorage() });
  const clientC = createTranscriptLibrary({ dataDir: dirC, safeStorage: fakeSafeStorage() });
  for (const client of [clientA, clientB, clientC]) await settings(client, server);

  await clientA.syncTranscripts({
    checkins: [], subscriptions: [subscriptionRecord(5000, feedValue('Alpha'))],
  });
  const beta = await clientB.syncTranscripts({
    checkins: [], subscriptions: [subscriptionRecord(5000, feedValue('Beta'))],
  });
  // Both records share updatedAt, so the canonical value's JSON string decides;
  // "Beta" sorts after "Alpha".
  assert.deepEqual(beta.activity.subscriptions,
    [{ key: FEED_URL, updatedAt: 5000, value: feedValue('Beta') }]);
  // The losing value is retained as its own immutable batch.
  assert.equal(batchFiles(server, 'subscriptions').length, 2);

  const tombstone = await clientA.syncTranscripts({
    checkins: [], subscriptions: [subscriptionRecord(5000, null)],
  });
  assert.deepEqual(tombstone.activity.subscriptions,
    [{ key: FEED_URL, updatedAt: 5000, value: null }]);

  const fresh = await clientC.syncTranscripts({ checkins: [], subscriptions: [] });
  assert.deepEqual(fresh.activity.subscriptions,
    [{ key: FEED_URL, updatedAt: 5000, value: null }]);
});

test('the parsed batch cache is scoped to the configured account', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);

  const checkinGets = () => server.requests
    .filter(line => line.startsWith('GET /dav/french-listening/checkins/')).length;

  await client.syncTranscripts({
    checkins: [{ key: '2026-01-01', updatedAt: 1, value: true }],
    subscriptions: [],
  });
  // The batch was just written, not downloaded.
  assert.equal(checkinGets(), 0);

  // The same account downloads once, then reuses the digest-verified batch.
  await client.syncTranscripts({ checkins: [], subscriptions: [] });
  assert.equal(checkinGets(), 1);
  await client.syncTranscripts({ checkins: [], subscriptions: [] });
  assert.equal(checkinGets(), 1);

  // A different account on the same collection must not read from that cache.
  await client.setWebdavSettings({ username: 'bob' });
  await client.syncTranscripts({ checkins: [], subscriptions: [] });
  assert.equal(checkinGets(), 2);
});

test('activity payloads are validated before any network access', async t => {
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });

  await assert.rejects(
    client.syncTranscripts({
      checkins: [{ key: '2026-13-01', updatedAt: 1, value: true }],
      subscriptions: [],
    }),
    /valid date/,
  );
  await assert.rejects(
    client.syncTranscripts({
      checkins: [{ key: '2026-01-01', updatedAt: -1, value: true }],
      subscriptions: [],
    }),
    /updatedAt/,
  );
  await assert.rejects(
    client.syncTranscripts({
      checkins: [],
      subscriptions: [{
        key: 'https://alice:pw@example.test/feed',
        updatedAt: 1,
        value: null,
      }],
    }),
    /credentials/,
  );
});

/* --------------------------------------------------------------------------
   Bilingual revisions and manual edits
   -------------------------------------------------------------------------- */

test('existing v1 records keep their digest, shape and record version', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const savedAt = '2026-01-02T03:04:05.000Z';
  const legacy = record({ id: 'legacy', title: 'Ancien', source: 'rss', text: 'Bonjour', savedAt });
  // A historical v1 record may hold blank French text; it must still be read.
  const blank = record({ id: 'blank', title: 'Vide', source: 'rss', text: '', savedAt });
  const folder = '/dav/french-listening/transcripts/';
  server.files.set(`${folder}${legacy.digest}.json`, Buffer.from(JSON.stringify(legacy)));
  server.files.set(`${folder}${blank.digest}.json`, Buffer.from(JSON.stringify(blank)));

  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);
  assert.deepEqual(await client.syncTranscripts(), { uploaded: 0, downloaded: 2, conflicts: 0 });
  assert.equal((await client.getTranscript('blank')).text, '');
  assert.equal((await client.getTranscript('blank')).revision, blank.digest);

  const pulled = await client.getTranscript('legacy');
  assert.deepEqual(pulled, {
    id: 'legacy',
    title: 'Ancien',
    source: 'rss',
    text: 'Bonjour',
    savedAt,
    revision: legacy.digest,
  });
  const currentFile = join(dataDir, 'transcripts', `${sha256('legacy')}.json`);
  assert.equal(await readFile(currentFile, 'utf8'), JSON.stringify(legacy),
    'the v1 bytes are unchanged, so the digest still matches');

  // A French-only manual edit also stays v1 and keeps digesting the same shape.
  const edited = await client.updateTranscript({
    id: 'legacy', revision: legacy.digest, text: 'Bonjour !',
  });
  assert.equal('translation' in edited, false);
  assert.equal(edited.revision, record(edited).digest);
  assert.equal(JSON.parse(await readFile(currentFile, 'utf8')).v, 1);
  assert.deepEqual(await client.syncTranscripts(), { uploaded: 1, downloaded: 0, conflicts: 0 });
});

test('a confirmed transcript can be edited and a stale editor is blocked', async t => {
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  const saved = await client.saveTranscript({
    id: 'editable', title: 'Editable', source: 'rss', text: 'Bonjour',
  });

  const calls = [];
  const edited = await client.updateTranscript(
    { id: 'editable', revision: saved.revision, text: 'Bonjour tout le monde' },
    { beforeWrite: async (previous, next) => { calls.push([previous, next]); } },
  );
  assert.deepEqual(calls, [[saved, edited]]);
  assert.equal(edited.text, 'Bonjour tout le monde');
  assert.notEqual(edited.revision, saved.revision);
  assert.equal(edited.revision, record(edited).digest);
  assert.ok(Date.parse(edited.savedAt) >= Date.parse(saved.savedAt));
  assert.equal((await client.getTranscript('editable')).revision, edited.revision);

  // The replaced revision is archived, not lost.
  const archive = await listFiles(join(dataDir, 'transcripts', 'archive'));
  assert.equal(archive.some(file => file.endsWith(`${saved.revision}.json`)), true);

  // A second editor still holding the first revision is refused, and nothing
  // is written or paired.
  let staleCalls = 0;
  await assert.rejects(
    client.updateTranscript(
      { id: 'editable', revision: saved.revision, text: 'stale write' },
      { beforeWrite: async () => { staleCalls += 1; } },
    ),
    error => {
      assert.match(error.message, /重新打开/);
      return true;
    },
  );
  assert.equal(staleCalls, 0);
  assert.equal((await client.getTranscript('editable')).text, 'Bonjour tout le monde');

  // Two edits inside the same millisecond still publish an ordered timestamp.
  const editedAt = Date.parse(edited.savedAt);
  const clock = Date.now;
  try {
    Date.now = () => editedAt;
    const again = await client.updateTranscript({
      id: 'editable', revision: edited.revision, text: 'Encore une fois',
    });
    assert.equal(Date.parse(again.savedAt), editedAt + 1);
    assert.notEqual(again.revision, edited.revision);
  } finally {
    Date.now = clock;
  }

  // A failing beforeWrite leaves the confirmed revision public and untouched.
  const current = await client.getTranscript('editable');
  await assert.rejects(
    client.updateTranscript(
      { id: 'editable', revision: current.revision, text: 'lost' },
      { beforeWrite: async () => { throw new Error('pairing failed'); } },
    ),
    /pairing failed/,
  );
  assert.deepEqual(await client.getTranscript('editable'), current);
  await assert.rejects(client.updateTranscript({ id: 'missing', revision: current.revision, text: 'x' }),
    /还没有保存/);
});

test('a bilingual revision round-trips through WebDAV v2 and a restart', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const translation = {
    blocks: [
      { start: 0, end: 1.5, text: '你好，欢迎收听。' },
      { start: 1.5, end: 3, text: '今天的话题：巴黎。' },
      { start: null, end: null, text: '（未计时的补充说明）' },
    ],
    needsReview: true,
  };
  const text = 'WEBVTT\n\n00:00:00.000 --> 00:00:03.000\nBonjour.';

  const dirA = await temporaryDirectory(t);
  const clientA = createTranscriptLibrary({ dataDir: dirA, safeStorage: fakeSafeStorage() });
  await settings(clientA, server);
  const saved = await clientA.saveTranscript({
    id: 'bilingual', title: 'Bilingue', source: 'rss', text, translation,
  });
  assert.deepEqual(saved.translation, translation);
  assert.notEqual(saved.revision, record({ ...saved }).digest, 'the digest covers the translation');
  assert.deepEqual(await clientA.syncTranscripts(), { uploaded: 1, downloaded: 0, conflicts: 0 });

  const remote = [...server.files.entries()]
    .find(([path]) => path.endsWith(`${saved.revision}.json`));
  const raw = JSON.parse(remote[1].toString('utf8'));
  assert.equal(raw.v, 2);
  assert.deepEqual(raw.translation, translation);
  const { digest, ...payload } = raw;
  assert.equal(sha256(JSON.stringify(payload)), digest, 'the digest covers the translation');

  // A fresh device reads the same bilingual revision, and so does a restart.
  const dirB = await temporaryDirectory(t);
  const clientB = createTranscriptLibrary({ dataDir: dirB, safeStorage: fakeSafeStorage() });
  await settings(clientB, server);
  assert.deepEqual(await clientB.syncTranscripts(), { uploaded: 0, downloaded: 1, conflicts: 0 });
  const pulled = await clientB.getTranscript('bilingual');
  assert.deepEqual(pulled.translation, translation);
  assert.equal(pulled.revision, saved.revision);

  const restarted = createTranscriptLibrary({ dataDir: dirB, safeStorage: fakeSafeStorage() });
  assert.deepEqual(await restarted.getTranscript('bilingual'), pulled);

  // Editing only the translation keeps the French text and the v2 record.
  const retranslated = await restarted.updateTranscript({
    id: 'bilingual',
    revision: pulled.revision,
    translation: { blocks: [{ start: 0, end: 3, text: '你好。' }], needsReview: false },
  });
  assert.equal(retranslated.text, text);
  assert.deepEqual(retranslated.translation,
    { blocks: [{ start: 0, end: 3, text: '你好。' }], needsReview: false });

  // Omitting both fields is a no-op that keeps the revision.
  assert.deepEqual(
    await restarted.updateTranscript({ id: 'bilingual', revision: retranslated.revision }),
    retranslated,
  );

  // A French edit carries the untouched translation over and marks it for
  // review, because the blocks were aligned to the previous French text.
  const frenchEdit = await restarted.updateTranscript({
    id: 'bilingual', revision: retranslated.revision, text: `${text}\nFin.`,
  });
  assert.deepEqual(frenchEdit.translation, {
    blocks: [{ start: 0, end: 3, text: '你好。' }],
    needsReview: true,
  });

  // A translation supplied by the caller keeps its own needsReview value.
  const supplied = await restarted.updateTranscript({
    id: 'bilingual',
    revision: frenchEdit.revision,
    text: `${text}\nFin.`,
    translation: { blocks: [{ start: 0, end: 3, text: '你好。' }], needsReview: false },
  });
  assert.equal(supplied.translation.needsReview, false);

  // A manual edit cannot blank the French transcript.
  await assert.rejects(restarted.updateTranscript({
    id: 'bilingual', revision: supplied.revision, text: '   ',
  }), /不能为空/);
  assert.deepEqual(await restarted.getTranscript('bilingual'), supplied);

  // `translation: null` removes the bilingual layer and returns to v1.
  const stripped = await restarted.updateTranscript({
    id: 'bilingual', revision: supplied.revision, translation: null,
  });
  assert.equal('translation' in stripped, false);
  assert.equal(stripped.text, supplied.text);
  assert.equal(
    JSON.parse(await readFile(join(dirB, 'transcripts', `${sha256('bilingual')}.json`), 'utf8')).v,
    1,
  );
});

test('bilingual payloads are canonicalized and bounded', async t => {
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  const base = { id: 'bounds', title: 'Bounds', source: 'rss', text: 'Bonjour' };
  const make = translation => client.saveTranscript({ ...base, translation });

  await assert.rejects(make({ blocks: [{ start: 1, end: 0, text: 'x' }] }), /ends before/);
  await assert.rejects(make({ blocks: [{ start: 0, end: null, text: 'x' }] }), /both times/);
  await assert.rejects(make({ blocks: [{ start: -1, end: 1, text: 'x' }] }), /non-negative/);
  await assert.rejects(make({ blocks: [{ start: 0, end: Number.NaN, text: 'x' }] }), /non-negative/);
  await assert.rejects(make({ blocks: [{ start: 0, end: 1, text: '\uD800' }] }), /unpaired/);
  await assert.rejects(make({ blocks: [{ start: 0, end: 1, text: 'x', extra: 1 }] }), /unknown field/);
  await assert.rejects(make({ blocks: [{ start: 0, end: 1, text: 'x'.repeat(9000) }] }), /too long/);
  await assert.rejects(make({ blocks: 'nope' }), /must be an array/);
  await assert.rejects(make({ blocks: [], needsReview: 'yes' }), /needsReview/);
  await assert.rejects(make({ blocks: [], other: true }), /unknown field/);
  assert.equal(await client.getTranscript('bounds'), null, 'nothing was written');

  // Canonical form: needsReview defaults to false and -0 folds into 0.
  const saved = await make({ blocks: [{ start: -0, end: 2, text: '你好 🌍' }] });
  assert.deepEqual(saved.translation, {
    blocks: [{ start: 0, end: 2, text: '你好 🌍' }],
    needsReview: false,
  });
});
