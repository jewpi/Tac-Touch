/**
 * Tactile-Touch-GUI — Optical Shear Sensor PCB & Fast Grip Feedback Console
 *
 * Architecture & Hardware Extension Skeleton ([㈜택로봇] Spec):
 *  1. globalThis.TactileBridge:
 *     - Receive-only WebSerial sensor stream (connectSerial / disconnectSerial)
 *     - Unified packet router (ingestPacket) supporting 6-col CSV, 21-col CSV, and Multimodal JSON/CSV
 *     - Multimodal extension hook: globalThis.TactileBridge.pushMultimodal({ pressure, vibration, temp })
 *  2. Real-time Slip Detection & Fast Auto-Grip Feedback Loop (<10ms):
 *     - Compares peak shear counts against configurable slipThreshold
 *     - Offline simulation steps up gripForcePct (0..100%); serial sessions disable actuator commands
 *     - Dual-waveform 100Hz trace (Shear counts + Grip Force %)
 *  3. Data Logger & Timeline Playback:
 *     - Records full taxel array + slip flag + grip force + multimodal bus into state.logBuffer
 *     - Exports/Imports standard CSV files and supports frame-by-frame timeline scrubbing & playback
 *  4. Safety Cut-Off (E-STOP) & WebAudio Hardware Alert Beep
 */

