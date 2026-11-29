// Shared state looks (design plan 4.1, D12): one error line, one spinner, and the error-text cleanup they use.

import type { ReactElement, ReactNode } from 'react'

/** A thrown value as a sentence for the screen: Electron's IPC wrapper and a bare `Error:` prefix are dropped. */
export const errorText = (error: unknown, fallback = '알 수 없는 오류가 났습니다'): string => {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return text.replace(/^Error invoking remote method '[^']+': /, '').replace(/^\w*Error: /, '').trim() || fallback
}

/** The one error line: --alert-ink, announced (role=alert). `inline` for a field's own line inside a row. */
export function ErrorText(props: { children: ReactNode; inline?: boolean; className?: string }): ReactElement {
  const Tag = props.inline ? 'span' : 'p'
  return <Tag className={props.className ? `error-text ${props.className}` : 'error-text'} role="alert">{props.children}</Tag>
}

/** One line of a dialog footer's status: what happened last, flagged when it is a failure. */
export interface Note {
  text: string
  error?: boolean
}

/** The footer status line (4.2): a failure in the error look (role=alert), anything else muted (role=status). */
export const FootNote = (props: { note?: Note }): ReactElement =>
  props.note?.error ? <ErrorText inline>{props.note.text}</ErrorText> : <span className="muted" role="status">{props.note?.text}</span>

/** Spinner for an area whose content is not there yet (a button that is working changes its words instead). */
export function Spinner(props: { label: string; className?: string }): ReactElement {
  return <span className={props.className ? `spinner ${props.className}` : 'spinner'} role="img" aria-label={props.label} />
}
