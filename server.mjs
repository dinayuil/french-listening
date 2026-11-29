import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { handlePodcastRequest } from './lib/podcasts.mjs';

const staticTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.vtt': 'text/vtt; charset=utf-8',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

function mediaRange(header, length) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!match || (!match[1] && !match[2])) return null;

  const start = match[1] ? Number(match[1]) : Math.max(0, length - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(length - 1, Number(match[2])) : length - 1;
  return start <= end && start < length ? { start, end } : false;
}

async function servePage(request, response, pathname) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }

  const name = pathname === '/' ? 'index.html' : pathname.slice(1);
  const type = staticTypes[extname(name)];
  if (!type || !/^[a-z0-9_-]+\.[a-z0-9]+$/i.test(name)) {
    response.writeHead(404).end();
    return;
  }
  await serveFile(request, response, new URL(`./public/${name}`, import.meta.url), {
    type,
    seekable: type === 'audio/mpeg',
    cacheControl: 'no-cache',
  });
}

async function serveFile(request, response, file, { type, seekable, cacheControl }) {
  const metadata = await stat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!metadata?.isFile()) {
    response.writeHead(404).end();
    return;
  }

  const headers = { 'Content-Type': type, 'Content-Length': metadata.size, 'Cache-Control': cacheControl };
  let range = null;
  if (seekable) {
    headers['Accept-Ranges'] = 'bytes';
    range = mediaRange(request.headers.range, metadata.size);
    if (range === false) {
      response.writeHead(416, { 'Content-Range': `bytes */${metadata.size}` }).end();
      return;
    }
    if (range) {
      headers['Content-Range'] = `bytes ${range.start}-${range.end}/${metadata.size}`;
      headers['Content-Length'] = range.end - range.start + 1;
    }
  }

  response.writeHead(range ? 206 : 200, headers);
  if (request.method === 'HEAD') {
    response.end();
    return;
  }
  await pipeline(createReadStream(file, range ?? undefined), response);
}

const appContentSecurityPolicy = [
  "default-src 'self'", "script-src 'self'", "connect-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com", "img-src 'self' data: https: http:",
  "media-src 'self' https: http: blob:", "frame-src https://www.youtube.com https://www.youtube-nocookie.com",
  "frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'",
].join('; ');

export function createListeningServer({ desktop = false, resolveDesktopAudio, android = null } = {}) {
  return createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    // Android pages carry a one-time bootstrap token in their first URL, so the
    // app never emits a referrer; the web and desktop builds keep their policy.
    response.setHeader('Referrer-Policy', android ? 'no-referrer' : 'strict-origin-when-cross-origin');

    try {
      const url = new URL(request.url, 'http://localhost');
      if (android) {
        // The Android WebView is the only allowed client. An exact loopback
        // Host blocks DNS rebinding, and all privileged routes are handled by
        // the host module before any static content is served.
        if (request.headers.host !== `127.0.0.1:${request.socket.localPort}`) {
          response.writeHead(403).end();
          return;
        }
        response.setHeader('Content-Security-Policy', appContentSecurityPolicy);
        response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        if (await android.handle(request, response, url)) return;
        if (!android.allow(request, url)) {
          response.writeHead(403).end();
          return;
        }
      } else if (desktop && request.headers.host !== `127.0.0.1:${request.socket.localPort}`) {
        response.writeHead(403).end();
        return;
      }
      if (desktop) {
        response.setHeader('Content-Security-Policy', appContentSecurityPolicy);
      }
      if ((desktop || android) && resolveDesktopAudio && url.pathname.startsWith('/desktop-audio/')) {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          response.writeHead(405, { Allow: 'GET, HEAD' }).end();
          return;
        }
        const source = await resolveDesktopAudio(url.pathname);
        if (!source) {
          response.writeHead(404).end();
          return;
        }
        response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        await serveFile(request, response, source.filePath, {
          type: source.contentType, seekable: true, cacheControl: 'no-store',
        });
        return;
      }
      if (await handlePodcastRequest(request, response, url)) return;
      await servePage(request, response, url.pathname);
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      console.error(error);
      response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end('服务器暂时无法处理此请求。');
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4173);
  const host = process.env.HOST || '0.0.0.0';
  const server = createListeningServer();
  server.listen(port, host, () => {
    const displayHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
    console.log(`French Listening is running at http://${displayHost}:${server.address().port}`);
  });
}
