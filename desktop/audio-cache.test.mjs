import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createEpisodeAudioCache } from './audio-cache.mjs';

const ID = 'https://example.test/episodes/hugo-decrypte/1';
const REVISION = 'a'.repeat(64);
const NEXT_REVISION = 'b'.repeat(64);
const OTHER_REVISION = 'c'.repeat(64);
const TEXT = [
  'WEBVTT',
  '',
  '00:00:00.000 --> 00:00:02.000',
  'Bonjour et bienvenue.',
  '',
  '00:00:02.000 --> 00:00:04.000',
  'Voici le sujet du jour.',
  '',
].join('\n');

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function listFiles(directory) {
  const result = [];
  let children;
  try {
    children = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return result;
    throw error;
  }
  for (const child of children) {
    const path = join(directory, child.name);
    if (child.isDirectory()) result.push(...await listFiles(path));
    else result.push(path);
  }
  return result;
}

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ecoute-audio-cache-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/**
 * Fake enclosure downloader. It records whether the destination already
 * existed, because the real downloader writes with an exclusive flag.
 */
function fakeDownload(handler) {
  const calls = [];
  return {
    calls,
    download: async (url, destination, { signal } = {}) => {
      const existed = await exists(destination);
      calls.push({ url, destination, existed });
      assert.equal(existed, false, 'destination must not exist before download');
      return handler({ url, destination, signal });
    },
  };
}

function audioBytes(seed) {
  return Buffer.concat([
    Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00]), // ID3 header
    Buffer.from(seed),
    randomBytes(64),
  ]);
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

// Enough of an Ogg container for the cache's magic check; the real encoder is
// covered by audio-encode.test.mjs.
function oggBytes(seed) {
  return Buffer.concat([Buffer.from('OggS'), Buffer.from(seed), randomBytes(48)]);
}

function prepareFrom(bytes, profile = 'opus-24-mono') {
  const prepare = async staging => {
    prepare.calls += 1;
    await writeFile(staging, bytes, { flag: 'wx' });
    return { sha256: sha256Hex(bytes), size: bytes.length, profile };
  };
  prepare.calls = 0;
  return prepare;
}

test('capture keeps exact bytes, retain is stable, and a restart replays them', async t => {
  const dataDir = await temporaryDirectory(t);
  const bytes = audioBytes('first download with ads');
  const first = fakeDownload(async ({ destination }) => {
    await writeFile(destination, bytes, { flag: 'wx', mode: 0o600 });
    return { contentType: 'audio/mpeg' };
  });

  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: first.download });
  t.after(() => cache.close());

  assert.deepEqual(Object.keys(cache).sort(), [
    'bind', 'capture', 'close', 'discard', 'forTranscript', 'inheritTranscript',
    'originalForTranscript', 'removeEpisodeAudio', 'resolveRequest', 'retain',
    'syncTranscriptAudio', 'syncedForTranscript',
  ]);

  const draft = await cache.capture('https://cdn.example.test/episode.mp3', {});
  assert.match(draft.audioUrl, /^\/desktop-audio\/[0-9a-f]{32}$/);
  assert.equal(first.calls.length, 1);
  assert.equal(first.calls[0].url, 'https://cdn.example.test/episode.mp3');
  assert.deepEqual(await readFile(draft.filePath), bytes);
  assert.deepEqual(await cache.resolveRequest(draft.audioUrl), {
    filePath: draft.filePath,
    contentType: 'audio/mpeg',
  });

  // Nothing belongs to a transcript until an explicit retain.
  assert.equal(await cache.forTranscript({ id: ID, text: TEXT }), null);
  assert.equal(await exists(join(dataDir, 'episode-audio', 'store')), false);

  assert.equal(await cache.bind(draft.audioUrl, { id: ID, text: TEXT }), true);
  assert.equal(await cache.retain(draft.audioUrl, { id: ID, text: TEXT }), true);

  // Retaining keeps the same capability even though the file moved.
  const persisted = await cache.resolveRequest(draft.audioUrl);
  assert.ok(persisted);
  assert.notEqual(persisted.filePath, draft.filePath);
  assert.deepEqual(await readFile(persisted.filePath), bytes);
  assert.equal(await cache.forTranscript({ id: ID, text: TEXT }), draft.audioUrl);

  // A different caption cannot replay this audio.
  assert.equal(await cache.forTranscript({ id: ID, text: TEXT.replace('sujet', 'thème') }), null);
  assert.equal(await cache.forTranscript({ id: `${ID}-other`, text: TEXT }), null);

  // discard never removes retained audio.
  assert.equal(await cache.discard(draft.audioUrl), false);
  assert.deepEqual(await readFile((await cache.resolveRequest(draft.audioUrl)).filePath), bytes);

  const storedPath = persisted.filePath;
  const runDirectory = dirname(draft.filePath);
  await cache.close();
  assert.equal(await exists(runDirectory), false, 'close removes transient drafts');
  assert.deepEqual(await readFile(storedPath), bytes, 'retained bytes are unchanged');

  // Restart: no download is needed and the exact saved bytes come back.
  const second = fakeDownload(async () => {
    throw new Error('must not download during replay');
  });
  const restarted = createEpisodeAudioCache({ dataDir, downloadAudio: second.download });
  t.after(() => restarted.close());

  const replayUrl = await restarted.forTranscript({ id: ID, text: TEXT });
  assert.match(replayUrl, /^\/desktop-audio\/[0-9a-f]{32}$/);
  const replay = await restarted.resolveRequest(replayUrl);
  assert.deepEqual(replay, { filePath: storedPath, contentType: 'audio/mpeg' });
  assert.deepEqual(await readFile(replay.filePath), bytes);
  assert.equal(second.calls.length, 0);

  // Line-ending and outer whitespace normalization still match the caption.
  const looseText = `\uFEFF${TEXT.replaceAll('\n', '\r\n')}\r\n\r\n`;
  assert.notEqual(await restarted.forTranscript({ id: ID, text: looseText }), null);
});

