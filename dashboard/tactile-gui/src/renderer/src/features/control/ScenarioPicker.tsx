import { useLayoutEffect, useId, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { ChevronDownIcon } from '../../icons'
import { menuStep } from '../../shared/ui/menu'
import type { ScenarioSpec } from '../../contracts/scenarios'

const placeholder = '시나리오 선택'

export function ScenarioPicker(props: {
  scenarios: readonly ScenarioSpec[]
  value: string
  disabled: boolean
  onOpen: () => void
  onChange: (id: string) => void
}): ReactElement {
  const listId = useId()
  const list = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [highlighted, setHighlighted] = useState('')
  const choices = [{ id: '', label: placeholder }, ...props.scenarios.map((spec) => ({
    id: spec.scenario_id, label: spec.display_name?.trim() || spec.scenario_id
  }))]
  const selectedIndex = Math.max(0, choices.findIndex(({ id }) => id === props.value))
  const highlightedIndex = choices.findIndex(({ id }) => id === highlighted)
  const activeIndex = highlightedIndex < 0 ? selectedIndex : highlightedIndex
  const optionId = (index: number): string => `${listId}-${index}`

  useLayoutEffect(() => {
    const popup = list.current
    if (!popup) return
    const sync = (): void => setOpen(popup.matches(':popover-open'))
    popup.addEventListener('toggle', sync)
    return () => popup.removeEventListener('toggle', sync)
  }, [])
  useLayoutEffect(() => {
    if (props.disabled) list.current?.hidePopover()
  }, [props.disabled])
  useLayoutEffect(() => {
    if (open) list.current?.children[activeIndex]?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex])

  const choose = (id: string): void => {
    list.current?.hidePopover()
    if (id !== props.value) props.onChange(id)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!list.current?.matches(':popover-open')) {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      event.preventDefault()
      event.currentTarget.click()
      if (event.key === 'ArrowUp' && selectedIndex === 0) setHighlighted(choices[choices.length - 1].id)
      return
    }
    switch (event.key) {
      case 'Escape':
        event.preventDefault()
        event.stopPropagation()
        list.current.hidePopover()
        break
      case 'Enter':
      case ' ':
        event.preventDefault()
        choose(choices[activeIndex].id)
        break
      default: {
        const next = menuStep(event.key, activeIndex, choices.length)
        if (next === undefined) return
        event.preventDefault()
        setHighlighted(choices[next].id)
      }
    }
  }

  return <div className="scenario-picker">
    <button type="button" className="btn scenario-picker-trigger" role="combobox" aria-label="시나리오"
      aria-expanded={open} aria-controls={listId} aria-activedescendant={open ? optionId(activeIndex) : undefined}
      {...{ popovertarget: listId }} disabled={props.disabled} title={open ? undefined : choices[selectedIndex].label}
      onClick={() => {
        if (list.current?.matches(':popover-open')) return
        setHighlighted(choices[selectedIndex].id)
        props.onOpen()
      }}
      onBlur={() => list.current?.hidePopover()} onKeyDown={onKeyDown}>
      <span>{choices[selectedIndex].label}</span><ChevronDownIcon aria-hidden="true" />
    </button>
    <div ref={list} id={listId} className="scenario-picker-list" role="listbox" aria-label="시나리오 목록"
      {...{ popover: 'auto' }}>
      {choices.map(({ id, label }, index) => (
        <div key={id} id={optionId(index)} role="option" aria-selected={index === selectedIndex}
          data-active={index === activeIndex || undefined} onPointerDown={(event) => event.preventDefault()}
          onClick={() => choose(id)}>{label}</div>
      ))}
    </div>
  </div>
}
