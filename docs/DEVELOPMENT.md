# Development

## Stack

TypeScript (strict), tsup (ESM + CJS), Vitest with happy-dom, ESLint and
Prettier. Node >= 20. Zero runtime dependencies. Sentry 11 is a dev dependency,
used only by the type test.

## Layout

```
src/
  index.ts        public surface, a module-level singleton over ArgosClient
  client.ts       assembles identity + transport, builds contract-shaped events
  types.ts        the wire types from ../../docs/INGEST_API.md
  dsn.ts          Sentry-shaped DSN parsing, endpoint URLs
  ids.ts          UUIDv4, UUIDv7, trace-id, span-id
  session.ts      anon_id / session_id / user_id / account_id and the idle window
  storage.ts      localStorage / sessionStorage with an in-memory fallback
  consent.ts      requireConsent gate, its sticky refusal and the GPC/DNT default
  trace.ts        traceparent and baggage encoding
  transport.ts    buffer, flush triggers, retry policy, sendBeacon
  limits.ts       texts fitted to the bytes ingest stores
  outbox.ts       events that could not be delivered, resent by the next visit
  instrument.ts   the opt-in fetch wrapper and its origin allowlist
  pageviews.ts    history patching, page identity, SPA pageviews
  engagement.ts   engaged time per page
  clicks.ts       the delegated click listener and the data-argos-event reader
  links.ts        outbound_click and file_download readers for that listener
  frustration.ts  rage_click and dead_click, with their selector
  context.ts      campaign parameters and the browser-only entry context
  vitals.ts       LCP, CLS, INP, FCP, TTFB on PerformanceObserver
  deprecations.ts opt-in ReportingObserver and console.warn capture, the server's phrase net
  heartbeat.ts    startup heartbeat, Sentry detection, outdated-SDK notice
  sentry.ts       argosBeforeSend and correlate()
  debug.ts        the [argos] console logger
  server/         @argos/browser/server: initServer, visit(), aiVisit(), spineFrom()
  agents/         @argos/browser/agents: initAgents, turn(), OTLP/JSON encoding
  cli/            argos-sourcemaps, and argos (argos doctor)
  cli/doctor/     repo.ts reads the apps, source.ts their code without a parser,
                  checks/ judge it, report.ts prints it
test/
  setup.ts        storage polyfill, see "Test environment"
  types/          compile-only Sentry 11 type test, run by npm run typecheck
scripts/
  size-budget.mjs bundle byte budget, run by npm run size
  release-notes.mjs release body with the tarball checksums, run by release-tarball.yml
.github/workflows/
  ci.yml                  the gates below, on every PR
  release-tarball.yml     tarball upload on a v* tag
```

One package. The server half and the CLI are separate tsup entries of it, not
separate packages. The agents module and the CLI are their own tsup builds, so
they share no chunk with the browser bundle (see "Agent telemetry over OTLP");
`npm run size` fails if either reaches it.

## Gates

`make check` runs all of them, and CI runs the same steps on push to main and on
every PR, on Node 20, 22 and 24:

| Gate  | Command                                                                            |
| ----- | ---------------------------------------------------------------------------------- |
| Lint  | `npm run lint`: ESLint `strictTypeChecked`, zero warnings, plus `prettier --check` |
| Types | `npm run typecheck`: `tsc --noEmit`, strict, plus the Sentry 11 type test          |
| Tests | `npm test`: Vitest                                                                 |
| Build | `npm run build`: tsup, ESM + CJS + `.d.ts`, plus the CLI                           |
| Size  | `npm run size`: gzip and raw byte budget for the browser bundle                    |

`make help` lists every target.

`contract/wire.json` is what the browser, server and agents entries really send: paths,
headers and bodies, recorded by `test/contract.test.ts` with fixed ids and time. When that
test fails, the wire changed. If that was the intention, `npm run contract` records it
again, and the same file goes to `internal/ingest/testdata/sdk_wire.json` in argos-workers,
whose tests send it to the real handlers. The workspace compares both copies before a
release.

