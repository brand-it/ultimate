import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { JsonObject, ToolExecutionResult, ToolPark } from '@earendil-works/pi-durable'
import { expect, it, vi } from 'vitest'
import type { ExtensionHost } from '../../../server/extensions.ts'
import { temp } from '../../../test/helpers.ts'
import webSearch, { baseUrl } from '../server.ts'

const host = (userHome: string, project: JsonObject = {}) =>
  ({ userHome, projectSettings: async () => project }) as unknown as ExtensionHost

async function userFile(userHome: string, settings: Record<string, unknown>) {
  await mkdir(join(userHome, '.ultimate'), { recursive: true })
  await writeFile(join(userHome, '.ultimate/settings.json'), JSON.stringify(settings))
}

function detailsRecorder() {
  const details: unknown[] = []
  const api = { details: async (value: unknown) => void details.push(value) } as never
  return { details, api }
}

const textOf = (result: ToolExecutionResult | ToolPark) =>
  (result.output![0] as { text: string }).text
const tool = (userHome: string, project: JsonObject = {}) =>
  webSearch(host(userHome, project)).tools![0]

it('resolves web-search.baseUrl: project over user, invalid shapes to undefined', async () => {
  const userHome = await temp()
  await userFile(userHome, { 'web-search': { baseUrl: 'http://user:8080' } })
  const resolve = (project: JsonObject) => baseUrl(host(userHome, project))
  expect(await resolve({})).toBe('http://user:8080')
  expect(await resolve({ 'web-search': { baseUrl: 'http://project:8080' } })).toBe(
    'http://project:8080',
  )
  expect(await resolve({ 'web-search': { baseUrl: 'http://project:8080/' } })).toBe(
    'http://project:8080',
  )
  expect(await resolve({ 'web-search': 'nope' })).toBeUndefined()
  expect(await resolve({ 'web-search': {} })).toBeUndefined()
  expect(await resolve({ 'web-search': { baseUrl: 42 } })).toBeUndefined()
  expect(await resolve({ 'web-search': { baseUrl: '   ' } })).toBeUndefined()
  await userFile(userHome, {})
  expect(await resolve({})).toBeUndefined()
})

