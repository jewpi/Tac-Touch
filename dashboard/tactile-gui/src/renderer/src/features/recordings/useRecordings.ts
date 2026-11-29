import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { GuiMcpPlaybackCommand } from '../../../../shared/mcpGui.mjs'
import { GuiMcpError } from '../../../../shared/mcpGuiError.mjs'
import { errorText } from '../../shared/ui/status'
import type { ApplicationCall, ApplicationClient, ApplicationState } from '../../api/client'
import { initialState, type AppState } from '../../state/app'
import { durationUs, firstReplaySampleUs, folderName, hasReplayData, replayState, toFiles, type Recording } from '../../state/recording'
import type { LogControls } from '../monitoring/Dashboard'
import { recordedGripperHistoryAt } from '../monitoring/recordedGripperHistory'
import { changePlayback, NO_REPLAY_DATA, readRecordingPages, recordedChannelContext, recordedMechanismContext, recordingAtEvent, recordingContext, recordingFromEvents, replayFromFiles, type PlaybackPosition, type RecordingList, type RecordState } from './model'

const IDLE: RecordState = { state: 'idle', recording_id: null, events: 0, dropped: 0, detail: null }

export function useRecordings(state: AppState, application: ApplicationState, call: ApplicationCall, client: ApplicationClient | null) {
  const [recording, setRecording] = useState<Recording | null>(null)
  const [windowStartUs, setWindowStartUs] = useState<number | undefined>()
  const [context, setContext] = useState<AppState | null>(null)
  const [elapsedUs, setElapsedUs] = useState(0)
  const [replay, setReplay] = useState<PlaybackPosition | null>(null)
  const [openedId, setOpenedId] = useState<string | null>(null)
  const [note, setNote] = useState<string>()
  const [browsing, setBrowsing] = useState(false)
  const [list, setList] = useState<RecordingList>({ state: 'loading' })
  const [browserNotice, setBrowserNotice] = useState<string>()
  const [choosingFile, setChoosingFile] = useState(false)
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  const mcpCsvBusy = useRef(false)
  const messages = [...application.messages.values()]
  const payload = messages.find((m) => m.topic === 'record/state')?.payload ?? messages.find((m) => m.topic === 'app/state')?.payload.recording
  const status = payload && typeof payload === 'object' && 'state' in payload ? payload as unknown as RecordState : IDLE
  const ready = application.connection === 'ready'
  const active = status.active ?? status.state === 'recording'
  const automatic = status.origin === 'scenario'
  const automaticActive = active && automatic
  useEffect(() => {
    if (automatic && status.recording_id && !active && status.state === 'idle') {
      setNote('시나리오 자동 기록을 저장했습니다.')
    }
  }, [automatic, active, status.recording_id, status.state])
  useEffect(() => {
    if (!active) { setElapsedUs(0); return }
    const started = performance.now()
    const base = Math.max(0, status.duration_us ?? 0)
    setElapsedUs(base)
    const timer = setInterval(() => setElapsedUs(base + (performance.now() - started) * 1000), 100)
    return () => clearInterval(timer)
  }, [active, status.recording_id, status.duration_us])
  useEffect(() => { if (ready) call('record/request', { action: 'status' }) }, [ready, application.session, call])
  useEffect(() => { generation.current += 1; setBusy(false) }, [application.session, application.connection])
  useEffect(() => {
    if (!replay?.playing || !recording) return
    const end = durationUs(recording)
    let last = performance.now()
    let frame = requestAnimationFrame(function tick(now) {
      const delta = (now - last) * 1000; last = now
      setReplay((r) => r && ({ atUs: Math.min(end, r.atUs + delta), playing: r.atUs + delta < end }))
      frame = requestAnimationFrame(tick)
    })
    return () => cancelAnimationFrame(frame)
  }, [replay?.playing, recording])
  const request = useCallback((body: Record<string, unknown>): Promise<unknown> => new Promise((resolve, reject) => call('record/request', body, (res) => {
    if (res.status === 'accepted') return
    if (res.status === 'applied') resolve(res.result)
    else reject(new Error(res.detail ?? '기록 요청 결과를 확인할 수 없습니다'))
  })), [call])
  useEffect(() => {
    if (!browsing) return
    if (!ready) {
      setList({ state: 'error', detail: '코어에 연결되면 저장된 기록을 볼 수 있습니다.' })
      return
    }
    let current = true
    setList({ state: 'loading' })
    void request({ action: 'list' }).then((result) => {
      if (!Array.isArray(result)) throw new Error('기록 목록 형식이 올바르지 않습니다.')
      if (current) setList({ state: 'ready', items: result.filter((item): item is Record<string, unknown> =>
        item !== null && typeof item === 'object' && !Array.isArray(item)) })
    }).catch((error: unknown) => {
      if (current) setList({ state: 'error', detail: `기록 목록을 불러오지 못했습니다. ${errorText(error)}` })
    })
    return () => { current = false }
  }, [browsing, ready, application.session, request, status.recording_id, active, status.state])
  const browse = (): void => {
    if (browsing) return
    setList({ state: 'loading' })
    setBrowserNotice(undefined)
    setBrowsing(true)
  }
  const loadRecording = async (id: string, options?: { eventIndex?: number; ensureCurrent?: () => void }) => {
    const eventIndex = options?.eventIndex
    const windowed = eventIndex !== undefined
    options?.ensureCurrent?.()
    const token = ++generation.current
    setBusy(true); setNote('기록을 불러오는 중…')
    const check = (): void => {
      if (token !== generation.current) throw new Error('기록을 불러오는 중 연결 또는 요청이 바뀌었습니다.')
      options?.ensureCurrent?.()
    }
    try {
      const { metadata, events, skipped, targetEvent } = await readRecordingPages(async (offset, limit) => {
        const page = await request({ action: 'get', recording_id: id, offset, limit, ...(windowed && { include_total: false }) })
        check()
        return page
      }, eventIndex)
      const replayTarget = windowed ? recordingAtEvent(metadata, events, targetEvent, client?.mock ?? false) : null
      const projection = replayTarget?.recording ?? recordingFromEvents(metadata, events, client?.mock ?? false)
      const atUs = replayTarget?.atUs ?? 0
      const boardKey = replayTarget?.boardKey ?? projection.frames[0]?.board ?? null
      const configuration = recordedMechanismContext(recordingContext(metadata), projection)
      const replayContext = boardKey ? recordedChannelContext(configuration, projection, boardKey) : configuration
      check()
      if (!hasReplayData(projection)) throw new Error(NO_REPLAY_DATA)
      const activate = (): void => {
        setWindowStartUs(windowed ? Math.min(atUs, firstReplaySampleUs(projection) ?? atUs) : undefined)
        setContext(replayContext)
        setRecording(projection)
        setOpenedId(`${id}:${token}`)
        setReplay({ atUs, playing: false }); setBrowsing(false)
        setNote(`${id} · ${windowed ? '검색 이벤트 주변 구간' : '실물 명령 없는 화면 재생'}${skipped.length ? ` · 손상되거나 큰 이벤트 ${skipped.length}개 제외 (원본 파일 보존)` : ''}`)
      }
      // A tool response is sent after the existing playback state has rendered.
      if (options) flushSync(activate)
      else activate()
      return { atUs, boardKey, recording: projection, skippedCount: skipped.length }
    } catch (error) {
      if (token === generation.current) setNote(errorText(error))
      throw error
    }
    finally { if (token === generation.current) setBusy(false) }
  }
  const load = async (id: string): Promise<void> => {
    if (busy || active || choosingFile || mcpCsvBusy.current) return
    setBrowserNotice(undefined)
    await loadRecording(id).catch((error: unknown) => setBrowserNotice(`기록을 열지 못했습니다. ${errorText(error)}`))
  }
  const openAt = async (recordingId: string, eventIndex: number, ensureCurrent?: () => void) => {
    if (!ready) throw new Error('앱 연결이 준비되지 않았습니다.')
    requireIdleReplay()
    if (!Number.isSafeInteger(eventIndex) || eventIndex < 0) throw new Error('기록 이벤트 번호는 0 이상의 정수여야 합니다.')
    const { atUs, boardKey, recording: opened } = await loadRecording(recordingId, { eventIndex, ensureCurrent })
    return { status: 'recording_open' as const, recordingId, eventIndex, atUs, boardKey,
      feedbackSources: [...(opened.feedback?.keys() ?? [])], correctionDeviceKeys: [...(opened.gripper?.keys() ?? [])] }
  }
  const requireIdleReplay = (): void => {
    if (busy || active || choosingFile || mcpCsvBusy.current) throw new GuiMcpError('GUI_BUSY', '진행 중인 기록 또는 기록 작업을 먼저 마치세요.')
  }
  const openFull = async (recordingId: string, ensureCurrent: () => void) => {
    if (!ready) throw new GuiMcpError('GUI_NOT_READY', '앱 연결이 준비되지 않았습니다.')
    requireIdleReplay()
    const { recording: loaded, boardKey, skippedCount } = await loadRecording(recordingId, { ensureCurrent })
    return { status: 'recording_open' as const, recordingId, atUs: 0, durationUs: durationUs(loaded), boardKey, skippedCount,
      feedbackSources: [...(loaded.feedback?.keys() ?? [])], correctionDeviceKeys: [...(loaded.gripper?.keys() ?? [])] }
  }
  const controlPlayback = (command: GuiMcpPlaybackCommand) => {
    requireIdleReplay()
    if (!recording || !hasReplayData(recording)) throw new GuiMcpError('TARGET_REQUIRED', '재생할 기록을 먼저 여세요.')
    const next = changePlayback(recording, replay, windowStartUs, command)
    flushSync(() => setReplay(next))
    return { status: next.playing ? 'recording_playing' : 'recording_paused', recordingId: recording.id,
      playing: next.playing, atUs: Math.floor(next.atUs), startUs: windowStartUs ?? 0, durationUs: durationUs(recording) }
  }
  const toggleRecord = (): void => {
    if (!ready || busy || choosingFile || automaticActive) return
    setBusy(true)
    const id = status.recording_id
    void request({ action: active ? 'stop' : 'start' }).then(async () => {
      setReplay(null); setNote(active ? '기록을 저장했습니다.' : '기록 중입니다. 화면 연결이 끊겨도 기록은 이어집니다.')
      if (id && active) await loadRecording(id)
    }).catch((error: unknown) => setNote(errorText(error))).finally(() => setBusy(false))
  }
  // 기록 열기: a picked file or folder (기록 창), or a CSV folder (MCP) — a backend recording, an exported
  // .json or a saved CSV folder — is replayed on screen at once (replayFromFiles). Like loadRecording it takes the generation, so
  // it cancels a load in progress and always releases busy. MCP also gets the recorded channels of the board it shows.
  const pickRecording = async (pick: 'file' | 'folder' | 'csv', mcp?: { expiresAt: number; ensureCurrent: () => void }) => {
    const desktop = window.desktop
    if (!desktop) throw new GuiMcpError('GUI_NOT_READY', '데스크톱 앱에서 기록 파일을 열 수 있습니다.')
    // CSV folders are saved in 문서 (main's default); backend recordings live in the core's recording folder.
    const folder = pick === 'csv' ? undefined : messages.find((m) => m.topic === 'app/state')?.payload.recording_dir
    // The generation is taken only once a file is picked, so cancelling the picker leaves a load in progress running.
    const start = generation.current
    const files = await desktop.loadRecording(typeof folder === 'string' ? folder : undefined, pick, mcp?.expiresAt)
    mcp?.ensureCurrent()
    if (!files) return null
    if (start !== generation.current) throw new GuiMcpError('GUI_NOT_READY', '기록을 여는 중 앱 연결 또는 요청이 바뀌었습니다.')
    const token = ++generation.current
    setBusy(true)
    try {
      const opened = replayFromFiles(files, state, client?.mock ?? false)
      const boardKey = opened.recording.frames[0]?.board ?? null
      const replayContext = boardKey ? recordedChannelContext(opened.context, opened.recording, boardKey) : opened.context
      const activate = (): void => {
        setWindowStartUs(undefined); setContext(replayContext); setRecording(opened.recording); setReplay({ atUs: 0, playing: false }); setBrowsing(false)
        setOpenedId(`${opened.recording.id}:${token}`)
        setNote(opened.csv ? 'CSV 기록입니다. 현재 작업 구성 위에 센서 값만 재생합니다.'
          : `${opened.recording.id} · 파일에서 불러온 화면 재생${opened.skippedCount ? ` · 읽을 수 없는 이벤트 ${opened.skippedCount}개 제외` : ''}`)
      }
      if (mcp) flushSync(activate)
      else activate()
      return { ...opened, boardKey }
    } finally {
      if (token === generation.current) setBusy(false)
    }
  }
  const openFile = async (pick: 'file' | 'folder'): Promise<void> => {
    if (busy || active || choosingFile || mcpCsvBusy.current) return
    setChoosingFile(true)
    setBrowserNotice(undefined)
    try {
      await pickRecording(pick)
    } catch (error) {
      const message = `기록을 열지 못했습니다. ${errorText(error)}`
      if (browsing) setBrowserNotice(message)
      else setNote(message)
    } finally {
      setChoosingFile(false)
    }
  }
  // MCP import_recording_csv: source picks like the screen does ('csv' by default, the former behaviour).
  const importMcpCsv = async (source: 'csv' | 'file' | 'folder', expiresAt: number, ensureCurrent: () => void) => {
    requireIdleReplay()
    mcpCsvBusy.current = true
    try {
      let opened: Awaited<ReturnType<typeof pickRecording>>
      try {
        opened = await pickRecording(source, { expiresAt, ensureCurrent })
      } catch (error) {
        if (error instanceof Error && error.message === NO_REPLAY_DATA) throw new GuiMcpError('INVALID_ARGUMENTS', NO_REPLAY_DATA)
        throw error
      }
      if (!opened) return { status: 'cancelled' as const }
      const { recording: loaded, boardKey, skippedCount } = opened
      return { status: 'recording_imported' as const, source, recordingId: loaded.id, boardKey, atUs: 0, durationUs: durationUs(loaded), skippedCount,
        feedbackSources: [...(loaded.feedback?.keys() ?? [])], correctionDeviceKeys: [...(loaded.gripper?.keys() ?? [])] }
    } finally {
      mcpCsvBusy.current = false
    }
  }
  // Sensor values only, as a folder that reads back through the CSV import (fromFiles). The full original stays in the backend folder.
  // A search window (openAt) holds only part of the recording, so canSave keeps it from being saved as if complete.
  const writeCsv = async (target: Recording, expiresAt?: number) => {
    if (!target.frames.length) throw new GuiMcpError('TARGET_REQUIRED', 'CSV로 저장할 센서 프레임이 없습니다.')
    const desktop = window.desktop
    if (!desktop) throw new GuiMcpError('GUI_NOT_READY', '데스크톱 앱에서 CSV 기록을 저장할 수 있습니다.')
    const files = toFiles(target)
    const path = await desktop.saveRecording(folderName(target), files, expiresAt)
    if (path) setNote(`센서 값을 CSV로 저장했습니다: ${path} (연결 상태·명령은 원본 기록에만 남습니다)`)
    return { path, files: Object.keys(files) }
  }
  const exportCsv = async (target: Recording): Promise<void> => {
    try { await writeCsv(target) } catch (error) { setNote(`CSV로 저장하지 못했습니다: ${errorText(error)}`) }
  }
  const exportMcpCsv = async (expiresAt: number) => {
    requireIdleReplay()
    if (!recording?.frames.length || windowStartUs !== undefined) throw new GuiMcpError('TARGET_REQUIRED', '센서 프레임이 있는 전체 기록을 먼저 여세요.')
    mcpCsvBusy.current = true
    try {
      const { path, files } = await writeCsv(recording, expiresAt)
      return path ? { status: 'recording_exported' as const, recordingId: recording.id, path, files } : { status: 'cancelled' as const }
    } finally {
      mcpCsvBusy.current = false
    }
  }
  // 저장 while recording ends the recording, opens it in full and exports it in one step (there is no pause).
  const stopAndSave = (): void => {
    const id = status.recording_id
    if (busy || !ready || !id || automaticActive || choosingFile) return
    setBusy(true)
    void request({ action: 'stop' }).then(async () => {
      setReplay(null)
      const loaded = await loadRecording(id)
      await exportCsv(loaded.recording)
    }).catch((error: unknown) => setNote(errorText(error))).finally(() => setBusy(false))
  }
  const saveCsv = (): void => {
    if (active) return stopAndSave()
    if (!recording?.frames.length || windowStartUs !== undefined) return
    void exportCsv(recording)
  }
  const log: LogControls = {
    replaying: !!replay, recording: active, automaticRecording: automaticActive,
    canRecord: ready && !busy && !automaticActive && !choosingFile,
    hasRecording: hasReplayData(recording), playing: !!replay?.playing, timeUs: replay?.atUs ?? elapsedUs,
    startUs: windowStartUs,
    canSave: windowStartUs === undefined && !!recording?.frames.length,
    canStopAndSave: ready && !busy && !automaticActive && !choosingFile && !!status.recording_id,
    durationUs: recording ? durationUs(recording) : 0,
    note: status.state === 'error' ? status.detail || '기록 오류'
      : automaticActive ? '시나리오가 끝나면 자동으로 저장합니다.' : note,
    onLive: () => {
      generation.current += 1
      setBusy(false)
      setReplay(null)
      setNote(undefined)
    }, onRecord: toggleRecord,
    onPlay: () => { if (recording) setReplay(replay?.playing ? { ...replay, playing: false } : { atUs: replay && replay.atUs < durationUs(recording) ? replay.atUs : windowStartUs ?? 0, playing: true }) },
    // Sensor values as one sensor_<key>.csv per board plus session.json, in a folder the user picks (saveCsv). 기록 열기
    // reads it back. Other events (gripper, control) stay only in the backend's original recording.
    onSeek: (atUs) => setReplay({ atUs, playing: replay?.playing ?? false }), onLoad: browse, onSave: saveCsv
  }
  const atUs = replay?.atUs
  const projection = useMemo(() => recording && atUs !== undefined ? replayState(context ?? initialState, recording, atUs) : null,
    [recording, context, atUs])
  const replayGripperHistory = useMemo(() => atUs === undefined ? undefined : recordedGripperHistoryAt(recording?.gripper, atUs),
    [recording, atUs])
  const replaying = !!replay
  const replaySources = useMemo(() => ({
    motionSources: replaying ? [...(recording?.feedback?.keys() ?? [])] : [],
    correctionDeviceKeys: replaying ? [...(recording?.gripper?.keys() ?? [])] : [],
  }), [recording, replaying])
  return { log, shown: projection ?? state, replaying, replayId: replaying ? openedId : null, ...replaySources, replayGripperHistory,
    browsing, closeBrowser: () => { if (!busy && !choosingFile) setBrowsing(false) },
    list, browserNotice, browserBusy: busy || choosingFile, activeRecordingId: active ? status.recording_id : null,
    load, openAt, openFile, openFull, controlPlayback,
    importMcpCsv, exportMcpCsv, status }
}
