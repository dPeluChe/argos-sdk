import { logger, type Log } from '../debug.js';
import { resolveEndpoint, eventsUrl, type Endpoint } from '../dsn.js';
import { fit } from '../limits.js';
import { newSpanId, uuidv4 } from '../ids.js';
import { sendHeartbeat } from '../heartbeat.js';
import { deliver } from '../transport.js';
import type { ArgosEvent, InitOptions, Props } from '../types.js';
import { aiVisitFrom, type IncomingRequest } from './ai.js';
import {
  markLog,
  markTransaction,
  matchesProbe,
  type ProbeLog,
  type ProbeTransaction,
} from './probes.js';
import { spineFrom, type HeaderSource, type Spine } from './spine.js';

export type { IncomingRequest } from './ai.js';
export { spineFrom, parseBaggage, type Spine, type HeaderSource } from './spine.js';

/** The monitor schedule is minute-granular: a beat can never promise less than
 *  a minute, nor more than an hour. */
const MIN_HEARTBEAT_INTERVAL = 60_000;
const MAX_HEARTBEAT_INTERVAL = 3_600_000;

/** Spreads a fleet that booted together, so beats never arrive in lockstep. */
const HEARTBEAT_JITTER = 0.1;

const MESSAGE_MAX = 2_000;
const WARNINGS_SEEN_MAX = 100;

// Per process, shared across module instances: an app that loads both the ESM
// and the CJS build must not beat or listen twice. A global symbol is the only
// state both copies see.
function processState<T>(name: string, initial: T): T {
  const holder = globalThis as unknown as Record<symbol, T | undefined>;
  return (holder[Symbol.for(name)] ??= initial);
}

const beat = processState('argos.server.beat', { running: false, sent: 0 });

type NodeWarning = Error & { code?: string };

interface WarningState {
  listening: boolean;
  seen: Set<string>;
  report?: ((warning: NodeWarning) => void) | undefined;
}

// One process listener however often initServer runs (hot reload); the latest
// instance with deprecations on receives.
const warnings = processState<WarningState>('argos.server.warnings', {
  listening: false,
  seen: new Set(),
});

// What one flush may take before it gives up: it can hold a serverless function open.
const LONGEST_FLUSH_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

// Ingest takes 1000 events or 1 MiB per request.
const BATCH_EVENTS = 1_000;
const BATCH_BYTES = 900_000;

/** Kept for the next flush when ingest is out of reach; the oldest go first. */
const KEPT_EVENTS = 10_000;

/** What waits for a `flush()` at most, when `maxBufferSize` does not say. */
const MAX_PENDING = 100_000;

/** How many events from the start fit one request; one over the budget goes alone. */
function fitting(events: ArgosEvent[]): number {
  let bytes = 0;
  const over = events.findIndex((event, index) => {
    bytes += new TextEncoder().encode(JSON.stringify(event)).length + 1;
    return index > 0 && (index >= BATCH_EVENTS || bytes > BATCH_BYTES);
  });
  return over === -1 ? events.length : over;
}

/**
 * The server half. It sends product events that happened where no browser was
 * looking — an invoice charged, a quota consumed, a job that finished — and it
 * puts them on the same session timeline as the click that started them.
 *
 * There is no consent gate here and that is not an oversight: consent is a
 * decision made in a browser, and this only ever continues a visit that already
 * passed that gate before it sent the headers.
 *
 * Errors are not this SDK's job. Any Sentry SDK reports them to Argos by
 * changing its DSN, so building a second way to do it would be work spent to
 * make somebody choose. Node's own `DeprecationWarning`s are, with
 * `deprecations: true`: no Sentry SDK reports those to Argos.
 */
export class ArgosServer {
  private readonly endpoint: Endpoint;
  private readonly environment: string;
  private readonly release: string | undefined;
  private readonly log: Log | undefined;
  private readonly probes: readonly string[];
  private pending: ArgosEvent[] = [];
  private readonly flushing = new Set<Promise<boolean>>();
  private busyUntil = 0;
  private readonly maxPending: number;
  /** Events given up on since the start: too many were waiting, or not JSON. */
  dropped = 0;
  private reported = 0;
  private lost = false;
  private beatTimer?: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private ownsBeat = false;
  private declaredIntervalSeconds?: number;

