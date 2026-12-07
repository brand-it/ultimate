import type { EntryRecord } from '@earendil-works/pi-durable'
import { createAgent } from '@ui-sdk/solid/agent'
import { flush } from 'solid-js'
import type { Component } from 'solid-js'
import { expect, it } from 'vitest'
import { parseConversationId } from '../../../../lib/ids.shared.ts'
import { renderSolid } from '../../../../test/web/solid-dom-setup.ts'
import { store } from '../../../../web/src/sdk/client.ts'
import type { SolidEntryProps } from '../../../../web/src/sdk/types.ts'
import { dialogs, pickerTarget } from '../../state.web.ts'
import models from '../../web.solid.tsx'

const agent = createAgent()

it('opens the model picker for the fallback entry’s conversation', async () => {
  const conversationId = parseConversationId(17)
  const entry = {
    conversationId,
    kind: 'models.fallback',
    data: { from: 'faux/atlas', to: 'other/atlas', reason: 'same' },
  } as unknown as EntryRecord
  const Fallback = models.entries?.['models.fallback'] as Component<SolidEntryProps>
  renderSolid(() => <Fallback core={null} entry={entry} />)
  flush()
  const button = agent
    .snapshot()
    .find((control) => !control.offPage && control.label === 'Pick another model')
  expect(button).toBeDefined()
  expect(store.getState().ui.dialogs[dialogs.picker]).toBeFalsy()
  const result = await agent.act({ steps: [{ ref: button!.ref, action: 'press' }] })
  expect(result.ok).toBe(true)
  expect(store.getState().ui.dialogs[dialogs.picker]).toBe(true)
  expect(pickerTarget.get()).toBe(conversationId)
})

it('explains a network fallback by its family and offers no login', () => {
  const entry = {
    conversationId: parseConversationId(18),
    kind: 'models.fallback',
    data: {
      from: 'spark-llama/qwen38-27b-nvfp4',
      to: 'local-llama/qwen3.8-27b-q5_k_m',
      reason: 'network',
      family: 'local-llama',
      code: 'EAI_AGAIN',
    },
  } as unknown as EntryRecord
  const Fallback = models.entries?.['models.fallback'] as Component<SolidEntryProps>
  renderSolid(() => <Fallback core={null} entry={entry} />)
  flush()
  const text = document.body.textContent ?? ''
  expect(text).toContain('spark-llama was unreachable (EAI_AGAIN)')
  expect(text).toContain('family local-llama')
  expect(text).toContain('for the rest of this run')
  const controls = agent.snapshot().filter((control) => !control.offPage)
  expect(controls.find((control) => control.label === 'Pick another model')).toBeDefined()
  expect(controls.find((control) => control.label?.startsWith('Log in to'))).toBeUndefined()
})
