import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { readSavedFolder, removeFolder, saveFolder } from './saveFolder'

// rename can be made to fail once for a staging folder moving into place (the swap step).
const fail = vi.hoisted(() => ({ swap: false }))
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    rename: async (from: string, to: string): Promise<void> => {
      if (fail.swap && basename(from).includes('.saving-')) {
        fail.swap = false
        throw new Error('swap failed')
      }
      return fs.rename(from, to)
    }
  }
})

// A save writes a URDF and a manifest tagged with its own name, so a mixed set shows.
const writeSet =
  (tag: string, before?: Promise<void>) =>
  async (staging: string): Promise<void> => {
    await writeFile(join(staging, 'robot.urdf'), tag)
    await before
    await writeFile(join(staging, 'manifest.json'), tag)
  }
const readSet = async (dir: string): Promise<string[]> => Promise.all(['robot.urdf', 'manifest.json'].map((f) => readFile(join(dir, f), 'utf8')))

describe('saveFolder (MY 기구 저장)', () => {
  it('keeps both files from the same save while reading back a saved assembly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'save-folder-'))
    const dir = join(root, 'robot_world')
    await saveFolder(dir, false, writeSet('old'))
    let release = (): void => {}
    const beforeManifest = new Promise<void>((resolve) => (release = resolve))
    const read = readSavedFolder(dir, async () => {
      const urdf = await readFile(join(dir, 'robot.urdf'), 'utf8')
      await beforeManifest
      return [urdf, await readFile(join(dir, 'manifest.json'), 'utf8')]
    })
    await expect(readSavedFolder(dir, () => readSet(dir))).resolves.toEqual(['old', 'old'])
    await expect(saveFolder(dir, true, writeSet('new'))).rejects.toThrow('MY_BUSY')
    release()
    await expect(read).resolves.toEqual(['old', 'old'])
    await saveFolder(dir, true, writeSet('new'))
    await expect(readSavedFolder(dir, () => readSet(dir))).resolves.toEqual(['new', 'new'])
  })

  it('refuses a second save of the same folder while the first runs; the set stays one save', async () => {
    const root = await mkdtemp(join(tmpdir(), 'save-folder-'))
    const dir = join(root, 'arm0_gripper0')
    await saveFolder(dir, false, writeSet('old'))
    // A is held between its URDF and its manifest while B starts (in any case, as Windows folder names).
    let release = (): void => {}
    const a = saveFolder(dir, true, writeSet('A', new Promise((resolve) => (release = resolve))))
    await expect(saveFolder(join(root, 'ARM0_gripper0'), true, writeSet('B'))).rejects.toThrow('MY_BUSY')
    release()
    await a
    expect(await readSet(dir)).toEqual(['A', 'A'])
    // Only the folder is left: no staging or backup folders.
    expect(await readdir(root)).toEqual(['arm0_gripper0'])
    // Done, the same folder saves again.
    await saveFolder(dir, true, writeSet('C'))
    expect(await readSet(dir)).toEqual(['C', 'C'])
  })

  it('refuses to delete a folder while it is being saved (MY 기구 삭제); the save completes and the folder deletes after', async () => {
    const root = await mkdtemp(join(tmpdir(), 'save-folder-'))
    const dir = join(root, 'robot_world')
    await saveFolder(dir, false, writeSet('old'))
    // An overwrite is held before its swap while the same folder (in any case) is deleted.
    let release = (): void => {}
    const save = saveFolder(dir, true, writeSet('new', new Promise((resolve) => (release = resolve))))
    await expect(removeFolder(join(root, 'ROBOT_world'))).rejects.toThrow('MY_BUSY')
    release()
    await save
    expect(await readSet(dir)).toEqual(['new', 'new'])
    expect(await readdir(root)).toEqual(['robot_world'])
    // Not being saved: deleted, and a save of that name is not refused as busy afterwards.
    await removeFolder(dir)
    expect(await readdir(root)).toEqual([])
    await saveFolder(dir, false, writeSet('again'))
    expect(await readSet(dir)).toEqual(['again', 'again'])
  })

  it('saves different folders at the same time, each in its own staging folder', async () => {
    const root = await mkdtemp(join(tmpdir(), 'save-folder-'))
    await Promise.all(['a', 'b'].map((name) => saveFolder(join(root, name), false, writeSet(name))))
    expect(await readSet(join(root, 'a'))).toEqual(['a', 'a'])
    expect(await readSet(join(root, 'b'))).toEqual(['b', 'b'])
    expect((await readdir(root)).sort()).toEqual(['a', 'b'])
  })

  it('keeps the previous set when writing fails, refuses an existing folder without overwrite, and saves again after', async () => {
    const root = await mkdtemp(join(tmpdir(), 'save-folder-'))
    const dir = join(root, 'robot_world')
    await saveFolder(dir, false, writeSet('old'))
    await expect(saveFolder(dir, false, writeSet('new'))).rejects.toThrow('MY_EXISTS')
    await expect(
      saveFolder(dir, true, async (staging) => {
        await writeFile(join(staging, 'robot.urdf'), 'new')
        throw new Error('disk full')
      })
    ).rejects.toThrow('disk full')
    expect(await readSet(dir)).toEqual(['old', 'old'])
    expect(await readdir(root)).toEqual(['robot_world'])
    // The failed save let go of the folder: the next one is not refused as busy.
    await saveFolder(dir, true, writeSet('next'))
    expect(await readSet(dir)).toEqual(['next', 'next'])
    expect(await readdir(root)).toEqual(['robot_world'])
  })

  it('puts the previous set back when the new one cannot be moved into place, and saves again after', async () => {
    const root = await mkdtemp(join(tmpdir(), 'save-folder-'))
    const dir = join(root, 'robot_world')
    await saveFolder(dir, false, writeSet('old'))
    fail.swap = true
    await expect(saveFolder(dir, true, writeSet('new'))).rejects.toThrow('swap failed')
    expect(await readSet(dir)).toEqual(['old', 'old'])
    expect(await readdir(root)).toEqual(['robot_world'])
    await saveFolder(dir, true, writeSet('next'))
    expect(await readSet(dir)).toEqual(['next', 'next'])
    expect(await readdir(root)).toEqual(['robot_world'])
  })
})