test('discard removes an unsaved draft and never creates a replay entry', async t => {
  const dataDir = await temporaryDirectory(t);
  const bytes = audioBytes('draft only');
  const download = fakeDownload(async ({ destination }) => {
    await writeFile(destination, bytes, { flag: 'wx' });
    return { contentType: 'audio/mp4' };
  });

  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: download.download });
  t.after(() => cache.close());

  const draft = await cache.capture('https://cdn.example.test/episode.m4a', {});
  assert.match(draft.filePath, /\.m4a$/);
  assert.equal(await cache.bind(draft.audioUrl, { id: ID, text: TEXT }), true);
  assert.ok(await cache.resolveRequest(draft.audioUrl));
  assert.equal(await cache.forTranscript({ id: ID, text: TEXT }), null);

  assert.equal(await cache.discard(draft.audioUrl), true);
  assert.equal(await cache.resolveRequest(draft.audioUrl), null);
  assert.equal(await cache.forTranscript({ id: ID, text: TEXT }), null);
  assert.equal(await exists(draft.filePath), false);
  assert.equal(await exists(join(dataDir, 'episode-audio', 'store')), false);
  assert.equal(await cache.discard(draft.audioUrl), false);
});

test('retain refuses audio bound to a different transcript', async t => {
  const dataDir = await temporaryDirectory(t);
  const bytes = audioBytes('binding check');
  const download = fakeDownload(async ({ destination }) => {
    await writeFile(destination, bytes, { flag: 'wx' });
    return { contentType: 'audio/mpeg' };
  });

  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: download.download });
  t.after(() => cache.close());

  const draft = await cache.capture('https://cdn.example.test/episode.mp3', {});
  await cache.bind(draft.audioUrl, { id: ID, text: TEXT });

  await assert.rejects(
    cache.retain(draft.audioUrl, { id: ID, text: `${TEXT}\n00:00:05.000 --> 00:00:06.000\nFin.` }),
    /does not match/,
  );
  assert.equal(await cache.forTranscript({ id: ID, text: TEXT }), null);
  assert.equal(await exists(join(dataDir, 'episode-audio', 'store')), false);
  // The failed retain left the draft usable.
  assert.ok(await cache.resolveRequest(draft.audioUrl));
});

test('unsafe or failed downloads leave no artifacts', async t => {
  const dataDir = await temporaryDirectory(t);
  const drafts = join(dataDir, 'episode-audio', 'drafts');

  const html = Buffer.from('<!doctype html><html><body>error</body></html>');

  const cases = [
    {
      name: 'HTML content type',
      bytes: html,
      contentType: 'text/html',
      pattern: /unsupported content type/,
    },
    {
      name: 'HTML mislabeled as audio',
      bytes: html,
      contentType: 'audio/mpeg',
      pattern: /HTML page/,
    },
    {
      name: 'empty file',
      bytes: Buffer.alloc(0),
      contentType: 'audio/mpeg',
      pattern: /empty/,
    },
  ];

  for (const item of cases) {
    const download = fakeDownload(async ({ destination }) => {
      await writeFile(destination, item.bytes, { flag: 'wx' });
      return { contentType: item.contentType };
    });
    const cache = createEpisodeAudioCache({ dataDir, downloadAudio: download.download });
    try {
      await assert.rejects(cache.capture('https://cdn.example.test/episode.mp3', {}), item.pattern);
    } finally {
      await cache.close();
    }
    assert.deepEqual(await listFiles(drafts), [], `${item.name} left no draft file`);
  }

  // A download that fails after writing a partial file also cleans up.
  const aborted = fakeDownload(async ({ destination }) => {
    await writeFile(destination, Buffer.from('partial'), { flag: 'wx' });
    const error = new Error('aborted');
    error.name = 'AbortError';
    throw error;
  });
  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: aborted.download });
  try {
    await assert.rejects(
      cache.capture('https://cdn.example.test/episode.mp3', { signal: new AbortController().signal }),
      /aborted/,
    );
    assert.deepEqual(await listFiles(drafts), []);
  } finally {
    await cache.close();
  }
});

test('retain keeps the draft available for an already-resolved Range target', async t => {
  const dataDir = await temporaryDirectory(t);
  const bytes = audioBytes('range target');
  const download = fakeDownload(async ({ destination }) => {
    await writeFile(destination, bytes, { flag: 'wx' });
    return { contentType: 'audio/mpeg' };
  });

  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: download.download });
  t.after(() => cache.close());

  const draft = await cache.capture('https://cdn.example.test/episode.mp3', {});
  const preview = await cache.resolveRequest(draft.audioUrl);
  assert.equal(preview.filePath, draft.filePath);

  await cache.bind(draft.audioUrl, { id: ID, text: TEXT });
  await cache.retain(draft.audioUrl, { id: ID, text: TEXT });

  const confirmed = await cache.resolveRequest(draft.audioUrl);
  assert.notEqual(confirmed.filePath, preview.filePath);
  assert.deepEqual(await readFile(confirmed.filePath), bytes);

  // A request that resolved the draft path just before confirmation must still
  // be able to open it; close removes the per-run folder.
  assert.deepEqual(await readFile(preview.filePath), bytes);
  await cache.close();
  assert.equal(await exists(preview.filePath), false);
});

