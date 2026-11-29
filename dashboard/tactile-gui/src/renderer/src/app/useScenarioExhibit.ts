import { useCallback, useEffect, useState } from 'react'
import type { ApplicationState } from '../api/client'
import { readScenarioRuns } from '../contracts/scenarios'
import type { useExhibitFullscreen } from './useExhibitFullscreen'

const scenarioStateKey = JSON.stringify(['scenario/state', 'core', null])
const finished = new Set(['succeeded', 'cancelled', 'failed', 'attention_required'])

interface ScenarioExhibit {
  runId: string
  session: string
  phase: 'waiting' | 'opening' | 'open' | 'closing'
}

export function useScenarioExhibit(
  application: ApplicationState,
  fullscreen: ReturnType<typeof useExhibitFullscreen>,
  available: boolean,
  blocked: () => boolean,
  onError: (error: unknown) => void
) {
  const [tracked, setTracked] = useState<ScenarioExhibit | null>(null)
  const scenarioState = application.messages.get(scenarioStateKey)
  const { active, changing, change } = fullscreen
  const { connection, session } = application
  const track = useCallback((runId: string, session: string) => {
    setTracked((current) => current ?? { runId, session, phase: 'waiting' })
  }, [])
  const cancelWaiting = useCallback(() => {
    setTracked((current) => current?.phase === 'waiting' ? null : current)
  }, [])

  useEffect(() => {
    if (!tracked || changing || tracked.phase === 'opening' || tracked.phase === 'closing') return
    const connected = connection === 'ready' && session === tracked.session
    const run = readScenarioRuns(scenarioState?.payload)?.find(({ run_id }) => run_id === tracked.runId)
    const ended = !!run && finished.has(run.state)
    if (tracked.phase === 'waiting') {
      if (!available || !connected || active || ended || blocked()) {
        setTracked(null)
      } else if (run?.state === 'running') {
        setTracked({ ...tracked, phase: 'opening' })
        void change(true).then(
          () => setTracked({ ...tracked, phase: 'open' }),
          (error) => { setTracked(null); onError(error) }
        )
      }
      return
    }
    if (!active) {
      // Esc, the exit button and the window manager can all end presentation.
      setTracked(null)
    } else if (!connected || ended || !run || !available) {
      setTracked({ ...tracked, phase: 'closing' })
      void change(false).catch(onError).finally(() => setTracked(null))
    }
  }, [tracked, active, changing, change, available, blocked, onError, connection, session, scenarioState])

  return { runId: active && tracked && tracked.phase !== 'waiting' ? tracked.runId : undefined, track, cancelWaiting }
}
