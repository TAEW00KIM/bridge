const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bridgeDesktop", {
  isElectron: true,
  pickDirectory: () => ipcRenderer.invoke("dialog:pickDirectory"),
  openPath: (filePath) => ipcRenderer.invoke("shell:openPath", filePath),
  openDefault: (filePath) => ipcRenderer.invoke("shell:openDefault", filePath),
  openInEditor: (filePath) => ipcRenderer.invoke("shell:openInEditor", filePath),
  copyFileToClipboard: (filePath) => ipcRenderer.invoke("clipboard:copyFile", filePath),
  readClipboardImage: () => ipcRenderer.invoke("clipboard:readImage"),
});
