const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'serial-port-picker.js'), 'utf8');
const ports = [
  { portId: '3', portName: 'COM3', displayName: 'USB Serial' },
  { portId: '7', portName: 'COM7', displayName: '<img src=x onerror=alert(1)>' }
];

function loadPicker() {
  const document = { activeElement: null };
  class Element {
    constructor(tag = '') { this.tag = tag; this.children = []; this.handlers = {}; this.scrollTop = 0; }
    addEventListener(name, handler) { (this.handlers[name] ||= []).push(handler); }
    emit(name, target = this) {
      for (const handler of this.handlers[name] || []) handler({ target, preventDefault() {} });
    }
    append(...children) { children.forEach(child => { child.parent = this; this.children.push(child); }); }
    remove() { this.parent.children = this.parent.children.filter(child => child !== this); }
    contains(element) { return this.children.some(child => child === element || child.contains(element)); }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [
        ...((selector === 'input' ? child.tag === 'input' : child.className === selector.slice(1)) ? [child] : []),
        ...child.querySelectorAll(selector)
      ]);
    }
    focus() { document.activeElement = this; }
    showModal() { this.open = true; }
    close() { this.open = false; this.emit('close'); }
  }
  const nodes = Object.fromEntries([
    'serialPortModal', 'serialPortForm', 'serialPortList', 'serialPortEmpty',
    'btnConfirmSerialPort', 'btnCancelSerialPort', 'btnCloseSerialPort'
  ].map(id => [id, new Element()]));
  nodes.btnConfirmSerialPort.disabled = true;
  document.getElementById = id => nodes[id];
  document.createElement = tag => new Element(tag);
  const replies = [];
  let update;
  vm.runInNewContext(source, {
    document,
    desktopAPI: {
      onSerialPortList(handler) { update = handler; return () => {}; },
      selectSerialPort: (...args) => replies.push(args)
    },
    addEventListener() {}
  });
  return {
    nodes, replies,
    update: (candidates = ports, requestId = 1) => update({ requestId, ports: candidates }),
    select(id) {
      const radio = nodes.serialPortList.querySelectorAll('input').find(input => input.value === id);
      radio.checked = true;
      nodes.serialPortList.emit('change', radio);
    }
  };
}

test('a single port is unselected until the user selects and confirms it', () => {
  const picker = loadPicker();
  picker.update([ports[1]]);
  assert.equal(picker.nodes.serialPortModal.open, true);
  assert.equal(picker.nodes.btnConfirmSerialPort.disabled, true);
  picker.nodes.serialPortForm.emit('submit');
  assert.deepEqual(picker.replies, []);
  picker.select('7');
  assert.deepEqual(picker.replies, []);
  assert.equal(picker.nodes.btnConfirmSerialPort.disabled, false);
  picker.nodes.serialPortForm.emit('submit');
  assert.deepEqual(picker.replies, [[1, '7']]);
  assert.equal(picker.nodes.serialPortModal.open, false);
});

test('cancel, close button, Esc and external close all cancel exactly once', () => {
  for (const [id, event] of [
    ['btnCancelSerialPort', 'click'], ['btnCloseSerialPort', 'click'],
    ['serialPortModal', 'cancel'], ['serialPortModal', 'close']
  ]) {
    const picker = loadPicker();
    picker.update();
    picker.select('7');
    if (event === 'close') picker.nodes.serialPortModal.open = false;
    picker.nodes[id].emit(event);
    assert.deepEqual(picker.replies, [[1, '']]);
  }
});

test('removing the selected port clears selection and disables confirmation', () => {
  const picker = loadPicker();
  picker.update();
  picker.select('7');
  picker.update([ports[0]]);
  assert.equal(picker.nodes.btnConfirmSerialPort.disabled, true);
  picker.nodes.serialPortForm.emit('submit');
  assert.deepEqual(picker.replies, []);
  picker.select('3');
  picker.nodes.serialPortForm.emit('submit');
  assert.deepEqual(picker.replies, [[1, '3']]);
});

test('list updates preserve selection but a new request resets it', () => {
  const picker = loadPicker();
  picker.update();
  picker.select('7');
  picker.update();
  assert.equal(picker.nodes.btnConfirmSerialPort.disabled, false);
  picker.update(ports, 2);
  assert.equal(picker.nodes.btnConfirmSerialPort.disabled, true);
});

test('empty lists show a connection hint; device names are rendered as plain text', () => {
  const picker = loadPicker();
  picker.update([]);
  assert.equal(picker.nodes.serialPortEmpty.hidden, false);
  assert.equal(picker.nodes.btnConfirmSerialPort.disabled, true);
  picker.update();
  assert.equal(picker.nodes.serialPortEmpty.hidden, true);
  const description = picker.nodes.serialPortList.children[1].children[1].children[1];
  assert.equal(description.textContent, ports[1].displayName);
  assert.equal(description.children.length, 0);
});
