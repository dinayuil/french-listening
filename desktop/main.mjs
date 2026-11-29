import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import { mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createListeningServer } from '../server.mjs';
import { downloadPodcastAudio } from '../lib/podcasts.mjs';
import { createEngine } from './engine.mjs';
import { createTranscriptLibrary } from './library.mjs';

const port = 43971;
const origin = `http://127.0.0.1:${port}`;
const hidden = process.argv.includes('--ecoute-hidden');
const demoPath = fileURLToPath(new URL('../public/demo-fr.mp3', import.meta.url));
const preload = fileURLToPath(new URL('./preload.cjs', import.meta.url));
const icon = fileURLToPath(new URL('./ecoute.ico', import.meta.url));
const localMediaTypes = ['mp3', 'm4a', 'mp4', 'aac', 'wav', 'flac', 'ogg', 'opus', 'webm', 'mkv', 'mov'];

let window;
let server;
let engine;
let transcription;
let closing = false;
app.setName('Ecoute');

const requestedDataDir = app.commandLine.getSwitchValue('user-data-dir');
if (requestedDataDir && isAbsolute(requestedDataDir)) {
  await mkdir(requestedDataDir, { recursive: true });
  app.setPath('userData', requestedDataDir);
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
    getTranscript: (id) => library.getTranscript(id),
    saveTranscript: (record) => library.saveTranscript(record),
    getWebdavSettings: () => library.getWebdavSettings(),
    setWebdavSettings: (settings) => library.setWebdavSettings(settings),
    testWebdav: () => library.testWebdav(),
    syncTranscripts: () => library.syncTranscripts(),
  };

  for (const [name, action] of Object.entries(actions)) {
    ipcMain.handle(`ecoute:${name}`, async (event, payload) => {
      if (!window || window.isDestroyed() || event.sender !== window.webContents
        || event.senderFrame !== window.webContents.mainFrame || !belongsToApp(event.senderFrame.url)) {
        throw new Error('此窗口无法访问桌面功能。');
      }
      return action(payload);
    });
  }
}

async function transcribeEpisode(input) {
  if (!input || typeof input.modelId !== 'string') throw new Error('请选择转录模型。');
  if (transcription) throw new Error('本机有一个字幕正在生成。');
  const { modelId } = input;
  const controller = new AbortController();
  const finished = Promise.withResolvers();
  transcription = { controller, done: finished.promise };
  const { signal } = controller;
  try {
    if (input.chooseFile === true) {
      const selected = await dialog.showOpenDialog(window, {
        title: '选择要转录的音频文件',
        properties: ['openFile'],
        filters: [{ name: '音频和视频', extensions: localMediaTypes }],
      });
      if (selected.canceled || signal.aborted || !selected.filePaths[0]) return null;
      return await engine.transcribe({ modelId, filePath: selected.filePaths[0], signal });
    }

    if (input.demo === true) {
      const filePath = app.isPackaged ? join(process.resourcesPath, 'demo-fr.mp3') : demoPath;
      return await engine.transcribe({ modelId, filePath, signal });
    }

    if (typeof input.audioUrl !== 'string') throw new Error('没有可转录的播客音频。');
    return await engine.transcribe({ modelId, audioUrl: input.audioUrl, signal });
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
  engine = createEngine({ dataDir, resourceDir, downloadAudio: downloadPodcastAudio });
  registerDesktopHandlers(createTranscriptLibrary({ dataDir, safeStorage }));
  server = createListeningServer({ desktop: true });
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
  window.webContents.setAudioMuted(hidden);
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
    server?.close();
    server?.closeAllConnections();
    Promise.resolve(engine?.close()).catch(console.error).finally(() => app.quit());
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