it('errors with the setting guidance and makes no fetch call when unset', async () => {
  const fetchMock = vi.fn<typeof globalThis.fetch>()
  vi.stubGlobal('fetch', fetchMock)
  try {
    const { details, api } = detailsRecorder()
    const result = await tool(await temp()).execute({ query: 'ultimate' }, api, BACKGROUND_CONTEXT)
    const text = textOf(result)
    expect(text).toBe(
      'web_search is not configured: set "web-search": { "baseUrl": "http://host:8080" } in ~/.ultimate/settings.json or the project\'s .ultimate/settings.json.',
    )
    expect(result.isError).toBe(true)
    expect(details).toEqual([{ status: 'error', error: text }])
    expect(fetchMock).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('errors with a valid-URL hint when the baseUrl is set but not a valid URL', async () => {
  const fetchMock = vi.fn<typeof globalThis.fetch>()
  vi.stubGlobal('fetch', fetchMock)
  try {
    const userHome = await temp()
    await userFile(userHome, { 'web-search': { baseUrl: '192.168.50.123:8080' } })
    const { details, api } = detailsRecorder()
    const result = await tool(userHome).execute({ query: 'q' }, api, BACKGROUND_CONTEXT)
    const text = textOf(result)
    expect(text).toBe(
      `web_search's baseUrl "192.168.50.123:8080" is not a valid URL: set "web-search": { "baseUrl": "http://host:8080" } in ~/.ultimate/settings.json or the project's .ultimate/settings.json.`,
    )
    expect(result.isError).toBe(true)
    expect(details).toEqual([{ status: 'error', error: text }])
    expect(fetchMock).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('formats answers, infoboxes and results, honours limit, truncates snippets', async () => {
  const userHome = await temp()
  await userFile(userHome, { 'web-search': { baseUrl: 'http://192.168.50.123:8080' } })
  const body = {
    answers: ['an answer', 42],
    infoboxes: [{ infobox: 'Infobox A' }, { title: 'Infobox B' }, {}],
    results: [
      {
        url: 'https://a.example/first',
        title: 'First',
        content: 'a'.repeat(400),
        publishedDate: '2026-01-02',
      },
      { url: 'https://b.example/second', title: 'Second', content: 'short' },
      { url: 'https://c.example/third' },
    ],
  }
  const urls: URL[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL) => {
      urls.push(url)
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }),
  )
  try {
    const t = tool(userHome)
    const { details, api } = detailsRecorder()
    const result = await t.execute(
      { query: 'ultimate searxng', categories: 'news' },
      api,
      BACKGROUND_CONTEXT,
    )
    expect(result.isError).toBeUndefined()
    expect(urls[0].href).toBe(
      'http://192.168.50.123:8080/search?q=ultimate+searxng&format=json&categories=news',
    )
    expect(textOf(result)).toBe(
      [
        'Answers:',
        '- an answer',
        '',
        'Infoboxes: Infobox A, Infobox B',
        '',
        'Found 3 results for: ultimate searxng',
        '',
        '1. First',
        '   https://a.example/first',
        '   Published: 2026-01-02',
        `   ${'a'.repeat(300)}`,
        '',
        '2. Second',
        '   https://b.example/second',
        '   short',
        '',
        '3. Untitled',
        '   https://c.example/third',
      ].join('\n'),
    )
    expect(details).toEqual([
      {
        status: 'success',
        endpoint: 'http://192.168.50.123:8080',
        query: 'ultimate searxng',
        count: 3,
        results: [
          {
            title: 'First',
            url: 'https://a.example/first',
            publishedDate: '2026-01-02',
            snippet: 'a'.repeat(300),
          },
          {
            title: 'Second',
            url: 'https://b.example/second',
            publishedDate: null,
            snippet: 'short',
          },
          { title: 'Untitled', url: 'https://c.example/third', publishedDate: null, snippet: '' },
        ],
      },
    ])
    // A limit smaller than the results slices them; without categories the URL omits it.
    const limited = await t.execute(
      { query: 'ultimate searxng', limit: 2 },
      api,
      BACKGROUND_CONTEXT,
    )
    expect(textOf(limited)).toContain('Found 2 results for: ultimate searxng')
    expect(textOf(limited)).not.toContain('3. ')
    expect(urls[1].searchParams.get('categories')).toBeNull()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('reports each failure branch: fetch error, HTTP error, non-JSON, no results, cancellation', async () => {
  const userHome = await temp()
  await userFile(userHome, { 'web-search': { baseUrl: 'http://192.168.50.123:8080' } })
  const t = tool(userHome)
  const run = async (fetchImpl: unknown, context = BACKGROUND_CONTEXT) => {
    vi.stubGlobal('fetch', fetchImpl)
    try {
      const { details, api } = detailsRecorder()
      const result = await t.execute({ query: 'q' }, api, context)
      return { result, text: textOf(result), details }
    } finally {
      vi.unstubAllGlobals()
    }
  }

  const down = await run(async () => {
    throw new Error('fetch failed')
  })
  expect(down.text).toBe(
    'SearXNG at http://192.168.50.123:8080 did not respond (fetch failed). Check that the SearXNG service is running on the NAS.',
  )
  expect(down.details).toEqual([{ status: 'error', error: down.text }])

  const http = await run(async () => new Response('bad gateway here', { status: 502 }))
  expect(http.text).toBe(
    'SearXNG returned HTTP 502 for http://192.168.50.123:8080/search?q=q&format=json: bad gateway here.',
  )
  expect(http.details).toEqual([{ status: 'error', error: http.text, httpStatus: 502 }])

  const notJson = await run(async () => new Response('<html></html>', { status: 200 }))
  expect(notJson.text).toBe(
    'SearXNG returned a non-JSON response for http://192.168.50.123:8080/search?q=q&format=json. Is "json" enabled in its search formats?',
  )

  const noResults = await run(
    async () => new Response(JSON.stringify({ answers: [] }), { status: 200 }),
  )
  expect(noResults.text).toBe(
    'SearXNG returned an unexpected response shape (no results array) for http://192.168.50.123:8080/search?q=q&format=json.',
  )

  const controller = new AbortController()
  controller.abort()
  const cancelled = await run(
    async (_url: URL, init: { signal?: AbortSignal }) => {
      if (init.signal?.aborted) throw new Error('aborted')
      return new Response('{}')
    },
    withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
  )
  expect(cancelled.text).toBe('web_search was cancelled.')
})
