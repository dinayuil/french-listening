import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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

async function startFakeDav({
  requireAuth = false,
  supportsDelete = true,
  deleteStatus = null,
  supportsHead = true,
} = {}) {
  const files = new Map();
  const collections = new Set(['/dav/']);
  const faults = { PUT: 0, MKCOL: 0, PROPFIND: 0, HEAD: 0, GET: 0 };
  // A one-shot failure for an exact method and path, so a test can fail one
  // request (for example a manifest PUT) without touching the others.
  const pathFaults = new Map();
  // A one-shot side effect before an exact PUT, so a test can simulate another
  // device publishing the same immutable name during the request.
  const beforePut = new Map();
  const requests = [];
  const log = [];
  const mkcols = [];
  const deletes = [];
  const sizeOverrides = new Map();
  // A served body that differs from the stored bytes, keyed by path, so a test
  // can simulate a corrupted or truncated remote blob.
  const served = new Map();
  let puts = 0;
  let unauthorized = 0;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fake.local');
    const path = url.pathname;
    requests.push(`${request.method} ${path}`);
    log.push({ method: request.method, path, headers: request.headers });
    const body = await readRequest(request);

    if (requireAuth && request.headers.authorization !== BASIC) {
      unauthorized += 1;
      response.writeHead(401).end();
      return;
    }

    const routeKey = `${request.method} ${path}`;
    if ((pathFaults.get(routeKey) ?? 0) > 0) {
      pathFaults.set(routeKey, pathFaults.get(routeKey) - 1);
      response.writeHead(500).end('injected failure');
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
            entries.push({
              href: file,
              collection: false,
              size: sizeOverrides.has(file) ? sizeOverrides.get(file) : contents.length,
            });
          }
        }
      }
      response.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' }).end(davXml(entries));
      return;
    }

    if (request.method === 'HEAD') {
      if (!supportsHead) {
        response.writeHead(405).end();
        return;
      }
      const contents = served.get(path) ?? files.get(path);
      if (!contents) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, {
        'Content-Type': path.endsWith('.ogg') ? 'audio/ogg' : 'application/json; charset=utf-8',
        'Content-Length': contents.length,
      }).end();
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
      const hook = beforePut.get(path);
      if (hook) {
        beforePut.delete(path);
        await hook();
      }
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
      const contents = served.get(path) ?? files.get(path);
      if (!contents) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, {
        'Content-Type': path.endsWith('.ogg') ? 'audio/ogg' : 'application/json; charset=utf-8',
        'Content-Length': contents.length,
      }).end(contents);
      return;
    }

    if (request.method === 'DELETE') {
      deletes.push(path);
      if (!supportsDelete) {
        response.writeHead(405).end();
        return;
      }
      if (deleteStatus) {
        response.writeHead(deleteStatus).end();
        return;
      }
      if (!files.delete(path)) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(204).end();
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
    log,
    mkcols,
    deletes,
    sizeOverrides,
    served,
    pathFaults,
    beforePut,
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
    'deleteTranscriptAudio', 'downloadTranscriptAudio', 'getRemoteTranscriptRevision',
    'getTranscript', 'getTranscriptAudioManifest', 'getTranscriptAudioRecord',
    'getWebdavSettings', 'isTranscriptAudioDeleted', 'linkTranscriptAudio',
    'listCurrentTranscripts', 'listDeletedAudioEpisodes', 'listTranscriptAudioRevisions',
    'listTranscriptRevisions', 'saveTranscript', 'setWebdavSettings',
    'syncTranscripts', 'testWebdav', 'updateTranscript', 'uploadPodcastAudio',
    'uploadTranscriptAudio',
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
   Listening-history activity
   -------------------------------------------------------------------------- */

const HISTORY_FEED = 'https://example.test/feed.xml';
const HISTORY_FOLDER = '/dav/french-listening/listening-history/';

function historyValue(overrides = {}) {
  const feedUrl = overrides.feedUrl ?? HISTORY_FEED;
  const episodeId = overrides.episodeId ?? 'ep-1';
  const path = encodeURIComponent(episodeId);
  return {
    feedUrl,
    episodeId,
    title: 'Premier épisode',
    source: 'example.test',
    description: 'Une description.',
    cover: 'https://example.test/cover.jpg',
    audioUrl: `https://example.test/${path}.mp3`,
    link: `https://example.test/${path}`,
    durationSeconds: 1800,
    publishedAt: '2026-01-01T00:00:00.000Z',
    transcripts: [
      { url: `https://example.test/${path}.vtt`, type: 'vtt', language: 'fr' },
    ],
    lastPlayedAt: '2026-01-02T00:00:00.000Z',
    lastPosition: 120,
    ...overrides,
  };
}

function historyRecord(overrides = {}) {
  const { updatedAt = 1000, ...valueOverrides } = overrides;
  const value = historyValue(valueOverrides);
  return {
    key: JSON.stringify(['rss', value.feedUrl, value.episodeId]),
    updatedAt,
    value,
  };
}

function compareHistoryRecords(a, b) {
  if (a.key !== b.key) return a.key < b.key ? -1 : 1;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? -1 : 1;
  const left = JSON.stringify(a.value);
  const right = JSON.stringify(b.value);
  return left < right ? -1 : left > right ? 1 : 0;
}

function historyBatch(records) {
  const unique = [...new Map(records.map(record => [JSON.stringify(record), record])).values()];
  unique.sort(compareHistoryRecords);
  const payload = { v: 1, kind: 'listeningHistory', records: unique };
  const digest = sha256(JSON.stringify(payload));
  return { digest, body: Buffer.from(JSON.stringify({ ...payload, digest })) };
}

function seedHistory(server, records) {
  const { digest, body } = historyBatch(records);
  server.files.set(`${HISTORY_FOLDER}${digest}.json`, body);
  return digest;
}

function historyPayload(listeningHistory) {
  return { checkins: [], subscriptions: [], listeningHistory };
}

test('listening history syncs between two devices and a rewind wins by revision', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dirA = await temporaryDirectory(t);
  const dirB = await temporaryDirectory(t);
  const clientA = createTranscriptLibrary({ dataDir: dirA, safeStorage: fakeSafeStorage() });
  const clientB = createTranscriptLibrary({ dataDir: dirB, safeStorage: fakeSafeStorage() });
  await settings(clientA, server);
  await settings(clientB, server);

  const first = historyRecord({
    updatedAt: 1000, lastPosition: 900, lastPlayedAt: '2026-01-02T01:00:00.000Z',
  });
  const started = await clientA.syncTranscripts(historyPayload([first]));
  assert.deepEqual(started.activity.listeningHistory, [first]);
  assert.equal(server.collections.has(HISTORY_FOLDER), true);
  assert.equal(batchFiles(server, 'listening-history').length, 1);

  const pulled = await clientB.syncTranscripts(historyPayload([]));
  assert.deepEqual(pulled.activity.listeningHistory, [first]);
  assert.equal(server.puts, 1, 'only the first history batch was written');

  // A later revision rewinds the position; the newer revision wins even though
  // its stored position is smaller.
  const rewound = historyRecord({
    updatedAt: 2000, lastPosition: 300, lastPlayedAt: '2026-01-02T02:00:00.000Z',
  });
  const second = await clientB.syncTranscripts(historyPayload([rewound]));
  assert.deepEqual(second.activity.listeningHistory, [rewound]);
  assert.equal(batchFiles(server, 'listening-history').length, 1, 'the older batch was compacted');

  const third = await clientA.syncTranscripts(historyPayload([first]));
  assert.deepEqual(third.activity.listeningHistory, [rewound]);
  assert.equal(third.activity.listeningHistory[0].value.lastPosition, 300);

  // The settled revision is not written again.
  const puts = server.puts;
  const again = await clientA.syncTranscripts(historyPayload([rewound]));
  assert.deepEqual(again.activity.listeningHistory, [rewound]);
  assert.equal(server.puts, puts);
});

test('listening-history payloads are validated before any network access', async t => {
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  const base = historyRecord();
  const send = history => client.syncTranscripts(historyPayload([history]));

  await assert.rejects(
    send({ ...base, key: JSON.stringify(['rss', base.value.feedUrl, 'other']) }),
    /episode id/,
  );
  await assert.rejects(
    send({ ...base, value: { ...base.value, feedUrl: 'https://other.test/feed.xml' } }),
    /feed URL/,
  );
  await assert.rejects(
    send(historyRecord({ feedUrl: 'https://alice:pw@example.test/feed.xml' })),
    /credentials/,
  );
  await assert.rejects(
    send({ ...base, key: `["rss", "${base.value.feedUrl}", "${base.value.episodeId}"]` }),
    /canonical/,
  );
  await assert.rejects(send({ ...base, updatedAt: 1.5 }), /updatedAt/);
  await assert.rejects(send({ ...base, updatedAt: -1 }), /updatedAt/);
  await assert.rejects(
    send({ ...base, value: { ...base.value, audioUrl: '/audio.mp3' } }),
    /not a valid URL/,
  );
  await assert.rejects(
    send({ ...base, value: { ...base.value, audioUrl: null } }),
    /must be a string/,
  );
  await assert.rejects(
    send({ ...base, value: { ...base.value, lastPlayedAt: 'yesterday' } }),
    /ISO-8601/,
  );
  await assert.rejects(
    send({ ...base, value: { ...base.value, publishedAt: '2026-13-01T00:00:00.000Z' } }),
    /timestamp/,
  );
  await assert.rejects(
    send({ ...base, value: { ...base.value, episodeId: 'x'.repeat(301) } }),
    /too long/,
  );
  await assert.rejects(
    send({ ...base, value: { ...base.value, episodeId: 'bad\uD800' } }),
    /unpaired/,
  );
  await assert.rejects(
    send({ ...base, value: { ...base.value, title: 'x'.repeat(5000) } }),
    /too long/,
  );
  await assert.rejects(
    send({ ...base, value: { ...base.value, durationSeconds: 'long' } }),
    /durationSeconds/,
  );
  await assert.rejects(
    send({ ...base, value: { ...base.value, lastPosition: Number.NaN } }),
    /finite/,
  );
  assert.equal(await client.getTranscript('anything'), null, 'nothing was written');
});

