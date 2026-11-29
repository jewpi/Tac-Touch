import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { URL, fileURLToPath } from 'node:url'
import { generateErrorInput } from './generate-error-csv.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const fixtures = join(root, 'tests/fixtures/sensor-csv')
const generator = fileURLToPath(new URL('./generate-error-csv.mjs', import.meta.url))
const configFor = (channelCount) => ({ channelCount, frames: channelCount === 8 ? 11 : 8, startTimeMs: 1000, intervalMs: 10 })
const rawLines = (csv) => csv.split('\n').slice(0, -1)
const rowById = (suite, id) => suite.expected.rows.find((r) => r.id === id)
const fields = ['dx', 'dy', 'frameAvg', 'shutter', 'iqa']

function removeTestTemp(temp) {
  if (dirname(temp) !== resolve(tmpdir()) || !basename(temp).startsWith('error csv-')) {
    throw new Error('Refusing to remove a directory outside the test temporary location')
  }
  rmSync(temp, { recursive: true, force: true })
}

function withTemp(run) {
  const temp = mkdtempSync(join(tmpdir(), 'error csv-'))
  try {
    return run(temp)
  } finally {
    removeTestTemp(temp)
  }
}

function makeSymlink(target, link, context) {
  try { symlinkSync(target, link, 'file'); return true } catch (error) {
    if (!['EPERM', 'ENOSYS', 'EACCES'].includes(error.code)) throw error
    context.skip('File symlinks are unavailable in this environment')
    return false
  }
}

// Literal motion values from the normal-input specification, not from either generator.
const MOTION = {
  1: [[[0, 0]], [[3, 5]], [[-7, -11]], [[13, -17]]],
  4: [
    [[0, 0], [0, 0], [0, 0], [0, 0]],
    [[3, 5], [6, 10], [9, 15], [12, 20]],
    [[-7, -11], [-14, -22], [-21, -33], [-28, -44]],
    [[13, -17], [0, 0], [0, 0], [0, 0]],
    [[0, 0], [26, -34], [0, 0], [0, 0]],
    [[0, 0], [0, 0], [39, -51], [0, 0]],
    [[0, 0], [0, 0], [0, 0], [52, -68]]
  ],
  8: [
    [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0]],
    [[3, 5], [6, 10], [9, 15], [12, 20], [15, 25], [18, 30], [21, 35], [24, 40]],
    [[-7, -11], [-14, -22], [-21, -33], [-28, -44], [-35, -55], [-42, -66], [-49, -77], [-56, -88]],
    [[13, -17], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0]],
    [[0, 0], [26, -34], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0]],
    [[0, 0], [0, 0], [39, -51], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0]],
    [[0, 0], [0, 0], [0, 0], [52, -68], [0, 0], [0, 0], [0, 0], [0, 0]],
    [[0, 0], [0, 0], [0, 0], [0, 0], [65, -85], [0, 0], [0, 0], [0, 0]],
    [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [78, -102], [0, 0], [0, 0]],
    [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [91, -119], [0, 0]],
    [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [104, -136]]
  ]
}

