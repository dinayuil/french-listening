/**
 * Windows encoder for the synced transcript audio.
 *
 * The shared audio cache (`audio-cache.mjs`) also runs on Android and must stay
 * pure Node, so it never imports this file. The Electron main process owns the
 * FFmpeg path, calls this module, and hands the result to
 * `episodeAudio.syncTranscriptAudio`, which verifies it again before storing.
 *
 * The timeline is copied unchanged: only the codec, bitrate and channel count
 * change, so subtitle timings stay aligned with the exact original. The output
 * container is always Ogg, even when the destination is a `.tmp` staging path.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

const STDERR_TAIL_BYTES = 8 * 1024;

/** User-selectable download profiles; both are mono-or-stereo Ogg Opus. */
export const SYNC_PROFILES = Object.freeze({
  'opus-24-mono': Object.freeze({ bitrate: '24k', channels: 1 }),
  'opus-32-stereo': Object.freeze({ bitrate: '32k', channels: 2 }),
});

function settingsFor(profile) {
  const settings = SYNC_PROFILES[profile];
  if (!settings) throw new Error(`Unknown audio profile: ${String(profile)}`);
  return settings;
}

async function fileInfo(file) {
  try { const info = await stat(file); return info.isFile() ? info : null; } catch { return null; }
}
async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function startsWithOgg(file) {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buffer, 0, 4, 0);
    return bytesRead === 4 && buffer.toString('latin1') === 'OggS';
  } finally { await handle.close(); }
}
function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('Audio encoding was cancelled.');
  error.name = 'AbortError';
  return error;
}

/**
 * The FFmpeg argument list, exported so it can be checked without a binary.
 * No `-ss`, `-to` or `-t`: the whole recording keeps its exact timeline.
 */
export function encodeArguments({ source, destination, profile }) {
  const settings = settingsFor(profile);
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel', 'error',
    '-y',
    '-protocol_whitelist', 'file,pipe',
    '-i', source,
    '-map', '0:a:0',
    '-vn', '-sn', '-dn',
    '-map_metadata', '-1',
    '-ac', String(settings.channels),
    '-c:a', 'libopus',
    '-b:a', settings.bitrate,
    '-vbr', 'on',
    '-application', 'audio',
    // The caller stages into a `.tmp` path, so the container is explicit.
    '-f', 'ogg',
    destination,
  ];
}

function runFfmpeg(ffmpegPath, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    let settled = false;
    let aborted = null;

    const finish = error => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => {
      aborted = abortError(signal);
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    };

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES);
    });
    child.on('error', error => finish(
      new Error(`Could not start FFmpeg: ${error.message}`, { cause: error }),
    ));
    child.on('close', (code, exitSignal) => {
      if (aborted) return finish(aborted);
      if (code === 0) return finish();
      const status = code ?? exitSignal ?? 'unknown';
      const tail = stderr.trim();
      finish(new Error(`FFmpeg could not encode this audio (${status}).${tail ? ` ${tail}` : ''}`));
    });

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Encodes one exact local original into a small Ogg Opus file.
 *
 * `destination` is a private staging path chosen by the caller (usually ending
 * in `.tmp`); the caller renames or registers it. Resolves to the SHA-256 and
 * byte size of the finished file, plus the profile that produced it, or
 * rejects. Nothing is deleted here: the caller owns failure cleanup.
 */
export async function encodeTranscriptAudio({ source, destination, profile, ffmpegPath, signal } = {}) {
  if (typeof source !== 'string' || !source) throw new TypeError('source must be a non-empty string.');
  if (typeof destination !== 'string' || !destination) {
    throw new TypeError('destination must be a non-empty string.');
  }
  if (typeof ffmpegPath !== 'string' || !ffmpegPath) {
    throw new TypeError('ffmpegPath must be a non-empty string.');
  }
  settingsFor(profile);
  if (source === destination) throw new Error('source and destination must differ.');
  signal?.throwIfAborted();

  if (!await fileInfo(source)) throw new Error('The source audio does not exist.');
  if (!await fileInfo(ffmpegPath)) throw new Error('FFmpeg does not exist.');
  await mkdir(dirname(destination), { recursive: true });

  await runFfmpeg(ffmpegPath, encodeArguments({ source, destination, profile }), signal);
  signal?.throwIfAborted();

  const info = await fileInfo(destination);
  if (!info || info.size <= 0) throw new Error('FFmpeg produced no audio.');
  if (!await startsWithOgg(destination)) throw new Error('FFmpeg did not produce an Ogg file.');
  return { sha256: await hashFile(destination), size: info.size, profile };
}
