import { browserProps, campaignProps } from './context.js';
import { eventsUrl, identifyUrl, resolveEndpoint, type Endpoint } from './dsn.js';
import { uuidv4 } from './ids.js';
import { ClickTracker, markedClick, type ClickReader } from './clicks.js';
import { FrustrationTracker } from './frustration.js';
import { linkReader, originAndPath } from './links.js';
import { EngagementTracker, type EngagementReport } from './engagement.js';
import { claimPage, forgetPages, PageviewTracker } from './pageviews.js';
import { Consent, type ConsentState } from './consent.js';
import { DeprecationCollector } from './deprecations.js';
import { sendHeartbeat } from './heartbeat.js';
import { logger, type Log } from './debug.js';
import { idFits } from './limits.js';
import { Outbox } from './outbox.js';
import { maskParams, withoutSecrets, withoutSecretsInText } from './secrets.js';
import { Identity } from './session.js';
import { createStore, type KeyValueStore } from './storage.js';
import { baggage, newTrace, traceparent, type TraceHeaders } from './trace.js';
import { deliver, Transport } from './transport.js';
import { VitalsCollector } from './vitals.js';
import type { Correlation, ArgosEvent, IdentifyPayload, InitOptions, Props } from './types.js';

const HEARTBEAT_KEY = 'argos.heartbeat';

export class ArgosClient {
  private readonly endpoint: Endpoint;
  private readonly consent: Consent;
  private readonly identity: Identity;
  private readonly transport: Transport;
  private readonly environment: string;
  private readonly release: string | undefined;
  private readonly detach: () => void;
  private readonly pageviews: PageviewTracker | undefined;
  private readonly engagement: EngagementTracker | undefined;
  private page: { id: string; path: string; sessionId: string } | undefined;
  private readonly clicks: ClickTracker | undefined;
  private readonly frustration: FrustrationTracker | undefined;
  private readonly vitals: VitalsCollector | undefined;
  private readonly deprecations: DeprecationCollector | undefined;
  private readonly log: Log | undefined;
  private readonly local: KeyValueStore;
  private readonly heartbeat: boolean;
  private readonly sendTitle: boolean;
  private readonly trackVisitor: boolean;

  constructor(options: InitOptions) {
    // First: errors are masked even when the rest of the start fails.
    maskParams(options.secretParams);
    this.endpoint = resolveEndpoint(options);
    const local = (this.local = createStore('localStorage'));
    this.heartbeat = options.heartbeat !== false;
    this.trackVisitor = options.trackVisitor !== false;
    this.consent = new Consent(local, options.requireConsent ?? false);
    // One visit across tabs; see docs/DEVELOPMENT.md.
    this.identity = new Identity(local, local);
    this.environment = options.environment ?? 'production';
    this.release = options.release;
    this.log = logger(options.debug);
    this.transport = new Transport({
      url: eventsUrl(this.endpoint),
      publicKey: this.endpoint.publicKey,
      flushIntervalMs: options.flushIntervalMs ?? 5_000,
      maxBatchSize: options.maxBatchSize ?? 50,
      maxBufferSize: options.maxBufferSize ?? 1_000,
      outbox: new Outbox(local),
      allowed: () => this.consent.allowed(),
      log: this.log,
    });
    // Also cleans up after versions that left the ids behind on a refusal.
    if (this.consent.state() === 'denied') this.forget();
    // Reading the session creates one: never before consent.
    this.log?.(
      `init ${this.endpoint.baseUrl} project ${this.endpoint.projectId}, consent ${this.consentLabel()}, session ${this.consent.allowed() ? this.identity.sessionId() : 'none'}`,
    );
    this.transport.start();
    // Vitals report into the same batch the unload flush is about to send.
    const unhook = onPageHidden(() => {
      this.pageviews?.flush();
      this.engagement?.flush();
      this.vitals?.finalize();
      this.transport.flushOnUnload();
    });
    // That tab cleaned the storage; the ids in this one's memory are left. It may
    // have agreed again since, and what it stored after that is not to be touched.
    const unwatch = this.consent.onOtherTab((decision) => {
      if (decision === 'denied') this.forget(this.consent.state() !== 'denied');
      if (decision === 'granted') this.pageviews?.resume();
    });
    this.detach = () => {
      unhook();
      unwatch();
    };

    if (options.engagement !== false) {
      this.engagement = new EngagementTracker((report) => {
        this.reportEngagement(report);
      });
    }

    this.sendTitle = options.pageTitle !== false;
    if (options.autoPageviews) {
      this.pageviews = new PageviewTracker(
        (props) => {
          this.emitPageview(props);
        },
        typeof options.autoPageviews === 'object' ? options.autoPageviews : {},
      );
      this.pageviews.start();
    }

    const readers: ClickReader[] = options.autoClicks === true ? [markedClick] : [];
    const links = linkReader(options.autoOutbound, options.autoDownloads);
    if (links) readers.push(links);
    if (readers.length) {
      this.clicks = new ClickTracker((name, props) => {
        this.track(name, props);
      }, readers);
      this.clicks.start();
    }

    if (options.autoFrustration === true) {
      this.frustration = new FrustrationTracker(
        (name, props) => this.queue(name, props) !== undefined,
      );
      this.frustration.start();
    }

    if (options.webVitals !== false) {
      this.vitals = new VitalsCollector((report) => {
        const props: Props = {
          metric: report.metric,
          value: report.value,
          rating: report.rating,
        };
        const path = (globalThis.location as Location | undefined)?.pathname;
        if (path) props.path = withoutSecrets(path);
        this.track('web_vital', props);
      });
      this.vitals.start();
    }

    if (options.deprecations) {
      this.deprecations = new DeprecationCollector(
        (props) => this.queue('deprecation', props, undefined, 'deprecation') !== undefined,
        typeof options.deprecations === 'object' ? options.deprecations : {},
      );
      this.deprecations.start();
    }
    this.beat();
  }

