// For the window that shows the Bridge of another Mac. Its page comes from that Mac, so it gets nothing that reaches
// into this one: no files, no clipboard, no updater. Only which Macs there are and a way to open their windows.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bridgeDesktop", {
  isElectron: true,
  otherMac: true,
  macs: {
    list: () => ipcRenderer.invoke("macs:list"),
    open: (id) => ipcRenderer.invoke("macs:open", String(id)),
    settings: () => ipcRenderer.invoke("macs:settings"),
    retry: () => ipcRenderer.invoke("macs:retry"),
    onState: (listener) => {
      const handler = (_event, state) => listener(state);
      ipcRenderer.on("macs:state", handler);
      return () => ipcRenderer.removeListener("macs:state", handler);
    },
  },
});

// The session of this window is never written to disk, because of the key in it. What the page keeps for itself
// (theme, drafts) is carried over by the app.
if (location.protocol === "https:") {
  const read = () => Object.fromEntries(Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)]));
  // null: what was kept could not be put back, so it must not be replaced by nothing.
  let last = null;
  try {
    if (localStorage.length === 0) {
      const kept = ipcRenderer.sendSync("macs:storage-load");
      for (const [k, v] of Object.entries(kept ?? {})) if (typeof v === "string") localStorage.setItem(k, v);
    }
    last = JSON.stringify(read());
  } catch {
    // the page starts afresh
  }
  const save = (leaving) => {
    if (last === null) return;
    try {
      const items = read();
      const text = JSON.stringify(items);
      if (text === last) return;
      last = text;
      if (leaving) ipcRenderer.sendSync("macs:storage-save", items);
      else ipcRenderer.send("macs:storage-save", items);
    } catch {
      // ignore
    }
  };
  setInterval(() => save(false), 5_000);
  addEventListener("pagehide", () => save(true));
}
