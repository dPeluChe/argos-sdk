// @vitest-environment node
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { readRepo } from '../src/cli/doctor/repo.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'argos-repo-'));
  await mkdir(join(root, '.git'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

const APP = JSON.stringify({ dependencies: { '@argos/browser': '1' } });

it('reads the code of an app and leaves out what is not', async () => {
  await put({
    'package.json': APP,
    'src/a.ts': '',
    'src/a.test.ts': '',
    'src/huge.ts': 'x'.repeat(3 * 1024 * 1024),
    'dist/a.js': '',
    'node_modules/x/a.js': '',
    '.claude/worktrees/x/package.json': APP,
  });
  await symlink(root, join(root, 'src/loop'));
  const { apps } = await readRepo(root);
  expect(apps).toHaveLength(1);
  expect(apps[0].sources.map((s) => s.path)).toEqual(['src/a.ts']);
  expect(apps[0].unread).toBe(1);
});

const pkg = (name: string, ...deps: string[]): string =>
  JSON.stringify({ name, dependencies: Object.fromEntries(deps.map((d) => [d, '1'])) });

it('reads an app together with the shared package that wraps the SDK', async () => {
  await put({
    'packages/analytics/package.json': pkg('@acme/analytics', '@argos/browser'),
    'packages/analytics/a.ts': "import { init } from '@argos/browser';",
    'apps/web/package.json': pkg('web', 'next', '@acme/analytics'),
    'apps/web/b.ts': '',
  });
  const { apps, others } = await readRepo(root);
  expect(apps.map((a) => [a.label, a.sdkIn, a.imports.length])).toEqual([
    ['apps/web', 'packages/analytics', 1],
  ]);
  expect(others).toEqual([]);
});

it('gives the SDK of the root to the apps that use it, and names the one that does not', async () => {
  await put({
    'package.json': pkg('root', '@argos/browser'),
    'apps/web/package.json': pkg('web', 'vite'),
    'apps/web/a.ts': "import { init } from '@argos/browser';",
    'apps/admin/package.json': pkg('admin', 'vite'),
    'apps/admin/b.ts': '',
  });
  const { apps, others } = await readRepo(root);
  expect(apps.map((a) => [a.label, a.sdkIn])).toEqual([['apps/web', '.']]);
  expect(others).toEqual(['apps/admin']);
});

it('takes no app from a tool of Sentry that only works at build time', async () => {
  await put({ 'package.json': pkg('root', '@sentry/cli', '@sentry/vite-plugin') });
  expect((await readRepo(root)).apps).toEqual([]);
});

it('follows no link out of the repo', async () => {
  const outside = await mkdtemp(join(tmpdir(), 'argos-outside-'));
  await writeFile(join(outside, 'x.sh'), 'secret');
  await put({ 'package.json': APP });
  await symlink(outside, join(root, 'scripts'));
  await symlink(join(outside, 'x.sh'), join(root, 'run.sh'));
  const [app] = (await readRepo(root)).apps;
  await rm(outside, { recursive: true });
  expect(app.build.map((file) => file.path)).toEqual(['package.json']);
});

it('gives each app its own code, and a shared package to the app above it', async () => {
  await put({
    'package.json': APP,
    'src/root.ts': '',
    'packages/ui/package.json': '{}',
    'packages/ui/b.ts': '',
    'apps/web/package.json': APP,
    'apps/web/c.ts': '',
  });
  const { apps } = await readRepo(root);
  expect(apps.map((a) => [a.label, a.sources.map((s) => s.path)])).toEqual([
    ['.', ['packages/ui/b.ts', 'src/root.ts']],
    ['apps/web', ['apps/web/c.ts']],
  ]);
});

it('finds the build of an app, of its repo, and never a .env', async () => {
  await put({
    'apps/web/package.json': APP,
    'apps/web/vite.config.ts': '',
    'apps/web/.env': 'ARGOS_DSN=x',
    'apps/web/.env.production': 'ARGOS_DSN=x',
    'apps/web/.env.sh': 'SENTRY_RELEASE=x',
    'scripts/prod.env.sh': 'SENTRY_RELEASE=x',
    '.github/workflows/ci.yml': '',
    Dockerfile: '',
    'scripts/deploy.sh': '',
  });
  const [app] = (await readRepo(root)).apps;
  expect(app.build.map((file) => file.path).sort()).toEqual([
    '.github/workflows/ci.yml',
    'Dockerfile',
    'apps/web/package.json',
    'apps/web/vite.config.ts',
    'scripts/deploy.sh',
  ]);
});

it('keeps apps that depend on each other, and one that another app depends on', async () => {
  await put({
    'apps/web/package.json': JSON.stringify({
      ...(JSON.parse(pkg('web', 'vite', '@argos/browser', '@acme/testkit')) as object),
      scripts: { dev: 'vite' },
    }),
    'packages/testkit/package.json': pkg('@acme/testkit', 'web'),
    'apps/docs/package.json': pkg('docs', 'vite', 'web'),
    'apps/docs/a.ts': '',
  });
  const { apps, others } = await readRepo(root);
  expect(apps.map((a) => a.label)).toEqual(['apps/web']);
  // It depends on an app that reports, and its own code does not.
  expect(others).toEqual(['apps/docs']);
});

it('never loses a cycle where nothing looks like an app', async () => {
  await put({
    'a/package.json': pkg('a', '@argos/browser', 'b'),
    'b/package.json': pkg('b', 'a'),
  });
  expect((await readRepo(root)).apps).toHaveLength(1);
});

it('prefers the package that reports when a template repeats its name', async () => {
  await put({
    'packages/analytics/package.json': pkg('@acme/analytics', '@argos/browser'),
    'templates/analytics/package.json': pkg('@acme/analytics'),
    'apps/web/package.json': pkg('web', 'vite', '@acme/analytics'),
  });
  const [app] = (await readRepo(root)).apps;
  expect([app.label, app.sdkIn]).toEqual(['apps/web', 'packages/analytics']);
});

it('takes no framework from a shared package', async () => {
  await put({
    'packages/shared/package.json': pkg('shared', '@sentry/node', 'next'),
    'apps/api/package.json': pkg('api', 'express', 'shared'),
  });
  const [app] = (await readRepo(root)).apps;
  expect(Object.keys(app.deps).sort()).toEqual(['@sentry/node', 'express', 'shared']);
});

it('reports a server that a page depends on for its types, apart from the page', async () => {
  const api = JSON.parse(pkg('@acme/api', 'express', '@sentry/node')) as object;
  await put({
    'apps/api/package.json': JSON.stringify({
      ...api,
      main: 'src/index.ts',
      scripts: { dev: 'ts-node-dev src/index.ts' },
    }),
    'apps/api/src/index.ts': "import * as Sentry from '@sentry/node';",
    'apps/web/package.json': pkg('web', 'vite', '@argos/browser', '@acme/api'),
    'apps/web/a.ts': "import { init } from '@argos/browser';",
  });
  const { apps } = await readRepo(root);
  expect(apps.map((a) => [a.label, a.home, a.imports.length])).toEqual([
    ['apps/api', 'apps/api', 1],
    ['apps/web', 'apps/web', 1],
  ]);
  expect('@sentry/node' in apps[1].deps).toBe(false);
});

it('names once what the root holds and a shared package starts', async () => {
  await put({
    'package.json': pkg('root', '@argos/browser'),
    'packages/obs/package.json': JSON.stringify({ name: 'obs', devDependencies: { next: '16' } }),
    'packages/obs/a.ts': "import { init } from '@argos/browser';",
    'apps/web/package.json': pkg('web', 'next', 'obs'),
    'apps/web/b.ts': '',
  });
  const { apps, others } = await readRepo(root);
  expect(apps.map((a) => a.label)).toEqual(['apps/web']);
  expect(others).toEqual([]);
});

it.each([
  ['a middleware for express', ['@argos/browser', '@sentry/node', 'express'], 'tsup', 'express'],
  ['a library that vite builds', ['@argos/browser'], 'vite build', 'next'],
])('takes %s for a part of the app that uses it', async (_, deps, build, framework) => {
  const obs = JSON.parse(pkg('obs', ...deps)) as object;
  await put({
    'packages/obs/package.json': JSON.stringify({
      ...obs,
      main: 'a.js',
      scripts: { build, start: 'tsc --watch' },
    }),
    'packages/obs/a.ts': "import { init } from '@argos/browser';",
    'apps/one/package.json': pkg('one', framework, 'obs'),
    'apps/one/b.ts': '',
  });
  const { apps, others } = await readRepo(root);
  expect(apps.map((a) => [a.label, a.sdkIn, a.imports.length])).toEqual([
    ['apps/one', 'packages/obs', 1],
  ]);
  expect(others).toEqual([]);
});

it('does the same when the root holds the SDK', async () => {
  await put({
    'package.json': pkg('root', '@argos/browser'),
    'packages/obs/package.json': JSON.stringify({
      name: 'obs',
      main: 'a.js',
      scripts: { build: 'vite build' },
    }),
    'packages/obs/a.ts': "import { init } from '@argos/browser';",
    'apps/one/package.json': pkg('one', 'next', 'obs'),
  });
  const { apps, others } = await readRepo(root);
  expect([apps.map((a) => a.label), others]).toEqual([['apps/one'], []]);
});
