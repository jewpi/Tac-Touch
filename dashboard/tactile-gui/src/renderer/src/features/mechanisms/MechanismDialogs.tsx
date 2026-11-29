// 기구 추가 (wireframe 1-2 menu, 1-3/1-4 preset list·search, 1-5/1-6 MY). Adding a preset goes on to
// 장치 연결 › 기구 for its control port (건너뛰기 leaves it unconnected).

import { useEffect, useRef, useState, type ReactElement } from 'react'
import { codeName, NAME_MAX, nameProblem, PRESETS, type Mechanism, type Preset } from '../../state/app'
import { MechanismIcon, SavedMechanismIcon, SearchIcon } from '../../icons'
import { forgetAssets } from '../../viewer/assets'
import { ConfirmDialog, Dialog, Hint } from '../../shared/ui/Dialog'
import { ErrorText, errorText, Spinner } from '../../shared/ui/status'
import { menuKeys, useMenu } from '../../shared/ui/menu'
// Thumbnails rendered from each preset's 3D model in the mechanism view (see assets/presets/NOTICE.txt).
import orcaThumb from '../../assets/presets/orca-left.png'
import nova2Thumb from '../../assets/presets/nova2.png'
const PRESET_THUMBS: Partial<Record<Preset['visual'], string>> = { 'orca-left': orcaThumb, nova2: nova2Thumb }

/** 기구 배정 dropdown with a mini preview (the preset's model thumbnail) of the chosen mechanism. */
export function MechanismSelect(props: { id: string; mechanisms: Mechanism[]; value: string; onChange: (id: string) => void }): ReactElement {
  const chosen = props.mechanisms.find((m) => m.id === props.value)
  const preset = chosen && PRESETS.find((p) => p.model === chosen.model)
  return (
    <div className="mechanism-select">
      <select id={props.id} className="text-input" value={props.value} onChange={(event) => props.onChange(event.target.value)}>
        <option value="">배정 안 함</option>
        {props.mechanisms.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name} · {m.model}
          </option>
        ))}
      </select>
      {preset && (
        <span className="preset-thumb">
          {PRESET_THUMBS[preset.visual] ? <img src={PRESET_THUMBS[preset.visual]} alt={`${chosen.name} 미리보기`} draggable={false} /> : <MechanismIcon kind="gripper" />}
        </span>
      )}
    </div>
  )
}

export function MechanismMenu(props: { onPick: (source: 'preset' | 'my') => void; onClose: () => void }): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  useMenu(ref, props.onClose)
  return (
    <div ref={ref} className="menu-popover" role="menu" aria-label="기구 추가" onKeyDown={menuKeys}>
      <p className="menu-popover-title">다음에서 기구 추가:</p>
      <button type="button" role="menuitem" onClick={() => props.onPick('preset')}>
        <MechanismIcon kind="arm" /> 프리셋…
      </button>
      <button type="button" role="menuitem" onClick={() => props.onPick('my')}>
        <SavedMechanismIcon /> MY 기구…
      </button>
    </div>
  )
}

const matches = (preset: Preset, query: string): boolean => {
  const q = query.trim().toLowerCase()
  return !q || [preset.model, preset.maker, ...preset.tags].some((text) => text.toLowerCase().includes(q))
}

/** `taken`: names of existing mechanisms; the name field starts with the preset's next code name (gripper0, hand0, …). */
export function PresetDialog(props: { taken: string[]; onAdd: (preset: Preset, name: string) => void; onClose: () => void }): ReactElement {
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [edited, setEdited] = useState<string | null>(null)
  const list = PRESETS.filter((preset) => matches(preset, query))
  const chosen = list.find((preset) => preset.model === selected)
  const name = edited ?? (chosen ? codeName(chosen.prefix, props.taken) : '')
  const problem = chosen ? nameProblem(name, props.taken) : null
  const add = (preset: Preset, as: string): void => props.onAdd(preset, as)
  return (
    <Dialog
      panelId="mechanism_presets"
      closeReason={() => edited !== null ? 'unsaved_edits' : undefined}
      title="프리셋에서 기구 추가"
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="btn primary" disabled={!chosen || Boolean(problem)} onClick={() => chosen && add(chosen, name)}>
            추가
          </button>
        </>
      }
    >
      <label className="search">
        <SearchIcon />
        <input type="search" placeholder="모델명 · 제조사 · 태그 검색" value={query} onChange={(event) => setQuery(event.target.value)} aria-label="프리셋 검색" />
      </label>
      <div className="preset-list" role="listbox" aria-label="프리셋">
        {list.length === 0 && <p className="muted">「{query}」와 맞는 프리셋이 없습니다.</p>}
        {list.map((preset) => (
          <button
            key={preset.model}
            type="button"
            role="option"
            aria-selected={selected === preset.model}
            className="preset-card"
            onClick={() => {
              setSelected(preset.model)
              setEdited(null)
            }}
            onDoubleClick={() => add(preset, edited ?? codeName(preset.prefix, props.taken))}
          >
            <span className="preset-thumb">
              {PRESET_THUMBS[preset.visual] ? <img src={PRESET_THUMBS[preset.visual]} alt="" draggable={false} /> : <MechanismIcon kind="gripper" />}
            </span>
            <span className="preset-main">
              <strong>{preset.model}</strong>
              <span className="preset-tags">
                {preset.tags.map((tag) => (
                  <span key={tag} className="tag">
                    {tag}
                  </span>
                ))}
              </span>
            </span>
            <span className="preset-maker">{preset.maker}</span>
          </button>
        ))}
      </div>
      {chosen && (
        <div className="field">
          <label className="field-label" htmlFor="preset-name">
            이름
          </label>
          <div className="inline">
            <input id="preset-name" className="text-input" value={name} maxLength={NAME_MAX} onChange={(event) => setEdited(event.target.value)} />
            {problem ? <ErrorText inline>{problem}</ErrorText> : <span className="muted">{`기본 이름 ${chosen.prefix}0, ${chosen.prefix}1, …`}</span>}
          </div>
        </div>
      )}
    </Dialog>
  )
}

