/// <reference types="vite/client" />
import type { TacApi } from '../../preload'

declare global {
  // The preload bridge is installed on the renderer's global object.
  var tac: TacApi
}
