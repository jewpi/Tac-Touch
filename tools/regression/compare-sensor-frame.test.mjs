import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareSensorFrame } from './compare-sensor-frame.mjs'

// Independent test literals exercise the comparator, not a product parser/core.
function literalCase() {
  return {
    expected: {
      t_device_ms: 1000,
      channels: [
        { channel_id: 0, dx: 3, dy: -5, frame_avg: 140, shutter: 36, iqa: 120, read_ok: null, suspect_fail: false, quality_state: 'not_evaluated' },
        { channel_id: 1, dx: -2048, dy: 2047, frame_avg: 255, shutter: 0, iqa: 255, read_ok: null, suspect_fail: false, quality_state: 'not_evaluated' }
      ]
    },
    message: {
      topic: 'sensor/frame', source: 'sensor:mcu-a', session: 'literal-session', seq: 73,
      t_host_us: 2500000, t_device_ms: 1000, msg_ver: '0.1',
      payload: {
        source_profile: 'csv',
        channels: [
          { channel_id: 0, dx: 3, dy: -5, tip_dx: 3, tip_dy: 5, frame_avg: 140, shutter: 36, iqa: 120, read_ok: null, suspect_fail: false, quality_state: 'not_evaluated' },
          { channel_id: 1, dx: -2048, dy: 2047, tip_dx: 2048, tip_dy: 2047, frame_avg: 255, shutter: 0, iqa: 255, read_ok: null, suspect_fail: false, quality_state: 'not_evaluated' }
        ]
      }
    },
    context: {
      source: 'sensor:mcu-a', session: 'literal-session', seq: 73, tHostUs: 2500000, msgVer: '0.1',
      layout: [{ channel_id: 0, x_sign: 1, y_sign: -1 }, { channel_id: 1, x_sign: -1, y_sign: 1 }]
    }
  }
}

function run({ expected, message, context }) {
  return compareSensorFrame(expected, message, context)
}

function assertion(result, id) {
  const found = result.assertions.find((entry) => entry.id === id)
  assert.ok(found, `Missing assertion: ${id}`)
  return found
}

test('comparator unit model: independent CSV fields and the existing envelope match without skips', () => {
  const input = literalCase()
  const before = structuredClone(input)
  const result = run(input)
  assert.equal(result.status, 'passed')
  assert.equal(result.summary.failed, 0)
  assert.equal(result.summary.skipped, 0)
  assert.equal(result.summary.passed, result.assertions.length)
  assert.deepEqual(input, before)
  assert.deepEqual(run(input), result)
})

test('comparator unit model: missing exact clock/session/sequence expectations are explicit skips', () => {
  const input = literalCase()
  input.context = { source: 'sensor:mcu-a' }
  const result = run(input)
  assert.equal(result.status, 'passed')
  assert.equal(result.summary.skipped, 7)
  assert.equal(assertion(result, 'envelope.t_host_us.exact').reason, 't_host_us_expectation_unavailable')
  assert.equal(assertion(result, 'envelope.seq.exact').status, 'skip')
  assert.equal(assertion(result, 'envelope.session.exact').status, 'skip')
  assert.equal(assertion(result, 'channel.0.tip_dx').reason, 'layout_unconfirmed')
  assert.equal(assertion(result, 'envelope.t_host_us.format').status, 'pass')
})

for (const [field, replacement] of [
  ['topic', 'gripper/state'], ['source', 'synthetic'], ['session', 'different-session'],
  ['seq', 74], ['t_host_us', 1000], ['t_device_ms', 2500000], ['msg_ver', '1']
]) {
  test(`comparator unit model: incorrect ${field} fails the envelope assertion`, () => {
    const input = literalCase()
    input.message[field] = replacement
    const result = run(input)
    assert.equal(result.status, 'failed')
    assert.ok(result.assertions.some((entry) => entry.status === 'fail' && entry.path === field))
  })
}

test('comparator unit model: the same channel IDs from another sensor source fail', () => {
  const input = literalCase()
  input.message.source = 'sensor:mcu-b'
  const result = run(input)
  assert.equal(assertion(result, 'envelope.source').status, 'fail')
  assert.equal(assertion(result, 'channel.0.id').status, 'pass')
  input.context.source = 'sensor:mcu-b'
  assert.equal(run(input).status, 'passed')
})

