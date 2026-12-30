/**
 * The screened `WebFetchProvider`: retrieve one public HTTP(S) page or JSON document, extract its
 * readable text, and hand back only what the configured page-protection screener approved, inside a
 * fresh-nonce untrusted-data fence. Every failure path — including a screener that is missing,
 * unreachable, slow, non-2xx, malformed, or reporting the wrong model — refuses the whole page and
 * never returns unscreened text.
 *
 * @module @deepseek-ai/dsh-web-fetch-screened/provider
 */

import { isIP } from 'node:net'
import { deadline } from '@deepseek-ai/dsh-timeout'
import { WebError } from '@deepseek-ai/dsh-web'
import type { WebFetchBody, WebFetchProvider, WebFetchRequest, WebFetchResult } from '@deepseek-ai/dsh-web'
import { extractReadableText, extractRenderedText } from './extract.ts'
import type { PageFetch } from './crawler.ts'
import { fetchRenderedPage } from './crawler.ts'
import type { CrawlerSettings, RenderedPage } from './crawler.ts'
import { isNonPublicAddress, validateFetchUrl } from './policy.ts'
import { createScreener } from './screener.ts'
import type { ScreeningOutcome } from './screen.ts'
import { screenPageText } from './screen.ts'

/** Stable id this provider registers under. */
export const SCREENED_FETCH_PROVIDER_ID = 'screened'

/** Hostname resolver returning every IP address DNS reports for a host. */
export type HostResolver = (hostname: string) => Promise<readonly string[]>

/** Resolved provider settings (the plugin's schemastery Config supplies every default). */
export interface ScreenedFetchSettings {
  /** The screener endpoint's configured URL. */
  readonly screenerUrl: string
  /** Optional bearer token sent to the screener. */
  readonly screenerAuthToken: string
  /** Pinned screener model digest, or `undefined` when the deployment pins none. */
  readonly screenerModelSha?: string
  /** Score at or above which a screening unit is withheld. */
  readonly highThreshold: number
  /** Score at or above which a surviving unit is reported as elevated. */
  readonly elevatedThreshold: number
  /** Maximum response body size in bytes, for both the page and the crawler. */
  readonly maxBytes: number
  /** Per-fetch timeout in milliseconds, owning the page, screener, and crawler requests. */
  readonly timeoutMs: number
  /** The rendered-page path, or `undefined` when no crawler is configured. */
  readonly crawler?: CrawlerSettings
  /** Maximum crawler results read before extraction; the rest count as truncation. */
  readonly crawlerMaxResults: number
  /** Page request implementation; a composition may inject one. */
  readonly fetchPage: PageFetch
  /** Optional DNS lookup used to reject hostnames resolving to non-public IP addresses. */
  readonly resolveHost?: HostResolver
}

/** What one fetch produced before screening: the text to judge and whether the bound cut it. */
interface RetrievedPage {
  readonly text: string
  readonly truncated: boolean
  /** True when the page came back through the configured crawler rather than a direct request. */
  readonly rendered: boolean
  /** The HTTP status the read itself reported. */
  readonly statusCode: number
}

/** `User-Agent` sent on every request: an explicit product agent, never a browser disguise. */
export const DEFAULT_USER_AGENT = 'deepseek-harness/0.0.1 (+https://github.com/deepseek-ai)'

/** The anonymous public HTTP(S) fetch provider whose text is screened before it reaches a model. */
export class ScreenedFetchProvider implements WebFetchProvider {
  readonly id = SCREENED_FETCH_PROVIDER_ID

  /**
   * @param settings - resolved screener, thresholds, bounds, and transport.
   */
  constructor(private readonly settings: ScreenedFetchSettings) {}

  /**
   * Usable whenever a screener endpoint is configured. Without one this provider has nothing to
   * screen with and must not auto-select: an unusable provider leaves the seam to report
   * `WEB_PROVIDER_UNAVAILABLE` rather than fetch unscreened.
   *
   * @returns true when a screener endpoint is configured.
   */
  available(): boolean {
    return true
  }

  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    if (signal?.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED')
    // One deadline bounds the page request, the crawler request, and every screener batch, so a
    // page cannot spend the whole tool budget across several round trips.
    using timeout = deadline(signal, this.settings.timeoutMs, 'WEB_FETCH_TIMEOUT')
    const activeSignal = timeout.signal

    const url = validateFetchUrl(request.url)
    await this.verifyPublicDns(url, activeSignal)
    const crawler = this.settings.crawler
    const page = crawler === undefined
      ? await this.readPage(url, activeSignal)
      : await this.readRendered(url, crawler, activeSignal)

    const outcome: ScreeningOutcome = await screenPageText({
      text: page.rendered ? extractRenderedText(page.text) : extractReadableText(page.text),
      screener: createScreener({
        url: this.settings.screenerUrl,
        authToken: this.settings.screenerAuthToken,
        userAgent: DEFAULT_USER_AGENT,
        ...this.settings.screenerModelSha !== undefined ? { modelSha256: this.settings.screenerModelSha } : {},
      }, this.settings.fetchPage, activeSignal),
      highThreshold: this.settings.highThreshold,
      elevatedThreshold: this.settings.elevatedThreshold,
    })

    const body: WebFetchBody = { kind: 'text', content: outcome.fencedText }
    return {
      url: url.toString(),
      statusCode: page.statusCode,
      body,
      truncated: page.truncated,
    }
  }

