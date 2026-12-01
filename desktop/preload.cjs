const { contextBridge, ipcRenderer } = require('electron');

const originArg = process.argv.find(argument => argument.startsWith('--ecoute-origin='));
const allowedOrigin = originArg?.slice('--ecoute-origin='.length);

if (allowedOrigin && window.location.origin === allowedOrigin && window.location.pathname === '/') {
  const methods = [
    'models', 'downloadModel', 'transcribe', 'cancelTranscription', 'getTranscript', 'saveTranscript',
    'updateTranscript', 'translationModels', 'downloadTranslationModel', 'translationParagraphs',
    'translateTranscript', 'cancelTranslation',
    'getWebdavSettings', 'setWebdavSettings', 'testWebdav', 'syncWebdav',
    'getUpdateInfo', 'checkForUpdates',
    'discardAudioSnapshot',
    'listDownloadedPodcasts', 'downloadPodcast',
    'listCloudPodcasts', 'downloadCloudPodcast', 'deleteCloudPodcast', 'deleteDownloadedPodcast', 'uploadDownloadedPodcast',
  ];
  const api = Object.fromEntries(
    methods.map(method => [method, payload => ipcRenderer.invoke(`ecoute:${method}`, payload)]),
  );
  api.getTranscriptAudio = (id, revision) => ipcRenderer.invoke('ecoute:getTranscriptAudio', { id, revision });
  api.onTaskProgress = (callback) => {
    if (typeof callback !== 'function') throw new TypeError('Expected a progress callback.');
    const receive = (_event, progress) => callback(progress);
    ipcRenderer.on('ecoute:taskProgress', receive);
    return () => ipcRenderer.removeListener('ecoute:taskProgress', receive);
  };
  contextBridge.exposeInMainWorld('ecouteDesktop', api);
}
