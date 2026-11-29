import type { ReactNode } from 'react'
import { Pause, Play, RefreshCw, RotateCcw } from 'lucide-react'
import { FINGERS, TOTAL_CELLS } from '@shared/sensorLayout'
import { NO_PORT, useConnection, type ConnectMode } from '../hooks/useConnection'
import { useStore, type Screen } from '../state/store'
import { cn } from '@/lib/utils'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogTrigger
} from './ui/alert-dialog'
import { Button } from './ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'

const SCREENS: { id: Screen; label: string }[] = [
  { id: 'monitor', label: '모니터링' },
  { id: 'settings', label: '설정' }
]

function IconButton({ label, onClick, children }: Readonly<{ label: string; onClick: () => void; children: ReactNode }>): JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon" onClick={onClick} aria-label={label}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

export function TopBar(): JSX.Element {
  const screen = useStore((s) => s.screen)
  const setScreen = useStore((s) => s.setScreen)
  const rate = useStore((s) => s.rateHz)
  const okCells = useStore((s) => s.okCells)
  const demoPaused = useStore((s) => s.demoPaused)
  const c = useConnection()

  return (
    <header className="flex h-14 shrink-0 items-center gap-6 border-b border-border bg-background px-5">
      <div className="flex items-center gap-3">
        <span className="text-[13px] font-semibold tracking-wide text-primary">촉각 모니터</span>
      </div>

      <nav className="flex h-full items-stretch" aria-label="화면">
        {SCREENS.map((s) => (
          <button
            key={s.id}
            type="button"
            aria-current={screen === s.id ? 'page' : undefined}
            onClick={() => setScreen(s.id)}
            className={cn(
              'cursor-pointer border-b-2 px-3 text-[13.5px] transition-colors',
              screen === s.id
                ? 'border-primary font-semibold text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            )}
          >
            {s.label}
          </button>
        ))}
      </nav>

      <div className="flex-1" />

      {c.connected ? (
        <div className="flex items-center gap-5">
          <div className="flex items-center gap-2 text-[13px]">
            <span className="size-2 rounded-full bg-ok" />
            <span className="font-medium">{c.label}</span>
            <span className="text-muted-foreground">
              {c.paused ? '화면 멈춤' : `${rate} Hz`} ·{' '}
              <span className={okCells < TOTAL_CELLS ? 'font-semibold text-slip' : ''}>
                센서 {okCells}/{TOTAL_CELLS}칸
              </span>
            </span>
            {c.isMock && demoPaused && (
              <button
                type="button"
                onClick={c.restartDemo}
                className="cursor-pointer rounded-full bg-muted px-2.5 py-0.5 text-xs text-muted-foreground hover:text-foreground"
              >
                수동 조작 중 · 자동 시연 다시 시작
              </button>
            )}
          </div>
          <div className="flex items-center gap-1">
            {c.isMock && (
              <IconButton label="자동 시연 처음부터" onClick={c.restartDemo}>
                <RotateCcw />
              </IconButton>
            )}
            <IconButton label={c.paused ? '화면 재개' : '화면 멈춤 (장비는 계속 동작)'} onClick={c.togglePause}>
              {c.paused ? <Play /> : <Pause />}
            </IconButton>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button variant="outline" size="sm" className="ml-1">
                  연결 해제
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogTitle>장비 연결을 끊을까요?</AlertDialogTitle>
                <AlertDialogDescription>화면 표시만 멈추고, 그리퍼 제어는 장비(MCU)가 계속합니다.</AlertDialogDescription>
                <AlertDialogFooter>
                  <AlertDialogCancel>취소</AlertDialogCancel>
                  <AlertDialogAction onClick={c.disconnect}>연결 해제</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <Select value={c.mode} onValueChange={(v) => c.setMode(v as ConnectMode)}>
            <SelectTrigger className="w-40" aria-label="연결 방식">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="mock">더미 장비 (시연)</SelectItem>
              <SelectItem value="serial">시리얼 장비</SelectItem>
            </SelectContent>
          </Select>
          {c.mode === 'serial' &&
            FINGERS.map((f) => (
              <Select key={f.sensor} value={c.selected[f.sensor]} onValueChange={(v) => c.selectPort(f.sensor, v)}>
                <SelectTrigger className="w-36" aria-label={`${f.name} 센서 포트`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_PORT}>{f.name}: 없음</SelectItem>
                  {c.ports.map((p) => (
                    <SelectItem key={p.path} value={p.path}>
                      {f.name}: {p.path}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ))}
          {c.mode === 'serial' && (
            <IconButton label="포트 목록 새로고침" onClick={c.refreshPorts}>
              <RefreshCw />
            </IconButton>
          )}
          <Button disabled={c.busy || (c.mode === 'serial' && c.nothingSelected)} onClick={c.connect}>
            연결
          </Button>
        </div>
      )}
    </header>
  )
}
