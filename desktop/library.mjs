/**
 * Confirmed-transcript store and optional private WebDAV sync.
 *
 * This module is deliberately independent of Electron's app lifecycle, the
 * renderer and the local transcription engine. The Electron main process owns
 * the data directory and passes `safeStorage` for OS-protected passwords.
 *
 * Local layout under `dataDir`:
 *   transcripts/<sha256(id)>.json          current confirmed record
 *   transcripts/archive/<sha256(id)>/<digest>.json
 *   webdav.json                            settings + encrypted password only
 *
 * WebDAV layout under the configured collection:
 *   french-listening/transcripts/<digest>.json
 *   french-listening/checkins/<batch-digest>.json
 *   french-listening/subscriptions/<batch-digest>.json
 *   french-listening/listening-history/<batch-digest>.json
 *   french-listening/transcript-audio/<revision>.json      audio manifest (sidecar)
 *   french-listening/audio-deletions/<sha256(id)>.json     deleted-episode marker
 *   french-listening/audio/<sha256>.ogg                    immutable audio blob
 *
 * The `french-listening/` application collection and each applicable subcollection are
 * created on demand, application first. The legacy `ecoute-transcripts-v1/`
 * folder is never probed, read, migrated or deleted; existing local
 * transcripts simply upload to `french-listening/transcripts/`.
 *
 * A transcript record is immutable and content-addressed: `digest` is the
 * SHA-256 of the canonical record payload. Every save is a new revision, so
 * two devices can never overwrite each other's revision. Sync is two-way and
 * manual; it never deletes remote records. A deterministic winner (savedAt,
 * then digest) is made current locally and every losing revision is kept in
 * the local archive.
 *
 * Two record versions share the same folder and digest scheme:
 *   v1  French text only, exactly the historical payload shape.
 *   v2  adds an optional `translation` ({blocks, needsReview}) which the digest
 *       covers. French-only records stay v1 forever; a v2 record is only
 *       produced when a bilingual payload exists. Both versions are read and
 *       written, so WebDAV folders may hold a mix without migration.
 *
 * `revision` in the public shape is the opaque digest of the current record.
 * It lets an editor prove it still holds the revision it opened: a manual
 * update compares it against the stored record, blocks a stale write with a
 * clear message and never overwrites a revision it did not see.
 *
 * Check-ins and RSS subscriptions sync as immutable, content-addressed JSON
 * change batches. Records are matched by key (date or canonical feed URL); the
 * latest `updatedAt` wins, a tombstone (`null`) wins a tie, then the canonical
 * value's JSON string settles remaining ties. Batches are never overwritten,
 * so no ETag/If-Match support is required and concurrent writes are all
 * retained and merged on the next sync. Outgoing records are chunked into
 * bounded batches; a category whose remote history cannot be read within the
 * size budget fails the sync instead of merging a partial view.
 *
 * Listening history is an optional third category (`activity.listeningHistory`)
 * using the same immutable batch protocol in its own folder. Omitting it keeps
 * the historical protocol and result shape. The portable value is feed URL,
 * episode id, text, cover/audio/link, duration, dates, position and subtitle
 * links; local `feedId`/`practiceKey` never leave the device. Keys are the
 * exact JSON of `['rss', feedUrl, episodeId]` and a value must agree with its
 * key. History batches are chunked by bytes with a separate download budget,
 * because a pause can publish a new position revision. To stay under the
 * remote file cap, a sync best-effort deletes a whole history batch only when
 * every record in it is strictly older than a winner that was verified in
 * another batch or uploaded by this sync; DELETE failures are ignored and no
 * other folder is compacted.
 *
 * Password rules for setWebdavSettings:
 *   - omitted/undefined password keeps the old password only while URL and
 *     username stay the same; changing either always drops the old password;
 *   - null or an explicitly empty/blank string clears the password;
 *   - a non-blank string replaces it, encrypted with safeStorage.
 *
 * Drafts must never reach this module. Only records the user confirmed are
 * saved and therefore eligible for sync.
 *
 * Exact subtitle-paired audio is an optional sidecar category, independent of
 * the metadata sync and of manual edits. It stays off unless the
 * `audioSyncProfile` setting names one of two tested Ogg Opus profiles:
 * `opus-24-mono` (24 kbps mono) or `opus-32-stereo` (32 kbps stereo). A
 * revision's manifest is `transcript-audio/<revision>.json` and points at an
 * immutable blob `audio/<sha256>.ogg`, so the transcript record, its digest and
 * every existing folder stay untouched.
 *
 * The blob is streamed from disk (`fs.openAsBlob`, never buffered) with an
 * explicit `Content-Length` and uploaded before its manifest is committed. The
 * manifest name is the immutable transcript revision, so its PUT also uses
 * `If-None-Match: *`: a 412 means another device already published audio for
 * that revision and the existing manifest stays authoritative. A manifest PUT
 * therefore never overwrites bytes. Blobs are content-addressed, so a 412 on a
 * blob is also success.
 *
 * Manifests carry no URL: `{ v: 1, revision, sha256, size, profile }` only, and
 * the blob address is always derived from the configured collection. A download
 * streams to a caller-supplied fresh path (exclusive create) and resolves only
 * after the byte count and SHA-256 match; a partial or unverified file is
 * removed. `linkTranscriptAudio` re-points an existing, already verified blob at
 * a new revision (a manual edit) after a HEAD (or PROPFIND/streamed) existence
 * check, so no second upload is needed and no manifest ever dangles.
 *
 * Transport failures are thrown to the caller, which reports them separately
 * from the subtitle sync. An optional `AbortSignal` cancels an audio transfer
 * before quit; cancelling never writes a manifest or leaves a partial file.
 *
 * Deleting an episode's cloud audio never touches its text, revision archive or
 * activity. It first writes a stable marker `audio-deletions/<sha256(id)>.json`
 * (when an episode id is supplied) so a device that has not heard of every
 * revision still suppresses automatic reupload. Each known revision then
 * becomes a tombstone in its existing `transcript-audio/<revision>.json` slot:
 * `{v, revision, deleted, sha256}` — deliberately an invalid manifest for
 * 0.2.4 readers, which therefore see no audio, while its name still appears in
 * the folder listing that older publishers skip. The tombstone keeps the
 * deleted blob's SHA-256 (all zeroes when no blob was known), so a retry can
 * still reclaim it. Blobs are deleted only after every tombstone write that
 * succeeded, and only when a fresh scan of all live manifests proves no other
 * revision (including another episode) references the same content-addressed
 * bytes. Marker and tombstone writes are idempotent; a partial failure leaves
 * earlier marks in place and reports which revisions need a retry.
 *
 * WebDAV offers no atomic mark-and-delete, so reclamation is bounded best
 * effort: a manifest created after the final reference scan can still point at
 * bytes deleted by this cleanup. Upgraded clients avoid that race through the
 * episode marker (automatic publishing and playback consult it), and 0.2.4 is
 * blocked for every revision it already knows because the tombstone still
 * occupies that immutable name. A new revision published by an old client
 * cannot see the marker; episode-wide suppression therefore belongs to the
 * upgraded parent. A failed reference scan, blob DELETE or unsupported DELETE
 * sets `reclaimError`; a blob retained because another live manifest shares it
 * does not, so the UI never claims freed space without proof.
 *
 * A manual upload back to the cloud is the only operation that may replace a
 * tombstone. `uploadPodcastAudio(record, {episodeId, filePath, sha256, size,
 * profile, expectedSettings, signal})` rebuilds the canonical digest of the
 * supplied trusted record, validates the exact Opus bytes before any network
 * access and binds the call to the account the user acted on. It uploads that
 * one immutable subtitle sidecar and blob, then commits a normal v1 manifest.
 * An intact live manifest for the revision stays authoritative and is reused
 * (a missing blob is healed from exact local bytes only); a tombstone, damaged
 * sidecar or empty slot is replaced, with If-None-Match or a strong If-Match
 * whenever the server supplies one, so a concurrently published live manifest
 * wins. The episode marker is deleted last, so an interruption anywhere earlier
 * keeps suppression and a rerun resumes from the same step. The explicit
 * profile makes the operation independent of `enabled` and `audioSyncProfile`;
 * an unchanged repeat writes nothing and reports `uploaded: false`, while a
 * healed blob or a removed marker reports `uploaded: true`.
 */

import { createHash, randomBytes } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { readFile, readdir, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { XMLParser } from 'fast-xml-parser';

const SETTINGS_VERSION = 1;
const RECORD_VERSION = 1;
const RECORD_VERSION_TRANSLATION = 2;
const ACTIVITY_VERSION = 1;
const APP_FOLDER = 'french-listening/';
const TRANSCRIPTS_FOLDER = 'transcripts/';
const CHECKINS_FOLDER = 'checkins/';
const SUBSCRIPTIONS_FOLDER = 'subscriptions/';
const LISTENING_HISTORY_FOLDER = 'listening-history/';
const MAX_RECORD_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const MAX_TITLE_BYTES = 4096;
const MAX_SOURCE_BYTES = 16 * 1024;
const MAX_ID_BYTES = 512;
const MAX_TRANSLATION_BLOCKS = 20000;
const MAX_TRANSLATION_BLOCK_TEXT_BYTES = 8192;
const MAX_TRANSLATION_TOTAL_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_XML_BYTES = 4 * 1024 * 1024;
const MAX_REMOTE_ENTRIES = 5000;
const MAX_TOTAL_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const MAX_LOCAL_REVISIONS = 10000;
const MAX_ACTIVITY_RECORDS = 20000;
const MAX_ACTIVITY_TOTAL_RECORDS = 100000;
const MAX_ACTIVITY_BATCH_RECORDS = 256;
const MAX_ACTIVITY_BATCH_BYTES = 2 * 1024 * 1024;
const MAX_ACTIVITY_CACHE_ENTRIES = 200;
const MAX_ACTIVITY_TOTAL_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const MAX_SUBSCRIPTION_NAME_CHARS = 120;

// Listening-history limits are separate from the check-in/subscription limits
// so tuning this metadata category cannot change the existing sync behaviour.
// The renderer retains at most 2000 snapshots; its browser storage bounds the
// real payload well below the remote budget. Text ceilings leave room for
// multibyte UTF-8, and RSS/media URLs follow the server's 8192-byte limit.
const MAX_LISTENING_HISTORY_RECORDS = 2000;
const MAX_LISTENING_HISTORY_TOTAL_RECORDS = 20000;
const MAX_LISTENING_HISTORY_BATCH_RECORDS = 64;
const MAX_LISTENING_HISTORY_BATCH_BYTES = 1024 * 1024;
const MAX_LISTENING_HISTORY_TOTAL_DOWNLOAD_BYTES = 32 * 1024 * 1024;
const MAX_LISTENING_HISTORY_COMPACTIONS = 64;
const HISTORY_COMPACTION_CONCURRENCY = 6;
const HISTORY_COMPACTION_TIMEOUT_MS = 10000;
const HISTORY_COMPACTION_BUDGET_MS = 15000;
const MAX_LISTENING_HISTORY_KEY_BYTES = 16 * 1024;
const MAX_LISTENING_HISTORY_URL_BYTES = 8192;
const MAX_LISTENING_HISTORY_EPISODE_CHARS = 300;
const MAX_LISTENING_HISTORY_TITLE_BYTES = 4096;
const MAX_LISTENING_HISTORY_SOURCE_BYTES = 2048;
const MAX_LISTENING_HISTORY_DESCRIPTION_BYTES = 8192;
const MAX_LISTENING_HISTORY_TRANSCRIPTS = 12;
const MAX_LISTENING_HISTORY_LANGUAGE_CHARS = 64;
const MAX_LISTENING_HISTORY_LANGUAGE_BYTES = 256;
const MAX_LISTENING_HISTORY_VALUE_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 30000;

// Audio sidecar limits are separate from every metadata limit so tuning one
// category cannot change another's protocol. 128 MiB covers a four-hour episode
// at the highest offered profile (32 kbps stereo is about 14 MiB an hour).
const AUDIO_MANIFEST_FOLDER = 'transcript-audio/';
const AUDIO_DELETION_FOLDER = 'audio-deletions/';
const AUDIO_BLOB_FOLDER = 'audio/';
const AUDIO_BLOB_EXT = '.ogg';
const AUDIO_MIME = 'audio/ogg';
const AUDIO_MANIFEST_VERSION = 1;
const AUDIO_SYNC_OFF = 'off';
const AUDIO_PROFILES = new Set([AUDIO_SYNC_OFF, 'opus-24-mono', 'opus-32-stereo']);
const AUDIO_ACTIVE_PROFILES = new Set(['opus-24-mono', 'opus-32-stereo']);
const MAX_AUDIO_BLOB_BYTES = 128 * 1024 * 1024;
const MAX_AUDIO_MANIFEST_BYTES = 8 * 1024;
const MAX_AUDIO_PATH_BYTES = 32768;
const AUDIO_HASH_CHUNK_BYTES = 64 * 1024;
const AUDIO_BLOB_TIMEOUT_MS = 5 * 60 * 1000;
const AUDIO_PROBE_TIMEOUT_MS = 30000;
const AUDIO_RECLAIM_CONCURRENCY = 6;
const AUDIO_RECLAIM_PASSES = 2;
// A tombstone written for a revision that never had a manifest carries this
// sentinel instead of a blob hash; it is never used as a delete candidate.
const NO_AUDIO_SHA256 = '0'.repeat(64);
const MAX_REDIRECTS = 3;
const DIGEST_NAME = /^([0-9a-f]{64})\.json$/;
const LOCAL_HASH = /^([0-9a-f]{64})\.json$/;
const ARCHIVE_DIR = /^[0-9a-f]{64}$/;
const PROPFIND_BODY = '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:"><d:prop>' +
  '<d:resourcetype/><d:getcontentlength/><d:getetag/>' +
  '</d:prop></d:propfind>';

const xmlParser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  trimValues: true,
});

// Parsed batches are immutable and digest-verified, so they can be reused for
// the lifetime of the process. The key includes the configured collection URL
// and category; the remote listing always decides which digests participate.
const activityBatchCache = new Map();

function rememberActivityBatch(key, batch) {
  if (activityBatchCache.size >= MAX_ACTIVITY_CACHE_ENTRIES) activityBatchCache.clear();
  activityBatchCache.set(key, batch);
}

