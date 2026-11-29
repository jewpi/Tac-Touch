import { describe, expect, it } from 'vitest'
import { configCode, configProblem, DEFAULT_CONFIG } from './firmwareConfig'
import { createRequestBoundary, describeResult, type Req } from './request'
import { describeBadge, describeControls, describeCore, describeDetect, describeSensor, type View } from './status'

const base: View = {
  core: 'connected',
  link: { state: 'connected', profile_unknown: false },
  data: 'fresh',
  detect: {
    left: { state: 'slip', actionable: true, suppress_reason: null },
    right: { state: 'undetermined', actionable: false, suppress_reason: 'manual' }
  },
  gripper: 'mock'
}
const view = (patch: Partial<View>): View => ({ ...base, ...patch, link: { ...base.link, ...patch.link } })

describe('status wording (GUI 화면 계약)', () => {
  it('maps connection and data states to the contract wording', () => {
    expect(describeSensor(base).text).toBe('수신 중')
    expect(describeSensor(view({ link: { state: 'none', profile_unknown: false } })).text).toBe('수집 보드 미연결')
    expect(describeCore(view({ core: 'syncing' })).text).toBe('코어 동기화 중 / 배치 미확인')
    expect(describeSensor(view({ link: { state: 'connecting', profile_unknown: false } })).text).toBe('센서 연결 중')
    expect(describeSensor(view({ data: 'none' })).text).toBe('센서 연결됨 / 데이터 대기')
    expect(describeSensor(view({ link: { state: 'no_data', profile_unknown: false } })).text).toBe('데이터 없음')
    expect(describeSensor(view({ data: 'stale', lastReceived: '12:03:41' })).text).toBe('오래된 데이터 / 마지막 수신 12:03:41')
    expect(describeSensor(view({ link: { state: 'disconnected', profile_unknown: false } })).text).toBe('센서 연결 끊김')
    expect(describeCore(view({ core: 'disconnected' })).text).toBe('코어 연결 끊김')
    expect(describeSensor(view({ data: 'error' })).text).toBe('수신 데이터 오류')
    expect(describeSensor(view({ link: { state: 'connected', profile_unknown: true } })).text).toMatch(/프로필 미확인/)
  })

  it('shows verdicts only with fresh data and keeps suppression separate', () => {
    expect(describeDetect(base, 'left')).toMatchObject({ symbol: '■', text: '미끄러짐', note: '자동 보정 허용' })
    expect(describeDetect(base, 'right')).toMatchObject({ text: '판정 불가', note: '자동 보정 억제: 수동' })
    expect(describeBadge(base)).toBe('SLIP')
    expect(describeDetect(view({ detect: {} }), 'left').text).toBe('현재 판정 없음')
    expect(describeBadge(view({ detect: {} }))).toBe('—')
    for (const patch of [{ data: 'stale' }, { data: 'error' }, { core: 'disconnected' }] as Partial<View>[]) {
      expect(describeDetect(view(patch), 'left').text).toBe('현재 판정 없음')
      expect(describeBadge(view(patch))).toBe('—')
    }
  })

  it('enables grip/release only with a connected control link and nothing pending', () => {
    expect(describeControls(base, false).enabled).toBe(true)
    expect(describeControls(base, true).enabled).toBe(false)
    expect(describeControls(view({ gripper: 'none' }), false)).toMatchObject({ enabled: false, reason: '기구를 추가한 뒤 사용할 수 있습니다.' })
    expect(describeControls(view({ gripper: 'unconnected' }), false).reason).toMatch(/장치 연결 › 기구/)
    expect(describeControls(view({ core: 'disconnected' }), false).enabled).toBe(false)
  })
})

describe('request boundary', () => {
  it('sends control/request and tracks results by session and req_id', () => {
    const sent: Req[] = []
    let n = 0
    const boundary = createRequestBoundary({ session: 's1', send: (req) => sent.push(req), makeId: () => `r${++n}` })

    boundary.request('control/request', { action: 'grip' })
    expect(sent).toEqual([{ type: 'req', req_id: 'r1', session: 's1', kind: 'control/request', body: { action: 'grip' } }])
    expect(boundary.pending()).toBe(true)

    expect(boundary.receive({ type: 'res', req_id: 'r1', session: 'other', status: 'applied' })).toBe(false)
    expect(boundary.receive({ type: 'res', req_id: 'nope', session: 's1', status: 'applied' })).toBe(false)
    expect(boundary.get('r1')?.status).toBe('sent')

    expect(boundary.receive({ type: 'res', req_id: 'r1', session: 's1', status: 'timeout' })).toBe(true)
    expect(boundary.pending()).toBe(true) // timeout is not a settled failure
    expect(boundary.receive({ type: 'res', req_id: 'r1', session: 's1', status: 'applied', detail: 'ok' })).toBe(true)
    expect(boundary.pending()).toBe(false)
    expect(describeResult(boundary.last()).text).toBe('파지: 정상 응답 확인 (목표 도달은 별도) · ok')
  })
})

describe('channel config build', () => {
  it('reproduces the 4MOT original constants by default', () => {
    const code = configCode(DEFAULT_CONFIG, 'T')
    expect(code).toContain('static const uint8_t TCA9548A_ADDR = 0x70;')
    expect(code).toContain('static const uint8_t NUM_SENSORS = 4;')
    expect(code).toContain('static const uint8_t MUX_CHANNELS[NUM_SENSORS] = {0, 1, 2, 3};')
    expect(code).toContain('static const uint32_t SERIAL_BAUD = 921600;')
    expect(code).not.toContain('NOTE')
  })

  it('maps output channels to MUX channels and flags other channel counts', () => {
    const code = configCode({ ...DEFAULT_CONFIG, muxAddress: 0x71, muxChannels: [1, 2, 3, 4, 5] }, 'T')
    expect(code).toContain('TCA9548A_ADDR = 0x71;')
    expect(code).toContain('NUM_SENSORS = 5;')
    expect(code).toContain('ch0=MUX CH1, ch1=MUX CH2')
    expect(code).toContain('(26 CSV columns)')
    expect(code).toContain('NOTE')
    expect(configProblem({ ...DEFAULT_CONFIG, muxChannels: [] })).toBe('MUX 채널을 하나 이상 고르세요')
    expect(configProblem(DEFAULT_CONFIG)).toBeNull()
  })
})
