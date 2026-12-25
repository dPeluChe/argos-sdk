// @vitest-environment node
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CONCURRENCY,
  MAX_FILE_BYTES,
  collect,
  resolveConfig,
  run,
  UsageError,
} from '../src/cli/sourcemaps.js';

const TOKEN = 'argos_up_s3cr3t-token-value';
const BASE_ENV = { ARGOS_API_URL: 'https://argos.test', ARGOS_UPLOAD_TOKEN: TOKEN };

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'argos-sourcemaps-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(path: string, content: string | Buffer = 'x'): Promise<void> {
  const full = join(root, path);
  await mkdir(join(full, '..'), { recursive: true });
  await writeFile(full, content);
}

interface Call {
  url: URL;
  init: RequestInit;
}

function harness(
  respond: (call: Call, index: number) => Promise<Response> | Response = () => json(201),
) {
  const calls: Call[] = [];
  const lines: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const call = { url: new URL(String(input)), init: init ?? {} };
    const index = calls.push(call) - 1;
    inFlight++;
    peak = Math.max(peak, inFlight);
    try {
      await new Promise((r) => setTimeout(r, 5));
      return await respond(call, index);
    } finally {
      inFlight--;
    }
  }) as typeof globalThis.fetch;
  const io = {
    fetch,
    out: (l: string) => lines.push(l),
    err: (l: string) => lines.push(l),
    sleep: () => Promise.resolve(),
  };
  return { io, calls, lines, peak: () => peak };
}

function json(status: number, body: object = { id: 'f1' }): Response {
  return new Response(JSON.stringify(body), { status });
}

describe('resolveConfig', () => {
  it('prefers flags over env', () => {
    const config = resolveConfig(
      [
        'upload',
        '--release',
        'r1',
        '--api',
        'https://flag.test/',
        '--project',
        '7',
        '--token',
        't',
        '--component',
        ' web ',
        'dist',
      ],
      {
        ...BASE_ENV,
        ARGOS_RELEASE: 'env',
        ARGOS_DSN: 'https://k@x.test/9',
        ARGOS_COMPONENT: 'admin',
      },
    );
    expect(config).toMatchObject({
      release: 'r1',
      api: 'https://flag.test',
      project: '7',
      component: 'web',
      token: 't',
      dirs: ['dist'],
    });
  });

  it('refuses to send the token over plain http to a public host', () => {
    const upload = (api: string, env = {}) =>
      resolveConfig(['upload', '--release', 'r', '--project', '1', 'd'], {
        ...BASE_ENV,
        ARGOS_API_URL: api,
        ...env,
      }).api;
    expect(() => upload('http://argos.example.com')).toThrow(/plain http/);
    expect(() => upload('http://203.0.113.9:8000')).toThrow(/plain http/);
    expect(() => upload('argos.example.com')).toThrow(/must be a URL/);
    for (const api of ['http://localhost:8000', 'http://10.0.0.5', 'http://argos-backend:8000']) {
      expect(upload(api)).toBe(api);
    }
    expect(upload('http://argos.example.com', { ARGOS_ALLOW_HTTP: '1' })).toBe(
      'http://argos.example.com',
    );
  });

  it('falls back to env, reading the project from the DSN', () => {
    const config = resolveConfig(['upload', 'a', 'b'], {
      ...BASE_ENV,
      ARGOS_RELEASE: 'web@1.2.3',
      ARGOS_DSN: 'https://pub@ingest.test/prefix/42',
      ARGOS_COMPONENT: 'admin',
    });
    expect(config).toMatchObject({
      release: 'web@1.2.3',
      project: '42',
      component: 'admin',
      token: TOKEN,
      dirs: ['a', 'b'],
    });
  });

  it.each([
    [['--app', 'web'], {}],
    [[], { ARGOS_APP: 'web' }],
    [['--app', 'web', '--component', 'web'], {}],
    [['--app', 'web'], { ARGOS_COMPONENT: 'admin' }],
  ])('takes --app %j / %j as an alias of --component', (flags, env) => {
    const argv = ['upload', '--release', 'r', '--project', '1', ...flags, 'd'];
    expect(resolveConfig(argv, { ...BASE_ENV, ...env }).component).toBe('web');
  });

  it.each([
    [['--app', 'web', '--component', 'admin'], {}],
    [[], { ARGOS_APP: 'web', ARGOS_COMPONENT: 'admin' }],
  ])('refuses --app and --component naming different apps', (flags, env) => {
    const argv = ['upload', '--release', 'r', '--project', '1', ...flags, 'd'];
    expect(() => resolveConfig(argv, { ...BASE_ENV, ...env })).toThrow(/different apps/);
  });

  it('parses --dsn', () => {
    expect(
      resolveConfig(
        ['upload', '--release', 'r', '--dsn', 'http://k@localhost:8080/5', 'd'],
        BASE_ENV,
      ).project,
    ).toBe('5');
  });

  it.each([
    ['release', ['upload', '--project', '1', 'd'], BASE_ENV],
    ['api', ['upload', '--release', 'r', '--project', '1', 'd'], { ARGOS_UPLOAD_TOKEN: 't' }],
    ['project', ['upload', '--release', 'r', 'd'], BASE_ENV],
    [
      'token',
      ['upload', '--release', 'r', '--project', '1', 'd'],
      { ARGOS_API_URL: 'https://a.test' },
    ],
    ['a dir', ['upload', '--release', 'r', '--project', '1'], BASE_ENV],
    ['a valid DSN', ['upload', '--release', 'r', '--dsn', 'nonsense', 'd'], BASE_ENV],
    ['a known command', ['push', '--release', 'r', '--project', '1', 'd'], BASE_ENV],
  ])('requires %s', (_what, argv, env) => {
    expect(() => resolveConfig(argv, env)).toThrow(UsageError);
  });

  it('does not need a token for a dry run', () => {
    expect(
      resolveConfig(['upload', '--dry-run', '--release', 'r', '--project', '1', 'd'], {
        ARGOS_API_URL: 'https://a.test',
      }).token,
    ).toBe('');
  });
});

