import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { URL, fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseLine } from '../src/shared/protocol'
import { generateNormalInput } from '../../../../tools/test-input/generate-normal-csv.mjs'

const fixtureDir = new URL('../../../../tests/fixtures/sensor-csv/', import.meta.url)
const generator = fileURLToPath(new URL('../../../../tools/test-input/generate-normal-csv.mjs', import.meta.url))
const configFor = (channelCount) => ({ channelCount, frames: Math.max(8, channelCount + 3), startTimeMs: 1000, intervalMs: 10 })
const fixtureText = (name) => readFileSync(new URL(name, fixtureDir), 'utf8')

function removeTestTemp(temp) {
  if (dirname(temp) !== resolve(tmpdir()) || !basename(temp).startsWith('normal csv-')) {
    throw new Error('Refusing to remove a directory outside this test temporary location')
  }
  rmSync(temp, { recursive: true, force: true })
}

// Independent known answers from the firmware and documented csv profile, not the generator.
const HEADERS = {
  1: 'time_ms,dx,dy,frame_avg,shutter,iqa',
  4: 'time_ms,ch0_dx,ch0_dy,ch0_frame_avg,ch0_shutter,ch0_iqa,ch1_dx,ch1_dy,ch1_frame_avg,ch1_shutter,ch1_iqa,ch2_dx,ch2_dy,ch2_frame_avg,ch2_shutter,ch2_iqa,ch3_dx,ch3_dy,ch3_frame_avg,ch3_shutter,ch3_iqa',
  8: 'time_ms,ch0_dx,ch0_dy,ch0_frame_avg,ch0_shutter,ch0_iqa,ch1_dx,ch1_dy,ch1_frame_avg,ch1_shutter,ch1_iqa,ch2_dx,ch2_dy,ch2_frame_avg,ch2_shutter,ch2_iqa,ch3_dx,ch3_dy,ch3_frame_avg,ch3_shutter,ch3_iqa,ch4_dx,ch4_dy,ch4_frame_avg,ch4_shutter,ch4_iqa,ch5_dx,ch5_dy,ch5_frame_avg,ch5_shutter,ch5_iqa,ch6_dx,ch6_dy,ch6_frame_avg,ch6_shutter,ch6_iqa,ch7_dx,ch7_dy,ch7_frame_avg,ch7_shutter,ch7_iqa'
}

describe.each([1, 4, 8])('normal %i-channel input', (channelCount) => {
  it('keeps the csv profile header and column count', () => {
    const { csv } = generateNormalInput(configFor(channelCount))
    const lines = csv.trimEnd().split('\n')
    expect(lines[0]).toBe(HEADERS[channelCount])
    expect(lines).toHaveLength(configFor(channelCount).frames + 1)
    for (const line of lines) expect(line.split(',')).toHaveLength(1 + 5 * channelCount)
  })

  it('reproduces the checked-in CSV, expectations and generation settings', () => {
    const name = `normal-${channelCount}ch`
    const config = JSON.parse(fixtureText(`${name}.config.json`))
    const generated = generateNormalInput(config)
    expect(generated.csv).toBe(fixtureText(`${name}.csv`))
    expect(JSON.stringify(generated.expected, null, 2) + '\n').toBe(fixtureText(`${name}.expected.json`))
    expect(generated.expected.source).toBe('synthetic')
    expect(generated.expected.config).toEqual(config)
  })

  it.each(['A', 'B'])('feeds the unchanged product parser on connection %s', (sensor) => {
    const name = `normal-${channelCount}ch`
    const [header, ...rows] = fixtureText(`${name}.csv`).trimEnd().split('\n')
    const expected = JSON.parse(fixtureText(`${name}.expected.json`))
    expect(parseLine(sensor, header)).toBeNull()
    expect(rows).toHaveLength(expected.frames.length)
    rows.forEach((row, index) => {
      expect(parseLine(sensor, row)).toEqual({ type: 'frame', frame: { sensor, ...expected.frames[index] } })
    })
  })

  it('creates byte-identical files in two separate CLI runs, including paths with spaces', () => {
    const temp = mkdtempSync(join(tmpdir(), 'normal csv-'))
    try {
      const configPath = fileURLToPath(new URL(`normal-${channelCount}ch.config.json`, fixtureDir))
      for (const run of ['first run', 'second run']) {
        execFileSync(process.execPath, [generator, '--config', configPath, '--out', join(temp, run, 'input')])
      }
      for (const suffix of ['.csv', '.expected.json']) {
        const first = readFileSync(join(temp, 'first run', `input${suffix}`))
        const second = readFileSync(join(temp, 'second run', `input${suffix}`))
        expect(first.equals(second)).toBe(true)
      }
    } finally {
      removeTestTemp(temp)
    }
  })
})

it.each([
  [1, 'firmware/dxdy_value_iqa_GIGA_commented/dxdy_value_iqa_GIGA_commented.ino'],
  [4, 'firmware/dxdy_value_iqa_GIGA_4MOT/dxdy_value_iqa_GIGA_4MOT.ino']
])('matches the provided %i-channel firmware header', (channelCount, path) => {
  const firmware = readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8')
  const headerFunction = firmware.match(/static void printCsvHeader\(\)\s*\{([\s\S]*?)\n\}/)?.[1]
  expect(headerFunction).toBeDefined()
  const firmwareHeader = [...headerFunction.matchAll(/"([^"]*)"/g)].map((match) => match[1]).join('')
  expect(generateNormalInput(configFor(channelCount)).csv.split('\n')[0]).toBe(firmwareHeader)
})

