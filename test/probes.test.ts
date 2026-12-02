import { describe, expect, it } from 'vitest';
import { initServer } from '../src/server/index.js';

const DSN = 'https://0123456789abcdef0123456789abcdef@ingest.example.com/42';

function server(probes?: string[]) {
  return initServer({ dsn: DSN, heartbeat: false, ...(probes ? { probes } : {}) });
}

function transaction(url: string, name = 'GET /x') {
  return {
    transaction: name,
    request: { url },
    tags: { release: '1' } as Record<string, unknown>,
    contexts: { trace: { data: { 'http.method': 'GET' } as Record<string, unknown> } },
  };
}

describe('probe paths', () => {
  it('matches whole paths, with * spanning slashes and the query ignored', () => {
    const argos = server(['/healthz', '/internal/*', '*/ping']);

    expect(argos.isProbe('/healthz')).toBe(true);
    expect(argos.isProbe('/healthz?verbose=1#top')).toBe(true);
    expect(argos.isProbe('/healthz/deep')).toBe(false);
    expect(argos.isProbe('/internal/a/b')).toBe(true);
    expect(argos.isProbe('/internal')).toBe(false);
    expect(argos.isProbe('/v1/ping')).toBe(true);
    expect(argos.isProbe('/other')).toBe(false);
  });

  it('matches nothing without the option', () => {
    expect(server().isProbe('/healthz')).toBe(false);
  });
});

describe('marking a transaction', () => {
  it('marks a matching request as a tag and on the trace data, keeping the rest', () => {
    const marked = server(['/healthz']).markProbe(transaction('http://app.test:3000/healthz?x=1'));

    expect(marked.tags).toEqual({ release: '1', 'argos.probe': 'true' });
    expect(marked.contexts.trace.data).toEqual({ 'http.method': 'GET', 'argos.probe': true });
  });

  it('falls back to the transaction name when there is no request url', () => {
    const event = { transaction: 'GET /healthz', tags: undefined };

    expect(server(['/healthz']).markProbe(event).tags).toEqual({ 'argos.probe': 'true' });
  });

  it('leaves a real request alone and never drops anything', () => {
    const event = transaction('http://app.test/checkout');

    expect(server(['/healthz']).markProbe(event)).toBe(event);
    expect(event.tags).toEqual({ release: '1' });
  });

  it('works unbound, as a Sentry option', () => {
    const { markProbe } = server(['/healthz']);

    expect(markProbe(transaction('/healthz')).tags['argos.probe']).toBe('true');
  });

  it('keeps a value the caller already set', () => {
    const event = { ...transaction('/healthz'), tags: { 'argos.probe': 'false' } };

    expect(server(['/healthz']).markProbe(event).tags['argos.probe']).toBe('false');
  });
});

describe('marking a log', () => {
  it('marks a log whose url.path is a probe', () => {
    const log = { message: 'GET /healthz 200', attributes: { 'url.path': '/healthz' } };

    expect(server(['/healthz']).markProbeLog(log).attributes).toEqual({
      'argos.probe': true,
      'url.path': '/healthz',
    });
  });

  it('leaves other logs, and logs with no path, alone', () => {
    const argos = server(['/healthz']);

    expect(argos.markProbeLog({ attributes: { 'url.path': '/checkout' } }).attributes).toEqual({
      'url.path': '/checkout',
    });
    const boot: { message: string; attributes?: Record<string, unknown> } = { message: 'boot' };
    expect(argos.markProbeLog(boot).attributes).toBeUndefined();
  });
});
