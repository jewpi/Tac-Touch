// 아이콘 계층 판정(계획 2.2, D3·D6): 모든 아이콘이 data-icon·data-tier를 내고, 계층별 크기·스타일 규칙을 지키는지 본다.
import { createElement, type ComponentType, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import * as icons from './icons'
import { SENSOR_KINDS } from './state/app'

type Tier = icons.IconTier
const TIERS: Tier[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G']
// 계층 크기: A 28, B 16(D2), C 18·20·22(E-STOP·기록 바·조작창), D 16, E 8~14(긴 변; 끌기 6×10·펼침 8×5), F 16, G 32.
const SIZE: Record<Tier, (px: number) => boolean> = {
  A: (px) => px === 28,
  B: (px) => px === 16,
  C: (px) => [18, 20, 22].includes(px),
  D: (px) => px === 16,
  E: (px) => px >= 8 && px <= 14,
  F: (px) => px === 16,
  G: (px) => px === 32
}

// 필수 props가 있는 아이콘은 선택지마다 그린다.
const variants = (name: string, C: ComponentType<Record<string, unknown>>): { label: string; el: (p?: Record<string, unknown>) => ReactElement }[] => {
  const kinds: Record<string, string[]> = { MechanismIcon: ['arm', 'gripper', 'hand'], SensorChannelIcon: SENSOR_KINDS.map((k) => k.id) }
  return (kinds[name] ?? [undefined]).map((kind) => ({
    label: kind ? `${name}(${kind})` : name,
    el: (p = {}) => createElement(C, kind ? { kind, ...p } : p)
  }))
}
const components = Object.entries(icons).filter(([name, v]) => /Icon$/.test(name) && typeof v === 'function') as [string, ComponentType<Record<string, unknown>>][]
const cases = [
  ...components.flatMap(([name, C]) => variants(name, C).map((v) => ({ ...v, name }))),
  ...Object.entries(icons.CHART_FORM_ICONS).map(([form, el]) => ({ label: `CHART_FORM_ICONS.${form}`, name: undefined, el: () => el }))
]

const svg = (el: ReactElement): { attrs: Record<string, string>; html: string } => {
  const html = renderToStaticMarkup(el)
  const head = html.match(/^<svg([^>]*)>/)
  if (!head) throw new Error(`svg가 아님: ${html.slice(0, 40)}`)
  return { attrs: Object.fromEntries([...head[1].matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]])), html }
}

describe('아이콘 계층 판정', () => {
  it('아이콘을 빠짐없이 모은다', () => {
    expect(components.length).toBeGreaterThan(40)
    expect(Object.keys(icons.CHART_FORM_ICONS)).toHaveLength(5)
  })

  it.each(cases)('$label: data-icon·data-tier와 계층 크기', ({ el, name }) => {
    const { attrs } = svg(el())
    expect(attrs['data-icon']).toBeTruthy()
    if (name) expect(attrs['data-icon']).toBe(name)
    const tier = attrs['data-tier'] as Tier
    expect(TIERS).toContain(tier)
    const [width, height] = [Number(attrs.width), Number(attrs.height)]
    if (tier === 'E') expect(SIZE.E(Math.max(width, height)), `E ${width}×${height}px`).toBe(true)
    else expect(SIZE[tier](width) && height === width, `${tier} ${width}×${height}px`).toBe(true)
  })

  it.each(cases)('$label: 계층 스타일(D3·D6)', ({ el }) => {
    const { attrs, html } = svg(el())
    const tier = attrs['data-tier'] as Tier
    const colored = /var\(--icon-|url\(#/.test(html)
    // 컬러는 대상·주요 동작·리본·상태·빈 상태 그림에만. 보조 동작·창 조작은 단색(currentColor).
    if (tier === 'D' || tier === 'E') expect(colored, '단색이어야 함').toBe(false)
    else expect(colored, '컬러여야 함').toBe(true)
    // 대상(B) 타일의 흰 기호는 한 굵기: GLYPH_LINE 2.5(16px에서 1.67px). 덮어써서 가늘게 만들지 않는다.
    if (tier === 'B') for (const m of html.matchAll(/stroke-width="([\d.]+)"/g)) expect(Number(m[1]), 'B 기호 선 굵기').toBe(2.5)
    if (tier !== 'D' && tier !== 'E') return
    // 얇은 선 금지: 채우지 않은 선은 렌더 굵기 1.75px 이상(D6).
    const scale = Number(attrs.width) / Number(attrs.viewBox.split(' ')[2])
    for (const m of html.matchAll(/<(?!svg)\w+([^>]*)>/g)) {
      const width = m[1].match(/stroke-width="([\d.]+)"/)
      const fill = m[1].match(/fill="([^"]+)"/)
      if (!width || (fill && fill[1] !== 'none') || /stroke="none"/.test(m[1])) continue
      expect(Number(width[1]) * scale, `선 ${width[1]} × ${scale}`).toBeGreaterThanOrEqual(1.75 - 1e-9)
    }
  })

  it.each(TIERS.filter((t) => t !== 'C' && t !== 'E'))('tier="%s"로 넘기면 그 계층 크기가 된다', (tier) => {
    for (const { el, label } of cases.filter((c) => c.name)) {
      const { attrs } = svg(el({ tier }))
      expect(attrs['data-tier'], label).toBe(tier)
      expect(SIZE[tier](Number(attrs.width)), `${label} ${attrs.width}px`).toBe(true)
    }
  })
})
