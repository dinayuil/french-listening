const { contextBridge, ipcRenderer } = require('electron');

const originArg = process.argv.find(argument => argument.startsWith('--ecoute-origin='));
const allowedOrigin = originArg?.slice('--ecoute-origin='.length);

if (allowedOrigin && window.location.origin === allowedOrigin && window.location.pathname === '/') {
  const methods = [
    'models', 'downloadModel', 'transcribe', 'cancelTranscription', 'getTranscript', 'saveTranscript',
    'updateTranscript', 'translationModels', 'downloadTranslationModel', 'translationParagraphs',
    'translateTranscript', 'cancelTranslation',
    'getWebdavSettings', 'setWebdavSettings', 'testWebdav', 'syncWebdav',
    'discardAudioSnapshot',
  ];
  contextBridge.exposeInMainWorld('ecouteDesktop', Object.fromEntries(
    methods.map(method => [method, payload => ipcRenderer.invoke(`ecoute:${method}`, payload)]),
  ));
}