(() => {
  'use strict';

  const COUNTS_SCALE = 18; // Maps internal normalized velocity to integer counts (-2048..2047)

  // Precomputed Gaussian weights for 5 radial gradient stops [0, 0.25, 0.50, 0.75, 1]
  const GRAD_STOPS = [0, 0.25, 0.5, 0.75, 1];
  const GRAD_WEIGHTS = GRAD_STOPS.map((f) => Math.exp(-(f * f) * 2.25));
  const FAIL_GRAD_COLORS = GRAD_WEIGHTS.map((w) => {
    const r = Math.round(20 + 200 * w);
    const g = Math.round(24 + 10 * w);
    const b = Math.round(32 + 20 * w);
    return `rgb(${r}, ${g}, ${b})`;
  });

  const state = {
    hwMode: 'gripper', // 'gripper' | 'hand'
    gridRes: 2, // 1 | 2 | 4 | 6 | 8
    colormap: 'swiss_thermal', // 'swiss_thermal' | 'ink_density' | 'viridis'

    showArrows: true,
    showNodes: true,
    coupledJaws: true,
    holdForce: false,
    simReadFail: false,
    soundAlert: false,

    // Slip & Fast Grip Feedback Controller State
    autoGrip: true,
    eStop: false,
    slipThreshold: 12, // Slip trigger threshold in counts
    slipState: 'STABLE', // 'STABLE' | 'SLIP' | 'Z-ERR' | 'E-STOP'
    baseGripForcePct: 25, // Baseline grip force target when stable (0..100 %)
    gripForcePct: 25, // Current actuator grip force command (0..100 %)
    lastAutoBoostAt: 0,
    lastSlipDetectedAt: 0,
    lastAutoRelaxAt: 0,

    // Multimodal Sensor Bus Channels (Extensible)
    multimodal: {
      pressure: null, // kPa
      vibration: null, // Hz
      temp: null // °C
    },

    // Serial Hardware Link State
    serial: {
      connected: false,
      connecting: false,
      baudRate: 921600,
      port: null,
      reader: null,
      writer: null,
      pipeTask: null,
      disconnectTask: null,
      lastError: '',
      rxHz: 0,
      validFrameCount: 0,
      channelCount: 0,
      lastFrameAt: null,
      lastTxCmd: 'IDLE'
    },

    sensing: {
      config: {
        enabled: true,
        bias: Array.from({ length: 4 }, () => ({ dx: 0, dy: 0 })),
        deadband: [2, 2, 2, 2],
        enterThreshold: 12,
        exitThreshold: 7,
        confirmFrames: 3,
        releaseFrames: 2,
        maxGapMs: 250
      },
      calibrated: false,
      profileLabel: '미보정 · 예시 2 cnt',
      lastRawFrame: null,
      lastResult: null,
      lastSourceTimeMs: null,
      samplePeriodMs: null,
      sampleRateHz: null,
      receiveStatus: 'OFFLINE',
      calibration: null
    },

    // Data Logger & Playback State
    logger: {
      recording: false,
      playing: false,
      playIndex: 0,
      buffer: [] // Array of recorded frame snapshots
    },

    lastTimeMs: 12340,
    camPitch: 35,
    objectPosX: 0,
    objectPosY: 0,
    dirtyFrames: 6,

    pointer: {
      active: false,
      padId: '',
      curX: 0.5,
      curY: 0.5,
      lastX: 0.5,
      lastY: 0.5,
      deltaX: 0,
      deltaY: 0
    },

    history: {
      shearMag: new Float32Array(120),
      gripPct: new Float32Array(120).fill(25),
      head: 0,
      nonZeroCount: 0
    }
  };

  const GRIPPER_PADS = ['left_finger', 'right_finger'];
  const HAND_PADS = ['thumb_tip', 'index_tip', 'middle_tip', 'ring_tip', 'pinky_tip', 'palm_center'];
  const PAD_IDS = [...GRIPPER_PADS, ...HAND_PADS];

  const pads = {};
  const dom = {};
  let sensorDetector = null;

  function markDirty(frames = 4) {
    if (state.dirtyFrames < frames) state.dirtyFrames = frames;
  }

  // ==================== WEB AUDIO HARDWARE BEEP ALERT ====================
  let audioCtx = null;
  let lastBeepTime = 0;

  function reportOperationError(operation, error) {
    console.warn(`Tactile GUI: ${operation}`, error);
  }

  function triggerAlertBeep(freq = 880, durationMs = 55) {
    if (!state.soundAlert) return;
    const now = performance.now();
    if (now - lastBeepTime < 240) return;
    lastBeepTime = now;
    try {
      if (!audioCtx) {
        const AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!AudioContextClass) return;
        audioCtx = new AudioContextClass();
      }
      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch((error) => reportOperationError('audio resume failed', error));
      }
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, audioCtx.currentTime);
      gain.gain.setValueAtTime(0.08, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + durationMs / 1000);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + durationMs / 1000);
    } catch (error) {
      reportOperationError('audio alert failed', error);
    }
  }

  // ==================== PAD & TAXEL MODEL ====================
  function createPad(id, rows, cols) {
    const taxels = [];
    let chIdx = 0;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        taxels.push({
          ch: chIdx++,
          row: r,
          col: c,
          u: (c + 0.5) / cols,
          v: (r + 0.5) / rows,
          dx: 0,
          dy: 0,
          countsDx: 0,
          countsDy: 0,
          rawCountsDx: 0,
          rawCountsDy: 0,
          frameAvg: 142,
          shutter: 37,
          iqa: 91,
          readFail: false,
          failStreak: 0,
          manualLockUntil: 0
        });
      }
    }
    return {
      id,
      rows,
      cols,
      taxels,
      peakMag: 0,
      peakCounts: 0,
      meanDx: 0,
      meanDy: 0,
      meanCountsDx: 0,
      meanCountsDy: 0,
      anyReadFail: false
    };
  }

  function rebuildPads(res) {
    state.gridRes = res;
    PAD_IDS.forEach((id) => {
      const cols = id === 'palm_center' ? res * 2 : res;
      pads[id] = createPad(id, res, cols);
    });
    const chLabel = `${res}×${res}`;
    if (dom.headerArrayBadge) dom.headerArrayBadge.textContent = chLabel;
    setTextIfChanged(dom.leftPadTitle, state.serial.connected ? `SENSOR (${chLabel}) · LEFT` : `LEFT (${chLabel})`);
    setTextIfChanged(dom.rightPadTitle, state.serial.connected ? 'RIGHT · NOT CONNECTED' : `RIGHT (${chLabel})`);
    if (dom.palmPadTitle) dom.palmPadTitle.textContent = `PALM (${res * 2}×${res})`;
    markDirty(6);
  }

  // ==================== EXTENSIBLE HARDWARE & MULTIMODAL BRIDGE (globalThis.TactileBridge) ====================
  globalThis.setHardwareTaxel = (padId, taxelIndex, dxCounts, dyCounts, frameAvg = 142, shutter = 37, iqa = 91) => {
    const pad = pads[padId];
    if (pad?.taxels[taxelIndex]) {
      const t = pad.taxels[taxelIndex];
      const isFail = dxCounts === 0 && dyCounts === 0 && frameAvg === 0 && shutter === 0 && iqa === 255;
      t.rawCountsDx = dxCounts;
      t.rawCountsDy = dyCounts;
      t.countsDx = Math.max(-2048, Math.min(2047, Math.round(dxCounts)));
      t.countsDy = Math.max(-2048, Math.min(2047, Math.round(dyCounts)));
      t.dx = t.countsDx / COUNTS_SCALE;
      t.dy = t.countsDy / COUNTS_SCALE;
      t.frameAvg = frameAvg & 0xff;
      t.shutter = shutter & 0xff;
      t.iqa = iqa & 0xff;
      t.readFail = isFail;
      t.failStreak = isFail ? t.failStreak + 1 : 0;
      t.manualLockUntil = performance.now() + 2500;
      markDirty(10);
    }
  };

  function ingestJSONPacket(text, targetPadId) {
    try {
      const pkt = JSON.parse(text);
      if (Number.isFinite(pkt.dx) && Number.isFinite(pkt.dy)) {
        globalThis.setHardwareTaxel(
          targetPadId,
          pkt.ch ?? 0,
          pkt.dx,
          pkt.dy,
          pkt.frame_avg ?? 142,
          pkt.shutter ?? 37,
          pkt.iqa ?? 91
        );
      }
      globalThis.TactileBridge.pushMultimodal(pkt);
      return true;
    } catch (error) {
      reportOperationError('invalid JSON sensor packet', error);
      return false;
    }
  }

  function applySensorChannel(parts, base, channel, targetPadId) {
    const [dx, dy, frameAvg, shutter, iqa] = parts.slice(base, base + 5);
    globalThis.setHardwareTaxel(targetPadId, channel, dx, dy, frameAvg, shutter, iqa);
    if (!state.serial.connected && state.coupledJaws && targetPadId === 'left_finger') {
      globalThis.setHardwareTaxel('right_finger', channel, -dx, dy, frameAvg, shutter, iqa);
    }
  }

  function ingestCSVPacket(text, targetPadId) {
    const fields = text.split(',').map((field) => field.trim());
    const parts = fields.map(Number);
    if (fields.includes('') || !parts.every(Number.isFinite)) return false;
    if (parts.length === 6) {
      if (state.gridRes !== 1) rebuildPads(1);
      state.lastTimeMs = parts[0];
      applySensorChannel(parts, 1, 0, targetPadId);
      return true;
    }
    if (parts.length >= 21 && (parts.length - 1) % 5 === 0) {
      const chCount = (parts.length - 1) / 5;
      const targetRes = Math.max(2, Math.round(Math.sqrt(chCount)));
      if (state.gridRes !== targetRes) rebuildPads(targetRes);
      state.lastTimeMs = parts[0];
      for (let ch = 0; ch < chCount; ch++) {
        applySensorChannel(parts, 1 + ch * 5, ch, targetPadId);
      }
      return true;
    }
    return false;
  }

  globalThis.ingestArduinoCSV = (csvLine, targetPadId = 'left_finger') => {
    if (state.serial.connected) return false; // Manual sample input is offline only.
    if (typeof csvLine !== 'string' || !csvLine.trim()) return false;
    const trimmed = csvLine.trim();
    return trimmed.startsWith('{') ? ingestJSONPacket(trimmed, targetPadId) : ingestCSVPacket(trimmed, targetPadId);
  };

  function getSerialReceiveStatus(now = performance.now()) {
    if (!state.serial.connected) return 'OFFLINE';
    if (state.serial.validFrameCount === 0) return 'WAITING';
    return now - state.serial.lastFrameAt >= 1000 ? 'STALE' : 'LIVE';
  }

  function getSensorDetector() {
    sensorDetector ??= globalThis.TactileSignalFilter.createDetector(state.sensing.config);
    return sensorDetector;
  }

  function parseLiveSensorFrame(line) {
    if (typeof line !== 'string') return null;
    const fields = line.trim().split(',').map((field) => field.trim());
    if ((fields.length !== 6 && fields.length !== 21) || fields.includes('')) return null;
    const values = fields.map(Number);
    if (!values.every(Number.isInteger) || values[0] < 0 || values[0] > 0xffffffff) return null;
    const channels = [];
    for (let base = 1; base < values.length; base += 5) {
      const [dx, dy, frameAvg, shutter, iqa] = values.slice(base, base + 5);
      if (dx < -2048 || dx > 2047 || dy < -2048 || dy > 2047 ||
          [frameAvg, shutter, iqa].some((value) => value < 0 || value > 255)) return null;
      channels.push({ dx, dy, frameAvg, shutter, iqa });
    }
    return { timeMs: values[0], channels };
  }

  function isSensorReadFailure(channel) {
    return channel.dx === 0 && channel.dy === 0 && channel.frameAvg === 0 && channel.shutter === 0 && channel.iqa === 255;
  }

  function configureSensorFilter(profile = {}) {
    for (const key of ['bias', 'deadband']) {
      if (Object.hasOwn(profile, key) && (!Array.isArray(profile[key]) || profile[key].length !== 4)) {
        throw new TypeError(`${key} must contain all four channels.`);
      }
    }
    const supported = ['enabled', 'bias', 'deadband', 'enterThreshold', 'exitThreshold', 'confirmFrames', 'releaseFrames', 'maxGapMs'];
    const next = { ...state.sensing.config };
    for (const key of supported) {
      if (Object.hasOwn(profile, key)) next[key] = profile[key];
    }
    if (profile.calibrated === true && (!Array.isArray(profile.bias) || profile.bias.length !== 4 ||
        !Array.isArray(profile.deadband) || profile.deadband.length !== 4)) {
      throw new TypeError('A calibrated profile needs complete bias and deadband arrays.');
    }
    getSensorDetector().configure(next);
    state.sensing.config = JSON.parse(JSON.stringify(next));
    state.slipThreshold = next.enterThreshold;
    if (profile.calibrated !== undefined) state.sensing.calibrated = profile.calibrated === true;
    else if (profile.bias || profile.deadband) state.sensing.calibrated = false;
    if (profile.label) state.sensing.profileLabel = String(profile.label);
    else if (profile.bias || profile.deadband) state.sensing.profileLabel = '수동 프로필 · 정지 보정 미확인';
    clearSensorEvidence();
    const thresholdSlider = document.getElementById?.('sliderSlipThresh');
    if (thresholdSlider) thresholdSlider.value = String(next.enterThreshold);
    setTextIfChanged(document.getElementById?.('valSlipThresh'), `${next.enterThreshold} cnt`);
    updateSensorDiagnosticsUI();
    markDirty(4);
    return getSensorDiagnostics();
  }

  function getSensorDiagnostics() {
    const sensing = state.sensing;
    const calibration = sensing.calibration;
    return JSON.parse(JSON.stringify({
      connected: state.serial.connected,
      receiveStatus: getSerialReceiveStatus(),
      validFrameCount: state.serial.validFrameCount,
      channelCount: state.serial.channelCount,
      config: sensing.config,
      calibrated: sensing.calibrated,
      profileLabel: sensing.profileLabel,
      lastRawFrame: sensing.lastRawFrame,
      lastResult: sensing.lastResult,
      sampleRateHz: sensing.sampleRateHz,
      samplePeriodMs: sensing.samplePeriodMs,
      calibration: calibration ? {
        active: calibration.active,
        status: calibration.status,
        message: calibration.message,
        sampleCounts: calibration.samples.map((samples) => samples.length),
        totalFrames: calibration.totalFrames,
        invalidCounts: calibration.invalidCounts,
        remainingMs: calibration.active ? Math.max(0, calibration.deadline - performance.now()) : 0
      } : null
    }));
  }

  function clearSensorEvidence(nextState) {
    sensorDetector?.configure({}); // Preserve the session event count and the noise profile.
    const previous = state.sensing.lastResult;
    if (previous) {
      state.sensing.lastResult = { ...previous, confirmCount: 0, releaseCount: 0,
        state: nextState || (previous.channels.every((channel) => channel.valid) ? 'STABLE' : 'READ ERROR') };
    }
    if (state.serial.connected || nextState) {
      state.slipState = nextState || (previous?.channels.some((channel) => !channel.valid) ? 'READ ERROR' : 'SENSOR ONLY');
    }
    markDirty(2);
  }

  function calibrationFailure(message) {
    const calibration = state.sensing.calibration;
    if (!calibration) return;
    calibration.active = false;
    calibration.status = 'FAILED';
    calibration.message = message;
    clearSensorEvidence();
    updateSensorDiagnosticsUI();
  }

  function startSensorNoiseCalibration() {
    if (!state.serial.connected || state.serial.channelCount !== 4 || getSerialReceiveStatus() !== 'LIVE' || state.sensing.calibration?.active) return false;
    const channelCount = state.serial.channelCount;
    state.sensing.calibration = {
      active: true,
      status: 'COLLECTING',
      message: '3초 동안 센서를 움직이지 마세요.',
      deadline: performance.now() + 3000,
      totalFrames: 0,
      invalidCounts: Array(channelCount).fill(0),
      samples: Array.from({ length: channelCount }, () => [])
    };
    clearSensorEvidence('CALIBRATING');
    updateSensorDiagnosticsUI();
    return true;
  }

  function sampleQuantile(values, fraction) {
    const sorted = [...values].sort((a, b) => a - b);
    const at = (sorted.length - 1) * fraction;
    const low = Math.floor(at);
    return sorted[low] + (sorted[Math.ceil(at)] - sorted[low]) * (at - low);
  }

  function updateSensorCalibration(now = performance.now()) {
    const calibration = state.sensing.calibration;
    if (!calibration?.active || now < calibration.deadline) return;
    if (calibration.samples.some((samples) => samples.length < 100)) {
      calibrationFailure('보정 실패: 채널마다 정상 샘플 100개가 필요합니다. 기존 프로필을 유지합니다.');
      return;
    }
    if (calibration.samples.some((samples) => samples.length / calibration.totalFrames < 0.95)) {
      calibrationFailure('보정 실패: 채널별 정상 샘플 비율이 95% 미만입니다. 기존 프로필을 유지합니다.');
      return;
    }
    const bias = calibration.samples.map((samples) => ({
      dx: sampleQuantile(samples.map((sample) => sample.dx), 0.5),
      dy: sampleQuantile(samples.map((sample) => sample.dy), 0.5)
    }));
    const deadband = calibration.samples.map((samples, channel) => Math.max(2, Math.ceil(sampleQuantile(
      samples.map((sample) => Math.hypot(sample.dx - bias[channel].dx, sample.dy - bias[channel].dy)), 0.995
    )) + 2));
    if (deadband.some((gate) => gate > 512) || bias.some((offset) => Math.hypot(offset.dx, offset.dy) > 512)) {
      calibrationFailure('보정 실패: 움직임 또는 큰 노이즈가 감지됐습니다. 정지 상태를 확인하세요. 기존 프로필을 유지합니다.');
      return;
    }
    const previous = state.sensing.config;
    const fullBias = previous.bias.map((offset, index) => bias[index] || offset);
    const fullDeadband = previous.deadband.map((gate, index) => deadband[index] ?? gate);
    configureSensorFilter({ bias: fullBias, deadband: fullDeadband, calibrated: true,
      label: `정지 보정 · ch별 ${deadband.join('/')} cnt` });
    calibration.active = false;
    calibration.status = 'COMPLETE';
    calibration.message = '정지 보정 완료. 현재 연결 조건에서만 유효합니다.';
    updateSensorDiagnosticsUI();
  }

  function calibrationPreview(frame) {
    const channels = frame.channels.map((channel) => {
      const readFail = isSensorReadFailure(channel);
      return { ...channel, rawDx: channel.dx, rawDy: channel.dy, valid: !readFail, readFail,
        magnitude: readFail ? 0 : Math.hypot(channel.dx, channel.dy) };
    });
    const peak = Math.max(0, ...channels.filter((channel) => channel.valid).map((channel) => channel.magnitude));
    return { channels, rawPeak: peak, filteredPeak: peak,
      state: channels.every((channel) => channel.valid) ? 'CALIBRATING' : 'READ ERROR',
      confirmCount: 0, releaseCount: 0, eventCount: state.sensing.lastResult?.eventCount || 0 };
  }

  function updateSensorDiagnosticsUI() {
    const { config, lastResult, calibration, sampleRateHz, samplePeriodMs } = state.sensing;
    const element = (id) => document.getElementById?.(id);
    const filterToggle = element('chkSensorFilter');
    if (filterToggle) {
      filterToggle.checked = config.enabled;
      filterToggle.disabled = Boolean(calibration?.active);
    }
    setTextIfChanged(element('sensorRawPeak'), lastResult ? `${lastResult.rawPeak.toFixed(1)} cnt` : '-- cnt');
    setTextIfChanged(element('sensorFilteredPeak'), lastResult ? `${lastResult.filteredPeak.toFixed(1)} cnt` : '-- cnt');
    setTextIfChanged(element('sensorConfirmCount'), `${lastResult?.confirmCount || 0}/${config.confirmFrames}`);
    setTextIfChanged(element('sensorEventCount'), String(lastResult?.eventCount || 0));
    const profileText = calibration?.active ? calibration.message
      : calibration?.status === 'FAILED' ? calibration.message : state.sensing.profileLabel;
    const highNoise = config.deadband.some((gate) => gate > 20);
    const noiseWarning = config.enabled ? ' · HIGH NOISE: 작은 움직임 누락 가능' : ' · HIGH NOISE: 원시 노이즈 포함';
    setTextIfChanged(element('sensorNoiseProfile'), `${config.enabled ? '' : '필터 OFF · '}${profileText}${highNoise ? noiseWarning : ''}`);
    setTextIfChanged(element('sensorSampleRate'), sampleRateHz === null ? '-- Hz'
      : `${sampleRateHz.toFixed(1)} Hz · ${samplePeriodMs.toFixed(1)} ms`);
    const calibrateButton = element('btnCalibrateNoise');
    if (calibrateButton) calibrateButton.disabled = !state.serial.connected || state.serial.channelCount !== 4 || Boolean(calibration?.active);
  }

  function ingestSerialLine(line) {
    if (!state.serial.connected) return false;
    const frame = parseLiveSensorFrame(line);
    if (!frame) {
      const header = typeof line === 'string' && (line.trim().startsWith('#') || /^time_ms(?:,|$)/.test(line.trim()));
      if (!header) clearSensorEvidence('READ ERROR');
      const calibration = state.sensing.calibration;
      if (calibration?.active) {
        calibration.totalFrames++;
        calibration.invalidCounts = calibration.invalidCounts.map((count) => count + 1);
      }
      return false;
    }
    const now = performance.now();
    const elapsed = state.serial.lastFrameAt === null ? 0 : now - state.serial.lastFrameAt;
    state.serial.rxHz = elapsed > 0 ? 1000 / elapsed : 0;
    state.serial.validFrameCount++;
    state.serial.channelCount = frame.channels.length;
    state.serial.lastFrameAt = now;
    const sensing = state.sensing;
    if (sensing.lastRawFrame && sensing.lastRawFrame.channels.length !== frame.channels.length) clearSensorEvidence();
    const sourceGap = sensing.lastSourceTimeMs === null ? null
      : (frame.timeMs - sensing.lastSourceTimeMs + 0x100000000) % 0x100000000;
    if (sourceGap !== null && (sourceGap <= 0 || sourceGap > sensing.config.maxGapMs)) {
      sensing.samplePeriodMs = null;
      sensing.sampleRateHz = null;
      if (sensing.calibration?.active) calibrationFailure('보정 실패: 센서 시간 간격이 끊겼습니다. 기존 프로필을 유지합니다.');
    } else if (sourceGap !== null) {
      sensing.samplePeriodMs = sensing.samplePeriodMs === null ? sourceGap : sensing.samplePeriodMs * 0.9 + sourceGap * 0.1;
      sensing.sampleRateHz = 1000 / sensing.samplePeriodMs;
    }
    sensing.lastSourceTimeMs = frame.timeMs;
    sensing.lastRawFrame = frame;
    state.lastTimeMs = frame.timeMs;
    const resolution = frame.channels.length === 1 ? 1 : 2;
    if (state.gridRes !== resolution) rebuildPads(resolution);
    if (sensing.calibration?.active) {
      if (sensing.calibration.samples.length !== frame.channels.length) {
        calibrationFailure('보정 실패: 채널 구성이 바뀌었습니다. 기존 프로필을 유지합니다.');
      } else {
        sensing.calibration.totalFrames++;
        frame.channels.forEach((channel, index) => {
          if (isSensorReadFailure(channel)) sensing.calibration.invalidCounts[index]++;
          else sensing.calibration.samples[index].push({ dx: channel.dx, dy: channel.dy });
        });
      }
    }
    updateSensorCalibration(now);
    const result = sensing.calibration?.active ? calibrationPreview(frame) : getSensorDetector().processFrame(frame);
    sensing.lastResult = result;
    sensing.receiveStatus = 'LIVE';
    result.channels.forEach((channel, index) => {
      const t = pads.left_finger.taxels[index];
      const raw = frame.channels[index];
      t.rawCountsDx = raw.dx;
      t.rawCountsDy = raw.dy;
      t.countsDx = channel.dx;
      t.countsDy = channel.dy;
      t.dx = channel.dx / COUNTS_SCALE;
      t.dy = channel.dy / COUNTS_SCALE;
      t.frameAvg = raw.frameAvg;
      t.shutter = raw.shutter;
      t.iqa = raw.iqa;
      t.readFail = channel.readFail;
      t.failStreak = channel.readFail ? t.failStreak + 1 : 0;
    });
    updatePadPhysics(pads.left_finger, now);
    state.slipState = result.state === 'STABLE' ? 'SENSOR ONLY' : result.state === 'SLIP' ? 'SLIP CANDIDATE' : result.state;
    recordHistory(pads.left_finger.peakMag);
    updateSerialStatusUI();
    updateSensorDiagnosticsUI();
    markDirty(4);
    return true;
  }

  function updateSensorOnlyUI() {
    const connected = state.serial.connected;
    const controls = [
      'chkCoupledJaws', 'chkHoldForce', 'chkAutoGrip', 'btnGripDec', 'btnGripInc', 'btnEStop',
      'btnTare', 'chkSimReadFail', 'btnApplyCsv', 'csvInputLine', 'btnImportCsv', 'fileImportCsv',
      'btnRecToggle', 'tabHand', 'selectBaudRate'
    ];
    for (const id of controls) {
      const control = document.getElementById?.(id);
      if (control) control.disabled = connected;
    }
    for (const control of document.querySelectorAll?.('#resSelectGroup .seg-opt') || []) {
      control.disabled = connected;
      control.classList.toggle('active', Number(control.dataset.res) === state.gridRes);
    }
    for (const [id, value] of [['chkCoupledJaws', state.coupledJaws], ['chkHoldForce', state.holdForce], ['chkAutoGrip', state.autoGrip]]) {
      const control = document.getElementById?.(id);
      if (control) control.checked = connected ? false : value;
    }
    const label = `${state.gridRes}×${state.gridRes}`;
    setTextIfChanged(dom.leftPadTitle, connected ? `SENSOR (${label}) · LEFT` : `LEFT (${label})`);
    setTextIfChanged(dom.rightPadTitle, connected ? 'RIGHT · NOT CONNECTED' : `RIGHT (${label})`);
    setTextIfChanged(dom.lastTxCmdLabel, connected ? 'TX DISABLED · SENSOR ONLY' : `TX: ${state.serial.lastTxCmd}`);
    updateLoggerUI();
    updateSensorDiagnosticsUI();
    markDirty(4);
  }

  function startSensorReceiveSession() {
    state.logger.recording = false;
    state.logger.playing = false;
    state.logger.playIndex = 0;
    state.pointer.active = false;
    state.pointer.padId = '';
    state.pointer.deltaX = 0;
    state.pointer.deltaY = 0;
    state.simReadFail = false;
    state.eStop = false;
    state.slipState = 'WAITING';
    state.lastTimeMs = 0;
    state.objectPosX = 0;
    state.objectPosY = 0;
    state.multimodal = { pressure: null, vibration: null, temp: null };
    state.history.shearMag.fill(0);
    state.history.gripPct.fill(0);
    state.history.head = 0;
    state.history.nonZeroCount = 0;
    state.serial.validFrameCount = 0;
    state.serial.channelCount = 0;
    state.serial.lastFrameAt = null;
    state.serial.rxHz = 0;
    getSensorDetector().reset();
    state.sensing.lastRawFrame = null;
    state.sensing.lastResult = null;
    state.sensing.lastSourceTimeMs = null;
    state.sensing.samplePeriodMs = null;
    state.sensing.sampleRateHz = null;
    state.sensing.receiveStatus = 'WAITING';
    state.sensing.calibration = null;
    state.hwMode = 'gripper';
    for (const [id, active] of [['tabGripper', true], ['tabHand', false]]) {
      document.getElementById?.(id)?.classList.toggle('active', active);
    }
    document.getElementById?.('workspaceGripper')?.classList.remove('hidden');
    document.getElementById?.('workspaceHand')?.classList.add('hidden');
    const failControl = document.getElementById?.('chkSimReadFail');
    if (failControl) failControl.checked = false;
    dom.btnEStop?.classList.remove('active');
    rebuildPads(2);
    updateSensorOnlyUI();
  }

  function reportSerialError(operation, error) {
    state.serial.lastError = operation;
    reportOperationError(operation, error);
    updateSerialStatusUI();
  }

  async function readSerialLines(reader, port) {
    let lineBuffer = '';
    try {
      while (state.serial.connected && state.serial.port === port) {
        const { value, done } = await reader.read();
        if (done) break;
        lineBuffer += value || '';
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() || '';
        for (const line of lines) {
          if (line.trim()) ingestSerialLine(line);
        }
      }
    } catch (error) {
      reportSerialError('serial read failed', error);
    } finally {
      if (state.serial.port === port) await globalThis.TactileBridge.disconnectSerial();
    }
  }

  async function closeSerialResources() {
    const reader = state.serial.reader;
    try {
      await reader?.cancel();
    } catch (error) {
      reportSerialError('serial reader cleanup failed', error);
    }
    try {
      reader?.releaseLock();
    } catch (error) {
      reportSerialError('serial reader lock release failed', error);
    }
    try {
      state.serial.writer?.releaseLock();
    } catch (error) {
      reportSerialError('serial writer cleanup failed', error);
    }
    await state.serial.pipeTask;
    try {
      await state.serial.port?.close();
    } catch (error) {
      reportSerialError('serial port close failed', error);
    }
    state.serial.reader = null;
    state.serial.writer = null;
    state.serial.port = null;
    state.serial.pipeTask = null;
    updateSensorOnlyUI();
    updateSerialStatusUI();
  }

  globalThis.TactileBridge = {
    configureSensorFilter,
    getSensorDiagnostics,
    startSensorNoiseCalibration,

    /**
     * Push external multimodal sensor readings (Pressure kPa, Vibration Hz, Temperature °C)
     */
    pushMultimodal({ pressure, vibration, temp } = {}) {
      if (pressure !== undefined) state.multimodal.pressure = pressure;
      if (vibration !== undefined) state.multimodal.vibration = vibration;
      if (temp !== undefined) state.multimodal.temp = temp;
      markDirty(4);
    },

    /**
     * Show offline simulation commands. Connected sensors never acquire a writer or transmit.
     */
    async sendActuatorCommand(cmdStr) {
      if (state.serial.connected) {
        setTextIfChanged(dom.lastTxCmdLabel, 'TX DISABLED · SENSOR ONLY');
        return false;
      }
      state.serial.lastTxCmd = cmdStr;
      if (dom.lastTxCmdLabel) dom.lastTxCmdLabel.textContent = `TX: ${cmdStr}`;
      return true;
    },

    /**
     * Connect to Arduino GIGA R1 WiFi / STM32 via WebSerial API
     */
    async connectSerial(baudRate = 921600) {
      if (!('serial' in navigator)) {
        if (dom.serialStatusText) dom.serialStatusText.textContent = 'MCU: NO WEBSERIAL';
        return false;
      }
      if (state.serial.connecting) return false;
      if (state.serial.connected) return true;
      state.serial.connecting = true;
      if (dom.btnSerialConnect) dom.btnSerialConnect.disabled = true;
      try {
        await state.serial.disconnectTask;
        state.serial.lastError = '';
        const port = await navigator.serial.requestPort();
        await port.open({ baudRate });
        state.serial.port = port;
        state.serial.baudRate = baudRate;
        state.serial.connected = true;

        startSensorReceiveSession();
        updateSerialStatusUI();

        // Start non-blocking line stream reader
        const decoder = new TextDecoderStream();
        state.serial.pipeTask = port.readable.pipeTo(decoder.writable).catch((error) => {
          if (state.serial.connected) reportSerialError('serial stream failed', error);
        });
        const reader = decoder.readable.getReader();
        state.serial.reader = reader;
        void readSerialLines(reader, port);

        return true;
      } catch (error) {
        state.serial.connected = false;
        reportSerialError('serial connection failed', error);
        await this.disconnectSerial();
        return false;
      } finally {
        state.serial.connecting = false;
        if (dom.btnSerialConnect) dom.btnSerialConnect.disabled = false;
      }
    },

    async disconnectSerial() {
      if (state.sensing.calibration?.active) calibrationFailure('보정 실패: 연결이 종료됐습니다. 기존 프로필을 유지합니다.');
      state.serial.connected = false;
      state.serial.disconnectTask ??= closeSerialResources();
      try {
        await state.serial.disconnectTask;
      } finally {
        state.serial.disconnectTask = null;
      }
    }
  };

  function updateSerialStatusUI() {
    const receiveStatus = getSerialReceiveStatus();
    if (state.serial.connected) {
      dom.btnQuickSerial?.classList.toggle('live', receiveStatus === 'LIVE');
      setTextIfChanged(dom.serialStatusText, state.serial.lastError
        ? `LINK ERROR · ${state.serial.lastError}`
        : `${receiveStatus} · ${state.serial.channelCount || '?'}ch RX · ${(state.serial.baudRate / 1000).toFixed(1)}k`);
      setTextIfChanged(dom.btnSerialConnect, 'DISCONNECT');
      dom.btnSerialConnect?.classList.add('primary');
    } else {
      dom.btnQuickSerial?.classList.remove('live');
      setTextIfChanged(dom.serialStatusText, state.serial.lastError
        ? `OFFLINE · ${state.serial.lastError}`
        : `OFFLINE · ${state.serial.baudRate}`);
      setTextIfChanged(dom.btnSerialConnect, 'CONNECT');
      dom.btnSerialConnect?.classList.remove('primary');
    }
  }

  // ==================== PRECOMPUTED COLORMAP LUTs ====================
  const colormapsCss = {};

  function lerpStops(stops, t) {
    const clamped = Math.max(0, Math.min(1, t));
    const s = clamped * (stops.length - 1);
    const i = Math.floor(s);
    const f = s - i;
    if (i >= stops.length - 1) return stops[stops.length - 1];
    const a = stops[i];
    const b = stops[i + 1];
    return [
      Math.round(a[0] + (b[0] - a[0]) * f),
      Math.round(a[1] + (b[1] - a[1]) * f),
      Math.round(a[2] + (b[2] - a[2]) * f)
    ];
  }

  function initColormaps() {
    const defs = {
      swiss_thermal: [
        [20, 24, 32],
        [92, 26, 42],
        [198, 52, 30],
        [255, 112, 24],
        [255, 212, 96]
      ],
      ink_density: [
        [20, 24, 32],
        [58, 66, 82],
        [112, 122, 142],
        [178, 188, 205],
        [242, 246, 252]
      ],
      viridis: [
        [20, 24, 32],
        [44, 78, 118],
        [33, 145, 140],
        [94, 201, 98],
        [253, 231, 37]
      ]
    };

    Object.keys(defs).forEach((k) => {
      const cssArr = new Array(256);
      for (let i = 0; i < 256; i++) {
        const rgb = lerpStops(defs[k], i / 255);
        cssArr[i] = `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
      }
      colormapsCss[k] = cssArr;
    });
  }

  function getColorRgb(normVal) {
    const lut = colormapsCss[state.colormap] || colormapsCss.swiss_thermal;
    const cIdx = Math.min(255, Math.max(0, Math.trunc(normVal * 255)));
    return lut[cIdx];
  }

  // ==================== REAL-TIME PHYSICS, SLIP DETECTION & AUTO-GRIP LOOP ====================
  function updatePointerMotion() {
    const pointer = state.pointer;
    const rawStepX = (pointer.curX - pointer.lastX) * 75;
    const rawStepY = -(pointer.curY - pointer.lastY) * 75;
    pointer.lastX = pointer.curX;
    pointer.lastY = pointer.curY;
    pointer.deltaX = pointer.active ? pointer.deltaX * 0.55 + rawStepX * 0.45 : 0;
    pointer.deltaY = pointer.active ? pointer.deltaY * 0.55 + rawStepY * 0.45 : 0;
  }

  function isGripperPad(padId) {
    return GRIPPER_PADS.includes(padId);
  }

  function isPointerOnPad(padId) {
    return (
      state.pointer.active &&
      (state.pointer.padId === padId || (state.pointer.padId === 'both_object' && isGripperPad(padId)))
    );
  }

  function isCoupledPointer(padId) {
    return (
      state.pointer.active &&
      state.coupledJaws &&
      state.hwMode === 'gripper' &&
      isGripperPad(padId) &&
      isGripperPad(state.pointer.padId) &&
      state.pointer.padId !== padId
    );
  }

  function applyPointerToTaxel(t, pad, coupled) {
    const both = state.pointer.padId === 'both_object';
    const targetX = coupled ? 1 - state.pointer.curX : state.pointer.curX;
    const du = (t.u - targetX) * pad.cols * 0.5;
    const dv = (t.v - state.pointer.curY) * pad.rows * 0.5;
    let influence = Math.exp(-(du * du + dv * dv) / 0.075);
    if (coupled) influence = Math.exp(-(du * du + dv * dv) / 0.08) * 0.9;
    else if (both) influence = 0.9;
    const mirrorX = coupled || (both && pad.id === 'right_finger') ? -1 : 1;
    t.dx = t.dx * 0.6 + state.pointer.deltaX * mirrorX * influence * 0.4;
    t.dy = t.dy * 0.6 + state.pointer.deltaY * influence * 0.4;
  }

  function updateSimulatedTaxel(t, pad, now) {
    if (state.serial.connected) return false;
    if (now < t.manualLockUntil) return true;
    if (state.simReadFail && isGripperPad(pad.id) && t.ch === 0) {
      t.dx = 0;
      t.dy = 0;
      t.countsDx = 0;
      t.countsDy = 0;
      t.readFail = true;
      return true;
    }
    let moved = t.readFail;
    t.readFail = false;
    const coupled = isCoupledPointer(pad.id);
    if (isPointerOnPad(pad.id) || coupled) {
      applyPointerToTaxel(t, pad, coupled);
      moved = true;
    } else if (!state.holdForce && (t.dx !== 0 || t.dy !== 0)) {
      t.dx *= 0.76;
      t.dy *= 0.76;
      if (Math.abs(t.dx) < 0.015) t.dx = 0;
      if (Math.abs(t.dy) < 0.015) t.dy = 0;
      moved = true;
    }
    t.countsDx = Math.max(-2048, Math.min(2047, Math.round(t.dx * COUNTS_SCALE)));
    t.countsDy = Math.max(-2048, Math.min(2047, Math.round(t.dy * COUNTS_SCALE)));
    return moved;
  }

  function updatePadPhysics(pad, now) {
    let moved = false;
    let sumDx = 0;
    let sumDy = 0;
    let sumCountsDx = 0;
    let sumCountsDy = 0;
    pad.peakMag = 0;
    pad.peakCounts = 0;
    pad.anyReadFail = false;
    for (const t of pad.taxels) {
      moved = updateSimulatedTaxel(t, pad, now) || moved;
      pad.peakMag = Math.max(pad.peakMag, Math.hypot(t.dx, t.dy));
      pad.peakCounts = Math.max(pad.peakCounts, Math.round(Math.hypot(t.countsDx, t.countsDy)));
      pad.anyReadFail ||= t.readFail;
      sumDx += t.dx;
      sumDy += t.dy;
      sumCountsDx += t.countsDx;
      sumCountsDy += t.countsDy;
    }
    const n = pad.taxels.length || 1;
    pad.meanDx = sumDx / n;
    pad.meanDy = sumDy / n;
    pad.meanCountsDx = Math.round(sumCountsDx / n);
    pad.meanCountsDy = Math.round(sumCountsDy / n);
    return moved;
  }

  function boostGrip(peakCounts, now) {
    if (state.serial.connected) return false;
    if (!state.autoGrip || now - state.lastAutoBoostAt <= 85 || state.gripForcePct >= 100) return false;
    const stepBoost = Math.min(15, Math.max(4, Math.round((peakCounts - state.slipThreshold) * 0.45 + 4)));
    state.gripForcePct = Math.min(100, state.gripForcePct + stepBoost);
    state.lastAutoBoostAt = now;
    globalThis.TactileBridge.sendActuatorCommand('GRIP:' + state.gripForcePct);
    return true;
  }

  function relaxGrip(peakCounts, now) {
    if (state.serial.connected) return false;
    if (state.holdForce || peakCounts >= Math.max(2, Math.floor(state.slipThreshold * 0.35))) {
      state.lastSlipDetectedAt = now;
      return false;
    }
    if (!state.autoGrip || state.gripForcePct <= state.baseGripForcePct || now - state.lastSlipDetectedAt <= 650)
      return false;
    if (now - state.lastAutoRelaxAt > 80) {
      state.gripForcePct = Math.max(state.baseGripForcePct, state.gripForcePct - 2);
      state.lastAutoRelaxAt = now;
      globalThis.TactileBridge.sendActuatorCommand('GRIP:' + state.gripForcePct);
    }
    return true;
  }

  function updateSlipFeedback(peakCounts, anyFail, now) {
    const previous = state.slipState;
    let moved = false;
    if (state.eStop) {
      state.slipState = 'E-STOP';
      state.gripForcePct = 0;
    } else if (anyFail) {
      state.slipState = 'Z-ERR';
      state.lastSlipDetectedAt = now;
      triggerAlertBeep(520, 70);
    } else if (peakCounts >= state.slipThreshold) {
      state.slipState = 'SLIP';
      state.lastSlipDetectedAt = now;
      moved = boostGrip(peakCounts, now);
      triggerAlertBeep(960, 45);
    } else {
      state.slipState = 'STABLE';
      moved = relaxGrip(peakCounts, now);
    }
    return moved || state.slipState !== previous;
  }

  function updateObjectPosition(lPad, rPad) {
    const previousX = state.objectPosX;
    const previousY = state.objectPosY;
    state.objectPosX = state.objectPosX * 0.8 + lPad.meanDx * 0.22;
    state.objectPosY = state.objectPosY * 0.8 + (lPad.meanDy + rPad.meanDy) * 0.5 * 0.22;
    if (Math.abs(state.objectPosX) < 0.002) state.objectPosX = 0;
    if (Math.abs(state.objectPosY) < 0.002) state.objectPosY = 0;
    return state.objectPosX !== previousX || state.objectPosY !== previousY;
  }

  function recordHistory(peakShear) {
    const hist = state.history;
    if (hist.shearMag[hist.head] > 0.005) hist.nonZeroCount--;
    const next = peakShear > 0.005 ? peakShear : 0;
    hist.shearMag[hist.head] = next;
    hist.gripPct[hist.head] = state.serial.connected ? 0 : state.gripForcePct;
    if (next > 0.005) hist.nonZeroCount++;
    hist.head = (hist.head + 1) % hist.shearMag.length;
  }

  function stepPhysics() {
    if (state.serial.connected) {
      const now = performance.now();
      const receiveStatus = getSerialReceiveStatus(now);
      if (receiveStatus !== state.sensing.receiveStatus) {
        state.sensing.receiveStatus = receiveStatus;
        if (receiveStatus === 'STALE' || receiveStatus === 'WAITING') {
          if (state.sensing.calibration?.active) calibrationFailure('보정 실패: 센서 수신이 멈췄습니다. 기존 프로필을 유지합니다.');
          clearSensorEvidence(receiveStatus);
        }
      }
      updateSensorCalibration(now);
      updateSerialStatusUI();
      updateSensorDiagnosticsUI();
      return;
    }
    if (state.logger.playing && state.logger.buffer.length > 0) {
      applyPlaybackFrame(state.logger.buffer[state.logger.playIndex]);
      state.logger.playIndex = (state.logger.playIndex + 1) % state.logger.buffer.length;
      if (dom.sliderPlayback) dom.sliderPlayback.value = String(state.logger.playIndex);
      markDirty(2);
      return;
    }
    const now = performance.now();
    state.lastTimeMs += 10;
    updatePointerMotion();
    const activePadIds = state.hwMode === 'gripper' ? GRIPPER_PADS : HAND_PADS;
    let moved = state.pointer.active || state.simReadFail;
    let peakCounts = 0;
    let anyFail = false;
    for (const padId of activePadIds) {
      const pad = pads[padId];
      if (!pad) continue;
      moved = updatePadPhysics(pad, now) || moved;
      peakCounts = Math.max(peakCounts, pad.peakCounts);
      anyFail ||= pad.anyReadFail;
    }
    moved = updateSlipFeedback(peakCounts, anyFail, now) || moved;
    const lPad = pads.left_finger;
    const rPad = pads.right_finger;
    moved = updateObjectPosition(lPad, rPad) || moved;
    recordHistory(Math.max(lPad.peakMag, rPad.peakMag));
    if (state.logger.recording) {
      recordCurrentFrame(peakCounts);
      moved = true;
    }
    if (moved || state.history.nonZeroCount > 0) markDirty(2);
  }

  // ==================== DATA LOGGER & TIMELINE PLAYBACK ====================
  function recordCurrentFrame(globalPeakCounts) {
    if (state.logger.buffer.length >= 6000) {
      state.logger.buffer.shift(); // Cap at 60 seconds @ 100Hz
    }
    const lTaxels = pads['left_finger'].taxels.map((t) => [t.countsDx, t.countsDy]);
    const rTaxels = pads['right_finger'].taxels.map((t) => [t.countsDx, t.countsDy]);

    state.logger.buffer.push({
      t: state.lastTimeMs,
      res: state.gridRes,
      peakCnt: globalPeakCounts,
      slipState: state.slipState,
      gripPct: state.gripForcePct,
      pressure: state.multimodal.pressure,
      vibration: state.multimodal.vibration,
      temp: state.multimodal.temp,
      lTaxels,
      rTaxels
    });
  }

  function applyPadSnap(padId, arr) {
    const pad = pads[padId];
    if (!pad || !arr) return;
    let maxMag = 0;
    let maxCnt = 0;
    let sumDx = 0;
    let sumDy = 0;
    for (let i = 0; i < pad.taxels.length && i < arr.length; i++) {
      const t = pad.taxels[i];
      t.countsDx = arr[i][0] || 0;
      t.countsDy = arr[i][1] || 0;
      t.dx = t.countsDx / COUNTS_SCALE;
      t.dy = t.countsDy / COUNTS_SCALE;
      const m = Math.hypot(t.dx, t.dy);
      const c = Math.round(Math.hypot(t.countsDx, t.countsDy));
      if (m > maxMag) maxMag = m;
      if (c > maxCnt) maxCnt = c;
      sumDx += t.dx;
      sumDy += t.dy;
    }
    const n = pad.taxels.length || 1;
    pad.peakMag = maxMag;
    pad.peakCounts = maxCnt;
    pad.meanDx = sumDx / n;
    pad.meanDy = sumDy / n;
  }

  function applyPlaybackFrame(frame) {
    if (state.serial.connected || !frame) return;
    if (frame.res && frame.res !== state.gridRes) {
      rebuildPads(frame.res);
    }
    state.lastTimeMs = frame.t;
    state.slipState = frame.slipState || 'STABLE';
    state.gripForcePct = frame.gripPct ?? 25;
    state.multimodal.pressure = frame.pressure ?? null;
    state.multimodal.vibration = frame.vibration ?? null;
    state.multimodal.temp = frame.temp ?? null;

    applyPadSnap('left_finger', frame.lTaxels);
    applyPadSnap('right_finger', frame.rTaxels);

    const lPad = pads['left_finger'];
    const rPad = pads['right_finger'];
    const peakShear = Math.max(lPad.peakMag, rPad.peakMag);
    const hist = state.history;
    hist.shearMag[hist.head] = peakShear;
    hist.gripPct[hist.head] = state.gripForcePct;
    hist.head = (hist.head + 1) % hist.shearMag.length;
  }

  function exportLoggerCSV() {
    if (!state.logger.buffer.length) return;
    const rows = [
      'time_ms,grid_res,peak_cnt,slip_state,grip_pct,pressure_kpa,vibration_hz,temp_c,left_ch0_dx,left_ch0_dy,right_ch0_dx,right_ch0_dy,json_payload'
    ];
    state.logger.buffer.forEach((f) => {
      const l0 = f.lTaxels?.[0] ?? [0, 0];
      const r0 = f.rTaxels?.[0] ?? [0, 0];
      const payload = JSON.stringify({ l: f.lTaxels, r: f.rTaxels }).replaceAll('"', '""');
      rows.push(
        [
          f.t,
          f.res,
          f.peakCnt,
          f.slipState,
          f.gripPct,
          f.pressure ?? '',
          f.vibration ?? '',
          f.temp ?? '',
          l0[0],
          l0[1],
          r0[0],
          r0[1],
          `"${payload}"`
        ].join(',')
      );
    });

    const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tactile_slip_log_${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function csvNumber(value, fallback) {
    if (value === undefined || value.trim() === '') return fallback;
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function isTaxelSnapshot(value) {
    return (
      Array.isArray(value) &&
      value.length <= 64 &&
      value.every((pair) => Array.isArray(pair) && pair.length === 2 && pair.every(Number.isFinite))
    );
  }

  function parseLoggerTaxels(line, quoteIndex, cols) {
    const fallback = {
      l: [[csvNumber(cols[8], 0), csvNumber(cols[9], 0)]],
      r: [[csvNumber(cols[10], 0), csvNumber(cols[11], 0)]]
    };
    if (quoteIndex <= 0) return fallback;
    try {
      const rawJson = line.slice(quoteIndex + 1, -1).replaceAll('""', '"');
      const parsed = JSON.parse(rawJson);
      return {
        l: isTaxelSnapshot(parsed.l) ? parsed.l : fallback.l,
        r: isTaxelSnapshot(parsed.r) ? parsed.r : fallback.r
      };
    } catch (error) {
      reportOperationError('invalid logger taxel payload; using channel 0 columns', error);
      return fallback;
    }
  }

  function parseLoggerFrame(line, index) {
    const quoteIndex = line.indexOf('"');
    const head = quoteIndex > 0 ? line.slice(0, quoteIndex - 1) : line;
    const cols = head.split(',');
    if (cols.length < 5) return null;
    const taxels = parseLoggerTaxels(line, quoteIndex, cols);
    const resolution = csvNumber(cols[1], state.gridRes);
    return {
      t: csvNumber(cols[0], index * 10),
      res: Number.isInteger(resolution) && resolution >= 1 && resolution <= 8 ? resolution : state.gridRes,
      peakCnt: csvNumber(cols[2], 0),
      slipState: cols[3] || 'STABLE',
      gripPct: Math.max(0, Math.min(100, csvNumber(cols[4], 25))),
      pressure: csvNumber(cols[5], null),
      vibration: csvNumber(cols[6], null),
      temp: csvNumber(cols[7], null),
      lTaxels: taxels.l,
      rTaxels: taxels.r
    };
  }

  function importLoggerCSV(csvText) {
    if (state.serial.connected || !csvText) return;
    const lines = csvText.trim().split(/\r?\n/);
    const loaded = [];
    for (const [index, source] of lines.entries()) {
      if (index === 0 || !source.trim()) continue;
      const frame = parseLoggerFrame(source.trim(), index);
      if (frame) loaded.push(frame);
    }
    if (loaded.length === 0) return;
    state.logger.buffer = loaded;
    state.logger.playIndex = 0;
    state.logger.recording = false;
    state.logger.playing = false;
    updateLoggerUI();
    applyPlaybackFrame(loaded[0]);
    markDirty(6);
  }

  function updateLoggerUI() {
    const len = state.logger.buffer.length;
    if (dom.recCountLabel) {
      dom.recCountLabel.textContent = `${String(len).padStart(4, '0')}f`;
    }
    if (dom.btnRecToggle) {
      dom.btnRecToggle.classList.toggle('recording', state.logger.recording);
      dom.btnRecToggle.textContent = state.logger.recording ? 'STOP' : 'REC';
    }
    if (dom.btnPlayToggle) {
      dom.btnPlayToggle.disabled = state.serial.connected || len === 0;
      dom.btnPlayToggle.classList.toggle('playing', state.logger.playing);
      dom.btnPlayToggle.textContent = state.logger.playing ? 'PAUSE' : 'PLAY';
    }
    if (dom.sliderPlayback) {
      dom.sliderPlayback.disabled = state.serial.connected || len === 0;
      dom.sliderPlayback.max = `${Math.max(0, len - 1)}`;
      dom.sliderPlayback.value = `${state.logger.playIndex}`;
    }
    if (dom.btnExportCsv) {
      dom.btnExportCsv.disabled = len === 0;
    }
  }

  // ==================== NATIVE 1:1 PHYSICAL PIXEL CANVAS SIZING ====================
  function getNativeHiDPICtx(canvas) {
    if (!canvas._baseW) {
      canvas._baseW = canvas.width;
      canvas._baseH = canvas.height;
      canvas._ctx = canvas.getContext('2d', { alpha: false });
    }
    const dpr = Math.min(2, Math.max(1.25, globalThis.devicePixelRatio || 1));
    const cssW = canvas.clientWidth || canvas._baseW;
    const cssH = canvas.clientHeight || canvas._baseH;
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);

    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas._ctx;
    ctx.setTransform(targetW / canvas._baseW, 0, 0, targetH / canvas._baseH, 0, 0);
    return { ctx, W: canvas._baseW, H: canvas._baseH };
  }

  // ==================== ZERO-CLIP, BATCHED PER-TILE HEATMAP RENDERER ====================
  function heatmapLayout(W, H, pad) {
    const padMargin = W < 480 ? 10 : 14;
    const innerW = W - padMargin * 2;
    const innerH = H - padMargin * 2;
    const gutter = Math.max(3, Math.round((W < 480 ? 6 : 10) / Math.sqrt(pad.rows)));
    const tileRadius = 2;

    const cellW = (innerW - gutter * (pad.cols - 1)) / pad.cols;
    const cellH = (innerH - gutter * (pad.rows - 1)) / pad.rows;
    const unitScale = Math.min(cellW, cellH) / 275;
    const botBarH = Math.max(12, Math.round(25 * Math.pow(unitScale, 0.52)));
    const chPad = Math.max(4, Math.round(cellW * 0.08));
    const reticleR = Math.max(1.6, 3.6 * Math.pow(unitScale, 0.55));
    const botRadius = 1;
    const gradRadius = Math.hypot(cellW, cellH) * 0.56;

    return {
      padMargin,
      innerW,
      innerH,
      gutter,
      tileRadius,
      cellW,
      cellH,
      unitScale,
      botBarH,
      chPad,
      reticleR,
      botRadius,
      gradRadius
    };
  }

  function drawHeatmapTiles(ctx, pad, layout) {
    const { padMargin, cellW, cellH, gutter, tileRadius, gradRadius } = layout;
    const lutCss = colormapsCss[state.colormap] || colormapsCss.swiss_thermal;
    const baseTileColor = lutCss[0];
    // Pass 1: Tile Backgrounds
    for (const t of pad.taxels) {
      const tx = padMargin + t.col * (cellW + gutter);
      const ty = padMargin + t.row * (cellH + gutter);
      const mag = Math.hypot(t.dx, t.dy);

      ctx.beginPath();
      ctx.roundRect(tx, ty, cellW, cellH, tileRadius);

      if (t.readFail) {
        const hx = tx + 0.5 * cellW;
        const hy = ty + 0.5 * cellH;
        const grad = ctx.createRadialGradient(hx, hy, 0, hx, hy, gradRadius);
        for (let s = 0; s < 5; s++) {
          grad.addColorStop(GRAD_STOPS[s], FAIL_GRAD_COLORS[s]);
        }
        ctx.fillStyle = grad;
        ctx.fill();
      } else if (mag >= 0.008) {
        const shiftU = Math.max(-0.18, Math.min(0.18, t.dx * 0.045));
        const shiftV = Math.max(-0.18, Math.min(0.18, -t.dy * 0.045));
        const hx = tx + (0.5 + shiftU) * cellW;
        const hy = ty + (0.5 + shiftV) * cellH;
        const grad = ctx.createRadialGradient(hx, hy, 0, hx, hy, gradRadius);
        const normScale = (mag / 3.2) * 255;
        for (let s = 0; s < 5; s++) {
          const cIdx = Math.min(255, Math.trunc(normScale * GRAD_WEIGHTS[s]));
          grad.addColorStop(GRAD_STOPS[s], lutCss[cIdx]);
        }
        ctx.fillStyle = grad;
        ctx.fill();
      } else {
        ctx.fillStyle = baseTileColor;
        ctx.fill();
      }
    }
  }

  function drawHeatmapHud(ctx, pad, layout) {
    const { padMargin, cellW, cellH, gutter, botBarH, botRadius, chPad } = layout;
    // Pass 2: Batched Bottom HUD Bars, Crosshairs & Center Slot Dividers
    ctx.fillStyle = 'rgba(8, 10, 13, 0.88)';
    ctx.beginPath();
    for (const t of pad.taxels) {
      const tx = padMargin + t.col * (cellW + gutter);
      const ty = padMargin + t.row * (cellH + gutter);
      const barY = ty + cellH - botBarH;
      ctx.roundRect(tx, barY, cellW, botBarH, [0, 0, botRadius, botRadius]);
    }
    ctx.fill();

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const t of pad.taxels) {
      const tx = padMargin + t.col * (cellW + gutter);
      const ty = padMargin + t.row * (cellH + gutter);
      const cx = tx + cellW * 0.5;
      const cy = ty + (cellH - botBarH) * 0.5;
      const barY = ty + cellH - botBarH;

      ctx.moveTo(tx + chPad, cy);
      ctx.lineTo(tx + cellW - chPad, cy);
      ctx.moveTo(cx, ty + chPad);
      ctx.lineTo(cx, barY - chPad * 0.6);

      ctx.moveTo(tx + 1, barY);
      ctx.lineTo(tx + cellW - 1, barY);

      ctx.moveTo(cx, barY + 3);
      ctx.lineTo(cx, ty + cellH - 3);
    }
    ctx.stroke();
  }

  function drawHeatmapBorders(ctx, pad, layout) {
    const { padMargin, cellW, cellH, gutter, tileRadius, innerW, innerH } = layout;
    // Pass 3: Batched Tile Borders
    if (!state.showNodes) {
      ctx.strokeStyle = '#252A34';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(padMargin, padMargin, innerW, innerH, tileRadius);
      ctx.stroke();
      return;
    }
    ctx.strokeStyle = '#252A34';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const t of pad.taxels) {
      if (t.readFail || t.dx * t.dx + t.dy * t.dy > 0.0025) continue;
      const tx = padMargin + t.col * (cellW + gutter);
      const ty = padMargin + t.row * (cellH + gutter);
      ctx.roundRect(tx, ty, cellW, cellH, tileRadius);
    }
    ctx.stroke();

    for (const t of pad.taxels) {
      const magSq = t.dx * t.dx + t.dy * t.dy;
      if (!t.readFail && magSq <= 0.0025) continue;
      const tx = padMargin + t.col * (cellW + gutter);
      const ty = padMargin + t.row * (cellH + gutter);
      const mag = Math.sqrt(magSq);
      ctx.strokeStyle = t.readFail ? '#D92B2B' : `rgba(255, 110, 48, ${Math.min(0.92, 0.35 + mag * 0.32).toFixed(2)})`;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.roundRect(tx, ty, cellW, cellH, tileRadius);
      ctx.stroke();
    }
  }

  function getTaxelStroke(t, mag, threshold, active, inactive) {
    if (t.readFail) return '#D92B2B';
    return mag > threshold ? active : inactive;
  }

  function drawHeatmapReadouts(ctx, pad, layout) {
    const { cellW, unitScale, cellH, botBarH, padMargin, gutter, reticleR } = layout;
    // Pass 4: Center Reticles, Active Vector Arrows & Fixed-Slot dx/dy Text
    const botFontPx = Math.max(6.8, Math.min(12.2, cellW * 0.05));
    const padX = Math.max(3, cellW * 0.042);
    const showAxisPrefix = cellW >= 86;
    ctx.font = `700 ${botFontPx.toFixed(1)}px SFMono-Regular, Consolas, monospace`;

    const arrowW = Math.max(1.3, 2.6 * Math.pow(unitScale, 0.5));
    const arrowHead = Math.max(4, 9 * Math.pow(unitScale, 0.5));
    const maxRadius = Math.min(cellW, cellH - botBarH) * 0.4;
    const reticleLineW = Math.max(1, 1.4 * Math.pow(unitScale, 0.4));

    for (const t of pad.taxels) {
      const tx = padMargin + t.col * (cellW + gutter);
      const ty = padMargin + t.row * (cellH + gutter);
      const cx = tx + cellW * 0.5;
      const cy = ty + (cellH - botBarH) * 0.5;
      const mag = Math.hypot(t.dx, t.dy);

      ctx.fillStyle = '#090B0E';
      ctx.strokeStyle = getTaxelStroke(t, mag, 0.03, '#FFFFFF', '#646E80');
      ctx.lineWidth = reticleLineW;
      ctx.beginPath();
      ctx.arc(cx, cy, reticleR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      if (state.showArrows && mag > 0.015 && !t.readFail) {
        const clampedLen = Math.min(maxRadius, mag * 36 * unitScale);
        const ex = cx + (t.dx / mag) * clampedLen;
        const ey = cy - (t.dy / mag) * clampedLen;
        drawInkArrow(ctx, { x: cx, y: cy }, { x: ex, y: ey }, { color: '#FFFFFF', width: arrowW, head: arrowHead });
      }

      const textY = ty + cellH - botBarH + botBarH * 0.69;
      const signDx = t.countsDx >= 0 ? `+${t.countsDx}` : `${t.countsDx}`;
      const signDy = t.countsDy >= 0 ? `+${t.countsDy}` : `${t.countsDy}`;

      if (showAxisPrefix) {
        ctx.fillStyle = '#566070';
        ctx.textAlign = 'left';
        ctx.fillText('dx', tx + padX, textY);
        ctx.fillText('dy', cx + padX, textY);
      }

      ctx.fillStyle = mag > 0.02 || t.readFail ? '#EEF1F6' : '#858F9F';
      ctx.textAlign = 'right';
      ctx.fillText(signDx, cx - padX, textY);
      ctx.fillText(signDy, tx + cellW - padX, textY);
    }
  }

  function renderHeatmap(canvas, pad) {
    if (!canvas || !pad) return;
    const { ctx, W, H } = getNativeHiDPICtx(canvas);
    ctx.fillStyle = '#090B0E';
    ctx.fillRect(0, 0, W, H);
    const layout = heatmapLayout(W, H, pad);
    drawHeatmapTiles(ctx, pad, layout);
    drawHeatmapHud(ctx, pad, layout);
    drawHeatmapBorders(ctx, pad, layout);
    drawHeatmapReadouts(ctx, pad, layout);
  }

  function drawInkArrow(ctx, from, to, style) {
    const { x: x1, y: y1 } = from;
    const { x: x2, y: y2 } = to;
    const { color, width, head } = style;
    const dx = x2 - x1;
    const dy = y2 - y1;
    if (dx * dx + dy * dy < 4) return;
    const angle = Math.atan2(dy, dx);

    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - head * Math.cos(angle - 0.5235988), y2 - head * Math.sin(angle - 0.5235988));
    ctx.lineTo(x2 - head * Math.cos(angle + 0.5235988), y2 - head * Math.sin(angle + 0.5235988));
    ctx.closePath();
    ctx.fill();
  }

  // ==================== SHADED 3D FINGERTIPS & GRASPED BLOCK VIEW ====================
  function renderCenter3DCutaway() {
    const canvas = dom.canvasCenter3D;
    if (!canvas || canvas.hidden) return;
    const { ctx, W, H } = getNativeHiDPICtx(canvas);

    const lPad = pads['left_finger'];
    const rPad = pads['right_finger'];
    if (!lPad || !rPad) return;

    ctx.fillStyle = '#090B0E';
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.03)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 20; x < W; x += 24) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, H);
    }
    for (let y = 20; y < H; y += 24) {
      ctx.moveTo(0, y);
      ctx.lineTo(W, y);
    }
    ctx.stroke();

    const cx = W * 0.5;
    const cy = H * 0.51;
    const scale = 152;
    const pitchRad = (state.camPitch * Math.PI) / 180;
    const cosP = Math.cos(pitchRad);
    const sinP = Math.sin(pitchRad);

    function p3(X, Y, Z) {
      const depthCam = Y * cosP + Z * sinP;
      const upCam = Z * cosP - Y * sinP;
      const persp = 1 + depthCam * 0.18;
      return {
        x: cx + X * scale * persp,
        y: cy - upCam * scale * persp
      };
    }

    function drawPoly3D(pts3D, fill, stroke = '#3E4656', lineWidth = 1.25, dash = null) {
      ctx.fillStyle = fill;
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lineWidth;
      ctx.lineJoin = 'round';
      if (dash) ctx.setLineDash(dash);
      ctx.beginPath();
      for (let idx = 0; idx < pts3D.length; idx++) {
        const pt = pts3D[idx];
        const s = p3(pt[0], pt[1], pt[2]);
        if (idx === 0) ctx.moveTo(s.x, s.y);
        else ctx.lineTo(s.x, s.y);
      }
      ctx.closePath();
      if (fill !== 'none') ctx.fill();
      if (stroke !== 'none') ctx.stroke();
      if (dash) ctx.setLineDash([]);
    }

    function drawLine3D(a, b, stroke = '#3E4656', lineWidth = 1, dash = null) {
      const sa = p3(a[0], a[1], a[2]);
      const sb = p3(b[0], b[1], b[2]);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lineWidth;
      if (dash) ctx.setLineDash(dash);
      ctx.beginPath();
      ctx.moveTo(sa.x, sa.y);
      ctx.lineTo(sb.x, sb.y);
      ctx.stroke();
      if (dash) ctx.setLineDash([]);
    }

    function drawSymmetricBox3D(bounds, colors, lineWidth = 1.25) {
      const { x0, x1, y0, y1, z0, z1 } = bounds;
      const { top = '#252A36', front = '#181C24', inner = '#12151C', stroke = '#41495A' } = colors;

      if (x1 < -0.02 && inner) {
        drawPoly3D(
          [
            [x1, y0, z1],
            [x1, y1, z1],
            [x1, y1, z0],
            [x1, y0, z0]
          ],
          inner,
          stroke,
          lineWidth
        );
      } else if (x0 > 0.02 && inner) {
        drawPoly3D(
          [
            [x0, y0, z1],
            [x0, y1, z1],
            [x0, y1, z0],
            [x0, y0, z0]
          ],
          inner,
          stroke,
          lineWidth
        );
      }

      const topFace = {
        points: [
          [x0, y0, z1],
          [x1, y0, z1],
          [x1, y1, z1],
          [x0, y1, z1]
        ],
        color: top,
        visible: top && state.camPitch > 1
      };
      const frontFace = {
        points: [
          [x0, y1, z1],
          [x1, y1, z1],
          [x1, y1, z0],
          [x0, y1, z0]
        ],
        color: front,
        visible: front && state.camPitch < 89
      };
      const faces = state.camPitch <= 45 ? [topFace, frontFace] : [frontFace, topFace];
      for (const face of faces) {
        if (face.visible) drawPoly3D(face.points, face.color, stroke, lineWidth);
      }
    }

    const tipInnerX = 0.64;

    function drawFingertipBlock(sign, pad) {
      const isLeft = sign < 0;
      const tipThickness = 0.25;
      const tipX0 = isLeft ? -tipInnerX - tipThickness : tipInnerX;
      const tipX1 = isLeft ? -tipInnerX : tipInnerX + tipThickness;
      const innerFaceX = sign * tipInnerX;

      drawSymmetricBox3D(
        { x0: tipX0, x1: tipX1, y0: -0.56, y1: 0.56, z0: -0.86, z1: 0.86 },
        {
          top: '#262C38',
          front: '#191D26',
          inner: '#12151C',
          stroke: '#444D5E'
        },
        1.3
      );

      const rows = pad.rows;
      const cols = pad.cols;
      const padY0 = -0.48,
        padY1 = 0.48;
      const padZ0 = -0.72,
        padZ1 = 0.72;
      const spanY = padY1 - padY0;
      const spanZ = padZ1 - padZ0;
      const margin = Math.max(0.01, 0.035 / (rows * 0.5));
      const dotR = Math.max(1.1, 2 / Math.sqrt(rows * 0.5));
      const vecScale = 0.19 / Math.sqrt(rows * 0.5);
      const dirSign = isLeft ? 1 : -1;

      for (const t of pad.taxels) {
        const y0 = padY0 + (t.col / cols) * spanY + margin;
        const y1 = padY0 + ((t.col + 1) / cols) * spanY - margin;
        const z1 = padZ1 - (t.row / rows) * spanZ - margin;
        const z0 = padZ1 - ((t.row + 1) / rows) * spanZ + margin;

        const mag = Math.hypot(t.dx, t.dy);
        const normColor = Math.min(1, mag / 3);

        drawPoly3D(
          [
            [innerFaceX, y0, z1],
            [innerFaceX, y1, z1],
            [innerFaceX, y1, z0],
            [innerFaceX, y0, z0]
          ],
          t.readFail ? 'rgb(180, 28, 28)' : getColorRgb(normColor),
          getTaxelStroke(t, mag, 0.05, '#FF5020', '#343C4C'),
          1
        );

        const yMid = (y0 + y1) * 0.5;
        const zMid = (z0 + z1) * 0.5;
        const center2D = p3(innerFaceX, yMid, zMid);

        ctx.fillStyle = '#EEF1F6';
        ctx.beginPath();
        ctx.arc(center2D.x, center2D.y, dotR, 0, Math.PI * 2);
        ctx.fill();

        if (mag > 0.02 && !t.readFail) {
          const tip2D = p3(innerFaceX, yMid + t.dx * vecScale * dirSign, zMid + t.dy * vecScale);
          drawInkArrow(ctx, center2D, tip2D, { color: '#FFFFFF', width: 1.7, head: 5.2 });
        }
      }
    }

    drawFingertipBlock(-1, lPad);
    drawFingertipBlock(1, rPad);

    const slipY = Math.max(-0.52, Math.min(0.52, state.objectPosX * 0.38));
    const slipZ = Math.max(-0.46, Math.min(0.46, state.objectPosY * 0.32));

    const bx0 = -0.36,
      bx1 = 0.36;
    const by0 = -0.38 + slipY,
      by1 = 0.38 + slipY;
    const bz0 = -0.64 + slipZ,
      bz1 = 0.52 + slipZ;
    const zMid = (bz0 + bz1) * 0.5;

    drawPoly3D(
      [
        [bx0, -0.38, 0.52],
        [bx1, -0.38, 0.52],
        [bx1, 0.38, 0.52],
        [bx0, 0.38, 0.52]
      ],
      'none',
      'rgba(255,255,255,0.13)',
      1,
      [3, 3]
    );
    drawPoly3D(
      [
        [bx0, 0.38, 0.52],
        [bx1, 0.38, 0.52],
        [bx1, 0.38, -0.64],
        [bx0, 0.38, -0.64]
      ],
      'none',
      'rgba(255,255,255,0.13)',
      1,
      [3, 3]
    );

    drawLine3D([-tipInnerX, slipY, zMid], [bx0, slipY, zMid], 'rgba(255,80,32,0.65)', 1.2, [2, 2]);
    drawLine3D([bx1, slipY, zMid], [tipInnerX, slipY, zMid], 'rgba(255,80,32,0.65)', 1.2, [2, 2]);

    drawSymmetricBox3D(
      { x0: bx0, x1: bx1, y0: by0, y1: by1, z0: bz0, z1: bz1 },
      {
        top: 'rgba(48, 55, 70, 0.96)',
        front: 'rgba(30, 35, 45, 0.96)',
        inner: null,
        stroke: '#6E7990'
      },
      1.35
    );

    const netSlipX = lPad.meanDx;
    const netSlipY = (lPad.meanDy + rPad.meanDy) * 0.5;

    if (state.camPitch < 82) {
      drawLine3D([bx0, by1, zMid], [bx1, by1, zMid], 'rgba(255, 255, 255, 0.16)', 1, [2, 2]);
      drawLine3D([0, by1, bz0], [0, by1, bz1], 'rgba(255, 255, 255, 0.16)', 1, [2, 2]);
      const comFront2D = p3(0, by1, zMid);
      ctx.fillStyle = '#EEF1F6';
      ctx.beginPath();
      ctx.arc(comFront2D.x, comFront2D.y, 2.8, 0, Math.PI * 2);
      ctx.fill();
      if (Math.abs(netSlipY) > 0.02) {
        const vertTip2D = p3(0, by1, zMid + netSlipY * 0.28);
        drawInkArrow(ctx, comFront2D, vertTip2D, { color: '#FF5020', width: 2.6, head: 8 });
      }
    }

    if (state.camPitch > 8) {
      drawLine3D([bx0, slipY, bz1], [bx1, slipY, bz1], 'rgba(255, 255, 255, 0.16)', 1, [2, 2]);
      drawLine3D([0, by0, bz1], [0, by1, bz1], 'rgba(255, 255, 255, 0.16)', 1, [2, 2]);
      const comTop2D = p3(0, slipY, bz1);
      ctx.fillStyle = '#EEF1F6';
      ctx.beginPath();
      ctx.arc(comTop2D.x, comTop2D.y, 2.8, 0, Math.PI * 2);
      ctx.fill();
      if (Math.abs(netSlipX) > 0.02) {
        const depthTip2D = p3(0, slipY + netSlipX * 0.34, bz1);
        drawInkArrow(ctx, comTop2D, depthTip2D, { color: '#FF5020', width: 2.6, head: 8 });
      }
    }
  }

  // ==================== DUAL-WAVEFORM TREND TRACE (SHEAR cnt + GRIP FORCE %) ====================
  function renderTrendChart() {
    const canvas = dom.canvasTrend;
    if (!canvas) return;
    const { ctx, W, H } = getNativeHiDPICtx(canvas);
    const baseY = H - 5;

    ctx.fillStyle = '#090B0E';
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = '#161920';
    ctx.lineWidth = 1;
    ctx.beginPath();
    const y1 = Math.round(H * 0.35);
    const y2 = Math.round(H * 0.7);
    ctx.moveTo(0, y1);
    ctx.lineTo(W, y1);
    ctx.moveTo(0, y2);
    ctx.lineTo(W, y2);
    ctx.stroke();

    const shearArr = state.history.shearMag;
    const gripArr = state.history.gripPct;
    const len = shearArr.length;
    const head = state.history.head;

    // 1. Grip Force (%) Step Curve
    if (!state.serial.connected) {
      ctx.beginPath();
      for (let i = 0; i < len; i++) {
        const gPct = gripArr[(head + i) % len];
        const x = (i / (len - 1)) * W;
        const y = Math.max(4, Math.min(baseY, baseY - (gPct / 100) * (baseY - 6)));
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = 'rgba(210, 218, 230, 0.72)';
      ctx.lineWidth = 1.25;
      ctx.stroke();
    }

    // 2. Shear Displacement (cnt) Waveform
    ctx.beginPath();
    for (let i = 0; i < len; i++) {
      const val = shearArr[(head + i) % len];
      const x = (i / (len - 1)) * W;
      const y = Math.max(4, Math.min(baseY, baseY - val * 14));
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#FF5020';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.lineTo(W, baseY);
    ctx.lineTo(0, baseY);
    ctx.closePath();
    ctx.fillStyle = 'rgba(255, 80, 32, 0.12)';
    ctx.fill();
  }

  function setTextIfChanged(el, text) {
    if (el && el._lastText !== text) {
      el._lastText = text;
      el.textContent = text;
    }
  }

  function updateGripperReadouts() {
    const lPad = pads.left_finger;
    const rPad = pads.right_finger;
    if (lPad && rPad) {
      setTextIfChanged(dom.leftMagVal, state.serial.connected && !state.serial.validFrameCount ? 'WAITING' : `${lPad.peakCounts} cnt`);
      setTextIfChanged(dom.rightMagVal, state.serial.connected ? 'N/A' : `${rPad.peakCounts} cnt`);
      const totalCounts = Math.round((lPad.peakCounts + rPad.peakCounts) * 0.5);
      setTextIfChanged(dom.strokeLabel, state.serial.connected ? 'SENSOR ONLY' : `${totalCounts} cnt`);
      setTextIfChanged(dom.mmValShear, `${Math.max(lPad.peakCounts, rPad.peakCounts)} cnt`);
    }

    // Slip & Grip Readouts
    if (dom.slipStateBadge) {
      setTextIfChanged(dom.slipStateBadge, state.slipState);
      let cls = 'slip-badge slip';
      if (state.eStop) cls = 'slip-badge estop';
      else if (state.slipState === 'STABLE' || state.slipState === 'SENSOR ONLY') cls = 'slip-badge stable';
      if (dom.slipStateBadge.className !== cls) dom.slipStateBadge.className = cls;
    }
    setTextIfChanged(dom.gripForceVal, state.serial.connected ? 'N/A' : `${state.gripForcePct}%`);
  }

  function updateHandReadouts() {
    let maxHandCounts = 0;
    for (const id of HAND_PADS) {
      const p = pads[id];
      if (!p) continue;
      if (p.peakCounts > maxHandCounts) maxHandCounts = p.peakCounts;

      setTextIfChanged(dom.handVals[id], `${p.peakCounts} cnt`);

      const zone = dom.orcaZones[id];
      if (zone) {
        const t = Math.min(1, p.peakMag / 3);
        const fillStr = t > 0.05 ? getColorRgb(t) : '#181B22';
        if (zone._lastFill !== fillStr) {
          zone._lastFill = fillStr;
          zone.setAttribute('fill', fillStr);
        }
      }
    }
    setTextIfChanged(dom.handPeakTotal, `${maxHandCounts} cnt`);
    setTextIfChanged(dom.mmValShear, `${maxHandCounts} cnt`);
  }

  function updateReadoutsAndTwin() {
    if (state.hwMode === 'gripper') updateGripperReadouts();
    else updateHandReadouts();
    // Multimodal Bus Slots
    const mm = state.multimodal;
    if (mm.pressure !== null) {
      setTextIfChanged(dom.mmValPressure, `${Number(mm.pressure).toFixed(1)} kPa`);
      dom.mmSlotPressure?.classList.add('active');
    } else {
      setTextIfChanged(dom.mmValPressure, '-- kPa');
      dom.mmSlotPressure?.classList.remove('active');
    }
    if (mm.vibration !== null) {
      setTextIfChanged(dom.mmValVibration, `${Math.round(mm.vibration)} Hz`);
      dom.mmSlotVibration?.classList.add('active');
    } else {
      setTextIfChanged(dom.mmValVibration, '-- Hz');
      dom.mmSlotVibration?.classList.remove('active');
    }
    if (mm.temp !== null) {
      setTextIfChanged(dom.mmValTemp, `${Number(mm.temp).toFixed(1)} °C`);
      dom.mmSlotTemp?.classList.add('active');
    } else {
      setTextIfChanged(dom.mmValTemp, '-- °C');
      dom.mmSlotTemp?.classList.remove('active');
    }

    if (state.logger.recording) {
      setTextIfChanged(dom.recCountLabel, `${String(state.logger.buffer.length).padStart(4, '0')}f`);
    }
  }

  // ==================== DOM CACHE & INTERACTION ====================
  function initDOMCache() {
    dom.headerArrayBadge = document.getElementById('headerArrayBadge');
    dom.leftPadTitle = document.getElementById('leftPadTitle');
    dom.rightPadTitle = document.getElementById('rightPadTitle');
    dom.palmPadTitle = document.getElementById('palmPadTitle');
    dom.leftMagVal = document.getElementById('leftMagVal');
    dom.rightMagVal = document.getElementById('rightMagVal');
    dom.strokeLabel = document.getElementById('strokeLabel');
    dom.handPeakTotal = document.getElementById('handPeakTotal');

    dom.btnQuickSerial = document.getElementById('btnQuickSerial');
    dom.serialStatusText = document.getElementById('serialStatusText');
    dom.btnSerialConnect = document.getElementById('btnSerialConnect');
    dom.lastTxCmdLabel = document.getElementById('lastTxCmdLabel');

    dom.slipStateBadge = document.getElementById('slipStateBadge');
    dom.gripForceVal = document.getElementById('gripForceVal');
    dom.btnEStop = document.getElementById('btnEStop');

    dom.mmValShear = document.getElementById('mmValShear');
    dom.mmValPressure = document.getElementById('mmValPressure');
    dom.mmValVibration = document.getElementById('mmValVibration');
    dom.mmValTemp = document.getElementById('mmValTemp');
    dom.mmSlotPressure = document.getElementById('mmSlotPressure');
    dom.mmSlotVibration = document.getElementById('mmSlotVibration');
    dom.mmSlotTemp = document.getElementById('mmSlotTemp');

    dom.btnRecToggle = document.getElementById('btnRecToggle');
    dom.recCountLabel = document.getElementById('recCountLabel');
    dom.btnPlayToggle = document.getElementById('btnPlayToggle');
    dom.sliderPlayback = document.getElementById('sliderPlayback');
    dom.btnExportCsv = document.getElementById('btnExportCsv');
    dom.btnImportCsv = document.getElementById('btnImportCsv');
    dom.fileImportCsv = document.getElementById('fileImportCsv');

    dom.canvasLeft = document.getElementById('canvasLeft');
    dom.canvasRight = document.getElementById('canvasRight');
    dom.canvasCenter3D = document.getElementById('canvasCenter3D');
    dom.canvasTrend = document.getElementById('canvasTrend');

    dom.handCanvases = {};
    dom.handVals = {};
    dom.orcaZones = {};
    dom.handCards = {};

    HAND_PADS.forEach((id) => {
      dom.handCanvases[id] = document.getElementById(`canvas_${id}`);
      dom.handVals[id] = document.getElementById(`val_${id}`);
      dom.orcaZones[id] = document.querySelector(`.orca-zone[data-pad="${id}"]`);
      dom.handCards[id] = document.querySelector(`.hand-pad-card[data-pad-card="${id}"]`);
    });
  }

  function highlightHandZone(activeId) {
    HAND_PADS.forEach((id) => {
      const on = id === activeId;
      if (dom.orcaZones[id]) dom.orcaZones[id].classList.toggle('is-highlighted', on);
      if (dom.handCards[id]) dom.handCards[id].classList.toggle('is-highlighted', on);
    });
  }

  function bindCanvasDrag() {
    const map = [
      { el: dom.canvasLeft, padId: 'left_finger' },
      { el: dom.canvasRight, padId: 'right_finger' },
      { el: dom.canvasCenter3D, padId: 'both_object' },
      ...HAND_PADS.map((id) => ({ el: dom.handCanvases[id], padId: id })),
      ...HAND_PADS.map((id) => ({ el: dom.orcaZones[id], padId: id }))
    ];

    map.forEach(bindPadPointer);
    HAND_PADS.forEach(bindHandHover);
  }

  function bindPadPointer({ el, padId }) {
    if (!el) return;

    el.addEventListener('pointerdown', (e) => {
      if (state.serial.connected) return;
      if (state.logger.playing) {
        state.logger.playing = false;
        updateLoggerUI();
      }
      el.setPointerCapture(e.pointerId);
      const r = el.getBoundingClientRect();
      const nx = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      const ny = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));

      state.pointer.active = true;
      state.pointer.padId = padId;
      state.pointer.curX = nx;
      state.pointer.curY = ny;
      state.pointer.lastX = nx;
      state.pointer.lastY = ny;
      state.pointer.deltaX = 0;
      state.pointer.deltaY = 0;
      if (HAND_PADS.includes(padId)) highlightHandZone(padId);
      markDirty(4);
    });

    el.addEventListener('pointermove', (e) => {
      if (state.serial.connected) return;
      if (!state.pointer.active || state.pointer.padId !== padId) return;
      const r = el.getBoundingClientRect();
      state.pointer.curX = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      state.pointer.curY = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
      markDirty(4);
    });

    const stop = () => {
      if (state.pointer.padId === padId) {
        state.pointer.active = false;
        state.pointer.deltaX = 0;
        state.pointer.deltaY = 0;
        markDirty(6);
      }
    };
    el.addEventListener('pointerup', stop);
    el.addEventListener('pointercancel', stop);
  }

  function bindHandHover(id) {
    for (const node of [dom.orcaZones[id], dom.handCards[id]]) {
      if (!node) continue;
      node.addEventListener('pointerenter', () => highlightHandZone(id));
      node.addEventListener('pointerleave', () => {
        if (!state.pointer.active) highlightHandZone(null);
      });
    }
  }

  function tare() {
    if (state.serial.connected) return;
    state.pointer.active = false;
    state.pointer.deltaX = 0;
    state.pointer.deltaY = 0;
    state.simReadFail = false;
    state.eStop = false;
    state.baseGripForcePct = 25;
    state.gripForcePct = 25;
    state.slipState = 'STABLE';
    dom.btnEStop?.classList.remove('active');
    const chkSimReadFail = document.getElementById('chkSimReadFail');
    if (chkSimReadFail) chkSimReadFail.checked = false;
    PAD_IDS.forEach((id) => {
      pads[id].taxels.forEach((t) => {
        t.dx = 0;
        t.dy = 0;
        t.countsDx = 0;
        t.countsDy = 0;
        t.readFail = false;
        t.failStreak = 0;
        t.manualLockUntil = 0;
      });
    });
    globalThis.TactileBridge.sendActuatorCommand('TARE');
    markDirty(6);
  }

  function selectGridResolution(btn) {
    if (state.serial.connected) return;
    for (const option of document.querySelectorAll('#resSelectGroup .seg-opt')) {
      option.classList.remove('active');
    }
    btn.classList.add('active');
    rebuildPads(Number.parseInt(btn.dataset.res, 10));
  }

  async function importLoggerFile(event) {
    if (state.serial.connected) {
      event.target.value = '';
      return;
    }
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      importLoggerCSV(await file.text());
    } catch (error) {
      reportOperationError('logger file import failed', error);
    } finally {
      event.target.value = '';
    }
  }

  function bindUI() {
    const setHw = (hw) => {
      if (state.serial.connected) return;
      state.hwMode = hw;
      document.getElementById('tabGripper').classList.toggle('active', hw === 'gripper');
      document.getElementById('tabHand').classList.toggle('active', hw === 'hand');
      document.getElementById('workspaceGripper').classList.toggle('hidden', hw !== 'gripper');
      document.getElementById('workspaceHand').classList.toggle('hidden', hw !== 'hand');
      markDirty(6);
    };
    document.getElementById('tabGripper').addEventListener('click', () => setHw('gripper'));
    document.getElementById('tabHand').addEventListener('click', () => setHw('hand'));

    const dlg = document.getElementById('configModal');
    document.getElementById('btnOpenConfig').addEventListener('click', () => dlg.showModal());
    document.getElementById('btnQuickSerial')?.addEventListener('click', () => dlg.showModal());
    document.getElementById('btnCloseCfg').addEventListener('click', () => dlg.close());

    if (!('closedBy' in HTMLDialogElement.prototype)) {
      dlg.addEventListener('click', (event) => {
        if (event.target !== dlg) return;
        const rect = dlg.getBoundingClientRect();
        const inside =
          rect.top <= event.clientY &&
          event.clientY <= rect.top + rect.height &&
          rect.left <= event.clientX &&
          event.clientX <= rect.left + rect.width;
        if (!inside) dlg.close();
      });
    }

    // WebSerial Connect / Disconnect button
    dom.btnSerialConnect?.addEventListener('click', async () => {
      if (state.serial.connected) {
        await globalThis.TactileBridge.disconnectSerial();
      } else {
        const baud = Number.parseInt(document.getElementById('selectBaudRate')?.value || '921600', 10);
        await globalThis.TactileBridge.connectSerial(baud);
      }
    });

    // Slip Threshold Slider
    const sliderSlipThresh = document.getElementById('sliderSlipThresh');
    const valSlipThresh = document.getElementById('valSlipThresh');
    if (sliderSlipThresh && valSlipThresh) {
      sliderSlipThresh.addEventListener('input', (e) => {
        const threshold = Number.parseInt(e.target.value, 10);
        configureSensorFilter({ enterThreshold: threshold, exitThreshold: Math.min(threshold, Math.round(threshold * 0.6)) });
        valSlipThresh.textContent = `${state.slipThreshold} cnt`;
        markDirty(4);
      });
    }

    document.getElementById('chkSensorFilter')?.addEventListener('change', (event) => {
      configureSensorFilter({ enabled: event.target.checked });
    });
    document.getElementById('btnCalibrateNoise')?.addEventListener('click', startSensorNoiseCalibration);

    // Auto-Grip & Manual Grip Force Stepper
    document.getElementById('chkAutoGrip')?.addEventListener('change', (e) => {
      if (state.serial.connected) return;
      state.autoGrip = e.target.checked;
      markDirty(4);
    });
    document.getElementById('btnGripDec')?.addEventListener('click', () => {
      if (state.serial.connected || state.eStop) return;
      state.gripForcePct = Math.max(0, state.gripForcePct - 5);
      state.baseGripForcePct = state.gripForcePct;
      globalThis.TactileBridge.sendActuatorCommand(`GRIP:${state.gripForcePct}`);
      markDirty(4);
    });
    document.getElementById('btnGripInc')?.addEventListener('click', () => {
      if (state.serial.connected || state.eStop) return;
      state.gripForcePct = Math.min(100, state.gripForcePct + 5);
      state.baseGripForcePct = state.gripForcePct;
      globalThis.TactileBridge.sendActuatorCommand(`GRIP:${state.gripForcePct}`);
      markDirty(4);
    });

    // E-STOP Safety Cut-off
    dom.btnEStop?.addEventListener('click', () => {
      if (state.serial.connected) return;
      state.eStop = !state.eStop;
      dom.btnEStop.classList.toggle('active', state.eStop);
      if (state.eStop) {
        state.gripForcePct = 0;
        state.slipState = 'E-STOP';
        globalThis.TactileBridge.sendActuatorCommand('ESTOP');
        triggerAlertBeep(440, 140);
      } else {
        state.baseGripForcePct = 25;
        state.gripForcePct = 25;
        state.slipState = 'STABLE';
        globalThis.TactileBridge.sendActuatorCommand('GRIP:25');
      }
      markDirty(6);
    });

    // Data Logger & Playback Controls
    dom.btnRecToggle?.addEventListener('click', () => {
      if (state.serial.connected) return;
      state.logger.playing = false;
      state.logger.recording = !state.logger.recording;
      if (state.logger.recording) {
        state.logger.buffer = [];
        state.logger.playIndex = 0;
      }
      updateLoggerUI();
      markDirty(4);
    });

    dom.btnPlayToggle?.addEventListener('click', () => {
      if (state.serial.connected) return;
      if (!state.logger.buffer.length) return;
      state.logger.recording = false;
      state.logger.playing = !state.logger.playing;
      updateLoggerUI();
      markDirty(4);
    });

    dom.sliderPlayback?.addEventListener('input', (e) => {
      if (state.serial.connected) return;
      if (!state.logger.buffer.length) return;
      state.logger.playing = false;
      state.logger.playIndex = Number.parseInt(e.target.value, 10) || 0;
      applyPlaybackFrame(state.logger.buffer[state.logger.playIndex]);
      updateLoggerUI();
      markDirty(4);
    });

    dom.btnExportCsv?.addEventListener('click', exportLoggerCSV);
    dom.btnImportCsv?.addEventListener('click', () => {
      if (!state.serial.connected) dom.fileImportCsv?.click();
    });
    dom.fileImportCsv?.addEventListener('change', importLoggerFile);

    const btnApplyCsv = document.getElementById('btnApplyCsv');
    const csvInputLine = document.getElementById('csvInputLine');
    if (btnApplyCsv && csvInputLine) {
      btnApplyCsv.addEventListener('click', () => {
        globalThis.ingestArduinoCSV(csvInputLine.value, 'left_finger');
      });
    }

    const chkSimReadFail = document.getElementById('chkSimReadFail');
    if (chkSimReadFail) {
      chkSimReadFail.addEventListener('change', (e) => {
        if (state.serial.connected) return;
        state.simReadFail = e.target.checked;
        markDirty(6);
      });
    }

    const sliderCamPitch = document.getElementById('sliderCamPitch');
    if (sliderCamPitch) {
      sliderCamPitch.addEventListener('input', (e) => {
        state.camPitch = Number.parseFloat(e.target.value);
        markDirty(4);
      });
    }

    document.getElementById('chkCoupledJaws').addEventListener('change', (e) => {
      if (state.serial.connected) return;
      state.coupledJaws = e.target.checked;
      markDirty(4);
    });
    document.getElementById('chkHoldForce').addEventListener('change', (e) => {
      if (state.serial.connected) return;
      state.holdForce = e.target.checked;
      markDirty(4);
    });
    document.getElementById('chkSoundAlert')?.addEventListener('change', (e) => {
      state.soundAlert = e.target.checked;
      if (state.soundAlert) triggerAlertBeep(880, 40);
    });
    document.getElementById('chkArrows').addEventListener('change', (e) => {
      state.showArrows = e.target.checked;
      markDirty(4);
    });
    document.getElementById('chkNodes').addEventListener('change', (e) => {
      state.showNodes = e.target.checked;
      markDirty(4);
    });

    document.getElementById('btnTare').addEventListener('click', tare);
    globalThis.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && document.activeElement.tagName !== 'INPUT') {
        e.preventDefault();
        tare();
      }
    });

    for (const btn of document.querySelectorAll('#resSelectGroup .seg-opt')) {
      btn.addEventListener('click', () => selectGridResolution(btn));
    }

    document.getElementById('selectColormap').addEventListener('change', (e) => {
      state.colormap = e.target.value;
      markDirty(6);
    });

    globalThis.addEventListener('resize', () => markDirty(6));

    // Hover description overlay
    const hoverOverlay = document.getElementById('hoverOverlay');
    const hoverOverlayTitle = document.getElementById('hoTitle');
    const hoverOverlayDesc = document.getElementById('hoDesc');

    if (hoverOverlay && hoverOverlayTitle && hoverOverlayDesc) {
      let activeTipEl = null;

      const positionOverlay = (targetEl) => {
        const rect = targetEl.getBoundingClientRect();
        const ow = hoverOverlay.offsetWidth || 340;
        const oh = hoverOverlay.offsetHeight || 96;
        let left = rect.left + rect.width * 0.5 - ow * 0.5;
        left = Math.max(12, Math.min(globalThis.innerWidth - ow - 12, left));
        let top = rect.bottom + 10;
        if (top + oh + 12 > globalThis.innerHeight) {
          top = Math.max(12, rect.top - oh - 10);
        }
        hoverOverlay.style.left = `${Math.round(left)}px`;
        hoverOverlay.style.top = `${Math.round(top)}px`;
      };

      document.addEventListener('mouseover', (e) => {
        const tipEl = e.target.closest('[data-tip-title]');
        if (!tipEl) return;
        activeTipEl = tipEl;
        const parentDlg = tipEl.closest('dialog');
        if (parentDlg && hoverOverlay.parentElement !== parentDlg) {
          parentDlg.appendChild(hoverOverlay);
        } else if (!parentDlg && hoverOverlay.parentElement !== document.body) {
          document.body.appendChild(hoverOverlay);
        }
        hoverOverlayTitle.textContent = tipEl.dataset.tipTitle || '';
        hoverOverlayDesc.textContent = tipEl.dataset.tipDesc || '';
        hoverOverlay.classList.remove('hidden');
        positionOverlay(tipEl);
      });

      document.addEventListener('mouseout', (e) => {
        if (!activeTipEl) return;
        const related = e.relatedTarget?.closest('[data-tip-title]');
        if (related !== activeTipEl) {
          activeTipEl = null;
          hoverOverlay.classList.add('hidden');
        }
      });
    }
  }

  // ==================== MAIN LOOP ====================
  function loop() {
    stepPhysics();

    if (state.dirtyFrames > 0) {
      state.dirtyFrames--;

      if (state.hwMode === 'gripper') {
        renderHeatmap(dom.canvasLeft, pads['left_finger']);
        renderHeatmap(dom.canvasRight, pads['right_finger']);
        renderCenter3DCutaway();
        renderTrendChart();
      } else {
        for (const id of HAND_PADS) {
          renderHeatmap(dom.handCanvases[id], pads[id]);
        }
      }

      updateReadoutsAndTwin();
    }

    requestAnimationFrame(loop);
  }

  globalThis.addEventListener('DOMContentLoaded', () => {
    initDOMCache();
    initColormaps();
    rebuildPads(2);
    bindCanvasDrag();
    bindUI();
    updateLoggerUI();
    updateSensorDiagnosticsUI();
    requestAnimationFrame(loop);
  });
})();