test('comparator unit model: unknown exact metadata still requires valid envelope formats', () => {
  for (const [field, value, id] of [
    ['session', '', 'envelope.session.format'], ['session', '  ', 'envelope.session.format'],
    ['session', null, 'envelope.session.format'], ['t_host_us', -1, 'envelope.t_host_us.format'],
    ['t_host_us', '2500000', 'envelope.t_host_us.format'], ['t_host_us', Number.MAX_SAFE_INTEGER + 1, 'envelope.t_host_us.format'],
    ['t_device_ms', -1, 'envelope.t_device_ms'], ['t_device_ms', 0x100000000, 'envelope.t_device_ms'],
    ['t_device_ms', null, 'envelope.t_device_ms']
  ]) {
    const input = literalCase()
    input.context = { source: 'sensor:mcu-a' }
    input.message[field] = value
    const result = run(input)
    assert.equal(result.status, 'failed')
    assert.equal(assertion(result, id).status, 'fail')
  }
})

for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '73', null, undefined, NaN, 1n]) {
  test(`comparator unit model: unsafe or invalid core sequence ${String(value)} fails without serialization errors`, () => {
    const input = literalCase()
    input.context = { source: 'sensor:mcu-a' }
    input.message.seq = value
    const result = run(input)
    assert.equal(result.status, 'failed')
    assert.equal(assertion(result, 'envelope.seq.format').status, 'fail')
    assert.doesNotThrow(() => JSON.stringify(result))
  })
}

for (const [field, value] of [
  ['dx', -2049], ['dy', 2048], ['frame_avg', 256], ['shutter', -1], ['iqa', 120.5], ['dx', '3']
]) {
  test(`comparator unit model: malformed raw ${field} is a range/type failure`, () => {
    const input = literalCase()
    input.message.payload.channels[0][field] = value
    const entry = assertion(run(input), `channel.0.${field}`)
    assert.equal(entry.status, 'fail')
    assert.equal(entry.reason, 'invalid_integer_range')
    assert.equal(entry.channelId, 0)
  })
}

test('comparator unit model: raw value mismatches report the original channel and field', () => {
  const input = literalCase()
  input.message.payload.channels[1].shutter = 1
  const result = run(input)
  assert.equal(result.status, 'failed')
  assert.deepEqual(assertion(result, 'channel.1.shutter'), {
    id: 'channel.1.shutter', status: 'fail', path: 'payload.channels[1].shutter', expected: 0, actual: 1,
    channelId: 1, reason: 'value_mismatch'
  })
})

test('comparator unit model: CSV read_ok stays unknown even for nonsuspect frames', () => {
  const input = literalCase()
  input.message.payload.channels[0].read_ok = true
  assert.equal(assertion(run(input), 'channel.0.read_ok').status, 'fail')
})

test('comparator unit model: IQA 255 alone does not imply failure or accepted quality', () => {
  const input = literalCase()
  assert.equal(assertion(run(input), 'channel.1.suspect_fail').status, 'pass')
  input.message.payload.channels[1].suspect_fail = true
  input.message.payload.channels[1].quality_state = 'low'
  const result = run(input)
  assert.equal(assertion(result, 'channel.1.suspect_fail').status, 'fail')
  assert.equal(assertion(result, 'channel.1.quality_state').status, 'fail')
})

test('comparator unit model: a five-field suspect tuple still has unknown read status', () => {
  const expected = {
    t_device_ms: 7,
    channels: [{ channel_id: 0, dx: 0, dy: 0, frame_avg: 0, shutter: 0, iqa: 255, read_ok: null, suspect_fail: true, quality_state: 'not_evaluated' }]
  }
  const message = {
    topic: 'sensor/frame', source: 'sensor:tuple', session: 's', seq: 0, t_host_us: 0, t_device_ms: 7, msg_ver: '0.1',
    payload: { source_profile: 'csv', channels: [{ channel_id: 0, dx: 0, dy: 0, frame_avg: 0, shutter: 0, iqa: 255, read_ok: null, suspect_fail: true, quality_state: 'not_evaluated' }] }
  }
  assert.equal(compareSensorFrame(expected, message, { source: 'sensor:tuple' }).status, 'passed')
  message.payload.channels[0].read_ok = false
  assert.equal(compareSensorFrame(expected, message, { source: 'sensor:tuple' }).status, 'failed')
})

