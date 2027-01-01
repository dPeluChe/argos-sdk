// @vitest-environment node
import { afterEach, beforeEach, vi } from 'vitest';
import { initAgents, type Agents, type AgentsOptions } from '../src/agents/index.js';

export const DSN = 'https://0123456789abcdef0123456789abcdef@ingest.example.com/42';
export const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
export const SPAN = '00f067aa0ba902b7';
export const SESSION = '0192f3a7-1c2e-7c31-9a1e-6f0b8c2d4e5a';
export const ANON = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
export const NOW = Date.UTC(2026, 10, 15, 12, 0, 0);

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: { key: string; value: Record<string, unknown> }[];
  status: { code: number; message?: string };
}
export interface Request {
  resourceSpans: {
    resource: { attributes: Span['attributes'] };
    scopeSpans: { scope: { name: string }; spans: Span[] }[];
  }[];
}

export let calls: { url: string; init: RequestInit; body: Request }[] = [];
let respond: () => Response;

export function attrs(list: Span['attributes']): Record<string, unknown> {
  return Object.fromEntries(list.map(({ key, value }) => [key, Object.values(value)[0]]));
}
export function spansOf(call = 0): Span[] {
  return calls[call]?.body.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
}
export function named(prefix: string, call = 0): Span {
  const span = spansOf(call).find((s) => s.name.startsWith(prefix));
  if (!span) throw new Error(`no span starting with ${prefix}`);
  return span;
}
export function agents(extra: Partial<AgentsOptions> = {}): Agents {
  return initAgents({
    dsn: DSN,
    environment: 'staging',
    release: '1.4.0',
    heartbeat: false,
    ...extra,
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(NOW);
  calls = [];
  respond = () => new Response('{}', { status: 200 });
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit) => {
      calls.push({ url, init, body: JSON.parse(init.body as string) as Request });
      return Promise.resolve(respond());
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

export function answerWith(answer: () => Response): void {
  respond = answer;
}
