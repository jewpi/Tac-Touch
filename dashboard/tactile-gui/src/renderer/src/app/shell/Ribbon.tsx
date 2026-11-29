import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { useMenu } from '../../shared/ui/menu'
import { PANEL_LABEL, type PanelKind } from '../../state/layout'
import {
  AppSettingsIcon,
  CHART_FORM_ICONS,
  ChevronLeftIcon,
  ChevronRightIcon,
  DeviceConnectIcon,
  FirmwareUploadIcon,
  McpConnectIcon,
  MechanismAddIcon,
  MechanismSettingsIcon,
  MenuChevronIcon,
  RibbonCollapseIcon,
  RosSettingsIcon,
  ScenarioIcon,
  RecordingLibraryIcon,
  SensorAddIcon,
  SensorSettingsIcon
} from '../../icons'
import { ribbonLayout, type GroupWidth } from './ribbonLayout'

// 차트 형태 (shear 방향 격자, pressure 히트맵, force 막대, vibration 그래프, temperature 수치).
const PANEL_ICON: Record<PanelKind, ReactElement> = CHART_FORM_ICONS

export type Menu = 'connect' | 'chart' | 'settings'

interface ToolSpec {
  icon: ReactElement
  label: string
  onClick?: () => void
  disabledReason?: string
  pressed?: boolean
  narrow?: boolean
  chevron?: boolean
  /** The tool's open menu (기구 추가, 차트 대상), shown under it. */
  menu?: ReactNode
}

interface GroupSpec {
  label: string
  tools: ToolSpec[]
}

function Tool({ tool }: { tool: ToolSpec }): ReactElement {
  return (
    <span className="ribbon-tool-wrap">
      <button
        type="button"
        className={`ribbon-tool ${tool.narrow ? 'narrow' : ''}`}
        disabled={Boolean(tool.disabledReason)}
        title={tool.disabledReason}
        aria-pressed={tool.pressed}
        aria-haspopup={tool.chevron ? 'menu' : undefined}
        onClick={tool.onClick}
      >
        {tool.icon}
        <span>{tool.label}</span>
        {tool.chevron && <MenuChevronIcon className="ribbon-chevron" />}
      </button>
      {tool.menu}
    </span>
  )
}

/** A group laid out in full; `onTool` runs before each tool's own click (a fold-out closes itself), unless `keepOpenFor`. */
function GroupBody(props: { group: GroupSpec; onTool?: () => void; keepOpenFor?: (tool: GroupSpec['tools'][number]) => boolean; measuring?: boolean }): ReactElement {
  const { onTool, keepOpenFor, measuring } = props
  return (
    <div className="ribbon-group">
      <div className="ribbon-group-buttons">
        {props.group.tools.map((tool) => (
          <Tool
            key={tool.label}
            tool={measuring ? { ...tool, onClick: undefined, menu: undefined } : onTool && !keepOpenFor?.(tool) ? { ...tool, onClick: () => { onTool(); tool.onClick?.() } } : tool}
          />
        ))}
      </div>
      <span className="ribbon-group-label">{props.group.label}</span>
    </div>
  )
}

/** A folded group: one button (its first tool's icon, the group name, ⌄) as tall as the group. */
function FoldButton(props: { group: GroupSpec; shown: boolean; active: boolean; onClick?: () => void }): ReactElement {
  return (
    <button
      type="button"
      className={`ribbon-tool narrow ribbon-fold${props.active ? ' active' : ''}`}
      aria-haspopup="true"
      aria-expanded={props.shown}
      onClick={props.onClick}
    >
      {props.group.tools[0].icon}
      <span>{props.group.label}</span>
      <MenuChevronIcon className="ribbon-chevron" />
    </button>
  )
}

/** The folded group's tools, laid out in full under its button; a press outside it or Esc closes it. */
function FoldOut(props: { group: GroupSpec; onClose: () => void }): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  useMenu(ref, props.onClose, '.ribbon-group')
  useLayoutEffect(() => {
    const box = ref.current
    if (!box) return
    // Pulled left so it never runs past the window's right edge.
    const over = box.getBoundingClientRect().right - (document.documentElement.clientWidth - 8)
    if (over > 0) box.style.left = `${-over}px`
    box.querySelector<HTMLElement>('button:not(:disabled)')?.focus()
  }, [])
  return (
    // A tool that opens a menu (기구 추가, a chart form in a custom tab) leaves the fold-out open: closing it would
    // drop the fold-out the moment the menu closes, swallowing a click on its next tool (another chart form).
    <div ref={ref} className="ribbon-flyout" role="group" aria-label={props.group.label}>
      <GroupBody group={props.group} onTool={props.onClose} keepOpenFor={(tool) => Boolean(tool.chevron)} />
    </div>
  )
}

