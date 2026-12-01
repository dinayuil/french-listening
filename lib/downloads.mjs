/**
 * Downloads complete podcast episodes so they can be listed and played again
 * without the original feed. It is a shared service (desktop main process and
 * tests only; no Electron API) built on the existing episode audio cache.
 *
 * Metadata lives in one atomic catalog file per episode keyed by the canonical
 * listening-history id:
 *   podcast-downloads/<sha256(id)>.json
 * The exact audio bytes live in the episode audio store under a standalone key
 * (`id`, empty transcript text). Valid subtitle documents never have empty
 * text, so this namespace cannot collide with transcript-associated audio, and
 * a transcript's own audio mapping is never touched.
 *
 * `list()` also surfaces pre-feature downloads: audio already retained for a
 * current confirmed transcript record. Such a record has no portable original
 * audio URL, so it reports `audioUrl: null` and only its local capability.
 *
 * A capability (`/desktop-audio/<32 hex>`) or a file path is never written to
 * the catalog, and the catalog is not part of the WebDAV sync payload.
 *
 * `remove` deletes the catalog entry plus every exact original, revision pin
 * and synced Opus copy the caller's trusted transcript revisions identify. It
 * never accepts a renderer path, and it cancels an in-flight download for the
 * same episode before deleting, so a late catalog write cannot resurrect it.
 * `list` reports `audioProfile` only for the converted copy the playback path
 * actually selected; an exact original or a plain download leaves it null.
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const CATALOG_DIR = 'podcast-downloads';
const CATALOG_FILE = /^([0-9a-f]{64})\.json$/;
const MAX_CATALOG_BYTES = 256 * 1024;
const MAX_KEY_BYTES = 16 * 1024;
const MAX_URL_BYTES = 8192;
const MAX_TITLE_BYTES = 4096;
const MAX_SOURCE_BYTES = 2048;
const MAX_DESCRIPTION_BYTES = 8192;
const MAX_EPISODE_ID_CHARS = 300;
const MAX_TRANSCRIPTS = 12;
const MAX_LANGUAGE_CHARS = 64;
const MAX_LANGUAGE_BYTES = 256;
const CATALOG_VERSION = 1;
// Mirrors the audio cache's encoder profile labels; list rows only echo a
// profile that already passed that validation.
const PROFILE = /^[a-z0-9]+(?:-[a-z0-9]+){1,4}$/;

const sha256 = value => createHash('sha256').update(value).digest('hex');
const hex = bytes => randomBytes(bytes).toString('hex');
const byteLength = value => Buffer.byteLength(value);

function createMutex() {
  let tail = Promise.resolve();
  return task => {
    const run = tail.then(task, task);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
}

function isWellFormedText(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

// Descriptive metadata is repaired instead of rejected, mirroring the history
// canonicalizer: an older renderer that stored a lone surrogate must not make
// the whole catalog unreadable.
function wellFormedText(value) {
  const parts = [];
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        parts.push(value[index], value[index + 1]);
        index += 1;
      } else {
        parts.push('\uFFFD');
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      parts.push('\uFFFD');
    } else {
      parts.push(value[index]);
    }
  }
  return parts.join('');
}

// Matches the renderer's `canonicalActivityFeedUrl`: absolute http(s), no
// credentials, no fragment. This is what makes the episode id stable.
function canonicalUrl(value, field, { optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return null;
    throw new TypeError(`${field} must be a string.`);
  }
  if (typeof value !== 'string') {
    if (optional) return null;
    throw new TypeError(`${field} must be a string.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    if (optional) return null;
    throw new Error(`${field} must not be empty.`);
  }
  if (byteLength(trimmed) > MAX_URL_BYTES) {
    if (optional) return null;
    throw new Error(`${field} is too long.`);
  }
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    if (optional) return null;
    throw new Error(`${field} is not a valid URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    if (optional) return null;
    throw new Error(`${field} must use http or https.`);
  }
  if (!url.hostname) {
    if (optional) return null;
    throw new Error(`${field} is not a valid URL.`);
  }
  url.username = '';
  url.password = '';
  url.hash = '';
  if (byteLength(url.href) > MAX_URL_BYTES) {
    if (optional) return null;
    throw new Error(`${field} is too long.`);
  }
  return url.href;
}

function canonicalText(value, field, maxBytes) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new TypeError(`${field} must be a string.`);
  const text = wellFormedText(value);
  if (byteLength(text) > maxBytes) throw new Error(`${field} is too long.`);
  return text;
}

function canonicalEpisodeId(value) {
  if (typeof value !== 'string') throw new TypeError('episodeId must be a string.');
  if (!isWellFormedText(value)) throw new Error('episodeId contains an unpaired surrogate.');
  const trimmed = value.trim();
  if (!trimmed) throw new Error('episodeId must not be empty.');
  if (trimmed.length > MAX_EPISODE_ID_CHARS) throw new Error('episodeId is too long.');
  return trimmed;
}

function canonicalTimestamp(value, field = 'downloadedAt') {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new Error(`${field} must be an ISO-8601 UTC timestamp.`);
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) {
    throw new Error(`${field} is not a valid timestamp.`);
  }
  return value;
}

function timestampOrNull(value) {
  try {
    return canonicalTimestamp(value, 'savedAt');
  } catch {
    return null;
  }
}

function canonicalDuration(value) {
  if (value === undefined || value === null) return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function canonicalPublishedAt(value) {
  if (value === undefined || value === null) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString();
}

function canonicalTranscripts(value) {
  if (!Array.isArray(value)) return [];
  const transcripts = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const url = canonicalUrl(entry.url, 'transcript url', { optional: true });
    if (!url) continue;
    const raw = typeof entry.type === 'string' ? entry.type.trim().toLowerCase() : '';
    const type = raw === 'vtt' || raw === 'srt' || raw === 'text' ? raw : 'text';
    let language = '';
    if (typeof entry.language === 'string') {
      language = wellFormedText(entry.language).trim();
      if (language.length > MAX_LANGUAGE_CHARS) language = language.slice(0, MAX_LANGUAGE_CHARS);
      if (byteLength(language) > MAX_LANGUAGE_BYTES) language = '';
    }
    transcripts.push({ url, type, language });
    if (transcripts.length >= MAX_TRANSCRIPTS) break;
  }
  return transcripts;
}

function planEpisode(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('downloadPodcast expects an episode object.');
  }
  const feedUrl = canonicalUrl(input.feedUrl, 'feedUrl');
  const rawEpisodeId = typeof input.episodeId === 'string' && input.episodeId.trim()
    ? input.episodeId
    : input.id;
  const episodeId = canonicalEpisodeId(rawEpisodeId);
  return {
    id: JSON.stringify(['rss', feedUrl, episodeId]),
    feedUrl,
    episodeId,
    title: canonicalText(input.title, 'title', MAX_TITLE_BYTES),
    source: canonicalText(input.source, 'source', MAX_SOURCE_BYTES),
    description: canonicalText(input.description, 'description', MAX_DESCRIPTION_BYTES),
    cover: canonicalUrl(input.cover, 'cover', { optional: true }),
    audioUrl: canonicalUrl(input.audioUrl, 'audioUrl'),
    link: canonicalUrl(input.link, 'link', { optional: true }),
    durationSeconds: canonicalDuration(input.durationSeconds),
    publishedAt: canonicalPublishedAt(input.publishedAt),
    transcripts: canonicalTranscripts(input.transcripts),
  };
}

// Parses an episode id without requiring it to be exactly canonical, so a
// current transcript saved by an older renderer still surfaces its audio.
// Exported for the shared coordinator: it validates an id coming from the UI
// and dedupes the cloud inventory by the same feed/episode identity.
export function parsePodcastKey(value) {
  if (typeof value !== 'string' || byteLength(value) > MAX_KEY_BYTES) return null;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[0] !== 'rss') return null;
  if (typeof parsed[1] !== 'string' || typeof parsed[2] !== 'string') return null;
  let feedUrl;
  let episodeId;
  try {
    feedUrl = canonicalUrl(parsed[1], 'feedUrl');
    episodeId = canonicalEpisodeId(parsed[2]);
  } catch {
    return null;
  }
  return { feedUrl, episodeId };
}

function canonicalCatalogRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.v !== CATALOG_VERSION) return null;
  let planned;
  try {
    planned = planEpisode(raw);
  } catch {
    return null;
  }
  if (planned.id !== raw.id) return null;
  if (!Number.isSafeInteger(raw.size) || raw.size <= 0) return null;
  let downloadedAt;
  try {
    downloadedAt = canonicalTimestamp(raw.downloadedAt);
  } catch {
    return null;
  }
  return { ...planned, downloadedAt, size: raw.size };
}

// The playback path's local-audio lookup returns either a bare capability
// (older callers) or `{ audioUrl, audioProfile }`. Only a profile the encoder
// validated is echoed; an exact original therefore stays null even if the
// caller sends an extraneous label.
function pairedLocalAudio(value) {
  if (typeof value === 'string') return { localAudioUrl: value || null, audioProfile: null };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { localAudioUrl: null, audioProfile: null };
  }
  const localAudioUrl = typeof value.audioUrl === 'string' && value.audioUrl
    ? value.audioUrl : null;
  const audioProfile = localAudioUrl && typeof value.audioProfile === 'string'
    && PROFILE.test(value.audioProfile) ? value.audioProfile : null;
  return { localAudioUrl, audioProfile };
}

function outputRecord(base, localAudioUrl, audioProfile = null) {
  return {
    id: base.id,
    key: base.id,
    feedUrl: base.feedUrl,
    episodeId: base.episodeId,
    title: base.title ?? '',
    source: base.source ?? '',
    description: base.description ?? '',
    cover: base.cover ?? null,
    audioUrl: base.audioUrl ?? null,
    link: base.link ?? null,
    durationSeconds: base.durationSeconds ?? null,
    publishedAt: base.publishedAt ?? null,
    transcripts: Array.isArray(base.transcripts) ? base.transcripts : [],
    downloadedAt: base.downloadedAt ?? null,
    size: base.size ?? null,
    localAudioUrl,
    audioProfile,
  };
}

function legacyBase(record, parsed) {
  return {
    id: record.id,
    feedUrl: parsed.feedUrl,
    episodeId: parsed.episodeId,
    title: typeof record.title === 'string' ? wellFormedText(record.title) : '',
    source: typeof record.source === 'string' ? wellFormedText(record.source) : '',
    description: '',
    cover: null,
    audioUrl: null,
    link: null,
    durationSeconds: null,
    publishedAt: null,
    transcripts: [],
    downloadedAt: timestampOrNull(record.savedAt),
    size: null,
  };
}

// An explicit catalog entry carries the portable metadata a legacy transcript
// record does not; it may enrich the result. The transcript-matched audio is
// still preferred because it is the exact stream behind the confirmed record.
function mergeBase(transcriptBase, catalog) {
  return {
    ...transcriptBase,
    ...catalog,
    title: catalog.title || transcriptBase.title,
    source: catalog.source || transcriptBase.source,
    description: catalog.description || transcriptBase.description,
  };
}

function compareDownloads(left, right) {
  const a = left.downloadedAt ? Date.parse(left.downloadedAt) : Number.NaN;
  const b = right.downloadedAt ? Date.parse(right.downloadedAt) : Number.NaN;
  const aValid = Number.isFinite(a);
  const bValid = Number.isFinite(b);
  if (aValid && bValid && a !== b) return b - a;
  if (aValid !== bValid) return aValid ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

async function writeAtomic(file, contents) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${hex(6)}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function createPodcastDownloads({ dataDir, episodeAudio, library, pairedAudio } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new TypeError('dataDir must be a non-empty string.');
  }
  if (!episodeAudio || typeof episodeAudio !== 'object') {
    throw new TypeError('episodeAudio must be an object.');
  }
  for (const method of ['capture', 'bind', 'retain', 'forTranscript', 'removeEpisodeAudio']) {
    if (typeof episodeAudio[method] !== 'function') {
      throw new TypeError(`episodeAudio.${method} must be a function.`);
    }
  }
  if (!library || typeof library !== 'object') {
    throw new TypeError('library must be an object.');
  }
  if (typeof library.listCurrentTranscripts !== 'function') {
    throw new TypeError('library.listCurrentTranscripts must be a function.');
  }

  const catalogDir = join(dataDir, CATALOG_DIR);
  const runExclusive = createMutex();
  const inflight = new Map();
  // Removal and download both register here so a duplicate remove waits and a
  // new download for the same id waits until the deletion has finished.
  const removals = new Map();

  const catalogPath = id => join(catalogDir, `${sha256(id)}.json`);

  async function readCatalogFile(file, expectedDigest) {
    let raw;
    try {
      raw = await readFile(file, 'utf8');
    } catch {
      // A missing or unreadable catalog file is simply not a listing entry.
      return null;
    }
    if (byteLength(raw) > MAX_CATALOG_BYTES) return null;
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return null;
    }
    const record = canonicalCatalogRecord(data);
    if (!record || sha256(record.id) !== expectedDigest) return null;
    return record;
  }

  function readCatalogRecord(id) {
    return readCatalogFile(catalogPath(id), sha256(id));
  }

  async function readAllCatalog() {
    let children;
    try {
      children = await readdir(catalogDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const records = [];
    for (const child of children) {
      const match = CATALOG_FILE.exec(child.name);
      if (!child.isFile() || !match) continue;
      const record = await readCatalogFile(join(catalogDir, child.name), match[1]);
      if (record) records.push(record);
    }
    return records;
  }

  async function writeCatalogRecord(record) {
    const body = JSON.stringify({
      v: CATALOG_VERSION,
      id: record.id,
      feedUrl: record.feedUrl,
      episodeId: record.episodeId,
      title: record.title,
      source: record.source,
      description: record.description,
      cover: record.cover,
      audioUrl: record.audioUrl,
      link: record.link,
      durationSeconds: record.durationSeconds,
      publishedAt: record.publishedAt,
      transcripts: record.transcripts,
      downloadedAt: record.downloadedAt,
      size: record.size,
    });
    await runExclusive(() => writeAtomic(catalogPath(record.id), body));
  }

  async function localFileSize(localAudioUrl) {
    if (typeof episodeAudio.resolveRequest !== 'function') return null;
    try {
      const resolved = await episodeAudio.resolveRequest(localAudioUrl);
      if (!resolved || typeof resolved.filePath !== 'string') return null;
      const info = await stat(resolved.filePath);
      return info.isFile() ? info.size : null;
    } catch {
      return null;
    }
  }

  async function download(input, options = {}) {
    if (options !== undefined && options !== null
        && (typeof options !== 'object' || Array.isArray(options))) {
      throw new TypeError('download options must be an object.');
    }
    const plan = planEpisode(input);
    const signal = options?.signal;
    // A removal already registered for this episode runs first, so the caller
    // never races a download that would immediately be cancelled. Re-check
    // after each wait because a second removal can queue while the first runs.
    let removing = removals.get(plan.id);
    while (removing) {
      await removing;
      removing = removals.get(plan.id);
    }
    // Validation already happened, so a duplicate request never reaches the
    // network: the in-flight download or the persisted entry answers it.
    const running = inflight.get(plan.id);
    if (running) return running.task;
    // A deletion waits on this controller, so a download that is still writing
    // cannot persist a catalog after its episode was removed.
    const controller = new AbortController();
    const jobSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const task = runDownload(plan, jobSignal);
    const job = { task, controller };
    inflight.set(plan.id, job);
    const cleanup = () => {
      if (inflight.get(plan.id) === job) inflight.delete(plan.id);
    };
    task.then(cleanup, cleanup);
    return task;
  }

  async function runDownload(plan, signal) {
    const result = (record, localAudioUrl) => ({
      ...record,
      key: record.id,
      localAudioUrl,
      audioProfile: null,
    });
    signal?.throwIfAborted();

    // A completed entry (catalog + audio present) is returned as-is.
    const stored = await readCatalogRecord(plan.id);
    if (stored) {
      const localAudioUrl = await episodeAudio.forTranscript({ id: plan.id, text: '' });
      if (localAudioUrl && (await localFileSize(localAudioUrl)) !== null) {
        return result(stored, localAudioUrl);
      }
    }

    // A retained standalone copy whose catalog file was lost is reused instead
    // of downloading the same bytes again.
    const existingLocal = await episodeAudio.forTranscript({ id: plan.id, text: '' });
    if (existingLocal) {
      const size = await localFileSize(existingLocal);
      if (Number.isSafeInteger(size) && size > 0) {
        const record = {
          ...plan,
          downloadedAt: stored?.downloadedAt ?? new Date().toISOString(),
          size,
        };
        await writeCatalogRecord(record);
        return result(record, existingLocal);
      }
    }

    signal?.throwIfAborted();
    // The cache owns the network work and the 256 MiB cap.
    const snapshot = await episodeAudio.capture(plan.audioUrl, { signal });
    try {
      const info = await stat(snapshot.filePath);
      if (!info.isFile() || info.size <= 0) throw new Error('Downloaded audio is empty.');
      await episodeAudio.bind(snapshot.audioUrl, { id: plan.id, text: '' });
      await episodeAudio.retain(snapshot.audioUrl, { id: plan.id, text: '' });
      const record = {
        ...plan,
        downloadedAt: new Date().toISOString(),
        size: info.size,
      };
      await writeCatalogRecord(record);
      return result(record, snapshot.audioUrl);
    } catch (error) {
      await episodeAudio.discard(snapshot.audioUrl).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Deletes one downloaded episode. `id` may be any string that parses to the
   * episode; the catalog is addressed by the canonical id. `records` are the
   * trusted current and historical public transcript records for that episode,
   * used by the audio cache to find exact text keys, alias ids, revision pins
   * and synced copies. Unrelated records are ignored, and no renderer-supplied
   * path is ever accepted.
   */
  async function remove(id, records) {
    const parsed = parsePodcastKey(id);
    if (!parsed) throw new TypeError('id must be a podcast episode id.');
    if (records === undefined || records === null) records = [];
    if (!Array.isArray(records)) throw new TypeError('records must be an array.');
    const canonicalId = JSON.stringify(['rss', parsed.feedUrl, parsed.episodeId]);
    const trusted = [];
    for (const record of records) {
      if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
      const candidate = parsePodcastKey(record.id);
      if (!candidate) continue;
      if (candidate.feedUrl !== parsed.feedUrl || candidate.episodeId !== parsed.episodeId) continue;
      trusted.push(record);
    }
    // Same-id removals serialize; a download starting meanwhile awaits this
    // guard before it touches the catalog or the audio cache.
    const previous = removals.get(canonicalId) ?? Promise.resolve();
    const task = previous.then(
      () => runRemove(canonicalId, trusted),
      () => runRemove(canonicalId, trusted),
    );
    const guard = task.then(() => undefined, () => undefined);
    removals.set(canonicalId, guard);
    guard.then(() => {
      if (removals.get(canonicalId) === guard) removals.delete(canonicalId);
    });
    return task;
  }

  async function runRemove(id, records) {
    // Settle an active download first (aborting it), so its late retain or
    // catalog write cannot reappear after this removal.
    const active = inflight.get(id);
    if (active) {
      active.controller.abort();
      await active.task.catch(() => undefined);
    }
    let catalogRemoved = false;
    await runExclusive(async () => {
      const info = await stat(catalogPath(id)).catch(() => null);
      if (!info || !info.isFile()) return;
      await rm(catalogPath(id), { force: true });
      catalogRemoved = true;
    });
    const audioRemoved = await episodeAudio.removeEpisodeAudio(id, records);
    return catalogRemoved || audioRemoved === true;
  }

  async function list() {
    const entries = new Map();

    // Include local originals and verified synced audio for current captions.
    // These records have no portable RSS audio URL.
    const transcripts = await library.listCurrentTranscripts();
    for (const record of Array.isArray(transcripts) ? transcripts : []) {
      if (!record || typeof record !== 'object' || typeof record.id !== 'string') continue;
      const parsed = parsePodcastKey(record.id);
      if (!parsed) continue;
      let localAudioUrl;
      let audioProfile = null;
      try {
        const paired = await (pairedAudio ?? episodeAudio.forTranscript)({
          ...record,
          id: record.id,
          text: typeof record.text === 'string' ? record.text : '',
        });
        ({ localAudioUrl, audioProfile } = pairedLocalAudio(paired));
      } catch {
        localAudioUrl = null;
        audioProfile = null;
      }
      if (!localAudioUrl) continue;
      const base = legacyBase(record, parsed);
      base.size = await localFileSize(localAudioUrl);
      entries.set(record.id, { base, localAudioUrl, audioProfile });
    }

    // Persisted standalone downloads. An entry whose audio no longer resolves
    // is incomplete and stays out of the list.
    for (const catalog of await readAllCatalog()) {
      let localAudioUrl;
      try {
        localAudioUrl = await episodeAudio.forTranscript({ id: catalog.id, text: '' });
      } catch {
        localAudioUrl = null;
      }
      if (!localAudioUrl) continue;
      const existing = entries.get(catalog.id);
      if (existing) {
        entries.set(catalog.id, {
          base: mergeBase(existing.base, catalog),
          localAudioUrl: existing.localAudioUrl,
          audioProfile: existing.audioProfile,
        });
      } else {
        entries.set(catalog.id, { base: catalog, localAudioUrl, audioProfile: null });
      }
    }

    return [...entries.values()]
      .map(({ base, localAudioUrl, audioProfile }) =>
        outputRecord(base, localAudioUrl, audioProfile))
      .sort(compareDownloads);
  }

  return { list, download, remove };
}