function activityHistoryError() {
  return new Error(
    'The WebDAV activity history is too large to sync safely; the merge was not completed.',
  );
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function createMutex() {
  let tail = Promise.resolve();
  return function runExclusive(task) {
    const run = tail.then(task, task);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
}

function asArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function byteLength(value) {
  return Buffer.byteLength(value, 'utf8');
}

function assertString(value, field, maxBytes, { allowEmpty = true, noControls = false } = {}) {
  if (typeof value !== 'string') throw new TypeError(`${field} must be a string.`);
  if (byteLength(value) > maxBytes) throw new Error(`${field} is too long.`);
  if (!allowEmpty && value.length === 0) throw new Error(`${field} must not be empty.`);
  if (noControls && /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`${field} contains control characters.`);
  }
  return value;
}

function validateId(value) {
  assertString(value, 'Transcript id', MAX_ID_BYTES, { allowEmpty: false, noControls: true });
  if (!value.trim()) throw new Error('Transcript id must not be blank.');
  return value;
}

function validateIsoTimestamp(value, field = 'savedAt') {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new Error(`${field} must be an ISO-8601 UTC timestamp.`);
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) {
    throw new Error(`${field} is not a valid timestamp.`);
  }
  return value;
}

// Text in a translation must be well-formed UTF-16, otherwise the canonical
// digest would depend on how a lone surrogate is encoded on its way to disk.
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

function assertTranslationText(value, field, maxBytes) {
  if (typeof value !== 'string') throw new TypeError(`${field} must be a string.`);
  if (byteLength(value) > maxBytes) throw new Error(`${field} is too long.`);
  if (!isWellFormedText(value)) throw new Error(`${field} contains an unpaired surrogate.`);
  return value;
}

// `null` marks an untimed block; a timed block needs finite, non-negative
// seconds and must not end before it starts. -0 is folded into 0 so the
// canonical payload is stable.
function canonicalTranslationTime(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${field} must be null or finite non-negative seconds.`);
  }
  return Object.is(value, -0) ? 0 : value;
}

function canonicalTranslationBlock(block, index) {
  const field = `translation.blocks[${index}]`;
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    throw new TypeError(`${field} must be an object.`);
  }
  for (const key of Object.keys(block)) {
    if (key !== 'start' && key !== 'end' && key !== 'text') {
      throw new Error(`${field} has an unknown field.`);
    }
    if (block[key] === undefined) throw new Error(`${field} has an undefined field.`);
  }
  const start = canonicalTranslationTime(block.start, `${field}.start`);
  const end = canonicalTranslationTime(block.end, `${field}.end`);
  if ((start === null) !== (end === null)) {
    throw new Error(`${field} must have both times or neither.`);
  }
  if (start !== null && end < start) throw new Error(`${field} ends before it starts.`);
  const text = assertTranslationText(block.text, `${field}.text`, MAX_TRANSLATION_BLOCK_TEXT_BYTES);
  return { start, end, text };
}

function canonicalTranslation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('translation must be an object.');
  }
  for (const key of Object.keys(value)) {
    if (key !== 'blocks' && key !== 'needsReview') {
      throw new Error('translation has an unknown field.');
    }
  }
  if (!Array.isArray(value.blocks)) throw new TypeError('translation.blocks must be an array.');
  if (value.blocks.length > MAX_TRANSLATION_BLOCKS) {
    throw new Error('translation.blocks contains too many blocks.');
  }
  const needsReview = value.needsReview === undefined ? false : value.needsReview;
  if (typeof needsReview !== 'boolean') {
    throw new TypeError('translation.needsReview must be a boolean.');
  }
  let totalBytes = 0;
  const blocks = value.blocks.map((block, index) => {
    const canonical = canonicalTranslationBlock(block, index);
    totalBytes += byteLength(canonical.text);
    if (totalBytes > MAX_TRANSLATION_TOTAL_TEXT_BYTES) throw new Error('translation is too large.');
    return canonical;
  });
  return { blocks, needsReview };
}

// The canonical payload is also the serialized record minus `digest`, and its
// key order is fixed. A French-only record keeps the historical v1 bytes
// exactly, so earlier digests, archives and WebDAV names stay valid.
function canonicalPayload(record) {
  const base = {
    v: record.translation ? RECORD_VERSION_TRANSLATION : RECORD_VERSION,
    id: record.id,
    title: record.title,
    source: record.source,
    text: record.text,
  };
  if (record.translation) {
    return { ...base, translation: record.translation, savedAt: record.savedAt };
  }
  return { ...base, savedAt: record.savedAt };
}

function makeRecord(input) {
  const id = validateId(input.id);
  const title = assertString(input.title ?? '', 'Transcript title', MAX_TITLE_BYTES);
  const source = assertString(input.source ?? '', 'Transcript source', MAX_SOURCE_BYTES);
  const text = assertString(input.text, 'Transcript text', MAX_TEXT_BYTES);
  const translation = input.translation === undefined || input.translation === null
    ? null
    : canonicalTranslation(input.translation);
  const savedAt = validateIsoTimestamp(input.savedAt ?? new Date().toISOString());
  const payload = { id, title, source, text, translation, savedAt };
  const canonical = canonicalPayload(payload);
  return { ...canonical, digest: sha256(JSON.stringify(canonical)) };
}

function serializeRecord(record) {
  return JSON.stringify({ ...canonicalPayload(record), digest: record.digest });
}

function parseRecord(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('The transcript record is not valid JSON.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('The transcript record is not an object.');
  }
  if (data.v !== RECORD_VERSION && data.v !== RECORD_VERSION_TRANSLATION) {
    throw new Error('Unsupported transcript record version.');
  }
  if (typeof data.digest !== 'string' || !/^[0-9a-f]{64}$/.test(data.digest)) {
    throw new Error('The transcript record has an invalid digest.');
  }
  for (const field of ['id', 'title', 'source', 'text', 'savedAt']) {
    if (typeof data[field] !== 'string') {
      throw new Error(`The transcript record has no valid ${field}.`);
    }
  }
  const hasTranslation = Object.prototype.hasOwnProperty.call(data, 'translation');
  if (data.v === RECORD_VERSION && hasTranslation) {
    throw new Error('A version 1 transcript record must not contain a translation.');
  }
  if (data.v === RECORD_VERSION_TRANSLATION && (!hasTranslation || data.translation === null)) {
    throw new Error('A version 2 transcript record has no translation.');
  }
  const record = makeRecord({
    id: data.id,
    title: data.title,
    source: data.source,
    text: data.text,
    translation: data.v === RECORD_VERSION_TRANSLATION ? data.translation : undefined,
    savedAt: data.savedAt,
  });
  // `makeRecord` derives the version from the translation, so a mismatched
  // version also fails here instead of round-tripping into another shape.
  if (record.digest !== data.digest) throw new Error('The transcript record digest does not match.');
  return record;
}

function cloneTranslation(translation) {
  if (!translation) return null;
  return {
    blocks: translation.blocks.map(block => ({ start: block.start, end: block.end, text: block.text })),
    needsReview: translation.needsReview,
  };
}

// Carrying a translation over a French edit marks it for review in one place,
// so every caller reports the same status. An explicitly supplied translation
// never goes through here and keeps its own needsReview value.
function carriedTranslation(translation, frenchChanged) {
  const carried = cloneTranslation(translation);
  if (carried && frenchChanged) carried.needsReview = true;
  return carried;
}

function publicRecord(record) {
  const base = {
    id: record.id,
    title: record.title,
    source: record.source,
    text: record.text,
    savedAt: record.savedAt,
    revision: record.digest,
  };
  return record.translation ? { ...base, translation: cloneTranslation(record.translation) } : base;
}

// A manual edit must beat the revision it replaced in the sync winner order,
// even when both happen inside the same millisecond or the clock moved back.
function nextSavedAt(previousSavedAt) {
  const now = Date.now();
  const previous = typeof previousSavedAt === 'string' ? Date.parse(previousSavedAt) : Number.NaN;
  const stamp = Number.isFinite(previous) && previous >= now ? previous + 1 : now;
  return new Date(stamp).toISOString();
}

function sameTranslation(left, right) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function compareRecords(a, b) {
  const timeA = Date.parse(a.savedAt);
  const timeB = Date.parse(b.savedAt);
  if (timeA !== timeB) return timeA - timeB;
  return a.digest < b.digest ? -1 : a.digest > b.digest ? 1 : 0;
}

/* --------------------------------------------------------------------------
   Check-in and subscription activity
   -------------------------------------------------------------------------- */

function canonicalCheckinKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error('A check-in key must be a YYYY-MM-DD date.');
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error('A check-in key is not a valid date.');
  }
  return value;
}

function canonicalSubscriptionKey(value) {
  if (typeof value !== 'string') throw new TypeError('A subscription URL must be a string.');
  const trimmed = value.trim();
  if (!trimmed) throw new Error('A subscription URL must not be empty.');
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('A subscription URL is not valid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('A subscription URL must use http or https.');
  }
  if (url.username || url.password) {
    throw new Error('A subscription URL must not contain credentials.');
  }
  if (!url.hostname) throw new Error('A subscription URL is not valid.');
  url.hash = '';
  return url.href;
}

function validateUpdatedAt(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('updatedAt must be a non-negative safe integer.');
  }
  return value;
}

function canonicalCheckinValue(value) {
  if (value === true || value === null) return value;
  throw new Error('A check-in value must be true or null.');
}

function canonicalSubscriptionValue(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('A subscription value must be an object or null.');
  }
  const name = assertString(value.name, 'Subscription name', MAX_SUBSCRIPTION_NAME_CHARS * 4, {
    noControls: true,
  });
  if (name.length > MAX_SUBSCRIPTION_NAME_CHARS) {
    throw new Error('Subscription name is too long.');
  }
  const addedAt = validateIsoTimestamp(value.addedAt, 'Subscription addedAt');
  return { name, addedAt };
}

/* --------------------------------------------------------------------------
   Listening-history activity
   -------------------------------------------------------------------------- */

// Absolute http(s), no credentials, no fragment. Required fields throw; the
// optional cover/link/transcript helpers strip a bad value instead, so a feed
// that carries a relative subtitle link still syncs the rest of its metadata.
function canonicalHistoryUrl(value, field) {
  if (typeof value !== 'string') throw new TypeError(`${field} must be a string.`);
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${field} must not be empty.`);
  if (byteLength(trimmed) > MAX_LISTENING_HISTORY_URL_BYTES) {
    throw new Error(`${field} is too long.`);
  }
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`${field} is not a valid URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${field} must use http or https.`);
  }
  if (url.username || url.password) {
    throw new Error(`${field} must not contain credentials.`);
  }
  if (!url.hostname) throw new Error(`${field} is not a valid URL.`);
  url.hash = '';
  if (byteLength(url.href) > MAX_LISTENING_HISTORY_URL_BYTES) {
    throw new Error(`${field} is too long.`);
  }
  return url.href;
}

function optionalHistoryUrl(value, field) {
  if (value === undefined || value === null) return null;
  try {
    return canonicalHistoryUrl(value, field);
  } catch {
    return null;
  }
}

// Descriptive history text is repaired instead of rejected: an older renderer
// may have stored a lone surrogate, and refusing it would block the whole
// history sync. Ids and URLs stay exact.
function wellFormedHistoryText(value) {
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

function canonicalHistoryText(value, field, maxBytes) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new TypeError(`${field} must be a string.`);
  const text = wellFormedHistoryText(value);
  if (byteLength(text) > maxBytes) throw new Error(`${field} is too long.`);
  return text;
}

// Episode ids are opaque and must survive exactly, so a lone surrogate is an
// error rather than something silently rewritten. The 300 UTF-16 bound mirrors
// the renderer's `normalizeEpisode`, so both sides derive the same key.
function canonicalHistoryEpisodeId(value) {
  if (typeof value !== 'string') {
    throw new TypeError('A listening-history episode id must be a string.');
  }
  if (!isWellFormedText(value)) {
    throw new Error('A listening-history episode id contains an unpaired surrogate.');
  }
  const trimmed = value.trim();
  if (!trimmed) throw new Error('A listening-history episode id must not be empty.');
  if (trimmed.length > MAX_LISTENING_HISTORY_EPISODE_CHARS) {
    throw new Error('A listening-history episode id is too long.');
  }
  return trimmed;
}

// The renderer's key is exactly JSON.stringify(['rss', feedUrl, episodeId]).
// Parsing it here proves the key is canonical and gives the value the feed and
// episode it must agree with, so a path-like id stays inert data in a hashed
// batch file instead of ever becoming a path.
function parseListeningHistoryKey(value) {
  if (typeof value !== 'string') {
    throw new TypeError('A listening-history key must be a string.');
  }
  if (byteLength(value) > MAX_LISTENING_HISTORY_KEY_BYTES) {
    throw new Error('A listening-history key is too long.');
  }
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('A listening-history key must be valid JSON.');
  }
  if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[0] !== 'rss') {
    throw new Error('A listening-history key must be ["rss", feedUrl, episodeId].');
  }
  const feedUrl = canonicalHistoryUrl(parsed[1], 'A listening-history feed URL');
  const episodeId = canonicalHistoryEpisodeId(parsed[2]);
  const key = JSON.stringify(['rss', feedUrl, episodeId]);
  if (key !== value) throw new Error('A listening-history key must be canonical.');
  return { key, feedUrl, episodeId };
}

function canonicalHistoryDuration(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number') {
    throw new TypeError('Listening-history durationSeconds must be a number or null.');
  }
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

function canonicalHistoryPosition(value, durationSeconds) {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('Listening-history lastPosition must be finite seconds.');
  }
  let position = value > 0 ? value : 0;
  if (durationSeconds !== null) position = Math.min(position, durationSeconds);
  return Object.is(position, -0) ? 0 : position;
}

function canonicalHistoryTranscript(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  let url;
  try {
    url = canonicalHistoryUrl(entry.url, 'A listening-history transcript URL');
  } catch {
    // A site-relative or unsafe subtitle link is local-only metadata.
    return null;
  }
  const type = typeof entry.type === 'string' ? entry.type.trim().toLowerCase() : '';
  if (type !== 'vtt' && type !== 'srt' && type !== 'text') return null;
  let language = '';
  if (typeof entry.language === 'string') {
    language = wellFormedHistoryText(entry.language).trim();
    if (language.length > MAX_LISTENING_HISTORY_LANGUAGE_CHARS ||
        byteLength(language) > MAX_LISTENING_HISTORY_LANGUAGE_BYTES) {
      return null;
    }
  } else if (entry.language !== undefined && entry.language !== null) {
    return null;
  }
  return { url, type, language };
}

