import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAsrRuntime } from './asr-runtime.mjs';
import { createEngine } from './engine.mjs';
import { TRANSLATION_RUNTIME } from './release-assets.mjs';
import { createTranslation } from './translation.mjs';
import { createTranslationRuntime } from './translation-runtime.mjs';

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ecoute-lazy-runtime-test-'));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

async function missing(directory) {
  try {
    await readdir(directory);
    return false;
  } catch (error) {
    return error.code === 'ENOENT';
  }
}

function offlineManager() {
  return {
    calls: 0,
    async download() {
      this.calls += 1;
      throw new Error('unexpected runtime download');
    },
    async singleFlight() {
      this.calls += 1;
      throw new Error('unexpected runtime download');
    },
  };
}

test('desktop engines list models and start without downloading runtimes', async t => {
  const root = await temporaryDirectory(t);
  const dataDir = join(root, 'asr-data');
  const resourceDir = join(root, 'asr-resources');
  await mkdir(resourceDir, { recursive: true });

  const engine = createEngine({ dataDir, resourceDir });
  try {
    const models = await engine.listModels();
    assert.deepEqual(models.map(model => model.id), ['base', 'small', 'turbo']);
    assert.ok(models.every(model => model.installed === false));
  } finally {
    await engine.close();
  }
  assert.equal(await missing(join(dataDir, 'runtimes')), true);

  const translationData = join(root, 'translation-data');
  const translationResources = join(root, 'translation-resources');
  await mkdir(translationResources, { recursive: true });
  const translation = createTranslation({
    dataDir: translationData,
    resourceDir: translationResources,
  });
  try {
    const models = await translation.listModels();
    assert.deepEqual(models.map(model => model.id), ['hymt-7b', 'hymt-1.8b']);
    assert.ok(models.every(model => model.installed === false));
  } finally {
    await translation.close();
  }
  assert.equal(await missing(join(translationData, 'runtimes')), true);
});

test('an older bundled ASR directory is reused without any download', async t => {
  const root = await temporaryDirectory(t);
  const legacy = join(root, 'legacy-vibe');
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'vibe-server.exe'), Buffer.alloc(1_000_001));
  await writeFile(join(legacy, 'ffmpeg.exe'), Buffer.alloc(1_000_001));

  const manager = offlineManager();
  const runtime = createAsrRuntime({
    dataDir: join(root, 'data'),
    legacyDir: legacy,
    manager,
  });

  const paths = await runtime.ensure({});
  assert.equal(paths.root, legacy);
  assert.equal(paths.vibePath, join(legacy, 'vibe-server.exe'));
  assert.equal(paths.ffmpegPath, join(legacy, 'ffmpeg.exe'));
  assert.equal(manager.calls, 0);
});

test('an older bundled translation directory is reused when its build matches', async t => {
  const root = await temporaryDirectory(t);
  const legacy = join(root, 'legacy-translation');
  await mkdir(legacy, { recursive: true });
  for (const name of TRANSLATION_RUNTIME.requiredFiles) {
    await writeFile(join(legacy, name), 'x');
  }
  await writeFile(join(legacy, 'llama-server-impl.dll'), Buffer.alloc(1_000_001));
  await writeFile(join(legacy, 'ggml-cpu-x64.dll'), 'x');
  await writeFile(join(legacy, '.prepared.json'), JSON.stringify({
    runtime: TRANSLATION_RUNTIME.version,
  }));

  const manager = offlineManager();
  const runtime = createTranslationRuntime({
    dataDir: join(root, 'data'),
    legacyDir: legacy,
    manager,
  });

  const paths = await runtime.ensure({});
  assert.equal(paths.root, legacy);
  assert.equal(paths.serverPath, join(legacy, 'llama-server.exe'));
  assert.equal(manager.calls, 0);
});
