import { useEffect } from 'react'
import { Toaster } from 'sonner'
import { ControlPanel } from './components/ControlPanel'
import { EventList } from './components/EventList'
import { GripperView } from './components/GripperView'
import { SettingsScreen } from './components/SettingsScreen'
import { SpeedChart } from './components/SpeedChart'
import { StatusStrip } from './components/StatusStrip'
import { TopBar } from './components/TopBar'
import { TooltipProvider } from './components/ui/tooltip'
import { EVALUATE_INTERVAL_MS } from './config'
import { evaluate, ingest, startRateMeter } from './state/engine'
import { useStore } from './state/store'

export function App(): JSX.Element {
  const screen = useStore((s) => s.screen)

  useEffect(() => {
    // 화면 멈춤 중에는 센서 값만 버리고 그리퍼 상태·연결·응답은 계속 받는다
    const off = globalThis.tac.onBatch((msgs) => ingest(useStore.getState().paused ? msgs.filter((m) => m.type !== 'frame') : msgs))
    const t = setInterval(evaluate, EVALUATE_INTERVAL_MS)
    const stopRate = startRateMeter()
    // 시작하면 더미 장비로 바로 연결해 시연 화면을 보여준다
    void globalThis.tac.connect({ mode: 'mock' })
    return () => {
      off()
      clearInterval(t)
      stopRate()
    }
  }, [])

  return (
    <TooltipProvider delayDuration={200}>
      <div className="flex h-full flex-col">
        <TopBar />
        {screen === 'monitor' ? (
          <main className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_316px]">
            <div className="flex min-h-0 min-w-0 flex-col">
              <StatusStrip />
              <GripperView />
              <SpeedChart />
            </div>
            <aside className="flex min-h-0 flex-col border-l border-border bg-sidebar">
              <ControlPanel />
              <EventList />
            </aside>
          </main>
        ) : (
          <SettingsScreen />
        )}
      </div>
      <Toaster position="bottom-right" richColors closeButton toastOptions={{ style: { fontFamily: 'var(--f)' } }} />
    </TooltipProvider>
  )
}
