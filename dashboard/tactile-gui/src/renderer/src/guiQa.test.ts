// GUI 화면 QA 계획 2장의 정적 검사(1단계). 소스를 글자로 읽어 화면 목록·토큰 밖 값·토큰 대비·오류 원문 노출을 확인한다.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { excluded, screens } from '../../../qa/screens'
import { KNOWN_CONTRAST_FAILURES } from '../../../qa/known-issues'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const read = (path: string): string => readFileSync(join(root, path), 'utf8')
const sources = (dir: string, ext: RegExp): { path: string; text: string }[] =>
  readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter((name) => ext.test(name) && !/\.test\.tsx?$/.test(name))
    .map((name) => ({ path: `${dir}/${name.replaceAll('\\', '/')}`, text: read(join(dir, name)) }))
const all = (text: string, pattern: RegExp, group = 1): string[] => [...text.matchAll(pattern)].map((m) => m[group])

const renderer = sources('src/renderer/src', /\.tsx?$/)
const styles = read('src/renderer/src/styles.css').replace(/\/\*[\s\S]*?\*\//g, '')

describe('화면 목록 대조', () => {
  const codeItems = (): Set<string> => {
    const items = new Set<string>()
    for (const { text } of renderer) {
      for (const id of all(text, /panelId="([^"]+)"/g)) items.add(`panel:${id}`)
      // panelId={a ? 'x' : 'y'} · panelId={props.panelId ?? 'x'}: 선택지로 나오는 글자만 id로 본다.
      for (const expr of all(text, /panelId=\{([^}]*)\}/g)) for (const id of all(expr, /(?:\?\?|\?|:)\s*'([^']+)'/g)) items.add(`panel:${id}`)
      for (const id of all(text, /<GuiPanel id="([^"]+)"/g)) items.add(`panel:${id}`)
      for (const id of all(text, /useGuiPanel\(\{ id: '([^']+)'/g)) items.add(`panel:${id}`)
      // `prefix:${...}` 형태로 여러 개 뜨는 패널 id
      for (const line of text.split('\n').filter((l) => /panelId|<GuiPanel id/.test(l))) {
        for (const prefix of all(line, /`([a-z][a-z-]*:)\$\{/g)) items.add(`panel:${prefix}*`)
      }
    }
    const openType = /type Open = ([^\n]+)/.exec(read('src/renderer/src/App.tsx'))?.[1] ?? ''
    for (const value of all(openType, /'([^']+)'/g)) items.add(`open:${value}`)
    const openGui = /open_gui_panel: z\.strictObject\(\{\s*panel: z\.enum\(\[([^\]]+)\]/.exec(read('src/shared/mcpGui.mts'))?.[1] ?? ''
    for (const value of all(openGui, /'([^']+)'/g)) items.add(`mcp:${value}`)
    for (const id of all(read('src/main/index.ts'), /trackNativeDialog\([^,]+,\s*'([^']+)'/g)) items.add(`native:${id}`)
    return items
  }

  it('코드의 모든 패널·Open·MCP 대상·네이티브 창이 screens 또는 excluded에 있다', () => {
    const items = codeItems()
    expect(items.size).toBeGreaterThan(40)
    const listed = new Set([...screens.flatMap((s) => s.covers), ...excluded.map((e) => e.item)])
    expect([...items].filter((item) => !listed.has(item)), 'qa/screens.ts에 해당 S의 covers나 excluded(이유 포함)로 추가하세요').toEqual([])
    expect([...listed].filter((item) => !items.has(item)), '코드에서 사라진 항목입니다. qa/screens.ts에서 지우세요').toEqual([])
    expect(excluded.filter((e) => !e.reason.trim())).toEqual([])
  })
})

// 토큰 밖 값 기준선. 늘면 실패하고, 줄면 상수를 낮추라고 실패한다(디자인 계획 P2b에서 0으로 낮춤).
const BASELINE = {
  cssColor: 0,
  cssRadius: 9,
  cssFontSize: 1,
  cssZIndex: 1,
  cssWeight: 0,
  cssLeading: 1,
  cssSpace: 76,
  cssHeight: 48,
  cssMotion: 5,
  tsxInlineColor: 0,
  errorText: 0
}

const expectBaseline = (name: keyof typeof BASELINE, actual: number): void => {
  expect.soft(actual, `${name}: 기준선 ${BASELINE[name]}보다 늘었습니다. 토큰을 쓰세요`).toBeLessThanOrEqual(BASELINE[name])
  expect.soft(actual, `${name}: ${actual}로 줄었습니다. guiQa.test.ts의 BASELINE.${name}을 ${actual}로 낮추세요`).toBeGreaterThanOrEqual(BASELINE[name])
}

describe('토큰 밖 값', () => {
  const outside = styles
    .replace(/:root\s*\{[^}]*\}/, '')
    .replace(/:root\[data-theme='dark'\]\s*\{[^}]*\}/, '')
  const decls = [...outside.matchAll(/([a-z-]+)\s*:\s*([^;{}]+)(?=[;}])/gi)].map((m) => ({ prop: m[1].toLowerCase(), value: m[2] }))
  const color = /#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/gi
  const literalSize = (value: string): boolean => /\d(?:px|rem|em|%|pt)\b/.test(value.replace(/var\([^)]*\)/g, ''))

  it('styles.css', () => {
    expectBaseline('cssColor', decls.reduce((n, d) => n + (d.value.match(color)?.length ?? 0), 0))
    expectBaseline('cssRadius', decls.filter((d) => /^border(-[a-z]+)*-radius$/.test(d.prop) && literalSize(d.value)).length)
    expectBaseline('cssFontSize', decls.filter((d) => (d.prop === 'font-size' || d.prop === 'font') && literalSize(d.value)).length)
    expectBaseline('cssZIndex', decls.filter((d) => d.prop === 'z-index' && /\d/.test(d.value.replace(/var\([^)]*\)/g, ''))).length)
    expectBaseline('cssSpace', decls.filter((d) => /^(?:(?:padding|margin)(?:-[a-z]+)*|(?:row-|column-)?gap)$/.test(d.prop)).reduce((n, d) => n + (d.value.replace(/var\([^)]*\)/g, '').match(/\d(?:\.\d+)?px\b\b/g)?.length ?? 0), 0))
    expectBaseline('cssHeight', decls.filter((d) => (d.prop === 'height' || d.prop === 'min-height') && /\dpx\b/.test(d.value.replace(/var\([^)]*\)/g, ''))).length)
    // 시간은 --motion-*만. 예외: 사이드바 접기 180ms(FOLD_MS 짝)와 줄이기에서도 돌아야 하는 spin·rec-blink.
    expectBaseline('cssMotion', decls.filter((d) => (d.prop === 'transition' || d.prop === 'animation') && /\d(?:\.\d+)?m?s\b/.test(d.value.replace(/var\([^)]*\)/g, ''))).length)
    // 굵기는 --weight-*만(600 금지 포함, D11). 행간은 --leading-*만(칩 높이와 연동된 22px 하나가 예외).
    expectBaseline('cssWeight', decls.filter((d) => (d.prop === 'font-weight' || d.prop === 'font') && /\b[1-9]00\b/.test(d.value.replace(/var\([^)]*\)/g, ''))).length)
    expectBaseline('cssLeading', decls.filter((d) => (d.prop === 'line-height' && /\d/.test(d.value.replace(/var\([^)]*\)/g, ''))) || (d.prop === 'font' && /\/\s*\d/.test(d.value))).length)
  })

  it('TSX 인라인 style의 색', () => {
    let count = 0
    for (const { path, text } of renderer) {
      if (!path.endsWith('.tsx')) continue
      for (let at = text.indexOf('style={{'); at >= 0; at = text.indexOf('style={{', at + 1)) {
        let depth = 0
        let end = at + 6
        for (; end < text.length; end++) {
          if (text[end] === '{') depth++
          else if (text[end] === '}' && --depth === 0) break
        }
        count += text.slice(at, end).match(color)?.length ?? 0
      }
    }
    expectBaseline('tsxInlineColor', count)
  })
})

// 디자인 계획 4.2 아이콘 버튼: 글자 없는 버튼은 .icon-button 한 규칙(누르는 영역 24px 이상)이고 aria-label이 이름이다.
describe('아이콘 버튼', () => {
  it('.icon-button 버튼마다 aria-label이 있다', () => {
    const missing: string[] = []
    let count = 0
    for (const { path, text } of renderer) {
      if (!path.endsWith('.tsx')) continue
      for (const tag of all(text, /<button\b((?:[^>]|=>)*?)>/g)) {
        if (!/className=["{`][^"`]*\bicon-button\b/.test(tag)) continue
        count++
        if (!/\baria-label=/.test(tag)) missing.push(`${path}: ${tag.trim().slice(0, 80)}`)
      }
    }
    expect(count).toBeGreaterThan(20)
    expect(missing).toEqual([])
  })
})

describe('오류 원문 노출', () => {
  it('String(error)·error.message를 화면 문구로 바로 쓰는 곳이 늘지 않는다', () => {
    const name = '(?:e|err|error|reason)'
    const patterns = [
      new RegExp(`\\bset[A-Z]\\w*\\(\\s*String\\(\\s*${name}\\s*\\)\\s*\\)`, 'g'),
      new RegExp(`\\$\\{[^}]*\\b${name}\\.message[^}]*\\}`, 'g')
    ]
    expectBaseline('errorText', renderer.reduce((n, { text }) => n + patterns.reduce((m, p) => m + (text.match(p)?.length ?? 0), 0), 0))
  })
})

type Rgba = [number, number, number, number]
const parseColor = (value: string): Rgba => {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim())
  if (hex) {
    const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join('') : hex[1]
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1]
  }
  const fn = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/.exec(value.trim())
  if (!fn) throw new Error(`색을 읽지 못했습니다: ${value}`)
  return [Number(fn[1]), Number(fn[2]), Number(fn[3]), fn[4] === undefined ? 1 : Number(fn[4])]
}
const luminance = ([r, g, b]: Rgba): number => {
  const lin = (c: number): number => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}
// 반투명 토큰(--line 등)은 바탕 위에 겹친 색으로 잰다.
const over = ([r, g, b, a]: Rgba, [br, bg, bb]: Rgba): Rgba => [r * a + br * (1 - a), g * a + bg * (1 - a), b * a + bb * (1 - a), 1]
const contrast = (fg: Rgba, bg: Rgba): number => {
  const [x, y] = [luminance(over(fg, bg)), luminance(bg)].sort((a, b) => b - a)
  return (x + 0.05) / (y + 0.05)
}

describe('토큰 대비', () => {
  const tokens = (block: string): Record<string, string> =>
    Object.fromEntries([...block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]))
  const light = tokens(/:root\s*\{([^}]*)\}/.exec(styles)?.[1] ?? '')
  const dark = { ...light, ...tokens(/:root\[data-theme='dark'\]\s*\{([^}]*)\}/.exec(styles)?.[1] ?? '') }
  const backgrounds = ['--bg', '--bg-2', '--chrome', '--fill']
  const rules: [string[], number][] = [
    [['--ink', '--ink-2', '--ink-3', '--alert-ink', '--ok-ink', '--info-ink', '--warn-ink'], 4.5],
    [['--ok', '--warn', '--alert'], 3],
    [['--line', '--line-2', '--line-strong', '--line-control'], 3]
  ]

  it('정한 조합이 기준을 넘고, 미달은 qa/known-issues.ts 목록과 같다', () => {
    const failures: Record<string, number> = {}
    for (const [theme, map] of [['light', light], ['dark', dark]] as const) {
      for (const [fgs, min] of rules) for (const fg of fgs) for (const bg of backgrounds) {
        const ratio = contrast(parseColor(map[fg]), parseColor(map[bg]))
        if (ratio < min) failures[`${theme} ${fg}/${bg}`] = Math.round(ratio * 100) / 100
      }
    }
    const known = Object.keys(KNOWN_CONTRAST_FAILURES)
    expect(Object.fromEntries(Object.entries(failures).filter(([k]) => !known.includes(k))), '새 대비 미달 조합입니다. 토큰 값을 고치세요').toEqual({})
    expect(known.filter((k) => !(k in failures)), '이제 기준을 넘습니다. qa/known-issues.ts에서 빼세요').toEqual([])
  })
})
