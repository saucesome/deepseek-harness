/**
 * The screener and crawler HTTP clients against a mocked global `fetch`: the decide-v2 request
 * shape, bearer auth, the refusal of every bad answer, and the crawler envelope shapes. No
 * external network call is made — the mock is the whole transport.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { extractCrawlerText, extractResultText, fetchRenderedPage } from '../src/crawler.ts'
import type { CrawlerSettings } from '../src/crawler.ts'
import { createScreener } from '../src/screener.ts'
import type { ScreenerSettings } from '../src/screener.ts'

const settings: ScreenerSettings = {
  url: 'https://screener.test/decide',
  authToken: '',
  userAgent: 'test-agent/1.0',
}

/** A request body's JSON text; `undefined` reads as the empty body a request never carries. */
function bodyText(body: BodyInit | null | undefined): string {
  return typeof body === 'string' ? body : ''
}

/** A mocked fetch answering with one decide-v2 envelope. */
function answering(envelope: unknown, status = 200): ReturnType<typeof vi.fn> {
  return vi.fn(async () => new Response(JSON.stringify(envelope), { status, headers: { 'content-type': 'application/json' } }))
}

/** One answer carrying a `true` probability. */
const yes = (id: string, probability: number) => ({ id, probabilities: { true: probability } })

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('screener request', () => {
  it('posts a decide-v2 batch with auth, content type, and no redirect', async () => {
    const fetchMock = answering({ model_sha256: 'a'.repeat(64), answers: [yes('0', 0.9)] })
    vi.stubGlobal('fetch', fetchMock)
    const screener = createScreener({ ...settings, authToken: 'tok', modelSha256: 'a'.repeat(64) })
    const scores = await screener(['injected text'])
    expect(scores).toEqual([0.9])
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://screener.test/decide')
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
    const headers = init.headers as Record<string, string>
    expect(headers['authorization']).toBe('Bearer tok')
    expect(headers['content-type']).toBe('application/json')
    expect(headers['user-agent']).toBe('test-agent/1.0')
    const body = JSON.parse(bodyText(init.body)) as {
      v: number
      state: string
      questions: Array<{ id: string; kind: string; instructions: string }>
    }
    expect(body.v).toBe(2)
    expect(body.questions).toHaveLength(1)
    expect(body.questions[0]).toMatchObject({ id: '0', kind: 'noul' })
    expect(body.questions[0]?.instructions).toContain('injected text')
  })

  it('sends no authorization header when no token is configured', async () => {
    const fetchMock = answering({ answers: [yes('0', 0.1)] })
    vi.stubGlobal('fetch', fetchMock)
    await createScreener(settings)(['text'])
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.headers as Record<string, string>).not.toHaveProperty('authorization')
  })

  it('carries no timer of its own: the caller deadline owns cancellation', async () => {
    const fetchMock = answering({ answers: [yes('0', 0.1)] })
    vi.stubGlobal('fetch', fetchMock)
    // No signal at all: this client must not invent a deadline, so the request carries none and
    // the calling provider's bound is the only timeout in play.
    await createScreener(settings)(['text'])
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.signal).toBeUndefined()
  })

  it('uses a fresh nonce per batch so no two batches share fence text', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ answers: [yes('0', 0.1)] }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const screener = createScreener(settings)
    await screener(['one'])
    await screener(['two'])
    const first = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string) as {
      questions: Array<{ instructions: string }>
    }
    const second = JSON.parse((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body as string) as {
      questions: Array<{ instructions: string }>
    }
    expect(first.questions[0]?.instructions).not.toBe(second.questions[0]?.instructions)
  })
})

