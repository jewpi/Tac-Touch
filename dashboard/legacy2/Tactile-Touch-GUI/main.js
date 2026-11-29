const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const { readFile } = require('node:fs/promises');

let mainWindow = null;
let pendingPortSelection = null;
let serialRequestId = 0;

function finishPortSelection(portId = '') {
  const pending = pendingPortSelection;
  pendingPortSelection = null;
  pending?.callback(portId);
}

ipcMain.on('serial-port-select', (event, selection) => {
  const pending = pendingPortSelection;
  if (!pending || event.sender !== pending.webContents ||
      event.senderFrame !== pending.webContents.mainFrame ||
      selection?.requestId !== pending.requestId) return;
  if (selection.portId === '' || pending.ports.has(selection.portId)) {
    finishPortSelection(selection.portId);
  }
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1560,
    height: 940,
    minWidth: 1180,
    minHeight: 740,
    backgroundColor: '#0B0C0E',
    title: 'Tactile-Touch-GUI',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // Keep WebSerial pending until the user explicitly confirms a listed port.
  const window = mainWindow;
  const contents = window.webContents;
  const ses = contents.session;
  ses.setPermissionCheckHandler((webContents, permission) => permission === 'serial');
  ses.setDevicePermissionHandler((details) => details.deviceType === 'serial');
  const publishPorts = () => {
    const pending = pendingPortSelection;
    if (!pending || pending.webContents !== contents) return;
    try {
      contents.send('serial-port-list', {
        requestId: pending.requestId,
        ports: Array.from(pending.ports.values(), ({ portId, portName, displayName }) =>
          ({ portId, portName, displayName: displayName || '' }))
      });
    } catch {
      finishPortSelection();
    }
  };
  const selectPort = (event, portList, webContents, callback) => {
    event.preventDefault();
    if (webContents !== contents) {
      callback('');
      return;
    }
    finishPortSelection();
    pendingPortSelection = {
      requestId: ++serialRequestId,
      webContents,
      callback,
      ports: new Map((portList || []).map(port => [port.portId, port]))
    };
    publishPorts();
  };
  const addPort = (event, port, webContents) => {
    if (webContents !== contents || !pendingPortSelection) return;
    pendingPortSelection.ports.set(port.portId, port);
    publishPorts();
  };
  const removePort = (event, port, webContents) => {
    if (webContents !== contents || !pendingPortSelection) return;
    pendingPortSelection.ports.delete(port.portId);
    publishPorts();
  };
  ses.on('select-serial-port', selectPort);
  ses.on('serial-port-added', addPort);
  ses.on('serial-port-removed', removePort);
  contents.on('did-start-navigation', (event, url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) finishPortSelection();
  });
  contents.on('render-process-gone', () => finishPortSelection());
  contents.on('destroyed', () => finishPortSelection());
  window.on('closed', () => {
    finishPortSelection();
    ses.removeListener('select-serial-port', selectPort);
    ses.removeListener('serial-port-added', addPort);
    ses.removeListener('serial-port-removed', removePort);
    if (mainWindow === window) mainWindow = null;
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
}

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.handle('toggle-fullscreen', () => {
  if (!mainWindow) return false;
  const nextState = !mainWindow.isFullScreen();
  mainWindow.setFullScreen(nextState);
  return nextState;
});

ipcMain.handle('read-gripper-model', async () => {
  const assetRoot = path.join(__dirname, 'src', 'assets', 'ag95');
  const names = ['base_link.STL', 'crank_Link.STL', 'rod_Link.STL',
    'proximal_phalanx_Link.STL', 'distal_phalanx_Link.STL'];
  const [urdf, ...buffers] = await Promise.all([
    readFile(path.join(assetRoot, 'dh_robotics_ag95.urdf'), 'utf8'),
    ...names.map(name => readFile(path.join(assetRoot, 'meshes', 'visual', name)))
  ]);
  return { urdf, meshes: Object.fromEntries(names.map((name, index) => [name, buffers[index]])) };
});

ipcMain.handle('read-hand-model', async () => {
  const assetRoot = path.join(__dirname, 'src', 'assets', 'orca-v2-left');
  const names = ['ForeArmStructure-Model.stl', 'I-AP-L.stl', 'I-FingerTipAssembly.stl',
    'I-PP.stl', 'L-Carpals.stl', 'L-T-AP.stl', 'M-AP.stl', 'M-FingerTipAssembly.stl',
    'M-PP.stl', 'P-AP.stl', 'P-FingerTipAssembly.stl', 'P-PP.stl', 'T-DP.stl',
    'T-PP.stl', 'T-TP-L.stl', 'TopTower-Model.stl'];
  const [urdf, ...buffers] = await Promise.all([
    readFile(path.join(assetRoot, 'orcahand_left.urdf'), 'utf8'),
    ...names.map(name => readFile(path.join(assetRoot, name)))
  ]);
  return { model: 'orca-left', urdf, meshes: Object.fromEntries(names.map((name, index) => [name, buffers[index]])) };
});