test('listening-history values are canonicalized, clamped and bounded', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);

  const messy = historyRecord({
    updatedAt: 1000,
    cover: 'javascript:alert(1)',
    link: '/relative/link',
    durationSeconds: 100,
    lastPosition: 500,
    publishedAt: null,
    transcripts: [
      { url: '/relative.vtt', type: 'vtt', language: 'fr' },
      { url: 'https://example.test/a.vtt', type: 'VTT', language: ' fr ' },
      { url: 'https://example.test/b.srt', type: 'srt', language: 'en' },
      ...Array.from({ length: 12 }, (_, index) => ({
        url: `https://example.test/t${index}.vtt`, type: 'vtt', language: '',
      })),
    ],
  });
  const synced = await client.syncTranscripts(historyPayload([messy]));
  const value = synced.activity.listeningHistory[0].value;
  assert.deepEqual(Object.keys(value), [
    'feedUrl', 'episodeId', 'title', 'source', 'description', 'cover', 'audioUrl', 'link',
    'durationSeconds', 'publishedAt', 'transcripts', 'lastPlayedAt', 'lastPosition',
  ]);
  assert.equal(value.cover, null, 'an unsafe cover is dropped, not fatal');
  assert.equal(value.link, null, 'a site-relative link is dropped, not fatal');
  assert.equal(value.durationSeconds, 100);
  assert.equal(value.lastPosition, 100, 'position is clamped to the duration');
  assert.equal(value.publishedAt, null);
  assert.equal(value.transcripts.length, 12);
  assert.deepEqual(value.transcripts[0],
    { url: 'https://example.test/a.vtt', type: 'vtt', language: 'fr' });
  assert.deepEqual(value.transcripts[1],
    { url: 'https://example.test/b.srt', type: 'srt', language: 'en' });

  const clamped = await client.syncTranscripts(historyPayload([
    historyRecord({ episodeId: 'ep-2', updatedAt: 1100, durationSeconds: -5, lastPosition: -30 }),
  ]));
  const second = clamped.activity.listeningHistory.find(item => item.value.episodeId === 'ep-2');
  assert.equal(second.value.durationSeconds, null);
  assert.equal(second.value.lastPosition, 0);

  // Descriptive text is repaired; an unpaired surrogate must not block sync.
  const repaired = await client.syncTranscripts(historyPayload([
    historyRecord({
      episodeId: 'ep-3', updatedAt: 1200, title: '\uD800 bad', description: 'ok \uDC00',
    }),
  ]));
  const third = repaired.activity.listeningHistory.find(item => item.value.episodeId === 'ep-3');
  assert.equal(third.value.title, '\uFFFD bad');
  assert.equal(third.value.description, 'ok \uFFFD');
});

test('a path-like episode id stays inert history metadata', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);

  const record = historyRecord({
    episodeId: '../../outside',
    audioUrl: 'https://example.test/outside.mp3',
    lastPlayedAt: '2026-01-03T00:00:00.000Z',
  });
  const synced = await client.syncTranscripts(historyPayload([record]));
  assert.equal(synced.activity.listeningHistory[0].value.episodeId, '../../outside');
  assert.equal((await listFiles(dataDir)).some(file => file.includes('outside')), false);
  const remote = [...server.files.keys()].filter(file => file.startsWith(HISTORY_FOLDER));
  assert.equal(remote.length, 1);
  assert.match(remote[0].slice(HISTORY_FOLDER.length), /^[0-9a-f]{64}\.json$/);
});

test('history compaction keeps a whole batch while any record in it is useful', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dirA = await temporaryDirectory(t);
  const dirB = await temporaryDirectory(t);
  const dirC = await temporaryDirectory(t);
  const clientA = createTranscriptLibrary({ dataDir: dirA, safeStorage: fakeSafeStorage() });
  const clientB = createTranscriptLibrary({ dataDir: dirB, safeStorage: fakeSafeStorage() });
  const clientC = createTranscriptLibrary({ dataDir: dirC, safeStorage: fakeSafeStorage() });
  for (const client of [clientA, clientB, clientC]) await settings(client, server);

  const older = historyRecord({
    episodeId: 'old', updatedAt: 100, lastPlayedAt: '2026-01-02T01:00:00.000Z',
  });
  const kept = historyRecord({
    episodeId: 'keep', updatedAt: 500, lastPlayedAt: '2026-01-02T03:00:00.000Z',
  });
  await clientA.syncTranscripts(historyPayload([kept, older]));
  assert.equal(batchFiles(server, 'listening-history').length, 1);

  // Only 'old' is superseded; the batch also holds the winning 'keep' record,
  // so the whole batch must stay.
  const newer = historyRecord({
    episodeId: 'old', updatedAt: 200, lastPlayedAt: '2026-01-02T02:00:00.000Z',
  });
  const second = await clientB.syncTranscripts(historyPayload([newer]));
  assert.equal(second.activity.listeningHistory.length, 2);
  assert.equal(batchFiles(server, 'listening-history').length, 2);

  // Now both records in the first batch are superseded, one by an upload and
  // one by a verified remote record, so the whole batch can go.
  const keptNewer = historyRecord({
    episodeId: 'keep', updatedAt: 600, lastPlayedAt: '2026-01-02T04:00:00.000Z',
  });
  await clientC.syncTranscripts(historyPayload([keptNewer]));
  assert.equal(batchFiles(server, 'listening-history').length, 2);

  const freshDir = await temporaryDirectory(t);
  const fresh = createTranscriptLibrary({ dataDir: freshDir, safeStorage: fakeSafeStorage() });
  await settings(fresh, server);
  const pulled = await fresh.syncTranscripts(historyPayload([]));
  assert.equal(pulled.activity.listeningHistory.length, 2);
  assert.deepEqual(
    pulled.activity.listeningHistory.map(item => [item.value.episodeId, item.updatedAt]),
    [['keep', 600], ['old', 200]],
  );
});

test('history compaction never deletes equal revisions or deterministic ties', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());

  const tieAlpha = historyRecord({ episodeId: 'tie', updatedAt: 100, title: 'Alpha' });
  const tieBeta = historyRecord({ episodeId: 'tie', updatedAt: 100, title: 'Beta' });
  seedHistory(server, [tieAlpha]);
  seedHistory(server, [tieBeta]);
  const repeated = historyRecord({ episodeId: 'dup', updatedAt: 100, title: 'Same' });
  const other = historyRecord({ episodeId: 'other', updatedAt: 900, title: 'Other' });
  seedHistory(server, [repeated]);
  seedHistory(server, [repeated, other]);
  assert.equal(batchFiles(server, 'listening-history').length, 4);

  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);
  const pulled = await client.syncTranscripts(historyPayload([]));
  const tie = pulled.activity.listeningHistory.find(item => item.value.episodeId === 'tie');
  assert.equal(tie.value.title, 'Beta', 'the canonical value string breaks the tie');
  assert.equal(batchFiles(server, 'listening-history').length, 4,
    'equal revisions and ties justify no deletion');

  // A strictly newer duplicate still compacts only the fully superseded batch;
  // the batch that also holds the winning 'other' episode stays.
  const repeatedNewer = historyRecord({ episodeId: 'dup', updatedAt: 200, title: 'Same' });
  await client.syncTranscripts(historyPayload([repeatedNewer]));
  assert.equal(batchFiles(server, 'listening-history').length, 4);
});

test('a failed history upload never deletes and a retry compacts', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);

  const first = historyRecord({ updatedAt: 100 });
  await client.syncTranscripts(historyPayload([first]));
  assert.equal(server.deletes.length, 0);
  assert.equal(batchFiles(server, 'listening-history').length, 1);

  const second = historyRecord({ updatedAt: 200, lastPosition: 240 });
  server.faults.PUT = 1;
  await assert.rejects(client.syncTranscripts(historyPayload([second])), /HTTP 500/);
  assert.equal(server.deletes.length, 0, 'no deletion follows a failed upload');
  assert.equal(batchFiles(server, 'listening-history').length, 1);

  const retried = await client.syncTranscripts(historyPayload([second]));
  assert.deepEqual(retried.activity.listeningHistory, [second]);
  assert.equal(batchFiles(server, 'listening-history').length, 1);
  assert.equal(server.deletes.length, 1);
});

test('history sync still succeeds when the server rejects DELETE', async t => {
  const server = await startFakeDav({ supportsDelete: false });
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);

  const first = historyRecord({ updatedAt: 100 });
  await client.syncTranscripts(historyPayload([first]));
  const second = historyRecord({ updatedAt: 200 });
  const synced = await client.syncTranscripts(historyPayload([second]));
  assert.deepEqual(synced.activity.listeningHistory, [second]);
  assert.equal(server.deletes.length, 1);
  assert.equal(batchFiles(server, 'listening-history').length, 2);
});

test('history batches respect the byte cap', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);

  const bigDescription = 'd'.repeat(8000);
  const bigUrl = `https://example.test/${'t'.repeat(8120)}.vtt`;
  const records = Array.from({ length: 10 }, (_, index) => historyRecord({
    episodeId: `ep-${index}`,
    updatedAt: 1000 + index,
    lastPlayedAt: new Date(Date.UTC(2026, 0, 2, 0, index)).toISOString(),
    description: bigDescription,
    transcripts: Array.from({ length: 12 }, () => ({ url: bigUrl, type: 'vtt', language: 'fr' })),
  }));
  const synced = await client.syncTranscripts(historyPayload(records));
  assert.equal(synced.activity.listeningHistory.length, 10);
  const files = batchFiles(server, 'listening-history');
  assert.ok(files.length >= 2, 'the metadata was split into multiple batches');
  for (const file of files) {
    assert.ok(server.files.get(file).length <= 1024 * 1024);
  }

  const freshDir = await temporaryDirectory(t);
  const fresh = createTranscriptLibrary({ dataDir: freshDir, safeStorage: fakeSafeStorage() });
  await settings(fresh, server);
  const pulled = await fresh.syncTranscripts(historyPayload([]));
  assert.equal(pulled.activity.listeningHistory.length, 10);
});

