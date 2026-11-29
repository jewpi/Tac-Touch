// Mechanism model files from the main process (fixed file list, see src/main/index.ts).
import type { ModelAssets, ModelKind } from './robotModel'
import { resolveMyFeedbackParts } from './myFeedbackParts'

export const MY_MECHANISM_NAME = /^[\w+\-가-힣]{1,40}$/

// One read per model kind (ORCA is about 22 MB of STL); a failed read may be retried.
const cache = new Map<ModelKind, Promise<ModelAssets>>()

/** A MY 기구 saved again under the same name is read afresh next time. */
export const forgetAssets = (kind: ModelKind): void => void cache.delete(kind)

export function loadAssets(kind: ModelKind): Promise<ModelAssets> {
  if (!window.desktop) return Promise.reject(new Error('Model files are read through the desktop app'))
  let assets = cache.get(kind)
  if (!assets) {
    assets = window.desktop.readModel(kind).then((model) => kind.startsWith('my:')
      ? { ...model, feedbackParts: resolveMyFeedbackParts(model.urdf, model.feedbackParts) }
      : model)
    assets.catch(() => cache.delete(kind))
    cache.set(kind, assets)
  }
  return assets
}