describe('collect', () => {
  it('names files relative to the given dir with forward slashes, skipping node_modules', async () => {
    await put('dist/assets/app.js.map');
    await put('dist/assets/app.js');
    await put('dist/nested/deep/chunk.mjs.map');
    await put('dist/node_modules/pkg/index.js.map');
    await put('dist/readme.txt');
    const files = await collect([join(root, 'dist')], false);
    expect(files.map((f) => [f.name, f.kind])).toEqual([
      ['assets/app.js.map', 'source_map'],
      ['nested/deep/chunk.mjs.map', 'source_map'],
    ]);
  });

  it('pairs each map with the source next to it when asked', async () => {
    await put('d/a.js.map');
    await put('d/a.js');
    await put('d/b.cjs.map');
    await put('d/b.cjs');
    await put('d/c.map');
    await put('d/c.mjs');
    await put('d/orphan.js.map');
    await put('d/unmapped.js');
    const files = await collect([join(root, 'd')], true);
    expect(files.map((f) => [f.name, f.kind])).toEqual([
      ['a.js.map', 'source_map'],
      ['a.js', 'source'],
      ['b.cjs.map', 'source_map'],
      ['b.cjs', 'source'],
      ['c.map', 'source_map'],
      ['c.mjs', 'source'],
      ['orphan.js.map', 'source_map'],
    ]);
  });
});

