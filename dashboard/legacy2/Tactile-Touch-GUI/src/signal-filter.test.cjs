const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { createDetector } = require('./signal-filter.js');

const channel = (dx = 0, dy = 0, extra = {}) => ({ dx, dy, frameAvg: 142, shutter: 37, iqa: 91, ...extra });
const frame = (timeMs, values = [channel()]) => ({ timeMs, channels: values });

test('radial noise gate preserves raw fields, boundary values and source objects', () => {
  const profile = { bias: [{ dx: 2, dy: -1 }], deadband: [5] };
  const detector = createDetector(profile);
  const input = frame(0, [channel(5, 3)]); // Residual (3,4) lies exactly on the radial boundary.
  const before = JSON.stringify(input);
  let out = detector.processFrame(input);
  assert.equal(JSON.stringify(input), before);
  assert.equal(out.rawPeak, Math.hypot(5, 3));
  assert.equal(out.filteredPeak, 0);
  assert.deepEqual([out.channels[0].rawDx, out.channels[0].rawDy, out.channels[0].dx, out.channels[0].dy], [5, 3, 0, 0]);
  assert.equal(out.channels[0].frameAvg, 142);
  assert.equal(out.channels[0].readFail, false);
  out = detector.processFrame(frame(10, [channel(6, 3)]));
  assert.deepEqual([out.channels[0].dx, out.channels[0].dy], [4, 4]);
  assert.equal(out.channels[0].magnitude, Math.hypot(4, 4));
  profile.bias[0].dx = 500;
  profile.deadband[0] = 1000;
  out = detector.processFrame(frame(20, [channel(6, 3)]));
  assert.deepEqual([out.channels[0].dx, out.channels[0].dy], [4, 4], 'configuration owns a profile copy');
});

test('noise and a single impulse cannot create a slip event', () => {
  const detector = createDetector({ deadband: [5] });
  for (const [index, values] of [[3, 4], [-3, -4], [0, 0], [4, 0]].entries()) {
    const out = detector.processFrame(frame(index * 10, [channel(...values)]));
    assert.equal(out.filteredPeak, 0);
    assert.equal(out.state, 'STABLE');
  }
  let out = detector.processFrame(frame(40, [channel(30)]));
  assert.equal(out.state, 'CANDIDATE');
  assert.equal(out.confirmCount, 1);
  assert.equal(out.eventCount, 0);
  out = detector.processFrame(frame(50));
  assert.equal(out.state, 'STABLE');
  assert.equal(out.confirmCount, 0);
  assert.equal(out.eventCount, 0);
});

test('local motion confirms once, survives the middle band, and releases with hysteresis', () => {
  const detector = createDetector();
  const local = magnitude => [channel(), channel(), channel(magnitude), channel()];
  let out = detector.processFrame(frame(0, local(12)));
  assert.equal(out.state, 'CANDIDATE');
  out = detector.processFrame(frame(10, local(13)));
  assert.equal(out.state, 'SLIP');
  assert.equal(out.confirmCount, 2);
  assert.equal(out.eventCount, 1);
  out = detector.processFrame(frame(20, local(14)));
  assert.equal(out.confirmCount, 3);
  assert.equal(out.eventCount, 1, 'consecutive scans are not separate events');
  out = detector.processFrame(frame(30, local(9)));
  assert.equal(out.state, 'SLIP');
  assert.equal(out.confirmCount, 0);
  assert.equal(out.releaseCount, 0);
  out = detector.processFrame(frame(40, local(7)));
  assert.equal(out.state, 'SLIP');
  assert.equal(out.releaseCount, 1);
  out = detector.processFrame(frame(50, local(9)));
  assert.equal(out.releaseCount, 0, 'middle band interrupts release evidence');
  detector.processFrame(frame(60, local(7)));
  out = detector.processFrame(frame(70, local(6)));
  assert.equal(out.state, 'STABLE');
  assert.equal(out.releaseCount, 2);
  assert.equal(out.eventCount, 1);
  detector.processFrame(frame(80, local(12)));
  out = detector.processFrame(frame(90, local(12)));
  assert.equal(out.state, 'SLIP');
  assert.equal(out.eventCount, 2);
});

test('a failed channel blocks confirmation without hiding healthy channel motion', () => {
  const detector = createDetector();
  detector.processFrame(frame(0, [channel(30), channel()]));
  let out = detector.processFrame(frame(10, [channel(30), channel(0, 0, { frameAvg: 0, shutter: 0, iqa: 255 })]));
  assert.equal(out.state, 'READ ERROR');
  assert.equal(out.channels[1].readFail, true);
  assert.equal(out.channels[1].valid, false);
  assert.equal(out.filteredPeak, 30);
  assert.equal(out.confirmCount, 0);
  assert.equal(out.eventCount, 0);
  out = detector.processFrame(frame(20, [channel(30), channel()]));
  assert.equal(out.state, 'CANDIDATE');
  assert.equal(out.confirmCount, 1);
  assert.equal(out.eventCount, 0);
});

