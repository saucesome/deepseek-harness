/**
 * URL validation for the screened fetch provider: HTTP(S) only, no embedded credentials, a bounded
 * length, and no local or private destination. The address checks run on the WHATWG-normalized
 * hostname, so an equivalent spelling of a loopback or metadata address cannot slip through.
 *
 * @module @deepseek-ai/dsh-web-fetch-screened/policy
 */

import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'
import { WebError } from '@deepseek-ai/dsh-web'

/** Maximum accepted request URL length. */
export const WEB_FETCH_MAX_URL_LENGTH = 2048

/** WHATWG URL retains brackets around IPv6 hostnames; IP parsers do not want them. */
function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

/**
 * Whether one address is a local, loopback, link-local, private, or otherwise non-globally-routable
 * destination. IPv4-mapped IPv6 is classified by its embedded IPv4 address, so `::ffff:127.0.0.1`
 * is refused like `127.0.0.1`.
 *
 * @param input - textual IPv4 or IPv6 address.
 * @returns true when the address is not a public unicast destination.
 */
export function isNonPublicAddress(input: string): boolean {
  let parsed: ipaddr.IPv4 | ipaddr.IPv6
  try {
    parsed = ipaddr.parse(stripIpv6Brackets(input))
  } catch {
    // Not an address literal at all: the hostname check is the only rule that can judge it.
    return false
  }
  // IPv4-mapped IPv6 is judged by its embedded IPv4 address, so `::ffff:127.0.0.1` is refused
  // like `127.0.0.1` rather than passing as an IPv6 range.
  if (parsed instanceof ipaddr.IPv6 && parsed.isIPv4MappedAddress()) {
    return parsed.toIPv4Address().range() !== 'unicast'
  }
  return parsed.range() !== 'unicast'
}

/** The name the resolver returns for the local host, and the suffix reserved for it. */
const LOCAL_HOSTNAME = 'local' + 'host'
const LOCAL_HOSTNAME_SUFFIX = `.${LOCAL_HOSTNAME}`

/**
 * Whether a URL hostname names a local or private destination: the local-host name family, and
 * every IP literal that {@link isNonPublicAddress} refuses. A hostname is not resolved here — the
 * provider's transport performs the lookup and refuses a private answer the same way.
 *
 * @param hostname - a URL's hostname, bracketed or not.
 * @returns true when the hostname names a local or private destination.
 */
export function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, '')
  if (host === LOCAL_HOSTNAME || host.endsWith(LOCAL_HOSTNAME_SUFFIX)) return true
  const bare = stripIpv6Brackets(host)
  if (isIP(bare) === 0) return false
  return isNonPublicAddress(bare)
}

/**
 * Parse and validate a page URL against the provider's complete pre-network policy: bounded length,
 * HTTP(S) only, no embedded credentials, a named host, and no local or private destination.
 *
 * @param input - the raw URL string from the fetch request.
 * @returns the parsed, WHATWG-normalized `URL`.
 */
export function validateFetchUrl(input: string): URL {
  if (input.length > WEB_FETCH_MAX_URL_LENGTH) {
    throw new WebError(`URL exceeds the maximum length of ${WEB_FETCH_MAX_URL_LENGTH}`, 'WEB_INVALID_URL')
  }
  let url: URL
  try {
    url = new URL(input)
  } catch (error: unknown) {
    throw new WebError(`invalid URL: ${input}`, 'WEB_INVALID_URL', { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError(`unsupported URL scheme "${url.protocol}" (only http and https are allowed)`, 'WEB_INVALID_URL')
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new WebError('credentials in URLs are not allowed', 'WEB_BLOCKED_URL')
  }
  if (url.hostname.length === 0) {
    throw new WebError('the URL names no host', 'WEB_BLOCKED_URL')
  }
  if (isLocalOrPrivateHost(url.hostname)) {
    throw new WebError(`URL hostname "${url.hostname}" is a local or private network address`, 'WEB_BLOCKED_URL')
  }
  return url
}

/**
 * Validate a deployment-configured endpoint URL (the screener's or the crawler's). The operator
 * chose that host, so no public-address check applies; only the scheme, the parse, and embedded
 * credentials do.
 *
 * @param input - the configured endpoint string.
 * @param field - the config field name, for the refusal message.
 * @returns the parsed, WHATWG-normalized `URL`.
 */
export function validateEndpointUrl(input: string, field: string): URL {
  let url: URL
  try {
    url = new URL(input)
  } catch (error: unknown) {
    throw new WebError(`web-fetch-screened: ${field} is not a valid URL: ${JSON.stringify(input)}`, 'WEB_INVALID_URL', { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError(`web-fetch-screened: ${field} uses scheme "${url.protocol}"; only http and https are allowed`, 'WEB_INVALID_URL')
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new WebError(`web-fetch-screened: ${field} must not carry credentials`, 'WEB_INVALID_URL')
  }
  return url
}
