import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { close, grantConsent, init, notFound, pageview, type InitOptions } from '../src/index.js';
import type { ArgosEvent, EventBatch } from '../src/types.js';

const DSN = 'https://a1b2c3@ingest.argos.dev/42';

let fetchMock: ReturnType<typeof vi.fn>;

function sent(): [string, unknown][] {
  return fetchMock.mock.calls.flatMap((call) => {
    const url = call[0] as string;
    if (!url.includes('/events/')) return [];
    const batch = JSON.parse((call[1] as RequestInit).body as string) as EventBatch;
    return batch.events.map((event: ArgosEvent) => [event.name, event.props] as [string, unknown]);
  });
}

async function clickLink(href: string, options: InitOptions, init_?: MouseEventInit) {
  document.body.innerHTML = `<a href="${href}"><span id="label">go</span></a>`;
  const client = init({ heartbeat: false, ...options });
  const type = (init_?.button ?? 0) === 0 ? 'click' : 'auxclick';
  const click = new MouseEvent(type, { bubbles: true, cancelable: true, ...init_ });
  document.getElementById('label')?.dispatchEvent(click);
  await client?.flush();
  return click;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.body.innerHTML = '';
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  close();
  vi.unstubAllGlobals();
});

describe('outbound links', () => {
  const on = { dsn: DSN, autoOutbound: true };

  it('reports a link to another host without its query or fragment', async () => {
    const click = await clickLink('https://docs.example.org/guide?token=abc#intro', on);

    expect(sent()).toEqual([
      ['outbound_click', { url: 'https://docs.example.org/guide', host: 'docs.example.org' }],
    ]);
    expect(click.defaultPrevented).toBe(false);
  });

  it('stays silent on a link to this host, relative or absolute', async () => {
    await clickLink('/pricing', on);
    await clickLink(`${location.origin}/about`, on);

    expect(sent()).toEqual([]);
  });

  it('ignores mailto and tel, which leave no site behind', async () => {
    await clickLink('mailto:hi@example.org', on);
    await clickLink('tel:+15550100', on);

    expect(sent()).toEqual([]);
  });

  it('counts a ctrl-click and a middle-click, which open a new tab', async () => {
    await clickLink('https://example.org/a', on, { ctrlKey: true });
    await clickLink('https://example.org/b', on, { button: 1 });

    expect(sent().map(([, props]) => props)).toEqual([
      { url: 'https://example.org/a', host: 'example.org' },
      { url: 'https://example.org/b', host: 'example.org' },
    ]);
  });

  it('ignores a right-click', async () => {
    await clickLink('https://example.org/', on, { button: 2 });

    expect(sent()).toEqual([]);
  });

  it('resolves a relative link against <base href>, as the browser does', async () => {
    const base = document.createElement('base');
    base.href = 'https://static.example.org/v2/';
    document.head.append(base);
    try {
      await clickLink('guide', on);
    } finally {
      base.remove();
    }

    expect(sent()).toEqual([
      [
        'outbound_click',
        { url: 'https://static.example.org/v2/guide', host: 'static.example.org' },
      ],
    ]);
  });

  it('finds links and marked elements inside a shadow root', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML =
      '<a href="https://example.org/x" data-argos-event="widget_clicked"><b>go</b></a>';
    const client = init({ dsn: DSN, heartbeat: false, autoClicks: true, autoOutbound: true });
    root
      .querySelector('b')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await client?.flush();

    expect(sent().map(([name]) => name)).toEqual(['widget_clicked', 'outbound_click']);
  });

  it('is off unless asked for', async () => {
    await clickLink('https://example.org/', { dsn: DSN, autoClicks: true });

    expect(sent()).toEqual([]);
  });
});

describe('file downloads', () => {
  it('reports a known extension on this host, query stripped', async () => {
    await clickLink('/files/Report.PDF?sig=secret', { dsn: DSN, autoDownloads: true });

    expect(sent()).toEqual([
      ['file_download', { url: `${location.origin}/files/Report.PDF`, extension: 'pdf' }],
    ]);
  });

  it('counts a file on another host as a download, not also outbound', async () => {
    await clickLink('https://cdn.example.org/app.dmg', {
      dsn: DSN,
      autoDownloads: true,
      autoOutbound: true,
    });

    expect(sent()).toEqual([
      ['file_download', { url: 'https://cdn.example.org/app.dmg', extension: 'dmg' }],
    ]);
  });

  it('takes a custom list that replaces the default', async () => {
    const options = { dsn: DSN, autoDownloads: ['.epub'] };
    await clickLink('/book.epub', options);
    await clickLink('/manual.pdf', options);

    expect(
      sent().map(([name, props]) => [name, (props as { extension: string }).extension]),
    ).toEqual([['file_download', 'epub']]);
  });

  it('stays silent on a page link', async () => {
    await clickLink('/docs/intro', { dsn: DSN, autoDownloads: true });

    expect(sent()).toEqual([]);
  });
});

describe('both readers next to data-argos-event', () => {
  it('reports the marked event and the outbound click on a marked link', async () => {
    document.body.innerHTML =
      '<a href="https://example.org/" data-argos-event="partner_clicked">go</a>';
    const client = init({ dsn: DSN, heartbeat: false, autoClicks: true, autoOutbound: true });
    document.querySelector('a')?.click();
    await client?.flush();

    expect(sent().map(([name]) => name)).toEqual(['partner_clicked', 'outbound_click']);
  });
});

describe('a path passed by hand', () => {
  it('is masked too', async () => {
    const client = init({ dsn: DSN, heartbeat: false });
    pageview('/reset?token=8f3c');
    notFound('/invite?token=8f3c');
    await client?.flush();
    expect(sent()).toMatchObject([
      ['pageview', { path: '/reset?token=[Filtered]' }],
      ['not_found', { path: '/invite?token=[Filtered]' }],
    ]);
  });
});

describe('notFound', () => {
  it('sends the path and the referrer without its query', async () => {
    Object.defineProperty(document, 'referrer', {
      configurable: true,
      value: 'https://blog.example.org/post?u=1',
    });
    const client = init({ dsn: DSN, heartbeat: false });
    notFound('/missing');
    await client?.flush();
    Reflect.deleteProperty(document, 'referrer');

    expect(sent()).toEqual([
      ['not_found', { path: '/missing', referrer: 'https://blog.example.org/post' }],
    ]);
  });

  it('defaults to the current path and omits an empty referrer', async () => {
    const client = init({ dsn: DSN, heartbeat: false });
    notFound();
    await client?.flush();

    expect(sent()).toEqual([['not_found', { path: location.pathname }]]);
  });
});

describe('consent', () => {
  it('sends nothing before grantConsent, and the events after it', async () => {
    document.body.innerHTML = '<a href="https://example.org/x.zip">go</a>';
    const client = init({
      dsn: DSN,
      heartbeat: false,
      requireConsent: true,
      autoOutbound: true,
      autoDownloads: true,
    });
    document.querySelector('a')?.click();
    notFound('/gone');
    await client?.flush();
    expect(sent()).toEqual([]);

    grantConsent();
    notFound('/gone');
    await client?.flush();

    expect(sent().map(([name]) => name)).toEqual(['not_found']);
  });
});
