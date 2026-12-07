/**
 * Models: the model and thinking pickers and provider logins in the composer, and the `models.pin` point through which
 * a conversation whose model lost its login finds its definition's model. Core tier.
 */
import { defineDoc } from '@earendil-works/pi-durable'
import type { ConversationId, Tx } from '@earendil-works/pi-durable'
import { defineApi } from '../../shared/extension-api.ts'
import { FamilyDoc } from './refs.ts'
import { checkpointEvery } from '../../shared/checkpoint.ts'
export { LoginChanged } from './refs.ts'

/**
 * The family a conversation runs as (`FamilyDoc`): whoever configures a conversation from a definition writes it in the
 * same commit (`definitionFamily` in lib/agents.ts), the picker when it picks a family or a model, the fallback when it
 * switches the model. A fork starts with its source's.
 */
export const Family = defineDoc<{ name: string | null }>({
  kind: FamilyDoc.kind,
  checkpointWhen: checkpointEvery(100),
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'current',
  initial: () => ({ name: null }),
})
export type PinService = {
  /** The model the definition conversation `id` runs as pins, read inside `tx`; undefined without one. */
  pin(tx: Tx, id: ConversationId): Promise<{ provider: string; modelId: string } | undefined>
}
/**
 * The extension point a conversation whose model lost its login asks for the model its agent definition pins, before
 * it falls back to the default model. Subagents provides it (it records which definition a conversation runs as).
 */
export const Pin = defineApi<PinService>()('models.pin')

export type NetworkFallbackService = {
  /**
   * The model call of conversation `id` failed with a network error (EAI_AGAIN, ENOTFOUND, ETIMEDOUT or
   * ECONNREFUSED in `error`): switch it to the next usable fallback family of the family it runs as, for the rest
   * of the run, inside `tx` — its model and thinking, its family record, and a `models.fallback` entry. No-op when
   * the error is not a network error, a switch is already in effect, or no fallback family has a model with a login.
   */
  switch(tx: Tx, id: ConversationId, error: string): Promise<void>
  /**
   * The run of conversation `id` has ended: bring back the model `switch` recorded inside `tx`. No-op without a
   * record; when the conversation has since moved on to another model it clears the record without overwriting it.
   */
  restore(tx: Tx, id: ConversationId): Promise<void>
}
/**
 * The family's fallback chain for a run whose model is unreachable: the watchdog asks it to `switch` when a model
 * call fails with a network error, and to `restore` when the run ends.
 */
export const NetworkFallback = defineApi<NetworkFallbackService>()('models.network-fallback')
export const tier = 'core'
