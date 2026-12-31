import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  account,
  close,
  correlation,
  flush,
  grantConsent,
  identify,
  init,
  pageview,
  revokeConsent,
  track,
  traceHeaders,
} from '../src/index.js';
import { Outbox } from '../src/outbox.js';
import { createStore } from '../src/storage.js';
import type { ArgosEvent } from '../src/types.js';

const DSN = 'https://0123456789abcdef0123456789abcdef@ingest.example.com/42';

let bodies: string[];
let answer: () => Promise<Response>;

function stored(): string[] {
  return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? '').sort();
}

function sentNames(): string[] {
  return bodies.flatMap((body) => {
    const { events = [] } = JSON.parse(body) as { events?: ArgosEvent[] };
    return events.map((event) => event.name);
  });
}

/** What another tab does: only the storage and its event reach this one. */
function otherTab(decision: 'granted' | 'denied'): void {
  if (decision === 'denied') localStorage.clear();
  localStorage.setItem('argos.consent', decision);
  globalThis.dispatchEvent(
    Object.assign(new Event('storage'), { key: 'argos.consent', newValue: decision }),
  );
}

function leave(): void {
  globalThis.dispatchEvent(new Event('pagehide'));
}

function goTo(path: string): void {
  globalThis.history.pushState({}, '', path);
}

function waiting(name: string): ArgosEvent {
  return {
    event_id: `id-${name}`,
    event_time: new Date().toISOString(),
    kind: 'product',
    name,
  } as ArgosEvent;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  bodies = [];
  answer = () => Promise.resolve(new Response('{}', { status: 202 }));
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, request?: { body?: string }) => {
      if (request?.body) bodies.push(request.body);
      return answer();
    }),
  );
  vi.stubGlobal('navigator', {
    sendBeacon: (_url: string, body: string) => {
      bodies.push(body);
      return true;
    },
  });
});

afterEach(() => {
  close();
  goTo('/');
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('withdrawing consent', () => {
  it('leaves only the decision on the device', () => {
    init({ dsn: DSN, requireConsent: true });
    grantConsent();
    identify('user-1');
    account('acme');
    pageview('/a');
    expect(stored()).toContain('argos.anon_id');

    revokeConsent();

    expect(stored()).toEqual(['argos.consent']);
    expect(localStorage.getItem('argos.consent')).toBe('denied');
  });

  it('writes nothing when the page is left', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    init({ dsn: DSN, requireConsent: true });
    grantConsent();
    pageview('/a');
    await vi.advanceTimersByTimeAsync(10_000);

    revokeConsent();
    bodies = [];
    leave();

    expect(stored()).toEqual(['argos.consent']);
    expect(bodies).toEqual([]);
  });

  it('drops the events that had not left', async () => {
    init({ dsn: DSN, requireConsent: true });
    grantConsent();
    track('bought');

    revokeConsent();
    await flush();
    leave();

    expect(sentNames()).not.toContain('bought');
  });

  it('stops the retries of a batch and of an identify', async () => {
    vi.useFakeTimers();
    init({ dsn: DSN, requireConsent: true, heartbeat: false });
    grantConsent();
    answer = () => Promise.resolve(new Response('', { status: 503 }));
    track('bought');
    identify('user-1');
    void flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(bodies).toHaveLength(2);

    revokeConsent();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(bodies).toHaveLength(2);
    expect(stored()).toEqual(['argos.consent']);
  });

  it('stops the retries of the heartbeat', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-01T10:00:00Z'));
    answer = () => Promise.resolve(new Response('', { status: 503 }));
    init({ dsn: DSN, requireConsent: true });
    grantConsent();
    await vi.advanceTimersByTimeAsync(0);
    expect(bodies).toHaveLength(1);

    revokeConsent();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(bodies).toHaveLength(1);
  });

  it('does not send later, under a new yes, what was collected before the refusal', async () => {
    vi.useFakeTimers();
    init({ dsn: DSN, requireConsent: true, heartbeat: false });
    grantConsent();
    answer = () => Promise.resolve(new Response('', { status: 503 }));
    track('bought');
    void flush();
    await vi.advanceTimersByTimeAsync(0);
    revokeConsent();
    grantConsent();
    bodies = [];
    await vi.advanceTimersByTimeAsync(120_000);
    leave();

    expect(sentNames()).not.toContain('bought');
  });

  it('gives no ids to who asks for them', () => {
    init({ dsn: DSN, requireConsent: true });
    grantConsent();
    expect(correlation()).toBeDefined();
    expect(traceHeaders()).toBeDefined();

    revokeConsent();

    expect(correlation()).toBeUndefined();
    expect(traceHeaders()).toBeUndefined();
    expect(stored()).toEqual(['argos.consent']);
  });

  it('forgets the warnings already seen in the tab', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    init({ dsn: DSN, requireConsent: true, deprecations: true });
    grantConsent();
    console.warn('oldThing is deprecated, use newThing instead');
    expect(sessionStorage.getItem('argos.deprecations.seen')).not.toBeNull();

    revokeConsent();

    expect(sessionStorage.length).toBe(0);
  });

  it('cleans up at the next start what an older version left behind', async () => {
    localStorage.setItem('argos.consent', 'denied');
    localStorage.setItem('argos.anon_id', 'old');
    localStorage.setItem('argos.user_id', 'user-1');
    new Outbox(createStore('localStorage')).save([waiting('old_event')]);

    init({ dsn: DSN });
    await flush();

    expect(stored()).toEqual(['argos.consent']);
    expect(bodies).toEqual([]);
  });

  it('gives new ids to a visitor who agrees again', () => {
    init({ dsn: DSN, requireConsent: true });
    grantConsent();
    track('first');
    const before = localStorage.getItem('argos.anon_id');

    revokeConsent();
    grantConsent();
    track('second');

    const after = localStorage.getItem('argos.anon_id');
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });
});

