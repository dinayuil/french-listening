/**
 * Prepare the standalone translation runtime.
 *
 * Writes the official llama.cpp b12846 Windows x64 Vulkan runtime to the
 * ignored `build/translation/` folder, plus the upstream MIT and Apache 2.0
 * notices. Model weights are not downloaded here; the app downloads them on
 * demand after the user asks for them.
 *
 * The prepared folder is copied into `resources/translation/` by the parent
 * packaging step.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

const RUNTIME_BUILD = '12846';
const RUNTIME_VERSION = `b${RUNTIME_BUILD}`;
const ZIP_NAME = 'llama-b12846-bin-win-vulkan-x64.zip';
const ZIP_SHA256 = 'cd029315e174ebf56b6a97d2537825d9b6e2198bce7b312f754094b7c851d19e';
const ZIP_SIZE = 39_399_520;
const RUNTIME_URL = `https://github.com/ggml-org/llama.cpp/releases/download/${RUNTIME_VERSION}/${ZIP_NAME}`;
const LLAMA_LICENSE_URL = `https://raw.githubusercontent.com/ggml-org/llama.cpp/${RUNTIME_VERSION}/LICENSE`;
const HYMT_LICENSE_URL = 'https://huggingface.co/tencent/Hy-MT2-7B-GGUF/resolve/'
  + 'ab8472660ac61fac25f1af43fac2599d52a8a775/LICENSE.txt';

const destination = fileURLToPath(new URL('../build/translation/', import.meta.url));
const cacheDir = join(process.env.LOCALAPPDATA || tmpdir(), 'Ecoute', 'build-cache');
const manifestPath = join(destination, '.prepared.json');
const MANIFEST_NAME = '.prepared.json';
const SAFE_FILE = /^[A-Za-z0-9._-]+$/;

const REQUIRED_RUNTIME_FILES = Object.freeze([
  'llama-server.exe',
  'llama-server-impl.dll',
  'llama-common.dll',
  'llama.dll',
  'mtmd.dll',
  'ggml.dll',
  'ggml-base.dll',
  'ggml-vulkan.dll',
  'libomp.dll',
  'LICENSE-LLVM-OpenMP',
]);
const LICENSE_FILES = Object.freeze([
  'LICENSE-llama.cpp.txt',
  'LICENSE-Hy-MT2-Apache-2.0.txt',
  'THIRD-PARTY.txt',
]);

const THIRD_PARTY_TEXT = `This package includes the llama.cpp ${RUNTIME_VERSION} Windows x64 Vulkan runtime
and downloads Hy-MT2 model weights on demand.

llama.cpp is MIT licensed. See LICENSE-llama.cpp.txt.
Source and binaries: https://github.com/ggml-org/llama.cpp/releases/tag/${RUNTIME_VERSION}

The runtime includes libomp.dll from the LLVM OpenMP runtime.
See LICENSE-LLVM-OpenMP. Source: https://github.com/llvm/llvm-project

Hy-MT2-7B-GGUF and Hy-MT2-1.8B-GGUF weights are Apache 2.0 licensed.
See LICENSE-Hy-MT2-Apache-2.0.txt.
7B: https://huggingface.co/tencent/Hy-MT2-7B-GGUF/tree/ab8472660ac61fac25f1af43fac2599d52a8a775
1.8B: https://huggingface.co/tencent/Hy-MT2-1.8B-GGUF/tree/a0c709d9fac510f2c807aa3af52872340dc37a4a

The model files are not included in this package. They are downloaded on
demand by the application and verified against the publisher's SHA-256.
`;

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function fileInfo(file) {
  try {
    const info = await stat(file);
    return info.isFile() ? info : null;
  } catch {
    return null;
  }
}

async function download(url, file, { expectedHash, expectedSize, timeout = 60_000 } = {}) {
  const existing = await fileInfo(file);
  if (existing && existing.size > 0) {
    if (expectedSize && existing.size !== expectedSize) {
      await rm(file, { force: true });
    } else if (!expectedHash || await sha256(file) === expectedHash) {
      return;
    } else {
      await rm(file, { force: true });
    }
  }

  const temporary = `${file}.${process.pid}.download`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    if (!response.ok || !response.body) {
      throw new Error(`Download failed (${response.status}): ${url}`);
    }
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary));
    const downloaded = await fileInfo(temporary);
    if (!downloaded) throw new Error(`Download produced no file: ${url}`);
    if (expectedSize && downloaded.size !== expectedSize) {
      throw new Error(`Downloaded size mismatch (${downloaded.size} != ${expectedSize}): ${url}`);
    }
    if (expectedHash && await sha256(temporary) !== expectedHash) {
      throw new Error(`SHA-256 mismatch: ${url}`);
    }
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function findRuntimeRoot(scratch) {
  if (await fileInfo(join(scratch, 'llama-server.exe'))) return scratch;
  const entries = await readdir(scratch, { withFileTypes: true });
  const directories = entries.filter(entry => entry.isDirectory());
  if (directories.length === 1) {
    const nested = join(scratch, directories[0].name);
    if (await fileInfo(join(nested, 'llama-server.exe'))) return nested;
  }
  throw new Error('The runtime archive does not contain llama-server.exe at its root.');
}

async function removePreviousRuntime() {
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(destination, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const previousRuntime = /\.(?:exe|dll)$/i.test(entry.name)
      || /^LICENSE(?:-|\.|$)/i.test(entry.name)
      || /^THIRD-PARTY\.txt$/i.test(entry.name)
      || entry.name === MANIFEST_NAME;
    if (previousRuntime) await rm(join(destination, entry.name), { force: true });
  }
}

async function snapshotIsCurrent() {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch {
    return false;
  }
  if (!manifest || manifest.v !== 1 || manifest.runtime !== RUNTIME_VERSION) return false;
  if (manifest.zip?.name !== ZIP_NAME
    || manifest.zip?.sha256 !== ZIP_SHA256
    || manifest.zip?.size !== ZIP_SIZE) return false;
  if (!Array.isArray(manifest.files) || manifest.files.length < REQUIRED_RUNTIME_FILES.length) {
    return false;
  }

  const names = new Set();
  for (const file of manifest.files) {
    if (!file || typeof file.name !== 'string' || !SAFE_FILE.test(file.name)
      || !Number.isSafeInteger(file.size) || file.size <= 0) return false;
    if (names.has(file.name)) return false;
    names.add(file.name);
    const info = await fileInfo(join(destination, file.name));
    if (!info || info.size !== file.size) return false;
  }

  for (const name of [...REQUIRED_RUNTIME_FILES, ...LICENSE_FILES]) {
    if (!names.has(name)) return false;
  }
  return [...names].some(name => /^ggml-cpu-.+\.dll$/i.test(name));
}

function logPrepared() {
  const server = join(destination, 'llama-server.exe');
  console.log(`Prepared llama.cpp ${RUNTIME_VERSION} Vulkan runtime at ${destination}`);
  console.log('Runtime files: llama-server.exe, llama-server-impl.dll, llama-common.dll, '
    + 'llama.dll, mtmd.dll, ggml*.dll, libomp.dll, LICENSE-LLVM-OpenMP.');
  console.log('Exact GPU command:');
  console.log(`  "${server}" -m "<dataDir>\\translation\\models\\Hy-MT2-7B-Q4_K_M.gguf" `
    + '--host 127.0.0.1 --port <port> -c 8192 -t <threads> -np 1 -ngl all '
    + '--alias hy-mt2 --api-key <random> --device Vulkan0');
  console.log('Exact CPU fallback command:');
  console.log(`  "${server}" -m "<dataDir>\\translation\\models\\Hy-MT2-1.8B-Q4_K_M.gguf" `
    + '--host 127.0.0.1 --port <port> -c 8192 -t <threads> -np 1 -ngl 0 '
    + '--alias hy-mt2 --api-key <random>');
  console.log('Models are stored at <dataDir>/translation/models/.');
  console.log('7B: https://huggingface.co/tencent/Hy-MT2-7B-GGUF/resolve/'
    + 'ab8472660ac61fac25f1af43fac2599d52a8a775/Hy-MT2-7B-Q4_K_M.gguf');
  console.log('1.8B: https://huggingface.co/tencent/Hy-MT2-1.8B-GGUF/resolve/'
    + 'a0c709d9fac510f2c807aa3af52872340dc37a4a/Hy-MT2-1.8B-Q4_K_M.gguf');
}

async function prepare() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error('The bundled translation runtime requires Windows x64.');
  }

  await mkdir(destination, { recursive: true });
  if (await snapshotIsCurrent()) {
    console.log('Translation runtime snapshot is already current; nothing to download.');
    logPrepared();
    return;
  }

  await mkdir(cacheDir, { recursive: true });
  const zipPath = join(cacheDir, ZIP_NAME);
  await download(RUNTIME_URL, zipPath, {
    expectedHash: ZIP_SHA256,
    expectedSize: ZIP_SIZE,
    timeout: 600_000,
  });

  const scratch = await mkdtemp(join(tmpdir(), 'ecoute-translation-'));
  try {
    await exec('tar.exe', ['-xf', zipPath, '-C', scratch], {
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });

    const root = await findRuntimeRoot(scratch);
    const available = new Set(await readdir(root));
    const missing = REQUIRED_RUNTIME_FILES.filter(name => !available.has(name));
    if (missing.length) {
      throw new Error(`Runtime archive is missing: ${missing.join(', ')}`);
    }
    const cpuVariants = [...available]
      .filter(name => /^ggml-cpu-.+\.dll$/i.test(name))
      .sort();
    if (!cpuVariants.length) {
      throw new Error('Runtime archive has no ggml-cpu variants.');
    }

    const runtimeFiles = [...new Set([...REQUIRED_RUNTIME_FILES, ...cpuVariants])];
    await removePreviousRuntime();
    for (const name of runtimeFiles) {
      await copyFile(join(root, name), join(destination, name));
    }

    await download(LLAMA_LICENSE_URL, join(destination, 'LICENSE-llama.cpp.txt'));
    await download(HYMT_LICENSE_URL, join(destination, 'LICENSE-Hy-MT2-Apache-2.0.txt'));
    await writeFile(join(destination, 'THIRD-PARTY.txt'), THIRD_PARTY_TEXT, 'utf8');

    for (const name of [...runtimeFiles, ...LICENSE_FILES]) {
      const info = await fileInfo(join(destination, name));
      if (!info || info.size <= 0) {
        throw new Error(`Prepared file is missing or empty: ${name}`);
      }
    }
    const impl = await fileInfo(join(destination, 'llama-server-impl.dll'));
    if (!impl || impl.size < 1_000_000) {
      throw new Error('llama-server-impl.dll is missing or unexpectedly small.');
    }

    const version = await exec(join(destination, 'llama-server.exe'), ['--version'], {
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    const versionText = `${version.stdout}${version.stderr}`;
    if (!new RegExp(`\\bbuild\\s+${RUNTIME_VERSION.slice(1)}\\b`).test(versionText)) {
      throw new Error(
        `Prepared llama-server did not report build ${RUNTIME_VERSION.slice(1)}. `
        + `Output: ${versionText.trim().slice(0, 400)}`,
      );
    }

    const files = [];
    for (const name of [...runtimeFiles, ...LICENSE_FILES]) {
      const info = await fileInfo(join(destination, name));
      files.push({ name, size: info.size });
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    await writeFile(manifestPath, JSON.stringify({
      v: 1,
      runtime: RUNTIME_VERSION,
      zip: { name: ZIP_NAME, sha256: ZIP_SHA256, size: ZIP_SIZE },
      files,
      createdAt: new Date().toISOString(),
    }, null, 2), 'utf8');

    console.log(`Downloaded and verified ${ZIP_NAME} (${ZIP_SHA256.slice(0, 12)}…).`);
    logPrepared();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

await prepare();
