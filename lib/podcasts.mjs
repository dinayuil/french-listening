import { lookup } from 'node:dns/promises';
import { createWriteStream } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { brotliDecompress, gunzip, inflate } from 'node:zlib';
import { XMLParser } from 'fast-xml-parser';
import ipaddr from 'ipaddr.js';

const MIB = 1024 * 1024;
const MAX_FEED_BYTES = 32 * MIB;
const MAX_TRANSCRIPT_BYTES = 4 * MIB;
const MAX_AUDIO_BYTES = 256 * MIB;
const MAX_URL_LENGTH = 8192;
const MAX_REDIRECTS = 5;
const FEED_TIMEOUT_MS = 30_000;
const TRANSCRIPT_TIMEOUT_MS = 20_000;
const SOCKET_TIMEOUT_MS = 12_000;
const DNS_TIMEOUT_MS = 5_000;
const MAX_EPISODES = 50;
const MAX_TRANSCRIPTS = 12;
const MAX_TITLE = 500;
const MAX_ID = 2048;
const MAX_FEED_DESCRIPTION = 4_000;
const MAX_EPISODE_DESCRIPTION = 12_000;
const USER_AGENT = 'FrenchListening/0.1';

const ERRORS = {
  method: '仅支持 GET 请求。',
  feedUrl: '请提供播客订阅地址。',
  transcriptUrl: '请提供字幕地址。',
  invalidUrl: '链接无效，请提供公开的 HTTP 或 HTTPS 地址。',
  blocked: '该地址不是公开的互联网地址，已被拒绝。',
  timeout: '请求超时，请稍后再试。',
  feedUpstream: '订阅源暂时无法访问，请稍后再试。',
  feedTimeout: '订阅源响应超时，请稍后再试。',
  feedTooLarge: '订阅源内容过大，无法处理。',
  feedInvalid: '订阅源格式无法解析，请确认是有效的 RSS 播客源。',
  audioInvalid: '此链接没有返回可转录的音频文件。',
  audioUpstream: '暂时无法下载这一集的音频，请稍后重试。',
  audioTimeout: '下载音频超时，请稍后重试。',
  audioTooLarge: '音频超过 256 MB，可以选择本机音频文件转录。',
  redirect: '订阅源跳转次数过多，无法访问。',
  transcriptUpstream: '字幕文件暂时无法访问。',
  transcriptTimeout: '字幕文件响应超时，请稍后再试。',
  transcriptTooLarge: '字幕文件内容过大，无法处理。',
  transcriptInvalid: '字幕文件格式不受支持，目前支持 SRT、VTT、TXT 和 JSON。',
  transcriptEmpty: '字幕文件内容为空。',
  server: '服务器处理请求时出错。',
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const HTML_ENTITIES = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  eacute: 'é', egrave: 'è', ecirc: 'ê', euml: 'ë',
  agrave: 'à', acirc: 'â', auml: 'ä', ccedil: 'ç',
  icirc: 'î', iuml: 'ï', ocirc: 'ô', ouml: 'ö',
  ugrave: 'ù', ucirc: 'û', uuml: 'ü', yuml: 'ÿ',
  oelig: 'œ', aelig: 'æ', oslash: 'ø', aring: 'å',
  ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’',
  ldquo: '“', rdquo: '”', laquo: '«', raquo: '»',
  copy: '©', reg: '®', trade: '™', times: '×', divide: '÷',
  middot: '·', bull: '•', deg: '°', euro: '€', pound: '£', yen: '¥', cent: '¢',
});

const gunzipAsync = promisify(gunzip);
const inflateAsync = promisify(inflate);
const brotliDecompressAsync = promisify(brotliDecompress);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  trimValues: true,
  parseTagValue: false,
  parseAttributeValue: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
  maxNestedTags: 50,
});

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/**
 * Handles the public podcast JSON routes. Other paths return false so the
 * caller can serve its own content.
 */
