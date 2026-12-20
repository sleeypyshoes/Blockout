const { contextBridge, ipcRenderer } = require('electron');
const call = (channel) => async (...args) => {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res.ok) throw new Error(res.error);
  return res.value;
};
contextBridge.exposeInMainWorld('blockout', {
  meta: call('meta'), getSettings: call('settings:get'), peaks: call('media:peaks'), setSettings: call('settings:set'), pick: call('pick'),
  plan: call('plan'), exportDraft: call('export'), open: call('open'),
  openPresenter: call('presenter:open'), getPresenter: call('presenter:get'), editPresenter: call('presenter:edit'),
  undoPresenter: call('presenter:undo'), closePresenter: call('presenter:close'), searchArchive: call('archive:search'),
  onProgress: (fn) => ipcRenderer.on('progress', (_e, message) => fn(message)),
  getUpdate: call('update:get'), installUpdate: call('update:install'), checkUpdate: call('update:check'), downloadUpdate: call('update:download'),
  onUpdate: (fn) => ipcRenderer.on('update', (_e, state) => fn(state)),
});
