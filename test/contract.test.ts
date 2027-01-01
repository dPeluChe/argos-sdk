import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initAgents } from '../src/agents/index.js';
import { ArgosClient } from '../src/client.js';
import { initServer } from '../src/server/index.js';

declare const __ARGOS_VERSION__: string;

// What this SDK puts on the wire. argos-workers sends the same file to its real
// handlers: after a change here, copy it there. See docs/DEVELOPMENT.md.
const FILE = 'contract/wire.json';
const DSN = 'https://0123456789abcdef0123456789abcdef@ingest.example.com/42';
const KEY = new URL(DSN).username;
const HEADERS = {
  traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
  baggage:
    'argos.session_id=0192f3a7-1c2e-7c31-9a1e-6f0b8c2d4e5a,argos.anon_id=3f2504e0-4f89-11d3-9a0c-0305e82c3301',
};

interface Sent {
  name: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

let sent: Sent[] = [];
let scene = '';

function record(address: string, headers: Record<string, string>, body: string): void {
  const url = new URL(address);
  const text = body.replaceAll(`"${__ARGOS_VERSION__}"`, '"0.0.0"');
  sent.push({ name: scene, path: url.pathname + url.search, headers, body: JSON.parse(text) });
}

beforeEach(() => {
  sent = [];
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2027, 0, 1, 12));
  vi.stubEnv('TZ', 'America/Mexico_City');
  let drawn = 0;
  vi.spyOn(crypto, 'getRandomValues').mockImplementation((bytes) => {
    drawn += 1;
    const view = bytes as unknown as Uint8Array;
    for (let i = 0; i < view.length; i++) view[i] = (drawn * 31 + i * 7) % 256;
    return bytes;
  });
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    record(url, init.headers as Record<string, string>, init.body as string);
    return Promise.resolve(new Response('{}', { status: 202 }));
  });
  vi.stubGlobal('navigator', {
    sendBeacon: (url: string, body: string) => {
      record(url, { 'Content-Type': 'text/plain;charset=UTF-8' }, body);
      return true;
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function browser(): Promise<void> {
  scene = 'browser';
  const client = new ArgosClient({ dsn: DSN, environment: 'staging', release: 'web@1.4.0' });
  client.pageview('/precios?token=letmein');
  client.identify('user-7');
  client.account('acme');
  client.track('compra', { total: 12.5, moneda: 'MXN' });
  client.notFound('/no-existe');
  await client.flush();

  scene = 'browser, at the limit of each text';
  client.identify('ñ'.repeat(300));
  client.account('🙂'.repeat(300));
  client.track('é'.repeat(300), { texto: '🙂'.repeat(3_000) });
  await client.flush();

  scene = 'browser, page closed';
  client.track('leaving');
  globalThis.dispatchEvent(new Event('pagehide'));
  client.close();
  await vi.advanceTimersByTimeAsync(0);
}

async function server(): Promise<void> {
  scene = 'server';
  const argos = initServer({
    dsn: DSN,
    environment: 'staging',
    release: 'api@2.0.0',
    heartbeatInterval: 60_000,
  });
  argos.visit(HEADERS)?.track('order_placed', { total: 12.5 });
  argos.aiVisit({
    method: 'GET',
    url: 'https://app.example.com/docs/start',
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)' },
  });
  await vi.advanceTimersByTimeAsync(0);
  await argos.flush();
  argos.close();
}

async function agents(): Promise<void> {
  scene = 'agents';
  const argos = initAgents({ dsn: DSN, environment: 'staging', release: 'agent@1.0.0' });
  await vi.advanceTimersByTimeAsync(0);
  const turn = argos.turn({ agent: 'tasky', userId: 'user-7', accountId: 'acme' });
  turn
    .model({ provider: 'anthropic', model: 'claude-sonnet-5-6' })
    .end({ inputTokens: 1200, outputTokens: 80, cachedInputTokens: 1000, costUsd: 0.0042 });
  turn.tool({ name: 'search' }).end({ arguments: { q: 'canchas' }, error: new Error('timeout') });
  turn.end({ input: 'hola', output: 'listo' });
  await argos.flush();
}

it('sends what argos-workers is tested against', async () => {
  await browser();
  await server();
  await agents();
  const now = `${JSON.stringify(sent, null, 2)}\n`.replaceAll(KEY, 'PUBLIC_KEY');
  if (process.env.UPDATE_CONTRACT) writeFileSync(FILE, now);
  expect(now, 'the wire changed: npm run contract, and copy the file to argos-workers').toBe(
    readFileSync(FILE, 'utf8'),
  );
});