test('an unverified listed history batch is not acknowledged and fails the sync', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);

  const record = historyRecord({ updatedAt: 100 });
  const { digest } = historyBatch([record]);
  const remotePath = `${HISTORY_FOLDER}${digest}.json`;
  server.files.set(remotePath, Buffer.from('{}'));

  await assert.rejects(
    client.syncTranscripts(historyPayload([record])),
    /could not be verified/,
  );
  assert.equal(server.deletes.length, 0);

  // The caller keeps the pending revision; once the corrupt bytes are gone a
  // retry uploads it and settles the winner.
  server.files.delete(remotePath);
  const retried = await client.syncTranscripts(historyPayload([record]));
  assert.deepEqual(retried.activity.listeningHistory, [record]);
  assert.equal(server.files.get(remotePath).toString('utf8').includes(digest), true);
});

test('a 412 history upload settles only after a validated GET', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);

  const record = historyRecord({ updatedAt: 100 });
  const { digest, body } = historyBatch([record]);
  const remotePath = `${HISTORY_FOLDER}${digest}.json`;
  server.files.set(remotePath, body);
  // A misleading listing size makes the normal read skip the batch, so the
  // sync must fall back to the 412 + validated GET path.
  server.sizeOverrides.set(remotePath, 2 * 1024 * 1024);

  const synced = await client.syncTranscripts(historyPayload([record]));
  assert.deepEqual(synced.activity.listeningHistory, [record]);
  assert.equal(server.puts, 0, 'the existing immutable batch was reused');
  assert.equal(server.deletes.length, 0);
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

/* --------------------------------------------------------------------------
   Exact subtitle-paired audio sidecar
   -------------------------------------------------------------------------- */

const AUDIO_MANIFEST_FOLDER = '/dav/french-listening/transcript-audio/';
const AUDIO_DELETION_FOLDER = '/dav/french-listening/audio-deletions/';
const AUDIO_BLOB_FOLDER = '/dav/french-listening/audio/';

function audioBytes(seed, length = 48000) {
  const buffer = Buffer.allocUnsafe(length);
  for (let index = 0; index < length; index += 1) {
    buffer[index] = (seed + index * 31) & 0xff;
  }
  return buffer;
}

async function audioSource(t, bytes, name = 'episode.ogg') {
  const directory = await temporaryDirectory(t);
  const file = join(directory, name);
  await writeFile(file, bytes);
  return file;
}

function manifestFiles(server) {
  return [...server.files.keys()].filter(file => file.startsWith(AUDIO_MANIFEST_FOLDER));
}

function blobFiles(server) {
  return [...server.files.keys()].filter(file => file.startsWith(AUDIO_BLOB_FOLDER));
}

function audioSettings(client, server, profile) {
  return client.setWebdavSettings({
    url: server.url,
    username: 'alice',
    password: SECRET,
    enabled: true,
    audioSyncProfile: profile,
  });
}

test('audio sync profiles are opt-in, validated and keep the old settings shape', async t => {
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });

  const plain = await client.getWebdavSettings();
  assert.deepEqual(Object.keys(plain), ['url', 'username', 'hasPassword', 'enabled']);

  const configured = await client.setWebdavSettings({
    url: 'https://dav.example.com/remote/',
    audioSyncProfile: 'opus-24-mono',
  });
  assert.deepEqual(configured, {
    url: 'https://dav.example.com/remote/',
    username: '',
    hasPassword: false,
    enabled: false,
    audioSyncProfile: 'opus-24-mono',
  });

  // The choice survives a restart and does not need a settings migration.
  const restarted = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  assert.equal((await restarted.getWebdavSettings()).audioSyncProfile, 'opus-24-mono');
  assert.equal((await restarted.setWebdavSettings({
    audioSyncProfile: 'opus-32-stereo',
  })).audioSyncProfile, 'opus-32-stereo');

  // Off is the default and is omitted, so the historical object stays identical.
  const off = await restarted.setWebdavSettings({ audioSyncProfile: 'off' });
  assert.equal('audioSyncProfile' in off, false);
  assert.deepEqual(await restarted.getWebdavSettings(), {
    url: 'https://dav.example.com/remote/',
    username: '',
    hasPassword: false,
    enabled: false,
  });

  // Omitting the field keeps the stored profile.
  await restarted.setWebdavSettings({ audioSyncProfile: 'opus-24-mono' });
  assert.equal((await restarted.setWebdavSettings({ username: '' })).audioSyncProfile,
    'opus-24-mono');

  for (const bad of ['opus-16-mono', 'OPUS-24-MONO', '24kbps', '', null, 24]) {
    await assert.rejects(
      restarted.setWebdavSettings({ audioSyncProfile: bad }),
      /audioSyncProfile/,
    );
  }
  assert.equal((await restarted.getWebdavSettings()).audioSyncProfile, 'opus-24-mono');
});

test('episode audio uploads by revision, lists, downloads and links an edit', async t => {
  const server = await startFakeDav({ requireAuth: true });
  t.after(() => server.close());
  const dirA = await temporaryDirectory(t);
  const dirB = await temporaryDirectory(t);
  const clientA = createTranscriptLibrary({ dataDir: dirA, safeStorage: fakeSafeStorage() });
  const clientB = createTranscriptLibrary({ dataDir: dirB, safeStorage: fakeSafeStorage() });
  await audioSettings(clientA, server, 'opus-32-stereo');
  // Reading audio does not need an enabled upload profile.
  await settings(clientB, server);

  const saved = await clientA.saveTranscript({
    id: 'ep-audio', title: 'Audio', source: 'rss', text: 'Bonjour',
  });
  const bytes = audioBytes(1);
  const filePath = await audioSource(t, bytes);
  const sha = sha256(bytes);

  const uploaded = await clientA.uploadTranscriptAudio(saved.revision, {
    filePath,
    sha256: sha,
    size: bytes.length,
  });
  assert.deepEqual(uploaded, {
    uploaded: true,
    conflict: false,
    manifest: {
      revision: saved.revision,
      sha256: sha,
      size: bytes.length,
      profile: 'opus-32-stereo',
    },
  });

  const manifestPath = `${AUDIO_MANIFEST_FOLDER}${saved.revision}.json`;
  const blobPath = `${AUDIO_BLOB_FOLDER}${sha}.ogg`;
  assert.deepEqual(manifestFiles(server), [manifestPath]);
  assert.deepEqual(blobFiles(server), [blobPath]);
  assert.deepEqual(JSON.parse(server.files.get(manifestPath).toString('utf8')), {
    v: 1,
    revision: saved.revision,
    sha256: sha,
    size: bytes.length,
    profile: 'opus-32-stereo',
  });
  // The blob was streamed from disk with a declared length, not buffered.
  const blobPut = server.log.find(entry => entry.method === 'PUT' && entry.path === blobPath);
  assert.equal(blobPut.headers['content-length'], String(bytes.length));
  assert.equal(blobPut.headers['content-type'], 'audio/ogg');
  assert.equal(blobPut.headers['if-none-match'], '*');
  assert.deepEqual(server.files.get(blobPath), bytes);
  assert.equal(server.unauthorized, 0);
  assert.equal(server.collections.has('/dav/french-listening/transcript-audio/'), true);
  assert.equal(server.collections.has('/dav/french-listening/audio/'), true);

  // One listing pass gives the parent every revision that already has audio.
  const revisions = await clientA.listTranscriptAudioRevisions();
  assert.equal(revisions instanceof Set, true);
  assert.deepEqual([...revisions], [saved.revision]);
  assert.deepEqual([...(await clientB.listTranscriptAudioRevisions())], [saved.revision]);

  const manifest = await clientB.getTranscriptAudioManifest(saved.revision);
  assert.deepEqual(manifest, uploaded.manifest);
  assert.equal(await clientB.getTranscriptAudioManifest('f'.repeat(64)), null);

  const destination = join(dirB, 'audio-cache', 'episode.ogg');
  const downloaded = await clientB.downloadTranscriptAudio(manifest, destination);
  assert.deepEqual(downloaded, { path: destination, sha256: sha, size: bytes.length });
  assert.deepEqual(await readFile(destination), bytes);

  // A destination is always a fresh, exclusive file.
  await assert.rejects(
    clientB.downloadTranscriptAudio(manifest, destination),
    /already exists/,
  );
  assert.deepEqual(await readFile(destination), bytes);

  // A manual edit inherits the same blob through a re-pointed manifest.
  const edited = await clientA.updateTranscript({
    id: 'ep-audio',
    revision: saved.revision,
    text: 'Bonjour tout le monde',
  });
  const linked = await clientA.linkTranscriptAudio(edited.revision, manifest);
  assert.equal(linked.linked, true);
  assert.equal(linked.conflict, false);
  assert.deepEqual(linked.manifest, { ...manifest, revision: edited.revision });
  assert.equal(manifestFiles(server).length, 2);
  assert.equal(blobFiles(server).length, 1, 'linking never reuploads audio');
  assert.deepEqual(
    JSON.parse(server.files.get(`${AUDIO_MANIFEST_FOLDER}${edited.revision}.json`).toString('utf8')),
    {
      v: 1,
      revision: edited.revision,
      sha256: sha,
      size: bytes.length,
      profile: 'opus-32-stereo',
    },
  );

  // Replaying the same pass writes nothing, because both names are immutable.
  const putsBefore = server.puts;
  const headsBefore = server.requests.filter(line => line.startsWith('HEAD ')).length;
  assert.deepEqual(await clientA.uploadTranscriptAudio(saved.revision, {
    filePath,
    sha256: sha,
    size: bytes.length,
    profile: 'opus-32-stereo',
  }), { ...uploaded, uploaded: false });
  assert.equal(server.puts, putsBefore);
  // The blob's 412 was still confirmed against this account before the manifest
  // was reused.
  assert.equal(
    server.requests.filter(line => line.startsWith('HEAD ')).length,
    headsBefore + 1,
  );
  assert.deepEqual(
    await clientA.linkTranscriptAudio(edited.revision, linked.manifest),
    { ...linked, linked: false },
  );
  assert.equal(server.puts, putsBefore);
});

