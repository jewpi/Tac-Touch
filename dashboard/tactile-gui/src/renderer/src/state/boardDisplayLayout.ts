import type { BoardDisplayLayout, ChannelSample } from '../contracts/protocol'
import type { Collector } from './app'

const dimension = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 256

/** Accept an additive template only when the current header and frame both contain exactly its channels. */
function verifiedBoardDisplayLayout(value: unknown, declared: number[], observed: ChannelSample[]): BoardDisplayLayout | null {
  if (typeof value !== 'object' || value === null) return null
  const { rows, cols, channels } = value as Partial<BoardDisplayLayout>
  if (!dimension(rows) || !dimension(cols) || !Array.isArray(channels) || channels.length !== rows * cols || channels.length > 256 ||
      new Set(channels).size !== channels.length || !channels.every((id) => Number.isInteger(id) && id >= 0 && id <= 255)) return null
  if (channels.length !== declared.length || !channels.every((id) => declared.includes(id)) ||
      channels.length !== observed.length || !observed.every((sample) => channels.includes(sample.channel_id))) return null
  return { rows, cols, channels: [...channels] }
}

const FIRMWARE_JOB_ID = /^[a-f0-9]{32}$/

interface PendingBoardDisplayLayout {
  layout: BoardDisplayLayout
  generation: number
  jobId?: string
}

/** A new connection or a verified upload can propose a workspace group from a fresh live frame. */
export function pendingBoardDisplayLayout(collector: Collector): PendingBoardDisplayLayout | null {
  const frame = collector.frame
  if (collector.link !== 'connected' || collector.data !== 'fresh' || !frame || frame.snapshot || frame.context !== 'live' ||
      typeof frame.link_gen !== 'number') return null

  const jobId = frame.payload.display_layout_job_id
  if (jobId === undefined) {
    if (frame.link_gen !== collector.autoLayoutGeneration) return null
  } else if (typeof jobId !== 'string' || !FIRMWARE_JOB_ID.test(jobId) || jobId === collector.consumedDisplayLayoutJobId ||
      frame.link_gen !== collector.linkGeneration) return null

  const layout = verifiedBoardDisplayLayout(frame.payload.display_layout, collector.channels, frame.payload.channels)
  return layout ? { layout, generation: frame.link_gen, jobId } : null
}
