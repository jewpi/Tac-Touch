// Number field that keeps what is being typed (S15P31C105-221). A controlled <input type="number"> reads "-", "-0."
// or an emptied field as no number; writing the last value back then wiped the minus sign, so a negative value could
// not be typed. Here the typed text stays while editing, a value is passed on only when it reads as a number, and
// leaving the field shows the current value again. Callers may choose a value for an empty field on blur.

import { useState, type InputHTMLAttributes, type ReactElement } from 'react'

export function NumberInput(
  props: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange'> & { value: number; onValue: (value: number) => void; emptyValue?: number }
): ReactElement {
  const { value, onValue, emptyValue, onBlur, ...rest } = props
  // The text being typed; null while not editing (the field then shows `value`).
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <input
      {...rest}
      type="number"
      value={draft ?? String(value)}
      onChange={(event) => {
        setDraft(event.target.value)
        const typed = event.target.valueAsNumber
        if (Number.isFinite(typed)) onValue(typed)
      }}
      onBlur={(event) => {
        if (emptyValue !== undefined && event.target.value === '' && !event.target.validity.badInput) onValue(emptyValue)
        setDraft(null)
        onBlur?.(event)
      }}
    />
  )
}
