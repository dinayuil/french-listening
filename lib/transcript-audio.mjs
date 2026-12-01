import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parsePodcastKey } from './downloads.mjs';

const REVISION = /^[0-9a-f]{64}$/;
const episodeDigest = id => createHash('sha256').update(id).digest('hex');

function canonicalEpisodeKey(id) {
  const episode = parsePodcastKey(id);
  return episode ? JSON.stringify(['rss', episode.feedUrl, episode.episodeId]) : null;
}

export function createTranscriptAudio({ dataDir, library, episodeAudio, encode }) {
  const links = join(dataDir, 'episode-audio', 'revision-links');
  const closing = new AbortController();
  const { signal } = closing;
  let syncTail = Promise.resolve();
  let cloudInventory = null;
  const episodeJobs = new Map();

  function runForEpisode(id, task) {
    const run = (episodeJobs.get(id) ?? Promise.resolve()).then(task);
    const settled = run.catch(() => undefined);
    episodeJobs.set(id, settled);
    void settled.then(() => {
      if (episodeJobs.get(id) === settled) episodeJobs.delete(id);
    });
    return run;
  }

  function runWithSync(task) {
    const run = syncTail.then(task);
    syncTail = run.catch(() => undefined);
    return run;
  }

  async function previousRevision(revision) {
    try {
      const previous = await readFile(join(links, revision), 'utf8');
      return REVISION.test(previous) ? previous : null;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function revisionsFor(revision) {
    const revisions = new Set([revision]);
    let previous = await previousRevision(revision);
    while (previous && !revisions.has(previous)) {
      revisions.add(previous);
      previous = await previousRevision(previous);
    }
    return revisions;
  }

  async function describeLocalAudio(record) {
    const original = await episodeAudio.forTranscript(record);
    if (original) return { audioUrl: original };
    if (!REVISION.test(record.revision ?? '')) return null;
    const cached = await findCachedAudio(record);
    return cached ? { audioUrl: cached.audioUrl, audioProfile: cached.profile } : null;
  }

  async function findCachedAudio(record) {
    for (const revision of await revisionsFor(record.revision)) {
      const cached = await episodeAudio.syncedForTranscript(revision);
      if (cached) return cached;
    }
    return null;
  }

  async function withLocalAudio(record) {
    if (!record) return null;
    const audioUrl = (await describeLocalAudio(record))?.audioUrl;
    return audioUrl ? { ...record, audioUrl } : record;
  }

  async function fetchPairedAudio(record) {
    if (await library.isTranscriptAudioDeleted(canonicalEpisodeKey(record.id), { signal })) return null;
    for (const candidate of await revisionsFor(record.revision)) {
      signal.throwIfAborted();
      const cached = await episodeAudio.syncTranscriptAudio(candidate, async destination => {
        const manifest = await library.getTranscriptAudioManifest(candidate, { signal });
        if (!manifest) return null;
        await library.downloadTranscriptAudio(manifest, destination, { signal });
        return manifest;
      });
      if (cached) return { audioUrl: cached.audioUrl };
    }
    return null;
  }

  function getAudio({ id, revision } = {}) {
    const episodeId = canonicalEpisodeKey(id);
    if (typeof revision !== 'string' || !REVISION.test(revision) || !episodeId) return null;
    return runForEpisode(episodeId, async () => {
      const record = await library.getTranscript(id);
      if (record?.revision !== revision) return null;
      const local = await describeLocalAudio(record);
      return local ? { audioUrl: local.audioUrl } : fetchPairedAudio(record);
    });
  }

  async function cloudAudio() {
    const { url, username } = await library.getWebdavSettings();
    const groups = new Map();
    if (!url) return { configured: false, groups };
    const [revisions, local, deleted] = await Promise.all([
      library.listTranscriptAudioRevisions({ signal }),
      library.listTranscriptRevisions(),
      library.listDeletedAudioEpisodes({ signal }),
    ]);
    const known = new Map(local.map(record => [record.revision, record]));
    const index = [...revisions];
    // Both text and audio live in immutable sidecars. Bound request fan-out on
    // accounts with many revisions without holding an audio file in memory.
    for (let offset = 0; offset < index.length; offset += 6) {
      const rows = await Promise.all(index.slice(offset, offset + 6).map(async revision => {
        const audio = await library.getTranscriptAudioRecord(revision, { signal });
        if (!audio || audio.deleted) return null;
        const record = known.get(revision) ?? await library.getRemoteTranscriptRevision(revision, { signal });
        const episodeId = record && canonicalEpisodeKey(record.id);
        return episodeId ? { record, audio, episodeId } : null;
      }));
      for (const row of rows) {
        if (!row || deleted.has(episodeDigest(row.episodeId))) continue;
        const existing = groups.get(row.episodeId) ?? [];
        existing.push(row);
        groups.set(row.episodeId, existing);
      }
    }
    return { configured: true, groups, expectedSettings: { url, username } };
  }

  async function listCloudPodcasts() {
    const { configured, groups, expectedSettings } = await cloudAudio();
    const episodes = [];
    const revisionsByEpisode = new Map();
    for (const [episodeId, tracks] of groups) {
      revisionsByEpisode.set(episodeId, tracks.map(track => track.record.revision));
      const byRevision = new Map(tracks.map(track => [track.record.revision, track]));
      let current;
      let match;
      for (const id of new Set([episodeId, ...tracks.map(track => track.record.id)])) {
        current = await library.getTranscript(id);
        if (!current) continue;
        match = [...await revisionsFor(current.revision)].map(revision => byRevision.get(revision)).find(Boolean);
        if (match) break;
      }
      const { record, audio } = match ?? tracks.sort((a, b) => b.record.savedAt.localeCompare(a.record.savedAt))[0];
      const local = await describeLocalAudio(match ? current : record);
      episodes.push({ id: match ? current.id : record.id, title: record.title, source: record.source, savedAt: record.savedAt,
        size: audio.size, audioProfile: audio.profile, localAvailable: Boolean(local),
        availableToDownload: Boolean(match) });
    }
    episodes.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
    cloudInventory = configured ? { revisionsByEpisode, expectedSettings } : null;
    return { configured, episodes };
  }

  function deleteCloudPodcast(id) {
    const episodeId = canonicalEpisodeKey(id);
    if (!episodeId) return false;
    const inventory = cloudInventory;
    const confirmedRevisions = inventory?.revisionsByEpisode.get(episodeId);
    if (!confirmedRevisions) throw new Error('请先刷新云端音频列表。');
    return runWithSync(() => runForEpisode(episodeId, async () => {
      const { url, username } = await library.getWebdavSettings();
      const { expectedSettings } = inventory;
      if (url !== expectedSettings.url || username !== expectedSettings.username) {
        throw new Error('WebDAV 帐号已更改，请刷新云端音频列表。');
      }
      const local = (await library.listTranscriptRevisions()).filter(record => canonicalEpisodeKey(record.id) === episodeId);
      const { groups } = await cloudAudio();
      const tracks = groups.get(episodeId) ?? [];
      const revisions = new Set([...confirmedRevisions, ...local.map(record => record.revision),
        ...tracks.map(track => track.record.revision)]);
      for (const revision of [...revisions]) {
        for (const candidate of await revisionsFor(revision)) revisions.add(candidate);
      }
      const result = await library.deleteTranscriptAudio([...revisions], { episodeId, expectedSettings, signal });
      if (result?.reclaimError) {
        throw new Error('已停止同步这集。WebDAV 未能清理全部音频文件，请检查服务器的删除权限。');
      }
      return true;
    }));
  }

  function downloadCloudPodcast(id) {
    const episodeId = canonicalEpisodeKey(id);
    if (!episodeId) return false;
    return runForEpisode(episodeId, async () => {
      const record = await library.getTranscript(id);
      return Boolean(record && await fetchPairedAudio(record));
    });
  }

  function deleteDownloadedPodcast(id, downloads) {
    const episodeId = canonicalEpisodeKey(id);
    if (!episodeId) return false;
    return runForEpisode(episodeId, async () => {
      const records = (await library.listTranscriptRevisions()).filter(record => canonicalEpisodeKey(record.id) === episodeId);
      return downloads.remove(id, records);
    });
  }

  async function uploadDownloadedPodcast(id) {
    const episodeId = canonicalEpisodeKey(id);
    if (!episodeId) throw new Error('无法识别这集节目。');
    const { url, username, audioSyncProfile } = await library.getWebdavSettings();
    if (!url) throw new Error('请先在客户端设置中填写 WebDAV 地址。');
    return runWithSync(() => runForEpisode(episodeId, async () => {
      const record = await library.getTranscript(id);
      if (!record || !REVISION.test(record.revision ?? '')) {
        throw new Error('请先保存这集音频对应的字幕，再同步到云端。');
      }

      const upload = async ({ filePath, sha256, size, profile }) => {
        const { manifest, uploaded } = await library.uploadPodcastAudio(record, {
          episodeId, filePath, sha256, size, profile, expectedSettings: { url, username }, signal,
        });
        return { uploaded, audioProfile: manifest.profile };
      };

      const cached = await findCachedAudio(record);
      const file = cached && await episodeAudio.resolveRequest(cached.audioUrl);
      if (file) return upload({ ...cached, filePath: file.filePath });

      const original = await episodeAudio.originalForTranscript(record);
      if (!original) throw new Error('本机没有与已保存字幕配对的音频。');
      if (!encode) throw new Error('请在 Windows 客户端转换并同步这集原始音频。');
      const profile = audioSyncProfile === 'opus-32-stereo' ? audioSyncProfile : 'opus-24-mono';
      return withEncodedAudio(original, profile, upload);
    }));
  }

  async function inherit(previous, next) {
    await episodeAudio.inheritTranscript(previous, next);
    // Keep an edit connected to its source even if the device has yet to fetch
    // the audio. The subtitle stays readable while offline and on older clients.
    if (!parsePodcastKey(previous.id)) return;
    await mkdir(links, { recursive: true });
    await writeFile(join(links, next.revision), previous.revision, { flag: 'wx', flush: true }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  }

  async function publishRecord(record, episodeId, inherited, profile, published) {
    if (inherited) {
      const sourceRevision = [...await revisionsFor(record.revision)].find(revision => published.has(revision));
      const manifest = sourceRevision && await library.getTranscriptAudioManifest(sourceRevision, { signal });
      if (manifest) {
        if (await library.isTranscriptAudioDeleted(episodeId, { signal })) return false;
        await library.linkTranscriptAudio(record.revision, manifest, { signal });
        return true;
      }
    }
    const original = profile && await episodeAudio.originalForTranscript(record);
    if (!original) return false;
    return withEncodedAudio(original, profile, async input => {
      if (await library.isTranscriptAudioDeleted(episodeId, { signal })) return false;
      await library.uploadTranscriptAudio(record.revision, { ...input, signal });
      return true;
    });
  }

  async function withEncodedAudio(original, profile, useAudio) {
    const temp = await mkdtemp(join(dataDir, 'ecoute-opus-'));
    try {
      const filePath = join(temp, 'audio.ogg');
      const info = await encode({ source: original.filePath, destination: filePath, profile, signal });
      signal.throwIfAborted();
      return await useAudio({ ...info, filePath, profile });
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function publish({ profile }) {
    const candidates = [];
    for (const record of await library.listCurrentTranscripts()) {
      signal.throwIfAborted();
      const episodeId = canonicalEpisodeKey(record.id);
      if (!episodeId || !REVISION.test(record.revision ?? '')) continue;
      const inherited = await previousRevision(record.revision);
      const original = profile && await episodeAudio.originalForTranscript(record);
      if (inherited || original) candidates.push({ record, inherited, episodeId });
    }
    if (!candidates.length) return;

    const [published, deleted] = await Promise.all([
      library.listTranscriptAudioRevisions({ signal }), library.listDeletedAudioEpisodes({ signal }),
    ]);
    let failure;
    for (const { record, inherited, episodeId } of candidates) {
      signal.throwIfAborted();
      if (published.has(record.revision) || deleted.has(episodeDigest(episodeId))) continue;
      try {
        const uploaded = await runForEpisode(episodeId, () => publishRecord(record, episodeId, inherited, profile, published));
        if (uploaded) published.add(record.revision);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  }

  function syncWebdav(activity) {
    return runWithSync(async () => {
      const result = await library.syncTranscripts(activity);
      try {
        const settings = encode ? await library.getWebdavSettings() : null;
        const profile = settings?.audioSyncProfile;
        await publish({ profile: profile && profile !== 'off' ? profile : null });
        return result;
      } catch (error) {
        if (signal.aborted) return result;
        console.warn('écoute: paired audio sync failed', error);
        return { ...result, audioSyncWarning: '配对音频同步失败，可以点「立即同步」重试。' };
      }
    });
  }

  return { describeLocalAudio, withLocalAudio, getAudio, inherit, syncWebdav, listCloudPodcasts,
    deleteCloudPodcast, downloadCloudPodcast, deleteDownloadedPodcast, uploadDownloadedPodcast,
    close: () => closing.abort() };
}
