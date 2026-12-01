/**
 * Keeps the exact bytes a transcript was made from; podcast enclosures can
 * differ per download (ads, music, metadata) even with the same caption.
 * Nothing is retained before `retain`, and capture capabilities stay valid.
 * Store: store/<digest>/<version>/audio.<ext> + current.json commit marker.
 * Drafts: drafts/run-<hex>/<hex>.part.
 *
 * The digest is derived from the transcript id and its French text only, so a
 * manual edit that changes the Chinese translation keeps the same audio. When
 * the French text itself is edited, `inheritTranscript` carries the exact same
 * bytes over to the edited text's digest (hardlink when the filesystem allows,
 * copy otherwise) instead of downloading or retranscribing the episode.
 *
 * Capturing the same id and French text twice can yield different audio
 * (alternate ads), so `retain` also accepts the confirmed `revision` and pins
 * it to the exact immutable store version with a tiny `revisions/<revision>.json`
 * marker. The native `current.json` records the revision when it is known, so a
 * record with a different revision never borrows a known local capture; markers
 * from older installations (no revision) keep the historical text-key fallback.
 * `originalForTranscript` and `forTranscript` prefer a pin, then that fallback.
 *
 * Synced copies are a third, separate store: a small Ogg Opus file keyed by
 * the public record revision (`synced/<revision>/...`). The platform encoder
 * produces the bytes outside this module, because this file also runs on
 * Android and must stay pure Node. `syncTranscriptAudio` only verifies the
 * size and SHA-256 it is handed, then registers an immutable version behind a
 * private `/desktop-audio/` capability. The exact-bytes store is never touched
 * by a synced copy.
 *
 * `removeEpisodeAudio` deletes the three per-episode stores above: every text
 * key supplied by the caller's trusted records, the revision pins they carry,
 * the native versions those pins reference (which may live under an older
 * text edit's digest), and the pinned revisions' synced copies. Live
 * capabilities are invalidated. Subtitle documents, listening history,
 * revision links and WebDAV metadata live outside these roots and are kept.
 */

import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, link, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';

const PREFIX = '/desktop-audio/';
const CAPABILITY = /^\/desktop-audio\/([0-9a-f]{32})$/;
const RUN = /^run-[0-9a-f]{24}$/;
const VERSION = /^[0-9a-f]{24}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const REVISION = HEX64;
// Profiles are opaque labels produced by the platform encoder; the cache only
// persists and echoes them, so the shape is validated, not the codec policy.
const PROFILE = /^[a-z0-9]+(?:-[a-z0-9]+){1,4}$/;
const SYNCED_FILE = 'audio.ogg';
const MAX_ID_BYTES = 4096, MAX_TEXT_BYTES = 16 * 1024 * 1024;
const EXT_TYPES = {
  mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
  flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/opus', webm: 'audio/webm',
  bin: 'application/octet-stream',
};
const TYPE_EXT = { 'audio/mp3': '.mp3', 'audio/x-m4a': '.m4a', 'audio/x-wav': '.wav' };
for (const [ext, type] of Object.entries(EXT_TYPES)) {
  if (ext !== 'bin' && !TYPE_EXT[type]) TYPE_EXT[type] = `.${ext}`;
}
const STORED = new RegExp(`^audio\\.(${Object.keys(EXT_TYPES).join('|')})$`);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const hex = bytes => randomBytes(bytes).toString('hex');

function createMutex() {
  let tail = Promise.resolve();
  return task => {
    const run = tail.then(task, task);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
}
function tokenOf(value) {
  const match = typeof value === 'string' ? CAPABILITY.exec(value) : null;
  return match ? match[1] : null;
}
function requireToken(value) {
  const token = tokenOf(value);
  if (!token) throw new Error('Unknown audio capability.');
  return token;
}

function transcriptKey(id, text) {
  if (typeof id !== 'string' || !id.trim() || /[\u0000-\u001f\u007f]/.test(id)
      || Buffer.byteLength(id) > MAX_ID_BYTES) throw new Error('Invalid transcript id.');
  if (typeof text !== 'string' || text.includes('\u0000')
      || Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new Error('Invalid transcript text.');
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  return sha256(`ecoute-episode-audio-v1\n${Buffer.byteLength(id)}\n${id}\n${normalized}`);
}
function safeType(value) {
  if (typeof value !== 'string') return null;
  const base = value.split(';')[0].trim().toLowerCase();
  if (!base || base.length > 120 || /html|xml|mpegurl|playlist|scpls/.test(base)) return null;
  if (base === 'application/octet-stream') return base;
  if (base === 'application/ogg') return 'audio/ogg';
  return /^audio\/[a-z0-9][a-z0-9.+-]*$/.test(base) ? base : null;
}

// A revision is the opaque digest of one confirmed record, or a public record
// that carries it. Anything else is a caller error, never a missing entry.
function revisionOf(value) {
  const raw = typeof value === 'string'
    ? value
    : value && typeof value === 'object' && !Array.isArray(value) ? value.revision : null;
  if (typeof raw !== 'string' || !REVISION.test(raw)) {
    throw new Error('Invalid transcript revision.');
  }
  return raw;
}
// A record may predate revision pinning, and a malformed revision must never
// break playback: only a real 64-hex digest pins a version, anything else falls
// back to the legacy text-key store.
function optionalRevisionOf(value) {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? value.revision : undefined;
  return typeof raw === 'string' && REVISION.test(raw) ? raw : null;
}
// A stored entry either predates revision pinning (unknown) or belongs to one
// confirmed revision. A known different revision must never borrow it.
function matchesRevision(value, revision) {
  return !revision || !value || !value.revision || value.revision === revision;
}
function recordIdOf(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && typeof value.id === 'string' && value.id ? value.id : null;
}


// Hashing and container checks stream the staging file, so memory stays bounded
// no matter how large the exact original was.
async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function looksLikeOgg(file) {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buffer, 0, 4, 0);
    return bytesRead === 4 && buffer.toString('latin1') === 'OggS';
  } finally { await handle.close(); }
}

