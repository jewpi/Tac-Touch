const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const filterSource = fs.readFileSync(path.join(__dirname, 'signal-filter.js'), 'utf8');
const testAccess = `initColormaps(); globalThis.testApp = {
  state, pads, dom, rebuildPads, stepPhysics, importLoggerCSV, exportLoggerCSV,
  applyPlaybackFrame, renderHeatmap, renderCenter3DCutaway, renderTrendChart,
  bindPadPointer, importLoggerFile, ingestSerialLine, getSerialReceiveStatus,
  startSensorReceiveSession, updateSensorOnlyUI, tare
};`;

function createApp() {
  let now = 1000;
  let exportedBlob;
  const warnings = [];
  const context = vm.createContext({
    console: { warn: (...args) => warnings.push(args) },
    performance: { now: () => now },
    addEventListener() {},
    requestAnimationFrame() {},
    document: {
      createElement: () => ({ click() {} }),
      getElementById: () => null,
      querySelectorAll: () => []
    },
    navigator: {},
    TextEncoder,
    TextDecoderStream,
    Blob,
    URL: {
      createObjectURL(blob) {
        exportedBlob = blob;
        return 'blob:test';
      },
      revokeObjectURL() {}
    }
  });
  // Execute only the fixed repository app.js plus the constant test hook above.
  // The sandbox supplies synthetic DOM/serial APIs and never opens a hardware port.
  vm.runInContext(filterSource, context);
  vm.runInContext(source.replace(/\}\)\(\);\s*$/, `${testAccess}\n})();`), context);
  context.testApp.rebuildPads(2);
  context.testApp.dom.orcaZones = {};
  context.testApp.dom.handCards = {};
  return {
    context,
    ...context.testApp,
    warnings,
    setTime(value) {
      now = value;
    },
    getExportedBlob() {
      return exportedBlob;
    }
  };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('sensor CSV preserves channel positions and rejects malformed or incomplete frames', () => {
  const app = createApp();
  const ingest = app.context.ingestArduinoCSV;
  assert.equal(ingest('0,-18,6,142,37,91'), true);
  assert.equal(app.state.gridRes, 1);
  assert.equal(app.state.lastTimeMs, 0);
  assert.equal(app.pads.left_finger.taxels[0].countsDx, -18);
  assert.equal(app.pads.right_finger.taxels[0].countsDx, 18);
  const channels = [
    [1, 2, 10, 20, 30],
    [3, 4, 11, 21, 31],
    [5, 6, 12, 22, 32],
    [7, 8, 13, 23, 33]
  ];
  assert.equal(ingest([12, ...channels.flat()].join(',')), true);
  assert.equal(app.state.gridRes, 2);
  assert.deepEqual(plain(app.pads.left_finger.taxels.map((taxel) => [taxel.countsDx, taxel.countsDy])), [
    [1, 2],
    [3, 4],
    [5, 6],
    [7, 8]
  ]);
  const previous = plain(app.pads);
  for (const invalid of [
    '1,bad,2,3,4,5,6',
    '1,,2,3,4,5,6',
    '1,Infinity,2,3,4,5',
    '1,2x,2,3,4,5',
    `${[12, ...channels.flat()].join(',')},99`
  ]) {
    assert.equal(ingest(invalid), false, invalid);
    assert.deepEqual(plain(app.pads), previous);
  }
});

test('JSON packets preserve zero metadata and the hardware read-failure sentinel', () => {
  const app = createApp();
  assert.equal(
    app.context.ingestArduinoCSV('{"dx":0,"dy":0,"frame_avg":0,"shutter":0,"iqa":255,"pressure":0,"temp":0}'),
    true
  );
  const taxel = app.pads.left_finger.taxels[0];
  assert.equal(taxel.readFail, true);
  assert.equal(taxel.frameAvg, 0);
  assert.equal(taxel.shutter, 0);
  assert.equal(taxel.iqa, 255);
  assert.equal(app.state.multimodal.pressure, 0);
  assert.equal(app.context.ingestArduinoCSV('{broken'), false);
  assert.equal(app.warnings.length, 1);
});