export async function handlePodcastRequest(request, response, url) {
  if (url.pathname !== '/api/feed' && url.pathname !== '/api/transcript') return false;

  try {
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET');
      throw new ApiError(405, ERRORS.method);
    }

    const isFeed = url.pathname === '/api/feed';
    const rawUrl = url.searchParams.get('url');
    if (!rawUrl) throw new ApiError(400, isFeed ? ERRORS.feedUrl : ERRORS.transcriptUrl);

    const target = parseHttpUrl(rawUrl, 400);
    if (isFeed) {
      const feed = await fetchFeed(target);
      sendJson(response, 200, feed, 'private, max-age=300');
    } else {
      const transcript = await fetchTranscript(target);
      sendJson(response, 200, transcript, 'private, max-age=3600');
    }
  } catch (error) {
    if (response.destroyed || response.writableEnded) return true;
    if (response.headersSent) {
      response.destroy();
      return true;
    }
    if (error instanceof ApiError) {
      sendJson(response, error.status, { error: error.message }, 'no-store');
    } else {
      console.error(error);
      sendJson(response, 500, { error: ERRORS.server }, 'no-store');
    }
  }
  return true;
}

/**
 * Exported for focused parser tests. Accepts an RSS document and the URL used
 * to resolve relative links.
 */
export function parsePodcastFeed(xml, feedUrl) {
  if (typeof xml !== 'string' || !xml.trim()) throw new ApiError(502, ERRORS.feedInvalid);
  if (/<!ENTITY\b/i.test(xml)) throw new ApiError(502, ERRORS.feedInvalid);

  let document;
  try {
    document = parser.parse(xml);
  } catch {
    throw new ApiError(502, ERRORS.feedInvalid);
  }

  const rss = first(asArray(document?.rss));
  const channel = first(asArray(rss?.channel));
  if (!channel || typeof channel !== 'object' || Array.isArray(channel)) {
    throw new ApiError(502, ERRORS.feedInvalid);
  }

  const base = feedUrl instanceof URL ? new URL(feedUrl.href) : new URL(feedUrl);
  base.hash = '';
  const language = cleanInline(channel.language, 35);
  const image = pickChannelImage(channel, base);
  const episodes = [];

  for (const item of asArray(channel.item)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const audio = pickAudio(item, base);
    if (!audio) continue;

    const publishedAt = parsePublishedAt(item);
    const timestamp = publishedAt ? Date.parse(publishedAt) : NaN;
    episodes.push({
      id: episodeId(item, audio.audioUrl),
      title: clipInline(firstValue(item.title, item['itunes:title']), MAX_TITLE),
      description: clipText(
        htmlToText(firstValue(item.description, item['content:encoded'], item['itunes:summary'])),
        MAX_EPISODE_DESCRIPTION,
      ),
      image: pickEpisodeImage(item, base, image),
      publishedAt,
      durationSeconds: parseDuration(item['itunes:duration']),
      audioUrl: audio.audioUrl,
      link: pickEpisodeLink(item, base),
      transcripts: parseTranscripts(item, base, language),
      _timestamp: Number.isFinite(timestamp) ? timestamp : null,
    });
  }

  episodes.sort((a, b) => {
    if (a._timestamp === null && b._timestamp === null) return 0;
    if (a._timestamp === null) return 1;
    if (b._timestamp === null) return -1;
    return b._timestamp - a._timestamp;
  });

  return {
    title: clipInline(firstValue(channel.title, channel['itunes:title']), MAX_TITLE),
    description: clipText(
      htmlToText(firstValue(channel.description, channel['itunes:summary'], channel['itunes:subtitle'])),
      MAX_FEED_DESCRIPTION,
    ),
    image,
    url: base.href,
    episodes: episodes.slice(0, MAX_EPISODES).map(({ _timestamp, ...episode }) => episode),
  };
}

async function fetchFeed(url) {
  const resource = await fetchResource(url, {
    kind: 'feed',
    maxBytes: MAX_FEED_BYTES,
    timeoutMs: FEED_TIMEOUT_MS,
    accept: 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.1',
  });

  checkFeedContentType(resource.headers);
  return parsePodcastFeed(decodeText(resource.body, resource.headers), resource.finalUrl);
}

async function fetchTranscript(url) {
  const resource = await fetchResource(url, {
    kind: 'transcript',
    maxBytes: MAX_TRANSCRIPT_BYTES,
    timeoutMs: TRANSCRIPT_TIMEOUT_MS,
    accept: 'text/vtt, text/srt, text/plain, application/x-subrip, application/json, */*;q=0.1',
  });

  checkTranscriptContentType(resource.headers);
  const text = decodeText(resource.body, resource.headers).replace(/^\uFEFF/, '');
  if (!text.trim()) throw new ApiError(502, ERRORS.transcriptEmpty);
  if (text.includes('\0')) throw new ApiError(415, ERRORS.transcriptInvalid);

  return { text, type: detectTranscriptType(resource.headers, resource.finalUrl, text) };
}

