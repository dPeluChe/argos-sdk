// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const DSN = 'https://0123456789abcdef0123456789abcdef@ingest.example.com/42';

let fetchMock: ReturnType<typeof vi.fn>;

// The per-process guard is module state, so each test gets fresh modules.
const server = () => import('../src/server/index.js');

// The beat owner lives on globalThis so the ESM and CJS builds share it; a
// fresh module graph alone keeps the previous test's owner alive.
const forgetBeatOwner = (): void => {
  (globalThis as unknown as Record<symbol, unknown>)[Symbol.for('argos.server.beat')] = undefined;
};

beforeEach(() => {
  vi.resetModules();
  forgetBeatOwner();
  vi.useFakeTimers();
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  forgetBeatOwner();
});

const beats = () => fetchMock.mock.calls.length;

const body = (index: number): Record<string, unknown> =>
  JSON.parse((fetchMock.mock.calls[index]?.[1] as RequestInit).body as string) as Record<
    string,
    unknown
  >;

describe('periodic heartbeat', () => {
  it('starts where a timer has no unref, as in Deno and edge runtimes', async () => {
    const realSetTimeout = globalThis.setTimeout;
    vi.stubGlobal('setTimeout', (fn: () => void, ms?: number) => Number(realSetTimeout(fn, ms)));
    const { initServer } = await server();
    expect(() => {
      initServer({ dsn: DSN, heartbeatInterval: 60_000 }).close();
    }).not.toThrow();
  });

  it('sends only the startup beat unless a cadence is asked for', async () => {
    const { initServer } = await server();
    const instance = initServer({ dsn: DSN });
    await vi.advanceTimersByTimeAsync(1);
    expect(beats()).toBe(1);

    // Two hours later: nothing. A serverless function that froze, or a script
    // that exited, must not look dead.
    await vi.advanceTimersByTimeAsync(2 * 3_600_000);
    expect(beats()).toBe(1);
    expect(body(0)).not.toHaveProperty('interval_seconds');
    instance.close();
  });

  it('beats on the configured interval and declares it', async () => {
    const { initServer } = await server();
    const instance = initServer({ dsn: DSN, heartbeatInterval: 60_000 });
    await vi.advanceTimersByTimeAsync(1);
    expect(beats()).toBe(1);
    expect(body(0).interval_seconds).toBe(60);

    await vi.advanceTimersByTimeAsync(600_000);
    // Jitter is ±10%, so ten minutes hold nine to eleven periodic beats.
    expect(beats()).toBeGreaterThanOrEqual(10);
    expect(beats()).toBeLessThanOrEqual(12);
    instance.close();
  });

  it('floors a sub-minute interval at one minute', async () => {
    const { initServer } = await server();
    const instance = initServer({ dsn: DSN, heartbeatInterval: 1000 });
    await vi.advanceTimersByTimeAsync(1);
    expect(beats()).toBe(1);
    expect(body(0).interval_seconds).toBe(60);

    // A one-second beat would send sixty of these; the floor is one minute.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(beats()).toBe(1);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(beats()).toBe(2);
    instance.close();
  });

  it('rounds an irregular interval up to whole minutes', async () => {
    const { initServer } = await server();
    const instance = initServer({ dsn: DSN, heartbeatInterval: 90_000 });
    await vi.advanceTimersByTimeAsync(1);

    expect(body(0).interval_seconds).toBe(120);
    instance.close();
  });

  it('clamps a cadence slower than an hour, beat and declaration together', async () => {
    const { initServer } = await server();
    const instance = initServer({ dsn: DSN, heartbeatInterval: 10 * 3_600_000 });
    await vi.advanceTimersByTimeAsync(1);

    // Ten hours would declare an hour and beat every ten, so a healthy process
    // would be marked missed. Both sides clamp to the same ceiling.
    expect(body(0).interval_seconds).toBe(3600);

    await vi.advanceTimersByTimeAsync(50 * 60_000);
    expect(beats()).toBe(1);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(beats()).toBe(2);
    instance.close();
  });

  it('stops beating after close', async () => {
    const { initServer } = await server();
    const instance = initServer({ dsn: DSN, heartbeatInterval: 60_000 });
    await vi.advanceTimersByTimeAsync(100_000);
    const before = beats();
    expect(before).toBe(2);

    instance.close();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(beats()).toBe(before);
  });

  it('does not hand the beat to another instance on close', async () => {
    const { initServer } = await server();
    const first = initServer({ dsn: DSN, heartbeatInterval: 60_000 });
    initServer({ dsn: DSN, heartbeatInterval: 60_000 });
    await vi.advanceTimersByTimeAsync(100_000);
    const before = beats();

    // close() is for process shutdown: the second instance stays quiet instead
    // of taking over, which is the documented trade.
    first.close();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(beats()).toBe(before);
  });

  it('sends nothing with heartbeat: false', async () => {
    const { initServer } = await server();
    initServer({ dsn: DSN, heartbeat: false, heartbeatInterval: 60_000 });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(beats()).toBe(0);
  });

  it('keeps one beat per process when two servers are built', async () => {
    const { initServer } = await server();
    const first = initServer({ dsn: DSN, heartbeatInterval: 60_000 });
    initServer({ dsn: DSN, heartbeatInterval: 60_000 });

    await vi.advanceTimersByTimeAsync(300_000);
    // One owner: five minutes of beats, not ten.
    expect(beats()).toBeGreaterThanOrEqual(5);
    expect(beats()).toBeLessThanOrEqual(6);
    first.close();
  });
});
