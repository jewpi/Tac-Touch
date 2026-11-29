import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createApplicationClient, type ApplicationCall } from '../../api/client'
import { Ribbon, type RibbonProps } from '../../app/shell/Ribbon'
import type { Res } from '../../contracts/protocol'
import { createMockCore } from '../../core/mockCore'
import { DeviceDialog, firmwareCollectorReply, pickCollectorPort } from '../devices/DeviceDialog'
import { initialState } from '../../state/app'
import { FirmwareUploadDialog, FirmwareUploadResult } from './FirmwareUploadDialog'
import { firmwareInProgress, firmwareTarget, isFirmwareOptions, isFirmwareView, requestFirmware, type FirmwareTarget } from './firmwareUpload'
import { SensorSettingsDialog } from './SensorSettingsDialog'

const nano: FirmwareTarget = {
  target_id: 'nano-1', port: '/dev/ttyACM1', board: 'nano33iot', model: 'Nano 33 IoT', version: '1.2.3', device_key: 'mcu0'
}
const giga: FirmwareTarget = {
  target_id: 'giga-1', port: '/dev/ttyACM2', board: 'giga-r1', model: 'GIGA R1 WiFi', version: '2.0.1', device_key: null
}
const response = (status: Res['status'], result?: unknown): Res => ({ type: 'res', req_id: 'upload', session: 'test', status, result })