test('same caption captures keep their own streams and replay the latest', async t => {
  const dataDir = await temporaryDirectory(t);
  const streams = [audioBytes('first ads stream'), audioBytes('second ads stream, longer')];
  let index = 0;
  const download = fakeDownload(async ({ destination }) => {
    await writeFile(destination, streams[index++], { flag: 'wx' });
    return { contentType: 'audio/mpeg' };
  });

  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: download.download });
  t.after(() => cache.close());

  const first = await cache.capture('https://cdn.example.test/episode.mp3', {});
  await cache.bind(first.audioUrl, { id: ID, text: TEXT });
  await cache.retain(first.audioUrl, { id: ID, text: TEXT });
  const firstStored = await cache.resolveRequest(first.audioUrl);
  assert.deepEqual(await readFile(firstStored.filePath), streams[0]);

  const second = await cache.capture('https://cdn.example.test/episode.mp3', {});
  await cache.bind(second.audioUrl, { id: ID, text: TEXT });
  await cache.retain(second.audioUrl, { id: ID, text: TEXT });

  // The earlier token is never remapped to the newer bytes.
  const firstAgain = await cache.resolveRequest(first.audioUrl);
  assert.equal(firstAgain.filePath, firstStored.filePath);
  assert.deepEqual(await readFile(firstAgain.filePath), streams[0]);

  const secondStored = await cache.resolveRequest(second.audioUrl);
  assert.notEqual(secondStored.filePath, firstStored.filePath);
  assert.deepEqual(await readFile(secondStored.filePath), streams[1]);

  // A fresh lookup for the same caption picks the newest confirmation.
  assert.equal(await cache.forTranscript({ id: ID, text: TEXT }), second.audioUrl);

  await cache.close();
  const restarted = createEpisodeAudioCache({ dataDir, downloadAudio: download.download });
  t.after(() => restarted.close());
  const replay = await restarted.forTranscript({ id: ID, text: TEXT });
  assert.deepEqual(await readFile((await restarted.resolveRequest(replay)).filePath), streams[1]);
  assert.equal(index, 2);
});

test('a French edit inherits the exact audio and keeps the live capability', async t => {
  const dataDir = await temporaryDirectory(t);
  const bytes = audioBytes('the one exact stream');
  const download = fakeDownload(async ({ destination }) => {
    await writeFile(destination, bytes, { flag: 'wx' });
    return { contentType: 'audio/mpeg' };
  });

  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: download.download });
  t.after(() => cache.close());

  const draft = await cache.capture('https://cdn.example.test/episode.mp3', {});
  await cache.bind(draft.audioUrl, { id: ID, text: TEXT });
  await cache.retain(draft.audioUrl, { id: ID, text: TEXT });

  // A translation-only edit keeps the French-based key: the entry, the token
  // and the bytes already belong to the edited record.
  assert.equal(await cache.inheritTranscript(
    { id: ID, text: TEXT, revision: 'a' },
    { id: ID, text: TEXT, revision: 'b' },
  ), true);

  const editedText = TEXT.replace('sujet', 'thème');
  assert.equal(await cache.inheritTranscript(
    { id: ID, text: TEXT },
    { id: ID, text: editedText },
  ), true);

  // The capability the editor was already playing from now serves the edit,
  // and the bytes were inherited rather than downloaded again.
  const replayUrl = await cache.forTranscript({ id: ID, text: editedText });
  assert.equal(replayUrl, draft.audioUrl);
  const replay = await cache.resolveRequest(replayUrl);
  assert.deepEqual(await readFile(replay.filePath), bytes);
  assert.equal(download.calls.length, 1);

  // The previous French text still resolves to the same exact bytes.
  const originalUrl = await cache.forTranscript({ id: ID, text: TEXT });
  assert.match(originalUrl, /^\/desktop-audio\/[0-9a-f]{32}$/);
  assert.deepEqual(await readFile((await cache.resolveRequest(originalUrl)).filePath), bytes);

  const storedPath = replay.filePath;
  await cache.close();

  // Restart: both the edited and the original text replay with no download.
  const restarted = createEpisodeAudioCache({
    dataDir,
    downloadAudio: async () => { throw new Error('must not download during replay'); },
  });
  t.after(() => restarted.close());
  const restartedUrl = await restarted.forTranscript({ id: ID, text: editedText });
  assert.match(restartedUrl, /^\/desktop-audio\/[0-9a-f]{32}$/);
  assert.deepEqual(await readFile((await restarted.resolveRequest(restartedUrl)).filePath), bytes);
  assert.deepEqual(await readFile(storedPath), bytes, 'the inherited store entry is unchanged');
  const restartedOriginal = await restarted.forTranscript({ id: ID, text: TEXT });
  assert.deepEqual(await readFile((await restarted.resolveRequest(restartedOriginal)).filePath), bytes);
});