// Fixed field order: it is the canonical payload and therefore what the batch
// digest covers. Local-only fields (feedId, practiceKey) are simply not read.
function canonicalListeningHistoryValue(value, decodedKey) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('A listening-history value must be an object.');
  }
  const feedUrl = canonicalHistoryUrl(value.feedUrl, 'Listening-history feed URL');
  if (feedUrl !== decodedKey.feedUrl) {
    throw new Error('A listening-history value must use the feed URL in its key.');
  }
  const episodeId = canonicalHistoryEpisodeId(value.episodeId);
  if (episodeId !== decodedKey.episodeId) {
    throw new Error('A listening-history value must use the episode id in its key.');
  }
  const title = canonicalHistoryText(
    value.title, 'Listening-history title', MAX_LISTENING_HISTORY_TITLE_BYTES,
  );
  const source = canonicalHistoryText(
    value.source, 'Listening-history source', MAX_LISTENING_HISTORY_SOURCE_BYTES,
  );
  const description = canonicalHistoryText(
    value.description, 'Listening-history description', MAX_LISTENING_HISTORY_DESCRIPTION_BYTES,
  );
  const cover = optionalHistoryUrl(value.cover, 'Listening-history cover URL');
  const audioUrl = canonicalHistoryUrl(value.audioUrl, 'Listening-history audio URL');
  const link = optionalHistoryUrl(value.link, 'Listening-history link URL');
  const durationSeconds = canonicalHistoryDuration(value.durationSeconds);
  const publishedAt = value.publishedAt === undefined || value.publishedAt === null
    ? null
    : validateIsoTimestamp(value.publishedAt, 'Listening-history publishedAt');
  const transcripts = Array.isArray(value.transcripts)
    ? value.transcripts.map(canonicalHistoryTranscript).filter(Boolean)
      .slice(0, MAX_LISTENING_HISTORY_TRANSCRIPTS)
    : [];
  const lastPlayedAt = validateIsoTimestamp(value.lastPlayedAt, 'Listening-history lastPlayedAt');
  const lastPosition = canonicalHistoryPosition(value.lastPosition, durationSeconds);
  const canonical = {
    feedUrl,
    episodeId,
    title,
    source,
    description,
    cover,
    audioUrl,
    link,
    durationSeconds,
    publishedAt,
    transcripts,
    lastPlayedAt,
    lastPosition,
  };
  if (byteLength(JSON.stringify(canonical)) > MAX_LISTENING_HISTORY_VALUE_BYTES) {
    throw new Error('A listening-history value is too large.');
  }
  return canonical;
}

function canonicalListeningHistoryRecord(input) {
  const decodedKey = parseListeningHistoryKey(input.key);
  return {
    key: decodedKey.key,
    updatedAt: validateUpdatedAt(input.updatedAt),
    value: canonicalListeningHistoryValue(input.value, decodedKey),
  };
}

function canonicalActivityRecord(kind, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError(`A ${kind} activity record must be an object.`);
  }
  if (kind === 'listeningHistory') return canonicalListeningHistoryRecord(input);
  return {
    key: kind === 'checkins' ? canonicalCheckinKey(input.key) : canonicalSubscriptionKey(input.key),
    updatedAt: validateUpdatedAt(input.updatedAt),
    value: kind === 'checkins'
      ? canonicalCheckinValue(input.value)
      : canonicalSubscriptionValue(input.value),
  };
}

function normalizeActivity(activity) {
  if (!activity || typeof activity !== 'object' || Array.isArray(activity)) {
    throw new TypeError('syncTranscripts activity must be an object.');
  }
  const readCategory = (kind, maxRecords) => {
    const list = activity[kind] === undefined ? [] : activity[kind];
    if (!Array.isArray(list)) throw new TypeError(`activity.${kind} must be an array.`);
    if (list.length > maxRecords) {
      throw new Error(`activity.${kind} contains too many records.`);
    }
    return list.map(record => canonicalActivityRecord(kind, record));
  };
  // Omitting the category (or passing null) keeps the legacy protocol: the
  // folder is neither created nor listed. An explicit array, including [],
  // opts into a pull.
  const hasListeningHistory = activity.listeningHistory !== undefined &&
    activity.listeningHistory !== null;
  return {
    checkins: readCategory('checkins', MAX_ACTIVITY_RECORDS),
    subscriptions: readCategory('subscriptions', MAX_ACTIVITY_RECORDS),
    hasListeningHistory,
    listeningHistory: hasListeningHistory
      ? readCategory('listeningHistory', MAX_LISTENING_HISTORY_RECORDS)
      : [],
  };
}

function activityValueString(record) {
  return JSON.stringify(record.value);
}

function activityRecordId(record) {
  return `${record.key}\u0000${record.updatedAt}\u0000${activityValueString(record)}`;
}

function compareActivityRecords(a, b) {
  if (a.key !== b.key) return a.key < b.key ? -1 : 1;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? -1 : 1;
  if ((a.value === null) !== (b.value === null)) return a.value === null ? 1 : -1;
  const left = activityValueString(a);
  const right = activityValueString(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

function publicActivityRecord(record) {
  return { key: record.key, updatedAt: record.updatedAt, value: record.value };
}

function activityBatchPayload(kind, records) {
  return {
    v: ACTIVITY_VERSION,
    kind,
    records: records.map(publicActivityRecord),
  };
}

// Per-category caps keep listening history on its own byte/budget line without
// changing the historical check-in and subscription behaviour.
function activityCategoryLimits(kind) {
  if (kind === 'listeningHistory') {
    return {
      maxRecords: MAX_LISTENING_HISTORY_RECORDS,
      maxBatchRecords: MAX_LISTENING_HISTORY_BATCH_RECORDS,
      maxBatchBytes: MAX_LISTENING_HISTORY_BATCH_BYTES,
      maxTotalRecords: MAX_LISTENING_HISTORY_TOTAL_RECORDS,
    };
  }
  return {
    maxRecords: MAX_ACTIVITY_RECORDS,
    maxBatchRecords: MAX_ACTIVITY_BATCH_RECORDS,
    maxBatchBytes: MAX_ACTIVITY_BATCH_BYTES,
    maxTotalRecords: MAX_ACTIVITY_TOTAL_RECORDS,
  };
}

function buildActivityBatch(kind, records) {
  const unique = [...new Map(records.map(record => [activityRecordId(record), record])).values()];
  unique.sort(compareActivityRecords);
  const payload = activityBatchPayload(kind, unique);
  const digest = sha256(JSON.stringify(payload));
  return { digest, records: unique, body: JSON.stringify({ ...payload, digest }) };
}

function activityBatchOverheadBytes(kind) {
  // Envelope plus the digest member, with room for the closing braces.
  return byteLength(JSON.stringify(activityBatchPayload(kind, []))) + 96;
}

// Chunk by both record count and serialized bytes. History values carry long
// text and subtitle links, so a count-only batch could exceed the per-file cap.
function buildActivityBatches(kind, records) {
  const limits = activityCategoryLimits(kind);
  const unique = [...new Map(records.map(record => [activityRecordId(record), record])).values()];
  unique.sort(compareActivityRecords);
  const overhead = activityBatchOverheadBytes(kind);
  const batches = [];
  let chunk = [];
  let bytes = overhead;
  const flush = () => {
    if (!chunk.length) return;
    batches.push(buildActivityBatch(kind, chunk));
    chunk = [];
    bytes = overhead;
  };
  for (const record of unique) {
    const recordBytes = byteLength(JSON.stringify(publicActivityRecord(record))) + 1;
    if (overhead + recordBytes > limits.maxBatchBytes) {
      throw new Error(`A ${kind} record is too large to sync.`);
    }
    if (chunk.length >= limits.maxBatchRecords ||
        (chunk.length > 0 && bytes + recordBytes > limits.maxBatchBytes)) {
      flush();
    }
    chunk.push(record);
    bytes += recordBytes;
  }
  flush();
  return batches;
}

function parseActivityBatch(raw, expectedKind) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('The activity batch is not valid JSON.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('The activity batch is not an object.');
  }
  if (data.v !== ACTIVITY_VERSION) throw new Error('Unsupported activity batch version.');
  if (data.kind !== expectedKind) throw new Error('The activity batch has the wrong category.');
  if (typeof data.digest !== 'string' || !/^[0-9a-f]{64}$/.test(data.digest)) {
    throw new Error('The activity batch has an invalid digest.');
  }
  const limits = activityCategoryLimits(expectedKind);
  if (!Array.isArray(data.records) || data.records.length > limits.maxRecords) {
    throw new Error('The activity batch has invalid records.');
  }
  const records = data.records.map(record => canonicalActivityRecord(expectedKind, record));
  const canonical = buildActivityBatch(expectedKind, records);
  if (canonical.digest !== data.digest) {
    throw new Error('The activity batch digest does not match.');
  }
  return { kind: expectedKind, digest: data.digest, records };
}

// `winners` holds the strongest candidate per key, including tombstones.
// Outgoing records are the local records that are still dominant and not yet
// present verbatim in any remote batch, so repeated syncs write nothing.
function mergeActivity(localRecords, remoteBatches) {
  const remoteIds = new Set();
  const candidates = [];
  for (const batch of remoteBatches) {
    for (const record of batch.records) {
      remoteIds.add(activityRecordId(record));
      candidates.push(record);
    }
  }
  candidates.push(...localRecords);

  const winners = new Map();
  for (const record of candidates) {
    const current = winners.get(record.key);
    if (!current || compareActivityRecords(record, current) > 0) winners.set(record.key, record);
  }

  const outgoing = [];
  const seen = new Set();
  for (const record of localRecords) {
    if (winners.get(record.key) !== record) continue;
    const id = activityRecordId(record);
    if (remoteIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    outgoing.push(record);
  }

  return {
    winners: [...winners.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    outgoing,
  };
}

function normalizeCollectionUrl(value) {
  if (typeof value !== 'string') throw new TypeError('WebDAV URL must be a string.');
  const trimmed = value.trim();
  if (!trimmed) return '';

  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('WebDAV URL is not valid.');
  }
  if (url.username || url.password) throw new Error('WebDAV URL must not contain credentials.');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('WebDAV URL must use http or https.');
  }
  if (url.search || url.hash) throw new Error('WebDAV URL must not contain a query or fragment.');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.toString();
}

function validateAudioSyncProfile(value) {
  if (typeof value !== 'string') throw new TypeError('audioSyncProfile must be a string.');
  if (!AUDIO_PROFILES.has(value)) {
    throw new Error('audioSyncProfile must be off, opus-24-mono or opus-32-stereo.');
  }
  return value;
}

function validateAudioRevision(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error('The audio revision must be a canonical 64-character transcript revision.');
  }
  return value;
}

function audioManifestError(message) {
  const error = new Error(message);
  error.code = 'ERR_AUDIO_MANIFEST_INVALID';
  return error;
}

// A manifest is remote data, so it is validated field by field and never
// carries a URL: the blob address is derived from the configured collection.
// `revision` is optional only for a caller-supplied download descriptor, where
// the blob's SHA-256 already identifies the content.
function canonicalAudioManifest(input, { requireRevision = true } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw audioManifestError('The audio manifest must be an object.');
  }
  for (const key of Object.keys(input)) {
    if (key === 'v') continue;
    if (!['revision', 'sha256', 'size', 'profile'].includes(key)) {
      throw audioManifestError(`The audio manifest has an unknown field: ${key}.`);
    }
  }
  if (Object.prototype.hasOwnProperty.call(input, 'v') && input.v !== AUDIO_MANIFEST_VERSION) {
    throw audioManifestError('Unsupported audio manifest version.');
  }
  let revision;
  if (input.revision !== undefined) {
    try {
      revision = validateAudioRevision(input.revision);
    } catch {
      throw audioManifestError('The audio manifest has an invalid transcript revision.');
    }
  }
  if (requireRevision && revision === undefined) {
    throw audioManifestError('The audio manifest has no transcript revision.');
  }
  if (typeof input.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.sha256)) {
    throw audioManifestError('The audio manifest has an invalid SHA-256.');
  }
  if (!Number.isSafeInteger(input.size) || input.size <= 0) {
    throw audioManifestError('The audio manifest has an invalid size.');
  }
  if (input.size > MAX_AUDIO_BLOB_BYTES) {
    throw audioManifestError('The audio manifest is too large to sync.');
  }
  if (typeof input.profile !== 'string' || !AUDIO_ACTIVE_PROFILES.has(input.profile)) {
    throw audioManifestError('The audio manifest has an unsupported profile.');
  }
  return { revision, sha256: input.sha256, size: input.size, profile: input.profile };
}

function serializeAudioManifest(manifest) {
  return JSON.stringify({
    v: AUDIO_MANIFEST_VERSION,
    revision: manifest.revision,
    sha256: manifest.sha256,
    size: manifest.size,
    profile: manifest.profile,
  });
}

function parseAudioManifest(raw, revision) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw audioManifestError('The audio manifest is not valid JSON.');
  }
  const manifest = canonicalAudioManifest(data, { requireRevision: true });
  if (manifest.revision !== revision) {
    throw audioManifestError('The audio manifest does not belong to this revision.');
  }
  return manifest;
}

function publicAudioManifest(manifest) {
  return {
    revision: manifest.revision,
    sha256: manifest.sha256,
    size: manifest.size,
    profile: manifest.profile,
  };
}

// A tombstone reuses the immutable manifest's name but must never parse as a
// manifest: the extra `deleted` field makes every 0.2.4 reader discard it and
// report no audio for that revision. `sha256` remembers the suppressed blob so
// a repeated deletion can still reclaim bytes after a partial cleanup.
function canonicalAudioTombstone(input, revision) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw audioManifestError('The audio tombstone must be an object.');
  }
  for (const key of Object.keys(input)) {
    if (!['v', 'revision', 'deleted', 'sha256'].includes(key)) {
      throw audioManifestError(`The audio tombstone has an unknown field: ${key}.`);
    }
  }
  if (input.v !== AUDIO_MANIFEST_VERSION) {
    throw audioManifestError('Unsupported audio tombstone version.');
  }
  if (input.revision !== revision) {
    throw audioManifestError('The audio tombstone does not belong to this revision.');
  }
  if (input.deleted !== true) throw audioManifestError('The audio tombstone is not marked deleted.');
  if (typeof input.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.sha256)) {
    throw audioManifestError('The audio tombstone has an invalid SHA-256.');
  }
  return { revision, deleted: true, sha256: input.sha256 };
}

function serializeAudioTombstone(tombstone) {
  return JSON.stringify({
    v: AUDIO_MANIFEST_VERSION,
    revision: tombstone.revision,
    deleted: true,
    sha256: tombstone.sha256,
  });
}

function serializeAudioEpisodeDeletion(episodeHash) {
  return JSON.stringify({
    v: AUDIO_MANIFEST_VERSION,
    episode: episodeHash,
    deleted: true,
  });
}

// A sidecar slot may hold a live manifest, a tombstone or damaged bytes. The
// manifest parser runs first because a tombstone always fails its field check.
function parseAudioSidecar(raw, revision) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  try {
    const manifest = canonicalAudioManifest(data, { requireRevision: true });
    if (manifest.revision === revision) return { kind: 'manifest', sha256: manifest.sha256, manifest };
  } catch {
    // Not a manifest; it may still be a tombstone.
  }
  try {
    const tombstone = canonicalAudioTombstone(data, revision);
    return { kind: 'tombstone', sha256: tombstone.sha256, tombstone };
  } catch {
    return null;
  }
}

