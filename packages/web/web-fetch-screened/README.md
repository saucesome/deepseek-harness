---
description: "The fail-closed, screener-gated HTTP(S) fetch backend for ctx.web: how deployments mount page-protection screening so no page text reaches a model unscreened."
kind: "package-reference"
---

# @deepseek-ai/dsh-web-fetch-screened

English | [中文](README.zh.md)

## Summary

With `dsh-web-fetch-screened`, the harness fetches a public HTTP(S) page through the web service (`ctx.web`), classifies every unit of its readable text with your own page-protection screener, and returns only what that screener approved inside a fresh-nonce untrusted-data fence. Choose it when a deployment must not hand an unvetted page to a model: injection text is withheld, hidden markup never reaches the model, and a screener that is missing, unreachable, slow, non-2xx, malformed, or reporting the wrong model refuses the page instead. The cost is a second round trip per fetch and a screener endpoint you must configure.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the provider in a composition that already loads the web service and point it at your screener; it registers as the `screened` fetch provider, so `ctx.web.fetch()` resolves it automatically when it is the only usable fetch backend — or pin it with `fetchProvider: screened`.

### When to choose it

Choose this backend when a deployment treats fetched pages as untrusted input and has a page-protection screener it can call: every paragraph is scored, injected units are withheld, and the survivors are fenced so a model can tell page data from instructions. Avoid it when no screener endpoint is available — without one the provider refuses every page rather than returning it unscreened, and `dsh-web-fetch-http` is the backend for bounded retrieval without screening.

### Minimal configuration

Load the web service and the provider; `screenerUrl` is required and every other field validates at plugin construction, so an unusable value fails loudly instead of building a provider that cannot screen.

```yaml
- name: '@deepseek-ai/dsh-web'
- name: '@deepseek-ai/dsh-web-fetch-screened'
  screenerUrl: 'https://your-screener.example/decide'
```

| Field | Default | Meaning |
|---|---|---|
| `screenerUrl` | required | Page-protection screener endpoint; without it no page text is returned |
| `screenerAuthToken` | `''` | Bearer token sent to the screener; empty sends no `Authorization` header |
| `screenerModelSha` | unset | Pinned 64-hex digest of the screener's model; every answer must report it |
| `crawlerUrl` | unset | Crawl4AI-compatible endpoint for JS-rendered pages; unset means no rendered path |
| `crawlerApiToken` | `''` | Bearer token sent to the crawler; empty sends no `Authorization` header |
| `timeoutMs` | `30000` | Per-fetch timeout covering the page, the screener, and the crawler |
| `maxBytes` | `1000000` | Maximum response body size in bytes, for the page and each crawler result |
| `highThreshold` | `0.5` | Score at or above which a screening unit is withheld from the page (deployments using calibrated `screen_v4` gates should set `0.05`) |
| `elevatedThreshold` | `0.05` | Score at or above which a surviving unit is reported as an elevated warning |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-web-fetch-screened) is the exhaustive source for every accepted field and its JSDoc.

### What a fetch returns

A successful call yields a `WebFetchResult` whose body is `text`: the page's readable text with every withheld unit replaced by `[withheld:screen]`, wrapped in a `«untrusted-web-<nonce>» … «untrusted-web-<nonce>»` fence whose nonce is fresh per fetch. A non-2xx page is still a result — the status code is part of the fetched resource state — and `WebError` is reserved for a failure to retrieve the page or to screen it safely.

```text
const page = await ctx.web.fetch({ url: 'https://example.com' })
// page.body.kind === 'text'
// page.body.content: fenced, screened, withheld units replaced
```

### Failures and recovery