  constructor(options: InitOptions) {
    this.endpoint = resolveEndpoint(options);
    this.log = logger(options.debug);
    this.log?.(`init ${this.endpoint.baseUrl} project ${this.endpoint.projectId}`);
    this.environment = options.environment ?? 'production';
    this.release = options.release;
    this.probes = options.probes ?? [];
    this.maxPending = options.maxBufferSize ?? MAX_PENDING;
    if (options.heartbeat !== false && !beat.running) {
      beat.running = true;
      this.ownsBeat = true;
      const every = options.heartbeatInterval;
      if (typeof every === 'number' && every > 0) {
        // Periodic is opt-in on purpose: without the option the SDK keeps its
        // single startup beat, so a serverless function that freezes between
        // invocations, or a script that exits, is never reported as dead.
        // Clamp the beat with the declaration, never one without the other.
        const period = Math.min(Math.max(every, MIN_HEARTBEAT_INTERVAL), MAX_HEARTBEAT_INTERVAL);
        this.declaredIntervalSeconds = Math.ceil(period / 60_000) * 60;
        this.scheduleBeat(period);
      }
      this.beat();
    }
    if (options.deprecations) this.watchWarnings();
  }

  private watchWarnings(): void {
    // Edge runtimes have no process.on; init must not throw there.
    // Read through a variable: Next warns at build about a literal `process.on`.
    const proc = (globalThis as { process?: Partial<NodeJS.Process> }).process;
    if (typeof proc?.on !== 'function') return;
    warnings.report = this.reportWarning;
    if (warnings.listening) return;
    warnings.listening = true;
    proc.on('warning', (warning: NodeWarning) => {
      warnings.report?.(warning);
    });
  }

  /** No spine: a cron's warning has no visit behind it, and the wire allows the gap. */
  private readonly reportWarning = ({ name, message, code, stack }: NodeWarning): void => {
    if (name !== 'DeprecationWarning' || !message) return;
    const signature = `${code ?? ''}:${message.slice(0, 80)}`;
    if (warnings.seen.has(signature)) return;
    // Clearing lets a long-lived process report again, which tells the registry it persists.
    if (warnings.seen.size >= WARNINGS_SEEN_MAX) warnings.seen.clear();
    warnings.seen.add(signature);
    const props: Props = { message: message.slice(0, MESSAGE_MAX), origin: 'server' };
    if (code) props.feature = code;
    if (stack) props.stack = stack.slice(0, MESSAGE_MAX);
    const event: ArgosEvent = {
      event_id: uuidv4(),
      event_time: new Date().toISOString(),
      kind: 'deprecation',
      name: 'deprecation',
      environment: this.environment,
      platform: 'server',
      props,
    };
    if (this.release) event.release = this.release;
    this.accept(event);
  };

  /**
   * Stops the periodic heartbeat. Meant for process shutdown: a second instance
   * in the same process does not take the beat over, so the process reads as
   * dead until it exits. Call `flush()` first when events are pending.
   */
  close(): void {
    this.closed = true;
    if (this.beatTimer !== undefined) {
      clearTimeout(this.beatTimer);
      this.beatTimer = undefined;
    }
    if (this.ownsBeat) {
      beat.running = false;
      this.ownsBeat = false;
    }
    if (warnings.report === this.reportWarning) warnings.report = undefined;
  }

  /** A fresh period per beat: `sendHeartbeat` dedupes per realm, and only the
   *  process owner beats, so a unique token is enough to let repeats through. */
  private beat(): void {
    beat.sent += 1;
    sendHeartbeat(
      `process-${String(beat.sent)}`,
      this.endpoint,
      {
        environment: this.environment,
        release: this.release ?? null,
        runtime: 'node',
        interval_seconds: this.declaredIntervalSeconds,
      },
      '@argos/browser/server',
      this.log,
    );
  }

