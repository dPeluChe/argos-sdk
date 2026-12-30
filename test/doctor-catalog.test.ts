// @vitest-environment node
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHANGES, OPTIONS } from '../src/cli/doctor/catalog.js';
import { idOf, optionChecks } from '../src/cli/doctor/checks/options.js';
import { newsFor, readDecisions, rulesFor, settle } from '../src/cli/doctor/decisions.js';
import { IDS, type Finding } from '../src/cli/doctor/finding.js';
import type { App } from '../src/cli/doctor/repo.js';
import { importsOf, sourceOf } from '../src/cli/doctor/source.js';

function app(text: string): App {
  const source = sourceOf('a.ts', text);
  return {
    dir: '/x',
    label: '.',
    home: '.',
    deps: {},
    sources: [source],
    imports: importsOf(source),
    build: [],
    installed: undefined,
    manager: 'npm',
    sdkIn: '.',
    parts: [],
    unread: 0,
  };
}

const browser = (options: string): App =>
  app(`import { init } from '@argos/browser';\ninit(${options});`);

describe('the catalog', () => {
  it('has an entry for the version about to be released', async () => {
    const { version } = JSON.parse(await readFile('package.json', 'utf8')) as { version: string };
    expect(Object.keys(CHANGES)).toContain(version);
  });
});

describe('optionChecks', () => {
  const check = (target: App) => optionChecks({ app: target, newest: undefined });

  it('offers what is off, and only of the half in use', () => {
    const offered = check(browser('{ dsn, autoClicks: true }')).filter(
      (f) => f.level === 'optional',
    );
    const expected = Object.entries(OPTIONS)
      .filter(([name, option]) => option?.half === 'browser' && name !== 'autoClicks')
      .map(([name]) => idOf(name));
    expect(offered.map((f) => f.id)).toEqual(expected);
  });

  it('offers a server its own', () => {
    const server = app("import { initServer } from '@argos/browser/server';\ninitServer({ dsn });");
    expect(check(server).map((f) => f.id)).toEqual(['heartbeat-interval', 'probes']);
  });

  it('offers what a spread hides, and says it may be on', () => {
    const offered = check(browser('{ ...config, autoOutbound: true }'));
    expect(offered.map((f) => f.id)).toContain('auto-frustration');
    expect(offered.map((f) => f.id)).not.toContain('auto-outbound');
    const hidden = offered.filter((f) => f.level !== 'ok');
    expect(hidden.every((f) => f.why?.includes('may already be on'))).toBe(true);
  });

  it('says that autoClicks counts nothing until an element is marked', () => {
    const plain = browser('{ dsn, autoClicks: true }');
    expect(check(plain).find((f) => f.id === 'clicks-unmarked')?.level).toBe('check');
    const told = (path: string, text: string) =>
      check({ ...plain, sources: [...plain.sources, sourceOf(path, text)] })
        .map((f) => f.id)
        .includes('clicks-unmarked');
    expect(told('b.tsx', '<button data-argos-event="buy">Buy</button>')).toBe(false);
    expect(told('b.ts', "el.setAttribute('data-argos-event', 'buy');")).toBe(false);
    expect(told('b.vue', '<template><a data-argos-event="buy" /></template>')).toBe(false);
    expect(told('b.ts', 'const t = html`<a data-argos-event="buy">`;')).toBe(false);
    expect(told('b.ts', 'el.innerHTML = \'<a data-argos-event="buy">\';')).toBe(false);
    expect(told('b.ts', "el.dataset['argosEvent'] = 'buy';")).toBe(false);
    expect(told('b.tsx', 'return <p>Don\'t, <a data-argos-event="buy">buy</a></p>;')).toBe(false);
    expect(told('b.tsx', '  Don\'t wait, <a data-argos-event="buy">buy</a>')).toBe(false);
    expect(told('b.tsx', 'x({ __html: \'<a data-argos-event="buy">\' });')).toBe(false);
    expect(told('b.ts', 'const help = [\n  \'<a data-argos-event="buy">\',\n];')).toBe(true);
    expect(told('b.ts', 'const help = `Use \\`data-argos-event="name"\\``;')).toBe(true);
    expect(told('b.ts', "const host = { '[attr.data-argos-event]': 'name' };")).toBe(false);
    expect(told('b.tsx', '<p>Don\'t wait, <a data-argos-event="buy">buy</a></p>')).toBe(false);
    expect(told('b.ts', "const help = 'Mark it with data-argos-event';")).toBe(true);
    expect(told('b.tsx', '<a data-argos-event-plan="pro" />')).toBe(true);
    expect(check(browser('{ dsn }')).map((f) => f.id)).not.toContain('clicks-unmarked');
  });
});

