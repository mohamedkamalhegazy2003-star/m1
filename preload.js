const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  info: () => ipcRenderer.invoke("info:get"),
  setConfig: (c) => ipcRenderer.invoke("cfg:set", c),
  openSetup: () => ipcRenderer.invoke("cfg:setup"),
  pickExcel: () => ipcRenderer.invoke("excel:pick"),
  savePdf: (o) => ipcRenderer.invoke("pdf:save", o),
  openUrl: (u) => ipcRenderer.invoke("url:open", u),
  openWhatsApp: (o) => ipcRenderer.invoke("wa:open", o),
  openMail: (o) => ipcRenderer.invoke("mail:open", o),
  pickBackupDir: () => ipcRenderer.invoke("backup:dir"),
  openBackupDir: () => ipcRenderer.invoke("backup:open"),
  setTailscale: (on) => ipcRenderer.invoke("ts:set", on),
  setBind: (ip) => ipcRenderer.invoke("bind:set", ip),
  setRemote: (on) => ipcRenderer.invoke("remote:set", on),
  publicIp: () => ipcRenderer.invoke("ip:public"),
  setBackground: (on) => ipcRenderer.invoke("bg:set", on),
  copyFile: (p) => ipcRenderer.invoke("file:clip", p),
  refocus: () => ipcRenderer.send("win:refocus"),
  showFile: (p) => ipcRenderer.invoke("file:show", p),
  setService: (on) => ipcRenderer.invoke("svc:set", on),
  fixServiceKey: () => ipcRenderer.invoke("svc:fixkey"),
  svcRetry: () => ipcRenderer.invoke("svc:retry"),
  svcLocal: () => ipcRenderer.invoke("svc:local")
});