function assertKnownEdits(suite) {
  const { channelCount, frames, startTimeMs, intervalMs } = suite.expected.normalConfig
  const lines = rawLines(suite.csv)
  let dataIndex = 0
  for (const row of suite.expected.rows) {
    if (['header', 'info', 'blank'].includes(row.category)) continue
    const sourceIndex = dataIndex % frames
    const timeMs = startTimeMs + dataIndex++ * intervalMs
    const motion = MOTION[channelCount][sourceIndex % MOTION[channelCount].length]
    const channels = motion.map(([dx, dy], channel) => ({ dx, dy, frameAvg: 140 + channel, shutter: 36 + channel, iqa: 120 + channel, legacyOk: true, read_ok: null, suspect_fail: false, quality_state: 'not_evaluated' }))
    const values = [timeMs, ...channels.flatMap((c) => fields.map((field) => c[field]))]
    const failed = row.id === 'suspect-fail-all' ? Array.from({ length: channelCount }, (_, i) => i) : /^suspect-fail-ch(\d)$/.test(row.id) ? [Number(row.id.at(-1))] : []
    for (const channel of failed) {
      values.splice(1 + channel * 5, 5, 0, 0, 0, 0, 255)
      channels[channel] = { dx: 0, dy: 0, frameAvg: 0, shutter: 0, iqa: 255, legacyOk: false, read_ok: null, suspect_fail: true, quality_state: 'not_evaluated' }
    }
    switch (row.id) {
      case 'near-suspect-fail':
        values.splice(1, 5, 0, 0, 0, 1, 255)
        channels[0] = { dx: 0, dy: 0, frameAvg: 0, shutter: 1, iqa: 255, legacyOk: true, read_ok: null, suspect_fail: false, quality_state: 'not_evaluated' }
        break
      case 'boundary-low':
      case 'boundary-high': {
        const [dx, dy, quality] = row.id === 'boundary-low' ? [-2048, 2047, 0] : [2047, -2048, 255]
        for (let channel = 0; channel < channelCount; channel++) {
          values.splice(1 + channel * 5, 5, dx, dy, quality, quality, quality)
          channels[channel] = { dx, dy, frameAvg: quality, shutter: quality, iqa: quality, legacyOk: true, read_ok: null, suspect_fail: false, quality_state: 'not_evaluated' }
        }
        break
      }
      case 'missing-column': values.pop(); break
      case 'extra-column': values.push(999); break
      case 'nonnumeric-channel': values[1 + (channelCount - 1) * 5] = 'abc'; break
      case 'nonnumeric-time': values[0] = 'abc'; break
      case 'empty-field': values[1] = ''; break
      case 'header-width-2ch':
      case 'header-width-3ch': {
        const count = row.id === 'header-width-2ch' ? 2 : 3
        const first = values.slice(1, 6)
        if (count < channelCount) values.length = 1 + count * 5
        else for (let channel = channelCount; channel < count; channel++) values.push(...first)
        break
      }
    }
    assert.equal(row.sourceFrameIndex, sourceIndex)
    assert.equal(lines[row.lineNumber - 1], values.join(','), row.id)
    if (row.expected?.type === 'frame') {
      assert.deepEqual(row.expected.frame, { timeMs, channels }, row.id)
      assert.deepEqual(row.suspectFailChannels, failed, row.id)
    }
  }
}

