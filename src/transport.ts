import type { Log } from './debug.js';
import { byteLength, fit } from './limits.js';
import type { Outbox } from './outbox.js';
import type { ArgosEvent, EventBatch } from './types.js';

export const MAX_ATTEMPTS = 5;
const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 30_000;
/** A longer wait than this is not slept through: the events go to the outbox. */
const MAX_WAIT_MS = 60_000;
/** The most a Retry-After is believed: past it, a proxy is misconfigured. */
const MAX_ASKED_MS = 15 * 60_000;
const JSON_TYPE = 'application/json';
// Browsers refuse a beacon or keepalive body over 64 KiB; a batch stays under it
// with room for its envelope.
const BATCH_BYTES = 60_000;
const KEEPALIVE_BYTES = 64_000;

export interface RetryPlan {
  retry: boolean;
  delayMs: number;
}

export interface Attempt {
  /** `null` means the request never got an answer — DNS, offline, CORS, aborted. */
  status: number | null;
  retryAfter: string | null;
  /** The parsed JSON body, read only when asked for. */
  answer?: unknown;
}

export function retryAfterMs(header: string | null | undefined, now = Date.now()): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (header.trim() !== '' && Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** What ingest answers for good: a later visit would hear the same. A 404 is not one of
 *  them, since the proxy in front sends it while ingest is being replaced. */
const REFUSED: readonly (number | null)[] = [400, 401, 403, 413, 422];

/**
 * Retry network errors, 429 and 5xx. Every other 4xx is a permanent client bug
 * — a bad key, a malformed body — and retrying it just loops forever.
 */
export function planRetry(
  { status, retryAfter }: Attempt,
  attempt: number,
  rand: () => number = Math.random,
): RetryPlan {
  const retryable = status === null || status === 429 || status >= 500;
  if (!retryable || attempt >= MAX_ATTEMPTS - 1) return { retry: false, delayMs: 0 };
  // Ingest sends one with a 503 too, when its queue is full.
  const asked = status === 429 || status === 503 ? (retryAfterMs(retryAfter) ?? 0) : 0;
  const wait = Math.min(asked, MAX_ASKED_MS);
  const backoff = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS);
  return { retry: true, delayMs: Math.max(wait, Math.round(backoff * (0.5 + rand() * 0.5))) };
}

