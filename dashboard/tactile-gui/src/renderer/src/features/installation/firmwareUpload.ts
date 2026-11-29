import type { ApplicationCall } from '../../api/client'
import type { Res } from '../../contracts/protocol'
import { hasFirmwareReceptionInfo, type FirmwareReceptionInfo } from './FirmwareReceptionDetails'

interface FirmwareBoard {
  port: string
  board: string
  model: string
  version: string
  expected_protocol?: string | null
}

export interface FirmwareTarget extends FirmwareBoard {
  target_id: string
  device_key: string | null
}

export interface FirmwareOptions {
  options: FirmwareTarget[]
  reason: string
}

export interface FirmwareView {
  id: string
  port: string
  device_key: string | null
  input_format: 'csv' | 'csv_v2' | 'motion'
}

export interface FirmwareJob extends FirmwareBoard, FirmwareReceptionInfo {
  id: string
  upload: 'running' | 'succeeded' | 'failed'
  reception: 'pending' | 'checking' | 'confirmed' | 'unverified'
  detail: string
  detected_protocol?: string | null
  header_status?: 'not_configured' | 'waiting' | 'matched' | 'mismatch'
  header_detail?: string
}

const uploadStates: ReadonlySet<unknown> = new Set(['running', 'succeeded', 'failed'])
const receptionStates: ReadonlySet<unknown> = new Set(['pending', 'checking', 'confirmed', 'unverified'])
const headerStates: ReadonlySet<unknown> = new Set(['not_configured', 'waiting', 'matched', 'mismatch'])

const protocolLabels: Readonly<Record<string, string>> = {
  csv: '일반 CSV', csv_v2: '상태 포함 CSV', motion_legacy: '기존 Motion', motion_v1: 'Motion v1'
}

export function firmwareProtocolLabel(protocol: string): string {
  return Object.hasOwn(protocolLabels, protocol) ? protocolLabels[protocol] : protocol
}

function optionalProtocol(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.length > 0 && value.length <= 64)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasBoard(value: unknown): value is FirmwareBoard & Record<string, unknown> {
  return isRecord(value) && ['port', 'board', 'model', 'version'].every((field) => {
    const text = value[field]
    return typeof text === 'string' && text.length > 0
  }) && optionalProtocol(value.expected_protocol)
}

function isFirmwareTarget(value: unknown): value is FirmwareTarget {
  return hasBoard(value) && typeof value.target_id === 'string' && value.target_id.length > 0
    && (value.device_key === null || typeof value.device_key === 'string')
}

export function isFirmwareOptions(value: unknown): value is FirmwareOptions {
  return isRecord(value) && typeof value.reason === 'string' && Array.isArray(value.options) && value.options.every(isFirmwareTarget)
}

export function isFirmwareJob(value: unknown): value is FirmwareJob {
  return hasBoard(value) && typeof value.id === 'string' && value.id.length > 0
    && uploadStates.has(value.upload) && receptionStates.has(value.reception) && typeof value.detail === 'string'
    && optionalProtocol(value.detected_protocol)
    && (value.header_status === undefined || headerStates.has(value.header_status))
    && (value.header_detail === undefined || typeof value.header_detail === 'string')
    && hasFirmwareReceptionInfo(value)
}

export function isFirmwareView(value: unknown): value is FirmwareView {
  return isRecord(value) && typeof value.id === 'string' && value.id.length > 0
    && typeof value.port === 'string' && value.port.length > 0
    && (value.device_key === null || (typeof value.device_key === 'string' && value.device_key.length > 0))
    && (value.input_format === 'csv' || value.input_format === 'csv_v2' || value.input_format === 'motion')
}

export function firmwareTarget(options: FirmwareTarget[], selected: string | null, preferredBoard?: string): FirmwareTarget | undefined {
  if (selected !== null) return options.find((target) => target.target_id === selected)
  if (!preferredBoard) return undefined
  const matches = options.filter((target) => target.device_key === preferredBoard)
  return matches.length === 1 ? matches[0] : undefined
}

export function firmwareInProgress(job: FirmwareJob | null): boolean {
  return job?.upload === 'running' || job?.reception === 'checking'
}

type FirmwareRequest =
  | [kind: 'firmware/options' | 'firmware/status']
  | [kind: 'firmware/upload', target: FirmwareTarget]
  | [kind: 'firmware/view', id: string]

export function requestFirmware(call: ApplicationCall, ...request: FirmwareRequest): Promise<Res> {
  const [kind, target] = request
  const body = kind === 'firmware/upload' ? { port: target.port, target_id: target.target_id }
    : kind === 'firmware/view' ? { id: target } : {}
  return new Promise((resolve) => {
    call(kind, body, (response) => {
      if (response.status !== 'accepted') resolve(response)
    })
  })
}