for (const channelCount of [1, 4, 8]) {
  describe(`${channelCount}-channel error fixtures`, () => {
    const suite = generateErrorInput(configFor(channelCount))
    const lines = rawLines(suite.csv)

    it('reproduces committed CSV and JSON bytes with the normal input settings', () => {
      const config = JSON.parse(readFileSync(join(fixtures, `normal-${channelCount}ch.config.json`), 'utf8'))
      const regenerated = generateErrorInput(config)
      assert.equal(regenerated.csv, readFileSync(join(fixtures, `errors-${channelCount}ch.csv`), 'utf8'))
      assert.equal(JSON.stringify(regenerated.expected, null, 2) + '\n', readFileSync(join(fixtures, `errors-${channelCount}ch.expected.json`), 'utf8'))
      assert.deepEqual(regenerated, generateErrorInput(config))
    })

    it('numbers headers, descriptions and internal blank lines without dropping them', () => {
      assert.equal(lines.length, channelCount === 1 ? 25 : 25 + 2 * channelCount)
      assert.equal(new Set(suite.expected.rows.map((r) => r.id)).size, lines.length)
      assert.deepEqual(suite.expected.rows.map((r) => r.lineNumber), Array.from({ length: lines.length }, (_, i) => i + 1))
      assert.equal(lines[0].split(',').length, 1 + channelCount * 5)
      const headers = {
        1: 'time_ms,dx,dy,frame_avg,shutter,iqa',
        4: 'time_ms,ch0_dx,ch0_dy,ch0_frame_avg,ch0_shutter,ch0_iqa,ch1_dx,ch1_dy,ch1_frame_avg,ch1_shutter,ch1_iqa,ch2_dx,ch2_dy,ch2_frame_avg,ch2_shutter,ch2_iqa,ch3_dx,ch3_dy,ch3_frame_avg,ch3_shutter,ch3_iqa',
        8: 'time_ms,ch0_dx,ch0_dy,ch0_frame_avg,ch0_shutter,ch0_iqa,ch1_dx,ch1_dy,ch1_frame_avg,ch1_shutter,ch1_iqa,ch2_dx,ch2_dy,ch2_frame_avg,ch2_shutter,ch2_iqa,ch3_dx,ch3_dy,ch3_frame_avg,ch3_shutter,ch3_iqa,ch4_dx,ch4_dy,ch4_frame_avg,ch4_shutter,ch4_iqa,ch5_dx,ch5_dy,ch5_frame_avg,ch5_shutter,ch5_iqa,ch6_dx,ch6_dy,ch6_frame_avg,ch6_shutter,ch6_iqa,ch7_dx,ch7_dy,ch7_frame_avg,ch7_shutter,ch7_iqa'
      }
      const expectedHeader = headers[channelCount]
      assert.equal(lines[0], expectedHeader)
      assert.deepEqual(rowById(suite, 'header').expected, { type: 'ignored' })
      assert.equal(lines[1], `# synthetic error suite; channel_count=${channelCount}`)
      assert.deepEqual(rowById(suite, 'description').expected, { type: 'info', text: `synthetic error suite; channel_count=${channelCount}` })
      assert.equal(lines[3], '')
      assert.deepEqual(rowById(suite, 'blank').expected, { type: 'ignored' })
      assert.equal(suite.csv.endsWith('\n'), true)
      assert.equal(suite.csv.includes('\r'), false)
    })

    it('keeps all renamed fault and recovery references valid and adjacent', () => {
      const rows = suite.expected.rows
      const byId = new Map(rows.map((row) => [row.id, row]))
      for (const row of rows) {
        assert.equal(row.id.includes('read-failure'), false)
        if (row.fault) assert.notEqual(row.fault.kind, 'read-failure')
        if (row.recoversFrom) {
          assert.equal(row.recoversFrom.includes('read-failure'), false)
          const source = byId.get(row.recoversFrom)
          assert.ok(source, `Missing recovery source: ${row.recoversFrom}`)
          assert.equal(row.lineNumber, source.lineNumber + 1)
          assert.equal(row.expected.type, 'frame')
          assert.deepEqual(row.suspectFailChannels, [])
        }
        if (row.fault || ['boundary-low', 'boundary-high'].includes(row.id)) {
          const next = rows[row.lineNumber]
          assert.ok(next, `Missing recovery after: ${row.id}`)
          assert.equal(next.recoversFrom, row.id)
        }
      }
    })

    it('has independently specified zero, failure and recovery answers', () => {
      const zero = rowById(suite, 'valid-zero')
      const failure = rowById(suite, 'suspect-fail-ch0')
      const recovery = rowById(suite, 'recover-suspect-fail-ch0')
      assert.equal(lines[zero.lineNumber - 1].split(',').slice(0, 6).join(','), '1000,0,0,140,36,120')
      assert.deepEqual(zero.expected.frame.channels[0], { dx: 0, dy: 0, frameAvg: 140, shutter: 36, iqa: 120, legacyOk: true, read_ok: null, suspect_fail: false, quality_state: 'not_evaluated' })
      assert.equal(lines[failure.lineNumber - 1].split(',').slice(0, 6).join(','), '1010,0,0,0,0,255')
      assert.deepEqual(failure.expected.frame.channels[0], { dx: 0, dy: 0, frameAvg: 0, shutter: 0, iqa: 255, legacyOk: false, read_ok: null, suspect_fail: true, quality_state: 'not_evaluated' })
      assert.equal(lines[recovery.lineNumber - 1].split(',').slice(0, 6).join(','), '1020,-7,-11,140,36,120')
      assert.deepEqual(recovery.expected.frame.channels[0], { dx: -7, dy: -11, frameAvg: 140, shutter: 36, iqa: 120, legacyOk: true, read_ok: null, suspect_fail: false, quality_state: 'not_evaluated' })
      assert.equal(recovery.recoversFrom, failure.id)
      // This is a known positive source channel, independent of the fixture generator's expected objects.
      if (channelCount > 1) {
        assert.equal(lines[failure.lineNumber - 1].split(',').slice(6, 11).join(','), '6,10,141,37,121')
        assert.deepEqual(failure.expected.frame.channels[1], { dx: 6, dy: 10, frameAvg: 141, shutter: 37, iqa: 121, legacyOk: true, read_ok: null, suspect_fail: false, quality_state: 'not_evaluated' })
      }
    })

    it('marks each failed channel, preserves its neighbors and supplies a following normal row', () => {
      for (let channel = 0; channel < channelCount; channel++) {
        const failure = rowById(suite, `suspect-fail-ch${channel}`)
        const recovery = rowById(suite, `recover-suspect-fail-ch${channel}`)
        const values = lines[failure.lineNumber - 1].split(',')
        assert.deepEqual(failure.suspectFailChannels, [channel])
        assert.deepEqual(failure.fault.columns, [2, 3, 4, 5, 6].map((column) => column + 5 * channel))
        assert.equal(values.slice(1 + channel * 5, 6 + channel * 5).join(','), '0,0,0,0,255')
        assert.equal(recovery.lineNumber, failure.lineNumber + 1)
        assert.deepEqual(recovery.suspectFailChannels, [])
        for (let neighbor = 0; neighbor < channelCount; neighbor++) {
          const c = failure.expected.frame.channels[neighbor]
          assert.equal(c.legacyOk, neighbor !== channel)
          if (neighbor !== channel) {
            assert.equal(c.frameAvg, 140 + neighbor)
            assert.equal(c.shutter, 36 + neighbor)
            assert.equal(c.iqa, 120 + neighbor)
          }
        }
      }
      if (channelCount > 1) {
        const all = rowById(suite, 'suspect-fail-all')
        assert.deepEqual(all.suspectFailChannels, Array.from({ length: channelCount }, (_, i) => i))
        assert.deepEqual(all.expected.frame.channels.map((c) => c.legacyOk), Array(channelCount).fill(false))
        assert.deepEqual(lines[all.lineNumber - 1].split(',').slice(1), Array(channelCount).fill(['0', '0', '0', '0', '255']).flat())
      }
      const near = rowById(suite, 'near-suspect-fail')
      assert.deepEqual(near.suspectFailChannels, [])
      assert.equal(near.expected.frame.channels[0].legacyOk, true)
      assert.equal(lines[near.lineNumber - 1].split(',').slice(1, 6).join(','), '0,0,0,1,255')
    })


    it('covers both raw value limits on every channel without treating IQA=255 as failure', () => {
      for (const [id, raw] of [['boundary-low', [-2048, 2047, 0, 0, 0]], ['boundary-high', [2047, -2048, 255, 255, 255]]]) {
        const row = rowById(suite, id)
        const values = lines[row.lineNumber - 1].split(',').slice(1).map(Number)
        for (let channel = 0; channel < channelCount; channel++) {
          assert.deepEqual(values.slice(channel * 5, channel * 5 + 5), raw)
          const c = row.expected.frame.channels[channel]
          assert.equal(c.legacyOk, true)
          assert.equal(c.read_ok, null)
          assert.equal(c.suspect_fail, false)
          assert.equal(c.quality_state, 'not_evaluated')
        }
        assert.deepEqual(row.suspectFailChannels, [])
        assert.equal(rowById(suite, `recover-${id}`).lineNumber, row.lineNumber + 1)
      }
    })

    it('keeps legacy interpretation separate from unknown device read status and unevaluated quality', () => {
      assert.equal(suite.expected.schemaVersion, 2)
      assert.equal(suite.expected.expectationBasis.frameShape, 'fixture-raw-fields-not-core-message')
      for (const row of suite.expected.rows.filter((r) => r.expected?.type === 'frame')) {
        for (const c of row.expected.frame.channels) {
          assert.equal(Object.hasOwn(c, 'ok'), false)
          const suspect = c.dx === 0 && c.dy === 0 && c.frameAvg === 0 && c.shutter === 0 && c.iqa === 255
          assert.equal(c.legacyOk, !suspect)
          assert.equal(c.suspect_fail, suspect)
          assert.equal(c.read_ok, null)
          assert.equal(c.quality_state, 'not_evaluated')
        }
      }
    })

    it('identifies actual corrupt columns and recovery rows independently of any product parser', () => {
      const width = 1 + 5 * channelCount
      for (const id of ['missing-column', 'extra-column', 'nonnumeric-channel', 'nonnumeric-time']) {
        const row = rowById(suite, id)
        const values = lines[row.lineNumber - 1].split(',')
        assert.equal(row.category, 'invalid')
        assert.deepEqual(row.expected, { type: 'ignored' })
        if (id === 'missing-column') {
          assert.equal(values.length, width - 1)
          assert.equal(row.fault.column, width)
          assert.equal(row.fault.field, 'iqa')
        } else if (id === 'extra-column') {
          assert.equal(values.length, width + 1)
          assert.equal(row.fault.column, width + 1)
          assert.equal(values[row.fault.column - 1], '999')
        } else {
          assert.equal(values.length, width)
          assert.equal(row.fault.column, id === 'nonnumeric-time' ? 1 : 2 + (channelCount - 1) * 5)
          assert.equal(values[row.fault.column - 1], 'abc')
        }
        const recovery = rowById(suite, `recover-${id}`)
        assert.equal(recovery.recoversFrom, id)
        assert.equal(recovery.lineNumber, row.lineNumber + 1)
        assert.equal(recovery.expected.type, 'frame')
        assert.equal(recovery.expected.frame.channels.every((c) => c.legacyOk), true)
      }
    })

    it('leaves empty fields and 11/16-column policy cases without acceptance expectations', () => {
      assert.equal(suite.expected.expectationBasis.pcReviewStatus, 'pending')
      const pending = suite.expected.rows.filter((r) => r.category === 'pending')
      assert.deepEqual(pending.map((r) => r.id), ['empty-field', 'header-width-2ch', 'header-width-3ch'])
      assert.equal(lines[pending[0].lineNumber - 1].split(',')[1], '')
      assert.equal(lines[pending[1].lineNumber - 1].split(',').length, 11)
      assert.equal(lines[pending[2].lineNumber - 1].split(',').length, 16)
      for (const row of pending) {
        assert.equal(row.expected, null)
        assert.equal(row.policyStatus, 'proposed-pc-review')
        assert.deepEqual(row.proposedExpected, {
          type: 'ignored', diagnostics: ['invalid-line-count', 'raw-line'],
          doNotZeroFill: true, doNotReinterpretChannelCount: true
        })
        if (row.fault.kind === 'header-width-mismatch') {
          assert.equal(row.fault.declaredChannels, channelCount)
          assert.equal(row.fault.expectedColumns, 1 + channelCount * 5)
          assert.equal(row.fault.actualColumns, lines[row.lineNumber - 1].split(',').length)
          assert.notEqual(row.fault.actualChannels, channelCount)
        }
        const recovery = rowById(suite, `recover-${row.id}`)
        assert.equal(recovery.lineNumber, row.lineNumber + 1)
        assert.equal(recovery.expected.type, 'frame')
      }
      assert.deepEqual(suite.expected.summary, {
        lineCount: channelCount === 1 ? 25 : 25 + 2 * channelCount,
        referenceFrameCount: channelCount === 1 ? 15 : 15 + 2 * channelCount,
        referenceIgnoredLineCount: 6,
        referenceInfoCount: 1,
        suspectFailFrameCount: channelCount === 1 ? 1 : channelCount + 1,
        pendingLineCount: 3
      })
    })

    it('keeps the value order and timestamps of all reference frames consistent with their raw lines', () => {
      const timestamps = []
      for (const row of suite.expected.rows) {
        if (row.expected?.type !== 'frame') continue
        const values = lines[row.lineNumber - 1].split(',').map(Number)
        const { frame } = row.expected
        assert.equal(values[0], frame.timeMs)
        timestamps.push(frame.timeMs)
        for (let c = 0; c < channelCount; c++) {
          assert.deepEqual(values.slice(1 + c * 5, 6 + c * 5), fields.map((field) => frame.channels[c][field]))
        }
      }
      assert.equal(timestamps.every((time, i) => i === 0 || time > timestamps[i - 1]), true)
    })

    it('preserves every unaffected value across source-pattern lengths and custom timestamps', () => {
      for (const frames of [3, 4, 7, 8, 11]) {
        assertKnownEdits(generateErrorInput({ channelCount, frames, startTimeMs: 42, intervalMs: 17 }))
      }
      assertKnownEdits(suite)
    })

    it('detects a matching mistake in CSV and JSON instead of accepting their agreement', () => {
      const changed = generateErrorInput(configFor(channelCount))
      const recovery = rowById(changed, 'recover-nonnumeric-channel')
      const changedLines = rawLines(changed.csv)
      const values = changedLines[recovery.lineNumber - 1].split(',')
      values[1] = '777'
      changedLines[recovery.lineNumber - 1] = values.join(',')
      changed.csv = changedLines.join('\n') + '\n'
      recovery.expected.frame.channels[0].dx = 777
      assert.throws(() => assertKnownEdits(changed), assert.AssertionError)
    })

    it('reproduces the CLI files twice in paths containing spaces', () => withTemp((temp) => {
      const configPath = join(fixtures, `normal-${channelCount}ch.config.json`)
      for (const run of ['first run', 'second run']) {
        const prefix = join(temp, run, 'errors')
        execFileSync(process.execPath, [generator, '--config', configPath, '--out', prefix], { cwd: root })
        assert.equal(readFileSync(`${prefix}.csv`, 'utf8'), suite.csv)
        assert.equal(readFileSync(`${prefix}.expected.json`, 'utf8'), JSON.stringify(suite.expected, null, 2) + '\n')
      }
    }))
  })
}

