import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createEpisodeAudioCache } from '../desktop/audio-cache.mjs';
import { createPodcastDownloads, parsePodcastKey } from './downloads.mjs';

const FEED = 'https://feeds.example.test/show.xml';
const EPISODE_ID = 'episode-1';
const AUDIO = 'https://cdn.example.test/episode-1.mp3';
const KEY = JSON.stringify(['rss', FEED, EPISODE_ID]);
const OTHER_KEY = JSON.stringify(['rss', FEED, 'episode-2']);
const REVISION = 'a'.repeat(64);
const OTHER_REVISION = 'b'.repeat(64);
const TEXT = [
  'WEBVTT',
  '',
  '00:00:00.000 --> 00:00:02.000',
  'Bonjour et bienvenue.',
  '',
].join('\n');

const sha256 = value => createHash('sha256').update(value).digest('hex');

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ecoute-downloads-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Same contract as the real downloader: the destination must not exist. */
function fakeDownload(handler) {
  const calls = [];
  return {
    calls,
    download: async (url, destination, { signal } = {}) => {
      const existed = await exists(destination);
      calls.push({ url, destination, existed, signal });
      assert.equal(existed, false, 'destination must not exist before download');
      return handler({ url, destination, signal });
    },
  };
}

function audioBytes(seed) {
  return Buffer.concat([
    Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00]), // ID3 header
    Buffer.from(seed),
    randomBytes(32),
  ]);
}

function oggBytes(seed) {
  return Buffer.concat([Buffer.from('OggS'), Buffer.from(seed), randomBytes(32)]);
}

function prepareFrom(bytes, profile = 'opus-24-mono') {
  return async staging => {
    await writeFile(staging, bytes, { flag: 'wx' });
    return { sha256: sha256(bytes), size: bytes.length, profile };
  };
}

function libraryWith(records = []) {
  return { listCurrentTranscripts: async () => records };
}

function episode(overrides = {}) {
  return {
    feedUrl: FEED,
    episodeId: EPISODE_ID,
    title: 'Premier épisode',
    source: 'Le Podcast',
    description: 'Une description.',
    cover: 'https://cdn.example.test/cover.jpg',
    audioUrl: AUDIO,
    link: 'https://example.test/episode-1',
    durationSeconds: 123.5,
    publishedAt: '2026-02-03T04:05:06.000Z',
    transcripts: [{ url: 'https://cdn.example.test/ep-1.vtt', type: 'VTT', language: 'fr' }],
    ...overrides,
  };
}

function memoryDownloader(bytes, calls = []) {
  return async (_url, destination) => {
    calls.push(destination);
    await writeFile(destination, bytes, { flag: 'wx', mode: 0o600 });
    return { contentType: 'audio/mpeg' };
  };
}

test('persists a completed download and restores it after a restart', async t => {
  const dataDir = await temporaryDirectory(t);
  const bytes = audioBytes('complete episode');
  const downloader = fakeDownload(async ({ destination }) => {
    await writeFile(destination, bytes, { flag: 'wx', mode: 0o600 });
    return { contentType: 'audio/mpeg' };
  });

  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: downloader.download });
  const downloads = createPodcastDownloads({ dataDir, episodeAudio: cache, library: libraryWith() });

  const saved = await downloads.download(episode());
  assert.equal(saved.id, KEY);
  assert.equal(saved.key, KEY);
  assert.equal(saved.feedUrl, FEED);
  assert.equal(saved.episodeId, EPISODE_ID);
  assert.equal(saved.audioUrl, AUDIO);
  assert.match(saved.localAudioUrl, /^\/desktop-audio\/[0-9a-f]{32}$/);
  assert.equal(saved.size, bytes.length);
  assert.equal(saved.audioProfile, null);
  assert.equal(saved.title, 'Premier épisode');
  assert.equal(saved.downloadedAt, new Date(saved.downloadedAt).toISOString());
  assert.deepEqual(saved.transcripts, [
    { url: 'https://cdn.example.test/ep-1.vtt', type: 'vtt', language: 'fr' },
  ]);
  assert.equal(downloader.calls.length, 1);

  const listed = await downloads.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, KEY);
  assert.equal(listed[0].localAudioUrl, saved.localAudioUrl);
  assert.equal(listed[0].audioProfile, null);
  const serving = await cache.resolveRequest(listed[0].localAudioUrl);
  assert.ok(serving);
  assert.deepEqual(await readFile(serving.filePath), bytes);

  // The catalog stores the portable source URL, never a capability or a path.
  const catalog = await readFile(join(dataDir, 'podcast-downloads', `${sha256(KEY)}.json`), 'utf8');
  assert.equal(catalog.includes('desktop-audio'), false);
  assert.equal(catalog.includes(dataDir), false);
  const stored = JSON.parse(catalog);
  assert.equal(stored.audioUrl, AUDIO);
  assert.equal(stored.size, bytes.length);

  await cache.close();

  // A restart gets a fresh cache token but the exact same bytes and metadata.
  const after = createEpisodeAudioCache({
    dataDir,
    downloadAudio: async () => { throw new Error('must not download again'); },
  });
  const restored = createPodcastDownloads({ dataDir, episodeAudio: after, library: libraryWith() });
  const [again] = await restored.list();
  assert.equal(again.id, KEY);
  assert.equal(again.audioUrl, AUDIO);
  assert.equal(again.size, bytes.length);
  assert.match(again.localAudioUrl, /^\/desktop-audio\/[0-9a-f]{32}$/);
  const afterServing = await after.resolveRequest(again.localAudioUrl);
  assert.ok(afterServing);
  assert.deepEqual(await readFile(afterServing.filePath), bytes);
  await after.close();
});

