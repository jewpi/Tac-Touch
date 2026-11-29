import { renderToStaticMarkup } from 'react-dom/server'
import type { ComponentProps } from 'react'
import { expect, it } from 'vitest'
import { RecordingsDialog } from './RecordingsDialog'

function render(overrides: Partial<ComponentProps<typeof RecordingsDialog>> = {}): string {
  return renderToStaticMarkup(<RecordingsDialog list={{ state: 'ready', items: [] }}
    busy={false} recordingInProgress={false} activeRecordingId={null} canBrowseFiles onLoad={() => {}}
    onBrowse={() => {}} onClose={() => {}} {...overrides} />)
}

it('lists records newest first and displays the scenario name, outcome and record duration', () => {
  const html = render({ list: { state: 'ready', items: [
    { id: 'older-manual', started_at: '2026-11-22T05:00:00Z', duration_us: 42_943_431 },
    { id: 'latest-auto', started_at: '2026-11-22T06:00:00Z', complete: true, origin: 'scenario',
      scenario_runs: [{ run_id: 'run-1', scenario_id: 'grasp-cylinder', display_name: '실린더 파지', state: 'succeeded' }] },
  ] } })
  expect(html.indexOf('latest-auto')).toBeLessThan(html.indexOf('older-manual'))
  expect(html).toContain('실린더 파지 (완료)')
  expect(html).toContain('42.94초')
  expect(html).toContain('파일 찾아보기…')
  expect(html).toContain('폴더 찾아보기…')
})

it('keeps native file and folder browsing available during list loading and Core errors', () => {
  const loading = render({ list: { state: 'loading' } })
  expect(loading).toContain('기록 목록을 불러오는 중…')
  expect(loading).not.toContain('저장된 기록이 없습니다.')
  const failed = render({ list: { state: 'error', detail: '코어 연결 대기 중' } })
  expect(failed).toContain('코어 연결 대기 중')
  for (const html of [loading, failed]) {
    expect(html).toMatch(/<button\b[^>]*\bclass="btn"(?![^>]*\bdisabled\b)[^>]*>파일 찾아보기…<\/button>/)
    expect(html).toMatch(/<button\b[^>]*\bclass="btn"(?![^>]*\bdisabled\b)[^>]*>폴더 찾아보기…<\/button>/)
  }
})

it('shows recording in progress and incomplete records separately and blocks opening during recording', () => {
  const html = render({ recordingInProgress: true, activeRecordingId: 'current', list: { state: 'ready', items: [
    { id: 'current', complete: false }, { id: 'unfinished', complete: false }, { id: 'finished', complete: true },
  ] } })
  expect(html).toContain('>기록 중</span>')
  expect(html).toContain('>미완료</span>')
  expect(html.match(/<button\b[^>]*\bclass="recording-item"[^>]*\bdisabled=""/g)).toHaveLength(3)
  expect(html).toMatch(/<button\b[^>]*\bdisabled=""[^>]*>파일 찾아보기…<\/button>/)
})
