import {
  calls,
  configured,
  factsOf,
  importsFrom,
  nextFolders,
  stateOf,
  uses,
  type Facts,
} from '../facts.js';
import { at, ok, type Context, type Finding } from '../finding.js';
import { SDK, type App } from '../repo.js';
import { lineOf } from '../source.js';

const SERVER = `${SDK}/server`;
const AGENTS = `${SDK}/agents`;

const MODELS =
  /^(?:openai|ai|langchain|ollama|groq-sdk|cohere-ai|@anthropic-ai\/.+|@openai\/agents|@ai-sdk\/.+|@langchain\/.+|@google\/(?:genai|generative-ai)|@mistralai\/.+|@openrouter\/.+|@convex-dev\/agent)$/;

/** First place a pattern appears in code, comments and strings aside. */
function seen(app: App, pattern: RegExp): string | undefined {
  for (const source of app.sources) {
    // The text first: masking every file of a repo is what costs.
    const at = pattern.test(source.text) ? source.masked.search(pattern) : -1;
    if (at !== -1) return `${source.path}:${String(lineOf(source, at))}`;
  }
  return undefined;
}

/** The files that import that half of the SDK: elsewhere the same words mean something else. */
function within(app: App, module: string): App {
  const files = new Set(importsFrom(app, module).map((entry) => entry.source));
  return { ...app, sources: [...files] };
}