export async function downloadPodcastAudio(rawUrl, destination, { signal, onProgress } = {}) {
  const { headers } = await fetchResource(parseHttpUrl(rawUrl, 400, 'audio'), {
    kind: 'audio',
    maxBytes: MAX_AUDIO_BYTES,
    timeoutMs: 300_000,
    accept: 'audio/*, application/octet-stream;q=0.8',
    signal,
    read: (response, headers, maxBytes, _kind, requestSignal) =>
      streamAudio(response, headers, maxBytes, destination, requestSignal, onProgress),
  });
  return { contentType: headerValue(headers, 'content-type').split(';')[0].trim().toLowerCase() };
}

async function streamAudio(response, headers, maxBytes, destination, signal, onProgress) {
  const type = headerValue(headers, 'content-type').split(';')[0].trim().toLowerCase();
  const encoding = headerValue(headers, 'content-encoding').trim().toLowerCase();
  if (type !== 'application/octet-stream' && !type.startsWith('audio/')) {
    throw new ApiError(415, ERRORS.audioInvalid);
  }
  if (encoding && encoding !== 'identity') throw new ApiError(415, ERRORS.audioInvalid);
  const declaredLength = Number(headerValue(headers, 'content-length'));
  if (declaredLength > maxBytes) {
    throw new ApiError(413, ERRORS.audioTooLarge);
  }

  const expected = Number.isSafeInteger(declaredLength) && declaredLength > 0 ? declaredLength : undefined;
  let received = 0;
  let lastProgress = performance.now();
  onProgress?.(received, expected);
  const limit = new Transform({
    transform(chunk, _, callback) {
      received += chunk.length;
      if (received > maxBytes) return callback(new ApiError(413, ERRORS.audioTooLarge));
      const now = performance.now();
      if (onProgress && now - lastProgress >= 150) {
        lastProgress = now;
        onProgress(received, expected);
      }
      callback(null, chunk);
    },
  });
  await pipeline(response, limit, createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal });
  if (!received) throw new ApiError(415, ERRORS.audioInvalid);
  onProgress?.(received, expected);
}

async function fetchResource(startUrl, { kind, maxBytes, timeoutMs, accept, signal, read = readBody }) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

  try {
    let url = startUrl;
    for (let redirects = 0; ; redirects++) {
      const target = await resolvePublicTarget(url, kind);
      const result = await requestOnce(url, target, {
        signal: requestSignal,
        maxBytes,
        accept,
        kind,
        read,
      });

      if (!result.redirect) return { ...result, finalUrl: url };
      if (redirects >= MAX_REDIRECTS) throw new ApiError(502, ERRORS.redirect);

      let next;
      try {
        next = new URL(result.location, url);
      } catch {
        throw new ApiError(502, upstreamMessage(kind));
      }
      url = parseHttpUrl(next.href, 502, kind);
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (signal?.aborted) throw signal.reason;
    if (timeout.aborted || error?.name === 'AbortError') {
      throw new ApiError(504, timeoutMessage(kind));
    }
    throw new ApiError(502, upstreamMessage(kind));
  }
}

async function resolvePublicTarget(url, kind) {
  let hostname = url.hostname;
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  hostname = hostname.replace(/\.$/, '');

  if (!hostname || hostname.includes('%')) throw new ApiError(403, ERRORS.blocked);

  if (ipaddr.isValid(hostname)) {
    if (!isPublicAddress(hostname)) throw new ApiError(403, ERRORS.blocked);
    return { address: hostname, family: addressFamily(hostname), hostname };
  }
  if (isBlockedHostname(hostname)) throw new ApiError(403, ERRORS.blocked);

  let rows;
  try {
    rows = await lookupWithTimeout(hostname);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, upstreamMessage(kind));
  }

  if (!Array.isArray(rows) || rows.length === 0) {
    throw new ApiError(502, upstreamMessage(kind));
  }

  const checked = rows.map((row) => ({
    address: row.address,
    family: row.family,
    public: isPublicAddress(row.address),
  }));
  if (checked.some((row) => !row.public)) throw new ApiError(403, ERRORS.blocked);

  const chosen = checked.find((row) => row.family === 4) || checked[0];
  return {
    address: chosen.address,
    family: addressFamily(chosen.address),
    hostname,
  };
}

