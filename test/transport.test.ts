import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Outbox } from '../src/outbox.js';
import { memoryStore } from '../src/storage.js';
import { Transport, type TransportConfig } from '../src/transport.js';
import type { ArgosEvent, EventBatch } from '../src/types.js';

const URL_ = 'https://ingest.argos.dev/api/42/events/';

function config(overrides: Partial<TransportConfig> = {}): TransportConfig {
  return {
    url: URL_,
    publicKey: 'a'.repeat(32),
    flushIntervalMs: 5_000,
    maxBatchSize: 50,
    maxBufferSize: 1_000,
    ...overrides,
  };
}

let counter = 0;
function event(name = 'click'): ArgosEvent {
  counter += 1;
  return {
    event_id: `event-${String(counter)}`,
    event_time: '2026-08-10T07:12:30.102Z',
    kind: 'product',
    name,
    session_id: '0192f3a7-1c2e-7c31-9a1e-6f0b8c2d4e5a',
    anon_id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
    trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    span_id: '00f067aa0ba902b7',
    platform: 'browser',
  };
}

function bodyOf(call: unknown[]): EventBatch {
  const init = call[1] as RequestInit;
  return JSON.parse(init.body as string) as EventBatch;
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  counter = 0;
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('buffering', () => {
  it('holds events until something asks for a flush', () => {
    const transport = new Transport(config());
    transport.enqueue(event());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(transport.pending).toBe(1);
  });

  it('sends nothing when the buffer is empty', async () => {
    await new Transport(config()).flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('flushes as soon as the batch reaches maxBatchSize', async () => {
    const transport = new Transport(config({ maxBatchSize: 3 }));
    transport.enqueue(event());
    transport.enqueue(event());
    expect(fetchMock).not.toHaveBeenCalled();
    transport.enqueue(event());
    await transport.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bodyOf(fetchMock.mock.calls[0]).events).toHaveLength(3);
  });

  it('flushes on the timer', async () => {
    vi.useFakeTimers();
    const transport = new Transport(config({ flushIntervalMs: 5_000 }));
    transport.start();
    transport.enqueue(event());
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    transport.stop();
  });

  it('stops the timer on stop', async () => {
    vi.useFakeTimers();
    const transport = new Transport(config());
    transport.start();
    transport.stop();
    transport.enqueue(event());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('drains a backlog in maxBatchSize chunks', async () => {
    const transport = new Transport(config({ maxBatchSize: 2 }));
    for (let i = 0; i < 5; i++) transport.enqueue(event());
    await transport.flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(bodyOf(fetchMock.mock.calls[2]).events).toHaveLength(1);
  });
});

describe('the request', () => {
  it('carries the key in a header and the contract-shaped body', async () => {
    const transport = new Transport(config());
    transport.enqueue(event('pageview'));
    await transport.flush();

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(URL_);
    expect(init.method).toBe('POST');
    expect(init.keepalive).toBe(true);
    expect(init).not.toHaveProperty('signal');
    expect(init.headers).toMatchObject({
      'Content-Type': 'application/json',
      'X-Argos-Key': 'a'.repeat(32),
    });
    const batch = bodyOf(fetchMock.mock.calls[0]);
    expect(batch.sent_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(batch.events[0]?.name).toBe('pageview');
  });
});

describe('large batches', () => {
  const heavy = (bytes: number): ArgosEvent => ({ ...event(), props: { text: 'x'.repeat(bytes) } });
  const outbox = (kept: ArgosEvent[]): Outbox =>
    ({ take: () => [], save: (events: ArgosEvent[]) => void kept.push(...events) }) as never;
  const sent = (): ArgosEvent[] => fetchMock.mock.calls.flatMap((call) => bodyOf(call).events);

  it('delivers them where the browser refuses a keepalive body over 64 KiB', async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) =>
      init.keepalive && (init.body as string).length > 65_536
        ? Promise.reject(new TypeError('Failed to fetch'))
        : Promise.resolve(new Response(null, { status: 202 })),
    );
    const kept: ArgosEvent[] = [];
    const transport = new Transport(config({ maxBatchSize: 100, outbox: outbox(kept) }));
    for (let i = 0; i < 50; i++) transport.enqueue(heavy(2_000));
    transport.enqueue(heavy(70_000));
    transport.enqueue(event());
    await transport.flush();

    expect(new Set(sent().map((e) => e.event_id)).size).toBe(52);
    expect(sent()).toHaveLength(52);
    expect(kept).toEqual([]);
    for (const [, init] of fetchMock.mock.calls as [string, RequestInit][]) {
      expect(init.keepalive).toBe((init.body as string).length < 65_536);
    }
  });

  it('counts bytes, not characters', async () => {
    const transport = new Transport(config({ maxBatchSize: 100 }));
    for (let i = 0; i < 30; i++)
      transport.enqueue({ ...event(), props: { text: 'ñ'.repeat(1_500) } });
    await transport.flush();
    for (const call of fetchMock.mock.calls) {
      const { body } = call[1] as RequestInit;
      expect(new TextEncoder().encode(body as string).length).toBeLessThan(65_536);
    }
    expect(sent()).toHaveLength(30);
  });

  it('gives up on what ingest calls too large, and goes on with the rest', async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) =>
      Promise.resolve(
        new Response(null, { status: (init.body as string).length > 1_048_576 ? 413 : 202 }),
      ),
    );
    const kept: ArgosEvent[] = [];
    const transport = new Transport(config({ outbox: outbox(kept) }));
    transport.enqueue(heavy(1_100_000));
    const next = event();
    transport.enqueue(next);
    await transport.flush();
    expect(sent().at(-1)?.event_id).toBe(next.event_id);
    expect(kept).toEqual([]);
    expect(transport.dropped).toBe(1);

    transport.enqueue(event());
    await transport.flush();
    expect(sent().at(-1)?.props).toEqual({ 'argos.dropped_events': 1 });
  });

  it('drops only the refused event when a batch is refused whole', async () => {
    const poison = event('poison');
    fetchMock.mockImplementation((_url: string, init: RequestInit) =>
      Promise.resolve(
        new Response(null, { status: (init.body as string).includes('poison') ? 413 : 202 }),
      ),
    );
    const kept: ArgosEvent[] = [];
    const transport = new Transport(config({ outbox: outbox(kept) }));
    const good = [event(), event(), event()];
    for (const e of [good[0], poison, good[1], good[2]]) transport.enqueue(e);
    await transport.flush();

    const accepted = fetchMock.mock.calls
      .map((call) => bodyOf(call).events)
      .filter((events) => !events.some((e) => e.name === 'poison'))
      .flat();
    expect(accepted.map((e) => e.event_id)).toEqual(good.map((e) => e.event_id));
    expect(transport.dropped).toBe(1);
    expect(kept).toEqual([]);
  });

  it.each([400, 401, 403])('does not keep for the next visit what got a %i', async (status) => {
    fetchMock.mockResolvedValue(new Response(null, { status }));
    const kept: ArgosEvent[] = [];
    const transport = new Transport(config({ outbox: outbox(kept) }));
    transport.enqueue(event());
    transport.enqueue(event());
    await transport.flush();
    expect(kept).toEqual([]);
    expect(transport.dropped).toBe(2);
    expect(transport.pending).toBe(0);
  });

  it('keeps what got a 404, which a proxy answers while ingest restarts', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 404 }));
    const kept: ArgosEvent[] = [];
    const transport = new Transport(config({ outbox: outbox(kept) }));
    transport.enqueue(event());
    await transport.flush();
    expect(kept).toHaveLength(1);
    expect(transport.dropped).toBe(0);
  });

  it('is silent for as long as ingest asks, and loses nothing meanwhile', async () => {
    vi.useFakeTimers();
    const beacon = vi.fn().mockReturnValue(true);
    vi.stubGlobal('navigator', { sendBeacon: beacon });
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { 'Retry-After': '300' } }),
    );
    const kept: ArgosEvent[] = [];
    const transport = new Transport(config({ outbox: outbox(kept) }));
    const [first, second, third] = [event(), event(), event()];
    transport.enqueue(first);
    await transport.flush();
    expect(kept.map((e) => e.event_id)).toEqual([first.event_id]);

    transport.enqueue(second);
    await transport.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    transport.flushOnUnload();
    expect(beacon).not.toHaveBeenCalled();
    expect(kept.map((e) => e.event_id)).toEqual([first.event_id, second.event_id]);

    vi.setSystemTime(Date.now() + 300_000);
    transport.enqueue(third);
    await transport.flush();
    expect(sent().at(-1)?.event_id).toBe(third.event_id);
  });

  it('writes down what is left when it is closed while ingest asks for silence', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { 'Retry-After': '300' } }),
    );
    const kept: ArgosEvent[] = [];
    const transport = new Transport(config({ outbox: outbox(kept) }));
    transport.start();
    transport.enqueue(event());
    await transport.flush();
    const late = event();
    transport.enqueue(late);
    transport.stop();
    await transport.flush();
    expect(kept.at(-1)?.event_id).toBe(late.event_id);
    expect(transport.pending).toBe(0);
  });

  it('says in debug what a 202 refused', async () => {
    fetchMock.mockResolvedValue(new Response('{"accepted":1,"rejected":2}', { status: 202 }));
    const log = vi.fn();
    const transport = new Transport(config({ log }));
    transport.enqueue(event());
    await transport.flush();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('ingest 202 but refused 2'));
  });

  it('leaves out an event that is not JSON, now and when the page goes', async () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const beacon = vi.fn().mockReturnValue(true);
    vi.stubGlobal('navigator', { sendBeacon: beacon });
    const transport = new Transport(config());
    transport.enqueue({ ...event(), props: circular });
    transport.enqueue({ ...event(), props: { big: 1n } });
    transport.enqueue(event());
    await transport.flush();
    expect(sent()).toHaveLength(1);
    transport.enqueue(event());
    transport.flushOnUnload();
    expect(beacon).toHaveBeenCalledTimes(1);
    expect(transport.dropped).toBe(2);
  });

  it('survives a batch size that is not a number', async () => {
    const transport = new Transport(config({ maxBatchSize: Number.NaN }));
    transport.enqueue(event());
    transport.enqueue(event());
    await transport.flush();
    expect(sent()).toHaveLength(2);
  });

  it('reads every answer to its end, so the next keepalive body fits', async () => {
    const answers: Response[] = [];
    fetchMock.mockImplementation(() => {
      const answer = new Response('{"accepted":1}', { status: 202 });
      answers.push(answer);
      return Promise.resolve(answer);
    });
    const transport = new Transport(config());
    transport.enqueue(event());
    await transport.flush();
    expect(answers.map((answer) => answer.bodyUsed)).toEqual([true]);
  });
});

