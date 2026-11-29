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
  let puts = 0;
  let unauthorized = 0;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fake.local');
    const path = url.pathname;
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
    'setWebdavSettings', 'syncTranscripts', 'testWebdav',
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
  assert.deepEqual(Object.keys(saved).sort(), ['id', 'savedAt', 'source', 'text', 'title']);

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

  await assert.rejects(
    client.setWebdavSettings({ url: 'http://dav.example.com/remote/' }),
    /requires HTTPS/,
  );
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
  server.files.set(`/dav/ecoute-transcripts-v1/${one.digest}.json`, Buffer.from(JSON.stringify(one)));
  server.files.set(`/dav/ecoute-transcripts-v1/${two.digest}.json`, Buffer.from(JSON.stringify(two)));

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
  assert.equal(server.collections.has('/dav/ecoute-transcripts-v1/'), true);
});

test('malicious remote records are ignored or stored behind hashed local names', async t => {
  const server = await startFakeDav();
  t.after(() => server.close());
  const dataDir = await temporaryDirectory(t);
  const client = createTranscriptLibrary({ dataDir, safeStorage: fakeSafeStorage() });
  await settings(client, server);
  const folder = '/dav/ecoute-transcripts-v1/';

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
