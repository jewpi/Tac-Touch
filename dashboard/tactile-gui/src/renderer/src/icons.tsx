// Icons exported from the Figma wireframe (Tactile-Touch-GUI 3.0.0). Strokes use currentColor.
// Every icon renders data-icon (its export name) and data-tier (the place it sits, plan 2.2) for the QA tier check.
// The tier sets the size; a use passes `tier` only where its place differs from the icon's main one
// (docs/validation/results/2026-11-12-GUI-P3-아이콘.md). Fixed colors are the --icon-* variables in styles.css (D7).

import { Fragment, useId, type CSSProperties, type ReactElement, type SVGProps } from 'react'
import type { SensorGroup, SensorKind } from './state/app'

/** A 리본 도구, B 대상, C 주요 동작, D 보조 동작, E 창 조작, F 상태, G 빈 상태 그림. */
export type IconTier = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G'
type IconProps = SVGProps<SVGSVGElement> & { tier?: IconTier }

// C (기록 바 20, E-STOP 18, 조작창 22) and E (창 조작 8~14) keep each icon's own size.
const TIER_SIZE: Partial<Record<IconTier, number>> = { A: 28, B: 16, D: 16, F: 16, G: 32 }

const icon =
  (name: string, tier: IconTier, size: number, body: ReactElement, viewBox = `0 0 ${size} ${size}`, height = size) =>
  ({ tier: place = tier, ...props }: IconProps): ReactElement => (
    <svg
      width={TIER_SIZE[place] ?? size}
      height={TIER_SIZE[place] ?? height}
      viewBox={viewBox}
      fill="none"
      stroke="currentColor"
      aria-hidden="true"
      data-icon={name}
      data-tier={place}
      {...props}
    >
      {body}
    </svg>
  )

/** Paint from an icon color variable: `style={paint('glyph')}` fills with --icon-glyph. */
const paint = (color: string): CSSProperties => ({ fill: `var(--icon-${color})` })
const pen = (color: string): CSSProperties => ({ stroke: `var(--icon-${color})` })
// A stop color as an attribute does not take var() in every engine; in style it does.
const stop = (color: string, offset = 0): ReactElement => <stop offset={offset} style={{ stopColor: `var(--icon-${color})` }} />

// Tier D and E monochrome rules (D6): filled first; a line the picture needs is at least 1.75px when drawn at 16px
// (×, ⌄, › and + are bold lines). Frames are filled rings cut with evenodd, so they keep their weight.
/** A rounded rectangle as path data. */
const rr = (x: number, y: number, w: number, h: number, r: number): string =>
  `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${2 * r - w}a${r} ${r} 0 0 1 ${-r} ${-r}v${2 * r - h}a${r} ${r} 0 0 1 ${r} ${-r}Z`
/** Filled path data in the text color; a sub-path inside another cuts a hole (evenodd). */
const solid = (d: string): ReactElement => <path fill="currentColor" stroke="none" fillRule="evenodd" d={d} />

// Google Material Icons "settings" (Apache License 2.0), 24 grid: the row gear and the 기구 설정 corner gear.
const SETTINGS_GEAR =
  'M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94L14.4 2.81c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41L9.25 5.35c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z'

/** Rename: Google Material Icons "edit" (Apache License 2.0). */
export const EditIcon = icon(
  'EditIcon',
  'D',
  14,
  <path fill="currentColor" stroke="none" d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34a.996.996 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z" />,
  '0 0 24 24'
)

/** Row settings button: Google Material Icons "settings" (Apache License 2.0). */
export const GearIcon = icon('GearIcon', 'D', 14, <path fill="currentColor" stroke="none" d={SETTINGS_GEAR} />, '0 0 24 24')


/** 사이드바 열고 닫기: a window frame whose left side panel is solid. */
export const PanelIcon = icon('PanelIcon', 'D', 16, solid(rr(1.5, 2.5, 13, 11, 2.5) + rr(7.25, 4.25, 5.5, 7.5, 1)))

/** 전체 화면 (enter) and its exit: four bold corner brackets pointing out / in. */
export const FullscreenIcon = icon('FullscreenIcon', 'D', 16, <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />)
export const FullscreenExitIcon = icon('FullscreenExitIcon', 'D', 16, <path d="M6 2.5V6H2.5M13.5 6H10V2.5M10 13.5V10h3.5M2.5 10H6v3.5" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />)

/** 상단 바 MCP 상태: the ribbon MCP 연결 plug in one solid color — two pins, the plug body and its cable. */
export const McpPlugIcon = icon(
  'McpPlugIcon',
  'D',
  16,
  solid(rr(4.75, 1, 1.75, 3.5, 0.8) + rr(9.5, 1, 1.75, 3.5, 0.8) + rr(2.5, 4.5, 11, 6.5, 2.25) + 'M7 11h2v3a1 1 0 0 1-2 0Z')
)

// 리본 접기: a filled rounded caret, like the pane scroll arrows (only ×, ⌄, › and + are lines).
export const RibbonCollapseIcon = icon('RibbonCollapseIcon', 'E', 14, <path d="M3.5 9L7 5L10.5 9Z" fill="currentColor" strokeWidth={1.4} strokeLinejoin="round" />)

export const MenuChevronIcon = icon('MenuChevronIcon', 'E', 8, <path d="M1 1L4 4L7 1" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />, '0 0 8 5', 5)

// Color icons in the Fluent UI System Icons "Color" style (Microsoft, MIT License). The table, bar, add and settings
// pictures are Fluent Color originals (24 grid); the mechanisms, sensor and board are drawn in the same grammar (a few
// large shapes, one hue each: a light body and a deeper tone for its details, no near-black, no gloss), with every
// tactile surface in blue; "123" is Material Symbols (Google, Apache License 2.0); the graph
// lines and the heatmap are drawn on the Fluent grid.
// Gradient, mask and clip ids are made per instance, as one icon can be on screen several times.
type Paint = (id: (name: string) => string) => ReactElement

type ColorSvgProps = SVGProps<SVGSVGElement> & { draw: Paint; name: string; tier: IconTier; size: number }

function ColorSvg({ draw, name, tier, size, ...props }: ColorSvgProps): ReactElement {
  const uid = useId().replace(/[^\w-]/g, '')
  const px = TIER_SIZE[tier] ?? size
  return (
    <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden="true" data-icon={name} data-tier={tier} {...props}>
      {draw((part) => `${uid}-${part}`)}
    </svg>
  )
}

/** A color icon; `size` is its own size for tiers C and E, which have no tier size. */
const colorIcon =
  (name: string, tier: IconTier, draw: Paint, size = 28) =>
  ({ tier: place = tier, ...props }: IconProps): ReactElement => <ColorSvg draw={draw} name={name} tier={place} size={size} {...props} />

