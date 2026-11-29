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
 */

import { createHash, randomBytes } from 'node:crypto';
import { copyFile, link, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';

const PREFIX = '/desktop-audio/';
const CAPABILITY = /^\/desktop-audio\/([0-9a-f]{32})$/;
const RUN = /^run-[0-9a-f]{24}$/;
const VERSION = /^[0-9a-f]{24}$/;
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
  return { filePath, contentType, size: info.size, extension: extname(filePath) };
}

export function createEpisodeAudioCache({ dataDir, downloadAudio } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new TypeError('dataDir must be a non-empty string.');
  }
  if (typeof downloadAudio !== 'function') throw new TypeError('downloadAudio must be a function.');
  const draftsRoot = join(dataDir, 'episode-audio', 'drafts');
  const storeRoot = join(dataDir, 'episode-audio', 'store');
  const runName = `run-${hex(12)}`;
  const runExclusive = createMutex();
  const entries = new Map(), retainedByKey = new Map();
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
  async function retain(audioUrl, { id, text } = {}) {
    return runExclusive(async () => {
      if (closed) throw new Error('The audio cache is closed.');
      const token = requireToken(audioUrl), entry = entries.get(token);
      if (!entry) throw new Error('Unknown audio capability.');
      const key = transcriptKey(id, text);
      if (!entry.key) throw new Error('Audio is not bound to a transcript.');
      if (entry.key !== key) throw new Error('Audio does not match this transcript.');
      if (entry.retained) return true;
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
          file: fileName, contentType: entry.contentType, size: draft.size }));
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        await rm(versionRoot, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      // Only this capability moves; earlier tokens keep their stream, and the
      // draft stays until close so an already-resolved Range target survives.
      Object.assign(entry, { filePath: finalPath, size: draft.size, retained: true });
      retainedByKey.set(key, token);
      return true;
    });
  }
  /**
   * Called from the transcript update path before a manual edit is committed.
   * The audio of an edited transcript is the same recording, so the edited
   * French text inherits the exact bytes instead of a new download. Audio is
   * never carried between different transcript ids, and a capability already
   * handed out keeps the bytes it was issued for.
   */
  async function inheritTranscript(previous, next) {
    if (!previous || typeof previous !== 'object' || Array.isArray(previous)) {
      throw new TypeError('previous transcript is required.');
    }
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      throw new TypeError('next transcript is required.');
    }
    if (previous.id !== next.id) throw new Error('Refusing to inherit audio across transcripts.');
    const previousKey = transcriptKey(previous.id, previous.text);
    const nextKey = transcriptKey(next.id, next.text);
    // A translation-only edit keeps the French-based key, so the store entry,
    // the retained mapping and every live capability already apply.
    if (previousKey === nextKey) return true;
    if (closed) return false;
    return runExclusive(async () => {
      if (closed) return false;
      const sourceToken = retainedByKey.get(previousKey) ?? null;
      const sourceEntry = sourceToken ? entries.get(sourceToken) ?? null : null;
      let source = await loadStored(storeRoot, previousKey);
      if (!source) {
        // A confirmed record usually has a retained entry; a still-open draft
        // is acceptable too because this runs as part of the save itself.
        if (!sourceEntry || sourceEntry.key !== previousKey) {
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
          version, file: fileName, contentType: source.contentType, size: source.size }));
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        await rm(versionRoot, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      // Keep the capability the editor may already be playing from, so the same
      // URL now belongs to the edited revision.
      if (sourceEntry && sourceToken) {
        if (retainedByKey.get(previousKey) === sourceToken) retainedByKey.delete(previousKey);
        Object.assign(sourceEntry,
          { filePath: finalPath, size: source.size, key: nextKey, retained: true });
        retainedByKey.set(nextKey, sourceToken);
      }
      return true;
    });
  }
  async function forTranscript({ id, text } = {}) {
    if (closed) return null;
    const key = transcriptKey(id, text);
    return runExclusive(async () => {
      if (closed) return null;
      const known = retainedByKey.get(key), existing = known ? entries.get(known) : null;
      if (existing && await fileInfo(existing.filePath)) return existing.audioUrl;
      if (known) { retainedByKey.delete(key); entries.delete(known); }
      const stored = await loadStored(storeRoot, key);
      if (!stored) return null;
      const token = newToken();
      entries.set(token, { audioUrl: `${PREFIX}${token}`, ...stored, key, retained: true });
      retainedByKey.set(key, token);
      return `${PREFIX}${token}`;
    });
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
      const directory = runDirectory ? await runDirectory.catch(() => null) : null;
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    });
  }
  return { capture, bind, retain, inheritTranscript, forTranscript, discard, resolveRequest, close };
}