test('logger CSV round trip preserves all taxels, zero time, zero grip and empty multimodal slots', async () => {
  const app = createApp();
  const frame = {
    t: 0,
    res: 2,
    peakCnt: 12,
    slipState: 'E-STOP',
    gripPct: 0,
    pressure: 0,
    vibration: null,
    temp: null,
    lTaxels: [
      [1, -2],
      [3, 4],
      [5, 6],
      [7, 8]
    ],
    rTaxels: [
      [-1, -2],
      [-3, 4],
      [-5, 6],
      [-7, 8]
    ]
  };
  app.state.logger.buffer = [frame];
  app.exportLoggerCSV();
  const csv = await app.getExportedBlob().text();
  app.state.logger.buffer = [];
  app.importLoggerCSV(csv);
  assert.deepEqual(plain(app.state.logger.buffer), [frame]);
  assert.equal(app.state.lastTimeMs, 0);
  assert.equal(app.state.gripForcePct, 0);
  assert.deepEqual(plain(app.pads.right_finger.taxels.map((taxel) => [taxel.countsDx, taxel.countsDy])), frame.rTaxels);
});

test('logger import falls back for invalid payloads and missing optional columns', () => {
  const app = createApp();
  app.importLoggerCSV('header\n0,1,0,STABLE,0');
  assert.equal(app.state.multimodal.pressure, null);
  assert.equal(app.state.multimodal.vibration, null);
  assert.equal(app.state.multimodal.temp, null);
  app.importLoggerCSV('header\n0,999999,0,STABLE,0,,,,4,5,6,7,"{""l"":[null],""r"":[[1,2]]}"');
  assert.equal(app.state.gridRes, 1);
  assert.deepEqual(plain(app.state.logger.buffer[0].lTaxels), [[4, 5]]);
  assert.deepEqual(plain(app.state.logger.buffer[0].rTaxels), [[1, 2]]);
  app.importLoggerCSV('header\n0,1,0,STABLE,0,,,,4,5,6,7,"broken"');
  assert.deepEqual(plain(app.state.logger.buffer[0].rTaxels), [[6, 7]]);
  assert.equal(app.warnings.length, 1);
});

test('simulated grip feedback preserves boost timing, hold, relaxation, failure and stop priority', () => {
  const app = createApp();
  app.context.ingestArduinoCSV('0,20,0,142,37,91');
  app.stepPhysics();
  assert.equal(app.state.slipState, 'SLIP');
  assert.equal(app.state.gripForcePct, 33);
  assert.equal(app.state.serial.lastTxCmd, 'GRIP:33');
  app.setTime(1050);
  app.stepPhysics();
  assert.equal(app.state.gripForcePct, 33);
  app.state.holdForce = true;
  app.context.ingestArduinoCSV('10,0,0,142,37,91');
  app.setTime(1800);
  app.stepPhysics();
  assert.equal(app.state.slipState, 'STABLE');
  assert.equal(app.state.gripForcePct, 33);
  app.state.holdForce = false;
  app.setTime(2451);
  app.stepPhysics();
  assert.equal(app.state.gripForcePct, 31);
  assert.equal(app.state.serial.lastTxCmd, 'GRIP:31');
  app.context.ingestArduinoCSV('20,0,0,0,0,255');
  app.stepPhysics();
  assert.equal(app.state.slipState, 'Z-ERR');
  app.state.eStop = true;
  app.stepPhysics();
  assert.equal(app.state.slipState, 'E-STOP');
  assert.equal(app.state.gripForcePct, 0);
});

test('pointer down, move and up update the selected pad and respect coupled jaws', () => {
  const app = createApp();
  const handlers = {};
  const element = {
    addEventListener: (type, handler) => {
      handlers[type] = handler;
    },
    setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 })
  };
  app.bindPadPointer({ el: element, padId: 'left_finger' });
  handlers.pointerdown({ pointerId: 1, clientX: 50, clientY: 50 });
  handlers.pointermove({ clientX: 70, clientY: 45 });
  app.stepPhysics();
  assert.equal(app.state.pointer.curX, 0.7);
  assert.ok(app.pads.left_finger.peakCounts > 0);
  assert.ok(app.pads.right_finger.peakCounts > 0);
  assert.ok(app.pads.left_finger.meanDx > 0);
  assert.ok(app.pads.right_finger.meanDx < 0);
  handlers.pointerup();
  assert.equal(app.state.pointer.active, false);
  assert.equal(app.state.pointer.deltaX, 0);
  const solo = createApp();
  solo.state.coupledJaws = false;
  solo.state.pointer.active = true;
  solo.state.pointer.padId = 'left_finger';
  solo.state.pointer.curX = 0.7;
  solo.stepPhysics();
  assert.equal(solo.pads.right_finger.peakCounts, 0);
});

