import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, openAsBlob } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { createAsrRuntime } from './asr-runtime.mjs';
import { RuntimeAssetError, createAssetManager } from './runtime-download.mjs';
import { WHISPER_MODELS, WHISPER_REPOSITORY, WHISPER_REVISION } from './release-assets.mjs';

const MODEL_DIR = 'models';
const TEMP_DIR = 'tmp';

// Pinned whisper.cpp GGML files from ggerganov/whisper.cpp. The repository,
// revision, sizes, and SHA-256 values live in release-assets.mjs so the
// developer prepare script and the lazy downloader cannot drift apart.
const CATALOG = Object.freeze([
  Object.freeze({
    id: 'base',
    name: 'Base 多语（q5_1）',
    description: '体积最小、启动最快，适合日常对话和短视频。',
    ...WHISPER_MODELS.base,
  }),
  Object.freeze({
    id: 'small',
    name: 'Small 多语（q5_1）',
    description: '识别更稳，体积和速度比较均衡。',
    ...WHISPER_MODELS.small,
  }),
  Object.freeze({
    id: 'turbo',
    name: 'Large v3 Turbo（q5_0）',
    description: '准确率最高，下载和运行时占用也最大。',
    ...WHISPER_MODELS.turbo,
  }),
]);
const MODEL_BY_ID = new Map(CATALOG.map(model => [model.id, model]));

const MAX_INPUT_BYTES = 512 * 1024 * 1024;
const MAX_DECODED_BYTES = 1024 * 1024 * 1024;
const ENGINE_READY_TIMEOUT_MS = 30_000;
const DECODE_TIMEOUT_MS = 10 * 60_000;
const INFERENCE_TIMEOUT_MIN_MS = 10 * 60_000;
const INFERENCE_TIMEOUT_MAX_MS = 2 * 60 * 60_000;
const STALE_FILE_MS = 24 * 60 * 60_000;
const STDERR_TAIL_BYTES = 8 * 1024;
const WAV_BYTES_PER_SECOND = 16_000 * 2;

const AUDIO_EXTENSIONS = new Set([
  '.aac', '.aif', '.aiff', '.flac', '.m4a', '.m4b', '.m4v', '.mov', '.mp3',
  '.mp4', '.oga', '.ogg', '.opus', '.wav', '.webm', '.wma',
]);

// Demuxers verified against the FFmpeg 9.0.2 build shipped with Vibe 3.3.8.
// Keep this aligned with AUDIO_EXTENSIONS; do not add playlist/concat demuxers.
const DEMUXER_WHITELIST = 'mp3,mov,aac,wav,flac,ogg,matroska,asf,aiff';
const ANSI_ESCAPE = /\u001B\[[0-?]*[ -/]*[@-~]/g;

export class EngineError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'EngineError';
    this.code = code;
  }
}

function engineClosedError() {
  return new EngineError('engine_closed', '本地转录引擎已经关闭。');
}

function abortError(signal, fallback = '转录已取消。') {
  const reason = signal?.reason;
  if (reason instanceof EngineError) return reason;
  if (reason instanceof Error && reason.name === 'AbortError') {
    return new EngineError('aborted', fallback, { cause: reason });
  }
  return new EngineError('aborted', fallback, { cause: reason });
}

function toRuntimeError(error, signal, prefix) {
  if (signal?.aborted) return abortError(signal);
  if (error instanceof EngineError) return error;
  if (error instanceof RuntimeAssetError) {
    if (error.code === 'aborted') return abortError(signal);
    const code = error.code === 'integrity_mismatch'
      ? 'integrity_mismatch'
      : error.code === 'invalid_archive'
        ? 'runtime_invalid'
        : 'runtime_download_failed';
    return new EngineError(code, `${prefix}：${error.message}`, { cause: error });
  }
  return new EngineError(
    'runtime_download_failed',
    `${prefix}：${error?.message ?? '未知错误'}`,
    { cause: error },
  );
}

function publicModel(model, installed) {
  return {
    id: model.id,
    name: model.name,
    description: model.description,
    sizeBytes: model.sizeBytes,
    installed,
  };
}

function stripAnsi(value) {
  return value.replace(ANSI_ESCAPE, '');
}