describe('decisions', () => {
  async function read(content?: string) {
    const dir = await mkdtemp(join(tmpdir(), 'argos-decisions-'));
    try {
      if (content !== undefined) await writeFile(join(dir, '.argos.json'), content);
      return await readDecisions(dir);
    } finally {
      await rm(dir, { recursive: true });
    }
  }
  const finding = (id: string, level: Finding['level']): Finding => ({ id, level, title: id });

  it('sets aside what the repo said no to, with its reason', async () => {
    const decisions = await read(
      '{ "reviewed": "0.17.1", "skip": { "auto-downloads": "no files", "release": "x" } }',
    );
    expect(decisions.reviewed).toBe('0.17.1');
    const all = [
      finding('auto-downloads', 'optional'),
      finding('b', 'todo'),
      finding('release', 'ok'),
    ];
    const { left, skipped } = settle(all, decisions);
    expect(left.map((f) => f.id)).toEqual(['b', 'release']);
    expect(skipped).toEqual([{ id: 'auto-downloads', reason: 'no files' }]);
  });

  it('says when it skips an id that does not exist', async () => {
    const { left } = settle(
      [],
      await read('{ "skip": { "auto-outbund": "x", "maps-build": "y" } }'),
    );
    expect(left).toMatchObject([{ id: 'argos-json', level: 'todo' }]);
    expect(left[0].title).toContain('auto-outbund');
    expect(left[0].title).not.toContain('maps-build');
  });

  it('tells a doubt from what is missing', async () => {
    const both = [finding('release-unseen', 'check'), finding('release', 'todo')];
    const left = async (id: string) =>
      settle(both, await read(`{ "skip": { "${id}": "seen" } }`)).left.map((f) => f.id);
    expect(await left('release-unseen')).toEqual(['release']);
    expect(await left('options-elsewhere')).toEqual(['release']);
    expect(await left('relase-unseen')).toContain('argos-json');
    expect(await left('maps-upload-unseen')).toContain('argos-json');
  });

  it('knows every id the checks use', async () => {
    const dir = join(import.meta.dirname, '../src/cli/doctor');
    const files = (await readdir(dir, { recursive: true })).filter((name) => name.endsWith('.ts'));
    const texts = await Promise.all(files.map((name) => readFile(join(dir, name), 'utf8')));
    const used = texts.flatMap((text) =>
      [...text.matchAll(/(?:\bid: |\bok\()'([\w-]+)'/g)].map((match) => match[1]),
    );
    expect(used.length).toBeGreaterThan(25);
    expect(used.filter((id) => !IDS.has(id) && id !== 'options')).toEqual([]);
  });

  it.each(['null', '[]', '{ "skip": null, "reviewed": 3 }', undefined])(
    'takes %s as nothing decided, or as broken, and never throws',
    async (content) => {
      const { reviewed, skip } = await read(content);
      expect([reviewed, skip.size]).toEqual([undefined, 0]);
    },
  );

  it('asks to fix a file it cannot read', async () => {
    const { left } = settle([], await read('{ "skip": '));
    expect(left).toMatchObject([{ id: 'argos-json', level: 'todo' }]);
  });

  it('lists every change after the last review, and never one from the future', () => {
    const target = browser('{ dsn }');
    const versions = (reviewed: string | undefined, running: string) => [
      ...new Set(newsFor(target, reviewed, running).map((n) => n.version)),
    ];
    expect(versions('0.16.1', '0.17.1')).toEqual(['0.17.0', '0.17.1']);
    expect(versions('0.17.1', '0.17.1')).toEqual([]);
    expect(versions(undefined, '0.17.1')).toEqual(['0.16.0', '0.17.0', '0.17.1']);
  });

  it('tells each half only its own rules', () => {
    const agents = app("import { initAgents } from '@argos/browser/agents';");
    expect(rulesFor(agents)).toHaveLength(2);
    expect(rulesFor(browser('{}')).length).toBeGreaterThan(2);
    expect(rulesFor(app(''))).toEqual([]);
  });
});
