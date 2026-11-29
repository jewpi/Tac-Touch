// 센서 설정: edit a sensor group (channels of its own board, array shape, mechanism assignment) or delete it.
// Like 센서 추가, this changes only the GUI's observation setup, not the MCU collection list (계약 5.2).

import { useState, type Dispatch, type ReactElement } from 'react'
import { NumberInput } from '../../shared/ui/NumberInput'
import { isPlaceLink, kindOf, NAME_MAX, nameProblem, usedChannels, type Action, type AppState, type SensorGroup } from '../../state/app'
import { ConfirmDialog, Dialog, Hint } from '../../shared/ui/Dialog'
import { ErrorText } from '../../shared/ui/status'
import { MechanismSelect } from '../mechanisms/MechanismDialogs'
import { useSweep } from './SensorWizard'

function SensorForm(props: {
  state: AppState
  group: SensorGroup
  picker: ReactElement
  dispatch: Dispatch<Action>
  onAttach: (groupId: string, mechanismId: string) => void
  onClose: () => void
}): ReactElement {
  const { state, group } = props
  const [channels, setChannels] = useState(group.channels)
  // 기구 배정: the mechanism only; a newly chosen one continues in 센서 부착 (its link, face and position).
  const [target, setTarget] = useState(group.mechanismId ?? '')
  const moving = Boolean(target) && target !== group.mechanismId
  // A MY 기구 place: the plate is part of the saved mechanism, with its array size (URDF로 저장 keeps it), so while
  // this sensor stays on that place its shape is fixed, and removing it only disconnects the place (연결 끊기).
  const place = isPlaceLink(group)
  const keepsPlace = place && target === group.mechanismId
  const [rowsDraft, setRows] = useState(group.rows)
  const [colsDraft, setCols] = useState(group.cols)
  const rows = keepsPlace ? group.rows : rowsDraft
  const cols = keepsPlace ? group.cols : colsDraft
  const [name, setName] = useState(group.name)
  // 센서 삭제 / 자리 연결 끊기 waits for its confirmation.
  const [removing, setRemoving] = useState(false)
  const nameError = nameProblem(
    name,
    state.groups.filter((g) => g.id !== group.id).map((g) => g.name)
  )

  const board = state.collectors.find((c) => c.key === group.board)
  // Channels other sensors of this board already use cannot be taken.
  const own = new Set(group.channels)
  const taken = new Set([...usedChannels(state, group.board)].filter((id) => !own.has(id)))
  const choices = [...new Set([...(board?.channels ?? []), ...group.channels])].sort((a, b) => a - b)
  const setChannel = (id: number, on: boolean): void => {
    if (taken.has(id)) return
    setChannels((list) => (on === list.includes(id) ? list : on ? [...list, id].sort((a, b) => a - b) : list.filter((c) => c !== id)))
  }
  const sweep = useSweep((id) => channels.includes(id), setChannel)
  const kinds = [...new Set(group.channels.map((id) => kindOf(group.kinds[id]).label))].join('·')

  const fits = rows * cols >= channels.length
  const valid = channels.length > 0 && fits && !nameError

  const save = (): void => {
    // The link, 센서 부착 placement and MY 기구 place hold only while the sensor stays on the same mechanism.
    const keep = target === (group.mechanismId ?? '')
    const placement = keep ? { link: group.link, mount: group.mount } : { link: null, mount: null, slot: null }
    props.dispatch({ type: 'groups/update', id: group.id, patch: { name: name.trim(), channels, rows, cols, mechanismId: target || null, ...placement } })
    props.onClose()
    if (moving) props.onAttach(group.id, target)
  }

  return (
    <Dialog
      panelId="sensor_settings"
      closeReason={() => name !== group.name || rows !== group.rows || cols !== group.cols ||
        target !== (group.mechanismId ?? '') || channels.join(',') !== group.channels.join(',') ? 'unsaved_edits' : undefined}
      title="센서 설정"
      subtitle={`${kinds} · ${board?.name ?? group.board}${board ? ` · ${board.port}` : ''}`}
      onClose={props.onClose}
      footer={
        <>
          <button
            type="button"
            className="btn danger-outline push-left-btn"
            title={place ? `MY 기구의 센서판은 남고 이 보드 채널과의 연결(${group.name})만 없앱니다. 다시 이으려면 기구 화면에서 그 판을 누르세요` : undefined}
            onClick={() => setRemoving(true)}
          >
            {place ? '연결 끊기' : '센서 삭제'}
          </button>
          <button type="button" className="btn primary" disabled={!valid} onClick={save}>
            {moving ? '다음' : '저장'}
          </button>
        </>
      }
    >
      {props.picker}
      <div className="field">
        <label className="field-label" htmlFor="sensor-name">
          이름
        </label>
        <input id="sensor-name" className="text-input" value={name} maxLength={NAME_MAX} aria-invalid={Boolean(nameError)} onChange={(event) => setName(event.target.value)} />
        {nameError && <ErrorText inline>{nameError}</ErrorText>}
      </div>
      <div className="field">
        <span className="field-label">
          채널
          <Hint text="누르거나 누른 채 끌어서 여러 채널을 한 번에 고르거나 뺍니다. 흐린 채널은 다른 센서가 쓰고 있습니다." />
        </span>
        <div className="channel-chips" role="group" aria-label="채널">
          {choices.map((id) => {
            const user = taken.has(id) ? state.groups.find((g) => g.board === group.board && g.channels.includes(id))?.name : undefined
            return (
              <button
                key={id}
                type="button"
                className="chip-check mono"
                aria-pressed={channels.includes(id)}
                disabled={Boolean(user)}
                title={user ? `${user}가 사용 중` : undefined}
                {...sweep(id)}
                // A pointer press already toggled it; keyboard Enter/Space arrive as a click without a pointer.
                onClick={(event) => event.detail === 0 && setChannel(id, !channels.includes(id))}
              >
                ch{id}
              </button>
            )
          })}
        </div>
      </div>
      <div className="field">
        <span className="field-label">
          배치
          {keepsPlace && <Hint text={`MY 기구에 저장된 센서판 크기(${group.rows}×${group.cols})로 고정됩니다. 배열을 바꾸려면 연결을 끊고 센서를 새로 만드세요.`} />}
        </span>
        <div className="inline">
          <label className="inline">
            행 <NumberInput className="num-input" min={1} max={8} value={rows} disabled={keepsPlace} onValue={(value) => setRows(Math.max(1, value))} />
          </label>
          ×
          <label className="inline">
            열 <NumberInput className="num-input" min={1} max={8} value={cols} disabled={keepsPlace} onValue={(value) => setCols(Math.max(1, value))} />
          </label>
          <span className="muted">
            · {rows * cols}칸{fits && rows * cols > channels.length ? ` (빈칸 ${rows * cols - channels.length})` : ''}
          </span>
        </div>
        {!fits && (
          <ErrorText>
            칸 수({rows * cols})가 채널 수({channels.length})보다 적습니다.
          </ErrorText>
        )}
      </div>
      <div className="field">
        <label className="field-label" htmlFor="sensor-target">
          기구 배정
          <Hint text="다른 기구를 고르면 저장 뒤 센서 부착 창에서 링크·면·위치를 정합니다." />
        </label>
        <MechanismSelect id="sensor-target" mechanisms={state.mechanisms} value={target} onChange={setTarget} />
      </div>
      {removing && (
        <ConfirmDialog
          panelId="confirm_remove_sensor"
          title={place ? '자리 연결을 끊을까요?' : '센서를 삭제할까요?'}
          subtitle={`${group.name} · ${board?.name ?? group.board}`}
          message={place
            ? 'MY 기구의 센서판은 남고 이 보드 채널과의 연결만 사라집니다.'
            : `센서 구성(채널 ${group.channels.length}개·배치·기구 배정)이 사라집니다. 보드는 남습니다.`}
          confirm={place ? '연결 끊기' : '센서 삭제'}
          onConfirm={() => {
            props.dispatch({ type: 'groups/remove', id: group.id })
            props.onClose()
          }}
          onCancel={() => setRemoving(false)}
        />
      )}
    </Dialog>
  )
}

