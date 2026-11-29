const guiMcpErrorCodes = [
  'GUI_BUSY', 'GUI_NOT_READY', 'DRAFT_NOT_FOUND', 'NAME_EXISTS', 'SAVED_MECHANISM_CHANGED',
  'TARGET_REQUIRED', 'TARGET_AMBIGUOUS', 'MODEL_NOT_FOUND', 'RECORDING_NOT_FOUND', 'OUTCOME_UNKNOWN',
  'COMMAND_FAILED', 'INVALID_ARGUMENTS', 'GUI_UNREACHABLE', 'GUI_AUTH_FAILED',
  'APPROVAL_REQUIRED', 'APPROVAL_UNAVAILABLE', 'APPROVAL_INVALID', 'APPROVAL_EXPIRED', 'APPROVAL_DECLINED',
  'APPROVAL_TARGET_CHANGED', 'FIRMWARE_JOB_UNAVAILABLE'
] as const
export type GuiMcpErrorCode = typeof guiMcpErrorCodes[number]

export class GuiMcpError extends Error {
  constructor(code: GuiMcpErrorCode, message: string) {
    // Electron carries Error.message through the isolated renderer/preload boundary.
    super(`${code}: ${message}`)
  }
}

export function guiMcpErrorInfo(error: unknown): { code: GuiMcpErrorCode; message: string } {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'GUI command failed'
  const code = guiMcpErrorCodes.find((candidate) => message.startsWith(`${candidate}: `))
  return { code: code ?? 'COMMAND_FAILED', message: code ? message.slice(code.length + 2) : message }
}
