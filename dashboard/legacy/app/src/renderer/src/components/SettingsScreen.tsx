// 세부 설정. 아래 항목들은 펌웨어 통신 규격이 정해지면 $SET에 추가한다 (지금은 화면만).
import type { ReactNode } from 'react'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'

function Field({
  id,
  label,
  hint,
  unit,
  children
}: Readonly<{
  id?: string
  label: string
  hint?: string
  unit?: string
  children: ReactNode
}>): JSX.Element {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_160px_44px] items-center gap-4 py-3">
      <label htmlFor={id}>
        <span className="block text-[13.5px]">{label}</span>
        {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
      </label>
      {children}
      <span className="text-xs text-muted-foreground">{unit}</span>
    </div>
  )
}

function Group({ title, children }: Readonly<{ title: string; children: ReactNode }>): JSX.Element {
  return (
    <section className="pt-8 first:pt-0">
      <h2 className="m-0 mb-1 text-[15px] font-semibold">{title}</h2>
      <div className="divide-y divide-border">{children}</div>
    </section>
  )
}

const PLACES = ['좌상', '우상', '좌하', '우하']

function Placement({ name }: Readonly<{ name: string }>): JSX.Element {
  return (
    <div>
      <div className="mb-2 text-[13px] text-muted-foreground">{name}</div>
      <div className="grid w-44 grid-cols-2 gap-1.5">
        {PLACES.map((p, i) => (
          <div key={p} className="flex aspect-[1.6] flex-col items-center justify-center rounded-md bg-muted text-xs">
            <b className="text-[13px]">ch{i}</b>
            <span className="text-muted-foreground">{p}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

export function SettingsScreen(): JSX.Element {
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <div className="mx-auto max-w-3xl px-8 py-8">
        <Group title="감지">
          <Field id="sHold" label="판정 지속 시간" hint="이 시간 이상 기준을 넘어야 전조로 판단" unit="ms">
            <Input id="sHold" type="number" defaultValue={20} className="text-right" />
          </Field>
          <Field id="sIqa" label="최소 신호 품질" hint="이보다 낮은 칸은 판정에서 제외" unit="IQA">
            <Input id="sIqa" type="number" defaultValue={40} className="text-right" />
          </Field>
          <Field label="부분 미끄러짐 판정" hint="4칸 중 몇 칸이 먼저 움직이면 부분 미끄러짐인지">
            <Select defaultValue="2">
              <SelectTrigger aria-label="부분 미끄러짐 판정">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="2">1~2칸</SelectItem>
                <SelectItem value="1">1칸</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        </Group>

        <Group title="보정">
          <Field id="sMin" label="최소 간격" hint="이보다 좁히지 않음 (물체 보호)" unit="mm">
            <Input id="sMin" type="number" step={0.1} defaultValue={6} className="text-right" />
          </Field>
          <Field id="sMax" label="최대 보정 횟수" hint="한 번 파지할 때" unit="회">
            <Input id="sMax" type="number" defaultValue={3} className="text-right" />
          </Field>
          <Field id="sCool" label="보정 사이 대기" hint="연속 보정 방지" unit="ms">
            <Input id="sCool" type="number" defaultValue={50} className="text-right" />
          </Field>
        </Group>

        <Group title="센서 배치">
          <div className="flex gap-12 py-4">
            <Placement name="왼쪽 손가락 · 센서 A" />
            <Placement name="오른쪽 손가락 · 센서 B" />
          </div>
        </Group>

        <div className="mt-8 flex items-center justify-between border-t border-border pt-5">
          <span className="text-xs text-muted-foreground">이 화면의 항목은 펌웨어 통신 규격을 합의한 뒤 장비와 연결됩니다.</span>
          <Button disabled>장비에 적용</Button>
        </div>
      </div>
    </div>
  )
}