test('a 412 manifest keeps the first published audio and reports the conflict', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);
  const saved = await client.saveTranscript({
    id: 'conflict', title: 'Conflict', source: 'rss', text: 'Bonjour',
  });

  const first = audioBytes(2, 20000);
  const second = audioBytes(9, 24000);
  const firstPath = await audioSource(t, first, 'first.ogg');
  const secondPath = await audioSource(t, second, 'second.ogg');
  await client.uploadTranscriptAudio(saved.revision, {
    filePath: firstPath, sha256: sha256(first), size: first.length, profile: 'opus-24-mono',
  });

  const put = await client.uploadTranscriptAudio(saved.revision, {
    filePath: secondPath, sha256: sha256(second), size: second.length, profile: 'opus-24-mono',
  });
  assert.deepEqual(put, {
    uploaded: false,
    conflict: true,
    manifest: {
      revision: saved.revision,
      sha256: sha256(first),
      size: first.length,
      profile: 'opus-24-mono',
    },
  });
  // The immutable manifest was not overwritten; the manifest decides the audio.
  const remote = JSON.parse(
    server.files.get(`${AUDIO_MANIFEST_FOLDER}${saved.revision}.json`).toString('utf8'),
  );
  assert.equal(remote.sha256, sha256(first));
  assert.equal(blobFiles(server).length, 2);
  assert.deepEqual(await client.getTranscriptAudioManifest(saved.revision), put.manifest);
});

test('audio calls validate before networking and never fetch a manifest URL', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  const revision = 'a'.repeat(64);
  const bytes = audioBytes(3, 4096);
  const filePath = await audioSource(t, bytes);
  const sha = sha256(bytes);

  // Without configuration, reads are empty and writes say why they cannot run.
  assert.equal(await client.getTranscriptAudioManifest(revision), null);
  assert.deepEqual([...(await client.listTranscriptAudioRevisions())], []);
  await assert.rejects(client.uploadTranscriptAudio(revision, {
    filePath, sha256: sha, size: bytes.length,
  }), /not configured/);
  await assert.rejects(client.downloadTranscriptAudio(
    { revision, sha256: sha, size: bytes.length, profile: 'opus-24-mono' },
    join(dataDir, 'never.ogg'),
  ), /not configured/);
  await assert.rejects(client.linkTranscriptAudio(revision, {
    sha256: sha, size: bytes.length, profile: 'opus-24-mono',
  }), /not configured/);

  await audioSettings(client, server, 'opus-24-mono');
  const baseline = server.requests.length;

  await assert.rejects(client.uploadTranscriptAudio('not-a-revision', {
    filePath, sha256: sha, size: bytes.length,
  }), /64-character/);
  await assert.rejects(client.uploadTranscriptAudio(revision, {
    filePath: join(dataDir, 'missing.ogg'), sha256: sha, size: bytes.length,
  }), /missing/);
  await assert.rejects(client.uploadTranscriptAudio(revision, {
    filePath, sha256: 'b'.repeat(64), size: bytes.length,
  }), /SHA-256/);
  await assert.rejects(client.uploadTranscriptAudio(revision, {
    filePath, sha256: sha, size: bytes.length - 1,
  }), /size/);
  await assert.rejects(client.uploadTranscriptAudio(revision, {
    filePath, sha256: sha, size: bytes.length, profile: 'off',
  }), /Audio sync is off/);
  await assert.rejects(client.uploadTranscriptAudio(revision, {
    filePath, sha256: sha, size: bytes.length, profile: 'opus-64',
  }), /audioSyncProfile/);
  await assert.rejects(client.uploadTranscriptAudio(revision, {
    filePath, sha256: sha, size: 128 * 1024 * 1024 + 1,
  }), /too large/);

  const destination = join(dataDir, 'audio', 'never.ogg');
  const valid = { revision, sha256: sha, size: bytes.length, profile: 'opus-24-mono' };
  // A manifest that carries a URL is rejected outright: addresses are derived.
  await assert.rejects(client.downloadTranscriptAudio({
    ...valid, url: 'https://evil.test/x.ogg',
  }, destination), /unknown field: url/);
  await assert.rejects(client.downloadTranscriptAudio({
    ...valid, sha256: 'nope',
  }, destination), /SHA-256/);
  await assert.rejects(client.downloadTranscriptAudio({
    ...valid, size: 0,
  }, destination), /size/);
  await assert.rejects(client.downloadTranscriptAudio({
    ...valid, profile: 'off',
  }, destination), /profile/);
  await assert.rejects(client.downloadTranscriptAudio({
    ...valid, size: 128 * 1024 * 1024 + 1,
  }, destination), /too large/);
  await assert.rejects(client.linkTranscriptAudio(revision, {
    ...valid, size: 'big',
  }), /size/);
  assert.equal(server.requests.length, baseline, 'validation never touches the network');

  // The manifest folder is created only by an upload: listing is read-only.
  assert.deepEqual([...(await client.listTranscriptAudioRevisions())], []);
  assert.equal(server.collections.has('/dav/french-listening/transcript-audio/'), false);
  assert.deepEqual(server.mkcols, []);

  // A destination is never overwritten, even when the download fails later.
  const taken = join(dataDir, 'taken.ogg');
  await writeFile(taken, Buffer.from('original'));
  await assert.rejects(client.downloadTranscriptAudio(valid, taken), /already exists/);
  assert.equal(await readFile(taken, 'utf8'), 'original');

  // A missing blob fails cleanly and leaves no partial file behind.
  await assert.rejects(client.downloadTranscriptAudio(valid, destination), /missing/);
  await assert.rejects(readFile(destination), /ENOENT/);
});

test('a download resolves only after the byte count and SHA-256 match', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);
  const saved = await client.saveTranscript({
    id: 'verify', title: 'Verify', source: 'rss', text: 'Bonjour',
  });
  const bytes = audioBytes(4, 30000);
  const filePath = await audioSource(t, bytes);
  const sha = sha256(bytes);
  await client.uploadTranscriptAudio(saved.revision, {
    filePath, sha256: sha, size: bytes.length, profile: 'opus-24-mono',
  });
  const manifest = await client.getTranscriptAudioManifest(saved.revision);
  const blobPath = `${AUDIO_BLOB_FOLDER}${sha}.ogg`;
  const destination = join(dataDir, 'verified.ogg');

  // Same length, different bytes: the SHA-256 check refuses the file.
  const tampered = Buffer.from(bytes);
  tampered[10] ^= 0xff;
  server.served.set(blobPath, tampered);
  await assert.rejects(
    client.downloadTranscriptAudio(manifest, destination),
    /SHA-256/,
  );
  await assert.rejects(readFile(destination), /ENOENT/);

  // A truncated body is refused by the declared length.
  server.served.set(blobPath, bytes.subarray(0, bytes.length - 1));
  await assert.rejects(
    client.downloadTranscriptAudio(manifest, destination),
    /size/,
  );
  await assert.rejects(readFile(destination), /ENOENT/);

  // The intact blob succeeds, and a damaged manifest is ignored on read.
  server.served.delete(blobPath);
  await client.downloadTranscriptAudio(manifest, destination);
  assert.deepEqual(await readFile(destination), bytes);
  server.files.set(
    `${AUDIO_MANIFEST_FOLDER}${saved.revision}.json`,
    Buffer.from('{"v":1}'),
  );
  assert.equal(await client.getTranscriptAudioManifest(saved.revision), null);
});

test('linking proves the blob exists, falling back to a verified stream when HEAD is unsupported', async t => {
  const server = await startFakeDav({ supportsHead: false });
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);
  const saved = await client.saveTranscript({
    id: 'fallback', title: 'Fallback', source: 'rss', text: 'Bonjour',
  });
  const bytes = audioBytes(5, 12000);
  const filePath = await audioSource(t, bytes);
  const sha = sha256(bytes);
  await client.uploadTranscriptAudio(saved.revision, {
    filePath, sha256: sha, size: bytes.length, profile: 'opus-24-mono',
  });
  const manifest = await client.getTranscriptAudioManifest(saved.revision);
  const edited = await client.updateTranscript({
    id: 'fallback', revision: saved.revision, text: 'Salut',
  });

  const linked = await client.linkTranscriptAudio(edited.revision, manifest);
  assert.equal(linked.linked, true);
  assert.ok(server.requests.includes(`GET ${AUDIO_BLOB_FOLDER}${sha}.ogg`),
    'the streamed SHA-256 check replaced the unsupported HEAD');

  // A manifest can never point at audio this account does not hold, and
  // tampered bytes are refused before a manifest is written.
  await assert.rejects(client.linkTranscriptAudio('c'.repeat(64), {
    revision: 'c'.repeat(64),
    sha256: 'd'.repeat(64),
    size: 12000,
    profile: 'opus-24-mono',
  }), /missing/);
  const tampered = Buffer.from(bytes);
  tampered[0] ^= 0xff;
  server.served.set(`${AUDIO_BLOB_FOLDER}${sha}.ogg`, tampered);
  await assert.rejects(
    client.linkTranscriptAudio('e'.repeat(64), manifest),
    /SHA-256/,
  );
  assert.equal(manifestFiles(server).length, 2);
});

