import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Outbox } from '../src/outbox.js';
import { memoryStore } from '../src/storage.js';
import { Transport } from '../src/transport.js';
import type { ArgosEvent, EventBatch } from '../src/types.js';
import { URL_, config, event, fetchMock } from './transportHarness.js';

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

  it('says in debug that the keepalive fetch failed, and throws nothing', async () => {
    vi.stubGlobal('navigator', {});
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const log = vi.fn();
    const transport = new Transport(config({ log }));
    transport.enqueue(event());
    transport.flushOnUnload();
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledWith('keepalive failed: the outbox has it');
    });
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
