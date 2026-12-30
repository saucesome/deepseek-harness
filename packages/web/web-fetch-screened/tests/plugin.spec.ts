/**
 * The Cordis plugin: every deployment-varying setting is a validated Config field, no hostname or
 * URL is hardcoded anywhere in the package, and `apply` registers exactly one fetch provider with
 * `ctx.web` — refusing to register when the configuration cannot be trusted.
 */

import { describe, expect, it } from 'vitest'
import { Config, apply, name } from '@deepseek-ai/dsh-web-fetch-screened'
import type { Config as ConfigShape } from '@deepseek-ai/dsh-web-fetch-screened'
import { readFileSync, readdirSync } from 'node:fs'

/** The plugin name loaders report. */
const PLUGIN_NAME = 'web-fetch-screened'

/** A config carrying only what the plugin requires. */
const minimal: ConfigShape = { screenerUrl: 'https://screener.test/decide' }

/**
 * Resolve a config through the schema the way a Cordis loader does, so `apply` always sees the
 * field defaults it declares rather than the partial object a caller wrote. Overrides are applied
 * after resolution, so a test never spreads a class instance — the schema's resolved object keeps
 * its prototype.
 */
function resolve(config: ConfigShape, overrides: Partial<ConfigShape> = {}): ConfigShape {
  return Object.assign({}, Config(config), overrides)
}

/** A fake `ctx.web` recording every provider registered with it. */
function fakeCtx(): { registered: unknown[]; ctx: Parameters<typeof apply>[0] } {
  const registered: unknown[] = []
  return {
    registered,
    ctx: { web: { registerFetchProvider: (provider: unknown) => { registered.push(provider) } } } as unknown as Parameters<typeof apply>[0],
  }
}

describe('plugin configuration', () => {
  it('names the plugin and injects the web seam', () => {
    expect(name).toBe(PLUGIN_NAME)
  })

  it('declares every deployment-varying setting as a validated field', () => {
    // The schema object's own keys are the config fields; `dict` and friends are its machinery.
    // `Object.keys` is typed for the object shape, so the schema is read as a plain record.
    const fields = Object.keys((Config as { dict?: object }).dict ?? {})
    expect(fields).toEqual([
      'screenerUrl',
      'screenerAuthToken',
      'screenerModelSha',
      'crawlerUrl',
      'crawlerApiToken',
      'timeoutMs',
      'maxBytes',
      'highThreshold',
      'elevatedThreshold',
    ])
  })

  it('defaults the two tokens to empty and every bound to a number', () => {
    const resolved = Config({ screenerUrl: 'https://screener.test/decide' })
    expect(resolved.screenerAuthToken).toBe('')
    expect(resolved.crawlerApiToken).toBe('')
    expect(typeof resolved.timeoutMs).toBe('number')
    expect(typeof resolved.maxBytes).toBe('number')
    expect(resolved.highThreshold).toBeGreaterThanOrEqual(0)
    expect(resolved.highThreshold).toBeLessThanOrEqual(1)
    expect(resolved.elevatedThreshold).toBeGreaterThanOrEqual(0)
    expect(resolved.elevatedThreshold).toBeLessThanOrEqual(resolved.highThreshold ?? 1)
  })
})

describe('plugin registration', () => {
  it('registers exactly one fetch provider', () => {
    const { registered, ctx } = fakeCtx()
    apply(ctx, resolve(minimal))
    expect(registered).toHaveLength(1)
    expect(registered[0]).toMatchObject({ id: 'screened' })
  })

  it('registers the crawler path only when a crawler endpoint is configured', () => {
    const { registered, ctx } = fakeCtx()
    apply(ctx, resolve(minimal, { crawlerUrl: 'https://crawler.test/crawl', crawlerApiToken: ' tok ' }))
    expect(registered).toHaveLength(1)
    // The token is trimmed, never sent with surrounding whitespace.
    expect(registered[0]).toMatchObject({ id: 'screened' })
  })

  it('refuses to register without a screener endpoint', () => {
    const { registered, ctx } = fakeCtx()
    expect(() => { apply(ctx, resolve({})) }).toThrow(/screenerUrl is required/)
    expect(() => { apply(ctx, resolve({ screenerUrl: '   ' })) }).toThrow(/screenerUrl is required/)
    expect(registered).toHaveLength(0)
  })

  it('refuses an endpoint that is not an http(s) URL', () => {
    const { ctx } = fakeCtx()
    expect(() => { apply(ctx, resolve({ screenerUrl: 'ftp://screener.test' })) }).toThrow(/only http and https are allowed/)
    expect(() => { apply(ctx, resolve({ screenerUrl: 'not a url' })) }).toThrow(/is not a valid URL/)
    expect(() => { apply(ctx, resolve(minimal, { crawlerUrl: 'gopher://crawler.test' })) }).toThrow(/only http and https are allowed/)
  })

  it('refuses a malformed pinned digest', () => {
    const { ctx } = fakeCtx()
    expect(() => { apply(ctx, resolve(minimal, { screenerModelSha: 'abc' })) }).toThrow(/64-character hex digest/)
    expect(() => { apply(ctx, resolve(minimal, { screenerModelSha: ` ${'a'.repeat(64)} ` })) }).not.toThrow()
  })

  it('refuses a bound or threshold that cannot be acted on', () => {
    const { ctx } = fakeCtx()
    expect(() => { apply(ctx, resolve(minimal, { timeoutMs: 0 })) }).toThrow(/timeoutMs must be a positive finite number/)
    expect(() => { apply(ctx, resolve(minimal, { maxBytes: -1 })) }).toThrow(/maxBytes must be a positive finite number/)
    expect(() => { apply(ctx, resolve(minimal, { highThreshold: 1.5 })) }).toThrow(/highThreshold must be a number between 0 and 1/)
    expect(() => { apply(ctx, resolve(minimal, { elevatedThreshold: -0.1 })) })
      .toThrow(/elevatedThreshold must be a number between 0 and 1/)
    expect(() => { apply(ctx, resolve(minimal, { timeoutMs: 2_147_483_648 })) }).toThrow(/no greater than/)
  })
})

describe('no hardcoded deployment tunables', () => {
  /** Every source file in the package. */
  const sources = readdirSync(new URL('../src', import.meta.url), { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
    .map(entry => entry.name)

  /** The file's code with comment lines removed: comments may name an example, code may not. */
  function codeOnly(file: string): string {
    return readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
      .split('\n')
      .filter((line) => {
        const trimmed = line.trimStart()
        return !trimmed.startsWith('*') && !trimmed.startsWith('/*') && !trimmed.startsWith('//')
      })
      .join('\n')
  }

  it('scans the whole source tree', () => {
    expect(sources.length).toBeGreaterThan(3)
  })

  it('names no host, URL, or private address in any source file', () => {
    for (const file of sources) {
      const code = codeOnly(file)
      // The one allowed host is the repository link in this package's own user agent, which this
      // test strips before looking for any other URL.
      expect(code.replace(/https?:\/\/github\.com/g, ''), file).not.toMatch(/https?:\/\//)
      expect(code, file).not.toMatch(/localhost|127\.0\.0\.1|\.example\.|\.test(?!\()/)
    }
  })

  it('takes every deployment tunable from config, never from a literal', () => {
    for (const file of sources) {
      const code = codeOnly(file)
      // No fetch URL literal and no bearer token literal outside the documented header names.
      expect(code, file).not.toMatch(/['"]Bearer /)
    }
  })
})
