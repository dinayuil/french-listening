/**
 * Shared download/staging helpers for lazy desktop runtimes.
 *
 * No download happens at import or startup time. Callers ask for an asset only
 * when the user actually starts a feature. Every file is streamed to a
 * same-directory staging name, checked for size and SHA-256, then renamed into
 * place. Transient network or filesystem failures are retried, and concurrent
 * calls for one key share a single in-process promise.
 */

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_RETRY_DELAYS = Object.freeze([800, 2_000]);
const TAR_PATH = (() => {
  if (process.platform !== 'win32') return 'tar';
  const systemTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  // Never fall back to a PATH lookup on Windows: the current directory could
  // contain an attacker-controlled tar.exe next to the portable app.
  return existsSync(systemTar) ? systemTar : null;
})();

const hex = bytes => randomBytes(bytes).toString('hex');
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

export class RuntimeAssetError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'RuntimeAssetError';
    this.code = code;
  }
}

export function runtimeAbortError(signal, fallback = '下载已取消。') {
  if (signal?.reason instanceof RuntimeAssetError) return signal.reason;
  return new RuntimeAssetError('aborted', fallback, { cause: signal?.reason });
}

async function fileInfo(file) {
  try {
    const info = await stat(file);
    return info.isFile() ? info : null;
  } catch {
    return null;
  }
}

export async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function reportProgress(callback, completed, total) {
  if (typeof callback !== 'function') return;
  try {
    callback(completed, total);
  } catch {
    // A renderer callback must never break a download.
  }
}

// Windows occasionally refuses a rename while an antivirus scanner still has
// the new file open; remove the old target and try again briefly.
async function replaceFile(source, target) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 3) throw error;
      await rm(target, { force: true }).catch(() => {});
      await sleep(80 * (attempt + 1));
    }
  }
}

