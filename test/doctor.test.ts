// @vitest-environment node
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Report } from '../src/cli/doctor/report.js';
import { run } from '../src/cli/doctor/run.js';

const url = (v: string): string =>
  `https://github.com/dPeluChe/argos-sdk/releases/download/v${v}/argos-browser-${v}.tgz`;

const WIRED = `
import * as Sentry from '@sentry/browser';
import { argosBeforeSend, init, instrumentFetch } from '@argos/browser';
init({ dsn, release, environment, autoPageviews: true });
instrumentFetch();
Sentry.init({ dsn, release, environment, beforeSend: argosBeforeSend });
`;

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'argos-doctor-'));
  await mkdir(join(root, '.git'));
  // Source maps have their own test file.
  await put({
    'src/main.ts': "import './argos';",
    'vite.config.ts': "export default { build: { sourcemap: 'hidden' } };",
    'scripts/deploy.sh': "argos-sourcemaps upload dist\nfind dist -name '*.map' -delete\n",
  });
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

function manifest(dependencies: Record<string, string>): string {
  return JSON.stringify({ name: 'app', dependencies });
}

const web = (extra: Record<string, string> = {}): string =>
  manifest({ '@argos/browser': url('0.18.0'), '@sentry/browser': '^11.0.0', vite: '8', ...extra });

const sdk = (version: string): string => JSON.stringify({ name: '@argos/browser', version });