function isBlockedHostname(hostname) {
  const name = hostname.toLowerCase().replace(/\.$/, '');
  return !name.includes('.')
    || name === 'localhost'
    || name.endsWith('.localhost')
    || name.endsWith('.local')
    || name.endsWith('.internal')
    || name.endsWith('.home.arpa');
}

function isPublicAddress(address) {
  try {
    const parsed = ipaddr.parse(address);
    return parsed.range() === 'unicast';
  } catch {
    return false;
  }
}

function addressFamily(address) {
  return ipaddr.parse(address).kind() === 'ipv6' ? 6 : 4;
}

async function lookupWithTimeout(hostname) {
  let timer;
  try {
    return await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new ApiError(504, ERRORS.timeout)), DNS_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function makePinnedLookup(address, family) {
  return (hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    if (typeof callback !== 'function') return;
    if (options?.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

function requestOnce(url, target, { signal, maxBytes, accept, kind, read }) {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const request = secure ? httpsRequest : httpRequest;
    const options = {
      protocol: url.protocol,
      hostname: target.hostname,
      port: url.port || (secure ? 443 : 80),
      path: `${url.pathname || '/'}${url.search}`,
      method: 'GET',
      headers: {
        Host: url.host,
        'User-Agent': USER_AGENT,
        Accept: accept,
        'Accept-Encoding': 'identity',
        Connection: 'close',
      },
      agent: false,
      lookup: makePinnedLookup(target.address, target.family),
      signal,
    };
    if (secure && !ipaddr.isValid(target.hostname)) options.servername = target.hostname;

    let settled = false;
    let outgoing;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    try {
      outgoing = request(options);
    } catch (error) {
      reject(error);
      return;
    }

    outgoing.setTimeout(SOCKET_TIMEOUT_MS, () => {
      outgoing.destroy(new ApiError(504, timeoutMessage(kind)));
    });
    outgoing.once('error', (error) => settle(reject, error));
    outgoing.once('response', (response) => {
      if (settled) {
        response.destroy();
        return;
      }

      const status = response.statusCode || 0;
      if (REDIRECT_STATUSES.has(status)) {
        const location = headerValue(response.headers, 'location');
        response.destroy();
        if (!location) settle(reject, new ApiError(502, upstreamMessage(kind)));
        else settle(resolve, { redirect: true, location });
        return;
      }

      if (status < 200 || status >= 300) {
        response.destroy();
        settle(reject, new ApiError(502, upstreamMessage(kind)));
        return;
      }

      read(response, response.headers, maxBytes, kind, signal).then(
        (body) => settle(resolve, {
          redirect: false,
          body,
          headers: response.headers,
          status,
        }),
        (error) => {
          response.destroy();
          settle(reject, error);
        },
      );
    });

    outgoing.end();
  });
}

async function readBody(response, headers, maxBytes, kind, signal) {
  const declaredLength = Number(headerValue(headers, 'content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    response.destroy();
    throw new ApiError(502, tooLargeMessage(kind));
  }

  const encoding = String(headerValue(headers, 'content-encoding')).trim().toLowerCase();
  if (encoding
    && encoding !== 'identity'
    && encoding !== 'gzip'
    && encoding !== 'x-gzip'
    && encoding !== 'deflate'
    && encoding !== 'br') {
    response.destroy();
    throw new ApiError(502, upstreamMessage(kind));
  }

  const chunks = [];
  let rawBytes = 0;
  try {
    for await (const chunk of response) {
      rawBytes += chunk.length;
      if (rawBytes > maxBytes) {
        response.destroy();
        throw new ApiError(502, tooLargeMessage(kind));
      }
      chunks.push(chunk);
    }
  } catch (error) {
    response.destroy();
    if (error instanceof ApiError) throw error;
    if (signal?.aborted) throw new ApiError(504, timeoutMessage(kind));
    throw new ApiError(502, upstreamMessage(kind));
  }

  if (signal?.aborted) {
    response.destroy();
    throw new ApiError(504, timeoutMessage(kind));
  }
  if (!response.complete) {
    response.destroy();
    throw new ApiError(502, upstreamMessage(kind));
  }

  const body = Buffer.concat(chunks, rawBytes);
  if (!encoding || encoding === 'identity') return body;

  let decompressed;
  try {
    decompressed = await decompressBody(body, encoding, maxBytes);
  } catch (error) {
    if (error?.code === 'ERR_BUFFER_TOO_LARGE') throw new ApiError(502, tooLargeMessage(kind));
    throw new ApiError(502, upstreamMessage(kind));
  }
  if (signal?.aborted) throw new ApiError(504, timeoutMessage(kind));
  return decompressed;
}

async function decompressBody(body, encoding, maxBytes) {
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    return gunzipAsync(body, { maxOutputLength: maxBytes });
  }
  if (encoding === 'deflate') return inflateAsync(body, { maxOutputLength: maxBytes });
  return brotliDecompressAsync(body, { maxOutputLength: maxBytes });
}

function parseHttpUrl(raw, status, kind = 'feed') {
  const value = String(raw).trim();
  const invalid = new ApiError(status, status === 400 ? ERRORS.invalidUrl : upstreamMessage(kind));
  if (!value || value.length > MAX_URL_LENGTH) throw invalid;

  let url;
  try {
    url = new URL(value);
  } catch {
    throw invalid;
  }

  if (!/^https?:$/.test(url.protocol)
    || url.username
    || url.password
    || !url.hostname
    || url.port === '0'
    || url.href.length > MAX_URL_LENGTH) {
    throw invalid;
  }
  if (url.hostname.includes('%')) throw new ApiError(403, ERRORS.blocked);

  url.hash = '';
  return url;
}

function checkFeedContentType(headers) {
  const type = String(headerValue(headers, 'content-type')).split(';')[0].trim().toLowerCase();
  if (!type) return;
  if (type === 'text/html' || type === 'application/xhtml+xml') {
    throw new ApiError(502, ERRORS.feedInvalid);
  }
  if (type.startsWith('text/')
    || type.endsWith('/xml')
    || type.endsWith('+xml')
    || type === 'application/octet-stream') {
    return;
  }
  throw new ApiError(502, ERRORS.feedInvalid);
}

function checkTranscriptContentType(headers) {
  const type = String(headerValue(headers, 'content-type')).split(';')[0].trim().toLowerCase();
  if (!type) return;
  const format = mimeTranscriptType(type);
  if (format === 'html') throw new ApiError(415, ERRORS.transcriptInvalid);
  if (format || type === 'application/octet-stream') return;
  throw new ApiError(415, ERRORS.transcriptInvalid);
}

function decodeText(buffer, headers) {
  const contentType = String(headerValue(headers, 'content-type'));
  let charset = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType)?.[1];

  if (!charset) {
    if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) charset = 'utf-16le';
    else if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) charset = 'utf-16be';
    else {
      const head = buffer.subarray(0, 512).toString('latin1');
      charset = /<\?xml[^>]*encoding\s*=\s*["']([^"']+)["']/i.exec(head)?.[1];
    }
  }

  try {
    return new TextDecoder(charset || 'utf-8', { fatal: false }).decode(buffer);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  }
}

