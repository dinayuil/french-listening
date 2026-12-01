import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createListeningServer } from '../server.mjs';
import { downloadPodcastAudio } from '../lib/podcasts.mjs';
import { createEngine } from './engine.mjs';
import { createEpisodeAudioCache } from './audio-cache.mjs';
import { createPodcastDownloads } from '../lib/downloads.mjs';
import { createTranscriptAudio } from '../lib/transcript-audio.mjs';
import { createUpdateService, normalizeAppInfo } from '../lib/updates.mjs';
import { createTranscriptLibrary } from './library.mjs';
import { createTranslation, translationParagraphs } from './translation.mjs';
import { encodeTranscriptAudio } from './audio-encode.mjs';

const hidden = process.argv.includes('--ecoute-hidden');
const portableDir = app.isPackaged && process.platform === 'win32'
  ? process.env.PORTABLE_EXECUTABLE_DIR ?? ''
  : '';
const portable = isAbsolute(portableDir);
const alternatePort = hidden ? Number(app.commandLine.getSwitchValue('ecoute-port')) : 0;
const port = Number.isInteger(alternatePort) && alternatePort > 1023 && alternatePort <= 65535
  ? alternatePort
  : (portable ? 43972 : 43971);
const origin = `http://127.0.0.1:${port}`;
const demoPath = fileURLToPath(new URL('../public/demo-fr.mp3', import.meta.url));
const preload = fileURLToPath(new URL('./preload.cjs', import.meta.url));
const icon = fileURLToPath(new URL('./ecoute.ico', import.meta.url));
const localMediaTypes = ['mp3', 'm4a', 'mp4', 'aac', 'wav', 'flac', 'ogg', 'opus', 'webm', 'mkv', 'mov'];

let window;
let server;
let engine;
let episodeAudio;
let transcriptAudio;
let downloads;
let transcription;
let translator;
let translationJob;
let updateService;
let appInfo = normalizeAppInfo({});
let closing = false;
app.setName('Ecoute');
if (process.platform === 'win32') app.setAppUserModelId('app.ecoute.frenchlistening');

const requestedDataDir = app.commandLine.getSwitchValue('user-data-dir');
const profileDir = isAbsolute(requestedDataDir) ? requestedDataDir
  : portable ? join(portableDir, 'Ecoute-data') : '';
if (profileDir) {
  await mkdir(profileDir, { recursive: true });
  app.setPath('userData', profileDir);
}

/**
 * The packaged app reads its own version and the CI build number embedded by
 * electron-builder `extraMetadata.ecouteBuildNumber` from the app's
 * package.json. A local `electron .` run is always unnumbered. Reading happens
 * in the main process (no renderer file access) and failure degrades to an
 * unknown version instead of blocking startup.
 */
async function loadDesktopAppInfo() {
  let manifest = null;
  try {
    manifest = JSON.parse(await readFile(join(app.getAppPath(), 'package.json'), 'utf8'));
  } catch {
    manifest = null;
  }
  const version = manifest && typeof manifest.version === 'string'
    ? manifest.version
    : app.getVersion();
  const build = app.isPackaged && manifest ? manifest.ecouteBuildNumber : null;
  return normalizeAppInfo({ version, build });
}

function belongsToApp(url) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin && parsed.pathname === '/';
  } catch {
    return false;
  }
}

