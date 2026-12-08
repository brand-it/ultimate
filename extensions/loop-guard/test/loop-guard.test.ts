import type { ConversationId, EntryRecord } from '@earendil-works/pi-durable'
import { apis, createTestExtensionHost, openers, until } from '../../../test/helpers.ts'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai/models'
import { obj, str } from '@earendil-works/pi-schema'
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux'
import type { FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux'
import {
  configure,
  createRegistry,
  defineTask,
  defineExtension,
  defineTool,
  Harness,
  LiveDoc,
  MemoryStorage,
  ROOT_CONVERSATION_ID,
} from '@earendil-works/pi-durable'
import { afterEach, expect, it, vi } from 'vitest'
import loopGuard, { GAP_MS, NUDGE_AT, STOP_AT } from '../server.ts'
import { Standing } from '../../subagents/api.ts'
import { Metadata } from '../../../server/metadata.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
  vi.useRealTimers()
})

const model = { provider: 'faux', modelId: 'faux-1' }
const Anchor = defineTask<null, { phase: 'done' }, null>({
  name: 'loop-guard-test.anchor',
  version: 1,
  initial: () => ({ phase: 'done' }),
  phases: {
    done: (_task, runtime, ctx) =>
      runtime.commit(
        () => ({ status: 'terminal', outcome: { status: 'completed', result: null } }),
        ctx,
      ),
  },
  abort: (_task, runtime, ctx) =>
    runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
})

async function fixture(respond: FauxResponseFactory, toolTick?: () => void) {
  const registry = createRegistry()
  const models = createModels()
  const faux = fauxProvider({
    models: [
      {
        id: 'faux-1',
        name: 'Faux One',
        reasoning: false,
        input: ['text'],
        contextWindow: 128000,
        maxTokens: 4096,
      },
    ],
  })
  models.setProvider(faux.provider)
  const route: FauxResponseFactory = (...args) => {
    faux.appendResponses([route])
    return respond(...args)
  }
  faux.setResponses([route])
  const storage = new MemoryStorage()
  storage.close = async () => {}
  const harness = await Harness.open(
    storage,
    { models, registry, now: () => 1_000_000, settings: { retry: { maxRetries: 0 } } },
    context,
  )
  await harness.root(context, { agent: { model } })
  const lifecycle = openers()
  const notices: string[] = []
  const services = apis()
  const host = createTestExtensionHost({
    ...services,
    harness: () => harness,
    metadata: Metadata,
    notice: (text: string) => notices.push(text),
    onOpen: lifecycle.onOpen,
    scanSubmissions: (...args: Parameters<MemoryStorage['scanSubmissions']>) =>
      storage.scanSubmissions(...args),
  })
  registry.install(
    defineExtension({
      name: 'test',
      tools: [
        defineTool({
          name: 'bash',
          description: 'Run a command',
          parameters: obj({ command: str() }),
          execute: async () => {
            toolTick?.()
            return { output: [{ type: 'text', text: 'ok' }] }
          },
        }),
      ],
    }),
  )
  registry.install(loopGuard(host))
  const ultimate = await harness.commit(async (tx) => {
    const child = await tx.createConversation({ ownership: { kind: 'ownerless' } })
    await configure(tx, child.id, { model })
    Object.assign(await tx.doc(Metadata, child.id), { title: '@ultimate' })
    ;(await tx.doc(Standing, ROOT_CONVERSATION_ID)).ultimate = child.id
    return child.id
  }, context)
  await lifecycle.open()
  cleanups.push(async () => {
    await lifecycle.close()
    await harness.close(context)
  })
  async function conversation(title: string, owner?: ConversationId) {
    return harness.commit(async (tx) => {
      const anchor =
        owner === undefined
          ? undefined
          : await tx.createTask(Anchor, null, {
              conversationId: owner,
              ownership: { kind: 'conversation' },
            })
      const child = await tx.createConversation({
        ownership: anchor === undefined ? { kind: 'ownerless' } : { kind: 'task', taskId: anchor },
      })
      await configure(tx, child.id, { model })
      Object.assign(await tx.doc(Metadata, child.id), { title })
      return child.id
    }, context)
  }
  const entries = async (id: ConversationId, kind?: string): Promise<EntryRecord[]> =>
    (
      await harness.commit(
        (tx) => tx.scanEntries({ conversationId: id, order: 'ascending' }, 500),
        context,
      )
    ).items.filter((entry) => kind === undefined || entry.kind === kind)
  const generation = async (id: ConversationId) =>
    (
      await harness.commit(
        (tx) =>
          tx.scanTasks({ conversationId: id, kind: 'pi.generation', order: 'descending' }, 500),
        context,
      )
    ).items
  const inputs = async (id: ConversationId) =>
    (await host.scanSubmissions({ conversationId: id }, 100, undefined, context)).items
  const submit = async (id: ConversationId, content: string) =>
    (await harness.conversation(id, context))!.submit({ type: 'input', content }, context)
  return { harness, ultimate, notices, conversation, entries, generation, inputs, submit }
}

const inputText = (transcript: Parameters<FauxResponseFactory>[0]) => {
  const message = transcript.messages.findLast((candidate) => candidate.role === 'user')
  return typeof message?.content === 'string' ? message.content : ''
}

// The report the stop routes to @ultimate (or an owner) must not start a loop of its own.
const noLoopReport = (transcript: Parameters<FauxResponseFactory>[0]) =>
  inputText(transcript).startsWith('[loop detected]') ? fauxAssistantMessage('ok') : undefined

