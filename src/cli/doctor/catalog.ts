import type { InitOptions } from '../../types.js';

/** The part of the SDK a line is about. */
export type Half = 'browser' | 'server' | 'agents';

interface Option {
  title: string;
  why: string;
  half: 'browser' | 'server';
  /** The version that added it; absent when older than 0.16.0. */
  since?: string;
  readme: string;
}

/**
 * Every option of init(), so a new one does not compile until somebody decides
 * what a repo is told about it. null: plumbing, on by default, or a check of its own.
 */
export const OPTIONS: Record<keyof InitOptions, Option | null> = {
  dsn: null,
  projectId: null,
  publicKey: null,
  host: null,
  environment: null,
  release: null,
  flushIntervalMs: null,
  maxBatchSize: null,
  maxBufferSize: null,
  autoPageviews: null,
  pageTitle: null,
  webVitals: null,
  engagement: null,
  debug: null,
  heartbeat: null,
  trackVisitor: null,
  autoClicks: {
    title: 'autoClicks: true counts clicks on what you mark with data-argos-event',
    why: 'Goals and funnels need named events. Only marked elements report, never every click.',
    half: 'browser',
    readme: 'click-tracking-without-writing-javascript',
  },
  autoOutbound: {
    title: 'autoOutbound: true counts clicks that leave for another site',
    why: 'It shows where people go next. The address goes without its query.',
    half: 'browser',
    since: '0.16.0',
    readme: 'outbound-links-file-downloads-and-404s',
  },
  autoDownloads: {
    title: 'autoDownloads: true counts file downloads',
    why: 'PDF, zip, video and the like, for a site that offers any.',
    half: 'browser',
    since: '0.16.0',
    readme: 'outbound-links-file-downloads-and-404s',
  },
  autoFrustration: {
    title: 'autoFrustration: true reports rage clicks and dead clicks',
    why: 'It finds buttons that do nothing. Leave it off if ids or class names hold personal data.',
    half: 'browser',
    since: '0.18.0',
    readme: 'rage-clicks-and-dead-clicks',
  },
  deprecations: {
    title: 'deprecations: true reports warnings about APIs that will be removed',
    why: 'They show weeks before the removal breaks the app.',
    half: 'browser',
    since: '0.16.1',
    readme: 'deprecations-while-there-is-still-time',
  },
  secretParams: {
    title: 'secretParams names the URL parameters that are private in this app',
    why: 'token and password are always filtered; Argos cannot guess folio, rfc, or the box of a search that leaves its text in the URL.',
    half: 'browser',
    since: '0.17.1',
    readme: 'private-url-parameters',
  },
  requireConsent: {
    title: 'requireConsent: true sends nothing until grantConsent()',
    why: 'For a site that must ask first. Without it, the visit is counted from the first page.',
    half: 'browser',
    readme: 'consent-and-what-is-written-before-it',
  },
  heartbeatInterval: {
    title: 'heartbeatInterval: 60_000 lets Argos alert when this server stops',
    why: 'Only for a process that lives long: a serverless function would look dead.',
    half: 'server',
    since: '0.16.0',
    readme: 'heartbeat',
  },
  probes: {
    title: "probes: ['/healthz'] names the healthchecks Argos does not recognise by itself",
    why: 'They stay out of the traffic once argos.markProbe is the beforeSendTransaction of Sentry.',
    half: 'server',
    since: '0.17.0',
    readme: 'healthchecks',
  },
};

export interface Change {
  half: Half;
  text: string;
}

/**
 * What changed for an app that updates, besides new options. A release adds its
 * own entry even when empty: test/doctor-catalog.test.ts fails without it.
 */
export const CHANGES: Record<string, Change[]> = {
  '0.16.0': [
    {
      half: 'browser',
      text: 'A page view waits 300 ms for the route to settle, so a redirect counts once.',
    },
    {
      half: 'browser',
      text: 'With requireConsent on, Global Privacy Control and Do Not Track count as a no.',
    },
  ],
  '0.16.1': [],
  '0.17.0': [
    {
      half: 'browser',
      text: 'The value of token, password and similar URL parameters is sent as [Filtered].',
    },
    {
      half: 'browser',
      text: 'argos-sourcemaps names the maps of Next.js with Turbopack after their bundle.',
    },
    {
      half: 'server',
      text: 'flush() resolves false when Argos is out of reach and keeps up to 1000 events for the next one.',
    },
  ],
  '0.17.1': [
    {
      half: 'browser',
      text: 'argosBeforeSend also takes secrets out of the URLs of an error, with or without consent.',
    },
  ],
  '0.18.0': [
    {
      half: 'browser',
      text: 'password_confirmation, card_number, cvv, iban and similar URL parameters are filtered too.',
    },
  ],
  '0.19.0': [
    { half: 'browser', text: 'argos doctor, and .argos.json for what a repo decides not to use.' },
  ],
  '0.19.1': [
    {
      half: 'browser',
      text: 'argos doctor tells code that never runs, and a map upload with no release, from a good install: run it again.',
    },
  ],
  '0.20.0': [
    {
      half: 'browser',
      text: 'argos doctor asks for a pending update once. Nothing changes for the app itself.',
    },
  ],
  '0.20.1': [
    {
      half: 'server',
      text: 'Sentry 11 streams requests: set the ids of the visit as attributes too, and traceLifecycle static if you use markProbe.',
    },
  ],
  '0.20.2': [
    {
      half: 'browser',
      text: 'The page title loses the secrets of a link in it; pageTitle: false sends none, for titles that name people.',
    },
    {
      half: 'browser',
      text: 'An id over 200 bytes in identify() or account() is left out, and the event is kept.',
    },
    {
      half: 'server',
      text: 'flush() keeps what it could not deliver for the next one and resolves false: call it again before the process ends.',
    },
  ],
  '0.20.3': [],
  '0.20.4': [
    {
      half: 'browser',
      text: 'A pause the server asks for lasts 15 minutes at most, and debug output never shows the id of a person.',
    },
  ],
};

export const RULES: Change[] = [
  {
    half: 'browser',
    text: 'release must be the same text in init(), in Sentry.init and in the source map upload.',
  },
  {
    half: 'browser',
    text: 'Keep secrets and personal data out of error messages, tags and fingerprints: Argos stores those as they are.',
  },
  {
    half: 'browser',
    text: 'Pass a stable id to identify() and account(), never an email or a name, and call signOut() on logout.',
  },
  {
    half: 'browser',
    text: 'To skip one more URL parameter use extraIgnoreParams: ignoreParams replaces the whole list.',
  },
  {
    half: 'server',
    text: 'Await flush() before a serverless function answers or a process exits, or its events are lost.',
  },
  {
    half: 'agents',
    text: 'Argos stores the prompts and answers you pass as input and output: captureContent: false leaves them out.',
  },
  {
    half: 'agents',
    text: 'Pass token totals as the provider gives them: cached and reasoning tokens are already inside.',
  },
];