function audioCancelledError() {
  const error = new Error('The WebDAV audio transfer was cancelled.');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function audioOptions(options) {
  if (options === undefined) return {};
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('The audio options must be an object.');
  }
  const signal = options.signal;
  if (signal !== undefined) {
    if (!signal || typeof signal !== 'object' || typeof signal.aborted !== 'boolean' ||
        typeof signal.addEventListener !== 'function') {
      throw new TypeError('signal must be an AbortSignal.');
    }
  }
  return { signal };
}

// The coordinator supplies a trusted public record. Rebuilding its canonical
// payload proves the supplied text is exactly the saved revision, so a caller
// can never pair arbitrary subtitles with an audio file.
function audioUploadRecord(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('uploadPodcastAudio expects a transcript record.');
  }
  let revision;
  try {
    revision = validateAudioRevision(input.revision);
  } catch {
    throw new Error('The transcript record has no valid revision.');
  }
  const record = makeRecord({
    id: input.id,
    title: input.title,
    source: input.source,
    text: input.text,
    translation: input.translation,
    savedAt: input.savedAt,
  });
  if (record.digest !== revision) {
    throw new Error('The transcript revision does not match the record.');
  }
  return record;
}

// A manual upload is an explicit user action: the profile travels with the
// request and never comes from the automatic sync setting.
function validateManualAudioProfile(value) {
  if (typeof value !== 'string' || !AUDIO_ACTIVE_PROFILES.has(value)) {
    throw new Error('The audio profile must be opus-24-mono or opus-32-stereo.');
  }
  return value;
}

// Mirrors deleteTranscriptAudio: the inventory that offered the manual upload
// binds it to the account the user acted on, before any network access.
function canonicalExpectedAudioSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('expectedSettings must be an object.');
  }
  return {
    url: normalizeCollectionUrl(value.url),
    username: assertString(value.username, 'Expected WebDAV username', 1024),
  };
}

async function writeFileAtomic(file, contents, mode = 0o600) {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  let handle = null;
  try {
    handle = await open(temp, 'wx', mode);
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    try {
      await rename(temp, file);
    } catch (error) {
      // Windows can refuse to replace a file another process has open.
      if (error.code !== 'EPERM' && error.code !== 'EEXIST') throw error;
      await rm(file, { force: true });
      await rename(temp, file);
    }
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readTextIfExists(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function currentPath(dataDir, id) {
  return join(dataDir, 'transcripts', `${sha256(id)}.json`);
}

function archivePath(dataDir, record) {
  return join(dataDir, 'transcripts', 'archive', sha256(record.id), `${record.digest}.json`);
}

async function archiveRecord(dataDir, record) {
  const file = archivePath(dataDir, record);
  await writeFileAtomic(file, serializeRecord(record));
}

async function readCurrentRecord(dataDir, id) {
  const raw = await readTextIfExists(currentPath(dataDir, id));
  return raw === null ? null : parseRecord(raw);
}

// Lists only the current confirmed records, never the archive, so associating
// retained audio with a transcript stays proportional to what the user has
// now. Damaged or misnamed files are ignored, exactly like the sync scan.
async function readCurrentTranscripts(dataDir) {
  const transcriptsDir = join(dataDir, 'transcripts');
  let entries;
  try {
    entries = await readdir(transcriptsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const records = [];
  for (const entry of entries) {
    if (!entry.isFile() || !LOCAL_HASH.test(entry.name)) continue;
    try {
      const record = parseRecord(await readFile(join(transcriptsDir, entry.name), 'utf8'));
      if (`${sha256(record.id)}.json` !== entry.name) continue;
      records.push({
        id: record.id,
        title: record.title,
        source: record.source,
        text: record.text,
        savedAt: record.savedAt,
        revision: record.digest,
      });
    } catch {
      // A damaged local file cannot be associated with retained audio.
    }
  }
  return records;
}

function addRevision(byId, record) {
  let revisions = byId.get(record.id);
  if (!revisions) {
    revisions = new Map();
    byId.set(record.id, revisions);
  }
  revisions.set(record.digest, record);
}

async function loadLocalRevisions(dataDir) {
  const byId = new Map();
  const transcriptsDir = join(dataDir, 'transcripts');
  let entries;
  try {
    entries = await readdir(transcriptsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return byId;
    throw error;
  }

  let count = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !LOCAL_HASH.test(entry.name)) continue;
    try {
      const record = parseRecord(await readFile(join(transcriptsDir, entry.name), 'utf8'));
      if (`${sha256(record.id)}.json` !== entry.name) continue;
      addRevision(byId, record);
      count += 1;
    } catch {
      // A damaged local file is not synced and does not block other records.
    }
  }

  const archiveRoot = join(transcriptsDir, 'archive');
  let archiveDirs = [];
  try {
    archiveDirs = await readdir(archiveRoot, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const directory of archiveDirs) {
    if (!directory.isDirectory() || !ARCHIVE_DIR.test(directory.name)) continue;
    const directoryPath = join(archiveRoot, directory.name);
    let files = [];
    try {
      files = await readdir(directoryPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      const match = file.isFile() ? DIGEST_NAME.exec(file.name) : null;
      if (!match) continue;
      try {
        const record = parseRecord(await readFile(join(directoryPath, file.name), 'utf8'));
        if (record.digest !== match[1]) continue;
        if (sha256(record.id) !== directory.name) continue;
        addRevision(byId, record);
        count += 1;
      } catch {
        // Ignore damaged archive entries.
      }
    }
  }

  if (count > MAX_LOCAL_REVISIONS) throw new Error('The local transcript archive is too large to sync.');
  return byId;
}

async function readSettings(dataDir) {
  const file = join(dataDir, 'webdav.json');
  const raw = await readTextIfExists(file);
  if (raw === null) {
    return {
      version: SETTINGS_VERSION,
      url: '',
      username: '',
      enabled: false,
      password: null,
      audioSyncProfile: AUDIO_SYNC_OFF,
    };
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('The WebDAV settings file is corrupted.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('The WebDAV settings file is corrupted.');
  }
  const url = typeof data.url === 'string' ? normalizeCollectionUrl(data.url) : '';
  const username = typeof data.username === 'string' ? data.username : '';
  const enabled = data.enabled === true;
  const password = typeof data.password === 'string' && data.password.length > 0
    ? data.password
    : null;
  // Older settings files have no profile; an unknown value degrades to off
  // rather than blocking the settings file or uploading unexpectedly.
  const audioSyncProfile = typeof data.audioSyncProfile === 'string' &&
    AUDIO_PROFILES.has(data.audioSyncProfile)
    ? data.audioSyncProfile
    : AUDIO_SYNC_OFF;
  return { version: SETTINGS_VERSION, url, username, enabled, password, audioSyncProfile };
}

function publicSettings(settings) {
  const base = {
    url: settings.url,
    username: settings.username,
    hasPassword: Boolean(settings.password),
    enabled: settings.enabled,
  };
  // Omitted while off so the historical result shape stays byte-identical.
  if (settings.audioSyncProfile !== AUDIO_SYNC_OFF) {
    return { ...base, audioSyncProfile: settings.audioSyncProfile };
  }
  return base;
}

function requireSafeStorage(safeStorage) {
  if (!safeStorage || typeof safeStorage.encryptString !== 'function' ||
      typeof safeStorage.decryptString !== 'function') {
    throw new Error('Operating-system credential protection is unavailable.');
  }
  if (typeof safeStorage.isEncryptionAvailable === 'function' && !safeStorage.isEncryptionAvailable()) {
    throw new Error('Operating-system credential protection is unavailable.');
  }
}

function encryptPassword(safeStorage, password) {
  requireSafeStorage(safeStorage);
  let encrypted;
  try {
    encrypted = safeStorage.encryptString(password);
  } catch {
    throw new Error('The WebDAV password could not be encrypted.');
  }
  if (!Buffer.isBuffer(encrypted) && !(encrypted instanceof Uint8Array)) {
    throw new Error('Operating-system credential protection returned an invalid result.');
  }
  return Buffer.from(encrypted).toString('base64');
}

function decryptPassword(safeStorage, settings) {
  if (!settings.password) return '';
  requireSafeStorage(safeStorage);
  try {
    const decrypted = safeStorage.decryptString(Buffer.from(settings.password, 'base64'));
    if (typeof decrypted !== 'string') throw new Error('invalid');
    return decrypted;
  } catch {
    throw new Error('The stored WebDAV password could not be decrypted.');
  }
}

function authHeaderFor(settings, safeStorage) {
  if (!settings.username && !settings.password) return null;
  const password = decryptPassword(safeStorage, settings);
  return `Basic ${Buffer.from(`${settings.username}:${password}`, 'utf8').toString('base64')}`;
}

function statusError(method, status) {
  if (status === 401 || status === 403) {
    return new Error(`WebDAV authentication failed (HTTP ${status}).`);
  }
  return new Error(`WebDAV ${method} failed (HTTP ${status}).`);
}

async function discard(response) {
  try {
    await response.body?.cancel();
  } catch {
    // The response is already unusable; there is nothing to recover.
  }
}

async function readLimited(response, limit) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await discard(response);
    const error = new Error('The WebDAV response is too large.');
    error.code = 'ERR_REMOTE_TOO_LARGE';
    throw error;
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        const error = new Error('The WebDAV response is too large.');
        error.code = 'ERR_REMOTE_TOO_LARGE';
        throw error;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    if (total > limit) await reader.cancel().catch(() => undefined);
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total);
}

async function davFetch(origin, inputUrl, {
  method = 'GET', headers = {}, body, auth, timeoutMs = REQUEST_TIMEOUT_MS, signal,
}) {
  let current = new URL(inputUrl);
  if (current.origin !== origin) throw new Error('Refusing a WebDAV request outside its origin.');

  for (let redirects = 0; ; redirects += 1) {
    const requestHeaders = { 'User-Agent': 'ecoute-transcripts/1', ...headers };
    if (auth) requestHeaders.Authorization = auth;

    const timeout = AbortSignal.timeout(timeoutMs);
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;

    let response;
    try {
      response = await fetch(current, {
        method,
        headers: requestHeaders,
        body,
        redirect: 'manual',
        signal: abort,
      });
    } catch (error) {
      if (signal?.aborted) throw audioCancelledError();
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new Error('WebDAV request timed out.');
      }
      throw new Error('WebDAV request failed.');
    }

    if (![301, 302, 303, 307, 308].includes(response.status)) return response;

    const location = response.headers.get('location');
    await discard(response);
    if (!location) throw new Error('WebDAV redirect had no destination.');
    if (!['GET', 'HEAD', 'PROPFIND'].includes(method) || response.status === 303) {
      throw new Error('WebDAV request redirected unexpectedly.');
    }
    if (redirects >= MAX_REDIRECTS) throw new Error('Too many WebDAV redirects.');

    const next = new URL(location, current);
    if (next.origin !== origin) {
      // Do not follow: Authorization is intentionally never sent cross-origin.
      throw new Error('Refusing a cross-origin WebDAV redirect.');
    }
    current = next;
  }
}

// Streams a verified audio blob into `sink` (or nowhere, when null). Nothing is
// accepted until the declared, received and expected byte counts and the
// SHA-256 all agree, so a truncated or tampered transfer always fails.
async function streamAudioBlob(response, source, signal, sink) {
  const declaredRaw = response.headers.get('content-length');
  if (declaredRaw !== null) {
    const declared = Number(declaredRaw);
    if (!Number.isFinite(declared) || declared !== source.size) {
      await discard(response);
      throw new Error('The WebDAV audio blob does not match the manifest size.');
    }
  }
  const reader = response.body?.getReader();
  const hash = createHash('sha256');
  let total = 0;
  let failed = true;
  try {
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        total += chunk.length;
        if (total > source.size) {
          throw new Error('The WebDAV audio blob is larger than its manifest.');
        }
        hash.update(chunk);
        if (sink) await sink(chunk, total - chunk.length);
      }
    }
    failed = false;
  } catch (error) {
    if (signal?.aborted) throw audioCancelledError();
    throw error;
  } finally {
    if (failed) await reader?.cancel?.().catch(() => undefined);
    reader?.releaseLock?.();
  }
  if (total !== source.size) throw new Error('The WebDAV audio blob is incomplete.');
  if (hash.digest('hex') !== source.sha256) {
    throw new Error('The WebDAV audio blob failed its SHA-256 check.');
  }
}

// A missing blob is distinguishable from a verification failure so a manual
// restore can heal it from exact local bytes without retrying other errors.
function audioBlobMissingError() {
  const error = new Error('The WebDAV audio blob is missing.');
  error.code = 'ERR_AUDIO_BLOB_MISSING';
  return error;
}

// Confirms that this account can serve exactly these bytes before a manifest
// points at them. A HEAD with the expected length is enough; a server that
// rejects HEAD (or reports no length) gets one bounded GET whose SHA-256 is
// checked instead. A missing blob always fails.
async function verifyRemoteAudioBlob(folderUrl, origin, auth, source, signal) {
  const target = new URL(`${source.sha256}${AUDIO_BLOB_EXT}`, folderUrl);
  const head = await davFetch(origin, target, {
    method: 'HEAD', auth, signal, timeoutMs: AUDIO_PROBE_TIMEOUT_MS,
  });
  const headStatus = head.status;
  if (headStatus === 200 || headStatus === 204) {
    const raw = head.headers.get('content-length');
    const declared = raw === null ? null : Number(raw);
    await discard(head);
    if (declared !== null && Number.isFinite(declared)) {
      if (declared !== source.size) {
        throw new Error('The WebDAV audio blob does not match the manifest size.');
      }
      return;
    }
  } else if (headStatus === 404) {
    await discard(head);
    throw audioBlobMissingError();
  } else if (headStatus !== 405 && headStatus !== 501) {
    await discard(head);
    throw statusError('HEAD', headStatus);
  } else {
    await discard(head);
  }

  const response = await davFetch(origin, target, {
    method: 'GET', auth, signal, timeoutMs: AUDIO_BLOB_TIMEOUT_MS,
  });
  if (response.status === 404) {
    await discard(response);
    throw audioBlobMissingError();
  }
  if (response.status !== 200) {
    const error = statusError('GET', response.status);
    await discard(response);
    throw error;
  }
  await streamAudioBlob(response, source, signal, null);
}

async function hashAudioFile(filePath, expectedSha256, expectedSize) {
  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('The audio source file is missing.');
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('The audio source is not a regular file.');
    if (stat.size > MAX_AUDIO_BLOB_BYTES) throw new Error('The audio file is too large to sync.');
    if (stat.size !== expectedSize) {
      throw new Error('The audio file size does not match the expected size.');
    }
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(AUDIO_HASH_CHUNK_BYTES);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    if (position !== stat.size) throw new Error('The audio file changed while it was being read.');
    if (hash.digest('hex') !== expectedSha256) {
      throw new Error('The audio file does not match its SHA-256.');
    }
  } finally {
    await handle.close();
  }
}

// Uploads the immutable blob by streaming it from disk: `openAsBlob` keeps the
// bytes out of memory and the explicit Content-Length lets the server size the
// body without buffering. The blob name is its SHA-256, so a 412 is success.
async function putAudioBlob(folderUrl, origin, auth, sha256, filePath, size, signal) {
  const blob = await openAsBlob(filePath, { type: AUDIO_MIME });
  const target = new URL(`${sha256}${AUDIO_BLOB_EXT}`, folderUrl);
  const response = await davFetch(origin, target, {
    method: 'PUT',
    headers: {
      'Content-Type': AUDIO_MIME,
      'Content-Length': String(size),
      'If-None-Match': '*',
    },
    body: blob,
    auth,
    signal,
    timeoutMs: AUDIO_BLOB_TIMEOUT_MS,
  });
  const status = response.status;
  await discard(response);
  if (status === 412) return false;
  if (status === 200 || status === 201 || status === 204) return true;
  throw statusError('PUT', status);
}

function propfindResponse(xml) {
  let document;
  try {
    document = xmlParser.parse(xml);
  } catch {
    throw new Error('WebDAV returned an invalid PROPFIND response.');
  }
  const multistatus = document?.multistatus;
  if (!multistatus || typeof multistatus !== 'object') {
    throw new Error('WebDAV returned an invalid PROPFIND response.');
  }
  return asArray(multistatus.response);
}

function responseProperties(response) {
  const propstats = asArray(response?.propstat);
  for (const propstat of propstats) {
    const status = typeof propstat?.status === 'string' ? propstat.status : '';
    if (status && !/\s200\b/.test(status)) continue;
    if (propstat?.prop && typeof propstat.prop === 'object') return propstat.prop;
  }
  if (response?.prop && typeof response.prop === 'object') return response.prop;
  return null;
}

function listRemoteRecords(xml, folderUrl, origin, tooManyMessage) {
  const files = new Map();
  const folderPath = folderUrl.pathname;
  for (const response of propfindResponse(xml)) {
    const href = response?.href;
    if (typeof href !== 'string' || !href) continue;
    let target;
    try {
      target = new URL(href, folderUrl);
    } catch {
      continue;
    }
    if (target.origin !== origin || !target.pathname.startsWith(folderPath)) continue;
    const relative = target.pathname.slice(folderPath.length);
    if (!relative || relative.includes('/')) continue;
    let name;
    try {
      name = decodeURIComponent(relative);
    } catch {
      continue;
    }
    const match = DIGEST_NAME.exec(name);
    if (!match) continue;
    const props = responseProperties(response);
    if (props?.resourcetype && typeof props.resourcetype === 'object' &&
        Object.prototype.hasOwnProperty.call(props.resourcetype, 'collection')) {
      continue;
    }
    const declared = Number(props?.getcontentlength);
    const size = Number.isFinite(declared) && declared >= 0 ? declared : 0;
    const digest = match[1];
    const previous = files.get(digest);
    if (!previous || size < previous.size) files.set(digest, { digest, size });
    if (files.size > MAX_REMOTE_ENTRIES) {
      throw new Error(tooManyMessage ?? 'The WebDAV folder contains too many records.');
    }
  }
  return files;
}

async function propfind(folderUrl, depth, origin, auth, signal) {
  return davFetch(origin, folderUrl, {
    method: 'PROPFIND',
    headers: { Depth: String(depth), 'Content-Type': 'application/xml; charset=utf-8' },
    body: PROPFIND_BODY,
    auth,
    signal,
  });
}

async function ensureCollection(folderUrl, origin, auth, signal) {
  const check = await propfind(folderUrl, 0, origin, auth, signal);
  if (check.status === 207 || check.status === 200) {
    await discard(check);
    return;
  }
  if (check.status !== 404) {
    const status = check.status;
    await discard(check);
    throw statusError('PROPFIND', status);
  }
  await discard(check);

  const made = await davFetch(origin, folderUrl, { method: 'MKCOL', auth, signal });
  if (made.status === 201 || made.status === 200 || made.status === 204 || made.status === 405) {
    await discard(made);
    return;
  }
  const status = made.status;
  await discard(made);
  throw statusError('MKCOL', status);
}

// A missing folder is an empty listing here: audio folders are created only by
// an upload, so reading them must not create anything.
async function collectionListing(folderUrl, origin, auth, tooManyMessage, signal) {
  const response = await propfind(folderUrl, 1, origin, auth, signal);
  if (response.status === 404) {
    await discard(response);
    return null;
  }
  if (response.status !== 207 && response.status !== 200) {
    const status = response.status;
    await discard(response);
    throw statusError('PROPFIND', status);
  }
  let xml;
  try {
    xml = (await readLimited(response, MAX_XML_BYTES)).toString('utf8');
  } catch (error) {
    if (error.code === 'ERR_REMOTE_TOO_LARGE') {
      throw new Error('The WebDAV folder listing is too large.');
    }
    throw error;
  }
  return listRemoteRecords(xml, folderUrl, origin, tooManyMessage);
}

async function listCollection(folderUrl, origin, auth, tooManyMessage = 'The WebDAV folder contains too many records.') {
  const listing = await collectionListing(folderUrl, origin, auth, tooManyMessage);
  if (!listing) throw statusError('PROPFIND', 404);
  return listing;
}

async function putContent(folderUrl, origin, auth, digest, body, limit, tooLargeMessage) {
  if (byteLength(body) > limit) throw new Error(tooLargeMessage);
  const target = new URL(`${digest}.json`, folderUrl);
  const response = await davFetch(origin, target, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'If-None-Match': '*' },
    body,
    auth,
  });
  const status = response.status;
  await discard(response);
  // 412 means the immutable name already exists; its content is authoritative.
  if (status === 412) return false;
  if (status === 200 || status === 201 || status === 204) return true;
  throw statusError('PUT', status);
}