function FoldedGroup(props: { group: GroupSpec; open: boolean; onToggle: () => void; onClose: () => void }): ReactElement {
  // A tool's menu opened from the fold-out keeps it up until the menu closes (picked, Esc or a press outside).
  const shown = props.open || props.group.tools.some((tool) => tool.menu)
  return (
    <div className="ribbon-group folded">
      <FoldButton group={props.group} shown={shown} active={shown || props.group.tools.some((tool) => tool.pressed)} onClick={props.onToggle} />
      {shown && <FoldOut group={props.group} onClose={props.onClose} />}
    </div>
  )
}

function PageButton(props: { next?: boolean; onClick?: () => void }): ReactElement {
  return (
    <button type="button" className={`icon-button ribbon-page ${props.next ? 'next' : 'prev'}`} aria-label={props.next ? '리본 뒤 그룹 보기' : '리본 앞 그룹 보기'} onClick={props.onClick}>
      {props.next ? <ChevronRightIcon /> : <ChevronLeftIcon />}
    </button>
  )
}

export interface RibbonProps {
  menu: Menu
  hasMechanism: boolean
  hasSensor: boolean
  open: 'mechanism-menu' | 'mechanism-settings' | 'device' | 'device-settings' | 'firmware-upload' | 'sensor' | 'sensor-settings' | 'operations' | 'recordings' | 'app-settings' | 'mcp-settings' | 'ros-settings' | null
  mechanismMenu: ReactNode
  onMechanismMenu: () => void
  onMechanismSettings: () => void
  onDevice: () => void
  onFirmwareUpload: () => void
  onRosSettings: () => void
  onSensor: () => void
  onSensorSettings: () => void
  onScenario: () => void
  onRecordings: () => void
  onMcpSettings: () => void
  canAddPanel: boolean
  onAddPanel: (kind: PanelKind) => void
  /** Custom tab: a chart form opens a menu (chartMenu, under that form) to pick the sensor, board or mechanism. */
  picksTarget?: boolean
  chartForm?: PanelKind | null
  chartMenu?: ReactNode
  onAppSettings: () => void
  onCollapse: () => void
}

function ribbonGroups(props: RibbonProps): GroupSpec[] {
  switch (props.menu) {
    case 'connect':
      return [
        {
          label: '기구',
          tools: [
            { icon: <MechanismAddIcon />, label: '기구 추가', chevron: true, pressed: props.open === 'mechanism-menu', onClick: props.onMechanismMenu, menu: props.mechanismMenu },
            {
              icon: <MechanismSettingsIcon />,
              label: '기구 설정',
              pressed: props.open === 'mechanism-settings',
              disabledReason: props.hasMechanism ? undefined : '기구를 추가하면 사용할 수 있습니다',
              onClick: props.onMechanismSettings
            }
          ]
        },
        {
          label: '센서',
          tools: [
            { icon: <SensorAddIcon />, label: '센서 추가', pressed: props.open === 'sensor', onClick: props.onSensor },
            {
              icon: <SensorSettingsIcon />,
              label: '센서 설정',
              pressed: props.open === 'sensor-settings',
              disabledReason: props.hasSensor ? undefined : '센서를 추가하면 사용할 수 있습니다',
              onClick: props.onSensorSettings
            }
          ]
        },
        // 장치 설정 opens from the sidebar gear and the port list.
        {
          label: '장치',
          tools: [
            { icon: <DeviceConnectIcon />, label: '장치 연결', narrow: true, pressed: props.open === 'device', onClick: props.onDevice },
            { icon: <FirmwareUploadIcon />, label: '펌웨어 업로드', narrow: true, pressed: props.open === 'firmware-upload', onClick: props.onFirmwareUpload }
          ]
        },
        { label: '운영', tools: [{ icon: <ScenarioIcon />, label: '시나리오', pressed: props.open === 'operations', onClick: props.onScenario }] }
      ]
    case 'chart':
      return [
        {
          label: '차트 형태',
          tools: (Object.keys(PANEL_LABEL) as PanelKind[]).map((form) => ({
            icon: PANEL_ICON[form],
            label: PANEL_LABEL[form],
            narrow: true,
            chevron: props.picksTarget,
            pressed: props.chartForm === form,
            disabledReason: props.canAddPanel ? undefined : '대시보드 탭에서 센서를 추가한 뒤 사용할 수 있습니다',
            onClick: () => props.onAddPanel(form),
            menu: props.chartForm === form && props.chartMenu
          }))
        },
        // Saved sensor data is looked at again, so it sits with the charts.
        { label: '기록', tools: [{ icon: <RecordingLibraryIcon />, label: '기록 목록', pressed: props.open === 'recordings', onClick: props.onRecordings }] }
      ]
    // Rarely needed values (테마, 데드밴드, 기록 저장 폴더) sit one level deeper, in the 앱 설정 window.
    case 'settings':
      return [
        { label: '일반', tools: [{ icon: <AppSettingsIcon />, label: '앱 설정', narrow: true, pressed: props.open === 'app-settings', onClick: props.onAppSettings }] },
        // Set once per PC; 장치 연결 and 기구 설정 still link to ROS 2 설정 where a device needs it.
        {
          label: '외부 연동',
          tools: [
            { icon: <RosSettingsIcon />, label: 'ROS 2 설정', pressed: props.open === 'ros-settings', onClick: props.onRosSettings },
            { icon: <McpConnectIcon />, label: 'MCP 연결', pressed: props.open === 'mcp-settings', onClick: props.onMcpSettings }
          ]
        }
      ]
  }
}

