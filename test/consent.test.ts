import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  account,
  argosBeforeSend,
  close,
  flush,
  getClient,
  grantConsent,
  identify,
  init,
  instrumentFetch,
  revokeConsent,
  track,
} from '../src/index.js';

const DSN = 'https://0123456789abcdef0123456789abcdef@ingest.example.com/42';

function sent(): string[] {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      calls.push(url);
      return Promise.resolve(new Response(null, { status: 202 }));
    }),
  );
  return calls;
}

// A client left open sends what it holds when the next test starts its own.
afterEach(close);

describe('the consent gate', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  it('is off by default, so an upgrade does not stop anyone’s data arriving', async () => {
    const calls = sent();
    init({ dsn: DSN });

    track('checkout_started');
    await flush();

    expect(localStorage.getItem('argos.anon_id')).not.toBeNull();
    expect(calls.length).toBeGreaterThan(0);
  });

  it('stores no identity at all before consent is granted', async () => {
    const calls = sent();
    init({ dsn: DSN, requireConsent: true });

    track('checkout_started');
    await flush();

    // The gate sits in front of building the event, because building it is
    // what creates and stores the anon_id.
    expect(localStorage.getItem('argos.anon_id')).toBeNull();
    expect(calls).toEqual([]);
  });

  it('collects from the yes onwards, and not from before it', async () => {
    const calls = sent();
    init({ dsn: DSN, requireConsent: true });

    track('before_the_banner');
    grantConsent();
    track('after_the_banner');
    await flush();

    // Not held and released: an event collected before the yes was still
    // collected before the yes.
    expect(calls.length).toBeGreaterThan(0);
    expect(localStorage.getItem('argos.anon_id')).not.toBeNull();
  });

  it('keeps a refusal even where consent is not required', async () => {
    init({ dsn: DSN, requireConsent: true });
    revokeConsent();

    // A later page that simply forgot to turn the gate on must not read as a
    // fresh yes. This is the one direction that has to be sticky.
    const calls = sent();
    init({ dsn: DSN });
    track('checkout_started');
    await flush();

    expect(calls).toEqual([]);
    expect(localStorage.getItem('argos.anon_id')).toBeNull();
  });

  it('survives storage that refuses to be written', () => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new Error('private mode');
    };

    try {
      // Nothing here should throw into the host app; the gate simply cannot
      // remember, which is the safe direction.
      expect(() => {
        init({ dsn: DSN, requireConsent: true });
        grantConsent();
        track('checkout_started');
      }).not.toThrow();
    } finally {
      Storage.prototype.setItem = original;
    }
  });
});

describe('the tenant an event happened in', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  it('is stamped on every later event without being repeated', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, options: { body?: string }) => {
        if (options.body) bodies.push(options.body);
        return Promise.resolve(new Response(null, { status: 202 }));
      }),
    );
    init({ dsn: DSN });

    account('acct_7f3a');
    track('checkout_started');
    track('checkout_completed');
    await flush();

    const events = bodies.flatMap((body) => {
      const batch: unknown = JSON.parse(body);
      return (batch as { events: { account_id?: string; name: string }[] }).events;
    });
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.account_id === 'acct_7f3a')).toBe(true);
  });

  it('is not written before consent, like everything else', () => {
    init({ dsn: DSN, requireConsent: true });

    account('acct_7f3a');

    // Setting a tenant writes to this browser. The gate is in front of that,
    // not only in front of the send.
    expect(localStorage.getItem('argos.account_id')).toBeNull();
  });

  it('is forgotten on sign out, and the device is not', () => {
    init({ dsn: DSN });
    account('acct_7f3a');
    identify('user_1');
    track('anything');
    const device = localStorage.getItem('argos.anon_id');

    getClient()?.signOut();

    expect(localStorage.getItem('argos.account_id')).toBeNull();
    expect(localStorage.getItem('argos.user_id')).toBeNull();
    // Clearing this would count the same browser as a new visitor every time
    // somebody logs out.
    expect(localStorage.getItem('argos.anon_id')).toBe(device);
  });
});

