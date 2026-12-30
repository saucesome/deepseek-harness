/**
 * The optional JS-rendering path for `web-fetch-screened`: read one page through a deployment's
 * configured crawler (a Crawl4AI-compatible `POST /crawl` endpoint) so a JavaScript-heavy page still
 * yields readable text. The crawler's answer is only ever handed to the same fail-closed screener —
 * this module returns text, never a verdict, and refuses loudly rather than yielding nothing.
 *
 * @module @deepseek-ai/dsh-web-fetch-screened/crawler
 */

import { WebError } from '@deepseek-ai/dsh-web'

/** The response fields one crawler result may carry its readable text under. */
const RESULT_TEXT_FIELDS = ['markdown', 'text', 'raw_text'] as const

/** One crawler transport's resolved settings. */
export interface CrawlerSettings {
  /** The crawler endpoint URL, validated by the plugin before the provider is built. */
  readonly url: string
  /** Optional bearer token sent to the crawler. */
  readonly apiToken: string
  /** Maximum UTF-8 bytes read per crawler result. */
  readonly maxBytes: number
  /** `User-Agent` header sent on every request. */
  readonly userAgent: string
}

/** The `fetch` shape this client uses; a composition may inject one. */
export type PageFetch = (url: string, init: RequestInit) => Promise<Response>

/** One rendered read: its text and whether the byte cap or the result cap cut it. */
export interface RenderedPage {
  /** The crawler's readable text, before screening. */
  readonly text: string
  /** True when any part of the crawler's answer was cut. */
  readonly truncated: boolean
}

/**
 * Pull the readable text out of one crawler result, accepting the plain string form and the common
 * `markdown`, `text`, and `raw_text` keys. A result carrying none yields the empty string: a
 * rendered page with no text is not a failure, it is a page with nothing to read.
 *
 * @param result - one entry of the crawler's `results[]`.
 * @returns the result's readable text, or the empty string.
 */
export function extractResultText(result: unknown): string {
  if (typeof result === 'string') return result
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return ''
  const record = result as Record<string, unknown>
  for (const field of RESULT_TEXT_FIELDS) {
    const value = record[field]
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return ''
}

/**
 * Pull readable text out of one crawler answer. Accepts the `{ results: [...] }` and
 * `{ success, results: [...] }` envelopes and a bare array; only the first `maxResults` results
 * count, and each is capped to `maxBytes` so one oversized entry cannot push the page past the
 * configured bound.
 *
 * @param data - the parsed crawler response body.
 * @param maxResults - maximum results to read.
 * @param maxBytes - maximum UTF-8 bytes per result.
 * @returns the joined text and whether anything was cut.
 */
export function extractCrawlerText(data: unknown, maxResults: number, maxBytes: number): RenderedPage {
  let results: readonly unknown[] | undefined
  if (Array.isArray(data)) {
    results = data
  } else if (typeof data === 'object' && data !== null) {
    const list = (data as Record<string, unknown>)['results']
    if (Array.isArray(list)) results = list
  }
  if (results === undefined) return { text: '', truncated: false }

  const accepted = results.slice(0, Math.max(0, maxResults))
  let truncated = results.length > accepted.length
  let text = ''
  for (const result of accepted) {
    const markdown = extractResultText(result)
    if (markdown.length === 0) continue
    const bytes = new TextEncoder().encode(markdown)
    if (bytes.byteLength > maxBytes) {
      text += `${text.length > 0 ? '\n\n' : ''}${new TextDecoder().decode(bytes.subarray(0, maxBytes))}`
      truncated = true
      continue
    }
    text += `${text.length > 0 ? '\n\n' : ''}${markdown}`
  }
  return { text: text.trim(), truncated }
}

/**
 * Read one page through the configured crawler. The target URL has already passed the provider's
 * URL policy; this client only enforces its own transport bounds and refusal rules.
 *
 * @param url - the validated page URL to render.
 * @param settings - the endpoint, credentials, result cap, and byte cap.
 * @param maxResults - maximum crawler results read before extraction.
 * @param fetchImpl - the request implementation; defaults to the global `fetch`.
 * @param signal - cancellation owned by the calling provider's deadline.
 * @returns the crawler's readable text and whether it was cut.
 */
export async function fetchRenderedPage(
  url: URL,
  settings: CrawlerSettings,
  maxResults: number,
  fetchImpl: PageFetch = globalThis.fetch,
  signal?: AbortSignal,
): Promise<RenderedPage> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'accept': 'application/json',
    'user-agent': settings.userAgent,
  }
  if (settings.apiToken.length > 0) headers['authorization'] = `Bearer ${settings.apiToken}`

  let response: Response
  try {
    response = await fetchImpl(settings.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ urls: [url.toString()] }),
      // The caller's deadline owns cancellation: one operation, one lifecycle controller.
      ...signal !== undefined ? { signal } : {},
      // The crawler is a deployment-configured endpoint: a redirect would forward the page URL
      // and any bearer token to an origin nobody approved.
      redirect: 'error',
    })
  } catch (error: unknown) {
    throw new WebError(`the page crawler could not be reached: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
  }

  if (!response.ok) {
    throw new WebError(`the page crawler answered HTTP ${response.status}`, 'WEB_PROVIDER_ERROR')
  }

  let data: unknown
  try {
    data = await response.json()
  } catch (error: unknown) {
    throw new WebError('the page crawler returned unreadable JSON', 'WEB_PROVIDER_ERROR', { cause: error })
  }
  return extractCrawlerText(data, maxResults, settings.maxBytes)
}
