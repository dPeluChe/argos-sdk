import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgosClient } from '../src/client.js';
import { claimPage, pageKey, pageTitle, PageviewTracker } from '../src/pageviews.js';
import type { Props } from '../src/types.js';

const originalPushState = globalThis.history.pushState;
const originalReplaceState = globalThis.history.replaceState;

function newTracker(options?: ConstructorParameters<typeof PageviewTracker>[1]): {
  tracker: PageviewTracker;
  emitted: Props[];
} {
  const emitted: Props[] = [];
  const tracker = new PageviewTracker((props) => emitted.push(props), { settleMs: 0, ...options });
  return { tracker, emitted };
}

describe('pageKey', () => {
  const key = (search: string, hash = '', options = {}): string =>
    pageKey({ pathname: '/checkout', search, hash }, options);

  it('keeps the parameters that select content, sorted', () => {
    expect(key('?b=2&a=1')).toBe('/checkout?a=1&b=2');
    expect(key('?a=1&b=2')).toBe(key('?b=2&a=1'));
  });

  it('drops campaign and click-id parameters', () => {
    expect(key('?utm_source=x&gclid=y&fbclid=z')).toBe('/checkout');
    expect(key('?page=2&utm_medium=email')).toBe('/checkout?page=2');
  });

  it('ignores the hash unless hashMode is on', () => {
    expect(key('', '#/orders')).toBe('/checkout');
    expect(key('', '#/orders', { hashMode: true })).toBe('/checkout#/orders');
  });

  it('masks the value of a secret parameter, whatever the ignore list', () => {
    expect(key('?token=8f3c&lang=es')).toBe('/checkout?lang=es&token=[Filtered]');
    expect(key('?invite_token=a&API-KEY=b', '', { ignoreParams: [] })).toBe(
      '/checkout?API-KEY=[Filtered]&invite_token=[Filtered]',
    );
    expect(key('', '#access_token=ey1.b2&state=x', { hashMode: true })).toBe(
      '/checkout#access_token=[Filtered]&state=x',
    );
    expect(key('?q=token&tokens=812')).toBe('/checkout?q=token&tokens=812');
  });

  it('replaces the built-in ignore list but never the utm_ prefix', () => {
    expect(key('?ref=a&mine=b&utm_id=c', '', { ignoreParams: ['mine'] })).toBe('/checkout?ref=a');
  });

  it('adds to the list in force with extraIgnoreParams', () => {
    const search = '?ref=a&mine=b&page=2&gclid=x';
    expect(key(search, '', { extraIgnoreParams: ['mine'] })).toBe('/checkout?page=2');
    expect(key(search, '', { ignoreParams: ['page'], extraIgnoreParams: ['mine'] })).toBe(
      '/checkout?gclid=x&ref=a',
    );
    expect(key(search, '', { extraIgnoreParams: 'mine' })).toBe('/checkout?page=2');
    for (const odd of [null, true, 5, {}]) {
      expect(key(search, '', { extraIgnoreParams: odd })).toBe('/checkout?mine=b&page=2');
    }
  });
});

