/** Decode LF-framed JSON without retaining more than one bounded incomplete frame. */
export function decodeLocalFrames(maxBytes: number, deliver: (data: string) => void) {
  let partial: Buffer = Buffer.alloc(0)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  return (chunk: Buffer): void => {
    let offset = 0
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset)
      const end = newline < 0 ? chunk.length : newline
      const length = partial.length + end - offset
      if (length > maxBytes) throw new Error('Local Core message exceeds the frame limit')
      const piece = chunk.subarray(offset, end)
      if (newline < 0) {
        partial = Buffer.concat([partial, piece], length)
        return
      }
      const frame = partial.length ? Buffer.concat([partial, piece], length) : piece
      partial = Buffer.alloc(0)
      const data = decoder.decode(frame)
      const value: unknown = JSON.parse(data)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid local Core message')
      deliver(data)
      offset = end + 1
    }
  }
}
