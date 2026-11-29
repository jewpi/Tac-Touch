import { describe, expect, it, vi } from 'vitest'
import { getMechanismOrientation, setMechanismOrientation, subscribeMechanismOrientation } from './displayOrientation'

describe('workspace display orientation', () => {
  it('updates viewers of the exact mechanism and defaults to upright', () => {
    const id = 'gripper'
    const ownView = vi.fn(() => getMechanismOrientation(id))
    const otherView = vi.fn()
    const unsubscribe = subscribeMechanismOrientation(id, ownView)
    const unsubscribeOther = subscribeMechanismOrientation('arm', otherView)
    expect(getMechanismOrientation(id)).toBe('up')

    setMechanismOrientation(id, 'down')
    expect(ownView).toHaveReturnedWith('down')
    setMechanismOrientation(id, 'down')
    expect(ownView).toHaveBeenCalledTimes(1)
    expect(otherView).not.toHaveBeenCalled()
    expect(getMechanismOrientation('arm')).toBe('up')

    unsubscribe()
    unsubscribeOther()
    setMechanismOrientation(id, 'up')
    expect(ownView).toHaveBeenCalledTimes(1)
    expect(getMechanismOrientation(id)).toBe('up')
  })
})
