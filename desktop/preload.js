const { contextBridge, ipcRenderer, webUtils } = require('electron');
contextBridge.exposeInMainWorld('vegamNative', { call: (cmd, arg) => ipcRenderer.send('cmd', cmd, arg) });
ipcRenderer.on('state', (_e, s) => window.postMessage({ vegamState: s }, '*'));
window.addEventListener('drop', (e) => {
  const paths = [...e.dataTransfer.files].map((f) => webUtils.getPathForFile(f)).filter(Boolean);
  if (paths.length) ipcRenderer.send('drop', paths);
});