function registerDesktopHandlers(library) {
  const actions = {
    models: () => engine.listModels(),
    downloadModel: (id) => engine.downloadModel(id),
    transcribe: transcribeEpisode,
    cancelTranscription: async () => {
      const running = transcription;
      if (!running) return false;
      running.controller.abort();
      await running.done;
      return true;
    },
    discardAudioSnapshot: (audioUrl) => episodeAudio.discard(audioUrl),
    listDownloadedPodcasts: () => downloads.list(),
    downloadPodcast: (episode) => downloads.download(episode),
    listCloudPodcasts: transcriptAudio.listCloudPodcasts,
    uploadDownloadedPodcast: transcriptAudio.uploadDownloadedPodcast,
    downloadCloudPodcast: transcriptAudio.downloadCloudPodcast,
    deleteCloudPodcast: transcriptAudio.deleteCloudPodcast,
    deleteDownloadedPodcast: (id) => transcriptAudio.deleteDownloadedPodcast(id, downloads),
    getTranscript: async (id) => transcriptAudio.withLocalAudio(await library.getTranscript(id)),
    getTranscriptAudio: (request) => transcriptAudio.getAudio(request),
    saveTranscript: async (record) => transcriptAudio.withLocalAudio(await library.saveTranscript(record, {
      beforeWrite: record?.audioUrl ? saved => episodeAudio.retain(record.audioUrl, saved) : undefined,
    })),
    updateTranscript: async (record) => transcriptAudio.withLocalAudio(await library.updateTranscript(record, {
      beforeWrite: transcriptAudio.inherit,
    })),
    translationModels: () => translator.listModels(),
    downloadTranslationModel: (id) => translator.downloadModel(id),
    translationParagraphs: (input) => translationParagraphs(input),
    translateTranscript,
    cancelTranslation: async () => {
      const running = translationJob;
      if (!running) return false;
      running.controller.abort();
      await running.done;
      return true;
    },
    getWebdavSettings: () => library.getWebdavSettings(),
    setWebdavSettings: (settings) => library.setWebdavSettings(settings),
    testWebdav: () => library.testWebdav(),
    syncWebdav: transcriptAudio.syncWebdav,
    getUpdateInfo: () => ({ ...appInfo }),
    checkForUpdates: () => updateService.check(),
  };

  for (const [name, action] of Object.entries(actions)) {
    ipcMain.handle(`ecoute:${name}`, async (event, payload) => {
      if (!window || window.isDestroyed() || event.sender !== window.webContents
        || event.senderFrame !== window.webContents.mainFrame || !belongsToApp(event.senderFrame.url)) {
        throw new Error('此窗口无法访问桌面功能。');
      }
      return action(payload, event);
    });
  }
}

function taskProgress(event, task, requestId, signal) {
  if (typeof requestId !== 'string' || !/^[\w.:-]{1,80}$/.test(requestId)) return undefined;
  const { sender, senderFrame } = event;
  return (progress) => {
    if (signal.aborted || sender.isDestroyed() || senderFrame.isDestroyed()
        || sender.mainFrame !== senderFrame || !belongsToApp(senderFrame.url)) return;
    try {
      senderFrame.send('ecoute:taskProgress', { ...progress, task, requestId });
    } catch {
      // A closing renderer must not interrupt the audio pipeline.
    }
  };
}

async function translateTranscript(input, event) {
  if (translationJob) throw new Error('本机有一个字幕正在翻译。');
  if (transcription) throw new Error('请等字幕转录完成后再翻译。');
  const controller = new AbortController();
  const finished = Promise.withResolvers();
  translationJob = { controller, done: finished.promise };
  const { signal } = controller;
  const onProgress = taskProgress(event, 'translation', input?.requestId, signal);
  try {
    await engine.releaseModel();
    return await translator.translate({ ...input, signal, onProgress });
  } finally {
    translationJob = undefined;
    finished.resolve();
  }
}

async function transcribeEpisode(input, event) {
  if (!input || typeof input.modelId !== 'string') throw new Error('请选择转录模型。');
  if (transcription) throw new Error('本机有一个字幕正在生成。');
  if (translationJob) throw new Error('请等字幕翻译完成后再转录。');
  const { modelId } = input;
  const controller = new AbortController();
  const finished = Promise.withResolvers();
  transcription = { controller, done: finished.promise };
  const { signal } = controller;
  const onProgress = taskProgress(event, 'transcription', input.requestId, signal);
  const transcribe = (filePath) => engine.transcribe({ modelId, filePath, signal, onProgress });
  try {
    if (input.chooseFile === true) {
      const selected = await dialog.showOpenDialog(window, {
        title: '选择要转录的音频文件',
        properties: ['openFile'],
        filters: [{ name: '音频和视频', extensions: localMediaTypes }],
      });
      if (selected.canceled || signal.aborted || !selected.filePaths[0]) return null;
      return await transcribe(selected.filePaths[0]);
    }

    if (input.demo === true) {
      if (!app.isPackaged) return await transcribe(demoPath);
      // The demo lives inside app.asar. Electron's fs can read it, but the
      // external FFmpeg process cannot open an asar-virtual path, so copy the
      // exact bytes to the profile's temp directory for this one run.
      const bytes = await readFile(demoPath);
      const tempRoot = join(app.getPath('userData'), 'tmp');
      await mkdir(tempRoot, { recursive: true });
      const tempFile = join(tempRoot, `audio-demo-${randomUUID()}.mp3`);
      await writeFile(tempFile, bytes, { flag: 'wx' });
      try {
        return await transcribe(tempFile);
      } finally {
        await rm(tempFile, { force: true }).catch(() => {});
      }
    }

    if (typeof input.audioUrl !== 'string') throw new Error('没有可转录的播客音频。');
    if (typeof input.transcriptId !== 'string' || !input.transcriptId.trim() || Buffer.byteLength(input.transcriptId) > 512) {
      throw new Error('无法为这一集匹配字幕与音频。');
    }
    onProgress?.({ phase: 'download' });
    const snapshot = await episodeAudio.capture(input.audioUrl, {
      signal,
      onProgress: onProgress && ((completed, total) => onProgress({ phase: 'download', completed, total })),
    });
    try {
      const result = await transcribe(snapshot.filePath);
      signal.throwIfAborted();
      await episodeAudio.bind(snapshot.audioUrl, { id: input.transcriptId, text: result.text });
      return { ...result, audioUrl: snapshot.audioUrl };
    } catch (error) {
      await episodeAudio.discard(snapshot.audioUrl).catch(() => {});
      throw error;
    }
  } finally {
    transcription = undefined;
    finished.resolve();
  }
}

