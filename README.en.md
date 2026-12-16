<h1 align="center">ai-sse-kit</h1>

<p align="center"><a href="README.md">简体中文</a> / <strong>English</strong></p>

<p align="center">AI streaming primitives for apps that own their own backend: SSE framing, protocol adapters, immutable message patching, cancellation lifecycle. Framework-agnostic, with thin React and Vue bindings.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/ai-sse-kit"><img alt="npm version" src="https://img.shields.io/npm/v/ai-sse-kit?style=flat"></a>
  <a href="https://www.npmjs.com/package/ai-sse-kit"><img alt="npm downloads" src="https://img.shields.io/npm/dm/ai-sse-kit?style=flat"></a>
  <a href="https://github.com/webkubor/ai-sse-kit/actions/workflows/ci.yml?query=branch%3Amain"><img alt="CI status on main" src="https://img.shields.io/github/actions/workflow/status/webkubor/ai-sse-kit/ci.yml?branch=main&style=flat&label=CI"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/github/license/webkubor/ai-sse-kit?style=flat"></a>
</p>

<p align="center">
  <strong><a href="#install">Install</a></strong> · <a href="#quick-start">Quick start</a> · <a href="LICENSE">MIT License</a>
</p>

<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/webkubor/free-imgbed@main/projects/ai-sse-kit/shot-streaming.webp" width="720" alt="Two independent streams: reasoning and answer arrive separately on the left; the right stream was stopped and ends quietly, not as an error">
</p>

## What it does

**AI streaming primitives for apps that own their own backend.** SSE framing, protocol
adapters, immutable message patching, cancellation lifecycle — four things, framework-agnostic,
with a thin React and Vue binding each.

**New in v0.5**: persistent business SSE subscription (`createEventSubscription`, covering custom auth headers, `Last-Event-ID` cursor resume, `stallMs` heartbeat watchdog, and backoff reconnect where native `EventSource` falls short) plus OpenAI **Responses API** streaming (`createResponsesStream`).

**New in v0.4**: bidirectional **request-body / content-block conversion between Anthropic
and OpenAI** (`anthropicToOpenAI` / `openaiToAnthropic`), so a gateway that speaks both
protocols doesn't have to re-implement the mapping per project.

**No** provider abstraction, no agent/tool-calling layer, no message-state ownership, no
platform lock-in.

> Protocol **conversion** ≠ provider abstraction: there's no "unify every vendor behind one
> interface", no model selection, no routing. Just deterministic field mapping between two
> JSON shapes — and anything that can't map is reported explicitly (`KNOWN_LOSSY`) rather
> than silently dropped.

## Is this the right package for you?

It covers exactly one segment: **your backend already streams SSE, and the frontend has to
turn that into UI.**