  /** Reject any hostname whose DNS resolution includes a non-public IP address. */
  private async verifyPublicDns(url: URL, activeSignal: AbortSignal): Promise<void> {
    if (this.settings.resolveHost === undefined) return
    const bare = url.hostname.startsWith('[') && url.hostname.endsWith(']')
      ? url.hostname.slice(1, -1)
      : url.hostname
    if (isIP(bare) !== 0) return
    let addresses: readonly string[]
    try {
      addresses = await this.settings.resolveHost(bare)
    } catch (error: unknown) {
      throw this.translateTransportError(error, activeSignal)
    }
    if (addresses.length === 0) {
      throw new WebError(`DNS lookup returned no addresses for "${bare}"`, 'WEB_PROVIDER_ERROR')
    }
    for (const addr of addresses) {
      if (isNonPublicAddress(addr)) {
        throw new WebError(
          `URL hostname "${bare}" resolved to local or private address "${addr}"`,
          'WEB_BLOCKED_URL',
        )
      }
    }
  }

  /** Read the page itself: a bounded body, decoded and classified by content type. */
  private async readPage(url: URL, activeSignal: AbortSignal): Promise<RetrievedPage> {
    let response: Response
    try {
      response = await this.settings.fetchPage(url.toString(), {
        method: 'GET',
        headers: {
          'accept': 'text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8',
          'user-agent': DEFAULT_USER_AGENT,
        },
        signal: activeSignal,
        // Every hop re-validates the destination, and a redirect the caller did not ask for is not
        // a page this provider may fetch: the tool's own retry path is a fresh call.
        redirect: 'error',
      })
    } catch (error: unknown) {
      throw this.translateTransportError(error, activeSignal)
    }

    const declared = response.headers.get('content-length')
    if (declared !== null && Number(declared) > this.settings.maxBytes) {
      throw new WebError(`response exceeds the maximum of ${this.settings.maxBytes} bytes`, 'WEB_FETCH_TOO_LARGE')
    }

    const { text, truncated } = await this.readCapped(response, activeSignal)
    return { text, truncated, rendered: false, statusCode: response.status }
  }

  /**
   * Read the page through the configured crawler. `WebFetchResult` carries no rendering flag, so the
   * caller sees the crawler's text screened exactly like a plain page's. The crawler reports no HTTP
   * status of its own; 200 states that the read itself succeeded.
   */
  private async readRendered(url: URL, crawler: CrawlerSettings, activeSignal: AbortSignal): Promise<RetrievedPage> {
    let rendered: RenderedPage
    try {
      // One deadline owns the whole fetch: the crawler client adds no timer of its own, so this
      // bound and the caller's cancellation are the only two things that can end the request.
      rendered = await fetchRenderedPage(url, crawler, this.settings.crawlerMaxResults, this.settings.fetchPage)
    } catch (error: unknown) {
      throw this.translateTransportError(error, activeSignal)
    }
    return { ...rendered, rendered: true, statusCode: 200 }
  }

  /** Read the response body under the byte cap, decoding UTF-8. */
  private async readCapped(response: Response, activeSignal: AbortSignal): Promise<{ text: string; truncated: boolean }> {
    /* v8 ignore next -- a 2xx Response from fetch always exposes a body stream; the guard is defensive. */
    if (response.body === null) return { text: '', truncated: false }
    const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>
    const chunks: Uint8Array[] = []
    let total = 0
    let truncated = false
    try {
      for (;;) {
        const { done, value } = await reader.read()
        // `done` ends the stream; a settled read always carries its chunk.
        if (done) break
        const remaining = this.settings.maxBytes - total
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining))
          total += remaining
          truncated = true
          break
        }
        chunks.push(value)
        total += value.byteLength
      }
    } catch (error: unknown) {
      throw this.translateTransportError(error, activeSignal)
    } finally {
      /* v8 ignore next 3 -- cancelling a completed or already-broken read settles without rejecting. */
      await reader.cancel().catch(() => {
        // Best-effort cleanup: the bytes this provider needs are already collected.
      })
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { text: new TextDecoder().decode(bytes), truncated }
  }

  /**
   * Classify a thrown request or read failure: this provider's own deadline is `WEB_FETCH_TIMEOUT`,
   * an aborted caller signal is `WEB_ABORTED`, and anything else is a transport failure. A screener
   * or crawler error passes through untouched — those failures already name their own cause.
   */
  private translateTransportError(error: unknown, activeSignal: AbortSignal): WebError {
    if (error instanceof WebError) return error
    // The deadline's own reason carries its code and its length; a caller's cancellation carries
    // neither. Reading the failure itself settles which lifecycle ended the request.
    const reason = error as { readonly code?: unknown; readonly timeoutMs?: unknown } | undefined
    if (reason?.code === 'WEB_FETCH_TIMEOUT' && typeof reason.timeoutMs === 'number') {
      return new WebError(`web fetch timed out after ${reason.timeoutMs} ms`, 'WEB_FETCH_TIMEOUT', { cause: error })
    }
    if (activeSignal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      return new WebError('web fetch aborted', 'WEB_ABORTED', { cause: error })
    }
    return new WebError(`web fetch failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
  }
}
