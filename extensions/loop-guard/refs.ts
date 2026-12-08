/** Loop guard: the in-run nudge and the card a loop-stopped run reports to its owner or @ultimate. */
import type { ConversationId } from '@earendil-works/pi-durable'
/** The harness's in-run nudge, placed as a steer at the next turn boundary. */
export type LoopNudge = {
  tool: string
  count: number
}
/** A run the loop guard stopped for repeating one call. */
export type LoopStop = {
  conversation: ConversationId
  title: string
  tool: string
  count: number
  /** The normalized arguments, truncated for the card. */
  args: string
}