/** Widths read from the hidden measuring row (see ribbonLayout); `shape` is the ribbon they were read for. */
interface Sizes {
  shape: string
  groups: GroupWidth[]
  room: number
  extra: number
  arrow: number
}

export function Ribbon(props: RibbonProps): ReactElement {
  const groups = ribbonGroups(props)
  const bar = useRef<HTMLDivElement>(null)
  const measure = useRef<HTMLDivElement>(null)
  const shape = `${props.menu}:${Boolean(props.picksTarget)}`
  const [sizes, setSizes] = useState<Sizes | null>(null)
  const [start, setStart] = useState(0)
  const [flyout, setFlyout] = useState<string | null>(null)

  useEffect(() => {
    setStart(0)
    setFlyout(null)
  }, [props.menu])

  // Re-read when the window (the ribbon) resizes or the measured groups change size (fonts loading, another menu).
  useLayoutEffect(() => {
    const read = (): void => {
      const box = bar.current
      const row = measure.current
      if (!box || !row) return
      const style = getComputedStyle(box)
      const content = box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      if (content <= 0) return // not laid out (hidden, or a test without layout): everything stays in full
      const gap = parseFloat(style.columnGap) || 0
      const collapse = box.querySelector(':scope > .ribbon-collapse')?.getBoundingClientRect().width ?? 0
      const [page, divider, ...cells] = [...row.children].map((child) => child.getBoundingClientRect().width)
      const next: Sizes = {
        shape,
        // 1px slack: fractional widths never tip a group past the edge.
        room: content - collapse - 1,
        extra: divider + 2 * gap,
        arrow: page + gap,
        // A one-tool group never folds: its button would only swap the tool's name for the group's.
        groups: groups.map((group, i) => ({ full: cells[2 * i], small: group.tools.length > 1 ? cells[2 * i + 1] : cells[2 * i] }))
      }
      setSizes((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next))
    }
    read()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(read)
    if (bar.current) observer.observe(bar.current)
    if (measure.current) observer.observe(measure.current)
    return () => observer.disconnect()
  }, [shape])

  const fitFrom = (from: number): ReturnType<typeof ribbonLayout> | null =>
    sizes && sizes.shape === shape && sizes.groups.length === groups.length ? ribbonLayout(sizes.groups, sizes.room, sizes.extra, sizes.arrow, from) : null
  let fit = fitFrom(start)
  // A menu opened on a group paged out of view (as MCP can) brings that group into view.
  const menuAt = groups.findIndex((group) => group.tools.some((tool) => tool.menu))
  if (fit && menuAt >= 0 && (menuAt < fit.start || menuAt >= fit.end)) fit = fitFrom(menuAt)

  return (
    <div ref={bar} className="ribbon" role="toolbar" aria-label="리본">
      {fit && fit.start > 0 && <PageButton onClick={() => setStart(fit.start - 1)} />}
      {groups.map((group, i) =>
        fit && (i < fit.start || i >= fit.end) ? null : (
          <Fragment key={group.label}>
            {fit?.folded[i] ? (
              <FoldedGroup
                group={group}
                open={flyout === group.label}
                onToggle={() => setFlyout(flyout === group.label ? null : group.label)}
                onClose={() => setFlyout(null)}
              />
            ) : (
              <GroupBody group={group} />
            )}
            <span className="ribbon-divider" aria-hidden="true" />
          </Fragment>
        )
      )}
      {fit && fit.end < groups.length && <PageButton next onClick={() => setStart(fit.start + 1)} />}
      <button type="button" className="icon-button ribbon-collapse" aria-label="리본 접기" onClick={props.onCollapse}>
        <RibbonCollapseIcon />
      </button>
      {/* Out of the flow and unseen: every group in full and folded, for ribbonLayout. */}
      <div ref={measure} className="ribbon-measure" aria-hidden="true">
        <PageButton next />
        <span className="ribbon-divider" />
        {groups.map((group) => (
          <Fragment key={group.label}>
            <GroupBody group={group} measuring />
            <div className="ribbon-group folded">
              <FoldButton group={group} shown={false} active={false} />
            </div>
          </Fragment>
        ))}
      </div>
    </div>
  )
}