test('inherited audio never crosses transcripts and rebinds a colliding capture', async t => {
  const dataDir = await temporaryDirectory(t);
  const streams = [audioBytes('first edition'), audioBytes('second edition, other ads')];
  let index = 0;
  const download = fakeDownload(async ({ destination }) => {
    await writeFile(destination, streams[index++], { flag: 'wx' });
    return { contentType: 'audio/mpeg' };
  });

  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: download.download });
  t.after(() => cache.close());

  const first = await cache.capture('https://cdn.example.test/episode.mp3', {});
  await cache.bind(first.audioUrl, { id: ID, text: TEXT });
  await cache.retain(first.audioUrl, { id: ID, text: TEXT });

  // Same caption, different episode: never pair the exact bytes.
  await assert.rejects(
    cache.inheritTranscript({ id: ID, text: TEXT }, { id: `${ID}-other`, text: TEXT }),
    /across transcripts/,
  );
  assert.equal(await cache.forTranscript({ id: `${ID}-other`, text: TEXT }), null);

  // Nothing stored for the previous text: nothing to inherit.
  assert.equal(await cache.inheritTranscript(
    { id: `${ID}-unknown`, text: TEXT },
    { id: `${ID}-unknown`, text: `${TEXT}Fin.` },
  ), false);

  // The edited text can already hold an older capture of the same episode with
  // different ads. Its capability was already handed out, so it must keep its
  // own bytes, but the edited revision is rebound to the previous exact stream.
  const editedText = TEXT.replace('sujet', 'thème');
  const second = await cache.capture('https://cdn.example.test/episode.mp3', {});
  await cache.bind(second.audioUrl, { id: ID, text: editedText });
  await cache.retain(second.audioUrl, { id: ID, text: editedText });
  const issued = await cache.resolveRequest(second.audioUrl);
  assert.deepEqual(await readFile(issued.filePath), streams[1]);

  assert.equal(await cache.inheritTranscript(
    { id: ID, text: TEXT },
    { id: ID, text: editedText },
  ), true);

  // A fresh lookup for the edited text now replays the previous revision's
  // exact bytes, and the older capability still replays its own.
  const rebound = await cache.forTranscript({ id: ID, text: editedText });
  assert.deepEqual(await readFile((await cache.resolveRequest(rebound)).filePath), streams[0]);
  assert.deepEqual(await readFile((await cache.resolveRequest(second.audioUrl)).filePath), streams[1]);
  assert.deepEqual(await readFile((await cache.resolveRequest(first.audioUrl)).filePath), streams[0]);
  assert.equal(download.calls.length, 2);

  // The rebind is persisted, not only kept in memory.
  await cache.close();
  const restarted = createEpisodeAudioCache({
    dataDir,
    downloadAudio: async () => { throw new Error('must not download during replay'); },
  });
  t.after(() => restarted.close());
  const restartedEdited = await restarted.forTranscript({ id: ID, text: editedText });
  assert.deepEqual(
    await readFile((await restarted.resolveRequest(restartedEdited)).filePath),
    streams[0],
  );
  // A store-only source (no live capability after the restart) also works.
  const thirdText = `${TEXT}Fin.`;
  assert.equal(await restarted.inheritTranscript(
    { id: ID, text: TEXT }, { id: ID, text: thirdText },
  ), true);
  const third = await restarted.forTranscript({ id: ID, text: thirdText });
  assert.deepEqual(await readFile((await restarted.resolveRequest(third)).filePath), streams[0]);
  const restartedOriginal = await restarted.forTranscript({ id: ID, text: TEXT });
  assert.deepEqual(
    await readFile((await restarted.resolveRequest(restartedOriginal)).filePath),
    streams[0],
  );
});

test('generic binary downloads get a safe audio type and capabilities stay private', async t => {
  const dataDir = await temporaryDirectory(t);
  const bytes = audioBytes('octet stream');
  const download = fakeDownload(async ({ destination }) => {
    await writeFile(destination, bytes, { flag: 'wx' });
    return { contentType: 'application/octet-stream' };
  });

  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: download.download });
  t.after(() => cache.close());

  const draft = await cache.capture('https://cdn.example.test/audio/episode.m4a?token=1', {});
  assert.match(draft.filePath, /\.m4a$/);
  assert.deepEqual(await cache.resolveRequest(draft.audioUrl), {
    filePath: draft.filePath,
    contentType: 'audio/mp4',
  });

  assert.equal(await cache.resolveRequest('/desktop-audio/../../etc/passwd'), null);
  assert.equal(await cache.resolveRequest('/desktop-audio/not-a-token'), null);
  assert.equal(await cache.resolveRequest(`/desktop-audio/${'a'.repeat(32)}`), null);
  assert.equal(await cache.resolveRequest(`${draft.audioUrl}/extra`), null);
  assert.equal(await cache.resolveRequest('episode-audio/x'), null);

  await assert.rejects(cache.capture('file:///etc/passwd', {}), /http or https/);
  await assert.rejects(cache.capture('not a url', {}), /not valid/);

  await cache.close();
  await assert.rejects(cache.capture('https://cdn.example.test/episode.mp3', {}), /closed/);
  assert.equal(await cache.forTranscript({ id: ID, text: TEXT }), null);
});