describe('a refusal in another tab', () => {
  it('is obeyed by a tab that still holds events, with or without the notice of it', async () => {
    init({ dsn: DSN, requireConsent: true });
    grantConsent();
    track('bought');

    localStorage.setItem('argos.consent', 'denied');
    leave();
    await flush();

    expect(sentNames()).not.toContain('bought');
    expect(localStorage.getItem('argos.outbox')).toBeNull();
  });

  it('stops the retries of this one', async () => {
    vi.useFakeTimers();
    init({ dsn: DSN, requireConsent: true, heartbeat: false });
    grantConsent();
    answer = () => Promise.resolve(new Response('', { status: 503 }));
    track('bought');
    identify('user-1');
    void flush();
    await vi.advanceTimersByTimeAsync(0);
    bodies = [];

    localStorage.setItem('argos.consent', 'denied');
    await vi.advanceTimersByTimeAsync(120_000);

    expect(bodies).toEqual([]);
  });

  it('leaves no old id in this one, even when that tab agreed again', () => {
    init({ dsn: DSN, requireConsent: true });
    grantConsent();
    identify('user-1');
    track('first');
    const before = localStorage.getItem('argos.anon_id');

    otherTab('denied');
    otherTab('granted');

    expect(correlation()?.argos_user_id).toBeUndefined();
    expect(correlation()?.argos_anon_id).not.toBe(before);
  });

  it('heard late, does not erase what that tab stored after agreeing again', () => {
    init({ dsn: DSN, requireConsent: true });
    grantConsent();
    identify('user-1');

    localStorage.clear();
    localStorage.setItem('argos.consent', 'granted');
    localStorage.setItem('argos.anon_id', 'new-anon');
    localStorage.setItem('argos.user_id', 'user-2');
    globalThis.dispatchEvent(
      Object.assign(new Event('storage'), { key: 'argos.consent', newValue: 'denied' }),
    );

    expect(localStorage.getItem('argos.anon_id')).toBe('new-anon');
    expect(correlation()).toMatchObject({ argos_anon_id: 'new-anon', argos_user_id: 'user-2' });
  });

  it('is no longer listened to after close', () => {
    init({ dsn: DSN, requireConsent: true });
    close();
    localStorage.setItem('argos.anon_id', 'of another client');
    globalThis.dispatchEvent(
      Object.assign(new Event('storage'), { key: 'argos.consent', newValue: 'denied' }),
    );
    expect(localStorage.getItem('argos.anon_id')).toBe('of another client');
  });
});

describe('the page where consent arrives', () => {
  const pageviews = (): string[] => sentNames().filter((name) => name === 'pageview');

  it('is counted once, and the ones before it never', async () => {
    goTo('/landing');
    init({ dsn: DSN, requireConsent: true, autoPageviews: { settleMs: 0 } });
    goTo('/pricing');

    grantConsent();
    grantConsent();
    pageview('/pricing');
    await flush();

    expect(pageviews()).toHaveLength(1);
    expect(bodies.join()).toContain('"path":"/pricing"');
    expect(bodies.join()).not.toContain('/landing');
  });

  it('is not counted again by a yes repeated on every load', async () => {
    localStorage.setItem('argos.consent', 'granted');
    init({ dsn: DSN, requireConsent: true, autoPageviews: true });
    grantConsent();
    await flush();

    expect(pageviews()).toHaveLength(1);
  });

  it('is not counted twice when consent is withdrawn and given back on it', async () => {
    init({ dsn: DSN, requireConsent: true, autoPageviews: true });
    grantConsent();
    await flush();
    revokeConsent();
    grantConsent();
    await flush();

    expect(pageviews()).toHaveLength(1);
  });

  it('is counted in every open tab, whichever got the yes', async () => {
    init({ dsn: DSN, requireConsent: true, autoPageviews: true });
    otherTab('granted');
    grantConsent();
    await flush();

    expect(pageviews()).toHaveLength(1);
  });

  it('can be reported by an app that sends its own page views', async () => {
    init({ dsn: DSN, requireConsent: true });
    pageview('/a');
    grantConsent();
    pageview('/a');
    await flush();

    expect(pageviews()).toHaveLength(1);
  });

  it('waits to be shown when it is prerendered', async () => {
    Object.defineProperty(document, 'prerendering', { configurable: true, value: true });
    init({ dsn: DSN, requireConsent: true, autoPageviews: true });
    grantConsent();
    await flush();
    expect(pageviews()).toHaveLength(0);

    Object.defineProperty(document, 'prerendering', { configurable: true, value: false });
    document.dispatchEvent(new Event('prerenderingchange'));
    await flush();
    expect(pageviews()).toHaveLength(1);
  });
});