it('steers a run that repeats one call five times, and lets it finish when it complies', async () => {
  let calls = 0
  const f = await fixture((transcript) => {
    const text = inputText(transcript)
    if (text.startsWith('You have called')) return fauxAssistantMessage('understood, stopping')
    calls++
    return fauxAssistantMessage([fauxToolCall('bash', { command: 'git rev-parse HEAD' })], {
      stopReason: 'toolUse',
    })
  })
  const branch = await f.conversation('Stuck')
  const pending = await f.submit(branch, 'go')
  await until(async () => (await f.entries(branch, 'loop-guard.nudge')).length === 1)
  const receipt = await pending.wait(context)
  expect(receipt.status).toBe('done')
  expect((await f.entries(branch, 'loop-guard.nudge'))[0].data).toEqual({
    tool: 'bash',
    count: NUDGE_AT,
  })
  const nudges = (await f.inputs(branch)).filter((input) =>
    input.requestId?.startsWith('loop-guard-nudge:'),
  )
  expect(nudges).toHaveLength(1)
  expect(nudges[0].requestId).toBe(`loop-guard-nudge:${branch}:1`)
  // The model called the tool at least five times, then answered once the nudge reached its context.
  expect(calls).toBeGreaterThanOrEqual(NUDGE_AT)
  expect(await f.entries(f.ultimate, 'loop-guard.stopped')).toHaveLength(0)
  expect(await f.entries(branch, 'loop-guard.stopped')).toHaveLength(0)
  expect(f.notices).toEqual([])
})

it('stops a run that keeps repeating past the nudge, and reports it to @ultimate', async () => {
  const f = await fixture((transcript) => {
    const report = noLoopReport(transcript)
    if (report !== undefined) return report
    return fauxAssistantMessage([fauxToolCall('bash', { command: 'git rev-parse HEAD' })], {
      stopReason: 'toolUse',
    })
  })
  const branch = await f.conversation('Stuck')
  const pending = await f.submit(branch, 'go')
  await until(async () => (await f.harness.snapshot(LiveDoc, branch, context))?.run === undefined)
  const [newest] = await f.generation(branch)
  expect(newest.state.status).toBe('terminal')
  expect(newest.state.outcome?.status).toBe('aborted')
  await until(async () => (await f.entries(f.ultimate, 'loop-guard.stopped')).length === 1)
  const [card] = await f.entries(f.ultimate, 'loop-guard.stopped')
  expect(card.data).toMatchObject({
    conversation: branch,
    title: 'Stuck',
    tool: 'bash',
    args: 'git rev-parse HEAD',
  })
  expect((card.data as { count: number }).count).toBeGreaterThanOrEqual(STOP_AT)
  // The nudge landed in the run before the stop.
  expect(await f.entries(branch, 'loop-guard.nudge')).toHaveLength(1)
  expect(await f.entries(branch, 'loop-guard.stopped')).toHaveLength(0)
  expect(await pending.wait(context)).toMatchObject({ status: 'unanswered', reason: 'aborted' })
  expect(f.notices).toEqual([])
})

it('routes the stop to the owner of a child run, not @ultimate', async () => {
  const f = await fixture((transcript) => {
    const report = noLoopReport(transcript)
    if (report !== undefined) return report
    return fauxAssistantMessage([fauxToolCall('bash', { command: 'git rev-parse HEAD' })], {
      stopReason: 'toolUse',
    })
  })
  const parent = await f.conversation('Coordinator')
  const child = await f.conversation('Worker', parent)
  await f.submit(child, 'go')
  await until(async () => (await f.entries(parent, 'loop-guard.stopped')).length === 1)
  expect((await f.entries(parent, 'loop-guard.stopped'))[0].data).toMatchObject({
    conversation: child,
    title: 'Worker',
  })
  expect(await f.entries(f.ultimate, 'loop-guard.stopped')).toHaveLength(0)
  expect(f.notices).toEqual([])
})

it('does not flag differing arguments, such as chunked reads', async () => {
  let calls = 0
  const f = await fixture(() => {
    calls++
    if (calls > 12) return fauxAssistantMessage('done')
    return fauxAssistantMessage(
      [fauxToolCall('bash', { command: calls % 2 ? 'git rev-parse HEAD' : 'git status' })],
      { stopReason: 'toolUse' },
    )
  })
  const branch = await f.conversation('Chunked')
  const pending = await f.submit(branch, 'go')
  expect((await pending.wait(context)).status).toBe('done')
  expect(calls).toBeGreaterThan(STOP_AT)
  expect(await f.entries(branch, 'loop-guard.nudge')).toHaveLength(0)
  expect(await f.entries(branch, 'loop-guard.stopped')).toHaveLength(0)
  expect(await f.entries(f.ultimate, 'loop-guard.stopped')).toHaveLength(0)
  expect(f.notices).toEqual([])
})

it('treats identical calls further apart than the gap as polling, not a loop', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(2_000_000_000)
  let calls = 0
  const f = await fixture(
    () => {
      calls++
      if (calls > 6) return fauxAssistantMessage('polled enough')
      return fauxAssistantMessage([fauxToolCall('bash', { command: 'curl -s /health' })], {
        stopReason: 'toolUse',
      })
    },
    () => vi.setSystemTime(Date.now() + GAP_MS + 5_000),
  )
  const branch = await f.conversation('Poller')
  const pending = await f.submit(branch, 'poll')
  expect((await pending.wait(context)).status).toBe('done')
  expect(calls).toBeGreaterThan(NUDGE_AT)
  expect(await f.entries(branch, 'loop-guard.nudge')).toHaveLength(0)
  expect(await f.entries(branch, 'loop-guard.stopped')).toHaveLength(0)
  expect(f.notices).toEqual([])
})