/** Top-left to bottom-right gradient over the shape's own box, from --icon-<color>-from to --icon-<color>-to. */
const diagonal = (id: string, color: string): ReactElement => (
  <linearGradient id={id} x1={0} y1={0} x2={1} y2={1}>
    {stop(`${color}-from`)}
    {stop(`${color}-to`, 1)}
  </linearGradient>
)

// Material Symbols "123" (rounded, filled), 960 grid.
const MATERIAL = {
  digits:
    'M220-552h-36q-10 0-17-7t-7-17q0-10 7-17t17-7h60q10 0 17 7t7 17v192q0 10-7 17t-17 7q-10 0-17-7t-7-17v-168Zm132 168v-86q0-15 9.5-24.5T386-504h98v-48H376q-10 0-17-7t-7-17q0-10 7-17t17-7h122q15 0 24.5 9.5T532-566v76q0 15-9.5 24.5T498-456h-98v48h108q10 0 17 7t7 17q0 10-7 17t-17 7H376q-10 0-17-7t-7-17Zm394 24H624q-10 0-17-7t-7-17q0-10 7-17t17-7h108v-48h-68q-10 0-17-7t-7-17q0-10 7-17t17-7h68v-48H624q-10 0-17-7t-7-17q0-10 7-17t17-7h122q15 0 24.5 9.5T780-566v172q0 15-9.5 24.5T746-360Z'
}
// Fluent Color "add_circle" and "settings", drawn into the bottom-right corner over a gap cut from the picture.
const addBadge: Paint = (id) => (
  <g transform="translate(12.5 12.5) scale(0.46)">
    <linearGradient id={id('add')} x1={2.71} x2={16.52} y1={5.75} y2={20.09} gradientUnits="userSpaceOnUse">
      {stop('add-from')}
      {stop('add-to', 1)}
    </linearGradient>
    <path fill={`url(#${id('add')})`} d="M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20" />
    <path style={paint('glyph')} d="M12 7c-.38 0-.7.28-.74.65l-.01.1v3.5h-3.5a.75.75 0 0 0-.1 1.5h3.6v3.5a.75.75 0 0 0 1.5.1v-3.6h3.5a.75.75 0 0 0 .1-1.5h-3.6v-3.5A.75.75 0 0 0 12 7" />
  </g>
)
// Fluent Color "settings" on the 24 grid: the corner badge below and, full size, 앱 설정.
const gear: Paint = (id) => (
  <>
    <linearGradient id={id('gear')} x1={16.68} x2={5.78} y1={21} y2={4} gradientUnits="userSpaceOnUse">
      {stop('steel-from')}
      {stop('steel-to', 1)}
    </linearGradient>
    <path
      fill={`url(#${id('gear')})`}
      d="M12.01 2.25q1.11.01 2.18.25c.32.07.55.33.59.65l.17 1.53a1.38 1.38 0 0 0 1.92 1.11l1.4-.61c.3-.13.64-.06.85.17a10 10 0 0 1 2.2 3.8c.1.3 0 .63-.26.82l-1.25.92a1.38 1.38 0 0 0 0 2.22l1.25.92c.26.19.36.52.27.82a10 10 0 0 1-2.2 3.8.75.75 0 0 1-.85.17l-1.4-.62a1.38 1.38 0 0 0-1.93 1.12l-.17 1.52a.75.75 0 0 1-.58.65 9.5 9.5 0 0 1-4.4 0 .75.75 0 0 1-.57-.65l-.17-1.52a1.38 1.38 0 0 0-1.93-1.11l-1.4.62a.75.75 0 0 1-.85-.18 10 10 0 0 1-2.2-3.8c-.1-.3 0-.63.26-.82l1.25-.92a1.38 1.38 0 0 0 0-2.22l-1.24-.92a.75.75 0 0 1-.28-.82 10 10 0 0 1 2.2-3.8c.23-.23.57-.3.86-.17l1.4.62c.4.17.86.15 1.25-.08.38-.22.63-.6.68-1.04l.17-1.53a.75.75 0 0 1 .58-.65q1.08-.24 2.2-.25M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6"
    />
  </>
)
const settingsBadge: Paint = (id) => <g transform="translate(12.5 12.5) scale(0.46)">{gear(id)}</g>

// Each part in the colour of its real material, as gradients from the Fluent Color palette: orange robot links, silver
// and graphite metal, a green circuit board with gold contacts, and blue for every tactile surface. No near-black, no gloss.
// Each hue is the pair --icon-<hue>-from / -to.
type Hue = 'orange' | 'orange-deep' | 'silver' | 'metal' | 'graphite' | 'blue' | 'pcb' | 'gold' | 'navy'
const ramps = (id: (name: string) => string, hues: Hue[]): ReactElement => (
  <defs>{hues.map((hue) => <Fragment key={hue}>{diagonal(id(hue), hue)}</Fragment>)}</defs>
)
const tone = (id: (name: string) => string, hue: Hue): string => `url(#${id(hue)})`

// 6축 로봇팔: a metal base plate, orange turret and links, a silver elbow joint and a graphite two-finger tool.
const ARM_PICTURE: Paint = (id) => (
  <>
    {ramps(id, ['orange', 'orange-deep', 'silver', 'metal', 'graphite'])}
    <rect x={2.5} y={19} width={13} height={3} rx={1.5} fill={tone(id, 'metal')} />
    <path d="M4.5 19a4.5 4 0 0 1 9 0Z" fill={tone(id, 'orange-deep')} />
    <rect x={-2.1} y={-5} width={4.2} height={10} rx={2.1} transform="translate(7.9 13.2) rotate(-14)" fill={tone(id, 'orange')} />
    <rect x={-5.2} y={-2} width={10.4} height={4} rx={2} transform="translate(11.6 7.4) rotate(-18)" fill={tone(id, 'orange')} />
    <g transform="rotate(-18 17 5.6)">
      <rect x={15.8} y={3.4} width={3} height={4.4} rx={1.2} fill={tone(id, 'metal')} />
      <rect x={18.3} y={3.2} width={2.8} height={1.4} rx={0.7} fill={tone(id, 'graphite')} />
      <rect x={18.3} y={6.6} width={2.8} height={1.4} rx={0.7} fill={tone(id, 'graphite')} />
    </g>
    <circle cx={6.5} cy={8.6} r={3} fill={tone(id, 'silver')} />
    <circle cx={6.5} cy={8.6} r={1.15} fill={tone(id, 'graphite')} />
  </>
)