describe('collect with sourceMappingURL links', () => {
  const names = async (includeSources = false) =>
    (await collect([join(root, 'd')], includeSources)).map((f) => f.name);

  it('names a map after the bundle that links to it, as Turbopack needs', async () => {
    await put('d/chunks/31dje-j4ldh2i.js', 'code()\n\n//# sourceMappingURL=3j40hlnxz2j7q.js.map');
    await put('d/chunks/3j40hlnxz2j7q.js.map');
    await put('d/chunks/styles.css.map');
    await put('d/chunks/empty.js', '');
    expect(await names()).toEqual(['chunks/31dje-j4ldh2i.js.map', 'chunks/styles.css.map']);
    expect(await names(true)).toEqual([
      'chunks/31dje-j4ldh2i.js.map',
      'chunks/31dje-j4ldh2i.js',
      'chunks/styles.css.map',
    ]);
  });

  it('follows a link into another folder, and only the last one in the file', async () => {
    const text =
      'a="//# sourceMappingURL=wrong.map";\n//# sourceMappingURL=../maps/my%20app.map?v=1\n';
    await put('d/js/app.js', 'x'.repeat(10_000) + text);
    await put('d/maps/my app.map');
    expect(await names()).toEqual(['js/app.js.map']);
  });

  it('keeps a map named after its bundle when the comment names another one', async () => {
    await put('d/index.cjs', '//# sourceMappingURL=index.js.map');
    await put('d/index.cjs.map');
    await put('d/index.js', '//# sourceMappingURL=index.js.map');
    await put('d/index.js.map');
    expect(await names()).toEqual(['index.cjs.map', 'index.js.map']);
  });

  it('does not stop at a bundle it cannot read', async () => {
    await put('d/locked.js', '//# sourceMappingURL=other.js.map');
    await chmod(join(root, 'd/locked.js'), 0o000);
    await put('d/other.js.map');
    expect(await names()).toHaveLength(1);
  });

  it('uploads a map once for each bundle that links to it', async () => {
    await put('d/a.js', '//# sourceMappingURL=shared.map');
    await put('d/b.js', '//# sourceMappingURL=shared.map');
    await put('d/shared.map');
    expect(await names()).toEqual(['a.js.map', 'b.js.map']);
  });

  it.each([
    'data:application/json;base64,e30=',
    'https://cdn.test/app.js.map',
    '/maps/app.js.map',
    'gone.js.map',
    '%E0%A4%A',
  ])('keeps the name of the map when the link is %s', async (link) => {
    await put('d/app.js', `//# sourceMappingURL=${link}`);
    await put('d/app.js.map');
    expect(await names()).toEqual(['app.js.map']);
  });
});

