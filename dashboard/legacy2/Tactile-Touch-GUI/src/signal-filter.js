(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TactileSignalFilter = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  const UINT32_RANGE = 0x100000000;
  const DEFAULTS = {
    enabled: true,
    bias: [],
    deadband: [],
    enterThreshold: 12,
    exitThreshold: 7,
    confirmFrames: 2,
    releaseFrames: 2,
    maxGapMs: 250
  };

  function isIntegerInRange(value, minimum, maximum) {
    return Number.isInteger(value) && value >= minimum && value <= maximum;
  }

  function validateConfig(config) {
    if (typeof config.enabled !== 'boolean') throw new TypeError('enabled must be boolean');
    if (!Array.isArray(config.bias) || !config.bias.every(value => value && Number.isFinite(value.dx) && Number.isFinite(value.dy))) {
      throw new TypeError('bias must contain finite dx/dy pairs');
    }
    if (!Array.isArray(config.deadband) || !config.deadband.every(value => Number.isFinite(value) && value >= 0)) {
      throw new TypeError('deadband must contain finite nonnegative magnitudes');
    }
    if (!Number.isFinite(config.enterThreshold) || config.enterThreshold <= 0 ||
        !Number.isFinite(config.exitThreshold) || config.exitThreshold < 0 || config.exitThreshold > config.enterThreshold) {
      throw new RangeError('thresholds require 0 <= exitThreshold <= enterThreshold and enterThreshold > 0');
    }
    if (!Number.isInteger(config.confirmFrames) || config.confirmFrames < 1 ||
        !Number.isInteger(config.releaseFrames) || config.releaseFrames < 1) {
      throw new RangeError('confirmation and release counts must be positive integers');
    }
    if (!Number.isFinite(config.maxGapMs) || config.maxGapMs <= 0 || config.maxGapMs >= UINT32_RANGE / 2) {
      throw new RangeError('maxGapMs must be positive and below half the uint32 timestamp range');
    }
    return {
      ...config,
      bias: config.bias.map(value => ({ dx: value.dx, dy: value.dy })),
      deadband: [...config.deadband]
    };
  }

  function filterChannel(channel, index, config) {
    const source = channel && typeof channel === 'object' ? channel : {};
    const { dx: rawDx, dy: rawDy, frameAvg, shutter, iqa } = source;
    const sentinel = rawDx === 0 && rawDy === 0 && frameAvg === 0 && shutter === 0 && iqa === 255;
    const valid = !sentinel && isIntegerInRange(rawDx, -2048, 2047) && isIntegerInRange(rawDy, -2048, 2047) &&
      isIntegerInRange(frameAvg, 0, 255) && isIntegerInRange(shutter, 0, 255) && isIntegerInRange(iqa, 0, 255);
    let dx = 0;
    let dy = 0;
    if (valid) {
      const bias = config.enabled ? config.bias[index] : null;
      dx = rawDx - (bias?.dx ?? 0);
      dy = rawDy - (bias?.dy ?? 0);
      if (config.enabled && Math.hypot(dx, dy) <= (config.deadband[index] ?? 0)) {
        dx = 0;
        dy = 0;
      }
    }
    return { rawDx, rawDy, dx, dy, frameAvg, shutter, iqa, valid, readFail: !valid, magnitude: Math.hypot(dx, dy) };
  }

  /**
   * Experimental PC motion detector. It does not certify physical slipping.
   * Values retain counts per scan; no sample-rate normalization is applied.
   * configure() merges settings and clears timing/streaks, retaining eventCount.
   * reset() also clears eventCount, retaining the copied noise profile.
   */
  function createDetector(initialConfig = {}) {
    let config = validateConfig({ ...DEFAULTS, ...initialConfig });
    let lastTimeMs = null;
    let slipping = false;
    let confirmCount = 0;
    let releaseCount = 0;
    let eventCount = 0;

    function clearEvidence() {
      slipping = false;
      confirmCount = 0;
      releaseCount = 0;
    }

    function configure(changes = {}) {
      // Validate and copy before modifying the current detector.
      const next = validateConfig({ ...config, ...changes });
      config = next;
      lastTimeMs = null;
      clearEvidence();
    }

    function reset() {
      lastTimeMs = null;
      clearEvidence();
      eventCount = 0;
    }

    function processFrame(frame) {
      const inputs = Array.isArray(frame?.channels) ? frame.channels : [];
      const channels = Array.from(inputs, (channel, index) => filterChannel(channel, index, config));
      let rawPeak = 0;
      let filteredPeak = 0;
      for (const channel of channels) {
        if (!channel.valid) continue;
        rawPeak = Math.max(rawPeak, Math.hypot(channel.rawDx, channel.rawDy));
        filteredPeak = Math.max(filteredPeak, channel.magnitude);
      }
      const result = state => ({ channels, rawPeak, filteredPeak, state, confirmCount, releaseCount, eventCount });
      const timeMs = frame?.timeMs;
      if (!isIntegerInRange(timeMs, 0, UINT32_RANGE - 1)) {
        lastTimeMs = null;
        clearEvidence();
        return result('READ ERROR');
      }

      let acceptsEvidence = true;
      if (lastTimeMs !== null) {
        const delta = (timeMs - lastTimeMs + UINT32_RANGE) % UINT32_RANGE;
        if (delta === 0 || delta >= UINT32_RANGE / 2) {
          // Duplicates and backwards clocks cannot provide confirmation.
          clearEvidence();
          acceptsEvidence = false;
        } else if (delta > config.maxGapMs) {
          // A fresh sample after a gap starts a new streak at one.
          clearEvidence();
        }
      }
      lastTimeMs = timeMs;
      if (channels.length === 0 || !channels.every(channel => channel.valid)) {
        clearEvidence();
        return result('READ ERROR');
      }
      if (!acceptsEvidence) return result(filteredPeak >= config.enterThreshold ? 'CANDIDATE' : 'STABLE');

      if (filteredPeak >= config.enterThreshold) {
        confirmCount++;
        releaseCount = 0;
        if (!slipping && confirmCount >= config.confirmFrames) {
          slipping = true;
          eventCount++;
        }
        return result(slipping ? 'SLIP' : 'CANDIDATE');
      }

      confirmCount = 0;
      if (slipping) {
        if (filteredPeak <= config.exitThreshold) {
          releaseCount++;
          if (releaseCount >= config.releaseFrames) slipping = false;
        } else {
          releaseCount = 0;
        }
        return result(slipping ? 'SLIP' : 'STABLE');
      }
      releaseCount = 0;
      return result('STABLE');
    }

    return { processFrame, configure, reset };
  }

  return Object.freeze({ createDetector });
});