// Tactile sensor: a silver pad with a 3×3 array of blue sensing cells and its gold flex tail.
const SENSOR_PICTURE: Paint = (id) => (
  <>
    {ramps(id, ['silver', 'blue', 'gold'])}
    <rect x={9} y={19} width={6} height={3.5} rx={1} fill={tone(id, 'gold')} />
    <rect x={3} y={2} width={18} height={18} rx={4} fill={tone(id, 'silver')} />
    <g fill={tone(id, 'blue')}>
      {[5, 10.2, 15.4].flatMap((x) => [4, 9.2, 14.4].map((y) => <rect key={`${x}-${y}`} x={x} y={y} width={3.6} height={3.6} rx={1.3} />))}
    </g>
  </>
)

// Collector board: a green circuit board with two gold-pinned headers, the MCU and a crystal, an LED, and the silver USB
// port standing out on the left.
const BOARD_PICTURE: Paint = (id) => (
  <>
    {ramps(id, ['pcb', 'silver', 'graphite'])}
    <rect x={2.2} y={4.5} width={19} height={15} rx={2.2} fill={tone(id, 'pcb')} />
    <rect x={0.8} y={8.2} width={4.4} height={4.6} rx={0.8} fill={tone(id, 'silver')} />
    <rect x={1.5} y={9.7} width={2.6} height={1.6} rx={0.3} style={paint('board-port')} />
    {[5.8, 16.4].map((y) => (
      <Fragment key={y}>
        <rect x={7} y={y} width={12.4} height={1.8} rx={0.5} style={paint('board-header')} />
        {Array.from({ length: 7 }, (_, i) => (
          <rect key={i} x={7.6 + i * 1.7} y={y + 0.55} width={0.7} height={0.7} style={paint('board-pin')} />
        ))}
      </Fragment>
    ))}
    <rect x={10.6} y={9.6} width={5.6} height={5.2} rx={0.9} fill={tone(id, 'graphite')} />
    <circle cx={11.5} cy={10.5} r={0.35} style={paint('board-dot')} />
    <rect x={7} y={11.2} width={2.2} height={1.3} rx={0.65} fill={tone(id, 'silver')} />
    <circle cx={18.6} cy={11.2} r={0.8} style={paint('board-led')} />
  </>
)
/** The picture cut back around the action badge in the corner. */
const withBadge =
  (picture: Paint, badge: Paint): Paint =>
  (id) => (
    <>
      <defs>
        <mask id={id('cut')} maskUnits="userSpaceOnUse" x={0} y={0} width={24} height={24}>
          {/* A mask works by luminance (white keeps, black cuts), not a theme color. */}
          <rect width={24} height={24} fill="white" />
          <circle cx={18} cy={18} r={5.9} fill="black" />
        </mask>
      </defs>
      <g mask={`url(#${id('cut')})`}>{picture(id)}</g>
      {badge(id)}
    </>
  )

export const MechanismAddIcon = colorIcon('MechanismAddIcon', 'A', withBadge(ARM_PICTURE, addBadge))
export const MechanismSettingsIcon = colorIcon('MechanismSettingsIcon', 'A', withBadge(ARM_PICTURE, settingsBadge))
export const SensorAddIcon = colorIcon('SensorAddIcon', 'A', withBadge(SENSOR_PICTURE, addBadge))
export const SensorSettingsIcon = colorIcon('SensorSettingsIcon', 'A', withBadge(SENSOR_PICTURE, settingsBadge))
export const DeviceConnectIcon = colorIcon('DeviceConnectIcon', 'A', withBadge(BOARD_PICTURE, addBadge))

export const AppSettingsIcon = colorIcon('AppSettingsIcon', 'A', gear)

const uploadBadge: Paint = (id) => (
  <>
    {ramps(id, ['blue'])}
    <circle cx={18} cy={18} r={5} fill={tone(id, 'blue')} />
    <path d="M18 20.6v-5.2m-2 2 2-2 2 2" style={pen('glyph')} strokeWidth={1.2} strokeLinecap="round" strokeLinejoin="round" />
  </>
)
export const FirmwareUploadIcon = colorIcon('FirmwareUploadIcon', 'A', withBadge(BOARD_PICTURE, uploadBadge))

// 운영 group, in the same Fluent Color grammar as the tools beside it (a few large shapes, one gradient each).
// 시나리오: three blue step blocks joined by graphite links, run by a green play disc (the add badge's green).
const SCENARIO_PICTURE: Paint = (id) => (
  <>
    {ramps(id, ['blue', 'graphite', 'pcb'])}
    <path d="M6.75 7v2.75M6.75 14.25V17M10.5 12h2.5" stroke={tone(id, 'graphite')} strokeWidth={1.6} strokeLinecap="round" />
    <rect x={2.5} y={2.5} width={8.5} height={4.5} rx={1.6} fill={tone(id, 'blue')} />
    <rect x={2.5} y={9.75} width={8.5} height={4.5} rx={1.6} fill={tone(id, 'blue')} />
    <rect x={2.5} y={17} width={8.5} height={4.5} rx={1.6} fill={tone(id, 'blue')} />
    <circle cx={17.5} cy={12} r={5.5} fill={tone(id, 'pcb')} />
    <path d="M15.9 9.6c0-.5.55-.8.97-.53l3.56 2.4c.37.25.37.8 0 1.06l-3.56 2.4c-.42.27-.97-.03-.97-.53Z" style={paint('glyph')} />
  </>
)
export const ScenarioIcon = colorIcon('ScenarioIcon', 'A', SCENARIO_PICTURE)

// 기록: a silver sheet with blue text lines, and a blue clock badge (Fluent "clock" colors) for its time.
const RECORD_PICTURE: Paint = (id) => (
  <>
    {ramps(id, ['silver', 'blue'])}
    <rect x={3.5} y={2} width={14} height={19} rx={2.6} fill={tone(id, 'silver')} />
    <g fill={tone(id, 'blue')}>
      <rect x={6.3} y={5.6} width={8.4} height={1.8} rx={0.9} />
      <rect x={6.3} y={9.4} width={8.4} height={1.8} rx={0.9} />
      <rect x={6.3} y={13.2} width={5} height={1.8} rx={0.9} />
    </g>
  </>
)
const clockBadge: Paint = (id) => (
  <g transform="translate(12.5 12.5) scale(0.46)">
    {diagonal(id('clock'), 'sky')}
    <circle cx={12} cy={12} r={10} fill={`url(#${id('clock')})`} />
    <path d="M12 6.8v5.6l3.6 2.2" fill="none" style={pen('glyph')} strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" />
  </g>
)
export const RecordingLibraryIcon = colorIcon('RecordingLibraryIcon', 'A', withBadge(RECORD_PICTURE, clockBadge))

