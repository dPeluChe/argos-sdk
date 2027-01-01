import { nameList, withoutSecrets, withoutSecretsInText } from './secrets.js';
import type { AutoPageviewOptions, Props } from './types.js';

/** Campaign and click-id parameters: they change the URL without changing the page. */
const DEFAULT_IGNORED_PARAMS = [
  'gclid',
  'fbclid',
  'msclkid',
  'ttclid',
  'twclid',
  'yclid',
  'igshid',
  'mc_cid',
  'mc_eid',
  'ref',
  '_ga',
];

function isIgnored(name: string, ignored: string[]): boolean {
  return name.startsWith('utm_') || ignored.includes(name);
}

/**
 * The page identity: pathname plus the query parameters that select content,
 * sorted so a reordering is not a new page. See docs/DEVELOPMENT.md.
 */
export function pageKey(
  location: Pick<Location, 'pathname' | 'search' | 'hash'>,
  options: AutoPageviewOptions = {},
): string {
  return withoutSecrets(rawKey(location, options));
}

/** Tells two pages apart by what `pageKey` masks: never sent. */
function rawKey(
  location: Pick<Location, 'pathname' | 'search' | 'hash'>,
  options: AutoPageviewOptions,
): string {
  const ignored = options.ignoreParams ?? DEFAULT_IGNORED_PARAMS;
  const extra = nameList(options.extraIgnoreParams);
  const kept = [...new URLSearchParams(location.search).entries()]
    .filter(([name]) => !isIgnored(name, ignored) && !extra.includes(name))
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  const search = kept.length > 0 ? `?${new URLSearchParams(kept).toString()}` : '';
  const hash = options.hashMode === true ? location.hash : '';
  return `${location.pathname}${search}${hash}`;
}

/** The title as it may be sent: a link inside it loses its secrets, like any other. */
export function pageTitle(options: AutoPageviewOptions = {}): string | undefined {
  const title = (globalThis.document as Document | undefined)?.title;
  return title && options.title !== false ? withoutSecretsInText(title) : undefined;
}

type HistoryMethod = 'pushState' | 'replaceState';

/** Patches the SPA navigation entry points. Returns the undo — never leave a patched history behind. */
function patchHistory(onNavigate: () => void): () => void {
  const undo: (() => void)[] = [];
  const history = globalThis.history as History | undefined;

  for (const name of ['pushState', 'replaceState'] as const satisfies HistoryMethod[]) {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-applied on the real `this`
    const original = history?.[name];
    if (!history || typeof original !== 'function') continue;
    try {
      history[name] = function patched(this: History, ...args: Parameters<History[HistoryMethod]>) {
        original.apply(this, args);
        onNavigate();
      };
      undo.push(() => {
        history[name] = original;
      });
    } catch {
      // Some embedded webviews freeze `history`. Losing SPA pageviews beats throwing.
    }
  }

  try {
    const onPopstate = (): void => {
      onNavigate();
    };
    globalThis.addEventListener('popstate', onPopstate);
    undo.push(() => {
      globalThis.removeEventListener('popstate', onPopstate);
    });
  } catch {
    // No window: nothing to listen on.
  }

  return () => {
    for (const step of undo) {
      try {
        step();
      } catch {
        // Best effort: an undo that throws must not stop the others.
      }
    }
  };
}

// Module state, not tracker state: init() re-runs under StrictMode and HMR. See docs/DEVELOPMENT.md.
let lastKey: string | undefined;

/** False when `key` is the page already reported, as it is or as `pageKey` masks it; records it otherwise. */
export function claimPage(key: string): boolean {
  if (key === lastKey || (lastKey !== undefined && key === withoutSecrets(lastKey))) return false;
  lastKey = key;
  return true;
}

export function lastPage(): string | undefined {
  return lastKey;
}

/** The next page is a first one: a new document in tests, or a page dropped for lack of consent. */
export function forgetPages(): void {
  lastKey = undefined;
}

const SETTLE_MS = 300;

function sameSite(referrer: string): boolean {
  try {
    return new URL(referrer).host === (globalThis.location as Location | undefined)?.host;
  } catch {
    return false;
  }
}

/** Emits a pageview on load and on every SPA navigation that lands on a different page. */
export class PageviewTracker {
  private restore: (() => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly emit: (props: Props) => void,
    private readonly options: AutoPageviewOptions = {},
  ) {}

  start(): void {
    if (this.restore) return;
    const undo = [
      patchHistory(() => {
        this.settle();
      }),
      this.listen('pageshow', (event) => {
        // bfcache restore: no script re-runs, and its key is the last one sent.
        if ((event as PageTransitionEvent).persisted) this.capture(true);
      }),
    ];
    if (this.options.hashMode === true) {
      undo.push(
        this.listen('hashchange', () => {
          this.settle();
        }),
      );
    }
    this.restore = () => {
      for (const step of undo) step();
    };

    // Prerendered: a view only once shown.
    const document = globalThis.document as (Document & { prerendering?: boolean }) | undefined;
    if (document?.prerendering === true) {
      const onShown = (): void => {
        document.removeEventListener('prerenderingchange', onShown);
        this.capture();
      };
      document.addEventListener('prerenderingchange', onShown);
      undo.push(() => {
        document.removeEventListener('prerenderingchange', onShown);
      });
      return;
    }
    this.capture();
  }

  stop(): void {
    this.cancel();
    this.restore?.();
    this.restore = undefined;
  }

  /** Consent arrived on a page that was not reported: it counts from now. */
  resume(): void {
    const document = globalThis.document as (Document & { prerendering?: boolean }) | undefined;
    if (!this.restore || document?.prerendering === true) return;
    if (lastPage() === undefined) this.capture();
  }

  /** Reports the route that is pending now, if any: before a track() or when the page hides. */
  flush(): void {
    if (this.timer !== undefined) this.capture();
  }

  private settle(): void {
    const wait = this.options.settleMs ?? SETTLE_MS;
    if (wait <= 0) {
      this.capture();
      return;
    }
    this.cancel();
    this.timer = setTimeout(() => {
      this.capture();
    }, wait);
  }

  private cancel(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** No-op when the page identity matches the last one reported — a router may navigate to itself. */
  capture(force = false): void {
    this.cancel();
    const location = globalThis.location as Location | undefined;
    if (!location) return;
    const key = rawKey(location, this.options);
    const previous = lastPage();
    if (force) forgetPages();
    if (!claimPage(key)) return;

    const document = globalThis.document as Document | undefined;
    const props: Props = { path: withoutSecrets(key) };
    const title = pageTitle(this.options);
    if (title) props.title = title;
    // `document.referrer` never changes on SPA navigation, and a same-site one
    // is a new tab of this app, not a source.
    if (previous === undefined) {
      if (document?.referrer && !sameSite(document.referrer)) {
        props.referrer = withoutSecrets(document.referrer);
      }
    } else if (previous !== key) {
      props.previous_path = withoutSecrets(previous);
    }
    this.emit(props);
  }

  private listen(type: string, handler: (event: Event) => void): () => void {
    try {
      globalThis.addEventListener(type, handler);
      return () => {
        globalThis.removeEventListener(type, handler);
      };
    } catch {
      return () => undefined;
    }
  }
}
