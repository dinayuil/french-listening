import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  VIBE_RUNTIME, WHISPER_MODELS, WHISPER_REPOSITORY, WHISPER_REVISION,
} from './release-assets.mjs';

const exec = promisify(execFile);
const destination = fileURLToPath(new URL('../build/vibe/', import.meta.url));
const bundleName = VIBE_RUNTIME.archive.name;
const model = WHISPER_MODELS.base;
const cacheDir = join(process.env.LOCALAPPDATA || tmpdir(), 'Ecoute', 'build-cache');

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function download(url, destination, expectedHash) {
  if (expectedHash && await sha256(destination).catch(() => '') === expectedHash) return;
  const temporary = `${destination}.${process.pid}.download`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}): ${url}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary));
    if (expectedHash && await sha256(temporary) !== expectedHash) throw new Error(`SHA-256 mismatch: ${url}`);
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function prepare() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('The bundled engine requires Windows x64.');
  await mkdir(cacheDir, { recursive: true });
  await mkdir(destination, { recursive: true });
  const scratch = await mkdtemp(join(tmpdir(), 'ecoute-vibe-'));
  const bundle = join(cacheDir, bundleName);

  try {
    await Promise.all([
      download(VIBE_RUNTIME.archive.url, bundle, VIBE_RUNTIME.archive.sha256),
      download(
        `https://huggingface.co/${WHISPER_REPOSITORY}/resolve/${WHISPER_REVISION}/${model.file}`,
        join(destination, model.file),
        model.sha256,
      ),
      ...VIBE_RUNTIME.licenses.map(license => download(
        license.url,
        join(destination, license.name),
      )),
    ]);
    await exec('tar.exe', ['-xf', bundle, '-C', scratch, 'vibe-server.exe', 'ffmpeg.exe'], { windowsHide: true });
    await Promise.all(['vibe-server.exe', 'ffmpeg.exe'].map(async name => {
      const file = join(scratch, name);
      if (!(await stat(file)).isFile()) throw new Error(`Missing engine file: ${name}`);
      await copyFile(file, join(destination, name));
    }));
    await writeFile(join(destination, 'THIRD-PARTY.txt'), VIBE_RUNTIME.notice, 'utf8');
    console.log(`Bundled Vibe ${VIBE_RUNTIME.version}, FFmpeg, and the multilingual Whisper Base model for Windows x64.`);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

await prepare();
