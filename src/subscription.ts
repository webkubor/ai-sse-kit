/**
 * Persistent SSE event subscription — for long-lived server push channels
 * (e.g. dashboards, task notifications, live status streams) where browser-native
 * `EventSource` falls short:
 *   - Supports custom headers (`Authorization`, CSRF, tenant IDs) and POST or GET.
 *   - Tracks `Last-Event-ID` cursor automatically and passes it on reconnect
 *     (via `Last-Event-ID` header and/or custom `buildUrl(cursor)`).
 *   - Heartbeat/stall watchdog (`stallMs`): resets on every incoming byte — including
 *     `: heartbeat` comment lines — and aborts + reconnects if a connection silently hangs.
 *   - Exponential backoff retry with explicit `'connecting' | 'live' | 'fallback'` state.
 */
import type { SSEEvent } from './transport'

export type EventSubscriptionState = 'connecting' | 'live' | 'fallback'

export interface EventSubscription {
  /** Stop subscribing and cancel any pending retry or active connection. */
  close: () => void
  /** Current connection state. */
  state: () => EventSubscriptionState
  /** Latest received SSE `id:` cursor, or `null` if none received yet. */
  cursor: () => string | null
}

export interface EventSubscriptionOptions {
  /** Base endpoint URL (or build dynamically from the current cursor via `buildUrl`). */
  url?: string
  /** Optional dynamic URL builder receiving the current cursor (`null` before first `id:`). */
  buildUrl?: (cursor: string | null) => string
  /** HTTP method. Defaults to `'GET'`. */
  method?: 'GET' | 'POST'
  /** Optional request body when `method === 'POST'`. */
  body?: unknown
  /** Static headers or getter invoked on every (re)connect (useful for refreshing auth tokens). */
  headers?: Record<string, string> | (() => Record<string, string>)
  /** `fetch` credentials mode. Left unset by default. */
  credentials?: RequestCredentials
  /** Initial cursor (`Last-Event-ID`). */
  since?: string | null
  /**
   * Whether to send the `Last-Event-ID` header on reconnect when a cursor exists.
   * Defaults to `true`.
   */
  sendLastEventIdHeader?: boolean
  /**
   * Called for every SSE frame received (including `event:`/`id:`-only control frames
   * such as `event: cursor` or `event: reset` where `data` is empty).
   */
  onEvent: (event: SSEEvent) => void
  /** Called whenever connection state transitions between `connecting`, `live`, and `fallback`. */
  onState?: (state: EventSubscriptionState) => void
  /** Called when a connection attempt fails or stalls (before scheduling reconnect). */
  onError?: (error: unknown) => void
  /**
   * Milliseconds with zero incoming bytes before treating the connection as stalled
   * and reconnecting. Set to `0` to disable. Defaults to `45_000`.
   */
  stallMs?: number
  /**
   * Backoff delay (ms) after the N-th consecutive failure (1-indexed).
   * Defaults to exponential backoff capped at 60s: `min(60_000, 1000 * 2 ** min(n - 1, 6))`.
   */
  retry?: (failures: number) => number
  /** Custom `fetch` implementation (for testing or custom runtimes). */
  fetch?: (input: string, init: RequestInit) => Promise<Response>
}

const DEFAULT_STALL_MS = 45_000
const defaultRetry = (failures: number): number =>
  Math.min(60_000, 1000 * 2 ** Math.min(Math.max(failures, 1) - 1, 6))

function safeCall(fn: () => void): void {
  try {
    fn()
  } catch {
    // A single subscriber error must not tear down the transport loop.
  }
}

/**
 * Subscribe to a persistent SSE stream with cursor resume, stall detection,
 * and automatic exponential-backoff reconnect.
 */