/** A flush of ours, and not the one of a logger, a stream or Sentry. */
const FLUSH =
  /(?<!\b(?:logger|log|pino|stdout|stderr|stream|res|cache|redis|Sentry)\s*\??)\.\s*flush\s*\(|(?<![\w$.])flush\s*\(/;

function readsVisit(app: App): boolean {
  if (importsFrom(app, SERVER).length === 0) return false;
  return (
    seen(within(app, SERVER), /\.visit\s*\(/) !== undefined ||
    seen(app, /\.visit\s*\([^)\n]*(?:headers|req)/i) !== undefined
  );
}

function nextServer(app: App): Finding[] {
  const handled = seen(app, /\bonRequestError\b/);
  if (handled !== undefined)
    return [ok('server-errors', `server errors are captured (${handled})`)];
  const old = Number(/\d+/.exec(app.deps.next)?.[0] ?? 15) < 15;
  return [
    {
      id: 'server-errors',
      level: old ? 'check' : 'todo',
      title: old
        ? 'Report the errors of the server'
        : 'Report the errors of the server from onRequestError',
      why: old
        ? 'onRequestError, which sees every one of them, needs Next.js 15.'
        : 'Next.js has no other hook that sees every one of them.',
      ...(old
        ? { fix: 'Sentry.captureException in the catch of each route, or update Next.js' }
        : { where: [`${nextFolders(app).home}instrumentation.ts`] }),
      readme: 'recipe-nextjs',
    },
  ];
}

/** Sentry 11 streams each request as it ends, and then skips the hook where markProbe runs. */
function ignoredHook(app: App, started: Facts['sentryServer']): Finding[] {
  const major = (module: string): number =>
    Number(/\d+/.exec(app.deps[module.split('/', 2).join('/')] ?? '')?.[0]);
  const skipped = started.filter(
    (call) =>
      major(call.from.module) >= 11 &&
      call.keys.has('beforeSendTransaction') &&
      stateOf([call], 'beforeSendTransaction') === 'on' &&
      !/\bstatic\b/.test(call.keys.get('traceLifecycle') ?? ''),
  );
  if (skipped.length === 0) return [];
  if (configured(app.build, /SENTRY_TRACE_LIFECYCLE\W+static\b/g).length > 0) return [];
  const sure = skipped.some(({ open, keys }) => {
    const mode = keys.get('traceLifecycle');
    return mode === undefined ? !open : /^['"`]stream['"`]$/.test(mode.trim());
  });
  return [
    {
      id: 'requests-hook',
      level: sure ? 'todo' : 'check',
      title: "Set traceLifecycle: 'static' in the Sentry.init of the server",
      why: 'Without it Sentry 11 never calls beforeSendTransaction, where markProbe goes. SENTRY_TRACE_LIFECYCLE=static also works.',
      where: skipped.map(at),
      readme: 'healthchecks',
    },
  ];
}

function server(app: App, facts: Facts): Finding[] {
  const started = facts.sentryServer;
  const findings: Finding[] = facts.next ? nextServer(app) : [];
  if (started.length === 0) {
    if (facts.next || facts.web) return findings;
    return [
      {
        id: 'server-errors',
        level: facts.sentryHidden ? 'check' : 'todo',
        title: 'Start Sentry on the server with the Argos DSN',
        why: 'No Sentry.init was found, so its errors reach nobody.',
        readme: 'recipe-node',
      },
    ];
  }
  const where = started.map(at);
  if (!facts.next) findings.push(ok('server-errors', `server errors are captured (${where[0]})`));
  const linked = uses(app, SERVER, 'spineFrom');
  if (linked === 'on' || readsVisit(app)) {
    findings.push(ok('server-visit', 'server errors carry the visit'));
  } else if (linked === 'off') {
    findings.push({
      id: 'server-visit',
      level: facts.next ? 'todo' : 'optional',
      title: 'Tie each server error to the visit that caused it',
      why: 'It works when a page with this SDK calls the server and instrumentFetch() is on.',
      where,
      fix: 'visit(req.headers) of initServer(), or spineFrom(headers), and its ids as Sentry tags',
      readme: facts.next ? 'recipe-nextjs' : 'recipe-node',
    });
  }
  const traced = [stateOf(started, 'tracesSampleRate'), stateOf(started, 'tracesSampler')];
  if (traced.includes('on')) findings.push(ok('requests', 'requests are reported'));
  else if (!traced.includes('unknown')) {
    findings.push({
      id: 'requests',
      level: 'optional',
      title: 'tracesSampleRate reports the requests of the server',
      why: 'Routes, response times, 404s and visits of AI agents all come from them.',
      where,
      readme: 'recipe-node',
    });
  }
  findings.push(...ignoredHook(app, started));
  if (stateOf(started, 'enableLogs') === 'off') {
    findings.push({
      id: 'server-logs',
      level: 'optional',
      title: 'enableLogs: true sends the logs written with Sentry.logger',
      why: 'Argos shows them next to the error and the request they belong to.',
      where,
    });
  }
  return findings;
}

/** visit() that only reads the ids sends nothing, so it needs no flush. */
function flushed(app: App, facts: Facts): Finding[] {
  const sends = seen(within(app, SERVER), /\.(?:track|aiVisit)\s*\(/);
  if (sends === undefined || seen(app, FLUSH) !== undefined) return [];
  return [
    {
      id: 'server-flush',
      level: facts.next ? 'todo' : 'check',
      title: 'Await flush() after the events of a request',
      why: 'A server has no page to close: what is not flushed is never sent.',
      where: [sends],
      readme: 'server-half-argosbrowserserver',
    },
  ];
}

function agents(app: App): Finding[] {
  const started = calls(app, AGENTS, 'initAgents');
  const model = Object.keys(app.deps).find((name) => MODELS.test(name));
  if (started.length === 0) {
    if (model === undefined || app.sources.some((s) => s.text.includes('/v1/traces'))) return [];
    return [
      {
        id: 'agent-runs',
        level: 'optional',
        title: 'Report the runs of the AI model this app calls',
        why: `It uses ${model}. Argos would show each run with its model, tokens, cost, tools and failures.`,
        fix: `initAgents() from ${AGENTS}, with captureContent: false to leave the text out`,
        readme: 'agents-half-argosbrowseragents',
      },
    ];
  }
  const where = started.map(at);
  const findings = [ok('agent-runs', `agent runs are reported (${where.join(', ')})`)];
  if (seen(app, FLUSH) === undefined) {
    findings.push({
      id: 'agent-flush',
      level: 'todo',
      title: 'Await agents.flush() before the process ends or answers',
      why: 'The last runs of a script or a serverless function are lost without it.',
      where,
      readme: 'agents-half-argosbrowseragents',
    });
  }
  if (seen(app, /\binputTokens\b/) === undefined) {
    findings.push({
      id: 'agent-tokens',
      // A spread can carry them without naming them.
      level: seen(app, /\.\.\.[^,)}\n]*usage/i) === undefined ? 'todo' : 'check',
      title: 'Pass inputTokens and outputTokens when a model call ends',
      why: 'Argos prices a run from them: without tokens there is no cost.',
      where,
      readme: 'agents-half-argosbrowseragents',
    });
  }
  return findings;
}

/** The place, and never the value: this report ends up in a chat or a CI log. */
function tokens(app: App): Finding[] {
  const files = new Map([...app.sources, ...app.build].map((file) => [file.path, file]));
  const where = [...files.values()].flatMap((source) =>
    [...source.text.matchAll(/argos_(?:pat|up)_(?!(.)\1{7})[\w-]{32,}/g)].map(
      (match) => `${source.path}:${String(lineOf(source, match.index))}`,
    ),
  );
  if (where.length === 0) return [];
  return [
    {
      id: 'token-in-code',
      level: 'todo',
      title: 'Take the Argos token out of the code, and revoke it in Argos',
      why: 'Whoever reads this repo can use it. The DSN is public by design; a token is not.',
      where,
      fix: 'Read it from a secret of the CI or the server, under a new value',
    },
  ];
}

export function serverChecks({ app }: Context): Finding[] {
  const facts = factsOf(app);
  const exported = configured(app.build, /\boutput\s*:\s*['"]export['"]/g).length > 0;
  return [
    ...tokens(app),
    ...(facts.server && !exported ? server(app, facts) : []),
    ...flushed(app, facts),
    ...agents(app),
  ];
}