function pickType(declared, url) {
  if (TYPE_EXT[declared]) return { contentType: declared, extension: TYPE_EXT[declared] };
  const match = /\.([a-z0-9]{2,5})$/i.exec(url.pathname);
  const extension = match && EXT_TYPES[match[1].toLowerCase()] ? `.${match[1].toLowerCase()}` : null;
  const byExtension = extension ? EXT_TYPES[extension.slice(1)] : null;
  if (declared && declared !== 'application/octet-stream') {
    return { contentType: byExtension ?? declared, extension: extension ?? '.bin' };
  }
  return extension ? { contentType: byExtension, extension }
    : { contentType: 'application/octet-stream', extension: '.bin' };
}
async function fileInfo(file) {
  try { const info = await stat(file); return info.isFile() ? info : null; } catch { return null; }
}
async function looksLikeMarkup(file) {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(512);
    const { bytesRead } = await handle.read(buffer, 0, 512, 0);
    return /^<(!doctype\s+html|html[\s>]|head[\s>]|body[\s>]|\?xml[\s?])/i
      .test(buffer.subarray(0, bytesRead).toString('latin1').trimStart());
  } finally { await handle.close(); }
}
async function writeExclusive(file, contents) {
  const handle = await open(file, 'wx', 0o600);
  try { await handle.writeFile(contents, 'utf8'); await handle.sync(); } finally { await handle.close(); }
}
async function writeAtomic(file, contents) {
  const temporary = `${file}.${hex(6)}.tmp`;
  try { await writeExclusive(temporary, contents); await rename(temporary, file); }
  catch (error) { await rm(temporary, { force: true }).catch(() => undefined); throw error; }
}
// Removal only reports success for paths that existed, so a repeated request
// stays a cheap no-op instead of claiming storage was freed twice.
async function removePath(filePath, options = {}) {
  const info = await stat(filePath).catch(() => null);
  if (!info) return false;
  await rm(filePath, { force: true, ...options });
  return true;
}
async function removeEmptyDirectory(directory) {
  const children = await readdir(directory).catch(() => null);
  if (children && children.length === 0) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}