describe('firmware upload', () => {
  it('offers firmware upload in the device ribbon before any sensor is registered', () => {
    const noop = (): void => {}
    const ribbon: RibbonProps = {
      menu: 'connect', open: 'firmware-upload', mechanismMenu: null, hasMechanism: false, hasSensor: false,
      onMechanismMenu: noop, onMechanismSettings: noop, onDevice: noop, onFirmwareUpload: noop, onRosSettings: noop, onSensor: noop,
      onSensorSettings: noop, onScenario: noop, onRecordings: noop, onMcpSettings: noop, canAddPanel: false,
      onAddPanel: noop, onAppSettings: noop, onCollapse: noop
    }
    const buttons = renderToStaticMarkup(<Ribbon {...ribbon} />).match(/<button\b[^>]*>.*?<\/button>/g) ?? []
    const settings = buttons.find((button) => button.includes('<span>센서 설정</span>'))
    const uploadIndex = buttons.findIndex((button) => button.includes('<span>펌웨어 업로드</span>'))
    const upload = buttons[uploadIndex]
    expect(settings).toContain('disabled')
    expect(upload).toContain('aria-pressed="true"')
    expect(upload).not.toContain('disabled')
    expect(buttons[uploadIndex - 1]).toContain('<span>장치 연결</span>')

    const html = renderToStaticMarkup(<SensorSettingsDialog state={initialState} dispatch={noop} onAttach={noop} onClose={noop} />)
    expect(html).toContain('등록된 센서가 없습니다')
    expect(html).not.toContain('펌웨어 업로드')
  })

  it('prefers the matching collector and requires a selection when a collector is absent or ambiguous', () => {
    expect(firmwareTarget([giga, nano], null, 'mcu0')).toBe(nano)
    expect(firmwareTarget([giga], null)).toBeUndefined()
    expect(firmwareTarget([nano, { ...nano, target_id: 'nano-2' }], null, 'mcu0')).toBeUndefined()
    expect(firmwareTarget([nano, giga], giga.target_id, 'mcu0')).toBe(giga)
    expect(firmwareTarget([nano, giga], '', 'mcu0')).toBeUndefined()
    expect(firmwareTarget([nano, giga], 'expired-token', 'mcu0')).toBeUndefined()
    expect(isFirmwareOptions({ options: [{ ...nano, target_id: '' }], reason: '' })).toBe(false)
  })

  it('keeps upload success distinct from verified reception', () => {
    const job = { id: 'upload', port: nano.port, board: nano.board, model: nano.model, version: nano.version,
      upload: 'succeeded', reception: 'unverified', detail: '대상 장치 재연결을 확인하지 못했습니다.' } as const
    const html = renderToStaticMarkup(<FirmwareUploadResult job={job} />)
    expect(html).toContain('<dt>업로드</dt><dd>성공</dd>')
    expect(html).toContain('<dt>센서 수신</dt><dd><span class="state-chip warn"><span class="state-dot" aria-hidden="true"></span>확인하지 못함</span></dd>')
    expect(html).not.toContain('정상 수신')
    expect(firmwareInProgress({ ...job, reception: 'checking' })).toBe(true)
    expect(firmwareInProgress(job)).toBe(false)
  })

  it('offers sensor viewing only after upload and reception are confirmed', () => {
    const job = { ...nano, id: 'upload', upload: 'succeeded', reception: 'confirmed', detail: '' } as const
    const onView = vi.fn()
    expect(renderToStaticMarkup(<FirmwareUploadResult job={job} onView={onView} />)).toContain('센서 보기</button>')
    expect(renderToStaticMarkup(<FirmwareUploadResult job={{ ...job, reception: 'unverified' }} onView={onView} />)).not.toContain('센서 보기')
    expect(renderToStaticMarkup(<FirmwareUploadResult job={job} onView={onView} viewing />)).toContain('disabled="" aria-busy="true">센서 찾는 중…</button>')
    expect(onView).not.toHaveBeenCalled()
  })

  it('resolves the upload job into a connection form locked to the verified port and format', async () => {
    const view = { id: 'upload', port: '/dev/ttyACM9', device_key: 'mcu0', input_format: 'motion' } as const
    const call = vi.fn<ApplicationCall>((_kind, _body, reply) => {
      reply?.(response('accepted'))
      reply?.(response('applied', view))
    })
    await expect(requestFirmware(call, 'firmware/view', view.id)).resolves.toMatchObject({ status: 'applied', result: view })
    expect(call).toHaveBeenCalledWith('firmware/view', { id: view.id }, expect.any(Function))
    expect(isFirmwareView(view)).toBe(true)
    expect(isFirmwareView({ ...view, input_format: 'motion_v1' })).toBe(false)
    const ports = [{ path: nano.port, info: '다른 보드' }, { path: view.port, info: '업로드한 보드' }]
    expect(pickCollectorPort(ports, new Set(), nano.port, view.port)).toBe(view.port)
    expect(pickCollectorPort(ports.slice(0, 1), new Set(), view.port, view.port)).toBe('')
    expect(pickCollectorPort(ports, new Set([view.port]), view.port, view.port)).toBe('')
    expect(pickCollectorPort(ports.slice(0, 1), new Set(), view.port)).toBe(nano.port)
    const html = renderToStaticMarkup(<DeviceDialog state={initialState} dispatch={vi.fn()} call={vi.fn()}
      initialTab="collector" mechanismId={null} boardKey={view.device_key} firmwareView={view}
      onSettings={vi.fn()} onAddMechanism={vi.fn()} onClose={vi.fn()} />)
    expect(html).toContain('<select id="device-input-format" class="text-input" disabled="">')
    expect(html).toContain('<option value="motion" selected="">')
    expect(html).toContain('disabled="" value="mcu0"')
    expect(html).toContain('disabled="">연결</button>')
  })

  it('keeps a rejected or closed firmware handoff from registering a collector', () => {
    let current = true
    const register = vi.fn()
    const finish = vi.fn()
    const makeReply = (): ReturnType<typeof firmwareCollectorReply> => firmwareCollectorReply(() => current, register, finish)
    const rejected = response('rejected')
    makeReply()(rejected)
    expect(register).not.toHaveBeenCalled()
    expect(finish).toHaveBeenCalledWith(rejected, false)

    const closed = makeReply()
    current = false
    closed(response('accepted'))
    closed(response('applied'))
    expect(register).not.toHaveBeenCalled()
    expect(finish).toHaveBeenCalledOnce()

    current = true
    const accepted = makeReply()
    const applied = response('applied')
    accepted(response('accepted'))
    accepted(applied)
    expect(register).toHaveBeenCalledOnce()
    expect(finish).toHaveBeenLastCalledWith(applied, true)
  })

  it('sends only the confirmed port and target token to the uploader', async () => {
    const call = vi.fn<ApplicationCall>((_kind, _body, reply) => {
      reply?.(response('accepted'))
      reply?.(response('applied', { id: 'upload' }))
    })
    await expect(requestFirmware(call, 'firmware/upload', nano)).resolves.toMatchObject({ status: 'applied' })
    expect(call).toHaveBeenCalledOnce()
    expect(call).toHaveBeenCalledWith('firmware/upload', { port: nano.port, target_id: nano.target_id }, expect.any(Function))
  })

  it('starts with upload disabled and receives an empty catalog from the in-process mock', async () => {
    const html = renderToStaticMarkup(<FirmwareUploadDialog call={vi.fn()} onClose={vi.fn()} />)
    expect(html).toContain('disabled="">업로드 시작</button>')
    const client = createApplicationClient(createMockCore({ stepMs: 0 }))
    const call: ApplicationCall = (kind, body, callback) => { client.request(kind, body, callback) }
    try {
      await expect(requestFirmware(call, 'firmware/options')).resolves.toMatchObject({ status: 'applied', result: { options: [], reason: '설치 가능한 펌웨어가 없습니다.' } })
      await expect(requestFirmware(call, 'firmware/status')).resolves.toMatchObject({ status: 'applied' })
    } finally {
      client.dispose()
    }
  })
})