test('duplicate downloads dedupe by canonical id and never refetch', async t => {
  const dataDir = await temporaryDirectory(t);
  const bytes = audioBytes('deduped episode');
  const calls = [];
  const cache = createEpisodeAudioCache({
    dataDir,
    downloadAudio: memoryDownloader(bytes, calls),
  });
  const downloads = createPodcastDownloads({ dataDir, episodeAudio: cache, library: libraryWith() });

  const first = await downloads.download(episode());
  // A variant of the same episode (fragment in the feed URL, different title)
  // resolves to the same canonical id and keeps the persisted metadata.
  const second = await downloads.download(episode({
    feedUrl: `${FEED}#latest`,
    title: 'Renamed after the fact',
  }));
  assert.equal(calls.length, 1);
  assert.equal(second.id, first.id);
  assert.equal(second.localAudioUrl, first.localAudioUrl);
  assert.equal(second.title, 'Premier épisode');

  // Concurrent duplicates share the same in-flight download.
  const [left, right] = await Promise.all([
    downloads.download(episode()),
    downloads.download(episode()),
  ]);
  assert.equal(calls.length, 1);
  assert.equal(left.localAudioUrl, right.localAudioUrl);
  await cache.close();
});

test('a failed download is not listed and leaves no catalog entry', async t => {
  const dataDir = await temporaryDirectory(t);
  const cache = createEpisodeAudioCache({
    dataDir,
    downloadAudio: async (_url, destination) => {
      await writeFile(destination, Buffer.from('partial'), { flag: 'wx', mode: 0o600 });
      throw new Error('network failed');
    },
  });
  const downloads = createPodcastDownloads({ dataDir, episodeAudio: cache, library: libraryWith() });

  await assert.rejects(downloads.download(episode()), /network failed/);
  assert.deepEqual(await downloads.list(), []);
  const catalogDir = join(dataDir, 'podcast-downloads');
  assert.deepEqual(await readdir(catalogDir).catch(() => []), []);
  await cache.close();
});

test('restores pre-feature exact transcript audio and ignores unretained records', async t => {
  const dataDir = await temporaryDirectory(t);
  const bytes = audioBytes('legacy transcript audio');
  const cache = createEpisodeAudioCache({
    dataDir,
    downloadAudio: memoryDownloader(bytes),
  });

  const draft = await cache.capture(AUDIO, {});
  assert.equal(await cache.bind(draft.audioUrl, { id: KEY, text: TEXT }), true);
  assert.equal(await cache.retain(draft.audioUrl, { id: KEY, text: TEXT }), true);

  const otherKey = JSON.stringify(['rss', FEED, 'episode-2']);
  const records = [
    { id: KEY, title: 'Ancien épisode', source: 'Source', text: TEXT,
      savedAt: '2026-01-02T03:04:05.000Z' },
    { id: otherKey, title: 'Sans audio', source: 'Source', text: 'another caption',
      savedAt: '2026-01-03T00:00:00.000Z' },
  ];
  const downloads = createPodcastDownloads({
    dataDir, episodeAudio: cache, library: libraryWith(records),
  });

  const listed = await downloads.list();
  assert.equal(listed.length, 1);
  const [entry] = listed;
  assert.equal(entry.id, KEY);
  assert.equal(entry.key, KEY);
  assert.equal(entry.feedUrl, FEED);
  assert.equal(entry.episodeId, EPISODE_ID);
  assert.equal(entry.title, 'Ancien épisode');
  assert.equal(entry.source, 'Source');
  assert.equal(entry.audioUrl, null);
  assert.equal(entry.downloadedAt, '2026-01-02T03:04:05.000Z');
  assert.equal(entry.size, bytes.length);
  assert.equal(entry.localAudioUrl, draft.audioUrl);
  assert.ok(await cache.resolveRequest(entry.localAudioUrl));
  await cache.close();
});

