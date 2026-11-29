import type { ReactElement } from 'react'
import type { BoardDisplayLayout } from '../../contracts/protocol'
import { StateChip } from '../../shared/ui/Dialog'

const channelLabels = {
  valid: '유효',
  invalid: '유효 값 없음',
  unobserved: '미확인'
} as const

type ChannelState = keyof typeof channelLabels

interface FirmwareChannelReception {
  channel_id: number
  state: ChannelState
}

interface FirmwareLayoutIdentity {
  layout: string
  layout_rev: number
}

export interface FirmwareReceptionInfo {
  expected_layout?: FirmwareLayoutIdentity | null
  detected_layout?: FirmwareLayoutIdentity | null
  channel_reception?: FirmwareChannelReception[] | null
  display_layout?: BoardDisplayLayout | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function integerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function isLayoutIdentity(value: unknown): boolean {
  return isRecord(value) && typeof value.layout === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value.layout)
    && integerIn(value.layout_rev, 0, 0xffffffff)
}

function isChannelReception(value: unknown): value is FirmwareChannelReception {
  return isRecord(value) && integerIn(value.channel_id, 0, Number.MAX_SAFE_INTEGER)
    && typeof value.state === 'string' && Object.hasOwn(channelLabels, value.state)
}

function isChannelReceptionList(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 256 && value.every(isChannelReception)
    && new Set(value.map((channel) => channel.channel_id)).size === value.length
}

function isDisplayLayout(value: unknown): boolean {
  if (!isRecord(value)) return false
  const { rows, cols, channels } = value
  return integerIn(rows, 1, 256) && integerIn(cols, 1, 256) && Array.isArray(channels)
    && channels.length === rows * cols && channels.length <= 256
    && channels.every((id) => integerIn(id, 0, 255)) && new Set(channels).size === channels.length
}

export function hasFirmwareReceptionInfo(value: Record<string, unknown>): value is FirmwareReceptionInfo & Record<string, unknown> {
  const { expected_layout, detected_layout, channel_reception, display_layout } = value
  return (expected_layout == null || isLayoutIdentity(expected_layout))
    && (detected_layout == null || isLayoutIdentity(detected_layout))
    && (channel_reception == null || isChannelReceptionList(channel_reception))
    && (display_layout == null || isDisplayLayout(display_layout))
}

function ChannelStatus({ channel, state }: { channel: number; state: ChannelState }): ReactElement {
  const tone = state === 'valid' ? 'ok' : state === 'invalid' ? 'warn' : 'muted'
  return (
    <>
      <strong className="mono">ch{channel}</strong>
      <StateChip tone={tone} text={channelLabels[state]} />
    </>
  )
}

function layoutLabel(identity: FirmwareLayoutIdentity): string {
  return `${identity.layout} · rev ${identity.layout_rev}`
}

export function FirmwareReceptionDetails({ info }: { info: FirmwareReceptionInfo }): ReactElement | null {
  const { expected_layout, detected_layout, channel_reception, display_layout } = info
  if (!expected_layout && !detected_layout && !channel_reception?.length && !display_layout) return null

  const states = new Map(channel_reception?.map((channel) => [channel.channel_id, channel.state]))
  const placed = new Set(display_layout?.channels)
  const unplaced = channel_reception?.filter((channel) => !placed.has(channel.channel_id)) ?? []

  return (
    <div className="field">
      {(expected_layout || detected_layout) && (
        <dl className="detail-list">
          {expected_layout && <><dt>등록 배치</dt><dd>{layoutLabel(expected_layout)}</dd></>}
          {detected_layout && <><dt>감지 배치</dt><dd>{layoutLabel(detected_layout)}</dd></>}
        </dl>
      )}
      {(display_layout || unplaced.length > 0) && (
        <div className="field">
          <h3 className="field-label">채널별 수신 상태</h3>
          {[...states.values()].some((state) => state !== 'unobserved') && <p className="muted">업로드 후 수신 확인에 사용한 프레임 기준입니다.</p>}
          {display_layout && (
            <>
              <p className="muted">등록 배치 미리보기 · {display_layout.rows}×{display_layout.cols}</p>
              <ul
                className="layout-preview"
                role="list"
                aria-label={`등록 배치 미리보기 ${display_layout.rows}×${display_layout.cols}`}
                style={{ gridTemplateColumns: `repeat(${display_layout.cols}, minmax(100px, 1fr))`, justifyContent: 'start', overflowX: 'auto', listStyle: 'none', margin: 0 }}
              >
                {display_layout.channels.map((id) => (
                  <li key={id} className="layout-cell" style={{ flexDirection: 'column', gap: 4, padding: '8px 4px' }}>
                    <ChannelStatus channel={id} state={states.get(id) ?? 'unobserved'} />
                  </li>
                ))}
              </ul>
            </>
          )}
          {unplaced.length > 0 && (
            <ul role="list" aria-label={display_layout ? '미리보기에 없는 채널' : '채널별 수신 상태'} style={{ listStyle: 'none', padding: 0, margin: 0 }}>
              {unplaced.map(({ channel_id, state }) => (
                <li key={channel_id} className="inline"><ChannelStatus channel={channel_id} state={state} /></li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
