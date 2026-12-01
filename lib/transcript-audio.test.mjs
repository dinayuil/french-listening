import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createTranscriptAudio } from './transcript-audio.mjs';

const id = JSON.stringify(['rss', 'https://example.test/feed.xml', 'episode']);
const revision = 'a'.repeat(64);
const laterRevision = 'b'.repeat(64);
const record = { id, revision, title: 'Une émission', source: 'Radio',
  savedAt: '2026-03-01T10:00:00.000Z', text: 'Bonjour.' };
const opus = { revision, sha256: 'c'.repeat(64), size: 15, profile: 'opus-32-stereo' };
const idDigest = createHash('sha256').update(id).digest('hex');

async function setup(t, { canEncode = true } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ecoute-transcript-audio-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const tracks = new Map([[revision, opus]]);
  const deleted = new Set();
  const previous = { record, cached: null, uploads: 0, downloads: 0, removalArguments: null,
    manualUploads: [], encoded: [], originalAvailable: true, bulkSyncs: 0,
    settings: { url: 'https://example.test/dav/', username: 'test', audioSyncProfile: 'opus-24-mono' } };
  const library = {
    getWebdavSettings: async () => ({ ...previous.settings }),
    listTranscriptRevisions: async () => previous.record ? [previous.record] : [],
    listCurrentTranscripts: async () => previous.record ? [previous.record] : [],
    getTranscript: async () => previous.record,
    getRemoteTranscriptRevision: async key => key === revision ? record : null,
    listTranscriptAudioRevisions: async () => new Set(tracks.keys()),
    listDeletedAudioEpisodes: async () => new Set(deleted),
    isTranscriptAudioDeleted: async key => deleted.has(createHash('sha256').update(key).digest('hex')),
    getTranscriptAudioRecord: async key => tracks.get(key) ?? null,
    getTranscriptAudioManifest: async key => {
      const item = tracks.get(key);
      return item && !item.deleted ? item : null;
    },
    downloadTranscriptAudio: async (_, file) => {
      previous.downloads += 1;
      await writeFile(file, 'OggS');
    },
    uploadTranscriptAudio: async () => { previous.uploads += 1; },
    uploadPodcastAudio: async (target, input) => {
      const { episodeId, filePath, sha256, size, profile, expectedSettings } = input;
      assert.equal(episodeId, id);
      assert.deepEqual(expectedSettings, { url: previous.settings.url, username: previous.settings.username });
      previous.manualUploads.push({ target, filePath, sha256, size, profile });
      const manifest = { revision: target.revision, sha256, size, profile };
      tracks.set(target.revision, manifest);
      deleted.delete(idDigest);
      return { manifest, uploaded: true };
    },
    deleteTranscriptAudio: async (revisions, { episodeId }) => {
      assert.equal(episodeId, id);
      assert.ok(revisions.includes(revision));
      deleted.add(idDigest);
      for (const key of revisions) tracks.set(key, { revision: key, deleted: true });
    },
    syncTranscripts: async () => {
      previous.bulkSyncs += 1;
      return { uploaded: 0, downloaded: 0, conflicts: 0 };
    },
  };
  const episodeAudio = {
    forTranscript: async () => null,
    originalForTranscript: async () => previous.originalAvailable ? { filePath: join(dataDir, 'original.mp3') } : null,
    resolveRequest: async () => ({ filePath: join(dataDir, 'cached.ogg') }),
    syncedForTranscript: async key => previous.cached?.revision === key ? previous.cached : null,
    syncTranscriptAudio: async (key, prepare) => {
      const metadata = await prepare(join(dataDir, `${key}.ogg`));
      previous.cached = metadata && { ...metadata, audioUrl: `/desktop-audio/${'d'.repeat(32)}` };
      return previous.cached;
    },
  };
  const encode = canEncode ? async ({ source, destination, profile }) => {
    previous.encoded.push({ source, profile });
    await writeFile(destination, 'OggS');
    return { sha256: opus.sha256, size: opus.size, profile };
  } : null;
  const audio = createTranscriptAudio({ dataDir, library, episodeAudio, encode });
  t.after(() => audio.close());
  return { audio, previous };
}

test('cloud inventory shows Opus profile on a device with no downloaded transcript', async t => {
  const { audio, previous } = await setup(t);
  previous.record = null;
  assert.deepEqual(await audio.listCloudPodcasts(), { configured: true, episodes: [{
    id, title: record.title, source: record.source, savedAt: record.savedAt,
    size: opus.size, audioProfile: opus.profile, localAvailable: false, availableToDownload: false,
  }] });
  assert.equal(previous.downloads, 0);
});

