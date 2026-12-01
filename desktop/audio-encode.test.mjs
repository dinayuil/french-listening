import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { encodeArguments, encodeTranscriptAudio, SYNC_PROFILES } from './audio-encode.mjs';

// The packaged app ships this exact binary; a plain checkout may not have run
// `npm run desktop:prepare`, so the real-encode tests skip instead of failing.
const ffmpegPath = fileURLToPath(new URL('../build/vibe/ffmpeg.exe', import.meta.url));

async function exists(path) {
  return Boolean(await stat(path).catch(() => null));
}

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ecoute-audio-encode-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

// A minimal mono 16-bit PCM WAV; the encoder only needs a real audio stream.
function wavSilence({ seconds = 1, rate = 8000, channels = 1 } = {}) {
  const data = Buffer.alloc(rate * seconds * channels * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'latin1');
  header.write('fmt ', 12, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function opusChannels(bytes) {
  const index = bytes.indexOf('OpusHead');
  assert.ok(index >= 0, 'the file has no OpusHead identification header');
  return bytes[index + 9];
}

test('profiles cover the two user choices', () => {
  assert.deepEqual(Object.keys(SYNC_PROFILES).sort(), ['opus-24-mono', 'opus-32-stereo']);
  assert.deepEqual(SYNC_PROFILES['opus-24-mono'], { bitrate: '24k', channels: 1 });
  assert.deepEqual(SYNC_PROFILES['opus-32-stereo'], { bitrate: '32k', channels: 2 });
});

test('encode arguments never trim the timeline and always force Ogg', () => {
  const mono = encodeArguments({ source: 'in.mp4', destination: 'stage.tmp', profile: 'opus-24-mono' });
  assert.equal(mono.at(-1), 'stage.tmp');
  assert.equal(mono[mono.indexOf('-f') + 1], 'ogg');
  assert.equal(mono[mono.indexOf('-c:a') + 1], 'libopus');
  assert.equal(mono[mono.indexOf('-ac') + 1], '1');
  assert.equal(mono[mono.indexOf('-b:a') + 1], '24k');
  assert.equal(mono[mono.indexOf('-vbr') + 1], 'on');
  assert.equal(mono[mono.indexOf('-application') + 1], 'audio');
  // The exact original timeline is copied, so subtitle timing stays valid.
  for (const flag of ['-ss', '-to', '-t', '-shortest', '-af', '-filter:a']) {
    assert.ok(!mono.includes(flag), `${flag} must not trim or filter the timeline`);
  }
  assert.equal(mono[mono.indexOf('-map') + 1], '0:a:0');

  // A mono source with the stereo choice still asks for two channels.
  const stereo = encodeArguments({ source: 'in.wav', destination: 'stage.ogg', profile: 'opus-32-stereo' });
  assert.equal(stereo[stereo.indexOf('-ac') + 1], '2');
  assert.equal(stereo[stereo.indexOf('-b:a') + 1], '32k');

  assert.throws(() => encodeArguments({ source: 'in.mp4', destination: 'out.ogg', profile: 'opus-16-mono' }),
    /Unknown audio profile/);
});

test('a rejected encode leaves nothing behind and validates its inputs', async t => {
  const directory = await temporaryDirectory(t);
  const source = join(directory, 'source.wav');
  const destination = join(directory, 'out.ogg');
  await writeFile(source, wavSilence());

  await assert.rejects(
    encodeTranscriptAudio({ source, destination, profile: 'opus-16-mono', ffmpegPath }),
    /Unknown audio profile/,
  );
  await assert.rejects(
    encodeTranscriptAudio({ source: join(directory, 'missing.mp3'), destination,
      profile: 'opus-24-mono', ffmpegPath }),
    /source audio does not exist/,
  );
  await assert.rejects(
    encodeTranscriptAudio({ source, destination, profile: 'opus-24-mono',
      ffmpegPath: join(directory, 'missing-ffmpeg.exe') }),
    /FFmpeg does not exist/,
  );
  await assert.rejects(
    encodeTranscriptAudio({ source, destination: source, profile: 'opus-24-mono', ffmpegPath }),
    /must differ/,
  );

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    encodeTranscriptAudio({ source, destination, profile: 'opus-24-mono',
      ffmpegPath, signal: controller.signal }),
    error => error.name === 'AbortError',
  );
  assert.equal(await exists(destination), false);
});

test('real FFmpeg writes mono and stereo Ogg Opus into .tmp staging paths', async t => {
  if (process.platform !== 'win32' || !await exists(ffmpegPath)) {
    t.skip('build/vibe/ffmpeg.exe is not available');
    return;
  }
  const directory = await temporaryDirectory(t);
  const source = join(directory, 'source.wav');
  await writeFile(source, wavSilence({ seconds: 1 }));

  const monoPath = join(directory, 'mono.tmp');
  const mono = await encodeTranscriptAudio({
    source, destination: monoPath, profile: 'opus-24-mono', ffmpegPath,
  });
  const monoBytes = await readFile(monoPath);
  assert.equal(monoBytes.subarray(0, 4).toString('latin1'), 'OggS');
  assert.equal(opusChannels(monoBytes), 1);
  assert.equal(mono.profile, 'opus-24-mono');
  assert.equal(mono.size, monoBytes.length);
  assert.equal(mono.size, (await stat(monoPath)).size);
  assert.equal(mono.sha256, createHash('sha256').update(monoBytes).digest('hex'));

  // The same mono recording with the stereo choice becomes a two-channel file.
  const stereoPath = join(directory, 'stereo.tmp');
  const stereo = await encodeTranscriptAudio({
    source, destination: stereoPath, profile: 'opus-32-stereo', ffmpegPath,
  });
  assert.equal(stereo.profile, 'opus-32-stereo');
  assert.equal(opusChannels(await readFile(stereoPath)), 2);
  assert.notEqual(stereo.sha256, mono.sha256);
});