test('a pinned revision keeps its own capture when the same text is captured again', async t => {
  const dataDir = await temporaryDirectory(t);
  const streams = [audioBytes('first ads stream'), audioBytes('second ads stream, longer')];
  let index = 0;
  const download = fakeDownload(async ({ destination }) => {
    await writeFile(destination, streams[index++], { flag: 'wx' });
    return { contentType: 'audio/mpeg' };
  });

  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: download.download });
  t.after(() => cache.close());

  const first = await cache.capture('https://cdn.example.test/episode.mp3', {});
  await cache.bind(first.audioUrl, { id: ID, text: TEXT });
  await cache.retain(first.audioUrl, { id: ID, text: TEXT, revision: REVISION });
  const pinnedFirst = await cache.originalForTranscript({ id: ID, text: TEXT, revision: REVISION });
  assert.equal(pinnedFirst.size, streams[0].length);
  assert.equal(pinnedFirst.contentType, 'audio/mpeg');
  assert.deepEqual(await readFile(pinnedFirst.filePath), streams[0]);

  // The same id and French text, captured again with different ads.
  const second = await cache.capture('https://cdn.example.test/episode.mp3', {});
  await cache.bind(second.audioUrl, { id: ID, text: TEXT });
  await cache.retain(second.audioUrl, { id: ID, text: TEXT, revision: NEXT_REVISION });

  const pinnedSecond = await cache.originalForTranscript({ id: ID, text: TEXT, revision: NEXT_REVISION });
  assert.notEqual(pinnedSecond.filePath, pinnedFirst.filePath);
  assert.deepEqual(await readFile(pinnedFirst.filePath), streams[0]);
  assert.deepEqual(await readFile(pinnedSecond.filePath), streams[1]);

  // Playback by confirmed revision follows its own pin, while a legacy lookup
  // without one keeps returning the newest confirmation for the text.
  const firstUrl = await cache.forTranscript({ id: ID, text: TEXT, revision: REVISION });
  const secondUrl = await cache.forTranscript({ id: ID, text: TEXT, revision: NEXT_REVISION });
  assert.notEqual(firstUrl, secondUrl);
  assert.deepEqual(await readFile((await cache.resolveRequest(firstUrl)).filePath), streams[0]);
  assert.deepEqual(await readFile((await cache.resolveRequest(secondUrl)).filePath), streams[1]);
  const legacyUrl = await cache.forTranscript({ id: ID, text: TEXT });
  assert.deepEqual(await readFile((await cache.resolveRequest(legacyUrl)).filePath), streams[1]);

  // A different incoming revision has no pin and must not borrow a capture the
  // native marker already attributes to another revision. Only a malformed or
  // missing revision keeps the legacy text-key fallback.
  assert.equal(await cache.forTranscript({ id: ID, text: TEXT, revision: OTHER_REVISION }), null);
  const malformedUrl = await cache.forTranscript({ id: ID, text: TEXT, revision: 'not-a-revision' });
  assert.deepEqual(await readFile((await cache.resolveRequest(malformedUrl)).filePath), streams[1]);
  assert.equal(await cache.originalForTranscript({
    id: ID, text: TEXT.replace('sujet', 'thème'), revision: OTHER_REVISION,
  }), null);

  // The pins survive a restart and need no download.
  await cache.close();
  const restarted = createEpisodeAudioCache({
    dataDir,
    downloadAudio: async () => { throw new Error('must not download during replay'); },
  });
  t.after(() => restarted.close());
  assert.deepEqual(
    await readFile((await restarted.originalForTranscript({
      id: ID, text: TEXT, revision: REVISION,
    })).filePath),
    streams[0],
  );
  assert.deepEqual(
    await readFile((await restarted.originalForTranscript({
      id: ID, text: TEXT, revision: NEXT_REVISION,
    })).filePath),
    streams[1],
  );
  assert.equal(index, 2);
});

test('a known local capture never stands in for a different incoming revision', async t => {
  const dataDir = await temporaryDirectory(t);
  const bytes = audioBytes('local capture');
  const download = fakeDownload(async ({ destination }) => {
    await writeFile(destination, bytes, { flag: 'wx' });
    return { contentType: 'audio/mpeg' };
  });

  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: download.download });
  t.after(() => cache.close());

  const draft = await cache.capture('https://cdn.example.test/episode.mp3', {});
  await cache.bind(draft.audioUrl, { id: ID, text: TEXT });
  await cache.retain(draft.audioUrl, { id: ID, text: TEXT, revision: REVISION });
  assert.ok(await cache.originalForTranscript({ id: ID, text: TEXT, revision: REVISION }));

  // Same id and French text, different incoming revision: the native marker
  // already says this audio belongs to REVISION, so nothing is borrowed.
  assert.equal(await cache.originalForTranscript({
    id: ID, text: TEXT, revision: NEXT_REVISION,
  }), null);
  assert.equal(await cache.forTranscript({ id: ID, text: TEXT, revision: NEXT_REVISION }), null);

  // Inheriting an unknown previous revision must not pair it with the capture
  // either, so the edit gets no pinned copy.
  const edited = TEXT.replace('sujet', 'thème');
  assert.equal(await cache.inheritTranscript(
    { id: ID, text: TEXT, revision: OTHER_REVISION },
    { id: ID, text: edited, revision: 'd'.repeat(64) },
  ), false);
  assert.equal(await cache.originalForTranscript({
    id: ID, text: edited, revision: 'd'.repeat(64),
  }), null);

  // The local revision and a legacy lookup without a revision still resolve.
  assert.ok(await cache.forTranscript({ id: ID, text: TEXT, revision: REVISION }));
  assert.ok(await cache.forTranscript({ id: ID, text: TEXT }));

  // A marker written before revisions existed stays a generic fallback.
  const legacyText = `${TEXT}Fin.`;
  const legacyDraft = await cache.capture('https://cdn.example.test/episode.mp3', {});
  await cache.bind(legacyDraft.audioUrl, { id: ID, text: legacyText });
  await cache.retain(legacyDraft.audioUrl, { id: ID, text: legacyText });
  assert.deepEqual(
    await readFile((await cache.originalForTranscript({
      id: ID, text: legacyText, revision: NEXT_REVISION,
    })).filePath),
    bytes,
  );

  // The guard is persisted, not only kept in memory.
  await cache.close();
  const restarted = createEpisodeAudioCache({
    dataDir,
    downloadAudio: async () => { throw new Error('must not download during replay'); },
  });
  t.after(() => restarted.close());
  assert.equal(await restarted.originalForTranscript({
    id: ID, text: TEXT, revision: NEXT_REVISION,
  }), null);
  assert.deepEqual(
    await readFile((await restarted.originalForTranscript({
      id: ID, text: TEXT, revision: REVISION,
    })).filePath),
    bytes,
  );
});