/**
 * MY 기구: URDFs saved by URDF로 저장 (a mechanism mounted on another one, joined), read from the app's MY 기구 folder,
 * one row each (name, joined models, saved time, 내보내기 · 삭제 · 추가). Adding one makes a mechanism with that model;
 * 내보내기 copies its folder (URDF, meshes) elsewhere; 삭제 asks first. `inUse`: names an added mechanism uses now;
 * those are not deleted.
 */
export function MyMechanismDialog(props: { onAdd: (name: string) => void; onClose: () => void; inUse: string[] }): ReactElement {
  const [list, setList] = useState<{ name: string; createdAt: string; parts: string[] }[] | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  // Why the last 삭제 did not go through (the same name being saved now, or a file error); nothing was removed.
  const [failed, setFailed] = useState<string | null>(null)
  const refresh = (): void => {
    if (!window.desktop) return setList([])
    window.desktop
      .listMyMechanisms()
      .then(setList)
      .catch(() => setList([]))
  }
  useEffect(refresh, [])
  const remove = async (name: string): Promise<void> => {
    try {
      await window.desktop?.deleteMyMechanism(name)
    } catch (error) {
      return setFailed(
        String(error).includes('MY_BUSY')
          ? `MY 기구 「${name}」를 저장하는 중이라 삭제하지 않았습니다. 저장이 끝난 뒤 다시 삭제하세요`
          : `삭제하지 못했습니다: ${errorText(error)}`
      )
    }
    setFailed(null)
    forgetAssets(`my:${name}`)
    refresh()
  }
  return (
    <Dialog panelId="my_mechanisms" title="MY 기구" subtitle="「URDF로 저장」한 기구(붙인 기구·센서 포함)" onClose={props.onClose}>
      {failed && <ErrorText>{failed}</ErrorText>}
      {list === null ? (
        <Spinner label="불러오는 중" />
      ) : list.length === 0 ? (
        <p className="notice">
          저장된 MY 기구가 없습니다.{' '}
          <Hint text="팔 기구 보기에서 링크를 클릭해 그리퍼를 붙이고 조작창의 「URDF로 저장」을 누르세요." />
        </p>
      ) : (
        <ul className="my-list">
          {list.map((m) => (
            <li key={m.name} className="my-row">
              <strong title={m.name}>{m.name}</strong>
              <span className="muted mono" title={m.parts.join(' + ')}>
                {m.parts.join(' + ')}
              </span>
              <span className="muted" title={new Date(m.createdAt).toLocaleString()}>
                {new Date(m.createdAt).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
              </span>
              <button type="button" className="btn small" onClick={() => void window.desktop?.exportMyMechanism(m.name)}>
                내보내기
              </button>
              <button
                type="button"
                className="btn small danger-outline"
                disabled={props.inUse.includes(m.name)}
                title={props.inUse.includes(m.name) ? '지금 추가된 기구가 쓰고 있어 삭제할 수 없습니다. 그 기구를 먼저 지우세요' : '앱 데이터 폴더에서 삭제(되돌릴 수 없음)'}
                onClick={() => setDeleting(m.name)}
              >
                삭제
              </button>
              <button
                type="button"
                className="btn small"
                onClick={() => {
                  props.onAdd(m.name)
                  props.onClose()
                }}
              >
                추가
              </button>
            </li>
          ))}
        </ul>
      )}
      {deleting && (
        <ConfirmDialog
          panelId="confirm_delete_my_mechanism"
          title="MY 기구를 삭제할까요?"
          subtitle={deleting}
          message={'앱 데이터 폴더에서 지워지며 되돌릴 수 없습니다.\n필요하면 먼저 내보내기 하세요.'}
          confirm="삭제"
          onConfirm={() => {
            void remove(deleting)
            setDeleting(null)
          }}
          onCancel={() => setDeleting(null)}
        />
      )}
    </Dialog>
  )
}
