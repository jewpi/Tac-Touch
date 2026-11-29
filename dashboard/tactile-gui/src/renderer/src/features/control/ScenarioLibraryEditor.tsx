import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { ApplicationCall } from '../../api/client'
import { object, readScenarioList, returnHomeJoints, type ScenarioSpec } from '../../contracts/scenarios'
import { correctionInput, matchesScenarioDeletion, readScenarioDraft, scenarioDeleteBody, scenarioFileBody, scenarioLabel, scenarioSaveBody,
  SCENARIO_FILE_LIMIT, SCENARIO_GRASP_FIELDS, type ScenarioCorrectionInput, type ScenarioDraft } from '../../contracts/scenarioLibrary'
import { ConfirmDialog } from '../../shared/ui/Dialog'
import { NumberInput } from '../../shared/ui/NumberInput'

interface Props {
  call: ApplicationCall; ready: boolean; canEdit: boolean; scenarios: readonly ScenarioSpec[]
  sensors: string[]; onSaved: (entry: ScenarioSpec) => void; onNote: (note: string) => void
  onDeleted: (scenarioId: string) => void; onRefresh: () => void
  onStateChange: (state: { busy: boolean; dirty: boolean }) => void
}

export function ScenarioLibraryEditor(props: Props): ReactElement {
  const [selectedId, setSelectedId] = useState('')
  const savedScenarios = props.scenarios.filter((scenario) => scenario.saved)
  const selected = savedScenarios.find((scenario) => scenario.scenario_id === selectedId)
  const [draft, setDraft] = useState<ScenarioDraft | null>(null)
  const [file, setFile] = useState<{ file_name: string; content: string }>()
  const [editing, setEditing] = useState<ScenarioSpec>()
  const [name, setName] = useState('')
  const [settings, setSettings] = useState<ScenarioCorrectionInput>(correctionInput({}))
  const [busy, setBusy] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [uncertain, setUncertain] = useState<'save' | 'delete' | null>(null)
  const [deleting, setDeleting] = useState<ScenarioSpec | null>(null)
  const [note, setNote] = useState('')
  const returningHome = draft?.template_id === 'return-home-v1'
  const canEditGrasp = editing && (draft?.template_id === 'hold-arm-v1' || draft?.template_id === 'pick-place-1cycle-v1')
  const request = useRef(0)
  const restore = (): void => {
    request.current += 1
    setBusy(false); setDirty(false); setUncertain(null); setDeleting(null); setFile(undefined); setNote('')
    if (selected?.saved && selected.correction && selected.args && selected.template_id && selected.file_name) {
      setEditing(selected); setName(selected.display_name ?? '')
      setDraft({ template_id: selected.template_id, file_name: selected.file_name, args: selected.args,
        correction: selected.correction, source_kind: 'saved' })
      setSettings(correctionInput(selected.correction))
    } else { setDraft(null); setEditing(undefined); setName('') }
  }
  useEffect(() => {
    // A background list refresh must not replace unsaved input or its expected revision.
    if (dirty) {
      setNote('목록의 시나리오가 변경되었습니다. 편집을 취소하면 최신 저장본을 불러옵니다.'); return
    }
    restore()
  }, [selectedId, selected?.scenario_id, selected?.revision])
  useEffect(() => { props.onStateChange({ busy, dirty }) }, [busy, dirty, props.onStateChange])
  useEffect(() => { if (!props.ready) { request.current += 1; setBusy(false) } }, [props.ready])
  useEffect(() => () => { request.current += 1 }, [])
  const fail = (message: string): void => { setNote(message); props.onNote(message) }
  const update = (patch: Partial<ScenarioCorrectionInput>): void => { setSettings((old) => ({ ...old, ...patch })); setDirty(true) }
  const updateGrasp = (key: string, value: number): void => {
    setDraft((old) => old && { ...old, args: { ...old.args, [key]: value } })
    setDirty(true)
  }
  const inspect = async (selectedFile: File): Promise<void> => {
    const sequence = ++request.current
    setBusy(true); setDraft(null); setEditing(undefined); setUncertain(null); setFile(undefined); setNote('파일 확인 중…'); setDirty(false)
    try {
      if (selectedFile.size > SCENARIO_FILE_LIMIT) throw new Error('128 KiB 이하의 Python 파일을 선택하세요')
      const source = scenarioFileBody(selectedFile.name, await selectedFile.text())
      if (sequence !== request.current) return
      props.call('scenario/library', { action: 'inspect', ...source }, (response) => {
        if (sequence !== request.current || response.status === 'accepted') return
        setBusy(false)
        const next = response.status === 'applied' ? readScenarioDraft(response.result) : null
        if (!next) { fail(response.detail ?? '관리형 시나리오 파일을 확인하지 못했습니다'); return }
        setDraft(next); setFile(source); setName(''); setSettings(correctionInput(next.correction)); setDirty(true)
        setNote(next.template_id === 'return-home-v1' ? '파일을 확인했습니다. 이름을 확인한 뒤 저장하세요.' : '파일을 확인했습니다. 이름과 보정 설정을 확인한 뒤 저장하세요.')
      })
    } catch (error) { if (sequence === request.current) { setBusy(false); fail(error instanceof Error ? error.message : '파일을 읽지 못했습니다') } }
  }
  const save = (): void => {
    if (!draft) return
    try {
      const body = scenarioSaveBody(draft, name, settings, file, editing)
      const sequence = ++request.current
      setBusy(true); setNote('저장 중…')
      props.call('scenario/library', body, (response) => {
        if (sequence !== request.current || response.status === 'accepted') return
        setBusy(false)
        const result = object(response.result) && object(response.result.entry) ? response.result.entry : response.result
        const entry = response.status === 'applied' ? readScenarioList({ scenarios: [result] })?.[0] : undefined
        if (!entry?.saved) {
          setUncertain(response.status === 'rejected' ? null : 'save')
          fail(response.detail ?? '저장 결과를 확인하지 못했습니다. 목록을 새로 조회하세요.'); return
        }
        setDirty(false); setUncertain(null); setSelectedId(entry.scenario_id); setNote(`${entry.display_name} 저장 완료`)
        props.onNote(`‘${entry.display_name}’ 설정을 저장했습니다.`)
        props.onSaved(entry)
      })
    } catch (error) { fail(error instanceof Error ? error.message : '저장할 설정을 확인하세요') }
  }
  const remove = (entry: ScenarioSpec): void => {
    setDeleting(null)
    if (!props.ready || !props.canEdit || busy || uncertain) return
    try {
      const body = scenarioDeleteBody(entry)
      const sequence = ++request.current
      setBusy(true); setNote('삭제 중…')
      props.call('scenario/library', body, (response) => {
        if (sequence !== request.current || response.status === 'accepted') return
        setBusy(false)
        if (response.status !== 'applied' || !matchesScenarioDeletion(response.result, entry)) {
          setUncertain(response.status === 'rejected' ? null : 'delete')
          fail(response.detail ?? '삭제 결과를 확인하지 못했습니다. 목록을 새로 조회하세요.')
          if (response.status !== 'rejected') props.onRefresh()
          return
        }
        setDirty(false); setUncertain(null); setSelectedId('')
        props.onNote(`‘${entry.display_name ?? entry.scenario_id}’ 항목을 삭제했습니다.`)
        props.onDeleted(entry.scenario_id)
      })
    } catch (error) { fail(error instanceof Error ? error.message : '삭제할 시나리오를 확인하세요') }
  }
  return <div className="scenario-library">
    <div className="product-form">
      <label>편집할 저장 시나리오<select value={editing?.scenario_id ?? ''} disabled={busy || dirty || uncertain !== null}
        onChange={(event) => { const id = event.target.value; if (id === selectedId) restore(); else setSelectedId(id) }}>
        <option value="">선택</option>
        {savedScenarios.map((entry) => <option key={entry.scenario_id} value={entry.scenario_id}>{scenarioLabel(entry)}</option>)}
      </select></label>
      <label>시나리오 파일 불러오기<input type="file" accept=".py,text/x-python" disabled={!props.ready || !props.canEdit || busy || dirty || uncertain !== null}
        onChange={(event) => { const chosen = event.target.files?.[0]; event.target.value = ''; if (chosen) void inspect(chosen) }} /></label>
    </div>
    <p className="muted">검토된 원본 hold.py·pick_place_1cycle.py 또는 관리형 Python 설정 파일을 불러올 수 있습니다. 원본은 관리형 순서로 변환하며 불러온 코드는 실행하지 않습니다. 센서 수집·슬립 감지·자동 보정과 그리퍼 명령 발행은 백엔드가 담당합니다.</p>
    {draft && <>
      <p className="scenario-file-name">파일: {draft.file_name} · {returningHome ? '초기 위치 복귀' : draft.template_id === 'hold-arm-v1' ? '들어올린 뒤 유지' : '집기·운반·놓기 1회'}{draft.source_kind === 'saved' ? '' : ' · 관리형 시나리오로 등록'}</p>
      <div className="product-form">
        <label className="scenario-name-field">표시 이름<input value={name} maxLength={100} placeholder="비우면 자체 시나리오1, 2…" disabled={busy || !props.canEdit}
          onChange={(event) => { setName(event.target.value); setDirty(true) }} /></label>
        {canEditGrasp && SCENARIO_GRASP_FIELDS.map(({ key, label }) => {
          const value = draft.args[key]
          const rule = editing.args_schema[key]
          if (typeof value !== 'number') return null
          return <label key={key}>{label}<NumberInput min={rule?.min} max={rule?.max} step={1} value={value}
            onValue={(next) => updateGrasp(key, next)} disabled={busy || !props.canEdit} /></label>
        })}
        {!returningHome && <><label>보정 센서<select value={settings.source} disabled={busy || !props.canEdit} onChange={(event) => update({ source: event.target.value })}>
          <option value="">기존 그리퍼 센서 배정 사용</option>
          {[...new Set([...props.sensors, ...(settings.source ? [settings.source] : [])])].map((sensor) => <option key={sensor}>{sensor}</option>)}
        </select></label>
        <label>보정 힘 제한 (%)<NumberInput min={0} max={100} value={settings.force} onValue={(force) => update({ force })} emptyValue={0} disabled={busy || !props.canEdit} /></label>
        <label>최대 추가 조임량<NumberInput min={draft.correction.policy === 'bounded_step' ? 0 : 1} max={1000} value={settings.maximum} onValue={(maximum) => update({ maximum })} emptyValue={0} disabled={busy || !props.canEdit} /></label>
        {draft.correction.policy !== 'bounded_step' && <>
        <label>최소 위치 (장치 단위)<NumberInput min={0} max={1000} value={settings.minimum} onValue={(minimum) => update({ minimum })} emptyValue={0} disabled={busy || !props.canEdit} /></label>
        <label>슬립 점수 임계값<NumberInput min={0} max={1} step={.01} value={settings.threshold} onValue={(threshold) => update({ threshold })} emptyValue={0} disabled={busy || !props.canEdit} /></label>
        <label>연속 확인 횟수<NumberInput min={1} max={100} value={settings.confirmations} onValue={(confirmations) => update({ confirmations })} emptyValue={0} disabled={busy || !props.canEdit} /></label>
        </>}</>}
      </div>
      {draft.template_id === 'hold-arm-v1' && <p className="muted">유지 시간 {String(draft.args.hold_seconds ?? 0)}초 · 0은 사용자 중지까지 유지합니다. 중지할 때 그리퍼를 자동으로 열지 않습니다.</p>}
      {returningHome ? <p className="muted">그리퍼 위치 1000(장치 단위)을 관측한 뒤 팔을 홈 관절값 {returnHomeJoints(draft.args)}°로 이동합니다. 다른 시나리오가 끝나고 장비 예약이 해제된 뒤 별도로 실행하세요.</p>
        : <p className="muted">파지 인자: {Object.entries(draft.args).filter(([key]) => key !== 'hold_seconds' && (!canEditGrasp || !SCENARIO_GRASP_FIELDS.some((field) => field.key === key))).map(([key, value]) => `${key}=${String(value)}`).join(' · ') || '원본 기본값'} · 보정 정책: {draft.correction.policy ?? 'hold_motion'}</p>}
      {draft.warnings?.map((warning) => <p key={warning} className="muted">{warning}</p>)}
      <div className="operation-actions"><button type="button" className="btn" disabled={!props.ready || !props.canEdit || busy || !dirty || uncertain !== null} onClick={save}>{editing ? returningHome ? '이름 저장' : '시나리오 설정 저장' : '새 시나리오로 저장'}</button>
        {editing && <button type="button" className="btn danger-outline" disabled={!props.ready || !props.canEdit || busy || uncertain !== null} onClick={() => setDeleting(editing)}>시나리오 삭제</button>}
        {(dirty || uncertain) && <button type="button" className="btn" disabled={busy} onClick={restore}>편집 취소</button>}</div>
      {dirty && <p className="muted">저장하거나 편집을 취소한 뒤 다른 시나리오·파일을 선택할 수 있습니다.</p>}
      {uncertain && <p role="alert">{uncertain === 'save' ? '저장' : '삭제'} 결과를 확인하지 못했습니다. 상태를 새로고침해 목록을 확인한 뒤 편집을 취소하세요.</p>}
    </>}
    {note && <p role="status">{note}</p>}
    {!props.canEdit && <p className="muted">시나리오 등록·설정 저장에는 편집 권한이 필요합니다.</p>}
    {deleting && <ConfirmDialog panelId="confirm_delete_scenario" title="등록된 시나리오를 삭제할까요?"
      subtitle={scenarioLabel(deleting)} message="라이브러리에서 이 항목을 삭제합니다. 원본 파일과 실행 기록은 보존됩니다. 진행 중인 실행은 실행 카드에서 확인할 수 있습니다."
      confirm="시나리오 삭제" onConfirm={() => remove(deleting)} onCancel={() => setDeleting(null)} />}
  </div>
}
