import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { appReducer, initialState, PRESETS, type AppState } from '../../state/app'
import { AttachDialog } from './AttachDialog'

// PRESETS: [0] AG-160-95 gripper and [1] ORCA hand have default spots, [2] Nova 2 does not.
const stateWith = (preset: (typeof PRESETS)[number]): AppState => ({
  ...appReducer(initialState, { type: 'mechanism/add', preset }),
  groups: [{ id: 'S1', name: 'S1', board: 'mcu0', channels: [0], kinds: { 0: 'shear' },
    rows: 1, cols: 1, mechanismId: 'mech1', link: null, mount: null }]
})
const gripper = stateWith(PRESETS[0])
const arm = stateWith(PRESETS[2])

// The steps after the first start with a › icon (ChevronRightIcon); the checks read the step labels without it.
const render = (element: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(element).replace(/<svg[^]*?<\/svg>/g, '')
const props = { groupId: 'S1', mechanismId: 'mech1', dispatch: () => {}, onClose: () => {} }

describe('attachment entry steps', () => {
  it('opens at the link when a chosen mechanism has no default spots', () => {
    const html = render(<AttachDialog {...props} state={arm} chosen />)
    expect(html).toContain('aria-current="step">링크</li>')
    expect(html).not.toContain('기본 위치')
  })

  it('offers 기본 위치 (checked) or 직접 수정 first for a hand or gripper, with 완료 instead of the steps', () => {
    for (const html of [render(<AttachDialog {...props} state={gripper} chosen />), render(<AttachDialog {...props} state={gripper} />)]) {
      expect(html).toMatch(/<input type="radio" name="attach-mode" checked=""[^>]*\/>기본 위치/)
      expect(html).toContain('직접 수정')
      expect(html).toContain('>완료</button>')
      expect(html).not.toContain('aria-current="step"')
    }
  })

  it('keeps a drag entry without defaults at the mechanism step and a clicked face at the placement step', () => {
    expect(render(<AttachDialog {...props} state={arm} />)).toContain('aria-current="step">기구</li>')
    expect(render(<AttachDialog {...props} state={gripper} at={{ link: 'left_finger', face: '+X' }} />)).toContain('aria-current="step">위치</li>')
  })
})
