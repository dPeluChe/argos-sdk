# argos-sdk

Product event and correlation SDK for [Argos](../docs/ARGOS_SPEC.md).

This repo holds one package, `@argos/browser`, with four entry points: the
browser half (`@argos/browser`), the Node half (`@argos/browser/server`), agent
telemetry for Node (`@argos/browser/agents`) and two commands, `argos doctor` and
`argos-sourcemaps`. There is no Python SDK: Python services report
errors through `sentry-sdk` (see [Recipe: python](#recipe-python)), and
the same goes for Go and Rust. The wire
format the SDK speaks is [`../docs/INGEST_API.md`](../docs/INGEST_API.md);
build notes are in [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md).

## What it is

The browser SDK produces **product events** — pageviews, clicks, anything the
app names — and carries the correlation spine that ties them to backend errors
and agent runs: `session_id`, `anon_id`, `user_id`, `trace_id`.

It does **not** capture errors. Point any existing Sentry SDK at Argos for
that; it speaks the same protocol. This package adds what no standard covers —
including the one line that makes those errors land in the same session as the
clicks around them:

```js
import * as Sentry from '@sentry/browser';
import { argosBeforeSend, init } from '@argos/browser';

init({ dsn, autoPageviews: true });
Sentry.init({ dsn, beforeSend: argosBeforeSend });
```

Tested against Sentry **11** (`@sentry/browser` and `@sentry/node`): a type
test in `test/types/` assigns `argosBeforeSend` to `beforeSend` under `strict`
and `exactOptionalPropertyTypes`, and runs in `npm run typecheck`.

Already have a `beforeSend`? Wrap it. `argosBeforeSend` passes a dropped event
(`null`) through as `null`, and awaits a promise before correlating it, so a
sync or async hook composes the same way:

```js
Sentry.init({
  dsn,
  beforeSend: (event, hint) => argosBeforeSend(scrub(event, hint)),
});
```

Without `beforeSend`, both halves still work and both still store — the errors
simply arrive with no session, and no screen can put them next to the visit
that produced them. Correlation is the one thing that cannot be repaired
afterwards, so this is the line to not skip.

Zero runtime dependencies. UUIDv7, W3C Trace Context and W3C Baggage are
implemented here rather than pulled in.

## Install

Not published to a registry. Install the tarball attached to each GitHub
release (a workflow builds and uploads it on every `v*` tag; how a release is
cut is in [`../docs/GUIDES/RELEASES.md`](../docs/GUIDES/RELEASES.md)):

```bash
npm install https://github.com/dPeluChe/argos-sdk/releases/download/v<VERSION>/argos-browser-<VERSION>.tgz
```

The lockfile records a plain HTTPS URL, so `npm ci` works in Docker and CI
with no git or SSH key. `npm install github:dPeluChe/argos-sdk` also works on
a developer machine (npm clones and builds through `prepare`), but it records
`git+ssh` in the lockfile and breaks `npm ci` wherever there is no key.

**pnpm.** pnpm 10 and older write this tarball to `pnpm-lock.yaml` without an
`integrity` hash, and a current pnpm (12) then fails
`pnpm install --frozen-lockfile` with `ERR_PNPM_MISSING_TARBALL_INTEGRITY`
(verified with pnpm 10.23 and 12.16). Fix it once and commit the lockfile:
either delete `pnpm-lock.yaml` and run `pnpm install` (it comes back with the
hash), or add `integrity: sha512-<hash>,` inside that entry's
`resolution: {...}`, with the hash from
`curl -sL <tarball URL> | openssl dgst -sha512 -binary | openssl base64 -A`.
npm and yarn need nothing more.

The package name stays `@argos/browser`, so every import below is unchanged.

## Check an install: `argos doctor`

It reads the code of a repo and lists, as steps, what is missing or worth changing in how
it reports to Argos. In a repo that has the SDK:

```bash
npx --no-install argos doctor
```

That line is also a whole prompt for a coding agent: _"Run `npx --no-install argos doctor`,
apply what it lists, and run it again until nothing is left."_ Keep `--no-install`: without the
SDK in the repo, `npx` would download whatever package is called `argos` on npm, which is not
ours. Where it is not installed yet, name the tarball:

```bash
npx --package https://github.com/dPeluChe/argos-sdk/releases/download/v<VERSION>/argos-browser-<VERSION>.tgz argos doctor
```

- **It only reads.** It changes no file, never opens a `.env`, and sends nothing about the
  repo. Its one request asks GitHub which SDK is the newest; `--offline` skips it.
- **TO DO** is missing or wrong. **CHECK BY HAND** is what the code does not tell: options that
  come from a variable or a spread, for example. **OPTIONAL** is off and worth knowing: the owner
  of the app decides, not the agent.
- It ends with what changed in the SDK and the rules to keep in mind.
- Each step has a stable id in brackets, the file and line, and the section of this README to read.
- In a monorepo it reports each app that uses Argos or Sentry, together with the shared packages
  it is built from, and names the ones that report nothing.
- For source maps it reads `package.json`, the bundler's config, `scripts/`, Dockerfiles and
  `.github/workflows`: whether the build writes them, something uploads them, and they are
  deleted before the folder is published.
- It looks at servers and AI agents too: errors, requests, logs, runs and their tokens. An Argos
  token written in the code is reported by its place, never by its value.
- It skips hidden folders (but `.github/workflows`), `node_modules`, builds, tests and links. If
  a file is too large to read it says so, and claims nothing is missing.
- A repo with `@argos-ci/cli`, another product, has two commands called `argos`. There, run
  `node node_modules/@argos/browser/dist/cli/argos.js doctor`.
- `--json` prints the same for a program. `--ci` exits 1 while something is left to do.
- It reads code, not production. After the deploy, `argos_setup_check` in the Argos MCP says
  whether events, release and source maps arrive.

What a repo decides not to use goes in `.argos.json`, next to the `package.json` of the app, so
nobody is asked twice. A doubt has its own id, as in `release-unseen`: skipping it still lets
the command say when the release is missing. The command reads that file and never writes it:

```json
{
  "reviewed": "0.19.0",
  "skip": { "auto-downloads": "the site has no files" }
}
```

`reviewed` is the version somebody last went through: the next run lists every change after it, and without it, all the recent ones.

It is a separate file of this package, for a terminal: nothing of it reaches the app.

## Consent, and what is written before it

`requireConsent` is off by default, so upgrading does not silently stop an
install's data arriving. Turned on, nothing is stored on the device and nothing
is sent until `grantConsent()` — the check sits in front of building an event,
because building one is what creates and persists the anonymous id.

Events from before a yes are **dropped, not buffered**: holding them until
consent arrives is still having collected them before it did. The page the
visitor is on when they agree does count, from that moment: `autoPageviews`
reports it by itself, and an app that sends its own page views calls
`pageview()` again.

### Withdrawing it

`revokeConsent()` leaves only the decision (`argos.consent`) on the device. It
removes the ids of the visitor, the visit, the user and the account, and drops
the events that had not left yet, retries included. An event already on its way
may still arrive. Other open tabs stop too, and a visitor who agrees again
gets new ids. Call it before `close()`: after it no client is left to record the
refusal, and what was pending is sent. `correlation()` and `traceHeaders()` answer `undefined` while there
is no consent. An app that starts with a refusal already stored cleans up what
versions before 0.20.2 left behind.

### Global Privacy Control and Do Not Track

With `requireConsent: true`, a browser that sends Global Privacy Control
(`navigator.globalPrivacyControl === true`) or Do Not Track
(`navigator.doNotTrack` or `window.doNotTrack` equal to `'1'`, or `'yes'` on
old Firefox) is treated as having refused, from `init` on: nothing is sent and
no `anon_id` or session is stored. `consentState()` reports `denied`, so a
banner can stay hidden. The signal is read live and never stored.

The signal is only a default. `grantConsent()` overrides it, and so does a
refusal the app already recorded, because both are the visitor's own choice
in your banner. **Your app is responsible for that choice**: call
`grantConsent()` only after the visitor has clicked yes, never to get around a
signal. Without `requireConsent` the signals are ignored, so a local build
keeps sending (tagged `development`, which analytics excludes by default).

Errors follow the same gate. While consent is not granted, `argosBeforeSend`
adds no `argos_*` tags and `instrumentFetch` adds no `traceparent` or
`baggage`, because building either would create an `anon_id`. Sentry still
sends the error; it just arrives without the visit.

A refusal is the one sticky direction. After `revokeConsent()`, an install that
does not require consent does not read that silence as a fresh yes.

The startup heartbeat (below) follows the same gate: with `requireConsent` on,
it waits for `grantConsent()`, and after a refusal it is never sent.

## Heartbeat

An install that only reports errors cannot prove it is live: no news is not
evidence. So `init`, `initServer` and `initAgents` each send a small heartbeat to
`POST /api/{project}/heartbeat/`, and ingest's `GET /api/{project}/check` lists
what has checked in under `components` (contract:
[`../docs/INGEST_API.md`](../docs/INGEST_API.md)).

```json
{
  "environment": "production",
  "release": "web@1.4.0",
  "runtime": "browser",
  "sdk": { "name": "@argos/browser", "version": "0.8.5" },
  "sentry": { "name": "sentry.javascript.browser", "version": "11.0.0" }
}
```

The answer names the newest SDK (`{"accepted": 1, "latest_sdk": "0.15.7"}`).
When the installed one is older, the SDK prints one `console.warn` with the
install command, for the developer: on a server, outside `production`, on
`localhost` or with `debug` on. A production page in a visitor's browser stays
quiet; the Argos interface shows the same notice on the project instead.

That is the whole body: no ids, no URL, nothing about the visitor. `environment`
and `release` are the ones events carry. `sentry` is a Sentry SDK found on the
page or process (read off its global, never imported), or `null`.

- **Browser:** at most once per browser per day (the date is kept in
  `localStorage` under `argos.heartbeat`; without storage, once per page load),
  and only once consent allows sending. `runtime` is `browser`.
- **Server:** one beat right after `initServer`, and a periodic one only when
  `heartbeatInterval` is set (60 000 to 3 600 000 ms, clamped). Periodic is
  opt-in on purpose: a serverless function that freezes between invocations, or
  a script that exits, would otherwise be reported as dead. A long-running
  server enables it with `heartbeatInterval: 60_000`, which costs about 1,440
  requests per day per process. Each repeat is jittered ±10 % so a fleet that
  booted together never arrives in lockstep, and each beat declares
  `interval_seconds` (rounded up to whole minutes) so Argos creates the
  `argos.keepalive` monitor that judges the silence. `close()` stops the timer and is
  meant for process shutdown: a second `initServer` in the same process does not
  take the beat over, because the beat proves the process is alive, not the
  instance. `heartbeat: false` turns every beat off. `runtime` is `node`,
  `sdk.name` is `@argos/browser/server`.
- **Agents:** once per process, right after `initAgents`. `runtime` is `node`,
  `sdk.name` is `@argos/browser/agents`.

It is fire and forget: a failure never throws, and with `debug: true` it logs
`heartbeat delivered` or `heartbeat failed`. `heartbeat: false` turns it off.

## The tenant an event happened in

`account(id)` marks which workspace, company or team a visit belongs to, and it
sticks like the anonymous id — every later event carries it without being told
again. `signOut()` forgets the person and the tenant and keeps the anonymous id,
which is about the device.

Pass a **stable identifier**: a row id, a UUID. Never a display name. It is
stored exactly as given and never normalised, so `Acme`, `acme` and `acme ` are
three different tenants for the rest of time.

## What survives a closed tab

Whatever could not be delivered is written to `localStorage` and sent by the
next visit: at most 200 events, none older than seven days. That age is not a
round number — it matches `MaxBackdate` in the ingest, which **clamps** an older
timestamp instead of refusing it. Inside the window a resend is a no-op, because
the stored row's key is the event's own id and time. Past it, the same event
would land a second time carrying a moment that never happened.

Nothing waits for the 5 s timer when the page goes. A landing page left for
`/login` by a full navigation one second in still sends its pageview:
`visibilitychange → hidden` or `pagehide` (whichever fires first) hands the
whole buffer to `navigator.sendBeacon`. The beacon body is `text/plain` on
purpose, so a cross-origin ingest needs no preflight. It can still be lost if
the pageview was never recorded (consent pending, `autoPageviews` off and no
`pageview()` call, `init` running after the click), or if the browser accepts
the beacon and the network then drops it. When `sendBeacon` refuses or throws,
the batch goes to the outbox and a keepalive `fetch`.

## Quick start

```ts
import { init, track, identify, pageview, instrumentFetch } from '@argos/browser';

init({
  dsn: 'https://a1b2c3d4e5f6@ingest.argos.dev/42',
  environment: 'production',
  release: 'web@2026.8.1',
});

pageview();
track('checkout_started', { plan: 'pro' });
identify('user_8871');

// Attach traceparent + baggage to same-origin requests, so backend events
// land in the same session.
instrumentFetch();
```

Name the release `<app>@<version or sha>`, as in `web@2026.8.1` or
`web@b905f8e`, and give Sentry and the source map upload the same string. A
bare `0.6.0` collides across the apps of a project: every app sending it shares
one release, and its project-level source maps.

The DSN follows Sentry's anatomy, so one string works for both this SDK and a
Sentry SDK pointed at Argos. The explicit form is equivalent:

```ts
init({ projectId: '42', publicKey: 'a1b2c3d4e5f6', host: 'https://ingest.argos.dev' });
```

## API

| Function                             | What it does                                                              |
| ------------------------------------ | ------------------------------------------------------------------------- |
| `init(options)`                      | Creates the client, starts the flush timer, returns it                    |
| `track(name, props?)`                | Queues a product event                                                    |
| `pageview(path?)`                    | `track('pageview', …)` with attribution; defaults to `location.pathname`  |
| `notFound(path?)`                    | `track('not_found', …)` from a 404 page; see "Outbound links…" below      |
| `identify(userId)`                   | Writes the `anon_id → user_id` alias and stamps `user_id` on later events |
| `account(accountId)`                 | Sets the tenant; sticky, stamped on every later event                     |
| `signOut()`                          | Clears the user and the tenant                                            |
| `grantConsent()` / `revokeConsent()` | See "Consent" above                                                       |
| `argosBeforeSend`                    | Sentry `beforeSend` hook: stamps the visit onto an error                  |
| `correlation()`                      | The current session, anon, user and account ids                           |
| `flush()`                            | Sends everything buffered; resolves when the queue drains                 |
| `traceHeaders()`                     | `{ traceparent, baggage }` for one outbound request                       |
| `instrumentFetch(options?)`          | Wraps `window.fetch` to attach those headers; returns the undo            |
| `close()`                            | Sends what is left, detaches listeners and stops the timer                |
| `getClient()`                        | The active `ArgosClient`, or `undefined`                                  |

Every call is a no-op before `init`. Analytics must never break the host app.

`ArgosClient` is exported too, for apps that would rather hold the instance
than use the module-level singleton.

### Server half: `@argos/browser/server`

For Node. It has no session of its own: it continues the visit the browser
started, read off the `traceparent` and `baggage` that `instrumentFetch`
attached.

```ts
import { initServer } from '@argos/browser/server';

const argos = initServer({ dsn: process.env.ARGOS_DSN });

app.post('/checkout', async (req, res) => {
  argos.visit(req.headers)?.track('order_placed', { total: 42 });
  await argos.flush(); // explicit: a server has no page-hide to flush on
  res.end();
});
```

`visit()` returns `undefined` for a request that did not come from an
instrumented page (a cron, a webhook), so those never count as visits.

`visit()` also takes a web `Headers`, so fetch-style runtimes (Hono, Next.js
route handlers, Cloudflare Workers) pass the request's headers as they are:

```ts
// Hono
app.post('/checkout', async (c) => {
  argos.visit(c.req.raw.headers)?.track('order_placed', { total: 42 });
  await argos.flush();
  return c.json({ ok: true });
});

// Next.js route handler, Workers: same thing with `request.headers`
export async function POST(request: Request) {
  argos.visit(request.headers)?.track('order_placed');
  await argos.flush();
  return Response.json({ ok: true });
}
```

`flush()` resolves `true` when everything collected so far was delivered, also
what another `flush()` was sending, and takes about a minute at most. When Argos
is busy or out of reach it resolves `false` and keeps the events for the
next `flush()`, so an order is not lost to a short outage; a process that ends
before then loses them. It never rejects. At most 100,000 events wait for a `flush()`
(`maxBufferSize`): past that the oldest go, that `flush()` resolves `false`, `argos.dropped` counts them, and the next
event carries the count as `argos.dropped_events`.

The visit comes from headers that anybody can write, like any analytics a browser
sends. A malformed id is ignored, but a caller who knows somebody's session id can
file events under it. Use the visit for analytics, never to decide who the user is.

`initServer` takes `debug: true` too, and then logs each request's visit (or
why there was none), each flush's result and the startup heartbeat's.

With `deprecations: true`, the process's own `DeprecationWarning`s ride along
as `deprecation` events — no visit required, a cron's warning has no session.
Node's `code` (`DEP0025`) travels as the condemned API's id, each distinct
warning is reported once per process, and `flush()` sends them with everything
else. The process gets one `warning` listener however often `initServer` runs
(hot reload); the latest instance with the option receives, until its
`close()`. Where `process.on` does not exist (edge runtimes) the option does
nothing.

```ts
const argos = initServer({ dsn: process.env.ARGOS_DSN, deprecations: true });
```

### Visits of AI agents

ChatGPT, Claude, Perplexity and the crawlers behind them read the HTML and most
never run the browser SDK, so only the server that answers can see them.
`aiVisit()` looks at one request and queues the visit when it comes from one of
them; for anybody else it does nothing and returns `false`. It never throws.
Needs Argos 0.17 or newer: an older one refuses these events without an error.

```ts
// Next.js: middleware.ts (Next 16: proxy.ts, with `export function proxy`)
import { NextResponse, type NextFetchEvent, type NextRequest } from 'next/server';
import { initServer } from '@argos/browser/server';

// initServer throws without a DSN: a preview without the variable must still answer.
const dsn = process.env.ARGOS_DSN;
const argos = dsn ? initServer({ dsn, heartbeat: false }) : undefined;

export function middleware(request: NextRequest, event: NextFetchEvent) {
  if (argos?.aiVisit(request)) event.waitUntil(argos.flush());
  return NextResponse.next();
}
```

```ts
// Cloudflare Pages: functions/_middleware.ts, for a static landing. `heartbeat:
// false` because a Worker cannot send anything before its first request.
import { initServer } from '@argos/browser/server';

export const onRequest: PagesFunction<{ ARGOS_DSN?: string }> = async (context) => {
  const response = await context.next();
  const dsn = context.env.ARGOS_DSN;
  if (!dsn) return response;
  const argos = initServer({ dsn, heartbeat: false });
  if (argos.aiVisit(context.request, { status: response.status })) {
    context.waitUntil(argos.flush());
  }
  return response;
};
```

```ts
// Express, before the routes
app.use((req, res, next) => {
  res.on('finish', () => {
    if (argos?.aiVisit(req, { status: res.statusCode })) void argos.flush();
  });
  next();
});
```

- What is sent: the path without its query, the user agent, the `Signature-Agent`
  header when there is one, and the status you pass. Never the address.
- Only `GET`, and never scripts, styles, images, fonts, `robots.txt`, XML (a
  sitemap, a feed) or `/_next/`.
- Next's middleware runs before the page, so it has no status to pass: those
  visits do not say whether the agent got an error. The other two do.
- Argos names the agent and says what it reads for (to answer a person, to feed
  a search or to train a model), so a new bot of a known vendor needs no update
  here. A user agent is a claim anybody can copy: read these as visits that say
  they are ChatGPT.
- The cloud browsers of ChatGPT and Google do run the browser SDK. Argos counts
  those page views apart, as `browser_visits`, and files the session as
  automation.
- An agent that drives the person's own browser (Claude in Chrome, Comet) looks
  like that person. Nothing here tells them apart.
- Not needed where Argos already receives every request of the app with its user
  agent (Sentry transactions or OTLP spans, unsampled): it reads the agent from
  there. With both, a visit counts twice.

### Healthchecks

A liveness probe (Docker's `curl`, `kube-probe`, a load balancer) is a request
Argos files apart from traffic: hidden from the request and log reads by
default, never dropped. Argos detects the common ones itself; the SDK declares
the rest with the attribute `argos.probe`, and Argos records whether the SDK,
its own detection, or both recognised it.

`initServer({ probes: ['/healthz', '/ready*'] })` takes the same path globs as
the project's `probe_paths` (a whole-path match, `*` spans slashes, the query is
ignored). Requests are sent by Sentry, not by this SDK, so the marks go in
Sentry's hooks:

```ts
const argos = initServer({ dsn: process.env.ARGOS_DSN, probes: ['/healthz'] });

Sentry.init({
  dsn: process.env.ARGOS_DSN,
  traceLifecycle: 'static', // Sentry 11 skips the next hook without it
  beforeSendTransaction: argos.markProbe, // tag and trace data `argos.probe`
  beforeSendLog: argos.markProbeLog, // logs whose `url.path` attribute matches
});
```

`argos.isProbe(path)` answers the same question for your own code. A log is
marked only when it carries `url.path`; add it where you log the request.

Other SDKs set the attribute themselves. With sentry-python, tag the
healthcheck's transaction and mark its log line:

```python
import sentry_sdk

def healthz(request):  # inside the view or handler
    sentry_sdk.set_tag("argos.probe", "true")
    ...

def before_send_log(log, hint):
    if "/healthz" in str(log.get("body", "")):
        log["attributes"] = {**log.get("attributes", {}), "argos.probe": True}
    return log

sentry_sdk.init(dsn=os.environ["ARGOS_DSN"], before_send_log=before_send_log)
```

With OTLP, set the attribute `argos.probe` to `true` on the request span or the
log record.

### Agents half: `@argos/browser/agents`

For Node 20+ (global `fetch`), and nothing in it reaches the browser bundle. It
sends an agent run as an OTLP trace: **one trace per turn**, a span for the turn,
one per model call, one per tool call and one per step. Anything that already speaks OTLP can
point at the same endpoint instead; this is the zero-dependency way to do it.

```ts
import { initAgents, spineFrom } from '@argos/browser/agents';

const agents = initAgents({ dsn: process.env.ARGOS_DSN, serviceName: 'tasky-worker' });

app.post('/chat', async (req, res) => {
  const spine = spineFrom(req.headers); // the visit that sent this request, if any
  const turn = agents.turn({ agent: 'tasky', userId: req.user.id, ...(spine && { spine }) });

  await turn.run(async () => {
    const answer = await turn.model({ provider: 'anthropic', model: 'claude-sonnet-4-5' }).run(
      () => callModel(),
      (r) => ({
        inputTokens: r.usage.input,
        outputTokens: r.usage.output,
        cachedInputTokens: r.usage.cacheRead,
      }),
    );
    await turn.tool({ name: 'create_task' }).run(() => createTask(answer));
  });
  await agents.flush(); // before the response in a serverless handler, or before exit
  res.end();
});
```

Without `run`, call `.end()` yourself: `call.end({ inputTokens, outputTokens })`,
`tool.end({ error })`, `turn.end({ outcome: 'completed' | 'failed' | 'cancelled' })`.

- **A model set once.** `provider` and `model` given to `turn()` are inherited by
  `turn.model()`, which takes them again only to override (a second model in the
  same turn, an `embeddings` call). With neither anywhere the span still goes out
  with its operation and no model.
- **Your own attributes.** `attributes: { 'tasky.run_id': id, trigger: 'cron' }`
  on `turn()`, `turn.model()` and `turn.tool()` lands on that span only (a string,
  number or boolean each). At most 32 per span, keys up to 128 characters, strings
  cut at 512; the rest is dropped. Keys starting with `gen_ai.` or `argos.`, and
  `error.type`, belong to the SDK: they are dropped, and `debug: true` logs each
  one, so nothing can overwrite the outcome, the tokens or the session.
- **Why a turn was cancelled.** `turn.end({ outcome: 'cancelled', reason: 'user
pressed stop' })` stores `argos.run.cancel_reason` on the turn, cut at 256
  characters. It is ignored for any other outcome, and it is not content:
  `captureContent: false` does not strip it, so keep personal data out of it.
- **The turn's own input and output.** `turn.end({ input, output })` puts them on
  the turn's span as `gen_ai.input.messages` / `gen_ai.output.messages`, with the
  same 8,192-character cap and the same `captureContent` gate as model content.
- **Steps: the work that is neither a model nor a tool.** `turn.step({ name:
'human_approval' })` (also `retrieval`, `subagent`, anything) opens a span with
  `gen_ai.operation.name` = `step` and `argos.step.name`. It takes `attributes`
  and `end({ input, output, error })` (content under the usual gate), and
  `step.run(async (step) => ...)` fails it on a throw. Steps nest: a step has its
  own `model()`, `tool()` and `step()`, and each child's parent is that step. A
  child still open when its step ends keeps running until it ends or the turn does.
  The server stores a step like any other agent span and counts it in the run's
  `steps`.
- **Tool content without `end()`.** `tool.run(fn, { arguments, resultOf })`
  records the arguments, and `resultOf(result)` picks what of the result to
  record (like `usageOf` for a model). Without `resultOf` no result is sent; the
  arguments are kept when the tool throws.

- **Cached and reasoning tokens are subsets.** `cachedInputTokens` and
  `cacheWriteTokens` are already inside `inputTokens`, `reasoningOutputTokens`
  is already inside `outputTokens`. Pass the provider's totals as they are and
  never add the parts to them. `costUsd` is optional: send it only when the
  provider or gateway reported one, otherwise the server prices the call.
- **Cancelled is not failed.** An `AbortError`, or an abort of the `signal` given
  to `turn()`, ends the turn as `cancelled` and records no error. A timeout
  (`AbortSignal.timeout`) stays a failure.
- **Content is sent when you pass it.** `input` / `output` given to
  `call.end()` and `arguments` / `result` given to `tool.end()` go out as JSON
  capped at 8,192 characters each; the SDK never invents content, it only
  forwards what you hand it. Set `captureContent: false` in the options to
  strip it all before anything leaves the process. The Argos server can also
  drop it on its side (`ARGOS_AGENT_DROP_CONTENT=true` in argos-workers; the
  default keeps it).
- **It never throws into the agent.** A bad DSN logs once and turns the module
  into a no-op; a failed send is retried like events and then given up on, and
  each request is cut after 10 seconds without an answer, so a dead connection
  cannot hold a process open. `flush()` resolves `true` when everything was
  delivered. Spans leave when a turn ends, in batches, at the latest after five
  seconds (that timer does not keep the process alive, so call `flush()` before
  exiting). The queue holds 1,000 spans and drops the oldest past that
  (`agents.dropped`).
- **A bounded flush.** `await agents.flush({ timeoutMs: 3000 })` waits at most that
  long (it also covers a flush already on the wire) and resolves `false` when the
  time is up. The spans it had not delivered go back to the front of the queue
  for the next `flush()` or the five-second timer, so nothing is lost silently.
  A request cut mid-flight may still have reached the server, so a resent span can
  arrive twice: the stored span is the same row, but the run's `steps` counter
  can count it again. A flush that fails for good (bad key, retries used up) is
  not requeued: those spans are given up on, as before.
- **Spans without `gen_ai.*` are dropped by the server.** Every span this SDK
  emits carries one, so none of yours is lost that way; a span you add through
  another OTLP exporter into the same trace without one is not stored, and the
  server says so in the `partialSuccess` answer (`rejectedSpans`), which
  `debug: true` logs. Do not rely on that for spans of this SDK.
- **Spans the server rejects are logged** with `debug: true`, from the OTLP
  partial-success answer.
- **Heartbeat.** `initAgents` sends the same startup heartbeat as the server
  half (once per process, `sdk.name` `@argos/browser/agents`, `runtime` `node`), so
  a component that only runs agents shows as installed in `/check`.
  `heartbeat: false` turns it off; see [Startup heartbeat](#startup-heartbeat).

The wire contract is in [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md#agent-telemetry-over-otlp).

### init options

| Option            | Default      | Notes                                                                    |
| ----------------- | ------------ | ------------------------------------------------------------------------ |
| `dsn`             | —            | Required unless `projectId` + `publicKey` + `host` are given             |
| `environment`     | `production` |                                                                          |
| `release`         | —            | `<app>@<version or sha>`, e.g. `web@1.4.0`; see Quick start              |
| `flushIntervalMs` | `5000`       |                                                                          |
| `maxBatchSize`    | `50`         | Also the trigger for an immediate flush                                  |
| `maxBufferSize`   | `1000`       | Past this the oldest events are dropped and counted                      |
| `autoPageviews`   | `false`      | `true` or an object of options — see below                               |
| `pageTitle`       | `true`       | Send `document.title`; `false` when titles name people or private things |
| `secretParams`    | `[]`         | URL parameters whose value is private — see below                        |
| `webVitals`       | `true`       | One `web_vital` event per metric, on page hide                           |
| `engagement`      | `true`       | `page_engagement` events: engaged time per page — see below              |
| `autoClicks`      | `false`      | Track elements marked `data-argos-event` — see below                     |
| `autoOutbound`    | `false`      | `outbound_click` on links to another host — see below                    |
| `autoDownloads`   | `false`      | `true` or a list of extensions: `file_download` — see below              |
| `autoFrustration` | `false`      | `rage_click` and `dead_click` — see below                                |
| `deprecations`    | `false`      | Report warnings about APIs on their way out — see below                  |
| `requireConsent`  | `false`      | See "Consent" above                                                      |
| `debug`           | `false`      | Log what the SDK does to the console — see below                         |
| `heartbeat`       | `true`       | One startup heartbeat — see "Startup heartbeat"                          |
| `trackVisitor`    | `true`       | `visitor_id` on pageviews — see "Returning visitors"                     |

### Debug mode

`init({ debug: true })` logs to `console.info`, every line prefixed `[argos]`,
enough to check an integration without opening the dashboard:

```
[argos] init https://ingest.argos.dev project 42, consent unknown, session 0192f3a7-…
[argos] queue product checkout_started
[argos] drop signup_clicked: consent pending
[argos] drop signup_clicked: consent denied by gpc
[argos] flush 2 via fetch
[argos] ingest 401 {"error":"unknown public key"}
[argos] retry 1 in 412ms
[argos] flush 1 via beacon
[argos] outbox kept 3
```

It covers init, every event queued or dropped (and why), every flush and the
transport it used, the ingest status (with the error body on a 4xx), retries,
and the outbox. Calls made before `init` cannot be logged: there is no client
yet to know `debug` was asked for. The id given to `identify` is never printed. With `debug` off, nothing is written.

### Automatic pageviews

```ts
init({ dsn, autoPageviews: true });
```

Fires on load, on `history.pushState` / `replaceState`, on `popstate`, and on a
back/forward cache restore. A prerendered page counts once it is shown.
Props: `path`, `title`, `previous_path`, `pageview_id`, plus the attribution
below.

Navigations settle first: a route must stay unchanged for 300 ms before its
pageview goes out, so a redirect burst (`/login` then `/app` a few ms later)
counts once, for the final route. The first load, a bfcache restore and a
prerender activation are immediate. A pending route is reported at once when
the page is hidden, on `flush()` and `close()`, and before any `track()` or
`pageview()` call, so event order and page attribution stay right.

A pageview is emitted only when the **page identity** changes. That identity is
the pathname plus the query parameters that select content, sorted; `utm_*` and
the usual click ids (`gclid`, `fbclid`, …) are dropped, and so is the hash. The
value of a parameter named like a secret (`token`, `api_key`, `password`, the `code` of
a login…) is sent as `[Filtered]`, there, in the referrer and in a link inside another
(`?next=/invite?token=…`).
A `replaceState` that only rewrites campaign parameters is therefore the same
page, not a second pageview.

| Option              | Default   | Notes                                                              |
| ------------------- | --------- | ------------------------------------------------------------------ |
| `extraIgnoreParams` | `[]`      | Parameters to ignore besides the built-in list                     |
| `ignoreParams`      | click ids | Replaces the built-in list; `utm_*` is always ignored on top of it |
| `hashMode`          | `false`   | Make the hash part of the identity, for hash-based routers         |
| `settleMs`          | `300`     | Quiet time before a navigation is reported; `0` reports each one   |

Ignoring a parameter only says it is the same page: an error still carries the
whole URL. To hide a value, use `secretParams`.

`close()` restores the original `pushState` and `replaceState`. Calling `init()`
again on the same page (React StrictMode, hot reload) does not count it twice,
and neither does a manual `pageview()` for the page already reported.

### Private URL parameters

Argos knows that `token` or `password` are secrets; it cannot know that your
`folio` is private. Name yours:

```ts
init({ dsn, autoPageviews: true, secretParams: ['folio', 'rfc'] });
Sentry.init({ dsn, beforeSend: argosBeforeSend });
```

Their value goes out as `[Filtered]` in page paths, referrers and, through
`argosBeforeSend`, in the URL, `Referer`, breadcrumbs (console output included)
and script names of an error, also while consent is pending. A campaign parameter
you name (`ref`) is left out of the attribution. With `autoPageviews` two folios
are still two pageviews, under one path.

Not covered: the text of an error message or of a `deprecation`, the `extra` and
`contexts` of an error, a page title that is not a link (see `pageTitle`), what you pass to `track()`, a value in the
path itself (`/orders/A-91`), traces, and errors captured before `init()`, which
only lose the names Argos knows.

### Engaged time

Every page that got a pageview also reports how long it was actually looked
at: `page_engagement` with `pageview_id`, `path`, `engaged_ms` and
`scroll_depth` (0-100). The clock runs only while the tab is visible and the
window focused, and the report goes out on the next navigation, when the page
is hidden, and every minute of reading in between, so the last page of a visit
counts too. `engagement: false` turns it off.

### Attribution

Every pageview — automatic or from `pageview()` — carries the campaign
parameters of the **current** URL, when they are there:

| Prop                                                                  | When                                                           |
| --------------------------------------------------------------------- | -------------------------------------------------------------- |
| `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term` | Present and non-blank in the URL, trimmed, capped at 200 chars |
| `ref`                                                                 | A `?ref=` value is present, trimmed, capped at 200 chars       |
| `click_id_source`                                                     | An ad-network click id is present: `gclid`, `fbclid`, …        |

Nothing is remembered between pageviews: a second pageview without a campaign
sends none, and the server keeps the first one of the session. `click_id_source`
is the **parameter name only** — the click id value itself is never sent.

Reporting these is not the same thing as identifying a page. `pageKey()` still
strips `utm_*` and the click ids, so a campaign-tagged landing is the same page
as an untagged one. The same goes for `ref`.

### Returning visitors

Every browser pageview carries `visitor_id`: a random UUID, created on the first
pageview and kept in `localStorage` (`argos.visitor_id`), so a later visit from
the same browser is recognised. It is not derived from anything about the
person, uses no cookie and no fingerprinting, and is separate from `anon_id`.

- Nothing is created or sent before consent (`requireConsent`), or after a
  refusal.
- Without usable `localStorage` the property is left out rather than replaced by
  a per-page id.
- The visitor can clear it by clearing site data. `trackVisitor: false` in
  `init` turns it off entirely. The Node client never sends it.

And once per visit, on the first pageview, what no request header carries:

| Prop                                | Source                                                        |
| ----------------------------------- | ------------------------------------------------------------- |
| `referrer`                          | `document.referrer` at the entry                              |
| `screen_width`, `screen_height`     | `screen`                                                      |
| `viewport_width`, `viewport_height` | `innerWidth` / `innerHeight`                                  |
| `language`                          | `navigator.language`                                          |
| `timezone`                          | `Intl` resolved time zone (IANA)                              |
| `argos_webdriver`                   | `true` when `navigator.webdriver` is `true`; absent otherwise |

`argos_webdriver` is a hint that the browser is driven by automation (Selenium,
Playwright, Puppeteer). The prefix keeps it clear of your own props. It is never
sent as `false`, and the SDK does not filter on it: classifying the visit is up
to the server.

Browser, OS and device type are not sent: ingest reads them from the
User-Agent. Country, region and city are not sent either: ingest looks them up
from the request IP and stores them on the visit, never the IP itself.
`timezone` is the fallback when that lookup is off or finds nothing. Anything
the browser does not expose is left out rather than sent
as zero. Details and what was rejected: [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md).

### Click tracking without writing JavaScript

```ts
init({ dsn, autoClicks: true });
```

```html
<button data-argos-event="signup_clicked" data-argos-event-plan="pro">Sign up</button>
```

The name comes from `data-argos-event`, and every `data-argos-event-*`
attribute becomes a prop. The nearest marked ancestor wins, so marking a button
still reports when the click lands on an icon inside it.

**Marked elements only** — never every click. A tracker that reports all of
them collects the text of whatever a person clicked, which is a privacy problem
the install did not ask for.

One delegated listener, registered on the capture phase so a menu or modal that
calls `stopPropagation` cannot silently delete the event. It is passive and
never calls `preventDefault`: an analytics listener that can cancel a click can
break a checkout button.

### Rage clicks and dead clicks

```ts
init({ dsn, autoFrustration: true });
```

| Event        | Sent when                                                                  |
| ------------ | -------------------------------------------------------------------------- |
| `rage_click` | Three clicks on one spot, less than a second apart. Once per streak        |
| `dead_click` | A button or link is clicked and nothing on the page answers in 2.5 seconds |

Both carry `{ selector, path }`. The selector is made of tags, `data-argos-event`, `data-testid`,
`id`, `role` and class names (`form#checkout > button.btn`), **never of the text** of the page.
Names with digits are left out, since they are usually generated or belong to a row. If your ids
or classes hold personal data, do not turn this on.

- An answer is any change in the document, a scroll, a field that changes, a page or window that
  opens, or media that plays. A page that is always moving (a clock, a ticker) hides dead clicks.
- A button that only changes a `<canvas>`, or copies text without saying so, does look dead. Put
  `data-argos-ignore` on it, or on any element around it, to report nothing from there.
- Three fast clicks on a "+" or a "next" count as rage: they need the same attribute.
- Clicks in fields, with the keyboard, or that select text are not counted. At most 20 of these
  events leave per page load.
- They do not count as interactions of the visit, so they do not change the bounce rate.

### Outbound links, file downloads and 404s

```ts
init({ dsn, autoOutbound: true, autoDownloads: true });
```

| Event            | Props                       | Sent when                                                             |
| ---------------- | --------------------------- | --------------------------------------------------------------------- |
| `outbound_click` | `url`, `host`               | A link to another host is clicked, ctrl/cmd-clicked or middle-clicked |
| `file_download`  | `url`, `extension`          | A link whose path ends in a download extension is clicked             |
| `not_found`      | `path`, `referrer` (if any) | The app calls `notFound()`                                            |

- **Outbound** means a different `host` than the page's, so a subdomain
  (`docs.example.com` from `www.example.com`) and another port count, as in
  Plausible. `mailto:`, `tel:` and other non-http links are never reported.
- **Downloads** use Plausible's list (`DOWNLOAD_EXTENSIONS`: pdf, xlsx, docx,
  zip, dmg, mp4 and so on). An array replaces it:
  `autoDownloads: [...DOWNLOAD_EXTENSIONS, 'epub']`. A file on another host is a
  `file_download`, never also an `outbound_click`.
- `url` is origin and path only, capped at 2048 characters. The query string
  and the fragment are dropped, which removes the common place for tokens and
  emails but not all of them: a secret in the path itself (`/reset/<token>`,
  a signed download path) is sent as is. Do not use these options on pages that
  link to such URLs, or track those links yourself.
- Links resolve against `<base href>` like the browser does, and links or
  marked elements inside a shadow root are found through the composed path.
- Same listener as `autoClicks`: capture phase, passive, never delays or
  cancels the navigation. A link that leaves the page is sent by the unload
  flush (`sendBeacon`). A marked `data-argos-event` link reports both events.

`notFound(path?)` defaults to `location.pathname`; `referrer` is
`document.referrer` without its query. Call it once from the 404 page:

```tsx
// Next.js app/not-found.tsx
'use client';
import { useEffect } from 'react';
import { notFound } from '@argos/browser';

export default function NotFound() {
  useEffect(() => notFound(), []);
  return <h1>Page not found</h1>;
}
```

In React Router or Vue Router, call it from the catch-all route's component on
mount. If that route redirects, pass the address that was asked for,
`notFound(pathname)`: by the time it runs, `location` can hold the new one. A
nested route without its own catch-all reports nothing. All three events wait for consent like any other.

### Deprecations, while there is still time

```ts
init({ dsn, deprecations: true });
```

A deprecation warning is the inverse of an error: it does not matter that it
keeps happening, it matters to see it weeks before the removal breaks the app.
The warning usually sits in the browser console for months while nobody is
watching. This option reports it to Argos, where it lands in the deprecations
registry with a planning lifecycle.

Two capturers, one per kind of warning:

- **`ReportingObserver`** sees what the browser engine deprecates — the only
  channel those warnings exist in, and the one that carries the removal date
  when Chrome has announced one.
- **the `console.warn` wrapper** sees what libraries emit: a CDN script has no
  other way to report its own deprecation.

Both are on with `deprecations: true`; either can be turned off, and extra
phrases can join the built-in net:

```ts
init({
  dsn,
  deprecations: { patterns: ['retiredversion'], observer: true, console: true },
});
```

The built-in net is the server's: `deprecat` and `no longer supported` anywhere,
`will be removed`, `sunset` and `obsolete` only with a subject word (api,
method, feature, option, version…) in the same sentence, so "Your account will
be removed" is not a deprecation. An extra pattern is a plain case-insensitive
substring with no such rule.

A warning is reported **once per tab session** — a condemned CDN warns on every
page load, and the registry groups by message anyway. Captured warnings pass
through the same consent gate as every event: while consent is pending nothing
is sent or stored, and the same warning is reported once consent is granted.
The console itself stays exactly as it was: the capture is a side effect, never
a replacement.

Firefox reports nothing (no `ReportingObserver`, and its engine's messages
never pass through the JavaScript console) — a declared gap, not a hidden one.

### Web vitals

On by default; turn it off with `webVitals: false`.

```ts
init({ dsn, webVitals: false });
```

LCP, CLS, INP, FCP and TTFB, read straight from `PerformanceObserver` — no
`web-vitals` dependency. Each metric is reported **once**, on page hide, as
`track('web_vital', { metric, value, rating, path })`, riding the same unload
batch as everything else: one extra event per metric (up to five) per page view,
sent only after consent like any other event. The code is already in the
bundle, so enabling adds no download; the runtime cost is a few
`PerformanceObserver`s. Nothing starts in Node or without a `document`. An entry type the browser does not support (INP on
Safari) is skipped silently.

### instrumentFetch options

`origins` is an allowlist of exact origin strings or regexes. The default is
same-origin only: session ids are correlation data and never go to a third
party by accident.

```ts
const undo = instrumentFetch({ origins: ['https://api.example.com', /\.example\.com$/] });
```

Init order does not matter. When Sentry tracing or OpenTelemetry already
wrote a `baggage` header, the `argos.*` entries are merged into it: foreign
entries are kept, ours replaced, and no key appears twice. An existing
`traceparent` is never overwritten.

## Recipes

One per stack, each complete on its own: follow only the one the app runs on
(one per half, for a front end and a server). Every snippet reads the DSN from
configuration; the Argos app page has the value. The agent brief Argos copies
for an app with no platform links to these headings, so they keep their names:
`recipe-browser`, `recipe-nextjs`, `recipe-node`, `recipe-python`,
`recipe-go`, `recipe-rust`, `recipe-http`. The snippets are the ones the Argos UI renders,
and a test in argos-frontend checks they match.

<!-- prettier-ignore-start -->
### Recipe: browser

React, Vite, JavaScript or TypeScript. Set `VITE_ARGOS_DSN` (another bundler:
its public-variable prefix); it is embedded at build time, so a Dockerfile
needs `ARG VITE_ARGOS_DSN` and `ARG VITE_ARGOS_RELEASE` passed to the build.
`VITE_ARGOS_RELEASE` is `<app>@<version or sha>`, e.g. `web@b905f8e`.

```bash
npm install https://github.com/dPeluChe/argos-sdk/releases/download/v<VERSION>/argos-browser-<VERSION>.tgz
npm install @sentry/browser@^11
```

```typescript
import { init, track, identify, account, instrumentFetch } from '@argos/browser'

init({
  dsn: import.meta.env.VITE_ARGOS_DSN,
  environment: 'production',
  autoPageviews: true,
  // Elements marked data-argos-event report themselves — see below.
  autoClicks: true,
})

// Same-origin requests carry traceparent and baggage, so backend
// events land in this visit.
instrumentFetch()

track('checkout_started', { plan: 'pro' })
identify('user_8871')

// The tenant the visit belongs to. Sticky: every later event carries
// it. Pass a stable id, never a display name — it is stored verbatim.
account('acct_1f2e3d')
```

```html
<button data-argos-event="signup_clicked" data-argos-event-plan="pro">
  Sign up
</button>
```

```javascript
import * as Sentry from '@sentry/browser'
import { argosBeforeSend } from '@argos/browser'

Sentry.init({
  dsn: import.meta.env.VITE_ARGOS_DSN,
  // Stamps this visit onto the error. Read per event, so a session
  // renewed after idle is the one the error is filed under.
  beforeSend: argosBeforeSend,
  environment: 'production',
  release: import.meta.env.VITE_ARGOS_RELEASE,
})
```

- `init` sends the startup heartbeat itself.
- API on another origin: `instrumentFetch({ origins: ['https://api.example.com'] })`,
  and that API's CORS must allow the `traceparent` and `baggage` headers.
- A Content-Security-Policy needs the ingest origin in `connect-src`.
- Bundled code: upload [source maps](#source-maps).

### Recipe: nextjs

App Router. Set `NEXT_PUBLIC_ARGOS_DSN` (browser) and `ARGOS_DSN` (server) to
the same DSN; `NEXT_PUBLIC_*` is inlined by `next build`.

```bash
npm install @sentry/browser@^11 @sentry/node@^11 https://github.com/dPeluChe/argos-sdk/releases/download/v<VERSION>/argos-browser-<VERSION>.tgz
```

```typescript
// instrumentation-client.ts — Next runs it once in the browser, before
// hydration, so no layout component is needed.
import * as Sentry from '@sentry/browser'
import { init, instrumentFetch, argosBeforeSend } from '@argos/browser'

init({ dsn: process.env.NEXT_PUBLIC_ARGOS_DSN, autoPageviews: true, autoClicks: true })
// Without this, requests carry no baggage and server errors get no session.
instrumentFetch()
Sentry.init({ dsn: process.env.NEXT_PUBLIC_ARGOS_DSN, beforeSend: argosBeforeSend })

// instrumentation.ts — the server. Next has no app.use: every uncaught
// server error reaches onRequestError with the request headers, and the
// visit is read off the baggage the browser sent.
import type { Instrumentation } from 'next'

export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  const Sentry = await import('@sentry/node')
  Sentry.init({ dsn: process.env.ARGOS_DSN })
}

export const onRequestError: Instrumentation.onRequestError = async (err, request) => {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  const Sentry = await import('@sentry/node')
  const { spineFrom } = await import('@argos/browser/server')
  const spine = spineFrom(request.headers)
  Sentry.withScope((scope) => {
    if (spine) {
      scope.setTags({ argos_session_id: spine.sessionId, argos_anon_id: spine.anonId })
    }
    Sentry.captureException(err)
  })
}
```

- A route handler that answers its own 500 never reaches Sentry: call
  `Sentry.captureException(error)` there.
- Upload [source maps](#source-maps) from `.next`.

### Recipe: node

Set `ARGOS_DSN`. `initServer` sends the startup heartbeat, so a server that has
not failed still shows as installed.

```bash
npm install @sentry/node@^11 https://github.com/dPeluChe/argos-sdk/releases/download/v<VERSION>/argos-browser-<VERSION>.tgz
```

```javascript
import * as Sentry from '@sentry/node'
import { initServer } from '@argos/browser/server'

Sentry.init({ dsn: process.env.ARGOS_DSN, tracesSampleRate: 0.1 })
const argos = initServer({ dsn: process.env.ARGOS_DSN })

// Per request, not at startup: the session belongs to the caller. The
// isolation scope is per request under Sentry 8+, so tags cannot leak
// between concurrent requests.
app.use((req, res, next) => {
  const visit = argos.visit(req.headers)
  if (visit) {
    const ids = {
      argos_session_id: visit.spine.sessionId,
      argos_anon_id: visit.spine.anonId,
    }
    // Tags reach the errors, attributes the requests that Sentry 11 streams.
    Sentry.getIsolationScope().setTags(ids).setAttributes(ids)
  }
  next()
})
```

- Scrub: leave `sendDefaultPii` off and attach no request bodies; they carry
  passwords and tokens.
- Requests: Argos stores the ones the server answered (`op` `http.server`) and
  drops the rest; sample low and keep health routes out. Sentry 11 streams them
  by default, which Argos reads from 0.20.1 on: an older one stores none unless
  `Sentry.init` has `traceLifecycle: 'static'`. A streamed request carries no
  tags and skips `beforeSendTransaction`: name the service of a project with
  several as an attribute, `Sentry.getGlobalScope().setAttributes({ service: 'api' })`.
- Fetch-style servers (Hono, Workers): `argos.visit(request.headers)`.
- Compiled from TypeScript or bundled: upload [source maps](#source-maps).

### Recipe: python

Set `ARGOS_DSN`. There is no Argos SDK for Python: errors go through
`sentry-sdk`, scrubbed, and `correlate(request)` runs in the framework's
per-request hook (Flask `before_request`, Django or FastAPI middleware).

```bash
pip install sentry-sdk
```

```python
import os
import re
import sentry_sdk

SECRET = re.compile(r"authorization|cookie|token|password|secret|key", re.I)

def scrub(event, hint):
    request = event.get("request") or {}
    request.pop("cookies", None)
    request.pop("data", None)
    headers = request.get("headers") or {}
    for name in list(headers):
        if SECRET.search(name):
            headers[name] = "[Filtered]"
    return event

sentry_sdk.init(
    dsn=os.environ["ARGOS_DSN"],
    traces_sample_rate=0.1,
    send_default_pii=False,
    # Bodies and frame locals hold passwords and tokens as plain values
    # that key-based scrubbing cannot see.
    max_request_body_size="never",
    include_local_variables=False,
    before_send=scrub,
)

from urllib.parse import unquote

# There is no Argos SDK for Python, so the spine is read off the W3C
# baggage the browser already sends, and set per request. Values are
# percent-encoded per the spec, so an account named "Acme Corp"
# arrives as Acme%20Corp and has to be decoded or it becomes a
# tenant that matches nothing.
def correlate(request):
    baggage = request.headers.get("baggage", "")
    pairs = dict(
        item.strip().split("=", 1)
        for item in baggage.split(",")
        if "=" in item
    )
    for key in ("session_id", "anon_id", "user_id", "account_id"):
        value = unquote(pairs.get(f"argos.{key}", "")).strip()
        if value:
            sentry_sdk.set_tag(f"argos_{key}", value)
```

```python
import json
import os
import threading
import urllib.request
from urllib.parse import urlsplit

import sentry_sdk

def argos_heartbeat(environment, release):
    dsn = urlsplit(os.environ["ARGOS_DSN"])
    prefix, _, project = dsn.path.rpartition("/")
    host = dsn.netloc.rpartition("@")[2]
    sdk = {"name": "sentry.python", "version": sentry_sdk.VERSION}
    body = {"environment": environment, "release": release,
            "runtime": "python", "sdk": sdk, "sentry": sdk}
    request = urllib.request.Request(
        f"{dsn.scheme}://{host}{prefix}/api/{project}/heartbeat/",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json",
                 "X-Argos-Key": dsn.username},
        method="POST",
    )
    try:
        urllib.request.urlopen(request, timeout=2).close()
    except Exception:
        pass  # A missed heartbeat only delays the Installed badge.

# Once per process start, off the startup path.
threading.Thread(
    target=argos_heartbeat, args=("production", "my-service@1.2.3"), daemon=True
).start()
```

- Requests: Argos stores a transaction whose `op` is `http.server` as a
  request and drops the others; sample low and keep health routes out.
- Scrub: keep `before_send=scrub`, `max_request_body_size="never"` and
  `include_local_variables=False`. Bodies and frame locals hold passwords as
  plain values that key-based scrubbing cannot see.
- Heartbeat: once per process start, off the startup path.

### Recipe: go

Set `ARGOS_DSN`. Errors go through `sentry-go`: scrubbed, one hub per request
tagged with the caller's visit, and `slog` error records forwarded at most once
a minute per message.

```bash
go get github.com/getsentry/sentry-go
```

```go
import (
	"context"
	"log"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/getsentry/sentry-go"
)

const release = "my-service@1.2.3"

var secretHeader = regexp.MustCompile(`(?i)authorization|cookie|token|password|secret|key`)

func main() {
	err := sentry.Init(sentry.ClientOptions{
		Dsn:              os.Getenv("ARGOS_DSN"),
		Environment:      "production",
		Release:          release,
		TracesSampleRate: 0.1,
		BeforeSend: func(event *sentry.Event, _ *sentry.EventHint) *sentry.Event {
			if req := event.Request; req != nil {
				req.Cookies, req.Data = "", ""
				for name := range req.Headers {
					if secretHeader.MatchString(name) {
						delete(req.Headers, name)
					}
				}
			}
			return event
		},
	})
	if err != nil {
		log.Fatal(err)
	}
	// Runs when main returns; log.Fatal and os.Exit skip it.
	defer sentry.Flush(2 * time.Second)

	slog.SetDefault(slog.New(&sentryHandler{
		Handler: slog.NewJSONHandler(os.Stdout, nil),
		seen:    &dedupe{last: map[string]time.Time{}},
	}))

	mux := http.NewServeMux()
	log.Println(http.ListenAndServe(":8080", argosMiddleware(mux)))
}

// One hub per request, tagged with the browser's visit, so tags never leak
// between concurrent requests. Panics are reported on it.
func argosMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hub := sentry.CurrentHub().Clone()
		hub.Scope().SetRequest(r)
		for tag, value := range argosBaggage(r.Header.Get("baggage")) {
			hub.Scope().SetTag(tag, value)
		}
		ctx := sentry.SetHubOnContext(r.Context(), hub)
		defer func() {
			if v := recover(); v != nil {
				if v == http.ErrAbortHandler {
					panic(v)
				}
				hub.RecoverWithContext(ctx, v)
				http.Error(w, "internal error", http.StatusInternalServerError)
			}
		}()
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// Values are percent-encoded per the W3C spec: "Acme Corp" arrives as
// Acme%20Corp and must be decoded or it tags a tenant that matches nothing.
func argosBaggage(header string) map[string]string {
	tags := map[string]string{}
	for _, member := range strings.Split(header, ",") {
		name, value, _ := strings.Cut(strings.SplitN(member, ";", 2)[0], "=")
		switch key := strings.TrimSpace(name); key {
		case "argos.session_id", "argos.anon_id", "argos.user_id", "argos.account_id":
			if decoded, err := url.PathUnescape(strings.TrimSpace(value)); err == nil && decoded != "" {
				tags["argos_"+strings.TrimPrefix(key, "argos.")] = decoded
			}
		}
	}
	return tags
}

// Error records are reported too, each message at most once a minute, so
// a failing loop does not turn into thousands of events.
type sentryHandler struct {
	slog.Handler
	seen *dedupe
}

func (h *sentryHandler) Handle(ctx context.Context, rec slog.Record) error {
	if rec.Level >= slog.LevelError && h.seen.first(rec.Message) {
		hub := sentry.GetHubFromContext(ctx)
		if hub == nil {
			hub = sentry.CurrentHub()
		}
		hub.CaptureMessage(rec.Message)
	}
	return h.Handler.Handle(ctx, rec)
}

func (h *sentryHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	return &sentryHandler{Handler: h.Handler.WithAttrs(attrs), seen: h.seen}
}

func (h *sentryHandler) WithGroup(name string) slog.Handler {
	return &sentryHandler{Handler: h.Handler.WithGroup(name), seen: h.seen}
}

type dedupe struct {
	mu   sync.Mutex
	last map[string]time.Time
}

func (d *dedupe) first(msg string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if at, ok := d.last[msg]; ok && time.Since(at) < time.Minute {
		return false
	}
	d.last[msg] = time.Now()
	return true
}
```

```go
// Imports: bytes, encoding/json, net/http, net/url, os, path, strings, time, sentry-go.
// Once per process start, after sentry.Init: go argosHeartbeat("production", release)
func argosHeartbeat(environment, release string) {
	dsn, err := url.Parse(os.Getenv("ARGOS_DSN"))
	if err != nil || dsn.User == nil {
		return
	}
	prefix, project := path.Split(dsn.Path)
	endpoint := dsn.Scheme + "://" + dsn.Host + strings.TrimSuffix(prefix, "/") + "/api/" + project + "/heartbeat/"
	sdk := map[string]string{"name": "sentry.go", "version": sentry.SDKVersion}
	body, _ := json.Marshal(map[string]any{
		"environment": environment, "release": release, "runtime": "go", "sdk": sdk, "sentry": sdk,
	})
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Argos-Key", dsn.User.Username())
	client := &http.Client{Timeout: 2 * time.Second}
	if resp, err := client.Do(req); err == nil {
		_ = resp.Body.Close()
	}
}
```

- Scrub: keep the `BeforeSend` that drops cookies, bodies and auth headers.
- `log.Fatal` and `os.Exit` skip the deferred `sentry.Flush`.
- Heartbeat: once per process start, after `sentry.Init`.
- Requests: wrap the router in the `sentryhttp` handler from
  `github.com/getsentry/sentry-go/http` so each request starts an `http.server`
  transaction.

### Recipe: rust

axum 0.7 on tokio. Set `ARGOS_DSN`. Errors go through the `sentry` crate:
scrubbed, one hub per request tagged with the caller's visit, panics reported,
`tracing` `error!` events sent as Sentry events and `info!` and above as logs,
and each request as an `http.server` transaction (sampled at 0.1, health
routes skipped, named by the matched route). Verified with `sentry` and
`sentry-tower` 0.49.5, `axum` 0.7.9 and `tokio` 1.54.

```bash
cargo add sentry@0.49 --no-default-features --features backtrace,contexts,panic,debug-images,reqwest,rustls,tracing,release-health
cargo add sentry-tower@0.49 --features http
cargo add percent-encoding tracing-subscriber
```

The `sentry` features use rustls. The defaults pull OpenSSL into Linux builds (a Docker image then needs `libssl`), which a rustls service does not want; use `native-tls` instead of `rustls` if that is yours. Checked with `cargo check` on both variants.

```rust
use axum::{
    Router,
    extract::{MatchedPath, Request},
    middleware::{self, Next},
    response::Response,
    routing::get,
};
use percent_encoding::percent_decode_str;
use sentry::integrations::tracing::{ErrorLayer, LogLayer};
use sentry_tower::{NewSentryLayer, SentryHttpLayer};
use tracing_subscriber::{filter::LevelFilter, prelude::*};

const RELEASE: &str = "my-service@1.2.3";
const SECRET_HEADERS: [&str; 6] = [
    "authorization",
    "cookie",
    "token",
    "password",
    "secret",
    "key",
];

// sentry::init must run in a plain fn main, before the tokio runtime is built
// (its worker thread is spawned there). Keep the guard alive until exit:
// dropping it flushes queued events.
fn main() {
    let mut options = sentry::ClientOptions::new()
        .environment("production")
        .release(RELEASE)
        // The start session is what shows a server that has not failed as installed.
        .auto_session_tracking(true)
        .send_default_pii(false)
        // Argos keeps only http.server transactions as requests; keep probes out.
        .traces_sampler(|ctx| {
            if ctx.name().contains("/health") || ctx.name().contains("/ready") {
                0.0
            } else {
                0.1
            }
        })
        .before_send(|mut event| {
            if let Some(req) = event.request.as_mut() {
                req.cookies = None;
                req.data = None;
                req.headers.retain(|name, _| {
                    let name = name.to_ascii_lowercase();
                    !SECRET_HEADERS.iter().any(|secret| name.contains(secret))
                });
            }
            Some(event)
        });
    options.dsn = std::env::var("ARGOS_DSN")
        .ok()
        .map(|dsn| dsn.parse().expect("ARGOS_DSN is not a valid DSN"));
    let _sentry = sentry::init(options);

    tracing_subscriber::registry()
        .with(tracing_subscriber::fmt::layer().with_filter(LevelFilter::INFO))
        .with(ErrorLayer::default().with_filter(LevelFilter::ERROR))
        .with(LogLayer::new().with_filter(LevelFilter::INFO))
        .init();

    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime")
        .block_on(serve());
}

async fn serve() {
    let app = Router::new()
        .route("/orders/:id", get(|| async { "ok" }))
        .route("/health", get(|| async { "ok" }))
        .layer(middleware::from_fn(tag_visit))
        .layer(SentryHttpLayer::new().enable_transaction())
        // Outermost: a fresh hub per request, so tags never leak between
        // concurrent requests. Panics are reported on it.
        .layer(NewSentryLayer::<Request>::new_from_top());

    let listener = tokio::net::TcpListener::bind("0.0.0.0:8080")
        .await
        .expect("bind");
    axum::serve(listener, app).await.expect("serve");
}

async fn tag_visit(request: Request, next: Next) -> Response {
    // sentry-tower names the transaction after the raw path (/orders/7); the
    // matched template keeps the route cardinality bounded in Argos.
    if let Some(path) = request.extensions().get::<MatchedPath>() {
        let name = format!("{} {}", request.method(), path.as_str());
        sentry::configure_scope(|scope| scope.set_transaction(Some(&name)));
    }
    let baggage = request
        .headers()
        .get("baggage")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    for member in baggage.split(',') {
        let pair = member.split(';').next().unwrap_or("");
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        let key = key.trim();
        if !["session_id", "anon_id", "user_id", "account_id"]
            .iter()
            .any(|known| key.strip_prefix("argos.") == Some(known))
        {
            continue;
        }
        // W3C values are percent-encoded: "Acme Corp" arrives as Acme%20Corp.
        if let Ok(decoded) = percent_decode_str(value.trim()).decode_utf8() {
            if !decoded.is_empty() {
                sentry::configure_scope(|scope| {
                    scope.set_tag(&key.replace("argos.", "argos_"), decoded.as_ref())
                });
            }
        }
    }
    next.run(request).await
}
```

Heartbeat, once per process start:

```bash
cargo add reqwest --features json && cargo add serde_json
```

```rust
// Once per process start, inside the runtime, after sentry::init:
// tokio::spawn(argos_heartbeat("production", RELEASE));
async fn argos_heartbeat(environment: &str, release: &str) {
    let Some(client) = sentry::Hub::current().client() else {
        return;
    };
    let Some(dsn) = client.dsn().cloned() else {
        return;
    };
    let url = dsn
        .envelope_api_url()
        .to_string()
        .replace("/envelope/", "/heartbeat/");
    // sentry exposes no SDK version constant; its user agent is "sentry.rust/<version>".
    let version = client
        .options()
        .user_agent
        .rsplit('/')
        .next()
        .unwrap_or("unknown")
        .to_string();
    let sdk = serde_json::json!({ "name": "sentry.rust", "version": version });
    let body = serde_json::json!({
        "environment": environment, "release": release,
        "runtime": "rust", "sdk": sdk, "sentry": sdk,
    });
    let Ok(http) = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(2))
        .build()
    else {
        return;
    };
    let _ = http
        .post(url)
        .header("X-Argos-Key", dsn.public_key())
        .json(&body)
        .send()
        .await;
}
```

- `sentry::init` goes in a plain `fn main`, before the tokio runtime is built;
  `#[tokio::main]` on that function breaks it. Keep the guard until exit.
- `std::process::exit` skips the guard drop: return from `main` instead.
- Scrub: keep the `before_send` that drops cookies, bodies and auth headers.
- `sentry-tower`'s `axum-matched-path` feature targets axum 0.8, so the recipe
  names the transaction from axum 0.7's `MatchedPath` itself.
- A handler that answers its own 500 never reaches Sentry: call
  `sentry::capture_error(&err)` there.
- Logs are kept 7 days by default and the project sets a minimum level.
- CORS: a front end on another origin sends `traceparent` and `baggage`; allow
  both, or the visit tag never arrives.

### Recipe: http

Any other language. Errors: if it has a Sentry SDK, point it at the DSN with
traces off and bodies, cookies and auth headers scrubbed, and tag each error
with `argos_session_id` and `argos_anon_id` read off the request's W3C
`baggage` (`argos.session_id`, `argos.anon_id`, percent-decoded). The ingest
URL and key below are the example DSN's
(`https://a1b2c3d4e5f6@ingest.argos.dev/42`): the key is the DSN's user part.

```shell
# Once per process start, in the background: it must never block or fail
# startup. sdk names what reports the errors; sentry is the Sentry SDK in
# use, or null when there is none.
curl -s -m 2 -X POST 'https://ingest.argos.dev/api/42/heartbeat/' \
  -H 'Content-Type: application/json' \
  -H 'X-Argos-Key: a1b2c3d4e5f6' \
  -d '{"environment":"production","release":"my-service@1.2.3","runtime":"ruby","sdk":{"name":"sentry.ruby","version":"5.22.0"},"sentry":{"name":"sentry.ruby","version":"5.22.0"}}' \
  >/dev/null 2>&1 &
```

```shell
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
# Fresh ids per run. event_id is the dedup key: reuse one and the second
# send answers accepted and stores nothing.
EVENT_ID=$(uuidgen | tr A-Z a-z)
SESSION_ID=$(uuidgen | tr A-Z a-z)
curl -X POST 'https://ingest.argos.dev/api/42/events/' \
  -H 'Content-Type: application/json' \
  -H 'X-Argos-Key: a1b2c3d4e5f6' \
  --data-binary @- <<JSON
{"sent_at": "$NOW", "events": [{
  "event_id": "$EVENT_ID",
  "event_time": "$NOW",
  "kind": "product", "name": "checkout_started",
  "session_id": "$SESSION_ID",
  "anon_id": "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
  "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736"
}]}
JSON
```

- Heartbeat: once per process start, in the background; it must never block
  startup.
- `event_id` is the dedup key: a fresh one per event.
<!-- prettier-ignore-end -->

## Source maps

A stack trace from minified code points at `main.a1b2.js:1:48213`. Upload the
build's source maps and Argos resolves those frames back to your files, lines
and function names.

**When it applies:** JavaScript or TypeScript that is bundled or minified
before it runs: React, Vite, Next.js, webpack builds in the browser, and Node
services compiled from TypeScript or bundled. It does not apply to Python, Go
or Rust: their stack traces already carry real file names and lines.

**1. Emit maps in the build.** Use _hidden_ maps: the `.map` files are written,
but the bundle carries no `sourceMappingURL` comment, so browsers never fetch
them and your original source is not advertised to visitors.

| Bundler | Setting                                                 |
| ------- | ------------------------------------------------------- |
| Vite    | `build: { sourcemap: 'hidden' }` in `vite.config.ts`    |
| Next.js | `productionBrowserSourceMaps: true` in `next.config.js` |
| webpack | `devtool: 'hidden-source-map'`                          |
| tsc     | `"sourceMap": true` in `tsconfig.json` (Node services)  |

The `.map` files still sit in the output directory. If you do not want them
public, upload them and then delete them before the deploy step copies the
directory to a CDN or static host (Next.js serves them when the flag is on).

**2. Get an upload token** from the application's page in Argos, and keep it
in CI as the secret `ARGOS_UPLOAD_TOKEN`.

**3. Upload in CI, after the build and before the deploy:**

```bash
ARGOS_API_URL=https://argos.example.com \
ARGOS_UPLOAD_TOKEN=${{ secrets.ARGOS_UPLOAD_TOKEN }} \
npx argos-sourcemaps upload --release "web@$GIT_SHA" --dsn "$ARGOS_DSN" --app web dist
```

```
argos-sourcemaps upload --release <release> [--api <url>] [--project <id> | --dsn <dsn>]
                        [--app <slug>] [--token <t>] [--include-sources]
                        [--dry-run] <dir> [<dir>...]
```

It ends with one line per place the files were stored, as the server answered:

```
126 source maps -> release web@b905f8e, app web
126 uploaded, 0 skipped, 0 failed (release web@b905f8e)
```

`project level (no app)` instead of `app web` means the maps serve every app
of the project that sends that release; it adds how to store them for one app.

- **`--release` must equal the `release` passed to `Sentry.init` / the Argos
  SDK init**, character for character. Maps are stored per release; a
  mismatch means frames stay minified. Build both from the same variable.
- `--api` (or `ARGOS_API_URL`) is required; there is no default host. Plain
  `http` is refused for a public host, since it would carry the token;
  `ARGOS_ALLOW_HTTP=1` lifts that.
- The project comes from `--project`, or from `--dsn` / `ARGOS_DSN`.
- `--app` (or `ARGOS_APP`) is the slug of the app the maps belong to;
  `--component` and `ARGOS_COMPONENT` are aliases, and two that name different
  apps are an error. With a project-wide token the maps are stored for that app instead of
  the whole project; with an app's own token it must name that app, or the
  server answers 403. Without it, the maps go to the token's app, or to the
  project level for a project-wide token. Needs an Argos server that knows the
  `component` upload parameter; an older one ignores it.
- Files are named by their path relative to each directory given, with
  forward slashes: `dist/assets/app.js.map` passed as `dist` becomes
  `assets/app.js.map`. `node_modules` is skipped. A map that a bundle links to
  under another name takes the bundle's name, because that is the one a stack
  frame carries: Next.js with Turbopack writes `31dje-j4ldh2i.js` next to
  `3j40hlnxz2j7q.js.map`. So run it before anything strips the
  `sourceMappingURL` comments.
- `--include-sources` also uploads the `.js`/`.mjs`/`.cjs` file next to each
  map, for maps built without `sourcesContent`.
- `--dry-run` lists what would be sent and needs no token.
- Uploads run four at a time, with one retry on a network error or 5xx.
  A 401 (bad or revoked token), 403 (token of another app than `--app`)
  or 404 (wrong project or unknown app) stops the run; files
  over 20 MiB are skipped with a warning. The exit code is non-zero when any
  upload failed, so the CI step fails. The token is never printed.
- Needs Node 20 or newer, and has no dependencies. It ships in this package
  but is a separate build: it adds nothing to the browser bundle.

## Behaviour worth knowing

- **`anon_id`** — UUIDv4 in `localStorage`, stable across visits.
- **`visitor_id`** — random UUIDv4 in `localStorage` (`argos.visitor_id`), on
  browser pageviews only; see _Returning visitors_.
- **`session_id`** — UUIDv7 in `localStorage`, so every tab of the app shares
  the visit, renewed after 30 minutes of inactivity or 24 hours of life. Tracked
  events and engaged reading count as activity; correlation headers and
  `correlation()` do not.
- **`argos.entry_sent`** — internal `localStorage` key holding the session id
  whose first pageview has been sent, so screen, viewport, language and time zone ride on
  one pageview per session only. Not an API; do not read or write it.
- **Storage blocked** (private mode, blocked cookies): `localStorage` falls back
  to `sessionStorage`, so ids survive navigation inside the tab (a new tab is a
  new visitor and visit), and to memory when that is blocked too, where ids last
  as long as the page. Neither fallback sends `visitor_id`.
- **Flush triggers** — the timer, a full batch, `visibilitychange → hidden`,
  and `pagehide`. The unload path uses `navigator.sendBeacon`.
- **`identify` is idempotent** — calling it again with the id already set
  sends nothing, so it is safe to call on every page load.
- **Retries** — network errors and 5xx back off exponentially; 429 and 503 honour
  `Retry-After`, up to 15 minutes. Every other 4xx is a permanent client bug and is never
  retried.

## Development

```bash
make install
make check    # lint, typecheck, test, build, size budget
```

`make help` lists every target. Details in
[`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md).

## Conventions

Code, comments, file and variable names are in English. Comments explain
**why**, never what; anything longer belongs in `docs/`.