  private beat(): void {
    // Once a day per browser, and never before consent: the README promises
    // nothing is sent until grantConsent().
    if (!this.heartbeat || !this.consent.allowed()) return;
    const today = new Date().toISOString().slice(0, 10);
    if (this.local.get(HEARTBEAT_KEY) === today) return;
    this.local.set(HEARTBEAT_KEY, today);
    sendHeartbeat(
      today,
      this.endpoint,
      { environment: this.environment, release: this.release ?? null, runtime: 'browser' },
      '@argos/browser',
      this.log,
      this.transport.permit(),
    );
  }

  track(name: string, props?: Props, sessionId?: string): void {
    // A route still settling is reported first, so the event keeps its order and page.
    this.pageviews?.flush();
    this.queue(name, props, sessionId);
  }

  private queue(
    name: string,
    props?: Props,
    sessionId?: string,
    kind: 'product' | 'deprecation' = 'product',
  ): ArgosEvent | undefined {
    // Checked here rather than in the transport: `buildEvent` reads the
    // identity, and reading it is what creates and stores an `anon_id`. The
    // gate has to sit in front of that, not in front of the send.
    if (!this.gate(`drop ${name}`)) return undefined;
    const event = this.buildEvent(name, props, sessionId, kind);
    this.log?.(`queue ${event.kind} ${event.name}`);
    this.transport.enqueue(event);
    return event;
  }

  /** Deduplicated against the last page reported, auto or manual. */
  pageview(path?: string): void {
    this.pageviews?.flush();
    const page = currentPath(path);
    if (!claimPage(page)) return;
    const props: Props = { path: withoutSecrets(page) };
    const referrer = (globalThis.document as Document | undefined)?.referrer;
    if (referrer) props.referrer = withoutSecrets(referrer);
    this.emitPageview(props);
  }

  /** For a framework's 404 page: the path that was not found, and who linked to it. */
  notFound(path?: string): void {
    const props: Props = { path: withoutSecrets(currentPath(path)) };
    const referrer = (globalThis.document as Document | undefined)?.referrer;
    if (referrer) {
      try {
        props.referrer = originAndPath(new URL(referrer));
      } catch {
        // An unparsable referrer is dropped rather than sent raw.
      }
    }
    this.track('not_found', props);
  }

