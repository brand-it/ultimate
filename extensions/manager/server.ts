import { readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { defineExtension } from '@earendil-works/pi-durable'
import type { ConversationId, Cursor, EntryRecord } from '@earendil-works/pi-durable'
import { implementAction } from '../../lib/actions.ts'
import { contractOutline } from '../../lib/api-files.ts'
import { git } from '../../lib/git.ts'
import { readJson, updateJson } from '../../lib/json-file.ts'
import {
  extensionLists,
  toggleExtension,
  updateSettings,
  userSettingsPath,
} from '../../lib/settings.ts'
import type { ExtensionAction } from '../../server/actions.ts'
import type { ExtensionHost } from '../../server/extensions.ts'
import type { EnabledBy } from './refs.ts'
import {
  AdoptProjectSetupAction,
  DecideAction,
  DetailsAction,
  EnableProjectExtensionAction,
  ExtensionsAction,
  SetExtensionAction,
} from './refs.ts'

export default defineExtension({ name: 'manager' })

export const userActions = ['decide', 'setExtension', 'adoptProjectSetup']

const RECORDS = 'extension-records.json'
type Records = Record<string, EnabledBy>

const readRecords = async (path: string) => {
  try {
    const value = await readJson<unknown>(path, {})
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Records) : {}
  } catch {
    return {}
  }
}

const requestPattern = (name: string) => {
  const parts = name
    .toLowerCase()
    .split(/[-_\s]+/u)
    .filter((part) => part !== '')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
  if (!parts.some((part) => /[a-z0-9]/u.test(part))) return undefined
  return new RegExp(`(?<![a-z0-9])${parts.join('[-_\\s]')}(?![a-z0-9])`, 'iu')
}

const personText = (entry: EntryRecord) => {
  const typed = (entry.data as { typed?: unknown } | undefined)?.typed
  if (typeof typed === 'string') return typed
  const content = entry.model?.[0]?.content
  if (typeof content === 'string') return content
  return Array.isArray(content)
    ? content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join(' ')
    : ''
}

async function userRequestFor(
  host: ExtensionHost,
  conversationId: ConversationId | undefined,
  name: string,
) {
  if (conversationId === undefined) return undefined
  const pattern = requestPattern(name)
  if (pattern === undefined) return undefined
  return host.harness().commit(async (tx) => {
    const chain: ConversationId[] = []
    let row = await tx.conversation(conversationId)
    while (row) {
      chain.push(row.id)
      const owner = row.owner
      row = owner ? await tx.conversation(owner.conversationId) : undefined
    }
    for (const id of chain) {
      let cursor: Cursor | undefined
      do {
        const page = await tx.scanEntries({ conversationId: id }, 256, cursor)
        for (const entry of page.items)
          if (
            (entry.kind === 'pi.user' || entry.kind === 'board.answered') &&
            pattern.test(personText(entry))
          )
            return { conversation: id, entry: entry.id }
        cursor = page.next
      } while (cursor !== undefined)
    }
    return undefined
  }, BACKGROUND_CONTEXT)
}

