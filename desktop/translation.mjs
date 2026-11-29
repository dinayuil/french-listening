/**
 * Standalone local French-to-Chinese translation.
 *
 * The renderer decides when translation happens. This module only groups the
 * French source into semantic paragraphs, downloads the official Hy-MT2 GGUF
 * files on demand, and runs the official llama.cpp b12846 Vulkan server on a
 * private loopback port for one task. The server is stopped after the task.
 *
 * Models: <dataDir>/translation/models/<official file name>.
 * Runtime: <resourceDir>/llama-server.exe plus its DLLs.
 */

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MODELS = Object.freeze([
  Object.freeze({
    id: 'hymt-7b',
    name: 'Hy-MT2 7B（Q4_K_M）',
    file: 'Hy-MT2-7B-Q4_K_M.gguf',
    repository: 'tencent/Hy-MT2-7B-GGUF',
    revision: 'ab8472660ac61fac25f1af43fac2599d52a8a775',
    sizeBytes: 4_624_648_896,
    sha256: '9f96256500f3fc1ab4d64336b58f52a949a95ad7516b0c229476eef782f9f77b',
  }),
  Object.freeze({
    id: 'hymt-1.8b',
    name: 'Hy-MT2 1.8B（Q4_K_M）',
    file: 'Hy-MT2-1.8B-Q4_K_M.gguf',
    repository: 'tencent/Hy-MT2-1.8B-GGUF',
    revision: 'a0c709d9fac510f2c807aa3af52872340dc37a4a',
    sizeBytes: 1_133_080_448,
    sha256: 'dc5f44fcf1fa496ee7ad725982c0c8c553a4de00259b53af84c4b89fb0c06699',
  }),
]);
const MODEL_BY_ID = new Map(MODELS.map(model => [model.id, model]));

const CONTEXT_SIZE = 8_192;
const MAX_OUTPUT_TOKENS = 4_096;
const BACKGROUND_CHARS = 700;
const START_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MIN_MS = 3 * 60_000;
const REQUEST_TIMEOUT_MAX_MS = 15 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const STDERR_TAIL_BYTES = 16 * 1024;
const STALE_FILE_MS = 24 * 60 * 60_000;
const THREADS = Math.max(1, Math.min(8, availableParallelism() - 1));

const MAX_CUES = 20_000;
const MAX_PARAGRAPHS = 2_000;
const MAX_CUE_CHARS = 20_000;
const MAX_TOTAL_CHARS = 1_500_000;
const MAX_BLOCK_CHARS = 3_000;
const TARGET_BLOCK_CHARS = 1_400;
const MIN_GROUP_CHARS = 80;
const PAUSE_BREAK_SECONDS = 1.2;
const STRONG_PAUSE_SECONDS = 3;
const ABBREVIATION = /\b(?:m|mme|mm|mlle|mmes|mlles|dr|pr|st|ste|etc|cf|ex|env|av|bd|no|nos|art|vol|p|pp|ed|fig|coll|chap|t)\./giu;
const INITIAL = /\b\p{Lu}\./gu;
const SENTENCE_END = /[.!?…][""''»”’)\]]*\s+/gu;
const CLAUSE_END = /[;:,.!?…—–]\s+/gu;
const GRAPHEMES = new Intl.Segmenter('fr', { granularity: 'grapheme' });

export class TranslationError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'TranslationError';
    this.code = code;
  }
}

function fail(code, message, cause) {
  throw new TranslationError(code, message, cause ? { cause } : undefined);
}

function abortError(signal, fallback = '翻译已取消。') {
  if (signal?.reason instanceof TranslationError) return signal.reason;
  return new TranslationError('aborted', fallback, { cause: signal?.reason });
}

const sleep = milliseconds => new Promise(resolveSleep => setTimeout(resolveSleep, milliseconds));
const modelInfo = (model, installed) => ({
  id: model.id,
  name: model.name,
  sizeBytes: model.sizeBytes,
  installed,
});

/* --------------------------------------------------------------------------
   Source grouping
   -------------------------------------------------------------------------- */

