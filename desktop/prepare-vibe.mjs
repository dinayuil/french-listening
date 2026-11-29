import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const destination = fileURLToPath(new URL('../build/vibe/', import.meta.url));
const bundleName = 'vibe-server-windows-amd64-with-ffmpeg.zip';
const modelName = 'ggml-base-q5_1.bin';
const bundleDigest = 'd8c654ba2826a7bd67dd652f4408196190bea3c054b0f49676cfaf4ca1b586fa';
const modelDigest = '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898';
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
      download(`https://github.com/thewh1teagle/vibe/releases/download/server-v0.6.17/${bundleName}`, bundle, bundleDigest),
      download(`https://huggingface.co/ggerganov/whisper.cpp/resolve/f281eb45af861ab5e5297d23694b7d46e090c02c/${modelName}`, join(destination, modelName), modelDigest),
      download('https://raw.githubusercontent.com/thewh1teagle/vibe/server-v0.6.17/server/LICENSE', join(destination, 'LICENSE-vibe.txt')),
      download('https://raw.githubusercontent.com/openai/whisper/main/LICENSE', join(destination, 'LICENSE-whisper.txt')),
      download('https://raw.githubusercontent.com/FFmpeg/FFmpeg/n9.0.2/COPYING.GPLv3', join(destination, 'COPYING-ffmpeg-GPLv3.txt')),
    ]);
    await exec('tar.exe', ['-xf', bundle, '-C', scratch, 'vibe-server.exe', 'ffmpeg.exe'], { windowsHide: true });
    await Promise.all(['vibe-server.exe', 'ffmpeg.exe'].map(async name => {
      const file = join(scratch, name);
      if (!(await stat(file)).isFile()) throw new Error(`Missing engine file: ${name}`);
      await copyFile(file, join(destination, name));
    }));
    await copyFile(fileURLToPath(new URL('./third-party.txt', import.meta.url)), join(destination, 'THIRD-PARTY.txt'));
    console.log('Bundled Vibe v0.6.17, FFmpeg, and the multilingual Whisper Base model for Windows x64.');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

await prepare();
