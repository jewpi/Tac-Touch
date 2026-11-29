import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { FirmwareReceptionDetails, hasFirmwareReceptionInfo, type FirmwareReceptionInfo } from './FirmwareReceptionDetails'

const identity = { layout: 'mot6010_mux', layout_rev: 1 }
// The order follows the app's demonstration geometry for two 2×2 arrays.
const preview = { rows: 2, cols: 4, channels: [0, 2, 4, 6, 1, 3, 5, 7] }
const info = {
  expected_layout: identity,
  detected_layout: identity,
  display_layout: preview,
  channel_reception: Array.from({ length: 8 }, (_, channel_id) => ({
    channel_id, state: channel_id === 5 ? 'invalid' : 'valid'
  }))
} satisfies FirmwareReceptionInfo

it('shows both Motion v1 layout identities and all eight channels in registered grid order', () => {
  expect(hasFirmwareReceptionInfo(info)).toBe(true)
  const html = renderToStaticMarkup(<FirmwareReceptionDetails info={info} />)
  expect(html).toContain('<dt>등록 배치</dt><dd>mot6010_mux · rev 1</dd>')
  expect(html).toContain('<dt>감지 배치</dt><dd>mot6010_mux · rev 1</dd>')
  expect(html).toContain('aria-label="등록 배치 미리보기 2×4"')
  expect([...html.matchAll(/<strong class="mono">ch(\d+)<\/strong>/g)].map((match) => Number(match[1]))).toEqual(preview.channels)
  expect(html).toMatch(/ch5<\/strong><span class="state-chip warn"><span[^>]*><\/span>유효 값 없음/)
  expect(html).toMatch(/ch0<\/strong><span class="state-chip ok"><span[^>]*><\/span>유효<\/span>/)
})

it('shows a mismatched revision and leaves registered cells unconfirmed without frame evidence', () => {
  const html = renderToStaticMarkup(<FirmwareReceptionDetails info={{
    expected_layout: identity, detected_layout: { ...identity, layout_rev: 2 }, display_layout: preview
  }} />)
  expect(html).toContain('<dt>감지 배치</dt><dd>mot6010_mux · rev 2</dd>')
  expect(html.match(/>미확인<\/span>/g)).toHaveLength(8)
  expect(html).not.toContain('수신 확인에 사용한 프레임')
})

it('renders a status list when a board has no registered grid', () => {
  const html = renderToStaticMarkup(<FirmwareReceptionDetails info={{ channel_reception: [
    { channel_id: 12, state: 'unobserved' }
  ] }} />)
  expect(html).toContain('aria-label="채널별 수신 상태"')
  expect(html).toContain('ch12')
  expect(html).not.toContain('layout-preview')
  expect(renderToStaticMarkup(<FirmwareReceptionDetails info={{}} />)).toBe('')
})

it('accepts older responses and rejects malformed reception or grid data', () => {
  expect(hasFirmwareReceptionInfo({})).toBe(true)
  expect(hasFirmwareReceptionInfo({ expected_layout: null, detected_layout: null, display_layout: null, channel_reception: null })).toBe(true)
  expect(hasFirmwareReceptionInfo({ channel_reception: [{ channel_id: 0, state: 'unknown' }] })).toBe(false)
  expect(hasFirmwareReceptionInfo({ channel_reception: [{ channel_id: 0, state: 'valid' }, { channel_id: 0, state: 'invalid' }] })).toBe(false)
  expect(hasFirmwareReceptionInfo({ expected_layout: { ...identity, layout_rev: 1.5 } })).toBe(false)
  expect(hasFirmwareReceptionInfo({ display_layout: { ...preview, channels: [0, 2, 4, 6, 1, 3, 5, 5] } })).toBe(false)
  expect(hasFirmwareReceptionInfo({ display_layout: { ...preview, cols: 5 } })).toBe(false)
})
