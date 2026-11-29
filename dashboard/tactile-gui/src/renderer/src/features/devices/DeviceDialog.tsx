// 장치 연결 (wireframe 2-2 수집 보드, 2-2B 기구), the connection progress (2-3 / 2-3F) and 장치 설정.
// Several collector boards can be connected; each is one data source 'sensor:<key>'.
// The GUI only requests a connection; the core owns and opens the port (통신 구조).

import { useEffect, useRef, useState, type Dispatch, type ReactElement } from 'react'
import type { PortInfo } from '../../core/mockCore'
import { DEFAULT_SENSOR_INPUT_FORMAT, isSensorInputFormat, type SensorInputFormat } from '../../../../shared/sensorInputFormat.mjs'
import type { Res } from '../../model/request'
import { channelRange, NAME_MAX, nameProblem, toView, type Action, type AppState, type Collector, type Mechanism, type SensorGroup } from '../../state/app'
import { describeSensor, type Tone } from '../../model/status'
import { CloseIcon, EditIcon, GearIcon, RefreshIcon } from '../../icons'
import { ConfirmDialog, Dialog, Hint, StateChip, Step, type StepState } from '../../shared/ui/Dialog'
import { ErrorText } from '../../shared/ui/status'
import type { FirmwareView } from '../installation/firmwareUpload'
import { MotionFullPanel, useMotionFull } from './MotionFullPanel'

export type Call = (kind: string, body: Record<string, unknown>, onRes?: (res: Res) => void) => void
export type DeviceTab = 'mechanism' | 'collector'

const KEY_PATTERN = /^[a-z][a-z0-9_]*$/

function RosSettingsLink({ mechanism, onOpen }: { mechanism: Mechanism; onOpen: () => void }): ReactElement | null {
  const saved = mechanism.model.startsWith('my:')
  if (!saved && mechanism.model !== 'Nova 2' && mechanism.model !== 'AG-160-95') return null
  return <div className="ros-note">
    <button type="button" className="btn small" onClick={onOpen}>ROS 2 상태 연결</button>
    {saved && <Hint text="연결 후 기구 보기의 조작창에서 부품별 실물 연결 대상을 고르세요." />}
  </div>
}

/** Ports held by connected boards and mechanism controls, except the given owner's own. */
export function busyPorts(state: AppState, except?: string): Set<string> {
  return new Set(
    [
      ...state.collectors.filter((c) => c.key !== except && c.link !== 'disconnected').map((c) => c.port),
      ...state.mechanisms.filter((m) => m.id !== except).map((m) => m.control.port)
    ].filter((p): p is string => Boolean(p))
  )
}

/** A connected board or mechanism control holding a port. */
export interface PortOwner {
  role: 'collector' | 'mechanism'
  key: string
  name: string
  port: string
}

export function portOwner(state: AppState, port: string): PortOwner | undefined {
  const collector = state.collectors.find((c) => c.port === port && c.link !== 'disconnected')
  if (collector) return { role: 'collector', key: collector.key, name: collector.name, port }
  const mechanism = state.mechanisms.find((m) => m.control.port === port)
  return mechanism && { role: 'mechanism', key: mechanism.id, name: mechanism.name, port }
}

/** Ask the core to close the owner's port; a mechanism control is cleared here (a board reports 'disconnected'). */
export function disconnect(owner: PortOwner, call: Call, dispatch: Dispatch<Action>): void {
  call('device/disconnect', { role: owner.role, device_key: owner.key, port: owner.port })
  if (owner.role === 'mechanism') dispatch({ type: 'mechanism/control', id: owner.key, state: 'none', port: null })
}

/**
 * What removing a board takes with it: every sensor on it (`removed`), those attached to a mechanism among them
 * (`attached`, their attachment goes too; a MY 기구's saved plates stay). A board a product profile set up keeps its
 * sensors (`product`) and is not removed here.
 */
export function collectorSensorDependencies(groups: SensorGroup[], boardKey: string) {
  const sensors = groups.filter((group) => group.board === boardKey)
  const own = sensors.filter((group) => !group.product)
  return {
    removed: own.map(({ id }) => id),
    attached: own.filter((group) => group.mechanismId).map(({ id }) => id),
    product: sensors.filter((group) => group.product).map(({ id }) => id)
  }
}

/** 배정 센서 ×, a sensor dropped on its board in the sidebar: taken off its mechanism (the sensor stays on its board). */
export const detachSensor = (id: string): Action =>
  ({ type: 'groups/update', id, patch: { mechanismId: null, link: null, mount: null, slot: null } })

/** Core independently rejects device/forget if this port has been reconnected. */
export function forgetDisconnectedCollector(key: string, call: Call, dispatch: Dispatch<Action>, onResult: (res: Res) => void): void {
  call('device/forget', { role: 'collector', device_key: key }, (res) => {
    if (res.status === 'accepted') return
    if (res.status === 'applied') dispatch({ type: 'collector/remove', key })
    onResult(res)
  })
}

/** Remove only after the backend has closed and forgotten the source. Failed requests keep the local entry. */
export function forgetCollector(collector: Collector, call: Call, dispatch: Dispatch<Action>, onResult: (res: Res) => void): void {
  const forget = (): void => forgetDisconnectedCollector(collector.key, call, dispatch, onResult)
  if (collector.link === 'disconnected') forget()
  else call('device/disconnect', { role: 'collector', device_key: collector.key, port: collector.port }, (res) => {
    if (res.status === 'accepted') return
    if (res.status === 'applied') forget()
    else onResult(res)
  })
}

