/** Event properties. Serialized to JSONB server-side, so anything JSON-safe goes. */
export type Props = Record<string, unknown>;

/** What every event carries, whichever kind it is. */
interface EventBase {
  event_id: string;
  event_time: string;
  name: string;
  user_id?: string;
  /** The tenant this event happened in. Stamped from the sticky value set by
   *  `account()`, absent when nothing set one. */
  account_id?: string;
  release?: string;
  environment?: string;
  /** Where the event was produced. The wire takes any string; these are the
   *  two this SDK emits. */
  platform: 'browser' | 'server';
  props?: Props;
}

/** One product event, exactly as the workspace's `docs/INGEST_API.md` defines
 *  it. The correlation spine is mandatory: it cannot be reconstructed once
 *  the event is stored. */
export interface ProductEvent extends EventBase {
  kind: 'product';
  session_id: string;
  anon_id: string;
  trace_id: string;
  span_id: string;
}

/** A warning about an API on its way out. The spine is optional for this
 *  kind — a cron's warning has no visit behind it — and a browser warning
 *  carries one, which is what answers who the removal will hit. */
export interface DeprecationEvent extends EventBase {
  kind: 'deprecation';
  session_id?: string;
  anon_id?: string;
  trace_id?: string;
  span_id?: string;
}

/** An AI agent reading a page, seen by the server that answered it. It has no
 *  session: most agents never run the browser SDK. */
export interface AIVisitEvent extends EventBase {
  kind: 'ai_visit';
  session_id?: undefined;
  anon_id?: undefined;
  trace_id?: undefined;
  span_id?: undefined;
}

export type ArgosEvent = ProductEvent | DeprecationEvent | AIVisitEvent;

export interface EventBatch {
  sent_at: string;
  events: ArgosEvent[];
}

export interface IdentifyPayload {
  anon_id: string;
  user_id: string;
}

export interface AutoPageviewOptions {
  /**
   * Query parameters that do not identify a page. Replaces the built-in list of
   * campaign and click ids; `utm_*` is always ignored on top of it. To add to
   * the list, use `extraIgnoreParams`.
   */
  ignoreParams?: string[];
  /** Query parameters ignored on top of the built-in list, or of `ignoreParams`. */
  extraIgnoreParams?: readonly string[];
  /** Make the hash part of the page identity, for hash-based routers. Off by default. */
  hashMode?: boolean;
  /**
   * Milliseconds a route must stay unchanged before its pageview is sent, so a
   * redirect burst counts once. Defaults to 300; 0 sends every change at once.
   * The first load, a bfcache restore and a prerender activation never wait.
   */
  settleMs?: number;
}

/** Fine-tuning for `deprecations`. Both capturers are on unless turned off. */
export interface DeprecationOptions {
  /** Extra phrases, matched case-insensitively as substrings of a console warning. */
  patterns?: string[];
  /** Watch the engine's own reports (`ReportingObserver`). On by default. */
  observer?: boolean;
  /** Watch `console.warn`, where libraries report. On by default. */
  console?: boolean;
}