test('an audio transport failure is reported and leaves the manifest unwritten', async t => {
  const server = await startFakeDav({ requireAuth: true });
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);
  const saved = await client.saveTranscript({
    id: 'transport', title: 'Transport', source: 'rss', text: 'Bonjour',
  });
  const bytes = audioBytes(7, 15000);
  const filePath = await audioSource(t, bytes);
  const sha = sha256(bytes);
  const input = { filePath, sha256: sha, size: bytes.length, profile: 'opus-24-mono' };

  server.faults.PUT = 1;
  await assert.rejects(client.uploadTranscriptAudio(saved.revision, input), /HTTP 500/);
  assert.deepEqual(manifestFiles(server), [], 'the manifest waits for its blob');
  assert.equal(server.files.has(`${AUDIO_BLOB_FOLDER}${sha}.ogg`), false);

  // The caller keeps its pending revision; a retry settles it.
  const retried = await client.uploadTranscriptAudio(saved.revision, input);
  assert.equal(retried.uploaded, true);
  assert.equal(manifestFiles(server).length, 1);

  // Audio is independent of the subtitle sync, whose result shape is unchanged.
  assert.deepEqual(await client.syncTranscripts(), { uploaded: 1, downloaded: 0, conflicts: 0 });

  // Switching accounts changes the credentials used by the next call only.
  await client.setWebdavSettings({ username: 'bob' });
  await assert.rejects(client.listTranscriptAudioRevisions(), /authentication failed/);
  await client.setWebdavSettings({ username: 'alice', password: SECRET });
  assert.deepEqual([...(await client.listTranscriptAudioRevisions())], [saved.revision]);
});

test('an aborted audio transfer leaves no manifest and no partial file', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);
  const saved = await client.saveTranscript({
    id: 'abort', title: 'Abort', source: 'rss', text: 'Bonjour',
  });
  const bytes = audioBytes(8, 11000);
  const filePath = await audioSource(t, bytes);
  const sha = sha256(bytes);
  const input = { filePath, sha256: sha, size: bytes.length, profile: 'opus-24-mono' };

  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(
    client.uploadTranscriptAudio(saved.revision, { ...input, signal: stopped.signal }),
    /cancelled/,
  );
  assert.deepEqual(manifestFiles(server), []);

  await client.uploadTranscriptAudio(saved.revision, input);
  const manifest = await client.getTranscriptAudioManifest(saved.revision);
  const destination = join(dataDir, 'aborted.ogg');
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(
    client.downloadTranscriptAudio(manifest, destination, { signal: cancelled.signal }),
    /cancelled/,
  );
  await assert.rejects(readFile(destination), /ENOENT/);
});

test('saveTranscript pairs the published revision before it is written', async t => {
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });

  const published = [];
  const saved = await client.saveTranscript({
    id: 'pair', title: 'Pair', source: 'rss', text: 'Bonjour',
  }, {
    beforeWrite: async record => { published.push(record); },
  });
  assert.deepEqual(published, [saved]);
  assert.equal(saved.revision, record(saved).digest);
  assert.equal((await client.getTranscript('pair')).revision, saved.revision);

  // A throw aborts the save before anything is archived or written.
  await assert.rejects(client.saveTranscript({
    id: 'untouched', title: 'Untouched', source: 'rss', text: 'x',
  }, {
    beforeWrite: async () => { throw new Error('pairing failed'); },
  }), /pairing failed/);
  assert.equal(await client.getTranscript('untouched'), null);

  // The old call style is unchanged, and listings expose the revision.
  const legacy = await client.saveTranscript({
    id: 'legacy-audio', title: 'Legacy', source: 'rss', text: 'y',
  });
  const listed = (await client.listCurrentTranscripts())
    .find(item => item.id === 'legacy-audio');
  assert.deepEqual(listed, {
    id: 'legacy-audio',
    title: 'Legacy',
    source: 'rss',
    text: 'y',
    savedAt: legacy.savedAt,
    revision: legacy.revision,
  });

  await assert.rejects(
    client.saveTranscript({ id: 'bad', text: 'z' }, { beforeWrite: 'no' }),
    /beforeWrite/,
  );
});

test('revision inventory groups current and archived text while remote lookup stays read-only', async t => {
  const server = await startFakeDav({ requireAuth: true });
  t.after(() => server.close());
  const dirA = await temporaryDirectory(t);
  const dirB = await temporaryDirectory(t);
  const dirC = await temporaryDirectory(t);
  const clientA = createTranscriptLibrary({ dataDir: dirA, safeStorage: fakeSafeStorage() });
  const clientB = createTranscriptLibrary({ dataDir: dirB, safeStorage: fakeSafeStorage() });
  const unconfigured = createTranscriptLibrary({ dataDir: dirC, safeStorage: fakeSafeStorage() });
  await settings(clientA, server);
  await settings(clientB, server);

  const id = 'https://example.test/feed/inventory';
  const saved = await clientA.saveTranscript({
    id, title: 'Inventory', source: 'rss', text: 'Bonjour',
  });
  const edited = await clientA.updateTranscript({
    id, revision: saved.revision, text: 'Bonjour tout le monde',
  });

  const expectedRevisions = [saved.revision, edited.revision].sort();
  const all = await clientA.listTranscriptRevisions();
  assert.deepEqual(all.map(item => item.revision).sort(), expectedRevisions);
  assert.deepEqual(
    (await clientA.listTranscriptRevisions(id)).map(item => item.revision).sort(),
    expectedRevisions,
  );
  assert.deepEqual(await clientA.listTranscriptRevisions('missing-episode'), []);
  await assert.rejects(clientA.listTranscriptRevisions(''), /Transcript id/);
  assert.deepEqual(await clientB.listTranscriptRevisions(), []);

  await clientA.syncTranscripts();
  const putsBefore = server.puts;
  const mkcolsBefore = server.mkcols.length;
  assert.deepEqual(await clientB.getRemoteTranscriptRevision(edited.revision), edited);
  assert.deepEqual(await clientB.getRemoteTranscriptRevision(saved.revision), saved);
  assert.equal(await clientB.getRemoteTranscriptRevision('f'.repeat(64)), null);
  assert.equal(server.puts, putsBefore, 'remote fallback never uploads');
  assert.equal(server.mkcols.length, mkcolsBefore, 'remote fallback never creates folders');

  const damaged = 'a'.repeat(64);
  server.files.set(
    `/dav/french-listening/transcripts/${damaged}.json`,
    Buffer.from('{"v":1}'),
  );
  assert.equal(await clientB.getRemoteTranscriptRevision(damaged), null);

  // Unconfigured reads are empty and never create remote folders.
  assert.deepEqual([...(await unconfigured.listDeletedAudioEpisodes())], []);
  assert.equal(await unconfigured.isTranscriptAudioDeleted(id), false);
  assert.equal(await unconfigured.getRemoteTranscriptRevision(edited.revision), null);
  assert.deepEqual([...(await unconfigured.listTranscriptAudioRevisions())], []);
  assert.deepEqual(server.mkcols.slice(mkcolsBefore), []);
});

test('deleting episode audio marks the episode and revisions, keeps shared blobs, then reclaims', async t => {
  const server = await startFakeDav({ requireAuth: true });
  t.after(() => server.close());
  const dirA = await temporaryDirectory(t);
  const dirB = await temporaryDirectory(t);
  const clientA = createTranscriptLibrary({ dataDir: dirA, safeStorage: fakeSafeStorage() });
  const clientB = createTranscriptLibrary({ dataDir: dirB, safeStorage: fakeSafeStorage() });
  await audioSettings(clientA, server, 'opus-32-stereo');
  await settings(clientB, server);

  const id = 'https://example.test/feed/delete-shared';
  const saved = await clientA.saveTranscript({
    id, title: 'Delete shared', source: 'rss', text: 'Bonjour',
  });
  const bytes = audioBytes(11, 21000);
  const filePath = await audioSource(t, bytes, 'shared.ogg');
  const digest = sha256(bytes);
  await clientA.uploadTranscriptAudio(saved.revision, {
    filePath, sha256: digest, size: bytes.length,
  });
  const manifest = await clientA.getTranscriptAudioManifest(saved.revision);
  const edited = await clientA.updateTranscript({
    id, revision: saved.revision, text: 'Bonjour tout le monde',
  });
  await clientA.linkTranscriptAudio(edited.revision, manifest);

  const expectedSettings = await clientA.getWebdavSettings();
  const first = await clientA.deleteTranscriptAudio([saved.revision], {
    episodeId: id,
    expectedSettings,
  });
  assert.deepEqual(first, {
    episode: sha256(id),
    deleted: [saved.revision],
    alreadyDeleted: [],
    failed: [],
    reclaimed: [],
  });

  const markerPath = `${AUDIO_DELETION_FOLDER}${sha256(id)}.json`;
  assert.deepEqual(JSON.parse(server.files.get(markerPath).toString('utf8')), {
    v: 1,
    episode: sha256(id),
    deleted: true,
  });
  const tombstonePath = `${AUDIO_MANIFEST_FOLDER}${saved.revision}.json`;
  assert.deepEqual(JSON.parse(server.files.get(tombstonePath).toString('utf8')), {
    v: 1,
    revision: saved.revision,
    deleted: true,
    sha256: digest,
  });
  // The same blob is still referenced by the edited revision.
  assert.equal(server.files.has(`${AUDIO_BLOB_FOLDER}${digest}.ogg`), true);
  assert.deepEqual(await clientB.getTranscriptAudioRecord(saved.revision), {
    revision: saved.revision,
    deleted: true,
    sha256: digest,
  });
  assert.deepEqual(await clientB.getTranscriptAudioRecord(edited.revision), {
    ...manifest,
    revision: edited.revision,
    deleted: false,
  });
  assert.deepEqual(await clientB.getTranscriptAudioRecord('c'.repeat(64)), null);
  // 0.2.4 behavior: the tombstone is an invalid manifest and reads as no audio.
  assert.equal(await clientB.getTranscriptAudioManifest(saved.revision), null);
  assert.deepEqual(
    [...(await clientB.listTranscriptAudioRevisions())].sort(),
    [saved.revision, edited.revision].sort(),
  );
  assert.equal(await clientB.isTranscriptAudioDeleted(id), true);
  assert.equal(await clientB.isTranscriptAudioDeleted('some-other-episode'), false);
  assert.deepEqual([...(await clientB.listDeletedAudioEpisodes())], [sha256(id)]);

  const second = await clientA.deleteTranscriptAudio([edited.revision], {
    episodeId: id,
    expectedSettings,
  });
  assert.deepEqual(second.deleted, [edited.revision]);
  assert.deepEqual(second.reclaimed, [digest]);
  assert.equal(server.files.has(`${AUDIO_BLOB_FOLDER}${digest}.ogg`), false);

  // Repeating the call rewrites no sidecar; the stored tombstone sha still
  // allows a later cleanup retry.
  const putsBefore = server.puts;
  const repeated = await clientA.deleteTranscriptAudio(
    [saved.revision, edited.revision],
    { episodeId: id, expectedSettings },
  );
  assert.deepEqual(repeated.deleted, []);
  assert.deepEqual(repeated.alreadyDeleted.sort(), [saved.revision, edited.revision].sort());
  assert.equal(server.puts, putsBefore);
  assert.equal(await clientA.getTranscript(id).then(item => item.revision), edited.revision);
});

