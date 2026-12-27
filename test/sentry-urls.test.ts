import * as Sentry from '@sentry/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { argosBeforeSend, close, init } from '../src/index.js';

const DSN = 'https://a1b2c3@ingest.argos.dev/42';

interface Sent {
  request?: { url?: string; headers?: Record<string, string> };
  breadcrumbs?: { data?: Record<string, unknown> }[];
  exception?: { values?: { stacktrace?: { frames?: { filename?: string }[] } }[] };
  tags?: Record<string, unknown>;
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 202 })));
});

afterEach(() => {
  close();
  init({ dsn: DSN, heartbeat: false });
  close();
  vi.unstubAllGlobals();
});

function error(): {
  request: { url: string; query_string: string; headers: Record<string, string> };
  breadcrumbs: { data: Record<string, unknown> }[];
  exception: { values: { stacktrace: { frames: { filename: string }[] } }[] };
} {
  return {
    request: {
      url: 'https://a.test/pay?folio=A-91&page=2&token=8f3c',
      query_string: 'folio=A-91&page=2',
      headers: { Referer: 'https://a.test/list?Folio=A-90', Accept: '?folio=kept' },
    },
    breadcrumbs: [
      { data: { from: '/list?folio=A-90', to: '/pay?folio=A-91' } },
      { data: { url: '/api/pay?folio=A-91', status_code: 500 } },
      {} as { data: Record<string, unknown> },
    ],
    exception: {
      values: [{ stacktrace: { frames: [{ filename: 'https://a.test/pay?folio=A-91' }] } }],
    },
  };
}

const MASKED = {
  request: {
    url: 'https://a.test/pay?folio=[Filtered]&page=2&token=[Filtered]',
    query_string: 'folio=[Filtered]&page=2',
    headers: { Referer: 'https://a.test/list?Folio=[Filtered]', Accept: '?folio=kept' },
  },
  breadcrumbs: [
    { data: { from: '/list?folio=[Filtered]', to: '/pay?folio=[Filtered]' } },
    { data: { url: '/api/pay?folio=[Filtered]', status_code: 500 } },
    {},
  ],
  exception: {
    values: [{ stacktrace: { frames: [{ filename: 'https://a.test/pay?folio=[Filtered]' }] } }],
  },
};

describe('the URLs of an error', () => {
  it('leave without the parameters the app named', () => {
    init({ dsn: DSN, secretParams: ['folio'] });

    const event = argosBeforeSend(error());

    expect(event).toMatchObject(MASKED);
    expect(event).toHaveProperty('tags.argos_session_id');
  });

  it('are masked while consent is pending, and after close', () => {
    init({ dsn: DSN, secretParams: ['folio'], requireConsent: true });
    expect(argosBeforeSend(error())).toEqual(MASKED);

    close();
    expect(argosBeforeSend(error())).toEqual(MASKED);
  });

  it('are masked when the DSN is wrong and the SDK could not start', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    init({ dsn: 'nonsense', secretParams: ['folio'] });

    expect(argosBeforeSend(error())).toEqual(MASKED);
  });

  it('lose only what is named like a secret when the app named nothing', () => {
    init({ dsn: DSN });

    expect(argosBeforeSend(error()).request.url).toBe(
      'https://a.test/pay?folio=A-91&page=2&token=[Filtered]',
    );
  });

  it('never cost the error: a frozen or odd one goes out', () => {
    init({ dsn: DSN, secretParams: ['folio'] });
    const frozen = { request: Object.freeze({ url: '/a?folio=1' }) };
    const odd = { request: 'x', breadcrumbs: { values: [] }, exception: null };

    expect(argosBeforeSend(frozen)).toHaveProperty('tags.argos_session_id');
    expect(argosBeforeSend(odd)).toHaveProperty('tags.argos_session_id');
  });
});

describe('with the real Sentry SDK', () => {
  it('no value of the parameter leaves, wherever Sentry put it', async () => {
    const bodies: string[] = [];
    history.replaceState({}, '', '/pay?folio=SECRET-1&page=2');
    init({ dsn: DSN, secretParams: ['folio'] });
    Sentry.init({
      dsn: DSN,
      beforeSend: argosBeforeSend,
      transport: (options) =>
        Sentry.createTransport(options, (request) => {
          bodies.push(String(request.body));
          return Promise.resolve({ statusCode: 200 });
        }),
    });
    history.pushState({}, '', '/pay?folio=SECRET-2&page=3');
    await fetch('/api/pay?folio=SECRET-3');
    const failure = new Error('boom');
    failure.stack = `Error: boom\n    at pay (https://a.test/pay?folio=SECRET-4:10:5)`;
    Sentry.captureException(failure);
    await Sentry.flush(1000);

    const line = bodies.join('\n').split('\n');
    const sent = line.map((l) => JSON.parse(l) as Sent).find((l) => l.exception);
    expect(sent?.request?.url).toContain('/pay?folio=[Filtered]&page=3');
    expect(sent?.breadcrumbs?.map((crumb) => crumb.data)).toEqual(
      expect.arrayContaining([
        { from: '/pay?folio=[Filtered]&page=2', to: '/pay?folio=[Filtered]&page=3' },
        expect.objectContaining({ url: '/api/pay?folio=[Filtered]' }),
      ]),
    );
    expect(sent?.exception?.values?.[0]?.stacktrace?.frames?.[0]?.filename).toBe(
      'https://a.test/pay?folio=[Filtered]',
    );
    expect(sent?.tags?.argos_session_id).toBeDefined();
    expect(bodies.join('\n')).not.toContain('SECRET-');
    await Sentry.close(0);
  });
});