Dependency gates run in `.github/workflows/security.yml` on PRs, on `main`, and weekly, and are not part of `make check`: `npm run audit:prod` (`scripts/audit-gate.mjs`, over `npm audit --omit=dev`) fails on a high or critical advisory in a production dependency; `npm run license:check` (`scripts/license-gate.mjs`) fails on a production dependency whose license is outside the allowlist in the script, unless `.dependency-exceptions` has a row for that package, license and reason. The package has no production dependencies today, so both gates pass trivially until one is added.

Pull requests run on GitHub's own machines and only `main` and the tags on our runner:
the repo is public, and what a fork sends must not run inside our network. A fork can edit
the workflow too, so the repository also has to ask for approval before it runs one
(Settings, Actions, "Require approval for all external contributors").

CI adds one step `make check` does not: `init()` in a bare Node process must
exit on its own (the flush timer is unref'd).

Releases are cut by tag: a `v*` tag runs `release-tarball.yml`, which checks the
tag equals `package.json`'s version and uploads the `npm pack` tarball to the
GitHub release. The release body gets the tarball's `sha512-...` (the npm
integrity string, base64) and sha256 in a block between
`<!-- argos-sdk-checksums -->` markers; when the release already exists the block
is replaced and the rest of the body is kept. A tarball already on the release is
never replaced: apps pin its sha512 in their lockfiles, so a moved tag fails the
workflow and changed content needs a new version. The flow across
repos is in
[`../../docs/GUIDES/RELEASES.md`](../../docs/GUIDES/RELEASES.md).

## Rules for this repo

- `init()` never throws; every entry point is a no-op before `init` and after
  `close`. Nothing here may break the host app.
- No runtime dependencies. UUIDv7, Trace Context and Baggage are in-house.
- The correlation keys are a wire contract with
  `argos-workers/internal/envelope/correlate.go`; `test/sentry.test.ts` pins
  them. Do not rename them.
- `test/readme.test.ts` pins the `### Recipe: <stack>` headings in the README;
  the frontend links to those anchors. Rename one and the links break silently.
- Raising a size budget is deliberate, in the commit that needs it, with the
  reason in the message.
- Change through a branch and a PR. Never push to main. Version bumps and tags
  are a separate release step.
- Code, comments, docs and commits in English; comments say why, not what.

- Each new version tells `argos doctor` what it brings, in `src/cli/doctor/catalog.ts`: an entry
  in `CHANGES` even when empty (a test fails without it) and, for a new option of `init()`, a line
  in `OPTIONS` or `null` (it does not compile without it).

## Configuration

There is none at build time. Everything the SDK needs arrives through
`init()`. The DSN is public by design — it ships inside browser bundles and
grants write-only access to one project.

`noUncheckedIndexedAccess` is deliberately off. The byte-array arithmetic in
`ids.ts` would be nothing but non-null assertions with it on, which buys no
safety and costs readability.

## Design notes

### `argos doctor`

It only reads, by decision (2026-12-30): each repo is different, so the person or agent that
owns it applies the change in a PR. Its advice ships inside the package and never comes from
a server, because whoever took that server would be giving orders to the coding agents of
every project. A check that cannot tell says so (`check`) and never claims something is missing.
`npm ci` stays free of a parser, so `source.ts` blanks comments and strings and then matches
brackets; it was tuned against 30 real installs.

### GPC and Do Not Track under the consent gate

Decided 2026-11-28. The signals are honored only when the app opted into
`requireConsent`; without it nothing changes, and there is no localhost rule.
`Consent.state()` returns `denied` for an undecided visitor whose browser sends
a signal, so every existing check (`allowed()`, `gate()`, the heartbeat) refuses
before an id exists. A stored choice, `granted` or `denied`, wins over the
signal. The signal is read on every call and never written, so the app that
later calls `grantConsent()` is the only thing that opens the gate. Sentry
correlation and fetch trace headers are gated by `ArgosClient.collecting()`
because both create the `anon_id`.

### Withdrawing consent

`revokeConsent()` forgets the ids and calls `Transport.discard()`, which empties
the buffer and the outbox. Every request carries a `permit()`, asked before each
attempt: it stops holding at a refusal, and a later yes does not bring it back.
The transport also asks `allowed()` before it sends or writes anything, because
the refusal may come from another tab, which only shares `localStorage`.