test('deleting cloud audio hides it and suppresses republishing newer revisions', async t => {
  const { audio, previous } = await setup(t);
  assert.ok(await audio.getAudio({ id, revision }));
  assert.equal((await audio.describeLocalAudio(record)).audioProfile, opus.profile);
  assert.equal((await audio.listCloudPodcasts()).episodes.length, 1);
  assert.equal(await audio.deleteCloudPodcast(id), true);
  assert.equal((await audio.listCloudPodcasts()).episodes.length, 0);
  assert.ok(await audio.describeLocalAudio(record), 'cloud removal keeps already downloaded audio');
  assert.equal(await audio.downloadCloudPodcast(id), false);

  const alias = JSON.stringify(['rss', 'https://EXAMPLE.test/feed.xml', 'episode']);
  previous.record = { ...record, id: alias, revision: laterRevision };
  assert.equal(await audio.getAudio({ id: alias, revision: laterRevision }), null);
  assert.deepEqual(await audio.syncWebdav(), { uploaded: 0, downloaded: 0, conflicts: 0 });
  assert.equal(previous.uploads, 0);
  assert.equal(previous.encoded.length, 0);
  assert.equal(previous.downloads, 1);
});

test('local audio removal gives the cache trusted transcript revisions and leaves the cloud listing', async t => {
  const { audio, previous } = await setup(t);
  assert.ok(await audio.getAudio({ id, revision }));
  const downloads = { remove: async (...args) => {
    previous.removalArguments = args;
    previous.cached = null;
    return true;
  } };
  assert.equal(await audio.deleteDownloadedPodcast(id, downloads), true);
  assert.deepEqual(previous.removalArguments, [id, [record]]);
  assert.equal(await audio.describeLocalAudio(record), null);
  assert.equal((await audio.listCloudPodcasts()).episodes.length, 1);
});

test('a stale cloud inventory cannot delete audio in a newly configured account', async t => {
  const { audio, previous } = await setup(t);
  assert.equal((await audio.listCloudPodcasts()).episodes.length, 1);
  previous.settings.username = 'another account';
  await assert.rejects(audio.deleteCloudPodcast(id), /帐号已更改/);
  assert.equal((await audio.listCloudPodcasts()).episodes.length, 1);
});

test('manual Windows upload defaults to mono with automatic audio sync off', async t => {
  const { audio, previous } = await setup(t);
  previous.settings.audioSyncProfile = 'off';
  assert.deepEqual(await audio.uploadDownloadedPodcast(id), { uploaded: true, audioProfile: 'opus-24-mono' });
  assert.equal(previous.bulkSyncs, 0);
  assert.equal(previous.settings.audioSyncProfile, 'off');
  assert.equal(previous.encoded[0].profile, 'opus-24-mono');
  assert.match(previous.encoded[0].source, /original\.mp3$/);
  assert.equal(previous.manualUploads[0].target, record);

  previous.settings.audioSyncProfile = 'opus-32-stereo';
  assert.equal((await audio.uploadDownloadedPodcast(id)).audioProfile, 'opus-32-stereo');
  assert.equal(previous.encoded[1].profile, 'opus-32-stereo');
});

test('manual Android upload restores deleted cloud audio directly from the cached Opus', async t => {
  const { audio, previous } = await setup(t, { canEncode: false });
  await audio.getAudio({ id, revision });
  await audio.listCloudPodcasts();
  await audio.deleteCloudPodcast(id);
  assert.deepEqual((await audio.listCloudPodcasts()).episodes, []);
  assert.deepEqual(await audio.uploadDownloadedPodcast(id), { uploaded: true, audioProfile: opus.profile });
  assert.equal(previous.bulkSyncs, 0);
  assert.match(previous.manualUploads[0].filePath, /cached\.ogg$/);
  assert.equal((await audio.listCloudPodcasts()).episodes[0].audioProfile, opus.profile);
});

test('manual upload checks for the account and matched subtitle audio', async t => {
  const { audio, previous } = await setup(t, { canEncode: false });
  await assert.rejects(audio.uploadDownloadedPodcast(id), /Windows/);
  previous.originalAvailable = false;
  await assert.rejects(audio.uploadDownloadedPodcast(id), /配对的音频/);
  previous.record = null;
  await assert.rejects(audio.uploadDownloadedPodcast(id), /先保存/);
  previous.settings.url = '';
  await assert.rejects(audio.uploadDownloadedPodcast(id), /WebDAV/);
  assert.equal(previous.manualUploads.length, 0);
});