test('deletion marks the episode before tombstones and preserves partial writes for retry', async t => {
  const server = await startFakeDav({ requireAuth: true });
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await audioSettings(client, server, 'opus-24-mono');

  const id = 'https://example.test/feed/partial';
  const saved = await client.saveTranscript({
    id, title: 'Partial', source: 'rss', text: 'Bonjour',
  });
  const firstBytes = audioBytes(12, 13000);
  const firstPath = await audioSource(t, firstBytes, 'first.ogg');
  const firstDigest = sha256(firstBytes);
  await client.uploadTranscriptAudio(saved.revision, {
    filePath: firstPath, sha256: firstDigest, size: firstBytes.length,
  });
  const edited = await client.updateTranscript({
    id, revision: saved.revision, text: 'Salut',
  });
  const secondBytes = audioBytes(13, 14000);
  const secondPath = await audioSource(t, secondBytes, 'second.ogg');
  const secondDigest = sha256(secondBytes);
  await client.uploadTranscriptAudio(edited.revision, {
    filePath: secondPath, sha256: secondDigest, size: secondBytes.length,
  });
  const expectedSettings = await client.getWebdavSettings();

  // A marker-only call writes the stable marker without touching revisions.
  const marked = await client.deleteTranscriptAudio([], { episodeId: id, expectedSettings });
  assert.deepEqual(marked, {
    episode: sha256(id), deleted: [], alreadyDeleted: [], failed: [], reclaimed: [],
  });
  assert.equal(server.files.has(`${AUDIO_DELETION_FOLDER}${sha256(id)}.json`), true);
  assert.deepEqual(manifestFiles(server).sort(), [
    `${AUDIO_MANIFEST_FOLDER}${saved.revision}.json`,
    `${AUDIO_MANIFEST_FOLDER}${edited.revision}.json`,
  ].sort());
  assert.deepEqual(server.deletes, []);

  // One tombstone write fails; the other succeeds and is not rolled back.
  server.faults.PUT = 1;
  await assert.rejects(
    client.deleteTranscriptAudio([saved.revision, edited.revision], { expectedSettings }),
    error => {
      assert.equal(error.code, 'ERR_AUDIO_DELETE_PARTIAL');
      assert.deepEqual(error.result.deleted, [edited.revision]);
      assert.deepEqual(error.result.failed.map(item => item.revision), [saved.revision]);
      return true;
    },
  );
  assert.deepEqual(
    JSON.parse(
      server.files.get(`${AUDIO_MANIFEST_FOLDER}${edited.revision}.json`).toString('utf8'),
    ).deleted,
    true,
  );
  assert.equal(
    JSON.parse(
      server.files.get(`${AUDIO_MANIFEST_FOLDER}${saved.revision}.json`).toString('utf8'),
    ).profile,
    'opus-24-mono',
  );
  assert.equal(server.files.has(`${AUDIO_BLOB_FOLDER}${secondDigest}.ogg`), false);

  // Retry completes the failed revision; the already written tombstone is kept.
  server.faults.PUT = 0;
  const retried = await client.deleteTranscriptAudio(
    [saved.revision, edited.revision],
    { episodeId: id, expectedSettings },
  );
  assert.deepEqual(retried.deleted, [saved.revision]);
  assert.deepEqual(retried.alreadyDeleted, [edited.revision]);
  assert.deepEqual(retried.failed, []);
  assert.deepEqual(retried.reclaimed, [firstDigest]);
  assert.deepEqual(manifestFiles(server).sort(), [
    `${AUDIO_MANIFEST_FOLDER}${saved.revision}.json`,
    `${AUDIO_MANIFEST_FOLDER}${edited.revision}.json`,
  ].sort());
  assert.equal(await client.getTranscriptAudioManifest(saved.revision), null);
  assert.equal(await client.getTranscriptAudioManifest(edited.revision), null);
  assert.equal(
    (await client.getTranscriptAudioRecord(saved.revision)).sha256,
    firstDigest,
  );
});

test('a rejected blob DELETE is reported as reclaimError after the tombstone succeeds', async t => {
  const server = await startFakeDav({ supportsDelete: false });
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);
  const id = 'https://example.test/feed/rejected-delete';
  const saved = await client.saveTranscript({
    id, title: 'Rejected delete', source: 'rss', text: 'Bonjour',
  });
  const bytes = audioBytes(15, 10000);
  const filePath = await audioSource(t, bytes, 'rejected.ogg');
  const digest = sha256(bytes);
  await client.uploadTranscriptAudio(saved.revision, {
    filePath, sha256: digest, size: bytes.length, profile: 'opus-24-mono',
  });
  const expectedSettings = await client.getWebdavSettings();

  const result = await client.deleteTranscriptAudio([saved.revision], {
    episodeId: id, expectedSettings,
  });
  assert.deepEqual(result.deleted, [saved.revision]);
  assert.deepEqual(result.reclaimed, []);
  assert.match(result.reclaimError, /HTTP 405/);
  // The deletion itself is complete even though the bytes remain.
  assert.equal(await client.getTranscriptAudioManifest(saved.revision), null);
  assert.equal(server.files.has(`${AUDIO_BLOB_FOLDER}${digest}.ogg`), true);
  assert.equal(server.files.has(`${AUDIO_DELETION_FOLDER}${sha256(id)}.json`), true);
});

test('deletion refuses invalid or stale-scope input before networking and never touches other episodes', async t => {
  const server = await startFakeDav({ requireAuth: true });
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await audioSettings(client, server, 'opus-24-mono');
  const expectedSettings = await client.getWebdavSettings();

  const id = 'https://example.test/feed/validated';
  const saved = await client.saveTranscript({
    id, title: 'Validated', source: 'rss', text: 'Bonjour',
  });
  const bytes = audioBytes(14, 9000);
  const filePath = await audioSource(t, bytes, 'validated.ogg');
  const digest = sha256(bytes);
  await client.uploadTranscriptAudio(saved.revision, {
    filePath, sha256: digest, size: bytes.length,
  });
  const baseline = server.requests.length;

  await assert.rejects(client.deleteTranscriptAudio(saved.revision), /array of revisions/);
  await assert.rejects(client.deleteTranscriptAudio(['not-a-revision']), /64-character/);
  await assert.rejects(
    client.deleteTranscriptAudio([saved.revision], { episodeId: '' }),
    /Transcript id/,
  );
  await assert.rejects(
    client.deleteTranscriptAudio([saved.revision], null),
    /options must be an object/,
  );
  await assert.rejects(
    client.deleteTranscriptAudio([saved.revision], {
      expectedSettings: { url: server.url },
    }),
    /Expected WebDAV username/,
  );
  await assert.rejects(
    client.deleteTranscriptAudio([saved.revision], {
      expectedSettings: { url: 'not a url', username: 'alice' },
    }),
    /URL/,
  );
  await assert.rejects(
    client.deleteTranscriptAudio([saved.revision], {
      expectedSettings: { url: server.url, username: 'bob' },
    }),
    /settings changed/,
  );
  await assert.rejects(
    client.deleteTranscriptAudio([saved.revision], {
      expectedSettings: { url: 'https://other.test/dav/', username: 'alice' },
    }),
    /settings changed/,
  );
  assert.equal(server.requests.length, baseline, 'refusals happen before remote changes');
  assert.equal(server.files.has(`${AUDIO_MANIFEST_FOLDER}${saved.revision}.json`), true);
  assert.equal(server.files.has(`${AUDIO_BLOB_FOLDER}${digest}.ogg`), true);
  assert.deepEqual(server.deletes, []);

  // A revision without a manifest still gets a sentinel tombstone, so an older
  // publisher skips the slot without inventing a blob to delete.
  const localOnly = await client.saveTranscript({
    id: 'local-only', title: 'Local only', source: 'rss', text: 'Bonjour',
  });
  const localResult = await client.deleteTranscriptAudio([localOnly.revision], {
    episodeId: 'local-only', expectedSettings,
  });
  assert.deepEqual(localResult.deleted, [localOnly.revision]);
  assert.deepEqual(localResult.reclaimed, []);
  assert.deepEqual(
    JSON.parse(
      server.files.get(`${AUDIO_MANIFEST_FOLDER}${localOnly.revision}.json`).toString('utf8'),
    ),
    {
      v: 1, revision: localOnly.revision, deleted: true, sha256: '0'.repeat(64),
    },
  );
  assert.equal(await client.getTranscriptAudioManifest(localOnly.revision), null);
  assert.deepEqual(await client.getTranscriptAudioRecord(localOnly.revision), {
    revision: localOnly.revision,
    deleted: true,
    sha256: '0'.repeat(64),
  });

  // A blob shared with another episode (content-addressed) is retained until
  // that episode's manifest is gone too.
  const other = await client.saveTranscript({
    id: 'https://example.test/feed/other', title: 'Other', source: 'rss', text: 'Salut',
  });
  await client.uploadTranscriptAudio(other.revision, {
    filePath, sha256: digest, size: bytes.length,
  });
  const firstDelete = await client.deleteTranscriptAudio([saved.revision], {
    episodeId: id, expectedSettings,
  });
  assert.deepEqual(firstDelete.reclaimed, []);
  assert.equal(server.files.has(`${AUDIO_BLOB_FOLDER}${digest}.ogg`), true);
  const finalDelete = await client.deleteTranscriptAudio([other.revision], {
    episodeId: other.id, expectedSettings,
  });
  assert.deepEqual(finalDelete.reclaimed, [digest]);
  assert.equal(server.files.has(`${AUDIO_BLOB_FOLDER}${digest}.ogg`), false);
});