A tab keeps the ids in the memory copy of its store too, so it listens to the
`storage` event and forgets them when another one refuses. A frozen tab may miss
the event: `grantConsent()` forgets again when it finds a refusal.

A page dropped by the gate is not claimed (`forgetPages`), so the same page
counts when consent arrives on it. Its props are read again at that moment:
nothing read before the yes is kept.

### UUIDv7 monotonicity

RFC 9562 offers several ways to keep v7 ids ordered inside one millisecond.
This uses the monotonic counter in `rand_a`: a 12-bit sequence seeded from
randomness at the start of each millisecond and incremented for every id after
it. The seed is masked to 6 bits, so a burst has more than 4000 increments of
headroom before the counter can overflow; if it ever does, the timestamp
borrows a millisecond from the future rather than repeating a value.

The generator also refuses to move backwards. A clock that jumps back — NTP
correction, a user changing the system time — keeps minting ids at the last
observed millisecond instead of producing ids that sort before existing ones.

This matters because `session_id` is a UUIDv7 and the unified session timeline
sorts by it.

### The session window: 30 minutes idle, 24 hours at most

The visit lives in `localStorage`, shared by every tab, as GA4 and PostHog do:
a second tab of the same app is the same person in the same sitting. Until
0.8.14 it lived in `sessionStorage`, so each tab was its own visit and a tab
opened from the app showed up as a new session.

`sessionId()` renews when `now - seen_at >= 30 min` or `now - started_at >=
24 h`, and rewrites `seen_at` on every call. It is called for every event this
SDK builds, so tracking is the activity signal. `peekSessionId()` applies the
same expiry without touching `seen_at`: `correlation()` and `traceHeaders()` use
it, because a header on a background poll or an error report is not a person
being there, and before it a polling app kept one visit open forever. A
corrupted or missing `seen_at` starts a fresh session: a session of unknown age
is worse than a new one.

The threshold is `>=`, not `>`: at exactly 30 minutes the session is over. The
24-hour cap is PostHog's; GA4 and Amplitude have none, and Matomo also splits at
midnight and on a new campaign, which we do not.

### Storage fallback

Both stores are probed at construction with a write-and-remove, because Safari
in private mode throws on `setItem` rather than on access, and a blocked-cookie
policy throws on access itself. Writes go to memory first and then to the
backing store inside a `try`, so a quota error mid-session downgrades quietly
instead of losing the id.

When `localStorage` is unusable the store tries `sessionStorage` before memory,
so `anon_id` and the visit survive navigation inside the tab; a new tab starts
over. Its `persistent` flag stays false, so `visitor_id` is still left out: a
per-tab id would count every tab as a new visitor.

The consequence when no storage at all is available: `anon_id` stops being stable
across visits and `session_id` stops surviving navigation. That is the correct
degradation — the alternative is throwing inside someone's app.

`visitor_id` is the exception to "fall back to memory": a memory-only id changes
on every page load and would count each one as a new visitor, so `Identity`
returns none when `KeyValueStore.persistent` is false and the property is
omitted.

### Retry policy

Retryable: a rejected `fetch` (offline, DNS, CORS, abort — the browser gives no
status), 429, and 5xx. Everything else, including 400/403/413, is permanent:
the key is wrong or the body is malformed, and retrying is an infinite loop
against an endpoint that will never accept it.

A batch holds at most `maxBatchSize` events and 60,000 bytes, because browsers
refuse a `keepalive` body over 64 KiB. An event bigger than that travels alone
and without `keepalive`. What ingest refuses for good (400, 401, 403, 413, 422) is
dropped and counted in `argos.dropped_events`: kept in the outbox, it would be refused
on every visit and hold back every later event. A batch refused with a 400 or a 413 is
sent again one event at a time, so only the one at fault is lost. Other answers, such as
the 404 of a proxy while ingest restarts, leave the batch in the outbox. An event whose props are not JSON (a circular object, a
BigInt) is dropped and counted when it is recorded. Any other batch given up on waits in the outbox for the next visit.

