/**
 * Lazy cache for the Windows ASR runtime (Vibe server + FFmpeg).
 *
 * The runtime is only fetched when a transcription actually starts. A legacy
 * bundled directory (older portable profiles and development builds) is used
 * as-is, so existing installations keep working offline.
 *
 * Store: <dataDir>/runtimes/asr/<vibe-server.exe, ffmpeg.exe, runtime.json>.
 */

import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VIBE_RUNTIME } from './release-assets.mjs';
import {
  RuntimeAssetError, createAssetManager, extractZipFiles, runtimeAbortError, writeTextAtomic,
} from './runtime-download.mjs';

const MANIFEST_VERSION = 1;
const MANIFEST_NAME = 'runtime.json';
const MIN_BINARY_BYTES = 1_000_000;

async function fileInfo(file) {
  try {
    const info = await stat(file);
    return info.isFile() ? info : null;
  } catch {
    return null;
  }
}

function runtimePaths(root) {
  return {
    root,
    vibePath: join(root, 'vibe-server.exe'),
    ffmpegPath: join(root, 'ffmpeg.exe'),
    key: VIBE_RUNTIME.id,
  };
}

export function createAsrRuntime({
  dataDir,
  legacyDir,
  manager = createAssetManager(),
} = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new TypeError('createAsrRuntime 需要一个 dataDir。');
  }
  if (typeof manager?.download !== 'function' || typeof manager?.singleFlight !== 'function') {
    throw new TypeError('createAsrRuntime 需要一个下载管理器。');
  }

  const root = join(dataDir, 'runtimes', 'asr');
  const manifestPath = join(root, MANIFEST_NAME);
  const legacy = typeof legacyDir === 'string' && legacyDir.trim() ? legacyDir : null;

  async function binariesPresent(directory) {
    const [vibe, ffmpeg] = await Promise.all([
      fileInfo(join(directory, 'vibe-server.exe')),
      fileInfo(join(directory, 'ffmpeg.exe')),
    ]);
    return Boolean(vibe && ffmpeg
      && vibe.size >= MIN_BINARY_BYTES && ffmpeg.size >= MIN_BINARY_BYTES);
  }

  async function manifestCurrent() {
    let manifest;
    try {
      manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    } catch {
      return false;
    }
    if (!manifest || manifest.v !== MANIFEST_VERSION
      || manifest.id !== VIBE_RUNTIME.id
      || manifest.archive?.sha256 !== VIBE_RUNTIME.archive.sha256
      || !Array.isArray(manifest.files)) {
      return false;
    }
    for (const name of VIBE_RUNTIME.files) {
      const entry = manifest.files.find(file => file?.name === name);
      const info = await fileInfo(join(root, name));
      if (!entry || !Number.isSafeInteger(entry.size) || !info || info.size !== entry.size) {
        return false;
      }
    }
    return true;
  }

  async function usable(directory, requireManifest) {
    if (!await binariesPresent(directory)) return false;
    if (!requireManifest) return true;
    return manifestCurrent();
  }

  async function downloadLicenses(signal) {
    await Promise.allSettled(VIBE_RUNTIME.licenses.map(license => manager.download(
      license.url,
      join(root, license.name),
      { signal, timeoutMs: 30_000 },
    )));
  }

  async function prepare({ signal, onProgress } = {}) {
    onProgress?.(0, VIBE_RUNTIME.archive.sizeBytes);
    const scratch = await mkdtemp(join(tmpdir(), 'ecoute-asr-runtime-'));
    try {
      const archive = join(scratch, VIBE_RUNTIME.archive.name);
      await manager.download(VIBE_RUNTIME.archive.url, archive, {
        sha256: VIBE_RUNTIME.archive.sha256,
        sizeBytes: VIBE_RUNTIME.archive.sizeBytes,
        signal,
        onProgress,
      });
      await extractZipFiles(archive, {
        destination: root,
        include: name => VIBE_RUNTIME.files.includes(name),
        signal,
      });
      if (!await binariesPresent(root)) {
        throw new RuntimeAssetError('invalid_archive', '解压后的转录运行时缺少可执行文件。');
      }

      await writeTextAtomic(join(root, 'THIRD-PARTY.txt'), VIBE_RUNTIME.notice);
      await downloadLicenses(signal);

      const files = [];
      for (const name of VIBE_RUNTIME.files) {
        const info = await fileInfo(join(root, name));
        if (!info) throw new RuntimeAssetError('storage_unavailable', `运行时文件缺失：${name}`);
        files.push({ name, size: info.size });
      }
      await writeTextAtomic(manifestPath, JSON.stringify({
        v: MANIFEST_VERSION,
        id: VIBE_RUNTIME.id,
        archive: {
          name: VIBE_RUNTIME.archive.name,
          sha256: VIBE_RUNTIME.archive.sha256,
          sizeBytes: VIBE_RUNTIME.archive.sizeBytes,
        },
        files,
        createdAt: new Date().toISOString(),
      }, null, 2));
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function ensure({ signal, onProgress } = {}) {
    if (signal?.aborted) throw runtimeAbortError(signal);
    if (legacy && await usable(legacy, false)) return runtimePaths(legacy);
    if (await usable(root, true)) return runtimePaths(root);

    await manager.singleFlight(`asr-runtime:${root}:${VIBE_RUNTIME.id}`, async () => {
      if (signal?.aborted) throw runtimeAbortError(signal);
      if (legacy && await usable(legacy, false)) return;
      if (await usable(root, true)) return;
      await prepare({ signal, onProgress });
    });
    return runtimePaths(root);
  }

  return { ensure, root, legacyDir: legacy };
}