test('an edited revision inherits the pinned native stream without a new download', async t => {
  const dataDir = await temporaryDirectory(t);
  const bytes = audioBytes('the exact source stream');
  const download = fakeDownload(async ({ destination }) => {
    await writeFile(destination, bytes, { flag: 'wx' });
    return { contentType: 'audio/mpeg' };
  });

  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: download.download });
  t.after(() => cache.close());

  const draft = await cache.capture('https://cdn.example.test/episode.mp3', {});
  await cache.bind(draft.audioUrl, { id: ID, text: TEXT });
  await cache.retain(draft.audioUrl, { id: ID, text: TEXT, revision: REVISION });

  const edited = TEXT.replace('sujet', 'thème');
  assert.equal(await cache.inheritTranscript(
    { id: ID, text: TEXT, revision: REVISION },
    { id: ID, text: edited, revision: NEXT_REVISION },
  ), true);

  const pinned = await cache.originalForTranscript({ id: ID, text: edited, revision: NEXT_REVISION });
  assert.deepEqual(await readFile(pinned.filePath), bytes);
  assert.deepEqual(
    await readFile((await cache.originalForTranscript({ id: ID, text: edited })).filePath),
    bytes,
  );
  assert.equal(download.calls.length, 1);

  // A translation-only edit only adds a revision marker referencing the same
  // immutable store version; no native file is written.
  const storeDir = join(dataDir, 'episode-audio', 'store');
  const revisionsDir = join(dataDir, 'episode-audio', 'revisions');
  const storedBefore = (await listFiles(storeDir)).length;
  assert.equal(await cache.inheritTranscript(
    { id: ID, text: TEXT, revision: REVISION },
    { id: ID, text: TEXT, revision: OTHER_REVISION },
  ), true);
  assert.equal((await listFiles(storeDir)).length, storedBefore);
  assert.equal((await listFiles(revisionsDir)).length, 3);
  assert.deepEqual(
    await readFile((await cache.originalForTranscript({
      id: ID, text: TEXT, revision: OTHER_REVISION,
    })).filePath),
    bytes,
  );

  await cache.close();
  const restarted = createEpisodeAudioCache({
    dataDir,
    downloadAudio: async () => { throw new Error('must not download during replay'); },
  });
  t.after(() => restarted.close());
  assert.deepEqual(
    await readFile((await restarted.originalForTranscript({
      id: ID, text: edited, revision: NEXT_REVISION,
    })).filePath),
    bytes,
  );
  assert.deepEqual(
    await readFile((await restarted.originalForTranscript({
      id: ID, text: TEXT, revision: OTHER_REVISION,
    })).filePath),
    bytes,
  );
  assert.equal(download.calls.length, 1);
});

test('synced audio is encoded once, verified, and replayed after a restart', async t => {
  const dataDir = await temporaryDirectory(t);
  const encoded = oggBytes('small opus stream');
  const prepare = prepareFrom(encoded);

  const cache = createEpisodeAudioCache({
    dataDir,
    downloadAudio: async () => { throw new Error('must not download for a synced copy'); },
  });
  t.after(() => cache.close());

  assert.equal(await cache.syncedForTranscript(REVISION), null);
  const descriptor = await cache.syncTranscriptAudio(REVISION, prepare);
  assert.match(descriptor.audioUrl, /^\/desktop-audio\/[0-9a-f]{32}$/);
  assert.equal(descriptor.sha256, sha256Hex(encoded));
  assert.equal(descriptor.size, encoded.length);
  assert.equal(descriptor.profile, 'opus-24-mono');
  assert.equal(prepare.calls, 1);

  // An already-stored revision answers without encoding again.
  const duplicate = await cache.syncTranscriptAudio(REVISION, async () => {
    throw new Error('must not encode twice');
  });
  assert.deepEqual(duplicate, descriptor);
  assert.deepEqual(await cache.syncedForTranscript(REVISION), descriptor);

  const resolved = await cache.resolveRequest(descriptor.audioUrl);
  assert.equal(resolved.contentType, 'audio/ogg');
  assert.deepEqual(await readFile(resolved.filePath), encoded);
  assert.equal(await cache.discard(descriptor.audioUrl), false, 'synced audio is retained');
  assert.deepEqual(await listFiles(join(dataDir, 'episode-audio', 'drafts')), []);

  await cache.close();
  const restarted = createEpisodeAudioCache({
    dataDir,
    downloadAudio: async () => { throw new Error('must not download during replay'); },
  });
  t.after(() => restarted.close());
  const replay = await restarted.syncedForTranscript(REVISION);
  assert.equal(replay.sha256, descriptor.sha256);
  assert.equal(replay.size, descriptor.size);
  assert.equal(replay.profile, descriptor.profile);
  assert.deepEqual(await readFile((await restarted.resolveRequest(replay.audioUrl)).filePath), encoded);

  // The exact original store was never created by a synced copy.
  assert.equal(await exists(join(dataDir, 'episode-audio', 'store')), false);
  assert.equal(await restarted.syncedForTranscript(OTHER_REVISION), null);
  await assert.rejects(restarted.syncedForTranscript('nope'), /Invalid transcript revision/);
});

test('concurrent syncs for one revision encode exactly once', async t => {
  const dataDir = await temporaryDirectory(t);
  const encoded = oggBytes('concurrent opus stream');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const prepare = async staging => {
    calls += 1;
    await gate;
    await writeFile(staging, encoded, { flag: 'wx' });
    return { sha256: sha256Hex(encoded), size: encoded.length, profile: 'opus-32-stereo' };
  };

  const cache = createEpisodeAudioCache({
    dataDir,
    downloadAudio: async () => { throw new Error('must not download'); },
  });
  t.after(() => cache.close());

  const first = cache.syncTranscriptAudio(REVISION, prepare);
  const second = cache.syncTranscriptAudio(REVISION, prepare);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(a.audioUrl, b.audioUrl);
  assert.equal(a.profile, 'opus-32-stereo');
  assert.deepEqual(a, await cache.syncedForTranscript(REVISION));
});