  private scheduleBeat(every: number): void {
    const wait = Math.round(every * (1 - HEARTBEAT_JITTER + Math.random() * HEARTBEAT_JITTER * 2));
    const timer = setTimeout(() => {
      if (this.closed) return;
      this.beat();
      this.scheduleBeat(every);
    }, wait);
    // Background housekeeping must never be the reason a process stays alive.
    // Deno and edge runtimes return a number with no unref.
    (timer as { unref?: () => void }).unref?.();
    this.beatTimer = timer;
  }

  /**
   * The visit this request belongs to, or `undefined` when it came from
   * somewhere that is not an instrumented page — a cron, a webhook, a script.
   * Those have no session, and inventing one for them would put a nightly job
   * in the visitor count.
   */
  visit(headers: HeaderSource): Visit | undefined {
    const spine = spineFrom(headers);
    this.log?.(
      spine
        ? `visit ${spine.sessionId} trace ${spine.traceId}`
        : 'no visit: request lacks traceparent or argos baggage',
    );
    return spine ? new Visit(this, spine) : undefined;
  }

  /**
   * Queues the visit when the request comes from an AI agent (ChatGPT-User,
   * ClaudeBot…), which reads the HTML and rarely runs the browser SDK. Returns
   * whether it did, so a caller flushes only then. Never throws: it runs inside
   * the app's own request.
   */
  aiVisit(request: IncomingRequest, options: { status?: number } = {}): boolean {
    let visit;
    try {
      visit = aiVisitFrom(request);
    } catch {
      this.log?.('ai visit: not a request it can read');
    }
    if (!visit) return false;
    const event: ArgosEvent = {
      event_id: uuidv4(),
      event_time: new Date().toISOString(),
      kind: 'ai_visit',
      name: 'ai_visit',
      environment: this.environment,
      platform: 'server',
      props: { ...visit, ...(options.status !== undefined && { status: options.status }) },
    };
    if (this.release) event.release = this.release;
    this.accept(event);
    return true;
  }

  /** Whether a request path (query ignored) is one of the `probes` globs. */
  isProbe(path: string): boolean {
    return matchesProbe(this.probes, path);
  }

  /**
   * For Sentry's `beforeSendTransaction`: a transaction for a `probes` path gets
   * `argos.probe`, as a tag and on the trace data, so ingest files it as a
   * healthcheck. It is still sent. Bound, so it can be passed as it is.
   */
  readonly markProbe = <E extends ProbeTransaction & object>(event: E): E =>
    markTransaction(this.probes, event);

  /** For Sentry's `beforeSendLog`: a log whose `url.path` attribute is a probe gets `argos.probe`. */
  readonly markProbeLog = <L extends ProbeLog & object>(log: L): L => markLog(this.probes, log);

  /** @internal — a Visit hands its finished events here. */
  accept(event: ArgosEvent): void {
    try {
      JSON.stringify(event);
    } catch {
      // A BigInt or a circular object: kept, it would lose every event sent with it.
      this.dropped += 1;
      this.log?.(`drop ${event.name}: its props are not JSON`);
      return;
    }
    const left = fit(event);
    if (left.length > 0) this.log?.(`${left.join(', ')} over 200 bytes: left out`);
    this.log?.(`queue ${event.kind} ${event.name}`);
    if (this.pending.length >= this.maxPending) {
      this.log?.(`drop oldest: ${String(this.pending.length)} wait for a flush()`);
      this.pending.shift();
      this.dropped += 1;
      this.lost = true;
    }
    if (this.dropped > this.reported) {
      this.reported = this.dropped;
      event.props = { ...event.props, 'argos.dropped_events': this.dropped };
    }
    this.pending.push(event);
  }