export const actions: Record<string, ExtensionAction> = {
  decide: implementAction(DecideAction, async (args, { host }) => {
    if (!args || typeof args !== 'object' || Array.isArray(args) || typeof args.local !== 'boolean')
      throw new Error('local must be a boolean')
    await host.setProjectDecision(args.local)
    return { project: await host.projectSetup() }
  }),
  setExtension: implementAction(SetExtensionAction, async (args, { host }) => {
    if (
      !args ||
      typeof args !== 'object' ||
      Array.isArray(args) ||
      typeof args.name !== 'string' ||
      !args.name.trim() ||
      typeof args.enabled !== 'boolean' ||
      (args.scope !== 'project' && args.scope !== 'user')
    )
      throw new Error('Expected name, enabled boolean, and scope project or user')
    if (args.scope === 'project' && (await host.projectSetup()).decision !== true)
      throw new Error("Choose this project's local setup before changing project extensions")
    const path = join(
      args.scope === 'project' ? host.projectRoot : host.userHome,
      '.ultimate/settings.json',
    )
    await updateSettings(path, (value) =>
      toggleExtension(extensionLists(value), args.name as string, args.enabled as boolean),
    )
    await host.reloadExtensions()
    return { ok: true }
  }),
  enableProjectExtension: implementAction(EnableProjectExtensionAction, async (args, ctx) => {
    const { host, conversationId } = ctx
    const name = args && typeof args === 'object' && !Array.isArray(args) ? args.name : undefined
    if (typeof name !== 'string' || !name.trim()) throw new Error('Expected name')
    const folder = (await host.projectExtensions()).find((entry) => entry.name === name)
    if (!folder)
      throw new Error(
        `${name} is not a project extension: only a folder in this project's .ultimate/extensions can be enabled this way`,
      )
    const target = await git(host.projectRoot, 'symbolic-ref', '--quiet', '--short', 'HEAD').catch(
      () => '',
    )
    if (!target)
      throw new Error(
        `${host.projectRoot} is not on a branch: track ${name} in the project's git and land it through a branch first`,
      )
    const tracked = await git(
      host.projectRoot,
      'ls-tree',
      '-r',
      '--name-only',
      target,
      '--',
      relative(host.projectRoot, folder.path),
    )
    if (!tracked)
      throw new Error(`${name} is not tracked in ${target}: land it through a branch first`)
    const request = await userRequestFor(host, conversationId, name)
    if (!request || conversationId === undefined)
      throw new Error(
        `${name} was not requested by the user in this conversation: ask the user for it here first`,
      )
    const by =
      (await host
        .harness()
        .commit(
          async (tx) => (await tx.doc(host.metadata, conversationId)).title,
          BACKGROUND_CONTEXT,
        )) ?? '@ultimate'
    await updateSettings(join(host.projectRoot, '.ultimate/settings.json'), (value) =>
      toggleExtension(extensionLists(value), name, true),
    )
    if ((await host.projectSetup()).decision === null) await host.setProjectDecision(true)
    else await host.reloadExtensions()
    await updateJson<Records>(join(host.home, RECORDS), readRecords, (records) => {
      records[name] = {
        by,
        conversation: conversationId,
        request: request.entry,
        at: new Date().toISOString(),
      }
    })
    return { ok: true }
  }),
  adoptProjectSetup: implementAction(AdoptProjectSetupAction, async (_args, { host }) => {
    if ((await host.projectSetup()).decision !== true)
      throw new Error("Choose this project's local setup before adopting project extensions")
    const project = extensionLists(await host.projectSettings())
    if (
      !(project.enable as string[] | undefined)?.length &&
      !(project.disable as string[] | undefined)?.length
    )
      return { ok: true }
    await updateSettings(userSettingsPath(host.userHome), (value) => {
      const extensions = extensionLists(value)
      for (const [key, enabled] of [
        ['enable', true],
        ['disable', false],
      ] as const)
        for (const name of (project[key] as string[]) ?? [])
          toggleExtension(extensions, name, enabled)
    })
    await host.reloadExtensions()
    return { ok: true }
  }),
  details: implementAction(DetailsAction, async (args, { host }) => {
    const name = args && typeof args === 'object' && !Array.isArray(args) ? args.name : undefined
    const folder = host.extensions().find((entry) => entry.name === name)
    if (typeof name !== 'string' || !folder)
      throw new Error(`Unknown extension ${JSON.stringify(name)}`)
    const { apis } = host.catalogue()
    const matching = (pick: (api: (typeof apis)[number]) => boolean) =>
      apis.filter(pick).map((api) => api.name)
    return {
      ...(await contractOutline(folder)),
      provides: matching((api) => api.provider === name),
      declares: matching((api) => api.owner === name && api.provider !== name),
      needs: matching((api) => api.needs.includes(name)),
      wants: matching((api) => api.wants.includes(name)),
    }
  }),
  extensions: implementAction(ExtensionsAction, async (_args, { host }) => {
    const project = await host.projectExtensions()
    const records = await readRecords(join(host.home, RECORDS))
    return Promise.all(
      [
        ...host
          .extensions()
          .filter((entry) => !project.some((folder) => folder.name === entry.name)),
        ...project,
      ].map(async (entry) => {
        const readme = await readFile(join(entry.path, 'README.md'), 'utf8').catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error
            return ''
          },
        )
        const paragraph =
          readme
            .replace(/^#+ .*\n+/u, '')
            .trim()
            .split(/\n\s*\n/u)[0] ?? ''
        return {
          name: entry.name,
          source: entry.source,
          ...(entry.replaces ? { replaces: entry.replaces } : {}),
          enabled: entry.enabled,
          layer: entry.layer,
          ...(entry.source === 'project' && records[entry.name]
            ? { enabledBy: records[entry.name] }
            : {}),
          readme: paragraph.match(/^.*?[.!?](?:\s|$)/su)?.[0].trim() ?? paragraph,
        }
      }),
    )
  }),
}
