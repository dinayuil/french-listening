import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const REVISION = /^[0-9a-f]{64}$/;

export function createTranscriptAudio({ dataDir, library, episodeAudio, encode }) {
  const links = join(dataDir, 'episode-audio', 'revision-links');
  const closing = new AbortController();
  const { signal } = closing;
  let syncTail = Promise.resolve();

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

  async function getLocalAudio(record) {
    const original = await episodeAudio.forTranscript(record);
    if (original) return original;
    if (!REVISION.test(record.revision ?? '')) return null;
    for (const revision of await revisionsFor(record.revision)) {
      const cached = await episodeAudio.syncedForTranscript(revision);
      if (cached) return cached.audioUrl;
    }
    return null;
  }

  async function withLocalAudio(record) {
    if (!record) return null;
    const audioUrl = await getLocalAudio(record);
    return audioUrl ? { ...record, audioUrl } : record;
  }

  async function getAudio({ id, revision } = {}) {
    if (typeof revision !== 'string' || !REVISION.test(revision)
        || typeof id !== 'string' || !id.startsWith('["rss",')) return null;
    const record = await library.getTranscript(id);
    if (record?.revision !== revision) return null;
    const localAudio = await getLocalAudio(record);
    if (localAudio) return { audioUrl: localAudio };

    for (const candidate of await revisionsFor(revision)) {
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

  async function inherit(previous, next) {
    await episodeAudio.inheritTranscript(previous, next);
    // Keep an edit connected to its source even if the device has yet to fetch
    // the audio. The subtitle stays readable while offline and on older clients.
    if (!previous.id.startsWith('["rss",')) return;
    await mkdir(links, { recursive: true });
    await writeFile(join(links, next.revision), previous.revision, { flag: 'wx', flush: true }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  }

  async function publish({ profile }) {
    const candidates = [];
    for (const record of await library.listCurrentTranscripts()) {
      signal.throwIfAborted();
      if (!record.id.startsWith('["rss",') || !REVISION.test(record.revision ?? '')) continue;
      const inherited = await previousRevision(record.revision);
      const original = profile ? await episodeAudio.originalForTranscript(record) : null;
      if (inherited || original) candidates.push({ record, original, inherited });
    }
    if (!candidates.length) return;

    const published = await library.listTranscriptAudioRevisions({ signal });
    let failure;
    for (const { record, original, inherited } of candidates) {
      signal.throwIfAborted();
      if (published.has(record.revision)) continue;
      try {
        if (inherited) {
          const revisions = await revisionsFor(record.revision);
          const sourceRevision = [...revisions].find(revision => published.has(revision));
          if (sourceRevision) {
            const manifest = await library.getTranscriptAudioManifest(sourceRevision, { signal });
            if (manifest) {
              await library.linkTranscriptAudio(record.revision, manifest, { signal });
              published.add(record.revision);
              continue;
            }
          }
        }
        if (!original) continue;
        const temp = await mkdtemp(join(dataDir, 'ecoute-opus-'));
        try {
          const filePath = join(temp, 'audio.ogg');
          const info = await encode({ source: original.filePath, destination: filePath, profile, signal });
          signal.throwIfAborted();
          await library.uploadTranscriptAudio(record.revision, { ...info, filePath, signal });
          published.add(record.revision);
        } finally {
          await rm(temp, { recursive: true, force: true }).catch(() => undefined);
        }
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  }

  function syncWebdav(activity) {
    const run = syncTail.then(async () => {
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
    syncTail = run.catch(() => undefined);
    return run;
  }

  return { getLocalAudio, withLocalAudio, getAudio, inherit, syncWebdav, close: () => closing.abort() };
}