test('an episode with both sources lists once with transcript-matched audio', async t => {
  const dataDir = await temporaryDirectory(t);
  const transcriptBytes = audioBytes('exact transcript stream');
  const downloadBytes = audioBytes('standalone download stream');
  const cache = createEpisodeAudioCache({
    dataDir,
    downloadAudio: memoryDownloader(downloadBytes),
  });

  const transcriptDraft = await cache.capture(AUDIO, {});
  await cache.bind(transcriptDraft.audioUrl, { id: KEY, text: TEXT });
  await cache.retain(transcriptDraft.audioUrl, { id: KEY, text: TEXT });

  const records = [
    { id: KEY, title: 'Titre transcrit', source: 'Source', text: TEXT,
      savedAt: '2099-12-31T23:59:59.000Z' },
  ];
  const downloads = createPodcastDownloads({
    dataDir, episodeAudio: cache, library: libraryWith(records),
  });
  const downloaded = await downloads.download(episode({ title: 'Titre explicite' }));
  assert.notEqual(downloaded.localAudioUrl, transcriptDraft.audioUrl);

  const listed = await downloads.list();
  assert.equal(listed.length, 1);
  const [entry] = listed;
  // Audio preference goes to the exact stream behind the confirmed transcript,
  // never inferred from the saved/downloaded timestamps.
  assert.equal(entry.localAudioUrl, transcriptDraft.audioUrl);
  // Explicit download metadata may still enrich the merged entry.
  assert.equal(entry.title, 'Titre explicite');
  assert.equal(entry.audioUrl, AUDIO);
  assert.equal(entry.size, downloadBytes.length);
  await cache.close();
});

test('parsePodcastKey is exported and canonicalizes episode ids', () => {
  assert.deepEqual(parsePodcastKey(KEY), { feedUrl: FEED, episodeId: EPISODE_ID });
  assert.deepEqual(parsePodcastKey(JSON.stringify(['rss', `${FEED} `, EPISODE_ID])),
    { feedUrl: FEED, episodeId: EPISODE_ID });
  assert.equal(parsePodcastKey(JSON.stringify(['http', FEED, EPISODE_ID])), null);
  assert.equal(parsePodcastKey(JSON.stringify(['rss', 'not a url', EPISODE_ID])), null);
  assert.equal(parsePodcastKey('not json'), null);
  assert.equal(parsePodcastKey(null), null);
});

test('list reports audioProfile only for the converted copy the playback path chose', async t => {
  const dataDir = await temporaryDirectory(t);
  const exactBytes = audioBytes('exact transcript');
  const syncedBytes = oggBytes('converted copy');
  const otherBytes = audioBytes('string callback');
  const cache = createEpisodeAudioCache({
    dataDir,
    downloadAudio: async (url, destination) => {
      const contents = url.includes('other') ? otherBytes : exactBytes;
      await writeFile(destination, contents, { flag: 'wx' });
      return { contentType: 'audio/mpeg' };
    },
  });
  t.after(() => cache.close());

  const exact = await cache.capture(AUDIO, {});
  await cache.bind(exact.audioUrl, { id: KEY, text: TEXT });
  await cache.retain(exact.audioUrl, { id: KEY, text: TEXT, revision: REVISION });
  const converted = await cache.syncTranscriptAudio(REVISION, prepareFrom(syncedBytes));

  const other = await cache.capture('https://cdn.example.test/other.mp3', {});
  await cache.bind(other.audioUrl, { id: OTHER_KEY, text: 'Autre texte.' });
  await cache.retain(other.audioUrl, { id: OTHER_KEY, text: 'Autre texte.' });

  const records = [
    { id: KEY, title: 'Converti', source: 'Source', text: TEXT, revision: REVISION },
    { id: OTHER_KEY, title: 'Original', source: 'Source', text: 'Autre texte.' },
  ];
  const downloads = createPodcastDownloads({
    dataDir,
    episodeAudio: cache,
    library: libraryWith(records),
    // The playback path picks the synced copy for the first record and the
    // exact original for the second; older string callbacks keep working.
    pairedAudio: async record => record.id === KEY
      ? { audioUrl: converted.audioUrl, audioProfile: converted.profile }
      : other.audioUrl,
  });

  // A catalog entry may enrich the same episode's metadata, but the profile of
  // the played converted copy must survive the merge.
  const downloaded = await downloads.download(episode());
  assert.equal(downloaded.audioProfile, null);
  const listed = await downloads.list();
  const convertedRow = listed.find(row => row.id === KEY);
  const originalRow = listed.find(row => row.id === OTHER_KEY);
  assert.equal(convertedRow.title, 'Premier épisode');
  assert.equal(convertedRow.localAudioUrl, converted.audioUrl);
  assert.equal(convertedRow.audioProfile, 'opus-24-mono');
  assert.equal(originalRow.localAudioUrl, other.audioUrl);
  assert.equal(originalRow.audioProfile, null);
});

