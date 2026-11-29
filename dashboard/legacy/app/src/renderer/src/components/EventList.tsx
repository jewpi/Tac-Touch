import { useStore, type EventSeverity } from '../state/store'

const DOT: Record<EventSeverity, string> = {
  info: 'var(--metal)',
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  slip: 'var(--slip)',
  fault: 'var(--fault)'
}

export function EventList(): JSX.Element {
  const events = useStore((s) => s.events)
  return (
    <section className="flex min-h-0 flex-1 flex-col border-t border-border px-5 pt-4" aria-label="이벤트">
      <div className="mb-2 flex items-baseline justify-between">
        <h3 className="m-0 text-[12px] font-semibold tracking-wide text-muted-foreground">이벤트</h3>
        <span className="text-xs text-muted-foreground">{events.length}건</span>
      </div>
      <ul className="-mx-2 m-0 min-h-0 flex-1 list-none overflow-auto p-0 pb-3">
        {events.map((e) => (
          <li
            key={e.id}
            className="ev-new grid grid-cols-[8px_58px_minmax(0,1fr)] items-baseline gap-2 rounded-md px-2 py-1.5 text-[12.5px]"
          >
            <span className="size-2 translate-y-[-1px] rounded-full" style={{ background: DOT[e.sev] }} />
            <span className="text-xs text-muted-foreground">{e.time}</span>
            <span className="min-w-0">
              {e.msg}
              {e.sub && <span className="block text-[11.5px] text-muted-foreground">{e.sub}</span>}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}
