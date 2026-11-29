import { MAX_CORRECTIONS } from '../config'
import { useStore } from '../state/store'

/** 맨 위 상태 줄: 한 단어 + 이유 한 줄 + 그리퍼 수치. 평상시엔 색 없이, 이상 시에만 칠한다 */
export function StatusStrip(): JSX.Element {
  const verdict = useStore((s) => s.verdict)
  const grip = useStore((s) => s.grip)
  const init = useStore((s) => s.draft.initGapMm)
  const corrected = grip.gripping && grip.gapMm < init
  return (
    <output className={`strip ${verdict.cls} flex items-center gap-8 px-7 py-4`} aria-label="현재 상태">
      <span className="word min-w-[130px] text-[34px] font-bold leading-none tracking-tight">{verdict.word}</span>
      <span className="m-0 min-w-0 flex-1 text-[14px] leading-snug">{verdict.why}</span>
      <span className="flex shrink-0 gap-7">
        <Metric label="그리퍼 간격" value={grip.gapMm.toFixed(1)} unit="mm" alert={corrected && verdict.cls !== 'slip'} />
        <Metric label="이번 파지 보정" value={String(grip.corrections)} unit={`/ ${MAX_CORRECTIONS}회`} />
        <Metric label="감지 → 명령" value={grip.latencyMs === null ? '—' : String(grip.latencyMs)} unit="ms" />
      </span>
    </output>
  )
}

function Metric({ label, value, unit, alert }: Readonly<{ label: string; value: string; unit: string; alert?: boolean }>): JSX.Element {
  return (
    <span className="metric flex flex-col items-end leading-tight">
      <span className="text-[11.5px] text-muted-foreground">{label}</span>
      <b className="text-[18px] font-semibold" style={alert ? { color: 'var(--slip)' } : undefined}>
        {value}
        <small className="ml-1 text-[11.5px] font-normal opacity-70">{unit}</small>
      </b>
    </span>
  )
}
