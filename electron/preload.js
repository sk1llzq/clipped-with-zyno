'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('zyno', {
  isDesktop: true,
  platform: process.platform,
  getBootstrap: () => invoke('app:bootstrap'),
  onEvent: (callback) => {
    const listener = (_event, payload) => {
      try {
        callback(payload);
      } catch (err) {
        console.error('[zyno] renderer event handler failed:', err);
      }
    };
    ipcRenderer.on('zyno:event', listener);
    return () => ipcRenderer.removeListener('zyno:event', listener);
  },
  updateSettings: (patch) => invoke('settings:update', patch),
  startBuffer: () => invoke('capture:start'),
  stopBuffer: () => invoke('capture:stop'),
  saveClip: () => invoke('capture:save'),
  chooseStorageFolder: () => invoke('storage:choose'),
  openStorageFolder: () => invoke('storage:open'),
  refreshDevices: () => invoke('devices:refresh'),
  listPreviewSources: () => invoke('preview:sources'),
  getPreviewFrame: (sourceId) => invoke('preview:frame', sourceId),
  listClips: () => invoke('clips:list'),
  revealClip: (id) => invoke('clips:reveal', id),
  deleteClip: (id) => invoke('clips:delete', id),
});