it('pins expectations to the actual reference parser source, including Git blob framing', () => {
  const basis = generateErrorInput(configFor(1)).expected.expectationBasis
  const source = Buffer.from(readFileSync(join(root, basis.path), 'utf8').replaceAll('\r\n', '\n'))
  const actualBlob = createHash('sha1').update(`blob ${source.length}\0`).update(source).digest('hex')
  assert.equal(basis.gitBlob, actualBlob, 'Reference code changed: review expectations instead of silently reusing them')
  // csvStateBasis records historical document provenance, not a hash requirement for the current file.
  assert.equal(basis.csvStateBasis.status, 'documented-draft')
  assert.equal(basis.policyProposal.status, 'proposed-not-accepted')
  assert.equal(basis.policyProposal.url, 'https://example.invalid/internal')
})

it('uses configured device time and rejects timestamp overflow across the full error suite', () => {
  const suite = generateErrorInput({ ...configFor(1), startTimeMs: 42, intervalMs: 17 })
  assert.equal(rowById(suite, 'valid-zero').expected.frame.timeMs, 42)
  assert.equal(rowById(suite, 'suspect-fail-ch0').expected.frame.timeMs, 59)
  assert.throws(() => generateErrorInput({ channelCount: 1, frames: 3, startTimeMs: 0xffffffff - 20, intervalMs: 10 }), /suite timestamp exceeds uint32/)
})