/** Opt-in; callers that pass none behave as before. */
export interface Limits {
  /** Cuts the request in flight and the retries. */
  signal?: AbortSignal;
  /** Cuts a request that has not answered in this long; a retry may follow. */
  requestTimeoutMs?: number;
  /** Asked before every attempt: false, and nothing more is sent. */
  allowed?: () => boolean;
  /** Called when an attempt failed and another one is coming; `false` gives up instead. */
  onRetry?: (delayMs: number, failed: Attempt) => unknown;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function post(
  url: string,
  publicKey: string,
  body: string,
  log?: Log,
  read = false,
  limits?: Limits,
): Promise<Attempt> {
  const cancel = limits?.signal || limits?.requestTimeoutMs ? new AbortController() : undefined;
  const abort = (): void => cancel?.abort();
  const timer = limits?.requestTimeoutMs ? setTimeout(abort, limits.requestTimeoutMs) : undefined;
  limits?.signal?.addEventListener('abort', abort, { once: true });
  try {
    const response = await fetch(url, {
      method: 'POST',
      keepalive: byteLength(body) <= KEEPALIVE_BYTES,
      headers: { 'Content-Type': JSON_TYPE, 'X-Argos-Key': publicKey },
      body,
      ...(cancel && { signal: cancel.signal }),
    });
    // Read even when nobody asked: until the answer ends, Chromium counts this
    // body against the 64 KiB that all keepalive requests share.
    const text = await response.text().catch(() => '');
    const { status } = response;
    log?.(`ingest ${String(status)} ${complaint(status, text)}`.trim());
    const answer = read && response.ok ? parsed(text) : null;
    return { status, retryAfter: response.headers.get('Retry-After'), answer };
  } catch {
    log?.('ingest unreachable');
    return { status: null, retryAfter: null };
  } finally {
    clearTimeout(timer);
    limits?.signal?.removeEventListener('abort', abort);
  }
}

/** Why ingest refused it, also the part of a batch that a 202 says it did. */
function complaint(status: number, text: string): string {
  if (status >= 400) return status < 500 ? text.slice(0, 300) : '';
  const { rejected } = (parsed(text) ?? {}) as { rejected?: unknown };
  return typeof rejected === 'number' && rejected > 0
    ? `but refused ${String(rejected)}: the setup check of the project says why`
    : '';
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** A body built per attempt, so a retried batch carries a fresh `sent_at`. */
export type Body = string | (() => string);

/** POST with backoff. Resolves `false` when the payload was given up on. */
export async function deliver(
  url: string,
  publicKey: string,
  body: Body,
  log?: Log,
  limits?: Limits,
): Promise<boolean> {
  return arrived(await send(url, publicKey, body, log, false, limits));
}

/** Like `deliver`, resolving the parsed JSON answer (null when it had none) or `false`. */
export async function deliverForAnswer(
  url: string,
  publicKey: string,
  body: string,
  log?: Log,
  limits?: Limits,
): Promise<unknown> {
  const last = await send(url, publicKey, body, log, true, limits);
  return arrived(last) ? (last.answer ?? null) : false;
}

function stopped(limits?: Limits): boolean {
  return limits?.signal?.aborted === true || limits?.allowed?.() === false;
}

function arrived({ status }: Attempt): boolean {
  return status !== null && status < 400;
}

/** Resolves the last attempt: the one that arrived, or the one given up on. */
async function send(
  url: string,
  publicKey: string,
  body: Body,
  log: Log | undefined,
  read: boolean,
  limits?: Limits,
): Promise<Attempt> {
  for (let attempt = 0; ; attempt++) {
    if (stopped(limits)) return { status: null, retryAfter: null };
    // Ingest reads sent_at as the client clock: a stale one would skew the batch.
    const payload = typeof body === 'function' ? body() : body;
    const result = await post(url, publicKey, payload, log, read, limits);
    if (arrived(result)) return result;
    const plan = planRetry(result, attempt);
    if (!plan.retry || stopped(limits)) return result;
    if (limits?.onRetry?.(plan.delayMs, result) === false) return result;
    log?.(`retry ${String(attempt + 1)} in ${String(plan.delayMs)}ms`);
    await sleep(plan.delayMs, limits?.signal);
  }
}

export interface TransportConfig {
  url: string;
  publicKey: string;
  flushIntervalMs: number;
  maxBatchSize: number;
  maxBufferSize: number;
  /** Where a batch goes when the network refused it for good, and where the
   *  next visit looks first. Absent in tests that do not care. */
  outbox?: Outbox;
  /** False once the visitor withdrew consent: nothing is sent or written down. */
  allowed?: () => boolean;
  log?: Log | undefined;
}

export class Transport {
  private readonly buffer: ArgosEvent[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;
  private queue: Promise<void> = Promise.resolve();
  /** The batch between two attempts, in neither the buffer nor the outbox until `kept`. */
  private retrying: { batch: ArgosEvent[]; kept: boolean } | undefined;
  /** Cumulative, never reset: a broken endpoint should stay visible in the data. */
  dropped = 0;
  private reported = 0;
  /** Ingest asked for silence until then. */
  private pausedUntil = 0;
  /** How many times consent was withdrawn: what was collected before stays unsent after a new yes. */
  private refusals = 0;

  constructor(private readonly config: TransportConfig) {}

  /** For one request: true while the consent it was collected under holds. */
  permit(): () => boolean {
    const { refusals } = this;
    return () => this.refusals === refusals && this.config.allowed?.() !== false;
  }

  /** Forgets every event that has not left, the one between two attempts included. */
  discard(here?: boolean): void {
    this.refusals += 1;
    this.buffer.length = 0;
    this.retrying = undefined;
    this.config.outbox?.clear(here);
  }

  /** Read live: another tab may have withdrawn consent. */
  private refused(): boolean {
    if (this.config.allowed?.() !== false) return false;
    this.discard();
    return true;
  }

  enqueue(event: ArgosEvent): void {
    if (!encodable(event)) {
      // A circular object or a BigInt: kept, it would break every batch it is in.
      this.dropped += 1;
      this.config.log?.(`drop ${event.name}: its props are not JSON`);
      return;
    }
    const left = fit(event);
    if (left.length > 0) this.config.log?.(`${left.join(', ')} over 200 bytes: left out`);
    if (this.buffer.length >= this.config.maxBufferSize)
      this.config.log?.(`drop oldest: buffer full`);
    while (this.buffer.length >= this.config.maxBufferSize) {
      this.buffer.shift();
      this.dropped += 1;
    }
    if (this.dropped > this.reported) {
      this.reported = this.dropped;
      event.props = { ...event.props, 'argos.dropped_events': this.dropped };
    }
    this.buffer.push(event);
    this.arm();
    if (this.buffer.length >= this.config.maxBatchSize) void this.flush();
  }

  start(): void {
    this.stop();
    this.refused();
    // Whatever the last visit could not deliver goes out first: it is the
    // oldest, and the acceptance window it has to reach is a fixed distance
    // from now, not from when it was queued.
    const waiting = this.config.outbox?.take() ?? [];
    if (waiting.length > 0) {
      this.config.log?.(`outbox resend ${String(waiting.length)}`);
      this.buffer.unshift(...waiting);
    }
    this.running = true;
    this.arm();
  }

  /** Idle pages keep no timer: it exists only while something is buffered. */
  private arm(): void {
    if (!this.running || this.timer !== undefined || this.buffer.length === 0) return;
    const timer = setInterval(() => void this.flush(), this.config.flushIntervalMs);
    // A pending interval keeps a Node process alive; browsers return a number with no unref.
    (timer as { unref?: () => void }).unref?.();
    this.timer = timer;
  }

  stop(): void {
    this.running = false;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Serialized: two overlapping flushes would race on the same buffer. */
  flush(): Promise<void> {
    this.queue = this.queue.then(() => this.drain());
    return this.queue;
  }

  private async drain(): Promise<void> {
    let alone = 0;
    while (this.buffer.length > 0 && !this.refused() && !this.paused()) {
      const permit = this.permit();
      const most = alone-- > 0 ? 1 : this.config.maxBatchSize;
      const batch = this.buffer.splice(0, fitting(this.buffer, 0, most));
      const { url, publicKey, log } = this.config;
      log?.(`flush ${String(batch.length)} via fetch`);
      const last = await send(url, publicKey, () => encode(batch), log, false, {
        allowed: permit,
        onRetry: (delayMs) => {
          this.retrying ??= { batch, kept: false };
          if (delayMs <= MAX_WAIT_MS) return true;
          this.pausedUntil = Date.now() + delayMs;
          log?.(`ingest asked to wait ${String(delayMs)}ms`);
          return false;
        },
      });
      this.retrying = undefined;
      if (!permit()) continue;
      if (arrived(last)) continue;
      if ((last.status === 413 || last.status === 400) && batch.length > 1) {
        // Only one of them may be the problem.
        this.buffer.unshift(...batch);
        alone = batch.length;
        continue;
      }
      if (REFUSED.includes(last.status)) {
        // Refused today and on every later visit: kept, it would hold back
        // everything behind it.
        this.dropped += batch.length;
        log?.(`drop ${String(batch.length)}: ingest refused it (${String(last.status)})`);
        continue;
      }
      // `send` has already retried everything worth retrying. Keeping the
      // rest of the buffer in memory and looping would spend the visitor's
      // battery on a network that is not there; it waits on disk for the next
      // visit instead. Resending later is free -- ingest deduplicates on the
      // event's own id and time. Saved even if a hidden tab already did: another
      // tab may have taken that copy, and the outbox drops repeats.
      this.save([...batch, ...this.buffer.splice(0, this.buffer.length)]);
      break;
    }
    // Closed while ingest asked for silence: nobody will flush again.
    if (!this.running && this.paused()) this.save(this.buffer.splice(0, this.buffer.length));
    if (this.buffer.length === 0 && this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * Unload path. `sendBeacon` survives the page dying but cannot set headers,
   * so the key rides in the query string instead.
   *
   * The body goes as a string, i.e. `text/plain`. A beacon always carries
   * credentials, so a JSON-typed one to another origin needs a preflight that
   * `Access-Control-Allow-Origin: *` fails, and the batch is silently dropped.
   */
  flushOnUnload(): void {
    if (this.refused()) return;
    if (this.retrying && !this.retrying.kept) {
      // Its next attempt may never run. If it does, ingest drops the duplicate.
      this.save(this.retrying.batch);
      this.retrying.kept = true;
    }
    const all = this.buffer.splice(0, this.buffer.length);
    if (this.paused()) {
      // A beacon says it left and never that it was refused.
      this.save(all);
      return;
    }
    const url = `${this.config.url}?argos_key=${encodeURIComponent(this.config.publicKey)}`;
    for (const batch of chunkForUnload(all, this.config.maxBatchSize)) {
      this.beaconOrKeepalive(url, batch);
    }
  }

  private beaconOrKeepalive(url: string, batch: ArgosEvent[]): void {
    const body = encode(batch);
    const nav = globalThis.navigator as Partial<Navigator> | undefined;
    try {
      if (nav?.sendBeacon?.call(nav, url, body)) {
        this.config.log?.(`flush ${String(batch.length)} via beacon`);
        return;
      }
    } catch {
      // Some browsers throw instead of returning false; the batch is already out of the buffer.
    }
    // The page is going. This fetch cannot report back, so the batch is also
    // written down: a duplicate costs nothing and a loss cannot be undone.
    this.config.log?.(`flush ${String(batch.length)} via keepalive`);
    this.save(batch);
    void fetch(url, {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': JSON_TYPE, 'X-Argos-Key': this.config.publicKey },
      body,
    }).catch(() => {
      this.config.log?.('keepalive failed: the outbox has it');
    });
  }

  private save(events: ArgosEvent[]): void {
    if (events.length === 0 || this.refused()) return;
    this.config.log?.(`outbox kept ${String(events.length)}`);
    this.config.outbox?.save(events);
  }

  private paused(): boolean {
    return Date.now() < this.pausedUntil;
  }

  get pending(): number {
    return this.buffer.length;
  }
}

function encode(events: ArgosEvent[]): string {
  const batch: EventBatch = { sent_at: new Date().toISOString(), events };
  return JSON.stringify(batch);
}

function encodable(event: ArgosEvent): boolean {
  try {
    JSON.stringify(event);
    return true;
  } catch {
    return false;
  }
}

/** How many events from `start` fit one request; one over the budget goes alone. */
function fitting(events: ArgosEvent[], start: number, maxCount: number): number {
  const most = maxCount >= 1 ? maxCount : 1; // NaN too: 0 events would never end.
  let count = 0;
  let bytes = 0;
  while (start + count < events.length && count < most) {
    bytes += byteLength(JSON.stringify(events[start + count])) + 1;
    if (count > 0 && bytes > BATCH_BYTES) break;
    count += 1;
  }
  return count;
}

function chunkForUnload(events: ArgosEvent[], maxCount: number): ArgosEvent[][] {
  const chunks: ArgosEvent[][] = [];
  for (let start = 0; start < events.length;) {
    const end = start + fitting(events, start, maxCount);
    chunks.push(events.slice(start, end));
    start = end;
  }
  return chunks;
}