test('IQA endpoints and legitimate all-zero metadata are not quality assumptions', () => {
  const detector = createDetector();
  for (const [index, value] of [0, 255].entries()) {
    const out = detector.processFrame(frame(index * 10, [channel(1, 0, { frameAvg: 0, shutter: 0, iqa: value })]));
    assert.equal(out.state, 'STABLE');
    assert.equal(out.channels[0].valid, true);
  }
  assert.equal(detector.processFrame(frame(20, [channel(0, 0, { frameAvg: 0, shutter: 0, iqa: 0 })])).channels[0].valid, true);
});

test('invalid sensor fields never clamp or wrap into valid evidence', () => {
  const invalid = [
    { dx: -2049 }, { dx: 2048 }, { dy: 0.5 }, { dx: NaN }, { dy: Infinity },
    { frameAvg: -1 }, { shutter: 256 }, { iqa: 511 }, { iqa: 1.5 }, { dx: '12' }
  ];
  for (const patch of invalid) {
    const detector = createDetector();
    detector.processFrame(frame(0, [channel(30)]));
    const input = frame(10, [channel(30, 0, patch)]);
    const out = detector.processFrame(input);
    assert.equal(out.state, 'READ ERROR', JSON.stringify(patch));
    assert.equal(out.confirmCount, 0);
    assert.equal(out.eventCount, 0);
    assert.equal(out.channels[0].valid, false);
    assert.equal(out.channels[0].rawDx, input.channels[0].dx);
  }
  const detector = createDetector();
  assert.equal(detector.processFrame(frame(0, [channel(-2048, 2047)])).channels[0].valid, true);
  for (const input of [null, {}, frame(1, []), frame(2, [null]), frame(3, Array(1)), frame(-1), frame(1.5), frame(0x100000000)]) {
    assert.equal(detector.processFrame(input).state, 'READ ERROR');
  }
});

test('gaps start new evidence, duplicate and backwards clocks never confirm', () => {
  const detector = createDetector({ maxGapMs: 250 });
  const high = time => detector.processFrame(frame(time, [channel(20)]));
  high(100);
  let out = high(351);
  assert.equal(out.state, 'CANDIDATE');
  assert.equal(out.confirmCount, 1);
  out = high(351);
  assert.equal(out.state, 'CANDIDATE');
  assert.equal(out.confirmCount, 0);
  out = high(361);
  assert.equal(out.confirmCount, 1);
  out = high(0);
  assert.equal(out.state, 'CANDIDATE');
  assert.equal(out.confirmCount, 0);
  assert.equal(out.eventCount, 0);
  assert.equal(high(10).confirmCount, 1);
  assert.equal(high(20).state, 'SLIP');
});

test('uint32 timestamp wrap is continuous but errors reset active evidence', () => {
  const detector = createDetector();
  detector.processFrame(frame(0xfffffff8, [channel(20)]));
  let out = detector.processFrame(frame(2, [channel(20)]));
  assert.equal(out.state, 'SLIP');
  assert.equal(out.eventCount, 1);
  out = detector.processFrame(frame(12, [channel(0, 0, { frameAvg: 0, shutter: 0, iqa: 255 })]));
  assert.equal(out.state, 'READ ERROR');
  assert.equal(out.confirmCount, 0);
  assert.equal(out.releaseCount, 0);
  assert.equal(out.eventCount, 1, 'read errors cannot add events');
  assert.equal(detector.processFrame(frame(22, [channel(20)])).state, 'CANDIDATE');
});

test('configure and reset retain copied calibration profiles and clear stale evidence', () => {
  const detector = createDetector({ bias: [{ dx: 2, dy: 0 }], deadband: [5] });
  detector.processFrame(frame(0, [channel(20)]));
  assert.equal(detector.processFrame(frame(10, [channel(20)])).eventCount, 1);
  detector.configure({ enabled: false });
  let out = detector.processFrame(frame(20, [channel(6)]));
  assert.equal(out.filteredPeak, 6);
  assert.equal(out.confirmCount, 0);
  assert.equal(out.eventCount, 1);
  detector.configure({ enabled: true });
  assert.equal(detector.processFrame(frame(30, [channel(6)])).filteredPeak, 0);
  assert.equal(detector.processFrame(frame(40, [channel(20)])).confirmCount, 1);
  detector.configure({ confirmFrames: 3 });
  out = detector.processFrame(frame(50, [channel(20)]));
  assert.equal(out.confirmCount, 1, 'settings changes cannot reuse earlier confirmation evidence');
  assert.equal(out.state, 'CANDIDATE');
  detector.reset();
  out = detector.processFrame(frame(0, [channel(6)]));
  assert.equal(out.filteredPeak, 0);
  assert.equal(out.eventCount, 0);
  assert.throws(() => detector.configure({ enterThreshold: 5 }), RangeError);
  assert.equal(detector.processFrame(frame(10, [channel(6)])).filteredPeak, 0, 'failed configuration is atomic');
  for (const settings of [{ deadband: [-1] }, { bias: [{ dx: 0, dy: NaN }] }, { confirmFrames: 0 }, { releaseFrames: 1.5 }, { maxGapMs: 0 }]) {
    assert.throws(() => createDetector(settings));
  }
});

test('the same module loads as a browser global without Node dependencies', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'signal-filter.js'), 'utf8'), context);
  assert.equal(typeof context.TactileSignalFilter.createDetector, 'function');
  const detector = context.TactileSignalFilter.createDetector();
  assert.equal(detector.processFrame(frame(0)).state, 'STABLE');
});