export async function writeTextAtomic(file, text) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}-${hex(6)}.partial`;
  try {
    await writeFile(temporary, text, 'utf8');
    await replaceFile(temporary, file);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

async function findArchiveRoot(scratch, include) {
  const rootEntries = await readdir(scratch, { withFileTypes: true });
  if (rootEntries.some(entry => entry.isFile() && SAFE_NAME.test(entry.name) && include(entry.name))) {
    return scratch;
  }

  const candidates = [];
  for (const entry of rootEntries) {
    if (!entry.isDirectory() || !SAFE_NAME.test(entry.name)) continue;
    const directory = join(scratch, entry.name);
    const children = await readdir(directory, { withFileTypes: true });
    if (children.some(child => child.isFile() && SAFE_NAME.test(child.name) && include(child.name))) {
      candidates.push(directory);
    }
  }
  if (candidates.length === 1) return candidates[0];
  throw new RuntimeAssetError(
    'invalid_archive',
    candidates.length ? '运行时压缩包包含多个顶层目录。' : '运行时压缩包缺少需要的文件。',
  );
}

function normalizeDownloadError(error, url) {
  if (error instanceof RuntimeAssetError) return error;
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
    return new RuntimeAssetError('download_failed', `下载超时：${url}`, { cause: error });
  }
  return new RuntimeAssetError('download_failed', `下载失败：${error?.message ?? url}`, { cause: error });
}

export function createAssetManager({
  fetchImpl = globalThis.fetch,
  retryDelays = DEFAULT_RETRY_DELAYS,
  userAgent = 'ecoute-desktop-runtime/0.1',
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function.');
  const delays = [...retryDelays];
  const inFlight = new Map();

  function singleFlight(key, task) {
    const running = inFlight.get(key);
    if (running) return running;
    const promise = Promise.resolve().then(task);
    inFlight.set(key, promise);
    promise.finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    }).catch(() => {});
    return promise;
  }

  async function download(url, target, {
    sha256,
    sizeBytes,
    signal,
    onProgress,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    headers,
  } = {}) {
    if (signal?.aborted) throw runtimeAbortError(signal);
    if (typeof url !== 'string' || !url) throw new RuntimeAssetError('invalid_config', '下载地址为空。');
    if (typeof target !== 'string' || !target) throw new RuntimeAssetError('invalid_config', '下载目标为空。');

    const existing = await fileInfo(target);
    if (existing && (!sizeBytes || existing.size === sizeBytes)) {
      if (!sha256 || await sha256File(target) === sha256) {
        return { file: target, size: existing.size, reused: true };
      }
      await rm(target, { force: true }).catch(() => {});
    } else if (existing) {
      await rm(target, { force: true }).catch(() => {});
    }

    await mkdir(dirname(target), { recursive: true });
    let lastError = null;

    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      if (signal?.aborted) throw runtimeAbortError(signal);
      const staging = `${target}.${process.pid}-${hex(6)}.partial`;
      try {
        const timeout = AbortSignal.timeout(timeoutMs);
        const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        let response;
        try {
          response = await fetchImpl(url, {
            signal: requestSignal,
            redirect: 'follow',
            headers: { 'User-Agent': userAgent, ...headers },
          });
        } catch (error) {
          if (signal?.aborted) throw runtimeAbortError(signal);
          throw normalizeDownloadError(error, url);
        }

        if (!response?.ok || !response.body) {
          const detail = typeof response?.text === 'function'
            ? (await response.text().catch(() => '')).trim().slice(0, 300)
            : '';
          throw new RuntimeAssetError(
            'download_failed',
            `下载失败（HTTP ${response?.status ?? '未知'}）：${url}${detail ? ` ${detail}` : ''}`,
          );
        }

        const declared = Number(response.headers?.get?.('content-length'));
        if (sizeBytes && Number.isFinite(declared) && declared > 0 && declared !== sizeBytes) {
          throw new RuntimeAssetError('integrity_mismatch', `服务器返回的大小不正确：${url}`);
        }
        const total = sizeBytes ?? (Number.isFinite(declared) && declared > 0 ? declared : null);
        const hash = createHash('sha256');
        let received = 0;
        const meter = new Transform({
          transform(chunk, _encoding, callback) {
            received += chunk.length;
            if (sizeBytes && received > sizeBytes) {
              callback(new RuntimeAssetError('integrity_mismatch', `下载内容比预期大：${url}`));
              return;
            }
            hash.update(chunk);
            reportProgress(onProgress, received, total);
            callback(null, chunk);
          },
        });

        try {
          await pipeline(
            Readable.fromWeb(response.body),
            meter,
            createWriteStream(staging, { flags: 'wx' }),
            { signal: requestSignal },
          );
        } catch (error) {
          if (signal?.aborted) throw runtimeAbortError(signal);
          throw normalizeDownloadError(error, url);
        }

        signal?.throwIfAborted();
        const info = await fileInfo(staging);
        if (!info || info.size === 0) {
          throw new RuntimeAssetError('download_failed', `下载没有得到文件：${url}`);
        }
        if (sizeBytes && info.size !== sizeBytes) {
          throw new RuntimeAssetError(
            'integrity_mismatch',
            `下载大小不匹配（${info.size} != ${sizeBytes}）：${url}`,
          );
        }
        const digest = hash.digest('hex');
        if (sha256 && digest !== sha256) {
          throw new RuntimeAssetError('integrity_mismatch', `SHA-256 校验不匹配：${url}`);
        }

        await replaceFile(staging, target);
        return { file: target, size: info.size, reused: false };
      } catch (error) {
        await rm(staging, { force: true }).catch(() => {});
        if (signal?.aborted) throw runtimeAbortError(signal);
        lastError = normalizeDownloadError(error, url);
        if (attempt >= delays.length) throw lastError;
        await sleep(delays[attempt]);
        if (signal?.aborted) throw runtimeAbortError(signal);
      }
    }

    throw lastError ?? new RuntimeAssetError('download_failed', `下载失败：${url}`);
  }

  return { singleFlight, download };
}

/**
 * Extract selected root-level files from a ZIP through Windows' tar.exe.
 * Only regular file names accepted by `include` are copied. Returns the
 * copied names.
 */
export async function extractZipFiles(archive, {
  destination,
  include,
  signal,
  timeoutMs = 5 * 60_000,
} = {}) {
  if (typeof include !== 'function') throw new TypeError('include must be a function.');
  if (typeof destination !== 'string' || !destination) {
    throw new RuntimeAssetError('invalid_config', '解压目标为空。');
  }
  if (!TAR_PATH) {
    throw new RuntimeAssetError(
      'runtime_unavailable',
      'Windows 系统缺少 System32\\tar.exe，无法解压运行时。',
    );
  }
  if (signal?.aborted) throw runtimeAbortError(signal);

  const scratch = await mkdtemp(join(tmpdir(), 'ecoute-runtime-'));
  try {
    try {
      await exec(TAR_PATH, ['-xf', archive, '-C', scratch], {
        windowsHide: true,
        timeout: timeoutMs,
        signal,
        maxBuffer: 4 * 1024 * 1024,
      });
    } catch (error) {
      if (signal?.aborted) throw runtimeAbortError(signal);
      throw new RuntimeAssetError('extract_failed', `无法解压运行时：${error.message}`, { cause: error });
    }

    const root = await findArchiveRoot(scratch, include);
    const entries = await readdir(root, { withFileTypes: true });
    const names = entries
      .filter(entry => entry.isFile() && SAFE_NAME.test(entry.name) && include(entry.name))
      .map(entry => entry.name)
      .sort();
    if (!names.length) {
      throw new RuntimeAssetError('invalid_archive', '运行时压缩包里没有需要的文件。');
    }

    await mkdir(destination, { recursive: true });
    for (const name of names) {
      if (signal?.aborted) throw runtimeAbortError(signal);
      const target = join(destination, name);
      const staging = `${target}.${process.pid}-${hex(6)}.partial`;
      try {
        await copyFile(join(root, name), staging);
        await replaceFile(staging, target);
      } finally {
        await rm(staging, { force: true }).catch(() => {});
      }
    }
    return names;
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
