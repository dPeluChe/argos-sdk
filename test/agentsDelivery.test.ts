// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { initAgents } from '../src/agents/index.js';
import { agents, answerWith, calls, spansOf, type Request } from './agentsHarness.js';

describe('bounded flush', () => {
  // A fetch that never answers on its own, like a dead connection: only an abort ends it.
  function hang(): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (url: string, init: RequestInit) =>
          new Promise<Response>((_, reject) => {
            calls.push({ url, init, body: JSON.parse(init.body as string) as Request });
            init.signal?.addEventListener('abort', () => {
              reject(new DOMException('aborted', 'AbortError'));
            });
          }),
      ),
    );
  }

  it('resolves false at the deadline and keeps the spans for the next flush', async () => {
    hang();
    const a = agents();
    const turn = a.turn({ agent: 'tasky' });
    turn.tool({ name: 't' }).end();
    turn.end();

    const bounded = a.flush({ timeoutMs: 2_000 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await bounded).toBe(false);
    expect(calls).toHaveLength(1);

    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init: RequestInit) => {
        calls.push({ url, init, body: JSON.parse(init.body as string) as Request });
        return Promise.resolve(new Response('{}'));
      }),
    );
    expect(await a.flush()).toBe(true);
    expect(calls).toHaveLength(2);
    expect(spansOf(1).map((span) => span.name)).toEqual(
      expect.arrayContaining(['execute_tool t', 'invoke_agent tasky']),
    );
    expect(spansOf(1)).toHaveLength(2);
  });

  it('resolves true when delivery beats the deadline', async () => {
    const a = agents();
    a.turn({ agent: 'tasky' }).end();

    expect(await a.flush({ timeoutMs: 5_000 })).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('keeps the spans too when the deadline hits before the send even starts', async () => {
    hang();
    const a = agents();
    a.turn({ agent: 'one' }).end();
    const first = a.flush({ timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(0);
    a.turn({ agent: 'two' }).end();
    const second = a.flush({ timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await first).toBe(false);
    expect(await second).toBe(false);

    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init: RequestInit) => {
        calls.push({ url, init, body: JSON.parse(init.body as string) as Request });
        return Promise.resolve(new Response('{}'));
      }),
    );
    expect(await a.flush()).toBe(true);
    const last = calls.length - 1;
    expect(spansOf(last).map((span) => span.name)).toEqual([
      'invoke_agent one',
      'invoke_agent two',
    ]);
  });

  it('aborts one request that never answers and retries it', async () => {
    hang();
    const a = agents();
    a.turn({ agent: 'tasky' }).end();
    const flushed = a.flush();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(1);

    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init: RequestInit) => {
        calls.push({ url, init, body: JSON.parse(init.body as string) as Request });
        return Promise.resolve(new Response('{}'));
      }),
    );
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await flushed).toBe(true);
    expect(calls).toHaveLength(2);
  });
});

describe('delivery', () => {
  it('sends nothing for nothing, and sends on a timer when nobody flushes', async () => {
    const a = agents();
    expect(await a.flush()).toBe(true);
    expect(calls).toEqual([]);

    a.turn({ agent: 'tasky' }).end();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(calls).toHaveLength(1);
  });

  it('reports a delivery that was given up on', async () => {
    answerWith(() => new Response('bad key', { status: 401 }));
    const a = agents();
    a.turn({ agent: 'tasky' }).end();

    expect(await a.flush()).toBe(false);
  });

  it('logs the spans the server rejected, so a drop is not silent', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    answerWith(
      () =>
        new Response(
          JSON.stringify({ partialSuccess: { rejectedSpans: '2', errorMessage: 'no id' } }),
        ),
    );
    const a = agents({ debug: true });
    a.turn({ agent: 'tasky' }).end();

    expect(await a.flush()).toBe(true);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('server rejected 2 span(s): no id'));
  });

  it('bounds the queue and counts what it dropped', async () => {
    const a = agents();
    for (let i = 0; i < 600; i++) {
      const turn = a.turn({ agent: `a${String(i)}` });
      turn.tool({ name: 't' }).end();
      turn.end();
    }
    await a.flush();

    expect(a.dropped).toBe(200);
    expect(calls.flatMap((_, i) => spansOf(i))).toHaveLength(1000);
    expect(calls.every((_, i) => spansOf(i).length <= 100)).toBe(true);
  });

  it('serializes flushes so a second one waits for the first', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = fetch;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
      calls.length === 0 ? gate.then(() => original(url, init)) : original(url, init),
    );
    const a = agents();
    a.turn({ agent: 'one' }).end();
    const first = a.flush();
    await vi.advanceTimersByTimeAsync(0);
    a.turn({ agent: 'two' }).end();
    const second = a.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(0);

    release();

    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(calls).toHaveLength(2);
  });
});

describe('never throws into the host', () => {
  it('survives an unreachable server', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('offline'))),
    );
    const a = agents();
    a.turn({ agent: 'tasky' }).end();
    const flushed = a.flush();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(await flushed).toBe(false);
  });

  it('is inert, not broken, when the DSN is wrong', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const a = initAgents({ dsn: 'not a dsn' });
    const turn = a.turn({ agent: 'tasky' });

    expect(() => {
      turn.model({ provider: 'p', model: 'm' }).end({ inputTokens: 1 });
      turn.end();
    }).not.toThrow();
    expect(await a.flush()).toBe(true);
    expect(calls).toEqual([]);
    expect(error).toHaveBeenCalled();
  });

  it('keeps a throwing usage reader from costing the caller its result', async () => {
    const a = agents();
    const turn = a.turn({ agent: 'tasky' });
    const result = await turn.model({ provider: 'p', model: 'm' }).run(
      () => 'reply',
      () => {
        throw new Error('bad reader');
      },
    );

    expect(result).toBe('reply');
  });
});