export function createEventSubscription(opts: EventSubscriptionOptions): EventSubscription {
  if (!opts.url && !opts.buildUrl) {
    throw new Error('createEventSubscription requires either `url` or `buildUrl`.')
  }

  const request = opts.fetch ?? ((input: string, init: RequestInit) => fetch(input, init))
  const stallMs = opts.stallMs ?? DEFAULT_STALL_MS
  const retryDelay = opts.retry ?? defaultRetry
  const method = opts.method ?? 'GET'
  const sendLastEventId = opts.sendLastEventIdHeader !== false

  let closed = false
  let currentCursor: string | null = opts.since ?? null
  let failures = 0
  let currentState: EventSubscriptionState = 'connecting'
  let controller: AbortController | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let stallTimer: ReturnType<typeof setTimeout> | undefined

  const setState = (next: EventSubscriptionState): void => {
    if (currentState === next) return
    currentState = next
    safeCall(() => opts.onState?.(next))
  }

  const clearTimers = (): void => {
    if (stallTimer !== undefined) {
      clearTimeout(stallTimer)
      stallTimer = undefined
    }
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
  }

  const emitFrame = (
    event: string,
    dataLines: string[],
    id: string | undefined,
    hasEventField: boolean,
  ): void => {
    if (id !== undefined) currentCursor = id
    if (dataLines.length === 0 && !hasEventField && id === undefined) return
    const frame: SSEEvent = {
      event,
      data: dataLines.join('\n'),
      ...(id !== undefined ? { id } : {}),
    }
    safeCall(() => opts.onEvent(frame))
  }

  const scheduleReconnect = (err?: unknown): void => {
    if (closed) return
    failures += 1
    setState('fallback')
    if (err !== undefined) safeCall(() => opts.onError?.(err))
    const delay = Math.max(0, retryDelay(failures))
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      void connect()
    }, delay)
  }

  const connect = async (): Promise<void> => {
    if (closed) return
    const current = new AbortController()
    controller = current
    let stalled = false

    const armStall = (): void => {
      if (stallTimer !== undefined) clearTimeout(stallTimer)
      if (stallMs <= 0) return
      stallTimer = setTimeout(() => {
        stalled = true
        current.abort()
      }, stallMs)
    }

    try {
      const targetUrl = opts.buildUrl ? opts.buildUrl(currentCursor) : (opts.url as string)
      const userHeaders = typeof opts.headers === 'function' ? opts.headers() : opts.headers
      const headers: Record<string, string> = {
        Accept: 'text/event-stream',
        ...userHeaders,
      }
      if (sendLastEventId && currentCursor !== null && !('Last-Event-ID' in headers)) {
        headers['Last-Event-ID'] = currentCursor
      }
      if (method === 'POST' && opts.body !== undefined && !('Content-Type' in headers)) {
        headers['Content-Type'] = 'application/json'
      }

      armStall()
      const response = await request(targetUrl, {
        method,
        headers,
        credentials: opts.credentials,
        signal: current.signal,
        ...(method === 'POST' && opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      })

      const contentType = response.headers.get('Content-Type') ?? ''
      if (!response.ok || (contentType && !contentType.includes('text/event-stream'))) {
        throw new Error(`SSE subscription rejected: HTTP ${response.status}`)
      }
      const reader = response.body?.getReader()
      if (!reader) {
        throw new Error('This environment has no readable stream body (Response.body).')
      }

      failures = 0
      setState('live')

      const decoder = new TextDecoder()
      let buffer = ''
      let event = 'message'
      let hasEventField = false
      let dataLines: string[] = []
      let id: string | undefined

      const flush = (): void => {
        emitFrame(event, dataLines, id, hasEventField)
        event = 'message'
        hasEventField = false
        dataLines = []
        id = undefined
      }

      const processLine = (rawLine: string): boolean => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (line === '') return true
        if (line.startsWith(':')) return false // heartbeat / comment line
        const colon = line.indexOf(':')
        const field = colon === -1 ? line : line.slice(0, colon)
        let value = colon === -1 ? '' : line.slice(colon + 1)
        if (value.startsWith(' ')) value = value.slice(1)
        if (field === 'event') {
          event = value
          hasEventField = true
        } else if (field === 'data') {
          dataLines.push(value)
        } else if (field === 'id') {
          id = value
        }
        return false
      }

      for (;;) {
        armStall()
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (processLine(line)) flush()
        }
      }

      if (buffer.trim() !== '') {
        if (processLine(buffer)) flush()
      }
      flush()

      if (stallTimer !== undefined) {
        clearTimeout(stallTimer)
        stallTimer = undefined
      }
      if (!closed) {
        scheduleReconnect(new Error('SSE stream ended unexpectedly'))
      }
    } catch (err) {
      if (stallTimer !== undefined) {
        clearTimeout(stallTimer)
        stallTimer = undefined
      }
      if (closed) return
      const reported = stalled ? new Error(`SSE stream stalled for ${stallMs}ms`) : err
      scheduleReconnect(reported)
    }
  }

  void connect()

  return {
    close: () => {
      closed = true
      clearTimers()
      controller?.abort()
    },
    state: () => currentState,
    cursor: () => currentCursor,
  }
}