// A second store version normally costs no extra space: hardlink the exact same
// bytes. Filesystems without hardlinks (exFAT, some network shares) and
// cross-device layouts fall back to a plain copy.
async function linkOrCopy(source, destination) {
  try {
    await link(source, destination);
    return;
  } catch (error) {
    const code = error?.code;
    if (!['EPERM', 'EXDEV', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EACCES', 'EMLINK', 'EINVAL', 'UNKNOWN']
      .includes(code)) throw error;
  }
  await copyFile(source, destination);
}

async function loadStored(storeRoot, key) {
  let marker;
  try { marker = JSON.parse(await readFile(join(storeRoot, key, 'current.json'), 'utf8')); }
  catch { return null; }
  if (!marker || marker.digest !== key || !VERSION.test(marker.version ?? '')
      || typeof marker.file !== 'string' || !STORED.test(marker.file)) return null;
  const contentType = safeType(marker.contentType);
  if (!contentType) return null;
  const filePath = join(storeRoot, key, marker.version, marker.file), info = await fileInfo(filePath);
  if (!info || info.size <= 0 || (Number.isInteger(marker.size) && marker.size !== info.size)) return null;
  // Old installations have no revision here; that marker stays a generic
  // text-key fallback. A known revision only answers its own lookups.
  const revision = typeof marker.revision === 'string' && HEX64.test(marker.revision)
    ? marker.revision : null;
  return { filePath, contentType, size: info.size, extension: extname(filePath),
    version: marker.version, file: marker.file, revision };
}

// A revision marker pins one confirmed revision to an immutable native store
// version. It is tiny and never copies audio: same text captured twice (for
// example with different ads) can therefore resolve to the exact stream the
// record was confirmed with, while the text-key store stays the legacy source.
async function loadRevisionMarker(storeRoot, revisionsRoot, revision) {
  let marker;
  try { marker = JSON.parse(await readFile(join(revisionsRoot, `${revision}.json`), 'utf8')); }
  catch { return null; }
  if (!marker || marker.v !== 1 || marker.revision !== revision
      || typeof marker.digest !== 'string' || !HEX64.test(marker.digest)
      || !VERSION.test(marker.version ?? '')
      || typeof marker.file !== 'string' || !STORED.test(marker.file)) return null;
  const contentType = safeType(marker.contentType);
  if (!contentType) return null;
  const filePath = join(storeRoot, marker.digest, marker.version, marker.file);
  const info = await fileInfo(filePath);
  if (!info || info.size <= 0 || (Number.isInteger(marker.size) && marker.size !== info.size)) return null;
  return {
    filePath,
    contentType,
    size: info.size,
    extension: extname(filePath),
    digest: marker.digest,
    version: marker.version,
    file: marker.file,
  };
}
// Pinning only records a reference to an existing immutable version. A source
// without complete store coordinates (for example a still-open draft) is
// skipped, so a save is never blocked by side information that cannot be
// represented safely.
async function pinRevision(revisionsRoot, revision, source) {
  if (!source || typeof source.digest !== 'string' || !HEX64.test(source.digest)
      || !VERSION.test(source.version ?? '')
      || typeof source.file !== 'string' || !STORED.test(source.file)
      || !safeType(source.contentType)
      || !Number.isSafeInteger(source.size) || source.size <= 0) return false;
  await mkdir(revisionsRoot, { recursive: true });
  await writeAtomic(join(revisionsRoot, `${revision}.json`), JSON.stringify({
    v: 1,
    revision,
    digest: source.digest,
    version: source.version,
    file: source.file,
    contentType: source.contentType,
    size: source.size,
  }));
  return true;
}

// A synced copy is always Ogg Opus and its marker only becomes visible after
// the immutable version file is complete, so a torn write is never replayable.
async function loadSynced(syncedRoot, revision) {
  let marker;
  try { marker = JSON.parse(await readFile(join(syncedRoot, revision, 'current.json'), 'utf8')); }
  catch { return null; }
  if (!marker || marker.revision !== revision || marker.v !== 1
      || !VERSION.test(marker.version ?? '') || marker.file !== SYNCED_FILE
      || typeof marker.sha256 !== 'string' || !HEX64.test(marker.sha256)
      || !Number.isSafeInteger(marker.size) || marker.size <= 0
      || typeof marker.profile !== 'string' || !PROFILE.test(marker.profile)) return null;
  const filePath = join(syncedRoot, revision, marker.version, SYNCED_FILE);
  const info = await fileInfo(filePath);
  if (!info || info.size !== marker.size) return null;
  return {
    filePath,
    contentType: 'audio/ogg',
    extension: '.ogg',
    size: marker.size,
    sha256: marker.sha256,
    profile: marker.profile,
  };
}

export function createEpisodeAudioCache({ dataDir, downloadAudio } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new TypeError('dataDir must be a non-empty string.');
  }
  if (typeof downloadAudio !== 'function') throw new TypeError('downloadAudio must be a function.');
  const draftsRoot = join(dataDir, 'episode-audio', 'drafts');
  const storeRoot = join(dataDir, 'episode-audio', 'store');
  const revisionsRoot = join(dataDir, 'episode-audio', 'revisions');
  const syncedRoot = join(dataDir, 'episode-audio', 'synced');
  const runName = `run-${hex(12)}`;
  const runExclusive = createMutex();
  const entries = new Map(), retainedByKey = new Map();
  const syncedByRevision = new Map(), syncedJobs = new Map();
  let closed = false, runDirectory = null;
  async function prepareRun() {
    if (!runDirectory) runDirectory = (async () => {
      await mkdir(draftsRoot, { recursive: true });
      for (const child of await readdir(draftsRoot, { withFileTypes: true }).catch(() => [])) {
        if (child.name !== runName && child.isDirectory() && RUN.test(child.name)) {
          await rm(join(draftsRoot, child.name), { recursive: true, force: true }).catch(() => undefined);
        }
      }
      const directory = join(draftsRoot, runName);
      await mkdir(directory, { recursive: true });
      return directory;
    })().catch(error => { runDirectory = null; throw error; });
    return runDirectory;
  }
  function newToken() { let token; do token = hex(16); while (entries.has(token)); return token; }
  // A removed episode must stop answering capabilities immediately, including
  // entries created from revision pins whose own text key is not in `keys`.
  function invalidateEntries(keys, revisions, removedFiles) {
    for (const key of keys) {
      const token = retainedByKey.get(key);
      if (token === undefined) continue;
      entries.delete(token);
      retainedByKey.delete(key);
    }
    for (const revision of revisions) {
      const token = syncedByRevision.get(revision);
      if (token === undefined) continue;
      const entry = entries.get(token);
      entries.delete(token);
      if (entry && typeof entry.key === 'string' && retainedByKey.get(entry.key) === token) {
        retainedByKey.delete(entry.key);
      }
      syncedByRevision.delete(revision);
    }
    for (const [token, entry] of entries) {
      const key = typeof entry.key === 'string' ? entry.key : null;
      const revision = typeof entry.revision === 'string' ? entry.revision : null;
      // A pin can point at a text key outside the supplied records (an older
      // edit); its capability is identified by the version file we just removed.
      const file = typeof entry.filePath === 'string' && removedFiles.has(entry.filePath);
      if (!(key && keys.has(key)) && !(revision && revisions.has(revision)) && !file) continue;
      entries.delete(token);
      if (key && retainedByKey.get(key) === token) retainedByKey.delete(key);
      if (revision && syncedByRevision.get(revision) === token) syncedByRevision.delete(revision);
    }
  }
  // One revision encodes and registers at a time; a second caller waits for the
  // first and then finds the result, so the caller's encoder runs once. The
  // queue is per revision, so a slow encode never blocks playback lookups for
  // another episode the way the global store mutex would.
  function runForRevision(revision, task) {
    const previous = syncedJobs.get(revision) ?? Promise.resolve();
    const run = previous.then(task, task);
    const guard = run.then(() => undefined, () => undefined);
    syncedJobs.set(revision, guard);
    guard.then(() => {
      if (syncedJobs.get(revision) === guard) syncedJobs.delete(revision);
    });
    return run;
  }
  function publicSynced(entry) {
    return { audioUrl: entry.audioUrl, sha256: entry.sha256, size: entry.size, profile: entry.profile };
  }
  function registerSynced(revision, stored) {
    const token = newToken();
    entries.set(token, { audioUrl: `${PREFIX}${token}`, ...stored,
      key: null, retained: true, revision });
    syncedByRevision.set(revision, token);
    return token;
  }
  // The live capability and its immutable store entry are interchangeable
  // sources, so a restart replays the same bytes without another encode.
  async function currentSynced(revision) {
    const known = syncedByRevision.get(revision);
    if (known) {
      const entry = entries.get(known);
      if (entry && await fileInfo(entry.filePath)) return entry;
      if (entry) entries.delete(known);
      syncedByRevision.delete(revision);
    }
    const stored = await loadSynced(syncedRoot, revision);
    if (!stored) return null;
    return entries.get(registerSynced(revision, stored));
  }
  async function persistSynced(revision, source, meta) {
    const revisionRoot = join(syncedRoot, revision), version = hex(12);
    const versionRoot = join(revisionRoot, version);
    const finalPath = join(versionRoot, SYNCED_FILE);
    const temporary = join(versionRoot, `.audio.${hex(6)}.tmp`);
    try {
      await mkdir(versionRoot, { recursive: true });
      // Usually a same-volume hardlink of the staging file: the bytes are
      // already verified, so no second copy is needed. exFAT falls back to copy.
      await linkOrCopy(source, temporary);
      await rename(temporary, finalPath);
      const copied = await open(finalPath, 'r+');
      try { await copied.sync(); } finally { await copied.close(); }
      await writeAtomic(join(revisionRoot, 'current.json'), JSON.stringify({ v: 1, revision,
        version, file: SYNCED_FILE, sha256: meta.sha256, size: meta.size, profile: meta.profile }));
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      await rm(versionRoot, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    return { filePath: finalPath, contentType: 'audio/ogg', extension: '.ogg',
      size: meta.size, sha256: meta.sha256, profile: meta.profile };
  }
  async function capture(audioUrl, { signal, onProgress } = {}) {
    if (closed) throw new Error('The audio cache is closed.');
    if (typeof audioUrl !== 'string' || audioUrl.length > 8192) throw new Error('Audio URL is not valid.');
    let url;
    try { url = new URL(audioUrl); } catch { throw new Error('Audio URL is not valid.'); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Audio URL must use http or https.');
    signal?.throwIfAborted();
    const directory = await prepareRun();
    if (closed) throw new Error('The audio cache is closed.');
    const base = hex(16), part = join(directory, `${base}.part`);
    let finalPath = null;
    try {
      const result = await downloadAudio(url.href, part, { signal, onProgress });
      signal?.throwIfAborted();
      if (closed) throw new Error('The audio cache is closed.');
      const info = await fileInfo(part);
      if (!info || info.size <= 0) throw new Error('Downloaded audio is empty.');
      const raw = typeof result?.contentType === 'string' ? result.contentType : '';
      const name = raw.split(';')[0].trim().toLowerCase(), declared = name ? safeType(name) : '';
      if (name && !declared) throw new Error('Downloaded audio has an unsupported content type.');
      if (await looksLikeMarkup(part)) throw new Error('Downloaded audio is an HTML page.');
      const chosen = pickType(declared || '', url);
      finalPath = join(directory, `${base}${chosen.extension}`);
      await rename(part, finalPath);
      if (closed) throw new Error('The audio cache is closed.');
      const token = newToken();
      entries.set(token, { audioUrl: `${PREFIX}${token}`, filePath: finalPath, contentType: chosen.contentType,
        extension: chosen.extension, size: info.size, key: null, retained: false });
      return { filePath: finalPath, audioUrl: `${PREFIX}${token}` };
    } catch (error) {
      await rm(part, { force: true }).catch(() => undefined);
      if (finalPath) await rm(finalPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }
  async function bind(audioUrl, { id, text } = {}) {
    if (closed) throw new Error('The audio cache is closed.');
    const entry = entries.get(requireToken(audioUrl));
    if (!entry) throw new Error('Unknown audio capability.');
    entry.key = transcriptKey(id, text); return true;
  }
  async function retain(audioUrl, record = {}) {
    const { id, text } = record;
    const revision = optionalRevisionOf(record);
    return runExclusive(async () => {
      if (closed) throw new Error('The audio cache is closed.');
      const token = requireToken(audioUrl), entry = entries.get(token);
      if (!entry) throw new Error('Unknown audio capability.');
      const key = transcriptKey(id, text);
      if (!entry.key) throw new Error('Audio is not bound to a transcript.');
      if (entry.key !== key) throw new Error('Audio does not match this transcript.');
      if (entry.retained) {
        // Already exact: only the optional revision marker is missing.
        if (revision && entry.version && entry.file) {
          await pinRevision(revisionsRoot, revision, { digest: key, version: entry.version,
            file: entry.file, contentType: entry.contentType, size: entry.size });
        }
        return true;
      }
      const draft = await fileInfo(entry.filePath);
      if (!draft) throw new Error('Captured audio is no longer available.');
      const keyRoot = join(storeRoot, key), version = hex(12);
      const versionRoot = join(keyRoot, version), fileName = `audio${entry.extension}`;
      const finalPath = join(versionRoot, fileName), temporary = join(versionRoot, `.audio.${hex(6)}.tmp`);
      try {
        await mkdir(versionRoot, { recursive: true });
        await copyFile(entry.filePath, temporary);
        await rename(temporary, finalPath);
        const copied = await open(finalPath, 'r+'); try { await copied.sync(); } finally { await copied.close(); }
        await writeAtomic(join(keyRoot, 'current.json'), JSON.stringify({ v: 1, digest: key, version,
          file: fileName, contentType: entry.contentType, size: draft.size,
          ...(revision ? { revision } : {}) }));
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        await rm(versionRoot, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      // Only this capability moves; earlier tokens keep their stream, and the
      // draft stays until close so an already-resolved Range target survives.
      Object.assign(entry, { filePath: finalPath, size: draft.size, retained: true,
        key, version, file: fileName, revision: revision ?? null });
      retainedByKey.set(key, token);
      // Pin the exact version to the confirmed revision, so a later capture of
      // the same id and text can never silently stand in for this stream.
      if (revision) {
        await pinRevision(revisionsRoot, revision, { digest: key, version, file: fileName,
          contentType: entry.contentType, size: draft.size });
      }
      return true;
    });
  }
  /**
   * Called from the transcript update path before a manual edit is committed.
   * The audio of an edited transcript is the same recording, so the edited
   * French text inherits the exact bytes instead of a new download. A supplied
   * revision is pinned to the inherited version with a small marker, preferring
   * the previous revision's own pin. Audio is never carried between different
   * transcript ids, and a capability already handed out keeps its bytes.
   */
  async function inheritTranscript(previous, next) {
    if (!previous || typeof previous !== 'object' || Array.isArray(previous)) {
      throw new TypeError('previous transcript is required.');
    }
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      throw new TypeError('next transcript is required.');
    }
    const previousRevision = optionalRevisionOf(previous);
    const nextRevision = optionalRevisionOf(next);
    if (previous.id !== next.id) throw new Error('Refusing to inherit audio across transcripts.');
    const previousKey = transcriptKey(previous.id, previous.text);
    const nextKey = transcriptKey(next.id, next.text);
    // A translation-only edit keeps the French-based key, so the store entry,
    // the retained mapping and every live capability already apply. Only the
    // new revision needs a marker pointing at that same immutable version.
    if (previousKey === nextKey) {
      if (!nextRevision || nextRevision === previousRevision) return true;
      if (closed) return true;
      return runExclusive(async () => {
        if (closed) return true;
        const stored = await loadStored(storeRoot, nextKey);
        const pinned = previousRevision
          ? await loadRevisionMarker(storeRoot, revisionsRoot, previousRevision) : null;
        const source = pinned
          ?? (stored && matchesRevision(stored, previousRevision)
            ? { ...stored, digest: nextKey } : null);
        if (source) await pinRevision(revisionsRoot, nextRevision, source);
        return true;
      });
    }
    if (closed) return false;
    return runExclusive(async () => {
      if (closed) return false;
      const sourceToken = retainedByKey.get(previousKey) ?? null;
      const sourceEntry = sourceToken ? entries.get(sourceToken) ?? null : null;
      // Prefer the previous revision's exact pin, then the legacy text entry.
      // The pin and the store point at the same immutable file when both exist.
      // A current marker known to belong to another revision is a different
      // recording and must not be inherited; an old marker without one may be.
      let source = previousRevision
        ? await loadRevisionMarker(storeRoot, revisionsRoot, previousRevision) : null;
      if (!source) {
        const stored = await loadStored(storeRoot, previousKey);
        if (stored && matchesRevision(stored, previousRevision)) source = stored;
      }
      if (!source) {
        // A confirmed record usually has a retained entry; a still-open draft
        // is acceptable too because this runs as part of the save itself.
        if (!sourceEntry || sourceEntry.key !== previousKey
            || !matchesRevision(sourceEntry, previousRevision)) {
          // Nothing is known about the previous revision, so whatever exact
          // entry the edited text already has stays authoritative.
          return (await loadStored(storeRoot, nextKey)) !== null;
        }
        const info = await fileInfo(sourceEntry.filePath);
        if (!info || info.size <= 0) return false;
        source = {
          filePath: sourceEntry.filePath,
          contentType: sourceEntry.contentType,
          size: info.size,
          extension: sourceEntry.extension,
        };
      }
      const keyRoot = join(storeRoot, nextKey), version = hex(12);
      const versionRoot = join(keyRoot, version), fileName = `audio${source.extension}`;
      const finalPath = join(versionRoot, fileName), temporary = join(versionRoot, `.audio.${hex(6)}.tmp`);
      // The edited text may already hold an entry from an older capture of the
      // same episode (other ads). Rebind the key to the previous revision's
      // exact stream; the older version stays on disk, so a capability already
      // handed out keeps serving the bytes it was issued for.
      const staleToken = retainedByKey.get(nextKey) ?? null;
      if (staleToken) retainedByKey.delete(nextKey);
      try {
        await mkdir(versionRoot, { recursive: true });
        await linkOrCopy(source.filePath, temporary);
        await rename(temporary, finalPath);
        const copied = await open(finalPath, 'r+');
        try { await copied.sync(); } finally { await copied.close(); }
        await writeAtomic(join(keyRoot, 'current.json'), JSON.stringify({ v: 1, digest: nextKey,
          version, file: fileName, contentType: source.contentType, size: source.size,
          ...(nextRevision ? { revision: nextRevision } : {}) }));
        // A hardlink already shares the bytes, so pinning the new revision
        // costs one small file and never a second copy of the recording.
        if (nextRevision) {
          await pinRevision(revisionsRoot, nextRevision, { digest: nextKey, version,
            file: fileName, contentType: source.contentType, size: source.size });
        }
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        await rm(versionRoot, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      // Keep the capability the editor may already be playing from, so the same
      // URL now belongs to the edited revision.
      if (sourceEntry && sourceToken) {
        if (retainedByKey.get(previousKey) === sourceToken) retainedByKey.delete(previousKey);
        Object.assign(sourceEntry, { filePath: finalPath, size: source.size, key: nextKey,
          retained: true, version, file: fileName, revision: nextRevision ?? null });
        retainedByKey.set(nextKey, sourceToken);
      }
      return true;
    });
  }
  async function forTranscript(record = {}) {
    if (closed) return null;
    const { id, text } = record;
    const revision = optionalRevisionOf(record);
    const key = transcriptKey(id, text);
    return runExclusive(async () => {
      if (closed) return null;
      // A pinned revision beats the text-key fallback, because the same id and
      // French text can have been captured from different downloads (other
      // ads). The marker points into the immutable store, so no bytes move.
      if (revision) {
        const pinned = await loadRevisionMarker(storeRoot, revisionsRoot, revision);
        if (pinned) {
          const known = retainedByKey.get(key), existing = known ? entries.get(known) : null;
          if (existing && existing.retained && existing.filePath === pinned.filePath) {
            return existing.audioUrl;
          }
          if (known) retainedByKey.delete(key);
          const token = newToken();
          entries.set(token, { audioUrl: `${PREFIX}${token}`, ...pinned,
            key, retained: true, revision });
          retainedByKey.set(key, token);
          return `${PREFIX}${token}`;
        }
      }
      const known = retainedByKey.get(key), existing = known ? entries.get(known) : null;
      if (existing) {
        if (await fileInfo(existing.filePath)) {
          // The live entry serves the revision it was retained for; only an
          // entry without one (old installation) stays a generic fallback.
          if (matchesRevision(existing, revision)) return existing.audioUrl;
        } else {
          retainedByKey.delete(key);
          entries.delete(known);
        }
      }
      const stored = await loadStored(storeRoot, key);
      if (!stored || !matchesRevision(stored, revision)) return null;
      const token = newToken();
      entries.set(token, { audioUrl: `${PREFIX}${token}`, ...stored, key, retained: true });
      retainedByKey.set(key, token);
      return `${PREFIX}${token}`;
    });
  }
  /**
   * The exact bytes a confirmed transcript was made from, read straight from
   * the native store. A supplied revision resolves its pinned version first;
   * records without one keep the text-key fallback. Read-only: no capability
   * is issued and a remote URL is never returned. `null` means this device
   * holds no exact original, so the caller must not encode a synced copy.
   */
  async function originalForTranscript(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new TypeError('transcript record is required.');
    }
    const revision = optionalRevisionOf(record);
    const key = transcriptKey(record.id, record.text);
    if (closed) return null;
    if (revision) {
      const pinned = await loadRevisionMarker(storeRoot, revisionsRoot, revision);
      if (pinned) {
        return { filePath: pinned.filePath, size: pinned.size,
          contentType: pinned.contentType, extension: pinned.extension };
      }
    }
    const token = retainedByKey.get(key), entry = token ? entries.get(token) : null;
    if (entry && entry.retained && matchesRevision(entry, revision)) {
      const info = await fileInfo(entry.filePath);
      if (info && info.size > 0) {
        return { filePath: entry.filePath, size: info.size,
          contentType: entry.contentType, extension: entry.extension };
      }
    }
    const stored = await loadStored(storeRoot, key);
    if (!stored || !matchesRevision(stored, revision)) return null;
    return { filePath: stored.filePath, size: stored.size,
      contentType: stored.contentType, extension: stored.extension };
  }
  /**
   * The persisted synced copy for one confirmed record revision. A fresh
   * capability is issued on each call after a restart; the descriptor is
   * public data and the capability only ever resolves through `resolveRequest`.
   */
  async function syncedForTranscript(revision) {
    const key = revisionOf(revision);
    if (closed) return null;
    return runForRevision(key, async () => {
      if (closed) return null;
      const entry = await currentSynced(key);
      return entry ? publicSynced(entry) : null;
    });
  }
  /**
   * Registers the platform encoder's output for one revision after verifying
   * what the caller reported: size, SHA-256 and the Ogg container. The encoder
   * runs outside this module (it must stay pure Node for Android), so nothing
   * is stored on a mismatch. Every revision is serialized and deduplicated: an
   * already-stored revision is returned without calling `prepare` again.
   *
   * `prepare(stagingPath)` writes its result to that path and resolves to
   * `{ sha256, size, profile }`, or to `null` when the caller has no audio.
   */
  async function syncTranscriptAudio(revision, prepare) {
    const key = revisionOf(revision);
    if (typeof prepare !== 'function') throw new TypeError('prepare must be a function.');
    if (closed) throw new Error('The audio cache is closed.');
    return runForRevision(key, async () => {
      if (closed) throw new Error('The audio cache is closed.');
      const existing = await currentSynced(key);
      if (existing) return publicSynced(existing);
      const directory = await prepareRun();
      if (closed) throw new Error('The audio cache is closed.');
      // The caller's path ends in `.tmp`; the encoder forces the Ogg container,
      // so the extension never decides the output format.
      const staging = join(directory, `sync-${hex(12)}.tmp`);
      try {
        const result = await prepare(staging);
        if (closed) throw new Error('The audio cache is closed.');
        if (result === null || result === undefined) return null;
        if (typeof result !== 'object' || Array.isArray(result)) {
          throw new Error('Encoded audio result is invalid.');
        }
        if (typeof result.profile !== 'string' || !PROFILE.test(result.profile)) {
          throw new Error('Encoded audio profile is invalid.');
        }
        if (typeof result.sha256 !== 'string' || !REVISION.test(result.sha256)) {
          throw new Error('Encoded audio hash is invalid.');
        }
        if (!Number.isSafeInteger(result.size) || result.size <= 0) {
          throw new Error('Encoded audio size is invalid.');
        }
        const info = await fileInfo(staging);
        if (!info) throw new Error('Encoded audio is missing.');
        if (info.size !== result.size) throw new Error('Encoded audio size does not match.');
        if (!await looksLikeOgg(staging)) throw new Error('Encoded audio is not an Ogg file.');
        if (await hashFile(staging) !== result.sha256) {
          throw new Error('Encoded audio hash does not match.');
        }
        const stored = await persistSynced(key, staging,
          { sha256: result.sha256, size: info.size, profile: result.profile });
        return publicSynced(entries.get(registerSynced(key, stored)));
      } finally {
        await rm(staging, { force: true }).catch(() => undefined);
      }
    });
  }
  /**
   * Removes every cached copy belonging to one podcast episode. `id` is the
   * canonical episode id and `records` are the trusted public transcript
   * records for it (current and historical): each contributes its exact text
   * key, so alias ids that resolve to the same episode are covered too.
   *
   * Every supplied revision's pin is deleted, and the native version it points
   * at is removed as well. A pin may reference the digest of an older French
   * text (a translation-only edit copies the previous pin), so a pinned digest
   * outside the supplied text keys is followed but only its exact version is
   * deleted; the digest's current marker and any other versions stay. Synced
   * Opus copies for those revisions are removed through the same per-revision
   * queue that encodes them, so an encode already running cannot recreate a
   * removed copy. Only paths inside this cache's store, revisions and synced
   * roots are touched.
   */
  async function removeEpisodeAudio(id, records = []) {
    if (!Array.isArray(records)) throw new TypeError('records must be an array.');
    const keys = new Set([transcriptKey(id, '')]);
    const revisions = new Set();
    for (const record of records) {
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        throw new TypeError('each record must be an object.');
      }
      if (typeof record.id !== 'string' || !record.id) {
        throw new TypeError('each record must have an id.');
      }
      keys.add(transcriptKey(record.id, ''));
      if (typeof record.text === 'string') keys.add(transcriptKey(record.id, record.text));
      const revision = optionalRevisionOf(record);
      if (revision) revisions.add(revision);
    }
    if (closed) return false;

    let removed = false;
    const removedFiles = new Set();
    try {
      // Native store and pins are serialized with retain/inherit. Synced
      // copies are removed after this lock is released through the
      // per-revision queue.
      await runExclusive(async () => {
        if (closed) return;
        // A current marker can still name the revision it was retained for
        // even after a translation-only edit pinned a newer revision to these
        // bytes.
        for (const key of keys) {
          const stored = await loadStored(storeRoot, key);
          if (stored?.revision) revisions.add(stored.revision);
        }
        const pinned = [];
        for (const revision of revisions) {
          const marker = await loadRevisionMarker(storeRoot, revisionsRoot, revision);
          if (marker) pinned.push(marker);
        }
        for (const revision of revisions) {
          removed = await removePath(join(revisionsRoot, `${revision}.json`)) || removed;
        }
        for (const key of keys) {
          removed = await removePath(join(storeRoot, key), { recursive: true }) || removed;
        }
        for (const marker of pinned) {
          if (keys.has(marker.digest)) continue;
          removed = await removePath(join(storeRoot, marker.digest, marker.version), {
            recursive: true,
          }) || removed;
          removedFiles.add(marker.filePath);
          await removeEmptyDirectory(join(storeRoot, marker.digest));
        }
      });
      for (const revision of [...revisions]) {
        removed = await runForRevision(revision,
          () => removePath(join(syncedRoot, revision), { recursive: true })) || removed;
      }
    } finally {
      // Even a partial deletion must not leave a capability that can still
      // reach a file this request meant to remove.
      invalidateEntries(keys, revisions, removedFiles);
    }
    return removed;
  }
  async function discard(audioUrl) {
    if (closed) return false;
    const token = tokenOf(audioUrl), entry = token ? entries.get(token) : null;
    if (!entry || entry.retained) return false;
    entries.delete(token);
    if (entry.key && retainedByKey.get(entry.key) === token) retainedByKey.delete(entry.key);
    await rm(entry.filePath, { force: true }).catch(() => undefined);
    return true;
  }
  async function resolveRequest(pathname) {
    if (closed) return null;
    const token = tokenOf(pathname), entry = token ? entries.get(token) : null;
    if (!entry) return null;
    if (!await fileInfo(entry.filePath)) {
      if (!entry.retained) entries.delete(token);
      return null;
    }
    return { filePath: entry.filePath, contentType: entry.contentType };
  }
  async function close() {
    if (closed) return;
    await runExclusive(async () => {
      if (closed) return;
      closed = true;
      entries.clear();
      retainedByKey.clear();
      syncedByRevision.clear();
      syncedJobs.clear();
      const directory = runDirectory ? await runDirectory.catch(() => null) : null;
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    });
  }
  return {
    capture, bind, retain, inheritTranscript, forTranscript, originalForTranscript,
    syncedForTranscript, syncTranscriptAudio, removeEpisodeAudio, discard, resolveRequest, close,
  };
}