| Your situation | Use |
|---|---|
| Frontend talks directly to OpenAI / Anthropic / DeepSeek | [Vercel AI SDK](https://ai-sdk.dev) — provider abstraction and AI Gateway come for free |
| You need agent loops, tool calling, RAG orchestration | Vercel AI SDK / [TanStack AI](https://tanstack.com/ai) / LangChain.js |
| You want one `useChat` that renders a whole chat UI | Vercel AI SDK's `useChat` |
| **Your backend is your own gateway**; the frontend just needs to receive the stream reliably, patch messages, and cancel | **this package** |
| You only want an SSE parser, nothing else | [eventsource-parser](https://github.com/rexxars/eventsource-parser) |

The distinction: **your backend already decided the protocol and the auth**, so the frontend
doesn't need another provider abstraction on top — adding one would mean writing a custom
provider for your own gateway. This package assumes that layer is yours, and only takes away
the repetitive fetch → frame → patch → cancel work.

> **Status: pre-alpha, API may still shift before `1.0`.** In production use in
> [`modelgo-console-web`](https://github.com/webkubor) across three flows — support chat,
> model playground, model comparison — replacing 886 lines across 3 local files.
> See [`CHANGELOG.md`](./CHANGELOG.md).

## Install

```bash
npm install ai-sse-kit
```

## Quick start

The typical shape is assembling the primitives yourself — **you keep your own message model**:

```ts
import { createOpenAIStream, patchLastAssistant, isAbortError } from 'ai-sse-kit'
import { useStreamingController } from 'ai-sse-kit/react' // or 'ai-sse-kit/vue'

const stream = useStreamingController() // abortAll() on unmount

async function send(input: string) {
  try {
    for await (const delta of createOpenAIStream({
      url: '/api/chat',
      body: { messages: [...history, { role: 'user', content: input }] },
      signal: stream.begin(), // calling again aborts the previous request first
    })) {
      setMessages((list) => patchLastAssistant(list, (m) => ({ content: m.content + delta })))
    }
  } catch (err) {
    if (!isAbortError(err)) showError(err) // hitting stop isn't an error
  }
}
```

For a list where each row streams independently (e.g. comparing models side by side), use a
keyed controller:

```ts
const stream = useStreamingController<number>()
stream.begin(rowIndex)   // aborts only this row's previous request
stream.abort(rowIndex)   // stop one row
stream.abortAll()        // stop everything
```

### Reasoning content / side-channel events

Reasoning models (deepseek-v4, Anthropic extended thinking) stream "thinking" separately from
the final answer; backends sometimes also mix a custom frame into an otherwise-standard stream
(e.g. structured data already fetched, so the UI doesn't wait for the model to describe it).
Neither pollutes the main delta stream — both go to their own callback:

```ts
for await (const delta of createOpenAIStream({
  url, body, signal,
  onReasoning: (text) => setThinking((t) => t + text), // reasoning_content, not part of the reply
  onEvent: (ev) => {                                    // non-'message' frames, e.g. event: card
    if (ev.event === 'card') renderCard(JSON.parse(ev.data))
  },
})) {
  setReply((r) => r + delta) // only the final answer arrives here
}
```

### Custom protocols

Rolled your own JSON-over-SSE? Configure the field names instead of writing an adapter:

```ts
import { createCustomJSONStream } from 'ai-sse-kit'

for await (const delta of createCustomJSONStream(
  { url, body, signal },
  { typeField: 'kind', deltaField: 'text', deltaType: 'chunk', doneType: 'eof', errorType: 'err' },
)) { ... }
```

Anything richer (multiple delta kinds, tool calls) — write your own `createXxxStream` on top of
`streamSSE`. An adapter is just an `AsyncGenerator`; there's no framework to inherit from.

### Cross-protocol conversion (Anthropic ⇄ OpenAI)

When the backend talks to both Anthropic and OpenAI, the **request-body** and **content-block**
mapping shouldn't be rewritten per project:

```ts
import { anthropicToOpenAI, openaiToAnthropic, KNOWN_LOSSY } from 'ai-sse-kit'

// Anthropic request → OpenAI request
const { body, lossy } = anthropicToOpenAI(anthropicReq)
if (lossy.length) console.warn('fields that did not map cleanly', lossy)

// OpenAI request → Anthropic request (the way back)
const back = openaiToAnthropic(openaiReq)
```

Covered mappings: `system` placement, `tool_use` ⇄ `tool_calls`, `tool_result` ⇄
`role: 'tool'`, base64 image blocks ⇄ `image_url`, tool definitions ⇄ function tools.

**Anything that can't map losslessly is reported**, never silently dropped:

| Constant | Meaning |
|---|---|
| `ANTHROPIC_SYSTEM_OUT_OF_MESSAGES` | the system prompt lives in a different place in each protocol |
| `ANTHROPIC_THINKING_BLOCK` | Anthropic thinking blocks have no counterpart |
| `OPENAI_TOOL_ROLE_MESSAGE` | OpenAI's tool-role message shape differs |
| `ANTHROPIC_MULTIPLE_TOOL_RESULTS` | several tool results in one turn split into several messages |
| `OPENAI_IMAGE_DETAIL` | the image `detail` parameter has no counterpart |
| `ANTHROPIC_CACHE_CONTROL` | Anthropic's cache markers have no counterpart |

Check what survives a round trip:

```ts
import { roundTripCheck } from 'ai-sse-kit'
const { ok, lossy } = roundTripCheck(anthropicReq)
```

> Streaming **frames** are not converted here — SSE event names and delta shapes belong to
> `createOpenAIStream` / `createAnthropicStream`. This file only handles JSON request bodies.

## API

| Export | Entry | Purpose |
|---|---|---|
| `streamSSE` | `ai-sse-kit` | fetch + frame in one call (the common entry point) |
| `readSSE` | `ai-sse-kit` | framing only, you fetch the response (for URLs that sometimes return JSON) |
| `createOpenAIStream` | `ai-sse-kit` | OpenAI `chat.completion.chunk` protocol |
| `createAnthropicStream` | `ai-sse-kit` | Anthropic Messages API streaming protocol |
| `createCustomJSONStream` | `ai-sse-kit` | custom JSON-over-SSE, configurable field names |
| `createStreamingController` | `ai-sse-kit` | keyed `AbortController` registry, no framework dependency |
| `useStreamingController` | `ai-sse-kit/react`, `/vue` | same, plus automatic cleanup on unmount / scope dispose |
| `anthropicToOpenAI` / `openaiToAnthropic` | `ai-sse-kit` | Anthropic ⇄ OpenAI request-body / content-block conversion |
| `roundTripCheck` | `ai-sse-kit` | round-trip self-check: reports fields that did not map cleanly |
| `KNOWN_LOSSY` | `ai-sse-kit` | the list of fields that cannot map losslessly (constant table) |
| `patchLastAssistant` / `patchMessageById` | `ai-sse-kit` | immutable patching for message lists |
| `isAbortError` / `extractHTTPError` | `ai-sse-kit` | abort detection / HTTP error extraction |

## Design decisions

- **No ky/axios wrapper**: they read the entire body before returning, which defeats streaming.
  Streaming needs raw `fetch` plus a manual `Response.body` reader.
- **`credentials` unset by default**: most AI backends use `Authorization` headers; forcing
  `'include'` fails the CORS preflight unless the backend opted in. Pass `'include'` explicitly
  for cookie auth.
- **The controller doesn't own "is streaming" UI state**: apps shape that too differently (one
  boolean / one per row / shared with a non-streaming path), so baking in one shape makes it
  unusable for the rest. It owns only the `AbortController` lifecycle.
- **No `useAIChat`**: the message model (what a message is, how history is kept, how errors
  surface) is precisely where a generic hook stops fitting real apps — and precisely what the
  big frameworks already do far more thoroughly. This package stays one layer below: framing,
  patching, cancellation.
- **Protocol conversion is deterministic mapping, not a "unified interface"**: the conversion
  layer exists so a gateway speaking two protocols doesn't rewrite the mapping table per
  project — not to hide every vendor behind one shape. So there's no provider registry, no
  capability probing, no selection strategy; anything that can't map is reported and left to
  the caller. Once those two boundaries blur, callers can no longer tell what the layer
  actually did for them.

## License

MIT
