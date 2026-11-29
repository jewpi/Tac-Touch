const RAW_RANGES = {
  dx: [-2048, 2047], dy: [-2048, 2047],
  frame_avg: [0, 255], shutter: [0, 255], iqa: [0, 255]
}
const EXPECTED_CHANNEL_KEYS = ['channel_id', ...Object.keys(RAW_RANGES), 'read_ok', 'suspect_fail', 'quality_state']
const CONTEXT_KEYS = ['source', 'session', 'seq', 'tHostUs', 'msgVer', 'layout']
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isInteger = (value, min = 0, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max
const isSource = (value) => typeof value === 'string' && /^sensor:[a-z0-9_-]+$/.test(value)
const isSession = (value) => typeof value === 'string' && value.trim().length > 0
const shape = (value) => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value

function setupObject(value, keys, name) {
  if (!isRecord(value)) throw new Error(`${name} must be an object`)
  const unknown = Object.keys(value).filter((key) => !keys.includes(key))
  if (unknown.length) throw new Error(`Unknown ${name} fields: ${unknown.join(', ')}`)
}

function suspectTuple(channel) {
  return channel.dx === 0 && channel.dy === 0 && channel.frame_avg === 0 && channel.shutter === 0 && channel.iqa === 255
}

function validateSetup(expected, context) {
  setupObject(expected, ['t_device_ms', 'channels'], 'expectedFrame')
  if (!isInteger(expected.t_device_ms, 0, 0xffffffff)) throw new Error('expectedFrame.t_device_ms must be uint32')
  if (!Array.isArray(expected.channels) || expected.channels.length < 1 || expected.channels.length > 8) {
    throw new Error('expectedFrame.channels must contain 1 to 8 channels')
  }
  const ids = new Set()
  for (const channel of expected.channels) {
    setupObject(channel, EXPECTED_CHANNEL_KEYS, 'expected channel')
    if (!isInteger(channel.channel_id, 0, 7) || ids.has(channel.channel_id)) throw new Error('Expected channel IDs must be unique integers from 0 to 7')
    ids.add(channel.channel_id)
    for (const [field, [min, max]] of Object.entries(RAW_RANGES)) {
      if (!isInteger(channel[field], min, max)) throw new Error(`Expected ${field} is outside its raw CSV range`)
    }
    if (channel.read_ok !== null || channel.suspect_fail !== suspectTuple(channel) || channel.quality_state !== 'not_evaluated') {
      throw new Error('Expected CSV state must preserve unknown read status, the five-field suspect tuple and unevaluated quality')
    }
  }
  setupObject(context, CONTEXT_KEYS, 'context')
  if (!isSource(context.source)) throw new Error('context.source must be sensor:<device_key>')
  if (context.session !== undefined && !isSession(context.session)) throw new Error('context.session must be a nonempty string')
  if (context.seq !== undefined && !isInteger(context.seq)) throw new Error('context.seq must be a nonnegative safe integer')
  if (context.tHostUs !== undefined && !isInteger(context.tHostUs)) throw new Error('context.tHostUs must be a nonnegative safe integer')
  if (context.msgVer !== undefined && context.msgVer !== '0.1') throw new Error('Only the existing msg_ver 0.1 contract is supported')
  const layout = new Map()
  if (context.layout !== undefined) {
    if (!Array.isArray(context.layout)) throw new Error('context.layout must be an array of agreed channel signs')
    for (const entry of context.layout) {
      setupObject(entry, ['channel_id', 'x_sign', 'y_sign'], 'layout entry')
      if (!ids.has(entry.channel_id) || layout.has(entry.channel_id) || ![-1, 1].includes(entry.x_sign) || ![-1, 1].includes(entry.y_sign)) {
        throw new Error('Layout needs unique expected channel IDs and agreed signs of 1 or -1')
      }
      layout.set(entry.channel_id, entry)
    }
  }
  return layout
}

// Keep diagnostics JSON-safe even when a malformed in-memory product output
// contains undefined, NaN, bigint or an object where a scalar was required.
function observation(value) {
  if (value === undefined) return null
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'number' || typeof value === 'bigint') return { type: typeof value, value: String(value) }
  return { type: Array.isArray(value) ? 'array' : typeof value }
}

