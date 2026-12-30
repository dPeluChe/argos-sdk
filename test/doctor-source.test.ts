// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { callsOf, importsOf, mask, mentions, sourceOf } from '../src/cli/doctor/source.js';

const source = (text: string) => sourceOf('a.ts', text);

function init(text: string) {
  const file = source(`import { init } from '@argos/browser';\n${text}`);
  return importsOf(file).flatMap((entry) => callsOf(entry, 'init'));
}

describe('mask', () => {
  it.each([
    ['a comment', 'a // init({\nb', 'a          \nb'],
    ['a block comment', 'a /* } */ b', 'a         b'],
    ['a string', "f('a}b', 1)", "f('   ', 1)"],
    ['an escaped quote', "'a\\'}' + b", "'    ' + b"],
    ['a template and its hole', '`a}${ {x: 1}.x }b}` + c', '`  ${ {x: 1}.x }  ` + c'],
    ['a regex', 'x = /[/}"]/ + b', 'x = /     / + b'],
    ['a division', 'a / b / c', 'a / b / c'],
  ])('blanks %s and keeps every offset', (_, text, expected) => {
    expect(mask(text)).toBe(expected);
  });

  it('recovers on the next line from an apostrophe in JSX text', () => {
    expect(mask("<p>Don't</p>\ninit({ a })")).toContain('\ninit({ a })');
  });

  it.each(['<p>src/* and more</p>', '<p>a ` b</p>'])(
    'takes an opener without its end as text: %s',
    (jsx) => {
      expect(mask(`${jsx}\ninit({ a })`)).toContain('\ninit({ a })');
    },
  );

  it('blanks an HTML comment', () => {
    expect(mask('<!-- init() --><b>')).toBe('               <b>');
  });

  it.each([
    ['numbers', `export default [${'[12.3,-99.1],'.repeat(20_000)}] // @argos/`],
    ['exports', `${'export const A = 1\n'.repeat(8000)}// @argos/`],
    ['imports', `${'import a\n'.repeat(15_000)}// @argos/`],
    ['open regexes', `${'=/[ '.repeat(32_000)}// @argos/`],
    ['open comments', `${'/* '.repeat(50_000)}// @argos/`],
    ['escaped backticks', '`' + '\\`'.repeat(75_000) + '// @argos/'],
    ['namespaces', "import * as Sentry from '@sentry/browser'\n".repeat(3500)],
    ['blank lines', `import { init } from '@argos/browser'${'\n'.repeat(100_000)}`],
    ['spaces', `import ${' '.repeat(100_000)}// @argos/`],
    ['promises', `${'[a] = await Promise.all(['.repeat(3000)}// @argos/`],
  ])('reads a hostile file of %s in time', (_, text) => {
    const start = performance.now();
    for (const entry of importsOf(source(text)).slice(0, 1)) mentions(entry, 'init');
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it('ends on text that never closes', () => {
    for (const text of ['`a${', '/* a', "'a", '`', 'x = /a']) {
      expect(mask(text)).toHaveLength(text.length);
    }
  });
});

describe('importsOf', () => {
  it.each([
    ["import { init as start } from '@argos/browser'", 'start'],
    ["const { init: start } = await import('@argos/browser')", 'start'],
    ["const { init } = require('@argos/browser')", 'init'],
    ["import('@argos/browser').then(({ init: start }) => start())", 'start'],
  ])('reads %s', (text, local) => {
    expect(importsOf(source(text))[0]?.names.get('init')).toBe(local);
  });

  it('pairs each name with its import inside Promise.all', () => {
    const text = `const [Sentry, { argosBeforeSend, init: start }] = await Promise.all([
      import('@sentry/browser'), import('@argos/browser')]);\nstart({});`;
    const [sentry, argos] = importsOf(source(text));
    expect(sentry).toMatchObject({ module: '@sentry/browser', namespace: 'Sentry' });
    expect(argos.names.get('init')).toBe('start');
    expect(callsOf(argos, 'init')).toHaveLength(1);
  });

  it.each([
    [
      'after a comment that says import',
      '// before any other import\nimport { init } from "@argos/browser"',
    ],
    ['with a comment inside', "import { a,\n // don't drop\n init } from '@argos/browser'"],
    [
      'after an export with no semicolon',
      "export default { a: false }\nimport { init } from '@argos/browser'",
    ],
    ['minified', 'import{init}from"@argos/browser"'],
  ])('reads an import %s', (_, text) => {
    const found = importsOf(source(text));
    expect(found.map((entry) => entry.names.get('init'))).toEqual(['init']);
  });

  it.each([
    "export { init } from '@argos/browser'",
    "export * from '@argos/browser'",
    "import * as argos from '@argos/browser'\nexport { argos }",
    "let argos; argos = await import('@argos/browser'); start(argos)",
    "load(() => import('@argos/browser'))",
  ])('knows it cannot follow: %s', (text) => {
    expect(importsOf(source(text))[0]?.opaque).toBe(true);
  });

  it('finds the SDK after hundreds of other imports', () => {
    const others = "import a from 'a'\n".repeat(500);
    const [found] = importsOf(source(`${others}import { init } from '@argos/browser'`));
    expect(found.names.get('init')).toBe('init');
  });

  it('skips types and commented code', () => {
    expect(
      importsOf(
        source(
          "import type { A } from '@argos/browser'\nexport const a = 1\n// import { b } from '@argos/browser'",
        ),
      ),
    ).toEqual([]);
  });
});

describe('callsOf', () => {
  it('reads the options, their values and the line', () => {
    const [call] = init("init({ dsn, autoPageviews: { hashMode: true }, 'debug': false, });");
    expect([...call.keys]).toEqual([
      ['dsn', 'dsn'],
      ['autoPageviews', '{ hashMode: true }'],
      ['debug', 'false'],
    ]);
    expect(call).toMatchObject({ open: false, line: 2 });
  });

  it('is not fooled by a comment or a string that looks like an option', () => {
    const [call] = init("init({ dsn: 'a, release: b', // environment: 'x',\n debug: true })");
    expect([...call.keys.keys()]).toEqual(['dsn', 'debug']);
  });

  it.each(['init({ ...config, dsn })', 'init(config)', 'init({ [key]: 1 })'])(
    'says the options are not all here: %s',
    (text) => {
      expect(init(text)[0]?.open).toBe(true);
    },
  );

  it('finds a call through an optional chain', () => {
    const file = source(
      "const argos = await import('@argos/browser').catch(() => null);\nargos?.init({ dsn });",
    );
    expect(importsOf(file).flatMap((entry) => callsOf(entry, 'init'))).toHaveLength(1);
  });

  it('finds a call through a namespace, and not the init of something else', () => {
    const file = source(
      "import * as Sentry from '@sentry/browser';\nother.init({});\ninit({});\nSentry.init({ release });",
    );
    const calls = importsOf(file).flatMap((entry) => callsOf(entry, 'init'));
    expect(calls.map((c) => c.line)).toEqual([4]);
  });
});
