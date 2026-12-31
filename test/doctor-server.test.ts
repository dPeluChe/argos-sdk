// @vitest-environment node
import { expect, it } from 'vitest';
import { serverChecks } from '../src/cli/doctor/checks/server.js';
import type { App } from '../src/cli/doctor/repo.js';
import { importsOf, sourceOf } from '../src/cli/doctor/source.js';

const VERSIONS: Record<string, string> = { next: '^16.0.0', '@sentry/node': '^11.29.0' };

function check(deps: string[], code: string, build: Record<string, string> = {}): string[] {
  const sources = [sourceOf('src/a.ts', code)];
  const app: App = {
    dir: '/x',
    label: '.',
    home: '.',
    deps: Object.fromEntries(deps.map((name) => [name, VERSIONS[name] ?? '1'])),
    sources,
    imports: sources.flatMap(importsOf),
    build: Object.entries(build).map(([path, text]) => sourceOf(path, text)),
    installed: undefined,
    manager: 'npm',
    sdkIn: '.',
    parts: [],
    unread: 0,
  };
  return serverChecks({ app, newest: undefined }).map((f) => `${f.level} ${f.id}`);
}

const NODE = `import * as Sentry from '@sentry/node';
import { initServer } from '@argos/browser/server';
const argos = initServer({ dsn });
Sentry.init({ dsn, tracesSampleRate: 0.1, enableLogs: true });
const visit = argos.visit(req.headers);`;

it('is satisfied with a wired server, and wants no flush where nothing is sent', () => {
  expect(check(['express'], NODE)).toEqual(['ok server-errors', 'ok server-visit', 'ok requests']);
});

it('says when Sentry 11 skips the hook that marks the healthchecks', () => {
  const init = (options: string, deps = ['@sentry/node'], build = {}) => {
    const code = `import * as Sentry from '${deps[0]}';\nSentry.init({ ${options} });`;
    return check(deps, code, build).filter((f) => f.endsWith('requests-hook'));
  };
  const hook = 'dsn, tracesSampleRate: 1, beforeSendTransaction: argos.markProbe';
  expect(init(hook)).toEqual(['todo requests-hook']);
  expect(init(`${hook}, traceLifecycle: 'stream'`)).toEqual(['todo requests-hook']);
  expect(init(`${hook}, ...rest`)).toEqual(['check requests-hook']);
  expect(init(`${hook}, traceLifecycle: mode`)).toEqual(['check requests-hook']);
  expect(init(`${hook}, traceLifecycle: 'static'`)).toEqual([]);
  expect(init('dsn, tracesSampleRate: 1')).toEqual([]);
  expect(init('dsn, beforeSendTransaction: undefined')).toEqual([]);
  // The version is of the package that starts, not of another one of Sentry.
  expect(init(hook, ['@sentry/bun', '@sentry/node'])).toEqual([]);
  const image = 'FROM node:24\nENV SENTRY_TRACE_LIFECYCLE=static\n';
  expect(init(hook, undefined, { Dockerfile: image })).toEqual([]);
});

it('asks to flush what a request sends', () => {
  const sends = `${NODE}\nvisit.track('paid');`;
  expect(check(['express'], sends)).toContain('check server-flush');
  expect(check(['next'], sends)).toContain('todo server-flush');
  expect(check(['express'], `${sends}\nawait argos.flush();`)).not.toContain('check server-flush');
});

it('names what a bare server lacks, and demands only the errors', () => {
  expect(check(['express'], '')).toEqual(['todo server-errors']);
  const bare = "import * as Sentry from '@sentry/node';\nSentry.init({ dsn });";
  expect(check(['express'], bare)).toEqual([
    'ok server-errors',
    'optional server-visit',
    'optional requests',
    'optional server-logs',
  ]);
});

it('wants onRequestError in Next.js, unless it is exported as static files', () => {
  expect(check(['next'], '')).toEqual(['todo server-errors']);
  expect(check(['next'], 'export const onRequestError = report;')).toEqual(['ok server-errors']);
  expect(
    check(['next'], '', { 'next.config.mjs': "export default { output: 'export' };" }),
  ).toEqual([]);
});

it('suggests agent runs to an app that calls a model, and says nothing if it speaks OTLP', () => {
  expect(check(['@anthropic-ai/sdk'], '')).toEqual(['optional agent-runs']);
  expect(check(['openai'], "post(host + '/v1/traces')")).toEqual([]);
});

it('checks that a reported run can be delivered and priced', () => {
  const start =
    "import { initAgents } from '@argos/browser/agents';\nconst a = initAgents({ dsn });";
  expect(check([], start)).toEqual(['ok agent-runs', 'todo agent-flush', 'todo agent-tokens']);
  expect(check([], `${start}\ncall.end({ inputTokens }); await a.flush();`)).toEqual([
    'ok agent-runs',
  ]);
});

it('says where a token is, and never what it is', () => {
  const token = `argos_up_${'0123456789abcdef'.repeat(3)}`;
  const app = sourceOf('scripts/up.sh', `echo\nexport T=${token}`);
  const [found] = serverChecks({
    app: {
      dir: '/x',
      label: '.',
      home: '.',
      deps: {},
      sources: [],
      imports: [],
      build: [app],
      installed: undefined,
      manager: 'npm',
      sdkIn: '.',
      parts: [],
      unread: 0,
    },
    newest: undefined,
  });
  expect(found).toMatchObject({ id: 'token-in-code', level: 'todo', where: ['scripts/up.sh:2'] });
  expect(JSON.stringify(found)).not.toContain(token);
});

it('takes the same words from another library for nothing of ours', () => {
  const inertia =
    "import * as Sentry from '@sentry/node';\nSentry.init({ dsn });\nrouter.visit('/x');";
  expect(check(['express'], inertia)).toContain('optional server-visit');
  const logger = `${NODE}\nvisit.track('paid');\nlogger.flush();\nawait Sentry.flush();`;
  expect(check(['express'], logger)).toContain('check server-flush');
});

it('only asks about tokens that a spread can carry', () => {
  const run =
    "import { initAgents } from '@argos/browser/agents';\nconst a = initAgents({ dsn });\nawait a.flush();";
  expect(check([], `${run}\ncall.end({ ...r.usage });`)).toContain('check agent-tokens');
});

it('takes a placeholder for no token', () => {
  expect(check([], `const t = 'argos_pat_${'x'.repeat(43)}';`)).toEqual([]);
});
