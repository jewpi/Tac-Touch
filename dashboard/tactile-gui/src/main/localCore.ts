import { randomUUID } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import { MAX_CORE_FRAME, type LocalCoreEvent } from '../shared/coreTransport'

import { decodeLocalFrames } from '../shared/localFrames.mjs'

export const createLineDecoder = (deliver: (data: string) => void) => decodeLocalFrames(MAX_CORE_FRAME, deliver)

export function connectLocalCore(path: string, id: string, emit: (event: LocalCoreEvent) => void,
  connect: (path: string) => Socket = (target) => createConnection(target)) {
  const socket = connect(path)
  let closed = false
  let detail: string | undefined
  const read = createLineDecoder((data) => emit({ id, type: 'message', data }))
  const fail = (message: string): void => { detail = message; socket.destroy() }
  socket.on('connect', () => { if (!closed) emit({ id, type: 'open' }) })
  socket.on('data', (chunk: Buffer) => {
    if (closed) return
    try { read(chunk) } catch { fail('코어 메시지 형식 또는 크기가 올바르지 않습니다.') }
  })
  socket.on('error', () => { detail = '로컬 코어에 연결할 수 없습니다. 백엔드 상태를 확인하세요.' })
  socket.on('close', () => {
    if (closed) return
    closed = true
    emit({ id, type: 'close', ...(detail ? { detail } : {}) })
  })
  return {
    send(data: unknown): void {
      if (typeof data !== 'string' || data.includes('\n') || Buffer.byteLength(data) > MAX_CORE_FRAME) throw new Error('잘못된 코어 요청입니다.')
      const value: unknown = JSON.parse(data)
      if (!value || typeof value !== 'object' || Array.isArray(value) || (value as { type?: unknown }).type !== 'req') throw new Error('잘못된 코어 요청입니다.')
      if (closed || socket.destroyed || !socket.writable) throw new Error('코어 연결이 닫혔습니다.')
      if (socket.writableLength + Buffer.byteLength(data) + 1 > MAX_CORE_FRAME * 2) {
        fail('코어 요청 대기열이 가득 찼습니다.')
        throw new Error('코어 요청 대기열이 가득 찼습니다.')
      }
      socket.write(data + '\n')
    },
    close(): void { socket.destroy() }
  }
}

/** GUI credentials stay in main. A renderer sees the transport only after hello succeeds. */
export function connectAuthenticatedLocalCore(path: string, token: string, id: string, emit: (event: LocalCoreEvent) => void,
  connect?: (path: string) => Socket) {
  const requestId = randomUUID()
  let ready = false
  let detail: string | undefined
  const timeout = setTimeout(() => {
    detail = 'GUI 인증 시간이 초과되었습니다.'
    transport.close()
  }, 5000)
  const transport = connectLocalCore(path, id, (event) => {
    if (event.type === 'open') {
      transport.send(JSON.stringify({ type: 'req', req_id: requestId, kind: 'client/hello', body: { client: 'gui', token } }))
    } else if (event.type === 'message' && !ready && event.data) {
      const reply = JSON.parse(event.data) as { type?: string; req_id?: string; status?: string; result?: { client?: string } }
      if (reply.type !== 'res' || reply.req_id !== requestId) return
      if (reply.status !== 'applied' || reply.result?.client !== 'gui') {
        detail = 'GUI 자격을 확인하지 못했습니다.'
        transport.close()
        return
      }
      clearTimeout(timeout)
      ready = true
      emit({ id, type: 'open' })
    } else if (event.type === 'close') {
      clearTimeout(timeout)
      emit(detail ? { ...event, detail } : event)
    } else if (ready) {
      emit(event)
    }
  }, connect)
  return {
    send(data: unknown): void {
      if (!ready) throw new Error('GUI 인증이 완료되지 않았습니다.')
      transport.send(data)
    },
    close: transport.close
  }
}