Delay is `min(500ms · 2^attempt, 30s)` with jitter over the lower half of the
window, capped at 5 sends. A 429 or a 503 waits for its `Retry-After` when that is
longer: seconds or an HTTP-date, 15 minutes at most. Over 60 seconds the browser transport does not
sleep through it: the batch goes to the outbox, and until then the tab sends nothing, not
even on unload, since a beacon never says it was refused. `identify` and the agent spans
have no outbox, so they wait it out.

Texts are fitted to what ingest stores, in bytes of UTF-8 (`limits.ts`): a name, a
release and an environment are cut, and a user or account id over 200 bytes is left out.

Partial success is normal per the wire contract: ingest answers `202` with
accepted/rejected counts and the SDK treats any 2xx/3xx as done, because a batch is
retried whole or not at all. With `debug` on it says how many were refused.

### Why the buffer is capped

A broken endpoint with an unbounded buffer is a memory leak in someone else's
product. Past `maxBufferSize` the oldest events go — the newest describe what
the user is doing right now — and the running drop count rides on the next
event as `props['argos.dropped_events']`, so the loss shows up in the data
rather than only in a local counter.

### Fetch instrumentation

Opt-in, never automatic. Wrapping `fetch` is the kind of thing that surprises
people, and the headers carry session ids: attaching them to a third-party
request would leak correlation data. The default allowlist is same-origin.

The wrapper builds a `Request` so string, `URL` and `Request` inputs all take
one code path, and it never overwrites a `traceparent` the caller already set —
an app doing its own tracing owns that header.

Baggage carries four keys: `argos.session_id`, `argos.anon_id`,
`argos.user_id` and `argos.account_id`. The user and the tenant travel so a
server continuing the visit (`@argos/browser/server`) stamps them without being
told again. It is safe only because the default allowlist is same-origin.

### The page identity rule

`pageKey()` reduces a URL to what a funnel should treat as one page:
`pathname` plus the query parameters that select content, sorted by name and
value. Dropped: anything starting with `utm_`, plus the click ids `gclid`,
`fbclid`, `msclkid`, `ttclid`, `twclid`, `yclid`, `igshid`, `mc_cid`, `mc_eid`,
`ref` and `_ga`. `ignoreParams` replaces that list and `extraIgnoreParams` adds
to it; the `utm_` prefix is unconditional.

Sorting matters as much as the deny-list: `?a=1&b=2` and `?b=2&a=1` are the
same page, and a router that rewrites the query in a different order must not
look like a navigation.

`src/secrets.ts` holds the rules, the same ones ingest applies (argos-workers
`internal/redact/url.go`): change both. Two pages that differ only in a masked value are
still two views; the raw URL stays in memory to tell them apart.

`secretParams` adds the names of one app (`maskParams`). They are module state on
purpose: an error can leave after `close()` or when `init()` failed, and has to be
masked too. Ingest does not know them, so an app that only uses a stock Sentry SDK
filters its own in `beforeSend`.

The value of a parameter named like a secret (`token`, `api_key`, `password`,
`signature`…) becomes `[Filtered]`, in the path and in the referrer: a stored
`/reset?token=…` is a working link. Ingest filters them too, for older SDKs.

The hash is out by default — `#section` is an anchor, not a page — and
`hashMode: true` puts it back for hash-based routers.

A capture whose key equals the last one reported emits nothing. That is what
makes a `replaceState` adding `?utm_source=…` after landing free, and it also
absorbs the double `replaceState` several routers do on mount. The last key is
module state, not tracker state, so `init()` running again under React
StrictMode, HMR or a re-mount does not report the page it is already on, and a
manual `pageview()` is deduplicated against the same key. A full load starts
over, which is right: a reload is a view.

Three lifecycle cases are handled explicitly: a back/forward cache restore
(`pageshow` with `persisted`) is a new view, a prerendered page waits for
`prerenderingchange` before it is one, and `hashMode` also listens to
`hashchange` (the key absorbs the `popstate` most browsers fire alongside it).
A same-site `document.referrer` is dropped from the first view: it is a new tab
of the same app, not a source.

