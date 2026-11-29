import * as React from 'react'
import * as ToggleGroupPrimitive from '@radix-ui/react-toggle-group'
import { cn } from '@/lib/utils'

/** 세그먼트 형태의 단일 선택. 선택 해제(빈 값)는 무시한다 */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  className,
  size = 'default',
  ...rest
}: Readonly<{
  value: T
  onChange: (v: T) => void
  options: { value: T; label: React.ReactNode }[]
  className?: string
  size?: 'default' | 'sm'
  'aria-label'?: string
}>): JSX.Element {
  return (
    <ToggleGroupPrimitive.Root
      type="single"
      value={value}
      onValueChange={(v) => v && onChange(v as T)}
      className={cn('inline-flex rounded-md bg-muted p-0.5', className)}
      {...rest}
    >
      {options.map((o) => (
        <ToggleGroupPrimitive.Item
          key={o.value}
          value={o.value}
          className={cn(
            'flex-1 cursor-pointer whitespace-nowrap rounded-[5px] font-medium text-muted-foreground transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=on]:bg-background data-[state=on]:text-foreground data-[state=on]:shadow-sm',
            size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-8 px-3 text-[length:13px]'
          )}
        >
          {o.label}
        </ToggleGroupPrimitive.Item>
      ))}
    </ToggleGroupPrimitive.Root>
  )
}
