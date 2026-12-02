import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgosClient } from '../src/client.js';
import { ArgosServer } from '../src/server/index.js';
import { DeprecationCollector, matchPattern } from '../src/deprecations.js';
import { close, flush, init } from '../src/index.js';
import type { EventBatch, InitOptions, Props } from '../src/types.js';

const DSN = 'https://a1b2c3@ingest.argos.dev/42';

let fetchMock: ReturnType<typeof vi.fn>;

function sentEvents() {
  return fetchMock.mock.calls.flatMap((call) => {
    const url = call[0] as string;
    if (!url.includes('/events/')) return [];
    return (JSON.parse((call[1] as RequestInit).body as string) as EventBatch).events;
  });
}

/** Silences the console before a collector wraps it: the wrapper then calls
 * this spy as "the original", which is also how passthrough is asserted. */
function silenceConsole() {
  return vi.spyOn(console, 'warn').mockImplementation(() => {});
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  close();
  vi.unstubAllGlobals();
});

describe('matchPattern', () => {
  it('fires on the phrases the wild sends', () => {
    expect(matchPattern('Fenced Frame API is deprecated and scheduled for removal.')).toBe(
      'deprecat',
    );
    expect(matchPattern('The DrawingManager feature will be removed in May.')).toBe(
      'will be removed',
    );
    expect(matchPattern('This option will be removed in a future release.')).toBe(
      'will be removed',
    );
    expect(matchPattern('Old syntax will be removed in v4.0')).toBe('will be removed');
    expect(matchPattern('This endpoint is being sunset.')).toBe('sunset');
    expect(matchPattern('The obsolete attribute was ignored.')).toBe('obsolete');
    expect(matchPattern('IE11 is no longer supported')).toBe('no longer supported');
  });

  it('needs a subject word in the same sentence for the loose phrases', () => {
    expect(matchPattern('Your account will be removed')).toBeUndefined();
    expect(matchPattern('Office moved to Sunset Blvd')).toBeUndefined();
    expect(matchPattern('Obsolete cache entry evicted')).toBeUndefined();
    expect(matchPattern('Check the api. Your account will be removed')).toBeUndefined();
  });

  it('is case-insensitive and honours extra patterns as substrings', () => {
    expect(matchPattern('This Feature Is DEPRECATED')).toBe('deprecat');
    expect(matchPattern('canasta removed soon', ['canasta'])).toBe('canasta');
    expect(
      matchPattern('Google Maps JavaScript API warning: RetiredVersion https://x', [
        'retiredversion',
      ]),
    ).toBe('retiredversion');
  });

  it('leaves ordinary warnings alone', () => {
    expect(matchPattern('disk usage at 90%')).toBeUndefined();
    expect(matchPattern('')).toBeUndefined();
  });
});

describe('the console capturer', () => {
  it('passes the console through untouched and reports a match once', () => {
    const quiet = silenceConsole();
    const emit = vi.fn<(props: Props) => boolean>(() => true);
    const collector = new DeprecationCollector(emit);
    collector.start();

    console.warn('Google Maps: DrawingManager is deprecated and will be removed.');
    console.warn('Google Maps: DrawingManager is deprecated and will be removed.');
    console.warn('disk usage at 90%');

    // The page's console keeps working exactly as before the wrap.
    expect(quiet).toHaveBeenCalledTimes(3);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toMatchObject({ origin: 'console', pattern: 'deprecat' });
    expect((emit.mock.calls[0][0] as { message: string }).message).toContain('DrawingManager');

    collector.stop();
    quiet.mockRestore();
  });

  it('reports once when two live collectors wrap the console', () => {
    const quiet = silenceConsole();
    const first = vi.fn<(props: Props) => boolean>(() => true);
    const second = vi.fn<(props: Props) => boolean>(() => true);
    const a = new DeprecationCollector(first);
    const b = new DeprecationCollector(second);
    a.start();
    b.start();

    console.warn('Google Maps: DrawingManager is deprecated and will be removed.');

    expect(first.mock.calls.length + second.mock.calls.length).toBe(1);
    b.stop();
    a.stop();
    quiet.mockRestore();
  });

  it('reports again in a fresh tab session', () => {
    const quiet = silenceConsole();
    const emit = vi.fn<(props: Props) => boolean>(() => true);
    const first = new DeprecationCollector(emit);
    first.start();
    console.warn('X is deprecated');
    first.stop();

    sessionStorage.clear();
    const second = new DeprecationCollector(emit);
    second.start();
    console.warn('X is deprecated');
    second.stop();
    quiet.mockRestore();

    expect(emit).toHaveBeenCalledTimes(2);
  });
  it('leaves a console.warn wrapper installed after its own in place', () => {
    const quiet = silenceConsole();
    const collector = new DeprecationCollector(() => true);
    collector.start();
    const later = (): void => undefined;
    console.warn = later;
    collector.stop();
    expect(console.warn).toBe(later);
    quiet.mockRestore();
  });

  it('restores the original console.warn when its wrapper is still on top', () => {
    const quiet = silenceConsole();
    const collector = new DeprecationCollector(() => true);
    collector.start();
    expect(console.warn).not.toBe(quiet);
    collector.stop();
    expect(console.warn).toBe(quiet);
    quiet.mockRestore();
  });
});

