import { useEffect, useRef } from 'react'
import { drawGripper } from '../canvas/gripper'
import { useStore } from '../state/store'

function Key({ bg, border, children }: Readonly<{ bg: string; border?: string; children: string }>): JSX.Element {
  return (
    <span className="flex items-center gap-1.5">
      <i className="inline-block size-3 rounded-[3px]" style={{ background: bg, border }} />
      {children}
    </span>
  )
}

export function GripperView(): JSX.Element {
  const ref = useRef<HTMLCanvasElement>(null)

  // 매 프레임 다시 그린다 (데이터는 buffers에서 직접 읽음)
  useEffect(() => {
    let raf = 0
    const loop = (): void => {
      if (ref.current) drawGripper(ref.current, useStore.getState().draft.initGapMm)
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [])

  return (
    <section className="flex min-h-0 flex-1 flex-col px-7 pb-3 pt-2" aria-label="그리퍼와 센서">
      <div className="cwrap">
        <canvas ref={ref} aria-label="그리퍼와 손가락별 2×2 센서 상태" />
      </div>
      <div className="flex flex-wrap justify-center gap-x-5 gap-y-1 pt-2 text-xs text-muted-foreground">
        <Key bg="var(--ok-bg)">정상</Key>
        <Key bg="var(--warn-bg)" border="1.5px solid var(--warn)">
          전조
        </Key>
        <Key bg="var(--slip)">미끄러짐</Key>
        <Key bg="var(--fault-bg)" border="1.5px dashed var(--fault)">
          읽기 실패
        </Key>
        <span>화살표 = 미끄러지는 방향 · 숫자 = 이동량(counts) · Q = 신호 품질</span>
      </div>
    </section>
  )
}