  /**
   * Sends what has been collected. A server has no page-hide to flush on, so
   * this is explicit: call it before the response, or on an interval, or at
   * the end of a job. Returns whether everything collected so far was
   * delivered, also what another flush is still sending. What could not be
   * delivered because ingest was busy or out of reach is kept, up to 10,000
   * events, and goes with the next `flush()`; what ingest refused is dropped.
   */
  async flush(): Promise<boolean> {
    const giveUpAt = Date.now() + LONGEST_FLUSH_MS;
    const others = [...this.flushing];
    const mine = this.drain(giveUpAt).finally(() => this.flushing.delete(mine));
    this.flushing.add(mine);
    const delivered = await mine;
    if (others.length === 0) return delivered;
    // Bounded: an edge runtime can cancel the request that started another
    // flush, and its promise then never settles.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      Promise.all(others),
      new Promise<boolean[]>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, giveUpAt - Date.now()), [false]);
      }),
    ]);
    clearTimeout(timer);
    return delivered && settled.every(Boolean);
  }

  private async drain(giveUpAt: number): Promise<boolean> {
    let all = !this.lost;
    this.lost = false;
    const waiting = this.pending;
    this.pending = [];
    while (waiting.length > 0) {
      if (Date.now() < this.busyUntil || Date.now() >= giveUpAt) {
        this.keep(waiting);
        return false;
      }
      const batch = waiting.splice(0, fitting(waiting));
      let busy = false as boolean;
      const delivered = await deliver(
        eventsUrl(this.endpoint),
        this.endpoint.publicKey,
        () => JSON.stringify({ sent_at: new Date().toISOString(), events: batch }),
        this.log,
        {
          requestTimeoutMs: REQUEST_TIMEOUT_MS,
          onRetry: (delayMs, { status, retryAfter }) => {
            busy = true;
            const next = Date.now() + delayMs;
            // Every flush respects it, not only the one that was told.
            if (status === 429 || retryAfter) this.busyUntil = next;
            return next <= giveUpAt;
          },
        },
      );
      this.log?.(`flush ${String(batch.length)}: ${delivered ? 'delivered' : 'failed'}`);
      all &&= delivered;
      if (delivered || !busy) continue;
      this.keep([...batch, ...waiting]);
      return false;
    }
    return all;
  }

  /** Back in the queue, by age. Ingest drops a repeat by its `event_id`. */
  private keep(events: ArgosEvent[]): void {
    const queue = [...events, ...this.pending].sort((a, b) =>
      a.event_time < b.event_time ? -1 : Number(a.event_time > b.event_time),
    );
    const extra = Math.max(0, queue.length - Math.min(KEPT_EVENTS, this.maxPending));
    this.dropped += extra;
    if (extra > 0) this.log?.(`drop ${String(extra)} oldest: ingest has been out of reach`);
    this.pending = queue.slice(extra);
  }

  /** @internal */
  get context(): { environment: string; release: string | undefined } {
    return { environment: this.environment, release: this.release };
  }
}

/** One request, carrying the visit it belongs to. */
export class Visit {
  constructor(
    private readonly server: ArgosServer,
    readonly spine: Spine,
  ) {}

  track(name: string, props?: Props): void {
    const { environment, release } = this.server.context;
    const event: ArgosEvent = {
      event_id: uuidv4(),
      event_time: new Date().toISOString(),
      kind: 'product',
      name,
      session_id: this.spine.sessionId,
      anon_id: this.spine.anonId,
      trace_id: this.spine.traceId,
      // A span of its own: this work is not the browser's operation. The
      // parent link is not sent because the product wire has no
      // `parent_span_id` -- see `event.Inbound` in argos-workers -- and
      // inventing a field the ingest would ignore is worse than the gap. The
      // trace id is what joins them, and it is exact.
      span_id: newSpanId(),
      environment,
      platform: 'server',
    };
    if (this.spine.userId) event.user_id = this.spine.userId;
    if (this.spine.accountId) event.account_id = this.spine.accountId;
    if (release) event.release = release;
    if (props) event.props = props;
    this.server.accept(event);
  }
}

export function initServer(options: InitOptions): ArgosServer {
  return new ArgosServer(options);
}
