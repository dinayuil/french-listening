import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssetManager, RuntimeAssetError } from './runtime-download.mjs';
import {
  TRANSLATION_RUNTIME, VIBE_RUNTIME, WHISPER_MODELS, isTranslationRuntimeFile,
} from './release-assets.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ecoute-runtime-test-'));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

test('pins runtime and model assets with usable names', () => {
  assert.match(VIBE_RUNTIME.archive.sha256, /^[0-9a-f]{64}$/);
  assert.ok(VIBE_RUNTIME.archive.sizeBytes > 0);
  assert.deepEqual(VIBE_RUNTIME.files, ['vibe-server.exe', 'ffmpeg.exe']);

  assert.match(TRANSLATION_RUNTIME.archive.sha256, /^[0-9a-f]{64}$/);
  assert.equal(TRANSLATION_RUNTIME.archive.sizeBytes, 39_399_520);
  for (const name of TRANSLATION_RUNTIME.requiredFiles) {
    assert.ok(isTranslationRuntimeFile(name), `${name} should be extracted`);
  }
  assert.ok(isTranslationRuntimeFile('ggml-cpu-haswell.dll'));
  assert.equal(isTranslationRuntimeFile('llama-cli.exe'), false);

  assert.equal(WHISPER_MODELS.base.sizeBytes, 59_707_625);
  assert.match(WHISPER_MODELS.base.sha256, /^[0-9a-f]{64}$/);
});

test('downloads, verifies, and commits without leaving a partial file', async t => {
  const directory = await temporaryDirectory(t);
  const target = join(directory, 'asset.bin');
  const bytes = Buffer.from('verified runtime payload');
  const progress = [];
  const manager = createAssetManager({
    fetchImpl: async () => new Response(bytes),
    retryDelays: [],
  });

  const result = await manager.download('https://example.test/asset.bin', target, {
    sha256: sha256(bytes),
    sizeBytes: bytes.length,
    onProgress: (completed, total) => progress.push([completed, total]),
  });

  assert.equal(result.reused, false);
  assert.equal(await readFile(target, 'utf8'), bytes.toString());
  assert.deepEqual(progress.at(-1), [bytes.length, bytes.length]);
  assert.deepEqual(await readdir(directory), ['asset.bin']);
});

test('retries a transient network failure', async t => {
  const directory = await temporaryDirectory(t);
  const target = join(directory, 'asset.bin');
  const bytes = Buffer.from('second attempt');
  let calls = 0;
  const manager = createAssetManager({
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) throw new Error('connection reset');
      return new Response(bytes);
    },
    retryDelays: [1],
  });

  await manager.download('https://example.test/asset.bin', target, {
    sha256: sha256(bytes),
    sizeBytes: bytes.length,
  });

  assert.equal(calls, 2);
  assert.equal(await readFile(target, 'utf8'), bytes.toString());
});

test('rejects an integrity mismatch and cleans the staging file', async t => {
  const directory = await temporaryDirectory(t);
  const target = join(directory, 'asset.bin');
  const manager = createAssetManager({
    fetchImpl: async () => new Response(Buffer.from('wrong bytes')),
    retryDelays: [],
  });

  await assert.rejects(
    manager.download('https://example.test/asset.bin', target, {
      sha256: sha256(Buffer.from('expected bytes')),
      sizeBytes: Buffer.from('expected bytes').length,
    }),
    error => error instanceof RuntimeAssetError && error.code === 'integrity_mismatch',
  );
  assert.deepEqual(await readdir(directory), []);
});

test('reuses an already verified cache file without fetching', async t => {
  const directory = await temporaryDirectory(t);
  const target = join(directory, 'asset.bin');
  const bytes = Buffer.from('cached');
  await writeFile(target, bytes);
  let fetched = false;
  const manager = createAssetManager({
    fetchImpl: async () => {
      fetched = true;
      throw new Error('must not fetch');
    },
    retryDelays: [],
  });

  const result = await manager.download('https://example.test/asset.bin', target, {
    sha256: sha256(bytes),
    sizeBytes: bytes.length,
  });

  assert.equal(result.reused, true);
  assert.equal(fetched, false);
  assert.equal(await readFile(target, 'utf8'), bytes.toString());
});

test('shares one in-process download for concurrent calls', async () => {
  const manager = createAssetManager({ fetchImpl: async () => new Response('') });
  let calls = 0;
  const task = async () => {
    calls += 1;
    await sleep(5);
    return 'done';
  };

  const first = manager.singleFlight('shared-asset', task);
  const second = manager.singleFlight('shared-asset', task);
  assert.equal(first, second);
  assert.equal(await first, 'done');
  assert.equal(calls, 1);
});

test('honours an already aborted signal', async t => {
  const directory = await temporaryDirectory(t);
  const controller = new AbortController();
  controller.abort();
  const manager = createAssetManager({ fetchImpl: async () => new Response('') });

  await assert.rejects(
    manager.download('https://example.test/asset.bin', join(directory, 'asset.bin'), {
      signal: controller.signal,
      sizeBytes: 1,
    }),
    error => error instanceof RuntimeAssetError && error.code === 'aborted',
  );
});

test('cancels a hanging response stream and removes its staging file', async t => {
  const directory = await temporaryDirectory(t);
  const controller = new AbortController();
  const body = new ReadableStream({
    start(streamController) {
      streamController.enqueue(new TextEncoder().encode('partial'));
      // Deliberately never close: only the pipeline signal can end this.
    },
  });
  const manager = createAssetManager({
    fetchImpl: async () => new Response(body),
    retryDelays: [],
  });

  const download = manager.download(
    'https://example.test/asset.bin',
    join(directory, 'asset.bin'),
    { signal: controller.signal, sizeBytes: 100 },
  );
  await sleep(10);
  controller.abort();

  await assert.rejects(
    download,
    error => error instanceof RuntimeAssetError && error.code === 'aborted',
  );
  assert.deepEqual(await readdir(directory), []);
});