test('manual upload publishes a fresh saved revision without audio sync enabled', async t => {
  const server = await startFakeDav({ requireAuth: true });
  t.after(() => server.close());
  const dirA = await temporaryDirectory(t);
  const dirB = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir: dirA, safeStorage: fakeSafeStorage() });
  const reader = createTranscriptLibrary({ dataDir: dirB, safeStorage: fakeSafeStorage() });
  // Automatic audio publishing stays off; the explicit profile is enough.
  await settings(client, server);
  await settings(reader, server);

  const id = JSON.stringify(['rss', 'https://example.test/feed.xml', 'fresh']);
  const saved = await client.saveTranscript({
    id, title: 'Fresh', source: 'https://example.test/feed.xml', text: 'Bonjour',
  });
  const bytes = audioBytes(21, 17000);
  const filePath = await audioSource(t, bytes, 'fresh.ogg');
  const digest = sha256(bytes);
  const expectedSettings = await client.getWebdavSettings();
  assert.equal(expectedSettings.audioSyncProfile, undefined);

  const manifest = {
    revision: saved.revision,
    sha256: digest,
    size: bytes.length,
    profile: 'opus-24-mono',
  };
  assert.deepEqual(await client.uploadPodcastAudio(saved, {
    episodeId: id,
    filePath,
    sha256: digest,
    size: bytes.length,
    profile: 'opus-24-mono',
    expectedSettings,
  }), { manifest, uploaded: true });

  // The saved subtitle sidecar is readable by a device that never synced it.
  const remoteRecord = `/dav/french-listening/transcripts/${saved.revision}.json`;
  assert.deepEqual(JSON.parse(server.files.get(remoteRecord).toString('utf8')), record(saved));
  assert.deepEqual(await reader.getRemoteTranscriptRevision(saved.revision), saved);

  // A regular v1 manifest, so an existing 0.2.4 reader sees exactly its usual
  // shape and no deletion field.
  const manifestPath = `${AUDIO_MANIFEST_FOLDER}${saved.revision}.json`;
  assert.deepEqual(JSON.parse(server.files.get(manifestPath).toString('utf8')), {
    v: 1, ...manifest,
  });
  assert.deepEqual(await reader.getTranscriptAudioManifest(saved.revision), manifest);
  const destination = join(dirB, 'fresh.ogg');
  await reader.downloadTranscriptAudio(manifest, destination);
  assert.deepEqual(await readFile(destination), bytes);

  // No deletion state is invented for a row that never had any.
  assert.equal(server.files.has(`${AUDIO_DELETION_FOLDER}${sha256(id)}.json`), false);
  assert.equal(await reader.isTranscriptAudioDeleted(id), false);

  // Repeating the manual sync writes nothing and reports no change.
  const puts = server.puts;
  assert.deepEqual(await client.uploadPodcastAudio(saved, {
    episodeId: id,
    filePath,
    sha256: digest,
    size: bytes.length,
    profile: 'opus-24-mono',
    expectedSettings,
  }), { manifest, uploaded: false });
  assert.equal(server.puts, puts);
  assert.deepEqual(manifestFiles(server), [manifestPath]);
  assert.deepEqual(blobFiles(server), [`${AUDIO_BLOB_FOLDER}${digest}.ogg`]);
});

test('manual upload restores a deleted revision and clears its episode marker', async t => {
  const server = await startFakeDav({ requireAuth: true });
  t.after(() => server.close());
  const dirA = await temporaryDirectory(t);
  const dirB = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir: dirA, safeStorage: fakeSafeStorage() });
  const reader = createTranscriptLibrary({ dataDir: dirB, safeStorage: fakeSafeStorage() });
  await audioSettings(client, server, 'opus-32-stereo');
  await settings(reader, server);

  const id = JSON.stringify(['rss', 'https://example.test/feed.xml', 'restore']);
  const saved = await client.saveTranscript({
    id, title: 'Restore', source: 'Radio', text: 'Bonjour',
  });
  const bytes = audioBytes(22, 26000);
  const filePath = await audioSource(t, bytes, 'restore.ogg');
  const digest = sha256(bytes);
  await client.uploadTranscriptAudio(saved.revision, {
    filePath, sha256: digest, size: bytes.length, profile: 'opus-32-stereo',
  });
  const expectedSettings = await client.getWebdavSettings();
  const removed = await client.deleteTranscriptAudio([saved.revision], {
    episodeId: id, expectedSettings,
  });
  assert.deepEqual(removed.reclaimed, [digest]);
  const markerPath = `${AUDIO_DELETION_FOLDER}${sha256(id)}.json`;
  assert.equal(server.files.has(markerPath), true);
  assert.equal(await reader.getTranscriptAudioManifest(saved.revision), null);

  // The manual sync carries its own profile and ignores the global setting.
  await client.setWebdavSettings({ audioSyncProfile: 'off' });
  const manifest = {
    revision: saved.revision,
    sha256: digest,
    size: bytes.length,
    profile: 'opus-32-stereo',
  };
  assert.deepEqual(await client.uploadPodcastAudio(saved, {
    episodeId: id,
    filePath,
    sha256: digest,
    size: bytes.length,
    profile: 'opus-32-stereo',
    expectedSettings,
  }), { manifest, uploaded: true });

  // The tombstone became a normal manifest that old readers accept.
  assert.equal(server.files.has(markerPath), false);
  assert.equal(server.files.has(`${AUDIO_BLOB_FOLDER}${digest}.ogg`), true);
  assert.deepEqual(
    JSON.parse(server.files.get(`${AUDIO_MANIFEST_FOLDER}${saved.revision}.json`).toString('utf8')),
    { v: 1, ...manifest },
  );
  assert.deepEqual(await reader.getTranscriptAudioManifest(saved.revision), manifest);
  assert.deepEqual(await reader.getTranscriptAudioRecord(saved.revision), {
    ...manifest, deleted: false,
  });
  assert.equal(await reader.isTranscriptAudioDeleted(id), false);
  const destination = join(dirB, 'restored.ogg');
  await reader.downloadTranscriptAudio(manifest, destination);
  assert.deepEqual(await readFile(destination), bytes);

  // A repeated call is a no-op.
  const puts = server.puts;
  assert.deepEqual(await client.uploadPodcastAudio(saved, {
    episodeId: id,
    filePath,
    sha256: digest,
    size: bytes.length,
    profile: 'opus-32-stereo',
    expectedSettings,
  }), { manifest, uploaded: false });
  assert.equal(server.puts, puts);

  // A live manifest is immutable: different local bytes never overwrite it and
  // their orphaned blob is not uploaded.
  const otherBytes = audioBytes(23, 12000);
  const otherPath = await audioSource(t, otherBytes, 'different.ogg');
  const otherDigest = sha256(otherBytes);
  assert.deepEqual(await client.uploadPodcastAudio(saved, {
    episodeId: id,
    filePath: otherPath,
    sha256: otherDigest,
    size: otherBytes.length,
    profile: 'opus-24-mono',
    expectedSettings,
  }), { manifest, uploaded: false });
  assert.deepEqual(await reader.getTranscriptAudioManifest(saved.revision), manifest);
  assert.equal(server.files.has(`${AUDIO_BLOB_FOLDER}${otherDigest}.ogg`), false);
});

