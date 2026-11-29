/** Tracks the server baseline without treating unsaved local edits as a new snapshot. */
export function createWorkspaceSync(initialWorkspace: string) {
  let saved = initialWorkspace
  let hydrated = false
  let generation = 0
  let saveVersion = 0
  return {
    get hydrated(): boolean { return hydrated },
    disconnected(): void { hydrated = false; generation += 1; saveVersion = 0 },
    /** The reducer checks this baseline against its current state, including queued local edits. */
    snapshot(workspace: string): string | undefined {
      if (hydrated) return undefined
      const baseline = saved
      saved = workspace
      hydrated = true
      return baseline
    },
    needsSave(workspace: string): boolean { return hydrated && workspace !== saved },
    hasSaved(workspace: string): boolean { return hydrated && workspace === saved },
    beginSave(workspace: string): () => boolean {
      const connection = generation
      const version = ++saveVersion
      return () => {
        if (connection !== generation || version !== saveVersion) return false
        saved = workspace
        return true
      }
    }
  }
}