describe('the ReportingObserver capturer', () => {
  it('maps the engine report onto the wire props', () => {
    const callbacks: Array<(reports: unknown[]) => void> = [];
    class FakeObserver {
      constructor(callback: (reports: unknown[]) => void) {
        callbacks.push(callback);
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ReportingObserver', FakeObserver);

    const emit = vi.fn<(props: Props) => boolean>(() => true);
    const collector = new DeprecationCollector(emit);
    collector.start();
    expect(callbacks.length).toBe(1);

    callbacks[0]([
      {
        type: 'deprecation',
        url: 'https://app.example.com/map?token=secret#top',
        body: {
          id: 'FencedFrame',
          message: 'Fenced Frame API is deprecated and scheduled for removal.',
          sourceFile: 'https://cdn.example.com/bundle.js?v=abc&sig=secret',
          lineNumber: 12,
          anticipatedRemoval: '2027-03-01T00:00:00.000Z',
        },
      },
      { type: 'deprecation', body: null },
      { type: 'intervention', body: { message: 'deprecated word, wrong type' } },
    ]);

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toEqual({
      message: 'Fenced Frame API is deprecated and scheduled for removal.',
      origin: 'reporting-observer',
      url: 'https://app.example.com/map',
      feature: 'FencedFrame',
      source_file: 'https://cdn.example.com/bundle.js',
      line: 12,
      anticipate_removal: '2027-03-01',
    });
    collector.stop();
  });

  it('stays quiet where the API does not exist', () => {
    const collector = new DeprecationCollector(() => true);
    expect(() => {
      collector.start();
    }).not.toThrow();
    collector.stop();
  });
});

describe('the browser client wiring', () => {
  it('sends a captured warning as a deprecation event with the visit attached', async () => {
    const quiet = silenceConsole();
    init({ dsn: DSN, deprecations: true, heartbeat: false });

    console.warn('Google Maps JavaScript API: DrawingManager is deprecated.');
    await flush();
    close();
    quiet.mockRestore();

    const event = sentEvents().find((candidate) => candidate.kind === 'deprecation');
    expect(event).toMatchObject({
      kind: 'deprecation',
      name: 'deprecation',
      platform: 'browser',
      props: { origin: 'console', pattern: 'deprecat' },
    });
    // The spine a browser warning can carry is the point: it answers who the
    // removal will hit.
    if (event?.kind !== 'deprecation') throw new Error('expected a deprecation event');
    expect(event.session_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(event.anon_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('stores nothing while consent is pending and reports the warning once granted', async () => {
    const quiet = silenceConsole();
    const client = new ArgosClient({
      dsn: DSN,
      deprecations: true,
      requireConsent: true,
      heartbeat: false,
    });

    console.warn('Something is deprecated.');
    await client.flush();
    expect(sentEvents().filter((candidate) => candidate.kind === 'deprecation')).toHaveLength(0);
    expect(sessionStorage.getItem('argos.deprecations.seen')).toBeNull();

    client.grantConsent();
    console.warn('Something is deprecated.');
    await client.flush();
    client.close();
    quiet.mockRestore();

    expect(sentEvents().filter((candidate) => candidate.kind === 'deprecation')).toHaveLength(1);
  });
});

describe('the server capturer', () => {
  type NodeWarning = Error & { code?: string };
  const warn = (message: string, extra: Partial<NodeWarning> = {}): void => {
    process.emit(
      'warning',
      Object.assign(new Error(message), { name: 'DeprecationWarning', ...extra }),
    );
  };
  const servers: ArgosServer[] = [];
  const start = (options: Partial<InitOptions> = {}): ArgosServer => {
    const server = new ArgosServer({ dsn: DSN, deprecations: true, heartbeat: false, ...options });
    servers.push(server);
    return server;
  };
  const deprecations = () => sentEvents().filter((candidate) => candidate.kind === 'deprecation');

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  it('reports a DeprecationWarning without inventing a visit', async () => {
    const server = start({ release: 'api@2.0.0' });
    warn('The url.parse() API is deprecated.', { code: 'DEP0025' });
    await server.flush();

    const event = deprecations()[0];
    expect(event).toMatchObject({
      kind: 'deprecation',
      name: 'deprecation',
      platform: 'server',
      release: 'api@2.0.0',
      props: {
        origin: 'server',
        feature: 'DEP0025',
        message: 'The url.parse() API is deprecated.',
      },
    });
    expect(event.session_id).toBeUndefined();
    expect(event.anon_id).toBeUndefined();
  });

  it('ignores the runtime warnings that are not deprecations', async () => {
    const server = start();
    process.emit(
      'warning',
      Object.assign(new Error('Possible memory leak'), { name: 'MaxListenersExceededWarning' }),
    );
    await server.flush();
    expect(deprecations()).toHaveLength(0);
  });

  it('caps the stack like the message', async () => {
    const server = start();
    warn('Stack API is deprecated.', { stack: 'x'.repeat(10_000) });
    await server.flush();
    expect((deprecations()[0].props?.stack as string).length).toBe(2_000);
  });

  it('adds one process listener however many times it is initialised', () => {
    start();
    const listeners = process.listenerCount('warning');
    for (let i = 0; i < 5; i++) start();
    expect(process.listenerCount('warning')).toBe(listeners);
  });

  it('hands the warnings to the latest instance and stops after close', async () => {
    const first = start();
    const second = start();
    warn('Handover API is deprecated.');
    await first.flush();
    expect(deprecations()).toHaveLength(0);
    await second.flush();
    expect(deprecations()).toHaveLength(1);

    second.close();
    warn('Closed API is deprecated.');
    await second.flush();
    expect(deprecations()).toHaveLength(1);
  });

  it('never throws where process.on does not exist', () => {
    const state = (globalThis as unknown as Record<symbol, { listening: boolean } | undefined>)[
      Symbol.for('argos.server.warnings')
    ];
    const listening = state?.listening ?? false;
    if (state) state.listening = false;
    const on = process.on.bind(process);
    Object.defineProperty(process, 'on', { value: undefined, configurable: true, writable: true });
    try {
      expect(() => start()).not.toThrow();
    } finally {
      process.on = on;
      if (state) state.listening = listening;
    }
  });
});