// 외부 연동 group. ROS 2 설정: the navy 3×3 dot grid ROS is known by, with the settings badge like 기구·센서 설정
// (the grid sits up-left so the badge hides only the corner dot).
const ROS_PICTURE: Paint = (id) => (
  <>
    {ramps(id, ['navy'])}
    <g fill={tone(id, 'navy')}>
      {[4.5, 10, 15.5].flatMap((x) => [4.5, 10, 15.5].map((y) => <circle key={`${x}-${y}`} cx={x} cy={y} r={2.3} />))}
    </g>
  </>
)
export const RosSettingsIcon = colorIcon('RosSettingsIcon', 'A', withBadge(ROS_PICTURE, settingsBadge))

// MCP 연결: a blue plug with gold pins just short of a silver socket, on a graphite cable. A plug, not a gear, so it is
// not read as a second 앱 설정.
export const McpConnectIcon = colorIcon('McpConnectIcon', 'A', (id) => (
  <>
    {ramps(id, ['silver', 'gold', 'blue', 'graphite'])}
    <rect x={4.5} y={1.5} width={15} height={6} rx={2.2} fill={tone(id, 'silver')} />
    <rect x={8.3} y={3.6} width={1.8} height={2.2} rx={0.6} fill={tone(id, 'graphite')} />
    <rect x={13.9} y={3.6} width={1.8} height={2.2} rx={0.6} fill={tone(id, 'graphite')} />
    <rect x={8.3} y={8.6} width={1.8} height={3.6} rx={0.6} fill={tone(id, 'gold')} />
    <rect x={13.9} y={8.6} width={1.8} height={3.6} rx={0.6} fill={tone(id, 'gold')} />
    <rect x={5.5} y={11.4} width={13} height={7.4} rx={2.8} fill={tone(id, 'blue')} />
    <rect x={10.8} y={17.6} width={2.4} height={5.4} rx={1.2} fill={tone(id, 'graphite')} />
  </>
))

// Ribbon 차트 형태. 방향 격자 (id 'grid'): Fluent Color "table" (light board, deep cells, light grid lines between) as 2×2 cells,
// each with a white shear arrow in its own direction, as the panel's vector cells show them.
const GRID_ARROWS: [number, number, number][] = [
  [7.1, 7.1, -45],
  [16.9, 7.1, 0],
  [7.1, 16.9, -90],
  [16.9, 16.9, 35]
]
const ChartGridIcon = colorIcon('ChartGridIcon', 'A', (id) => (
  <>
    <defs>
      <linearGradient id={id('a')} x1={4.29} x2={19.71} y1={4.29} y2={19.71} gradientUnits="userSpaceOnUse">
        {stop('table-from')}
        {stop('table-to', 1)}
      </linearGradient>
      <linearGradient id={id('b')} x1={3} x2={21} y1={3} y2={21} gradientUnits="userSpaceOnUse">
        {stop('table-cell-from')}
        {stop('table-cell-to', 1)}
      </linearGradient>
    </defs>
    <rect width={18} height={18} x={3} y={3} fill={`url(#${id('a')})`} rx={4} />
    <path
      fill={`url(#${id('b')})`}
      d="M11.25 11.25V3H7a4 4 0 0 0-4 4v4.25zM12.75 3v8.25H21V7a4 4 0 0 0-4-4zM3 12.75V17a4 4 0 0 0 4 4h4.25v-8.25zM12.75 21H17a4 4 0 0 0 4-4v-4.25h-8.25z"
    />
    {GRID_ARROWS.map(([x, y, angle]) => (
      <path
        key={`${x}-${y}`}
        d="M-2.5 0H2.1M0.3-2L2.4 0L0.3 2"
        transform={`translate(${x} ${y}) rotate(${angle})`}
        style={pen('glyph')}
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    ))}
  </>
))

// Fluent "data_trending" axes with one line per channel, as the 그래프 panel draws them.
const ChartGraphIcon = colorIcon('ChartGraphIcon', 'A', (id) => (
  <>
    <defs>
      <linearGradient id={id('axis')} x1={19.31} x2={3.56} y1={4.13} y2={27.58} gradientUnits="userSpaceOnUse">
        {stop('steel-from')}
        {stop('steel-to', 1)}
      </linearGradient>
      <linearGradient id={id('blue')} x1={0} x2={1} y1={0} y2={0}>
        {stop('line-blue-from')}
        {stop('line-blue-to', 1)}
      </linearGradient>
      <linearGradient id={id('orange')} x1={0} x2={1} y1={0} y2={0}>
        {stop('line-orange-from')}
        {stop('line-orange-to', 1)}
      </linearGradient>
    </defs>
    <path d="M7 14.5c1.6-2.6 2.8-3.6 4.2-2.4 1.5 1.3 2.6 1.6 4-.6 1.2-1.9 2.4-3.2 4.3-2.9" stroke={`url(#${id('blue')})`} strokeWidth={1.8} strokeLinecap="round" />
    <path d="M7 16.8c1.8 0 2.6-2.6 4.6-2.6 1.6 0 2.4 1.4 4 .4 1.3-.8 2.3-2.2 3.9-1.8" stroke={`url(#${id('orange')})`} strokeWidth={1.8} strokeLinecap="round" />
    <path fill={`url(#${id('axis')})`} d="M5 4a1 1 0 0 0-2 0v13.5A3.5 3.5 0 0 0 6.5 21H20a1 1 0 1 0 0-2H6.5A1.5 1.5 0 0 1 5 17.5z" />
  </>
))

// The Fluent table frame filled with heat cells from the Fluent palette.
// Cells by --icon-heat-<n>.
const HEAT_ROWS = [
  [1, 2, 3],
  [2, 3, 4],
  [3, 4, 5]
]
const ChartHeatmapIcon = colorIcon('ChartHeatmapIcon', 'A', (id) => (
  <>
    <clipPath id={id('frame')}>
      <rect x={3} y={3} width={18} height={18} rx={4} />
    </clipPath>
    <g clipPath={`url(#${id('frame')})`}>
      {HEAT_ROWS.flatMap((row, r) => row.map((step, c) => <rect key={`${r}-${c}`} x={3 + c * 6} y={3 + r * 6} width={6} height={6} style={paint(`heat-${step}`)} />))}
    </g>
    <path d="M9 3v18M15 3v18M3 9h18M3 15h18" style={pen('glyph')} strokeWidth={1} />
  </>
))