describe('run', () => {
  const argv = (...extra: string[]) => [
    'upload',
    '--release',
    'web@1.0 beta',
    '--project',
    '42',
    ...extra,
    join(root, 'dist'),
  ];

  it('posts each file raw with the bearer token to the release files route', async () => {
    await put('dist/assets/app.js.map', '{"version":3}');
    const h = harness();
    expect(await run(argv(), BASE_ENV, h.io)).toBe(0);
    const [call] = h.calls;
    expect(call.url.origin + call.url.pathname).toBe(
      'https://argos.test/api/projects/42/releases/web%401.0%20beta/files',
    );
    expect(call.url.searchParams.get('name')).toBe('assets/app.js.map');
    expect(call.url.searchParams.get('kind')).toBe('source_map');
    expect(call.init.method).toBe('POST');
    expect(call.init.headers).toMatchObject({
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/octet-stream',
    });
    expect(Buffer.from(call.init.body as Uint8Array).toString()).toBe('{"version":3}');
    expect(h.lines.at(-1)).toMatch(/^1 uploaded, 0 skipped, 0 failed/);
  });

  it(`never has more than ${String(CONCURRENCY)} uploads in flight`, async () => {
    for (let i = 0; i < 12; i++) await put(`dist/f${String(i)}.js.map`);
    const h = harness();
    expect(await run(argv(), BASE_ENV, h.io)).toBe(0);
    expect(h.calls).toHaveLength(12);
    expect(h.peak()).toBe(CONCURRENCY);
  });

  it('retries once on a 5xx or a network error', async () => {
    await put('dist/a.js.map');
    await put('dist/b.js.map');
    const h = harness((call, i) => {
      if (i < 2) {
        if (call.url.searchParams.get('name') === 'a.js.map') return json(503);
        throw new TypeError('fetch failed');
      }
      return json(201);
    });
    expect(await run(argv(), BASE_ENV, h.io)).toBe(0);
    expect(h.calls).toHaveLength(4);
  });

  it('fails a file after the retry also fails, and exits non-zero', async () => {
    await put('dist/a.js.map');
    const h = harness(() => json(500));
    expect(await run(argv(), BASE_ENV, h.io)).toBe(1);
    expect(h.calls).toHaveLength(2);
    expect(h.lines.at(-1)).toMatch(/0 uploaded, 0 skipped, 1 failed/);
  });

  it('aborts on 401 without sending the rest', async () => {
    for (let i = 0; i < 10; i++) await put(`dist/f${String(i)}.js.map`);
    const h = harness(() => json(401));
    expect(await run(argv(), BASE_ENV, h.io)).toBe(1);
    expect(h.calls.length).toBeLessThanOrEqual(CONCURRENCY);
    expect(h.lines.join('\n')).toMatch(/aborted: 401: the upload token was rejected/);
  });

  it('aborts on 404 with a project hint', async () => {
    await put('dist/a.js.map');
    const h = harness(() => json(404));
    expect(await run(argv(), BASE_ENV, h.io)).toBe(1);
    expect(h.lines.join('\n')).toMatch(/404: project or app not found/);
  });

  it('sends the app from --component, and none without it', async () => {
    await put('dist/a.js.map');
    const flag = harness();
    expect(await run(argv('--component', 'web'), BASE_ENV, flag.io)).toBe(0);
    expect(flag.calls[0].url.searchParams.get('component')).toBe('web');
    const none = harness();
    expect(await run(argv(), BASE_ENV, none.io)).toBe(0);
    expect(none.calls[0].url.searchParams.has('component')).toBe(false);
  });

  it('says where the files went, per destination the server answered', async () => {
    await put('dist/a.js.map');
    await put('dist/a.js');
    await put('dist/b.js.map');
    const h = harness((call) =>
      json(201, { component: call.url.searchParams.get('name') === 'b.js.map' ? null : 'web' }),
    );
    expect(await run(argv('--include-sources'), BASE_ENV, h.io)).toBe(0);
    expect(h.lines.filter((l) => !l.startsWith('uploaded'))).toEqual([
      '1 source map, 1 source -> release web@1.0 beta, app web',
      '1 source map -> release web@1.0 beta, project level (no app)',
      '  to store them for one app, pass --app <slug> or use a token bound to the app',
      '3 uploaded, 0 skipped, 0 failed (release web@1.0 beta)',
    ]);
  });

  it('names no destination when an older server does not answer one', async () => {
    await put('dist/a.js.map');
    const h = harness();
    expect(await run(argv(), BASE_ENV, h.io)).toBe(0);
    expect(h.lines).toContain('1 source map -> release web@1.0 beta');
  });

  it('aborts on 403 when the token is bound to another app', async () => {
    await put('dist/a.js.map');
    const h = harness(() => json(403));
    expect(await run(argv('--component', 'web'), BASE_ENV, h.io)).toBe(1);
    expect(h.lines.join('\n')).toMatch(/403: the upload token is bound to another app/);
  });

  it('does not retry a 413, and counts it failed', async () => {
    await put('dist/a.js.map');
    const h = harness(() => json(413));
    expect(await run(argv(), BASE_ENV, h.io)).toBe(1);
    expect(h.calls).toHaveLength(1);
  });

  it('skips files over 20 MiB with a warning, without failing', async () => {
    await put('dist/huge.js.map', Buffer.alloc(MAX_FILE_BYTES + 1));
    await put('dist/ok.js.map');
    const h = harness();
    expect(await run(argv(), BASE_ENV, h.io)).toBe(0);
    expect(h.calls.map((c) => c.url.searchParams.get('name'))).toEqual(['ok.js.map']);
    expect(h.lines.join('\n')).toMatch(/skipped\s+huge\.js\.map .* larger than 20 MiB/);
  });

  it('lists without sending on --dry-run', async () => {
    await put('dist/a.js.map');
    await put('dist/a.js');
    const h = harness();
    expect(
      await run(
        argv('--dry-run', '--include-sources'),
        { ARGOS_API_URL: 'https://argos.test' },
        h.io,
      ),
    ).toBe(0);
    expect(h.calls).toHaveLength(0);
    expect(h.lines).toEqual([
      expect.stringMatching(/would upload\s+a\.js\.map .* source_map/),
      expect.stringMatching(/would upload\s+a\.js .* source$/),
      expect.stringMatching(/^2 files .*\(dry run\)$/),
    ]);
  });

  it('exits 2 on bad usage and 1 when there is nothing to upload', async () => {
    const h = harness();
    expect(await run(['upload', join(root, 'dist')], BASE_ENV, h.io)).toBe(2);
    await mkdir(join(root, 'dist'));
    expect(await run(argv(), BASE_ENV, h.io)).toBe(1);
  });

  it('never prints the token, even when a server error echoes it back', async () => {
    await put('dist/a.js.map');
    const h = harness(() => {
      throw new TypeError(`connect refused, Authorization: Bearer ${TOKEN}`);
    });
    expect(await run(argv('--token', TOKEN), { ARGOS_API_URL: 'https://argos.test' }, h.io)).toBe(
      1,
    );
    const output = h.lines.join('\n');
    expect(output).toContain('***');
    expect(output).not.toContain(TOKEN);
  });
});