test('remove deletes the catalog and cached episode audio but keeps unrelated episodes', async t => {
  const dataDir = await temporaryDirectory(t);
  const episodeBytes = audioBytes('downloaded episode');
  const otherBytes = audioBytes('unrelated download');
  const transcriptBytes = audioBytes('transcript source');
  const syncedBytes = oggBytes('synced source');
  const calls = [];
  const downloader = fakeDownload(async ({ url, destination }) => {
    calls.push(url);
    const contents = url.includes('other') ? otherBytes
      : url.includes('transcript') ? transcriptBytes : episodeBytes;
    await writeFile(destination, contents, { flag: 'wx', mode: 0o600 });
    return { contentType: 'audio/mpeg' };
  });
  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: downloader.download });
  const downloads = createPodcastDownloads({ dataDir, episodeAudio: cache, library: libraryWith() });
  t.after(() => cache.close());

  const saved = await downloads.download(episode());
  const transcript = await cache.capture('https://cdn.example.test/transcript.mp3', {});
  await cache.bind(transcript.audioUrl, { id: KEY, text: TEXT });
  await cache.retain(transcript.audioUrl, { id: KEY, text: TEXT, revision: REVISION });
  const synced = await cache.syncTranscriptAudio(REVISION, prepareFrom(syncedBytes));
  const other = await downloads.download(episode({
    episodeId: 'episode-2', audioUrl: 'https://cdn.example.test/other.mp3', title: 'Deuxième',
  }));

  const transcriptPath = (await cache.originalForTranscript({
    id: KEY, text: TEXT, revision: REVISION,
  })).filePath;
  const syncedPath = (await cache.resolveRequest(synced.audioUrl)).filePath;
  const catalogPath = join(dataDir, 'podcast-downloads', `${sha256(KEY)}.json`);
  assert.ok(await exists(catalogPath));

  const subtitlesDir = join(dataDir, 'subtitles');
  await mkdir(subtitlesDir, { recursive: true });
  await writeFile(join(subtitlesDir, 'episode.vtt'), TEXT, 'utf8');
  await writeFile(join(dataDir, 'history.json'), '[]', 'utf8');
  const linksDir = join(dataDir, 'episode-audio', 'revision-links');
  await mkdir(linksDir, { recursive: true });
  await writeFile(join(linksDir, REVISION), 'c'.repeat(64), 'utf8');

  assert.equal(await downloads.remove(saved.id, [
    { id: KEY, text: TEXT, revision: REVISION },
  ]), true);

  assert.equal(await exists(catalogPath), false);
  assert.equal(await cache.resolveRequest(saved.localAudioUrl), null);
  assert.equal(await cache.resolveRequest(transcript.audioUrl), null);
  assert.equal(await cache.resolveRequest(synced.audioUrl), null);
  assert.equal(await cache.forTranscript({ id: KEY, text: '' }), null);
  assert.equal(await cache.forTranscript({ id: KEY, text: TEXT }), null);
  assert.equal(await cache.syncedForTranscript(REVISION), null);
  assert.equal(await exists(transcriptPath), false);
  assert.equal(await exists(syncedPath), false);

  // Side data and the other downloaded episode survive.
  assert.equal(await readFile(join(subtitlesDir, 'episode.vtt'), 'utf8'), TEXT);
  assert.equal(await readFile(join(dataDir, 'history.json'), 'utf8'), '[]');
  assert.equal(await readFile(join(linksDir, REVISION), 'utf8'), 'c'.repeat(64));
  const listed = await downloads.list();
  assert.deepEqual(listed.map(row => row.id), [other.id]);
  assert.ok(await cache.resolveRequest(other.localAudioUrl));

  // Removal is not a tombstone: a later explicit download works again.
  const before = calls.length;
  const again = await downloads.download(episode());
  assert.equal(again.id, saved.id);
  assert.equal(calls.length, before + 1);
  assert.ok(await cache.resolveRequest(again.localAudioUrl));

  // A pure download (no transcript records at all) is removed the same way.
  assert.equal(await downloads.remove(saved.id, []), true);
  assert.equal(await exists(catalogPath), false);
  assert.equal(await cache.resolveRequest(again.localAudioUrl), null);
  assert.deepEqual((await downloads.list()).map(row => row.id), [other.id]);
});

