import { describe, expect, it } from 'vitest'
import { createEventSubscription, type EventSubscriptionState } from './subscription'
import type { SSEEvent } from './transport'

const encoder = new TextEncoder()

function makeStreamResponse(chunks: string[], keepOpen = false): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      if (!keepOpen) controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  })
}

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((r) => setTimeout(r, 15))
  }
}

describe('createEventSubscription', () => {
  it('delivers frames, tracks Last-Event-ID cursor, and resumes on reconnect', async () => {
    const calls: Array<{ url: string; lastEventId: string | null; auth: string | null }> = []
    let attempt = 0

    const events: SSEEvent[] = []
    const states: EventSubscriptionState[] = []

    const sub = createEventSubscription({
      buildUrl: (cursor) => (cursor ? `/api/events?since=${cursor}` : '/api/events'),
      headers: () => ({ Authorization: 'Bearer token-123' }),
      retry: () => 20,
      stallMs: 0,
      onEvent: (ev) => events.push(ev),
      onState: (s) => states.push(s),
      fetch: async (url, init) => {
        const hdrs = new Headers(init.headers)
        calls.push({
          url,
          lastEventId: hdrs.get('Last-Event-ID'),
          auth: hdrs.get('Authorization'),
        })
        attempt += 1
        if (attempt === 1) {
          // Sends an id-only cursor frame + a normal event, then closes to trigger reconnect
          return makeStreamResponse([
            ': heartbeat\n\n',
            'event: cursor\nid: 42\n\n',
            'event: task.updated\nid: 43\ndata: {"id":"t1"}\n\n',
          ])
        }
        return makeStreamResponse(
          ['event: task.done\nid: 44\ndata: {"id":"t1"}\n\n'],
          true, // stay live until closed
        )
      },
    })

    try {
      await waitFor(() => events.length >= 3)
      expect(calls[0]).toEqual({
        url: '/api/events',
        lastEventId: null,
        auth: 'Bearer token-123',
      })
      expect(calls[1]).toEqual({
        url: '/api/events?since=43',
        lastEventId: '43',
        auth: 'Bearer token-123',
      })
      expect(sub.cursor()).toBe('44')
      expect(sub.state()).toBe('live')
      expect(events.map((e) => e.event)).toEqual(['cursor', 'task.updated', 'task.done'])
      expect(states).toContain('live')
      expect(states).toContain('fallback')
    } finally {
      sub.close()
    }
  })

  it('aborts and reconnects when no bytes arrive within stallMs', async () => {
    let attempts = 0
    const errors: unknown[] = []
    const events: SSEEvent[] = []

    const sub = createEventSubscription({
      url: '/api/live',
      stallMs: 60,
      retry: () => 20,
      onEvent: (ev) => events.push(ev),
      onError: (err) => errors.push(err),
      fetch: async (_url, init) => {
        attempts += 1
        if (attempts === 1) {
          // Hang until aborted by stall watchdog
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                init.signal?.addEventListener('abort', () => {
                  try {
                    controller.error(new DOMException('Aborted', 'AbortError'))
                  } catch {
                    // ignore
                  }
                })
              },
            }),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          )
        }
        return makeStreamResponse(['event: ping\ndata: ok\n\n'], true)
      },
    })

    try {
      await waitFor(() => events.length >= 1)
      expect(attempts).toBe(2)
      expect(errors.length).toBeGreaterThanOrEqual(1)
      expect(String(errors[0])).toMatch(/stalled/i)
    } finally {
      sub.close()
    }
  })
})