function stderrSuffix(value) {
  const tail = stripAnsi(value).trim().split(/\r?\n/).filter(Boolean).slice(-4).join(' | ');
  return tail ? ` ${tail.slice(0, 600)}` : '';
}

// Vibe 0.6.17's streamed transcription reports whisper's real inference
// progress (0-100) and one event per segment. Rebuilding WebVTT from those
// segments matches the non-streaming endpoint's formatter
// (server/crates/vibe-server/src/server/format.rs), keeping the returned text
// unchanged while progress is available.
function vttTimestamp(seconds) {
  const milliseconds = Math.max(0, Math.round(seconds * 100)) * 10;
  const ms = milliseconds % 1000;
  const totalSeconds = Math.floor(milliseconds / 1000);
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60) % 60;
  const h = Math.floor(totalSeconds / 3600);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
    + `:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function formatVtt(segments) {
  let output = 'WEBVTT\n\n';
  segments.forEach((segment, index) => {
    if (index > 0) output += '\n';
    output += `${vttTimestamp(segment.start)} --> ${vttTimestamp(segment.end)}\n`
      + `${segment.text.trim()}\n`;
  });
  return output;
}

async function readTranscriptionStream(body, onPercent) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const segments = [];
  let buffer = '';
  let sawResult = false;

  function handleLine(line) {
    if (!line) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw new EngineError('invalid_response', '转录服务返回了无法解析的流式数据。');
    }
    switch (event?.type) {
      case 'progress': {
        const percent = Math.round(Number(event.progress));
        if (Number.isFinite(percent) && percent >= 0 && percent <= 100) onPercent(percent);
        return;
      }
      case 'segment':
        if (typeof event.start === 'number' && Number.isFinite(event.start)
          && typeof event.end === 'number' && Number.isFinite(event.end)
          && typeof event.text === 'string') {
          segments.push({ start: event.start, end: event.end, text: event.text });
        }
        return;
      case 'result':
        sawResult = true;
        return;
      case 'error': {
        const message = typeof event.message === 'string' && event.message.trim()
          ? event.message.trim().slice(0, 600)
          : '转录服务返回错误。';
        throw new EngineError(event.code === 'busy' ? 'busy' : 'transcription_failed', message);
      }
      default:
    }
  }

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        handleLine(buffer.slice(0, newline).trim());
        buffer = buffer.slice(newline + 1);
      }
    }
    buffer += decoder.decode();
    handleLine(buffer.trim());
  } finally {
    await reader.cancel().catch(() => {});
  }

  return { segments, sawResult };
}

function audioExtensionFromUrl(value) {
  try {
    const extension = extname(new URL(value).pathname).toLowerCase();
    return AUDIO_EXTENSIONS.has(extension) ? extension : '.bin';
  } catch {
    return '.bin';
  }
}

async function sizeMatches(path, sizeBytes) {
  const info = await stat(path).catch(() => null);
  return Boolean(info?.isFile() && info.size === sizeBytes);
}

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function raceWithAbort(promise, signal, fallback) {
  if (signal.aborted) return Promise.reject(abortError(signal, fallback));
  return new Promise((resolveRace, rejectRace) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectRace(abortError(signal, fallback));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveRace(value);
      },
      error => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectRace(error);
      },
    );
  });
}

function waitAtMost(promise, milliseconds) {
  return new Promise(resolve => {
    let done = false;
    let timer;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(finish, milliseconds);
    promise.then(finish, finish);
  });
}

function terminateChild(child, { tree = false } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise(resolve => {
    let timer;
    const finish = () => {
      if (timer) clearTimeout(timer);
      resolve();
    };
    child.once('exit', finish);
    if (process.platform === 'win32' && tree && child.pid) {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {});
      killer.on('exit', () => {});
    } else {
      try {
        child.kill('SIGTERM');
      } catch {}
    }
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      finish();
    }, 5_000);
  });
}

export function createEngine({ dataDir, resourceDir, downloadAudio } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new EngineError('invalid_config', 'createEngine 需要一个 dataDir。');
  }
  if (typeof resourceDir !== 'string' || !resourceDir.trim()) {
    throw new EngineError('invalid_config', 'createEngine 需要一个 resourceDir。');
  }

  const dataRoot = resolve(dataDir);
  const resources = resolve(resourceDir);
  const modelsDir = join(dataRoot, MODEL_DIR);
  const tempDir = join(dataRoot, TEMP_DIR);
  const assets = createAssetManager({ userAgent: 'ecoute-desktop-asr/0.1' });
  const asrRuntime = createAsrRuntime({
    dataDir: dataRoot,
    legacyDir: resources,
    manager: assets,
  });

  const inFlightDownloads = new Map();
  const bundledHashCache = new Map();

  let session = null;
  let activeRun = null;
  let activeCompletion = null;
  let busy = false;
  let closed = false;
  let closePromise = null;

  const ready = (async () => {
    await mkdir(modelsDir, { recursive: true });
    await mkdir(tempDir, { recursive: true });
    await cleanupStaleFiles(modelsDir, /\.partial(?:-|$)/);
    await cleanupStaleFiles(tempDir, /^(?:audio|decoded)-/);
  })().catch(error => {
    throw new EngineError('storage_unavailable', `无法准备本地转录目录：${error.message}`, { cause: error });
  });
  ready.catch(() => {});

  function ensureOpen() {
    if (closed) throw engineClosedError();
  }

  async function cleanupStaleFiles(directory, namePattern) {
    const now = Date.now();
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    await Promise.all(entries.map(async entry => {
      if (!entry.isFile() || !namePattern.test(entry.name)) return;
      const path = join(directory, entry.name);
      const info = await stat(path).catch(() => null);
      if (info && now - info.mtimeMs > STALE_FILE_MS) {
        await rm(path, { force: true }).catch(() => {});
      }
    }));
  }

  async function installedPath(model) {
    if (model.id === 'base') {
      const bundled = join(resources, model.file);
      const info = await stat(bundled).catch(() => null);
      if (info?.isFile() && info.size === model.sizeBytes) {
        const key = `${info.size}:${info.mtimeMs}`;
        let digest = bundledHashCache.get(key);
        if (!digest) {
          digest = hashFile(bundled).catch(error => {
            bundledHashCache.delete(key);
            throw error;
          });
          bundledHashCache.set(key, digest);
        }
        try {
          if (await digest === model.sha256) return bundled;
        } catch {
          // An unreadable bundled model is treated as not installed.
        }
      }
    }

    const own = join(modelsDir, `${model.id}.bin`);
    if (await sizeMatches(own, model.sizeBytes)) return own;
    return null;
  }

  function spawnSession(model, modelPath, runtime) {
    if (!existsSync(runtime.vibePath)) {
      throw new EngineError('engine_missing', `找不到转录引擎：${runtime.vibePath}`);
    }

    const env = { ...process.env };
    if (existsSync(runtime.ffmpegPath)) env.VIBE_SERVER_FFMPEG_PATH = runtime.ffmpegPath;

    const child = spawn(
      runtime.vibePath,
      ['serve', modelPath, '--host', '127.0.0.1', '--port', '0'],
      {
        cwd: runtime.root,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const current = {
      child,
      modelId: model.id,
      modelPath,
      runtimeKey: runtime.key,
      port: null,
      exited: false,
      stderr: '',
      controller: new AbortController(),
      ready: null,
    };

    current.ready = new Promise((resolveReady, rejectReady) => {
      let stdoutBuffer = '';
      let settled = false;
      const timer = setTimeout(() => {
        fail(new EngineError('engine_start_timeout', '转录引擎启动超时。'));
      }, ENGINE_READY_TIMEOUT_MS);

      function succeed(port) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveReady(port);
      }

      function fail(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectReady(error);
      }

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (settled) return;
        stdoutBuffer += chunk;
        let newline;
        while ((newline = stdoutBuffer.indexOf('\n')) !== -1) {
          const line = stdoutBuffer.slice(0, newline).trim();
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          if (!line) continue;
          try {
            const message = JSON.parse(line);
            if (message?.status === 'ready' && Number.isInteger(message.port)
              && message.port > 0 && message.port < 65_536) {
              succeed(message.port);
              return;
            }
          } catch {}
        }
        if (stdoutBuffer.length > 64 * 1024) stdoutBuffer = stdoutBuffer.slice(-64 * 1024);
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        current.stderr = (current.stderr + chunk).slice(-STDERR_TAIL_BYTES);
      });

      child.on('error', error => {
        current.exited = true;
        current.controller.abort(new EngineError(
          'engine_spawn_failed',
          `无法启动转录引擎：${error.message}`,
          { cause: error },
        ));
        fail(new EngineError('engine_spawn_failed', `无法启动转录引擎：${error.message}`, { cause: error }));
      });

      child.on('exit', (code, signal) => {
        current.exited = true;
        const crash = new EngineError(
          'engine_crashed',
          `转录引擎意外退出（${code ?? signal ?? '未知状态'}）。${stderrSuffix(current.stderr)}`,
        );
        current.controller.abort(crash);
        if (session === current) session = null;
        fail(crash);
      });
    });

    return current;
  }

  async function discardSession(reason) {
    const current = session;
    session = null;
    if (!current) return;
    current.controller.abort(reason ?? new EngineError('engine_stopped', '转录引擎已停止。'));
    if (!current.exited) await terminateChild(current.child, { tree: true });
    current.ready.catch(() => {});
  }

  async function ensureSession(model, modelPath, runtime, signal) {
    ensureOpen();
    if (signal.aborted) throw abortError(signal);
    if (session && !session.exited && session.modelPath === modelPath
      && session.runtimeKey === runtime.key) {
      return session;
    }

    await discardSession();
    ensureOpen();
    if (signal.aborted) throw abortError(signal);

    const current = spawnSession(model, modelPath, runtime);
    session = current;
    try {
      current.port = await raceWithAbort(current.ready, signal, '转录启动已取消。');
      return current;
    } catch (error) {
      if (session === current) session = null;
      if (!current.exited) await terminateChild(current.child, { tree: true });
      current.ready.catch(() => {});
      if (closed) throw engineClosedError();
      if (error instanceof EngineError) throw error;
      throw new EngineError('engine_spawn_failed', `无法启动转录引擎：${error.message}`, { cause: error });
    }
  }

  async function decodeAudio(inputPath, outputPath, ffmpegPath, signal) {
    ensureOpen();
    if (signal.aborted) throw abortError(signal, '音频解码已取消。');
    if (!existsSync(ffmpegPath)) {
      throw new EngineError('ffmpeg_missing', `找不到 FFmpeg：${ffmpegPath}`);
    }

    await new Promise((resolveDecode, rejectDecode) => {
      const child = spawn(
        ffmpegPath,
        [
          '-nostdin',
          '-protocol_whitelist', 'file,pipe',
          '-format_whitelist', DEMUXER_WHITELIST,
          '-hide_banner',
          '-loglevel', 'error',
          '-i', inputPath,
          '-map', '0:a:0',
          '-ac', '1',
          '-ar', '16000',
          '-c:a', 'pcm_s16le',
          '-f', 'wav',
          outputPath,
        ],
        {
          cwd: dirname(ffmpegPath),
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      );

      let stderr = '';
      let settled = false;
      let aborted = null;

      const finish = error => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        if (error) rejectDecode(error);
        else resolveDecode();
      };

      const onAbort = () => {
        aborted = abortError(signal, '音频解码已取消。');
        terminateChild(child).then(() => finish(aborted), () => finish(aborted));
      };

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES);
      });
      child.on('error', error => finish(new EngineError(
        'decode_failed',
        `无法启动 FFmpeg：${error.message}`,
        { cause: error },
      )));
      child.on('exit', (code, exitSignal) => {
        if (aborted) return finish(aborted);
        if (code === 0) return finish();
        finish(new EngineError(
          'decode_failed',
          `FFmpeg 无法解码这段音频（${code ?? exitSignal ?? '未知状态'}）。${stderrSuffix(stderr)}`,
        ));
      });

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function transcribe({ modelId, audioUrl, filePath, signal, onProgress } = {}) {
    ensureOpen();
    if (busy) throw new EngineError('busy', '已经有一个转录任务在运行。');

    const hasUrl = typeof audioUrl === 'string' && audioUrl.trim().length > 0;
    const hasPath = typeof filePath === 'string' && filePath.trim().length > 0;
    if (hasUrl === hasPath) {
      throw new EngineError('invalid_input', '必须提供 audioUrl 或 filePath 中的一个。');
    }

    const model = MODEL_BY_ID.get(modelId);
    if (!model) throw new EngineError('unknown_model', `未知的模型：${String(modelId)}`);
    if (hasUrl && typeof downloadAudio !== 'function') {
      throw new EngineError('invalid_config', 'createEngine 没有提供 downloadAudio。');
    }

    let parsedUrl = null;
    if (hasUrl) {
      try {
        parsedUrl = new URL(audioUrl);
      } catch {
        throw new EngineError('invalid_input', 'audioUrl 不是有效的网址。');
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new EngineError('invalid_input', 'audioUrl 必须是 http(s) 地址。');
      }
    }

    ensureOpen();
    if (busy) throw new EngineError('busy', '已经有一个转录任务在运行。');

    const run = new AbortController();
    const combined = signal ? AbortSignal.any([run.signal, signal]) : run.signal;
    if (combined.aborted) throw abortError(combined);

    busy = true;
    activeRun = run;
    const completion = {};
    completion.promise = new Promise(resolveCompletion => {
      completion.resolve = resolveCompletion;
    });
    activeCompletion = completion;

    let downloadedPath = null;
    let decodedPath = null;
    let usingSession = false;
    let reportedPercent = 0;

    // Progress is best-effort: a renderer callback must never break a long run.
    const report = progress => {
      if (typeof onProgress !== 'function') return;
      try {
        onProgress(progress);
      } catch {}
    };

    try {
      report({ phase: 'prepare' });
      await ready;
      ensureOpen();
      if (combined.aborted) throw abortError(combined);

      let modelPath = await installedPath(model);
      if (combined.aborted) throw abortError(combined);
      if (!modelPath) {
        // The renderer only starts a download after the user asks to generate
        // subtitles ("下载并生成字幕"). The same task signal cancels it.
        report({ phase: 'download', completed: 0, total: model.sizeBytes });
        await downloadModel(model.id, {
          signal: combined,
          onProgress: progress => {
            if (progress?.phase === 'download') report(progress);
          },
        });
        if (combined.aborted) throw abortError(combined);
        modelPath = await installedPath(model);
        if (!modelPath) {
          throw new EngineError('model_not_installed', `模型 ${model.name} 尚未下载。`);
        }
      }

      const runtime = await asrRuntime.ensure({
        signal: combined,
        onProgress: (completed, total) => report({ phase: 'runtime', completed, total }),
      }).catch(error => {
        throw toRuntimeError(error, combined, '无法下载本地转录引擎');
      });
      if (combined.aborted) throw abortError(combined);

      let inputPath;
      if (hasUrl) {
        if (combined.aborted) throw abortError(combined);
        downloadedPath = join(tempDir, `audio-${randomUUID()}${audioExtensionFromUrl(parsedUrl)}`);
        try {
          await downloadAudio(parsedUrl.href, downloadedPath, { signal: combined });
        } catch (error) {
          if (combined.aborted) throw abortError(combined);
          if (error instanceof EngineError) throw error;
          throw new EngineError('download_failed', `远程音频下载失败：${error.message}`, { cause: error });
        }
        if (combined.aborted) throw abortError(combined);
        const info = await stat(downloadedPath).catch(() => null);
        if (!info?.isFile() || info.size === 0) {
          throw new EngineError('download_failed', '远程音频下载完成，但没有得到可用的文件。');
        }
        if (info.size > MAX_INPUT_BYTES) {
          throw new EngineError('input_too_large', '远程音频超过 512 MB 的上限。');
        }
        inputPath = downloadedPath;
      } else {
        inputPath = resolve(filePath);
        const info = await stat(inputPath).catch(() => null);
        if (!info?.isFile()) {
          throw new EngineError('invalid_input', `找不到音频文件：${inputPath}`);
        }
        if (info.size > MAX_INPUT_BYTES) {
          throw new EngineError('input_too_large', '本地音频超过 512 MB 的上限。');
        }
        if (info.size === 0) throw new EngineError('invalid_input', '音频文件是空的。');
      }

      const decodeTimer = setTimeout(() => {
        run.abort(new EngineError('timeout', '音频解码超时。'));
      }, DECODE_TIMEOUT_MS);
      decodedPath = join(tempDir, `decoded-${randomUUID()}.wav`);
      report({ phase: 'decode' });
      try {
        await decodeAudio(inputPath, decodedPath, runtime.ffmpegPath, combined);
      } finally {
        clearTimeout(decodeTimer);
      }
      if (combined.aborted) throw abortError(combined);

      const decodedInfo = await stat(decodedPath).catch(() => null);
      if (!decodedInfo?.isFile() || decodedInfo.size <= 44) {
        throw new EngineError('decode_failed', 'FFmpeg 没有生成可用的 WAV 音频。');
      }
      if (decodedInfo.size > MAX_DECODED_BYTES) {
        throw new EngineError('input_too_large', '解码后的音频超过 1 GB 的上限。');
      }

      if (!session || session.exited || session.modelPath !== modelPath
        || session.runtimeKey !== runtime.key) {
        report({ phase: 'starting' });
      }
      const current = await ensureSession(model, modelPath, runtime, combined);
      usingSession = true;
      if (combined.aborted) {
        const reason = abortError(combined);
        await discardSession(reason);
        throw reason;
      }
      const requestSignal = AbortSignal.any([combined, current.controller.signal]);
      const durationSeconds = (decodedInfo.size - 44) / WAV_BYTES_PER_SECOND;
      const requestTimeoutMs = Math.min(
        INFERENCE_TIMEOUT_MAX_MS,
        Math.max(INFERENCE_TIMEOUT_MIN_MS, Math.ceil(durationSeconds * 4_000)),
      );
      const inferenceTimer = setTimeout(() => {
        run.abort(new EngineError('timeout', '转录超时，请尝试更短的音频或更小的模型。'));
      }, requestTimeoutMs);

      try {
        const form = new FormData();
        form.set('file', await openAsBlob(decodedPath, { type: 'audio/wav' }), basename(decodedPath));
        form.set('language', 'fr');
        form.set('response_format', 'vtt');
        form.set('stream', 'true');

        const response = await fetch(
          `http://127.0.0.1:${current.port}/v1/audio/transcriptions`,
          { method: 'POST', body: form, signal: requestSignal },
        );

        if (!response.ok) {
          const body = await response.text();
          let message = body.trim().slice(0, 600);
          let code = 'transcription_failed';
          try {
            const parsed = JSON.parse(body);
            if (parsed?.error?.message) message = parsed.error.message;
            if (parsed?.error?.code === 'busy' || response.status === 429) code = 'busy';
          } catch {}
          throw new EngineError(
            code,
            message || `转录服务返回 HTTP ${response.status}。`,
          );
        }
        if (!response.body) {
          throw new EngineError('invalid_response', '转录服务没有返回流式响应。');
        }

        report({ phase: 'transcribe', completed: 0, total: 100 });
        const { segments, sawResult } = await readTranscriptionStream(response.body, percent => {
          if (percent <= reportedPercent) return;
          reportedPercent = percent;
          report({ phase: 'transcribe', completed: percent, total: 100 });
        });

        if (requestSignal.aborted) {
          const reason = abortError(requestSignal);
          if (usingSession) await discardSession(reason);
          throw reason;
        }
        if (!sawResult) {
          throw new EngineError('invalid_response', '转录服务没有返回完整的转录结果。');
        }
        report({ phase: 'format' });
        usingSession = false;
        return { text: formatVtt(segments), type: 'vtt' };
      } catch (error) {
        if (requestSignal.aborted) {
          const reason = abortError(requestSignal);
          if (usingSession) await discardSession(reason);
          throw reason;
        }
        if (error instanceof EngineError) throw error;
        throw new EngineError('transcription_failed', `转录失败：${error.message}`, { cause: error });
      } finally {
        clearTimeout(inferenceTimer);
      }
    } catch (error) {
      if (error instanceof EngineError) throw error;
      if (combined.aborted) throw abortError(combined);
      if (closed) throw engineClosedError();
      throw new EngineError('transcription_failed', `转录失败：${error.message}`, { cause: error });
    } finally {
      if (downloadedPath) await rm(downloadedPath, { force: true }).catch(() => {});
      if (decodedPath) await rm(decodedPath, { force: true }).catch(() => {});
      if (activeRun === run) activeRun = null;
      if (activeCompletion === completion) activeCompletion = null;
      completion.resolve();
      busy = false;
    }
  }

  async function performModelDownload(model, signal, emit) {
    ensureOpen();
    const url = 'https://huggingface.co/'
      + `${WHISPER_REPOSITORY}/resolve/${WHISPER_REVISION}/${encodeURIComponent(model.file)}`
      + '?download=true';
    try {
      await assets.download(url, join(modelsDir, `${model.id}.bin`), {
        sha256: model.sha256,
        sizeBytes: model.sizeBytes,
        signal,
        timeoutMs: 30 * 60_000,
        headers: { Accept: 'application/octet-stream' },
        onProgress: (completed, total) => emit({ phase: 'download', completed, total }),
      });
    } catch (error) {
      if (signal?.aborted) {
        const reason = signal.reason;
        if (reason instanceof EngineError) throw reason;
        throw engineClosedError();
      }
      if (error instanceof RuntimeAssetError) {
        const code = error.code === 'integrity_mismatch' ? 'integrity_mismatch' : 'download_failed';
        throw new EngineError(code, `下载 ${model.name} 失败：${error.message}`, { cause: error });
      }
      throw new EngineError(
        'download_failed',
        `下载 ${model.name} 失败：${error?.message ?? '未知错误'}`,
        { cause: error },
      );
    }
    return publicModel(model, true);
  }

  async function listModels() {
    await ready;
    const result = await Promise.all(CATALOG.map(async model => {
      const installed = await installedPath(model).catch(() => null);
      return publicModel(model, Boolean(installed));
    }));
    return result;
  }

  async function downloadModel(id, { signal, onProgress } = {}) {
    ensureOpen();
    await ready;
    ensureOpen();

    const model = MODEL_BY_ID.get(id);
    if (!model) throw new EngineError('unknown_model', `未知的模型：${String(id)}`);

    const existing = await installedPath(model);
    ensureOpen();
    if (existing) return publicModel(model, true);

    let job = inFlightDownloads.get(model.id);
    if (!job) {
      const controller = new AbortController();
      job = { controller, listeners: new Set(), promise: null };
      job.promise = (async () => {
        const nowInstalled = await installedPath(model);
        ensureOpen();
        if (nowInstalled) return publicModel(model, true);
        return performModelDownload(model, controller.signal, progress => {
          for (const listener of job.listeners) {
            try {
              listener(progress);
            } catch {}
          }
        });
      })();
      inFlightDownloads.set(model.id, job);
      job.promise.finally(() => {
        if (inFlightDownloads.get(model.id) === job) inFlightDownloads.delete(model.id);
      }).catch(() => {});
    }

    const listens = typeof onProgress === 'function';
    if (listens) job.listeners.add(onProgress);
    let removeAbort = null;
    try {
      if (signal) {
        if (signal.aborted) {
          const reason = abortError(signal);
          job.controller.abort(reason);
          throw reason;
        }
        const onAbort = () => job.controller.abort(abortError(signal));
        signal.addEventListener('abort', onAbort, { once: true });
        removeAbort = () => signal.removeEventListener('abort', onAbort);
      }
      return await job.promise;
    } finally {
      if (listens) job.listeners.delete(onProgress);
      removeAbort?.();
    }
  }

  async function close() {
    if (closePromise) return closePromise;
    closed = true;
    const reason = engineClosedError();
    const pendingRun = activeCompletion?.promise;
    const downloads = [...inFlightDownloads.values()];
    activeRun?.abort(reason);
    for (const job of downloads) job.controller.abort(reason);
    closePromise = (async () => {
      await discardSession(reason);
      if (pendingRun) await waitAtMost(pendingRun, 5_000);
      await Promise.allSettled(downloads.map(job => job.promise));
    })();
    return closePromise;
  }

  async function releaseModel() {
    ensureOpen();
    if (busy) throw new EngineError('busy', '请等字幕转录完成后再翻译。');
    await discardSession();
  }

  async function ensureFfmpeg({ signal } = {}) {
    ensureOpen();
    return (await asrRuntime.ensure({ signal })).ffmpegPath;
  }

  return { listModels, downloadModel, transcribe, releaseModel, ensureFfmpeg, close };
}