test('serial stream reassembles split packets and cleanup releases resources without hanging', async () => {
  const app = createApp();
  let input;
  let readerClosed = 0;
  let writerReleased = 0;
  let writerAcquired = 0;
  let portClosed = 0;
  const writes = [];
  const port = {
    async open() {},
    readable: new ReadableStream({
      start(controller) {
        input = controller;
      },
      cancel() {
        readerClosed++;
      }
    }),
    writable: {
      getWriter: () => {
        writerAcquired++;
        return {
        async write(data) {
          writes.push(new TextDecoder().decode(data));
        },
        releaseLock() {
          writerReleased++;
        }
        };
      }
    },
    async close() {
      portClosed++;
    }
  };
  app.context.navigator.serial = { requestPort: async () => port };
  assert.equal(await app.context.TactileBridge.connectSerial(), true);
  assert.equal(app.getSerialReceiveStatus(), 'WAITING');
  input.enqueue(new TextEncoder().encode('0,18,'));
  input.enqueue(new TextEncoder().encode('-6,142,37,91\n'));
  await tick();
  assert.equal(app.pads.left_finger.taxels[0].countsDx, 18);
  assert.equal(app.pads.left_finger.taxels[0].countsDy, -6);
  assert.equal(app.pads.right_finger.taxels[0].countsDx, 0);
  assert.equal(app.state.serial.validFrameCount, 1);
  assert.equal(app.state.serial.channelCount, 1);
  assert.equal(app.getSerialReceiveStatus(), 'LIVE');
  assert.equal(app.state.slipState, 'CANDIDATE');
  assert.equal(app.state.gripForcePct, 25);
  await app.context.TactileBridge.sendActuatorCommand('GRIP:45');
  assert.deepEqual(writes, []);
  await Promise.all([app.context.TactileBridge.disconnectSerial(), app.context.TactileBridge.disconnectSerial()]);
  assert.equal(readerClosed, 1);
  assert.equal(writerAcquired, 0);
  assert.equal(writerReleased, 0);
  assert.equal(portClosed, 1);
  assert.equal(app.state.serial.port, null);
  assert.equal(app.state.serial.connected, false);
  assert.equal(app.warnings.length, 0);
});

test('sensor-only serial blocks commands even with an injected writer and file errors remain visible', async () => {
  const app = createApp();
  app.dom.serialStatusText = { textContent: '' };
  app.dom.btnSerialConnect = { classList: { add() {}, remove() {} } };
  app.state.serial.connected = true;
  let writes = 0;
  app.state.serial.writer = {
    async write() {
      writes++;
    }
  };
  for (const command of ['GRIP:45', 'ESTOP', 'TARE']) {
    await app.context.TactileBridge.sendActuatorCommand(command);
  }
  assert.equal(writes, 0);
  assert.equal(app.state.serial.lastError, '');
  app.state.serial.connected = false;
  const input = {
    files: [
      {
        async text() {
          throw new Error('mock file failure');
        }
      }
    ],
    value: 'log.csv'
  };
  await app.importLoggerFile({ target: input });
  assert.equal(input.value, '');
  assert.equal(app.warnings.length, 1);
});

test('four-channel live input stays on LEFT and cannot decay into simulation when reception stops', () => {
  const app = createApp();
  app.context.ingestArduinoCSV('123,100,200,142,37,91');
  app.state.serial.connected = true;
  app.startSensorReceiveSession();
  const channels = [[18,-6,142,37,91], [0,0,0,0,255], [-8,3,140,38,90], [2,4,139,36,92]];
  assert.equal(app.ingestSerialLine([0, ...channels.flat()].join(',')), true);
  assert.equal(app.state.gridRes, 2);
  assert.equal(app.state.serial.channelCount, 4);
  assert.equal(app.state.serial.validFrameCount, 1);
  assert.equal(app.pads.left_finger.taxels[1].readFail, true);
  assert.equal(app.state.slipState, 'READ ERROR');
  const received = plain(app.pads.left_finger.taxels);
  assert.deepEqual(plain(app.pads.right_finger.taxels.map(t => [t.countsDx,t.countsDy])), [[0,0],[0,0],[0,0],[0,0]]);
  assert.equal(app.ingestSerialLine('time_ms,dx,dy'), false);
  assert.equal(app.state.serial.validFrameCount, 1);
  assert.equal(app.context.ingestArduinoCSV('1,999,999,142,37,91'), false);
  app.setTime(5000);
  app.stepPhysics();
  app.tare();
  assert.equal(app.state.lastTimeMs, 0);
  assert.deepEqual(plain(app.pads.left_finger.taxels), received);
  assert.equal(app.getSerialReceiveStatus(), 'STALE');
});

