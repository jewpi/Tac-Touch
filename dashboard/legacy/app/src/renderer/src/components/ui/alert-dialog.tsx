import * as React from 'react'
import * as AlertDialogPrimitive from '@radix-ui/react-alert-dialog'
import { cn } from '@/lib/utils'
import { buttonVariants } from './button'

export const AlertDialog = AlertDialogPrimitive.Root
export const AlertDialogTrigger = AlertDialogPrimitive.Trigger

export function AlertDialogContent({
  className,
  children,
  ...props
}: Readonly<React.ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Content>>): JSX.Element {
  return (
    <AlertDialogPrimitive.Portal>
      <AlertDialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40" />
      <AlertDialogPrimitive.Content
        className={cn(
          'fixed left-1/2 top-1/2 z-50 grid w-full max-w-sm -translate-x-1/2 -translate-y-1/2 gap-4 rounded-lg bg-background p-6 shadow-xl',
          className
        )}
        {...props}
      >
        {children}
      </AlertDialogPrimitive.Content>
    </AlertDialogPrimitive.Portal>
  )
}
export function AlertDialogTitle(props: Readonly<React.ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Title>>): JSX.Element {
  return <AlertDialogPrimitive.Title className="text-base font-semibold" {...props} />
}
export function AlertDialogDescription(props: Readonly<React.ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Description>>): JSX.Element {
  return <AlertDialogPrimitive.Description className="text-sm text-muted-foreground" {...props} />
}
export function AlertDialogFooter({ children }: Readonly<{ children: React.ReactNode }>): JSX.Element {
  return <div className="flex justify-end gap-2">{children}</div>
}
export function AlertDialogCancel({
  className,
  ...props
}: Readonly<React.ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Cancel>>): JSX.Element {
  return <AlertDialogPrimitive.Cancel className={cn(buttonVariants({ variant: 'outline' }), className)} {...props} />
}
export function AlertDialogAction({
  className,
  ...props
}: Readonly<React.ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Action>>): JSX.Element {
  return <AlertDialogPrimitive.Action className={cn(buttonVariants(), className)} {...props} />
}