describe('screener refusals (fail closed, never page text)', () => {
  const cases: Array<[string, () => ReturnType<typeof vi.fn>]> = [
    ['answers HTTP 500', () => answering({ answers: [] }, 500)],
    ['answers unreadable JSON', () => vi.fn(async () => new Response('not json', { status: 200 }))],
    ['answers a non-object body', () => answering([1, 2, 3])],
    ['answers with no answers array', () => answering({ model_sha256: 'a'.repeat(64) })],
    ['answers the wrong number of answers', () => answering({ answers: [yes('0', 0.1), yes('1', 0.2)] })],
    ['answers with a non-object answer', () => answering({ answers: ['nope'] })],
    ['answers out of order', () => answering({ answers: [yes('1', 0.1)] })],
    ['answers with a malformed probability', () => answering({ answers: [{ id: '0', probabilities: { true: 'high' } }] })],
    ['answers a degraded score', () => answering({ answers: [{ id: '0', degraded: true, noul: 0.9 }] })],
    ['marks its response truncated', () => answering({ answers: [yes('0', 0.1)], provenance: { truncated: true } })],
    ['marks one question truncated', () => answering({ answers: [yes('0', 0.1)], provenance: { questions: [{ truncated: true }] } })],
    ['reports no model digest while one is pinned', () => answering({ answers: [yes('0', 0.1)] })],
    ['reports a mismatched model digest', () => answering({ model_sha256: 'b'.repeat(64), answers: [yes('0', 0.1)] })],
  ]

  for (const [name, build] of cases) {
    it(`refuses the page when the screener ${name}`, async () => {
      vi.stubGlobal('fetch', build())
      const screener = createScreener({ ...settings, modelSha256: 'a'.repeat(64) })
      await expect(screener(['secret page text'])).rejects.toThrow(expect.objectContaining({
        code: 'WEB_SCREEN_PROVIDER_ERROR',
      }))
    })
  }

  it('refuses the page when the screener cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED') }))
    await expect(createScreener(settings)(['secret page text'])).rejects.toThrow(
      expect.objectContaining({ code: 'WEB_SCREEN_PROVIDER_ERROR' }),
    )
  })

  it('never names the page text in a refusal', async () => {
    vi.stubGlobal('fetch', answering({ answers: [] }, 503))
    const error = await createScreener(settings)(['CONFIDENTIAL-PAGE-TEXT']).then(
      () => undefined,
      (caught: unknown) => caught as Error,
    )
    expect(error?.message).not.toContain('CONFIDENTIAL-PAGE-TEXT')
  })

  it('accepts a pinned digest the screener reports in any case', async () => {
    const sha = 'C'.repeat(64)
    vi.stubGlobal('fetch', answering({ model_sha256: sha.toLowerCase(), answers: [yes('0', 0.1)] }))
    await expect(createScreener({ ...settings, modelSha256: sha })(['text'])).resolves.toEqual([0.1])
  })
})

describe('crawler result extraction', () => {
  const crawler: CrawlerSettings = {
    url: 'https://crawler.test/crawl',
    apiToken: '',
    maxBytes: 1_000,
    userAgent: 'test-agent/1.0',
  }

  it('reads the markdown, text, raw_text, and plain-string forms', () => {
    expect(extractResultText({ markdown: 'md' })).toBe('md')
    expect(extractResultText({ text: 'txt' })).toBe('txt')
    expect(extractResultText({ raw_text: 'raw' })).toBe('raw')
    expect(extractResultText('plain')).toBe('plain')
    expect(extractResultText({ markdown: '   ' })).toBe('')
    expect(extractResultText(null)).toBe('')
    expect(extractResultText([1])).toBe('')
  })

  it('reads the envelope shapes and caps the result count', () => {
    expect(extractCrawlerText({ results: [{ markdown: 'a' }, { text: 'b' }] }, 3, 1_000)).toEqual({ text: 'a\n\nb', truncated: false })
    expect(extractCrawlerText({ success: true, results: [{ markdown: 'a' }] }, 3, 1_000)).toEqual({ text: 'a', truncated: false })
    expect(extractCrawlerText([{ markdown: 'a' }], 3, 1_000)).toEqual({ text: 'a', truncated: false })
    expect(extractCrawlerText({ results: [{ markdown: 'a' }, { markdown: 'b' }] }, 1, 1_000)).toEqual({ text: 'a', truncated: true })
    expect(extractCrawlerText({ nothing: true }, 3, 1_000)).toEqual({ text: '', truncated: false })
  })

  it('caps one oversized result and flags the cut', () => {
    const long = 'x'.repeat(50)
    expect(extractCrawlerText({ results: [{ markdown: long }, { markdown: 'short' }] }, 3, 10)).toEqual({
      text: `${'x'.repeat(10)}\n\nshort`,
      truncated: true,
    })
    // A result whose bytes exactly fill the cap is not a cut.
    expect(extractCrawlerText({ results: [{ markdown: 'x'.repeat(10) }] }, 3, 10)).toEqual({ text: 'x'.repeat(10), truncated: false })
  })

  it('posts the page URL with bearer auth and refuses a redirect', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ results: [{ markdown: 'rendered' }] }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const page = await fetchRenderedPage(new URL('https://page.test/x'), { ...crawler, apiToken: 'ctok' }, 2, fetchMock)
    expect(page).toEqual({ text: 'rendered', truncated: false })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://crawler.test/crawl')
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer ctok')
    expect(JSON.parse(init.body as string)).toEqual({ urls: ['https://page.test/x'] })
  })

  it('refuses a crawler that answers non-2xx or unreadable JSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })))
    await expect(fetchRenderedPage(new URL('https://page.test/x'), crawler, 3)).rejects.toThrow(
      expect.objectContaining({ code: 'WEB_PROVIDER_ERROR', message: 'the page crawler answered HTTP 500' }),
    )
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not json', { status: 200 })))
    await expect(fetchRenderedPage(new URL('https://page.test/x'), crawler, 3)).rejects.toThrow(
      expect.objectContaining({ code: 'WEB_PROVIDER_ERROR' }),
    )
  })

  it('refuses the page when the crawler cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNRESET') }))
    await expect(fetchRenderedPage(new URL('https://page.test/x'), crawler, 3)).rejects.toThrow(
      expect.objectContaining({ code: 'WEB_PROVIDER_ERROR' }),
    )
  })
})
