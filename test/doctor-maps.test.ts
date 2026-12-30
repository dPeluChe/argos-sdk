// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { mapChecks } from '../src/cli/doctor/checks/maps.js';
import type { App } from '../src/cli/doctor/repo.js';
import { importsOf, sourceOf } from '../src/cli/doctor/source.js';

const file = sourceOf;

function check(
  deps: string[],
  build: Record<string, string>,
  sentry = '@sentry/browser',
  { label = '.', home = '.', script = 'vite build', release = 'r' } = {},
) {
  const sources = [
    file('src/a.ts', `import * as S from '${sentry}';\nS.init({ dsn, release: ${release} });`),
  ];
  const app: App = {
    dir: '/x',
    label,
    home,
    deps: Object.fromEntries(deps.map((name) => [name, '1'])),
    sources,
    imports: sources.flatMap(importsOf),
    build: Object.entries({
      [label === '.' ? 'package.json' : `${label}/package.json`]: `{ "build": "${script}" }`,
      ...build,
    }).map(([path, text]) => file(path, text)),
    installed: undefined,
    manager: 'npm',
    sdkIn: '.',
    parts: [],
    unread: 0,
  };
  return mapChecks({ app, newest: undefined }).map((f) => `${f.level} ${f.id}`);
}

const VITE = "export default { build: { sourcemap: 'hidden' } };";
const UPLOAD = 'npx argos-sourcemaps upload --release "$R" dist\n';
const DELETE = "find dist -name '*.map' -delete\n";

