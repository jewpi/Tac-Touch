import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import { describe, expect, it } from 'vitest'
import { connectAuthenticatedLocalCore, connectLocalCore, createLineDecoder } from './localCore'
import { MAX_CORE_FRAME, type LocalCoreEvent } from '../shared/coreTransport'

class FakeSocket extends EventEmitter {
  destroyed = false
  writable = true
  writableLength = 0
  writes: string[] = []
  write(data: string): boolean { this.writes.push(data); return true }
  destroy(): void { if (!this.destroyed) { this.destroyed = true; this.emit('close') } }
}

describe('local JSON line transport', () => {
  it('handles UTF-8 split across chunks, multiple messages and an incomplete tail', () => {
    const got: string[] = [], decode = createLineDecoder((text) => got.push(text))
    const first = JSON.stringify({ name: '수집' })
    const bytes = Buffer.from(first + '\n{"tail":true}\n')
    const split = Buffer.from('{"name":"').length + 1
    decode(bytes.subarray(0, split))
    expect(got).toEqual([])
    decode(bytes.subarray(split, bytes.length - 3))
    expect(got).toEqual([first])
    decode(bytes.subarray(bytes.length - 3))
    expect(got).toEqual([first, '{"tail":true}'])
  })
  it('rejects malformed UTF-8, non-object JSON and over-limit unterminated frames', () => {
    for (const bytes of [Buffer.from([0xff, 10]), Buffer.from('null\n'), Buffer.from('[]\n'), Buffer.alloc(MAX_CORE_FRAME + 1, 32)]) {
      expect(() => createLineDecoder(() => {})(bytes)).toThrow()
    }
    const decode = createLineDecoder(() => {})
    decode(Buffer.alloc(MAX_CORE_FRAME, 32))
    expect(() => decode(Buffer.from('x'))).toThrow()
  })
  it.each(['gui', 'mcp'])('exposes the transport only after an authenticated GUI reply (%s)', (client) => {
    const socket = new FakeSocket(), events: LocalCoreEvent[] = []
    const link = connectAuthenticatedLocalCore('/synthetic.sock', 'test-gui-credential', 'one',
      (event) => events.push(event), () => socket as unknown as Socket)
    socket.emit('connect')
    expect(events).toEqual([])
    expect(() => link.send('{"type":"req","kind":"subscribe"}')).toThrow()
    const hello = JSON.parse(socket.writes[0])
    expect(hello).toMatchObject({ kind: 'client/hello', body: { client: 'gui', token: 'test-gui-credential' } })
    socket.emit('data', Buffer.from(JSON.stringify({ type: 'res', req_id: hello.req_id, status: 'applied', result: { client } }) + '\n'))
    expect(events.map((event) => event.type)).toEqual([client === 'gui' ? 'open' : 'close'])
    link.close()
  })
  it('sends only one JSON request per line and closes on malformed input or backpressure', () => {
    const socket = new FakeSocket(), events: LocalCoreEvent[] = []
    const link = connectLocalCore('/synthetic.sock', 'one', (event) => events.push(event), () => socket as unknown as Socket)
    socket.emit('connect')
    link.send('{"type":"req","req_id":"one"}')
    expect(socket.writes).toEqual(['{"type":"req","req_id":"one"}\n'])
    expect(() => link.send('{"type":"req"}\n{}')).toThrow()
    expect(() => link.send('{"type":"msg"}')).toThrow()
    socket.emit('data', Buffer.from('{"type":"res"}\n'))
    expect(events.map((event) => event.type)).toEqual(['open', 'message'])
    socket.writableLength = MAX_CORE_FRAME * 2
    expect(() => link.send('{"type":"req"}')).toThrow()
    expect(socket.destroyed).toBe(true)
    expect(events.at(-1)?.type).toBe('close')
  })
})
