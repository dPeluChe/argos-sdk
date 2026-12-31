import { originAndPath } from './links.js';
import { createStore, type KeyValueStore } from './storage.js';
import type { DeprecationOptions, Props } from './types.js';

// Mirrors argos-workers internal/deprecation: ingest trusts kind "deprecation",
// so a loose phrase needs a subject word in the same sentence ("Sunset Blvd").
const SUBJECT =
  '\\b(?:api|method|function|option|feature|support|property|attribute|parameter|syntax|endpoint|library|version|flag)s?\\b';
const near = (phrase: string): string =>
  `${SUBJECT}[^.\\n]{0,80}\\b${phrase}\\b|\\b${phrase}\\b[^.\\n]{0,80}${SUBJECT}`;

const BUILTIN: [string, RegExp][] = [
  ['deprecat', /deprecat/],
  [
    'will be removed',
    new RegExp(
      `${near('will be removed')}|\\bwill be removed (?:in|from) (?:a future|the next|an upcoming) (?:(?:major|minor) )?(?:release|version)\\b|\\bwill be removed (?:in|from) (?:v?\\d+\\.\\d|version \\d)`,
    ),
  ],
  ['no longer supported', /no longer supported/],
  ['sunset', new RegExp(near('sunset(?:s|ted|ting)?'))],
  ['obsolete', new RegExp(near('obsolete'))],
];

const SEEN_KEY = 'argos.deprecations.seen';
const SEEN_MAX = 50;
const MESSAGE_MAX = 2_000;

/** The pattern that fired, or undefined for an ordinary warning. */
export function matchPattern(text: string, extra: readonly string[] = []): string | undefined {
  const lower = text.toLowerCase();
  for (const [name, re] of BUILTIN) if (re.test(lower)) return name;
  return extra.find((pattern) => pattern && lower.includes(pattern.toLowerCase()));
}

/** Delivered signatures for this tab session; a condemned CDN warns on every page load.
 *  Read from storage on every check: a second live instance (ESM + CJS, double init)
 *  shares the list instead of re-reporting from a stale copy. */
class Throttle {
  private memory: string[] = [];

  constructor(private readonly store: KeyValueStore) {}

  private read(): string[] {
    try {
      const raw = this.store.get(SEEN_KEY);
      if (raw === null) return this.memory;
      const stored: unknown = JSON.parse(raw);
      return Array.isArray(stored) ? stored.filter((item) => typeof item === 'string') : [];
    } catch {
      // A corrupted list only costs a repeat report.
      return this.memory;
    }
  }

  has(signature: string): boolean {
    return this.read().includes(signature);
  }

  clear(): void {
    this.memory = [];
    this.store.remove(SEEN_KEY);
  }

  add(signature: string): void {
    this.memory = [...this.read(), signature].slice(-SEEN_MAX);
    this.store.set(SEEN_KEY, JSON.stringify(this.memory));
  }
}

function render(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  try {
    // stringify answers undefined for undefined and functions.
    const json = JSON.stringify(arg) as string | undefined;
    return json ?? String(arg);
  } catch {
    return String(arg);
  }
}

interface ReportLike {
  type: string;
  url?: string;
  body?: {
    id?: string;
    message?: string;
    sourceFile?: string;
    lineNumber?: number;
    anticipatedRemoval?: Date | number | string | null;
  } | null;
}

interface ObserverLike {
  observe(): void;
  disconnect(): void;
}

type ObserverCtor = new (
  callback: (reports: ReportLike[]) => void,
  options: { types?: string[]; buffered?: boolean },
) => ObserverLike;

type Warn = (...args: unknown[]) => void;

/**
 * Engine deprecations through `ReportingObserver`, library ones through
 * `console.warn`. `emit` returns whether the event was queued: a signature is
 * remembered only then, so nothing is stored while consent is pending.
 */
export class DeprecationCollector {
  private readonly options: DeprecationOptions;
  private readonly throttle: Throttle;
  private observer: ObserverLike | undefined;
  private original: Warn | undefined;
  private wrapper: Warn | undefined;

  constructor(
    private readonly emit: (props: Props) => boolean,
    options: DeprecationOptions = {},
  ) {
    this.options = options;
    this.throttle = new Throttle(createStore('sessionStorage'));
  }

  start(): void {
    if (this.options.observer !== false) this.watchObserver();
    if (this.options.console !== false) this.wrapConsole();
  }

  /** Consent withdrawn: the warnings already seen in this tab are forgotten too. */
  forget(): void {
    this.throttle.clear();
  }

  stop(): void {
    this.observer?.disconnect();
    this.observer = undefined;
    // A wrapper installed after ours (another SDK's) must survive our stop.
    if (this.original && console.warn === this.wrapper) console.warn = this.original;
    this.original = this.wrapper = undefined;
  }

  private report(key: string, props: Props & { message: string }): void {
    const signature = `${key}:${props.message.slice(0, 80)}`;
    if (!this.throttle.has(signature) && this.emit(props)) this.throttle.add(signature);
  }

  private watchObserver(): void {
    const Ctor = (globalThis as { ReportingObserver?: ObserverCtor }).ReportingObserver;
    if (!Ctor) return;
    this.observer = new Ctor(
      (reports) => {
        for (const { type, url, body } of reports) {
          const message = body?.message;
          if (type !== 'deprecation' || !message) continue;
          const props: Props & { message: string } = {
            message: message.slice(0, MESSAGE_MAX),
            origin: 'reporting-observer',
            url: pageUrl(url),
          };
          if (body.id) props.feature = body.id;
          const source = pageUrl(body.sourceFile ?? undefined);
          if (body.sourceFile && source) props.source_file = source;
          if (typeof body.lineNumber === 'number') props.line = body.lineNumber;
          const removal = removalDate(body.anticipatedRemoval);
          if (removal) props.anticipate_removal = removal;
          this.report(`ro:${body.id ?? ''}`, props);
        }
      },
      // `buffered` replays what the first script tags triggered before init.
      { types: ['deprecation'], buffered: true },
    );
    this.observer.observe();
  }

  private wrapConsole(): void {
    const original = (this.original = console.warn);
    this.wrapper = console.warn = (...args: unknown[]): void => {
      original(...args);
      const message = args.map(render).join(' ').slice(0, MESSAGE_MAX);
      const pattern = matchPattern(message, this.options.patterns);
      if (!pattern) return;
      this.report(`console:${pattern}`, {
        message,
        origin: 'console',
        pattern,
        url: pageUrl(),
      });
    };
  }
}

// Query and fragment dropped like every URL this SDK sends: they carry tokens.
function pageUrl(url?: string): string | undefined {
  try {
    return originAndPath(new URL(url || globalThis.location.href, globalThis.location.href));
  } catch {
    return undefined;
  }
}

function removalDate(value: Date | number | string | null | undefined): string | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10);
}