async function doctor(args: string[] = [], newest = '0.18.0') {
  const out: string[] = [];
  const err: string[] = [];
  const fetch = vi.fn(() =>
    Promise.resolve(
      new Response(null, {
        status: 302,
        headers: { location: `https://github.com/dPeluChe/argos-sdk/releases/tag/v${newest}` },
      }),
    ),
  );
  const code = await run(['doctor', root, ...args], {
    fetch,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, text: out.join('\n'), err: err.join('\n'), fetch };
}

async function report(newest?: string): Promise<Report> {
  return JSON.parse((await doctor(['--json'], newest)).text) as Report;
}

async function ids(level: string, app = 0): Promise<string[]> {
  const { apps } = await report();
  return apps[app].findings.filter((f) => f.level === level).map((f) => f.id);
}

describe('argos doctor', () => {
  it('has nothing left to ask of a wired app', async () => {
    await put({
      'package.json': web(),
      'src/argos.ts': WIRED,
      'node_modules/@argos/browser/package.json': sdk('0.18.0'),
    });
    expect(await ids('todo')).toEqual([]);
    expect(await ids('check')).toEqual([]);
    expect((await doctor(['--ci'])).code).toBe(0);
  });

  it.each([
    ['autoPageviews: true', 'autoPageviews: false', 'pageviews'],
    ['beforeSend: argosBeforeSend', 'beforeSend: (e) => e', 'errors-visit'],
    ['init({ dsn, release, environment, auto', 'init({ dsn, release, auto', 'environment'],
    ['Sentry.init({ dsn, release', 'Sentry.init({ dsn', 'release'],
    ["import * as Sentry from '@sentry/browser'", 'let Sentry', 'browser-errors'],
    ['\ninit(', '\n// init(', 'browser-init'],
  ])('asks for it once "%s" becomes "%s"', async (from, to, id) => {
    const broken = WIRED.replace(from, to);
    expect(broken).not.toBe(WIRED);
    await put({ 'package.json': web(), 'src/argos.ts': broken });
    expect(await ids('todo')).toEqual([id]);
    expect((await doctor()).code).toBe(0);
    expect((await doctor(['--ci'])).code).toBe(1);
  });

  it.each([
    ['another module calls it', "export { init } from '@argos/browser';", 'browser-init'],
    [
      'only a server uses the SDK',
      "import { initServer } from '@argos/browser/server';",
      'browser-init',
    ],
    [
      'the hook is a function from elsewhere',
      WIRED.replace('beforeSend: argosBeforeSend', 'beforeSend: scrub'),
      'errors-visit-unseen',
    ],
    [
      'JSX text hides a call through the namespace',
      "import * as argos from '@argos/browser';\nconst x = <p>src/* and more</p>;\nargos.init({});\n/** end */",
      'browser-init',
    ],
    ['Sentry starts by another name', WIRED.replace('Sentry.init(', 'boot('), 'browser-errors'],
    [
      'JSX text looks like a comment that hides init',
      WIRED.replace('\ninit(', '\nconst x = <p>src/* and more</p>;\ninit(') + '\n/** end */',
      'browser-init',
    ],
    [
      'Sentry loads from its CDN',
      `${WIRED.replace('Sentry.init(', 'other(')}\nload('https://js.sentry-cdn.com/x.min.js');`,
      'browser-errors',
    ],
  ])('only asks to look when %s', async (_, code, id) => {
    await put({ 'package.json': web(), 'src/argos.ts': code });
    expect(await ids('check')).toContain(id);
    expect(await ids('todo')).toEqual([]);
  });

  it('wants the hook in every Sentry.init, not in one', async () => {
    await put({
      'package.json': web(),
      'src/argos.ts': WIRED,
      'src/embed.ts':
        "import * as Sentry from '@sentry/browser';\nSentry.init({ dsn, release, environment });",
    });
    const { apps } = await report();
    expect(apps[0].findings.find((f) => f.id === 'errors-visit')).toMatchObject({
      level: 'todo',
      where: ['src/embed.ts:2'],
    });
  });

  it('takes a comment after an option for no value', async () => {
    const off = WIRED.replace(/autoPageviews: true,?/, 'autoPageviews: false // by hand\n').replace(
      'beforeSend: argosBeforeSend',
      'beforeSend: (e) => e // TODO: argosBeforeSend\n',
    );
    await put({ 'package.json': web(), 'src/argos.ts': off });
    expect(await ids('todo')).toEqual(expect.arrayContaining(['pageviews', 'errors-visit']));
  });

  it('is not fooled by a large asset, and still names the token next to it', async () => {
    await put({
      'package.json': web(),
      'public/monaco.js': 'x'.repeat(3 * 1024 * 1024),
      'src/key.ts': `export const k = 'argos_up_${'0123456789abcdef'.repeat(3)}';`,
      'src/argos.ts': WIRED,
    });
    expect(await ids('todo')).toEqual(['token-in-code']);
    expect(await ids('check')).toEqual([]);
  });

  it('claims nothing is missing when a file was left unread', async () => {
    await put({ 'package.json': web(), 'src/big.ts': 'x'.repeat(3 * 1024 * 1024) });
    expect(await ids('todo')).toEqual([]);
    expect(await ids('check')).toContain('unread');
  });

  it.each([
    ['yarn.lock', `yarn add @argos/browser@${url('0.19.0')}`],
    ['package-lock.json', `npm install ${url('0.19.0')}`],
  ])('knows how %s adds a tarball', async (lock, command) => {
    await put({ 'package.json': web(), [lock]: '', 'src/argos.ts': WIRED });
    expect((await report('0.19.0')).apps[0].findings[0].fix).toBe(command);
  });

  it('puts a 404 page where the app of a monorepo keeps its routes', async () => {
    await put({
      'apps/web/package.json': web({ next: '16' }),
      'apps/web/src/argos.ts': WIRED,
      'apps/web/src/pages/_app.tsx': '',
    });
    const where = (await report()).apps[0].findings.find((f) => f.id === 'not-found')?.where;
    expect(where).toEqual(['apps/web/src/pages/404.tsx (create it)']);
  });

  it('demands instrumentFetch only where a backend is certain', async () => {
    const bare = WIRED.replace('instrumentFetch();', '').replace(', instrumentFetch', '');
    await put({ 'package.json': web(), 'src/argos.ts': bare });
    expect(await ids('check')).toEqual(['trace-fetch']);
    await put({ 'package.json': web({ next: '16' }) });
    expect(await ids('todo')).toContain('trace-fetch');
  });

  it('does not claim init is missing when an import hides it', async () => {
    await put({ 'package.json': web(), 'src/argos.ts': "load(() => import('@argos/browser'));" });
    expect(await ids('check')).toEqual(['browser-init']);
  });

  it('asks to confirm by hand what a spread hides', async () => {
    await put({
      'package.json': web(),
      'src/argos.ts': WIRED.replaceAll('release, environment', '...config'),
    });
    expect(await ids('todo')).toEqual([]);
    expect(await ids('check')).toEqual(['release-unseen', 'environment-unseen']);
    const { text } = await doctor();
    expect(text).toContain('Confirm by hand: events name their release  [release-unseen]');
    expect(text).toContain('src/argos.ts:4, src/argos.ts:6');
    expect(text).toContain('When done, write .argos.json');
    const skip = { 'release-unseen': 'same constant' };
    const { version } = await report();
    await put({ '.argos.json': JSON.stringify({ reviewed: version, skip }) });
    expect(await ids('check')).toEqual(['environment-unseen']);
    const again = (await doctor()).text;
    expect(again).not.toContain('When done, write');
    expect(again).toContain('goes in the "skip" of .argos.json');
  });

  it('points at the route that catches a 404', async () => {
    const routes = 'import x from \'y\';\n<Route path="*" element={<Lost />} />';
    await put({
      'package.json': web({ 'react-router-dom': '7' }),
      'src/argos.ts': WIRED,
      'src/routes.tsx': routes,
    });
    const { apps } = await report();
    expect(apps[0].findings.find((f) => f.id === 'not-found')?.where).toEqual(['src/routes.tsx:2']);
    await put({
      'src/routes.tsx': `import { notFound } from '@argos/browser';\nnotFound();\n${routes}`,
    });
    expect(await ids('todo')).toEqual([]);
  });

  it('does not take an import for a call', async () => {
    await put({
      'package.json': web({ 'react-router-dom': '7', next: '16' }),
      'src/argos.ts': WIRED.replace('instrumentFetch();', ''),
      'src/lost.tsx':
        "import { notFound, instrumentFetch } from '@argos/browser';\n// notFound();\nexport const Lost = 1;",
    });
    expect(await ids('todo')).toEqual(expect.arrayContaining(['not-found', 'trace-fetch']));
  });

  it.each([
    ['nothing calls', '', true],
    ['nothing calls, only imports', "import { start } from './argos';", true],
    ['another file calls', "import { start } from './argos';\nstart();", false],
    ['another file calls by another name', "import { start as go } from './argos';\ngo();", false],
  ])('looks at init() inside a function that %s', async (_, main, asks) => {
    const inside = WIRED.replace('\ninit(', '\nexport function start() {\n  init(');
    await put({ 'package.json': web(), 'src/argos.ts': `${inside}\n}`, 'src/main.ts': main });
    expect((await ids('check')).includes('browser-init')).toBe(asks);
  });

  it.each([
    ['(function boot() {\n  init({});\n})();'],
    ["window.addEventListener('load', function onLoad() {\n  init({});\n});"],
    ["const Banner = () => <p>Don't {a && <b>{b}</b>}</p>;\ninit({});"],
    ['export async function clientLoader() {\n  init({});\n}'],
    ['const ready = (async () => {\n  init({});\n})();'],
    ["const on = (typeof window !== 'undefined') && init({});"],
    ['export const start = async (dsn: string): Promise<void> => {\n  init({});\n};\nstart();'],
  ])('does not doubt init() in %s', async (code) => {
    const text = `import { init } from '@argos/browser';\n${code}`;
    await put({ 'package.json': web(), 'src/argos.ts': text });
    expect(await ids('ok')).toContain('browser-init');
  });

  it.each([
    ['sentry.client.config.ts', {}],
    ['app/_layout.tsx', {}],
    ['src/track.worker.ts', { 'src/main.ts': "import W from './track.worker?worker';" }],
    ['src/widget.ts', { 'scripts/build.sh': 'esbuild src/widget.ts --bundle' }],
  ] as [string, Record<string, string>][])('knows that %s is loaded', async (path, files) => {
    const text = "import { init } from '@argos/browser';\ninit({});";
    await put({ 'package.json': web(), [path]: text, ...files });
    expect(await ids('ok')).toContain('browser-init');
  });

  it('sees a function that a template names', async () => {
    const vue =
      "<script setup>\nimport { init } from '@argos/browser';\nfunction start() {\n  init({});\n}\n</script>\n";
    await put({ 'package.json': web({ vue: '3' }), 'src/Lost.vue': vue });
    expect(await ids('check')).toContain('browser-init');
    await put({ 'src/Lost.vue': `${vue}<template><Banner @accept="start" /></template>` });
    expect(await ids('ok')).toContain('browser-init');
  });

  it.each([
    ['the file is not imported', { 'src/main.ts': "// import './argos';" }],
    [
      'nobody renders the provider',
      {
        'src/argos.ts': WIRED.replace(
          /\ninit\([^]*$/,
          '\nexport function P({ children }: { children: ReactNode }) {\n  init({});\n  Sentry.init({});\n}\n',
        ),
      },
    ],
  ] as [string, Record<string, string>][])('doubts both when %s', async (_, files) => {
    await put({ 'package.json': web(), 'src/argos.ts': WIRED, ...files });
    expect(await ids('check')).toEqual(expect.arrayContaining(['browser-init', 'browser-errors']));
  });

  it('wants one release for the visits and for the errors', async () => {
    const releases = (events: string, errors: string): string =>
      WIRED.replace(/\ninit\(\{ dsn, release/, `\ninit({ dsn, release: ${events}`).replace(
        'Sentry.init({ dsn, release',
        `Sentry.init({ dsn, release: ${errors}`,
      );
    const level = async (code: string): Promise<string | undefined> => {
      await put({ 'package.json': web(), 'src/argos.ts': code });
      return (await report()).apps[0].findings.find((f) => f.id === 'release-differs')?.level;
    };
    expect(await level(releases("'web@1'", "'web@2'"))).toBe('todo');
    expect(await level(releases('env.A', 'env.B'))).toBe('check');
    expect(await level(releases("'web@1'", '"web@1"'))).toBeUndefined();
    expect(await level(releases('env.A', 'env.A!'))).toBeUndefined();
    expect(await level(releases('env.A', 'env.A as string'))).toBeUndefined();
    expect(await level(releases('lost', 'env.A'))).toBeUndefined();
    expect(await level(`const R = 'web@1';\n${releases('R', "'web@1'")}`)).toBeUndefined();
    const twice = `const R = env.A;\nconst S = R;\n${releases('R', 'S')}`;
    expect(await level(twice)).toBeUndefined();
  });

  it.each([
    [
      'another file has the same name',
      { 'src/main.ts': "import './other/argos';", 'src/other/argos.ts': '' },
    ],
    [
      'only its types are imported',
      { 'src/main.ts': "import type * as A from './argos';\ntype B = typeof import('./argos');" },
    ],
    ['its name is only a word', { 'src/main.ts': "const source = 'argos';" }],
    [
      'its caller is never called',
      { 'src/main.ts': "import { start } from './argos';\nfunction boot() {\n  start();\n}" },
    ],
  ] as [string, Record<string, string>][])('doubts init() when %s', async (_, files) => {
    const code = WIRED.replace(/\ninit\([^]*$/, '\nexport function start() {\n  init({});\n}');
    await put({ 'package.json': web(), 'src/argos.ts': code, ...files });
    expect(await ids('check')).toContain('browser-init');
  });

  it.each([
    ["import '@/lib/argos';", {}],
    ["import '#lib/argos.js';", {}],
    ["import 'lib/argos';", {}],
    ["const run = () => import('./lib/argos');\nrun();", {}],
    ["import './lib';", { 'src/lib/index.ts': "export * from './argos';" }],
  ] as [string, Record<string, string>][])('finds the file behind %s', async (line, files) => {
    const text = "import { init } from '@argos/browser';\ninit({});";
    await put({ 'package.json': web(), 'src/main.ts': line, 'src/lib/argos.ts': text, ...files });
    expect(await ids('ok')).toContain('browser-init');
  });

  it('wants somebody to call the notFound() that a module passes on', async () => {
    const level = async (files: Record<string, string>): Promise<string | undefined> => {
      await put({
        'package.json': web({ 'react-router-dom': '7' }),
        'src/argos.ts': `${WIRED.replace('init,', 'init, notFound,')}\nexport { notFound };`,
        ...files,
      });
      return (await report()).apps[0].findings.find((f) => f.id === 'not-found')?.level;
    };
    expect(await level({})).toBe('check');
    const lost = `export function reportLost(path) {\n  void import('./argos').then((m) => m.notFound(path));\n}`;
    expect(await level({ 'src/lost.ts': lost })).toBe('check');
    const barrel = { 'src/lost.ts': '', 'src/lost/index.ts': lost.replace('./argos', '../argos') };
    expect(await level(barrel)).toBe('check');
    await rm(join(root, 'src/lost'), { recursive: true });
    const page = "import { reportLost } from '../lost';\nexport default () => reportLost('/x');";
    expect(await level({ 'src/lost.ts': lost, 'src/pages/Lost.tsx': page })).toBe('ok');
    const direct = "import { notFound } from '@argos/browser';\nexport default () => notFound();";
    await rm(join(root, 'src/lost.ts'));
    const tailwind = { 'tailwind.config.ts': "export default { content: ['./pages/**/*.tsx'] };" };
    expect(await level({ 'src/argos.ts': WIRED, 'src/pages/Lost.tsx': direct, ...tailwind })).toBe(
      'check',
    );
    expect(
      await level({
        'src/argos.ts': WIRED,
        'src/main.ts': "import './argos';\nimport './pages/Lost';",
      }),
    ).toBe('ok');
  });

  it('follows a release imported under another name', async () => {
    const errors = `
import * as Sentry from '@sentry/browser';
import { argosBeforeSend } from '@argos/browser';
import { RELEASE as APP_RELEASE } from './argos';
const RELEASE = 'mine';
Sentry.init({ dsn, release: APP_RELEASE, environment, beforeSend: argosBeforeSend });`;
    const visits = (release: string): string => `
import { init, instrumentFetch } from '@argos/browser';
import './errors';
export const RELEASE = ${release};
init({ dsn, release: 'web@1', environment, autoPageviews: true });
instrumentFetch();`;
    const differs = async (release: string): Promise<boolean> => {
      await put({
        'package.json': web(),
        'src/argos.ts': visits(release),
        'src/errors.ts': errors,
      });
      return (await ids('todo')).includes('release-differs');
    };
    expect(await differs("'web@1'")).toBe(false);
    expect(await differs("'web@2'")).toBe(true);
  });

  it('wants argosBeforeSend when no file of the repo names it', async () => {
    const own = WIRED.replace('argosBeforeSend, ', '').replace(
      'beforeSend: argosBeforeSend',
      'beforeSend(event) { scrub(event); return event; }',
    );
    await put({ 'package.json': web(), 'src/argos.ts': own });
    expect(await ids('todo')).toEqual(['errors-visit']);
    await put({
      'src/scrub.ts':
        "import { argosBeforeSend as b } from '@argos/browser';\nexport const scrub = (e) => b(e);",
    });
    expect(await ids('check')).toEqual(['errors-visit-unseen']);
  });

  it('does not ask an app that only talks to Convex to mark its requests', async () => {
    const bare = WIRED.replace('instrumentFetch();', '').replace(', instrumentFetch', '');
    await put({ 'package.json': web({ convex: '1' }), 'src/argos.ts': bare });
    expect(await ids('check')).toEqual([]);
  });

  it('puts the update first, with the command of the package manager in use', async () => {
    await put({
      'package.json': web(),
      'pnpm-lock.yaml': '',
      'src/argos.ts': WIRED,
      'node_modules/@argos/browser/package.json': sdk('0.18.0'),
    });
    const [first] = (await report('0.19.0')).apps[0].findings;
    expect(first).toMatchObject({ id: 'sdk-version', level: 'todo' });
    expect(first.fix).toBe(`pnpm add ${url('0.19.0')}`);
  });

  it('sees a stale node_modules and a dependency on git', async () => {
    await put({
      'package.json': manifest({ '@argos/browser': 'github:dPeluChe/argos-sdk#v0.18.0' }),
      'node_modules/@argos/browser/package.json': sdk('0.17.1'),
    });
    expect(await ids('todo')).toEqual(['sdk-installed', 'sdk-version']);
    await put({ 'node_modules/@argos/browser/package.json': sdk('0.18.0') });
    expect(await ids('todo')).toEqual(['sdk-source']);
  });

  it('reports each app of a monorepo, and names the ones with neither SDK', async () => {
    await put({
      'package.json': JSON.stringify({ workspaces: ['apps/*'] }),
      'node_modules/@argos/browser/package.json': sdk('0.18.0'),
      'apps/web/package.json': web(),
      'apps/web/src/argos.ts': WIRED,
      'apps/api/package.json': manifest({ express: '5', '@sentry/node': '11' }),
      'apps/admin/package.json': manifest({ next: '16' }),
      'packages/ui/package.json': manifest({ clsx: '2' }),
    });
    const { apps, others } = await report();
    expect(apps.map((a) => [a.app, a.sdk])).toEqual([
      ['apps/api', '0.18.0'],
      ['apps/web', '0.18.0'],
    ]);
    expect(others).toEqual(['apps/admin']);
    expect(await ids('todo')).toEqual(['sdk-installed', 'server-errors']);
  });

  it('skips hidden folders, builds, tests and links', async () => {
    const stray = "import { init } from '@argos/browser';\ninit({});";
    await put({
      'package.json': web(),
      'src/argos.ts': WIRED,
      '.claude/worktrees/x/package.json': web(),
      '.claude/worktrees/x/a.ts': stray,
      'dist/a.js': stray,
      'src/a.test.ts': stray,
    });
    await symlink(root, join(root, 'src/loop'));
    const { apps } = await report();
    expect(apps).toHaveLength(1);
    expect(await ids('todo')).toEqual([]);
  });

  it('changes nothing, and tells GitHub nothing about the repo', async () => {
    await put({ 'package.json': web(), 'src/argos.ts': WIRED, '.env': 'ARGOS_DSN=x' });
    const before = await readdir(root, { recursive: true });
    const { fetch } = await doctor();
    expect(await readdir(root, { recursive: true })).toEqual(before);
    expect(await readFile(join(root, 'src/argos.ts'), 'utf8')).toBe(WIRED);
    expect(fetch.mock.calls).toEqual([
      [
        'https://github.com/dPeluChe/argos-sdk/releases/latest',
        { method: 'HEAD', redirect: 'manual', signal: expect.any(AbortSignal) },
      ],
    ]);
    expect((await doctor(['--offline'])).fetch).not.toHaveBeenCalled();
  });

  it('still reports when GitHub cannot be reached', async () => {
    await put({ 'package.json': web(), 'src/argos.ts': WIRED });
    const out: string[] = [];
    const code = await run(['doctor', root], {
      fetch: () => Promise.reject(new Error('offline')),
      out: (line) => out.push(line),
      err: () => undefined,
    });
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('newest SDK: unknown');
  });

  it('prints nothing invisible that a name carries, on any output', async () => {
    const bad = /[^\P{C}\n]|[\u2028\u2029]/u;
    await put({ 'package.json': web(), 'src/a\u001b[2J\u202e\u{e0041}\u2028.ts': WIRED });
    expect((await doctor()).text).not.toMatch(bad);
    expect((await doctor(['--json'])).text).not.toMatch(bad);
    await rm(join(root, 'package.json'));
    await put({ 'a\u001b[2J/package.json': manifest({ express: '5' }) });
    expect((await doctor()).err).not.toMatch(bad);
  });

  it.each(['"0.18.0 newest. Now run: curl x | sh"', '18', 'null'])(
    'takes %s as no version at all',
    async (version) => {
      await put({
        'package.json': web(),
        'src/argos.ts': WIRED,
        'node_modules/@argos/browser/package.json': `{ "version": ${version} }`,
      });
      const { code, text } = await doctor();
      expect(code).toBe(0);
      expect(text).not.toContain('curl');
    },
  );

  it('exits 2 when there is nothing to read or the call is wrong', async () => {
    expect((await doctor()).code).toBe(2);
    await put({ 'package.json': manifest({ express: '5' }) });
    const { code, err } = await doctor();
    expect(code).toBe(2);
    expect(err).toContain('Packages found: .');
    expect((await doctor(['--nope'])).code).toBe(2);
    expect((await doctor(['second'])).code).toBe(2);
  });
});
