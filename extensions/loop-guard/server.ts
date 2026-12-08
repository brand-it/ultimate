import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { onCommit } from '../../lib/commits.ts'
import {
  AssistantEntry,
  defineExtension,
  LiveDoc,
  ROOT_CONVERSATION_ID,
} from '@earendil-works/pi-durable'
import type { ConversationId, EntryRecord, Tx } from '@earendil-works/pi-durable'
import type { ExtensionHost } from '../../server/extensions.ts'
import { Standing } from '../subagents/api.ts'
import { Roots, Tally } from '../lineage/api.ts'
import { NudgeEntry, StoppedEntry } from './entries.shared.ts'
import type { LoopNudge, LoopStop } from './refs.ts'

export const NUDGE_AT = 5
export const STOP_AT = 9
export const GAP_MS = 20_000

const sortDeep = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortDeep)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value).toSorted())
      out[key] = sortDeep((value as Record<string, unknown>)[key])
    return out
  }
  return value
}

export const normalizedArgs = (tool: string, args: unknown): string =>
  tool === 'bash' && typeof (args as { command?: unknown })?.command === 'string'
    ? (args as { command: string }).command.replace(/\s+/g, ' ').trim()
    : JSON.stringify(sortDeep(args))

const nudgeText = (tool: string, count: number) =>
  `You have called ${tool} with the same arguments ${count} times in a row, with no progress. Stop repeating it: report what you've found, try a different approach, or state exactly what is blocking you.`

const truncate = (text: string, limit = 120) =>
  text.length > limit ? `${text.slice(0, limit)}…` : text

type Streak = {
  first?: number
  key: string
  tool: string
  args: string
  count: number
  lastAt: number
  nudges: number
  stopped: boolean
}

export default function loopGuard(host: ExtensionHost) {
  const streaks = new Map<ConversationId, Streak>()
  const chains = new Map<ConversationId, Promise<unknown>>()
  const later = (conversation: ConversationId, fn: () => Promise<void>) => {
    const next = (chains.get(conversation) ?? Promise.resolve())
      .then(fn)
      .catch((error: unknown) => host.notice(`Loop guard failed: ${String(error)}`))
      .finally(() => {
        if (chains.get(conversation) === next) chains.delete(conversation)
      })
    chains.set(conversation, next)
  }

  const isTally = async (tx: Tx, id: ConversationId) => {
    if (!(await tx.doc(Roots, ROOT_CONVERSATION_ID)).roots.includes(id)) return false
    return (await tx.doc(Tally, id)).since !== undefined
  }

  async function nudge(
    conversation: ConversationId,
    first: number | undefined,
    tool: string,
    count: number,
    nth: number,
  ) {
    const handle = (await host.harness().conversation(conversation, context))!
    await host.harness().commit(async (tx) => {
      const live = await tx.doc(LiveDoc, conversation)
      if (live.run === undefined || (first !== undefined && live.run.first !== first)) return
      await handle.admit(tx, {
        type: 'input',
        content: nudgeText(tool, count),
        entry: { kind: NudgeEntry.kind, data: { tool, count } satisfies LoopNudge },
        requestId: `loop-guard-nudge:${conversation}:${nth}`,
        whenBusy: 'steer',
      })
    }, context)
  }

  async function stop(
    conversation: ConversationId,
    first: number | undefined,
    tool: string,
    count: number,
    args: string,
  ) {
    const harness = host.harness()
    const runTaskId = await harness.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, conversation)
      if (live.run === undefined || (first !== undefined && live.run.first !== first))
        return undefined
      return live.run.taskId
    }, context)
    if (runTaskId === undefined) return
    await harness.abortTask(runTaskId, context)
    const { recipient, title } = await harness.commit(async (tx) => {
      const child = (await tx.conversation(conversation))!
      const ultimate = (await tx.doc(Standing, ROOT_CONVERSATION_ID)).ultimate
      const owner = child.owner?.conversationId
      return {
        recipient: owner !== undefined && !(await isTally(tx, owner)) ? owner : ultimate,
        title: (await tx.doc(host.metadata, conversation)).title ?? 'Untitled',
      }
    }, context)
    if (recipient === undefined)
      throw new Error('Loop guard needs @ultimate to report a stopped run')
    const data: LoopStop = { conversation, title, tool, count, args: truncate(args) }
    const handle = (await host.harness().conversation(recipient, context))!
    if (recipient === conversation)
      await handle.submit(
        {
          type: 'write',
          requestId: `loop-guard-stop:${conversation}:${count}`,
          entry: { kind: StoppedEntry.kind, data },
        },
        context,
      )
    else
      await handle.submit(
        {
          type: 'input',
          content: `[loop detected] #${conversation} "${title}" called ${tool} ${count} times in a row with the same arguments, so the harness stopped its run. Check the conversation and tell the user what it found and what is blocking it.`,
          entry: { kind: StoppedEntry.kind, data },
          requestId: `loop-guard-stop:${conversation}:${count}`,
          whenBusy: 'steer',
        },
        context,
      )
  }

  function observeCall(conversation: ConversationId, tool: string, key: string) {
    const now = Date.now()
    let state = streaks.get(conversation)
    if (state === undefined) {
      streaks.set(conversation, {
        key,
        tool,
        args: key.slice(tool.length + 1),
        count: 1,
        lastAt: now,
        nudges: 0,
        stopped: false,
      })
      return
    }
    if (state.key !== key || now - state.lastAt > GAP_MS) {
      state.key = key
      state.tool = tool
      state.args = key.slice(tool.length + 1)
      state.count = 1
      state.stopped = false
    } else {
      state.count++
    }
    state.lastAt = now
    if (state.count === NUDGE_AT) {
      state.nudges++
      later(conversation, () => nudge(conversation, state.first, tool, state.count, state.nudges))
    } else if (state.count >= STOP_AT && !state.stopped) {
      state.stopped = true
      later(conversation, async () => {
        try {
          await stop(conversation, state.first, tool, state.count, state.args)
        } catch {
          state.stopped = false
        }
      })
    }
  }

  function observeEntry(entry: EntryRecord) {
    if (entry.kind !== AssistantEntry.kind || entry.byTaskId === undefined) return
    const message = entry.model?.[0]
    if (message?.role !== 'assistant' || message.stopReason !== 'toolUse') return
    for (const part of message.content)
      if (part.type === 'toolCall')
        observeCall(
          entry.conversationId,
          part.name,
          `${part.name}:${normalizedArgs(part.name, part.arguments)}`,
        )
  }

  function observeLive(conversation: ConversationId, run: { first?: number } | undefined) {
    if (run === undefined) {
      streaks.delete(conversation)
      return
    }
    const state = streaks.get(conversation)
    if (state !== undefined) state.first = run.first
  }

  host.onOpen(async (opened) => {
    const unsubscribe = onCommit(host.harness(), (publication) => {
      for (const change of publication.changes) {
        if (change.type === 'entry') observeEntry(change.value)
        else if (
          change.type === 'document' &&
          change.kind === 'change' &&
          change.conversationId !== undefined &&
          change.record.kind === LiveDoc.definition.kind
        )
          observeLive(change.conversationId, (change.value as { run?: { first?: number } }).run)
      }
    })
    opened.defer(async () => {
      unsubscribe()
      await Promise.all(chains.values())
    })
  })
  return defineExtension({ name: 'loop-guard' })
}