export function SensorSettingsDialog(props: {
  state: AppState
  dispatch: Dispatch<Action>
  initial?: string
  /** A newly chosen mechanism continues in 센서 부착 from 링크. */
  onAttach: (groupId: string, mechanismId: string) => void
  onClose: () => void
}): ReactElement {
  const { state } = props
  const [picked, setPicked] = useState(props.initial)
  const group = state.groups.find((g) => g.id === picked) ?? state.groups[0]
  if (!group)
    return (
      <Dialog panelId="sensor_settings" title="센서 설정" onClose={props.onClose}>
        <p className="notice">등록된 센서가 없습니다</p>
      </Dialog>
    )
  const picker = (
    <div className="field">
      <label className="field-label" htmlFor="settings-sensor">
        센서
      </label>
      <select id="settings-sensor" className="text-input" value={group.id} onChange={(event) => setPicked(event.target.value)}>
        {state.groups.map((g) => (
          <option key={g.id} value={g.id}>
            {g.name} · {state.collectors.find((c) => c.key === g.board)?.name ?? g.board} · {g.rows}×{g.cols}
          </option>
        ))}
      </select>
    </div>
  )
  // Keyed by sensor so switching sensors starts a fresh draft.
  return <SensorForm key={group.id} state={state} group={group} picker={picker} dispatch={props.dispatch} onAttach={props.onAttach} onClose={props.onClose} />
}