export interface InitOptions {
  /** Sentry-shaped DSN: `https://{publicKey}@{host}/{projectId}`. */
  dsn?: string;
  /** Explicit form, an alternative to `dsn`. All three are required together. */
  projectId?: string;
  publicKey?: string;
  host?: string;
  /** Defaults to `production`. */
  environment?: string;
  release?: string;
  /** Defaults to 5000. */
  flushIntervalMs?: number;
  /** Defaults to 50. */
  maxBatchSize?: number;
  /** Defaults to 1000, and to 100000 in `initServer`. Oldest events are dropped past this. */
  maxBufferSize?: number;
  /** Emit a `pageview` on load and on SPA navigation. Off by default. */
  autoPageviews?: boolean | AutoPageviewOptions;
  /**
   * Send `document.title` with every pageview, automatic or not. On by default;
   * turn it off when titles name people or private things.
   */
  pageTitle?: boolean;
  /**
   * URL parameters of this app whose value is private (`folio`, `rfc`). They go
   * out as `[Filtered]`, like `token` or `password` always do, in pages, referrers
   * and the errors that pass through `argosBeforeSend`. Case, `-` and `_` are ignored.
   */
  secretParams?: readonly string[];
  /** Emit one `web_vital` event per metric on page hide. On by default; `false` turns it off. */
  webVitals?: boolean;
  /**
   * Report how long each page is actually looked at, as `page_engagement`
   * events (visible and focused time, plus scroll depth). Sent only for pages
   * that got a pageview, on route change and on hide. On by default; `false`
   * turns it off.
   */
  engagement?: boolean;
  /**
   * Track clicks on elements carrying `data-argos-event`, with
   * `data-argos-event-*` becoming props. Off by default, like the rest.
   *
   * Marked elements only — never every click. A tracker that reports all of
   * them collects the text of whatever a person clicked, which is a privacy
   * problem the install did not ask for.
   */
  autoClicks?: boolean;
  /**
   * Report clicks (and middle-clicks) on links to another host as
   * `outbound_click { url, host }`, the URL without its query string. Off by default.
   */
  autoOutbound?: boolean;
  /**
   * Report clicks on links to files as `file_download { url, extension }`.
   * `true` uses Plausible's extension list; an array replaces it. Off by default.
   */
  autoDownloads?: boolean | string[];
  /**
   * Report `rage_click` (three fast clicks on one spot) and `dead_click` (a click on a
   * button or link that nothing on the page answered) as `{ selector, path }`. The
   * selector is made of tags, ids and classes, never of text. Off by default.
   */
  autoFrustration?: boolean;
  /**
   * Report warnings about APIs on their way out as `deprecation` events: a
   * library's `console.warn` and the browser's `ReportingObserver`. Off by default.
   */
  deprecations?: boolean | DeprecationOptions;
  /**
   * Store nothing and send nothing until `grantConsent()` is called.
   *
   * Off by default, so upgrading does not silently stop an install's data
   * arriving. A refusal is sticky either way: once `revokeConsent()` has been
   * called, this being off does not resume collection.
   *
   * On, a Global Privacy Control or Do Not Track signal counts as a refusal
   * until the app calls `grantConsent()`, which is the visitor's own choice.
   */
  requireConsent?: boolean;
  /** Log what the SDK does to the console with an `[argos]` prefix. Off by default. */
  debug?: boolean;
  /**
   * One heartbeat at startup (per process on a server, per day in a browser),
   * so `/check` can show the install is live. On by default; `false` opts out.
   */
  heartbeat?: boolean;
  /**
   * Server only, and opt-in: repeat the heartbeat this often, in milliseconds
   * between 60000 and 3600000. Unset leaves the single startup beat, which is
   * what a serverless function or a short-lived script needs. Setting it
   * declares the cadence to ingest, which then creates the keepalive monitor.
   */
  heartbeatInterval?: number | false;
  /**
   * Server only: path globs of the app's health endpoints (`/healthz`, `/ready*`).
   * `*` spans slashes and the query is ignored, like ingest's `probe_paths`.
   * Marks, never drops: see `ArgosServer.markProbe`.
   */
  probes?: string[];
  /**
   * Stamp pageviews with `visitor_id`, a random id kept in `localStorage` that
   * recognises a returning browser. On by default; `false` neither creates nor
   * sends it. Never sent when consent is missing or storage is unavailable.
   */
  trackVisitor?: boolean;
}

/**
 * The keys that tie a foreign event to this visit. Named for the tag keys
 * ingest reads, so the object drops straight onto a Sentry event's `tags`.
 */
export interface Correlation {
  argos_session_id: string;
  argos_anon_id: string;
  /** Absent until `identify` is called — a tag whose value is `undefined`
   *  serialises as a null the ingest would have to reject, so it is omitted. */
  argos_user_id?: string;
  /** Absent until `account` is called. */
  argos_account_id?: string;
}