test('serial port open errors reset connection state and remain visible', async () => {
  const app = createApp();
  app.context.navigator.serial = {
    requestPort: async () => ({ async open() { throw new Error('COM7 in use'); } })
  };
  assert.equal(await app.context.TactileBridge.connectSerial(), false);
  assert.equal(app.state.serial.connected, false);
  assert.equal(app.state.serial.port, null);
  assert.equal(app.state.serial.lastError, 'serial connection failed');
  assert.equal(app.warnings.length, 1);
});

test('connecting twice cannot open competing serial sessions', async () => {
  const app = createApp();
  let finishSelection;
  let selections = 0;
  let opens = 0;
  const port = {
    async open() { opens++; },
    readable: new ReadableStream({}),
    async close() {}
  };
  app.context.navigator.serial = {
    requestPort: () => {
      selections++;
      return new Promise(resolve => { finishSelection = resolve; });
    }
  };
  const first = app.context.TactileBridge.connectSerial();
  await tick();
  assert.equal(app.state.serial.connecting, true);
  assert.equal(await app.context.TactileBridge.connectSerial(), false);
  finishSelection(port);
  assert.equal(await first, true);
  assert.equal(selections, 1);
  assert.equal(opens, 1);
  assert.equal(app.state.serial.connecting, false);
  await app.context.TactileBridge.disconnectSerial();
});

function sensorLine(time, dx = 0, dy = 0, failedChannel = -1) {
  return [time, ...Array.from({ length: 4 }, (_, ch) => ch === failedChannel
    ? [0, 0, 0, 0, 255] : [ch === 0 ? dx : 0, ch === 0 ? dy : 0, 142, 45, 180]).flat()].join(',');
}

test('live sensing preserves raw counts while gating noise and counting confirmed events', () => {
  const app = createApp();
  const bridge = app.context.TactileBridge;
  app.state.serial.connected = true;
  app.startSensorReceiveSession();
  bridge.configureSensorFilter({ deadband: [130,2,2,2], confirmFrames: 3 });
  app.ingestSerialLine(sensorLine(0, 80, -30));
  let diagnostic = bridge.getSensorDiagnostics();
  assert.equal(diagnostic.lastRawFrame.channels[0].dx, 80);
  assert.equal(diagnostic.lastResult.filteredPeak, 0);
  assert.equal(app.pads.left_finger.taxels[0].rawCountsDx, 80);
  assert.equal(app.pads.left_finger.taxels[0].countsDx, 0);
  app.ingestSerialLine(sensorLine(10, 200, 0));
  app.ingestSerialLine(sensorLine(20));
  assert.equal(bridge.getSensorDiagnostics().lastResult.eventCount, 0);
  for (const time of [30,40,50]) app.ingestSerialLine(sensorLine(time, 200, 0));
  diagnostic = bridge.getSensorDiagnostics();
  assert.equal(diagnostic.lastResult.eventCount, 1);
  assert.equal(app.state.slipState, 'SLIP CANDIDATE');
  assert.equal(app.state.gripForcePct, 25);
  app.ingestSerialLine(sensorLine(60));
  app.ingestSerialLine(sensorLine(70));
  assert.equal(app.state.slipState, 'SENSOR ONLY');
  const previousFrames = app.state.serial.validFrameCount;
  assert.equal(app.ingestSerialLine(sensorLine(80, 2048, 0)), false);
  assert.equal(app.state.serial.validFrameCount, previousFrames);
  app.ingestSerialLine(sensorLine(90, 200, 0, 1));
  assert.equal(app.state.slipState, 'READ ERROR');
  assert.equal(bridge.getSensorDiagnostics().lastResult.eventCount, 1);
  app.setTime(3000);
  app.stepPhysics();
  assert.equal(app.state.slipState, 'STALE');
  assert.equal(bridge.getSensorDiagnostics().lastResult.confirmCount, 0);
});