it('pins single-channel zero and signed rows to independently specified values', () => {
  const { csv, expected } = generateNormalInput(configFor(1))
  expect(csv.split('\n').slice(1, 5)).toEqual([
    '1000,0,0,140,36,120',
    '1010,3,5,140,36,120',
    '1020,-7,-11,140,36,120',
    '1030,13,-17,140,36,120'
  ])
  expect(expected.frames[2]).toEqual({
    timeMs: 1020,
    channels: [{ dx: -7, dy: -11, frameAvg: 140, shutter: 36, iqa: 120, ok: true }]
  })
})

it('isolates each four-channel input without swapping channels or quality fields', () => {
  const { csv, expected } = generateNormalInput(configFor(4))
  expect(csv.split('\n')[2]).toBe('1010,3,5,140,36,120,6,10,141,37,121,9,15,142,38,122,12,20,143,39,123')
  expect(csv.split('\n')[3]).toBe('1020,-7,-11,140,36,120,-14,-22,141,37,121,-21,-33,142,38,122,-28,-44,143,39,123')
  expect(csv.split('\n')[5]).toBe('1040,0,0,140,36,120,26,-34,141,37,121,0,0,142,38,122,0,0,143,39,123')
  expect(expected.frames[4]).toEqual({
    timeMs: 1040,
    channels: [
      { dx: 0, dy: 0, frameAvg: 140, shutter: 36, iqa: 120, ok: true },
      { dx: 26, dy: -34, frameAvg: 141, shutter: 37, iqa: 121, ok: true },
      { dx: 0, dy: 0, frameAvg: 142, shutter: 38, iqa: 122, ok: true },
      { dx: 0, dy: 0, frameAvg: 143, shutter: 39, iqa: 123, ok: true }
    ]
  })
  for (let channel = 0; channel < 4; channel++) {
    const moving = expected.frames[channel + 3].channels
      .map((sample, index) => sample.dx !== 0 || sample.dy !== 0 ? index : null)
      .filter((index) => index !== null)
    expect(moving).toEqual([channel])
  }
})

it('uses the configured device time and row count, not the wall clock', () => {
  const input = { channelCount: 1, frames: 3, startTimeMs: 42, intervalMs: 17 }
  const first = generateNormalInput(input)
  expect(first.expected.frames.map((frame) => frame.timeMs)).toEqual([42, 59, 76])
  expect(first.csv).toBe(generateNormalInput(input).csv)
})

it('pins all eight channels including the last isolated row to independent raw values', () => {
  const { csv, expected } = generateNormalInput(configFor(8))
  const rows = csv.trimEnd().split('\n').slice(1)
  const quality = [[140, 36, 120], [141, 37, 121], [142, 38, 122], [143, 39, 123],
    [144, 40, 124], [145, 41, 125], [146, 42, 126], [147, 43, 127]]
  const positive = [[3, 5], [6, 10], [9, 15], [12, 20], [15, 25], [18, 30], [21, 35], [24, 40]]
  const negative = [[-7, -11], [-14, -22], [-21, -33], [-28, -44], [-35, -55], [-42, -66], [-49, -77], [-56, -88]]
  const isolated = [[13, -17], [26, -34], [39, -51], [52, -68], [65, -85], [78, -102], [91, -119], [104, -136]]
  expect(rows).toHaveLength(11)
  rows.forEach((row, index) => {
    const motion = quality.map((_, channel) => {
      if (index === 1) return positive[channel]
      if (index === 2) return negative[channel]
      return channel === index - 3 ? isolated[channel] : [0, 0]
    })
    const fields = motion.map(([dx, dy], channel) => [dx, dy, ...quality[channel]])
    const timeMs = 1000 + index * 10
    expect(row).toBe([timeMs, ...fields.flat()].join(','))
    expect(expected.frames[index]).toEqual({
      timeMs,
      channels: fields.map(([dx, dy, frameAvg, shutter, iqa]) => ({ dx, dy, frameAvg, shutter, iqa, ok: true }))
    })
  })
  expect(rows[10].split(',').slice(-5)).toEqual(['104', '-136', '147', '43', '127'])
})

it.each([2, 3, 5, 6, 7])('generates configured %i-channel csv without a fixed profile list', (channelCount) => {
  const { csv, expected } = generateNormalInput(configFor(channelCount))
  const [header, ...rows] = csv.trimEnd().split('\n')
  expect(header.split(',').slice(0, 6)).toEqual(['time_ms', 'ch0_dx', 'ch0_dy', 'ch0_frame_avg', 'ch0_shutter', 'ch0_iqa'])
  for (const row of [header, ...rows]) expect(row.split(',')).toHaveLength(1 + 5 * channelCount)
  for (const frame of expected.frames) expect(frame.channels).toHaveLength(channelCount)
  expect(parseLine('A', rows[0]).frame.channels).toHaveLength(channelCount)
})

it.each([
  { channelCount: 0 },
  { channelCount: 9 },
  { channelCount: 1.5 },
  { channelCount: '8' },
  { channelCount: null },
  { frames: 0 },
  { frames: 1.5 },
  { intervalMs: 0 },
  { startTimeMs: -1 },
  { startTimeMs: 0xffffffff },
  { typo: 1 }
])('rejects config outside the supported normal format: %j', (patch) => {
  expect(() => generateNormalInput({ ...configFor(1), ...patch })).toThrow()
})