function detectTranscriptType(headers, url, text) {
  const mime = mimeTranscriptType(headerValue(headers, 'content-type'));
  if (mime === 'html') throw new ApiError(415, ERRORS.transcriptInvalid);

  const pathType = transcriptTypeFromPath(url);
  const head = text.replace(/^\uFEFF/, '').trimStart();
  if (looksLikeHtml(head)) throw new ApiError(415, ERRORS.transcriptInvalid);

  if (mime === 'json' || (!mime && pathType === 'json')) {
    if (!isJson(text)) throw new ApiError(415, ERRORS.transcriptInvalid);
    return 'json';
  }
  if (mime === 'srt' || mime === 'vtt') return mime;
  if (mime === 'txt') {
    if (pathType === 'json') {
      if (!isJson(text)) throw new ApiError(415, ERRORS.transcriptInvalid);
      return 'json';
    }
    if (pathType) return pathType;
    if (/^WEBVTT(?:\s|$)/i.test(head.slice(0, 16))) return 'vtt';
    if (isJson(text)) return 'json';
    if (/(?:^|\n)\s*\d{1,2}:\d{2}(?::\d{2})?[,.]\d{1,3}\s*-->/m.test(head)) return 'srt';
    return 'txt';
  }
  if (pathType) {
    if (pathType === 'json' && !isJson(text)) {
      throw new ApiError(415, ERRORS.transcriptInvalid);
    }
    return pathType;
  }

  if (/^WEBVTT(?:\s|$)/i.test(head.slice(0, 16))) return 'vtt';
  if (isJson(text)) return 'json';
  if (/(?:^|\n)\s*\d{1,2}:\d{2}(?::\d{2})?[,.]\d{1,3}\s*-->/m.test(head)) return 'srt';
  return 'txt';
}

