import { useMemo, useState, type ReactElement } from 'react'
import { guiMcpErrorInfo } from '../../../../shared/mcpGuiError.mjs'
import { Dialog } from '../../shared/ui/Dialog'
import { ErrorText } from '../../shared/ui/status'
import { NumberInput } from '../../shared/ui/NumberInput'
import type { Mechanism, MountOn } from '../../state/app'
import { MY_MECHANISM_NAME } from '../../viewer/assets'
import { MechanismView } from './MechanismView'
import { updatedSavedAssets, type SavedMechanismDraft, type Triple } from './savedMechanismEdit'

export function SavedMechanismEditDialog(props: {
  draft: SavedMechanismDraft
  error: string | null
  onClose: () => void
  closeReason: () => 'unsaved_edits' | 'operation_pending'
  setMount: (mount: MountOn) => void
  setName: (name: string) => void
  onSave: () => Promise<unknown>
  ready: () => void
  failed: () => void
}): ReactElement {
  const { draft } = props
  const { source, selected, mount } = draft
  const assets = useMemo(() => updatedSavedAssets(source, selected, mount), [source, selected, mount])
  const mechanism: Mechanism = {
    id: mount.id, model: source.modelId, name: source.name, links: [], control: { state: 'none', port: null }
  }
  const [saving, setSaving] = useState(false)
  const [ready, setReady] = useState(false)
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null)
  const editAxis = (part: 'xyz' | 'rpy', index: number, value: number): void => {
    const next: Triple = [...(mount[part] ?? selected[part])]
    next[index] = value
    props.setMount({ ...mount, [part]: next })
    setMessage(null)
  }
  const save = async (): Promise<void> => {
    if (saving) return
    setSaving(true)
    setMessage(null)
    try {
      await props.onSave()
      setMessage({ text: `MY 기구 「${draft.name}」로 사본을 저장했습니다.` })
    } catch (error) {
      setMessage({ text: guiMcpErrorInfo(error).message, error: true })
    } finally {
      setSaving(false)
    }
  }
  return (
    <Dialog
      panelId="my_mechanism_draft"
      closeReason={props.closeReason}
      title="저장된 MY 기구 편집"
      subtitle={`${source.name} · ${selected.joint} · ${selected.parent} → ${selected.child}`}
      className="mcp-mechanism-draft"
      onClose={props.onClose}
      footer={
        <>
          <input className="text-input mono" aria-label="MY 기구 사본 이름" value={draft.name} disabled={saving}
            onChange={(event) => { props.setName(event.target.value); setMessage(null) }} />
          <button type="button" className="btn primary" disabled={!ready || !!props.error || saving || !MY_MECHANISM_NAME.test(draft.name)} aria-busy={saving}
            onClick={() => void save()}>{saving ? '저장 중…' : 'MY 기구로 사본 저장'}</button>
        </>
      }
    >
      {props.error ? <ErrorText>{props.error}</ErrorText> : (
        <>
          <div className="field">
            {(['xyz', 'rpy'] as const).map((part) => (
              <div className="inline mount-row" role="group" key={part} aria-label={part === 'xyz' ? '장착 위치 (mm)' : '장착 회전 (°)'}>
                <span className="field-label">{part === 'xyz' ? '위치 mm' : '회전 °'}</span>
                {(mount[part] ?? selected[part]).map((value, index) => {
                  const axis = (part === 'xyz' ? ['x', 'y', 'z'] : ['roll', 'pitch', 'yaw'])[index]
                  return (
                    <label className="inline" key={axis}>
                      {axis}
                      <NumberInput className="num-input" step={1} value={value} disabled={saving}
                        onValue={(next) => editAxis(part, index, next)} />
                    </label>
                  )
                })}
              </div>
            ))}
          </div>
          {message && <p role={message.error ? 'alert' : 'status'}>{message.text}</p>}
          <MechanismView
            mechanism={mechanism} kind={source.modelId} groups={[]} values={{}} live={() => false} onAttach={() => {}}
            sensorPins={false} previewAssets={assets}
            savedPreview={{ ready: () => { setReady(true); props.ready() }, failed: props.failed }}
          />
        </>
      )}
    </Dialog>
  )
}