function list(value, field, limit) {
  if (value == null) return [];
  if (!Array.isArray(value)) fail('invalid_input', `${field} 必须是数组。`);
  if (value.length > limit) fail('input_too_large', `${field} 的数量超过上限（${limit}）。`);
  return value;
}

function sourceText(value, field, limit) {
  if (typeof value !== 'string') fail('invalid_input', `${field} 必须是字符串。`);
  if (value.length > limit) fail('input_too_large', `${field} 过长（上限 ${limit} 字符）。`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
    fail('invalid_input', `${field} 含有控制字符。`);
  }
  return value.replace(/\r\n?/g, '\n');
}

function guardAbbreviations(text) {
  return text
    .replace(ABBREVIATION, match => `${match.slice(0, -1)}\u0000`)
    .replace(INITIAL, match => `${match.slice(0, -1)}\u0000`);
}

function takeSentencePieces(text) {
  const complete = [];
  let last = 0;
  for (const match of guardAbbreviations(text).matchAll(SENTENCE_END)) {
    const end = match.index + match[0].length;
    const piece = text.slice(last, end).trim();
    if (piece) complete.push({ text: piece, end });
    last = end;
  }
  let rest = text.slice(last);
  if (/[.!?…][""''»”’)\]]*$/u.test(guardAbbreviations(rest))) {
    const piece = rest.trim();
    if (piece) complete.push({ text: piece, end: text.length });
    rest = '';
  }
  return { complete, rest };
}

function splitSentences(text) {
  const { complete, rest } = takeSentencePieces(text);
  if (rest.trim()) complete.push({ text: rest.trim() });
  return complete.map(item => item.text);
}

function codePointCut(text, limit) {
  let cut = Math.max(1, Math.min(limit, text.length - 1));
  const code = text.charCodeAt(cut);
  if (code >= 0xdc00 && code <= 0xdfff) {
    cut = cut > 1 ? cut - 1 : Math.min(cut + 1, text.length);
  }
  return Math.max(1, Math.min(cut, text.length));
}

function graphemeCut(text, limit) {
  let cut = 0;
  for (const { segment, index } of GRAPHEMES.segment(text)) {
    if (index + segment.length > limit) break;
    cut = index + segment.length;
  }
  // One enormous grapheme still has to be cut somewhere safe.
  return cut || codePointCut(text, Math.min(limit, text.length));
}

function chooseCut(text, limit, target) {
  const ceiling = Math.max(1, Math.min(limit, text.length - 1));
  const preferred = Math.min(target, ceiling);
  const nearest = positions => {
    let chosen = 0;
    for (const position of positions) {
      if (position < 1 || position > ceiling) continue;
      if (!chosen || Math.abs(position - preferred) < Math.abs(chosen - preferred)) {
        chosen = position;
      }
    }
    return chosen;
  };

  // Only a window around the allowed cut matters, which keeps this linear.
  const window = guardAbbreviations(text.slice(0, Math.min(text.length, ceiling + 32)));
  let cut = nearest([...window.matchAll(SENTENCE_END)]
    .map(match => match.index + match[0].length));
  if (!cut) {
    cut = nearest([...window.matchAll(CLAUSE_END)].map(match => match.index + 1));
  }
  if (!cut) {
    const spaces = [];
    for (let index = 1; index <= ceiling; index += 1) {
      if (/\s/u.test(text[index - 1])) spaces.push(index);
    }
    cut = nearest(spaces);
  }
  return cut || graphemeCut(text.slice(0, Math.min(text.length, preferred + 32)), preferred);
}

