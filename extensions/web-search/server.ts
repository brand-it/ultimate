import { int, obj, opt, str } from '@earendil-works/pi-schema'
import { defineExtension, defineTool } from '@earendil-works/pi-durable'
import type { JsonObject } from '@earendil-works/pi-durable'
import type { ExtensionHost } from '../../server/extensions.ts'
import { readSettings, userSettingsPath } from '../../lib/settings.ts'
import { readOnly } from '../../lib/replay.ts'

const TIMEOUT_MS = 15_000
const MAX_OUTPUT_BYTES = 50 * 1024
const MAX_SNIPPET_CHARS = 300

type SearxngResult = {
  url?: unknown
  title?: unknown
  content?: unknown
  publishedDate?: unknown
}
type SearxngResponse = {
  results?: unknown
  answers?: unknown
  infoboxes?: unknown
}

type WebSearchHost = Pick<ExtensionHost, 'userHome' | 'projectSettings'>

export async function baseUrl(host: WebSearchHost): Promise<string | undefined> {
  const user: JsonObject = await readSettings(userSettingsPath(host.userHome)).catch(() => ({}))
  const project = await host.projectSettings()
  const value = Object.hasOwn(project, 'web-search') ? project['web-search'] : user['web-search']
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const base = value.baseUrl
  if (typeof base !== 'string') return undefined
  const trimmed = base.trim().replace(/\/+$/, '')
  return trimmed ? trimmed : undefined
}

const unsetText =
  'web_search is not configured: set "web-search": { "baseUrl": "http://host:8080" } in ~/.ultimate/settings.json or the project\'s .ultimate/settings.json.'

export default function webSearch(host: ExtensionHost) {
  return defineExtension({
    name: 'web-search',
    tools: [
      defineTool({
        name: 'web_search',
        ...readOnly,
        description:
          'Search the web with the local SearXNG metasearch instance (many engines at once). Returns ranked results with titles, URLs, publication dates and snippets. Use it to discover sources or find current information. SearXNG is keyword-oriented: a few keywords work better than full sentences. For a known URL, fetch it directly with curl instead. Output is limited to 50 KB.',
        parameters: obj({
          query: str({
            minLength: 1,
            maxLength: 500,
            description: 'What to search for, as keywords.',
          }),
          limit: opt(
            int({
              minimum: 1,
              maximum: 30,
              description: 'Maximum number of results. Defaults to 10.',
            }),
          ),
          categories: opt(
            str({
              description:
                'Optional SearXNG category, e.g. "general", "news", "it", "science", "files", "images", "videos".',
            }),
          ),
        }),
        async execute(args, api, context) {
          const endpoint = await baseUrl(host)
          if (!endpoint) {
            await api.details({ status: 'error', error: unsetText }, context)
            return { isError: true, output: [{ type: 'text', text: unsetText }] }
          }

          let url: URL
          try {
            url = new URL(`${endpoint}/search`)
          } catch {
            const text =
              `web_search's baseUrl "${endpoint}" is not a valid URL: ` +
              'set "web-search": { "baseUrl": "http://host:8080" } in ~/.ultimate/settings.json or the project\'s .ultimate/settings.json.'
            await api.details({ status: 'error', error: text }, context)
            return { isError: true, output: [{ type: 'text', text }] }
          }
          url.searchParams.set('q', args.query)
          url.searchParams.set('format', 'json')
          if (args.categories) url.searchParams.set('categories', args.categories)

          const signals = [AbortSignal.timeout(TIMEOUT_MS)]
          if (context.abortSignal) signals.push(context.abortSignal)
          const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]

          let response: Response
          try {
            response = await fetch(url, {
              signal,
              headers: { Accept: 'application/json' },
            })
          } catch (error) {
            const text = context.abortSignal?.aborted
              ? 'web_search was cancelled.'
              : `SearXNG at ${endpoint} did not respond (${
                  error instanceof Error ? error.message : String(error)
                }). Check that the SearXNG service is running on the NAS.`
            await api.details({ status: 'error', error: text }, context)
            return { isError: true, output: [{ type: 'text', text }] }
          }

          if (!response.ok) {
            const body = (await response.text().catch(() => '')).slice(0, 500)
            const text = `SearXNG returned HTTP ${response.status} for ${url.href}${
              body ? `: ${body}` : ''
            }.`
            await api.details(
              { status: 'error', error: text, httpStatus: response.status },
              context,
            )
            return { isError: true, output: [{ type: 'text', text }] }
          }

          let parsed: SearxngResponse
          try {
            parsed = (await response.json()) as SearxngResponse
          } catch {
            const text = `SearXNG returned a non-JSON response for ${url.href}. Is "json" enabled in its search formats?`
            await api.details({ status: 'error', error: text }, context)
            return { isError: true, output: [{ type: 'text', text }] }
          }
          if (!Array.isArray(parsed.results)) {
            const text = `SearXNG returned an unexpected response shape (no results array) for ${url.href}.`
            await api.details({ status: 'error', error: text }, context)
            return { isError: true, output: [{ type: 'text', text }] }
          }

          const limit = args.limit ?? 10
          const results = parsed.results.slice(0, limit).map((item, index) => {
            const result = item as SearxngResult
            return {
              index: index + 1,
              title: typeof result.title === 'string' ? result.title : 'Untitled',
              url: typeof result.url === 'string' ? result.url : '',
              publishedDate: typeof result.publishedDate === 'string' ? result.publishedDate : null,
              snippet:
                typeof result.content === 'string'
                  ? result.content.slice(0, MAX_SNIPPET_CHARS)
                  : '',
            }
          })

          const answers = Array.isArray(parsed.answers)
            ? parsed.answers.filter((answer): answer is string => typeof answer === 'string')
            : []
          const infoboxes = Array.isArray(parsed.infoboxes)
            ? parsed.infoboxes
                .map((item) => {
                  const infobox = item as { infobox?: unknown; title?: unknown }
                  return typeof infobox.infobox === 'string'
                    ? infobox.infobox
                    : typeof infobox.title === 'string'
                      ? infobox.title
                      : null
                })
                .filter((title): title is string => !!title)
            : []

          await api.details(
            {
              status: 'success',
              endpoint,
              query: args.query,
              count: results.length,
              results: results.map(({ title, url: resultUrl, publishedDate, snippet }) => ({
                title,
                url: resultUrl,
                publishedDate,
                snippet,
              })),
            },
            context,
          )

          const text =
            (answers.length
              ? `Answers:\n${answers.map((answer) => `- ${answer}`).join('\n')}\n\n`
              : '') +
            (infoboxes.length ? `Infoboxes: ${infoboxes.join(', ')}\n\n` : '') +
            `Found ${results.length} result${results.length === 1 ? '' : 's'} for: ${args.query}\n\n` +
            results
              .map(
                (result) =>
                  `${result.index}. ${result.title}\n   ${result.url}${
                    result.publishedDate ? `\n   Published: ${result.publishedDate}` : ''
                  }${result.snippet ? `\n   ${result.snippet}` : ''}`,
              )
              .join('\n\n')
          return { output: [{ type: 'text', text: text.slice(0, MAX_OUTPUT_BYTES) }] }
        },
      }),
    ],
  })
}