it('rejects unsupported source settings and short source patterns', () => {
  for (const patch of [{ channelCount: 9 }, { frames: 2 }, { intervalMs: 0 }, { startTimeMs: -1 }, { typo: 1 }]) {
    assert.throws(() => generateErrorInput({ ...configFor(1), ...patch }))
  }
})

it('reports CLI misuse with a failing exit code and no generated output', () => withTemp((temp) => {
  const prefix = join(temp, 'should not exist')
  const configPath = join(fixtures, 'normal-1ch.config.json')
  const cases = [[], ['--config'], ['--config', configPath], ['--wrong', '1', '--out', prefix], ['--config', configPath, '--config', configPath, '--out', prefix]]
  for (const args of cases) {
    const result = spawnSync(process.execPath, [generator, ...args], { cwd: root, encoding: 'utf8' })
    assert.ifError(result.error)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Use --config|Both --config/)
    assert.equal(existsSync(`${prefix}.csv`), false)
    assert.equal(existsSync(`${prefix}.expected.json`), false)
  }
  const help = spawnSync(process.execPath, [generator, '--help'], { cwd: root, encoding: 'utf8' })
  assert.ifError(help.error)
  assert.equal(help.status, 0)
  assert.match(help.stdout, /generate-error-csv/)
}))

it('rejects invalid configuration content before creating output files', () => withTemp((temp) => {
  const configPath = join(temp, 'bad.config.json')
  const prefix = join(temp, 'absent', 'output')
  for (const config of ['{', JSON.stringify({ ...configFor(1), frames: 2 }), JSON.stringify({ ...configFor(1), frames: 3, startTimeMs: 0xffffffff - 20 })]) {
    writeFileSync(configPath, config)
    const result = spawnSync(process.execPath, [generator, '--config', configPath, '--out', prefix], { cwd: root, encoding: 'utf8' })
    assert.ifError(result.error)
    assert.equal(result.status, 1)
    assert.notEqual(result.stderr.trim(), '')
    assert.equal(existsSync(dirname(prefix)), false)
  }
}))

