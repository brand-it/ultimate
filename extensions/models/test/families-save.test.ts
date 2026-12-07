import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { temp } from '../../../test/helpers.ts'
import type { ExtensionHost } from '../../../server/extensions.ts'
import { readFamilies } from '../../../lib/families-settings.ts'
import { saveFamilies } from '../families.ts'
import type { SaveFamilies } from '../refs.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
})

it('keeps a hand-set fallback when an unrelated family field is saved', async () => {
  const userHome = await temp('ultimate-families-save-')
  await mkdir(join(userHome, '.ultimate'), { recursive: true })
  await writeFile(
    join(userHome, '.ultimate/model-families.json'),
    JSON.stringify({
      recent: {
        families: {
          default: { model: 'faux/faux-1', thinking: 'medium', fallback: 'local' },
          local: { model: 'faux/faux-2', color: 'teal' },
        },
      },
    }),
  )
  const projectRoot = await temp('ultimate-families-save-project-')
  const host = {
    userHome,
    projectRoot,
    projectSettings: async () => ({}),
  } as unknown as ExtensionHost
  // The panel saves every family it shows, carrying each field through: the user changed only the default's
  // thinking, but the fallback comes along, as specOf carries it.
  const payload: SaveFamilies = {
    families: {
      default: { model: 'faux/faux-1', thinking: 'high', color: 'emerald', fallback: 'local' },
      local: { model: 'faux/faux-2', color: 'teal' },
    },
    assign: {},
    unpin: [],
  }
  await saveFamilies(host, payload)
  // The save writes the project's layer with only its overrides; the fallback lives in the recent layer and must
  // survive the merge.
  const merged = await readFamilies(userHome, projectRoot)
  expect(merged.families.default).toMatchObject({ thinking: 'high', fallback: 'local' })
  expect(merged.families.local).toMatchObject({ model: 'faux/faux-2' })
})
