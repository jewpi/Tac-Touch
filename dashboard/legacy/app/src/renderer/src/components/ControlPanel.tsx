import { useEffect, type ReactNode } from 'react'
import { Info } from 'lucide-react'
import { toast } from 'sonner'
import { CMD_RELEASE, encodeGripStart, encodeSettings } from '@shared/protocol'
import { ACK_TIMEOUT_MS } from '../config'
import { useStore } from '../state/store'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { Slider } from './ui/slider'
import { Segmented } from './ui/toggle-group'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'

function Row({
  label,
  htmlFor,
  children,
  dot
}: Readonly<{ label: ReactNode; htmlFor?: string; children: ReactNode; dot?: string }>): JSX.Element {
  return (
    <div className="flex items-center gap-3">
      <label htmlFor={htmlFor} className="flex flex-1 items-center gap-2 whitespace-nowrap text-[13px]">
        {dot && <span className="size-2 rounded-full" style={{ background: dot }} />}
        {label}
      </label>
      {children}
    </div>
  )
}

function Section({ title, aside, children }: Readonly<{ title: string; aside?: ReactNode; children: ReactNode }>): JSX.Element {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-1.5">
        <h3 className="m-0 text-[12px] font-semibold tracking-wide text-muted-foreground">{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  )
}

export function ControlPanel(): JSX.Element {
  const draft = useStore((s) => s.draft)
  const setDraft = useStore((s) => s.setDraft)
  const applyState = useStore((s) => s.applyState)
  const gripping = useStore((s) => s.grip.gripping)

  const apply = (): void => {
    useStore.getState().markSending()
    void globalThis.tac.send(encodeSettings(useStore.getState().draft))
  }
  // 2초 안에 ACK가 없으면 실패로 표시 (실제 펌웨어는 아직 ACK 미지원)
  useEffect(() => {
    if (applyState !== 'sending') return
    const t = setTimeout(() => {
      if (useStore.getState().applyState !== 'sending') return
      useStore.setState({ applyState: 'dirty' })
      useStore.getState().addEvent('fault', '설정 적용 응답 없음', '장비가 $ACK,SET을 보내지 않음')
      toast.error('장비가 응답하지 않았습니다', { description: '설정이 적용되지 않았을 수 있습니다.' })
    }, ACK_TIMEOUT_MS)
    return () => clearTimeout(t)
  }, [applyState])

  const r = draft.ratio,
    g0 = draft.initGapMm
  const g1 = Math.round(g0 * r * 10) / 10,
    g2 = Math.round(g1 * r * 10) / 10
  let status: string
  if (applyState === 'same') status = '장비와 같음'
  else if (applyState === 'dirty') status = '바뀐 값이 아직 적용되지 않음'
  else if (applyState === 'sending') status = '보내는 중…'
  else status = `${applyState.at}에 적용됨`

  return (
    <div className="flex flex-col gap-7 px-5 pb-5 pt-5">
      <Section title="파지">
        <div className="grid grid-cols-2 gap-2">
          <Button
            variant={gripping ? 'default' : 'outline'}
            onClick={() => {
              if (gripping) return
              useStore.setState({ demoPaused: true })
              void globalThis.tac.send(encodeGripStart(draft.initGapMm))
            }}
          >
            {gripping ? '파지 중' : '파지 시작'}
          </Button>
          <Button
            variant="outline"
            disabled={!gripping}
            onClick={() => {
              useStore.setState({ demoPaused: true })
              void globalThis.tac.send(CMD_RELEASE)
            }}
          >
            놓기
          </Button>
        </div>
        <Segmented
          aria-label="보정 모드"
          value={draft.autoCorrect ? 'auto' : 'manual'}
          onChange={(v) => setDraft({ autoCorrect: v === 'auto' })}
          options={[
            { value: 'auto', label: '자동 보정' },
            { value: 'manual', label: '수동' }
          ]}
          className="w-full"
        />
        <Row label="시작 간격" htmlFor="qInit">
          <div className="flex items-center gap-1.5">
            <Input
              id="qInit"
              type="number"
              step={0.5}
              className="w-20 text-right"
              value={draft.initGapMm}
              onChange={(e) => setDraft({ initGapMm: Number(e.target.value) || 10 })}
            />
            <span className="w-9 text-xs text-muted-foreground">mm</span>
          </div>
        </Row>
      </Section>

      <Section
        title="감지·보정"
        aside={
          <Tooltip>
            <TooltipTrigger asChild>
              <Info className="size-3.5 cursor-help text-muted-foreground" aria-label="기준값 안내" />
            </TooltipTrigger>
            <TooltipContent>
              기준값은 예시입니다. 기업과 협의해 확정합니다. 이동량 단위는 counts(스캔 한 번의 상대 이동량)입니다.
            </TooltipContent>
          </Tooltip>
        }
      >
        <div>
          <div className="flex items-baseline justify-between text-[13px]">
            <label htmlFor="qRatio">보정 비율</label>
            <b className="font-semibold">× {r.toFixed(2)}</b>
          </div>
          <Slider
            id="qRatio"
            min={0.8}
            max={0.99}
            step={0.01}
            value={[r]}
            onValueChange={([v]) => setDraft({ ratio: v })}
            aria-label="보정 비율"
          />
          <div className="text-xs text-muted-foreground">
            미끄러질 때마다 {g0.toFixed(1)} → {g1.toFixed(1)} → {g2.toFixed(1)} mm
          </div>
        </div>
        <Row label="전조 기준" htmlFor="qWarn" dot="var(--warn)">
          <div className="flex items-center gap-1.5">
            <Input
              id="qWarn"
              type="number"
              min={1}
              max={60}
              className="w-20 text-right"
              value={draft.warn}
              onChange={(e) => setDraft({ warn: Number(e.target.value) || 1 })}
            />
            <span className="w-9 text-xs text-muted-foreground">counts</span>
          </div>
        </Row>
        <Row label="미끄러짐 기준" htmlFor="qSlip" dot="var(--slip)">
          <div className="flex items-center gap-1.5">
            <Input
              id="qSlip"
              type="number"
              min={1}
              max={60}
              className="w-20 text-right"
              value={draft.slip}
              onChange={(e) => setDraft({ slip: Number(e.target.value) || 1 })}
            />
            <span className="w-9 text-xs text-muted-foreground">counts</span>
          </div>
        </Row>
        <Row label="샘플링">
          <div className="flex items-center gap-1.5">
            <Select value={String(draft.rateHz)} onValueChange={(v) => setDraft({ rateHz: Number(v) })}>
              <SelectTrigger className="w-20" aria-label="샘플링">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="100">100</SelectItem>
                <SelectItem value="200">200</SelectItem>
              </SelectContent>
            </Select>
            <span className="w-9 text-xs text-muted-foreground">Hz</span>
          </div>
        </Row>
        <div className="flex items-center justify-between gap-3 pt-1">
          <span className={'text-xs ' + (applyState === 'dirty' ? 'font-semibold text-warn' : 'text-muted-foreground')}>{status}</span>
          <Button size="sm" disabled={applyState === 'same' || applyState === 'sending'} onClick={apply}>
            장비에 적용
          </Button>
        </div>
      </Section>
    </div>
  )
}
