const { contextBridge, ipcRenderer } = require('electron');

// The macOS permission gate gets only the capabilities it needs. It cannot
// read profile data, change settings, capture media, or invoke the assistant.
contextBridge.exposeInMainWorld('cue', {
  permissionsCheck: () => ipcRenderer.invoke('permissions:check'),
  permissionsContinue: () => ipcRenderer.send('permissions:continue'),
  openPane: (url) => ipcRenderer.send('open-pane', url),
  quit: () => ipcRenderer.send('app:quit'),
  log: (message) => ipcRenderer.send('log', message),
});