test('a synced copy is stored only when size, hash and container are right', async t => {
  const dataDir = await temporaryDirectory(t);
  const encoded = oggBytes('verified opus stream');
  const cache = createEpisodeAudioCache({
    dataDir,
    downloadAudio: async () => { throw new Error('must not download'); },
  });
  t.after(() => cache.close());

  const syncedDir = join(dataDir, 'episode-audio', 'synced');
  const draftsDir = join(dataDir, 'episode-audio', 'drafts');

  await assert.rejects(cache.syncTranscriptAudio(REVISION, async staging => {
    await writeFile(staging, encoded, { flag: 'wx' });
    return { sha256: 'f'.repeat(64), size: encoded.length, profile: 'opus-24-mono' };
  }), /hash does not match/);
  assert.equal(await cache.syncedForTranscript(REVISION), null);
  assert.equal(await exists(syncedDir), false);

  const notOgg = Buffer.from('this is definitely not an Ogg container');
  await assert.rejects(cache.syncTranscriptAudio(REVISION, async staging => {
    await writeFile(staging, notOgg, { flag: 'wx' });
    return { sha256: sha256Hex(notOgg), size: notOgg.length, profile: 'opus-24-mono' };
  }), /not an Ogg file/);

  await assert.rejects(cache.syncTranscriptAudio(REVISION, async staging => {
    await writeFile(staging, encoded, { flag: 'wx' });
    return { sha256: sha256Hex(encoded), size: encoded.length + 1, profile: 'opus-24-mono' };
  }), /size does not match/);

  assert.equal(await exists(syncedDir), false);
  assert.deepEqual(await listFiles(draftsDir), [], 'failed encodes leave no staging file');

  // The caller may legitimately have no audio to offer.
  assert.equal(await cache.syncTranscriptAudio(REVISION, async () => null), null);
  assert.equal(await cache.syncedForTranscript(REVISION), null);

  await assert.rejects(cache.syncTranscriptAudio(REVISION, 'not a function'),
    /prepare must be a function/);
  await assert.rejects(cache.syncTranscriptAudio('nope', async () => null),
    /Invalid transcript revision/);
});

test('removeEpisodeAudio deletes one episode and keeps unrelated audio and metadata', async t => {
  const dataDir = await temporaryDirectory(t);
  const bytes = audioBytes('episode to remove');
  const otherBytes = audioBytes('unrelated episode');
  const download = fakeDownload(async ({ url, destination }) => {
    const contents = url.includes('other') ? otherBytes : bytes;
    await writeFile(destination, contents, { flag: 'wx' });
    return { contentType: 'audio/mpeg' };
  });
  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: download.download });
  t.after(() => cache.close());

  // A standalone download lives under the episode id with empty text.
  const standalone = await cache.capture('https://cdn.example.test/episode.mp3', {});
  await cache.bind(standalone.audioUrl, { id: ID, text: '' });
  await cache.retain(standalone.audioUrl, { id: ID, text: '' });
  const standalonePath = (await cache.resolveRequest(standalone.audioUrl)).filePath;

  // The exact transcript original and a synced Opus copy of the same episode.
  const transcript = await cache.capture('https://cdn.example.test/episode.mp3', {});
  await cache.bind(transcript.audioUrl, { id: ID, text: TEXT });
  await cache.retain(transcript.audioUrl, { id: ID, text: TEXT, revision: REVISION });
  const transcriptPath = (await cache.originalForTranscript({
    id: ID, text: TEXT, revision: REVISION,
  })).filePath;
  const syncedBytes = oggBytes('synced copy to remove');
  const synced = await cache.syncTranscriptAudio(REVISION, prepareFrom(syncedBytes));
  const syncedPath = (await cache.resolveRequest(synced.audioUrl)).filePath;

  // Another episode must be untouched, including its own revision pin/synced copy.
  const OTHER_ID = 'https://example.test/episodes/other-show/1';
  const OTHER_TEXT = `${TEXT}Autre émission.`;
  const OTHER_REVISION = 'd'.repeat(64);
  const other = await cache.capture('https://cdn.example.test/other.mp3', {});
  await cache.bind(other.audioUrl, { id: OTHER_ID, text: OTHER_TEXT });
  await cache.retain(other.audioUrl, { id: OTHER_ID, text: OTHER_TEXT, revision: OTHER_REVISION });
  const otherBytesSynced = oggBytes('unrelated synced copy');
  const otherSynced = await cache.syncTranscriptAudio(OTHER_REVISION, prepareFrom(otherBytesSynced));

  // Subtitle/history/sync side data lives outside the removed roots.
  const linksDir = join(dataDir, 'episode-audio', 'revision-links');
  await mkdir(linksDir, { recursive: true });
  await writeFile(join(linksDir, REVISION), 'e'.repeat(64), 'utf8');
  const subtitlesDir = join(dataDir, 'subtitles');
  await mkdir(subtitlesDir, { recursive: true });
  await writeFile(join(subtitlesDir, 'episode.vtt'), TEXT, 'utf8');
  await writeFile(join(dataDir, 'history.json'), '[]', 'utf8');

  assert.equal(await cache.removeEpisodeAudio(ID, [
    { id: ID, text: TEXT, revision: REVISION },
  ]), true);

  // Every capability handed out for the removed episode stops resolving.
  assert.equal(await cache.resolveRequest(standalone.audioUrl), null);
  assert.equal(await cache.resolveRequest(transcript.audioUrl), null);
  assert.equal(await cache.resolveRequest(synced.audioUrl), null);
  assert.equal(await cache.forTranscript({ id: ID, text: '' }), null);
  assert.equal(await cache.forTranscript({ id: ID, text: TEXT }), null);
  assert.equal(await cache.originalForTranscript({
    id: ID, text: TEXT, revision: REVISION,
  }), null);
  assert.equal(await cache.syncedForTranscript(REVISION), null);
  assert.equal(await exists(standalonePath), false);
  assert.equal(await exists(transcriptPath), false);
  assert.equal(await exists(syncedPath), false);
  assert.equal(await exists(join(dataDir, 'episode-audio', 'revisions', `${REVISION}.json`)), false);
  assert.equal(await exists(join(dataDir, 'episode-audio', 'synced', REVISION)), false);

  // The unrelated episode still plays and its cached copies survive.
  assert.deepEqual(await readFile((await cache.resolveRequest(other.audioUrl)).filePath), otherBytes);
  assert.deepEqual(
    await readFile((await cache.resolveRequest(otherSynced.audioUrl)).filePath),
    otherBytesSynced,
  );
  assert.ok(await cache.forTranscript({ id: OTHER_ID, text: OTHER_TEXT, revision: OTHER_REVISION }));
  assert.ok(await cache.syncedForTranscript(OTHER_REVISION));
  assert.equal(await exists(join(dataDir, 'episode-audio', 'revisions', `${OTHER_REVISION}.json`)), true);

  // Side data outside the audio cache is kept.
  assert.equal(await readFile(join(linksDir, REVISION), 'utf8'), 'e'.repeat(64));
  assert.equal(await readFile(join(subtitlesDir, 'episode.vtt'), 'utf8'), TEXT);
  assert.equal(await readFile(join(dataDir, 'history.json'), 'utf8'), '[]');

  // A repeated request frees nothing and stays harmless, including after close.
  assert.equal(await cache.removeEpisodeAudio(ID, [
    { id: ID, text: TEXT, revision: REVISION },
  ]), false);
  await cache.close();
  assert.equal(await cache.removeEpisodeAudio(ID, []), false);
});

