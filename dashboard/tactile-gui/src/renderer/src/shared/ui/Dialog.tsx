import { useLayoutEffect, useId, useRef, type ReactElement, type ReactNode } from 'react'
import { ChevronLeftIcon, CloseIcon, InfoIcon, StepDoneIcon, StepWarnIcon } from '../../icons'
import type { Tone } from '../../model/status'
import { useGuiPanel } from './guiPanels'
import { Spinner } from './status'

/** Modal dialog on the native <dialog> element (focus trap, Esc to close). */
export function Dialog(props: {
  panelId: string
  panelKind?: 'dialog' | 'confirmation'
  closeReason?: () => 'unsaved_edits' | 'operation_pending' | undefined
  title: string
  subtitle?: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  wide?: boolean
  className?: string
  presentation?: 'dialog' | 'sidebar'
  suspended?: boolean
  width?: number
  headerActions?: ReactNode
  /** Back to the dialog this one was opened from (top-left ‹). */
  onBack?: () => void
}): ReactElement {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const docked = props.presentation === 'sidebar'
  const suspended = props.suspended === true
  useLayoutEffect(() => {
    const dialog = ref.current
    if (suspended) return
    if (dialog && !dialog.open) {
      if (docked) dialog.show()
      else dialog.showModal()
    }
    return () => dialog?.close()
  }, [docked, suspended])
  useGuiPanel(suspended ? null : { id: props.panelId, title: props.title, kind: docked ? 'sidebar' : props.panelKind ?? 'dialog',
    close: props.onClose, closeReason: props.closeReason })
  return (
    <dialog
      ref={ref}
      id={`panel-${props.panelId}`}
      className={`dialog ${props.wide ? 'wide' : ''} ${docked ? 'docked-panel' : ''} ${props.className ?? ''}`}
      style={docked ? { width: props.width } : undefined}
      role={docked ? 'complementary' : undefined}
      aria-modal={docked ? undefined : true}
      aria-labelledby={titleId}
      hidden={suspended}
      onCancel={(event) => {
        event.preventDefault()
        // React bubbles the synthetic cancel through the component tree: a confirmation rendered inside this dialog
        // would close it too. Esc closes only the top dialog.
        event.stopPropagation()
        props.onClose()
      }}
    >
      <header className="dialog-head">
        {props.onBack && (
          <button type="button" className="icon-button dialog-back" aria-label="뒤로" title="뒤로" onClick={props.onBack}>
            <ChevronLeftIcon />
          </button>
        )}
        <div className="dialog-title">
          <h2 id={titleId}>{props.title}</h2>
          {props.subtitle && <p title={props.subtitle}>{props.subtitle}</p>}
        </div>
        {props.headerActions}
        <button type="button" className="icon-button dialog-close" aria-label="닫기" onClick={props.onClose}>
          <CloseIcon />
        </button>
      </header>
      <div className="dialog-body">{props.children}</div>
      {/* Closing is the × above; a dialog without actions has no footer row. */}
      {props.footer && <footer className="dialog-foot">{props.footer}</footer>}
    </dialog>
  )
}

/**
 * A yes/no question over the dialog or view that asks it, in the app's look (not the browser's confirm box). The
 * message keeps its line breaks; the confirm button names the action (연결 끊기, 삭제, 덮어쓰기 …).
 */
export function ConfirmDialog(props: {
  panelId: string
  title: string
  subtitle?: string
  message: string
  confirm: string
  onConfirm: () => void
  onCancel: () => void
}): ReactElement {
  return (
    <Dialog
      panelId={props.panelId}
      panelKind="confirmation"
      title={props.title}
      subtitle={props.subtitle}
      className="confirm-dialog"
      onClose={props.onCancel}
      footer={
        <>
          <button type="button" className="btn" onClick={props.onCancel}>
            취소
          </button>
          <button type="button" className="btn danger-outline" onClick={props.onConfirm}>
            {props.confirm}
          </button>
        </>
      }
    >
      <p className="muted confirm-message">{props.message}</p>
    </Dialog>
  )
}

/** A secondary explanation kept out of the way: a small ⓘ that shows the text on hover or keyboard focus. */
export const Hint = (props: { text: string }): ReactElement => (
  <span className="hint" tabIndex={0} role="img" aria-label={props.text} title={props.text}>
    <InfoIcon />
  </span>
)

/** Connection state at a glance: a colored dot and a short word (the color is never the only cue). */
export const StateChip = (props: { tone: Tone; text: string }): ReactElement => (
  <span className={`state-chip ${props.tone}`}>
    <span className="state-dot" aria-hidden="true" />
    {props.text}
  </span>
)

export type StepState = 'done' | 'active' | 'warn' | 'skip'

/** Progress step row used by the connection (2-3) and apply (2-14) screens. */
export function Step(props: { state: StepState; title: string; detail: string }): ReactElement {
  return (
    <li className={`step ${props.state}`}>
      {props.state === 'done' && <StepDoneIcon />}
      {props.state === 'warn' && <StepWarnIcon />}
      {props.state === 'active' && <Spinner label="진행 중" />}
      {props.state === 'skip' && <span className="step-skip" aria-hidden="true">–</span>}
      <span>
        <strong>{props.title}</strong>
        <small>{props.detail}</small>
      </span>
    </li>
  )
}