  /** The previous page's engagement goes first, then the view with a new id. */
  private emitPageview(props: Props): void {
    if (!this.gate('drop pageview')) {
      // Not reported, so not claimed: the same page counts if consent arrives on it.
      forgetPages();
      return;
    }
    this.engagement?.flush();
    const id = uuidv4();
    const sessionId = this.identity.sessionId();
    const event = this.queue(
      'pageview',
      { ...this.pageviewProps(props), pageview_id: id },
      sessionId,
    );
    const stampTitle = (): void => {
      const title = (globalThis.document as Document | undefined)?.title;
      if (event?.props && title) event.props.title = withoutSecretsInText(title);
    };
    if (this.sendTitle) {
      stampTitle();
      // Routers set the title just after pushState; the event is still buffered.
      queueMicrotask(stampTitle);
    }
    if (this.engagement) {
      this.page = { id, path: props.path as string, sessionId };
      this.engagement.start();
      this.engagement.begin();
    }
  }

  /** Filed under the visit the page was viewed in, which may have gone idle since. */
  private reportEngagement(report: EngagementReport): void {
    // The gate goes first: reading the session writes it.
    if (!this.page || !this.gate('drop page_engagement')) return;
    if (this.identity.peekSessionId() === this.page.sessionId) this.identity.sessionId();
    this.queue(
      'page_engagement',
      { pageview_id: this.page.id, path: this.page.path, ...report },
      this.page.sessionId,
    );
  }

  /**
   * Campaign tags are re-read from the live URL every time and never
   * remembered, so a later pageview without one reports none and the server
   * keeps the first. Screen and language cannot change mid-visit: once is enough.
   */
  private pageviewProps(props: Props): Props {
    const search = (globalThis.location as Location | undefined)?.search ?? '';
    const enriched: Props = { ...props, ...campaignProps(search) };
    const visitorId = this.trackVisitor ? this.identity.visitorId() : undefined;
    if (visitorId) enriched.visitor_id = visitorId;
    if (this.identity.claimEntry()) Object.assign(enriched, browserProps());
    return enriched;
  }

  /** Stamps `user_id` on later events and writes the alias. Past events are never rewritten. */
  /**
   * The tenant this visit belongs to: the workspace, company or team inside
   * the instrumented application. Sticky like the anon id, so every later
   * event carries it without being told again, and cleared by `signOut`.
   *
   * Pass a **stable identifier** — the row id, a UUID — never a display name.
   * It is stored opaquely and never normalised, so `Acme`, `acme` and `acme `
   * are three different tenants for the rest of time.
   */
  account(accountId: string): void {
    // Behind the same gate as everything else: setting an account writes to
    // this browser, and writing before consent is the thing the gate exists
    // to stop.
    if (!this.gate(`drop account ${accountId}`)) return;
    this.identity.setAccount(accountId);
  }

  /** Forgets who this is — the person and the tenant — without touching the
   *  anon id, which is about the device and not about them. */
  signOut(): void {
    this.identity.clearUser();
  }

  identify(userId: string): void {
    if (!this.gate(`drop identify ${userId}`)) return;
    // Apps identify on every page load; the alias only needs writing once per user.
    if (this.identity.userId() === userId) {
      this.log?.(`identify ${userId}: already set`);
      return;
    }
    this.identity.setUserId(userId);
    if (!idFits(userId)) {
      this.log?.('identify: the id is over 200 bytes, so nothing is sent with it');
      return;
    }
    this.log?.(`identify ${userId}`);
    const payload: IdentifyPayload = { anon_id: this.identity.anonId(), user_id: userId };
    void deliver(
      identifyUrl(this.endpoint),
      this.endpoint.publicKey,
      JSON.stringify(payload),
      this.log,
      { allowed: this.transport.permit() },
    );
  }

  private gate(what: string): boolean {
    const allowed = this.consent.allowed();
    if (!allowed) this.log?.(`${what}: consent ${this.consentLabel('pending')}`);
    return allowed;
  }

  private consentLabel(unknown = 'unknown'): string {
    const cause = this.consent.cause();
    if (cause) return `denied by ${cause}`;
    const state = this.consent.state();
    return state === 'unknown' ? unknown : state;
  }

  /** False while no identity may be created: errors and trace headers check it too. */
  collecting(): boolean {
    return this.consent.allowed();
  }