test('manual upload heals a missing blob only from exact local bytes', async t => {
  const server = await startFakeDav({ requireAuth: true });
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);

  const id = JSON.stringify(['rss', 'https://example.test/feed.xml', 'heal']);
  const saved = await client.saveTranscript({
    id, title: 'Heal', source: 'Radio', text: 'Bonjour',
  });
  const bytes = audioBytes(28, 16000);
  const filePath = await audioSource(t, bytes, 'heal.ogg');
  const digest = sha256(bytes);
  const expectedSettings = await client.getWebdavSettings();
  const input = {
    episodeId: id,
    filePath,
    sha256: digest,
    size: bytes.length,
    profile: 'opus-24-mono',
    expectedSettings,
  };
  const manifest = {
    revision: saved.revision, sha256: digest, size: bytes.length, profile: 'opus-24-mono',
  };
  assert.deepEqual(await client.uploadPodcastAudio(saved, input), {
    manifest, uploaded: true,
  });

  // The remote blob disappears while the manifest stays live. The manifest is
  // never rewritten; only the exact local bytes restore the missing blob.
  const blobPath = `${AUDIO_BLOB_FOLDER}${digest}.ogg`;
  server.files.delete(blobPath);
  assert.deepEqual(await client.uploadPodcastAudio(saved, input), {
    manifest, uploaded: true,
  });
  assert.deepEqual(server.files.get(blobPath), bytes);
  const puts = server.puts;

  // With the blob intact the same press uploads nothing.
  assert.deepEqual(await client.uploadPodcastAudio(saved, input), {
    manifest, uploaded: false,
  });
  assert.equal(server.puts, puts);

  // Different local bytes cannot heal that manifest: the missing blob stays an
  // error instead of being replaced by an unrelated one.
  server.files.delete(blobPath);
  const otherBytes = audioBytes(29, 9000);
  const otherPath = await audioSource(t, otherBytes, 'unmatched.ogg');
  await assert.rejects(client.uploadPodcastAudio(saved, {
    ...input,
    filePath: otherPath,
    sha256: sha256(otherBytes),
    size: otherBytes.length,
  }), /missing/);
  assert.equal(server.files.has(blobPath), false);
});

test('a live manifest published during manual upload stays authoritative', async t => {
  const server = await startFakeDav({ requireAuth: true });
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);

  const id = JSON.stringify(['rss', 'https://example.test/feed.xml', 'race']);
  const saved = await client.saveTranscript({
    id, title: 'Race', source: 'Radio', text: 'Bonjour',
  });
  const bytes = audioBytes(30, 14000);
  const filePath = await audioSource(t, bytes, 'race.ogg');
  const digest = sha256(bytes);
  const expectedSettings = await client.getWebdavSettings();

  const publishedBytes = audioBytes(31, 7000);
  const published = {
    revision: saved.revision,
    sha256: sha256(publishedBytes),
    size: publishedBytes.length,
    profile: 'opus-32-stereo',
  };
  const manifestPath = `${AUDIO_MANIFEST_FOLDER}${saved.revision}.json`;
  const publishedBlob = `${AUDIO_BLOB_FOLDER}${published.sha256}.ogg`;
  server.beforePut.set(manifestPath, async () => {
    server.files.set(manifestPath, Buffer.from(JSON.stringify({ v: 1, ...published })));
    server.files.set(publishedBlob, publishedBytes);
  });

  // The empty-slot commit is conditional, so another device's manifest wins,
  // its blob is verified, and this call never overwrites either file.
  assert.deepEqual(await client.uploadPodcastAudio(saved, {
    episodeId: id,
    filePath,
    sha256: digest,
    size: bytes.length,
    profile: 'opus-24-mono',
    expectedSettings,
  }), { manifest: published, uploaded: false });
  assert.deepEqual(
    JSON.parse(server.files.get(manifestPath).toString('utf8')),
    { v: 1, ...published },
  );
  assert.deepEqual(server.files.get(publishedBlob), publishedBytes);
  assert.deepEqual(await client.getTranscriptAudioManifest(saved.revision), published);
});

test('a failed manual restore keeps the marker and a retry completes it', async t => {
  const server = await startFakeDav({ requireAuth: true });
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await audioSettings(client, server, 'opus-24-mono');

  const id = JSON.stringify(['rss', 'https://example.test/feed.xml', 'retry']);
  const saved = await client.saveTranscript({
    id, title: 'Retry', source: 'Radio', text: 'Bonjour',
  });
  const bytes = audioBytes(24, 19000);
  const filePath = await audioSource(t, bytes, 'retry.ogg');
  const digest = sha256(bytes);
  await client.uploadTranscriptAudio(saved.revision, {
    filePath, sha256: digest, size: bytes.length,
  });
  const expectedSettings = await client.getWebdavSettings();
  await client.deleteTranscriptAudio([saved.revision], { episodeId: id, expectedSettings });

  const manifestPath = `${AUDIO_MANIFEST_FOLDER}${saved.revision}.json`;
  const markerPath = `${AUDIO_DELETION_FOLDER}${sha256(id)}.json`;
  const input = {
    episodeId: id,
    filePath,
    sha256: digest,
    size: bytes.length,
    profile: 'opus-24-mono',
    expectedSettings,
  };
  const manifest = {
    revision: saved.revision, sha256: digest, size: bytes.length, profile: 'opus-24-mono',
  };

  // The manifest write fails after its blob is already addressable: the marker
  // and tombstone stay, so playback remains suppressed and nothing dangles.
  server.pathFaults.set(`PUT ${manifestPath}`, 1);
  await assert.rejects(client.uploadPodcastAudio(saved, input), /HTTP 500/);
  assert.equal(server.files.has(markerPath), true);
  assert.equal(JSON.parse(server.files.get(manifestPath).toString('utf8')).deleted, true);
  assert.equal(await client.getTranscriptAudioManifest(saved.revision), null);
  assert.equal(server.files.has(`${AUDIO_BLOB_FOLDER}${digest}.ogg`), true);

  // The same call finishes once the earlier step can complete.
  assert.deepEqual(await client.uploadPodcastAudio(saved, input), {
    manifest, uploaded: true,
  });
  assert.equal(server.files.has(markerPath), false);
  assert.deepEqual(await client.getTranscriptAudioManifest(saved.revision), manifest);

  // A marker that reappears (another device deleted the audio) is cleared
  // without rewriting the immutable manifest.
  server.files.set(markerPath, Buffer.from(JSON.stringify({
    v: 1, episode: sha256(id), deleted: true,
  })));
  const puts = server.puts;
  assert.deepEqual(await client.uploadPodcastAudio(saved, input), {
    manifest, uploaded: true,
  });
  assert.equal(server.files.has(markerPath), false);
  assert.equal(server.puts, puts);

  // A failed marker DELETE leaves the manifest live and the marker in place;
  // the next call only clears the marker.
  server.files.set(markerPath, Buffer.from(JSON.stringify({
    v: 1, episode: sha256(id), deleted: true,
  })));
  server.pathFaults.set(`DELETE ${markerPath}`, 1);
  await assert.rejects(client.uploadPodcastAudio(saved, input), /HTTP 500/);
  assert.equal(server.files.has(markerPath), true);
  assert.deepEqual(await client.getTranscriptAudioManifest(saved.revision), manifest);
  assert.deepEqual(await client.uploadPodcastAudio(saved, input), {
    manifest, uploaded: true,
  });
  assert.equal(server.files.has(markerPath), false);
  assert.deepEqual(await client.uploadPodcastAudio(saved, input), {
    manifest, uploaded: false,
  });
});

test('manual upload validates record, profile and account before networking', async t => {
  const server = await startFakeDav({ requireAuth: true });
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });

  const id = JSON.stringify(['rss', 'https://example.test/feed.xml', 'validation']);
  const saved = await client.saveTranscript({
    id, title: 'Validation', source: 'Radio', text: 'Bonjour',
  });
  const bytes = audioBytes(25, 11000);
  const filePath = await audioSource(t, bytes, 'validation.ogg');
  const digest = sha256(bytes);

  await assert.rejects(client.uploadPodcastAudio(saved, {
    episodeId: id,
    filePath,
    sha256: digest,
    size: bytes.length,
    profile: 'opus-24-mono',
    expectedSettings: { url: server.url, username: 'alice' },
  }), /not configured/);
  assert.equal(server.requests.length, 0);

  await settings(client, server);
  const expectedSettings = await client.getWebdavSettings();
  const baseline = server.requests.length;
  const base = {
    episodeId: id,
    filePath,
    sha256: digest,
    size: bytes.length,
    profile: 'opus-24-mono',
    expectedSettings,
  };

  await assert.rejects(
    client.uploadPodcastAudio({ ...saved, revision: 'b'.repeat(64) }, base),
    /revision does not match/,
  );
  await assert.rejects(
    client.uploadPodcastAudio({ ...saved, revision: 'not-a-revision' }, base),
    /revision/,
  );
  await assert.rejects(client.uploadPodcastAudio(saved, { ...base, profile: 'off' }), /profile/);
  await assert.rejects(
    client.uploadPodcastAudio(saved, { ...base, profile: undefined }), /profile/,
  );
  await assert.rejects(client.uploadPodcastAudio(saved, { ...base, sha256: 'nope' }), /SHA-256/);
  await assert.rejects(client.uploadPodcastAudio(saved, { ...base, size: 0 }), /size/);
  await assert.rejects(
    client.uploadPodcastAudio(saved, { ...base, size: 128 * 1024 * 1024 + 1 }),
    /too large/,
  );
  await assert.rejects(
    client.uploadPodcastAudio(saved, {
      ...base, filePath: join(dataDir, 'missing.ogg'),
    }),
    /missing/,
  );
  await assert.rejects(
    client.uploadPodcastAudio(saved, { ...base, episodeId: '' }),
    /Transcript id/,
  );
  await assert.rejects(
    client.uploadPodcastAudio(saved, { ...base, expectedSettings: undefined }),
    /expectedSettings/,
  );
  await assert.rejects(
    client.uploadPodcastAudio(saved, {
      ...base, expectedSettings: { url: server.url },
    }),
    /Expected WebDAV username/,
  );
  await assert.rejects(
    client.uploadPodcastAudio(saved, {
      ...base, expectedSettings: { url: server.url, username: 'bob' },
    }),
    /settings changed/,
  );
  await assert.rejects(
    client.uploadPodcastAudio(saved, {
      ...base, expectedSettings: { url: 'https://other.test/dav/', username: 'alice' },
    }),
    /settings changed/,
  );
  await assert.rejects(client.uploadPodcastAudio(saved, null), /options must be an object/);

  assert.equal(server.requests.length, baseline, 'invalid requests never reach the network');
  assert.deepEqual(server.mkcols, []);
  assert.equal(server.files.size, 0);
});