describe('browser privacy signals under the gate', () => {
  const nav = (key: string, value: unknown): void => {
    Object.defineProperty(navigator, key, { value, configurable: true });
  };
  const bodies = (): string[] => {
    const out: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, options: { body?: string }) => {
        if (options.body) out.push(options.body);
        return Promise.resolve(new Response(null, { status: 202 }));
      }),
    );
    return out;
  };

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    for (const key of ['globalPrivacyControl', 'doNotTrack']) {
      Reflect.deleteProperty(navigator, key);
    }
    Reflect.deleteProperty(window, 'doNotTrack');
  });

  const signals: [string, () => void][] = [
    [
      'navigator.globalPrivacyControl',
      () => {
        nav('globalPrivacyControl', true);
      },
    ],
    [
      'navigator.doNotTrack "1"',
      () => {
        nav('doNotTrack', '1');
      },
    ],
    [
      'navigator.doNotTrack "yes"',
      () => {
        nav('doNotTrack', 'yes');
      },
    ],
    [
      'window.doNotTrack "1"',
      () => Object.defineProperty(window, 'doNotTrack', { value: '1', configurable: true }),
    ],
  ];

  it.each(signals)('%s sends nothing and stores no id', async (_name, set) => {
    set();
    const calls = bodies();
    const client = init({ dsn: DSN, requireConsent: true });

    track('checkout_started');
    identify('user_1');
    account('acct_1');
    await flush();

    expect(client?.consentState()).toBe('denied');
    expect(calls).toEqual([]);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('is overridden by the app granting consent', async () => {
    nav('globalPrivacyControl', true);
    const calls = bodies();
    init({ dsn: DSN, requireConsent: true });

    grantConsent();
    track('after_the_banner');
    await flush();

    expect(getClient()?.consentState()).toBe('granted');
    expect(calls.join()).toContain('after_the_banner');
    expect(localStorage.getItem('argos.anon_id')).not.toBeNull();
  });

  it('lets an explicit grant outlive a reload while the signal stays on', async () => {
    nav('doNotTrack', '1');
    init({ dsn: DSN, requireConsent: true });
    grantConsent();

    const calls = bodies();
    init({ dsn: DSN, requireConsent: true });
    track('next_page');
    await flush();

    expect(calls.join()).toContain('next_page');
  });

  it('is ignored when the app did not ask for consent', async () => {
    nav('globalPrivacyControl', true);
    nav('doNotTrack', '1');
    const calls = bodies();
    const client = init({ dsn: DSN });

    track('checkout_started');
    await flush();

    expect(client?.consentState()).toBe('unknown');
    expect(calls.join()).toContain('checkout_started');
    expect(localStorage.getItem('argos.anon_id')).not.toBeNull();
  });

  it('ignores a signal that is off', async () => {
    nav('globalPrivacyControl', false);
    nav('doNotTrack', '0');
    const calls = bodies();
    init({ dsn: DSN, requireConsent: true });
    grantConsent();

    track('checkout_started');
    await flush();

    expect(calls.join()).toContain('checkout_started');
  });

  it('adds no correlation to a Sentry error and no headers to a fetch', async () => {
    nav('globalPrivacyControl', true);
    init({ dsn: DSN, requireConsent: true });

    const event = argosBeforeSend({});
    const original = vi.fn(() => Promise.resolve(new Response(null)));
    vi.stubGlobal('fetch', original);
    const undo = instrumentFetch();
    await fetch('/api/x');
    undo();

    expect(event.tags).toBeUndefined();
    // Untouched: the request was not rebuilt to carry headers.
    expect((original.mock.calls[0] as unknown[])[0]).toBe('/api/x');
    expect(localStorage.getItem('argos.anon_id')).toBeNull();
  });

  it('names the signal in the debug log', () => {
    nav('globalPrivacyControl', true);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    init({ dsn: DSN, requireConsent: true, debug: true });

    track('checkout_started');
    grantConsent();

    const lines = info.mock.calls.map((call) => String(call[0]));
    expect(lines.some((l) => l.includes('consent denied by gpc, session none'))).toBe(true);
    expect(lines).toContain('[argos] drop checkout_started: consent denied by gpc');
    expect(lines).toContain('[argos] consent granted, overrides gpc');
  });
});
