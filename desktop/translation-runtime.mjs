/**
 * Lazy cache for the Windows translation runtime (llama.cpp Vulkan server).
 *
 * Only fetched when a translation actually starts. A legacy bundled directory
 * from an older portable installer or a development build is reused when it
 * reports the same pinned build.
 *
 * Store: <dataDir>/runtimes/translation/<llama-server.exe + DLLs + runtime.json>.
 */

import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TRANSLATION_RUNTIME, isTranslationRuntimeFile } from './release-assets.mjs';
import {
  RuntimeAssetError, createAssetManager, extractZipFiles, runtimeAbortError, writeTextAtomic,
} from './runtime-download.mjs';

const MANIFEST_VERSION = 1;
const MANIFEST_NAME = 'runtime.json';
const LEGACY_MANIFEST_NAME = '.prepared.json';
const MIN_IMPL_BYTES = 1_000_000;

async function fileInfo(file) {
  try {
    const info = await stat(file);
    return info.isFile() ? info : null;
  } catch {
    return null;
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

function serverPaths(root) {
  return {
    root,
    serverPath: join(root, 'llama-server.exe'),
    key: TRANSLATION_RUNTIME.id,
  };
}

export function createTranslationRuntime({
  dataDir,
  legacyDir,
  manager = createAssetManager(),
} = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new TypeError('createTranslationRuntime 需要一个 dataDir。');
  }
  if (typeof manager?.download !== 'function' || typeof manager?.singleFlight !== 'function') {
    throw new TypeError('createTranslationRuntime 需要一个下载管理器。');
  }

  const root = join(dataDir, 'runtimes', 'translation');
  const manifestPath = join(root, MANIFEST_NAME);
  const legacy = typeof legacyDir === 'string' && legacyDir.trim() ? legacyDir : null;

  async function runtimeFilesPresent(directory) {
    const info = await Promise.all(TRANSLATION_RUNTIME.requiredFiles.map(
      name => fileInfo(join(directory, name)),
    ));
    if (info.some(entry => !entry || entry.size <= 0)) return false;
    const impl = info[TRANSLATION_RUNTIME.requiredFiles.indexOf('llama-server-impl.dll')];
    if (!impl || impl.size < MIN_IMPL_BYTES) return false;
    const entries = await readdirSafe(directory);
    return entries.some(name => /^ggml-cpu-.+\.dll$/i.test(name));
  }

  async function readdirSafe(directory) {
    try {
      return (await readdir(directory, { withFileTypes: true }))
        .filter(entry => entry.isFile())
        .map(entry => entry.name);
    } catch {
      return [];
    }
  }

  async function legacyManifestCurrent() {
    const manifest = await readJson(join(legacy, LEGACY_MANIFEST_NAME));
    if (!manifest) return true;
    return manifest.runtime === TRANSLATION_RUNTIME.version;
  }

  async function manifestCurrent() {
    const manifest = await readJson(manifestPath);
    if (!manifest || manifest.v !== MANIFEST_VERSION
      || manifest.id !== TRANSLATION_RUNTIME.id
      || manifest.archive?.sha256 !== TRANSLATION_RUNTIME.archive.sha256
      || !Array.isArray(manifest.files)) {
      return false;
    }
    for (const name of TRANSLATION_RUNTIME.requiredFiles) {
      const entry = manifest.files.find(file => file?.name === name);
      const info = await fileInfo(join(root, name));
      if (!entry || !Number.isSafeInteger(entry.size) || !info || info.size !== entry.size) {
        return false;
      }
    }
    return (await readdirSafe(root)).some(name => /^ggml-cpu-.+\.dll$/i.test(name));
  }

  async function usable(directory, { requireManifest } = {}) {
    if (!await runtimeFilesPresent(directory)) return false;
    if (requireManifest) return manifestCurrent();
    if (directory === legacy && !await legacyManifestCurrent()) return false;
    return true;
  }

  async function downloadLicenses(signal) {
    await Promise.allSettled(TRANSLATION_RUNTIME.licenses.map(license => manager.download(
      license.url,
      join(root, license.name),
      { signal, timeoutMs: 30_000 },
    )));
  }

  async function prepare({ signal, onProgress } = {}) {
    onProgress?.(0, TRANSLATION_RUNTIME.archive.sizeBytes);
    const scratch = await mkdtemp(join(tmpdir(), 'ecoute-translation-runtime-'));
    try {
      const archive = join(scratch, TRANSLATION_RUNTIME.archive.name);
      await manager.download(TRANSLATION_RUNTIME.archive.url, archive, {
        sha256: TRANSLATION_RUNTIME.archive.sha256,
        sizeBytes: TRANSLATION_RUNTIME.archive.sizeBytes,
        signal,
        onProgress,
      });
      const copied = await extractZipFiles(archive, {
        destination: root,
        include: isTranslationRuntimeFile,
        signal,
      });
      if (!await runtimeFilesPresent(root)) {
        throw new RuntimeAssetError('invalid_archive', '解压后的翻译运行时缺少必需文件。');
      }

      await writeTextAtomic(join(root, 'THIRD-PARTY.txt'), TRANSLATION_RUNTIME.notice);
      await downloadLicenses(signal);

      const files = [];
      for (const name of copied) {
        const info = await fileInfo(join(root, name));
        if (!info) throw new RuntimeAssetError('storage_unavailable', `翻译运行时文件缺失：${name}`);
        files.push({ name, size: info.size });
      }
      files.sort((left, right) => left.name.localeCompare(right.name));
      await writeTextAtomic(manifestPath, JSON.stringify({
        v: MANIFEST_VERSION,
        id: TRANSLATION_RUNTIME.id,
        archive: {
          name: TRANSLATION_RUNTIME.archive.name,
          sha256: TRANSLATION_RUNTIME.archive.sha256,
          sizeBytes: TRANSLATION_RUNTIME.archive.sizeBytes,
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
    if (legacy && await usable(legacy)) return serverPaths(legacy);
    if (await usable(root, { requireManifest: true })) return serverPaths(root);

    await manager.singleFlight(`translation-runtime:${root}:${TRANSLATION_RUNTIME.id}`, async () => {
      if (signal?.aborted) throw runtimeAbortError(signal);
      if (legacy && await usable(legacy)) return;
      if (await usable(root, { requireManifest: true })) return;
      await prepare({ signal, onProgress });
    });
    return serverPaths(root);
  }

  return { ensure, root, legacyDir: legacy };
}
