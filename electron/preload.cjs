const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bridgeDesktop", {
  isElectron: true,
  pickDirectory: () => ipcRenderer.invoke("dialog:pickDirectory"),
  fileAct: (action, filePath) => ipcRenderer.invoke("file:act", String(action), filePath),
  openPath: (filePath) => ipcRenderer.invoke("shell:openPath", filePath),
  openDefault: (filePath) => ipcRenderer.invoke("shell:openDefault", filePath),
  openInEditor: (filePath) => ipcRenderer.invoke("shell:openInEditor", filePath),
  copyFileToClipboard: (filePath) => ipcRenderer.invoke("clipboard:copyFile", filePath),
  readClipboardImage: () => ipcRenderer.invoke("clipboard:readImage"),
  macs: {
    list: () => ipcRenderer.invoke("macs:list"),
    open: (id) => ipcRenderer.invoke("macs:open", String(id)),
    settings: () => ipcRenderer.invoke("macs:settings"),
    reload: () => ipcRenderer.invoke("macs:reload"),
    find: () => ipcRenderer.invoke("macs:find"),
    onState: (listener) => {
      const handler = (_event, state) => listener(state);
      ipcRenderer.on("macs:state", handler);
      return () => ipcRenderer.removeListener("macs:state", handler);
    },
  },
  updates: {
    getState: () => ipcRenderer.invoke("updates:getState"),
    check: () => ipcRenderer.invoke("updates:check"),
    install: () => ipcRenderer.invoke("updates:install"),
    setAutoCheck: (on) => ipcRenderer.invoke("updates:setAutoCheck", Boolean(on)),
    onState: (listener) => {
      const handler = (_event, state) => listener(state);
      ipcRenderer.on("updates:state", handler);
      return () => ipcRenderer.removeListener("updates:state", handler);
    },
  },
});