History and `hashchange` navigations settle before they count: the tracker
arms a 300 ms timer on each one (`settleMs`), restarts it on the next, and
commits the key the location has when it fires. A redirect burst (`/login` to
`/app` within a few ms) is one pageview for the final route, and a burst that
ends where it began is none. The first load, a bfcache restore and a prerender
activation commit at once. `flush()` commits a pending route immediately: the
client calls it on pagehide and visibility hidden, before `track()`, `pageview()`,
`flush()` and `close()`, so an explicit event is never filed under the page
before the one the user is on. Open Analytics' tracker uses the same 300 ms.
Dedupe still runs at commit time, against the last reported key.

The committed pageview is emitted synchronously, and its `title` is re-read one microtask later on the event still sitting
in the buffer: a router that sets the title right after `pushState` lands
(PostHog waits the same microtask). One that sets it in an effect after render
can still be late; deferring the emit further would trade the count for it.

The originals are restored on `close()`. A patched `history` surviving a hot
reload double-counts every navigation, and there is no way to detect it from
inside.

### Engaged time

`EngagementTracker` (`src/engagement.ts`) times the current page while
`visibilityState === 'visible'` and `document.hasFocus()`, so a background tab
adds nothing (GA4, Plausible and Fathom measure it the same way; a
wall-clock gap between pageviews does not, and gives the last page zero).
It reports `page_engagement { pageview_id, path, engaged_ms, scroll_depth }` as
a delta: before the next pageview, on `visibilitychange` to hidden and on
`pagehide`, ahead of the unload flush. A delta under one second with no new
scroll is not sent. The worker sums the deltas into `sessions.engaged_ms`.

While the page is active a 15-second check reports every full minute of
engaged time, without waiting for the page to change. That bounds what a
browser killed without `pagehide` loses, and each report renews the visit's
idle window, so someone reading for 40 minutes is still in the same session when
they click on.

Each pageview carries a `pageview_id`, and its engagement reports carry the same
id and the **session the view was in**, not the current one: a report arriving
after that visit expired must not land in a new one.

### Attribution is not page identity

Two jobs share the same query string and must not share the same rule.

`pageKey()` answers _"is this the same page"_ and therefore drops `utm_*` and
the click ids: arriving with a campaign tag is not a different page. Attribution
answers _"where did this visit come from"_ and needs exactly those parameters.
The rule that identifies a page stays untouched; the campaign list in
`context.ts` is deliberately a second, separate list — `ignoreParams` may
replace the pageview one, and it must not be able to switch off reporting.

`utm_source`, `utm_medium`, `utm_campaign`, `utm_content` and `utm_term` are
read from the live URL on **every** pageview and never remembered. A value is
sent only when it is there and non-blank, so absence stays absence rather than
becoming an empty string, and a second pageview without a campaign carries
none. Nothing client-side decides which one counts: the SDK reports what the
URL says and the server keeps the first per session. That also handles the case
a client-side memory would get wrong — a user who leaves and re-enters mid-visit
through a different ad genuinely produced a second campaign, and the server
should see it.

Values are trimmed and capped at 200 characters, the same limit event names get.

#### Click ids: the network, not the id

`gclid`, `fbclid`, `msclkid`, `ttclid`, `twclid` and `yclid` are reported as
`click_id_source: 'gclid'` — the parameter name only, never its value.

Reporting nothing was the wrong answer. Google Ads auto-tagging sends `gclid`
with no `utm_*` at all by default, and Meta does the same with `fbclid`; a
platform that ignores them files a large share of paid traffic as direct, which
is the exact question this feature exists to answer. Reporting the value was
also wrong: a click id is an opaque per-click identifier whose only real use is
uploading conversions back to the ad network — a job Argos does not do — and
storing one raises the privacy weight of every session row for a column nobody
queries. The parameter name is one short, low-cardinality string, present only
on paid entries, and it carries the whole analytical signal.

`_ga`, `ref`, `igshid`, `mc_cid` and `mc_eid` stay out even though `pageKey()`
drops them too. `_ga` is a cross-domain session linker, not a click; `ref` is an
unspecified free-for-all any site sets to anything; `igshid` rides every shared
Instagram link, paid or not; and Mailchimp already sends real `utm_*`.