describe('source maps', () => {
  it.each([
    ['an assignment', { 'next.config.js': "config.devtool = 'hidden-source-map';" }, ['next']],
    ['the wrapper of Sentry', { 'next.config.js': 'withSentryConfig({}, { org })' }, ['next']],
    ['Create React App', {}, ['react-scripts']],
  ] as [string, Record<string, string>, string[]][])(
    'knows that %s writes them',
    (_, build, deps) => {
      const found = check(deps, { ...build, 'deploy.sh': UPLOAD });
      expect(found).toContain('ok maps-upload');
      expect(found.join()).not.toContain('maps-build');
    },
  );

  it.each([
    [
      'a shorthand',
      'vite.config.ts',
      'const sourcemap = false;\nexport default { build: { sourcemap } };',
    ],
    [
      'a wrapper that disables them',
      'next.config.js',
      'withSentryConfig({}, { sourcemaps: { disable: true } })',
    ],
  ])('does not vouch for %s', (_, path, config) => {
    const found = check(['vite'], { [path]: config, 'deploy.sh': UPLOAD });
    expect(found).toContain('check maps-build');
    expect(found).not.toContain('ok maps-upload');
  });

  it('looks at the build of production and not at the one of development', () => {
    const build = {
      'webpack.dev.config.js': "module.exports = { devtool: 'eval-source-map' };",
      'webpack.config.js': 'module.exports = {};',
    };
    expect(check(['webpack'], build)).toEqual(['todo maps-build', 'todo maps-upload']);
  });

  it('does not take the build of another app for one of a server', () => {
    const build = { '.github/workflows/ci.yml': 'run: npx vite build apps/web\n' };
    const options = { label: 'apps/api', home: 'apps/api', script: 'tsx a.ts' };
    expect(check(['express', 'vite'], build, '@sentry/node', options)).toEqual([]);
  });

  it('reads a dense script in time', () => {
    const start = performance.now();
    check(['vite'], { 'scripts/a.js': 'a.map(function(b){rm});'.repeat(20_000) });
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it.each([
    ['--release `web@${sha}`', '`web@${v}`', false],
    ['--release `other@${sha}`', '`web@${v}`', true],
    ['--release "other@$V" \\\n  dist', "'web@1'", true],
    ['--release "admin@$V" a\nargos-sourcemaps upload --release "web@$V"', "'web@1'", false],
    ['--release "$R"', "'web@1'", false],
    ['--release "$R"\nR="web@$V"', "'web@1'", false],
    ['--release "$R"\nR="other@$V"', "'web@1'", true],
    ['--release "other@$V"', 'env.RELEASE', false],
    ['--release "$R"\nR="api@$V"\nR="web@$V"', "'web@1'", false],
    ['--release "$R"\nR=$(read)\nx={ R: "bot@1" }', "'web@1'", false],
    ['"$@"\nsh deploy.sh --release "web@$V"', "'web@1'", false],
    ['dist', "'web@1'", true],
    ['dist\nARGOS_RELEASE=web@1', "'web@1'", false],
  ])('compares the upload %s with the release %s', (flag, release, differs) => {
    const build = { 'vite.config.ts': VITE, 'deploy.sh': `argos-sourcemaps upload ${flag}` };
    const found = check(['vite'], build, undefined, { release });
    expect(found.includes('check maps-release')).toBe(differs);
  });

  it('asks no release of the upload of another tool', () => {
    const upload = 'sentry-cli --url https://argos.example.com sourcemaps upload dist';
    const build = { 'vite.config.ts': VITE, 'deploy.sh': upload };
    expect(check(['vite'], build)).not.toContain('check maps-release');
  });

  it('follows the release of an upload to its variable', () => {
    const script = (value: string): string =>
      `const rel = ${value};\nspawnSync('npx', ['argos-sourcemaps', 'upload', '--release', rel]);`;
    const found = (value: string): string[] =>
      check(['vite'], { 'vite.config.ts': VITE, 'scripts/up.mjs': script(value) }, undefined, {
        release: "'web@1'",
      });
    expect(found('`other@${sha}`')).toContain('check maps-release');
    expect(found('`web@${sha}`')).not.toContain('check maps-release');
    expect(found('read()')).not.toContain('check maps-release');
  });

  it('reads the release of an upload started from JavaScript', () => {
    const script = "spawnSync('npx', ['argos-sourcemaps', 'upload', '--release', `other@${sha}`]);";
    const build = { 'vite.config.ts': VITE, 'scripts/up.mjs': script };
    expect(check(['vite'], build, undefined, { release: "'web@1'" })).toContain(
      'check maps-release',
    );
  });

  it('does not vouch for an upload that nothing runs', () => {
    const config = { 'vite.config.ts': VITE, 'scripts/maps.sh': UPLOAD + DELETE };
    expect(check(['vite'], config)).toEqual(['check maps-upload']);
    for (const line of ['RUN sh scripts/maps.sh', '# scripts/maps.sh\nRUN sh ./scripts/maps.sh']) {
      expect(check(['vite'], { ...config, Dockerfile: line })).toEqual(['ok maps-upload']);
    }
    for (const line of [
      '# sh scripts/maps.sh',
      'RUN echo scripts/maps.sh',
      'COPY scripts/maps.sh .',
    ]) {
      expect(check(['vite'], { ...config, Dockerfile: line })).toEqual(['check maps-upload']);
    }
  });

  it('finds an upload put together from two files', () => {
    const build = {
      'vite.config.ts': VITE,
      'postbuild.sh': DELETE,
      'scripts/build.mjs': "const CLI = 'node_modules/@argos/browser/dist/cli/sourcemaps.js';",
      'scripts/lib/args.mjs': "export const args = () => ['upload', '--release', release];",
    };
    expect(check(['vite'], build)).toEqual(['ok maps-upload']);
  });

  it('follows a script that a Dockerfile copies under another name', () => {
    const build = { 'vite.config.ts': VITE, 'scripts/up.sh': UPLOAD + DELETE };
    const Dockerfile = 'COPY scripts/up.sh /entry.sh\nCMD ["/entry.sh"]';
    expect(check(['vite'], { ...build, Dockerfile })).toEqual(['ok maps-upload']);
  });

  it('does not take a message that names the command for an upload', () => {
    const script =
      "console.log('[argos-sourcemaps] no maps');\nspawnSync('npx', ['argos-sourcemaps', '--version']);\n";
    const build = { 'vite.config.ts': VITE, 'postbuild.sh': DELETE, 'scripts/build.mjs': script };
    expect(check(['vite'], build)).toEqual(['check maps-upload']);
    const real = script.replace("'--version'", "'upload', '--release', r, dist");
    expect(check(['vite'], { ...build, 'scripts/build.mjs': real })).toEqual(['ok maps-upload']);
  });

  it.each([
    ['nothing', 'vite build', 'check maps-upload'],
    ['the build', 'vite build && npm run maps', 'ok maps-upload'],
    ['a script that nothing runs', 'vite build", "all": "npm run maps', 'check maps-upload'],
  ])('follows a script of package.json that %s calls', (_, script, expected) => {
    const build = `${script}", "maps": "${UPLOAD.trim()}`;
    expect(check(['vite'], { 'vite.config.ts': VITE }, undefined, { script: build })).toContain(
      expected,
    );
  });

  it.each([
    ['package.json', '"vercel-build": "@"', {}],
    ['package.json', '"build": "nx run web:maps", "maps": "@"', {}],
    ['package.json', '"build": "concurrently \\"npm:maps\\"", "maps": "@"', {}],
    ['package.json', '"build": "run-s compile upload:*", "upload:maps": "@"', {}],
    ['package.json', '"build": "npm run prepare-maps", "prepare-maps": "@"', {}],
    ['package.json', '"build": "npm run maps", "maps": "x", "postmaps": "@"', {}],
    [
      'scripts/upload-maps.ts',
      '@',
      { 'scripts/deploy.ts': "import { up } from './upload-maps.js';" },
    ],
    ['scripts/upload-maps.js', '@', { Dockerfile: 'RUN node scripts/upload-maps' }],
    ['scripts/[maps (1.sh', '@', { Dockerfile: 'RUN sh "scripts/[maps (1.sh"' }],
  ] as [string, string, Record<string, string>][])('finds what runs %s: %s', (path, text, more) => {
    const upload = text.replace('@', 'argos-sourcemaps upload dist');
    const own = { [path]: path === 'package.json' ? `{ ${upload} }` : upload };
    expect(check(['vite'], { 'vite.config.ts': VITE, ...own, ...more })).toContain(
      'ok maps-upload',
    );
  });

  it.each([
    ['package.json', '{ "build": "vite build", "build:maps": "argos-sourcemaps upload dist" }'],
    ['scripts/build-maps.sh', 'argos-sourcemaps upload dist'],
  ])('is not fooled by the name of a script nobody runs in %s', (path, text) => {
    expect(check(['vite'], { 'vite.config.ts': VITE, [path]: text })).toContain(
      'check maps-upload',
    );
  });

  it.each([
    'npx rimraf "dist/**/*.map"',
    'sentryVitePlugin({ sourcemaps: { filesToDeleteAfterUpload: g } })',
  ])('sees them deleted by %s', (line) => {
    const build = { 'vite.config.ts': VITE, 'deploy.sh': `${UPLOAD}${line}` };
    expect(check(['vite'], build)).toEqual(['ok maps-upload']);
  });

  it('demands nothing of a server that has a bundler and never builds with it', () => {
    expect(check(['express', 'vite'], {}, '@sentry/node', { script: 'tsx a.ts' })).toEqual([]);
  });

  it('only asks when no build is in sight', () => {
    expect(check(['vite'], {}, undefined, { script: 'make' })).toEqual([
      'check maps-build',
      'check maps-upload',
    ]);
  });

  it('does not take the upload of another app for this one', () => {
    const build = {
      'vite.config.ts': VITE,
      '.github/workflows/ci.yml': 'run: npx argos-sourcemaps upload apps/web/dist\n',
    };
    const of = (label: string) => check(['vite'], build, undefined, { label, home: label });
    expect(of('apps/web')).toContain('ok maps-upload');
    expect(of('apps/admin')).toContain('check maps-upload');
    // The same from inside the app, where the workflow is above.
    const above = { 'vite.config.ts': VITE, '../../ci.yml': build['.github/workflows/ci.yml'] };
    const inside = check(['vite'], above, undefined, { label: '.', home: 'apps/admin' });
    expect(inside).toContain('check maps-upload');
  });

  it('asks a bundled app for the build and for the upload', () => {
    expect(check(['vite'], { 'vite.config.ts': 'export default {};' })).toEqual([
      'todo maps-build',
      'todo maps-upload',
    ]);
  });

  it.each([
    ['vite, from a Dockerfile', ['vite'], { 'vite.config.ts': VITE, Dockerfile: UPLOAD + DELETE }],
    [
      'a flag of the build',
      ['vite'],
      { Dockerfile: `RUN vite build --sourcemap hidden\n${UPLOAD}${DELETE}` },
    ],
    [
      'a value that depends on a variable',
      ['vite'],
      {
        'vite.config.ts':
          "export default { build: { sourcemap: process.env.MAPS ? 'hidden' : false } };",
        'scripts/deploy.sh': UPLOAD + DELETE,
      },
    ],
    [
      'next, from a script that filters and removes',
      ['next'],
      {
        'next.config.mjs':
          'export default { productionBrowserSourceMaps: Boolean(process.env.T) };',
        'scripts/deploy.mjs':
          "run('npx', ['argos-sourcemaps', 'upload', '--release', r]);\nconst m = all.filter((f) => f.endsWith('.map'));\nfor (const f of m) rmSync(f);",
      },
    ],
    [
      'webpack, from CI',
      ['webpack'],
      {
        'webpack.config.js': "module.exports = { devtool: 'hidden-source-map' };",
        '.github/workflows/ci.yml': `      - run: ${UPLOAD}      - run: ${DELETE}`,
      },
    ],
  ] as [string, string[], Record<string, string>][])('is satisfied with %s', (_, deps, build) => {
    expect(check(deps, build)).toEqual(['ok maps-upload']);
  });

  it('is not satisfied with a commented or disabled setting', () => {
    expect(
      check(['vite'], {
        'vite.config.ts':
          "// build: { sourcemap: 'hidden' }\nexport default { build: { sourcemap: false } };",
        Dockerfile: `# ${UPLOAD}`,
      }),
    ).toEqual(['todo maps-build', 'todo maps-upload']);
  });

  it('asks to delete maps the page links to, and only suggests it for hidden ones', () => {
    const linked = 'export default { build: { sourcemap: true } };';
    expect(check(['vite'], { 'vite.config.ts': linked, 'deploy.sh': UPLOAD })).toContain(
      'todo maps-public',
    );
    expect(check(['vite'], { 'vite.config.ts': VITE, 'deploy.sh': UPLOAD })).toContain(
      'check maps-public',
    );
  });

  it('suggests them for a compiled server, and leaves an interpreted one alone', () => {
    const pkg = (build: string) => ({ 'package.json': `{ "scripts": { "build": "${build}" } }` });
    expect(check(['express'], pkg('tsc -p .'), '@sentry/node')).toEqual(['optional maps-server']);
    expect(check(['express'], pkg('echo'), '@sentry/node')).toEqual([]);
  });

  it('says nothing where no error is captured', () => {
    expect(check(['vite'], {}, 'other')).toEqual([]);
  });
});