/** Compare an existing product message; never creates a sensor/frame or parses CSV. */
export function compareSensorFrame(expectedFrame, actualMessage, context = {}) {
  const layout = validateSetup(expectedFrame, context)
  const assertions = []
  const check = (id, valid, path, expected, actual, reason = 'value_mismatch', channelId) => {
    const entry = { id, status: valid ? 'pass' : 'fail', path, expected: observation(expected), actual: observation(actual) }
    if (channelId !== undefined) entry.channelId = channelId
    if (!valid) entry.reason = actual === undefined ? 'missing_field' : reason
    assertions.push(entry)
  }
  const skip = (id, path, reason, channelId) => {
    const entry = { id, status: 'skip', path, reason }
    if (channelId !== undefined) entry.channelId = channelId
    assertions.push(entry)
  }
  const equal = (id, actual, expected, path = id, channelId) => check(id, actual === expected, path, expected, actual, 'value_mismatch', channelId)
  const integer = (id, actual, min, max, path = id, channelId) => check(id, isInteger(actual, min, max), path, `integer:${min}..${max}`, actual, 'invalid_integer_range', channelId)
  const raw = (id, actual, expected, min, max, path, channelId) => {
    check(id, isInteger(actual, min, max) && actual === expected, path, expected, actual,
      isInteger(actual, min, max) ? 'value_mismatch' : 'invalid_integer_range', channelId)
  }

  check('envelope.object', isRecord(actualMessage), '$', 'object', shape(actualMessage), 'invalid_structure')
  const message = isRecord(actualMessage) ? actualMessage : {}
  equal('envelope.topic', message.topic, 'sensor/frame', 'topic')
  equal('envelope.source', message.source, context.source, 'source')
  equal('envelope.msg_ver', message.msg_ver, context.msgVer ?? '0.1', 'msg_ver')
  check('envelope.session.format', isSession(message.session), 'session', 'nonempty string', message.session, 'invalid_session')
  integer('envelope.seq.format', message.seq, 0, Number.MAX_SAFE_INTEGER, 'seq')
  integer('envelope.t_host_us.format', message.t_host_us, 0, Number.MAX_SAFE_INTEGER, 't_host_us')
  raw('envelope.t_device_ms', message.t_device_ms, expectedFrame.t_device_ms, 0, 0xffffffff, 't_device_ms')
  for (const [field, key] of [['session', 'session'], ['seq', 'seq'], ['t_host_us', 'tHostUs']]) {
    const id = `envelope.${field}.exact`
    if (context[key] === undefined) skip(id, field, `${field}_expectation_unavailable`)
    else equal(id, message[field], context[key], field)
  }

  check('payload.object', isRecord(message.payload), 'payload', 'object', shape(message.payload), 'invalid_structure')
  const payload = isRecord(message.payload) ? message.payload : {}
  equal('payload.source_profile', payload.source_profile, 'csv', 'payload.source_profile')
  check('channels.array', Array.isArray(payload.channels), 'payload.channels', 'array', shape(payload.channels), 'invalid_structure')
  const channels = Array.isArray(payload.channels) ? payload.channels : []
  equal('channels.count', channels.length, expectedFrame.channels.length, 'payload.channels.length')
  const seen = new Set()
  for (const [index, channel] of channels.entries()) {
    const path = `payload.channels[${index}]`
    check(`channel.${index}.object`, isRecord(channel), path, 'object', shape(channel), 'invalid_structure')
    const id = isRecord(channel) ? channel.channel_id : undefined
    integer(`channel.${index}.id.format`, id, 0, 7, `${path}.channel_id`)
    check(`channel.${index}.id.unique`, isInteger(id, 0, 7) && !seen.has(id), `${path}.channel_id`, 'unique channel_id', id, 'duplicate_or_invalid_channel_id')
    seen.add(id)
  }
  for (const [index, expected] of expectedFrame.channels.entries()) {
    const channel = isRecord(channels[index]) ? channels[index] : {}
    const path = `payload.channels[${index}]`
    const channelId = expected.channel_id
    const prefix = `channel.${index}`
    equal(`${prefix}.id`, channel.channel_id, channelId, `${path}.channel_id`, channelId)
    for (const [field, [min, max]] of Object.entries(RAW_RANGES)) {
      raw(`${prefix}.${field}`, channel[field], expected[field], min, max, `${path}.${field}`, channelId)
    }
    for (const field of ['read_ok', 'suspect_fail', 'quality_state']) {
      equal(`${prefix}.${field}`, channel[field], expected[field], `${path}.${field}`, channelId)
    }
    const signs = layout.get(channelId)
    for (const [field, value, sign] of [['tip_dx', expected.dx, signs?.x_sign], ['tip_dy', expected.dy, signs?.y_sign]]) {
      if (sign === undefined) skip(`${prefix}.${field}`, `${path}.${field}`, 'layout_unconfirmed', channelId)
      else raw(`${prefix}.${field}`, channel[field], value * sign, -2048, 2048, `${path}.${field}`, channelId)
    }
  }
  const summary = {
    passed: assertions.filter((entry) => entry.status === 'pass').length,
    failed: assertions.filter((entry) => entry.status === 'fail').length,
    skipped: assertions.filter((entry) => entry.status === 'skip').length
  }
  return { status: summary.failed ? 'failed' : 'passed', assertions, summary }
}