### The entry context

`referrer`, `screen_width`, `screen_height`, `viewport_width`,
`viewport_height`, `language`, `timezone` and `argos_webdriver` go out **once per visit**, on the
first pageview. `Identity.claimEntry()` holds the flag in the visit store keyed by
the session id, so it renews with the session and an MPA does not resend the
same seven fields on every page load.

They are here because no request header carries them: ingest parses the
User-Agent for `browser`, `os` and `device_type`, but a UA string has never
contained a screen size or a viewport. `language` duplicates `Accept-Language`
in principle, and is sent anyway — it is five bytes once a visit, it is the
single resolved locale rather than a weighted list, and it survives a CDN or
proxy that normalizes the header away.

`timezone` is `Intl.DateTimeFormat().resolvedOptions().timeZone`, inside a
`try`: it is the location fallback when ingest has no IP database or the lookup
misses (a private range, a new block), and the only location a visit behind a
VPN still reports honestly. It costs about 60 bytes gzip in the bundle.

`argos_webdriver: true` joins them when `navigator.webdriver === true`, and is absent
otherwise (never `false`). Ingest classifies sessions from request headers
only, which a headless browser sends like any other; this is the one signal the
browser itself volunteers. It stays a hint: the SDK reports it and never drops
the visit.

Unlike the campaign tags, these are gated: a screen does not change mid-visit,
so a second copy is pure cost.

`referrer` moved to the entry for the same reason plus a correctness one:
`document.referrer` does not change on SPA navigation, so repeating it made
every route change look like it arrived from the external source. Internal
movement is already described by `previous_path`.

Rejected, each of them cheap and none of them worth a field on every visit:
`devicePixelRatio`, `screen.colorDepth`, `navigator.connection`,
`hardwareConcurrency` and `deviceMemory` (fingerprinting entropy with no
analytics screen behind it), and anything the server already derives from the
User-Agent.

Everything degrades to absence: a missing `screen`, `navigator` or window
dimension drops those keys instead of sending zeros, and no `location` at all
produces a pageview with no attribution rather than an exception.

### Outbound links and downloads

Decided 2026-11-30, modelled on Plausible. Both are readers on the one
`ClickTracker` listener, so enabling them with `autoClicks` adds no second
listener. `click` covers plain and ctrl/cmd clicks; `auxclick` with button 1
covers the middle click, which opens a tab without a `click`.

Outbound compares `host`, not the registrable domain: a subdomain is outbound,
as in Plausible, and deciding "same site" would need the public suffix list.
`mailto:` and `tel:` are skipped; Plausible reports them separately and nobody
asked for that. The URL keeps origin and path only: the query is the usual home
of tokens, emails and signed-URL secrets, and there is no option to keep it. A
secret in the path still goes out; the README says so.

The link is the one the browser would follow: `href` resolved against `baseURI`
(so `<base href>` applies), found on `composedPath()` so shadow DOM is crossed.

The navigation is never delayed. Plausible holds a same-tab outbound click for
up to 5 s to make sure its request leaves; here the event is enqueued
synchronously and the `pagehide` beacon carries it, so a browser that kills the
page without `pagehide` can lose one.

`notFound()` is explicit rather than detected: a soft 404 in an SPA has no
status code the browser can see.

### Frustration

Decided 2026-12-30. Its own listeners, not readers of `ClickTracker`: a dead click is known
2.5 s later, not at the click.

The page is watched from `pointerdown`, because menus often open on press and the click that
follows changes nothing. The `MutationObserver` lives only while one click waits for its answer,
and one click waits at a time. A shadow root on the path is watched too, since the document does
not see changes inside it.

When in doubt it stays quiet: any change anywhere is an answer, and a link or form no handler
took over is the browser loading the next page. A form whose `submit` was cancelled and that
shows nothing is dead, which is the case worth finding.

The path is read at the click. The event is queued without flushing a route that is settling,
so it does not cut a pageview short.

### Web vitals semantics

On by default (`webVitals: false` opts out). The collector is imported
statically, so the default adds no bytes; `start()` is a no-op without a
`document` because Node's `PerformanceObserver` accepts every type and never fires.