test('stationary calibration learns a profile without declaring motion and rejects read failures', () => {
  const app = createApp();
  const bridge = app.context.TactileBridge;
  app.state.serial.connected = true;
  app.startSensorReceiveSession();
  app.ingestSerialLine(sensorLine(0));
  assert.equal(bridge.startSensorNoiseCalibration(), true);
  for (let i = 1; i <= 301; i++) {
    app.setTime(1000 + i * 10);
    app.ingestSerialLine(sensorLine(i * 10, (i % 3) - 1, 0));
  }
  let diagnostic = bridge.getSensorDiagnostics();
  assert.equal(diagnostic.calibrated, true);
  assert.equal(diagnostic.calibration.status, 'COMPLETE');
  assert.equal(diagnostic.lastResult.eventCount, 0);
  const previous = plain(diagnostic.config);
  assert.equal(bridge.startSensorNoiseCalibration(), true);
  for (let i = 302; i <= 603; i++) {
    app.setTime(1000 + i * 10);
    app.ingestSerialLine(sensorLine(i * 10, 0, 0, 0));
  }
  diagnostic = bridge.getSensorDiagnostics();
  assert.equal(diagnostic.calibration.status, 'FAILED');
  assert.deepEqual(plain(diagnostic.config), previous);
  assert.equal(diagnostic.lastResult.eventCount, 0);
});

test('malformed serial data breaks confirmation and short profiles cannot replace complete calibration', () => {
  const app = createApp();
  const bridge = app.context.TactileBridge;
  app.state.serial.connected = true;
  app.startSensorReceiveSession();
  app.ingestSerialLine(sensorLine(0, 30, 0));
  assert.equal(app.ingestSerialLine('10,broken'), false);
  assert.equal(app.state.slipState, 'READ ERROR');
  app.ingestSerialLine(sensorLine(20, 30, 0));
  app.ingestSerialLine(sensorLine(30, 30, 0));
  assert.equal(bridge.getSensorDiagnostics().lastResult.eventCount, 0);
  assert.equal(bridge.getSensorDiagnostics().lastResult.confirmCount, 2);
  const previous = plain(bridge.getSensorDiagnostics().config);
  assert.throws(() => bridge.configureSensorFilter({ bias: [] }), /four channels/);
  assert.throws(() => bridge.configureSensorFilter({ deadband: [2] }), /four channels/);
  assert.deepEqual(plain(bridge.getSensorDiagnostics().config), previous);
});

function createCanvas() {
  let operations = 0;
  const context = new Proxy(
    {},
    {
      get:
        (_target, key) =>
        (...args) => {
          operations++;
          for (const arg of args) {
            if (typeof arg === 'number') assert.ok(Number.isFinite(arg), `${String(key)} has a non-finite coordinate`);
          }
          if (key === 'createRadialGradient') return { addColorStop() {} };
        },
      set: () => true
    }
  );
  return {
    width: 640,
    height: 480,
    clientWidth: 640,
    clientHeight: 480,
    getContext: () => context,
    operations: () => operations
  };
}

test('heatmap, 3D and trend rendering handle every supported grid and camera boundary', () => {
  const app = createApp();
  const { state, pads, dom, rebuildPads, renderHeatmap, renderCenter3DCutaway, renderTrendChart } = app.context.testApp;
  dom.canvasCenter3D = createCanvas();
  dom.canvasTrend = createCanvas();
  const canvas = createCanvas();
  for (const resolution of [1, 2, 4, 6, 8]) {
    rebuildPads(resolution);
    pads.left_finger.taxels[0].dx = 1;
    pads.left_finger.taxels[0].countsDx = 18;
    pads.right_finger.taxels[0].readFail = true;
    for (const nodes of [true, false]) {
      state.showNodes = nodes;
      renderHeatmap(canvas, pads.left_finger);
      renderHeatmap(canvas, pads.right_finger);
    }
    for (const pitch of [0, 1, 35, 45, 46, 82, 89, 90]) {
      state.camPitch = pitch;
      renderCenter3DCutaway();
    }
    renderTrendChart();
  }
  assert.ok(canvas.operations() > 100);
  assert.ok(dom.canvasCenter3D.operations() > 100);
  assert.ok(dom.canvasTrend.operations() > 100);
});