  /** The visitor said yes. Events from here on are collected, starting with the page
   *  they are on; the ones before it are gone on purpose. */
  grantConsent(): void {
    const signal = this.consent.signal();
    // Refused in another tab while this one was frozen: it has the old ids in memory.
    if (this.consent.state() === 'denied') this.forget();
    this.consent.grant();
    this.log?.(signal ? `consent granted, overrides ${signal}` : 'consent granted');
    this.beat();
    this.pageviews?.resume();
  }

  /** The visitor said no, and it sticks across installs that do not require a
   *  gate — see `Consent.revoke`. Only the decision stays on the device. */
  revokeConsent(): void {
    this.consent.revoke();
    this.forget();
    this.log?.('consent denied');
  }

  private forget(here?: boolean): void {
    this.transport.discard(here);
    this.identity.forget(here);
    this.deprecations?.forget();
    this.local.remove(HEARTBEAT_KEY, here);
    this.page = undefined;
  }

  consentState(): ConsentState {
    return this.consent.state();
  }

  flush(): Promise<void> {
    this.pageviews?.flush();
    return this.transport.flush();
  }

  /**
   * The correlation keys, for stamping onto an event this SDK does not own —
   * a Sentry error, say. Read them per event: the session is renewed after
   * 30 minutes of inactivity, so a value captured once goes stale.
   */
  correlation(): Correlation {
    const userId = this.identity.userId();
    const accountId = this.identity.accountId();
    return {
      argos_session_id: this.identity.peekSessionId(),
      argos_anon_id: this.identity.anonId(),
      ...(userId === undefined ? {} : { argos_user_id: userId }),
      ...(accountId === undefined ? {} : { argos_account_id: accountId }),
    };
  }

  /** Headers for an outbound request, so backend events land in the same session. */
  traceHeaders(): TraceHeaders {
    return {
      traceparent: traceparent(newTrace()),
      // The user and the tenant travel too, so a server that continues this
      // visit stamps them without being told again. Same-origin only, which
      // `instrumentFetch` enforces before these are ever attached.
      baggage: baggage({
        'argos.session_id': this.identity.peekSessionId(),
        'argos.anon_id': this.identity.anonId(),
        'argos.user_id': this.identity.userId(),
        'argos.account_id': this.identity.accountId(),
      }),
    };
  }

  close(): void {
    this.pageviews?.flush();
    this.engagement?.flush();
    this.engagement?.stop();
    this.detach();
    this.pageviews?.stop();
    this.clicks?.stop();
    this.frustration?.stop();
    this.vitals?.stop();
    this.deprecations?.stop();
    this.transport.stop();
    // A second init() closes this client, and the page it counted is not counted again.
    void this.transport.flush();
  }

  private buildEvent(
    name: string,
    props?: Props,
    sessionId?: string,
    kind: 'product' | 'deprecation' = 'product',
  ): ArgosEvent {
    const trace = newTrace();
    const event: ArgosEvent = {
      event_id: uuidv4(),
      event_time: new Date().toISOString(),
      kind,
      name,
      session_id: sessionId ?? this.identity.sessionId(),
      anon_id: this.identity.anonId(),
      trace_id: trace.traceId,
      span_id: trace.spanId,
      environment: this.environment,
      platform: 'browser',
    };
    const userId = this.identity.userId();
    if (userId) event.user_id = userId;
    const accountId = this.identity.accountId();
    if (accountId) event.account_id = accountId;
    if (this.release) event.release = this.release;
    if (props) event.props = props;
    return event;
  }
}

function currentPath(path?: string): string {
  return path ?? (globalThis.location as Location | undefined)?.pathname ?? '/';
}

function onPageHidden(handler: () => void): () => void {
  const doc = globalThis.document as Document | undefined;
  if (!doc) return () => undefined;
  const onVisibility = (): void => {
    if (doc.visibilityState === 'hidden') handler();
  };
  doc.addEventListener('visibilitychange', onVisibility);
  globalThis.addEventListener('pagehide', handler);
  return () => {
    doc.removeEventListener('visibilitychange', onVisibility);
    globalThis.removeEventListener('pagehide', handler);
  };
}
