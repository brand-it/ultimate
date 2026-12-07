import { clampThinkingLevel } from '@earendil-works/pi-ai'
import type { ModelThinkingLevel } from '@earendil-works/pi-ai'
import { AgentDoc, defineDoc } from '@earendil-works/pi-durable'
import type { ConversationId, Tx } from '@earendil-works/pi-durable'
import type { ExtensionHost } from '../../server/extensions.ts'
import { hasLogin } from '../../lib/agents.ts'
import { networkErrorCode } from '../../lib/errors.shared.ts'
import { DEFAULT_FAMILY, familyTitle, refName, refOf } from '../../lib/families.shared.ts'
import type { Families, ModelRef } from '../../lib/families.shared.ts'
import { readFamilies } from '../../lib/families-settings.ts'
import { checkpointEvery } from '../../shared/checkpoint.ts'
import { Family } from './api.ts'
import { FallbackEntry } from './entries.shared.ts'
import type { Fallback } from './refs.ts'

export const Original = defineDoc<{
  model?: ModelRef
  thinkingLevel?: ModelThinkingLevel
  family?: string | null
  fallback?: ModelRef
}>({
  kind: 'models.network-fallback',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  checkpointWhen: checkpointEvery(100),
  initial: () => ({}),
})

const chainOf = (families: Families, name: string): string[] => {
  const fallback = families.families[name]?.fallback
  if (!fallback) return []
  const list = Array.isArray(fallback) ? fallback : [fallback]
  return [...new Set(list.filter((family) => family !== name))]
}

export async function switchToFallback(
  host: ExtensionHost,
  tx: Tx,
  conversationId: ConversationId,
  error: string,
) {
  const code = networkErrorCode(error)
  if (!code) return
  const agent = await tx.doc(AgentDoc, conversationId)
  const from = agent.model
  if (!from) return
  const record = await tx.doc(Original, conversationId)
  if (record.model) return
  const familyDoc = await tx.doc(Family, conversationId)
  const families = await readFamilies(host.userHome, host.projectRoot)
  const available = host.modelRuntime.getAvailableSnapshot()
  for (const name of chainOf(families, familyDoc.name ?? DEFAULT_FAMILY)) {
    const spec = families.families[name]
    const ref = refOf(spec?.model)
    if (!ref || !hasLogin(available, ref)) continue
    if (ref.provider === from.provider && ref.modelId === from.modelId) continue
    const model = host.modelRuntime.getModel(ref.provider, ref.modelId)
    record.model = { ...from }
    record.thinkingLevel = agent.thinkingLevel
    record.family = familyDoc.name
    record.fallback = ref
    agent.model = ref
    const thinking = spec.thinking ?? agent.thinkingLevel
    agent.thinkingLevel = model && thinking ? clampThinkingLevel(model, thinking) : thinking
    familyDoc.name = name
    const data: Fallback = {
      from: refName(from),
      to: refName(ref),
      reason: 'network',
      family: name,
      code,
    }
    await tx.appendEntry(FallbackEntry, conversationId, {
      data,
      model: [
        {
          role: 'user',
          content: `Model ${data.from} was unreachable (${code}); this conversation now runs on ${data.to} (family ${familyTitle(name)}) for the rest of this run.`,
          timestamp: Date.now(),
        },
      ],
    })
    return
  }
}

export async function restoreOriginal(tx: Tx, conversationId: ConversationId) {
  const record = await tx.doc(Original, conversationId)
  if (!record.model || !record.fallback) return
  const agent = await tx.doc(AgentDoc, conversationId)
  const onTheFallback =
    agent.model?.provider === record.fallback.provider &&
    agent.model?.modelId === record.fallback.modelId
  if (onTheFallback) {
    agent.model = record.model
    if (record.thinkingLevel === undefined) delete agent.thinkingLevel
    else agent.thinkingLevel = record.thinkingLevel
    ;(await tx.doc(Family, conversationId)).name = record.family ?? null
  }
  delete record.model
  delete record.thinkingLevel
  delete record.family
  delete record.fallback
}
