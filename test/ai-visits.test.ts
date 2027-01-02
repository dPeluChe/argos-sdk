import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initServer, type IncomingRequest } from '../src/server/index.js';
import type { EventBatch } from '../src/types.js';

const DSN = 'https://0123456789abcdef0123456789abcdef@ingest.example.com/42';
const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const CHATGPT =
  'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot';

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

function server() {
  return initServer({ dsn: DSN, heartbeat: false, environment: 'staging', release: 'web@1' });
}

function request(url: string, headers: Record<string, string>, method = 'GET') {
  return new Request(url, { headers, method });
}

async function sent(argos: ReturnType<typeof server>): Promise<EventBatch['events']> {
  await argos.flush();
  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return (JSON.parse(init.body as string) as EventBatch).events;
}

describe('visits of AI agents', () => {
  it('queues one with the path, who it says it is and the status, and no session', async () => {
    const argos = server();
    const visit = request('https://app.test/pricing?plan=pro&token=not-hex#top', {
      'user-agent': CHATGPT,
    });

    expect(argos.aiVisit(visit, { status: 200 })).toBe(true);

    const [event] = await sent(argos);
    expect(event).toMatchObject({
      kind: 'ai_visit',
      platform: 'server',
      environment: 'staging',
      release: 'web@1',
      props: { path: '/pricing', user_agent: CHATGPT, status: 200 },
    });
    expect(event).not.toHaveProperty('session_id');
    expect(JSON.stringify(event)).not.toContain('not-hex');
  });

  it.each([
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.4; +https://openai.com/gptbot',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.4; +https://openai.com/searchbot',
    'Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
    'Claude-User/1.0',
    'Claude-Agent/1.0',
    'Mozilla/5.0 (compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)',
    'Mozilla/5.0 (compatible; MistralAI-Index/1.0; +https://docs.mistral.ai/robots)',
    'Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs)',
    'meta-externalfetcher/1.1',
    'Mozilla/5.0 (compatible; Amzn-User/0.1) Chrome/143.0.0.0 Safari/537.36',
    'DuckAssistBot/1.2; (+http://duckduckgo.com/duckassistbot.html)',
    'Mozilla/5.0 (compatible; SomebodyNew-User/1.0)',
  ])('recognises %s', (userAgent) => {
    expect(server().aiVisit(request('https://app.test/', { 'user-agent': userAgent }))).toBe(true);
  });

  it.each([
    CHROME,
    'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'facebookexternalhit/1.1',
    'curl/8.7.1',
    '',
  ])('leaves %s alone', (userAgent) => {
    expect(server().aiVisit(request('https://app.test/', { 'user-agent': userAgent }))).toBe(false);
  });

  it('recognises a signed agent that looks like Chrome', async () => {
    const argos = server();
    const visit = request('https://app.test/', {
      'user-agent': CHROME,
      'signature-agent': '"https://chatgpt.com"',
    });

    expect(argos.aiVisit(visit)).toBe(true);

    const [event] = await sent(argos);
    expect(event.props).toEqual({
      path: '/',
      user_agent: CHROME,
      signature_agent: '"https://chatgpt.com"',
    });
  });

  it('skips what is not a page', () => {
    const argos = server();
    const agent = { 'user-agent': CHATGPT };

    expect(argos.aiVisit(request('https://app.test/app.js?v=2', agent))).toBe(false);
    expect(argos.aiVisit(request('https://app.test/logo.WEBP', agent))).toBe(false);
    expect(argos.aiVisit(request('https://app.test/buy', agent, 'POST'))).toBe(false);
    for (const path of [
      'robots.txt',
      'sitemap.xml',
      'sitemap-2.xml',
      'sitemap/0.xml',
      'feed.xml',
      '_next/image?url=%2Fa',
    ])
      expect(argos.aiVisit(request(`https://app.test/${path}`, agent))).toBe(false);
    expect(argos.aiVisit(request('https://app.test/llms.txt', agent))).toBe(true);
    expect(argos.aiVisit({ headers: agent })).toBe(false);
  });

  it('takes a person in the desktop app of a vendor for a person', () => {
    const argos = initServer({ dsn: DSN, heartbeat: false });
    const app =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Claude/1.0.1307 Chrome/138.0.0.0 Electron/37.2.0 Safari/537.36';

    expect(argos.aiVisit({ url: '/docs', headers: { 'user-agent': app } })).toBe(false);
  });

  it('reads headers in any case, and a URL object', async () => {
    const argos = server();
    const url = new URL('https://app.test/a?b=1');

    expect(argos.aiVisit({ url, headers: { 'User-Agent': CHATGPT } })).toBe(true);

    expect((await sent(argos))[0]?.props?.path).toBe('/a');
  });

  it('never throws inside the request of the app', () => {
    const argos = server();
    const odd = [
      undefined,
      {},
      { url: '/', headers: null },
      { url: '/', headers: () => ({}) },
      { url: '/', headers: { get: () => ['"https://chatgpt.com"'] } },
    ];

    for (const request of odd) {
      expect(() => argos.aiVisit(request as unknown as IncomingRequest)).not.toThrow();
    }
  });

  it("reads node's request, and the whole path behind an Express router", async () => {
    const argos = server();
    const req = { method: 'GET', url: '/7?x=1', originalUrl: '/blog/7?x=1' };

    expect(argos.aiVisit({ ...req, headers: { 'user-agent': CHATGPT } })).toBe(true);

    const [event] = await sent(argos);
    expect(event.props?.path).toBe('/blog/7');
  });

  it('bounds what a hostile client can make it send', async () => {
    const argos = server();
    const headers = {
      'user-agent': `${CHATGPT}${'x'.repeat(5_000)}`,
      'signature-agent': 'y'.repeat(5_000),
    };

    expect(argos.aiVisit({ url: `/${'z'.repeat(5_000)}`, headers })).toBe(true);

    expect(JSON.stringify(await sent(argos)).length).toBeLessThan(1_500);
  });
});