async function start() {
  const dataDir = app.getPath('userData');
  const resourceDir = app.isPackaged
    ? join(process.resourcesPath, 'vibe')
    : fileURLToPath(new URL('../build/vibe/', import.meta.url));
  engine = createEngine({ dataDir, resourceDir });
  episodeAudio = createEpisodeAudioCache({ dataDir, downloadAudio: downloadPodcastAudio });
  const translationResources = app.isPackaged
    ? join(process.resourcesPath, 'translation')
    : fileURLToPath(new URL('../build/translation/', import.meta.url));
  translator = createTranslation({ dataDir, resourceDir: translationResources });
  const library = createTranscriptLibrary({ dataDir, safeStorage });
  transcriptAudio = createTranscriptAudio({
    dataDir, library, episodeAudio,
    encode: async options => encodeTranscriptAudio({
      ...options, ffmpegPath: await engine.ensureFfmpeg({ signal: options.signal }),
    }),
  });
  downloads = createPodcastDownloads({ dataDir, episodeAudio, library, pairedAudio: transcriptAudio.describeLocalAudio });
  appInfo = await loadDesktopAppInfo();
  updateService = typeof globalThis.fetch === 'function'
    ? createUpdateService({ current: appInfo, platform: 'windows' })
    : {
      getInfo: () => ({ ...appInfo }),
      check: async () => ({ current: { ...appInfo }, latest: null, updateAvailable: false }),
    };
  registerDesktopHandlers(library);
  server = createListeningServer({ desktop: true, resolveDesktopAudio: pathname => episodeAudio.resolveRequest(pathname) });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  window = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 420,
    minHeight: 520,
    title: 'écoute. 法语听力',
    icon,
    backgroundColor: '#f1eadc',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload,
      additionalArguments: [`--ecoute-origin=${origin}`],
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  window.removeMenu();
  if (hidden) {
    window.webContents.setAudioMuted(true);
    if (!window.webContents.isAudioMuted()) throw new Error('Could not mute the hidden test window.');
  }
  window.webContents.session.setPermissionRequestHandler((_, __, callback) => callback(false));
  window.webContents.session.setPermissionCheckHandler(() => false);
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, target) => {
    if (!belongsToApp(target)) event.preventDefault();
  });
  window.webContents.on('will-redirect', (event, target) => {
    if (!belongsToApp(target)) event.preventDefault();
  });
  if (!hidden) window.once('ready-to-show', () => window.show());
  await window.loadURL(origin);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (hidden || !window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', (event) => {
    if (closing) return;
    event.preventDefault();
    closing = true;
    const running = transcription;
    running?.controller.abort();
    const translating = translationJob;
    translating?.controller.abort();
    transcriptAudio?.close();
    server?.close();
    server?.closeAllConnections();
    Promise.resolve(engine?.close())
      .catch(console.error)
      .then(() => running?.done)
      .then(() => translator?.close())
      .catch(console.error)
      .then(() => translating?.done)
      .then(() => episodeAudio?.close())
      .catch(console.error)
      .finally(() => app.quit());
  });
  app.whenReady().then(start).catch((error) => {
    console.error(error);
    if (!hidden) {
      dialog.showErrorBox('écoute. 无法启动', error.code === 'EADDRINUSE'
        ? `本机端口 ${port} 已被占用。请关闭占用该端口的程序后重试。`
        : '客户端启动失败。请重新打开，或尝试重新安装。');
    }
    process.exitCode = 1;
    app.quit();
  });
}
