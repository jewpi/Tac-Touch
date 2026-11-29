import { CleanupIncompleteError } from './managedCore'

export type QuitChoice = 'continue' | 'stop' | 'cancel'
export function createQuitController(actions: {
  choose(): Promise<QuitChoice>
  stop(): Promise<void>
  failed(error: unknown): Promise<boolean>
  incomplete(error: CleanupIncompleteError): Promise<boolean>
  quit(): void
}) {
  let approved = false
  let pending: Promise<void> | undefined
  let cleanupError: CleanupIncompleteError | undefined
  return {
    get approved() { return approved },
    request(): Promise<void> {
      if (approved) return Promise.resolve()
      pending ??= (async () => {
        if (!cleanupError) {
          const choice = await actions.choose()
          if (choice === 'cancel') return
          if (choice === 'stop') {
            for (;;) {
              try { await actions.stop(); break }
              catch (error) {
                if (error instanceof CleanupIncompleteError) { cleanupError = error; break }
                if (!await actions.failed(error)) return
              }
            }
          }
        }
        // Keeping the window open must retain this warning on the next close attempt.
        if (cleanupError && !await actions.incomplete(cleanupError)) return
        approved = true
        actions.quit()
      })().finally(() => { pending = undefined })
      return pending
    }
  }
}
