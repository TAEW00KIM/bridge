const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bridgeDesktop", {
  isElectron: true,
  pickDirectory: () => ipcRenderer.invoke("dialog:pickDirectory"),
  openPath: (filePath) => ipcRenderer.invoke("shell:openPath", filePath),
  readClipboardImage: () => ipcRenderer.invoke("clipboard:readImage"),
});