function splitLongText(text, limit = MAX_BLOCK_CHARS, target = TARGET_BLOCK_CHARS) {
  const pieces = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const cut = Math.max(1, Math.min(chooseCut(rest, limit, target), rest.length - 1));
    const piece = rest.slice(0, cut).trim();
    if (piece) pieces.push(piece);
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

function sentencesFromCues(cues) {
  const sentences = [];
  let buffer = null;

  const emit = (text, start, end, speaker, hard = false) => {
    if (!text) return;
    if (text.length > MAX_BLOCK_CHARS) {
      for (const piece of splitLongText(text)) {
        sentences.push({ start, end, text: piece, speaker: false, hard: true });
      }
      return;
    }
    sentences.push({ start, end, text, speaker, hard });
  };

  const flush = () => {
    if (!buffer) return;
    emit(buffer.text, buffer.start, buffer.end, buffer.speaker);
    buffer = null;
  };

  // Keep only the unfinished tail, so the buffer stays bounded by the cap.
  const keepTail = (text, start, end, speaker) => {
    if (!text) return null;
    if (text.length <= MAX_BLOCK_CHARS) return { text, start, end, speaker };
    const pieces = splitLongText(text);
    const last = pieces.pop();
    for (const piece of pieces) {
      sentences.push({ start, end, text: piece, speaker: false, hard: true });
    }
    return last ? { text: last, start, end, speaker } : null;
  };

  for (const cue of cues) {
    // A clear silence ends a punctuation-light sentence at a semantic pause.
    if (buffer && cue.start - buffer.end >= STRONG_PAUSE_SECONDS) flush();
    for (const line of cue.text.split('\n')
      .map(value => value.replace(/[ \t\f\v]+/g, ' ').trim())
      .filter(Boolean)) {
      const speaker = /^[-–—]\s*/u.test(line);
      if (speaker && buffer) flush();

      const hadBuffer = Boolean(buffer);
      const oldText = hadBuffer ? buffer.text : '';
      const oldStart = hadBuffer ? buffer.start : cue.start;
      const oldEnd = hadBuffer ? buffer.end : cue.end;
      const oldSpeaker = hadBuffer ? buffer.speaker : false;
      const lineStart = hadBuffer ? oldText.length + 1 : 0;
      const combined = hadBuffer ? `${oldText} ${line}` : line;
      const { complete, rest } = takeSentencePieces(combined);

      let cursor = 0;
      let first = true;
      let start = oldStart;
      const mergedEnd = Math.max(oldEnd, cue.end);
      const firstSpeaker = hadBuffer ? oldSpeaker : speaker;
      for (const item of complete) {
        const spansCue = cursor < lineStart && item.end > lineStart;
        if (item.text.length > MAX_BLOCK_CHARS && spansCue) {
          // A huge sentence crossing the cue edge: keep each side on its cues.
          emit(combined.slice(cursor, lineStart).trim(), start, oldEnd, first && firstSpeaker, true);
          emit(combined.slice(lineStart, item.end).trim(), cue.start, cue.end, false, true);
        } else {
          const end = item.end <= lineStart
            ? oldEnd
            : (cursor >= lineStart ? cue.end : mergedEnd);
          emit(item.text, start, end, first && firstSpeaker);
        }
        cursor = item.end;
        first = false;
        start = cue.start;
      }

      const tail = rest.trim();
      const tailSpeaker = first ? firstSpeaker : false;
      if (!tail) {
        buffer = null;
      } else if (cursor >= lineStart) {
        buffer = keepTail(tail, cue.start, cue.end, tailSpeaker);
      } else if (tail.length <= MAX_BLOCK_CHARS) {
        // It still fits, so keep the normal grouped sentence across cues.
        buffer = { text: tail, start: oldStart, end: mergedEnd, speaker: tailSpeaker };
      } else {
        // Only an over-cap unfinished sentence falls back to the cue edge.
        emit(combined.slice(cursor, lineStart).trim(), oldStart, oldEnd, tailSpeaker);
        buffer = keepTail(line, cue.start, cue.end, false);
      }
    }
  }

  flush();
  return sentences;
}

function groupSentences(sentences) {
  const blocks = [];
  let current = null;
  const timed = value => typeof value.start === 'number' && typeof value.end === 'number';
  const nextBlock = value => ({
    text: value.text,
    start: value.start ?? null,
    end: value.end ?? null,
    hard: Boolean(value.hard),
  });

  for (const sentence of sentences) {
    if (!current) {
      current = nextBlock(sentence);
      continue;
    }

    const nextChars = current.text.length + 1 + sentence.text.length;
    const gap = timed(current) && timed(sentence)
      ? Math.max(0, sentence.start - current.end)
      : 0;
    const breakHere = current.hard
      || Boolean(sentence.hard)
      || nextChars > MAX_BLOCK_CHARS
      || (sentence.speaker && current.text.length > 0)
      || gap >= STRONG_PAUSE_SECONDS
      || (gap >= PAUSE_BREAK_SECONDS && current.text.length >= MIN_GROUP_CHARS)
      || (current.text.length >= TARGET_BLOCK_CHARS && nextChars > TARGET_BLOCK_CHARS);

    if (breakHere) {
      blocks.push(current);
      current = nextBlock(sentence);
    } else {
      current.text += ` ${sentence.text}`;
      if (timed(current) && timed(sentence)) {
        current.start = Math.min(current.start, sentence.start);
        current.end = Math.max(current.end, sentence.end);
      }
    }
  }

  if (current) blocks.push(current);
  return blocks.map(({ start, end, text }) => ({ start, end, text }));
}

/**
 * Group French cues or plain paragraphs into semantic translation units.
 * Synchronous so the renderer can show source paragraphs and let the user type
 * Chinese before installing a model.
 *
 * @param {{cues?: Array<{start:number,end:number,text:string}>, paragraphs?: string[]}} [input]
 * @returns {Array<{start:number|null,end:number|null,text:string}>}
 */
export function translationParagraphs({ cues, paragraphs } = {}) {
  const cueList = list(cues, 'cues', MAX_CUES);
  const paragraphList = list(paragraphs, 'paragraphs', MAX_PARAGRAPHS);
  if (cueList.length && paragraphList.length) {
    fail('invalid_input', '带时间轴的字幕和纯文本段落不能同时提供。');
  }

  let totalChars = 0;
  if (cueList.length) {
    const normalized = [];
    cueList.forEach((cue, index) => {
      if (!cue || typeof cue !== 'object' || Array.isArray(cue)) {
        fail('invalid_input', `第 ${index + 1} 条字幕格式不正确。`);
      }
      const { start, end } = cue;
      if (typeof start !== 'number' || !Number.isFinite(start) || start < 0
        || typeof end !== 'number' || !Number.isFinite(end) || end < start) {
        fail('invalid_input', `第 ${index + 1} 条字幕的时间轴无效。`);
      }
      const text = sourceText(cue.text, `第 ${index + 1} 条字幕`, MAX_CUE_CHARS);
      totalChars += text.length;
      if (totalChars > MAX_TOTAL_CHARS) fail('input_too_large', '字幕总长度超过上限。');
      if (text.trim()) normalized.push({ start, end, text, index });
    });

    normalized.sort((a, b) => a.start - b.start || a.end - b.end || a.index - b.index);
    return groupSentences(sentencesFromCues(normalized));
  }

  const normalized = [];
  for (const [index, value] of paragraphList.entries()) {
    const text = sourceText(value, `第 ${index + 1} 段`, MAX_TOTAL_CHARS)
      .replace(/\s+/g, ' ').trim();
    if (!text) continue;
    totalChars += text.length;
    if (totalChars > MAX_TOTAL_CHARS) fail('input_too_large', '段落总长度超过上限。');
    normalized.push(text);
  }

  const blocks = [];
  for (const paragraph of normalized) {
    if (paragraph.length <= MAX_BLOCK_CHARS) {
      blocks.push({ start: null, end: null, text: paragraph });
      continue;
    }
    const sentences = [];
    for (const sentence of splitSentences(paragraph)) {
      if (sentence.length > MAX_BLOCK_CHARS) {
        for (const text of splitLongText(sentence)) {
          sentences.push({ start: null, end: null, text, hard: true });
        }
      } else {
        sentences.push({ start: null, end: null, text: sentence });
      }
    }
    blocks.push(...groupSentences(sentences));
  }
  return blocks;
}

/* --------------------------------------------------------------------------
   Process helpers
   -------------------------------------------------------------------------- */

const tail = value => value
  .replace(/\u001b\[[0-9;]*m/g, '')
  .trim().split(/\r?\n/).filter(Boolean).slice(-4).join(' | ').slice(0, 600);

function terminate(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolveTerminate => {
    let timer;
    const finish = () => {
      clearTimeout(timer);
      resolveTerminate();
    };
    child.once('exit', finish);
    if (process.platform === 'win32' && child.pid) {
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

function freePort() {
  return new Promise((resolvePort, rejectPort) => {
    const listener = createServer();
    listener.once('error', rejectPort);
    listener.listen(0, '127.0.0.1', () => {
      const address = listener.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      listener.close(error => {
        if (error) rejectPort(error);
        else if (!port) rejectPort(new Error('No loopback port was assigned.'));
        else resolvePort(port);
      });
    });
  });
}

/* --------------------------------------------------------------------------
   Engine
   -------------------------------------------------------------------------- */

export function createTranslation({ dataDir, resourceDir } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new TranslationError('invalid_config', 'createTranslation 需要一个 dataDir。');
  }
  if (typeof resourceDir !== 'string' || !resourceDir.trim()) {
    throw new TranslationError('invalid_config', 'createTranslation 需要一个 resourceDir。');
  }

  const dataRoot = resolve(dataDir);
  const resources = resolve(resourceDir);
  const modelsDir = join(dataRoot, 'translation', 'models');
  const runtimePath = join(resources, 'llama-server.exe');
  const downloads = new Map();

  let server = null;
  let active = null;
  let busy = false;
  let closed = false;
  let closing = null;

  const ready = (async () => {
    await mkdir(modelsDir, { recursive: true });
    const cutoff = Date.now() - STALE_FILE_MS;
    for (const entry of await readdir(modelsDir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || !/^\..+\.partial$/.test(entry.name)) continue;
      const file = join(modelsDir, entry.name);
      const info = await stat(file).catch(() => null);
      if (info && info.mtimeMs < cutoff) await rm(file, { force: true }).catch(() => {});
    }
  })().catch(error => {
    throw new TranslationError(
      'storage_unavailable',
      `无法准备本地翻译目录：${error.message}`,
      { cause: error },
    );
  });
  ready.catch(() => {});

  const ensureOpen = () => {
    if (closed) throw new TranslationError('translation_closed', '本地翻译已经关闭。');
  };

  async function installed(model) {
    const file = join(modelsDir, model.file);
    const info = await stat(file).catch(() => null);
    return info?.isFile() && info.size === model.sizeBytes ? file : null;
  }

  async function listModels() {
    await ready;
    return Promise.all(MODELS.map(async model => (
      modelInfo(model, Boolean(await installed(model).catch(() => null)))
    )));
  }

  async function download(model, signal) {
    const finalPath = join(modelsDir, model.file);
    const staging = join(
      modelsDir,
      `.${model.file}.${process.pid}-${randomBytes(6).toString('hex')}.partial`,
    );
    const url = `https://huggingface.co/${model.repository}/resolve/${model.revision}/`
      + `${encodeURIComponent(model.file)}?download=true`;
    const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    const requestSignal = AbortSignal.any([signal, timeout]);

    let response;
    try {
      response = await fetch(url, {
        signal: requestSignal,
        redirect: 'follow',
        headers: { 'User-Agent': 'french-listening-translation/0.1', Accept: 'application/octet-stream' },
      });
    } catch (error) {
      if (signal.aborted) throw abortError(signal);
      if (timeout.aborted) throw new TranslationError('download_failed', `下载 ${model.name} 超时。`, error);
      throw new TranslationError('download_failed', `无法下载 ${model.name}：${error.message}`, error);
    }

    try {
      if (!response.ok || !response.body) {
        const detail = (await response.text().catch(() => '')).trim().slice(0, 300);
        throw new TranslationError(
          'download_failed',
          `下载 ${model.name} 失败（HTTP ${response.status}）。${detail}`,
        );
      }
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > 0 && declared !== model.sizeBytes) {
        throw new TranslationError('integrity_mismatch', `下载 ${model.name} 失败：服务器返回的大小不正确。`);
      }

      const hash = createHash('sha256');
      let received = 0;
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          received += chunk.length;
          if (received > model.sizeBytes) {
            callback(new TranslationError('integrity_mismatch', `下载 ${model.name} 失败：文件比预期大。`));
            return;
          }
          hash.update(chunk);
          callback(null, chunk);
        },
      });

      try {
        await pipeline(
          Readable.fromWeb(response.body),
          meter,
          createWriteStream(staging, { flags: 'wx' }),
        );
      } catch (error) {
        if (signal.aborted) throw abortError(signal);
        if (error instanceof TranslationError) throw error;
        throw new TranslationError('download_failed', `下载 ${model.name} 时连接中断：${error.message}`, error);
      }

      if (signal.aborted) throw abortError(signal);
      if (received !== model.sizeBytes || hash.digest('hex') !== model.sha256) {
        throw new TranslationError('integrity_mismatch', `下载 ${model.name} 失败：大小或 SHA-256 校验不匹配。`);
      }

      const existing = await stat(finalPath).catch(() => null);
      if (existing?.isFile() && existing.size === model.sizeBytes) return modelInfo(model, true);
      try {
        await rename(staging, finalPath);
      } catch (error) {
        if (!['EEXIST', 'EPERM', 'EACCES'].includes(error.code)) throw error;
        await rm(finalPath, { force: true });
        await rename(staging, finalPath);
      }
      return modelInfo(model, true);
    } catch (error) {
      if (signal.aborted) throw abortError(signal);
      if (error instanceof TranslationError) throw error;
      throw new TranslationError('storage_unavailable', `保存 ${model.name} 失败：${error.message}`, error);
    } finally {
      await rm(staging, { force: true }).catch(() => {});
    }
  }

  async function downloadModel(id, { signal } = {}) {
    ensureOpen();
    await ready;
    ensureOpen();

    const model = MODEL_BY_ID.get(id);
    if (!model) throw new TranslationError('unknown_model', `未知的翻译模型：${String(id)}`);
    if (await installed(model)) return modelInfo(model, true);

    let job = downloads.get(id);
    if (!job) {
      const controller = new AbortController();
      const promise = download(model, controller.signal);
      job = { controller, promise };
      downloads.set(id, job);
      promise.catch(() => {}).finally(() => {
        if (downloads.get(id) === job) downloads.delete(id);
      });
    }

    if (!signal) return job.promise;
    if (signal.aborted) {
      job.controller.abort(abortError(signal));
      throw abortError(signal);
    }
    const onAbort = () => job.controller.abort(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await job.promise;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  function serverArgs(modelPath, port, mode, apiKey) {
    const args = [
      '-m', modelPath,
      '--host', '127.0.0.1',
      '--port', String(port),
      '-c', String(CONTEXT_SIZE),
      '-t', String(THREADS),
      '-np', '1',
      '-ngl', mode === 'gpu' ? 'all' : '0',
      '--alias', 'hy-mt2',
      '--api-key', apiKey,
    ];
    if (mode === 'gpu') args.push('--device', 'Vulkan0');
    return args;
  }

  async function launch(model, modelPath, mode, signal) {
    if (!existsSync(runtimePath)) {
      throw new TranslationError('runtime_missing', `找不到本地翻译运行时：${runtimePath}`);
    }
    const port = await freePort();
    if (signal?.aborted) throw abortError(signal);

    // The per-run key proves the request is answered by this process.
    const apiKey = randomBytes(24).toString('hex');
    const child = spawn(runtimePath, serverArgs(modelPath, port, mode, apiKey), {
      cwd: resources,
      env: { ...process.env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const current = {
      child, modelPath, port, apiKey, exited: false, stopping: false, stderr: '',
    };
    let spawnError = null;

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      current.stderr = (current.stderr + chunk).slice(-STDERR_TAIL_BYTES);
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      current.stderr = (current.stderr + chunk).slice(-STDERR_TAIL_BYTES);
    });
    child.on('error', error => {
      spawnError = error;
      current.exited = true;
    });
    child.on('exit', () => {
      current.exited = true;
    });

    const deadline = Date.now() + START_TIMEOUT_MS;
    try {
      while (Date.now() < deadline) {
        if (signal?.aborted) throw abortError(signal);
        if (spawnError) {
          throw new TranslationError(
            'engine_spawn_failed',
            `无法启动本地翻译引擎：${spawnError.message}`,
            spawnError,
          );
        }
        if (current.exited) {
          throw new TranslationError(
            'engine_crashed',
            `本地翻译引擎启动时退出。${tail(current.stderr) ? ` ${tail(current.stderr)}` : ''}`,
          );
        }
        try {
          const response = await fetch(`http://127.0.0.1:${port}/health`, {
            headers: { Authorization: `Bearer ${apiKey}` },
            signal: AbortSignal.timeout(1_000),
          });
          await response.text().catch(() => '');
          if (response.ok) return current;
        } catch {}
        await sleep(150);
      }
      throw new TranslationError(
        'engine_start_timeout',
        `本地翻译引擎在 ${START_TIMEOUT_MS / 1000} 秒内没有就绪。`,
      );
    } catch (error) {
      await terminate(child);
      if (signal?.aborted) throw abortError(signal);
      throw error;
    }
  }

  async function stopServer() {
    const current = server;
    server = null;
    if (!current) return;
    current.stopping = true;
    current.exited = current.exited || current.child.exitCode !== null || current.child.signalCode !== null;
    await terminate(current.child);
  }

  async function ensureServer(model, modelPath, signal) {
    if (server && !server.exited && server.modelPath === modelPath) return server;
    await stopServer();
    ensureOpen();
    if (signal?.aborted) throw abortError(signal);

    let gpuError;
    try {
      server = await launch(model, modelPath, 'gpu', signal);
      return server;
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      gpuError = error;
    }

    ensureOpen();
    if (signal?.aborted) throw abortError(signal);
    try {
      server = await launch(model, modelPath, 'cpu', signal);
      return server;
    } catch (cpuError) {
      if (signal?.aborted) throw abortError(signal);
      throw new TranslationError(
        'engine_start_failed',
        '本地翻译引擎启动失败（GPU 与 CPU 回退均未成功）。'
          + `GPU：${gpuError.message} CPU：${cpuError.message}`,
        cpuError,
      );
    }
  }

  async function ask(current, source, previous, signal) {
    const prompt = previous
      ? `【背景信息】\n${previous.text.slice(-BACKGROUND_CHARS)}\n\n`
        + `请结合背景信息将以下文本翻译为简体中文，只输出译文。\n${source.text}`
      : '将以下文本翻译为简体中文，注意只需要输出翻译后的结果，不要额外解释：\n\n'
        + source.text;
    const maxTokens = Math.min(
      MAX_OUTPUT_TOKENS,
      Math.max(256, Math.ceil(source.text.length * 1.2) + 128),
    );
    const timeoutMs = Math.min(
      REQUEST_TIMEOUT_MAX_MS,
      Math.max(REQUEST_TIMEOUT_MIN_MS, Math.ceil(source.text.length * 50)),
    );
    const timeout = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

    try {
      const response = await fetch(`http://127.0.0.1:${current.port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${current.apiKey}`,
        },
        body: JSON.stringify({
          model: 'hy-mt2',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0,
          seed: 42,
          max_tokens: maxTokens,
          stream: false,
        }),
        signal: requestSignal,
      });
      const raw = await response.text();

      if (!response.ok) {
        let message = raw.trim().slice(0, 600);
        try {
          const parsed = JSON.parse(raw);
          if (parsed?.error?.message) message = parsed.error.message;
        } catch {}
        throw new TranslationError(
          'translation_failed',
          message || `翻译服务返回 HTTP ${response.status}。`,
        );
      }
      if (raw.length > MAX_RESPONSE_BYTES) {
        throw new TranslationError('invalid_response', '翻译服务返回的内容过大。');
      }

      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        throw new TranslationError('invalid_response', '翻译服务没有返回有效的 JSON。');
      }
      const choice = data?.choices?.[0];
      const content = choice?.message?.content;
      if (typeof content !== 'string') {
        throw new TranslationError('invalid_response', '翻译服务没有返回译文。');
      }
      if (choice.finish_reason === 'length') {
        throw new TranslationError(
          'translation_truncated',
          '模型输出达到长度上限，这一段没有完整翻译。请重试或手动拆分。',
        );
      }

      const translated = content.trim().replace(/^(?:译文|翻译)[：:]\s*/u, '').trim();
      if (!translated) throw new TranslationError('invalid_response', '模型没有返回译文。');
      if (translated === source.text.trim()) {
        throw new TranslationError('invalid_response', '模型没有翻译这段原文。');
      }
      return translated;
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      if (timeout.aborted) throw new TranslationError('translation_timeout', '这一段翻译超时了。', error);
      if (current.exited) {
        throw new TranslationError(
          'engine_crashed',
          `本地翻译引擎意外退出。${tail(current.stderr) ? ` ${tail(current.stderr)}` : ''}`,
          error,
        );
      }
      if (error instanceof TranslationError) throw error;
      throw new TranslationError('translation_failed', `翻译请求失败：${error.message}`, error);
    }
  }

  async function translate({ modelId, cues, paragraphs, signal, onProgress } = {}) {
    ensureOpen();
    const model = MODEL_BY_ID.get(modelId);
    if (!model) throw new TranslationError('unknown_model', `未知的翻译模型：${String(modelId)}`);

    // Progress is best-effort: a renderer callback must never break a long run.
    const report = progress => {
      if (typeof onProgress !== 'function') return;
      try {
        onProgress(progress);
      } catch {}
    };

    let sources;
    try {
      sources = translationParagraphs({ cues, paragraphs });
    } catch (error) {
      if (error instanceof TranslationError) throw error;
      throw new TranslationError('invalid_input', error.message, error);
    }
    if (!sources.length) return { blocks: [], needsReview: false };
    if (busy) throw new TranslationError('busy', '已经有一个翻译任务在运行。');
    busy = true;

    const run = new AbortController();
    const completion = Promise.withResolvers();
    active = { controller: run, completion };
    const combined = signal ? AbortSignal.any([run.signal, signal]) : run.signal;

    try {
      report({ phase: 'starting' });
      const modelPath = await installed(model);
      ensureOpen();
      if (combined.aborted) throw abortError(combined);
      if (!modelPath) {
        throw new TranslationError('model_not_installed', `翻译模型 ${model.name} 尚未下载。`);
      }

      const current = await ensureServer(model, modelPath, combined);
      const blocks = [];
      report({ phase: 'translate', completed: 0, total: sources.length });
      for (let index = 0; index < sources.length; index += 1) {
        if (combined.aborted) throw abortError(combined);
        const source = sources[index];
        const text = await ask(current, source, index > 0 ? sources[index - 1] : null, combined);
        blocks.push({ start: source.start, end: source.end, text });
        report({ phase: 'translate', completed: index + 1, total: sources.length });
      }
      return { blocks, needsReview: false };
    } finally {
      await stopServer().catch(() => {});
      if (active?.completion === completion) active = null;
      busy = false;
      completion.resolve();
    }
  }

  async function close() {
    if (closing) return closing;
    closed = true;
    const reason = new TranslationError('translation_closed', '本地翻译已经关闭。');
    const pending = active?.completion.promise;
    active?.controller.abort(reason);
    for (const job of downloads.values()) job.controller.abort(reason);

    closing = (async () => {
      await stopServer().catch(() => {});
      if (pending) await Promise.race([pending, sleep(5_000)]);
      await Promise.allSettled([...downloads.values()].map(job => job.promise));
    })();
    return closing;
  }

  return { listModels, downloadModel, translate, close };
}
