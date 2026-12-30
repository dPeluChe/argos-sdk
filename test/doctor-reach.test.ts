// @vitest-environment node
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WIRED, ids, put, report, root, useRepo, web } from './doctor-fixture.js';

useRepo();

describe('what argos doctor takes for code that runs', () => {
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

  it.each([
    [
      'TanStack Start',
      { '@tanstack/react-start': '1' },
      'src/router.tsx',
      'export function getRouter() {',
    ],
    ['Nuxt', { nuxt: '3' }, 'composables/useArgos.ts', 'export const useArgos = () => {'],
    ['Expo on the web', {}, 'src/lib/argos.web.ts', 'export default () => {'],
    ['webpack', {}, 'src/tracking.ts', 'export default () => {'],
  ] as [string, Record<string, string>, string, string][])(
    'knows how %s loads it',
    async (_, deps, path, open) => {
      await put({
        'package.json': web(deps),
        'src/main.ts': "import './lib/argos';",
        'config/webpack.config.js': "module.exports = { entry: './src/tracking' };",
        'app.vue': '<script setup>\nuseArgos();\n</script>',
        [path]: `import { init } from '@argos/browser';\n${open}\n  init({});\n}`,
      });
      expect(await ids('ok')).toContain('browser-init');
    },
  );

  it('does not take a variable of the same name for a call', async () => {
    const files = (main: string): Record<string, string> => ({
      'package.json': web(),
      'src/argos.ts':
        "import { init } from '@argos/browser';\nexport function start() {\n  init({});\n}",
      'src/telemetry.ts':
        "export function startTelemetry() {\n  void import('./argos').then((module) => module.start());\n}",
      'src/card.ts':
        'const start = 1;\nexport const label = `${start}`;\nprint(start, range.start);',
      'src/main.ts': `import './card';\n${main}`,
    });
    await put(files("import { startTelemetry } from './telemetry';"));
    expect(await ids('check')).toContain('browser-init');
    await put(files("import { startTelemetry } from './telemetry';\nstartTelemetry();"));
    expect(await ids('ok')).toContain('browser-init');
  });

  it.each([
    "import { start } from './argos';\naddEventListener('load', start);",
    "import { start as boot } from './argos';\nboot();",
    "import * as argos from './argos';\nargos.start();",
    "const { start } = await import('./argos');\nstart();",
    "const { start } = require('./argos');\nstart();",
    "import('./argos').then(({ start }) => start());",
    "import start from './argos';\nstart();",
    "const Lazy = lazy(() => import('./argos').then((m) => ({ default: m.start })));\nrender(Lazy);",
    "import * as argos from './argos';\naddEventListener('load', argos.start);",
    "const [{ start }] = await Promise.all([import('./argos')]);\nstart();",
    "import('./argos').then(({ start }: typeof import('./argos')) => start());",
    "import('./argos').then(function ({ start }) {\n  start();\n});",
  ])('finds the call of a function in %s', async (main) => {
    await put({
      'package.json': web(),
      'src/argos.ts':
        "import { init } from '@argos/browser';\nexport function start() {\n  init({});\n}",
      'src/main.ts': main,
    });
    expect(await ids('ok')).toContain('browser-init');
  });

  it('follows a function that a module passes on under another name', async () => {
    await put({
      'package.json': web(),
      'src/argos.ts':
        "import { init } from '@argos/browser';\nexport function start() {\n  init({});\n}",
      'src/lib.ts': "export { start as startArgos } from './argos';",
      'src/main.ts': "import { startArgos } from './lib';\nstartArgos();",
    });
    expect(await ids('ok')).toContain('browser-init');
  });

  it.each([
    "import * as Lib from './lib';\nrender(<Lib.Start />);",
    "const Lazy = lazy(() => import('./lib').then((m) => ({ default: m.Start })));\nrender(Lazy);",
    "const Lazy = dynamic(() => import('@acme/ui').then((mod) => mod.Start), { ssr: false });",
    "const lib = await import('./lib');\naddEventListener('load', lib.Start);",
  ])('takes a member of a whole module for a use: %s', async (main) => {
    await put({
      'package.json': web(),
      'src/argos.ts':
        "import { init } from '@argos/browser';\nexport function Start() {\n  init({});\n}",
      'src/lib.ts': "export * from './argos';",
      'src/main.ts': main,
    });
    expect(await ids('ok')).toContain('browser-init');
  });

  it('reads long blanks and long braces in time', async () => {
    const init =
      "import { init } from '@argos/browser';\nfunction start() {\n  init({ autoClicks: true });\n}\n";
    await put({
      'package.json': web(),
      'src/argos.ts': init + '\n'.repeat(80_000),
      'src/names.ts': `const x = { ${'start, '.repeat(8000)} };\n${'import(a); start;\n'.repeat(800)}`,
    });
    const begun = performance.now();
    expect(await ids('check')).toContain('browser-init');
    expect(performance.now() - begun).toBeLessThan(5000);
  });

  it('finds a file through baseUrl, and one of a package kept inside the app', async () => {
    const text = "import { init } from '@argos/browser';\ninit({});";
    await put({
      'package.json': web({ config: '4', '@acme/telemetry': '*' }),
      'src/main.ts': "import 'config/argos';",
      'src/config/argos.ts': text,
    });
    expect(await ids('ok')).toContain('browser-init');
    await rm(join(root, 'src/config'), { recursive: true });
    await put({
      'src/main.ts': "import '@acme/telemetry';",
      'packages/telemetry/package.json':
        '{ "name": "@acme/telemetry", "main": "src/telemetry.ts" }',
      'packages/telemetry/src/telemetry.ts': text,
    });
    expect(await ids('ok')).toContain('browser-init');
  });

  it('does not lose an export after a type without a semicolon', async () => {
    await put({
      'package.json': web(),
      'src/main.ts': "import './lib';",
      'src/lib/index.ts': "export type Props = { a: number }\nexport * from './argos'\n",
      'src/lib/argos.ts': "import { init } from '@argos/browser';\ninit({});",
    });
    expect(await ids('ok')).toContain('browser-init');
  });

  it('is not fooled by the folder app/ of Next.js, nor by the name of a package', async () => {
    const provider =
      "import { init } from '@argos/browser';\nexport function ArgosProvider() {\n  init({});\n}";
    await put({ 'package.json': web({ next: '16' }), 'src/app/argos-provider.tsx': provider });
    expect(await ids('check')).toContain('browser-init');
    await put({
      'src/app/layout.tsx':
        "import { ArgosProvider } from './argos-provider';\nexport default () => <ArgosProvider />;",
    });
    expect(await ids('ok')).toContain('browser-init');
    await rm(join(root, 'src/app'), { recursive: true });
    await put({
      'package.json': web(),
      'src/browser.ts': "import { init } from '@argos/browser';\ninit({});",
    });
    expect(await ids('check')).toContain('browser-init');
  });

  it('walks a crowd of functions that call each other, and nobody calls, in time', async () => {
    const layer = (n: number): string =>
      Array.from({ length: 24 }, (_, i) => {
        const calls = Array.from({ length: 24 }, (__, j) => `  f${String(n - 1)}x${String(j)}();`);
        return `function f${String(n)}x${String(i)}() {\n${n === 0 ? '  start();' : calls.join('\n')}\n}`;
      }).join('\n');
    const text = `import { init } from '@argos/browser';\nfunction start() {\n  init({});\n}\n`;
    await put({
      'package.json': web(),
      'src/argos.ts': text + [0, 1, 2, 3].map(layer).join('\n'),
    });
    const start = performance.now();
    expect(await ids('check')).toContain('browser-init');
    expect(performance.now() - start).toBeLessThan(5000);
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
});