test('remove aborts an in-flight download before the catalog is written', async t => {
  const dataDir = await temporaryDirectory(t);
  const bytes = audioBytes('cancelled download');
  let started;
  const start = new Promise(resolve => { started = resolve; });
  const downloader = fakeDownload(async ({ destination, signal }) => {
    started();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 5000);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    });
    await writeFile(destination, bytes, { flag: 'wx', mode: 0o600 });
    return { contentType: 'audio/mpeg' };
  });
  const cache = createEpisodeAudioCache({ dataDir, downloadAudio: downloader.download });
  const downloads = createPodcastDownloads({ dataDir, episodeAudio: cache, library: libraryWith() });
  t.after(() => cache.close());

  const pending = downloads.download(episode()).catch(error => error);
  await start;
  assert.equal(await downloads.remove(KEY, []), false);
  const failure = await pending;
  assert.equal(failure.name, 'AbortError');

  assert.deepEqual(await downloads.list(), []);
  assert.deepEqual(await readdir(join(dataDir, 'podcast-downloads')).catch(() => []), []);
  assert.equal(await cache.forTranscript({ id: KEY, text: '' }), null);
});

test('remove accepts alias ids, ignores unrelated records and validates its input', async t => {
  const dataDir = await temporaryDirectory(t);
  const bytes = [audioBytes('alias audio'), audioBytes('other audio')];
  let index = 0;
  const cache = createEpisodeAudioCache({
    dataDir,
    downloadAudio: async (_url, destination) => {
      await writeFile(destination, bytes[index++], { flag: 'wx' });
      return { contentType: 'audio/mpeg' };
    },
  });
  t.after(() => cache.close());

  // Same feed/episode after canonicalization, different raw id string.
  const aliasKey = JSON.stringify(['rss', `${FEED} `, EPISODE_ID]);
  assert.deepEqual(parsePodcastKey(aliasKey), { feedUrl: FEED, episodeId: EPISODE_ID });
  const alias = await cache.capture(AUDIO, {});
  await cache.bind(alias.audioUrl, { id: aliasKey, text: TEXT });
  await cache.retain(alias.audioUrl, { id: aliasKey, text: TEXT, revision: REVISION });

  const other = await cache.capture('https://cdn.example.test/other.mp3', {});
  await cache.bind(other.audioUrl, { id: OTHER_KEY, text: 'Autre texte.' });
  await cache.retain(other.audioUrl, { id: OTHER_KEY, text: 'Autre texte.', revision: OTHER_REVISION });

  const calls = [];
  const episodeAudio = {
    ...cache,
    removeEpisodeAudio: async (id, records) => {
      calls.push([id, records]);
      return cache.removeEpisodeAudio(id, records);
    },
  };
  const downloads = createPodcastDownloads({ dataDir, episodeAudio, library: libraryWith() });

  await assert.rejects(downloads.remove('not an id', []), /podcast episode id/);
  await assert.rejects(downloads.remove(KEY, 'not records'), /records must be an array/);

  const aliasRecord = { id: aliasKey, text: TEXT, revision: REVISION };
  const unrelatedRecord = { id: OTHER_KEY, text: 'Autre texte.', revision: OTHER_REVISION };
  assert.equal(await downloads.remove(KEY,
    [aliasRecord, unrelatedRecord, null, 'junk']), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], KEY);
  assert.deepEqual(calls[0][1], [aliasRecord]);

  assert.equal(await cache.resolveRequest(alias.audioUrl), null);
  assert.equal(await cache.forTranscript({ id: aliasKey, text: TEXT }), null);
  assert.ok(await cache.resolveRequest(other.audioUrl));
  assert.ok(await cache.forTranscript({
    id: OTHER_KEY, text: 'Autre texte.', revision: OTHER_REVISION,
  }));
});
