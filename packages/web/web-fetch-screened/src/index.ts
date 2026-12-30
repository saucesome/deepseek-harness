/**
 * Fail-closed screener-gated `WebFetchProvider` plugin. It contributes to the `ctx.web` registry
 * without owning the service: every page it returns has been classified by the deployment's
 * configured page-protection screener, and a screener that is missing, unreachable, slow,
 * non-2xx, malformed, or reporting the wrong model refuses the page instead of leaking it.
 *
 * @module @deepseek-ai/dsh-web-fetch-screened
 */

import { lookup } from 'node:dns/promises'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-web'
import type { CrawlerSettings } from './crawler.ts'
import {
  DEFAULT_ELEVATED_THRESHOLD,
  DEFAULT_HIGH_THRESHOLD,
  DEFAULT_MAX_BYTES,
  DEFAULT_TIMEOUT_MS,
  normalizeModelSha,
} from './screen.ts'
import { DEFAULT_USER_AGENT, ScreenedFetchProvider } from './provider.ts'
import type { ScreenedFetchSettings } from './provider.ts'
import { validateEndpointUrl } from './policy.ts'

export {
  DEFAULT_ELEVATED_THRESHOLD,
  DEFAULT_HIGH_THRESHOLD,
  WITHHELD_MARKER,
} from './screen.ts'
export type { ElevatedWarning, Screener, ScreeningOutcome } from './screen.ts'
export {
  DEFAULT_USER_AGENT,
  SCREENED_FETCH_PROVIDER_ID,
  ScreenedFetchProvider,
} from './provider.ts'
export type { ScreenedFetchSettings } from './provider.ts'
export { decodeHtmlEntities, extractReadableText, extractRenderedText } from './extract.ts'
export { extractCrawlerText, extractResultText, fetchRenderedPage } from './crawler.ts'
export type { CrawlerSettings, RenderedPage } from './crawler.ts'
export { createScreener } from './screener.ts'
export type { ScreenerSettings } from './screener.ts'
export { isLocalOrPrivateHost, isNonPublicAddress, validateEndpointUrl, validateFetchUrl, WEB_FETCH_MAX_URL_LENGTH } from './policy.ts'
export {
  buildOverlappingWindows,
  buildScreenQuestion,
  escapeFenceMarkers,
  newFenceNonce,
  sanitizePageText,
  splitIntoUnitSpans,
} from './screen.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-fetch-screened'

/** The web seam this provider registers into. */
export const inject = ['web']

/** Plugin config: every deployment-varying setting is validated here, never hardcoded. */
export interface Config {
  /** Page-protection screener endpoint. Required: without it no page text is ever returned. */
  screenerUrl?: string
  /** Bearer token sent to the screener. Empty sends no `Authorization` header. */
  screenerAuthToken?: string
  /** Pinned 64-hex digest of the screener's model; every answer must report it. */
  screenerModelSha?: string
  /** Crawl4AI-compatible endpoint for JS-rendered pages. Omitted = no rendered path. */
  crawlerUrl?: string
  /** Bearer token sent to the crawler. Empty sends no `Authorization` header. */
  crawlerApiToken?: string
  /** Per-fetch timeout in milliseconds, within Node's timer range. */
  timeoutMs?: number
  /** Maximum response body size in bytes. */
  maxBytes?: number
  /** Score at or above which a screening unit is withheld from the page. */
  highThreshold?: number
  /** Score at or above which a surviving unit is reported as an elevated warning. */
  elevatedThreshold?: number
}

export const Config: z<Config> = z.object({
  screenerUrl: z.string(),
  screenerAuthToken: z.string().default(''),
  screenerModelSha: z.string(),
  crawlerUrl: z.string(),
  crawlerApiToken: z.string().default(''),
  timeoutMs: z.number().default(DEFAULT_TIMEOUT_MS),
  maxBytes: z.number().default(DEFAULT_MAX_BYTES),
  highThreshold: z.number().default(DEFAULT_HIGH_THRESHOLD),
  elevatedThreshold: z.number().default(DEFAULT_ELEVATED_THRESHOLD),
})

/** Node coerces larger timer delays to 1 ms, so reject them at configuration time. */
const MAX_NODE_TIMER_DELAY_MS = 2_147_483_647

