// Sandboxed preload: exposes a narrow, promise-based API to the PC UI as window.ethanshare.
// No Node.js or Electron objects leak into the page.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);
const subscribe = (channel) => (callback) => {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('ethanshare', {
  platform: process.platform,

  getState: () => invoke('es:getState'),
  onState: subscribe('es:state'),
  getHistory: () => invoke('es:getHistory'),
  onHistory: subscribe('es:history'),

  /** Accepts an array of File objects (not a FileList — contextBridge can't clone those); resolves real paths here, not in the page. */
  addFiles: (files) => {
    const paths = Array.from(files || [], (file) => {
      try {
        return webUtils.getPathForFile(file);
      } catch {
        return '';
      }
    }).filter(Boolean);
    return invoke('es:addPaths', paths);
  },
  pickFiles: () => invoke('es:pickFiles'),
  pickFolder: () => invoke('es:pickFolder'),
  removeShared: (id) => invoke('es:removeShared', id),
  clearShared: () => invoke('es:clearShared'),

  disconnect: (handle) => invoke('es:disconnect', handle),
  rejectPairing: (id) => invoke('es:rejectPairing', id),
  regenerateQr: () => invoke('es:regenerateQr'),
  setSharing: (on) => invoke('es:setSharing', on),
  cancelTransfer: (id) => invoke('es:cancelTransfer', id),

  updateSettings: (patch) => invoke('es:updateSettings', patch),
  chooseReceiveDir: () => invoke('es:chooseReceiveDir'),
  openReceiveDir: () => invoke('es:openReceiveDir'),
  showHistoryItem: (id) => invoke('es:showHistoryItem', id),
  clearHistory: () => invoke('es:clearHistory'),
  copyText: (text) => invoke('es:copyText', text),
  openHotspotSettings: () => invoke('es:openHotspotSettings'),
});
