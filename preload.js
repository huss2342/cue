const { contextBridge, ipcRenderer } = require('electron');
const platform = process.platform;

contextBridge.exposeInMainWorld('cue', {
  platform,
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  settingsSet: (patch) => ipcRenderer.invoke('settings:set', patch),
  whisperModels: () => ipcRenderer.invoke('whisper:models'),
  whisperModelDownload: (modelId) => ipcRenderer.invoke('whisper:model-download', modelId),
  whisperModelCancel: (modelId) => ipcRenderer.invoke('whisper:model-cancel', modelId),
  whisperModelDelete: (modelId) => ipcRenderer.invoke('whisper:model-delete', modelId),
  whisperModelImport: (modelId) => ipcRenderer.invoke('whisper:model-import', modelId),
  platformInfo: () => ipcRenderer.invoke('platform:info'),
  ask: (payload) => ipcRenderer.send('ask', payload),
  askCancel: () => ipcRenderer.send('ask:cancel'),
  captureState: () => ipcRenderer.invoke('capture:state'),
  captureEnsure: () => ipcRenderer.invoke('capture:ensure'),
  startListening: (immediate) => ipcRenderer.send('capture:start-listening', immediate === true),
  openSoundSettings: () => ipcRenderer.invoke('audio:open-sound-settings'),
  startWindowsLoopback: () => ipcRenderer.invoke('audio:loopback-start'),
  stopWindowsLoopback: () => ipcRenderer.send('audio:loopback-stop'),
  micPcm: (arrayBuffer) => ipcRenderer.send('mic:pcm', arrayBuffer),
  systemPcm: (arrayBuffer) => ipcRenderer.send('system:pcm', arrayBuffer),
  windowGesture: (payload) => ipcRenderer.send('window:gesture', payload),
  setWindowCollapsed: (collapsed) => ipcRenderer.send('window:set-collapsed', collapsed),
  clearTranscript: () => ipcRenderer.invoke('transcript:clear'),
  openPane: (url) => ipcRenderer.send('open-pane', url),
  appLinkState: () => ipcRenderer.invoke('applink:state'),
  appLinkRevoke: (callerId) => ipcRenderer.invoke('applink:revoke', callerId),
  appLinkConsentRespond: (id, allowed) => ipcRenderer.send('applink:consent-response', { id, allowed }),
  pickProfileDocument: () => ipcRenderer.invoke('profile:pickDocument'),
  quit: () => ipcRenderer.send('app:quit'),
  quitCancelled: () => ipcRenderer.send('app:quit-cancelled'),
  log: (msg) => ipcRenderer.send('log', msg),
  on: (channel, cb) => {
    const allowed = ['capture:state', 'audio:loopback', 'llm:start', 'llm:token', 'llm:done', 'llm:error', 'status', 'transcript', 'stt:interim', 'stt:final', 'stt:status', 'vad:state', 'applink:consent-request', 'hide:toggle', 'shortcut:assist', 'shortcut:say', 'smart:changed', 'chat:scroll', 'app:prepare-quit', 'whisper:download-progress', 'whisper:models-changed'];
    if (!allowed.includes(channel)) return;
    ipcRenderer.on(channel, (_e, data) => cb(data));
  }
});
