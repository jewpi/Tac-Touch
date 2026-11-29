import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { ApplicationCall, ApplicationState } from '../../api/client'
import { OperationsDialog } from './OperationsDialog'

const application: ApplicationState = {
  connection: 'closed', session: '', messages: new Map(), pending: 0, lastRequest: null
}

const render = (call: ApplicationCall, tab?: 'scenario' | 'library' | 'gripper'): string =>
  renderToStaticMarkup(<OperationsDialog application={application} call={call} replaying={false}
    onClose={() => {}} placement="sidebar" width={400} onPlacement={() => {}} tab={tab} />)

it('defaults to execution and recovery and keeps stop outside the selectable content', () => {
  const call = vi.fn<ApplicationCall>()
  const initial = render(call)
  expect(initial).toMatch(/<button[^>]*role="tab"[^>]*aria-selected="true"[^>]*>시나리오<\/button>/)
  expect(initial).toContain('암·그리퍼 복구 / 리셋')

  for (const html of [initial, render(call, 'library'), render(call, 'gripper')]) {
    expect(html.match(/<button[^>]*role="tab"[^>]*aria-selected="true"/g)).toHaveLength(1)
    expect(html.match(/role="tabpanel"/g)).toHaveLength(3)
    expect(html).toMatch(/<footer[^>]*>.*<button[^>]*>중지 요청<\/button>/)
    expect(html).not.toContain('상태 새로고침')
  }
  expect(call).not.toHaveBeenCalled()
})

it('starts with the scenario combobox closed', () => {
  const html = render(vi.fn<ApplicationCall>())
  expect(html).toMatch(/<button\b(?=[^>]*\brole="combobox")(?=[^>]*\baria-label="시나리오")(?=[^>]*\baria-expanded="false")[^>]*>/)
  expect(html).not.toMatch(/<select\b[^>]*\baria-label="시나리오"/)
})

it('starts with the recovery inputs folded and keeps primary controls outside disclosures', () => {
  const html = render(vi.fn<ApplicationCall>())
  const recovery = [...html.matchAll(/<details\b([^>]*)>(.*?)<\/details>/g)]
    .find((section) => section[2].includes('복구 입력칸'))
  expect(recovery?.[2]).toContain('로봇암 장비 출처')
  expect(recovery?.[1]).not.toMatch(/\bopen\b/)
  const compact = html.replace(/<details\b[^>]*>.*?<\/details>/g, '')
  expect(compact).toMatch(/<button[^>]*>실행<\/button>/)
  expect(compact).toMatch(/<button[^>]*>암·그리퍼 복구 \/ 리셋<\/button>/)
  expect(compact).toMatch(/<button[^>]*>중지 요청<\/button>/)
})