async function putRecord(folderUrl, origin, auth, record) {
  return putContent(
    folderUrl,
    origin,
    auth,
    record.digest,
    serializeRecord(record),
    MAX_RECORD_BYTES,
    'The transcript record is too large to sync.',
  );
}

async function getContent(folderUrl, origin, auth, digest, size, budget, limit, strict = false, signal) {
  if (size > limit) return null;
  if (budget.remaining <= 0) {
    if (strict) throw activityHistoryError();
    return null;
  }
  const target = new URL(`${digest}.json`, folderUrl);
  const response = await davFetch(origin, target, { method: 'GET', auth, signal });
  if (response.status === 404) {
    await discard(response);
    return null;
  }
  if (response.status !== 200) {
    const status = response.status;
    await discard(response);
    throw statusError('GET', status);
  }

  let buffer;
  try {
    buffer = await readLimited(response, Math.min(limit, budget.remaining));
  } catch (error) {
    if (error.code === 'ERR_REMOTE_TOO_LARGE') {
      if (strict) throw activityHistoryError();
      return null;
    }
    throw error;
  }
  if (buffer.length > budget.remaining) {
    if (strict) throw activityHistoryError();
    return null;
  }
  budget.remaining -= buffer.length;
  return buffer;
}

async function getRemoteRecord(folderUrl, origin, auth, digest, size, budget, signal) {
  const buffer = await getContent(
    folderUrl, origin, auth, digest, size, budget, MAX_RECORD_BYTES, false, signal,
  );
  if (!buffer) return null;
  try {
    const record = parseRecord(buffer.toString('utf8'));
    return record.digest === digest ? record : null;
  } catch {
    // A malformed or mismatched remote record is ignored, never executed.
    return null;
  }
}

async function getRemoteActivityBatch(folderUrl, origin, auth, digest, size, budget, kind) {
  const limits = activityCategoryLimits(kind);
  if (size > limits.maxBatchBytes) return null;
  if (size > budget.remaining) throw activityHistoryError();
  const buffer = await getContent(
    folderUrl,
    origin,
    auth,
    digest,
    size,
    budget,
    limits.maxBatchBytes,
    true,
  );
  if (!buffer) return null;
  try {
    const batch = parseActivityBatch(buffer.toString('utf8'), kind);
    return batch.digest === digest ? batch : null;
  } catch {
    // A malformed remote batch is ignored; valid batches still merge.
    return null;
  }
}

// Re-read a batch whose listed name already exists (PUT 412) and only trust
// it when the bytes parse, digest-check and match the requested digest.
async function readVerifiedActivityBatch(folderUrl, origin, auth, digest, budget, kind) {
  const limits = activityCategoryLimits(kind);
  const buffer = await getContent(
    folderUrl,
    origin,
    auth,
    digest,
    limits.maxBatchBytes,
    budget,
    limits.maxBatchBytes,
    true,
  );
  if (!buffer) return null;
  try {
    const batch = parseActivityBatch(buffer.toString('utf8'), kind);
    return batch.digest === digest ? batch : null;
  } catch {
    return null;
  }
}

// Best-effort compaction for the listening-history folder only. A whole batch
// is removed only when every record in it is strictly older (by updatedAt)
// than a winner that this sync verified or uploaded. Equal revisions
// (including duplicates) are always kept, and a batch that contains its own
// winning row can never qualify, so a deterministic tie destroys nothing.
// DELETE failures, unsupported servers and 404s are ignored; uploads have
// already succeeded and must not be undone.
async function compactListeningHistory(folderUrl, origin, auth, batches, winners, confirmedIds) {
  const winnersByKey = new Map(winners.map(record => [record.key, record]));
  const obsolete = [...batches]
    .sort((a, b) => (a.digest < b.digest ? -1 : a.digest > b.digest ? 1 : 0))
    .filter(batch => batch.records.every(record => {
      const winner = winnersByKey.get(record.key);
      if (!winner || winner.updatedAt <= record.updatedAt) return false;
      return confirmedIds.has(activityRecordId(winner));
    }))
    .slice(0, MAX_LISTENING_HISTORY_COMPACTIONS);
  if (!obsolete.length) return 0;

  // Attempts run concurrently and share one short deadline, so a server that
  // hangs on DELETE cannot multiply the request timeout by the batch count.
  const deadline = Date.now() + HISTORY_COMPACTION_BUDGET_MS;
  let deleted = 0;
  let next = 0;
  const worker = async () => {
    for (;;) {
      if (Date.now() >= deadline) return;
      const index = next;
      next += 1;
      if (index >= obsolete.length) return;
      try {
        const target = new URL(`${obsolete[index].digest}.json`, folderUrl);
        const response = await davFetch(origin, target, {
          method: 'DELETE',
          auth,
          timeoutMs: HISTORY_COMPACTION_TIMEOUT_MS,
        });
        const status = response.status;
        await discard(response);
        if (status === 200 || status === 202 || status === 204 || status === 404) deleted += 1;
      } catch {
        // Servers without DELETE still sync; compaction is an optimisation.
      }
    }
  };
  await Promise.all(Array.from(
    { length: Math.min(HISTORY_COMPACTION_CONCURRENCY, obsolete.length) },
    worker,
  ));
  return deleted;
}