describe('PageviewTracker', () => {
  beforeEach(() => {
    originalReplaceState.call(globalThis.history, {}, '', '/');
  });

  afterEach(() => {
    globalThis.history.pushState = originalPushState;
    globalThis.history.replaceState = originalReplaceState;
  });

  it('sends a title without the secrets of a link in it, or none when told so', () => {
    document.title = 'Reset https://app.test/r?token=letmein now';
    expect(pageTitle()).toBe('Reset https://app.test/r?token=[Filtered] now');
    expect(pageTitle({ title: false })).toBeUndefined();
    const { tracker, emitted } = newTracker({ title: false });
    tracker.start();
    expect(emitted).toEqual([{ path: '/' }]);
    tracker.stop();
  });

  it('does not send it either when a router sets the title after the navigation', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);
    const options = { dsn: 'https://k@ingest.argos.dev/42', heartbeat: false, webVitals: false };
    const client = new ArgosClient({ ...options, autoPageviews: { title: false, settleMs: 0 } });
    globalThis.history.pushState({}, '', '/patients/7');
    document.title = 'Ana';
    await client.flush();
    client.close();
    vi.unstubAllGlobals();
    const bodies = fetchMock.mock.calls.map((call) => (call[1] as RequestInit).body as string);
    expect(bodies.join()).toContain('/patients/7');
    expect(bodies.join()).not.toContain('Ana');
  });

  it('emits on start with the path, title and no previous path', () => {
    document.title = 'Home';
    const { tracker, emitted } = newTracker();
    tracker.start();
    expect(emitted).toEqual([{ path: '/', title: 'Home' }]);
    tracker.stop();
  });

  it('emits exactly one pageview per pushState', () => {
    const { tracker, emitted } = newTracker();
    tracker.start();
    globalThis.history.pushState({}, '', '/pricing');
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({ path: '/pricing', previous_path: '/' });
    tracker.stop();
  });

  it('emits exactly one pageview per replaceState', () => {
    const { tracker, emitted } = newTracker();
    tracker.start();
    globalThis.history.replaceState({}, '', '/docs');
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({ path: '/docs', previous_path: '/' });
    tracker.stop();
  });

  it('emits exactly one pageview per popstate', () => {
    const { tracker, emitted } = newTracker();
    tracker.start();
    originalReplaceState.call(globalThis.history, {}, '', '/back');
    globalThis.dispatchEvent(new Event('popstate'));
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({ path: '/back' });
    tracker.stop();
  });

  it('never fires twice for the same path in a row', () => {
    const { tracker, emitted } = newTracker();
    tracker.start();
    globalThis.history.pushState({}, '', '/pricing');
    globalThis.history.pushState({}, '', '/pricing');
    globalThis.history.replaceState({}, '', '/pricing');
    globalThis.dispatchEvent(new Event('popstate'));
    expect(emitted.map((props) => props.path)).toEqual(['/', '/pricing']);
    tracker.stop();
  });

  it('treats a campaign-only query change as the same page', () => {
    const { tracker, emitted } = newTracker();
    tracker.start();
    globalThis.history.replaceState({}, '', '/?utm_source=newsletter');
    globalThis.history.replaceState({}, '', '/?gclid=abc');
    expect(emitted).toHaveLength(1);
    globalThis.history.replaceState({}, '', '/?page=2');
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({ path: '/?page=2', previous_path: '/' });
    tracker.stop();
  });

  it('restores the original history methods and listener on stop', () => {
    const { tracker, emitted } = newTracker();
    tracker.start();
    expect(globalThis.history.pushState).not.toBe(originalPushState);
    tracker.stop();

    expect(globalThis.history.pushState).toBe(originalPushState);
    expect(globalThis.history.replaceState).toBe(originalReplaceState);
    globalThis.history.pushState({}, '', '/after-stop');
    globalThis.dispatchEvent(new Event('popstate'));
    expect(emitted).toHaveLength(1);
  });

  it('keeps the original history behaviour while patched', () => {
    const { tracker } = newTracker();
    tracker.start();
    globalThis.history.pushState({ step: 2 }, '', '/wizard?a=1');
    expect(globalThis.location.pathname).toBe('/wizard');
    expect(globalThis.history.state).toEqual({ step: 2 });
    tracker.stop();
  });

  it('is inert without history or location', () => {
    vi.stubGlobal('history', undefined);
    vi.stubGlobal('location', undefined);
    const { tracker, emitted } = newTracker();
    expect(() => {
      tracker.start();
      tracker.stop();
    }).not.toThrow();
    expect(emitted).toEqual([]);
    vi.unstubAllGlobals();
  });

  it('survives a frozen history', () => {
    const frozen = Object.freeze({
      pushState: originalPushState,
      replaceState: originalReplaceState,
    });
    vi.stubGlobal('history', frozen);
    const { tracker, emitted } = newTracker();
    expect(() => {
      tracker.start();
    }).not.toThrow();
    expect(emitted).toHaveLength(1);
    tracker.stop();
    vi.unstubAllGlobals();
  });
});

describe('PageviewTracker route settle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    originalReplaceState.call(globalThis.history, {}, '', '/');
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.history.pushState = originalPushState;
    globalThis.history.replaceState = originalReplaceState;
  });

  it('keeps the first load immediate', () => {
    const { tracker, emitted } = newTracker({ settleMs: undefined });
    tracker.start();
    expect(emitted).toHaveLength(1);
    tracker.stop();
  });

  it('reports a redirect burst once, for the final route', () => {
    const { tracker, emitted } = newTracker({ settleMs: undefined });
    tracker.start();
    globalThis.history.pushState({}, '', '/login');
    vi.advanceTimersByTime(5);
    globalThis.history.replaceState({}, '', '/app');
    expect(emitted).toHaveLength(1);
    vi.advanceTimersByTime(299);
    expect(emitted).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({ path: '/app', previous_path: '/' });
    tracker.stop();
  });

  it('reports two navigations a second apart as two pageviews', () => {
    const { tracker, emitted } = newTracker({ settleMs: undefined });
    tracker.start();
    globalThis.history.pushState({}, '', '/a');
    vi.advanceTimersByTime(1_000);
    globalThis.history.pushState({}, '', '/b');
    vi.advanceTimersByTime(1_000);
    expect(emitted.map((props) => props.path)).toEqual(['/', '/a', '/b']);
    tracker.stop();
  });

  it('reports nothing when the burst ends where it began', () => {
    const { tracker, emitted } = newTracker({ settleMs: undefined });
    tracker.start();
    globalThis.history.pushState({}, '', '/modal');
    globalThis.history.pushState({}, '', '/');
    vi.advanceTimersByTime(300);
    expect(emitted).toHaveLength(1);
    tracker.stop();
  });

  it('flush() reports the pending route at once, and only once', () => {
    const { tracker, emitted } = newTracker({ settleMs: undefined });
    tracker.start();
    globalThis.history.pushState({}, '', '/pricing');
    tracker.flush();
    tracker.flush();
    vi.advanceTimersByTime(300);
    expect(emitted.map((props) => props.path)).toEqual(['/', '/pricing']);
    tracker.stop();
  });

  it('drops a pending route on stop', () => {
    const { tracker, emitted } = newTracker({ settleMs: undefined });
    tracker.start();
    globalThis.history.pushState({}, '', '/pricing');
    tracker.stop();
    vi.advanceTimersByTime(300);
    expect(emitted).toHaveLength(1);
  });

  it('honours settleMs', () => {
    const { tracker, emitted } = newTracker({ settleMs: 1_000 });
    tracker.start();
    globalThis.history.pushState({}, '', '/slow');
    vi.advanceTimersByTime(999);
    expect(emitted).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(emitted).toHaveLength(2);
    tracker.stop();
  });
});

