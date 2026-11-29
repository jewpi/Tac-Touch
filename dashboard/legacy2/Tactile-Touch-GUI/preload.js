const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopAPI', {
  toggleFullscreen: () => ipcRenderer.invoke('toggle-fullscreen'),
  readGripperModel: () => ipcRenderer.invoke('read-gripper-model'),
  readHandModel: () => ipcRenderer.invoke('read-hand-model'),
  onSerialPortList: (listener) => {
    const handler = (event, ports) => listener(ports);
    ipcRenderer.on('serial-port-list', handler);
    return () => ipcRenderer.removeListener('serial-port-list', handler);
  },
  selectSerialPort: (requestId, portId) =>
    ipcRenderer.send('serial-port-select', { requestId, portId }),
  platform: process.platform,
  version: '2.4.1'
});