test('comparator unit model: applying the axis sign twice fails while raw fields remain intact', () => {
  const input = literalCase()
  input.message.payload.channels[1].tip_dx = -2048
  const result = run(input)
  assert.equal(assertion(result, 'channel.1.tip_dx').status, 'fail')
  assert.equal(assertion(result, 'channel.1.dx').status, 'pass')
})

test('comparator unit model: missing agreed transformed fields fail and partial layout stays explicit', () => {
  const input = literalCase()
  delete input.message.payload.channels[0].tip_dy
  input.context.layout = [input.context.layout[0]]
  const result = run(input)
  assert.equal(assertion(result, 'channel.0.tip_dy').reason, 'missing_field')
  assert.equal(assertion(result, 'channel.1.tip_dy').reason, 'layout_unconfirmed')
  assert.equal(result.summary.skipped, 2)
})

test('comparator unit model: changing the payload profile fails', () => {
  const input = literalCase()
  input.message.payload.source_profile = 'ext1'
  assert.equal(assertion(run(input), 'payload.source_profile').status, 'fail')
})

for (const [name, mutate] of [
  ['null message', (input) => { input.message = null }],
  ['missing envelope', (input) => { input.message = {} }],
  ['an output batch', (input) => { input.message = [input.message, input.message] }],
  ['null payload', (input) => { input.message.payload = null }],
  ['missing channels', (input) => { delete input.message.payload.channels }],
  ['null channel', (input) => { input.message.payload.channels[0] = null }],
  ['duplicate channel', (input) => { input.message.payload.channels[1].channel_id = 0 }],
  ['extra channel', (input) => { input.message.payload.channels.push({ channel_id: 2 }) }],
  ['missing channel', (input) => { input.message.payload.channels.pop() }],
  ['reordered channels', (input) => { input.message.payload.channels.reverse() }]
]) {
  test(`comparator unit model: ${name} is a failed comparison rather than a crash`, () => {
    const input = literalCase()
    mutate(input)
    const result = run(input)
    assert.equal(result.status, 'failed')
    assert.ok(result.summary.failed > 0)
    assert.doesNotThrow(() => JSON.stringify(result))
  })
}

for (const [name, mutate] of [
  ['absent source', (input) => { input.context = {} }],
  ['non-sensor source', (input) => { input.context.source = 'synthetic' }],
  ['bad device key', (input) => { input.context.source = 'sensor:MCU 0' }],
  ['empty exact session', (input) => { input.context.session = '' }],
  ['negative exact sequence', (input) => { input.context.seq = -1 }],
  ['unsafe exact clock', (input) => { input.context.tHostUs = Number.MAX_SAFE_INTEGER + 1 }],
  ['unsupported version', (input) => { input.context.msgVer = '2' }],
  ['unagreed sign', (input) => { input.context.layout[0].x_sign = 0 }],
  ['duplicate layout ID', (input) => { input.context.layout.push(input.context.layout[0]) }],
  ['layout outside expected IDs', (input) => { input.context.layout[0].channel_id = 7 }],
  ['null expected frame', (input) => { input.expected = null }],
  ['missing expected device time', (input) => { delete input.expected.t_device_ms }],
  ['too large device time', (input) => { input.expected.t_device_ms = 0x100000000 }],
  ['empty expected channels', (input) => { input.expected.channels = [] }],
  ['duplicate expected IDs', (input) => { input.expected.channels[1].channel_id = 0 }],
  ['invalid expected raw range', (input) => { input.expected.channels[0].dx = -2049 }],
  ['invented expected read success', (input) => { input.expected.channels[0].read_ok = true }],
  ['incoherent expected suspect tuple', (input) => { input.expected.channels[0].suspect_fail = true }],
  ['invented quality policy', (input) => { input.expected.channels[0].quality_state = 'ok' }],
  ['unknown expected key', (input) => { input.expected.topic = 'sensor/frame' }],
  ['unknown context key', (input) => { input.context.atMs = 0 }]
]) {
  test(`comparator setup: ${name} throws a configuration error`, () => {
    const input = literalCase()
    mutate(input)
    assert.throws(() => run(input))
  })
}
