import { Fragment, useLayoutEffect, useRef, type ReactElement } from 'react'
import { menuKeys, useMenu } from '../../shared/ui/menu'
import { PANEL_LABEL, type PanelKind } from '../../state/layout'
import type { ChartTarget } from '../../state/tabs'

const SECTIONS: { kind: ChartTarget['kind']; title: string; none: string }[] = [
  { kind: 'sensor', title: '센서', none: '' },
  { kind: 'collector', title: '장치(보드)의 센서 전체', none: '센서 없음' },
  { kind: 'mechanism', title: '기구에 붙은 센서 전체', none: '붙은 센서 없음' }
]

/**
 * 차트 리본 in a custom tab (S15P31C105-237): what to add the chart for — one sensor, every sensor of a board, or
 * every sensor on a mechanism. Ones all on the tab already say 표시 중 and can still be added in another form; a
 * board or mechanism without sensors cannot be picked.
 */
export function ChartTargetMenu(props: { form: PanelKind; targets: ChartTarget[]; onPick: (target: ChartTarget) => void; onClose: () => void }): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  // A press on the ribbon button that opened the menu is left to that button, so pressing it again closes the menu.
  useMenu(ref, props.onClose, '.ribbon-tool-wrap')
  // Under a tool near the window's right edge (a narrow window, a folded group), pulled left to stay on screen.
  useLayoutEffect(() => {
    const box = ref.current
    const over = box ? box.getBoundingClientRect().right - (document.documentElement.clientWidth - 8) : 0
    if (box && over > 0) box.style.left = `${-over}px`
  }, [])
  return (
    <div ref={ref} className="menu-popover chart-target-menu" role="menu" aria-label={`${PANEL_LABEL[props.form]} 추가할 대상`} onKeyDown={menuKeys}>
      {SECTIONS.map(({ kind, title, none }) => {
        const list = props.targets.filter((t) => t.kind === kind)
        if (!list.length) return null
        return (
          <Fragment key={kind}>
            <p className="menu-popover-title">{title}</p>
            {list.map((t) => {
              const note = !t.groupIds.length ? none : t.shown ? '표시 중' : kind === 'sensor' ? '' : `센서 ${t.groupIds.length}개`
              return (
                <button key={t.id} type="button" role="menuitem" disabled={!t.groupIds.length} title={note ? `${t.name} · ${note}` : t.name} onClick={() => props.onPick(t)}>
                  <span className="chart-target-name">{t.name}</span>
                  {note && <span className="chart-target-note">{note}</span>}
                </button>
              )
            })}
          </Fragment>
        )
      })}
    </div>
  )
}