function mimeTranscriptType(value) {
  const type = String(value || '').split(';')[0].trim().toLowerCase();
  if (!type) return '';
  if (type === 'text/html' || type === 'application/xhtml+xml') return 'html';
  if (type.includes('vtt')) return 'vtt';
  if (type.includes('subrip') || type.includes('srt')) return 'srt';
  if (type.includes('json')) return 'json';
  if (type === 'text/plain' || type === 'text/txt' || type === 'application/txt') return 'txt';
  return '';
}

function transcriptTypeFromFeed(value, url) {
  const mime = mimeTranscriptType(value);
  if (mime === 'html') return '';
  const pathType = transcriptTypeFromPath(url);
  if (mime === 'vtt' || mime === 'srt' || mime === 'json') return mime;
  if (mime === 'txt') return pathType || 'txt';
  return pathType || '';
}

function transcriptTypeFromPath(url) {
  try {
    const match = /\.(vtt|srt|txt|json)$/i.exec(new URL(url).pathname);
    return match ? match[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

function looksLikeHtml(text) {
  const head = text
    .slice(0, 1024)
    .replace(/^\s*<!--[\s\S]*?-->\s*/, '')
    .trimStart()
    .toLowerCase();
  return head.startsWith('<!doctype html')
    || head.startsWith('<html')
    || head.startsWith('<head')
    || head.startsWith('<body');
}

function isJson(text) {
  if (!/^\s*[\[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function pickChannelImage(channel, base) {
  const itunes = first(asArray(channel['itunes:image']));
  const itunesUrl = resolveHttpUrl(attr(itunes, 'href') || textOf(itunes), base);
  if (itunesUrl) return itunesUrl;

  const image = first(asArray(channel.image));
  const rssUrl = attr(image, 'href') || textOf(image?.url) || textOf(image);
  return resolveHttpUrl(rssUrl, base);
}

function pickEpisodeImage(item, base, fallback) {
  const itunes = first(asArray(item['itunes:image']));
  const itunesUrl = resolveHttpUrl(attr(itunes, 'href') || textOf(itunes), base);
  if (itunesUrl) return itunesUrl;

  const thumbnail = first(asArray(item['media:thumbnail']));
  const thumbnailUrl = resolveHttpUrl(attr(thumbnail, 'url') || textOf(thumbnail), base);
  return thumbnailUrl || fallback;
}

function pickAudio(item, base) {
  let fallback = null;
  for (const enclosure of asArray(item.enclosure)) {
    const audioUrl = resolveHttpUrl(attr(enclosure, 'url'), base);
    if (!audioUrl) continue;

    const type = String(attr(enclosure, 'type')).trim().toLowerCase();
    if (type.startsWith('audio/')) return { audioUrl, type };
    if (!type || type === 'application/octet-stream') fallback ??= { audioUrl, type };
  }
  if (fallback) return fallback;

  for (const media of asArray(item['media:content'])) {
    const type = String(attr(media, 'type')).trim().toLowerCase();
    const medium = String(attr(media, 'medium')).trim().toLowerCase();
    if (!type.startsWith('audio/') && medium !== 'audio') continue;
    const audioUrl = resolveHttpUrl(attr(media, 'url'), base);
    if (audioUrl) return { audioUrl, type };
  }
  return null;
}

function pickEpisodeLink(item, base) {
  const direct = resolveHttpUrl(attr(item.link, 'href') || textOf(item.link), base);
  if (direct) return direct;

  if (String(attr(item.guid, 'isPermaLink')).toLowerCase() !== 'false') {
    return resolveHttpUrl(textOf(item.guid), base);
  }
  return '';
}

function episodeId(item, audioUrl) {
  return cleanInline(item.guid, MAX_ID) || audioUrl;
}

function parseTranscripts(item, base, feedLanguage) {
  const nodes = [];
  for (const [key, value] of Object.entries(item)) {
    if (key === 'transcript' || key.endsWith(':transcript')) nodes.push(...asArray(value));
  }

  const transcripts = [];
  const seen = new Set();
  for (const node of nodes) {
    const url = resolveHttpUrl(attr(node, 'url') || textOf(node), base);
    if (!url) continue;

    const type = transcriptTypeFromFeed(attr(node, 'type'), url);
    if (!type || seen.has(url)) continue;

    seen.add(url);
    transcripts.push({
      url,
      type,
      language: cleanInline(attr(node, 'language') || attr(node, 'lang') || feedLanguage, 35),
    });
    if (transcripts.length >= MAX_TRANSCRIPTS) break;
  }
  return transcripts;
}

function parsePublishedAt(item) {
  const raw = textOf(firstValue(item.pubDate, item.published, item['dc:date'], item.updated));
  if (!raw) return null;
  const timestamp = Date.parse(raw);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function parseDuration(value) {
  const raw = cleanInline(value, 64);
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Math.round(Number(raw));
    return seconds >= 0 ? seconds : null;
  }

  const parts = raw.split(':');
  if (parts.length < 2
    || parts.length > 3
    || parts.slice(0, -1).some((part) => !/^\d+$/.test(part))
    || !/^\d+(?:\.\d+)?$/.test(parts.at(-1))) {
    return null;
  }
  let seconds = 0;
  for (const part of parts) seconds = seconds * 60 + Number(part);
  return Number.isSafeInteger(Math.round(seconds)) ? Math.round(seconds) : null;
}

function resolveHttpUrl(value, base) {
  const raw = textOf(value).trim();
  if (!raw) return '';
  try {
    const url = new URL(raw, base);
    if (!/^https?:$/.test(url.protocol)
      || url.username
      || url.password
      || url.port === '0'
      || url.href.length > MAX_URL_LENGTH) {
      return '';
    }
    return url.href;
  } catch {
    return '';
  }
}

function firstValue(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && textOf(value).trim()) return value;
  }
  return '';
}

function textOf(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join(' ');
  if (typeof value === 'object') {
    let text = '';
    for (const [key, child] of Object.entries(value)) {
      if (key === '#text' || (!key.startsWith('@_') && key !== '#cdata')) {
        text += ` ${textOf(child)}`;
      }
    }
    return text.trim();
  }
  return '';
}

function attr(value, name) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value[`@_${name}`] ?? ''
    : '';
}

function asArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function first(values) {
  return values[0];
}

function decodeEntities(value) {
  return String(value).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, name) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x'
        ? Number.parseInt(name.slice(2), 16)
        : Number.parseInt(name.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return match;
      }
      return String.fromCodePoint(code);
    }

    const entity = HTML_ENTITIES[name.toLowerCase()];
    if (entity === undefined) return match;
    return name[0] === name[0].toUpperCase() && name[0] !== name[0].toLowerCase()
      ? entity.toUpperCase()
      : entity;
  });
}

