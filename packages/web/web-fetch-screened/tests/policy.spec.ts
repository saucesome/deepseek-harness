/**
 * URL policy: HTTP(S) only, no embedded credentials, a bounded length, and no local or private
 * destination — checked on the WHATWG-normalized hostname, so an equivalent spelling of a loopback
 * or metadata address is refused too. Endpoint validation is the operator's own host, so it checks
 * the scheme and the parse but not the address.
 */

import { describe, expect, it } from 'vitest'
import {
  isLocalOrPrivateHost,
  isNonPublicAddress,
  validateEndpointUrl,
  validateFetchUrl,
  WEB_FETCH_MAX_URL_LENGTH,
} from '../src/policy.ts'

/** The refusal code a URL policy check must raise. */
const code = (input: string): string => {
  try {
    validateFetchUrl(input)
    return 'accepted'
  } catch (error: unknown) {
    return (error as { code?: string }).code ?? 'unknown'
  }
}

describe('page URL policy', () => {
  it('accepts a public http(s) URL and normalizes it', () => {
    expect(validateFetchUrl('https://example.com/Path?x=1').href).toBe('https://example.com/Path?x=1')
    expect(validateFetchUrl('http://example.com').protocol).toBe('http:')
  })

  it('refuses a non-http scheme, embedded credentials, an empty host, and an over-long URL', () => {
    expect(code('ftp://example.com/x')).toBe('WEB_INVALID_URL')
    expect(code('file:///etc/passwd')).toBe('WEB_INVALID_URL')
    expect(code('https://user:pass@example.com/')).toBe('WEB_BLOCKED_URL')
    expect(code('not a url')).toBe('WEB_INVALID_URL')
    const prefix = 'https://example.com/'
    const exact = `${prefix}${'a'.repeat(WEB_FETCH_MAX_URL_LENGTH - prefix.length)}`
    expect(validateFetchUrl(exact).href).toBe(exact)
    expect(code(`${exact}a`)).toBe('WEB_INVALID_URL')
  })

  it('refuses loopback, private, link-local, and reserved literals after normalization', () => {
    for (const host of [
      'localhost',
      'localhost.',
      'sub.localhost',
      'sub.localhost.',
      '127.0.0.1',
      '127.1.2.3',
      '10.1.2.3',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '[::1]',
      '[::]',
      '[fe80::1]',
      '[fd12::1]',
      '[ff02::1]',
      '[::ffff:127.0.0.1]',
      '127.1',
    ]) {
      expect(code(`https://${host}/x`), host).toBe('WEB_BLOCKED_URL')
    }
  })

  it('accepts a public address and refuses the private ranges the address helper names', () => {
    expect(validateFetchUrl('https://8.8.8.8/x').hostname).toBe('8.8.8.8')
    expect(validateFetchUrl('https://[2001:4860:4860::8888]/x').hostname).toBe('[2001:4860:4860::8888]')
    expect(isNonPublicAddress('8.8.8.8')).toBe(false)
    expect(isNonPublicAddress('127.0.0.1')).toBe(true)
    expect(isNonPublicAddress('::ffff:10.0.0.1')).toBe(true)
    expect(isNonPublicAddress('not-an-address')).toBe(false)
  })

  it('classifies hostnames by name and by literal', () => {
    expect(isLocalOrPrivateHost('LOCALHOST')).toBe(true)
    expect(isLocalOrPrivateHost('example.com')).toBe(false)
    expect(isLocalOrPrivateHost('[::1]')).toBe(true)
    expect(isLocalOrPrivateHost('8.8.8.8')).toBe(false)
  })
})

describe('endpoint URL policy', () => {
  it('accepts an operator-configured http(s) endpoint, private host included', () => {
    expect(validateEndpointUrl('http://127.0.0.1:8080/decide', 'screenerUrl').href).toBe('http://127.0.0.1:8080/decide')
    expect(validateEndpointUrl('https://screener.test/x', 'crawlerUrl').protocol).toBe('https:')
  })

  it('refuses a non-http scheme, an unparseable endpoint, and embedded credentials', () => {
    expect(() => validateEndpointUrl('ftp://screener.test', 'screenerUrl')).toThrow(
      expect.objectContaining({ code: 'WEB_INVALID_URL' }),
    )
    expect(() => validateEndpointUrl('nonsense', 'crawlerUrl')).toThrow(
      expect.objectContaining({ code: 'WEB_INVALID_URL' }),
    )
    expect(() => validateEndpointUrl('https://u:«redacted»', 'screenerUrl')).toThrow(
      expect.objectContaining({ code: 'WEB_INVALID_URL' }),
    )
  })
})
