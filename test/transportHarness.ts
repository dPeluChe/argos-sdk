import { afterEach, beforeEach, vi } from 'vitest';
import { type TransportConfig } from '../src/transport.js';
import type { ArgosEvent, EventBatch } from '../src/types.js';

export const URL_ = 'https://ingest.argos.dev/api/42/events/';

export function config(overrides: Partial<TransportConfig> = {}): TransportConfig {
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
export function event(name = 'click'): ArgosEvent {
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

export function bodyOf(call: unknown[]): EventBatch {
  const init = call[1] as RequestInit;
  return JSON.parse(init.body as string) as EventBatch;
}

export let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  counter = 0;
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