describe('PageviewTracker across the page lifecycle', () => {
  beforeEach(() => {
    originalReplaceState.call(globalThis.history, {}, '', '/');
  });

  afterEach(() => {
    globalThis.history.pushState = originalPushState;
    globalThis.history.replaceState = originalReplaceState;
  });

  it('does not report the page again when init runs twice (StrictMode, HMR)', () => {
    const first = newTracker();
    first.tracker.start();
    first.tracker.stop();
    const second = newTracker();
    second.tracker.start();
    globalThis.history.pushState({}, '', '/pricing');
    second.tracker.stop();
    expect(first.emitted).toHaveLength(1);
    expect(second.emitted).toEqual([
      expect.objectContaining({ path: '/pricing', previous_path: '/' }),
    ]);
  });

  it('reports a page restored from the back/forward cache', () => {
    const { tracker, emitted } = newTracker();
    tracker.start();
    globalThis.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    globalThis.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
    tracker.stop();
    expect(emitted.map((props) => props.path)).toEqual(['/', '/']);
  });

  it('counts a hash navigation once in hashMode, though popstate fires too', () => {
    const { tracker, emitted } = newTracker({ hashMode: true });
    tracker.start();
    originalPushState.call(globalThis.history, {}, '', '/#/orders');
    globalThis.dispatchEvent(new Event('popstate'));
    globalThis.dispatchEvent(new Event('hashchange'));
    tracker.stop();
    expect(emitted.map((props) => props.path)).toEqual(['/', '/#/orders']);
  });

  it('waits for a prerendered page to be shown', () => {
    Object.defineProperty(document, 'prerendering', { configurable: true, value: true });
    const { tracker, emitted } = newTracker();
    tracker.start();
    expect(emitted).toHaveLength(0);
    Object.defineProperty(document, 'prerendering', { configurable: true, value: false });
    document.dispatchEvent(new Event('prerenderingchange'));
    tracker.stop();
    expect(emitted).toHaveLength(1);
    Reflect.deleteProperty(document, 'prerendering');
  });

  it('drops a same-site referrer: a new tab of this app is not a source', () => {
    Object.defineProperty(document, 'referrer', {
      configurable: true,
      value: `${location.origin}/settings`,
    });
    const { tracker, emitted } = newTracker();
    tracker.start();
    tracker.stop();
    expect(emitted[0]).not.toHaveProperty('referrer');
    Reflect.deleteProperty(document, 'referrer');
  });

  it('counts two pages that differ in a masked value, and masks where each came from', () => {
    Object.defineProperty(document, 'referrer', {
      configurable: true,
      value: 'https://ana:x@mail.test/?u=%2Fr%3Ftoken%3D8f3c',
    });
    const { tracker, emitted } = newTracker();
    tracker.start();
    globalThis.history.pushState({}, '', '/swap?token=BTC');
    globalThis.history.pushState({}, '', '/swap?token=ETH');
    tracker.stop();
    expect(emitted[0]?.referrer).toBe(
      'https://ana:[Filtered]@mail.test/?u=%2Fr%3Ftoken%3D[Filtered]',
    );
    expect(emitted.slice(1)).toMatchObject([
      { path: '/swap?token=[Filtered]', previous_path: '/' },
      { path: '/swap?token=[Filtered]', previous_path: '/swap?token=[Filtered]' },
    ]);
    Reflect.deleteProperty(document, 'referrer');
  });

  it('counts one view when a masked page is also reported by hand', () => {
    const { tracker, emitted } = newTracker();
    tracker.start();
    globalThis.history.pushState({}, '', '/swap?token=8f3c');
    tracker.stop();
    expect(emitted).toHaveLength(2);
    expect(claimPage(pageKey(location))).toBe(false);
  });
});
