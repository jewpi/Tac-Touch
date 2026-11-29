import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

// Folders in use, lower-cased because Windows treats Abc and abc as one folder.
const busy = new Set<string>()
const readers = new Map<string, number>()

async function withFolderLock<T>(dir: string, operation: () => Promise<T>): Promise<T> {
  const key = dir.toLowerCase()
  if (busy.has(key) || readers.has(key)) throw new Error('MY_BUSY')
  busy.add(key)
  try {
    return await operation()
  } finally {
    busy.delete(key)
  }
}

/**
 * Save a whole folder set as `dir` (URDF로 저장's MY 기구 folder). `write` fills a staging folder of its own (a fresh
 * one per call, next to `dir`); then the old folder moves aside to a backup and the staging folder takes its place.
 * Any failure leaves the previous set as it was. Staging and backup names start with '.', so they are never listed.
 *
 * One save per folder at a time: a second one while the first runs fails with MY_BUSY instead of racing it (two
 * saves sharing a staging folder could end with one's URDF and the other's manifest). An existing folder is
 * replaced only with `overwrite` (MY_EXISTS otherwise; the renderer asks the user first).
 */
export async function saveFolder(dir: string, overwrite: boolean, write: (staging: string) => Promise<void>): Promise<void> {
  await withFolderLock(dir, async () => {
    const exists = await stat(dir).then(
      () => true,
      () => false
    )
    if (exists && !overwrite) throw new Error('MY_EXISTS')
    const root = dirname(dir)
    await mkdir(root, { recursive: true })
    const staging = await mkdtemp(join(root, `.${basename(dir)}.saving-`))
    const backup = join(root, `.${basename(dir)}.old-${randomUUID()}`)
    try {
      await write(staging)
      if (exists) await rename(dir, backup)
      try {
        await rename(staging, dir)
      } catch (error) {
        if (exists) await rename(backup, dir)
        throw error
      }
    } catch (error) {
      await rm(staging, { recursive: true, force: true })
      throw error
    }
    if (exists) await rm(backup, { recursive: true, force: true })
  })
}

/** Readers can overlap. A folder replacement cannot mix files from different versions. */
export async function readSavedFolder<T>(dir: string, read: () => Promise<T>): Promise<T> {
  const key = dir.toLowerCase()
  if (busy.has(key)) throw new Error('MY_BUSY')
  readers.set(key, (readers.get(key) ?? 0) + 1)
  try {
    return await read()
  } finally {
    const remaining = (readers.get(key) ?? 1) - 1
    if (remaining) readers.set(key, remaining)
    else readers.delete(key)
  }
}

/**
 * Delete a saved folder (MY 기구 삭제) under the same lock: refused with MY_BUSY while that folder is being saved,
 * since removing it between a save's staging and its swap would leave neither the old nor the new set.
 */
export async function removeFolder(dir: string): Promise<void> {
  await withFolderLock(dir, () => rm(dir, { recursive: true, force: true }))
}