/** 연결 끊기 confirmation, over the dialog that asked for it. */
export function ConfirmDisconnect(props: { owner: PortOwner; onConfirm: () => void; onCancel: () => void }): ReactElement {
  return (
    <ConfirmDialog
      panelId="confirm_device_disconnect"
      title="연결을 끊을까요?"
      subtitle={`${props.owner.name} · ${props.owner.port}`}
      message={props.owner.role === 'collector' ? '센서 값 수신이 멈춥니다. 센서 구성은 남습니다.' : '파지·놓기 명령을 보낼 수 없게 됩니다.'}
      confirm="연결 끊기"
      onConfirm={props.onConfirm}
      onCancel={props.onCancel}
    />
  )
}

/** Ask the core to open a mechanism's control port (mock: the control turns 'mock' when applied). */
export function connectControl(id: string, port: string, call: Call, dispatch: Dispatch<Action>): void {
  dispatch({ type: 'mechanism/control', id, state: 'connecting', port })
  call('device/connect', { role: 'mechanism', port, device_key: id }, (res) => {
    if (res.status === 'applied') dispatch({ type: 'mechanism/control', id, state: 'mock', port })
    if (res.status === 'rejected') dispatch({ type: 'mechanism/control', id, state: 'none', port: null })
  })
}

/** First unused board name: mcu0, mcu1, … */
function nextKey(state: AppState): string {
  let n = 0
  while (state.collectors.some((c) => c.key === `mcu${n}`)) n += 1
  return `mcu${n}`
}

export function pickCollectorPort(ports: PortInfo[], busy: Set<string>, current: string, firmwarePort?: string): string {
  const available = (path: string): boolean => !busy.has(path) && ports.some((port) => port.path === path)
  if (firmwarePort) return available(firmwarePort) ? firmwarePort : ''
  if (available(current)) return current
  return ports.find((port) => !busy.has(port.path))?.path ?? ''
}

/** Core checks the USB identity before accepting a firmware handoff. */
export function firmwareCollectorReply(isCurrent: () => boolean, onAccepted: () => void,
  onFinished: (res: Res, accepted: boolean) => void): (res: Res) => void {
  let accepted = false
  return (res) => {
    if (!isCurrent()) return
    if (!accepted && (res.status === 'accepted' || res.status === 'applied')) {
      accepted = true
      onAccepted()
    }
    if (res.status !== 'accepted') onFinished(res, accepted)
  }
}

