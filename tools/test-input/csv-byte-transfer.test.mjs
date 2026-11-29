import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { URL } from 'node:url'
import { createByteTransferPlan, createTransferPlan, replayTransfer } from './csv-transfer.mjs'

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const suite = JSON.parse(readFileSync(new URL('../../tests/fixtures/sensor-csv/transfer-scenarios.json', import.meta.url), 'utf8'))

for (const channels of [1, 4, 8]) {
  test(`${channels}-channel raw errors survive every transfer with descriptions, blanks and invalid widths intact`, async () => {
    const original = readFileSync(new URL(`../../tests/fixtures/sensor-csv/errors-${channels}ch.csv`, import.meta.url))
    for (const scenario of suite.scenarios) {
      const plan = createByteTransferPlan(original, scenario, { boundaryLineNumber: 3 })
      const delivered = []
      await replayTransfer(plan, (bytes) => delivered.push(bytes))
      const expected = Buffer.from(original.toString('utf8').replaceAll('\n', scenario.lineEnding === 'CRLF' ? '\r\n' : '\n'))
      assert.deepEqual(Buffer.concat(delivered), expected)
      assert.equal(plan.original.sha256, hash(original))
      assert.equal(plan.transmission.sha256, hash(expected))
      assert.equal(plan.productCoreInvoked, false)
      assert.equal(plan.boundaryLineNumber, 3)
    }
    assert.ok(original.toString().includes('\n\n'))
    assert.ok(original.toString().includes('# synthetic'))
  })
}

for (const lineEnding of ['LF', 'CRLF']) {
  test(`raw boundaries target the numeric row after description and blank lines (${lineEnding})`, () => {
    const csv = 'time_ms,dx\n# description\n\n1000,3\n1010,4\n'
    const plan = createByteTransferPlan(csv, { id: 'errors', lineEnding, mode: 'boundaries' }, { boundaryLineNumber: 4 })
    const text = Buffer.from(plan.transmission.dataBase64, 'base64').toString()
    const start = text.indexOf('1000,3')
    const offsets = new Set(plan.chunks.slice(1).map((chunk) => chunk.offset))
    assert.ok(offsets.has(start + 2))
    assert.ok(offsets.has(start + 4))
    assert.ok(offsets.has(start + 5))
    assert.ok(offsets.has(start + 6))
    assert.ok(offsets.has(start + 6 + (lineEnding === 'CRLF' ? 2 : 1)))
  })
}

test('normal plans retain the previous serialized shape and fixed output', () => {
  const fixture = new URL('../../tests/fixtures/sensor-csv/', import.meta.url)
  const config = JSON.parse(readFileSync(new URL('normal-1ch.config.json', fixture), 'utf8'))
  const csv = readFileSync(new URL('normal-1ch.csv', fixture))
  const plan = createTransferPlan(csv, config, suite.scenarios[1])
  assert.equal(Object.hasOwn(plan, 'boundaryLineNumber'), false)
  const raw = createByteTransferPlan(csv, suite.scenarios[1])
  assert.deepEqual(plan.chunks, raw.chunks)
  assert.deepEqual(plan.transmission, raw.transmission)
})

test('raw transfer rejects invalid boundaries and never normalizes malformed source rows', () => {
  const csv = 'header,field\n# info\n1000,3\n'
  const scenario = { id: 'boundary', lineEnding: 'LF', mode: 'boundaries' }
  for (const boundaryLineNumber of [0, 1, -1, 1.5, 4]) {
    assert.throws(() => createByteTransferPlan(csv, scenario, { boundaryLineNumber }))
  }
  assert.throws(() => createByteTransferPlan(csv, scenario, { unknown: true }))
  assert.throws(() => createByteTransferPlan(csv, scenario))
  assert.throws(() => createByteTransferPlan(csv.replaceAll('\n', '\r\n'), scenario, { boundaryLineNumber: 3 }))
})

test('replay rejects a changed boundary choice before invoking a receiver', async () => {
  const plan = createByteTransferPlan('head,field\n# description\n1000,3\n', { id: 'boundary', lineEnding: 'LF', mode: 'boundaries' }, { boundaryLineNumber: 3 })
  plan.boundaryLineNumber = 2
  let called = false
  await assert.rejects(replayTransfer(plan, () => { called = true }))
  assert.equal(called, false)
})
