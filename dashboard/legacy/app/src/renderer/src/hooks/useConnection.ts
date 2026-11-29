// 장비 연결 상태와 동작(포트 목록, 연결, 해제, 시연 재시작, 화면 멈춤)을 한곳에서 다룬다.

import { useEffect, useState } from 'react'
import { MOCK_DEVICE_LABEL } from '@shared/protocol'
import { FINGERS } from '@shared/sensorLayout'
import { DEFAULT_BAUD_RATE, type PortInfo, type SensorId } from '@shared/types'
import { live } from '../state/buffers'
import { useStore } from '../state/store'

export type ConnectMode = 'mock' | 'serial'
export const NO_PORT = '__none'

export function useConnection() {
  const links = useStore((s) => s.links)
  const paused = useStore((s) => s.paused)
  const [mode, setMode] = useState<ConnectMode>('mock')
  const [ports, setPorts] = useState<PortInfo[]>([])
  const [selected, setSelected] = useState<Record<SensorId, string>>(
    () => Object.fromEntries(FINGERS.map((f) => [f.sensor, NO_PORT])) as Record<SensorId, string>
  )
  const [busy, setBusy] = useState(false)

  const linkList = Object.values(links)
  const connected = linkList.some((l) => l.connected)
  const label = linkList.find((l) => l.label)?.label ?? ''
  const isMock = label === MOCK_DEVICE_LABEL
  const nothingSelected = Object.values(selected).every((p) => p === NO_PORT)

  const refreshPorts = async (): Promise<void> => setPorts(await globalThis.tac.listPorts())
  useEffect(() => {
    if (mode === 'serial') void refreshPorts()
  }, [mode])

  const connect = async (): Promise<void> => {
    setBusy(true)
    const ports = Object.fromEntries(Object.entries(selected).filter(([, p]) => p !== NO_PORT))
    const r =
      mode === 'mock'
        ? await globalThis.tac.connect({ mode: 'mock' })
        : await globalThis.tac.connect({ mode: 'serial', ports, baudRate: DEFAULT_BAUD_RATE })
    if (r.error) useStore.getState().addEvent('fault', '연결 실패', r.error)
    setBusy(false)
  }

  const disconnect = async (): Promise<void> => {
    await globalThis.tac.disconnect()
    live.hasData = false
  }

  const restartDemo = (): void => {
    useStore.setState({ demoPaused: false })
    void globalThis.tac.send('$DEMO\n')
  }

  const togglePause = (): void => useStore.setState({ paused: !paused })

  const selectPort = (s: SensorId, path: string): void => setSelected((cur) => ({ ...cur, [s]: path }))

  return {
    mode,
    setMode,
    ports,
    refreshPorts,
    selected,
    selectPort,
    nothingSelected,
    busy,
    connected,
    label,
    isMock,
    paused,
    connect,
    disconnect,
    restartDemo,
    togglePause
  }
}