function PortList(props: {
  ports: PortInfo[] | null
  searching: boolean
  selected: string
  busy?: Set<string>
  /** Who holds a busy port; its row offers 연결 끊기. */
  ownerOf: (path: string) => PortOwner | undefined
  onDisconnect: (owner: PortOwner) => void
  /** 장치 설정 for the device holding a port. */
  onSettings: (owner: PortOwner) => void
  onSelect: (path: string) => void
  onRefresh: () => void
}): ReactElement {
  return (
    <div className="field">
      <div className="field-head">
        <span className="field-label">포트</span>
        <button type="button" className={`link-button refresh ${props.searching ? 'searching' : ''}`} disabled={props.searching} aria-busy={props.searching} onClick={props.onRefresh}>
          <RefreshIcon /> {props.searching ? '찾는 중…' : '다시 찾기'}
        </button>
      </div>
      {/* While searching again the previous list stays, dimmed. */}
      <div className={`port-list ${props.searching && props.ports ? 'stale' : ''}`} role="radiogroup" aria-label="포트" aria-busy={props.searching}>
        {props.ports === null && <p className="muted">포트를 찾는 중…</p>}
        {props.ports?.length === 0 && <p className="muted">사용 가능한 포트가 없습니다. USB 연결을 확인하세요.</p>}
        {props.ports?.map((port) => {
          const owner = props.busy?.has(port.path) ? props.ownerOf(port.path) : undefined
          // The radio, path and info pick the port; the gear and the danger 연결 끊기 sit outside that label, at the row's end.
          return (
            <div key={port.path} className={`port-row ${props.selected === port.path ? 'selected' : ''}`}>
              <label className="port-pick">
                <input type="radio" name="port" checked={props.selected === port.path} disabled={Boolean(owner)} onChange={() => props.onSelect(port.path)} />
                <strong>{port.path}</strong>
                <span title={owner ? `${owner.name} 사용 중` : port.info}>{owner ? `${owner.name} 사용 중` : port.info}</span>
              </label>
              {owner && (
                <button
                  type="button"
                  className="icon-button port-gear"
                  aria-label={`${owner.name} 설정`}
                  title={owner.role === 'mechanism' ? '기구 설정' : '장치 설정'}
                  onClick={() => props.onSettings(owner)}
                >
                  <GearIcon />
                </button>
              )}
              {owner && (
                <button type="button" className="btn small danger-outline port-off" onClick={() => props.onDisconnect(owner)}>
                  연결 끊기
                </button>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export type Status = { state: StepState; title: string; detail: string }

/** The core's raw serial error (`sensor/link.detail`) as a sentence a user can act on. Matched by error class and the
 * trailing Windows error number, not the localized Windows text; anything unrecognized is shown as is. */
export function reasonText(detail: string): string {
  const winerror = Number(/,\s*(\d+)\)+\s*$/.exec(detail)?.[1])
  if (detail.includes('ClearCommError') || winerror === 22) return 'USB가 분리됐습니다'
  if (detail.includes('PermissionError') || winerror === 5) return '다른 프로그램이 포트 사용 중'
  if (detail.includes('FileNotFoundError') || winerror === 2) return '포트를 찾을 수 없습니다'
  if (winerror === 121) return '장치 응답 없음 (센서 포트가 맞는지 확인)'
  if (detail.includes('pyserial')) return '코어에 pyserial 없음'
  return detail
}

/** One status line that changes as a board connection advances (2-3 / 2-3F). */
export function connectStatus(collector: Collector): Status {
  const { link, lastFrameAt, port, channels } = collector
  if (link === 'connected' && collector.data === 'error') return { state: 'warn', title: '수신 데이터 오류', detail: collector.inputError ?? '' }
  if (link === 'connected' && collector.linkInfo?.profile_unknown) return { state: 'warn', title: '헤더 대기 · 프로필 미확인', detail: `${port} 열림` }
  if (link === 'connected' && lastFrameAt && collector.data === 'fresh') return { state: 'done', title: '연결됨', detail: `${channels.length}채널 수신 (${channelRange(channels)})` }
  if (link === 'connected') return { state: 'active', title: '정상 행 확인 중…', detail: `${port} 열림` }
  if (link === 'no_data') return { state: 'warn', title: '데이터가 들어오지 않습니다', detail: `${port}는 열렸지만 정상 행이 없습니다. 보드 전원과 케이블을 확인하세요.` }
  // The core's reason (포트 사용 중·USB 분리 등) when it gave one; a normal 해제 has none.
  if (link === 'disconnected') return { state: 'warn', title: '연결이 끊겼습니다', detail: collector.linkInfo?.detail ? reasonText(collector.linkInfo.detail) : `${port} 포트가 닫혔습니다` }
  return { state: 'active', title: '포트 여는 중…', detail: `${port} 연결 중` }
}

/** 기구 tab footer: the control port opening, then connected (mock). */
function controlStatus(mechanism: Mechanism): Status {
  const port = mechanism.control.port ?? ''
  if (mechanism.control.state === 'mock') return { state: 'done', title: '제어 연결됨', detail: `${port} 열림 (모의)` }
  return { state: 'active', title: '포트 여는 중…', detail: `${port} 연결 중` }
}

/** Footer status (left) shown while the connect button turns into 연결 중… / 완료 / 다시 연결. */
export const FootStatus = ({ status }: { status: Status }): ReactElement => (
  <ol className="steps status-line push-left" aria-live="polite">
    <Step key={status.title} {...status} />
  </ol>
)

export function DeviceDialog(props: {
  state: AppState
  dispatch: Dispatch<Action>
  call: Call
  initialTab: DeviceTab
  mechanismId: string | null
  /** Show this board's connection progress instead of the form for a new board. */
  boardKey: string | null
  /** An upload result with its board identity freshly resolved by the core. */
  firmwareView?: FirmwareView
  savedProfileFormat?: (boardKey: string) => SensorInputFormat | undefined
  /** Gear on a busy port: 장치 설정 for the device holding it. */
  onSettings: (owner: PortOwner) => void
  /** Right after 기구 추가: the 기구 tab only, without the 기구 / 수집 보드 switch. */
  mechanismOnly?: boolean
  /** 기구 tab without any mechanism: add one (프리셋). */
  onAddMechanism: () => void
  onRosSettings?: () => void
  onCollectorReady?: (key: string) => void
  onClose: () => void
}): ReactElement {
  const { state, dispatch, call, firmwareView } = props
  const [tab, setTab] = useState<DeviceTab>(props.initialTab)
  const [ports, setPorts] = useState<PortInfo[] | null>(null)
  // The board this dialog is connecting (or was opened for); its status shows in the footer.
  const [progressKey, setProgressKey] = useState(firmwareView?.device_key ?? props.boardKey)
  const [port, setPort] = useState(() => firmwareView?.port ?? state.collectors.find((c) => c.key === props.boardKey)?.port ?? '')
  const [key, setKey] = useState(() => firmwareView?.device_key ?? nextKey(state))
  const [formatOverride, setInputFormat] = useState<SensorInputFormat | null>(null)
  const [mechanismId, setMechanismId] = useState(props.mechanismId)
  // 연결 끊기 on a busy port waits for the confirmation.
  const [off, setOff] = useState<PortOwner | null>(null)
  const [firmwareOpening, setFirmwareOpening] = useState(false)
  const [firmwareNotice, setFirmwareNotice] = useState('')
  const firmwareRequest = useRef<symbol | null>(null)
  useEffect(() => () => { firmwareRequest.current = null }, [])
  const mechanism = state.mechanisms.find((m) => m.id === mechanismId) ?? state.mechanisms[0]
  const progress = state.collectors.find((c) => c.key === progressKey)
  // While a board connects its name is fixed; a retry (other port too) keeps that name. A replay port names its own.
  const portKey = ports?.find((p) => p.path === port)?.device_key
  const boardName = progress?.key ?? portKey ?? key
  const inputFormat = firmwareView?.input_format ?? formatOverride ?? progress?.inputFormat ?? props.savedProfileFormat?.(boardName) ?? DEFAULT_SENSOR_INPUT_FORMAT
  // A retry reuses the board's own port, so it is not "busy" for this dialog.
  const replacing = progress?.key ?? null

  const [searching, setSearching] = useState(true)
  const findPorts = (): void => {
    setSearching(true)
    call('device/ports', {}, (res) => {
      if (res.status === 'accepted') return
      setSearching(false)
      if (res.status !== 'applied' || !Array.isArray(res.result)) {
        if (firmwareView) { setPorts([]); setPort('') }
        return
      }
      const found = res.result as PortInfo[]
      const busy = busyPorts(state, firmwareView?.device_key ?? props.boardKey ?? undefined)
      setPorts(found)
      setPort((current) => pickCollectorPort(found, busy, current, firmwareView?.port))
    })
  }
  useEffect(findPorts, []) // ports are looked up once on open; 다시 찾기 repeats it

  const connectCollector = (path: string, deviceKey: string): void => {
    const info = ports?.find((p) => p.path === path)?.info ?? state.collectors.find((c) => c.key === deviceKey)?.info ?? ''
    const body = { role: 'collector', port: path, device_key: deviceKey, input_format: inputFormat,
      ...(state.collectors.some((collector) => collector.key === deviceKey) ? {} : { auto_layout: true }) }
    const register = (): void => {
      dispatch({ type: 'collector/request', key: deviceKey, port: path, info, inputFormat, autoLayout: true })
      setProgressKey(deviceKey)
    }
    const reject = (res: Res): void => dispatch({ type: 'collector/error', key: deviceKey, detail: res.detail ?? '연결 거절' })
    if (!firmwareView) {
      register()
      call('device/connect', body, (res) => {
        if (res.status === 'rejected') reject(res)
      })
      return
    }

    if (firmwareRequest.current !== null) return
    const request = Symbol()
    firmwareRequest.current = request
    setFirmwareOpening(true)
    setFirmwareNotice('')
    call('device/connect', { ...body, firmware_job_id: firmwareView.id },
      firmwareCollectorReply(() => firmwareRequest.current === request, register, (res, accepted) => {
        firmwareRequest.current = null
        setFirmwareOpening(false)
        if (accepted && res.status === 'rejected') reject(res)
        else if (res.status !== 'applied') setFirmwareNotice(res.detail || '업로드한 보드의 연결 결과를 확인하지 못했습니다.')
      }))
  }

  const close = (): void => {
    firmwareRequest.current = null
    props.onClose()
  }

  // 기구 tab: no port is picked for the user; without one the button skips (the mechanism stays unconnected).
  const [controlPort, setControlPort] = useState('')

  const keyTaken = !progress && state.collectors.some((c) => c.key === boardName)
  const keyValid = KEY_PATTERN.test(boardName) && !keyTaken
  const status = progress ? connectStatus(progress) : null
  const portOk = Boolean(port) && (!firmwareView || (!searching && port === firmwareView.port))
    && !busyPorts(state, replacing ?? undefined).has(port)
  const collectorPorts = firmwareView && ports ? ports.filter((candidate) => candidate.path === firmwareView.port) : ports
  // The list counts this dialog's own board as busy (연결 끊기 right away) unless a retry may reuse its port.
  const listBusy = busyPorts(state, status?.state === 'warn' ? (replacing ?? undefined) : undefined)
  const control = mechanism?.control

  // The connect button itself turns into 연결 중… → 완료 (or 다시 연결); closing is the dialog's ×.
  let action: ReactElement
  if (tab === 'collector') {
    if (status?.state === 'done')
      action = (
        <button type="button" className="btn primary" onClick={() => {
          if (progressKey) props.onCollectorReady?.(progressKey)
          close()
        }}>
          완료
        </button>
      )
    else if (firmwareOpening || status?.state === 'active')
      action = (
        <button type="button" className="btn primary" disabled aria-busy>
          연결 중…
        </button>
      )
    else
      action = (
        <button type="button" className="btn primary" disabled={!portOk || !keyValid} onClick={() => connectCollector(port, boardName)}>
          {status ? '다시 연결' : '연결'}
        </button>
      )
  } else if (!mechanism)
    action = (
      <button type="button" className="btn primary" onClick={props.onAddMechanism}>
        기구 추가
      </button>
    )
  else if (control?.state === 'mock' || (!controlPort && control?.state !== 'connecting'))
    action = (
      <button type="button" className="btn primary" onClick={close}>
        {control?.state === 'mock' ? '완료' : '건너뛰기'}
      </button>
    )
  else
    action = (
      <button
        type="button"
        className="btn primary"
        aria-busy={control?.state === 'connecting'}
        disabled={control?.state === 'connecting' || busyPorts(state, mechanism.id).has(controlPort)}
        onClick={() => connectControl(mechanism.id, controlPort, call, dispatch)}
      >
        {control?.state === 'connecting' ? '연결 중…' : '연결'}
      </button>
    )
  const footStatus = tab === 'collector' ? status : mechanism && control?.state !== 'none' ? controlStatus(mechanism) : null
  const footer = (
    <>
      {footStatus && <FootStatus status={footStatus} />}
      {action}
    </>
  )

  return (
    <Dialog
      panelId="devices"
      title="장치 연결"
      subtitle={tab === 'collector' ? '센서 값을 받을 보드의 포트를 고릅니다.' : '기구 상태 확인·제어용 포트를 고릅니다.'}
      onClose={close}
      footer={footer}
    >
      {!props.mechanismOnly && (
        <div className="segmented" role="tablist" aria-label="장치 종류">
          <button type="button" role="tab" aria-selected={tab === 'mechanism'} onClick={() => setTab('mechanism')}>
            기구
          </button>
          <button type="button" role="tab" aria-selected={tab === 'collector'} onClick={() => setTab('collector')}>
            수집 보드
          </button>
        </div>
      )}

      {tab === 'collector' && (
        <>
          <div className="field">
            <label className="field-label" htmlFor="device-input-format">
              센서 통신
            </label>
            <select id="device-input-format" className="text-input" value={inputFormat} disabled={Boolean(firmwareView) || (!!progress && progress.link !== 'disconnected')} onChange={(e) => setInputFormat(e.target.value as SensorInputFormat)}>
              <option value="motion">Motion · START / HEADER 초기화</option>
              <option value="csv">일반 CSV · 수신 전용</option>
              <option value="csv_v2">CSV v2 · 수신 전용</option>
            </select>
          </div>
          <PortList ports={collectorPorts} searching={searching} selected={port} busy={listBusy} ownerOf={(path) => portOwner(state, path)} onDisconnect={setOff} onSettings={props.onSettings} onSelect={setPort} onRefresh={findPorts} />
          {firmwareView && !searching && !collectorPorts?.length && (
            <p className="notice" role="status">업로드한 보드의 포트를 찾지 못했습니다. 펌웨어 업로드 결과에서 센서 보기를 다시 열어 주세요.</p>
          )}
          {firmwareNotice && <p className="notice" role="status">{firmwareNotice}</p>}
          <div className="field">
            <label className="field-label" htmlFor="device-key">
              장치 이름
            </label>
            <div className="inline">
              <input
                id="device-key"
                className="text-input mono"
                value={boardName}
                disabled={Boolean(progress || portKey || firmwareView?.device_key || firmwareOpening)}
                title={portKey && !progress ? '재생 포트는 이 이름으로만 연결됩니다' : undefined}
                onChange={(event) => setKey(event.target.value.trim())}
              />
              <span className="muted">
                {keyTaken ? '이미 연결된 장치 이름입니다' : KEY_PATTERN.test(boardName) ? `데이터 출처 이름 sensor:${boardName}` : '영문 소문자로 시작하고 영문 소문자·숫자·_만 씁니다'}
              </span>
            </div>
          </div>
        </>
      )}

      {tab === 'mechanism' &&
        (!mechanism ? (
          <p className="notice">등록된 기구가 없습니다</p>
        ) : (
          <>
            <div className="field">
              <label className="field-label" htmlFor="device-mechanism">
                기구
              </label>
              <select id="device-mechanism" className="text-input" value={mechanism.id} onChange={(event) => setMechanismId(event.target.value)}>
                {state.mechanisms.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} · {m.model}
                  </option>
                ))}
              </select>
            </div>
            {props.onRosSettings && <RosSettingsLink mechanism={mechanism} onOpen={props.onRosSettings} />}
            {control?.state === 'mock' ? (
              <p className="notice">
                {mechanism.name} 제어 연결됨 · {control.port}
              </p>
            ) : (
              <PortList ports={ports} searching={searching} selected={controlPort} busy={busyPorts(state)} ownerOf={(path) => portOwner(state, path)} onDisconnect={setOff} onSettings={props.onSettings} onSelect={setControlPort} onRefresh={findPorts} />
            )}
          </>
        ))}
      {off && (
        <ConfirmDisconnect
          owner={off}
          onConfirm={() => {
            disconnect(off, call, dispatch)
            setOff(null)
          }}
          onCancel={() => setOff(null)}
        />
      )}
    </Dialog>
  )
}

const CONTROL_TEXT: Record<Mechanism['control']['state'], string> = { mock: '제어 연결됨(모의)', connecting: '연결 중', none: '연결 안 됨' }
const CONTROL_TONE: Record<Mechanism['control']['state'], Tone> = { mock: 'ok', connecting: 'warn', none: 'muted' }

/**
 * 장치 설정 (a board) / 기구 설정 (a mechanism, also from the ribbon and the mechanism gear): pick a device by name,
 * rename it and manage its port (a disconnected one picks a port again); a mechanism can be deleted here.
 */
export function DeviceSettingsDialog(props: {
  panelId?: 'device_settings' | 'mechanism_settings'
  state: AppState
  dispatch: Dispatch<Action>
  call: Call
  fullSession?: string
  fullUnavailable?: string
  /** Device to pick first, e.g. 'collector:mcu1' or 'mechanism:mech1'. */
  initial?: string
  /** 채널 설정 빌드 for a board (generates the sketch's channel constants). */
  onBuild: (board: string) => void
  /** 센서 추가 with this board picked. */
  onAddSensor: (board: string) => void
  onRosSettings?: () => void
  /** Opened from 장치 연결 (port gear): ‹ goes back there. */
  onBack?: () => void
  onClose: () => void
}): ReactElement {
  const { state, dispatch, call } = props
  const ids = [...state.collectors.map((c) => `collector:${c.key}`), ...state.mechanisms.map((m) => `mechanism:${m.id}`)]
  const [picked, setPicked] = useState(props.initial ?? ids[0] ?? '')
  // A removed device leaves the list; fall back to the first one.
  const current = ids.includes(picked) ? picked : (ids[0] ?? '')
  const collector = state.collectors.find((c) => `collector:${c.key}` === current)
  const mechanism = state.mechanisms.find((m) => `mechanism:${m.id}` === current)
  const full = useMotionFull(call, collector?.key, props.fullSession)
  const fullLocked = full.controls.locked
  const fullReason = full.controls.reason ?? undefined
  const connectionLocked = fullLocked && !full.controls.canReconnect
  const connectionLockedNow = () => {
    const controls = full.currentControls()
    return controls.locked && !controls.canReconnect
  }
  const showFull = Boolean(collector && (collector.inputFormat === 'motion' ||
    collector.frame?.payload.motion_wire_version === 1 || full.view.inspection?.supported || full.view.inspection?.job || fullLocked))
  const sensors = state.groups.filter((g) => (collector ? g.board === collector.key : g.mechanismId === mechanism?.id)).map((g) => g.id)
  const [off, setOff] = useState<PortOwner | null>(null)
  const [draft, setDraft] = useState<string | null>(null)
  // 제거 always waits for this confirmation.
  const [removing, setRemoving] = useState<Collector | null>(null)
  // 기구 삭제 waits for its confirmation too.
  const [deleting, setDeleting] = useState<Mechanism | null>(null)
  const deletingSensors = deleting ? state.groups.filter((g) => g.mechanismId === deleting.id).map((g) => g.id) : []
  const [removalPending, setRemovalPending] = useState(false)
  const [removalNote, setRemovalNote] = useState('')
  const [ports, setPorts] = useState<PortInfo[] | null>(null)
  const [port, setPort] = useState('')
  const refreshPorts = (): void => call('device/ports', {}, (res) => {
    setPorts(res.status === 'applied' ? (res.result as PortInfo[]) : [])
  })
  useEffect(refreshPorts, [])

  const name = collector?.name ?? mechanism?.name ?? ''
  const others = collector ? state.collectors.filter((c) => c !== collector).map((c) => c.name) : state.mechanisms.filter((m) => m !== mechanism).map((m) => m.name)
  const problem = draft === null ? null : nameProblem(draft, others)
  const commit = (): void => {
    if (draft === null || problem || full.currentControls().locked) return
    if (draft.trim() !== name) {
      if (collector) dispatch({ type: 'collector/rename', key: collector.key, name: draft })
      else if (mechanism) dispatch({ type: 'mechanism/rename', id: mechanism.id, name: draft })
    }
    setDraft(null)
  }

  // The port in use while connected; once disconnected, a free port is picked again here.
  const own = collector?.port ?? mechanism?.control.port ?? ''
  const connected = collector ? collector.link !== 'disconnected' : mechanism?.control.state !== 'none'
  const busy = busyPorts(state, collector?.key ?? mechanism?.id)
  const free = (path: string): boolean => Boolean(path) && !busy.has(path) && Boolean(ports?.some((p) => p.path === path))
  const chosen = free(port) ? port : free(own) ? own : (ports?.find((p) => !busy.has(p.path))?.path ?? '')
  const connect = (): void => {
    const controls = full.currentControls()
    if (controls.locked && !controls.canReconnect) return
    if (collector) {
      const observed = collector.frame?.payload.source_profile
      const inputFormat = controls.canReconnect ? 'motion' : collector.inputFormat ?? (isSensorInputFormat(observed) ? observed : 'csv')
      dispatch({ type: 'collector/request', key: collector.key, port: chosen, info: ports?.find((p) => p.path === chosen)?.info ?? collector.info, inputFormat })
      call('device/connect', { role: 'collector', port: chosen, device_key: collector.key, input_format: inputFormat }, (res) => {
        if (res.status === 'rejected') dispatch({ type: 'collector/error', key: collector.key, detail: res.detail ?? '연결 거절' })
      })
    } else if (mechanism) connectControl(mechanism.id, chosen, call, dispatch)
  }
  // 제거 takes the board's sensors with it (and their attachments to mechanisms), after its confirmation says so.
  const { removed, attached, product } = collector ? collectorSensorDependencies(state.groups, collector.key) : { removed: [], attached: [], product: [] }
  const remove = (c: Collector): void => {
    if (full.currentControls().locked) return
    setRemovalPending(true)
    forgetCollector(c, call, dispatch, (res) => {
      setRemovalPending(false)
      // The board is gone: close rather than fall back to the next device (which turned this into 기구 설정).
      if (res.status === 'applied') props.onClose()
      else setRemovalNote(res.detail ?? '장치 제거 결과를 확인하지 못했습니다')
    })
  }

  const connection = connected ? (
    <button type="button" className="btn" disabled={connectionLocked} title={connectionLocked ? fullReason : undefined}
      onClick={() => { if (!connectionLockedNow()) setOff({ role: collector ? 'collector' : 'mechanism', key: collector?.key ?? mechanism!.id, name, port: own }) }}>
      연결 끊기
    </button>
  ) : (
    <button type="button" className="btn primary" disabled={!chosen || connectionLocked}
      title={connectionLocked ? fullReason : undefined} onClick={connect}>
      연결
    </button>
  )
  // Closing is the dialog's ×; the footer holds actions only (removal on the left, like 기구 삭제).
  let footer: ReactElement | null = null
  if (collector)
    footer = (
      <>
        <button
          type="button"
          className="btn danger-outline push-left-btn"
          disabled={product.length > 0 || removalPending || fullLocked}
          aria-busy={removalPending}
          title={
            fullReason ?? (product.length
              ? `제품 프로필이 적용된 보드입니다(${product.join(', ')}). 제품 설치 설정에서 변경하세요`
              : removed.length
                ? `연결을 끊고 목록에서 제거합니다. 이 보드의 센서(${removed.join(', ')})도 삭제됩니다`
                : '연결을 끊고 목록에서 제거합니다')
          }
          onClick={() => {
            if (full.currentControls().locked) return
            setRemoving(collector) // 제거 always waits for its confirmation
          }}
        >
          {removalPending ? '제거 중…' : '제거'}
        </button>
        {connection}
      </>
    )
  else if (mechanism)
    footer = (
      <>
        <button
          type="button"
          className="btn danger-outline push-left-btn"
          title={sensors.length ? `배정된 센서(${sensors.join(', ')})는 미배정 센서로 남습니다` : undefined}
          onClick={() => setDeleting(mechanism)}
        >
          기구 삭제
        </button>
        {connection}
      </>
    )

  return (
    <Dialog
      panelId={props.panelId ?? 'device_settings'}
      closeReason={() => removalPending || full.view.pending ? 'operation_pending' : draft !== null ? 'unsaved_edits' : undefined}
      title={mechanism ? '기구 설정' : '장치 설정'}
      onBack={props.onBack}
      subtitle={collector ? '수집 보드' : mechanism?.model}
      onClose={props.onClose}
      footer={footer}
    >
      {removalNote && <p role="status">{removalNote}</p>}
      {!ids.length ? (
        <p className="notice">등록된 장치가 없습니다</p>
      ) : (
        <>
          <div className="field">
            <label className="field-label" htmlFor="settings-device">
              장치
            </label>
            <div className="device-pick">
              {draft === null ? (
                <select id="settings-device" className="text-input" value={current}
                  disabled={Boolean(full.view.pending)} onChange={(event) => setPicked(event.target.value)}>
                  {state.collectors.length > 0 && (
                    <optgroup label="수집 보드">
                      {state.collectors.map((c) => (
                        <option key={c.key} value={`collector:${c.key}`}>
                          {c.name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {state.mechanisms.length > 0 && (
                    <optgroup label="기구">
                      {state.mechanisms.map((m) => (
                        <option key={m.id} value={`mechanism:${m.id}`}>
                          {m.name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              ) : (
                <input
                  id="settings-device"
                  className="text-input"
                  autoFocus
                  value={draft}
                  disabled={fullLocked}
                  maxLength={NAME_MAX}
                  aria-invalid={Boolean(problem)}
                  onChange={(event) => setDraft(event.target.value)}
                  onBlur={() => (problem ? setDraft(null) : commit())}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') commit()
                    if (event.key === 'Escape') {
                      event.preventDefault() // cancels the rename, not the dialog
                      setDraft(null)
                    }
                  }}
                />
              )}
              <button
                type="button"
                className="icon-button"
                aria-label="이름 바꾸기"
                aria-pressed={draft !== null}
                disabled={fullLocked}
                title={fullReason ?? '이름 바꾸기'}
                onMouseDown={(event) => event.preventDefault()} // keeps the input from blurring first
                onClick={() => {
                  if (full.currentControls().locked) return
                  if (draft === null) setDraft(name)
                  else commit()
                }}
              >
                <EditIcon />
              </button>
            </div>
            {problem && <ErrorText inline>{problem}</ErrorText>}
          </div>
          {props.onRosSettings && mechanism && <RosSettingsLink mechanism={mechanism} onOpen={props.onRosSettings} />}
          <div className="field">
            <label className="field-label" htmlFor="settings-port">
              포트
            </label>
            {connected ? (
              // The port in use with the connection state beside it: the one thing to check first.
              <p id="settings-port" className="port-current">
                <strong className="mono">{own}</strong>
                <span className="muted">{collector?.info ?? ports?.find((p) => p.path === own)?.info}</span>
                {collector ? (
                  <StateChip {...describeSensor(toView(props.state, true, null, collector.key))} />
                ) : (
                  mechanism && <StateChip tone={CONTROL_TONE[mechanism.control.state]} text={CONTROL_TEXT[mechanism.control.state]} />
                )}
              </p>
            ) : (
              <select id="settings-port" className="text-input mono" value={chosen} disabled={connectionLocked}
                title={connectionLocked ? fullReason : undefined} onChange={(event) => setPort(event.target.value)}>
                {ports === null && <option value="">포트 찾는 중…</option>}
                {ports?.length === 0 && <option value="">사용 가능한 포트 없음</option>}
                {ports?.map((p) => {
                  const owner = busy.has(p.path) ? portOwner(state, p.path) : undefined
                  return (
                    <option key={p.path} value={p.path} disabled={Boolean(owner)}>
                      {p.path} · {owner ? `${owner.name} 사용 중` : p.info}
                    </option>
                  )
                })}
              </select>
            )}
            {!connected && full.controls.canReconnect && (
              <button type="button" className="btn small" onClick={refreshPorts}>포트 새로고침</button>
            )}
          </div>
          {collector && (
            <>
              <dl className="detail-list">
                <dt>출력 채널</dt>
                <dd className="mono">{collector.channels.length ? channelRange(collector.channels) : '—'}</dd>
                <dt>센서</dt>
                <dd className="sensor-line">
                  <span className="mono">{sensors.length ? sensors.join(', ') : '없음'}</span>
                  <button type="button" className="btn small" disabled={fullLocked} title={fullReason}
                    onClick={() => { if (!full.currentControls().locked) props.onAddSensor(collector.key) }}>
                    센서 추가
                  </button>
                </dd>
              </dl>
              {showFull && (
                <MotionFullPanel key={JSON.stringify([props.fullSession, collector.key])} model={full} boardName={name}
                  unavailable={props.fullUnavailable ?? (removalPending ? '장치 제거를 처리하는 중입니다.' : undefined)} />
              )}
              {/* Timing, sequence and source fields are for checking the link, not for everyday use: folded away. */}
              <details className="more-info">
                <summary>고급 · 진단</summary>
                <dl className="detail-list">
                  <dt>데이터 출처</dt>
                  <dd className="mono">sensor:{collector.key}</dd>
                  <dt>마지막 GUI 수신</dt>
                  <dd className="mono">{collector.lastFrameAt ?? '—'}</dd>
                  <dt>마지막 원본 수신 (PC 단조 μs)</dt>
                  <dd className="mono">{collector.frame?.t_host_us ?? '—'}</dd>
                  <dt>장치 스캔 시작 (ms)</dt>
                  <dd className="mono">{collector.frame?.t_device_ms ?? '—'}</dd>
                  <dt>데이터 출처 · 순번</dt>
                  <dd className="mono">{collector.frame?.source ?? '—'} · {collector.frame?.session ?? '—'} · {collector.frame?.seq ?? '—'}</dd>
                  <dt>프로필 · 메시지 버전 · 장치 순번</dt>
                  <dd className="mono">{collector.frame?.payload.source_profile ?? '—'} · {collector.frame?.msg_ver ?? '—'} · {collector.frame?.payload.sequence ?? '—'}</dd>
                  <dt>보고된 손실 · 무효 행</dt>
                  <dd className="mono">{collector.linkInfo?.lost ?? '—'} · {collector.linkInfo?.invalid_lines ?? '—'}</dd>
                </dl>
                <button type="button" className="btn small" disabled={fullLocked}
                  title={fullReason ?? '이 보드의 채널 구성을 보드 스케치용 채널 상수로 만듭니다'}
                  onClick={() => { if (!full.currentControls().locked) props.onBuild(collector.name) }}>
                  채널 설정 빌드
                </button>
              </details>
            </>
          )}
          {mechanism && (
            <dl className="detail-list">
              <dt>배정 센서</dt>
              {/* Each sensor's × takes it off this mechanism; it stays on its board (a product profile's stays put). */}
              <dd className="assigned-sensors">
                {sensors.length ? state.groups.filter((g) => g.mechanismId === mechanism.id).map((g) => (
                  <span key={g.id} className="chip mono">
                    {g.id}
                    {!g.product && (
                      <button type="button" className="icon-button" aria-label={`${g.id} 떼기`} title={`${g.id}을(를) 기구에서 뗍니다. 센서는 보드에 남습니다`}
                        onClick={() => dispatch(detachSensor(g.id))}>
                        <CloseIcon />
                      </button>
                    )}
                  </span>
                )) : <span className="mono">없음</span>}
              </dd>
            </dl>
          )}
        </>
      )}
      {off && (
        <ConfirmDisconnect
          owner={off}
          onConfirm={() => {
            if (!connectionLockedNow()) disconnect(off, call, dispatch)
            setOff(null)
          }}
          onCancel={() => setOff(null)}
        />
      )}
      {removing && (
        <ConfirmDialog
          panelId="confirm_remove_collector"
          title="보드를 제거할까요?"
          subtitle={`${removing.name} · ${removing.port}`}
          message={[
            '연결을 끊고 목록에서 제거합니다.',
            removed.length && `이 보드의 센서(${removed.join(', ')})도 함께 삭제됩니다.`,
            attached.length && `기구에 부착된 센서(${attached.join(', ')})는 기구에서도 사라집니다. MY 기구에 저장된 센서판은 남습니다.`,
            '저장된 제품·설정은 유지됩니다.'
          ].filter(Boolean).join('\n')}
          confirm="제거"
          onConfirm={() => {
            remove(removing)
            setRemoving(null)
          }}
          onCancel={() => setRemoving(null)}
        />
      )}
      {deleting && (
        <ConfirmDialog
          panelId="confirm_delete_mechanism"
          title="기구를 삭제할까요?"
          subtitle={deleting.name}
          message={`기구가 목록에서 사라집니다.${deleting.control.state !== 'none' ? ' 제어 포트 연결도 끊깁니다.' : ''}${deletingSensors.length ? ` 배정된 센서(${deletingSensors.join(', ')})는 미배정으로 남습니다.` : ''}`}
          confirm="기구 삭제"
          onConfirm={() => {
            if (deleting.control.state !== 'none') call('device/disconnect', { role: 'mechanism', device_key: deleting.id, port: deleting.control.port })
            dispatch({ type: 'mechanism/remove', id: deleting.id })
            setDeleting(null)
            // The mechanism is gone: close rather than fall back to the first device (which turned this into a board's 장치 설정).
            props.onClose()
          }}
          onCancel={() => setDeleting(null)}
        />
      )}
    </Dialog>
  )
}