// The renderer keeps the 2000 most recent snapshots, so returning more would
// only bloat the IPC/merge result. Merge still considered every key above.
function recentListeningHistory(winners) {
  const sorted = [...winners].sort((a, b) => {
    const left = Date.parse(a.value?.lastPlayedAt) || 0;
    const right = Date.parse(b.value?.lastPlayedAt) || 0;
    if (left !== right) return right - left;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  return sorted.slice(0, MAX_LISTENING_HISTORY_RECORDS);
}

export function createTranscriptLibrary({ dataDir, safeStorage } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new TypeError('dataDir must be a non-empty string.');
  }
  const root = dataDir;
  const runExclusive = createMutex();

  async function getTranscript(id) {
    validateId(id);
    const record = await readCurrentRecord(root, id);
    return record ? publicRecord(record) : null;
  }

  async function saveTranscript(input, options) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('saveTranscript expects an object.');
    }
    if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) {
      throw new TypeError('saveTranscript options must be an object.');
    }
    const beforeWrite = options?.beforeWrite;
    if (beforeWrite !== undefined && typeof beforeWrite !== 'function') {
      throw new TypeError('beforeWrite must be a function.');
    }
    const id = validateId(input.id);
    return runExclusive(async () => {
      const previous = await readCurrentRecord(root, id).catch(() => null);
      const record = makeRecord({
        id,
        title: input.title,
        source: input.source,
        text: input.text,
        translation: input.translation,
        savedAt: nextSavedAt(previous?.savedAt),
      });
      const saved = publicRecord(record);
      // The caller pairs the exact recording with the revision it is about to
      // publish. A throw here leaves the previous record (if any) untouched.
      if (beforeWrite) await beforeWrite(saved);
      if (previous && previous.digest !== record.digest) await archiveRecord(root, previous);
      await writeFileAtomic(currentPath(root, record.id), serializeRecord(record));
      return saved;
    });
  }

  // Manual edit of a confirmed record. `revision` is the opaque digest the
  // editor opened, so a stale editor cannot silently replace a newer revision.
  // Omitted `text`/`translation` keep the current field; `translation: null`
  // removes it and turns the record back into a French-only v1 record.
  async function updateTranscript(input, options) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('updateTranscript expects an object.');
    }
    if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) {
      throw new TypeError('updateTranscript options must be an object.');
    }
    const beforeWrite = options?.beforeWrite;
    if (beforeWrite !== undefined && typeof beforeWrite !== 'function') {
      throw new TypeError('beforeWrite must be a function.');
    }
    const id = validateId(input.id);
    if (typeof input.revision !== 'string' || !/^[0-9a-f]{64}$/.test(input.revision)) {
      throw new Error('修改字幕需要提供当前版本号（revision）。');
    }
    const has = key => Object.prototype.hasOwnProperty.call(input, key);
    const hasText = has('text');
    const hasTranslation = has('translation');
    // Both fields may be omitted: that is a no-op that keeps the revision.
    // Reject invalid payloads before the mutex and before touching disk.
    const text = hasText ? assertString(input.text, 'Transcript text', MAX_TEXT_BYTES) : undefined;
    if (hasText && !text.trim()) {
      // Reading a historical v1 record with blank text still works; only a new
      // manual edit must keep a real French transcript.
      throw new Error('法语字幕不能为空。');
    }
    const translation = hasTranslation
      ? (input.translation === null ? null : canonicalTranslation(input.translation))
      : undefined;

    return runExclusive(async () => {
      const current = await readCurrentRecord(root, id);
      if (!current) throw new Error('这段字幕还没有保存，无法修改。');
      if (current.digest !== input.revision) {
        throw new Error('这段字幕已被重新保存或同步更新，请重新打开后再修改。');
      }

      const nextText = hasText ? text : current.text;
      // A carried translation was aligned to the previous French text, so a
      // French edit flags it for review. A supplied translation keeps the
      // reviewer's own needsReview value, including an explicit false.
      const nextTranslation = hasTranslation
        ? translation
        : carriedTranslation(current.translation ?? null, nextText !== current.text);
      if (nextText === current.text && sameTranslation(nextTranslation, current.translation ?? null)) {
        // Nothing changed: keep the revision the caller already holds.
        return publicRecord(current);
      }

      const record = makeRecord({
        id: current.id,
        title: current.title,
        source: current.source,
        text: nextText,
        translation: nextTranslation,
        savedAt: nextSavedAt(current.savedAt),
      });
      const previousPublic = publicRecord(current);
      const nextPublic = publicRecord(record);
      // The caller pairs side data (the exact audio) with the revision before
      // it is committed; a throw here leaves the previous revision untouched.
      if (beforeWrite) await beforeWrite(previousPublic, nextPublic);
      await archiveRecord(root, current);
      await writeFileAtomic(currentPath(root, record.id), serializeRecord(record));
      return nextPublic;
    });
  }

  async function listCurrentTranscripts() {
    return readCurrentTranscripts(root);
  }

  // Current plus every retained archive revision, optionally for one episode.
  // Audio inventory uses this to group cloud sidecars that belong to text this
  // device already holds; it never touches the network or the remote archive.
  async function listTranscriptRevisions(id) {
    const wanted = id === undefined ? null : validateId(id);
    const byId = await loadLocalRevisions(root);
    const records = [];
    for (const [recordId, revisions] of byId) {
      if (wanted !== null && recordId !== wanted) continue;
      for (const record of revisions.values()) records.push(publicRecord(record));
    }
    records.sort((a, b) => {
      if (a.id !== b.id) return a.id < b.id ? -1 : 1;
      const time = Date.parse(b.savedAt) - Date.parse(a.savedAt);
      if (time !== 0) return time;
      return a.revision < b.revision ? 1 : a.revision > b.revision ? -1 : 0;
    });
    return records;
  }

  async function getWebdavSettings() {
    return publicSettings(await readSettings(root));
  }

  async function setWebdavSettings(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('setWebdavSettings expects an object.');
    }
    return runExclusive(async () => {
      const current = await readSettings(root);
      const has = key => Object.prototype.hasOwnProperty.call(input, key);

      const url = has('url') ? normalizeCollectionUrl(input.url) : current.url;
      const username = has('username')
        ? assertString(input.username, 'WebDAV username', 1024)
        : current.username;
      const enabled = has('enabled') ? input.enabled : current.enabled;
      if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean.');
      if (enabled && !url) throw new Error('WebDAV cannot be enabled without a URL.');
      const audioSyncProfile = has('audioSyncProfile') && input.audioSyncProfile !== undefined
        ? validateAudioSyncProfile(input.audioSyncProfile)
        : current.audioSyncProfile;

      const serverChanged = url !== current.url || username !== current.username;
      let password = current.password;

      if (has('password') && input.password !== undefined) {
        if (input.password === null) {
          password = null;
        } else if (typeof input.password !== 'string') {
          throw new TypeError('password must be a string or null.');
        } else if (input.password.trim() === '') {
          password = null;
        } else {
          password = encryptPassword(safeStorage, input.password);
        }
      } else if (serverChanged) {
        // Never carry a credential to another server or account.
        password = null;
      }

      const next = { version: SETTINGS_VERSION, url, username, enabled, password, audioSyncProfile };
      await writeFileAtomic(
        join(root, 'webdav.json'),
        JSON.stringify(next),
      );
      return publicSettings(next);
    });
  }

  async function testWebdav() {
    const settings = await readSettings(root);
    if (!settings.url) throw new Error('WebDAV is not configured.');
    const auth = authHeaderFor(settings, safeStorage);
    const origin = new URL(settings.url).origin;
    const response = await propfind(new URL(settings.url), 0, origin, auth);
    if (response.status === 207 || response.status === 200) {
      await discard(response);
      return { connected: true };
    }
    const status = response.status;
    await discard(response);
    throw statusError('PROPFIND', status);
  }

  async function syncActivityCategory(kind, folderName, appUrl, origin, auth, localRecords, budget, cachePrefix) {
    const limits = activityCategoryLimits(kind);
    const isHistory = kind === 'listeningHistory';
    const folderUrl = new URL(folderName, appUrl);
    await ensureCollection(folderUrl, origin, auth);
    const listing = await listCollection(
      folderUrl,
      origin,
      auth,
      `The WebDAV ${kind} folder contains too many change batches.`,
    );

    const batches = [];
    const verifiedDigests = new Set();
    const confirmedIds = new Set();
    let remoteRecordCount = 0;
    for (const [digest, meta] of listing) {
      const cacheKey = `${cachePrefix}\u0000${kind}\u0000${digest}`;
      let batch = activityBatchCache.get(cacheKey);
      if (!batch) {
        batch = await getRemoteActivityBatch(
          folderUrl, origin, auth, digest, meta.size, budget, kind,
        );
        if (batch) rememberActivityBatch(cacheKey, batch);
      }
      if (!batch) continue;
      remoteRecordCount += batch.records.length;
      if (remoteRecordCount > limits.maxTotalRecords) throw activityHistoryError();
      batches.push(batch);
      verifiedDigests.add(batch.digest);
      for (const record of batch.records) confirmedIds.add(activityRecordId(record));
    }

    const { winners, outgoing } = mergeActivity(localRecords, batches);
    // History must never acknowledge a winner whose batch was only assumed
    // from the listing. A listed digest is uploaded over unless it was parsed
    // in full; a 412 then requires a validated GET of the existing bytes.
    // A digest match proves that GET returned exactly the outgoing batch.
    for (const batch of buildActivityBatches(kind, outgoing)) {
      const listed = listing.has(batch.digest);
      if (isHistory ? verifiedDigests.has(batch.digest) : listed) continue;
      const uploaded = await putContent(
        folderUrl,
        origin,
        auth,
        batch.digest,
        batch.body,
        limits.maxBatchBytes,
        `The ${kind} change batch is too large to sync.`,
      );
      if (uploaded) {
        for (const record of batch.records) confirmedIds.add(activityRecordId(record));
        continue;
      }
      // 412 means the immutable name already existed. For the legacy
      // categories its content is authoritative; history proves it first.
      if (!isHistory) continue;
      const confirmed = await readVerifiedActivityBatch(
        folderUrl, origin, auth, batch.digest, budget, kind,
      );
      if (!confirmed) {
        throw new Error(
          'The WebDAV listening-history batch could not be verified; the sync was not completed.',
        );
      }
      for (const record of batch.records) confirmedIds.add(activityRecordId(record));
    }

    if (isHistory) {
      // Only reached when every upload above succeeded. A failed upload
      // throws first, so nothing is ever deleted after a failed write.
      await compactListeningHistory(
        folderUrl, origin, auth, batches, winners, confirmedIds,
      );
      return recentListeningHistory(winners);
    }
    return winners;
  }

  async function syncTranscripts(activity) {
    // Validate the optional activity payload before touching the network.
    const localActivity = activity === undefined || activity === null
      ? null
      : normalizeActivity(activity);

    return runExclusive(async () => {
      const settings = await readSettings(root);
      if (!settings.url) throw new Error('WebDAV is not configured.');
      // `enabled` is a UI/parent preference. An explicit sync call is still
      // honoured; the parent decides when to offer or trigger it.

      const auth = authHeaderFor(settings, safeStorage);
      const rootUrl = new URL(settings.url);
      const origin = rootUrl.origin;
      const appUrl = new URL(APP_FOLDER, rootUrl);
      if (appUrl.origin !== origin) throw new Error('Invalid WebDAV collection URL.');

      // Cache parsed batches per configured collection and account identity.
      // Only a digest of the authorization header is retained, never plaintext.
      const cachePrefix = JSON.stringify([settings.url, settings.username, sha256(auth ?? '')]);

      // Create the application collection first, then only the subcollections
      // this call can use. The legacy transcript folder is never touched.
      await ensureCollection(appUrl, origin, auth);
      const folderUrl = new URL(TRANSCRIPTS_FOLDER, appUrl);
      await ensureCollection(folderUrl, origin, auth);

      const local = await loadLocalRevisions(root);
      const listing = await listCollection(folderUrl, origin, auth);

      const localByDigest = new Map();
      const initialLocalDigests = new Map();
      for (const [id, revisions] of local) {
        initialLocalDigests.set(id, new Set(revisions.keys()));
        for (const [digest, record] of revisions) localByDigest.set(digest, record);
      }

      const remoteInitialDigests = new Set(listing.keys());
      let uploaded = 0;
      for (const revisions of local.values()) {
        for (const record of revisions.values()) {
          if (remoteInitialDigests.has(record.digest)) continue;
          const didUpload = await putRecord(folderUrl, origin, auth, record);
          if (didUpload) uploaded += 1;
        }
      }

      const combined = new Map();
      for (const revisions of local.values()) {
        for (const record of revisions.values()) addRevision(combined, record);
      }

      // Download every remote revision that is not already local, including
      // historical revisions, so the archive is complete on both sides.
      const budget = { remaining: MAX_TOTAL_DOWNLOAD_BYTES };
      const remoteInitialRecords = new Map();
      let downloaded = 0;
      for (const [digest, meta] of listing) {
        let record = localByDigest.get(digest);
        if (!record) {
          record = await getRemoteRecord(folderUrl, origin, auth, digest, meta.size, budget);
          if (!record) continue;
          addRevision(combined, record);
          localByDigest.set(digest, record);
          downloaded += 1;
        }
        remoteInitialRecords.set(digest, record);
      }

      let conflicts = 0;
      const ids = new Set([...initialLocalDigests.keys(), ...combined.keys()]);
      const remoteByLocalId = new Map();
      for (const [digest, record] of remoteInitialRecords) {
        let set = remoteByLocalId.get(record.id);
        if (!set) {
          set = new Set();
          remoteByLocalId.set(record.id, set);
        }
        set.add(digest);
      }
      for (const id of ids) {
        const localDigests = initialLocalDigests.get(id) ?? new Set();
        const remoteDigests = remoteByLocalId.get(id) ?? new Set();
        const localOnly = [...localDigests].some(digest => !remoteDigests.has(digest));
        const remoteOnly = [...remoteDigests].some(digest => !localDigests.has(digest));
        if (localOnly && remoteOnly) conflicts += 1;
      }

      // Deterministic winner per id; preserve every other revision.
      for (const revisions of combined.values()) {
        const records = [...revisions.values()];
        let winner = records[0];
        for (const record of records.slice(1)) {
          if (compareRecords(record, winner) > 0) winner = record;
        }
        for (const record of records) {
          if (record.digest !== winner.digest) await archiveRecord(root, record);
        }

        const file = currentPath(root, winner.id);
        const current = await readCurrentRecord(root, winner.id).catch(() => null);
        if (!current || current.digest !== winner.digest) {
          if (current && current.digest !== winner.digest) await archiveRecord(root, current);
          await writeFileAtomic(file, serializeRecord(winner));
        }
      }

      const result = { uploaded, downloaded, conflicts };
      if (localActivity) {
        const activityBudget = { remaining: MAX_ACTIVITY_TOTAL_DOWNLOAD_BYTES };
        result.activity = {
          checkins: await syncActivityCategory(
            'checkins',
            CHECKINS_FOLDER,
            appUrl,
            origin,
            auth,
            localActivity.checkins,
            activityBudget,
            cachePrefix,
          ),
          subscriptions: await syncActivityCategory(
            'subscriptions',
            SUBSCRIPTIONS_FOLDER,
            appUrl,
            origin,
            auth,
            localActivity.subscriptions,
            activityBudget,
            cachePrefix,
          ),
        };
        if (localActivity.hasListeningHistory) {
          // Separate budget: history metadata can be much larger than the
          // check-in/subscription ledger and must not starve it.
          const historyBudget = { remaining: MAX_LISTENING_HISTORY_TOTAL_DOWNLOAD_BYTES };
          result.activity.listeningHistory = await syncActivityCategory(
            'listeningHistory',
            LISTENING_HISTORY_FOLDER,
            appUrl,
            origin,
            auth,
            localActivity.listeningHistory,
            historyBudget,
            cachePrefix,
          );
        }
      }
      return result;
    });
  }

  // Exact subtitle-paired audio (sidecar category) --------------------------

  // Resolves the configured collection and account once per call, so a settings
  // change mid-operation cannot send credentials to another account.
  async function audioScope() {
    const settings = await readSettings(root);
    if (!settings.url) return null;
    const auth = authHeaderFor(settings, safeStorage);
    const rootUrl = new URL(settings.url);
    const origin = rootUrl.origin;
    const appUrl = new URL(APP_FOLDER, rootUrl);
    if (appUrl.origin !== origin) throw new Error('Invalid WebDAV collection URL.');
    return {
      settings,
      auth,
      origin,
      appUrl,
      transcriptUrl: new URL(TRANSCRIPTS_FOLDER, appUrl),
      manifestUrl: new URL(AUDIO_MANIFEST_FOLDER, appUrl),
      deletionUrl: new URL(AUDIO_DELETION_FOLDER, appUrl),
      blobUrl: new URL(AUDIO_BLOB_FOLDER, appUrl),
    };
  }

  // Reads the exact bytes of one manifest/tombstone slot and its DAV ETag, if
  // the server supplied one. Null is a missing slot; any other transport
  // failure is thrown so a deletion never guesses.
  async function readAudioSidecarResponse(scope, revision, signal) {
    const target = new URL(`${revision}.json`, scope.manifestUrl);
    const response = await davFetch(scope.origin, target, {
      method: 'GET', auth: scope.auth, signal,
    });
    if (response.status === 404) {
      await discard(response);
      return { raw: null, etag: null };
    }
    if (response.status !== 200) {
      const status = response.status;
      await discard(response);
      throw statusError('GET', status);
    }
    const etag = response.headers.get('etag');
    let buffer;
    try {
      buffer = await readLimited(response, MAX_AUDIO_MANIFEST_BYTES);
    } catch (error) {
      if (error.code === 'ERR_REMOTE_TOO_LARGE') {
        const tooLarge = new Error('The WebDAV audio manifest is too large.');
        tooLarge.code = 'ERR_AUDIO_SIDECAR_TOO_LARGE';
        throw tooLarge;
      }
      throw error;
    }
    return { raw: buffer.toString('utf8'), etag };
  }

  async function readAudioSidecarAt(scope, revision, signal) {
    return (await readAudioSidecarResponse(scope, revision, signal)).raw;
  }

  async function readAudioManifestAt(scope, revision, signal) {
    const raw = await readAudioSidecarAt(scope, revision, signal);
    return raw === null ? null : parseAudioManifest(raw, revision);
  }

  // The manifest name is the immutable transcript revision, so the PUT is
  // conditional. A 412 means another device published first: its manifest stays
  // authoritative and is read back, never overwritten.
  async function commitAudioManifest(scope, manifest, signal) {
    const target = new URL(`${manifest.revision}.json`, scope.manifestUrl);
    const response = await davFetch(scope.origin, target, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'If-None-Match': '*' },
      body: serializeAudioManifest(manifest),
      auth: scope.auth,
      signal,
    });
    const status = response.status;
    await discard(response);
    if (status === 200 || status === 201 || status === 204) {
      return { written: true, conflict: false, manifest: publicAudioManifest(manifest) };
    }
    if (status !== 412) throw statusError('PUT', status);
    let existing;
    try {
      existing = await readAudioManifestAt(scope, manifest.revision, signal);
    } catch (error) {
      if (error.code === 'ERR_AUDIO_MANIFEST_INVALID') {
        // Preserve the code: a manual restore must re-read a tombstone/damaged
        // sidecar it found behind the 412 instead of treating it as final.
        const invalid = new Error('The WebDAV audio manifest already exists but is invalid.');
        invalid.code = 'ERR_AUDIO_MANIFEST_INVALID';
        throw invalid;
      }
      throw error;
    }
    if (!existing) {
      // The slot vanished between the 412 and the read. A retriable race, not a
      // permanent failure; the manual restore treats it like a changed slot.
      const raced = new Error('The WebDAV audio manifest changed while it was being read.');
      raced.code = 'ERR_AUDIO_MANIFEST_RACE';
      throw raced;
    }
    const same = existing.sha256 === manifest.sha256 &&
      existing.size === manifest.size &&
      existing.profile === manifest.profile;
    return { written: false, conflict: !same, manifest: publicAudioManifest(existing) };
  }

  // The only write that may replace an immutable revision slot's contents. It
  // runs only after the caller observed a tombstone or damaged bytes. When the
  // DAV server supplied a strong ETag for that read, If-Match makes the
  // replacement conditional; a 412 returns false so the caller re-reads instead
  // of blind-overwriting a live manifest another device just published. A weak
  // ETag (`W/"..."`) is never used because strong comparison would fail, and a
  // server that ignores the header still accepts the PUT, so no support is
  // required.
  async function replaceAudioSidecar(scope, manifest, signal, etag) {
    const target = new URL(`${manifest.revision}.json`, scope.manifestUrl);
    const headers = { 'Content-Type': 'application/json; charset=utf-8' };
    const strongEtag = typeof etag === 'string' && etag.startsWith('"') ? etag : null;
    if (strongEtag) headers['If-Match'] = strongEtag;
    const response = await davFetch(scope.origin, target, {
      method: 'PUT',
      headers,
      body: serializeAudioManifest(manifest),
      auth: scope.auth,
      signal,
    });
    const status = response.status;
    await discard(response);
    if (status === 200 || status === 201 || status === 204) return true;
    if (status === 412 && strongEtag) return false;
    throw statusError('PUT', status);
  }

  // Upload-first path for a slot that is known not to hold a live manifest.
  // The blob PUT is conditional, so existing content-addressed bytes are only
  // verified, never overwritten.
  async function uploadAudioBlob(scope, target, source, signal) {
    const created = await putAudioBlob(
      scope.blobUrl, scope.origin, scope.auth,
      target.sha256, source.filePath, target.size, signal,
    );
    if (created) return;
    await requireRemoteAudioBlob(scope, target, signal);
  }

  // Verify-first path for a manifest that is already live: a repeated manual
  // sync must not PUT the `.ogg` at all, and the UI promises no repeat upload.
  // Only a typed missing blob is healed, and only from exactly matching local
  // bytes; size, hash or transport failures stay visible to the caller.
  async function ensurePublishedAudioBlob(scope, manifest, source, signal) {
    try {
      await requireRemoteAudioBlob(scope, manifest, signal);
      return false;
    } catch (error) {
      if (error.code !== 'ERR_AUDIO_BLOB_MISSING') throw error;
      if (!source || source.sha256 !== manifest.sha256 || source.size !== manifest.size) {
        throw error;
      }
    }
    const created = await putAudioBlob(
      scope.blobUrl, scope.origin, scope.auth,
      manifest.sha256, source.filePath, manifest.size, signal,
    );
    if (created) return true;
    // Another device restored the same immutable blob first; prove it now.
    await requireRemoteAudioBlob(scope, manifest, signal);
    return false;
  }

  // Resolves a slot that was not live before the blob upload: re-read it, then
  // either accept a concurrent live manifest, commit conditionally to a missing
  // slot, or replace an observed tombstone/damaged sidecar. No path overwrites a
  // live manifest without re-reading it first.
  async function restoreAudioSidecar(scope, proposed, source, signal) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { raw, etag } = await readAudioSidecarResponse(scope, proposed.revision, signal);
      const current = raw === null ? null : parseAudioSidecar(raw, proposed.revision);
      if (current?.kind === 'manifest') {
        const manifest = publicAudioManifest(current.manifest);
        const healed = await ensurePublishedAudioBlob(scope, manifest, source, signal);
        return { manifest, written: false, healed };
      }
      if (raw === null) {
        let committed;
        try {
          committed = await commitAudioManifest(scope, proposed, signal);
        } catch (error) {
          // A tombstone or damaged sidecar appeared instead of a live manifest
          // after the 412, or the slot vanished between the 412 and the read.
          // Both are retriable races: re-read and let the next pass decide.
          if (error.code === 'ERR_AUDIO_MANIFEST_INVALID' ||
              error.code === 'ERR_AUDIO_MANIFEST_RACE') {
            continue;
          }
          throw error;
        }
        if (committed.written) {
          return { manifest: committed.manifest, written: true, healed: false };
        }
        const healed = await ensurePublishedAudioBlob(scope, committed.manifest, source, signal);
        return { manifest: committed.manifest, written: false, healed };
      }
      const replaced = await replaceAudioSidecar(scope, proposed, signal, etag);
      if (replaced) return { manifest: proposed, written: true, healed: false };
    }
    throw new Error('The WebDAV audio manifest changed while it was being restored; try again.');
  }

  // Proves that this account can serve the blob before a manifest points at it.
  async function requireRemoteAudioBlob(scope, source, signal) {
    await verifyRemoteAudioBlob(
      scope.blobUrl, scope.origin, scope.auth, source, signal,
    );
  }

  // All remote manifest keys in one listing, for the parent to skip revisions
  // that already carry audio. A missing folder or no configuration is empty.
  async function listTranscriptAudioRevisions(options) {
    const { signal } = audioOptions(options);
    const scope = await audioScope();
    if (!scope) return new Set();
    const listing = await collectionListing(
      scope.manifestUrl,
      scope.origin,
      scope.auth,
      'The WebDAV audio manifest folder contains too many revisions.',
      signal,
    );
    return listing ? new Set(listing.keys()) : new Set();
  }

  // One slot, resolved as exactly one of: live manifest (`deleted: false`),
  // deletion tombstone (`deleted: true`), or nothing/damaged. The historical
  // getTranscriptAudioManifest keeps returning null for tombstones.
  async function getTranscriptAudioRecord(revision, options) {
    const target = validateAudioRevision(revision);
    const { signal } = audioOptions(options);
    const scope = await audioScope();
    if (!scope) return null;
    const raw = await readAudioSidecarAt(scope, target, signal);
    if (raw === null) return null;
    const parsed = parseAudioSidecar(raw, target);
    if (!parsed) return null;
    if (parsed.kind === 'tombstone') return { ...parsed.tombstone };
    return { ...publicAudioManifest(parsed.manifest), deleted: false };
  }

  // Read-only fallback for a device that has not synced the transcript text
  // yet. The revision is the immutable remote file name, so no folder listing
  // or write is needed; a missing or damaged record is simply null.
  async function getRemoteTranscriptRevision(revision, options) {
    const target = validateAudioRevision(revision);
    const { signal } = audioOptions(options);
    const scope = await audioScope();
    if (!scope) return null;
    const record = await getRemoteRecord(
      scope.transcriptUrl,
      scope.origin,
      scope.auth,
      target,
      MAX_RECORD_BYTES,
      { remaining: MAX_RECORD_BYTES },
      signal,
    );
    return record ? publicRecord(record) : null;
  }

  // Stable episode markers in their own folder. The file name is the only
  // authoritative value; the body is a small, deterministic audit record.
  async function listDeletedAudioEpisodes(options) {
    const { signal } = audioOptions(options);
    const scope = await audioScope();
    if (!scope) return new Set();
    const listing = await collectionListing(
      scope.deletionUrl,
      scope.origin,
      scope.auth,
      'The WebDAV audio deletion folder contains too many episodes.',
      signal,
    );
    return listing ? new Set(listing.keys()) : new Set();
  }

  async function isTranscriptAudioDeleted(id, options) {
    const episodeHash = sha256(validateId(id));
    const { signal } = audioOptions(options);
    const scope = await audioScope();
    if (!scope) return false;
    const target = new URL(`${episodeHash}.json`, scope.deletionUrl);
    const response = await davFetch(scope.origin, target, {
      method: 'GET', auth: scope.auth, signal,
    });
    const status = response.status;
    await discard(response);
    if (status === 404) return false;
    if (status === 200 || status === 204) return true;
    throw statusError('GET', status);
  }

  // Null means: not configured, no manifest, or a damaged manifest that must be
  // ignored exactly like a damaged remote record.
  async function getTranscriptAudioManifest(revision, options) {
    const target = validateAudioRevision(revision);
    const { signal } = audioOptions(options);
    const scope = await audioScope();
    if (!scope) return null;
    try {
      const manifest = await readAudioManifestAt(scope, target, signal);
      return manifest ? publicAudioManifest(manifest) : null;
    } catch (error) {
      if (error.code === 'ERR_AUDIO_MANIFEST_INVALID') return null;
      throw error;
    }
  }

  async function uploadTranscriptAudio(revision, input) {
    const targetRevision = validateAudioRevision(revision);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('uploadTranscriptAudio expects an options object.');
    }
    const { signal } = audioOptions({ signal: input.signal });
    const filePath = assertString(input.filePath, 'Audio file path', MAX_AUDIO_PATH_BYTES, {
      allowEmpty: false,
      noControls: true,
    });
    if (typeof input.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.sha256)) {
      throw new Error('The audio SHA-256 is invalid.');
    }
    if (!Number.isSafeInteger(input.size) || input.size <= 0) {
      throw new Error('The audio size is invalid.');
    }
    if (input.size > MAX_AUDIO_BLOB_BYTES) throw new Error('The audio file is too large to sync.');
    const scope = await audioScope();
    if (!scope) throw new Error('WebDAV is not configured.');
    const profile = input.profile === undefined
      ? scope.settings.audioSyncProfile
      : validateAudioSyncProfile(input.profile);
    if (profile === AUDIO_SYNC_OFF) throw new Error('Audio sync is off.');

    // Hash the exact bytes that will be streamed, before any network access.
    await hashAudioFile(filePath, input.sha256, input.size);
    if (signal?.aborted) throw audioCancelledError();

    await ensureCollection(scope.appUrl, scope.origin, scope.auth, signal);
    await ensureCollection(scope.manifestUrl, scope.origin, scope.auth, signal);
    await ensureCollection(scope.blobUrl, scope.origin, scope.auth, signal);

    // Blob first: the manifest may only exist once its audio is addressable.
    const created = await putAudioBlob(
      scope.blobUrl, scope.origin, scope.auth,
      input.sha256, filePath, input.size, signal,
    );
    // A 412 means the content-addressed blob already exists; confirm this
    // account can actually serve it before its manifest is committed.
    if (!created) {
      await requireRemoteAudioBlob(scope, { sha256: input.sha256, size: input.size }, signal);
    }
    const committed = await commitAudioManifest(scope, {
      revision: targetRevision,
      sha256: input.sha256,
      size: input.size,
      profile,
    }, signal);
    return {
      uploaded: committed.written,
      conflict: committed.conflict,
      manifest: committed.manifest,
    };
  }

  // Explicit manual upload of one saved revision. `record` is the coordinator's
  // trusted public record and must match its revision. The profile travels with
  // the request, so this works while audio sync is off; `expectedSettings` binds
  // every request to the account whose inventory the user acted on. A tombstone
  // is replaceable here and only here; an intact live manifest stays
  // authoritative.
  async function uploadPodcastAudio(record, options) {
    const stored = audioUploadRecord(record);
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('uploadPodcastAudio options must be an object.');
    }
    const { signal } = audioOptions(options);
    const episodeId = options.episodeId === undefined
      ? stored.id
      : validateId(options.episodeId);
    const profile = validateManualAudioProfile(options.profile);
    const filePath = assertString(options.filePath, 'Audio file path', MAX_AUDIO_PATH_BYTES, {
      allowEmpty: false,
      noControls: true,
    });
    if (typeof options.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(options.sha256)) {
      throw new Error('The audio SHA-256 is invalid.');
    }
    if (!Number.isSafeInteger(options.size) || options.size <= 0) {
      throw new Error('The audio size is invalid.');
    }
    if (options.size > MAX_AUDIO_BLOB_BYTES) throw new Error('The audio file is too large to sync.');
    const expectedSettings = canonicalExpectedAudioSettings(options.expectedSettings);

    // Hash the exact bytes that would be streamed, before any network access.
    await hashAudioFile(filePath, options.sha256, options.size);
    if (signal?.aborted) throw audioCancelledError();

    // One captured scope: every request of this call uses the same account.
    const scope = await audioScope();
    if (!scope) throw new Error('WebDAV is not configured.');
    if (scope.settings.url !== expectedSettings.url ||
        scope.settings.username !== expectedSettings.username) {
      throw new Error('WebDAV settings changed since the audio inventory was loaded; refresh and try again.');
    }

    await ensureCollection(scope.appUrl, scope.origin, scope.auth, signal);
    await ensureCollection(scope.transcriptUrl, scope.origin, scope.auth, signal);
    await ensureCollection(scope.manifestUrl, scope.origin, scope.auth, signal);
    await ensureCollection(scope.blobUrl, scope.origin, scope.auth, signal);

    // The subtitle sidecar is immutable; a repeated call gets a 412 and writes
    // nothing, so the revision is readable on every device that finds the audio.
    await putRecord(scope.transcriptUrl, scope.origin, scope.auth, stored);
    if (signal?.aborted) throw audioCancelledError();

    const revision = stored.digest;
    const source = { filePath, sha256: options.sha256, size: options.size };
    let manifest = {
      revision,
      sha256: options.sha256,
      size: options.size,
      profile,
    };
    let written = false;
    let healed = false;

    const currentRaw = await readAudioSidecarAt(scope, revision, signal);
    const current = currentRaw === null ? null : parseAudioSidecar(currentRaw, revision);
    if (current?.kind === 'manifest') {
      // Another device already published this revision. Its manifest is
      // immutable; only a missing blob is healed from exact local bytes, and
      // the repeat path performs no upload at all.
      manifest = publicAudioManifest(current.manifest);
      healed = await ensurePublishedAudioBlob(scope, manifest, source, signal);
    } else {
      await uploadAudioBlob(scope, manifest, source, signal);
      // Re-read after the upload: a live manifest may have appeared meanwhile,
      // and an empty slot must still be committed conditionally.
      ({ manifest, written, healed } = await restoreAudioSidecar(scope, manifest, source, signal));
    }

    // Only now are the referenced blob and a live manifest addressable, so the
    // marker may stop suppressing automatic publishing and playback.
    const markerRemoved = await clearAudioEpisodeDeletion(scope, episodeId, signal);
    return { manifest, uploaded: written || healed || markerRemoved };
  }

  // Writes a new, exclusively created file and resolves only after the received
  // bytes and their SHA-256 match the manifest. Any failure removes the partial
  // file, so the caller never sees unverified audio.
  async function downloadTranscriptAudio(manifest, destination, options) {
    const source = canonicalAudioManifest(manifest, { requireRevision: false });
    const file = assertString(destination, 'Audio destination', MAX_AUDIO_PATH_BYTES, {
      allowEmpty: false,
      noControls: true,
    });
    const { signal } = audioOptions(options);
    const scope = await audioScope();
    if (!scope) throw new Error('WebDAV is not configured.');
    await mkdir(dirname(file), { recursive: true });
    let handle;
    try {
      handle = await open(file, 'wx', 0o600);
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('The audio destination already exists.');
      throw error;
    }
    let committed = false;
    try {
      const target = new URL(`${source.sha256}${AUDIO_BLOB_EXT}`, scope.blobUrl);
      const response = await davFetch(scope.origin, target, {
        method: 'GET', auth: scope.auth, signal, timeoutMs: AUDIO_BLOB_TIMEOUT_MS,
      });
      if (response.status === 404) {
        await discard(response);
        throw new Error('The WebDAV audio blob is missing.');
      }
      if (response.status !== 200) {
        const status = response.status;
        await discard(response);
        throw statusError('GET', status);
      }
      await streamAudioBlob(response, source, signal, async (chunk, position) => {
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await handle.write(
            chunk, offset, chunk.length - offset, position + offset,
          );
          offset += bytesWritten;
        }
      });
      await handle.sync();
      await handle.close();
      handle = null;
      committed = true;
      return { path: file, sha256: source.sha256, size: source.size };
    } finally {
      if (handle) await handle.close().catch(() => undefined);
      if (!committed) await rm(file, { force: true }).catch(() => undefined);
    }
  }

  // A manual edit keeps the same bytes on disk, so the new revision only needs
  // a manifest re-pointed at the already verified blob; no audio is re-encoded
  // or re-uploaded. The blob must exist in the configured account first.
  async function linkTranscriptAudio(revision, manifest, options) {
    const targetRevision = validateAudioRevision(revision);
    const source = canonicalAudioManifest(manifest, { requireRevision: false });
    const { signal } = audioOptions(options);
    const scope = await audioScope();
    if (!scope) throw new Error('WebDAV is not configured.');

    await ensureCollection(scope.appUrl, scope.origin, scope.auth, signal);
    await ensureCollection(scope.manifestUrl, scope.origin, scope.auth, signal);
    await requireRemoteAudioBlob(scope, source, signal);
    const committed = await commitAudioManifest(scope, {
      revision: targetRevision,
      sha256: source.sha256,
      size: source.size,
      profile: source.profile,
    }, signal);
    return {
      linked: committed.written,
      conflict: committed.conflict,
      manifest: committed.manifest,
    };
  }

  // A stable per-episode marker in its own folder. It is written before any
  // revision tombstone, so even a device that only knows some revisions stops
  // publishing audio for the episode. An existing marker (412) is success.
  async function commitAudioEpisodeDeletion(scope, episodeHash, signal) {
    const target = new URL(`${episodeHash}.json`, scope.deletionUrl);
    const response = await davFetch(scope.origin, target, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'If-None-Match': '*',
      },
      body: serializeAudioEpisodeDeletion(episodeHash),
      auth: scope.auth,
      signal,
    });
    const status = response.status;
    await discard(response);
    if (status === 200 || status === 201 || status === 204) return true;
    if (status === 412) return false;
    throw statusError('PUT', status);
  }

  // Clearing a marker is the final step of a manual restore, so an interrupted
  // upload leaves suppression in place and the next call resumes here. The GET
  // distinguishes "no marker exists" from a server that rejects the DELETE, and
  // a missing marker is already the desired state.
  async function clearAudioEpisodeDeletion(scope, episodeId, signal) {
    const target = new URL(`${sha256(episodeId)}.json`, scope.deletionUrl);
    const check = await davFetch(scope.origin, target, {
      method: 'GET', auth: scope.auth, signal,
    });
    const checkStatus = check.status;
    await discard(check);
    if (checkStatus === 404) return false;
    if (checkStatus !== 200 && checkStatus !== 204) throw statusError('GET', checkStatus);
    const response = await davFetch(scope.origin, target, {
      method: 'DELETE', auth: scope.auth, signal,
    });
    const status = response.status;
    await discard(response);
    if (status === 200 || status === 202 || status === 204) return true;
    // Another device cleared it between the check and the DELETE.
    if (status === 404) return false;
    throw statusError('DELETE', status);
  }

  // Replaces a live manifest (or a missing/damaged slot) with the tombstone.
  // The name is deliberately reused, so old readers already skip this revision
  // and cannot publish audio here again without seeing an invalid manifest.
  async function commitAudioTombstone(scope, tombstone, signal) {
    const target = new URL(`${tombstone.revision}.json`, scope.manifestUrl);
    const response = await davFetch(scope.origin, target, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: serializeAudioTombstone(tombstone),
      auth: scope.auth,
      signal,
    });
    const status = response.status;
    await discard(response);
    if (status === 200 || status === 201 || status === 204) return;
    throw statusError('PUT', status);
  }

  // Reads every live manifest that can still reference a candidate blob. Any
  // transport failure aborts the whole cleanup instead of risking shared bytes;
  // tombstones and damaged sidecars never count as references. A second listing
  // catches manifests created while the first scan was running.
  async function scanAudioBlobReferences(scope, candidates, skip, signal) {
    const live = new Set();
    const seen = new Set();
    const addNames = listing => {
      if (!listing) return [];
      const names = [];
      for (const name of listing.keys()) {
        if (skip.has(name) || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
      }
      return names;
    };
    let listing = await collectionListing(
      scope.manifestUrl,
      scope.origin,
      scope.auth,
      'The WebDAV audio manifest folder contains too many revisions.',
      signal,
    );
    let names = addNames(listing);
    for (let pass = 0; pass < AUDIO_RECLAIM_PASSES; pass += 1) {
      for (let offset = 0;
        offset < names.length && live.size < candidates.size;
        offset += AUDIO_RECLAIM_CONCURRENCY) {
        if (signal?.aborted) throw audioCancelledError();
        let failure = null;
        const batch = names.slice(offset, offset + AUDIO_RECLAIM_CONCURRENCY);
        await Promise.all(batch.map(async name => {
          try {
            const raw = await readAudioSidecarAt(scope, name, signal);
            if (raw === null) return;
            const parsed = parseAudioSidecar(raw, name);
            if (parsed?.kind === 'manifest' && candidates.has(parsed.sha256)) {
              live.add(parsed.sha256);
            }
          } catch (error) {
            if (error.code === 'ABORT_ERR') throw error;
            failure ??= error;
          }
        }));
        if (failure) throw failure;
      }
      if (live.size >= candidates.size || pass + 1 >= AUDIO_RECLAIM_PASSES) break;
      listing = await collectionListing(
        scope.manifestUrl,
        scope.origin,
        scope.auth,
        'The WebDAV audio manifest folder contains too many revisions.',
        signal,
      );
      names = addNames(listing);
      if (!names.length) break;
    }
    return live;
  }

  // A failure here leaves bytes behind, never a tombstone without its mark or
  // a live manifest without its blob. Shared hashes that stay referenced are
  // legitimate retention and are not errors; a rejected DELETE or an
  // incomplete reference scan is reported through `error` so the caller never
  // claims space was freed.
  async function reclaimAudioBlobs(scope, candidates, skip, signal) {
    const live = await scanAudioBlobReferences(scope, candidates, skip, signal);
    const reclaimed = [];
    const errors = new Set();
    for (const digest of candidates) {
      if (live.has(digest)) continue;
      try {
        const target = new URL(`${digest}${AUDIO_BLOB_EXT}`, scope.blobUrl);
        const response = await davFetch(scope.origin, target, {
          method: 'DELETE', auth: scope.auth, signal,
        });
        const status = response.status;
        await discard(response);
        if (status === 200 || status === 202 || status === 204) {
          reclaimed.push(digest);
        } else if (status !== 404) {
          errors.add(statusError('DELETE', status).message);
        }
      } catch (error) {
        if (error.code === 'ABORT_ERR' || signal?.aborted) throw audioCancelledError();
        errors.add(error.message);
      }
    }
    return { reclaimed, error: errors.size ? [...errors].join(' ') : undefined };
  }

  // Deleting cloud audio is a metadata-only operation: transcript records,
  // archives and activity are never touched. `expectedSettings` binds the call
  // to the account whose inventory the user acted on, so a settings change
  // between listing and deletion cannot delete on another server.
  async function deleteTranscriptAudio(revisions, options) {
    if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) {
      throw new TypeError('deleteTranscriptAudio options must be an object.');
    }
    const { signal } = audioOptions(options);
    const episodeId = options?.episodeId === undefined ? undefined : validateId(options.episodeId);
    let expectedSettings;
    if (options?.expectedSettings !== undefined) {
      const expected = options.expectedSettings;
      if (!expected || typeof expected !== 'object' || Array.isArray(expected)) {
        throw new TypeError('expectedSettings must be an object.');
      }
      expectedSettings = {
        url: normalizeCollectionUrl(expected.url),
        username: assertString(expected.username, 'Expected WebDAV username', 1024),
      };
    }
    const list = revisions instanceof Set ? [...revisions] : revisions;
    if (!Array.isArray(list)) {
      throw new TypeError('deleteTranscriptAudio expects an array of revisions.');
    }
    const targets = [];
    const unique = new Set();
    for (const value of list) {
      const revision = validateAudioRevision(value);
      if (unique.has(revision)) continue;
      unique.add(revision);
      targets.push(revision);
    }

    const scope = await audioScope();
    if (!scope) throw new Error('WebDAV is not configured.');
    if (expectedSettings &&
        (scope.settings.url !== expectedSettings.url ||
         scope.settings.username !== expectedSettings.username)) {
      throw new Error('WebDAV settings changed since the audio inventory was loaded; refresh and try again.');
    }

    const result = {
      episode: episodeId === undefined ? null : sha256(episodeId),
      deleted: [],
      alreadyDeleted: [],
      failed: [],
      reclaimed: [],
    };
    if (result.episode !== null) {
      await ensureCollection(scope.appUrl, scope.origin, scope.auth, signal);
      await ensureCollection(scope.deletionUrl, scope.origin, scope.auth, signal);
      await commitAudioEpisodeDeletion(scope, result.episode, signal);
    }
    if (!targets.length) return result;

    if (result.episode === null) {
      await ensureCollection(scope.appUrl, scope.origin, scope.auth, signal);
    }
    await ensureCollection(scope.manifestUrl, scope.origin, scope.auth, signal);

    // Mark every revision first, collecting each suppressed blob. A revision
    // that never had a manifest still gets a timestamp-free sentinel tombstone,
    // which keeps older publishers from recreating that exact slot.
    const candidates = new Set();
    for (const revision of targets) {
      if (signal?.aborted) throw audioCancelledError();
      let existing = null;
      try {
        const raw = await readAudioSidecarAt(scope, revision, signal);
        if (raw !== null) existing = parseAudioSidecar(raw, revision);
      } catch (error) {
        if (error.code === 'ABORT_ERR') throw audioCancelledError();
        if (error.code !== 'ERR_AUDIO_SIDECAR_TOO_LARGE') {
          result.failed.push({ revision, message: error.message });
          continue;
        }
      }
      const digest = existing?.sha256 ?? NO_AUDIO_SHA256;
      if (existing?.kind === 'tombstone') {
        result.alreadyDeleted.push(revision);
      } else {
        try {
          await commitAudioTombstone(scope, { revision, sha256: digest }, signal);
          result.deleted.push(revision);
        } catch (error) {
          if (error.code === 'ABORT_ERR' || signal?.aborted) throw audioCancelledError();
          result.failed.push({ revision, message: error.message });
          continue;
        }
      }
      if (digest !== NO_AUDIO_SHA256) candidates.add(digest);
    }

    if (candidates.size) {
      try {
        const cleanup = await reclaimAudioBlobs(
          scope,
          candidates,
          new Set([...result.deleted, ...result.alreadyDeleted]),
          signal,
        );
        result.reclaimed = cleanup.reclaimed;
        if (cleanup.error) result.reclaimError = cleanup.error;
      } catch (error) {
        if (error.code === 'ABORT_ERR' || signal?.aborted) throw audioCancelledError();
        // The tombstones are already authoritative; orphaned bytes can wait.
        result.reclaimError = error.message;
      }
    }

    if (result.failed.length) {
      const error = new Error('Some WebDAV audio tombstones could not be written.');
      error.code = 'ERR_AUDIO_DELETE_PARTIAL';
      error.result = result;
      throw error;
    }
    return result;
  }

  return {
    getTranscript,
    saveTranscript,
    updateTranscript,
    listCurrentTranscripts,
    listTranscriptRevisions,
    getWebdavSettings,
    setWebdavSettings,
    testWebdav,
    syncTranscripts,
    listTranscriptAudioRevisions,
    getTranscriptAudioManifest,
    getTranscriptAudioRecord,
    getRemoteTranscriptRevision,
    listDeletedAudioEpisodes,
    isTranscriptAudioDeleted,
    uploadTranscriptAudio,
    uploadPodcastAudio,
    downloadTranscriptAudio,
    linkTranscriptAudio,
    deleteTranscriptAudio,
  };
}