describe('the buffer cap', () => {
  it('drops the oldest event and counts it', () => {
    const transport = new Transport(config({ maxBufferSize: 3, maxBatchSize: 100 }));
    for (let i = 0; i < 5; i++) transport.enqueue(event());
    expect(transport.pending).toBe(3);
    expect(transport.dropped).toBe(2);
  });

  it('reports the running drop count on the event that overflowed', () => {
    const transport = new Transport(config({ maxBufferSize: 1, maxBatchSize: 100 }));
    const first = event();
    const second = event();
    transport.enqueue(first);
    transport.enqueue(second);
    expect(first.props).toBeUndefined();
    expect(second.props).toEqual({ 'argos.dropped_events': 1 });
  });

  it('keeps the newest events, which are the ones still worth sending', async () => {
    const transport = new Transport(config({ maxBufferSize: 2, maxBatchSize: 100 }));
    transport.enqueue(event());
    transport.enqueue(event());
    transport.enqueue(event());
    await transport.flush();
    const ids = bodyOf(fetchMock.mock.calls[0]).events.map((e) => e.event_id);
    expect(ids).toEqual(['event-2', 'event-3']);
  });
});

describe('the unload flush', () => {
  it('uses sendBeacon with the key in the query string', () => {
    const sendBeacon = vi.fn().mockReturnValue(true);
    vi.stubGlobal('navigator', { sendBeacon });
    const transport = new Transport(config());
    transport.enqueue(event());
    transport.flushOnUnload();

    expect(fetchMock).not.toHaveBeenCalled();
    const [url, body] = sendBeacon.mock.calls[0] as [string, unknown];
    expect(url).toBe(`${URL_}?argos_key=${'a'.repeat(32)}`);
    // A string beacon is text/plain, CORS-safelisted: no credentialed preflight
    // for ingest's `Allow-Origin: *` to fail on another origin.
    expect(typeof body).toBe('string');
    expect((JSON.parse(body as string) as EventBatch).events).toHaveLength(1);
  });

  it('falls back to a keepalive fetch when sendBeacon throws', () => {
    vi.stubGlobal('navigator', {
      sendBeacon: vi.fn(() => {
        throw new TypeError('blocked');
      }),
    });
    const transport = new Transport(config());
    transport.enqueue(event());
    expect(() => {
      transport.flushOnUnload();
    }).not.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to a keepalive fetch when sendBeacon refuses the payload', () => {
    vi.stubGlobal('navigator', { sendBeacon: vi.fn().mockReturnValue(false) });
    const transport = new Transport(config());
    transport.enqueue(event());
    transport.flushOnUnload();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to a keepalive fetch when sendBeacon does not exist', () => {
    vi.stubGlobal('navigator', {});
    const transport = new Transport(config());
    transport.enqueue(event());
    transport.flushOnUnload();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends the whole buffer in one beacon, not just one batch', () => {
    const sendBeacon = vi.fn().mockReturnValue(true);
    vi.stubGlobal('navigator', { sendBeacon });
    const transport = new Transport(config({ maxBatchSize: 100 }));
    for (let i = 0; i < 60; i++) transport.enqueue(event());
    transport.flushOnUnload();
    expect(sendBeacon).toHaveBeenCalledTimes(1);
    expect(transport.pending).toBe(0);
  });

  it('splits the buffer into one beacon per maxBatchSize', () => {
    const sendBeacon = vi.fn().mockReturnValue(true);
    vi.stubGlobal('navigator', { sendBeacon });
    const transport = new Transport(config({ maxBatchSize: 20 }));
    for (let i = 0; i < 50; i++) transport.enqueue(event());
    sendBeacon.mockClear();
    transport.flushOnUnload();
    const sizes = sendBeacon.mock.calls.map(
      (c) => (JSON.parse((c as [string, string])[1]) as EventBatch).events.length,
    );
    expect(sizes).toEqual([20, 20, 10]);
  });

  it('keeps every beacon body under the byte budget', () => {
    const sendBeacon = vi.fn().mockReturnValue(true);
    vi.stubGlobal('navigator', { sendBeacon });
    const transport = new Transport(config({ maxBatchSize: 1_000 }));
    for (let i = 0; i < 300; i++) {
      const e = event();
      e.props = { blob: 'x'.repeat(1_000) };
      transport.enqueue(e);
    }
    sendBeacon.mockClear();
    transport.flushOnUnload();
    expect(sendBeacon.mock.calls.length).toBeGreaterThan(1);
    let total = 0;
    for (const call of sendBeacon.mock.calls) {
      const body = (call as [string, string])[1];
      expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(61_000);
      total += (JSON.parse(body) as EventBatch).events.length;
    }
    expect(total).toBe(300);
  });

  it('sends only the chunks the beacon refuses to the outbox', () => {
    const sendBeacon = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    vi.stubGlobal('navigator', { sendBeacon });
    const save = vi.fn();
    const outbox = { save, take: () => [] } as unknown as Outbox;
    const transport = new Transport(config({ outbox }));
    for (let i = 0; i < 3; i++) {
      const e = event();
      e.props = { blob: 'x'.repeat(35_000) };
      transport.enqueue(e);
    }
    transport.flushOnUnload();
    expect(sendBeacon).toHaveBeenCalledTimes(3);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls.every((c) => (c as [ArgosEvent[]])[0].length === 1)).toBe(true);
  });

  describe('with a batch waiting for its next attempt', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.stubGlobal('navigator', { sendBeacon: vi.fn().mockReturnValue(true) });
    });

    function kept(): { ids: () => string[]; outbox: Outbox } {
      const events: ArgosEvent[] = [];
      const save = (more: ArgosEvent[]): void => void events.push(...more);
      return {
        ids: () => events.map((e) => e.event_id),
        outbox: { save, take: () => [] } as unknown as Outbox,
      };
    }

    it('keeps it for the next visit', async () => {
      fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
      const { ids, outbox } = kept();
      const transport = new Transport(config({ outbox }));
      transport.enqueue(event());
      void transport.flush();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      transport.flushOnUnload();

      expect(ids()).toEqual(['event-1']);
    });

    async function hiddenTwiceAndRefused(outbox: Outbox, meanwhile = () => {}): Promise<string[]> {
      fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
      const transport = new Transport(config({ outbox }));
      transport.enqueue(event());
      transport.enqueue(event());
      const done = transport.flush();
      await vi.advanceTimersByTimeAsync(0);
      transport.flushOnUnload();
      await vi.advanceTimersByTimeAsync(600);
      transport.flushOnUnload();
      meanwhile();
      await vi.runAllTimersAsync();
      await done;
      expect(fetchMock).toHaveBeenCalledTimes(5);
      return outbox.take().map((e) => e.event_id);
    }

    it('hands it over once, however often the tab hides and even when every attempt fails', async () => {
      const outbox = new Outbox(memoryStore(), () => Date.parse('2026-08-10T08:00:00Z'));
      expect(await hiddenTwiceAndRefused(outbox)).toEqual(['event-1', 'event-2']);
    });

    it('still has it when another tab took the copy and lost it', async () => {
      const outbox = new Outbox(memoryStore(), () => Date.parse('2026-08-10T08:00:00Z'));
      expect(await hiddenTwiceAndRefused(outbox, () => outbox.take())).toEqual([
        'event-1',
        'event-2',
      ]);
    });

    it('writes nothing down while the first attempt is on its way', async () => {
      const { ids, outbox } = kept();
      fetchMock.mockReturnValue(new Promise(() => undefined));
      const transport = new Transport(config({ outbox }));
      transport.enqueue(event());
      void transport.flush();
      await vi.advanceTimersByTimeAsync(0);
      transport.flushOnUnload();

      expect(ids()).toEqual([]);
    });

    it('forgets it once a retry arrived', async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
      const { ids, outbox } = kept();
      const transport = new Transport(config({ outbox }));
      transport.enqueue(event());
      const done = transport.flush();
      await vi.runAllTimersAsync();
      await done;
      transport.flushOnUnload();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(ids()).toEqual([]);
    });
  });

  it('does nothing when there is nothing buffered', () => {
    const sendBeacon = vi.fn().mockReturnValue(true);
    vi.stubGlobal('navigator', { sendBeacon });
    new Transport(config()).flushOnUnload();
    expect(sendBeacon).not.toHaveBeenCalled();
  });
});

describe('the flush timer', () => {
  it('keeps no timer while the buffer is empty', async () => {
    vi.useFakeTimers();
    const transport = new Transport(config());
    transport.start();
    expect(vi.getTimerCount()).toBe(0);
    transport.enqueue(event());
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.getTimerCount()).toBe(0);
    transport.enqueue(event());
    expect(vi.getTimerCount()).toBe(1);
    transport.stop();
    expect(vi.getTimerCount()).toBe(0);
    transport.enqueue(event());
    expect(vi.getTimerCount()).toBe(0);
  });

  it('unrefs the interval so a Node process can still exit', () => {
    const unref = vi.fn();
    const handle = { unref } as unknown as ReturnType<typeof setInterval>;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue(handle);
    const transport = new Transport(config());
    transport.start();
    transport.enqueue(event());

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(unref).toHaveBeenCalledTimes(1);
    transport.stop();
  });

  it('accepts a browser handle, which is a number with no unref', () => {
    vi.spyOn(globalThis, 'setInterval').mockReturnValue(
      7 as unknown as ReturnType<typeof setInterval>,
    );
    const transport = new Transport(config());
    expect(() => {
      transport.start();
    }).not.toThrow();
    transport.stop();
  });
});