test('removeEpisodeAudio follows an older pinned native digest and alias ids', async t => {
  const dataDir = await temporaryDirectory(t);
  const bytes = [audioBytes('original text'), audioBytes('alias text'), audioBytes('other')];
  let index = 0;
  const download = fakeDownload(async ({ destination }) => {
    await writeFile(destination, bytes[index++], { flag: 'wx' });
    return { contentType: 'audio/mpeg' };
  });
  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: download.download });
  t.after(() => cache.close());

  // The first revision is retained for the original French text, then a
  // translation-only save pins the next revision to the same immutable bytes.
  const source = await cache.capture('https://cdn.example.test/episode.mp3', {});
  await cache.bind(source.audioUrl, { id: ID, text: TEXT });
  await cache.retain(source.audioUrl, { id: ID, text: TEXT, revision: REVISION });
  assert.equal(await cache.inheritTranscript(
    { id: ID, text: TEXT, revision: REVISION },
    { id: ID, text: TEXT, revision: NEXT_REVISION },
  ), true);
  const pinnedPath = (await cache.originalForTranscript({
    id: ID, text: TEXT, revision: NEXT_REVISION,
  })).filePath;

  // A historical record may carry an id alias that parses to the same episode.
  const ALIAS_ID = 'https://example.test/episodes/hugo-decrypte/alias';
  const ALIAS_TEXT = `${TEXT}Alias.`;
  const ALIAS_REVISION = 'e'.repeat(64);
  const alias = await cache.capture('https://cdn.example.test/alias.mp3', {});
  await cache.bind(alias.audioUrl, { id: ALIAS_ID, text: ALIAS_TEXT });
  await cache.retain(alias.audioUrl, { id: ALIAS_ID, text: ALIAS_TEXT, revision: ALIAS_REVISION });
  const aliasPath = (await cache.resolveRequest(alias.audioUrl)).filePath;

  const OTHER_ID = 'https://example.test/episodes/another/1';
  const OTHER_TEXT = 'Une autre émission.';
  const OTHER_REVISION = 'f'.repeat(64);
  const other = await cache.capture('https://cdn.example.test/other.mp3', {});
  await cache.bind(other.audioUrl, { id: OTHER_ID, text: OTHER_TEXT });
  await cache.retain(other.audioUrl, { id: OTHER_ID, text: OTHER_TEXT, revision: OTHER_REVISION });

  // The current local record now has edited French text (a key with no store);
  // its revision pin points at the older native digest that must be followed.
  const edited = TEXT.replace('sujet', 'thème');
  assert.equal(await cache.removeEpisodeAudio(ID, [
    { id: ID, text: edited, revision: NEXT_REVISION },
    { id: ALIAS_ID, text: ALIAS_TEXT, revision: ALIAS_REVISION },
  ]), true);

  // The pinned bytes under the older digest are gone even though that digest
  // was not one of the supplied text keys, and the live capability is gone too.
  assert.equal(await exists(pinnedPath), false);
  assert.equal(await cache.resolveRequest(source.audioUrl), null);
  assert.equal(await cache.originalForTranscript({
    id: ID, text: TEXT, revision: NEXT_REVISION,
  }), null);
  assert.equal(await cache.originalForTranscript({
    id: ID, text: TEXT, revision: REVISION,
  }), null);
  assert.equal(await cache.forTranscript({ id: ID, text: TEXT }), null);
  assert.equal(await exists(join(dataDir, 'episode-audio', 'revisions', `${NEXT_REVISION}.json`)), false);

  // The alias store and its revision pin are removed too.
  assert.equal(await cache.resolveRequest(alias.audioUrl), null);
  assert.equal(await cache.forTranscript({ id: ALIAS_ID, text: ALIAS_TEXT }), null);
  assert.equal(await exists(aliasPath), false);
  assert.equal(await exists(join(dataDir, 'episode-audio', 'revisions', `${ALIAS_REVISION}.json`)), false);

  // The unrelated episode survives.
  assert.ok(await cache.resolveRequest(other.audioUrl));
  assert.ok(await cache.forTranscript({
    id: OTHER_ID, text: OTHER_TEXT, revision: OTHER_REVISION,
  }));
});
