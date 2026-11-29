import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { FirmwareUploadResult } from './FirmwareUploadDialog'
import { isFirmwareJob, type FirmwareJob } from './firmwareUpload'

const job = {
  id: 'upgrade', port: '/dev/ttyACM0', board: 'nano33iot', model: 'Nano 33 IoT', version: '1.2',
  upload: 'succeeded', reception: 'unverified', detail: '보드가 보내는 헤더가 예상 규격과 다릅니다.',
  expected_protocol: 'motion_v1', detected_protocol: 'motion_legacy', header_status: 'mismatch'
} satisfies FirmwareJob

it('reports upload success independently of a header mismatch and unverified reception', () => {
  expect(isFirmwareJob(job)).toBe(true)
  const html = renderToStaticMarkup(<FirmwareUploadResult job={job} />)
  expect(html).toContain('<dt>업로드</dt><dd>성공</dd>')
  expect(html).toContain('<dt>예상 규격</dt><dd>Motion v1</dd>')
  expect(html).toContain('<dt>감지 규격</dt><dd>기존 Motion</dd>')
  expect(html).toContain('<dt>헤더</dt><dd>불일치</dd>')
  expect(html).toContain('<dt>센서 수신</dt><dd><span class="state-chip warn"><span class="state-dot" aria-hidden="true"></span>확인하지 못함</span></dd>')
})

it('accepts prior responses and validates any optional header state', () => {
  const { expected_protocol, detected_protocol, header_status, ...legacyJob } = job
  expect(isFirmwareJob(legacyJob)).toBe(true)
  expect(isFirmwareJob({ ...legacyJob, header_status: 'unexpected' })).toBe(false)
  expect(isFirmwareJob({ ...legacyJob, detected_protocol: {} })).toBe(false)
})

it('reports a missing header after the reception attempt ends', () => {
  const html = renderToStaticMarkup(<FirmwareUploadResult job={{ ...job, detected_protocol: null, header_status: 'waiting' }} />)
  expect(html).toContain('<dt>헤더</dt><dd>확인하지 못함</dd>')
  expect(html).not.toContain('<dt>감지 규격</dt>')
})