function htmlToText(value) {
  let text = decodeEntities(textOf(value));
  if (!text) return '';
  text = text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|ul|ol|h[1-6]|blockquote|pre|table|tr|section|article|header|footer|figure)\s*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<(?!https?:\/\/|mailto:)[^>]*>/gi, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\s+([.,;:!?%…])/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text;
}

function cleanInline(value, max = MAX_TITLE) {
  return clipText(
    decodeEntities(textOf(value))
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
    max,
  );
}

function clipInline(value, max) {
  return cleanInline(value, max);
}

function clipText(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function headerValue(headers, name) {
  const value = headers?.[name];
  return Array.isArray(value) ? value[0] : value || '';
}

function upstreamMessage(kind) {
  return ERRORS[`${kind}Upstream`];
}

function timeoutMessage(kind) {
  return ERRORS[`${kind}Timeout`];
}

function tooLargeMessage(kind) {
  return kind === 'feed' ? ERRORS.feedTooLarge : ERRORS.transcriptTooLarge;
}

function sendJson(response, status, body, cacheControl) {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }

  let payload;
  try {
    payload = JSON.stringify(body);
  } catch {
    status = 500;
    payload = JSON.stringify({ error: ERRORS.server });
  }

  try {
    response.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(payload);
  } catch {
    response.destroy();
  }
}