Each metric has a termination rule, and getting it wrong yields plausible wrong
numbers:

- **LCP** — last `largest-contentful-paint` entry, frozen at the first
  `keydown` / `click` / `pointerdown`, or at page hide if none came. Freezing
  on load instead would report an element the user never waited for.
- **CLS** — the worst _session window_, not the page total. A shift joins the
  current window while it is within 1s of the previous shift and 5s of the
  window start; otherwise it opens a new one. Entries with `hadRecentInput` are
  the user's own doing and are skipped.
- **INP** — the ten longest interactions are kept, keyed by `interactionId`
  (the largest duration per id), and the reported value steps one rank down per
  50 interactions: the worst interaction on a quiet page, roughly the 98th
  percentile on a busy one. `event` entries are observed with
  `durationThreshold: 40`.
- **FCP** — the `first-contentful-paint` paint entry, first one wins.
- **TTFB** — `responseStart` of the navigation entry.

Everything is reported once, on page hide, through the normal `track()` path,
so the vitals ride the same `sendBeacon` batch as the buffered events. The
hidden handler finalizes before it flushes; that ordering is the whole point.

Every `observe()` sits in its own `try`, so an unsupported entry type — `event`
on Safari — costs that one metric and nothing else. CLS is reported even at
zero, because a stable page is a real measurement; INP is not, because "no
interaction" is not an interaction of 0 ms.

### Agent telemetry over OTLP

`@argos/browser/agents` posts OTLP/JSON to `{baseUrl}/api/{projectId}/v1/traces`
with the same `X-Argos-Key` as the events endpoint, through `deliver`. The server
side is `internal/otlp` in argos-workers, described in the agents guide of that repo; this is what the
SDK promises it.

- **One trace per turn**, never the visit's trace. The worker reads a run's
  status off the span with no parent, so the turn is that root. A turn started
  from a request joins the visitor's session through `argos.session_id`,
  `argos.anon_id`, `argos.user_id` and `argos.account_id`, set on every span;
  the browser's trace id is not reused.
- **Ids and times**: trace id 32 and span id 16 lowercase hex (the OTLP/JSON
  deviation from protojson, a silent trap on the server), times as unix
  nanosecond strings, int64 attributes as decimal strings.
- **Spans**: `invoke_agent <agent>` (root), `chat <model>`,
  `execute_tool <name>` and `step <name>`. Every one carries
  `gen_ai.operation.name`, because the server drops a span with no `gen_ai.*`
  attribute. It does say so: the answer is a 200 with
  `partialSuccess.rejectedSpans` when the span shares a trace with a stored
  agent step (a span of a trace with none is skipped quietly), and the SDK logs
  that under `debug`. A test cannot produce that case through the SDK, since
  every span it builds has the attribute; `test/agents.test.ts` asserts the
  attribute on all of them and the partial-success log separately.
- **Steps** (`turn.step()`, `step.step()`) are `KIND_INTERNAL` spans with
  `gen_ai.operation.name` = `step` and `argos.step.name`. A model call, tool call
  or step opened on a step has that step's span id as parent; the turn's trace id
  and correlation attributes are on all of them. argos-workers keeps no logic on
  the operation value: every span with `gen_ai.*` becomes an agent event and adds
  1 to the run's `steps`, and `operation` of the run is the root's
  (`invoke_agent`), a step only filling it if the root has not arrived yet. A step
  sets no `gen_ai.agent.name`, so it cannot rename the run.
  Model calls add `gen_ai.provider.name`, `gen_ai.request.model`, optionally
  `gen_ai.response.model`, and the usage keys
  `gen_ai.usage.{input_tokens,output_tokens,cache_read.input_tokens,cache_creation.input_tokens,reasoning.output_tokens}`.
  Cached, cache-write and reasoning counts are subsets and are passed through
  as given; `gen_ai.usage.cost` is a double in USD and only present when the
  caller supplied it.
- **Cancel reason**: `turn.end({ outcome: 'cancelled', reason })` sets
  `argos.run.cancel_reason` on the root, capped at 256 characters, and only for
  that outcome. It is metadata, so `captureContent: false` leaves it alone.
