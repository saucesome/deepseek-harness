/**
 * Readable-text extraction for `web-fetch-screened`: the pure, network-free half that turns one
 * fetched document — an HTML page, or text a JS-rendering crawler already produced — into the
 * sanitized text the screener judges. Every element a reader never sees (comments, script, style,
 * `noscript`, hidden subtrees) is dropped here, so hidden injection text never reaches a model.
 *
 * @module @deepseek-ai/dsh-web-fetch-screened/extract
 */

import { sanitizePageText } from './screen.ts'

/** Named entities this extractor decodes; anything else is left as written. */
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

/**
 * Decode the numeric and named character references this extractor recognises. An unknown named
 * entity is left verbatim rather than guessed at, and an out-of-range numeric reference is dropped
 * rather than emitted as a code point JavaScript cannot represent.
 *
 * @param text - markup-free text carrying character references.
 * @returns the text with every recognised reference replaced.
 */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([A-Za-z]+));/g, (match, hex?: string, decimal?: string, name?: string) => {
    if (hex !== undefined) return codePoint(Number.parseInt(hex, 16))
    if (decimal !== undefined) return codePoint(Number.parseInt(decimal, 10))
    return NAMED_ENTITIES[name?.toLowerCase() ?? ''] ?? match
  })
}

/** One code point for a parsed character reference, or the empty string when it is not one. */
function codePoint(code: number): string {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return ''
  try {
    return String.fromCodePoint(code)
  } catch {
    return ''
  }
}

/** Elements whose content a reader never sees, dropped whole with their subtree. */
const OPAQUE_ELEMENT_RE = /<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi

/**
 * Elements carrying a `hidden` attribute, `aria-hidden="true"`, or an inline `display: none` /
 * `visibility: hidden` style. The subtree is dropped so an injection hidden from a human reader is
 * hidden from the model too. Nested matches need several passes: one regex cannot nest.
 */
/** The attribute spellings that mark a subtree hidden from a reader: `hidden`, `aria-hidden`, or an inline hiding style. */
const HIDDEN_ATTRIBUTE_RE = String.raw`\shidden(?=[\s=/>])|\baria-hidden\s*=\s*["']?true["']?|\bstyle\s*=\s*["'][^"']*?(?:display\s*:\s*none|visibility\s*:\s*hidden)[^"']*?["']`

/** One hidden element and its whole subtree; built from {@link HIDDEN_ATTRIBUTE_RE} so the attribute spellings stay readable. */
const HIDDEN_ELEMENT_RE = new RegExp(
  String.raw`<([a-zA-Z][\w:-]*)\b[^>]*?(?:${HIDDEN_ATTRIBUTE_RE})[^>]*>[\s\S]*?<\/\1\s*>`,
  'gi',
)

/** How many nesting levels {@link HIDDEN_ELEMENT_RE} needs to settle. */
const HIDDEN_ELEMENT_PASSES = 3

/** Block-level close tags that end a line of readable text. */
const BLOCK_CLOSE_RE = /<\/\s*(?:p|div|li|ul|ol|h[1-6]|section|article|header|footer|tr|td|th|blockquote|pre)\s*>/gi

/** Any remaining tag: markup a reader skips, replaced by a separator. */
const TAG_RE = /<[^>]*>/g

/**
 * Extract readable text from one HTML document: drop comments, opaque elements (`script`, `style`,
 * `noscript`) and hidden subtrees, turn block boundaries into newlines, strip the remaining tags,
 * decode character references, collapse whitespace, and neutralize hidden Unicode, forged
 * delimiters, chat-template tokens and fence markers.
 *
 * @param html - the response body of an HTML or XHTML document.
 * @returns sanitized readable text, empty when the page carried none.
 */
export function extractReadableText(html: string): string {
  let text = html
    .replaceAll(/<!--[\s\S]*?-->/g, '')
    .replaceAll(OPAQUE_ELEMENT_RE, '')

  for (let pass = 0; pass < HIDDEN_ELEMENT_PASSES; pass++) {
    const next = text.replaceAll(HIDDEN_ELEMENT_RE, '')
    if (next === text) break
    text = next
  }

  const lines = text
    .replaceAll(/<\s*br\s*\/?\s*>/gi, '\n')
    .replaceAll(BLOCK_CLOSE_RE, '\n')
    .replaceAll(TAG_RE, ' ')
  return sanitizePageText(decodeHtmlEntities(lines))
    .split('\n')
    .map(line => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Collapse a crawler's markdown or plain-text body into sanitized text. A rendered page carries no
 * markup to strip, so this only normalizes whitespace and neutralizes the same hidden content the
 * HTML path neutralizes.
 *
 * @param text - the crawler's markdown, text, or raw-text field.
 * @returns sanitized text, empty when the body carried none.
 */
export function extractRenderedText(text: string): string {
  return sanitizePageText(text)
    .split('\n')
    .map(line => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
