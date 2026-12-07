import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import {
  AgentDoc,
  configure,
  createRegistry,
  Harness,
  MemoryStorage,
} from '@earendil-works/pi-durable'
import type { ConversationId } from '@earendil-works/pi-durable'
import { afterEach, expect, it } from 'vitest'
import { temp } from '../../../test/helpers.ts'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createTestExtensionHost } from '../../../test/helpers.ts'
import { Family } from '../api.ts'
import { Original, restoreOriginal, switchToFallback } from '../network-fallback.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
})

type Fixture = {
  harness: Harness
  host: ReturnType<typeof createTestExtensionHost>
  root: { id: ConversationId }
}

async function fixture(families: unknown, model = 'faux-1'): Promise<Fixture> {
  const userHome = await temp('ultimate-network-fallback-')
  await mkdir(join(userHome, '.ultimate'), { recursive: true })
  await writeFile(
    join(userHome, '.ultimate/model-families.json'),
    JSON.stringify({ recent: families }),
  )
  const projectRoot = await temp('ultimate-network-fallback-project-')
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
      {
        id: 'faux-2',
        name: 'Faux Two',
        reasoning: false,
        input: ['text'],
        contextWindow: 128000,
        maxTokens: 4096,
      },
      {
        id: 'faux-3',
        name: 'Faux Three',
        reasoning: false,
        input: ['text'],
        contextWindow: 128000,
        maxTokens: 4096,
      },
    ],
  })
  models.setProvider(faux.provider)
  const storage = new MemoryStorage()
  storage.close = async () => {}
  const harness = await Harness.open(
    storage,
    { models, registry, now: () => 1_000_000, settings: { retry: { maxRetries: 0 } } },
    context,
  )
  const root = await harness.root(context, {
    agent: { model: { provider: 'faux', modelId: model }, thinkingLevel: 'medium' },
  })
  const host = createTestExtensionHost({
    userHome,
    projectRoot,
    modelRuntime: {
      getAvailableSnapshot: () => faux.models,
      getModel: (provider: string, modelId: string) => models.getModel(provider, modelId),
    },
    harness: () => harness,
  })
  cleanups.push(async () => {
    await harness.close(context)
  })
  return { harness, host, root }
}

const EAI_AGAIN = 'fetch failed: getaddrinfo EAI_AGAIN spark.local'
const familiesWithFallback = {
  families: {
    default: { model: 'faux/faux-1', thinking: 'medium', fallback: 'local' },
    local: { model: 'faux/faux-2' },
  },
}

it('switches a run to its family fallback on a network error and restores it at run end', async () => {
  const f = await fixture(familiesWithFallback)
  await f.harness.commit(async (tx) => {
    await switchToFallback(f.host, tx, f.root.id, EAI_AGAIN)
  }, context)
  expect((await f.harness.snapshot(AgentDoc, f.root.id, context))?.model).toEqual({
    provider: 'faux',
    modelId: 'faux-2',
  })
  // The fallback family has no thinking of its own: the run's level is clamped to what the model supports.
  expect((await f.harness.snapshot(AgentDoc, f.root.id, context))?.thinkingLevel).toBe('off')
  expect((await f.harness.snapshot(Family, f.root.id, context))?.name).toBe('local')
  expect(await f.harness.snapshot(Original, f.root.id, context)).toEqual({
    model: { provider: 'faux', modelId: 'faux-1' },
    thinkingLevel: 'medium',
    family: null,
    fallback: { provider: 'faux', modelId: 'faux-2' },
  })
  const entry = (
    await f.harness.commit((tx) => tx.scanEntries({ conversationId: f.root.id }, 100), context)
  ).items.find((candidate) => candidate.kind === 'models.fallback')
  expect(entry?.data).toEqual({
    from: 'faux/faux-1',
    to: 'faux/faux-2',
    reason: 'network',
    family: 'local',
    code: 'EAI_AGAIN',
  })

  await f.harness.commit(async (tx) => {
    await restoreOriginal(tx, f.root.id)
  }, context)
  expect((await f.harness.snapshot(AgentDoc, f.root.id, context))?.model).toEqual({
    provider: 'faux',
    modelId: 'faux-1',
  })
  expect((await f.harness.snapshot(AgentDoc, f.root.id, context))?.thinkingLevel).toBe('medium')
  expect((await f.harness.snapshot(Family, f.root.id, context))?.name).toBeNull()
  expect((await f.harness.snapshot(Original, f.root.id, context))?.model).toBeUndefined()
})