// 막대: the 그래프 icon's steel L axis (filled, no hairline) with three bars standing on it, flat at the base and round
// only at the top like the panel's bars (.bar-track i). Heights mid · high · low, so it reads as a bar chart, not a
// rising signal-strength meter.
const ChartBarIcon = colorIcon('ChartBarIcon', 'A', (id) => (
  <>
    <defs>
      <linearGradient id={id('axis')} x1={19.31} x2={3.56} y1={4.13} y2={27.58} gradientUnits="userSpaceOnUse">
        {stop('steel-from')}
        {stop('steel-to', 1)}
      </linearGradient>
      <linearGradient id={id('bar')} x1={12} x2={12} y1={5} y2={18} gradientUnits="userSpaceOnUse">
        {stop('bar-from')}
        {stop('bar-to', 1)}
      </linearGradient>
    </defs>
    <path fill={`url(#${id('bar')})`} d="M7 18v-6.4a1.6 1.6 0 0 1 3.2 0V18zM11.4 18V6.6a1.6 1.6 0 0 1 3.2 0V18zM15.8 18v-3.4a1.6 1.6 0 0 1 3.2 0V18z" />
    <path fill={`url(#${id('axis')})`} d="M5 4a1 1 0 0 0-2 0v13.5A3.5 3.5 0 0 0 6.5 21H20a1 1 0 1 0 0-2H6.5A1.5 1.5 0 0 1 5 17.5z" />
  </>
))

// The Fluent "content_view" card with the Material "123" digits on it.
const ChartValueIcon = colorIcon('ChartValueIcon', 'A', (id) => (
  <>
    <defs>
      <linearGradient id={id('card')} x1={9.43} x2={16.32} y1={3} y2={20.03} gradientUnits="userSpaceOnUse">
        {stop('card-from')}
        {stop('card-to', 1)}
      </linearGradient>
      {diagonal(id('digits'), 'digits')}
    </defs>
    <path fill={`url(#${id('card')})`} d="M3 6.25C3 4.45 4.46 3 6.25 3h11.5C19.55 3 21 4.46 21 6.25v11.5c0 1.8-1.46 3.25-3.25 3.25H6.25A3.25 3.25 0 0 1 3 17.75z" />
    <path transform="translate(12 12) scale(0.024) translate(-470 480)" fill={`url(#${id('digits')})`} d={MATERIAL.digits} />
  </>
))

export const CHART_FORM_ICONS = {
  grid: <ChartGridIcon />,
  graph: <ChartGraphIcon />,
  heatmap: <ChartHeatmapIcon />,
  bar: <ChartBarIcon />,
  value: <ChartValueIcon />
}







export const ChevronDownIcon = icon('ChevronDownIcon', 'E', 10, <path d="M2 3.5L5 6.5L8 3.5" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />)
export const ChevronRightIcon = icon('ChevronRightIcon', 'E', 10, <path d="M3.5 8L6.5 5L3.5 2" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />)
/** 대화상자 뒤로: drawn pointing left instead of turning › with CSS. */
export const ChevronLeftIcon = icon('ChevronLeftIcon', 'E', 10, <path d="M6.5 8L3.5 5L6.5 2" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />)
// A pane's cut-off tools: filled rounded triangles, readable at a glance on the edge shadow.
export const ScrollLeftIcon = icon('ScrollLeftIcon', 'E', 10, <path d="M6.6 2.2L3 5l3.6 2.8z" fill="currentColor" strokeWidth={1.4} strokeLinejoin="round" />)
export const ScrollRightIcon = icon('ScrollRightIcon', 'E', 10, <path d="M3.4 2.2L7 5 3.4 7.8z" fill="currentColor" strokeWidth={1.4} strokeLinejoin="round" />)

export type MechanismKind = 'arm' | 'gripper' | 'hand'

