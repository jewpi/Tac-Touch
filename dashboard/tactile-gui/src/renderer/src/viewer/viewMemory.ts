// What the 기구 view keeps per mechanism while the app runs. It lives apart from the MechanismView component so a
// code reload of the component in development does not empty it and turn the open view back to its default angle
// and pose (S15P31C105-236).
import type * as THREE from 'three'

// ponytail: poses are kept in memory for the session; saving them waits for app settings (-216).
export const poses = new Map<string, Record<string, number>>()
// Camera per mechanism, kept like the poses so leaving the tab and coming back shows the same view.
export type View = { position: THREE.Vector3; target: THREE.Vector3 }
export const views = new Map<string, View>()