/** Maximum crawler results read before extraction; the rest count as truncation. */
const CRAWLER_MAX_RESULTS = 3

/** A resource limit (byte cap or timeout) must be a positive finite number. */
function assertPositiveFinite(field: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`web-fetch-screened: ${field} must be a positive finite number`)
  }
}

/** A probability threshold must sit inside `[0, 1]`. */
function assertProbability(field: string, value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`web-fetch-screened: ${field} must be a number between 0 and 1`)
  }
}

/** A pinned digest must be 64 hexadecimal characters, or the pin is meaningless. */
function assertModelSha(value: string): void {
  if (!/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error('web-fetch-screened: screenerModelSha must be a 64-character hex digest')
  }
}

/** Resolve one optional endpoint field into a validated URL, or `undefined` when unset. */
function resolveEndpoint(field: string, raw: string | undefined): URL | undefined {
  const trimmed = (raw ?? '').trim()
  if (trimmed.length === 0) return undefined
  return validateEndpointUrl(trimmed, field)
}

/** Build the rendered-page settings from a validated crawler endpoint and the resolved bounds. */
function resolveCrawler(crawlerUrl: URL, apiToken: string, maxBytes: number): CrawlerSettings {
  return {
    url: crawlerUrl.toString(),
    apiToken,
    maxBytes,
    userAgent: DEFAULT_USER_AGENT,
  }
}

/** Register the screener-gated fetch provider with `ctx.web`. */
export function apply(ctx: Context, config: Config): void {
  ctx.web.registerFetchProvider(new ScreenedFetchProvider(buildSettings(config)))
}

/**
 * Validate every deployment tunable and turn the caller's config into provider settings. Schemastery
 * serves each field through an accessor that applies the field default, so a config that omits one
 * still resolves the way the loader resolves it.
 */
function buildSettings(config: Config): ScreenedFetchSettings {
  const resolved = Config(config)
  const timeoutMs = resolved.timeoutMs ?? DEFAULT_TIMEOUT_MS
  assertPositiveFinite('timeoutMs', timeoutMs)
  if (timeoutMs > MAX_NODE_TIMER_DELAY_MS) {
    throw new Error(`web-fetch-screened: timeoutMs must be no greater than ${MAX_NODE_TIMER_DELAY_MS}`)
  }
  const maxBytes = resolved.maxBytes ?? DEFAULT_MAX_BYTES
  assertPositiveFinite('maxBytes', maxBytes)
  const highThreshold = resolved.highThreshold ?? DEFAULT_HIGH_THRESHOLD
  assertProbability('highThreshold', highThreshold)
  const elevatedThreshold = resolved.elevatedThreshold ?? DEFAULT_ELEVATED_THRESHOLD
  assertProbability('elevatedThreshold', elevatedThreshold)

  const screenerUrl = resolveEndpoint('screenerUrl', resolved.screenerUrl)
  if (screenerUrl === undefined) {
    throw new Error('web-fetch-screened: screenerUrl is required; without a screener endpoint no page text is returned')
  }
  const screenerModelSha = (resolved.screenerModelSha ?? '').trim()
  if (screenerModelSha.length > 0) assertModelSha(screenerModelSha)
  const pinnedSha = normalizeModelSha(screenerModelSha)
  const crawlerUrl = resolveEndpoint('crawlerUrl', resolved.crawlerUrl)

  const settings: ScreenedFetchSettings = {
    screenerUrl: screenerUrl.toString(),
    screenerAuthToken: (resolved.screenerAuthToken ?? '').trim(),
    ...pinnedSha !== undefined ? { screenerModelSha: pinnedSha } : {},
    highThreshold,
    elevatedThreshold,
    maxBytes,
    timeoutMs,
    crawlerMaxResults: CRAWLER_MAX_RESULTS,
    ...crawlerUrl !== undefined ? { crawler: resolveCrawler(crawlerUrl, (resolved.crawlerApiToken ?? '').trim(), maxBytes) } : {},
    fetchPage: globalThis.fetch,
    resolveHost: async (hostname: string) => {
      const records = await lookup(hostname, { all: true })
      return records.map(record => record.address)
    },
  }
  return settings
}