- **Custom attributes** (`attributes` on `turn()`, `model()`, `tool()`) go on the
  one span they were given to, as string, bool, int (a safe integer) or double
  (any other finite number) values. Per span: 32 entries (extra ones dropped,
  in insertion order), keys up to 128 characters, strings cut at 512. A key that
  starts with `gen_ai.` or `argos.`, or is `error.type`, is dropped and logged
  under `debug`; they are applied before the SDK's own attributes, so even a
  missed reservation could not win. The worker stores them in the span payload
  and reads nothing from them.
- **Inherited model**: `turn.model()` takes `provider` and `model` from `turn()`
  unless given its own. A call with no model anywhere is named after its
  operation alone and carries no `gen_ai.request.model`, but still
  `gen_ai.operation.name`, so the server keeps it.
- **Outcome** is `argos.run.outcome` on the root. Only `failed` sets status
  ERROR (code 2, message capped at 256 characters, plus `error.type`);
  `completed` is OK; `cancelled` stays UNSET, because a supervisor cut is not a
  failure. An open call is closed when its turn ends, and its own later
  `end()` is ignored.
- **Resource**: `service.name`, `service.version` (release),
  `deployment.environment.name`, `telemetry.sdk.{name,version,language}`.
- **Content** (`gen_ai.input.messages`, `gen_ai.output.messages`,
  `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`) is set whenever the
  caller passes it, as JSON capped at 8,192 characters per attribute; the SDK
  never invents content. The root takes `input`/`output` from `turn.end()` under
  the same two message keys, a model call from `end()`, and a tool from `end()`
  or from `run(fn, { arguments, resultOf })`; `resultOf` is caller code and a
  throw in it loses the result attribute, never the caller's result. `captureContent: false` strips it before anything
  leaves the process. The server can drop it too
  (`ARGOS_AGENT_DROP_CONTENT=true` in argos-workers; the default keeps it).
- **Heartbeat**: `initAgents` calls the same `sendHeartbeat` as the server half
  with `sdk.name` `@argos/browser/agents`, once per process, `heartbeat: false`
  to opt out. The once-per-period guard is keyed by SDK name, so the server and
  agents halves of one process each report their own component.
- **Delivery bounds**: every request carries a 10 s timeout (`Limits` in
  `transport.ts`, opt-in per caller; the browser transport and the heartbeat pass
  none and behave as before). A timed-out request is a network error to the retry
  policy. `flush({ timeoutMs })` aborts the in-flight request and the backoff at
  the deadline and resolves `false`; the unsent chunks are put back at the front
  of the queue (the 1,000-span cap still applies) and the five-second timer is
  armed. The sent-but-unanswered chunk is requeued too, so delivery is
  at-least-once: the event row is idempotent on `(trace_id, span_id)` but the
  worker's `steps` increment is not. A refusal for good (4xx, retries used up)
  is not requeued.
- **Failure** never reaches the agent. A bad DSN leaves an inert instance. The
  queue is 1,000 spans, oldest dropped; batches are 100 spans. A 2xx answer with
  `partialSuccess.rejectedSpans` is logged under `debug` and still counts as
  delivered, because retrying cannot fix a rejected span.
- **Why a separate tsup build**: as a third entry of the main build, the shared
  code was split into one more chunk and the browser bundle grew by 330 bytes of
  chunk plumbing. `scripts/size-budget.mjs` also fails if any file a browser
  entry loads contains agent code.

### Why the flush timer is unref'd

`setInterval` keeps the Node event loop alive: a script that calls `init()` and
never calls `close()` would hang forever. Browsers return a number from
`setInterval` and have no `unref`, so the call is optional-chained.

### Test environment

Node 26 defines a `localStorage` global that stays `undefined` unless the
process is started with `--localstorage-file`, and it shadows the one happy-dom
installs. `test/setup.ts` puts a real `Storage` implementation back so the
storage tests exercise the browser path instead of the fallback.

`ids.test.ts` re-imports `src/ids.ts` through `vi.resetModules()` for each
case, because the UUIDv7 counter is module state and would otherwise leak
between tests.
