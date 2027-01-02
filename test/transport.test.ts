import { describe, expect, it, vi } from 'vitest';
import type { Outbox } from '../src/outbox.js';
import { Transport } from '../src/transport.js';
import type { ArgosEvent } from '../src/types.js';
import { URL_, bodyOf, config, event, fetchMock } from './transportHarness.js';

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

  it('is silent for 15 minutes at most, and keeps the batch meanwhile', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { 'Retry-After': '86400' } }),
    );
    const kept: ArgosEvent[] = [];
    const transport = new Transport(config({ outbox: outbox(kept) }));
    const [first, second, third] = [event(), event(), event()];
    transport.enqueue(first);
    await transport.flush();
    expect(kept.map((e) => e.event_id)).toEqual([first.event_id]);

    transport.enqueue(second);
    vi.setSystemTime(Date.now() + 15 * 60_000 - 1);
    await transport.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(kept.at(-1)?.event_id).toBe(second.event_id);
    vi.setSystemTime(Date.now() + 1);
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