// Tier B (대상: sidebar rows, tabs, menus, sensor pins) in one grammar: a flat rounded tile in the target's color
// (--icon-tile-<name>) with one or two bold white glyphs on the 24 grid. 기구 orange, 수집 보드 green, 센서 묶음 blue,
// a sensor channel in its kind's color with its kind's glyph. White on every tile and every tile on both theme
// backgrounds are 3:1 or more, so one color set serves both themes. The ribbon (A) keeps its larger pictures.
const GLYPH_LINE = { style: pen('glyph'), strokeWidth: 2.5, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' } as const
const tile =
  (color: string, glyph: ReactElement): Paint =>
  () => (
    <>
      <rect x={2} y={2} width={20} height={20} rx={5.5} style={paint(`tile-${color}`)} />
      {glyph}
    </>
  )

const MECHANISM_GLYPHS: Record<MechanismKind, ReactElement> = {
  // A base, the upper arm rising to the elbow (a dot) and the forearm bending down to the tool.
  arm: (
    <>
      <path d="M6 18h7.5M9.75 18v-2.5L13 8l4.5 3.5v2.5" {...GLYPH_LINE} />
      <circle cx={13} cy={8} r={2.1} style={paint('glyph')} />
    </>
  ),
  // A mount and two fingers closing in.
  gripper: <path d="M12 5.5v3.5M7.5 9h9M7.5 9v5l2.2 2.5M16.5 9v5l-2.2 2.5" {...GLYPH_LINE} />,
  // A palm, three fingers and the thumb.
  hand: (
    <>
      <path d="M8.5 11V8M11.75 11V6.5M15 11V8M15.5 14.5l2-2" {...GLYPH_LINE} />
      <rect x={7.25} y={10.5} width={9.5} height={7.5} rx={3} style={paint('glyph')} />
    </>
  )
}

/** A mechanism by its kind (sidebar, tabs, 기구 view). The tier sets the size (B 16, G 32). */
export const MechanismIcon = ({ kind, tier = 'B', ...props }: IconProps & { kind: MechanismKind }): ReactElement => (
  <ColorSvg draw={tile('mechanism', MECHANISM_GLYPHS[kind])} name="MechanismIcon" tier={tier} size={16} {...props} />
)

/** Collector board (sidebar rows, tabs, the 센서 추가 empty state): a chip with its pins. */
export const CollectorIcon = colorIcon(
  'CollectorIcon',
  'B',
  tile(
    'board',
    <>
      <rect x={8} y={8} width={8} height={8} rx={1.6} style={paint('glyph')} />
      <path d="M5.5 9.75h1.5M5.5 14.25h1.5M17 9.75h1.5M17 14.25h1.5" {...GLYPH_LINE} />
    </>
  )
)

/**
 * A sensor (묶음) wherever it appears (sidebar row, 센서 tab, 센서 핀): its 2×2 cells. With `group`, the tile takes the
 * channels' kind color when they are all one kind (a channel without a kind is shear); mixed kinds stay blue.
 */
export const SensorIcon = ({ group, tier = 'B', ...props }: IconProps & { group?: Pick<SensorGroup, 'channels' | 'kinds'> }): ReactElement => {
  const kinds = new Set(group?.channels.map((id) => group.kinds[id] ?? 'shear'))
  const color = kinds.size === 1 ? [...kinds][0] : 'array'
  return <ColorSvg draw={tile(color, SENSOR_CELLS)} name="SensorIcon" tier={tier} size={16} {...props} />
}
const SENSOR_CELLS = (
  <g style={paint('glyph')}>
    {[6.5, 12.5].flatMap((x) => [6.5, 12.5].map((y) => <rect key={`${x}-${y}`} x={x} y={y} width={5} height={5} rx={1.5} />))}
  </g>
)

// One channel per sensor kind (state/app SENSOR_KINDS): the 센서 tile in the kind's color with the kind's glyph.
const CHANNEL_GLYPHS: Record<SensorKind, ReactElement> = {
  // 전단: a sideways push, an arrow leaving its contact point.
  shear: (
    <>
      <path d="M8.5 15.5L15.5 8.5M10.5 8.5h5v5" {...GLYPH_LINE} />
      <circle cx={8.2} cy={15.8} r={2} style={paint('glyph')} />
    </>
  ),
  // 압력: an arrow pressing down on a surface.
  pressure: <path d="M12 5.5V13M8.75 10l3.25 3.25L15.25 10M6.5 17.5h11" {...GLYPH_LINE} />,
  // 힘·토크: a turning arrow.
  force: <path d="M17 12a5 5 0 1 1-1.46-3.54M12.9 8.46h2.64V5.8" {...GLYPH_LINE} />,
  // 진동: a wave.
  vibration: <path d="M5 12h1.2l1.6-4 2.8 8 2.8-8 2.8 8 1.6-4H19" {...GLYPH_LINE} />,
  // 온도: a thermometer with two marks.
  temperature: (
    <>
      <g style={paint('glyph')}>
        <rect x={9.6} y={5} width={2.8} height={10} rx={1.4} />
        <circle cx={11} cy={15.6} r={3} />
      </g>
      <path d="M15.25 7h2M15.25 11h2" {...GLYPH_LINE} />
    </>
  )
}

/** A sensor channel by its kind (sidebar channel rows). */
export const SensorChannelIcon = ({ kind, tier = 'B', ...props }: IconProps & { kind: SensorKind }): ReactElement => (
  <ColorSvg draw={tile(kind, CHANNEL_GLYPHS[kind])} name="SensorChannelIcon" tier={tier} size={16} data-kind={kind} {...props} />
)

/** 커스텀 배치 tab: three panes of one layout on a neutral slate tile. */
export const CustomLayoutIcon = colorIcon(
  'CustomLayoutIcon',
  'B',
  tile(
    'layout',
    <g style={paint('glyph')}>
      <rect x={6} y={6} width={5} height={12} rx={1.3} />
      <rect x={12.75} y={6} width={5.25} height={5.25} rx={1.3} />
      <rect x={12.75} y={12.75} width={5.25} height={5.25} rx={1.3} />
    </g>
  )
)

/** MY 기구 (saved mechanisms): a bookmark on the 기구 tile. Not a folder, which is 기록 파일 열기. */
export const SavedMechanismIcon = colorIcon(
  'SavedMechanismIcon',
  'B',
  tile('mechanism', <path style={paint('glyph')} d="M9 6h6a1 1 0 0 1 1 1v11l-4-2.8L8 18V7a1 1 0 0 1 1-1Z" />)
)

/** 부착 뷰 원위치: a filled house with its door cut out. */
export const HomeIcon = icon(
  'HomeIcon',
  'D',
  16,
  <path d="M8 2L2 7v6.5c0 .28.22.5.5.5H6v-4h4v4h3.5c.28 0 .5-.22.5-.5V7Z" fill="currentColor" strokeWidth={1} strokeLinejoin="round" />
)


/** 기본 배치: the default layout as filled tiles. */
export const LayoutIcon = icon('LayoutIcon', 'D', 16, solid(rr(1.5, 1.5, 5.75, 5.75, 1.5) + rr(8.75, 1.5, 5.75, 5.75, 1.5) + rr(1.5, 8.75, 13, 5.75, 1.5)))

// Drawn on a 10 grid, shown at 12 so the 1.5 stroke renders 1.8px (×·⌄·+ rule: 1.75 or more).
export const TabCloseIcon = icon('TabCloseIcon', 'E', 12, <path d="M2.5 2.5L7.5 7.5M7.5 2.5L2.5 7.5" strokeWidth={1.5} strokeLinecap="round" />, '0 0 10 10')
export const PlusIcon = icon('PlusIcon', 'E', 14, <path d="M7 2.5V11.5M2.5 7H11.5" strokeWidth={1.75} strokeLinecap="round" />)



// 분할: the window frame with the new pane, right or below, solid.
export const SplitRightIcon = icon('SplitRightIcon', 'D', 16, solid(rr(1.5, 2.5, 13, 11, 2.5) + rr(3.25, 4.25, 4.25, 7.5, 1)))
export const SplitDownIcon = icon('SplitDownIcon', 'D', 16, solid(rr(1.5, 2.5, 13, 11, 2.5) + rr(3.25, 4.25, 9.5, 3.5, 1)))

/** 목록 편집: a checklist, solid bars with bold checks. */
export const ListIcon = icon(
  'ListIcon',
  'D',
  16,
  <>
    {solid(rr(7, 2.5, 7.5, 2, 1) + rr(7, 7, 7.5, 2, 1) + rr(7, 11.5, 7.5, 2, 1))}
    <path d="M1.75 3.6l1.3 1.3 2.2-2.5M1.75 8.1l1.3 1.3 2.2-2.5M2 12.5h3" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />
  </>
)

export const CloseIcon = icon('CloseIcon', 'E', 14, <path d="M3.5 3.5L10.5 10.5M10.5 3.5L3.5 10.5" strokeWidth={1.75} strokeLinecap="round" />)

// 모든 탭 닫기: a solid tab in front with × cut out and the visible edge of one behind, so it does not read as closing
// the current tab (like VS Code's Close All).
export const CloseAllIcon = icon(
  'CloseAllIcon',
  'E',
  14,
  solid(
    'M6.5 2H12.5A1.5 1.5 0 0 1 14 3.5V9.5A1.5 1.5 0 0 1 12.5 11H12.25V3.75H5V3.5A1.5 1.5 0 0 1 6.5 2Z' +
      rr(2, 5, 9, 9, 1.5) +
      'M6.5 8.3L7.5 7.3L8.7 8.5L7.7 9.5L8.7 10.5L7.5 11.7L6.5 10.7L5.5 11.7L4.3 10.5L5.3 9.5L4.3 8.5L5.5 7.3Z'
  ),
  '0 0 16 16'
)

export const DragIcon = icon(
  'DragIcon',
  'E',
  6,
  <g fill="currentColor" stroke="none">
    {[1.2, 5, 8.8].flatMap((cy) => [<circle key={`l${cy}`} cx={1.2} cy={cy} r={0.9} />, <circle key={`r${cy}`} cx={4.8} cy={cy} r={0.9} />])}
  </g>,
  '0 0 6 10',
  10
)

// 표시 방식 toggle, both filled (따로 보기 = four cells, 한번에 보기 = one cell over the same area; every chart form, D22). The 26×18 segment art is cropped to a square around the same drawing, so it draws at the same size.
export const ViewGridIcon = icon(
  'ViewGridIcon',
  'D',
  16,
  <g fill="currentColor" stroke="none">
    <rect x={7.22} y={3.28} width={5.25} height={5.25} rx={0.79} />
    <rect x={13.78} y={3.28} width={5.25} height={5.25} rx={0.79} />
    <rect x={7.22} y={9.84} width={5.25} height={5.25} rx={0.79} />
    <rect x={13.78} y={9.84} width={5.25} height={5.25} rx={0.79} />
  </g>,
  '5.25 1.31 15.75 15.75'
)

export const ViewSingleIcon = icon(
  'ViewSingleIcon',
  'D',
  16,
  <rect x={7.22} y={3.28} width={11.81} height={11.81} rx={1.31} fill="currentColor" stroke="none" />,
  '5.25 1.31 15.75 15.75'
)

// The same toggle for the 막대 chart, drawn as bars on the same area: 따로 보기 = three bars of different heights,
// 한번에 보기 = one wide bar (the mean). Flat bottoms, rounded tops, like the chart's own bars.
const bar = (x: number, w: number, top: number): string => {
  const r = Math.min(1, w / 2)
  return `M${x} 15.09V${top + r}a${r} ${r} 0 0 1 ${r} -${r}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}V15.09Z`
}
export const ViewBarsIcon = icon(
  'ViewBarsIcon',
  'D',
  16,
  <path d={[bar(7.22, 3.2, 8.2), bar(11.53, 3.2, 3.28), bar(15.83, 3.2, 10.6)].join('')} fill="currentColor" stroke="none" />,
  '5.25 1.31 15.75 15.75'
)

export const ViewBarIcon = icon(
  'ViewBarIcon',
  'D',
  16,
  <path d={bar(9.4, 7.45, 6.4)} fill="currentColor" stroke="none" />,
  '5.25 1.31 15.75 15.75'
)

// 기록 바 (record bar) icons, in the same Fluent Color grammar as the ribbon: red for recording, blue for playback and
// saving, the Fluent Color "document_folder" for loading and "options" for the 조작창 button.
const gradient = (id: string, color: string, coords: [number, number, number, number]): ReactElement => (
  <linearGradient id={id} x1={coords[0]} y1={coords[1]} x2={coords[2]} y2={coords[3]} gradientUnits="userSpaceOnUse">
    {stop(`${color}-from`)}
    {stop(`${color}-to`, 1)}
  </linearGradient>
)
const PLAY_TRIANGLE = 'M7.5 5.2c0-1.16 1.26-1.88 2.26-1.3l10.4 6.8c.94.6.94 1.98 0 2.6l-10.4 6.8c-1 .58-2.26-.14-2.26-1.3Z'

/** 기록 (start recording): a red dot in a light red ring. */
export const RecordIcon = colorIcon(
  'RecordIcon',
  'C',
  (id) => (
  <>
    <defs>
      {gradient(id('ring'), 'rec-ring', [2.5, 2.5, 21.5, 21.5])}
      {gradient(id('dot'), 'rec', [6.6, 6.6, 17.4, 17.4])}
    </defs>
    <circle cx={12} cy={12} r={9.5} fill={`url(#${id('ring')})`} />
    <circle cx={12} cy={12} r={5.4} fill={`url(#${id('dot')})`} />
  </>
  ),
  20
)

/** E-STOP: a red stop sign (rounded octagon) with a white bar, in the record button's red. */
export const EStopIcon = colorIcon(
  'EStopIcon',
  'C',
  (id) => (
  <>
    <defs>{gradient(id('sign'), 'rec', [4, 3, 20, 21])}</defs>
    <path
      d="M16.02 2.3 21.7 7.98v8.04l-5.68 5.68H7.98L2.3 16.02V7.98L7.98 2.3Z"
      fill={`url(#${id('sign')})`}
      stroke={`url(#${id('sign')})`}
      strokeWidth={1.6}
      strokeLinejoin="round"
    />
    <rect x={6.6} y={10.6} width={10.8} height={2.8} rx={1.4} style={paint('glyph')} />
  </>
  ),
  18
)

/** 기록 종료 (shown while recording): a red rounded square in the same ring. */
export const StopIcon = colorIcon(
  'StopIcon',
  'C',
  (id) => (
  <>
    <defs>
      {gradient(id('ring'), 'rec-ring', [2.5, 2.5, 21.5, 21.5])}
      {gradient(id('square'), 'rec', [8, 8, 16, 16])}
    </defs>
    <circle cx={12} cy={12} r={9.5} fill={`url(#${id('ring')})`} />
    <rect x={8} y={8} width={8} height={8} rx={2} fill={`url(#${id('square')})`} />
  </>
  ),
  20
)

export const PlayIcon = colorIcon(
  'PlayIcon',
  'C',
  (id) => (
  <>
    <defs>{gradient(id('play'), 'sky', [7.5, 3.7, 20.9, 20.3])}</defs>
    <path d={PLAY_TRIANGLE} fill={`url(#${id('play')})`} />
  </>
  ),
  20
)

export const PauseIcon = colorIcon(
  'PauseIcon',
  'C',
  (id) => (
  <>
    <defs>{gradient(id('pause'), 'sky', [6, 4, 18, 20])}</defs>
    <rect x={6} y={4} width={4.4} height={16} rx={1.6} fill={`url(#${id('pause')})`} />
    <rect x={13.6} y={4} width={4.4} height={16} rx={1.6} fill={`url(#${id('pause')})`} />
  </>
  ),
  20
)

/** 기록 저장: a blue floppy disk with a light shutter and label. */
export const SaveIcon = colorIcon(
  'SaveIcon',
  'C',
  (id) => (
  <>
    <defs>
      {gradient(id('body'), 'sky', [3, 3, 21, 21])}
      {gradient(id('shutter'), 'save-shutter', [7, 3, 16, 9])}
      {gradient(id('label'), 'save-label', [6.5, 12.5, 17.5, 21])}
    </defs>
    <rect x={3} y={3} width={18} height={18} rx={4} fill={`url(#${id('body')})`} />
    <rect x={7} y={3} width={9} height={6} rx={1.2} fill={`url(#${id('shutter')})`} />
    <rect x={12.4} y={4.3} width={1.8} height={3.4} rx={0.6} style={paint('sky-to')} />
    <rect x={6.5} y={12.5} width={11} height={8.5} rx={1.6} fill={`url(#${id('label')})`} />
  </>
  ),
  20
)

/** 기록 파일 열기 (하단 기록 바): Fluent UI System Icons "document_folder" (Color, MIT License). */
export const RecordingFolderIcon = colorIcon(
  'RecordingFolderIcon',
  'C',
  (id) => (
  <>
    <defs>
      {gradient(id('doc'), 'folder-doc', [21.8, 19.5, 23.64, 5.77])}
      <radialGradient id={id('page')} cx={0} cy={0} r={1} gradientTransform="matrix(8.775 -11.5 18.53666 14.14428 8.05 14)" gradientUnits="userSpaceOnUse">
        {stop('folder-page-1', 0.23)}
        {stop('folder-page-2', 0.68)}
        {stop('folder-page-3', 1)}
      </radialGradient>
      <linearGradient id={id('folder')} x1={6.86} x2={6.86} y1={8} y2={27.09} gradientUnits="userSpaceOnUse">
        {stop('folder-1', 0.24)}
        {stop('folder-2', 0.64)}
        {stop('folder-3', 0.99)}
      </linearGradient>
    </defs>
    <path fill={`url(#${id('doc')})`} d="M8 6.25C8 5.01 9 4 10.25 4h7.5C18.99 4 20 5 20 6.25v8.5c0 1.24-1 2.25-2.25 2.25h-7.5C9.01 17 8 16 8 14.75z" />
    <path fill={`url(#${id('page')})`} d="M4 4.25C4 3.01 5 2 6.25 2h9c1.24 0 2.25 1 2.25 2.25v10.5c0 1.24-1 2.25-2.25 2.25h-9C5.01 17 4 16 4 14.75z" />
    <path
      fill={`url(#${id('folder')})`}
      d="M5.25 8C4.01 8 3 9 3 10.25v8.5C3 20.55 4.46 22 6.25 22h11.5c1.8 0 3.25-1.46 3.25-3.25v-1.5c0-1.24-1-2.25-2.25-2.25H15.9q-.31 0-.55-.24l-5.6-6.04A2.3 2.3 0 0 0 8.1 8z"
    />
  </>
  ),
  20
)


/** 조작창: Fluent UI System Icons "options" (Color, MIT License): grey rails with blue knobs. */
export const ControlIcon = colorIcon(
  'ControlIcon',
  'C',
  (id) => (
  <>
    <defs>
      {gradient(id('rail'), 'rail', [23.25, 18.6, 14.31, -1.89])}
      {gradient(id('low'), 'sky', [6.15, 13.5, 11.35, 20])}
      {gradient(id('high'), 'sky', [12.65, 4, 17.85, 10.5])}
    </defs>
    <path fill={`url(#${id('rail')})`} d="M22 16.75a.75.75 0 0 0-.75-.75H2.65a.75.75 0 0 0 .1 1.5h18.6a.75.75 0 0 0 .65-.75" />
    <path fill={`url(#${id('rail')})`} d="M22 7.25a.75.75 0 0 0-.75-.75H2.65a.75.75 0 0 0 .1 1.5h18.6a.75.75 0 0 0 .65-.75" />
    <path fill={`url(#${id('low')})`} d="M12 16.75a3.25 3.25 0 1 1-6.5 0 3.25 3.25 0 0 1 6.5 0" />
    <path fill={`url(#${id('high')})`} d="M18.5 7.25a3.25 3.25 0 1 1-6.5 0 3.25 3.25 0 0 1 6.5 0" />
  </>
  ),
  22
)


export const SearchIcon = icon(
  'SearchIcon',
  'D',
  16,
  <>
    <circle cx={6.75} cy={6.75} r={4.75} strokeWidth={2} />
    <path d="M10.25 10.25L14 14" strokeWidth={2.25} strokeLinecap="round" />
  </>
)

/** 다시 찾기: a bold three-quarter arc with a filled head (it spins in place while searching). */
export const RefreshIcon = icon(
  'RefreshIcon',
  'D',
  16,
  <>
    <path d="M13 8A5 5 0 1 1 8 3" strokeWidth={2} strokeLinecap="round" />
    <path d="M7.6 0.5L11.2 3L7.6 5.5Z" fill="currentColor" strokeWidth={1} strokeLinejoin="round" />
  </>
)

/** 리셋: 다시 찾기 mirrored, turning back (counter-clockwise) — the same bold arc and filled head. */
export const ResetIcon = icon(
  'ResetIcon',
  'D',
  16,
  <>
    <path d="M3 8A5 5 0 1 0 8 3" strokeWidth={2} strokeLinecap="round" />
    <path d="M8.4 0.5L4.8 3L8.4 5.5Z" fill="currentColor" strokeWidth={1} strokeLinejoin="round" />
  </>
)

/** 미끄러짐 크기 |v| mark before the value: the vector arrow; the number is its length. */
export const VectorMagIcon = icon(
  'VectorMagIcon',
  'E',
  14,
  <path d="M3 13L12.5 3.5M7 3.5h5.5V9" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />,
  '0 0 16 16'
)

/** Hint ⓘ: the i glyph inside the hint's round chip. */
export const InfoIcon = icon(
  'InfoIcon',
  'E',
  8,
  <g fill="currentColor" stroke="none">
    <circle cx={4} cy={1.5} r={1.1} />
    <rect x={3.1} y={3.3} width={1.8} height={4.4} rx={0.9} />
  </g>
)

export const StepDoneIcon = icon(
  'StepDoneIcon',
  'F',
  16,
  <>
    <circle cx={8} cy={8} r={8} stroke="none" style={paint('step-done')} />
    <path d="M4.5 8.2L7 10.5L11.5 5.8" style={pen('glyph')} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
  </>
)

export const StepWarnIcon = icon(
  'StepWarnIcon',
  'F',
  16,
  <>
    <circle cx={8} cy={8} r={8} stroke="none" style={paint('step-warn')} />
    <path d="M8 4.2V9" style={pen('glyph')} strokeWidth={1.8} strokeLinecap="round" />
    <circle cx={8} cy={11.6} r={1} stroke="none" style={paint('glyph')} />
  </>
)
