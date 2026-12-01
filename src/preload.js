'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);
const EVENTS = new Set(['job:update', 'stats', 'counts', 'proxy:progress', 'files:open']);

contextBridge.exposeInMainWorld('api', {
  getSettings: invoke('settings:get'),
  setSettings: invoke('settings:set'),
  getStats: invoke('stats:get'),
  systemInfo: invoke('system:info'),
  pickFolder: invoke('dialog:folder'),
  pickFiles: invoke('dialog:files'),
  expand: invoke('files:expand'),
  probe: invoke('file:probe'),
  poster: invoke('file:poster'),
  strip: invoke('file:strip'),
  proxy: invoke('preview:proxy'),
  stopProxy: invoke('preview:stop'),
  clearCache: invoke('cache:clear'),
  queueAdd: invoke('queue:add'),
  queueCancel: invoke('queue:cancel'),
  removeFile: invoke('file:remove'),
  showInFolder: invoke('shell:show'),
  openFolder: invoke('shell:openFolder'),
  pathForFile: (f) => webUtils.getPathForFile(f),
  on: (ch, cb) => { if (EVENTS.has(ch)) ipcRenderer.on(ch, (_e, payload) => cb(payload)); },
});
