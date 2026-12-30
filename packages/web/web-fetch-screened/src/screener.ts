/**
 * The HTTP client for the configured page-protection screener: it builds the decide-v2 request,
 * refuses any redirect, and turns every transport, status, envelope, model-digest or probability
 * failure into a {@link WebError}. No page text is returned from this module — only verdicts, and
 * a refusal when a verdict cannot be trusted.
 *
 * @module @deepseek-ai/dsh-web-fetch-screened/screener
 */

import { WebError } from '@deepseek-ai/dsh-web'
import { answerScore, buildDecideBatch, modelShaMatches, newFenceNonce, normalizeModelSha } from './screen.ts'
import type { DecideResponse, Screener } from './screen.ts'

/** One screener transport's resolved settings. */
export interface ScreenerSettings {
  /** The screener endpoint URL, validated by the plugin before the provider is built. */
  readonly url: string
  /** Optional bearer token sent to the screener. */
  readonly authToken: string
  /** Pinned model digest every answer must report, already lower-cased, or `undefined`. */
  readonly modelSha256?: string
  /** `User-Agent` header sent on every request. */
  readonly userAgent: string
}

/** The `fetch` shape this client uses; a composition may inject one. */
export type PageFetch = (url: string, init: RequestInit) => Promise<Response>

/**
 * Build the decide-v2 screener over one endpoint.
 *
 * @param settings - the endpoint, credentials, pinned digest and user agent.
 * @param fetchImpl - the request implementation; defaults to the global `fetch`, which carries the
 *   process-installed proxy transport.
 * @param signal - cancellation owned by the calling provider's deadline.
 * @returns a {@link Screener} for one batch of question texts.
 */
export function createScreener(settings: ScreenerSettings, fetchImpl: PageFetch = globalThis.fetch, signal?: AbortSignal): Screener {
  const expectedSha = normalizeModelSha(settings.modelSha256)
  return async (texts: readonly string[]): Promise<ReadonlyArray<number | null>> => {
    // A fresh nonce per batch, so no two batches share fence text.
    const payload = buildDecideBatch(texts, newFenceNonce())
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'accept': 'application/json',
      'user-agent': settings.userAgent,
    }
    if (settings.authToken.length > 0) headers['authorization'] = `Bearer ${settings.authToken}`

    let response: Response
    try {
      response = await fetchImpl(settings.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        // The caller's deadline owns cancellation: one operation, one lifecycle controller.
        ...signal !== undefined ? { signal } : {},
        // A screener that redirects is not the configured screener: following it would send page
        // text to an origin the deployment never approved.
        redirect: 'error',
      })
    } catch (error: unknown) {
      throw new WebError(`the page screener could not be reached: ${String(error)}`, 'WEB_SCREEN_PROVIDER_ERROR', { cause: error })
    }

    if (!response.ok) {
      throw new WebError(`the page screener answered HTTP ${response.status}`, 'WEB_SCREEN_PROVIDER_ERROR')
    }

    let parsed: unknown
    try {
      parsed = await response.json()
    } catch (error: unknown) {
      throw new WebError('the page screener returned unreadable JSON', 'WEB_SCREEN_PROVIDER_ERROR', { cause: error })
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new WebError('the page screener returned a non-object body', 'WEB_SCREEN_PROVIDER_ERROR')
    }
    const envelope = parsed as DecideResponse

    if (expectedSha !== undefined && !modelShaMatches(envelope.model_sha256, expectedSha)) {
      throw new WebError(
        `the page screener reported model_sha256 ${JSON.stringify(envelope.model_sha256 ?? null)}, not the pinned ${expectedSha}`,
        'WEB_SCREEN_PROVIDER_ERROR',
      )
    }
    if (envelope.provenance?.truncated === true) {
      throw new WebError('the page screener marked its response truncated', 'WEB_SCREEN_PROVIDER_ERROR')
    }
    const answers = envelope.answers
    if (!Array.isArray(answers) || answers.length !== texts.length) {
      throw new WebError('the page screener returned a malformed answer list', 'WEB_SCREEN_PROVIDER_ERROR')
    }

    return answers.map((answer, index) => {
      if (typeof answer !== 'object' || answer === null) {
        throw new WebError(`the page screener returned a malformed answer for unit ${index}`, 'WEB_SCREEN_PROVIDER_ERROR')
      }
      const id = (answer as { readonly id?: unknown }).id
      if (id !== undefined && id !== String(index)) {
        throw new WebError(`the page screener returned answers out of order at unit ${index}`, 'WEB_SCREEN_PROVIDER_ERROR')
      }
      if (envelope.provenance?.questions?.[index]?.truncated === true) {
        throw new WebError(`the page screener marked unit ${index} truncated`, 'WEB_SCREEN_PROVIDER_ERROR')
      }
      return answerScore(answer)
    })
  }
}
