import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FrustrationTracker, selectorOf } from '../src/frustration.js';

let sent: [string, unknown][];
let tracker: FrustrationTracker;

const $ = (query: string): Element => {
  const found = document.querySelector(query);
  if (!found) throw new Error(`no ${query}`);
  return found;
};

/** A press and its click, as a mouse makes them. */
async function click(query: string, init: MouseEventInit = {}): Promise<void> {
  const options = { bubbles: true, cancelable: true, composed: true, detail: 1, ...init };
  $(query).dispatchEvent(new MouseEvent('pointerdown', options));
  $(query).dispatchEvent(new MouseEvent('click', options));
  await vi.advanceTimersByTimeAsync(50);
}
const wait = (ms = 3_000) => vi.advanceTimersByTimeAsync(ms);
const names = () => sent.map(([name]) => name);

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '';
  sent = [];
  tracker = new FrustrationTracker((name, props) => sent.push([name, props]) > 0);
  tracker.start();
});

afterEach(() => {
  tracker.stop();
  vi.useRealTimers();
});

describe('dead clicks', () => {
  it('reports a button nothing answered, without its text', async () => {
    document.body.innerHTML =
      '<form id="checkout"><button class="btn css-1x2">Pay Ana 500</button></form>';
    $('form').addEventListener('submit', (event) => {
      event.preventDefault();
    });
    await click('button');
    expect(sent).toEqual([]);
    await wait();
    expect(sent).toEqual([
      ['dead_click', { selector: 'form#checkout > button.btn', path: location.pathname }],
    ]);
  });

  it.each([
    [
      'changes the document',
      () => {
        document.body.append('saved');
      },
    ],
    ['scrolls', () => document.dispatchEvent(new Event('scroll'))],
    ['changes the hash', () => window.dispatchEvent(new Event('hashchange'))],
    ['starts loading another', () => window.dispatchEvent(new Event('beforeunload'))],
    ['opens a window', () => window.dispatchEvent(new Event('blur'))],
    ['plays a video', () => $('video').dispatchEvent(new Event('play'))],
  ])('is quiet when the page %s', async (_what, answer) => {
    document.body.innerHTML = '<button>Go</button><video></video>';
    $('button').addEventListener('click', () => setTimeout(answer, 400));
    await click('button');
    await wait();
    expect(sent).toEqual([]);
  });

  it('is quiet when a menu opens on press, before the click', async () => {
    document.body.innerHTML = '<button>Menu</button>';
    $('button').addEventListener('pointerdown', () => {
      document.body.append('menu');
    });
    await click('button');
    await wait();
    expect(sent).toEqual([]);
  });

  it('sees an answer inside a shadow root', async () => {
    document.body.innerHTML = '<div id="host"></div>';
    const root = $('#host').attachShadow({ mode: 'open' });
    root.innerHTML = '<button>Go</button>';
    const button = root.querySelector('button');
    button?.addEventListener('click', () => {
      root.append('done');
    });
    const options = { bubbles: true, composed: true, detail: 1 };
    button?.dispatchEvent(new MouseEvent('click', options));
    await wait();
    expect(sent).toEqual([]);
  });

  it('leaves alone what the browser does by itself', async () => {
    for (const html of [
      '<a href="/slow">x</a>',
      '<a href="mailto:a@b.co">x</a>',
      '<a href="/f" download>x</a>',
      '<a href="/f" target="_blank">x</a>',
      '<a href="/f" download><button>x</button></a>',
      '<a href="mailto:a@b.co"><button>x</button></a>',
      '<a href="/slow"><button>x</button></a>',
      '<button role="tab" aria-selected="true">x</button>',
      '<p>plain text</p>',
      '<div data-argos-ignore><button>x</button></div>',
    ]) {
      document.body.innerHTML = html;
      await click('button, a, p');
      await wait();
    }
    document.body.innerHTML = '<button>x</button>';
    await click('button', { detail: 0 });
    await wait();
    await click('button', { ctrlKey: true });
    await wait();
    expect(sent).toEqual([]);
  });

  it('reports a link whose handler took over and did nothing', async () => {
    document.body.innerHTML = '<a href="/next">x</a>';
    $('a').addEventListener('click', (event) => {
      event.preventDefault();
    });
    await click('a');
    await wait();
    expect(names()).toEqual(['dead_click']);
  });
});

describe('rage clicks', () => {
  beforeEach(() => {
    // The page answers, so none of these is a dead click.
    document.addEventListener('click', answer);
  });
  afterEach(() => {
    document.removeEventListener('click', answer);
  });
  const answer = () => document.body.toggleAttribute('data-x');

  it('reports one streak once, at the third click', async () => {
    document.body.innerHTML = '<button id="save"><span>Save</span></button>';
    await click('span');
    await click('span');
    expect(sent).toEqual([]);
    for (let i = 0; i < 4; i += 1) await click('span');
    await wait();
    expect(sent).toEqual([['rage_click', { selector: 'button#save', path: location.pathname }]]);
  });

  it('needs them close and fast', async () => {
    document.body.innerHTML = '<button>x</button>';
    for (const clientX of [0, 100, 200]) await click('button', { clientX });
    for (let i = 0; i < 3; i += 1) {
      await wait(1_500);
      await click('button');
    }
    expect(sent).toEqual([]);
  });

  it('is quiet in fields and when the clicks select text', async () => {
    document.body.innerHTML = '<input type="number"><p>words</p>';
    for (let i = 0; i < 3; i += 1) await click('input');
    await wait();
    vi.stubGlobal('getSelection', () => ({ isCollapsed: false }));
    for (let i = 0; i < 3; i += 1) await click('p');
    expect(sent).toEqual([]);
  });
});

it('masks a secret in the path', async () => {
  const value = 'abc123'.repeat(2);
  vi.stubGlobal('location', { pathname: `/reset;token=${value}/x` });
  document.body.innerHTML = '<button>x</button>';
  await click('button');
  await wait();
  expect(JSON.stringify(sent)).toContain('/reset;token=');
  expect(JSON.stringify(sent)).not.toContain(value);
});

it('stops at twenty per page load', async () => {
  document.body.innerHTML = '<button>x</button>';
  for (let i = 0; i < 25; i += 1) {
    await click('button');
    await wait();
  }
  expect(sent).toHaveLength(20);
});

describe('the selector', () => {
  it('prefers names given in code and leaves out generated ones', () => {
    document.body.innerHTML =
      '<ul id="user-8842"><li class="row p-4 md:flex active"><a data-testid="open-invoice">x</a><b role="tab" title="Ana">x</b></li></ul>';
    expect(selectorOf($('a'))).toBe('a[data-testid="open-invoice"]');
    expect(selectorOf($('b'))).toBe('ul > li.row.active > b[role=tab]');
  });
});