it('preserves the existing CSV when the JSON destination is a directory', () => withTemp((temp) => {
  const prefix = join(temp, 'output')
  writeFileSync(`${prefix}.csv`, 'previous CSV\n')
  mkdirSync(`${prefix}.expected.json`)
  writeFileSync(join(`${prefix}.expected.json`, 'keep.txt'), 'existing directory content')
  const result = spawnSync(process.execPath, [generator, '--config', join(fixtures, 'normal-1ch.config.json'), '--out', prefix], { cwd: root, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Output target must be a regular file/)
  assert.equal(readFileSync(`${prefix}.csv`, 'utf8'), 'previous CSV\n')
  assert.equal(readFileSync(join(`${prefix}.expected.json`, 'keep.txt'), 'utf8'), 'existing directory content')
}))

it('replaces an existing pair successfully and removes temporary files', () => withTemp((temp) => {
  const prefix = join(temp, 'output')
  writeFileSync(`${prefix}.csv`, 'previous CSV\n')
  writeFileSync(`${prefix}.expected.json`, 'previous JSON\n')
  const result = spawnSync(process.execPath, [generator, '--config', join(fixtures, 'normal-4ch.config.json'), '--out', prefix], { cwd: root, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(`${prefix}.csv`, 'utf8'), readFileSync(join(fixtures, 'errors-4ch.csv'), 'utf8'))
  assert.equal(readFileSync(`${prefix}.expected.json`, 'utf8'), readFileSync(join(fixtures, 'errors-4ch.expected.json'), 'utf8'))
  assert.deepEqual(readdirSync(temp).sort(), ['output.csv', 'output.expected.json'])
}))

for (const method of ['writeFileSync', 'renameSync']) {
  it(`restores both outputs after a simulated second-file ${method} failure`, () => withTemp((temp) => {
    for (const existing of [false, true]) {
      const prefix = join(temp, existing ? 'existing' : 'new')
      if (existing) {
        writeFileSync(`${prefix}.csv`, 'previous CSV\n')
        writeFileSync(`${prefix}.expected.json`, 'previous JSON\n')
      }
      // Fault injection stays in this CLI subprocess; product code has no test hooks.
      const preload = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
        const original = fs.${method};
        fs.${method} = (...args) => {
          if (String(args[0]).endsWith('new-1')) throw new Error('injected second-file failure');
          return original(...args);
        }; syncBuiltinESMExports();`
      const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, generator, '--config', join(fixtures, 'normal-1ch.config.json'), '--out', prefix], { cwd: root, encoding: 'utf8' })
      assert.ifError(result.error)
      assert.equal(result.status, 1)
      assert.match(result.stderr, /injected second-file failure/)
      for (const [suffix, previous] of [['.csv', 'previous CSV\n'], ['.expected.json', 'previous JSON\n']]) {
        if (existing) assert.equal(readFileSync(prefix + suffix, 'utf8'), previous)
        else assert.equal(existsSync(prefix + suffix), false)
      }
    }
    assert.equal(readdirSync(temp).some((name) => name.startsWith('.error-csv-')), false)
  }))
}

it('retains the original backup and reports its location when rollback also fails', () => withTemp((temp) => {
  const prefix = join(temp, 'output')
  writeFileSync(`${prefix}.csv`, 'previous CSV\n')
  writeFileSync(`${prefix}.expected.json`, 'previous JSON\n')
  const preload = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const rename = fs.renameSync;
    fs.renameSync = (...args) => {
      if (String(args[0]).endsWith('new-1') || String(args[0]).endsWith('old-0')) throw new Error('injected restore failure');
      return rename(...args);
    }; syncBuiltinESMExports();`
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, generator, '--config', join(fixtures, 'normal-1ch.config.json'), '--out', prefix], { cwd: root, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /rollback was incomplete; retained files:/)
  const retained = readdirSync(temp).find((name) => name.startsWith('.error-csv-'))
  assert.ok(retained)
  assert.ok(result.stderr.includes(join(temp, retained)))
  assert.equal(readFileSync(join(temp, retained, 'old-0'), 'utf8'), 'previous CSV\n')
  assert.equal(readFileSync(`${prefix}.expected.json`, 'utf8'), 'previous JSON\n')
}))


it('supports matching N-channel headers without classifying 2/3-channel profiles as unsupported', () => {
  for (const channelCount of [2, 3, 5, 6, 7]) {
    const suite = generateErrorInput({ ...configFor(channelCount), frames: channelCount + 3 })
    const lines = rawLines(suite.csv)
    assert.equal(lines[0].split(',').length, 1 + 5 * channelCount)
    assert.equal(rowById(suite, 'valid-zero').expected.frame.channels.length, channelCount)
    assert.deepEqual(rowById(suite, 'suspect-fail-all').suspectFailChannels, Array.from({ length: channelCount }, (_, i) => i))
    assert.equal(suite.expected.rows.some((r) => r.id.startsWith('unsupported-')), false)
    for (const row of suite.expected.rows.filter((r) => r.fault?.kind === 'header-width-mismatch')) {
      assert.notEqual(row.fault.actualChannels, channelCount)
      assert.equal(lines[row.lineNumber - 1].split(',').length, row.fault.actualColumns)
      assert.equal(row.expected, null)
    }
  }
})

it('does not share mutable policy proposals across rows or repeated generations', () => {
  const suite = generateErrorInput(configFor(8))
  rowById(suite, 'empty-field').proposedExpected.diagnostics.push('changed by consumer')
  assert.equal(rowById(suite, 'header-width-2ch').proposedExpected.diagnostics.length, 2)
  assert.equal(rowById(generateErrorInput(configFor(8)), 'empty-field').proposedExpected.diagnostics.length, 2)
})

for (const suffix of ['.csv', '.expected.json']) {
  it(`protects input configuration overlapping the ${suffix} destination`, () => withTemp((temp) => {
    const prefix = join(temp, 'output')
    const configPath = prefix + suffix
    const original = JSON.stringify(configFor(8)) + '\n'
    writeFileSync(configPath, original)
    const result = spawnSync(process.execPath, [generator, '--config', configPath, '--out', prefix], { cwd: root, encoding: 'utf8' })
    assert.ifError(result.error)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Output would replace the input configuration/)
    assert.equal(readFileSync(configPath, 'utf8'), original)
    assert.deepEqual(readdirSync(temp), ['output' + suffix])
  }))

  it(`rejects a symlink at the ${suffix} destination without changing its target`, (context) => withTemp((temp) => {
    const prefix = join(temp, 'output')
    const target = join(temp, 'keep.txt')
    writeFileSync(target, 'preserve me\n')
    if (!makeSymlink(target, prefix + suffix, context)) return
    const result = spawnSync(process.execPath, [generator, '--config', join(fixtures, 'normal-8ch.config.json'), '--out', prefix], { cwd: root, encoding: 'utf8' })
    assert.ifError(result.error)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Output target must be a regular file/)
    assert.equal(readFileSync(target, 'utf8'), 'preserve me\n')
    assert.equal(readdirSync(temp).some((name) => name.startsWith('.error-csv-')), false)
  }))
}

it('protects configuration supplied through a symlink when output would replace the real file', (context) => withTemp((temp) => {
  const prefix = join(temp, 'output')
  const configPath = prefix + '.expected.json'
  const original = JSON.stringify(configFor(8)) + '\n'
  writeFileSync(configPath, original)
  const alias = join(temp, 'config-alias.json')
  if (!makeSymlink(configPath, alias, context)) return
  const result = spawnSync(process.execPath, [generator, '--config', alias, '--out', prefix], { cwd: root, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Output would replace the input configuration/)
  assert.equal(readFileSync(configPath, 'utf8'), original)
  assert.equal(existsSync(prefix + '.csv'), false)
}))


// Run only the three symlink coverage tests in an isolated process. The anchored
// name pattern excludes these harness tests, so child execution cannot recurse.
for (const code of ['EPERM', 'EACCES', 'ENOSYS', 'EIO']) {
  it(`preserves symlink coverage semantics under injected ${code}`, () => {
    const preload = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      fs.symlinkSync = () => { const error = new Error('injected symlink ${code}'); error.code = '${code}'; throw error; };
      syncBuiltinESMExports();`
    // Start an independent runner rather than inheriting the parent worker context.
    const childEnv = { ...process.env }
    delete childEnv.NODE_TEST_CONTEXT
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`,
      '--test', '--test-reporter=tap',
      '--test-name-pattern=^(rejects a symlink at|protects configuration supplied through a symlink)',
      fileURLToPath(import.meta.url)
    ], { cwd: root, encoding: 'utf8', timeout: 30000, env: childEnv })
    assert.ifError(result.error)
    const unavailable = code !== 'EIO'
    const diagnostic = result.stdout + result.stderr
    assert.equal(result.status, unavailable ? 0 : 1, diagnostic)
    assert.match(result.stdout, /^# tests 3$/m, diagnostic)
    assert.match(result.stdout, unavailable ? /^# fail 0$/m : /^# fail 3$/m, diagnostic)
    assert.match(result.stdout, unavailable ? /^# skipped 3$/m : /^# skipped 0$/m, diagnostic)
    assert.equal((result.stdout.match(/# SKIP File symlinks are unavailable in this environment/g) || []).length, unavailable ? 3 : 0, diagnostic)
    if (!unavailable) assert.match(result.stdout, /injected symlink EIO/, diagnostic)
  })
}
