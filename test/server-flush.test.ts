import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initServer, type ArgosServer } from '../src/server/index.js';

const DSN = 'https://0123456789abcdef0123456789abcdef@ingest.example.com/42';
const HEADERS = {
  traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
  baggage:
    'argos.session_id=0192f3a7-1c2e-7c31-9a1e-6f0b8c2d4e5a,argos.anon_id=3f2504e0-4f89-11d3-9a0c-0305e82c3301',
};

let sent: { event_id: string; name: string; props?: unknown }[][];
let answers: (() => Promise<Response>)[];

const answer =
  (status: number, headers = {}) =>
  () =>
    Promise.resolve(new Response(null, { status, headers }));

function server(...names: string[]): ArgosServer {
  const argos = initServer({ dsn: DSN, heartbeat: false });
  for (const name of names) argos.visit(HEADERS)?.track(name);
  return argos;
}

const names = (batch: number) => (sent[batch] ?? []).map((event) => event.name);

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  answers = [];
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    sent.push((JSON.parse(init.body as string) as { events: (typeof sent)[number] }).events);
    const next = answers.shift() ?? answer(202);
    return Promise.race([
      next(),
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(new Error('aborted'));
        });
      }),
    ]);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a flush ingest could not take', () => {
  it('keeps the batch for the next one when the wait is too long', async () => {
    answers = [answer(429, { 'Retry-After': '61' })];
    const argos = server('order_placed');

    expect(await argos.flush()).toBe(false);
    argos.visit(HEADERS)?.track('invoice_paid');
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await argos.flush()).toBe(true);

    expect(names(1)).toEqual(['order_placed', 'invoice_paid']);
    // The same id, so ingest can drop it if the first one did arrive.
    expect(sent[1]?.[0]?.event_id).toBe(sent[0]?.[0]?.event_id);
  });

  it('never takes much more than a minute, however often it is told to wait', async () => {
    answers = Array.from({ length: 5 }, () => answer(429, { 'Retry-After': '40' }));
    const flushed = server('order_placed').flush();

    await vi.advanceTimersByTimeAsync(41_000);
    expect(await flushed).toBe(false);
    expect(sent).toHaveLength(2);
  });

  it('cuts a request nobody answers, and keeps its events', async () => {
    answers = Array.from({ length: 5 }, () => () => new Promise<Response>(() => undefined));
    const argos = server('order_placed');
    const flushed = argos.flush();

    await vi.advanceTimersByTimeAsync(75_000);
    expect(await flushed).toBe(false);
    answers = [];
    expect(await argos.flush()).toBe(true);
    expect(names(sent.length - 1)).toEqual(['order_placed']);
  });

  it('drops what ingest refused, and still sends the rest', async () => {
    answers = [answer(400)];
    const argos = server(...Array.from({ length: 1_001 }, (_, i) => `event_${String(i)}`));

    expect(await argos.flush()).toBe(false);
    expect(sent.map((batch) => batch.length)).toEqual([1_000, 1]);
    expect(await argos.flush()).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it('is as silent after a 503 that says how long', async () => {
    answers = [answer(503, { 'Retry-After': '120' })];
    const argos = server('order_1');
    expect(await argos.flush()).toBe(false);
    expect(await argos.flush()).toBe(false);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await argos.flush()).toBe(true);
    expect(names(1)).toEqual(['order_1']);
  });

  it('keeps what another flush collected while ingest asks for a moment', async () => {
    answers = [answer(503, { 'Retry-After': '2' })];
    const argos = server('first');
    const first = argos.flush();
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 5_000; i++) argos.visit(HEADERS)?.track(`event_${String(i)}`);
    const second = argos.flush();
    await vi.advanceTimersByTimeAsync(2_000);
    expect([await first, await second]).toEqual([true, false]);
    expect(await argos.flush()).toBe(true);
    expect(new Set(sent.flat().map((event) => event.name)).size).toBe(5_001);
  });

  it('keeps everything up to its limit while ingest is away', async () => {
    answers = [answer(429, { 'Retry-After': '3600' })];
    const argos = initServer({ dsn: DSN, heartbeat: false, maxBufferSize: 15_000 });
    for (let i = 0; i < 15_000; i++) argos.visit(HEADERS)?.track(`event_${String(i)}`);

    expect(await argos.flush()).toBe(false);
    argos.visit(HEADERS)?.track('one_more');
    expect(argos.dropped).toBe(1);
    // The hour it asks for counts as 15 minutes.
    await vi.advanceTimersByTimeAsync(900_000);
    // It says that one was dropped since the last flush, though it sent the rest.
    expect(await argos.flush()).toBe(false);
    expect(sent[1]).toHaveLength(1_000);
    expect(sent.slice(1).flat()).toHaveLength(15_000);
  });

  it('holds a bounded number of events when nobody flushes, and says what it dropped', async () => {
    const argos = initServer({ dsn: DSN, heartbeat: false, maxBufferSize: 3 });
    for (let i = 0; i < 5; i++) argos.visit(HEADERS)?.track(`event_${String(i)}`);
    expect(argos.dropped).toBe(2);
    expect(await argos.flush()).toBe(false);
    expect(await argos.flush()).toBe(true);
    expect(names(0)).toEqual(['event_2', 'event_3', 'event_4']);
    expect(sent[0]?.at(-1)?.props).toEqual({ 'argos.dropped_events': 2 });
  });

  it('splits what one request cannot carry', async () => {
    const argos = initServer({ dsn: DSN, heartbeat: false });
    for (let i = 0; i < 100; i++) argos.visit(HEADERS)?.track('big', { note: 'x'.repeat(15_000) });

    expect(await argos.flush()).toBe(true);
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.flat()).toHaveLength(100);
  });

  it('drops an event that is not JSON, and only that one', async () => {
    const argos = server('order_1');
    argos.visit(HEADERS)?.track('bad', { id: 10n as unknown as number });
    argos.visit(HEADERS)?.track('order_2');

    expect(await argos.flush()).toBe(true);
    expect(names(0)).toEqual(['order_1', 'order_2']);
  });

  it('does not say delivered while another flush still holds events', async () => {
    answers = Array.from({ length: 5 }, () => answer(503));
    const argos = server('order_placed');
    const first = argos.flush();
    const atShutdown = argos.flush();

    await vi.advanceTimersByTimeAsync(20_000);
    expect(await first).toBe(false);
    expect(await atShutdown).toBe(false);
    expect(await argos.flush()).toBe(true);
    expect(names(sent.length - 1)).toEqual(['order_placed']);
  });

  it('does not wait forever for a flush that never settles', async () => {
    const argos = server('order_placed');
    (argos as unknown as { flushing: Set<Promise<boolean>> }).flushing.add(
      new Promise<boolean>(() => undefined),
    );
    const flushed = argos.flush();

    await vi.advanceTimersByTimeAsync(61_000);
    expect(await flushed).toBe(false);
  });

  it('leaves ingest alone until the time it asked for, however many flushes come', async () => {
    answers = [answer(429, { 'Retry-After': '3600' })];
    const argos = server('one');
    await argos.flush();
    for (let i = 0; i < 20; i++) {
      argos.visit(HEADERS)?.track('more');
      expect(await argos.flush()).toBe(false);
    }
    expect(sent).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(await argos.flush()).toBe(true);
    expect(sent[1]).toHaveLength(21);
  });

  it('keeps the order when two flushes fail', async () => {
    answers = Array.from({ length: 10 }, () => answer(503));
    const argos = server('one');
    const first = argos.flush();
    await vi.advanceTimersByTimeAsync(10);
    argos.visit(HEADERS)?.track('two');
    const second = argos.flush();
    await vi.advanceTimersByTimeAsync(10);
    argos.visit(HEADERS)?.track('three');
    await vi.advanceTimersByTimeAsync(30_000);
    await Promise.all([first, second]);

    expect(await argos.flush()).toBe(true);
    expect(names(sent.length - 1)).toEqual(['one', 'two', 'three']);
  });
});