it.each(['400 status code (invalid request body)', 'invalid model configuration'])(
  'does not switch on a non-network error: %s',
  async (error) => {
    const f = await fixture(familiesWithFallback)
    await f.harness.commit(async (tx) => {
      await switchToFallback(f.host, tx, f.root.id, error)
    }, context)
    expect((await f.harness.snapshot(AgentDoc, f.root.id, context))?.model).toEqual({
      provider: 'faux',
      modelId: 'faux-1',
    })
    expect((await f.harness.snapshot(Original, f.root.id, context))?.model).toBeUndefined()
    expect(
      (
        await f.harness.commit((tx) => tx.scanEntries({ conversationId: f.root.id }, 100), context)
      ).items.some((entry) => entry.kind === 'models.fallback'),
    ).toBe(false)
  },
)

it('does not switch when no fallback is configured', async () => {
  const f = await fixture({ families: { default: { model: 'faux/faux-1' } } })
  await f.harness.commit(async (tx) => {
    await switchToFallback(f.host, tx, f.root.id, EAI_AGAIN)
  }, context)
  expect((await f.harness.snapshot(AgentDoc, f.root.id, context))?.model).toEqual({
    provider: 'faux',
    modelId: 'faux-1',
  })
  expect((await f.harness.snapshot(Original, f.root.id, context))?.model).toBeUndefined()
})

it('skips a fallback family without a usable model and takes the next of an ordered list', async () => {
  const f = await fixture({
    families: {
      default: { model: 'faux/faux-1', fallback: ['ghost', 'local'] },
      ghost: { model: 'acme/none' },
      local: { model: 'faux/faux-2' },
    },
  })
  await f.harness.commit(async (tx) => {
    await switchToFallback(f.host, tx, f.root.id, 'connect ECONNREFUSED 127.0.0.1:8081')
  }, context)
  expect((await f.harness.snapshot(AgentDoc, f.root.id, context))?.model).toEqual({
    provider: 'faux',
    modelId: 'faux-2',
  })
  expect((await f.harness.snapshot(Family, f.root.id, context))?.name).toBe('local')
})

it('does not switch again while a switch is in effect', async () => {
  const f = await fixture(familiesWithFallback)
  for (const error of [EAI_AGAIN, 'connect ENOTFOUND spark.local'])
    await f.harness.commit(async (tx) => {
      await switchToFallback(f.host, tx, f.root.id, error)
    }, context)
  expect((await f.harness.snapshot(AgentDoc, f.root.id, context))?.model).toEqual({
    provider: 'faux',
    modelId: 'faux-2',
  })
  const entries = (
    await f.harness.commit((tx) => tx.scanEntries({ conversationId: f.root.id }, 100), context)
  ).items.filter((entry) => entry.kind === 'models.fallback')
  expect(entries).toHaveLength(1)
})

it('restores without a record and clears one the user has moved past', async () => {
  const f = await fixture(familiesWithFallback)
  await f.harness.commit(async (tx) => {
    await restoreOriginal(tx, f.root.id)
  }, context)
  expect((await f.harness.snapshot(AgentDoc, f.root.id, context))?.model).toEqual({
    provider: 'faux',
    modelId: 'faux-1',
  })

  await f.harness.commit(async (tx) => {
    await switchToFallback(f.host, tx, f.root.id, EAI_AGAIN)
    await configure(tx, f.root.id, { model: { provider: 'faux', modelId: 'faux-3' } })
  }, context)
  await f.harness.commit(async (tx) => {
    await restoreOriginal(tx, f.root.id)
  }, context)
  expect((await f.harness.snapshot(AgentDoc, f.root.id, context))?.model).toEqual({
    provider: 'faux',
    modelId: 'faux-3',
  })
  expect((await f.harness.snapshot(Original, f.root.id, context))?.model).toBeUndefined()
})
