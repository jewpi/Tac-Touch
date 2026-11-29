const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const port = (id, name = `COM${id}`) => ({ portId: id, portName: name });

function loadPortPicker() {
  const session = new EventEmitter();
  session.setPermissionCheckHandler = () => {};
  session.setDevicePermissionHandler = () => {};
  const ipcMain = new EventEmitter();
  const ipcHandlers = new Map();
  ipcMain.handle = (name, handler) => ipcHandlers.set(name, handler);
  const contents = new EventEmitter();
  contents.session = session;
  contents.mainFrame = {};
  const messages = [];
  contents.send = (channel, payload) => messages.push({ channel, ...payload });
  let window;
  const electron = {
    app: { whenReady: () => ({ then: ready => ready() }), on() {} },
    BrowserWindow: class extends EventEmitter {
      constructor() { super(); this.webContents = contents; window = this; }
      loadFile() {}
    },
    ipcMain
  };
  vm.runInNewContext(source, {
    require: name => name === 'electron' ? electron : require(name),
    __dirname,
    process: { platform: 'win32' }
  }, { filename: 'main.js' });

  return {
    contents, session, window, messages,
    readModel: (...args) => ipcHandlers.get('read-gripper-model')(null, ...args),
    readHandModel: (...args) => ipcHandlers.get('read-hand-model')(null, ...args),
    request(ports) {
      const selected = [];
      let prevented = false;
      session.emit('select-serial-port', { preventDefault() { prevented = true; } },
        ports, contents, id => selected.push(id));
      assert.equal(prevented, true);
      return selected;
    },
    choose(portId, requestId = messages.at(-1).requestId, sender = contents, senderFrame = contents.mainFrame) {
      ipcMain.emit('serial-port-select', { sender, senderFrame }, { requestId, portId });
    }
  };
}

test('one port waits for an explicit confirmation and completes exactly once', () => {
  const picker = loadPortPicker();
  const selected = picker.request([{ ...port('7'), displayName: 'Arduino GIGA' }]);
  assert.deepEqual(selected, []);
  assert.equal(picker.messages[0].channel, 'serial-port-list');
  assert.equal(picker.messages[0].ports[0].displayName, 'Arduino GIGA');
  picker.choose('7');
  picker.choose('7');
  assert.deepEqual(selected, ['7']);
});

test('confirmation returns the chosen port, not the first candidate', () => {
  const picker = loadPortPicker();
  const selected = picker.request([port('3'), port('7')]);
  picker.choose('7');
  assert.deepEqual(selected, ['7']);
});

test('cancel returns an empty port ID exactly once', () => {
  const picker = loadPortPicker();
  const selected = picker.request([port('7')]);
  picker.choose('');
  picker.choose('7');
  assert.deepEqual(selected, ['']);
});

test('an empty list stays open for newly attached ports', () => {
  const picker = loadPortPicker();
  const selected = picker.request(undefined);
  assert.equal(picker.messages[0].ports.length, 0);
  assert.deepEqual(selected, []);
  picker.session.emit('serial-port-added', {}, port('7'), picker.contents);
  assert.equal(picker.messages.at(-1).ports[0].portId, '7');
  picker.choose('7');
  assert.deepEqual(selected, ['7']);
});

test('removed ports and unlisted IDs cannot be confirmed', () => {
  const picker = loadPortPicker();
  const selected = picker.request([port('3'), port('7')]);
  picker.session.emit('serial-port-removed', {}, port('7'), picker.contents);
  assert.equal(picker.messages.at(-1).ports.length, 1);
  picker.choose('7');
  picker.choose('unknown');
  assert.deepEqual(selected, []);
  picker.choose('3');
  assert.deepEqual(selected, ['3']);
});

test('stale requests, other windows and child frames cannot choose a port', () => {
  const picker = loadPortPicker();
  const first = picker.request([port('3')]);
  const oldId = picker.messages.at(-1).requestId;
  const second = picker.request([port('7')]);
  const currentId = picker.messages.at(-1).requestId;
  assert.deepEqual(first, ['']);
  picker.choose('7', oldId);
  picker.choose('7', currentId, {});
  picker.choose('7', currentId, picker.contents, {});
  assert.deepEqual(second, []);
  picker.choose('7');
  assert.deepEqual(second, ['7']);
});

test('navigation, a crashed renderer and closing the window cancel pending requests', () => {
  for (const event of ['did-start-navigation', 'render-process-gone', 'destroyed']) {
    const picker = loadPortPicker();
    const selected = picker.request([port('7')]);
    picker.contents.emit(event, {}, 'file:///reload', false, true);
    assert.deepEqual(selected, ['']);
  }
  const picker = loadPortPicker();
  const selected = picker.request([port('7')]);
  picker.window.emit('closed');
  assert.deepEqual(selected, ['']);
  assert.equal(picker.session.listenerCount('select-serial-port'), 0);
  assert.equal(picker.session.listenerCount('serial-port-added'), 0);
  assert.equal(picker.session.listenerCount('serial-port-removed'), 0);
});

test('a renderer delivery failure cancels without opening a port', () => {
  const picker = loadPortPicker();
  picker.contents.send = () => { throw new Error('Renderer unavailable'); };
  assert.deepEqual(picker.request([port('7')]), ['']);
});

test('model IPC returns only the fixed official assets and ignores supplied paths', async () => {
  const picker = loadPortPicker();
  const result = await picker.readModel('../../.env');
  assert.match(result.urdf, /name="dh_robotics_ag95_gripper"/);
  assert.deepEqual(Object.keys(result.meshes).sort(), [
    'base_link.STL', 'crank_Link.STL', 'distal_phalanx_Link.STL',
    'proximal_phalanx_Link.STL', 'rod_Link.STL'
  ]);
  const crypto = require('node:crypto');
  const sourceRoot = path.join(__dirname, '../../../reference/dh-robotics/ag95');
  const manifest = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'source-manifest.json'), 'utf8'));
  for (const [name, buffer] of Object.entries(result.meshes)) {
    const entry = manifest.files.find(file => file.path === `meshes/visual/${name}`);
    assert.equal(buffer.length, entry.bytes);
    assert.equal(crypto.createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex'), entry.git_blob_sha1);
  }
  assert.equal(result.urdf, fs.readFileSync(path.join(sourceRoot, 'dh_robotics_ag95_description/urdf/dh_robotics_ag95.urdf'), 'utf8'));
});

test('hand IPC returns the pinned left-hand assets and ignores supplied paths', async () => {
  const picker = loadPortPicker();
  const result = await picker.readHandModel('../../.env');
  assert.equal(result.model, 'orca-left');
  assert.match(result.urdf, /name="orcahand_left"/);
  const assetRoot = path.join(__dirname, 'src/assets/orca-v2-left');
  const manifest = JSON.parse(fs.readFileSync(path.join(assetRoot, 'source-manifest.json'), 'utf8'));
  assert.equal(Object.keys(result.meshes).length, 16);
  const crypto = require('node:crypto');
  for (const entry of manifest.files) {
    const buffer = fs.readFileSync(path.join(assetRoot, entry.file));
    assert.equal(buffer.length, entry.bytes);
    assert.equal(crypto.createHash('sha256').update(buffer).digest('hex'), entry.sha256);
    if (entry.file.endsWith('.stl')) assert.deepEqual(result.meshes[entry.file], buffer);
  }
});