A screening or transport failure throws `WebError` with a machine-routable code: `WEB_INVALID_URL`, `WEB_BLOCKED_URL`, `WEB_FETCH_TOO_LARGE`, `WEB_FETCH_TIMEOUT`, `WEB_ABORTED`, `WEB_PROVIDER_ERROR`, or `WEB_SCREEN_PROVIDER_ERROR`. No failure path returns page text: an unreachable, slow, non-2xx, malformed, or model-mismatched screener refuses the whole page, and the model-facing `web_fetch` tool surfaces the failure text to the model under its own error wrapper.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the provider; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The package is built on one separation and one refusal rule:

- **Retrieval vs. judgement.** This provider owns URL validation, transport, byte caps, readable-text extraction, hidden-content removal, and the fence; your screener owns the verdict on each unit of text. A unit scoring at or above `highThreshold` is withheld, and the units an overlapping window joins are withheld together so a payload split across blank lines cannot slip through.
- **Fail closed by construction.** Every path that cannot produce a trusted verdict — a missing endpoint, a connection failure, a deadline, a non-2xx answer, unreadable JSON, a degraded or out-of-range probability, a missing or mismatched `model_sha256` — throws. There is no code path that returns page text the screener did not approve.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: config schema, limit validation, provider registration |
| [`src/provider.ts`](src/provider.ts) | The `ScreenedFetchProvider`: one deadline, bounded reads, extraction, screening, fencing |
| [`src/screen.ts`](src/screen.ts) | Extraction sanitization, unit spans, overlapping windows, decide-v2 shapes, the fence |
| [`src/screener.ts`](src/screener.ts) | The screener HTTP client and every refusal of an untrusted verdict |
| [`src/crawler.ts`](src/crawler.ts) | The optional JS-rendering path and its envelope extraction |
| [`src/policy.ts`](src/policy.ts) | Page-URL and endpoint-URL validation, local/private address refusal |
| — | No runtime invariant companion is published; this package exposes no independent event sequence or mutable data relation beyond contracts enforced at its owning seam. |

### Read path

A fetch validates the URL, reads the page (or asks the configured crawler to render it) under the byte cap with one deadline owning the whole operation, extracts readable text, and screens it: blank-line paragraphs become units, each unit plus the windows joining neighbouring units becomes one question per batch, and every question is answered before any text is assembled. The survivors are fenced with a fresh 128-bit nonce, and every fence-marker character inside the text is escaped so page text cannot forge the fence.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the shared vocabulary to the service, the model-facing tools, and the design rationale.

- [Web subsystem](../../../docs/subsystems/web.md) — the exhaustive fetch request/result vocabulary and error codes.
- [Web package map](../README.md) — the web family and each package's role.
- [dsh-web](../web/README.md) — the web service this provider registers into.
- [dsh-tool-web](../tool-web/README.md) — the model-facing `web_fetch` tool that renders this provider's bodies.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-web-fetch-screened) — every accepted config field and its source declaration.
- [Web capability seam decision](../../../.agents/notes/implemented/architecture/2026-06-24-web-capability-seam.md) — why search and fetch share one provider-selection service.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `dsh-tool-web`, which renders this provider's fenced, screened page text under its fetch-result wrapper while the screener endpoint, its credentials, and every withheld unit stay hidden.

#### KV Cache effect

No direct invalidation; the named consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define when the provider is unsafe or a poor fit. They are current package constraints.

- **Every page needs a trusted screener** — without `screenerUrl`, or whenever the screener cannot be reached, times out, answers non-2xx, answers with malformed JSON or probabilities, or reports a model other than the pinned `screenerModelSha`, the whole page is refused; there is no unscreened fallback.
- **One screener round trip per batch of units** — a page with many paragraphs costs one request per eleven questions plus their overlapping windows, all inside the single `timeoutMs` budget shared with the page read.
- **Only textual content is screened** — HTML and text bodies decode; a binary or unsupported response body yields no readable text, and the JS-rendering path needs a `crawlerUrl` you configure.
- **Hostnames are not resolved by this package** — it refuses local and private address literals and the local host by name, but a hostname that resolves to a private address is refused by the transport rather than by this provider's policy.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>